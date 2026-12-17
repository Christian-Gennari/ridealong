// Native Linux host takeover commands for `ridealong host ...`.
// Host mode runs directly on the user's desktop (no Docker): a user-level
// systemd unit starts host/daemon.mjs, and a local viewer exposes the desktop.
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { die, run } from "./lib.mjs";
import { HOST_DEFAULTS, RECLAIM_MODE, STRICTNESS, hostPaths } from "../shared/host-protocol.mjs";
import { normalizePresenceMode } from "../shared/desktop-protocol.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const UNIT_NAME = "ridealong-host.service";

export const defaultRunCmd = (command, args, opts = {}) => run(command, args, opts);

export const defaultDaemonPath = (repoRoot = ROOT) => path.join(repoRoot, "host", "daemon.mjs");

export const HOST_USAGE = `Usage: ridealong host <command>

  install [--port N] [--allow-host HOST] [--unsafe-no-systemd] [--uinput] [--presence minimal|full|off] [--backend auto|x11|wayland]
          Write ~/.config/ridealong/host.json and install the systemd user unit
  start [--foreground] [--port N] [--unsafe-no-systemd]
          Start the host daemon (systemd user service or foreground)
  stop    Stop the host daemon
  status  Show host state, sessions, cleanup counters and capabilities
  enable  Enable the systemd user service at login
  disable Disable the systemd user service
  uninstall
          Disable and stop the service, remove its unit, keep your files
`;

const parseHostArgs = (args, { flags = {}, values = {} } = {}) => {
  const opts = { _: [] };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") {
      opts._.push(...args.slice(i + 1));
      break;
    }
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
      continue;
    }
    let key = arg;
    let inline;
    if (arg.startsWith("--") && arg.includes("=")) {
      const at = arg.indexOf("=");
      key = arg.slice(0, at);
      inline = arg.slice(at + 1);
    }
    if (flags[key]) {
      opts[flags[key]] = inline === undefined ? true : inline !== "false";
      continue;
    }
    if (values[key]) {
      const value = inline !== undefined ? inline : args[++i];
      if (value === undefined) die(`${key} needs a value`);
      const name = values[key].name;
      if (values[key].repeat) (opts[name] ??= []).push(value);
      else opts[name] = value;
      continue;
    }
    die(`Unknown option: ${arg}`);
  }
  return opts;
};

export const parsePort = (value, flag = "--port") => {
  const text = String(value ?? "");
  if (!/^\d+$/.test(text) || Number(text) < 1 || Number(text) > 65535) {
    die(`${flag} needs a port number, not ${value}`);
  }
  return Number(text);
};

const normalizeAllowedHosts = (entries = []) => [...new Set(entries
  .flatMap((entry) => String(entry ?? "").split(","))
  .map((host) => host.trim().toLowerCase())
  .filter(Boolean))];

const configPaths = (env) => hostPaths(env);

export const hostConfigFile = (env = process.env) => configPaths(env).configFile;

export const hostUnitFile = (env = process.env) => path.join(configPaths(env).systemdUserDir, UNIT_NAME);

