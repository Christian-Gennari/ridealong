// Phase 5 Track 5C viewer tests: skills, routines and memory HTTP API.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const SERVER = new URL("../server.mjs", import.meta.url).pathname;
const running = [];

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const port = probe.address().port;
    probe.close(() => resolve(port));
  });
});

const raw = (base, pathname, { method = "GET", headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const url = new URL(pathname, base);
  const req = http.request({ host: url.hostname, port: url.port, path: url.pathname + url.search, method, headers }, (res) => {
    let text = "";
    res.on("data", (c) => { text += c; });
    res.on("end", () => resolve({ status: res.statusCode, text }));
  });
  req.on("error", reject);
  req.end(body);
});

const api = (base) => {
  const call = async (pathname, { method = "GET", body, headers = {} } = {}) => {
    const res = await raw(base, pathname, {
      method,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, ...JSON.parse(res.text || "{}") };
  };
  return { call };
};

let base, a, stateDir;

before(async () => {
  const port = await freePort();
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-viewer-skills-"));
  fs.mkdirSync(path.join(stateDir, "memory"), { recursive: true });
  fs.writeFileSync(path.join(stateDir, "memory", "prefs.md"), "# Preferences\n\nUse metric units.\n");
  const child = spawn(process.execPath, [SERVER], {
    env: {
      PATH: process.env.PATH, RIDEALONG_LEDGER_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-viewer-ledger-")),
      VIEWER_PORT: String(port),
      VNC_PORT: "1",
      CDP_PORT: "1",
      RIDEALONG_STATE_DIR: stateDir,
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  running.push(child);
  await new Promise((resolve) => child.stdout.once("data", resolve));
  base = `http://127.0.0.1:${port}`;
  a = api(base);
});

after(() => {
  for (const child of running) { try { child.kill(); } catch { /* gone */ } }
  try { fs.rmSync(stateDir, { recursive: true, force: true }); } catch { /* gone */ }
});

test("skills endpoints: CRUD, atomic saves, 409 version conflict, and traversal rejection", async () => {
  assert.deepEqual(await a.call("/api/skills"), { status: 200, skills: [] });
  assert.equal((await a.call("/api/skills/missing")).status, 404);

  const content = "---\nname: Daily Report\ndescription: Summarize the day\ntags: [daily]\nstrictness: careful\nmode: container\n---\n\n# Daily Report\n\nSummarize.\n";
  const saved = await a.call("/api/skills/daily-report", { method: "PUT", body: { content } });
  assert.equal(saved.status, 200);
  assert.equal(saved.ok, true);
  assert.equal(saved.skill.id, "daily-report");
  assert.match(saved.skill.version, /^[0-9a-f]{64}$/);
  assert.equal(saved.version, saved.skill.version);
  assert.equal(fs.existsSync(path.join(stateDir, "skills", "daily-report", "SKILL.md")), true);

  const listed = await a.call("/api/skills");
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.skills.map((skill) => skill.id), ["daily-report"]);
  const read = await a.call("/api/skills/daily-report");
  assert.equal(read.status, 200);
  assert.equal(read.skill.name, "Daily Report");
  assert.match(read.skill.raw, /Summarize\./);

  const updated = await a.call("/api/skills/daily-report", {
    method: "PUT",
    body: { content: "# Daily Report v2\n\nNew body.\n", expectedVersion: saved.skill.version },
  });
  assert.equal(updated.status, 200);
  assert.notEqual(updated.skill.version, saved.skill.version);

  const conflict = await a.call("/api/skills/daily-report", {
    method: "PUT",
    body: { content: "# Stale\n", expectedVersion: saved.skill.version },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.error, "version_conflict");
  assert.equal(conflict.currentVersion, updated.skill.version);
  assert.match((await a.call("/api/skills/daily-report")).skill.raw, /New body/);

  // Invalid ids and path traversal attempts are rejected with 400.
  for (const bad of ["..%2Fevil", "foo%2Fbar", "UPPER", ".hidden", "..%5Cevil"]) {
    assert.equal((await a.call(`/api/skills/${bad}`, { method: "PUT", body: { content: "# Evil\n" } })).status, 400, bad);
    assert.equal((await a.call(`/api/skills/${bad}`)).status, 400, bad);
    assert.equal((await a.call(`/api/skills/${bad}`, { method: "DELETE" })).status, 400, bad);
  }
  assert.equal(fs.existsSync(path.join(stateDir, "evil")), false);
  assert.equal(fs.existsSync(path.join(stateDir, "skills", "evil")), false);

  const invalidSkill = await a.call("/api/skills/bad-skill", { method: "PUT", body: { content: "---\nstrictness: nope\n---\n# Bad\n" } });
  assert.equal(invalidSkill.status, 400);

  const otherOrigin = await a.call("/api/skills/daily-report", {
    method: "PUT",
    body: { content: "# Hacked\n" },
    headers: { Origin: "https://evil.example" },
  });
  assert.equal(otherOrigin.status, 403);

  const deleted = await a.call("/api/skills/daily-report", { method: "DELETE" });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.ok, true);
  assert.equal((await a.call("/api/skills/daily-report")).status, 404);
});

test("routines endpoints: list, validated atomic save, 409 conflict, and delete", async () => {
  assert.deepEqual(await a.call("/api/routines"), { status: 200, routines: [] });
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
  const saved = await a.call("/api/routines/morning-check", { method: "PUT", body: { routine } });
  assert.equal(saved.status, 200);
  assert.equal(saved.routine.id, "morning-check");
  assert.match(saved.routine.version, /^[0-9a-f]{64}$/);
  assert.equal(fs.existsSync(path.join(stateDir, "routines", "morning-check.json")), true);

  const listed = await a.call("/api/routines");
  assert.deepEqual(listed.routines.map((entry) => entry.id), ["morning-check"]);

  // Routine id may be omitted from the body and comes from the URL.
  const second = await a.call("/api/routines/nightly", {
    method: "PUT",
    body: { routine: { name: "Nightly", prompt: "Clean up", schedule: "0 2 * * *" } },
  });
  assert.equal(second.status, 200);
  assert.equal(second.routine.id, "nightly");

  const conflict = await a.call("/api/routines/morning-check", {
    method: "PUT",
    body: { routine: { ...routine, name: "Stale" }, expectedVersion: "deadbeef" },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.error, "version_conflict");

  const invalid = await a.call("/api/routines/bad", {
    method: "PUT",
    body: { routine: { name: "Bad", prompt: "x", schedule: "not a cron" } },
  });
  assert.equal(invalid.status, 400);
  const mismatch = await a.call("/api/routines/morning-check", {
    method: "PUT",
    body: { routine: { ...routine, id: "other" } },
  });
  assert.equal(mismatch.status, 400);
  const traversal = await a.call("/api/routines/..%2Fevil", {
    method: "PUT",
    body: { routine: { name: "Evil", prompt: "x", schedule: "@daily" } },
  });
  assert.equal(traversal.status, 400);

  assert.equal((await a.call("/api/routines/morning-check", { method: "DELETE" })).status, 200);
  assert.equal((await a.call("/api/routines/nightly", { method: "DELETE" })).status, 200);
  assert.deepEqual((await a.call("/api/routines")).routines, []);
});

test("memory endpoints: list, read, traversal rejection and delete", async () => {
  const listed = await a.call("/api/memory");
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.notes.map((note) => note.key), ["prefs"]);
  assert.equal(listed.notes[0].title, "Preferences");

  const read = await a.call("/api/memory/prefs");
  assert.equal(read.status, 200);
  assert.equal(read.note.key, "prefs");
  assert.match(read.note.content, /Use metric units\./);
  assert.equal((await a.call("/api/memory/missing")).status, 404);

  for (const bad of ["..%2Fevil", "a%2Fb", ".hidden"]) {
    assert.equal((await a.call(`/api/memory/${bad}`)).status, 400, bad);
    assert.equal((await a.call(`/api/memory/${bad}`, { method: "DELETE" })).status, 400, bad);
  }

  const deleted = await a.call("/api/memory/prefs", { method: "DELETE" });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.ok, true);
  assert.equal((await a.call("/api/memory/prefs")).status, 404);
  assert.deepEqual((await a.call("/api/memory")).notes, []);
});
