// Drives the real server over HTTP, the way the viewer and agents do.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { createRequire } from "node:module";
import WebSocket from "ws";

const ece = createRequire(import.meta.url)("http_ece");

const SERVER = new URL("../server.mjs", import.meta.url).pathname;
const running = [];

const start = async (port, env = {}) => {
  const child = spawn(process.execPath, [SERVER], {
    // A private ledger per server, so test sessions never land in the real /tmp/ridealong/ledger.
    env: {
      PATH: process.env.PATH, VIEWER_PORT: String(port), VNC_PORT: "1", CDP_PORT: "1",
      RIDEALONG_LEDGER_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-viewer-ledger-")),
      ...env,
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  running.push(child);
  await new Promise((resolve) => child.stdout.once("data", resolve));
  return `http://127.0.0.1:${port}`;
};

const raw = (base, path, { method = "GET", headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const url = new URL(path, base);
  const req = http.request({ host: url.hostname, port: url.port, path: url.pathname + url.search, method, headers }, (res) => {
    let text = "";
    res.on("data", (c) => { text += c; });
    res.on("end", () => resolve({ status: res.statusCode, text }));
  });
  req.on("error", reject);
  req.end(body);
});

const api = (base) => {
  const call = async (path, body) => {
    const res = await raw(base, path, { method: body ? "POST" : "GET", body: body && JSON.stringify(body) });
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

let base, a;
before(async () => { base = await start(16201); a = api(base); });
after(() => running.forEach((c) => c.kill()));

test("the screen unlocks only for a turn, and Watch stays locked", async () => {
  const id = await a.join("Claude");
  assert.equal((await a.view()).locked, true);
  const { id: turn } = await a.call("/api/handover", { session: id, reason: "2FA code" });
  assert.equal((await a.view()).locked, false);
  await a.call("/api/mode", { mode: "watch" });
  assert.equal((await a.view()).locked, true);
  assert.equal((await a.view()).turn.reason, "2FA code");
  await a.call("/api/mode", { mode: "auto" });
  await a.call("/api/done", { id: turn });
  assert.equal((await a.view()).locked, true);
  await a.call("/api/session/end", { id });
});

test("a turn says who it's for and when the agent gives up", async () => {
  const id = await a.join("Claude");
  const { id: turn } = await a.call("/api/handover", { session: id, reason: "Captcha", minutes: 5 });
  const { turn: seen, sessions } = await a.view();
  assert.ok(Math.abs(seen.deadline - Date.now() - 300000) < 2000);
  assert.deepEqual(sessions.map((s) => [s.label, s.text, s.needsYou]), [["Claude", "Waiting for you", true]]);
  await a.call("/api/done", { id: turn });
  await a.call("/api/session/end", { id });
});

test("handing back twice can't answer the next agent's request", async () => {
  const one = await a.join("Claude");
  const two = await a.join("Codex");
  const first = await a.call("/api/handover", { session: one, reason: "first" });
  const second = await a.call("/api/handover", { session: two, reason: "second" });
  await a.call("/api/done", { id: first.id });
  await a.call("/api/done", { id: first.id });
  assert.equal((await a.view()).turn?.id, second.id);
  await a.call("/api/done", { id: second.id });
  await a.call("/api/session/end", { id: one });
  await a.call("/api/session/end", { id: two });
});

test("an agent can tell an answer from a viewer that lost its request", async () => {
  const id = await a.join("Hermes");
  const asked = await a.call("/api/handover", { session: id, reason: "x" });
  await a.call("/api/done", { id: asked.id });
  assert.deepEqual(await a.call(`/api/handover/wait?id=${asked.id}`), { status: 200, done: true, blocked: false, lost: false });
  assert.deepEqual(await a.call("/api/handover/wait?id=123"), { status: 200, done: false, blocked: false, lost: true });
});

test("a stopped wait is shown in the activity list", async () => {
  const id = await a.join("Gemini");
  const { id: turn } = await a.call("/api/handover", { session: id, reason: "y" });
  await a.call("/api/handover/cancel", { id: turn });
  const { activity, turn: open } = await a.view();
  assert.equal(open, null);
  assert.equal(activity[0].text, "Stopped waiting for you");
});

test("sessions keep unique labels, and a lost one must rejoin", async () => {
  const one = await a.join("Cursor");
  const two = await a.join("Cursor");
  await a.call("/api/activity", { session: one, text: "a" });
  await a.call("/api/activity", { session: two, text: "b" });
  const labels = (await a.view()).sessions.map((s) => s.label);
  assert.ok(labels.includes("Cursor") && labels.includes("Cursor 2"));
  assert.equal((await a.call("/api/session/beat", { id: "nobody" })).status, 404);
});

test("session ids are never reused, not even after a restart, and a label can be asked for", async () => {
  const first = api(await start(16212));
  const old = await first.join("Claude");
  running.pop().kill();
  await new Promise((r) => setTimeout(r, 200));
  const second = api(await start(16212));
  const fresh = await second.join("Claude");
  assert.notEqual(fresh, old);
  assert.equal((await second.call("/api/session/beat", { id: old })).status, 404);
  // Back with its old label, status and tab, it shows at once.
  const back = await second.call("/api/session", { agent: "Claude", label: "Claude 2", text: "Reading", target: "ABC123" });
  assert.equal(back.label, "Claude 2");
  assert.deepEqual((await second.view()).sessions.map((s) => [s.label, s.text]), [["Claude 2", "Reading"]]);
  // A taken label falls back to the next free one.
  assert.equal((await second.call("/api/session", { agent: "Claude", label: "Claude 2" })).label, "Claude 3");
});

test("idle sessions leave the list, unless they need you", async () => {
  const idle = api(await start(16211, { RIDEALONG_IDLE_HIDE_MIN: "0.005" })); // 300 ms
  const quiet = await idle.join("Claude");
  const asking = await idle.join("Codex");
  await idle.call("/api/activity", { session: quiet, text: "Reading" });
  await idle.call("/api/activity", { session: asking, text: "Reading" });
  assert.deepEqual((await idle.view()).sessions.map((s) => s.label), ["Claude", "Codex"]);
  await idle.call("/api/handover", { session: asking, reason: "2FA code" });
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual((await idle.view()).sessions.map((s) => s.label), ["Codex"]);
  // Still a session: it can come back without joining again.
  assert.equal((await idle.call("/api/session/beat", { id: quiet })).status, 200);
  await idle.call("/api/activity", { session: quiet, text: "Clicking Save" });
  assert.deepEqual((await idle.view()).sessions.map((s) => s.label), ["Claude", "Codex"]);
});

test("other origins can't change anything", async () => {
  const res = await raw(base, "/api/mode", { method: "POST", headers: { Origin: "https://evil.example" }, body: '{"mode":"control"}' });
  assert.equal(res.status, 403);
  assert.equal((await a.view()).mode, "auto");
});

test("a rebinding domain is refused, and allowed names aren't", async () => {
  const evil = { "Host": "evil.example:16201", Origin: "http://evil.example:16201" };
  assert.equal((await raw(base, "/api/mode", { method: "POST", headers: evil, body: '{"mode":"control"}' })).status, 403);
  assert.equal((await raw(base, "/", { headers: evil })).status, 403);
  const open = await start(16202, { VIEWER_URL: "https://box.tailnet.ts.net:6087/", ALLOWED_HOSTS: "viewer.example.com" });
  for (const Host of ["box.tailnet.ts.net:6087", "viewer.example.com", "127.0.0.1:16202", "localhost:16202"]) {
    assert.equal((await raw(open, "/", { headers: { Host } })).status, 200, Host);
  }
});

test("a token replaces the host check", async () => {
  const locked = await start(16203, { VIEWER_TOKEN: "secret" });
  assert.equal((await raw(locked, "/api/gate")).status, 401);
  assert.equal((await raw(locked, "/api/gate?token=secret", { headers: { Host: "192.168.1.5:6086" } })).status, 200);
});

test("Brave can only be restarted once it stops answering", async () => {
  assert.equal((await a.view()).braveDown, false);
  assert.equal((await raw(base, "/api/health")).status, 200);
});

test("an old image asks for an update", async () => {
  const old = api(await start(16206, { RIDEALONG_BUILT: String(Math.floor(Date.now() / 1000) - 20 * 86400) }));
  assert.equal((await old.view()).staleDays, 20);
  assert.equal((await a.view()).staleDays, 0);
});

test("site rules are tidied, saved and survive a restart", async () => {
  const file = path.join(os.tmpdir(), `ridealong-rules-${process.pid}.json`);
  fs.rmSync(file, { force: true });
  const one = api(await start(16207, { RULES_FILE: file }));
  await one.call("/api/rules", { hosts: ["https://www.PayPal.com/signin", "bank.example", "bank.example", "  "] });
  assert.deepEqual((await one.call("/api/rules")).hosts, ["bank.example", "paypal.com"]);
  running.pop().kill();
  await new Promise((r) => setTimeout(r, 100));
  const two = api(await start(16207, { RULES_FILE: file }));
  assert.deepEqual((await two.view()).rules, ["bank.example", "paypal.com"]);
  fs.rmSync(file, { force: true });
});

test("other origins can't change site rules", async () => {
  const res = await raw(base, "/api/rules", { method: "POST", headers: { Origin: "https://evil.example" }, body: '{"hosts":[]}' });
  assert.equal(res.status, 403);
});

test("an approval can be blocked, and the agent learns it was", async () => {
  const id = await a.join("Claude");
  const { id: turn } = await a.call("/api/handover", { session: id, reason: "x", kind: "approval", host: "paypal.com" });
  assert.equal((await a.view()).turn.kind, "approval");
  await a.call("/api/done", { id: turn, blocked: true });
  assert.deepEqual(await a.call(`/api/handover/wait?id=${turn}`), { status: 200, done: true, blocked: true, lost: false });
  assert.equal((await a.view()).activity[0].text, "Blocked Claude on paypal.com");
  await a.call("/api/session/end", { id });
});

test("activity names its tab, and an answer points at the request it answers", async () => {
  const id = await a.join("Claude");
  await a.call("/api/activity", { session: id, text: "Clicking Save" });
  const { id: turn } = await a.call("/api/handover", { session: id, reason: "x" });
  await a.call("/api/done", { id: turn });
  const [answer, ask, step] = (await a.view()).activity;
  assert.equal(step.session, id);
  assert.deepEqual([ask.session, ask.turn, ask.ask], [id, turn, true]);
  assert.deepEqual([answer.who, answer.answers, answer.session], ["You", turn, id]);
  assert.ok(answer.waited >= 0);
  await a.call("/api/session/end", { id });
});

test("a declined handover says so in the activity list", async () => {
  const id = await a.join("Claude");
  const { id: turn } = await a.call("/api/handover", { session: id, reason: "x" });
  await a.call("/api/done", { id: turn, blocked: true });
  assert.equal((await a.view()).activity[0].text, "Declined");
  await a.call("/api/session/end", { id });
});

test("web push reaches subscribed devices, encrypted, and drops dead ones", async () => {
  const file = path.join(os.tmpdir(), `ridealong-push-${process.pid}.json`);
  fs.rmSync(file, { force: true });
  const device = crypto.createECDH("prime256v1");
  device.generateKeys();
  const auth = crypto.randomBytes(16);
  const got = [];
  let gone = false;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-tls-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1",
    "-subj", "/CN=127.0.0.1", "-keyout", `${dir}/key.pem`, "-out", `${dir}/cert.pem`], { stdio: "ignore" });
  const service = https.createServer({ key: fs.readFileSync(`${dir}/key.pem`), cert: fs.readFileSync(`${dir}/cert.pem`) }, (req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      got.push({ path: req.url, vapid: String(req.headers.authorization).startsWith("vapid t="), body: Buffer.concat(chunks) });
      res.writeHead(req.url === "/gone" ? 410 : 201);
      res.end();
      if (req.url === "/gone") gone = true;
    });
  }).listen(16209);
  // The fake push service's certificate is self-signed.
  const viewer = api(await start(16208, { PUSH_FILE: file, NODE_TLS_REJECT_UNAUTHORIZED: "0" }));
  const { key } = await viewer.call("/api/push");
  assert.ok(key.length > 80);
  const subscription = (endpoint) => ({ endpoint, keys: { p256dh: device.getPublicKey("base64url"), auth: auth.toString("base64url") } });
  assert.equal((await viewer.call("/api/push/subscribe", { subscription: subscription("http://192.168.1.9/x") })).status, 400);
  await viewer.call("/api/push/subscribe", { subscription: subscription("https://127.0.0.1:16209/live") });
  await viewer.call("/api/push/subscribe", { subscription: subscription("https://127.0.0.1:16209/gone") });
  const id = await viewer.join("Codex");
  await viewer.call("/api/handover", { session: id, reason: "Enter the 2FA code" });
  for (let i = 0; i < 50 && (got.length < 2 || !gone); i++) await new Promise((r) => setTimeout(r, 100));
  const live = got.find((g) => g.path === "/live");
  assert.ok(live.vapid);
  const plain = ece.decrypt(live.body, { version: "aes128gcm", privateKey: device, authSecret: auth.toString("base64url") });
  assert.deepEqual(JSON.parse(plain), { title: "Your turn: Codex", body: "Enter the 2FA code" });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await viewer.call("/api/push")).devices, 1);
  service.close();
  fs.rmSync(file, { force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a new turn pushes to the notify URL", async () => {
  const got = new Promise((resolve) => {
    const hook = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => { res.end(); hook.close(); resolve({ title: req.headers.title, body }); });
    }).listen(16205);
  });
  const notified = api(await start(16204, { NOTIFY_URL: "http://127.0.0.1:16205/topic" }));
  const id = await notified.join("Claude");
  await notified.call("/api/handover", { session: id, reason: "2FA code" });
  assert.deepEqual(await got, { title: "Your turn: Claude", body: "2FA code" });
});

