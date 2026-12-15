# Linux host takeover

Host takeover mode runs Ridealong directly in your graphical Linux session
instead of inside Docker. Agents drive your real desktop through the native
`ridealong-desktop` Rust driver and the viewer, while you keep priority and a
physical panic switch.

Host mode is opt-in and starts in `watch` mode with `strict` policy. It is
disabled until you install and start the user service.

## Commands

```sh
ridealong host install [--port N] [--allow-host HOST] [--unsafe-no-systemd] [--uinput]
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

| Session / compositor | Capture | Input injection | Window bridge | Overlay |
|---|---|---|---|---|
| Xorg (X11) | Native X11 capture with damage tracking | XTest plus XInput2 raw physical-input monitor | X11 window list and focus, AT-SPI2 fallback | Native X11 click-through overlay with XShape |
| GNOME Wayland (Mutter) | XDG Desktop Portal ScreenCast (PipeWire) | Portal RemoteDesktop / libei (EIS); `uinput` fallback when enabled | AT-SPI2 | Layer-shell unavailable; needs the optional GNOME Shell extension (`overlay: false` without it) |
| KDE Plasma Wayland (KWin) | XDG Desktop Portal ScreenCast (PipeWire) | Portal RemoteDesktop / libei (EIS); `uinput` fallback | KWin AT-SPI2 | `zwlr_layer_shell_v1` |
| Sway (wlroots) | XDG Desktop Portal ScreenCast or `zwlr_screencopy_manager_v1` fallback | Portal/libei, wlroots virtual-pointer/keyboard, or `uinput` | Sway IPC | `zwlr_layer_shell_v1` |
| Hyprland (wlroots) | Portal ScreenCast or screencopy fallback | Portal/libei, wlroots virtual input, or `uinput` | Hyprland IPC | `zwlr_layer_shell_v1` |
| COSMIC | XDG Desktop Portal ScreenCast (PipeWire) | Portal RemoteDesktop / libei (EIS); `uinput` fallback | AT-SPI2 | `zwlr_layer_shell_v1` capability path |

Wayland requires `xdg-desktop-portal` with ScreenCast and RemoteDesktop
support. The portal prompts you to share the screen and may persist a restore
token under `~/.config/ridealong/portal-restore-token`. Without portal support
the driver reports `portal_unavailable` and remediation text instead of
silently failing.

The GNOME Shell extension is optional and never installed without consent. Its
source and install steps are in
`driver/src/overlay/gnome/README.md`. It adds an annotation layer with input
passthrough and a separate interactive control bar with Take over, Hand back
and Stop buttons. On X11 GNOME uses the native X11 overlay and does not need the
extension.

The Wayland overlay uses layer-shell annotation surfaces anchored to all edges
with an empty input region (click-through). The control bar is a separate
surface whose input region covers only the bar. A capture-sync barrier hides
the overlay before capture and rejects frames whose timestamp is not newer than
the hide commit, so annotations and captions do not appear in agent captures.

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
