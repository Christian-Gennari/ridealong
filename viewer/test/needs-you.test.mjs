// Phase 3 viewer tests: strictness selector API, unified Needs you queue,
// approval decisions including allow_session, cleanup on session end/panic,
// and per-session tutoring state.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const SERVER = new URL("../server.mjs", import.meta.url).pathname;
const running = [];

const start = async (port, env = {}) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-viewer-state-"));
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
      const found = frames.find(predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("timed out waiting for SSE frame");
  };
  return { frames, opened, waitFor, close: () => req?.destroy() };
};

test("strictness endpoints validate tiers, update gate/view/health and persist across restarts", async (t) => {
  const first = await start(16401);
  const a = api(first.base);
  assert.equal((await a.call("/api/strictness")).strictness, "off");
  assert.equal((await a.view()).strictness, "off");
  assert.equal((await a.call("/api/gate")).strictness, "off");
  assert.equal((await a.call("/api/health")).strictness, "off");

  const bad = await a.call("/api/strictness", { strictness: "yolo" });
  assert.equal(bad.status, 400);
  assert.equal((await a.call("/api/strictness")).strictness, "off");

  const events = openEvents(first.base);
  t.after(() => events.close());
  await events.opened;
  const changed = await a.call("/api/strictness", { strictness: "careful" });
  assert.equal(changed.status, 200);
  assert.equal(changed.ok, true);
  assert.equal(changed.strictness, "careful");
  assert.equal((await a.call("/api/strictness")).strictness, "careful");
  assert.equal((await a.call("/api/gate")).strictness, "careful");
  assert.equal((await a.call("/api/health")).strictness, "careful");
  const frame = await events.waitFor((item) => item.strictness === "careful");
  assert.equal(frame.strictness, "careful");
  events.close();

  const stateDir = first.stateDir;
  first.child.kill();
  await new Promise((resolve) => first.child.once("exit", resolve));
  const second = await start(16401, { RIDEALONG_STATE_DIR: stateDir });
  const b = api(second.base);
  assert.equal((await b.view()).strictness, "careful");
  assert.equal((await b.call("/api/gate")).strictness, "careful");
  assert.equal((await b.call("/api/health")).strictness, "careful");
  assert.equal((await b.call("/api/strictness", { strictness: "strict" })).strictness, "strict");
  assert.equal((await b.call("/api/strictness", { strictness: "off" })).strictness, "off");
  assert.equal((await b.call("/api/strictness", { strictness: "" })).status, 400);

  const host = await start(16402, { HOST_MODE: "1" });
  assert.equal((await api(host.base).call("/api/gate")).strictness, "strict");
});

test("Needs you queue orders turns across sessions, keeps metadata and accepts allow_session", async (t) => {
  const server = await start(16403);
  const a = api(server.base);
  const s1 = await a.join("Claude");
  const s2 = await a.join("Codex");
  const t1 = await a.call("/api/turn", {
    session: s1,
    kind: "approve",
    reason: "Wants to run a command that deletes or overwrites data in Terminal. Strict mode asks you first.",
    actionClass: "destructive_command",
    classes: ["destructive_command", "filesystem_delete"],
    signature: "desktop_type|destructive_command|terminal|any|any|payload:abc",
    tool: "desktop_type",
    app: "Terminal",
    minutes: 5,
  });
  assert.equal(t1.status, 200);
  const t2 = await a.call("/api/turn", { session: s2, kind: "handover", reason: "2FA code" });
  const t3 = await a.call("/api/turn", { session: s1, kind: "ask", reason: "Which file?" });
  assert.equal(t1.front, true);
  assert.equal(t2.front, false);

  const queue = await a.call("/api/needs-you");
  assert.equal(queue.status, 200);
  assert.equal(queue.needsYou.length, 3);
  assert.deepEqual(queue.needsYou.map((item) => item.id), [t1.id, t2.id, t3.id]);
  assert.deepEqual(queue.needsYou.map((item) => item.position), [0, 1, 2]);
  const first = queue.needsYou[0];
  assert.equal(first.sessionId, s1);
  assert.equal(first.sessionLabel, "Claude");
  assert.equal(first.kind, "approve");
  assert.equal(first.tool, "desktop_type");
  assert.equal(first.app, "Terminal");
  assert.equal(first.actionClass, "destructive_command");
  assert.deepEqual(first.classes, ["destructive_command", "filesystem_delete"]);
  assert.ok(typeof first.createdAt === "number" && first.createdAt > 0);
  assert.match(first.reason, /deletes or overwrites data/);
  const second = queue.needsYou[1];
  assert.deepEqual(
    [second.sessionId, second.sessionLabel, second.kind, second.reason, second.tool, second.app, second.actionClass],
    [s2, "Codex", "handover", "2FA code", null, null, null],
  );
  assert.deepEqual(second.classes, []);

  const view = await a.view();
  assert.deepEqual(view.needsYou.map((item) => item.id), [t1.id, t2.id, t3.id]);
  assert.equal(view.sessions.find((s) => s.id === s1).needsYou, true);
  assert.equal(view.sessions.find((s) => s.id === s2).needsYou, true);

  const invalid = await a.call("/api/turn/answer", { id: t1.id, decision: "maybe" });
  assert.equal(invalid.status, 400);
  const answered = await a.call("/api/turn/answer", { id: t1.id, decision: "allow_session" });
  assert.equal(answered.status, 200);
  assert.equal(answered.ok, true);
  assert.equal(answered.decision, "allow_session");
  assert.equal(answered.answered, true);

  const after = await a.call("/api/needs-you");
  assert.deepEqual(after.needsYou.map((item) => item.id), [t2.id, t3.id]);
  assert.deepEqual(after.needsYou.map((item) => item.position), [0, 1]);
  const waited = await a.call(`/api/turn/wait?id=${t1.id}`);
  assert.equal(waited.done, true);
  assert.equal(waited.decision, "allow_session");
  assert.equal(waited.blocked, false);
  assert.equal(waited.allowed, true);
  assert.equal(waited.lost, false);
  assert.match((await a.view()).activity[0].text, /Allowed Claude in Terminal for this session/);

  // Other supported decisions: block, decline, done, allow.
  for (const [id, decision] of [[t2.id, "block"], [t3.id, "decline"]]) {
    const res = await a.call("/api/turn/answer", { id, decision });
    assert.equal(res.status, 200);
    assert.equal(res.decision, decision);
  }
  assert.deepEqual((await a.call("/api/needs-you")).needsYou, []);
  assert.equal((await a.view()).turn, null);

  const t4 = await a.call("/api/turn", { session: s1, kind: "approve", reason: "allow", actionClass: "payment" });
  assert.equal((await a.call("/api/turn/answer", { id: t4.id, decision: "allow" })).decision, "allow");
  const t5 = await a.call("/api/turn", { session: s2, kind: "handover", reason: "done" });
  assert.equal((await a.call("/api/turn/answer", { id: t5.id, decision: "done" })).decision, "done");
});

