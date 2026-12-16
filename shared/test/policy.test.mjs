// Shared consequential-action policy engine tests.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ACTION_CLASSES,
  POLICY_TIERS,
  TIER_PAUSED_CLASSES,
  isValidStrictness,
  classifyAction,
  createPolicyEngine,
} from "../policy.mjs";

const TUTORING_REASON = "Tutoring mode blocks mutating input; use desktop_annotate or desktop_explain instead.";

const benignClick = (extra = {}) => ({
  tool: "desktop_click",
  args: { x: 10, y: 10 },
  app: "Calculator",
  windowTitle: "Calculator",
  elementRole: "push button",
  elementLabel: "OK",
  mode: "container",
  isMutating: true,
  ...extra,
});

const sendClick = (extra = {}) => ({
  tool: "desktop_click",
  app: "Thunderbird",
  windowTitle: "Compose",
  elementRole: "push button",
  elementLabel: "Send",
  isMutating: true,
  ...extra,
});

const deleteContext = (extra = {}) => ({
  tool: "desktop_type",
  args: { command: "rm notes.txt" },
  app: "Terminal",
  windowTitle: "Terminal",
  isMutating: true,
  ...extra,
});

const packageContext = (extra = {}) => ({
  tool: "desktop_type",
  args: { command: "apt install jq" },
  app: "Terminal",
  windowTitle: "Terminal",
  isMutating: true,
  ...extra,
});

const privilegedContext = (extra = {}) => ({
  tool: "desktop_type",
  args: { command: "sudo systemctl restart nginx" },
  app: "Terminal",
  windowTitle: "Terminal",
  isMutating: true,
  ...extra,
});

const purchaseContext = (extra = {}) => ({
  tool: "desktop_click",
  app: "Firefox",
  windowTitle: "Shop",
  url: "https://shop.example/checkout",
  elementRole: "push button",
  elementLabel: "Buy now",
  isMutating: true,
  ...extra,
});

const paymentContext = (extra = {}) => ({
  tool: "desktop_type",
  args: { text: "4111 1111 1111 1111" },
  app: "Firefox",
  windowTitle: "Payment",
  elementRole: "text",
  elementLabel: "Card number",
  isMutating: true,
  ...extra,
});

const destructiveContext = (extra = {}) => ({
  tool: "desktop_type",
  args: { command: "rm -rf /" },
  app: "Terminal",
  windowTitle: "Terminal",
  isMutating: true,
  ...extra,
});

const accountContext = (extra = {}) => ({
  tool: "desktop_type",
  args: { text: "hunter2" },
  app: "Firefox",
  windowTitle: "Sign in",
  elementRole: "password text",
  elementLabel: "Password",
  isMutating: true,
  ...extra,
});

const overwriteContext = (extra = {}) => ({
  tool: "desktop_type",
  args: { command: "echo hi > report.txt" },
  app: "Terminal",
  windowTitle: "Terminal",
  isMutating: true,
  ...extra,
});

const clipboardContext = (extra = {}) => ({
  tool: "desktop_clipboard",
  args: { action: "get" },
  app: "Calculator",
  windowTitle: "Calculator",
  isMutating: true,
  ...extra,
});

const hostEscalationContext = (extra = {}) => ({
  tool: "desktop_launch",
  args: { app: "gnome-terminal", executable: "/usr/bin/gnome-terminal" },
  mode: "host",
  isMutating: true,
  ...extra,
});

test("exports all 11 action classes, three tiers and tier pause sets", () => {
  assert.deepEqual(ACTION_CLASSES, [
    "filesystem_delete",
    "filesystem_overwrite",
    "send_external",
    "purchase",
    "payment",
    "account_or_security",
    "privileged_command",
    "destructive_command",
    "package_install",
    "clipboard_exfil",
    "host_escalation",
  ]);
  assert.equal(ACTION_CLASSES.length, 11);
  assert.equal(new Set(ACTION_CLASSES).size, 11);

  assert.deepEqual(POLICY_TIERS, { OFF: "off", STANDARD: "standard", CAREFUL: "careful", STRICT: "strict" });
  for (const tier of ["off", "standard", "careful", "strict"]) {
    assert.equal(isValidStrictness(tier), true);
  }
  for (const bad of ["", "Standard", "loose", null, undefined, 3]) {
    assert.equal(isValidStrictness(bad), false);
  }

  assert.deepEqual([...TIER_PAUSED_CLASSES.off], []);
  assert.deepEqual(
    [...TIER_PAUSED_CLASSES.standard].sort(),
    ["account_or_security", "destructive_command", "host_escalation", "payment", "purchase"],
  );
  assert.deepEqual(
    [...TIER_PAUSED_CLASSES.careful].sort(),
    [
      "account_or_security",
      "destructive_command",
      "filesystem_delete",
      "host_escalation",
      "package_install",
      "payment",
      "privileged_command",
      "purchase",
      "send_external",
    ],
  );
  for (const actionClass of ACTION_CLASSES) {
    assert.equal(TIER_PAUSED_CLASSES.strict.has(actionClass), true, `strict should pause ${actionClass}`);
    assert.equal(TIER_PAUSED_CLASSES.careful.has(actionClass), actionClass !== "filesystem_overwrite" && actionClass !== "clipboard_exfil");
  }
  assert.equal(TIER_PAUSED_CLASSES.strict.has("desktop_launch"), true);
  assert.equal(TIER_PAUSED_CLASSES.strict.has("host_mutating"), true);
});

