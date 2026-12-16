// Unified DesktopDriver JSON-RPC contract suite and host platform adapter
// contract tests. Exports runDriverContractSuite({ name, createDriver }) so
// Linux, macOS and Windows CI runners can point the same scenarios at the real
// ridealong-desktop driver; this file also runs the suite against an
// in-process mock driver and exercises host/platform/{darwin,win32,index}.mjs.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

import * as darwin from "../../host/platform/darwin.mjs";
import * as win32 from "../../host/platform/win32.mjs";
import * as platformAdapter from "../../host/platform/index.mjs";
import * as systemd from "../../host/systemd.mjs";

const MOCK_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const RPC_CODES = Object.freeze({
  control_locked: -32001,
  stale_ref: -32002,
  unsupported_capability: -32003,
  invalid_args: -32602,
  internal_error: -32000,
});

function makeRpcError(code, message) {
  const err = new Error(message);
  err.code = RPC_CODES[code] ?? -32000;
  err.rpcCode = err.code;
  err.machineCode = code;
  err.data = { code };
  return err;
}

function errorCode(err) {
  if (!err) return "";
  if (err.data && typeof err.data.code === "string") return err.data.code;
  if (typeof err.machineCode === "string") return err.machineCode;
  if (typeof err.code === "string") return err.code;
  if (typeof err.code === "number") {
    for (const [name, value] of Object.entries(RPC_CODES)) {
      if (value === err.code) return name;
    }
  }
  if (err.error && typeof err.error === "object") {
    if (err.error.data && typeof err.error.data.code === "string") return err.error.data.code;
    if (typeof err.error.code === "string") return err.error.code;
  }
  return "";
}

async function callDriver(driver, method, params = {}) {
  if (!driver) throw new TypeError("driver is not available");
  if (typeof driver.request === "function") {
    const result = await driver.request(method, params);
    if (
      result &&
      typeof result === "object" &&
      result.jsonrpc === "2.0" &&
      result.error &&
      typeof result.error === "object"
    ) {
      const err = new Error(result.error.message || `RPC ${method} failed`);
      err.data = result.error.data;
      err.code = result.error.code;
      throw err;
    }
    return result;
  }
  if (typeof driver.call === "function") {
    return driver.call(method, params);
  }
  throw new TypeError("createDriver() must return an object with request(method, params)");
}

async function expectRpcError(promise, expectedCode) {
  let caught = null;
  let result;
  try {
    result = await promise;
  } catch (err) {
    caught = err;
  }
  if (!caught) {
    if (result && typeof result === "object" && result.error) {
      caught = result.error;
    } else {
      assert.fail(
        `expected RPC error '${expectedCode}', got result ${JSON.stringify(result)}`,
      );
    }
  }
  const actual = errorCode(caught);
  assert.equal(
    actual,
    expectedCode,
    `expected RPC error '${expectedCode}', got '${actual}' (${caught?.message || caught})`,
  );
  return caught;
}

