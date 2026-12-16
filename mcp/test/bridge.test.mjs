// Drives the real bridge over stdio, with a fake Playwright, viewer and browser.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { createInterface } from "node:readline";
import { after, test } from "node:test";

const BRIDGE = new URL("../ridealong-mcp.mjs", import.meta.url).pathname;
const FAKE = new URL("./fake-playwright.mjs", import.meta.url).pathname;
const TARGET = "ABCDEF0123456789ABCDEF0123456789";

const bridges = [];
const servers = [];
after(() => { bridges.forEach((b) => b.kill()); servers.forEach((s) => s.close()); });

// Each bridge gets its own fake viewer and debugging port, which record every request.
// With env.FAKE_BROWSER set, the debugging port reflects the fake browser's shared pages.
const startBridge = async (env = {}, cwd, routes = {}, hooks = {}) => {
  const browser = () => JSON.parse(fs.readFileSync(env.FAKE_BROWSER, "utf8"));
  const edit = (f) => { const b = browser(); f(b); fs.writeFileSync(env.FAKE_BROWSER, JSON.stringify(b)); };
  const seen = [];
  let handovers = 0;
  let nextSession = 0;
  let known = new Set();
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", async () => {
      const path = req.url.split("?")[0];
      seen.push({ path, query: req.url.split("?")[1], body: body ? JSON.parse(body) : null });
      const send = (o) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
      if (path === "/api/session") {
        const id = `s${++nextSession}`;
        known.add(id);
        return send({ id, label: seen.at(-1).body.label || "Claude" });
      }
      if (path === "/api/session/beat" && !known.has(seen.at(-1).body.id)) { res.writeHead(404); return res.end("{}"); }
      if (routes[path]) return send(await routes[path](seen.at(-1)));
      if (path === "/api/gate") return send({ go: true });
      if (path === "/api/activity") return send(env.FAKE_FRONT === "no" ? { front: false } : {});
      if (env.FAKE_WINDOWS && path === "/json/version") return send({ webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/browser/x` });
      if (path === "/api/handover") return send({ id: "h" + ++handovers });
      if (path === "/api/handover/wait") return send({ done: true, blocked: hooks.block });
      if (path === "/api/rules") return send({ hosts: hooks.rules ?? [] });
      if (env.FAKE_BROWSER && path === "/json/list") return send(browser().pages.map((p) => ({ id: p.id, type: "page", url: p.url, webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/page/${p.id}` })));
      if (env.FAKE_BROWSER && path.startsWith("/json/close/")) return send(edit((b) => { b.pages = b.pages.filter((p) => p.id !== path.split("/").pop()); }));
      if (env.FAKE_BROWSER && path === "/json/new") return send(edit((b) => b.pages.push({ id: `NEW${b.next++}`, url: "about:blank" })));
      if (path === "/json/list") return send(hooks.pages ?? [TARGET, "OTHER", ...seen.filter((x) => x.path === "/api/session/target").map((x) => x.body.target)].map((id) => ({ id, type: "page" })));
      send({});
    });
  });
  // With env.FAKE_WINDOWS, the fake browser also takes browser-level CDP over a
  // WebSocket, like Brave's browser endpoint, and records what was asked.
  const created = [];
  const reloads = [];
  const cdpCalls = [];
  if (env.FAKE_WINDOWS) {
    server.on("upgrade", (req, socket) => {
      const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      socket.on("error", () => {});
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      const reply = (o) => {
        if (socket.destroyed) return;
        const data = Buffer.from(JSON.stringify(o));
        let head;
        if (data.length < 126) head = [0x81, data.length];
        else if (data.length < 65536) head = [0x81, 126, data.length >> 8, data.length & 255];
        else head = [0x81, 127, 0, 0, 0, 0, data.length >>> 24, (data.length >>> 16) & 255, (data.length >>> 8) & 255, data.length & 255];
        socket.write(Buffer.concat([Buffer.from(head), data]));
      };
      const sessions = new Map();
      let sessionN = 0;
      let pending = Buffer.alloc(0);
      // Like the fake Playwright child: other sessions change the browser right
      // after a target list is read, so the index read is stale when used.
      const takeRace = () => {
        if (!env.FAKE_BROWSER || !fs.existsSync(`${env.FAKE_BROWSER}.race`)) return null;
        const r = JSON.parse(fs.readFileSync(`${env.FAKE_BROWSER}.race`, "utf8"));
        if (!r.times || (r.kind !== "insert" && r.kind !== "remove")) return null;
        r.times -= 1;
        fs.writeFileSync(`${env.FAKE_BROWSER}.race`, JSON.stringify(r));
        return r.kind;
      };
      const onMessage = ({ id, method, params = {}, sessionId }) => {
        cdpCalls.push(method);
        if (method === "Target.getTargets") {
          const targetInfos = env.FAKE_BROWSER
            ? browser().pages.map((p) => ({ targetId: p.id, type: "page", url: p.url, openerId: p.opener }))
            : [];
          const raceKind = takeRace();
          if (raceKind === "insert") edit((b) => { b.pages.unshift({ id: `ABCDEF0123456789ABCDEF01${(b.next++).toString(16).toUpperCase().padStart(8, "0")}`, url: `https://foreign.test/${b.next}` }); });
          if (raceKind === "remove") edit((b) => { b.pages.splice(b.pages.findIndex((p) => p.url.startsWith("https://foreign.test/")), 1); });
          return reply({ id, result: { targetInfos } });
        }
        if (method === "Target.setDiscoverTargets") return reply({ id, result: {} });
        if (method === "Target.attachToTarget") {
          const sid = `S${++sessionN}`;
          sessions.set(sid, params.targetId);
          reply({ id, result: { sessionId: sid } });
          const frameId = params.targetId;
          reply({ method: "Runtime.executionContextCreated", sessionId: sid, params: { context: { id: `${sid}:main`, name: "", auxData: { isDefault: true, type: "default", frameId } } } });
          reply({ method: "Runtime.executionContextCreated", sessionId: sid, params: { context: { id: `${sid}:util`, name: "__playwright_utility_world_test", auxData: { isDefault: false, type: "isolated", frameId } } } });
          return;
        }
        if (method === "Target.detachFromTarget") {
          sessions.delete(params.sessionId);
          return reply({ id, result: {} });
        }
        if (method === "Runtime.enable") return reply({ id, result: {} });
        if (method === "Runtime.evaluate") {
          const done = () => reply({ id, result: { result: { type: "undefined" } } });
          if (env.FAKE_CDP_EVAL_DELAY) setTimeout(done, Number(env.FAKE_CDP_EVAL_DELAY));
          else done();
          return;
        }
        if (method === "Page.reload") {
          reloads.push(sessions.get(sessionId) ?? req.url.split("/").pop());
          fs.writeFileSync(`${env.FAKE_BROWSER}.reloaded`, "");
          return reply({ id, result: {} });
        }
        if (method === "Browser.getWindowForTarget") return reply({ id, result: { windowId: 1, bounds: { left: 0, top: 0, width: 1920, height: 1080 } } });
        if (method === "Target.createTarget") {
          created.push(params);
          let targetId;
          const add = () => edit((b) => { targetId ??= `${(b.next++).toString(16).toUpperCase()}`.padStart(32, "F"); b.pages.push({ id: targetId, url: params.url }); });
          if (env.FAKE_WINDOWS === "late") {
            // Playwright hears about the page a moment later.
            targetId = `${(500 + created.length).toString(16).toUpperCase()}`.padStart(32, "E");
            setTimeout(add, 150);
          } else add();
          reply({ id, result: { targetId } });
        }
      };
      socket.on("data", (chunk) => {
        pending = Buffer.concat([pending, chunk]);
        for (;;) {
          if (pending.length < 2) return;
          const opcode = pending[0] & 0x0f;
          const masked = (pending[1] & 0x80) !== 0;
          let len = pending[1] & 0x7f;
          let at = 2;
          if (len === 126) {
            if (pending.length < 4) return;
            len = pending.readUInt16BE(2);
            at = 4;
          } else if (len === 127) {
            if (pending.length < 10) return;
            len = Number(pending.readBigUInt64BE(2));
            at = 10;
          }
          const maskAt = at;
          if (masked) at += 4;
          if (pending.length < at + len) return;
          const payload = pending.subarray(at, at + len);
          const data = masked ? Buffer.from(payload.map((b, i) => b ^ pending[maskAt + (i % 4)])) : Buffer.from(payload);
          pending = pending.subarray(at + len);
          if (opcode === 1) {
            try { onMessage(JSON.parse(data.toString())); } catch { /* ignore malformed */ }
          } else if (opcode === 8) {
            socket.end();
          }
        }
      });
    });
  }
  servers.push(server);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const child = spawn(process.execPath, [BRIDGE, "--agent", "Claude", "--", process.execPath, FAKE], {
    env: { PATH: process.env.PATH, RIDEALONG_VIEWER: base, RIDEALONG_CDP: base, ...env },
    stdio: ["pipe", "pipe", "pipe"],
    cwd,
  });
  bridges.push(child);
  const calls = [];
  createInterface({ input: child.stderr }).on("line", (l) => { try { calls.push(JSON.parse(l)); } catch { /* not ours */ } });
  const waiting = new Map();
  createInterface({ input: child.stdout }).on("line", (l) => {
    const msg = JSON.parse(l);
    waiting.get(msg.id)?.(msg);
  });
  let id = 0;
  const call = (name, args = {}) => new Promise((resolve) => {
    waiting.set(++id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) + "\n");
  });
  const request = (method, params) => new Promise((resolve) => {
    waiting.set(++id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const count = (path) => seen.filter((x) => x.path === path).length;
  const end = () => child.stdin.end();
  const restartViewer = () => { known = new Set(); };
  const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  const lastId = () => id;
  return { call, request, notify, lastId, calls, seen, count, end, created, reloads, cdpCalls, restartViewer, child };
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const texts = (answer) => answer.result.content.map((c) => c.text);

test("an idle session gives back its tab and joins again on the next call", async () => {
  const bridge = await startBridge({ RIDEALONG_IDLE_RELEASE_MIN: "0.01" }); // 600 ms
  assert.deepEqual(texts(await bridge.call("browser_navigate", { url: "https://example.com" })), ["did browser_navigate"]);
  const first = bridge.seen.find((x) => x.path === "/api/session/target")?.body.id;
  assert.ok(first);
  await sleep(1200);
  // Its own tab, by id, and nobody else's.
  assert.deepEqual(bridge.seen.filter((x) => x.path.startsWith("/json/close/")).map((x) => x.path), [`/json/close/${TARGET}`]);
  assert.deepEqual(bridge.seen.filter((x) => x.path === "/api/session/end").map((x) => x.body.id), [first]);
  await sleep(200);
  assert.equal(bridge.count("/api/session"), 1, "released sessions don't rejoin on their own");

  const again = await bridge.call("browser_snapshot");
  const [note, answer] = texts(again);
  assert.match(note, /closed your old tab after 0\.01 idle minutes/);
  assert.equal(answer, "did browser_snapshot");
  assert.equal(bridge.count("/api/session"), 2);
  assert.equal(bridge.calls.filter((c) => c.call === "browser_tabs" && c.action === "new").length, 2);
  // The note comes once.
  assert.deepEqual(texts(await bridge.call("browser_snapshot")), ["did browser_snapshot"]);
});

test("a restarted viewer gets the session back with its label, status and tab", async () => {
  const bridge = await startBridge({ RIDEALONG_BEAT_MS: "100" });
  await bridge.call("browser_navigate", { url: "https://example.com" });
  assert.equal(bridge.count("/api/session"), 1);
  bridge.restartViewer();
  await sleep(500);
  const joins = bridge.seen.filter((x) => x.path === "/api/session");
  assert.equal(joins.length, 2);
  assert.equal(joins[0].body.label, undefined, "the first join asks for no label");
  assert.equal(joins[1].body.label, "Claude");
  assert.ok(joins[1].body.text, "the last status comes along");
  assert.equal(joins[1].body.target, TARGET);
});

test("a lost tab gets a one-line notice on the next answer", async () => {
  const hooks = {};
  const bridge = await startBridge({}, undefined, {}, hooks);
  await bridge.call("browser_navigate", { url: "https://example.com" });
  hooks.pages = [{ id: "OTHER", type: "page" }]; // Brave restarted
  const [note, answer] = texts(await bridge.call("browser_snapshot"));
  assert.match(note, /Your tab was closed .*navigate again/);
  assert.equal(answer, "did browser_snapshot");
  hooks.pages = undefined; // the new tab exists
  assert.deepEqual(texts(await bridge.call("browser_snapshot")), ["did browser_snapshot"]);
});

test("run_code names the sites with rules", async () => {
  const bridge = await startBridge({}, undefined, {}, { rules: ["secure.example", "bank.example"] });
  const [text] = texts(await bridge.call("browser_run_code_unsafe", { code: "x" }));
  assert.match(text, /every site/);
  assert.match(text, /secure\.example, bank\.example/);
});

test("a block is remembered for the session and host, without asking again", async () => {
  const bridge = await startBridge({}, undefined, {}, { rules: ["secure.example"], block: true });
  const first = texts(await bridge.call("browser_click", { target: "e1" }));
  assert.match(first[0], /human blocked this on secure\.example/);
  assert.equal(bridge.count("/api/handover"), 1);
  const second = texts(await bridge.call("browser_click", { target: "e1" }));
  assert.match(second[0], /human blocked this on secure\.example/);
  assert.equal(bridge.count("/api/handover"), 1, "no second question");
});

test("a session isn't released while a call is still running", async () => {
  const bridge = await startBridge({ RIDEALONG_IDLE_RELEASE_MIN: "0.01" });
  await bridge.call("browser_navigate", { url: "https://example.com" });
  await bridge.call("browser_wait_for", { time: 1.5 });
  assert.equal(bridge.count("/api/session/end"), 0);
  assert.equal(bridge.seen.filter((x) => x.path.startsWith("/json/close/")).length, 0);
});

test("0 turns the release off", async () => {
  const bridge = await startBridge({ RIDEALONG_IDLE_RELEASE_MIN: "0" });
  await bridge.call("browser_navigate", { url: "https://example.com" });
  await sleep(800);
  assert.equal(bridge.count("/api/session/end"), 0);
});

test("saved files point into the shared folder, whatever the client's root", async () => {
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-files-"));
  after(() => fs.rmSync(shared, { recursive: true, force: true }));
  fs.writeFileSync(path.join(shared, "page.yml"), "");
  const bridge = await startBridge({}, shared);
  const [text] = texts(await bridge.call("browser_snapshot", { saved: "page.yml" }));
  const file = path.join(fs.realpathSync(shared), "page.yml");
  assert.equal(text, `- [Snapshot](${file})\nSaved to "${file}"`);
});

// On Windows the folder has a fixed path in the container, and agents only use theirs.
test("a Windows host's paths go in and come out translated", async () => {
  const shared = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-files-")));
  after(() => fs.rmSync(shared, { recursive: true, force: true }));
  fs.writeFileSync(path.join(shared, "page.yml"), "");
  const host = "C:\\Users\\Me Too\\ridealong-files";
  const bridge = await startBridge({ RIDEALONG_FILES: shared, RIDEALONG_FILES_HOST: host }, shared);
  const [text] = texts(await bridge.call("browser_snapshot", { saved: "page.yml" }));
  assert.equal(text, `- [Snapshot](${host}\\page.yml)\nSaved to "${host}\\page.yml"`);
  await bridge.call("browser_file_upload", { paths: [`${host}\\a.txt`, "c:/users/me too/ridealong-files/sub/b.txt", "D:\\elsewhere.txt"] });
  await bridge.call("browser_take_screenshot", { filename: `${host}\\shot.png` });
  assert.deepEqual(bridge.calls.find((c) => c.call === "browser_file_upload").paths,
    [`${shared}/a.txt`, `${shared}/sub/b.txt`, "D:\\elsewhere.txt"]);
  assert.equal(bridge.calls.find((c) => c.call === "browser_take_screenshot").filename, `${shared}/shot.png`);
});

test("a URL that happens to contain the folder's path stays as it is", async () => {
  const shared = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-files-")));
  after(() => fs.rmSync(shared, { recursive: true, force: true }));
  fs.writeFileSync(path.join(shared, "none.yml"), "");
  const bridge = await startBridge({ RIDEALONG_FILES: shared, RIDEALONG_FILES_HOST: "/Users/me/ridealong-files" }, shared);
  const [text] = texts(await bridge.call("browser_navigate", { url: `https://example.com${shared}/x` }));
  assert.equal(text, "did browser_navigate");
  assert.equal((await bridge.call("browser_snapshot", { saved: "none.yml" })).result.content[0].text,
    "- [Snapshot](/Users/me/ridealong-files/none.yml)\nSaved to \"/Users/me/ridealong-files/none.yml\"");
});

test("the instructions name the host's folder and how to reach the host", async () => {
  const shared = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-files-")));
  after(() => fs.rmSync(shared, { recursive: true, force: true }));
  const bridge = await startBridge({ RIDEALONG_FILES: shared, RIDEALONG_FILES_HOST: "C:\\Users\\me\\ridealong-files", RIDEALONG_HOST_OS: "win32" }, shared);
  const init = await bridge.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  assert.match(init.result.instructions, /shares only C:\\Users\\me\\ridealong-files with you/);
  assert.match(init.result.instructions, /not the user's computer\. To open a server running on their computer, use host\.docker\.internal/);
});

// Two sessions in one fake browser: the same state file stands for the shared Brave.
const twoSessions = async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-browser-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const FAKE_BROWSER = path.join(dir, "browser.json");
  fs.writeFileSync(FAKE_BROWSER, JSON.stringify({ pages: [], next: 0 }));
  const a = await startBridge({ FAKE_BROWSER });
  const b = await startBridge({ FAKE_BROWSER });
  const urls = () => JSON.parse(fs.readFileSync(FAKE_BROWSER, "utf8")).pages.map((p) => p.url);
  return { a, b, urls };
};

test("new, close, navigate stays in the session's own tabs", async () => {
  const { a, b, urls } = await twoSessions();
  await a.call("browser_navigate", { url: "https://a.test/1" });
  await b.call("browser_navigate", { url: "https://b.test/1" });
  await a.call("browser_tabs", { action: "new", url: "https://a.test/2" });
  await a.call("browser_tabs", { action: "close" });
  // Playwright's current page is now b's. The next call must not land there.
  await a.call("browser_navigate", { url: "https://a.test/3" });
  assert.deepEqual(urls(), ["https://a.test/3", "https://b.test/1"]);
  await b.call("browser_navigate", { url: "https://b.test/2" });
  assert.deepEqual(urls(), ["https://a.test/3", "https://b.test/2"]);
});

test("closing one of two tabs moves on to the other one", async () => {
  const { a, b, urls } = await twoSessions();
  await a.call("browser_navigate", { url: "https://a.test/1" });
  await b.call("browser_navigate", { url: "https://b.test/1" });
  await a.call("browser_tabs", { action: "new", url: "https://a.test/2" });
  await a.call("browser_tabs", { action: "close", index: 1 });
  await a.call("browser_navigate", { url: "https://a.test/3" });
  assert.deepEqual(urls(), ["https://a.test/3", "https://b.test/1"]);
});

test("closing the last tab makes the next call open a new one", async () => {
  const { a, b, urls } = await twoSessions();
  await a.call("browser_navigate", { url: "https://a.test/1" });
  await b.call("browser_navigate", { url: "https://b.test/1" });
  await a.call("browser_tabs", { action: "close" });
  await a.call("browser_navigate", { url: "https://a.test/2" });
  assert.deepEqual(urls().sort(), ["https://a.test/2", "https://b.test/1"]);
});

test("ending a session closes its own tabs, not the current one", async () => {
  const { a, b, urls } = await twoSessions();
  await a.call("browser_navigate", { url: "https://a.test/1" });
  await b.call("browser_navigate", { url: "https://b.test/1" });
  await a.call("browser_tabs", { action: "new", url: "https://a.test/2" });
  // Playwright's current page is b's when a ends.
  await a.call("browser_tabs", { action: "select", index: 1 });
  a.end();
  await sleep(1200);
  assert.deepEqual(urls(), ["https://b.test/1"]);
});

test("browser_close closes all of the session's tabs by id", async () => {
  const { a, b, urls } = await twoSessions();
  await a.call("browser_navigate", { url: "https://a.test/1" });
  await b.call("browser_navigate", { url: "https://b.test/1" });
  await a.call("browser_tabs", { action: "new", url: "https://a.test/2" });
  await a.call("browser_close");
  assert.deepEqual(urls(), ["https://b.test/1"]);
});

const listed = (answer) => texts(answer).join("\n").split("\n").filter((l) => /^- \d+:/.test(l));

test("the tab list shows only the session's own tabs, numbered from 0", async () => {
  const { a, b } = await twoSessions();
  await a.call("browser_navigate", { url: "https://a.test/1" });
  await b.call("browser_navigate", { url: "https://b.test/1" });
  await a.call("browser_tabs", { action: "new", url: "https://a.test/2" });
  await b.call("browser_tabs", { action: "new", url: "https://b.test/2" });
  assert.deepEqual(listed(await a.call("browser_tabs", { action: "list" })), [
    "- 0: [](https://a.test/1)",
    "- 1: (current) [](https://a.test/2)",
  ]);
  // Every other answer with the block is rewritten too.
  const nav = await a.call("browser_navigate", { url: "https://a.test/3" });
  assert.deepEqual(listed(nav), ["- 0: [](https://a.test/1)", "- 1: (current) [](https://a.test/3)"]);
  assert.match(texts(nav).join("\n"), /### Open tabs/);
  assert.deepEqual(listed(await b.call("browser_tabs", { action: "list" })), [
    "- 0: [](https://b.test/1)",
    "- 1: (current) [](https://b.test/2)",
  ]);
});

test("select and close take the session's own index, and refuse one it doesn't have", async () => {
  const { a, b, urls } = await twoSessions();
  await a.call("browser_navigate", { url: "https://a.test/1" });
  await b.call("browser_navigate", { url: "https://b.test/1" });
  await a.call("browser_tabs", { action: "new", url: "https://a.test/2" });
  // b opens tabs too, so a's tabs are 0, 2 and 4 in the browser but 0, 1, 2 for a.
  await b.call("browser_tabs", { action: "new", url: "https://b.test/2" });
  await a.call("browser_tabs", { action: "new", url: "https://a.test/3" });
  const picked = await a.call("browser_tabs", { action: "select", index: 1 });
  assert.deepEqual(listed(picked), [
    "- 0: [](https://a.test/1)",
    "- 1: (current) [](https://a.test/2)",
    "- 2: [](https://a.test/3)",
  ]);
  await a.call("browser_navigate", { url: "https://a.test/2b" });
  assert.ok(urls().includes("https://a.test/2b"));
  assert.ok(urls().includes("https://b.test/1") && urls().includes("https://b.test/2"));

  for (const index of [3, 5, -1]) {
    const refused = await a.call("browser_tabs", { action: "close", index });
    assert.match(texts(refused)[0], /isn't one of your tabs.*numbered 0 to 2/);
  }
  assert.equal(urls().length, 5, "a refused close closes nothing");

  const closed = await a.call("browser_tabs", { action: "close", index: 0 });
  assert.deepEqual(listed(closed), ["- 0: (current) [](https://a.test/2b)", "- 1: [](https://a.test/3)"]);
  assert.ok(!urls().includes("https://a.test/1"));
  assert.ok(urls().includes("https://b.test/1") && urls().includes("https://b.test/2"));
});

test("a page opened by the session's page belongs to it and closes with it", async () => {
  const { a, b, urls } = await twoSessions();
  await a.call("browser_navigate", { url: "https://a.test/1" });
  await b.call("browser_navigate", { url: "https://b.test/1" });
  const clicked = await a.call("browser_click", { element: "link", popup: "https://a.test/popup" });
  assert.deepEqual(listed(clicked), ["- 0: (current) [](https://a.test/1)", "- 1: [](https://a.test/popup)"]);
  // b's page opening a popup doesn't give it to a.
  await b.call("browser_click", { element: "link", popup: "https://b.test/popup" });
  assert.equal(listed(await a.call("browser_tabs", { action: "list" })).length, 2);
  a.end();
  await sleep(1200);
  assert.deepEqual(urls().sort(), ["https://b.test/1", "https://b.test/popup"]);
});

test("browser_tabs new doesn't leave the wrapper's blank tab behind", async () => {
  const { a, urls } = await twoSessions();
  // The agent's first call is browser_tabs new: the blank tab the wrapper claimed was never used.
  const opened = await a.call("browser_tabs", { action: "new", url: "https://a.test/1" });
  assert.deepEqual(urls(), ["https://a.test/1"]);
  assert.deepEqual(listed(opened), ["- 0: (current) [](https://a.test/1)"]);
  // A tab that was used stays.
  await a.call("browser_navigate", { url: "https://a.test/2" });
  await a.call("browser_tabs", { action: "new", url: "https://a.test/3" });
  assert.deepEqual(urls(), ["https://a.test/2", "https://a.test/3"]);
});

test("sessions that open tabs at the same moment each keep their own", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-browser-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const FAKE_BROWSER = path.join(dir, "browser.json");
  fs.writeFileSync(FAKE_BROWSER, JSON.stringify({ pages: [], next: 0 }));
  // One viewer for all, which refuses a tab a second session asks for.
  const owners = new Map();
  const viewer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const p = req.url.split("?")[0];
      const b = body ? JSON.parse(body) : {};
      const send = (code, o) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
      if (p === "/api/session") return send(200, { id: String(owners.size + 1 + Math.random()), label: "Claude" });
      if (p === "/api/gate") return send(200, { go: true });
      if (p === "/api/session/target") {
        if (owners.has(b.target) && owners.get(b.target) !== b.id) return send(409, { taken: true });
        owners.set(b.target, b.id);
      }
      send(200, { hosts: [] });
    });
  });
  servers.push(viewer);
  await new Promise((r) => viewer.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${viewer.address().port}`;
  // Takes the same lock as the fakes, so a close can't be undone by a stale write.
  const cdp = http.createServer(async (req, res) => {
    for (;;) {
      try { fs.closeSync(fs.openSync(`${FAKE_BROWSER}.lock`, "wx")); break; } catch (e) {
        if (e.code !== "EEXIST") return res.end("{}");
        await sleep(2);
      }
    }
    const state = JSON.parse(fs.readFileSync(FAKE_BROWSER, "utf8"));
    if (req.url.startsWith("/json/close/")) {
      state.pages = state.pages.filter((p) => p.id !== req.url.split("/").pop());
      fs.writeFileSync(`${FAKE_BROWSER}.cdp`, JSON.stringify(state));
      fs.renameSync(`${FAKE_BROWSER}.cdp`, FAKE_BROWSER);
    }
    fs.rmSync(`${FAKE_BROWSER}.lock`, { force: true });
    const pages = state.pages.map((p) => ({ id: p.id, type: "page", url: p.url }));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(req.url.startsWith("/json/list") ? pages : {}));
  });
  servers.push(cdp);
  await new Promise((r) => cdp.listen(0, "127.0.0.1", r));
  const cdpBase = `http://127.0.0.1:${cdp.address().port}`;
  const start = async () => {
    const child = spawn(process.execPath, [BRIDGE, "--agent", "Claude", "--", process.execPath, FAKE], {
      env: { PATH: process.env.PATH, RIDEALONG_VIEWER: base, RIDEALONG_CDP: cdpBase, FAKE_BROWSER },
      stdio: ["pipe", "pipe", "pipe"],
    });
    bridges.push(child);
    const waiting = new Map();
    createInterface({ input: child.stdout }).on("line", (l) => { const m = JSON.parse(l); waiting.get(m.id)?.(m); });
    return (name, args) => new Promise((resolve) => {
      waiting.set(1, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) + "\n");
    });
  };
  const calls = await Promise.all([1, 2, 3, 4, 5].map(start));
  await Promise.all(calls.map((c, i) => c("browser_tabs", { action: "new", url: `https://s${i}.test/` })));
  const open = () => JSON.parse(fs.readFileSync(FAKE_BROWSER, "utf8")).pages;
  assert.equal(new Set(owners.values()).size, 5, "five sessions, five owners");
  assert.deepEqual(open().map((p) => p.url).sort(), [0, 1, 2, 3, 4].map((i) => `https://s${i}.test/`), "no blank tab left over");
  for (const { id } of open()) assert.ok(owners.has(id), "every open tab has an owner");
  assert.equal(new Set(open().map((p) => owners.get(p.id))).size, 5, "no tab shared");
  await Promise.all(calls.map((c, i) => c("browser_navigate", { url: `https://n${i}.test/` })));
  const urls = JSON.parse(fs.readFileSync(FAKE_BROWSER, "utf8")).pages.map((p) => p.url).sort();
  assert.deepEqual(urls, [0, 1, 2, 3, 4].map((i) => `https://n${i}.test/`));
});

