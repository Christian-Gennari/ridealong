// Phase 5 Track 5A tests: skills, memory, routines scheduler, and MCP tools.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPolicyEngine } from "../../shared/policy.mjs";
import {
  formatSkillMarkdown,
  isValidSchedule,
  matchesCron,
  nextRunAt,
  parseSkillMarkdown,
  validateId,
  validateRoutine,
} from "../schema.mjs";
import { createSkillStore, resolveSkillPaths } from "../store.mjs";
import { createMemoryStore } from "../memory.mjs";
import { createRoutineScheduler } from "../scheduler.mjs";
import {
  SKILL_TOOLS,
  createSkillToolHandler,
  formatSkillsSummaryForInstructions,
  isSkillTool,
  listSkillResources,
  readSkillResource,
} from "../tools.mjs";

const tempDir = (t, prefix = "ridealong-skills-") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const silentLogger = { error() {}, warn() {}, info() {}, log() {} };

test("schema: validateId accepts safe ids and rejects traversal tricks", () => {
  assert.equal(validateId("daily-report"), "daily-report");
  assert.equal(validateId("a.b_c-1"), "a.b_c-1");
  for (const bad of ["../evil", "/etc/passwd", "foo/bar", "foo\\bar", "UPPER", "a..b", ".hidden", "-dash", "", "a\0b", "a".repeat(65), "foo bar"]) {
    assert.throws(() => validateId(bad), (err) => err.code === "invalid_id", `expected ${JSON.stringify(bad)} to be rejected`);
  }
});

test("schema: parseSkillMarkdown supports frontmatter and plain Markdown", () => {
  const plain = "## Notes\n\nUse the desktop tool safely.\n";
  const parsedPlain = parseSkillMarkdown(plain);
  assert.equal(parsedPlain.name, "Notes");
  assert.equal(parsedPlain.description, "Use the desktop tool safely.");
  assert.deepEqual(parsedPlain.tags, []);
  assert.equal(parsedPlain.strictness, "standard");
  assert.equal(parsedPlain.mode, "container");

  const plainH1 = "# Morning Triage\n\nCheck email and calendar.\n";
  const parsedH1 = parseSkillMarkdown(plainH1);
  assert.equal(parsedH1.name, "Morning Triage");
  assert.equal(parsedH1.description, "Check email and calendar.");

  const withFrontmatter = `---
name: Inbox Zero
description: Triage inbox with care
tags: [email, daily]
strictness: careful
mode: host
---

# Steps
1. Open inbox
`;
  const parsed = parseSkillMarkdown(withFrontmatter);
  assert.equal(parsed.name, "Inbox Zero");
  assert.equal(parsed.description, "Triage inbox with care");
  assert.deepEqual(parsed.tags, ["email", "daily"]);
  assert.equal(parsed.strictness, "careful");
  assert.equal(parsed.mode, "host");
  assert.match(parsed.body, /1\. Open inbox/);

  const formatted = formatSkillMarkdown({
    name: "Round Trip",
    description: "Goes both ways",
    tags: ["a", "b"],
    strictness: "strict",
    mode: "container",
    body: "# Round Trip\n\nDo the thing.\n",
  });
  const reparsed = parseSkillMarkdown(formatted);
  assert.equal(reparsed.name, "Round Trip");
  assert.equal(reparsed.description, "Goes both ways");
  assert.deepEqual(reparsed.tags, ["a", "b"]);
  assert.equal(reparsed.strictness, "strict");
  assert.equal(reparsed.mode, "container");
  assert.match(reparsed.body, /Do the thing\./);
});

