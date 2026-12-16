// macOS host platform adapter: launchd LaunchAgent plist generation,
// argv-only launchctl install/start/stop/uninstall, PGID containment and
// TCC permission onboarding. Every command uses execFile/spawn with an
// argument array and shell: false; this file never builds shell strings.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const LAUNCH_AGENT_LABEL = "local.ridealong.host";
export const LAUNCH_AGENT_PLIST_NAME = "local.ridealong.host.plist";
export const DARWIN_CONTAINMENT = "process_group_launchd";
export const DARWIN_CONTAINMENT_LIMITATIONS = Object.freeze([
  "macOS lacks Linux cgroups; cleanup uses process groups and launchd",
]);

export const DARWIN_PERMISSION_REQUIREMENTS = Object.freeze([
  Object.freeze({
    id: "screen_recording",
    permission: "Screen Recording",
    name: "Screen Recording",
    required: true,
    pane: "System Settings > Privacy & Security > Screen Recording",
    remediation:
      "Open System Settings > Privacy & Security > Screen Recording and enable RideAlong, then restart the host agent.",
  }),
  Object.freeze({
    id: "accessibility",
    permission: "Accessibility",
    name: "Accessibility",
    required: true,
    pane: "System Settings > Privacy & Security > Accessibility",
    remediation:
      "Open System Settings > Privacy & Security > Accessibility and enable RideAlong.",
  }),
  Object.freeze({
    id: "input_monitoring",
    permission: "Input Monitoring",
    name: "Input Monitoring",
    required: true,
    pane: "System Settings > Privacy & Security > Input Monitoring",
    remediation:
      "Open System Settings > Privacy & Security > Input Monitoring and enable RideAlong, then restart the host agent.",
  }),
]);

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function validateArgv(programArguments, label = "programArguments", { allowEmpty = false } = {}) {
  if (!Array.isArray(programArguments) || (!allowEmpty && programArguments.length === 0)) {
    const err = new Error(`${label} must be ${allowEmpty ? "an array" : "a non-empty array"} of strings`);
    err.code = "EINVAL";
    throw err;
  }
  return programArguments.map((arg) => {
    if (typeof arg !== "string" || arg.length === 0 || arg.includes("\0")) {
      const err = new Error(`${label} entries must be non-empty strings without NUL bytes`);
      err.code = "EINVAL";
      throw err;
    }
    return arg;
  });
}

function validateString(value, name) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    const err = new Error(`${name} must be a non-empty string without NUL bytes`);
    err.code = "EINVAL";
    throw err;
  }
  return value;
}

export function defaultLaunchAgentPaths(homeDir = os.homedir()) {
  const agentDir = path.join(homeDir, "Library", "LaunchAgents");
  const logDir = path.join(homeDir, "Library", "Logs", "RideAlong");
  return {
    agentDir,
    plistName: LAUNCH_AGENT_PLIST_NAME,
    plistPath: path.join(agentDir, LAUNCH_AGENT_PLIST_NAME),
    logDir,
    stdoutPath: path.join(logDir, "host.out.log"),
    stderrPath: path.join(logDir, "host.err.log"),
  };
}