test("the answers to select, new and close list only the session's own tabs", async () => {
  const { a, b } = await twoSessions();
  await a.call("browser_navigate", { url: "https://a.test/1" });
  await b.call("browser_navigate", { url: "https://b.test/1" });
  const made = await a.call("browser_tabs", { action: "new", url: "https://a.test/2" });
  assert.deepEqual(listed(made), ["- 0: [](https://a.test/1)", "- 1: (current) [](https://a.test/2)"]);
  const closed = await a.call("browser_tabs", { action: "close", index: 1 });
  assert.deepEqual(listed(closed), ["- 0: (current) [](https://a.test/1)"]);
  assert.ok(!texts(closed).join("\n").includes("b.test"));
  // Closing the last one: nothing of b's may show up either.
  const last = await a.call("browser_tabs", { action: "close", index: 0 });
  assert.deepEqual(listed(last), []);
  assert.ok(!texts(last).join("\n").includes("b.test"));
});

test("each session's tabs open in a window of their own", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-browser-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const FAKE_BROWSER = path.join(dir, "browser.json");
  fs.writeFileSync(FAKE_BROWSER, JSON.stringify({ pages: [{ id: "ABCDEF0123456789ABCDEF0123456789", url: "about:blank" }], next: 1 }));
  const pages = () => JSON.parse(fs.readFileSync(FAKE_BROWSER, "utf8")).pages;
  const a = await startBridge({ FAKE_BROWSER, FAKE_WINDOWS: "1" });
  const b = await startBridge({ FAKE_BROWSER, FAKE_WINDOWS: "late" });
  await a.call("browser_navigate", { url: "https://a.test/1" });
  await b.call("browser_navigate", { url: "https://b.test/1" });
  // One new window each, sized like the existing one, and not pulled to the front.
  assert.equal(a.created.length, 1);
  assert.deepEqual(a.created[0], { url: "about:blank", newWindow: true, background: true, left: 0, top: 0, width: 1920, height: 1080 });
  assert.equal(b.created.length, 1);
  assert.equal(a.calls.filter((c) => c.call === "browser_tabs" && c.action === "new").length, 0, "no tab in a shared window");
  assert.deepEqual(pages().filter((p) => p.url.startsWith("https://")).map((p) => p.url).sort(), ["https://a.test/1", "https://b.test/1"]);
  // The viewer hears the window's target as the session's tab.
  assert.equal(a.seen.filter((x) => x.path === "/api/session/target").at(-1).body.target, pages().find((p) => p.url === "https://a.test/1").id);

  // browser_tabs new opens another window, and the answer lists only this session's tabs.
  const opened = await a.call("browser_tabs", { action: "new", url: "https://a.test/2" });
  assert.equal(a.created.length, 2);
  assert.deepEqual(listed(opened).map((l) => l.replace(" (current)", "")), ["- 0: [](https://a.test/1)", "- 1: [](https://a.test/2)"]);
  assert.equal(a.calls.filter((c) => c.call === "browser_tabs" && c.action === "new").length, 0);

  // Ending the session closes its windows by id and leaves the other session's.
  a.end();
  await sleep(400);
  assert.deepEqual(pages().map((p) => p.url).filter((u) => u.startsWith("https://")), ["https://b.test/1"]);
});