test("session end and panic cleanly remove pending Needs you items", async (t) => {
  const server = await start(16404);
  const a = api(server.base);
  const s1 = await a.join("Claude");
  const s2 = await a.join("Codex");
  await a.call("/api/activity", { session: s1, text: "Typing" });
  await a.call("/api/activity", { session: s2, text: "Reading" });
  const t1 = await a.call("/api/turn", {
    session: s1,
    kind: "approve",
    reason: "paused",
    actionClass: "destructive_command",
    classes: ["destructive_command"],
    tool: "desktop_type",
    app: "Terminal",
  });
  const t2 = await a.call("/api/turn", { session: s2, kind: "handover", reason: "2FA code" });
  assert.equal((await a.call("/api/needs-you")).needsYou.length, 2);

  const ended = await a.call("/api/session/end", { id: s1 });
  assert.equal(ended.status, 200);
  assert.equal(ended.verified, true);
  const afterEnd = await a.call("/api/needs-you");
  assert.deepEqual(afterEnd.needsYou.map((item) => item.id), [t2.id]);
  assert.deepEqual(afterEnd.needsYou.map((item) => item.position), [0]);
  assert.equal((await a.call(`/api/turn/wait?id=${t1.id}`)).done, false);

  const viewBefore = await a.view();
  assert.equal(viewBefore.turn.id, t2.id);
  const panicked = await a.call("/api/panic", { reason: "Stop button" });
  assert.equal(panicked.status, 200);
  assert.equal(panicked.panicActive, true);
  assert.deepEqual((await a.call("/api/needs-you")).needsYou, []);
  const viewAfter = await a.view();
  assert.equal(viewAfter.turn, null);
  assert.equal(viewAfter.panicActive, true);
  assert.equal(viewAfter.activity[0].text, "Pressed Stop: Stop button");
  const stopped = await a.call(`/api/turn/wait?id=${t2.id}`);
  assert.equal(stopped.done, true);
  assert.equal(stopped.blocked, true);
  assert.equal(stopped.decision, "stop");
  assert.equal(stopped.lost, false);
});

test("session tutoring endpoint updates view state and broadcasts over SSE", async (t) => {
  const server = await start(16405);
  const a = api(server.base);
  const id = await a.join("Claude");
  await a.call("/api/follow", { id });
  assert.equal((await a.call("/api/session/tutoring", { sessionId: "missing", tutoring: true })).status, 404);

  const events = openEvents(server.base);
  t.after(() => events.close());
  await events.opened;

  const on = await a.call("/api/session/tutoring", { sessionId: id, tutoring: true, caption: "Watch the menu" });
  assert.equal(on.status, 200);
  assert.equal(on.ok, true);
  assert.equal(on.tutoring, true);
  assert.equal(on.caption, "Watch the menu");
  const viewOn = await a.view();
  assert.equal(viewOn.tutoring, true);
  assert.equal(viewOn.tutoringCaption, "Watch the menu");
  assert.equal(viewOn.sessions.find((s) => s.id === id).tutoring, true);
  assert.equal(viewOn.sessions.find((s) => s.id === id).tutoringCaption, "Watch the menu");
  const frameOn = await events.waitFor((item) => item.tutoring === true);
  assert.equal(frameOn.tutoringCaption, "Watch the menu");

  const off = await a.call("/api/session/tutoring", { sessionId: id, tutoring: false });
  assert.equal(off.status, 200);
  assert.equal(off.tutoring, false);
  assert.equal(off.caption, "");
  const viewOff = await a.view();
  assert.equal(viewOff.tutoring, false);
  assert.equal(viewOff.tutoringCaption, "");
  assert.equal(viewOff.sessions.find((s) => s.id === id).tutoring, false);
  await events.waitFor((item) => item.tutoring === false && item.sessions.some((s) => s.id === id && s.tutoring === false));
});
