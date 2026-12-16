// The viewer service: serves the UI, relays VNC over a WebSocket, and holds the
// shared state (what the agent is doing, who has control). Agents reach it
// through mcp/ridealong-mcp.mjs and keep working if it is down.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import webpush from "web-push";
import { WebSocketServer } from "ws";
import { createDesktopClient } from "../desktop/client.mjs";
import { normalizePresenceMode } from "../shared/desktop-protocol.mjs";
import { createLedgerStore } from "../shared/ledger.mjs";
import { isValidStrictness } from "../shared/policy.mjs";
import {
  SESSION_STATUS,
  findPidsByEnvMarker,
  killPids,
  killProcessGroup,
  retryWithBackoff,
  sleep,
} from "../shared/session-runtime.mjs";
import { isSafeSessionBusSocket, sessionBusSocketPath } from "../shared/session-bus.mjs";
import {
  FRAME_HEADER_BYTES,
  FRAME_KIND,
  createFrameBackpressure,
  decodeBinaryFrame,
} from "../shared/frame-protocol.mjs";
import { createRfbFilter } from "./rfb-filter.mjs";
import { createSkillStore, resolveSkillPaths } from "../skills/store.mjs";
import { createMemoryStore } from "../skills/memory.mjs";

const HOST = process.env.VIEWER_HOST || "127.0.0.1";
const PORT = Number(process.env.VIEWER_PORT || 6086);
const VNC_PORT = Number(process.env.VNC_PORT || 5900);
const CDP_PORT = Number(process.env.CDP_PORT || 9222);
const TOKEN = process.env.VIEWER_TOKEN || "";
const NOTIFY_URL = process.env.NOTIFY_URL || "";
const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");
const ACTIVITY_LIMIT = 40;
const LONG_POLL_MS = 25000;

const MODES = new Set(["auto", "watch", "control"]);
const HOST_MODE = process.env.HOST_MODE === "1" || process.env.RIDEALONG_MODE === "host";
const HOST_INTERNAL_URL = String(process.env.RIDEALONG_HOST_INTERNAL_URL || "").replace(/\/+$/, "");
const HOST_INTERNAL_TOKEN = process.env.RIDEALONG_HOST_INTERNAL_TOKEN || process.env.VIEWER_TOKEN || "";
const HOST_WIRED = HOST_MODE && Boolean(HOST_INTERNAL_URL);
const PRESENCE = normalizePresenceMode(process.env.RIDEALONG_PRESENCE, { hostMode: HOST_MODE });
const strictnessFile = (() => {
  if (process.env.RIDEALONG_STRICTNESS_FILE) return process.env.RIDEALONG_STRICTNESS_FILE;
  const dirs = [
    process.env.RIDEALONG_STATE_DIR,
    process.env.STATE_DIR,
    process.env.RULES_FILE ? path.dirname(process.env.RULES_FILE) : "",
    process.env.PUSH_FILE ? path.dirname(process.env.PUSH_FILE) : "",
    process.env.RIDEALONG_PROFILE || "",
    "/profile",
  ].filter(Boolean);
  for (const dir of dirs) {
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        return path.join(dir, "ridealong-strictness.json");
      }
    } catch { /* keep looking */ }
  }
  return "";
})();
const loadStrictness = () => {
  if (!strictnessFile) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(strictnessFile, "utf8"));
    const value = typeof raw === "string" ? raw : raw?.strictness;
    if (isValidStrictness(value)) return value;
  } catch { /* first start */ }
  return null;
};
const persistStrictness = (value) => {
  if (!strictnessFile || !isValidStrictness(value)) return;
  try {
    fs.writeFileSync(`${strictnessFile}.tmp`, JSON.stringify({ strictness: value }));
    fs.renameSync(`${strictnessFile}.tmp`, strictnessFile);
  } catch { /* best effort */ }
};
const INITIAL_STRICTNESS = (() => {
  const persisted = loadStrictness();
  if (persisted) return persisted;
  const raw = String(process.env.RIDEALONG_STRICTNESS || process.env.HOST_STRICTNESS || "").trim();
  if (isValidStrictness(raw)) return raw;
  return HOST_MODE ? "strict" : "off";
})();
const state = {
  mode: "auto",
  turns: [],
  activity: [],
  activeWindow: null,
  humanActive: false,
  humanReason: "",
  humanSince: null,
  panicActive: false,
  panicReason: "",
  panicAt: null,
  strictness: INITIAL_STRICTNESS,
  steering: new Map(),
  voice: {
    active: false,
    provider: "local",
    inputMode: "push_to_talk",
    capturing: false,
    speaking: false,
    cloudConsent: false,
    caption: "",
  },
};
const steeringTotalCount = () => {
  let total = 0;
  for (const queue of state.steering.values()) total += queue.length;
  return total;
};
const clearSteeringForSession = (sessionId) => {
  if (typeof sessionId === "string" && sessionId) state.steering.delete(sessionId);
};
const clearAllSteering = () => {
  state.steering.clear();
};
const sessions = new Map();
const streams = new Set();
let leaseToken = crypto.randomUUID();
let blockedInputCount = 0;

const ledgerStore = createLedgerStore({ dir: process.env.RIDEALONG_LEDGER_DIR || "/tmp/ridealong/ledger" });
let ledgerWarned = false;
const warnLedger = (err) => {
  if (ledgerWarned) return;
  ledgerWarned = true;
  console.error(`ledger: ${err?.message ?? err}`);
};
const ledgerWrite = (record) => {
  try { return ledgerStore.write(record); } catch (err) { warnLedger(err); return null; }
};
const ledgerRemove = (id) => {
  try { ledgerStore.remove(id); } catch (err) { warnLedger(err); }
};
const TARGET_RE = /^[A-Z0-9]+$/i;
const normalizeTabs = (tabs) => Array.isArray(tabs)
  ? tabs.filter((t) => typeof t === "string" && TARGET_RE.test(t)).slice(0, 100)
  : [];
const mergeSessionTabs = (session, tabs) => {
  const before = session.tabs ?? [];
  const next = [...new Set([...before, ...normalizeTabs(tabs)])];
  session.tabs = next;
  return next.length !== before.length;
};
const sessionTabsList = (session) => [...new Set([
  session.target,
  ...(session.tabs ?? []),
].filter((t) => typeof t === "string" && TARGET_RE.test(t)))];
const persistSession = (session, overrides = {}) => {
  if (!session?.id) return null;
  // Desktop adapters own pids, pgids, windows, scratchDirs, clipboard and the
  // session bus in the ledger. A heartbeat must not wipe them.
  let existing = null;
  try { existing = ledgerStore.read(session.id); } catch { existing = null; }
  const prev = existing && typeof existing === "object" && !Array.isArray(existing) ? existing : {};
  const record = {
    ...prev,
    v: 1,
    id: session.id,
    label: session.label,
    mode: state.mode,
    status: session.status ?? SESSION_STATUS.ACTIVE,
    createdAt: prev.createdAt ?? session.createdAt ?? session.seen ?? Date.now(),
    updatedAt: Date.now(),
    closingAt: session.closingAt ?? null,
    target: session.target ?? null,
    tabs: sessionTabsList(session),
    pids: Array.isArray(prev.pids) ? prev.pids : (session.pids ?? []),
    pgids: Array.isArray(prev.pgids) ? prev.pgids : (session.pgids ?? []),
    windows: Array.isArray(prev.windows) ? prev.windows : (session.windows ?? []),
    inputState: prev.inputState ?? session.inputState ?? { keys: [], buttons: [], drag: null },
    overlays: Array.isArray(prev.overlays) ? prev.overlays : (session.overlays ?? []),
    scratchDirs: Array.isArray(prev.scratchDirs) ? prev.scratchDirs : (session.scratchDirs ?? []),
    clipboard: prev.clipboard ?? session.clipboard ?? null,
    portals: Array.isArray(prev.portals) ? prev.portals : (session.portals ?? []),
    turns: state.turns.filter((t) => t.session === session.id).map((t) => t.id),
    closeAttempts: session.closeAttempts ?? prev.closeAttempts ?? 0,
    incidents: session.incidents ?? prev.incidents ?? [],
    ...overrides,
  };
  return ledgerWrite(record);
};

let waiters = [];
let nextTurn = Date.now(); // never reused, so an agent can tell a restart from an answer
const answered = new Map(); // turn id to whether the human blocked it
const turnAnswers = new Map(); // turn id to the full approval decision
let followed = null; // the session whose tab is in front
let pinned = false;  // the human chose this, so don't move on when it goes quiet
let shownTurn = null; // the handover we've already brought forward
let activated = null;
let agentTabsUntil = 0; // tab changes until then are an agent's doing, not the human's
const AGENT_TAB_MS = Number(process.env.AGENT_TAB_MS ?? 2500);
const AGENT_START_MS = Number(process.env.AGENT_START_MS ?? 20000); // a session's first tab can take this long to connect
const expectAgentTab = (ms = AGENT_TAB_MS) => { agentTabsUntil = Date.now() + ms; };

const ACTIVE_MS = 30000;
const SESSION_LOST_MS = (() => {
  const n = Number(process.env.RIDEALONG_SESSION_LOST_MS ?? 15000);
  return Number.isFinite(n) && n > 0 ? n : 15000;
})(); // no heartbeat for this long means the agent died
const LOST_CHECK_MS = Math.min(5000, Math.max(250, Math.floor(SESSION_LOST_MS / 3)));
const CLOSE_DEADLINE_MS = (() => {
  const n = Number(process.env.RIDEALONG_CLOSE_DEADLINE_MS ?? 8000);
  return Number.isFinite(n) && n > 0 ? n : 8000;
})();
const CLOSE_BACKOFF_BASE_MS = 100;
const CLOSE_BACKOFF_MAX_MS = 500;
// An agent client can keep a finished session alive for days, heartbeat and all.
// After this long without doing anything it leaves the list; 0 keeps it there.
const IDLE_HIDE_MS = Number(process.env.RIDEALONG_IDLE_HIDE_MIN ?? 15) * 60000;
const isClosing = (x) => x?.status === SESSION_STATUS.CLOSING;
const isOpenSession = (x) => Boolean(x) && !isClosing(x);
const listed = (x) => isOpenSession(x) && (x.text || x.at > 0)
  && (!IDLE_HIDE_MS || Date.now() - x.at < IDLE_HIDE_MS || state.turns.some((t) => t.session === x.id));