// Spec-compliant in-process DesktopDriver mock used to validate the contract
// suite itself without requiring an X11/Wayland session.
export function createInProcessDriver(options = {}) {
  const backend = options.backend || "mock";
  const width = Number.isFinite(Number(options.width)) ? Number(options.width) : 1280;
  const height = Number.isFinite(Number(options.height)) ? Number(options.height) : 800;
  const sessionsWithKeys = new Map();
  const sessionsWithButtons = new Map();
  const snapshots = new Map();
  const overlays = new Map();
  let nextRefId = 0;
  let nextGeneration = 0;
  let overlayGeneration = 0;
  let closed = false;

  const state = {
    lease: { token: null, owner: null, locked: false, reason: null },
    humanActive: false,
    humanSince: null,
    humanReason: null,
    panicActive: false,
    panicAt: null,
    panicReason: null,
    lastSeq: 0,
  };

  function statusSnapshot() {
    return {
      humanActive: state.humanActive,
      humanSince: state.humanSince,
      humanReason: state.humanReason,
      panicActive: state.panicActive,
      panicAt: state.panicAt,
      panicReason: state.panicReason,
      lastSeq: state.lastSeq,
    };
  }

  function nextRef() {
    nextRefId += 1;
    return `e${nextRefId}`;
  }

  function requireString(params, name) {
    const value = params?.[name];
    if (typeof value !== "string" || value.length === 0) {
      throw makeRpcError("invalid_args", `parameter '${name}' must be a non-empty string`);
    }
    return value;
  }

  function ensureLease(sessionId, leaseToken) {
    if (closed) throw makeRpcError("control_locked", "driver is shutting down");
    if (state.panicActive) {
      throw makeRpcError(
        "control_locked",
        `synthetic input is locked: panic active (${state.panicReason || "panic active"}); explicit resume required`,
      );
    }
    if (state.humanActive) {
      throw makeRpcError(
        "control_locked",
        `synthetic input is locked: human input priority (${state.humanReason || "human input priority"}); explicit resume required`,
      );
    }
    if (state.lease.locked) {
      throw makeRpcError(
        "control_locked",
        `synthetic input is locked: ${state.lease.reason || "input lease is locked"}`,
      );
    }
    if (state.lease.owner && state.lease.owner !== sessionId) {
      throw makeRpcError(
        "control_locked",
        `input lease belongs to session '${state.lease.owner}', not '${sessionId}'`,
      );
    }
    if (state.lease.token && leaseToken !== state.lease.token) {
      throw makeRpcError("control_locked", "input lease token does not match");
    }
  }

  function recordKeyDown(sessionId, keyName) {
    if (!sessionsWithKeys.has(sessionId)) sessionsWithKeys.set(sessionId, new Set());
    sessionsWithKeys.get(sessionId).add(keyName);
  }

  function recordKeyUp(sessionId, keyName) {
    const set = sessionsWithKeys.get(sessionId);
    if (set) {
      set.delete(keyName);
      if (set.size === 0) sessionsWithKeys.delete(sessionId);
    }
  }

  function drainSessionInput(sessionId) {
    const keys = [...(sessionsWithKeys.get(sessionId) || [])];
    const buttons = [...(sessionsWithButtons.get(sessionId) || [])];
    sessionsWithKeys.delete(sessionId);
    sessionsWithButtons.delete(sessionId);
    return { keys, buttons };
  }

  function drainAllInput() {
    const keys = [];
    const buttons = [];
    for (const sessionId of new Set([
      ...sessionsWithKeys.keys(),
      ...sessionsWithButtons.keys(),
    ])) {
      const drained = drainSessionInput(sessionId);
      keys.push(...drained.keys);
      buttons.push(...drained.buttons);
    }
    return { keys, buttons };
  }

  function resolveRef(sessionId, refId) {
    const snapshot = snapshots.get(sessionId);
    if (!snapshot) {
      throw makeRpcError(
        "stale_ref",
        `ref '${refId}' is stale: no snapshot exists for session '${sessionId}'; take a new snapshot`,
      );
    }
    if (!snapshot.refs.has(refId)) {
      throw makeRpcError(
        "stale_ref",
        `ref '${refId}' is unknown or stale in generation ${snapshot.generation}; take a new snapshot`,
      );
    }
    return snapshot.refs.get(refId);
  }

  function parseKey(params) {
    const key = requireString(params, "key");
    const action = typeof params.action === "string" ? params.action : "tap";
    if (!["tap", "down", "up"].includes(action)) {
      throw makeRpcError("invalid_args", "action must be tap, down or up");
    }
    return { key, action };
  }

  const methods = {
    async capabilities() {
      const platformCapabilities = {
        os: process.platform,
        arch: process.arch,
        containment: "mock_in_process",
        limitations: ["in-process mock driver; no real desktop capture or injection"],
      };
      return {
        backend,
        display: ":mock",
        width,
        height,
        atspi: true,
        xtest: true,
        xshm: true,
        overlay: true,
        frameDelta: true,
        actionsBatch: true,
        audio: false,
        hostMode: false,
        humanActive: state.humanActive,
        panicActive: state.panicActive,
        platform_capabilities: platformCapabilities,
        platformCapabilities,
      };
    },

    async screenshot(params = {}) {
      if (params.format !== undefined && params.format !== null) {
        if (String(params.format).toLowerCase() !== "png") {
          throw makeRpcError(
            "unsupported_capability",
            `screenshot format '${params.format}' is not supported; only png is available`,
          );
        }
      }
      return {
        width: 1,
        height: 1,
        mimeType: "image/png",
        dataBase64: MOCK_PNG_BASE64,
        data: MOCK_PNG_BASE64,
      };
    },

    async windows() {
      return {
        activeWindowId: 100,
        windows: [
          {
            id: 100,
            title: "Mock Editor",
            wmClass: "mock",
            bounds: { x: 0, y: 0, width, height },
            focused: true,
          },
        ],
      };
    },

    async snapshot(params = {}) {
      const sessionId = typeof params.sessionId === "string" && params.sessionId
        ? params.sessionId
        : "default";
      nextGeneration += 1;
      const generation = nextGeneration;
      const windowRef = nextRef();
      const buttonRef = nextRef();
      const tree = [
        {
          ref: windowRef,
          role: "window",
          name: "Mock Editor",
          bounds: { x: 0, y: 0, width, height },
          actions: ["activate", "close"],
          states: ["visible", "focused"],
          windowId: 100,
        },
        {
          ref: buttonRef,
          role: "push_button",
          name: "Submit",
          bounds: { x: 100, y: 120, width: 96, height: 32 },
          actions: ["press"],
          states: ["enabled"],
          windowId: 100,
        },
      ];
      snapshots.set(sessionId, {
        generation,
        refs: new Map(tree.map((node) => [node.ref, node])),
      });
      return {
        generation,
        capturedAt: new Date().toISOString(),
        screen: { width, height },
        activeWindowId: 100,
        windows: (await methods.windows()).windows,
        tree,
      };
    },

    async click(params = {}) {
      const sessionId = requireString(params, "sessionId");
      ensureLease(sessionId, params.leaseToken);
      if (params.ref !== undefined && params.ref !== null) {
        resolveRef(sessionId, String(params.ref));
      } else if (
        !Number.isFinite(Number(params.x)) ||
        !Number.isFinite(Number(params.y))
      ) {
        throw makeRpcError("invalid_args", "click requires x and y or a snapshot ref");
      }
      return { ok: true };
    },

    async move(params = {}) {
      const sessionId = requireString(params, "sessionId");
      ensureLease(sessionId, params.leaseToken);
      if (!Number.isFinite(Number(params.x)) || !Number.isFinite(Number(params.y))) {
        throw makeRpcError("invalid_args", "move requires finite x and y");
      }
      return { ok: true };
    },

    async drag(params = {}) {
      const sessionId = requireString(params, "sessionId");
      ensureLease(sessionId, params.leaseToken);
      return { ok: true };
    },

    async scroll(params = {}) {
      const sessionId = requireString(params, "sessionId");
      ensureLease(sessionId, params.leaseToken);
      return { ok: true };
    },

    async type_text(params = {}) {
      const sessionId = requireString(params, "sessionId");
      ensureLease(sessionId, params.leaseToken);
      requireString(params, "text");
      return { ok: true, method: params.method || "keyboard", usedClipboard: false };
    },

    async key(params = {}) {
      const sessionId = requireString(params, "sessionId");
      ensureLease(sessionId, params.leaseToken);
      const { key, action } = parseKey(params);
      if (action === "down") recordKeyDown(sessionId, key);
      if (action === "up") recordKeyUp(sessionId, key);
      return { ok: true };
    },

    async release_input(params = {}) {
      const sessionId = typeof params.sessionId === "string" && params.sessionId
        ? params.sessionId
        : null;
      const releases = sessionId
        ? drainSessionInput(sessionId)
        : drainAllInput();
      return { releasedKeys: releases.keys, releasedButtons: releases.buttons };
    },

    async lease_set(params = {}) {
      const leaseToken = typeof params.leaseToken === "string" ? params.leaseToken : null;
      const ownerSession = typeof params.ownerSessionId === "string"
        ? params.ownerSessionId
        : null;
      const locked = params.locked === true;
      if (!locked && (state.humanActive || state.panicActive)) {
        throw makeRpcError(
          "control_locked",
          "cannot unlock input lease while human activity or panic is active; call clear_human_active explicitly",
        );
      }
      const previousOwner = state.lease.owner;
      const ownerChanged = previousOwner !== ownerSession;
      state.lease.token = leaseToken;
      state.lease.owner = ownerSession;
      state.lease.locked = locked;
      if (!locked) state.lease.reason = null;
      if (locked) {
        const releases = drainAllInput();
        return { ok: true, releasedKeys: releases.keys, releasedButtons: releases.buttons };
      }
      const keys = [];
      const buttons = [];
      if (ownerChanged) {
        for (const sessionId of new Set([
          ...sessionsWithKeys.keys(),
          ...sessionsWithButtons.keys(),
        ])) {
          if (ownerSession && sessionId === ownerSession) continue;
          const releases = drainSessionInput(sessionId);
          keys.push(...releases.keys);
          buttons.push(...releases.buttons);
        }
      }
      return { ok: true, releasedKeys: keys, releasedButtons: buttons };
    },

    async lease_revoke(params = {}) {
      const reason = typeof params.reason === "string" && params.reason
        ? params.reason
        : "lease revoked";
      state.lease.locked = true;
      state.lease.reason = reason;
      const releases = drainAllInput();
      overlays.clear();
      overlayGeneration += 1;
      return { ok: true, releasedKeys: releases.keys, releasedButtons: releases.buttons };
    },

    async panic(params = {}) {
      const reason = typeof params.reason === "string" && params.reason
        ? params.reason
        : "manual panic";
      state.humanActive = true;
      state.humanSince = state.humanSince ?? Date.now();
      state.humanReason = reason;
      state.panicActive = true;
      state.panicAt = state.panicAt ?? Date.now();
      state.panicReason = reason;
      state.lastSeq += 1;
      state.lease.locked = true;
      state.lease.reason = `panic: ${reason}`;
      const releases = drainAllInput();
      overlays.clear();
      overlayGeneration += 1;
      return {
        ok: true,
        releasedKeys: releases.keys,
        releasedButtons: releases.buttons,
        status: statusSnapshot(),
      };
    },

    async human_status() {
      return statusSnapshot();
    },

    async clear_human_active(params = {}) {
      const leaseToken = typeof params.leaseToken === "string" ? params.leaseToken : null;
      const ownerSession = typeof params.ownerSessionId === "string"
        ? params.ownerSessionId
        : null;
      const clearPanic = params.clearPanic === true;
      if (clearPanic) {
        state.panicActive = false;
        state.panicAt = null;
        state.panicReason = null;
      }
      state.humanActive = false;
      state.humanSince = null;
      state.humanReason = null;
      const panicStillActive = state.panicActive;
      state.lease.token = leaseToken;
      state.lease.owner = ownerSession;
      state.lease.locked = panicStillActive;
      if (!panicStillActive) state.lease.reason = null;
      return {
        ok: true,
        releasedKeys: [],
        releasedButtons: [],
        status: statusSnapshot(),
      };
    },

    async events_poll(params = {}) {
      const sinceSeq = Number(params.sinceSeq) || 0;
      const events = state.lastSeq > sinceSeq
        ? [{
          seq: state.lastSeq,
          kind: state.panicActive ? "manual_panic" : "manual_panic",
          reason: state.panicReason || state.humanReason || "",
          timestampMs: Date.now(),
        }]
        : [];
      return { events, status: statusSnapshot() };
    },

    async overlay_annotate(params = {}) {
      const sessionId = requireString(params, "sessionId");
      if (!Array.isArray(params.annotations)) {
        throw makeRpcError("invalid_args", "parameter 'annotations' must be an array");
      }
      const parsed = params.annotations.map((item, index) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          throw makeRpcError("invalid_args", `annotation[${index}] must be an object`);
        }
        const kind = typeof item.kind === "string" ? item.kind.toLowerCase() : "";
        if (!["box", "circle", "arrow", "highlight", "label", "text"].includes(kind)) {
          throw makeRpcError("invalid_args", `annotation[${index}].kind is invalid`);
        }
        return {
          ...item,
          id: item.id || `ann-${index + 1}`,
          kind,
          color: item.color || "#ff0000",
        };
      });
      if (params.replace === true || !overlays.has(sessionId)) {
        overlays.set(sessionId, parsed);
      } else {
        overlays.get(sessionId).push(...parsed);
      }
      overlayGeneration += 1;
      const list = overlays.get(sessionId);
      return {
        ok: true,
        generation: overlayGeneration,
        count: list.length,
        windowId: 9001,
        active: true,
      };
    },

    async overlay_clear(params = {}) {
      const sessionId = typeof params.sessionId === "string" && params.sessionId
        ? params.sessionId
        : null;
      if (sessionId) overlays.delete(sessionId);
      else overlays.clear();
      overlayGeneration += 1;
      const active = overlays.size > 0;
      return {
        ok: true,
        active,
        generation: overlayGeneration,
        windowId: active ? 9001 : null,
      };
    },

    async overlay_cursor(params = {}) {
      const sessionId = requireString(params, "sessionId");
      return {
        ok: true,
        generation: overlayGeneration,
        active: true,
        windowId: 9001,
        cursor: {
          x: Number(params.x) || 0,
          y: Number(params.y) || 0,
          visible: params.visible !== false,
          color: params.color || "#ff0000",
          label: params.label || null,
        },
      };
    },

    async overlay_status(params = {}) {
      return {
        ok: true,
        generation: overlayGeneration,
        active: false,
        windowId: null,
        text: params.text || "",
        mode: params.mode || "normal",
        visible: params.visible !== false,
      };
    },

    async overlay_bar(params = {}) {
      return {
        ok: true,
        generation: overlayGeneration,
        active: false,
        windowId: null,
        visible: params.visible !== false,
        mode: params.mode || "normal",
        label: params.label || "",
        position: params.position || "top-right",
      };
    },

    async actions_batch(params = {}) {
      const sessionId = requireString(params, "sessionId");
      if (!Array.isArray(params.actions) || params.actions.length === 0) {
        throw makeRpcError("invalid_args", "parameter 'actions' must be a non-empty array");
      }
      ensureLease(sessionId, params.leaseToken);
      const results = [];
      for (const [index, action] of params.actions.entries()) {
        if (!action || typeof action !== "object") {
          throw makeRpcError("invalid_args", `actions[${index}] must be an object`);
        }
        const rawType = action.type ?? action.kind;
        const type = typeof rawType === "string"
          ? rawType.toLowerCase().replace(/[_-]/g, "")
          : "";
        switch (type) {
          case "click": {
            if (action.ref !== undefined && action.ref !== null) {
              resolveRef(sessionId, String(action.ref));
            }
            results.push({ action: "click", ok: true });
            break;
          }
          case "move":
            results.push({ action: "move", ok: true });
            break;
          case "drag":
            results.push({ action: "drag", ok: true });
            break;
          case "scroll":
            results.push({ action: "scroll", ok: true });
            break;
          case "typetext":
          case "type":
            results.push({ action: "type_text", ok: true });
            break;
          case "key": {
            const key = requireString(action, "key");
            const keyAction = typeof action.action === "string" ? action.action : "tap";
            if (keyAction === "down") recordKeyDown(sessionId, key);
            if (keyAction === "up") recordKeyUp(sessionId, key);
            results.push({ action: "key", ok: true });
            break;
          }
          case "wait":
            results.push({ action: "wait", ok: true, waitedMs: Number(action.ms) || 0 });
            break;
          default:
            throw makeRpcError("invalid_args", `actions[${index}] has unknown action`);
        }
      }
      return {
        ok: true,
        completed: results.length,
        total: params.actions.length,
        abortedAt: null,
        error: null,
        results,
        releasedKeys: [],
        releasedButtons: [],
      };
    },

    async session_cleanup(params = {}) {
      const sessionId = requireString(params, "sessionId");
      const releases = drainSessionInput(sessionId);
      snapshots.delete(sessionId);
      overlays.delete(sessionId);
      overlayGeneration += 1;
      const windowIds = Array.isArray(params.windowIds) ? params.windowIds : [];
      return {
        closedWindows: windowIds,
        remainingWindows: [],
        releasedKeys: releases.keys,
        releasedButtons: releases.buttons,
        overlayActive: overlays.size > 0,
      };
    },

    async focus_window() {
      return { ok: true };
    },

    async close_window() {
      return { ok: true, closed: true };
    },

    async clipboard_get() {
      return { text: "" };
    },

    async clipboard_set(params = {}) {
      return { ok: true, previousText: "", text: params.text || "" };
    },

    async clipboard_restore() {
      return { restored: true };
    },

    async frame_delta() {
      return { width, height, tiles: [], changed: false };
    },

    async wait_for_change() {
      return { changed: false, timeout: true };
    },

    async audio_status() {
      return { available: false, backend: "none" };
    },
  };

  return {
    async request(method, params = {}) {
      if (closed) throw makeRpcError("control_locked", "driver is shutting down");
      if (typeof method !== "string" || !method) {
        throw makeRpcError("invalid_args", "method must be a non-empty string");
      }
      const handler = methods[method];
      if (!handler) {
        throw makeRpcError("unsupported_capability", `unknown method '${method}'`);
      }
      return handler(params || {});
    },
    async close() {
      closed = true;
    },
    get isClosed() {
      return closed;
    },
  };
}

