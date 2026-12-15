// Voice gateway: creates and manages active voice sessions per provider,
// supports steering injection and human-activity barge-in across sessions.
import {
  assertVoiceConsent,
  normalizeVoiceConfig,
  publicVoiceConfig,
} from "./config.mjs";
import { createAudioPipeline } from "./audio.mjs";
import { createLocalProvider } from "./providers/local.mjs";
import { createOpenAIRealtimeProvider } from "./providers/openai-realtime.mjs";
import { createGeminiLiveProvider } from "./providers/gemini-live.mjs";
import { createVoiceToolBridge } from "./tools.mjs";
import { createVoiceSession } from "./session.mjs";

function hasConfigShape(value) {
  if (!value || typeof value !== "object") return false;
  return ["provider", "inputMode", "cloudConsent", "hostCloudAllowed", "apiKey", "monitorDesktopAudio"].some((key) => key in value);
}

function invokeProviderFactory(factory, ctx) {
  if (factory && typeof factory === "object" && typeof factory.connect === "function") return factory;
  if (factory && typeof factory === "object" && typeof factory.create === "function") {
    return factory.create(ctx);
  }
  if (typeof factory !== "function") {
    throw new TypeError("Provider factory must be a function or provider instance");
  }
  try {
    return factory(ctx);
  } catch (err) {
    if (err instanceof TypeError && /class constructor/i.test(err.message)) {
      return new factory(ctx);
    }
    throw err;
  }
}