test("a tab can have only one owning session", async () => {
  const one = await a.join("Claude");
  const two = await a.join("Claude");
  assert.equal((await a.call("/api/session/target", { id: one, target: "TABONE" })).status, 200);
  assert.equal((await a.call("/api/session/target", { id: two, target: "TABONE" })).status, 409);
  assert.equal((await a.call("/api/session/target", { id: one, target: "TABONE" })).status, 200);
  assert.equal((await a.call("/api/session/target", { id: two, target: "TABTWO" })).status, 200);
  await a.call("/api/session/end", { id: one });
  await a.call("/api/session/end", { id: two });
});

test("a queued turn's limit counts from when it comes forward", async () => {
  const one = await a.join("Claude");
  const two = await a.join("Codex");
  const first = await a.call("/api/handover", { session: one, reason: "first", minutes: 2 });
  const second = await a.call("/api/handover", { session: two, reason: "second", minutes: 2 });
  assert.equal(first.front, true);
  assert.equal(second.front, false);
  await new Promise((r) => setTimeout(r, 1200));
  // The second agent is long-polling; answering the first brings its turn forward.
  const waiting = a.call(`/api/handover/wait?id=${second.id}`);
  await a.call("/api/done", { id: first.id });
  const now = await waiting;
  assert.equal(now.front, true);
  assert.ok(Math.abs(now.left - 120000) < 1000, `left ${now.left}`);
  const { turn } = await a.view();
  assert.equal(turn.id, second.id);
  assert.ok(Math.abs(turn.deadline - Date.now() - 120000) < 1000);
  await a.call("/api/done", { id: second.id });
  await a.call("/api/session/end", { id: one });
  await a.call("/api/session/end", { id: two });
});

