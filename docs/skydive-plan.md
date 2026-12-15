# RideAlong: Linux-first Skydive-class desktop computer-use platform

## 1. Goal & Product Vision

RideAlong today is a real, logged-in Brave browser in a locked-down Docker container, driven by any MCP client, watched live in a web viewer, with human handover, site approval rules, push alerts and parallel agent sessions. That foundation already covers the hardest product pieces of a desktop agent: model-agnostic MCP integration, live viewing, human takeover and a safety approval loop.

This plan evolves RideAlong into a full-desktop computer-use platform with the capabilities of OpenAI Skydive and Incredible.one, built Linux-first and model-agnostic:

- **Full desktop control:** native Linux apps, file dialogs, terminals, system settings and browsers, not only CDP tabs.
- **Two runtime modes:** an upgraded isolated Linux desktop container as the safe default, and a native Linux host daemon that takes over the user's live X11 or Wayland desktop like Skydive.
- **Real-time native overlay:** click-through screen annotations (circles, arrows, labels, captions) and a floating control bar that work over native apps, plus a tutoring mode that explains without acting.
- **Human authority:** physical mouse or keyboard input pauses the agent immediately; double-`Esc` or Stop halts it; consequential actions pause for approval.
- **Persistent workflows:** local Markdown skills, routines and memory with a "Needs you" approval queue and strictness tiers.
- **Deterministic cleanup:** no leaked processes, windows, overlays, temporary files, clipboard clobbering or stuck modifier keys, even after `kill -9`.

### Product principles

1. **Human always wins.** Physical input takes priority over synthetic input. Stopping never requires the agent to cooperate.
2. **Isolated by default.** Container mode is the default for every MCP client; host takeover is explicit, local and opt-in.
3. **Semantic first, pixels as fallback.** Use CDP for web surfaces and AT-SPI2 for native UI trees before coordinate clicking.
4. **One tool surface, two runtimes.** The same MCP tools, viewer, approval engine, overlay protocol and cleanup contract serve both modes.
5. **Zero leftovers.** Every resource an agent creates is recorded in a ledger and removed when the session ends, crashes or is killed.
6. **Model-agnostic control plane.** Existing MCP clients (Claude Code, Codex, Gemini CLI, OpenCode, Hermes) keep working; voice and realtime models are optional providers, not dependencies.

### Product comparison

| Capability | Current RideAlong | OpenAI Skydive (Dec 2026) | Incredible.one | Target RideAlong |
|---|---|---|---|---|
| OS | Host CLI on Linux, macOS, Windows; runtime container on Linux | macOS only | macOS and Windows | Linux-first host runtime; container runtime on Linux, macOS and Windows through Docker |
| Execution target | Isolated Debian container with Brave | User's live macOS desktop | Local Chromium, local files, native apps | Mode 1: isolated Linux desktop container. Mode 2: live Linux X11/Wayland desktop |
| Model and client support | Model-agnostic MCP bridge | Proprietary ChatGPT models, Pro/Business | Voice-first bundled agent, custom MCP servers | Model-agnostic MCP plus optional pluggable realtime voice providers |
| Perception and action | CDP/Playwright DOM and screenshot loop | Continuous desktop video and raw audio tokens, reported 17x to 26x faster than screenshot loop | Browser extension plus accessibility and desktop control | Hybrid CDP plus AT-SPI2 semantic control, visual fallback, then continuous frame delta and audio |
| Native overlay and tutoring | Browser DOM cursor only (`ridealong-cursor/`) | Transparent click-through overlay with circles, arrows, labels and live explanations | Voice-led guidance, no full-screen native drawing layer | Native click-through overlay on X11 and Wayland, tutoring mode, floating control bar |
| Human takeover and stop | Viewer modes `auto`, `watch`, `control`; handover queue; client-side VNC lock | Human input priority, Stop button, double-`Esc`; caveat that mouse pause can be reclaimed | "Needs you" approval queue with strictness tiers | Server-enforced input lock, instant physical input priority, double-`Esc` kill switch, "Needs you" queue |
| Safety guards | Site host rules and approval before click/type | Pauses before consequential actions; two-stage real-time safety monitor | Standard, Careful and Strict tiers | Generalised app and action policies with tiers, consequential-action pause and optional second-stage monitor |
| Persistence | Shared Brave profile | Not documented as user-editable skills | Local Markdown agents, routines and skills | Local Markdown skills, routines, memory and schedules shared by both modes |
| Isolation and cleanup | Browser-only session model, known cleanup gaps | Live cursor hijack only; no isolated workspace mode documented | Desktop with local account access | Resource ledger per session, cgroups or process groups, no stuck input, deterministic teardown |

RideAlong's differentiation is the combination: open, model-agnostic, Linux-native host takeover, and a safe isolated desktop mode with the same tools.

## 2. Core Architectural Decisions & Surface Topology

### 2.1 Two runtime modes

#### Mode 1: Upgraded isolated Linux desktop container

This remains the default. The host CLI in `cli/` stays unchanged in shape, the runtime stays a Debian `bookworm-slim` container defined by `Dockerfile`, `compose.yaml` and `compose.host.yaml`, and agents reach it through `docker/ridealong-mcp`.

Changes:

- `docker/supervise.mjs` starts a full Linux desktop stack: `Xvfb :99`, `matchbox-window-manager`, `x11vnc`, `viewer/server.mjs`, a per-container D-Bus session bus, the AT-SPI2 accessibility bus and `ridealong-desktop` (X11 backend), plus Brave with CDP as today.
- The image adds `dbus`, `at-spi2-core`, `xclip`, `xdg-utils` and optional PipeWire libraries. Existing hardening stays: non-root user, `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges`, seccomp profile, `tmpfs` for `/tmp`.
- Native apps launch under the session runtime with a session ID environment marker, a per-session scratch home and process group. Brave keeps `/profile` and CDP as the fast path for web.
- The viewer shows the same X display over noVNC, now with server-enforced input locking, window focus reporting and native overlay annotations drawn on the X display itself.
- No cursor conflict: every agent, app and viewer interaction happens inside the container display.

#### Mode 2: Native Linux host daemon

A user-level daemon (`host/daemon.mjs` plus the `ridealong-desktop` Rust helper) runs on the user's Linux desktop as a systemd user service, started explicitly by `ridealong host start` and installed by `ridealong host install`. It takes over the live desktop like Skydive:

- **X11 sessions:** XShm/XGetImage capture, XTest input injection, EWMH window management, AT-SPI2, XInput2 raw event detection filtering out XTEST slave devices, ARGB override-redirect overlay with an empty XShape input region.
- **Wayland sessions:** `xdg-desktop-portal` `RemoteDesktop` and `ScreenCast` sessions with persisted `restore_token`, PipeWire capture stream, `libei` over the EIS socket (`ConnectToEIS`) for input, AT-SPI2 over D-Bus plus a compositor window-list bridge, kernel `evdev` inspection with sysfs filtering for physical human input, and click-through overlay surfaces.
- **Containment:** every spawned app, helper and terminal runs inside a transient systemd user slice and scope hierarchy, so stopping the session kills the whole cgroup tree through `systemctl --user stop` and Linux 5.14+ `cgroup.kill`.
- **Consent and scope:** host mode is one active screen lease at a time. Parallel agent sessions can queue, but only one session holds synthetic input. Host mode defaults to stricter approvals than container mode.

#### Shared Desktop Driver and Session Runtime

Both modes implement the same contracts. The Node control plane in `mcp/ridealong-mcp.mjs`, `viewer/server.mjs` and `host/daemon.mjs` never talks to X11, Wayland, PipeWire, AT-SPI2 or evdev directly. It talks JSON-RPC over a Unix socket to `ridealong-desktop`, and uses shared session modules:

| Contract | Responsibility | Where it lives |
|---|---|---|
| `DesktopDriver` | Capabilities, capture, input, windows, semantic tree, overlay, input-state release | Rust binary `driver/` with X11 and Wayland backends selected at runtime |
| `SessionRuntime` | Session lifecycle, leases, tool routing, approval checks, transport to viewer | `shared/session-runtime.mjs` used by `mcp/`, `host/`, `viewer/` |
| `ResourceLedger` | Record and tear down every resource owned by a session | `shared/ledger.mjs` with backend adapters for container and host |
| `PolicyEngine` | App, window, host and action-class rules with strictness tiers | `shared/policy.mjs` consumed by `viewer/server.mjs` and `mcp/ridealong-mcp.mjs` |
| `OverlayProtocol` | Drawing commands, control bar state, capture-sync RPC | `shared/overlay-protocol.mjs` and `driver/src/overlay/` |
| `ViewerTransport` | Frames and input from container RFB or host frame stream to the viewer | `viewer/server.mjs` plus host WebSocket frame bridge |

The MCP tool surface is identical in both modes. A `desktop_capabilities` call reports what the active backend supports, for example whether window semantic trees, annotation overlay or Wayland portal persistence are available. Unsupported calls return a clear capability error instead of failing obscurely.

### 2.2 Surface topology

| Component | Existing or new path | Container mode | Host mode |
|---|---|---|---|
| Host CLI | `cli/main.mjs`, `cli/connect.mjs`, `cli/lib.mjs` | Unchanged Docker commands plus new resolution and profile options | New `ridealong host install`, `start`, `stop`, `status`, `uninstall`, `mcp` wiring |
| Viewer | `viewer/server.mjs`, `viewer/public/` | Serves UI, RFB WebSocket proxy with server-side input filter, state and approvals | Same UI and approval endpoints; frame stream and input WebSocket from `host/daemon.mjs` |
| MCP bridge | `mcp/ridealong-mcp.mjs` | Keeps Playwright proxy, adds `desktop_*` tools routed to driver socket | Routes `desktop_*` to driver socket; browser tools only when host browser CDP is explicitly enabled |
| Supervisor | `docker/supervise.mjs`, `docker/ridealong-mcp` | Starts and restarts services in dependency order, spawns session process groups | Replaced by `host/daemon.mjs` plus systemd user unit `host/units/ridealong-host.service` |
| Desktop primitives | New Rust crate `driver/` | X11 backend under `Xvfb` | X11 or Wayland backend on live session |
| Session runtime | New `shared/` modules copied to `/app/shared` in image | In-container runtime | Node daemon runtime |
| Overlay | New `driver/src/overlay/` plus protocol in `shared/` | X11 ARGB override-redirect overlay over Xvfb | Wayland layer-shell or X11 override-redirect overlay, plus control bar |
| Voice gateway | New `voice/` package | Optional; shares session runtime | Optional; shares session runtime |

