// Phase 3 MCP integration tests: tutoring guard, policy approval turns and
// approval cache/session cleanup through the real bridge over stdio.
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

const startFakeViewer = async (events) => {
  const seen = [];
  let gateStrictness = "standard";
  let nextSession = 0;
  let nextTurn = 0;
  let nextHandover = 0;
  const turns = new Map();
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const fullPath = req.url.split("?")[0];
      const query = req.url.split("?")[1] || "";
      const parsedBody = body ? JSON.parse(body) : null;
      seen.push({ path: fullPath, query, method: req.method, body: parsedBody });
      events.push(`viewer:${req.method}:${fullPath}`);
      const send = (obj, status = 200) => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (fullPath === "/api/session") {
        return send({ id: `s${++nextSession}-${process.pid}`, label: parsedBody?.label || "Claude" });
      }
      if (fullPath === "/api/gate") {
        return send({ go: true, leaseToken: "lease-1", strictness: gateStrictness });
      }
      if (fullPath === "/api/control/lease") return send({ leaseToken: "lease-1" });
      if (fullPath === "/api/activity") return send({ front: true });
      if (fullPath === "/api/session/beat") return send({});
      if (fullPath === "/api/session/target") return send({});
      if (fullPath === "/api/session/tutoring") return send({ ok: true });
      if (fullPath === "/api/session/end") return send({ ok: true, verified: true });
      if (fullPath === "/api/handover") return send({ id: `h${++nextHandover}`, front: true, left: 60000 });
      if (fullPath === "/api/handover/wait") return send({ done: true });
      if (fullPath === "/api/handover/cancel") return send({});
      if (fullPath === "/api/rules") return send({ hosts: [] });
      if (fullPath === "/api/panic") return send({ ok: true });
      if (fullPath === "/api/strictness") return send({ strictness: gateStrictness });
      if (fullPath === "/api/turn") {
        const id = `turn-${++nextTurn}`;
        const turn = { id, body: parsedBody, answer: null, waiters: [] };
        turns.set(id, turn);
        return send({ id, front: true, left: 60000 });
      }
      if (fullPath === "/api/turn/wait") {
        const id = new URLSearchParams(query).get("id");
        const turn = turns.get(id);
        if (!turn) return send({ done: false, lost: true });
        const reply = () => {
          const blocked = ["block", "decline", "stop", "deny"].includes(turn.answer);
          send({
            done: turn.answer !== null,
            decision: turn.answer,
            blocked,
            allowed: turn.answer !== null && !blocked,
            lost: false,
          });
        };
        if (turn.answer !== null) return reply();
        turn.waiters.push(reply);
        return;
      }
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
    turns,
    setStrictness(value) { gateStrictness = value; },
    answerTurn(id, decision) {
      const turn = turns.get(id);
      assert.ok(turn, `unknown turn ${id}`);
      turn.answer = decision;
      for (const wake of turn.waiters.splice(0)) wake();
    },
    turnPosts() {
      return seen.filter((entry) => entry.path === "/api/turn" && entry.method === "POST");
    },
  };
};

