// Shared protocol definitions for RideAlong host takeover mode:
// control/lease states, human-active reclaim policy, panic reasons,
// host runtime paths, and frame/event message formats.
import os from "node:os";
import path from "node:path";

export const HOST_STATE = Object.freeze({
  WATCH: "watch",
  AGENT_CONTROL: "agent_control",
  HUMAN_ACTIVE: "human_active",
  PAUSED: "paused",
  PANIC: "panic",
});

export const RECLAIM_MODE = Object.freeze({
  MANUAL: "manual",
  IDLE: "idle",
});

export const STRICTNESS = Object.freeze({
  OFF: "off",
  STANDARD: "standard",
  CAREFUL: "careful",
  STRICT: "strict",
});

export const HOST_DEFAULTS = Object.freeze({
  port: 6086,
  bindHost: "127.0.0.1",
  strictness: STRICTNESS.STRICT,
  initialMode: "watch",
  reclaimMode: RECLAIM_MODE.MANUAL,
  reclaimIdleMs: 15_000,
  minReclaimIdleMs: 5_000,
  doubleEscWindowMs: 500,
  frameFps: 15,
});

export const HOST_ERROR = Object.freeze({
  SYSTEMD_UNAVAILABLE: "systemd_unavailable",
  PERMISSION_DENIED: "permission_denied",
  INPUT_GROUP_MISSING: "input_group_missing",
  PORTAL_UNAVAILABLE: "portal_unavailable",
  HUMAN_ACTIVE: "human_active",
  PANIC_ACTIVE: "panic_active",
  DAEMON_UNAVAILABLE: "daemon_unavailable",
});

export const HOST_EVENTS = Object.freeze({
  STATE: "host.state",
  HUMAN_ACTIVE: "host.human_active",
  PANIC: "host.panic",
  FRAME: "host.frame",
  CAPABILITIES: "host.capabilities",
});

export function defaultRuntimeDir(env = process.env) {
  if (typeof env.RIDEALONG_RUNTIME_DIR === "string" && env.RIDEALONG_RUNTIME_DIR.trim()) {
    return env.RIDEALONG_RUNTIME_DIR.trim();
  }
  if (typeof env.XDG_RUNTIME_DIR === "string" && env.XDG_RUNTIME_DIR.trim()) {
    return path.join(env.XDG_RUNTIME_DIR.trim(), "ridealong");
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return path.join(os.tmpdir(), `ridealong-${uid}`);
}

export function defaultHostConfigDir(env = process.env) {
  if (typeof env.RIDEALONG_CONFIG_DIR === "string" && env.RIDEALONG_CONFIG_DIR.trim()) {
    return env.RIDEALONG_CONFIG_DIR.trim();
  }
  if (typeof env.XDG_CONFIG_HOME === "string" && env.XDG_CONFIG_HOME.trim()) {
    return path.join(env.XDG_CONFIG_HOME.trim(), "ridealong");
  }
  return path.join(os.homedir(), ".config", "ridealong");
}

export function hostPaths(env = process.env) {
  const runtimeDir = defaultRuntimeDir(env);
  const configDir = defaultHostConfigDir(env);
  return {
    runtimeDir,
    configDir,
    configFile: path.join(configDir, "host.json"),
    restoreTokenFile: path.join(configDir, "portal-restore-token"),
    desktopSock: env.RIDEALONG_DESKTOP_SOCK || path.join(runtimeDir, "desktop.sock"),
    daemonSock: env.RIDEALONG_HOST_SOCK || path.join(runtimeDir, "host.sock"),
    ledgerDir: path.join(runtimeDir, "ledger"),
    sessionsDir: path.join(runtimeDir, "sessions"),
    systemdUserDir: path.join(
      (typeof env.XDG_CONFIG_HOME === "string" && env.XDG_CONFIG_HOME.trim())
        || path.join(os.homedir(), ".config"),
      "systemd",
      "user",
    ),
  };
}

export function isValidHostState(value) {
  return Object.values(HOST_STATE).includes(value);
}

export function normalizeReclaimPolicy(policy = {}) {
  const mode = policy?.mode === RECLAIM_MODE.IDLE ? RECLAIM_MODE.IDLE : RECLAIM_MODE.MANUAL;
  const rawIdle = Number(policy?.idleMs);
  const idleMs = Number.isFinite(rawIdle)
    ? Math.max(HOST_DEFAULTS.minReclaimIdleMs, Math.round(rawIdle))
    : HOST_DEFAULTS.reclaimIdleMs;
  return { mode, idleMs };
}

export function makeFrameEnvelope({
  seq = 0,
  width = 0,
  height = 0,
  mimeType = "image/png",
  timestampMs = Date.now(),
  data = "",
  damage = null,
} = {}) {
  return {
    type: HOST_EVENTS.FRAME,
    seq: Number(seq) || 0,
    width: Number(width) || 0,
    height: Number(height) || 0,
    mimeType,
    timestampMs: Number(timestampMs) || Date.now(),
    data,
    ...(damage ? { damage } : {}),
  };
}

export function makeHostStatus({
  enabled = false,
  state = HOST_STATE.WATCH,
  humanActive = false,
  humanReason = "",
  humanSince = null,
  panicActive = false,
  panicReason = "",
  panicAt = null,
  backend = "unknown",
  strictness = HOST_DEFAULTS.strictness,
  reclaim = normalizeReclaimPolicy(),
  capabilities = null,
} = {}) {
  return {
    enabled: Boolean(enabled),
    state: isValidHostState(state) ? state : HOST_STATE.WATCH,
    humanActive: Boolean(humanActive),
    humanReason: typeof humanReason === "string" ? humanReason : "",
    humanSince: Number.isFinite(Number(humanSince)) ? Number(humanSince) : null,
    panicActive: Boolean(panicActive),
    panicReason: typeof panicReason === "string" ? panicReason : "",
    panicAt: Number.isFinite(Number(panicAt)) ? Number(panicAt) : null,
    backend: typeof backend === "string" ? backend : "unknown",
    strictness: Object.values(STRICTNESS).includes(strictness) ? strictness : HOST_DEFAULTS.strictness,
    reclaim: normalizeReclaimPolicy(reclaim),
    ...(capabilities ? { capabilities } : {}),
  };
}
