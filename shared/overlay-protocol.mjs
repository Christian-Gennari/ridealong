// Shared overlay command/event protocol for RideAlong Phase 3:
// click-through annotations, agent cursor, tutoring captions, control bar,
// and capture-sync barriers (hiding overlay during agent screenshots).

export const OVERLAY_COMMANDS = Object.freeze({
  ANNOTATE: "annotate",
  CLEAR: "clear",
  CURSOR: "cursor",
  STATUS: "status",
  BAR: "bar",
  STOP: "stop",
  CAPTURE_BEGIN: "capture_begin",
  CAPTURE_END: "capture_end",
});

export const ANNOTATION_KINDS = Object.freeze([
  "circle",
  "arrow",
  "box",
  "label",
  "highlight",
  "steps",
]);

export const OVERLAY_DEFAULTS = Object.freeze({
  ttlMs: 10_000,
  minTtlMs: 250,
  maxTtlMs: 120_000,
  color: "#38bdf8",
  strokeWidth: 3,
  maxAnnotationsPerSession: 64,
});

export function normalizeColor(color, fallback = OVERLAY_DEFAULTS.color) {
  if (typeof color !== "string") return fallback;
  const trimmed = color.trim();
  if (/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(trimmed)) return trimmed;
  return fallback;
}

export function normalizeTtlMs(ttlMs, fallback = OVERLAY_DEFAULTS.ttlMs) {
  const num = Number(ttlMs);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(OVERLAY_DEFAULTS.minTtlMs, Math.min(OVERLAY_DEFAULTS.maxTtlMs, Math.round(num)));
}

export function normalizeAnnotation(raw, index = 0) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError(`annotation[${index}] must be an object`);
  }
  const kind = typeof raw.kind === "string" ? raw.kind.trim().toLowerCase() : "";
  if (!ANNOTATION_KINDS.includes(kind)) {
    throw new TypeError(`annotation[${index}].kind must be one of: ${ANNOTATION_KINDS.join(", ")}`);
  }
  const out = {
    id: typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : `ann-${index + 1}`,
    kind,
    color: normalizeColor(raw.color),
    strokeWidth: Number.isFinite(Number(raw.strokeWidth))
      ? Math.max(1, Math.min(20, Math.round(Number(raw.strokeWidth))))
      : OVERLAY_DEFAULTS.strokeWidth,
    ttlMs: normalizeTtlMs(raw.ttlMs),
  };
  if (typeof raw.ref === "string" && raw.ref.trim()) out.ref = raw.ref.trim();
  if (typeof raw.label === "string" && raw.label.trim()) out.label = raw.label.trim().slice(0, 240);
  if (typeof raw.text === "string" && raw.text.trim()) out.text = raw.text.trim().slice(0, 400);
  if (Array.isArray(raw.steps)) {
    out.steps = raw.steps
      .filter((s) => typeof s === "string" && s.trim())
      .map((s) => s.trim().slice(0, 200))
      .slice(0, 12);
  }
  for (const field of ["x", "y", "width", "height", "radius", "fromX", "fromY", "toX", "toY"]) {
    if (raw[field] !== undefined && raw[field] !== null) {
      const value = Number(raw[field]);
      if (!Number.isFinite(value)) {
        throw new TypeError(`annotation[${index}].${field} must be a finite number`);
      }
      out[field] = Math.round(value);
    }
  }
  return out;
}

export function makeOverlayCommand(command, payload = {}) {
  if (!Object.values(OVERLAY_COMMANDS).includes(command)) {
    throw new TypeError(`Unknown overlay command: ${String(command)}`);
  }
  return {
    command,
    timestampMs: Date.now(),
    ...payload,
  };
}
