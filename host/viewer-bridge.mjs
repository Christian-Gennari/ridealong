// Host state machine, human-priority monitor, panic path and frame capture
// loop. Shared by host/daemon.mjs and the viewer WebSocket bridge.
import {
  HOST_DEFAULTS,
  HOST_ERROR,
  HOST_EVENTS,
  HOST_STATE,
  RECLAIM_MODE,
  isValidHostState,
  makeFrameEnvelope,
  makeHostStatus,
  normalizeReclaimPolicy,
} from "../shared/host-protocol.mjs";

const clampFps = (value, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, Math.min(60, n));
};

const makeHostError = (code, message) => {
  const err = new Error(message);
  err.code = code;
  return err;
};

export function createHostViewerBridge({
  driver,
  onStateChange,
  frameFps = HOST_DEFAULTS.frameFps,
  logger = console,
  reclaim,
  initialState,
  initialMode,
  pollIntervalMs = 150,
  minReclaimIdleMs = HOST_DEFAULTS.minReclaimIdleMs,
  backend = "unknown",
  strictness = HOST_DEFAULTS.strictness,
  capabilities = null,
  onFrame = null,
} = {}) {
  const initial = isValidHostState(initialState)
    ? initialState
    : (isValidHostState(initialMode) ? initialMode : HOST_STATE.WATCH);

  let state = initial;
  let humanActive = false;
  let humanReason = "";
  let humanSince = null;
  let panicActive = false;
  let panicReason = "";
  let panicAt = null;
  let controlGranted = state === HOST_STATE.AGENT_CONTROL;
  let lastHumanActivityAt = null;
  let humanHold = { drag: false, keys: 0, buttons: 0 };
  let driverHumanActive = false;
  let reclaimPolicy = normalizeReclaimPolicy(reclaim || { mode: RECLAIM_MODE.MANUAL });

  let pollTimer = null;
  let pollInterval = Number.isFinite(Number(pollIntervalMs)) && Number(pollIntervalMs) > 0
    ? Number(pollIntervalMs)
    : 150;
  let polling = false;
  let eventsPollDisabled = false;
  let humanStatusDisabled = false;
  let lastEventSeq = 0;
  const warned = new Set();

  let frameSeq = 0;
  let streaming = false;
  let streamTimer = null;
  let capturing = false;
  let streamFps = clampFps(frameFps, HOST_DEFAULTS.frameFps);
  let frameCallback = typeof onFrame === "function" ? onFrame : null;
  let frameErrorLogged = false;

  const warnOnce = (key, message) => {
    if (warned.has(key)) return;
    warned.add(key);
    try { logger?.warn?.(message); } catch { /* ignore logger errors */ }
  };

  const getStatus = () => makeHostStatus({
    enabled: true,
    state,
    humanActive,
    humanReason,
    humanSince,
    panicActive,
    panicReason,
    panicAt,
    backend,
    strictness,
    reclaim: reclaimPolicy,
    capabilities: capabilities || null,
  });

  const emit = (type, extra = {}) => {
    const status = getStatus();
    if (typeof onStateChange === "function") {
      try {
        onStateChange(status, { type, ...extra });
      } catch (err) {
        try { logger?.warn?.(`ridealong host bridge callback error: ${err?.message || err}`); } catch { /* ignore */ }
      }
    }
    return status;
  };

  const callDriver = async (names, params) => {
    if (!driver) return null;
    for (const name of names) {
      if (typeof driver[name] === "function") {
        return driver[name](params);
      }
    }
    if (typeof driver.request === "function") {
      return driver.request(names[0], params);
    }
    if (typeof driver.call === "function") {
      return driver.call(names[0], params);
    }
    return null;
  };

  const isMethodUnsupportedError = (err) => {
    const code = err?.code;
    const message = String(err?.message || "");
    return code === "unsupported_capability"
      || code === -32601
      || /method not found|unsupported|unknown method/i.test(message);
  };

  const releaseInputBestEffort = (reason) => {
    if (!driver || typeof driver.releaseInput !== "function") return;
    try {
      const res = driver.releaseInput({ sessionId: null, reason });
      if (res && typeof res.catch === "function") {
        res.catch((err) => warnOnce("release-input", `ridealong host: releaseInput failed: ${err?.message || err}`));
      }
    } catch (err) {
      warnOnce("release-input", `ridealong host: releaseInput failed: ${err?.message || err}`);
    }
  };

  const enterHumanActive = (reason = "physical_input", meta = {}) => {
    const now = Number.isFinite(Number(meta.timestampMs)) ? Number(meta.timestampMs) : Date.now();
    lastHumanActivityAt = Math.max(lastHumanActivityAt ?? 0, now);
    if (panicActive || state === HOST_STATE.PANIC) {
      return getStatus();
    }
    if (humanActive || state === HOST_STATE.HUMAN_ACTIVE) {
      if (reason && !humanReason) humanReason = reason;
      return getStatus();
    }
    humanActive = true;
    humanReason = typeof reason === "string" && reason ? reason : "physical_input";
    humanSince = now;
    state = HOST_STATE.HUMAN_ACTIVE;
    releaseInputBestEffort(humanReason);
    emit(HOST_EVENTS.HUMAN_ACTIVE, { reason: humanReason, since: humanSince });
    return getStatus();
  };

  const normalizeHumanStatus = (res) => {
    if (res === null || res === undefined) return null;
    if (typeof res === "boolean") {
      return { active: res, reason: res ? "physical_input" : "", hold: { drag: false, keys: 0, buttons: 0 }, timestampMs: null };
    }
    if (typeof res !== "object") return null;
    const active = Boolean(res.active ?? res.humanActive ?? res.human_active);
    const reason = typeof (res.reason ?? res.humanReason ?? res.human_reason) === "string"
      ? (res.reason ?? res.humanReason ?? res.human_reason)
      : (active ? "physical_input" : "");
    const keys = Array.isArray(res.keys)
      ? res.keys.length
      : (Array.isArray(res.heldKeys) ? res.heldKeys.length : Number(res.keysHeld ?? res.heldKeyCount ?? 0) || 0);
    const buttons = Array.isArray(res.buttons)
      ? res.buttons.length
      : (Array.isArray(res.heldButtons) ? res.heldButtons.length : Number(res.buttonsHeld ?? res.heldButtonCount ?? 0) || 0);
    const drag = Boolean(res.drag ?? res.dragging ?? false);
    const rawTs = res.lastActivityAt ?? res.lastActivityMs ?? res.timestampMs;
    const timestampMs = Number.isFinite(Number(rawTs)) ? Number(rawTs) : null;
    const panicActive = Boolean(res.panicActive ?? res.panic_active);
    const panicReasonValue = res.panicReason ?? res.panic_reason;
    const panicReason = typeof panicReasonValue === "string" ? panicReasonValue : "";
    return {
      active,
      reason,
      panicActive,
      panicReason,
      hold: { drag, keys, buttons },
      timestampMs,
    };
  };

  const maybeReclaimIdle = () => {
    if (state !== HOST_STATE.HUMAN_ACTIVE || !humanActive) return false;
    if (reclaimPolicy.mode !== RECLAIM_MODE.IDLE) return false;
    if (humanHold.drag || humanHold.keys > 0 || humanHold.buttons > 0) return false;
    if (driverHumanActive) return false;
    const since = Math.max(Number(lastHumanActivityAt) || 0, Number(humanSince) || 0);
    if (!since) return false;
    const threshold = Math.max(
      reclaimPolicy.idleMs,
      HOST_DEFAULTS.minReclaimIdleMs,
      Number(minReclaimIdleMs) || 0,
    );
    if (Date.now() - since < threshold) return false;
    humanActive = false;
    humanReason = "";
    humanSince = null;
    state = controlGranted ? HOST_STATE.AGENT_CONTROL : HOST_STATE.WATCH;
    emit(HOST_EVENTS.STATE, { reason: "idle_reclaim", reclaimed: true });
    return true;
  };

  const handleEvent = (event) => {
    if (!event || typeof event !== "object") return getStatus();
    const rawType = event.type ?? event.kind ?? "";
    const type = String(rawType).toLowerCase();
    const rawTs = Number(event.timestampMs ?? event.at ?? event.timeMs);
    const timestampMs = Number.isFinite(rawTs) ? rawTs : Date.now();

    if (type === "double_esc" || (type.includes("panic") && type !== "manual_panic")) {
      const reason = event.reason || event.message || type || "panic";
      void triggerPanic(reason);
      return getStatus();
    }
    const humanType = type.includes("human")
      || type.includes("physical")
      || ["key", "keypress", "keydown", "pointer", "motion", "mousemove", "button", "touch"].includes(type);
    if (humanType) {
      const keys = Array.isArray(event.keys) ? event.keys.length : 0;
      const buttons = Array.isArray(event.buttons) ? event.buttons.length : 0;
      const drag = Boolean(event.drag ?? event.dragging ?? false);
      if (drag || keys > 0 || buttons > 0) humanHold = { drag, keys, buttons };
      enterHumanActive(event.reason || type || "physical_input", { timestampMs });
    }
    return getStatus();
  };

  const pollOnce = async () => {
    if (polling) return;
    polling = true;
    try {
      if (!eventsPollDisabled && driver) {
        try {
          const eventsRes = await callDriver(["eventsPoll", "events_poll"], { sinceSeq: lastEventSeq });
          if (eventsRes) {
            const list = Array.isArray(eventsRes)
              ? eventsRes
              : Array.isArray(eventsRes.events)
                ? eventsRes.events
                : eventsRes.event
                  ? [eventsRes.event]
                  : [];
            for (const ev of list) {
              const seq = Number(ev?.seq);
              if (Number.isFinite(seq) && seq > lastEventSeq) lastEventSeq = seq;
              handleEvent(ev);
            }
            const lastSeq = Number(eventsRes?.status?.lastSeq ?? eventsRes?.lastSeq);
            if (Number.isFinite(lastSeq) && lastSeq > lastEventSeq) lastEventSeq = lastSeq;
          }
        } catch (err) {
          if (isMethodUnsupportedError(err)) eventsPollDisabled = true;
          else warnOnce("events-poll", `ridealong host: events_poll failed: ${err?.message || err}`);
        }
      }

      if (!humanStatusDisabled && driver) {
        try {
          const res = await callDriver(["humanStatus", "human_status"], {});
          const info = normalizeHumanStatus(res);
          if (info) {
            humanHold = info.hold;
            driverHumanActive = info.active;
            if (info.timestampMs !== null) {
              lastHumanActivityAt = Math.max(lastHumanActivityAt ?? 0, info.timestampMs);
            }
            if (info.panicActive && !panicActive && state !== HOST_STATE.PANIC) {
              void triggerPanic(info.panicReason || "double_escape");
            } else if (info.active && !panicActive && state !== HOST_STATE.PANIC) {
              enterHumanActive(info.reason || "physical_input", {
                timestampMs: info.timestampMs ?? Date.now(),
              });
            }
          }
        } catch (err) {
          if (isMethodUnsupportedError(err)) humanStatusDisabled = true;
          else warnOnce("human-status", `ridealong host: human_status failed: ${err?.message || err}`);
        }
      }

      maybeReclaimIdle();
    } finally {
      polling = false;
    }
  };

  const startPolling = () => {
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      void pollOnce();
    }, pollInterval);
    pollTimer.unref?.();
    void pollOnce();
  };

  const stopPolling = () => {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  };

  const acquireControl = ({ resume = false } = {}) => {
    if (!resume) {
      if (panicActive || state === HOST_STATE.PANIC) {
        throw makeHostError(HOST_ERROR.PANIC_ACTIVE, "Host is in panic state; explicit resume is required.");
      }
      if (humanActive || state === HOST_STATE.HUMAN_ACTIVE) {
        throw makeHostError(HOST_ERROR.HUMAN_ACTIVE, "Human has taken over; explicit hand-back is required.");
      }
    }
    if (resume) {
      humanActive = false;
      humanReason = "";
      humanSince = null;
      panicActive = false;
      panicReason = "";
      panicAt = null;
    }
    controlGranted = true;
    state = HOST_STATE.AGENT_CONTROL;
    emit(HOST_EVENTS.STATE, { reason: resume ? "resumed" : "lease_granted" });
    return getStatus();
  };

  const revokeControl = ({ reason = "revoked" } = {}) => {
    controlGranted = false;
    if (!panicActive && state !== HOST_STATE.PANIC) {
      humanActive = false;
      humanReason = "";
      humanSince = null;
      state = HOST_STATE.WATCH;
    }
    emit(HOST_EVENTS.STATE, { reason });
    return getStatus();
  };

  const resume = ({ to = null, reason = "human_resume" } = {}) => {
    const wasPaused = humanActive || panicActive || state === HOST_STATE.HUMAN_ACTIVE || state === HOST_STATE.PANIC;
    humanActive = false;
    humanReason = "";
    humanSince = null;
    panicActive = false;
    panicReason = "";
    panicAt = null;
    if (to && isValidHostState(to)) {
      state = to;
      if (to === HOST_STATE.AGENT_CONTROL) controlGranted = true;
      else if (to === HOST_STATE.WATCH) controlGranted = false;
    } else {
      state = controlGranted ? HOST_STATE.AGENT_CONTROL : HOST_STATE.WATCH;
    }
    emit(HOST_EVENTS.STATE, { reason, resumed: wasPaused });
    return getStatus();
  };

  const triggerPanic = async (reason = "panic") => {
    const reasonText = typeof reason === "string" && reason ? reason : "panic";
    let panicCall = null;
    let releaseCall = null;
    if (driver && typeof driver.panic === "function") {
      try {
        panicCall = Promise.resolve(driver.panic({ reason: reasonText }));
      } catch (err) {
        warnOnce("panic", `ridealong host: panic call failed: ${err?.message || err}`);
      }
    } else if (driver && typeof driver.request === "function") {
      try {
        panicCall = Promise.resolve(driver.request("panic", { reason: reasonText }));
      } catch (err) {
        warnOnce("panic", `ridealong host: panic call failed: ${err?.message || err}`);
      }
    }
    if (driver && typeof driver.releaseInput === "function") {
      try {
        releaseCall = Promise.resolve(driver.releaseInput({ sessionId: null, reason: reasonText }));
      } catch (err) {
        warnOnce("panic-release", `ridealong host: releaseInput during panic failed: ${err?.message || err}`);
      }
    }

    const at = Date.now();
    panicActive = true;
    panicReason = reasonText;
    panicAt = at;
    state = HOST_STATE.PANIC;
    controlGranted = false;
    emit(HOST_EVENTS.PANIC, { reason: reasonText, at });

    let driverResult = null;
    if (panicCall) {
      try { driverResult = await panicCall; } catch (err) {
        warnOnce("panic", `ridealong host: panic call failed: ${err?.message || err}`);
      }
    }
    let releaseResult = null;
    if (releaseCall) {
      try { releaseResult = await releaseCall; } catch (err) {
        warnOnce("panic-release", `ridealong host: releaseInput during panic failed: ${err?.message || err}`);
      }
    }
    const releasedKeys = Array.isArray(driverResult?.releasedKeys)
      ? driverResult.releasedKeys
      : (Array.isArray(releaseResult?.releasedKeys) ? releaseResult.releasedKeys : []);
    const releasedButtons = Array.isArray(driverResult?.releasedButtons)
      ? driverResult.releasedButtons
      : (Array.isArray(releaseResult?.releasedButtons) ? releaseResult.releasedButtons : []);

    return {
      ok: true,
      status: getStatus(),
      releasedKeys,
      releasedButtons,
      reason: reasonText,
    };
  };

  const captureOnce = async () => {
    if (!driver) return null;
    const res = await callDriver(["screenshot"], { stream: true });
    if (!res || typeof res !== "object") return null;
    const data = typeof res.data === "string"
      ? res.data
      : (typeof res.image === "string" ? res.image : (typeof res.base64 === "string" ? res.base64 : null));
    if (!data) return null;
    frameSeq += 1;
    const envelope = makeFrameEnvelope({
      seq: frameSeq,
      width: Number(res.width ?? res.w ?? 0) || 0,
      height: Number(res.height ?? res.h ?? 0) || 0,
      mimeType: typeof (res.mimeType ?? res.mime_type) === "string" ? (res.mimeType ?? res.mime_type) : "image/png",
      timestampMs: Number.isFinite(Number(res.timestampMs ?? res.at)) ? Number(res.timestampMs ?? res.at) : Date.now(),
      data,
      damage: res.damage || null,
    });
    if (typeof frameCallback === "function") {
      try {
        frameCallback(envelope);
      } catch (err) {
        warnOnce("frame-callback", `ridealong host: frame callback error: ${err?.message || err}`);
      }
    }
    return envelope;
  };

  const startStreaming = ({ onFrame: callback, fps } = {}) => {
    if (typeof callback === "function") frameCallback = callback;
    if (fps !== undefined) streamFps = clampFps(fps, HOST_DEFAULTS.frameFps);
    if (streaming) return true;
    streaming = true;
    const schedule = () => {
      if (!streaming) return;
      streamTimer = setTimeout(run, Math.max(1, Math.round(1000 / streamFps)));
      streamTimer.unref?.();
    };
    const run = async () => {
      if (!streaming) return;
      if (!capturing) {
        capturing = true;
        try {
          await captureOnce();
        } catch (err) {
          if (!frameErrorLogged) {
            frameErrorLogged = true;
            warnOnce("frame-capture", `ridealong host: frame capture failed: ${err?.message || err}`);
          }
        } finally {
          capturing = false;
        }
      }
      schedule();
    };
    void run();
    return true;
  };

  const stopStreaming = () => {
    streaming = false;
    if (streamTimer) clearTimeout(streamTimer);
    streamTimer = null;
    return true;
  };

  const destroy = () => {
    stopPolling();
    stopStreaming();
  };

  const setReclaim = (policy) => {
    reclaimPolicy = normalizeReclaimPolicy(policy || {});
    return { ...reclaimPolicy };
  };

  return {
    getStatus,
    getState: () => state,
    isHumanActive: () => humanActive,
    isPanicking: () => panicActive,
    setReclaim,
    handleEvent,
    pollOnce,
    startPolling,
    stopPolling,
    acquireControl,
    revokeControl,
    resume,
    triggerPanic,
    captureOnce,
    startStreaming,
    stopStreaming,
    destroy,
  };
}
