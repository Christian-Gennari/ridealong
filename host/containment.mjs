// Host session adapter: per-session scratch dirs, systemd session slice
// launches with optional keeper process, clipboard tracking and ordered
// teardown verification. Same public surface as desktop/session-adapter.mjs
// plus startKeeper / disarmKeeper / sweepStaleSessions.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DESKTOP_ERROR, DesktopError } from "../shared/desktop-protocol.mjs";
import { HOST_ERROR, hostPaths } from "../shared/host-protocol.mjs";
import {
  isPidAlive,
  killProcessGroup,
  verifyCleanResources,
} from "../shared/session-runtime.mjs";
import { sanitizeSessionSliceName } from "./systemd.mjs";

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHELL_METACHARACTERS = /[;&|`$<>(){}\[\]!'"\\*?~\n\r\t]/;
const SAFE_EXECUTABLE = /^[A-Za-z0-9._/@+,:=-]+$/;
const MAX_STDERR = 4096;
const DEFAULT_STARTUP_GRACE_MS = 120;

const invalidSession = (sessionId) => new DesktopError(
  DESKTOP_ERROR.INVALID_ARGS,
  `Invalid session id: ${JSON.stringify(sessionId)}`,
);

const systemdUnavailableError = (message) => {
  const err = new Error(
    message
    || "systemd user manager is unavailable. Enable the systemd user session or pass "
      + "--unsafe-no-systemd to allow degraded PGID-only containment without cgroup kill.",
  );
  err.code = HOST_ERROR.SYSTEMD_UNAVAILABLE;
  err.details = {
    remediation: "Enable the systemd user manager or pass --unsafe-no-systemd (degraded cleanup).",
  };
  return err;
};

const emptyRecord = (sessionId) => ({
  v: 1,
  id: sessionId,
  label: `session ${sessionId}`,
  mode: "host",
  status: "active",
  createdAt: Date.now(),
  updatedAt: Date.now(),
  closingAt: null,
  tabs: [],
  pids: [],
  pgids: [],
  windows: [],
  inputState: { keys: [], buttons: [], drag: null },
  overlays: [],
  scratchDirs: [],
  clipboard: null,
  portals: [],
  turns: [],
  closeAttempts: 0,
  incidents: [],
  slice: null,
  unit: null,
  units: [],
  keeper: null,
  containment: null,
});

export function createHostSessionAdapter({
  driver,
  ledger,
  systemd,
  sessionsRoot = hostPaths().sessionsDir,
  sharedFiles = process.env.RIDEALONG_FILES,
  display = process.env.DISPLAY || "",
  dbusAddress = process.env.DBUS_SESSION_BUS_ADDRESS,
  keeperBin,
  watchSockPath,
  allowlist,
  unsafeNoSystemd = false,
  logger = console,
} = {}) {
  if (!ledger || typeof ledger.read !== "function" || typeof ledger.write !== "function") {
    throw new TypeError("createHostSessionAdapter requires a ledger store");
  }
  const sessionsRootResolved = path.resolve(sessionsRoot);
  const keepers = new Map();

  const assertSessionId = (sessionId) => {
    if (typeof sessionId !== "string" || !SESSION_ID_PATTERN.test(sessionId)) {
      throw invalidSession(sessionId);
    }
  };

  const updateSession = (sessionId, updater) => {
    assertSessionId(sessionId);
    const existing = ledger.read(sessionId);
    if (!existing) {
      const base = emptyRecord(sessionId);
      const next = updater(base) || base;
      return ledger.write({ ...next, v: 1, id: sessionId, updatedAt: Date.now() });
    }
    if (typeof ledger.patch === "function") {
      const patched = ledger.patch(sessionId, (draft) => {
        const next = updater(draft) || draft;
        return next;
      });
      if (patched) return patched;
    }
    const draft = { ...existing };
    const next = updater(draft) || draft;
    return ledger.write({ ...next, v: 1, id: sessionId, updatedAt: Date.now() });
  };

  const scratchPaths = (sessionId) => {
    assertSessionId(sessionId);
    const sessionDir = path.join(sessionsRootResolved, sessionId);
    return { sessionDir, home: path.join(sessionDir, "home") };
  };

  const prepareSessionScratch = (sessionId) => {
    const { sessionDir, home } = scratchPaths(sessionId);
    fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(sessionDir, 0o700); } catch { /* best effort */ }
    try { fs.chmodSync(home, 0o700); } catch { /* best effort */ }
    if (typeof sharedFiles === "string" && sharedFiles) {
      const configDir = path.join(home, ".config", "gtk-3.0");
      fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
      const bookmarks = path.join(configDir, "bookmarks");
      const uri = pathToFileURL(path.resolve(sharedFiles)).href;
      fs.writeFileSync(bookmarks, `${uri} Shared\n`, { mode: 0o600 });
    }
    updateSession(sessionId, (rec) => {
      if (!Array.isArray(rec.scratchDirs)) rec.scratchDirs = [];
      if (!rec.scratchDirs.includes(sessionDir)) rec.scratchDirs.push(sessionDir);
      if (!Array.isArray(rec.pids)) rec.pids = [];
      if (!Array.isArray(rec.pgids)) rec.pgids = [];
      if (!Array.isArray(rec.units)) rec.units = [];
      return rec;
    });
    return { sessionId, sessionDir, home, homeDir: home };
  };

  const validateApp = (app, args) => {
    if (typeof app !== "string" || !app.trim()) {
      throw new DesktopError(DESKTOP_ERROR.LAUNCH_DENIED, "desktop_launch requires a non-empty executable");
    }
    if (app.includes("\0") || app.includes("\n") || app.includes("\r")) {
      throw new DesktopError(DESKTOP_ERROR.LAUNCH_DENIED, "Executable name contains control characters");
    }
    if (SHELL_METACHARACTERS.test(app)) {
      throw new DesktopError(DESKTOP_ERROR.LAUNCH_DENIED, "Executable name contains shell metacharacters");
    }
    if (app.startsWith("-")) {
      throw new DesktopError(DESKTOP_ERROR.LAUNCH_DENIED, "Executable name must not start with '-'");
    }
    if (app.split(/[\\/]/).includes("..")) {
      throw new DesktopError(DESKTOP_ERROR.LAUNCH_DENIED, "Executable path must not contain '..' segments");
    }
    if (allowlist !== undefined && allowlist !== null) {
      let allowed;
      if (typeof allowlist === "function") {
        allowed = Boolean(allowlist(app));
      } else if (typeof allowlist === "string") {
        const entries = allowlist.split(/[\s,]+/).filter(Boolean);
        allowed = entries.includes(app);
      } else if (allowlist instanceof Set) {
        allowed = allowlist.has(app);
      } else if (Array.isArray(allowlist)) {
        allowed = allowlist.includes(app);
      } else if (typeof allowlist[Symbol.iterator] === "function") {
        allowed = [...allowlist].includes(app);
      } else {
        allowed = false;
      }
      if (!allowed) {
        throw new DesktopError(DESKTOP_ERROR.LAUNCH_DENIED, `Application is not in the launch allowlist: ${app}`, { app });
      }
    } else if (/\s/.test(app) || !SAFE_EXECUTABLE.test(app)) {
      throw new DesktopError(DESKTOP_ERROR.LAUNCH_DENIED, "Executable must be a plain name or path without shell characters or whitespace");
    }
    if (args === undefined) return [];
    if (!Array.isArray(args)) {
      throw new DesktopError(DESKTOP_ERROR.LAUNCH_DENIED, "Launch arguments must be an array of strings");
    }
    const argv = [];
    for (const arg of args) {
      if (typeof arg !== "string" || arg.includes("\0")) {
        throw new DesktopError(DESKTOP_ERROR.LAUNCH_DENIED, "Launch arguments must be strings without NUL bytes");
      }
      argv.push(arg);
    }
    return argv;
  };

  const buildLaunchEnv = (sessionId, home, extraEnv) => {
    const baseEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) baseEnv[key] = value;
    }
    if (extraEnv !== undefined && extraEnv !== null) {
      if (typeof extraEnv !== "object" || Array.isArray(extraEnv)) {
        throw new DesktopError(DESKTOP_ERROR.LAUNCH_DENIED, "Launch env must be an object");
      }
      for (const [key, value] of Object.entries(extraEnv)) {
        if (!key || key.includes("=") || key.includes("\0") || typeof key !== "string") {
          throw new DesktopError(DESKTOP_ERROR.LAUNCH_DENIED, `Invalid environment variable name: ${JSON.stringify(key)}`);
        }
        if (value === undefined || value === null) continue;
        const text = String(value);
        if (text.includes("\0")) {
          throw new DesktopError(DESKTOP_ERROR.LAUNCH_DENIED, `Environment variable ${key} contains a NUL byte`);
        }
        baseEnv[key] = text;
      }
    }
    return {
      ...baseEnv,
      RIDEALONG_SESSION_ID: sessionId,
      HOME: home,
      GTK_MODULES: "gail:atk-bridge",
      NO_AT_BRIDGE: "0",
      ...(display ? { DISPLAY: display } : {}),
      ...(dbusAddress ? { DBUS_SESSION_BUS_ADDRESS: dbusAddress } : {}),
    };
  };

  const launchError = (message, details = {}) => {
    const stderrExcerpt = typeof details.stderr === "string" ? details.stderr.trim() : "";
    const full = stderrExcerpt ? `${message}: ${stderrExcerpt}` : message;
    return new DesktopError(DESKTOP_ERROR.LAUNCH_DENIED, full, details);
  };

  const startKeeper = (sessionId) => {
    assertSessionId(sessionId);
    if (!keeperBin || !watchSockPath) return null;
    const existing = keepers.get(sessionId);
    if (existing && isPidAlive(existing.pid)) {
      return { sessionId, pid: existing.pid, slice: existing.slice, unit: existing.unit, alreadyRunning: true };
    }
    const rec = ledger.read(sessionId) || {};
    const slice = rec.slice || sanitizeSessionSliceName(sessionId);
    const argv = ["keeper", "--slice", slice, "--watch-sock", watchSockPath];
    let child;
    try {
      child = spawn(keeperBin, argv, {
        detached: true,
        shell: false,
        stdio: "ignore",
      });
    } catch (err) {
      logger?.warn?.(`ridealong host: failed to start keeper for ${sessionId}: ${err?.message || err}`);
      return null;
    }
    const pid = child.pid;
    child.once("error", (err) => {
      logger?.warn?.(`ridealong host: keeper for ${sessionId} failed: ${err?.message || err}`);
      if (keepers.get(sessionId)?.child === child) keepers.delete(sessionId);
    });
    child.unref?.();
    if (!Number.isInteger(pid) || pid <= 0) return null;
    const info = { pid, slice, unit: rec.unit || null, args: argv };
    keepers.set(sessionId, { child, ...info });
    try {
      updateSession(sessionId, (draft) => {
        draft.keeper = { pid, slice, startedAt: Date.now() };
        return draft;
      });
    } catch { /* best effort ledger update */ }
    return { sessionId, ...info };
  };

  const disarmKeeper = (sessionId) => {
    assertSessionId(sessionId);
    const entry = keepers.get(sessionId);
    let pid = entry?.pid;
    if (!pid) {
      const rec = ledger.read(sessionId);
      const recorded = Number(rec?.keeper?.pid);
      if (Number.isInteger(recorded) && recorded > 0) pid = recorded;
    }
    let killed = false;
    if (Number.isInteger(Number(pid)) && Number(pid) > 0) {
      try {
        process.kill(Number(pid), "SIGTERM");
        killed = true;
      } catch { /* already gone */ }
    }
    if (entry) {
      try { entry.child.kill?.("SIGTERM"); } catch { /* ignore */ }
      keepers.delete(sessionId);
    }
    if (entry || pid) {
      try {
        if (ledger.read(sessionId)) {
          updateSession(sessionId, (draft) => {
            if (draft.keeper) draft.keeper = { ...draft.keeper, disarmedAt: Date.now() };
            return draft;
          });
        }
      } catch { /* best effort */ }
    }
    return killed;
  };

  const launchApp = async ({
    sessionId,
    app,
    args = [],
    cwd,
    env,
    startupGraceMs = DEFAULT_STARTUP_GRACE_MS,
    description,
  } = {}) => {
    assertSessionId(sessionId);
    const argv = validateApp(app, args);
    if (cwd !== undefined && cwd !== null) {
      if (typeof cwd !== "string" || !cwd || cwd.includes("\0")) {
        throw new DesktopError(DESKTOP_ERROR.LAUNCH_DENIED, "Launch cwd must be a non-empty path");
      }
    }
    const { sessionDir, home } = prepareSessionScratch(sessionId);
    const childEnv = buildLaunchEnv(sessionId, home, env);
    const grace = Number.isFinite(Number(startupGraceMs))
      ? Math.max(0, Number(startupGraceMs))
      : DEFAULT_STARTUP_GRACE_MS;

    let useSystemd = false;
    if (!systemd || typeof systemd.isAvailable !== "function") {
      if (!unsafeNoSystemd) {
        throw systemdUnavailableError(
          "systemd containment is not configured. Enable the systemd user manager or pass "
          + "--unsafe-no-systemd to allow degraded PGID-only containment.",
        );
      }
      logger?.warn?.(
        `ridealong host: systemd unavailable; launching ${app} with degraded PGID containment (--unsafe-no-systemd)`,
      );
    } else {
      try {
        const available = await systemd.isAvailable();
        if (available) {
          useSystemd = true;
        } else if (!unsafeNoSystemd) {
          throw systemdUnavailableError();
        } else {
          logger?.warn?.(
            `ridealong host: systemd unavailable; launching ${app} with degraded PGID containment (--unsafe-no-systemd)`,
          );
        }
      } catch (err) {
        if (!unsafeNoSystemd) {
          if (err?.code === HOST_ERROR.SYSTEMD_UNAVAILABLE) throw err;
          throw systemdUnavailableError(err?.message);
        }
        logger?.warn?.(
          `ridealong host: systemd unavailable (${err?.code || err?.message || err}); launching ${app} `
          + "with degraded PGID containment (--unsafe-no-systemd)",
        );
      }
    }

    if (useSystemd) {
      const launched = await systemd.launchInSessionSlice({
        sessionId,
        app,
        args: argv,
        cwd: typeof cwd === "string" && cwd ? cwd : home,
        env: childEnv,
        description: description || `RideAlong session ${sessionId}: ${app}`,
      });
      const pid = Number(launched.pid);
      const pgid = Number.isInteger(Number(launched.pgid)) && Number(launched.pgid) > 0
        ? Number(launched.pgid)
        : pid;
      if (!Number.isInteger(pid) || pid <= 0) {
        throw launchError(`Failed to launch ${app}: process did not start`, { app });
      }
      const slice = launched.slice || sanitizeSessionSliceName(sessionId);
      const unit = launched.unit || launched.scope || null;
      updateSession(sessionId, (rec) => {
        if (!Array.isArray(rec.pids)) rec.pids = [];
        if (!Array.isArray(rec.pgids)) rec.pgids = [];
        if (!Array.isArray(rec.units)) rec.units = [];
        if (!Array.isArray(rec.scratchDirs)) rec.scratchDirs = [];
        if (!rec.pids.includes(pid)) rec.pids.push(pid);
        if (!rec.pgids.includes(pgid)) rec.pgids.push(pgid);
        if (unit && !rec.units.includes(unit)) rec.units.push(unit);
        if (!rec.scratchDirs.includes(sessionDir)) rec.scratchDirs.push(sessionDir);
        rec.slice = slice;
        rec.unit = unit;
        rec.containment = "systemd";
        return rec;
      });
      if (keeperBin && watchSockPath) startKeeper(sessionId);
      return {
        sessionId,
        app,
        args: argv,
        pid,
        pgid,
        home,
        slice,
        unit,
        containment: "systemd",
        ...(launched.exitedEarly ? { exitedEarly: true } : {}),
        ...(launched.stderr ? { stderr: String(launched.stderr).slice(0, MAX_STDERR) } : {}),
      };
    }

    // Degraded PGID-only fallback path (explicit --unsafe-no-systemd).
    const spawned = await new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(app, argv, {
          cwd: typeof cwd === "string" && cwd ? cwd : undefined,
          env: childEnv,
          detached: true,
          shell: false,
          stdio: ["ignore", "ignore", "pipe"],
        });
      } catch (err) {
        reject(launchError(`Failed to launch ${app}: ${err?.message || err}`, {
          app,
          cause: err?.code,
        }));
        return;
      }
      let settled = false;
      let stderr = "";
      let timer = null;
      const onStderr = (chunk) => {
        if (stderr.length >= MAX_STDERR) return;
        stderr += chunk.toString("utf8").slice(0, MAX_STDERR - stderr.length);
      };
      child.stderr?.on("data", onStderr);
      const cleanupStartup = () => {
        if (timer) clearTimeout(timer);
        child.removeListener("error", onError);
        child.removeListener("exit", onExit);
      };
      const succeed = (info = {}) => {
        if (settled) return;
        settled = true;
        cleanupStartup();
        child.on("error", () => {});
        resolve({ child, stderr, ...info });
      };
      const fail = (error) => {
        if (settled) return;
        settled = true;
        cleanupStartup();
        child.on("error", () => {});
        reject(error);
      };
      const onError = (err) => {
        fail(launchError(`Failed to launch ${app}: ${err?.message || err}`, {
          app,
          cause: err?.code,
          stderr,
        }));
      };
      const onExit = (code, signal) => {
        if (code === 0 && !signal) {
          succeed({ exitedEarly: true, exitCode: 0 });
          return;
        }
        fail(launchError(
          `Application exited during startup (${signal ? `signal ${signal}` : `exit code ${code}`})`,
          { app, exitCode: code, signal, stderr },
        ));
      };
      child.once("error", onError);
      child.once("exit", onExit);
      timer = setTimeout(() => succeed(), grace);
    });

    const { child, stderr, exitedEarly } = spawned;
    const pid = child.pid;
    if (!Number.isInteger(pid) || pid <= 0) {
      throw launchError(`Failed to launch ${app}: process did not start`, { app, stderr });
    }
    const pgid = pid;
    updateSession(sessionId, (rec) => {
      if (!Array.isArray(rec.pids)) rec.pids = [];
      if (!Array.isArray(rec.pgids)) rec.pgids = [];
      if (!Array.isArray(rec.scratchDirs)) rec.scratchDirs = [];
      if (!rec.pids.includes(pid)) rec.pids.push(pid);
      if (!rec.pgids.includes(pgid)) rec.pgids.push(pgid);
      if (!rec.scratchDirs.includes(sessionDir)) rec.scratchDirs.push(sessionDir);
      rec.containment = "pgid";
      return rec;
    });
    if (keeperBin && watchSockPath) startKeeper(sessionId);
    child.unref?.();
    child.stderr?.unref?.();
    return {
      sessionId,
      app,
      args: argv,
      pid,
      pgid,
      home,
      slice: null,
      unit: null,
      containment: "pgid",
      ...(exitedEarly ? { exitedEarly: true } : {}),
      ...(stderr ? { stderr: stderr.slice(0, MAX_STDERR) } : {}),
    };
  };

  const recordClipboardWrite = (sessionId, { previousText, writtenText } = {}) => {
    assertSessionId(sessionId);
    let saved = null;
    updateSession(sessionId, (rec) => {
      const existing = rec.clipboard && typeof rec.clipboard === "object" ? rec.clipboard : null;
      const hadPrevious = existing && Object.prototype.hasOwnProperty.call(existing, "previousText");
      const previous = hadPrevious
        ? existing.previousText
        : (previousText === undefined ? null : previousText);
      const written = writtenText === undefined ? null : writtenText;
      rec.clipboard = {
        ...(existing || {}),
        previousText: previous,
        writtenText: written,
        writtenAt: Date.now(),
        agentWrote: true,
      };
      saved = rec.clipboard;
      return rec;
    });
    return saved;
  };

  const isSafeScratchDir = (dir) => {
    if (typeof dir !== "string" || !dir) return null;
    const resolved = path.resolve(dir);
    if (resolved === sessionsRootResolved) return null;
    if (!resolved.startsWith(`${sessionsRootResolved}${path.sep}`)) return null;
    return resolved;
  };

  const extractWindowIds = (windows) => {
    if (!Array.isArray(windows)) return [];
    const ids = [];
    for (const win of windows) {
      if (win === null || win === undefined) continue;
      if (typeof win === "object") {
        const id = win.id ?? win.windowId ?? win.window_id;
        if (id !== undefined && id !== null && id !== "") ids.push(id);
      } else if (win !== "") {
        ids.push(win);
      }
    }
    return ids;
  };

  const cleanupDesktopSession = async (sessionId, { termMs = 2000 } = {}) => {
    assertSessionId(sessionId);
    const record = ledger.read(sessionId) || null;
    const pids = [...new Set((Array.isArray(record?.pids) ? record.pids : [])
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0))];
    const pgids = [...new Set((Array.isArray(record?.pgids) ? record.pgids : [])
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0))];
    const windowIds = extractWindowIds(record?.windows);
    const clipboard = record?.clipboard && typeof record.clipboard === "object" ? record.clipboard : null;
    const agentWroteClipboard = Boolean(
      clipboard && (
        clipboard.agentWrote === true ||
        (Object.prototype.hasOwnProperty.call(clipboard, "writtenText") && clipboard.writtenText !== undefined)
      ),
    );
    const recordedScratch = (Array.isArray(record?.scratchDirs) ? record.scratchDirs : [])
      .map(isSafeScratchDir)
      .filter(Boolean);

    // 1. Stop new synthetic input and release held keys/buttons first.
    let releasedInput = false;
    if (driver && typeof driver.releaseInput === "function") {
      try {
        await driver.releaseInput({ sessionId });
        releasedInput = true;
      } catch {
        releasedInput = false;
      }
    }

    // 2. Driver session cleanup (windows, overlays, portals, AT-SPI, etc.).
    if (driver && typeof driver.sessionCleanup === "function") {
      try {
        await driver.sessionCleanup({ sessionId, pids, pgids, windowIds });
      } catch {
        /* best effort: slice stop, process group kill and verification still run */
      }
    }

    // 3. Disarm keeper, stop the systemd session slice (with cgroup.kill
    //    backstop inside systemd.stopSessionSlice) and kill recorded PGIDs.
    let keeperDisarmed = false;
    try {
      keeperDisarmed = Boolean(disarmKeeper(sessionId));
    } catch {
      keeperDisarmed = false;
    }

    const recordedSlice = record?.slice || null;
    const shouldStopSlice = Boolean(
      systemd
      && typeof systemd.stopSessionSlice === "function"
      && (
        recordedSlice
        || record?.unit
        || (Array.isArray(record?.units) && record.units.length > 0)
        || record?.containment === "systemd"
      ),
    );
    let stopResult = null;
    if (shouldStopSlice) {
      try {
        stopResult = await systemd.stopSessionSlice(sessionId, { termMs });
      } catch (err) {
        stopResult = {
          slice: recordedSlice || sanitizeSessionSliceName(sessionId),
          stopped: false,
          cgroupKilled: false,
          remainingPids: [],
          error: err?.message || String(err),
        };
      }
    }
    await Promise.all(pgids.map(async (pgid) => {
      try {
        await killProcessGroup(pgid, { termMs });
      } catch {
        /* verification below reports remaining groups */
      }
    }));

    // 4. Conditional clipboard restore: only when the agent wrote it.
    let clipboardRestored = false;
    if (agentWroteClipboard && driver && typeof driver.clipboardRestore === "function") {
      try {
        const res = await driver.clipboardRestore({
          sessionId,
          expectedCurrent: clipboard.writtenText ?? "",
          restoreText: clipboard.previousText ?? "",
        });
        clipboardRestored = res?.restored !== false;
      } catch {
        clipboardRestored = false;
      }
    }

    // 5. Remove per-session scratch directory.
    const scratchSet = new Set(recordedScratch);
    const computedSessionDir = isSafeScratchDir(path.join(sessionsRootResolved, sessionId));
    if (computedSessionDir) scratchSet.add(computedSessionDir);
    const scratchDirs = [...scratchSet];
    for (const dir of scratchDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* verification below reports remaining directories */
      }
    }

    // 6. Verify clean resources and slice emptiness.
    const verification = verifyCleanResources({
      pids,
      pgids,
      sessionId,
      scratchDirs,
    });
    const sliceRemainingPids = Array.isArray(stopResult?.remainingPids)
      ? stopResult.remainingPids.map(Number).filter((n) => Number.isInteger(n) && n > 0)
      : [];
    const remainingPids = [...new Set([...verification.remainingPids, ...sliceRemainingPids])]
      .sort((a, b) => a - b);
    const slice = stopResult?.slice || recordedSlice || null;
    const sliceClean = !slice || (
      stopResult !== null
      && stopResult.stopped === true
      && sliceRemainingPids.length === 0
    );
    const verified = verification.clean && sliceClean;

    if (record) {
      try {
        updateSession(sessionId, (draft) => {
          draft.status = verified ? "verified" : "closing";
          draft.closingAt = verified ? draft.closingAt ?? null : Date.now();
          draft.cleanup = {
            verified,
            slice,
            remainingPids,
            remainingPgids: verification.remainingPgids,
            remainingDirs: verification.remainingDirs,
            clipboardRestored,
            releasedInput,
            at: Date.now(),
          };
          return draft;
        });
      } catch { /* best effort ledger update */ }
    }

    return {
      verified,
      slice,
      remainingPids,
      remainingPgids: verification.remainingPgids,
      remainingDirs: verification.remainingDirs,
      clipboardRestored,
      releasedInput,
      cgroupKilled: Boolean(stopResult?.cgroupKilled),
      keeperDisarmed,
    };
  };

  const sweepStaleSessions = async ({ activeSessionIds = [] } = {}) => {
    const active = new Set(Array.isArray(activeSessionIds) ? activeSessionIds : []);
    const sweptSessions = [];
    const sweptDirs = new Set();
    const records = typeof ledger.list === "function" ? ledger.list() : [];
    for (const rec of records) {
      if (!rec || typeof rec.id !== "string" || active.has(rec.id)) continue;
      const keeperPid = Number(rec.keeper?.pid);
      if (Number.isInteger(keeperPid) && keeperPid > 0) {
        try { process.kill(keeperPid, "SIGTERM"); } catch { /* already gone */ }
      }
      if (
        systemd
        && typeof systemd.stopSessionSlice === "function"
        && (
          rec.slice
          || rec.unit
          || rec.containment === "systemd"
          || (Array.isArray(rec.units) && rec.units.length > 0)
        )
      ) {
        try {
          await systemd.stopSessionSlice(rec.id, { termMs: 500 });
        } catch { /* continue sweeping */ }
      }
      const pgids = Array.isArray(rec.pgids) ? rec.pgids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
      await Promise.all(pgids.map(async (pgid) => {
        try { await killProcessGroup(pgid, { termMs: 300 }); } catch { /* ignore */ }
      }));
      for (const dir of Array.isArray(rec.scratchDirs) ? rec.scratchDirs : []) {
        const safe = isSafeScratchDir(dir);
        if (!safe) continue;
        try {
          fs.rmSync(safe, { recursive: true, force: true });
          sweptDirs.add(safe);
        } catch { /* ignore */ }
      }
      try { ledger.remove(rec.id); } catch { /* ignore */ }
      sweptSessions.push(rec.id);
    }

    let entries = [];
    try {
      entries = fs.readdirSync(sessionsRootResolved, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (active.has(entry.name)) continue;
      const full = isSafeScratchDir(path.join(sessionsRootResolved, entry.name));
      if (!full) continue;
      try {
        fs.rmSync(full, { recursive: true, force: true });
        sweptDirs.add(full);
      } catch { /* ignore */ }
    }

    let sweptSlices = [];
    if (systemd && typeof systemd.sweepStaleSlices === "function") {
      try {
        const res = await systemd.sweepStaleSlices({ activeSessionIds: [...active] });
        sweptSlices = Array.isArray(res?.swept) ? res.swept : [];
      } catch { /* ignore */ }
    }

    return {
      sweptSessions,
      sweptDirs: [...sweptDirs],
      sweptSlices,
    };
  };

  return {
    prepareSessionScratch,
    launchApp,
    recordClipboardWrite,
    cleanupDesktopSession,
    startKeeper,
    disarmKeeper,
    sweepStaleSessions,
  };
}