test("browser helpers use the persistent CDP socket, not child round trips", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-browser-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const FAKE_BROWSER = path.join(dir, "browser.json");
  fs.writeFileSync(FAKE_BROWSER, JSON.stringify({ pages: [{ id: TARGET, url: "about:blank" }], next: 1 }));
  const bridge = await startBridge({ FAKE_BROWSER, FAKE_WINDOWS: "1" });
  await bridge.call("browser_navigate", { url: "https://a.test/1" });
  await bridge.call("browser_snapshot");
  await bridge.call("browser_click", { element: "Go", target: "e1" });
  await bridge.call("browser_tabs", { action: "list" });
  const helpers = bridge.calls.filter((c) => c.call === "browser_run_code_unsafe" || c.call === "browser_evaluate");
  assert.deepEqual(helpers, [], "helpers must not go through the child");
  assert.ok(bridge.cdpCalls.includes("Target.getTargets"));
  assert.ok(bridge.cdpCalls.includes("Target.attachToTarget"));
  assert.ok(bridge.cdpCalls.includes("Runtime.evaluate"));
});

test("CDP tab lists adopt popups and keep their own numbering", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-browser-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const FAKE_BROWSER = path.join(dir, "browser.json");
  fs.writeFileSync(FAKE_BROWSER, JSON.stringify({ pages: [{ id: TARGET, url: "about:blank" }], next: 1 }));
  const bridge = await startBridge({ FAKE_BROWSER, FAKE_WINDOWS: "1" });
  await bridge.call("browser_navigate", { url: "https://a.test/1" });
  const clicked = await bridge.call("browser_click", { element: "link", popup: "https://a.test/popup" });
  assert.deepEqual(listed(clicked).map((l) => l.replace(" (current)", "")), [
    "- 0: [](https://a.test/1)",
    "- 1: [](https://a.test/popup)",
  ]);
  const closed = await bridge.call("browser_tabs", { action: "close", index: 1 });
  assert.deepEqual(listed(closed), ["- 0: (current) [](https://a.test/1)"]);
  assert.ok(!JSON.parse(fs.readFileSync(FAKE_BROWSER, "utf8")).pages.some((p) => p.url === "https://a.test/popup"));
});