test("classifies all 11 action classes from tool, args, window, URL and element signals", () => {
  const cases = [
    ["filesystem_delete", deleteContext(), ["filesystem_delete"]],
    ["filesystem_delete file manager button", {
      tool: "desktop_click",
      app: "Nautilus",
      windowTitle: "Files",
      elementRole: "push button",
      elementLabel: "Move to trash",
      isMutating: true,
    }, ["filesystem_delete"]],
    ["filesystem_overwrite redirection", overwriteContext(), ["filesystem_overwrite"]],
    ["filesystem_overwrite explicit flag", {
      tool: "desktop_key",
      args: { key: "ctrl+s", overwrite: true },
      windowTitle: "Save As",
      elementLabel: "Replace file",
      isMutating: true,
    }, ["filesystem_overwrite"]],
    ["send_external send button", sendClick(), ["send_external"]],
    ["send_external tool action", {
      tool: "send_email",
      args: { to: "person@example.com", subject: "Hi", body: "Hello" },
      isMutating: true,
    }, ["send_external"]],
    ["send_external submit form", {
      tool: "browser_click",
      url: "https://forum.example/new",
      elementRole: "button",
      elementLabel: "Post reply",
      isMutating: true,
    }, ["send_external"]],
    ["purchase buy now", purchaseContext(), ["purchase"]],
    ["purchase place order", {
      tool: "desktop_click",
      app: "Store",
      windowTitle: "Order",
      elementLabel: "Place order",
      isMutating: true,
    }, ["purchase"]],
    ["payment card number", paymentContext(), ["payment"]],
    ["payment pay button", {
      tool: "desktop_click",
      app: "Bank",
      windowTitle: "Transfer",
      elementLabel: "Pay now",
      isMutating: true,
    }, ["payment"]],
    ["account_or_security password", accountContext(), ["account_or_security"]],
    ["account_or_security ssh keys", {
      tool: "desktop_click",
      app: "Settings",
      windowTitle: "SSH Keys",
      elementLabel: "Generate SSH key",
      isMutating: true,
    }, ["account_or_security"]],
    ["account_or_security security URL", {
      tool: "browser_click",
      url: "https://accounts.example/settings/security",
      app: "Brave",
      windowTitle: "Security settings",
      elementLabel: "Enable 2FA",
      isMutating: true,
    }, ["account_or_security"]],
    ["privileged_command sudo", privilegedContext(), ["privileged_command"]],
    ["privileged_command systemctl", {
      tool: "desktop_type",
      args: { command: "systemctl enable nginx" },
      windowTitle: "Terminal",
      isMutating: true,
    }, ["privileged_command"]],
    ["privileged_command chmod system dir", {
      tool: "desktop_type",
      args: { command: "chmod 755 /usr/bin/local-tool" },
      windowTitle: "Terminal",
      isMutating: true,
    }, ["privileged_command"]],
    ["destructive_command rm -rf", destructiveContext(), ["destructive_command", "filesystem_delete"]],
    ["destructive_command dd", {
      tool: "desktop_type",
      args: { command: "dd if=/dev/zero of=/dev/sda bs=1M" },
      windowTitle: "Terminal",
      isMutating: true,
    }, ["destructive_command"]],
    ["destructive_command mkfs", {
      tool: "desktop_type",
      args: { command: "mkfs.ext4 /dev/sdb1" },
      windowTitle: "Terminal",
      isMutating: true,
    }, ["destructive_command"]],
    ["destructive_command wipefs", {
      tool: "desktop_type",
      args: { command: "wipefs -a /dev/sdc" },
      windowTitle: "Terminal",
      isMutating: true,
    }, ["destructive_command"]],
    ["package_install apt", packageContext(), ["package_install"]],
    ["package_install npm global", {
      tool: "desktop_type",
      args: { command: "npm install -g typescript" },
      windowTitle: "Terminal",
      isMutating: true,
    }, ["package_install"]],
    ["package_install pip", {
      tool: "desktop_type",
      args: { command: "pip install requests" },
      windowTitle: "Terminal",
      isMutating: true,
    }, ["package_install"]],
    ["package_install flatpak", {
      tool: "desktop_type",
      args: { command: "flatpak install flathub org.gimp.GIMP" },
      windowTitle: "Terminal",
      isMutating: true,
    }, ["package_install"]],
    ["clipboard_exfil clipboard read", clipboardContext(), ["clipboard_exfil"]],
    ["clipboard_exfil private key text", {
      tool: "desktop_clipboard",
      args: { action: "set", text: "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----" },
      isMutating: true,
    }, ["clipboard_exfil"]],
    ["clipboard_exfil token typed", {
      tool: "desktop_type",
      args: { text: "Authorization: Bearer ghp_abcdefghijklmnopqrstuvwxyz0123456789" },
      windowTitle: "Editor",
      isMutating: true,
    }, ["clipboard_exfil"]],
    ["clipboard_exfil large text", {
      tool: "desktop_type",
      args: { text: "x".repeat(3000) },
      windowTitle: "Editor",
      isMutating: true,
    }, ["clipboard_exfil"]],
    ["clipboard_exfil paste chord", {
      tool: "desktop_key",
      args: { key: "ctrl+v" },
      windowTitle: "Browser",
      isMutating: true,
    }, ["clipboard_exfil"]],
    ["host_escalation terminal launch", hostEscalationContext(), ["host_escalation"]],
    ["host_escalation sudoers edit", {
      tool: "desktop_type",
      args: { command: "echo 'dev ALL=(ALL) NOPASSWD:ALL' | sudo tee /etc/sudoers.d/dev" },
      mode: "host",
      windowTitle: "Terminal",
      isMutating: true,
    }, ["host_escalation", "privileged_command", "filesystem_overwrite"]],
    ["host_escalation systemd unit", {
      tool: "desktop_type",
      args: { command: "cp ridealong.service /etc/systemd/system/ridealong.service" },
      mode: "host",
      windowTitle: "Terminal",
      isMutating: true,
    }, ["host_escalation"]],
    ["host_escalation udev rule", {
      tool: "desktop_type",
      args: { command: "udevadm control --reload-rules" },
      mode: "host",
      windowTitle: "Terminal",
      isMutating: true,
    }, ["host_escalation"]],
  ];

  for (const [label, context, expected] of cases) {
    const result = classifyAction(context);
    for (const cls of expected) {
      assert.ok(result.classes.includes(cls), `${label}: expected ${cls} in ${JSON.stringify(result.classes)}`);
    }
    assert.ok(result.matchedSignals.length > 0, `${label}: expected matched signals`);
    assert.equal(typeof result.signature, "string");
    assert.ok(result.signature.length > 0);
  }

  // Non-consequential benign input stays unclassified.
  const benign = classifyAction(benignClick());
  assert.deepEqual(benign.classes, []);
  assert.equal(benign.matchedSignals.length, 0);

  // Signature is stable for identical contexts and differs across action classes/apps.
  const a = classifyAction(purchaseContext());
  const b = classifyAction(purchaseContext());
  assert.equal(a.signature, b.signature);
  assert.notEqual(a.signature, classifyAction(sendClick()).signature);
  assert.notEqual(a.signature, classifyAction(paymentContext()).signature);
});