test("schema: validateRoutine requires skillId or prompt and valid fields", () => {
  const routine = validateRoutine({
    id: "morning-check",
    name: "Morning Check",
    skillId: "daily-report",
    schedule: "@daily",
    mode: "container",
    strictness: "careful",
    missedRunPolicy: "run_once",
    enabled: true,
    notify: false,
  });
  assert.equal(routine.skillId, "daily-report");
  assert.equal(routine.missedRunPolicy, "run_once");

  const promptRoutine = validateRoutine({
    id: "prompt-check",
    name: "Prompt Check",
    prompt: "Summarize today's calendar",
    schedule: "*/15 * * * *",
    mode: "host",
    strictness: "strict",
    missedRunPolicy: "skip",
    enabled: false,
    notify: true,
  });
  assert.equal(promptRoutine.prompt, "Summarize today's calendar");

  assert.throws(() => validateRoutine({ id: "x", name: "X", schedule: "@daily", mode: "container", strictness: "standard", missedRunPolicy: "skip", enabled: true, notify: true }), (err) => err.code === "invalid_routine");
  assert.throws(() => validateRoutine({ id: "x", name: "X", prompt: "p", schedule: "not a cron", mode: "container", strictness: "standard", missedRunPolicy: "skip", enabled: true, notify: true }), (err) => err.code === "invalid_schedule");
  assert.throws(() => validateRoutine({ id: "../x", name: "X", prompt: "p", schedule: "@daily", mode: "container", strictness: "standard", missedRunPolicy: "skip", enabled: true, notify: true }), (err) => err.code === "invalid_id");
  assert.throws(() => validateRoutine({ id: "x", name: "X", prompt: "p", schedule: "@daily", mode: "weird", strictness: "standard", missedRunPolicy: "skip", enabled: true, notify: true }), (err) => err.code === "invalid_routine");
});

test("schema: schedule validation, matching, and nextRunAt with deterministic clock", () => {
  for (const valid of ["0 * * * *", "*/15 * * * *", "0 9 * * 1-5", "30 8,20 * * *", "@hourly", "@daily", "@weekly", "every 5m", "every 2h"]) {
    assert.equal(isValidSchedule(valid), true, `${valid} should be valid`);
  }
  for (const invalid of ["", "* * * *", "60 * * * *", "* 24 * * *", "every 0m", "every 5s", "nonsense", "1-0 * * * *"]) {
    assert.equal(isValidSchedule(invalid), false, `${invalid} should be invalid`);
  }

  const tenFifteen = new Date(2026, 0, 1, 10, 15, 30, 0);
  assert.equal(matchesCron("*/15 * * * *", tenFifteen), true);
  assert.equal(matchesCron("*/15 * * * *", new Date(2026, 0, 1, 10, 16, 0)), false);
  assert.equal(matchesCron("0 9 * * 1-5", new Date(2026, 0, 2, 9, 0, 0)), true); // Friday Jan 2 2026
  assert.equal(matchesCron("0 9 * * 1-5", new Date(2026, 0, 4, 9, 0, 0)), false); // Sunday

  const base = new Date(2026, 0, 1, 10, 7, 30);
  assert.equal(nextRunAt("*/15 * * * *", base).getTime(), new Date(2026, 0, 1, 10, 15, 0).getTime());
  assert.equal(nextRunAt("@hourly", base).getTime(), new Date(2026, 0, 1, 11, 0, 0).getTime());
  assert.equal(nextRunAt("@daily", new Date(2026, 0, 1, 0, 0, 0)).getTime(), new Date(2026, 0, 2, 0, 0, 0).getTime());
  assert.equal(nextRunAt("@weekly", new Date(2026, 0, 1, 12, 0, 0)).getTime(), new Date(2026, 0, 4, 0, 0, 0).getTime());
  assert.equal(nextRunAt("every 5m", base).getTime(), new Date(2026, 0, 1, 10, 10, 0).getTime());
  const twoHour = nextRunAt("every 2h", new Date(2026, 0, 1, 10, 30, 0));
  assert.equal(twoHour.getMinutes(), 0);
  assert.equal(twoHour.getTime() % (120 * 60_000), 0);
});

test("store: resolveSkillPaths container, host, and rootDir overrides", () => {
  const rootPaths = resolveSkillPaths({ rootDir: "/tmp/custom-root" });
  assert.equal(rootPaths.skillsDir, "/tmp/custom-root/skills");
  assert.equal(rootPaths.routinesDir, "/tmp/custom-root/routines");
  assert.equal(rootPaths.memoryDir, "/tmp/custom-root/memory");
  assert.equal(rootPaths.stateFile, "/tmp/custom-root/routines/state.json");
  assert.equal(rootPaths.lockFile, "/tmp/custom-root/routines/scheduler.lock");

  const containerPaths = resolveSkillPaths({ mode: "container", env: {} });
  assert.equal(containerPaths.skillsDir, "/profile/ridealong/skills");
  assert.equal(containerPaths.routinesDir, "/profile/ridealong/routines");
  assert.equal(containerPaths.memoryDir, "/profile/ridealong/memory");

  const hostPaths = resolveSkillPaths({ mode: "host", env: { XDG_CONFIG_HOME: "/home/u/.config-x", XDG_STATE_HOME: "/home/u/.state-x" } });
  assert.equal(hostPaths.skillsDir, "/home/u/.config-x/ridealong/skills");
  assert.equal(hostPaths.routinesDir, "/home/u/.config-x/ridealong/routines");
  assert.equal(hostPaths.memoryDir, "/home/u/.state-x/ridealong/memory");
  assert.equal(hostPaths.stateFile, "/home/u/.config-x/ridealong/routines/state.json");
});

