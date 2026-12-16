<h1><img src="docs/images/mark.svg" width="28" alt=""> Ridealong</h1>

**A real browser and full desktop for any AI agent. Plug it into anything that speaks MCP, ride along, and take the wheel when you need to.**

Ridealong runs a real, logged-in Brave browser and native Linux desktop (Xvfb + Rust `ridealong-desktop` driver) in a hardened container — or directly on your own Linux desktop in host takeover mode. Claude Code, Codex, Antigravity CLI, Cursor, Hermes or any other MCP client can drive both web pages and desktop apps. You follow along live from a web viewer, steer agents mid-task, and step in whenever an agent hits 2FA, a CAPTCHA, or a protected action.

**Setup is one command** on Linux, macOS or Windows with Docker. It takes about two minutes and connects your agents for you:

```
npm install -g @christian-gennari/ridealong && ridealong up
```

[![Claude filters flights on Kayak while Codex types a hotel search on Booking.com, each in its own window, then both need you and take turns](docs/images/demo.webp)](docs/demo.mp4)

<sub>Real agent sessions on real sites through Ridealong. The steps are scripted, waits are cut, and the film is sped up and zoomed in on the action. [Watch the full-size video](docs/demo.mp4).</sub>

![Claude working on a real Grafana dashboard in its own window, with two more sessions running](docs/images/working.png)

## Why

Agents get stuck wherever there's no API: dashboards, admin panels, native desktop apps, anything behind a login. Headless browsers can't get past 2FA, and you can't see what they're doing. Ridealong gives agents a real browser and desktop that stay signed in, and gives you a live view with instant takeover and ironclad cleanup.

- **Real browser + full desktop:** Brave with a persistent profile plus a native Rust desktop driver (`desktop_*` tools, XShm capture, batched actions, EWMH windows, AT-SPI2 accessibility) inside a locked-down Xvfb container — or opt-in native host takeover directly on Linux.
- **Live viewer & mid-task steering:** see the agent's cursor and annotations from any device, nudge active sessions mid-task (`ridealong_steer`), or talk via local push-to-talk (and optional BYOK cloud voice).
- **Human handover & tutoring:** the agent asks, the viewer tells you it's your turn, you hand back. Switch any session into read-only **Tutoring mode** so the agent can annotate and guide you without touching input.
- **Safe by default, zero friction in Docker:** the viewer is locked while agents work, agents pause immediately when you take control or hit **Stop** (or double-`Esc` on host), and every session's tabs, windows, processes, overlays and clipboard changes are cleaned up when it ends. Guardrail approval pauses default to **Off** in the sandboxed container (toggle **Standard / Careful / Strict** anytime) and **Strict** on bare-metal host takeover.
- **Plug and play:** one command connects any MCP client. There are no providers or plugins to add, and any model works.
- **Parallel agents & reusable skills:** every session gets its own browser window and process group, and local Markdown skills, routines and memory notes live right beside your profile.

## Install

