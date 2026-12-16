import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  VOICE_PROVIDERS,
  VOICE_INPUT_MODES,
  DEFAULT_VOICE_CONFIG,
  normalizeVoiceConfig,
  assertVoiceConsent,
} from "../config.mjs";
import { createAudioPipeline } from "../audio.mjs";
import { createLocalProvider } from "../providers/local.mjs";
import { createOpenAIRealtimeProvider } from "../providers/openai-realtime.mjs";
import { createGeminiLiveProvider } from "../providers/gemini-live.mjs";
import { createVoiceToolBridge } from "../tools.mjs";
import { createVoiceSession } from "../session.mjs";
import { createVoiceGateway } from "../gateway.mjs";
import { createLedgerStore } from "../../shared/ledger.mjs";
import { createPolicyEngine } from "../../shared/policy.mjs";
import { createDesktopToolHandler } from "../../desktop/tools.mjs";

function makeLedger(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-voice-test-"));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return createLedgerStore({ dir });
}

function makeDriver() {
  const calls = [];
  const driver = {
    request(method, params) {
      // Presence pill updates are cosmetic and fire-and-forget; leave them out of the counts.
      if (method !== "overlay_presence") calls.push({ method, params });
      if (method === "screenshot") return { data: "aGVsbG8=", width: 1, height: 1, mimeType: "image/png" };
      return { ok: true, method, params };
    },
  };
  return { driver, calls };
}

function createFakeAudio() {
  const events = {
    micStarts: 0,
    micStops: 0,
    monitorStarts: 0,
    monitorStops: 0,
    ttsStarts: 0,
    ttsWrites: 0,
    ttsStops: 0,
  };
  const audio = createAudioPipeline({
    micFactory: () => {
      events.micStarts += 1;
      return { stop() { events.micStops += 1; } };
    },
    monitorFactory: () => {
      events.monitorStarts += 1;
      return { stop() { events.monitorStops += 1; } };
    },
    ttsFactory: () => {
      events.ttsStarts += 1;
      return {
        write() { events.ttsWrites += 1; },
        stop() { events.ttsStops += 1; },
      };
    },
  });
  return { audio, events };
}

class FakeWebSocket {
  static instances = [];

  static reset() {
    FakeWebSocket.instances = [];
  }

  static last() {
    return FakeWebSocket.instances[FakeWebSocket.instances.length - 1] || null;
  }

  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.readyState = 0;
    this.sent = [];
    this.closed = null;
    this.listeners = new Map();
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type, fn) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }

  emit(type, event) {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const fn of [...set]) fn(event);
  }

  open() {
    this.readyState = 1;
    this.emit("open", {});
  }

  send(data) {
    this.sent.push(data);
  }

  close(code = 1000, reason = "") {
    this.closed = { code, reason };
    this.readyState = 3;
    this.emit("close", { code, reason });
  }

  abruptClose(code = 1006, reason = "network drop") {
    this.readyState = 3;
    this.emit("close", { code, reason });
  }

  emitJson(value) {
    this.emit("message", { data: typeof value === "string" ? value : JSON.stringify(value) });
  }

  sentJson() {
    return this.sent.map((entry) => {
      try { return JSON.parse(entry); } catch { return entry; }
    });
  }
}

async function waitFor(predicate, label = "condition", timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`Timed out waiting for ${label}`);
}

function withCleanEnv(keys, fn) {
  const saved = {};
  for (const key of keys) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  const restore = () => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };
  try {
    const result = fn();
    if (result && typeof result.then === "function") {
      return result.finally(restore);
    }
    restore();
    return result;
  } catch (err) {
    restore();
    throw err;
  }
}

test("privacy defaults: local provider, push-to-talk, no cloud consent", () => {
  assert.ok(VOICE_PROVIDERS.includes("local"));
  assert.ok(VOICE_PROVIDERS.includes("openai-realtime"));
  assert.ok(VOICE_PROVIDERS.includes("gemini-live"));
  assert.ok(VOICE_INPUT_MODES.includes("push_to_talk"));
  assert.ok(VOICE_INPUT_MODES.includes("continuous"));

  assert.equal(DEFAULT_VOICE_CONFIG.provider, "local");
  assert.equal(DEFAULT_VOICE_CONFIG.inputMode, "push_to_talk");
  assert.equal(DEFAULT_VOICE_CONFIG.cloudConsent, false);
  assert.equal(DEFAULT_VOICE_CONFIG.hostCloudAllowed, false);

  const normalized = normalizeVoiceConfig();
  assert.equal(normalized.provider, "local");
  assert.equal(normalized.inputMode, "push_to_talk");
  assert.equal(normalized.cloudConsent, false);
  assert.equal(assertVoiceConsent({}).provider, "local");
});