export const readHostConfig = ({ env = process.env } = {}) => {
  const file = hostConfigFile(env);
  try {
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

export const writeHostConfig = (config, { env = process.env } = {}) => {
  const paths = configPaths(env);
  fs.mkdirSync(paths.configDir, { recursive: true, mode: 0o700 });
  const file = paths.configFile;
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* best effort on non-POSIX */ }
  return file;
};

const unitQuote = (value) => {
  const text = String(value ?? "").replace(/%/g, "%%").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${text}"`;
};

export const renderUnitFile = ({
  node = process.execPath,
  daemonPath = defaultDaemonPath(),
  workingDir = path.dirname(path.dirname(daemonPath)),
  configDir,
} = {}) => {
  const envLines = ["Environment=RIDEALONG_MODE=host"];
  if (configDir) envLines.push(`Environment=${unitQuote(`RIDEALONG_CONFIG_DIR=${configDir}`)}`);
  return `[Unit]
Description=Ridealong Linux host takeover daemon
Documentation=https://github.com/Christian-Gennari/ridealong
After=graphical-session.target
PartOf=graphical-session.target
Wants=graphical-session.target

[Service]
Type=simple
ExecStart=${unitQuote(node)} ${unitQuote(daemonPath)}
WorkingDirectory=${unitQuote(workingDir)}
${envLines.join("\n")}
Restart=on-failure
RestartSec=2
TimeoutStopSec=15
KillMode=mixed

[Install]
WantedBy=default.target
`;
};

const systemctl = (runCmd, args, env) => {
  try {
    const result = runCmd("systemctl", args, { env }) ?? {};
    return {
      status: typeof result.status === "number" ? result.status : 1,
      stdout: String(result.stdout ?? ""),
      stderr: String(result.stderr ?? ""),
    };
  } catch (err) {
    return { status: 127, stdout: "", stderr: err?.message || String(err) };
  }
};

const systemdUnavailableMessage = "systemd user manager is unavailable (systemctl not found). Use --unsafe-no-systemd for degraded cleanup.";

export const permissionGuidance = ({ env = process.env, config = {}, platform = process.platform } = {}) => {
  const lines = [];
  if (platform !== "linux") {
    lines.push("Host takeover needs Linux; this platform is not supported.");
    return lines;
  }
  let inputGid = null;
  try {
    for (const line of fs.readFileSync("/etc/group", "utf8").split(/\r?\n/)) {
      const [name, , gid] = line.split(":");
      if (name === "input") {
        inputGid = Number(gid);
        break;
      }
    }
  } catch { /* no /etc/group */ }
  let groups = [];
  try {
    if (typeof process.getgroups === "function") groups = process.getgroups();
  } catch { /* ignore */ }
  const inInput = inputGid !== null && (groups.includes(inputGid) || (typeof process.getgid === "function" && process.getgid() === inputGid));
  lines.push(inInput
    ? "Input group: your user is in the input group."
    : "Input group: your user is NOT in the input group. Run: sudo usermod -aG input $USER (then log out and back in).");
  if (config.uinputEnabled ?? config.uinput) {
    lines.push("uinput fallback: enabled (/dev/uinput needs a udev uaccess rule or input group access).");
  } else {
    lines.push("uinput fallback: disabled (pass --uinput to enable the /dev/uinput fallback).");
  }
  const wayland = Boolean(env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === "wayland");
  const x11 = Boolean(env.DISPLAY);
  if (wayland) {
    const dbus = Boolean(env.DBUS_SESSION_BUS_ADDRESS);
    lines.push(`Wayland portal: session detected; ScreenCast and RemoteDesktop portals are required (xdg-desktop-portal). Session D-Bus: ${dbus ? "available" : "not detected"}.`);
  } else if (x11) {
    lines.push("Wayland portal: not needed on X11 (DISPLAY is set).");
  } else {
    lines.push("Wayland portal: no Wayland or X11 session detected; run this from your graphical session.");
  }
  lines.push("systemd user manager: required for containment; --unsafe-no-systemd documents degraded cleanup.");
  return lines;
};

export const viewerBaseUrl = (config = {}) => `http://127.0.0.1:${config.port || HOST_DEFAULTS.port}`;

export const viewerLink = (config = {}) => {
  const base = viewerBaseUrl(config);
  return config.token ? `${base}/?token=${encodeURIComponent(config.token)}` : `${base}/`;
};

export const hostPidFile = (env = process.env) => env.RIDEALONG_HOST_PID_FILE || path.join(configPaths(env).runtimeDir, "host.pid");

const readHostPid = (env) => {
  const file = hostPidFile(env);
  try {
    const raw = fs.readFileSync(file, "utf8").trim();
    if (!/^\d+$/.test(raw)) return null;
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
};

const queryDaemonPid = (env) => new Promise((resolve) => {
  let settled = false;
  let timer = null;
  let socket = null;
  const finish = (pid) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    try { socket?.destroy(); } catch { /* ignore */ }
    resolve(pid);
  };
  try {
    socket = net.createConnection(configPaths(env).daemonSock);
  } catch {
    finish(null);
    return;
  }
  socket.unref?.();
  timer = setTimeout(() => finish(null), 400);
  timer.unref?.();
  socket.on("error", () => finish(null));
  socket.on("connect", () => {
    try { socket.write(`${JSON.stringify({ op: "ping" })}\n`); } catch { finish(null); }
  });
  let buffer = "";
  socket.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    const at = buffer.indexOf("\n");
    if (at < 0) return;
    try {
      const message = JSON.parse(buffer.slice(0, at));
      const pid = Number(message?.pid);
      finish(Number.isInteger(pid) && pid > 0 ? pid : null);
    } catch {
      finish(null);
    }
  });
});

