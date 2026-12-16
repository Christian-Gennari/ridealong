// Server-side RFB 3.x framing and input filter for the /websockify proxy.
// Zero dependencies, Node 24 ESM.
//
// Usage:
//   const filter = createRfbFilter({ isInputAllowed, onBlocked, onProtocolError, maxViolations });
//   onServerData(chunk) -> { error: Error | null }   (observe server handshake bytes; forward chunks as usual)
//   onClientData(chunk) -> { forward: Buffer[], blocked: string[], error: Error | null }
//   getStats() -> { state, protocolVersion, forwardedMessages, blockedMessages, blockedByType }
//
// Security model:
// - Input messages (KeyEvent, PointerEvent, ClientCutText, QEMUExtendedKeyEvent) are forwarded
//   only while isInputAllowed() returns true. Otherwise they are dropped, counted and reported.
// - Unknown message types, malformed handshakes and absurd lengths fail closed: the filter enters
//   state "error", calls onProtocolError(error) once, and returns no bytes to forward from then on.
// - forward contains every handshake unit (client version, security choice, VNC auth response,
//   ClientInit) and every allowed Client-to-Server RFB message, byte-for-byte intact.
//   forwardedMessages counts forwarded normal-mode messages (not handshake units).
// - blocked lists blocked message names for the current chunk. Max-violation errors also return
//   empty forward and blocked arrays so the proxy closes the socket without forwarding anything.
//
// States: server-version, client-version, server-security, client-security, server-challenge,
// client-vnc-response, server-security-result, client-init, normal, error.

const EMPTY = Buffer.alloc(0);
const MAX_CUT_TEXT_BYTES = 16 * 1024 * 1024;
const VERSION_BYTES = 12;
const SUPPORTED_VERSIONS = new Set(["3.3", "3.7", "3.8"]);
const VERSION_RE = /^RFB (\d{3})\.(\d{3})\n$/;

const SECURITY_NONE = 1;
const SECURITY_VNC_AUTH = 2;

const SERVER_CONSUMING = new Set([
  "server-version",
  "server-security",
  "server-challenge",
  "server-security-result",
]);

const parseVersion = (buf) => {
  const match = VERSION_RE.exec(buf.toString("latin1"));
  if (!match) return null;
  return `${Number(match[1])}.${Number(match[2])}`;
};

const versionGreater = (a, b) => {
  const [aMajor, aMinor] = a.split(".").map(Number);
  const [bMajor, bMinor] = b.split(".").map(Number);
  return aMajor > bMajor || (aMajor === bMajor && aMinor > bMinor);
};

const asBuffer = (chunk) => {
  if (chunk == null) return EMPTY;
  return Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
};

const appendBuffer = (current, chunk) => {
  const data = asBuffer(chunk);
  if (data.length === 0) return current;
  if (current.length === 0) return Buffer.from(data);
  return Buffer.concat([current, data]);
};