test("cloud providers require explicit consent, API key, and hostCloudAllowed in host mode", () => {
  withCleanEnv(["OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"], () => {
    assert.throws(
      () => assertVoiceConsent({ provider: "openai-realtime", apiKey: "sk-test" }),
      (err) => err.code === "voice_consent_required",
    );
    assert.throws(
      () => assertVoiceConsent({ provider: "gemini-live", apiKey: "test-key" }),
      (err) => err.code === "voice_consent_required",
    );
    assert.throws(
      () => assertVoiceConsent({ provider: "openai-realtime", cloudConsent: true, apiKey: "" }),
      (err) => err.code === "voice_consent_required" && err.reason === "api_key_missing",
    );
    assert.throws(
      () => assertVoiceConsent(
        { provider: "openai-realtime", cloudConsent: true, apiKey: "sk-test", hostCloudAllowed: false },
        { mode: "host" },
      ),
      (err) => err.code === "voice_consent_required" && err.reason === "host_cloud_not_allowed",
    );
    const hostOk = assertVoiceConsent(
      { provider: "gemini-live", cloudConsent: true, hostCloudAllowed: true, apiKey: "test-key" },
      { mode: "host" },
    );
    assert.equal(hostOk.provider, "gemini-live");

    assert.throws(
      () => createOpenAIRealtimeProvider({ config: { provider: "openai-realtime", apiKey: "sk-test" } }),
      (err) => err.code === "voice_consent_required",
    );
    assert.throws(
      () => createGeminiLiveProvider({ config: { provider: "gemini-live", apiKey: "test-key" } }),
      (err) => err.code === "voice_consent_required",
    );
    assert.throws(
      () => createOpenAIRealtimeProvider({
        config: { provider: "openai-realtime", cloudConsent: true, apiKey: "sk-test" },
        mode: "host",
      }),
      (err) => err.code === "voice_consent_required",
    );
  });
});

test("gateway refuses cloud sessions without consent and creates no session", async () => {
  const gateway = createVoiceGateway({ mode: "container" });
  await assert.rejects(
    () => gateway.startSession({ sessionId: "cloud-denied", config: { provider: "openai-realtime", apiKey: "sk-test" } }),
    (err) => err.code === "voice_consent_required",
  );
  assert.equal(gateway.getSession("cloud-denied"), null);
  assert.equal(gateway.status().activeCount, 0);
});