export function createVoiceGateway({
  mode = "container",
  ledger,
  policyEngine,
  desktopTools,
  providerFactories,
  audioFactory,
  onStatusChange,
  onCaption,
  onBargeIn,
  onApprovalNeeded,
  getLeaseToken,
  createWebSocket,
  logger,
} = {}) {
  const resolvedMode = typeof mode === "string" && mode.trim() ? mode.trim() : "container";
  const sessions = new Map();
  let sessionCounter = 0;

  function defaultFactory(provider, ctx) {
    const providerOptions = ctx.providerOptions && typeof ctx.providerOptions === "object" ? ctx.providerOptions : {};
    if (provider === "local") {
      return createLocalProvider({ ...providerOptions, config: ctx.config, logger });
    }
    if (provider === "openai-realtime") {
      return createOpenAIRealtimeProvider({
        ...providerOptions,
        config: ctx.config,
        mode: resolvedMode,
        createWebSocket: providerOptions.createWebSocket || ctx.createWebSocket,
        tools: ctx.tools,
        logger,
      });
    }
    if (provider === "gemini-live") {
      return createGeminiLiveProvider({
        ...providerOptions,
        config: ctx.config,
        mode: resolvedMode,
        createWebSocket: providerOptions.createWebSocket || ctx.createWebSocket,
        tools: ctx.tools,
        logger,
      });
    }
    const err = new TypeError(`Unsupported voice provider: ${JSON.stringify(provider)}`);
    err.code = "voice_invalid_provider";
    throw err;
  }

  function resolveProvider(config, opts, sessionId, tools) {
    if (opts.provider) {
      if (typeof opts.provider === "object" && typeof opts.provider.connect === "function") {
        return opts.provider;
      }
      if (typeof opts.provider === "function") {
        return invokeProviderFactory(opts.provider, {
          sessionId,
          config,
          mode: resolvedMode,
          tools,
          ledger,
          createWebSocket,
          providerOptions: opts.providerOptions || {},
        });
      }
    }
    const ctx = {
      sessionId,
      config,
      mode: resolvedMode,
      tools,
      ledger,
      createWebSocket: opts.createWebSocket || createWebSocket,
      providerOptions: opts.providerOptions || {},
    };
    let factory = null;
    if (providerFactories) {
      if (typeof providerFactories === "function") {
        factory = (factoryCtx) => providerFactories(config.provider, factoryCtx);
      } else if (typeof providerFactories === "object" && Object.prototype.hasOwnProperty.call(providerFactories, config.provider)) {
        factory = providerFactories[config.provider];
      } else if (typeof providerFactories === "object" && typeof providerFactories.create === "function") {
        factory = (factoryCtx) => providerFactories.create(config.provider, factoryCtx);
      }
    }
    if (!factory) {
      return defaultFactory(config.provider, ctx);
    }
    return invokeProviderFactory(factory, ctx);
  }

  function normalizeStartInput(input, maybeConfig) {
    if (typeof input === "string") {
      if (maybeConfig && typeof maybeConfig === "object") {
        if ("config" in maybeConfig || "sessionId" in maybeConfig) return { sessionId: input, ...maybeConfig };
        return { sessionId: input, config: maybeConfig };
      }
      return { sessionId: input };
    }
    if (!input || typeof input !== "object") return {};
    if (!("config" in input) && hasConfigShape(input) && !("sessionId" in input)) {
      return { config: input };
    }
    if (!("config" in input) && hasConfigShape(input)) {
      const { sessionId, provider, audio, toolBridge, ...rest } = input;
      return { ...input, sessionId, provider, audio, toolBridge, config: rest };
    }
    return { ...input };
  }

  async function startSession(input = {}, maybeConfig) {
    const opts = normalizeStartInput(input, maybeConfig);
    const sessionId = typeof opts.sessionId === "string" && opts.sessionId.trim()
      ? opts.sessionId.trim()
      : `voice-${++sessionCounter}`;
    const config = assertVoiceConsent(
      normalizeVoiceConfig(opts.config || {}, { mode: resolvedMode }),
      { mode: resolvedMode },
    );
    const existing = sessions.get(sessionId);
    if (existing) {
      try { existing.stop("replaced"); } catch { /* ignore */ }
      sessions.delete(sessionId);
    }
    const tools = Array.isArray(opts.tools)
      ? opts.tools
      : desktopTools && Array.isArray(desktopTools.tools)
        ? desktopTools.tools
        : [];
    const providerOrPromise = resolveProvider(config, opts, sessionId, tools);
    const provider = providerOrPromise && typeof providerOrPromise.then === "function"
      ? await providerOrPromise
      : providerOrPromise;
    if (!provider || typeof provider.connect !== "function") {
      throw new TypeError(`Provider factory for "${config.provider}" did not return a voice provider`);
    }
    const audio = opts.audio
      || (typeof audioFactory === "function"
        ? audioFactory({ sessionId, config, mode: resolvedMode })
        : createAudioPipeline({ logger }));
    const toolBridge = opts.toolBridge || createVoiceToolBridge({
      sessionId,
      desktopTools: opts.desktopTools !== undefined ? opts.desktopTools : desktopTools,
      policyEngine: opts.policyEngine || policyEngine,
      ledger: opts.ledger || ledger,
      onApprovalNeeded: opts.onApprovalNeeded || onApprovalNeeded,
      getLeaseToken: opts.getLeaseToken || getLeaseToken,
      mode: resolvedMode,
      logger,
    });

    let session;
    session = createVoiceSession({
      sessionId,
      config,
      provider,
      audio,
      toolBridge,
      ledger: opts.ledger || ledger,
      mode: resolvedMode,
      logger,
      onCaption: (caption) => {
        if (typeof opts.onCaption === "function") {
          try { opts.onCaption(caption); } catch { /* ignore */ }
        }
        if (typeof onCaption === "function") {
          try { onCaption(caption); } catch { /* ignore */ }
        }
      },
      onStatusChange: (snapshot) => {
        if (snapshot?.status === "stopped" && sessions.get(sessionId) === session) {
          sessions.delete(sessionId);
        }
        if (typeof opts.onStatusChange === "function") {
          try { opts.onStatusChange(snapshot); } catch { /* ignore */ }
        }
        if (typeof onStatusChange === "function") {
          try { onStatusChange(snapshot); } catch { /* ignore */ }
        }
      },
      onBargeIn: (reason, info) => {
        if (typeof opts.onBargeIn === "function") {
          try { opts.onBargeIn(reason, info); } catch { /* ignore */ }
        }
        if (typeof onBargeIn === "function") {
          try { onBargeIn(reason, info); } catch { /* ignore */ }
        }
      },
    });
    sessions.set(sessionId, session);
    try {
      await session.start();
    } catch (err) {
      if (sessions.get(sessionId) === session) sessions.delete(sessionId);
      throw err;
    }
    return session;
  }

  function stopSession(sessionId, reason = "gateway_stop") {
    const session = sessions.get(sessionId);
    if (!session) return null;
    sessions.delete(sessionId);
    try {
      return session.stop(reason);
    } catch (err) {
      if (logger && typeof logger.warn === "function") {
        logger.warn("voice.gateway.stop_session_failed", err?.message || String(err));
      }
      return null;
    }
  }

  function stopAll(reason = "gateway_stop_all") {
    const stopped = [];
    for (const [sessionId, session] of [...sessions.entries()]) {
      sessions.delete(sessionId);
      try {
        stopped.push({ sessionId, ...session.stop(reason) });
      } catch (err) {
        if (logger && typeof logger.warn === "function") {
          logger.warn("voice.gateway.stop_all_failed", err?.message || String(err));
        }
      }
    }
    return stopped;
  }

  function getSession(sessionId) {
    return sessions.get(sessionId) || null;
  }

  function status() {
    const activeSessions = [...sessions.values()].map((session) => session.status());
    return {
      mode: resolvedMode,
      active: activeSessions.filter((item) => item.active).length,
      activeCount: activeSessions.filter((item) => item.active).length,
      sessions: activeSessions,
    };
  }

  function injectSteering(sessionId, text) {
    const session = sessions.get(sessionId);
    if (!session || !session.active) return false;
    return session.injectSteering(text);
  }

  function handleHumanActivity(reason = "human_activity") {
    let triggered = 0;
    for (const session of [...sessions.values()]) {
      if (!session.active) continue;
      session.bargeIn(reason);
      triggered += 1;
    }
    return triggered;
  }

  function providerStatus() {
    return {
      mode: resolvedMode,
      activeCount: sessions.size,
      sessions: [...sessions.values()].map((session) => ({
        sessionId: session.sessionId,
        ...session.status(),
        config: publicVoiceConfig(session.config),
      })),
    };
  }

  return {
    startSession,
    stopSession,
    stopAll,
    getSession,
    status,
    providerStatus,
    injectSteering,
    handleHumanActivity,
    handleBargeIn: handleHumanActivity,
    get sessions() { return sessions; },
  };
}

export default createVoiceGateway;