test("tier differentiation: standard, careful and strict pause sets", async () => {
  const standard = createPolicyEngine({ strictness: "standard" });
  const careful = createPolicyEngine({ strictness: "careful" });
  const strict = createPolicyEngine({ strictness: "strict" });

  // Standard allows external sends, file deletes, package installs and privileged commands.
  assert.equal((await standard.evaluate(sendClick())).decision, "allow");
  assert.equal((await standard.evaluate(deleteContext())).decision, "allow");
  assert.equal((await standard.evaluate(packageContext())).decision, "allow");
  assert.equal((await standard.evaluate(privilegedContext())).decision, "allow");
  assert.equal((await standard.evaluate(overwriteContext())).decision, "allow");
  // Standard pauses high-risk classes.
  assert.equal((await standard.evaluate(purchaseContext())).decision, "pause");
  assert.equal((await standard.evaluate(paymentContext())).decision, "pause");
  assert.equal((await standard.evaluate(destructiveContext())).decision, "pause");
  assert.equal((await standard.evaluate(accountContext())).decision, "pause");
  assert.equal((await standard.evaluate(hostEscalationContext())).decision, "pause");
  // Standard does not pause host-mode clicks unless an action class matches.
  const hostBenign = benignClick({ mode: "host" });
  assert.equal((await standard.evaluate(hostBenign)).decision, "allow");

  // Careful pauses send_external, filesystem_delete, package_install and privileged_command.
  assert.equal((await careful.evaluate(sendClick())).decision, "pause");
  assert.equal((await careful.evaluate(deleteContext())).decision, "pause");
  assert.equal((await careful.evaluate(packageContext())).decision, "pause");
  assert.equal((await careful.evaluate(privilegedContext())).decision, "pause");
  assert.equal((await careful.evaluate(overwriteContext())).decision, "allow");
  assert.equal((await careful.evaluate(clipboardContext())).decision, "allow");
  assert.equal((await careful.evaluate(hostBenign)).decision, "allow");
  assert.equal((await careful.evaluate(purchaseContext())).decision, "pause");

  // Strict pauses overwrite, clipboard and all host-mode mutating actions.
  assert.equal((await strict.evaluate(overwriteContext())).decision, "pause");
  assert.equal((await strict.evaluate(clipboardContext({ tool: "desktop_type", args: { text: "x".repeat(3000) } }))).decision, "pause");
  assert.equal((await strict.evaluate(benignClick())).decision, "allow");
  assert.equal((await strict.evaluate(hostBenign)).decision, "pause");
  const strictHost = await strict.evaluate(hostBenign);
  assert.ok(strictHost.reason.includes("click or type on your computer"));

  // Strict pauses broad desktop_launch even when no specific action class matches.
  const launchCalc = {
    tool: "desktop_launch",
    args: { app: "org.gnome.Calculator", executable: "/usr/bin/gnome-calculator" },
    mode: "container",
    isMutating: true,
  };
  const strictLaunch = await strict.evaluate(launchCalc);
  assert.equal(strictLaunch.decision, "pause");
  assert.ok(strictLaunch.reason.includes("open an app"));
  assert.equal((await standard.evaluate(launchCalc)).decision, "allow");
  assert.equal((await careful.evaluate(launchCalc)).decision, "allow");

  // Strict also pauses all 11 action classes, including ones low tiers allow.
  for (const ctx of [sendClick(), deleteContext(), packageContext(), privilegedContext(), overwriteContext(), clipboardContext()]) {
    assert.equal((await strict.evaluate(ctx)).decision, "pause");
  }
});

