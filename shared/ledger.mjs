// Per-session resource ledger. One JSON record per session, written atomically
// so a crash or kill -9 never leaves a half-written record behind.
import fs from "node:fs";
import path from "node:path";

const DEFAULT_DIR = process.env.RIDEALONG_LEDGER_DIR || "/tmp/ridealong/ledger";
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const isRecord = (value) =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value) &&
  typeof value.id === "string" && value.id.length > 0 && (value.v === undefined || value.v === 1);

export function createLedgerStore({ dir = DEFAULT_DIR, fsModule = fs, onCorrupt: defaultOnCorrupt } = {}) {
  const fsm = fsModule || fs;
  const root = path.resolve(dir);
  let counter = 0;

  const invalidId = (id) => {
    const err = new Error(`Invalid session id: ${JSON.stringify(id)}`);
    err.code = "EINVAL";
    return err;
  };

  const filePath = (id) => {
    if (typeof id !== "string" || !ID_PATTERN.test(id)) throw invalidId(id);
    const file = path.resolve(root, `${id}.json`);
    if (path.dirname(file) !== root) throw invalidId(id);
    return file;
  };

  const ensureDir = () => {
    fsm.mkdirSync(root, { recursive: true, mode: 0o700 });
  };

  const write = (record) => {
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      throw new TypeError("Ledger record must be an object");
    }
    const file = filePath(record.id);
    ensureDir();
    const normalized = { ...record, v: 1 };
    const tmp = `${file}.${process.pid}.${++counter}.tmp`;
    let fd;
    try {
      fd = fsm.openSync(tmp, "w", 0o600);
      fsm.writeFileSync(fd, `${JSON.stringify(normalized)}\n`);
      if (typeof fsm.fsyncSync === "function") {
        try { fsm.fsyncSync(fd); } catch { /* best effort */ }
      }
      fsm.closeSync(fd);
      fd = undefined;
      fsm.renameSync(tmp, file);
    } catch (err) {
      if (fd !== undefined) {
        try { fsm.closeSync(fd); } catch { /* ignore */ }
      }
      try { fsm.unlinkSync(tmp); } catch { /* ignore */ }
      throw err;
    }
    return normalized;
  };

  const read = (id) => {
    const file = filePath(id);
    try {
      const raw = fsm.readFileSync(file, "utf8");
      const parsed = JSON.parse(raw);
      if (!isRecord(parsed)) return null;
      return parsed;
    } catch {
      return null;
    }
  };

  const patch = (id, updater) => {
    if (typeof updater !== "function") throw new TypeError("patch updater must be a function");
    const existing = read(id);
    if (!existing) return null;
    const draft = { ...existing };
    const result = updater(draft);
    const base = result && typeof result === "object" && !Array.isArray(result) ? result : draft;
    const next = { ...base, v: 1, id, updatedAt: Date.now() };
    write(next);
    return next;
  };

  const remove = (id) => {
    const file = filePath(id);
    fsm.rmSync(file, { force: true });
  };

  const list = (options = {}) => {
    const onCorrupt = typeof options === "function"
      ? options
      : (options?.onCorrupt || defaultOnCorrupt);
    let names;
    try {
      names = fsm.readdirSync(root);
    } catch {
      return [];
    }
    const records = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -".json".length);
      if (!ID_PATTERN.test(id)) continue;
      const full = path.join(root, name);
      let parsed = null;
      try {
        parsed = JSON.parse(fsm.readFileSync(full, "utf8"));
      } catch {
        parsed = null;
      }
      if (!isRecord(parsed) || parsed.id !== id) {
        if (onCorrupt) {
          try { onCorrupt(name, full); } catch { /* ignore reporter errors */ }
        }
        continue;
      }
      records.push(parsed);
    }
    return records;
  };

  const sweepStale = async ({ isLive = () => false, onReap } = {}) => {
    const reaped = [];
    for (const record of list()) {
      let live;
      try {
        live = await isLive(record);
      } catch {
        live = true;
      }
      if (live) continue;
      const result = onReap ? await onReap(record) : false;
      if (result) {
        remove(record.id);
        reaped.push(record.id);
      }
    }
    return reaped;
  };

  return { dir: root, filePath, write, read, patch, remove, list, sweepStale };
}
