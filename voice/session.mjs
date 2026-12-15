// Voice session: consent-checked lifecycle, push-to-talk/continuous input,
// barge-in, steering injection, latest-frame-wins forwarding, ledger tracking
// and guaranteed audio cleanup on stop/error/provider disconnect.
import { assertVoiceConsent, normalizeVoiceConfig } from "./config.mjs";
import { createAudioPipeline } from "./audio.mjs";
import { createLocalProvider } from "./providers/local.mjs";
import { ensureVoiceRecord, updateVoiceLedger } from "./ledger-state.mjs";

function normalizeCaption(raw) {
  if (typeof raw === "string") return { text: raw };
  if (!raw || typeof raw !== "object") return null;
  return { ...raw };
}

export function createVoiceSession({
  sessionId,
  config,
  provider,
  audio,
  toolBridge,
  ledger,
  onCaption,
  onStatusChange,
  onBargeIn,
  mode,
  logger,
} = {}) {
  if (typeof sessionId !== "string" || !sessionId.trim()) {
    const err = new TypeError("createVoiceSession requires a sessionId");
    err.code = "voice_invalid_session";
    throw err;
  }
  const resolvedMode = typeof mode === "string" && mode.trim()
    ? mode.trim()
    : (config?.mode || "container");
  let normalizedConfig = normalizeVoiceConfig(config || {}, { mode: resolvedMode });
  const audioPipeline = audio || createAudioPipeline();
  let providerInstance = provider || createLocalProvider({ config: normalizedConfig, logger });

  let status = "idle";
  let started = false;
  let stopped = false;
  let stopping = false;
  let startedAt = null;
  let stoppedAt = null;
  let stopReason = "";
  let lastError = null;
  const unsubscribers = [];

  let bargeInCount = 0;
  let lastBargeIn = null;
  let steeringCount = 0;

  let pendingFrame = null;
  let frameSending = false;
  let forwardedFrames = 0;
  let droppedFrames = 0;
  let lastFrame = null;

  const providerName = () => providerInstance?.name || providerInstance?.provider || normalizedConfig.provider;

  function collectResources() {
    const resources = [];
    if (status === "active" || status === "starting") {
      resources.push("provider");
    }
    if (audioPipeline?.capturing) resources.push("mic");
    if (audioPipeline?.monitoring) resources.push("monitor");
    if (audioPipeline?.speaking) resources.push("tts");
    return resources;
  }

  function statusSnapshot() {
    const handles = Array.isArray(audioPipeline?.activeHandles) ? [...audioPipeline.activeHandles] : [];
    return {
      sessionId,
      status,
      active: status === "active",
      started,
      stopped,
      provider: providerName(),
      inputMode: normalizedConfig.inputMode,
      mode: resolvedMode,
      cloudConsent: normalizedConfig.cloudConsent === true,
      hasApiKey: Boolean(normalizedConfig.apiKey),
      monitorDesktopAudio: normalizedConfig.monitorDesktopAudio === true,
      capturing: Boolean(audioPipeline?.capturing),
      speaking: Boolean(audioPipeline?.speaking),
      monitoring: Boolean(audioPipeline?.monitoring),
      activeHandles: handles,
      resources: collectResources(),
      bargeIns: bargeInCount,
      steeringCount,
      forwardedFrames,
      droppedFrames,
      startedAt,
      stoppedAt,
      stopReason,
      ...(lastError ? { error: lastError } : {}),
    };
  }

  function emitStatus(extra = {}) {
    const snapshot = { ...statusSnapshot(), ...extra };
    if (typeof onStatusChange === "function") {
      try { onStatusChange(snapshot); } catch { /* status listeners never break teardown */ }
    }
    return snapshot;
  }

  function setStatus(next, extra = {}) {
    status = next;
    return emitStatus(extra);
  }

  function syncLedger(extra = {}) {
    if (!ledger) return;
    updateVoiceLedger(ledger, sessionId, (draft) => {
      const voice = ensureVoiceRecord(draft, sessionId);
      voice.active = status === "active" && !stopped;
      voice.status = status;
      voice.provider = providerName();
      voice.mode = resolvedMode;
      voice.inputMode = normalizedConfig.inputMode;
      voice.cloudConsent = normalizedConfig.cloudConsent === true;
      voice.monitorDesktopAudio = normalizedConfig.monitorDesktopAudio === true;
      voice.startedAt = startedAt;
      voice.resources = stopped || status === "stopped" || status === "error" ? [] : collectResources();
      voice.handles = Array.isArray(audioPipeline?.activeHandles) ? [...audioPipeline.activeHandles] : [];
      voice.bargeIns = bargeInCount;
      voice.steeringCount = steeringCount;
      if (lastBargeIn) voice.lastBargeIn = lastBargeIn;
      if (extra.steering) {
        if (!Array.isArray(voice.steering)) voice.steering = [];
        voice.steering.push(extra.steering);
        if (voice.steering.length > 100) voice.steering.splice(0, voice.steering.length - 100);
      }
      if (extra.stopReason !== undefined) {
        voice.stopReason = extra.stopReason;
        voice.stoppedAt = extra.stoppedAt ?? stoppedAt ?? Date.now();
        voice.resources = [];
        voice.handles = [];
        voice.active = false;
      }
      if (lastError) voice.lastError = lastError;
      voice.updatedAt = Date.now();
      return draft;
    }, logger);
  }

  function detachProviderListeners() {
    while (unsubscribers.length > 0) {
      const off = unsubscribers.pop();
      try {
        if (typeof off === "function") off();
      } catch { /* ignore */ }
    }
  }

  function emitCaption(raw) {
    const caption = normalizeCaption(raw);
    if (!caption || typeof caption.text !== "string" || !caption.text) return;
    const payload = {
      sessionId,
      role: caption.role || "assistant",
      text: caption.text,
      delta: caption.delta === true,
      final: caption.final === true,
      provider: providerName(),
      ...caption,
    };
    if (typeof onCaption === "function") {
      try { onCaption(payload); } catch { /* caption listeners are best effort */ }
    }
  }

  async function handleProviderToolCall(call) {
    if (stopped || status !== "active") return;
    const callId = call?.callId ?? call?.id ?? "";
    let outcome;
    if (toolBridge && typeof toolBridge.handleToolCall === "function") {
      try {
        outcome = await toolBridge.handleToolCall(call);
      } catch (err) {
        outcome = {
          ok: false,
          decision: "error",
          tool: call?.name || "",
          callId,
          error: `voice_tool_error: ${err?.message || String(err)}`,
        };
      }
    } else {
      outcome = {
        ok: false,
        decision: "error",
        tool: call?.name || "",
        callId,
        error: "desktop_tools_unavailable: No voice tool bridge is configured.",
      };
    }
    if (stopped) return;
    let payload;
    if (toolBridge && typeof toolBridge.toolResultPayload === "function") {
      payload = toolBridge.toolResultPayload(outcome);
    } else if (outcome?.ok) {
      payload = outcome.result ?? { ok: true };
    } else {
      payload = { ok: false, blocked: true, decision: outcome?.decision || "error", error: outcome?.error || "Tool call refused." };
    }
    try {
      await providerInstance.sendToolResult(callId, payload, {
        name: call?.name || outcome?.tool || "",
        callId,
      });
    } catch (err) {
      if (logger && typeof logger.warn === "function") {
        logger.warn("voice.session.tool_result_failed", err?.message || String(err));
      }
    }
  }

  function handleProviderFailure(reason, error) {
    if (stopped || stopping) return;
    stopping = true;
    stopped = true;
    stoppedAt = Date.now();
    stopReason = reason;
    lastError = error instanceof Error ? error.message : typeof error === "string" ? error : null;
    status = "stopped";
    detachProviderListeners();
    // Release the microphone and all audio handles immediately.
    try {
      if (typeof audioPipeline?.cleanupAll === "function") audioPipeline.cleanupAll();
    } catch (err) {
      if (logger && typeof logger.warn === "function") {
        logger.warn("voice.session.cleanup_failed", err?.message || String(err));
      }
    }
    pendingFrame = null;
    frameSending = false;
    try {
      if (typeof providerInstance?.disconnect === "function") providerInstance.disconnect(reason);
    } catch { /* provider may already be closed */ }
    syncLedger({ stopReason: reason, stoppedAt });
    emitStatus({ reason, ...(lastError ? { error: lastError } : {}) });
    stopping = false;
  }

  function attachProviderListeners() {
    if (!providerInstance || typeof providerInstance.on !== "function") return;
    const sub = (event, handler) => {
      const off = providerInstance.on(event, handler);
      if (typeof off === "function") unsubscribers.push(off);
    };
    sub("caption", (caption) => emitCaption(caption));
    sub("audio", (chunk) => {
      if (stopped || status !== "active") return;
      try {
        audioPipeline.playTts(chunk);
        syncLedger();
      } catch (err) {
        if (logger && typeof logger.warn === "function") {
          logger.warn("voice.session.tts_failed", err?.message || String(err));
        }
      }
    });
    sub("toolCall", (call) => {
      void handleProviderToolCall(call);
    });
    sub("speechStart", () => {
      if (stopped) return;
      bargeIn("human_speech");
    });
    sub("interrupted", (info) => {
      if (stopped) return;
      bargeIn(info?.source ? "provider_interrupted" : "human_speech");
    });
    sub("error", (err) => {
      handleProviderFailure("provider_error", err);
    });
    sub("close", (info) => {
      if (stopped || stopping) return;
      const reason = info?.manual ? "provider_closed" : "provider_disconnect";
      handleProviderFailure(reason, info?.reason || "");
    });
  }

  async function start() {
    if (stopped) {
      const err = new Error("Voice session is already stopped");
      err.code = "voice_session_stopped";
      throw err;
    }
    if (status === "active" || status === "starting") return api;
    normalizedConfig = assertVoiceConsent(normalizedConfig, { mode: resolvedMode });
    status = "starting";
    started = true;
    startedAt = Date.now();
    emitStatus();
    attachProviderListeners();
    try {
      await providerInstance.connect();
    } catch (err) {
      if (!stopped) {
        stopping = true;
        stopped = true;
        stoppedAt = Date.now();
        stopReason = "connect_failed";
        lastError = err?.message || String(err);
        status = "stopped";
        detachProviderListeners();
        try { audioPipeline.cleanupAll(); } catch { /* ignore */ }
        syncLedger({ stopReason: "connect_failed", stoppedAt });
        emitStatus({ error: lastError });
        stopping = false;
      }
      throw err;
    }
    if (stopped) return api;
    if (normalizedConfig.monitorDesktopAudio) {
      try {
        audioPipeline.startMonitor();
      } catch (err) {
        handleProviderFailure("monitor_failed", err);
        throw err;
      }
    }
    status = "active";
    syncLedger();
    emitStatus();
    return api;
  }

  function setPushToTalk(pressed) {
    if (stopped || status !== "active") return Boolean(audioPipeline?.capturing);
    const down = pressed === true;
    if (normalizedConfig.inputMode === "push_to_talk") {
      if (down) {
        if (audioPipeline.speaking) bargeIn("push_to_talk");
        audioPipeline.startMic();
      } else {
        audioPipeline.stopMic();
      }
    } else if (down) {
      if (audioPipeline.capturing) {
        audioPipeline.stopMic();
      } else {
        if (audioPipeline.speaking) bargeIn("push_to_talk");
        audioPipeline.startMic();
      }
    }
    syncLedger();
    return Boolean(audioPipeline.capturing);
  }

  function bargeIn(reason = "human_activity") {
    if (stopped) return false;
    const wasSpeaking = Boolean(audioPipeline?.speaking);
    const at = Date.now();
    bargeInCount += 1;
    lastBargeIn = { at, reason: typeof reason === "string" ? reason : String(reason || "human_activity"), wasSpeaking };
    // Instant local audio stop first (clears queued voice output), then provider cancellation.
    try {
      if (typeof audioPipeline?.stopTts === "function") audioPipeline.stopTts();
    } catch (err) {
      if (logger && typeof logger.warn === "function") {
        logger.warn("voice.session.stop_tts_failed", err?.message || String(err));
      }
    }
    try {
      if (typeof providerInstance?.cancelResponse === "function") providerInstance.cancelResponse();
    } catch (err) {
      if (logger && typeof logger.warn === "function") {
        logger.warn("voice.session.cancel_failed", err?.message || String(err));
      }
    }
    syncLedger();
    if (typeof onBargeIn === "function") {
      try {
        onBargeIn(lastBargeIn.reason, { sessionId, wasSpeaking, at });
      } catch { /* ignore */ }
    }
    return wasSpeaking;
  }

  function injectSteering(text) {
    if (stopped || status !== "active") return false;
    const value = typeof text === "string" ? text.trim() : String(text ?? "").trim();
    if (!value) return false;
    const entry = { text: value, at: Date.now() };
    steeringCount += 1;
    let sent;
    try {
      sent = providerInstance.sendText(value);
    } catch (err) {
      steeringCount -= 1;
      throw err;
    }
    syncLedger({ steering: entry });
    return sent === undefined ? true : sent;
  }

  function flushFrames() {
    if (stopped || frameSending) return;
    if (pendingFrame === null) return;
    const frame = pendingFrame;
    pendingFrame = null;
    frameSending = true;
    let result;
    try {
      result = providerInstance.sendFrame(frame);
    } catch (err) {
      frameSending = false;
      if (logger && typeof logger.warn === "function") {
        logger.warn("voice.session.send_frame_failed", err?.message || String(err));
      }
      return;
    }
    const finish = () => {
      forwardedFrames += 1;
      frameSending = false;
      if (pendingFrame !== null) flushFrames();
    };
    if (result && typeof result.then === "function") {
      Promise.resolve(result).then(finish, (err) => {
        frameSending = false;
        if (logger && typeof logger.warn === "function") {
          logger.warn("voice.session.send_frame_failed", err?.message || String(err));
        }
        if (pendingFrame !== null) flushFrames();
      });
    } else {
      finish();
    }
  }

  function pushFrame(frame) {
    if (stopped || status !== "active" || !frame) return false;
    lastFrame = frame;
    if (frameSending && pendingFrame !== null) {
      droppedFrames += 1;
    }
    pendingFrame = frame;
    if (!frameSending) flushFrames();
    return true;
  }

  function stop(reason = "stopped") {
    if (stopped) {
      return { ...statusSnapshot(), alreadyStopped: true };
    }
    stopping = true;
    stopped = true;
    stoppedAt = Date.now();
    stopReason = typeof reason === "string" && reason ? reason : "stopped";
    status = "stopped";
    detachProviderListeners();
    pendingFrame = null;
    frameSending = false;
    try {
      if (typeof audioPipeline?.cleanupAll === "function") audioPipeline.cleanupAll();
    } catch (err) {
      if (logger && typeof logger.warn === "function") {
        logger.warn("voice.session.cleanup_failed", err?.message || String(err));
      }
    }
    try {
      if (typeof providerInstance?.disconnect === "function") providerInstance.disconnect(stopReason);
    } catch (err) {
      if (logger && typeof logger.warn === "function") {
        logger.warn("voice.session.disconnect_failed", err?.message || String(err));
      }
    }
    syncLedger({ stopReason, stoppedAt });
    emitStatus({ reason: stopReason });
    stopping = false;
    return statusSnapshot();
  }

  const api = {
    sessionId,
    get config() { return normalizedConfig; },
    get provider() { return providerInstance; },
    get audio() { return audioPipeline; },
    get toolBridge() { return toolBridge; },
    get id() { return sessionId; },
    start,
    setPushToTalk,
    bargeIn,
    injectSteering,
    pushFrame,
    stop,
    status: statusSnapshot,
    get active() { return status === "active" && !stopped; },
    get state() { return status; },
  };
  return api;
}

export default createVoiceSession;