const startFakeDriver = async (dir, events) => {
  const socketPath = path.join(dir, "desktop.sock");
  const calls = [];
  const sockets = new Set();
  const handler = async (req) => {
    const params = req.params || {};
    calls.push({ method: req.method, params });
    events.push(`driver:${req.method}`);
    switch (req.method) {
      case "capabilities":
        return { backend: "x11", capture: true, input: true, windows: true, atspi: true, overlay: true };
      case "screenshot":
        return { data: PNG_1X1_BASE64, width: 640, height: 480, mimeType: "image/png" };
      case "snapshot":
        return { generation: 1, ttlMs: 5000, focusedWindowId: "0x1", windows: [], elements: [] };
      case "overlay_annotate":
        return { ok: true, annotations: params.annotations };
      case "overlay_clear":
        return { ok: true, cleared: true };
      case "overlay_status":
        return { ok: true, tutoring: params.tutoring };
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

const startBridge = async (t, extraEnv = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-policy-bridge-"));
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
    ...extraEnv,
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
  return { dir, child, viewer, driver, events, request, call };
};

const parseText = (answer) => JSON.parse(answer.result.content[0].text);
const INPUT_METHODS = ["click", "move", "drag", "scroll", "type_text", "key", "focus_window", "close_window", "clipboard_set"];
const inputCalls = (driver) => driver.calls.filter((call) => INPUT_METHODS.includes(call.method));

test("desktop_explain enters tutoring mode: click is refused with zero input RPCs while annotate works", async (t) => {
  const bridge = await startBridge(t);
  const entered = await bridge.call("desktop_explain", {
    enabled: true,
    caption: "Watch the menu",
    steps: ["Open File", "Choose Save"],
  });
  assert.equal(entered.result.isError, undefined, JSON.stringify(entered));
  const enteredJson = parseText(entered);
  assert.equal(enteredJson.tutoring, true);
  assert.equal(enteredJson.caption, "Watch the menu");
  await waitFor(
    () => bridge.viewer.seen.some((entry) => entry.path === "/api/session/tutoring" && entry.body?.tutoring === true),
    3000,
    "viewer tutoring notification",
  );

  const beforeInputs = inputCalls(bridge.driver).length;
  const blocked = await bridge.call("desktop_click", { x: 20, y: 30 });
  assert.equal(blocked.result.isError, true);
  assert.match(blocked.result.content[0].text, /tutoring/i);
  assert.equal(inputCalls(bridge.driver).length, beforeInputs, "no input RPCs while tutoring");
  assert.equal(bridge.driver.calls.filter((entry) => entry.method === "click").length, 0);

  const annotated = await bridge.call("desktop_annotate", {
    annotations: [{ kind: "circle", x: 15, y: 25, radius: 12, label: "Here" }],
    replace: true,
  });
  assert.equal(annotated.result.isError, undefined, JSON.stringify(annotated));
  const annotatedJson = parseText(annotated);
  assert.equal(annotatedJson.annotations[0].kind, "circle");
  assert.equal(annotatedJson.annotations[0].color, "#38bdf8");
  const annotateCall = bridge.driver.calls
    .filter((entry) => entry.method === "overlay_annotate")
    .find((entry) => entry.params.annotations?.[0]?.kind === "circle");
  assert.ok(annotateCall);
  assert.equal(annotateCall.params.annotations[0].label, "Here");
  assert.equal(annotateCall.params.replace, true);

  const exited = await bridge.call("desktop_explain", { enabled: false });
  assert.equal(exited.result.isError, undefined, JSON.stringify(exited));
  assert.equal(parseText(exited).tutoring, false);
  await waitFor(
    () => bridge.viewer.seen.some((entry) => entry.path === "/api/session/tutoring" && entry.body?.tutoring === false),
    3000,
    "viewer tutoring off notification",
  );

  const click = await bridge.call("desktop_click", { x: 20, y: 30 });
  assert.equal(click.result.isError, undefined, JSON.stringify(click));
  assert.equal(bridge.driver.calls.filter((entry) => entry.method === "click").length, 1);
});

test("consequential action pauses for viewer approval; block sends zero input and allow_session caches", async (t) => {
  const bridge = await startBridge(t);
  const args = { text: "rm -rf /", app: "Terminal" };

  const blockedPromise = bridge.call("desktop_type", args);
  const firstTurn = await waitFor(() => bridge.viewer.turnPosts()[0], 3000, "first approval turn");
  assert.equal(firstTurn.body.kind, "approve");
  assert.equal(firstTurn.body.tool, "desktop_type");
  assert.equal(firstTurn.body.app, "Terminal");
  assert.equal(firstTurn.body.actionClass, "destructive_command");
  assert.ok(firstTurn.body.classes.includes("destructive_command"));
  assert.equal(typeof firstTurn.body.signature, "string");
  assert.ok(firstTurn.body.signature.length > 0);
  assert.match(firstTurn.body.reason, /destructive_command|pauses/i);
  await sleep(100);
  assert.equal(bridge.driver.calls.filter((entry) => entry.method === "type_text").length, 0, "no type before approval");
  const turnId = firstTurn.body && bridge.viewer.seen.filter((entry) => entry.path === "/api/turn").length
    ? [...bridge.viewer.turns.keys()][0]
    : null;
  bridge.viewer.answerTurn(turnId, "block");
  const blocked = await blockedPromise;
  assert.equal(blocked.result.isError, true);
  assert.match(blocked.result.content[0].text, /policy_blocked/i);
  assert.equal(bridge.driver.calls.filter((entry) => entry.method === "type_text").length, 0, "blocked action never runs");

  const allowedPromise = bridge.call("desktop_type", args);
  await waitFor(() => bridge.viewer.turnPosts().length === 2, 3000, "second approval turn");
  assert.equal(bridge.driver.calls.filter((entry) => entry.method === "type_text").length, 0);
  const secondId = [...bridge.viewer.turns.keys()][1];
  bridge.viewer.answerTurn(secondId, "allow_session");
  const allowed = await allowedPromise;
  assert.equal(allowed.result.isError, undefined, JSON.stringify(allowed));
  assert.equal(bridge.driver.calls.filter((entry) => entry.method === "type_text").length, 1);

  // The same signature is now cached for this session: no third question.
  const cached = await bridge.call("desktop_type", args);
  assert.equal(cached.result.isError, undefined, JSON.stringify(cached));
  assert.equal(bridge.driver.calls.filter((entry) => entry.method === "type_text").length, 2);
  assert.equal(bridge.viewer.turnPosts().length, 2, "cached approval does not post another turn");

  // Strictness synced from the viewer gate pauses broad app launches.
  bridge.viewer.setStrictness("strict");
  const launchPromise = bridge.call("desktop_launch", { app: process.execPath, args: ["-e", "process.exit(0)"] });
  await waitFor(() => bridge.viewer.turnPosts().length === 3, 3000, "strict launch approval turn");
  const launchTurn = bridge.viewer.turnPosts()[2];
  assert.equal(launchTurn.body.tool, "desktop_launch");
  assert.match(launchTurn.body.reason, /broad app launches|pauses/i);
  bridge.viewer.answerTurn([...bridge.viewer.turns.keys()][2], "block");
  const launchBlocked = await launchPromise;
  assert.equal(launchBlocked.result.isError, true);
  assert.match(launchBlocked.result.content[0].text, /policy_blocked/i);
});

test("desktop_stop releases input, clears overlay and triggers viewer panic; session end clears policy and overlay", async (t) => {
  const bridge = await startBridge(t);
  const stopped = await bridge.call("desktop_stop", { reason: "wrong window" });
  assert.equal(stopped.result.isError, undefined, JSON.stringify(stopped));
  const stoppedJson = parseText(stopped);
  assert.equal(stoppedJson.stopped, true);
  assert.equal(stoppedJson.releasedInput, true);
  assert.equal(stoppedJson.clearedOverlay, true);
  assert.equal(bridge.driver.calls.find((entry) => entry.method === "release_input").params.sessionId, `s1-${process.pid}`);
  assert.equal(bridge.driver.calls.find((entry) => entry.method === "overlay_clear").params.sessionId, `s1-${process.pid}`);
  await waitFor(
    () => bridge.viewer.seen.some((entry) => entry.path === "/api/panic" && entry.body?.reason === "wrong window"),
    3000,
    "viewer panic",
  );

  bridge.child.stdin.end();
  await waitFor(
    () => bridge.viewer.seen.some((entry) => entry.path === "/api/session/end" && entry.body?.id === `s1-${process.pid}`),
    5000,
    "session end",
  );
  const clearCount = bridge.driver.calls.filter((entry) => entry.method === "overlay_clear").length;
  assert.ok(clearCount >= 2, "release also clears the session overlay");
  const endAt = bridge.events.indexOf("viewer:POST:/api/session/end");
  const clearAt = bridge.events.lastIndexOf("driver:overlay_clear");
  assert.ok(clearAt >= 0 && clearAt < endAt, "overlay clear happens before session end");
});

test("approval cache clears when the session is released", async (t) => {
  const bridge = await startBridge(t, { RIDEALONG_IDLE_RELEASE_MIN: "0.01" });
  const args = { text: "rm -rf /", app: "Terminal" };
  const firstPromise = bridge.call("desktop_type", args);
  await waitFor(() => bridge.viewer.turnPosts().length === 1, 3000, "first turn");
  bridge.viewer.answerTurn([...bridge.viewer.turns.keys()][0], "allow_session");
  const first = await firstPromise;
  assert.equal(first.result.isError, undefined, JSON.stringify(first));
  assert.equal(bridge.driver.calls.filter((entry) => entry.method === "type_text").length, 1);

  await waitFor(
    () => bridge.viewer.seen.some((entry) => entry.path === "/api/session/end" && entry.body?.id === `s1-${process.pid}`),
    5000,
    "idle release session end",
  );

  const afterRelease = bridge.call("desktop_type", args);
  await waitFor(() => bridge.viewer.turnPosts().length === 2, 3000, "new turn after release");
  const secondTurn = bridge.viewer.turnPosts()[1];
  assert.notEqual(secondTurn.body.session, `s1-${process.pid}`, "next call registers a new session");
  bridge.viewer.answerTurn([...bridge.viewer.turns.keys()][1], "allow");
  const second = await afterRelease;
  assert.equal(second.result.isError, undefined, JSON.stringify(second));
  assert.equal(bridge.driver.calls.filter((entry) => entry.method === "type_text").length, 2);
});