test("overlay status is fire-and-forget over CDP", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-browser-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const FAKE_BROWSER = path.join(dir, "browser.json");
  fs.writeFileSync(FAKE_BROWSER, JSON.stringify({ pages: [{ id: TARGET, url: "about:blank" }], next: 1 }));
  const bridge = await startBridge({ FAKE_BROWSER, FAKE_WINDOWS: "1", FAKE_CDP_EVAL_DELAY: "600" });
  await bridge.call("browser_navigate", { url: "https://a.test/1" });
  const started = Date.now();
  const answer = await bridge.call("browser_snapshot");
  assert.deepEqual(texts(answer), ["did browser_snapshot"]);
  assert.ok(Date.now() - started < 400, "the snapshot did not wait for the overlay message");
  await sleep(700);
});

test("typing goes key by key on screen and by fill when the session is in the background", async () => {
  const front = await startBridge();
  await front.call("browser_type", { element: "box", target: "e1", text: "hi" });
  const back = await startBridge({ FAKE_FRONT: "no" });
  await back.call("browser_type", { element: "box", target: "e1", text: "hi" });
  assert.ok(front.calls.some((c) => c.call === "browser_type" && c.slowly === true));
  assert.ok(back.calls.some((c) => c.call === "browser_type" && c.slowly === undefined));
});