### 2.3 Hybrid perception and action

The driver exposes three layers, used in this order:

1. **Semantic browser fast path (`browser_*`):** existing `@playwright/mcp` through CDP remains the best path for web pages. It gives DOM refs, reliable text entry and no coordinate drift.
2. **Semantic native path (`desktop_snapshot` refs):** AT-SPI2 tree for native GTK/Qt/Electron apps, joined with window metadata from EWMH or the compositor bridge. Elements carry role, name, bounds in desktop coordinates, actions and a short-lived ref token. `desktop_click({ ref })` uses the AT-SPI `Action` interface when available and falls back to coordinate input.
3. **Visual fallback:** `desktop_screenshot` plus coordinate actions when the app has no accessibility tree, such as canvas apps, games, custom-rendered UIs or terminal content. Terminals and editors without good trees work here.

Coordinate rules are explicit in `shared/desktop-protocol.mjs`: all driver inputs and outputs use virtual desktop pixels, one origin at the top-left of the primary screen. Window-relative coordinates are converted in one place. Wayland buffer scale, fractional scaling and multi-monitor offsets are normalised by the driver before coordinates reach tools. Screenshots embed pixel dimensions so the agent can verify scale.

Phase 4 adds a continuous loop on top of this request-response model: dirty-region frame deltas, optional audio tokens and a streaming voice gateway. Existing MCP tools still work without a realtime model.

### 2.4 Session, lease and safety model

Sessions are no longer browser tab bundles. A session owns a lease on the input path and a ledger of resources.

- **Modes:** existing `auto`, `watch`, `control` remain, including `locked()`, `canAct()` and `held()` semantics in `viewer/server.mjs`. Add a host-specific state `HUMAN_ACTIVE` triggered by physical input and a global `PANIC` state.
- **Leases:** `POST /api/control/lease` grants screen or input ownership to a viewer connection or agent session. Every synthetic input operation checks the lease in the driver immediately before injection, not only at tool-call entry. Revoking a lease aborts queued actions and releases held keys and buttons.
- **Single owner on host:** host mode has one input lease at a time. Other sessions may still observe, plan or queue tool calls.
- **Parallel sessions in container:** container mode keeps parallel sessions as today. Windows and launched processes map to sessions through `RIDEALONG_SESSION_ID`, process group registration and `_NET_WM_PID` to process lookup.
- **Approvals:** `PolicyEngine` keeps existing host allow/block rules and `POST /api/gate`, then adds desktop scopes: app name, window title pattern, process path and action class (delete, send, purchase, install, privilege, security setting, clipboard exfiltration, host escalation). Strictness tiers Standard, Careful and Strict decide which classes always pause.
- **"Needs you" queue:** viewer turns extend to approvals, handovers and blocked routines, grouped per session with a queue count. Push and `notify()` from `viewer/server.mjs` are reused.

### 2.5 Driver runtime choice

The desktop helper must use X11/XShm/XTest/XInput2/XShape, AT-SPI2 over D-Bus, Wayland client and layer-shell protocols, PipeWire, EIS/`libei`, `evdev` and `prctl`. Three implementation paths were considered:

| Option | Strengths | Weaknesses |
|---|---|---|
| Pure Node plus system CLI tools (`xdotool`, `wmctrl`, `scrot`, `xclip`, `gdbus`) | Fastest prototype, no build toolchain | Races and parsing fragility; no XInput2 raw device filtering; no AT-SPI2 event or action precision; poor PipeWire and EIS support; synchronous spawning limits click throughput; no ARGB XShape overlay control |
| Node native addon or FFI (`koffi`, N-API) | One language, direct calls | Fragile ABI and build matrix across distros, blocking calls on the event loop, unsafe memory handling for binary protocols, difficult cross-compilation in `Dockerfile` |
| Rust helper binary `ridealong-desktop` with Node control plane | Safe systems code, mature crates for X11 (`x11rb`), D-Bus (`zbus`), Wayland, PipeWire (`pipewire-rs`), EIS, `evdev`; single binary; no runtime | Adds a Rust build stage to `Dockerfile` and per-arch release binaries; contributors need basic Rust |

**Recommendation:** build the Rust binary `driver/` exposing JSON-RPC over a Unix socket, keep all orchestration, MCP, viewer, CLI and policy in Node. Use `x11rb` for X11 and XInput2, `zbus` for AT-SPI2 and portals, `wayland-client` plus `wlr-layer-shell` for Wayland, `pipewire-rs` for capture, a pure-Rust EIS client for `libei`, and `evdev` plus `uinput` for raw input and fallbacks. The Docker image builds the binary in a Rust stage (`FROM rust:1-bookworm AS driver-build`) and copies only `/usr/local/bin/ridealong-desktop`; the host installer ships a Linux binary matching the CLI version with documented runtime libraries (`libpipewire-0.3-0`, `libdbus-1-3` if required).

Keep a debug-only fallback path in the driver for `xdotool`-style diagnostics, never as the production action path. The same binary includes two small non-driver modes: `ridealong-desktop init` for container subreaper duties and `ridealong-desktop keeper` for host session lifetime.

## 3. Cleanup, Containment & Failure-Mode Architecture

Cleanup is a first-class product contract, not a best-effort handler. The existing code has seven concrete gaps, listed in section 3.5, and every one is closed in the roadmap.

### 3.1 Invariants

1. **Nothing an agent starts outlives its session.** Processes, windows, tabs, overlays, temporary files and portal sessions are owned and removed.
2. **No stuck input.** Every synthetic key press, modifier hold, mouse button press and drag is tracked and released on pause, preemption, revoke, panic, teardown and crash recovery.
3. **Server knows, client does not decide.** Control locks, input permissions and teardown status are enforced by `viewer/server.mjs`, `host/daemon.mjs` and the driver. Viewer JavaScript is display and UX only.
4. **Close before drop.** The viewer keeps a session in a `closing` state until resource teardown is acknowledged or its deadline expires, then removes it.
5. **Teardown is idempotent and journaled.** A persisted ledger lets a restarting daemon or supervisor finish a teardown interrupted by crash or `kill -9`.
6. **Failure is bounded.** Every teardown stage has a deadline, retries and a hard-kill fallback. No wait depends on a dead agent sending one last message.

### 3.2 Session resource ledger

`shared/ledger.mjs` maintains one record per session. The record is written atomically (`.tmp` plus rename, `fsync`) to `/tmp/ridealong/ledger/<session>.json` in the container and `$XDG_RUNTIME_DIR/ridealong/ledger/<session>.json` on the host. Every child process gets `RIDEALONG_SESSION_ID` in its environment as a secondary marker; cgroups and process groups remain the authoritative ownership source.

| Resource | Recorded fields | Container mechanism | Host mechanism |
|---|---|---|---|
| Process tree | Root PID, process group IDs, session ID, env marker, cgroup unit name if any | Process group per launch plus subreaper tracking | systemd transient slice, scopes and unit names |
| Browser tabs | CDP target IDs, opener IDs, browser context or window ID, pending close retries | CDP target subscription and close API | Only when host browser CDP is explicitly enabled |
| Windows | X11 window IDs and PIDs or Wayland surface identity, title, class, close state | EWMH `_NET_CLIENT_LIST`, `_NET_WM_PID` | X11 or compositor bridge, plus cgroup PID match |
| Input state | Keys down in press order, mouse buttons down, active drag, active synthetic device handle | XTest key and button state | libei devices or uinput devices, XTest state |
| Overlay | Surface IDs, layer shells, control bar instance | X11 windows with empty input shape | Wayland layer surfaces, X11 override-redirect windows |
| Temp and scratch files | Per-session home, runtime dir, cache dir, downloads attributed to session | `/tmp/ridealong/<session>/` | `$XDG_RUNTIME_DIR/ridealong/sessions/<session>/` |
| Clipboard | Snapshot before agent writes, whether current clipboard still equals agent content | X11 selection tracker | X11 selection tracker or `wl-paste` bridge |
| Portal and streaming sessions | Portal session handle, restore token, PipeWire node and fd, EIS fd, viewer WebSocket IDs | VNC WebSocket connections by session | `org.freedesktop.portal.Session.Close`, stream and EIS close |
| Approvals and turns | Pending turn IDs, approval cache entries | Viewer state plus ledger reference | Viewer state plus ledger reference |

### 3.3 Container mode containment and teardown

**Process containment.** `docker/supervise.mjs` and `mcp/ridealong-mcp.mjs` currently spawn direct children only. Replace this with three layers:

1. **Subreaper init.** `ridealong-desktop init` runs as the container entrypoint (`Dockerfile` `ENTRYPOINT`) and spawns `node /app/supervise.mjs`. It sets `PR_SET_CHILD_SUBREAPER` so orphaned grandchildren reparent to a process that knows session ownership instead of only Docker's `init: true` reaper. It registers process groups by session ID, reaps all zombies and kills registered groups when a session ends or its supervisor dies. `compose.yaml` can keep `init: true` harmlessly.
2. **Process groups.** Every service in `SERVICES`, every Playwright MCP child and every `desktop_launch` app is spawned with `detached: true`, making it a process group leader. Kills target `-pid`, never only the direct child. `docker/supervise.mjs` service shutdown sends `SIGTERM`, waits a bounded grace period, then sends `SIGKILL` to the group.
3. **Optional cgroup v2.** When the container has a writable delegated cgroup mount, the init creates `/sys/fs/cgroup/ridealong/<session>` children and uses `cgroup.kill`. This is an enhancement, not the baseline, because `compose.yaml` runs with a read-only rootfs and non-root user and cgroupfs is not guaranteed writable. Process groups plus subreaper are mandatory and always tested.

**Ordered teardown pipeline for one session:**

1. Mark session `draining` in viewer and ledger. Reject new tool calls.
2. Cancel in-flight tool calls and pending approval turns. Notify MCP bridge if still alive.
3. Release all held keys and mouse buttons through the driver, end drags, and destroy synthetic input devices. Verify the input state is empty.
4. Close owned windows: send `WM_DELETE_WINDOW`, wait up to 3 s, then `SIGTERM` the owning process group, wait up to 5 s, then `SIGKILL` the group. Repeat verification until no owned window remains or deadline hits.
5. Close owned CDP targets with retry and escalation. If a target close fails, retry with backoff, then fall back to closing the whole browser window created for that session.
6. Stop driver helper connections, overlay coordinates and AT-SPI clients for the session.
7. Remove `/tmp/ridealong/<session>/` scratch directories. Keep user files in the shared folder but record attributed downloads in activity.
8. Restore clipboard only if the current clipboard still matches content the agent wrote; never clobber a human copy made later.
9. Verify no process in the session process group or with `RIDEALONG_SESSION_ID` remains, and that no registered window exists.
10. Mark ledger `verified`, then delete the ledger file and finally drop the session from the viewer. On verification failure, keep session in `closing`, schedule retry, and log a cleanup incident.