test("strict host approvals are scoped per app for the session (not every click)", async () => {
  const engine = createPolicyEngine({ strictness: "strict", mode: "host" });
  const launch = await engine.evaluate({
    sessionId: "sess-host",
    tool: "desktop_launch",
    args: { app: "xfce4-terminal", args: ["--disable-server"] },
    app: "xfce4-terminal",
    mode: "host",
    isMutating: true,
  });
  assert.equal(launch.decision, "pause");
  assert.equal(launch.approvalScope, "session");
  assert.equal(launch.appScoped, true);
  assert.equal(launch.signature, "host_app|xfce4-terminal");

  const clickSameApp = await engine.evaluate({
    sessionId: "sess-host",
    tool: "desktop_click",
    args: { x: 20, y: 30 },
    app: "Xfce4-terminal",
    mode: "host",
    isMutating: true,
  });
  assert.equal(clickSameApp.decision, "pause");
  assert.equal(clickSameApp.signature, launch.signature, "click in the approved app shares the launch approval key");

  const typeSameApp = await engine.evaluate({
    sessionId: "sess-host",
    tool: "desktop_type",
    args: { text: "echo host ok" },
    app: "xfce4-terminal",
    mode: "host",
    isMutating: true,
  });
  assert.equal(typeSameApp.signature, launch.signature);

  const otherApp = await engine.evaluate({
    sessionId: "sess-host",
    tool: "desktop_click",
    args: { x: 20, y: 30 },
    app: "Calculator",
    mode: "host",
    isMutating: true,
  });
  assert.notEqual(otherApp.signature, launch.signature);

  // One allow-session approval covers subsequent ordinary actions in that app.
  engine.recordApproval({ sessionId: "sess-host", signature: launch.signature, scope: "session" });
  const cachedClick = await engine.evaluate({
    sessionId: "sess-host",
    tool: "desktop_click",
    args: { x: 20, y: 30 },
    app: "xfce4-terminal",
    mode: "host",
    isMutating: true,
  });
  assert.equal(cachedClick.decision, "allow");
  assert.equal(cachedClick.cached, true);

  // A consequential command class still pauses on its own signature.
  const destructive = await engine.evaluate({
    sessionId: "sess-host",
    tool: "desktop_type",
    args: { text: "rm -rf /" },
    app: "xfce4-terminal",
    mode: "host",
    isMutating: true,
  });
  assert.equal(destructive.decision, "pause");
  assert.notEqual(destructive.signature, launch.signature);
});