const signalPid = (pid, signal, killFn) => {
  try {
    killFn(pid, signal);
    return true;
  } catch (err) {
    if (err?.code === "ESRCH") return false;
    throw err;
  }
};

const printViewerInfo = (config, out) => {
  const base = viewerBaseUrl(config);
  out(`  Viewer: ${base}/`);
  if (config.token) out(`  Token:  ${config.token}`);
  out(`  Link:   ${viewerLink(config)}`);
  out("  MCP:    ridealong mcp --mode host");
};

export const hostInstall = ({
  args = [],
  env = process.env,
  runCmd = defaultRunCmd,
  out = console.log,
  repoRoot = ROOT,
  nodePath = process.execPath,
} = {}) => {
  const opts = parseHostArgs(args, {
    flags: { "--unsafe-no-systemd": "unsafeNoSystemd", "--uinput": "uinput" },
    values: {
      "--port": { name: "port" },
      "--allow-host": { name: "allowedHosts", repeat: true },
      "--presence": { name: "presence" },
      "--backend": { name: "backend" },
    },
  });
  if (opts.help) {
    out(HOST_USAGE);
    return 0;
  }
  const paths = configPaths(env);
  const existing = readHostConfig({ env }) || {};
  const port = opts.port !== undefined
    ? parsePort(opts.port)
    : (existing.port !== undefined ? parsePort(existing.port) : HOST_DEFAULTS.port);
  const allowedHosts = normalizeAllowedHosts(opts.allowedHosts ?? existing.allowHosts ?? existing.allowedHosts ?? []);
  const unsafeNoSystemd = opts.unsafeNoSystemd !== undefined ? Boolean(opts.unsafeNoSystemd) : Boolean(existing.unsafeNoSystemd);
  const uinput = opts.uinput !== undefined ? Boolean(opts.uinput) : Boolean(existing.uinputEnabled ?? existing.uinput);
  const token = typeof existing.token === "string" && existing.token ? existing.token : crypto.randomBytes(24).toString("hex");
  const backend = opts.backend !== undefined ? String(opts.backend).trim().toLowerCase() : (existing.backend || "auto");
  if (!["auto", "x11", "wayland"].includes(backend)) {
    die(`--backend must be auto, x11 or wayland, not ${opts.backend}`);
  }
  const config = {
    version: 1,
    port,
    bindHost: allowedHosts.length ? "0.0.0.0" : HOST_DEFAULTS.bindHost,
    allowHosts: allowedHosts,
    backend,
    strictness: Object.values(STRICTNESS).includes(existing.strictness) ? existing.strictness : HOST_DEFAULTS.strictness,
    initialMode: HOST_DEFAULTS.initialMode,
    reclaim: {
      mode: RECLAIM_MODE.MANUAL,
      idleMs: HOST_DEFAULTS.reclaimIdleMs,
    },
    unsafeNoSystemd,
    uinputEnabled: uinput,
    presence: normalizePresenceMode(
      opts.presence ?? existing.presence ?? env.RIDEALONG_PRESENCE ?? "minimal",
      { hostMode: true },
    ),
    token,
    systemd: { unit: UNIT_NAME, installed: !unsafeNoSystemd },
    installedAt: existing.installedAt || new Date().toISOString(),
  };
  const configFile = writeHostConfig(config, { env });
  out(`Installed host config: ${configFile}`);

  let unitFile = hostUnitFile(env);
  let reloadResult = "skipped";
  if (!unsafeNoSystemd) {
    fs.mkdirSync(paths.systemdUserDir, { recursive: true });
    const unit = renderUnitFile({
      node: nodePath,
      daemonPath: defaultDaemonPath(repoRoot),
      workingDir: repoRoot,
      configDir: paths.configDir,
    });
    fs.writeFileSync(unitFile, unit, { mode: 0o644 });
    out(`Installed systemd user unit: ${unitFile}`);
    const reload = systemctl(runCmd, ["--user", "daemon-reload"], env);
    if (reload.status === 127) {
      reloadResult = "unavailable";
      out(systemdUnavailableMessage);
    } else if (reload.status === 0) {
      reloadResult = "reloaded";
    } else {
      reloadResult = "failed";
      out(`systemd daemon-reload failed: ${(reload.stderr || reload.stdout).trim() || `exit ${reload.status}`}`);
    }
  } else {
    out("Skipped systemd user unit install (--unsafe-no-systemd: degraded cleanup).");
  }
  out(`Systemd daemon-reload: ${reloadResult}`);
  out("");
  out("Permissions and capabilities:");
  for (const line of permissionGuidance({ env, config })) out(`  - ${line}`);
  out("");
  printViewerInfo(config, out);
  out("");
  out("Next: ridealong host start");
  return 0;
};