**Xvfb and dependency recovery.** `docker/supervise.mjs` models services as a dependency graph: `display` before `windows`, `vnc`, `brave` and `ridealong-desktop`; `viewer` independent. When `display` exits, stop dependents in reverse order with bounded timeouts, clear stale X lock and socket, restart `display`, wait for the socket, then restart dependents in order. When `windows` (matchbox) exits, restart it without touching apps. When Brave exits, existing profile preparation runs again and sessions that lost CDP targets are marked as needing re-registration. Viewer outage does not kill apps; viewer on return reconciles from ledgers and heartbeat.

**Display and profiles.** Initial resolution comes from `RIDEALONG_RESOLUTION` as today. If XRandR resize works under the running `Xvfb`, `desktop_display` can change it live; otherwise resize triggers an ordered display restart only after active sessions drain or on explicit user action. Each non-browser app gets `HOME=/tmp/ridealong/<session>/home` with a GTK bookmark to the shared folder, while Brave keeps `/profile` for login persistence. Profile cache directories (`Cache`, `Code Cache`, `GPUCache`, `Crashpad`, `ShaderCache`) are pruned safely on startup and on schedule; profile size is reported in viewer health. The existing `pruneFiles()` pattern extends to per-session scratch and aged RideAlong-generated screenshots or logs, never user files.

**D-Bus, AT-SPI2 and audio.** `docker/supervise.mjs` starts a container session D-Bus (`dbus-daemon --session`) and AT-SPI2 bus (`at-spi-bus-launcher`) with `GTK_MODULES=gail:atk-bridge` and `NO_AT_BRIDGE=0` in launched apps. AT-SPI registry addresses are shared with `ridealong-desktop`. Optional PipeWire null-sink and microphone bridge arrives in Phase 4; no portal stack is required in X11 container mode because input, capture and windows are direct X11.

**Server-enforced input lock.** `viewer/server.mjs` currently checks host, token and origin on `/websockify`, then relays bytes blindly. Add an RFB framing proxy in the `server.on("upgrade")` handler: negotiate RFB version, security type None, ClientInit and ServerInit, then parse client-to-server messages per RFB 3.8: SetPixelFormat (0), SetEncodings (2), FramebufferUpdateRequest (3), KeyEvent (4), PointerEvent (5) and ClientCutText (6). KeyEvent, PointerEvent and ClientCutText are forwarded only when the connection holds an input lease matching `state.mode` and the followed session. Otherwise input messages are dropped and counted; repeated violations close the socket. FramebufferUpdateRequest, SetPixelFormat and SetEncodings always pass. The token and same-origin checks stay. `rfb.viewOnly` in `viewer/public/app.js` remains as UI affordance only.

### 3.4 Native host mode containment and teardown

**Slice and scope hierarchy.** For each session, `host/daemon.mjs` creates a transient systemd user slice `ridealong-<session>.slice` through the user manager (transient unit via D-Bus, or a persistent template slice when transient slices are unavailable), then launches all apps and helpers with `systemd-run --user --scope --slice=ridealong-<session>.slice --unit=ridealong-<session>-<n>.scope`. Each launch gets its own scope inside the session slice, so systemd knows every process, including double-forked children that stay in the cgroup. Apps that would normally D-Bus-activate services are launched with a private `dbus-run-session` bus when they do not need desktop portals, so activation cannot escape the slice onto the user's main bus. Portal-dependent apps are noted as a residual risk: their activated services run on the user bus, so the daemon records portal document handles and closes them, and policies warn on portal-spawned helpers that leave the slice. The keeper process for the session lives in a transient service unit `ridealong-session-<session>.service` inside the slice with `KillMode=control-group` and `TimeoutStopSec=5s`.

**Teardown:**

1. `POST /api/control/revoke` and driver lease revoke stop new synthetic input and release all held keys, buttons and libei or uinput devices first.
2. Close portal session (`org.freedesktop.portal.Session.Close`), close EIS fd, tear down PipeWire stream and remove overlay surfaces.
3. `systemctl --user stop ridealong-<session>.slice`. If the slice is still populated after 5 s, enumerate cgroups under it and write `1` to each `cgroup.kill` (Linux 5.14+). If the kernel is older, recursively freeze and signal processes in each cgroup.
4. Remove scratch directories under `$XDG_RUNTIME_DIR/ridealong/sessions/<session>`, remove temp dirs created by the session, restore clipboard conditionally as in container mode.
5. Verify the slice is gone or empty, no PID from the ledger exists, no layered overlay surfaces remain and input devices are destroyed. Drop the session from the viewer.

**Crash safety on host.** If the daemon or an MCP bridge is killed with `SIGKILL`, session units are bound to the daemon unit (`BindsTo` on transient units where supported) and the in-slice keeper watches its control socket; when the socket closes without a clean goodbye, the keeper stops its own slice with `systemctl --user stop` or writes its own delegated `cgroup.kill`. The driver's raw-input watcher and double-`Esc` listener runs on its own thread with no dependency on the Node event loop. Portal grants use `persist_mode` and `restore_token`, stored with mode `0600` under `~/.local/state/ridealong/`.

### 3.5 Closing existing RideAlong cleanup gaps

| # | Current gap and code | Closure | Phase |
|---|---|---|---|
| 1 | Dead agents wait up to 35 s (`SESSION_LOST_MS` in `viewer/server.mjs`); popups opened after last heartbeat escape; `POST /api/session/end` calls `dropSession(id)` without waiting for tab close; `closeTab()` swallows CDP failures without retry; `finish()` in `mcp/ridealong-mcp.mjs` runs `closeOwnTabs` and `/api/session/end` in parallel | MCP pipe EOF and init reaper signal immediate death; viewer keeps `closing` sessions until teardown acknowledged; heartbeat timeout becomes a 10 s configurable backstop; popup discovery uses CDP `Target.setDiscoverTargets` subscription per session plus opener adoption at teardown; close retries with backoff and window-close fallback; end endpoint awaits teardown | Phase 0 |
| 2 | `mcp/ridealong-mcp.mjs` spawns Playwright directly; `docker/supervise.mjs` tracks direct children only; `stop()` sends `SIGTERM` with no `SIGKILL` escalation; `Xvfb` restart does not coordinate dependents | Subreaper init, per-child process groups (`detached: true`), negative-PID kill, SIGTERM then SIGKILL escalation, dependency-ordered service restarts, ledger-driven orphan sweep | Phase 0 and Phase 1 |
| 3 | `sessions` Map tracks only `target` and `tabs`; no PIDs, process groups, cgroups, X11 or Wayland windows, `xdg-open` helpers, file dialogs, clipboard or held modifiers | `ResourceLedger` records every resource kind with backend adapters; window to PID to session mapping; env marker plus cgroup or process group ownership; startup and teardown reconciliation | Phase 0 foundation, Phase 1 and Phase 2 complete |
| 4 | `rfb.viewOnly` in `viewer/public/app.js` is the only lock; `/websockify` relays input regardless of viewer mode | Server-side RFB framing filter in `viewer/server.mjs` tied to input leases; drop and log input when locked; automated protocol tests | Phase 1 |
| 5 | `gate()` in `mcp/ridealong-mcp.mjs` checks control only per tool call; native window focus is not reported to the viewer | Driver-level lease check before every event injection, abort and release on revoke, active window reported through `/api/session/focus` and viewer events; physical input priority overrides instantly | Phase 1 for container control and focus, Phase 2 for host human priority |
| 6 | Fixed `Xvfb` resolution; read-only rootfs with ephemeral `/tmp` and `/tmp/home`; unbounded `/profile` and shared folder growth; no D-Bus user session, portal, audio or GPU in container | Configurable resolution plus live XRandR or ordered restart; per-session scratch dirs and cleanup; profile cache pruning and size reporting; container D-Bus and AT-SPI2 buses; optional PipeWire audio and GPU passthrough flags in `compose.yaml` | Phase 1 basics, Phase 4 audio and streaming |
| 7 | `ridealong-cursor/` is a Chromium DOM overlay and cannot draw over native Linux apps | Native overlay renderer in `driver/src/overlay/` for X11 and Wayland with capture-sync and click-through input regions | Phase 3 |

### 3.6 Crash recovery, watchdog and startup sweep

**Container startup sweep.** `ridealong-desktop init` and `docker/supervise.mjs` on boot remove stale `/tmp/.X99-lock` and `/tmp/.X11-unix/X99`, kill any PID or process group from leftover ledger files under `/tmp/ridealong/ledger/` that are not current, delete stale per-session directories, clear leftover overlay windows by starting `Xvfb` fresh, and reset AT-SPI and D-Bus to fresh buses. Because `/tmp` is a tmpfs in `compose.yaml`, power loss or container restart already clears it; the sweep also covers in-place supervisor restarts.

**Host startup sweep.** On daemon start, `host/daemon.mjs` lists systemd user units and slices matching `ridealong-*`, stops any session slice whose owning daemon PID is gone, removes stale ledger files and scratch directories, releases stale X11 grabs if any, and removes stale Wayland overlay sockets or process leftovers. Power loss ends all transient units and the user session; next start removes stale scratch files and failed transient unit records. Clipboard content cannot be restored after power loss; ledger documents this limitation and never claims otherwise.

**Watchdogs.** The driver watchdog checks the parent control socket, viewer lease and input-state invariant every second. If a held key or button outlives the tool call that pressed it beyond the allowed hold window, the watchdog releases it and logs an incident. If the daemon dies, watchdog threads release synthetic devices before exiting. The viewer watchdog reconciles sessions, closing ledgers and retries failed closes. A double-`Esc` or Stop request takes the panic path directly: revoke all leases, release all input, destroy active synthetic devices, cancel in-flight tools, notify the viewer, and keep the desktop state intact unless the user chooses "Stop and end session".

### 3.7 Teardown verification

Each backend implements `verifyClean(sessionId)` returning structured results:

- **Processes:** no live PID in the session cgroup or process group; no process with `RIDEALONG_SESSION_ID=<id>` found in `/proc` scans where permitted.
- **Windows and tabs:** no X11/Wayland window mapped to the session's PIDs; no CDP target in the session's tab set.
- **Input:** XQueryKeymap and button state match pre-session state for keys the session pressed, or libei/EIS device disconnected and uinput device destroyed; no ledger entry reports a held key.
- **Overlay and transport:** no overlay surface IDs, control bar instances or WebSocket connections remain.
- **Files and clipboard:** scratch directories absent; clipboard restored only under the conditional rule.

