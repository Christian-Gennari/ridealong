# Windows host architecture

Windows host takeover implements the same `ridealong-desktop` JSON-RPC
contract and `DesktopDriver` capability report as Linux and macOS, using native
Windows modules under `driver/src/windows/` and the Node platform adapter
`host/platform/win32.mjs`. The host daemon, viewer UI, policy engine, session
ledger, skills, routines, memory and voice gateway are shared Node code.
Container mode remains available on any Docker Desktop installation.

## Capture

Capture uses Windows Graphics Capture (WGC) with a DXGI Desktop Duplication
fallback for systems or configurations where WGC is unavailable. Both paths
produce the same frame protocol (full frames, delta regions, keepalive and
timestamps) used by the viewer and the agent frame stream.

The overlay window is excluded from capture where the Windows graphics API
supports exclusion via the window's composition attributes; otherwise the
capture-sync hide barrier hides the overlay and waits for a newer frame before
returning the image, matching the Linux barrier. The capability report includes
the selected capture backend and whether window exclusion is supported.

## Input injection and human priority

Synthetic input is sent with `SendInput`. Every injected keyboard and mouse
event carries a fixed `dwExtraInfo` magic value so Ridealong can identify its
own events. Low-level hooks (`WH_KEYBOARD_LL` and `WH_MOUSE_LL`) inspect every
event:

* Events with the injected flags (`LLKHF_INJECTED` / `LLKHF_LOWER_IL_INJECTED`
  for keyboard; `LLMHF_INJECTED` / `LLMHF_LOWER_IL_INJECTED` for mouse) or the
  Ridealong `dwExtraInfo` tag are treated as synthetic and do not trigger human
  takeover.
* Physical hardware input triggers `human_active`: the lease is revoked, held
  keys and mouse buttons are released with `SendInput`, and the agent pauses
  until the human hands back control in the viewer.
* The keyboard hook detects a global double-Escape gesture (default 500 ms
  window) from physical events and triggers panic. Injected Escape events are
  ignored. Panic clears held input and requires explicit hand back.

## Accessibility and windows

The accessibility tree is read and acted on through UI Automation
(`IUIAutomation`, tree walkers, element patterns and invokable/selection/value
actions). Window enumeration uses Win32 top-level windows plus UIA control
views to match the Linux window list and element refs. Element refs expire and
return `stale_ref`; take a new `desktop_snapshot` after UI changes.

Overlays are layered topmost windows with
`WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE` for annotation surfaces,
so mouse clicks pass through to apps underneath and the overlay never steals
focus. A separate interactive control-bar region (not transparent to input)
handles Take over, Hand back and Stop, matching the Wayland control-bar split.

Tutoring (`desktop_explain`, `desktop_annotate`), batching (`desktop_actions`),
handover (`desktop_handover`) and steering (`ridealong_steer`) use the same
policy/lease checks and activity reporting as Linux.

## Host daemon, named pipes and storage

`host/platform/win32.mjs` runs the host daemon in the interactive user session
via a Windows scheduled task (or user service wrapper) rather than a Unix
systemd unit. The daemon and driver communicate over Windows named pipes
(`\\.\pipe\ridealong-...` in the user's runtime directory namespace) instead of
Unix domain sockets; the authenticated loopback HTTP/SSE viewer and host-stream
WebSocket transport stay the same. `ridealong host install|start|stop|status|
enable|disable|uninstall` manage the task and write the same 0600-equivalent
user configuration `%USERPROFILE%\.config\ridealong\host.json` with a random
viewer token.

Skills, routines and memory resolve to the host XDG-equivalent paths
(`~/.config/ridealong/` and `~/.local/state/ridealong/memory/`) or the
`RIDEALONG_SKILLS_DIR` override. The Node voice gateway runs identically.

## UAC elevation limits

A normal-user process cannot inject input into an elevated (Administrator)
window because Windows UIPI blocks lower-integrity input and UI Automation
access. The driver detects the desktop/process integrity level and reports
`elevated: false` in capabilities and status. When an agent tries to act on an
elevated window, the driver refuses clearly with an elevation error and
remediation instead of silently doing nothing.

Running Ridealong itself elevated is not the default and is documented as an
explicit operator choice; even then, elevated windows are reported in
capabilities so policy and the human can reason about it.

## Process containment and cleanup

Each agent session gets a Windows Job Object configured with
`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`. Launched apps and agent children are
assigned to the job, so closing the job handle (session end, daemon crash,
cancel or panic) kills every process in the job tree, including processes that
try to detach from their parent. The host daemon also runs the shared ledger
cleanup: release all held input, clear overlays, close session windows, remove
scratch directories and record any cleanup incident.

Windows has no `cgroup.kill` or systemd slice; the Job Object with
`KILL_ON_JOB_CLOSE` is the kernel-enforced cleanup boundary. Children that
break away with `CREATE_BREAKAWAY_FROM_JOB` require the job to disallow
breakaway (the default configuration does), and services that spawn work in a
different session may need explicit job assignment. The capability report
documents these limits. Signing with `signtool` and certificate secrets is
documented and gated in the release workflow.