export const hostStart = async ({
  args = [],
  env = process.env,
  runCmd = defaultRunCmd,
  out = console.log,
  spawnFn = spawn,
  daemonPath = defaultDaemonPath(),
  nodePath = process.execPath,
} = {}) => {
  const opts = parseHostArgs(args, {
    flags: { "--foreground": "foreground", "--unsafe-no-systemd": "unsafeNoSystemd" },
    values: { "--port": { name: "port" } },
  });
  if (opts.help) {
    out(HOST_USAGE);
    return 0;
  }
  if (opts._.length) die(`Unknown host start argument: ${opts._[0]}`);
  const paths = configPaths(env);
  let config = readHostConfig({ env });
  if (!config) die("Host mode isn't set up. Run: ridealong host install");
  if (opts.port !== undefined || opts.unsafeNoSystemd) {
    config = {
      ...config,
      ...(opts.port !== undefined ? { port: parsePort(opts.port) } : {}),
      ...(opts.unsafeNoSystemd ? { unsafeNoSystemd: true } : {}),
    };
    writeHostConfig(config, { env });
  }
  const useSystemd = !opts.foreground && !opts.unsafeNoSystemd && !config.unsafeNoSystemd;
  if (!useSystemd) {
    if (!fs.existsSync(daemonPath)) die(`Host daemon not found at ${daemonPath}. Run ridealong from a full checkout.`);
    const degraded = Boolean(opts.unsafeNoSystemd || config.unsafeNoSystemd);
    out(`Starting host daemon in foreground${degraded ? " (unsafe: systemd containment disabled)" : ""}...`);
    const base = viewerBaseUrl(config);
    const childEnv = {
      ...process.env,
      ...env,
      HOST_MODE: "1",
      RIDEALONG_MODE: "host",
      RIDEALONG_CONFIG_DIR: paths.configDir,
      RIDEALONG_HOST_CONFIG: paths.configFile,
      RIDEALONG_HOST_URL: base,
      VIEWER_PORT: String(config.port || HOST_DEFAULTS.port),
      VIEWER_TOKEN: config.token || "",
      RIDEALONG_HOST_TOKEN: config.token || "",
      ALLOWED_HOSTS: (config.allowHosts || config.allowedHosts || []).join(","),
      RIDEALONG_PRESENCE: normalizePresenceMode(env.RIDEALONG_PRESENCE ?? config.presence, { hostMode: true }),
    };
    const code = await new Promise((resolve) => {
      let child;
      try {
        child = spawnFn(nodePath, [daemonPath], { env: childEnv, stdio: "inherit" });
      } catch (err) {
        out(err?.message || String(err));
        resolve(127);
        return;
      }
      if (!child || typeof child.on !== "function") {
        resolve(0);
        return;
      }
      child.on("error", (err) => {
        out(err?.message || String(err));
        resolve(127);
      });
      // Pass stop signals on, so the daemon can stop its driver and sessions
      // instead of being orphaned when this process is stopped.
      const forward = {};
      for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
        forward[sig] = () => { try { child.kill(sig); } catch { /* already gone */ } };
        process.on(sig, forward[sig]);
      }
      child.on("exit", (exitCode, signal) => {
        for (const [sig, fn] of Object.entries(forward)) process.off(sig, fn);
        resolve(exitCode ?? (signal ? 128 : 1));
      });
    });
    return code ?? 0;
  }
  const result = systemctl(runCmd, ["--user", "start", UNIT_NAME], env);
  if (result.status === 127) die(`${systemdUnavailableMessage} Or run: ridealong host start --foreground --unsafe-no-systemd`);
  if (result.status !== 0) {
    die(`Couldn't start ${UNIT_NAME}: ${(result.stderr || result.stdout).trim() || `systemctl exited ${result.status}`}`);
  }
  out("Host daemon started.");
  printViewerInfo(config, out);
  return 0;
};

