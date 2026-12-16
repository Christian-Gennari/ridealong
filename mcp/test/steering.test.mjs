// Phase 4 MCP tests: batched desktop_actions policy checks, wait_for_change,
// and mid-task human steering delivery/draining/panic discard.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { after, test } from "node:test";

const BRIDGE = new URL("../ridealong-mcp.mjs", import.meta.url).pathname;
const VIEWER = new URL("../../viewer/server.mjs", import.meta.url).pathname;
const FAKE = new URL("./fake-playwright.mjs", import.meta.url).pathname;
const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nWQAAAAASUVORK5CYII=";

const bridges = [];
const closers = [];
after(async () => {
  for (const child of bridges) { try { child.kill(); } catch { /* gone */ } }
  for (const close of [...closers].reverse()) { try { await close(); } catch { /* gone */ } }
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

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const port = probe.address().port;
    probe.close(() => resolve(port));
  });
});

const startFakeDriver = async (dir) => {
  const socketPath = path.join(dir, "desktop.sock");
  const calls = [];
  const sockets = new Set();
  const handler = async (req) => {
    const params = req.params || {};
    calls.push({ method: req.method, params });
    switch (req.method) {
      case "capabilities":
        return { backend: "x11", capture: true, input: true, windows: true, atspi: true, overlay: true };
      case "screenshot":
        return { data: PNG_1X1_BASE64, width: 640, height: 480, mimeType: "image/png" };
      case "actions_batch":
        return {
          ok: true,
          completed: Array.isArray(params.actions) ? params.actions.length : 0,
          actions: params.actions,
          leaseToken: params.leaseToken,
        };
      case "wait_for_change":
        return {
          changed: true,
          seq: (Number(params.sinceSeq) || 0) + 1,
          changedPixels: params.minChangedPixels ?? 100,
          timeoutMs: params.timeoutMs,
          pollMs: params.pollMs,
        };
      case "overlay_clear":
        return { ok: true, cleared: true };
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

const startRealViewer = async () => {
  const port = await freePort();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-steer-viewer-"));
  const child = spawn(process.execPath, [VIEWER], {
    env: {
      PATH: process.env.PATH,
      VIEWER_PORT: String(port),
      VNC_PORT: "1",
      CDP_PORT: "1",
      RIDEALONG_STATE_DIR: stateDir,
      RIDEALONG_LEDGER_DIR: path.join(stateDir, "ledger"),
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  closers.push(async () => {
    try { child.kill(); } catch { /* gone */ }
    try { fs.rmSync(stateDir, { recursive: true, force: true }); } catch { /* gone */ }
  });
  await new Promise((resolve) => child.stdout.once("data", resolve));
  const base = `http://127.0.0.1:${port}`;
  const call = async (pathname, body) => {
    const res = await fetch(`${base}${pathname}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(3000),
    });
    return res.json();
  };
  const view = async () => {
    const controller = new AbortController();
    const res = await fetch(`${base}/api/events`, { signal: controller.signal });
    const reader = res.body.getReader();
    let text = "";
    while (!text.includes("\n\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    controller.abort();
    const data = text.split("\n").find((line) => line.startsWith("data: "));
    return JSON.parse(data.slice(6));
  };
  return { base, child, call, view };
};

const startBridge = async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-steer-bridge-"));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const sessionsDir = path.join(dir, "sessions");
  const ledgerDir = path.join(dir, "ledger");
  const filesDir = path.join(dir, "files");
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(ledgerDir, { recursive: true });
  fs.mkdirSync(filesDir, { recursive: true });
  const viewer = await startRealViewer();
  const driver = await startFakeDriver(dir);
  const env = {
    PATH: process.env.PATH,
    RIDEALONG_VIEWER: viewer.base,
    RIDEALONG_CDP: viewer.base,
    RIDEALONG_DESKTOP_SOCK: driver.socketPath,
    RIDEALONG_LEDGER_DIR: ledgerDir,
    RIDEALONG_SESSIONS_DIR: sessionsDir,
    RIDEALONG_FILES: filesDir,
    RIDEALONG_INIT_SOCK: path.join(dir, "init.sock"),
    RIDEALONG_IDLE_RELEASE_MIN: "0",
  };
  const child = spawn(process.execPath, [BRIDGE, "--agent", "Claude", "--", process.execPath, FAKE], {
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
  return { dir, child, viewer, driver, request, call };
};

const parseResponse = (answer) => JSON.parse(answer.result.content[0].text);

test("desktop_actions runs a safe batch with lease and refuses a blocked consequential batch with zero RPCs", async (t) => {
  const bridge = await startBridge(t);

  const safe = await bridge.call("desktop_actions", {
    actions: [
      { type: "click", x: 10, y: 20 },
      { type: "move", x: 30, y: 40 },
      { type: "key", key: "Enter" },
    ],
  });
  assert.equal(safe.result.isError, undefined, JSON.stringify(safe));
  const safeJson = parseResponse(safe);
  assert.equal(safeJson.completed, 3);
  const batchCalls = () => bridge.driver.calls.filter((entry) => entry.method === "actions_batch");
  assert.equal(batchCalls().length, 1);
  const batch = batchCalls()[0];
  assert.equal(batch.params.sessionId, (await bridge.viewer.view()).sessions[0].id);
  assert.ok(typeof batch.params.leaseToken === "string" && batch.params.leaseToken.length > 0);
  assert.equal(batch.params.actions[2].key, "enter");

  const beforeBlocked = batchCalls().length;
  await bridge.viewer.call("/api/strictness", { strictness: "standard" });
  const blockedPromise = bridge.call("desktop_actions", {
    actions: [
      { type: "click", x: 1, y: 2 },
      { type: "type", text: "rm -rf /" },
    ],
  });
  const turn = await waitFor(async () => {
    const queue = await bridge.viewer.call("/api/needs-you");
    return queue.needsYou?.[0] ?? null;
  }, 3000, "batch policy approval turn");
  assert.equal(turn.tool, "desktop_actions");
  assert.equal(turn.actionClass, "destructive_command");
  await sleep(80);
  assert.equal(batchCalls().length, beforeBlocked, "no actions_batch RPC while approval is pending");
  await bridge.viewer.call("/api/turn/answer", { id: turn.id, decision: "block" });
  const blocked = await blockedPromise;
  assert.equal(blocked.result.isError, true);
  assert.match(blocked.result.content[0].text, /policy_blocked/i);
  assert.equal(batchCalls().length, beforeBlocked, "blocked batch sends zero actions_batch RPCs");

  // The same caller can still run a safe batch afterward.
  const safeAgain = await bridge.call("desktop_actions", { actions: [{ type: "wait", ms: 1 }] });
  assert.equal(safeAgain.result.isError, undefined, JSON.stringify(safeAgain));
  assert.equal(batchCalls().length, beforeBlocked + 1);
});

test("desktop_wait_for_change calls wait_for_change on the driver", async (t) => {
  const bridge = await startBridge(t);
  const response = await bridge.call("desktop_wait_for_change", {
    sinceSeq: 3,
    timeoutMs: 250,
    pollMs: 50,
    minChangedPixels: 10,
  });
  assert.equal(response.result.isError, undefined, JSON.stringify(response));
  const json = parseResponse(response);
  assert.equal(json.changed, true);
  assert.equal(json.seq, 4);
  assert.equal(json.changedPixels, 10);
  const call = bridge.driver.calls.find((entry) => entry.method === "wait_for_change");
  assert.ok(call);
  assert.equal(call.params.timeoutMs, 250);
  assert.equal(call.params.pollMs, 50);
  assert.equal(call.params.sinceSeq, 3);
  assert.equal(call.params.minChangedPixels, 10);
  assert.match(call.params.sessionId, /^[0-9a-f-]{36}$/i);
});

test("mid-task steering drains via ridealong_steer, rides the next desktop result and clears on panic", async (t) => {
  const bridge = await startBridge(t);
  const first = await bridge.call("desktop_capabilities");
  assert.equal(first.result.isError, undefined, JSON.stringify(first));
  const sessionId = (await bridge.viewer.view()).sessions[0].id;

  const queued = await bridge.viewer.call("/api/steer", { sessionId, text: "Click Settings instead" });
  assert.equal(queued.ok, true);
  assert.equal((await bridge.viewer.view()).pendingSteeringCount, 1);
  const steered = await bridge.call("ridealong_steer");
  assert.equal(steered.result.isError, undefined, JSON.stringify(steered));
  const steeredJson = parseResponse(steered);
  assert.equal(steeredJson.count, 1);
  assert.equal(steeredJson.messages[0].text, "Click Settings instead");
  assert.equal((await bridge.viewer.view()).pendingSteeringCount, 0, "ridealong_steer drained the queue");

  await bridge.viewer.call("/api/steer", { sessionId, text: "Then open Privacy" });
  const next = await bridge.call("desktop_capabilities");
  assert.equal(next.result.isError, undefined, JSON.stringify(next));
  assert.equal(next.result.content.length, 2);
  const steeringPart = next.result.content.find((part) => part.type === "text" && /\[Human steering\]/.test(part.text));
  assert.ok(steeringPart, JSON.stringify(next.result.content));
  assert.equal(steeringPart.text, "\n[Human steering]\n- Then open Privacy");
  assert.equal((await bridge.viewer.view()).pendingSteeringCount, 0);

  await bridge.viewer.call("/api/steer", { sessionId, text: "Discard me on panic" });
  assert.equal((await bridge.viewer.view()).pendingSteeringCount, 1);
  const panicked = await bridge.viewer.call("/api/panic", { reason: "Stop button" });
  assert.equal(panicked.ok, true);
  const afterPanic = await bridge.viewer.call(`/api/steer?sessionId=${encodeURIComponent(sessionId)}`);
  assert.equal(afterPanic.count, 0);
  assert.equal((await bridge.viewer.view()).pendingSteeringCount, 0);
  const afterTool = await bridge.call("desktop_capabilities");
  assert.equal(afterTool.result.content.length, 1, "panic-discarded steering is not delivered");
});
