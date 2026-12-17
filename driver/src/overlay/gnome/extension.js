// Optional GNOME Shell extension for RideAlong overlay on GNOME Wayland.
//
// Mutter does not implement zwlr_layer_shell_v1. This extension adds a
// top-chrome annotation layer actor with input passthrough (not reactive and
// affectsInputRegion=false) plus a separate interactive control bar actor.
//
// Status updates arrive as JSON either from the session D-Bus signal
// org.ridealong.Overlay.StateChanged(string) or from the local runtime file
// $XDG_RUNTIME_DIR/ridealong/overlay-state.json.

import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const DBUS_NAME = 'org.ridealong.Overlay';
const DBUS_PATH = '/org/ridealong/Overlay';
const DBUS_IFACE = 'org.ridealong.Overlay';

function parseColor(value, alpha = 1.0) {
    if (typeof value !== 'string') return [0.22, 0.74, 0.97, alpha];
    let hex = value.trim();
    if (!/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(hex)) {
        hex = '#38bdf8';
    }
    hex = hex.slice(1);
    if (hex.length === 3) {
        hex = hex.split('').map((c) => c + c).join('');
    }
    const r = parseInt(hex.slice(0, 2), 16) / 255;
    const g = parseInt(hex.slice(2, 4), 16) / 255;
    const b = parseInt(hex.slice(4, 6), 16) / 255;
    const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1.0;
    return [r, g, b, a * alpha];
}

function roundRect(cr, x, y, width, height, radius) {
    const r = Math.max(0, Math.min(radius, width / 2, height / 2));
    cr.newSubPath();
    cr.arc(x + width - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + width - r, y + height - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + height - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, (3 * Math.PI) / 2);
    cr.closePath();
}