export const hostStop = async ({
  args = [],
  env = process.env,
  runCmd = defaultRunCmd,
  out = console.log,
  killFn = (pid, signal) => process.kill(pid, signal),
} = {}) => {
  const opts = parseHostArgs(args, {});
  if (opts.help) {
    out(HOST_USAGE);
    return 0;
  }
  if (opts._.length) die(`Unknown host stop argument: ${opts._[0]}`);
  const result = systemctl(runCmd, ["--user", "stop", UNIT_NAME], env);
  if (result.status === 0) {
    out("Host daemon stopped.");
    return 0;
  }
  const pid = readHostPid(env) ?? await queryDaemonPid(env);
  if (pid) {
    let signaled = false;
    try {
      signaled = signalPid(pid, "SIGTERM", killFn);
    } catch (err) {
      die(`Couldn't stop host daemon (PID ${pid}): ${err?.message || err}`);
    }
    try { fs.rmSync(hostPidFile(env), { force: true }); } catch { /* best effort */ }
    out(signaled ? `Stopped host daemon (PID ${pid}).` : "Host daemon is not running.");
    return 0;
  }
  if (result.status === 127) {
    out("Host daemon is not running.");
    return 0;
  }
  const detail = (result.stderr || result.stdout).trim();
  if (/inactive|not loaded|not found|no such/i.test(detail) || result.status === 5) {
    out("Host daemon is not running.");
    return 0;
  }
  die(`Couldn't stop ${UNIT_NAME}: ${detail || `systemctl exited ${result.status}`}`);
};

const deriveHostState = (health) => {
  if (!health) return "unknown";
  if (health.panicActive === true || health.state === "panic" || health.hostState === "panic") return "panic";
  if (health.humanActive === true || health.state === "human_active" || health.hostState === "human_active") return "human_active";
  const named = health.state ?? health.hostState;
  if (["watch", "agent_control", "human_active", "panic"].includes(named)) return named;
  if (health.mode === "control") return "agent_control";
  return "watch";
};

