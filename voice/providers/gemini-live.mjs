// BYOK Gemini Live WebSocket adapter (unified voice provider interface).
// Requires explicit cloudConsent: true and an API key; createWebSocket is injectable for tests.
import { assertVoiceConsent, normalizeVoiceConfig } from "../config.mjs";
import {
  bindWebSocket,
  createEmitter,
  parseJsonObject,
  safeJsonParse,
  toBase64,
} from "./transport.mjs";

const DEFAULT_MODEL = "gemini-live-2.5-flash-preview";

function defaultCreateWebSocket(url, protocols) {
  const WS = globalThis.WebSocket;
  if (typeof WS !== "function") {
    const err = new Error("No global WebSocket available; pass createWebSocket to the Gemini Live provider");
    err.code = "voice_websocket_unavailable";
    throw err;
  }
  return protocols === undefined ? new WS(url) : new WS(url, protocols);
}

function mapToolDeclarations(tools) {
  if (!Array.isArray(tools)) return [];
  return tools
    .filter((tool) => tool && typeof tool === "object" && typeof tool.name === "string")
    .map((tool) => ({
      name: tool.name,
      description: typeof tool.description === "string" ? tool.description : "",
      parameters: tool.inputSchema || tool.parameters || { type: "object", properties: {} },
    }));
}

