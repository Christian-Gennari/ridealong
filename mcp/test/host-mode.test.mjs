// Host-mode MCP: no Brave/Playwright child, host daemon HTTP with Bearer auth,
// desktop_* against the default host desktop socket, and human/panic pause errors.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { after, test } from "node:test";

const BRIDGE = new URL("../ridealong-mcp.mjs", import.meta.url).pathname;
const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nWQAAAAASUVORK5CYII=";

const bridges = [];
const closers = [];
after(async () => {
  for (const child of bridges) { try { child.kill(); } catch { /* gone */ } }
  for (const close of closers.reverse()) { try { await close(); } catch { /* gone */ } }
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (predicate, timeoutMs, label) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${label}`);
};

const startFakeHost = async () => {
  const seen = [];
  let gateMode = "open";
  let nextSession = 0;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const fullPath = req.url.split("?")[0];
      const parsed = body ? JSON.parse(body) : null;
      seen.push({
        path: fullPath,
        method: req.method,
        headers: req.headers,
        body: parsed,
      });
      const send = (code, obj) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (fullPath === "/api/session") {
        const id = `s${++nextSession}-${process.pid}`;
        return send(200, { id, label: parsed?.label || "Claude" });
      }
      if (fullPath === "/api/gate") {
        if (gateMode === "human") {
          return send(200, { go: false, locked: true, humanActive: true, humanReason: "physical mouse", leaseToken: "host-lease" });
        }
        if (gateMode === "panic") {
          return send(200, { go: false, locked: true, panicActive: true, panicReason: "Stop button", leaseToken: "host-lease" });
        }
        return send(200, { go: true, leaseToken: "host-lease-1" });
      }
      if (fullPath === "/api/control/lease") return send(200, { leaseToken: "host-lease-1" });
      if (fullPath === "/api/activity") return send(200, {});
      if (fullPath === "/api/session/beat") return send(200, {});
      if (fullPath === "/api/session/end") return send(200, { ok: true, verified: true });
      if (fullPath === "/api/handover") return send(200, { id: "h1" });
      if (fullPath === "/api/handover/wait") return send(200, { done: true });
      if (fullPath === "/api/rules") return send(200, { hosts: [] });
      return send(200, {});
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise((resolve) => server.close(resolve)));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    seen,
    setGateMode(mode) { gateMode = mode; },
  };
};

const startFakeDriver = async (socketPath) => {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });
  const calls = [];
  const sockets = new Set();
  const handler = async (req) => {
    const params = req.params || {};
    calls.push({ method: req.method, params });
    switch (req.method) {
      case "capabilities":
        return { backend: "x11", capture: true, input: true, windows: true, atspi: true, overlay: false };
      case "screenshot":
        return { data: PNG_1X1_BASE64, width: 640, height: 480, mimeType: "image/png" };
      case "release_input":
        return { ok: true, released: true };
      case "session_cleanup":
        return { ok: true, closedWindows: params.windowIds || [] };
      default:
        return { ok: true };
    }
  };
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.on("error", () => {});
    let buffer = "";
    sock.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let index;
      while ((index = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        let req;
        try { req = JSON.parse(line); } catch { continue; }
        Promise.resolve()
          .then(() => handler(req))
          .then((result) => {
            if (sock.destroyed) return;
            sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
          })
          .catch((err) => {
            if (sock.destroyed) return;
            sock.write(`${JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              error: { code: -32000, message: err?.message || String(err), data: { code: err?.code } },
            })}\n`);
          });
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  closers.push(async () => {
    for (const sock of sockets) { try { sock.destroy(); } catch { /* ignore */ } }
    await new Promise((resolve) => server.close(resolve));
  });
  return { socketPath, calls };
};

const startHostBridge = async (t, envOverrides = {}) => {
  const tmpBase = os.tmpdir().length > 40 && fs.existsSync("/tmp") ? "/tmp" : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(tmpBase, "ra-hm-"));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const runtimeDir = path.join(dir, "r");
  const sessionsDir = path.join(dir, "sessions");
  const ledgerDir = path.join(dir, "ledger");
  const filesDir = path.join(dir, "files");
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(ledgerDir, { recursive: true });
  fs.mkdirSync(filesDir, { recursive: true });
  const host = await startFakeHost();
  // No RIDEALONG_DESKTOP_SOCK: host mode defaults to hostPaths().desktopSock.
  const driver = await startFakeDriver(path.join(runtimeDir, "desktop.sock"));
  const env = {
    PATH: process.env.PATH,
    RIDEALONG_HOST_URL: host.url,
    RIDEALONG_HOST_TOKEN: "host-secret",
    RIDEALONG_RUNTIME_DIR: runtimeDir,
    RIDEALONG_LEDGER_DIR: ledgerDir,
    RIDEALONG_SESSIONS_DIR: sessionsDir,
    RIDEALONG_FILES: filesDir,
    RIDEALONG_INIT_SOCK: path.join(dir, "init.sock"),
    RIDEALONG_IDLE_RELEASE_MIN: "0",
    ...envOverrides,
  };
  const child = spawn(process.execPath, [BRIDGE, "--mode", "host"], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
    cwd: filesDir,
  });
  bridges.push(child);
  t.after(() => { try { child.kill(); } catch { /* already gone */ } });
  const waiting = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const msg = JSON.parse(line);
    waiting.get(msg.id)?.(msg);
  });
  let id = 0;
  const request = (method, params) => new Promise((resolve) => {
    waiting.set(++id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const call = (name, args = {}) => request("tools/call", { name, arguments: args });
  return { dir, child, host, driver, request, call };
};

test("host mode lists desktop tools without CDP, routes to host daemon with Bearer auth, and pauses", async (t) => {
  const bridge = await startHostBridge(t);

  const listed = await bridge.request("tools/list", {});
  const names = listed.result.tools.map((tool) => tool.name);
  assert.ok(names.includes("browser_handover"), "browser_handover alias is listed");
  for (const name of ["desktop_capabilities", "desktop_snapshot", "desktop_screenshot", "desktop_click", "desktop_type", "desktop_launch"]) {
    assert.ok(names.includes(name), `${name} is listed in host mode`);
  }
  assert.ok(!names.some((name) => name.startsWith("browser_") && name !== "browser_handover"), "browser tools are hidden without CHROME_CDP");

  const caps = await bridge.call("desktop_capabilities");
  assert.equal(caps.result.isError, undefined, JSON.stringify(caps));
  const capsJson = JSON.parse(caps.result.content[0].text);
  assert.equal(capsJson.backend, "x11");
  assert.equal(capsJson.atspi, true);

  const shot = await bridge.call("desktop_screenshot", { windowId: "0x1" });
  assert.equal(shot.result.isError, undefined, JSON.stringify(shot));
  assert.equal(shot.result.content[0].type, "image");
  assert.equal(shot.result.content[0].data, PNG_1X1_BASE64);
  assert.equal(bridge.driver.calls.find((call) => call.method === "screenshot").params.windowId, "0x1");
  assert.ok(bridge.host.seen.some((entry) => entry.path === "/api/session"));
  assert.equal(bridge.host.seen.find((entry) => entry.path === "/api/session").headers.authorization, "Bearer host-secret");

  bridge.host.setGateMode("human");
  const paused = await bridge.call("desktop_click", { x: 40, y: 50 });
  assert.equal(paused.result.isError, true);
  assert.match(paused.result.content[0].text, /human_active|human took over/i);
  assert.match(paused.result.content[0].text, /hand back/i);
  assert.equal(bridge.driver.calls.filter((call) => call.method === "click").length, 0);
  const gateEntry = bridge.host.seen.find((entry) => entry.path === "/api/gate");
  assert.equal(gateEntry.headers.authorization, "Bearer host-secret");

  bridge.host.setGateMode("panic");
  const panicPaused = await bridge.call("desktop_move", { x: 5, y: 6 });
  assert.equal(panicPaused.result.isError, true);
  assert.match(panicPaused.result.content[0].text, /panic_active|pressed Stop/i);
  assert.match(panicPaused.result.content[0].text, /hand back/i);

  const browser = await bridge.call("browser_snapshot");
  assert.equal(browser.result.isError, true);
  assert.match(browser.result.content[0].text, /host mode|desktop_\*|CHROME_CDP/i);

  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("host bridge did not exit")), 5000);
    bridge.child.once("exit", (exitCode) => { clearTimeout(timer); resolve(exitCode); });
    bridge.child.stdin.end();
  });
  assert.equal(code, 0);
  await waitFor(() => (
    bridge.driver.calls.some((call) => call.method === "release_input")
    && bridge.driver.calls.some((call) => call.method === "session_cleanup")
    && bridge.host.seen.some((entry) => entry.path === "/api/session/end")
  ), 3000, "host session cleanup");
  const end = bridge.host.seen.find((entry) => entry.path === "/api/session/end");
  assert.equal(end.headers.authorization, "Bearer host-secret");
  assert.equal(end.body.id, `s1-${process.pid}`);
});

test("host mode desktop_launch uses degraded PGID containment when host.json sets unsafeNoSystemd", async (t) => {
  const tmpBase = os.tmpdir().length > 40 && fs.existsSync("/tmp") ? "/tmp" : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(tmpBase, "ra-hm-degraded-"));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const fakeBin = path.join(dir, "bin");
  fs.mkdirSync(fakeBin, { recursive: true });
  for (const name of ["systemctl", "systemd-run"]) {
    const script = path.join(fakeBin, name);
    fs.writeFileSync(script, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    fs.chmodSync(script, 0o755);
  }
  const configHome = path.join(dir, "config");
  fs.mkdirSync(path.join(configHome, "ridealong"), { recursive: true });
  fs.writeFileSync(path.join(configHome, "ridealong", "host.json"), JSON.stringify({
    unsafeNoSystemd: true,
    strictness: "strict",
  }));
  const bridge = await startHostBridge(t, {
    XDG_CONFIG_HOME: configHome,
    RIDEALONG_STRICTNESS: "off",
    PATH: `${fakeBin}:${process.env.PATH}`,
  });
  const launched = await bridge.call("desktop_launch", {
    app: "/bin/sleep",
    args: ["30"],
  });
  assert.equal(launched.result.isError, undefined, JSON.stringify(launched));
  const launchedJson = JSON.parse(launched.result.content[0].text);
  assert.equal(launchedJson.containment, "pgid");
  assert.equal(launchedJson.slice, null);
  assert.ok(Number.isInteger(launchedJson.pid) && launchedJson.pid > 0);
  const pid = launchedJson.pid;
  bridge.child.stdin.end();
  await waitFor(() => {
    try { process.kill(pid, 0); return false; } catch { return true; }
  }, 5000, "degraded launched process reaped on session end");
});
