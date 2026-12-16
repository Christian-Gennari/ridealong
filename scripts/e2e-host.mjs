#!/usr/bin/env node
// End-to-end acceptance test for Linux host takeover mode on a real X11
// display (Xvfb + xfwm4 compositor + xfce4-panel). It installs an isolated
// host config, starts `ridealong host start --foreground`, drives the MCP
// server over stdio, answers approvals through the viewer API, checks presence
// rendering on the composited root window, physical/XTEST human priority and
// panic, session teardown after graceful close and kill -9, and finally stops
// the foreground daemon and verifies no daemon/viewer/driver or sockets remain.
//
// Environment:
//   RIDEALONG_E2E_DISPLAY   X11 display to drive (default: $DISPLAY or :142)
//   RIDEALONG_E2E_PORT      Viewer/driver port (default: 16191)
//   RIDEALONG_E2E_CONFIG_DIR XDG config home containing ridealong/host.json
//   RIDEALONG_RUNTIME_DIR   Short runtime dir for sockets (default /tmp/ra-host-e2e-PORT)
//   RIDEALONG_E2E_OUT_DIR   Directory for screenshots and logs
//   RIDEALONG_E2E_DESKTOP_BIN  Path to release ridealong-desktop (auto-detected)
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const envIn = process.env;
const DISPLAY = envIn.RIDEALONG_E2E_DISPLAY || envIn.DISPLAY || ":142";
const PORT = Number(envIn.RIDEALONG_E2E_PORT || envIn.PORT || 16191);
const BASE = envIn.RIDEALONG_E2E_BASE
  || (envIn.RIDEALONG_E2E_CONFIG_DIR
    ? path.dirname(path.resolve(envIn.RIDEALONG_E2E_CONFIG_DIR))
    : path.join(os.tmpdir(), `ridealong-host-e2e-${PORT}`));
const CONFIG_HOME = envIn.RIDEALONG_E2E_CONFIG_DIR || envIn.XDG_CONFIG_HOME || path.join(BASE, "config");
const DATA_HOME = envIn.XDG_DATA_HOME || path.join(BASE, "data");
const STATE_HOME = envIn.XDG_STATE_HOME || path.join(BASE, "state");
const FILES_DIR = path.join(BASE, "files");
const RUNTIME_DIR = envIn.RIDEALONG_RUNTIME_DIR || `/tmp/ra-host-e2e-${PORT}`;
const OUT_DIR = envIn.RIDEALONG_E2E_OUT_DIR || path.join(BASE, "out");
const RIDEALONG = path.join(ROOT, "ridealong");
const DESKTOP_BIN = envIn.RIDEALONG_E2E_DESKTOP_BIN
  || path.join(ROOT, "driver", "target", "release", "ridealong-desktop");
const DBUS = envIn.DBUS_SESSION_BUS_ADDRESS || "unix:path=/run/user/1000/bus";

