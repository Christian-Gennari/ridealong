// Host mode configuration, token persistence and environment probing.
// Config lives at ~/.config/ridealong/host.json with 0600 permissions in a
// 0700 directory; writes are atomic (temp file + fsync + rename).
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  HOST_DEFAULTS,
  RECLAIM_MODE,
  STRICTNESS,
  defaultHostConfigDir,
  hostPaths,
  isValidHostState,
  normalizeReclaimPolicy,
} from "../shared/host-protocol.mjs";
import { parseKernelVersion } from "./systemd.mjs";
import { normalizePresenceMode } from "../shared/desktop-protocol.mjs";

const BACKENDS = new Set(["auto", "x11", "wayland"]);
let tmpCounter = 0;

export function defaultHostConfig() {
  return {
    port: HOST_DEFAULTS.port,
    bindHost: "127.0.0.1",
    allowHosts: [],
    strictness: HOST_DEFAULTS.strictness,
    initialMode: HOST_DEFAULTS.initialMode,
    reclaim: normalizeReclaimPolicy({
      mode: HOST_DEFAULTS.reclaimMode,
      idleMs: HOST_DEFAULTS.reclaimIdleMs,
    }),
    unsafeNoSystemd: false,
    uinputEnabled: false,
    backend: "auto",
    presence: "minimal",
  };
}

function normalizePort(value, fallback) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 65535) return fallback;
  return n;
}