test("engine validates strictness and can switch tiers at runtime", async () => {
  assert.throws(() => createPolicyEngine({ strictness: "yolo" }), /Invalid strictness tier/);
  const engine = createPolicyEngine({ strictness: "standard" });
  assert.equal(engine.getStrictness(), "standard");
  assert.equal((await engine.evaluate(sendClick())).decision, "allow");
  assert.equal(engine.setStrictness("careful"), "careful");
  assert.equal(engine.getStrictness(), "careful");
  assert.equal((await engine.evaluate(sendClick())).decision, "pause");
  assert.throws(() => engine.setStrictness("ultra"), /Invalid strictness tier/);
  assert.equal(engine.getStrictness(), "careful");
});

test("tutoring mode blocks mutating input and allows read-only/annotation tools", async () => {
  const engine = createPolicyEngine({ strictness: "standard" });
  const denied = await engine.evaluate({
    tool: "desktop_click",
    args: { x: 1, y: 2 },
    tutoring: true,
    isMutating: true,
  });
  assert.deepEqual(denied, {
    decision: "deny",
    reason: TUTORING_REASON,
    classes: [],
    stage: 1,
  });

  // Typing and key presses are denied too, including when isMutating is inferred.
  const deniedType = await engine.evaluate({ tool: "desktop_type", args: { text: "hello" }, tutoring: true });
  assert.equal(deniedType.decision, "deny");
  assert.equal(deniedType.reason, TUTORING_REASON);
  const deniedKey = await engine.evaluate({ tool: "desktop_key", args: { key: "enter" }, tutoring: true });
  assert.equal(deniedKey.decision, "deny");

  const annotate = await engine.evaluate({ tool: "desktop_annotate", tutoring: true, isMutating: false, args: { kind: "circle" } });
  assert.equal(annotate.decision, "allow");
  const explain = await engine.evaluate({ tool: "desktop_explain", tutoring: true, isMutating: false });
  assert.equal(explain.decision, "allow");
  const screenshot = await engine.evaluate({ tool: "desktop_screenshot", tutoring: true });
  assert.equal(screenshot.decision, "allow");

  const stats = engine.getStats();
  assert.equal(stats.evaluations, 6);
  assert.equal(stats.denials, 3);
});