test("store: atomic skill CRUD, version etag conflict, extras, and traversal rejection", (t) => {
  const root = tempDir(t);
  const store = createSkillStore({ rootDir: root });

  const created = store.writeSkill("daily-report", {
    name: "Daily Report",
    description: "Summarize the day",
    tags: ["daily"],
    strictness: "standard",
    mode: "container",
    body: "# Daily Report\n\nSummarize.\n",
  });
  assert.equal(created.id, "daily-report");
  assert.equal(created.name, "Daily Report");
  assert.match(created.version, /^[0-9a-f]{64}$/);
  assert.equal(store.readSkill("daily-report").body.includes("Summarize."), true);
  assert.equal(fs.existsSync(path.join(root, "skills", "daily-report", "SKILL.md")), true);
  // No temporary files left behind.
  const leftovers = fs.readdirSync(path.join(root, "skills", "daily-report")).filter((n) => n.endsWith(".tmp"));
  assert.deepEqual(leftovers, []);

  // Extras listing.
  fs.mkdirSync(path.join(root, "skills", "daily-report", "scripts"), { recursive: true });
  fs.writeFileSync(path.join(root, "skills", "daily-report", "scripts", "run.sh"), "#!/bin/sh\n");
  fs.mkdirSync(path.join(root, "skills", "daily-report", "references"), { recursive: true });
  fs.writeFileSync(path.join(root, "skills", "daily-report", "references", "notes.md"), "notes\n");
  const listed = store.listSkills();
  assert.equal(listed.length, 1);
  assert.deepEqual(listed[0].scripts, ["run.sh"]);
  assert.deepEqual(listed[0].references, ["notes.md"]);

  // Optimistic concurrency: update with current version succeeds, stale version fails.
  const updated = store.writeSkill("daily-report", "# Daily Report v2\n\nNew body.\n", { expectedVersion: created.version });
  assert.notEqual(updated.version, created.version);
  assert.throws(
    () => store.writeSkill("daily-report", "# Stale\n", { expectedVersion: created.version }),
    (err) => err.code === "version_conflict" && err.currentVersion === updated.version,
  );
  assert.match(store.readSkill("daily-report").body, /New body/);

  // Expected version on a missing skill conflicts.
  assert.throws(() => store.writeSkill("missing-skill", "# Nope\n", { expectedVersion: "abc" }), (err) => err.code === "version_conflict");

  // Path traversal rejection.
  for (const bad of ["../evil", "/etc/passwd", "foo/bar", "foo\\bar"]) {
    assert.throws(() => store.writeSkill(bad, "# Evil\n"), (err) => err.code === "invalid_id");
    assert.throws(() => store.readSkill(bad), (err) => err.code === "invalid_id");
    assert.throws(() => store.deleteSkill(bad), (err) => err.code === "invalid_id");
  }
  assert.equal(fs.existsSync(path.join(root, "evil")), false);
  assert.equal(fs.existsSync(path.join(root, "skills", "evil")), false);

  // Plain Markdown without frontmatter is accepted.
  const plain = store.writeSkill("plain-skill", "# Plain Skill\n\nJust markdown.\n");
  assert.equal(plain.name, "Plain Skill");
  assert.equal(plain.description, "Just markdown.");

  assert.equal(store.deleteSkill("plain-skill"), true);
  assert.equal(store.deleteSkill("plain-skill"), false);
  assert.throws(() => store.readSkill("plain-skill"), (err) => err.code === "not_found");
});

