// Shared session lifecycle and cleanup helpers used by the MCP bridge, viewer,
// supervisor and host daemon.
import fs from "node:fs";

export const SESSION_STATUS = Object.freeze({
  ACTIVE: "active",
  DRAINING: "draining",
  CLOSING: "closing",
  VERIFIED: "verified",
});

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));

export async function retryWithBackoff(fn, { attempts = 3, baseMs = 150, maxMs = 1500, shouldRetry } = {}) {
  const total = Math.max(1, Number(attempts) || 1);
  let lastError;
  for (let attempt = 1; attempt <= total; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      if (attempt >= total) throw err;
      if (shouldRetry) {
        let retry;
        try { retry = await shouldRetry(err, attempt); } catch { retry = false; }
        if (!retry) throw err;
      }
      const delay = Math.min(Number(maxMs) || 0, (Number(baseMs) || 0) * 2 ** (attempt - 1));
      await sleep(delay);
    }
  }
  throw lastError;
}

export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    if (err?.code === "EPERM") return true;
    return false;
  }
}

export function isProcessGroupAlive(pgid) {
  const n = Number(pgid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(-n, 0);
    return true;
  } catch (err) {
    if (err?.code === "EPERM") return true;
    return false;
  }
}

export async function killPids(pids, { termMs = 1000, pollMs = 25 } = {}) {
  const targets = [...new Set((Array.isArray(pids) ? pids : [])
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 1 && n !== process.pid))];
  const alive = () => targets.filter(isPidAlive);
  let live = alive();
  if (live.length === 0) return { alive: false, escalated: false };
  const signal = (signalName) => {
    for (const pid of targets) {
      try { process.kill(pid, signalName); } catch (err) {
        if (err?.code !== "ESRCH") { /* best effort */ }
      }
    }
  };
  signal("SIGTERM");
  const poll = Math.max(1, Number(pollMs) || 1);
  const termDeadline = Date.now() + Math.max(0, Number(termMs) || 0);
  while ((live = alive()).length > 0 && Date.now() < termDeadline) {
    await sleep(Math.min(poll, Math.max(1, termDeadline - Date.now())));
  }
  if (live.length === 0) return { alive: false, escalated: false };
  signal("SIGKILL");
  const killDeadline = Date.now() + Math.max(1000, Number(termMs) || 0);
  while ((live = alive()).length > 0 && Date.now() < killDeadline) {
    await sleep(poll);
  }
  return { alive: live.length > 0, escalated: true };
}

export async function killProcessGroup(pgid, { termMs = 2000, pollMs = 50 } = {}) {
  const n = Number(pgid);
  if (!Number.isInteger(n) || n <= 0) return { alive: false, escalated: false };
  const signalGroup = (signal) => {
    try {
      process.kill(-n, signal);
    } catch (err) {
      if (err?.code !== "ESRCH") throw err;
    }
  };
  if (!isProcessGroupAlive(n)) return { alive: false, escalated: false };

  signalGroup("SIGTERM");
  const poll = Math.max(1, Number(pollMs) || 1);
  const termDeadline = Date.now() + Math.max(0, Number(termMs) || 0);
  while (isProcessGroupAlive(n) && Date.now() < termDeadline) {
    await sleep(Math.min(poll, Math.max(1, termDeadline - Date.now())));
  }
  if (!isProcessGroupAlive(n)) return { alive: false, escalated: false };

  signalGroup("SIGKILL");
  const killDeadline = Date.now() + Math.max(1000, Number(termMs) || 0);
  while (isProcessGroupAlive(n) && Date.now() < killDeadline) {
    await sleep(poll);
  }
  return { alive: isProcessGroupAlive(n), escalated: true };
}

export function readProcessStat(pid) {
  if (process.platform !== "linux") return null;
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return null;
  let raw;
  try {
    raw = fs.readFileSync(`/proc/${n}/stat`, "utf8");
  } catch {
    return null;
  }
  const rightParen = raw.lastIndexOf(")");
  if (rightParen < 0) return null;
  const fields = raw.slice(rightParen + 1).trimStart().split(/\s+/);
  const ppid = Number(fields[1]);
  const pgrp = Number(fields[2]);
  const session = Number(fields[3]);
  if (!Number.isInteger(ppid) || !Number.isInteger(pgrp) || !Number.isInteger(session)) {
    return { pid: n, state: fields[0] || "", ppid: null, pgrp: null, session: null };
  }
  return { pid: n, state: fields[0] || "", ppid, pgrp, session };
}

export function readProcessAncestry(pid, { maxDepth = 32 } = {}) {
  const chain = [];
  const seen = new Set();
  let current = Number(pid);
  const limit = Math.max(1, Number(maxDepth) || 32);
  while (Number.isInteger(current) && current > 1 && !seen.has(current) && chain.length < limit) {
    seen.add(current);
    const stat = readProcessStat(current);
    if (!stat) break;
    chain.push(stat);
    current = stat.ppid;
  }
  return chain;
}

export function findPidsByEnvMarker(key, value) {
  if (process.platform !== "linux") return [];
  if (typeof key !== "string" || !key || value === undefined || value === null) return [];
  const needle = `${key}=${value}`;
  let names;
  try {
    names = fs.readdirSync("/proc");
  } catch {
    return [];
  }
  const pids = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let raw;
    try {
      raw = fs.readFileSync(`/proc/${name}/environ`, "utf8");
    } catch {
      continue;
    }
    if (raw.split("\0").includes(needle)) pids.push(Number(name));
  }
  pids.sort((a, b) => a - b);
  return pids;
}

export function verifyCleanResources({ pids = [], pgids = [], sessionId = null, scratchDirs = [] } = {}) {
  const remainingPids = new Set();
  for (const pid of pids) {
    if (isPidAlive(pid)) remainingPids.add(Number(pid));
  }
  if (sessionId) {
    for (const pid of findPidsByEnvMarker("RIDEALONG_SESSION_ID", sessionId)) {
      remainingPids.add(pid);
    }
  }
  const remainingPgids = new Set();
  for (const pgid of pgids) {
    if (isProcessGroupAlive(pgid)) remainingPgids.add(Number(pgid));
  }
  const remainingDirs = [];
  for (const dir of scratchDirs) {
    if (typeof dir !== "string" || !dir) continue;
    try {
      if (fs.existsSync(dir)) remainingDirs.push(dir);
    } catch { /* ignore */ }
  }
  return {
    clean: remainingPids.size === 0 && remainingPgids.size === 0 && remainingDirs.length === 0,
    remainingPids: [...remainingPids].sort((a, b) => a - b),
    remainingPgids: [...remainingPgids].sort((a, b) => a - b),
    remainingDirs,
  };
}
