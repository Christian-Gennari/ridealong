# Linux host takeover

Host takeover mode runs Ridealong directly in your graphical Linux session
instead of inside Docker. Agents drive your real desktop through the native
`ridealong-desktop` Rust driver and the viewer, while you keep priority and a
physical panic switch.

Host mode is opt-in and starts in `watch` mode with `strict` policy. It is
disabled until you install and start the user service.

## Commands

```sh
ridealong host install [--port N] [--allow-host HOST] [--unsafe-no-systemd] [--uinput] [--backend auto|x11|wayland]
ridealong host start [--foreground] [--port N] [--unsafe-no-systemd]
ridealong host stop
ridealong host status
ridealong host enable
ridealong host disable
ridealong host uninstall
```

* `install` writes `~/.config/ridealong/host.json` (0600, directory 0700) with
  a random viewer token, installs the systemd user unit
  `~/.config/systemd/user/ridealong-host.service`, reloads the user manager and
  prints the viewer link and permission checks.
* `start` starts the systemd user service (or runs the daemon in the foreground
  with `--foreground` / `--unsafe-no-systemd`).
* `stop` stops the service, falling back to the PID or daemon socket when the
  unit is not active.
* `status` shows service state, health, host state (`watch`, `agent_control`,
  `human_active`, `panic`), strictness, sessions, cleanup incidents, backend,
  capabilities and remediation hints.
* `enable` / `disable` toggle autostart at login (`systemctl --user enable` and
  `disable`). The unit is ordered `After=graphical-session.target` and
  `PartOf=graphical-session.target`.
* `uninstall` disables and stops the service and removes the unit file. It keeps
  your configuration, skills, routines and user files.

Configuration lives in `~/.config/ridealong/host.json`. Runtime files live in
`$XDG_RUNTIME_DIR/ridealong/` (`host.sock`, `desktop.sock`, `ledger/`,
`sessions/`). The viewer listens on loopback `127.0.0.1:6086` by default with
bearer/token authentication. Skills and routines live under
`~/.config/ridealong/` and memory under `~/.local/state/ridealong/memory/`; see
[`docs/skills.md`](skills.md).

## Capabilities and session types

The driver selects a backend from `XDG_SESSION_TYPE`, `WAYLAND_DISPLAY`,
`DISPLAY`, `SWAYSOCK` and `HYPRLAND_INSTANCE_SIGNATURE`. Override with
`--backend x11|wayland|auto` or the `backend` field in `host.json`.

### X11 vs Wayland compatibility matrix

| Session / compositor | Capture | Input injection | Window bridge | Overlay / presence |
|---|---|---|---|---|
| Xorg (X11) | Native X11 capture with damage tracking | XTest plus XInput2 raw physical-input monitor | X11 window list and focus, AT-SPI2 fallback | Native X11 click-through overlay with XShape |
| GNOME Wayland (Mutter) | XDG Desktop Portal ScreenCast stream decoded over PipeWire | Portal RemoteDesktop v2 `NotifyPointer*` / `NotifyKeyboard*` methods (verified on Ubuntu 24.04 / GNOME 46) | AT-SPI2 with process IDs; filters `gnome-shell` pseudo-windows and falls back to the focused window | Layer-shell unavailable; the optional GNOME Shell extension renders annotations, control bar and minimal presence pill/ripple. Without it `overlay: false` and presence degrades to no visible indicator |
| KDE Plasma Wayland (KWin), Sway, Hyprland, COSMIC | Capability probes only in this build (Portal ScreenCast / screencopy paths are not validated end to end) | Capability probes only (Portal/libei/wlroots/uinput paths are not validated end to end) | AT-SPI2 where available | Layer-shell capability is reported for wlroots/KWin/COSMIC, but the native surface path is not validated in this build |

Wayland support in this build is tested end to end on GNOME Wayland (headless
Mutter on Ubuntu 24.04). Other Wayland compositors are detected from the
environment and report capabilities/remediation, but their capture, input and
overlay paths have not been validated against a real compositor.

### GNOME Wayland details and limits

* **XWayland is still required.** The driver opens an X11 connection at startup
  (for legacy paths such as X11 input/clipboard helpers), so a Wayland session
  without an XWayland display fails with an explicit error naming the missing
  XWayland display. `DISPLAY` and `XAUTHORITY` must point at XWayland.
* **Portal consent.** `xdg-desktop-portal` with ScreenCast and RemoteDesktop is
  required. On first use the portal prompts you to share the screen and allow
  remote input; the driver requests a persistent restore token
  (`persist_mode=2` on `SelectDevices`) and stores it in
  `~/.config/ridealong/portal-restore-token` (overridable with
  `RIDEALONG_CONFIG_DIR`, `XDG_CONFIG_HOME` or `RIDEALONG_PORTAL_TOKEN_PATH`).
  Later starts reuse the token without a prompt. If the portal has no matching
  permission, the driver reports the open error and remediation guidance about
  approving the prompt or seeding a token. Never disable the portal or weaken
  its permission checks; the test rig seeds the real GNOME PermissionStore
  (`remote-desktop` table) with the same token so CI runs need no human click.
* **Input.** Pointer and keyboard injection use the portal RemoteDesktop
  `Notify*` methods. The driver sends a short `Shift_L` tap after starting the
  session because Mutter drops the first virtual key event. `eisAvailable` and
  `connectToEis` report what the portal advertises; the libei/EIS path is not
  used for injection in this build. On some systems the first key event after
  connect can still be lost; type a warm-up key or retry once.