test("store: atomic routine CRUD with validation and version conflict", (t) => {
  const root = tempDir(t);
  const store = createSkillStore({ rootDir: root });
  const routine = {
    id: "morning-check",
    name: "Morning Check",
    prompt: "Summarize the day",
    schedule: "@daily",
    mode: "container",
    strictness: "careful",
    missedRunPolicy: "skip",
    enabled: true,
    notify: true,
  };
  const saved = store.writeRoutine(routine);
  assert.match(saved.version, /^[0-9a-f]{64}$/);
  assert.equal(store.listRoutines().length, 1);
  assert.equal(store.readRoutine("morning-check").name, "Morning Check");

  const updated = store.writeRoutine({ ...routine, name: "Morning Check 2" }, { expectedVersion: saved.version });
  assert.notEqual(updated.version, saved.version);
  assert.throws(
    () => store.writeRoutine({ ...routine, name: "Stale" }, { expectedVersion: saved.version }),
    (err) => err.code === "version_conflict",
  );
  assert.throws(() => store.writeRoutine({ ...routine, schedule: "bad cron" }), (err) => err.code === "invalid_schedule");
  assert.throws(() => store.readRoutine("../evil"), (err) => err.code === "invalid_id");
  assert.equal(store.deleteRoutine("morning-check"), true);
  assert.equal(store.deleteRoutine("morning-check"), false);
  assert.equal(store.listRoutines().length, 0);
});

test("memory: CRUD, safe keys, overwrite policy under careful/strict, session summaries", async (t) => {
  const root = tempDir(t);
  const memoryDir = path.join(root, "memory");
  const memory = createMemoryStore({ memoryDir });
  assert.deepEqual(memory.listNotes(), []);
  assert.equal(memory.readNote("missing"), null);

  const first = await memory.writeNote("prefs", "# Preferences\n\nUse metric.\n");
  assert.equal(first.key, "prefs");
  assert.equal(memory.readNote("prefs").content.includes("metric"), true);
  const listed = memory.listNotes();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].title, "Preferences");
  assert.equal(listed[0].key, "prefs");

  // Agent can create a new note under strict.
  const strictMemory = createMemoryStore({ memoryDir, policyEngine: createPolicyEngine({ strictness: "strict" }) });
  await strictMemory.writeNote("fresh", "# Fresh\n\nCreated.\n", { agent: true, sessionId: "s1" });
  // Agent overwrite of existing note pauses under strict.
  await assert.rejects(
    () => strictMemory.writeNote("prefs", "overwrite attempt", { agent: true, sessionId: "s1" }),
    (err) => err.code === "policy_paused" && err.decision === "pause",
  );
  assert.match(memory.readNote("prefs").content, /metric/);

  // Careful tier: default allows overwrite, custom rule can force pause.
  const carefulDefault = createMemoryStore({ memoryDir, policyEngine: createPolicyEngine({ strictness: "careful" }) });
  await carefulDefault.writeNote("prefs", "# Preferences\n\nUse imperial.\n", { agent: true, sessionId: "s2" });
  assert.match(memory.readNote("prefs").content, /imperial/);

  const carefulPaused = createMemoryStore({
    memoryDir,
    policyEngine: createPolicyEngine({
      strictness: "careful",
      customRules: [{ id: "pause-overwrite", actionClass: "filesystem_overwrite", decision: "pause" }],
    }),
  });
  await assert.rejects(
    () => carefulPaused.writeNote("prefs", "blocked", { agent: true, sessionId: "s2" }),
    (err) => err.code === "policy_paused",
  );

  // Deny rule yields policy_denied.
  const strictDeny = createMemoryStore({
    memoryDir,
    policyEngine: createPolicyEngine({
      strictness: "strict",
      customRules: [{ id: "deny-overwrite", actionClass: "filesystem_overwrite", decision: "deny" }],
    }),
  });
  await assert.rejects(
    () => strictDeny.writeNote("prefs", "denied", { agent: true, sessionId: "s3" }),
    (err) => err.code === "policy_denied",
  );

  // Users (agent: false) overwrite without policy pause.
  await strictMemory.writeNote("prefs", "# Preferences\n\nUser edit.\n");
  assert.match(memory.readNote("prefs").content, /User edit/);

  // Traversal keys rejected.
  for (const bad of ["../evil", "a/b", "a\\b", "..", ".hidden", "a\0b", ""]) {
    await assert.rejects(() => memory.writeNote(bad, "x"), (err) => err.code === "invalid_key");
    assert.throws(() => memory.readNote(bad), (err) => err.code === "invalid_key");
  }

  // Session summaries append with links.
  const ts1 = Date.UTC(2026, 0, 15, 9, 30, 0);
  const ts2 = Date.UTC(2026, 0, 15, 11, 5, 10);
  memory.appendSessionSummary({
    sessionId: "sess-1",
    label: "Morning triage",
    summary: "Checked inbox and cleared three messages.",
    links: ["https://example.com/log", { label: "Run", url: "https://example.com/run" }],
    timestamp: ts1,
  });
  memory.appendSessionSummary({
    sessionId: "sess-2",
    label: "Calendar",
    summary: "Moved standup to 10:00.",
    timestamp: ts2,
  });
  const summary = memory.readNote("sessions-2026-01-15");
  assert.ok(summary);
  assert.match(summary.content, /# Session summaries 2026-01-15/);
  assert.match(summary.content, /09:30:00 UTC — Morning triage \(sess-1\)/);
  assert.match(summary.content, /\[Run\]\(https:\/\/example\.com\/run\)/);
  assert.match(summary.content, /11:05:10 UTC — Calendar \(sess-2\)/);
  assert.equal(memory.listNotes().some((n) => n.key === "sessions-2026-01-15"), true);

  assert.equal(memory.deleteNote("prefs"), true);
  assert.equal(memory.deleteNote("prefs"), false);
  assert.equal(memory.readNote("prefs"), null);
});

