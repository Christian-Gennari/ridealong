// Minimal WebSocket client that pushes host bridge frames into the viewer's
// /host-stream relay. It has no external dependencies so the host daemon can
// run without viewer/node_modules.
import crypto from "node:crypto";
import http from "node:http";
import { FRAME_KIND, encodeBinaryFrame } from "../shared/frame-protocol.mjs";

const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const RECONNECT_MS = 750;

function encodeClientFrame(opcode, payload = Buffer.alloc(0)) {
  const length = payload.length;
  let headerLength = 2;
  if (length >= 126 && length <= 0xffff) headerLength = 4;
  else if (length > 0xffff) headerLength = 10;
  const mask = crypto.randomBytes(4);
  const out = Buffer.allocUnsafe(headerLength + 4 + length);
  out[0] = 0x80 | (opcode & 0x0f);
  if (length < 126) {
    out[1] = 0x80 | length;
  } else if (length <= 0xffff) {
    out[1] = 0x80 | 126;
    out.writeUInt16BE(length, 2);
  } else {
    out[1] = 0x80 | 127;
    out.writeBigUInt64BE(BigInt(length), 2);
  }
  mask.copy(out, headerLength);
  for (let i = 0; i < length; i += 1) out[headerLength + 4 + i] = payload[i] ^ mask[i & 3];
  return out;
}

export function createHostFramePusher({ url, logger = console } = {}) {
  let target = null;
  try { target = new URL(url); } catch { target = null; }
  let socket = null;
  let request = null;
  let retryTimer = null;
  let stopped = false;
  let latest = null;
  let seq = 0;
  let warned = false;

  const logWarn = (message) => {
    if (warned) return;
    warned = true;
    try { logger?.warn?.(message); } catch { /* ignore */ }
  };

  const scheduleReconnect = () => {
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connect();
    }, RECONNECT_MS);
    retryTimer.unref?.();
  };

  const flush = () => {
    if (!socket || !socket.writable || socket.destroyed || !latest) return;
    if (socket.writableLength > MAX_BUFFERED_BYTES) return;
    try {
      socket.write(latest);
    } catch {
      try { socket.destroy(); } catch { /* ignore */ }
    }
  };

  const handleServerData = (chunk) => {
    // The relay rarely sends anything back to the frame source; answer pings
    // and close frames so the socket stays healthy.
    let offset = 0;
    while (offset + 2 <= chunk.length) {
      const opcode = chunk[offset] & 0x0f;
      const masked = (chunk[offset + 1] & 0x80) !== 0;
      let length = chunk[offset + 1] & 0x7f;
      let cursor = offset + 2;
      if (length === 126) {
        if (cursor + 2 > chunk.length) return;
        length = chunk.readUInt16BE(cursor);
        cursor += 2;
      } else if (length === 127) {
        if (cursor + 8 > chunk.length) return;
        length = Number(chunk.readBigUInt64BE(cursor));
        cursor += 8;
      }
      if (masked) cursor += 4;
      if (cursor + length > chunk.length) return;
      if (opcode === 0x9 && socket && socket.writable) {
        try { socket.write(encodeClientFrame(0xa, chunk.subarray(cursor, cursor + length))); } catch { /* ignore */ }
      } else if (opcode === 0x8) {
        try { socket.end(); } catch { /* ignore */ }
      }
      offset = cursor + length;
    }
  };

  const connect = () => {
    if (stopped || !target || socket || request) return;
    const key = crypto.randomBytes(16).toString("base64");
    const pathWithToken = `${target.pathname}${target.search ? `${target.search}&` : "?"}token=${encodeURIComponent(target.searchParams.get("token") || "")}`;
    const path = target.searchParams.get("token") ? `${target.pathname}${target.search}` : pathWithToken;
    const req = http.request({
      host: target.hostname,
      port: target.port || 80,
      path,
      method: "GET",
      headers: {
        Host: target.host,
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13",
      },
    });
    request = req;
    req.on("upgrade", (res, sock, head) => {
      if (stopped) {
        try { sock.destroy(); } catch { /* ignore */ }
        return;
      }
      request = null;
      socket = sock;
      try { sock.setNoDelay?.(true); } catch { /* ignore */ }
      let pending = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
      if (pending.length) handleServerData(pending);
      sock.on("data", (chunk) => {
        if (pending.length) {
          pending = Buffer.concat([pending, chunk]);
          if (pending.length > 1024 * 1024) pending = Buffer.alloc(0);
          else return;
        }
        handleServerData(chunk);
      });
      sock.on("drain", flush);
      sock.on("close", () => {
        if (socket === sock) socket = null;
        scheduleReconnect();
      });
      sock.on("error", () => {
        if (socket === sock) socket = null;
        try { sock.destroy(); } catch { /* ignore */ }
        scheduleReconnect();
      });
      flush();
    });
    req.on("response", (res) => {
      // Non-101 response: viewer is not ready yet.
      res.resume();
      if (request === req) request = null;
      scheduleReconnect();
    });
    req.on("error", (err) => {
      if (request === req) request = null;
      logWarn(`ridealong host: viewer frame stream unavailable (${err?.code || err?.message || err})`);
      scheduleReconnect();
    });
    req.end();
  };

  return {
    start() {
      stopped = false;
      connect();
    },
    send(envelope) {
      if (!envelope || typeof envelope.data !== "string") return;
      const payload = Buffer.from(envelope.data, "base64");
      if (!payload.length) return;
      seq += 1;
      const frameSeq = Number(envelope.seq) || seq;
      latest = encodeClientFrame(0x2, encodeBinaryFrame({
        kind: FRAME_KIND.KEYFRAME,
        width: Number(envelope.width) || 0,
        height: Number(envelope.height) || 0,
        seq: frameSeq,
        timestampMs: Number(envelope.timestampMs) || Date.now(),
        payload,
      }));
      flush();
    },
    stop() {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      if (request) {
        try { request.destroy(); } catch { /* ignore */ }
        request = null;
      }
      if (socket) {
        try { socket.write(encodeClientFrame(0x8, Buffer.alloc(0))); } catch { /* ignore */ }
        try { socket.end(); } catch { /* ignore */ }
        try { socket.destroy(); } catch { /* ignore */ }
        socket = null;
      }
      latest = null;
    },
  };
}