export const formatHostStatus = ({ config = {}, serviceState = "unknown", health = null, error = null, env = process.env } = {}) => {
  const base = viewerBaseUrl(config);
  const lines = [];
  lines.push(`Service:     ${serviceState}`);
  lines.push(`Health:      ${base}/api/health${health ? "" : ` (not answering${error ? `: ${error}` : ""})`}`);
  const hints = [];
  if (health) {
    const status = health.status && typeof health.status === "object" ? health.status : {};
    const source = { ...status, ...health };
    const state = deriveHostState(source);
    lines.push(`State:       ${state}`);
    if (source.mode) lines.push(`Viewer mode: ${source.mode}`);
    if (source.strictness) lines.push(`Strictness:  ${source.strictness}`);
    if (source.humanActive) lines.push(`Human reason: ${source.humanReason || "physical input"}`);
    if (source.panicActive) lines.push(`Panic reason: ${source.panicReason || "Stop pressed"}`);
    const sessions = Number(source.sessions ?? source.activeSessions ?? 0);
    const closing = Number(source.closingSessions ?? 0);
    lines.push(`Sessions:    ${sessions} active, ${closing} closing`);
    const incidents = Number(source.cleanupIncidents ?? 0);
    const blockedInputs = Number(source.blockedInputCount ?? 0);
    lines.push(`Cleanup:     ${incidents} incidents, ${blockedInputs} blocked inputs`);
    const caps = source.capabilities && typeof source.capabilities === "object"
      ? source.capabilities
      : source.host?.capabilities && typeof source.host.capabilities === "object"
        ? source.host.capabilities
        : null;
    const driverCaps = caps && (caps.driver || caps.driverCaps);
    const backend = (caps && typeof caps.detectedBackend === "string" && caps.detectedBackend !== "unknown" ? caps.detectedBackend : null)
      ?? (caps && typeof caps.backend === "string" && caps.backend !== "auto" ? caps.backend : null)
      ?? (driverCaps && typeof driverCaps === "object" && typeof driverCaps.backend === "string" ? driverCaps.backend : null)
      ?? source.backend
      ?? source.host?.backend
      ?? "unknown";
    lines.push(`Backend:     ${backend}`);
    if (caps) {
      const skip = new Set(["backend", "detectedBackend", "error", "errors", "remediation", "mode", "sessionType",
        "waylandDisplay", "display", "kernel", "inputPermission", "systemd", "driver", "driverCaps"]);
      const capParts = [];
      const add = (object, prefix = "") => {
        if (!object || typeof object !== "object") return;
        for (const [key, value] of Object.entries(object)) {
          if (skip.has(key)) continue;
          if (value === null || value === undefined) continue;
          if (typeof value === "object") continue;
          capParts.push(`${prefix}${key}=${typeof value === "boolean" ? (value ? "yes" : "no") : String(value)}`);
        }
      };
      add(caps);
      if (driverCaps && typeof driverCaps === "object" && driverCaps !== caps) {
        add(driverCaps);
      } else if (driverCaps && typeof driverCaps === "object" && driverCaps === caps) {
        // driver capabilities already added above
      }
      if (capParts.length) lines.push(`Capabilities: ${capParts.join(" ")}`);
    }
    const remediation = source.remediation ?? caps?.remediation;
    if (Array.isArray(remediation)) {
      for (const item of remediation) if (item) hints.push(String(item));
    } else if (typeof remediation === "string" && remediation) hints.push(remediation);
    const codes = [
      source.error?.code,
      source.code,
      ...(Array.isArray(source.errors) ? source.errors.map((entry) => entry?.code ?? entry) : []),
    ].filter(Boolean);
    if (codes.includes("input_group_missing") || source.permissions?.inputGroup === false || caps?.input === false || caps?.inputPermission?.readable === false) {
      hints.push("Input permission missing: add your user to the input group (sudo usermod -aG input $USER), then log out and back in.");
    }
    if (codes.includes("portal_unavailable") || source.permissions?.portal === false || caps?.portal === false) {
      hints.push("Wayland portal unavailable: install xdg-desktop-portal with ScreenCast and RemoteDesktop support for your compositor.");
    }
    if (source.humanActive) hints.push("The human took over. The agent stays paused until you press Hand back in the viewer or POST /api/human-active { active: false }.");
    if (source.panicActive) hints.push("Panic is active (Stop button or double-Esc). The agent stays stopped until you press Hand back in the viewer.");
  } else {
    lines.push("State:       stopped");
    hints.push("Host daemon is not answering. Start it with: ridealong host start");
    if (serviceState === "inactive" || serviceState === "failed" || serviceState === "unknown") {
      hints.push(`The ${UNIT_NAME} systemd user unit is ${serviceState}.`);
    }
  }
  if (serviceState === "unavailable") hints.push(systemdUnavailableMessage);
  if (!health && env) {
    const inInput = permissionGuidance({ env, config }).find((line) => line.startsWith("Input group:"));
    if (inInput && inInput.includes("NOT")) hints.push(inInput.replace("Input group: ", ""));
  }
  if (hints.length) {
    lines.push("");
    lines.push("Remediation:");
    for (const hint of hints) lines.push(`  - ${hint}`);
  }
  return lines.join("\n");
};

