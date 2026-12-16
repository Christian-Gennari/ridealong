// MCP tool definitions and handlers for the desktop_* tool surface.
import {
  DESKTOP_ERROR,
  DesktopError,
  MUTATING_DESKTOP_TOOLS,
  normalizeKeyName,
  validateCoords,
} from "../shared/desktop-protocol.mjs";
import { ANNOTATION_KINDS, normalizeAnnotation } from "../shared/overlay-protocol.mjs";
import { sleep } from "../shared/session-runtime.mjs";

const sessionProp = {
  type: "string",
  description: "Session id. The server injects this automatically; agents normally omit it.",
};

const windowIdProp = {
  anyOf: [{ type: "string" }, { type: "integer" }],
  description: "Driver window id (for example \"0x400003\" or a numeric id).",
};

const coordProps = {
  x: { type: "number", description: "Virtual desktop X pixel from the left edge of the primary screen." },
  y: { type: "number", description: "Virtual desktop Y pixel from the top edge of the primary screen." },
};

const screenshotProp = {
  type: "boolean",
  description: "When true, wait for the screen to settle after this action and return the post-action screenshot in this same reply (same PNG image and size format as desktop_screenshot). Default false. Pass screenshot:true to verify an action in one call.",
};

const settleMsProp = {
  type: "integer",
  minimum: 0,
  maximum: 5000,
  description: "Maximum milliseconds to wait for the screen to settle before the screenshot (clamped to 50-600 ms). Defaults to smart change detection up to 600 ms. Used only when screenshot is true.",
};

const screenshotScaleProp = {
  type: "number",
  exclusiveMinimum: 0,
  maximum: 4,
  description: "Output scale for the screenshot when screenshot is true (same as desktop_screenshot scale).",
};

const VERIFY_HINT = " Pass screenshot:true to wait for the screen to settle and return the post-action screenshot in the same reply.";
const SCREENSHOT_MUTATING_TOOLS = new Set([
  "desktop_click",
  "desktop_double_click",
  "desktop_right_click",
  "desktop_type",
  "desktop_key",
  "desktop_scroll",
  "desktop_drag",
  "desktop_actions",
  "desktop_launch",
  "desktop_focus",
]);

const SNAPSHOT_KEEP_ROLES = new Set(["application", "window", "frame"]);
const SNAPSHOT_SENTINEL_COORD = -100000;

const hasSnapshotContent = (node) => Boolean(
  (typeof node.name === "string" && node.name.trim())
  || (typeof node.text === "string" && node.text.trim())
  || (Array.isArray(node.actions) && node.actions.length > 0),
);

const isHiddenSnapshotNode = (node) => {
  const states = Array.isArray(node.states) ? node.states : [];
  const invisible = states.length > 0
    && !states.includes("visible")
    && !states.includes("showing");
  const bounds = node.bounds;
  const offscreen = Boolean(bounds && (
    !(Number(bounds.width) > 0)
    || !(Number(bounds.height) > 0)
    || Number(bounds.x) <= SNAPSHOT_SENTINEL_COORD
    || Number(bounds.y) <= SNAPSHOT_SENTINEL_COORD
  ));
  return invisible || offscreen;
};

// Drop empty layout/decoration nodes and invisible widgets from a driver
// snapshot tree. Element refs stay unchanged; children of dropped nodes are
// reattached to their nearest kept ancestor so parentRef never dangles.
export function trimSnapshot(snapshot, { includeHidden = false } = {}) {
  if (includeHidden) return snapshot;
  if (!snapshot || typeof snapshot !== "object" || !Array.isArray(snapshot.tree)) return snapshot;
  const tree = snapshot.tree.filter((node) => {
    if (!node || typeof node !== "object") return false;
    if (SNAPSHOT_KEEP_ROLES.has(node.role)) return true;
    if (!hasSnapshotContent(node)) return false;
    return !isHiddenSnapshotNode(node);
  });
  if (tree.length === snapshot.tree.length) return snapshot;
  const byRef = new Map();
  for (const node of snapshot.tree) {
    if (node && typeof node === "object" && typeof node.ref === "string") byRef.set(node.ref, node);
  }
  const keptRefs = new Set(tree.map((node) => node.ref).filter((ref) => typeof ref === "string"));
  const nearestKeptParent = (ref) => {
    let current = byRef.get(ref)?.parentRef;
    const seen = new Set();
    while (typeof current === "string" && current && !seen.has(current)) {
      if (keptRefs.has(current)) return current;
      seen.add(current);
      current = byRef.get(current)?.parentRef;
    }
    return undefined;
  };
  const trimmed = tree.map((node) => {
    const parent = nearestKeptParent(node.ref);
    if (parent) {
      if (node.parentRef === parent) return node;
      return { ...node, parentRef: parent };
    }
    if (Object.prototype.hasOwnProperty.call(node, "parentRef")) {
      const { parentRef: _dropped, ...rest } = node;
      return rest;
    }
    return node;
  });
  return { ...snapshot, tree: trimmed };
}

const SETTLE_MIN_MS = 50;
const SETTLE_MAX_MS = 600;
const SETTLE_QUIET_MS = 120;
const SETTLE_POLL_MS = 25;

const presenceShort = (value, limit = 28) => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
};

// Short human labels for the host/container presence pill. Never put typed
// text, clipboard contents or other user data in these strings.
export const DESKTOP_PRESENCE_LABELS = Object.freeze({
  desktop_click: (args) => {
    if (Number(args?.clickCount) === 2) return "Double-clicking on the desktop";
    if (args?.button === "right") return "Right-clicking on the desktop";
    return "Clicking on the desktop";
  },
  desktop_double_click: () => "Double-clicking on the desktop",
  desktop_right_click: () => "Right-clicking on the desktop",
  desktop_drag: () => "Dragging",
  desktop_scroll: () => "Scrolling",
  desktop_type: () => "Typing on the desktop",
  desktop_key: (args) => {
    const key = Array.isArray(args?.key) ? args.key.join("+") : args?.key;
    return `Pressing ${presenceShort(key, 16)}`;
  },
  desktop_launch: (args) => `Opening ${presenceShort(args?.app, 28)}`,
  desktop_focus: () => "Focusing a window",
  desktop_close_window: () => "Closing a window",
  desktop_actions: (args) => `Running ${Array.isArray(args?.actions) ? args.actions.length : 0} desktop actions`,
});