test("local provider session lifecycle, push-to-talk, captions, steering and clean stop", async (t) => {
  const ledger = makeLedger(t);
  const { audio, events } = createFakeAudio();
  const captions = [];
  const statuses = [];
  const bargeIns = [];
  const local = createLocalProvider({
    respond: (text) => ({ text: `Local reply: ${text}` }),
  });
  const session = createVoiceSession({
    sessionId: "local-session-1",
    config: {
      provider: "local",
      inputMode: "push_to_talk",
      monitorDesktopAudio: true,
    },
    provider: local,
    audio,
    ledger,
    onCaption: (caption) => captions.push(caption),
    onStatusChange: (status) => statuses.push(status),
    onBargeIn: (reason) => bargeIns.push(reason),
  });

  await session.start();
  assert.equal(session.active, true);
  assert.equal(session.status().provider, "local");
  assert.equal(audio.monitoring, true);
  assert.equal(audio.capturing, false);
  const startedRecord = ledger.read("local-session-1");
  assert.equal(startedRecord.voice.active, true);
  assert.ok(startedRecord.voice.resources.includes("provider"));
  assert.ok(startedRecord.voice.resources.includes("monitor"));

  assert.equal(session.setPushToTalk(true), true);
  assert.equal(audio.capturing, true);
  assert.equal(events.micStarts, 1);
  assert.ok(audio.activeHandles.includes("mic"));
  assert.ok(ledger.read("local-session-1").voice.resources.includes("mic"));

  session.setPushToTalk(false);
  assert.equal(audio.capturing, false);
  assert.equal(events.micStops, 1);
  assert.equal(audio.activeHandles.includes("mic"), false);

  await session.injectSteering("open the settings page");
  await waitFor(() => captions.length >= 2, "local captions");
  assert.equal(captions[0].role, "user");
  assert.equal(captions[0].text, "open the settings page");
  assert.equal(captions[1].role, "assistant");
  assert.equal(captions[1].text, "Local reply: open the settings page");

  // Continuous mode toggles the microphone on press.
  session.stop("stopped-first");
  session.stop("stopped-first");

  const { audio: continuousAudio } = createFakeAudio();
  const continuousSession = createVoiceSession({
    sessionId: "local-session-2",
    config: { provider: "local", inputMode: "continuous" },
    provider: createLocalProvider(),
    audio: continuousAudio,
    ledger,
  });
  await continuousSession.start();
  assert.equal(continuousSession.setPushToTalk(true), true);
  assert.equal(continuousSession.setPushToTalk(true), false);
  assert.equal(continuousSession.setPushToTalk(false), false);
  continuousSession.stop("done");

  const stoppedRecord = ledger.read("local-session-1");
  assert.equal(stoppedRecord.voice.active, false);
  assert.equal(stoppedRecord.voice.stopReason, "stopped-first");
  assert.deepEqual(stoppedRecord.voice.resources, []);
  assert.equal(audio.capturing, false);
  assert.equal(audio.monitoring, false);
  assert.equal(audio.speaking, false);
  assert.deepEqual(audio.activeHandles, []);
  assert.equal(events.micStops, 1);
  assert.equal(events.monitorStops, 1);
  assert.ok(statuses.some((entry) => entry.status === "active"));
  assert.ok(statuses.some((entry) => entry.status === "stopped"));
  assert.equal(bargeIns.length, 0);
});

test("tool bridge uses shared policy: deny refuses, pause requires approval, allow executes", async (t) => {
  const ledger = makeLedger(t);
  const { driver, calls } = makeDriver();
  const desktopTools = createDesktopToolHandler({ driver, sessionId: "bridge-session" });

  const denyPolicy = createPolicyEngine({
    strictness: "standard",
    mode: "container",
    customRules: [{ id: "deny-rm", argPattern: "rm -rf", decision: "deny" }],
  });
  const denyBridge = createVoiceToolBridge({
    sessionId: "bridge-session",
    desktopTools,
    policyEngine: denyPolicy,
    ledger,
    mode: "container",
  });
  const denied = await denyBridge.handleToolCall({
    id: "c1",
    name: "desktop_type",
    arguments: { text: "rm -rf /" },
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.decision, "deny");
  assert.match(denied.error, /policy_denied/);
  assert.equal(calls.length, 0);

  let approvalRequests = 0;
  const pausePolicy = createPolicyEngine({ strictness: "standard", mode: "container" });
  const blockingBridge = createVoiceToolBridge({
    sessionId: "bridge-session",
    desktopTools,
    policyEngine: pausePolicy,
    ledger,
    onApprovalNeeded: async (request) => {
      approvalRequests += 1;
      assert.equal(request.tool, "desktop_type");
      return { decision: "block" };
    },
    mode: "container",
  });
  const paused = await blockingBridge.handleToolCall({
    id: "c2",
    name: "desktop_type",
    arguments: { text: "rm -rf /" },
  });
  assert.equal(paused.ok, false);
  assert.equal(paused.decision, "pause");
  assert.match(paused.error, /policy_blocked/);
  assert.equal(approvalRequests, 1);
  assert.equal(calls.length, 0);

  const allowingBridge = createVoiceToolBridge({
    sessionId: "bridge-session",
    desktopTools,
    policyEngine: createPolicyEngine({ strictness: "standard", mode: "container" }),
    ledger,
    onApprovalNeeded: async () => ({ decision: "allow" }),
    mode: "container",
  });
  const allowedConsequential = await allowingBridge.handleToolCall({
    id: "c3",
    name: "desktop_type",
    arguments: { text: "rm -rf /" },
  });
  assert.equal(allowedConsequential.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "type_text");

  const safeBridge = createVoiceToolBridge({
    sessionId: "bridge-session",
    desktopTools,
    policyEngine: createPolicyEngine({ strictness: "standard", mode: "container" }),
    ledger,
    mode: "container",
  });
  const safe = await safeBridge.handleToolCall({
    id: "c4",
    name: "desktop_click",
    arguments: { x: 10, y: 20 },
  });
  assert.equal(safe.ok, true);
  assert.equal(safe.decision, "allow");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].method, "click");
  const record = ledger.read("bridge-session");
  assert.ok(record.voice.toolCalls.length >= 4);
});