const active = () => [...sessions.values()].filter((x) => isOpenSession(x) && x.text && Date.now() - x.at < ACTIVE_MS);

// One session owns the screen at a time, so parallel agents don't flip tabs.
// A new handover comes forward once; after that the human decides where to look.
const pickFollowed = () => {
  const turn = state.turns[0];
  if (turn && turn.id !== shownTurn) {
    shownTurn = turn.id;
    followed = turn.session;
    pinned = true;
    return;
  }
  const followedOpen = isOpenSession(sessions.get(followed));
  if (pinned && (followed === null || followedOpen)) return;
  pinned = false;
  const live = active();
  if (followedOpen && live.some((x) => x.id === followed)) return;
  followed = live.sort((a, b) => b.at - a.at)[0]?.id ?? (followedOpen ? followed : null);
};

// Brings a session's tab forward straight away, over the browser's debugging port.
// Each session's tab sits in a window of its own, so this raises that window too.
const activateTab = () => {
  const target = sessions.get(followed)?.target;
  if (!target || activated === target) return;
  activated = target;
  fetch(`http://127.0.0.1:${CDP_PORT}/json/activate/${target}`, { signal: AbortSignal.timeout(1000) }).catch(() => {});
};

// An agent that was killed can't say goodbye, so sessions must keep checking in.
// A session stays in the `closing` state until its tabs are verified closed (or
// the teardown deadline expires), never dropping state before the tabs are gone.
const isCdpUnreachable = (err) => {
  if (err?.name === "TimeoutError" || err?.name === "AbortError") return false;
  const code = err?.code ?? err?.cause?.code;
  if (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EHOSTUNREACH" || code === "ENETUNREACH") return true;
  // Node's fetch reports refused/bad ports as TypeError: fetch failed.
  return err instanceof TypeError && /fetch failed/i.test(err.message);
};
const cdpTimeout = (deadline) => Math.max(100, Math.min(1000, deadline - Date.now()));
const cdpFetch = async (route, init, deadline) => {
  try {
    return await fetch(`http://127.0.0.1:${CDP_PORT}/json/${route}`, {
      signal: AbortSignal.timeout(cdpTimeout(deadline)),
      ...init,
    });
  } catch (err) {
    if (isCdpUnreachable(err)) {
      throw Object.assign(new Error(`CDP unreachable: ${err.message}`), { unreachable: true, cause: err });
    }
    throw err;
  }
};
const listPages = async (deadline) => {
  const res = await cdpFetch("list", {}, deadline);
  if (!res.ok) throw new Error(`CDP /json/list returned ${res.status}`);
  const data = await res.json().catch(() => []);
  return Array.isArray(data)
    ? data.filter((t) => t && typeof t.id === "string" && (!t.type || t.type === "page"))
    : [];
};
const sessionTargetSet = (session) => {
  const targets = new Set();
  if (typeof session.target === "string" && TARGET_RE.test(session.target)) targets.add(session.target);
  for (const tab of session.tabs ?? []) if (typeof tab === "string" && TARGET_RE.test(tab)) targets.add(tab);
  return targets;
};
const discoverPopups = async (session, deadline) => {
  let open;
  try {
    open = await listPages(deadline);
  } catch {
    return false;
  }
  const targets = sessionTargetSet(session);
  let adopted = false;
  for (let grew = true; grew;) {
    grew = false;
    for (const page of open) {
      if (page.openerId && targets.has(page.openerId) && !targets.has(page.id)) {
        targets.add(page.id);
        adopted = mergeSessionTabs(session, [page.id]) || adopted;
        grew = true;
      }
    }
  }
  if (adopted) persistSession(session);
  return true;
};
const closeTargetOnce = async (target, deadline) => {
  const open = await listPages(deadline);
  if (!open.some((t) => t.id === target)) return;
  // Closing the last tab would quit Brave for everyone.
  if (open.length === 1) {
    const blank = await cdpFetch("new", { method: "PUT" }, deadline);
    if (!blank.ok) throw new Error(`CDP /json/new returned ${blank.status}`);
  }
  let closeError = null;
  try {
    const res = await cdpFetch(`close/${target}`, {}, deadline);
    if (res.status === 200 || res.ok) return;
    closeError = new Error(`CDP close ${target} returned ${res.status}`);
  } catch (err) {
    if (err?.unreachable) throw err;
    closeError = err;
  }
  // A failed close may still have removed the target, or Brave may be gone.
  try {
    const after = await listPages(deadline);
    if (!after.some((t) => t.id === target)) return;
  } catch (err) {
    if (err?.unreachable) return;
  }
  throw closeError ?? new Error(`CDP close ${target} failed`);
};
let cleanupIncidents = 0;
const recordIncident = (session, message) => {
  cleanupIncidents += 1;
  console.error(`teardown ${session.id}: ${message}`);
  session.incidents = [...(session.incidents ?? []), { at: Date.now(), message }];
};
const safeSessionScratchDir = (dir) => {
  if (typeof dir !== "string" || !dir) return null;
  const root = path.resolve(process.env.RIDEALONG_SESSIONS_DIR || "/tmp/ridealong/sessions");
  const resolved = path.resolve(dir);
  if (resolved === root || !resolved.startsWith(`${root}${path.sep}`)) return null;
  return resolved;
};

const cleanupDesktopResources = async (sessionId) => {
  if (typeof sessionId !== "string" || !sessionId) return;
  let record = null;
  try { record = ledgerStore.read(sessionId); } catch { record = null; }
  const numericIds = (list) => (Array.isArray(list) ? list : [])
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 1);
  const bus = record?.sessionBus && typeof record.sessionBus === "object" ? record.sessionBus : null;
  const busPid = Number(bus?.pid);
  const busPgid = Number(bus?.pgid) || busPid;
  const pids = new Set([
    ...numericIds(record?.pids),
    ...(Number.isInteger(busPid) && busPid > 1 ? [busPid] : []),
  ]);
  const pgids = new Set([
    ...numericIds(record?.pgids),
    ...(Number.isInteger(busPgid) && busPgid > 1 ? [busPgid] : []),
  ]);
  const scratchRoot = path.resolve(process.env.RIDEALONG_SESSIONS_DIR || "/tmp/ridealong/sessions");
  const computedDir = path.join(scratchRoot, sessionId);
  const scratchDirs = new Set([
    ...(Array.isArray(record?.scratchDirs) ? record.scratchDirs : [])
      .map(safeSessionScratchDir)
      .filter(Boolean),
  ]);
  if (computedDir !== scratchRoot && computedDir.startsWith(`${scratchRoot}${path.sep}`)) {
    scratchDirs.add(computedDir);
  }
  const sockets = new Set([
    isSafeSessionBusSocket(bus?.socket, { sessionDir: computedDir }),
    isSafeSessionBusSocket(sessionBusSocketPath(sessionId, { sessionDir: computedDir }), { sessionDir: computedDir }),
  ].filter(Boolean));
  const marked = findPidsByEnvMarker("RIDEALONG_SESSION_ID", sessionId);
  try {
    await killPids([...new Set([...marked, ...pids])], { termMs: 600, pollMs: 25 });
  } catch { /* best effort */ }
  await Promise.all([...pgids].map(async (pgid) => {
    try { await killProcessGroup(pgid, { termMs: 600 }); } catch { /* best effort */ }
  }));
  const late = findPidsByEnvMarker("RIDEALONG_SESSION_ID", sessionId);
  if (late.length) {
    try { await killPids(late, { termMs: 250, pollMs: 20 }); } catch { /* best effort */ }
  }
  for (const socket of sockets) {
    try { fs.rmSync(socket, { force: true }); } catch { /* ignore */ }
  }
  for (const dir of scratchDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
};

const runSessionTeardown = async (session, { closeItsTab }) => {
  let verified = true;
  try {
    if (HOST_WIRED) {
      try {
        const result = await hostDaemonRequest("/api/session/cleanup", {
          method: "POST",
          body: { sessionId: session.id, termMs: 1500 },
          timeoutMs: 10000,
        });
        if (result && result.verified === false) {
          verified = false;
          recordIncident(session, "host daemon session cleanup was not verified");
        }
      } catch (err) {
        verified = false;
        recordIncident(session, `host daemon session cleanup failed: ${err?.message || err}`);
      }
    }
    await cleanupDesktopResources(session.id);
    if (closeItsTab) {
      const deadline = Date.now() + CLOSE_DEADLINE_MS;
      const closed = new Set();
      const failed = new Map();
      for (;;) {
        if (Date.now() >= deadline) break;
        if (!sessionTargetSet(session).size) break;
        await discoverPopups(session, deadline);
        const pending = [...sessionTargetSet(session)].filter((t) => !closed.has(t));
        if (!pending.length) break;
        for (const target of pending) {
          if (Date.now() >= deadline) break;
          if (closed.has(target)) continue;
          try {
            await retryWithBackoff(async () => {
              session.closeAttempts = (session.closeAttempts ?? 0) + 1;
              await closeTargetOnce(target, deadline);
            }, {
              attempts: 3,
              baseMs: CLOSE_BACKOFF_BASE_MS,
              maxMs: CLOSE_BACKOFF_MAX_MS,
              shouldRetry: (err, attempt) => {
                if (err?.unreachable) return false;
                const delay = Math.min(CLOSE_BACKOFF_MAX_MS, CLOSE_BACKOFF_BASE_MS * 2 ** (attempt - 1));
                return Date.now() + delay < deadline;
              },
            });
            closed.add(target);
            failed.delete(target);
          } catch (err) {
            if (err?.unreachable) {
              closed.add(target);
              failed.delete(target);
            } else {
              failed.set(target, err?.message ?? String(err));
            }
          }
        }
        if (Date.now() >= deadline) break;
        const remaining = [...sessionTargetSet(session)].filter((t) => !closed.has(t));
        if (!remaining.length) continue; // one more pass discovers any late popup, then breaks when none remain
        await sleep(Math.min(100, Math.max(0, deadline - Date.now())));
      }
      const unresolved = [...sessionTargetSet(session)].filter((t) => !closed.has(t));
      if (unresolved.length) {
        verified = false;
        const detail = unresolved.map((t) => `${t}${failed.has(t) ? ` (${failed.get(t)})` : ""}`).join(", ");
        recordIncident(session, `tabs still open at deadline: ${detail}`);
      }
    }
  } catch (err) {
    verified = false;
    recordIncident(session, `teardown failed: ${err?.message ?? err}`);
  } finally {
    session.status = SESSION_STATUS.VERIFIED;
    persistSession(session);
    ledgerRemove(session.id);
    sessions.delete(session.id);
    state.turns = state.turns.filter((t) => t.session !== session.id);
    clearSteeringForSession(session.id);
    publish();
  }
  return { verified };
};
const beginSessionTeardown = (id, { closeItsTab = true, extraTabs = [] } = {}) => {
  const session = sessions.get(id);
  if (!session) return Promise.resolve({ verified: true });
  const merged = mergeSessionTabs(session, extraTabs);
  if (isClosing(session) && session.teardownPromise) {
    if (merged) persistSession(session);
    return session.teardownPromise;
  }
  session.status = SESSION_STATUS.CLOSING;
  session.closingAt = Date.now();
  state.turns = state.turns.filter((t) => t.session !== id);
  clearSteeringForSession(id);
  persistSession(session);
  publish();
  const promise = runSessionTeardown(session, { closeItsTab });
  session.teardownPromise = promise;
  return promise;
};
let shownSessions = "";
setInterval(() => {
  const lost = [...sessions.values()].filter((x) => !isClosing(x) && !x.teardownPromise && Date.now() - x.seen > SESSION_LOST_MS);
  lost.forEach((x) => { beginSessionTeardown(x.id, { closeItsTab: true }).catch(() => {}); });
  const shown = [...sessions.values()].filter(listed).map((x) => x.id).join();
  if (lost.length || shown !== shownSessions) publish();
}, LOST_CHECK_MS).unref();

// Brave can freeze without exiting, and then nothing but a restart helps.
const BRAVE_CHECK_MS = 5000;
const BRAVE_STRIKES = 3;
let braveStrikes = 0;
const braveDown = () => !HOST_MODE && braveStrikes >= BRAVE_STRIKES;
setInterval(async () => {
  if (HOST_MODE) return;
  const was = braveDown();
  try {
    await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`, { signal: AbortSignal.timeout(3000) });
    braveStrikes = 0;
  } catch {
    braveStrikes += 1;
  }
  if (was !== braveDown()) publish();
}, BRAVE_CHECK_MS).unref();

// Inside a container Brave only updates with the image.
const BRAVE_STALE_DAYS = 14;
const imageAge = () => (Date.now() / 1000 - Number(process.env.RIDEALONG_BUILT || Date.now() / 1000)) / 86400;

const canAct = () => state.mode !== "control";
const pauseActive = () => state.humanActive || state.panicActive;
// Control holds the session on screen. With nobody on screen it holds all of them.
const held = (session) => state.mode === "control" && (!session || followed === null || followed === session);
// Where a waiting agent stands: at the front its limit runs, behind it nothing does.
const place = (turn) => turn === state.turns[0] ? { front: true, left: Math.max(0, turn.deadline - Date.now()) } : { front: false, left: null };
const locked = () => state.mode === "watch" || (state.mode === "auto" && !state.turns.length);

// Local skills, routines and memory. Resolved lazily so browser-only viewers
// never create directories they do not use.
let skillRuntime = null;
const getSkillRuntime = () => {
  if (skillRuntime) return skillRuntime;
  const rootOverride = process.env.RIDEALONG_SKILLS_DIR
    || process.env.RIDEALONG_STATE_DIR
    || process.env.STATE_DIR
    || "";
  const paths = resolveSkillPaths({
    mode: HOST_MODE ? "host" : "container",
    ...(rootOverride ? { rootDir: rootOverride } : {}),
    env: process.env,
  });
  const store = createSkillStore({ paths });
  const memory = createMemoryStore({
    memoryDir: paths.memoryDir,
    mode: HOST_MODE ? "host" : "container",
  });
  skillRuntime = { store, memory, paths };
  return skillRuntime;
};

// The desktop driver is optional: the viewer keeps working without its socket.
const desktopSockPath = () => process.env.RIDEALONG_DESKTOP_SOCK || "/tmp/ridealong/desktop.sock";
let desktopDriver = null;
const getDesktopDriver = () => {
  if (!process.env.RIDEALONG_DESKTOP_SOCK && !fs.existsSync(desktopSockPath())) return null;
  if (!desktopDriver) {
    try {
      desktopDriver = createDesktopClient({ socketPath: desktopSockPath() });
    } catch {
      return null;
    }
  }
  return desktopDriver;
};
const driverCall = (method, params) => {
  const driver = getDesktopDriver();
  if (!driver || typeof driver[method] !== "function") return Promise.resolve();
  try {
    return Promise.resolve(driver[method](params));
  } catch (err) {
    return Promise.reject(err);
  }
};
const driverPanic = (reason) => {
  const driver = getDesktopDriver();
  if (!driver) return Promise.resolve();
  let call = null;
  if (typeof driver.panic === "function") call = () => driver.panic({ reason });
  else if (typeof driver.request === "function") call = () => driver.request("panic", { reason });
  if (!call) return driverCall("leaseRevoke", { reason }).catch(() => {});
  return Promise.resolve().then(call).catch(() => driverCall("leaseRevoke", { reason })).catch(() => {});
};
let driverResume = Promise.resolve();
const syncDriverLease = () => {
  if (HOST_WIRED) return;
  driverResume
    .then(() => driverCall("leaseSet", { leaseToken, ownerSessionId: followed, locked: !canAct() || pauseActive() }))
    .catch(() => {});
};
const pauseFields = () => ({
  hostMode: HOST_MODE,
  humanActive: state.humanActive,
  humanReason: state.humanReason,
  humanSince: state.humanSince,
  panicActive: state.panicActive,
  panicReason: state.panicReason,
  panicAt: state.panicAt,
  state: state.panicActive ? "panic" : state.humanActive ? "human_active" : state.mode === "control" ? "agent_control" : "watch",
});
const clearHumanPause = () => {
  if (HOST_WIRED) return false;
  const changed = state.humanActive || state.panicActive;
  state.humanActive = false;
  state.humanReason = "";
  state.humanSince = null;
  state.panicActive = false;
  state.panicReason = "";
  state.panicAt = null;
  // The driver keeps its own panic / human-input lock and refuses to unlock the
  // lease until it is cleared explicitly, so resuming here must clear it too.
  if (changed) {
    driverResume = driverCall("clearHumanActive", { leaseToken, ownerSessionId: followed, clearPanic: true })
      .catch(() => {});
  }
  return changed;
};

const buildNeedsYou = () => state.turns.map((turn, index) => {
  const session = sessions.get(turn.session);
  return {
    id: turn.id,
    sessionId: turn.session,
    sessionLabel: session?.label ?? turn.agent,
    kind: turn.kind,
    reason: turn.reason,
    tool: turn.tool ?? null,
    app: turn.app || turn.host || null,
    actionClass: turn.actionClass ?? null,
    classes: Array.isArray(turn.classes) ? [...turn.classes] : [],
    createdAt: turn.at,
    position: index,
  };
});

const view = () => {
  const rawCurrent = sessions.get(followed);
  const current = isOpenSession(rawCurrent) ? rawCurrent : null;
  return {
    mode: state.mode, turn: state.turns[0] ?? null, waiting: Math.max(0, state.turns.length - 1),
    agent: current?.text ? { name: current.label, text: current.text, at: current.at } : null,
    activeWindow: current?.activeWindow ?? state.activeWindow ?? null,
    sessions: [...sessions.values()].filter(listed).map((x) => ({
      id: x.id, label: x.label, followed: x.id === followed, text: x.text, at: x.at,
      needsYou: state.turns.some((t) => t.session === x.id),
      activeWindow: x.activeWindow ?? null,
      tutoring: x.tutoring === true,
      tutoringCaption: x.tutoringCaption ?? "",
    })),
    elsewhere: followed === null && pinned,
    turnHere: state.turns[0]?.session === followed,
    activity: state.activity, locked: locked(), paused: !canAct() || pauseActive(),
    hostMode: HOST_MODE,
    presence: PRESENCE,
    humanActive: state.humanActive,
    humanReason: state.humanReason,
    panicActive: state.panicActive,
    panicReason: state.panicReason,
    strictness: state.strictness,
    needsYou: buildNeedsYou(),
    tutoring: current?.tutoring === true,
    tutoringCaption: current?.tutoringCaption ?? "",
    hostState: pauseFields().state,
    voice: { ...state.voice },
    pendingSteeringCount: steeringTotalCount(),
    braveDown: braveDown(), version: process.env.RIDEALONG_VERSION || "dev",
    rules, staleDays: imageAge() > BRAVE_STALE_DAYS ? Math.floor(imageAge()) : 0,
  };
};

// A turn's time limit counts from when it comes forward, not from when it was asked.
const startFront = () => {
  const turn = state.turns[0];
  if (turn && !turn.deadline) turn.deadline = Date.now() + turn.limit;
};

const publish = () => {
  startFront();
  shownSessions = [...sessions.values()].filter(listed).map((x) => x.id).join();
  const beforeFollowed = followed;
  pickFollowed();
  const followedChanged = followed !== beforeFollowed;
  if (followedChanged) syncDriverLease();
  activateTab();
  const frame = `data: ${JSON.stringify(view())}\n\n`;
  for (const res of streams) res.write(frame);
  const ready = waiters;
  waiters = [];
  ready.forEach((wake) => wake());
  return followedChanged;
};

const log = (who, text, extra) => {
  if (!extra?.answers && !extra?.steering && state.activity[0]?.who === who && state.activity[0]?.text === text) return;
  state.activity.unshift({ who, text, at: Date.now(), ...extra });
  state.activity.length = Math.min(state.activity.length, ACTIVITY_LIMIT);
};

// --- Wired host daemon: the daemon bridge is the single source of truth for
// human-active, panic and the desktop input lease. The viewer mirrors its
// status over SSE and forwards every host-state mutation to it.
let hostBridgeStatus = null;
let hostLeaseToken = null;
let hostSyncReq = null;
let hostSyncRetry = null;

const hostDaemonRequest = async (route, { method = "GET", body, timeoutMs = 2500 } = {}) => {
  const res = await fetch(`${HOST_INTERNAL_URL}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${HOST_INTERNAL_TOKEN}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  let payload = null;
  try { payload = await res.json(); } catch { payload = null; }
  if (!res.ok) {
    const err = new Error(payload?.message || payload?.error || `host daemon: ${res.status}`);
    err.status = res.status;
    err.payload = payload;
    throw err;
  }
  return payload ?? {};
};

const applyHostStatus = (payload) => {
  if (!payload || typeof payload !== "object") return false;
  const nested = payload.status && typeof payload.status === "object" ? payload.status : null;
  const data = nested ? { ...nested, ...payload } : payload;
  if (Object.prototype.hasOwnProperty.call(data, "leaseToken") && !nested) {
    hostLeaseToken = typeof data.leaseToken === "string" && data.leaseToken ? data.leaseToken : null;
  }
  if (nested && Object.prototype.hasOwnProperty.call(payload, "leaseToken")) {
    hostLeaseToken = typeof payload.leaseToken === "string" && payload.leaseToken ? payload.leaseToken : null;
  }
  const hasHuman = typeof data.humanActive === "boolean";
  const hasPanic = typeof data.panicActive === "boolean";
  if (!hasHuman && !hasPanic) return false;
  const beforeHuman = state.humanActive;
  const beforePanic = state.panicActive;
  if (hasHuman) {
    state.humanActive = data.humanActive === true;
    state.humanReason = state.humanActive ? (typeof data.humanReason === "string" && data.humanReason ? data.humanReason : "Physical input detected") : "";
    state.humanSince = state.humanActive
      ? (Number.isFinite(Number(data.humanSince)) ? Number(data.humanSince) : (state.humanSince ?? Date.now()))
      : null;
  }
  if (hasPanic) {
    state.panicActive = data.panicActive === true;
    state.panicReason = state.panicActive ? (typeof data.panicReason === "string" ? data.panicReason : "") : "";
    state.panicAt = state.panicActive
      ? (Number.isFinite(Number(data.panicAt)) ? Number(data.panicAt) : (state.panicAt ?? Date.now()))
      : null;
  }
  hostBridgeStatus = { ...(hostBridgeStatus || {}), ...(nested || data) };
  if (!beforePanic && state.panicActive) {
    log("You", state.panicReason ? `Pressed Stop: ${clip(state.panicReason, 60)}` : "Pressed Stop", { panic: true });
  } else if (!beforeHuman && state.humanActive) {
    log("You", state.humanReason ? `Took over the desktop: ${clip(state.humanReason, 60)}` : "Took over the desktop");
  }
  return beforeHuman !== state.humanActive || beforePanic !== state.panicActive;
};

const refreshHostStatus = async () => {
  if (!HOST_WIRED) return false;
  try {
    const res = await hostDaemonRequest("/api/host/status", { timeoutMs: 1200 });
    return applyHostStatus({ ...(res?.status || {}), ...(Object.prototype.hasOwnProperty.call(res || {}, "leaseToken") ? { leaseToken: res.leaseToken } : {}) });
  } catch {
    return false;
  }
};

const startHostSync = () => {
  if (!HOST_WIRED || hostSyncReq) return;
  let target;
  try { target = new URL(`${HOST_INTERNAL_URL}/api/events`); } catch { return; }
  const req = http.get({
    hostname: target.hostname,
    port: target.port,
    path: `${target.pathname}${target.search}`,
    headers: { Authorization: `Bearer ${HOST_INTERNAL_TOKEN}`, Accept: "text/event-stream" },
  }, (res) => {
    if (res.statusCode !== 200) {
      res.resume();
      hostSyncReq = null;
      scheduleHostSync();
      return;
    }
    res.setEncoding("utf8");
    let buffer = "";
    res.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const dataLines = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
        }
        if (!dataLines.length) continue;
        try {
          const parsed = JSON.parse(dataLines.join("\n"));
          if (applyHostStatus(parsed)) publish();
        } catch { /* ignore malformed event */ }
      }
    });
    const drop = () => {
      if (hostSyncReq === req) hostSyncReq = null;
      scheduleHostSync();
    };
    res.on("end", drop);
    res.on("close", drop);
    res.on("error", () => {});
  });
  req.on("error", () => {
    if (hostSyncReq === req) hostSyncReq = null;
    scheduleHostSync();
  });
  hostSyncReq = req;
  req.end();
};