You need Docker with Compose (on macOS and Windows, [Docker Desktop](https://docs.docker.com/desktop/)) and Node.js 18 or later, which you already have if you use Claude Code, Codex or Gemini CLI. The image runs natively on x86-64 and ARM, including Apple Silicon.

```
npm install -g @christian-gennari/ridealong
ridealong up
```

It downloads about 350 MB the first time, prints your viewer link and connects the MCP clients it finds. Then open the viewer, choose **Control**, sign into your accounts in Brave, and go back to **Auto**.

Everything runs in one container, so the only thing installed on your machine is the `ridealong` command. It starts again on its own after a reboot (on macOS and Windows, once Docker Desktop is running).

You can also run it from a clone, which builds the image if it can't download it: `git clone https://github.com/Christian-Gennari/ridealong && cd ridealong && ./ridealong up`. That puts the command in `~/.local/bin`, and `ridealong update` then updates the clone with `git pull`.

| Command | What it does |
|---|---|
| `ridealong up` | Start it, building it the first time |
| `ridealong down` | Stop it |
| `ridealong restart` | Restart it |
| `ridealong status` | Show whether it's healthy and where to find it |
| `ridealong logs` | Follow the logs |
| `ridealong update` | Get the latest image, including Brave, and restart. It tells you when a newer `ridealong` command is out too |
| `ridealong connect` | Connect MCP clients you've installed since |
| `ridealong uninstall` | Remove the container and agent config, keeping your profile and files |
| `ridealong --name NAME <command>` | Run any command on a separate instance (or set `RIDEALONG_NAME`) |

Brave only updates with the image, which is rebuilt every week, so run `ridealong update` regularly. The viewer reminds you after 14 days.

Moving from an older install that ran directly on a Linux server? Run `ridealong migrate`. It asks for `sudo` once, removes that install and carries on with your existing Brave profile.

## Using it

| Mode | What happens |
|---|---|
| **Auto** | Locked while agents work, so a stray click can't disturb them. Unlocks when one asks for you, and locks again when you hand back. |
| **Watch** | Always locked. If an agent asks for you, the viewer offers to unlock. |
| **Control** | The browser is yours. The agent whose tab you are looking at waits until you release it; other agents keep working in their own tabs. |

Want to step in while an agent is working? Press **Control**, or click the screen and choose **Take control**. The agent whose session is on screen finishes its current action and waits until you release it. Other agents keep working. Click another session's tab and that one waits instead.

When an agent needs you, the whole viewer floods with that agent's colour and says **Your turn**, with the reason and how long it will wait. The browser stays clear in the middle and takes your keyboard straight away. Do what it asks and press **Hand back**.

![The viewer flooded orange while Claude waits at a real GitLab sign-in page, with Codex queued behind it](docs/images/your-turn.png)

Your agent's app hears about it too: Claude Code, and any client that supports MCP elicitation, shows the reason with a link to the viewer, and the prompt clears itself once you hand back. You can also answer it right there. Claude Code and Codex show it. Antigravity CLI doesn't show these prompts yet, so you rely on push and its chat there. Hermes gets no prompt: it would keep its agent waiting even after you hand back in the viewer, so its agent tells you in chat instead. A client that can't show the prompt declines on its own, and Ridealong keeps waiting for you in the viewer. The viewer also chimes and blinks its tab title.

To hear about it with no viewer open at all, press **Turn on** when the viewer offers notifications, once on each device you use. They arrive as real push notifications even with the viewer closed, in Chrome, Edge, Firefox and Safari. On an iPhone, add the viewer to your Home Screen first, which Apple requires. Brave needs **Use Google services for push messaging** turned on in its settings. To get a push on your phone when nothing's open, pass a URL, such as an [ntfy](https://ntfy.sh) topic: `ridealong up --notify https://ntfy.sh/your-secret-topic`. The reason the agent gave goes to that URL, so use one you trust.

On a phone or tablet, the viewer adds a **Type into the browser** box whenever the screen is unlocked, because touch keyboards can't type into a remote screen. Tap the field in the browser, type or paste your code in the box, and press **Send**. Press **Enter** instead to type the text and then press Return, for a form that does not submit on its own.

<img src="docs/images/phone.png" width="300" alt="Your turn on a phone, with a box for typing into the browser and a large Hand back button">

Activity and settings live in the sidebar, in light or dark.

![Ridealong in dark mode with the settings panel open, on a real Grafana page](docs/images/dark.png)

## Site rules

Under **Settings**, list the sites where agents must ask first, such as your bank, PayPal or your domain registrar. Agents can still read those sites. When one tries to click or type there, the viewer asks you to allow it for 10 minutes or block it. The check runs in Ridealong's wrapper, not in the agent, so a page can't talk an agent past it, and if the viewer is down the answer is no.

![The viewer asking whether to allow Codex to act on booking.com](docs/images/approval.png)

While any rule is set, `browser_run_code_unsafe` is turned off, because it could reach a protected site and act in one call.

Rules protect the page in front of the agent. They can't stop a script on another site from sending requests with your cookies, and an agent with a shell on the server could change them.

## Parallel agents

Every agent session gets its own window (one tab in it to start with) and its own label (Claude, Claude 2, and so on), so sessions can work at the same time without touching each other's pages. They share one browser profile, so they also share logins. A window that isn't on screen keeps working, because a hidden tab in a shared window would get no clicks or key presses. A tab a session opens with `browser_tabs` new gets a window of its own too. The tabs are grouped by session and close when the session ends, also when the agent is killed and can't say goodbye. Ridealong tracks each session's tabs by id, so if an agent opens and closes tabs, its next call still lands in one of its own tabs, and ending the session closes exactly the tabs it opened. The tab list an agent sees (the "Open tabs" block and `browser_tabs`) shows only its own tabs, numbered from 0. `select` and `close` use those numbers, and a number outside the list is refused. Pages that its tabs open (`target=_blank`, `window.open`) belong to the session and close with it. The viewer gives each tab to one session only, so sessions that open tabs at the same moment can't take the same one.

The screen stays on one session rather than flipping between them. With two or more running, the **sessions** dropdown in the top bar shows what each one is doing and which one needs you. Pick one to watch it, or in Control mode click its tab in Brave: the two always stay in sync. If several sessions need you, their requests queue, and each comes forward in turn. An agent's time limit starts when its request comes forward, not when it asked, and a queued agent keeps waiting (up to three times the limit in total).

![The sessions dropdown listing Claude, Codex and Gemini with what each is doing](docs/images/sessions.png)

Agent clients often keep a session's connection open long after its work is done. After 15 minutes without a browser call, a session leaves the dropdown (unless it needs you). After 2 hours, Ridealong closes its tab and frees its place, but keeps the connection: if the agent comes back, it gets a new tab and a note that the old one was closed. Change the limits with `RIDEALONG_IDLE_HIDE_MIN` and `RIDEALONG_IDLE_RELEASE_MIN` in `~/.config/ridealong/config.env`, then run `ridealong up`. 0 turns either off.

Isolation is per MCP connection. Subagents of one agent session share one connection, so they share one current tab: if two of them use the browser at once, their clicks and typing can land in each other's pages. Ridealong runs the calls of one connection one at a time, and when it sees calls overlap while the session switches between its tabs, it adds a note to the answer (at most once a minute) saying so.

For an orchestrator with parallel browser workers, run each worker as its own client process, for example a separate `claude -p` or `codex exec` that uses `ridealong mcp`. Each process is then its own session with its own tab and label. If the workers must be subagents of one session, give browser work to one subagent at a time.

## Reaching the viewer

The viewer controls a logged-in browser, so it stays on `127.0.0.1` unless you choose otherwise. `ridealong up` picks the option automatically; override it with `--network`.

| Option | How | Best for |
|---|---|---|
| **Tailscale** (recommended) | Detected automatically. Gives a private `https://` link. | Any device, including your phone, with no open ports. |
| **SSH tunnel** | The default without Tailscale: `ssh -L 6086:127.0.0.1:6086 you@server`, then open `http://127.0.0.1:6086`. | Occasional use, nothing to install. |
| **Your own proxy** | Point Cloudflare Tunnel or a reverse proxy at `127.0.0.1:6086`, with your own login in front, and tell the viewer its address: `--allow-host viewer.example.com`. | If you already run one. |
| **LAN** | `--network lan` gives a secret link over plain HTTP. | Trusted home networks only. |

Never expose the viewer to the internet without a login in front of it.

## Connect any MCP client

Ridealong is a standard MCP server, so it's plug and play: if a tool can run a local MCP server, it works, whichever model is behind it. Everything points at one command, `ridealong mcp`, which also starts the container if it's stopped.

On Windows, register `node` with the path to the command instead, because clients can't start npm's `ridealong.cmd` without a shell. `ridealong connect` does this for you; for anything else, use `"command": "node", "args": ["C:\\Users\\you\\AppData\\Roaming\\npm\\node_modules\\@christian-gennari\\ridealong\\ridealong", "mcp", "--agent", "Cursor"]` (`npm root -g` shows the folder).

`ridealong up` connects Claude Code, Codex, Antigravity CLI, Gemini CLI and Hermes if it finds them. For anything else:

```bash
claude mcp add ridealong -- ridealong mcp --agent Claude      # Claude Code
codex mcp add ridealong -- ridealong mcp --agent Codex        # Codex
agy mcp add ridealong ridealong mcp --agent Antigravity        # Antigravity CLI
gemini mcp add ridealong ridealong mcp --agent Gemini         # Gemini CLI
```

Tools configured with JSON, like Cursor and Claude Desktop, use this:

```json
{
  "mcpServers": {
    "ridealong": { "command": "ridealong", "args": ["mcp", "--agent", "Cursor"] }
  }
}
```

`--agent` is the name you'll see in the viewer. Clients receive the usage rules when they connect. If your client has a tool timeout, set it above 11 minutes, because `browser_handover` waits up to 10 for you. `ridealong connect` does this for Codex and Hermes.

`codex exec` (headless Codex) fails every call with "MCP tool call requires approval" unless the server has `default_tools_approval_mode = "approve"` under `[mcp_servers.ridealong]` in `~/.codex/config.toml`. `ridealong connect` sets it. If you registered Codex by hand, add that line.

The ChatGPT web and desktop apps can't use it: they only connect to remote MCP servers, and this one shouldn't be exposed to the internet. Use Codex instead.

## Files and localhost

Brave runs in a container, so it sees only one folder of yours, `~/ridealong-files`. Agents upload from it and downloads land in it. Agents only ever see and give your computer's paths, so the paths they get back work as they are, on Windows too. When a page load turns into a download, the answer names the saved file. If two sessions download at the same moment and the file cannot be matched to one of them, the answer lists the new files and says so.

`localhost` in this browser is the container, not your machine. Agents reach your machine at `host.docker.internal` instead, for example `http://host.docker.internal:3000`, and they're told so when they connect. With Docker Desktop that reaches anything running on your computer. On Linux, the server must listen on all addresses, not only `127.0.0.1`; otherwise use `ridealong up --host-network`, which lets Brave share the server's network, so you give up the network isolation. `--host-network` only exists on Linux, because Docker Desktop's host network is its VM's.

## Linux desktop and host takeover

Container mode is not limited to Brave: Ridealong includes a native Linux
desktop driver (`ridealong-desktop`) and `desktop_*` tools so agents can work
with native apps alongside the browser. `desktop_snapshot`/`desktop_screenshot`
read windows and the accessibility tree; `desktop_click`, `desktop_type`,
`desktop_key`, `desktop_launch`, `desktop_actions`, `desktop_windows` and the
rest act through X11 or Wayland portals with AT-SPI2 fallback. Tutor mode
(`desktop_explain`/`desktop_annotate`) adds click-through annotations without
touching input, and `desktop_handover` waits for the human.

Host takeover mode runs directly on your Linux desktop (no Docker) with
`ridealong host install|start|stop|status|enable|disable|uninstall`. It uses a
systemd user service, per-session systemd slices with `cgroup.kill` cleanup,
physical input detection and a double-Esc panic switch. The viewer starts in
watch mode with strict policy, pauses agents on real human input, and requires
an explicit hand back. See [`docs/host-linux.md`](docs/host-linux.md).

The click-through overlay and guardrails apply to both modes: annotation
surfaces ignore mouse input, overlays are hidden from agent captures,
and site rules protect the browser. Policy strictness can be switched live in
the viewer between **Off** (default in the sandboxed Docker container so
unattended tasks and terminal launches run without approval pauses),
**Standard**, **Careful**, and **Strict** (default in bare-metal host takeover
mode). Site rules, Control mode, Tutoring mode and Stop always remain active.
Steering (`POST /api/steer` and `ridealong_steer`) lets you redirect an agent
mid-task, and local push-to-talk voice (with optional opt-in BYOK OpenAI
Realtime / Gemini Live), live captions and push notifications are built in.

Host-mode architecture for the other platforms is documented in
[`docs/host-macos.md`](docs/host-macos.md) (ScreenCaptureKit, AXUIElement,
CoreGraphics event tagging, launchd, Screen Recording/Accessibility/Input
Monitoring permissions) and [`docs/host-windows.md`](docs/host-windows.md)
(WGC/DXGI, SendInput `dwExtraInfo` tagging, UI Automation, layered
click-through overlay, Job Objects and UAC elevation limits).

## Skills, routines and memory

Persistent local workflows live in Markdown and JSON under the profile
(container) or XDG paths (host): reusable `SKILL.md` skills, scheduled routines
with cron/interval schedules, missed-run policies, approvals and Needs you
entries, and plain Markdown memory notes. Agents read skills as MCP resources
(`ridealong://skill/<id>`) and manage them with `ridealong_skill_*`,
`ridealong_routine_*` and `ridealong_memory_*` tools; the viewer has a
**Skills** panel tab to create, inspect, edit and delete them. See
[`docs/skills.md`](docs/skills.md) and
[`docs/agent-instructions.md`](docs/agent-instructions.md).

## How it works

One container runs `ridealong-desktop init` (a Rust PID 1 subreaper), Xvfb, a bare window manager, Brave, `ridealong-desktop serve` (capture, input, accessibility, click-through overlay and frame deltas), x11vnc and the viewer, with a supervisor that brings back whatever stops and reaps orphaned session processes. If Brave freezes, the viewer offers to restart it. Brave's profile and skills live in `~/.ridealong-browser` on the server, so logins and workflows survive updates.

`ridealong mcp` runs a wrapper inside the container (or against the local host daemon with `ridealong mcp --host`), combining a pinned `@playwright/mcp` with `desktop_*` and `ridealong_*` tools. It tells the viewer and browser extension what's happening, enforces server-side input locking and control leases while you have control, supports mid-task steering, tutoring mode and optional policy tiers, and cleans up every session's tabs, windows, processes, overlays and clipboard writes on disconnect. If the viewer goes down, agents keep working and rejoin when it comes back.

Only the viewer port leaves the container. VNC, the desktop driver socket and Brave's debugging port stay inside it.

To work on Ridealong itself, run the Node test suites (`npm test`, `npm --prefix viewer test`, and `node --test shared/test/*.test.mjs docker/test/*.test.mjs desktop/test/*.test.mjs host/test/*.test.mjs voice/test/*.test.mjs skills/test/*.test.mjs tests/contract/*.test.mjs mcp/test/*.test.mjs`), `cargo test --locked` inside `driver/`, and `node scripts/smoke.mjs` to boot the real image. Smoke uses its own instance name, so it never touches a Ridealong you already run. To try a build next to your real install, use a named instance: `ridealong --name dev up --build --port 6090`. It has its own container, image, config (`~/.config/ridealong-dev`) and profile (`~/.ridealong-browser-dev`), is never linked into `~/.local/bin`, and is not connected to your agents. It must have its own `--port` (and `--https-port` with Tailscale); `ridealong` refuses the default 6086 and 6087, which the main install uses. To point an agent at it, use `RIDEALONG_NAME=dev ridealong mcp`.

## Security

Treat Ridealong as giving your agents your logged-in browser, and sign in only where you'd accept that.

- **Agents read untrusted pages**, so prompt injection is a real risk. They're told to treat page text as data, which reduces the risk but doesn't remove it. Set [site rules](#site-rules) for anything that matters.
- **The container is locked down:** it runs as your user with a read-only filesystem, no capabilities except `SYS_CHROOT`, and no new privileges. Brave's own sandbox stays on, which is why `docker/seccomp.json` adds namespaces to Docker's default profile. A compromised page has to escape Brave's sandbox and then the container, and even then it finds only your Brave profile and shared folder.
- **Saved passwords are stored unencrypted** in `~/.ridealong-browser`, because there's nobody at boot to unlock a keyring. Any process running as your user can read them. Keep payment and other high-value accounts out of this profile.
- **Anyone in the `docker` group is effectively root,** and can open a shell in the container. That's true of Docker in general.
- **The viewer has no login of its own,** except the secret link in LAN mode. The lock protects against accidents, not people.
- **Other websites can't reach it:** the viewer refuses other origins, and any address it wasn't set up with, which stops DNS rebinding.

## License

MIT. noVNC (MPL-2.0) and Inter (OFL) are included under their own licenses.