const AnnotationLayer = GObject.registerClass({
    GTypeName: 'RideAlongAnnotationLayer',
}, class AnnotationLayer extends St.DrawingArea {
    constructor() {
        super({
            reactive: false,
            can_focus: false,
            style_class: 'ridealong-annotation-layer',
        });
        this._annotations = [];
        this._cursor = null;
        this._status = null;
        this._presence = null;
        this._visible = true;
        this.connect('repaint', () => this._draw());
    }

    setState(state) {
        this._visible = state?.visible !== false;
        this._annotations = this._visible && Array.isArray(state?.annotations) ? state.annotations : [];
        this._cursor = this._visible ? (state?.cursor ?? null) : null;
        this._status = this._visible ? (state?.status ?? null) : null;
        this._presence = this._visible ? (state?.presence ?? null) : null;
        this.queue_repaint();
    }

    _draw() {
        const cr = this.get_context();
        const monitor = Main.layoutManager.primaryMonitor;
        const width = monitor?.width ?? this.width;
        const height = monitor?.height ?? this.height;
        cr.save();
        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.setOperator(Cairo.Operator.OVER);
        if (!this._visible) {
            cr.restore();
            cr.$dispose?.();
            return;
        }

        for (const annotation of this._annotations) {
            this._drawAnnotation(cr, annotation, width, height);
        }
        if (this._cursor?.visible !== false && this._cursor && Number.isFinite(this._cursor.x)) {
            const [r, g, b, a] = parseColor(this._cursor.color, 1);
            cr.setSourceRGBA(0.03, 0.05, 0.09, 1);
            cr.setLineWidth(4);
            cr.moveTo(this._cursor.x ?? 0, this._cursor.y ?? 0);
            cr.lineTo(this._cursor.x ?? 0, (this._cursor.y ?? 0) + 24);
            cr.lineTo((this._cursor.x ?? 0) + 17, (this._cursor.y ?? 0) + 13);
            cr.closePath();
            cr.stroke();
            cr.setSourceRGBA(r, g, b, a);
            cr.moveTo((this._cursor.x ?? 0) + 3, (this._cursor.y ?? 0) + 6);
            cr.lineTo((this._cursor.x ?? 0) + 3, (this._cursor.y ?? 0) + 20);
            cr.lineTo((this._cursor.x ?? 0) + 13, (this._cursor.y ?? 0) + 13);
            cr.closePath();
            cr.fill();
        }
        if (this._presence?.visible) {
            this._drawPresence(cr, this._presence, width, height);
        }
        if (this._status?.visible && this._status.text) {
            this._drawStatus(cr, this._status, width, height);
        }
        cr.restore();
        cr.$dispose?.();
    }

    _drawPresence(cr, presence, width, height) {
        const alpha = Math.max(0.15, Math.min(1, Number(presence.opacity ?? 1)));
        const ripple = presence.ripple;
        if (ripple && Number.isFinite(Number(ripple.x)) && Number.isFinite(Number(ripple.y))) {
            const progress = Math.max(0, Math.min(1, Number(ripple.progress) || 0));
            const rx = Number(ripple.x);
            const ry = Number(ripple.y);
            const radius = 18 + progress * 64;
            cr.setSourceRGBA(0.22, 0.74, 0.97, (1 - progress) * 0.55 * alpha);
            cr.setLineWidth(3);
            cr.arc(rx, ry, radius, 0, Math.PI * 2);
            cr.stroke();
            cr.setSourceRGBA(0.22, 0.74, 0.97, 0.22 * alpha);
            cr.arc(rx, ry, 18, 0, Math.PI * 2);
            cr.stroke();
        }
        const agent = String(presence.agent ?? 'Agent');
        const label = String(presence.label ?? 'Working');
        const caption = `${agent}: ${label}`;
        cr.selectFontFace('Sans', Cairo.FontSlant.NORMAL, Cairo.FontWeight.BOLD);
        const fontSize = 15;
        cr.setFontSize(fontSize);
        const pillW = Math.min(width - 32, caption.length * fontSize * 0.68 + 24);
        const pillH = fontSize + 18;
        const x = (width - pillW) / 2;
        const y = height - pillH - 66;
        roundRect(cr, x, y, pillW, pillH, pillH / 2);
        cr.setSourceRGBA(0.06, 0.09, 0.16, 0.92 * alpha);
        cr.fillPreserve();
        cr.setSourceRGBA(0.22, 0.74, 0.97, alpha);
        cr.setLineWidth(2);
        cr.stroke();
        cr.setSourceRGBA(0.96, 0.97, 0.98, alpha);
        cr.setFontSize(fontSize);
        cr.moveTo(x + 12, y + 18);
        cr.showText(caption.slice(0, 80));
    }

    _drawAnnotation(cr, annotation, width, height) {
        if (!annotation || !annotation.kind) return;
        const [r, g, b, a] = parseColor(annotation.color, 1);
        const sw = Math.max(1, Math.min(20, Number(annotation.strokeWidth) || 3));
        cr.setLineWidth(sw);
        cr.setSourceRGBA(r, g, b, a);
        const kind = String(annotation.kind).toLowerCase();
        const x = Number(annotation.x ?? annotation.fromX ?? 0);
        const y = Number(annotation.y ?? annotation.fromY ?? 0);
        if (kind === 'circle') {
            const radius = Math.max(4, Number(annotation.radius) || 40);
            cr.arc(Number(annotation.x ?? 0), Number(annotation.y ?? 0), radius, 0, Math.PI * 2);
            cr.stroke();
        } else if (kind === 'box') {
            const w = Math.max(1, Math.abs(Number(annotation.width) || 80));
            const h = Math.max(1, Math.abs(Number(annotation.height) || 60));
            cr.rectangle(x, y, w, h);
            cr.stroke();
        } else if (kind === 'highlight') {
            const w = Math.max(1, Math.abs(Number(annotation.width) || 80));
            const h = Math.max(1, Math.abs(Number(annotation.height) || 60));
            cr.setSourceRGBA(r, g, b, 0.28 * a);
            cr.rectangle(x, y, w, h);
            cr.fill();
            cr.setSourceRGBA(r, g, b, 0.8 * a);
            cr.rectangle(x, y, w, h);
            cr.stroke();
        } else if (kind === 'arrow') {
            const fromX = Number(annotation.fromX ?? annotation.x ?? 0);
            const fromY = Number(annotation.fromY ?? annotation.y ?? 0);
            const toX = Number(annotation.toX ?? fromX + 80);
            const toY = Number(annotation.toY ?? fromY + 60);
            cr.moveTo(fromX, fromY);
            cr.lineTo(toX, toY);
            cr.stroke();
            const angle = Math.atan2(toY - fromY, toX - fromX);
            const head = 14 + sw * 2;
            cr.moveTo(toX, toY);
            cr.lineTo(toX - head * Math.cos(angle - Math.PI / 6), toY - head * Math.sin(angle - Math.PI / 6));
            cr.lineTo(toX - head * Math.cos(angle + Math.PI / 6), toY - head * Math.sin(angle + Math.PI / 6));
            cr.closePath();
            cr.fill();
        } else if (kind === 'label' || kind === 'steps') {
            let lines = [];
            if (kind === 'steps' && Array.isArray(annotation.steps)) {
                lines = annotation.steps.map((step, index) => `${index + 1}. ${step}`);
            } else {
                lines = String(annotation.label ?? annotation.text ?? 'Label').split('\n');
            }
            lines = lines.slice(0, 12);
            const fontSize = 14;
            cr.selectFontFace('Sans', Cairo.FontSlant.NORMAL, Cairo.FontWeight.BOLD);
            cr.setFontSize(fontSize);
            const maxChars = lines.reduce((max, line) => Math.max(max, line.length), 1);
            const pillW = Math.min(width - 16, maxChars * fontSize * 0.68 + 24);
            const pillH = lines.length * (fontSize + 6) + 14;
            roundRect(cr, x, y, pillW, pillH, Math.min(12, pillH / 2));
            cr.setSourceRGBA(0.06, 0.09, 0.16, 0.92);
            cr.fillPreserve();
            cr.setSourceRGBA(r, g, b, a);
            cr.setLineWidth(2);
            cr.stroke();
            cr.setSourceRGBA(0.96, 0.97, 0.98, 1);
            cr.setFontSize(fontSize);
            lines.forEach((line, index) => {
                cr.moveTo(x + 12, y + 14 + fontSize + index * (fontSize + 6));
                cr.showText(line.slice(0, 60));
            });
        }
    }

    _drawStatus(cr, status, width, height) {
        const mode = String(status.mode ?? 'normal').toLowerCase();
        const caption = mode === 'normal' || !mode
            ? String(status.text)
            : `${mode.toUpperCase()} - ${status.text}`;
        cr.selectFontFace('Sans', Cairo.FontSlant.NORMAL, Cairo.FontWeight.BOLD);
        const fontSize = 15;
        cr.setFontSize(fontSize);
        const pillW = Math.min(width - 32, caption.length * fontSize * 0.68 + 24);
        const pillH = fontSize + 18;
        const x = (width - pillW) / 2;
        const y = height - pillH - 24;
        roundRect(cr, x, y, pillW, pillH, pillH / 2);
        cr.setSourceRGBA(0.06, 0.09, 0.16, 0.92);
        cr.fillPreserve();
        const [r, g, b] = parseColor(mode === 'tutoring' ? '#c4b5fd' : mode === 'paused' ? '#fbbf24' : '#38bdf8');
        cr.setSourceRGBA(r, g, b, 1);
        cr.setLineWidth(2);
        cr.stroke();
        cr.setSourceRGBA(0.96, 0.97, 0.98, 1);
        cr.setFontSize(fontSize);
        cr.moveTo(x + 12, y + 18);
        cr.showText(caption.slice(0, 80));
    }
});

