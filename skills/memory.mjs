// Plain Markdown memory notes and timestamped session summaries.
import fs from "node:fs";
import path from "node:path";
import { makeError } from "./schema.mjs";
import { assertInsideRoot } from "./store.mjs";

const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function validateMemoryKey(key) {
  if (typeof key !== "string" || !KEY_PATTERN.test(key) || key.includes("..") || key.includes("/") || key.includes("\\") || key.includes("\0")) {
    throw makeError(`Invalid memory key: ${JSON.stringify(key)}`, "invalid_key");
  }
  return key;
}

function atomicWriteFile(file, content, mode = 0o600) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, "w", mode);
    fs.writeFileSync(fd, content);
    try { fs.fsyncSync(fd); } catch { /* best effort */ }
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

function statMtime(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

function noteTitle(key, content) {
  const heading = /^#\s+(.+)$/m.exec(content);
  return heading ? heading[1].trim() : key;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatLink(link) {
  if (typeof link === "string") return link;
  if (link && typeof link === "object") {
    const label = link.label || link.title || link.url || link.href || "";
    const url = link.url || link.href || "";
    if (label && url && label !== url) return `[${label}](${url})`;
    return url || label || "";
  }
  return String(link ?? "");
}

export function createMemoryStore({ memoryDir, policyEngine, mode = "container", now = () => Date.now() } = {}) {
  if (!memoryDir) throw makeError("memoryDir is required", "invalid_memory_store");
  const root = path.resolve(memoryDir);

  const notePath = (key) => {
    validateMemoryKey(key);
    const file = assertInsideRoot(root, path.join(root, `${key}.md`), "memory note path");
    if (path.dirname(file) !== root) {
      throw makeError(`Invalid memory key: ${JSON.stringify(key)}`, "invalid_key");
    }
    return file;
  };

  function listNotes() {
    let names;
    try {
      names = fs.readdirSync(root);
    } catch (err) {
      if (err && err.code === "ENOENT") return [];
      throw err;
    }
    const notes = [];
    for (const name of names) {
      if (!name.endsWith(".md")) continue;
      const key = name.slice(0, -".md".length);
      if (!KEY_PATTERN.test(key) || key.includes("..")) continue;
      const file = path.join(root, name);
      try {
        const stat = fs.statSync(file);
        if (!stat.isFile()) continue;
        const content = fs.readFileSync(file, "utf8");
        notes.push({
          key,
          title: noteTitle(key, content),
          size: stat.size,
          updatedAt: stat.mtimeMs,
        });
      } catch {
        // Skip unreadable notes.
      }
    }
    notes.sort((a, b) => a.key.localeCompare(b.key));
    return notes;
  }

  function readNote(key) {
    const file = notePath(key);
    try {
      const content = fs.readFileSync(file, "utf8");
      return { key, content, updatedAt: statMtime(file) };
    } catch (err) {
      if (err && err.code === "ENOENT") return null;
      throw err;
    }
  }

  async function writeNote(key, content, { sessionId, agent = false } = {}) {
    if (typeof content !== "string") {
      throw makeError("Memory note content must be a string", "invalid_note");
    }
    const file = notePath(key);
    const exists = fs.existsSync(file);
    if (agent === true && exists && policyEngine && typeof policyEngine.evaluate === "function") {
      const decision = await policyEngine.evaluate({
        tool: "ridealong_memory_write",
        action: "overwrite",
        args: { path: file, key, overwrite: true },
        sessionId: sessionId || "",
        mode,
        app: "memory",
        isMutating: true,
      });
      if (decision && decision.decision === "pause") {
        throw makeError(
          decision.reason || `Overwriting memory note "${key}" requires approval.`,
          "policy_paused",
          { decision: decision.decision, reason: decision.reason, classes: decision.classes, key },
        );
      }
      if (decision && decision.decision === "deny") {
        throw makeError(
          decision.reason || `Writing memory note "${key}" was denied by policy.`,
          "policy_denied",
          { decision: decision.decision, reason: decision.reason, classes: decision.classes, key },
        );
      }
    }
    atomicWriteFile(file, content);
    return readNote(key);
  }

  function deleteNote(key) {
    const file = notePath(key);
    let existed = false;
    try {
      existed = fs.statSync(file).isFile();
    } catch {
      existed = false;
    }
    if (existed) fs.rmSync(file, { force: true });
    return existed;
  }

  function appendSessionSummary({ sessionId = "", label = "", summary = "", links = [], timestamp = now() } = {}) {
    const ts = Number.isFinite(Number(timestamp)) ? Number(timestamp) : now();
    const date = new Date(ts);
    const dayKey = `sessions-${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
    const file = notePath(dayKey);
    let existing = "";
    try {
      existing = fs.readFileSync(file, "utf8");
    } catch {
      existing = "";
    }
    if (!existing.trim()) {
      existing = `# Session summaries ${dayKey.slice("sessions-".length)}\n`;
    }
    const time = `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}:${pad2(date.getUTCSeconds())} UTC`;
    let heading = time;
    if (label) heading += ` — ${String(label)}`;
    if (sessionId) heading += ` (${sessionId})`;
    const blockLines = [
      "",
      `## ${heading}`,
      "",
      String(summary ?? "").trim(),
    ];
    const linkLines = (Array.isArray(links) ? links : [links])
      .map(formatLink)
      .filter(Boolean);
    if (linkLines.length > 0) {
      blockLines.push("", "Links:");
      for (const link of linkLines) blockLines.push(`- ${link}`);
    }
    blockLines.push("");
    const next = `${existing.replace(/\s+$/, "")}\n${blockLines.join("\n")}`;
    atomicWriteFile(file, next.endsWith("\n") ? next : `${next}\n`);
    return { ...readNote(dayKey), key: dayKey };
  }

  return {
    memoryDir: root,
    listNotes,
    readNote,
    writeNote,
    deleteNote,
    appendSessionSummary,
  };
}
