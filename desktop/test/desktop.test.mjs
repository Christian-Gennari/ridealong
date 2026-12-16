// Desktop protocol, client, session adapter and MCP tool tests.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_DESKTOP_SOCK,
  DESKTOP_ERROR,
  DESKTOP_METHODS,
  MUTATING_DESKTOP_TOOLS,
  DesktopError,
  makeRpcRequest,
  normalizeKeyName,
  validateCoords,
} from "../../shared/desktop-protocol.mjs";
import { createLedgerStore } from "../../shared/ledger.mjs";
import {
  isPidAlive,
  isProcessGroupAlive,
  killProcessGroup,
  readProcessStat,
  sleep,
} from "../../shared/session-runtime.mjs";
import { createDesktopClient } from "../client.mjs";
import { createDesktopSessionAdapter } from "../session-adapter.mjs";
import {
  DESKTOP_TOOLS,
  createDesktopToolHandler,
  isDesktopTool,
  trimSnapshot,
} from "../tools.mjs";

const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nWQAAAAASUVORK5CYII=";

const tempDir = (t, prefix = "ridealong-desktop-test-") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const waitFor = async (predicate, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(20);
  }
  return await predicate();
};

const parseToolJson = (response) => {
  assert.ok(response && Array.isArray(response.content), "tool response has content array");
  const text = response.content.find((item) => item.type === "text")?.text;
  assert.ok(typeof text === "string", "tool response has text content");
  return JSON.parse(text);
};

const createDefaultHandler = () => {
  const state = { clipboard: "original clipboard" };
  const handler = async (req, sock) => {
    const params = req.params || {};
    if (params.hang === true) return undefined;
    if (params.dropConnection === true) {
      sock.destroy();
      return undefined;
    }
    if (params.sessionId === "locked" && ["click", "move", "drag", "scroll", "type_text", "key"].includes(req.method)) {
      return { __rpcError: { code: -32000, message: "human has control", data: { code: "control_locked" } } };
    }
    if (params.windowId === "stale") {
      return { __rpcError: { code: -32000, message: "re-snapshot required", data: { code: "stale_ref", generation: 2 } } };
    }
    if (params.sessionId === "invalid") {
      return { __rpcError: { code: "invalid_args", message: "bad argument" } };
    }
    if (params.sessionId === "unsupported") {
      return { __rpcError: { code: -32000, message: "no accessibility tree", data: { code: "unsupported_capability" } } };
    }
    switch (req.method) {
      case "capabilities":
        return { backend: "x11", capture: true, input: true, windows: true, atspi: true, overlay: false };
      case "screenshot":
        return { data: PNG_1X1_BASE64, width: 640, height: 480, mimeType: "image/png" };
      case "snapshot":
        return {
          generation: 1,
          ttlMs: 5000,
          focusedWindowId: "0x1",
          windows: [{ id: "0x1", title: "Terminal", pid: 1234 }],
          elements: [{ ref: "el-1", role: "push button", name: "OK", bounds: { x: 10, y: 20, width: 80, height: 30 } }],
        };
      case "click":
        return {
          ok: true,
          x: params.x,
          y: params.y,
          ref: params.ref,
          button: params.button,
          clickCount: params.clickCount,
          leaseToken: params.leaseToken,
        };
      case "move":
        return { ok: true, x: params.x, y: params.y, durationMs: params.durationMs, leaseToken: params.leaseToken };
      case "drag":
        return {
          ok: true,
          fromX: params.fromX,
          fromY: params.fromY,
          toX: params.toX,
          toY: params.toY,
          leaseToken: params.leaseToken,
        };
      case "scroll":
        return { ok: true, deltaX: params.deltaX, deltaY: params.deltaY, leaseToken: params.leaseToken };
      case "type_text":
        return { ok: true, method: params.method || "keyboard", text: params.text, leaseToken: params.leaseToken };
      case "key":
        return { ok: true, key: params.key, durationMs: params.durationMs, leaseToken: params.leaseToken };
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
          changedPixels: params.minChangedPixels ?? 42,
          timeoutMs: params.timeoutMs,
          pollMs: params.pollMs,
          leaseToken: params.leaseToken,
        };
      case "windows":
        return { windows: [{ id: "0x1", title: "Terminal", active: true }, { id: "0x2", title: "Files", active: false }] };
      case "focus_window":
        return { ok: true, focused: params.windowId, leaseToken: params.leaseToken };
      case "close_window":
        return { ok: true, closed: params.windowId, leaseToken: params.leaseToken };
      case "clipboard_get":
        return { text: state.clipboard };
      case "clipboard_set":
        state.clipboard = params.text;
        return { ok: true, text: params.text };
      case "clipboard_restore":
        if (params.expectedCurrent === state.clipboard) {
          state.clipboard = params.restoreText;
          return { restored: true };
        }
        return { restored: false };
      case "release_input":
        return { ok: true, released: true };
      case "overlay_annotate":
        return { ok: true, annotations: params.annotations, replace: params.replace };
      case "overlay_clear":
        return { ok: true, cleared: true };
      case "overlay_status":
        return { ok: true, tutoring: params.tutoring, text: params.text };
      case "overlay_presence":
        return { ok: true, presence: "full", active: true };
      case "session_cleanup":
        return { ok: true, closedWindows: params.windowIds || [] };
      case "lease_set":
      case "lease_revoke":
        return { ok: true };
      default:
        return { __rpcError: { code: -32601, message: `unknown method ${req.method}` } };
    }
  };
  return { handler, state };
};

