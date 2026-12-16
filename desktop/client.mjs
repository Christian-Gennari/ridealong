// NDJSON JSON-RPC 2.0 client for the ridealong-desktop Unix domain socket.
import net from "node:net";
import {
  DEFAULT_DESKTOP_SOCK,
  DESKTOP_ERROR,
  DesktopError,
  makeRpcRequest,
} from "../shared/desktop-protocol.mjs";

const RPC_METHOD_TO_CLIENT = Object.freeze({
  capabilities: "capabilities",
  screenshot: "screenshot",
  windows: "windows",
  focus_window: "focusWindow",
  close_window: "closeWindow",
  snapshot: "snapshot",
  click: "click",
  move: "move",
  drag: "drag",
  scroll: "scroll",
  type_text: "typeText",
  key: "key",
  clipboard_get: "clipboardGet",
  clipboard_set: "clipboardSet",
  clipboard_restore: "clipboardRestore",
  release_input: "releaseInput",
  lease_set: "leaseSet",
  lease_revoke: "leaseRevoke",
  session_cleanup: "sessionCleanup",
  panic: "panic",
  human_status: "humanStatus",
  clear_human_active: "clearHumanActive",
  events_poll: "eventsPoll",
  overlay_annotate: "overlayAnnotate",
  overlay_clear: "overlayClear",
  overlay_cursor: "overlayCursor",
  overlay_status: "overlayStatus",
  overlay_bar: "overlayBar",
  overlay_presence: "overlayPresence",
  frame_delta: "frameDelta",
  wait_for_change: "waitForChange",
  actions_batch: "actionsBatch",
  audio_status: "audioStatus",
});