export function generateLaunchAgentPlist({
  label = LAUNCH_AGENT_LABEL,
  programArguments,
  runAtLoad = true,
  keepAlive = true,
  standardOutPath,
  standardErrorPath,
  workingDirectory,
  environmentVariables,
  homeDir = os.homedir(),
} = {}) {
  const safeLabel = validateString(label, "label");
  const args = validateArgv(
    programArguments ?? ["/usr/local/bin/ridealong", "host", "serve"],
    "programArguments",
  );
  const paths = defaultLaunchAgentPaths(homeDir);
  const stdoutPath = standardOutPath || paths.stdoutPath;
  const stderrPath = standardErrorPath || paths.stderrPath;
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${xmlEscape(safeLabel)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...args.map((arg) => `    <string>${xmlEscape(arg)}</string>`),
    "  </array>",
    "  <key>RunAtLoad</key>",
    `  <${runAtLoad ? "true" : "false"}/>`,
    "  <key>KeepAlive</key>",
    `  <${keepAlive ? "true" : "false"}/>`,
    "  <key>StandardOutPath</key>",
    `  <string>${xmlEscape(stdoutPath)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${xmlEscape(stderrPath)}</string>`,
  ];
  if (workingDirectory) {
    lines.push(
      "  <key>WorkingDirectory</key>",
      `  <string>${xmlEscape(validateString(workingDirectory, "workingDirectory"))}</string>`,
    );
  }
  if (environmentVariables && typeof environmentVariables === "object" && !Array.isArray(environmentVariables)) {
    const entries = Object.entries(environmentVariables)
      .filter(([key, value]) => typeof key === "string" && key && typeof value === "string");
    if (entries.length > 0) {
      lines.push("  <key>EnvironmentVariables</key>", "  <dict>");
      for (const [key, value] of entries) {
        lines.push(
          `    <key>${xmlEscape(key)}</key>`,
          `    <string>${xmlEscape(value)}</string>`,
        );
      }
      lines.push("  </dict>");
    }
  }
  lines.push("</dict>", "</plist>");
  return `${lines.join("\n")}\n`;
}

export const buildLaunchAgentPlist = generateLaunchAgentPlist;

function normalizeCommandResult(result) {
  if (result && typeof result === "object") {
    const rawCode = result.code ?? result.status;
    let code = Number.isFinite(Number(rawCode)) ? Number(rawCode) : 0;
    if (!Number.isFinite(Number(rawCode)) && result.error) {
      code = typeof result.error.code === "number" ? result.error.code : 1;
    }
    return {
      code,
      stdout: result.stdout === undefined || result.stdout === null ? "" : String(result.stdout),
      stderr: result.stderr === undefined || result.stderr === null ? "" : String(result.stderr),
      error: result.error || null,
    };
  }
  return { code: 0, stdout: "", stderr: "", error: null };
}

function defaultRunner(bin, args, options = {}) {
  return new Promise((resolve) => {
    const timeoutMs = Number.isFinite(Number(options.timeoutMs))
      ? Number(options.timeoutMs)
      : 15000;
    execFile(
      bin,
      args,
      {
        env: options.env || process.env,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        shell: false,
      },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        resolve({
          code,
          stdout: stdout === undefined ? "" : String(stdout),
          stderr: stderr === undefined ? "" : String(stderr),
          error: err || null,
        });
      },
    );
  });
}

async function runArgv(rawRunner, bin, args, options = {}) {
  if (typeof bin !== "string" || !bin || bin.includes("\0")) {
    const err = new Error("command binary must be a non-empty string");
    err.code = "EINVAL";
    throw err;
  }
  const argv = validateArgv(args, "command arguments");
  const runner = typeof rawRunner === "function" ? rawRunner : defaultRunner;
  const runOptions = {
    env: options.env || process.env,
    timeoutMs: options.timeoutMs ?? 15000,
    shell: false,
  };
  try {
    return normalizeCommandResult(await runner(bin, argv, runOptions));
  } catch (err) {
    return {
      code: typeof err?.code === "number" ? err.code : 1,
      stdout: "",
      stderr: err?.message ? String(err.message) : String(err),
      error: err,
    };
  }
}

export function currentUid() {
  return typeof process.getuid === "function" ? process.getuid() : 0;
}

export function launchdDomainTarget(uid = currentUid()) {
  const value = Number.isFinite(Number(uid)) ? Math.max(0, Math.trunc(Number(uid))) : 0;
  return `gui/${value}`;
}

