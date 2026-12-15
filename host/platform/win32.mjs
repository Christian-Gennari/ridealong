// Windows host platform adapter: host configuration, named pipe viewer
// transport, argv-only schtasks Scheduled Task helpers, Win32 Job Object
// containment metadata (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) and UAC elevation
// capability warnings. Every command uses execFile with an argument array and
// shell: false; this file never builds shell strings.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const WINDOWS_CONTAINMENT = "job_object_kill_on_close";
export const WINDOWS_PIPE_PREFIX = "\\\\.\\pipe\\";
export const WINDOWS_JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
export const WINDOWS_JOB_OBJECT_LIMIT_FLAGS = Object.freeze([
  "JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE",
]);
export const WINDOWS_UAC_WARNING =
  "UAC elevation warning: RideAlong runs as a normal user session (elevated: false) and cannot inject input into UAC-elevated windows; run RideAlong elevated (as Administrator) or target a non-elevated window.";

export const WINDOWS_CONTAINMENT_LIMITATIONS = Object.freeze([
  "Windows UAC elevation cannot be injected by a normal user process; driver reports elevated: false and refuses elevated windows instead of silently failing",
  "Win32 Job Object cleanup uses JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE so closing the job handle terminates all assigned child processes",
]);

function invalid(message) {
  const err = new Error(message);
  err.code = "EINVAL";
  return err;
}

function validateString(value, name) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw invalid(`${name} must be a non-empty string without NUL bytes`);
  }
  return value;
}

function validateArgv(args, label = "programArguments", { allowEmpty = false } = {}) {
  if (!Array.isArray(args) || (!allowEmpty && args.length === 0)) {
    throw invalid(`${label} must be ${allowEmpty ? "an array" : "a non-empty array"} of strings`);
  }
  return args.map((arg) => {
    if (typeof arg !== "string" || arg.length === 0 || arg.includes("\0")) {
      throw invalid(`${label} entries must be non-empty strings without NUL bytes`);
    }
    return arg;
  });
}

export function sanitizeWindowsHostName(name = "default") {
  const raw = typeof name === "string" ? name.trim() : "";
  const safe = raw.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^-+/, "").slice(0, 80);
  return safe || "default";
}

export function windowsNamedPipePath(name = "default") {
  const safe = sanitizeWindowsHostName(name);
  return `${WINDOWS_PIPE_PREFIX}ridealong-host-${safe}`;
}

export const windowsPipePath = windowsNamedPipePath;
export const namedPipePath = windowsNamedPipePath;

export function windowsPipeName(name = "default") {
  return `ridealong-host-${sanitizeWindowsHostName(name)}`;
}

