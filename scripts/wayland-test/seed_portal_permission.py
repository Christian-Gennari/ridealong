#!/usr/bin/env python3
"""Seed GNOME's xdg-desktop-portal restore permission entry for the test rig.

This reproduces the permission-store entry that xdg-desktop-portal writes after
a real user approves the ScreenCast/RemoteDesktop dialog with persistence and a
restore token. The portal still validates the token and permission entry on
SelectDevices; nothing is bypassed. The matching restore token is written to
the driver's portal restore-token file so the first headless run is
non-interactive, just like a later run for a real user.

Usage: seed_portal_permission.py <uuid-token> <token-file> [match-string]
"""
import os
import sys
import time
import uuid

import gi

gi.require_version("Gio", "2.0")
from gi.repository import Gio, GLib  # noqa: E402

DEST = "org.freedesktop.portal.Desktop"
PATH = "/org/freedesktop/portal/desktop"
PERMISSION_STORE = "org.freedesktop.impl.portal.PermissionStore"
PERMISSION_PATH = "/org/freedesktop/impl/portal/PermissionStore"
TABLE = "remote-desktop"


def V(type_string, value):
    return GLib.Variant(type_string, value)


def wrap(variant):
    return GLib.Variant("v", variant)


def monitor_match_string(bus):
    try:
        reply = bus.call_sync(
            "org.gnome.Mutter.DisplayConfig",
            "/org/gnome/Mutter/DisplayConfig",
            "org.gnome.Mutter.DisplayConfig",
            "GetCurrentState",
            None,
            None,
            Gio.DBusCallFlags.NONE,
            3000,
            None,
        )
        state = reply.unpack()
        monitors = state[1]
        connector, vendor, product, serial = monitors[0][0]
        if vendor and product:
            return f"{vendor}:{product}:{serial}"
    except Exception as error:  # pragma: no cover - fallback for headless VMs
        print(f"seed_portal_permission: display query failed: {error}", flush=True)
    return "MetaVendor:MetaVirtualMonitor:0x00"


def main():
    token = sys.argv[1] if len(sys.argv) > 1 else str(uuid.uuid4())
    token_file = sys.argv[2] if len(sys.argv) > 2 else ""
    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    match = sys.argv[3] if len(sys.argv) > 3 else monitor_match_string(bus)
    now = int(time.time() * 1_000_000)
    stream = GLib.Variant.new_tuple(
        V("u", 1),
        V("u", 1),
        wrap(V("s", match)),
    )
    streams = GLib.Variant.new_array(GLib.VariantType.new("(uuv)"), [stream])
    inner = GLib.Variant.new_tuple(
        V("x", now),
        V("x", now),
        V("u", 3),
        V("b", False),
        streams,
    )
    restore_data = GLib.Variant.new_tuple(
        V("s", "GNOME"),
        V("u", 1),
        wrap(inner),
    )
    params = GLib.Variant.new_tuple(
        V("s", TABLE),
        V("b", True),
        V("s", token),
        V("a{sas}", {"": ["yes"]}),
        wrap(restore_data),
    )
    bus.call_sync(
        PERMISSION_STORE,
        PERMISSION_PATH,
        PERMISSION_STORE,
        "Set",
        params,
        None,
        Gio.DBusCallFlags.NONE,
        5000,
        None,
    )
    if token_file:
        parent = os.path.dirname(token_file)
        if parent:
            os.makedirs(parent, mode=0o700, exist_ok=True)
        temp = f"{token_file}.{os.getpid()}.tmp"
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            os.write(fd, (token + "\n").encode())
            os.fsync(fd)
        finally:
            os.close(fd)
        os.chmod(temp, 0o600)
        os.replace(temp, token_file)
    print(token, flush=True)


if __name__ == "__main__":
    main()