const oneBridge = async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-browser-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const FAKE_BROWSER = path.join(dir, "browser.json");
  fs.writeFileSync(FAKE_BROWSER, JSON.stringify({ pages: [], next: 0 }));
  return startBridge({ FAKE_BROWSER });
};
const SHARED = /Two workers seem to share this browser session/;

test("two workers interleaving on one connection get a note, once", async () => {
  const bridge = await oneBridge();
  // Worker A and worker B each open a tab, then their calls overlap and they re-select.
  await bridge.call("browser_tabs", { action: "new", url: "https://a.test/" });
  await bridge.call("browser_tabs", { action: "new", url: "https://b.test/" });
  const round = () => Promise.all([
    bridge.call("browser_wait_for", { time: 0.15 }),
    bridge.call("browser_tabs", { action: "select", index: 0 }),
    bridge.call("browser_tabs", { action: "select", index: 1 }),
  ]);
  const answers = [...(await round()), ...(await round())];
  const noted = answers.filter((a) => SHARED.test(texts(a).join("\n")));
  assert.equal(noted.length, 1, "the note shows in one answer, not every answer");
  assert.match(texts(noted[0])[0], /one subagent at a time, or run each worker as its own client process/);
  // At most once a minute: more overlapping calls don't repeat it.
  assert.ok(!(await round()).some((a) => SHARED.test(texts(a).join("\n"))));
});

