// Voice audio pipeline: microphone capture, desktop audio monitor and TTS
// playback handles with deterministic, idempotent cleanup and instant barge-in.
// Zero external dependencies; factories are injectable for tests or PipeWire/PulseAudio.

const noopHandle = () => ({ stop() {} });

function stopHandle(handle, logger, kind) {
  if (!handle) return;
  try {
    if (typeof handle === "function") {
      handle();
      return;
    }
    if (typeof handle.stop === "function") handle.stop();
    else if (typeof handle.cancel === "function") handle.cancel();
    else if (typeof handle.close === "function") handle.close();
    else if (typeof handle.end === "function") handle.end();
    else if (typeof handle.destroy === "function") handle.destroy();
    else if (typeof handle.kill === "function") handle.kill();
  } catch (err) {
    if (logger && typeof logger.warn === "function") {
      logger.warn(`voice.audio.${kind}.stop_failed`, err?.message || String(err));
    }
  }
}

export function createAudioPipeline({ micFactory, ttsFactory, monitorFactory, logger } = {}) {
  const handles = {
    mic: null,
    monitor: null,
    tts: null,
  };
  const queuedTts = [];
  const activeList = [];
  let capturing = false;
  let speaking = false;
  let monitoring = false;
  let destroyed = false;

  const addActive = (name) => {
    if (!activeList.includes(name)) activeList.push(name);
  };
  const removeActive = (name) => {
    const index = activeList.indexOf(name);
    if (index !== -1) activeList.splice(index, 1);
  };

  const log = (kind, err) => {
    if (logger && typeof logger.warn === "function") {
      logger.warn(`voice.audio.${kind}`, err?.message || String(err));
    }
  };

  const micFactoryFn = typeof micFactory === "function" ? micFactory : noopHandle;
  const monitorFactoryFn = typeof monitorFactory === "function" ? monitorFactory : noopHandle;
  const ttsFactoryFn = typeof ttsFactory === "function" ? ttsFactory : null;

  function startMic(options = {}) {
    if (capturing) return handles.mic;
    let handle = null;
    try {
      handle = micFactoryFn({ onAudio: options.onAudio, logger });
    } catch (err) {
      log("mic.start_failed", err);
      throw err;
    }
    handles.mic = handle || null;
    capturing = true;
    addActive("mic");
    return handles.mic;
  }

  function stopMic() {
    const wasCapturing = capturing;
    const handle = handles.mic;
    handles.mic = null;
    capturing = false;
    removeActive("mic");
    stopHandle(handle, logger, "mic");
    return wasCapturing;
  }

  function startMonitor(options = {}) {
    if (monitoring) return handles.monitor;
    let handle = null;
    try {
      handle = monitorFactoryFn({ onAudio: options.onAudio, logger });
    } catch (err) {
      log("monitor.start_failed", err);
      throw err;
    }
    handles.monitor = handle || null;
    monitoring = true;
    addActive("monitor");
    return handles.monitor;
  }

  function stopMonitor() {
    const wasMonitoring = monitoring;
    const handle = handles.monitor;
    handles.monitor = null;
    monitoring = false;
    removeActive("monitor");
    stopHandle(handle, logger, "monitor");
    return wasMonitoring;
  }

  function finishTts(handle) {
    if (handles.tts !== handle) return;
    handles.tts = null;
    speaking = false;
    removeActive("tts");
  }

  function playTts(chunk) {
    if (destroyed) return null;
    if (handles.tts && speaking) {
      const existing = handles.tts;
      if (typeof existing.write === "function") {
        try {
          existing.write(chunk);
          return existing;
        } catch (err) {
          log("tts.write_failed", err);
        }
      }
      // A new chunk on a handle without streaming write restarts playback.
      stopHandle(existing, logger, "tts");
      handles.tts = null;
      speaking = false;
      removeActive("tts");
    }
    let handle = null;
    if (ttsFactoryFn) {
      try {
        handle = ttsFactoryFn(chunk, { onEnded: () => finishTts(handle) });
      } catch (err) {
        log("tts.start_failed", err);
        throw err;
      }
    }
    handle = handle || { stop() {} };
    if (typeof handle === "object" && !("onended" in handle) && !("onEnded" in handle)) {
      // Factory may wire onEnded via the callback argument; nothing else required.
    }
    handles.tts = handle;
    speaking = true;
    addActive("tts");
    return handle;
  }

  function stopTts() {
    const wasSpeaking = speaking;
    const handle = handles.tts;
    handles.tts = null;
    queuedTts.length = 0;
    speaking = false;
    removeActive("tts");
    stopHandle(handle, logger, "tts");
    return wasSpeaking;
  }

  function cleanupAll() {
    destroyed = true;
    stopTts();
    stopMic();
    stopMonitor();
    handles.mic = null;
    handles.monitor = null;
    handles.tts = null;
    queuedTts.length = 0;
    activeList.length = 0;
    capturing = false;
    speaking = false;
    monitoring = false;
    return {
      capturing,
      speaking,
      monitoring,
      activeHandles: [],
    };
  }

  function snapshot() {
    return {
      capturing,
      speaking,
      monitoring,
      activeHandles: [...activeList],
    };
  }

  const pipeline = {
    get capturing() { return capturing; },
    get speaking() { return speaking; },
    get monitoring() { return monitoring; },
    get activeHandles() { return [...activeList]; },
    startMic,
    stopMic,
    startMonitor,
    stopMonitor,
    playTts,
    stopTts,
    cleanupAll,
    snapshot,
  };
  return pipeline;
}
