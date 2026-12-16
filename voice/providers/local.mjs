// Local-only STT/TTS provider adapter. Zero cloud calls and zero dependencies.
// Optional hooks (transcribe, commandRunner, respond, synthesize) allow a local
// speech pipeline or tests to emit captions and function calls.
import { createEmitter, parseJsonObject } from "./transport.mjs";

export function createLocalProvider(options = {}) {
  const emitter = createEmitter();
  const hooks = options.hooks && typeof options.hooks === "object" ? options.hooks : {};
  const transcribe = options.transcribe || hooks.transcribe || null;
  const commandRunner = options.commandRunner || options.runCommand || hooks.commandRunner || hooks.command || null;
  const respond = options.respond || hooks.respond || null;
  const synthesize = options.synthesize || hooks.synthesize || hooks.tts || null;
  const onTranscript = typeof options.onTranscript === "function" ? options.onTranscript : null;
  const logger = options.logger || null;

  let connected = false;
  let closed = false;
  let callCounter = 0;
  let lastFrame = null;
  let cancelled = 0;
  const toolResults = [];

  const emitCaption = (caption) => emitter.emit("caption", caption);

  const dispatchToolCalls = (toolCalls) => {
    if (!Array.isArray(toolCalls)) return;
    for (const item of toolCalls) {
      if (!item || typeof item !== "object") continue;
      const id = typeof item.id === "string" && item.id ? item.id : `local-call-${++callCounter}`;
      const name = typeof item.name === "string" ? item.name : "";
      if (!name) continue;
      emitter.emit("toolCall", {
        id,
        callId: id,
        name,
        arguments: parseJsonObject(item.arguments ?? item.args ?? {}),
        provider: "local",
      });
    }
  };

  const handleText = async (text, source = "text") => {
    const value = typeof text === "string" ? text.trim() : String(text ?? "").trim();
    if (!value) return null;
    const caption = { role: "user", text: value, final: true, source, provider: "local" };
    emitCaption(caption);
    if (onTranscript) {
      try { onTranscript(value); } catch { /* best effort */ }
    }
    const hook = typeof respond === "function" ? respond : typeof commandRunner === "function" ? commandRunner : null;
    if (!hook) return null;
    let outcome;
    try {
      outcome = await hook(value, { source });
    } catch (err) {
      emitter.emit("error", err instanceof Error ? err : new Error(String(err)));
      return null;
    }
    if (typeof outcome === "string" && outcome.trim()) {
      const assistant = { role: "assistant", text: outcome.trim(), final: true, source: "local", provider: "local" };
      emitCaption(assistant);
      if (typeof synthesize === "function") {
        try {
          const audio = await synthesize(outcome.trim());
          if (audio !== undefined && audio !== null) emitter.emit("audio", audio);
        } catch (err) {
          if (logger?.warn) logger.warn("voice.local.synthesize_failed", err?.message || String(err));
        }
      }
    } else if (outcome && typeof outcome === "object") {
      if (typeof outcome.text === "string" && outcome.text.trim()) {
        emitCaption({ role: outcome.role || "assistant", text: outcome.text.trim(), final: true, source: "local", provider: "local" });
      }
      if (outcome.toolCalls) dispatchToolCalls(outcome.toolCalls);
      if (outcome.audio !== undefined && outcome.audio !== null) emitter.emit("audio", outcome.audio);
    }
    return outcome;
  };

  async function connect() {
    if (closed) {
      const err = new Error("Local voice provider was disconnected");
      err.code = "voice_provider_closed";
      throw err;
    }
    if (connected) return;
    connected = true;
    emitter.emit("open", { provider: "local" });
    emitter.emit("ready", { provider: "local" });
  }

  function disconnect(reason = "client_disconnect") {
    if (closed) return;
    closed = true;
    connected = false;
    emitter.emit("close", { code: 1000, reason: typeof reason === "string" ? reason : "client_disconnect", manual: true });
  }

  function sendAudio(chunk) {
    if (!connected || closed) return null;
    if (typeof transcribe !== "function") return null;
    let result;
    try {
      result = transcribe(chunk);
    } catch (err) {
      emitter.emit("error", err instanceof Error ? err : new Error(String(err)));
      return null;
    }
    return Promise.resolve(result).then((value) => {
      if (typeof value === "string") return handleText(value, "audio");
      if (value && typeof value === "object") {
        if (value.text) return handleText(value.text, "audio");
        if (value.toolCalls) dispatchToolCalls(value.toolCalls);
      }
      return value ?? null;
    });
  }

  function sendFrame(frame) {
    if (!connected || closed) return null;
    lastFrame = frame || null;
    return null;
  }

  function sendText(text) {
    if (!connected || closed) return null;
    return handleText(text, "text");
  }

  function sendToolResult(callId, result, extra = {}) {
    if (!connected || closed) return;
    const entry = { callId: callId ?? "", name: extra?.name || "", result };
    toolResults.push(entry);
    if (toolResults.length > 100) toolResults.shift();
    emitter.emit("toolResult", entry);
  }

  function cancelResponse() {
    if (closed) return;
    cancelled += 1;
    emitter.emit("interrupted", { source: "local", reason: "cancel" });
  }

  return {
    name: "local",
    provider: "local",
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
    get lastFrame() { return lastFrame; },
    get cancelled() { return cancelled; },
    get toolResults() { return [...toolResults]; },
  };
}

export default createLocalProvider;