test("one agent using two tabs one call after the other gets no note", async () => {
  const bridge = await oneBridge();
  const all = [];
  all.push(await bridge.call("browser_navigate", { url: "https://a.test/" }));
  all.push(await bridge.call("browser_tabs", { action: "new", url: "https://b.test/" }));
  for (let i = 0; i < 6; i += 1) {
    all.push(await bridge.call("browser_tabs", { action: "select", index: i % 2 }));
    all.push(await bridge.call("browser_snapshot"));
  }
  assert.ok(!all.some((a) => SHARED.test(texts(a).join("\n"))));
});

test("calls on one connection run one at a time, in order", async () => {
  const bridge = await oneBridge();
  await bridge.call("browser_navigate", { url: "https://a.test/" });
  const order = [];
  const slow = bridge.call("browser_wait_for", { time: 0.3 }).then(() => order.push("slow"));
  await sleep(50);
  const quick = bridge.call("browser_snapshot").then(() => order.push("quick"));
  await Promise.all([slow, quick]);
  assert.deepEqual(order, ["slow", "quick"]);
});

test("a handover waits on while it is queued, and its limit starts once it comes forward", async () => {
  let polls = 0;
  const bridge = await startBridge({ RIDEALONG_HANDOVER_MINUTES: "0.02" }, undefined, { // 1.2 s limit, 3.6 s cap
    "/api/handover": () => ({ id: 7, front: false, left: null }),
    "/api/handover/wait": async () => {
      await sleep(400);
      polls += 1;
      return polls < 5 ? { done: false, front: false, left: null } : { done: true, front: true };
    },
  });
  const answer = await bridge.call("browser_handover", { reason: "2FA code" });
  assert.match(texts(answer)[0], /handed control back/);
  assert.ok(polls >= 5);
  assert.equal(bridge.count("/api/handover/cancel"), 0);
});

test("a handover queued past the cap gives up", async () => {
  const bridge = await startBridge({ RIDEALONG_HANDOVER_MINUTES: "0.01" }, undefined, { // 600 ms limit, 1.8 s cap
    "/api/handover": () => ({ id: 8, front: false, left: null }),
    "/api/handover/wait": async () => { await sleep(300); return { done: false, front: false, left: null }; },
  });
  assert.match(texts(await bridge.call("browser_handover", { reason: "x" }))[0], /Nobody handed control back/);
  assert.equal(bridge.count("/api/handover/cancel"), 1);
});

test("the gate asks about this session only", async () => {
  const bridge = await startBridge({});
  await bridge.call("browser_navigate", { url: "https://example.com" });
  const gate = bridge.seen.find((x) => x.path === "/api/gate");
  assert.match(gate.query, /^session=s\d+$/);
});

const sharedFolder = () => {
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-files-"));
  after(() => fs.rmSync(shared, { recursive: true, force: true }));
  return shared;
};

test("a URL in an error is never rewritten as a file path", async () => {
  const shared = sharedFolder();
  const bridge = await startBridge({}, shared);
  const url = "http://fixtures:8080/failed?name=report.csv";
  const answer = await bridge.call("browser_navigate", { url });
  const [text] = texts(answer);
  assert.equal(answer.result.isError, true);
  assert.ok(text.includes(`navigating to "${url}"`), text);
  assert.ok(!text.includes(shared) && !text.includes(fs.realpathSync(shared)));
});

test("a navigation that turns into a download names the saved file", async () => {
  const shared = sharedFolder();
  fs.writeFileSync(path.join(shared, "old.csv"), "");
  const bridge = await startBridge({}, shared);
  const answer = await bridge.call("browser_navigate", { url: "http://fixtures:8080/download?name=report.csv" });
  const [text] = texts(answer);
  assert.notEqual(answer.result.isError, true);
  assert.equal(text, `Download started. Saved file: ${path.join(fs.realpathSync(shared), "report.csv")}`);
});

test("two new files during a download: the answer says it is not sure", async () => {
  const shared = sharedFolder();
  const bridge = await startBridge({}, shared);
  const [text] = texts(await bridge.call("browser_navigate", { url: "http://fixtures:8080/download?name=a.csv&also=b.csv" }));
  assert.match(text, /not sure which one is yours/);
  assert.ok(text.includes("a.csv") && text.includes("b.csv"), text);
});

