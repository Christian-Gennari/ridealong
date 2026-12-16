// Drives the real bridge over stdio with a fake Playwright child, a fake viewer
// and a fake Unix-socket desktop driver.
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
const FAKE = new URL("./fake-playwright.mjs", import.meta.url).pathname;
const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nWQAAAAASUVORK5CYII=";

const bridges = [];
const closers = [];
after(async () => {
  for (const child of bridges) { try { child.kill(); } catch { /* gone */ } }
  for (const close of closers) { try { await close(); } catch { /* gone */ } }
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
const pidDead = (pid) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err?.code === "ESRCH";
  }
};

const startFakeViewer = async (events) => {
  const seen = [];
  const heldGate = [];
  let gateMode = "open";
  let gateToken = "lease-default";
  let nextSession = 0;
  let handovers = 0;
  const sessionIds = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", async () => {
      const fullPath = req.url.split("?")[0];
      const parsedBody = body ? JSON.parse(body) : null;
      const entry = { path: fullPath, query: req.url.split("?")[1], method: req.method, body: parsedBody };
      seen.push(entry);
      events.push(`viewer:${req.method}:${fullPath}`);
      const send = (obj) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (fullPath === "/api/session") {
        const id = `s${++nextSession}-${process.pid}`;
        sessionIds.push(id);
        return send({ id, label: parsedBody?.label || "Claude" });
      }
      if (fullPath === "/api/gate") {
        if (gateMode === "hold") {
          heldGate.push(() => send({ go: true, leaseToken: gateToken }));
          return;
        }
        return send({ go: true, leaseToken: gateToken });
      }
      if (fullPath === "/api/control/lease") return send({ leaseToken: gateToken });
      if (fullPath === "/api/activity") return send({});
      if (fullPath === "/api/session/beat") return send({});
      if (fullPath === "/api/handover") return send({ id: `h${++handovers}` });
      if (fullPath === "/api/handover/wait") return send({ done: true });
      if (fullPath === "/api/rules") return send({ hosts: [] });
      if (fullPath === "/json/list") return send([]);
      return send({});
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  closers.push(() => new Promise((resolve) => server.close(resolve)));
  return {
    url,
    seen,
    sessionIds,
    holdGate() { gateMode = "hold"; },
    releaseGate(token) {
      if (token) gateToken = token;
      gateMode = "open";
      for (const release of heldGate.splice(0)) release();
    },
  };
};

