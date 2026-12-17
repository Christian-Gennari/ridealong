#!/usr/bin/env node
// End-to-end acceptance test for Linux host takeover mode on a real headless
// GNOME Wayland session (xdg-desktop-portal ScreenCast/RemoteDesktop, PipeWire
// capture, Wayland-native GTK app, GNOME Shell extension overlay/presence).
//
// Environment:
//   RIDEALONG_E2E_PORT        Viewer/driver port (default 16194)
//   RIDEALONG_E2E_CONFIG_DIR  XDG config home containing ridealong/host.json
//   RIDEALONG_E2E_DESKTOP_BIN Release ridealong-desktop binary (default /driver)
//   RIDEALONG_E2E_OUT_DIR     Directory for screenshots and logs (default /out)
//   RIDEALONG_E2E_EXTENSION   1 if the GNOME Shell extension is installed
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const envIn = process.env;
const PORT = Number(envIn.RIDEALONG_E2E_PORT || 16194);
const BASE = envIn.RIDEALONG_E2E_CONFIG_DIR
  ? path.dirname(path.resolve(envIn.RIDEALONG_E2E_CONFIG_DIR))
  : path.join(os.tmpdir(), `ridealong-host-e2e-${PORT}`);
const CONFIG_HOME = envIn.RIDEALONG_E2E_CONFIG_DIR || envIn.XDG_CONFIG_HOME || path.join(BASE, "config");
const DATA_HOME = envIn.XDG_DATA_HOME || path.join(BASE, "data");
const STATE_HOME = envIn.XDG_STATE_HOME || path.join(BASE, "state");
const FILES_DIR = path.join(BASE, "files");
const RUNTIME_DIR = envIn.RIDEALONG_RUNTIME_DIR || `/tmp/ra-host-e2e-${PORT}`;
const OUT_DIR = envIn.RIDEALONG_E2E_OUT_DIR || path.join(BASE, "out");
const RIDEALONG = path.join(ROOT, "ridealong");
const DESKTOP_BIN = envIn.RIDEALONG_E2E_DESKTOP_BIN || "/driver";
const APP_BIN = "ridealong-wayland-test-app";
const EXTENSION_DIR = path.join(
  envIn.HOME || os.homedir(),
  ".local/share/gnome-shell/extensions/ridealong-overlay@ridealong.local",
);

const childEnv = {
  ...process.env,
  XDG_SESSION_TYPE: envIn.XDG_SESSION_TYPE || "wayland",
  XDG_CURRENT_DESKTOP: envIn.XDG_CURRENT_DESKTOP || "GNOME",
  XDG_CONFIG_HOME: CONFIG_HOME,
  XDG_DATA_HOME: DATA_HOME,
  XDG_STATE_HOME: STATE_HOME,
  RIDEALONG_RUNTIME_DIR: RUNTIME_DIR,
  RIDEALONG_FILES: FILES_DIR,
  RIDEALONG_SESSION_LOST_MS: envIn.RIDEALONG_SESSION_LOST_MS || "1500",
  RIDEALONG_BEAT_MS: envIn.RIDEALONG_BEAT_MS || "500",
  RIDEALONG_E2E_RUN_ID: `${process.pid}-${Date.now()}`,
};
for (const key of [
  "RIDEALONG_CONFIG_DIR", "RIDEALONG_HOST_URL", "RIDEALONG_HOST_TOKEN",
  "RIDEALONG_HOST_SOCK", "RIDEALONG_DESKTOP_SOCK", "VIEWER_URL", "VIEWER_TOKEN",
  "VIEWER_PORT", "RIDEALONG_STRICTNESS",
]) delete childEnv[key];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
const check = (name, ok, detail = "") => {
  results.push(Boolean(ok));
  const suffix = typeof detail === "string" ? detail : JSON.stringify(detail);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${suffix ? ` ${suffix}` : ""}`.slice(0, 800));
  return Boolean(ok);
};
const waitFor = async (predicate, timeoutMs, label) => {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await predicate();
    if (last) return last;
    await sleep(75);
  }
  throw new Error(`timed out waiting for ${label}`);
};
const sh = (cmd) => {
  try {
    return execFileSync("sh", ["-c", cmd], {
      encoding: "utf8", env: childEnv, timeout: 15000, maxBuffer: 8 * 1024 * 1024,
    });
  } catch (err) {
    return `${err.stdout || ""}${err.stderr || ""}`;
  }
};
const systemUnits = () => {
  const out = execFileSync("systemctl", ["--user", "list-units", "--all", "--plain", "--no-legend"], {
    encoding: "utf8", env: childEnv, timeout: 10000,
  });
  return out.split(/\r?\n/).map((line) => line.trim().split(/\s+/)[0]).filter(Boolean);
};
const systemdUserAvailable = () => {
  try {
    const res = spawnSync("systemctl", ["--user", "is-system-running"], {
      env: childEnv, encoding: "utf8", timeout: 5000,
    });
    const state = String(res.stdout || "").trim().split(/\r?\n/)[0].toLowerCase();
    if (["running", "degraded", "starting", "initializing", "maintenance"].includes(state)) return true;
    const env = spawnSync("systemctl", ["--user", "show-environment"], {
      env: childEnv, encoding: "utf8", timeout: 5000,
    });
    return env.status === 0;
  } catch {
    return false;
  }
};
const ourPids = () => {
  const pids = [];
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      const raw = fs.readFileSync(`/proc/${name}/environ`, "utf8");
      if (raw.includes(`RIDEALONG_E2E_RUN_ID=${childEnv.RIDEALONG_E2E_RUN_ID}`)) {
        pids.push(pid);
      }
    } catch { /* process gone */ }
  }
  return pids;
};
const killOurPids = () => {
  for (const pid of ourPids()) {
    try { process.kill(pid, "SIGTERM"); } catch { /* gone */ }
  }
  return waitFor(() => ourPids().length === 0, 3000, "leftover host processes").catch(() => {
    for (const pid of ourPids()) {
      try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    }
    return false;
  });
};

let host = null;
let hostExited = false;
const clients = [];
let approvalTimer = null;
let token = "";
const http = { Authorization: "" };
const base = `http://127.0.0.1:${PORT}`;

const api = async (route, { method = "GET", body, timeoutMs = 8000 } = {}) => {
  const res = await fetch(`${base}${route}`, {
    method,
    headers: { ...http, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, ok: res.ok, json, text };
};
const health = async () => (await api("/api/health", { timeoutMs: 3000 })).json;

const imageInfo = (file) => {
  const [w, h] = execFileSync("identify", ["-format", "%w %h", file], { encoding: "utf8", env: childEnv })
    .trim().split(/\s+/).map(Number);
  return { width: w, height: h };
};
const readRgb = (file) => execFileSync("convert", [file, "-depth", "8", "rgb:-"], {
  env: childEnv,
  maxBuffer: 128 * 1024 * 1024,
});
const pixelDiff = (a, b, width, height) => {
  let changed = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 3;
      const delta = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
      if (delta > 24) changed += 1;
    }
  }
  return { changed, fraction: changed / (width * height) };
};
const countAccent = (rgb, width, height, bottomBand = false) => {
  let count = 0;
  const startY = bottomBand ? Math.floor(height * 0.8) : 0;
  for (let y = startY; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 3;
      const r = rgb[i];
      const g = rgb[i + 1];
      const b = rgb[i + 2];
      if (r < 120 && g > 100 && g < 230 && b > 200 && b - r > 90) count += 1;
    }
  }
  return count;
};