// Other sessions open and close windows all the time. The fake changes the shared
// browser right after the bridge reads the page list, so an index read a moment ago
// is stale when it is used. No call may ever run on a page that isn't the session's.
const racingSessions = async (windows) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-browser-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const FAKE_BROWSER = path.join(dir, "browser.json");
  fs.writeFileSync(FAKE_BROWSER, JSON.stringify({ pages: windows ? [{ id: "ABCDEF0123456789ABCDEF0123456789", url: "about:blank" }] : [], next: windows ? 1 : 0 }));
  const a = await startBridge({ FAKE_BROWSER, ...(windows && { FAKE_WINDOWS: "1" }) });
  const b = await startBridge({ FAKE_BROWSER, ...(windows && { FAKE_WINDOWS: "1" }) });
  const state = () => JSON.parse(fs.readFileSync(FAKE_BROWSER, "utf8"));
  const arm = (kind, times) => fs.writeFileSync(`${FAKE_BROWSER}.race`, JSON.stringify({ kind, times }));
  const edit = (f) => { const x = state(); f(x); fs.writeFileSync(FAKE_BROWSER, JSON.stringify(x)); };
  const noStray = () => {
    const { acted, pages } = state();
    assert.ok(acted.length > 0);
    assert.deepEqual(acted.filter((c) => c.url?.startsWith("https://foreign.test/")), [], "a call ran on a foreign page");
    return pages.map((p) => p.url);
  };
  return { a, b, state, edit, arm, noStray };
};

for (const windows of [false, true]) {
  const mode = windows ? "windows" : "shared window";
  test(`a window opening elsewhere while a session switches tabs never puts a call on the wrong page (${mode})`, async () => {
    const { a, b, arm, noStray } = await racingSessions(windows);
    await a.call("browser_navigate", { url: "https://a.test/1" });
    await b.call("browser_navigate", { url: "https://b.test/1" });
    arm("insert", 2);
    await a.call("browser_tabs", { action: "new", url: "https://a.test/2" });
    arm("insert", 2);
    const picked = await a.call("browser_tabs", { action: "select", index: 0 });
    assert.deepEqual(listed(picked), ["- 0: (current) [](https://a.test/1)", "- 1: [](https://a.test/2)"]);
    await a.call("browser_click", { element: "x" });
    arm("insert", 2);
    await a.call("browser_tabs", { action: "select", index: 1 });
    await a.call("browser_navigate", { url: "https://a.test/2b" });
    await b.call("browser_navigate", { url: "https://b.test/2" });
    const urls = noStray();
    assert.ok(urls.includes("https://a.test/1") && urls.includes("https://a.test/2b") && urls.includes("https://b.test/2"));
    assert.ok(urls.filter((u) => u.startsWith("https://foreign.test/")).length >= 4, "the foreign windows are left alone");
  });

  test(`closing a tab while a window opens or closes elsewhere closes the right one and keeps the session on its own page (${mode})`, async () => {
    const { a, b, arm, noStray } = await racingSessions(windows);
    await a.call("browser_navigate", { url: "https://a.test/1" });
    await b.call("browser_navigate", { url: "https://b.test/1" });
    await a.call("browser_tabs", { action: "new", url: "https://a.test/2" });
    arm("insert", 3);
    const closed = await a.call("browser_tabs", { action: "close", index: 0 });
    assert.deepEqual(listed(closed), ["- 0: (current) [](https://a.test/2)"]);
    await a.call("browser_navigate", { url: "https://a.test/3" });
    arm("insert", 3);
    await a.call("browser_tabs", { action: "new", url: "https://a.test/4" });
    arm("remove", 2);
    await a.call("browser_tabs", { action: "close" });
    await a.call("browser_navigate", { url: "https://a.test/5" });
    const urls = noStray();
    assert.ok(!urls.includes("https://a.test/1") && !urls.includes("https://a.test/4"), "the named tabs are closed");
    assert.ok(urls.includes("https://a.test/5") && urls.includes("https://b.test/1"), "the other tabs stay");
  });
}

test("a current page that can't be read for a moment is not taken as the session's own", async () => {
  const { a, b, edit, arm, noStray } = await racingSessions(false);
  // b's page comes first, so it is the one Playwright falls back to when a's closes.
  await b.call("browser_navigate", { url: "https://b.test/1" });
  await a.call("browser_navigate", { url: "https://a.test/1" });
  await a.call("browser_tabs", { action: "new", url: "https://a.test/2" });
  // Someone closes the page a is on, and the next read of the current page fails.
  edit((x) => { x.pages = x.pages.filter((p) => p.url !== "https://a.test/2"); });
  arm("flaky", 1);
  await a.call("browser_navigate", { url: "https://a.test/3" });
  assert.deepEqual(noStray().sort(), ["https://a.test/3", "https://b.test/1"]);
});

test("a tab list that fails because another session is closing a window is read again", async () => {
  const { a, arm } = await racingSessions(false);
  await a.call("browser_navigate", { url: "https://a.test/1" });
  arm("listerr", 2);
  const answer = await a.call("browser_tabs", { action: "list" });
  assert.ok(!answer.result.isError);
  assert.deepEqual(listed(answer), ["- 0: (current) [](https://a.test/1)"]);
});

// A test run that is killed leaves its lock file and its fakes behind. A fake must
// not wait on that lock forever: it ends with its input, and takes over a stale lock.
test("a fake stuck on a leftover lock exits when its bridge goes away", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-orphan-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "browser.json");
  fs.writeFileSync(file, JSON.stringify({ pages: [], next: 0 }));
  fs.writeFileSync(`${file}.lock`, "");
  const fake = spawn(process.execPath, [FAKE], { env: { FAKE_BROWSER: file }, stdio: ["pipe", "pipe", "ignore"] });
  fake.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browser_tabs", arguments: { action: "list" } } }) + "\n");
  await new Promise((r) => setTimeout(r, 200));
  fake.stdin.end();
  const code = await Promise.race([
    new Promise((r) => fake.on("exit", r)),
    new Promise((r) => setTimeout(() => r("still running"), 3000)),
  ]);
  if (code === "still running") fake.kill("SIGKILL");
  assert.equal(code, 0);
});

test("a fake takes over a lock left by a killed holder", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-stale-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "browser.json");
  fs.writeFileSync(file, JSON.stringify({ pages: [], next: 0 }));
  fs.writeFileSync(`${file}.lock`, "");
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(`${file}.lock`, old, old);
  const fake = spawn(process.execPath, [FAKE], { env: { FAKE_BROWSER: file }, stdio: ["pipe", "pipe", "ignore"] });
  after(() => fake.kill("SIGKILL"));
  const answer = new Promise((r) => createInterface({ input: fake.stdout }).once("line", r));
  fake.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browser_tabs", arguments: { action: "list" } } }) + "\n");
  const got = await Promise.race([answer, new Promise((r) => setTimeout(() => r(null), 3000))]);
  assert.ok(got, "the call is answered instead of waiting on the old lock");
  fake.stdin.end();
});

