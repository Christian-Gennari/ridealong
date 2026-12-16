// Shared desktop JSON-RPC protocol contract between the Node control plane
// (MCP bridge, viewer, host daemon) and the Rust `ridealong-desktop` driver.
//
// Coordinates are always virtual desktop pixels with one origin at the top-left
// of the primary screen. The driver normalises scale and monitor offsets.

export const DEFAULT_DESKTOP_SOCK =
  process.env.RIDEALONG_DESKTOP_SOCK || "/tmp/ridealong/desktop.sock";

export const PRESENCE_MODES = Object.freeze(["minimal", "full", "off"]);

export function defaultPresenceMode(hostMode = false) {
  return hostMode ? "minimal" : "full";
}

// RIDEALONG_PRESENCE = minimal | full | off. Unknown values fall back to the
// mode default: minimal for host takeover, full for the container desktop.
export function normalizePresenceMode(value, { hostMode = false } = {}) {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (PRESENCE_MODES.includes(raw)) return raw;
  return defaultPresenceMode(hostMode);
}

export const DESKTOP_ERROR = Object.freeze({
  CONTROL_LOCKED: "control_locked",
  STALE_REF: "stale_ref",
  UNSUPPORTED: "unsupported_capability",
  DRIVER_UNAVAILABLE: "driver_unavailable",
  INVALID_ARGS: "invalid_args",
  LAUNCH_DENIED: "launch_denied",
  WINDOW_NOT_OWNED: "window_not_owned",
});

// Tools that inject input or change desktop state. Each one carries the current
// lease token and is gated by server-side control checks.
export const MUTATING_DESKTOP_TOOLS = new Set([
  "desktop_click",
  "desktop_double_click",
  "desktop_right_click",
  "desktop_move",
  "desktop_drag",
  "desktop_scroll",
  "desktop_type",
  "desktop_key",
  "desktop_focus",
  "desktop_close_window",
  "desktop_launch",
  "desktop_clipboard",
]);

export const DESKTOP_METHODS = Object.freeze([
  "capabilities",
  "screenshot",
  "windows",
  "focus_window",
  "close_window",
  "snapshot",
  "click",
  "move",
  "drag",
  "scroll",
  "type_text",
  "key",
  "clipboard_get",
  "clipboard_set",
  "clipboard_restore",
  "release_input",
  "lease_set",
  "lease_revoke",
  "session_cleanup",
  "panic",
  "human_status",
  "clear_human_active",
  "events_poll",
  "overlay_annotate",
  "overlay_clear",
  "overlay_cursor",
  "overlay_status",
  "overlay_bar",
  "overlay_presence",
  "frame_delta",
  "wait_for_change",
  "actions_batch",
  "audio_status",
]);

const KNOWN_ERROR_CODES = new Set(Object.values(DESKTOP_ERROR));

export class DesktopError extends Error {
  constructor(code, message, details) {
    // Also accept DesktopError(message, { code, message, details }).
    if (message && typeof message === "object" && !Array.isArray(message)) {
      const options = message;
      message = options.message ?? code;
      details = options.details ?? {};
      code = options.code ?? DESKTOP_ERROR.DRIVER_UNAVAILABLE;
    }
    super(typeof message === "string" && message ? message : String(code));
    this.name = "DesktopError";
    this.code = typeof code === "string" && code ? code : DESKTOP_ERROR.DRIVER_UNAVAILABLE;
    if (details === undefined || details === null) this.details = {};
    else if (typeof details === "object" && !Array.isArray(details)) this.details = details;
    else this.details = { value: details };
  }
}

export function makeRpcRequest(id, method, params) {
  if ((typeof id !== "number" || !Number.isFinite(id)) && typeof id !== "string") {
    throw new TypeError("JSON-RPC id must be a number or string");
  }
  if (typeof method !== "string" || !method) {
    throw new TypeError("JSON-RPC method must be a non-empty string");
  }
  const request = { jsonrpc: "2.0", id, method };
  if (params !== undefined) request.params = params;
  return request;
}

const MAX_COORD = 1_000_000;

export function validateCoords(x, y) {
  let px = x;
  let py = y;
  if (px && typeof px === "object" && !Array.isArray(px)) {
    py = px.y;
    px = px.x;
  }
  for (const [name, value] of [["x", px], ["y", py]]) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new DesktopError(DESKTOP_ERROR.INVALID_ARGS, `${name} must be a finite number of desktop pixels`);
    }
    if (value < 0 || value > MAX_COORD) {
      throw new DesktopError(DESKTOP_ERROR.INVALID_ARGS, `${name} is outside the desktop pixel range`);
    }
  }
  return { x: Math.round(px), y: Math.round(py) };
}

const NAMED_KEYS = new Map();
const registerKey = (canonical, aliases) => {
  for (const alias of aliases) NAMED_KEYS.set(alias.toLowerCase(), canonical);
};