test("scheduler: single-leader lock, contention refusal, release, and stale-lock recovery", (t) => {
  const root = tempDir(t);
  const store = createSkillStore({ rootDir: root });
  const paths = store.paths;
  let clock = 1_000_000;
  const mk = () => createRoutineScheduler({
    store,
    stateFile: paths.stateFile,
    lockFile: paths.lockFile,
    now: () => clock,
    lockTtlMs: 30_000,
    logger: silentLogger,
  });

  const s1 = mk();
  const s2 = mk();
  assert.equal(s1.acquireLeadership(), true);
  assert.equal(s2.acquireLeadership(), false);
  assert.equal(s2.isLeader(), false);
  const lock = JSON.parse(fs.readFileSync(paths.lockFile, "utf8"));
  assert.equal(lock.pid, process.pid);
  assert.equal(lock.host, os.hostname());
  assert.equal(lock.acquiredAt, clock);
  assert.equal(lock.expiresAt, clock + 30_000);

  // Releasing a leader removes the lock; contender can then acquire.
  assert.equal(s1.releaseLeadership(), true);
  assert.equal(fs.existsSync(paths.lockFile), false);
  assert.equal(s2.acquireLeadership(), true);
  s2.releaseLeadership();

  // Stale recovery: dead PID with unexpired lease.
  const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  const deadPid = dead.pid;
  assert.equal(typeof deadPid, "number");
  fs.mkdirSync(path.dirname(paths.lockFile), { recursive: true });
  fs.writeFileSync(paths.lockFile, JSON.stringify({
    pid: deadPid,
    host: os.hostname(),
    acquiredAt: clock,
    expiresAt: clock + 60_000,
  }));
  const s3 = mk();
  assert.equal(s3.acquireLeadership(), true);
  const recovered = JSON.parse(fs.readFileSync(paths.lockFile, "utf8"));
  assert.equal(recovered.pid, process.pid);
  s3.releaseLeadership();

  // Stale recovery: expired lease even with a live PID.
  fs.writeFileSync(paths.lockFile, JSON.stringify({
    pid: process.pid,
    host: os.hostname(),
    acquiredAt: clock - 100_000,
    expiresAt: clock - 1,
  }));
  const s4 = mk();
  assert.equal(s4.acquireLeadership(), true);
  // Another release by a non-owner must not remove the owner's lock.
  const outsider = mk();
  assert.equal(outsider.releaseLeadership(), false);
  assert.equal(fs.existsSync(paths.lockFile), true);
  s4.releaseLeadership();
  assert.equal(fs.existsSync(paths.lockFile), false);
});

