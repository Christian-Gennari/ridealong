<div align="center">

<h1><img src="docs/images/mark.svg" width="32" align="absmiddle" alt=""> Ridealong</h1>

<p><strong>Give your AI agents a whole computer.<br>A full Linux desktop and a signed-in browser that any MCP agent can drive, while you watch live and take over in one click.</strong></p>

<p>
  <a href="#install">Install</a> &middot;
  <a href="#using-it">Using it</a> &middot;
  <a href="#guardrails-and-site-rules">Guardrails</a> &middot;
  <a href="#desktop-apps-and-host-takeover">Desktop &amp; Host Mode</a> &middot;
  <a href="#skills-routines-and-memory">Skills</a> &middot;
  <a href="#connect-any-mcp-client">MCP Setup</a> &middot;
  <a href="#security">Security</a>
</p>

</div>

---

Ridealong gives Claude Code, Codex, Cursor, Gemini CLI, Hermes or any other MCP client its own computer: a lightweight XFCE desktop with Brave, a terminal, a file manager, a text editor and any Linux app you add. It runs in a hardened Docker container, or it takes over your own Linux desktop in opt-in host mode. Agents see the screen, click, type and use apps like a person. You watch from any device, steer them mid-task, and take the wheel for 2FA, CAPTCHAs or anything sensitive. When a session ends, Ridealong closes every app, window and process the agent started.

**Setup is one command** on Linux, macOS or Windows with Docker. It takes about two minutes and connects your agents automatically:

```bash
npm install -g @christian-gennari/ridealong && ridealong up
```

[![Claude reads a Wikipedia page in Brave, writes notes in Mousepad, saves them to the shared folder, points at the file in Thunar, and every app closes when the session ends](docs/images/demo.webp)](docs/demo.mp4)

<sub>A real Claude session through Ridealong's MCP tools, filmed in the viewer. Waits are shortened and captions are added. <a href="docs/demo.mp4">Watch the full-size video</a>.</sub>

## Why Ridealong

Agents get stuck wherever there is no API: desktop apps, internal dashboards, admin consoles, and anything behind a login or 2FA. Headless browsers get blocked, lose their sessions, and hide what the agent is doing. Ridealong gives your agents a real computer that stays signed in, and gives you a live view with instant takeover and guaranteed cleanup.

- **A whole computer, not just a browser.** Agents get a full XFCE desktop with a persistent, signed-in Brave, XFCE Terminal, Thunar, Mousepad, Ristretto and Galculator. The Rust `ridealong-desktop` driver gives them fast screen capture, accessibility trees, keyboard and mouse input in any language, window management and batched actions.
- **Or take over your own desktop.** `ridealong host` runs the same tools on your real Linux session (X11 or Wayland), with physical-input priority, a double-`Esc` panic stop and strict guardrails by default.
- **Watch and steer live.** Follow every cursor move from a desktop or phone. Redirect a running agent with **Steer the agent** or push-to-talk voice, or put it in **Tutoring mode** so it draws boxes, arrows and steps on your screen instead of clicking.
- **You stay in charge.** The viewer stays locked while agents work. **Your turn** handovers bring you in for 2FA and CAPTCHAs, **Stop** halts all agent input at once, and site rules make agents ask before they act on sensitive sites.
- **Clean up after every session.** Each agent's apps, child processes, windows, tabs, overlays and clipboard changes are removed when it disconnects, even if the agent crashes or is killed.
- **Many agents at once.** Every MCP connection gets its own label, browser window and process group, and agents cannot close or focus each other's windows.
- **Plug and play.** It is a standard local MCP server. One command connects your installed clients, with no plugins, providers or model lock-in. Reusable skills, scheduled routines and memory notes live next to your profile.

