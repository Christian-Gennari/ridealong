// Shared continuous frame streaming & delta tile protocol for Phase 4.
// Supports both JSON envelopes (for SSE/tooling) and compact binary WebSocket
// frames with magic header, sequence numbers, and backpressure acks.

export const FRAME_MAGIC = 0x52414631; // "RAF1"
export const FRAME_HEADER_BYTES = 24;

export const FRAME_KIND = Object.freeze({
  KEYFRAME: 1,
  DELTA: 2,
  ACK: 3,
});

export const FRAME_DEFAULTS = Object.freeze({
  tileSize: 128,
  keyframeInterval: 30,
  maxInFlight: 2,
  defaultFps: 15,
  maxFps: 60,
});

export function makeDeltaEnvelope({
  seq = 0,
  keyframe = true,
  changed = true,
  width = 0,
  height = 0,
  timestampMs = Date.now(),
  damageRects = [],
  tiles = [],
  fullFrame = null,
} = {}) {
  return {
    type: keyframe ? "frame.keyframe" : "frame.delta",
    seq: Number(seq) || 0,
    keyframe: Boolean(keyframe),
    changed: Boolean(changed),
    width: Number(width) || 0,
    height: Number(height) || 0,
    timestampMs: Number(timestampMs) || Date.now(),
    damageRects: Array.isArray(damageRects) ? damageRects : [],
    tiles: Array.isArray(tiles) ? tiles : [],
    ...(fullFrame ? { fullFrame } : {}),
  };
}

export function makeFrameAck({ seq = 0, receivedAtMs = Date.now(), latencyMs = null } = {}) {
  return {
    type: "frame.ack",
    seq: Number(seq) || 0,
    receivedAtMs: Number(receivedAtMs) || Date.now(),
    ...(Number.isFinite(Number(latencyMs)) ? { latencyMs: Math.max(0, Math.round(Number(latencyMs))) } : {}),
  };
}

/**
 * Encode a frame or ack packet into a binary Buffer:
 * [0..4]   u32be magic (RAF1)
 * [4]      u8    kind (1=keyframe, 2=delta, 3=ack)
 * [5]      u8    flags (reserved)
 * [6..8]   u16be width
 * [8..10]  u16be height
 * [10..12] u16be reserved
 * [12..16] u32be seq
 * [16..24] u64be timestampMs
 * [24..]   payload bytes (UTF-8 JSON metadata or raw image bytes)
 */
export function encodeBinaryFrame({
  kind = FRAME_KIND.KEYFRAME,
  flags = 0,
  width = 0,
  height = 0,
  seq = 0,
  timestampMs = Date.now(),
  payload = Buffer.alloc(0),
} = {}) {
  const body = Buffer.isBuffer(payload)
    ? payload
    : typeof payload === "string"
      ? Buffer.from(payload, "utf8")
      : Buffer.from(JSON.stringify(payload ?? {}), "utf8");
  const buf = Buffer.allocUnsafe(FRAME_HEADER_BYTES + body.length);
  buf.writeUInt32BE(FRAME_MAGIC, 0);
  buf.writeUInt8(kind & 0xff, 4);
  buf.writeUInt8(flags & 0xff, 5);
  buf.writeUInt16BE(Math.max(0, Math.min(0xffff, Math.round(Number(width) || 0))), 6);
  buf.writeUInt16BE(Math.max(0, Math.min(0xffff, Math.round(Number(height) || 0))), 8);
  buf.writeUInt16BE(0, 10);
  buf.writeUInt32BE((Number(seq) || 0) >>> 0, 12);
  buf.writeBigUInt64BE(BigInt(Math.max(0, Math.trunc(Number(timestampMs) || 0))), 16);
  body.copy(buf, FRAME_HEADER_BYTES);
  return buf;
}

export function decodeBinaryFrame(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < FRAME_HEADER_BYTES) {
    throw new RangeError(`Binary frame too short: ${buf.length} bytes`);
  }
  const magic = buf.readUInt32BE(0);
  if (magic !== FRAME_MAGIC) {
    throw new RangeError(`Invalid binary frame magic: 0x${magic.toString(16)}`);
  }
  return {
    kind: buf.readUInt8(4),
    flags: buf.readUInt8(5),
    width: buf.readUInt16BE(6),
    height: buf.readUInt16BE(8),
    seq: buf.readUInt32BE(12),
    timestampMs: Number(buf.readBigUInt64BE(16)),
    payload: buf.subarray(FRAME_HEADER_BYTES),
  };
}

/**
 * Latest-frame-wins backpressure queue for viewer WebSocket streams.
 * Tracks unacked in-flight frames and drops superseded intermediate frames.
 */
export function createFrameBackpressure({ maxInFlight = FRAME_DEFAULTS.maxInFlight } = {}) {
  const limit = Math.max(1, Math.round(Number(maxInFlight) || FRAME_DEFAULTS.maxInFlight));
  let lastSentSeq = 0;
  let lastAckedSeq = 0;
  let droppedFrames = 0;
  let pendingLatest = null;

  return {
    push(frame) {
      const seq = Number(frame?.seq) || (lastSentSeq + 1);
      const inFlight = Math.max(0, lastSentSeq - lastAckedSeq);
      if (inFlight >= limit) {
        if (pendingLatest !== null) droppedFrames += 1;
        pendingLatest = { ...frame, seq };
        return { action: "queued", droppedFrames, inFlight };
      }
      lastSentSeq = seq;
      return { action: "send", frame: { ...frame, seq }, droppedFrames, inFlight: inFlight + 1 };
    },
    ack(seq) {
      const n = Number(seq);
      if (Number.isFinite(n) && n > lastAckedSeq) lastAckedSeq = n;
      if (pendingLatest !== null && Math.max(0, lastSentSeq - lastAckedSeq) < limit) {
        const next = pendingLatest;
        pendingLatest = null;
        lastSentSeq = Math.max(lastSentSeq, next.seq);
        return { action: "send", frame: next, droppedFrames };
      }
      return { action: "idle", droppedFrames };
    },
    stats() {
      return {
        lastSentSeq,
        lastAckedSeq,
        inFlight: Math.max(0, lastSentSeq - lastAckedSeq),
        hasPending: pendingLatest !== null,
        droppedFrames,
      };
    },
    reset() {
      lastSentSeq = 0;
      lastAckedSeq = 0;
      pendingLatest = null;
    },
  };
}
