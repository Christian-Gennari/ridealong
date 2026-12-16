#!/usr/bin/env python3
"""Wayland-native GTK3 test app for Ridealong's Wayland e2e test.

The window goes fullscreen so its client coordinates match the virtual monitor
(0,0 origin). It mirrors the entry text to a file, logs Enter and button clicks
to sidecar files, and never reads anything from Ridealong.
"""
import os
import sys

import gi

gi.require_version("Gtk", "3.0")
from gi.repository import Gtk  # noqa: E402


def main():
    outfile = sys.argv[1]
    title = sys.argv[2] if len(sys.argv) > 2 else "Ridealong Wayland Test"

    window = Gtk.Window(title=title)
    window.set_default_size(520, 260)
    box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12)
    box.set_border_width(24)
    label = Gtk.Label(label="Ridealong Wayland input test")
    label.set_halign(Gtk.Align.START)
    entry = Gtk.Entry()
    entry.set_name("ridealong-entry")
    entry.set_placeholder_text("type here")
    entry.set_can_focus(True)
    entry.set_halign(Gtk.Align.START)
    entry.set_size_request(600, -1)
    button = Gtk.Button(label="Click me")
    button.set_name("ridealong-button")
    button.set_halign(Gtk.Align.START)
    button.set_size_request(600, -1)
    box.pack_start(label, False, False, 0)
    box.pack_start(entry, False, False, 0)
    box.pack_start(button, False, False, 0)
    window.add(box)

    def write_state(*_args):
        with open(outfile, "w") as handle:
            handle.write(entry.get_text())

    def on_activate(_widget):
        with open(outfile + ".enter", "w") as handle:
            handle.write(entry.get_text())

    def on_click(_widget):
        with open(outfile + ".click", "a") as handle:
            handle.write("button clicked\n")

    entry.connect("changed", write_state)
    entry.connect("activate", on_activate)
    button.connect("clicked", on_click)
    window.connect("destroy", Gtk.main_quit)
    window.show_all()
    window.fullscreen()
    entry.grab_focus()
    write_state()
    os.chmod(outfile, 0o644)
    Gtk.main()


if __name__ == "__main__":
    main()
