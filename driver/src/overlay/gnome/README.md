# RideAlong GNOME Overlay Extension (Opt-In)

GNOME Shell on Wayland (Mutter) does not implement the
`zwlr_layer_shell_v1` protocol. Without this extension, the Wayland native
overlay path is unavailable and `desktop_capabilities` reports
`overlay: false` on GNOME Wayland. GNOME on X11 uses the native X11
click-through overlay instead and does not need this extension.

This extension is optional and is never installed without explicit user
consent.

## What it does

- Adds a top-chrome annotation layer with input passthrough
  (`reactive = false`, `affectsInputRegion = false`).
- Adds a separate interactive control bar actor with Take over, Hand back and
  Stop buttons. Its input region covers only the bar itself.
- Listens for JSON state updates from:
  - D-Bus signal `org.ridealong.Overlay.StateChanged(string)` on path
    `/org/ridealong/Overlay`; and
  - local runtime file `$XDG_RUNTIME_DIR/ridealong/overlay-state.json`.
- Emits `org.ridealong.Overlay.Command(string)` (`takeover`, `handback`,
  `stop`) when a control bar button is clicked.
- Removes both actors and its subscriptions cleanly in `disable()`.

## Install (consent required)

```sh
EXT_DIR="$HOME/.local/share/gnome-shell/extensions/ridealong-overlay@ridealong.local"
mkdir -p "$EXT_DIR"
cp metadata.json extension.js "$EXT_DIR"/
gnome-extensions enable ridealong-overlay@ridealong.local
```

Log out and back in once so GNOME Shell 45/46/47 loads the extension, then
verify with:

```sh
gnome-extensions info ridealong-overlay@ridealong.local
```

The driver also detects the installed extension file (or
`RIDEALONG_GNOME_EXTENSION=1` for testing) when reporting overlay capability.

## Disable / remove

```sh
gnome-extensions disable ridealong-overlay@ridealong.local
rm -rf "$HOME/.local/share/gnome-shell/extensions/ridealong-overlay@ridealong.local"
```
