// Per-session private D-Bus session bus helpers and accessibility bus discovery.
// GApplication/GTK apps (mousepad, xfce4-terminal, thunar, ristretto) are
// single-instance per session bus. Giving each Ridealong session its own bus
// keeps apps isolated and lets them die with the session bus.
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPidAlive, killProcessGroup, sleep } from "./session-runtime.mjs";

const MAX_UNIX_SOCKET_PATH = 100;
export const SESSION_BUS_SOCKET_PREFIX = "ridealong-dbus-";

// Pick a short path for the session bus socket (sun_path is limited to ~108 bytes).
export function sessionBusSocketPath(sessionId, { sessionDir = null } = {}) {
  if (typeof sessionDir === "string" && sessionDir) {
    const candidate = path.join(path.resolve(sessionDir), "dbus.sock");
    if (Buffer.byteLength(candidate, "utf8") <= MAX_UNIX_SOCKET_PATH) return candidate;
  }
  const hash = crypto.createHash("sha256").update(String(sessionId)).digest("hex").slice(0, 16);
  return path.join(os.tmpdir(), `${SESSION_BUS_SOCKET_PREFIX}${hash}.sock`);
}

export function isSafeSessionBusSocket(socket, { sessionDir = null } = {}) {
  if (typeof socket !== "string" || !socket) return null;
  const resolved = path.resolve(socket);
  if (typeof sessionDir === "string" && sessionDir) {
    const dir = path.resolve(sessionDir);
    if (resolved === path.join(dir, "dbus.sock")) return resolved;
  }
  const tmp = path.resolve(os.tmpdir());
  const base = path.basename(resolved);
  if (path.dirname(resolved) === tmp
    && base.startsWith(SESSION_BUS_SOCKET_PREFIX)
    && base.endsWith(".sock")) {
    return resolved;
  }
  return null;
}

// Ask the shared desktop session bus for the AT-SPI accessibility bus address.
// Apps on a private session bus still expose their widgets on the shared
// accessibility bus when this address is in their environment.
export function resolveA11yBusAddress({ sharedBusAddress, env = process.env, timeoutMs = 600 } = {}) {
  if (typeof sharedBusAddress !== "string" || !sharedBusAddress) return null;
  const pathMatch = /(?:^|[;])unix:path=([^,;]+)/.exec(sharedBusAddress);
  if (pathMatch) {
    try {
      if (!fs.existsSync(pathMatch[1])) return null;
    } catch {
      return null;
    }
  }
  let out;
  try {
    out = execFileSync("dbus-send", [
      "--session",
      "--print-reply",
      "--dest=org.a11y.Bus",
      "/org/a11y/bus",
      "org.a11y.Bus.GetAddress",
    ], {
      env: { ...env, DBUS_SESSION_BUS_ADDRESS: sharedBusAddress },
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
  const match = /string\s+"([^"]+)"/.exec(String(out || ""));
  const address = match?.[1]?.trim();
  return address || null;
}

// Start a private dbus-daemon for one session. Returns null when dbus-daemon
// cannot be started so callers can fall back to the shared bus.
export async function startSessionBus({
  sessionId,
  socketPath,
  env = process.env,
  daemon = "dbus-daemon",
  spawnFn = spawn,
  waitMs = 1500,
  pollMs = 10,
  fsModule = fs,
} = {}) {
  if (typeof sessionId !== "string" || !sessionId) throw new TypeError("sessionId is required");
  if (typeof socketPath !== "string" || !socketPath) throw new TypeError("socketPath is required");
  const address = `unix:path=${socketPath}`;
  try {
    fsModule.mkdirSync(path.dirname(socketPath), { recursive: true });
    fsModule.rmSync(socketPath, { force: true });
  } catch {
    /* spawn below reports the failure */
  }
  const daemonEnv = {
    ...env,
    DBUS_SESSION_BUS_ADDRESS: address,
    RIDEALONG_SESSION_ID: sessionId,
  };
  delete daemonEnv.DBUS_STARTER_ADDRESS;
  delete daemonEnv.DBUS_STARTER_BUS_TYPE;
  let child;
  try {
    child = spawnFn(daemon, [
      "--session",
      "--nofork",
      "--nopidfile",
      `--address=${address}`,
    ], {
      detached: true,
      shell: false,
      stdio: ["ignore", "ignore", "pipe"],
      env: daemonEnv,
    });
  } catch {
    return null;
  }
  if (!child) return null;
  child.on("error", () => {});
  if (!Number.isInteger(child.pid) || child.pid <= 0) return null;
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    if (stderr.length >= 2048) return;
    stderr += chunk.toString("utf8").slice(0, 2048 - stderr.length);
  });
  let ready = false;
  let failed = false;
  const onError = () => { failed = true; };
  const onExit = () => { failed = true; };
  child.once("error", onError);
  child.once("exit", onExit);
  const deadline = Date.now() + Math.max(50, Number(waitMs) || 1500);
  const step = Math.max(1, Number(pollMs) || 10);
  while (Date.now() < deadline && !failed) {
    if (isPidAlive(child.pid)) {
      try {
        if (fsModule.existsSync(socketPath)) {
          ready = true;
          break;
        }
      } catch {
        /* retry */
      }
    }
    await sleep(step);
  }
  child.removeListener("error", onError);
  child.removeListener("exit", onExit);
  child.on("error", () => {});
  if (!ready || failed) {
    try { process.kill(-child.pid, "SIGKILL"); } catch {
      try { process.kill(child.pid, "SIGKILL"); } catch { /* gone */ }
    }
    try { fsModule.rmSync(socketPath, { force: true }); } catch { /* ignore */ }
    return null;
  }
  child.unref?.();
  child.stderr?.unref?.();
  return {
    pid: child.pid,
    pgid: child.pid,
    address,
    socket: socketPath,
    startedAt: Date.now(),
    ...(stderr ? { stderr } : {}),
  };
}

export async function stopSessionBus(bus, { termMs = 1000 } = {}) {
  if (!bus || typeof bus !== "object") return;
  const pid = Number(bus.pid);
  const pgid = Number(bus.pgid) || pid;
  if (Number.isInteger(pgid) && pgid > 1) {
    try { await killProcessGroup(pgid, { termMs }); } catch { /* ignore */ }
  }
  if (Number.isInteger(pid) && pid > 1 && isPidAlive(pid)) {
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  }
  if (typeof bus.socket === "string" && bus.socket) {
    try { fs.rmSync(bus.socket, { force: true }); } catch { /* ignore */ }
  }
}
