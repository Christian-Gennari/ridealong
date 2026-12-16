// Protocol-level tests for the server-side RFB 3.x input filter.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRfbFilter } from "../rfb-filter.mjs";

const V38 = Buffer.from("RFB 003.008\n", "latin1");
const V37 = Buffer.from("RFB 003.007\n", "latin1");
const V33 = Buffer.from("RFB 003.003\n", "latin1");
const SECURITY_LIST_NONE_38 = Buffer.from([1, 1]); // count 1, type 1 (None)
const SECURITY_RESULT_OK = Buffer.from([0, 0, 0, 0]);
const CLIENT_INIT_SHARED = Buffer.from([1]);

// ---------------------------------------------------------------------------
// Chunk feeders: allow feeding any byte range in arbitrary chunk sizes.
// ---------------------------------------------------------------------------

const feedServer = (filter, data, chunkSize = data.length) => {
  let error = null;
  for (let offset = 0; offset < data.length; offset += chunkSize) {
    const result = filter.onServerData(data.subarray(offset, offset + chunkSize));
    if (result.error) error = result.error;
  }
  return { error };
};

const feedClient = (filter, data, chunkSize = data.length) => {
  const frames = [];
  const blocked = [];
  let error = null;
  for (let offset = 0; offset < data.length; offset += chunkSize) {
    const result = filter.onClientData(data.subarray(offset, offset + chunkSize));
    frames.push(...result.forward);
    blocked.push(...result.blocked);
    if (result.error) error = result.error;
  }
  return { frames, forward: Buffer.concat(frames), blocked, error };
};

const complete38NoneHandshake = (filter, { serverChunk, clientChunk } = {}) => {
  const server = (data) => {
    const result = feedServer(filter, data, serverChunk ?? data.length);
    assert.equal(result.error, null);
  };
  const client = (data) => {
    const result = feedClient(filter, data, clientChunk ?? data.length);
    assert.equal(result.error, null);
    assert.deepEqual(result.forward, data);
    assert.deepEqual(result.blocked, []);
  };

  server(V38);
  client(V38);
  server(SECURITY_LIST_NONE_38);
  client(Buffer.from([1])); // None
  server(SECURITY_RESULT_OK);
  client(CLIENT_INIT_SHARED);
};

// ---------------------------------------------------------------------------
// RFB client-to-server message builders.
// ---------------------------------------------------------------------------

const framebufferUpdateRequest = (incremental = 0, x = 0, y = 0, w = 1024, h = 768) => {
  const buf = Buffer.alloc(10);
  buf[0] = 3;
  buf[1] = incremental;
  buf.writeUInt16BE(x, 2);
  buf.writeUInt16BE(y, 4);
  buf.writeUInt16BE(w, 6);
  buf.writeUInt16BE(h, 8);
  return buf;
};

const setEncodings = (...encodings) => {
  const buf = Buffer.alloc(4 + encodings.length * 4);
  buf[0] = 2;
  buf[1] = 0;
  buf.writeUInt16BE(encodings.length, 2);
  encodings.forEach((encoding, index) => buf.writeInt32BE(encoding, 4 + index * 4));
  return buf;
};

const setPixelFormat = () => Buffer.from([
  0, 0, 0, 0,
  32, 24, 0, 1,
  0, 255, 0, 255, 0, 255,
  16, 8, 0,
  0, 0, 0,
]);

const keyEvent = (key = 0x61, down = 1) => {
  const buf = Buffer.alloc(8);
  buf[0] = 4;
  buf[1] = down;
  buf.writeUInt32BE(key, 4);
  return buf;
};

const pointerEvent = (x = 100, y = 200, mask = 1) => {
  const buf = Buffer.alloc(6);
  buf[0] = 5;
  buf[1] = mask;
  buf.writeUInt16BE(x, 2);
  buf.writeUInt16BE(y, 4);
  return buf;
};