test("Control holds only the session on screen, and follows the human's tab", async () => {
  const one = await a.join("Claude");
  const two = await a.join("Codex");
  await a.call("/api/follow", { id: one });
  await a.call("/api/mode", { mode: "control" });
  assert.equal((await a.call(`/api/gate?session=${two}`)).go, true);
  const held = a.call(`/api/gate?session=${one}`);
  await new Promise((r) => setTimeout(r, 200));
  // Clicking the other session's tab releases the first and holds the second.
  await a.call("/api/follow", { id: two });
  assert.equal((await held).go, true);
  assert.equal((await a.call(`/api/gate?session=${one}`)).go, true);
  const holdsTwo = a.call(`/api/gate?session=${two}`);
  await new Promise((r) => setTimeout(r, 200));
  await a.call("/api/mode", { mode: "auto" });
  assert.equal((await holdsTwo).go, true);
  await a.call("/api/session/end", { id: two });
  await a.call("/api/session/end", { id: one });
});

test("a killed agent leaves none of its tabs behind", async () => {
  const [main, popup, other] = ["A", "B", "C"].map((c) => c.repeat(32));
  const closed = [];
  const cdp = http.createServer((req, res) => {
    if (req.url.startsWith("/json/close/")) closed.push(req.url.split("/").pop());
    res.end(JSON.stringify(req.url === "/json/list" ? [main, popup, other].map((id) => ({ id, type: "page" })) : {}));
  });
  await new Promise((resolve) => cdp.listen(16291, "127.0.0.1", resolve));
  const b = api(await start(16290, { CDP_PORT: "16291", RIDEALONG_SESSION_LOST_MS: "600" }));
  const id = await b.join("Claude");
  await b.call("/api/session/target", { id, target: main });
  await b.call("/api/session/beat", { id, tabs: [main, popup] });
  // No more beats: the viewer gives up on it after 600 ms.
  for (let i = 0; i < 50 && closed.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 100));
  cdp.close();
  assert.deepEqual(closed, [main, popup]);
});