export const hostStatus = async ({
  args = [],
  env = process.env,
  runCmd = defaultRunCmd,
  fetchFn = globalThis.fetch,
  out = console.log,
} = {}) => {
  const opts = parseHostArgs(args, {});
  if (opts.help) {
    out(HOST_USAGE);
    return 0;
  }
  if (opts._.length) die(`Unknown host status argument: ${opts._[0]}`);
  const config = readHostConfig({ env }) || {};
  const token = config.token || env.RIDEALONG_HOST_TOKEN || env.VIEWER_TOKEN || "";
  const active = systemctl(runCmd, ["--user", "is-active", UNIT_NAME], env);
  const serviceState = active.status === 0 || active.stdout.trim() === "active"
    ? "active"
    : active.status === 127
      ? "unavailable"
      : (active.stdout.trim() || "inactive");
  let health = null;
  let error = null;
  if (typeof fetchFn === "function") {
    const headers = { Accept: "application/json" };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
      headers["X-Ridealong-Token"] = token;
    }
    const timeout = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(2000)
      : undefined;
    try {
      const response = await fetchFn(`${viewerBaseUrl(config)}/api/health`, {
        method: "GET",
        headers,
        ...(timeout ? { signal: timeout } : {}),
      });
      if (!response || response.ok === false || (typeof response.status === "number" && response.status >= 400)) {
        error = `HTTP ${response?.status ?? "error"}`;
      } else {
        health = typeof response.json === "function" ? await response.json() : response;
      }
    } catch (err) {
      error = err?.message || String(err);
    }
  }
  out(formatHostStatus({ config, serviceState, health, error, env }));
  return 0;
};

const toggleHostService = (action, { args = [], env = process.env, runCmd = defaultRunCmd, out = console.log } = {}) => {
  const opts = parseHostArgs(args, {});
  if (opts.help) {
    out(HOST_USAGE);
    return 0;
  }
  if (opts._.length) die(`Unknown host ${action} argument: ${opts._[0]}`);
  const result = systemctl(runCmd, ["--user", action, UNIT_NAME], env);
  if (result.status === 127) die(systemdUnavailableMessage);
  if (result.status !== 0) {
    die(`Couldn't ${action} ${UNIT_NAME}: ${(result.stderr || result.stdout).trim() || `systemctl exited ${result.status}`}`);
  }
  out(`Host daemon service ${action}${action.endsWith("e") ? "d" : "ed"}.`);
  return 0;
};

export const hostEnable = (opts = {}) => toggleHostService("enable", opts);

export const hostDisable = (opts = {}) => toggleHostService("disable", opts);

export const hostUninstall = async ({
  args = [],
  env = process.env,
  runCmd = defaultRunCmd,
  out = console.log,
  killFn = (pid, signal) => process.kill(pid, signal),
} = {}) => {
  const opts = parseHostArgs(args, {});
  if (opts.help) {
    out(HOST_USAGE);
    return 0;
  }
  if (opts._.length) die(`Unknown host uninstall argument: ${opts._[0]}`);
  const paths = configPaths(env);
  const unitFile = hostUnitFile(env);
  systemctl(runCmd, ["--user", "disable", UNIT_NAME], env);
  const stopped = systemctl(runCmd, ["--user", "stop", UNIT_NAME], env);
  if (stopped.status !== 0) {
    const pid = readHostPid(env) ?? await queryDaemonPid(env);
    if (pid) {
      try { signalPid(pid, "SIGTERM", killFn); } catch { /* best effort */ }
      try { fs.rmSync(hostPidFile(env), { force: true }); } catch { /* best effort */ }
    }
  }
  fs.rmSync(unitFile, { force: true });
  const reload = systemctl(runCmd, ["--user", "daemon-reload"], env);
  if (reload.status === 127) out("systemd user manager unavailable; skipped daemon-reload.");
  out(`Removed ${unitFile}.`);
  out(`Kept your host config and user files in ${paths.configDir}.`);
  return 0;
};

export const hostCommand = async (argv, deps = {}) => {
  const [subcommand, ...args] = argv;
  const options = { env: process.env, runCmd: defaultRunCmd, out: console.log, ...deps };
  switch (subcommand) {
    case "install": return hostInstall({ ...options, args });
    case "start": return await hostStart({ ...options, args });
    case "stop": return await hostStop({ ...options, args });
    case "status": return await hostStatus({ ...options, args });
    case "enable": return hostEnable({ ...options, args });
    case "disable": return hostDisable({ ...options, args });
    case "uninstall": return await hostUninstall({ ...options, args });
    case undefined:
    case "help":
    case "--help":
    case "-h":
      options.out(HOST_USAGE);
      return 0;
    default:
      die(`Unknown host command: ${subcommand}. Run: ridealong host --help`);
  }
};
