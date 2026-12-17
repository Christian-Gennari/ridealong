#![allow(dead_code)]

//! Wayland overlay backend abstraction.
//!
//! The real compositor connection is intentionally isolated behind these
//! surface descriptors so the driver can report capabilities, model the
//! `zwlr_layer_shell_v1` overlay layer contract and enforce the capture-sync
//! frame timestamp barrier without adding a hard `wayland-client` dependency.
//!
//! Annotation surfaces use the overlay layer with `keyboard_interactivity =
//! none`, `exclusive_zone = 0`, anchors on all four edges and an empty
//! `wl_surface.set_input_region` (click-through). The control bar is a
//! separate surface with a non-empty input region covering only its bar rect.

use std::env;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

pub const ANCHOR_TOP: u8 = 1;
pub const ANCHOR_BOTTOM: u8 = 2;
pub const ANCHOR_LEFT: u8 = 4;
pub const ANCHOR_RIGHT: u8 = 8;
pub const ANCHOR_ALL: u8 = ANCHOR_TOP | ANCHOR_BOTTOM | ANCHOR_LEFT | ANCHOR_RIGHT;

pub const LAYER_OVERLAY: &str = "overlay";
pub const KEYBOARD_INTERACTIVITY_NONE: &str = "none";
pub const GNOME_EXTENSION_UUID: &str = "ridealong-overlay@ridealong.local";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WaylandRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl WaylandRect {
    pub fn new(x: i32, y: i32, width: u32, height: u32) -> Self {
        Self {
            x,
            y,
            width,
            height,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WaylandOverlaySurface {
    pub output: Option<String>,
    pub width: u32,
    pub height: u32,
    pub scale: u32,
    pub transform: String,
    pub layer: String,
    pub keyboard_interactivity: String,
    pub exclusive_zone: i32,
    /// Bitmask using `ANCHOR_TOP`, `ANCHOR_BOTTOM`, `ANCHOR_LEFT`, `ANCHOR_RIGHT`.
    pub anchors: u8,
    /// Empty for annotation surfaces (click-through); only the bar rect for the
    /// separate control bar surface.
    pub input_region: Vec<WaylandRect>,
    pub visible: bool,
}

impl WaylandOverlaySurface {
    pub fn annotation(output: Option<String>, width: u32, height: u32) -> Self {
        Self {
            output,
            width,
            height,
            scale: 1,
            transform: "normal".to_string(),
            layer: LAYER_OVERLAY.to_string(),
            keyboard_interactivity: KEYBOARD_INTERACTIVITY_NONE.to_string(),
            exclusive_zone: 0,
            anchors: ANCHOR_ALL,
            input_region: Vec::new(),
            visible: false,
        }
    }

    pub fn control_bar(
        output: Option<String>,
        width: u32,
        height: u32,
        bar_rect: WaylandRect,
    ) -> Self {
        Self {
            output,
            width,
            height,
            scale: 1,
            transform: "normal".to_string(),
            layer: LAYER_OVERLAY.to_string(),
            keyboard_interactivity: KEYBOARD_INTERACTIVITY_NONE.to_string(),
            exclusive_zone: 0,
            anchors: ANCHOR_BOTTOM | ANCHOR_RIGHT,
            input_region: vec![bar_rect],
            visible: false,
        }
    }

    pub fn anchors_all_edges(&self) -> bool {
        self.anchors == ANCHOR_ALL
    }

    pub fn is_click_through(&self) -> bool {
        self.input_region.is_empty()
    }

    pub fn set_input_region_empty(&mut self) {
        self.input_region.clear();
    }

    pub fn set_input_region(&mut self, rects: Vec<WaylandRect>) {
        self.input_region = rects;
    }

    pub fn set_visible(&mut self, visible: bool) {
        self.visible = visible;
    }

    pub fn set_scale(&mut self, scale: u32) {
        self.scale = scale.max(1);
    }

    pub fn set_transform(&mut self, transform: &str) {
        self.transform = transform.to_ascii_lowercase();
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WaylandControlBarSurface {
    pub surface: WaylandOverlaySurface,
    pub bar_rect: WaylandRect,
}

impl WaylandControlBarSurface {
    pub fn new(
        output: Option<String>,
        width: u32,
        height: u32,
        bar_rect: WaylandRect,
    ) -> Self {
        Self {
            surface: WaylandOverlaySurface::control_bar(output, width, height, bar_rect),
            bar_rect,
        }
    }

    pub fn input_region(&self) -> &[WaylandRect] {
        &self.surface.input_region
    }

    pub fn input_region_covers_only_bar(&self) -> bool {
        self.surface.input_region.len() == 1 && self.surface.input_region[0] == self.bar_rect
    }

    pub fn is_click_through(&self) -> bool {
        false
    }
}

/// File written by the GNOME Shell extension after it applies overlay state.
/// The driver waits for a matching generation before taking agent captures so
/// the extension has hidden annotations and presence before the frame is used.
pub fn overlay_state_ack_path() -> Option<PathBuf> {
    let runtime = env::var("XDG_RUNTIME_DIR")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .or_else(|| {
            env::var("RIDEALONG_RUNTIME_DIR")
                .ok()
                .filter(|value| !value.trim().is_empty())
        })?;
    Some(
        PathBuf::from(runtime)
            .join("ridealong")
            .join("overlay-state-ack.json"),
    )
}

pub fn gnome_extension_installed() -> bool {
    if env::var("RIDEALONG_GNOME_EXTENSION")
        .map(|value| {
            let normalized = value.trim().to_ascii_lowercase();
            normalized == "1" || normalized == "true" || normalized == "yes"
        })
        .unwrap_or(false)
    {
        return true;
    }
    if let Some(home) = env::var_os("HOME") {
        let user_path = PathBuf::from(home)
            .join(".local/share/gnome-shell/extensions")
            .join(GNOME_EXTENSION_UUID)
            .join("extension.js");
        if user_path.is_file() {
            return true;
        }
    }
    let system_path = PathBuf::from("/usr/share/gnome-shell/extensions")
        .join(GNOME_EXTENSION_UUID)
        .join("extension.js");
    system_path.is_file()
}

pub fn wayland_layer_shell_supported_with_extension(
    compositor: &str,
    gnome_extension: bool,
) -> bool {
    let lower = compositor.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    if lower.contains("gnome") || lower.contains("mutter") || lower.contains("ubuntu") {
        return gnome_extension;
    }
    if ["sway", "hyprland", "river", "wayfire", "labwc", "dwl", "wlroots"]
        .iter()
        .any(|name| lower.contains(name))
    {
        return true;
    }
    if lower.contains("kwin") || lower.contains("kde") || lower.contains("plasma") {
        return true;
    }
    if lower.contains("cosmic") {
        return true;
    }
    false
}

/// Report whether the native Wayland overlay path (`zwlr_layer_shell_v1`) is
/// available. GNOME Mutter lacks layer-shell; it needs the optional GNOME Shell
/// extension installed with user consent.
pub fn wayland_layer_shell_supported(compositor: &str) -> bool {
    wayland_layer_shell_supported_with_extension(compositor, gnome_extension_installed())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BarrierFrame {
    Waiting(u64),
    Accepted(u64),
}

/// Capture-sync frame timestamp barrier for PipeWire frames.
///
/// Hiding the overlay commits a frame timestamp. Only a frame whose monotonic
/// timestamp is strictly greater than the hide commit can contain the hidden
/// state, so frames with `timestamp <= hide_commit` are rejected.
#[derive(Debug, Clone, Default)]
pub struct CaptureSyncBarrier {
    hide_commit_timestamp_ms: Option<u64>,
    waiting: bool,
}

impl CaptureSyncBarrier {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn begin_hide(&mut self, commit_timestamp_ms: u64) {
        self.hide_commit_timestamp_ms = Some(commit_timestamp_ms);
        self.waiting = true;
    }

    pub fn hide_commit_timestamp(&self) -> Option<u64> {
        self.hide_commit_timestamp_ms
    }

    pub fn is_waiting(&self) -> bool {
        self.waiting
    }

    /// Pure predicate: true when a frame timestamp is fresh enough for capture.
    pub fn check_frame(&self, frame_timestamp_ms: u64) -> bool {
        if !self.waiting {
            return true;
        }
        match self.hide_commit_timestamp_ms {
            Some(commit) => frame_timestamp_ms > commit,
            None => true,
        }
    }

    /// Consume the barrier when a fresh frame arrives. Returns true when the
    /// frame timestamp is strictly greater than the hide commit.
    pub fn accept_frame(&mut self, frame_timestamp_ms: u64) -> bool {
        if self.check_frame(frame_timestamp_ms) {
            self.waiting = false;
            true
        } else {
            false
        }
    }

    /// Inspect one frame without consuming the barrier.
    pub fn observe_frame(&mut self, frame_timestamp_ms: u64) -> BarrierFrame {
        if self.waiting {
            if self.accept_frame(frame_timestamp_ms) {
                BarrierFrame::Accepted(frame_timestamp_ms)
            } else {
                BarrierFrame::Waiting(frame_timestamp_ms)
            }
        } else {
            BarrierFrame::Accepted(frame_timestamp_ms)
        }
    }

    /// Wait until the provided PipeWire frame source yields a frame whose
    /// timestamp is strictly greater than the hide commit. Returns `None` on
    /// timeout.
    pub fn wait_for_frame<F>(&mut self, mut next_frame_timestamp: F, timeout: Duration) -> Option<u64>
    where
        F: FnMut() -> Option<u64>,
    {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(timestamp) = next_frame_timestamp() {
                if self.accept_frame(timestamp) {
                    return Some(timestamp);
                }
            }
            if Instant::now() >= deadline {
                return None;
            }
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    pub fn finish(&mut self) {
        self.hide_commit_timestamp_ms = None;
        self.waiting = false;
    }
}

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use serde_json::Value;

/// Publishes overlay/presence state for the optional GNOME Shell extension
/// through `$XDG_RUNTIME_DIR/ridealong/overlay-state.json` and the
/// `org.ridealong.Overlay.StateChanged` D-Bus signal.
pub struct WaylandOverlayPublisher {
    path: PathBuf,
    connection: Option<zbus::blocking::Connection>,
    last_payload: Option<String>,
    write_failed: bool,
}

impl WaylandOverlayPublisher {
    pub fn new() -> Self {
        let runtime = env::var("XDG_RUNTIME_DIR")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .or_else(|| {
                env::var("RIDEALONG_RUNTIME_DIR")
                    .ok()
                    .filter(|value| !value.trim().is_empty())
            });
        let path = env::var("RIDEALONG_OVERLAY_STATE_PATH")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                runtime
                    .as_ref()
                    .map(|dir| PathBuf::from(dir).join("ridealong").join("overlay-state.json"))
            })
            .unwrap_or_else(|| PathBuf::from("/tmp/ridealong/overlay-state.json"));
        let connection = zbus::blocking::Connection::session().ok();
        Self {
            path,
            connection,
            last_payload: None,
            write_failed: false,
        }
    }

    pub fn path(&self) -> &PathBuf {
        &self.path
    }

    pub fn publish(&mut self, state: &Value) {
        let payload = match serde_json::to_string(state) {
            Ok(text) => text,
            Err(_) => return,
        };
        if self.last_payload.as_deref() == Some(payload.as_str()) {
            return;
        }
        self.last_payload = Some(payload.clone());
        if let Some(parent) = self.path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let temp = self.path.with_extension(format!("json.tmp-{}", std::process::id()));
        let result = (|| -> std::io::Result<()> {
            let mut options = OpenOptions::new();
            options.write(true).create(true).truncate(true).mode(0o600);
            let mut file = options.open(&temp)?;
            file.write_all(payload.as_bytes())?;
            file.write_all(b"\n")?;
            file.sync_all()?;
            fs::set_permissions(&temp, fs::Permissions::from_mode(0o600))?;
            fs::rename(&temp, &self.path)?;
            Ok(())
        })();
        if result.is_err() {
            if !self.write_failed {
                self.write_failed = true;
            }
            let _ = fs::remove_file(&temp);
        }
        if let Some(connection) = self.connection.as_ref() {
            let _ = connection.emit_signal(
                None::<&str>,
                "/org/ridealong/Overlay",
                "org.ridealong.Overlay",
                "StateChanged",
                &(payload.as_str(),),
            );
        }
    }
}

impl Default for WaylandOverlayPublisher {
    fn default() -> Self {
        Self::new()
    }
}