test("custom rules support allow override, deny override and custom class triggers", async () => {
  // Allow override on a tier that would normally pause send_external.
  const allowEngine = createPolicyEngine({
    strictness: "careful",
    customRules: [
      {
        id: "allow-compose-send",
        actionClass: "send_external",
        decision: "allow",
        tool: "desktop_click",
        app: "thunderbird",
        titlePattern: "^Compose",
      },
    ],
  });
  const allowed = await allowEngine.evaluate(sendClick());
  assert.equal(allowed.decision, "allow");
  assert.equal(allowed.stage, 1);
  assert.ok(allowed.classes.includes("send_external"));
  assert.deepEqual(allowed.matchedRules, ["allow-compose-send"]);
  assert.ok(allowed.reason.includes("allow-compose-send"));

  // Deny override on a tier that would normally allow clipboard_exfil.
  const denyEngine = createPolicyEngine({
    strictness: "standard",
    customRules: [
      {
        id: "block-private-key",
        actionClass: "clipboard_exfil",
        decision: "deny",
        argPattern: "BEGIN [A-Z ]*PRIVATE KEY",
      },
      {
        id: "would-allow",
        actionClass: "clipboard_exfil",
        decision: "allow",
        tool: "desktop_type",
      },
    ],
  });
  const denied = await denyEngine.evaluate({
    tool: "desktop_type",
    args: { text: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----" },
    windowTitle: "Editor",
    isMutating: true,
  });
  assert.equal(denied.decision, "deny");
  assert.ok(denied.reason.includes("block-private-key"));
  assert.deepEqual(denied.matchedRules.sort(), ["block-private-key", "would-allow"]);

  // Custom class trigger without an explicit decision: class added, tier decides.
  const triggerEngine = createPolicyEngine({
    strictness: "standard",
    customRules: [
      {
        id: "order-button-rule",
        actionClass: "purchase",
        tool: "desktop_click",
        elementPattern: "Complete Order",
      },
    ],
  });
  const clickCtx = {
    tool: "desktop_click",
    app: "Shop",
    windowTitle: "Cart",
    elementRole: "button",
    elementLabel: "Complete Order",
    isMutating: true,
  };
  assert.deepEqual(classifyAction(clickCtx).classes, []);
  const triggered = await triggerEngine.evaluate(clickCtx);
  assert.equal(triggered.decision, "pause");
  assert.ok(triggered.classes.includes("purchase"));
  assert.equal(triggered.primaryClass, "purchase");
  assert.deepEqual(triggered.matchedRules, ["order-button-rule"]);

  // Custom rule can also force a pause with decision: "pause".
  const forcePause = createPolicyEngine({
    strictness: "standard",
    customRules: [{ id: "pause-all-ok", actionClass: "send_external", decision: "pause", elementPattern: "OK" }],
  });
  assert.equal((await forcePause.evaluate(benignClick())).decision, "pause");
});

test("approval cache respects TTL expiry and can be extended for the session", async () => {
  let clock = 1000;
  const engine = createPolicyEngine({
    strictness: "standard",
    approvalTtlMs: 1000,
    now: () => clock,
  });
  const ctx = purchaseContext({ sessionId: "session-a" });
  const first = await engine.evaluate(ctx);
  assert.equal(first.decision, "pause");

  const recorded = engine.recordApproval({ sessionId: "session-a", signature: first.signature });
  assert.equal(recorded.scope, "ttl");
  assert.equal(recorded.expiresAt, 2000);

  const cached = await engine.evaluate(ctx);
  assert.equal(cached.decision, "allow");
  assert.equal(cached.cached, true);
  assert.equal(cached.signature, first.signature);

  // Still valid just before expiry.
  clock = 1999;
  assert.equal((await engine.evaluate(ctx)).cached, true);

  // Expired after TTL.
  clock = 2000;
  const expired = await engine.evaluate(ctx);
  assert.equal(expired.decision, "pause");
  assert.equal(expired.cached, false);

  // Another session never sees session-a's approval.
  engine.recordApproval({ sessionId: "session-a", signature: first.signature, ttlMs: 5000 });
  clock = 2001;
  assert.equal((await engine.evaluate(purchaseContext({ sessionId: "session-b" }))).decision, "pause");
  assert.equal((await engine.evaluate(ctx)).cached, true);

  // Custom ttlMs overrides default.
  const sig2 = expired.signature;
  engine.recordApproval({ sessionId: "session-a", signature: sig2, ttlMs: 100 });
  clock = 2102;
  assert.equal((await engine.evaluate(ctx)).decision, "pause");

  // Invalid approval input throws.
  assert.throws(() => engine.recordApproval({ sessionId: "session-a" }), /signature/);

  const stats = engine.getStats();
  assert.ok(stats.cachedHits >= 3);
  assert.ok(stats.evaluations >= 7);
});

test("scope: session persists beyond TTL and clearSession removes only that session", async () => {
  let clock = 10_000;
  const engine = createPolicyEngine({ strictness: "standard", approvalTtlMs: 50, now: () => clock });
  const ctxA = purchaseContext({ sessionId: "sess-1" });
  const ctxB = purchaseContext({ sessionId: "sess-2" });
  const paused = await engine.evaluate(ctxA);
  engine.recordApproval({ sessionId: "sess-1", signature: paused.signature, scope: "session", ttlMs: 1 });
  engine.recordApproval({ sessionId: "sess-2", signature: paused.signature, scope: "session" });

  clock += 10_000_000;
  const longAfter = await engine.evaluate(ctxA);
  assert.equal(longAfter.decision, "allow");
  assert.equal(longAfter.cached, true);
  assert.equal((await engine.evaluate(ctxB)).cached, true);

  assert.equal(engine.clearSession("sess-1"), 1);
  assert.equal((await engine.evaluate(ctxA)).decision, "pause");
  assert.equal((await engine.evaluate(ctxB)).cached, true);
  assert.equal(engine.clearSession("sess-1"), 0);

  engine.clearSession("sess-2");
  assert.equal((await engine.evaluate(ctxB)).decision, "pause");
});

test("stage-2 reviewer approves, escalates to pause and denies with sanitized context", async () => {
  const seen = [];
  const allowEngine = createPolicyEngine({
    strictness: "standard",
    stage2Reviewer: async (sanitized) => {
      seen.push(sanitized);
      return { decision: "allow", reason: "looks routine" };
    },
  });
  const allowed = await allowEngine.evaluate(benignClick({
    sessionId: "secret-session",
    args: { x: 5, y: 6, cookie: "session=abc", note: "hello", long: "z".repeat(2500) },
  }));
  assert.equal(allowed.decision, "allow");
  assert.equal(allowed.stage, 2);
  assert.equal(allowed.cached, false);
  assert.equal(allowed.reason, "looks routine");
  assert.equal(allowed.stage2Fallback, undefined);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].tool, "desktop_click");
  assert.equal(seen[0].windowTitle, "Calculator");
  assert.equal(seen[0].sessionId, undefined);
  assert.equal(seen[0].args.cookie, "[redacted]");
  assert.equal(seen[0].args.note, "hello");
  assert.equal(seen[0].args.long.length, 2001);
  assert.equal(allowEngine.getStats().allows, 1);

  const pauseEngine = createPolicyEngine({
    strictness: "standard",
    stage2Reviewer: async () => ({ decision: "pause", reason: "needs human check" }),
  });
  const paused = await pauseEngine.evaluate(benignClick());
  assert.equal(paused.decision, "pause");
  assert.equal(paused.stage, 2);
  assert.equal(paused.reason, "needs human check");
  assert.equal(pauseEngine.getStats().pauses, 1);

  const denyEngine = createPolicyEngine({
    strictness: "standard",
    stage2Reviewer: async () => ({ decision: "deny", reason: "exfiltration risk" }),
  });
  const denied = await denyEngine.evaluate(benignClick());
  assert.equal(denied.decision, "deny");
  assert.equal(denied.stage, 2);
  assert.equal(denied.reason, "exfiltration risk");
  assert.equal(denyEngine.getStats().denials, 1);

  // Reviewer is not invoked when stage 1 already pauses (or denies in tutoring).
  let reviewerCalls = 0;
  const stage1Engine = createPolicyEngine({
    strictness: "standard",
    stage2Reviewer: async (ctx) => {
      reviewerCalls += 1;
      assert.ok(ctx.tool);
      return { decision: "allow" };
    },
  });
  const stage1Pause = await stage1Engine.evaluate(purchaseContext());
  assert.equal(stage1Pause.decision, "pause");
  assert.equal(stage1Pause.stage, 1);
  assert.equal(reviewerCalls, 0);
  const tutoringDeny = await stage1Engine.evaluate({ tool: "desktop_click", tutoring: true, isMutating: true });
  assert.equal(tutoringDeny.decision, "deny");
  assert.equal(tutoringDeny.stage, 1);
  assert.equal(reviewerCalls, 0);
});

