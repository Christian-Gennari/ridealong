// Versioned, atomic storage for local Markdown skills and JSON routines.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  formatSkillMarkdown,
  makeError,
  parseSkillMarkdown,
  validateId,
  validateRoutine,
} from "./schema.mjs";

export function resolveSkillPaths({ mode = "container", rootDir, env = process.env } = {}) {
  if (rootDir !== undefined && rootDir !== null && String(rootDir).trim() !== "") {
    const root = path.resolve(String(rootDir));
    const routinesDir = path.join(root, "routines");
    return {
      rootDir: root,
      skillsDir: path.join(root, "skills"),
      routinesDir,
      memoryDir: path.join(root, "memory"),
      stateFile: path.join(routinesDir, "state.json"),
      lockFile: path.join(routinesDir, "scheduler.lock"),
    };
  }
  if (mode === "host") {
    const configHome = (typeof env.XDG_CONFIG_HOME === "string" && env.XDG_CONFIG_HOME.trim())
      || path.join(os.homedir(), ".config");
    const stateHome = (typeof env.XDG_STATE_HOME === "string" && env.XDG_STATE_HOME.trim())
      || path.join(os.homedir(), ".local", "state");
    const configDir = path.join(configHome, "ridealong");
    const routinesDir = path.join(configDir, "routines");
    return {
      rootDir: configDir,
      skillsDir: path.join(configDir, "skills"),
      routinesDir,
      memoryDir: path.join(stateHome, "ridealong", "memory"),
      stateFile: path.join(routinesDir, "state.json"),
      lockFile: path.join(routinesDir, "scheduler.lock"),
    };
  }
  const profile = (typeof env.RIDEALONG_PROFILE_DIR === "string" && env.RIDEALONG_PROFILE_DIR.trim())
    || "/profile/ridealong";
  const routinesDir = path.join(profile, "routines");
  return {
    rootDir: profile,
    skillsDir: path.join(profile, "skills"),
    routinesDir,
    memoryDir: path.join(profile, "memory"),
    stateFile: path.join(routinesDir, "state.json"),
    lockFile: path.join(routinesDir, "scheduler.lock"),
  };
}

export function assertInsideRoot(root, target, label = "path") {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    throw makeError(`${label} escapes configured root`, "path_traversal", { root: resolvedRoot, target: resolvedTarget });
  }
  return resolvedTarget;
}

function sha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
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

function readIfExists(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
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

function listSubdirFiles(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      for (const nested of listSubdirFiles(path.join(dir, entry.name))) {
        out.push(`${entry.name}/${nested}`);
      }
    } else if (entry.isFile()) {
      out.push(entry.name);
    }
  }
  return out.sort();
}

function collectSkillExtras(skillDir) {
  const scripts = listSubdirFiles(path.join(skillDir, "scripts"));
  const references = listSubdirFiles(path.join(skillDir, "references"));
  return { scripts, references };
}