const scheduleHostSync = () => {
  if (!HOST_WIRED || hostSyncRetry) return;
  hostSyncRetry = setTimeout(() => {
    hostSyncRetry = null;
    void refreshHostStatus().then((changed) => { if (changed) publish(); }).catch(() => {});
    startHostSync();
  }, 1000);
  hostSyncRetry.unref?.();
};

// Waits for the next state change, or the long-poll limit.
const nextChange = () => new Promise((resolve) => {
  const timer = setTimeout(resolve, LONG_POLL_MS);
  waiters.push(() => { clearTimeout(timer); resolve(); });
});

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json", ".png": "image/png", ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8",
};
const SECURITY_HEADERS = {
  "Content-Security-Policy": "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; " +
    "style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

// A page that points its own domain at 127.0.0.1 passes the origin check below,
// and the browser on this machine visits untrusted pages all day. Nothing but
// the addresses we were given should reach the viewer. A token already covers it.
const hostname = (value) => {
  try { return new URL(`http://${value}`).hostname; } catch { return ""; }
};
const ALLOWED_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", ...(process.env.ALLOWED_HOSTS || "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean)]);
try { ALLOWED_HOSTS.add(new URL(process.env.VIEWER_URL).hostname); } catch { /* not set */ }
const hostAllowed = (req) => Boolean(TOKEN) || ALLOWED_HOSTS.has(hostname(req.headers.host));