const startFakeDriver = async (dir, events) => {
  const socketPath = path.join(dir, "desktop.sock");
  const calls = [];
  const sockets = new Set();
  const handler = async (req, sock) => {
    const params = req.params || {};
    calls.push({ method: req.method, params });
    events.push(`driver:${req.method}`);
    if (req.method === "click" && params.x === 999) {
      return { __rpcError: { code: -32000, message: "human has control", data: { code: "control_locked" } } };
    }
    switch (req.method) {
      case "capabilities":
        return { backend: "x11", capture: true, input: true, windows: true, atspi: true, overlay: false };
      case "screenshot":
        return { data: PNG_1X1_BASE64, width: 640, height: 480, mimeType: "image/png" };
      case "click":
        return {
          ok: true,
          x: params.x,
          y: params.y,
          button: params.button,
          clickCount: params.clickCount,
          leaseToken: params.leaseToken,
        };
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
          .then(() => handler(req, sock))
          .then((result) => {
            if (result === undefined || sock.destroyed) return;
            if (result && result.__rpcError) {
              sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, error: result.__rpcError })}\n`);
            } else {
              sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
            }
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

const startBridge = async (t, { desktop = true } = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-desktop-bridge-"));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const sessionsDir = path.join(dir, "sessions");
  const ledgerDir = path.join(dir, "ledger");
  const filesDir = path.join(dir, "files");
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(ledgerDir, { recursive: true });
  fs.mkdirSync(filesDir, { recursive: true });
  const events = [];
  const viewer = await startFakeViewer(events);
  const driver = await startFakeDriver(dir, events);
  const env = {
    PATH: process.env.PATH,
    RIDEALONG_VIEWER: viewer.url,
    RIDEALONG_CDP: viewer.url,
    RIDEALONG_DESKTOP_SOCK: driver.socketPath,
    RIDEALONG_LEDGER_DIR: ledgerDir,
    RIDEALONG_SESSIONS_DIR: sessionsDir,
    RIDEALONG_FILES: filesDir,
    RIDEALONG_INIT_SOCK: path.join(dir, "init.sock"),
    RIDEALONG_IDLE_RELEASE_MIN: "0",
    ...(desktop ? {} : { RIDEALONG_DESKTOP: "0" }),
  };
  const child = spawn(process.execPath, [BRIDGE, "--agent", "Claude", "--", process.execPath, FAKE], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
    cwd: filesDir,
  });
  bridges.push(child);
  t.after(() => { try { child.kill(); } catch { /* already gone */ } });
  const browserCalls = [];
  createInterface({ input: child.stderr }).on("line", (line) => {
    try { browserCalls.push(JSON.parse(line)); } catch { /* not ours */ }
  });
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
  return { dir, child, env, viewer, driver, events, browserCalls, sessionsDir, ledgerDir, filesDir, request, call };
};

test("tools/list exposes browser_handover and desktop_* tools", async (t) => {
  const bridge = await startBridge(t);
  const listed = await bridge.request("tools/list", {});
  const names = listed.result.tools.map((tool) => tool.name);
  assert.ok(names.includes("browser_handover"), "browser_handover is listed");
  for (const name of [
    "desktop_capabilities", "desktop_snapshot", "desktop_screenshot", "desktop_click",
    "desktop_type", "desktop_launch", "desktop_handover",
  ]) {
    assert.ok(names.includes(name), `${name} is listed`);
  }
  assert.equal(bridge.viewer.seen.filter((entry) => entry.path === "/api/session").length, 0);
  const clickTool = listed.result.tools.find((tool) => tool.name === "desktop_click");
  assert.equal(clickTool.inputSchema.properties.screenshot.type, "boolean");
  assert.equal(clickTool.inputSchema.properties.settleMs.type, "integer");
  assert.match(clickTool.description, /screenshot:true/);
  const init = await bridge.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.match(init.result.instructions, /screenshot:true/);

  const disabled = await startBridge(t, { desktop: false });
  const hidden = await disabled.request("tools/list", {});
  const hiddenNames = hidden.result.tools.map((tool) => tool.name);
  assert.ok(hiddenNames.includes("browser_handover"));
  assert.ok(!hiddenNames.some((name) => name.startsWith("desktop_")), "desktop tools hidden when disabled");
});

test("desktop tools route without a Brave tab, respect control pause and pass the lease token", async (t) => {
  const bridge = await startBridge(t);

  const caps = await bridge.call("desktop_capabilities");
  assert.equal(caps.result.isError, undefined);
  const capsJson = JSON.parse(caps.result.content[0].text);
  assert.equal(capsJson.backend, "x11");
  assert.equal(capsJson.atspi, true);

  const shot = await bridge.call("desktop_screenshot", { windowId: "0x1" });
  assert.equal(shot.result.isError, undefined);
  assert.equal(shot.result.content[0].type, "image");
  assert.equal(shot.result.content[0].data, PNG_1X1_BASE64);
  assert.match(shot.result.content[1].text, /640x480 pixels/);
  assert.equal(bridge.driver.calls.find((call) => call.method === "screenshot").params.windowId, "0x1");

  // Desktop calls never open or switch a Brave tab.
  assert.equal(bridge.browserCalls.length, 0, "no browser tool calls were made");
  assert.equal(bridge.viewer.seen.filter((entry) => entry.path.startsWith("/json")).length, 0);
  assert.equal(bridge.viewer.seen.filter((entry) => entry.path === "/api/session/target").length, 0);

  // A held /api/gate pauses mutating desktop input until the human hands back.
  bridge.viewer.holdGate();
  let settled = false;
  const clickPromise = bridge.call("desktop_click", { x: 40, y: 50 }).then((answer) => {
    settled = true;
    return answer;
  });
  await waitFor(() => bridge.viewer.seen.some((entry) => entry.path === "/api/gate"), 3000, "gate request");
  await sleep(150);
  assert.equal(settled, false, "click waits while the human has control");
  assert.equal(bridge.driver.calls.filter((call) => call.method === "click").length, 0);

  bridge.viewer.releaseGate("lease-test-123");
  const click = await clickPromise;
  assert.equal(click.result.isError, undefined);
  const clickJson = JSON.parse(click.result.content[0].text);
  assert.equal(clickJson.leaseToken, "lease-test-123");
  const clickCall = bridge.driver.calls.find((call) => call.method === "click");
  assert.equal(clickCall.params.x, 40);
  assert.equal(clickCall.params.y, 50);
  assert.equal(clickCall.params.sessionId, bridge.viewer.sessionIds[0]);
  assert.equal(clickCall.params.leaseToken, "lease-test-123");
  assert.ok(bridge.viewer.seen.some((entry) => entry.path === "/api/activity"), "activity was reported");

  const locked = await bridge.call("desktop_click", { x: 999, y: 50 });
  assert.equal(locked.result.isError, true);
  assert.match(locked.result.content[0].text, /control_locked/);
});

test("desktop mutating tool with screenshot:true returns action and image in the same reply", async (t) => {
  const bridge = await startBridge(t);
  const res = await bridge.call("desktop_click", { x: 40, y: 50, screenshot: true, settleMs: 50 });
  assert.equal(res.result.isError, undefined, JSON.stringify(res));
  assert.equal(res.result.content[0].type, "text");
  assert.equal(JSON.parse(res.result.content[0].text).x, 40);
  const image = res.result.content.find((part) => part.type === "image");
  assert.ok(image, JSON.stringify(res.result.content));
  assert.equal(image.data, PNG_1X1_BASE64);
  assert.equal(image.mimeType, "image/png");
  const screenshotCall = bridge.driver.calls.find((call) => call.method === "screenshot");
  assert.ok(screenshotCall);
  assert.equal(screenshotCall.params.sessionId, bridge.viewer.sessionIds[0]);
  const waitCall = bridge.driver.calls.find((call) => call.method === "wait_for_change");
  assert.ok(waitCall);
  assert.equal(waitCall.params.sessionId, bridge.viewer.sessionIds[0]);
  assert.equal(waitCall.params.timeoutMs, 50);
});

test("desktop_launch cleans up subprocess, input, windows and scratch dir before session end", async (t) => {
  const bridge = await startBridge(t);
  const script = path.join(bridge.dir, "sleepy.mjs");
  fs.writeFileSync(script, "setInterval(() => {}, 1000);\n");

  const launched = await bridge.call("desktop_launch", { app: process.execPath, args: [script] });
  assert.equal(launched.result.isError, undefined, JSON.stringify(launched));
  const info = JSON.parse(launched.result.content[0].text);
  assert.ok(Number.isInteger(info.pid) && info.pid > 0);
  assert.ok(Number.isInteger(info.pgid) && info.pgid > 0);
  assert.doesNotThrow(() => process.kill(info.pid, 0), "launched app is running");
  const sessionId = bridge.viewer.sessionIds[0];
  assert.ok(sessionId);
  const scratchDir = path.join(bridge.sessionsDir, sessionId);
  assert.equal(info.home, path.join(scratchDir, "home"));
  assert.ok(fs.existsSync(scratchDir), "session scratch dir exists");

  bridge.child.stdin.end();
  await waitFor(() => (
    bridge.driver.calls.some((call) => call.method === "release_input") &&
    bridge.driver.calls.some((call) => call.method === "session_cleanup") &&
    bridge.viewer.seen.some((entry) => entry.path === "/api/session/end")
  ), 5000, "desktop cleanup and session end");
  await waitFor(() => pidDead(info.pid), 3000, "launched app to exit");
  await waitFor(() => !fs.existsSync(scratchDir), 2000, "scratch dir to be removed");
  const exitCode = await new Promise((resolve) => {
    if (bridge.child.exitCode !== null) resolve(bridge.child.exitCode);
    else bridge.child.once("exit", (code) => resolve(code));
  });
  assert.equal(exitCode, 0);

  const releaseAt = bridge.events.indexOf("driver:release_input");
  const cleanupAt = bridge.events.indexOf("driver:session_cleanup");
  const endAt = bridge.events.indexOf("viewer:POST:/api/session/end");
  assert.ok(releaseAt >= 0 && cleanupAt >= 0 && endAt >= 0, JSON.stringify(bridge.events));
  assert.ok(releaseAt < endAt, "release_input happens before session end");
  assert.ok(cleanupAt < endAt, "session_cleanup happens before session end");
  assert.equal(bridge.driver.calls.find((call) => call.method === "session_cleanup").params.sessionId, sessionId);
});
