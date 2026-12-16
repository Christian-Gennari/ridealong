// Voice tool bridge: routes realtime voice provider function calls through the
// exact same policy engine and desktop tool handler as MCP tool calls.
import { createPolicyEngine } from "../shared/policy.mjs";
import { ensureVoiceRecord, updateVoiceLedger } from "./ledger-state.mjs";
import { parseJsonObject } from "./providers/transport.mjs";

const ALLOW_ANSWERS = new Set(["allow", "allowed", "approve", "approved", "yes", "true", "allow_session", "allow-session"]);

function normalizeApprovalAnswer(answer) {
  if (answer === true) return { allowed: true, scope: "ttl" };
  if (answer === false || answer === null || answer === undefined) return { allowed: false, scope: "ttl" };
  if (typeof answer === "string") {
    const value = answer.trim().toLowerCase();
    if (value === "allow_session" || value === "allow-session" || value === "session") {
      return { allowed: true, scope: "session" };
    }
    if (ALLOW_ANSWERS.has(value)) return { allowed: true, scope: "ttl" };
    if (value === "timeout") return { allowed: false, scope: "ttl", timeout: true };
    return { allowed: false, scope: "ttl", blocked: true };
  }
  if (typeof answer === "object") {
    const raw = answer.decision ?? answer.answer ?? answer.result ?? (answer.approved === true ? "allow" : answer.ok === true ? "allow" : "");
    const value = String(raw || "").trim().toLowerCase();
    if (value === "allow_session" || value === "allow-session" || value === "session") {
      return { allowed: true, scope: "session" };
    }
    if (ALLOW_ANSWERS.has(value) || answer.approved === true || answer.allow === true || answer.ok === true) {
      return { allowed: true, scope: "ttl" };
    }
    if (value === "timeout") return { allowed: false, scope: "ttl", timeout: true };
    return { allowed: false, scope: "ttl", blocked: true };
  }
  return { allowed: false, scope: "ttl", blocked: true };
}

function normalizeCall(callOrName, maybeArgs, maybeCallId) {
  if (typeof callOrName === "string") {
    return {
      id: typeof maybeCallId === "string" ? maybeCallId : "",
      callId: typeof maybeCallId === "string" ? maybeCallId : "",
      name: callOrName,
      arguments: parseJsonObject(maybeArgs),
    };
  }
  const call = callOrName && typeof callOrName === "object" ? callOrName : {};
  const name = typeof call.name === "string" ? call.name : typeof call.tool === "string" ? call.tool : "";
  return {
    id: call.id ?? call.callId ?? "",
    callId: call.callId ?? call.id ?? "",
    name,
    arguments: parseJsonObject(call.arguments ?? call.args ?? {}),
  };
}