Verification results are logged and exposed in `/api/health` and `ridealong status` counters (active sessions, closing sessions, cleanup incidents).

## 4. Phased Roadmap

| Phase | Outcome | Main backends | Cleanup milestone |
|---|---|---|---|
| 0 | Browser sessions clean up instantly and reliably | Container browser stack | Closes gaps 1 and 2, ledger foundation |
| 1 | Full native Linux desktop inside the RideAlong container | Container X11, AT-SPI2, X11 input and windows | Closes gaps 3, 4, 5, 6 for container mode |
| 2 | Live Linux host takeover daemon | Host X11 and Wayland portal, PipeWire, `libei`, systemd slices | Closes gap 3 and host containment, instant human priority |
| 3 | Native click-through overlay, tutoring, control bar, approval guardrails | Both modes | Closes gap 7, overlay and approval cleanup |
| 4 | Continuous frame delta streaming, voice and steering | Both modes | Streaming session and audio resource cleanup |
| 5 | Persistent skills, routines, memory, macOS and Windows backends | Both modes plus macOS and Windows | Skill and routine sandbox cleanup |

### Phase 0: Cleanup & Foundation Hardening

#### Objective and user-visible outcome

Sessions end cleanly within seconds whether an agent exits normally, crashes, is killed with `SIGKILL` or loses its connection. Closing a session never leaves its tabs open, and the browser never waits 35 seconds to notice a dead agent. Supervised services recover in a defined order, and container shutdown leaves no process behind.

#### Components and files

- `shared/ledger.mjs` and `shared/session-runtime.mjs`: ledger schema, lifecycle state machine, persisted atomic writes.
- `mcp/ridealong-mcp.mjs`: immediate death notification, `finish()` ordering, popup target subscription, teardown acknowledgement, Playwright child spawned as process group leader.
- `viewer/server.mjs`: `closing` session state, awaited teardown, retry queue for failed CDP closes, configurable shorter `SESSION_LOST_MS` backstop, new `/api/session/teardown-ack`, `/api/session/closing` handling in `view()` and health.
- `docker/supervise.mjs`: process group spawning for `SERVICES`, `stop()` escalation to `SIGKILL`, dependency-ordered restart including Xvfb dependents.
- New `driver/` Rust crate skeleton with `init` subcommand (`driver/Cargo.toml`, `driver/src/main.rs`, `driver/src/init.rs`); `Dockerfile` builds it and uses it as entrypoint spawning `/app/supervise.mjs`; `compose.yaml` updated if needed.
- Tests: `mcp/test/bridge.test.mjs`, `viewer/test/server.test.mjs`, new `shared/test/ledger.test.mjs`, `driver/tests/init.rs`, extension of `scripts/smoke.mjs`.
- `mcp/test/fake-playwright.mjs` extended for popup and close failure scenarios.

#### Technical mechanics and edge cases

- MCP bridge monitors its stdin EOF and parent death signal; on either it starts teardown immediately and kills the Playwright process group. It posts `/api/session/end` only after closing tabs, and waits for the viewer's teardown result. The viewer still closes tabs itself if the bridge disappears without a goodbye, using the persisted tab list in the ledger.
- Popup tracking moves from heartbeat snapshots to a CDP target subscription per session: `Target.setDiscoverTargets` and opener chains tracked continuously. Tabs discovered at teardown are still closed.
- `POST /api/session/end` transitions the session to `closing`, schedules close retries and only drops the session after verification or deadline; the drop function no longer deletes session state before asynchronous closes.
- Close escalation for tabs: CDP `/json/close/<target>` retry, then Playwright tab close, then close the browser window that holds the session's tabs. Failed closes are retried with backoff up to the teardown deadline.
- `viewer/server.mjs` keeps `/api/session/beat` accepted during `closing` only to update resources, not to revive the session.
- Supervisor dependency graph: `display` failure stops `windows`, `vnc`, `brave` and future `ridealong-desktop` before restarting `display`; `stop()` sends `SIGTERM` to all groups, waits up to 10 s total, then `SIGKILL`s remaining groups and exits.
- `ridealong-desktop init` handles `PR_SET_CHILD_SUBREAPER`, SIGCHLD reaping loop, session group registry over a small Unix socket or shared state file, and forwards SIGTERM and SIGINT to the supervisor with a hard deadline.

#### Cleanup guarantees introduced

- Dead MCP bridge causes cleanup within 1 to 2 seconds instead of 35 seconds.
- Sessions close tabs before dropping state; failed closes are retried and escalated.
- Every browser child runs in its own process group; supervisor shutdown kills entire groups with escalation.
- Orphaned grandchildren are reaped by the subreaper, not lost.
- Xvfb restarts happen in dependency order with dependents stopped and restarted.

#### Verification and acceptance tests

- `viewer/test/server.test.mjs`: fake CDP with a target that fails close twice then succeeds; assert session remains `closing` and tab is closed before drop; assert input endpoints still require leases as prepared for Phase 1.
- `mcp/test/bridge.test.mjs`: kill bridge process while Playwright child has a grandchild process; assert all PIDs gone within 2 seconds and viewer received teardown sequencing.
- Popup opened after the last heartbeat is discovered through target subscription and closed.
- `driver/tests/init.rs` or a container test: double-forked orphan is reparented to init and reaped; session group kill removes grandchildren.
- `scripts/smoke.mjs`: start container, start session, launch a session process that spawns a background sleep child, kill MCP with `SIGKILL`, assert the sleep and its descendants disappear; `docker compose stop` exits with no processes alive inside container name space.
- `docker/supervise.mjs` unit test with fake services: kill `Xvfb`, assert dependents stop and restart in order after display socket exists; assert SIGKILL fallback when a service ignores SIGTERM.

#### Delegation complexity

- DeepSeek `high`: ledger schema and atomic writes, viewer closing state and retry queue, supervisor dependency graph, tests and `scripts/smoke.mjs` updates.
- DeepSeek `max`: concurrency review of teardown races, subreaper Rust init and signal handling, popup target subscription edge cases with existing tab filtering logic in `mcp/ridealong-mcp.mjs`.

### Phase 1: Full Linux Desktop in RideAlong Container

#### Objective and user-visible outcome

Agents can open and use native Linux desktop apps inside the isolated RideAlong container: launch an app, inspect its window and accessibility tree, click, type, drag, scroll, manage windows and handle file dialogs, while the viewer shows everything live. The viewer lock is enforced by the server, not the browser, and ending a session cleans up every app, window, helper and temporary file deterministically.

#### Components and files

- `driver/` Rust crate additions:
  - `driver/src/rpc.rs`: JSON-RPC server over Unix socket (`/tmp/ridealong/desktop.sock` in container tmpfs; `$XDG_RUNTIME_DIR/ridealong/desktop.sock` on host) with capability reporting.
  - `driver/src/x11/capture.rs`: XShm and XGetImage capture.
  - `driver/src/x11/input.rs`: XTest mouse, keyboard, scroll and hold tracking.
  - `driver/src/x11/windows.rs`: EWMH window list, active window, focus, move, resize, close, PID lookup.
  - `driver/src/atspi.rs`: AT-SPI2 tree query, action invocation, editable text, focus events using `zbus`.
  - `driver/src/session.rs`: per-session input state, release-all and window ownership.
- `shared/desktop-protocol.mjs`: tool request and response types, element refs, coordinate types, error codes.
- New Node modules: `desktop/client.mjs` (Unix socket JSON-RPC client), `desktop/tools.mjs` (MCP tool implementations), `desktop/session-adapter.mjs` (container process launch, ledger hooks).
- `mcp/ridealong-mcp.mjs`: expose `desktop_capabilities`, `desktop_snapshot`, `desktop_screenshot`, `desktop_click`, `desktop_double_click`, `desktop_right_click`, `desktop_move`, `desktop_drag`, `desktop_scroll`, `desktop_type`, `desktop_key`, `desktop_windows`, `desktop_focus`, `desktop_launch`, `desktop_clipboard`, `desktop_wait`, `desktop_handover` (generalised handover; keep `browser_handover` as alias) with updates to `INSTRUCTIONS` and `HANDOVER_TOOL` text only where needed for compatibility.
- `viewer/server.mjs`: server-side RFB input filter in the `/websockify` upgrade path, control lease endpoints, `/api/session/focus` for active window, window and app listings in `view()`, health and cleanup counters.
- `viewer/public/app.js`, `viewer/public/index.html`, `viewer/public/style.css`: display active native window per session, focus status, server-rejected input feedback; follow `docs/design-system.md` tokens and keep all existing IDs and ARIA attributes.
- `docker/supervise.mjs`: D-Bus session bus, AT-SPI bus, `ridealong-desktop` service entry, resolution handling, per-session directory setup and pruning, ordered restart including desktop service.
- `Dockerfile`: Rust build stage, runtime packages `dbus`, `at-spi2-core`, `xclip`, `xdg-utils`, `xterm` (test app), optional `pipewire` runtime for Phase 4; copy `shared/` and `desktop/` to `/app/`.
- `compose.yaml`: optional environment for resolution, desktop app allowlist and per-session scratch limits; keep read-only rootfs and capability drops.
- `cli/main.mjs`, `cli/lib.mjs`: optional `--resolution` changes and `ridealong status` cleanup counters; `ridealong connect` instructions text updated for desktop tools if needed.
- Tests: `driver/tests/` integration tests run under Xvfb in CI, `viewer/test/input-filter.test.mjs`, `mcp/test/desktop-tools.test.mjs`, `scripts/smoke.mjs` desktop scenarios.

#### Technical mechanics and edge cases