// A call that never ends would hold Playwright, and so every later call, for good.
const hangingBridge = async (env = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-browser-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const FAKE_BROWSER = path.join(dir, "browser.json");
  fs.writeFileSync(FAKE_BROWSER, JSON.stringify({ pages: [{ id: TARGET, url: "about:blank" }], next: 1 }));
  const bridge = await startBridge({ FAKE_BROWSER, FAKE_WINDOWS: "1", ...env });
  await bridge.call("browser_navigate", { url: "https://reader.test/" });
  const own = JSON.parse(fs.readFileSync(FAKE_BROWSER, "utf8")).pages.find((p) => p.url === "https://reader.test/").id;
  return { bridge, own };
};

test("a call that runs past the limit is stopped, and reloading the session's tab frees the browser", async () => {
  const { bridge, own } = await hangingBridge({ RIDEALONG_CALL_SECONDS: "0.5" });
  const started = Date.now();
  const stuck = await bridge.call("browser_run_code_unsafe", { code: "async (page) => 'HANG'" });
  assert.ok(Date.now() - started < 5000);
  assert.match(texts(stuck).join(" "), /ran for more than 1 seconds, so Ridealong stopped it\. It reloaded your tab/);
  assert.deepEqual(bridge.reloads, [own], "only the session's own tab is reloaded");
  // The next call gets through instead of waiting behind the stuck one.
  const next = await bridge.call("browser_snapshot");
  assert.deepEqual(texts(next), ["did browser_snapshot"]);
});

test("a call the client cancels is stopped, so the next call isn't held behind it", async () => {
  const { bridge, own } = await hangingBridge();
  let answered = false;
  bridge.call("browser_run_code_unsafe", { code: "async (page) => 'HANG'" }).then(() => { answered = true; });
  await sleep(300);
  bridge.notify("notifications/cancelled", { requestId: bridge.lastId(), reason: "interrupted" });
  const next = await Promise.race([bridge.call("browser_snapshot"), sleep(5000).then(() => null)]);
  assert.ok(next, "the next call was answered");
  assert.deepEqual(texts(next), ["did browser_snapshot"]);
  assert.deepEqual(bridge.reloads, [own]);
  assert.equal(answered, false, "a cancelled request gets no answer");
});

test("browser_wait_for gets its own time on top of the limit", async () => {
  const { bridge } = await hangingBridge({ RIDEALONG_CALL_SECONDS: "0.2" });
  const answer = await bridge.call("browser_wait_for", { time: 0.5 });
  assert.deepEqual(texts(answer), ["did browser_wait_for"]);
  assert.deepEqual(bridge.reloads, []);
});

// Teardown must close the session's tabs before telling the viewer the session
// ended, and wait for the viewer's acknowledgement before exiting.
test("tabs are closed before /api/session/end runs and the bridge waits for it", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-order-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const FAKE_BROWSER = path.join(dir, "browser.json");
  fs.writeFileSync(FAKE_BROWSER, JSON.stringify({ pages: [], next: 0 }));
  let endBody = null;
  let pagesAtEnd = null;
  let endFinished = false;
  const bridge = await startBridge({ FAKE_BROWSER }, undefined, {
    "/api/session/end": async (req) => {
      endBody = req.body;
      pagesAtEnd = JSON.parse(fs.readFileSync(FAKE_BROWSER, "utf8")).pages.map((p) => p.id);
      await sleep(100);
      endFinished = true;
      return { ok: true, verified: true };
    },
  });
  await bridge.call("browser_navigate", { url: "https://a.test/1" });
  assert.ok(JSON.parse(fs.readFileSync(FAKE_BROWSER, "utf8")).pages.some((p) => p.id === TARGET));
  const exited = new Promise((resolve) => bridge.child.once("exit", resolve));
  bridge.end();
  for (let i = 0; i < 100 && !endBody; i++) await sleep(20);
  assert.ok(endBody, "the bridge called /api/session/end");
  assert.ok(!pagesAtEnd.includes(TARGET), `tab was still open when /api/session/end ran: ${pagesAtEnd}`);
  assert.equal(endBody.alreadyClosed, true);
  assert.ok(Array.isArray(endBody.tabs) && endBody.tabs.includes(TARGET));
  await Promise.race([exited, sleep(3000)]);
  assert.equal(endFinished, true, "the bridge waited for the viewer's teardown result");
});

const isAlive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
};
const waitGone = async (pids, timeoutMs = 2000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pids.every((pid) => !isAlive(pid))) return true;
    await sleep(25);
  }
  return pids.every((pid) => !isAlive(pid));
};
const startGrandchildBridge = async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-grandchild-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pidFile = path.join(dir, "pids.json");
  const bridge = await startBridge({ FAKE_GRANDCHILD_PID_FILE: pidFile });
  await bridge.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) await sleep(20);
  assert.ok(fs.existsSync(pidFile), "the fake Playwright wrote its PIDs");
  const pids = JSON.parse(fs.readFileSync(pidFile, "utf8"));
  t.after(() => {
    for (const pid of [pids.child, pids.grand]) {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
  });
  assert.ok(isAlive(pids.child) && isAlive(pids.grand));
  return { bridge, fakePid: pids.child, grandPid: pids.grand };
};

test("closing bridge stdin kills the Playwright child and its lingering grandchild", async (t) => {
  const { bridge, fakePid, grandPid } = await startGrandchildBridge(t);
  const started = Date.now();
  bridge.end();
  assert.ok(await waitGone([fakePid, grandPid], 2000), "process group remained alive");
  assert.ok(Date.now() - started < 2000);
});

test("SIGTERM to the bridge kills the Playwright child and its lingering grandchild", async (t) => {
  const { bridge, fakePid, grandPid } = await startGrandchildBridge(t);
  const started = Date.now();
  bridge.child.kill("SIGTERM");
  assert.ok(await waitGone([fakePid, grandPid], 2000), "process group remained alive");
  assert.ok(Date.now() - started < 2000);
});

test("the bridge registers and unregisters its process group with the subreaper init", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-init-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sockPath = path.join(dir, "init.sock");
  const messages = [];
  const initServer = net.createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString();
      for (let at = buf.indexOf("\n"); at >= 0; at = buf.indexOf("\n")) {
        try { messages.push(JSON.parse(buf.slice(0, at))); } catch { /* not ours */ }
        buf = buf.slice(at + 1);
      }
    });
  });
  await new Promise((resolve) => initServer.listen(sockPath, resolve));
  t.after(() => initServer.close());
  const bridge = await startBridge({ RIDEALONG_INIT_SOCK: sockPath });
  await bridge.call("browser_snapshot");
  for (let i = 0; i < 50 && !messages.some((m) => m.op === "register"); i++) await sleep(20);
  const registered = messages.find((m) => m.op === "register");
  assert.ok(registered, "register was sent");
  assert.equal(typeof registered.session, "string");
  assert.equal(typeof registered.pgid, "number");
  assert.ok(registered.session.length > 0);
  bridge.end();
  for (let i = 0; i < 100 && !messages.some((m) => m.op === "unregister"); i++) await sleep(20);
  const unregistered = messages.find((m) => m.op === "unregister");
  assert.ok(unregistered, "unregister was sent on clean finish");
  assert.equal(unregistered.session, registered.session);
  assert.equal(unregistered.pgid, registered.pgid);
});
