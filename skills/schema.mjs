// Skill, routine, and schedule schema validation for RideAlong Phase 5.
import { isValidStrictness } from "../shared/policy.mjs";

export const SKILL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const ROUTINE_MODES = Object.freeze(["container", "host"]);
export const MISSED_RUN_POLICIES = Object.freeze(["skip", "run_once"]);

export function makeError(message, code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

export function validateId(id, label = "id") {
  if (typeof id !== "string" || !SKILL_ID_PATTERN.test(id)) {
    throw makeError(`Invalid ${label}: ${JSON.stringify(id)}`, "invalid_id", { label });
  }
  // Reject traversal tricks even if a future pattern widens.
  if (id.includes("..") || id.includes("/") || id.includes("\\") || id.includes("\0") || id !== id.toLowerCase()) {
    throw makeError(`Invalid ${label}: ${JSON.stringify(id)}`, "invalid_id", { label });
  }
  return id;
}

export function isValidId(id) {
  try {
    validateId(id);
    return true;
  } catch {
    return false;
  }
}

function normalizeTags(value) {
  if (Array.isArray(value)) {
    return [...new Set(value.map((tag) => String(tag).trim()).filter(Boolean))];
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];
    const inner = trimmed.startsWith("[") && trimmed.endsWith("]")
      ? trimmed.slice(1, -1)
      : trimmed;
    return [...new Set(inner.split(",").map((tag) => tag.trim().replace(/^["']|["']$/g, "")).filter(Boolean))];
  }
  return [];
}

function stripQuotes(value) {
  const trimmed = String(value ?? "").trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function singleLine(value) {
  return String(value ?? "").replace(/\r?\n/g, " ").trim();
}

function parseFrontmatterBlock(text) {
  const meta = {};
  let currentListKey = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const listMatch = /^\s*-\s+(.*)$/.exec(line);
    if (listMatch && currentListKey) {
      if (!Array.isArray(meta[currentListKey])) meta[currentListKey] = [];
      meta[currentListKey].push(stripQuotes(listMatch[1]));
      continue;
    }
    currentListKey = null;
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const rawValue = line.slice(idx + 1).trim();
    if (!rawValue) {
      meta[key] = [];
      currentListKey = key;
      continue;
    }
    meta[key] = stripQuotes(rawValue);
  }
  return meta;
}

function deriveNameAndDescription(body) {
  let name = "";
  let description = "";
  const lines = body.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!name) {
      const heading = /^#{1,6}\s+(.+)$/.exec(line);
      if (heading) {
        name = heading[1].trim();
        continue;
      }
    }
    if (line && !line.startsWith("#")) {
      description = line.trim();
      break;
    }
  }
  return { name, description };
}

export function parseSkillMarkdown(raw) {
  if (typeof raw !== "string") {
    throw makeError("Skill content must be a string", "invalid_skill");
  }
  if (raw.includes("\0")) {
    throw makeError("Skill content must not contain NUL bytes", "invalid_skill");
  }
  let frontmatter = "";
  let body = raw;
  const openMatch = /^---[ \t]*\r?\n/.exec(raw);
  if (openMatch) {
    const rest = raw.slice(openMatch[0].length);
    const closeRe = /(^|\r?\n)---[ \t]*(?:\r?\n|$)/;
    const closeMatch = closeRe.exec(rest);
    if (closeMatch) {
      frontmatter = rest.slice(0, closeMatch.index);
      body = rest.slice(closeMatch.index + closeMatch[0].length);
    }
  }
  const meta = frontmatter ? parseFrontmatterBlock(frontmatter) : {};
  const derived = deriveNameAndDescription(body);

  const name = singleLine(meta.name) || derived.name || "Untitled Skill";
  const description = singleLine(meta.description) || derived.description || "";
  const tags = normalizeTags(meta.tags);
  const strictness = meta.strictness !== undefined && meta.strictness !== ""
    ? String(meta.strictness).trim()
    : "standard";
  if (!isValidStrictness(strictness)) {
    throw makeError(`Invalid skill strictness: ${JSON.stringify(strictness)}`, "invalid_skill");
  }
  const mode = meta.mode !== undefined && meta.mode !== ""
    ? String(meta.mode).trim()
    : "container";
  if (!ROUTINE_MODES.includes(mode)) {
    throw makeError(`Invalid skill mode: ${JSON.stringify(mode)}`, "invalid_skill");
  }
  return {
    name,
    description,
    tags,
    strictness,
    mode,
    body: body.replace(/^\r?\n+/, "").replace(/\s+$/, ""),
  };
}

export function formatSkillMarkdown({ name, description = "", tags = [], strictness = "standard", mode = "container", body = "" } = {}) {
  const cleanName = singleLine(name);
  if (!cleanName) throw makeError("Skill name is required", "invalid_skill");
  const cleanDescription = singleLine(description);
  if (!isValidStrictness(strictness)) {
    throw makeError(`Invalid skill strictness: ${JSON.stringify(strictness)}`, "invalid_skill");
  }
  if (!ROUTINE_MODES.includes(mode)) {
    throw makeError(`Invalid skill mode: ${JSON.stringify(mode)}`, "invalid_skill");
  }
  const tagList = normalizeTags(tags);
  const lines = [
    "---",
    `name: ${cleanName}`,
    `description: ${cleanDescription}`,
    `tags: [${tagList.join(", ")}]`,
    `strictness: ${strictness}`,
    `mode: ${mode}`,
    "---",
    "",
    String(body ?? "").replace(/^\r?\n+/, "").replace(/\s+$/, ""),
    "",
  ];
  return lines.join("\n");
}

const CRON_ALIASES = Object.freeze({
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@weekly": "0 0 * * 0",
});

const MONTH_NAMES = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

const DOW_NAMES = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

function parseCronValue(token, min, max, names) {
  const lower = token.trim().toLowerCase();
  if (names && Object.prototype.hasOwnProperty.call(names, lower)) {
    return names[lower];
  }
  if (!/^\d+$/.test(lower)) {
    throw makeError(`Invalid cron value: ${JSON.stringify(token)}`, "invalid_schedule");
  }
  const value = Number(lower);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw makeError(`Cron value out of range: ${JSON.stringify(token)}`, "invalid_schedule");
  }
  return value;
}

function buildCronField(field, min, max, names) {
  const raw = field.trim();
  if (!raw) throw makeError("Empty cron field", "invalid_schedule");
  const values = new Set();
  if (raw === "*") {
    for (let i = min; i <= max; i += 1) values.add(i);
    return { any: true, values };
  }
  for (const part of raw.split(",")) {
    const piece = part.trim();
    if (!piece) throw makeError(`Invalid cron field: ${JSON.stringify(field)}`, "invalid_schedule");
    let rangePart = piece;
    let step = 1;
    if (piece.includes("/")) {
      const [rangeText, stepText] = piece.split("/");
      if (!/^\d+$/.test(stepText) || Number(stepText) < 1) {
        throw makeError(`Invalid cron step: ${JSON.stringify(part)}`, "invalid_schedule");
      }
      step = Number(stepText);
      rangePart = rangeText;
    }
    let start;
    let end;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const [a, b] = rangePart.split("-");
      start = parseCronValue(a, min, max, names);
      end = parseCronValue(b, min, max, names);
      if (end < start) throw makeError(`Invalid cron range: ${JSON.stringify(part)}`, "invalid_schedule");
    } else {
      start = parseCronValue(rangePart, min, max, names);
      end = piece.includes("/") ? max : start;
    }
    for (let v = start; v <= end; v += step) values.add(v);
  }
  if (values.size === 0) throw makeError(`Cron field matches nothing: ${JSON.stringify(field)}`, "invalid_schedule");
  return { any: false, values };
}

export function parseSchedule(expr) {
  if (typeof expr !== "string" || !expr.trim()) {
    throw makeError("Schedule is required", "invalid_schedule");
  }
  const trimmed = expr.trim();
  if (Object.prototype.hasOwnProperty.call(CRON_ALIASES, trimmed)) {
    return parseSchedule(CRON_ALIASES[trimmed]);
  }
  const everyMatch = /^every\s+(\d+)\s*([mh])$/i.exec(trimmed);
  if (everyMatch) {
    const amount = Number(everyMatch[1]);
    if (!Number.isInteger(amount) || amount < 1) {
      throw makeError(`Invalid interval schedule: ${JSON.stringify(expr)}`, "invalid_schedule");
    }
    const unit = everyMatch[2].toLowerCase();
    const minutes = unit === "h" ? amount * 60 : amount;
    return { kind: "interval", minutes };
  }
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    throw makeError(`Invalid cron schedule: ${JSON.stringify(expr)}`, "invalid_schedule");
  }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields;
  return {
    kind: "cron",
    minute: buildCronField(minute, 0, 59),
    hour: buildCronField(hour, 0, 23),
    dayOfMonth: buildCronField(dayOfMonth, 1, 31),
    month: buildCronField(month, 1, 12, MONTH_NAMES),
    dayOfWeek: buildCronField(dayOfWeek, 0, 7, DOW_NAMES),
  };
}