const cookies = (req) => Object.fromEntries((req.headers.cookie || "").split(/;\s*/).map((c) => c.split("=")));

// Without this, any website open on a tailnet device could drive the browser.
const sameOrigin = (req) => {
  const origin = req.headers.origin;
  if (!origin) return true;
  let host;
  try { host = new URL(origin).host; } catch { return false; }
  return host === req.headers.host || host === req.headers["x-forwarded-host"];
};

const authorised = (req, url) => {
  if (!TOKEN) return true;
  const bearer = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || "").trim());
  return cookies(req).ridealong === TOKEN
    || url.searchParams.get("token") === TOKEN
    || req.headers["x-ridealong-token"] === TOKEN
    || (Boolean(bearer) && bearer[1].trim() === TOKEN);
};

const json = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
};

const readBody = (req, maxBytes = 8192) => new Promise((resolve, reject) => {
  let raw = "";
  req.on("data", (c) => {
    raw += c;
    if (Buffer.byteLength(raw) > maxBytes) { reject(new Error("too large")); req.destroy(); }
  });
  req.on("end", () => {
    try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { reject(e); }
  });
  req.on("error", reject);
});

// Sites where agents must ask before acting. The wrapper enforces this.
const RULES_FILE = process.env.RULES_FILE || "";
const loadRules = () => {
  try { return JSON.parse(fs.readFileSync(RULES_FILE, "utf8")).hosts ?? []; } catch { return []; }
};
let rules = loadRules();
const cleanHost = (value) => {
  const raw = String(value ?? "").trim().toLowerCase();
  try { return new URL(raw.includes("://") ? raw : `https://${raw}`).hostname.replace(/^www\./, ""); } catch { return ""; }
};
const saveRules = () => {
  if (!RULES_FILE) return;
  fs.writeFileSync(`${RULES_FILE}.tmp`, JSON.stringify({ hosts: rules }));
  fs.renameSync(`${RULES_FILE}.tmp`, RULES_FILE);
};

const clip = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

// Web push: the devices you turned notifications on for hear about a turn even
// with the viewer closed, whichever agent client asked. Keys and subscriptions
// live next to the Brave profile, so they survive updates.
const PUSH_FILE = process.env.PUSH_FILE || "";
const pushState = (() => {
  try { return JSON.parse(fs.readFileSync(PUSH_FILE, "utf8")); } catch { /* first start */ }
  return { ...webpush.generateVAPIDKeys(), subscriptions: [] };
})();
const savePush = () => {
  if (!PUSH_FILE) return;
  fs.writeFileSync(`${PUSH_FILE}.tmp`, JSON.stringify(pushState), { mode: 0o600 });
  fs.renameSync(`${PUSH_FILE}.tmp`, PUSH_FILE);
};
savePush();
webpush.setVapidDetails("https://github.com/Christian-Gennari/ridealong", pushState.publicKey, pushState.privateKey);

// Push services are on the internet; anything else is someone pointing us elsewhere.
const pushEndpoint = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:";
  } catch { return false; }
};

const pushTurn = (turn) => {
  const approval = turn.kind === "approval" || turn.kind === "approve";
  const where = turn.app || turn.host || "";
  const payload = JSON.stringify({
    title: approval ? `Allow ${turn.agent}?` : `Your turn: ${turn.agent}`,
    body: approval
      ? (turn.actionClass
        ? `${turn.agent} wants to run ${turn.actionClass}${where ? ` in ${where}` : ""}.`
        : `${turn.agent} wants to act in ${where || "the desktop"}.`)
      : turn.reason,
  });
  for (const subscription of pushState.subscriptions) {
    webpush.sendNotification(subscription, payload, { TTL: 600, urgency: "high" }).catch((e) => {
      // The browser dropped this subscription, so stop sending to it.
      if (e.statusCode === 404 || e.statusCode === 410) {
        pushState.subscriptions = pushState.subscriptions.filter((s) => s.endpoint !== subscription.endpoint);
        savePush();
      } else console.error(`push: ${e.statusCode ?? e.message}`);
    });
  }
};

// A push for when nobody's looking at the viewer. Plain text, so ntfy works as is.
const notify = (turn) => {
  if (!NOTIFY_URL) return;
  fetch(NOTIFY_URL, {
    method: "POST",
    headers: { Title: `Your turn: ${turn.agent}`, ...(process.env.VIEWER_URL ? { Click: process.env.VIEWER_URL } : {}) },
    body: turn.reason,
    signal: AbortSignal.timeout(5000),
  }).catch((e) => console.error(`notify: ${e.message}`));
};

