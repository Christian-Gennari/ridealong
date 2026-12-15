// Voice configuration, privacy-first defaults, and consent checks for RideAlong Phase 4.
// Default mode is local-only with push-to-talk. Cloud providers always require
// explicit consent and an API key; host mode additionally requires hostCloudAllowed.

export const VOICE_PROVIDERS = Object.freeze(Object.assign(
  ["local", "openai-realtime", "gemini-live"],
  {
    LOCAL: "local",
    OPENAI_REALTIME: "openai-realtime",
    GEMINI_LIVE: "gemini-live",
  },
));

export const VOICE_INPUT_MODES = Object.freeze(Object.assign(
  ["push_to_talk", "continuous"],
  {
    PUSH_TO_TALK: "push_to_talk",
    CONTINUOUS: "continuous",
  },
));

export const CLOUD_VOICE_PROVIDERS = Object.freeze([
  "openai-realtime",
  "gemini-live",
]);

const CLOUD_PROVIDER_SET = new Set(CLOUD_VOICE_PROVIDERS);

export const DEFAULT_VOICE_CONFIG = Object.freeze({
  provider: "local",
  inputMode: "push_to_talk",
  cloudConsent: false,
  hostCloudAllowed: false,
  apiKey: "",
  apiKeyEnv: "",
  model: "",
  voice: "",
  instructions: "",
  monitorDesktopAudio: false,
  allowBargeIn: true,
});

export function isCloudProvider(provider) {
  return CLOUD_PROVIDER_SET.has(provider);
}

export function voiceConsentError(message, details = {}) {
  const err = new Error(message);
  err.code = "voice_consent_required";
  Object.assign(err, details);
  return err;
}

function providerEnvNames(provider, rawApiKeyEnv) {
  if (typeof rawApiKeyEnv === "string" && rawApiKeyEnv.trim()) return [rawApiKeyEnv.trim()];
  if (provider === "openai-realtime") return ["OPENAI_API_KEY"];
  if (provider === "gemini-live") return ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"];
  return [];
}

function resolveApiKey(raw, provider, env = process.env) {
  if (typeof raw.apiKey === "string" && raw.apiKey.trim()) return raw.apiKey.trim();
  for (const name of providerEnvNames(provider, raw.apiKeyEnv)) {
    const value = env?.[name];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

export function normalizeVoiceConfig(raw, { mode = "container" } = {}) {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const provider = input.provider === undefined ? DEFAULT_VOICE_CONFIG.provider : input.provider;
  if (!VOICE_PROVIDERS.includes(provider)) {
    const err = new TypeError(`Invalid voice provider: ${JSON.stringify(provider)}`);
    err.code = "voice_invalid_provider";
    throw err;
  }
  const inputMode = input.inputMode === undefined ? DEFAULT_VOICE_CONFIG.inputMode : input.inputMode;
  if (!VOICE_INPUT_MODES.includes(inputMode)) {
    const err = new TypeError(`Invalid voice input mode: ${JSON.stringify(inputMode)}`);
    err.code = "voice_invalid_input_mode";
    throw err;
  }
  const normalizeMode = typeof mode === "string" && mode.trim() ? mode.trim() : "container";
  const monitorRaw = input.monitorDesktopAudio ?? input.monitor ?? DEFAULT_VOICE_CONFIG.monitorDesktopAudio;
  return {
    provider,
    inputMode,
    cloudConsent: input.cloudConsent === true,
    hostCloudAllowed: input.hostCloudAllowed === true,
    apiKey: resolveApiKey(input, provider),
    apiKeyEnv: typeof input.apiKeyEnv === "string" ? input.apiKeyEnv.trim() : "",
    model: typeof input.model === "string" ? input.model.trim() : DEFAULT_VOICE_CONFIG.model,
    voice: typeof input.voice === "string" ? input.voice.trim() : DEFAULT_VOICE_CONFIG.voice,
    instructions: typeof input.instructions === "string" ? input.instructions : DEFAULT_VOICE_CONFIG.instructions,
    monitorDesktopAudio: monitorRaw === true,
    allowBargeIn: input.allowBargeIn === undefined ? DEFAULT_VOICE_CONFIG.allowBargeIn : input.allowBargeIn !== false,
    mode: normalizeMode,
  };
}

export function assertVoiceConsent(config, { mode = "container" } = {}) {
  const normalized = normalizeVoiceConfig(config, { mode });
  const provider = normalized.provider;
  if (!isCloudProvider(provider)) return normalized;

  if (normalized.cloudConsent !== true) {
    throw voiceConsentError(
      `Cloud voice provider "${provider}" requires explicit cloudConsent: true.`,
      { provider, mode: normalized.mode, reason: "consent_required" },
    );
  }
  if (normalized.mode === "host" && normalized.hostCloudAllowed !== true) {
    throw voiceConsentError(
      `Cloud voice provider "${provider}" is disabled in host mode until hostCloudAllowed: true and cloudConsent: true.`,
      { provider, mode: normalized.mode, reason: "host_cloud_not_allowed" },
    );
  }
  if (!normalized.apiKey) {
    throw voiceConsentError(
      `Cloud voice provider "${provider}" requires an API key via apiKey or environment variable.`,
      { provider, mode: normalized.mode, reason: "api_key_missing" },
    );
  }
  return normalized;
}

/**
 * Build a public-safe status view of a normalized voice config (never includes the API key).
 */
export function publicVoiceConfig(config) {
  const cfg = config && typeof config === "object" ? config : DEFAULT_VOICE_CONFIG;
  return {
    provider: cfg.provider || DEFAULT_VOICE_CONFIG.provider,
    inputMode: cfg.inputMode || DEFAULT_VOICE_CONFIG.inputMode,
    cloudConsent: cfg.cloudConsent === true,
    hostCloudAllowed: cfg.hostCloudAllowed === true,
    hasApiKey: typeof cfg.apiKey === "string" && cfg.apiKey.length > 0,
    model: typeof cfg.model === "string" ? cfg.model : "",
    monitorDesktopAudio: cfg.monitorDesktopAudio === true,
    allowBargeIn: cfg.allowBargeIn !== false,
  };
}
