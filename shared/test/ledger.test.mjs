// Shared session ledger and runtime cleanup helpers.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createLedgerStore } from "../ledger.mjs";
import {
  isSafeSessionBusSocket,
  sessionBusSocketPath,
  startSessionBus,
  stopSessionBus,
} from "../session-bus.mjs";
import {
  SESSION_STATUS,
  sleep,
  retryWithBackoff,
  isPidAlive,
  isProcessGroupAlive,
  killPids,
  killProcessGroup,
  findPidsByEnvMarker,
  verifyCleanResources,
} from "../session-runtime.mjs";

const tempDir = (t, prefix = "ridealong-ledger-") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const record = (id, extra = {}) => ({
  v: 1,
  id,
  label: `session ${id}`,
  mode: "auto",
  status: SESSION_STATUS.ACTIVE,
  createdAt: 1000,
  updatedAt: 1000,
  closingAt: null,
  tabs: [],
  pids: [],
  pgids: [],
  windows: [],
  inputState: { keys: [], buttons: [], drag: null },
  overlays: [],
  scratchDirs: [],
  clipboard: null,
  portals: [],
  turns: [],
  closeAttempts: 0,
  incidents: [],
  ...extra,
});

const waitForLine = (stream, timeoutMs = 5000) => new Promise((resolve, reject) => {
  let buffer = "";
  const timer = setTimeout(() => {
    stream.off("data", onData);
    reject(new Error("timed out waiting for child output"));
  }, timeoutMs);
  const onData = (chunk) => {
    buffer += chunk.toString();
    const at = buffer.indexOf("\n");
    if (at === -1) return;
    clearTimeout(timer);
    stream.off("data", onData);
    resolve(buffer.slice(0, at));
  };
  stream.on("data", onData);
  stream.once("error", (err) => {
    clearTimeout(timer);
    reject(err);
  });
});

test("atomic create, read, patch, list and remove", async (t) => {
  const dir = tempDir(t);
  const store = createLedgerStore({ dir });
  const input = record("sess-1");
  const written = store.write(input);
  assert.equal(written.v, 1);
  assert.equal(store.read("sess-1").label, "session sess-1");
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual(store.list().map((r) => r.id), ["sess-1"]);

  // No temporary files are left behind after atomic writes.
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp")), []);

  // Replacing an existing record is atomic too.
  store.write(record("sess-1", { label: "replaced" }));
  assert.equal(store.read("sess-1").label, "replaced");

  // Patch mutates and bumps updatedAt.
  const before = Date.now();
  const patched = store.patch("sess-1", (rec) => {
    rec.status = SESSION_STATUS.CLOSING;
    rec.pids.push(1234);
    return rec;
  });
  assert.equal(patched.status, "closing");
  assert.deepEqual(patched.pids, [1234]);
  assert.ok(patched.updatedAt >= before);
  assert.equal(store.read("sess-1").status, "closing");

  // Patch can also return a fresh object.
  const replaced = store.patch("sess-1", (rec) => ({ ...rec, closeAttempts: rec.closeAttempts + 1 }));
  assert.equal(replaced.closeAttempts, 1);
  assert.equal(store.patch("missing", (rec) => rec), null);

  // Multiple records are listed.
  store.write(record("sess-2"));
  assert.deepEqual(store.list().map((r) => r.id).sort(), ["sess-1", "sess-2"]);

  store.remove("sess-1");
  assert.equal(store.read("sess-1"), null);
  assert.equal(store.remove.bind(store, "sess-1")(), undefined);
  assert.deepEqual(store.list().map((r) => r.id), ["sess-2"]);
});

test("filePath rejects path traversal and unsafe ids", (t) => {
  const dir = tempDir(t);
  const store = createLedgerStore({ dir });
  for (const bad of ["", "..", "../escape", "a/b", "a\\b", ".hidden", "id with space", "x".repeat(200), null, 42]) {
    assert.throws(() => store.filePath(bad), /Invalid session id/, `id ${JSON.stringify(bad)} should be rejected`);
    assert.throws(() => store.write(record(bad)), /Invalid session id/);
    assert.throws(() => store.read(bad), /Invalid session id/);
  }
  assert.equal(store.filePath("good-id_1.2"), path.join(dir, "good-id_1.2.json"));
});