export function buildLaunchctlBootstrapArgs({ plistPath, domain, domainTarget, uid } = {}) {
  const target = domain || domainTarget || launchdDomainTarget(uid);
  return ["bootstrap", validateString(target, "domain"), validateString(plistPath, "plistPath")];
}

export function buildLaunchctlBootoutArgs({ label = LAUNCH_AGENT_LABEL, domain, domainTarget, uid } = {}) {
  const target = domain || domainTarget || launchdDomainTarget(uid);
  return ["bootout", `${target}/${validateString(label, "label")}`];
}

export function buildLaunchctlKickstartArgs({ label = LAUNCH_AGENT_LABEL, domain, domainTarget, uid } = {}) {
  const target = domain || domainTarget || launchdDomainTarget(uid);
  return ["kickstart", "-k", `${target}/${validateString(label, "label")}`];
}

export function buildLaunchctlKillArgs({
  label = LAUNCH_AGENT_LABEL,
  signal = "SIGTERM",
  domain,
  domainTarget,
  uid,
} = {}) {
  const target = domain || domainTarget || launchdDomainTarget(uid);
  return ["kill", signal, `${target}/${validateString(label, "label")}`];
}

async function writePlistFile(fsm, plistPath, xml) {
  const dir = path.dirname(plistPath);
  if (typeof fsm.mkdirSync === "function") {
    fsm.mkdirSync(dir, { recursive: true, mode: 0o755 });
  }
  if (typeof fsm.writeFileSync === "function") {
    fsm.writeFileSync(plistPath, xml, { mode: 0o644, encoding: "utf8" });
  } else if (typeof fsm.promises?.writeFile === "function") {
    await fsm.promises.writeFile(plistPath, xml, { mode: 0o644, encoding: "utf8" });
  }
}

export async function installLaunchAgent({
  runner,
  launchctlRunner,
  launchctlBin = "launchctl",
  fsModule = fs,
  homeDir = os.homedir(),
  plistPath,
  plistXml,
  label = LAUNCH_AGENT_LABEL,
  programArguments,
  runAtLoad = true,
  keepAlive = true,
  standardOutPath,
  standardErrorPath,
  workingDirectory,
  environmentVariables,
  uid,
  domain,
  domainTarget,
  logger = console,
  timeoutMs,
} = {}) {
  const paths = defaultLaunchAgentPaths(homeDir);
  const finalPlistPath = plistPath || paths.plistPath;
  const xml = plistXml || generateLaunchAgentPlist({
    label,
    programArguments,
    runAtLoad,
    keepAlive,
    standardOutPath,
    standardErrorPath,
    workingDirectory,
    environmentVariables,
    homeDir,
  });
  const logDir = standardOutPath
    ? path.dirname(standardOutPath)
    : paths.logDir;
  const errDir = standardErrorPath
    ? path.dirname(standardErrorPath)
    : paths.logDir;
  try {
    fsModule.mkdirSync(logDir, { recursive: true, mode: 0o755 });
    fsModule.mkdirSync(errDir, { recursive: true, mode: 0o755 });
  } catch (err) {
    logger?.warn?.(`ridealong host: failed to prepare LaunchAgent log directory: ${err?.message || err}`);
  }
  await writePlistFile(fsModule, finalPlistPath, xml);
  const args = buildLaunchctlBootstrapArgs({
    plistPath: finalPlistPath,
    domain,
    domainTarget,
    uid,
  });
  const targetDomain = args[1];
  const result = await runArgv(runner || launchctlRunner, launchctlBin, args, { timeoutMs });
  return {
    ok: result.code === 0,
    label,
    plistPath: finalPlistPath,
    xml,
    domain: targetDomain,
    launchctlBin,
    args,
    result,
  };
}

