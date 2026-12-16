// Runs inside the container: starts the display, the window manager, VNC, the
// viewer and Brave, and brings back whatever stops. Docker restarts the whole
// container if this ever exits.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));

const editJson = (file, change) => {
  // Never block Brave over this; the worst case is a notice.
  try {
    let data = {};
    try { data = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { if (e.code !== "ENOENT") throw e; }
    change(data);
    fs.writeFileSync(`${file}.ridealong-tmp`, JSON.stringify(data));
    fs.renameSync(`${file}.ridealong-tmp`, file);
  } catch (e) {
    console.error(`supervise: ${file}: ${e.message}`);
  }
};

export const CACHE_ENTRIES = ["Cache", "Code Cache", "GPUCache", "Crashpad", "ShaderCache"];

// Remove only known browser cache folders. Cookies, logins and preferences stay.
export const pruneProfileCache = (profile = process.env.RIDEALONG_PROFILE || "/profile") => {
  if (!profile) return;
  for (const base of [path.resolve(profile), path.join(path.resolve(profile), "Default")]) {
    for (const name of CACHE_ENTRIES) {
      try { fs.rmSync(path.join(base, name), { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
};

export const prepareProfile = ({ profile = "/profile", files = process.env.RIDEALONG_FILES } = {}) => {
  // Any lock is stale: nothing else can be running Brave on this profile.
  for (const f of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) fs.rmSync(path.join(profile, f), { force: true });
  fs.mkdirSync(path.join(profile, "Default"), { recursive: true });
  pruneProfileCache(profile);
  editJson(path.join(profile, "Default/Preferences"), (prefs) => {
    prefs.profile = { ...prefs.profile, exit_type: "Normal", exited_cleanly: true };
    // Always start on a new tab. Restored agent tabs would have no owner.
    prefs.session = { ...prefs.session, restore_on_startup: 5 };
    prefs.download = { ...prefs.download, default_directory: files, prompt_for_download: false };
    // Brave saves every session's tab group, and they'd pile up on the bookmarks bar.
    prefs.bookmark_bar = { ...prefs.bookmark_bar, show_tab_groups: false };
    // The "Save password?" bubble covers the page for agents and the viewer.
    // Saved and synced passwords still fill. Only a default: turn it back on in settings.
    prefs.credentials_enable_service ??= false;
    // Same for "Translate this page?".
    prefs.translate = { enabled: false, ...prefs.translate };
    // Brave's new tab page animates a full-screen background, and with no GPU
    // SwiftShader draws every frame on the CPU: a whole core, even with no agent
    // working. A blank new tab costs nothing. Only a default: change it in settings.
    prefs.brave = { ...prefs.brave, new_tab_page: { shows_options: 2, ...prefs.brave?.new_tab_page } };
  });
  editJson(path.join(profile, "Local State"), (state) => {
    state.brave = { ...state.brave, dont_ask_for_crash_reporting: true };
    state.brave.p3a = { ...state.brave.p3a, enabled: false, notice_acknowledged: true };
  });
};

// Playwright leaves a snapshot and a log for every step. Yours stay; its don't.
export const pruneFiles = (files = process.env.RIDEALONG_FILES) => {
  if (!files) return;
  const cutoff = Date.now() - 7 * 86400000;
  for (const name of fs.readdirSync(files)) {
    if (!/^(page|console|network)-\d{4}-.*\.(png|jpe?g|yml|log|md)$/.test(name)) continue;
    const file = path.join(files, name);
    try { if (fs.statSync(file).mtimeMs < cutoff) fs.rmSync(file); } catch { /* already gone */ }
  }
};

export const XFCE_CONFIG_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "xfce");

export const desktopShell = (env = process.env) => (
  String(env.RIDEALONG_DESKTOP_SHELL || "").trim().toLowerCase() === "minimal" ? "minimal" : "xfce"
);

const copyMissingTree = (source, target) => {
  let stat;
  try { stat = fs.statSync(source); } catch { return; }
  if (stat.isDirectory()) {
    fs.mkdirSync(target, { recursive: true });
    for (const entry of fs.readdirSync(source)) {
      copyMissingTree(path.join(source, entry), path.join(target, entry));
    }
    return;
  }
  if (!stat.isFile() || fs.existsSync(target)) return;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
};

// Seed XFCE's per-channel settings on first start. Existing files stay as the user left them.
export const ensureXfceConfig = ({ home = process.env.HOME || "/tmp/home", source = XFCE_CONFIG_DIR } = {}) => {
  if (!home) return false;
  copyMissingTree(source, path.join(home, ".config/xfce4"));
  return true;
};

export const buildServices = (env = process.env) => {
  const resolution = env.RIDEALONG_RESOLUTION || "1920x1080";
  const files = env.RIDEALONG_FILES;
  const profile = env.RIDEALONG_PROFILE || "/profile";
  const socket = env.RIDEALONG_X11_SOCKET || "/tmp/.X11-unix/X99";
  const lock = env.RIDEALONG_XLOCK || "/tmp/.X99-lock";
  const desktopEnabled = env.RIDEALONG_DESKTOP !== "0";
  const desktopSock = env.RIDEALONG_DESKTOP_SOCK || "/tmp/ridealong/desktop.sock";
  const dbusSock = "/tmp/ridealong/dbus.sock";
  const dbusAddress = `unix:path=${dbusSock}`;
  const shell = desktopShell(env);
  const home = env.HOME || "/tmp/home";
  const xfceEnv = { HOME: home, DISPLAY: ":99", DBUS_SESSION_BUS_ADDRESS: dbusAddress };

  const dbusService = {
    name: "dbus",
    before: () => {
      fs.mkdirSync(path.dirname(dbusSock), { recursive: true });
      fs.rmSync(dbusSock, { force: true });
    },
    cmd: "dbus-daemon",
    args: ["--session", "--nofork", "--nopidfile", `--address=${dbusAddress}`],
  };
  const windowServices = shell === "xfce"
    ? [
      { name: "windows", dependsOn: ["display"], env: xfceEnv, cmd: "xfwm4", args: ["--compositor=off", "--sm-client-disable"] },
      { name: "panel", dependsOn: ["display"], env: xfceEnv, cmd: "xfce4-panel", args: ["--sm-client-disable"] },
      { name: "xfdesktop", dependsOn: ["display"], env: xfceEnv, cmd: "xfdesktop", args: ["--sm-client-disable"] },
    ]
    : [
      { name: "windows", dependsOn: ["display"], cmd: "matchbox-window-manager", args: ["-use_titlebar", "no"] },
    ];
  const braveWindowArgs = shell === "xfce"
    ? ["--start-maximized"]
    : [
      // Not --start-maximized: under matchbox it leaves the window 1px short, and the
      // white root window shows as a line on the right and bottom of the viewer.
      "--window-position=0,0", `--window-size=${resolution.replace("x", ",")}`,
    ];
  const services = [
    { name: "display", cmd: "Xvfb", args: [":99", "-screen", "0", `${resolution}x24`, "-nolisten", "tcp", "-noreset", "-br"],
      before: () => { fs.rmSync(lock, { force: true }); fs.rmSync(socket, { force: true }); } },
    ...(shell === "xfce" ? [dbusService] : []),
    ...windowServices,
    { name: "vnc", dependsOn: ["display"], cmd: "x11vnc", args: ["-display", ":99", "-forever", "-shared", "-localhost", "-rfbport", "5900", "-nopw", "-quiet"] },
    { name: "viewer", cmd: "node", args: ["/app/viewer/server.mjs"] },
    { name: "brave", dependsOn: ["display"], before: () => prepareProfile({ profile, files }), cmd: "brave-browser", args: [
      `--user-data-dir=${profile}`, "--remote-debugging-port=9222", "--password-store=basic",
      "--no-first-run", "--no-default-browser-check",
      ...braveWindowArgs,
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
      "--load-extension=/app/ridealong-cursor",
      // There's no GPU or GLX here: WebGL runs on the renderer Brave ships with.
      "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
    ] },
  ];
  // The minimal shell keeps its old service list; XFCE needs the session bus for xfconfd.
  if (shell !== "xfce" && desktopEnabled) services.push(dbusService);
  if (desktopEnabled) {
    services.push({
      name: "desktop",
      dependsOn: ["display"],
      before: () => {
        fs.mkdirSync(path.dirname(desktopSock), { recursive: true });
        fs.rmSync(desktopSock, { force: true });
      },
      env: { DBUS_SESSION_BUS_ADDRESS: dbusAddress },
      cmd: "ridealong-desktop",
      args: ["serve", "--socket", desktopSock, "--display", ":99"],
    });
  }
  return services;
};

export const killGroup = (child, signal) => {
  if (!child || !child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch (e) {
    if (e.code === "ESRCH") return;
    try { child.kill(signal); } catch (err) { /* already gone */ }
  }
};

const isPidAlive = (pid) => {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
};

const isGroupAlive = (pid) => {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(-n, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
};

const signalPid = (pid, signal) => {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return;
  try {
    process.kill(n, signal);
  } catch (e) {
    if (e?.code !== "ESRCH") { /* best effort */ }
  }
};

// Find descendants (including detached ones) so hard kills also cover children
// that created their own process group or session.
const collectDescendantPids = (rootPids) => {
  if (process.platform !== "linux") return [];
  let names;
  try { names = fs.readdirSync("/proc"); } catch { return []; }
  const childrenByParent = new Map();
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let stat;
    try { stat = fs.readFileSync(`/proc/${name}/stat`, "utf8"); } catch { continue; }
    const rparen = stat.lastIndexOf(")");
    if (rparen === -1) continue;
    const rest = stat.slice(rparen + 2).split(" ");
    const ppid = Number(rest[1]);
    if (!Number.isInteger(ppid)) continue;
    let list = childrenByParent.get(ppid);
    if (!list) { list = []; childrenByParent.set(ppid, list); }
    list.push(Number(name));
  }
  const out = new Set();
  const stack = rootPids.map(Number).filter((n) => Number.isInteger(n) && n > 0);
  while (stack.length) {
    const parent = stack.pop();
    for (const child of childrenByParent.get(parent) || []) {
      if (!out.has(child)) {
        out.add(child);
        stack.push(child);
      }
    }
  }
  return [...out];
};

const waitUntil = async (predicate, timeoutMs, pollMs = 10) => {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (!predicate() && Date.now() < deadline) await sleep(pollMs);
  return predicate();
};

const waitGroupsAndPidsGone = async (groupPids, pids, deadline) => {
  const alive = () => groupPids.some(isGroupAlive) || pids.some(isPidAlive);
  while (alive() && Date.now() < deadline) await sleep(20);
  return !alive();
};

const sweepStartup = ({ lockPath, socketPath, sessionsDir, ledgerDir }) => {
  fs.rmSync(lockPath, { force: true });
  fs.rmSync(socketPath, { force: true });

  const liveSessionIds = new Set();
  const staleScratchDirs = [];

  if (ledgerDir && fs.existsSync(ledgerDir)) {
    let entries = [];
    try { entries = fs.readdirSync(ledgerDir, { withFileTypes: true }); } catch { entries = []; }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const full = path.join(ledgerDir, entry.name);
      if (entry.name.endsWith(".tmp")) {
        fs.rmSync(full, { force: true });
        continue;
      }
      if (!entry.name.endsWith(".json")) continue;
      let record = null;
      try { record = JSON.parse(fs.readFileSync(full, "utf8")); } catch { record = null; }
      const pids = [
        ...(Array.isArray(record?.pids) ? record.pids : []),
        ...(Array.isArray(record?.processTree?.pids) ? record.processTree.pids : []),
      ];
      const pgids = [
        ...(Array.isArray(record?.pgids) ? record.pgids : []),
        ...(Array.isArray(record?.processTree?.pgids) ? record.processTree.pgids : []),
      ];
      const live = pids.some(isPidAlive) || pgids.some(isGroupAlive);
      const id = typeof record?.id === "string" ? record.id : entry.name.slice(0, -".json".length);
      if (live) {
        liveSessionIds.add(id);
        continue;
      }
      fs.rmSync(full, { force: true });
      const dirs = Array.isArray(record?.scratchDirs) ? record.scratchDirs : [];
      for (const dir of dirs) staleScratchDirs.push(dir);
      liveSessionIds.add(`stale:${id}`);
    }
  }

  const sessionsRoot = sessionsDir ? path.resolve(sessionsDir) : null;
  const allowedRoots = [
    sessionsRoot,
    sessionsDir ? path.resolve(path.dirname(sessionsDir)) : null,
    ledgerDir ? path.resolve(path.dirname(ledgerDir)) : null,
  ].filter(Boolean);

  for (const dir of staleScratchDirs) {
    if (typeof dir !== "string" || !dir) continue;
    const resolved = path.resolve(dir);
    const allowed = allowedRoots.some((root) => resolved === root || resolved.startsWith(`${root}${path.sep}`));
    if (!allowed || allowedRoots.includes(resolved)) continue;
    fs.rmSync(resolved, { recursive: true, force: true });
  }

  if (sessionsRoot && fs.existsSync(sessionsRoot)) {
    let entries = [];
    try { entries = fs.readdirSync(sessionsRoot, { withFileTypes: true }); } catch { entries = []; }
    for (const entry of entries) {
      if (liveSessionIds.has(entry.name)) continue;
      fs.rmSync(path.join(sessionsRoot, entry.name), { recursive: true, force: true });
    }
  }
};

export const createSupervisor = (options = {}) => {
  const env = options.env || process.env;
  const log = typeof options.log === "function" ? options.log : (line) => console.error(line);
  const resolution = options.resolution ?? env.RIDEALONG_RESOLUTION ?? "1920x1080";
  const files = options.files ?? env.RIDEALONG_FILES;
  const profile = options.profile ?? env.RIDEALONG_PROFILE ?? "/profile";
  const socketPath = options.socketPath ?? options.socket ?? env.RIDEALONG_X11_SOCKET ?? "/tmp/.X11-unix/X99";
  const lockPath = options.lockPath ?? env.RIDEALONG_XLOCK ?? "/tmp/.X99-lock";
  const x11Dir = options.x11Dir ?? path.dirname(socketPath);
  const sessionsDir = options.sessionsDir ?? env.RIDEALONG_SESSIONS_DIR ?? "/tmp/ridealong/sessions";
  const ledgerDir = options.ledgerDir ?? env.RIDEALONG_LEDGER_DIR ?? "/tmp/ridealong/ledger";
  const home = options.home ?? env.HOME;

  const numeric = (value, fallback) => {
    if (value === undefined || value === null || value === "") return fallback;
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  };
  const graceMs = numeric(options.graceMs ?? env.RIDEALONG_STOP_GRACE_MS, 10000);
  const totalStopMs = options.totalStopMs !== undefined
    ? numeric(options.totalStopMs, 14000)
    : (options.graceMs !== undefined
      ? Math.max(graceMs + 100, Math.min(14000, graceMs * 2))
      : numeric(env.RIDEALONG_STOP_TOTAL_MS, 14000));
  const dependentStopMs = numeric(options.dependentStopMs ?? env.RIDEALONG_DEPENDENT_STOP_MS, 3000);
  const killWaitMs = numeric(options.killWaitMs, 1000);
  const startSettleMs = numeric(options.startSettleMs, 100);
  const shortRestartDelayMs = numeric(options.restartDelayMs ?? options.shortRestartDelayMs, 3000);
  const fastRestartDelayMs = numeric(options.restartDelayMs ?? options.fastRestartDelayMs, 500);
  const slowRunThresholdMs = numeric(options.slowRunThresholdMs, 5000);

  const desktopEnabled = env.RIDEALONG_DESKTOP !== "0";
  const serviceEnv = {
    ...env,
    RIDEALONG_RESOLUTION: resolution,
    RIDEALONG_FILES: files,
    RIDEALONG_PROFILE: profile,
    RIDEALONG_X11_SOCKET: socketPath,
    RIDEALONG_XLOCK: lockPath,
    ...(desktopEnabled ? {
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/ridealong/dbus.sock",
      GTK_MODULES: "gail:atk-bridge",
      NO_AT_BRIDGE: "0",
      RIDEALONG_DESKTOP_SOCK: "/tmp/ridealong/desktop.sock",
    } : {}),
  };
  const serviceDefs = Array.isArray(options.services) ? options.services : buildServices(serviceEnv);
  if (!serviceDefs.length) throw new Error("createSupervisor requires at least one service");

  const states = serviceDefs.map((def) => ({
    def,
    name: def.name,
    child: null,
    exitPromise: null,
    spawnCount: 0,
    allowed: false,
    parked: false,
    pauseEpoch: 0,
    allowWaiters: [],
    dependsOn: [],
    dependsOnDisplay: false,
  }));
  const stateByName = new Map(states.map((s) => [s.name, s]));
  for (const svc of states) {
    const deps = [];
    if (typeof svc.def.dependsOn === "string") deps.push(svc.def.dependsOn);
    else if (Array.isArray(svc.def.dependsOn)) deps.push(...svc.def.dependsOn);
    if (svc.def.display && !deps.includes("display")) deps.push("display");
    svc.dependsOn = deps;
  }
  const reachesDisplay = (svc, seen = new Set()) => {
    if (seen.has(svc.name)) return false;
    seen.add(svc.name);
    for (const dep of svc.dependsOn) {
      if (dep === "display") return true;
      const next = stateByName.get(dep);
      if (next && reachesDisplay(next, seen)) return true;
    }
    return false;
  };
  for (const svc of states) {
    svc.dependsOnDisplay = reachesDisplay(svc);
    if (!svc.dependsOnDisplay && svc.name !== "display") svc.allowed = true;
  }
  const displayState = stateByName.get("display") || null;
  const dependents = states.filter((s) => s.dependsOnDisplay);

  const groups = new Map(); // pid -> { pid, svcName }
  let stopping = false;
  let stoppingPromise = null;
  let started = false;
  let pruneTimer = null;
  let allLoops = null;
  let displayUp = false;
  let displayPaused = false;

  const allowedCheck = (svc) => !stopping && (!svc.dependsOnDisplay || svc.allowed);

  const wakeAllowWaiters = (svc) => {
    const waiters = svc.allowWaiters;
    svc.allowWaiters = [];
    for (const resolve of waiters) resolve();
  };

  const setAllowed = (svc, allowed) => {
    svc.allowed = allowed;
    if (allowed) wakeAllowWaiters(svc);
  };

  const waitAllowed = async (svc) => {
    if (!svc.dependsOnDisplay) return !stopping;
    while (!stopping && !svc.allowed) {
      svc.parked = true;
      await new Promise((resolve) => svc.allowWaiters.push(resolve));
    }
    svc.parked = false;
    return !stopping && svc.allowed;
  };

  const durationFor = (startedAt) => (
    Date.now() - startedAt < slowRunThresholdMs ? shortRestartDelayMs : fastRestartDelayMs
  );

  const sleepAbortable = async (ms, abort = () => false) => {
    const end = Date.now() + Math.max(0, Number(ms) || 0);
    while (!abort()) {
      const left = end - Date.now();
      if (left <= 0) break;
      await sleep(Math.min(left, 20));
    }
  };

  const spawnService = (svc) => {
    const child = spawn(svc.def.cmd, svc.def.args || [], {
      detached: true,
      stdio: svc.def.stdio || ["ignore", "inherit", "inherit"],
      env: svc.def.env ? { ...process.env, ...svc.def.env } : process.env,
      cwd: svc.def.cwd,
    });
    svc.child = child;
    svc.spawnCount += 1;
    if (child.pid) groups.set(child.pid, { pid: child.pid, svcName: svc.name });
    const exitPromise = new Promise((resolve) => {
      let settled = false;
      const finish = (code = null, signal = null) => {
        if (settled) return;
        settled = true;
        if (svc.child === child) svc.child = null;
        resolve({ code, signal });
      };
      child.once("exit", (code, signal) => finish(code, signal));
      child.once("error", (err) => finish(null, err?.code || "error"));
    });
    svc.exitPromise = exitPromise;
    return child;
  };

  const cleanupGroup = async (pid) => {
    if (!pid) return;
    if (isGroupAlive(pid)) {
      const descendants = collectDescendantPids([pid]);
      killGroup({ pid }, "SIGKILL");
      for (const descendant of descendants) signalPid(descendant, "SIGKILL");
      await waitGroupsAndPidsGone([pid], descendants, Date.now() + killWaitMs);
    }
    groups.delete(pid);
  };

  const stopGroupPid = async (pid, timeoutMs) => {
    if (!pid) return;
    const descendants = new Set(collectDescendantPids([pid]));
    const alive = () => isGroupAlive(pid) || [...descendants].some(isPidAlive);
    if (!alive()) {
      groups.delete(pid);
      return;
    }
    killGroup({ pid }, "SIGTERM");
    for (const descendant of descendants) signalPid(descendant, "SIGTERM");
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (alive() && Date.now() < deadline) await sleep(20);
    if (alive()) {
      for (const descendant of collectDescendantPids([pid, ...descendants])) descendants.add(descendant);
      log(`supervise: process group ${pid} ignored SIGTERM, sending SIGKILL`);
      killGroup({ pid }, "SIGKILL");
      for (const descendant of descendants) signalPid(descendant, "SIGKILL");
      await waitGroupsAndPidsGone([pid], [...descendants], Date.now() + killWaitMs);
    }
    groups.delete(pid);
  };

  const stopDependentsReverse = async () => {
    for (const svc of [...dependents].reverse()) {
      const pids = new Set();
      if (svc.child?.pid) pids.add(svc.child.pid);
      for (const group of groups.values()) {
        if (group.svcName === svc.name) pids.add(group.pid);
      }
      for (const pid of pids) await stopGroupPid(pid, dependentStopMs);
    }
  };

  const pauseDependents = () => {
    for (const svc of dependents) {
      svc.pauseEpoch += 1;
      setAllowed(svc, false);
    }
  };

  const waitDependentsParked = async (timeoutMs) => {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (!stopping && Date.now() < deadline) {
      if (dependents.every((svc) => svc.parked)) return;
      await sleep(10);
    }
  };

  const resumeDependentsInOrder = async () => {
    displayUp = true;
    displayPaused = false;
    for (const svc of dependents) {
      if (stopping) return;
      const before = svc.spawnCount;
      setAllowed(svc, true);
      await waitUntil(() => stopping || svc.spawnCount > before, 2000, 10);
      if (stopping) return;
      const settle = numeric(svc.def.startSettleMs, startSettleMs);
      if (settle > 0) await sleepAbortable(settle, () => stopping);
    }
  };

  const waitForDisplayReady = async (svc, exitPromise) => {
    let settled = false;
    const socketReady = (async () => {
      while (!settled && !stopping) {
        if (fs.existsSync(socketPath)) return true;
        await sleep(50);
      }
      return false;
    })();
    const exited = exitPromise.then(() => {
      settled = true;
      return "exit";
    });
    const result = await Promise.race([socketReady, exited]);
    settled = true;
    return result === true && !stopping && fs.existsSync(socketPath);
  };

  const runDisplayLoop = async (svc) => {
    while (!stopping) {
      try { svc.def.before?.(); } catch (e) { log(`supervise: ${svc.name}: ${e.message}`); }
      if (stopping) break;
      const child = spawnService(svc);
      const startedAt = Date.now();
      const exitPromise = svc.exitPromise;
      const up = await waitForDisplayReady(svc, exitPromise);
      if (stopping) break;
      if (up) await resumeDependentsInOrder();
      await exitPromise;
      if (stopping) break;
      await cleanupGroup(child.pid);
      if (stopping) break;
      log(`supervise: ${svc.name} stopped, restarting`);
      displayUp = false;
      displayPaused = true;
      pauseDependents();
      await stopDependentsReverse();
      if (stopping) break;
      await waitDependentsParked(Math.max(1000, dependentStopMs + 500));
      if (stopping) break;
      await sleepAbortable(durationFor(startedAt), () => stopping);
    }
  };

  const runServiceLoop = async (svc) => {
    while (!stopping) {
      if (!(await waitAllowed(svc))) break;
      if (stopping) break;
      if (displayState && svc.dependsOnDisplay && (!displayUp || displayPaused || !fs.existsSync(socketPath))) {
        // Display went away between the gate and the spawn; park again.
        svc.allowed = false;
        continue;
      }
      try { svc.def.before?.(); } catch (e) { log(`supervise: ${svc.name}: ${e.message}`); }
      if (stopping || !allowedCheck(svc)) continue;
      const child = spawnService(svc);
      const startedAt = Date.now();
      await svc.exitPromise;
      if (stopping) break;
      await cleanupGroup(child.pid);
      if (stopping) break;
      if (svc.dependsOnDisplay && !svc.allowed) continue;
      log(`supervise: ${svc.name} stopped, restarting`);
      const epoch = svc.pauseEpoch;
      await sleepAbortable(durationFor(startedAt), () => (
        stopping || (svc.dependsOnDisplay && (!svc.allowed || svc.pauseEpoch !== epoch))
      ));
    }
  };

  const start = () => {
    if (started) return Promise.resolve();
    started = true;

    sweepStartup({ lockPath, socketPath, sessionsDir, ledgerDir });
    fs.mkdirSync(x11Dir, { recursive: true, mode: 0o1777 });
    if (home) {
      const gtkDir = path.join(home, ".config/gtk-3.0");
      fs.mkdirSync(gtkDir, { recursive: true });
      // So the file dialog you get in Control mode can find the shared folder.
      if (files) fs.writeFileSync(path.join(gtkDir, "bookmarks"), `file://${files} Shared files\n`);
      if (desktopShell(env) === "xfce") {
        try {
          ensureXfceConfig({
            home,
            source: options.xfceConfigSource ?? env.RIDEALONG_XFCE_CONFIG ?? XFCE_CONFIG_DIR,
          });
        } catch (e) {
          log(`supervise: xfce config: ${e.message}`);
        }
      }
    }
    try { pruneFiles(files); } catch (e) { log(`supervise: pruneFiles: ${e.message}`); }
    try { pruneProfileCache(profile); } catch (e) { log(`supervise: pruneProfileCache: ${e.message}`); }
    pruneTimer = setInterval(() => {
      try { pruneFiles(files); } catch (e) { log(`supervise: pruneFiles: ${e.message}`); }
      try { pruneProfileCache(profile); } catch (e) { log(`supervise: pruneProfileCache: ${e.message}`); }
    }, 86400000);
    pruneTimer.unref();

    if (!displayState) {
      displayUp = true;
      displayPaused = false;
      for (const svc of dependents) setAllowed(svc, true);
    }

    const loops = states.map((svc) => (
      svc === displayState ? runDisplayLoop(svc) : runServiceLoop(svc)
    ).catch((e) => log(`supervise: ${svc.name}: ${e.message}`)));
    allLoops = Promise.allSettled(loops);
    return Promise.resolve();
  };

  const stop = () => {
    if (stoppingPromise) return stoppingPromise;
    stoppingPromise = (async () => {
      stopping = true;
      for (const svc of states) wakeAllowWaiters(svc);
      if (pruneTimer) {
        clearInterval(pruneTimer);
        pruneTimer = null;
      }
      const startedAt = Date.now();
      const deadlineDependents = Math.min(startedAt + graceMs, startedAt + totalStopMs);
      const deadlineTotal = startedAt + totalStopMs;
      const phaseOne = states.filter((s) => s.name !== "display" && s.name !== "viewer");
      const phaseTwo = states.filter((s) => s.name === "display" || s.name === "viewer");
      const knownDescendants = new Set();

      const snapshotDescendants = () => {
        for (const pid of groups.keys()) {
          for (const descendant of collectDescendantPids([pid])) knownDescendants.add(descendant);
        }
      };
      const activeGroupsFor = (svcList) => {
        const names = new Set(svcList.map((s) => s.name));
        const pids = new Set();
        for (const group of groups.values()) {
          if (names.has(group.svcName) && isGroupAlive(group.pid)) pids.add(group.pid);
        }
        for (const svc of svcList) {
          if (svc.child?.pid && isGroupAlive(svc.child.pid)) pids.add(svc.child.pid);
        }
        return [...pids];
      };

      snapshotDescendants();

      const phaseOneGroups = activeGroupsFor(phaseOne);
      for (const pid of phaseOneGroups) killGroup({ pid }, "SIGTERM");
      await waitGroupsAndPidsGone(phaseOneGroups, [], deadlineDependents);

      const phaseTwoGroups = activeGroupsFor(phaseTwo);
      for (const pid of phaseTwoGroups) killGroup({ pid }, "SIGTERM");
      await waitGroupsAndPidsGone(phaseTwoGroups, [], deadlineTotal);

      snapshotDescendants();
      const allGroupPids = [...new Set([
        ...activeGroupsFor(states),
        ...[...groups.keys()].filter(isGroupAlive),
      ])];
      const allKnown = [...knownDescendants].filter(isPidAlive);
      for (const pid of allGroupPids) {
        log(`supervise: process group ${pid} still alive, sending SIGKILL`);
        killGroup({ pid }, "SIGKILL");
      }
      for (const pid of allKnown) signalPid(pid, "SIGKILL");
      await waitGroupsAndPidsGone(allGroupPids, allKnown, Date.now() + killWaitMs);

      if (allLoops) await Promise.race([allLoops, sleep(250)]);
    })();
    return stoppingPromise;
  };

  return {
    start,
    stop,
    services: serviceDefs,
    get stopping() { return stopping; },
    get active() { return groups.size; },
  };
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const supervisor = createSupervisor();
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try { await supervisor.stop(); } catch (e) { console.error(`supervise: stop: ${e.message}`); }
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  supervisor.start();
}