test("ending a session waits for close retries before dropping it", async (t) => {
  const main = "A".repeat(32);
  const attempts = [];
  const cdp = http.createServer((req, res) => {
    if (req.url.startsWith("/json/close/")) {
      const id = req.url.split("/").pop();
      attempts.push(id);
      const count = attempts.filter((x) => x === id).length;
      if (count <= 2) { res.writeHead(500, { "Content-Type": "application/json" }); return res.end("{}"); }
    }
    if (req.url === "/json/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify([{ id: main, type: "page" }]));
    }
    res.end("{}");
  });
  await new Promise((resolve) => cdp.listen(16293, "127.0.0.1", resolve));
  const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-ledger-"));
  t.after(() => {
    cdp.close();
    fs.rmSync(ledgerDir, { recursive: true, force: true });
  });
  const c = api(await start(16292, { CDP_PORT: "16293", RIDEALONG_LEDGER_DIR: ledgerDir }));
  const id = await c.join("Claude");
  await c.call("/api/activity", { session: id, text: "Working" });
  await c.call("/api/session/target", { id, target: main });
  let settled = false;
  const ending = c.call("/api/session/end", { id, tabs: [main], alreadyClosed: true }).then((r) => { settled = true; return r; });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(settled, false, "end waits for the close retries");
  const during = await c.call("/api/health");
  assert.equal(during.closingSessions, 1);
  assert.equal(during.sessions, 0);
  assert.deepEqual((await c.view()).sessions, []);
  const ledgerFile = path.join(ledgerDir, `${id}.json`);
  assert.equal(JSON.parse(fs.readFileSync(ledgerFile, "utf8")).status, "closing");
  assert.deepEqual(await ending, { status: 200, ok: true, verified: true });
  assert.equal(attempts.filter((x) => x === main).length, 3);
  const after = await c.call("/api/health");
  assert.equal(after.closingSessions, 0);
  assert.equal(after.sessions, 0);
  assert.equal(after.cleanupIncidents, 0);
  assert.equal(fs.existsSync(ledgerFile), false);
});