export function createDesktopClient({
  socketPath = DEFAULT_DESKTOP_SOCK,
  timeoutMs = 10000,
} = {}) {
  const defaultTimeoutMs = Number.isFinite(Number(timeoutMs)) ? Math.max(0, Number(timeoutMs)) : 10000;
  let socket = null;
  let connecting = null;
  let connectReject = null;
  let buffer = "";
  let nextId = 1;
  const pending = new Map();

  const rejectAllPending = (message, details = {}) => {
    if (pending.size === 0) return;
    const entries = [...pending.values()];
    pending.clear();
    for (const entry of entries) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new DesktopError(DESKTOP_ERROR.DRIVER_UNAVAILABLE, message, {
        ...details,
        method: entry.method,
      }));
    }
  };

  const mapRpcError = (error, method) => {
    const rawCode = error?.data?.code ?? error?.code;
    let code;
    if (typeof rawCode === "string" && rawCode) {
      code = rawCode;
    } else if (rawCode === -32601) {
      code = DESKTOP_ERROR.UNSUPPORTED;
    } else if (rawCode === -32602) {
      code = DESKTOP_ERROR.INVALID_ARGS;
    } else {
      code = DESKTOP_ERROR.DRIVER_UNAVAILABLE;
    }
    const message = typeof error?.message === "string" && error.message
      ? error.message
      : `desktop driver error: ${code}`;
    return new DesktopError(code, message, {
      method,
      data: error?.data,
      rpcCode: error?.code,
    });
  };

  const syncSocketRef = (sock = socket) => {
    if (!sock || sock.destroyed) return;
    if (pending.size > 0 || sock.connecting) sock.ref?.();
    else sock.unref?.();
  };

  const handleLine = (line, sock) => {
    if (sock !== socket) return;
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;
    const id = message.id;
    const entry = id !== undefined && id !== null ? pending.get(id) : undefined;
    if (entry) {
      pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      syncSocketRef(sock);
    }
    if (message.error) {
      if (entry) entry.reject(mapRpcError(message.error, entry.method));
      return;
    }
    if (entry) entry.resolve(message.result);
  };

  const attachSocket = (sock) => {
    sock.on("data", (chunk) => {
      if (sock !== socket) return;
      buffer += chunk.toString("utf8");
      let index;
      while ((index = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        handleLine(line, sock);
      }
    });
    sock.on("error", (err) => {
      if (sock !== socket) return;
      socket = null;
      buffer = "";
      const message = `desktop driver connection error: ${err?.message || err}`;
      if (connectReject) {
        const reject = connectReject;
        connectReject = null;
        reject(new DesktopError(DESKTOP_ERROR.DRIVER_UNAVAILABLE, message, {
          cause: err?.code,
        }));
      }
      rejectAllPending(message, { cause: err?.code });
      try { sock.destroy(); } catch { /* ignore */ }
    });
    sock.on("close", () => {
      if (sock !== socket) return;
      socket = null;
      buffer = "";
      const message = "desktop driver closed the connection";
      if (connectReject) {
        const reject = connectReject;
        connectReject = null;
        reject(new DesktopError(DESKTOP_ERROR.DRIVER_UNAVAILABLE, message));
      }
      rejectAllPending(message);
    });
  };

  const connect = () => new Promise((resolve, reject) => {
    let sock;
    try {
      sock = net.createConnection(socketPath);
    } catch (err) {
      reject(new DesktopError(DESKTOP_ERROR.DRIVER_UNAVAILABLE, `cannot connect to desktop driver: ${err?.message || err}`, {
        cause: err?.code,
        socketPath,
      }));
      return;
    }
    socket = sock;
    buffer = "";
    connectReject = reject;
    attachSocket(sock);
    sock.once("connect", () => {
      if (sock !== socket) return;
      connectReject = null;
      syncSocketRef(sock);
      resolve(sock);
    });
  });

  const ensureConnection = () => {
    if (socket && !socket.destroyed && !socket.connecting) return Promise.resolve(socket);
    if (connecting) return connecting;
    const promise = connect();
    connecting = promise;
    const clear = () => {
      if (connecting === promise) connecting = null;
    };
    promise.then(clear, clear);
    return promise;
  };

  const request = async (method, params, options = {}) => {
    if (typeof method !== "string" || !method) {
      throw new DesktopError(DESKTOP_ERROR.INVALID_ARGS, "JSON-RPC method must be a non-empty string");
    }
    const requestedTimeout = Number(options?.timeoutMs);
    const timeout = Number.isFinite(requestedTimeout) && requestedTimeout >= 0
      ? requestedTimeout
      : defaultTimeoutMs;
    const sock = await ensureConnection();
    return new Promise((resolve, reject) => {
      if (!sock || sock.destroyed || !sock.writable) {
        reject(new DesktopError(DESKTOP_ERROR.DRIVER_UNAVAILABLE, "desktop driver socket is not writable", { method }));
        return;
      }
      const id = nextId++;
      const entry = { resolve, reject, method, timer: null };
      if (timeout > 0) {
        entry.timer = setTimeout(() => {
          if (!pending.delete(id)) return;
          syncSocketRef(sock);
          reject(new DesktopError(
            DESKTOP_ERROR.DRIVER_UNAVAILABLE,
            `desktop driver request timed out after ${timeout}ms (${method})`,
            { method, timeout: true, timeoutMs: timeout },
          ));
        }, timeout);
        entry.timer.unref?.();
      }
      pending.set(id, entry);
      syncSocketRef(sock);
      const line = `${JSON.stringify(makeRpcRequest(id, method, params))}\n`;
      try {
        sock.write(line, (err) => {
          if (!err) return;
          if (!pending.delete(id)) return;
          if (entry.timer) clearTimeout(entry.timer);
          syncSocketRef(sock);
          reject(new DesktopError(DESKTOP_ERROR.DRIVER_UNAVAILABLE, `failed to write to desktop driver: ${err.message}`, {
            method,
            cause: err.code,
          }));
        });
      } catch (err) {
        if (pending.delete(id)) {
          if (entry.timer) clearTimeout(entry.timer);
          reject(new DesktopError(DESKTOP_ERROR.DRIVER_UNAVAILABLE, `failed to write to desktop driver: ${err?.message || err}`, {
            method,
            cause: err?.code,
          }));
        }
      }
    });
  };

  const close = () => {
    const sock = socket;
    socket = null;
    buffer = "";
    if (connectReject) {
      const reject = connectReject;
      connectReject = null;
      reject(new DesktopError(DESKTOP_ERROR.DRIVER_UNAVAILABLE, "desktop driver client closed"));
    }
    if (sock) {
      try { sock.removeAllListeners(); } catch { /* ignore */ }
      try { sock.destroy(); } catch { /* ignore */ }
    }
    rejectAllPending("desktop driver client closed");
  };

  const isAvailable = async () => {
    if (socket && !socket.destroyed && !socket.connecting && socket.writable) return true;
    let timer;
    try {
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new DesktopError(DESKTOP_ERROR.DRIVER_UNAVAILABLE, "desktop driver availability check timed out"));
        }, Math.min(defaultTimeoutMs || 1000, 1000));
        timer.unref?.();
      });
      await Promise.race([ensureConnection(), timeoutPromise]);
      return Boolean(socket && !socket.destroyed);
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const client = {
    socketPath,
    request,
    call: request,
    close,
    isAvailable,
  };
  for (const [rpcMethod, clientName] of Object.entries(RPC_METHOD_TO_CLIENT)) {
    client[clientName] = (params = {}, options = {}) => request(rpcMethod, params, options);
  }
  return client;
}
