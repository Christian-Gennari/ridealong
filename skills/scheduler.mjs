// Single-leader routine scheduler with persistent state and crash recovery.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeError, nextRunAt } from "./schema.mjs";

const MAX_HISTORY = 50;

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === "EPERM") return true;
    return false;
  }
}

function atomicWriteFile(file, content, mode = 0o600) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, "w", mode);
    fs.writeFileSync(fd, content);
    try { fs.fsyncSync(fd); } catch { /* best effort */ }
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function emptyState() {
  return { routines: {}, history: [] };
}

function trimHistory(list) {
  return Array.isArray(list) ? list.slice(-MAX_HISTORY) : [];
}

export function createRoutineScheduler({
  store,
  stateFile,
  lockFile,
  runRoutine,
  onNotify = null,
  onNeedsYou = null,
  now = () => Date.now(),
  lockTtlMs = 30_000,
  logger = console,
  host = os.hostname(),
  pid = process.pid,
} = {}) {
  if (!store) throw makeError("store is required", "invalid_scheduler");
  if (!stateFile) throw makeError("stateFile is required", "invalid_scheduler");
  if (!lockFile) throw makeError("lockFile is required", "invalid_scheduler");
  const stateFilePath = path.resolve(stateFile);
  const lockFilePath = path.resolve(lockFile);
  const ttl = Number.isFinite(Number(lockTtlMs)) && Number(lockTtlMs) > 0 ? Number(lockTtlMs) : 30_000;
  const ownerToken = `${pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;

  let leader = false;
  let timer = null;
  let runCounter = 0;
  const activeRuns = new Map(); // runId -> { runId, routineId, trigger, startedAt, controller, sessionId }
  const routineInFlight = new Map(); // routineId -> runId
  let state = loadState();

  function loadState() {
    const parsed = readJson(stateFilePath);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptyState();
    const routines = parsed.routines && typeof parsed.routines === "object" && !Array.isArray(parsed.routines)
      ? parsed.routines
      : {};
    for (const entry of Object.values(routines)) {
      if (entry && typeof entry === "object" && Array.isArray(entry.history)) {
        entry.history = trimHistory(entry.history);
      }
    }
    return { routines, history: trimHistory(parsed.history) };
  }

  function saveState() {
    try {
      atomicWriteFile(stateFilePath, `${JSON.stringify(state, null, 2)}\n`);
    } catch (err) {
      log("error", `routine state save failed: ${err?.message || err}`);
    }
  }

  function log(level, message) {
    if (logger && typeof logger[level] === "function") {
      try { logger[level](message); } catch { /* ignore logger errors */ }
    }
  }

  function readLock() {
    return readJson(lockFilePath);
  }

  function isLockStale(lock) {
    if (!lock || typeof lock !== "object") return true;
    const expiresAt = Number(lock.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= now()) return true;
    if (lock.pid !== pid && !isPidAlive(Number(lock.pid))) return true;
    // Another process with the same PID cannot coexist on this host; check host mismatch only via expiry.
    return false;
  }

  function tryCreateLock() {
    fs.mkdirSync(path.dirname(lockFilePath), { recursive: true, mode: 0o700 });
    const acquiredAt = now();
    const lock = {
      pid,
      host,
      token: ownerToken,
      acquiredAt,
      expiresAt: acquiredAt + ttl,
    };
    let fd;
    try {
      fd = fs.openSync(lockFilePath, "wx", 0o600);
      fs.writeFileSync(fd, `${JSON.stringify(lock)}\n`);
      try { fs.fsyncSync(fd); } catch { /* best effort */ }
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      if (err && err.code === "EEXIST") return false;
      throw err;
    }
  }

  function renewLock() {
    if (!leader) return false;
    const lock = readLock();
    if (!lock || lock.token !== ownerToken) {
      leader = false;
      return false;
    }
    const next = {
      pid,
      host,
      token: ownerToken,
      acquiredAt: lock.acquiredAt ?? now(),
      expiresAt: now() + ttl,
    };
    try {
      atomicWriteFile(lockFilePath, `${JSON.stringify(next)}\n`);
      return true;
    } catch (err) {
      log("error", `routine lock renew failed: ${err?.message || err}`);
      return false;
    }
  }

  function acquireLeadership() {
    if (leader) {
      renewLock();
      return leader;
    }
    if (tryCreateLock()) {
      leader = true;
      return true;
    }
    const existing = readLock();
    if (isLockStale(existing)) {
      // Recover stale lock, then try to claim atomically.
      try { fs.rmSync(lockFilePath, { force: true }); } catch { /* ignore */ }
      if (tryCreateLock()) {
        leader = true;
        log("warn", "recovered stale routine scheduler lock");
        return true;
      }
    }
    return false;
  }

  function releaseLeadership() {
    if (!leader) return false;
    const lock = readLock();
    if (lock && lock.token === ownerToken) {
      try { fs.rmSync(lockFilePath, { force: true }); } catch { /* ignore */ }
    }
    leader = false;
    return true;
  }

  function ensureRoutineState(routineId, routine, timestamp) {
    let entry = state.routines[routineId];
    if (!entry || typeof entry !== "object") {
      entry = {
        lastRunAt: null,
        lastStatus: null,
        nextRunAt: null,
        history: [],
      };
      state.routines[routineId] = entry;
    }
    if (!Array.isArray(entry.history)) entry.history = [];
    return entry;
  }

  function recordHistory(entry, routineId, timestamp) {
    state.history.push(entry);
    state.history = trimHistory(state.history);
    const routineState = state.routines[routineId];
    if (routineState) {
      if (!Array.isArray(routineState.history)) routineState.history = [];
      routineState.history.push(entry);
      routineState.history = trimHistory(routineState.history);
    }
    saveState();
  }

  function notifySafely(fn, payload) {
    if (typeof fn !== "function") return;
    try {
      const result = fn(payload);
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch (err) {
      log("error", `routine notification failed: ${err?.message || err}`);
    }
  }

  async function startRun(routine, { trigger = "manual" } = {}) {
    const routineId = routine.id;
    if (routineInFlight.has(routineId)) {
      const ts = now();
      const entry = {
        runId: `run-${ts}-${++runCounter}`,
        routineId,
        trigger,
        status: "skipped_overlap",
        startedAt: ts,
        finishedAt: ts,
        error: "routine_already_running",
      };
      const routineState = ensureRoutineState(routineId, routine, ts);
      routineState.lastStatus = "skipped_overlap";
      recordHistory(entry, routineId, ts);
      throw makeError(`Routine "${routineId}" is already running`, "routine_already_running", { routineId, history: entry });
    }

    const startedAt = now();
    const runId = `run-${startedAt}-${++runCounter}`;
    const sessionId = `routine-${routineId}-${runId}`;
    const controller = new AbortController();
    const active = { runId, routineId, trigger, startedAt, controller, sessionId };
    activeRuns.set(runId, active);
    routineInFlight.set(routineId, runId);

    let status = "completed";
    let output;
    let errorMessage = null;
    let errorCode = null;

    try {
      let skill = null;
      if (routine.skillId) {
        try {
          skill = store.readSkill(routine.skillId);
        } catch (err) {
          if (err?.code !== "not_found") throw err;
          skill = null;
        }
      }
      if (typeof runRoutine !== "function") {
        throw makeError("runRoutine handler is not configured", "routine_runner_unavailable");
      }
      const result = await runRoutine({ routine, skill, sessionId, signal: controller.signal });
      output = result;
      if (controller.signal.aborted) {
        status = "cancelled";
      } else if (result && (result.needsApproval === true || result.status === "needs_you")) {
        status = "needs_you";
      } else if (result && typeof result.status === "string" && ["completed", "failed", "cancelled"].includes(result.status)) {
        status = result.status;
        if (status === "failed") {
          errorMessage = result.error ? String(result.error.message || result.error) : "Routine run failed";
          errorCode = result.error?.code || null;
        }
      }
    } catch (err) {
      const aborted = controller.signal.aborted || err?.name === "AbortError" || err?.code === "ABORT_ERR";
      if (aborted) {
        status = "cancelled";
      } else if (err && ["policy_paused", "needs_you", "approval_required"].includes(err.code)) {
        status = "needs_you";
        errorMessage = err.message || String(err);
        errorCode = err.code;
      } else {
        status = "failed";
        errorMessage = err?.message || String(err);
        errorCode = err?.code || null;
      }
    } finally {
      const finishedAt = now();
      activeRuns.delete(runId);
      routineInFlight.delete(routineId);

      const historyEntry = {
        runId,
        routineId,
        trigger,
        status,
        sessionId,
        startedAt,
        finishedAt,
      };
      if (errorMessage) historyEntry.error = errorMessage;
      if (errorCode) historyEntry.errorCode = errorCode;

      const routineState = ensureRoutineState(routineId, routine, finishedAt);
      routineState.lastRunAt = finishedAt;
      routineState.lastStatus = status;
      recordHistory(historyEntry, routineId, finishedAt);

      const payload = {
        kind: `routine_${status}`,
        routine,
        routineId,
        runId,
        trigger,
        sessionId,
        status,
        startedAt,
        finishedAt,
        ...(output !== undefined ? { result: output } : {}),
        ...(errorMessage ? { error: { message: errorMessage, code: errorCode } } : {}),
      };
      if (routine.notify !== false) {
        notifySafely(onNotify, payload);
      }
      if (status === "failed" || status === "needs_you") {
        notifySafely(onNeedsYou, {
          ...payload,
          kind: status === "needs_you" ? "routine_needs_you" : "routine_failed",
        });
      }
    }

    const finalEntry = state.history[state.history.length - 1];
    return {
      runId,
      routineId,
      sessionId,
      status,
      startedAt: finalEntry?.startedAt ?? startedAt,
      finishedAt: finalEntry?.finishedAt ?? now(),
      ...(output !== undefined ? { result: output } : {}),
      ...(errorMessage ? { error: { message: errorMessage, code: errorCode } } : {}),
    };
  }

  async function runNow(routineId, { trigger = "manual" } = {}) {
    const routine = store.readRoutine(routineId);
    return startRun(routine, { trigger });
  }

  function cancelRun(runId) {
    const active = activeRuns.get(runId);
    if (!active) return false;
    active.controller.abort();
    return true;
  }

  async function tick() {
    if (!leader && !acquireLeadership()) {
      return { leader: false };
    }
    renewLock();
    const ts = now();
    const duePromises = [];
    const routines = store.listRoutines();
    const seenIds = new Set(routines.map((routine) => routine.id));

    for (const routine of routines) {
      seenIds.add(routine.id);
      if (!routine.enabled) continue;
      const routineState = ensureRoutineState(routine.id, routine, ts);
      if (routineState.nextRunAt === null || routineState.nextRunAt === undefined || !Number.isFinite(Number(routineState.nextRunAt))) {
        // First observation: schedule forward, never fire retroactively.
        routineState.nextRunAt = nextRunAt(routine.schedule, new Date(ts)).getTime();
        saveState();
        continue;
      }
      const nextDue = Number(routineState.nextRunAt);
      if (nextDue > ts) continue;

      // Determine if more than one scheduled window has passed during downtime.
      const following = nextRunAt(routine.schedule, new Date(nextDue + 1000)).getTime();
      const missedBacklog = following <= ts;

      if (missedBacklog) {
        if (routine.missedRunPolicy === "skip") {
          routineState.nextRunAt = nextRunAt(routine.schedule, new Date(ts)).getTime();
          routineState.lastStatus = "missed_skipped";
          recordHistory({
            runId: `missed-${ts}-${routine.id}`,
            routineId: routine.id,
            trigger: "missed_skip",
            status: "missed_skipped",
            startedAt: nextDue,
            finishedAt: nextDue,
          }, routine.id, ts);
          continue;
        }
        // run_once: fire a single catch-up run, then schedule from now.
        routineState.nextRunAt = nextRunAt(routine.schedule, new Date(ts)).getTime();
        saveState();
        duePromises.push(startRun(routine, { trigger: "missed_run_once" }).catch((err) => {
          if (err?.code !== "routine_already_running") {
            log("error", `routine "${routine.id}" failed: ${err?.message || err}`);
          }
        }));
        continue;
      }

      // On-time due run: advance nextRunAt before starting to prevent duplicate ticks.
      routineState.nextRunAt = following;
      saveState();
      duePromises.push(startRun(routine, { trigger: "schedule" }).catch((err) => {
        if (err?.code !== "routine_already_running") {
          log("error", `routine "${routine.id}" failed: ${err?.message || err}`);
        }
      }));
    }

    if (duePromises.length > 0) await Promise.allSettled(duePromises);
    return { leader: true };
  }

  function start(intervalMs = 30_000) {
    if (timer) clearInterval(timer);
    acquireLeadership();
    tick().catch((err) => log("error", `routine tick failed: ${err?.message || err}`));
    const ms = Number.isFinite(Number(intervalMs)) && Number(intervalMs) > 0 ? Number(intervalMs) : 30_000;
    timer = setInterval(() => {
      tick().catch((err) => log("error", `routine tick failed: ${err?.message || err}`));
    }, ms);
    if (typeof timer.unref === "function") timer.unref();
    return timer;
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    releaseLeadership();
  }

  function status() {
    const routines = store.listRoutines().map((routine) => {
      const runtime = state.routines[routine.id] || { lastRunAt: null, lastStatus: null, nextRunAt: null, history: [] };
      return {
        ...routine,
        lastRunAt: runtime.lastRunAt ?? null,
        lastStatus: runtime.lastStatus ?? null,
        nextRunAt: runtime.nextRunAt ?? null,
        history: Array.isArray(runtime.history) ? runtime.history.slice() : [],
      };
    });
    return {
      leader,
      activeRuns: [...activeRuns.values()].map(({ runId, routineId, trigger, startedAt, sessionId }) => ({
        runId,
        routineId,
        trigger,
        startedAt,
        sessionId,
      })),
      routines,
      history: state.history.slice(),
    };
  }

  return {
    stateFile: stateFilePath,
    lockFile: lockFilePath,
    acquireLeadership,
    releaseLeadership,
    isLeader: () => leader,
    tick,
    start,
    stop,
    runNow,
    cancelRun,
    status,
  };
}