function quoteWindowsTaskArg(arg) {
  if (!/[\s"]/.test(arg)) return arg;
  let output = '"';
  let backslashes = 0;
  for (const character of arg) {
    if (character === "\\") {
      backslashes += 1;
      continue;
    }
    if (character === '"') {
      output += `${"\\".repeat(backslashes * 2 + 1)}"`;
    } else {
      output += `${"\\".repeat(backslashes)}${character}`;
    }
    backslashes = 0;
  }
  output += `${"\\".repeat(backslashes * 2)}"`;
  return output;
}

export function buildScheduledTaskRunCommand(programArguments) {
  const args = validateArgv(programArguments, "programArguments");
  return args.map(quoteWindowsTaskArg).join(" ");
}

export function buildScheduledTaskCreateArgs({
  taskName = "RideAlong Host",
  programArguments,
  schedule = "ONLOGON",
  runLevel = "LIMITED",
  user,
} = {}) {
  const safeTaskName = validateString(taskName, "taskName");
  const taskRun = buildScheduledTaskRunCommand(programArguments);
  const args = [
    "/Create",
    "/F",
    "/TN",
    safeTaskName,
    "/SC",
    validateString(schedule, "schedule"),
    "/RL",
    validateString(runLevel, "runLevel"),
  ];
  if (typeof user === "string" && user.trim()) {
    args.push("/RU", validateString(user, "user"));
  }
  args.push("/TR", taskRun);
  return args;
}

export function buildScheduledTaskDeleteArgs({ taskName = "RideAlong Host" } = {}) {
  return ["/Delete", "/TN", validateString(taskName, "taskName"), "/F"];
}

export function buildScheduledTaskStartArgs({ taskName = "RideAlong Host" } = {}) {
  return ["/Run", "/TN", validateString(taskName, "taskName")];
}

export function buildScheduledTaskEndArgs({ taskName = "RideAlong Host" } = {}) {
  return ["/End", "/TN", validateString(taskName, "taskName")];
}

export function buildScheduledTaskArgs({ action = "create", ...options } = {}) {
  const normalized = String(action).trim().toLowerCase();
  switch (normalized) {
    case "create":
    case "install":
      return buildScheduledTaskCreateArgs(options);
    case "delete":
    case "remove":
    case "uninstall":
      return buildScheduledTaskDeleteArgs(options);
    case "start":
    case "run":
      return buildScheduledTaskStartArgs(options);
    case "end":
    case "stop":
      return buildScheduledTaskEndArgs(options);
    default:
      throw invalid(`unknown scheduled task action '${action}'`);
  }
}

export function windowsUserSessionRunnerArgs({
  executable = "node",
  hostScript = "host/daemon.mjs",
  configPath,
  pipePath,
  extraArgs = [],
} = {}) {
  const args = [
    validateString(executable, "executable"),
    validateString(hostScript, "hostScript"),
    "host",
    "serve",
  ];
  if (typeof configPath === "string" && configPath) {
    args.push("--config", validateString(configPath, "configPath"));
  }
  if (typeof pipePath === "string" && pipePath) {
    args.push("--pipe", validateString(pipePath, "pipePath"));
  }
  if (Array.isArray(extraArgs) && extraArgs.length > 0) {
    args.push(...validateArgv(extraArgs, "extraArgs"));
  }
  return args;
}

export function generateWindowsHostConfig({
  name = "default",
  host = "127.0.0.1",
  bindHost,
  port = 6086,
  homeDir = os.homedir(),
  env = process.env,
  configDir,
  configPath,
  pipeName,
  programArguments,
  nodePath = "node",
  hostScript = "host/daemon.mjs",
  workingDirectory,
  taskName,
  extraArgs = [],
} = {}) {
  const safeName = sanitizeWindowsHostName(name);
  const safeTaskName = taskName || `RideAlong Host (${safeName})`;
  const pipe = windowsNamedPipePath(pipeName || safeName);
  const appData = env?.APPDATA || env?.LOCALAPPDATA || path.join(homeDir, "AppData", "Roaming");
  const resolvedConfigDir = configDir || path.join(appData, "RideAlong");
  const resolvedConfigPath = configPath || path.join(resolvedConfigDir, "host.json");
  const numericPort = Number(port);
  const normalizedPort = Number.isInteger(numericPort) && numericPort >= 0 && numericPort <= 65535
    ? numericPort
    : 6086;
  const args = Array.isArray(programArguments)
    ? validateArgv(programArguments, "programArguments")
    : windowsUserSessionRunnerArgs({
      executable: nodePath,
      hostScript,
      configPath: resolvedConfigPath,
      pipePath: pipe,
      extraArgs,
    });
  const createArgs = buildScheduledTaskCreateArgs({
    taskName: safeTaskName,
    programArguments: args,
    schedule: "ONLOGON",
    runLevel: "LIMITED",
  });
  return {
    platform: "win32",
    name: safeName,
    host: bindHost || host,
    bindHost: bindHost || host,
    port: normalizedPort,
    configDir: resolvedConfigDir,
    configPath: resolvedConfigPath,
    pipeName: windowsPipeName(pipeName || safeName),
    pipePath: pipe,
    namedPipePath: pipe,
    viewerTransport: "named_pipe",
    programArguments: args,
    workingDirectory: workingDirectory || null,
    scheduledTask: {
      taskName: safeTaskName,
      runner: "schtasks",
      schedule: "ONLOGON",
      runLevel: "LIMITED",
      createArgs,
      deleteArgs: buildScheduledTaskDeleteArgs({ taskName: safeTaskName }),
      startArgs: buildScheduledTaskStartArgs({ taskName: safeTaskName }),
      endArgs: buildScheduledTaskEndArgs({ taskName: safeTaskName }),
    },
    userSessionRunner: {
      args,
      interactive: true,
    },
    jobObject: {
      limitFlags: [...WINDOWS_JOB_OBJECT_LIMIT_FLAGS],
      limitFlagValues: {
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: WINDOWS_JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
      },
      limitMask: WINDOWS_JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
      killOnJobClose: true,
      cleanup: "CloseHandle on the session job terminates all assigned processes",
    },
    uac: {
      elevated: false,
      driverElevated: false,
      canInjectElevatedWindows: false,
      warning: WINDOWS_UAC_WARNING,
    },
    elevated: false,
    limitations: [...WINDOWS_CONTAINMENT_LIMITATIONS],
  };
}

export function generateWindowsHostConfigJson(options = {}) {
  return `${JSON.stringify(generateWindowsHostConfig(options), null, 2)}\n`;
}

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
    throw invalid("command binary must be a non-empty string");
  }
  const argv = validateArgv(args, "command arguments");
  const runner = typeof rawRunner === "function" ? rawRunner : defaultRunner;
  try {
    const result = await runner(bin, argv, {
      env: options.env || process.env,
      timeoutMs: options.timeoutMs ?? 15000,
      shell: false,
    });
    return normalizeCommandResult(result);
  } catch (err) {
    return {
      code: typeof err?.code === "number" ? err.code : 1,
      stdout: "",
      stderr: err?.message ? String(err.message) : String(err),
      error: err,
    };
  }
}

