#![allow(dead_code)]

//! Unified overlay manager for RideAlong Phase 3.
//!
//! Owns pure overlay state (annotations with TTLs, cursor, status caption,
//! control bar) and lazily creates a live click-through X11 overlay window
//! only when there is something to show. Screenshot capture wraps capture with
//! an RAII guard that hides the live surfaces, syncs the X server, and always
//! restores them afterward.

pub mod mask;
pub mod wayland;
pub mod x11;

use std::time::Instant;

use serde_json::{json, Map, Value};

use crate::session::{DriverError, Rect};

use self::mask::{
    normalize_color, Annotation, AnnotationKind, ControlBarState, OverlayCursor, OverlayState,
    OverlayStatus, PresenceScene, DEFAULT_COLOR, DEFAULT_STROKE_WIDTH, DEFAULT_TTL_MS, MAX_TTL_MS,
    MIN_TTL_MS,
};
use self::x11::X11Overlay;

fn value_as_number(value: &Value) -> Option<f64> {
    if let Some(number) = value.as_f64() {
        if number.is_finite() {
            return Some(number);
        }
    }
    if let Some(integer) = value.as_i64() {
        return Some(integer as f64);
    }
    value
        .as_u64()
        .map(|unsigned| unsigned.min(i64::MAX as u64) as f64)
}

fn opt_annotation_i32(
    object: &Map<String, Value>,
    field: &str,
    index: usize,
) -> Result<Option<i32>, DriverError> {
    match object.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => {
            let Some(number) = value_as_number(value) else {
                return Err(DriverError::InvalidArgs(format!(
                    "annotation[{index}].{field} must be a finite number"
                )));
            };
            let rounded = number.round();
            if rounded < i32::MIN as f64 || rounded > i32::MAX as f64 {
                return Err(DriverError::InvalidArgs(format!(
                    "annotation[{index}].{field} is out of range"
                )));
            }
            Ok(Some(rounded as i32))
        }
    }
}

