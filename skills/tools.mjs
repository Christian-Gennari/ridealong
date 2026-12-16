// MCP tool schemas, handlers, resources, and instructions summary for skills.
import { makeError } from "./schema.mjs";

export const SKILL_TOOLS = Object.freeze([
  {
    name: "ridealong_skill_list",
    description: "List saved RideAlong Markdown skills with metadata, version etags, scripts and references.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "ridealong_skill_read",
    description: "Read a saved RideAlong skill by id, including its Markdown body and version etag.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "Skill id" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "ridealong_skill_write",
    description: "Create or update a RideAlong skill atomically. Pass expectedVersion from read to detect concurrent edits.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Skill id" },
        content: { type: "string", description: "Skill Markdown content, with optional frontmatter" },
        expectedVersion: { type: "string", description: "Optional version etag for optimistic concurrency" },
      },
      required: ["id", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "ridealong_skill_run",
    description: "Run a saved skill in a normal RideAlong session.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Skill id" },
        input: { type: "object", description: "Optional input passed to the skill session" },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "ridealong_routine_list",
    description: "List scheduled RideAlong routines with schedule, policy, and stored versions.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "ridealong_routine_save",
    description: "Create or update a scheduled RideAlong routine. Pass expectedVersion from read to detect concurrent edits.",
    inputSchema: {
      type: "object",
      properties: {
        routine: {
          type: "object",
          description: "Routine definition { id, name, skillId?, prompt?, schedule, mode, strictness, missedRunPolicy, enabled, notify }",
        },
        expectedVersion: { type: "string", description: "Optional version etag for optimistic concurrency" },
      },
      required: ["routine"],
      additionalProperties: false,
    },
  },
  {
    name: "ridealong_routine_run",
    description: "Run a scheduled RideAlong routine immediately.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "Routine id" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "ridealong_memory_list",
    description: "List RideAlong memory notes and session summaries.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "ridealong_memory_read",
    description: "Read a RideAlong memory note by key.",
    inputSchema: {
      type: "object",
      properties: { key: { type: "string", description: "Memory note key" } },
      required: ["key"],
      additionalProperties: false,
    },
  },
  {
    name: "ridealong_memory_write",
    description: "Write a plain Markdown RideAlong memory note. Existing notes are overwrite-checked under strict policies.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Memory note key" },
        content: { type: "string", description: "Markdown note content" },
      },
      required: ["key", "content"],
      additionalProperties: false,
    },
  },
]);

const SKILL_TOOL_NAMES = new Set(SKILL_TOOLS.map((tool) => tool.name));

export function isSkillTool(name) {
  return typeof name === "string" && SKILL_TOOL_NAMES.has(name);
}

export function createSkillToolHandler({ store, memory, scheduler, onRunSkill } = {}) {
  if (!store) throw makeError("store is required", "invalid_skill_tools");

  return async function handleSkillTool(name, args = {}) {
    if (!isSkillTool(name)) {
      throw makeError(`Unknown skill tool: ${String(name)}`, "unknown_tool", { name });
    }
    const input = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    switch (name) {
      case "ridealong_skill_list":
        return { skills: store.listSkills() };
      case "ridealong_skill_read":
        return store.readSkill(input.id);
      case "ridealong_skill_write": {
        const { id, content, expectedVersion } = input;
        return store.writeSkill(id, content, { expectedVersion });
      }
      case "ridealong_skill_run": {
        if (typeof onRunSkill !== "function") {
          throw makeError("Skill runner is not configured", "skill_runner_unavailable");
        }
        const skill = store.readSkill(input.id);
        const result = await onRunSkill({ id: input.id, input: input.input ?? {}, skill });
        return result ?? { ok: true };
      }
      case "ridealong_routine_list":
        return { routines: store.listRoutines() };
      case "ridealong_routine_save": {
        const { routine, expectedVersion } = input;
        return store.writeRoutine(routine, { expectedVersion });
      }
      case "ridealong_routine_run": {
        if (!scheduler || typeof scheduler.runNow !== "function") {
          throw makeError("Routine scheduler is not configured", "scheduler_unavailable");
        }
        return scheduler.runNow(input.id, { trigger: "manual" });
      }
      case "ridealong_memory_list": {
        if (!memory) throw makeError("Memory store is not configured", "memory_unavailable");
        return { notes: memory.listNotes() };
      }
      case "ridealong_memory_read": {
        if (!memory) throw makeError("Memory store is not configured", "memory_unavailable");
        const note = memory.readNote(input.key);
        if (!note) throw makeError(`Memory note not found: ${input.key}`, "not_found", { key: input.key });
        return note;
      }
      case "ridealong_memory_write": {
        if (!memory) throw makeError("Memory store is not configured", "memory_unavailable");
        return memory.writeNote(input.key, input.content, { agent: true });
      }
      default:
        throw makeError(`Unknown skill tool: ${String(name)}`, "unknown_tool", { name });
    }
  };
}

const RESOURCE_PREFIX = "ridealong://skill/";

export function listSkillResources(store) {
  return store.listSkills().map((skill) => ({
    uri: `${RESOURCE_PREFIX}${skill.id}`,
    name: skill.name || skill.id,
    description: skill.description || "",
    mimeType: "text/markdown",
  }));
}

export function readSkillResource(store, uri) {
  if (typeof uri !== "string" || !uri.startsWith(RESOURCE_PREFIX)) {
    throw makeError(`Invalid skill resource URI: ${String(uri)}`, "invalid_uri", { uri });
  }
  const rawId = uri.slice(RESOURCE_PREFIX.length).split(/[?#]/)[0];
  let id;
  try {
    id = decodeURIComponent(rawId);
  } catch {
    throw makeError(`Invalid skill resource URI: ${String(uri)}`, "invalid_uri", { uri });
  }
  const skill = store.readSkill(id);
  return {
    uri,
    mimeType: "text/markdown",
    text: skill.raw,
  };
}

export function formatSkillsSummaryForInstructions(store, { maxLength = 4000 } = {}) {
  let skills;
  try {
    skills = store.listSkills();
  } catch {
    skills = [];
  }
  if (!skills.length) return "No saved RideAlong skills.";
  const lines = ["Saved RideAlong skills (read or run with ridealong_skill_read / ridealong_skill_run):"];
  for (const skill of skills) {
    const desc = skill.description ? ` — ${skill.description.replace(/\s+/g, " ").slice(0, 140)}` : "";
    lines.push(`- ${skill.id}: ${skill.name}${desc}`);
  }
  const text = lines.join("\n");
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}