export function createSkillStore(options = {}) {
  const paths = options.paths && typeof options.paths === "object"
    ? { ...resolveSkillPaths(options), ...options.paths }
    : resolveSkillPaths(options);
  const skillsDir = path.resolve(paths.skillsDir);
  const routinesDir = path.resolve(paths.routinesDir);
  const memoryDir = path.resolve(paths.memoryDir);
  const stateFile = path.resolve(paths.stateFile);
  const lockFile = path.resolve(paths.lockFile);

  const skillDirPath = (id) => {
    validateId(id, "skill id");
    const dir = assertInsideRoot(skillsDir, path.join(skillsDir, id), "skill path");
    if (path.dirname(dir) !== skillsDir) {
      throw makeError(`Invalid skill id: ${JSON.stringify(id)}`, "invalid_id");
    }
    return dir;
  };
  const skillFilePath = (id) => path.join(skillDirPath(id), "SKILL.md");

  const routineFilePath = (id) => {
    validateId(id, "routine id");
    const file = assertInsideRoot(routinesDir, path.join(routinesDir, `${id}.json`), "routine path");
    if (path.dirname(file) !== routinesDir) {
      throw makeError(`Invalid routine id: ${JSON.stringify(id)}`, "invalid_id");
    }
    return file;
  };

  function readSkillFile(id) {
    const file = skillFilePath(id);
    const raw = readIfExists(file);
    if (raw === null) return null;
    const parsed = parseSkillMarkdown(raw);
    const extras = collectSkillExtras(skillDirPath(id));
    return {
      id,
      ...parsed,
      raw,
      updatedAt: statMtime(file),
      version: sha256(raw),
      ...extras,
    };
  }

  function listSkills() {
    let entries;
    try {
      entries = fs.readdirSync(skillsDir, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === "ENOENT") return [];
      throw err;
    }
    const out = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const id = entry.name;
      try {
        validateId(id, "skill id");
        const skill = readSkillFile(id);
        if (!skill) continue;
        out.push({
          id: skill.id,
          name: skill.name,
          description: skill.description,
          tags: skill.tags,
          strictness: skill.strictness,
          mode: skill.mode,
          updatedAt: skill.updatedAt,
          version: skill.version,
          path: skillFilePath(id),
          scripts: skill.scripts,
          references: skill.references,
        });
      } catch {
        // Skip corrupt or invalid skill directories instead of failing the list.
      }
    }
    out.sort((a, b) => a.id.localeCompare(b.id));
    return out;
  }

  function readSkill(id) {
    const skill = readSkillFile(id);
    if (!skill) throw makeError(`Skill not found: ${id}`, "not_found", { id });
    return skill;
  }

  function writeSkill(id, contentOrObj, { expectedVersion } = {}) {
    const file = skillFilePath(id);
    let content;
    if (typeof contentOrObj === "string") {
      if (!contentOrObj.trim()) throw makeError("Skill content is empty", "invalid_skill");
      // Validate parseability before writing.
      parseSkillMarkdown(contentOrObj);
      content = contentOrObj.endsWith("\n") ? contentOrObj : `${contentOrObj}\n`;
    } else if (contentOrObj && typeof contentOrObj === "object" && !Array.isArray(contentOrObj)) {
      content = formatSkillMarkdown(contentOrObj);
      parseSkillMarkdown(content);
    } else {
      throw makeError("Skill content must be a string or object", "invalid_skill");
    }

    const existingRaw = readIfExists(file);
    const currentVersion = existingRaw === null ? null : sha256(existingRaw);
    if (expectedVersion !== undefined && expectedVersion !== null) {
      if (currentVersion === null || expectedVersion !== currentVersion) {
        throw makeError(
          `Skill "${id}" version conflict`,
          "version_conflict",
          { id, expectedVersion, currentVersion },
        );
      }
    }

    fs.mkdirSync(skillDirPath(id), { recursive: true, mode: 0o700 });
    atomicWriteFile(file, content);
    return readSkillFile(id);
  }

  function deleteSkill(id) {
    const dir = skillDirPath(id);
    let existed = false;
    try {
      existed = fs.statSync(dir).isDirectory();
    } catch {
      existed = false;
    }
    if (existed) fs.rmSync(dir, { recursive: true, force: true });
    return existed;
  }

  function readRoutineFile(id) {
    const file = routineFilePath(id);
    const raw = readIfExists(file);
    if (raw === null) return null;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw makeError(`Routine JSON is corrupt: ${id}`, "invalid_routine", { id });
    }
    const routine = validateRoutine(parsed);
    if (routine.id !== id) {
      throw makeError(`Routine id mismatch for ${id}`, "invalid_routine", { id });
    }
    return {
      ...routine,
      version: sha256(raw),
      updatedAt: statMtime(file),
    };
  }

  function listRoutines() {
    let names;
    try {
      names = fs.readdirSync(routinesDir);
    } catch (err) {
      if (err && err.code === "ENOENT") return [];
      throw err;
    }
    const out = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -".json".length);
      if (id === "state") continue;
      try {
        validateId(id, "routine id");
        const routine = readRoutineFile(id);
        if (routine) out.push(routine);
      } catch {
        // Skip corrupt routine files.
      }
    }
    out.sort((a, b) => a.id.localeCompare(b.id));
    return out;
  }

  function readRoutine(id) {
    const routine = readRoutineFile(id);
    if (!routine) throw makeError(`Routine not found: ${id}`, "not_found", { id });
    return routine;
  }

  function writeRoutine(routine, { expectedVersion } = {}) {
    const normalized = validateRoutine(routine);
    const file = routineFilePath(normalized.id);
    const existingRaw = readIfExists(file);
    const currentVersion = existingRaw === null ? null : sha256(existingRaw);
    if (expectedVersion !== undefined && expectedVersion !== null) {
      if (currentVersion === null || expectedVersion !== currentVersion) {
        throw makeError(
          `Routine "${normalized.id}" version conflict`,
          "version_conflict",
          { id: normalized.id, expectedVersion, currentVersion },
        );
      }
    }
    const content = `${JSON.stringify(normalized, null, 2)}\n`;
    atomicWriteFile(file, content);
    return readRoutine(normalized.id);
  }

  function deleteRoutine(id) {
    const file = routineFilePath(id);
    let existed = false;
    try {
      existed = fs.statSync(file).isFile();
    } catch {
      existed = false;
    }
    if (existed) fs.rmSync(file, { force: true });
    return existed;
  }

  return {
    paths: {
      rootDir: paths.rootDir,
      skillsDir,
      routinesDir,
      memoryDir,
      stateFile,
      lockFile,
    },
    skillsDir,
    routinesDir,
    memoryDir,
    stateFile,
    lockFile,
    listSkills,
    readSkill,
    writeSkill,
    deleteSkill,
    listRoutines,
    readRoutine,
    writeRoutine,
    deleteRoutine,
  };
}