test("a session heartbeat keeps desktop resources in the ledger", async (t) => {
  const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-ledger-"));
  t.after(() => fs.rmSync(ledgerDir, { recursive: true, force: true }));
  const c = api(await start(16350, { RIDEALONG_LEDGER_DIR: ledgerDir }));
  const id = await c.join("Claude");
  const ledgerFile = path.join(ledgerDir, `${id}.json`);
  const record = JSON.parse(fs.readFileSync(ledgerFile, "utf8"));
  const sessionBus = { pid: 5678, pgid: 5678, address: "unix:path=/tmp/ridealong/sessions/x/dbus.sock", socket: "/tmp/ridealong/sessions/x/dbus.sock" };
  const clipboard = { previousText: "human", writtenText: "agent", writtenAt: 1, agentWrote: true };
  fs.writeFileSync(ledgerFile, JSON.stringify({
    ...record,
    pids: [1234],
    pgids: [1234],
    scratchDirs: ["/tmp/ridealong/sessions/x"],
    sessionBus,
    clipboard,
  }));
  const beat = await c.call("/api/session/beat", { id, tabs: [] });
  assert.equal(beat.status, 200);
  const after = JSON.parse(fs.readFileSync(ledgerFile, "utf8"));
  assert.deepEqual(after.pids, [1234]);
  assert.deepEqual(after.pgids, [1234]);
  assert.deepEqual(after.scratchDirs, ["/tmp/ridealong/sessions/x"]);
  assert.deepEqual(after.sessionBus, sessionBus);
  assert.deepEqual(after.clipboard, clipboard);
  await c.call("/api/session/end", { id });
});

test("ending a session kills its desktop processes and removes their scratch dir", async (t) => {
  const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-ledger-"));
  const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-sessions-"));
  const c = api(await start(16351, { RIDEALONG_LEDGER_DIR: ledgerDir, RIDEALONG_SESSIONS_DIR: sessionsDir }));
  t.after(() => {
    fs.rmSync(ledgerDir, { recursive: true, force: true });
    fs.rmSync(sessionsDir, { recursive: true, force: true });
  });
  const id = await c.join("Claude");
  const scratchDir = path.join(sessionsDir, id);
  fs.mkdirSync(path.join(scratchDir, "home"), { recursive: true });
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
    env: { ...process.env, RIDEALONG_SESSION_ID: id },
    stdio: "ignore",
  });
  t.after(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } });
  const ledgerFile = path.join(ledgerDir, `${id}.json`);
  const record = JSON.parse(fs.readFileSync(ledgerFile, "utf8"));
  fs.writeFileSync(ledgerFile, JSON.stringify({
    ...record,
    pids: [child.pid],
    pgids: [child.pid],
    scratchDirs: [scratchDir],
  }));
  await c.call("/api/session/end", { id });
  await new Promise((resolve) => {
    const deadline = Date.now() + 2000;
    const check = () => {
      try { process.kill(child.pid, 0); if (Date.now() < deadline) return setTimeout(check, 25); } catch { return resolve(); }
      resolve();
    };
    check();
  });
  assert.throws(() => process.kill(child.pid, 0), /ESRCH/);
  assert.equal(fs.existsSync(scratchDir), false);
  assert.equal(fs.existsSync(ledgerFile), false);
});

test("ending a session closes popups found by its opener chain before dropping it", async (t) => {
  const main = "1".repeat(32);
  const second = "2".repeat(32);
  const popup = "3".repeat(32);
  const popup2 = "4".repeat(32);
  const other = "5".repeat(32);
  const closed = [];
  const cdp = http.createServer((req, res) => {
    if (req.url.startsWith("/json/close/")) closed.push(req.url.split("/").pop());
    if (req.url === "/json/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify([
        { id: main, type: "page" },
        { id: second, type: "page" },
        { id: other, type: "page" },
        { id: popup2, type: "page", openerId: popup },
        { id: popup, type: "page", openerId: main },
      ]));
    }
    res.end("{}");
  });
  await new Promise((resolve) => cdp.listen(16295, "127.0.0.1", resolve));
  t.after(() => cdp.close());
  const c = api(await start(16294, { CDP_PORT: "16295" }));
  const id = await c.join("Claude");
  await c.call("/api/session/target", { id, target: main });
  assert.deepEqual(await c.call("/api/session/end", { id, tabs: [main, second], alreadyClosed: true }), { status: 200, ok: true, verified: true });
  assert.deepEqual(closed, [main, second, popup, popup2]);
  assert.ok(!closed.includes(other));
  const health = await c.call("/api/health");
  assert.equal(health.sessions, 0);
  assert.equal(health.closingSessions, 0);
});

test("a heartbeat while a session is closing merges tabs and does not revive it", async (t) => {
  const [main, popup] = ["A", "B"].map((c) => c.repeat(32));
  const closed = [];
  const cdp = http.createServer((req, res) => {
    if (req.url.startsWith("/json/close/")) {
      const id = req.url.split("/").pop();
      closed.push(id);
      setTimeout(() => res.end("{}"), 120);
      return;
    }
    if (req.url === "/json/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify([main, popup].map((id) => ({ id, type: "page" }))));
    }
    res.end("{}");
  });
  await new Promise((resolve) => cdp.listen(16297, "127.0.0.1", resolve));
  t.after(() => cdp.close());
  const c = api(await start(16296, { CDP_PORT: "16297" }));
  const id = await c.join("Claude");
  await c.call("/api/activity", { session: id, text: "Working" });
  await c.call("/api/session/target", { id, target: main });
  const ending = c.call("/api/session/end", { id });
  await new Promise((resolve) => setTimeout(resolve, 40));
  const beat = await c.call("/api/session/beat", { id, tabs: [main, popup] });
  assert.deepEqual(beat, { status: 200, closing: true });
  assert.deepEqual((await c.view()).sessions, []);
  const during = await c.call("/api/health");
  assert.equal(during.closingSessions, 1);
  assert.equal(during.sessions, 0);
  assert.deepEqual(await ending, { status: 200, ok: true, verified: true });
  assert.deepEqual(closed, [main, popup]);
  const after = await c.call("/api/health");
  assert.equal(after.sessions, 0);
  assert.equal(after.closingSessions, 0);
});

