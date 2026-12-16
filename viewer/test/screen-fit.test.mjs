import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SCREEN_FIT_HEIGHT,
  SCREEN_FIT_WIDTH,
  centeredPan,
  clampPan,
  fillHeightScale,
  isDoubleTap,
  nextScreenFit,
  normalizeScreenFit,
} from "../public/screen-fit.js";

test("screen fit mode normalizes and toggles between fit width and fill height", () => {
  assert.equal(normalizeScreenFit(undefined), SCREEN_FIT_WIDTH);
  assert.equal(normalizeScreenFit("bogus"), SCREEN_FIT_WIDTH);
  assert.equal(normalizeScreenFit("height"), SCREEN_FIT_HEIGHT);
  assert.equal(nextScreenFit(SCREEN_FIT_WIDTH), SCREEN_FIT_HEIGHT);
  assert.equal(nextScreenFit(SCREEN_FIT_HEIGHT), SCREEN_FIT_WIDTH);
});

test("pan clamps within the horizontally scaled screen and starts centered", () => {
  assert.equal(clampPan(50, 400, 1200), 0);
  assert.equal(clampPan(-2000, 400, 1200), -800);
  assert.equal(clampPan(-300, 400, 1200), -300);
  assert.equal(clampPan(-300, 400, 300), 0);
  assert.equal(centeredPan(400, 1200), -400);
  assert.equal(centeredPan(400, 300), 0);
});

test("fill height scale uses the available height and ignores empty sizes", () => {
  assert.equal(fillHeightScale(800, 1200), 800 / 1200);
  assert.equal(fillHeightScale(0, 1200), 0);
  assert.equal(fillHeightScale(800, 0), 0);
});

test("double tap requires two nearby taps inside the timeout", () => {
  const first = { x: 100, y: 100, at: 1000 };
  assert.equal(isDoubleTap(first, 110, 105, 1300), true);
  assert.equal(isDoubleTap(first, 150, 100, 1200), false);
  assert.equal(isDoubleTap(first, 100, 100, 1400), false);
  assert.equal(isDoubleTap(null, 100, 100, 1200), false);
});
