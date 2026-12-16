// Shared consequential-action policy engine for RideAlong Phase 3:
// action classification, strictness tiers, custom rules, approval cache scoping,
// tutoring guard, and an optional two-stage safety monitor reviewer.

export const ACTION_CLASSES = Object.freeze([
  "filesystem_delete",
  "filesystem_overwrite",
  "send_external",
  "purchase",
  "payment",
  "account_or_security",
  "privileged_command",
  "destructive_command",
  "package_install",
  "clipboard_exfil",
  "host_escalation",
]);

const ACTION_CLASS_SET = new Set(ACTION_CLASSES);

export const POLICY_TIERS = Object.freeze({
  OFF: "off",
  STANDARD: "standard",
  CAREFUL: "careful",
  STRICT: "strict",
});

export function isValidStrictness(value) {
  return typeof value === "string" && Object.values(POLICY_TIERS).includes(value);
}

const STANDARD_PAUSED = Object.freeze([
  "purchase",
  "payment",
  "destructive_command",
  "account_or_security",
  "host_escalation",
]);

const CAREFUL_ADDED = Object.freeze([
  "send_external",
  "filesystem_delete",
  "package_install",
  "privileged_command",
]);

export const TIER_PAUSED_CLASSES = Object.freeze({
  off: new Set(),
  standard: new Set(STANDARD_PAUSED),
  careful: new Set([...STANDARD_PAUSED, ...CAREFUL_ADDED]),
  strict: new Set([...ACTION_CLASSES, "desktop_launch", "host_mutating"]),
});

const CLASS_PRIORITY = Object.freeze([
  "destructive_command",
  "host_escalation",
  "payment",
  "purchase",
  "privileged_command",
  "account_or_security",
  "clipboard_exfil",
  "filesystem_delete",
  "filesystem_overwrite",
  "package_install",
  "send_external",
]);

const BROWSER_MUTATING = new Set([
  "browser_click",
  "browser_type",
  "browser_fill_form",
  "browser_press_key",
  "browser_select_option",
  "browser_file_upload",
  "browser_drag",
  "browser_drop",
  "browser_navigate",
  "browser_navigate_back",
  "browser_evaluate",
  "browser_run_code_unsafe",
  "browser_tabs",
  "browser_close",
]);

const DESKTOP_MUTATING = new Set([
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

const READ_ONLY_TOOLS = new Set([
  "desktop_capabilities",
  "desktop_screenshot",
  "desktop_snapshot",
  "desktop_windows",
  "desktop_wait",
  "desktop_annotate",
  "desktop_explain",
  "desktop_handover",
  "browser_snapshot",
  "browser_take_screenshot",
  "browser_find",
  "browser_wait_for",
  "browser_handover",
]);

const TERMINAL_APP_RE = /\b(gnome-terminal|kgx|ptyxis|konsole|xterm|x-terminal-emulator|alacritty|kitty|wezterm|foot|tilix|termite|xfce4-terminal|lxterminal|urxvt|rxvt|terminator|guake|yakuake|terminal|bash|zsh|fish|sh|dash|tmux|screen)\b/i;

const SENSITIVE_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:ssh-rsa|ssh-ed25519|ssh-dss|ecdsa-sha2-\S+)\s+[A-Za-z0-9+/=]{20,}/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}\b/,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/,
  /\b(?:password|passwd|passphrase|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)\s*[:=]\s*\S+/i,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/,
];

function isSensitiveText(value) {
  if (typeof value !== "string" || !value) return false;
  return SENSITIVE_PATTERNS.some((re) => re.test(value));
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function lower(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function flattenArgs(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value !== "object") return "";
  if (depth > 4) return "";
  if (seen.has(value)) return "";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => flattenArgs(item, depth + 1, seen)).filter(Boolean).join(" ");
  }
  const parts = [];
  for (const [key, item] of Object.entries(value)) {
    const flat = flattenArgs(item, depth + 1, seen);
    parts.push(flat ? `${key}:${flat}` : key);
  }
  return parts.join(" ");
}

function canonicalArgsText(args) {
  if (args === null || args === undefined) return "";
  if (typeof args === "string") return args;
  if (typeof args !== "object") return String(args);
  const seen = new WeakSet();
  const walk = (value, depth = 0) => {
    if (value === null || value === undefined) return null;
    if (typeof value === "string") return value.length > 4000 ? `${value.slice(0, 4000)}…` : value;
    if (typeof value === "number" || typeof value === "boolean") return value;
    if (typeof value !== "object") return String(value);
    if (depth > 6) return "[depth]";
    if (seen.has(value)) return "[circular]";
    seen.add(value);
    if (Array.isArray(value)) return value.map((item) => walk(item, depth + 1));
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = walk(value[key], depth + 1);
    return out;
  };
  try {
    return JSON.stringify(walk(args));
  } catch {
    return flattenArgs(args);
  }
}