registerKey("enter", ["enter", "return"]);
registerKey("escape", ["escape", "esc"]);
registerKey("tab", ["tab"]);
registerKey("space", ["space", "spacebar"]);
registerKey("backspace", ["backspace", "back", "bksp"]);
registerKey("delete", ["delete", "del"]);
registerKey("insert", ["insert", "ins"]);
registerKey("home", ["home"]);
registerKey("end", ["end"]);
registerKey("pageup", ["pageup", "pgup", "prior"]);
registerKey("pagedown", ["pagedown", "pgdn", "next"]);
registerKey("up", ["up", "arrowup"]);
registerKey("down", ["down", "arrowdown"]);
registerKey("left", ["left", "arrowleft"]);
registerKey("right", ["right", "arrowright"]);
registerKey("shift", ["shift"]);
registerKey("ctrl", ["ctrl", "control"]);
registerKey("alt", ["alt", "option", "opt"]);
registerKey("meta", ["meta", "super", "win", "cmd", "command"]);
registerKey("capslock", ["capslock", "caps_lock"]);
registerKey("numlock", ["numlock", "num_lock"]);
registerKey("scrolllock", ["scrolllock", "scroll_lock"]);
registerKey("printscreen", ["printscreen", "print_screen", "print"]);
registerKey("pause", ["pause"]);
registerKey("menu", ["menu", "contextmenu"]);
registerKey("plus", ["plus"]);
registerKey("minus", ["minus"]);
registerKey("comma", ["comma"]);
registerKey("period", ["period", "dot"]);
registerKey("slash", ["slash"]);
registerKey("backslash", ["backslash"]);
registerKey("semicolon", ["semicolon"]);
registerKey("apostrophe", ["apostrophe", "quote"]);
registerKey("grave", ["grave", "backquote", "backtick"]);
registerKey("bracketleft", ["bracketleft", "leftbracket"]);
registerKey("bracketright", ["bracketright", "rightbracket"]);
registerKey("equal", ["equal", "equals"]);
for (let i = 1; i <= 24; i++) registerKey(`f${i}`, [`f${i}`]);

const MODIFIER_ORDER = ["ctrl", "alt", "shift", "meta"];

function normalizeKeyToken(raw) {
  if (typeof raw !== "string" || !raw) {
    throw new DesktopError(DESKTOP_ERROR.INVALID_ARGS, "Key name must be a non-empty string");
  }
  if (raw.length === 1) {
    const code = raw.charCodeAt(0);
    if (code < 33 || code > 126 || raw === "+") {
      throw new DesktopError(DESKTOP_ERROR.INVALID_ARGS, `Invalid key character: ${JSON.stringify(raw)}`);
    }
    return raw.toLowerCase();
  }
  const token = NAMED_KEYS.get(raw.toLowerCase());
  if (token) return token;
  if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(raw)) return raw.toLowerCase();
  throw new DesktopError(DESKTOP_ERROR.INVALID_ARGS, `Unknown key name: ${JSON.stringify(raw)}`);
}

// Normalise a key or chord such as "Ctrl+Shift+T" to "ctrl+shift+t".
export function normalizeKeyName(key) {
  let parts;
  if (Array.isArray(key)) {
    parts = key;
  } else if (typeof key === "string") {
    const trimmed = key.trim();
    if (!trimmed) {
      throw new DesktopError(DESKTOP_ERROR.INVALID_ARGS, "Key name must be non-empty");
    }
    parts = trimmed.split("+").map((part) => part.trim());
  } else {
    throw new DesktopError(DESKTOP_ERROR.INVALID_ARGS, "Key name must be a string or array of keys");
  }
  if (parts.length === 0 || parts.some((part) => !part || typeof part !== "string")) {
    throw new DesktopError(DESKTOP_ERROR.INVALID_ARGS, `Invalid key combination: ${JSON.stringify(key)}`);
  }
  if (parts.length > 5) {
    throw new DesktopError(DESKTOP_ERROR.INVALID_ARGS, "Key combinations support at most 4 modifiers and one key");
  }

  const modifiers = new Set();
  const others = [];
  for (const part of parts) {
    const token = normalizeKeyToken(part);
    if (MODIFIER_ORDER.includes(token)) {
      if (modifiers.has(token)) {
        throw new DesktopError(DESKTOP_ERROR.INVALID_ARGS, `Duplicate modifier in key combination: ${token}`);
      }
      modifiers.add(token);
    } else {
      others.push(token);
    }
  }
  if (others.length > 1) {
    throw new DesktopError(DESKTOP_ERROR.INVALID_ARGS, "A key combination can contain only one non-modifier key");
  }
  if (others.length === 0 && modifiers.size > 1) {
    throw new DesktopError(DESKTOP_ERROR.INVALID_ARGS, "A key combination with several modifiers needs a final key");
  }
  const ordered = MODIFIER_ORDER.filter((modifier) => modifiers.has(modifier));
  if (others.length === 1) ordered.push(others[0]);
  const normalized = ordered.join("+");
  if (!normalized) {
    throw new DesktopError(DESKTOP_ERROR.INVALID_ARGS, `Invalid key combination: ${JSON.stringify(key)}`);
  }
  return normalized;
}

export function isKnownDesktopErrorCode(code) {
  return KNOWN_ERROR_CODES.has(code);
}