const clientCutText = (text) => {
  const data = Buffer.isBuffer(text) ? text : Buffer.from(text, "utf8");
  const buf = Buffer.alloc(8 + data.length);
  buf[0] = 6;
  buf.writeUInt32BE(data.length, 4);
  data.copy(buf, 8);
  return buf;
};

const enableContinuousUpdates = (enable = 1, x = 0, y = 0, w = 1024, h = 768) => {
  const buf = Buffer.alloc(10);
  buf[0] = 150;
  buf[1] = enable;
  buf.writeUInt16BE(x, 2);
  buf.writeUInt16BE(y, 4);
  buf.writeUInt16BE(w, 6);
  buf.writeUInt16BE(h, 8);
  return buf;
};

const fence = (payload = Buffer.from("ping"), flags = 1) => {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const buf = Buffer.alloc(9 + data.length);
  buf[0] = 248;
  buf.writeUInt32BE(flags, 4);
  buf[8] = data.length;
  data.copy(buf, 9);
  return buf;
};

const setDesktopSize = (width = 1920, height = 1080, screens = [{ id: 1, x: 0, y: 0, w: 1920, h: 1080, flags: 0 }]) => {
  const buf = Buffer.alloc(8 + screens.length * 16);
  buf[0] = 251;
  buf.writeUInt16BE(width, 2);
  buf.writeUInt16BE(height, 4);
  buf[6] = screens.length;
  screens.forEach((screen, index) => {
    const offset = 8 + index * 16;
    buf.writeUInt32BE(screen.id, offset);
    buf.writeUInt16BE(screen.x, offset + 4);
    buf.writeUInt16BE(screen.y, offset + 6);
    buf.writeUInt16BE(screen.w, offset + 8);
    buf.writeUInt16BE(screen.h, offset + 10);
    buf.writeUInt32BE(screen.flags, offset + 12);
  });
  return buf;
};

const qemuExtendedKeyEvent = (keysym = 0x61, keycode = 0x1e, down = 1) => {
  const buf = Buffer.alloc(12);
  buf[0] = 255;
  buf[1] = 0;
  buf.writeUInt16BE(down, 2);
  buf.writeUInt32BE(keysym, 4);
  buf.writeUInt32BE(keycode, 8);
  return buf;
};

// ---------------------------------------------------------------------------
// Tests.
// ---------------------------------------------------------------------------

test("accepts a full RFB 3.8 None-auth handshake and mixed client messages", () => {
  const blockedCalls = [];
  const protocolErrors = [];
  const filter = createRfbFilter({
    isInputAllowed: () => true,
    onBlocked: (type) => blockedCalls.push(type),
    onProtocolError: (err) => protocolErrors.push(err),
  });

  complete38NoneHandshake(filter);
  assert.deepEqual(filter.getStats(), {
    state: "normal",
    protocolVersion: "3.8",
    forwardedMessages: 0,
    blockedMessages: 0,
    blockedByType: {},
  });

  const messages = [
    framebufferUpdateRequest(0, 0, 0, 1024, 768),
    setEncodings(0, 1, 7, 16, -308, -313),
    setPixelFormat(),
    pointerEvent(320, 240, 1),
    keyEvent(0x61, 1),
    clientCutText("hello clipboard"),
    qemuExtendedKeyEvent(0x61, 0x1e, 1),
    fence(Buffer.from("ping")),
    setDesktopSize(1920, 1080, [{ id: 1, x: 0, y: 0, w: 1920, h: 1080, flags: 0 }]),
    enableContinuousUpdates(1, 0, 0, 1024, 768),
  ];
  const combined = Buffer.concat(messages);

  const result = feedClient(filter, combined);
  assert.equal(result.error, null);
  assert.deepEqual(result.blocked, []);
  assert.equal(result.frames.length, messages.length);
  for (let i = 0; i < messages.length; i += 1) {
    assert.deepEqual(result.frames[i], messages[i]);
  }
  assert.deepEqual(result.forward, combined);
  assert.deepEqual(blockedCalls, []);
  assert.deepEqual(protocolErrors, []);
  assert.deepEqual(filter.getStats(), {
    state: "normal",
    protocolVersion: "3.8",
    forwardedMessages: messages.length,
    blockedMessages: 0,
    blockedByType: {},
  });
});