test("scheduler: missed-run policies skip vs run_once, on-time firing, and nextRunAt", async (t) => {
  const root = tempDir(t);
  const store = createSkillStore({ rootDir: root });
  const paths = store.paths;
  let clock = new Date(2026, 0, 1, 10, 0, 0, 0).getTime();
  const runs = [];

  const makeRoutine = (id, policy) => store.writeRoutine({
    id,
    name: id,
    prompt: "Do the thing",
    schedule: "@hourly",
    mode: "container",
    strictness: "standard",
    missedRunPolicy: policy,
    enabled: true,
    notify: true,
  });

  makeRoutine("skip-routine", "skip");
  makeRoutine("once-routine", "run_once");

  const scheduler = createRoutineScheduler({
    store,
    stateFile: paths.stateFile,
    lockFile: paths.lockFile,
    now: () => clock,
    logger: silentLogger,
    runRoutine: async ({ routine, sessionId, signal }) => {
      runs.push({ id: routine.id, sessionId, aborted: signal.aborted, at: clock });
      return { ok: true };
    },
  });

  assert.equal(scheduler.acquireLeadership(), true);
  await scheduler.tick();
  assert.equal(runs.length, 0);
  const initial = scheduler.status();
  assert.equal(initial.routines.find((r) => r.id === "skip-routine").nextRunAt, new Date(2026, 0, 1, 11, 0, 0).getTime());
  assert.equal(initial.routines.find((r) => r.id === "once-routine").nextRunAt, new Date(2026, 0, 1, 11, 0, 0).getTime());

  // On-time due run at 11:00 fires both.
  clock = new Date(2026, 0, 1, 11, 0, 0, 0).getTime();
  await scheduler.tick();
  assert.equal(runs.filter((r) => r.at === clock).length, 2);
  for (const routine of scheduler.status().routines) {
    assert.equal(routine.nextRunAt, new Date(2026, 0, 1, 12, 0, 0).getTime());
    assert.equal(routine.lastStatus, "completed");
  }

  // Simulate downtime until 14:00: skipped policy must not fire backlog, run_once fires one catch-up.
  clock = new Date(2026, 0, 1, 14, 0, 0, 0).getTime();
  const before = runs.length;
  await scheduler.tick();
  const catchup = runs.slice(before);
  assert.equal(catchup.length, 1);
  assert.equal(catchup[0].id, "once-routine");
  const after = scheduler.status();
  const skipState = after.routines.find((r) => r.id === "skip-routine");
  const onceState = after.routines.find((r) => r.id === "once-routine");
  assert.equal(skipState.nextRunAt, new Date(2026, 0, 1, 15, 0, 0).getTime());
  assert.equal(skipState.lastStatus, "missed_skipped");
  assert.equal(onceState.nextRunAt, new Date(2026, 0, 1, 15, 0, 0).getTime());
  assert.equal(onceState.lastStatus, "completed");
  assert.equal(after.history.some((h) => h.routineId === "skip-routine" && h.status === "missed_skipped"), true);
  assert.equal(after.history.some((h) => h.routineId === "once-routine" && h.trigger === "missed_run_once"), true);

  scheduler.releaseLeadership();
});

