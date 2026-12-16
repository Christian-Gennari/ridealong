// Host takeover daemon, systemd containment, config and lifecycle tests.
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { HOST_ERROR, HOST_EVENTS, HOST_STATE } from "../../shared/host-protocol.mjs";
import { createLedgerStore } from "../../shared/ledger.mjs";
import { isPidAlive, sleep } from "../../shared/session-runtime.mjs";
import {
  ensureHostToken,
  loadHostConfig,
  probeHostEnvironment,
  saveHostConfig,
} from "../config.mjs";
import { createHostSessionAdapter } from "../containment.mjs";
import { createHostDaemon } from "../daemon.mjs";
import {
  createSystemdContainment,
  parseKernelVersion,
  sanitizeSessionSliceName,
} from "../systemd.mjs";

const execFileAsync = promisify(execFile);
const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nWQAAAAASUVORK5CYII=";

const tempDir = (t, prefix = "rh-") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const waitFor = async (predicate, timeoutMs = 4000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(20);
  }
  return await predicate();
};

const makeLogger = () => {
  const logs = [];
  return {
    logs,
    info: (...args) => logs.push(args.join(" ")),
    warn: (...args) => logs.push(args.join(" ")),
    error: (...args) => logs.push(args.join(" ")),
  };
};

const makeFakeSystemd = ({ available = true, swept = [] } = {}) => {
  const calls = [];
  let launchPid = spawnSync(process.execPath, ["-e", ""]).pid;
  const systemd = {
    calls,
    available,
    launchCalls: [],
    stopCalls: [],
    sweepCalls: [],
    launchError: null,
    isAvailable: async () => {
      calls.push(["isAvailable"]);
      if (systemd.available === "throw") {
        const err = new Error("systemd unavailable --unsafe-no-systemd");
        err.code = HOST_ERROR.SYSTEMD_UNAVAILABLE;
        throw err;
      }
      return Boolean(systemd.available);
    },
    launchInSessionSlice: async (params) => {
      systemd.launchCalls.push(params);
      if (systemd.launchError) throw systemd.launchError;
      const slice = sanitizeSessionSliceName(params.sessionId);
      const unit = `ridealong-app-${params.sessionId}-fake.scope`;
      return {
        pid: launchPid,
        pgid: launchPid,
        slice,
        unit,
        scope: unit,
      };
    },
    stopSessionSlice: async (sessionId, options) => {
      systemd.stopCalls.push({ sessionId, options });
      return {
        slice: sanitizeSessionSliceName(sessionId),
        stopped: true,
        cgroupKilled: true,
        remainingPids: [],
      };
    },
    sweepStaleSlices: async (options) => {
      systemd.sweepCalls.push(options);
      return { swept: [...swept] };
    },
  };
  return systemd;
};

const makeFakeDriver = () => {
  const calls = [];
  const state = {
    humanActive: false,
    humanReason: "",
    drag: false,
    keys: [],
    buttons: [],
  };
  return {
    calls,
    state,
    capabilities: async () => ({
      backend: "x11",
      capture: true,
      input: true,
      windows: true,
      atspi: true,
      overlay: false,
    }),
    humanStatus: async () => {
      calls.push(["humanStatus"]);
      return {
        active: state.humanActive,
        reason: state.humanReason,
        drag: state.drag,
        keys: state.keys,
        buttons: state.buttons,
      };
    },
    eventsPoll: async () => ({ events: [] }),
    panic: async (params) => {
      calls.push(["panic", params]);
      return { releasedKeys: ["ctrl"], releasedButtons: ["left"] };
    },
    releaseInput: async (params) => {
      calls.push(["releaseInput", params]);
      return { releasedKeys: ["shift"], releasedButtons: [] };
    },
    sessionCleanup: async (params) => {
      calls.push(["sessionCleanup", params]);
    },
    clipboardRestore: async (params) => {
      calls.push(["clipboardRestore", params]);
      return { restored: true };
    },
    leaseSet: async (params) => {
      calls.push(["leaseSet", params]);
      return { ok: true };
    },
    leaseRevoke: async (params) => {
      calls.push(["leaseRevoke", params]);
      return { ok: true };
    },
    screenshot: async () => ({
      data: PNG_1X1_BASE64,
      width: 1,
      height: 1,
      mimeType: "image/png",
      timestampMs: 111,
    }),
  };
};

const httpRequest = (url, { method = "GET", headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const u = new URL(url);
  const req = http.request({
    hostname: u.hostname,
    port: u.port,
    path: `${u.pathname}${u.search}`,
    method,
    headers,
  }, (res) => {
    let text = "";
    res.setEncoding("utf8");
    res.on("data", (chunk) => { text += chunk; });
    res.on("end", () => {
      let json = null;
      try { json = JSON.parse(text); } catch { json = null; }
      resolve({ status: res.statusCode, headers: res.headers, text, json });
    });
  });
  req.on("error", reject);
  if (body !== undefined) {
    req.write(typeof body === "string" ? body : JSON.stringify(body));
  }
  req.end();
});

const openSse = (url, token) => new Promise((resolve, reject) => {
  const req = http.get(url, {
    headers: { Authorization: `Bearer ${token}` },
  }, (res) => {
    if (res.statusCode !== 200) {
      reject(new Error(`SSE failed with status ${res.statusCode}`));
      return;
    }
    const events = [];
    let buffer = "";
    res.setEncoding("utf8");
    res.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        let eventName = "message";
        const dataLines = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("event:")) eventName = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length > 0) {
          let data = null;
          try { data = JSON.parse(dataLines.join("\n")); } catch { data = null; }
          events.push({ event: eventName, data });
        }
      }
    });
    res.on("error", () => {});
    resolve({
      req,
      res,
      events,
      close: () => { try { req.destroy(); } catch { /* ignore */ } },
    });
  });
  req.on("error", reject);
});