export async function uninstallLaunchAgent({
  runner,
  launchctlRunner,
  launchctlBin = "launchctl",
  fsModule = fs,
  homeDir = os.homedir(),
  plistPath,
  label = LAUNCH_AGENT_LABEL,
  uid,
  domain,
  domainTarget,
  timeoutMs,
} = {}) {
  const paths = defaultLaunchAgentPaths(homeDir);
  const finalPlistPath = plistPath || paths.plistPath;
  const args = buildLaunchctlBootoutArgs({ label, domain, domainTarget, uid });
  const result = await runArgv(runner || launchctlRunner, launchctlBin, args, { timeoutMs });
  let removed = false;
  try {
    if (typeof fsModule.unlinkSync === "function") {
      fsModule.unlinkSync(finalPlistPath);
      removed = true;
    } else if (typeof fsModule.rmSync === "function") {
      fsModule.rmSync(finalPlistPath, { force: true });
      removed = true;
    }
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  return {
    ok: result.code === 0 || result.code === 3,
    label,
    plistPath: finalPlistPath,
    removed,
    launchctlBin,
    args,
    result,
  };
}

export async function startLaunchAgent({
  runner,
  launchctlRunner,
  launchctlBin = "launchctl",
  label = LAUNCH_AGENT_LABEL,
  uid,
  domain,
  domainTarget,
  timeoutMs,
} = {}) {
  const args = buildLaunchctlKickstartArgs({ label, domain, domainTarget, uid });
  const result = await runArgv(runner || launchctlRunner, launchctlBin, args, { timeoutMs });
  return { ok: result.code === 0, label, launchctlBin, args, result };
}

export async function stopLaunchAgent({
  runner,
  launchctlRunner,
  launchctlBin = "launchctl",
  label = LAUNCH_AGENT_LABEL,
  signal = "SIGTERM",
  uid,
  domain,
  domainTarget,
  timeoutMs,
} = {}) {
  const args = buildLaunchctlKillArgs({ label, signal, domain, domainTarget, uid });
  const result = await runArgv(runner || launchctlRunner, launchctlBin, args, { timeoutMs });
  return { ok: result.code === 0, label, launchctlBin, args, result };
}

export function darwinPermissionGuide({ appName = "RideAlong" } = {}) {
  const safeName = typeof appName === "string" && appName.trim() ? appName.trim() : "RideAlong";
  const requirements = DARWIN_PERMISSION_REQUIREMENTS.map((entry) => ({
    ...entry,
    remediation: entry.remediation.replaceAll("RideAlong", safeName),
  }));
  return {
    platform: "darwin",
    summary:
      "Grant Screen Recording, Accessibility and Input Monitoring in System Settings > Privacy & Security, then restart the RideAlong host agent.",
    requirements,
    permissions: requirements,
    panes: {
      screenRecording: "System Settings > Privacy & Security > Screen Recording",
      accessibility: "System Settings > Privacy & Security > Accessibility",
      inputMonitoring: "System Settings > Privacy & Security > Input Monitoring",
    },
  };
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

export function createDarwinContainment({
  runner,
  launchctlRunner,
  launchctlBin = "launchctl",
  label = LAUNCH_AGENT_LABEL,
  homeDir = os.homedir(),
  uid,
  domain,
  domainTarget,
  spawnFn,
  killFn,
  isAliveFn,
  sleepFn = defaultSleep,
  logger = console,
  appName = "RideAlong",
  termMs = 2000,
  killGraceMs = 500,
  pollMs = 25,
} = {}) {
  const sessions = new Map();
  const defaultKill = (target, signal) => process.kill(target, signal);
  const doKill = typeof killFn === "function" ? killFn : defaultKill;
  const doSpawn = typeof spawnFn === "function"
    ? spawnFn
    : (bin, args, spawnOptions) => spawn(bin, args, spawnOptions);
  const guide = darwinPermissionGuide({ appName });

  const signalPid = async (target, signal) => {
    try {
      const result = await doKill(target, signal);
      return result !== false;
    } catch (err) {
      if (err?.code !== "ESRCH") {
        logger?.warn?.(`ridealong host: process signal ${signal} failed: ${err?.message || err}`);
      }
      return false;
    }
  };

  const checkAlive = async (pgid) => {
    if (typeof isAliveFn === "function") {
      try {
        return Boolean(await isAliveFn(pgid));
      } catch {
        return false;
      }
    }
    try {
      await doKill(-pgid, 0);
      return true;
    } catch (err) {
      return err?.code === "EPERM";
    }
  };

  const normalizeSessionRecord = (sessionId, info) => {
    if (typeof sessionId !== "string" || !sessionId.trim()) {
      const err = new Error("sessionId must be a non-empty string");
      err.code = "EINVAL";
      throw err;
    }
    const source = typeof info === "number" ? { pid: info } : info || {};
    const pid = Number(source.pid);
    if (!Number.isInteger(pid) || pid <= 0) {
      const err = new Error("pid must be a positive integer");
      err.code = "EINVAL";
      throw err;
    }
    const rawPgid = Number(source.pgid ?? pid);
    const pgid = Number.isInteger(rawPgid) && rawPgid > 0 ? rawPgid : pid;
    return {
      sessionId,
      pid,
      pgid,
      app: source.app || null,
      args: Array.isArray(source.args) ? [...source.args] : [],
      startedAt: source.startedAt || Date.now(),
      containment: DARWIN_CONTAINMENT,
      launchdLabel: label,
    };
  };

  const trackSession = (sessionId, info) => {
    const record = normalizeSessionRecord(sessionId, info);
    sessions.set(sessionId, record);
    return { ...record, args: [...record.args] };
  };

  const launchInSession = async ({
    sessionId,
    app,
    args = [],
    argv,
    cwd,
    env,
    detached = true,
    stdio = "ignore",
  } = {}) => {
    if (typeof sessionId !== "string" || !sessionId.trim()) {
      const err = new Error("launchInSession requires a sessionId");
      err.code = "EINVAL";
      throw err;
    }
    if (typeof app !== "string" || !app || app.includes("\0")) {
      const err = new Error("Launch requires a non-empty executable without NUL bytes");
      err.code = "EINVAL";
      throw err;
    }
    const launchArgs = validateArgv(
      Array.isArray(argv) ? argv : Array.isArray(args) ? args : [],
      "launch arguments",
      { allowEmpty: true },
    );
    const spawnOptions = {
      cwd: typeof cwd === "string" && cwd ? cwd : undefined,
      env: env && typeof env === "object" ? { ...env } : { ...process.env },
      detached: detached !== false,
      shell: false,
      stdio: stdio || "ignore",
    };
    const child = await doSpawn(app, launchArgs, spawnOptions);
    const pid = Number(child?.pid);
    if (!Number.isInteger(pid) || pid <= 0) {
      const err = new Error("spawn did not report a process id");
      err.code = "ECHILD";
      throw err;
    }
    const rawPgid = Number(child?.pgid ?? pid);
    const pgid = Number.isInteger(rawPgid) && rawPgid > 0 ? rawPgid : pid;
    if (typeof child?.unref === "function") {
      try { child.unref(); } catch { /* ignore */ }
    }
    const record = trackSession(sessionId, { pid, pgid, app, args: launchArgs });
    return record;
  };

  const stopSession = async (sessionId, options = {}) => {
    const record = sessions.get(sessionId);
    if (!record) {
      return {
        sessionId,
        pid: null,
        pgid: null,
        stopped: true,
        signaled: [],
        remaining: [],
        launchdLabel: label,
      };
    }
    const effectiveTermMs = Number.isFinite(Number(options.termMs))
      ? Math.max(0, Number(options.termMs))
      : Math.max(0, Number(termMs) || 0);
    const effectiveKillGraceMs = Number.isFinite(Number(options.killGraceMs))
      ? Math.max(0, Number(options.killGraceMs))
      : Math.max(0, Number(killGraceMs) || 0);
    const effectivePollMs = Math.max(
      1,
      Number.isFinite(Number(options.pollMs)) ? Number(options.pollMs) : Number(pollMs) || 25,
    );
    const signaled = [];
    const send = async (signal) => {
      const sent = await signalPid(-record.pgid, signal);
      signaled.push(signal);
      return sent;
    };

    await send("SIGTERM");
    let alive = await checkAlive(record.pgid);
    if (alive && effectiveTermMs === 0) {
      alive = await checkAlive(record.pgid);
    }
    const termDeadline = Date.now() + effectiveTermMs;
    while (alive && Date.now() < termDeadline) {
      await sleepFn(effectivePollMs);
      alive = await checkAlive(record.pgid);
    }
    if (alive) {
      await send("SIGKILL");
      alive = await checkAlive(record.pgid);
      const killDeadline = Date.now() + effectiveKillGraceMs;
      while (alive && Date.now() < killDeadline) {
        await sleepFn(effectivePollMs);
        alive = await checkAlive(record.pgid);
      }
    }
    if (!alive) sessions.delete(sessionId);
    return {
      sessionId,
      pid: record.pid,
      pgid: record.pgid,
      app: record.app,
      stopped: !alive,
      signaled,
      remaining: alive ? [record.pid] : [],
      launchdLabel: label,
      cleanup: "process_group",
    };
  };

  const stopAll = async (options = {}) => {
    const results = [];
    for (const sessionId of [...sessions.keys()]) {
      results.push(await stopSession(sessionId, options));
    }
    return results;
  };

  const killProcessGroup = async (pgid, signal = "SIGTERM") => {
    const numeric = Number(pgid);
    if (!Number.isInteger(numeric) || numeric <= 0) {
      const err = new Error("pgid must be a positive integer");
      err.code = "EINVAL";
      throw err;
    }
    return signalPid(-numeric, signal);
  };

  const isProcessGroupAlive = async (pgid) => {
    const numeric = Number(pgid);
    if (!Number.isInteger(numeric) || numeric <= 0) return false;
    return checkAlive(numeric);
  };

  const listSessions = () => [...sessions.values()].map((record) => ({
    ...record,
    args: [...record.args],
  }));

  const launchAgent = {
    label,
    plistName: LAUNCH_AGENT_PLIST_NAME,
    homeDir,
    generatePlist: (options = {}) => generateLaunchAgentPlist({
      label,
      homeDir,
      ...options,
    }),
    install: (options = {}) => installLaunchAgent({
      runner: runner || launchctlRunner,
      launchctlBin,
      label,
      homeDir,
      uid,
      domain,
      domainTarget,
      ...options,
    }),
    uninstall: (options = {}) => uninstallLaunchAgent({
      runner: runner || launchctlRunner,
      launchctlBin,
      label,
      homeDir,
      uid,
      domain,
      domainTarget,
      ...options,
    }),
    start: (options = {}) => startLaunchAgent({
      runner: runner || launchctlRunner,
      launchctlBin,
      label,
      uid,
      domain,
      domainTarget,
      ...options,
    }),
    stop: (options = {}) => stopLaunchAgent({
      runner: runner || launchctlRunner,
      launchctlBin,
      label,
      uid,
      domain,
      domainTarget,
      ...options,
    }),
  };

  return {
    platform: "darwin",
    containment: DARWIN_CONTAINMENT,
    launchdLabel: label,
    limitations: [...DARWIN_CONTAINMENT_LIMITATIONS],
    permissions: guide.requirements,
    permissionGuide: guide,
    permissionOnboarding: guide.requirements,
    launchAgent,
    launchd: launchAgent,
    launchInSession,
    trackSession,
    registerProcess: trackSession,
    stopSession,
    killProcessGroup,
    isProcessGroupAlive,
    stopAll,
    listSessions,
    generatePlist: launchAgent.generatePlist,
  };
}
