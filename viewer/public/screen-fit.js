// Pure helpers for the phone screen fit-width / fill-height toggle.
export const SCREEN_FIT_WIDTH = "width";
export const SCREEN_FIT_HEIGHT = "height";

export function normalizeScreenFit(value) {
  return value === SCREEN_FIT_HEIGHT ? SCREEN_FIT_HEIGHT : SCREEN_FIT_WIDTH;
}

export function nextScreenFit(value) {
  return normalizeScreenFit(value) === SCREEN_FIT_HEIGHT
    ? SCREEN_FIT_WIDTH
    : SCREEN_FIT_HEIGHT;
}

export function clampPan(panX, viewportWidth, contentWidth) {
  const vw = Number(viewportWidth);
  const cw = Number(contentWidth);
  const value = Number(panX);
  if (!Number.isFinite(vw) || !Number.isFinite(cw) || vw <= 0 || cw <= vw) return 0;
  const safe = Number.isFinite(value) ? value : 0;
  return Math.min(0, Math.max(vw - cw, safe));
}

export function centeredPan(viewportWidth, contentWidth) {
  const vw = Number(viewportWidth);
  const cw = Number(contentWidth);
  if (!Number.isFinite(vw) || !Number.isFinite(cw) || vw <= 0 || cw <= vw) return 0;
  return clampPan(-(cw - vw) / 2, vw, cw);
}

export function fillHeightScale(viewportHeight, contentHeight) {
  const vh = Number(viewportHeight);
  const ch = Number(contentHeight);
  if (!Number.isFinite(vh) || !Number.isFinite(ch) || vh <= 0 || ch <= 0) return 0;
  return vh / ch;
}

export function isDoubleTap(
  previous,
  x,
  y,
  time,
  { timeoutMs = 300, distancePx = 24 } = {},
) {
  if (!previous) return false;
  const dt = Number(time) - Number(previous.at);
  const dx = Number(x) - Number(previous.x);
  const dy = Number(y) - Number(previous.y);
  if (!Number.isFinite(dt) || !Number.isFinite(dx) || !Number.isFinite(dy)) return false;
  return dt >= 0 && dt <= timeoutMs && Math.hypot(dx, dy) <= distancePx;
}
