// Host CLI helpers: config and systemd unit install, argv-only systemctl calls,
// status formatting and permission guidance. No real systemd or network is used.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  UNIT_NAME,
  hostConfigFile,
  hostDisable,
  hostEnable,
  hostInstall,
  hostStart,
  hostStatus,
  hostStop,
  hostUnitFile,
  hostUninstall,
  parsePort,
  renderUnitFile,
} from "../host.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LAUNCHER = path.join(HERE, "..", "..", "ridealong");
const WINDOWS = process.platform === "win32";

const sandbox = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-host-cli-"));
  const env = {
    ...process.env,
    HOME: path.join(root, "home"),
    XDG_CONFIG_HOME: path.join(root, "config"),
    RIDEALONG_RUNTIME_DIR: path.join(root, "runtime"),
  };
  delete env.RIDEALONG_CONFIG_DIR;
  delete env.RIDEALONG_HOST_PID_FILE;
  delete env.XDG_RUNTIME_DIR;
  fs.mkdirSync(env.HOME, { recursive: true });
  return {
    root,
    env,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
};

const recorder = (statusFn = () => 0) => {
  const calls = [];
  const runCmd = (cmd, args) => {
    calls.push({ cmd, args: [...args] });
    const status = typeof statusFn === "function" ? statusFn(cmd, args) : statusFn;
    return { status, stdout: status === 0 && args.includes("is-active") ? "active\n" : "", stderr: "" };
  };
  runCmd.calls = calls;
  return runCmd;
};