const api = {
  "GET /api/events": (req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
    res.write(`data: ${JSON.stringify(view())}\n\n`);
    streams.add(res);
    const ping = setInterval(() => res.write(": ping\n\n"), 20000);
    req.on("close", () => { clearInterval(ping); streams.delete(res); });
  },
  "GET /api/health": async (req, res) => {
    const all = [...sessions.values()];
    const closingSessions = all.filter((x) => isClosing(x)).length;
    const localHealth = {
      version: process.env.RIDEALONG_VERSION || "dev",
      sessions: all.length - closingSessions,
      closingSessions,
      cleanupIncidents,
      blockedInputCount,
      hostMode: HOST_MODE,
      presence: PRESENCE,
      humanActive: state.humanActive,
      humanReason: state.humanReason,
      panicActive: state.panicActive,
      panicReason: state.panicReason,
      strictness: state.strictness,
      state: pauseFields().state,
      mode: state.mode,
      voice: { ...state.voice },
      pendingSteeringCount: steeringTotalCount(),
    };
    if (HOST_WIRED) {
      let daemonHealth = null;
      try {
        daemonHealth = await hostDaemonRequest("/api/health", { timeoutMs: 1200 });
        applyHostStatus(daemonHealth);
      } catch { daemonHealth = null; }
      if (daemonHealth) {
        const status = daemonHealth.status && typeof daemonHealth.status === "object" ? daemonHealth.status : null;
        return json(res, 200, {
          ...localHealth,
          ok: true,
          state: typeof daemonHealth.state === "string" ? daemonHealth.state : (status?.state ?? localHealth.state),
          humanActive: daemonHealth.humanActive === true,
          humanReason: daemonHealth.humanReason || status?.humanReason || "",
          panicActive: daemonHealth.panicActive === true,
          panicReason: daemonHealth.panicReason || status?.panicReason || "",
          sessions: Number.isFinite(Number(daemonHealth.sessions)) ? Number(daemonHealth.sessions) : localHealth.sessions,
          closingSessions: Number.isFinite(Number(daemonHealth.closingSessions)) ? Number(daemonHealth.closingSessions) : localHealth.closingSessions,
          cleanupIncidents: Number.isFinite(Number(daemonHealth.cleanupIncidents)) ? Number(daemonHealth.cleanupIncidents) : localHealth.cleanupIncidents,
          capabilities: daemonHealth.capabilities ?? null,
          status: status ?? null,
          leaseToken: Object.prototype.hasOwnProperty.call(daemonHealth, "leaseToken") ? daemonHealth.leaseToken : hostLeaseToken,
          hostMode: true,
          presence: PRESENCE,
        });
      }
    }
    json(res, braveDown() ? 503 : 200, localHealth);
  },
  "GET /api/capabilities": async (req, res) => {
    if (HOST_WIRED) {
      try {
        return json(res, 200, await hostDaemonRequest("/api/capabilities"));
      } catch (err) {
        return json(res, err?.status || 502, { ok: false, error: "daemon_unavailable", message: err?.message || String(err) });
      }
    }
    json(res, 200, { ok: true, mode: HOST_MODE ? "host" : "container", capabilities: { mode: HOST_MODE ? "host" : "container", presence: PRESENCE } });
  },
  "GET /api/host/status": async (req, res) => {
    if (!HOST_WIRED) {
      return json(res, 200, { ok: true, mode: HOST_MODE ? "host" : "container", status: { ...pauseFields(), strictness: state.strictness } });
    }
    try {
      const data = await hostDaemonRequest("/api/host/status");
      applyHostStatus(data);
      json(res, 200, data);
    } catch (err) {
      json(res, err?.status || 502, { ok: false, error: "daemon_unavailable", message: err?.message || String(err) });
    }
  },
  "POST /api/session/cleanup": async (req, res) => {
    if (!HOST_WIRED) return json(res, 400, { ok: false, error: "not_host_mode" });
    const body = await readBody(req, 64 * 1024);
    try {
      const data = await hostDaemonRequest("/api/session/cleanup", { method: "POST", body, timeoutMs: 10000 });
      json(res, 200, data);
    } catch (err) {
      json(res, err?.status || 502, err?.payload || { ok: false, error: "daemon_unavailable", message: err?.message || String(err) });
    }
  },
  "GET /api/host/events": (req, res) => {
    if (!HOST_WIRED) return json(res, 404, { error: "not_found" });
    let target;
    try { target = new URL(`${HOST_INTERNAL_URL}/api/events`); } catch { return json(res, 502, { error: "daemon_unavailable" }); }
    const upstream = http.get({
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      headers: { Authorization: `Bearer ${HOST_INTERNAL_TOKEN}`, Accept: "text/event-stream" },
    }, (up) => {
      res.writeHead(up.statusCode || 200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      up.pipe(res);
      up.on("error", () => res.end());
    });
    upstream.on("error", () => { if (!res.headersSent) json(res, 502, { error: "daemon_unavailable" }); else res.end(); });
    req.on("close", () => { try { upstream.destroy(); } catch { /* ignore */ } });
    upstream.end();
  },
  "POST /api/brave/restart": (req, res) => {
    if (!braveDown()) return json(res, 409, { error: "Brave is responding" });
    // The supervisor starts it again.
    execFile("pkill", ["-9", "-x", "brave"], () => json(res, 200, {}));
  },
  "GET /api/push": (req, res) => json(res, 200, { key: pushState.publicKey, devices: pushState.subscriptions.length }),
  "POST /api/push/subscribe": async (req, res) => {
    const { subscription } = await readBody(req);
    const { endpoint, keys } = subscription ?? {};
    if (!pushEndpoint(endpoint) || typeof keys?.p256dh !== "string" || typeof keys?.auth !== "string") return json(res, 400, { error: "subscription" });
    pushState.subscriptions = [...pushState.subscriptions.filter((s) => s.endpoint !== endpoint), { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } }].slice(-20);
    savePush();
    json(res, 200, { devices: pushState.subscriptions.length });
  },
  "POST /api/push/unsubscribe": async (req, res) => {
    const { endpoint } = await readBody(req);
    pushState.subscriptions = pushState.subscriptions.filter((s) => s.endpoint !== endpoint);
    savePush();
    json(res, 200, {});
  },
  "GET /api/strictness": (req, res) => json(res, 200, { strictness: state.strictness }),
  "POST /api/strictness": async (req, res) => {
    const body = await readBody(req);
    const next = body?.strictness;
    if (!isValidStrictness(next)) {
      return json(res, 400, { error: "invalid_strictness", strictness: state.strictness });
    }
    const changed = next !== state.strictness;
    state.strictness = next;
    persistStrictness(state.strictness);
    if (changed) log("You", `Strictness set to ${state.strictness}`);
    publish();
    json(res, 200, { ok: true, strictness: state.strictness });
  },
  "GET /api/needs-you": (req, res) => json(res, 200, { needsYou: buildNeedsYou() }),
  "POST /api/steer": async (req, res) => {
    const body = await readBody(req);
    const rawSession = typeof body?.sessionId === "string" && body.sessionId.trim()
      ? body.sessionId.trim()
      : followed;
    if (typeof rawSession !== "string" || !rawSession) {
      return json(res, 400, { error: "session" });
    }
    if (typeof body?.text !== "string") return json(res, 400, { error: "text" });
    const text = body.text.trim();
    if (!text) return json(res, 400, { error: "text" });
    if (text.length > 1000) return json(res, 400, { error: "text_too_long" });
    const entry = {
      id: crypto.randomUUID(),
      sessionId: rawSession,
      text,
      createdAt: Date.now(),
    };
    const queue = state.steering.get(rawSession) ?? [];
    queue.push(entry);
    state.steering.set(rawSession, queue);
    log("You", `Steering: ${clip(text, 60)}`, {
      session: rawSession,
      steering: true,
      steeringId: entry.id,
    });
    publish();
    json(res, 200, {
      ok: true,
      id: entry.id,
      sessionId: rawSession,
      queued: queue.length,
    });
  },
  "GET /api/steer": (req, res, url) => {
    const querySession = url.searchParams.get("sessionId");
    const sid = typeof querySession === "string" && querySession.trim() ? querySession.trim() : followed;
    if (typeof sid !== "string" || !sid) return json(res, 200, { messages: [], count: 0 });
    const queue = state.steering.get(sid) ?? [];
    const messages = [...queue];
    const drainParam = String(url.searchParams.get("drain") ?? "").toLowerCase();
    const drain = drainParam === "1" || drainParam === "true";
    if (drain && queue.length > 0) {
      state.steering.delete(sid);
      publish();
    }
    json(res, 200, { messages, count: messages.length });
  },
  "GET /api/voice": (req, res) => json(res, 200, { ...state.voice }),
  "POST /api/voice": async (req, res) => {
    const body = await readBody(req);
    const updates = {};
    for (const field of ["active", "capturing", "speaking", "cloudConsent"]) {
      if (body?.[field] === undefined) continue;
      if (typeof body[field] !== "boolean") return json(res, 400, { error: "invalid_voice" });
      updates[field] = body[field];
    }
    for (const field of ["provider", "inputMode"]) {
      if (body?.[field] === undefined) continue;
      if (typeof body[field] !== "string" || !body[field].trim()) {
        return json(res, 400, { error: "invalid_voice" });
      }
      updates[field] = clip(body[field], 40);
    }
    if (body?.caption !== undefined) {
      if (typeof body.caption !== "string") return json(res, 400, { error: "invalid_voice" });
      updates.caption = clip(body.caption, 500);
    }
    Object.assign(state.voice, updates);
    publish();
    json(res, 200, { ok: true, voice: { ...state.voice } });
  },
  "GET /api/rules": (req, res) => json(res, 200, { hosts: rules }),
  "POST /api/rules": async (req, res) => {
    const { hosts } = await readBody(req);
    if (!Array.isArray(hosts)) return json(res, 400, { error: "hosts" });
    rules = [...new Set(hosts.map(cleanHost).filter(Boolean))].sort();
    saveRules();
    publish();
    json(res, 200, { hosts: rules });
  },
  "GET /api/gate": async (req, res, url) => {
    const session = url.searchParams.get("session");
    if (HOST_WIRED) {
      await refreshHostStatus();
      const currentLease = () => hostLeaseToken;
      if (pauseActive()) return json(res, 200, { go: false, locked: true, leaseToken: currentLease(), strictness: state.strictness, ...pauseFields() });
      if (held(session)) await nextChange();
      await refreshHostStatus();
      if (pauseActive()) return json(res, 200, { go: false, locked: true, leaseToken: currentLease(), strictness: state.strictness, ...pauseFields() });
      return json(res, 200, { go: !held(session), leaseToken: currentLease(), strictness: state.strictness, ...pauseFields() });
    }
    if (pauseActive()) return json(res, 200, { go: false, locked: true, leaseToken, strictness: state.strictness, ...pauseFields() });
    if (held(session)) await nextChange();
    if (pauseActive()) return json(res, 200, { go: false, locked: true, leaseToken, strictness: state.strictness, ...pauseFields() });
    json(res, 200, { go: !held(session), leaseToken, strictness: state.strictness, ...pauseFields() });
  },
  "POST /api/control/lease": async (req, res) => {
    const { sessionId } = await readBody(req);
    if (HOST_WIRED) {
      try {
        const data = await hostDaemonRequest("/api/control/lease", { method: "POST", body: { sessionId }, timeoutMs: 1500 });
        applyHostStatus(data);
        if (typeof data.leaseToken === "string" && data.leaseToken) hostLeaseToken = data.leaseToken;
        publish();
        return json(res, 200, { ok: true, leaseToken: hostLeaseToken, ownerSessionId: sessionId || followed, locked: false });
      } catch (err) {
        return json(res, err?.status || 502, err?.payload || { ok: false, error: "control_blocked", message: err?.message || String(err) });
      }
    }
    const resumed = clearHumanPause();
    if (held(sessionId)) return json(res, 409, { ok: false, locked: true });
    if (resumed) {
      log("You", "Took control");
      if (!publish()) syncDriverLease();
    }
    json(res, 200, { ok: true, leaseToken, ownerSessionId: sessionId || followed, locked: false });
  },
  "POST /api/panic": async (req, res) => {
    const { reason } = await readBody(req);
    const reasonText = clip(reason, 140);
    state.mode = "watch";
    leaseToken = crypto.randomUUID();
    clearAllSteering();
    state.voice.capturing = false;
    state.voice.speaking = false;
    state.voice.active = false;
    const stoppedAt = Date.now();
    const stopped = state.turns.splice(0);
    for (const turn of stopped) {
      answered.set(turn.id, true);
      turnAnswers.set(turn.id, { decision: "stop", blocked: true, at: stoppedAt });
    }
    if (HOST_WIRED) {
      let result = null;
      try {
        result = await hostDaemonRequest("/api/panic", { method: "POST", body: { reason: reasonText } });
      } catch (err) {
        return json(res, err?.status || 502, { ok: false, error: "daemon_unavailable", message: err?.message || String(err) });
      }
      applyHostStatus(result?.status || result);
      log("You", reasonText ? `Pressed Stop: ${clip(reasonText, 60)}` : "Pressed Stop", { panic: true });
      publish();
      return json(res, 200, { ok: true, mode: state.mode, panicActive: true, reason: state.panicReason || reasonText });
    }
    state.panicActive = true;
    state.panicReason = reasonText;
    state.panicAt = Date.now();
    log("You", reasonText ? `Pressed Stop: ${clip(reasonText, 60)}` : "Pressed Stop", { panic: true });
    driverPanic(reasonText).catch(() => {});
    syncDriverLease();
    publish();
    json(res, 200, { ok: true, mode: state.mode, panicActive: true, reason: state.panicReason });
  },
  "POST /api/human-active": async (req, res) => {
    const body = await readBody(req);
    const active = body?.active === true || body?.active === "true" || body?.active === 1;
    const reasonText = clip(body?.reason, 140);
    if (HOST_WIRED) {
      let result;
      try {
        result = active
          ? await hostDaemonRequest("/api/human-active", { method: "POST", body: { active: true, reason: reasonText || "physical_input" } })
          : await hostDaemonRequest("/api/control/resume", { method: "POST", body: { reason: reasonText || "handed back" } });
      } catch (err) {
        return json(res, err?.status || 502, { ok: false, error: "daemon_unavailable", message: err?.message || String(err) });
      }
      applyHostStatus(result);
      if (!active) log("You", "Handed back control");
      publish();
      return json(res, 200, { ok: true, mode: state.mode, ...pauseFields() });
    }
    if (active) {
      const wasActive = state.humanActive;
      state.humanActive = true;
      state.humanReason = reasonText || "Physical input detected";
      state.humanSince = wasActive && state.humanSince ? state.humanSince : Date.now();
      leaseToken = crypto.randomUUID();
      if (!wasActive) log("You", reasonText ? `Took over the desktop: ${clip(reasonText, 60)}` : "Took over the desktop");
      driverCall("leaseRevoke", { reason: state.humanReason }).catch(() => {});
      syncDriverLease();
      publish();
      return json(res, 200, { ok: true, mode: state.mode, ...pauseFields() });
    }
    const resumed = clearHumanPause();
    if (resumed) log("You", "Handed back control");
    syncDriverLease();
    publish();
    json(res, 200, { ok: true, mode: state.mode, ...pauseFields() });
  },
  "POST /api/control/revoke": async (req, res) => {
    const { reason } = await readBody(req);
    leaseToken = crypto.randomUUID();
    state.mode = "control";
    if (HOST_WIRED) {
      try {
        const data = await hostDaemonRequest("/api/control/revoke", { method: "POST", body: { reason } });
        applyHostStatus(data);
      } catch (err) {
        return json(res, err?.status || 502, { ok: false, error: "daemon_unavailable", message: err?.message || String(err) });
      }
      log("You", reason ? `Revoked control: ${clip(reason, 60)}` : "Took control");
      publish();
      return json(res, 200, { ok: true, leaseToken: hostLeaseToken, state: pauseFields().state });
    }
    log("You", reason ? `Revoked control: ${clip(reason, 60)}` : "Took control");
    driverCall("leaseRevoke", { reason }).catch(() => {});
    publish();
    json(res, 200, { ok: true, leaseToken });
  },
  "POST /api/control/resume": async (req, res) => {
    const { reason } = await readBody(req);
    if (HOST_WIRED) {
      let data;
      try {
        data = await hostDaemonRequest("/api/control/resume", { method: "POST", body: { reason } });
      } catch (err) {
        return json(res, err?.status || 502, { ok: false, error: "daemon_unavailable", message: err?.message || String(err) });
      }
      const wasPaused = state.humanActive || state.panicActive;
      applyHostStatus(data);
      if (wasPaused) log("You", "Handed back control");
      publish();
      return json(res, 200, { ok: true, state: data?.state || pauseFields().state, status: data?.status || null, leaseToken: hostLeaseToken, ...pauseFields() });
    }
    const resumed = clearHumanPause();
    if (resumed) log("You", "Handed back control");
    syncDriverLease();
    publish();
    json(res, 200, { ok: true, state: pauseFields().state, status: { ...pauseFields() } });
  },
  "POST /api/session": async (req, res) => {
    const { agent, label: wanted, text, target } = await readBody(req);
    const base = clip(agent, 24) || "Agent";
    const taken = new Set([...sessions.values()].map((x) => x.label));
    // A wrapper that outlived a viewer restart asks for its old label back.
    let name = clip(wanted, 30);
    if (!name || taken.has(name)) {
      let n = 1;
      while (taken.has(n === 1 ? base : `${base} ${n}`)) n += 1;
      name = n === 1 ? base : `${base} ${n}`;
    }
    // Random ids are never reused, so a wrapper can tell a restart from a 404.
    const session = {
      id: crypto.randomUUID(), label: name, text: "", at: 0, seen: Date.now(),
      status: SESSION_STATUS.ACTIVE, createdAt: Date.now(), closingAt: null,
      tabs: [], closeAttempts: 0, incidents: [], tutoring: false, tutoringCaption: "",
    };
    // Its last status and tab come back too, so it shows in the dropdown at once.
    if (typeof text === "string" && text) { session.text = clip(text, 80); session.at = Date.now(); }
    if (typeof target === "string" && /^[A-Z0-9]+$/i.test(target)) session.target = target;
    sessions.set(session.id, session);
    persistSession(session);
    expectAgentTab(AGENT_START_MS);
    json(res, 200, { id: session.id, label: session.label });
  },
  // An agent is about to change tabs; opening one also pulls it to the front.
  "POST /api/session/tabs": async (req, res) => {
    expectAgentTab();
    json(res, 200, {});
  },
  "POST /api/session/target": async (req, res) => {
    const { id, target } = await readBody(req);
    const current = sessions.get(id);
    if (current && typeof target === "string" && /^[A-Z0-9]+$/i.test(target)) {
      // A tab has one owner: two sessions that grab a fresh tab at once can't share it.
      if ([...sessions.values()].some((s) => s !== current && s.target === target)) return json(res, 409, { taken: true });
      if (isClosing(current) && current.target && current.target !== target) mergeSessionTabs(current, [current.target]);
      current.target = target;
      persistSession(current);
      expectAgentTab();
      // Put back whatever the human was looking at.
      activated = null;
      activateTab();
    }
    json(res, 200, {});
  },
  "POST /api/session/tutoring": async (req, res) => {
    const body = await readBody(req);
    const id = body?.sessionId ?? body?.session ?? body?.id;
    const current = sessions.get(id);
    if (!current) return json(res, 404, {});
    const tutoring = body?.tutoring === true || body?.tutoring === "true" || body?.tutoring === 1;
    current.tutoring = tutoring;
    current.tutoringCaption = tutoring ? clip(body?.caption, 160) : "";
    current.at = Date.now();
    log(current.label, tutoring ? "Tutoring mode on" : "Tutoring mode off", { session: id, tutoring });
    publish();
    json(res, 200, {
      ok: true,
      sessionId: id,
      tutoring: current.tutoring,
      caption: current.tutoringCaption,
    });
  },
  "POST /api/session/end": async (req, res) => {
    const { id, tabs } = await readBody(req);
    // alreadyClosed is only a hint: the viewer still verifies and closes stragglers.
    const result = await beginSessionTeardown(id, { closeItsTab: true, extraTabs: tabs });
    publish();
    json(res, 200, { ok: true, verified: result?.verified !== false });
  },
  "POST /api/session/beat": async (req, res) => {
    const { id, tabs } = await readBody(req);
    const current = sessions.get(id);
    if (isClosing(current)) {
      // A beat during teardown only updates resources: it never revives the session.
      if (Array.isArray(tabs)) {
        mergeSessionTabs(current, tabs);
        persistSession(current);
      }
      return json(res, 200, { closing: true });
    }
    if (current) {
      current.seen = Date.now();
      // Every tab it owns, popups too: all of them close if the agent dies.
      if (Array.isArray(tabs)) current.tabs = normalizeTabs(tabs);
      persistSession(current);
    }
    json(res, current ? 200 : 404, {});
  },
  "POST /api/activity": async (req, res) => {
    const { session, text, quiet } = await readBody(req);
    const current = sessions.get(session);
    if (!current) return json(res, 404, {});
    current.text = clip(text, 80);
    current.at = Date.now();
    if (!quiet) log(current.label, current.text, { session });
    publish();
    json(res, 200, { front: followed === session });
  },
  "POST /api/follow": async (req, res) => {
    const { id } = await readBody(req);
    if (sessions.has(id)) { followed = id; pinned = true; activated = null; if (!publish()) syncDriverLease(); }
    json(res, 200, {});
  },
  // From the Ridealong extension: the human clicked a tab in Brave.
  "POST /api/focus": async (req, res) => {
    const { session } = await readBody(req);
    const id = sessions.has(session) ? session : null;
    // Tab changes an agent just caused aren't the human's choice.
    if (Date.now() < agentTabsUntil) return json(res, 200, { taken: false, retry: agentTabsUntil - Date.now() });
    if (id !== followed) { followed = id; pinned = true; activated = sessions.get(id)?.target ?? null; if (!publish()) syncDriverLease(); }
    json(res, 200, { taken: true });
  },
  // Native desktop window focus reported by the driver.
  "POST /api/session/focus": async (req, res) => {
    const { sessionId, windowId, title, wmClass, pid } = await readBody(req);
    const activeWindow = {
      id: windowId,
      title: clip(title, 120),
      wmClass: clip(wmClass, 60),
      pid,
    };
    state.activeWindow = activeWindow;
    const current = sessions.get(sessionId);
    if (current) {
      current.activeWindow = activeWindow;
      current.seen = Date.now();
    }
    publish();
    json(res, 200, { ok: true });
  },
  "POST /api/turn": async (req, res) => {
    const body = await readBody(req);
    const session = body?.session ?? body?.sessionId;
    const current = sessions.get(session);
    if (!current) return json(res, 404, {});
    const rawKind = clip(body?.kind, 20).toLowerCase();
    const kind = ["approve", "approval", "ask", "handover"].includes(rawKind) ? rawKind : "handover";
    const at = Date.now();
    const classes = Array.isArray(body?.classes)
      ? body.classes.filter((item) => typeof item === "string" && item.trim()).map((item) => clip(item, 60)).slice(0, 20)
      : [];
    const turn = {
      id: ++nextTurn,
      session,
      agent: current.label,
      reason: clip(body?.reason, 200) || (kind === "approve" || kind === "approval" ? "Approval required" : ""),
      at,
      limit: (Number(body?.minutes) || 10) * 60000,
      deadline: null,
      kind,
      host: clip(body?.host, 80),
      ...(body?.signature ? { signature: clip(body.signature, 512) } : {}),
      ...(body?.tool ? { tool: clip(body.tool, 80) } : {}),
      ...(body?.app ? { app: clip(body.app, 120) } : {}),
      ...(body?.actionClass ? { actionClass: clip(body.actionClass, 60) } : {}),
      ...(body?.scope ? { scope: clip(body.scope, 20) } : {}),
      ...(classes.length ? { classes } : {}),
    };
    state.turns.push(turn);
    current.text = "Waiting for you";
    current.at = at;
    const approval = kind === "approve" || kind === "approval";
    log(turn.agent, approval
      ? `Wants to act on ${turn.app || turn.host || turn.tool || "an action"}`
      : `Asked you: ${turn.reason}`, {
      ask: true,
      session,
      turn: turn.id,
      ...(turn.actionClass ? { actionClass: turn.actionClass } : {}),
    });
    notify(turn);
    pushTurn(turn);
    if (!publish()) syncDriverLease();
    json(res, 200, { id: turn.id, ...place(turn) });
  },
  "GET /api/turn/wait": async (req, res, url) => {
    const id = Number(url.searchParams.get("id"));
    if (state.turns.some((t) => t.id === id)) await nextChange();
    const turn = state.turns.find((t) => t.id === id);
    const open = Boolean(turn);
    const answer = turnAnswers.get(id);
    const done = Boolean(answer) || answered.has(id);
    const blocked = answer ? answer.blocked === true : answered.get(id) === true;
    const decision = answer?.decision ?? (done ? (blocked ? "block" : "allow") : null);
    json(res, 200, {
      done,
      blocked,
      allowed: done && !blocked,
      decision,
      lost: !open && !done,
      ...(turn ? place(turn) : {}),
    });
  },
  "POST /api/turn/answer": async (req, res) => {
    const body = await readBody(req);
    const id = body?.id;
    const rawDecision = body?.decision ?? body?.answer ?? body?.action
      ?? (body?.blocked === true ? "block" : body?.blocked === false ? "allow" : "");
    const decision = clip(rawDecision, 30).toLowerCase();
    if (!["allow", "allow_session", "block", "decline", "done", "stop"].includes(decision)) {
      return json(res, 400, { error: "invalid_decision" });
    }
    const blocked = decision === "block" || decision === "decline" || decision === "stop";
    const turn = state.turns.find((t) => t.id === id);
    if (turn) {
      state.turns = state.turns.filter((t) => t !== turn);
      answered.set(turn.id, blocked);
      turnAnswers.set(turn.id, { decision, blocked, at: Date.now() });
      const asker = sessions.get(turn.session);
      if (asker) { asker.text = "Carrying on"; asker.at = Date.now(); }
      const approval = turn.kind === "approval" || turn.kind === "approve";
      const where = turn.host || turn.app || "";
      let text;
      if (approval) {
        const verb = blocked ? "Blocked" : "Allowed";
        text = `${verb} ${turn.agent}${where ? `${turn.host ? " on " : " in "}${where}` : ""}${decision === "allow_session" ? " for this session" : ""}`;
      } else {
        text = blocked ? "Declined" : "Handed back";
      }
      log("You", text, { session: turn.session, answers: turn.id, waited: Date.now() - turn.at });
    }
    if (!state.turns.length) pinned = false;
    if (state.mode === "control" && !state.turns.length) state.mode = "auto";
    clearHumanPause();
    if (!publish()) syncDriverLease();
    json(res, 200, { ok: true, id, decision, answered: Boolean(turn) });
  },
  "POST /api/handover": async (req, res) => {
    const { session, reason, minutes, kind, host, tool, app, actionClass, classes, signature } = await readBody(req);
    const current = sessions.get(session);
    if (!current) return json(res, 404, {});
    const at = Date.now();
    const turn = { id: ++nextTurn, session, agent: current.label, reason: clip(reason, 140), at, limit: (Number(minutes) || 10) * 60000, deadline: null,
      kind: kind === "approval" ? "approval" : "handover", host: clip(host, 80),
      ...(signature ? { signature: clip(signature, 512) } : {}),
      ...(tool ? { tool: clip(tool, 80) } : {}),
      ...(app ? { app: clip(app, 120) } : {}),
      ...(actionClass ? { actionClass: clip(actionClass, 60) } : {}),
      ...(Array.isArray(classes) && classes.length ? { classes: classes.filter((c) => typeof c === "string").slice(0, 20) } : {}) };
    state.turns.push(turn);
    current.text = "Waiting for you";
    current.at = at;
    log(turn.agent, turn.kind === "approval" ? `Wants to act on ${turn.host}` : `Asked you: ${turn.reason}`, { ask: true, session, turn: turn.id });
    notify(turn);
    pushTurn(turn);
    if (!publish()) syncDriverLease();
    json(res, 200, { id: turn.id, ...place(turn) });
  },
  "GET /api/handover/wait": async (req, res, url) => {
    const id = Number(url.searchParams.get("id"));
    if (state.turns.some((t) => t.id === id)) await nextChange();
    const open = state.turns.some((t) => t.id === id);
    const turn = state.turns.find((t) => t.id === id);
    json(res, 200, { done: answered.has(id), blocked: answered.get(id) === true, lost: !open && !answered.has(id), ...(turn ? place(turn) : {}) });
  },
  "POST /api/handover/cancel": async (req, res) => {
    const { id } = await readBody(req);
    const turn = state.turns.find((t) => t.id === id);
    if (turn) log(turn.agent, "Stopped waiting for you", { ask: true, session: turn.session, answers: turn.id, waited: Date.now() - turn.at });
    state.turns = state.turns.filter((t) => t.id !== id);
    if (!publish()) syncDriverLease();
    json(res, 200, {});
  },
  // Names the turn, so a double click or a second device can't answer the next one.
  "POST /api/done": async (req, res) => {
    const { id, blocked } = await readBody(req);
    const turn = state.turns.find((t) => t.id === id);
    if (turn) {
      state.turns = state.turns.filter((t) => t !== turn);
      answered.set(turn.id, Boolean(blocked));
      turnAnswers.set(turn.id, { decision: blocked ? "block" : "allow", blocked: Boolean(blocked), at: Date.now() });
      const asker = sessions.get(turn.session);
      if (asker) { asker.text = "Carrying on"; asker.at = Date.now(); }
      log("You", turn.kind !== "approval" && turn.kind !== "approve" ? (blocked ? "Declined" : "Handed back") : `${blocked ? "Blocked" : "Allowed"} ${turn.agent} on ${turn.host}`,
        { session: turn.session, answers: turn.id, waited: Date.now() - turn.at });
    }
    if (!state.turns.length) pinned = false;
    if (state.mode === "control" && !state.turns.length) state.mode = "auto";
    clearHumanPause();
    if (!publish()) syncDriverLease();
    json(res, 200, {});
  },
  "POST /api/mode": async (req, res) => {
    const { mode } = await readBody(req);
    if (!MODES.has(mode)) return json(res, 400, { error: "unknown mode" });
    const previous = state.mode;
    if (HOST_WIRED) {
      state.mode = mode;
      if (mode !== previous) {
        if (mode === "control") {
          try {
            const data = await hostDaemonRequest("/api/control/revoke", { method: "POST", body: { reason: "viewer_control" } });
            applyHostStatus(data);
          } catch { /* mode change still applies locally */ }
          log("You", "Took control");
        } else if (previous === "control") {
          try {
            const data = await hostDaemonRequest("/api/control/resume", { method: "POST", body: { reason: "viewer_release" } });
            applyHostStatus(data);
          } catch { /* mode change still applies locally */ }
          log("You", "Released control");
        }
      }
      publish();
      return json(res, 200, {});
    }
    if (mode !== state.mode && mode === "control") log("You", "Took control");
    if (mode !== state.mode && state.mode === "control") log("You", "Released control");
    state.mode = mode;
    clearHumanPause();
    if (!publish()) syncDriverLease();
    json(res, 200, {});
  },
};