export function createVoiceToolBridge({
  sessionId,
  desktopTools,
  policyEngine,
  ledger,
  onApprovalNeeded,
  getLeaseToken,
  mode = "container",
  logger,
} = {}) {
  const policy = policyEngine || createPolicyEngine({ mode });
  const maxToolLog = 200;

  const recordToolCall = (entry) => {
    if (!ledger) return;
    updateVoiceLedger(ledger, sessionId, (draft) => {
      const voice = ensureVoiceRecord(draft, sessionId);
      voice.toolCalls.push(entry);
      if (voice.toolCalls.length > maxToolLog) {
        voice.toolCalls.splice(0, voice.toolCalls.length - maxToolLog);
      }
      voice.lastToolCall = entry;
      voice.updatedAt = Date.now();
      return draft;
    }, logger);
  };

  function resolveDesktopHandler() {
    if (typeof desktopTools === "function") return (name, args, opts) => desktopTools(name, args, opts);
    if (desktopTools && typeof desktopTools === "object") {
      if (typeof desktopTools.handleToolCall === "function") {
        return (name, args, opts) => desktopTools.handleToolCall(name, args, opts);
      }
      if (typeof desktopTools.handle === "function") return (name, args, opts) => desktopTools.handle(name, args, opts);
      if (typeof desktopTools.call === "function") return (name, args, opts) => desktopTools.call(name, args, opts);
      if (typeof desktopTools.execute === "function") return (name, args, opts) => desktopTools.execute(name, args, opts);
    }
    return null;
  }

  const handler = resolveDesktopHandler();

  const refusal = ({ call, decision, error, policyResult = null }) => {
    const entry = {
      at: Date.now(),
      callId: call.callId || call.id || "",
      tool: call.name,
      decision,
      ok: false,
      error,
      ...(policyResult ? {
        policyDecision: policyResult.decision,
        classes: policyResult.classes || [],
        primaryClass: policyResult.primaryClass || null,
        reason: policyResult.reason || "",
      } : {}),
    };
    recordToolCall(entry);
    return {
      ok: false,
      decision,
      tool: call.name,
      callId: call.callId || call.id || "",
      result: null,
      error,
      policy: policyResult,
    };
  };

  async function handleToolCall(callOrName, maybeArgs, maybeOptions = {}) {
    const call = normalizeCall(callOrName, maybeArgs, maybeOptions?.callId);
    if (!call.name) {
      return refusal({ call, decision: "error", error: "Voice tool call is missing a tool name." });
    }
    const args = call.arguments && typeof call.arguments === "object" ? call.arguments : {};
    const callArgs = args.sessionId ? args : { ...args, sessionId };

    let evaluation;
    try {
      evaluation = await policy.evaluate({
        sessionId,
        tool: call.name,
        args: callArgs,
        app: callArgs.app,
        executable: callArgs.executable,
        windowTitle: typeof callArgs.windowTitle === "string" ? callArgs.windowTitle : "",
        url: typeof callArgs.url === "string" ? callArgs.url : "",
        mode,
        tutoring: maybeOptions?.tutoring === true,
      });
    } catch (err) {
      return refusal({
        call,
        decision: "error",
        error: `policy_error: ${err?.message || String(err)}`,
      });
    }

    if (!evaluation || evaluation.decision === "deny") {
      const error = `policy_denied: ${evaluation?.reason || "Denied by policy."}`;
      return refusal({ call, decision: "deny", error, policyResult: evaluation });
    }

    if (evaluation.decision === "pause") {
      if (typeof onApprovalNeeded !== "function") {
        return refusal({
          call,
          decision: "pause",
          error: `policy_blocked: Approval required: ${evaluation.reason || "approval needed."}`,
          policyResult: evaluation,
        });
      }
      let answer;
      try {
        answer = await onApprovalNeeded({
          sessionId,
          tool: call.name,
          name: call.name,
          callId: call.callId || call.id || "",
          args: callArgs,
          evaluation,
          policy: evaluation,
          reason: evaluation.reason || "",
          classes: evaluation.classes || [],
          primaryClass: evaluation.primaryClass || null,
        });
      } catch (err) {
        return refusal({
          call,
          decision: "pause",
          error: `policy_blocked: Approval prompt failed: ${err?.message || String(err)}`,
          policyResult: evaluation,
        });
      }
      const approval = normalizeApprovalAnswer(answer);
      if (!approval.allowed) {
        const error = approval.timeout
          ? "policy_timeout: Nobody approved this action in time."
          : `policy_blocked: The human blocked this action (${evaluation.primaryClass || "policy"}).`;
        return refusal({ call, decision: "pause", error, policyResult: evaluation });
      }
      if (typeof policy.recordApproval === "function" && evaluation.signature) {
        try {
          policy.recordApproval({
            sessionId,
            signature: evaluation.signature,
            scope: approval.scope,
          });
        } catch { /* approval cache failure should not bypass policy */ }
      }
    }

    if (!handler) {
      return refusal({
        call,
        decision: "error",
        error: "desktop_tools_unavailable: No desktop tool handler is configured for voice calls.",
        policyResult: evaluation,
      });
    }

    let leaseToken;
    if (typeof getLeaseToken === "function") {
      try {
        leaseToken = await getLeaseToken();
      } catch {
        leaseToken = undefined;
      }
    }
    try {
      const result = await handler(call.name, callArgs, {
        sessionId,
        leaseToken,
        source: "voice",
      });
      const entry = {
        at: Date.now(),
        callId: call.callId || call.id || "",
        tool: call.name,
        decision: "allow",
        ok: true,
        policyDecision: evaluation?.decision || "allow",
        classes: evaluation?.classes || [],
        primaryClass: evaluation?.primaryClass || null,
        reason: evaluation?.reason || "",
      };
      recordToolCall(entry);
      return {
        ok: true,
        decision: "allow",
        tool: call.name,
        callId: call.callId || call.id || "",
        result: result === undefined ? null : result,
        error: null,
        policy: evaluation,
      };
    } catch (err) {
      const error = err?.message || String(err);
      const entry = {
        at: Date.now(),
        callId: call.callId || call.id || "",
        tool: call.name,
        decision: "allow",
        ok: false,
        policyDecision: evaluation?.decision || "allow",
        classes: evaluation?.classes || [],
        primaryClass: evaluation?.primaryClass || null,
        reason: evaluation?.reason || "",
        error,
      };
      recordToolCall(entry);
      return {
        ok: false,
        decision: "error",
        tool: call.name,
        callId: call.callId || call.id || "",
        result: null,
        error,
        policy: evaluation,
      };
    }
  }

  /**
   * Convert a bridge outcome into the payload sent back to the realtime provider.
   */
  function toolResultPayload(outcome) {
    if (!outcome) return { ok: false, error: "No tool result." };
    if (outcome.ok) return outcome.result ?? { ok: true };
    return {
      ok: false,
      blocked: outcome.decision === "deny" || outcome.decision === "pause",
      decision: outcome.decision,
      error: outcome.error || "Tool call refused.",
    };
  }

  return {
    sessionId,
    mode,
    policyEngine: policy,
    handleToolCall,
    executeToolCall: handleToolCall,
    execute: handleToolCall,
    handle: handleToolCall,
    toolResultPayload,
    get tools() {
      return desktopTools && Array.isArray(desktopTools.tools) ? desktopTools.tools : [];
    },
  };
}
