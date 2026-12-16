// Every file the Dockerfile copies into the image must only statically import
// files the image also contains. A static import of host/ or cli/ code crashes
// the container's MCP server at start (seen once with ../host/containment.mjs).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// Repo paths the Dockerfile copies (files or folders), taken from its COPY lines.
const shipped = () => {
  const out = [];
  for (const line of fs.readFileSync(path.join(ROOT, "Dockerfile"), "utf8").split("\n")) {
    const m = line.match(/^COPY\s+(?!--from)(.+)$/);
    if (!m) continue;
    const parts = m[1].trim().split(/\s+/);
    for (const src of parts.slice(0, -1)) out.push(path.join(ROOT, src));
  }
  return out.filter((p) => fs.existsSync(p));
};

const listMjs = (p) => {
  const st = fs.statSync(p);
  if (st.isFile()) return p.endsWith(".mjs") ? [p] : [];
  return fs.readdirSync(p, { withFileTypes: true }).flatMap((e) => {
    if (e.name === "node_modules" || e.name === "test") return [];
    return listMjs(path.join(p, e.name));
  });
};

test("files shipped in the image import only files shipped in the image", () => {
  const roots = shipped();
  const inImage = (file) => roots.some((r) => file === r || file.startsWith(`${r}${path.sep}`));
  const missing = [];
  for (const file of roots.flatMap(listMjs)) {
    const src = fs.readFileSync(file, "utf8");
    for (const m of src.matchAll(/^\s*(?:import|export)\s[^;]*?from\s+["'](\.{1,2}\/[^"']+)["']/gm)) {
      const target = path.resolve(path.dirname(file), m[1]);
      if (!inImage(target)) missing.push(`${path.relative(ROOT, file)} -> ${m[1]}`);
    }
  }
  assert.deepEqual(missing, []);
});
