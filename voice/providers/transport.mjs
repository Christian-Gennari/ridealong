// Internal helpers shared by voice providers: event emitter and WebSocket binding.

export function createEmitter() {
  const listeners = new Map();
  function on(event, fn) {
    if (typeof event !== "string" || typeof fn !== "function") return () => {};
    let set = listeners.get(event);
    if (!set) {
      set = new Set();
      listeners.set(event, set);
    }
    set.add(fn);
    return () => {
      const current = listeners.get(event);
      if (!current) return;
      current.delete(fn);
      if (current.size === 0) listeners.delete(event);
    };
  }
  function off(event, fn) {
    const current = listeners.get(event);
    if (!current) return;
    if (typeof fn === "function") current.delete(fn);
    else listeners.delete(event);
  }
  function emit(event, payload) {
    const current = listeners.get(event);
    if (!current || current.size === 0) return;
    for (const fn of [...current]) {
      try {
        fn(payload);
      } catch {
        /* listener errors never break provider transport */
      }
    }
  }
  function clear() {
    listeners.clear();
  }
  return { on, off, emit, clear, listenerCount: (event) => listeners.get(event)?.size || 0 };
}

export function normalizeWsData(data) {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  return String(data ?? "");
}

/**
 * Bind open/message/close/error handlers across browser-style EventTarget,
 * Node-style emitter and plain on* property WebSocket implementations.
 */
export function bindWebSocket(ws, handlers = {}) {
  if (!ws) return () => {};
  const onOpen = (event) => handlers.open?.(event);
  const onMessage = (event) => {
    const raw = event && typeof event === "object" && "data" in event ? event.data : event;
    handlers.message?.(normalizeWsData(raw));
  };
  const onClose = (event) => handlers.close?.({
    code: Number.isFinite(Number(event?.code)) ? Number(event.code) : 1000,
    reason: typeof event?.reason === "string" ? event.reason : "",
  });
  const onError = (event) => {
    const err = event?.error instanceof Error
      ? event.error
      : event instanceof Error
        ? event
        : new Error(typeof event?.message === "string" ? event.message : "WebSocket error");
    handlers.error?.(err);
  };

  if (typeof ws.addEventListener === "function") {
    ws.addEventListener("open", onOpen);
    ws.addEventListener("message", onMessage);
    ws.addEventListener("close", onClose);
    ws.addEventListener("error", onError);
    return () => {
      try {
        ws.removeEventListener("open", onOpen);
        ws.removeEventListener("message", onMessage);
        ws.removeEventListener("close", onClose);
        ws.removeEventListener("error", onError);
      } catch { /* ignore */ }
    };
  }
  if (typeof ws.on === "function") {
    ws.on("open", onOpen);
    ws.on("message", onMessage);
    ws.on("close", onClose);
    ws.on("error", onError);
    return () => {
      try {
        if (typeof ws.off === "function") {
          ws.off("open", onOpen);
          ws.off("message", onMessage);
          ws.off("close", onClose);
          ws.off("error", onError);
        } else if (typeof ws.removeListener === "function") {
          ws.removeListener("open", onOpen);
          ws.removeListener("message", onMessage);
          ws.removeListener("close", onClose);
          ws.removeListener("error", onError);
        }
      } catch { /* ignore */ }
    };
  }
  ws.onopen = onOpen;
  ws.onmessage = onMessage;
  ws.onclose = onClose;
  ws.onerror = onError;
  return () => {
    if (ws.onopen === onOpen) ws.onopen = null;
    if (ws.onmessage === onMessage) ws.onmessage = null;
    if (ws.onclose === onClose) ws.onclose = null;
    if (ws.onerror === onError) ws.onerror = null;
  };
}

export function toBase64(chunk) {
  if (typeof chunk === "string") return chunk;
  if (Buffer.isBuffer(chunk)) return chunk.toString("base64");
  if (chunk instanceof ArrayBuffer) return Buffer.from(chunk).toString("base64");
  if (ArrayBuffer.isView(chunk)) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("base64");
  }
  return Buffer.from(String(chunk ?? ""), "utf8").toString("base64");
}

export function parseJsonObject(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string") return {};
  const trimmed = value.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function safeJsonParse(raw) {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}
