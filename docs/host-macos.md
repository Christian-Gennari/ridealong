# macOS host architecture

macOS host takeover uses the same `ridealong-desktop` JSON-RPC contract, host
daemon, viewer, policy engine, session ledger and cleanup pipeline as Linux
host mode, with a native Rust backend under `driver/src/macos/` and a Node
platform adapter `host/platform/darwin.mjs`. Container mode remains the
fallback everywhere Docker Desktop runs.

The driver reports the same `capabilities` shape as the Linux backend
(`backend`, `capture`, `input`, `windows`, `overlay`, accessibility, permission
states and cleanup limits). The host daemon and `ridealong host install`
select the macOS adapter on `process.platform === "darwin"`.

## Capture

Screen capture uses `ScreenCaptureKit` (`SCShareableContent`,
`SCStream`, `SCScreenshotManager` / `SCStreamOutput`). Frames support the same
full-frame and continuous delta protocol used on Linux, including damage
regions, keepalive and capture-sync hiding.

The stream's content filter excludes the overlay's own `NSWindow`s (by
excluding Ridealong's application/windows from the filter) so annotations,
captions and the control bar never appear in agent screenshots or frames. The
overlay uses a click-through, non-activating panel above normal windows and
ignores mouse events (`ignoresMouseEvents = true` for annotation surfaces; a
separate control-bar region receives clicks).

## Input injection and human priority

Synthetic input is posted with `CoreGraphics` event sources
(`CGEventPost` / `CGEvent.post(tap:)`). Injected events carry a unique
`CGEventSource.userData` tag so Ridealong can distinguish its own events from
physical hardware events:

* An event tap (`CGEvent.tapCreate`, listen-only / default tap) monitors
  physical keyboard and pointer events. Hardware input that does not carry
  Ridealong's synthetic tag triggers `human_active`: the lease is revoked, all
  held keys and mouse buttons are released, and the agent pauses with a
  `human_active` error until the human hands back in the viewer.
* The same monitor detects a global double-Escape gesture within the configured
  window (default 500 ms) and triggers panic. Injected Escape events carry the
  tag and are ignored for panic detection.
* Input injection requires Accessibility permission; the event tap requires
  Input Monitoring permission (or Accessibility, depending on the macOS
  version). Missing permissions are reported by capability calls with
  remediation text instead of failing every action silently.

## Accessibility and windows

The accessibility tree is read and acted on through the `AXUIElement` API
(`AXUIElementCopyAttributeValue`, `AXUIElementPerformAction`, attribute
setting with timeouts). Windows are enumerated with `CGWindowListCopyWindowInfo`
combined with the AX application/window hierarchy to populate the same window
list and element refs as Linux. Stale refs fail with `stale_ref` and require a
new `desktop_snapshot`, matching the other platforms.

Tutoring mode (`desktop_explain`, `desktop_annotate`), action batching
(`desktop_actions`), handover and steering use the same policy checks, lease
validation and ledger entries as Linux; they are platform-independent above the
driver boundary.

## Host daemon and launchd

`host/platform/darwin.mjs` installs and controls a per-user `launchd`
LaunchAgent (`~/Library/LaunchAgents/local.ridealong.host.plist`). The
LaunchAgent runs `host/daemon.mjs` with `RIDEALONG_MODE=host`, starts at login
(`RunAtLoad`) and restarts on failure. `ridealong host install|start|stop|
status|enable|disable|uninstall` maps to launchctl domain operations
(`bootstrap`, `bootout`, `kickstart`, `enable`, `disable`) and writes the same
0600 `~/.config/ridealong/host.json` configuration with a random token.

The local viewer and frame stream, daemon sockets and session ledger use the
same loopback/token authentication, SSE and frame protocol as Linux. Skills,
routines and memory use `~/.config/ridealong/` and
`~/.local/state/ridealong/memory/` (see [`skills.md`](skills.md)). The voice
gateway stays Node and runs identically on macOS.

## Permissions

macOS cannot silently grant privacy permissions from an installer. The
installer and status output explain the exact System Settings panes and verify
permissions with capability calls:

| Permission | System Settings pane | Needed for |
|---|---|---|
| Screen Recording | Privacy & Security > Screen & System Audio Recording | ScreenCaptureKit capture |
| Accessibility | Privacy & Security > Accessibility | `AXUIElement` tree and input injection |
| Input Monitoring | Privacy & Security > Input Monitoring | Event tap for human activity and double-Esc |

After granting a permission, the user may need to restart the LaunchAgent or
re-run `ridealong host start`. Capabilities report `screenRecording`,
`accessibility` and `inputMonitoring` booleans with remediation hints. Do not
assume the installer can add the app to these panes; onboarding is manual and
explicit.

## Cleanup guarantees and limits

macOS has no cgroup/systemd slice equivalent. The backend uses process groups
for launched apps and agent children: each session process is a process group
leader, signal teardown sends SIGTERM then SIGKILL to the whole group, and the
LaunchAgent (`KeepAlive`, `AbandonProcessGroup` set appropriately) plus a
session keeper cleans up on daemon restart or abnormal exit. On session end,
crash, cancel or panic Ridealong still releases every held key/button, clears
overlays, closes session windows and removes scratch directories through the
ledger.

Documented limits, also reported by the capability report:

* A child that deliberately calls `setsid()` and escapes its process group may
  survive process-group teardown; macOS has no kernel containment primitive
  that guarantees recursive kill like Linux cgroups/`cgroup.kill`.
* Sandboxed App Store apps may refuse accessibility actions or synthetic
  events; the driver reports the refusal instead of retrying blindly.
* Privacy permissions may be reset or asked again after updates or binary
  replacement; capability checks surface the missing permission before work
  starts.

Manual onboarding and signed/notarized release checks accompany release notes;
the release workflow documents signing and notarization secrets gating.