test("scheduler: overlap refusal, manual cancelRun, notifications, and history persists across reload", async (t) => {
  const root = tempDir(t);
  const store = createSkillStore({ rootDir: root });
  const paths = store.paths;
  const routine = store.writeRoutine({
    id: "long-task",
    name: "Long Task",
    prompt: "Run long work",
    schedule: "every 15m",
    mode: "container",
    strictness: "strict",
    missedRunPolicy: "skip",
    enabled: true,
    notify: true,
  });
  store.writeRoutine({
    id: "failing-task",
    name: "Failing Task",
    prompt: "Fail",
    schedule: "every 15m",
    mode: "container",
    strictness: "standard",
    missedRunPolicy: "skip",
    enabled: true,
    notify: true,
  });

  const notifications = [];
  const needsYou = [];
  let releaseRun;
  const scheduler = createRoutineScheduler({
    store,
    stateFile: paths.stateFile,
    lockFile: paths.lockFile,
    logger: silentLogger,
    onNotify: (payload) => notifications.push(payload),
    onNeedsYou: (payload) => needsYou.push(payload),
    runRoutine: async ({ routine: r, signal }) => {
      if (r.id === "failing-task") {
        throw Object.assign(new Error("boom"), { code: "policy_paused" });
      }
      return await new Promise((resolve, reject) => {
        releaseRun = () => resolve({ ok: true });
        if (signal) {
          signal.addEventListener("abort", () => {
            const err = new Error("cancelled");
            err.name = "AbortError";
            reject(err);
          }, { once: true });
        }
      });
    },
  });

  assert.equal(scheduler.acquireLeadership(), true);

  // Overlap refusal while routine is in flight.
  const firstRun = scheduler.runNow("long-task");
  await assert.rejects(() => scheduler.runNow("long-task"), (err) => err.code === "routine_already_running");
  const active = scheduler.status().activeRuns;
  assert.equal(active.length, 1);
  assert.equal(active[0].routineId, "long-task");
  assert.equal(scheduler.status().history.some((h) => h.status === "skipped_overlap"), true);

  // Manual cancellation aborts the active run and cleans up in-flight tracking.
  const runId = active[0].runId;
  assert.equal(scheduler.cancelRun(runId), true);
  const cancelled = await firstRun;
  assert.equal(cancelled.status, "cancelled");
  assert.equal(scheduler.status().activeRuns.length, 0);
  assert.equal(scheduler.status().history.some((h) => h.runId === runId && h.status === "cancelled"), true);
  assert.equal(scheduler.cancelRun(runId), false);
  assert.equal(notifications.some((n) => n.runId === runId && n.status === "cancelled"), true);

  // A completed run releases in-flight tracking.
  const secondRun = scheduler.runNow("long-task");
  assert.equal(scheduler.status().activeRuns.length, 1);
  releaseRun();
  const completed = await secondRun;
  assert.equal(completed.status, "completed");
  assert.equal(scheduler.status().activeRuns.length, 0);
  assert.equal(notifications.some((n) => n.runId === completed.runId && n.status === "completed"), true);

  // Failure becomes a Needs you item.
  const failed = await scheduler.runNow("failing-task");
  assert.equal(failed.status, "needs_you");
  assert.equal(needsYou.some((n) => n.routineId === "failing-task" && n.kind === "routine_needs_you"), true);
  assert.equal(notifications.some((n) => n.routineId === "failing-task" && n.status === "needs_you"), true);

  scheduler.releaseLeadership();

  // History survives reload from stateFile.
  const reloaded = createRoutineScheduler({
    store,
    stateFile: paths.stateFile,
    lockFile: paths.lockFile,
    logger: silentLogger,
  });
  const status = reloaded.status();
  assert.equal(status.history.length >= 4, true);
  assert.equal(status.history.some((h) => h.routineId === "long-task" && h.status === "completed"), true);
  assert.equal(status.history.some((h) => h.routineId === "failing-task" && h.status === "needs_you"), true);
  const persistedRoutine = status.routines.find((r) => r.id === "long-task");
  assert.equal(persistedRoutine.lastStatus, "completed");
  assert.equal(typeof persistedRoutine.lastRunAt, "number");

  // History is bounded to 50 entries.
  const stateJson = JSON.parse(fs.readFileSync(paths.stateFile, "utf8"));
  assert.equal(stateJson.history.length <= 50, true);
  assert.equal(routine.id, "long-task");
});

