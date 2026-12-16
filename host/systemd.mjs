// Pure argv-only systemd --user containment layer for host sessions.
// Every command is executed with an argument array and shell: false; this file
// never builds shell strings and never passes shell: true to a child process.
import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DESKTOP_ERROR, DesktopError } from "../shared/desktop-protocol.mjs";
import { HOST_ERROR } from "../shared/host-protocol.mjs";
import { sleep } from "../shared/session-runtime.mjs";

const MAX_STDERR = 4096;
const DEFAULT_STARTUP_GRACE_MS = 150;
const KILL_GRACE_MS = 1000;
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function parseKernelVersion(release) {
  const text = typeof release === "string" ? release : String(release ?? "");
  const match = /^(\d+)\.(\d+)/.exec(text.trim());
  if (!match) {
    return { major: 0, minor: 0, supportsCgroupKill: false };
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return {
    major,
    minor,
    supportsCgroupKill: major > 5 || (major === 5 && minor >= 14),
  };
}

function sanitizeSegment(sessionId) {
  if (typeof sessionId !== "string" || !sessionId.trim()) {
    const err = new Error("sessionId must be a non-empty string");
    err.code = "EINVAL";
    throw err;
  }
  let safe = sessionId.replace(/[^A-Za-z0-9_-]/g, "-").replace(/^-+/, "");
  if (!safe) safe = "session";
  if (safe.length > 120) safe = safe.slice(0, 120);
  return safe;
}

export function sanitizeSessionSliceName(sessionId) {
  if (typeof sessionId === "string" && SESSION_ID_PATTERN.test(sessionId)) {
    const plain = sessionId.replace(/[^A-Za-z0-9_-]/g, "-");
    return `ridealong-${plain.length > 100 ? plain.slice(0, 100) : plain}.slice`;
  }
  return `ridealong-${sanitizeSegment(sessionId)}.slice`;
}

export function createSystemdContainment({
  runner,
  systemctlBin = "systemctl",
  systemdRunBin = "systemd-run",
  cgroupRoot = "/sys/fs/cgroup",
  unsafeNoSystemd = false,
  logger = console,
  kernelRelease,
  startupGraceMs = DEFAULT_STARTUP_GRACE_MS,
  env,
} = {}) {
  const fsModule = fs;
  const root = path.resolve(cgroupRoot);
  const kernel = parseKernelVersion(kernelRelease || os.release());
  const supportsCgroupKill = kernel.supportsCgroupKill;
  const graceMs = Number.isFinite(Number(startupGraceMs))
    ? Math.max(0, Number(startupGraceMs))
    : DEFAULT_STARTUP_GRACE_MS;

  const defaultRunner = (bin, args, options = {}) => new Promise((resolve) => {
    const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : 15000;
    execFile(
      bin,
      args,
      {
        env: options.env || process.env,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        shell: false,
      },
      (err, stdout, stderr) => {
        const code = err
          ? (typeof err.code === "number" ? err.code : 1)
          : 0;
        resolve({
          code,
          stdout: stdout === undefined ? "" : String(stdout),
          stderr: stderr === undefined ? "" : String(stderr),
          error: err || null,
        });
      },
    );
  });

  const normalizeResult = (result) => {
    if (result && typeof result === "object") {
      const rawCode = result.code ?? result.status;
      let code = Number.isFinite(Number(rawCode)) ? Number(rawCode) : 0;
      if (!Number.isFinite(Number(rawCode)) && result.error) {
        code = typeof result.error.code === "number" ? result.error.code : 1;
      }
      return {
        code,
        stdout: result.stdout === undefined || result.stdout === null ? "" : String(result.stdout),
        stderr: result.stderr === undefined || result.stderr === null ? "" : String(result.stderr),
        error: result.error || null,
      };
    }
    return { code: 0, stdout: "", stderr: "", error: null };
  };

  const rawRunner = typeof runner === "function" ? runner : defaultRunner;

  const safeRun = async (bin, args, options = {}) => {
    try {
      return normalizeResult(await rawRunner(bin, args, options));
    } catch (err) {
      return {
        code: typeof err?.code === "number" ? err.code : 1,
        stdout: "",
        stderr: err?.message ? String(err.message) : String(err),
        error: err,
      };
    }
  };

  const systemdUnavailableError = (detail = "") => {
    const message = "systemd user manager is unavailable. Start a systemd user session "
      + "(loginctl enable-linger / ensure systemd --user is running), or pass "
      + "--unsafe-no-systemd to allow degraded PGID-only containment without cgroup kill.";
    const err = new Error(message);
    err.code = HOST_ERROR.SYSTEMD_UNAVAILABLE;
    err.details = {
      remediation: "Enable the systemd user manager or pass --unsafe-no-systemd (degraded cleanup).",
      detail: typeof detail === "string" ? detail.trim() : "",
    };
    return err;
  };

  const probeSystemd = async () => {
    const running = await safeRun(systemctlBin, ["--user", "is-system-running"]);
    const state = (running.stdout.trim().split(/\r?\n/)[0] || "").trim().toLowerCase();
    if (["running", "degraded", "starting", "initializing", "maintenance"].includes(state)) {
      return { available: true, state, detail: "" };
    }
    if (running.code === 0 && state === "") {
      return { available: true, state: "running", detail: "" };
    }
    const showEnv = await safeRun(systemctlBin, ["--user", "show-environment"]);
    if (showEnv.code === 0 && !showEnv.error) {
      return { available: true, state: "show-environment", detail: "" };
    }
    return {
      available: false,
      state: state || "unavailable",
      detail: [running.stderr, showEnv.stderr].filter(Boolean).join(" ").trim(),
    };
  };

  const isAvailable = async () => {
    const probe = await probeSystemd();
    if (!probe.available && !unsafeNoSystemd) {
      throw systemdUnavailableError(probe.detail);
    }
    return probe.available;
  };

  const cgroupPathFromRel = (rel) => {
    const trimmed = typeof rel === "string" ? rel.trim().split(/\r?\n/)[0]?.trim() : "";
    if (!trimmed || trimmed === "/") return null;
    const full = path.resolve(root, `.${trimmed.startsWith("/") ? trimmed : `/${trimmed}`}`);
    if (full !== root && !full.startsWith(`${root}${path.sep}`)) return null;
    return full;
  };

  const resolveCgroup = async (slice) => {
    const res = await safeRun(systemctlBin, [
      "--user", "show", "-p", "ControlGroup", "--value", slice,
    ]);
    if (res.code !== 0) return null;
    return cgroupPathFromRel(res.stdout);
  };

  const dirExists = (dir) => {
    try {
      return fsModule.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  };

  const fileExists = (file) => {
    try {
      return fsModule.statSync(file).isFile();
    } catch {
      return false;
    }
  };

  const enumerateCgroupPids = (cgroupPath) => {
    if (!cgroupPath || !dirExists(cgroupPath)) return [];
    const pids = new Set();
    const walk = (dir, depth) => {
      if (depth > 12) return;
      try {
        const raw = fsModule.readFileSync(path.join(dir, "cgroup.procs"), "utf8");
        for (const line of raw.split(/\r?\n/)) {
          const n = Number(line.trim());
          if (Number.isInteger(n) && n > 0) pids.add(n);
        }
      } catch {
        /* cgroup.procs may not exist in synthetic test trees */
      }
      let entries = [];
      try {
        entries = fsModule.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        walk(path.join(dir, entry.name), depth + 1);
      }
    };
    walk(cgroupPath, 0);
    return [...pids].sort((a, b) => a - b);
  };

  const iterativeKillCgroup = async (cgroupPath, { termMs = 2000, pollMs = 50 } = {}) => {
    let pids = enumerateCgroupPids(cgroupPath);
    if (pids.length === 0) return [];
    for (const pid of pids) {
      try { process.kill(pid, "SIGTERM"); } catch { /* ESRCH or EPERM */ }
    }
    const termDeadline = Date.now() + Math.max(0, Number(termMs) || 0);
    while (Date.now() < termDeadline) {
      pids = enumerateCgroupPids(cgroupPath);
      if (pids.length === 0) return [];
      await sleep(Math.min(Math.max(1, Number(pollMs) || 1), Math.max(1, termDeadline - Date.now())));
    }
    pids = enumerateCgroupPids(cgroupPath);
    for (const pid of pids) {
      try { process.kill(pid, "SIGKILL"); } catch { /* ESRCH or EPERM */ }
    }
    const killDeadline = Date.now() + Math.max(KILL_GRACE_MS, Number(termMs) || 0);
    while (Date.now() < killDeadline) {
      pids = enumerateCgroupPids(cgroupPath);
      if (pids.length === 0) return [];
      await sleep(pollMs);
    }
    return enumerateCgroupPids(cgroupPath);
  };

  const listSliceUnits = async (slice) => {
    const res = await safeRun(systemctlBin, [
      "--user", "list-units", "--plain", "--no-legend", slice,
    ]);
    if (!res.stdout.trim()) return [];
    const units = [];
    for (const line of res.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const name = trimmed.split(/\s+/)[0];
      if (name && name.includes(".")) units.push(name);
    }
    return units;
  };

  const stopSlice = async (slice, { termMs = 2000 } = {}) => {
    // 1. Stop the whole session slice through systemd.
    await safeRun(systemctlBin, ["--user", "stop", slice]);

    // 2. Resolve the slice cgroup and use cgroup.kill as a backstop if the
    //    slice is still populated and the kernel supports it (Linux 5.14+).
    let cgroupPath = null;
    try {
      cgroupPath = await resolveCgroup(slice);
    } catch {
      cgroupPath = null;
    }

    let cgroupKilled = false;
    const killFile = cgroupPath ? path.join(cgroupPath, "cgroup.kill") : null;
    if (killFile && supportsCgroupKill && dirExists(cgroupPath) && fileExists(killFile)) {
      try {
        fsModule.writeFileSync(killFile, "1");
        cgroupKilled = true;
      } catch (err) {
        logger?.warn?.(`ridealong host: failed to write cgroup.kill for ${slice}: ${err?.message || err}`);
      }
    }

    let remainingPids = enumerateCgroupPids(cgroupPath);
    if (remainingPids.length > 0) {
      if (!cgroupKilled) {
        remainingPids = await iterativeKillCgroup(cgroupPath, { termMs });
      } else {
        const deadline = Date.now() + Math.max(0, Number(termMs) || 0);
        while (remainingPids.length > 0 && Date.now() < deadline) {
          await sleep(25);
          remainingPids = enumerateCgroupPids(cgroupPath);
        }
      }
    }
    if (remainingPids.length === 0 && cgroupKilled) {
      // cgroup.kill can be asynchronous on older kernels; give it a brief moment.
      await sleep(10);
      remainingPids = enumerateCgroupPids(cgroupPath);
    }

    // If cgroup.kill was unavailable and some PIDs survived the first pass, retry.
    if (remainingPids.length > 0 && !cgroupKilled) {
      remainingPids = await iterativeKillCgroup(cgroupPath, { termMs: Math.max(500, termMs) });
    }

    const activeUnits = await listSliceUnits(slice);
    const stopped = activeUnits.length === 0 && remainingPids.length === 0;
    return {
      slice,
      stopped,
      cgroupKilled,
      remainingPids,
      activeUnits,
    };
  };

  const stopSessionSlice = async (sessionId, { termMs = 2000 } = {}) => {
    const slice = sanitizeSessionSliceName(sessionId);
    return stopSlice(slice, { termMs });
  };

  const sweepStaleSlices = async ({ activeSessionIds = [] } = {}) => {
    const activeSlices = new Set();
    for (const id of Array.isArray(activeSessionIds) ? activeSessionIds : []) {
      try { activeSlices.add(sanitizeSessionSliceName(id)); } catch { /* ignore invalid ids */ }
    }
    const res = await safeRun(systemctlBin, [
      "--user", "list-units", "--all", "--plain", "--no-legend", "ridealong-*.slice",
    ]);
    const slices = [];
    const seen = new Set();
    for (const line of res.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const name = trimmed.split(/\s+/)[0];
      if (!/^ridealong-[A-Za-z0-9_-]+\.slice$/.test(name)) continue;
      if (seen.has(name)) continue;
      seen.add(name);
      slices.push(name);
    }
    const activeBases = [...activeSlices].map((name) => name.replace(/\.slice$/u, ""));
    const isAncestorOfActive = (slice) => {
      const base = slice.replace(/\.slice$/u, "");
      return activeBases.some((activeBase) => activeBase.startsWith(`${base}-`));
    };
    const swept = [];
    for (const slice of slices) {
      if (activeSlices.has(slice)) continue;
      if (isAncestorOfActive(slice)) continue;
      await stopSlice(slice);
      swept.push(slice);
    }
    return { swept };
  };

  const validateLaunch = (app, args) => {
    if (typeof app !== "string" || !app || app.includes("\0")) {
      throw new DesktopError(DESKTOP_ERROR.LAUNCH_DENIED, "Launch requires a non-empty executable without NUL bytes");
    }
    if (args === undefined) return [];
    if (!Array.isArray(args)) {
      throw new DesktopError(DESKTOP_ERROR.LAUNCH_DENIED, "Launch arguments must be an array of strings");
    }
    const out = [];
    for (const arg of args) {
      if (typeof arg !== "string" || arg.includes("\0")) {
        throw new DesktopError(DESKTOP_ERROR.LAUNCH_DENIED, "Launch arguments must be strings without NUL bytes");
      }
      out.push(arg);
    }
    return out;
  };

  const launchError = (app, message, details = {}) => {
    const stderr = typeof details.stderr === "string" ? details.stderr.trim() : "";
    return new DesktopError(
      DESKTOP_ERROR.LAUNCH_DENIED,
      stderr ? `${message}: ${stderr}` : message,
      { app, ...details },
    );
  };

  const defaultSpawnLaunch = (bin, args, spawnOptions, meta = {}) => new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, args, spawnOptions);
    } catch (err) {
      reject(launchError(meta.app, `Failed to launch via systemd-run: ${err?.message || err}`, {
        cause: err?.code,
      }));
      return;
    }
    let settled = false;
    let stderr = "";
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      child.removeListener("error", onError);
      child.removeListener("exit", onExit);
      fn(value);
    };
    const onError = (err) => {
      finish(reject, launchError(meta.app, `Failed to launch via systemd-run: ${err?.message || err}`, {
        cause: err?.code,
        stderr,
      }));
    };
    const onExit = (code, signal) => {
      if (code === 0 && !signal) {
        child.unref?.();
        child.stderr?.unref?.();
        finish(resolve, { pid: child.pid, pgid: child.pid, exitedEarly: true, stderr });
        return;
      }
      finish(reject, launchError(meta.app, "systemd-run exited before the application started", {
        exitCode: code,
        signal,
        stderr,
      }));
    };
    child.stderr?.on("data", (chunk) => {
      if (stderr.length >= MAX_STDERR) return;
      stderr += chunk.toString("utf8").slice(0, MAX_STDERR - stderr.length);
    });
    child.once("error", onError);
    child.once("exit", onExit);
    timer = setTimeout(() => {
      child.unref?.();
      child.stderr?.unref?.();
      finish(resolve, { pid: child.pid, pgid: child.pid, stderr });
    }, Math.max(0, Number(meta.startupGraceMs ?? graceMs) || 0));
  });

  const launchInSessionSlice = async ({
    sessionId,
    app,
    args = [],
    cwd,
    env: launchEnv,
    description,
  } = {}) => {
    if (typeof sessionId !== "string" || !sessionId) {
      throw new DesktopError(DESKTOP_ERROR.INVALID_ARGS, "launchInSessionSlice requires a sessionId");
    }
    const available = await isAvailable();
    if (!available) {
      throw systemdUnavailableError("systemd-run is unavailable; caller must use PGID fallback");
    }
    const argv = validateLaunch(app, args);
    if (cwd !== undefined && cwd !== null) {
      if (typeof cwd !== "string" || !cwd || cwd.includes("\0")) {
        throw new DesktopError(DESKTOP_ERROR.LAUNCH_DENIED, "Launch cwd must be a non-empty path");
      }
    }
    const slice = sanitizeSessionSliceName(sessionId);
    const segment = sanitizeSegment(sessionId).slice(0, 80);
    const unit = `ridealong-app-${segment}-${crypto.randomBytes(4).toString("hex")}.scope`;

    const spawnEnv = launchEnv && typeof launchEnv === "object"
      ? { ...launchEnv }
      : { ...process.env };
    spawnEnv.RIDEALONG_SESSION_ID = sessionId;

    const setenvKeys = [
      "RIDEALONG_SESSION_ID",
      "DISPLAY",
      "WAYLAND_DISPLAY",
      "HOME",
      "DBUS_SESSION_BUS_ADDRESS",
      "XDG_RUNTIME_DIR",
      "XDG_SESSION_TYPE",
      "GTK_MODULES",
      "NO_AT_BRIDGE",
    ];
    const setenvFlags = [];
    const added = new Set();
    for (const key of setenvKeys) {
      const value = key === "RIDEALONG_SESSION_ID" ? sessionId : spawnEnv[key];
      if (value === undefined || value === null) continue;
      const text = String(value);
      if (!text || text.includes("\0")) continue;
      setenvFlags.push(`--setenv=${key}=${text}`);
      added.add(key);
    }
    if (!added.has("RIDEALONG_SESSION_ID")) {
      setenvFlags.unshift(`--setenv=RIDEALONG_SESSION_ID=${sessionId}`);
    }

    const runArgs = [
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      `--slice=${slice}`,
      `--unit=${unit}`,
    ];
    if (typeof cwd === "string" && cwd) runArgs.push(`--working-directory=${cwd}`);
    if (description) {
      const desc = String(description).replace(/[\r\n\0]/g, " ").trim();
      if (desc) runArgs.push(`--description=${desc}`);
    }
    runArgs.push(...setenvFlags, "--", app, ...argv);

    // The private session bus is passed to the launched app with --setenv,
    // but systemd-run itself must reach the user manager (private systemd
    // socket / real session bus), not that private bus.
    const systemdRunEnv = { ...spawnEnv };
    delete systemdRunEnv.DBUS_SESSION_BUS_ADDRESS;
    delete systemdRunEnv.DBUS_STARTER_ADDRESS;
    delete systemdRunEnv.DBUS_STARTER_BUS_TYPE;
    const spawnOptions = {
      cwd: typeof cwd === "string" && cwd ? cwd : undefined,
      env: systemdRunEnv,
      detached: true,
      shell: false,
      stdio: ["ignore", "ignore", "pipe"],
    };
    const spawnFn = typeof rawRunner.spawn === "function"
      ? rawRunner.spawn
      : (bin, a, opts, meta) => defaultSpawnLaunch(bin, a, opts, meta);

    let result;
    try {
      result = await spawnFn(systemdRunBin, runArgs, spawnOptions, {
        startupGraceMs: graceMs,
        app,
      });
    } catch (err) {
      if (err instanceof DesktopError) throw err;
      throw launchError(app, `Failed to launch via systemd-run: ${err?.message || err}`, {
        cause: err?.code,
      });
    }
    if (!result || !Number.isInteger(Number(result.pid)) || Number(result.pid) <= 0) {
      throw launchError(app, "systemd-run did not report a process id");
    }
    const pid = Number(result.pid);
    const pgid = Number.isInteger(Number(result.pgid)) && Number(result.pgid) > 0
      ? Number(result.pgid)
      : pid;
    return {
      pid,
      pgid,
      slice,
      unit,
      scope: unit,
      ...(result.exitedEarly ? { exitedEarly: true } : {}),
      ...(result.stderr ? { stderr: String(result.stderr).slice(0, MAX_STDERR) } : {}),
    };
  };

  return {
    systemctlBin,
    systemdRunBin,
    cgroupRoot: root,
    unsafeNoSystemd: Boolean(unsafeNoSystemd),
    kernel,
    supportsCgroupKill,
    isAvailable,
    probeSystemd,
    launchInSessionSlice,
    stopSessionSlice,
    stopSlice,
    sweepStaleSlices,
    resolveCgroup,
    enumerateCgroupPids,
  };
}