* **Clipboard.** The portal clipboard is not implemented in this build.
  `clipboard_get`, `clipboard_set`, `clipboard_restore` and `desktop_type` with
  `method: "clipboard"` return an unsupported-capability error on Wayland; use
  keyboard typing (`method: "auto"` or `"keyboard"`) or files.
* **Windows and snapshots.** Window lists come from AT-SPI2 and process IDs
  rather than a compositor protocol. Native Wayland client bounds are not
  available from the compositor, so only nodes that expose AT-SPI extents have
  usable bounds; GNOME Shell's own accessibility nodes are skipped. When no
  client window list exists, the focused window is used. Prefer coordinates or
  screenshots when an accessibility node has invalid bounds.
* **Presence and overlay.** With the optional extension enabled, the driver
  writes `$XDG_RUNTIME_DIR/ridealong/overlay-state.json` and emits
  `org.ridealong.Overlay.StateChanged`; the extension renders the minimal
  presence pill/ripple and control bar. Without the extension, overlay and
  presence report `overlay: false` / `presenceRendering: "none"` and actions
  still work. Agent screenshots hide overlay state, wait for the extension's state ack
  and a fresh capture frame so annotations and presence do not leak into
  captures; viewer stream frames keep the overlay visible.
* **Physical input priority.** On Wayland, human input monitoring uses evdev
  (`/dev/input/event*`). In a container or headless test session with no
  devices, capabilities report `inputMonitor.enabled: false` with remediation
  and state that viewer Stop and `/api/panic` still halt input while double-Esc
  needs `/dev/input` access. The viewer Stop button and emergency stop always
  revoke the lease, release held keys/buttons and lock input.
* **Containment.** With a systemd user manager, launches run in a transient
  `ridealong-<session>.slice`. Without one (for example a headless container),
  `--unsafe-no-systemd` / `unsafeNoSystemd: true` degrades to process-group
  cleanup; `desktop_launch` reports `containment: "pgid"` and a null slice.
* **Portal restore seeding for tests.** `scripts/wayland-test/run.sh` builds
  and runs the rig; `seed_portal_permission.py` writes the restore token and GNOME permission-store entry only inside the
  throwaway container user's config/portal store. `scripts/wayland-test/run.sh`
  boots headless GNOME Shell, PipeWire, portal, a GTK test app and runs
  `scripts/e2e-wayland.mjs`. See the script header for required options and
  set `RIDEALONG_WAYLAND_EXTENSION=0` to test the degraded path without the
  extension.

## Permissions

Physical input monitoring reads `/dev/input/event*` through evdev (or XInput2
raw events on X11) to detect real human input and double-Esc. Install
permissions with either the `input` group or a udev `uaccess` rule:

```sh
sudo usermod -aG input "$USER"
# log out and back in
```

or a udev rule granting `TAG+="uaccess"` to `/dev/input/event*` devices. Check
with `ridealong host status` or `ridealong host install`; missing permission
reports `input_group_missing` with the exact remediation. The `/dev/uinput`
fallback used on Wayland sessions needs the same rule or `input` group access
and must be enabled explicitly with `--uinput` (or `uinputEnabled: true`).

## Containment and cleanup

Each session runs inside a transient systemd user slice
(`ridealong-<session>.slice`) created with `systemd-run --user` using argument
arrays only (no shell strings). Teardown:

1. stops the slice with `systemctl --user stop`;
2. resolves the slice cgroup and writes `1` to `cgroup.kill` on Linux 5.14+
   (kernel version is reported in capabilities);
3. falls back to iterating `cgroup.procs` with SIGTERM then SIGKILL when
   `cgroup.kill` is unavailable, and verifies no PIDs or units remain;
4. releases all held keys/buttons, clears overlays, closes session windows and
   removes session scratch directories through the normal session ledger and
   teardown pipeline.

The daemon sweeps stale `ridealong-*.slice` units on startup. Without systemd
(`--unsafe-no-systemd`) containment degrades to process-group cleanup and the
capability/status output says so explicitly. Skills, routine runs and memory
operations use the same session ledger and cleanup path as desktop sessions.

## Human priority and panic switch

Physical keyboard or pointer input (not injected events) triggers
`human_active`: the driver revokes the lease, releases held input, pauses the
agent and tells it `human_active`. The agent stays paused until you explicitly
hand back control in the viewer; Ridealong does not reclaim automatically by
default. An optional `reclaim` policy can be set in `host.json` (`manual` is the
default; `idle` uses `idleMs` with a 5 second minimum).

Press the viewer **Stop** button, the control-bar **Stop** button, or press
**Esc twice within 500 ms** to trigger panic. Double-Esc is detected from
physical key events only, so injected Escape keys cannot trip or spoof it.
Panic revokes the lease, releases every held key and mouse button, clears
overlays and sets a persistent `panic` state. Panic never clears itself; an
explicit hand back in the viewer is required. Queued steering messages and
pending approval turns are discarded on panic.

## Cleanup guarantees

* Every agent-launched app, input batch, overlay, scratch directory, portal
  stream and session window is recorded in the session ledger and removed on
  session end, crash, disconnect, cancel or panic.
* Held keys and pointer buttons are always released on pause, revoke, panic,
  timeout or process exit.
* Stale systemd slices from a prior crash are swept on daemon start.
* `ridealong host uninstall` removes only the unit; it keeps your config,
  skills, routines and files.
