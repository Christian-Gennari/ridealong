// Unit tests for the container supervisor: dependency-ordered display restart,
// process-group SIGKILL escalation and the startup sweep.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createSupervisor, killGroup } from "../supervise.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-supervise-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const writeScript = (dir, name, source) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, source);
  return file;
};

const readEvents = (file) => (
  fs.existsSync(file)
    ? fs.readFileSync(file, "utf8").split("\n").map((line) => line.trim()).filter(Boolean)
    : []
);

const waitFor = async (predicate, timeoutMs, label) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${label}`);
};

const pidDead = (pid) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err?.code === "ESRCH";
  }
};

test("display failure stops dependents in reverse order and restarts them in order after the socket is back", async (t) => {
  const dir = tempDir(t);
  const x11Dir = path.join(dir, "x11");
  const socketPath = path.join(x11Dir, "X99");
  const lockPath = path.join(dir, ".X99-lock");
  const sessionsDir = path.join(dir, "sessions");
  const ledgerDir = path.join(dir, "ledger");
  const home = path.join(dir, "home");
  const files = path.join(dir, "files");
  fs.mkdirSync(x11Dir, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(ledgerDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(files, { recursive: true });
  const eventsFile = path.join(dir, "events.log");

  const displayScript = writeScript(dir, "fake-display.mjs", `
    import fs from "node:fs";
    const [events, socket] = process.argv.slice(2);
    const log = (line) => fs.appendFileSync(events, line + "\\n");
    log("display:start:" + process.pid);
    fs.writeFileSync(socket, String(process.pid));
    process.on("SIGTERM", () => { log("display:stop:" + process.pid); process.exit(0); });
    setInterval(() => {}, 1000);
  `);
  const workerScript = writeScript(dir, "fake-worker.mjs", `
    import fs from "node:fs";
    const [name, events] = process.argv.slice(2);
    const log = (line) => fs.appendFileSync(events, line + "\\n");
    log(name + ":start:" + process.pid);
    process.on("SIGTERM", () => { log(name + ":stop:" + process.pid); process.exit(0); });
    setInterval(() => {}, 1000);
  `);
  const worker = (name) => ({
    name,
    cmd: process.execPath,
    args: [workerScript, name, eventsFile],
    stdio: "ignore",
  });

  const supervisor = createSupervisor({
    socketPath,
    lockPath,
    x11Dir,
    sessionsDir,
    ledgerDir,
    home,
    files,
    log: () => {},
    restartDelayMs: 50,
    dependentStopMs: 1000,
    startSettleMs: 150,
    graceMs: 500,
    totalStopMs: 1000,
    killWaitMs: 1000,
    services: [
      {
        name: "display",
        cmd: process.execPath,
        args: [displayScript, eventsFile, socketPath],
        stdio: "ignore",
        before: () => {
          fs.rmSync(lockPath, { force: true });
          fs.rmSync(socketPath, { force: true });
        },
      },
      { ...worker("windows"), dependsOn: ["display"] },
      { ...worker("vnc"), dependsOn: ["display"] },
      worker("viewer"),
      { ...worker("brave"), dependsOn: ["display"] },
    ],
  });
  t.after(async () => {
    await supervisor.stop();
  });

  supervisor.start();

  await waitFor(() => {
    const events = readEvents(eventsFile);
    return fs.existsSync(socketPath)
      && events.some((line) => line.startsWith("display:start:"))
      && ["windows", "vnc", "brave"].every((name) => events.some((line) => line.startsWith(`${name}:start:`)));
  }, 8000, "initial services to start");

  const firstDisplayPid = Number(fs.readFileSync(socketPath, "utf8"));
  assert.ok(Number.isInteger(firstDisplayPid) && firstDisplayPid > 0);
  process.kill(firstDisplayPid, "SIGKILL");

  await waitFor(() => {
    const events = readEvents(eventsFile);
    return events.filter((line) => line.startsWith("display:start:")).length >= 2
      && ["windows", "vnc", "brave"].every((name) => events.filter((line) => line.startsWith(`${name}:start:`)).length >= 2)
      && fs.existsSync(socketPath);
  }, 10000, "display restart and dependents to restart");

  const events = readEvents(eventsFile);
  let displayStarts = 0;
  const secondDisplayStartIndex = events.findIndex((line) => (
    line.startsWith("display:start:") && ++displayStarts === 2
  ));
  assert.ok(secondDisplayStartIndex > 0, `expected second display start in ${JSON.stringify(events)}`);

  const stopIndex = (name) => events.findIndex((line) => line.startsWith(`${name}:stop:`));
  const braveStop = stopIndex("brave");
  const vncStop = stopIndex("vnc");
  const windowsStop = stopIndex("windows");
  assert.ok(braveStop >= 0 && vncStop >= 0 && windowsStop >= 0, `missing stop events: ${JSON.stringify(events)}`);
  assert.ok(braveStop < vncStop && vncStop < windowsStop, `expected reverse stop order: ${JSON.stringify(events)}`);
  assert.ok(windowsStop < secondDisplayStartIndex, `dependents must stop before display restarts: ${JSON.stringify(events)}`);

  const secondStartIndex = (name) => {
    let seen = 0;
    for (let i = 0; i < events.length; i++) {
      if (!events[i].startsWith(`${name}:start:`)) continue;
      seen += 1;
      if (seen === 2) return i;
    }
    return -1;
  };
  const windowsStart2 = secondStartIndex("windows");
  const vncStart2 = secondStartIndex("vnc");
  const braveStart2 = secondStartIndex("brave");
  assert.ok(windowsStart2 >= 0 && vncStart2 >= 0 && braveStart2 >= 0, `missing restart events: ${JSON.stringify(events)}`);
  assert.ok(secondDisplayStartIndex < windowsStart2, `display must restart before dependents: ${JSON.stringify(events)}`);
  assert.ok(windowsStart2 < vncStart2 && vncStart2 < braveStart2, `expected forward restart order: ${JSON.stringify(events)}`);

  const secondDisplayPid = Number(fs.readFileSync(socketPath, "utf8"));
  assert.notEqual(secondDisplayPid, firstDisplayPid);
  await waitFor(() => pidDead(firstDisplayPid), 3000, "old display to be gone");

  // Viewer is independent of the display and must not be restarted.
  assert.equal(events.filter((line) => line.startsWith("viewer:start:")).length, 1);
  assert.equal(events.filter((line) => line.startsWith("viewer:stop:")).length, 0);
});

test("stop escalates to SIGKILL and kills the whole process group including grandchildren", async (t) => {
  const dir = tempDir(t);
  const x11Dir = path.join(dir, "x11");
  const socketPath = path.join(x11Dir, "X99");
  const lockPath = path.join(dir, ".X99-lock");
  const sessionsDir = path.join(dir, "sessions");
  const ledgerDir = path.join(dir, "ledger");
  const home = path.join(dir, "home");
  const files = path.join(dir, "files");
  fs.mkdirSync(x11Dir, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(ledgerDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(files, { recursive: true });
  const pidsFile = path.join(dir, "pids.json");

  const stubbornScript = writeScript(dir, "stubborn.mjs", `
    import { spawn } from "node:child_process";
    import fs from "node:fs";
    const pidsFile = process.argv[2];
    process.on("SIGTERM", () => {});
    const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    fs.writeFileSync(pidsFile, JSON.stringify({ pid: process.pid, grandchild: grandchild.pid }));
    setInterval(() => {}, 1000);
  `);

  const supervisor = createSupervisor({
    socketPath,
    lockPath,
    x11Dir,
    sessionsDir,
    ledgerDir,
    home,
    files,
    log: () => {},
    graceMs: 300,
    killWaitMs: 1000,
    services: [
      {
        name: "stubborn",
        cmd: process.execPath,
        args: [stubbornScript, pidsFile],
        stdio: "ignore",
      },
    ],
  });
  let pids = null;
  t.after(async () => {
    await supervisor.stop();
    try {
      if (pids) {
        try { process.kill(-pids.pid, "SIGKILL"); } catch { /* gone */ }
        try { process.kill(pids.pid, "SIGKILL"); } catch { /* gone */ }
        try { process.kill(pids.grandchild, "SIGKILL"); } catch { /* gone */ }
      }
    } catch { /* best effort */ }
  });

  supervisor.start();
  await waitFor(() => fs.existsSync(pidsFile), 5000, "stubborn service to start");
  pids = JSON.parse(fs.readFileSync(pidsFile, "utf8"));
  assert.ok(Number.isInteger(pids.pid) && pids.pid > 0);
  assert.ok(Number.isInteger(pids.grandchild) && pids.grandchild > 0);

  const startedAt = Date.now();
  await supervisor.stop();
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 2500, `stop took too long: ${elapsed}ms`);

  await waitFor(() => pidDead(pids.pid) && pidDead(pids.grandchild), 2000, "service and grandchild to die");
  assert.throws(() => process.kill(pids.pid, 0), (err) => err?.code === "ESRCH");
  assert.throws(() => process.kill(pids.grandchild, 0), (err) => err?.code === "ESRCH");
});

test("startup sweep removes stale X lock, X socket, session scratch dirs and dead ledger files before services start", async (t) => {
  const dir = tempDir(t);
  const x11Dir = path.join(dir, "x11");
  const socketPath = path.join(x11Dir, "X99");
  const lockPath = path.join(dir, ".X99-lock");
  const sessionsDir = path.join(dir, "ridealong", "sessions");
  const ledgerDir = path.join(dir, "ridealong", "ledger");
  const home = path.join(dir, "home");
  const files = path.join(dir, "files");
  const probeFile = path.join(dir, "probe.json");

  fs.mkdirSync(x11Dir, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(ledgerDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(files, { recursive: true });

  const staleSession = path.join(sessionsDir, "stale-session");
  fs.mkdirSync(staleSession, { recursive: true });
  fs.writeFileSync(path.join(staleSession, "scratch.txt"), "stale");
  const staleLedger = path.join(ledgerDir, "stale-session.json");
  fs.writeFileSync(staleLedger, JSON.stringify({
    v: 1,
    id: "stale-session",
    pids: [999999999],
    pgids: [999999998],
    scratchDirs: [staleSession],
  }));

  const liveSession = path.join(sessionsDir, "live-session");
  fs.mkdirSync(liveSession, { recursive: true });
  fs.writeFileSync(path.join(liveSession, "keep.txt"), "live");
  const liveLedger = path.join(ledgerDir, "live-session.json");
  fs.writeFileSync(liveLedger, JSON.stringify({
    v: 1,
    id: "live-session",
    pids: [process.pid],
    pgids: [],
    scratchDirs: [liveSession],
  }));

  fs.writeFileSync(lockPath, "stale-lock");
  fs.writeFileSync(socketPath, "stale-socket");

  const displayScript = writeScript(dir, "probe-display.mjs", `
    import fs from "node:fs";
    const [probe, socket, lock, staleSessionPath, staleLedgerPath, liveSessionPath, liveLedgerPath] = process.argv.slice(2);
    fs.writeFileSync(probe, JSON.stringify({
      lockExisted: fs.existsSync(lock),
      socketExisted: fs.existsSync(socket),
      staleSessionExisted: fs.existsSync(staleSessionPath),
      staleLedgerExisted: fs.existsSync(staleLedgerPath),
      liveSessionExisted: fs.existsSync(liveSessionPath),
      liveLedgerExisted: fs.existsSync(liveLedgerPath),
    }));
    fs.writeFileSync(socket, "fresh-socket");
    process.on("SIGTERM", () => process.exit(0));
    setInterval(() => {}, 1000);
  `);

  const supervisor = createSupervisor({
    socketPath,
    lockPath,
    x11Dir,
    sessionsDir,
    ledgerDir,
    home,
    files,
    log: () => {},
    graceMs: 300,
    totalStopMs: 600,
    killWaitMs: 500,
    services: [
      {
        name: "display",
        cmd: process.execPath,
        args: [
          displayScript, probeFile, socketPath, lockPath,
          staleSession, staleLedger, liveSession, liveLedger,
        ],
        stdio: "ignore",
      },
    ],
  });
  t.after(async () => {
    await supervisor.stop();
  });

  supervisor.start();
  await waitFor(() => fs.existsSync(probeFile), 5000, "service to start after startup sweep");
  const probe = JSON.parse(fs.readFileSync(probeFile, "utf8"));
  assert.deepEqual(probe, {
    lockExisted: false,
    socketExisted: false,
    staleSessionExisted: false,
    staleLedgerExisted: false,
    liveSessionExisted: true,
    liveLedgerExisted: true,
  });
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(staleSession), false);
  assert.equal(fs.existsSync(staleLedger), false);
  assert.equal(fs.existsSync(liveSession), true);
  assert.equal(fs.existsSync(liveLedger), true);
  assert.equal(fs.readFileSync(socketPath, "utf8"), "fresh-socket");
});

test("killGroup signals the negative process group id", () => {
  const calls = [];
  const originalKill = process.kill;
  process.kill = (pid, signal) => {
    calls.push([pid, signal]);
  };
  try {
    killGroup({ pid: 4242, kill() { throw new Error("should not be called"); } }, "SIGTERM");
  } finally {
    process.kill = originalKill;
  }
  assert.deepEqual(calls, [[-4242, "SIGTERM"]]);
});