- **App launch:** `desktop_launch` takes an application ID from an allowlist built from installed `.desktop` entries or an explicit argv array, never a shell string. Spawn with `detached: true`, environment `RIDEALONG_SESSION_ID`, `DISPLAY=:99`, session D-Bus address, `HOME=/tmp/ridealong/<session>/home`, `GTK_MODULES=gail:atk-bridge` and `NO_AT_BRIDGE=0`, record PID and process group in the ledger from the start. Launch failures return stderr excerpts.
- **Window ownership:** map window to session by `_NET_WM_PID` to process group membership, then fall back to `RIDEALONG_SESSION_ID` through `/proc/<pid>/environ` when readable, then to window title match scoped to the session's app launch. Record ownership when first observed and update on new windows.
- **Snapshot and refs:** `desktop_snapshot` returns windows, focused window, AT-SPI tree with visible elements and bounds, plus refs valid for the snapshot generation and a TTL. Actions with stale refs fail with a clear re-snapshot message. `desktop_screenshot` captures full screen or a window region and hides the overlay for the capture (Phase 3 uses the same capture-sync hook).
- **Input:** XTest injection with press and release tracking per session in `driver/src/x11/input.rs`. Long key holds are bounded by the tool (for example 10 s max) and released by watchdog if the tool call dies. `desktop_type` supports text via clipboard paste when keyboard layout mapping is unreliable, with clipboard snapshot and restore in the ledger. `desktop_key` accepts named keys and combinations and validates key names against a fixed table.
- **Server-enforced RFB input lock:** `viewer/server.mjs` implements the RFB state machine for the client-to-server direction after handshake. It tracks the input lease of the viewer connection. In `watch` mode or in `auto` with no active handover, pointer and key messages are dropped and counted; input resumes when the viewer grants control. Input from the MCP/driver path is not affected by the viewer RFB filter because it does not pass through `/websockify`. Handle fragmented WebSocket frames and multiple RFB messages per frame. Reject unexpected protocol versions cleanly.
- **Control and focus:** `POST /api/control/lease` and `POST /api/control/revoke` update `state.mode` and followed session. Driver checks the lease token through the desktop client before each input operation and refuses with `control_locked` if revoked mid-tool. On revoke, driver releases all held keys and buttons immediately. `/api/session/focus` receives `_NET_ACTIVE_WINDOW` changes from the driver, maps them to sessions and updates the viewer highlight; inactive sessions keep working without stealing focus unless they hold the screen lease.
- **Resolution:** initial resolution stays configurable. Try XRandR mode and framebuffer resize on `Xvfb`; if unsupported, return a clear error and require ordered display restart. Never resize while a tool call is injecting input.
- **Cleanup extras:** session teardown closes windows through the pipeline in section 3.3 before killing process groups. AT-SPI clients are closed, temp homes removed, clipboard restored conditionally. Xvfb death stops the desktop service and MCP tool connections report a transient display error; after restart, sessions re-snapshot windows because old refs are invalid.
- **Existing tests and current behavior:** keep Playwright tool behavior unchanged, including tab filtering in `mcp/ridealong-mcp.mjs`. New desktop tools must not interfere with `overlay()` messages used by `ridealong-cursor/`.

#### Cleanup guarantees introduced

- Every native app and helper belongs to a session process group and ledger entry; closing a session closes windows, escalates to SIGKILL if needed, removes scratch files and verifies no process remains.
- Held keys and mouse buttons are released on tool timeout, control revoke, handover and teardown.
- Server-side VNC lock prevents input when the viewer says locked; bypassing `rfb.viewOnly` has no effect.
- Xvfb restart coordinates desktop service, VNC, matchbox and Brave; no service connects to a dead display.

#### Verification and acceptance tests

- Rust integration tests under `Xvfb` (CI job in `.github/workflows/ci.yml`):
  - Launch `xterm` through `desktop_launch`, type text with `desktop_type`, read content through AT-SPI or screenshot assertion, close window through `desktop_windows`, assert process gone.
  - Start drag with mouse button held, kill the driver client mid-action, assert button released in XQueryKeymap state and no drag remains.
  - EWMH test: two windows, activate each, assert active window title and `_NET_WM_PID` mapping.
- `viewer/test/input-filter.test.mjs`: fake RFB server and WebSocket client; send PointerEvent and KeyEvent while locked and assert bytes are not forwarded, then grant control and assert forwarding; fragmented frames and multiple messages per frame.
- Control revoke test: MCP tool starts a slow `desktop_type`, viewer revokes control, assert injection stops within 100 ms and held modifiers are released.
- `scripts/smoke.mjs` desktop scenario: from a fresh container, connect MCP, launch `xterm`, type command writing a file in shared folder, confirm file exists, `SIGKILL` MCP process, assert xterm window and PID gone within 5 seconds, scratch dir gone and no processes with session marker remain.
- Profile growth and scratch cleanup test: fill simulated cache and scratch files, run supervisor prune, assert caches pruned and user files in shared folder untouched.

#### Delegation complexity

- DeepSeek `high`: tool schemas and implementations in `desktop/tools.mjs`, ledger integration, viewer UI status changes, RFB filter tests, Dockerfile package updates, smoke test scenarios.
- DeepSeek `max`: Rust X11 capture/input/window module, AT-SPI2 tree traversal and ref stability, RFB binary protocol filter correctness, teardown ordering with concurrent app launches and Xvfb restart races.

### Phase 2: Native Linux Host Takeover Daemon

#### Objective and user-visible outcome

`ridealong host start` lets an agent take over the user's live Linux desktop with permission, on X11 or Wayland. The viewer shows the real desktop; the agent controls native windows; moving the physical mouse or typing immediately pauses the agent; double-`Esc` or Stop halts it. Ending a session stops all apps the agent launched, leaves no stuck keys and returns control to the user. Host mode is explicit, opt-in and stricter by default.

#### Components and files

- `driver/src/wayland/mod.rs`, `portal.rs`, `capture.rs`, `libei.rs`, `overlay.rs`, `windows.rs`: portal session setup and token persistence, PipeWire frame consumption, EIS/libei input, compositor window bridge, compositor fallbacks.
- `driver/src/x11/raw_input.rs`: XInput2 raw event monitoring filtering XTEST slave devices.
- `driver/src/evdev.rs`, `driver/src/uinput.rs`: physical input monitoring with sysfs virtual-device filtering, double-`Esc` detection, optional uinput fallback device with own sysname filtering and clean destroy.
- `driver/src/keeper.rs` plus host session lifecycle; `driver/src/panic.rs` independent watchdog thread.
- `host/daemon.mjs`, `host/systemd.mjs`, `host/containment.mjs`, `host/viewer-bridge.mjs`, `host/config.mjs`, `host/units/ridealong-host.service`.
- `shared/host-protocol.mjs`: frame packet format, input event format, lease states.
- `viewer/server.mjs`: host mode source switch, host frame WebSocket and input WebSocket with server-side lease checks, human-active banner state, panic endpoint `POST /api/panic`, host status in `/api/health`.
- `viewer/public/app.js`, `viewer/public/index.html`, `viewer/public/style.css`: render host stream, human-active and panic UI, host permission prompts, display selection.
- `cli/main.mjs`, `cli/lib.mjs`, `cli/connect.mjs`: `ridealong host install`, `start`, `stop`, `status`, `uninstall`, `enable`, `disable`; MCP client connection for host mode; systemd user unit installation under `~/.config/systemd/user/`.
- `mcp/ridealong-mcp.mjs`: detect host mode from environment or `--mode host`, route `desktop_*` to host daemon, expose `desktop_capabilities` including backend and fallback state.
- Tests: `driver/tests/host_x11.rs`, `driver/tests/wayland_headless.rs`, `host/test/*.test.mjs` with fake systemd and portal services, `scripts/host-smoke.sh`.

#### Technical mechanics and edge cases

- **Portal handshake:** `host/daemon.mjs` invokes the portal through `ridealong-desktop`. Sequence: `CreateSession` with `handle_token` and session handle token; `SelectDevices` requesting keyboard, pointer and optionally touchscreen; `SelectSources` with monitor type, cursor mode, `persist_mode`; `Start` with parent window identifier (minimal invisible parent surface or portal CLI-supported handle); bind session `Closed` signal; call `OpenPipeWireRemote` for the stream and `ConnectToEIS` for input when RemoteDesktop version supports it. Store `restore_token` with `0600` permissions. A denied or dismissed portal prompt returns `permission_denied` and cleans up the partial session.
- **Capture:** PipeWire stream buffers copied or mapped through `pipewire-rs` with format negotiation, stride and damage metadata. Frame timestamps are monotonic and aligned with input events. Multi-monitor selects the screen and stream coordinates map to desktop coordinates, preferring compositor-provided logical layout; if unavailable, expose per-stream coordinates and document the single-screen default.
- **Input:** prefer EIS/libei devices from the portal; map absolute pointer coordinates to the stream geometry with `ei_device_pointer_set_region` or compositor coordinate mapping. When the portal lacks RemoteDesktop (`xdg-desktop-portal-wlr`), detect and use `wlr-virtual-pointer-unstable-v1` plus `zwp-virtual-keyboard-unstable-v1` on wlroots, or `/dev/uinput` when permitted and enabled by the user. X11 host uses XTest. Every backend records held keys and buttons and implements release-all.
- **Human input priority:** independent of the synthetic input path, monitor physical input:
  - Wayland: open `/dev/input/event*` read-only, skip devices whose resolved sysfs path is under `/sys/devices/virtual/input/` (which excludes uinput and virtual devices), skip the driver's own uinput sysname if created, and filter out events matching our own synthetic injection when using uinput. Event types: key press/release, relative motion, absolute motion, button press/release. Any physical event marks `HUMAN_ACTIVE` within milliseconds, revokes pending actions, releases held keys and buttons, cancels in-flight tool call and notifies the viewer. Access requires `input` group or udev `uaccess` tag; the installer documents this and reports missing permission clearly.
  - X11: select `XI_RawMotion`, `XI_RawKeyPress`, `XI_RawKeyRelease`, `XI_RawButtonPress`, `XI_RawButtonRelease` on the root window and ignore events whose `sourceid` is an XTEST slave device. Any other raw event triggers the same transition.
  - Reclaim policy: no silent reclaim shortly after physical input. Default is explicit viewer Hand back or hotkey. An optional Auto mode auto-resume after a configurable idle period (default off, minimum threshold enforced), never during an active drag or held key.