test("stage-2 errors and timeouts fall back safely without hanging", async () => {
  // Reviewer exception: strict pauses, standard allows.
  const throwing = async () => {
    throw new Error("reviewer exploded");
  };
  const strictError = createPolicyEngine({ strictness: "strict", stage2Reviewer: throwing, stage2TimeoutMs: 50 });
  const strictErrResult = await strictError.evaluate(benignClick());
  assert.equal(strictErrResult.decision, "pause");
  assert.equal(strictErrResult.stage, 2);
  assert.equal(strictErrResult.stage2Fallback, true);
  assert.ok(strictErrResult.reason.includes("reviewer exploded"));
  assert.equal(strictError.getStats().stage2Errors, 1);
  assert.equal(strictError.getStats().pauses, 1);

  const standardError = createPolicyEngine({ strictness: "standard", stage2Reviewer: throwing, stage2TimeoutMs: 50 });
  const standardErrResult = await standardError.evaluate(benignClick());
  assert.equal(standardErrResult.decision, "allow");
  assert.equal(standardErrResult.stage, 2);
  assert.equal(standardErrResult.stage2Fallback, true);
  assert.equal(standardError.getStats().stage2Errors, 1);
  assert.equal(standardError.getStats().allows, 1);

  // Sync throw is handled too.
  const syncThrow = createPolicyEngine({
    strictness: "strict",
    stage2Reviewer: () => {
      throw new Error("sync boom");
    },
  });
  const syncResult = await syncThrow.evaluate(benignClick());
  assert.equal(syncResult.decision, "pause");
  assert.equal(syncResult.stage2Fallback, true);

  // Reviewer timeout: never resolves, must return promptly with tier-based fallback.
  const hanging = () => new Promise(() => {});
  const strictTimeout = createPolicyEngine({ strictness: "strict", stage2Reviewer: hanging, stage2TimeoutMs: 25 });
  let start = process.hrtime.bigint();
  const strictTimeoutResult = await strictTimeout.evaluate(benignClick());
  const strictElapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
  assert.equal(strictTimeoutResult.decision, "pause");
  assert.equal(strictTimeoutResult.stage, 2);
  assert.equal(strictTimeoutResult.stage2Fallback, true);
  assert.ok(strictTimeoutResult.reason.includes("timeout"));
  assert.ok(strictElapsedMs < 500, `strict timeout took ${strictElapsedMs}ms`);
  assert.equal(strictTimeout.getStats().stage2Timeouts, 1);

  const standardTimeout = createPolicyEngine({ strictness: "standard", stage2Reviewer: hanging, stage2TimeoutMs: 25 });
  start = process.hrtime.bigint();
  const standardTimeoutResult = await standardTimeout.evaluate(benignClick());
  const standardElapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
  assert.equal(standardTimeoutResult.decision, "allow");
  assert.equal(standardTimeoutResult.stage, 2);
  assert.equal(standardTimeoutResult.stage2Fallback, true);
  assert.ok(standardElapsedMs < 500, `standard timeout took ${standardElapsedMs}ms`);
  assert.equal(standardTimeout.getStats().stage2Timeouts, 1);

  // Invalid reviewer decisions fall back instead of crashing.
  const invalidEngine = createPolicyEngine({
    strictness: "standard",
    stage2Reviewer: async () => ({ decision: "maybe" }),
  });
  const invalidResult = await invalidEngine.evaluate(benignClick());
  assert.equal(invalidResult.decision, "allow");
  assert.equal(invalidResult.stage2Fallback, true);
  assert.equal(invalidEngine.getStats().stage2Errors, 1);
});