export const DESKTOP_TOOLS = [
  {
    name: "desktop_capabilities",
    description: "Report what the active desktop backend supports: capture, input, windows, accessibility tree, overlay, clipboard and lease features.",
    inputSchema: {
      type: "object",
      properties: { sessionId: sessionProp },
    },
  },
  {
    name: "desktop_snapshot",
    description: "Read the current desktop accessibility tree and window list. Elements carry a short-lived ref usable by desktop_click; stale refs fail with stale_ref, so re-snapshot when that happens. Empty layout nodes and hidden or off-screen widgets are omitted unless includeHidden is true.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        windowId: windowIdProp,
        maxDepth: { type: "integer", minimum: 1, maximum: 64, description: "Maximum accessibility tree depth." },
        includeHidden: { type: "boolean", description: "Include hidden or off-screen elements." },
      },
    },
  },
  {
    name: "desktop_screenshot",
    description: "Capture the full virtual desktop or one window or region as a PNG image with its pixel dimensions. Use when the app has no useful accessibility tree.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        windowId: windowIdProp,
        region: {
          type: "object",
          description: "Optional virtual desktop rectangle to capture.",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number", minimum: 1 },
            height: { type: "number", minimum: 1 },
          },
          required: ["x", "y", "width", "height"],
        },
        scale: { type: "number", exclusiveMinimum: 0, maximum: 4, description: "Optional output scale factor." },
      },
    },
  },
  {
    name: "desktop_click",
    description: "Click at desktop pixel coordinates or on an accessibility element ref from desktop_snapshot." + VERIFY_HINT,
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        ...coordProps,
        ref: { type: "string", description: "Element ref from the latest desktop_snapshot." },
        button: { type: "string", enum: ["left", "middle", "right"], description: "Mouse button (default left)." },
        clickCount: { type: "integer", minimum: 1, maximum: 3, description: "Number of clicks (default 1)." },
        modifiers: { type: "array", items: { type: "string" }, description: "Held modifiers such as ctrl or shift." },
        screenshot: screenshotProp,
        settleMs: settleMsProp,
        scale: screenshotScaleProp,
      },
      anyOf: [
        { required: ["x", "y"] },
        { required: ["ref"] },
      ],
    },
  },
  {
    name: "desktop_double_click",
    description: "Double-click at desktop pixel coordinates or on an accessibility element ref." + VERIFY_HINT,
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        ...coordProps,
        ref: { type: "string", description: "Element ref from the latest desktop_snapshot." },
        button: { type: "string", enum: ["left", "middle", "right"], description: "Mouse button (default left)." },
        modifiers: { type: "array", items: { type: "string" } },
        screenshot: screenshotProp,
        settleMs: settleMsProp,
        scale: screenshotScaleProp,
      },
      anyOf: [
        { required: ["x", "y"] },
        { required: ["ref"] },
      ],
    },
  },
  {
    name: "desktop_right_click",
    description: "Right-click at desktop pixel coordinates or on an accessibility element ref." + VERIFY_HINT,
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        ...coordProps,
        ref: { type: "string", description: "Element ref from the latest desktop_snapshot." },
        modifiers: { type: "array", items: { type: "string" } },
        screenshot: screenshotProp,
        settleMs: settleMsProp,
        scale: screenshotScaleProp,
      },
      anyOf: [
        { required: ["x", "y"] },
        { required: ["ref"] },
      ],
    },
  },
  {
    name: "desktop_move",
    description: "Move the mouse pointer to desktop pixel coordinates.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        ...coordProps,
        durationMs: { type: "integer", minimum: 0, maximum: 10000 },
      },
      required: ["x", "y"],
    },
  },
  {
    name: "desktop_drag",
    description: "Drag from one desktop point to another with a held mouse button." + VERIFY_HINT,
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        from: {
          type: "object",
          properties: { x: { type: "number" }, y: { type: "number" } },
          required: ["x", "y"],
        },
        to: {
          type: "object",
          properties: { x: { type: "number" }, y: { type: "number" } },
          required: ["x", "y"],
        },
        fromX: { type: "number" },
        fromY: { type: "number" },
        toX: { type: "number" },
        toY: { type: "number" },
        durationMs: { type: "integer", minimum: 0, maximum: 30000 },
        button: { type: "string", enum: ["left", "middle", "right"] },
        screenshot: screenshotProp,
        settleMs: settleMsProp,
        scale: screenshotScaleProp,
      },
    },
  },
  {
    name: "desktop_scroll",
    description: "Scroll at the current pointer position or at desktop pixel coordinates. Positive deltaY scrolls down, positive deltaX scrolls right." + VERIFY_HINT,
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        ...coordProps,
        deltaX: { type: "number", description: "Horizontal scroll pixels." },
        deltaY: { type: "number", description: "Vertical scroll pixels." },
        screenshot: screenshotProp,
        settleMs: settleMsProp,
        scale: screenshotScaleProp,
      },
    },
  },
  {
    name: "desktop_type",
    description: "Type text into the focused window. Uses keyboard input, or clipboard paste when requested or when the keyboard layout cannot emit the text." + VERIFY_HINT,
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        text: { type: "string", description: "Text to type." },
        method: { type: "string", enum: ["auto", "keyboard", "clipboard"], description: "Input method (default auto)." },
        screenshot: screenshotProp,
        settleMs: settleMsProp,
        scale: screenshotScaleProp,
      },
      required: ["text"],
    },
  },
  {
    name: "desktop_key",
    description: "Press a named key or key combination, for example \"Enter\", \"Escape\", \"F5\" or \"Ctrl+Shift+T\". Key names are validated against a fixed table." + VERIFY_HINT,
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        key: { type: "string", description: "Key name or combination joined with '+'." },
        durationMs: { type: "integer", minimum: 0, maximum: 10000, description: "Optional hold duration." },
        screenshot: screenshotProp,
        settleMs: settleMsProp,
        scale: screenshotScaleProp,
      },
      required: ["key"],
    },
  },
  {
    name: "desktop_windows",
    description: "List desktop windows with their ids, titles, classes, bounds, pids and session ownership.",
    inputSchema: {
      type: "object",
      properties: { sessionId: sessionProp },
    },
  },
  {
    name: "desktop_focus",
    description: "Focus a desktop window by id." + VERIFY_HINT,
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        windowId: windowIdProp,
        screenshot: screenshotProp,
        settleMs: settleMsProp,
        scale: screenshotScaleProp,
      },
      required: ["windowId"],
    },
  },
  {
    name: "desktop_close_window",
    description: "Ask a desktop window to close through the window manager (WM_DELETE_WINDOW).",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        windowId: windowIdProp,
      },
      required: ["windowId"],
    },
  },
  {
    name: "desktop_launch",
    description: "Launch an allowed native application as an argv array (never a shell string) inside this session's process group, private desktop environment and scratch home. Returns pid and pgid." + VERIFY_HINT,
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        app: { type: "string", description: "Allowed application id, executable name or path." },
        args: { type: "array", items: { type: "string" }, description: "Argument array; no shell expansion is performed." },
        cwd: { type: "string", description: "Optional working directory." },
        env: { type: "object", additionalProperties: { type: "string" }, description: "Optional extra environment variables." },
        screenshot: screenshotProp,
        settleMs: settleMsProp,
        scale: screenshotScaleProp,
      },
      required: ["app"],
    },
  },
  {
    name: "desktop_clipboard",
    description: "Read or write the desktop clipboard. Writes are recorded so teardown restores the human's earlier clipboard only if it still holds the agent's text.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        action: { type: "string", enum: ["get", "set"], description: "Read (get) or replace (set) the clipboard." },
        text: { type: "string", description: "Text to place on the clipboard when action is set." },
      },
      required: ["action"],
    },
  },
  {
    name: "desktop_wait",
    description: "Wait a bounded time in milliseconds (clamped to 0-30000 ms) for the desktop or an application to settle.",
    inputSchema: {
      type: "object",
      properties: {
        ms: { type: "integer", minimum: 0, maximum: 30000, description: "Milliseconds to wait." },
      },
    },
  },
  {
    name: "desktop_actions",
    description: "Run 1 to 64 desktop input actions in one ordered batch (click, move, drag, scroll, type, key or bounded wait). Every action is validated and policy checked before the batch starts; the whole batch is refused if any action is blocked." + VERIFY_HINT,
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        actions: {
          type: "array",
          minimum: 1,
          maximum: 64,
          description: "Ordered desktop actions to execute as one batch.",
          items: {
            type: "object",
            properties: {
              type: { type: "string", enum: ["click", "move", "drag", "scroll", "type", "key", "wait"] },
              x: { type: "number" },
              y: { type: "number" },
              ref: { type: "string" },
              button: { type: "string", enum: ["left", "middle", "right"] },
              clickCount: { type: "integer", minimum: 1, maximum: 3 },
              modifiers: { type: "array", items: { type: "string" } },
              durationMs: { type: "integer", minimum: 0, maximum: 30000 },
              from: {
                type: "object",
                properties: { x: { type: "number" }, y: { type: "number" } },
                required: ["x", "y"],
              },
              to: {
                type: "object",
                properties: { x: { type: "number" }, y: { type: "number" } },
                required: ["x", "y"],
              },
              fromX: { type: "number" },
              fromY: { type: "number" },
              toX: { type: "number" },
              toY: { type: "number" },
              deltaX: { type: "number" },
              deltaY: { type: "number" },
              text: { type: "string" },
              method: { type: "string", enum: ["auto", "keyboard", "clipboard"] },
              key: { type: "string" },
              ms: { type: "integer", minimum: 0, maximum: 5000 },
            },
            required: ["type"],
          },
        },
        screenshot: screenshotProp,
        settleMs: settleMsProp,
        scale: screenshotScaleProp,
      },
      required: ["actions"],
    },
  },
  {
    name: "desktop_wait_for_change",
    description: "Wait until the desktop changes (or the timeout passes) and report the change sequence and changed pixel count. Read-only and allowed in tutoring mode.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        sinceSeq: { type: "integer", minimum: 0, description: "Last observed frame or change sequence." },
        timeoutMs: { type: "integer", minimum: 0, maximum: 30000, description: "Maximum time to wait (default 3000 ms)." },
        pollMs: { type: "integer", minimum: 25, maximum: 2000, description: "Polling interval (default 100 ms)." },
        minChangedPixels: { type: "integer", minimum: 0, description: "Minimum changed pixels needed to report a change." },
      },
    },
  },
  {
    name: "ridealong_steer",
    description: "Read and drain any pending human steering messages for this session. Read-only; mid-task steering is also appended to desktop tool results automatically.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
      },
    },
  },
  {
    name: "desktop_handover",
    description: "Hand the desktop to the human for something only they can do (a password, 2FA code, CAPTCHA or decision). Their viewer unlocks and shows the reason, and this waits until they hand back.",
    inputSchema: {
      type: "object",
      properties: {
        reason: { type: "string", description: "One short line: what you need from them." },
      },
      required: ["reason"],
    },
  },
  {
    name: "desktop_annotate",
    description: "Draw click-through annotations (circle, arrow, box, label, highlight or steps) on the desktop overlay. Allowed in normal and tutoring mode; set clear to true to remove existing annotations.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        annotations: {
          type: "array",
          description: "Annotations to draw. Each has a kind and optional label, text, steps, ref or pixel geometry.",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              kind: { type: "string", enum: [...ANNOTATION_KINDS] },
              label: { type: "string" },
              text: { type: "string" },
              steps: { type: "array", items: { type: "string" } },
              ref: { type: "string" },
              color: { type: "string" },
              strokeWidth: { type: "number" },
              ttlMs: { type: "number" },
              x: { type: "number" },
              y: { type: "number" },
              width: { type: "number" },
              height: { type: "number" },
              radius: { type: "number" },
              fromX: { type: "number" },
              fromY: { type: "number" },
              toX: { type: "number" },
              toY: { type: "number" },
            },
            required: ["kind"],
          },
        },
        replace: { type: "boolean", description: "Replace existing annotations instead of appending." },
        clear: { type: "boolean", description: "Clear existing annotations for this session." },
      },
    },
  },
  {
    name: "desktop_explain",
    description: "Enter tutoring mode to watch, annotate and explain without touching input. While tutoring is enabled all mutating desktop input is refused; call with enabled: false to leave tutoring mode.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        enabled: { type: "boolean", description: "True to enter tutoring mode (default), false to leave it." },
        caption: { type: "string", description: "Optional short caption shown on the overlay and viewer." },
        steps: { type: "array", items: { type: "string" }, description: "Optional ordered explanation steps." },
      },
    },
  },
  {
    name: "desktop_stop",
    description: "Stop the current agent action cleanly: release held input, clear the session overlay and ask the viewer to pause the agent.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        reason: { type: "string", description: "Optional short reason shown in the viewer." },
      },
    },
  },
  {
    name: "ridealong_handover",
    description: "Canonical handover tool. Hand control to the human for a 2FA code, CAPTCHA, password or decision; waits until they hand back.",
    inputSchema: {
      type: "object",
      properties: {
        reason: { type: "string", description: "One short line: what you need from them." },
      },
      required: ["reason"],
    },
  },
];

