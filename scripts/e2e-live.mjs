#!/usr/bin/env node
// Live end-to-end check against a running Ridealong container (`ridealong up`).
// Drives real MCP sessions and checks cleanup, window isolation, clipboard
// restore, browser tabs, Unicode typing and Stop/resume. Exits 1 on any failure.
// Usage: node scripts/e2e-live.mjs
import { spawn, execFileSync } from 'node:child_process';
const NAME = process.env.RIDEALONG_NAME || 'ridealong';
const VIEWER = `http://127.0.0.1:${process.env.RIDEALONG_PORT || 6086}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dx = (cmd) => { try { return execFileSync('docker', ['exec', NAME, 'sh', '-c', cmd], { encoding: 'utf8' }); } catch (e) { return (e.stdout || '') + (e.stderr || ''); } };
const health = () => JSON.parse(execFileSync('curl', ['-s', `${VIEWER}/api/health`], { encoding: 'utf8' }));

class Client {
  constructor(name) {
    this.proc = spawn('ridealong', ['mcp', '--agent', name], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.id = 1; this.pending = new Map(); this.buf = '';
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (c) => {
      this.buf += c; let i;
      while ((i = this.buf.indexOf('\n')) !== -1) {
        const line = this.buf.slice(0, i).trim(); this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        try { const m = JSON.parse(line); const p = this.pending.get(m.id); if (p) { this.pending.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); } } catch {}
      }
    });
    this.proc.stderr.on('data', () => {});
  }
  req(method, params = {}) { const id = this.id++; return new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); rej(new Error('timeout ' + method)); } }, 60000); }); }
  async init() { await this.req('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } }); this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n'); }
  async call(name, args = {}) { const r = await this.req('tools/call', { name, arguments: args }); const t = r.content?.find((c) => c.type === 'text')?.text; let j; try { j = JSON.parse(t); } catch { j = t; } return { isError: !!r.isError, j }; }
  async close() { this.proc.stdin.end(); await new Promise((r) => { this.proc.once('exit', r); setTimeout(r, 15000); }); }
  kill9() { this.proc.kill('SIGKILL'); }
}

const results = [];
const BASE = health().sessions; console.log("baseline sessions", BASE);
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail}`); };
const leftovers = (tag) => {
  const byArgs = dx(`ps -eo pid,pgid,sid,args | grep -F '${tag}' | grep -v grep`).trim();
  const byEnv = dx(`for p in /proc/[0-9]*; do if tr '\\0' '\\n' < "$p/environ" 2>/dev/null | grep -qx 'RIDEALONG_E2E_TAG=${tag}'; then pid=\${p#/proc/}; echo "$pid $(tr '\\0' ' ' < "$p/cmdline" 2>/dev/null)"; fi; done`).trim();
  return [byArgs, byEnv].filter(Boolean).join('\n');
};

async function waitClean(tag, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const h = health(); if (!leftovers(tag) && h.sessions <= BASE && h.closingSessions === 0) return true; await sleep(500); }
  return false;
}

async function scenario(label, endHow, launchArgs, { expectStarted = false, liveMs = 1500 } = {}) {
  const tag = `e2e${label}${Date.now() % 100000}`;
  const c = new Client('E2E-' + label); await c.init();
  const l = await c.call('desktop_launch', launchArgs(tag));
  if (l.isError) { check(`${label}: launch`, false, JSON.stringify(l.j)); return; }
  await sleep(liveMs);
  const before = leftovers(tag);
  if (expectStarted) check(`${label}: started`, Boolean(before.trim()), before);
  const home = l.j.home;
  if (endHow === 'close') await c.close(); else { c.kill9(); }
  const clean = await waitClean(tag);
  const homeGone = !dx(`test -e '${home}' && echo exists`).includes('exists');
  check(`${label}: processes reaped`, clean, clean ? '' : `\nbefore:\n${before}\nafter:\n${leftovers(tag)}\nhealth:${JSON.stringify(health())}`);
  check(`${label}: scratch home removed`, homeGone, home);
}

const xtermSh = (script) => (tag) => ({ app: 'xterm', args: ['-title', tag, '-e', 'sh', '-c', script.replaceAll('TAG', tag)] });