const unixRequest = (sockPath, payload) => new Promise((resolve, reject) => {
  const sock = net.createConnection(sockPath);
  let buffer = "";
  const timer = setTimeout(() => {
    try { sock.destroy(); } catch { /* ignore */ }
    reject(new Error("unix socket request timed out"));
  }, 2000);
  sock.setEncoding("utf8");
  sock.on("connect", () => {
    sock.write(`${JSON.stringify(payload)}\n`);
  });
  sock.on("data", (chunk) => {
    buffer += chunk;
    const index = buffer.indexOf("\n");
    if (index === -1) return;
    clearTimeout(timer);
    try {
      const parsed = JSON.parse(buffer.slice(0, index));
      sock.end();
      resolve(parsed);
    } catch (err) {
      sock.end();
      reject(err);
    }
  });
  sock.on("error", (err) => {
    clearTimeout(timer);
    reject(err);
  });
});

// ---------------------------------------------------------------------------
// Config and environment probe
// ---------------------------------------------------------------------------

test("config: defaults, atomic save with 0600/0700 permissions, reload and token persistence", (t) => {
  const tmp = tempDir(t, "rh-config-");
  const configDir = path.join(tmp, "cfg");
  const env = { ...process.env, RIDEALONG_CONFIG_DIR: configDir };
  const configFile = path.join(configDir, "host.json");

  const defaults = loadHostConfig({ env });
  assert.equal(defaults.port, 6086);
  assert.equal(defaults.bindHost, "127.0.0.1");
  assert.deepEqual(defaults.allowHosts, []);
  assert.equal(defaults.strictness, "strict");
  assert.equal(defaults.initialMode, "watch");
  assert.deepEqual(defaults.reclaim, { mode: "manual", idleMs: 15000 });
  assert.equal(defaults.unsafeNoSystemd, false);
  assert.equal(defaults.uinputEnabled, false);
  assert.equal(defaults.backend, "auto");
  assert.equal(defaults.presence, "minimal");
  assert.equal(defaults.token, undefined);

  const saved = saveHostConfig({
    port: 6090,
    bindHost: "127.0.0.1",
    allowHosts: ["desk.local", " desk.local ", ""],
    strictness: "careful",
    initialMode: "watch",
    reclaim: { mode: "idle", idleMs: 1000 },
    unsafeNoSystemd: true,
    uinputEnabled: true,
    backend: "wayland",
    presence: "full",
  }, { env });

  assert.equal(saved.port, 6090);
  assert.deepEqual(saved.allowHosts, ["desk.local"]);
  assert.equal(saved.reclaim.mode, "idle");
  assert.equal(saved.reclaim.idleMs, 5000, "idle reclaim clamps to minimum threshold");
  assert.equal(fs.statSync(configFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(configDir).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(configDir), ["host.json"], "no temp file left behind");

  const reloaded = loadHostConfig({ env });
  assert.equal(reloaded.port, 6090);
  assert.deepEqual(reloaded.allowHosts, ["desk.local"]);
  assert.equal(reloaded.strictness, "careful");
  assert.equal(reloaded.unsafeNoSystemd, true);
  assert.equal(reloaded.uinputEnabled, true);
  assert.equal(reloaded.backend, "wayland");
  assert.equal(reloaded.presence, "full");

  const token = ensureHostToken(reloaded, { env });
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(fs.statSync(configFile).mode & 0o777, 0o600);
  assert.equal(loadHostConfig({ env }).token, token);
  assert.equal(ensureHostToken(reloaded, { env }), token, "second call keeps the token");

  fs.writeFileSync(configFile, "{not json", { mode: 0o600 });
  assert.throws(() => loadHostConfig({ env }), (err) => err.code === "invalid_host_config");
});

test("config: probeHostEnvironment detects session, kernel, input permission and tools", () => {
  const wayland = probeHostEnvironment({
    env: {
      XDG_SESSION_TYPE: "wayland",
      WAYLAND_DISPLAY: "wayland-0",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      PATH: "/usr/bin",
    },
    release: "6.8.0-45-generic",
    accessSync: () => {},
    commandExists: (name) => name === "systemctl" || name === "systemd-run",
  });
  assert.equal(wayland.backend, "wayland");
  assert.equal(wayland.sessionType, "wayland");
  assert.equal(wayland.waylandDisplay, "wayland-0");
  assert.equal(wayland.dbusSessionBusAddress, "unix:path=/run/user/1000/bus");
  assert.deepEqual(wayland.kernel, {
    major: 6,
    minor: 8,
    supportsCgroupKill: true,
  });
  assert.equal(wayland.input.readable, true);
  assert.equal(wayland.input.remediation, "");
  assert.equal(wayland.systemd.available, true);
  assert.deepEqual(wayland.remediation, []);

  const x11 = probeHostEnvironment({
    env: { XDG_SESSION_TYPE: "x11", DISPLAY: ":0", PATH: "/usr/bin" },
    release: "5.13.0-1-generic",
    accessSync: () => { throw new Error("EACCES"); },
    commandExists: (name) => name === "systemctl",
  });
  assert.equal(x11.backend, "x11");
  assert.equal(x11.kernel.supportsCgroupKill, false);
  assert.equal(x11.input.readable, false);
  assert.match(x11.input.remediation, /'input' group/u);
  assert.match(x11.input.remediation, /uaccess/u);
  assert.equal(x11.systemd.systemctl, true);
  assert.equal(x11.systemd.systemdRun, false);
  assert.equal(x11.systemd.available, false);
  assert.ok(x11.remediation.some((line) => line.includes("--unsafe-no-systemd")));

  const sway = probeHostEnvironment({
    env: { SWAYSOCK: "/run/user/1000/sway-ipc.sock" },
    release: "5.14.0",
    accessSync: () => {},
    commandExists: () => true,
  });
  assert.equal(sway.backend, "wayland");
});

// ---------------------------------------------------------------------------
// Systemd containment (fake runner)
// ---------------------------------------------------------------------------

test("systemd: parseKernelVersion and cgroup.kill gating", () => {
  assert.deepEqual(parseKernelVersion("5.13.19"), {
    major: 5,
    minor: 13,
    supportsCgroupKill: false,
  });
  assert.equal(parseKernelVersion("5.14.0-generic").supportsCgroupKill, true);
  assert.equal(parseKernelVersion("6.8.0-147-generic").supportsCgroupKill, true);
  assert.equal(parseKernelVersion("4.19.0").supportsCgroupKill, false);
  assert.equal(parseKernelVersion("not-a-version").supportsCgroupKill, false);
});

test("systemd: sanitizeSessionSliceName produces safe systemd slice names", () => {
  assert.equal(sanitizeSessionSliceName("sess-1"), "ridealong-sess-1.slice");
  assert.equal(sanitizeSessionSliceName("abc.def"), "ridealong-abc-def.slice");
  const nasty = sanitizeSessionSliceName("a; rm -rf / $HOME");
  assert.match(nasty, /^ridealong-[A-Za-z0-9_-]+\.slice$/u);
  assert.ok(!nasty.includes(" "));
  assert.ok(!nasty.includes(";"));
  assert.throws(() => sanitizeSessionSliceName(""), { code: "EINVAL" });
});

test("systemd: availability handles running/degraded and refuses without --unsafe-no-systemd", async () => {
  const unavailableCalls = [];
  const unavailableRunner = async (bin, args) => {
    unavailableCalls.push([bin, ...args]);
    return { code: 1, stdout: "", stderr: "Failed to connect to bus: no medium found" };
  };
  const strict = createSystemdContainment({ runner: unavailableRunner, unsafeNoSystemd: false });
  await assert.rejects(
    strict.isAvailable(),
    (err) => err.code === HOST_ERROR.SYSTEMD_UNAVAILABLE
      && err.message.includes("--unsafe-no-systemd")
      && err.details.remediation.includes("--unsafe-no-systemd"),
  );
  assert.ok(unavailableCalls.some((call) => call.includes("is-system-running")));
  assert.ok(unavailableCalls.some((call) => call.includes("show-environment")));

  const unsafe = createSystemdContainment({ runner: unavailableRunner, unsafeNoSystemd: true });
  assert.equal(await unsafe.isAvailable(), false);

  const degraded = createSystemdContainment({
    runner: async (bin, args) => {
      if (args.includes("is-system-running")) return { code: 1, stdout: "degraded\n", stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    },
  });
  assert.equal(await degraded.isAvailable(), true);

  const showEnvFallback = createSystemdContainment({
    runner: async (bin, args) => {
      if (args.includes("is-system-running")) return { code: 1, stdout: "", stderr: "" };
      if (args.includes("show-environment")) return { code: 0, stdout: "PATH=/usr/bin\n", stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    },
  });
  assert.equal(await showEnvFallback.isAvailable(), true);
});

test("systemd: launchInSessionSlice builds argv-only systemd-run commands (no shell injection)", async () => {
  const spawnCalls = [];
  const runner = async (bin, args) => {
    if (args.includes("is-system-running")) return { code: 0, stdout: "running\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  runner.spawn = async (bin, args, options) => {
    spawnCalls.push({ bin, args, options });
    return { pid: 4242, pgid: 4242, stderr: "" };
  };
  const systemd = createSystemdContainment({
    runner,
    systemdRunBin: "/usr/bin/systemd-run",
    startupGraceMs: 0,
  });
  const dangerousArgs = [
    "; touch /tmp/ridealong-should-not-exist",
    "$(id)",
    "`id`",
    "a && b",
    "| cat",
  ];
  const launched = await systemd.launchInSessionSlice({
    sessionId: "sess-1",
    app: "echo",
    args: dangerousArgs,
    cwd: "/tmp",
    env: {
      PATH: process.env.PATH,
      DISPLAY: ":0",
      HOME: "/tmp/ridealong-home",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/private-session-bus",
      RIDEALONG_SESSION_ID: "sess-1",
    },
    description: "test launch",
  });

  assert.equal(launched.pid, 4242);
  assert.equal(launched.pgid, 4242);
  assert.equal(launched.slice, "ridealong-sess-1.slice");
  assert.match(launched.unit, /^ridealong-app-sess-1-[0-9a-f]{8}\.scope$/u);
  assert.equal(launched.scope, launched.unit);
  assert.equal(spawnCalls.length, 1);

  const call = spawnCalls[0];
  assert.equal(call.bin, "/usr/bin/systemd-run");
  assert.equal(call.options.shell, false);
  assert.equal(call.options.detached, true);
  assert.equal(call.options.env.RIDEALONG_SESSION_ID, "sess-1");

  const separator = call.args.indexOf("--");
  assert.ok(separator > 0, "argv contains -- separator");
  const prefix = call.args.slice(0, separator);
  assert.ok(prefix.includes("--user"));
  assert.ok(prefix.includes("--scope"));
  assert.ok(prefix.includes("--quiet"));
  assert.ok(prefix.includes("--collect"));
  assert.ok(prefix.includes("--slice=ridealong-sess-1.slice"));
  assert.ok(prefix.includes(`--unit=${launched.unit}`));
  assert.ok(prefix.includes("--working-directory=/tmp"));
  assert.ok(prefix.includes("--setenv=RIDEALONG_SESSION_ID=sess-1"));
  assert.ok(prefix.includes("--setenv=DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/private-session-bus"));
  assert.equal(call.options.env.DBUS_SESSION_BUS_ADDRESS, undefined, "systemd-run itself must not use the app's private bus");
  assert.equal(call.args[separator + 1], "echo");
  assert.deepEqual(call.args.slice(separator + 2), dangerousArgs);
  assert.equal(fs.existsSync("/tmp/ridealong-should-not-exist"), false);
});

test("systemd: stopSessionSlice writes cgroup.kill on 5.14+ and skips it on 5.13", async (t) => {
  for (const [release, expectKill] of [["5.13.0", false], ["5.14.0", true], ["6.8.0", true]]) {
    const tmp = tempDir(t, `rh-cg-${release}-`);
    const cgroupRoot = path.join(tmp, "cgroup");
    const rel = "/user.slice/ridealong.slice/ridealong-sess-1.slice";
    const sliceDir = path.join(cgroupRoot, "user.slice", "ridealong.slice", "ridealong-sess-1.slice");
    fs.mkdirSync(sliceDir, { recursive: true });
    const killFile = path.join(sliceDir, "cgroup.kill");
    fs.writeFileSync(killFile, "");

    const calls = [];
    const runner = async (bin, args) => {
      calls.push([bin, ...args]);
      if (args.includes("show")) return { code: 0, stdout: `${rel}\n`, stderr: "" };
      if (args.includes("stop")) return { code: 0, stdout: "", stderr: "" };
      if (args.includes("list-units")) return { code: 0, stdout: "", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const systemd = createSystemdContainment({
      runner,
      cgroupRoot,
      kernelRelease: release,
    });
    const result = await systemd.stopSessionSlice("sess-1", { termMs: 100 });
    assert.equal(result.slice, "ridealong-sess-1.slice");
    assert.equal(result.stopped, true);
    assert.deepEqual(result.remainingPids, []);
    assert.equal(result.cgroupKilled, expectKill, `cgroup.kill gating on ${release}`);
    assert.equal(fs.readFileSync(killFile, "utf8"), expectKill ? "1" : "");
    assert.ok(calls.some((call) => call.includes("stop") && call.includes("ridealong-sess-1.slice")));
    assert.ok(calls.some((call) => call.includes("list-units") && call.includes("ridealong-sess-1.slice")));
  }
});

test("systemd: sweepStaleSlices stops only slices not in activeSessionIds", async () => {
  const stopped = [];
  const runner = async (bin, args) => {
    if (args.includes("ridealong-*.slice")) {
      return {
        code: 0,
        stdout: [
          "ridealong-host.slice loaded active active Slice /ridealong/host",
          "ridealong-host-active.slice loaded active active Slice /ridealong/host/active",
          "ridealong-old.slice loaded active active Slice /ridealong/old",
          "",
        ].join("\n"),
        stderr: "",
      };
    }
    if (args.includes("stop")) {
      stopped.push(args[args.length - 1]);
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args.includes("show")) return { code: 0, stdout: "", stderr: "" };
    if (args.includes("list-units")) return { code: 0, stdout: "", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const systemd = createSystemdContainment({ runner });
  const result = await systemd.sweepStaleSlices({ activeSessionIds: ["host-active"] });
  assert.deepEqual(result.swept, ["ridealong-old.slice"]);
  assert.deepEqual(stopped, ["ridealong-old.slice"], "active leaf and its ancestor slice are preserved");
});

// ---------------------------------------------------------------------------
// Containment adapter
// ---------------------------------------------------------------------------

test("containment: systemd launch records ledger resources and cleanup follows ordered pipeline", async (t) => {
  const tmp = tempDir(t, "rh-cont-");
  const ledger = createLedgerStore({ dir: path.join(tmp, "ledger") });
  const sessionsRoot = path.join(tmp, "sessions");
  const systemd = makeFakeSystemd();
  const calls = [];
  const driver = {
    releaseInput: async (params) => { calls.push(["releaseInput", params]); return {}; },
    sessionCleanup: async (params) => { calls.push(["sessionCleanup", params]); },
    clipboardRestore: async (params) => { calls.push(["clipboardRestore", params]); return { restored: true }; },
  };
  const adapter = createHostSessionAdapter({
    driver,
    ledger,
    systemd,
    sessionsRoot,
    logger: makeLogger(),
  });

  const scratch = adapter.prepareSessionScratch("sess-1");
  assert.ok(fs.existsSync(scratch.sessionDir));
  assert.ok(fs.existsSync(scratch.home));
  adapter.recordClipboardWrite("sess-1", { previousText: "before", writtenText: "agent text" });

  const launched = await adapter.launchApp({
    sessionId: "sess-1",
    app: "xterm",
    args: ["-e", "true"],
  });
  assert.equal(launched.containment, "systemd");
  assert.equal(launched.slice, "ridealong-sess-1.slice");
  assert.equal(systemd.launchCalls.length, 1);
  assert.equal(systemd.launchCalls[0].cwd, scratch.home);
  assert.equal(systemd.launchCalls[0].env.RIDEALONG_SESSION_ID, "sess-1");

  const record = ledger.read("sess-1");
  assert.equal(record.slice, "ridealong-sess-1.slice");
  assert.equal(record.unit, launched.unit);
  assert.deepEqual(record.units, [launched.unit]);
  assert.deepEqual(record.pids, [launched.pid]);
  assert.deepEqual(record.pgids, [launched.pgid]);
  assert.ok(record.scratchDirs.includes(scratch.sessionDir));

  calls.length = 0;
  const cleanup = await adapter.cleanupDesktopSession("sess-1", { termMs: 100 });
  assert.deepEqual(calls.map((entry) => entry[0]), [
    "releaseInput",
    "sessionCleanup",
    "clipboardRestore",
  ]);
  assert.equal(systemd.stopCalls.length, 1);
  assert.equal(systemd.stopCalls[0].sessionId, "sess-1");
  assert.equal(cleanup.verified, true);
  assert.equal(cleanup.slice, "ridealong-sess-1.slice");
  assert.deepEqual(cleanup.remainingPids, []);
  assert.deepEqual(cleanup.remainingPgids, []);
  assert.deepEqual(cleanup.remainingDirs, []);
  assert.equal(cleanup.clipboardRestored, true);
  assert.equal(cleanup.releasedInput, true);
  assert.equal(cleanup.cgroupKilled, true);
  assert.equal(fs.existsSync(scratch.sessionDir), false);
  assert.deepEqual(calls.find((entry) => entry[0] === "clipboardRestore")[1], {
    sessionId: "sess-1",
    expectedCurrent: "agent text",
    restoreText: "before",
  });
  assert.equal(ledger.read("sess-1").status, "verified");
});

test("containment: clipboard restore is skipped when the agent did not write clipboard", async (t) => {
  const tmp = tempDir(t, "rh-cont-clip-");
  const ledger = createLedgerStore({ dir: path.join(tmp, "ledger") });
  const systemd = makeFakeSystemd();
  let restoreCalls = 0;
  const driver = {
    releaseInput: async () => ({}),
    sessionCleanup: async () => {},
    clipboardRestore: async () => { restoreCalls += 1; return { restored: true }; },
  };
  const adapter = createHostSessionAdapter({
    driver,
    ledger,
    systemd,
    sessionsRoot: path.join(tmp, "sessions"),
    logger: makeLogger(),
  });
  await adapter.launchApp({ sessionId: "sess-2", app: "xterm", args: ["-e", "true"] });
  const cleanup = await adapter.cleanupDesktopSession("sess-2", { termMs: 100 });
  assert.equal(cleanup.verified, true);
  assert.equal(cleanup.clipboardRestored, false);
  assert.equal(restoreCalls, 0);
});

test("containment: sweepStaleSessions stops stale slices, ledgers, scratch dirs and keepers", async (t) => {
  const tmp = tempDir(t, "rh-sweep-");
  const ledger = createLedgerStore({ dir: path.join(tmp, "ledger") });
  const sessionsRoot = path.join(tmp, "sessions");
  const staleDir = path.join(sessionsRoot, "stale-1");
  fs.mkdirSync(path.join(staleDir, "home"), { recursive: true });
  fs.writeFileSync(path.join(staleDir, "home", "leftover.txt"), "x");
  const leftoverDir = path.join(sessionsRoot, "leftover-dir");
  fs.mkdirSync(leftoverDir, { recursive: true });
  fs.writeFileSync(path.join(leftoverDir, "junk"), "y");

  const deadKeeper = spawnSync(process.execPath, ["-e", ""]).pid;
  ledger.write({
    id: "stale-1",
    status: "active",
    slice: "ridealong-stale-1.slice",
    units: ["ridealong-app-stale-1-a.scope"],
    containment: "systemd",
    pids: [],
    pgids: [],
    scratchDirs: [staleDir],
    keeper: { pid: deadKeeper, slice: "ridealong-stale-1.slice" },
  });

  const systemd = makeFakeSystemd({ swept: ["ridealong-old.slice"] });
  const adapter = createHostSessionAdapter({
    driver: {},
    ledger,
    systemd,
    sessionsRoot,
    logger: makeLogger(),
  });
  const result = await adapter.sweepStaleSessions({ activeSessionIds: [] });
  assert.deepEqual(result.sweptSessions, ["stale-1"]);
  assert.deepEqual(result.sweptSlices, ["ridealong-old.slice"]);
  assert.deepEqual(systemd.sweepCalls, [{ activeSessionIds: [] }]);
  assert.equal(systemd.stopCalls[0].sessionId, "stale-1");
  assert.equal(ledger.read("stale-1"), null);
  assert.equal(fs.existsSync(staleDir), false);
  assert.equal(fs.existsSync(leftoverDir), false);
});

test("containment: refuses launch when systemd is unavailable without unsafeNoSystemd", async (t) => {
  const tmp = tempDir(t, "rh-refuse-");
  const ledger = createLedgerStore({ dir: path.join(tmp, "ledger") });
  const systemd = makeFakeSystemd({ available: "throw" });
  const adapter = createHostSessionAdapter({
    driver: {},
    ledger,
    systemd,
    sessionsRoot: path.join(tmp, "sessions"),
    logger: makeLogger(),
  });
  await assert.rejects(
    adapter.launchApp({ sessionId: "sess-3", app: "sleep", args: ["5"] }),
    (err) => err.code === HOST_ERROR.SYSTEMD_UNAVAILABLE && err.message.includes("--unsafe-no-systemd"),
  );
  assert.equal(ledger.read("sess-3").pids.length, 0);
  assert.equal(systemd.launchCalls.length, 0);
});

test("containment: unsafeNoSystemd falls back to PGID containment with a warning", async (t) => {
  const tmp = tempDir(t, "rh-unsafe-");
  const ledger = createLedgerStore({ dir: path.join(tmp, "ledger") });
  const systemd = makeFakeSystemd({ available: "throw" });
  const logger = makeLogger();
  const adapter = createHostSessionAdapter({
    driver: {},
    ledger,
    systemd,
    sessionsRoot: path.join(tmp, "sessions"),
    unsafeNoSystemd: true,
    logger,
  });
  const launched = await adapter.launchApp({
    sessionId: "sess-4",
    app: process.execPath,
    args: ["-e", "setInterval(() => {}, 1000)"],
    startupGraceMs: 150,
  });
  assert.equal(launched.containment, "pgid");
  assert.equal(launched.slice, null);
  assert.ok(isPidAlive(launched.pid));
  assert.ok(logger.logs.some((line) => line.includes("--unsafe-no-systemd")));
  const record = ledger.read("sess-4");
  assert.equal(record.containment, "pgid");
  assert.ok(record.pids.includes(launched.pid));
  assert.equal(systemd.launchCalls.length, 0);

  const cleanup = await adapter.cleanupDesktopSession("sess-4", { termMs: 500 });
  assert.equal(cleanup.verified, true);
  assert.equal(cleanup.slice, null);
  assert.equal(systemd.stopCalls.length, 0);
  assert.equal(isPidAlive(launched.pid), false);
});

test("containment: keeper starts detached and disarmKeeper stops it", async (t) => {
  const tmp = tempDir(t, "rh-keeper-");
  const ledger = createLedgerStore({ dir: path.join(tmp, "ledger") });
  const keeperScript = path.join(tmp, "keeper.mjs");
  fs.writeFileSync(keeperScript, "#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n", { mode: 0o755 });
  const watchSockPath = path.join(tmp, "watch.sock");
  const adapter = createHostSessionAdapter({
    driver: {},
    ledger,
    systemd: makeFakeSystemd(),
    sessionsRoot: path.join(tmp, "sessions"),
    keeperBin: keeperScript,
    watchSockPath,
    logger: makeLogger(),
  });
  t.after(() => {
    try {
      const keeper = ledger.read("sess-keeper");
      if (keeper?.keeper?.pid) process.kill(keeper.keeper.pid, "SIGKILL");
    } catch { /* ignore */ }
  });
  adapter.prepareSessionScratch("sess-keeper");
  const info = adapter.startKeeper("sess-keeper");
  assert.ok(info && info.pid > 0);
  assert.equal(info.slice, "ridealong-sess-keeper.slice");
  assert.ok(isPidAlive(info.pid));
  assert.equal(ledger.read("sess-keeper").keeper.pid, info.pid);
  assert.equal(adapter.disarmKeeper("sess-keeper"), true);
  assert.equal(await waitFor(() => !isPidAlive(info.pid), 2000), true);
});

test("containment: real systemd-run --user kills double-forked setsid child and removes slice", async (t) => {
  const real = createSystemdContainment({ logger: makeLogger(), startupGraceMs: 100 });
  let available = false;
  try {
    available = await real.isAvailable();
  } catch (err) {
    if (err?.code === HOST_ERROR.SYSTEMD_UNAVAILABLE) {
      t.skip("systemd user manager is not available on this host");
      return;
    }
    throw err;
  }
  if (!available) {
    t.skip("systemd user manager is not available on this host");
    return;
  }

  const tmp = tempDir(t, "rh-real-");
  const sessionId = `hostreal${process.pid}${Date.now().toString(36)}`;
  const slice = sanitizeSessionSliceName(sessionId);
  const pidFile = path.join(tmp, "escaped.pid");
  const helper = path.join(tmp, "escape.mjs");
  fs.writeFileSync(helper, [
    "import { spawn } from 'node:child_process';",
    "import fs from 'node:fs';",
    "const pidFile = process.argv[2];",
    "const child = spawn('setsid', ['sleep', '60'], { detached: false, stdio: 'ignore' });",
    "child.unref();",
    "fs.writeFileSync(pidFile, String(child.pid));",
    "process.exit(0);",
    "",
  ].join("\n"));

  let escapedPid = 0;
  t.after(async () => {
    try { await real.stopSessionSlice(sessionId, { termMs: 500 }); } catch { /* ignore */ }
    if (escapedPid > 0) {
      try { process.kill(escapedPid, "SIGKILL"); } catch { /* ignore */ }
    }
  });

  const launched = await real.launchInSessionSlice({
    sessionId,
    app: process.execPath,
    args: [helper, pidFile],
    cwd: tmp,
    env: { ...process.env, RIDEALONG_SESSION_ID: sessionId },
    description: "real systemd containment test",
  });
  assert.equal(launched.slice, slice);
  assert.match(launched.unit, /^ridealong-app-hostreal[A-Za-z0-9_-]+\.scope$/u);

  assert.equal(await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim() !== "", 5000), true);
  escapedPid = Number(fs.readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isInteger(escapedPid) && escapedPid > 0);
  assert.equal(await waitFor(() => isPidAlive(escapedPid), 2000), true, "escaped grandchild is alive");

  const cgroupPath = await real.resolveCgroup(slice);
  if (cgroupPath) {
    assert.ok(real.enumerateCgroupPids(cgroupPath).includes(escapedPid), "escaped child is inside session slice cgroup");
  }

  const stopResult = await real.stopSessionSlice(sessionId, { termMs: 2000 });
  assert.equal(stopResult.slice, slice);
  assert.equal(stopResult.stopped, true);
  assert.deepEqual(stopResult.remainingPids, []);
  assert.equal(await waitFor(() => !isPidAlive(escapedPid), 3000), true, "escaped grandchild is dead after slice stop");

  const list = await execFileAsync("systemctl", ["--user", "list-units", "--plain", "--no-legend", slice]);
  assert.equal(list.stdout.trim(), "", "slice is gone from user manager");
  assert.equal(await real.resolveCgroup(slice), null);
});

// ---------------------------------------------------------------------------
// Host daemon HTTP/SSE
// ---------------------------------------------------------------------------

test("daemon: HTTP auth, host checks, lease/human/panic/resume lifecycle, SSE and cleanup", async (t) => {
  const tmp = tempDir(t, "rh-daemon-");
  const ledger = createLedgerStore({ dir: path.join(tmp, "ledger") });
  const sessionsRoot = path.join(tmp, "sessions");
  const daemonSock = path.join(tmp, "host.sock");
  const driver = makeFakeDriver();
  const systemd = makeFakeSystemd({ available: true, swept: ["ridealong-stale.slice"] });
  const token = "secret-host-token-1234567890";
  const logger = makeLogger();
  const probe = {
    platform: "linux",
    sessionType: "x11",
    waylandDisplay: "",
    display: ":0",
    swaySock: "",
    hyprlandInstanceSignature: "",
    dbusSessionBusAddress: "",
    backend: "x11",
    kernel: { major: 6, minor: 8, supportsCgroupKill: true },
    input: { path: "/dev/input", readable: true, remediation: "" },
    systemd: { systemctl: true, systemdRun: true, available: true },
    remediation: [],
  };

  const daemon = createHostDaemon({
    config: {
      port: 0,
      bindHost: "127.0.0.1",
      allowHosts: [],
      strictness: "strict",
      initialMode: "watch",
      reclaim: { mode: "manual", idleMs: 15000 },
      unsafeNoSystemd: false,
      uinputEnabled: false,
      backend: "auto",
    },
    token,
    driver,
    ledger,
    systemd,
    sessionsRoot,
    daemonSock,
    probe,
    logger,
    pollIntervalMs: 30,
    viewer: false,
  });

  let sse = null;
  t.after(async () => {
    sse?.close();
    await daemon.stop();
  });

  const info = await daemon.start();
  assert.ok(info.port > 0);
  assert.equal(info.state, "watch");
  const base = `http://127.0.0.1:${info.port}`;
  const auth = { Authorization: `Bearer ${token}` };

  // Startup sweep ran.
  assert.deepEqual(daemon.getLastSweep().sweptSlices, ["ridealong-stale.slice"]);
  assert.deepEqual(systemd.sweepCalls, [{ activeSessionIds: [] }]);

  // Auth refusals.
  const noAuth = await httpRequest(`${base}/api/health`);
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.json.error, "unauthorized");
  const badToken = await httpRequest(`${base}/api/health`, { headers: { Authorization: "Bearer wrong" } });
  assert.equal(badToken.status, 401);
  const badHost = await httpRequest(`${base}/api/health`, { headers: { Host: "evil.example" } });
  assert.equal(badHost.status, 403);
  assert.equal(badHost.json.error, "forbidden_host");
  const badHostWithToken = await httpRequest(`${base}/api/health`, {
    headers: { Host: "evil.example", ...auth },
  });
  assert.equal(badHostWithToken.status, 200, "authenticated request may use a non-loopback Host");

  // Health + capabilities (query token and bearer token).
  const health = await httpRequest(`${base}/api/health?token=${token}`);
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.mode, "host");
  assert.equal(health.json.state, "watch");
  assert.equal(health.json.humanActive, false);
  assert.equal(health.json.panicActive, false);
  assert.equal(health.json.sessions, 0);
  assert.equal(health.json.closingSessions, 0);
  assert.equal(health.json.cleanupIncidents, 0);
  assert.equal(health.json.capabilities.mode, "host");
  assert.equal(health.json.capabilities.driver.backend, "x11");

  const caps = await httpRequest(`${base}/api/capabilities`, { headers: auth });
  assert.equal(caps.status, 200);
  assert.equal(caps.json.capabilities.mode, "host");
  assert.equal(caps.json.capabilities.kernel.supportsCgroupKill, true);

  const hostStatus = await httpRequest(`${base}/api/host/status`, { headers: auth });
  assert.equal(hostStatus.status, 200);
  assert.equal(hostStatus.json.status.state, "watch");
  assert.equal(hostStatus.json.status.strictness, "strict");

  // Keeper control socket.
  const ping = await unixRequest(daemonSock, { op: "ping" });
  assert.equal(ping.ok, true);
  assert.equal(ping.mode, "host");

  // SSE subscription.
  sse = await openSse(`${base}/api/events`, token);
  assert.equal(await waitFor(() => sse.events.some((ev) => ev.event === HOST_EVENTS.STATE)), true);
  const initialSse = sse.events.find((ev) => ev.event === HOST_EVENTS.STATE);
  assert.equal(initialSse.data.state, "watch");

  // Grant lease: watch -> agent_control.
  const lease = await httpRequest(`${base}/api/control/lease`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(lease.status, 200);
  assert.equal(lease.json.ok, true);
  assert.equal(lease.json.state, "agent_control");
  assert.match(lease.json.leaseToken, /^[0-9a-f]{32}$/u);
  assert.ok(driver.calls.some((call) => call[0] === "leaseSet"));
  assert.equal(await waitFor(async () => {
    const res = await httpRequest(`${base}/api/health`, { headers: auth });
    return res.json.state === "agent_control";
  }), true);
  assert.equal(await waitFor(() => sse.events.some((ev) => ev.event === HOST_EVENTS.STATE && ev.data.state === "agent_control")), true);

  // Simulated physical human input: state human_active, input released, manual mode never reclaims.
  driver.state.humanActive = true;
  driver.state.humanReason = "mouse_motion";
  assert.equal(await waitFor(async () => {
    const res = await httpRequest(`${base}/api/health`, { headers: auth });
    return res.json.state === "human_active" && res.json.humanActive === true;
  }), true);
  assert.ok(driver.calls.some((call) => call[0] === "releaseInput" && call[1]?.reason === "mouse_motion"));
  assert.equal(await waitFor(() => sse.events.some((ev) => ev.event === HOST_EVENTS.HUMAN_ACTIVE)), true);
  assert.equal(await waitFor(() => sse.events.some((ev) => ev.event === HOST_EVENTS.STATE && ev.data.state === "human_active")), true);

  driver.state.humanActive = false;
  driver.state.humanReason = "";
  await sleep(120);
  const stillHuman = await httpRequest(`${base}/api/health`, { headers: auth });
  assert.equal(stillHuman.json.state, "human_active", "manual reclaim never silently resumes");
  assert.equal(stillHuman.json.humanActive, true);

  const blockedLease = await httpRequest(`${base}/api/control/lease`, {
    method: "POST",
    headers: auth,
    body: "{}",
  });
  assert.equal(blockedLease.status, 409);
  assert.equal(blockedLease.json.ok, false);
  assert.equal(blockedLease.json.error, HOST_ERROR.HUMAN_ACTIVE);

  // Explicit human hand-back with an active lease resumes agent control.
  const resumeHuman = await httpRequest(`${base}/api/control/resume`, {
    method: "POST",
    headers: auth,
    body: "{}",
  });
  assert.equal(resumeHuman.status, 200);
  assert.equal(resumeHuman.json.state, "agent_control");
  assert.equal(resumeHuman.json.status.humanActive, false);

  // Human input again, then panic.
  driver.state.humanActive = true;
  driver.state.humanReason = "keyboard";
  assert.equal(await waitFor(async () => {
    const res = await httpRequest(`${base}/api/health`, { headers: auth });
    return res.json.state === "human_active";
  }), true);

  const panic = await httpRequest(`${base}/api/panic`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ reason: "double_esc" }),
  });
  assert.equal(panic.status, 200);
  assert.equal(panic.json.ok, true);
  assert.equal(panic.json.status.state, "panic");
  assert.equal(panic.json.status.panicActive, true);
  assert.equal(panic.json.status.panicReason, "double_esc");
  assert.deepEqual(panic.json.releasedKeys, ["ctrl"]);
  assert.deepEqual(panic.json.releasedButtons, ["left"]);
  assert.ok(driver.calls.some((call) => call[0] === "panic" && call[1]?.reason === "double_esc"));
  assert.ok(driver.calls.some((call) => call[0] === "releaseInput" && call[1]?.reason === "double_esc"));
  assert.equal(await waitFor(() => sse.events.some((ev) => ev.event === HOST_EVENTS.PANIC)), true);
  assert.equal(await waitFor(() => sse.events.some((ev) => ev.event === HOST_EVENTS.STATE && ev.data.state === "panic")), true);

  const panicLease = await httpRequest(`${base}/api/control/lease`, {
    method: "POST",
    headers: auth,
    body: "{}",
  });
  assert.equal(panicLease.status, 409);
  assert.equal(panicLease.json.error, HOST_ERROR.PANIC_ACTIVE);

  // Resume from panic without a lease returns to watch.
  driver.state.humanActive = false;
  driver.state.humanReason = "";
  const resumePanic = await httpRequest(`${base}/api/control/resume`, {
    method: "POST",
    headers: auth,
    body: "{}",
  });
  assert.equal(resumePanic.status, 200);
  assert.equal(resumePanic.json.state, "watch");
  assert.equal(resumePanic.json.status.panicActive, false);

  // Lease then revoke returns to watch and releases input.
  const lease2 = await httpRequest(`${base}/api/control/lease`, {
    method: "POST",
    headers: auth,
    body: "{}",
  });
  assert.equal(lease2.status, 200);
  assert.equal(lease2.json.state, "agent_control");
  const revoke = await httpRequest(`${base}/api/control/revoke`, {
    method: "POST",
    headers: auth,
    body: "{}",
  });
  assert.equal(revoke.status, 200);
  assert.equal(revoke.json.state, "watch");
  assert.equal(revoke.json.status.state, "watch");

  // Session cleanup endpoint verifies clean teardown.
  const launched = await daemon.sessionAdapter.launchApp({
    sessionId: "sess-http",
    app: "xterm",
    args: ["-e", "true"],
  });
  assert.equal(launched.containment, "systemd");
  daemon.sessionAdapter.recordClipboardWrite("sess-http", {
    previousText: "old",
    writtenText: "new",
  });
  const scratchDir = path.join(sessionsRoot, "sess-http");
  assert.ok(fs.existsSync(scratchDir));

  const cleanup = await httpRequest(`${base}/api/session/cleanup`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ sessionId: "sess-http" }),
  });
  assert.equal(cleanup.status, 200);
  assert.equal(cleanup.json.ok, true);
  assert.equal(cleanup.json.sessionId, "sess-http");
  assert.equal(cleanup.json.verified, true);
  assert.equal(cleanup.json.slice, "ridealong-sess-http.slice");
  assert.deepEqual(cleanup.json.remainingPids, []);
  assert.deepEqual(cleanup.json.remainingPgids, []);
  assert.deepEqual(cleanup.json.remainingDirs, []);
  assert.equal(cleanup.json.clipboardRestored, true);
  assert.equal(cleanup.json.releasedInput, true);
  assert.ok(systemd.stopCalls.some((call) => call.sessionId === "sess-http"));
  assert.ok(driver.calls.some((call) => call[0] === "sessionCleanup" && call[1]?.sessionId === "sess-http"));
  assert.ok(driver.calls.some((call) => call[0] === "clipboardRestore" && call[1]?.sessionId === "sess-http"));
  assert.equal(fs.existsSync(scratchDir), false);

  const healthAfterCleanup = await httpRequest(`${base}/api/health`, { headers: auth });
  assert.equal(healthAfterCleanup.json.sessions, 0);
  assert.equal(healthAfterCleanup.json.closingSessions, 0);
  assert.equal(healthAfterCleanup.json.cleanupIncidents, 0);

  sse.close();
  sse = null;
  await daemon.stop();
  assert.equal(fs.existsSync(daemonSock), false, "keeper socket removed on stop");
});