export function createGeminiLiveProvider(options = {}) {
  const rawOptions = options && typeof options === "object" ? options : {};
  const configInput = rawOptions.config && typeof rawOptions.config === "object"
    ? rawOptions.config
    : rawOptions;
  const mode = rawOptions.mode || configInput.mode || "container";
  const mergedInput = {
    ...configInput,
    provider: "gemini-live",
    ...(rawOptions.apiKey ? { apiKey: rawOptions.apiKey } : {}),
  };
  const config = assertVoiceConsent(normalizeVoiceConfig(mergedInput, { mode }), { mode });
  const createWebSocket = typeof rawOptions.createWebSocket === "function"
    ? rawOptions.createWebSocket
    : defaultCreateWebSocket;
  const model = rawOptions.model || config.model || DEFAULT_MODEL;
  const modelPath = model.startsWith("models/") ? model : `models/${model}`;
  const instructions = rawOptions.instructions || config.instructions
    || "You are RideAlong's realtime desktop voice assistant. Use the desktop tools carefully and ask before consequential actions.";
  const declarations = mapToolDeclarations(rawOptions.tools || configInput.tools || []);
  const logger = rawOptions.logger || null;
  const url = rawOptions.url
    || `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(config.apiKey)}`;

  const emitter = createEmitter();
  let socket = null;
  let removeBinding = null;
  let connected = false;
  let connecting = null;
  let closeNotified = false;
  let manualDisconnect = false;
  const pendingCalls = new Map();
  let callSeq = 0;
  let cancelled = 0;

  const sendRaw = (payload) => {
    if (!socket) return false;
    try {
      socket.send(JSON.stringify(payload));
      return true;
    } catch (err) {
      emitter.emit("error", err instanceof Error ? err : new Error(String(err)));
      return false;
    }
  };

  const notifyClose = (info) => {
    if (closeNotified) return;
    closeNotified = true;
    connected = false;
    socket = null;
    if (removeBinding) {
      try { removeBinding(); } catch { /* ignore */ }
      removeBinding = null;
    }
    emitter.emit("close", info);
  };

  const emitCaption = (role, text, delta = true, final = false) => {
    if (typeof text !== "string" || !text) return;
    emitter.emit("caption", { role, text, delta, final, provider: "gemini-live" });
  };

  const handleServerContent = (content) => {
    if (!content || typeof content !== "object") return;
    if (content.interrupted === true) {
      emitter.emit("interrupted", { source: "gemini-live" });
    }
    if (content.inputTranscription && typeof content.inputTranscription.text === "string") {
      emitCaption("user", content.inputTranscription.text, true, false);
    }
    if (content.outputTranscription && typeof content.outputTranscription.text === "string") {
      emitCaption("assistant", content.outputTranscription.text, true, false);
    }
    if (content.turnComplete === true) {
      emitter.emit("turnComplete", { provider: "gemini-live" });
    }
    const modelTurn = content.modelTurn;
    if (!modelTurn || !Array.isArray(modelTurn.parts)) return;
    for (const part of modelTurn.parts) {
      if (!part || typeof part !== "object") continue;
      if (part.inlineData && typeof part.inlineData === "object") {
        const data = part.inlineData.data;
        if (typeof data === "string" && data) {
          emitter.emit("audio", Buffer.from(data, "base64"));
        }
      } else if (typeof part.text === "string" && part.text) {
        emitCaption("assistant", part.text, true, false);
      }
    }
  };

  const handleMessage = (raw) => {
    const parsed = safeJsonParse(raw);
    if (!parsed) return;
    if (parsed.setupComplete) {
      emitter.emit("ready", { provider: "gemini-live", model });
      return;
    }
    if (parsed.serverContent) {
      handleServerContent(parsed.serverContent);
      return;
    }
    if (parsed.toolCall && Array.isArray(parsed.toolCall.functionCalls)) {
      for (const call of parsed.toolCall.functionCalls) {
        if (!call || typeof call !== "object" || typeof call.name !== "string" || !call.name) continue;
        const id = typeof call.id === "string" && call.id ? call.id : `gemini-call-${++callSeq}`;
        pendingCalls.set(id, call.name);
        emitter.emit("toolCall", {
          id,
          callId: id,
          name: call.name,
          arguments: parseJsonObject(call.args ?? call.arguments ?? {}),
          provider: "gemini-live",
        });
      }
      return;
    }
    if (parsed.toolCallCancellation && Array.isArray(parsed.toolCallCancellation.ids)) {
      for (const id of parsed.toolCallCancellation.ids) {
        pendingCalls.delete(id);
      }
      emitter.emit("toolCallCancellation", { ids: parsed.toolCallCancellation.ids });
      return;
    }
    if (parsed.error) {
      const err = new Error(typeof parsed.error.message === "string" ? parsed.error.message : "Gemini Live error");
      if (typeof parsed.error.code === "number" || typeof parsed.error.code === "string") err.code = parsed.error.code;
      emitter.emit("error", err);
    }
  };

  async function connect() {
    if (connected) return;
    if (connecting) return connecting;
    closeNotified = false;
    manualDisconnect = false;
    let ws;
    try {
      ws = createWebSocket(url);
    } catch (err) {
      throw err;
    }
    socket = ws;

    let settled = false;
    let opened = false;
    let resolveOpen;
    let rejectOpen;
    const promise = new Promise((resolve, reject) => {
      resolveOpen = resolve;
      rejectOpen = reject;
    });
    connecting = promise;

    const failBeforeOpen = (err) => {
      if (settled) return;
      settled = true;
      connecting = null;
      rejectOpen(err instanceof Error ? err : new Error(String(err || "Gemini Live connection failed")));
    };

    const handleOpen = () => {
      if (opened || manualDisconnect) return;
      opened = true;
      connected = true;
      const setup = {
        model: modelPath,
        generationConfig: {
          responseModalities: ["AUDIO"],
        },
        systemInstruction: {
          parts: [{ text: instructions }],
        },
      };
      if (declarations.length) {
        setup.tools = [{ functionDeclarations: declarations }];
      }
      sendRaw({ setup });
      if (!settled) {
        settled = true;
        connecting = null;
        resolveOpen();
      }
      emitter.emit("open", { provider: "gemini-live", model: modelPath });
    };

    removeBinding = bindWebSocket(ws, {
      open: handleOpen,
      message: handleMessage,
      close: ({ code, reason }) => {
        const wasConnected = connected;
        notifyClose({ code, reason, provider: "gemini-live", manual: manualDisconnect });
        if (!settled) {
          failBeforeOpen(Object.assign(new Error(`Gemini Live socket closed before open (${code})`), { code: "voice_ws_closed" }));
        } else if (wasConnected && logger?.warn) {
          logger.warn("voice.gemini_live.closed", `${code} ${reason}`.trim());
        }
      },
      error: (err) => {
        emitter.emit("error", err);
        if (!settled) failBeforeOpen(err);
      },
    });

    if (Number(ws.readyState) === 1) handleOpen();
    return promise;
  }

  function disconnect(reason = "client_disconnect") {
    manualDisconnect = true;
    const ws = socket;
    const hadSocket = Boolean(ws);
    connected = false;
    if (ws) {
      try {
        if (typeof ws.close === "function") ws.close(1000, typeof reason === "string" ? reason : "client_disconnect");
      } catch { /* ignore */ }
    }
    if (removeBinding) {
      try { removeBinding(); } catch { /* ignore */ }
      removeBinding = null;
    }
    socket = null;
    if (hadSocket || !closeNotified) {
      notifyClose({
        code: 1000,
        reason: typeof reason === "string" ? reason : "client_disconnect",
        provider: "gemini-live",
        manual: true,
      });
    }
  }

  function sendAudio(chunk) {
    if (!connected || !socket) return false;
    return sendRaw({
      realtimeInput: {
        mediaChunks: [{
          mimeType: "audio/pcm;rate=16000",
          data: toBase64(chunk),
        }],
      },
    });
  }

  function sendFrame(frame) {
    if (!connected || !socket) return false;
    if (!frame || typeof frame !== "object") return false;
    const raw = frame.data ?? frame.image ?? frame.base64;
    if (typeof raw !== "string" || !raw) return false;
    const data = raw.startsWith("data:")
      ? raw.slice(raw.indexOf(",") + 1)
      : raw;
    const mimeType = typeof frame.mimeType === "string" && frame.mimeType
      ? frame.mimeType
      : "image/jpeg";
    return sendRaw({
      realtimeInput: {
        mediaChunks: [{ mimeType, data }],
      },
    });
  }

  function sendText(text) {
    if (!connected || !socket) return false;
    const value = typeof text === "string" ? text.trim() : String(text ?? "").trim();
    if (!value) return false;
    return sendRaw({
      clientContent: {
        turns: [{ role: "user", parts: [{ text: value }] }],
        turnComplete: true,
      },
    });
  }

  function sendToolResult(callId, result, extra = {}) {
    if (!connected || !socket) return false;
    const id = callId ?? extra.callId ?? "";
    const name = extra.name || pendingCalls.get(id) || extra.toolName || "tool";
    if (id) pendingCalls.delete(id);
    const response = result && typeof result === "object" && !Array.isArray(result)
      ? result
      : { result: result === undefined ? null : result };
    return sendRaw({
      toolResponse: {
        functionResponses: [{
          id,
          name,
          response,
        }],
      },
    });
  }

  function cancelResponse() {
    if (!connected || !socket) return false;
    cancelled += 1;
    const sent = sendRaw({
      clientContent: {
        turns: [],
        turnComplete: true,
      },
    });
    emitter.emit("cancel", { provider: "gemini-live" });
    return sent;
  }

  return {
    name: "gemini-live",
    provider: "gemini-live",
    connect,
    disconnect,
    sendAudio,
    sendFrame,
    sendText,
    sendToolResult,
    cancelResponse,
    on: emitter.on,
    off: emitter.off,
    get connected() { return connected; },
    get socket() { return socket; },
    get config() { return config; },
    get cancelled() { return cancelled; },
  };
}

export default createGeminiLiveProvider;
