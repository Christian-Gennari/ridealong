// BYOK OpenAI Realtime WebSocket adapter (unified voice provider interface).
// Requires explicit cloudConsent: true and an API key; createWebSocket is injectable for tests.
import { assertVoiceConsent, normalizeVoiceConfig } from "../config.mjs";
import {
  bindWebSocket,
  createEmitter,
  parseJsonObject,
  safeJsonParse,
  toBase64,
} from "./transport.mjs";

const DEFAULT_MODEL = "gpt-realtime";

function defaultCreateWebSocket(url, protocols) {
  const WS = globalThis.WebSocket;
  if (typeof WS !== "function") {
    const err = new Error("No global WebSocket available; pass createWebSocket to the OpenAI Realtime provider");
    err.code = "voice_websocket_unavailable";
    throw err;
  }
  return new WS(url, protocols);
}

function mapTools(tools) {
  if (!Array.isArray(tools)) return [];
  return tools
    .filter((tool) => tool && typeof tool === "object" && typeof tool.name === "string")
    .map((tool) => ({
      type: "function",
      name: tool.name,
      description: typeof tool.description === "string" ? tool.description : "",
      parameters: tool.inputSchema || tool.parameters || { type: "object", properties: {} },
    }));
}

function frameDataUrl(frame) {
  if (!frame || typeof frame !== "object") return null;
  const data = frame.data ?? frame.image ?? frame.base64;
  if (typeof data !== "string" || !data) return null;
  if (data.startsWith("data:")) return data;
  const mimeType = typeof frame.mimeType === "string" && frame.mimeType ? frame.mimeType : "image/jpeg";
  return `data:${mimeType};base64,${data}`;
}