test("read and list tolerate corrupt JSON and report corrupt filenames", (t) => {
  const dir = tempDir(t);
  const store = createLedgerStore({ dir });
  store.write(record("good"));
  fs.writeFileSync(path.join(dir, "broken.json"), "{not json");
  fs.writeFileSync(path.join(dir, "not-object.json"), "[1,2,3]");
  fs.writeFileSync(path.join(dir, "good.json.123.tmp"), JSON.stringify(record("ignored")));
  fs.writeFileSync(path.join(dir, "notes.txt"), "ignore me");

  assert.equal(store.read("broken"), null);
  assert.equal(store.read("missing"), null);

  const corrupt = [];
  const listed = store.list({ onCorrupt: (name) => corrupt.push(name) });
  assert.deepEqual(listed.map((r) => r.id), ["good"]);
  assert.deepEqual(corrupt.sort(), ["broken.json", "not-object.json"]);

  // Passing the callback directly also works.
  const corruptDirect = [];
  store.list((name) => corruptDirect.push(name));
  assert.deepEqual(corruptDirect.sort(), ["broken.json", "not-object.json"]);
});

test("sweepStale reaps only dead sessions and removes their ledger files", async (t) => {
  const dir = tempDir(t);
  const store = createLedgerStore({ dir });
  store.write(record("live"));
  store.write(record("dead-yes"));
  store.write(record("dead-no"));

  const seen = [];
  const reaped = await store.sweepStale({
    isLive: (rec) => rec.id === "live",
    onReap: async (rec) => {
      seen.push(rec.id);
      return rec.id === "dead-yes";
    },
  });

  assert.deepEqual(seen.sort(), ["dead-no", "dead-yes"]);
  assert.deepEqual(reaped, ["dead-yes"]);
  assert.deepEqual(store.list().map((r) => r.id).sort(), ["dead-no", "live"]);
  assert.equal(store.read("dead-yes"), null);
});

test("retryWithBackoff succeeds after transient failures and exhausts attempts", async () => {
  let calls = 0;
  const result = await retryWithBackoff(async () => {
    calls++;
    if (calls < 3) throw new Error(`fail ${calls}`);
    return "ok";
  }, { attempts: 3, baseMs: 1, maxMs: 5 });
  assert.equal(result, "ok");
  assert.equal(calls, 3);

  let failures = 0;
  await assert.rejects(
    retryWithBackoff(async () => {
      failures++;
      throw new Error(`boom ${failures}`);
    }, { attempts: 3, baseMs: 1, maxMs: 2 }),
    /boom 3/,
  );
  assert.equal(failures, 3);

  // shouldRetry can stop early without consuming all attempts.
  let stops = 0;
  await assert.rejects(
    retryWithBackoff(async () => {
      stops++;
      throw Object.assign(new Error("fatal"), { fatal: true });
    }, { attempts: 5, baseMs: 1, maxMs: 2, shouldRetry: (err) => !err.fatal }),
    /fatal/,
  );
  assert.equal(stops, 1);
});