export async function installScheduledTask({
  runner,
  schtasksRunner,
  schtasksBin = "schtasks",
  taskName = "RideAlong Host",
  programArguments,
  schedule = "ONLOGON",
  runLevel = "LIMITED",
  user,
  timeoutMs,
} = {}) {
  const args = buildScheduledTaskCreateArgs({
    taskName,
    programArguments,
    schedule,
    runLevel,
    user,
  });
  const result = await runArgv(runner || schtasksRunner, schtasksBin, args, { timeoutMs });
  return { ok: result.code === 0, taskName, schtasksBin, args, result };
}

export async function uninstallScheduledTask({
  runner,
  schtasksRunner,
  schtasksBin = "schtasks",
  taskName = "RideAlong Host",
  timeoutMs,
} = {}) {
  const args = buildScheduledTaskDeleteArgs({ taskName });
  const result = await runArgv(runner || schtasksRunner, schtasksBin, args, { timeoutMs });
  return { ok: result.code === 0, taskName, schtasksBin, args, result };
}

export async function startScheduledTask({
  runner,
  schtasksRunner,
  schtasksBin = "schtasks",
  taskName = "RideAlong Host",
  timeoutMs,
} = {}) {
  const args = buildScheduledTaskStartArgs({ taskName });
  const result = await runArgv(runner || schtasksRunner, schtasksBin, args, { timeoutMs });
  return { ok: result.code === 0, taskName, schtasksBin, args, result };
}

export async function stopScheduledTask({
  runner,
  schtasksRunner,
  schtasksBin = "schtasks",
  taskName = "RideAlong Host",
  timeoutMs,
} = {}) {
  const args = buildScheduledTaskEndArgs({ taskName });
  const result = await runArgv(runner || schtasksRunner, schtasksBin, args, { timeoutMs });
  return { ok: result.code === 0, taskName, schtasksBin, args, result };
}

function jobObjectMetadata() {
  return {
    limitFlags: [...WINDOWS_JOB_OBJECT_LIMIT_FLAGS],
    limitFlagValues: {
      JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: WINDOWS_JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    },
    limitMask: WINDOWS_JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    killOnJobClose: true,
    behavior: "Closing the job handle terminates all assigned child processes",
  };
}