test("openai-realtime fake websocket: connect, audio/frame/steering, safe and blocked tool calls", async (t) => {
  FakeWebSocket.reset();
  const ledger = makeLedger(t);
  const { audio } = createFakeAudio();
  const { driver, calls } = makeDriver();
  const desktopTools = createDesktopToolHandler({ driver, sessionId: "openai-session" });
  const policyEngine = createPolicyEngine({ strictness: "standard", mode: "container" });
  let approvalPrompts = 0;

  const gateway = createVoiceGateway({
    mode: "container",
    ledger,
    policyEngine,
    desktopTools,
    audioFactory: () => audio,
    providerFactories: {
      "openai-realtime": (ctx) => createOpenAIRealtimeProvider({
        ...ctx,
        createWebSocket: (url, protocols) => new FakeWebSocket(url, protocols),
      }),
    },
    onApprovalNeeded: async () => {
      approvalPrompts += 1;
      return { decision: "block" };
    },
  });

  const startPromise = gateway.startSession({
    sessionId: "openai-session",
    config: {
      provider: "openai-realtime",
      inputMode: "push_to_talk",
      cloudConsent: true,
      apiKey: "sk-test-key",
    },
  });
  const ws = FakeWebSocket.last();
  assert.ok(ws, "websocket created");
  assert.match(ws.url, /^wss:\/\/api\.openai\.com\/v1\/realtime\?model=/);
  ws.open();
  const session = await startPromise;
  assert.equal(session.active, true);

  const firstSent = ws.sentJson();
  assert.equal(firstSent[0].type, "session.update");
  assert.ok(Array.isArray(firstSent[0].session.tools));

  session.provider.sendAudio(Buffer.from([1, 2, 3]));
  session.pushFrame({ data: "AAAA", mimeType: "image/png" });
  await session.injectSteering("look at the dialog");
  const afterSends = ws.sentJson();
  assert.ok(afterSends.some((event) => event.type === "input_audio_buffer.append" && event.audio === "AQID"));
  assert.ok(afterSends.some((event) => event.type === "conversation.item.create"
    && event.item?.content?.[0]?.type === "input_image"
    && event.item.content[0].image_url === "data:image/png;base64,AAAA"));
  assert.ok(afterSends.some((event) => event.type === "conversation.item.create"
    && event.item?.content?.[0]?.type === "input_text"
    && event.item.content[0].text === "look at the dialog"));
  assert.ok(afterSends.some((event) => event.type === "response.create"));

  ws.emitJson({
    type: "response.function_call_arguments.done",
    call_id: "call_safe",
    name: "desktop_click",
    arguments: JSON.stringify({ x: 33, y: 44 }),
  });
  await waitFor(
    () => ws.sentJson().some((event) => event.type === "conversation.item.create" && event.item?.type === "function_call_output" && event.item?.call_id === "call_safe"),
    "openai safe tool result",
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "click");
  assert.equal(calls[0].params.x, 33);
  assert.equal(calls[0].params.y, 44);
  const safeOutput = ws.sentJson().find((event) => event.item?.call_id === "call_safe");
  assert.match(safeOutput.item.output, /\\"ok\\":\s*true/);

  ws.emitJson({
    type: "response.function_call_arguments.done",
    call_id: "call_rm",
    name: "desktop_type",
    arguments: JSON.stringify({ text: "rm -rf /" }),
  });
  await waitFor(
    () => ws.sentJson().some((event) => event.type === "conversation.item.create" && event.item?.type === "function_call_output" && event.item?.call_id === "call_rm"),
    "openai blocked tool result",
  );
  assert.equal(approvalPrompts, 1);
  assert.equal(calls.length, 1, "blocked consequential tool made zero driver calls");
  const blockedOutput = ws.sentJson().find((event) => event.item?.call_id === "call_rm");
  assert.match(blockedOutput.item.output, /"blocked":\s*true/);
  assert.match(blockedOutput.item.output, /policy_blocked/);

  gateway.stopAll("test_end");
  assert.equal(ws.closed?.code, 1000);
});