test("handshake tolerates arbitrary server and client chunk boundaries", () => {
  const protocolErrors = [];
  const filter = createRfbFilter({
    isInputAllowed: () => false,
    onProtocolError: (err) => protocolErrors.push(err),
  });

  complete38NoneHandshake(filter, { serverChunk: 1, clientChunk: 1 });
  assert.equal(filter.getStats().state, "normal");
  assert.equal(filter.getStats().protocolVersion, "3.8");
  assert.deepEqual(protocolErrors, []);

  const request = framebufferUpdateRequest();
  const result = feedClient(filter, request, 1);
  assert.equal(result.error, null);
  assert.deepEqual(result.forward, request);
  assert.equal(filter.getStats().forwardedMessages, 1);
});

test("locked mode drops all input while protocol-control messages pass byte-for-byte", () => {
  const blockedCalls = [];
  const protocolErrors = [];
  const filter = createRfbFilter({
    isInputAllowed: () => false,
    onBlocked: (type) => blockedCalls.push(type),
    onProtocolError: (err) => protocolErrors.push(err),
  });
  complete38NoneHandshake(filter);

  const controlMessages = [
    framebufferUpdateRequest(1, 0, 0, 800, 600),
    setEncodings(0, 7, -308),
    setPixelFormat(),
    fence(Buffer.from("sync")),
    setDesktopSize(1280, 720, [{ id: 7, x: 0, y: 0, w: 1280, h: 720, flags: 0 }]),
    enableContinuousUpdates(0, 0, 0, 800, 600),
  ];
  const controlResult = feedClient(filter, Buffer.concat(controlMessages));
  assert.equal(controlResult.error, null);
  assert.deepEqual(controlResult.blocked, []);
  assert.equal(controlResult.frames.length, controlMessages.length);
  for (let i = 0; i < controlMessages.length; i += 1) {
    assert.deepEqual(controlResult.frames[i], controlMessages[i]);
  }
  assert.deepEqual(controlResult.forward, Buffer.concat(controlMessages));
  assert.deepEqual(blockedCalls, []);

  const inputMessages = [
    ["PointerEvent", pointerEvent(10, 20, 1)],
    ["KeyEvent", keyEvent(0x61, 1)],
    ["ClientCutText", clientCutText("blocked text")],
    ["QEMUExtendedKeyEvent", qemuExtendedKeyEvent()],
  ];
  const inputResult = feedClient(filter, Buffer.concat(inputMessages.map(([, buf]) => buf)));
  assert.equal(inputResult.error, null);
  assert.deepEqual(inputResult.forward, Buffer.alloc(0));
  assert.equal(inputResult.frames.length, 0);
  assert.deepEqual(inputResult.blocked, inputMessages.map(([name]) => name));
  assert.deepEqual(blockedCalls, inputMessages.map(([name]) => name));
  assert.deepEqual(protocolErrors, []);
  assert.deepEqual(filter.getStats(), {
    state: "normal",
    protocolVersion: "3.8",
    forwardedMessages: controlMessages.length,
    blockedMessages: inputMessages.length,
    blockedByType: {
      PointerEvent: 1,
      KeyEvent: 1,
      ClientCutText: 1,
      QEMUExtendedKeyEvent: 1,
    },
  });
});