const approvals = [];
const answeredIds = new Set();
let answering = false;
const startApprovalAnswerer = () => {
  approvalTimer = setInterval(async () => {
    if (answering) return;
    answering = true;
    try {
      const res = await api("/api/needs-you", { timeoutMs: 1500 });
      const items = Array.isArray(res.json?.needsYou) ? res.json.needsYou : [];
      for (const item of items) {
        if (answeredIds.has(item.id)) continue;
        answeredIds.add(item.id);
        approvals.push(item);
        console.log(`APPROVAL ${JSON.stringify({ kind: item.kind, app: item.app, actionClass: item.actionClass, reason: item.reason })}`);
        const answered = await api("/api/turn/answer", {
          method: "POST",
          body: { id: item.id, decision: envIn.RIDEALONG_E2E_APPROVAL || "allow" },
          timeoutMs: 4000,
        });
        if (!answered.ok) console.log(`APPROVAL_ANSWER_FAILED ${answered.status} ${answered.text}`);
      }
    } catch { /* viewer not ready yet */ }
    finally { answering = false; }
  }, 75);
  approvalTimer.unref?.();
};

class McpClient {
  constructor(name) {
    this.name = name;
    this.proc = spawn(RIDEALONG, ["mcp", "--mode", "host", "--agent", name], {
      cwd: ROOT,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    clients.push(this);
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";
    this.stderr = "";
    this.elicitations = 0;
    this.exited = new Promise((resolve) => {
      this.proc.once("exit", (code, signal) => { this.exitCode = code; this.exitSignal = signal; resolve({ code, signal }); });
    });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
      this.buffer += chunk;
      let index;
      while ((index = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, index).trim();
        this.buffer = this.buffer.slice(index + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.method === "elicitation/create") {
          this.elicitations += 1;
          const props = message.params?.requestedSchema?.properties || {};
          const content = {};
          for (const [key, schema] of Object.entries(props)) {
            content[key] = schema.enum
              ? (schema.enum.find((entry) => /approve|allow|yes|once/i.test(entry)) || schema.enum[0])
              : (schema.type === "boolean" ? true : "yes");
          }
          this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { action: "accept", content } })}\n`);
          return;
        }
        if (message.id !== undefined && this.pending.has(message.id)) {
          const resolve = this.pending.get(message.id);
          this.pending.delete(message.id);
          resolve(message);
        }
      }
    });
    this.proc.stderr.on("data", (chunk) => { this.stderr += chunk; });
  }

  request(method, params = {}, timeoutMs = 45000) {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        resolve({ error: "timeout" });
      }, timeoutMs);
      timer.unref?.();
    });
  }

  async init() {
    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: { elicitation: {} },
      clientInfo: { name: "ridealong-wayland-e2e", version: "1" },
    });
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  }

  async call(name, args = {}) {
    const started = performance.now();
    const message = await this.request("tools/call", { name, arguments: args });
    const result = message.result || {};
    const text = result.content?.find((part) => part.type === "text")?.text;
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = text ?? message.error; }
    return {
      isError: Boolean(result.isError) || Boolean(message.error),
      j: parsed,
      text: typeof parsed === "string" ? parsed : text,
      content: result.content || [],
      ms: Math.round(performance.now() - started),
      raw: message,
    };
  }

  async close() {
    if (this.exitCode !== undefined) return { code: this.exitCode, signal: this.exitSignal };
    try { this.proc.stdin.end(); } catch { /* already closed */ }
    const outcome = await Promise.race([this.exited, sleep(15000).then(() => ({ timeout: true }))]);
    if (outcome.timeout) { try { this.proc.kill("SIGKILL"); } catch { /* gone */ } }
    return outcome;
  }

  async kill9() {
    try { this.proc.kill("SIGKILL"); } catch { /* gone */ }
    return this.exited;
  }
}

const saveImagePart = (result, name) => {
  const image = result.content.find((part) => part.type === "image");
  if (!image?.data) return null;
  const file = path.join(OUT_DIR, name);
  fs.writeFileSync(file, Buffer.from(image.data, "base64"));
  return file;
};

const driverSocket = () => path.join(RUNTIME_DIR, "desktop.sock");
const driverCall = (method, params = {}, timeoutMs = 15000) => new Promise((resolve, reject) => {
  const sock = net.createConnection(driverSocket());
  let buffer = "";
  const timer = setTimeout(() => {
    try { sock.destroy(); } catch { /* ignore */ }
    reject(new Error(`driver RPC timeout: ${method}`));
  }, timeoutMs);
  sock.setEncoding("utf8");
  sock.on("connect", () => {
    sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })}\n`);
  });
  sock.on("data", (chunk) => {
    buffer += chunk;
    const at = buffer.indexOf("\n");
    if (at === -1) return;
    clearTimeout(timer);
    try {
      const message = JSON.parse(buffer.slice(0, at));
      sock.end();
      if (message.error) reject(new Error(`${message.error.data?.code || message.error.code}: ${message.error.message}`));
      else resolve(message.result);
    } catch (error) {
      sock.end();
      reject(error);
    }
  });
  sock.on("error", (error) => { clearTimeout(timer); reject(error); });
});
const driverScreenshot = async (file, includeOverlay) => {
  const result = await driverCall("screenshot", { sessionId: "e2e-direct", includeOverlay });
  const data = result.data || result.dataBase64;
  if (!data) throw new Error("driver screenshot returned no image data");
  fs.writeFileSync(file, Buffer.from(data, "base64"));
  return file;
};

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.mkdirSync(CONFIG_HOME, { recursive: true, mode: 0o700 });
  fs.mkdirSync(DATA_HOME, { recursive: true });
  fs.mkdirSync(STATE_HOME, { recursive: true });
  fs.mkdirSync(FILES_DIR, { recursive: true });
  fs.mkdirSync(RUNTIME_DIR, { recursive: true, mode: 0o700 });

  const waylandSocket = path.join(envIn.XDG_RUNTIME_DIR || "", envIn.WAYLAND_DISPLAY || "wayland-0");
  check("Wayland display socket exists", fs.existsSync(waylandSocket), waylandSocket);
  const xdpy = spawnSync("xdpyinfo", ["-display", envIn.DISPLAY || ":0"], { env: childEnv, timeout: 5000 });
  check(
    "XWayland display is reachable (legacy X11 connection required by driver)",
    xdpy.status === 0,
    xdpy.status === 0 ? envIn.DISPLAY : `${xdpy.stdout || ""}${xdpy.stderr || ""}`.trim().slice(0, 200),
  );
  if (xdpy.status !== 0) throw new Error("XWayland display is not reachable");

  const extensionInstalled = fs.existsSync(path.join(EXTENSION_DIR, "extension.js"));
  const systemdAvailable = systemdUserAvailable();
  console.log(`ENV systemdUser=${systemdAvailable} extensionInstalled=${extensionInstalled} display=${envIn.DISPLAY} wayland=${envIn.WAYLAND_DISPLAY}`);

  // 1. host install -> viewer URL serves UI, host-stream delivers frames.
  const installArgs = ["host", "install", "--port", String(PORT), "--presence", "minimal", "--backend", "wayland"];
  if (!systemdAvailable) installArgs.push("--unsafe-no-systemd");
  const install = spawnSync(RIDEALONG, installArgs, {
    cwd: ROOT, env: childEnv, encoding: "utf8", timeout: 30000,
  });
  const installOut = `${install.stdout || ""}\n${install.stderr || ""}`;
  check("host install succeeds", install.status === 0, install.status === 0 ? "" : installOut.trim());
  const viewerUrl = /Viewer:\s+(\S+)/.exec(installOut)?.[1] || "";
  check("host install prints viewer URL", viewerUrl === `http://127.0.0.1:${PORT}/`, viewerUrl);
  const configFile = path.join(CONFIG_HOME, "ridealong", "host.json");
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  config.desktopBin = DESKTOP_BIN;
  fs.writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  token = config.token;
  http.Authorization = `Bearer ${token}`;
  check(
    "host config defaults to strict/minimal/wayland",
    config.strictness === "strict" && config.presence === "minimal" && config.backend === "wayland"
      && Boolean(config.unsafeNoSystemd) === !systemdAvailable,
    { strictness: config.strictness, presence: config.presence, backend: config.backend, unsafeNoSystemd: config.unsafeNoSystemd },
  );

  // Start foreground host daemon and wait for health.
  const logFile = path.join(OUT_DIR, "host-daemon.log");
  const logStream = fs.createWriteStream(logFile);
  host = spawn(RIDEALONG, ["host", "start", "--foreground"], {
    cwd: ROOT, env: childEnv, stdio: ["ignore", "pipe", "pipe"],
  });
  host.stdout.on("data", (chunk) => { logStream.write(chunk); });
  host.stderr.on("data", (chunk) => { logStream.write(chunk); });
  host.exited = new Promise((resolve) => {
    host.once("exit", (code, signal) => { hostExited = true; resolve({ code, signal }); });
  });
  await waitFor(async () => {
    if (hostExited) throw new Error(`host start exited early (see ${logFile})`);
    try {
      const res = await fetch(`${base}/api/health`, { headers: http, signal: AbortSignal.timeout(1000) });
      return res.status === 200;
    } catch { return false; }
  }, 15000, "host daemon health");
  await waitFor(async () => {
    const h = await health();
    return Boolean(h?.capabilities?.driver);
  }, 12000, "driver capabilities in health");

  const html = await fetch(`${viewerUrl}?token=${encodeURIComponent(token)}`, { signal: AbortSignal.timeout(5000) });
  const htmlText = await html.text();
  check(
    "viewer URL serves HTML UI",
    html.status === 200 && /text\/html/i.test(html.headers.get("content-type") || "") && /Ridealong/.test(htmlText) && /host-canvas/.test(htmlText),
    `HTTP ${html.status} ${html.headers.get("content-type")}`,
  );

  let WebSocketImpl = globalThis.WebSocket;
  try {
    const mod = await import(new URL("../viewer/node_modules/ws/wrapper.mjs", import.meta.url));
    WebSocketImpl = mod.default || WebSocketImpl;
  } catch { /* use built-in WebSocket if available */ }
  const streamFrame = await new Promise((resolve) => {
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    const ws = new WebSocketImpl(`ws://127.0.0.1:${PORT}/host-stream?token=${encodeURIComponent(token)}`);
    const timer = setTimeout(() => {
      try { ws.terminate?.() ?? ws.close(); } catch { /* ignore */ }
      finish({ ok: false, reason: "timeout" });
    }, 8000);
    ws.binaryType = "arraybuffer";
    ws.on?.("message", (data) => {
      clearTimeout(timer);
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
      try { ws.terminate?.() ?? ws.close(); } catch { /* ignore */ }
      const magic = buf.length >= 24 ? buf.readUInt32BE(0) : 0;
      const png = buf.length >= 28 && buf[24] === 0x89 && buf[25] === 0x50 && buf[26] === 0x4e && buf[27] === 0x47;
      finish({ ok: magic === 0x52414631 && buf.length > 24 && png, bytes: buf.length, magic: magic.toString(16), png });
    });
    ws.on?.("error", (err) => { clearTimeout(timer); finish({ ok: false, reason: err?.message || "websocket error" }); });
  });
  check("host-stream sends a frame captured from the Wayland virtual monitor", streamFrame.ok, streamFrame);

  startApprovalAnswerer();
  // Direct viewer app used by strict approvals: wait for viewer endpoint.
  await waitFor(async () => {
    const res = await api("/api/needs-you", { timeoutMs: 1500 });
    return res.status === 200;
  }, 8000, "viewer API ready");

  // 2. MCP host session: capabilities, screenshot, launch, input, presence.
  const c1 = new McpClient("Claude");
  await c1.init();
  const caps = await c1.call("desktop_capabilities");
  const capsJson = caps.j || {};
  check(
    "desktop_capabilities reports backend wayland and capture/input support",
    !caps.isError && capsJson.backend === "wayland"
      && capsJson.capture === "portal_screencast_pipewire"
      && capsJson.input === "portal_remote_desktop_notify"
      && capsJson.screenCast === true && capsJson.remoteDesktop === true
      && capsJson.width === 1920 && capsJson.height === 1080,
    {
      backend: capsJson.backend, capture: capsJson.capture, input: capsJson.input,
      width: capsJson.width, height: capsJson.height, err: caps.isError && capsJson,
    },
  );
  check(
    "desktop_capabilities reports host mode, minimal presence and containment",
    capsJson.hostMode === true && capsJson.presence === "minimal"
      && /systemd/i.test(String(capsJson.platformCapabilities?.containment || capsJson.platform_capabilities?.containment || "")),
    { hostMode: capsJson.hostMode, presence: capsJson.presence, containment: capsJson.platformCapabilities?.containment },
  );
  const capsRemediation = Array.isArray(capsJson.remediation) ? capsJson.remediation.join(" ") : "";
  const monitor = capsJson.inputMonitor || {};
  check(
    "desktop_capabilities reports physical-input limitation honestly with remediation",
    monitor.enabled === false
      ? /\/dev\/input|evdev/i.test(`${monitor.error || ""} ${capsRemediation}`)
      : monitor.deviceCount > 0,
    { inputMonitor: monitor, remediationCount: Array.isArray(capsJson.remediation) ? capsJson.remediation.length : 0 },
  );
  check(
    "desktop_capabilities reports overlay/presence rendering path and remediation",
    extensionInstalled
      ? capsJson.overlay === true && capsJson.presenceRendering === "gnome-shell-extension"
      : capsJson.overlay === false && capsJson.presenceRendering === "none"
        && /GNOME Shell extension|layer_shell/i.test(capsRemediation),
    {
      extensionInstalled, overlay: capsJson.overlay,
      presenceRendering: capsJson.presenceRendering,
      remediation: capsJson.remediation,
    },
  );

  check("host session health shows strictness strict", (await health())?.strictness === "strict");
  const cliStatus = spawnSync(RIDEALONG, ["host", "status"], { cwd: ROOT, env: childEnv, encoding: "utf8", timeout: 15000 });
  check(
    "ridealong host status works through the viewer merge",
    cliStatus.status === 0 && /State:\s+watch/i.test(cliStatus.stdout) && /Strictness:\s+strict/i.test(cliStatus.stdout)
      && /Backend:\s+wayland/i.test(cliStatus.stdout),
    cliStatus.stdout.trim().split("\n").slice(0, 8).join(" | "),
  );

  // Idle desktop screenshot from the driver/portal before launching the app.
  const idleShot = await c1.call("desktop_screenshot");
  const idleShotPath = saveImagePart(idleShot, "wayland-desktop-idle.png");
  let W = 0;
  let H = 0;
  let idleRgb = Buffer.alloc(0);
  if (idleShotPath) {
    const size = imageInfo(idleShotPath);
    W = size.width;
    H = size.height;
    idleRgb = readRgb(idleShotPath);
  }
  let nonBackground = 0;
  if (idleShotPath) {
    for (let i = 0; i < idleRgb.length; i += 3 * 97) {
      if (idleRgb[i] + idleRgb[i + 1] + idleRgb[i + 2] > 20) nonBackground += 1;
    }
  }
  check(
    "desktop_screenshot captures the 1920x1080 virtual monitor through PipeWire",
    !idleShot.isError && Boolean(idleShotPath) && W === 1920 && H === 1080 && nonBackground > 100,
    { width: W, height: H, image: idleShotPath, err: idleShot.isError && idleShot.j },
  );

  const tag1 = `wayland${Date.now() % 100000}`;
  const output1 = path.join(BASE, `typed-${tag1}.txt`);
  const launch1 = await c1.call("desktop_launch", {
    app: APP_BIN,
    args: [output1, tag1],
    env: { GDK_BACKEND: "wayland", GDK_GL: "disable" },
  });
  check(
    "desktop_launch Wayland-native GTK app succeeds after approval",
    !launch1.isError,
    { ms: launch1.ms, pid: launch1.j?.pid, containment: launch1.j?.containment, slice: launch1.j?.slice, err: launch1.isError && launch1.j },
  );
  await waitFor(() => approvals.length >= 1, 4000, "first viewer approval card");
  const approval1 = approvals[0];
  check(
    "approval appears as viewer approve card scoped to the app",
    approval1?.kind === "approve" && /ridealong-wayland-test-app|python3/i.test(String(approval1?.app || "")) && /asks you first/i.test(approval1?.reason || ""),
    { kind: approval1?.kind, app: approval1?.app, actionClass: approval1?.actionClass, reason: approval1?.reason },
  );
  if (systemdAvailable) {
    const slice1 = launch1.j?.slice || "";
    await waitFor(() => systemUnits().includes(slice1), 4000, `systemd slice ${slice1}`);
    check("launched app runs in a systemd user slice", launch1.j?.containment === "systemd" && Boolean(slice1) && systemUnits().includes(slice1), { slice: slice1, unit: launch1.j?.unit });
  } else {
    check(
      "launched app runs in documented degraded PGID containment (no systemd user manager)",
      launch1.j?.containment === "pgid" && !launch1.j?.slice,
      { containment: launch1.j?.containment, slice: launch1.j?.slice, pgid: launch1.j?.pgid },
    );
  }
  await waitFor(() => sh(`ps -eo args | grep -F '${tag1}' | grep -v grep`).trim().length > 0, 5000, "GTK app process");
  const windowsResult = await waitFor(async () => {
    const res = await c1.call("desktop_windows");
    const match = (res.j?.windows || []).find((win) => String(win.title || "").includes(tag1));
    return match ? { res, match } : null;
  }, 8000, "Wayland app window in AT-SPI window list");
  check(
    "Wayland window list reports the launched app via AT-SPI",
    !windowsResult.res.isError && windowsResult.match?.title === tag1 && windowsResult.match?.pid > 0,
    { title: windowsResult.match?.title, appId: windowsResult.match?.appId, bounds: windowsResult.match?.bounds, pid: windowsResult.match?.pid, owner: windowsResult.match?.owner },
  );
  const hideOverview = () => spawnSync("gdbus", [
    "call", "--session", "--dest", "org.gnome.Shell", "--object-path", "/org/gnome/Shell",
    "--method", "org.freedesktop.DBus.Properties.Set", "org.gnome.Shell", "OverviewActive", "<false>",
  ], { env: childEnv, timeout: 5000 });
  hideOverview();
  await sleep(900);

  const afterLaunchShot = await c1.call("desktop_screenshot");
  const afterLaunchPath = saveImagePart(afterLaunchShot, "wayland-desktop-app.png");
  let launchDiff = { changed: 0, fraction: 0 };
  if (afterLaunchPath && idleShotPath) {
    launchDiff = pixelDiff(idleRgb, readRgb(afterLaunchPath), W, H);
  }
  check(
    "desktop_screenshot image changes when the Wayland app opens fullscreen",
    !afterLaunchShot.isError && Boolean(afterLaunchPath) && launchDiff.fraction > 0.15,
    { fraction: Number(launchDiff.fraction.toFixed(3)), changed: launchDiff.changed },
  );

  // Pointer click into the fullscreen app's entry (entry bounds 24,54 600x34).
  // The pointer must reach the app window (GTK logs an enter event) before
  // the click checks below, so a shell-side pointer grab fails here clearly.
  const pointerEnter = await c1.call("desktop_move", { x: 300, y: 71 });
  const entered = await waitFor(
    () => fs.existsSync(`${output1}.events`) && /enter/.test(fs.readFileSync(`${output1}.events`, "utf8")),
    3000,
    "pointer enter event in the Wayland app",
  ).then(() => true, () => false);
  check("desktop_move pointer reaches the Wayland app window (enter event)", !pointerEnter.isError && entered, {
    err: pointerEnter.isError && pointerEnter.j,
  });
  const clickEntry = await c1.call("desktop_click", { x: 300, y: 71 });
  check("desktop_click reaches the Wayland app (pointer button)", !clickEntry.isError, { ms: clickEntry.ms, err: clickEntry.isError && clickEntry.j });
  await sleep(250);

  const typed = await c1.call("desktop_type", { text: "host ok", screenshot: true });
  const typedShotPath = saveImagePart(typed, "wayland-type-screenshot.png");
  check(
    "desktop_type with screenshot:true returns text and image",
    !typed.isError && typed.content.some((part) => part.type === "image") && Boolean(typedShotPath),
    { ms: typed.ms, err: typed.isError && typed.j },
  );
  await sleep(300);
  const typedText = fs.existsSync(output1) ? fs.readFileSync(output1, "utf8") : "";
  check("typed text actually landed in the Wayland app", typedText === "host ok", { typedText });

  const enterKey = await c1.call("desktop_key", { key: "Return" });
  check("desktop_key Return reaches the Wayland app", !enterKey.isError, { err: enterKey.isError && enterKey.j });
  await waitFor(() => fs.existsSync(`${output1}.enter`) && fs.readFileSync(`${output1}.enter`, "utf8") === "host ok", 3000, "Enter handling in app");

  const extraKey = await c1.call("desktop_key", { key: "x" });
  await sleep(150);
  const backspace = await c1.call("desktop_key", { key: "BackSpace" });
  await sleep(250);
  const afterKeys = fs.existsSync(output1) ? fs.readFileSync(output1, "utf8") : "";
  check(
    "desktop_key character + BackSpace edit the Wayland entry",
    !extraKey.isError && !backspace.isError && afterKeys === "host ok",
    { afterKeys, extraErr: extraKey.isError && extraKey.j, backspaceErr: backspace.isError && backspace.j },
  );

  // Snapshot ref click reaches the app's "Click me" button (fullscreen origin 0,0).
  const snapshot = await c1.call("desktop_snapshot");
  const buttonNode = (snapshot.j?.tree || []).find((node) => node.role === "push_button" && /Click me/i.test(node.name || ""));
  check(
    "desktop_snapshot exposes the Wayland button with bounds",
    !snapshot.isError && Boolean(buttonNode?.ref),
    { ref: buttonNode?.ref, bounds: buttonNode?.bounds, treeCount: snapshot.j?.tree?.length },
  );
  if (buttonNode?.ref) {
    const clickButton = await c1.call("desktop_click", { ref: buttonNode.ref });
    await waitFor(
      () => fs.existsSync(`${output1}.click`) && /button clicked/.test(fs.readFileSync(`${output1}.click`, "utf8")),
      2500,
      "button click sidecar file",
    ).catch(() => false);
    const clicked = fs.existsSync(`${output1}.click`) ? fs.readFileSync(`${output1}.click`, "utf8") : "";
    const pointerEvents = fs.existsSync(`${output1}.events`) ? fs.readFileSync(`${output1}.events`, "utf8").trim().split("\n").slice(-8) : [];
    check(
      "desktop_click by snapshot ref reaches the Wayland button",
      !clickButton.isError && /button clicked/.test(clicked),
      { pointerEvents, clicked, result: clickButton.j, err: clickButton.isError && clickButton.j },
    );
  }

  // Presence rendering through the optional GNOME Shell extension (or honest degrade).
  hideOverview();
  await c1.call("desktop_click", { x: 300, y: 71 });
  await sleep(450);
  const presenceVisiblePath = path.join(OUT_DIR, "wayland-presence-visible.png");
  let accentVisible = 0;
  const presenceDeadline = Date.now() + 2500;
  while (Date.now() < presenceDeadline) {
    await driverScreenshot(presenceVisiblePath, true);
    accentVisible = countAccent(readRgb(presenceVisiblePath), W, H, true);
    if (extensionInstalled ? accentVisible > 500 : accentVisible < 50) break;
    await sleep(120);
  }
  const agentAfterPresence = await c1.call("desktop_screenshot");
  const agentAfterPresencePath = saveImagePart(agentAfterPresence, "wayland-agent-screenshot.png");
  const accentAgent = agentAfterPresencePath ? countAccent(readRgb(agentAfterPresencePath), W, H, true) : -1;
  if (extensionInstalled) {
    check(
      "minimal presence renders on GNOME Wayland via the optional Shell extension",
      accentVisible > 500,
      { accentVisible, image: presenceVisiblePath },
    );
    check(
      "presence never appears in agent desktop_screenshot (capture-sync hide)",
      !agentAfterPresence.isError && accentAgent >= 0 && accentAgent < 50,
      { accentAgent, image: agentAfterPresencePath },
    );
  } else {
    check(
      "without the GNOME extension presence degrades to nothing without errors",
      accentVisible < 50 && !agentAfterPresence.isError && accentAgent >= 0 && accentAgent < 50,
      { accentVisible, accentAgent, err: agentAfterPresence.isError && agentAfterPresence.j },
    );
  }
  let accentIdle = accentVisible;
  if (extensionInstalled) {
    const idleDeadline = Date.now() + 4500;
    const idlePresencePath = path.join(OUT_DIR, "wayland-presence-idle.png");
    while (Date.now() < idleDeadline) {
      await sleep(250);
      await driverScreenshot(idlePresencePath, true);
      accentIdle = countAccent(readRgb(idlePresencePath), W, H, true);
      if (accentIdle < 50) break;
    }
    check("presence hides after idle timeout", accentIdle < 50, { accentIdle });
  }
  check("strict approval was asked at most once for launch + input in the app", approvals.length === 1, { approvals: approvals.length });

  // 3. Viewer Stop (panic) blocks agent input for real on Wayland.
  const panic = await api("/api/panic", { method: "POST", body: { reason: "Stop button" } });
  await waitFor(async () => {
    const h = await health();
    return h?.panicActive === true && h?.state === "panic";
  }, 4000, "panicActive after viewer Stop");
  const panicHealth = await health();
  check(
    "viewer Stop sets panic and halts the Wayland session",
    panic.status === 200 && panicHealth.panicActive === true && panicHealth.state === "panic",
    { status: panic.status, state: panicHealth.state, panicReason: panicHealth.panicReason },
  );
  const blocked = await c1.call("desktop_click", { x: 300, y: 71 });
  check(
    "agent input is refused after viewer Stop with clear message",
    blocked.isError && /panic_active|panic active|pressed Stop|Stop button/i.test(blocked.text || ""),
    blocked.text,
  );
  const resume = await api("/api/control/resume", { method: "POST", body: { reason: "e2e panic hand back" } });
  await waitFor(async () => {
    const h = await health();
    return h?.panicActive === false && h?.humanActive === false;
  }, 4000, "panic cleared after resume");
  const clickAfterPanic = await c1.call("desktop_click", { x: 300, y: 71 });
  check(
    "resume after panic clears state and agent input works again",
    resume.status === 200 && !clickAfterPanic.isError,
    { status: resume.status, err: clickAfterPanic.isError && clickAfterPanic.j },
  );

  // 4. Graceful MCP close reaps the launched process (and slice if systemd).
  const slice1 = launch1.j?.slice || "";
  const closed1 = await c1.close();
  await waitFor(async () => {
    const h = await health();
    return h?.sessions === 0 && h?.closingSessions === 0;
  }, 10000, "sessions 0 after graceful close");
  await waitFor(() => sh(`ps -eo args | grep -F '${tag1}' | grep -v grep`).trim() === "", 6000, "graceful process reap");
  if (systemdAvailable) {
    await waitFor(() => !systemUnits().includes(slice1), 5000, "slice gone after graceful close");
  }
  const healthGraceful = await health();
  const graceLeft = sh(`ps -eo args | grep -F '${tag1}' | grep -v grep`).trim();
  check(
    systemdAvailable
      ? "graceful close reaps process, slice and session"
      : "graceful close reaps process and session in degraded PGID containment",
    closed1.code === 0 && !graceLeft && healthGraceful.sessions === 0 && healthGraceful.closingSessions === 0
      && (!systemdAvailable || !systemUnits().includes(slice1)),
    { exit: closed1, left: graceLeft, slicePresent: systemdAvailable ? systemUnits().includes(slice1) : false, sessions: healthGraceful.sessions, closing: healthGraceful.closingSessions },
  );

  // 5. kill -9 MCP process reaps the launched process (and slice if systemd).
  const c2 = new McpClient("Claude");
  await c2.init();
  const tag2 = `waylandkill${Date.now() % 100000}`;
  const output2 = path.join(BASE, `typed-${tag2}.txt`);
  const launch2 = await c2.call("desktop_launch", {
    app: APP_BIN,
    args: [output2, tag2],
    env: { GDK_BACKEND: "wayland", GDK_GL: "disable" },
  });
  if (launch2.isError || approvals.length < 2) {
    console.log(`DEBUG launch2 isError=${launch2.isError} j=${JSON.stringify(launch2.j).slice(0, 200)} stderr=${c2.stderr.slice(0, 300)}`);
  }
  await waitFor(() => approvals.length >= 2, 4000, "second session approval");
  await waitFor(() => sh(`ps -eo args | grep -F '${tag2}' | grep -v grep`).trim().length > 0, 5000, "second GTK app process");
  const slice2 = launch2.j?.slice || "";
  if (systemdAvailable) await waitFor(() => systemUnits().includes(slice2), 4000, "second systemd slice");
  const healthBeforeKill = await health();
  check("second session runs before kill -9", !launch2.isError && healthBeforeKill.sessions >= 1, { sessions: healthBeforeKill.sessions, slice: slice2, containment: launch2.j?.containment });
  await c2.kill9();
  await waitFor(async () => {
    const h = await health();
    return h?.sessions === 0 && h?.closingSessions === 0;
  }, 15000, "sessions 0 after kill -9");
  await waitFor(() => sh(`ps -eo args | grep -F '${tag2}' | grep -v grep`).trim() === "", 7000, "kill -9 process reap");
  if (systemdAvailable) await waitFor(() => !systemUnits().includes(slice2), 6000, "slice gone after kill -9");
  const healthKilled = await health();
  const killLeft = sh(`ps -eo args | grep -F '${tag2}' | grep -v grep`).trim();
  check(
    systemdAvailable
      ? "kill -9 MCP process reaps process, slice and session"
      : "kill -9 MCP process reaps process and session in degraded PGID containment",
    !killLeft && healthKilled.sessions === 0 && healthKilled.closingSessions === 0
      && (!systemdAvailable || !systemUnits().includes(slice2)),
    { left: killLeft, slicePresent: systemdAvailable ? systemUnits().includes(slice2) : false, sessions: healthKilled.sessions, closing: healthKilled.closingSessions },
  );
  check("second session asked for its own app approval", approvals.length === 2, { approvals: approvals.length });

  // 6. SIGTERM to `host start --foreground` leaves no daemon/viewer/driver or sockets.
  const beforePids = ourPids();
  check("daemon, viewer and driver are running before SIGTERM", beforePids.length >= 3, { pids: beforePids });
  host.kill("SIGTERM");
  const hostOutcome = await Promise.race([host.exited, sleep(12000).then(() => ({ timeout: true }))]);
  const cleared = await waitFor(() => ourPids().length === 0, 7000, "daemon/viewer/driver exit after SIGTERM").catch(() => false);
  const hostSock = path.join(RUNTIME_DIR, "host.sock");
  const desktopSock = path.join(RUNTIME_DIR, "desktop.sock");
  check(
    "SIGTERM to host start --foreground leaves no processes or sockets",
    !hostOutcome.timeout && cleared && !fs.existsSync(hostSock) && !fs.existsSync(desktopSock),
    { exit: hostOutcome, cleared, hostSock: fs.existsSync(hostSock), desktopSock: fs.existsSync(desktopSock) },
  );
}

try {
  await main();
} catch (err) {
  check("e2e wayland run completed without exception", false, err?.stack || err?.message || String(err));
} finally {
  if (approvalTimer) clearInterval(approvalTimer);
  for (const client of clients) {
    try {
      if (client.exitCode === undefined && !client.proc.killed) client.proc.kill("SIGKILL");
    } catch { /* gone */ }
  }
  if (host && !hostExited) {
    try { host.kill("SIGTERM"); } catch { /* gone */ }
    await Promise.race([host.exited, sleep(4000)]);
    if (!hostExited) { try { host.kill("SIGKILL"); } catch { /* gone */ } }
  }
  if (ourPids().length) await killOurPids();
  const passed = results.filter(Boolean).length;
  console.log(`${passed}/${results.length} passed`);
  if (passed !== results.length) process.exitCode = 1;
}
