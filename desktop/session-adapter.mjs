// Container/host session adapter for desktop launches, clipboard snapshots and
// ordered teardown. All process launches are argv arrays with shell: false.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DESKTOP_ERROR, DesktopError } from "../shared/desktop-protocol.mjs";
import {
  findPidsByEnvMarker,
  isPidAlive,
  killPids,
  killProcessGroup,
  readProcessAncestry,
  verifyCleanResources,
} from "../shared/session-runtime.mjs";
import {
  isSafeSessionBusSocket,
  resolveA11yBusAddress,
  sessionBusSocketPath,
  startSessionBus,
  stopSessionBus,
} from "../shared/session-bus.mjs";

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHELL_METACHARACTERS = /[;&|`$<>(){}\[\]!'"\\*?~\n\r\t]/;
const SAFE_EXECUTABLE = /^[A-Za-z0-9._/@+,:=-]+$/;
const MAX_STDERR = 4096;
const DEFAULT_STARTUP_GRACE_MS = 120;

const invalidSession = (sessionId) => new DesktopError(
  DESKTOP_ERROR.INVALID_ARGS,
  `Invalid session id: ${JSON.stringify(sessionId)}`,
);

const emptyRecord = (sessionId) => ({
  v: 1,
  id: sessionId,
  label: `session ${sessionId}`,
  mode: "auto",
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
  sessionBus: null,
  turns: [],
  closeAttempts: 0,
  incidents: [],
});

const sendInitCommand = (sockPath, payload, timeoutMs = 300) => {
  if (typeof sockPath !== "string" || !sockPath) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let sock = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { sock?.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    try {
      if (!fs.existsSync(sockPath)) {
        finish(false);
        return;
      }
      sock = net.createConnection(sockPath);
    } catch {
      finish(false);
      return;
    }
    sock.unref?.();
    timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    sock.on("error", () => finish(false));
    sock.on("connect", () => {
      try {
        sock.write(`${JSON.stringify(payload)}\n`, () => {
          try { sock.end(); } catch { /* ignore */ }
          finish(true);
        });
      } catch {
        finish(false);
      }
    });
  });
};

export function createDesktopSessionAdapter({
  driver,
  ledger,
  initSock = process.env.RIDEALONG_INIT_SOCK || "",
  sessionsRoot = "/tmp/ridealong/sessions",
  sharedFiles = process.env.RIDEALONG_FILES,
  display = process.env.DISPLAY || ":99",
  dbusAddress = process.env.DBUS_SESSION_BUS_ADDRESS,
  allowlist,
  isolateSessionBus = true,
} = {}) {
  if (!ledger || typeof ledger.read !== "function" || typeof ledger.write !== "function") {
    throw new TypeError("createDesktopSessionAdapter requires a ledger store");
  }
  const sessionsRootResolved = path.resolve(sessionsRoot);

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
      return rec;
    });
    return { sessionId, sessionDir, home, homeDir: home };
  };

  let a11yBusAddress = null;
  const getA11yBusAddress = () => {
    if (a11yBusAddress) return a11yBusAddress;
    a11yBusAddress = resolveA11yBusAddress({ sharedBusAddress: dbusAddress, env: process.env });
    return a11yBusAddress;
  };

  const discardSessionBus = async (sessionId, bus) => {
    if (!bus) return;
    try { await stopSessionBus(bus, { termMs: 400 }); } catch { /* best effort */ }
    try {
      updateSession(sessionId, (rec) => {
        if (rec.sessionBus && Number(rec.sessionBus.pid) === Number(bus.pid)) rec.sessionBus = null;
        return rec;
      });
    } catch { /* ignore */ }
    if (Number.isInteger(Number(bus.pgid)) && Number(bus.pgid) > 1) {
      await sendInitCommand(initSock, { op: "unregister", session: sessionId, pgid: Number(bus.pgid) }, 300);
    }
  };

  const ensureSessionBus = async (sessionId, { sessionDir, home } = {}) => {
    const existing = ledger.read(sessionId)?.sessionBus;
    const existingPid = Number(existing?.pid);
    const existingSocket = typeof existing?.socket === "string" ? existing.socket : "";
    if (Number.isInteger(existingPid) && existingPid > 0
      && isPidAlive(existingPid) && existingSocket && fs.existsSync(existingSocket)) {
      return { pid: existingPid, pgid: Number(existing.pgid) || existingPid, address: existing.address, socket: existingSocket, reused: true };
    }
    if (existing && Number.isInteger(existingPid) && existingPid > 0 && isPidAlive(existingPid)) {
      await stopSessionBus(existing, { termMs: 300 });
    }
    if (!isolateSessionBus) return null;
    const socket = sessionBusSocketPath(sessionId, { sessionDir });
    const a11y = getA11yBusAddress();
    const bus = await startSessionBus({
      sessionId,
      socketPath: socket,
      env: {
        ...process.env,
        ...(display ? { DISPLAY: display } : {}),
        ...(home ? { HOME: home } : {}),
        GTK_MODULES: "gail:atk-bridge",
        NO_AT_BRIDGE: "0",
        ...(a11y ? { AT_SPI_BUS_ADDRESS: a11y } : {}),
      },
    });
    if (!bus) return null;
    const info = {
      pid: bus.pid,
      pgid: bus.pgid,
      address: bus.address,
      socket: bus.socket,
      startedAt: bus.startedAt,
    };
    updateSession(sessionId, (rec) => {
      rec.sessionBus = info;
      if (!Array.isArray(rec.scratchDirs)) rec.scratchDirs = [];
      if (sessionDir && !rec.scratchDirs.includes(sessionDir)) rec.scratchDirs.push(sessionDir);
      return rec;
    });
    await sendInitCommand(initSock, { op: "register", session: sessionId, pgid: bus.pgid }, 300);
    return { ...info, reused: false };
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
    } else {
      if (/\s/.test(app) || !SAFE_EXECUTABLE.test(app)) {
        throw new DesktopError(DESKTOP_ERROR.LAUNCH_DENIED, "Executable must be a plain name or path without shell characters or whitespace");
      }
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

  const buildLaunchEnv = (sessionId, home, extraEnv, { busAddress, a11yAddress } = {}) => {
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
    delete baseEnv.DBUS_STARTER_ADDRESS;
    delete baseEnv.DBUS_STARTER_BUS_TYPE;
    const launchBusAddress = busAddress || dbusAddress;
    return {
      ...baseEnv,
      RIDEALONG_SESSION_ID: sessionId,
      DISPLAY: display,
      HOME: home,
      GTK_MODULES: "gail:atk-bridge",
      NO_AT_BRIDGE: "0",
      ...(launchBusAddress ? { DBUS_SESSION_BUS_ADDRESS: launchBusAddress } : {}),
      ...(a11yAddress ? { AT_SPI_BUS_ADDRESS: a11yAddress } : {}),
    };
  };

  const launchError = (message, details = {}) => {
    const stderrExcerpt = typeof details.stderr === "string" ? details.stderr.trim() : "";
    const full = stderrExcerpt ? `${message}: ${stderrExcerpt}` : message;
    return new DesktopError(DESKTOP_ERROR.LAUNCH_DENIED, full, details);
  };

  const launchApp = async ({
    sessionId,
    app,
    args = [],
    cwd,
    env,
    startupGraceMs = DEFAULT_STARTUP_GRACE_MS,
  } = {}) => {
    assertSessionId(sessionId);
    const argv = validateApp(app, args);
    if (cwd !== undefined && cwd !== null) {
      if (typeof cwd !== "string" || !cwd || cwd.includes("\0")) {
        throw new DesktopError(DESKTOP_ERROR.LAUNCH_DENIED, "Launch cwd must be a non-empty path");
      }
    }
    const { sessionDir, home } = prepareSessionScratch(sessionId);
    const a11yAddress = getA11yBusAddress();
    const sessionBus = await ensureSessionBus(sessionId, { sessionDir, home });
    const childEnv = buildLaunchEnv(sessionId, home, env, {
      busAddress: sessionBus?.address,
      a11yAddress,
    });
    const grace = Number.isFinite(Number(startupGraceMs))
      ? Math.max(0, Number(startupGraceMs))
      : DEFAULT_STARTUP_GRACE_MS;

    let launched;
    try {
      launched = await new Promise((resolve, reject) => {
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
    } catch (err) {
      if (sessionBus && !sessionBus.reused) await discardSessionBus(sessionId, sessionBus);
      throw err;
    }

    const { child, stderr, exitedEarly } = launched;
    const pid = child.pid;
    if (!Number.isInteger(pid) || pid <= 0) {
      throw launchError(`Failed to launch ${app}: process did not start`, { app, stderr });
    }
    const pgid = pid;

    updateSession(sessionId, (rec) => {
      if (!Array.isArray(rec.pids)) rec.pids = [];
      if (!Array.isArray(rec.pgids)) rec.pgids = [];
      if (!rec.pids.includes(pid)) rec.pids.push(pid);
      if (!rec.pgids.includes(pgid)) rec.pgids.push(pgid);
      if (!Array.isArray(rec.scratchDirs)) rec.scratchDirs = [];
      if (!rec.scratchDirs.includes(sessionDir)) rec.scratchDirs.push(sessionDir);
      return rec;
    });

    await sendInitCommand(initSock, { op: "register", session: sessionId, pgid }, 300);

    child.unref?.();
    child.stderr?.unref?.();

    return {
      sessionId,
      app,
      args: argv,
      pid,
      pgid,
      home,
      ...(exitedEarly ? { exitedEarly: true } : {}),
      ...(stderr ? { stderr: stderr.slice(0, MAX_STDERR) } : {}),
    };
  };

  const positiveIdSet = (values) => new Set(
    (Array.isArray(values) ? values : [])
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0),
  );

  const isLiveSessionRecord = (record) => {
    if (!record || typeof record !== "object" || typeof record.id !== "string" || !record.id) {
      return false;
    }
    if (record.status === "verified") return false;
    if (record.cleanup && record.cleanup.verified === true) return false;
    return true;
  };

  const recordOwnsPid = (record, pid) => {
    const targetPid = Number(pid);
    if (!Number.isInteger(targetPid) || targetPid <= 0) return false;
    const pids = positiveIdSet(record?.pids);
    const pgids = positiveIdSet(record?.pgids);
    if (pids.has(targetPid)) return true;
    if (pgids.size === 0) return false;
    for (const stat of readProcessAncestry(targetPid)) {
      if (pids.has(stat.pid)) return true;
      if (stat.pgrp !== null && pgids.has(stat.pgrp)) return true;
      if (stat.session !== null && pgids.has(stat.session)) return true;
    }
    return false;
  };

  const classifyWindowOwner = ({ sessionId, pid } = {}) => {
    const targetPid = Number(pid);
    if (!Number.isInteger(targetPid) || targetPid <= 0) return "none";
    let selfRecord = null;
    if (typeof sessionId === "string") {
      try {
        assertSessionId(sessionId);
        selfRecord = ledger.read(sessionId);
      } catch {
        selfRecord = null;
      }
      if (selfRecord && recordOwnsPid(selfRecord, targetPid)) return "self";
    }
    const records = typeof ledger.list === "function" ? ledger.list() : [];
    for (const record of records) {
      if (!record || record.id === sessionId) continue;
      if (!isLiveSessionRecord(record)) continue;
      if (recordOwnsPid(record, targetPid)) return "other_session";
    }
    return "none";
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
      .filter((n) => Number.isInteger(n) && n > 1))];
    const pgids = [...new Set((Array.isArray(record?.pgids) ? record.pgids : [])
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 1))];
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
    const computedSessionDir = isSafeScratchDir(path.join(sessionsRootResolved, sessionId));
    const sessionBus = record?.sessionBus && typeof record.sessionBus === "object" ? record.sessionBus : null;
    const busPid = Number(sessionBus?.pid);
    const busPgid = Number(sessionBus?.pgid) || busPid;
    const allPids = [...new Set([
      ...pids,
      ...(Number.isInteger(busPid) && busPid > 1 ? [busPid] : []),
    ])];
    const allPgids = [...new Set([
      ...pgids,
      ...(Number.isInteger(busPgid) && busPgid > 1 ? [busPgid] : []),
    ])];
    const computedBusSocket = sessionBusSocketPath(sessionId, { sessionDir: computedSessionDir || undefined });
    const busSockets = [...new Set([
      isSafeSessionBusSocket(sessionBus?.socket, { sessionDir: computedSessionDir }),
      isSafeSessionBusSocket(computedBusSocket, { sessionDir: computedSessionDir }),
    ].filter(Boolean))];
    const scratchDirs = [...new Set([
      ...recordedScratch,
      ...(computedSessionDir ? [computedSessionDir] : []),
    ])];

    let releasedInput = false;
    if (driver && typeof driver.releaseInput === "function") {
      try {
        await driver.releaseInput({ sessionId });
        releasedInput = true;
      } catch {
        releasedInput = false;
      }
    }

    if (driver && typeof driver.sessionCleanup === "function") {
      try {
        await driver.sessionCleanup({ sessionId, pids, pgids, windowIds });
      } catch {
        /* best effort: process group kill and verification still run */
      }
    }

    const initKill = sendInitCommand(
      initSock,
      { op: "kill_session", session: sessionId, term_ms: termMs },
      Math.max(500, termMs + 1000),
    );
    const killGroups = Promise.all(allPgids.map(async (pgid) => {
      try {
        await killProcessGroup(pgid, { termMs });
      } catch {
        /* verification below reports remaining groups */
      }
    }));
    const killMarked = (async () => {
      const first = findPidsByEnvMarker("RIDEALONG_SESSION_ID", sessionId);
      await killPids([...new Set([...first, ...allPids])], { termMs, pollMs: 25 });
      const rescanDeadline = Date.now() + Math.max(200, Math.min(1000, termMs));
      while (Date.now() < rescanDeadline) {
        const remaining = findPidsByEnvMarker("RIDEALONG_SESSION_ID", sessionId);
        if (remaining.length === 0) break;
        const outcome = await killPids(remaining, { termMs: Math.min(250, termMs), pollMs: 20 });
        if (!outcome.alive) break;
      }
    })();
    await Promise.all([initKill, killGroups, killMarked]);
    await Promise.all(allPgids.map((pgid) => sendInitCommand(initSock, {
      op: "unregister",
      session: sessionId,
      pgid,
    }, 300)));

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

    for (const socket of busSockets) {
      try {
        fs.rmSync(socket, { force: true });
      } catch {
        /* verification below reports remaining resources */
      }
    }
    for (const dir of scratchDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* verification below reports remaining directories */
      }
    }

    const verification = verifyCleanResources({
      pids: allPids,
      pgids: allPgids,
      sessionId,
      scratchDirs,
    });

    return {
      verified: verification.clean,
      remainingPids: verification.remainingPids,
      remainingPgids: verification.remainingPgids,
      remainingDirs: verification.remainingDirs,
      clipboardRestored,
      releasedInput,
    };
  };

  return {
    prepareSessionScratch,
    launchApp,
    classifyWindowOwner,
    recordClipboardWrite,
    cleanupDesktopSession,
  };
}