test("gemini-live fake websocket: setup, audio/frame/steering, tool call routing and block", async (t) => {
  FakeWebSocket.reset();
  const ledger = makeLedger(t);
  const { audio } = createFakeAudio();
  const { driver, calls } = makeDriver();
  const desktopTools = createDesktopToolHandler({ driver, sessionId: "gemini-session" });
  const policyEngine = createPolicyEngine({ strictness: "standard", mode: "container" });
  let approvalPrompts = 0;

  const gateway = createVoiceGateway({
    mode: "container",
    ledger,
    policyEngine,
    desktopTools,
    audioFactory: () => audio,
    providerFactories: {
      "gemini-live": (ctx) => createGeminiLiveProvider({
        ...ctx,
        createWebSocket: (url) => new FakeWebSocket(url),
      }),
    },
    onApprovalNeeded: async () => {
      approvalPrompts += 1;
      return false;
    },
  });

  const startPromise = gateway.startSession({
    sessionId: "gemini-session",
    config: {
      provider: "gemini-live",
      inputMode: "push_to_talk",
      cloudConsent: true,
      apiKey: "test-gemini-key",
    },
  });
  const ws = FakeWebSocket.last();
  assert.ok(ws);
  assert.match(ws.url, /generativelanguage\.googleapis\.com\/ws/);
  assert.match(ws.url, /key=test-gemini-key/);
  ws.open();
  const session = await startPromise;
  assert.equal(session.active, true);

  const firstSent = ws.sentJson();
  assert.ok(firstSent[0].setup);
  assert.match(firstSent[0].setup.model, /^models\//);
  assert.deepEqual(firstSent[0].setup.generationConfig.responseModalities, ["AUDIO"]);

  session.provider.sendAudio(Buffer.from([9, 8, 7]));
  session.pushFrame({ data: "BBBB", mimeType: "image/jpeg" });
  await session.injectSteering("steer left");
  const afterSends = ws.sentJson();
  assert.ok(afterSends.some((event) => event.realtimeInput?.mediaChunks?.[0]?.data === "CQgH"));
  assert.ok(afterSends.some((event) => event.realtimeInput?.mediaChunks?.[0]?.data === "BBBB"
    && event.realtimeInput.mediaChunks[0].mimeType === "image/jpeg"));
  assert.ok(afterSends.some((event) => event.clientContent?.turns?.[0]?.parts?.[0]?.text === "steer left"));

  ws.emitJson({
    toolCall: {
      functionCalls: [{ id: "g-safe", name: "desktop_click", args: { x: 12, y: 13 } }],
    },
  });
  await waitFor(
    () => ws.sentJson().some((event) => event.toolResponse?.functionResponses?.[0]?.id === "g-safe"),
    "gemini safe tool result",
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "click");
  assert.equal(calls[0].params.x, 12);
  const safeResponse = ws.sentJson().find((event) => event.toolResponse?.functionResponses?.[0]?.id === "g-safe");
  assert.equal(safeResponse.toolResponse.functionResponses[0].name, "desktop_click");
  assert.match(JSON.stringify(safeResponse.toolResponse.functionResponses[0].response), /\\"ok\\":\s*true/);

  ws.emitJson({
    toolCall: {
      functionCalls: [{ id: "g-blocked", name: "desktop_type", args: { text: "rm -rf /" } }],
    },
  });
  await waitFor(
    () => ws.sentJson().some((event) => event.toolResponse?.functionResponses?.[0]?.id === "g-blocked"),
    "gemini blocked tool result",
  );
  assert.equal(approvalPrompts, 1);
  assert.equal(calls.length, 1, "blocked consequential tool made zero driver calls");
  const blockedResponse = ws.sentJson().find((event) => event.toolResponse?.functionResponses?.[0]?.id === "g-blocked");
  assert.match(JSON.stringify(blockedResponse.toolResponse.functionResponses[0].response), /"blocked":\s*true/);

  gateway.stopAll("test_end");
  assert.equal(ws.closed?.code, 1000);
});

test("barge-in stops TTS immediately and cancels provider response", async (t) => {
  FakeWebSocket.reset();
  const ledger = makeLedger(t);
  const { audio, events } = createFakeAudio();
  const { driver } = makeDriver();
  const desktopTools = createDesktopToolHandler({ driver, sessionId: "barge-openai" });
  const bargeReasons = [];
  let stopOrder = [];

  const gateway = createVoiceGateway({
    mode: "container",
    ledger,
    policyEngine: createPolicyEngine({ strictness: "standard", mode: "container" }),
    desktopTools,
    audioFactory: () => audio,
    onBargeIn: (reason) => bargeReasons.push(reason),
    providerFactories: {
      "openai-realtime": (ctx) => createOpenAIRealtimeProvider({
        ...ctx,
        createWebSocket: (url, protocols) => new FakeWebSocket(url, protocols),
      }),
    },
  });

  const startPromise = gateway.startSession({
    sessionId: "barge-openai",
    config: {
      provider: "openai-realtime",
      inputMode: "push_to_talk",
      cloudConsent: true,
      apiKey: "sk-test-key",
    },
  });
  const ws = FakeWebSocket.last();
  const originalStopTts = audio.stopTts;
  audio.stopTts = () => {
    stopOrder.push("stopTts");
    return originalStopTts();
  };
  const originalSend = ws.send.bind(ws);
  ws.send = (data) => {
    try {
      const parsed = JSON.parse(data);
      if (parsed.type === "response.cancel") stopOrder.push("response.cancel");
    } catch { /* ignore */ }
    return originalSend(data);
  };
  ws.open();
  await startPromise;

  ws.emitJson({ type: "response.audio.delta", delta: Buffer.from([1, 2, 3, 4]).toString("base64") });
  assert.equal(audio.speaking, true);
  assert.ok(audio.activeHandles.includes("tts"));
  assert.equal(events.ttsStarts, 1);

  const triggered = gateway.handleHumanActivity("physical_input");
  assert.equal(triggered, 1);
  assert.equal(audio.speaking, false);
  assert.equal(events.ttsStops, 1);
  assert.deepEqual(stopOrder.slice(0, 2), ["stopTts", "response.cancel"]);
  assert.ok(ws.sentJson().some((event) => event.type === "response.cancel"));
  assert.deepEqual(bargeReasons, ["physical_input"]);

  // Human speech detected by provider also triggers barge-in.
  ws.emitJson({ type: "response.audio.delta", delta: Buffer.from([5, 6]).toString("base64") });
  assert.equal(audio.speaking, true);
  ws.emitJson({ type: "input_audio_buffer.speech_started" });
  assert.equal(audio.speaking, false);
  assert.equal(events.ttsStops, 2);
  assert.deepEqual(bargeReasons, ["physical_input", "human_speech"]);

  // Gemini serverContent.interrupted triggers cancellation as well.
  FakeWebSocket.reset();
  const geminiGateway = createVoiceGateway({
    mode: "container",
    ledger,
    policyEngine: createPolicyEngine({ strictness: "standard", mode: "container" }),
    desktopTools,
    audioFactory: () => {
      const { audio: nextAudio } = createFakeAudio();
      return nextAudio;
    },
    providerFactories: {
      "gemini-live": (ctx) => createGeminiLiveProvider({
        ...ctx,
        createWebSocket: (url) => new FakeWebSocket(url),
      }),
    },
  });
  const geminiStart = geminiGateway.startSession({
    sessionId: "barge-gemini",
    config: {
      provider: "gemini-live",
      inputMode: "push_to_talk",
      cloudConsent: true,
      apiKey: "test-key",
    },
  });
  const geminiWs = FakeWebSocket.last();
  geminiWs.open();
  const geminiSession = await geminiStart;
  geminiSession.provider.cancelResponse();
  assert.ok(geminiWs.sentJson().some((event) => event.clientContent?.turnComplete === true));
  geminiWs.emitJson({ serverContent: { interrupted: true } });
  assert.equal(geminiSession.active, true);
  assert.ok(geminiWs.sentJson().filter((event) => event.clientContent?.turnComplete === true).length >= 2);
  geminiGateway.stopAll("done");
  gateway.stopAll("done");
});

test("abrupt provider disconnect immediately releases microphone, audio handles and ledger resources", async (t) => {
  FakeWebSocket.reset();
  const ledger = makeLedger(t);
  const { audio, events } = createFakeAudio();
  const { driver } = makeDriver();
  const desktopTools = createDesktopToolHandler({ driver, sessionId: "drop-session" });
  const statuses = [];

  const gateway = createVoiceGateway({
    mode: "container",
    ledger,
    policyEngine: createPolicyEngine({ strictness: "standard", mode: "container" }),
    desktopTools,
    audioFactory: () => audio,
    onStatusChange: (status) => statuses.push(status),
    providerFactories: {
      "openai-realtime": (ctx) => createOpenAIRealtimeProvider({
        ...ctx,
        createWebSocket: (url, protocols) => new FakeWebSocket(url, protocols),
      }),
    },
  });

  const startPromise = gateway.startSession({
    sessionId: "drop-session",
    config: {
      provider: "openai-realtime",
      inputMode: "push_to_talk",
      cloudConsent: true,
      apiKey: "sk-test-key",
      monitorDesktopAudio: true,
    },
  });
  const ws = FakeWebSocket.last();
  ws.open();
  const session = await startPromise;
  session.setPushToTalk(true);
  ws.emitJson({ type: "response.audio.delta", delta: Buffer.from([7, 7]).toString("base64") });
  assert.equal(audio.capturing, true);
  assert.equal(audio.monitoring, true);
  assert.equal(audio.speaking, true);
  assert.ok(ledger.read("drop-session").voice.resources.includes("mic"));
  assert.ok(ledger.read("drop-session").voice.resources.includes("monitor"));
  assert.ok(ledger.read("drop-session").voice.resources.includes("tts"));

  ws.abruptClose(1006, "socket died");

  assert.equal(audio.capturing, false, "microphone released immediately");
  assert.equal(audio.monitoring, false);
  assert.equal(audio.speaking, false);
  assert.deepEqual(audio.activeHandles, []);
  assert.equal(events.micStops, 1);
  assert.equal(events.monitorStops, 1);
  assert.equal(events.ttsStops, 1);
  assert.equal(session.active, false);
  assert.equal(session.status().status, "stopped");
  assert.equal(session.status().stopReason, "provider_disconnect");

  const record = ledger.read("drop-session");
  assert.equal(record.voice.active, false);
  assert.deepEqual(record.voice.resources, []);
  assert.equal(record.voice.stopReason, "provider_disconnect");
  assert.equal(gateway.getSession("drop-session"), null);
  assert.equal(gateway.status().activeCount, 0);
  assert.ok(statuses.some((entry) => entry.status === "stopped"));
});

test("gateway injectSteering and stopSession clean up active sessions", async (t) => {
  const ledger = makeLedger(t);
  const { audio } = createFakeAudio();
  const sentTexts = [];
  const fakeProvider = {
    name: "local",
    provider: "local",
    async connect() {},
    disconnect() {},
    sendText(text) { sentTexts.push(text); return true; },
    sendFrame() {},
    sendAudio() {},
    sendToolResult() {},
    cancelResponse() {},
    on() { return () => {}; },
  };
  const gateway = createVoiceGateway({
    mode: "container",
    ledger,
    audioFactory: () => audio,
    providerFactories: { local: () => fakeProvider },
  });
  const session = await gateway.startSession({
    sessionId: "gateway-steer",
    config: { provider: "local", inputMode: "push_to_talk" },
  });
  assert.equal(gateway.injectSteering("gateway-steer", "go back one step"), true);
  assert.deepEqual(sentTexts, ["go back one step"]);
  assert.equal(gateway.status().activeCount, 1);
  const stopped = gateway.stopSession("gateway-steer", "viewer_stop");
  assert.equal(stopped.status, "stopped");
  assert.equal(gateway.getSession("gateway-steer"), null);
  assert.equal(session.active, false);
  assert.equal(audio.capturing, false);
  assert.equal(ledger.read("gateway-steer").voice.active, false);
  assert.deepEqual(ledger.read("gateway-steer").voice.resources, []);
  assert.equal(gateway.injectSteering("gateway-steer", "ignored"), false);
});
