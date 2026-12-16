// Small helper to update the voice section of a session ledger record atomically.

export function updateVoiceLedger(ledger, sessionId, updater, logger) {
  if (!ledger || typeof ledger !== "object" || typeof sessionId !== "string" || !sessionId) return null;
  const writeBase = (draft) => {
    if (typeof ledger.write !== "function") return null;
    const next = updater(draft) || draft;
    return ledger.write({ ...next, v: 1, id: sessionId, updatedAt: Date.now() });
  };
  try {
    const existing = typeof ledger.read === "function" ? ledger.read(sessionId) : null;
    if (!existing) {
      const base = {
        v: 1,
        id: sessionId,
        label: `session ${sessionId}`,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      const written = writeBase(base);
      if (written) return written;
    }
    if (typeof ledger.patch === "function") {
      const patched = ledger.patch(sessionId, (draft) => {
        const next = updater(draft) || draft;
        return next;
      });
      if (patched) return patched;
      if (existing) {
        const draft = { ...existing };
        const next = updater(draft) || draft;
        if (typeof ledger.write === "function") {
          return ledger.write({ ...next, v: 1, id: sessionId, updatedAt: Date.now() });
        }
      }
    }
    if (existing) {
      const draft = { ...existing };
      const next = updater(draft) || draft;
      if (typeof ledger.write === "function") {
        return ledger.write({ ...next, v: 1, id: sessionId, updatedAt: Date.now() });
      }
    }
    return null;
  } catch (err) {
    if (logger && typeof logger.warn === "function") {
      logger.warn("voice.ledger.update_failed", err?.message || String(err));
    }
    return null;
  }
}

export function ensureVoiceRecord(draft, sessionId) {
  const existing = draft.voice && typeof draft.voice === "object" && !Array.isArray(draft.voice)
    ? draft.voice
    : {};
  const voice = { ...existing, sessionId };
  if (!Array.isArray(voice.resources)) voice.resources = [];
  if (!Array.isArray(voice.toolCalls)) voice.toolCalls = [];
  if (!Array.isArray(voice.captions)) voice.captions = [];
  draft.voice = voice;
  return voice;
}