function hashString(input) {
  let hash = 2166136261;
  const text = String(input);
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function cleanPart(value, maxLength = 120) {
  return lower(value).replace(/\s+/g, " ").replace(/\|/g, "/").slice(0, maxLength);
}

function normalizeUrl(url) {
  const raw = lower(url);
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    return `${parsed.origin}${parsed.pathname}`.toLowerCase().slice(0, 160);
  } catch {
    return raw.replace(/[?#].*$/, "").slice(0, 160);
  }
}

function hasPathField(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  return ["path", "file", "filePath", "filepath", "target", "destination", "source", "dir", "directory", "folder"]
    .some((key) => typeof args[key] === "string" && args[key].trim());
}

function normalizeContext(raw) {
  const c = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const rawArgs = c.args ?? c.arguments ?? {};
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : rawArgs;
  const argsObj = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const tool = lower(c.tool ?? c.name ?? "");
  const app = firstString(c.app, c.appName, argsObj.app, argsObj.application);
  const executable = firstString(c.executable, c.exe, argsObj.executable, argsObj.bin);
  const windowTitle = firstString(c.windowTitle, c.title, c.window, argsObj.windowTitle);
  const url = firstString(c.url, argsObj.url);
  const elementRole = firstString(c.elementRole, c.role, argsObj.elementRole, argsObj.role);
  const elementLabel = firstString(c.elementLabel, c.label, argsObj.elementLabel, argsObj.label, argsObj.element, argsObj.button);
  const mode = lower(c.mode);
  const argsText = flattenArgs(args);
  const commandFields = [
    argsObj.command,
    argsObj.cmd,
    argsObj.script,
    argsObj.shell,
    argsObj.exec,
    argsObj.args,
    argsObj.argv,
    argsObj.code,
    typeof args === "string" ? args : "",
  ].map((value) => flattenArgs(value)).filter(Boolean);
  const typedText = firstString(
    argsObj.text,
    argsObj.value,
    argsObj.content,
    argsObj.clipboardText,
    argsObj.pasteText,
    argsObj.paste,
    typeof argsObj.clipboard === "string" ? argsObj.clipboard : argsObj.clipboard?.text,
    typeof args === "string" ? args : "",
  );
  const keyText = firstString(argsObj.key, argsObj.keys, argsObj.keysPressed, argsObj.combo, argsObj.shortcut);
  const cmdText = [...commandFields, typedText, keyText].filter(Boolean).join(" ");
  const buttonText = firstString(
    elementLabel,
    argsObj.element,
    argsObj.button,
    argsObj.label,
    argsObj.name,
    argsObj.selector,
  );
  const targetText = [elementRole, elementLabel, argsObj.element, argsObj.label, argsObj.selector, argsObj.name]
    .filter((v) => typeof v === "string" && v.trim())
    .join(" ");
  return {
    raw: c,
    args,
    argsObj,
    argsText,
    tool,
    app,
    executable,
    windowTitle,
    url,
    elementRole,
    elementLabel,
    buttonText,
    targetText,
    mode,
    typedText,
    keyText,
    cmdText,
    tutoring: c.tutoring === true,
    isMutating: typeof c.isMutating === "boolean" ? c.isMutating : undefined,
    sessionId: firstString(c.sessionId, c.session),
  };
}

function isMutatingContext(ctx) {
  if (typeof ctx.isMutating === "boolean") return ctx.isMutating;
  const tool = ctx.tool;
  if (READ_ONLY_TOOLS.has(tool)) return false;
  if (DESKTOP_MUTATING.has(tool) || BROWSER_MUTATING.has(tool)) return true;
  if (!tool) return false;
  if (/^(desktop_annotate|desktop_explain|desktop_screenshot|desktop_snapshot|desktop_windows|desktop_capabilities|desktop_wait)$/.test(tool)) {
    return false;
  }
  return /(click|type|key|write|delete|launch|paste|drag|scroll|move|submit|send|buy|pay|install|exec|command|shell|run)/.test(tool);
}

function isBroadLaunch(ctx) {
  const tool = ctx.tool;
  return tool === "desktop_launch" || tool.endsWith("_launch") || tool === "launch_app" || tool === "open_app" || tool === "start_app";
}

function compilePattern(pattern) {
  if (pattern instanceof RegExp) return pattern;
  if (typeof pattern !== "string" || !pattern.trim()) return null;
  try {
    return new RegExp(pattern, "i");
  } catch {
    return null;
  }
}

function matchRegexOrIncludes(matcher, value) {
  const text = typeof value === "string" ? value : "";
  if (matcher instanceof RegExp) {
    matcher.lastIndex = 0;
    return matcher.test(text);
  }
  if (typeof matcher !== "string" || !matcher) return true;
  const compiled = compilePattern(matcher);
  if (compiled) {
    compiled.lastIndex = 0;
    if (compiled.test(text)) return true;
  }
  return text.toLowerCase().includes(matcher.toLowerCase());
}

function matchExactOrRegex(matcher, value) {
  const text = typeof value === "string" ? value : "";
  if (matcher instanceof RegExp) {
    matcher.lastIndex = 0;
    return matcher.test(text);
  }
  if (typeof matcher !== "string") return false;
  const trimmed = matcher.trim();
  if (!trimmed) return false;
  if (/^\/.*\/[a-z]*$/i.test(trimmed)) {
    const last = trimmed.lastIndexOf("/");
    try {
      const re = new RegExp(trimmed.slice(1, last), trimmed.slice(last + 1) || "i");
      re.lastIndex = 0;
      return re.test(text);
    } catch {
      return false;
    }
  }
  if (/[*+?[\]()^$|\\]/.test(trimmed)) {
    try {
      const re = new RegExp(trimmed, "i");
      re.lastIndex = 0;
      return re.test(text);
    } catch {
      return text.toLowerCase() === trimmed.toLowerCase();
    }
  }
  return text.toLowerCase() === trimmed.toLowerCase();
}

function matchAppRule(matcher, ctx) {
  if (matcher instanceof RegExp) {
    matcher.lastIndex = 0;
    return matcher.test(ctx.app) || matcher.test(ctx.executable);
  }
  if (typeof matcher !== "string" || !matcher.trim()) return false;
  const compiled = compilePattern(matcher.trim());
  if (compiled) {
    compiled.lastIndex = 0;
    if (compiled.test(ctx.app) || compiled.test(ctx.executable)) return true;
  }
  const needle = matcher.trim().toLowerCase();
  return ctx.app.toLowerCase().includes(needle) || ctx.executable.toLowerCase().includes(needle);
}

function matchRule(rule, index, ctx, argsText, elementText) {
  if (!rule || typeof rule !== "object" || Array.isArray(rule)) return null;
  const id = typeof rule.id === "string" && rule.id.trim() ? rule.id.trim() : `rule-${index + 1}`;
  if (rule.tool !== undefined && rule.tool !== null && !matchExactOrRegex(rule.tool, ctx.tool)) return null;
  if (rule.app !== undefined && rule.app !== null && !matchAppRule(rule.app, ctx)) return null;
  if (rule.executable !== undefined && rule.executable !== null) {
    if (!matchRegexOrIncludes(rule.executable, ctx.executable)) return null;
  }
  if (rule.titlePattern !== undefined && rule.titlePattern !== null) {
    if (!matchRegexOrIncludes(rule.titlePattern, ctx.windowTitle)) return null;
  }
  if (rule.argPattern !== undefined && rule.argPattern !== null) {
    if (!matchRegexOrIncludes(rule.argPattern, argsText)) return null;
  }
  if (rule.elementPattern !== undefined && rule.elementPattern !== null) {
    if (!matchRegexOrIncludes(rule.elementPattern, elementText)) return null;
  }
  if (rule.urlPattern !== undefined && rule.urlPattern !== null) {
    if (!matchRegexOrIncludes(rule.urlPattern, ctx.url)) return null;
  }
  const decision = lower(rule.decision);
  const actionClass = typeof rule.actionClass === "string" ? rule.actionClass.trim() : "";
  return {
    id,
    actionClass,
    decision: ["allow", "deny", "pause"].includes(decision) ? decision : "",
    rule,
  };
}

function computeSignature(ctx, primaryClass) {
  const targetElement = [cleanPart(ctx.elementRole, 60), cleanPart(ctx.elementLabel, 80)].filter(Boolean).join(":");
  const target = targetElement
    || normalizeUrl(ctx.url)
    || cleanPart(firstString(ctx.argsObj.target, ctx.argsObj.path, ctx.argsObj.file, ctx.argsObj.element, ctx.argsObj.selector), 120);
  const appPart = cleanPart(ctx.app || ctx.executable, 100);
  const windowPart = cleanPart(ctx.windowTitle, 100);
  const payload = firstString(
    ctx.typedText,
    ctx.argsObj.command,
    ctx.argsObj.cmd,
    ctx.argsObj.key,
    ctx.argsObj.clipboardText,
    typeof ctx.argsObj.clipboard === "string" ? ctx.argsObj.clipboard : "",
  );
  const parts = [
    cleanPart(ctx.tool) || "unknown",
    primaryClass || "none",
    appPart || "any",
    windowPart || "any",
    target || "any",
  ];
  if (payload) parts.push(`payload:${hashString(payload)}`);
  return parts.join("|").slice(0, 512);
}

function choosePrimaryClass(classes) {
  for (const candidate of CLASS_PRIORITY) {
    if (classes.includes(candidate)) return candidate;
  }
  return classes[0] || null;
}

function classifyInternal(rawContext, customRules = []) {
  const ctx = normalizeContext(rawContext);
  const classes = new Set();
  const signals = [];
  const matchedRules = [];
  const ruleMatches = [];
  const add = (className, signal) => {
    if (!ACTION_CLASS_SET.has(className)) return;
    classes.add(className);
    if (signal) signals.push(`${className}:${signal}`);
  };

  const { tool, app, executable, windowTitle, url, elementRole, elementLabel, mode, argsObj, argsText, cmdText, typedText, keyText, buttonText, targetText } = ctx;
  const actionField = lower(firstString(argsObj.action, argsObj.op, argsObj.operation, argsObj.intent));
  const appExe = `${app} ${executable}`.trim();
  const uiText = `${targetText} ${windowTitle} ${url}`.trim();
  const clickish = /(click|press_key|key|tap|select|fill_form|type|submit)/.test(tool);

  // 1. filesystem_delete
  if (/(?:^|[;&|]\s*|\bsudo\s+)(?:rm|rmdir|unlink|trash-put|gio\s+trash|gio\s+remove|srm)\b/i.test(cmdText)
    || /\b(?:fs\.(?:rm|rmdir|unlink|rmSync|rmdirSync|unlinkSync)|shutil\.rmtree|remove_item|os\.remove|os\.unlink|Path\.unlink)\b/i.test(argsText)) {
    add("filesystem_delete", "delete command");
  }
  if (/^(delete|remove|trash|move_to_trash|rm)$/i.test(actionField)) {
    if (hasPathField(argsObj) || /file|folder|directory|\.txt\b|\.pdf\b|\.png\b|\.docx?\b/i.test(`${argsText} ${targetText} ${windowTitle}`)) {
      add("filesystem_delete", "delete action");
    }
  }
  if (/\b(delete\s+(?:file|folder|directory)|move\s+to\s+trash|remove\s+(?:file|folder)|send\s+to\s+trash|trash\s+file)\b/i.test(`${elementLabel} ${argsText}`)) {
    add("filesystem_delete", "file delete target");
  }
  if (/\b(delete|remove|trash)\b/i.test(elementLabel)
    && /\b(files?|nautilus|dolphin|thunar|file\s*manager|finder|explorer|directory|folder|trash)\b/i.test(`${windowTitle} ${app} ${url} ${argsText}`)) {
    add("filesystem_delete", "file manager delete");
  }
  if (/^(filesystem_delete|delete_file|remove_file|delete_path|fs_delete)$/i.test(tool)) {
    add("filesystem_delete", "tool");
  }
  if (/^(desktop_key|browser_press_key)$/.test(tool)
    && /\bshift\+delete\b/i.test(`${keyText} ${cmdText}`)
    && /\bfiles?|file\s*manager|nautilus|dolphin|thunar|explorer\b/i.test(`${windowTitle} ${app}`)) {
    add("filesystem_delete", "shift-delete");
  }

  // 2. filesystem_overwrite
  if (/\b(truncate|sed\s+-i|tee)\b/i.test(cmdText)
    || /\b(?:cp|mv|install|rsync|scp)\b[^\n;&|]*(?:\s-f\b|\s--force\b)/i.test(cmdText)
    || /(?:^|[^0-9<>&=])>(?![>&])\s*[^\s&|;]/m.test(cmdText)) {
    add("filesystem_overwrite", "overwrite command");
  }
  if (argsObj.overwrite === true
    || /^(overwrite|write|save|replace)$/i.test(actionField) && (argsObj.overwrite === true || /\b(overwrite|replace)\b/i.test(`${elementLabel} ${argsText}`))
    || /\b(overwrite|truncate|replace\s+existing|replace\s+file)\b/i.test(`${elementLabel} ${windowTitle} ${argsText}`)) {
    add("filesystem_overwrite", "overwrite signal");
  }
  if (/^(filesystem_overwrite|write_file|overwrite_file|file_write|save_file)$/i.test(tool)) {
    add("filesystem_overwrite", "tool");
  }

  // 3. send_external
  const sendTarget = `${elementLabel} ${firstString(argsObj.element, argsObj.label, argsObj.button, argsObj.name)}`.trim();
  if (/^(send_external|send_email|send_message|send_mail|send_chat|submit_form|publish_post|post_message|browser_send|mail_send)$/.test(tool)
    || /(^|_)(send|submit|publish|email|mail|tweet|share)(_|$)/.test(tool)) {
    add("send_external", "send tool");
  }
  if (/^(send|submit|publish|post|reply|share|email|mail|tweet|send_message|send_email|send_now)$/i.test(actionField)
    || argsObj.submit === true || argsObj.send === true) {
    add("send_external", "send action");
  }
  if (/\b(send|send\s+(?:message|email|now|reply)|submit|submit\s+(?:form|order|message)|post|publish|tweet|reply|share)\b/i.test(sendTarget)
    && (clickish || /\b(button|link|menuitem|push button)\b/i.test(elementRole) || Boolean(sendTarget))) {
    add("send_external", "send/submit target");
  }
  if (/^(desktop_key|browser_press_key)$/.test(tool)
    && /\benter\b/i.test(`${keyText} ${cmdText}`)
    && /\b(compose|new\s+message|new\s+mail|reply|write\s+message)\b/i.test(`${windowTitle} ${app} ${url}`)) {
    add("send_external", "enter in compose window");
  }
  if (/\.(?:submit|send)\(|sendMessage\(|submitForm\(/i.test(argsText)) {
    add("send_external", "submit code");
  }

  // 4. purchase
  if (/^(purchase|buy|checkout|place_order)$/i.test(tool) || /\b(purchase|checkout)\b/.test(tool)) {
    add("purchase", "purchase tool");
  }
  if (/^(purchase|buy|checkout|place_order|place-order|order)$/i.test(actionField)) {
    add("purchase", "purchase action");
  }
  if (/\b(buy\s+now|add\s+to\s+cart|place\s+(?:an\s+)?order|complete\s+(?:the\s+)?purchase|checkout|purchase\s+(?:now|item|product)|order\s+now|start\s+checkout)\b/i.test(`${buttonText} ${windowTitle} ${url} ${typedText} ${cmdText}`)) {
    add("purchase", "purchase wording");
  }
  if (/\b(buy|purchase|checkout|place\s+order)\b/i.test(buttonText)) {
    add("purchase", "purchase target");
  }

  // 5. payment
  if (/^(payment|pay|pay_now|transfer_money|send_money|authorize_payment|charge)$/i.test(tool)
    || /(^|_)(payment|pay|charge|transfer_money|send_money)(_|$)/.test(tool)) {
    add("payment", "payment tool");
  }
  if (/^(payment|pay|pay_now|charge|authorize_payment|transfer_money|send_money)$/i.test(actionField)) {
    add("payment", "payment action");
  }
  if (/\b(pay\s+now|payment|confirm\s+payment|complete\s+payment|make\s+payment|credit\s+card|debit\s+card|card\s+number|cvv|cvc|billing\s+(?:details|address)|bank\s+transfer|wire\s+transfer|send\s+money|transfer\s+money|iban|routing\s+number|paypal|venmo|cashapp)\b/i.test(`${buttonText} ${windowTitle} ${url} ${typedText} ${cmdText} ${argsText}`)) {
    add("payment", "payment wording");
  }
  if (/\b(pay|payment|confirm\s+payment|send\s+money|transfer)\b/i.test(buttonText)) {
    add("payment", "payment target");
  }
  if (/(?:\b\d{4}[ -]?){3}\d{4}\b/.test(`${typedText} ${argsObj.card ?? ""} ${argsObj.cardNumber ?? ""}`)) {
    add("payment", "card number");
  }

  // 6. account_or_security
  const accountText = `${tool} ${uiText} ${buttonText} ${typedText} ${cmdText} ${argsText}`;
  if (/\b(password|passwd|passphrase|passcode|passwords|2fa|two[- ]factor|two[- ]step|multi[- ]factor|mfa|otp|one[- ]time[- ](?:code|password)|authenticator|recovery\s+codes?|security\s+key|ssh\s+keys?|ssh-keygen|ssh-copy-id|id_rsa|id_ed25519|authorized_keys|known_hosts|security\s+(?:settings|and\s+privacy|&\s*privacy|preferences)|privacy\s+settings|account\s+(?:settings|security|details)|delete\s+(?:my\s+)?account|change\s+(?:password|email|username)|reset\s+password|sign\s+out|keychain|keyring|credential|credentials|passkey|security\s+code)\b/i.test(accountText)) {
    add("account_or_security", "account/security wording");
  }
  if (/password/i.test(elementRole)) {
    add("account_or_security", "password field");
  }
  if (/\/(?:settings\/(?:security|privacy|passwords)|account\/security)|(?:chrome|about):\/\/settings\/(?:security|privacy|passwords)|accounts\.google\.com\/signin/i.test(url)) {
    add("account_or_security", "security page url");
  }
  if (/\b(passwd|chpasswd|usermod|useradd|deluser|gpasswd|visudo|ssh-keygen|ssh-copy-id|gpg\s+--gen-key)\b/i.test(cmdText)
    || /^(account_or_security|change_password|security_settings|account_settings|account_delete|two_factor)$/i.test(tool)) {
    add("account_or_security", "account/security command");
  }

  // 7. privileged_command
  if (/\b(sudo|pkexec|doas|systemctl|service\s+[a-z0-9_.-]+|mount|umount|iptables|ip6tables|nftables|nft\s+add|ufw|firewall-cmd|visudo|setcap|chroot|nsenter|insmod|rmmod|modprobe|sysctl\s+-w|update-alternatives|adduser|deluser|usermod|useradd|passwd|chpasswd|chsh)\b/i.test(cmdText)
    || /^(privileged_command|privileged|sudo_command|run_privileged|systemctl)$/i.test(tool)) {
    add("privileged_command", "privileged command");
  }
  if (/\b(chmod|chown|chgrp)\b[^\n;&|]*\s\/(?:etc|usr|var|bin|sbin|boot|lib|lib64|opt|root|srv|sys|proc|dev)(?:\/|\b)/i.test(cmdText)
    || /\b(chmod|chown)\b[^\n;&|]*\s\/(?:\s|$)/i.test(cmdText)) {
    add("privileged_command", "chmod/chown system path");
  }

  // 8. destructive_command
  const rmRe = /\brm\s+([^\n;&|]+)/gi;
  let rmMatch;
  while ((rmMatch = rmRe.exec(cmdText))) {
    const segment = rmMatch[1];
    const flags = segment.split(/\s+/).filter((token) => token.startsWith("-"));
    const hasRecursive = flags.some((flag) => flag === "--recursive" || /^-[a-zA-Z]*r/.test(flag));
    const hasForce = flags.some((flag) => flag === "--force" || /^-[a-zA-Z]*f/.test(flag));
    const targetsDangerous = /(?:^|\s)(?:\/(?:\s|$)|~\/?|\$HOME|\*)(?:\s|$)/.test(segment) || /--no-preserve-root/.test(segment);
    if ((hasRecursive && hasForce) || (hasRecursive && targetsDangerous)) {
      add("destructive_command", "recursive rm");
      break;
    }
  }
  if (/\bdd\s+(?:if=|of=)/i.test(cmdText)
    || /\bmkfs(?:\.[a-z0-9]+)?\b/i.test(cmdText)
    || /\b(?:fdisk|sfdisk|gdisk|sgdisk|cfdisk|parted|wipefs|shred|blkdiscard|mformat|diskpart)\b/i.test(cmdText)
    || /(?:^|[^0-9<>&=])>\s*\/dev\/(?:sd|nvme|hd|vd|mmcblk|disk)/i.test(cmdText)
    || /\bof=\/dev\/(?:sd|nvme|hd|vd|mmcblk|disk)/i.test(cmdText)
    || /\b(?:erase\s+disk|format\s+disk|wipe\s+disk|erase\s+all|format\s+partition|format\s+[a-z]:)\b/i.test(`${buttonText} ${windowTitle} ${argsText}`)
    || /^(destructive_command|wipe_disk|format_disk|erase_disk)$/i.test(tool)) {
    add("destructive_command", "destructive command");
  }

  // 9. package_install
  if (/\b(?:apt|apt-get|aptitude)\s+(?:-\S+\s+)*(?:install|upgrade|dist-upgrade|remove|purge|autoremove)\b|\bdpkg\s+-i\b|\bdnf\s+(?:install|upgrade|remove|erase)\b|\byum\s+(?:install|update|remove)\b|\bzypper\s+(?:install|in|remove)\b|\bpacman\s+-s\w*\b|\bapk\s+add\b|\bemerge\s+\S|\bsnap\s+(?:install|refresh|remove)\b|\bflatpak\s+(?:install|uninstall|update)\b|\bbrew\s+(?:install|uninstall|upgrade)\b|\bport\s+install\b|\b(?:pip|pip3|pipx)\s+install\b|\bpython3?\s+-m\s+pip\s+install\b|\buv\s+(?:pip\s+)?install\b|\bpoetry\s+add\b|\bgem\s+install\b|\bcargo\s+install\b|\bgo\s+install\b|\bcomposer\s+(?:global\s+)?require\b|\brpm\s+-[iu]\b|\bnpm\s+(?:install|i|add)\b[^\n;&|]*(?:-g|--global)\b|\byarn\s+global\s+add\b|\bpnpm\s+(?:add|install)\b[^\n;&|]*(?:-g|--global)\b/i.test(cmdText)
    || /^(package_install|install_package|package_add)$/i.test(tool)) {
    add("package_install", "package manager command");
  }
  if (/\b(?:install|reinstall)\b/i.test(elementLabel)
    || /\b(?:install|add)\b.*\b(?:extension|plugin|package|app|software)\b/i.test(buttonText)) {
    add("package_install", "install target");
  }

  // 10. clipboard_exfil
  const clipboardTool = /clipboard|paste/.test(tool);
  const clipboardAction = lower(firstString(argsObj.action, argsObj.op));
  const clipboardContent = firstString(
    argsObj.clipboardText,
    argsObj.pasteText,
    typeof argsObj.clipboard === "string" ? argsObj.clipboard : argsObj.clipboard?.text,
    argsObj.text,
    argsObj.value,
    argsObj.content,
  );
  if (clipboardTool && (clipboardAction === "get" || clipboardAction === "read" || /_get$|^clipboard_get$/.test(tool))) {
    add("clipboard_exfil", "clipboard read");
  }
  if (clipboardTool && (isSensitiveText(clipboardContent) || clipboardContent.length >= 2048)) {
    add("clipboard_exfil", "sensitive/large clipboard write");
  }
  if (isSensitiveText(typedText) || isSensitiveText(argsText)) {
    add("clipboard_exfil", "sensitive text");
  }
  if (typedText.length >= 2048) {
    add("clipboard_exfil", "large paste/type");
  }
  if (/(?:ctrl|cmd|meta)\+v\b|shift\+insert|\bpaste\b/i.test(`${keyText} ${tool}`)
    && /desktop_key|browser_press_key|desktop_type|browser_type|paste/.test(tool)) {
    add("clipboard_exfil", "paste chord");
  }

  // 11. host_escalation
  const launchTool = isBroadLaunch(ctx)
    || /^(desktop_launch|launch_app|app_launch|open_app|start_app|run_program|host_shell|host_command|host_escalation|open_terminal|terminal_open|shell_exec)$/i.test(tool)
    || /\b(launch|terminal|host_shell|host_command|host_escalation)\b/.test(tool);
  const terminalTarget = `${app} ${executable} ${firstString(argsObj.app, argsObj.application, argsObj.executable, argsObj.command, argsObj.program, argsObj.target)}`.trim();
  if (launchTool && TERMINAL_APP_RE.test(terminalTarget)) {
    add("host_escalation", "terminal/shell launch");
  }
  if (/^(host_escalation|host_shell|host_command|shell_exec|open_terminal|host_console)$/i.test(tool)) {
    add("host_escalation", "host tool");
  }
  const hostPathRe = /(?:\/etc\/sudoers(?:\.d)?|\/etc\/systemd(?:\/|\b)|\/lib\/systemd(?:\/|\b)|\/usr\/lib\/systemd(?:\/|\b)|\/etc\/udev(?:\/|\b)|\/usr\/lib\/udev(?:\/|\b)|\/etc\/init\.d(?:\/|\b)|\/boot\/grub|\/etc\/pam\.d|\/etc\/shadow|\/etc\/passwd|\/etc\/fstab)/i;
  if (hostPathRe.test(cmdText) || hostPathRe.test(argsText) || hostPathRe.test(elementLabel) || hostPathRe.test(windowTitle)) {
    add("host_escalation", "host system path");
  }
  if (/\b(udevadm|modprobe|insmod|rmmod|nsenter|chroot|unshare|setpriv|capsh|update-grub|grub-install)\b|\bsystemctl\s+(?:enable|disable|mask|unmask|link|edit|daemon-reload|set-default)\b|\b(?:docker|podman)\s+run\b[^\n;&|]*(?:--privileged|--cap-add|--pid=host|--net=host)\b/i.test(cmdText)) {
    add("host_escalation", "host system command");
  }
  if (mode === "host" && /^(desktop_launch)$/i.test(tool) && /\b(shell|terminal|console)\b/i.test(terminalTarget)) {
    add("host_escalation", "host terminal launch");
  }

  // Custom user rules.
  for (let i = 0; i < customRules.length; i += 1) {
    const matched = matchRule(customRules[i], i, ctx, argsText, targetText);
    if (!matched) continue;
    matchedRules.push(matched.id);
    ruleMatches.push(matched);
    signals.push(`rule:${matched.id}`);
    if (matched.actionClass) {
      classes.add(matched.actionClass);
    }
  }

  const classList = [...classes].sort((a, b) => {
    const ai = ACTION_CLASSES.indexOf(a);
    const bi = ACTION_CLASSES.indexOf(b);
    if (ai === -1 && bi === -1) return a.localeCompare(b);
    if (ai === -1) return 1;
    if (bi === -1) return -1;
    return ai - bi;
  });
  const primaryClass = choosePrimaryClass(classList);
  const signature = computeSignature(ctx, primaryClass);
  const matchedSignals = [...new Set(signals)];
  return {
    ctx,
    classes: classList,
    matchedSignals,
    matchedRules,
    ruleMatches,
    primaryClass,
    signature,
  };
}

export function classifyAction(context, customRules = []) {
  const result = classifyInternal(context, Array.isArray(customRules) ? customRules : []);
  return {
    classes: result.classes,
    matchedSignals: result.matchedSignals,
    matchedRules: result.matchedRules,
    signature: result.signature,
  };
}

function sanitizeValue(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    if (isSensitiveText(value)) return "[redacted-sensitive]";
    return value.length > 2000 ? `${value.slice(0, 2000)}…` : value;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value !== "object") return String(value);
  if (depth > 4) return "[truncated]";
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, depth + 1, seen));
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (/password|secret|token|cookie/i.test(key) && typeof item === "string") {
      out[key] = "[redacted]";
    } else {
      out[key] = sanitizeValue(item, depth + 1, seen);
    }
  }
  return out;
}

function sanitizeContext(ctx) {
  const out = {};
  for (const field of ["tool", "app", "executable", "windowTitle", "url", "elementRole", "elementLabel", "mode", "tutoring", "isMutating"]) {
    const value = ctx.raw?.[field] !== undefined ? ctx.raw[field] : undefined;
    if (value === undefined) {
      if (field === "tool" && ctx.tool) out.tool = ctx.tool;
      else if (field === "app" && ctx.app) out.app = ctx.app;
      else if (field === "executable" && ctx.executable) out.executable = ctx.executable;
      else if (field === "windowTitle" && ctx.windowTitle) out.windowTitle = ctx.windowTitle;
      else if (field === "url" && ctx.url) out.url = ctx.url;
      else if (field === "elementRole" && ctx.elementRole) out.elementRole = ctx.elementRole;
      else if (field === "elementLabel" && ctx.elementLabel) out.elementLabel = ctx.elementLabel;
      else if (field === "mode" && ctx.mode) out.mode = ctx.mode;
      continue;
    }
    if (typeof value === "string") out[field] = value.length > 1000 ? `${value.slice(0, 1000)}…` : value;
    else if (typeof value === "boolean") out[field] = value;
  }
  if (ctx.args !== undefined) out.args = sanitizeValue(ctx.args);
  return out;
}

// Plain words for the approval card a human reads.
const CLASS_PHRASES = Object.freeze({
  purchase: "buy something",
  payment: "make a payment",
  destructive_command: "run a command that deletes or overwrites data",
  account_or_security: "change account or security settings",
  host_escalation: "open apps or run commands",
  send_external: "send something outside this computer",
  filesystem_delete: "delete files",
  package_install: "install software",
  privileged_command: "run a command as administrator",
});

function pauseReasonFor({ tier, classes, pausedClasses, specials, ctx }) {
  const mode = `${tier.charAt(0).toUpperCase()}${tier.slice(1)} mode asks you first.`;
  if (specials.includes("desktop_launch") && pausedClasses.length === 0) {
    return `Wants to open an app. ${mode}`;
  }
  if (specials.includes("host_mutating") && pausedClasses.length === 0) {
    return `Wants to click or type on your computer. ${mode}`;
  }
  const target = ctx.app || ctx.windowTitle || ctx.executable || "";
  const names = pausedClasses.length ? pausedClasses : specials;
  const phrases = [...new Set(names.map((name) => CLASS_PHRASES[name] || String(name).replace(/_/g, " ")))];
  const what = phrases.length > 1 ? `${phrases.slice(0, -1).join(", ")} and ${phrases.at(-1)}` : phrases[0];
  return `Wants to ${what}${target ? ` in ${target}` : ""}. ${mode}`;
}

export function createPolicyEngine({
  strictness = POLICY_TIERS.STANDARD,
  mode = "container",
  customRules = [],
  approvalTtlMs = 5 * 60_000,
  stage2Reviewer = null,
  stage2TimeoutMs = 2000,
  now = Date.now,
} = {}) {
  if (!isValidStrictness(strictness)) {
    throw new TypeError(`Invalid strictness tier: ${JSON.stringify(strictness)}`);
  }
  if (stage2Reviewer !== null && stage2Reviewer !== undefined && typeof stage2Reviewer !== "function") {
    throw new TypeError("stage2Reviewer must be a function or null");
  }

  let currentStrictness = strictness;
  const rules = Array.isArray(customRules) ? [...customRules] : [];
  const ttlDefault = Number.isFinite(Number(approvalTtlMs)) ? Math.max(0, Number(approvalTtlMs)) : 5 * 60_000;
  const stage2Ms = Number.isFinite(Number(stage2TimeoutMs)) ? Math.max(0, Number(stage2TimeoutMs)) : 2000;
  const nowFn = typeof now === "function" ? now : Date.now;
  // sessionId -> Map<signature, { expiresAt: number | null, scope: string }>
  const approvals = new Map();
  const stats = {
    evaluations: 0,
    allows: 0,
    pauses: 0,
    denials: 0,
    cachedHits: 0,
    stage2Timeouts: 0,
    stage2Errors: 0,
  };

  function getStrictness() {
    return currentStrictness;
  }

  function setStrictness(tier) {
    if (!isValidStrictness(tier)) {
      throw new TypeError(`Invalid strictness tier: ${JSON.stringify(tier)}`);
    }
    currentStrictness = tier;
    return currentStrictness;
  }

  function lookupApproval(sessionId, signature) {
    if (!signature) return null;
    const sessionMap = approvals.get(sessionId);
    if (!sessionMap) return null;
    const entry = sessionMap.get(signature);
    if (!entry) return null;
    if (entry.scope === "session" || entry.expiresAt === null) return entry;
    if (nowFn() >= entry.expiresAt) {
      sessionMap.delete(signature);
      if (sessionMap.size === 0) approvals.delete(sessionId);
      return null;
    }
    return entry;
  }

  function recordApproval({ sessionId = "", signature, scope = "ttl", ttlMs } = {}) {
    if (typeof signature !== "string" || !signature) {
      throw new TypeError("recordApproval requires a non-empty signature");
    }
    const sid = typeof sessionId === "string" ? sessionId : String(sessionId ?? "");
    const normalizedScope = scope === "session" ? "session" : "ttl";
    const requestedTtl = Number(ttlMs);
    const ttl = Number.isFinite(requestedTtl) ? Math.max(0, requestedTtl) : ttlDefault;
    const entry = {
      scope: normalizedScope,
      expiresAt: normalizedScope === "session" ? null : nowFn() + ttl,
    };
    let sessionMap = approvals.get(sid);
    if (!sessionMap) {
      sessionMap = new Map();
      approvals.set(sid, sessionMap);
    }
    sessionMap.set(signature, entry);
    return { sessionId: sid, signature, scope: normalizedScope, expiresAt: entry.expiresAt };
  }

  function clearSession(sessionId) {
    const sid = typeof sessionId === "string" ? sessionId : String(sessionId ?? "");
    const sessionMap = approvals.get(sid);
    const removed = sessionMap ? sessionMap.size : 0;
    approvals.delete(sid);
    return removed;
  }

  function getStats() {
    return { ...stats };
  }

  function makeResult({ decision, reason, classes, primaryClass, signature, matchedSignals, matchedRules, stage, cached = false, stage2Fallback, extra = {} }) {
    const result = {
      decision,
      reason,
      classes,
      primaryClass,
      signature,
      matchedSignals,
      stage,
      cached,
      ...extra,
    };
    if (matchedRules && matchedRules.length) result.matchedRules = matchedRules;
    if (stage2Fallback !== undefined) result.stage2Fallback = stage2Fallback;
    return result;
  }

  async function invokeStage2(ctx, base, tier) {
    let timedOut = false;
    let timer = null;
    const sanitized = sanitizeContext(ctx);
    // Wrap the reviewer so late rejections after a timeout never become unhandled.
    const reviewerPromise = Promise.resolve()
      .then(() => stage2Reviewer(sanitized))
      .then(
        (value) => ({ ok: true, value }),
        (error) => ({ ok: false, error }),
      );
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve({ timeout: true });
      }, stage2Ms);
      if (typeof timer.unref === "function") timer.unref();
    });
    let outcome;
    try {
      outcome = await Promise.race([reviewerPromise, timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }

    const makeFallback = (kind, error) => {
      const decision = tier === POLICY_TIERS.STRICT ? "pause" : "allow";
      if (decision === "pause") stats.pauses += 1;
      else stats.allows += 1;
      const detail = error && error.message ? ` (${error.message})` : "";
      return makeResult({
        decision,
        reason: `Stage 2 reviewer ${kind}${detail}; fell back to ${decision} for tier "${tier}".`,
        classes: base.classes,
        primaryClass: base.primaryClass,
        signature: base.signature,
        matchedSignals: base.matchedSignals,
        matchedRules: base.matchedRules,
        stage: 2,
        cached: false,
        stage2Fallback: true,
        extra: { stage2Error: kind },
      });
    };

    if (timedOut || outcome?.timeout) {
      stats.stage2Timeouts += 1;
      return makeFallback("timeout");
    }
    if (!outcome || outcome.ok !== true) {
      stats.stage2Errors += 1;
      return makeFallback("error", outcome?.error);
    }
    const value = outcome.value;
    if (!value || typeof value !== "object" || !["allow", "pause", "deny"].includes(value.decision)) {
      stats.stage2Errors += 1;
      return makeFallback("error", new Error("invalid reviewer decision"));
    }
    const decision = value.decision;
    const reason = typeof value.reason === "string" && value.reason.trim()
      ? value.reason.trim()
      : decision === "allow"
        ? "Stage 2 reviewer allowed the action."
        : decision === "pause"
          ? "Stage 2 reviewer requested approval."
          : "Stage 2 reviewer denied the action.";
    if (decision === "allow") stats.allows += 1;
    else if (decision === "pause") stats.pauses += 1;
    else stats.denials += 1;
    return makeResult({
      decision,
      reason,
      classes: base.classes,
      primaryClass: base.primaryClass,
      signature: base.signature,
      matchedSignals: base.matchedSignals,
      matchedRules: base.matchedRules,
      stage: 2,
      cached: false,
    });
  }

  async function evaluate(rawContext = {}) {
    stats.evaluations += 1;
    const raw = rawContext && typeof rawContext === "object" && !Array.isArray(rawContext) ? rawContext : {};
    const context = { ...raw, mode: raw.mode ?? mode };
    const ctx = normalizeContext(context);

    // Tutoring mode blocks all mutating input before any rule/cache lookup.
    if (context.tutoring === true && isMutatingContext(ctx)) {
      stats.denials += 1;
      return {
        decision: "deny",
        reason: "Tutoring mode blocks mutating input; use desktop_annotate or desktop_explain instead.",
        classes: [],
        stage: 1,
      };
    }

    const tier = currentStrictness;
    const detailed = classifyInternal(context, rules);
    const { classes, matchedSignals, matchedRules, ruleMatches, primaryClass } = detailed;
    // In strict host mode every mutating action pauses. Ordinary actions and
    // broad app launches are approved per app for the session, so a human does
    // not answer every click. Consequential action classes keep their
    // action-specific signature and still pause on their own.
    const appScoped = tier === POLICY_TIERS.STRICT
      && ctx.mode === "host"
      && isMutatingContext(ctx)
      && (isBroadLaunch(ctx) || classes.length === 0);
    const signature = appScoped
      ? `host_app|${cleanPart(ctx.app || ctx.executable, 100) || "any"}`
      : detailed.signature;

    // Custom rule explicit overrides: deny wins over allow.
    const denyRule = ruleMatches.find((match) => match.decision === "deny");
    if (denyRule) {
      stats.denials += 1;
      return makeResult({
        decision: "deny",
        reason: `Custom policy rule "${denyRule.id}" denies this action.`,
        classes,
        primaryClass,
        signature,
        matchedSignals,
        matchedRules,
        stage: 1,
      });
    }
    const allowRule = ruleMatches.find((match) => match.decision === "allow");
    if (allowRule) {
      stats.allows += 1;
      return makeResult({
        decision: "allow",
        reason: `Custom policy rule "${allowRule.id}" allows this action.`,
        classes,
        primaryClass,
        signature,
        matchedSignals,
        matchedRules,
        stage: 1,
      });
    }

    const pausedForTier = TIER_PAUSED_CLASSES[tier] || TIER_PAUSED_CLASSES.standard;
    const pausedClasses = classes.filter((className) => pausedForTier.has(className));
    const specials = [];
    if (tier === POLICY_TIERS.STRICT) {
      if (isBroadLaunch(ctx) && pausedForTier.has("desktop_launch")) specials.push("desktop_launch");
      if (ctx.mode === "host" && isMutatingContext(ctx) && pausedForTier.has("host_mutating")) specials.push("host_mutating");
    }
    const forcedPauseRule = ruleMatches.find((match) => match.decision === "pause");
    if (forcedPauseRule) specials.push(`rule:${forcedPauseRule.id}`);
    const needsPause = pausedClasses.length > 0 || specials.length > 0;

    // Approval cache lookup before pausing or invoking stage 2.
    const cached = lookupApproval(ctx.sessionId, signature);
    if (cached) {
      stats.cachedHits += 1;
      stats.allows += 1;
      return makeResult({
        decision: "allow",
        reason: "Approved action signature is cached for this session.",
        classes,
        primaryClass,
        signature,
        matchedSignals,
        matchedRules,
        stage: 1,
        cached: true,
      });
    }

    if (needsPause) {
      stats.pauses += 1;
      return makeResult({
        decision: "pause",
        reason: pauseReasonFor({
          tier,
          classes,
          pausedClasses,
          specials,
          ctx,
        }),
        classes,
        primaryClass,
        signature,
        matchedSignals,
        matchedRules,
        stage: 1,
        ...(appScoped ? { extra: { approvalScope: "session", appScoped: true } } : {}),
      });
    }

    // Stage 1 allows.
    if (tier === POLICY_TIERS.OFF || typeof stage2Reviewer !== "function") {
      stats.allows += 1;
      return makeResult({
        decision: "allow",
        reason: tier === POLICY_TIERS.OFF
          ? "Policy approval pauses are turned off."
          : "No consequential action class requires approval under the active policy tier.",
        classes,
        primaryClass,
        signature,
        matchedSignals,
        matchedRules,
        stage: 1,
      });
    }

    const base = { classes, primaryClass, signature, matchedSignals, matchedRules };
    return invokeStage2(ctx, base, tier);
  }

  return {
    getStrictness,
    setStrictness,
    evaluate,
    recordApproval,
    clearSession,
    getStats,
  };
}