export function createOpenAIRealtimeProvider(options = {}) {
  const rawOptions = options && typeof options === "object" ? options : {};
  const configInput = rawOptions.config && typeof rawOptions.config === "object"
    ? rawOptions.config
    : rawOptions;
  const mode = rawOptions.mode || configInput.mode || "container";
  const mergedInput = {
    ...configInput,
    provider: "openai-realtime",
    ...(rawOptions.apiKey ? { apiKey: rawOptions.apiKey } : {}),
  };
  const config = assertVoiceConsent(normalizeVoiceConfig(mergedInput, { mode }), { mode });
  const createWebSocket = typeof rawOptions.createWebSocket === "function"
    ? rawOptions.createWebSocket
    : defaultCreateWebSocket;
  const model = rawOptions.model || config.model || DEFAULT_MODEL;
  const instructions = rawOptions.instructions || config.instructions
    || "You are RideAlong's realtime desktop voice assistant. Use the desktop tools carefully and ask before consequential actions.";
  const voice = rawOptions.voice || config.voice || "alloy";
  const tools = mapTools(rawOptions.tools || configInput.tools || []);
  const logger = rawOptions.logger || null;
  const url = rawOptions.url
    || `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(model)}`;
  const protocols = ["realtime", `openai-insecure-api-key.${config.apiKey}`];

  const emitter = createEmitter();
  let socket = null;
  let removeBinding = null;
  let connected = false;
  let connecting = null;
  let closeNotified = false;
  let manualDisconnect = false;
  const callNames = new Map();
  const emittedCalls = new Set();
  let callSeq = 0;

  const sendRaw = (payload) => {
    if (!socket) return false;
    const text = typeof payload === "string" ? payload : JSON.stringify(payload);
    try {
      socket.send(text);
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

  const emitToolCall = ({ id, callId, name, rawArguments }) => {
    const key = callId || id || `call-${++callSeq}`;
    if (emittedCalls.has(key)) return;
    emittedCalls.add(key);
    const args = parseJsonObject(rawArguments);
    const resolvedName = name || callNames.get(key) || callNames.get(id) || "";
    if (!resolvedName) return;
    emitter.emit("toolCall", {
      id: key,
      callId: key,
      name: resolvedName,
      arguments: args,
      rawArguments: typeof rawArguments === "string" ? rawArguments : JSON.stringify(args),
      provider: "openai-realtime",
    });
  };

  const handleEvent = (event) => {
    if (!event || typeof event !== "object") return;
    const type = typeof event.type === "string" ? event.type : "";
    switch (type) {
      case "response.audio.delta":
      case "response.output_audio.delta": {
        if (typeof event.delta === "string" && event.delta) {
          emitter.emit("audio", Buffer.from(event.delta, "base64"));
        }
        break;
      }
      case "response.audio_transcript.delta":
      case "response.output_audio_transcript.delta":
      case "response.text.delta":
      case "response.output_text.delta": {
        if (typeof event.delta === "string" && event.delta) {
          emitter.emit("caption", {
            role: "assistant",
            text: event.delta,
            delta: true,
            final: false,
            provider: "openai-realtime",
          });
        }
        break;
      }
      case "response.audio_transcript.done":
      case "response.output_audio_transcript.done": {
        const text = typeof event.transcript === "string" ? event.transcript : event.text;
        if (typeof text === "string" && text) {
          emitter.emit("caption", {
            role: "assistant",
            text,
            delta: false,
            final: true,
            provider: "openai-realtime",
          });
        }
        break;
      }
      case "response.output_text.done": {
        if (typeof event.text === "string" && event.text) {
          emitter.emit("caption", {
            role: "assistant",
            text: event.text,
            delta: false,
            final: true,
            provider: "openai-realtime",
          });
        }
        break;
      }
      case "conversation.item.input_audio_transcription.completed": {
        if (typeof event.transcript === "string" && event.transcript.trim()) {
          emitter.emit("caption", {
            role: "user",
            text: event.transcript.trim(),
            delta: false,
            final: true,
            provider: "openai-realtime",
          });
        }
        break;
      }
      case "response.output_item.added": {
        const item = event.item;
        if (item && item.type === "function_call") {
          const key = item.call_id || item.id;
          if (key && item.name) callNames.set(key, item.name);
          if (item.id && item.name) callNames.set(item.id, item.name);
        }
        break;
      }
      case "response.function_call_arguments.done": {
        const key = event.call_id || event.item_id;
        const name = event.name || callNames.get(event.call_id) || callNames.get(event.item_id) || "";
        emitToolCall({ id: event.item_id || key, callId: key, name, rawArguments: event.arguments });
        break;
      }
      case "response.output_item.done": {
        const item = event.item;
        if (item && item.type === "function_call") {
          emitToolCall({
            id: item.id,
            callId: item.call_id || item.id,
            name: item.name,
            rawArguments: item.arguments,
          });
        }
        break;
      }
      case "input_audio_buffer.speech_started": {
        emitter.emit("speechStart", { source: "openai-realtime" });
        break;
      }
      case "response.done": {
        emitter.emit("responseDone", event.response || null);
        break;
      }
      case "error": {
        const detail = event.error && typeof event.error === "object" ? event.error : {};
        const err = new Error(typeof detail.message === "string" ? detail.message : "OpenAI Realtime error");
        if (typeof detail.code === "string") err.code = detail.code;
        if (typeof detail.type === "string") err.type = detail.type;
        emitter.emit("error", err);
        break;
      }
      default:
        break;
    }
  };

  const handleMessage = (raw) => {
    const parsed = safeJsonParse(raw);
    if (!parsed) return;
    handleEvent(parsed);
  };

  async function connect() {
    if (connected) return;
    if (connecting) return connecting;
    closeNotified = false;
    manualDisconnect = false;
    let ws;
    try {
      ws = createWebSocket(url, protocols);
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
      rejectOpen(err instanceof Error ? err : new Error(String(err || "OpenAI Realtime connection failed")));
    };

    const handleOpen = () => {
      if (opened || manualDisconnect) return;
      opened = true;
      connected = true;
      sendRaw({
        type: "session.update",
        session: {
          modalities: ["audio", "text"],
          instructions,
          voice,
          input_audio_format: "pcm16",
          output_audio_format: "pcm16",
          input_audio_transcription: { model: "whisper-1" },
          turn_detection: {
            type: "server_vad",
            create_response: true,
            interrupt_response: true,
          },
          tools,
        },
      });
      if (!settled) {
        settled = true;
        connecting = null;
        resolveOpen();
      }
      emitter.emit("open", { provider: "openai-realtime", model });
      emitter.emit("ready", { provider: "openai-realtime", model });
    };

    removeBinding = bindWebSocket(ws, {
      open: handleOpen,
      message: handleMessage,
      close: ({ code, reason }) => {
        const wasConnected = connected;
        notifyClose({ code, reason, provider: "openai-realtime", manual: manualDisconnect });
        if (!settled) {
          failBeforeOpen(Object.assign(new Error(`OpenAI Realtime socket closed before open (${code})`), { code: "voice_ws_closed" }));
        } else if (wasConnected && logger?.warn) {
          logger.warn("voice.openai_realtime.closed", `${code} ${reason}`.trim());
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
        provider: "openai-realtime",
        manual: true,
      });
    }
  }

  function sendAudio(chunk) {
    if (!connected || !socket) return false;
    return sendRaw({ type: "input_audio_buffer.append", audio: toBase64(chunk) });
  }

  function sendFrame(frame) {
    if (!connected || !socket) return false;
    const imageUrl = frameDataUrl(frame);
    if (!imageUrl) return false;
    return sendRaw({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_image", image_url: imageUrl }],
      },
    });
  }

  function sendText(text, options = {}) {
    if (!connected || !socket) return false;
    const value = typeof text === "string" ? text.trim() : String(text ?? "").trim();
    if (!value) return false;
    const sent = sendRaw({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: value }],
      },
    });
    if (sent && options.respond !== false) sendRaw({ type: "response.create" });
    return sent;
  }

  function sendToolResult(callId, result, extra = {}) {
    if (!connected || !socket) return false;
    const output = typeof result === "string" ? result : JSON.stringify(result === undefined ? null : result);
    const sent = sendRaw({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: callId ?? extra.callId ?? "",
        output,
      },
    });
    if (sent && extra.respond !== false) sendRaw({ type: "response.create" });
    return sent;
  }

  function cancelResponse() {
    if (!connected || !socket) return false;
    const sent = sendRaw({ type: "response.cancel" });
    emitter.emit("cancel", { provider: "openai-realtime" });
    return sent;
  }

  return {
    name: "openai-realtime",
    provider: "openai-realtime",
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
  };
}

export default createOpenAIRealtimeProvider;