test("dynamic mode flip: locked drops input, unlock forwards, re-lock drops again", () => {
  let locked = true;
  const blockedCalls = [];
  const filter = createRfbFilter({
    isInputAllowed: () => !locked,
    onBlocked: (type) => blockedCalls.push(type),
  });
  complete38NoneHandshake(filter);

  const request = framebufferUpdateRequest();
  const firstPointer = pointerEvent(1, 2, 1);
  const firstKey = keyEvent(0x62, 1);
  let result = feedClient(filter, Buffer.concat([request, firstPointer, firstKey]));
  assert.equal(result.error, null);
  assert.deepEqual(result.frames, [request]);
  assert.deepEqual(result.forward, request);
  assert.deepEqual(result.blocked, ["PointerEvent", "KeyEvent"]);

  locked = false;
  const secondKey = keyEvent(0x63, 1);
  const secondPointer = pointerEvent(3, 4, 1);
  const cutText = clientCutText("allowed");
  result = feedClient(filter, Buffer.concat([secondKey, secondPointer, cutText]));
  assert.equal(result.error, null);
  assert.deepEqual(result.frames, [secondKey, secondPointer, cutText]);
  assert.deepEqual(result.blocked, []);

  locked = true;
  const thirdPointer = pointerEvent(5, 6, 1);
  const qemuKey = qemuExtendedKeyEvent();
  result = feedClient(filter, Buffer.concat([thirdPointer, qemuKey]));
  assert.equal(result.error, null);
  assert.deepEqual(result.frames, []);
  assert.deepEqual(result.forward, Buffer.alloc(0));
  assert.deepEqual(result.blocked, ["PointerEvent", "QEMUExtendedKeyEvent"]);

  assert.deepEqual(blockedCalls, [
    "PointerEvent",
    "KeyEvent",
    "PointerEvent",
    "QEMUExtendedKeyEvent",
  ]);
  assert.deepEqual(filter.getStats(), {
    state: "normal",
    protocolVersion: "3.8",
    forwardedMessages: 4,
    blockedMessages: 4,
    blockedByType: { PointerEvent: 2, KeyEvent: 1, QEMUExtendedKeyEvent: 1 },
  });
});

test("fragmentation torture: byte-at-a-time and coalesced chunks match", () => {
  const messages = [
    { input: false, buf: framebufferUpdateRequest() },
    { input: true, buf: pointerEvent(10, 20, 1) },
    { input: false, buf: setEncodings(0, 7, -308) },
    { input: true, buf: keyEvent(0x61, 1) },
    { input: false, buf: setPixelFormat() },
    { input: true, buf: clientCutText("fragmented") },
    { input: true, buf: qemuExtendedKeyEvent() },
    { input: false, buf: fence(Buffer.from("fence-payload")) },
    {
      input: false,
      buf: setDesktopSize(1920, 1080, [{ id: 2, x: 0, y: 0, w: 1920, h: 1080, flags: 0 }]),
    },
    { input: true, buf: pointerEvent(400, 500, 4) },
    { input: false, buf: enableContinuousUpdates(1, 0, 0, 1920, 1080) },
  ];
  const combined = Buffer.concat(messages.map((message) => message.buf));
  const expectedBlocked = [
    "PointerEvent",
    "KeyEvent",
    "ClientCutText",
    "QEMUExtendedKeyEvent",
    "PointerEvent",
  ];
  const expectedFrames = messages.filter((message) => !message.input).map((message) => message.buf);
  const expectedForward = Buffer.concat(expectedFrames);

  const runLocked = (chunkSize) => {
    const blockedCalls = [];
    const protocolErrors = [];
    const filter = createRfbFilter({
      isInputAllowed: () => false,
      onBlocked: (type) => blockedCalls.push(type),
      onProtocolError: (err) => protocolErrors.push(err),
    });
    complete38NoneHandshake(filter);
    const result = feedClient(filter, combined, chunkSize);
    return { result, blockedCalls, protocolErrors, stats: filter.getStats() };
  };

  const bytewise = runLocked(1);
  const coalesced = runLocked(combined.length);

  for (const run of [bytewise, coalesced]) {
    assert.equal(run.result.error, null);
    assert.deepEqual(run.result.forward, expectedForward);
    assert.equal(run.result.frames.length, expectedFrames.length);
    for (let i = 0; i < expectedFrames.length; i += 1) {
      assert.deepEqual(run.result.frames[i], expectedFrames[i]);
    }
    assert.deepEqual(run.result.blocked, expectedBlocked);
    assert.deepEqual(run.blockedCalls, expectedBlocked);
    assert.deepEqual(run.protocolErrors, []);
    assert.deepEqual(run.stats, {
      state: "normal",
      protocolVersion: "3.8",
      forwardedMessages: expectedFrames.length,
      blockedMessages: expectedBlocked.length,
      blockedByType: {
        PointerEvent: 2,
        KeyEvent: 1,
        ClientCutText: 1,
        QEMUExtendedKeyEvent: 1,
      },
    });
  }
  assert.deepEqual(bytewise.result.forward, coalesced.result.forward);
  assert.deepEqual(bytewise.result.frames, coalesced.result.frames);
  assert.deepEqual(bytewise.result.blocked, coalesced.result.blocked);
  assert.deepEqual(bytewise.stats, coalesced.stats);

  // Unlocked fragmentation must forward every message intact and identically.
  const runUnlocked = (chunkSize) => {
    const protocolErrors = [];
    const filter = createRfbFilter({
      isInputAllowed: () => true,
      onProtocolError: (err) => protocolErrors.push(err),
    });
    complete38NoneHandshake(filter);
    const result = feedClient(filter, combined, chunkSize);
    return { result, protocolErrors, stats: filter.getStats() };
  };
  const unlockedBytewise = runUnlocked(1);
  const unlockedCoalesced = runUnlocked(combined.length);
  for (const run of [unlockedBytewise, unlockedCoalesced]) {
    assert.equal(run.result.error, null);
    assert.deepEqual(run.result.forward, combined);
    assert.equal(run.result.frames.length, messages.length);
    for (let i = 0; i < messages.length; i += 1) {
      assert.deepEqual(run.result.frames[i], messages[i].buf);
    }
    assert.deepEqual(run.protocolErrors, []);
    assert.equal(run.stats.forwardedMessages, messages.length);
    assert.equal(run.stats.blockedMessages, 0);
  }
  assert.deepEqual(unlockedBytewise.result.frames, unlockedCoalesced.result.frames);
});