export function isValidSchedule(expr) {
  try {
    parseSchedule(expr);
    return true;
  } catch {
    return false;
  }
}

function dowMatches(field, date) {
  const dow = date.getDay();
  return field.values.has(dow) || (dow === 0 && field.values.has(7));
}

export function matchesCron(expr, date = new Date()) {
  let schedule;
  try {
    schedule = parseSchedule(expr);
  } catch {
    return false;
  }
  const when = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(when.getTime())) return false;
  if (schedule.kind === "interval") {
    const minuteIndex = Math.floor(when.getTime() / 60_000);
    return minuteIndex % schedule.minutes === 0;
  }
  if (!schedule.minute.values.has(when.getMinutes())) return false;
  if (!schedule.hour.values.has(when.getHours())) return false;
  if (!schedule.month.values.has(when.getMonth() + 1)) return false;
  const domMatch = schedule.dayOfMonth.values.has(when.getDate());
  const dowMatch = dowMatches(schedule.dayOfWeek, when);
  if (schedule.dayOfMonth.any && schedule.dayOfWeek.any) return true;
  if (schedule.dayOfMonth.any) return dowMatch;
  if (schedule.dayOfWeek.any) return domMatch;
  return domMatch || dowMatch;
}

export function nextRunAt(expr, fromDate = new Date()) {
  const schedule = parseSchedule(expr);
  const from = fromDate instanceof Date ? fromDate : new Date(fromDate);
  if (Number.isNaN(from.getTime())) throw makeError("Invalid from date", "invalid_date");
  if (schedule.kind === "interval") {
    let minuteIndex = Math.floor(from.getTime() / 60_000) + 1;
    while (minuteIndex % schedule.minutes !== 0) minuteIndex += 1;
    return new Date(minuteIndex * 60_000);
  }
  // Start from the next whole minute strictly after `from`.
  let cursor = new Date(from.getTime());
  cursor.setSeconds(0, 0);
  cursor = new Date(cursor.getTime() + 60_000);
  const maxIterations = 60 * 24 * 366 * 5; // five years
  for (let i = 0; i < maxIterations; i += 1) {
    if (!schedule.month.values.has(cursor.getMonth() + 1)) {
      cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1, 0, 0, 0, 0);
      continue;
    }
    const domMatch = schedule.dayOfMonth.values.has(cursor.getDate());
    const dowMatch = dowMatches(schedule.dayOfWeek, cursor);
    const dayOk = (schedule.dayOfMonth.any && schedule.dayOfWeek.any)
      ? true
      : schedule.dayOfMonth.any
        ? dowMatch
        : schedule.dayOfWeek.any
          ? domMatch
          : (domMatch || dowMatch);
    if (!dayOk) {
      cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + 1, 0, 0, 0, 0);
      continue;
    }
    if (!schedule.hour.values.has(cursor.getHours())) {
      cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate(), cursor.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!schedule.minute.values.has(cursor.getMinutes())) {
      cursor = new Date(cursor.getTime() + 60_000);
      continue;
    }
    return cursor;
  }
  throw makeError(`No next run found for schedule: ${JSON.stringify(expr)}`, "invalid_schedule");
}

