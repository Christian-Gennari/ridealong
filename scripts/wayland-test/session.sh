#!/bin/bash
# Headless GNOME Wayland session for Ridealong host takeover e2e tests.
set -u

if [ "${1:-}" != "--inner" ]; then
  export HOME="${RIDEALONG_TEST_HOME:-/tmp/ridealong-home}"
  export XDG_RUNTIME_DIR="${RIDEALONG_TEST_RUNTIME_DIR:-/tmp/ridealong-runtime}"
  export XDG_CONFIG_HOME="$HOME/.config"
  export XDG_DATA_HOME="$HOME/.local/share"
  export XDG_STATE_HOME="$HOME/.local/state"
  export XDG_CURRENT_DESKTOP=GNOME
  export XDG_SESSION_DESKTOP=gnome
  export XDG_SESSION_TYPE=wayland
  export WAYLAND_DISPLAY=wayland-0
  unset DISPLAY XAUTHORITY
  mkdir -p "$HOME" "$XDG_RUNTIME_DIR" /run/dbus /tmp/.X11-unix
  chmod 0700 "$XDG_RUNTIME_DIR"
  chmod 1777 /tmp/.X11-unix
  rm -rf /run/systemd/seats /run/dbus/system_bus_socket /run/dbus/pid "$XDG_RUNTIME_DIR/dconf"
  dbus-daemon --system --fork --nopidfile 2>/dev/null || true
  exec dbus-run-session -- "$0" --inner
fi

set -u
export XDG_CURRENT_DESKTOP=GNOME
export XDG_SESSION_DESKTOP=gnome
export XDG_SESSION_TYPE=wayland
export WAYLAND_DISPLAY=wayland-0
export XDG_CONFIG_HOME="$HOME/.config"
export XDG_DATA_HOME="$HOME/.local/share"
export XDG_STATE_HOME="$HOME/.local/state"
mkdir -p "$HOME" "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$XDG_STATE_HOME"
unset DISPLAY XAUTHORITY

OUT_DIR="${RIDEALONG_E2E_OUT_DIR:-/out}"
mkdir -p "$OUT_DIR" 2>/dev/null || true
PIDS=()

cleanup() {
  for pid in "${PIDS[@]:-}"; do
    kill "$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
}
trap cleanup EXIT

copy_logs() {
  for log in /tmp/ridealong-shell.log /tmp/ridealong-portal.log /tmp/ridealong-portal-gnome.log /tmp/ridealong-pipewire.log; do
    [ -f "$log" ] && cp "$log" "$OUT_DIR/session-$(basename "$log")" 2>/dev/null || true
  done
}
trap 'copy_logs; cleanup' EXIT

EXTENSION="$HOME/.local/share/gnome-shell/extensions/ridealong-overlay@ridealong.local"
if [ "${RIDEALONG_WAYLAND_EXTENSION:-1}" != "0" ] && [ -d /repo/driver/src/overlay/gnome ]; then
  mkdir -p "$EXTENSION"
  cp /repo/driver/src/overlay/gnome/extension.js /repo/driver/src/overlay/gnome/metadata.json "$EXTENSION"/
  gsettings set org.gnome.shell disable-user-extensions false >/dev/null 2>&1 || true
  gsettings set org.gnome.shell enabled-extensions "['ridealong-overlay@ridealong.local']" >/dev/null 2>&1 || true
fi

pipewire > /tmp/ridealong-pipewire.log 2>&1 &
PIDS+=("$!")
sleep 0.5
wireplumber > /tmp/ridealong-wireplumber.log 2>&1 &
PIDS+=("$!")

gnome-shell --headless --virtual-monitor 1920x1080 --wayland > /tmp/ridealong-shell.log 2>&1 &
PIDS+=("$!")

for _ in $(seq 1 120); do
  if [ -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" ] \
    && gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus \
      --method org.freedesktop.DBus.NameHasOwner org.gnome.Mutter.ServiceChannel >/dev/null 2>&1; then
    break
  fi
  sleep 0.2
done
# Headless GNOME Shell starts in the overview. Hide it so the virtual monitor
# shows the normal desktop like a logged-in user session. Wait for the shell
# and its start-up animation first: hiding the overview mid-animation can
# leave a shell pointer grab, so the keyboard reaches apps but the pointer
# does not.
for _ in $(seq 1 100); do
  gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus \
    --method org.freedesktop.DBus.NameHasOwner org.gnome.Shell 2>/dev/null | grep -q true && break
  sleep 0.1
done
sleep 2
overview_active() {
  gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell \
    --method org.freedesktop.DBus.Properties.Get org.gnome.Shell OverviewActive 2>/dev/null | grep -q true
}
for _ in $(seq 1 20); do
  gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell \
    --method org.freedesktop.DBus.Properties.Set org.gnome.Shell OverviewActive '<false>' >/dev/null 2>&1 || true
  sleep 0.5
  overview_active || break
done
if overview_active; then
  echo "GNOME Shell overview did not close" >&2
  exit 1
fi
sleep 1

for _ in $(seq 1 60); do
  sock=$(ls /tmp/.X11-unix/ 2>/dev/null | grep '^X' | head -1)
  [ -n "$sock" ] && [ -n "$(ls -t "$XDG_RUNTIME_DIR"/.mutter-Xwaylandauth.* 2>/dev/null | head -1)" ] && break
  sleep 0.2
done
if [ -n "${sock:-}" ]; then
  export DISPLAY=":${sock#X}"
  export XAUTHORITY="$(ls -t "$XDG_RUNTIME_DIR"/.mutter-Xwaylandauth.* 2>/dev/null | head -1)"
fi

XDG_CURRENT_DESKTOP=GNOME /usr/libexec/xdg-desktop-portal-gnome > /tmp/ridealong-portal-gnome.log 2>&1 &
PIDS+=("$!")
sleep 0.5
XDG_CURRENT_DESKTOP=GNOME /usr/libexec/xdg-desktop-portal > /tmp/ridealong-portal.log 2>&1 &
PIDS+=("$!")

for _ in $(seq 1 60); do
  if gdbus introspect --session --dest org.freedesktop.portal.Desktop \
      --object-path /org/freedesktop/portal/desktop 2>/dev/null | grep -q 'org.freedesktop.portal.RemoteDesktop'; then
    break
  fi
  sleep 0.2
done

echo "Session: DISPLAY=${DISPLAY:-unset} WAYLAND_DISPLAY=$WAYLAND_DISPLAY XAUTHORITY=${XAUTHORITY:-unset}"
echo "Session: extension=${RIDEALONG_WAYLAND_EXTENSION:-1}"

TOKEN="$(python3 -c 'import uuid; print(uuid.uuid4())')"
if ! python3 /opt/ridealong/seed_portal_permission.py "$TOKEN" "$XDG_CONFIG_HOME/ridealong/portal-restore-token" > /tmp/ridealong-seed.log 2>&1; then
  echo "Failed to seed portal permission store:" >&2
  cat /tmp/ridealong-seed.log >&2
  exit 1
fi
echo "Session: seeded portal restore token $TOKEN"

export RIDEALONG_E2E_OUT_DIR="$OUT_DIR"
export RIDEALONG_E2E_PORT="${RIDEALONG_E2E_PORT:-16194}"
export RIDEALONG_E2E_DESKTOP_BIN="${RIDEALONG_E2E_DESKTOP_BIN:-/driver}"
export RIDEALONG_E2E_EXTENSION="${RIDEALONG_WAYLAND_EXTENSION:-1}"

cd /repo
node /repo/scripts/e2e-wayland.mjs
exit $?