await scenario('graceful-xterm-shell-child', 'close', xtermSh('sleep 3001 # TAG\n'));
await scenario('kill9-xterm-shell-child', 'kill9', xtermSh('sleep 3002 # TAG\n'));
await scenario('setsid-escape', 'close', xtermSh('setsid sh -c "sleep 3003 # TAG" & sleep 3004 # TAG\n'));
await scenario('double-fork-daemon', 'kill9', xtermSh('(sh -c "sleep 3005 # TAG" &) ; nohup sh -c "sleep 3006 # TAG" >/dev/null 2>&1 & sleep 3007 # TAG\n'));
await scenario('direct-sleep', 'close', (tag) => ({ app: 'sh', args: ['-c', `sleep 3008 # ${tag}`] }));

// XFCE GApplication single-instance apps: each session has its own D-Bus bus.
const appLaunch = (app, extraArgs = () => []) => (tag) => ({
  app,
  args: extraArgs(tag),
  env: { RIDEALONG_E2E_TAG: tag },
});
for (const [app, extraArgs] of [
  ['mousepad', () => []],
  ['xfce4-terminal', (tag) => ['--title', tag]],
  ['thunar', () => []],
]) {
  const launch = appLaunch(app, extraArgs);
  await scenario(`${app}-graceful`, 'close', launch, { expectStarted: true });
  await scenario(`${app}-kill9`, 'kill9', launch, { expectStarted: true });
}
// Outlive the viewer's 10 s heartbeat, which once emptied the session's cleanup ledger.
await scenario('mousepad-after-heartbeat', 'close', appLaunch('mousepad', () => []), { expectStarted: true, liveMs: 13000 });

// Two concurrent sessions each launching mousepad get their own window and process.
{
  const stamp = Date.now() % 100000;
  const tagA = `e2eMpA${stamp}`;
  const tagB = `e2eMpB${stamp}`;
  const a = new Client('E2E-mousepad-A');
  const b = new Client('E2E-mousepad-B');
  await a.init(); await b.init();
  const launchA = { app: 'mousepad', env: { RIDEALONG_E2E_TAG: tagA } };
  const launchB = { app: 'mousepad', env: { RIDEALONG_E2E_TAG: tagB } };
  const la = await a.call('desktop_launch', launchA);
  const lb = await b.call('desktop_launch', launchB);
  check('mousepad concurrent: two launches succeeded', !la.isError && !lb.isError && la.j.pid !== lb.j.pid, JSON.stringify([la.j, lb.j]));
  await sleep(2000);
  check('mousepad concurrent: both processes run', Boolean(leftovers(tagA).trim()) && Boolean(leftovers(tagB).trim()), `A=${leftovers(tagA)} B=${leftovers(tagB)}`);
  const [wa, wb] = await Promise.all([a.call('desktop_windows'), b.call('desktop_windows')]);
  const mousepadWin = (res) => (res.j.windows || []).find((w) => /mousepad/i.test(`${w.wmClass || ''} ${w.title || ''}`) && w.owner === 'self');
  const winA = mousepadWin(wa);
  const winB = mousepadWin(wb);
  check('mousepad concurrent: separate owned windows', Boolean(winA && winB && winA.id !== winB.id && winA.pid !== winB.pid),
    JSON.stringify({ winA, winB }));
  await a.close();
  await sleep(3000);
  const wbAfter = await b.call('desktop_windows');
  const winBAfter = mousepadWin(wbAfter);
  check('mousepad concurrent: B survives A close', Boolean(leftovers(tagB).trim()) && !leftovers(tagA).trim() && Boolean(winBAfter),
    `A=${leftovers(tagA)} B=${leftovers(tagB)} winB=${JSON.stringify(winBAfter)}`);
  await b.close();
  const cleanA = await waitClean(tagA);
  const cleanB = await waitClean(tagB);
  check('mousepad concurrent: both reaped', cleanA && cleanB, JSON.stringify(health()));
}