const DESKTOP_TOOL_NAMES = new Set(DESKTOP_TOOLS.map((tool) => tool.name));

export function isDesktopTool(name) {
  return typeof name === "string" && DESKTOP_TOOL_NAMES.has(name);
}

const asArgs = (args) => (args && typeof args === "object" && !Array.isArray(args) ? args : {});

const jsonContent = (value) => {
  const text = typeof value === "string" ? value : JSON.stringify(value === undefined ? {} : value, null, 2);
  return { content: [{ type: "text", text }] };
};

const invalid = (message) => new DesktopError(DESKTOP_ERROR.INVALID_ARGS, message);

const requireString = (value, name, { allowEmpty = false } = {}) => {
  if (typeof value !== "string" || (!allowEmpty && !value.trim())) {
    throw invalid(`${name} must be a non-empty string`);
  }
  return value;
};

const requireWindowId = (value) => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) return value;
  throw invalid("windowId must be a non-empty string or number");
};

const pngDimensions = (data) => {
  try {
    const buffer = Buffer.from(data, "base64");
    if (buffer.length < 24) return null;
    if (buffer[0] !== 0x89 || buffer.toString("ascii", 1, 4) !== "PNG") return null;
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  } catch {
    return null;
  }
};

export function createDesktopToolHandler({
  driver,
  adapter,
  onHandover,
  getLeaseToken,
  isTutoring,
  onTutoringChange,
  onStop,
  onReadSteering,
  sessionLabel,
  sessionId: defaultSessionId,
} = {}) {
  if (!driver || (
    typeof driver.request !== "function"
    && typeof driver.call !== "function"
    && typeof driver.actionsBatch !== "function"
    && typeof driver.waitForChange !== "function"
  )) {
    throw new TypeError("createDesktopToolHandler requires a desktop driver client");
  }

  const callDriver = (method, params = {}, options) => {
    if (typeof driver.request === "function") return driver.request(method, params, options);
    return driver.call(method, params, options);
  };

  const callOverlay = (rpcMethod, clientMethod, params) => {
    if (typeof driver[clientMethod] === "function") return driver[clientMethod](params);
    return callDriver(rpcMethod, params);
  };

  const callDriverMethod = (clientMethod, rpcMethod, params, options) => {
    if (typeof driver[clientMethod] === "function") return driver[clientMethod](params, options);
    return callDriver(rpcMethod, params, options);
  };

  const presenceAgent = () => {
    try {
      if (typeof sessionLabel === "function") return String(sessionLabel() || "Agent").slice(0, 32);
      if (typeof sessionLabel === "string" && sessionLabel.trim()) return sessionLabel.trim().slice(0, 32);
    } catch { /* fall back to the generic agent name */ }
    return "Agent";
  };

  // Fire-and-forget, best-effort presence update. Failures never affect the tool.
  const sendPresence = (sessionId, action, { point } = {}) => {
    if (typeof action !== "string" || !action.trim()) return;
    try {
      const params = {
        ...(sessionId ? { sessionId } : {}),
        agent: presenceAgent(),
        action: action.trim().slice(0, 64),
      };
      if (point && Number.isFinite(Number(point.x)) && Number.isFinite(Number(point.y))) {
        params.x = Math.round(Number(point.x));
        params.y = Math.round(Number(point.y));
        params.ripple = true;
      }
      const pending = typeof driver.overlayPresence === "function"
        ? driver.overlayPresence(params)
        : callDriver("overlay_presence", params);
      if (pending && typeof pending.catch === "function") pending.catch(() => {});
    } catch { /* presence never fails an action */ }
  };

  const presencePoint = (params, result, { end = false } = {}) => {
    const pick = (object, xKey, yKey) => {
      if (!object || typeof object !== "object") return null;
      const x = Number(object[xKey]);
      const y = Number(object[yKey]);
      return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
    };
    if (result && typeof result === "object") {
      const fromResult = end
        ? pick(result, "toX", "toY")
        : pick(result, "x", "y");
      if (fromResult) return fromResult;
    }
    if (end) return pick(params, "toX", "toY");
    if (Object.prototype.hasOwnProperty.call(params || {}, "x")) return pick(params, "x", "y");
    return null;
  };

  const presencePointForActions = (actions) => {
    for (let index = actions.length - 1; index >= 0; index -= 1) {
      const action = actions[index];
      if (action?.type === "click") {
        const point = presencePoint(action, null);
        if (point) return point;
      }
      if (action?.type === "drag") {
        const point = presencePoint(action, null, { end: true });
        if (point) return point;
      }
    }
    return null;
  };

  const localTutoring = new Set();
  const sessionInTutoring = (sessionId) => {
    if (typeof sessionId !== "string" || !sessionId) return false;
    if (localTutoring.has(sessionId)) return true;
    return typeof isTutoring === "function" && Boolean(isTutoring(sessionId));
  };

  const resolveSessionId = (args, { required = true } = {}) => {
    const sessionId = args.sessionId ?? defaultSessionId;
    if (typeof sessionId === "string" && sessionId.trim()) return sessionId;
    if (required) throw invalid("sessionId is required for this desktop tool");
    return undefined;
  };

  const withLease = async (params) => {
    if (typeof getLeaseToken === "function") {
      let token = null;
      try {
        token = await getLeaseToken();
      } catch {
        token = null;
      }
      if (typeof token === "string" && token) params.leaseToken = token;
    }
    return params;
  };

  const parseScreenshotScale = (value) => {
    if (value === undefined) return undefined;
    const scale = Number(value);
    if (!Number.isFinite(scale) || scale <= 0 || scale > 4) {
      throw invalid("scale must be a number above 0 and at most 4");
    }
    return scale;
  };

  const parseSettleMs = (value) => {
    if (value === undefined) return SETTLE_MAX_MS;
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric < 0) {
      throw invalid("settleMs must be a non-negative number");
    }
    return Math.max(SETTLE_MIN_MS, Math.min(SETTLE_MAX_MS, Math.round(numeric)));
  };

  const parseScreenshotParams = (args, { sessionId, allowTargetOptions = true } = {}) => {
    const params = {};
    if (sessionId) params.sessionId = sessionId;
    if (allowTargetOptions && args.windowId !== undefined) {
      params.windowId = requireWindowId(args.windowId);
    }
    if (allowTargetOptions && args.region !== undefined) {
      if (!args.region || typeof args.region !== "object" || Array.isArray(args.region)) {
        throw invalid("region must be an object with x, y, width and height");
      }
      const { x, y } = validateCoords(args.region.x, args.region.y);
      const width = Number(args.region.width);
      const height = Number(args.region.height);
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        throw invalid("region width and height must be positive numbers");
      }
      params.region = { x, y, width: Math.round(width), height: Math.round(height) };
    }
    if (args.scale !== undefined) params.scale = parseScreenshotScale(args.scale);
    return params;
  };

  const screenshotContent = async (params) => {
    const result = await callDriver("screenshot", params);
    const data = result?.data ?? result?.image ?? result?.base64 ?? result?.png;
    if (typeof data !== "string" || !data) {
      throw new DesktopError(DESKTOP_ERROR.DRIVER_UNAVAILABLE, "desktop driver returned no screenshot image data");
    }
    const derived = pngDimensions(data);
    const width = Number.isFinite(Number(result?.width)) && Number(result.width) > 0
      ? Number(result.width)
      : derived?.width;
    const height = Number.isFinite(Number(result?.height)) && Number(result.height) > 0
      ? Number(result.height)
      : derived?.height;
    const dimensions = width && height ? `${width}x${height} pixels` : "unknown pixel dimensions";
    const mimeType = typeof result?.mimeType === "string" && result.mimeType
      ? result.mimeType
      : "image/png";
    return [
      { type: "image", data, mimeType },
      { type: "text", text: `Screenshot ${dimensions}${params.windowId !== undefined ? ` (window ${params.windowId})` : ""}` },
    ];
  };

  const settleScreen = async (sessionId, budgetMs) => {
    const started = Date.now();
    let changed = false;
    let waits = 0;
    const canWait = typeof driver.waitForChange === "function"
      || typeof driver.request === "function"
      || typeof driver.call === "function";
    if (canWait) {
      while (true) {
        const remaining = budgetMs - (Date.now() - started);
        if (remaining <= 0) break;
        const windowMs = Math.min(SETTLE_QUIET_MS, remaining);
        if (windowMs < 1) break;
        let result;
        try {
          result = await callDriverMethod("waitForChange", "wait_for_change", {
            sessionId,
            timeoutMs: Math.max(1, Math.round(windowMs)),
            pollMs: SETTLE_POLL_MS,
            minChangedPixels: 1,
          }, { timeoutMs: Math.max(500, Math.round(windowMs) + 1500) });
        } catch {
          break;
        }
        waits += 1;
        if (result?.changed === true) {
          changed = true;
          continue;
        }
        break;
      }
    }
    const elapsed = Date.now() - started;
    const minimum = Math.min(SETTLE_MIN_MS, budgetMs);
    if (elapsed < minimum) await sleep(minimum - elapsed);
    return { waitedMs: Math.max(minimum, Date.now() - started), changed, waits };
  };

  const normalizeWindowId = (value) => {
    if (typeof value === "number" && Number.isFinite(value)) return String(Math.trunc(value));
    if (typeof value !== "string") return null;
    const trimmed = value.trim().toLowerCase();
    if (!trimmed) return null;
    try {
      if (/^0x[0-9a-f]+$/.test(trimmed)) return String(parseInt(trimmed, 16));
      if (/^\d+$/.test(trimmed)) return String(parseInt(trimmed, 10));
    } catch {
      return trimmed;
    }
    return trimmed;
  };

  const assertWindowAccess = async (sessionId, windowId) => {
    if (typeof adapter?.classifyWindowOwner !== "function") return;
    const result = await callDriver("windows", { sessionId });
    const list = Array.isArray(result?.windows)
      ? result.windows
      : (Array.isArray(result) ? result : []);
    const wanted = normalizeWindowId(windowId);
    const target = list.find((win) => win && typeof win === "object"
      && normalizeWindowId(win.id ?? win.windowId) === wanted);
    if (!target || target.pid === undefined || target.pid === null) return;
    const owner = adapter.classifyWindowOwner({ sessionId, pid: target.pid });
    if (owner === "other_session") {
      throw new DesktopError(
        DESKTOP_ERROR.WINDOW_NOT_OWNED,
        `window ${windowId} belongs to another agent session`,
        { windowId },
      );
    }
  };

  const parsePointOrRef = (args, { requireButton = false } = {}) => {
    const params = {};
    if (args.x !== undefined || args.y !== undefined) {
      const coords = validateCoords(args.x, args.y);
      params.x = coords.x;
      params.y = coords.y;
    } else if (typeof args.ref === "string" && args.ref) {
      params.ref = args.ref;
    } else {
      throw invalid("Provide desktop coordinates x and y, or a snapshot ref");
    }
    if (args.button !== undefined) {
      if (!["left", "middle", "right"].includes(args.button)) {
        throw invalid("button must be left, middle or right");
      }
      params.button = args.button;
    }
    if (requireButton && !params.button) params.button = "left";
    if (args.clickCount !== undefined) {
      const count = Number(args.clickCount);
      if (!Number.isInteger(count) || count < 1 || count > 3) {
        throw invalid("clickCount must be 1, 2 or 3");
      }
      params.clickCount = count;
    }
    if (args.modifiers !== undefined) {
      if (!Array.isArray(args.modifiers) || args.modifiers.some((modifier) => typeof modifier !== "string")) {
        throw invalid("modifiers must be an array of key names");
      }
      params.modifiers = args.modifiers.map((modifier) => normalizeKeyName(modifier));
    }
    return params;
  };

  const parseDuration = (value, name, max) => {
    if (value === undefined) return undefined;
    const durationMs = Number(value);
    if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > max) {
      throw invalid(`${name} must be between 0 and ${max}`);
    }
    return Math.round(durationMs);
  };

  const normalizeBatchAction = (raw, index) => {
    const label = `actions[${index}]`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw invalid(`${label} must be an object`);
    }
    const type = raw.type;
    if (!["click", "move", "drag", "scroll", "type", "key", "wait"].includes(type)) {
      throw invalid(`${label}.type must be click, move, drag, scroll, type, key or wait`);
    }
    if (type === "click") {
      const parsed = parsePointOrRef(raw);
      return {
        type: "click",
        ...parsed,
        button: parsed.button ?? "left",
        clickCount: parsed.clickCount ?? 1,
      };
    }
    if (type === "move") {
      const { x, y } = validateCoords(raw.x, raw.y);
      const durationMs = parseDuration(raw.durationMs, `${label}.durationMs`, 10000);
      return { type: "move", x, y, ...(durationMs !== undefined ? { durationMs } : {}) };
    }
    if (type === "drag") {
      const from = raw.from ?? (raw.fromX !== undefined || raw.fromY !== undefined
        ? { x: raw.fromX, y: raw.fromY }
        : null);
      const to = raw.to ?? (raw.toX !== undefined || raw.toY !== undefined
        ? { x: raw.toX, y: raw.toY }
        : null);
      if (!from || !to) throw invalid(`${label} drag requires from and to coordinates`);
      const start = validateCoords(from);
      const end = validateCoords(to);
      const out = {
        type: "drag",
        fromX: start.x,
        fromY: start.y,
        toX: end.x,
        toY: end.y,
      };
      if (raw.button !== undefined) {
        if (!["left", "middle", "right"].includes(raw.button)) {
          throw invalid(`${label}.button must be left, middle or right`);
        }
        out.button = raw.button;
      }
      const durationMs = parseDuration(raw.durationMs, `${label}.durationMs`, 30000);
      if (durationMs !== undefined) out.durationMs = durationMs;
      return out;
    }
    if (type === "scroll") {
      const out = { type: "scroll" };
      if (raw.x !== undefined || raw.y !== undefined) {
        const coords = validateCoords(raw.x, raw.y);
        out.x = coords.x;
        out.y = coords.y;
      }
      const deltaX = raw.deltaX ?? raw.dx ?? 0;
      const deltaY = raw.deltaY ?? raw.dy ?? 0;
      const nx = Number(deltaX);
      const ny = Number(deltaY);
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
        throw invalid(`${label}.deltaX and deltaY must be finite numbers`);
      }
      out.deltaX = Math.round(nx);
      out.deltaY = Math.round(ny);
      return out;
    }
    if (type === "type") {
      if (typeof raw.text !== "string") throw invalid(`${label}.text must be a string`);
      if (raw.method !== undefined && !["auto", "keyboard", "clipboard"].includes(raw.method)) {
        throw invalid(`${label}.method must be auto, keyboard or clipboard`);
      }
      return {
        type: "type",
        text: raw.text,
        ...(raw.method !== undefined ? { method: raw.method } : {}),
      };
    }
    if (type === "key") {
      const key = normalizeKeyName(raw.key);
      const durationMs = parseDuration(raw.durationMs, `${label}.durationMs`, 10000);
      return { type: "key", key, ...(durationMs !== undefined ? { durationMs } : {}) };
    }
    // wait: bounded to 0..5000 ms.
    const rawMs = raw.ms ?? raw.durationMs ?? 0;
    const numeric = Number(rawMs);
    if (!Number.isFinite(numeric)) throw invalid(`${label}.ms must be a finite number`);
    const ms = Math.max(0, Math.min(5000, Math.trunc(numeric)));
    return { type: "wait", ms };
  };

  const readClipboardText = async (sessionId) => {
    try {
      const current = await callDriver("clipboard_get", { sessionId });
      if (typeof current === "string") return current;
      if (current && typeof current.text === "string") return current.text;
    } catch {
      /* clipboard snapshot is best effort */
    }
    return null;
  };

  const recordClipboard = (sessionId, previousText, writtenText) => {
    if (adapter && typeof adapter.recordClipboardWrite === "function") {
      return adapter.recordClipboardWrite(sessionId, { previousText, writtenText });
    }
    return null;
  };

  const handover = async (args) => {
    const reason = requireString(args.reason, "reason", { allowEmpty: true });
    if (typeof onHandover !== "function") {
      throw new DesktopError(DESKTOP_ERROR.UNSUPPORTED, "Human handover is not available");
    }
    const result = await onHandover({ reason });
    if (result === undefined || result === null) return jsonContent({ handedOver: true, reason });
    return jsonContent(result);
  };

  const handlers = {
    async desktop_capabilities(args) {
      const sessionId = resolveSessionId(args, { required: false });
      const params = sessionId ? { sessionId } : {};
      return jsonContent(await callDriver("capabilities", params));
    },

    async desktop_snapshot(args) {
      const sessionId = resolveSessionId(args, { required: false });
      const params = {};
      if (sessionId) params.sessionId = sessionId;
      if (args.windowId !== undefined) params.windowId = requireWindowId(args.windowId);
      if (args.maxDepth !== undefined) {
        const depth = Number(args.maxDepth);
        if (!Number.isInteger(depth) || depth < 1 || depth > 64) throw invalid("maxDepth must be an integer from 1 to 64");
        params.maxDepth = depth;
      }
      if (args.includeHidden !== undefined) params.includeHidden = Boolean(args.includeHidden);
      const snapshot = await callDriver("snapshot", params);
      return jsonContent(trimSnapshot(snapshot, { includeHidden: Boolean(args.includeHidden) }));
    },

    async desktop_screenshot(args) {
      const sessionId = resolveSessionId(args, { required: false });
      const params = parseScreenshotParams(args, { sessionId, allowTargetOptions: true });
      return { content: await screenshotContent(params) };
    },

    async desktop_click(args) {
      const sessionId = resolveSessionId(args);
      const params = await withLease({ sessionId, ...parsePointOrRef(args) });
      if (params.button === undefined) params.button = "left";
      if (params.clickCount === undefined) params.clickCount = 1;
      const result = await callDriver("click", params);
      sendPresence(sessionId, DESKTOP_PRESENCE_LABELS.desktop_click(args), {
        point: presencePoint(params, result),
      });
      return jsonContent(result);
    },

    async desktop_double_click(args) {
      const sessionId = resolveSessionId(args);
      const parsed = parsePointOrRef(args);
      const params = await withLease({
        sessionId,
        ...parsed,
        button: parsed.button || "left",
        clickCount: 2,
      });
      const result = await callDriver("click", params);
      sendPresence(sessionId, DESKTOP_PRESENCE_LABELS.desktop_double_click(args), {
        point: presencePoint(params, result),
      });
      return jsonContent(result);
    },

    async desktop_right_click(args) {
      const sessionId = resolveSessionId(args);
      const parsed = parsePointOrRef(args);
      const params = await withLease({
        sessionId,
        ...parsed,
        button: "right",
        clickCount: 1,
      });
      const result = await callDriver("click", params);
      sendPresence(sessionId, DESKTOP_PRESENCE_LABELS.desktop_right_click(args), {
        point: presencePoint(params, result),
      });
      return jsonContent(result);
    },

    async desktop_move(args) {
      const sessionId = resolveSessionId(args);
      const { x, y } = validateCoords(args.x, args.y);
      const params = await withLease({ sessionId, x, y });
      if (args.durationMs !== undefined) {
        const durationMs = Number(args.durationMs);
        if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > 10000) {
          throw invalid("durationMs must be between 0 and 10000");
        }
        params.durationMs = Math.round(durationMs);
      }
      return jsonContent(await callDriver("move", params));
    },

    async desktop_drag(args) {
      const sessionId = resolveSessionId(args);
      const from = args.from ?? (args.fromX !== undefined || args.fromY !== undefined
        ? { x: args.fromX, y: args.fromY }
        : null);
      const to = args.to ?? (args.toX !== undefined || args.toY !== undefined
        ? { x: args.toX, y: args.toY }
        : null);
      if (!from || !to) throw invalid("desktop_drag requires from and to coordinates");
      const start = validateCoords(from);
      const end = validateCoords(to);
      const params = await withLease({
        sessionId,
        fromX: start.x,
        fromY: start.y,
        toX: end.x,
        toY: end.y,
      });
      if (args.button !== undefined) {
        if (!["left", "middle", "right"].includes(args.button)) throw invalid("button must be left, middle or right");
        params.button = args.button;
      }
      if (args.durationMs !== undefined) {
        const durationMs = Number(args.durationMs);
        if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > 30000) {
          throw invalid("durationMs must be between 0 and 30000");
        }
        params.durationMs = Math.round(durationMs);
      }
      const result = await callDriver("drag", params);
      sendPresence(sessionId, DESKTOP_PRESENCE_LABELS.desktop_drag(args), {
        point: presencePoint(params, result, { end: true }),
      });
      return jsonContent(result);
    },

    async desktop_scroll(args) {
      const sessionId = resolveSessionId(args);
      const params = { sessionId };
      if (args.x !== undefined || args.y !== undefined) {
        const coords = validateCoords(args.x, args.y);
        params.x = coords.x;
        params.y = coords.y;
      }
      const deltaX = args.deltaX ?? args.dx ?? 0;
      const deltaY = args.deltaY ?? args.dy ?? 0;
      const nx = Number(deltaX);
      const ny = Number(deltaY);
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) throw invalid("deltaX and deltaY must be finite numbers");
      params.deltaX = Math.round(nx);
      params.deltaY = Math.round(ny);
      await withLease(params);
      const result = await callDriver("scroll", params);
      sendPresence(sessionId, DESKTOP_PRESENCE_LABELS.desktop_scroll(args));
      return jsonContent(result);
    },

    async desktop_type(args) {
      const sessionId = resolveSessionId(args);
      const text = requireString(args.text, "text", { allowEmpty: true });
      const method = args.method;
      if (method !== undefined && !["auto", "keyboard", "clipboard"].includes(method)) {
        throw invalid("method must be auto, keyboard or clipboard");
      }
      const usesClipboard = method === "clipboard";
      const previousText = usesClipboard ? await readClipboardText(sessionId) : null;
      const params = await withLease({
        sessionId,
        text,
        ...(method !== undefined ? { method } : {}),
      });
      const result = await callDriver("type_text", params);
      const resultClipboard = result && typeof result === "object" ? result.clipboard : null;
      if (usesClipboard) {
        recordClipboard(sessionId, previousText, text);
      } else if (result && (result.usedClipboard === true || result.clipboardWritten === true ||
        result.method === "clipboard" || (resultClipboard && typeof resultClipboard === "object"))) {
        const prev = result.previousClipboard ?? resultClipboard?.previousText ?? result.previousText ?? null;
        const written = resultClipboard?.writtenText ?? result.writtenText ?? text;
        recordClipboard(sessionId, prev, written);
      }
      sendPresence(sessionId, DESKTOP_PRESENCE_LABELS.desktop_type(args));
      return jsonContent(result);
    },

    async desktop_key(args) {
      const sessionId = resolveSessionId(args);
      const key = normalizeKeyName(args.key);
      const params = await withLease({ sessionId, key });
      if (args.durationMs !== undefined) {
        const durationMs = Number(args.durationMs);
        if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > 10000) {
          throw invalid("durationMs must be between 0 and 10000");
        }
        params.durationMs = Math.round(durationMs);
      }
      const result = await callDriver("key", params);
      sendPresence(sessionId, DESKTOP_PRESENCE_LABELS.desktop_key(args));
      return jsonContent(result);
    },

    async desktop_windows(args) {
      const sessionId = resolveSessionId(args, { required: false });
      const params = sessionId ? { sessionId } : {};
      const result = await callDriver("windows", params);
      const list = Array.isArray(result?.windows)
        ? result.windows
        : (Array.isArray(result) ? result : null);
      if (!list) return jsonContent(result);
      const windows = list.map((win) => {
        if (!win || typeof win !== "object") return win;
        let owner = "none";
        if (sessionId && typeof adapter?.classifyWindowOwner === "function") {
          try {
            owner = adapter.classifyWindowOwner({ sessionId, pid: win.pid });
          } catch {
            owner = "none";
          }
        }
        return { ...win, owner };
      });
      if (Array.isArray(result)) return jsonContent(windows);
      return jsonContent({ ...result, windows });
    },

    async desktop_focus(args) {
      const sessionId = resolveSessionId(args);
      const windowId = requireWindowId(args.windowId);
      await assertWindowAccess(sessionId, windowId);
      const params = await withLease({
        sessionId,
        windowId,
      });
      const result = await callDriver("focus_window", params);
      sendPresence(sessionId, DESKTOP_PRESENCE_LABELS.desktop_focus(args));
      return jsonContent(result);
    },

    async desktop_close_window(args) {
      const sessionId = resolveSessionId(args);
      const windowId = requireWindowId(args.windowId);
      await assertWindowAccess(sessionId, windowId);
      const params = await withLease({
        sessionId,
        windowId,
      });
      const result = await callDriver("close_window", params);
      sendPresence(sessionId, DESKTOP_PRESENCE_LABELS.desktop_close_window(args));
      return jsonContent(result);
    },

    async desktop_launch(args) {
      if (!adapter || typeof adapter.launchApp !== "function") {
        throw new DesktopError(DESKTOP_ERROR.UNSUPPORTED, "desktop_launch is not available in this environment");
      }
      const sessionId = resolveSessionId(args);
      const app = requireString(args.app, "app");
      const launchArgs = args.args === undefined ? [] : args.args;
      if (!Array.isArray(launchArgs) || launchArgs.some((item) => typeof item !== "string")) {
        throw invalid("args must be an array of strings");
      }
      const launched = await adapter.launchApp({
        sessionId,
        app,
        args: launchArgs,
        ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
        ...(args.env !== undefined ? { env: args.env } : {}),
      });
      sendPresence(sessionId, DESKTOP_PRESENCE_LABELS.desktop_launch(args));
      return jsonContent(launched);
    },

    async desktop_clipboard(args) {
      const sessionId = resolveSessionId(args);
      const action = args.action;
      if (action === "get") {
        return jsonContent(await callDriver("clipboard_get", { sessionId }));
      }
      if (action !== "set") throw invalid("action must be get or set");
      if (typeof args.text !== "string") throw invalid("text must be a string when action is set");
      const previousText = await readClipboardText(sessionId);
      const params = await withLease({ sessionId, text: args.text });
      const result = await callDriver("clipboard_set", params);
      recordClipboard(sessionId, previousText, args.text);
      return jsonContent(result);
    },

    async desktop_wait(args) {
      let rawMs = args.ms;
      if (rawMs === undefined && args.seconds !== undefined) {
        rawMs = Number(args.seconds) * 1000;
      }
      const numeric = Number(rawMs);
      const waitedMs = Number.isFinite(numeric)
        ? Math.max(0, Math.min(30000, Math.trunc(numeric)))
        : 0;
      if (waitedMs > 0) await sleep(waitedMs);
      return jsonContent({ waitedMs });
    },

    async desktop_handover(args) {
      return handover(args);
    },

    async desktop_actions(args) {
      const sessionId = resolveSessionId(args);
      const rawActions = args.actions;
      if (!Array.isArray(rawActions)) throw invalid("actions must be an array");
      if (rawActions.length < 1 || rawActions.length > 64) {
        throw invalid("actions must contain between 1 and 64 actions");
      }
      const actions = rawActions.map((raw, index) => normalizeBatchAction(raw, index));
      const params = await withLease({ sessionId, actions });
      const waitMs = actions.reduce((sum, action) => sum + (action.type === "wait" ? action.ms : 0), 0);
      const timeoutMs = Math.min(360000, 30000 + waitMs * 2 + actions.length * 500);
      const result = await callDriverMethod("actionsBatch", "actions_batch", params, { timeoutMs });
      sendPresence(sessionId, DESKTOP_PRESENCE_LABELS.desktop_actions(args), {
        point: presencePointForActions(actions),
      });
      return jsonContent(result);
    },

    async desktop_wait_for_change(args) {
      const sessionId = resolveSessionId(args, { required: false });
      let timeoutMs = 3000;
      if (args.timeoutMs !== undefined) {
        const value = Number(args.timeoutMs);
        if (!Number.isFinite(value) || value < 0 || value > 30000) {
          throw invalid("timeoutMs must be between 0 and 30000");
        }
        timeoutMs = Math.round(value);
      }
      let pollMs = 100;
      if (args.pollMs !== undefined) {
        const value = Number(args.pollMs);
        if (!Number.isFinite(value) || value < 25 || value > 2000) {
          throw invalid("pollMs must be between 25 and 2000");
        }
        pollMs = Math.round(value);
      }
      const params = {};
      if (sessionId) params.sessionId = sessionId;
      if (args.sinceSeq !== undefined) {
        const seq = Number(args.sinceSeq);
        if (!Number.isInteger(seq) || seq < 0) {
          throw invalid("sinceSeq must be a non-negative integer");
        }
        params.sinceSeq = seq;
      }
      params.timeoutMs = timeoutMs;
      params.pollMs = pollMs;
      if (args.minChangedPixels !== undefined) {
        const pixels = Number(args.minChangedPixels);
        if (!Number.isFinite(pixels) || pixels < 0) {
          throw invalid("minChangedPixels must be a non-negative number");
        }
        params.minChangedPixels = Math.round(pixels);
      }
      return jsonContent(await callDriverMethod("waitForChange", "wait_for_change", params, {
        timeoutMs: timeoutMs + 5000,
      }));
    },

    async ridealong_steer(args) {
      const sessionId = resolveSessionId(args, { required: false });
      let raw = null;
      if (typeof onReadSteering === "function") {
        raw = await onReadSteering(sessionId ? { sessionId } : {});
      }
      let messages = [];
      if (Array.isArray(raw)) messages = raw;
      else if (Array.isArray(raw?.messages)) messages = raw.messages;
      else if (raw && typeof raw.text === "string") messages = [raw];
      let count = messages.length;
      if (raw && !Array.isArray(raw) && Number.isFinite(Number(raw.count))) {
        count = Math.max(0, Math.trunc(Number(raw.count)));
      }
      return jsonContent({
        ...(sessionId ? { sessionId } : {}),
        messages,
        count,
      });
    },

    async ridealong_handover(args) {
      return handover(args);
    },

    async desktop_annotate(args) {
      const sessionId = resolveSessionId(args);
      const rawAnnotations = args.annotations;
      if (rawAnnotations !== undefined && !Array.isArray(rawAnnotations)) {
        throw invalid("annotations must be an array");
      }
      let annotations = [];
      if (rawAnnotations !== undefined) {
        try {
          annotations = rawAnnotations.map((raw, index) => normalizeAnnotation(raw, index));
        } catch (err) {
          throw invalid(err?.message || "invalid annotation");
        }
      }
      const clear = args.clear === true;
      const replace = args.replace === true;
      if (!clear && annotations.length === 0) {
        throw invalid("annotations must contain at least one annotation unless clear is true");
      }
      const out = { sessionId, annotations, replace, clear };
      if (clear) {
        out.cleared = await callOverlay("overlay_clear", "overlayClear", { sessionId });
      }
      if (annotations.length > 0) {
        out.result = await callOverlay("overlay_annotate", "overlayAnnotate", {
          sessionId,
          annotations,
          replace,
        });
      }
      return jsonContent(out);
    },

    async desktop_explain(args) {
      const sessionId = resolveSessionId(args);
      let enabled = true;
      if (args.enabled !== undefined) {
        if (typeof args.enabled !== "boolean") throw invalid("enabled must be a boolean");
        enabled = args.enabled;
      }
      let caption;
      if (args.caption !== undefined) {
        if (typeof args.caption !== "string") throw invalid("caption must be a string");
        caption = args.caption.trim().slice(0, 240);
      }
      let steps;
      if (args.steps !== undefined) {
        if (!Array.isArray(args.steps) || args.steps.some((step) => typeof step !== "string")) {
          throw invalid("steps must be an array of strings");
        }
        steps = args.steps
          .map((step) => step.trim())
          .filter(Boolean)
          .slice(0, 12);
      }
      if (!enabled) {
        localTutoring.delete(sessionId);
        try {
          await callOverlay("overlay_status", "overlayStatus", {
            sessionId,
            tutoring: false,
            state: "idle",
            text: "",
            caption: "",
          });
        } catch { /* tutoring still exits when the overlay is unavailable */ }
        if (typeof onTutoringChange === "function") {
          await onTutoringChange({ sessionId, tutoring: false, caption: "" });
        }
        return jsonContent({ sessionId, tutoring: false });
      }
      localTutoring.add(sessionId);
      let displayed = false;
      if (caption !== undefined || steps?.length) {
        try {
          await callOverlay("overlay_status", "overlayStatus", {
            sessionId,
            tutoring: true,
            state: "tutoring",
            text: caption || "Tutoring mode",
            ...(caption !== undefined ? { caption } : {}),
            ...(steps ? { steps } : {}),
          });
          displayed = true;
        } catch { /* overlay status is optional */ }
      }
      if (steps?.length) {
        try {
          const annotation = normalizeAnnotation({
            kind: "steps",
            steps,
            ...(caption ? { label: caption } : {}),
          }, 0);
          await callOverlay("overlay_annotate", "overlayAnnotate", {
            sessionId,
            annotations: [annotation],
            replace: false,
          });
          displayed = true;
        } catch { /* optional steps overlay is best effort */ }
      }
      if (typeof onTutoringChange === "function") {
        await onTutoringChange({
          sessionId,
          tutoring: true,
          ...(caption !== undefined ? { caption } : {}),
        });
      }
      return jsonContent({
        sessionId,
        tutoring: true,
        ...(caption !== undefined ? { caption } : {}),
        ...(steps ? { steps } : {}),
        displayed,
      });
    },

    async desktop_stop(args) {
      const sessionId = resolveSessionId(args, { required: false });
      let reason = "";
      if (args.reason !== undefined) {
        if (typeof args.reason !== "string") throw invalid("reason must be a string");
        reason = args.reason.trim().slice(0, 140);
      }
      let releasedInput = false;
      let clearedOverlay = false;
      if (sessionId) {
        try {
          if (typeof driver.releaseInput === "function") {
            await driver.releaseInput({ sessionId, reason });
          } else {
            await callDriver("release_input", { sessionId, reason });
          }
          releasedInput = true;
        } catch { /* stopping continues even if the input release fails */ }
        try {
          if (typeof driver.overlayClear === "function") {
            await driver.overlayClear({ sessionId, reason });
          } else {
            await callDriver("overlay_clear", { sessionId, reason });
          }
          clearedOverlay = true;
        } catch { /* stopping continues even if overlay cleanup fails */ }
      }
      if (typeof onStop === "function") {
        await onStop({ sessionId: sessionId ?? null, reason });
      }
      return jsonContent({
        stopped: true,
        sessionId: sessionId ?? null,
        reason,
        releasedInput,
        clearedOverlay,
      });
    },
  };

  const handle = async (name, rawArgs) => {
    if (!isDesktopTool(name)) {
      throw invalid(`Unknown desktop tool: ${String(name)}`);
    }
    const fn = handlers[name];
    if (!fn) throw invalid(`Unknown desktop tool: ${String(name)}`);
    const args = asArgs(rawArgs);
    const readOnlyClipboard = name === "desktop_clipboard" && args.action === "get";
    const isMutatingTool = MUTATING_DESKTOP_TOOLS.has(name) || name === "desktop_actions";
    if (isMutatingTool && !readOnlyClipboard) {
      const sid = args.sessionId ?? defaultSessionId;
      if (sessionInTutoring(sid)) {
        throw new DesktopError(
          DESKTOP_ERROR.CONTROL_LOCKED,
          "Session is in tutoring mode; mutating input is blocked. Use desktop_annotate, desktop_screenshot, desktop_snapshot, or desktop_explain({ enabled: false }).",
        );
      }
    }
    const wantsScreenshot = SCREENSHOT_MUTATING_TOOLS.has(name) && args.screenshot === true;
    if (SCREENSHOT_MUTATING_TOOLS.has(name)) {
      if (args.screenshot !== undefined && typeof args.screenshot !== "boolean") {
        throw invalid("screenshot must be a boolean");
      }
      if (args.screenshot === true) {
        parseSettleMs(args.settleMs);
        if (args.scale !== undefined) parseScreenshotScale(args.scale);
      }
    }
    const result = await fn(args);
    if (!wantsScreenshot) return result;
    const sessionId = resolveSessionId(args, { required: false });
    const budgetMs = parseSettleMs(args.settleMs);
    const settle = await settleScreen(sessionId, budgetMs);
    const shotParams = parseScreenshotParams(
      { scale: args.scale },
      { sessionId, allowTargetOptions: false },
    );
    try {
      const content = Array.isArray(result?.content) ? [...result.content] : [];
      content.push(...await screenshotContent(shotParams));
      return { ...result, content };
    } catch (err) {
      const content = Array.isArray(result?.content) ? [...result.content] : [];
      content.push({
        type: "text",
        text: `Screenshot after action failed after ${settle.waitedMs} ms: ${err?.message || String(err)}`,
      });
      return { ...result, content };
    }
  };

  handle.tools = DESKTOP_TOOLS;
  handle.has = isDesktopTool;
  return handle;
}