export function validateRoutine(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw makeError("Routine must be an object", "invalid_routine");
  }
  const id = validateId(raw.id, "routine id");
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name) throw makeError("Routine name is required", "invalid_routine");
  if (name.length > 200) throw makeError("Routine name is too long", "invalid_routine");

  let skillId;
  if (raw.skillId !== undefined && raw.skillId !== null && raw.skillId !== "") {
    skillId = validateId(raw.skillId, "routine skillId");
  }
  let prompt;
  if (raw.prompt !== undefined && raw.prompt !== null && String(raw.prompt).trim() !== "") {
    if (typeof raw.prompt !== "string") throw makeError("Routine prompt must be a string", "invalid_routine");
    prompt = raw.prompt.trim();
  }
  if (!skillId && !prompt) {
    throw makeError("Routine must include a skillId or prompt", "invalid_routine");
  }
  if (!isValidSchedule(raw.schedule)) {
    throw makeError(`Invalid routine schedule: ${JSON.stringify(raw.schedule)}`, "invalid_schedule");
  }
  const mode = raw.mode === undefined ? "container" : raw.mode;
  if (!ROUTINE_MODES.includes(mode)) {
    throw makeError(`Invalid routine mode: ${JSON.stringify(raw.mode)}`, "invalid_routine");
  }
  const strictness = raw.strictness === undefined ? "standard" : raw.strictness;
  if (!isValidStrictness(strictness)) {
    throw makeError(`Invalid routine strictness: ${JSON.stringify(raw.strictness)}`, "invalid_routine");
  }
  const missedRunPolicy = raw.missedRunPolicy === undefined ? "skip" : raw.missedRunPolicy;
  if (!MISSED_RUN_POLICIES.includes(missedRunPolicy)) {
    throw makeError(`Invalid missedRunPolicy: ${JSON.stringify(raw.missedRunPolicy)}`, "invalid_routine");
  }
  const enabled = raw.enabled === undefined ? true : raw.enabled;
  if (typeof enabled !== "boolean") {
    throw makeError("Routine enabled must be a boolean", "invalid_routine");
  }
  const notify = raw.notify === undefined ? true : raw.notify;
  if (typeof notify !== "boolean") {
    throw makeError("Routine notify must be a boolean", "invalid_routine");
  }
  const routine = {
    id,
    name,
    schedule: raw.schedule.trim(),
    mode,
    strictness,
    missedRunPolicy,
    enabled,
    notify,
  };
  if (skillId) routine.skillId = skillId;
  if (prompt) routine.prompt = prompt;
  return routine;
}
