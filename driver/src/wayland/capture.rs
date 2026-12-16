#![allow(dead_code)]

use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use zbus::zvariant::OwnedValue;

use crate::wayland::portal::PortalStream;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CaptureBackend {
    PipeWire,
    Screencopy,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PipeWireStreamMetadata {
    pub node_id: u32,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub logical_width: Option<i32>,
    pub logical_height: Option<i32>,
    pub position_x: i32,
    pub position_y: i32,
    pub mapping_id: Option<String>,
    pub source_type: Option<u32>,
    pub cursor_mode: Option<u32>,
}

fn pair_i32(value: &OwnedValue) -> Option<(i32, i32)> {
    let cloned = value.try_clone().ok()?;
    if let Ok((first, second)) = <(i32, i32)>::try_from(cloned.try_clone().ok()?) {
        return Some((first, second));
    }
    if let Ok((first, second)) = <(u32, u32)>::try_from(cloned) {
        return Some((
            first.min(i32::MAX as u32) as i32,
            second.min(i32::MAX as u32) as i32,
        ));
    }
    None
}

fn props_u32(properties: &HashMap<String, OwnedValue>, key: &str) -> Option<u32> {
    let value = properties.get(key)?.try_clone().ok()?;
    u32::try_from(value).ok()
}

fn props_string(properties: &HashMap<String, OwnedValue>, key: &str) -> Option<String> {
    let value = properties.get(key)?.try_clone().ok()?;
    String::try_from(value).ok()
}

impl PipeWireStreamMetadata {
    pub fn from_properties(node_id: u32, properties: &HashMap<String, OwnedValue>) -> Self {
        let size = properties.get("size").and_then(pair_i32);
        let logical = properties
            .get("logical_size")
            .and_then(pair_i32)
            .or(size);
        let position = properties
            .get("position")
            .and_then(pair_i32)
            .unwrap_or((0, 0));
        let (width, height) = match size {
            Some((w, h)) if w > 0 && h > 0 => (Some(w as u32), Some(h as u32)),
            _ => (None, None),
        };
        let (logical_width, logical_height) = match logical {
            Some((w, h)) if w > 0 && h > 0 => (Some(w), Some(h)),
            _ => (None, None),
        };
        Self {
            node_id,
            width,
            height,
            logical_width,
            logical_height,
            position_x: position.0,
            position_y: position.1,
            mapping_id: props_string(properties, "mapping_id"),
            source_type: props_u32(properties, "source_type"),
            cursor_mode: props_u32(properties, "cursor_mode"),
        }
    }

    pub fn from_portal_stream(stream: &PortalStream) -> Self {
        Self::from_properties(stream.node_id, &stream.properties)
    }

    pub fn logical_or_pixel_size(&self) -> Option<(u32, u32)> {
        if let (Some(width), Some(height)) = (self.width, self.height) {
            return Some((width, height));
        }
        match (self.logical_width, self.logical_height) {
            (Some(width), Some(height)) if width > 0 && height > 0 => {
                Some((width as u32, height as u32))
            }
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ScreencopySupport {
    pub available: bool,
    pub protocol: String,
    pub reason: String,
}

pub fn detect_screencopy_fallback(
    compositor: &str,
    env: &HashMap<String, String>,
) -> ScreencopySupport {
    let display = env
        .get("WAYLAND_DISPLAY")
        .or_else(|| env.get("WAYLAND_SOCKET"))
        .map(|value| !value.trim().is_empty())
        .unwrap_or(false);
    if !display {
        return ScreencopySupport {
            available: false,
            protocol: "zwlr_screencopy_manager_v1".to_string(),
            reason: "no Wayland display is available".to_string(),
        };
    }
    let compositor_lower = compositor.to_ascii_lowercase();
    let wlroots = matches!(
        compositor_lower.as_str(),
        "sway" | "hyprland" | "river" | "wayfire" | "labwc" | "wlroots" | "dwl"
    );
    if wlroots || env.get("RIDEALONG_SCREENCOPY").map(String::as_str) == Some("1") {
        ScreencopySupport {
            available: true,
            protocol: "zwlr_screencopy_manager_v1".to_string(),
            reason: format!("{compositor} exposes zwlr_screencopy_manager_v1 as capture fallback"),
        }
    } else {
        ScreencopySupport {
            available: false,
            protocol: "zwlr_screencopy_manager_v1".to_string(),
            reason: format!(
                "{compositor} does not expose zwlr_screencopy_manager_v1; use the ScreenCast PipeWire portal"
            ),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WaylandFrame {
    pub seq: u64,
    pub stream_node_id: u32,
    pub width: u32,
    pub height: u32,
    pub timestamp_ms: u64,
    pub backend: CaptureBackend,
}

#[derive(Debug, Clone)]
pub struct MonotonicClock {
    last_ms: u64,
}

impl Default for MonotonicClock {
    fn default() -> Self {
        Self::new()
    }
}

impl MonotonicClock {
    pub fn new() -> Self {
        Self { last_ms: 0 }
    }

    pub fn now_ms(&mut self) -> u64 {
        let wall = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_millis().min(u64::MAX as u128) as u64)
            .unwrap_or(0);
        let next = if wall <= self.last_ms {
            self.last_ms.saturating_add(1)
        } else {
            wall
        };
        self.last_ms = next;
        next
    }

    pub fn advance(&mut self, timestamp_ms: u64) -> u64 {
        let next = if timestamp_ms <= self.last_ms {
            self.last_ms.saturating_add(1)
        } else {
            timestamp_ms
        };
        self.last_ms = next;
        next
    }

    pub fn last_ms(&self) -> u64 {
        self.last_ms
    }
}

/// Wayland capture session abstraction: PipeWire stream metadata, screencopy
/// fallback detection, monotonic frame timestamps and clean teardown.
pub struct WaylandCaptureSession {
    streams: Vec<PipeWireStreamMetadata>,
    selected_stream: Option<u32>,
    backend: CaptureBackend,
    screencopy: ScreencopySupport,
    clock: MonotonicClock,
    frame_seq: u64,
    last_frame: Option<WaylandFrame>,
    closed: bool,
}

impl WaylandCaptureSession {
    pub fn new(
        streams: Vec<PipeWireStreamMetadata>,
        compositor: &str,
        env: &HashMap<String, String>,
    ) -> Result<Self, String> {
        let screencopy = detect_screencopy_fallback(compositor, env);
        let backend = if !streams.is_empty() {
            CaptureBackend::PipeWire
        } else if screencopy.available {
            CaptureBackend::Screencopy
        } else {
            return Err(format!(
                "no PipeWire ScreenCast stream is available and screencopy fallback is unavailable: {}",
                screencopy.reason
            ));
        };
        let selected_stream = streams.first().map(|stream| stream.node_id);
        Ok(Self {
            streams,
            selected_stream,
            backend,
            screencopy,
            clock: MonotonicClock::new(),
            frame_seq: 0,
            last_frame: None,
            closed: false,
        })
    }

    pub fn from_portal_streams(
        portal_streams: &[PortalStream],
        compositor: &str,
        env: &HashMap<String, String>,
    ) -> Result<Self, String> {
        let streams: Vec<PipeWireStreamMetadata> = portal_streams
            .iter()
            .map(PipeWireStreamMetadata::from_portal_stream)
            .collect();
        Self::new(streams, compositor, env)
    }

    pub fn backend(&self) -> CaptureBackend {
        self.backend
    }

    pub fn streams(&self) -> &[PipeWireStreamMetadata] {
        &self.streams
    }

    pub fn selected_stream(&self) -> Option<u32> {
        self.selected_stream
    }

    pub fn screencopy(&self) -> &ScreencopySupport {
        &self.screencopy
    }

    pub fn last_frame(&self) -> Option<&WaylandFrame> {
        self.last_frame.as_ref()
    }

    pub fn is_closed(&self) -> bool {
        self.closed
    }

    pub fn select_stream(&mut self, node_id: u32) -> Result<(), String> {
        if self.closed {
            return Err("capture session is closed".to_string());
        }
        if !self.streams.iter().any(|stream| stream.node_id == node_id) {
            return Err(format!("unknown PipeWire stream node {node_id}"));
        }
        self.selected_stream = Some(node_id);
        Ok(())
    }

    pub fn monotonic_now_ms(&mut self) -> u64 {
        self.clock.now_ms()
    }

    pub fn record_frame(
        &mut self,
        width: u32,
        height: u32,
        stream_node_id: Option<u32>,
    ) -> Result<WaylandFrame, String> {
        if self.closed {
            return Err("capture session is closed".to_string());
        }
        let node_id = stream_node_id
            .or(self.selected_stream)
            .or_else(|| self.streams.first().map(|stream| stream.node_id))
            .unwrap_or(0);
        self.frame_seq = self.frame_seq.wrapping_add(1);
        let frame = WaylandFrame {
            seq: self.frame_seq,
            stream_node_id: node_id,
            width,
            height,
            timestamp_ms: self.clock.now_ms(),
            backend: self.backend,
        };
        self.last_frame = Some(frame.clone());
        Ok(frame)
    }

    pub fn teardown(&mut self) {
        if self.closed {
            return;
        }
        self.closed = true;
        self.streams.clear();
        self.selected_stream = None;
        self.last_frame = None;
    }
}

impl Drop for WaylandCaptureSession {
    fn drop(&mut self) {
        self.teardown();
    }
}