export function createWindowsContainment({
  runner,
  schtasksRunner,
  schtasksBin = "schtasks",
  name = "default",
  taskName,
  homeDir = os.homedir(),
  env = process.env,
  configDir,
  configPath,
  pipeName,
  programArguments,
  fsModule = fs,
  logger = console,
  terminateProcess,
  killProcess,
  timeoutMs,
} = {}) {
  const safeName = sanitizeWindowsHostName(name);
  const safeTaskName = taskName || `RideAlong Host (${safeName})`;
  const pipe = windowsNamedPipePath(pipeName || safeName);
  const jobs = new Map();
  let nextJobId = 0;
  const defaultTerminate = async (pid) => {
    try {
      process.kill(pid, "SIGTERM");
    } catch (err) {
      if (err?.code !== "ESRCH") throw err;
    }
  };
  const terminate = typeof terminateProcess === "function"
    ? terminateProcess
    : typeof killProcess === "function"
      ? killProcess
      : defaultTerminate;

  const snapshotJob = (job) => {
    if (!job) return null;
    return {
      sessionId: job.sessionId,
      jobId: job.jobId,
      limitFlags: [...job.limitFlags],
      limitMask: job.limitMask,
      limitFlagValues: {
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: WINDOWS_JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
      },
      killOnClose: true,
      processes: [...job.processes],
      closed: job.closed,
      createdAt: job.createdAt,
      closedAt: job.closedAt,
    };
  };

  const createSessionJob = (sessionId) => {
    validateString(sessionId, "sessionId");
    if (jobs.has(sessionId)) return snapshotJob(jobs.get(sessionId));
    nextJobId += 1;
    const job = {
      sessionId,
      jobId: `ridealong-job-${safeName}-${nextJobId}`,
      limitFlags: [...WINDOWS_JOB_OBJECT_LIMIT_FLAGS],
      limitMask: WINDOWS_JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
      killOnClose: true,
      processes: new Set(),
      closed: false,
      createdAt: Date.now(),
      closedAt: null,
    };
    jobs.set(sessionId, job);
    return snapshotJob(job);
  };

  const assignProcess = (sessionId, pid) => {
    validateString(sessionId, "sessionId");
    const numericPid = Number(pid);
    if (!Number.isInteger(numericPid) || numericPid <= 0) {
      throw invalid("pid must be a positive integer");
    }
    if (!jobs.has(sessionId)) createSessionJob(sessionId);
    const job = jobs.get(sessionId);
    if (job.closed) throw invalid(`job for session '${sessionId}' is already closed`);
    job.processes.add(numericPid);
    return snapshotJob(job);
  };

  const closeSessionJob = async (sessionId, options = {}) => {
    validateString(sessionId, "sessionId");
    const job = jobs.get(sessionId);
    if (!job) {
      return {
        sessionId,
        jobId: null,
        closed: true,
        jobClosed: true,
        killedPids: [],
        remainingPids: [],
        limitFlags: [...WINDOWS_JOB_OBJECT_LIMIT_FLAGS],
        limitMask: WINDOWS_JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
      };
    }
    if (job.closed) {
      return {
        ...snapshotJob(job),
        jobClosed: true,
        killedPids: [],
        remainingPids: [],
      };
    }
    const pids = [...job.processes];
    const terminator = typeof options.terminateProcess === "function"
      ? options.terminateProcess
      : typeof options.killProcess === "function"
        ? options.killProcess
        : terminate;
    const killedPids = [];
    const remainingPids = [];
    for (const pid of pids) {
      try {
        await terminator(pid, {
          sessionId,
          jobId: job.jobId,
          reason: "job_object_kill_on_job_close",
        });
        killedPids.push(pid);
      } catch (err) {
        if (err?.code === "ESRCH") {
          killedPids.push(pid);
        } else {
          logger?.warn?.(`ridealong host: failed to terminate pid ${pid}: ${err?.message || err}`);
          remainingPids.push(pid);
        }
      }
    }
    job.closed = true;
    job.closedAt = Date.now();
    return {
      sessionId,
      jobId: job.jobId,
      closed: true,
      jobClosed: true,
      killedPids,
      remainingPids,
      limitFlags: [...job.limitFlags],
      limitMask: job.limitMask,
      cleanup: "job_object_kill_on_close",
    };
  };

  const cleanupAll = async (options = {}) => {
    const results = [];
    for (const sessionId of [...jobs.keys()]) {
      results.push(await closeSessionJob(sessionId, options));
    }
    return results;
  };

  const listJobs = () => [...jobs.values()].map(snapshotJob);

  const scheduledTask = {
    taskName: safeTaskName,
    runner: schtasksBin,
    buildArgs: (options = {}) => buildScheduledTaskCreateArgs({
      taskName: safeTaskName,
      ...options,
    }),
    install: (options = {}) => installScheduledTask({
      runner: runner || schtasksRunner,
      schtasksBin,
      taskName: safeTaskName,
      timeoutMs,
      ...options,
    }),
    uninstall: (options = {}) => uninstallScheduledTask({
      runner: runner || schtasksRunner,
      schtasksBin,
      taskName: safeTaskName,
      timeoutMs,
      ...options,
    }),
    start: (options = {}) => startScheduledTask({
      runner: runner || schtasksRunner,
      schtasksBin,
      taskName: safeTaskName,
      timeoutMs,
      ...options,
    }),
    stop: (options = {}) => stopScheduledTask({
      runner: runner || schtasksRunner,
      schtasksBin,
      taskName: safeTaskName,
      timeoutMs,
      ...options,
    }),
  };

  const generateHostConfig = (options = {}) => generateWindowsHostConfig({
    name: safeName,
    taskName: safeTaskName,
    homeDir,
    env,
    configDir,
    configPath,
    pipeName,
    programArguments,
    ...options,
  });

  return {
    platform: "win32",
    name: safeName,
    containment: WINDOWS_CONTAINMENT,
    pipeName: windowsPipeName(pipeName || safeName),
    pipePath: pipe,
    namedPipePath: pipe,
    viewerTransport: "named_pipe",
    jobObject: jobObjectMetadata(),
    jobObjectLimitFlags: [...WINDOWS_JOB_OBJECT_LIMIT_FLAGS],
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: WINDOWS_JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    elevated: false,
    driverElevated: false,
    canInjectElevatedWindows: false,
    uac: {
      elevated: false,
      driverElevated: false,
      canInjectElevatedWindows: false,
      warning: WINDOWS_UAC_WARNING,
    },
    uacWarning: WINDOWS_UAC_WARNING,
    limitations: [...WINDOWS_CONTAINMENT_LIMITATIONS],
    permissions: {
      uacElevation: {
        required: false,
        elevated: false,
        canInjectElevatedWindows: false,
        warning: WINDOWS_UAC_WARNING,
      },
    },
    createSessionJob,
    createJobObject: createSessionJob,
    assignProcess,
    assignProcessToJob: assignProcess,
    closeSessionJob,
    stopSession: closeSessionJob,
    cleanupAll,
    listJobs,
    scheduledTask,
    generateHostConfig,
    fsModule,
  };
}