export function normalizeHostConfig(raw = {}) {
  const defaults = defaultHostConfig();
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const bindHost = typeof source.bindHost === "string" && source.bindHost.trim()
    ? source.bindHost.trim()
    : defaults.bindHost;
  const allowHosts = Array.isArray(source.allowHosts)
    ? [...new Set(source.allowHosts
      .filter((entry) => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter(Boolean))]
    : [];
  const strictness = Object.values(STRICTNESS).includes(source.strictness)
    ? source.strictness
    : STRICTNESS.STRICT;
  const initialMode = isValidHostState(source.initialMode)
    ? source.initialMode
    : defaults.initialMode;
  const backend = BACKENDS.has(source.backend) ? source.backend : "auto";
  const presence = normalizePresenceMode(source.presence, { hostMode: true });
  const normalized = {
    ...source,
    port: normalizePort(source.port, defaults.port),
    bindHost,
    allowHosts,
    strictness,
    initialMode,
    reclaim: normalizeReclaimPolicy(source.reclaim || defaults.reclaim),
    unsafeNoSystemd: source.unsafeNoSystemd === true,
    uinputEnabled: source.uinputEnabled === true,
    backend,
    presence,
  };
  if (typeof source.token === "string" && source.token) normalized.token = source.token;
  else delete normalized.token;
  return normalized;
}

function resolveConfigPaths(options = {}) {
  const env = options.env || process.env;
  const paths = hostPaths(env);
  const configFile = options.configFile ? path.resolve(options.configFile) : paths.configFile;
  return { env, paths, configFile, configDir: path.dirname(configFile) };
}

export function loadHostConfig(options = {}) {
  const fsm = options.fsModule || fs;
  const { configFile, env } = resolveConfigPaths(options);
  let raw;
  try {
    raw = fsm.readFileSync(configFile, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return normalizeHostConfig({});
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const wrapped = new Error(`Invalid host config at ${configFile}: ${err?.message || err}`);
    wrapped.code = "invalid_host_config";
    wrapped.configFile = configFile;
    throw wrapped;
  }
  void env;
  return normalizeHostConfig(parsed);
}

export function saveHostConfig(config, options = {}) {
  const fsm = options.fsModule || fs;
  const { configDir, configFile } = resolveConfigPaths(options);
  const normalized = normalizeHostConfig(config);

  fsm.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  try { fsm.chmodSync(configDir, 0o700); } catch { /* best effort */ }

  const tmp = `${configFile}.${process.pid}.${++tmpCounter}.tmp`;
  let fd;
  try {
    fd = fsm.openSync(tmp, "w", 0o600);
    fsm.writeFileSync(fd, `${JSON.stringify(normalized, null, 2)}\n`);
    if (typeof fsm.fsyncSync === "function") {
      try { fsm.fsyncSync(fd); } catch { /* best effort */ }
    }
    fsm.closeSync(fd);
    fd = undefined;
    try { fsm.chmodSync(tmp, 0o600); } catch { /* best effort */ }
    fsm.renameSync(tmp, configFile);
    try { fsm.chmodSync(configFile, 0o600); } catch { /* best effort */ }
  } catch (err) {
    if (fd !== undefined) {
      try { fsm.closeSync(fd); } catch { /* ignore */ }
    }
    try { fsm.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
  return normalized;
}

export function ensureHostToken(config, options = {}) {
  if (!config || typeof config !== "object") {
    throw new TypeError("ensureHostToken requires a config object");
  }
  if (typeof config.token === "string" && config.token.length >= 16) {
    return config.token;
  }
  const token = crypto.randomBytes(32).toString("hex");
  config.token = token;
  saveHostConfig(config, options);
  return token;
}

function defaultCommandExists(env, fsModule) {
  return (name) => {
    const pathValue = typeof env.PATH === "string" && env.PATH ? env.PATH : "";
    for (const dir of pathValue.split(path.delimiter)) {
      if (!dir) continue;
      const candidate = path.join(dir, name);
      try {
        const stat = fsModule.statSync(candidate);
        if (!stat.isFile()) continue;
        fsModule.accessSync(candidate, fsModule.constants?.X_OK ?? fs.constants.X_OK);
        return true;
      } catch {
        /* keep looking */
      }
    }
    return false;
  };
}

export function probeHostEnvironment(options = {}) {
  const env = options.env || process.env;
  const release = typeof options.release === "string" && options.release
    ? options.release
    : os.release();
  const platform = options.platform || process.platform;
  const fsm = options.fsModule || fs;
  const kernel = parseKernelVersion(release);

  const sessionType = typeof env.XDG_SESSION_TYPE === "string" ? env.XDG_SESSION_TYPE.trim().toLowerCase() : "";
  const waylandDisplay = typeof env.WAYLAND_DISPLAY === "string" ? env.WAYLAND_DISPLAY : "";
  const display = typeof env.DISPLAY === "string" ? env.DISPLAY : "";
  const swaySock = typeof env.SWAYSOCK === "string" ? env.SWAYSOCK : "";
  const hyprlandInstanceSignature = typeof env.HYPRLAND_INSTANCE_SIGNATURE === "string"
    ? env.HYPRLAND_INSTANCE_SIGNATURE
    : "";
  const dbusSessionBusAddress = typeof env.DBUS_SESSION_BUS_ADDRESS === "string"
    ? env.DBUS_SESSION_BUS_ADDRESS
    : "";

  let backend = "unknown";
  if (
    sessionType === "wayland" ||
    waylandDisplay ||
    swaySock ||
    hyprlandInstanceSignature
  ) {
    backend = "wayland";
  } else if (sessionType === "x11" || display) {
    backend = "x11";
  }

  const commandExists = typeof options.commandExists === "function"
    ? options.commandExists
    : defaultCommandExists(env, fsm);
  const systemctlAvailable = Boolean(commandExists("systemctl"));
  const systemdRunAvailable = Boolean(commandExists("systemd-run"));

  let inputReadable = false;
  try {
    if (typeof options.accessSync === "function") {
      options.accessSync("/dev/input", fsm.constants?.R_OK ?? fs.constants.R_OK);
      inputReadable = true;
    } else {
      fsm.accessSync("/dev/input", fsm.constants?.R_OK ?? fs.constants.R_OK);
      inputReadable = true;
    }
  } catch {
    inputReadable = false;
  }
  const inputRemediation = inputReadable
    ? ""
    : "Cannot read /dev/input for physical input monitoring. Add your user to the 'input' group "
      + "(sudo usermod -aG input \"$USER\" and log in again) or install a udev rule with the "
      + "'uaccess' tag for /dev/input/event* devices.";

  const remediation = [];
  if (!inputReadable) remediation.push(inputRemediation);
  if (!systemctlAvailable || !systemdRunAvailable) {
    remediation.push(
      "systemd user tools are missing (need both systemctl and systemd-run). "
      + "Install systemd or pass --unsafe-no-systemd to use degraded process-group containment.",
    );
  }

  return {
    platform,
    sessionType,
    waylandDisplay,
    display,
    swaySock,
    hyprlandInstanceSignature,
    dbusSessionBusAddress,
    backend,
    kernel,
    input: {
      path: "/dev/input",
      readable: inputReadable,
      remediation: inputRemediation,
    },
    systemd: {
      systemctl: systemctlAvailable,
      systemdRun: systemdRunAvailable,
      available: systemctlAvailable && systemdRunAvailable,
    },
    remediation,
  };
}

export { defaultHostConfigDir, RECLAIM_MODE, STRICTNESS };