test("host install writes a 0600 config and a systemd user unit pointing to host/daemon.mjs", (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const out = [];
  const runCmd = recorder();
  hostInstall({
    args: ["--port", "6123", "--allow-host", "Viewer.Example.com", "--allow-host", "proxy.example.com", "--uinput"],
    env: s.env,
    runCmd,
    out: (line) => out.push(line),
    repoRoot: "/opt/ridealong",
    nodePath: "/usr/bin/node",
  });

  const configFile = hostConfigFile(s.env);
  assert.ok(fs.existsSync(configFile));
  assert.equal(fs.statSync(configFile).mode & 0o777, 0o600);
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  assert.equal(config.port, 6123);
  assert.equal(config.bindHost, "0.0.0.0");
  assert.deepEqual(config.allowHosts, ["viewer.example.com", "proxy.example.com"]);
  assert.equal(config.uinputEnabled, true);
  assert.equal(config.backend, "auto");
  assert.equal(config.presence, "minimal");
  assert.equal(config.unsafeNoSystemd, false);
  assert.equal(config.initialMode, "watch");
  assert.match(config.token, /^[0-9a-f]{48}$/);

  const unitFile = hostUnitFile(s.env);
  assert.ok(unitFile.endsWith(path.join("systemd", "user", UNIT_NAME)));
  const unit = fs.readFileSync(unitFile, "utf8");
  assert.match(unit, /ExecStart="\/usr\/bin\/node" "\/opt\/ridealong\/host\/daemon\.mjs"/);
  assert.match(unit, /Environment=RIDEALONG_MODE=host/);
  assert.match(unit, /WantedBy=default\.target/);

  assert.deepEqual(runCmd.calls, [{ cmd: "systemctl", args: ["--user", "daemon-reload"] }]);
  const text = out.join("\n");
  assert.match(text, /Input group:/);
  assert.match(text, /Wayland portal:/);
  assert.match(text, /Token:/);
  assert.match(text, /:6123\//);
});

test("host install --unsafe-no-systemd skips the unit and daemon-reload", (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const out = [];
  const runCmd = recorder();
  hostInstall({ args: ["--unsafe-no-systemd", "--port", "6124"], env: s.env, runCmd, out: (line) => out.push(line) });
  const config = JSON.parse(fs.readFileSync(hostConfigFile(s.env), "utf8"));
  assert.equal(config.unsafeNoSystemd, true);
  assert.equal(fs.existsSync(hostUnitFile(s.env)), false);
  assert.equal(runCmd.calls.length, 0);
  assert.match(out.join("\n"), /degraded cleanup/i);
  assert.throws(() => parsePort("0"), /--port needs a port number/);
  assert.throws(() => parsePort("abc"), /--port needs a port number/);
});

test("start, stop, enable, disable and uninstall use argv-only systemctl calls", async (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const runCmd = recorder();
  const out = [];
  const say = (line) => out.push(line);
  hostInstall({ args: ["--port", "6125"], env: s.env, runCmd, out: say });
  const config = JSON.parse(fs.readFileSync(hostConfigFile(s.env), "utf8"));
  runCmd.calls.length = 0;

  await hostStart({ env: s.env, runCmd, out: say });
  assert.deepEqual(runCmd.calls.at(-1), { cmd: "systemctl", args: ["--user", "start", UNIT_NAME] });
  assert.match(out.join("\n"), new RegExp(`Viewer: http://127\\.0\\.0\\.1:6125/`));
  assert.match(out.join("\n"), new RegExp(`Token:  ${config.token}`));

  await hostStop({ env: s.env, runCmd, out: say });
  assert.deepEqual(runCmd.calls.at(-1), { cmd: "systemctl", args: ["--user", "stop", UNIT_NAME] });

  hostEnable({ env: s.env, runCmd, out: say });
  assert.deepEqual(runCmd.calls.at(-1), { cmd: "systemctl", args: ["--user", "enable", UNIT_NAME] });

  hostDisable({ env: s.env, runCmd, out: say });
  assert.deepEqual(runCmd.calls.at(-1), { cmd: "systemctl", args: ["--user", "disable", UNIT_NAME] });

  assert.ok(fs.existsSync(hostUnitFile(s.env)));
  await hostUninstall({ env: s.env, runCmd, out: say });
  assert.equal(fs.existsSync(hostUnitFile(s.env)), false);
  assert.ok(fs.existsSync(hostConfigFile(s.env)), "user config is kept");
  const argv = runCmd.calls.map((call) => call.args.join(" "));
  assert.ok(argv.includes(`--user disable ${UNIT_NAME}`));
  assert.ok(argv.includes(`--user stop ${UNIT_NAME}`));
  assert.ok(argv.includes("--user daemon-reload"));
  assert.ok(runCmd.calls.every((call) => call.cmd === "systemctl" && Array.isArray(call.args)));
});

test("stop falls back to signalling the daemon PID when systemd is unavailable", async (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const runtime = path.join(s.env.RIDEALONG_RUNTIME_DIR);
  fs.mkdirSync(runtime, { recursive: true });
  fs.writeFileSync(path.join(runtime, "host.pid"), "43210\n");
  const runCmd = recorder(() => 127);
  const killed = [];
  const out = [];
  await hostStop({
    env: s.env,
    runCmd,
    out: (line) => out.push(line),
    killFn: (pid, signal) => killed.push([pid, signal]),
  });
  assert.deepEqual(killed, [[43210, "SIGTERM"]]);
  assert.equal(fs.existsSync(path.join(runtime, "host.pid")), false);
  assert.match(out.join("\n"), /Stopped host daemon \(PID 43210\)/);
});

test("start --foreground launches node host/daemon.mjs directly", async (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const runCmd = recorder();
  hostInstall({ args: ["--port", "6126"], env: s.env, runCmd, out: () => {} });
  const daemon = path.join(s.root, "daemon.mjs");
  fs.writeFileSync(daemon, "process.exit(0);\n");
  const config = JSON.parse(fs.readFileSync(hostConfigFile(s.env), "utf8"));
  let spawned = null;
  const code = await hostStart({
    args: ["--foreground", "--port", "6127"],
    env: s.env,
    runCmd,
    out: () => {},
    nodePath: "/usr/bin/node",
    daemonPath: daemon,
    spawnFn: (file, args, options) => {
      spawned = { file, args, options };
      return { on(event, callback) { if (event === "exit") setImmediate(() => callback(0)); } };
    },
  });
  assert.equal(code, 0);
  assert.equal(spawned.file, "/usr/bin/node");
  assert.deepEqual(spawned.args, [daemon]);
  assert.equal(spawned.options.env.RIDEALONG_MODE, "host");
  assert.equal(spawned.options.env.HOST_MODE, "1");
  assert.equal(spawned.options.env.VIEWER_PORT, "6127");
  assert.equal(spawned.options.env.RIDEALONG_HOST_TOKEN, config.token);
  const saved = JSON.parse(fs.readFileSync(hostConfigFile(s.env), "utf8"));
  assert.equal(saved.port, 6127);
});

test("status prints host state, sessions, cleanup counters, capabilities and remediation", async (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const runCmd = recorder();
  hostInstall({ args: ["--port", "6128"], env: s.env, runCmd, out: () => {} });
  const config = JSON.parse(fs.readFileSync(hostConfigFile(s.env), "utf8"));
  let fetched = null;
  const fetchFn = async (url, init) => {
    fetched = { url, init };
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        state: "human_active",
        mode: "control",
        humanActive: true,
        humanReason: "physical mouse",
        panicActive: false,
        strictness: "strict",
        sessions: 2,
        closingSessions: 1,
        cleanupIncidents: 1,
        blockedInputCount: 3,
        capabilities: { backend: "wayland", capture: true, input: false, windows: true, portal: false },
      }),
    };
  };
  const out = [];
  await hostStatus({ env: s.env, runCmd, fetchFn, out: (line) => out.push(line) });
  assert.equal(fetched.url, "http://127.0.0.1:6128/api/health");
  assert.equal(fetched.init.headers.Authorization, `Bearer ${config.token}`);
  const text = out.join("\n");
  assert.match(text, /Service:\s+active/);
  assert.match(text, /State:\s+human_active/);
  assert.match(text, /Viewer mode:\s+control/);
  assert.match(text, /Human reason:\s+physical mouse/);
  assert.match(text, /Sessions:\s+2 active, 1 closing/);
  assert.match(text, /Cleanup:\s+1 incidents, 3 blocked inputs/);
  assert.match(text, /Backend:\s+wayland/);
  assert.match(text, /Capabilities:.*capture=yes/);
  assert.match(text, /input=no/);
  assert.match(text, /Input permission missing/);
  assert.match(text, /Wayland portal unavailable/);
  assert.match(text, /The human took over/);

  const panicOut = [];
  await hostStatus({
    env: s.env,
    runCmd: recorder((cmd, args) => (args.includes("is-active") ? 0 : 0)),
    out: (line) => panicOut.push(line),
    fetchFn: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ panicActive: true, panicReason: "Stop button", mode: "watch", sessions: 0, cleanupIncidents: 0 }),
    }),
  });
  assert.match(panicOut.join("\n"), /State:\s+panic/);
  assert.match(panicOut.join("\n"), /Panic reason:\s+Stop button/);
});