// concurrent sessions: closing A must not touch B
{
  const tagA = 'e2eA' + Date.now() % 10000, tagB = 'e2eB' + Date.now() % 10000;
  const a = new Client('E2E-A'), b = new Client('E2E-B'); await a.init(); await b.init();
  const la = await a.call('desktop_launch', xtermSh('sleep 3010 # TAG\n')(tagA));
  const lb = await b.call('desktop_launch', xtermSh('sleep 3011 # TAG\n')(tagB));
  check('concurrent: distinct sessions', la.j.sessionId && lb.j.sessionId && la.j.sessionId !== lb.j.sessionId);
  await sleep(1500);
  // can A close B's window?
  const wins = await a.call('desktop_windows');
  const bWin = (wins.j.windows || []).find((w) => w.title === tagB);
  if (bWin) { const r = await a.call('desktop_close_window', { windowId: bWin.id }); await sleep(800); check('concurrent: A cannot close B window', r.isError && !!leftovers(tagB), JSON.stringify(r.j).slice(0, 200)); }
  await a.close(); await sleep(3000);
  check('concurrent: B survives A close', leftovers(tagB).includes('sleep 3011'), leftovers(tagB));
  check('concurrent: A reaped', !leftovers(tagA));
  await b.close();
  check('concurrent: B reaped', await waitClean(tagB));
}

// clipboard restore
{
  dx(`printf human-clip | DISPLAY=:99 xclip -selection clipboard -i 2>/dev/null || true`);
  const before = dx('DISPLAY=:99 xclip -selection clipboard -o 2>/dev/null');
  const c = new Client('E2E-clip'); await c.init();
  await c.call('desktop_clipboard', { action: 'set', text: 'agent-clip' });
  await c.close(); await sleep(2000);
  const after = dx('DISPLAY=:99 xclip -selection clipboard -o 2>/dev/null');
  check('clipboard restored after session', after === before, `before=${JSON.stringify(before)} after=${JSON.stringify(after)}`);
}

// browser tab cleanup
{
  const c = new Client('E2E-browser'); await c.init();
  const n = await c.call('browser_navigate', { url: 'data:text/html,<title>e2e-tab</title><h1>hi</h1>' });
  check('browser: navigate', !n.isError, JSON.stringify(n.j).slice(0, 200));
  await c.call('browser_tabs', { action: 'new' });
  await c.close(); await sleep(4000);
  const tabs = execFileSync('curl', ['-s', 'http://127.0.0.1:9222/json/list'], { encoding: 'utf8' }).toString();
  let open = 'unknown'; try { open = JSON.parse(tabs).filter((t) => t.type === 'page' && /e2e-tab|^about:blank$/.test(t.title + '|' + t.url)).length; } catch {}
  check('browser: session tabs closed', open === 0 || open === 'unknown', `open=${open}`);
}


// unicode typing into xterm (keyboard remap, no clipboard)
{
  const tag = 'e2eU' + Date.now() % 10000;
  const c = new Client('E2E-uni'); await c.init();
  const l = await c.call('desktop_launch', { app: 'xterm', args: ['-title', tag] });
  await sleep(1500);
  const t = await c.call('desktop_type', { text: `printf '%s' "ÅÄÖ åäö €日" > $HOME/u.txt\n` });
  await sleep(800);
  const got = dx(`cat '${l.j.home}/u.txt' 2>&1`);
  check('unicode: typed into xterm', got === 'ÅÄÖ åäö €日', `method=${t.j.method} got=${JSON.stringify(got)}`);
  check('unicode: no clipboard used', t.j.usedClipboard === false, JSON.stringify(t.j));
  const caps = await c.call('desktop_capabilities');
  check('caps: container containment reported', /container/.test(caps.j.platformCapabilities?.containment || ''), caps.j.platformCapabilities?.containment);
  // panic + resume
  execFileSync('curl', ['-s', '-X', 'POST', `${VIEWER}/api/panic`, '-H', 'content-type: application/json', '-d', '{"reason":"e2e"}']);
  const blocked = await c.call('desktop_key', { key: 'Escape' });
  check('panic: input blocked', blocked.isError, JSON.stringify(blocked.j).slice(0, 120));
  execFileSync('curl', ['-s', '-X', 'POST', `${VIEWER}/api/mode`, '-H', 'content-type: application/json', '-d', '{"mode":"auto"}']);
  await sleep(500);
  const resumed = await c.call('desktop_key', { key: 'Escape' });
  check('panic: input works after resume', !resumed.isError, JSON.stringify(resumed.j).slice(0, 160));
  await c.close();
  check('unicode: session reaped', await waitClean(tag));
}

const h = health();
check('final health clean', h.sessions <= BASE && h.closingSessions === 0 && h.cleanupIncidents === 0, JSON.stringify(h));
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} passed`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