const skillError = (res, err) => {
  const code = err?.code || "error";
  if (code === "version_conflict") {
    return json(res, 409, {
      error: "version_conflict",
      message: err?.message || "version conflict",
      currentVersion: err?.currentVersion ?? null,
      expectedVersion: err?.expectedVersion ?? null,
    });
  }
  if (code === "not_found") {
    return json(res, 404, { error: "not_found", message: err?.message || "not found" });
  }
  return json(res, 400, { error: code, message: err?.message || String(err) });
};

// Skills, routines and memory management endpoints. Auth, host allow-list and
// origin checks run in the main request handler before this is reached.
const handleSkillApi = async (req, res, url) => {
  const pathname = url.pathname;
  const method = req.method;
  const decoded = (text) => {
    try { return decodeURIComponent(text); } catch { return null; }
  };
  try {
    if (pathname === "/api/skills") {
      if (method !== "GET") return json(res, 405, { error: "method_not_allowed" }), true;
      const { store } = getSkillRuntime();
      json(res, 200, { skills: store.listSkills() });
      return true;
    }
    if (pathname.startsWith("/api/skills/")) {
      const { store } = getSkillRuntime();
      const id = decoded(pathname.slice("/api/skills/".length));
      if (id === null) return json(res, 400, { error: "invalid_id" }), true;
      if (method === "GET") {
        json(res, 200, { skill: store.readSkill(id) });
        return true;
      }
      if (method === "PUT") {
        const body = await readBody(req, 256 * 1024);
        if (typeof body?.content !== "string") return json(res, 400, { error: "invalid_skill", message: "content must be a string" }), true;
        const saved = store.writeSkill(id, body.content, { expectedVersion: body.expectedVersion });
        json(res, 200, { ok: true, skill: saved, version: saved.version });
        return true;
      }
      if (method === "DELETE") {
        const deleted = store.deleteSkill(id);
        json(res, 200, { ok: true, deleted });
        return true;
      }
      json(res, 405, { error: "method_not_allowed" });
      return true;
    }
    if (pathname === "/api/routines") {
      if (method !== "GET") return json(res, 405, { error: "method_not_allowed" }), true;
      const { store } = getSkillRuntime();
      json(res, 200, { routines: store.listRoutines() });
      return true;
    }
    if (pathname.startsWith("/api/routines/")) {
      const { store } = getSkillRuntime();
      const id = decoded(pathname.slice("/api/routines/".length));
      if (id === null) return json(res, 400, { error: "invalid_id" }), true;
      if (method === "GET") {
        json(res, 200, { routine: store.readRoutine(id) });
        return true;
      }
      if (method === "PUT") {
        const body = await readBody(req, 128 * 1024);
        const rawRoutine = body?.routine;
        if (!rawRoutine || typeof rawRoutine !== "object" || Array.isArray(rawRoutine)) {
          return json(res, 400, { error: "invalid_routine", message: "routine must be an object" }), true;
        }
        if (rawRoutine.id === undefined || rawRoutine.id === null || rawRoutine.id === "") {
          rawRoutine.id = id;
        } else if (rawRoutine.id !== id) {
          return json(res, 400, { error: "invalid_id", message: "routine id must match URL" }), true;
        }
        const saved = store.writeRoutine(rawRoutine, { expectedVersion: body.expectedVersion });
        json(res, 200, { ok: true, routine: saved, version: saved.version });
        return true;
      }
      if (method === "DELETE") {
        const deleted = store.deleteRoutine(id);
        json(res, 200, { ok: true, deleted });
        return true;
      }
      json(res, 405, { error: "method_not_allowed" });
      return true;
    }
    if (pathname === "/api/memory") {
      if (method !== "GET") return json(res, 405, { error: "method_not_allowed" }), true;
      const { memory } = getSkillRuntime();
      json(res, 200, { notes: memory.listNotes() });
      return true;
    }
    if (pathname.startsWith("/api/memory/")) {
      const { memory } = getSkillRuntime();
      const key = decoded(pathname.slice("/api/memory/".length));
      if (key === null) return json(res, 400, { error: "invalid_key" }), true;
      if (method === "GET") {
        const note = memory.readNote(key);
        if (!note) return json(res, 404, { error: "not_found" }), true;
        json(res, 200, { note });
        return true;
      }
      if (method === "DELETE") {
        const deleted = memory.deleteNote(key);
        json(res, 200, { ok: true, deleted });
        return true;
      }
      json(res, 405, { error: "method_not_allowed" });
      return true;
    }
  } catch (err) {
    skillError(res, err);
    return true;
  }
  return false;
};