- **Double-`Esc` kill switch:** raw input thread detects two physical `Esc` key-down events (with a key release between them) within 500 ms globally across all apps; document that rapid double-`Esc` in a text field may also clear a draft, matching Skydive's safety posture (and recommend the Stop button in that case). Panic path runs without waiting for the Node loop: revoke leases, release all synthetic keys and buttons, disconnect libei devices or destroy uinput devices, pause input, notify daemon and viewer, cancel in-flight tools. Stop button in viewer uses same endpoint.
- **Window bridge:** X11 uses EWMH; Wayland uses compositor-specific integrations behind one interface: GNOME Shell extension or AT-SPI-only window enumeration, KWin scripting or D-Bus window information, Sway IPC `get_tree`, Hyprland IPC; fallback is AT-SPI application windows when compositor bridge is unavailable. Window focus changes report to viewer.
- **Host containment:** create session slice, transient scopes, keeper unit as in section 3.4. `systemd-run` commands are built with argument arrays, never shell strings. If systemd user manager is unavailable (for example non-systemd distro), refuse host containment by default and only allow with explicit `--unsafe-no-systemd` that documents degraded cleanup. Detect Linux kernel version and systemd version at startup; `cgroup.kill` requires Linux 5.14+ and delegated cgroup; fall back to iterative freeze and kill.
- **Host safety defaults:** host mode starts in `watch` until the user grants host takeover once; Standard/Careful/Strict tiers default to Strict on host. The host viewer uses the same token and allowed-host checks as container mode, binds to loopback by default and requires explicit `--allow-host` for remote access. One active input lease at a time; second agent sessions queue with visible turns.
- **Host MCP transport:** `ridealong mcp` in host mode uses a local socket or HTTP endpoint on loopback with token auth to reach `host/daemon.mjs`; it does not start Docker. Browser tools are enabled on host only when the user configures a host browser CDP endpoint, otherwise agents use `desktop_*` with AT-SPI2 accessibility.
- **Compatibility matrix:**

| Environment | Capture | Input | Window and focus bridge | Overlay path in Phase 3 |
|---|---|---|---|---|
| Xorg or X11 session | XShm | XTest | EWMH | ARGB override-redirect with empty XShape input region |
| GNOME on Wayland (Mutter) | ScreenCast portal plus PipeWire | RemoteDesktop portal plus EIS/libei | GNOME Shell extension or AT-SPI fallback | Shell extension primary; XWayland override-redirect limited fallback |
| KDE Plasma on Wayland (KWin) | ScreenCast portal | RemoteDesktop portal plus EIS/libei | KWin scripting or D-Bus bridge, AT-SPI fallback | `zwlr_layer_shell_v1` where supported, otherwise Shell/extension path |
| Sway or Hyprland (wlroots) | ScreenCast portal or screencopy protocol | `wlr-virtual-pointer` and `zwp-virtual-keyboard`, or uinput | Sway IPC or Hyprland IPC, AT-SPI fallback | `zwlr_layer_shell_v1` with input region empty |
| COSMIC | ScreenCast portal | RemoteDesktop portal or libei where supported | Compositor IPC where available, AT-SPI fallback | `zwlr_layer_shell_v1` where supported |
| Other or portal-less | Fail with clear capability report, optional `--unsafe` X11 only | Fail unless explicit fallback enabled | AT-SPI only | X11 only |

- **Wayland portal environment:** portals must be reached on the user's session D-Bus; `host/daemon.mjs` runs inside the user systemd session and keeps that connection. Spawned apps may use a private bus when they do not need portals; portal use is recorded in the ledger and closed on teardown.

#### Cleanup guarantees introduced

- Host sessions run in transient systemd slices; stopping a session stops the whole slice and uses `cgroup.kill` as backstop, so double-forked children and D-Bus-activated helpers launched inside private buses cannot escape.
- Daemon crash or `kill -9` triggers keeper cleanup and bound unit stop; overlay surfaces, portal sessions, PipeWire streams and EIS fds close on teardown.
- All held modifiers, keys, mouse buttons and drags are released on human takeover, revoke, panic and teardown; uinput devices are destroyed, libei devices disconnected.
- Startup sweep removes stale session slices, ledgers, scratch dirs and overlay state from earlier runs or power loss.
- Clipboard is restored only when it still contains agent-written content.

#### Verification and acceptance tests

- X11 host tests under `Xvfb` with XInput2 enabled: inject physical-like input through a separate XTest or virtual device flagged as non-agent source where test harness allows, assert human-active pause and held-key release; test lease revoke during drag.
- Headless Wayland tests under Sway (`WLR_BACKENDS=headless`, `WLR_LIBINPUT_NO_DEVICES=1`) for capture fallback, virtual pointer and keyboard input, layer-shell surface creation, and teardown; portal/EIS path tested with mocked portal service in `host/test/` and on real GNOME/KDE CI machines or a dedicated VM job if available.
- Evdev filter unit tests using fake sysfs trees and event streams: virtual devices under `/sys/devices/virtual/input/` ignored, own uinput sysname ignored, physical keyboard and mouse events trigger human-active, double-`Esc` triggers panic in under 50 ms in unit timing and under 100 ms end to end in host smoke test.
- Systemd containment test in a user systemd environment (`systemd-run --user` available): launch app that double-forks and calls `setsid`, kill session, assert whole slice empty and `systemctl --user list-units 'ridealong-*'` clean. Test daemon `kill -9` and assert keeper stops slice within 5 s.
- End-to-end host smoke script on a test machine with graphical session: copy text with user clipboard, run agent typing and teardown, assert clipboard restored only if unchanged and not overwritten if user copied after agent; assert no stuck Ctrl or Alt via `evtest` or XQueryKeymap; assert viewer shows human-active banner on physical mouse move.
- Permission errors: missing `input` group, missing portal RemoteDesktop, missing `systemd --user` produce explicit capability or startup errors with remediation text; no partial slices left behind.

#### Delegation complexity

- DeepSeek `high`: CLI host commands and systemd unit install, host daemon config and viewer bridge WebSocket wiring, fake portal and fake systemd tests, viewer host state UI, documentation for permissions.
- DeepSeek `max`: portal session state machine and token persistence, PipeWire buffer parsing, libei/EIS device lifecycle, evdev sysfs filtering and double-`Esc` panic thread, cgroup kill and crash-safe keeper design, XInput2 source filtering, compositor window bridges.

### Phase 3: Skydive UX: Click-Through Native Overlay, Annotations, Tutoring and Guardrails

#### Objective and user-visible outcome

Agents and the user see circles, arrows, labels and live explanations drawn directly on the desktop over native apps, without blocking clicks or stealing keyboard focus. A floating control bar toggles with `Ctrl+Space` and offers Take over, Hand back and Stop. Tutoring mode lets the agent watch, annotate and explain without touching input. Consequential actions pause and appear in a "Needs you" queue with strictness tiers.

#### Components and files

- `driver/src/overlay/mod.rs`, `x11.rs`, `wayland.rs`, `mask.rs`: transparent overlay surface per screen, annotation rendering, control bar surface, empty input regions, capture-sync hide and restore.
- `driver/src/overlay/gnome/`: optional GNOME Shell extension source and installer for Mutter where layer-shell is unavailable; installed only with user consent.
- `shared/overlay-protocol.mjs`: JSON commands and events (`annotate`, `clear`, `cursor`, `status`, `bar`, `stop`, `capture_begin`, `capture_end`) with TTL and generation rules.
- `shared/policy.mjs`: action classes, strictness tiers Standard, Careful and Strict, rule matching by app, executable path, window title, tool name, arguments patterns and optional semantic element labels, approval cache scoping.
- `mcp/ridealong-mcp.mjs`: tools `desktop_annotate`, `desktop_explain` (tutoring mode entry), `desktop_stop`, `ridealong_handover` canonical name with `browser_handover` alias; route `desktop_annotate` in tutoring and normal sessions; policy check before every mutating desktop and browser tool through existing `gate()` path extended.
- Desktop client and driver RPC additions in `shared/desktop-protocol.mjs`, `desktop/client.mjs`.
- `viewer/server.mjs`: "Needs you" queue combining approvals, handovers and pending asks; `/api/needs-you` or extended state in `GET /api/events`; strictness setting endpoint `/api/strictness`; `POST /api/panic`; annotations not stored as browser-only messages; approval decisions recorded in activity.
- `viewer/public/index.html`, `viewer/public/style.css`, `viewer/public/app.js`: Needs you queue cards, strictness selector in settings group, Stop control, tutoring badge, approval details showing app and action class. Keep existing IDs, ARIA attributes, glass design tokens from `docs/design-system.md`; add no dependencies.
- `voice/` not yet; optional stage-2 monitor adapter in `shared/policy.mjs` interface with local rules default and pluggable reviewer invoked in Phase 4 or earlier if configured.
- Tests: `driver/tests/overlay.rs`, `shared/test/policy.test.mjs`, `viewer/test/needs-you.test.mjs`, `scripts/smoke.mjs` overlay and approval scenarios.

#### Technical mechanics and edge cases

