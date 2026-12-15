// MCP tool definitions and handlers for the desktop_* tool surface.
import {
  DESKTOP_ERROR,
  DesktopError,
  normalizeKeyName,
  validateCoords,
} from "../shared/desktop-protocol.mjs";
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
    description: "Read the current desktop accessibility tree and window list. Elements carry a short-lived ref usable by desktop_click; stale refs fail with stale_ref, so re-snapshot when that happens.",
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
    description: "Click at desktop pixel coordinates or on an accessibility element ref from desktop_snapshot.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        ...coordProps,
        ref: { type: "string", description: "Element ref from the latest desktop_snapshot." },
        button: { type: "string", enum: ["left", "middle", "right"], description: "Mouse button (default left)." },
        clickCount: { type: "integer", minimum: 1, maximum: 3, description: "Number of clicks (default 1)." },
        modifiers: { type: "array", items: { type: "string" }, description: "Held modifiers such as ctrl or shift." },
      },
      anyOf: [
        { required: ["x", "y"] },
        { required: ["ref"] },
      ],
    },
  },
  {
    name: "desktop_double_click",
    description: "Double-click at desktop pixel coordinates or on an accessibility element ref.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        ...coordProps,
        ref: { type: "string", description: "Element ref from the latest desktop_snapshot." },
        button: { type: "string", enum: ["left", "middle", "right"], description: "Mouse button (default left)." },
        modifiers: { type: "array", items: { type: "string" } },
      },
      anyOf: [
        { required: ["x", "y"] },
        { required: ["ref"] },
      ],
    },
  },
  {
    name: "desktop_right_click",
    description: "Right-click at desktop pixel coordinates or on an accessibility element ref.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        ...coordProps,
        ref: { type: "string", description: "Element ref from the latest desktop_snapshot." },
        modifiers: { type: "array", items: { type: "string" } },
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
    description: "Drag from one desktop point to another with a held mouse button.",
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
      },
    },
  },
  {
    name: "desktop_scroll",
    description: "Scroll at the current pointer position or at desktop pixel coordinates. Positive deltaY scrolls down, positive deltaX scrolls right.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        ...coordProps,
        deltaX: { type: "number", description: "Horizontal scroll pixels." },
        deltaY: { type: "number", description: "Vertical scroll pixels." },
      },
    },
  },
  {
    name: "desktop_type",
    description: "Type text into the focused window. Uses keyboard input, or clipboard paste when requested or when the keyboard layout cannot emit the text.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        text: { type: "string", description: "Text to type." },
        method: { type: "string", enum: ["auto", "keyboard", "clipboard"], description: "Input method (default auto)." },
      },
      required: ["text"],
    },
  },
  {
    name: "desktop_key",
    description: "Press a named key or key combination, for example \"Enter\", \"Escape\", \"F5\" or \"Ctrl+Shift+T\". Key names are validated against a fixed table.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        key: { type: "string", description: "Key name or combination joined with '+'." },
        durationMs: { type: "integer", minimum: 0, maximum: 10000, description: "Optional hold duration." },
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
    description: "Focus a desktop window by id.",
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
    description: "Launch an allowed native application as an argv array (never a shell string) inside this session's process group, scratch home and desktop environment. Returns pid and pgid.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: sessionProp,
        app: { type: "string", description: "Allowed application id, executable name or path." },
        args: { type: "array", items: { type: "string" }, description: "Argument array; no shell expansion is performed." },
        cwd: { type: "string", description: "Optional working directory." },
        env: { type: "object", additionalProperties: { type: "string" }, description: "Optional extra environment variables." },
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
  sessionId: defaultSessionId,
} = {}) {
  if (!driver || typeof driver.request !== "function" && typeof driver.call !== "function") {
    throw new TypeError("createDesktopToolHandler requires a desktop driver client");
  }

  const callDriver = (method, params = {}, options) => {
    if (typeof driver.request === "function") return driver.request(method, params, options);
    return driver.call(method, params, options);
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
      return jsonContent(await callDriver("snapshot", params));
    },

    async desktop_screenshot(args) {
      const sessionId = resolveSessionId(args, { required: false });
      const params = {};
      if (sessionId) params.sessionId = sessionId;
      if (args.windowId !== undefined) params.windowId = requireWindowId(args.windowId);
      if (args.region !== undefined) {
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
      if (args.scale !== undefined) {
        const scale = Number(args.scale);
        if (!Number.isFinite(scale) || scale <= 0 || scale > 4) throw invalid("scale must be a number above 0 and at most 4");
        params.scale = scale;
      }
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
      return {
        content: [
          { type: "image", data, mimeType },
          { type: "text", text: `Screenshot ${dimensions}${params.windowId !== undefined ? ` (window ${params.windowId})` : ""}` },
        ],
      };
    },

    async desktop_click(args) {
      const sessionId = resolveSessionId(args);
      const params = await withLease({ sessionId, ...parsePointOrRef(args) });
      if (params.button === undefined) params.button = "left";
      if (params.clickCount === undefined) params.clickCount = 1;
      return jsonContent(await callDriver("click", params));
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
      return jsonContent(await callDriver("click", params));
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
      return jsonContent(await callDriver("click", params));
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
      return jsonContent(await callDriver("drag", params));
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
      return jsonContent(await callDriver("scroll", params));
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
      return jsonContent(await callDriver("key", params));
    },

    async desktop_windows(args) {
      const sessionId = resolveSessionId(args, { required: false });
      const params = sessionId ? { sessionId } : {};
      return jsonContent(await callDriver("windows", params));
    },

    async desktop_focus(args) {
      const sessionId = resolveSessionId(args);
      const params = await withLease({
        sessionId,
        windowId: requireWindowId(args.windowId),
      });
      return jsonContent(await callDriver("focus_window", params));
    },

    async desktop_close_window(args) {
      const sessionId = resolveSessionId(args);
      const params = await withLease({
        sessionId,
        windowId: requireWindowId(args.windowId),
      });
      return jsonContent(await callDriver("close_window", params));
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
      const reason = requireString(args.reason, "reason", { allowEmpty: true });
      if (typeof onHandover !== "function") {
        throw new DesktopError(DESKTOP_ERROR.UNSUPPORTED, "Human handover is not available");
      }
      const result = await onHandover({ reason });
      if (result === undefined || result === null) return jsonContent({ handedOver: true, reason });
      return jsonContent(result);
    },
  };

  const handle = async (name, rawArgs) => {
    if (!isDesktopTool(name)) {
      throw invalid(`Unknown desktop tool: ${String(name)}`);
    }
    const fn = handlers[name];
    if (!fn) throw invalid(`Unknown desktop tool: ${String(name)}`);
    const args = asArgs(rawArgs);
    return fn(args);
  };

  handle.tools = DESKTOP_TOOLS;
  handle.has = isDesktopTool;
  return handle;
}