![Claude's desktop session in the viewer: Wikipedia in Brave, and Thunar showing the notes file it just saved, outlined by an on-screen annotation](docs/images/desktop.png)

## Install

**Requirements:** Docker with Compose ([Docker Desktop](https://docs.docker.com/desktop/) on macOS and Windows) and Node.js 18+. The container image runs natively on `x86_64` and `arm64` (including Apple Silicon).

```bash
npm install -g @christian-gennari/ridealong
ridealong up
```

On first run, `ridealong up` pulls the image (~350 MB), prints your viewer URL, and connects any supported MCP clients it finds. Open the viewer, switch to **Control**, sign into the accounts you want agents to use in Brave, and switch back to **Auto**.

Everything runs inside a single container — the only thing installed on your host is the `ridealong` CLI. The container restarts automatically after reboot (once Docker Desktop is running on macOS/Windows).

> **Running from source:** `git clone https://github.com/Christian-Gennari/ridealong && cd ridealong && ./ridealong up` builds the image locally if needed, links `ridealong` into `~/.local/bin`, and makes `ridealong update` pull updates via `git pull`.

### CLI reference

| Command | Description |
|---|---|
| `ridealong up` | Start the container (builds on first run from source) and connect MCP clients |
| `ridealong down` | Stop the container |
| `ridealong restart` | Restart the container |
| `ridealong status` | Check health, active sessions, and viewer URLs |
| `ridealong logs` | Stream container logs |
| `ridealong update` | Pull the latest image (including Brave updates) and restart |
| `ridealong connect` | Connect newly installed MCP clients |
| `ridealong uninstall` | Remove the container and client config while keeping your profile and files |
| `ridealong --name NAME <cmd>` | Run an isolated side-by-side instance (or set `RIDEALONG_NAME`) |
| `ridealong host <subcommand>` | Manage opt-in Linux host takeover (`install`, `start`, `stop`, `status`, `enable`, `disable`, `uninstall`) |

> **Keep Brave current:** Brave updates with the container image (rebuilt weekly). Run `ridealong update` periodically; the viewer gently reminds you after 14 days.
>
> **Upgrading from an older host-installed version?** Run `ridealong migrate` — it asks for `sudo` once, removes the legacy host install, and preserves your Brave profile.

## Using it

### Control modes

| Mode | Behavior |
|---|---|
| **Auto** | Locked while agents work so stray clicks can't interfere. Unlocks automatically when an agent asks for you and re-locks when you hand back. |
| **Watch** | Always locked. If an agent requests handover, the viewer offers to unlock. |
| **Control** | You drive the screen. The agent whose session is shown finishes its current step and waits until you hand back; other agents keep working in their own windows. |

To step in at any moment, press **Control** (or click the screen and choose **Take control**). Switch tabs in Brave or pick a different agent from the top bar to pause that session instead. Hit **Stop** in the top bar (or press `Ctrl+Space` for the floating control bar) to halt active agent input immediately.

### Handovers, notifications, and mobile

When an agent needs you, the viewer floods with that agent's accent color and displays **Your turn** with its reason and countdown. The browser stays interactive in the center — handle the prompt and press **Hand back**.

![The viewer flooded orange while Claude waits at a real GitLab sign-in page, with Codex queued behind it](docs/images/your-turn.png)

Clients that support MCP elicitation (including Claude Code and Codex) also surface the prompt with a direct viewer link and clear it automatically once you hand back. Clients without elicitation support (such as Antigravity CLI) fall back to viewer notifications and chat; Hermes notifies in chat so it never blocks after handback.

- **Web Push:** Click **Turn on** in the viewer once per device to receive native push notifications even with the viewer closed (Chrome, Edge, Firefox, Safari; add to Home Screen first on iOS; enable *Use Google services for push messaging* in Brave).
- **Webhook / ntfy:** Pass any webhook URL such as an [ntfy](https://ntfy.sh) topic: `ridealong up --notify https://ntfy.sh/your-secret-topic`.
- **Phone & tablet typing:** Whenever the screen unlocks on a touch device, a **Type into the browser** bar appears so you can type or paste codes cleanly and press **Send** or **Enter**.

<img src="docs/images/phone.png" width="300" alt="Your turn on a phone, with a box for typing into the browser and a large Hand back button">

### Mid-task steering, Tutoring mode, and Voice

- **Steering:** Type a correction into the **Steer the agent** bar at the bottom of the viewer (or call `POST /api/steer` / `ridealong_steer`) to redirect an active session without cancelling it.
- **Tutoring mode:** Put a session into read-only tutoring mode (`desktop_explain` / `desktop_annotate`) so the agent draws click-through boxes, arrows, and numbered steps on screen while input injection stays disabled.
- **Voice & live captions:** Press the microphone button in the top bar for local push-to-talk voice steering with on-screen captions, with optional opt-in BYOK cloud voice (OpenAI Realtime or Gemini Live).

Activity, settings, guardrails, and skills all live in the collapsible sidebar in light or dark mode.

![Ridealong in dark mode with the settings panel open, showing appearance, guardrail strictness and site rules](docs/images/dark.png)

## Guardrails and site rules

Ridealong separates **global action guardrails** (switchable live under **Settings → Guardrails**) from **per-site browser rules** (**Settings → Ask before acting on**).

### Guardrail strictness tiers

| Tier | Default in | Behavior |
|---|---|---|
| **Off** | Docker container | No guardrail approval pauses. Ideal for unattended browser tasks, scheduled jobs, and sandboxed desktop app launches inside Docker. |
| **Standard** | — | Prompts before high-risk actions such as shell/app launches, credential-sensitive fields, or destructive commands. |
| **Careful** | — | Adds extra confirmation around state-changing desktop interactions and memory overwrites. |
| **Strict** | Host takeover | Requires explicit approval for privileged, destructive, or sensitive actions directly on your real desktop. |

> **Always enforced regardless of tier:** Site rules, **Control** mode locking, **Tutoring** read-only enforcement, and **Stop** / double-`Esc` panic halts always remain active.

### Site rules

Under **Settings → Ask before acting on**, list domains where agents must get your approval before interacting — such as banking portals, PayPal, or your domain registrar. Agents can still read those pages, but clicking or typing triggers a 10-minute allow/block prompt in the viewer.

![The viewer asking whether to allow Codex to act on booking.com](docs/images/approval.png)

- Enforcement runs inside Ridealong's MCP wrapper, not in the agent — a malicious page cannot prompt-inject its way past it, and if the viewer is unreachable, the action is denied.
- While any site rule is active, `browser_run_code_unsafe` is automatically disabled.
- Site rules protect the active page in front of the agent; they cannot stop a script on another site from making cross-site requests with cookies, and an agent with host shell access could modify config files.

## Desktop apps and host takeover

Every container is a complete lightweight computer: an XFCE desktop (panel, app menu, window list) with Brave, XFCE Terminal, Thunar, Mousepad, Ristretto and Galculator, driven by the native Rust `ridealong-desktop` driver. Agents launch, read, click, type into and annotate any of these apps, and the same tools work on your own Linux desktop in host takeover mode. Set `RIDEALONG_DESKTOP_SHELL=minimal` in `~/.config/ridealong/config.env` for the older single-window shell.

### Container desktop vs. Host takeover

| Capability | Container mode (default) | Linux Host takeover (`ridealong host`) |
|---|---|---|
| **Environment** | Isolated Docker container (`Xvfb` + XFCE desktop + Brave + Linux apps) | Your live Linux graphical session (X11 or Wayland) |
| **MCP invocation** | `ridealong mcp` | `ridealong mcp --host` |
| **Default strictness** | **Off** (sandboxed; switch anytime in UI) | **Strict** (starts in `watch` mode) |
| **Human priority** | Viewer `Auto` / `Control` lock + **Stop** button | Physical input detection + **double-`Esc`** panic halt |
| **Session cleanup** | Rust PID 1 subreaper (`ridealong-desktop init`) + PGID kill | Per-session `systemd` slices with `cgroup.kill` |
| **Best for** | Everyday agent browsing, scheduled jobs, isolated desktop apps | Guiding or automating apps already running on your main workstation |

### Desktop driver highlights (`desktop_*` tools)

- **Fast perception:** `desktop_snapshot`, `desktop_screenshot`, `desktop_frame_delta`, and `desktop_wait_for_change` combine XShm/PipeWire tile-diff capture with EWMH/compositor windows and AT-SPI2 accessibility trees.
- **Reliable input:** `desktop_click`, `desktop_type`, `desktop_key`, `desktop_actions` (batched sequences with per-step lease & panic checks), `desktop_launch`, and `desktop_windows`.
- **Quiet presence on screen:** while an agent acts you see a thin edge glow, a small status pill ("Claude · Clicking on the desktop · Esc Esc stops") and a ring where it clicks. All of it disappears 2 seconds after the last action and never shows in agent screenshots. `RIDEALONG_PRESENCE` sets it: `minimal` (default in host takeover), `full` (default in the container) or `off`.
- **Verify in one call:** pass `screenshot: true` to any desktop action to get the settled post-action screenshot in the same reply.
- **Invisible click-through overlays:** `desktop_annotate` and `desktop_explain` draw click-through shapes and step callouts that are hidden from agent captures via a capture-sync barrier so annotations never pollute agent vision.

### Platform guides

| Platform | Status & architecture guide |
|---|---|
| **Linux (Container & Host)** | Full support — X11 (XTest/XInput2/XShape) and GNOME Wayland (Portal ScreenCast over PipeWire, Portal RemoteDesktop Notify input, optional GNOME Shell extension for overlay/presence). See [`docs/host-linux.md`](docs/host-linux.md) for limits and the headless test rig. |
| **macOS** | Container mode via Docker Desktop; native host driver architecture (ScreenCaptureKit, AXUIElement, CoreGraphics, LaunchAgent) in [`docs/host-macos.md`](docs/host-macos.md). |
| **Windows** | Container mode via Docker Desktop; native host driver architecture (WGC/DXGI, SendInput, UI Automation, Job Objects, UAC) in [`docs/host-windows.md`](docs/host-windows.md). |

## Skills, routines and memory

Save repeatable workflows once and reuse them across any MCP client. Everything is stored locally as plain Markdown and JSON right next to your browser profile (or XDG paths in host mode), and can be browsed, edited, or deleted from the viewer's **Skills** tab.

| Feature | Storage | How it works |
|---|---|---|
| **Skills** | `skills/<id>/SKILL.md` | Reusable Markdown playbooks with optional frontmatter (`name`, `description`, `tags`, `strictness`, `mode`). Exposed to agents as MCP resources (`ridealong://skill/<id>`) and `ridealong_skill_*` tools. |
| **Routines** | `routines/<id>.json` | Cron or interval schedules tied to a skill or prompt, with missed-run policies (`skip` / `run_once`), per-routine strictness, single-leader locking, and **Needs you** escalation. Managed via `ridealong_routine_*`. |
| **Memory** | `memory/<key>.md` | Plain Markdown notes persisted by agents (`ridealong_memory_*`) with policy-gated overwrites and full visibility/deletion from the viewer. |

See [`docs/skills.md`](docs/skills.md) for schemas, atomic write guarantees, and storage paths, and [`docs/agent-instructions.md`](docs/agent-instructions.md) for the instructions sent to connected agents.

## Parallel agents

Every MCP connection receives its own browser window, process group, and label (`Claude`, `Claude 2`, `Codex`, etc.). Sessions share your logged-in Brave profile without stepping on each other's pages:

- **Strict tab isolation:** Each session's `browser_tabs` list shows only its own tabs (numbered from `0`). Popups (`target=_blank`, `window.open`) belong to the parent session and close automatically when it exits or crashes.
- **Calm screen switching:** The viewer stays focused on one session instead of jumping around. When two or more agents run concurrently, use the **sessions** dropdown in the top bar to monitor or switch between them. Handover requests queue in order, and each agent's countdown starts only when its turn comes forward.

![The sessions dropdown listing Claude, Codex and Gemini with what each is doing](docs/images/sessions.png)

- **Idle reclamation:** Sessions inactive for 15 minutes hide from the dropdown; after 2 hours their tab is closed while keeping the MCP connection alive (reopened automatically on the next call). Tune via `RIDEALONG_IDLE_HIDE_MIN` and `RIDEALONG_IDLE_RELEASE_MIN` in `~/.config/ridealong/config.env` (`0` disables).
- **Subagents & orchestrators:** Isolation is per MCP connection. For parallel browser workers, spawn each worker as its own client process (e.g. separate `claude -p` or `codex exec` runs using `ridealong mcp`) so each gets a dedicated window.

## Reaching the viewer

Because the viewer controls a logged-in browser, it binds to `127.0.0.1` by default. `ridealong up` picks the best option automatically; override anytime with `--network`.

| Option | Setup | Best for |
|---|---|---|
| **Tailscale** *(recommended)* | Auto-detected. Exposes a private `https://` link on your tailnet. | Desktop, laptop, and phone access with zero open ports. |
| **SSH tunnel** | Default without Tailscale: `ssh -L 6086:127.0.0.1:6086 you@server`, then open `http://127.0.0.1:6086`. | Quick remote access with nothing extra to install. |
| **Your own proxy** | Point Cloudflare Tunnel or a reverse proxy (with your own auth) at `127.0.0.1:6086` and pass `--allow-host viewer.example.com`. | Existing self-hosted ingress setups. |
| **LAN** | `ridealong up --network lan` generates a secret HTTP link. | Trusted home networks only. |

> Never expose the viewer directly to the public internet without authentication in front of it.

## Connect any MCP client

Any client that can launch a local stdio MCP server works out of the box — point it at `ridealong mcp` (which starts the container if stopped) or `ridealong mcp --host` for host takeover mode.

`ridealong up` automatically configures Claude Code, Codex, Antigravity CLI, Gemini CLI, and Hermes when present. To register a client manually:

```bash
claude mcp add ridealong -- ridealong mcp --agent Claude      # Claude Code
codex mcp add ridealong -- ridealong mcp --agent Codex        # Codex
agy mcp add ridealong ridealong mcp --agent Antigravity       # Antigravity CLI
gemini mcp add ridealong ridealong mcp --agent Gemini         # Gemini CLI
```

For JSON-configured clients such as **Cursor** or **Claude Desktop**:

```json
{
  "mcpServers": {
    "ridealong": {
      "command": "ridealong",
      "args": ["mcp", "--agent", "Cursor"]
    }
  }
}
```

<details>
<summary>Client-specific notes (Windows, Codex headless, timeouts, ChatGPT)</summary>

- **Windows:** Register `node` directly with the path to `ridealong` (clients cannot invoke npm's `ridealong.cmd` without a shell). `ridealong connect` handles this automatically; manually, use `"command": "node", "args": ["C:\\Users\\you\\AppData\\Roaming\\npm\\node_modules\\@christian-gennari\\ridealong\\ridealong", "mcp", "--agent", "Cursor"]` (run `npm root -g` to confirm the path).
- **Tool timeout:** Set your client's MCP tool timeout above **11 minutes** so `browser_handover` / `desktop_handover` can wait up to 10 minutes for you (`ridealong connect` sets this for Codex and Hermes).
- **Headless Codex (`codex exec`):** Requires `default_tools_approval_mode = "approve"` under `[mcp_servers.ridealong]` in `~/.codex/config.toml` (`ridealong connect` sets this automatically).
- **ChatGPT web/desktop apps:** Only support remote MCP servers; use Codex instead so your browser is never exposed to the public internet.

</details>

## Files and localhost

- **Shared folder (`~/ridealong-files`):** The container mounts only `~/ridealong-files` for uploads and downloads. Agents always receive your host's real paths (including on Windows), and downloads are automatically matched back to the session that triggered them.
- **Reaching local dev servers:** Inside the container, `localhost` refers to the container itself. Agents reach services on your machine at `http://host.docker.internal:<port>` (works automatically on Docker Desktop; on Linux bind your server to `0.0.0.0`, or start Ridealong with `ridealong up --host-network` if you prefer sharing the host network stack).

## Architecture and development

```text
  MCP Clients (Claude, Codex, Cursor, Gemini, Hermes, ...)
        │  stdio (ridealong mcp)
        ▼
  MCP Wrapper  ──► @playwright/mcp (Brave CDP, per-session tab isolation)
        │      ──► ridealong-desktop serve (Rust: capture, input, AT-SPI2, overlay)
        │      ──► Skills / Routines / Memory store (local Markdown & JSON)
        ▼
  Viewer Server (:6086) ◄──► Web Viewer (noVNC + SSE + Steering + Voice + Guardrails)
```

- **Inside the container:** `ridealong-desktop init` (Rust PID 1 subreaper) supervises `Xvfb`, a lightweight XFCE desktop (`xfwm4`, `xfce4-panel`, `xfdesktop`; set `RIDEALONG_DESKTOP_SHELL=minimal` for the old matchbox shell), Brave, `ridealong-desktop serve`, `x11vnc`, and the viewer server — automatically restarting crashed components and reaping orphaned session processes. Only the viewer port leaves the container; VNC, the desktop driver socket, and Brave's CDP port stay internal.
- **Persistent state:** Brave's profile, skills, routines, and memory live under `~/.ridealong-browser`, surviving container rebuilds and updates.

### Testing and contributing

```bash
# Node test suites (CLI, viewer, shared, desktop, host, voice, skills, MCP, contracts)
npm test
npm --prefix viewer test
node --test shared/test/*.test.mjs docker/test/*.test.mjs desktop/test/*.test.mjs \
  host/test/*.test.mjs voice/test/*.test.mjs skills/test/*.test.mjs \
  mcp/test/*.test.mjs tests/contract/*.test.mjs

# Rust desktop driver tests
cargo test --manifest-path driver/Cargo.toml --locked

# Full container end-to-end smoke test (isolated instance; never touches your main install)
node scripts/smoke.mjs

# Live end-to-end checks against a running instance: session cleanup, window
# isolation, clipboard restore, browser tabs, Unicode typing, Stop and resume
node scripts/e2e-live.mjs        # RIDEALONG_NAME / RIDEALONG_PORT pick the instance

# Linux host takeover end-to-end on a virtual X11 display (Xvfb, xfwm4
# compositing, xfce4-panel, xfce4-terminal, xdotool, ImageMagick; release driver built)
RIDEALONG_E2E_DISPLAY=:142 RIDEALONG_E2E_PORT=16191 \
  RIDEALONG_E2E_CONFIG_DIR=/tmp/ridealong-host-e2e/config node scripts/e2e-host.mjs
```

To test a local build alongside your main Ridealong install without affecting it, use a named instance with dedicated ports:

```bash
ridealong --name dev up --build --port 6090
RIDEALONG_NAME=dev ridealong mcp --agent Dev
```

Named instances use isolated config (`~/.config/ridealong-dev`) and profile (`~/.ridealong-browser-dev`) directories and never alter `~/.local/bin` or your connected agents.

## Security

Treat Ridealong as giving your agents access to a logged-in browser, and sign in only to accounts you are comfortable delegating.

- **Prompt injection:** Agents read untrusted web pages and UI text. Ridealong instructs agents to treat page content as untrusted data, which reduces risk but cannot eliminate it — add [site rules](#site-rules) for sensitive domains.
- **Hardened container:** Runs as your unprivileged UID with a read-only root filesystem, `no-new-privileges`, and only `SYS_CHROOT` (preserving Brave's own sandbox via `docker/seccomp.json`). Even a full browser + container escape only reaches `~/.ridealong-browser` and `~/ridealong-files`.
- **Unencrypted profile passwords:** Because no desktop keyring is unlocked at container boot, passwords saved in Brave are stored unencrypted in `~/.ridealong-browser` and readable by processes running as your user. Keep high-value and payment accounts out of this profile.
- **Docker group trust:** Anyone in the `docker` group is effectively root on Linux and can exec into containers.
- **Viewer access & origin protection:** The viewer has no built-in password (aside from the secret URL token in LAN mode or host bearer token), and strictly validates `Origin` and `Host` headers to block cross-site access and DNS rebinding. Always keep it on loopback, Tailscale, or behind an authenticated reverse proxy.

## License

MIT. [noVNC](https://novnc.com/) (MPL-2.0) and [Inter](https://rsms.me/inter/) (OFL) are bundled under their respective licenses.
