// Host takeover daemon: startup sweep, systemd containment, keeper control
// socket, loopback HTTP/SSE API with bearer/query token auth and panic path.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createDesktopClient } from "../desktop/client.mjs";
import {
  HOST_DEFAULTS,
  HOST_ERROR,
  HOST_EVENTS,
  HOST_STATE,
  hostPaths,
} from "../shared/host-protocol.mjs";
import { createLedgerStore } from "../shared/ledger.mjs";
import { ensureHostToken, loadHostConfig, normalizeHostConfig, probeHostEnvironment } from "./config.mjs";
import { createHostSessionAdapter } from "./containment.mjs";
import { createSystemdContainment } from "./systemd.mjs";
import { createHostViewerBridge } from "./viewer-bridge.mjs";
import { createHostFramePusher } from "./frame-pusher.mjs";
import { normalizePresenceMode } from "../shared/desktop-protocol.mjs";

const MAX_BODY_BYTES = 1024 * 1024;
const REQUIRED_LOOPBACK_HOST = "127.0.0.1";
const BACKENDS = new Set(["auto", "x11", "wayland"]);

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
    timer.unref?.();
  });
  return Promise.race([Promise.resolve(promise).catch(() => null), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function parsePort(value, fallback) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 65535) return fallback;
  return n;
}

function hostNameOf(value) {
  if (typeof value !== "string" || !value) return "";
  const text = value.trim().toLowerCase();
  if (text.startsWith("[")) {
    const end = text.indexOf("]");
    if (end !== -1) return text.slice(1, end);
  }
  const firstColon = text.indexOf(":");
  const lastColon = text.lastIndexOf(":");
  if (firstColon !== -1 && firstColon === lastColon) return text.slice(0, firstColon);
  return text;
}

function isLoopbackHostname(hostname) {
  return hostname === "localhost"
    || hostname === "::1"
    || hostname === "127.0.0.1"
    || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}