export function runDriverContractSuite({ name = "driver", createDriver } = {}) {
  if (typeof createDriver !== "function") {
    throw new TypeError("runDriverContractSuite requires a createDriver() function");
  }

  async function withDriver(fn) {
    const driver = await createDriver();
    try {
      return await fn(driver);
    } finally {
      if (driver && typeof driver.close === "function") {
        await driver.close();
      }
    }
  }

  test(`${name}: capabilities returns required keys`, () => withDriver(async (driver) => {
    const capabilities = await callDriver(driver, "capabilities");
    assert.equal(typeof capabilities.backend, "string");
    assert.ok(capabilities.backend.length > 0, "capabilities.backend must not be empty");
    assert.equal(typeof capabilities.width, "number");
    assert.ok(Number.isFinite(capabilities.width) && capabilities.width > 0);
    assert.equal(typeof capabilities.height, "number");
    assert.ok(Number.isFinite(capabilities.height) && capabilities.height > 0);
    assert.equal(typeof capabilities.overlay, "boolean");

    const platformCapabilities = capabilities.platform_capabilities ?? capabilities.platformCapabilities;
    if (platformCapabilities !== undefined) {
      assert.equal(typeof platformCapabilities.os, "string");
      assert.equal(typeof platformCapabilities.arch, "string");
      assert.equal(typeof platformCapabilities.containment, "string");
      assert.ok(Array.isArray(platformCapabilities.limitations));
      assert.ok(platformCapabilities.limitations.every((entry) => typeof entry === "string"));
    }
  }));

  test(`${name}: screenshot returns PNG base64 and dimensions`, () => withDriver(async (driver) => {
    const screenshot = await callDriver(driver, "screenshot", {
      sessionId: "contract-screenshot",
      format: "png",
    });
    assert.equal(typeof screenshot.width, "number");
    assert.ok(Number.isFinite(screenshot.width) && screenshot.width > 0);
    assert.equal(typeof screenshot.height, "number");
    assert.ok(Number.isFinite(screenshot.height) && screenshot.height > 0);
    assert.equal(typeof screenshot.dataBase64, "string");
    assert.ok(screenshot.dataBase64.length > 0, "screenshot.dataBase64 must not be empty");
    if (screenshot.mimeType !== undefined) {
      assert.equal(screenshot.mimeType, "image/png");
    }
    const png = Buffer.from(screenshot.dataBase64, "base64");
    assert.ok(png.length >= 8, "decoded screenshot must contain PNG bytes");
    assert.deepEqual(
      [...png.subarray(0, 8)],
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      "screenshot must start with the PNG signature",
    );
  }));

  test(`${name}: snapshot returns generation/tree/windows and stale ref fails with stale_ref`, () => withDriver(async (driver) => {
    const sessionId = "contract-snapshot";
    const first = await callDriver(driver, "snapshot", { sessionId });
    assert.equal(typeof first.generation, "number");
    assert.ok(first.generation >= 1);
    assert.ok(Array.isArray(first.tree) && first.tree.length > 0);
    assert.ok(Array.isArray(first.windows));
    const oldRef = first.tree.find((node) => node && typeof node.ref === "string")?.ref;
    assert.equal(typeof oldRef, "string");

    const second = await callDriver(driver, "snapshot", { sessionId });
    assert.ok(second.generation > first.generation, "snapshot generation must increase");
    assert.ok(Array.isArray(second.tree) && second.tree.length > 0);
    const freshRef = second.tree.find((node) => node && typeof node.ref === "string")?.ref;
    assert.equal(typeof freshRef, "string");

    await expectRpcError(
      callDriver(driver, "click", { sessionId, ref: oldRef }),
      "stale_ref",
    );
    const clicked = await callDriver(driver, "click", { sessionId, ref: freshRef });
    assert.equal(clicked.ok, true);
  }));

  test(`${name}: lease_set and lease_revoke lock input and release held keys/buttons`, () => withDriver(async (driver) => {
    const sessionId = "contract-lease";
    const unlocked = await callDriver(driver, "lease_set", {
      leaseToken: "tok-1",
      ownerSessionId: sessionId,
      locked: false,
    });
    assert.equal(unlocked.ok, true);
    assert.ok(Array.isArray(unlocked.releasedKeys));
    assert.ok(Array.isArray(unlocked.releasedButtons));

    await callDriver(driver, "key", {
      sessionId,
      leaseToken: "tok-1",
      key: "Shift",
      action: "down",
    });
    await callDriver(driver, "key", {
      sessionId,
      leaseToken: "tok-1",
      key: "Control",
      action: "down",
    });

    const locked = await callDriver(driver, "lease_set", {
      leaseToken: "tok-1",
      ownerSessionId: sessionId,
      locked: true,
    });
    assert.equal(locked.ok, true);
    assert.ok(Array.isArray(locked.releasedKeys));
    assert.ok(Array.isArray(locked.releasedButtons));
    assert.ok(locked.releasedKeys.length >= 1, "locking the lease must release held keys");
    assert.ok(locked.releasedKeys.some((entry) => /shift/i.test(entry)));
    assert.ok(locked.releasedKeys.some((entry) => /control/i.test(entry)));

    await expectRpcError(
      callDriver(driver, "move", { sessionId, leaseToken: "tok-1", x: 10, y: 20 }),
      "control_locked",
    );

    const reacquired = await callDriver(driver, "lease_set", {
      leaseToken: "tok-2",
      ownerSessionId: sessionId,
      locked: false,
    });
    assert.equal(reacquired.ok, true);
    await expectRpcError(
      callDriver(driver, "move", { sessionId, leaseToken: "tok-1", x: 10, y: 20 }),
      "control_locked",
    );
    await callDriver(driver, "key", {
      sessionId,
      leaseToken: "tok-2",
      key: "Alt",
      action: "down",
    });

    const revoked = await callDriver(driver, "lease_revoke", { reason: "contract revoke" });
    assert.equal(revoked.ok, true);
    assert.ok(Array.isArray(revoked.releasedKeys));
    assert.ok(Array.isArray(revoked.releasedButtons));
    assert.ok(revoked.releasedKeys.some((entry) => /alt/i.test(entry)));

    await expectRpcError(
      callDriver(driver, "click", { sessionId, leaseToken: "tok-2", x: 10, y: 20 }),
      "control_locked",
    );
    await expectRpcError(
      callDriver(driver, "key", {
        sessionId,
        leaseToken: "tok-2",
        key: "a",
        action: "tap",
      }),
      "control_locked",
    );
  }));

  test(`${name}: panic locks immediately, releases held input and clear_human_active resumes`, () => withDriver(async (driver) => {
    const sessionId = "contract-panic";
    await callDriver(driver, "lease_set", {
      leaseToken: "panic-tok",
      ownerSessionId: sessionId,
      locked: false,
    });
    await callDriver(driver, "key", {
      sessionId,
      leaseToken: "panic-tok",
      key: "Shift",
      action: "down",
    });

    const panic = await callDriver(driver, "panic", { reason: "contract panic" });
    assert.equal(panic.ok, true);
    assert.ok(Array.isArray(panic.releasedKeys));
    assert.ok(Array.isArray(panic.releasedButtons));
    assert.ok(panic.releasedKeys.length >= 1, "panic must release held input immediately");

    const status = await callDriver(driver, "human_status");
    assert.equal(status.panicActive, true);
    assert.equal(status.humanActive, true);

    await expectRpcError(
      callDriver(driver, "move", { sessionId, leaseToken: "panic-tok", x: 1, y: 2 }),
      "control_locked",
    );
    await expectRpcError(
      callDriver(driver, "lease_set", {
        leaseToken: "panic-tok-2",
        ownerSessionId: sessionId,
        locked: false,
      }),
      "control_locked",
    );

    const cleared = await callDriver(driver, "clear_human_active", {
      leaseToken: "resume-tok",
      ownerSessionId: sessionId,
      clearPanic: true,
    });
    assert.equal(cleared.ok, true);
    const resumed = await callDriver(driver, "human_status");
    assert.equal(resumed.panicActive, false);
    assert.equal(resumed.humanActive, false);

    const moved = await callDriver(driver, "move", {
      sessionId,
      leaseToken: "resume-tok",
      x: 5,
      y: 6,
    });
    assert.equal(moved.ok, true);
  }));

  test(`${name}: overlay, actions_batch and session_cleanup work cleanly`, () => withDriver(async (driver) => {
    const sessionId = "contract-cleanup";
    await callDriver(driver, "lease_set", {
      leaseToken: "cleanup-tok",
      ownerSessionId: sessionId,
      locked: false,
    });

    const annotated = await callDriver(driver, "overlay_annotate", {
      sessionId,
      annotations: [
        {
          kind: "box",
          x: 10,
          y: 10,
          width: 100,
          height: 40,
          color: "#ff0000",
          label: "Target",
        },
      ],
    });
    assert.equal(annotated.ok, true);
    assert.equal(typeof annotated.generation, "number");
    assert.equal(annotated.count, 1);

    const cleared = await callDriver(driver, "overlay_clear", { sessionId });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.active, false);

    await callDriver(driver, "key", {
      sessionId,
      leaseToken: "cleanup-tok",
      key: "Shift",
      action: "down",
    });
    const batch = await callDriver(driver, "actions_batch", {
      sessionId,
      leaseToken: "cleanup-tok",
      actions: [
        { type: "move", x: 20, y: 30 },
        { type: "click", x: 20, y: 30 },
        { type: "key", key: "a", action: "tap" },
        { type: "type", text: "hi" },
      ],
    });
    assert.equal(batch.ok, true);
    assert.equal(batch.total, 4);
    assert.equal(batch.completed, 4);
    assert.ok(Array.isArray(batch.results) && batch.results.length === 4);
    assert.ok(Array.isArray(batch.releasedKeys));
    assert.ok(Array.isArray(batch.releasedButtons));

    const cleanup = await callDriver(driver, "session_cleanup", {
      sessionId,
      pids: [4242],
      pgids: [4242],
      windowIds: [100],
    });
    assert.ok(Array.isArray(cleanup.closedWindows));
    assert.ok(Array.isArray(cleanup.remainingWindows));
    assert.ok(Array.isArray(cleanup.releasedKeys));
    assert.ok(Array.isArray(cleanup.releasedButtons));
    assert.ok(cleanup.releasedKeys.some((entry) => /shift/i.test(entry)));
    assert.equal(typeof cleanup.overlayActive, "boolean");
    assert.equal(cleanup.overlayActive, false);
  }));
}

function makeTempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ridealong-${label}-`));
}

test("host/platform/darwin generates LaunchAgent plist and runs argv-only launchctl commands", async () => {
  const homeDir = makeTempDir("darwin-launchagent");
  try {
    const programArguments = [
      "/opt/RideAlong/ridealong-desktop",
      "host",
      "serve",
      "--label",
      "Tom & Jerry",
    ];
    const xml = darwin.generateLaunchAgentPlist({
      programArguments,
      homeDir,
      runAtLoad: true,
      keepAlive: true,
    });
    assert.match(xml, /<key>Label<\/key>\s*<string>local\.ridealong\.host<\/string>/);
    assert.match(xml, /<key>ProgramArguments<\/key>\s*<array>/);
    assert.ok(xml.includes("<string>/opt/RideAlong/ridealong-desktop</string>"));
    assert.ok(xml.includes("<string>Tom &amp; Jerry</string>"));
    assert.match(xml, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(xml, /<key>KeepAlive<\/key>\s*<true\/>/);
    assert.match(xml, /<key>StandardOutPath<\/key>/);
    assert.match(xml, /<key>StandardErrorPath<\/key>/);
    assert.ok(xml.includes(path.join(homeDir, "Library", "Logs", "RideAlong", "host.out.log")));
    assert.ok(xml.includes(path.join(homeDir, "Library", "Logs", "RideAlong", "host.err.log")));
    assert.ok(xml.trimEnd().endsWith("</plist>"));
    assert.ok(!xml.includes("<key>Shell</key>"));

    const paths = darwin.defaultLaunchAgentPaths(homeDir);
    assert.equal(paths.plistPath, path.join(homeDir, "Library", "LaunchAgents", "local.ridealong.host.plist"));

    const calls = [];
    const runner = async (bin, args, options = {}) => {
      calls.push({ bin, args, options });
      return { code: 0, stdout: "", stderr: "" };
    };
    const installed = await darwin.installLaunchAgent({
      runner,
      homeDir,
      programArguments,
      uid: 501,
    });
    assert.equal(installed.ok, true);
    assert.equal(installed.plistPath, paths.plistPath);
    assert.equal(installed.domain, "gui/501");
    assert.equal(fs.existsSync(paths.plistPath), true);
    assert.ok(fs.readFileSync(paths.plistPath, "utf8").includes("Tom &amp; Jerry"));
    assert.deepEqual(calls[0].args, ["bootstrap", "gui/501", paths.plistPath]);

    const started = await darwin.startLaunchAgent({ runner, uid: 501 });
    assert.equal(started.ok, true);
    assert.deepEqual(calls[1].args, ["kickstart", "-k", "gui/501/local.ridealong.host"]);

    const stopped = await darwin.stopLaunchAgent({ runner, uid: 501 });
    assert.equal(stopped.ok, true);
    assert.deepEqual(calls[2].args, ["kill", "SIGTERM", "gui/501/local.ridealong.host"]);

    const uninstalled = await darwin.uninstallLaunchAgent({ runner, homeDir, uid: 501 });
    assert.equal(uninstalled.ok, true);
    assert.equal(uninstalled.removed, true);
    assert.equal(fs.existsSync(paths.plistPath), false);
    assert.deepEqual(calls[3].args, ["bootout", "gui/501/local.ridealong.host"]);

    for (const entry of calls) {
      assert.equal(entry.bin, "launchctl");
      assert.ok(Array.isArray(entry.args));
      assert.ok(entry.args.every((value) => typeof value === "string"));
      assert.equal(entry.options.shell, false);
      assert.ok(!entry.args.some((value) => /sh\s+-c|bash\s+-c|cmd\s+\/c/i.test(value)));
    }
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("host/platform/darwin PGID containment, limitations and permission onboarding", async () => {
  assert.deepEqual(
    [...darwin.DARWIN_CONTAINMENT_LIMITATIONS],
    ["macOS lacks Linux cgroups; cleanup uses process groups and launchd"],
  );

  const spawnCalls = [];
  const killCalls = [];
  let alive = true;
  const containment = darwin.createDarwinContainment({
    spawnFn: async (bin, args, options) => {
      spawnCalls.push({ bin, args, options });
      return { pid: 4321, unref() {} };
    },
    killFn: async (target, signal) => {
      killCalls.push([target, signal]);
      if (signal === "SIGTERM") alive = false;
    },
    isAliveFn: () => alive,
    sleepFn: async () => {},
  });

  assert.equal(containment.platform, "darwin");
  assert.equal(containment.containment, "process_group_launchd");
  assert.deepEqual(containment.limitations, [
    "macOS lacks Linux cgroups; cleanup uses process groups and launchd",
  ]);
  const permissionText = JSON.stringify(containment.permissionGuide);
  for (const permission of ["Screen Recording", "Accessibility", "Input Monitoring"]) {
    assert.ok(permissionText.includes(permission), `missing permission onboarding for ${permission}`);
    assert.ok(
      containment.permissions.some((entry) => entry.name === permission),
      `permissions array missing ${permission}`,
    );
  }
  assert.ok(permissionText.includes("System Settings > Privacy & Security"));

  const launched = await containment.launchInSession({
    sessionId: "session-darwin",
    app: "/Applications/TextEdit.app/Contents/MacOS/TextEdit",
    args: ["--foo"],
  });
  assert.equal(launched.pid, 4321);
  assert.equal(launched.pgid, 4321);
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].bin, "/Applications/TextEdit.app/Contents/MacOS/TextEdit");
  assert.deepEqual(spawnCalls[0].args, ["--foo"]);
  assert.equal(spawnCalls[0].options.shell, false);
  assert.equal(spawnCalls[0].options.detached, true);

  const stopped = await containment.stopSession("session-darwin", { termMs: 5, pollMs: 1 });
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.pgid, 4321);
  assert.ok(stopped.signaled.includes("SIGTERM"));
  assert.deepEqual(killCalls[0], [-4321, "SIGTERM"]);
  assert.equal(containment.listSessions().length, 0);

  // SIGKILL escalation still targets the negative PGID.
  const escalationCalls = [];
  let aliveEscalation = true;
  const escalation = darwin.createDarwinContainment({
    killFn: async (target, signal) => {
      escalationCalls.push([target, signal]);
      if (signal === "SIGKILL") aliveEscalation = false;
    },
    isAliveFn: () => aliveEscalation,
    sleepFn: async () => {},
    termMs: 2,
    killGraceMs: 2,
    pollMs: 1,
  });
  escalation.trackSession("session-escalate", { pid: 5000, pgid: 5000 });
  const escalated = await escalation.stopSession("session-escalate", {
    termMs: 2,
    killGraceMs: 2,
    pollMs: 1,
  });
  assert.equal(escalated.stopped, true);
  assert.ok(escalationCalls.some(([target, signal]) => target === -5000 && signal === "SIGTERM"));
  assert.ok(escalationCalls.some(([target, signal]) => target === -5000 && signal === "SIGKILL"));

  const guide = darwin.darwinPermissionGuide({ appName: "RideAlong" });
  assert.equal(guide.platform, "darwin");
  assert.equal(guide.requirements.length, 3);
  assert.ok(guide.summary.includes("Screen Recording"));
  assert.ok(guide.summary.includes("Accessibility"));
  assert.ok(guide.summary.includes("Input Monitoring"));
});

test("host/platform/win32 generates config, named pipe, scheduled task args and argv-only schtasks", async () => {
  assert.equal(
    win32.windowsNamedPipePath("demo"),
    "\\\\.\\pipe\\ridealong-host-demo",
  );
  assert.equal(
    win32.windowsNamedPipePath("Demo Host"),
    "\\\\.\\pipe\\ridealong-host-Demo-Host",
  );

  const config = win32.generateWindowsHostConfig({
    name: "demo",
    programArguments: [
      "C:\\Program Files\\RideAlong\\ridealong-host.exe",
      "--serve",
    ],
  });
  assert.equal(config.platform, "win32");
  assert.equal(config.name, "demo");
  assert.equal(config.pipePath, "\\\\.\\pipe\\ridealong-host-demo");
  assert.equal(config.namedPipePath, config.pipePath);
  assert.equal(config.viewerTransport, "named_pipe");
  assert.equal(config.elevated, false);
  assert.equal(config.uac.elevated, false);
  assert.equal(config.uac.canInjectElevatedWindows, false);
  assert.match(config.uac.warning, /UAC|elevated/i);
  assert.deepEqual(config.jobObject.limitFlags, ["JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE"]);
  assert.equal(
    config.jobObject.limitFlagValues.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    win32.WINDOWS_JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
  );
  assert.equal(config.jobObject.limitMask, 0x00002000);
  assert.ok(Array.isArray(config.scheduledTask.createArgs));
  assert.ok(config.scheduledTask.createArgs.includes("/Create"));
  assert.ok(config.scheduledTask.createArgs.includes("/TN"));
  assert.ok(config.scheduledTask.createArgs.includes(config.scheduledTask.taskName));
  assert.ok(config.scheduledTask.createArgs.includes("/TR"));

  const createArgs = win32.buildScheduledTaskArgs({
    action: "create",
    taskName: "RideAlong Test",
    programArguments: ["C:\\Program Files\\RideAlong\\ridealong-host.exe", "--serve"],
  });
  assert.ok(Array.isArray(createArgs));
  assert.ok(createArgs.every((entry) => typeof entry === "string"));
  assert.equal(createArgs[0], "/Create");
  assert.ok(createArgs.includes("/TN"));
  assert.ok(createArgs.includes("RideAlong Test"));
  const trIndex = createArgs.indexOf("/TR");
  assert.ok(trIndex > 0);
  assert.ok(createArgs[trIndex + 1].includes("ridealong-host.exe"));
  assert.deepEqual(
    win32.buildScheduledTaskArgs({ action: "delete", taskName: "RideAlong Test" }),
    ["/Delete", "/TN", "RideAlong Test", "/F"],
  );
  assert.deepEqual(
    win32.buildScheduledTaskArgs({ action: "start", taskName: "RideAlong Test" }),
    ["/Run", "/TN", "RideAlong Test"],
  );
  assert.deepEqual(
    win32.buildScheduledTaskArgs({ action: "end", taskName: "RideAlong Test" }),
    ["/End", "/TN", "RideAlong Test"],
  );

  const runnerArgs = win32.windowsUserSessionRunnerArgs({
    executable: "node",
    hostScript: "C:\\RideAlong\\host\\daemon.mjs",
    configPath: "C:\\RideAlong\\host.json",
    pipePath: "\\\\.\\pipe\\ridealong-host-demo",
  });
  assert.ok(Array.isArray(runnerArgs));
  assert.ok(runnerArgs.includes("host"));
  assert.ok(runnerArgs.includes("serve"));

  const calls = [];
  const runner = async (bin, args, options = {}) => {
    calls.push({ bin, args, options });
    return { code: 0, stdout: "", stderr: "" };
  };
  const installed = await win32.installScheduledTask({
    runner,
    taskName: "RideAlong Test",
    programArguments: ["C:\\Program Files\\RideAlong\\ridealong-host.exe", "--serve"],
  });
  assert.equal(installed.ok, true);
  assert.deepEqual(calls[0].args, createArgs);
  const uninstalled = await win32.uninstallScheduledTask({ runner, taskName: "RideAlong Test" });
  assert.equal(uninstalled.ok, true);
  const started = await win32.startScheduledTask({ runner, taskName: "RideAlong Test" });
  assert.equal(started.ok, true);
  const stopped = await win32.stopScheduledTask({ runner, taskName: "RideAlong Test" });
  assert.equal(stopped.ok, true);

  for (const entry of calls) {
    assert.equal(entry.bin, "schtasks");
    assert.ok(Array.isArray(entry.args));
    assert.ok(entry.args.every((value) => typeof value === "string"));
    assert.equal(entry.options.shell, false);
    assert.ok(!entry.args.some((value) => /cmd\s+\/c|powershell|sh\s+-c/i.test(value)));
  }
});

test("host/platform/win32 Job Object containment and UAC elevation warning", async () => {
  const terminated = [];
  const containment = win32.createWindowsContainment({
    name: "demo",
    terminateProcess: async (pid, meta) => {
      terminated.push({ pid, meta });
    },
  });

  assert.equal(containment.platform, "win32");
  assert.equal(containment.containment, "job_object_kill_on_close");
  assert.equal(containment.pipePath, "\\\\.\\pipe\\ridealong-host-demo");
  assert.equal(containment.namedPipePath, containment.pipePath);
  assert.equal(containment.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, 0x00002000);
  assert.ok(containment.jobObject.limitFlags.includes("JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE"));
  assert.equal(containment.jobObject.limitMask, 0x00002000);
  assert.equal(containment.jobObject.killOnJobClose, true);

  assert.equal(containment.elevated, false);
  assert.equal(containment.driverElevated, false);
  assert.equal(containment.canInjectElevatedWindows, false);
  assert.equal(containment.uac.elevated, false);
  assert.equal(containment.uac.canInjectElevatedWindows, false);
  assert.match(containment.uac.warning, /UAC/);
  assert.match(containment.uac.warning, /elevated: false/);
  assert.match(containment.uac.warning, /cannot inject/i);
  assert.equal(containment.uacWarning, win32.WINDOWS_UAC_WARNING);
  assert.ok(JSON.stringify(containment.limitations).includes("UAC"));

  const job = containment.createSessionJob("session-win");
  assert.equal(job.sessionId, "session-win");
  assert.equal(job.limitMask, 0x00002000);
  assert.deepEqual(job.limitFlags, ["JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE"]);
  assert.equal(job.killOnClose, true);
  assert.equal(job.closed, false);

  const assigned = containment.assignProcess("session-win", 1111);
  assert.deepEqual(assigned.processes, [1111]);
  containment.assignProcessToJob("session-win", 2222);
  assert.deepEqual(containment.listJobs()[0].processes, [1111, 2222]);

  const closed = await containment.closeSessionJob("session-win");
  assert.equal(closed.closed, true);
  assert.equal(closed.jobClosed, true);
  assert.deepEqual(closed.killedPids, [1111, 2222]);
  assert.deepEqual(closed.remainingPids, []);
  assert.equal(closed.limitMask, 0x00002000);
  assert.equal(terminated.length, 2);
  assert.equal(terminated[0].pid, 1111);
  assert.equal(terminated[0].meta.reason, "job_object_kill_on_job_close");
  assert.equal(containment.listJobs()[0].closed, true);

  const hostConfig = containment.generateHostConfig();
  assert.equal(hostConfig.pipePath, "\\\\.\\pipe\\ridealong-host-demo");
  assert.equal(hostConfig.elevated, false);
});

test("host/platform/index dispatches linux, darwin and win32 adapters", () => {
  const linux = platformAdapter.getHostPlatformAdapter("linux");
  assert.equal(linux.platform, "linux");
  assert.equal(linux.adapter, "systemd");
  assert.equal(linux.createContainment, systemd.createSystemdContainment);
  assert.equal(linux.createSystemdContainment, systemd.createSystemdContainment);
  assert.equal(linux.module, systemd);

  const mac = platformAdapter.getHostPlatformAdapter("darwin");
  assert.equal(mac.platform, "darwin");
  assert.equal(mac.adapter, "launchd");
  assert.equal(mac.containment, "process_group_launchd");
  assert.equal(mac.createContainment, darwin.createDarwinContainment);
  assert.equal(mac.createDarwinContainment, darwin.createDarwinContainment);
  assert.equal(mac.installLaunchAgent, darwin.installLaunchAgent);
  assert.equal(mac.module, darwin);
  assert.equal(platformAdapter.getHostPlatformAdapter("macos"), mac);

  const windows = platformAdapter.getHostPlatformAdapter("win32");
  assert.equal(windows.platform, "win32");
  assert.equal(windows.containment, "job_object_kill_on_close");
  assert.equal(windows.createContainment, win32.createWindowsContainment);
  assert.equal(windows.createWindowsContainment, win32.createWindowsContainment);
  assert.equal(windows.elevated, false);
  assert.equal(windows.canInjectElevatedWindows, false);
  assert.equal(windows.module, win32);
  assert.equal(platformAdapter.getHostPlatformAdapter("windows"), windows);

  assert.equal(platformAdapter.isSupportedHostPlatform("linux"), true);
  assert.equal(platformAdapter.isSupportedHostPlatform("darwin"), true);
  assert.equal(platformAdapter.isSupportedHostPlatform("win32"), true);
  assert.equal(platformAdapter.isSupportedHostPlatform("plan9"), false);
  assert.throws(
    () => platformAdapter.getHostPlatformAdapter("plan9"),
    (err) => err && err.code === "unsupported_platform",
  );

  const current = platformAdapter.getHostPlatformAdapter();
  const expected = process.platform === "darwin"
    ? "darwin"
    : process.platform === "win32"
      ? "win32"
      : "linux";
  assert.equal(current.platform, expected);
});

const isMain = process.argv[1]
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  runDriverContractSuite({
    name: "in-process mock driver",
    createDriver: () => createInProcessDriver(),
  });
}