test("status reports stopped daemon and missing systemd with remediation hints", async (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const runCmd = recorder((cmd, args) => (args.includes("is-active") ? 3 : 0));
  const out = [];
  await hostStatus({
    env: s.env,
    runCmd,
    out: (line) => out.push(line),
    fetchFn: async () => { throw new Error("connect ECONNREFUSED"); },
  });
  const text = out.join("\n");
  assert.match(text, /Service:\s+inactive/);
  assert.match(text, /State:\s+stopped/);
  assert.match(text, /not answering: connect ECONNREFUSED/);
  assert.match(text, /ridealong host start/);
  assert.match(text, /systemd user unit is inactive/);

  const unit = renderUnitFile({ node: "/usr/bin/node", daemonPath: "/repo/host/daemon.mjs", configDir: "/home/me/.config/ridealong" });
  assert.match(unit, /WorkingDirectory="\/repo"/);
  assert.match(unit, /RIDEALONG_CONFIG_DIR=\/home\/me\/\.config\/ridealong/);
});

test("ridealong mcp --mode host runs mcp/ridealong-mcp.mjs directly without Docker", async (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  fs.writeFileSync(path.join(s.root, "docker-log"), "");
  const child = spawn(process.execPath, [LAUNCHER, "mcp", "--mode", "host"], {
    env: { ...s.env, FAKE_LOG: path.join(s.root, "docker-log") },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { err += chunk; });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) + "\n");
  child.stdin.end();
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error("mcp --mode host did not exit")); }, 5000);
    child.once("exit", (exitCode) => { clearTimeout(timer); resolve(exitCode); });
  });
  assert.equal(code, 0, err);
  const response = JSON.parse(out.trim().split("\n")[0]);
  const names = response.result.tools.map((tool) => tool.name);
  assert.ok(names.includes("desktop_capabilities"));
  assert.ok(names.includes("browser_handover"));
  assert.ok(!names.includes("browser_snapshot"));
  assert.equal(fs.readFileSync(path.join(s.root, "docker-log"), "utf8"), "");
});

test("ridealong connect --host registers the MCP command with --mode host", (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const bin = path.join(s.root, "bin");
  const log = path.join(s.root, "clients.jsonl");
  fs.mkdirSync(bin, { recursive: true });
  const fake = path.join(HERE, "fake-client.mjs");
  const script = `#!/bin/sh\nFAKE_NAME=claude exec "${process.execPath}" "${fake}" "$@"\n`;
  if (WINDOWS) {
    fs.writeFileSync(path.join(bin, "claude.cmd"), `@echo off\r\nset FAKE_NAME=claude\r\n"${process.execPath}" "${fake}" %*\r\n`);
  } else {
    fs.writeFileSync(path.join(bin, "claude"), script, { mode: 0o755 });
  }
  const env = { ...process.env, ...s.env, PATH: bin, FAKE_LOG: log };
  delete env.Path;
  const result = spawnSync(process.execPath, [LAUNCHER, "connect", "--host"], { env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const calls = fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const add = calls.find((entry) => entry.client === "claude" && entry.args[1] === "add");
  assert.ok(add, JSON.stringify(calls));
  const tail = add.args.slice(add.args.indexOf("--") + 1);
  assert.deepEqual(tail.slice(-5), ["mcp", "--mode", "host", "--agent", "Claude"]);
});
