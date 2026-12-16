// Phase 4 viewer tests: mid-task steering queue, voice state/captions,
// panic cleanup and host-stream frame backpressure/acks.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import WebSocket from "ws";
import {
  FRAME_KIND,
  createFrameBackpressure,
  decodeBinaryFrame,
  encodeBinaryFrame,
} from "../../shared/frame-protocol.mjs";

const SERVER = new URL("../server.mjs", import.meta.url).pathname;
const running = [];

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const port = probe.address().port;
    probe.close(() => resolve(port));
  });
});

const start = async (env = {}) => {
  const port = await freePort();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-viewer-p4-"));
  const child = spawn(process.execPath, [SERVER], {
    env: {
      PATH: process.env.PATH, RIDEALONG_LEDGER_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-viewer-ledger-")),
      VIEWER_PORT: String(port),
      VNC_PORT: "1",
      CDP_PORT: "1",
      RIDEALONG_STATE_DIR: stateDir,
      ...env,
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  running.push({ child, stateDir });
  await new Promise((resolve) => child.stdout.once("data", resolve));
  return { base: `http://127.0.0.1:${port}`, child, stateDir };
};

after(() => {
  for (const entry of running) {
    try { entry.child.kill(); } catch { /* gone */ }
    try { fs.rmSync(entry.stateDir, { recursive: true, force: true }); } catch { /* gone */ }
  }
});

const raw = (base, pathname, { method = "GET", headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const url = new URL(pathname, base);
  const req = http.request({ host: url.hostname, port: url.port, path: url.pathname + url.search, method, headers }, (res) => {
    let text = "";
    res.on("data", (c) => { text += c; });
    res.on("end", () => resolve({ status: res.statusCode, text }));
  });
  req.on("error", reject);
  req.end(body);
});

const api = (base) => {
  const call = async (pathname, body) => {
    const res = await raw(base, pathname, { method: body ? "POST" : "GET", body: body && JSON.stringify(body) });
    return { status: res.status, ...JSON.parse(res.text || "{}") };
  };
  const view = () => new Promise((resolve) => {
    const req = http.get(`${base}/api/events`, (res) => {
      res.once("data", (chunk) => { req.destroy(); resolve(JSON.parse(String(chunk).slice(6))); });
    });
    req.on("error", () => {});
  });
  const join = async (agent) => (await call("/api/session", { agent })).id;
  return { call, view, join };
};

const openEvents = (base) => {
  const frames = [];
  let req;
  const opened = new Promise((resolve) => {
    req = http.get(`${base}/api/events`, (res) => {
      let buffer = "";
      res.on("data", (chunk) => {
        buffer += chunk.toString();
        let index;
        while ((index = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const data = block.split("\n")
            .filter((line) => line.startsWith("data: "))
            .map((line) => line.slice(6))
            .join("");
          if (!data) continue;
          try { frames.push(JSON.parse(data)); } catch { /* ignore */ }
        }
        if (frames.length) resolve();
      });
    });
    req.on("error", () => resolve());
  });
  const waitFor = async (predicate, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = frames.filter(predicate).at(-1);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("timed out waiting for SSE frame");
  };
  return { frames, opened, waitFor, close: () => req?.destroy() };
};

test("steering queue accepts text, drains per session, and clears on teardown and panic", async (t) => {
  const server = await start();
  const a = api(server.base);
  const s1 = await a.join("Claude");
  const s2 = await a.join("Codex");
  await a.call("/api/follow", { id: s1 });

  assert.equal((await a.call("/api/steer", { text: "" })).status, 400);
  assert.equal((await a.call("/api/steer", { text: "   " })).status, 400);
  assert.equal((await a.call("/api/steer", { text: "x".repeat(1001) })).status, 400);

  const events = openEvents(server.base);
  t.after(() => events.close());
  await events.opened;

  const first = await a.call("/api/steer", { text: "Click Settings instead" });
  assert.equal(first.status, 200);
  assert.equal(first.ok, true);
  assert.equal(first.sessionId, s1);
  assert.equal(first.queued, 1);
  assert.ok(first.id);
  const frame = await events.waitFor((item) => item.pendingSteeringCount === 1);
  assert.equal(frame.pendingSteeringCount, 1);
  const viewAfterSteer = await a.view();
  assert.equal(viewAfterSteer.pendingSteeringCount, 1);
  assert.match(viewAfterSteer.activity[0].text, /Click Settings instead/);
  assert.equal((await a.call("/api/health")).pendingSteeringCount, 1);

  const second = await a.call("/api/steer", { sessionId: s2, text: "Second tab note" });
  assert.equal(second.sessionId, s2);
  assert.equal(second.queued, 1);
  assert.equal((await a.view()).pendingSteeringCount, 2);

  // Without drain the messages stay queued.
  const peek = await a.call(`/api/steer?sessionId=${s1}`);
  assert.equal(peek.count, 1);
  assert.equal(peek.messages[0].text, "Click Settings instead");
  assert.equal(peek.messages[0].sessionId, s1);
  assert.ok(peek.messages[0].createdAt > 0);
  assert.equal((await a.call(`/api/steer?sessionId=${s1}&drain=1`)).count, 1);
  const drained = await a.call(`/api/steer?sessionId=${s1}&drain=1`);
  assert.deepEqual(drained, { status: 200, messages: [], count: 0 });
  assert.equal((await a.view()).pendingSteeringCount, 1);

  // Session teardown clears that session's queued steering.
  await a.call("/api/steer", { sessionId: s2, text: "Queued before end" });
  const ended = await a.call("/api/session/end", { id: s2 });
  assert.equal(ended.status, 200);
  assert.deepEqual(await a.call(`/api/steer?sessionId=${s2}`), { status: 200, messages: [], count: 0 });
  assert.equal((await a.view()).pendingSteeringCount, 0);

  // Panic discards all remaining queued steering.
  const s3 = await a.join("Gemini");
  await a.call("/api/steer", { sessionId: s3, text: "Drop this on panic" });
  await a.call("/api/steer", { sessionId: s1, text: "And this too" });
  assert.equal((await a.view()).pendingSteeringCount, 2);
  const panicked = await a.call("/api/panic", { reason: "Stop button" });
  assert.equal(panicked.status, 200);
  assert.deepEqual(await a.call(`/api/steer?sessionId=${s3}`), { status: 200, messages: [], count: 0 });
  assert.deepEqual(await a.call(`/api/steer?sessionId=${s1}`), { status: 200, messages: [], count: 0 });
  assert.equal((await a.view()).pendingSteeringCount, 0);
});

test("voice state and captions update over HTTP and SSE and reset capture state on panic", async (t) => {
  const server = await start();
  const a = api(server.base);

  const defaultsResponse = await a.call("/api/voice");
  assert.equal(defaultsResponse.status, 200);
  const { status: _status, ...defaults } = defaultsResponse;
  assert.deepEqual(defaults, {
    active: false,
    provider: "local",
    inputMode: "push_to_talk",
    capturing: false,
    speaking: false,
    cloudConsent: false,
    caption: "",
  });
  assert.deepEqual((await a.view()).voice, defaults);
  assert.deepEqual((await a.call("/api/health")).voice, defaults);

  assert.equal((await a.call("/api/voice", { active: "yes" })).status, 400);
  assert.equal((await a.call("/api/voice", { caption: 5 })).status, 400);
  assert.equal((await a.call("/api/voice", { provider: "  " })).status, 400);

  const events = openEvents(server.base);
  t.after(() => events.close());
  await events.opened;

  const updated = await a.call("/api/voice", {
    active: true,
    provider: "openai",
    inputMode: "continuous",
    capturing: true,
    speaking: true,
    cloudConsent: true,
    caption: "Opening the settings window",
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.ok, true);
  assert.deepEqual(updated.voice, {
    active: true,
    provider: "openai",
    inputMode: "continuous",
    capturing: true,
    speaking: true,
    cloudConsent: true,
    caption: "Opening the settings window",
  });
  const frame = await events.waitFor((item) => item.voice?.caption === "Opening the settings window");
  assert.equal(frame.voice.capturing, true);
  assert.equal(frame.voice.provider, "openai");
  const current = await a.call("/api/voice");
  assert.equal(current.caption, "Opening the settings window");
  assert.equal(current.capturing, true);
  assert.equal((await a.view()).voice.speaking, true);
  assert.equal((await a.call("/api/health")).voice.cloudConsent, true);

  const clearedCaption = await a.call("/api/voice", { caption: "" });
  assert.equal(clearedCaption.voice.caption, "");
  assert.equal(clearedCaption.voice.capturing, true);

  const panicked = await a.call("/api/panic", { reason: "Stop button" });
  assert.equal(panicked.status, 200);
  const afterPanic = await a.call("/api/voice");
  assert.equal(afterPanic.capturing, false);
  assert.equal(afterPanic.speaking, false);
  assert.equal(afterPanic.active, false);
  assert.equal(afterPanic.provider, "openai");
});

test("frame protocol round-trips and host-stream drops stale frames while acking", async (t) => {
  const payload = Buffer.from(JSON.stringify({ note: "hello" }), "utf8");
  const encoded = encodeBinaryFrame({
    kind: FRAME_KIND.KEYFRAME,
    width: 320,
    height: 240,
    seq: 42,
    timestampMs: 123456789,
    payload,
  });
  const decoded = decodeBinaryFrame(encoded);
  assert.equal(decoded.kind, FRAME_KIND.KEYFRAME);
  assert.equal(decoded.width, 320);
  assert.equal(decoded.height, 240);
  assert.equal(decoded.seq, 42);
  assert.equal(decoded.timestampMs, 123456789);
  assert.deepEqual(Buffer.from(decoded.payload), payload);
  assert.throws(() => decodeBinaryFrame(Buffer.from("not a frame")), RangeError);

  const bp = createFrameBackpressure({ maxInFlight: 1 });
  assert.equal(bp.push({ seq: 1 }).action, "send");
  assert.equal(bp.push({ seq: 2 }).action, "queued");
  const third = bp.push({ seq: 3 });
  assert.equal(third.action, "queued");
  assert.equal(third.droppedFrames, 1);
  const acked = bp.ack(1);
  assert.equal(acked.action, "send");
  assert.equal(acked.frame.seq, 3);
  assert.equal(bp.ack(3).action, "idle");
  assert.equal(bp.stats().lastAckedSeq, 3);

  const viewer = await start({ HOST_MODE: "1" });
  const open = (url) => new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
  const host = await open(`ws://127.0.0.1:${new URL(viewer.base).port}/host-stream`);
  const watch = await open(`ws://127.0.0.1:${new URL(viewer.base).port}/host-stream`);
  t.after(() => { host.terminate(); watch.terminate(); });
  const received = [];
  watch.on("message", (data) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (buf.length >= 24 && buf.readUInt32BE(0) === 0x52414631) {
      try {
        const frame = decodeBinaryFrame(buf);
        received.push({ binary: true, seq: frame.seq, frame });
        return;
      } catch { /* fall through as JSON */ }
    }
    try {
      const msg = JSON.parse(buf.toString("utf8"));
      received.push({ binary: false, seq: msg.seq, msg });
    } catch { /* ignore */ }
  });
  const waitFor = async (predicate, label) => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error(`timed out waiting for ${label}`);
  };
  const sendJson = (seq) => host.send(JSON.stringify({ type: "host.frame", seq, width: 640, height: 480 }));

  sendJson(1);
  sendJson(2);
  sendJson(3);
  sendJson(4);
  await waitFor(() => received.filter((item) => !item.binary).length >= 2, "first two frames");
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(received.filter((item) => !item.binary).map((item) => item.seq), [1, 2]);

  // Acking 1 releases the latest pending frame (4); stale frame 3 was dropped.
  watch.send(JSON.stringify({ type: "frame.ack", seq: 1 }));
  await waitFor(() => received.some((item) => !item.binary && item.seq === 4), "latest pending frame");
  assert.ok(!received.some((item) => item.seq === 3), "stale intermediate frame was dropped");
  watch.send(JSON.stringify({ type: "frame.ack", seq: 4 }));
  await new Promise((resolve) => setTimeout(resolve, 30));

  // Binary frames carry metadata and payload, and binary acks advance backpressure too.
  const binaryFrame = encodeBinaryFrame({
    kind: FRAME_KIND.KEYFRAME,
    width: 2,
    height: 2,
    seq: 10,
    timestampMs: Date.now(),
    payload: Buffer.from("pixels"),
  });
  host.send(binaryFrame);
  await waitFor(() => received.some((item) => item.binary && item.seq === 10), "binary frame");
  const gotBinary = received.find((item) => item.binary && item.seq === 10);
  assert.equal(gotBinary.frame.width, 2);
  assert.equal(gotBinary.frame.height, 2);
  assert.equal(Buffer.from(gotBinary.frame.payload).toString("utf8"), "pixels");
  watch.send(encodeBinaryFrame({ kind: FRAME_KIND.ACK, seq: 10 }));
  await new Promise((resolve) => setTimeout(resolve, 30));

  sendJson(11);
  sendJson(12);
  sendJson(13);
  sendJson(14);
  await waitFor(() => received.some((item) => !item.binary && item.seq === 12), "frames 11 and 12");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.ok(!received.some((item) => item.seq === 13), "stale intermediate frame 13 was dropped");
  watch.send(encodeBinaryFrame({ kind: FRAME_KIND.ACK, seq: 11 }));
  await waitFor(() => received.some((item) => !item.binary && item.seq === 14), "binary-acked pending frame 14");
  assert.ok(!received.some((item) => item.seq === 13), "frame 13 never arrives after ack");
});