- **Click-through overlay on Wayland:** use `zwlr_layer_shell_v1` on the `overlay` layer per monitor with `keyboard_interactivity=none`, anchor all edges, exclusive zone zero, and set an empty `wl_surface.set_input_region` for annotation surfaces. Render ARGB shared-memory buffers with `wayland-client`, scale for output scale and transform, redraw only dirty regions on annotation commands. Control bar is a separate small surface with a non-empty input region covering only the bar itself; pointer clicks on bar are handled without taking keyboard focus, so the user's active app keeps focus.
- **Click-through overlay on X11:** create override-redirect ARGB visual window with `_NET_WM_WINDOW_TYPE_NOTIFICATION` or dock hints where useful, set `XShapeCombineRectangles` input shape to empty so pointer events pass through, map above normal windows, and redraw via XRender or XShm. Clicking on the control bar uses its own input-shaped window, separate from annotation surface.
- **GNOME fallback:** Mutter lacks layer-shell. Implement the GNOME Shell extension to add a top-level chrome overlay actor with input passthrough except bar; otherwise X11 session or KDE/wlroots uses native path. Document that GNOME on Wayland without the extension gets no native overlay and `desktop_capabilities` reports `overlay: false`.
- **Capture-sync:** agent screenshots and vision frames must not include annotations or control bar. The driver serializes capture requests with overlay hide and show: on X11 unmap or hide overlay windows, `XSync`, capture, remap; on Wayland commit hidden surfaces, wait for the next PipeWire frame whose timestamp follows the hide commit, capture that frame, then restore. Viewer streams still see overlay because hiding only applies to agent capture path and is bounded to a few frames. If continuous streaming is active in Phase 4, capture pipeline uses a frame sequence and hide barrier; annotations are never part of agent vision frames. If hide-restore flickers on slow compositors, fallback is masking overlay geometry only for annotation-only changes, never for control bar.
- **Cursor rendering:** agent cursor shown on overlay as distinct shape with agent color, separated from real human cursor. On X11 synthetic XTest motion moves the real X pointer; the overlay can style around it. Do not fight the compositor hardware cursor on Wayland; draw agent pointer in overlay and hide host cursor only if the compositor cursor metadata allows.
- **Tutoring mode:** `desktop_explain` puts session in tutor state where all input tools except annotations, screenshots, snapshots and handover are refused with a clear message. Agent can call `desktop_annotate` with circles, arrows, boxes, labels, step lists and highlight durations tied to refs or coordinates. Human actions remain unblocked; agent observes frame updates. Captions can feed from agent text or Phase 4 voice.
- **Overlay cleanup:** every overlay surface and control bar is in the ledger. On session end, crash, panic, lease revoke or mode change, surfaces are destroyed and compositor resources released. Orphan Wayland layer surfaces cannot outlive their connection; X11 windows are destroyed by the driver and swept at startup. If the driver crashes, the compositor closes remaining surfaces automatically; the daemon reconnects and restores state only if the session is still live.
- **Consequential action guardrails:** policy evaluates before every mutating tool call. Action classes: `filesystem_delete`, `filesystem_overwrite`, `send_external` (email, chat, forms that submit messages), `purchase`, `payment`, `account_or_security`, `privileged_command` (`sudo`, system service changes), `destructive_command` (`rm -rf`, `dd`, `mkfs`, disk tools), `package_install`, `clipboard_exfil`, `host_escalation`. Signals: tool name and arguments, launched app identity or window title, AT-SPI role and label of target element, and optional regex rules in profile. Strictness tiers: Standard pauses only high-risk classes (purchase, payment, destructive command, security settings, host escalation); Careful adds external send, filesystem delete, package install, privileged command; Strict adds overwrite, broad app launches and all host-mode mutating actions. Paused action posts a viewer turn and waits; Allow answers only that action signature for the TTL in existing host approval cache rules unless "Allow for session" chosen; Block returns refusal telling agent to ask in chat. Turn cleanup follows session teardown.
- **Two-stage safety monitor:** stage 1 is deterministic policy in-process, always on, sub-millisecond. Stage 2 is an optional reviewer hooked into policy events: a model-agnostic callable configured by command or provider that receives sanitized action and window context and may request approval or stop. Stage 2 failures never block the local stage or hang tool calls; timeouts deny or allow by configured tier. No cloud dependency by default.
- **Control bar hotkey:** on host mode, register global `Ctrl+Space` via compositor portal `GlobalShortcuts` where available, or via `evdev`/`XInput2` hotkey watching otherwise, with user visibility and conflict handling if the compositor already binds it. In container mode, the viewer provides the control bar directly in HTML and intercepts `Ctrl+Space` client/server-side (since `Xvfb` receives no physical keyboard events outside viewer forwarding), while the desktop overlay renders annotations on the X display itself. Document this difference.

#### Cleanup guarantees introduced

- Overlay surfaces, control bar, GNOME extension overlay actors and overlay processes are ledger resources; removed on every termination path.
- Pending approvals and tutoring turns are removed from the queue when the session ends; approved action cache does not outlive its TTL or session.
- Overlay is always excluded from agent captures; no stale annotation window can receive input because input region is empty by construction.
- Policy enforcement cannot be bypassed by new tools because the check sits in shared routing before driver RPC.

#### Verification and acceptance tests

- `driver/tests/overlay.rs` under Xvfb: create overlay annotation, screenshot root shows overlay pixels; call `desktop_screenshot` and assert overlay pixels absent; inject click through overlay coordinates and assert underlying test window receives it; destroy session and assert no overlay window remains in `xwininfo -root -tree`.
- Wayland headless Sway test: layer-shell surface appears on overlay layer with input region empty, pointer click passes to underlying surface, control bar click reaches bar handler without changing keyboard focus, teardown removes surfaces.
- Viewer UI tests extend `viewer/test/server.test.mjs` and extension test patterns: Needs you queue ordering, strictness changes require valid values, panic endpoint revokes leases and clears turns, session end removes its queue items.
- Policy unit tests cover every action class, tier, rule pattern, approval cache TTL and session scoping, stage-2 timeout handling; integration test confirms a paused action produces zero synthetic events until Allow, and blocked action produces zero events ever.
- Tutoring test: enter `desktop_explain`, attempt `desktop_click`, assert refusal; `desktop_annotate` works; assert driver input event counter unchanged.
- Smoke test: overlay visible in viewer screenshot, absent in MCP screenshot, click-through verified on Xvfb, approvals visible in viewer and cleaned on session kill.

#### Delegation complexity

- DeepSeek `high`: policy engine and tests, viewer Needs you queue and strictness settings in existing glass design, tool schemas for annotate and explain, overlay protocol module, smoke test additions.
- DeepSeek `max`: Wayland layer-shell overlay rendering with buffer scaling and input regions, GNOME Shell extension, capture-sync timing with PipeWire frames, X11 ARGB XShape click-through, global hotkey handling and focus preservation.

### Phase 4: Real-Time Speed & Voice

#### Objective and user-visible outcome

RideAlong streams the desktop and audio continuously instead of taking a fresh screenshot per action, giving the viewer and realtime agents near-live feedback, faster action loops and lower token use. Users can talk to the agent with continuous voice or push-to-talk, interrupt it by speaking, and steer mid-task by voice or text. Existing MCP agents still work unchanged.

#### Components and files

- `driver/src/capture/stream.rs`: continuous frame pipeline with dirty tile or damage detection, frame ring buffer, timestamps and frame sequence.
- `driver/src/x11/damage.rs` and `driver/src/wayland/pipewire_stream.rs`: XDamage/XShm and PipeWire damage consumption shared with host capture.
- `driver/src/audio.rs` and `driver/src/input/actions.rs`: audio capture routing, batched action queue with cancel tokens and precondition checks.
- `shared/frame-protocol.mjs`: encoded frame packets, delta tiles, crop regions, sequence and ack.
- `viewer/server.mjs`: binary WebSocket frame stream for host mode and optional fast preview for container mode, backpressure and viewer ack, steering queue endpoints `POST /api/steer`, frame transport negotiation.
- `viewer/public/app.js`, `viewer/public/index.html`, `viewer/public/style.css`: low-latency canvas rendering for host frames, voice controls, push-to-talk button, live captions area, steering input, latency indicator. Respect `docs/design-system.md` and keep no new dependencies.
- New `voice/` package: `voice/gateway.mjs`, `voice/session.mjs`, `voice/audio.mjs`, `voice/providers/openai-realtime.mjs`, `voice/providers/gemini-live.mjs`, `voice/providers/local.mjs`, `voice/tools.mjs` (bridges function calls to session runtime and MCP tools under same policy and ledger), `voice/config.mjs`.
- `mcp/ridealong-mcp.mjs`: `desktop_actions` batch tool with cancel and lease check, `desktop_wait_for_change`, steering delivery in tool results, `ridealong_steer` check-in tool for MCP agents.
- `Dockerfile`, `compose.yaml`: optional PipeWire, PulseAudio compatibility and audio device flags; not required for core mode.
- Host daemon: microphone permission and audio capture bridge via PipeWire/PulseAudio, audio routing so TTS to user does not feed back into desktop capture unless intended.
- Tests: `tests/perf/` benchmark scripts, `voice/test/` with fake realtime provider, `mcp/test/steering.test.mjs`, frame protocol tests.

#### Technical mechanics and edge cases

- **Frame streaming:** X11 uses XDamage plus XShm; Wayland uses PipeWire damage and buffer metadata. Encode changed tiles as WebP or JPEG with quality tiers, send full keyframe periodically or on viewer reconnect. Viewer acks allow dropping stale frames; latest frame wins for perception. Measure capture-to-viewer latency and actions per minute locally rather than advertising fixed multipliers.
- **Agent perception:** keep MCP request-response tools as the baseline. `desktop_screenshot` can attach compact delta summary, changed region crops and element tree diffs. For streaming agents, `voice/` gateway subscribes to frame stream and audio and calls the same session tools.
- **Voice gateway:** provider abstraction connects to a realtime model over WebSocket or local pipeline. Inputs: desktop audio monitor and optional user microphone, gated by explicit voice start and push-to-talk or continuous toggle. Outputs: TTS audio to user device and/or captions on overlay. Function calls invoke `shared/session-runtime.mjs` routing, so leases, policy, approvals, ledger and cleanup apply identically. Human speech or physical input triggers barge-in and pauses agent audio and actions immediately. If provider disconnects, stop voice session and release microphone, never leave agent input running unowned.
- **Audio privacy:** voice and cloud realtime providers receive screen frames and audio. Default mode is local-only or push-to-talk with clear indicator; cloud providers require explicit setting per mode and are off in host mode until enabled. Record consent in config; show recording and streaming indicator in overlay bar and viewer.
- **Continuous frame loop safety:** before every batched action sequence, driver verifies lease and revalidates element refs where used; coordinate-only batches are allowed for high rate only with validation of target window ownership and policy checks. On human input, control revoke or panic, the batch aborts between events and releases held inputs. Never let queued clicks continue while paused.
- **Mid-task steering:** viewer `POST /api/steer` queues text; for voice gateway it is injected into the realtime conversation as user turn; for MCP agents it is delivered with the next tool result or when calling `ridealong_steer`, and marks the turn in activity. Cancellation continues through existing `notifications/cancelled` and `callChild` stoppers in `mcp/ridealong-mcp.mjs`. Stop and panic discard queued steering.
- **Container audio and capture:** X11 container can run PipeWire null-sink or PulseAudio server inside the container; desktop apps produce audio that the gateway and viewer can monitor. Microphone from physical user in container mode comes through browser or host voice, handled by `voice/gateway.mjs` on host side unless user runs it inside container with device mount explicitly enabled. Optional GPU passthrough documented as opt-in Compose override, never default because it weakens container isolation.
- **Resource lifecycle:** streaming sessions hold PipeWire nodes, audio streams, realtime WebSocket connections and overlay captions; all recorded in ledger and closed on session end, voice stop, provider error, viewer disconnect grace or panic. Microphone capture is released immediately on stop or speech barge-in.

#### Cleanup guarantees introduced

- Frame stream sockets, PipeWire nodes and audio devices belong to session ledger and close on disconnect, crash or end.
- Voice sessions release microphone and provider connections on stop, timeout, error or panic; TTS output stops on barge-in.
- Action batch aborts release every held key and button; no queued action survives lease revoke or human-active transition.
- Containers with audio enabled still remove audio runtime files on teardown; profile and scratch pruning cover frame caches and voice transcripts if enabled.

#### Verification and acceptance tests