const childEnv = {
  ...process.env,
  DISPLAY,
  XDG_SESSION_TYPE: envIn.XDG_SESSION_TYPE || "x11",
  XDG_CURRENT_DESKTOP: envIn.XDG_CURRENT_DESKTOP || "XFCE",
  DBUS_SESSION_BUS_ADDRESS: DBUS,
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
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${suffix ? ` ${suffix}` : ""}`.slice(0, 600));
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
    return execFileSync("sh", ["-c", cmd], { encoding: "utf8", env: childEnv, timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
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

const shot = (name) => {
  const file = path.join(OUT_DIR, name);
  execFileSync("import", ["-window", "root", file], { env: childEnv, timeout: 15000 });
  return file;
};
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
  let maskChanged = 0;
  let maskBlackArtifacts = 0;
  const edge = 4;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 3;
      const dr = Math.abs(a[i] - b[i]);
      const dg = Math.abs(a[i + 1] - b[i + 1]);
      const db = Math.abs(a[i + 2] - b[i + 2]);
      const delta = dr + dg + db;
      if (delta <= 24) continue;
      changed += 1;
      const inMask = x < edge || x >= width - edge || y < edge || y >= height - edge
        || (y < 80 && Math.abs(x - width / 2) < 360);
      if (inMask) {
        maskChanged += 1;
        const activeBlack = b[i] < 10 && b[i + 1] < 10 && b[i + 2] < 10;
        const idleNotBlack = (a[i] + a[i + 1] + a[i + 2]) > 45;
        if (activeBlack && idleNotBlack) maskBlackArtifacts += 1;
      }
    }
  }
  return { changed, maskChanged, maskBlackArtifacts, fraction: changed / (width * height) };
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
        const decision = envIn.RIDEALONG_E2E_APPROVAL || "allow";
        await api("/api/turn/answer", { method: "POST", body: { id: item.id, decision }, timeoutMs: 4000 });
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
      clientInfo: { name: "ridealong-host-e2e", version: "1" },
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

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.mkdirSync(CONFIG_HOME, { recursive: true, mode: 0o700 });
  fs.mkdirSync(DATA_HOME, { recursive: true });
  fs.mkdirSync(STATE_HOME, { recursive: true });
  fs.mkdirSync(FILES_DIR, { recursive: true });
  fs.mkdirSync(RUNTIME_DIR, { recursive: true, mode: 0o700 });
  const xdpy = spawnSync("xdpyinfo", ["-display", DISPLAY], { env: childEnv, timeout: 5000 });
  if (xdpy.status !== 0) throw new Error(`X display ${DISPLAY} is not reachable; start Xvfb + xfwm4 + xfce4-panel first`);

  // 1. host install -> viewer URL serves UI, host-stream delivers frames.
  const install = spawnSync(RIDEALONG, ["host", "install", "--port", String(PORT), "--presence", "minimal"], {
    cwd: ROOT, env: childEnv, encoding: "utf8", timeout: 30000,
  });
  const installOut = `${install.stdout || ""}\n${install.stderr || ""}`;
  check("host install succeeds", install.status === 0, install.status === 0 ? "" : installOut.trim());
  const viewerUrl = /Viewer:\s+(\S+)/.exec(installOut)?.[1] || "";
  check("host install prints viewer URL", viewerUrl === `http://127.0.0.1:${PORT}/`, viewerUrl);
  const configFile = path.join(CONFIG_HOME, "ridealong", "host.json");
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  if (envIn.RIDEALONG_E2E_DESKTOP_BIN || fs.existsSync(DESKTOP_BIN)) {
    if (!fs.existsSync(DESKTOP_BIN)) throw new Error(`ridealong-desktop release binary not found at ${DESKTOP_BIN}`);
    config.desktopBin = DESKTOP_BIN;
    fs.writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  }
  token = config.token;
  http.Authorization = `Bearer ${token}`;
  check("host config defaults to strict/minimal", config.strictness === "strict" && config.presence === "minimal", {
    strictness: config.strictness, presence: config.presence,
  });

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
  }, 12000, "host daemon health");

  const html = await fetch(`${viewerUrl}?token=${encodeURIComponent(token)}`, { signal: AbortSignal.timeout(5000) });
  const htmlText = await html.text();
  check(
    "viewer URL serves HTML UI",
    html.status === 200 && /text\/html/i.test(html.headers.get("content-type") || "") && /Ridealong/.test(htmlText) && /host-canvas/.test(htmlText),
    `HTTP ${html.status} ${html.headers.get("content-type")}`,
  );

  // Host stream frame.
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
    }, 6000);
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
  check("host-stream sends a host frame", streamFrame.ok, streamFrame);

  startApprovalAnswerer();
  const size = imageInfo(shot("presence-idle.png"));
  const W = size.width;
  const H = size.height;

  // 2. MCP host session: capabilities, launch approval, window, click, type, presence.
  const c1 = new McpClient("Claude");
  await c1.init();
  const caps = await c1.call("desktop_capabilities");
  check(
    "desktop_capabilities reports host mode, minimal presence and systemd containment",
    !caps.isError && caps.j?.hostMode === true && caps.j?.presence === "minimal"
      && /systemd/i.test(String(caps.j?.platformCapabilities?.containment || caps.j?.platform_capabilities?.containment || "")),
    { backend: caps.j?.backend, presence: caps.j?.presence, containment: caps.j?.platformCapabilities?.containment, err: caps.isError && caps.j },
  );
  check("host session health shows strictness strict", (await health())?.strictness === "strict");
  const cliStatus = spawnSync(RIDEALONG, ["host", "status"], { cwd: ROOT, env: childEnv, encoding: "utf8", timeout: 15000 });
  check(
    "ridealong host status works through the viewer merge",
    cliStatus.status === 0 && /State:\s+watch/i.test(cliStatus.stdout) && /Strictness:\s+strict/i.test(cliStatus.stdout)
      && /Backend:\s+x11/i.test(cliStatus.stdout),
    cliStatus.stdout.trim().split("\n").slice(0, 8).join(" | "),
  );

  const tag1 = `hoste2e${Date.now() % 100000}`;
  const launch1 = await c1.call("desktop_launch", {
    app: "xfce4-terminal",
    args: ["--disable-server", "--title", tag1, "-x", "sh", "-c", `sleep 4001 # ${tag1}`],
  });
  check("desktop_launch xfce4-terminal succeeds after approval", !launch1.isError, { ms: launch1.ms, sessionId: launch1.j?.sessionId, slice: launch1.j?.slice, err: launch1.isError && launch1.j });
  await waitFor(() => approvals.length >= 1, 4000, "first viewer approval card");
  const approval1 = approvals[0];
  check(
    "approval appears as viewer approve card scoped to the app",
    approval1?.kind === "approve" && approval1?.app === "xfce4-terminal" && /asks you first/i.test(approval1?.reason || ""),
    { kind: approval1?.kind, app: approval1?.app, actionClass: approval1?.actionClass, reason: approval1?.reason },
  );
  const slice1 = launch1.j?.slice || "";
  const unit1 = launch1.j?.unit || "";
  const session1 = launch1.j?.sessionId || "";
  await waitFor(() => sh(`ps -eo args | grep -F '${tag1}' | grep -v grep`).trim().length > 0, 4000, "terminal process");
  await waitFor(() => systemUnits().includes(slice1), 4000, `systemd slice ${slice1}`);
  check("launched terminal runs in a systemd user slice", Boolean(slice1) && systemUnits().includes(slice1), { slice: slice1, unit: unit1 });

  let w1 = null;
  let wins = null;
  await waitFor(async () => {
    wins = await c1.call("desktop_windows");
    w1 = (wins.j?.windows || []).find((win) => win.title === tag1);
    return Boolean(w1);
  }, 6000, "own terminal window");
  check("own window listed with owner self", w1?.owner === "self", w1);
  const cx = (w1?.bounds?.x ?? 100) + 220;
  const cy = (w1?.bounds?.y ?? 100) + 160;
  await sleep(2300);
  const idlePath = shot("presence-idle.png");
  const idleRgb = readRgb(idlePath);

  const click1 = await c1.call("desktop_click", { x: cx, y: cy });
  const activePath = path.join(OUT_DIR, "presence-after-click.png");
  let activeDiff = { changed: 0, maskChanged: 0, maskBlackArtifacts: 0, fraction: 0 };
  for (let attempt = 0; attempt < 14; attempt += 1) {
    await sleep(attempt === 0 ? 140 : 90);
    shot("presence-after-click.png");
    const candidateDiff = pixelDiff(idleRgb, readRgb(activePath), W, H);
    if (candidateDiff.maskChanged > activeDiff.maskChanged) activeDiff = candidateDiff;
    if (candidateDiff.maskChanged > 1000) { activeDiff = candidateDiff; break; }
  }
  check("agent click works", !click1.isError, { ms: click1.ms, x: cx, y: cy, err: click1.isError && click1.j });
  const agentShot1 = await c1.call("desktop_screenshot");
  const agentShotPath = saveImagePart(agentShot1, "agent-screenshot.png");
  check("desktop_screenshot returns an image while presence is active", !agentShot1.isError && Boolean(agentShotPath));

  const typed = await c1.call("desktop_type", { text: "echo host ok", screenshot: true });
  const typedShotPath = saveImagePart(typed, "agent-type-screenshot.png");
  check("desktop_type with screenshot:true returns text and image", !typed.isError && typed.content.some((part) => part.type === "image") && Boolean(typedShotPath), { ms: typed.ms });
  await sleep(2600);
  const hiddenPath = shot("presence-after-2.5s.png");

  const hiddenRgb = readRgb(hiddenPath);
  const agentRgb = readRgb(agentShotPath);
  const hiddenDiff = pixelDiff(idleRgb, hiddenRgb, W, H);
  const agentDiff = pixelDiff(idleRgb, agentRgb, W, H);
  check(
    "presence visible on composited root shot without black artefacts",
    activeDiff.maskChanged > 1000 && activeDiff.maskBlackArtifacts < 50 && activeDiff.changed < W * H * 0.25,
    activeDiff,
  );
  check(
    "presence hidden 2.5 s later",
    hiddenDiff.maskChanged < 250 && hiddenDiff.maskChanged < activeDiff.maskChanged * 0.25,
    hiddenDiff,
  );
  check(
    "presence never appears in agent desktop_screenshot",
    agentDiff.maskChanged < Math.max(250, activeDiff.maskChanged * 0.25),
    agentDiff,
  );
  check("strict approval was asked at most once for launch + click + type in the app", approvals.length === 1, { approvals: approvals.length });

  // 3. Human move via xdotool (XTEST) -> human active; resume via API.
  sh("xdotool mousemove 300 300; sleep 0.1; xdotool mousemove 320 330");
  await waitFor(async () => {
    const h = await health();
    return h?.humanActive === true;
  }, 4000, "humanActive after xdotool mousemove");
  const humanHealth = await health();
  check("XTEST pointer motion sets humanActive", humanHealth.humanActive === true, { state: humanHealth.state, reason: humanHealth.humanReason });
  const blocked = await c1.call("desktop_click", { x: cx, y: cy });
  check(
    "agent click refused while human is active with clear message",
    blocked.isError && /human_active|human took over/i.test(blocked.text || "") && /hand back/i.test(blocked.text || ""),
    blocked.text,
  );
  const resumeHuman = await api("/api/control/resume", { method: "POST", body: { reason: "e2e hand back" } });
  await waitFor(async () => (await health())?.humanActive === false, 4000, "humanActive cleared after resume");
  const clickAfterHuman = await c1.call("desktop_click", { x: cx, y: cy });
  check("resume via API clears humanActive and agent click works", resumeHuman.status === 200 && !clickAfterHuman.isError, { status: resumeHuman.status, err: clickAfterHuman.isError && clickAfterHuman.j });

  // 4. Double Esc via xdotool -> panic; agent refused; resume clears.
  sh("xdotool key Escape; sleep 0.15; xdotool key Escape");
  await waitFor(async () => {
    const h = await health();
    return h?.panicActive === true;
  }, 4000, "panicActive after double Escape");
  const panicHealth = await health();
  check("double Escape via XTEST sets panic", panicHealth.panicActive === true && panicHealth.state === "panic", { panic: panicHealth.panicActive, reason: panicHealth.panicReason });
  const afterPanic = await c1.call("desktop_click", { x: cx, y: cy });
  check(
    "agent input refused after panic with clear message",
    afterPanic.isError && /panic_active|pressed Stop/i.test(afterPanic.text || ""),
    afterPanic.text,
  );
  const resumePanic = await api("/api/control/resume", { method: "POST", body: { reason: "e2e panic hand back" } });
  await waitFor(async () => {
    const h = await health();
    return h?.panicActive === false && h?.humanActive === false;
  }, 4000, "panic cleared after resume");
  const clickAfterPanic = await c1.call("desktop_click", { x: cx, y: cy });
  check("resume after panic clears state and agent click works", resumePanic.status === 200 && !clickAfterPanic.isError, { status: resumePanic.status, err: clickAfterPanic.isError && clickAfterPanic.j });
  check("app approval still cached after human/panic resume", approvals.length === 1, { approvals: approvals.length });

  // 5. Graceful MCP close reaps the launched process and systemd slice.
  const closed1 = await c1.close();
  await waitFor(async () => {
    const h = await health();
    return h?.sessions === 0 && h?.closingSessions === 0;
  }, 8000, "sessions 0 after graceful close");
  await waitFor(() => sh(`ps -eo args | grep -F '${tag1}' | grep -v grep`).trim() === "", 5000, "graceful process reap");
  await waitFor(() => !systemUnits().includes(slice1), 5000, "slice gone after graceful close");
  const healthGraceful = await health();
  const graceLeft = sh(`ps -eo args | grep -F '${tag1}' | grep -v grep`).trim();
  check(
    "graceful close reaps process, slice and session",
    closed1.code === 0 && !graceLeft && !systemUnits().includes(slice1) && healthGraceful.sessions === 0 && healthGraceful.closingSessions === 0,
    { exit: closed1, left: graceLeft, slicePresent: systemUnits().includes(slice1), sessions: healthGraceful.sessions, closing: healthGraceful.closingSessions },
  );

  // 6. kill -9 MCP process reaps the launched process and systemd slice.
  const c2 = new McpClient("Claude");
  await c2.init();
  const tag2 = `hostkill${Date.now() % 100000}`;
  const launch2 = await c2.call("desktop_launch", {
    app: "xfce4-terminal",
    args: ["--disable-server", "--title", tag2, "-x", "sh", "-c", `sleep 4002 # ${tag2}`],
  });
  if (launch2.isError || approvals.length < 2) {
    console.log(`DEBUG launch2 isError=${launch2.isError} j=${JSON.stringify(launch2.j).slice(0, 200)} stderr=${c2.stderr.slice(0, 300)}`);
  }
  await waitFor(() => approvals.length >= 2, 4000, "second session approval");
  await waitFor(() => sh(`ps -eo args | grep -F '${tag2}' | grep -v grep`).trim().length > 0, 4000, "second terminal process");
  const slice2 = launch2.j?.slice || "";
  await waitFor(() => systemUnits().includes(slice2), 4000, "second systemd slice");
  const healthBeforeKill = await health();
  check("second session runs before kill -9", !launch2.isError && healthBeforeKill.sessions >= 1, { sessions: healthBeforeKill.sessions, slice: slice2 });
  await c2.kill9();
  await waitFor(async () => {
    const h = await health();
    return h?.sessions === 0 && h?.closingSessions === 0;
  }, 15000, "sessions 0 after kill -9");
  await waitFor(() => sh(`ps -eo args | grep -F '${tag2}' | grep -v grep`).trim() === "", 6000, "kill -9 process reap");
  await waitFor(() => !systemUnits().includes(slice2), 6000, "slice gone after kill -9");
  const healthKilled = await health();
  const killLeft = sh(`ps -eo args | grep -F '${tag2}' | grep -v grep`).trim();
  check(
    "kill -9 MCP process reaps process, slice and session",
    !killLeft && !systemUnits().includes(slice2) && healthKilled.sessions === 0 && healthKilled.closingSessions === 0,
    { left: killLeft, slicePresent: systemUnits().includes(slice2), sessions: healthKilled.sessions, closing: healthKilled.closingSessions },
  );
  check("second session asked for its own app approval", approvals.length === 2, { approvals: approvals.length });

  // 7. SIGTERM to `host start --foreground` leaves no daemon/viewer/driver or sockets.
  const beforePids = ourPids();
  check("daemon, viewer and driver are running before SIGTERM", beforePids.length >= 3, { pids: beforePids });
  host.kill("SIGTERM");
  const hostOutcome = await Promise.race([host.exited, sleep(12000).then(() => ({ timeout: true }))]);
  const cleared = await waitFor(() => ourPids().length === 0, 6000, "daemon/viewer/driver exit after SIGTERM").catch(() => false);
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
  check("e2e host run completed without exception", false, err?.stack || err?.message || String(err));
} finally {
  if (approvalTimer) clearInterval(approvalTimer);
  for (const client of clients) {
    try {
      if (client.exitCode === undefined) {
        if (!client.proc.killed) client.proc.kill("SIGKILL");
      }
    } catch { /* gone */ }
  }
  if (host && !hostExited) {
    try { host.kill("SIGTERM"); } catch { /* gone */ }
    await Promise.race([host.exited, sleep(4000)]);
    if (!hostExited) { try { host.kill("SIGKILL"); } catch { /* gone */ } }
  }
  // Kill anything left that was started with this runtime dir.
  if (ourPids().length) {
    await killOurPids();
  }
  const passed = results.filter(Boolean).length;
  console.log(`${passed}/${results.length} passed`);
  if (passed !== results.length) process.exitCode = 1;
}