test("tools: SKILL_TOOLS schemas, handlers, resources, and instructions summary", async (t) => {
  const root = tempDir(t);
  const store = createSkillStore({ rootDir: root });
  const memory = createMemoryStore({ memoryDir: store.memoryDir });
  const paths = store.paths;
  const scheduler = createRoutineScheduler({
    store,
    stateFile: paths.stateFile,
    lockFile: paths.lockFile,
    logger: silentLogger,
    runRoutine: async ({ routine, skill }) => ({ ok: true, routineId: routine.id, skillId: skill?.id || null }),
  });

  const names = SKILL_TOOLS.map((tool) => tool.name);
  for (const expected of [
    "ridealong_skill_list",
    "ridealong_skill_read",
    "ridealong_skill_write",
    "ridealong_skill_run",
    "ridealong_routine_list",
    "ridealong_routine_save",
    "ridealong_routine_run",
    "ridealong_memory_list",
    "ridealong_memory_read",
    "ridealong_memory_write",
  ]) {
    assert.equal(names.includes(expected), true, `missing tool ${expected}`);
    assert.equal(isSkillTool(expected), true);
  }
  assert.equal(isSkillTool("browser_click"), false);
  for (const tool of SKILL_TOOLS) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(typeof tool.description, "string");
  }

  const runCalls = [];
  const handle = createSkillToolHandler({
    store,
    memory,
    scheduler,
    onRunSkill: async ({ id, input, skill }) => {
      runCalls.push({ id, input, skillId: skill.id });
      return { ok: true, id, input };
    },
  });

  const written = await handle("ridealong_skill_write", {
    id: "inbox-zero",
    content: "---\nname: Inbox Zero\ndescription: Clear the inbox\ntags: [email]\nstrictness: careful\nmode: container\n---\n\n# Inbox Zero\n\nClear it.\n",
  });
  assert.match(written.version, /^[0-9a-f]{64}$/);

  const list = await handle("ridealong_skill_list", {});
  assert.equal(list.skills.length, 1);
  assert.equal(list.skills[0].id, "inbox-zero");
  assert.equal(list.skills[0].strictness, "careful");

  const read = await handle("ridealong_skill_read", { id: "inbox-zero" });
  assert.equal(read.name, "Inbox Zero");
  assert.match(read.raw, /Clear it\./);

  // Version conflict surfaces through the handler.
  await assert.rejects(
    () => handle("ridealong_skill_write", { id: "inbox-zero", content: "# Stale\n", expectedVersion: "deadbeef" }),
    (err) => err.code === "version_conflict",
  );

  const runResult = await handle("ridealong_skill_run", { id: "inbox-zero", input: { max: 5 } });
  assert.equal(runResult.ok, true);
  assert.deepEqual(runCalls, [{ id: "inbox-zero", input: { max: 5 }, skillId: "inbox-zero" }]);

  const savedRoutine = await handle("ridealong_routine_save", {
    routine: {
      id: "daily-inbox",
      name: "Daily Inbox",
      skillId: "inbox-zero",
      schedule: "@daily",
      mode: "container",
      strictness: "careful",
      missedRunPolicy: "skip",
      enabled: true,
      notify: true,
    },
  });
  assert.equal(savedRoutine.id, "daily-inbox");

  const routineList = await handle("ridealong_routine_list", {});
  assert.equal(routineList.routines.length, 1);

  assert.equal(scheduler.acquireLeadership(), true);
  const routineRun = await handle("ridealong_routine_run", { id: "daily-inbox" });
  assert.equal(routineRun.status, "completed");
  assert.equal(routineRun.result.skillId, "inbox-zero");
  scheduler.releaseLeadership();

  const memWrite = await handle("ridealong_memory_write", { key: "profile", content: "# Profile\n\nLikes concise updates.\n" });
  assert.equal(memWrite.key, "profile");
  const memList = await handle("ridealong_memory_list", {});
  assert.equal(memList.notes.some((n) => n.key === "profile"), true);
  const memRead = await handle("ridealong_memory_read", { key: "profile" });
  assert.match(memRead.content, /concise updates/);
  await assert.rejects(() => handle("ridealong_memory_read", { key: "nope" }), (err) => err.code === "not_found");

  await assert.rejects(() => handle("ridealong_unknown_tool", {}), (err) => err.code === "unknown_tool");

  // MCP resources.
  const resources = listSkillResources(store);
  assert.equal(resources.length, 1);
  assert.equal(resources[0].uri, "ridealong://skill/inbox-zero");
  assert.equal(resources[0].name, "Inbox Zero");
  assert.equal(resources[0].description, "Clear the inbox");
  assert.equal(resources[0].mimeType, "text/markdown");
  const resource = readSkillResource(store, "ridealong://skill/inbox-zero");
  assert.equal(resource.mimeType, "text/markdown");
  assert.match(resource.text, /name: Inbox Zero/);
  assert.throws(() => readSkillResource(store, "ridealong://skill/nope"), (err) => err.code === "not_found");
  assert.throws(() => readSkillResource(store, "ridealong://other/x"), (err) => err.code === "invalid_uri");

  // Instructions summary is compact and includes saved skills.
  const summary = formatSkillsSummaryForInstructions(store);
  assert.match(summary, /inbox-zero: Inbox Zero/);
  assert.equal(formatSkillsSummaryForInstructions(createSkillStore({ rootDir: path.join(root, "empty") })), "No saved RideAlong skills.");
});