fn opt_annotation_string(
    object: &Map<String, Value>,
    field: &str,
) -> Option<String> {
    object
        .get(field)
        .and_then(Value::as_str)
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

pub fn parse_annotation_value(raw: &Value, index: usize) -> Result<Annotation, DriverError> {
    let Some(object) = raw.as_object() else {
        return Err(DriverError::InvalidArgs(format!(
            "annotation[{index}] must be an object"
        )));
    };
    let kind_raw = object
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let Some(kind) = AnnotationKind::parse(&kind_raw) else {
        return Err(DriverError::InvalidArgs(format!(
            "annotation[{index}].kind must be one of: {}",
            AnnotationKind::all_names().join(", ")
        )));
    };
    let steps = match object.get("steps") {
        Some(Value::Array(steps)) => {
            let parsed_steps: Vec<String> = steps
                .iter()
                .filter_map(Value::as_str)
                .map(|step| step.trim().to_string())
                .filter(|step| !step.is_empty())
                .map(|step| step.chars().take(200).collect())
                .take(12)
                .collect();
            if parsed_steps.is_empty() {
                None
            } else {
                Some(parsed_steps)
            }
        }
        _ => None,
    };
    let mut annotation = Annotation {
        kind,
        id: opt_annotation_string(object, "id")
            .unwrap_or_else(|| format!("ann-{}", index + 1)),
        color: match object.get("color").and_then(Value::as_str) {
            Some(color) => normalize_color(color),
            None => DEFAULT_COLOR.to_string(),
        },
        stroke_width: match object.get("strokeWidth") {
            None | Some(Value::Null) => DEFAULT_STROKE_WIDTH,
            Some(value) => match value_as_number(value) {
                Some(number) => number.round().clamp(1.0, 20.0) as i32,
                None => {
                    return Err(DriverError::InvalidArgs(format!(
                        "annotation[{index}].strokeWidth must be a finite number"
                    )))
                }
            },
        },
        ttl_ms: match object.get("ttlMs") {
            None | Some(Value::Null) => DEFAULT_TTL_MS,
            Some(value) => match value_as_number(value) {
                Some(number) => number
                    .round()
                    .clamp(MIN_TTL_MS as f64, MAX_TTL_MS as f64) as u64,
                None => {
                    return Err(DriverError::InvalidArgs(format!(
                        "annotation[{index}].ttlMs must be a finite number"
                    )))
                }
            },
        },
        ref_id: opt_annotation_string(object, "ref"),
        label: opt_annotation_string(object, "label")
            .map(|label| label.chars().take(240).collect()),
        text: opt_annotation_string(object, "text")
            .map(|text| text.chars().take(400).collect()),
        steps,
        x: opt_annotation_i32(object, "x", index)?,
        y: opt_annotation_i32(object, "y", index)?,
        width: opt_annotation_i32(object, "width", index)?,
        height: opt_annotation_i32(object, "height", index)?,
        radius: opt_annotation_i32(object, "radius", index)?,
        from_x: opt_annotation_i32(object, "fromX", index)?,
        from_y: opt_annotation_i32(object, "fromY", index)?,
        to_x: opt_annotation_i32(object, "toX", index)?,
        to_y: opt_annotation_i32(object, "toY", index)?,
        ..Default::default()
    };
    annotation.normalize();
    Ok(annotation)
}

fn apply_ref_bounds(annotation: &mut Annotation, bounds: Rect) {
    let center = bounds.center();
    match annotation.kind {
        AnnotationKind::Circle => {
            if annotation.x.is_none() {
                annotation.x = Some(center.0);
            }
            if annotation.y.is_none() {
                annotation.y = Some(center.1);
            }
            if annotation.radius.is_none() {
                let radius = ((bounds.width.min(bounds.height) as i32) / 2).max(8);
                annotation.radius = Some(radius);
            }
        }
        AnnotationKind::Box | AnnotationKind::Highlight => {
            if annotation.x.is_none() {
                annotation.x = Some(bounds.x);
            }
            if annotation.y.is_none() {
                annotation.y = Some(bounds.y);
            }
            if annotation.width.is_none() {
                annotation.width = Some(bounds.width as i32);
            }
            if annotation.height.is_none() {
                annotation.height = Some(bounds.height as i32);
            }
        }
        AnnotationKind::Label | AnnotationKind::Steps => {
            if annotation.x.is_none() {
                annotation.x = Some(bounds.x);
            }
            if annotation.y.is_none() {
                annotation.y = Some(bounds.y);
            }
        }
        AnnotationKind::Arrow => {
            let has_to = annotation.to_x.is_some() || annotation.to_y.is_some();
            let has_from = annotation.from_x.is_some() || annotation.from_y.is_some();
            if !has_to {
                annotation.to_x = Some(center.0);
                annotation.to_y = Some(center.1);
            } else {
                if annotation.to_x.is_none() {
                    annotation.to_x = Some(center.0);
                }
                if annotation.to_y.is_none() {
                    annotation.to_y = Some(center.1);
                }
            }
            if !has_from {
                if let (Some(x), Some(y)) = (annotation.x, annotation.y) {
                    annotation.from_x = Some(x);
                    annotation.from_y = Some(y);
                } else {
                    let to_x = annotation.to_x.unwrap_or(center.0);
                    let to_y = annotation.to_y.unwrap_or(center.1);
                    annotation.from_x = Some((to_x - 80).max(0));
                    annotation.from_y = Some((to_y - 60).max(0));
                }
            } else {
                if annotation.from_x.is_none() {
                    annotation.from_x = Some(0);
                }
                if annotation.from_y.is_none() {
                    annotation.from_y = Some(0);
                }
            }
        }
    }
}

fn apply_geometry_defaults(annotation: &mut Annotation) {
    match annotation.kind {
        AnnotationKind::Circle => {
            if annotation.x.is_none() || annotation.y.is_none() {
                let fallback = match (
                    annotation.from_x,
                    annotation.from_y,
                    annotation.to_x,
                    annotation.to_y,
                ) {
                    (Some(fx), Some(fy), Some(tx), Some(ty)) => ((fx + tx) / 2, (fy + ty) / 2),
                    _ => (0, 0),
                };
                annotation.x.get_or_insert(fallback.0);
                annotation.y.get_or_insert(fallback.1);
            }
            if annotation.radius.is_none() {
                let radius = annotation
                    .width
                    .map(|width| width.unsigned_abs() as i32 / 2)
                    .or_else(|| {
                        annotation
                            .height
                            .map(|height| height.unsigned_abs() as i32 / 2)
                    })
                    .unwrap_or(40)
                    .max(4);
                annotation.radius = Some(radius);
            }
        }
        AnnotationKind::Box | AnnotationKind::Highlight => {
            annotation.x.get_or_insert(0);
            annotation.y.get_or_insert(0);
            if annotation.width.is_none() {
                let width = match (annotation.from_x, annotation.to_x) {
                    (Some(from), Some(to)) => (to - from).unsigned_abs() as i32,
                    _ => 80,
                };
                annotation.width = Some(width.max(1));
            }
            if annotation.height.is_none() {
                let height = match (annotation.from_y, annotation.to_y) {
                    (Some(from), Some(to)) => (to - from).unsigned_abs() as i32,
                    _ => 60,
                };
                annotation.height = Some(height.max(1));
            }
        }
        AnnotationKind::Label | AnnotationKind::Steps => {
            annotation.x.get_or_insert(0);
            annotation.y.get_or_insert(0);
        }
        AnnotationKind::Arrow => {
            let has_explicit = annotation.from_x.is_some()
                || annotation.from_y.is_some()
                || annotation.to_x.is_some()
                || annotation.to_y.is_some();
            if !has_explicit {
                if let (Some(x), Some(y)) = (annotation.x, annotation.y) {
                    annotation.from_x = Some(x);
                    annotation.from_y = Some(y);
                    annotation.to_x = Some(x + annotation.width.unwrap_or(100));
                    annotation.to_y = Some(y + annotation.height.unwrap_or(60));
                } else {
                    annotation.from_x = Some(0);
                    annotation.from_y = Some(0);
                    annotation.to_x = Some(100);
                    annotation.to_y = Some(60);
                }
            } else {
                let from_x = annotation
                    .from_x
                    .or(annotation.x)
                    .unwrap_or(0);
                let from_y = annotation
                    .from_y
                    .or(annotation.y)
                    .unwrap_or(0);
                annotation.from_x = Some(from_x);
                annotation.from_y = Some(from_y);
                annotation.to_x.get_or_insert(from_x + 100);
                annotation.to_y.get_or_insert(from_y + 60);
            }
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct AnnotateResult {
    pub generation: u64,
    pub count: usize,
    pub active: bool,
    pub window_id: Option<u32>,
}

pub struct CaptureGuard<'a> {
    manager: &'a mut OverlayManager,
    released: bool,
}

impl<'a> CaptureGuard<'a> {
    pub fn release(mut self) {
        if !self.released {
            self.released = true;
            self.manager.end_capture();
        }
    }
}

impl Drop for CaptureGuard<'_> {
    fn drop(&mut self) {
        if !self.released {
            self.released = true;
            self.manager.end_capture();
        }
    }
}

pub struct OverlayManager {
    state: OverlayState,
    display: String,
    backend: String,
    x11: Option<X11Overlay>,
    x11_error: Option<String>,
    wayland: Option<wayland::WaylandOverlayPublisher>,
    presence: PresenceScene,
}

impl OverlayManager {
    pub fn new(display: impl Into<String>, backend: impl Into<String>) -> Self {
        let backend = backend.into();
        let wayland = if backend == "x11" {
            None
        } else {
            Some(wayland::WaylandOverlayPublisher::new())
        };
        Self {
            state: OverlayState::new(),
            display: display.into(),
            backend,
            x11: None,
            x11_error: None,
            wayland,
            presence: PresenceScene::empty(),
        }
    }

    fn wayland_payload(&self) -> Value {
        let hidden = self.state.is_capture_hidden();
        let annotations: Vec<Value> = if hidden {
            Vec::new()
        } else {
            self.state
                .annotations_for_render()
                .into_iter()
                .filter_map(|annotation| serde_json::to_value(annotation).ok())
                .collect()
        };
        let cursor = if hidden {
            Value::Null
        } else {
            self.state
                .cursor_for_render()
                .and_then(|cursor| serde_json::to_value(cursor).ok())
                .unwrap_or(Value::Null)
        };
        let status = if hidden {
            Value::Null
        } else {
            self.state
                .status_for_render()
                .and_then(|status| serde_json::to_value(status).ok())
                .unwrap_or(Value::Null)
        };
        let presence = if hidden {
            json!({"visible": false})
        } else {
            let ripple = self.presence.ripple.as_ref().map(|ripple| {
                json!({
                    "x": ripple.x,
                    "y": ripple.y,
                    "progress": ripple.progress,
                })
            });
            json!({
                "visible": self.presence.visible,
                "agent": self.presence.agent,
                "label": self.presence.label,
                "opacity": self.presence.opacity,
                "ripple": ripple,
            })
        };
        let bar = if hidden {
            json!({"visible": false})
        } else {
            serde_json::to_value(self.state.bar()).unwrap_or_else(|_| json!({"visible": false}))
        };
        json!({
            "generation": self.state.generation(),
            "visible": !hidden && (self.state.visible() || self.presence.visible),
            "captureHidden": hidden,
            "annotations": annotations,
            "cursor": cursor,
            "status": status,
            "presence": presence,
            "bar": bar,
            "backend": "wayland",
        })
    }

    fn publish_wayland_state(&mut self) {
        let payload = self.wayland_payload();
        if let Some(publisher) = self.wayland.as_mut() {
            publisher.publish(&payload);
        }
    }

    pub fn state(&self) -> &OverlayState {
        &self.state
    }

    pub fn generation(&self) -> u64 {
        self.state.generation()
    }

    pub fn active(&self) -> bool {
        self.state.active() || !self.presence.is_empty()
    }

    pub fn visible(&self) -> bool {
        self.active() && !self.state.is_capture_hidden()
    }

    pub fn presence(&self) -> &PresenceScene {
        &self.presence
    }

    /// Replace the action-driven presence layer and re-render only if it changed.
    pub fn set_presence_scene(&mut self, scene: PresenceScene) -> Result<(), DriverError> {
        if self.presence == scene {
            return Ok(());
        }
        self.presence = scene;
        self.sync_live_overlay()
    }

    pub fn clear_presence_scene(&mut self) -> Result<(), DriverError> {
        self.set_presence_scene(PresenceScene::empty())
    }

    pub fn session_annotation_count(&self, session_id: &str) -> usize {
        self.state.session_annotation_count(session_id)
    }

    pub fn total_annotation_count(&self) -> usize {
        self.state.total_annotation_count()
    }

    pub fn window_id(&self) -> Option<u32> {
        self.x11.as_ref().and_then(|overlay| overlay.window_id())
    }

    pub fn window_ids(&self) -> Vec<u32> {
        self.window_id().into_iter().collect()
    }

    pub fn status(&self) -> &OverlayStatus {
        self.state.status()
    }

    pub fn bar(&self) -> &ControlBarState {
        self.state.bar()
    }

    pub fn annotate<F>(
        &mut self,
        session_id: &str,
        annotations: Vec<Annotation>,
        resolve_ref: &mut F,
        replace: bool,
        now: Instant,
    ) -> Result<AnnotateResult, DriverError>
    where
        F: FnMut(&str) -> Result<Rect, DriverError>,
    {
        let mut resolved = Vec::with_capacity(annotations.len());
        for mut annotation in annotations {
            annotation.normalize();
            if let Some(ref_id) = annotation.ref_id.clone() {
                let bounds = resolve_ref(&ref_id)?;
                apply_ref_bounds(&mut annotation, bounds);
            }
            apply_geometry_defaults(&mut annotation);
            resolved.push(annotation);
        }
        self.state.annotate(session_id, resolved, replace, now);
        let failure = self.sync_live_overlay().err();
        let outcome = AnnotateResult {
            generation: self.generation(),
            count: self.session_annotation_count(session_id),
            active: self.active(),
            window_id: self.window_id(),
        };
        if let Some(error) = failure {
            Err(error)
        } else {
            Ok(outcome)
        }
    }

    pub fn clear(&mut self, session_id: Option<&str>) -> Result<(), DriverError> {
        match session_id {
            Some(session_id) => {
                self.state.clear_session(session_id);
                self.state.clear_chrome_if_empty();
            }
            None => {
                self.state.destroy_all();
            }
        }
        self.sync_live_overlay()
    }

    pub fn cleanup_session(&mut self, session_id: &str) -> Result<(), DriverError> {
        self.clear(Some(session_id))
    }

    pub fn set_cursor(
        &mut self,
        session_id: &str,
        cursor: OverlayCursor,
    ) -> Result<(), DriverError> {
        self.state.set_cursor(session_id, cursor);
        self.sync_live_overlay()
    }

    pub fn update_status(
        &mut self,
        session_id: Option<&str>,
        text: Option<String>,
        mode: Option<String>,
        visible: Option<bool>,
    ) -> Result<(), DriverError> {
        self.state.update_status(session_id, text, mode, visible);
        self.sync_live_overlay()
    }

    pub fn set_status(
        &mut self,
        session_id: Option<&str>,
        text: Option<String>,
        mode: Option<String>,
        visible: Option<bool>,
    ) -> Result<(), DriverError> {
        self.update_status(session_id, text, mode, visible)
    }

    pub fn update_bar(
        &mut self,
        visible: Option<bool>,
        mode: Option<String>,
        label: Option<String>,
        position: Option<String>,
    ) -> Result<(), DriverError> {
        self.state.update_bar(visible, mode, label, position);
        self.sync_live_overlay()
    }

    pub fn set_bar(
        &mut self,
        visible: Option<bool>,
        mode: Option<String>,
        label: Option<String>,
        position: Option<String>,
    ) -> Result<(), DriverError> {
        self.update_bar(visible, mode, label, position)
    }

    pub fn prune_expired(&mut self, now: Instant) -> Result<bool, DriverError> {
        let removed = self.state.prune_expired(now);
        if removed > 0 {
            self.sync_live_overlay()?;
            Ok(true)
        } else {
            Ok(false)
        }
    }

    /// Service X events for the live overlay window (for example redraw a
    /// cached frame after an Expose) without changing overlay state.
    pub fn service_events(&mut self) {
        if let Some(overlay) = self.x11.as_mut() {
            if let Err(error) = overlay.service_expose() {
                self.x11_error = Some(error.message().to_string());
            }
        }
    }

    pub fn begin_capture(&mut self) -> CaptureGuard<'_> {
        self.state.begin_capture();
        if let Some(overlay) = self.x11.as_mut() {
            if let Err(error) = overlay.hide_for_capture() {
                self.x11_error = Some(error.message().to_string());
            }
        }
        if self.backend != "x11" {
            self.publish_wayland_state();
        }
        CaptureGuard {
            manager: self,
            released: false,
        }
    }

    pub fn end_capture(&mut self) {
        self.state.end_capture();
        if self.state.is_capture_hidden() {
            return;
        }
        if self.backend != "x11" {
            self.publish_wayland_state();
            return;
        }
        if self.active() {
            if let Some(overlay) = self.x11.as_mut() {
                if let Err(error) = overlay.restore_after_capture() {
                    self.x11_error = Some(error.message().to_string());
                    let _ = self.sync_live_overlay();
                } else {
                    self.x11_error = None;
                }
            } else {
                let _ = self.sync_live_overlay();
            }
        } else if let Some(mut overlay) = self.x11.take() {
            overlay.destroy();
        }
    }

    pub fn destroy_all(&mut self) {
        self.state.destroy_all();
        self.presence = PresenceScene::empty();
        if let Some(mut overlay) = self.x11.take() {
            overlay.destroy();
        }
        self.x11_error = None;
        self.publish_wayland_state();
    }

    pub fn status_value(&self) -> Value {
        let mut value = self.state.status_json();
        if let Value::Object(map) = &mut value {
            map.insert("ok".to_string(), Value::Bool(true));
            map.insert(
                "windowId".to_string(),
                self.window_id()
                    .map(Value::from)
                    .unwrap_or(Value::Null),
            );
            map.insert(
                "windowIds".to_string(),
                Value::Array(
                    self.window_ids()
                        .into_iter()
                        .map(Value::from)
                        .collect(),
                ),
            );
            map.insert(
                "backend".to_string(),
                Value::String(self.backend.clone()),
            );
            map.insert(
                "display".to_string(),
                Value::String(self.display.clone()),
            );
            map.insert(
                "x11Error".to_string(),
                self.x11_error
                    .as_ref()
                    .map(|error| Value::String(error.clone()))
                    .unwrap_or(Value::Null),
            );
        }
        value
    }

    pub fn status_json(&self) -> Value {
        self.status_value()
    }

    fn collect_scene(
        &self,
    ) -> (
        Vec<Annotation>,
        Option<OverlayCursor>,
        Option<OverlayStatus>,
        Option<ControlBarState>,
        PresenceScene,
    ) {
        (
            self.state.annotations_for_render(),
            self.state.cursor_for_render(),
            self.state.status_for_render().cloned(),
            self.state.bar_for_render().cloned(),
            self.presence.clone(),
        )
    }

    fn sync_live_overlay(&mut self) -> Result<(), DriverError> {
        if self.backend != "x11" {
            self.publish_wayland_state();
            return Ok(());
        }
        if !self.active() {
            if let Some(mut overlay) = self.x11.take() {
                overlay.destroy();
            }
            self.x11_error = None;
            return Ok(());
        }
        if self.x11.is_none() {
            match X11Overlay::new(&self.display) {
                Ok(mut overlay) => {
                    if self.state.is_capture_hidden() {
                        let _ = overlay.hide_for_capture();
                    }
                    self.x11 = Some(overlay);
                    self.x11_error = None;
                }
                Err(error) => {
                    self.x11_error = Some(error.message().to_string());
                    return Err(error);
                }
            }
        }
        let (annotations, cursor, status, bar, presence) = self.collect_scene();
        if let Some(overlay) = self.x11.as_mut() {
            if let Err(error) = overlay.show_annotations(
                &annotations,
                cursor.as_ref(),
                status.as_ref(),
                bar.as_ref(),
                Some(&presence),
            ) {
                self.x11_error = Some(error.message().to_string());
                return Err(error);
            }
            self.x11_error = None;
        }
        Ok(())
    }
}

impl Drop for OverlayManager {
    fn drop(&mut self) {
        if let Some(mut overlay) = self.x11.take() {
            overlay.destroy();
        }
    }
}

// Keep JSON helpers referenced for callers building overlay responses.
pub fn overlay_json_status(status: &OverlayStatus) -> Value {
    json!({
        "visible": status.visible,
        "text": status.text,
        "mode": status.mode,
    })
}

impl Default for OverlayManager {
    fn default() -> Self {
        Self::new(":99", "x11")
    }
}