test("unknown RFB message type fails closed with a protocol error", () => {
  const protocolErrors = [];
  const filter = createRfbFilter({
    isInputAllowed: () => true,
    onProtocolError: (err) => protocolErrors.push(err),
  });
  complete38NoneHandshake(filter);

  const valid = framebufferUpdateRequest();
  const unknown = Buffer.from([99, 1, 2, 3, 4]);
  const result = filter.onClientData(Buffer.concat([valid, unknown]));
  assert.deepEqual(result.forward, []);
  assert.deepEqual(result.blocked, []);
  assert.ok(result.error instanceof Error);
  assert.match(result.error.message, /unknown RFB client message type 99/);
  assert.equal(protocolErrors.length, 1);
  assert.equal(protocolErrors[0], result.error);
  assert.equal(filter.getStats().state, "error");
  assert.equal(filter.getStats().forwardedMessages, 0);

  const again = filter.onClientData(keyEvent());
  assert.deepEqual(again.forward, []);
  assert.deepEqual(again.blocked, []);
  assert.equal(again.error, result.error);
  assert.equal(protocolErrors.length, 1);
  assert.equal(filter.onServerData(Buffer.from("anything")).error, result.error);
});

test("unknown QEMUClientMessage subtype fails closed", () => {
  const protocolErrors = [];
  const filter = createRfbFilter({
    isInputAllowed: () => true,
    onProtocolError: (err) => protocolErrors.push(err),
  });
  complete38NoneHandshake(filter);

  const unknownSubtype = Buffer.from([255, 9, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const result = filter.onClientData(unknownSubtype);
  assert.deepEqual(result.forward, []);
  assert.deepEqual(result.blocked, []);
  assert.ok(result.error instanceof Error);
  assert.match(result.error.message, /unknown QEMUClientMessage subtype 9/);
  assert.equal(protocolErrors.length, 1);
  assert.equal(filter.getStats().state, "error");
});

test("ClientCutText length above the sanity cap fails closed", () => {
  const protocolErrors = [];
  const filter = createRfbFilter({
    isInputAllowed: () => false,
    onProtocolError: (err) => protocolErrors.push(err),
  });
  complete38NoneHandshake(filter);

  const header = Buffer.alloc(8);
  header[0] = 6;
  header.writeUInt32BE(16 * 1024 * 1024 + 1, 4);
  const result = filter.onClientData(header);
  assert.deepEqual(result.forward, []);
  assert.deepEqual(result.blocked, []);
  assert.ok(result.error instanceof Error);
  assert.match(result.error.message, /ClientCutText length/);
  assert.equal(protocolErrors.length, 1);
  assert.equal(filter.getStats().blockedMessages, 0);
  assert.deepEqual(filter.getStats().blockedByType, {});
  assert.equal(filter.getStats().state, "error");
});

test("maxViolations triggers the input lock violation error at the threshold", () => {
  const blockedCalls = [];
  const protocolErrors = [];
  const filter = createRfbFilter({
    isInputAllowed: () => false,
    onBlocked: (type) => blockedCalls.push(type),
    onProtocolError: (err) => protocolErrors.push(err),
    maxViolations: 2,
  });
  complete38NoneHandshake(filter);

  const request = framebufferUpdateRequest();
  const first = filter.onClientData(pointerEvent());
  assert.equal(first.error, null);
  assert.deepEqual(first.forward, []);
  assert.deepEqual(first.blocked, ["PointerEvent"]);
  assert.equal(protocolErrors.length, 0);

  const allowed = filter.onClientData(request);
  assert.equal(allowed.error, null);
  assert.deepEqual(allowed.forward, [request]);
  assert.deepEqual(allowed.blocked, []);

  const second = filter.onClientData(keyEvent());
  assert.deepEqual(second.forward, []);
  assert.deepEqual(second.blocked, []);
  assert.ok(second.error instanceof Error);
  assert.equal(second.error.message, "input lock violation limit exceeded");
  assert.equal(protocolErrors.length, 1);
  assert.equal(protocolErrors[0], second.error);
  assert.deepEqual(blockedCalls, ["PointerEvent", "KeyEvent"]);
  assert.deepEqual(filter.getStats(), {
    state: "error",
    protocolVersion: "3.8",
    forwardedMessages: 1,
    blockedMessages: 2,
    blockedByType: { PointerEvent: 1, KeyEvent: 1 },
  });

  const after = filter.onClientData(clientCutText("more"));
  assert.deepEqual(after.forward, []);
  assert.deepEqual(after.blocked, []);
  assert.equal(after.error, second.error);
  assert.deepEqual(blockedCalls, ["PointerEvent", "KeyEvent"]);
  assert.equal(protocolErrors.length, 1);
});

test("RFB 3.3 None-auth handshake stays compatible", () => {
  const blockedCalls = [];
  const protocolErrors = [];
  const filter = createRfbFilter({
    isInputAllowed: () => false,
    onBlocked: (type) => blockedCalls.push(type),
    onProtocolError: (err) => protocolErrors.push(err),
  });

  assert.equal(feedServer(filter, V33).error, null);
  const clientVersion = feedClient(filter, V33);
  assert.equal(clientVersion.error, null);
  assert.deepEqual(clientVersion.forward, V33);

  // RFB 3.3 sends a 4-byte security type (1 = None), then ClientInit directly.
  assert.equal(feedServer(filter, Buffer.from([0, 0, 0, 1])).error, null);
  const clientInit = feedClient(filter, Buffer.from([0])); // sharedFlag = 0
  assert.equal(clientInit.error, null);
  assert.deepEqual(clientInit.forward, Buffer.from([0]));

  assert.deepEqual(filter.getStats(), {
    state: "normal",
    protocolVersion: "3.3",
    forwardedMessages: 0,
    blockedMessages: 0,
    blockedByType: {},
  });

  const request = framebufferUpdateRequest();
  const pointer = pointerEvent();
  const result = feedClient(filter, Buffer.concat([request, pointer]));
  assert.equal(result.error, null);
  assert.deepEqual(result.frames, [request]);
  assert.deepEqual(result.forward, request);
  assert.deepEqual(result.blocked, ["PointerEvent"]);
  assert.deepEqual(blockedCalls, ["PointerEvent"]);
  assert.deepEqual(protocolErrors, []);
  assert.equal(filter.getStats().forwardedMessages, 1);
  assert.equal(filter.getStats().blockedMessages, 1);
});

test("RFB 3.8 VNC Auth handshake is observed and still gates input", () => {
  const blockedCalls = [];
  const protocolErrors = [];
  const filter = createRfbFilter({
    isInputAllowed: () => false,
    onBlocked: (type) => blockedCalls.push(type),
    onProtocolError: (err) => protocolErrors.push(err),
  });

  const server = (data) => {
    const result = feedServer(filter, data);
    assert.equal(result.error, null);
  };
  const client = (data) => {
    const result = feedClient(filter, data);
    assert.equal(result.error, null);
    assert.deepEqual(result.forward, data);
  };

  server(V38);
  client(V38);
  server(Buffer.from([1, 2])); // one security type: VNC Auth
  client(Buffer.from([2]));
  server(Buffer.from(Array.from({ length: 16 }, (_, index) => index)));
  client(Buffer.from(Array.from({ length: 16 }, (_, index) => 255 - index)));
  server(SECURITY_RESULT_OK);
  client(CLIENT_INIT_SHARED);

  assert.equal(filter.getStats().state, "normal");
  assert.equal(filter.getStats().protocolVersion, "3.8");
  assert.deepEqual(protocolErrors, []);

  const request = framebufferUpdateRequest();
  const result = feedClient(filter, Buffer.concat([request, pointerEvent()]));
  assert.deepEqual(result.frames, [request]);
  assert.deepEqual(result.forward, request);
  assert.deepEqual(result.blocked, ["PointerEvent"]);
  assert.deepEqual(blockedCalls, ["PointerEvent"]);
});

test("RFB 3.7 None-auth handshake goes straight to ClientInit", () => {
  const filter = createRfbFilter({ isInputAllowed: () => true });
  assert.equal(feedServer(filter, V37).error, null);
  assert.deepEqual(feedClient(filter, V37).forward, V37);
  assert.equal(feedServer(filter, SECURITY_LIST_NONE_38).error, null);
  const choice = feedClient(filter, Buffer.from([1]));
  assert.equal(choice.error, null);
  assert.deepEqual(choice.forward, Buffer.from([1]));
  // No SecurityResult in RFB 3.7 for None.
  const init = feedClient(filter, CLIENT_INIT_SHARED);
  assert.equal(init.error, null);
  assert.deepEqual(init.forward, CLIENT_INIT_SHARED);
  assert.equal(filter.getStats().state, "normal");
  assert.equal(filter.getStats().protocolVersion, "3.7");
  assert.deepEqual(feedClient(filter, framebufferUpdateRequest()).forward, framebufferUpdateRequest());
});

test("rejects unsupported versions and malformed handshakes cleanly", () => {
  const expectServerGreetingError = (greeting, pattern) => {
    const protocolErrors = [];
    const filter = createRfbFilter({ onProtocolError: (err) => protocolErrors.push(err) });
    const result = filter.onServerData(greeting);
    assert.ok(result.error instanceof Error);
    assert.match(result.error.message, pattern);
    assert.equal(protocolErrors.length, 1);
    assert.equal(protocolErrors[0], result.error);
    assert.equal(filter.getStats().state, "error");
  };

  expectServerGreetingError(Buffer.from("RFB 003.005\n", "latin1"), /unsupported RFB server version 3\.5/);
  expectServerGreetingError(Buffer.from("RFB 003.008!", "latin1"), /invalid RFB server version greeting/);

  const clientTooNewErrors = [];
  const clientTooNew = createRfbFilter({ onProtocolError: (err) => clientTooNewErrors.push(err) });
  assert.equal(feedServer(clientTooNew, V37).error, null);
  const tooNew = feedClient(clientTooNew, V38);
  assert.deepEqual(tooNew.frames, []);
  assert.deepEqual(tooNew.forward, Buffer.alloc(0));
  assert.ok(tooNew.error instanceof Error);
  assert.match(tooNew.error.message, /exceeds server version 3\.7/);
  assert.equal(clientTooNewErrors.length, 1);
  assert.equal(clientTooNew.getStats().state, "error");

  const noTypesErrors = [];
  const noTypes = createRfbFilter({ onProtocolError: (err) => noTypesErrors.push(err) });
  assert.equal(feedServer(noTypes, V38).error, null);
  assert.equal(feedClient(noTypes, V38).error, null);
  const noTypesResult = noTypes.onServerData(Buffer.from([0]));
  assert.ok(noTypesResult.error instanceof Error);
  assert.match(noTypesResult.error.message, /no security types/);
  assert.equal(noTypesErrors.length, 1);
  assert.equal(noTypes.getStats().state, "error");

  const authFailureErrors = [];
  const authFailure = createRfbFilter({ onProtocolError: (err) => authFailureErrors.push(err) });
  assert.equal(feedServer(authFailure, V38).error, null);
  assert.equal(feedClient(authFailure, V38).error, null);
  assert.equal(feedServer(authFailure, SECURITY_LIST_NONE_38).error, null);
  assert.equal(feedClient(authFailure, Buffer.from([1])).error, null);
  const failure = feedServer(authFailure, Buffer.from([0, 0, 0, 1]));
  assert.ok(failure.error instanceof Error);
  assert.match(failure.error.message, /security handshake failed/);
  assert.equal(authFailureErrors.length, 1);
  assert.equal(authFailure.getStats().state, "error");
});

test("RFB Extended Clipboard CAPS is forwarded while locked and PROVIDE is gated", () => {
  // Exact Extended Clipboard CAPS frame sent by noVNC on connect:
  // type=6, pad=0, length=-8 (0xfffffff8), flags=0x1f000001 (CAPS+formats), size=0
  const caps = Buffer.from("BgAAAP////gfAAABAAAAAA==", "base64");
  const providePayload = Buffer.alloc(12);
  providePayload.writeUInt32BE(0x10000001, 0); // actionProvide | formatUtf8
  Buffer.from("secret!!", "utf8").copy(providePayload, 4);
  const provide = Buffer.alloc(8 + providePayload.length);
  provide[0] = 6;
  provide.writeInt32BE(-providePayload.length, 4);
  providePayload.copy(provide, 8);

  let allowed = false;
  const blockedCalls = [];
  const protocolErrors = [];
  const filter = createRfbFilter({
    isInputAllowed: () => allowed,
    onBlocked: (type) => blockedCalls.push(type),
    onProtocolError: (err) => protocolErrors.push(err),
  });
  complete38NoneHandshake(filter);

  // Byte-at-a-time while locked: CAPS passes through, PROVIDE is blocked cleanly.
  const locked = feedClient(filter, Buffer.concat([caps, provide, framebufferUpdateRequest()]), 1);
  assert.equal(locked.error, null);
  assert.deepEqual(protocolErrors, []);
  assert.deepEqual(locked.blocked, ["ClientCutText"]);
  assert.deepEqual(blockedCalls, ["ClientCutText"]);
  assert.deepEqual(locked.forward, Buffer.concat([caps, framebufferUpdateRequest()]));

  // When unlocked, PROVIDE is forwarded intact.
  allowed = true;
  const unlocked = feedClient(filter, provide, 1);
  assert.equal(unlocked.error, null);
  assert.deepEqual(unlocked.blocked, []);
  assert.deepEqual(unlocked.forward, provide);

  // Oversized negative length (including INT32_MIN) fails closed.
  const huge = Buffer.alloc(8);
  huge[0] = 6;
  huge.writeInt32BE(-0x80000000, 4);
  const overflow = feedClient(filter, huge);
  assert.ok(overflow.error instanceof Error);
  assert.match(overflow.error.message, /exceeds/);
  assert.equal(filter.getStats().state, "error");
});