const serveStatic = (res, pathname) => {
  const name = pathname === "/" ? "/index.html" : pathname;
  const file = path.normalize(path.join(PUBLIC, decodeURIComponent(name)));
  if (!file.startsWith(PUBLIC + path.sep)) return json(res, 404, {});
  fs.readFile(file, (err, data) => {
    if (err) return json(res, 404, {});
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file)] || "application/octet-stream",
      "Cache-Control": /^\/(vendor|fonts)\//.test(name) ? "public, max-age=86400" : "no-cache",
      ...SECURITY_HEADERS,
    });
    res.end(data);
  });
};

// The extension can only change which session the viewer shows, nothing else.
const fromExtension = (req, url) => url.pathname === "/api/focus"
  && req.socket.remoteAddress === "127.0.0.1"
  && (req.headers.origin ?? "").startsWith("chrome-extension://");

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (!hostAllowed(req)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end(`This address isn't allowed. Add ${hostname(req.headers.host)} with: ridealong up --allow-host ${hostname(req.headers.host)}`);
  }
  const extension = fromExtension(req, url);
  if (!extension && !authorised(req, url)) {
    res.writeHead(401, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Open the link ridealong up printed, including its token.");
  }
  if (TOKEN && url.searchParams.get("token") === TOKEN) {
    res.setHeader("Set-Cookie", `ridealong=${TOKEN}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`);
  }
  if ((req.method === "POST" || req.method === "PUT" || req.method === "DELETE") && !extension && !sameOrigin(req)) {
    return json(res, 403, { error: "origin" });
  }
  const route = api[`${req.method} ${url.pathname}`];
  try {
    if (route) return await route(req, res, url);
    if (await handleSkillApi(req, res, url)) return;
    if (req.method === "GET") return serveStatic(res, url.pathname);
    json(res, 404, {});
  } catch (e) {
    if (!res.headersSent) json(res, 400, { error: e.message });
  }
});