test("a tab that never closes hits the teardown deadline and records an incident", async (t) => {
  const main = "A".repeat(32);
  const cdp = http.createServer((req, res) => {
    if (req.url.startsWith("/json/close/")) { res.writeHead(500, { "Content-Type": "application/json" }); return res.end("{}"); }
    if (req.url === "/json/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify([{ id: main, type: "page" }]));
    }
    res.end("{}");
  });
  await new Promise((resolve) => cdp.listen(16299, "127.0.0.1", resolve));
  t.after(() => cdp.close());
  const c = api(await start(16298, { CDP_PORT: "16299", RIDEALONG_CLOSE_DEADLINE_MS: "250" }));
  const id = await c.join("Claude");
  await c.call("/api/session/target", { id, target: main });
  const result = await c.call("/api/session/end", { id, tabs: [main] });
  assert.deepEqual(result, { status: 200, ok: true, verified: false });
  const health = await c.call("/api/health");
  assert.equal(health.sessions, 0);
  assert.equal(health.closingSessions, 0);
  assert.equal(health.cleanupIncidents, 1);
});

test("websockify filters RFB input while locked and forwards it in control mode", async (t) => {
  const received = [];
  const serverMessages = [];
  let vncSocket = null;
  let stage = 0;
  const bytes = () => Buffer.concat(received);
  const waitFor = async (predicate, label) => {
    for (let i = 0; i < 300; i += 1) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for ${label}`);
  };
  const vncServer = net.createServer((sock) => {
    vncSocket = sock;
    sock.on("error", () => {});
    sock.write("RFB 003.008\n", "latin1");
    sock.on("data", (chunk) => {
      received.push(chunk);
      const all = bytes();
      if (stage === 0 && all.length >= 12) {
        stage = 1;
        sock.write(Buffer.from([1, 1]));
      } else if (stage === 1 && all.length >= 13) {
        stage = 2;
        sock.write(Buffer.from([0, 0, 0, 0]));
      } else if (stage === 2 && all.length >= 14) {
        stage = 3;
      }
    });
  });
  await new Promise((resolve) => vncServer.listen(0, "127.0.0.1", resolve));
  t.after(() => { vncSocket?.destroy(); vncServer.close(); });
  const vncPort = vncServer.address().port;
  const viewer = api(await start(16301, { VNC_PORT: String(vncPort) }));
  const ws = new WebSocket("ws://127.0.0.1:16301/websockify", "binary");
  t.after(() => ws.terminate());
  ws.on("error", () => {});
  ws.on("message", (data) => serverMessages.push(Buffer.from(data)));
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  await waitFor(() => serverMessages.length >= 1, "server greeting");
  ws.send(Buffer.from("RFB 003.008\n", "latin1"));
  await waitFor(() => bytes().length >= 12, "client version");
  await waitFor(() => serverMessages.length >= 2, "security types");
  ws.send(Buffer.from([1]));
  await waitFor(() => bytes().length >= 13, "security choice");
  await waitFor(() => serverMessages.length >= 3, "security result");
  ws.send(Buffer.from([1]));
  await waitFor(() => bytes().length >= 14 && stage === 3, "client init");
  await new Promise((resolve) => setTimeout(resolve, 20));

  const pointer = Buffer.from([5, 1, 0, 10, 0, 20]);
  const key = Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x61]);
  ws.send(pointer);
  ws.send(key);
  let health;
  for (let i = 0; i < 100; i += 1) {
    health = await viewer.call("/api/health");
    if (health.blockedInputCount === 2) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(health.blockedInputCount, 2);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(bytes().length, 14, "locked input never reaches the VNC server");
  assert.equal((await viewer.call("/api/health")).blockedInputCount, 2);

  await viewer.call("/api/mode", { mode: "control" });
  ws.send(pointer);
  await waitFor(() => bytes().length >= 14 + pointer.length, "unlocked pointer");
  assert.deepEqual(bytes().subarray(14), pointer);
  assert.equal((await viewer.call("/api/health")).blockedInputCount, 2);
});

test("control leases and revoke rotate the token and lock the gate", async () => {
  const viewer = api(await start(16311));
  const id = await viewer.join("Claude");
  await viewer.call("/api/follow", { id });
  const gate = await viewer.call(`/api/gate?session=${id}`);
  assert.equal(gate.go, true);
  assert.ok(gate.leaseToken.length > 20);
  const leased = await viewer.call("/api/control/lease", { sessionId: id });
  assert.deepEqual(leased, { status: 200, ok: true, leaseToken: gate.leaseToken, ownerSessionId: id, locked: false });

  const revoke = await viewer.call("/api/control/revoke", { reason: "physical input" });
  assert.equal(revoke.status, 200);
  assert.equal(revoke.ok, true);
  assert.notEqual(revoke.leaseToken, leased.leaseToken);
  const afterRevoke = await viewer.view();
  assert.equal(afterRevoke.mode, "control");
  assert.equal(afterRevoke.activity[0].text, "Revoked control: physical input");
  assert.deepEqual(await viewer.call("/api/control/lease", { sessionId: id }), { status: 409, ok: false, locked: true });

  let settled = false;
  const heldGate = viewer.call(`/api/gate?session=${id}`).then((res) => { settled = true; return res; });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(settled, false);
  await viewer.call("/api/mode", { mode: "auto" });
  const released = await heldGate;
  assert.equal(released.go, true);
  assert.equal(released.leaseToken, revoke.leaseToken);

  const again = await viewer.call("/api/control/revoke", {});
  assert.notEqual(again.leaseToken, revoke.leaseToken);
  assert.equal((await viewer.view()).activity[0].text, "Took control");
});

test("desktop window focus is reported in viewer state and SSE events", async () => {
  const viewer = api(await start(16321));
  const id = await viewer.join("Claude");
  await viewer.call("/api/activity", { session: id, text: "Working" });
  await viewer.call("/api/follow", { id });
  const response = await viewer.call("/api/session/focus", {
    sessionId: id,
    windowId: "0x2",
    title: "  Gmail\n Inbox ",
    wmClass: "Brave-browser",
    pid: 1234,
  });
  assert.equal(response.status, 200);
  const expected = { id: "0x2", title: "Gmail Inbox", wmClass: "Brave-browser", pid: 1234 };
  const current = await viewer.view();
  assert.deepEqual(current.activeWindow, expected);
  assert.deepEqual(current.sessions.find((s) => s.id === id).activeWindow, expected);
});

test("panic stops the agent, locks the gate and SSE/health expose panic state", async () => {
  const viewer = api(await start(16331, { HOST_MODE: "1" }));
  const id = await viewer.join("Claude");
  await viewer.call("/api/follow", { id });
  const gate = await viewer.call(`/api/gate?session=${id}`);
  assert.equal(gate.go, true);
  const before = await viewer.view();
  assert.equal(before.hostMode, true);
  assert.equal(before.humanActive, false);
  assert.equal(before.panicActive, false);
  assert.equal(before.strictness, "strict");
  const healthBefore = await viewer.call("/api/health");
  assert.equal(healthBefore.status, 200);
  assert.equal(healthBefore.hostMode, true);
  assert.equal(healthBefore.humanActive, false);
  assert.equal(healthBefore.panicActive, false);
  assert.equal(healthBefore.strictness, "strict");

  const panicked = await viewer.call("/api/panic", { reason: "Stop button" });
  assert.equal(panicked.status, 200);
  assert.equal(panicked.ok, true);
  assert.equal(panicked.mode, "watch");
  assert.equal(panicked.panicActive, true);
  assert.equal(panicked.reason, "Stop button");

  const view = await viewer.view();
  assert.equal(view.mode, "watch");
  assert.equal(view.panicActive, true);
  assert.equal(view.panicReason, "Stop button");
  assert.equal(view.activity[0].text, "Pressed Stop: Stop button");
  assert.equal(view.activity[0].panic, true);
  const health = await viewer.call("/api/health");
  assert.equal(health.panicActive, true);
  assert.equal(health.panicReason, "Stop button");

  const pausedGate = await viewer.call(`/api/gate?session=${id}`);
  assert.equal(pausedGate.go, false);
  assert.equal(pausedGate.panicActive, true);
  assert.equal(pausedGate.panicReason, "Stop button");
  assert.notEqual(pausedGate.leaseToken, gate.leaseToken);

  const resumed = await viewer.call("/api/human-active", { active: false });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.panicActive, false);
  const after = await viewer.view();
  assert.equal(after.panicActive, false);
  assert.equal(after.humanActive, false);
  assert.equal((await viewer.call(`/api/gate?session=${id}`)).go, true);
  await viewer.call("/api/session/end", { id });
});

test("human-active locks the gate, rotates the lease and clears on hand back or explicit control", async () => {
  const viewer = api(await start(16332, { HOST_MODE: "1" }));
  const id = await viewer.join("Claude");
  await viewer.call("/api/follow", { id });
  const lease = await viewer.call("/api/control/lease", { sessionId: id });
  assert.equal(lease.ok, true);

  const took = await viewer.call("/api/human-active", { active: true, reason: "physical mouse" });
  assert.equal(took.status, 200);
  assert.equal(took.ok, true);
  assert.equal(took.humanActive, true);
  assert.equal(took.humanReason, "physical mouse");
  const view = await viewer.view();
  assert.equal(view.humanActive, true);
  assert.equal(view.humanReason, "physical mouse");
  assert.equal(view.hostState, "human_active");
  const health = await viewer.call("/api/health");
  assert.equal(health.humanActive, true);
  assert.equal(health.humanReason, "physical mouse");

  const gate = await viewer.call(`/api/gate?session=${id}`);
  assert.equal(gate.go, false);
  assert.equal(gate.locked, true);
  assert.equal(gate.humanActive, true);
  assert.equal(gate.humanReason, "physical mouse");
  assert.notEqual(gate.leaseToken, lease.leaseToken);

  const resumed = await viewer.call("/api/human-active", { active: false });
  assert.equal(resumed.humanActive, false);
  assert.equal((await viewer.view()).humanActive, false);
  assert.equal((await viewer.call(`/api/gate?session=${id}`)).go, true);

  await viewer.call("/api/human-active", { active: true, reason: "typing" });
  assert.equal((await viewer.view()).humanActive, true);
  await viewer.call("/api/mode", { mode: "auto" });
  assert.equal((await viewer.view()).humanActive, false);

  await viewer.call("/api/human-active", { active: true, reason: "dragging" });
  assert.equal((await viewer.call("/api/control/lease", { sessionId: id })).ok, true);
  assert.equal((await viewer.view()).humanActive, false);
  await viewer.call("/api/session/end", { id });
});

test("host-stream relays frames only when host mode is enabled", async (t) => {
  await start(16333, { HOST_MODE: "1" });
  const open = (url) => new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
  const a = await open("ws://127.0.0.1:16333/host-stream");
  const b = await open("ws://127.0.0.1:16333/host-stream");
  t.after(() => { a.terminate(); b.terminate(); });
  const got = [];
  b.on("message", (data) => got.push(String(data)));
  const frame = JSON.stringify({ type: "host.frame", seq: 1, width: 640, height: 480 });
  a.send(frame);
  for (let i = 0; i < 100 && !got.length; i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(JSON.parse(got[0]), { type: "host.frame", seq: 1, width: 640, height: 480 });

  await start(16334);
  const refused = await new Promise((resolve) => {
    const ws = new WebSocket("ws://127.0.0.1:16334/host-stream");
    ws.once("open", () => { ws.terminate(); resolve("open"); });
    ws.once("error", () => resolve("error"));
    ws.once("close", () => resolve("closed"));
  });
  assert.notEqual(refused, "open");
});

test("resuming after Stop clears the desktop driver's panic lock before unlocking the lease", async (t) => {
  const net = await import("node:net");
  const os = await import("node:os");
  const fsp = await import("node:fs/promises");
  const pathMod = await import("node:path");
  const dir = await fsp.mkdtemp(pathMod.join(os.tmpdir(), "ra-drv-"));
  const sock = pathMod.join(dir, "desktop.sock");
  const calls = [];
  let panicLocked = false;
  const fake = net.createServer((conn) => {
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) !== -1) {
        const msg = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        calls.push({ method: msg.method, params: msg.params });
        let reply = { jsonrpc: "2.0", id: msg.id, result: { ok: true } };
        if (msg.method === "panic") panicLocked = true;
        if (msg.method === "clear_human_active" && msg.params?.clearPanic) panicLocked = false;
        if (msg.method === "lease_set" && msg.params?.locked === false && panicLocked) {
          reply = { jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "control_locked", data: { code: "control_locked" } } };
        }
        conn.write(`${JSON.stringify(reply)}\n`);
      }
    });
  });
  await new Promise((r) => fake.listen(sock, r));
  t.after(async () => { fake.close(); await fsp.rm(dir, { recursive: true, force: true }); });

  const viewer = api(await start(16339, { RIDEALONG_DESKTOP_SOCK: sock }));
  const id = await viewer.join("Claude");
  await viewer.call("/api/follow", { id });
  await viewer.call("/api/panic", { reason: "Stop button" });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(panicLocked, true);

  await viewer.call("/api/mode", { mode: "auto" });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(panicLocked, false, "driver panic lock must be cleared on resume");
  const methods = calls.map((c) => c.method);
  const clearAt = methods.lastIndexOf("clear_human_active");
  const unlockAt = calls.findLastIndex((c) => c.method === "lease_set" && c.params?.locked === false);
  assert.ok(clearAt !== -1, `expected clear_human_active, got ${methods.join(",")}`);
  assert.ok(unlockAt > clearAt, "lease unlock must follow the panic clear");
  await viewer.call("/api/session/end", { id });
});

test("presence defaults to full in container, minimal in host, and honors RIDEALONG_PRESENCE", async (t) => {
  const full = api(await start(16341));
  assert.equal((await full.call("/api/health")).presence, "full");
  const minimal = api(await start(16342, { RIDEALONG_PRESENCE: "minimal" }));
  assert.equal((await minimal.call("/api/health")).presence, "minimal");
  const host = api(await start(16343, { HOST_MODE: "1" }));
  assert.equal((await host.call("/api/health")).presence, "minimal");
});

test("the viewer ships the portrait fit toggle and pure fit helpers", async () => {
  const html = await raw(base, "/");
  assert.equal(html.status, 200);
  assert.match(html.text, /id="fit-toggle"/);
  assert.match(html.text, /aria-label="Switch to fill-height view"/);
  const css = await raw(base, "/style.css");
  assert.match(css.text, /body\[data-screen-fit="height"\] #screen > div/);
  const helper = await raw(base, "/screen-fit.js");
  assert.equal(helper.status, 200);
  assert.match(helper.text, /export function nextScreenFit/);
});