export function createHostDaemon(options = {}) {
  const env = options.env || process.env;
  const logger = options.logger || console;
  const paths = hostPaths(env);

  const loaded = options.config
    ? normalizeHostConfig(options.config)
    : loadHostConfig({ env, ...(options.configFile ? { configFile: options.configFile } : {}) });
  const overrides = {};
  if (options.port !== undefined) overrides.port = parsePort(options.port, loaded.port);
  if (options.host !== undefined || options.bindHost !== undefined) {
    overrides.bindHost = options.host ?? options.bindHost;
  }
  if (options.unsafeNoSystemd !== undefined) overrides.unsafeNoSystemd = Boolean(options.unsafeNoSystemd);
  if (options.backend !== undefined) {
    if (!BACKENDS.has(options.backend)) {
      const err = new Error(`Invalid backend: ${JSON.stringify(options.backend)}`);
      err.code = "invalid_args";
      throw err;
    }
    overrides.backend = options.backend;
  }
  if (Array.isArray(options.allowHosts)) overrides.allowHosts = options.allowHosts;
  if (options.strictness !== undefined) overrides.strictness = options.strictness;
  if (options.initialMode !== undefined) overrides.initialMode = options.initialMode;
  if (options.reclaim !== undefined) overrides.reclaim = options.reclaim;
  if (options.uinputEnabled !== undefined) overrides.uinputEnabled = Boolean(options.uinputEnabled);
  const config = normalizeHostConfig({ ...loaded, ...overrides });
  const presence = normalizePresenceMode(env.RIDEALONG_PRESENCE ?? config.presence, { hostMode: true });
  const startViewer = options.viewer !== false;
  const viewerScript = options.viewerScript
    || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "viewer", "server.mjs");

  const bindHost = config.bindHost || REQUIRED_LOOPBACK_HOST;
  const desiredPort = parsePort(options.port ?? config.port, HOST_DEFAULTS.port);
  const daemonSock = options.daemonSock !== undefined ? options.daemonSock : paths.daemonSock;
  const desktopSock = options.desktopSock || paths.desktopSock;
  const sessionsRoot = options.sessionsRoot || paths.sessionsDir;
  const ledgerDir = options.ledgerDir || paths.ledgerDir;
  const token = typeof options.token === "string" && options.token
    ? options.token
    : (typeof config.token === "string" && config.token
      ? config.token
      : crypto.randomBytes(24).toString("hex"));

  const ledger = options.ledger || createLedgerStore({ dir: ledgerDir });
  const systemd = options.systemd !== undefined
    ? options.systemd
    : createSystemdContainment({
      unsafeNoSystemd: config.unsafeNoSystemd,
      logger,
    });

  const driverInjected = Boolean(options.driver);
  const desktopBin = options.desktopBin || config.desktopBin || "ridealong-desktop";
  let driver = options.driver || null;
  if (!driver) {
    driver = createDesktopClient({ socketPath: desktopSock });
  }

  const sessionAdapter = options.sessionAdapter || createHostSessionAdapter({
    driver,
    ledger,
    systemd,
    sessionsRoot,
    sharedFiles: options.sharedFiles ?? process.env.RIDEALONG_FILES,
    display: options.display ?? process.env.DISPLAY ?? "",
    dbusAddress: options.dbusAddress ?? process.env.DBUS_SESSION_BUS_ADDRESS,
    keeperBin: options.keeperBin,
    watchSockPath: options.watchSockPath,
    allowlist: options.allowlist,
    unsafeNoSystemd: config.unsafeNoSystemd,
    logger,
  });

  const probe = options.probe || probeHostEnvironment({
    env,
    ...(options.release ? { release: options.release } : {}),
  });

  let started = false;
  let stopped = false;
  let httpServer = null;
  let internalServer = null;
  let internalPort = null;
  let unixServer = null;
  let viewerChild = null;
  let viewerPublicPort = null;
  let viewerSpawning = null;
  let viewerRestartTimer = null;
  let framePusher = null;
  let driverChild = null;
  let actualPort = null;
  let capabilities = null;
  let systemdAvailable = null;
  let activeLease = null;
  let leaseGeneration = 0;
  let cleanupIncidents = 0;
  let heartbeatTimer = null;
  let lastSweep = null;
  const closingSessions = new Set();
  const sseClients = new Set();

  const writeSse = (res, type, payload) => {
    try {
      res.write(`event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch {
      sseClients.delete(res);
    }
  };

  const broadcast = (type, payload) => {
    for (const res of [...sseClients]) writeSse(res, type, payload);
  };

  const handleBridgeChange = (status, event) => {
    const type = event?.type || HOST_EVENTS.STATE;
    const extra = {};
    for (const [key, value] of Object.entries(event || {})) {
      if (key !== "type") extra[key] = value;
    }
    broadcast(type, { ...status, ...extra, state: status.state });
    if (type !== HOST_EVENTS.STATE) broadcast(HOST_EVENTS.STATE, status);
    if (type === HOST_EVENTS.PANIC) {
      activeLease = null;
    }
    if (type === HOST_EVENTS.HUMAN_ACTIVE) {
      // Rotate the lease so a stale token cannot be replayed after hand-back.
      if (activeLease) {
        activeLease = crypto.randomBytes(16).toString("hex");
        leaseGeneration += 1;
      }
      try {
        const res = driver?.leaseRevoke?.({ reason: event?.reason || "human_active" });
        if (res && typeof res.catch === "function") res.catch(() => {});
      } catch { /* best effort */ }
    }
  };

  const bridge = options.bridge || createHostViewerBridge({
    driver,
    logger,
    reclaim: config.reclaim,
    initialState: config.initialMode === HOST_STATE.AGENT_CONTROL
      ? HOST_STATE.AGENT_CONTROL
      : HOST_STATE.WATCH,
    backend: config.backend,
    strictness: config.strictness,
    frameFps: options.frameFps ?? HOST_DEFAULTS.frameFps,
    pollIntervalMs: options.pollIntervalMs,
    onStateChange: handleBridgeChange,
  });

  const getInfo = () => {
    const address = httpServer && typeof httpServer.address === "function" ? httpServer.address() : null;
    const port = startViewer
      ? (viewerPublicPort ?? desiredPort)
      : (address && typeof address === "object" ? address.port : actualPort);
    const urlHost = bindHost === "0.0.0.0" || bindHost === "::" ? "127.0.0.1" : bindHost;
    return {
      ok: true,
      mode: "host",
      host: bindHost,
      port,
      url: `http://${urlHost}:${port}`,
      daemonSock,
      ...(internalPort !== null ? { internalPort } : {}),
      state: bridge.getStatus().state,
      token,
    };
  };

  const refreshCapabilities = async () => {
    let systemdOk = false;
    if (systemd && typeof systemd.isAvailable === "function") {
      try {
        systemdOk = Boolean(await systemd.isAvailable());
      } catch {
        systemdOk = false;
      }
    }
    let driverCaps = null;
    try {
      if (driver && typeof driver.capabilities === "function") {
        driverCaps = await withTimeout(driver.capabilities(), 750);
      } else if (driver && typeof driver.request === "function") {
        driverCaps = await withTimeout(driver.request("capabilities", {}), 750);
      }
    } catch {
      driverCaps = null;
    }
    systemdAvailable = systemdOk;
    capabilities = {
      mode: "host",
      backend: config.backend,
      detectedBackend: probe.backend,
      sessionType: probe.sessionType,
      waylandDisplay: probe.waylandDisplay,
      display: probe.display,
      kernel: probe.kernel,
      inputPermission: probe.input,
      systemd: {
        binaries: probe.systemd,
        available: systemdOk,
        unsafeNoSystemd: config.unsafeNoSystemd,
      },
      uinput: config.uinputEnabled,
      driver: driverCaps,
      remediation: probe.remediation,
    };
    return capabilities;
  };

  const spawnDriverChild = () => {
    if (driverInjected || options.spawnDriver === false || driverChild) return;
    try {
      const driverArgs = [
        "serve",
        "--host-mode",
        "--socket",
        desktopSock,
        ...(config.backend && config.backend !== "auto" ? ["--backend", config.backend] : []),
      ];
      const child = spawn(desktopBin, driverArgs, {
        env: {
          ...process.env,
          ...(options.driverEnv || {}),
          RIDEALONG_DESKTOP_SOCK: desktopSock,
          RIDEALONG_PRESENCE: presence,
        },
        shell: false,
        stdio: ["ignore", "ignore", "pipe"],
      });
      driverChild = child;
      let stderr = "";
      child.stderr?.on("data", (chunk) => {
        if (stderr.length < 4096) stderr += chunk.toString("utf8").slice(0, 4096 - stderr.length);
      });
      child.once("error", (err) => {
        logger?.warn?.(`ridealong host: failed to start desktop driver (${desktopBin}): ${err?.message || err}`);
        if (driverChild === child) driverChild = null;
      });
      child.once("exit", (code, signal) => {
        if (!stopped) {
          logger?.warn?.(
            `ridealong host: desktop driver exited (${signal ? `signal ${signal}` : `code ${code}`})`
            + (stderr.trim() ? `: ${stderr.trim()}` : ""),
          );
        }
        if (driverChild === child) driverChild = null;
      });
    } catch (err) {
      logger?.warn?.(`ridealong host: failed to start desktop driver (${desktopBin}): ${err?.message || err}`);
    }
  };

  const stopDriverChild = async () => {
    const child = driverChild;
    driverChild = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
        finish();
      }, 1500);
      timer.unref?.();
      child.once("exit", finish);
      try {
        child.kill("SIGTERM");
      } catch {
        finish();
      }
    });
  };

  const closeServer = async (server) => {
    if (!server) return;
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, 800);
      timer.unref?.();
      try {
        server.close(done);
      } catch {
        done();
      }
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    });
  };

  const scheduleViewerRestart = () => {
    if (stopped || !startViewer || viewerRestartTimer) return;
    viewerRestartTimer = setTimeout(() => {
      viewerRestartTimer = null;
      if (stopped) return;
      spawnViewerChild().catch((err) => {
        logger?.warn?.(`ridealong host: viewer restart failed: ${err?.message || err}`);
        scheduleViewerRestart();
      });
    }, 1000);
    viewerRestartTimer.unref?.();
  };

  const spawnViewerChild = () => {
    if (viewerSpawning) return viewerSpawning;
    if (viewerChild && viewerChild.exitCode === null && viewerChild.signalCode === null) {
      return Promise.resolve(viewerPublicPort ?? desiredPort);
    }
    if (!startViewer) {
      viewerSpawning = Promise.resolve(null);
      viewerSpawning.finally(() => { viewerSpawning = null; });
      return viewerSpawning;
    }
    const urlHost = bindHost === "0.0.0.0" || bindHost === "::" ? "127.0.0.1" : bindHost;
    const publicUrl = `http://${urlHost}:${desiredPort}`;
    viewerSpawning = new Promise((resolve, reject) => {
      let settled = false;
      let stderr = "";
      let child;
      try {
        child = spawn(process.execPath, [viewerScript], {
          env: {
            ...process.env,
            ...(options.viewerEnv || {}),
            HOST_MODE: "1",
            RIDEALONG_MODE: "host",
            VIEWER_HOST: bindHost,
            VIEWER_PORT: String(desiredPort),
            VIEWER_TOKEN: token,
            ALLOWED_HOSTS: (config.allowHosts || []).join(","),
            VIEWER_URL: `${publicUrl}/?token=${encodeURIComponent(token)}`,
            RIDEALONG_DESKTOP_SOCK: desktopSock,
            RIDEALONG_PRESENCE: presence,
            RIDEALONG_STRICTNESS: config.strictness,
            RIDEALONG_LEDGER_DIR: ledgerDir,
            RIDEALONG_SESSIONS_DIR: sessionsRoot,
            RIDEALONG_FILES: options.sharedFiles ?? env.RIDEALONG_FILES ?? "",
            RIDEALONG_HOST_INTERNAL_URL: `http://127.0.0.1:${internalPort}`,
            RIDEALONG_HOST_INTERNAL_TOKEN: token,
            RIDEALONG_HOST_TOKEN: token,
            RIDEALONG_HOST_URL: publicUrl,
          },
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        reject(err);
        return;
      }
      viewerChild = child;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
        if (viewerChild === child) viewerChild = null;
        reject(new Error(`viewer did not start within 8000ms${stderr.trim() ? `: ${stderr.trim()}` : ""}`));
      }, 8000);
      timer.unref?.();
      const finishReady = (port) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        viewerPublicPort = Number.isInteger(port) && port > 0 ? port : desiredPort;
        resolve(viewerPublicPort);
      };
      let stdoutBuffer = "";
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk) => {
        stdoutBuffer += chunk;
        let index;
        while ((index = stdoutBuffer.indexOf("\n")) !== -1) {
          const line = stdoutBuffer.slice(0, index).trim();
          stdoutBuffer = stdoutBuffer.slice(index + 1);
          if (!line) continue;
          const match = /viewer on http:\/\/[^:\s]+:(\d+)/.exec(line);
          if (match) finishReady(Number(match[1]));
        }
      });
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk) => {
        if (stderr.length < 4096) stderr += chunk.slice(0, 4096 - stderr.length);
      });
      child.once("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (viewerChild === child) viewerChild = null;
          reject(new Error(`failed to start viewer: ${err?.message || err}`));
          return;
        }
        logger?.warn?.(`ridealong host: viewer process error: ${err?.message || err}`);
      });
      child.once("exit", (code, signal) => {
        if (viewerChild === child) viewerChild = null;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(
            `viewer exited before listening (${signal ? `signal ${signal}` : `code ${code}`})`
            + (stderr.trim() ? `: ${stderr.trim()}` : ""),
          ));
          return;
        }
        if (!stopped) {
          logger?.warn?.(
            `ridealong host: viewer exited (${signal ? `signal ${signal}` : `code ${code}`})`
            + (stderr.trim() ? `: ${stderr.trim()}` : ""),
          );
          viewerPublicPort = null;
          scheduleViewerRestart();
        }
      });
    });
    viewerSpawning.finally(() => {
      viewerSpawning = null;
    }).catch(() => {});
    return viewerSpawning;
  };

  const stopViewerChild = async () => {
    if (viewerRestartTimer) clearTimeout(viewerRestartTimer);
    viewerRestartTimer = null;
    const child = viewerChild;
    viewerChild = null;
    viewerPublicPort = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
        finish();
      }, 1800);
      timer.unref?.();
      child.once("exit", finish);
      try {
        child.kill("SIGTERM");
      } catch {
        finish();
      }
    });
  };

  const writeSocketLine = (sock, obj) => {
    try { sock.write(`${JSON.stringify(obj)}\n`); } catch { /* ignore */ }
  };

  const handleKeeperLine = async (sock, line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      writeSocketLine(sock, { ok: false, error: "invalid_json" });
      return;
    }
    const op = message?.op;
    if (op === "ping") {
      writeSocketLine(sock, { ok: true, mode: "host", pid: process.pid, state: bridge.getStatus().state });
      return;
    }
    if (op === "status") {
      writeSocketLine(sock, { ok: true, mode: "host", status: bridge.getStatus() });
      return;
    }
    if (op === "disarm") {
      try {
        const disarmed = sessionAdapter.disarmKeeper?.(message.sessionId);
        writeSocketLine(sock, { ok: true, disarmed: Boolean(disarmed) });
      } catch (err) {
        writeSocketLine(sock, { ok: false, error: err?.code || "error", message: err?.message || String(err) });
      }
      return;
    }
    writeSocketLine(sock, { ok: false, error: "unknown_op" });
  };

  const startUnixServer = () => new Promise((resolve) => {
    if (!daemonSock || options.disableSock) {
      resolve(false);
      return;
    }
    try {
      fs.mkdirSync(path.dirname(daemonSock), { recursive: true, mode: 0o700 });
      try {
        if (fs.existsSync(daemonSock)) fs.unlinkSync(daemonSock);
      } catch { /* ignore stale socket removal errors */ }
    } catch (err) {
      logger?.warn?.(`ridealong host: cannot prepare keeper socket ${daemonSock}: ${err?.message || err}`);
      resolve(false);
      return;
    }
    const server = net.createServer((sock) => {
      sock.setEncoding("utf8");
      sock.on("error", () => {});
      let buffer = "";
      sock.on("data", (chunk) => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (line) void handleKeeperLine(sock, line);
        }
      });
    });
    unixServer = server;
    server.once("error", (err) => {
      logger?.warn?.(`ridealong host: keeper socket error (${daemonSock}): ${err?.message || err}`);
      if (unixServer === server) unixServer = null;
      resolve(false);
    });
    server.listen(daemonSock, () => {
      try { fs.chmodSync(daemonSock, 0o600); } catch { /* best effort */ }
      resolve(true);
    });
  });

  const isValidToken = (candidate) => {
    if (typeof candidate !== "string" || !candidate) return false;
    const a = Buffer.from(candidate);
    const b = Buffer.from(token);
    if (a.length !== b.length) return false;
    try {
      return crypto.timingSafeEqual(a, b);
    } catch {
      return false;
    }
  };

  const extractProvidedToken = (req, url) => {
    const header = req.headers.authorization;
    if (typeof header === "string") {
      const match = /^Bearer\s+(.+)$/i.exec(header.trim());
      if (match) return match[1].trim();
    }
    const queryToken = url.searchParams.get("token");
    return queryToken || "";
  };

  const hostAllowed = (req, url) => {
    const hostHeader = typeof req.headers.host === "string" ? req.headers.host.trim().toLowerCase() : "";
    const hostname = hostNameOf(hostHeader);
    if (hostname && isLoopbackHostname(hostname)) return true;
    const allowHosts = Array.isArray(config.allowHosts) ? config.allowHosts : [];
    for (const entry of allowHosts) {
      const allowed = String(entry).trim().toLowerCase();
      if (!allowed) continue;
      if (allowed === hostHeader || allowed === hostname || hostNameOf(allowed) === hostname) return true;
    }
    return isValidToken(extractProvidedToken(req, url));
  };

  const sendJson = (res, statusCode, payload) => {
    if (res.writableEnded) return;
    const body = JSON.stringify(payload);
    try {
      res.writeHead(statusCode, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(body),
        "Cache-Control": "no-store",
      });
      res.end(body);
    } catch { /* client went away */ }
  };

  const readJsonBody = (req) => new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on("data", (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        failed = true;
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (failed) return;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(Object.assign(new Error("JSON body must be an object"), { statusCode: 400 }));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 }));
      }
    });
    req.on("error", (err) => {
      if (failed) return;
      failed = true;
      reject(err);
    });
  });

  const handleSse = (req, res) => {
    try {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write("retry: 2000\n\n");
      const status = bridge.getStatus();
      res.write(`event: ${HOST_EVENTS.STATE}\ndata: ${JSON.stringify(status)}\n\n`);
    } catch {
      return;
    }
    sseClients.add(res);
    const cleanup = () => { sseClients.delete(res); };
    req.on("close", cleanup);
    req.on("error", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
  };

  const getHealth = () => {
    const status = bridge.getStatus();
    let records = [];
    try {
      records = typeof ledger.list === "function" ? ledger.list() : [];
    } catch {
      records = [];
    }
    const verifiedIds = new Set(records.filter((r) => r && r.status === "verified").map((r) => r.id));
    const activeRecords = records.filter((r) => r && typeof r.id === "string" && !verifiedIds.has(r.id));
    const activeSessions = activeRecords.filter((r) => r.status !== "closing" && !closingSessions.has(r.id));
    const closingIds = new Set([
      ...closingSessions,
      ...activeRecords.filter((r) => r.status === "closing").map((r) => r.id),
    ]);
    return {
      ok: true,
      mode: "host",
      state: status.state,
      humanActive: status.humanActive,
      humanReason: status.humanReason,
      humanSince: status.humanSince,
      panicActive: status.panicActive,
      panicReason: status.panicReason,
      panicAt: status.panicAt,
      strictness: status.strictness,
      sessions: activeSessions.length,
      closingSessions: closingIds.size,
      cleanupIncidents,
      capabilities,
      status,
      leaseToken: activeLease,
    };
  };

  const resumeHost = async (reason) => {
    const hadLease = Boolean(activeLease);
    if (hadLease) {
      activeLease = crypto.randomBytes(16).toString("hex");
      leaseGeneration += 1;
    }
    let status;
    if (hadLease) {
      status = bridge.acquireControl({ resume: true });
    } else {
      status = bridge.resume({ reason });
    }
    // The driver keeps its own human/panic lock; clear it explicitly before
    // unlocking its lease, then set the current lease token.
    try {
      if (driver && typeof driver.clearHumanActive === "function") {
        await driver.clearHumanActive({ ...(activeLease ? { leaseToken: activeLease } : {}), clearPanic: true });
      } else if (driver && typeof driver.request === "function") {
        await driver.request("clear_human_active", { ...(activeLease ? { leaseToken: activeLease } : {}), clearPanic: true });
      }
    } catch (err) {
      logger?.warn?.(`ridealong host: clear_human_active on resume failed: ${err?.message || err}`);
    }
    if (activeLease) {
      try {
        if (driver && typeof driver.leaseSet === "function") {
          await driver.leaseSet({ leaseToken: activeLease, generation: leaseGeneration });
        } else if (driver && typeof driver.request === "function") {
          await driver.request("lease_set", { leaseToken: activeLease, generation: leaseGeneration });
        }
      } catch (err) {
        logger?.warn?.(`ridealong host: lease_set on resume failed: ${err?.message || err}`);
      }
    }
    return status;
  };

  const handleHttpRequest = async (req, res) => {
    let url;
    try {
      url = new URL(req.url || "/", "http://localhost");
    } catch {
      sendJson(res, 400, { ok: false, error: "bad_request" });
      return;
    }
    if (!hostAllowed(req, url)) {
      sendJson(res, 403, { ok: false, error: "forbidden_host" });
      return;
    }
    const provided = extractProvidedToken(req, url);
    if (!isValidToken(provided)) {
      sendJson(res, 401, { ok: false, error: "unauthorized" });
      return;
    }
    const method = req.method || "GET";
    const pathname = url.pathname;
    try {
      if (pathname === "/api/health" && method === "GET") {
        sendJson(res, 200, getHealth());
        return;
      }
      if (pathname === "/api/human-active" && method === "POST") {
        const body = await readJsonBody(req);
        const active = body.active === true || body.active === "true" || body.active === 1;
        const reason = typeof body.reason === "string" && body.reason ? body.reason : "human_input";
        try {
          if (active) {
            bridge.handleEvent({ type: HOST_EVENTS.HUMAN_ACTIVE, reason, timestampMs: Date.now() });
          } else {
            await resumeHost(reason);
          }
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err?.code || "error", message: err?.message || String(err) });
          return;
        }
        const current = bridge.getStatus();
        sendJson(res, 200, { ok: true, mode: "host", ...current, status: current, leaseToken: activeLease });
        return;
      }
      if (pathname === "/api/capabilities" && method === "GET") {
        sendJson(res, 200, { ok: true, mode: "host", capabilities });
        return;
      }
      if (pathname === "/api/host/status" && method === "GET") {
        const status = bridge.getStatus();
        sendJson(res, 200, { ok: true, mode: "host", status, leaseToken: activeLease });
        return;
      }
      if (pathname === "/api/events" && method === "GET") {
        handleSse(req, res);
        return;
      }
      if (pathname === "/api/control/lease" && method === "POST") {
        const body = await readJsonBody(req);
        const resume = body.resume === true;
        let status;
        try {
          status = bridge.acquireControl({ resume });
        } catch (err) {
          const code = err?.code || "control_blocked";
          const httpStatus = code === HOST_ERROR.HUMAN_ACTIVE || code === HOST_ERROR.PANIC_ACTIVE ? 409 : 400;
          const current = bridge.getStatus();
          sendJson(res, httpStatus, {
            ok: false,
            error: code,
            message: err?.message || String(err),
            state: current.state,
            status: current,
          });
          return;
        }
        activeLease = crypto.randomBytes(16).toString("hex");
        leaseGeneration += 1;
        try {
          if (driver && typeof driver.leaseSet === "function") {
            await driver.leaseSet({ leaseToken: activeLease, generation: leaseGeneration });
          } else if (driver && typeof driver.request === "function") {
            await driver.request("lease_set", { leaseToken: activeLease, generation: leaseGeneration });
          }
        } catch (err) {
          logger?.warn?.(`ridealong host: lease_set failed: ${err?.message || err}`);
        }
        const current = bridge.getStatus();
        sendJson(res, 200, {
          ok: true,
          leaseToken: activeLease,
          generation: leaseGeneration,
          state: current.state,
          status: current,
        });
        return;
      }
      if (pathname === "/api/control/revoke" && method === "POST") {
        const body = await readJsonBody(req);
        const reason = typeof body.reason === "string" && body.reason ? body.reason : "revoked";
        const oldLease = activeLease;
        activeLease = null;
        try {
          if (driver && typeof driver.leaseRevoke === "function") {
            await driver.leaseRevoke({ leaseToken: oldLease || undefined, reason });
          } else if (driver && typeof driver.request === "function") {
            await driver.request("lease_revoke", { leaseToken: oldLease || undefined, reason });
          }
        } catch (err) {
          logger?.warn?.(`ridealong host: lease_revoke failed: ${err?.message || err}`);
        }
        let releaseResult = null;
        try {
          if (driver && typeof driver.releaseInput === "function") {
            releaseResult = await driver.releaseInput({ sessionId: null, reason });
          }
        } catch {
          releaseResult = null;
        }
        const status = bridge.revokeControl({ reason });
        sendJson(res, 200, {
          ok: true,
          state: status.state,
          status,
          leaseToken: activeLease,
          releasedKeys: Array.isArray(releaseResult?.releasedKeys) ? releaseResult.releasedKeys : [],
          releasedButtons: Array.isArray(releaseResult?.releasedButtons) ? releaseResult.releasedButtons : [],
        });
        return;
      }
      if (pathname === "/api/control/resume" && method === "POST") {
        const body = await readJsonBody(req);
        const reason = typeof body.reason === "string" && body.reason ? body.reason : "human_resume";
        const status = await resumeHost(reason);
        sendJson(res, 200, { ok: true, state: status.state, status, leaseToken: activeLease });
        return;
      }
      if (pathname === "/api/panic" && method === "POST") {
        const body = await readJsonBody(req);
        const reason = typeof body.reason === "string" && body.reason ? body.reason : "user_requested";
        activeLease = null;
        const result = await bridge.triggerPanic(reason);
        try {
          if (driver && typeof driver.leaseRevoke === "function") {
            await driver.leaseRevoke({ reason });
          }
        } catch { /* best effort */ }
        sendJson(res, 200, {
          ok: true,
          status: result.status || bridge.getStatus(),
          leaseToken: activeLease,
          releasedKeys: Array.isArray(result.releasedKeys) ? result.releasedKeys : [],
          releasedButtons: Array.isArray(result.releasedButtons) ? result.releasedButtons : [],
        });
        return;
      }
      if (pathname === "/api/session/cleanup" && method === "POST") {
        const body = await readJsonBody(req);
        const sessionId = body.sessionId;
        if (typeof sessionId !== "string" || !sessionId) {
          sendJson(res, 400, { ok: false, error: "invalid_args", message: "sessionId is required" });
          return;
        }
        closingSessions.add(sessionId);
        try {
          const cleanup = await sessionAdapter.cleanupDesktopSession(sessionId, {
            ...(body.termMs !== undefined ? { termMs: body.termMs } : {}),
          });
          if (!cleanup || cleanup.verified !== true) cleanupIncidents += 1;
          sendJson(res, 200, { ok: true, sessionId, ...cleanup });
        } catch (err) {
          cleanupIncidents += 1;
          sendJson(res, 500, { ok: false, error: err?.code || "cleanup_failed", message: err?.message || String(err) });
        } finally {
          closingSessions.delete(sessionId);
        }
        return;
      }
      sendJson(res, 404, { ok: false, error: "not_found" });
    } catch (err) {
      if (err?.statusCode) {
        sendJson(res, err.statusCode, { ok: false, error: "bad_request", message: err.message });
        return;
      }
      logger?.warn?.(`ridealong host: request error: ${err?.message || err}`);
      sendJson(res, 500, { ok: false, error: "internal_error", message: err?.message || String(err) });
    }
  };

  const startHeartbeat = () => {
    if (heartbeatTimer) return;
    heartbeatTimer = setInterval(() => {
      for (const res of [...sseClients]) {
        try { res.write(": keepalive\n\n"); } catch { sseClients.delete(res); }
      }
    }, 15000);
    heartbeatTimer.unref?.();
  };

  const stopHeartbeat = () => {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  };

  const listenOn = (server, port, host) => new Promise((resolve, reject) => {
    let listening = false;
    const onError = (err) => {
      if (!listening) {
        server.off("listening", onListening);
        reject(err);
      } else {
        logger?.warn?.(`ridealong host: server error: ${err?.message || err}`);
      }
    };
    const onListening = () => {
      listening = true;
      server.off("error", onError);
      server.on("error", (err) => logger?.warn?.(`ridealong host: server error: ${err?.message || err}`));
      const address = server.address();
      resolve(address && typeof address === "object" ? address.port : port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

  const start = async () => {
    if (started) return getInfo();
    if (stopped) throw new Error("host daemon has already stopped");

    // Claim the public port first: a second daemon must fail here, before it
    // sweeps sessions, replaces sockets or starts a driver of its own.
    if (startViewer) {
      internalServer = http.createServer((req, res) => {
        void handleHttpRequest(req, res);
      });
      try {
        internalPort = await listenOn(internalServer, parsePort(options.internalPort ?? 0, 0), REQUIRED_LOOPBACK_HOST);
      } catch (err) {
        internalServer = null;
        throw err;
      }
      try {
        await spawnViewerChild();
      } catch (err) {
        await closeServer(internalServer).catch(() => {});
        internalServer = null;
        internalPort = null;
        await stopViewerChild().catch(() => {});
        throw err;
      }
    } else {
      httpServer = http.createServer((req, res) => {
        void handleHttpRequest(req, res);
      });
      try {
        actualPort = await listenOn(httpServer, desiredPort, bindHost);
      } catch (err) {
        httpServer = null;
        throw err;
      }
    }

    try {
      try {
        if (sessionAdapter && typeof sessionAdapter.sweepStaleSessions === "function") {
          lastSweep = await sessionAdapter.sweepStaleSessions({ activeSessionIds: [] });
        }
      } catch (err) {
        logger?.warn?.(`ridealong host: startup sweep failed: ${err?.message || err}`);
      }

      spawnDriverChild();
      if (driverChild) {
        for (let attempt = 0; attempt < 25; attempt += 1) {
          await refreshCapabilities();
          if (capabilities?.driver) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      } else {
        await refreshCapabilities();
      }
      await startUnixServer();
    } catch (err) {
      // Leave nothing behind when start fails: no driver, no viewer, no port.
      await stopDriverChild().catch(() => {});
      await stopViewerChild().catch(() => {});
      if (unixServer) {
        const server = unixServer;
        unixServer = null;
        await closeServer(server).catch(() => {});
        try { fs.unlinkSync(daemonSock); } catch { /* ignore */ }
      }
      if (httpServer) {
        const server = httpServer;
        httpServer = null;
        await closeServer(server).catch(() => {});
      }
      if (internalServer) {
        const server = internalServer;
        internalServer = null;
        internalPort = null;
        await closeServer(server).catch(() => {});
      }
      throw err;
    }

    started = true;
    if (options.startBridge !== false) {
      bridge.startPolling?.();
    }
    if (startViewer && options.startStreaming !== false) {
      const publicPort = viewerPublicPort ?? desiredPort;
      framePusher = createHostFramePusher({
        url: `ws://127.0.0.1:${publicPort}/host-stream?token=${encodeURIComponent(token)}`,
        logger,
      });
      framePusher.start();
      bridge.startStreaming?.({
        fps: options.frameFps ?? HOST_DEFAULTS.frameFps,
        onFrame: (envelope) => {
          try { framePusher?.send(envelope); } catch { /* frame push never stops the daemon */ }
        },
      });
    }
    startHeartbeat();
    return getInfo();
  };

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    if (viewerRestartTimer) clearTimeout(viewerRestartTimer);
    viewerRestartTimer = null;
    try {
      bridge.stopPolling?.();
      bridge.stopStreaming?.();
    } catch { /* ignore */ }
    try {
      framePusher?.stop();
    } catch { /* ignore */ }
    framePusher = null;
    stopHeartbeat();
    for (const res of [...sseClients]) {
      try { res.end(); } catch { /* ignore */ }
    }
    sseClients.clear();
    await stopViewerChild().catch(() => {});

    let records = [];
    try {
      records = typeof ledger.list === "function" ? ledger.list() : [];
    } catch {
      records = [];
    }
    for (const rec of records) {
      if (!rec || typeof rec.id !== "string") continue;
      if (rec.status === "verified") continue;
      try {
        if (sessionAdapter && typeof sessionAdapter.cleanupDesktopSession === "function") {
          const cleanup = await sessionAdapter.cleanupDesktopSession(rec.id, { termMs: 1500 });
          if (cleanup && cleanup.verified === false) cleanupIncidents += 1;
        }
      } catch (err) {
        cleanupIncidents += 1;
        logger?.warn?.(`ridealong host: teardown of ${rec.id} failed: ${err?.message || err}`);
      }
      try {
        await sessionAdapter.disarmKeeper?.(rec.id);
      } catch { /* best effort */ }
    }

    if (httpServer) {
      const server = httpServer;
      httpServer = null;
      await closeServer(server).catch(() => {});
    }
    if (internalServer) {
      const server = internalServer;
      internalServer = null;
      internalPort = null;
      await closeServer(server).catch(() => {});
    }
    if (unixServer) {
      const server = unixServer;
      unixServer = null;
      await closeServer(server).catch(() => {});
    }
    try { fs.unlinkSync(daemonSock); } catch { /* ignore */ }
    await stopDriverChild();
    try { fs.unlinkSync(desktopSock); } catch { /* ignore */ }
    try { fs.unlinkSync(daemonSock); } catch { /* ignore */ }
    try { bridge.destroy?.(); } catch { /* ignore */ }
    try { driver?.close?.(); } catch { /* ignore */ }
  };

  return {
    config,
    token,
    ledger,
    systemd,
    sessionAdapter,
    bridge,
    driver,
    probe,
    start,
    stop,
    getInfo,
    getHealth,
    getCapabilities: () => capabilities,
    getLastSweep: () => lastSweep,
    getActiveLease: () => activeLease,
  };
}

function parseCliArgs(argv) {
  const result = {
    port: undefined,
    host: undefined,
    unsafeNoSystemd: false,
    backend: undefined,
    allowHosts: [],
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--unsafe-no-systemd") {
      result.unsafeNoSystemd = true;
    } else if (arg === "--help" || arg === "-h") {
      result.help = true;
    } else if (arg === "--port" || arg.startsWith("--port=")) {
      const value = arg.includes("=") ? arg.slice("--port=".length) : argv[++i];
      const n = Number(value);
      if (!Number.isInteger(n) || n < 0 || n > 65535) {
        throw new Error(`Invalid --port value: ${JSON.stringify(value)}`);
      }
      result.port = n;
    } else if (arg === "--host" || arg.startsWith("--host=")) {
      const value = arg.includes("=") ? arg.slice("--host=".length) : argv[++i];
      if (typeof value !== "string" || !value.trim()) throw new Error("--host requires a value");
      result.host = value.trim();
    } else if (arg === "--backend" || arg.startsWith("--backend=")) {
      const value = arg.includes("=") ? arg.slice("--backend=".length) : argv[++i];
      if (!BACKENDS.has(value)) {
        throw new Error(`Invalid --backend value: ${JSON.stringify(value)} (use auto, x11 or wayland)`);
      }
      result.backend = value;
    } else if (arg === "--allow-host" || arg.startsWith("--allow-host=")) {
      const value = arg.includes("=") ? arg.slice("--allow-host=".length) : argv[++i];
      if (typeof value !== "string" || !value.trim()) throw new Error("--allow-host requires a value");
      result.allowHosts.push(value.trim());
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return result;
}

const USAGE = `Usage: node host/daemon.mjs [options]

Options:
  --port N                 Listen port (default 6086)
  --host ADDR              Bind address (default 127.0.0.1; loopback only by default)
  --unsafe-no-systemd      Allow degraded PGID-only containment without systemd
  --backend auto|x11|wayland
  --allow-host HOST        Allow a non-loopback Host header (repeatable)
  --help                   Show this help
`;

async function runCli() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help) {
    process.stdout.write(USAGE);
    return;
  }
  const env = process.env;
  const config = loadHostConfig({ env });
  const token = ensureHostToken(config, { env });
  const overrides = { token };
  if (parsed.port !== undefined) overrides.port = parsed.port;
  if (parsed.host !== undefined) overrides.bindHost = parsed.host;
  if (parsed.unsafeNoSystemd) overrides.unsafeNoSystemd = true;
  if (parsed.backend !== undefined) overrides.backend = parsed.backend;
  if (parsed.allowHosts.length > 0) {
    overrides.allowHosts = [...new Set([...(config.allowHosts || []), ...parsed.allowHosts])];
  }
  const daemon = createHostDaemon({
    config: normalizeHostConfig({ ...config, ...overrides }),
    env,
    token,
  });
  const info = await daemon.start();
  process.stdout.write(
    `ridealong host daemon listening on ${info.url} (state=${info.state}, config=${hostPaths(env).configFile})\n`,
  );
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await daemon.stop();
      process.exit(0);
    } catch (err) {
      process.stderr.write(`ridealong host daemon stop failed: ${err?.message || err}\n`);
      process.exit(1);
    }
  };
  process.on("SIGTERM", () => { void shutdown("SIGTERM"); });
  process.on("SIGINT", () => { void shutdown("SIGINT"); });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  runCli().catch((err) => {
    process.stderr.write(`ridealong host daemon failed: ${err?.message || err}\n`);
    process.exit(1);
  });
}