const wss = new WebSocketServer({ noServer: true, handleProtocols: (p) => (p.has("binary") ? "binary" : false) });
const hostStreamWss = new WebSocketServer({ noServer: true, handleProtocols: (p) => (p.has("binary") ? "binary" : false) });
// ws -> { backpressure } so each viewer gets latest-frame-wins delivery.
const hostStreams = new Map();
const parseHostStreamMessage = (data) => {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (buf.length >= FRAME_HEADER_BYTES) {
    try {
      const decoded = decodeBinaryFrame(buf);
      if (decoded.kind === FRAME_KIND.ACK) return { ack: true, ackSeq: decoded.seq };
      return { seq: decoded.seq };
    } catch { /* not a binary frame */ }
  }
  try {
    const message = JSON.parse(buf.toString("utf8"));
    if (message && message.type === "frame.ack") {
      const seq = Number(message.seq);
      return { ack: true, ackSeq: Number.isFinite(seq) ? seq : null };
    }
    const seq = Number(message?.seq);
    return { seq: Number.isFinite(seq) ? seq : undefined };
  } catch {
    return {};
  }
};
hostStreamWss.on("connection", (ws) => {
  hostStreams.set(ws, { backpressure: createFrameBackpressure() });
  const safeSend = (client, payload) => {
    if (client.readyState !== 1) return;
    try { client.send(payload); } catch { /* client vanished */ }
  };
  ws.on("message", (data) => {
    const parsed = parseHostStreamMessage(data);
    if (parsed.ack) {
      const meta = hostStreams.get(ws);
      if (!meta || parsed.ackSeq === null || parsed.ackSeq === undefined) return;
      const next = meta.backpressure.ack(parsed.ackSeq);
      if (next.action === "send" && next.frame) safeSend(ws, next.frame.data);
      return;
    }
    for (const [client, meta] of hostStreams) {
      if (client === ws || client.readyState !== 1) continue;
      const pushed = meta.backpressure.push({ seq: parsed.seq, data });
      if (pushed.action === "send") safeSend(client, pushed.frame.data);
    }
  });
  const drop = () => hostStreams.delete(ws);
  ws.on("close", drop);
  ws.on("error", drop);
});

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/host-stream") {
    if (!HOST_MODE || !hostAllowed(req) || !authorised(req, url) || !sameOrigin(req)) return socket.destroy();
    hostStreamWss.handleUpgrade(req, socket, head, (ws) => hostStreamWss.emit("connection", ws, req));
    return;
  }
  if (url.pathname !== "/websockify" || !hostAllowed(req) || !authorised(req, url) || !sameOrigin(req)) return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => {
    const vnc = net.connect(VNC_PORT, "127.0.0.1");
    const filter = createRfbFilter({
      isInputAllowed: () => !locked(),
      onBlocked: (type) => { blockedInputCount += 1; },
      onProtocolError: () => { vnc.destroy(); ws.close(1002, "rfb protocol error"); },
    });
    vnc.on("data", (d) => {
      const result = filter.onServerData(d);
      if (result.error) return;
      if (ws.readyState === ws.OPEN) ws.send(d);
    });
    // Only parsed client frames reach the VNC server; locked input is dropped.
    ws.on("message", (d) => {
      const result = filter.onClientData(d);
      if (result.error) {
        vnc.destroy();
        if (ws.readyState === ws.OPEN) ws.close(1002, "rfb protocol error");
        return;
      }
      for (const frame of result.forward) vnc.write(frame);
    });
    vnc.on("close", () => ws.close());
    vnc.on("error", () => ws.close());
    ws.on("close", () => vnc.destroy());
    ws.on("error", () => vnc.destroy());
  });
});

if (HOST_WIRED) {
  void refreshHostStatus().then((changed) => { if (changed) publish(); }).catch(() => {});
  startHostSync();
}
server.listen(PORT, HOST, () => {
  const address = server.address();
  const actualPort = address && typeof address === "object" ? address.port : PORT;
  console.log(`viewer on http://${HOST}:${actualPort}`);
});