async function startFakeDriver(t, handler) {
  const dir = tempDir(t);
  const socketPath = path.join(dir, "desktop.sock");
  const calls = [];
  const sockets = new Set();
  let connections = 0;
  const server = net.createServer((sock) => {
    connections++;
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
        try {
          req = JSON.parse(line);
        } catch {
          continue;
        }
        calls.push({ method: req.method, params: req.params, id: req.id });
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
  t.after(async () => {
    for (const sock of sockets) {
      try { sock.destroy(); } catch { /* ignore */ }
    }
    await new Promise((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    socketPath,
    calls,
    state: null,
    get connections() { return connections; },
    findCalls(method) {
      return calls.filter((call) => call.method === method);
    },
  };
}

async function startFakeInitSock(t) {
  const dir = tempDir(t);
  const sockPath = path.join(dir, "init.sock");
  const ops = [];
  const sockets = new Set();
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
        try {
          ops.push(JSON.parse(line));
          sock.write(`${JSON.stringify({ ok: true })}\n`);
        } catch { /* ignore malformed test input */ }
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(sockPath, resolve);
  });
  t.after(async () => {
    for (const sock of sockets) {
      try { sock.destroy(); } catch { /* ignore */ }
    }
    await new Promise((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { sockPath, ops };
}

const makeSessionRecord = (id, extra = {}) => ({
  v: 1,
  id,
  label: `session ${id}`,
  mode: "auto",
  status: "active",
  createdAt: 1000,
  updatedAt: 1000,
  closingAt: null,
  tabs: [],
  pids: [],
  pgids: [],
  windows: [],
  inputState: { keys: [], buttons: [], drag: null },
  overlays: [],
  scratchDirs: [],
  clipboard: null,
  portals: [],
  turns: [],
  closeAttempts: 0,
  incidents: [],
  ...extra,
});

test("desktop protocol contract helpers validate coordinates, keys and errors", () => {
  assert.equal(
    DEFAULT_DESKTOP_SOCK,
    process.env.RIDEALONG_DESKTOP_SOCK || "/tmp/ridealong/desktop.sock",
  );
  assert.equal(DESKTOP_ERROR.CONTROL_LOCKED, "control_locked");
  assert.equal(DESKTOP_ERROR.STALE_REF, "stale_ref");
  assert.equal(DESKTOP_ERROR.UNSUPPORTED, "unsupported_capability");
  assert.equal(DESKTOP_ERROR.DRIVER_UNAVAILABLE, "driver_unavailable");
  assert.equal(DESKTOP_ERROR.INVALID_ARGS, "invalid_args");
  assert.equal(DESKTOP_ERROR.LAUNCH_DENIED, "launch_denied");
  assert.ok(Object.isFrozen(DESKTOP_ERROR));

  for (const name of [
    "desktop_click", "desktop_double_click", "desktop_right_click", "desktop_move",
    "desktop_drag", "desktop_scroll", "desktop_type", "desktop_key", "desktop_focus",
    "desktop_close_window", "desktop_launch", "desktop_clipboard",
  ]) {
    assert.ok(MUTATING_DESKTOP_TOOLS.has(name), `${name} is mutating`);
  }
  assert.ok(!MUTATING_DESKTOP_TOOLS.has("desktop_screenshot"));

  for (const method of [
    "capabilities", "screenshot", "windows", "focus_window", "close_window", "snapshot",
    "click", "move", "drag", "scroll", "type_text", "key", "clipboard_get", "clipboard_set",
    "clipboard_restore", "release_input", "lease_set", "lease_revoke", "session_cleanup",
  ]) {
    assert.ok(DESKTOP_METHODS.includes(method), `${method} in DESKTOP_METHODS`);
  }
  assert.deepEqual(makeRpcRequest(7, "capabilities", { sessionId: "s" }), {
    jsonrpc: "2.0",
    id: 7,
    method: "capabilities",
    params: { sessionId: "s" },
  });
  assert.deepEqual(makeRpcRequest("a", "windows"), { jsonrpc: "2.0", id: "a", method: "windows" });

  const err = new DesktopError(DESKTOP_ERROR.STALE_REF, "re-snapshot", { generation: 2 });
  assert.ok(err instanceof Error);
  assert.equal(err.name, "DesktopError");
  assert.equal(err.code, "stale_ref");
  assert.deepEqual(err.details, { generation: 2 });
  const alt = new DesktopError("message", { code: DESKTOP_ERROR.CONTROL_LOCKED, details: { who: "human" } });
  assert.equal(alt.message, "message");
  assert.equal(alt.code, "control_locked");
  assert.deepEqual(alt.details, { who: "human" });

  assert.deepEqual(validateCoords(10.4, 20.6), { x: 10, y: 21 });
  assert.deepEqual(validateCoords({ x: 0, y: 0 }), { x: 0, y: 0 });
  assert.throws(() => validateCoords(-1, 2), (e) => e.code === DESKTOP_ERROR.INVALID_ARGS);
  assert.throws(() => validateCoords(Number.NaN, 2), (e) => e.code === DESKTOP_ERROR.INVALID_ARGS);
  assert.throws(() => validateCoords("3", 4), (e) => e.code === DESKTOP_ERROR.INVALID_ARGS);

  assert.equal(normalizeKeyName("Enter"), "enter");
  assert.equal(normalizeKeyName("esc"), "escape");
  assert.equal(normalizeKeyName("Ctrl+Shift+T"), "ctrl+shift+t");
  assert.equal(normalizeKeyName("shift+ctrl+ArrowUp"), "ctrl+shift+up");
  assert.equal(normalizeKeyName("F5"), "f5");
  assert.equal(normalizeKeyName("space"), "space");
  assert.equal(normalizeKeyName(["Alt", "F4"]), "alt+f4");
  assert.equal(normalizeKeyName("plus"), "plus");
  for (const bad of ["", "bogus", "ctrl+", "ctrl+a+b", "ctrl+ctrl+a", "ctrl+shift", "+"]) {
    assert.throws(() => normalizeKeyName(bad), (e) => e.code === DESKTOP_ERROR.INVALID_ARGS, bad);
  }
});

test("desktop client reconnects, rejects in-flight calls and times out cleanly", async (t) => {
  const { handler } = createDefaultHandler();
  const fake = await startFakeDriver(t, handler);

  // Unavailable socket.
  const missingDir = tempDir(t);
  const missing = createDesktopClient({ socketPath: path.join(missingDir, "missing.sock"), timeoutMs: 150 });
  t.after(() => missing.close());
  assert.equal(await missing.isAvailable(), false);
  await assert.rejects(
    missing.capabilities(),
    (err) => err instanceof DesktopError && err.code === DESKTOP_ERROR.DRIVER_UNAVAILABLE,
  );

  const client = createDesktopClient({ socketPath: fake.socketPath, timeoutMs: 150 });
  t.after(() => client.close());
  assert.equal(await client.isAvailable(), true);

  const expectedClientMethods = [
    "capabilities", "screenshot", "windows", "focusWindow", "closeWindow", "snapshot",
    "click", "move", "drag", "scroll", "typeText", "key", "clipboardGet", "clipboardSet",
    "clipboardRestore", "releaseInput", "leaseSet", "leaseRevoke", "sessionCleanup",
  ];
  for (const name of expectedClientMethods) {
    assert.equal(typeof client[name], "function", `${name} convenience method exists`);
  }

  assert.deepEqual(await client.capabilities(), {
    backend: "x11", capture: true, input: true, windows: true, atspi: true, overlay: false,
  });

  // Server closes while a call is in flight: reject with driver_unavailable.
  await assert.rejects(
    client.windows({ dropConnection: true }),
    (err) => err instanceof DesktopError && err.code === DESKTOP_ERROR.DRIVER_UNAVAILABLE,
  );

  // The next call transparently opens a new connection.
  const before = fake.connections;
  const windows = await client.windows();
  assert.equal(windows.windows.length, 2);
  assert.ok(fake.connections >= before);
  assert.ok(fake.connections >= 2, "client reconnected after the drop");

  // Timeout rejects with driver_unavailable and keeps the client usable.
  await assert.rejects(
    client.snapshot({ hang: true }),
    (err) => err instanceof DesktopError &&
      err.code === DESKTOP_ERROR.DRIVER_UNAVAILABLE &&
      err.details.timeout === true,
  );
  assert.equal((await client.capabilities()).backend, "x11");

  // Top-level JSON-RPC error.code strings map too.
  await assert.rejects(
    client.capabilities({ sessionId: "invalid" }),
    (err) => err instanceof DesktopError && err.code === DESKTOP_ERROR.INVALID_ARGS,
  );

  client.close();
  assert.equal(await client.isAvailable(), true, "a closed client reconnects on the next check");
});

test("desktop tools expose capabilities, screenshot, snapshot and window lists", async (t) => {
  const { handler } = createDefaultHandler();
  const fake = await startFakeDriver(t, handler);
  const client = createDesktopClient({ socketPath: fake.socketPath });
  t.after(() => client.close());
  const recordedClipboard = [];
  const adapter = {
    launchApp: async () => {
      throw new Error("not used");
    },
    recordClipboardWrite: (sid, info) => {
      recordedClipboard.push({ sid, info });
      return info;
    },
  };
  const handle = createDesktopToolHandler({ driver: client, adapter, getLeaseToken: () => "lease-abc" });

  assert.ok(isDesktopTool("desktop_click"));
  assert.ok(!isDesktopTool("browser_click"));
  assert.equal(DESKTOP_TOOLS.length, 25);
  assert.deepEqual(
    DESKTOP_TOOLS.map((tool) => tool.name).sort(),
    [
      "desktop_capabilities", "desktop_snapshot", "desktop_screenshot", "desktop_click",
      "desktop_double_click", "desktop_right_click", "desktop_move", "desktop_drag",
      "desktop_scroll", "desktop_type", "desktop_key", "desktop_windows", "desktop_focus",
      "desktop_close_window", "desktop_launch", "desktop_clipboard", "desktop_wait",
      "desktop_actions", "desktop_wait_for_change", "desktop_handover", "desktop_annotate",
      "desktop_explain", "desktop_stop", "ridealong_handover", "ridealong_steer",
    ].sort(),
  );

  const caps = parseToolJson(await handle("desktop_capabilities", {}));
  assert.equal(caps.backend, "x11");
  assert.equal(caps.atspi, true);

  const shot = await handle("desktop_screenshot", { sessionId: "sess-1", windowId: "0x1" });
  assert.equal(shot.content[0].type, "image");
  assert.equal(shot.content[0].data, PNG_1X1_BASE64);
  assert.equal(shot.content[0].mimeType, "image/png");
  const dimensions = shot.content.find((item) => item.type === "text")?.text || "";
  assert.match(dimensions, /640x480 pixels/);
  assert.match(dimensions, /window 0x1/);
  assert.equal(fake.findCalls("screenshot")[0].params.windowId, "0x1");

  const snapshot = parseToolJson(await handle("desktop_snapshot", { sessionId: "sess-1", maxDepth: 4 }));
  assert.equal(snapshot.focusedWindowId, "0x1");
  assert.equal(snapshot.elements[0].ref, "el-1");
  assert.equal(fake.findCalls("snapshot")[0].params.maxDepth, 4);

  const windows = parseToolJson(await handle("desktop_windows", { sessionId: "sess-1" }));
  assert.equal(windows.windows.length, 2);
  assert.equal(windows.windows[0].title, "Terminal");
});

test("desktop input tools route coordinates, buttons, keys, lease tokens and clipboard writes", async (t) => {
  const { handler, state } = createDefaultHandler();
  const fake = await startFakeDriver(t, handler);
  const client = createDesktopClient({ socketPath: fake.socketPath });
  t.after(() => client.close());
  const recordedClipboard = [];
  const adapter = {
    launchApp: async () => {
      throw new Error("not used");
    },
    recordClipboardWrite: (sid, info) => {
      recordedClipboard.push({ sid, info });
      return info;
    },
  };
  const handle = createDesktopToolHandler({
    driver: client,
    adapter,
    onHandover: async ({ reason }) => ({ ok: true, reason, waited: true }),
    getLeaseToken: async () => "lease-xyz",
  });

  const click = parseToolJson(await handle("desktop_click", { sessionId: "sess-1", x: 12.4, y: 30.6 }));
  assert.equal(click.x, 12);
  assert.equal(click.y, 31);
  assert.equal(click.button, "left");
  assert.equal(click.clickCount, 1);
  assert.equal(click.leaseToken, "lease-xyz");

  const refClick = parseToolJson(await handle("desktop_click", { sessionId: "sess-1", ref: "el-1" }));
  assert.equal(refClick.ref, "el-1");

  const doubleClick = parseToolJson(await handle("desktop_double_click", { sessionId: "sess-1", x: 5, y: 6 }));
  assert.equal(doubleClick.clickCount, 2);

  const rightClick = parseToolJson(await handle("desktop_right_click", { sessionId: "sess-1", x: 5, y: 6 }));
  assert.equal(rightClick.button, "right");

  const move = parseToolJson(await handle("desktop_move", { sessionId: "sess-1", x: 100, y: 200, durationMs: 50 }));
  assert.equal(move.x, 100);
  assert.equal(move.y, 200);
  assert.equal(move.durationMs, 50);

  const drag = parseToolJson(await handle("desktop_drag", {
    sessionId: "sess-1",
    from: { x: 1, y: 2 },
    to: { x: 30, y: 40 },
    durationMs: 300,
  }));
  assert.equal(drag.fromX, 1);
  assert.equal(drag.fromY, 2);
  assert.equal(drag.toX, 30);
  assert.equal(drag.toY, 40);
  assert.equal(drag.leaseToken, "lease-xyz");

  const flatDrag = parseToolJson(await handle("desktop_drag", {
    sessionId: "sess-1",
    fromX: 3,
    fromY: 4,
    toX: 5,
    toY: 6,
  }));
  assert.equal(flatDrag.fromX, 3);
  assert.deepEqual(fake.findCalls("drag")[1].params.durationMs, undefined);

  const scroll = parseToolJson(await handle("desktop_scroll", {
    sessionId: "sess-1",
    x: 50,
    y: 60,
    deltaX: -10,
    deltaY: 120,
  }));
  assert.equal(scroll.deltaX, -10);
  assert.equal(scroll.deltaY, 120);
  assert.equal(fake.findCalls("scroll")[0].params.x, 50);
  assert.equal(fake.findCalls("scroll")[0].params.y, 60);

  const typed = parseToolJson(await handle("desktop_type", { sessionId: "sess-1", text: "hello" }));
  assert.equal(typed.text, "hello");
  assert.equal(typed.method, "keyboard");
  assert.equal(recordedClipboard.length, 0);

  const clipboardType = parseToolJson(await handle("desktop_type", {
    sessionId: "sess-1",
    text: "tÿped via clipboard",
    method: "clipboard",
  }));
  assert.equal(clipboardType.method, "clipboard");
  assert.equal(recordedClipboard.length, 1);
  assert.deepEqual(recordedClipboard[0], {
    sid: "sess-1",
    info: { previousText: "original clipboard", writtenText: "tÿped via clipboard" },
  });

  const key = parseToolJson(await handle("desktop_key", { sessionId: "sess-1", key: "Ctrl+Shift+T", durationMs: 25 }));
  assert.equal(key.key, "ctrl+shift+t");
  assert.equal(key.durationMs, 25);
  assert.equal(fake.findCalls("key")[0].params.leaseToken, "lease-xyz");

  const focus = parseToolJson(await handle("desktop_focus", { sessionId: "sess-1", windowId: "0x2" }));
  assert.equal(focus.focused, "0x2");
  assert.equal(fake.findCalls("focus_window")[0].params.leaseToken, "lease-xyz");

  const close = parseToolJson(await handle("desktop_close_window", { sessionId: "sess-1", windowId: 42 }));
  assert.equal(close.closed, 42);
  assert.equal(fake.findCalls("close_window")[0].params.windowId, 42);

  // Clipboard get/set records the previous clipboard text before replacing it.
  const got = parseToolJson(await handle("desktop_clipboard", { sessionId: "sess-1", action: "get" }));
  assert.equal(got.text, "original clipboard");

  await handle("desktop_clipboard", { sessionId: "sess-1", action: "set", text: "agent note" });
  assert.equal(state.clipboard, "agent note");
  assert.equal(recordedClipboard.length, 2);
  assert.deepEqual(recordedClipboard[1], {
    sid: "sess-1",
    info: { previousText: "original clipboard", writtenText: "agent note" },
  });

  const waitedZero = parseToolJson(await handle("desktop_wait", { ms: -25 }));
  assert.equal(waitedZero.waitedMs, 0);
  const start = Date.now();
  const waited = parseToolJson(await handle("desktop_wait", { ms: 15 }));
  assert.equal(waited.waitedMs, 15);
  assert.ok(Date.now() - start >= 10);

  const handover = parseToolJson(await handle("desktop_handover", { reason: "Enter the 2FA code" }));
  assert.deepEqual(handover, { ok: true, reason: "Enter the 2FA code", waited: true });
});

test("desktop window ownership isolates sessions and annotates owner", async (t) => {
  const root = tempDir(t);
  const ledger = createLedgerStore({ dir: path.join(root, "ledger") });
  const sessionsRoot = path.join(root, "sessions");
  ledger.write(makeSessionRecord("sess-self", { pids: [41001] }));
  ledger.write(makeSessionRecord("sess-other", { pids: [42002] }));
  ledger.write(makeSessionRecord("sess-done", { status: "verified", pids: [43003] }));

  const { handler: baseHandler } = createDefaultHandler();
  const handler = async (req, sock) => {
    const params = req.params || {};
    if (req.method === "windows") {
      return {
        activeWindowId: "0x1",
        windows: [
          { id: "0x1", title: "Own", pid: 41001 },
          { id: "0x2", title: "Other session", pid: 42002 },
          { id: "0x3", title: "Human", pid: 999999 },
          { id: "0x4", title: "Finished session", pid: 43003 },
          { id: "0x5", title: "No pid" },
        ],
      };
    }
    if (req.method === "focus_window") {
      return { ok: true, focused: params.windowId, leaseToken: params.leaseToken };
    }
    if (req.method === "close_window") {
      return { ok: true, closed: params.windowId, leaseToken: params.leaseToken };
    }
    return baseHandler(req, sock);
  };
  const fake = await startFakeDriver(t, handler);
  const client = createDesktopClient({ socketPath: fake.socketPath });
  t.after(() => client.close());
  const adapter = createDesktopSessionAdapter({ driver: null, ledger, sessionsRoot });
  const handle = createDesktopToolHandler({ driver: client, adapter, getLeaseToken: () => "lease" });

  const windows = parseToolJson(await handle("desktop_windows", { sessionId: "sess-self" }));
  assert.deepEqual(
    windows.windows.map((win) => [win.id, win.owner]),
    [
      ["0x1", "self"],
      ["0x2", "other_session"],
      ["0x3", "none"],
      ["0x4", "none"],
      ["0x5", "none"],
    ],
  );
  assert.ok(!JSON.stringify(windows).includes("sess-other"), "other session ids are not leaked");

  const ownFocus = parseToolJson(await handle("desktop_focus", { sessionId: "sess-self", windowId: "0x1" }));
  assert.equal(ownFocus.focused, "0x1");
  const ownClose = parseToolJson(await handle("desktop_close_window", { sessionId: "sess-self", windowId: 1 }));
  assert.equal(ownClose.closed, 1);

  const focusBefore = fake.findCalls("focus_window").length;
  const closeBefore = fake.findCalls("close_window").length;
  for (const [tool, windowId] of [
    ["desktop_focus", "0x2"],
    ["desktop_close_window", "0x2"],
    ["desktop_focus", 2],
    ["desktop_close_window", 2],
  ]) {
    await assert.rejects(
      handle(tool, { sessionId: "sess-self", windowId }),
      (err) => err instanceof DesktopError &&
        err.code === DESKTOP_ERROR.WINDOW_NOT_OWNED &&
        /window (?:0x)?2 belongs to another agent session/.test(err.message),
      `${tool} ${windowId}`,
    );
  }
  assert.equal(fake.findCalls("focus_window").length, focusBefore, "refused focus never reaches the driver");
  assert.equal(fake.findCalls("close_window").length, closeBefore, "refused close never reaches the driver");

  const humanFocus = parseToolJson(await handle("desktop_focus", { sessionId: "sess-self", windowId: "0x3" }));
  assert.equal(humanFocus.focused, "0x3");
  const humanClose = parseToolJson(await handle("desktop_close_window", { sessionId: "sess-self", windowId: "0x3" }));
  assert.equal(humanClose.closed, "0x3");
  const doneFocus = parseToolJson(await handle("desktop_focus", { sessionId: "sess-self", windowId: "0x4" }));
  assert.equal(doneFocus.focused, "0x4");
});

test("window ownership maps process group and ancestry to a session", (t) => {
  const root = tempDir(t);
  const ledger = createLedgerStore({ dir: path.join(root, "ledger") });
  const sessionsRoot = path.join(root, "sessions");
  const stat = readProcessStat(process.pid);
  if (!stat) return;
  ledger.write(makeSessionRecord("sess-other", { pgids: [stat.pgrp] }));
  const adapter = createDesktopSessionAdapter({ driver: null, ledger, sessionsRoot });
  assert.equal(
    adapter.classifyWindowOwner({ sessionId: "sess-self", pid: process.pid }),
    "other_session",
  );
  ledger.write(makeSessionRecord("sess-self", { pgids: [stat.pgrp] }));
  assert.equal(
    adapter.classifyWindowOwner({ sessionId: "sess-self", pid: process.pid }),
    "self",
  );
  assert.equal(adapter.classifyWindowOwner({ sessionId: "sess-self", pid: 999999 }), "none");
});

test("desktop tool errors propagate control_locked, stale_ref and unsupported_capability", async (t) => {
  const { handler } = createDefaultHandler();
  const fake = await startFakeDriver(t, handler);
  const client = createDesktopClient({ socketPath: fake.socketPath });
  t.after(() => client.close());
  const handle = createDesktopToolHandler({ driver: client, adapter: {}, getLeaseToken: () => "lease" });

  await assert.rejects(
    handle("desktop_click", { sessionId: "locked", x: 1, y: 2 }),
    (err) => err instanceof DesktopError &&
      err.code === DESKTOP_ERROR.CONTROL_LOCKED &&
      /human has control/.test(err.message),
  );
  await assert.rejects(
    handle("desktop_snapshot", { sessionId: "sess-1", windowId: "stale" }),
    (err) => err instanceof DesktopError &&
      err.code === DESKTOP_ERROR.STALE_REF &&
      err.details.data.generation === 2,
  );
  await assert.rejects(
    handle("desktop_snapshot", { sessionId: "unsupported" }),
    (err) => err instanceof DesktopError && err.code === DESKTOP_ERROR.UNSUPPORTED,
  );

  // Local validation fails before any driver call.
  const before = fake.calls.length;
  await assert.rejects(
    handle("desktop_click", { sessionId: "sess-1", x: -4, y: 2 }),
    (err) => err instanceof DesktopError && err.code === DESKTOP_ERROR.INVALID_ARGS,
  );
  await assert.rejects(
    handle("desktop_key", { sessionId: "sess-1", key: "not-a-key" }),
    (err) => err instanceof DesktopError && err.code === DESKTOP_ERROR.INVALID_ARGS,
  );
  await assert.rejects(
    handle("desktop_unknown", {}),
    (err) => err instanceof DesktopError && err.code === DESKTOP_ERROR.INVALID_ARGS,
  );
  assert.equal(fake.calls.length, before);
});

test("prepareSessionScratch creates a private home, shared bookmark and ledger entry", (t) => {
  const root = tempDir(t);
  const ledger = createLedgerStore({ dir: path.join(root, "ledger") });
  const sessionsRoot = path.join(root, "sessions");
  const sharedFiles = path.join(root, "shared");
  fs.mkdirSync(sharedFiles, { recursive: true });
  ledger.write(makeSessionRecord("sess-scratch"));
  const adapter = createDesktopSessionAdapter({
    driver: null,
    ledger,
    sessionsRoot,
    sharedFiles,
  });

  const first = adapter.prepareSessionScratch("sess-scratch");
  const second = adapter.prepareSessionScratch("sess-scratch");
  const expectedHome = path.join(sessionsRoot, "sess-scratch", "home");
  assert.equal(first.home, expectedHome);
  assert.equal(first.sessionDir, path.join(sessionsRoot, "sess-scratch"));
  assert.equal(second.home, expectedHome);

  if (process.platform !== "win32") {
    assert.equal(fs.statSync(expectedHome).mode & 0o777, 0o700);
    assert.equal(fs.statSync(first.sessionDir).mode & 0o777, 0o700);
  }
  const bookmarks = fs.readFileSync(path.join(expectedHome, ".config", "gtk-3.0", "bookmarks"), "utf8");
  assert.equal(bookmarks, `${pathToFileURL(sharedFiles).href} Shared\n`);
  const record = ledger.read("sess-scratch");
  assert.deepEqual(record.scratchDirs, [first.sessionDir]);

  assert.throws(() => adapter.prepareSessionScratch("../escape"), (err) => err.code === DESKTOP_ERROR.INVALID_ARGS);
});

test("desktop_explain enters tutoring mode, blocks mutating input and allows annotations until disabled", async (t) => {
  const { handler } = createDefaultHandler();
  const fake = await startFakeDriver(t, handler);
  const client = createDesktopClient({ socketPath: fake.socketPath });
  t.after(() => client.close());
  const tutoringChanges = [];
  const handle = createDesktopToolHandler({
    driver: client,
    adapter: {},
    getLeaseToken: () => "lease-tutor",
    onTutoringChange: async (change) => { tutoringChanges.push(change); },
  });

  const entered = parseToolJson(await handle("desktop_explain", {
    sessionId: "sess-tutor",
    enabled: true,
    caption: "Watch the menu",
    steps: ["Open File", "Choose Save"],
  }));
  assert.equal(entered.tutoring, true);
  assert.equal(entered.caption, "Watch the menu");
  assert.deepEqual(entered.steps, ["Open File", "Choose Save"]);
  assert.equal(entered.displayed, true);
  assert.deepEqual(tutoringChanges[0], { sessionId: "sess-tutor", tutoring: true, caption: "Watch the menu" });
  assert.equal(fake.findCalls("overlay_status").at(-1).params.tutoring, true);
  assert.equal(fake.findCalls("overlay_annotate").at(-1).params.annotations[0].kind, "steps");

  // Annotations work while tutoring is enabled.
  const annotated = parseToolJson(await handle("desktop_annotate", {
    sessionId: "sess-tutor",
    replace: true,
    annotations: [{ kind: "circle", x: 10, y: 20, radius: 8, label: "Here" }],
  }));
  assert.equal(annotated.annotations[0].kind, "circle");
  assert.equal(annotated.annotations[0].radius, 8);
  assert.equal(annotated.annotations[0].color, "#38bdf8");
  assert.equal(annotated.annotations[0].ttlMs, 10000);
  assert.equal(annotated.replace, true);
  const lastAnnotate = fake.findCalls("overlay_annotate").at(-1);
  assert.equal(lastAnnotate.params.replace, true);
  assert.equal(lastAnnotate.params.annotations[0].label, "Here");

  const INPUT_METHODS = ["click", "move", "drag", "scroll", "type_text", "key", "focus_window", "close_window", "clipboard_set"];
  const inputCalls = () => fake.calls.filter((call) => INPUT_METHODS.includes(call.method)).length;
  const beforeInputs = inputCalls();
  const mutating = [
    ["desktop_actions", { sessionId: "sess-tutor", actions: [{ type: "click", x: 1, y: 2 }] }],
    ["desktop_click", { sessionId: "sess-tutor", x: 1, y: 2 }],
    ["desktop_double_click", { sessionId: "sess-tutor", x: 1, y: 2 }],
    ["desktop_right_click", { sessionId: "sess-tutor", x: 1, y: 2 }],
    ["desktop_move", { sessionId: "sess-tutor", x: 1, y: 2 }],
    ["desktop_drag", { sessionId: "sess-tutor", from: { x: 1, y: 2 }, to: { x: 3, y: 4 } }],
    ["desktop_scroll", { sessionId: "sess-tutor", deltaY: 10 }],
    ["desktop_type", { sessionId: "sess-tutor", text: "hello" }],
    ["desktop_key", { sessionId: "sess-tutor", key: "Enter" }],
    ["desktop_focus", { sessionId: "sess-tutor", windowId: "0x1" }],
    ["desktop_close_window", { sessionId: "sess-tutor", windowId: "0x1" }],
    ["desktop_launch", { sessionId: "sess-tutor", app: process.execPath }],
    ["desktop_clipboard", { sessionId: "sess-tutor", action: "set", text: "x" }],
  ];
  for (const [name, args] of mutating) {
    await assert.rejects(
      handle(name, args),
      (err) => err instanceof DesktopError &&
        err.code === DESKTOP_ERROR.CONTROL_LOCKED &&
        /Session is in tutoring mode; mutating input is blocked/.test(err.message),
      name,
    );
  }
  assert.equal(inputCalls(), beforeInputs, "no mutating input reached the driver while tutoring");

  // Read-only tools, screenshots, snapshots, clipboard get and annotate still work.
  const caps = parseToolJson(await handle("desktop_capabilities", { sessionId: "sess-tutor" }));
  assert.equal(caps.backend, "x11");
  const shot = await handle("desktop_screenshot", { sessionId: "sess-tutor" });
  assert.equal(shot.content[0].type, "image");
  const snapshot = parseToolJson(await handle("desktop_snapshot", { sessionId: "sess-tutor" }));
  assert.equal(snapshot.focusedWindowId, "0x1");
  const windows = parseToolJson(await handle("desktop_windows", { sessionId: "sess-tutor" }));
  assert.equal(windows.windows.length, 2);
  const waited = parseToolJson(await handle("desktop_wait", { ms: 0 }));
  assert.equal(waited.waitedMs, 0);
  const waitForChange = parseToolJson(await handle("desktop_wait_for_change", { sessionId: "sess-tutor", timeoutMs: 50 }));
  assert.equal(waitForChange.changed, true);
  const steered = parseToolJson(await handle("ridealong_steer", { sessionId: "sess-tutor" }));
  assert.deepEqual(steered.messages, []);
  assert.equal(steered.count, 0);
  const clipboard = parseToolJson(await handle("desktop_clipboard", { sessionId: "sess-tutor", action: "get" }));
  assert.equal(clipboard.text, "original clipboard");

  // Clearing annotations is also allowed in tutoring mode.
  const cleared = parseToolJson(await handle("desktop_annotate", { sessionId: "sess-tutor", clear: true }));
  assert.equal(cleared.clear, true);
  assert.equal(fake.findCalls("overlay_clear").length, 1);

  const exited = parseToolJson(await handle("desktop_explain", { sessionId: "sess-tutor", enabled: false }));
  assert.equal(exited.tutoring, false);
  assert.deepEqual(tutoringChanges.at(-1), { sessionId: "sess-tutor", tutoring: false, caption: "" });
  assert.equal(fake.findCalls("overlay_status").at(-1).params.tutoring, false);

  const clicked = parseToolJson(await handle("desktop_click", { sessionId: "sess-tutor", x: 1, y: 2 }));
  assert.equal(clicked.ok, true);
  assert.equal(fake.findCalls("click").length, 1);
});

test("desktop_annotate validates annotations, desktop_stop cleans up and ridealong_handover is canonical", async (t) => {
  const { handler } = createDefaultHandler();
  const fake = await startFakeDriver(t, handler);
  const client = createDesktopClient({ socketPath: fake.socketPath });
  t.after(() => client.close());
  const stops = [];
  const handle = createDesktopToolHandler({
    driver: client,
    adapter: {},
    getLeaseToken: () => "lease",
    onHandover: async ({ reason }) => ({ handedOver: true, reason }),
    onStop: async (info) => { stops.push(info); },
  });

  const beforeOverlay = fake.calls.length;
  await assert.rejects(
    handle("desktop_annotate", { sessionId: "sess-1", annotations: [{ kind: "bogus" }] }),
    (err) => err instanceof DesktopError && err.code === DESKTOP_ERROR.INVALID_ARGS,
  );
  await assert.rejects(
    handle("desktop_annotate", { sessionId: "sess-1" }),
    (err) => err instanceof DesktopError && err.code === DESKTOP_ERROR.INVALID_ARGS,
  );
  assert.equal(fake.calls.length, beforeOverlay, "invalid annotations fail before calling the driver");

  const steps = parseToolJson(await handle("desktop_annotate", {
    sessionId: "sess-1",
    annotations: [{ kind: "steps", steps: ["One", "Two"], ttlMs: 5000 }],
  }));
  assert.equal(steps.annotations[0].kind, "steps");
  assert.deepEqual(steps.annotations[0].steps, ["One", "Two"]);
  assert.equal(steps.annotations[0].ttlMs, 5000);
  assert.equal(fake.findCalls("overlay_annotate").at(-1).params.annotations[0].id, "ann-1");

  const stopped = parseToolJson(await handle("desktop_stop", { sessionId: "sess-1", reason: "wrong window" }));
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.releasedInput, true);
  assert.equal(stopped.clearedOverlay, true);
  const released = fake.findCalls("release_input").at(-1);
  assert.equal(released.params.sessionId, "sess-1");
  assert.equal(released.params.reason, "wrong window");
  const clearCall = fake.findCalls("overlay_clear").at(-1);
  assert.equal(clearCall.params.sessionId, "sess-1");
  assert.deepEqual(stops, [{ sessionId: "sess-1", reason: "wrong window" }]);

  assert.ok(isDesktopTool("ridealong_handover"));
  const canonical = parseToolJson(await handle("ridealong_handover", { reason: "Enter the 2FA code" }));
  assert.deepEqual(canonical, { handedOver: true, reason: "Enter the 2FA code" });
  const legacy = parseToolJson(await handle("desktop_handover", { reason: "Enter the 2FA code" }));
  assert.deepEqual(legacy, canonical);
});

test("desktop_launch records pid/pgid, spawns a process group and cleans up child, grandchild, clipboard and scratch", async (t) => {
  const root = tempDir(t);
  const ledger = createLedgerStore({ dir: path.join(root, "ledger") });
  const sessionsRoot = path.join(root, "sessions");
  const sharedFiles = path.join(root, "shared");
  const scriptDir = path.join(root, "scripts");
  fs.mkdirSync(sharedFiles, { recursive: true });
  fs.mkdirSync(scriptDir, { recursive: true });
  const sessionId = "sess-launch";
  ledger.write(makeSessionRecord(sessionId));

  const { handler, state } = createDefaultHandler();
  const fake = await startFakeDriver(t, handler);
  const client = createDesktopClient({ socketPath: fake.socketPath });
  t.after(() => client.close());
  const init = await startFakeInitSock(t);
  const adapter = createDesktopSessionAdapter({
    driver: client,
    ledger,
    initSock: init.sockPath,
    sessionsRoot,
    sharedFiles,
    display: ":99",
    dbusAddress: "unix:path=/run/user/1000/bus",
    allowlist: [process.execPath],
  });

  const launchScript = path.join(scriptDir, "trap-child.cjs");
  const infoFile = path.join(root, "launched.json");
  fs.writeFileSync(launchScript, `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
process.on("SIGTERM", () => {});
const grand = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });
fs.writeFileSync(process.argv[2], JSON.stringify({
  child: process.pid,
  grand: grand.pid,
  session: process.env.RIDEALONG_SESSION_ID,
  home: process.env.HOME,
  display: process.env.DISPLAY,
  gtk: process.env.GTK_MODULES,
  noAt: process.env.NO_AT_BRIDGE,
  dbus: process.env.DBUS_SESSION_BUS_ADDRESS,
  extra: process.env.RIDEALONG_TEST_EXTRA
}));
setInterval(() => {}, 1000);
`);

  const launched = await adapter.launchApp({
    sessionId,
    app: process.execPath,
    args: [launchScript, infoFile],
    env: { RIDEALONG_TEST_EXTRA: "yes" },
  });
  t.after(() => {
    try { process.kill(-launched.pgid, "SIGKILL"); } catch { /* already cleaned up */ }
    try { if (launched.pid) process.kill(launched.pid, "SIGKILL"); } catch { /* ignore */ }
  });
  t.after(async () => {
    const bus = ledger.read(sessionId)?.sessionBus;
    if (bus?.pid) {
      try { await killProcessGroup(bus.pgid || bus.pid, { termMs: 100 }); } catch { /* already gone */ }
      try { process.kill(bus.pid, "SIGKILL"); } catch { /* ignore */ }
    }
  });
  assert.equal(launched.pgid, launched.pid);
  assert.equal(launched.home, path.join(sessionsRoot, sessionId, "home"));

  assert.ok(await waitFor(() => fs.existsSync(infoFile)), "launch script wrote its pid file");
  const info = JSON.parse(fs.readFileSync(infoFile, "utf8"));
  assert.equal(info.child, launched.pid);
  assert.ok(Number.isInteger(info.grand) && info.grand > 0);
  assert.equal(info.session, sessionId);
  assert.equal(info.home, launched.home);
  assert.equal(info.display, ":99");
  assert.equal(info.gtk, "gail:atk-bridge");
  assert.equal(info.noAt, "0");
  const busPath = path.join(sessionsRoot, sessionId, "dbus.sock");
  assert.equal(info.dbus, `unix:path=${busPath}`);
  assert.notEqual(info.dbus, "unix:path=/run/user/1000/bus");
  assert.equal(fs.existsSync(busPath), true);
  assert.equal(info.extra, "yes");
  assert.equal(isPidAlive(info.child), true);
  assert.equal(isPidAlive(info.grand), true);
  assert.equal(isProcessGroupAlive(launched.pgid), true);

  let record = ledger.read(sessionId);
  assert.ok(record.pids.includes(launched.pid));
  assert.ok(record.pgids.includes(launched.pid));
  assert.ok(record.scratchDirs.includes(path.join(sessionsRoot, sessionId)));
  assert.ok(record.sessionBus && record.sessionBus.pid > 0);
  assert.equal(record.sessionBus.address, info.dbus);
  assert.equal(record.sessionBus.socket, busPath);
  assert.equal(isPidAlive(record.sessionBus.pid), true);
  assert.ok(fs.existsSync(path.join(launched.home)));
  assert.ok(fs.existsSync(path.join(launched.home, ".config", "gtk-3.0", "bookmarks")));

  assert.ok(await waitFor(() => init.ops.some((op) =>
    op.op === "register" && op.session === sessionId && op.pgid === launched.pgid,
  )), "init registered the launched process group");

  ledger.patch(sessionId, (rec) => {
    rec.windows = [{ id: "0xabc", title: "Trap window" }];
    return rec;
  });

  // Two writes keep the original human clipboard and the latest agent text.
  adapter.recordClipboardWrite(sessionId, { previousText: "human original", writtenText: "agent first" });
  adapter.recordClipboardWrite(sessionId, { previousText: "agent first", writtenText: "agent second" });
  record = ledger.read(sessionId);
  assert.equal(record.clipboard.previousText, "human original");
  assert.equal(record.clipboard.writtenText, "agent second");
  assert.equal(record.clipboard.agentWrote, true);
  state.clipboard = "agent second";

  const result = await adapter.cleanupDesktopSession(sessionId, { termMs: 200 });
  assert.deepEqual(result, {
    verified: true,
    remainingPids: [],
    remainingPgids: [],
    remainingDirs: [],
    clipboardRestored: true,
    releasedInput: true,
  });

  // Both the SIGTERM-ignoring child and its grandchild are dead after group escalation.
  assert.equal(isPidAlive(info.child), false);
  assert.equal(isPidAlive(info.grand), false);
  assert.equal(isProcessGroupAlive(launched.pgid), false);
  assert.equal(fs.existsSync(path.join(sessionsRoot, sessionId)), false);
  assert.equal(fs.existsSync(launched.home), false);
  assert.equal(fs.existsSync(busPath), false);
  assert.equal(isPidAlive(record.sessionBus.pid), false);

  const releaseCalls = fake.findCalls("release_input");
  assert.equal(releaseCalls.length, 1);
  assert.equal(releaseCalls[0].params.sessionId, sessionId);

  const cleanupCalls = fake.findCalls("session_cleanup");
  assert.equal(cleanupCalls.length, 1);
  assert.equal(cleanupCalls[0].params.sessionId, sessionId);
  assert.ok(cleanupCalls[0].params.pids.includes(launched.pid));
  assert.ok(cleanupCalls[0].params.pgids.includes(launched.pid));
  assert.deepEqual(cleanupCalls[0].params.windowIds, ["0xabc"]);

  const restoreCalls = fake.findCalls("clipboard_restore");
  assert.equal(restoreCalls.length, 1);
  assert.deepEqual(restoreCalls[0].params, {
    sessionId,
    expectedCurrent: "agent second",
    restoreText: "human original",
  });
  assert.equal(state.clipboard, "human original");

  assert.ok(await waitFor(() => init.ops.some((op) => op.op === "kill_session" && op.session === sessionId)));
  assert.ok(await waitFor(() => init.ops.some((op) =>
    op.op === "unregister" && op.session === sessionId && op.pgid === launched.pgid,
  )));
});

test("desktop launch starts a private D-Bus bus per session and cleans env-marked detached children", async (t) => {
  const root = tempDir(t);
  const ledger = createLedgerStore({ dir: path.join(root, "ledger") });
  const sessionsRoot = path.join(root, "sessions");
  const scriptDir = path.join(root, "scripts");
  fs.mkdirSync(scriptDir, { recursive: true });
  const adapter = createDesktopSessionAdapter({
    driver: null,
    ledger,
    sessionsRoot,
    dbusAddress: "unix:path=/run/user/1000/bus",
    allowlist: [process.execPath],
  });
  t.after(async () => {
    for (const sid of ["sess-bus-a", "sess-bus-b"]) {
      try { await adapter.cleanupDesktopSession(sid, { termMs: 100 }); } catch { /* best effort */ }
    }
  });

  const launchScript = path.join(scriptDir, "bus-child.cjs");
  fs.writeFileSync(launchScript, `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
process.on("SIGTERM", () => {});
const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], {
  detached: true, stdio: "ignore", env: process.env,
});
child.unref();
fs.writeFileSync(process.argv[2], JSON.stringify({
  pid: process.pid,
  child: child.pid,
  dbus: process.env.DBUS_SESSION_BUS_ADDRESS,
  session: process.env.RIDEALONG_SESSION_ID,
}));
setInterval(() => {}, 1000);
`);
  const infoA = path.join(root, "a.json");
  const infoA2 = path.join(root, "a2.json");
  const infoB = path.join(root, "b.json");
  const launchedA = await adapter.launchApp({ sessionId: "sess-bus-a", app: process.execPath, args: [launchScript, infoA] });
  const launchedB = await adapter.launchApp({ sessionId: "sess-bus-b", app: process.execPath, args: [launchScript, infoB] });
  assert.ok(await waitFor(() => fs.existsSync(infoA) && fs.existsSync(infoB)));
  await adapter.launchApp({ sessionId: "sess-bus-a", app: process.execPath, args: [launchScript, infoA2] });
  assert.ok(await waitFor(() => fs.existsSync(infoA2)));
  const a = JSON.parse(fs.readFileSync(infoA, "utf8"));
  const a2 = JSON.parse(fs.readFileSync(infoA2, "utf8"));
  const b = JSON.parse(fs.readFileSync(infoB, "utf8"));
  assert.equal(a.session, "sess-bus-a");
  assert.equal(b.session, "sess-bus-b");
  assert.match(a.dbus, /^unix:path=.*sess-bus-a[\/]dbus\.sock$/);
  assert.match(b.dbus, /^unix:path=.*sess-bus-b[\/]dbus\.sock$/);
  assert.notEqual(a.dbus, b.dbus);
  const recA = ledger.read("sess-bus-a");
  const recB = ledger.read("sess-bus-b");
  assert.ok(recA.sessionBus?.pid > 0);
  assert.equal(recA.sessionBus.address, a.dbus);
  assert.equal(recB.sessionBus.address, b.dbus);
  assert.notEqual(recA.sessionBus.pid, recB.sessionBus.pid);
  assert.equal(isPidAlive(recA.sessionBus.pid), true);
  assert.equal(isPidAlive(recB.sessionBus.pid), true);
  assert.equal(isPidAlive(a.child), true);

  const cleanupA = await adapter.cleanupDesktopSession("sess-bus-a", { termMs: 100 });
  assert.equal(cleanupA.verified, true, JSON.stringify(cleanupA));
  assert.equal(isPidAlive(launchedA.pid), false);
  assert.equal(isPidAlive(a2.pid), false);
  assert.equal(isPidAlive(a.child), false, "setsid child with the session env marker was killed");
  assert.equal(isPidAlive(recA.sessionBus.pid), false);
  assert.equal(fs.existsSync(recA.sessionBus.socket), false);
  assert.equal(isPidAlive(b.pid), true, "other session app survives");
  assert.equal(isPidAlive(b.child), true, "other session detached child survives");
  assert.equal(isPidAlive(recB.sessionBus.pid), true, "other session bus survives");

  const cleanupB = await adapter.cleanupDesktopSession("sess-bus-b", { termMs: 100 });
  assert.equal(cleanupB.verified, true, JSON.stringify(cleanupB));
  assert.equal(isPidAlive(launchedB.pid), false);
  assert.equal(isPidAlive(b.child), false);
  assert.equal(isPidAlive(recB.sessionBus.pid), false);
});

test("cleanup kills marked processes and removes scratch even when the ledger lost desktop fields", async (t) => {
  const root = tempDir(t);
  const ledger = createLedgerStore({ dir: path.join(root, "ledger") });
  const sessionsRoot = path.join(root, "sessions");
  const scriptDir = path.join(root, "scripts");
  fs.mkdirSync(scriptDir, { recursive: true });
  const adapter = createDesktopSessionAdapter({
    driver: null,
    ledger,
    sessionsRoot,
    allowlist: [process.execPath],
  });
  const sessionId = "sess-lost";
  t.after(async () => {
    try { await adapter.cleanupDesktopSession(sessionId, { termMs: 100 }); } catch { /* best effort */ }
  });
  const launchScript = path.join(scriptDir, "lost-child.cjs");
  fs.writeFileSync(launchScript, `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { detached: true, stdio: "ignore", env: process.env });
child.unref();
fs.writeFileSync(process.argv[2], JSON.stringify({ pid: process.pid, child: child.pid }));
setInterval(() => {}, 1000);
`);
  const infoFile = path.join(root, "info.json");
  await adapter.launchApp({ sessionId, app: process.execPath, args: [launchScript, infoFile] });
  assert.ok(await waitFor(() => fs.existsSync(infoFile)));
  const info = JSON.parse(fs.readFileSync(infoFile, "utf8"));
  const bus = ledger.read(sessionId).sessionBus;
  assert.ok(bus?.pid > 0);
  // Simulate a heartbeat that wiped all desktop-owned fields from the ledger.
  ledger.write(makeSessionRecord(sessionId));
  const result = await adapter.cleanupDesktopSession(sessionId, { termMs: 100 });
  assert.equal(result.verified, true, JSON.stringify(result));
  assert.equal(isPidAlive(info.pid), false);
  assert.equal(isPidAlive(info.child), false);
  assert.equal(isPidAlive(bus.pid), false);
  assert.equal(fs.existsSync(path.join(sessionsRoot, sessionId)), false);
});

test("cleanupDesktopSession restores clipboard only after agent writes and removes only safe scratch dirs", async (t) => {
  const root = tempDir(t);
  const ledger = createLedgerStore({ dir: path.join(root, "ledger") });
  const sessionsRoot = path.join(root, "sessions");
  const insideDir = path.join(sessionsRoot, "sess-clean");
  const outsideDir = path.join(root, "outside-scratch");
  fs.mkdirSync(path.join(insideDir, "home"), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, "keep.txt"), "keep");
  ledger.write(makeSessionRecord("sess-clean", { scratchDirs: [insideDir, outsideDir] }));

  const { handler } = createDefaultHandler();
  const fake = await startFakeDriver(t, handler);
  const client = createDesktopClient({ socketPath: fake.socketPath });
  t.after(() => client.close());
  const adapter = createDesktopSessionAdapter({
    driver: client,
    ledger,
    sessionsRoot,
  });

  const result = await adapter.cleanupDesktopSession("sess-clean", { termMs: 50 });
  assert.equal(result.verified, true);
  assert.equal(result.clipboardRestored, false);
  assert.equal(result.releasedInput, true);
  assert.equal(fake.findCalls("clipboard_restore").length, 0);
  assert.equal(fs.existsSync(insideDir), false);
  assert.equal(fs.existsSync(path.join(outsideDir, "keep.txt")), true);
});

test("desktop_launch denies invalid commands and reports immediate startup failures with stderr", async (t) => {
  const root = tempDir(t);
  const ledger = createLedgerStore({ dir: path.join(root, "ledger") });
  const sessionsRoot = path.join(root, "sessions");
  const adapter = createDesktopSessionAdapter({ driver: null, ledger, sessionsRoot });

  for (const bad of ["", "   ", "xterm; rm -rf /", "/bin/sh -c id", "xterm && id", "../bin/sh", "-rf", "/bin/sh\n"]) {
    await assert.rejects(
      adapter.launchApp({ sessionId: "deny-test", app: bad }),
      (err) => err instanceof DesktopError && err.code === DESKTOP_ERROR.LAUNCH_DENIED,
      `rejects ${JSON.stringify(bad)}`,
    );
  }
  await assert.rejects(
    adapter.launchApp({ sessionId: "deny-test", app: process.execPath, args: [123] }),
    (err) => err instanceof DesktopError && err.code === DESKTOP_ERROR.LAUNCH_DENIED,
  );
  await assert.rejects(
    adapter.launchApp({ sessionId: "deny-test", app: process.execPath, args: ["a\0b"] }),
    (err) => err instanceof DesktopError && err.code === DESKTOP_ERROR.LAUNCH_DENIED,
  );
  assert.equal(ledger.read("deny-test"), null, "denied launches do not create session records");

  const restricted = createDesktopSessionAdapter({
    driver: null,
    ledger,
    sessionsRoot,
    allowlist: [process.execPath],
  });
  await assert.rejects(
    restricted.launchApp({ sessionId: "deny-list", app: "/bin/sh", args: ["-c", "id"] }),
    (err) => err instanceof DesktopError && err.code === DESKTOP_ERROR.LAUNCH_DENIED,
  );

  ledger.write(makeSessionRecord("fail-launch"));
  await assert.rejects(
    restricted.launchApp({
      sessionId: "fail-launch",
      app: process.execPath,
      args: ["-e", "console.error('boom failed'); process.exit(3);"],
      startupGraceMs: 1000,
    }),
    (err) => {
      assert.ok(err instanceof DesktopError);
      assert.equal(err.code, DESKTOP_ERROR.LAUNCH_DENIED);
      assert.match(err.message, /boom failed/);
      assert.match(err.details.stderr, /boom failed/);
      assert.equal(err.details.exitCode, 3);
      return true;
    },
  );
  const record = ledger.read("fail-launch");
  assert.deepEqual(record.pids, []);
  assert.deepEqual(record.pgids, []);
});

test("mutating desktop tools with screenshot:true settle then return the screenshot image in the same reply", async (t) => {
  const { handler: baseHandler } = createDefaultHandler();
  const handler = async (req, sock) => {
    if (req.method === "wait_for_change") {
      return { changed: false, seq: 1, elapsedMs: 5, changedPixels: 0 };
    }
    return baseHandler(req, sock);
  };
  const fake = await startFakeDriver(t, handler);
  const client = createDesktopClient({ socketPath: fake.socketPath });
  t.after(() => client.close());
  const handle = createDesktopToolHandler({
    driver: client,
    adapter: {},
    getLeaseToken: () => "lease-shot",
  });

  const shotClick = await handle("desktop_click", {
    sessionId: "sess-shot",
    x: 10,
    y: 20,
    screenshot: true,
    settleMs: 50,
    scale: 0.5,
  });
  assert.equal(shotClick.content[0].type, "text");
  assert.equal(JSON.parse(shotClick.content[0].text).x, 10);
  const image = shotClick.content.find((part) => part.type === "image");
  assert.ok(image, JSON.stringify(shotClick.content));
  assert.equal(image.data, PNG_1X1_BASE64);
  assert.equal(image.mimeType, "image/png");
  const dimensions = shotClick.content.filter((part) => part.type === "text").at(-1).text;
  assert.match(dimensions, /640x480 pixels/);
  const waitCalls = fake.findCalls("wait_for_change");
  assert.ok(waitCalls.length >= 1);
  assert.equal(waitCalls[0].params.sessionId, "sess-shot");
  assert.equal(waitCalls[0].params.timeoutMs, 50);
  assert.equal(waitCalls[0].params.pollMs, 25);
  const screenshotCall = fake.findCalls("screenshot").at(-1);
  assert.equal(screenshotCall.params.sessionId, "sess-shot");
  assert.equal(screenshotCall.params.scale, 0.5);
  assert.equal(fake.calls.findIndex((call) => call.method === "click")
    < fake.calls.findIndex((call) => call.method === "wait_for_change"), true);

  const beforeScreens = fake.findCalls("screenshot").length;
  const plain = await handle("desktop_click", { sessionId: "sess-shot", x: 1, y: 2 });
  assert.equal(plain.content.length, 1);
  assert.equal(fake.findCalls("screenshot").length, beforeScreens, "screenshot defaults to false");

  const focusShot = await handle("desktop_focus", {
    sessionId: "sess-shot",
    windowId: "0x1",
    screenshot: true,
    settleMs: 50,
  });
  assert.ok(focusShot.content.some((part) => part.type === "image"));
  const batchShot = await handle("desktop_actions", {
    sessionId: "sess-shot",
    actions: [{ type: "click", x: 1, y: 2 }],
    screenshot: true,
    settleMs: 50,
  });
  assert.ok(batchShot.content.some((part) => part.type === "image"));
  const keyShot = await handle("desktop_key", {
    sessionId: "sess-shot",
    key: "Enter",
    screenshot: true,
    settleMs: 50,
  });
  assert.ok(keyShot.content.some((part) => part.type === "image"));

  for (const [name, args] of [
    ["desktop_click", { sessionId: "sess-shot", x: 1, y: 2, screenshot: "yes" }],
    ["desktop_key", { sessionId: "sess-shot", key: "Enter", screenshot: true, settleMs: -1 }],
    ["desktop_type", { sessionId: "sess-shot", text: "x", screenshot: true, scale: 9 }],
  ]) {
    await assert.rejects(
      handle(name, args),
      (err) => err instanceof DesktopError && err.code === DESKTOP_ERROR.INVALID_ARGS,
      `${name} rejects bad screenshot args`,
    );
  }

  for (const name of [
    "desktop_click", "desktop_double_click", "desktop_right_click", "desktop_type",
    "desktop_key", "desktop_scroll", "desktop_drag", "desktop_actions", "desktop_launch",
    "desktop_focus",
  ]) {
    const tool = DESKTOP_TOOLS.find((entry) => entry.name === name);
    assert.equal(tool.inputSchema.properties.screenshot.type, "boolean", name);
    assert.equal(tool.inputSchema.properties.settleMs.type, "integer", name);
    assert.match(tool.description, /screenshot:true/, name);
  }
});

test("trimSnapshot drops empty and invisible nodes and reattaches kept children", () => {
  const snapshot = {
    generation: 1,
    windows: [{ id: "0x1", title: "App" }],
    tree: [
      { ref: "e1", role: "application", name: "app", bounds: { x: 0, y: 0, width: 800, height: 600 }, actions: [], states: [], windowId: "0x1" },
      { ref: "e2", role: "panel", name: "", bounds: { x: 0, y: 0, width: 100, height: 20 }, actions: [], states: ["visible"], windowId: "0x1", parentRef: "e1" },
      { ref: "e3", role: "push_button", name: "OK", bounds: { x: 1, y: 1, width: 20, height: 10 }, actions: ["Click"], states: ["visible"], windowId: "0x1", parentRef: "e2" },
      { ref: "e4", role: "toggle_button", name: "Hidden", bounds: { x: 1, y: 1, width: 1, height: 1 }, actions: ["Click"], states: ["enabled"], windowId: "0x1", parentRef: "e2" },
      { ref: "e5", role: "filler", name: "", bounds: { x: 0, y: 0, width: 1, height: 1 }, actions: [], states: ["visible"], windowId: "0x1", parentRef: "e2" },
      { ref: "e6", role: "label", name: "Offscreen", bounds: { x: -2147483648, y: -2147483648, width: 1, height: 1 }, actions: [], states: ["enabled"], windowId: "0x1", parentRef: "e1" },
    ],
  };
  const rawSize = Buffer.byteLength(JSON.stringify(snapshot));
  const trimmed = trimSnapshot(snapshot);
  assert.deepEqual(trimmed.tree.map((node) => node.ref), ["e1", "e3"]);
  assert.equal(trimmed.tree[1].parentRef, "e1");
  assert.ok(Buffer.byteLength(JSON.stringify(trimmed)) < rawSize);
  assert.equal(trimSnapshot(snapshot, { includeHidden: true }), snapshot);
  assert.deepEqual(trimSnapshot({ elements: [{ ref: "el-1" }] }).elements, [{ ref: "el-1" }]);
});

test("desktop_actions validates and normalizes actions, attaches lease and blocks in tutoring mode", async (t) => {
  const { handler } = createDefaultHandler();
  const fake = await startFakeDriver(t, handler);
  const client = createDesktopClient({ socketPath: fake.socketPath });
  t.after(() => client.close());
  const handle = createDesktopToolHandler({
    driver: client,
    adapter: {},
    getLeaseToken: () => "lease-batch",
  });

  const result = parseToolJson(await handle("desktop_actions", {
    sessionId: "sess-1",
    actions: [
      { type: "click", x: 12.4, y: 30.6 },
      { type: "move", x: 5, y: 6, durationMs: 25 },
      { type: "drag", from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, durationMs: 100 },
      { type: "scroll", x: 10, y: 20, deltaX: -4, deltaY: 120 },
      { type: "type", text: "hello", method: "keyboard" },
      { type: "key", key: "Ctrl+Shift+T", durationMs: 10 },
      { type: "wait", ms: 99999 },
    ],
  }));
  assert.equal(result.ok, true);
  assert.equal(result.completed, 7);
  assert.equal(result.leaseToken, "lease-batch");
  const batchCall = fake.findCalls("actions_batch")[0];
  assert.equal(batchCall.params.sessionId, "sess-1");
  assert.equal(batchCall.params.leaseToken, "lease-batch");
  assert.deepEqual(batchCall.params.actions, [
    { type: "click", x: 12, y: 31, button: "left", clickCount: 1 },
    { type: "move", x: 5, y: 6, durationMs: 25 },
    { type: "drag", fromX: 1, fromY: 2, toX: 3, toY: 4, durationMs: 100 },
    { type: "scroll", x: 10, y: 20, deltaX: -4, deltaY: 120 },
    { type: "type", text: "hello", method: "keyboard" },
    { type: "key", key: "ctrl+shift+t", durationMs: 10 },
    { type: "wait", ms: 5000 },
  ]);

  const beforeInvalid = fake.calls.length;
  for (const bad of [
    { sessionId: "sess-1", actions: [] },
    { sessionId: "sess-1", actions: Array.from({ length: 65 }, () => ({ type: "wait", ms: 0 })) },
    { sessionId: "sess-1", actions: [{ type: "explode" }] },
    { sessionId: "sess-1", actions: [{ type: "click", x: -1, y: 2 }] },
    { sessionId: "sess-1", actions: [{ type: "key", key: "not-a-key" }] },
    { sessionId: "sess-1", actions: [{ type: "wait", ms: "later" }] },
  ]) {
    await assert.rejects(
      handle("desktop_actions", bad),
      (err) => err instanceof DesktopError && err.code === DESKTOP_ERROR.INVALID_ARGS,
    );
  }
  assert.equal(fake.calls.length, beforeInvalid, "invalid batches fail before calling the driver");

  await handle("desktop_explain", { sessionId: "sess-tutor", enabled: true });
  const beforeTutor = fake.calls.length;
  await assert.rejects(
    handle("desktop_actions", { sessionId: "sess-tutor", actions: [{ type: "click", x: 1, y: 2 }] }),
    (err) => err instanceof DesktopError && err.code === DESKTOP_ERROR.CONTROL_LOCKED,
  );
  assert.equal(fake.calls.length, beforeTutor, "tutoring mode blocks desktop_actions before any RPC");
});

test("desktop_wait_for_change validates timing options and calls wait_for_change", async (t) => {
  const { handler } = createDefaultHandler();
  const fake = await startFakeDriver(t, handler);
  const client = createDesktopClient({ socketPath: fake.socketPath });
  t.after(() => client.close());
  const handle = createDesktopToolHandler({ driver: client, adapter: {}, getLeaseToken: () => "lease" });

  const defaults = parseToolJson(await handle("desktop_wait_for_change", { sessionId: "sess-1" }));
  assert.equal(defaults.changed, true);
  assert.equal(defaults.timeoutMs, 3000);
  assert.equal(defaults.pollMs, 100);
  const firstCall = fake.findCalls("wait_for_change")[0];
  assert.deepEqual(firstCall.params, { sessionId: "sess-1", timeoutMs: 3000, pollMs: 100 });

  const custom = parseToolJson(await handle("desktop_wait_for_change", {
    sessionId: "sess-1",
    sinceSeq: 5,
    timeoutMs: 1200,
    pollMs: 50,
    minChangedPixels: 64,
  }));
  assert.equal(custom.seq, 6);
  assert.equal(custom.changedPixels, 64);
  const secondCall = fake.findCalls("wait_for_change")[1];
  assert.deepEqual(secondCall.params, {
    sessionId: "sess-1",
    sinceSeq: 5,
    timeoutMs: 1200,
    pollMs: 50,
    minChangedPixels: 64,
  });

  const beforeInvalid = fake.calls.length;
  for (const bad of [
    { sessionId: "sess-1", timeoutMs: 30001 },
    { sessionId: "sess-1", timeoutMs: -1 },
    { sessionId: "sess-1", pollMs: 10 },
    { sessionId: "sess-1", pollMs: 2001 },
    { sessionId: "sess-1", sinceSeq: -2 },
    { sessionId: "sess-1", minChangedPixels: -1 },
  ]) {
    await assert.rejects(
      handle("desktop_wait_for_change", bad),
      (err) => err instanceof DesktopError && err.code === DESKTOP_ERROR.INVALID_ARGS,
    );
  }
  assert.equal(fake.calls.length, beforeInvalid, "invalid wait options fail before calling the driver");
});

test("mutating desktop tools send fire-and-forget presence without typed text or clipboard", async (t) => {
  const { handler } = createDefaultHandler();
  const fake = await startFakeDriver(t, handler);
  const client = createDesktopClient({ socketPath: fake.socketPath });
  t.after(() => client.close());
  let agentName = "Claude";
  const handle = createDesktopToolHandler({
    driver: client,
    adapter: { launchApp: async () => ({ pid: 1234, pgid: 1234 }) },
    getLeaseToken: () => "lease-presence",
    sessionLabel: () => agentName,
  });
  const presenceCalls = () => fake.findCalls("overlay_presence").map((call) => call.params);

  await handle("desktop_click", { sessionId: "sess-1", x: 12, y: 34 });
  await waitFor(() => presenceCalls().some((params) => params.action === "Clicking on the desktop"));
  let last = presenceCalls().at(-1);
  assert.equal(last.agent, "Claude");
  assert.equal(last.action, "Clicking on the desktop");
  assert.equal(last.x, 12);
  assert.equal(last.y, 34);
  assert.equal(last.ripple, true);

  await handle("desktop_double_click", { sessionId: "sess-1", x: 5, y: 6 });
  await waitFor(() => presenceCalls().some((params) => params.action === "Double-clicking on the desktop"));
  await handle("desktop_right_click", { sessionId: "sess-1", x: 5, y: 6 });
  await waitFor(() => presenceCalls().some((params) => params.action === "Right-clicking on the desktop"));

  await handle("desktop_drag", { sessionId: "sess-1", from: { x: 1, y: 2 }, to: { x: 30, y: 40 } });
  await waitFor(() => presenceCalls().some((params) => params.action === "Dragging"));
  last = presenceCalls().find((params) => params.action === "Dragging");
  assert.equal(last.x, 30);
  assert.equal(last.y, 40);
  assert.equal(last.ripple, true);

  await handle("desktop_scroll", { sessionId: "sess-1", x: 5, y: 5, deltaY: 10 });
  await waitFor(() => presenceCalls().some((params) => params.action === "Scrolling"));

  const secret = "correct-horse-battery-staple";
  await handle("desktop_type", { sessionId: "sess-1", text: secret });
  await waitFor(() => presenceCalls().some((params) => params.action === "Typing on the desktop"));
  const typingPresence = presenceCalls().find((params) => params.action === "Typing on the desktop");
  assert.equal(typingPresence.action, "Typing on the desktop");
  assert.ok(!JSON.stringify(typingPresence).includes(secret), "typed text never reaches presence");
  assert.equal(typingPresence.text, undefined);
  assert.equal(typingPresence.x, undefined);

  await handle("desktop_key", { sessionId: "sess-1", key: "Ctrl+Shift+T" });
  await waitFor(() => presenceCalls().some((params) => params.action === "Pressing Ctrl+Shift+T"));
  await handle("desktop_focus", { sessionId: "sess-1", windowId: "0x2" });
  await waitFor(() => presenceCalls().some((params) => params.action === "Focusing a window"));
  await handle("desktop_close_window", { sessionId: "sess-1", windowId: 42 });
  await waitFor(() => presenceCalls().some((params) => params.action === "Closing a window"));
  await handle("desktop_launch", { sessionId: "sess-1", app: process.execPath });
  await waitFor(() => presenceCalls().some((params) => String(params.action).startsWith("Opening ")));

  agentName = "Claude 2";
  await handle("desktop_actions", {
    sessionId: "sess-1",
    actions: [
      { type: "click", x: 7, y: 8 },
      { type: "type", text: secret },
      { type: "wait", ms: 0 },
    ],
  });
  await waitFor(() => presenceCalls().some((params) => params.action === "Running 3 desktop actions"));
  last = presenceCalls().find((params) => params.action === "Running 3 desktop actions");
  assert.equal(last.agent, "Claude 2");
  assert.equal(last.x, 7);
  assert.equal(last.y, 8);
  assert.ok(!JSON.stringify(last).includes(secret), "batch typed text never reaches presence");

  // Presence failures are ignored and never fail the desktop action.
  const failing = await startFakeDriver(t, async (req, sock) => (
    req.method === "overlay_presence"
      ? { __rpcError: { code: -32601, message: "unknown method" } }
      : handler(req, sock)
  ));
  const failingClient = createDesktopClient({ socketPath: failing.socketPath });
  t.after(() => failingClient.close());
  const failingHandle = createDesktopToolHandler({
    driver: failingClient,
    adapter: {},
    getLeaseToken: () => "lease",
    sessionLabel: () => "Claude",
  });
  const click = parseToolJson(await failingHandle("desktop_click", { sessionId: "sess-1", x: 1, y: 2 }));
  assert.equal(click.ok, true);
  await sleep(50);
});

test("ridealong_steer reads and drains queued human steering messages", async (t) => {
  const queue = [
    { id: "s1", sessionId: "sess-1", text: "Click Settings instead", createdAt: 1 },
    { id: "s2", sessionId: "sess-1", text: "Then open Privacy", createdAt: 2 },
  ];
  const calls = [];
  const handle = createDesktopToolHandler({
    driver: { request: async () => ({}) },
    adapter: {},
    onReadSteering: async (payload) => {
      calls.push(payload);
      const messages = queue.splice(0);
      return { messages, count: messages.length };
    },
  });
  const first = parseToolJson(await handle("ridealong_steer", { sessionId: "sess-1" }));
  assert.equal(first.count, 2);
  assert.equal(first.messages.length, 2);
  assert.equal(first.messages[0].text, "Click Settings instead");
  assert.deepEqual(calls, [{ sessionId: "sess-1" }]);
  const second = parseToolJson(await handle("ridealong_steer", { sessionId: "sess-1" }));
  assert.deepEqual(second.messages, []);
  assert.equal(second.count, 0);
});