export function createRfbFilter({
  isInputAllowed = () => false,
  onBlocked = () => {},
  onProtocolError = () => {},
  maxViolations = 0,
} = {}) {
  let state = "server-version";
  let protocolVersion = null;
  let serverVersion = null;
  let fatalError = null;

  let serverBuf = EMPTY;
  let clientBuf = EMPTY;

  let forwardedMessages = 0;
  let blockedMessages = 0;
  const blockedByType = {};

  const fail = (err) => {
    if (state === "error") return fatalError;
    fatalError = err instanceof Error ? err : new Error(String(err));
    state = "error";
    serverBuf = EMPTY;
    clientBuf = EMPTY;
    onProtocolError(fatalError);
    return fatalError;
  };

  const consumeServer = (n) => {
    serverBuf = n >= serverBuf.length ? EMPTY : serverBuf.subarray(n);
  };

  const consumeClient = (n) => {
    clientBuf = n >= clientBuf.length ? EMPTY : clientBuf.subarray(n);
  };

  // Consume as many server-handshake units as are complete in serverBuf.
  const advanceServer = () => {
    let progressed = false;
    while (state !== "error") {
      if (state === "server-version") {
        if (serverBuf.length < VERSION_BYTES) break;
        const raw = serverBuf.subarray(0, VERSION_BYTES);
        const version = parseVersion(raw);
        if (!version) {
          fail(new Error("invalid RFB server version greeting"));
          return true;
        }
        if (!SUPPORTED_VERSIONS.has(version)) {
          fail(new Error(`unsupported RFB server version ${version}`));
          return true;
        }
        consumeServer(VERSION_BYTES);
        serverVersion = version;
        protocolVersion = version;
        state = "client-version";
        return true;
      }

      if (state === "server-security") {
        if (serverVersion === "3.3") {
          if (serverBuf.length < 4) break;
          const type = serverBuf.readUInt32BE(0);
          consumeServer(4);
          progressed = true;
          if (type === 0) {
            fail(new Error("RFB server refused connection"));
            return true;
          }
          if (type === SECURITY_NONE) {
            state = "client-init";
            serverBuf = EMPTY;
            return true;
          }
          if (type === SECURITY_VNC_AUTH) {
            state = "server-challenge";
            continue;
          }
          fail(new Error(`unsupported RFB 3.3 security type ${type}`));
          return true;
        }

        if (serverBuf.length < 1) break;
        const count = serverBuf[0];
        if (count === 0) {
          consumeServer(1);
          fail(new Error("RFB server offered no security types"));
          return true;
        }
        if (serverBuf.length < 1 + count) break;
        consumeServer(1 + count);
        state = "client-security";
        return true;
      }

      if (state === "server-challenge") {
        if (serverBuf.length < 16) break;
        consumeServer(16);
        state = "client-vnc-response";
        return true;
      }

      if (state === "server-security-result") {
        if (serverBuf.length < 4) break;
        const result = serverBuf.readUInt32BE(0);
        consumeServer(4);
        if (result !== 0) {
          fail(new Error(`RFB security handshake failed (status ${result})`));
          return true;
        }
        state = "client-init";
        // ServerInit and all later server data are irrelevant to client framing.
        serverBuf = EMPTY;
        return true;
      }

      break;
    }
    return progressed;
  };

  const advanceClientOnce = (ctx) => {
    if (state === "client-version") {
      if (clientBuf.length < VERSION_BYTES) return false;
      const raw = Buffer.from(clientBuf.subarray(0, VERSION_BYTES));
      const version = parseVersion(raw);
      if (!version) {
        fail(new Error("invalid RFB client version"));
        return true;
      }
      if (!SUPPORTED_VERSIONS.has(version)) {
        fail(new Error(`unsupported RFB client version ${version}`));
        return true;
      }
      if (serverVersion && versionGreater(version, serverVersion)) {
        fail(new Error(`RFB client version ${version} exceeds server version ${serverVersion}`));
        return true;
      }
      consumeClient(VERSION_BYTES);
      ctx.forward.push(raw);
      protocolVersion = version;
      state = "server-security";
      return true;
    }

    if (state === "client-security") {
      if (clientBuf.length < 1) return false;
      const type = clientBuf[0];
      if (type !== SECURITY_NONE && type !== SECURITY_VNC_AUTH) {
        fail(new Error(`unsupported RFB security type ${type}`));
        return true;
      }
      const raw = Buffer.from(clientBuf.subarray(0, 1));
      consumeClient(1);
      ctx.forward.push(raw);
      if (type === SECURITY_NONE) {
        state = protocolVersion === "3.8" ? "server-security-result" : "client-init";
      } else {
        state = "server-challenge";
      }
      return true;
    }

    if (state === "client-vnc-response") {
      if (clientBuf.length < 16) return false;
      const raw = Buffer.from(clientBuf.subarray(0, 16));
      consumeClient(16);
      ctx.forward.push(raw);
      state = "server-security-result";
      return true;
    }

    if (state === "client-init") {
      if (clientBuf.length < 1) return false;
      const raw = Buffer.from(clientBuf.subarray(0, 1));
      consumeClient(1);
      ctx.forward.push(raw);
      state = "normal";
      return true;
    }

    return false;
  };

  const parseNormalMessages = (ctx) => {
    let consumedAny = false;

    while (clientBuf.length > 0) {
      const type = clientBuf[0];
      let total = 0;
      let gateName = null;

      if (type === 0) {
        // SetPixelFormat: fixed 20 bytes.
        total = 20;
      } else if (type === 2) {
        // SetEncodings: 4-byte header + count * 4.
        if (clientBuf.length < 4) break;
        const count = clientBuf.readUInt16BE(2);
        total = 4 + count * 4;
      } else if (type === 3) {
        // FramebufferUpdateRequest: fixed 10 bytes.
        total = 10;
      } else if (type === 4) {
        // KeyEvent: fixed 8 bytes.
        total = 8;
        gateName = "KeyEvent";
      } else if (type === 5) {
        // PointerEvent: fixed 6 bytes.
        total = 6;
        gateName = "PointerEvent";
      } else if (type === 6) {
        // ClientCutText: 8-byte header + length. Negative signed length is RFB
        // Extended Clipboard (absolute value is payload length in bytes).
        if (clientBuf.length < 8) break;
        const signedLength = clientBuf.readInt32BE(4);
        if (signedLength < 0) {
          const extLength = -signedLength;
          if (signedLength === -0x80000000 || extLength > MAX_CUT_TEXT_BYTES) {
            fail(new Error(`Extended ClientCutText length ${extLength} exceeds ${MAX_CUT_TEXT_BYTES} bytes`));
            return true;
          }
          total = 8 + extLength;
          if (clientBuf.length < total) break;
          // Bit 24 (0x01000000) is actionCaps (capability negotiation sent by
          // noVNC on connect); all other extended clipboard actions carry or
          // trigger clipboard transfers and remain gated while locked.
          const flags = extLength >= 4 ? clientBuf.readUInt32BE(8) : 0;
          if ((flags & 0x01000000) === 0) {
            gateName = "ClientCutText";
          }
        } else {
          if (signedLength > MAX_CUT_TEXT_BYTES) {
            fail(new Error(`ClientCutText length ${signedLength} exceeds ${MAX_CUT_TEXT_BYTES} bytes`));
            return true;
          }
          total = 8 + signedLength;
          gateName = "ClientCutText";
        }
      } else if (type === 150) {
        // EnableContinuousUpdates: fixed 10 bytes.
        total = 10;
      } else if (type === 248) {
        // Fence: 9-byte header + length byte payload.
        if (clientBuf.length < 9) break;
        total = 9 + clientBuf[8];
      } else if (type === 251) {
        // SetDesktopSize: 8-byte header + numScreens * 16.
        if (clientBuf.length < 8) break;
        total = 8 + clientBuf[6] * 16;
      } else if (type === 255) {
        // QEMUClientMessage: only QEMUExtendedKeyEvent (subtype 0, 12 bytes) is supported.
        if (clientBuf.length < 2) break;
        const subtype = clientBuf[1];
        if (subtype !== 0) {
          fail(new Error(`unknown QEMUClientMessage subtype ${subtype}`));
          return true;
        }
        total = 12;
        gateName = "QEMUExtendedKeyEvent";
      } else {
        fail(new Error(`unknown RFB client message type ${type}`));
        return true;
      }

      if (clientBuf.length < total) break;

      const frame = Buffer.from(clientBuf.subarray(0, total));
      consumeClient(total);
      consumedAny = true;

      if (gateName && !isInputAllowed()) {
        ctx.blocked.push(gateName);
        blockedMessages += 1;
        blockedByType[gateName] = (blockedByType[gateName] ?? 0) + 1;
        onBlocked(gateName);
        if (maxViolations > 0 && blockedMessages >= maxViolations) {
          fail(new Error("input lock violation limit exceeded"));
          return true;
        }
        continue;
      }

      ctx.forward.push(frame);
      ctx.forwardedNormal += 1;
    }

    return consumedAny;
  };

  const pump = (ctx) => {
    while (state !== "error") {
      let progressed = false;

      if (SERVER_CONSUMING.has(state)) {
        if (advanceServer()) progressed = true;
        if (state === "error") break;
      }

      if (state === "normal") {
        if (parseNormalMessages(ctx)) progressed = true;
        break;
      }

      if (state !== "server-version" && !SERVER_CONSUMING.has(state)) {
        if (advanceClientOnce(ctx)) progressed = true;
        if (state === "error") break;
      }

      if (!progressed) break;
    }
  };

  const onServerData = (chunk) => {
    if (state === "error") return { error: fatalError };
    if (state === "normal" || state === "client-init") return { error: null };
    const data = asBuffer(chunk);
    if (data.length > 0) {
      serverBuf = appendBuffer(serverBuf, data);
      advanceServer();
    }
    return { error: fatalError };
  };

  const onClientData = (chunk) => {
    if (state === "error") return { forward: [], blocked: [], error: fatalError };

    const data = asBuffer(chunk);
    if (data.length > 0) clientBuf = appendBuffer(clientBuf, data);

    const ctx = { forward: [], blocked: [], forwardedNormal: 0 };
    pump(ctx);

    if (state === "error") {
      return { forward: [], blocked: [], error: fatalError };
    }

    forwardedMessages += ctx.forwardedNormal;
    return { forward: ctx.forward, blocked: ctx.blocked, error: null };
  };

  const getStats = () => ({
    state,
    protocolVersion,
    forwardedMessages,
    blockedMessages,
    blockedByType: { ...blockedByType },
  });

  return { onServerData, onClientData, getStats };
}