export default class RideAlongOverlayExtension extends Extension {
    enable() {
        this._state = {annotations: [], cursor: null, status: null, bar: {visible: false}};

        this._annotationLayer = new AnnotationLayer();
        this._annotationLayer.set_size(global.stage.width, global.stage.height);
        Main.layoutManager.addTopChrome(this._annotationLayer, {
            affectsInputRegion: false,
            trackFullscreen: false,
        });

        this._bar = new St.BoxLayout({
            reactive: true,
            can_focus: false,
            style: 'background-color: rgba(15, 23, 42, 0.92); border: 2px solid #38bdf8; border-radius: 14px; padding: 6px 10px; spacing: 6px;',
        });
        this._bar.add_child(this._makeButton('Take over', 'takeover'));
        this._bar.add_child(this._makeButton('Hand back', 'handback'));
        this._bar.add_child(this._makeButton('Stop', 'stop'));
        Main.layoutManager.addTopChrome(this._bar, {
            affectsInputRegion: true,
            trackFullscreen: false,
        });
        this._bar.hide();

        this._dbusSub = Gio.DBus.session.signal_subscribe(
            DBUS_NAME,
            DBUS_IFACE,
            'StateChanged',
            DBUS_PATH,
            null,
            Gio.DBusSignalFlags.NONE,
            (_connection, _sender, _path, _iface, _signal, parameters) => {
                try {
                    const [payload] = parameters.deepUnpack();
                    this._applyState(typeof payload === 'string' ? payload : JSON.stringify(payload));
                } catch (_error) {
                    // Ignore malformed status updates from the bus.
                }
            },
        );

        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            this._loadStateFile();
            return GLib.SOURCE_CONTINUE;
        });
        this._loadStateFile();
    }

    disable() {
        if (this._dbusSub) {
            Gio.DBus.session.signal_unsubscribe(this._dbusSub);
            this._dbusSub = 0;
        }
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        if (this._annotationLayer) {
            Main.layoutManager.removeChrome(this._annotationLayer);
            this._annotationLayer.destroy();
            this._annotationLayer = null;
        }
        if (this._bar) {
            Main.layoutManager.removeChrome(this._bar);
            this._bar.destroy();
            this._bar = null;
        }
        this._state = null;
    }

    _makeButton(label, command) {
        const text = new St.Label({text: label});
        const button = new St.Button({
            reactive: true,
            can_focus: false,
            style: 'background-color: rgba(56, 189, 248, 0.16); border-radius: 10px; padding: 5px 10px;',
            child: text,
        });
        button.connect('clicked', () => this._emitCommand(command));
        return button;
    }

    _emitCommand(command) {
        try {
            Gio.DBus.session.emit_signal(
                null,
                DBUS_PATH,
                DBUS_IFACE,
                'Command',
                new GLib.Variant('(s)', [command]),
            );
        } catch (_error) {
            // The driver/viewer also provides in-page controls; ignore bus errors.
        }
    }

    _loadStateFile() {
        const runtimeDir = GLib.get_user_runtime_dir();
        if (!runtimeDir) return;
        const path = GLib.build_filenamev([runtimeDir, 'ridealong', 'overlay-state.json']);
        try {
            const [ok, contents] = GLib.file_get_contents(path);
            if (!ok) return;
            const text = new TextDecoder().decode(contents);
            this._applyState(text);
        } catch (_error) {
            // State file is optional; D-Bus signal updates remain active.
        }
    }

    _applyState(payload) {
        if (!this._annotationLayer) return;
        let state = payload;
        if (typeof payload === 'string') {
            try {
                state = JSON.parse(payload);
            } catch (_error) {
                return;
            }
        }
        if (!state || typeof state !== 'object') return;
        this._state = {...this._state, ...state};

        const visible = state.visible !== false;
        const annotations = Array.isArray(state.annotations)
            ? state.annotations
            : (state.annotationsBySession ? Object.values(state.annotationsBySession).flat() : this._state.annotations ?? []);
        this._annotationLayer.setState({
            visible,
            annotations,
            cursor: state.cursor !== undefined ? state.cursor : (this._state.cursor ?? null),
            status: state.status !== undefined ? state.status : (this._state.status ?? null),
            presence: state.presence !== undefined ? state.presence : (this._state.presence ?? null),
        });

        const bar = visible ? (state.bar !== undefined ? state.bar : (this._state.bar ?? {visible: false})) : {visible: false};
        if (bar.visible) {
            this._bar.show();
            this._positionBar(bar);
        } else {
            this._bar.hide();
        }
        this._writeAck(state, visible);
    }

    _writeAck(state, visible) {
        const runtimeDir = GLib.get_user_runtime_dir();
        if (!runtimeDir) return;
        try {
            const dirPath = GLib.build_filenamev([runtimeDir, 'ridealong']);
            GLib.mkdir_with_parents(dirPath, 0o700);
            const path = GLib.build_filenamev([dirPath, 'overlay-state-ack.json']);
            const payload = JSON.stringify({
                generation: Number(state.generation ?? 0),
                captureHidden: state.captureHidden === true || !visible,
                visible,
            });
            GLib.file_set_contents(path, new TextEncoder().encode(payload));
        } catch (_error) {
            // A missing ack only disables the capture-sync fast path.
        }
    }

    _positionBar(bar) {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor) return;
        const [, naturalWidth] = this._bar.get_preferred_width(-1);
        const [, naturalHeight] = this._bar.get_preferred_height(-1);
        const margin = 16;
        const position = String(bar.position ?? 'top-right').toLowerCase();
        let x = monitor.x + monitor.width - naturalWidth - margin;
        let y = monitor.y + margin;
        if (position === 'top-left') {
            x = monitor.x + margin;
            y = monitor.y + margin;
        } else if (position === 'top-center') {
            x = monitor.x + Math.max(margin, (monitor.width - naturalWidth) / 2);
            y = monitor.y + margin;
        } else if (position === 'bottom-left') {
            x = monitor.x + margin;
            y = monitor.y + monitor.height - naturalHeight - margin;
        } else if (position === 'bottom-center') {
            x = monitor.x + Math.max(margin, (monitor.width - naturalWidth) / 2);
            y = monitor.y + monitor.height - naturalHeight - margin;
        } else if (position === 'bottom-right') {
            x = monitor.x + monitor.width - naturalWidth - margin;
            y = monitor.y + monitor.height - naturalHeight - margin;
        }
        this._bar.set_position(Math.round(x), Math.round(y));
    }
}