- Frame protocol unit tests: tile diffing, keyframe recovery after packet loss, ack backpressure, single latest frame on slow viewer; integration test under Xvfb and headless Sway asserts changed region produces delta frames and unchanged desktop produces no frames beyond keepalive.
- Performance harness `tests/perf/stream-bench.mjs` and `driver/benches/`: measure capture-to-viewer latency, action throughput, CPU usage at idle and active, memory growth over one hour, and token size for snapshot vs delta. Gate CI on generous thresholds and record results in run summary.
- Voice gateway tests with fake provider: function call routes through policy and lease; approval pause blocks action until allow; speech barge-in stops synthetic input and TTS within 200 ms; provider failure releases microphone and closes tool turns; cloud provider disabled by default assertion.
- Steering test: queue text via `/api/steer` while MCP tool call in flight, assert agent receives it on next result and session state shows steering; cancel call stops child work.
- Overlay caption and capture-sync test: captions visible in viewer and excluded from agent captures like other overlay content.
- Smoke test with container audio enabled: launch audio app, start voice gateway with fake provider, stop session, assert audio resources and processes gone.

#### Delegation complexity

- DeepSeek `high`: frame protocol modules, viewer canvas rendering and voice controls following glass design, steering endpoints and MCP delivery, fake provider and voice tests, benchmark runner.
- DeepSeek `max`: Rust damage/capture pipeline and PipeWire frame handling, audio routing and feedback prevention, action batch cancellation races, realtime provider lifecycle and barge-in coordination with leases and panic.

### Phase 5: Persistent Workflows, Skills & Cross-Platform Expansion

#### Objective and user-visible outcome

Users can save reusable Markdown skills, scheduled routines and notes that agents load across sessions in both container and host modes, managed from the viewer or files, with approvals, push alerts and clean sandboxed cleanup. RideAlong host takeover also runs on macOS and Windows with platform-native drivers, while the container mode keeps working everywhere Docker runs.

#### Components and files

- New `skills/` package: `skills/store.mjs` (read, validate, version local Markdown and JSON), `skills/schema.mjs`, `skills/scheduler.mjs` (routines, cron-like schedules, missed-run policy, concurrency limits), `skills/tools.mjs` (MCP resources and tools `ridealong_skill_list`, `ridealong_skill_read`, `ridealong_skill_run`, `ridealong_routine_*`), `skills/memory.mjs`.
- Storage locations: container `/profile/ridealong/skills/`, `/profile/ridealong/routines/`, `/profile/ridealong/memory/`; host `~/.config/ridealong/skills/`, `~/.config/ridealong/routines/`, `~/.local/state/ridealong/memory/`. Document formats in `docs/skills.md`.
- `viewer/server.mjs`, `viewer/public/index.html`, `viewer/public/style.css`, `viewer/public/app.js`: skills and routines management panel, routine approval and Needs you entries, run history and cleanup status.
- `mcp/ridealong-mcp.mjs`: expose skills as MCP resources and tools; inject available skill summaries into `INSTRUCTIONS` for MCP clients that support it; preserve existing client behaviors including Hermes elicitation rule.
- Scheduler host integration: host daemon timer or systemd user timers for routines; container scheduler in `docker/supervise.mjs` or session runtime with persistent state under `/profile/ridealong/routines/state.json`.
- Platform host backends:
  - macOS: new Rust driver modules under `driver/src/macos/` using ScreenCaptureKit, CoreGraphics event injection, Accessibility API AXUIElement tree, event tap and permission checks for Screen Recording, Accessibility and Input Monitoring; click-through overlay with `NSWindow` `ignoresMouseEvents` and ScreenCaptureKit content filter excluding own windows.
  - Windows: `driver/src/windows/` using Windows Graphics Capture or DXGI Desktop Duplication, `SendInput`, UI Automation tree, low-level hooks filtering injected events (`LLKHF_INJECTED`, mouse injected flags), layered click-through overlay `WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE`.
  - Host daemons: `host/platform/darwin.mjs` (launchd agent, process groups, permission onboarding), `host/platform/win32.mjs` (Windows service or scheduled task in user session, Job Objects with kill-on-job-close, named pipe viewer transport). CLI host install per OS in `cli/main.mjs`.
  - `cli/connect.mjs` host-mode MCP wiring for macOS and Windows.
- Documentation: update `README.md`, `docs/agent-instructions.md` (desktop tool guidance, host mode warnings), new `docs/host-linux.md`, `docs/host-macos.md`, `docs/host-windows.md`, `docs/skills.md`.
- Packaging: `.github/workflows/release.yml`, `image.yml` add Rust binary builds for Linux x86_64 and aarch64, macOS x86_64 and arm64, Windows x86_64; signing and notarization steps for macOS and code signing for Windows documented and gated on repo secrets.
- Tests: `skills/test/*.test.mjs`, driver contract suite `tests/contract/` run on Linux, macOS and Windows CI runners, `scripts/smoke.mjs` skill and routine scenarios.

#### Technical mechanics and edge cases

- **Skill and routine model:** skills are directories with `SKILL.md` plus optional scripts or references, validated against schema; routines reference a skill or prompt, a schedule, target mode (container or host), model-agnostic MCP agent command or voice gateway mode, and approval strictness. Editing skills from viewer writes atomically with no path traversal outside skill roots. Scripts run inside a normal session sandbox with ledger cleanup, never outside session runtime.
- **Scheduler:** single scheduler leader to avoid duplicate runs (container supervisor or host daemon with a lock file). Missed runs follow configurable policy skip or run once on start; overlapping runs of same routine refused; runs create normal sessions with visible activity labels. Routine completion pushes through existing `/api/push` and `notify()`; failures and approvals become Needs you items; cleanup of a routine run uses the same teardown pipeline and appears in health counters.
- **Memory:** plain Markdown notes stored as simple keyed files and timestamped session summaries with links (no heavy schema or required front matter); agent writes require a policy check for the `filesystem_overwrite` class under Careful and Strict; users can inspect and delete notes in the viewer.
- **Cross-platform host parity:** each platform driver implements the same `DesktopDriver` JSON-RPC methods and capability report; contract tests run identical scenarios including teardown and release-all. macOS permissions cannot be fully granted by installer; onboarding UI and CLI explain System Settings panes and verify with capability calls. Windows UAC elevation cannot be injected by normal user process; driver reports `elevated: false` and refuses elevated windows clearly instead of silently failing. Windows Job Object cleanup guarantees kill all child processes on handle close; macOS uses process groups plus launchd cleanup since macOS lacks cgroups and systemd containment equivalent, documented limitation.
- **macOS human priority:** event tap distinguishes synthetic events from hardware events and pauses on hardware input; injected event tagging via event source user data; double-Esc global monitor. **Windows human priority:** low-level hooks check injected flags and virtual input; `SendInput` tagging via `dwExtraInfo` magic value; double-Esc global hook.
- **Voice and skills on other platforms:** voice gateway stays Node so it runs identically on all host platforms; overlay and capture use platform driver.

#### Cleanup guarantees introduced

- Routine runs, skill scripts and memory operations are ordinary sessions with ledger entries, strict mode defaults and clean teardown; cancelled or failed routines do not leave processes or turns.
- Skill editor writes are atomic; no partial file corruption on crash; routine state persists across restart with lock recovery.
- macOS and Windows host cleanup matches best-effort parity: Job Objects on Windows, process groups plus launchd on macOS, plus same release-all input and overlay teardown assertions; documented platform limits in capability report.

#### Verification and acceptance tests

- Skill tests: schema validation, path traversal rejection, atomic edit and concurrent edit conflict, skill listing through MCP resources, routine schedule calculation with fake clock, missed-run policy, overlap refusal, lock recovery after simulated crash.
- Routine smoke test in container and host: schedule a routine, allow it to run a benign app or command, verify approval pause under Strict, verify push/Needs you notification call, cancel mid-run and assert complete teardown of processes, windows, scratch and queue entries.
- Driver contract suite runs on Linux, macOS and Windows CI where a graphical session runner is available; pure logic, evdev-like filtering, release-all and cleanup tests run where possible; manual signed-app onboarding checklist accompanies release notes.
- Container regression: full existing `cli/test/cli.test.mjs`, `mcp/test/bridge.test.mjs`, `viewer/test/server.test.mjs`, `viewer/test/extension.test.mjs` and `scripts/smoke.mjs` pass with browser-only behavior unchanged when no desktop tools are used.
- Documentation check: `README.md` and host guides accurately list supported compositors, permissions and cleanup limits, matching capability reports.

#### Delegation complexity

- DeepSeek `high`: skills store and validation, scheduler and routine state, viewer skills UI following glass system, MCP resource exposure, documentation updates, routine and skill tests.
- DeepSeek `max`: scheduler leadership and crash recovery, macOS and Windows native drivers, platform containment and permission flows, release signing and CI matrix architecture.

## 5. Open Product Decisions

These decisions shape Phase 0 and Phase 1 kickoff. Recommended defaults are first.

1. **Sequencing: container first or native host first?**
   Recommend Phase 0 then Phase 1 immediately, because desktop tools, ledger, policy and cleanup are shared contracts needed by host mode anyway. A parallel Wayland portal and libei feasibility spike can start during Phase 1 if a target Linux test machine is available. Confirm this order.

2. **Primary Linux target machine and session type**
   Which distro, kernel and session will be the daily test target: X11 session, GNOME Wayland, KDE Plasma Wayland, Sway or Hyprland? Kernel 5.14+ and systemd user manager are assumed for `cgroup.kill` and transient slices. The answer determines Phase 2 ordering, the window bridge and whether the Phase 3 overlay needs a GNOME Shell extension first or layer-shell first.

3. **Rust helper binary acceptance**
   The recommended architecture adds a Rust binary `ridealong-desktop` built by `Dockerfile` and shipped per platform for host mode. Accept this, or require a pure Node and system-tool implementation with the performance and reliability limits listed in section 2.5? Also confirm whether host install may prompt for `input` group membership or udev `uaccess` rules for physical input detection.

4. **Voice and realtime provider policy**
   Should voice and realtime screen streaming support bring-your-own-key cloud providers (OpenAI Realtime, Gemini Live), local-only models (Whisper, Piper, local VLM), or both? What is the default in host mode: local-only until enabled, or user-selectable cloud with explicit consent? Recommend a provider-agnostic gateway with local-only default and explicit opt-in consent for cloud screen and audio use.

5. **Host-mode defaults and authority**
   Confirm host mode defaults: one active takeover session at a time, Strict approval tier on host, host takeover disabled until `ridealong host enable`, no automatic reclaim after physical input without explicit Hand back, and clipboard restore only when the clipboard still holds agent content. Also choose whether Stop halts actions but leaves launched apps open for inspection, or ends the session and tears down launched apps; recommend Stop halts and offers "Stop and end session" as the teardown action.