test("killProcessGroup escalates to SIGKILL and removes child and grandchild", async (t) => {
  const script = `
    const { spawn } = require("node:child_process");
    process.on("SIGTERM", () => {});
    const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    process.stdout.write(JSON.stringify({ child: process.pid, grand: grand.pid }) + "\\n");
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["-e", script], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  t.after(() => {
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
  });
  const line = await waitForLine(child.stdout);
  const { child: childPid, grand: grandPid } = JSON.parse(line);

  assert.equal(isPidAlive(childPid), true);
  assert.equal(isPidAlive(grandPid), true);
  assert.equal(isProcessGroupAlive(childPid), true);

  const outcome = await killProcessGroup(childPid, { termMs: 300, pollMs: 25 });
  assert.equal(outcome.escalated, true);
  assert.equal(outcome.alive, false);
  assert.equal(isProcessGroupAlive(childPid), false);
  assert.equal(isPidAlive(childPid), false);
  assert.equal(isPidAlive(grandPid), false);

  // Missing group is a no-op.
  assert.deepEqual(await killProcessGroup(childPid, { termMs: 50, pollMs: 10 }), { alive: false, escalated: false });
});

test("session bus paths stay short and a missing dbus-daemon falls back cleanly", async (t) => {
  const dir = tempDir(t);
  const socket = sessionBusSocketPath("sess-short", { sessionDir: path.join(dir, "session") });
  assert.equal(socket, path.join(dir, "session", "dbus.sock"));
  assert.equal(isSafeSessionBusSocket(socket, { sessionDir: path.join(dir, "session") }), socket);
  const fallback = sessionBusSocketPath("sess-long", { sessionDir: path.join(dir, "x".repeat(120)) });
  assert.ok(Buffer.byteLength(fallback) <= 100);
  assert.equal(isSafeSessionBusSocket(fallback), fallback);
  assert.equal(isSafeSessionBusSocket("/etc/passwd"), null);

  const missing = await startSessionBus({
    sessionId: "sess-missing",
    socketPath: path.join(dir, "missing.sock"),
    daemon: path.join(dir, "no-such-dbus-daemon"),
    waitMs: 100,
  });
  assert.equal(missing, null);
  assert.equal(fs.existsSync(path.join(dir, "missing.sock")), false);

  const dbusDaemon = ["/usr/bin/dbus-daemon", "/bin/dbus-daemon"].find((file) => fs.existsSync(file));
  if (!dbusDaemon) return;
  const bus = await startSessionBus({
    sessionId: "sess-real",
    socketPath: path.join(dir, "real.sock"),
    daemon: dbusDaemon,
  });
  assert.ok(bus && bus.pid > 0);
  assert.equal(bus.address, `unix:path=${path.join(dir, "real.sock")}`);
  assert.equal(isPidAlive(bus.pid), true);
  await stopSessionBus(bus, { termMs: 100 });
  assert.equal(isPidAlive(bus.pid), false);
  assert.equal(fs.existsSync(path.join(dir, "real.sock")), false);
});

test("killPids terminates a SIGTERM-ignoring process with SIGKILL", async (t) => {
  const child = spawn(process.execPath, [
    "-e", "process.on('SIGTERM', () => {}); process.stdout.write('ready\\n'); setInterval(() => {}, 1000);",
  ], { stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => { try { process.kill(child.pid, "SIGKILL"); } catch { /* gone */ } });
  assert.equal(await waitForLine(child.stdout), "ready");
  assert.equal(isPidAlive(child.pid), true);
  const result = await killPids([child.pid], { termMs: 50, pollMs: 10 });
  assert.equal(result.escalated, true);
  assert.equal(result.alive, false);
  assert.equal(isPidAlive(child.pid), false);
  assert.deepEqual(await killPids([child.pid]), { alive: false, escalated: false });
});

test("findPidsByEnvMarker finds a child by RIDEALONG_SESSION_ID", async (t) => {
  const marker = `test-${process.pid}-${Date.now()}`;
  const child = spawn(process.execPath, ["-e", "process.stdout.write('ready\\n'); setInterval(() => {}, 1000)"], {
    env: { ...process.env, RIDEALONG_SESSION_ID: marker },
    stdio: ["ignore", "pipe", "ignore"],
  });
  t.after(() => {
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
  });
  await waitForLine(child.stdout);
  const found = findPidsByEnvMarker("RIDEALONG_SESSION_ID", marker);
  assert.ok(found.includes(child.pid), `expected ${child.pid} in ${JSON.stringify(found)}`);
  assert.deepEqual(findPidsByEnvMarker("RIDEALONG_SESSION_ID", `${marker}-absent`), []);

  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  await exited;
  await sleep(20);
  assert.deepEqual(findPidsByEnvMarker("RIDEALONG_SESSION_ID", marker), []);
});

test("verifyCleanResources reports clean state and detects live resources", async (t) => {
  const dir = tempDir(t, "ridealong-scratch-");
  const clean = verifyCleanResources({
    pids: [999999999],
    pgids: [999999999],
    scratchDirs: [path.join(dir, "missing")],
  });
  assert.deepEqual(clean, { clean: true, remainingPids: [], remainingPgids: [], remainingDirs: [] });

  const dirty = verifyCleanResources({
    pids: [process.pid],
    pgids: [],
    scratchDirs: [dir],
  });
  assert.equal(dirty.clean, false);
  assert.deepEqual(dirty.remainingPids, [process.pid]);
  assert.deepEqual(dirty.remainingPgids, []);
  assert.deepEqual(dirty.remainingDirs, [dir]);

  // A live session-marker process is also reported.
  const marker = `verify-${process.pid}-${Date.now()}`;
  const child = spawn(process.execPath, ["-e", "process.stdout.write('ready\\n'); setInterval(() => {}, 1000)"], {
    env: { ...process.env, RIDEALONG_SESSION_ID: marker },
    stdio: ["ignore", "pipe", "ignore"],
  });
  t.after(() => {
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
  });
  await waitForLine(child.stdout);
  const marked = verifyCleanResources({ sessionId: marker });
  assert.equal(marked.clean, false);
  assert.ok(marked.remainingPids.includes(child.pid));

  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  await exited;
  await sleep(20);
  assert.equal(verifyCleanResources({ sessionId: marker }).clean, true);
});