test("getStats reports evaluations, pauses, denials, cached hits and stage2 timeouts", async () => {
  let clock = 0;
  const engine = createPolicyEngine({
    strictness: "standard",
    approvalTtlMs: 100,
    now: () => clock,
    stage2TimeoutMs: 10,
  });
  assert.deepEqual(engine.getStats(), {
    evaluations: 0,
    allows: 0,
    pauses: 0,
    denials: 0,
    cachedHits: 0,
    stage2Timeouts: 0,
    stage2Errors: 0,
  });
  const paused = await engine.evaluate(purchaseContext({ sessionId: "stats-s" }));
  assert.equal(paused.decision, "pause");
  engine.recordApproval({ sessionId: "stats-s", signature: paused.signature });
  assert.equal((await engine.evaluate(purchaseContext({ sessionId: "stats-s" }))).cached, true);
  assert.equal((await engine.evaluate({ tool: "desktop_click", tutoring: true, isMutating: true })).decision, "deny");
  clock = 500;
  assert.equal((await engine.evaluate(purchaseContext({ sessionId: "stats-s" }))).decision, "pause");

  const timeoutEngine = createPolicyEngine({
    strictness: "strict",
    stage2Reviewer: () => new Promise(() => {}),
    stage2TimeoutMs: 5,
  });
  await timeoutEngine.evaluate(benignClick());
  assert.equal(timeoutEngine.getStats().stage2Timeouts, 1);

  const stats = engine.getStats();
  assert.equal(stats.evaluations, 4);
  assert.equal(stats.pauses, 2);
  assert.equal(stats.denials, 1);
  assert.equal(stats.cachedHits, 1);
  assert.equal(stats.stage2Timeouts, 0);
  // Returned object is a copy, not live internal state.
  stats.evaluations = 999;
  assert.equal(engine.getStats().evaluations, 4);
});

test("performance sanity: 500 stage-1 classifications and evaluations stay under 100ms", async () => {
  const contexts = [
    benignClick(),
    sendClick(),
    purchaseContext(),
    destructiveContext(),
    packageContext(),
    accountContext(),
    {
      tool: "desktop_type",
      args: { text: "ls -la" },
      app: "Terminal",
      windowTitle: "Terminal",
      isMutating: true,
    },
  ];

  const classifyStart = process.hrtime.bigint();
  for (let i = 0; i < 500; i += 1) {
    classifyAction(contexts[i % contexts.length]);
  }
  const classifyMs = Number(process.hrtime.bigint() - classifyStart) / 1e6;
  assert.ok(classifyMs < 100, `500 classifyAction calls took ${classifyMs.toFixed(2)}ms`);

  const engine = createPolicyEngine({ strictness: "standard" });
  const evalStart = process.hrtime.bigint();
  const results = await Promise.all(
    Array.from({ length: 500 }, (_, i) => engine.evaluate(contexts[i % contexts.length])),
  );
  const evalMs = Number(process.hrtime.bigint() - evalStart) / 1e6;
  assert.equal(results.length, 500);
  assert.ok(evalMs < 100, `500 stage-1 evaluations took ${evalMs.toFixed(2)}ms`);
  assert.equal(engine.getStats().evaluations, 500);
});

test("off tier skips approval pauses and stage-2 while keeping tutoring and custom deny rules", async () => {
  let stage2Calls = 0;
  const engine = createPolicyEngine({
    strictness: "off",
    customRules: [{ id: "deny-rm", tool: "desktop_type", textPattern: "rm -rf /", decision: "deny" }],
    stage2Reviewer: async () => {
      stage2Calls += 1;
      return { decision: "pause", reason: "should not run when off" };
    },
  });

  const buy = await engine.evaluate(purchaseContext());
  assert.equal(buy.decision, "allow");
  const launchTerm = await engine.evaluate({
    tool: "desktop_launch",
    args: { app: "xterm" },
    app: "xterm",
    isMutating: true,
  });
  assert.equal(launchTerm.decision, "allow");
  assert.equal(stage2Calls, 0);

  const tut = await engine.evaluate({ ...benignClick(), tutoring: true });
  assert.equal(tut.decision, "deny");

  const denied = await engine.evaluate({
    tool: "desktop_type",
    args: { text: "rm -rf /" },
    app: "Terminal",
    isMutating: true,
  });
  assert.equal(denied.decision, "deny");
});

