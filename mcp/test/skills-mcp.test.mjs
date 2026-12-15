// Phase 5 Track 5C MCP tests: skills resources, skill tools and memory writes
// over the real bridge stdio transport with a fake Playwright child.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { after, test } from "node:test";
import { SKILL_TOOLS } from "../../skills/tools.mjs";

const BRIDGE = new URL("../ridealong-mcp.mjs", import.meta.url).pathname;
const FAKE = new URL("./fake-playwright.mjs", import.meta.url).pathname;
const bridges = [];

after(() => {
  for (const child of bridges) { try { child.kill(); } catch { /* gone */ } }
});

const startBridge = async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ridealong-skills-mcp-"));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const root = path.join(dir, "data");
  fs.mkdirSync(path.join(root, "skills", "preseed"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "skills", "preseed", "SKILL.md"),
    "---\nname: Preseed Skill\ndescription: Already saved before start\ntags: [seed]\nstrictness: standard\nmode: container\n---\n\n# Preseed Skill\n\nAlready here.\n",
  );
  const filesDir = path.join(dir, "files");
  fs.mkdirSync(filesDir, { recursive: true });
  const env = {
    PATH: process.env.PATH,
    RIDEALONG_SKILLS_DIR: root,
    RIDEALONG_VIEWER: "http://127.0.0.1:1",
    RIDEALONG_CDP: "http://127.0.0.1:1",
    RIDEALONG_DESKTOP: "0",
    RIDEALONG_INIT_SOCK: path.join(dir, "init.sock"),
    RIDEALONG_IDLE_RELEASE_MIN: "0",
    RIDEALONG_FILES: filesDir,
  };
  const child = spawn(process.execPath, [BRIDGE, "--agent", "SkillAgent", "--", process.execPath, FAKE], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
    cwd: filesDir,
  });
  bridges.push(child);
  t.after(() => { try { child.kill(); } catch { /* already gone */ } });
  const waiting = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const msg = JSON.parse(line);
    waiting.get(msg.id)?.(msg);
  });
  let id = 0;
  const request = (method, params) => new Promise((resolve) => {
    waiting.set(++id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const call = (name, args = {}) => request("tools/call", { name, arguments: args });
  return { dir, root, child, request, call };
};

const parseTool = (answer) => {
  assert.equal(answer.result?.isError, undefined, JSON.stringify(answer));
  return JSON.parse(answer.result.content[0].text);
};

test("tools/list, initialize, resources and skill/memory tools work through MCP stdio", async (t) => {
  const bridge = await startBridge(t);

  const init = await bridge.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "skills-test", version: "1" },
  });
  assert.equal(init.result.capabilities.tools && typeof init.result.capabilities.tools, "object");
  assert.equal(init.result.capabilities.resources && typeof init.result.capabilities.resources, "object");
  assert.match(init.result.instructions, /real, logged-in browser/);
  assert.match(init.result.instructions, /Preseed Skill/);

  const listed = await bridge.request("tools/list", {});
  const names = listed.result.tools.map((tool) => tool.name);
  assert.ok(names.includes("browser_handover"));
  for (const tool of SKILL_TOOLS) assert.ok(names.includes(tool.name), `${tool.name} is listed`);

  const resources = await bridge.request("resources/list", {});
  const preseed = resources.result.resources.find((resource) => resource.uri === "ridealong://skill/preseed");
  assert.ok(preseed, "preseed skill is a resource");
  assert.equal(preseed.name, "Preseed Skill");
  assert.equal(preseed.mimeType, "text/markdown");

  const readResource = await bridge.request("resources/read", { uri: "ridealong://skill/preseed" });
  assert.equal(readResource.result.contents[0].mimeType, "text/markdown");
  assert.equal(readResource.result.contents[0].uri, "ridealong://skill/preseed");
  assert.match(readResource.result.contents[0].text, /Already here\./);

  const badResource = await bridge.request("resources/read", { uri: "ridealong://skill/missing" });
  assert.ok(badResource.error, "missing skill resource returns an error");

  const written = await bridge.call("ridealong_skill_write", {
    id: "inbox-zero",
    content: "---\nname: Inbox Zero\ndescription: Clear the inbox\ntags: [email]\nstrictness: careful\nmode: container\n---\n\n# Inbox Zero\n\nClear it.\n",
  });
  const saved = parseTool(written);
  assert.equal(saved.id, "inbox-zero");
  assert.match(saved.version, /^[0-9a-f]{64}$/);
  assert.equal(fs.existsSync(path.join(bridge.root, "skills", "inbox-zero", "SKILL.md")), true);

  const stale = await bridge.call("ridealong_skill_write", {
    id: "inbox-zero",
    content: "# Stale\n",
    expectedVersion: "deadbeef",
  });
  assert.equal(stale.result.isError, true);
  assert.match(stale.result.content[0].text, /version_conflict/);

  const readSkill = parseTool(await bridge.call("ridealong_skill_read", { id: "inbox-zero" }));
  assert.equal(readSkill.name, "Inbox Zero");
  assert.match(readSkill.raw, /Clear it\./);

  const listSkills = parseTool(await bridge.call("ridealong_skill_list", {}));
  assert.ok(listSkills.skills.some((skill) => skill.id === "inbox-zero"));
  assert.ok(listSkills.skills.some((skill) => skill.id === "preseed"));

  const afterWrite = await bridge.request("resources/list", {});
  assert.ok(afterWrite.result.resources.some((resource) => resource.uri === "ridealong://skill/inbox-zero"));

  const memoryWrite = parseTool(await bridge.call("ridealong_memory_write", {
    key: "profile",
    content: "# Profile\n\nLikes concise updates.\n",
  }));
  assert.equal(memoryWrite.key, "profile");
  assert.equal(fs.existsSync(path.join(bridge.root, "memory", "profile.md")), true);

  const memoryList = parseTool(await bridge.call("ridealong_memory_list", {}));
  assert.ok(memoryList.notes.some((note) => note.key === "profile"));
  const memoryRead = parseTool(await bridge.call("ridealong_memory_read", { key: "profile" }));
  assert.match(memoryRead.content, /concise updates/);

  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("bridge did not exit")), 5000);
    bridge.child.once("exit", (exitCode) => { clearTimeout(timer); resolve(exitCode); });
    bridge.child.stdin.end();
  });
  assert.equal(code, 0);
});
