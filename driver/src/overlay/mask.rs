#![allow(dead_code)]

//! Pure overlay annotation state, geometry, software ARGB/BGRA rendering and
//! capture masking helpers.
//!
//! The renderer writes straight (non-premultiplied) RGBA bytes in row-major
//! order (`[r, g, b, a]` per pixel). The X11 backend converts that buffer to
//! the server pixel format (premultiplied BGRA for 32-bit ARGB visuals and
//! BGRX for 24-bit Xvfb fallback).

use std::collections::BTreeMap;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use fontdue::{Font, FontSettings};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const DEFAULT_COLOR: &str = "#38bdf8";
pub const DEFAULT_TTL_MS: u64 = 10_000;
pub const MIN_TTL_MS: u64 = 250;
pub const MAX_TTL_MS: u64 = 120_000;
pub const DEFAULT_STROKE_WIDTH: i32 = 3;
pub const MAX_ANNOTATIONS_PER_SESSION: usize = 64;

fn default_color() -> String {
    DEFAULT_COLOR.to_string()
}

fn default_stroke_width() -> i32 {
    DEFAULT_STROKE_WIDTH
}

fn default_ttl_ms() -> u64 {
    DEFAULT_TTL_MS
}

fn default_true() -> bool {
    true
}

fn default_status_mode() -> String {
    "normal".to_string()
}

fn default_bar_mode() -> String {
    "normal".to_string()
}

fn default_bar_label() -> String {
    "RideAlong".to_string()
}

fn default_bar_position() -> String {
    "top-right".to_string()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AnnotationKind {
    Circle,
    Arrow,
    Box,
    Label,
    Highlight,
    Steps,
}

impl AnnotationKind {
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "circle" => Some(Self::Circle),
            "arrow" => Some(Self::Arrow),
            "box" => Some(Self::Box),
            "label" => Some(Self::Label),
            "highlight" => Some(Self::Highlight),
            "steps" => Some(Self::Steps),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Circle => "circle",
            Self::Arrow => "arrow",
            Self::Box => "box",
            Self::Label => "label",
            Self::Highlight => "highlight",
            Self::Steps => "steps",
        }
    }

    pub fn all_names() -> &'static [&'static str] {
        &["circle", "arrow", "box", "label", "highlight", "steps"]
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Annotation {
    pub id: String,
    pub kind: AnnotationKind,
    #[serde(default = "default_color")]
    pub color: String,
    #[serde(default = "default_stroke_width")]
    pub stroke_width: i32,
    #[serde(default = "default_ttl_ms")]
    pub ttl_ms: u64,
    #[serde(rename = "ref", default, skip_serializing_if = "Option::is_none")]
    pub ref_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steps: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub x: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub y: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub radius: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_x: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_y: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_x: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_y: Option<i32>,
    #[serde(skip)]
    pub expires_at: Option<Instant>,
}

impl Default for Annotation {
    fn default() -> Self {
        Self {
            id: String::new(),
            kind: AnnotationKind::Box,
            color: default_color(),
            stroke_width: DEFAULT_STROKE_WIDTH,
            ttl_ms: DEFAULT_TTL_MS,
            ref_id: None,
            label: None,
            text: None,
            steps: None,
            x: None,
            y: None,
            width: None,
            height: None,
            radius: None,
            from_x: None,
            from_y: None,
            to_x: None,
            to_y: None,
            expires_at: None,
        }
    }
}

impl Annotation {
    pub fn normalize(&mut self) {
        self.color = normalize_color(&self.color);
        self.stroke_width = self.stroke_width.clamp(1, 20);
        self.ttl_ms = self.ttl_ms.clamp(MIN_TTL_MS, MAX_TTL_MS);
        if self.stroke_width == 0 {
            self.stroke_width = DEFAULT_STROKE_WIDTH;
        }
    }

    pub fn is_expired(&self, now: Instant) -> bool {
        self.expires_at.map(|expires| expires <= now).unwrap_or(false)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayCursor {
    pub x: i32,
    pub y: i32,
    #[serde(default = "default_true")]
    pub visible: bool,
    #[serde(default = "default_color")]
    pub color: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

impl Default for OverlayCursor {
    fn default() -> Self {
        Self {
            x: 0,
            y: 0,
            visible: true,
            color: default_color(),
            label: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayStatus {
    #[serde(default)]
    pub visible: bool,
    #[serde(default)]
    pub text: String,
    #[serde(default = "default_status_mode")]
    pub mode: String,
}

impl Default for OverlayStatus {
    fn default() -> Self {
        Self {
            visible: false,
            text: String::new(),
            mode: default_status_mode(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlBarState {
    #[serde(default)]
    pub visible: bool,
    #[serde(default = "default_bar_mode")]
    pub mode: String,
    #[serde(default = "default_bar_label")]
    pub label: String,
    #[serde(default = "default_bar_position")]
    pub position: String,
}

impl Default for ControlBarState {
    fn default() -> Self {
        Self {
            visible: false,
            mode: default_bar_mode(),
            label: default_bar_label(),
            position: default_bar_position(),
        }
    }
}

// ---------------------------------------------------------------------------
// Presence (minimal host / full container agent presence)
// ---------------------------------------------------------------------------

/// `RIDEALONG_PRESENCE` mode. Host takeover defaults to `minimal`; container
/// mode defaults to `full`. `off` disables action-driven presence entirely.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum PresenceMode {
    Minimal,
    #[default]
    Full,
    Off,
}

impl PresenceMode {
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "minimal" => Some(Self::Minimal),
            "full" => Some(Self::Full),
            "off" => Some(Self::Off),
            _ => None,
        }
    }

    pub fn from_value(value: Option<&str>, host_mode: bool) -> Self {
        value
            .and_then(Self::parse)
            .unwrap_or_else(|| Self::default_for(host_mode))
    }

    pub fn default_for(host_mode: bool) -> Self {
        if host_mode {
            Self::Minimal
        } else {
            Self::Full
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Minimal => "minimal",
            Self::Full => "full",
            Self::Off => "off",
        }
    }
}

pub const PRESENCE_STATUS_MS: u64 = 1_500;
pub const PRESENCE_IDLE_MS: u64 = 2_000;
pub const PRESENCE_FADE_MS: u64 = 300;
pub const PRESENCE_RIPPLE_MS: u64 = 250;
pub const PRESENCE_GLOW_PX: u32 = 3;
pub const PRESENCE_PILL_HEIGHT: u32 = 28;
pub const PRESENCE_PILL_TOP: i32 = 12;
pub const PRESENCE_PILL_MARGIN: i32 = 12;
pub const PRESENCE_HINT: &str = "Esc Esc stops";
pub const PRESENCE_ACCENT: Rgba = Rgba::new(0x0a, 0x84, 0xff, 255);
pub const MAX_PRESENCE_LABEL_CHARS: usize = 64;
pub const MAX_PRESENCE_AGENT_CHARS: usize = 32;
const PRESENCE_TEXT_PX: f32 = 13.0;
const PRESENCE_HINT_PX: f32 = 12.0;

pub fn truncate_chars(text: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    if max_chars == 1 {
        return "…".to_string();
    }
    let mut out: String = text.chars().take(max_chars - 1).collect();
    out.push('…');
    out
}

/// Collapse whitespace/control characters and truncate a human label. Labels
/// are action descriptions only: callers must never pass typed text.
pub fn sanitize_presence_text(raw: &str, max_chars: usize) -> String {
    let collapsed: String = raw
        .chars()
        .map(|character| {
            if character.is_control() {
                ' '
            } else {
                character
            }
        })
        .collect();
    let normalized = collapsed.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_chars(&normalized, max_chars)
}

#[derive(Debug, Clone, PartialEq)]
pub struct PresenceAction {
    pub agent: String,
    pub label: String,
    pub point: Option<(i32, i32)>,
    pub ripple: bool,
}

impl PresenceAction {
    pub fn new(
        agent: &str,
        label: &str,
        point: Option<(i32, i32)>,
        ripple: bool,
    ) -> Self {
        let agent = sanitize_presence_text(agent, MAX_PRESENCE_AGENT_CHARS);
        let agent = if agent.is_empty() {
            "Agent".to_string()
        } else {
            agent
        };
        let label = sanitize_presence_text(label, MAX_PRESENCE_LABEL_CHARS);
        let label = if label.is_empty() {
            "Working".to_string()
        } else {
            label
        };
        Self {
            agent,
            label,
            point,
            ripple: ripple && point.is_some(),
        }
    }
}

#[derive(Debug, Clone)]
struct ActivePresence {
    agent: String,
    label: String,
    last_action: Instant,
}

#[derive(Debug, Clone)]
struct PresenceRippleState {
    x: i32,
    y: i32,
    started: Instant,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PresenceRippleFrame {
    pub x: i32,
    pub y: i32,
    pub progress: f32,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PresenceScene {
    pub visible: bool,
    pub agent: String,
    pub label: String,
    pub opacity: f32,
    pub ripple: Option<PresenceRippleFrame>,
}

impl Default for PresenceScene {
    fn default() -> Self {
        Self::empty()
    }
}

impl PresenceScene {
    pub fn empty() -> Self {
        Self {
            visible: false,
            agent: String::new(),
            label: String::new(),
            opacity: 0.0,
            ripple: None,
        }
    }

    pub fn is_empty(&self) -> bool {
        !self.visible && self.ripple.is_none()
    }
}

#[derive(Debug, Clone, Default)]
pub struct PresenceState {
    active: Option<ActivePresence>,
    ripple: Option<PresenceRippleState>,
}

impl PresenceState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn trigger(&mut self, action: PresenceAction, now: Instant) {
        self.active = Some(ActivePresence {
            agent: action.agent,
            label: action.label,
            last_action: now,
        });
        if action.ripple {
            if let Some((x, y)) = action.point {
                self.ripple = Some(PresenceRippleState {
                    x,
                    y,
                    started: now,
                });
            }
        }
    }

    pub fn clear(&mut self) {
        self.active = None;
        self.ripple = None;
    }

    pub fn is_active(&self) -> bool {
        self.active.is_some()
    }

    pub fn active_label(&self) -> Option<&str> {
        self.active.as_ref().map(|active| active.label.as_str())
    }

    pub fn active_agent(&self) -> Option<&str> {
        self.active.as_ref().map(|active| active.agent.as_str())
    }

    pub fn active_point(&self) -> Option<(i32, i32)> {
        self.ripple.as_ref().map(|ripple| (ripple.x, ripple.y))
    }

    /// Drop expired ripple and idle state. Expiry timing is checked against
    /// the caller-supplied clock so tests are deterministic.
    pub fn tick(&mut self, now: Instant) {
        if let Some(active) = &self.active {
            let elapsed = now
                .checked_duration_since(active.last_action)
                .unwrap_or(Duration::ZERO);
            if elapsed >= Duration::from_millis(PRESENCE_IDLE_MS) {
                self.active = None;
                self.ripple = None;
                return;
            }
        } else {
            self.ripple = None;
        }
        if let Some(ripple) = &self.ripple {
            let elapsed = now
                .checked_duration_since(ripple.started)
                .unwrap_or(Duration::ZERO);
            if elapsed >= Duration::from_millis(PRESENCE_RIPPLE_MS) {
                self.ripple = None;
            }
        }
    }

    pub fn scene(&self, now: Instant) -> PresenceScene {
        let Some(active) = &self.active else {
            return PresenceScene::empty();
        };
        let age_ms = now
            .checked_duration_since(active.last_action)
            .unwrap_or(Duration::ZERO)
            .as_millis() as u64;
        if age_ms >= PRESENCE_STATUS_MS {
            return PresenceScene::empty();
        }
        let opacity = if age_ms >= PRESENCE_STATUS_MS - PRESENCE_FADE_MS {
            let fade_elapsed = age_ms - (PRESENCE_STATUS_MS - PRESENCE_FADE_MS);
            ((PRESENCE_FADE_MS - fade_elapsed) as f32 / PRESENCE_FADE_MS as f32)
                .clamp(0.0, 1.0)
        } else {
            1.0
        };
        let ripple = self.ripple.as_ref().and_then(|ripple| {
            let ripple_age = now
                .checked_duration_since(ripple.started)
                .unwrap_or(Duration::ZERO)
                .as_millis() as u64;
            if ripple_age < PRESENCE_RIPPLE_MS {
                Some(PresenceRippleFrame {
                    x: ripple.x,
                    y: ripple.y,
                    progress: (ripple_age as f32 / PRESENCE_RIPPLE_MS as f32).clamp(0.0, 1.0),
                })
            } else {
                None
            }
        });
        PresenceScene {
            visible: true,
            agent: active.agent.clone(),
            label: active.label.clone(),
            opacity,
            ripple,
        }
    }

    /// Next instant at which `scene(now)` (or `tick(now)`) can change.
    pub fn next_deadline(&self, now: Instant) -> Option<Instant> {
        let active = self.active.as_ref()?;
        let last = active.last_action;
        let visible_end = last + Duration::from_millis(PRESENCE_STATUS_MS);
        if now >= visible_end {
            let idle_end = last + Duration::from_millis(PRESENCE_IDLE_MS);
            return if now < idle_end { Some(idle_end) } else { None };
        }
        let mut next = visible_end;
        let fade_start = last + Duration::from_millis(PRESENCE_STATUS_MS - PRESENCE_FADE_MS);
        if now < fade_start {
            next = next.min(fade_start);
        } else {
            next = next.min(now + Duration::from_millis(60));
        }
        if let Some(ripple) = &self.ripple {
            let ripple_end = ripple.started + Duration::from_millis(PRESENCE_RIPPLE_MS);
            if now < ripple_end {
                let frame = (now + Duration::from_millis(33)).min(ripple_end);
                next = next.min(frame);
            }
        }
        if next <= now {
            next = now + Duration::from_millis(1);
        }
        Some(next)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RectBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl RectBounds {
    pub fn center(&self) -> (i32, i32) {
        (
            self.x + (self.width as i32) / 2,
            self.y + (self.height as i32) / 2,
        )
    }
}

pub type DirtyRegion = RectBounds;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rgba {
    pub r: u8,
    pub g: u8,
    pub b: u8,
    pub a: u8,
}

impl Rgba {
    pub const WHITE: Self = Self {
        r: 245,
        g: 247,
        b: 250,
        a: 255,
    };
    pub const INK: Self = Self {
        r: 15,
        g: 23,
        b: 42,
        a: 232,
    };
    pub const OUTLINE: Self = Self {
        r: 8,
        g: 12,
        b: 22,
        a: 255,
    };

    pub const fn new(r: u8, g: u8, b: u8, a: u8) -> Self {
        Self { r, g, b, a }
    }

    pub fn with_alpha(self, alpha: u8) -> Self {
        Self { a: alpha, ..self }
    }
}

pub fn normalize_color(color: &str) -> String {
    let trimmed = color.trim();
    if is_valid_hex_color(trimmed) {
        trimmed.to_string()
    } else {
        DEFAULT_COLOR.to_string()
    }
}

pub fn is_valid_hex_color(color: &str) -> bool {
    let bytes = color.as_bytes();
    if bytes.first() != Some(&b'#') {
        return false;
    }
    let digits = &bytes[1..];
    (digits.len() == 3 || digits.len() == 6 || digits.len() == 8)
        && digits.iter().all(|digit| digit.is_ascii_hexdigit())
}

pub fn parse_color(color: &str) -> Rgba {
    let normalized = normalize_color(color);
    let digits = &normalized[1..];
    let byte = |hex: &str| u8::from_str_radix(hex, 16).unwrap_or(0);
    match digits.len() {
        3 => {
            let nibble = |index: usize| {
                let value = u8::from_str_radix(&digits[index..index + 1], 16).unwrap_or(0);
                value * 17
            };
            Rgba::new(nibble(0), nibble(1), nibble(2), 255)
        }
        6 => Rgba::new(
            byte(&digits[0..2]),
            byte(&digits[2..4]),
            byte(&digits[4..6]),
            255,
        ),
        8 => Rgba::new(
            byte(&digits[0..2]),
            byte(&digits[2..4]),
            byte(&digits[4..6]),
            byte(&digits[6..8]),
        ),
        _ => parse_color(DEFAULT_COLOR),
    }
}

// ---------------------------------------------------------------------------
// Pure state
// ---------------------------------------------------------------------------

#[derive(Debug, Default, Clone)]
struct SessionOverlayState {
    annotations: Vec<Annotation>,
    cursor: Option<OverlayCursor>,
}

#[derive(Debug, Clone)]
pub struct OverlayState {
    generation: u64,
    visible: bool,
    capture_hidden: u32,
    sessions: BTreeMap<String, SessionOverlayState>,
    cursor_last_session: Option<String>,
    status: OverlayStatus,
    status_session: Option<String>,
    bar: ControlBarState,
}

impl Default for OverlayState {
    fn default() -> Self {
        Self::new()
    }
}

impl OverlayState {
    pub fn new() -> Self {
        Self {
            generation: 0,
            visible: false,
            capture_hidden: 0,
            sessions: BTreeMap::new(),
            cursor_last_session: None,
            status: OverlayStatus::default(),
            status_session: None,
            bar: ControlBarState::default(),
        }
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn active(&self) -> bool {
        self.sessions
            .values()
            .any(|session| !session.annotations.is_empty())
            || self
                .sessions
                .values()
                .any(|session| session.cursor.as_ref().map(|c| c.visible).unwrap_or(false))
            || self.status.visible
            || self.bar.visible
    }

    pub fn visible(&self) -> bool {
        self.visible
    }

    pub fn capture_hidden_count(&self) -> u32 {
        self.capture_hidden
    }

    pub fn is_capture_hidden(&self) -> bool {
        self.capture_hidden > 0
    }

    pub fn total_annotation_count(&self) -> usize {
        self.sessions
            .values()
            .map(|session| session.annotations.len())
            .sum()
    }

    pub fn session_annotation_count(&self, session_id: &str) -> usize {
        self.sessions
            .get(session_id)
            .map(|session| session.annotations.len())
            .unwrap_or(0)
    }

    fn refresh_visibility(&mut self) {
        self.visible = self.active() && self.capture_hidden == 0;
    }

    fn bump_generation(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        if self.generation == 0 {
            self.generation = 1;
        }
    }

    pub fn annotate(
        &mut self,
        session_id: &str,
        annotations: Vec<Annotation>,
        replace: bool,
        now: Instant,
    ) -> u64 {
        let session = self
            .sessions
            .entry(session_id.to_string())
            .or_default();
        if replace {
            session.annotations.clear();
        }
        for mut annotation in annotations {
            annotation.normalize();
            if annotation.id.trim().is_empty() {
                annotation.id = format!("ann-{}", session.annotations.len() + 1);
            }
            annotation.expires_at = Some(now + Duration::from_millis(annotation.ttl_ms));
            if let Some(existing) = session
                .annotations
                .iter_mut()
                .find(|existing| existing.id == annotation.id)
            {
                *existing = annotation;
            } else {
                session.annotations.push(annotation);
            }
        }
        if session.annotations.len() > MAX_ANNOTATIONS_PER_SESSION {
            let excess = session.annotations.len() - MAX_ANNOTATIONS_PER_SESSION;
            session.annotations.drain(0..excess);
        }
        self.bump_generation();
        self.refresh_visibility();
        self.generation
    }

    pub fn prune_expired(&mut self, now: Instant) -> usize {
        let mut removed = 0usize;
        let mut empty_sessions = Vec::new();
        for (session_id, session) in self.sessions.iter_mut() {
            let before = session.annotations.len();
            session.annotations.retain(|annotation| !annotation.is_expired(now));
            removed += before - session.annotations.len();
            if session.annotations.is_empty() && session.cursor.is_none() {
                empty_sessions.push(session_id.clone());
            }
        }
        for session_id in empty_sessions {
            self.sessions.remove(&session_id);
        }
        if removed > 0 {
            self.bump_generation();
            self.refresh_visibility();
        }
        removed
    }

    pub fn clear_session(&mut self, session_id: &str) -> bool {
        let mut changed = self.sessions.remove(session_id).is_some();
        if self.cursor_last_session.as_deref() == Some(session_id) {
            self.cursor_last_session = None;
            changed = true;
        }
        if self.status_session.as_deref() == Some(session_id) {
            self.status = OverlayStatus::default();
            self.status_session = None;
            changed = true;
        }
        self.bump_generation();
        self.refresh_visibility();
        changed
    }

    /// Clear global caption/control-bar chrome when no annotations or cursor
    /// remain for any session. Used on session cleanup/stop so no overlay
    /// surface can outlive its session.
    pub fn clear_chrome_if_empty(&mut self) -> bool {
        if self.total_annotation_count() > 0 || self.cursor_for_render().is_some() {
            return false;
        }
        let had_chrome = self.status.visible
            || !self.status.text.is_empty()
            || self.bar.visible
            || self.bar != ControlBarState::default();
        if had_chrome {
            self.status = OverlayStatus::default();
            self.status_session = None;
            self.bar = ControlBarState::default();
            self.bump_generation();
            self.refresh_visibility();
        }
        had_chrome
    }

    pub fn destroy_all(&mut self) {
        self.sessions.clear();
        self.cursor_last_session = None;
        self.status = OverlayStatus::default();
        self.status_session = None;
        self.bar = ControlBarState::default();
        self.capture_hidden = 0;
        self.bump_generation();
        self.refresh_visibility();
    }

    pub fn set_cursor(&mut self, session_id: &str, mut cursor: OverlayCursor) -> u64 {
        cursor.color = normalize_color(&cursor.color);
        let session = self
            .sessions
            .entry(session_id.to_string())
            .or_default();
        session.cursor = Some(cursor);
        self.cursor_last_session = Some(session_id.to_string());
        self.bump_generation();
        self.refresh_visibility();
        self.generation
    }

    pub fn update_status(
        &mut self,
        session_id: Option<&str>,
        text: Option<String>,
        mode: Option<String>,
        visible: Option<bool>,
    ) -> u64 {
        if let Some(text) = text {
            self.status.text = text.chars().take(400).collect();
        }
        if let Some(mode) = mode {
            self.status.mode = mode.trim().to_ascii_lowercase();
            if self.status.mode.is_empty() {
                self.status.mode = default_status_mode();
            }
        }
        self.status.visible =
            visible.unwrap_or_else(|| !self.status.text.trim().is_empty());
        self.status_session = session_id.map(ToString::to_string);
        self.bump_generation();
        self.refresh_visibility();
        self.generation
    }

    pub fn update_bar(
        &mut self,
        visible: Option<bool>,
        mode: Option<String>,
        label: Option<String>,
        position: Option<String>,
    ) -> u64 {
        let any_payload = mode.is_some() || label.is_some() || position.is_some();
        if let Some(mode) = mode {
            let normalized = mode.trim().to_ascii_lowercase();
            if !normalized.is_empty() {
                self.bar.mode = normalized;
            }
        }
        if let Some(label) = label {
            let trimmed: String = label.trim().chars().take(80).collect();
            if !trimmed.is_empty() {
                self.bar.label = trimmed;
            }
        }
        if let Some(position) = position {
            let normalized = position.trim().to_ascii_lowercase();
            if ["top-left", "top-center", "top-right", "bottom-left", "bottom-center", "bottom-right"]
                .contains(&normalized.as_str())
            {
                self.bar.position = normalized;
            }
        }
        if let Some(visible) = visible {
            self.bar.visible = visible;
        } else if any_payload {
            self.bar.visible = true;
        }
        self.bump_generation();
        self.refresh_visibility();
        self.generation
    }

    pub fn begin_capture(&mut self) {
        self.capture_hidden = self.capture_hidden.saturating_add(1);
        self.bump_generation();
        self.refresh_visibility();
    }

    pub fn end_capture(&mut self) {
        if self.capture_hidden > 0 {
            self.capture_hidden -= 1;
        }
        self.bump_generation();
        self.refresh_visibility();
    }

    pub fn annotations_for_render(&self) -> Vec<Annotation> {
        let mut result = Vec::with_capacity(self.total_annotation_count());
        for session in self.sessions.values() {
            result.extend(session.annotations.iter().cloned());
        }
        result
    }

    pub fn cursor_for_render(&self) -> Option<OverlayCursor> {
        if let Some(session_id) = self.cursor_last_session.as_deref() {
            if let Some(cursor) = self
                .sessions
                .get(session_id)
                .and_then(|session| session.cursor.as_ref())
            {
                if cursor.visible {
                    return Some(cursor.clone());
                }
            }
        }
        for session in self.sessions.values() {
            if let Some(cursor) = session.cursor.as_ref() {
                if cursor.visible {
                    return Some(cursor.clone());
                }
            }
        }
        None
    }

    pub fn status(&self) -> &OverlayStatus {
        &self.status
    }

    pub fn status_for_render(&self) -> Option<&OverlayStatus> {
        if self.status.visible {
            Some(&self.status)
        } else {
            None
        }
    }

    pub fn bar(&self) -> &ControlBarState {
        &self.bar
    }

    pub fn bar_for_render(&self) -> Option<&ControlBarState> {
        if self.bar.visible {
            Some(&self.bar)
        } else {
            None
        }
    }

    pub fn status_json(&self) -> Value {
        let counts: BTreeMap<String, usize> = self
            .sessions
            .iter()
            .map(|(session_id, session)| (session_id.clone(), session.annotations.len()))
            .collect();
        json!({
            "generation": self.generation,
            "visible": self.visible(),
            "active": self.active(),
            "captureHidden": self.is_capture_hidden(),
            "captureHiddenCount": self.capture_hidden,
            "annotationCount": self.total_annotation_count(),
            "annotationsBySession": counts,
            "cursor": self.cursor_for_render(),
            "status": self.status,
            "bar": self.bar,
        })
    }
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

fn annotation_line_list(annotation: &Annotation) -> Vec<String> {
    if let Some(steps) = annotation.steps.as_ref() {
        let lines: Vec<String> = steps
            .iter()
            .filter(|step| !step.trim().is_empty())
            .take(12)
            .enumerate()
            .map(|(index, step)| format!("{}. {}", index + 1, step.trim()))
            .collect();
        if !lines.is_empty() {
            return lines;
        }
    }
    if let Some(text) = annotation.text.as_ref().or(annotation.label.as_ref()) {
        let lines: Vec<String> = text
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .take(12)
            .map(ToString::to_string)
            .collect();
        if !lines.is_empty() {
            return lines;
        }
    }
    match annotation.kind {
        AnnotationKind::Label => vec!["Label".to_string()],
        AnnotationKind::Steps => vec!["1. Step".to_string()],
        _ => vec![String::new()],
    }
}

fn arrow_points(annotation: &Annotation) -> ((i32, i32), (i32, i32)) {
    let from_x = annotation
        .from_x
        .or(annotation.x)
        .unwrap_or(0);
    let from_y = annotation
        .from_y
        .or(annotation.y)
        .unwrap_or(0);
    let to_x = annotation.to_x.unwrap_or_else(|| {
        if let Some(width) = annotation.width {
            from_x + width
        } else {
            from_x + 100
        }
    });
    let to_y = annotation.to_y.unwrap_or_else(|| {
        if let Some(height) = annotation.height {
            from_y + height
        } else {
            from_y + 60
        }
    });
    ((from_x, from_y), (to_x, to_y))
}

fn box_rect(annotation: &Annotation) -> RectBounds {
    let x = annotation.x.unwrap_or_else(|| {
        annotation
            .from_x
            .unwrap_or(0)
            .min(annotation.to_x.unwrap_or(i32::MAX))
    });
    let y = annotation.y.unwrap_or_else(|| {
        annotation
            .from_y
            .unwrap_or(0)
            .min(annotation.to_y.unwrap_or(i32::MAX))
    });
    let width = annotation
        .width
        .map(|width| width.unsigned_abs())
        .unwrap_or_else(|| {
            match (annotation.from_x, annotation.to_x) {
                (Some(from), Some(to)) => (to - from).unsigned_abs(),
                _ => 80,
            }
        })
        .max(1);
    let height = annotation
        .height
        .map(|height| height.unsigned_abs())
        .unwrap_or_else(|| {
            match (annotation.from_y, annotation.to_y) {
                (Some(from), Some(to)) => (to - from).unsigned_abs(),
                _ => 60,
            }
        })
        .max(1);
    RectBounds {
        x,
        y,
        width,
        height,
    }
}

fn circle_geometry(annotation: &Annotation) -> (i32, i32, i32) {
    let cx = annotation.x.unwrap_or_else(|| {
        match (annotation.from_x, annotation.to_x) {
            (Some(from), Some(to)) => (from + to) / 2,
            _ => 0,
        }
    });
    let cy = annotation.y.unwrap_or_else(|| {
        match (annotation.from_y, annotation.to_y) {
            (Some(from), Some(to)) => (from + to) / 2,
            _ => 0,
        }
    });
    let radius = annotation
        .radius
        .or_else(|| {
            annotation.width.map(|width| width.unsigned_abs() as i32 / 2)
        })
        .or_else(|| {
            annotation.height.map(|height| height.unsigned_abs() as i32 / 2)
        })
        .unwrap_or(40)
        .unsigned_abs()
        .max(4) as i32;
    (cx, cy, radius)
}

fn text_width(text: &str, scale: i32) -> u32 {
    let chars = text.chars().count() as u32;
    if chars == 0 {
        0
    } else {
        chars * 6 * scale as u32 - scale as u32
    }
}

const TEXT_SCALE: i32 = 2;
const TEXT_LINE_HEIGHT: u32 = 20;
const PILL_PAD_X: u32 = 10;
const PILL_PAD_Y: u32 = 8;

fn card_layout(x: i32, y: i32, lines: &[String], pad_x: u32) -> (RectBounds, Vec<String>) {
    let max_chars = lines
        .iter()
        .map(|line| line.chars().count())
        .max()
        .unwrap_or(1);
    let text_w = text_width(&"M".repeat(max_chars), TEXT_SCALE);
    let width = (text_w + pad_x * 2).max(28);
    let line_count = lines.len().max(1) as u32;
    let height = line_count * TEXT_LINE_HEIGHT + PILL_PAD_Y * 2;
    (
        RectBounds {
            x,
            y,
            width,
            height,
        },
        lines.to_vec(),
    )
}

fn label_layout(annotation: &Annotation) -> (RectBounds, Vec<String>) {
    let text = annotation
        .label
        .clone()
        .or_else(|| annotation.text.clone())
        .unwrap_or_else(|| "Label".to_string());
    let lines: Vec<String> = text
        .lines()
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty())
        .take(12)
        .collect();
    let lines = if lines.is_empty() {
        vec!["Label".to_string()]
    } else {
        lines
    };
    let x = annotation.x.unwrap_or(0);
    let y = annotation.y.unwrap_or(0);
    card_layout(x, y, &lines, PILL_PAD_X)
}

fn steps_layout(annotation: &Annotation) -> (RectBounds, Vec<String>) {
    let lines = annotation_line_list(annotation);
    let x = annotation.x.unwrap_or(0);
    let y = annotation.y.unwrap_or(0);
    card_layout(x, y, &lines, PILL_PAD_X + 2)
}

fn status_layout(width: u32, height: u32, status: &OverlayStatus) -> Option<(RectBounds, String)> {
    if !status.visible {
        return None;
    }
    let text = status.text.trim();
    let mode = status.mode.trim();
    let caption = if !mode.is_empty() && mode != "normal" {
        if text.is_empty() {
            mode.to_uppercase()
        } else {
            format!("{} - {}", mode.to_uppercase(), text)
        }
    } else {
        text.to_string()
    };
    if caption.trim().is_empty() {
        return None;
    }
    let text_w = text_width(&caption, TEXT_SCALE);
    let pill_w = (text_w + PILL_PAD_X * 2).min(width.saturating_sub(32)).max(24);
    let pill_h = 7 * TEXT_SCALE as u32 + PILL_PAD_Y * 2;
    let x = ((width.saturating_sub(pill_w)) / 2) as i32;
    let y = (height.saturating_sub(pill_h + 24)) as i32;
    Some((
        RectBounds {
            x,
            y,
            width: pill_w,
            height: pill_h,
        },
        caption,
    ))
}

fn bar_layout(width: u32, height: u32, bar: &ControlBarState) -> Option<(RectBounds, String)> {
    if !bar.visible {
        return None;
    }
    let label = if bar.label.trim().is_empty() {
        "RideAlong".to_string()
    } else {
        bar.label.trim().to_string()
    };
    let mode_suffix = if bar.mode == "tutoring" {
        "  TUTORING"
    } else if bar.mode == "paused" {
        "  PAUSED"
    } else {
        ""
    };
    let caption = format!("{}  TAKE OVER  HAND BACK  STOP{}", label, mode_suffix);
    let text_w = text_width(&caption, TEXT_SCALE);
    let pill_w = (text_w + PILL_PAD_X * 2).min(width.saturating_sub(16)).max(24);
    let pill_h = 7 * TEXT_SCALE as u32 + PILL_PAD_Y * 2;
    let margin = 16i32;
    let (x, y) = match bar.position.as_str() {
        "top-left" => (margin, margin),
        "top-center" => (((width.saturating_sub(pill_w)) / 2) as i32, margin),
        "bottom-left" => (margin, height as i32 - pill_h as i32 - margin),
        "bottom-center" => (
            ((width.saturating_sub(pill_w)) / 2) as i32,
            height as i32 - pill_h as i32 - margin,
        ),
        "bottom-right" => (
            width as i32 - pill_w as i32 - margin,
            height as i32 - pill_h as i32 - margin,
        ),
        _ => (
            width as i32 - pill_w as i32 - margin,
            margin,
        ),
    };
    Some((
        RectBounds {
            x,
            y,
            width: pill_w,
            height: pill_h,
        },
        caption,
    ))
}

fn cursor_layout(cursor: &OverlayCursor) -> RectBounds {
    let mut width = 30u32;
    let mut height = 34u32;
    if let Some(label) = cursor.label.as_ref() {
        let line = label.trim();
        if !line.is_empty() {
            width += text_width(&line.to_uppercase(), TEXT_SCALE) + PILL_PAD_X * 2 + 8;
            height = height.max(7 * TEXT_SCALE as u32 + PILL_PAD_Y * 2);
        }
    }
    RectBounds {
        x: cursor.x - 4,
        y: cursor.y - 4,
        width,
        height,
    }
}

pub fn annotation_bounds(annotation: &Annotation) -> Option<RectBounds> {
    let stroke = annotation.stroke_width.clamp(1, 20);
    let margin = stroke + 2;
    let bounds = match annotation.kind {
        AnnotationKind::Circle => {
            let (cx, cy, radius) = circle_geometry(annotation);
            RectBounds {
                x: cx - radius - margin,
                y: cy - radius - margin,
                width: (radius * 2 + margin * 2) as u32,
                height: (radius * 2 + margin * 2) as u32,
            }
        }
        AnnotationKind::Box => {
            let rect = box_rect(annotation);
            RectBounds {
                x: rect.x - margin,
                y: rect.y - margin,
                width: rect.width + margin as u32 * 2,
                height: rect.height + margin as u32 * 2,
            }
        }
        AnnotationKind::Highlight => {
            let rect = box_rect(annotation);
            RectBounds {
                x: rect.x - 1,
                y: rect.y - 1,
                width: rect.width + 2,
                height: rect.height + 2,
            }
        }
        AnnotationKind::Arrow => {
            let ((from_x, from_y), (to_x, to_y)) = arrow_points(annotation);
            let left = from_x.min(to_x) - margin;
            let top = from_y.min(to_y) - margin;
            let right = from_x.max(to_x) + margin;
            let bottom = from_y.max(to_y) + margin;
            RectBounds {
                x: left,
                y: top,
                width: (right - left).max(1) as u32,
                height: (bottom - top).max(1) as u32,
            }
        }
        AnnotationKind::Label => label_layout(annotation).0,
        AnnotationKind::Steps => steps_layout(annotation).0,
    };
    Some(bounds)
}

fn clip_bounds(bounds: RectBounds, width: u32, height: u32) -> Option<RectBounds> {
    let left = bounds.x.max(0);
    let top = bounds.y.max(0);
    let right = (bounds.x as i64 + bounds.width as i64).clamp(0, width as i64) as i32;
    let bottom = (bounds.y as i64 + bounds.height as i64).clamp(0, height as i64) as i32;
    if right <= left || bottom <= top {
        return None;
    }
    Some(RectBounds {
        x: left,
        y: top,
        width: (right - left) as u32,
        height: (bottom - top) as u32,
    })
}

pub fn dirty_regions(
    width: u32,
    height: u32,
    annotations: &[Annotation],
    cursor: Option<&OverlayCursor>,
    status: Option<&OverlayStatus>,
    bar: Option<&ControlBarState>,
) -> Vec<DirtyRegion> {
    let mut regions = Vec::new();
    if width == 0 || height == 0 {
        return regions;
    }
    for annotation in annotations {
        if let Some(bounds) = annotation_bounds(annotation) {
            if let Some(clipped) = clip_bounds(bounds, width, height) {
                regions.push(clipped);
            }
        }
    }
    if let Some(cursor) = cursor.filter(|cursor| cursor.visible) {
        if let Some(clipped) = clip_bounds(cursor_layout(cursor), width, height) {
            regions.push(clipped);
        }
    }
    if let Some(status) = status {
        if let Some((bounds, _)) = status_layout(width, height, status) {
            if let Some(clipped) = clip_bounds(bounds, width, height) {
                regions.push(clipped);
            }
        }
    }
    if let Some(bar) = bar {
        if let Some((bounds, _)) = bar_layout(width, height, bar) {
            if let Some(clipped) = clip_bounds(bounds, width, height) {
                regions.push(clipped);
            }
        }
    }
    regions
}

// ---------------------------------------------------------------------------
// Software renderer
// ---------------------------------------------------------------------------

struct Canvas {
    width: usize,
    height: usize,
    pixels: Vec<u8>,
}

impl Canvas {
    fn new(width: usize, height: usize) -> Self {
        Self {
            width,
            height,
            pixels: vec![0u8; width.saturating_mul(height).saturating_mul(4)],
        }
    }

    #[inline]
    fn blend(&mut self, x: i32, y: i32, color: Rgba, coverage: f32) {
        if x < 0 || y < 0 || x >= self.width as i32 || y >= self.height as i32 {
            return;
        }
        let coverage = coverage.clamp(0.0, 1.0);
        let src_a = (color.a as f32 / 255.0) * coverage;
        if src_a <= 0.0 {
            return;
        }
        let index = (y as usize * self.width + x as usize) * 4;
        let dst_a = self.pixels[index + 3] as f32 / 255.0;
        let out_a = src_a + dst_a * (1.0 - src_a);
        if out_a <= 0.0 {
            return;
        }
        let blend_channel = |src: u8, dst: u8| -> u8 {
            let src = src as f32 / 255.0;
            let dst = dst as f32 / 255.0;
            let value = (src * src_a + dst * dst_a * (1.0 - src_a)) / out_a;
            (value.clamp(0.0, 1.0) * 255.0).round() as u8
        };
        let dst_r = self.pixels[index];
        let dst_g = self.pixels[index + 1];
        let dst_b = self.pixels[index + 2];
        self.pixels[index] = blend_channel(color.r, dst_r);
        self.pixels[index + 1] = blend_channel(color.g, dst_g);
        self.pixels[index + 2] = blend_channel(color.b, dst_b);
        self.pixels[index + 3] = (out_a.clamp(0.0, 1.0) * 255.0).round() as u8;
    }

    fn fill_rect(&mut self, x: i32, y: i32, width: u32, height: u32, color: Rgba) {
        if width == 0 || height == 0 {
            return;
        }
        let start_x = x.max(0);
        let start_y = y.max(0);
        let end_x = (x as i64 + width as i64).min(self.width as i64) as i32;
        let end_y = (y as i64 + height as i64).min(self.height as i64) as i32;
        for py in start_y..end_y {
            for px in start_x..end_x {
                self.blend(px, py, color, 1.0);
            }
        }
    }

    fn stroke_rect(
        &mut self,
        x: i32,
        y: i32,
        width: u32,
        height: u32,
        stroke: u32,
        color: Rgba,
    ) {
        if width == 0 || height == 0 {
            return;
        }
        let stroke = stroke.max(1).min(width.max(height));
        self.fill_rect(x, y, width, stroke, color);
        self.fill_rect(x, y + height as i32 - stroke as i32, width, stroke, color);
        self.fill_rect(x, y, stroke, height, color);
        self.fill_rect(x + width as i32 - stroke as i32, y, stroke, height, color);
    }

    fn fill_rounded_rect(
        &mut self,
        x: i32,
        y: i32,
        width: u32,
        height: u32,
        radius: f32,
        color: Rgba,
    ) {
        if width == 0 || height == 0 {
            return;
        }
        let left = x as f32;
        let top = y as f32;
        let right = left + width as f32;
        let bottom = top + height as f32;
        let radius = radius.max(0.0).min(width as f32 / 2.0).min(height as f32 / 2.0);
        let start_x = x.max(0);
        let start_y = y.max(0);
        let end_x = (x as i64 + width as i64).min(self.width as i64) as i32;
        let end_y = (y as i64 + height as i64).min(self.height as i64) as i32;
        for py in start_y..end_y {
            let fy = py as f32 + 0.5;
            let dy = if fy < top + radius {
                top + radius - fy
            } else if fy > bottom - radius {
                fy - (bottom - radius)
            } else {
                0.0
            };
            for px in start_x..end_x {
                let fx = px as f32 + 0.5;
                let dx = if fx < left + radius {
                    left + radius - fx
                } else if fx > right - radius {
                    fx - (right - radius)
                } else {
                    0.0
                };
                if dx == 0.0 || dy == 0.0 || dx * dx + dy * dy <= radius * radius {
                    self.blend(px, py, color, 1.0);
                }
            }
        }
    }

    fn draw_circle(
        &mut self,
        cx: i32,
        cy: i32,
        radius: i32,
        stroke: i32,
        color: Rgba,
    ) {
        let radius = radius.max(1) as f32;
        let stroke = stroke.max(1) as f32;
        let outer = radius + stroke / 2.0 + 0.5;
        let inner = (radius - stroke / 2.0 - 0.5).max(0.0);
        let min_x = (cx as f32 - outer).floor() as i32;
        let max_x = (cx as f32 + outer).ceil() as i32;
        let min_y = (cy as f32 - outer).floor() as i32;
        let max_y = (cy as f32 + outer).ceil() as i32;
        let max_x = max_x.min(self.width as i32 - 1);
        let max_y = max_y.min(self.height as i32 - 1);
        for py in min_y.max(0)..=max_y {
            for px in min_x.max(0)..=max_x {
                let dx = px as f32 + 0.5 - cx as f32;
                let dy = py as f32 + 0.5 - cy as f32;
                let distance = (dx * dx + dy * dy).sqrt();
                if distance >= inner && distance <= outer {
                    let coverage = ((distance - inner).min(outer - distance) + 0.5).clamp(0.0, 1.0);
                    self.blend(px, py, color, coverage);
                }
            }
        }
    }

    fn draw_line(
        &mut self,
        from_x: f32,
        from_y: f32,
        to_x: f32,
        to_y: f32,
        thickness: f32,
        color: Rgba,
    ) {
        let half = thickness.max(1.0) / 2.0;
        let min_x = from_x.min(to_x).floor() as i32 - half.ceil() as i32 - 1;
        let max_x = from_x.max(to_x).ceil() as i32 + half.ceil() as i32 + 1;
        let min_y = from_y.min(to_y).floor() as i32 - half.ceil() as i32 - 1;
        let max_y = from_y.max(to_y).ceil() as i32 + half.ceil() as i32 + 1;
        let vx = to_x - from_x;
        let vy = to_y - from_y;
        let length_sq = vx * vx + vy * vy;
        for py in min_y.max(0)..=max_y.min(self.height as i32 - 1) {
            for px in min_x.max(0)..=max_x.min(self.width as i32 - 1) {
                let x = px as f32 + 0.5;
                let y = py as f32 + 0.5;
                let t = if length_sq > 0.0 {
                    (((x - from_x) * vx + (y - from_y) * vy) / length_sq).clamp(0.0, 1.0)
                } else {
                    0.0
                };
                let proj_x = from_x + t * vx;
                let proj_y = from_y + t * vy;
                let distance = ((x - proj_x).powi(2) + (y - proj_y).powi(2)).sqrt();
                if distance <= half + 0.5 {
                    let coverage = (half + 0.5 - distance).clamp(0.0, 1.0);
                    self.blend(px, py, color, coverage);
                }
            }
        }
    }

    fn fill_triangle(
        &mut self,
        a: (f32, f32),
        b: (f32, f32),
        c: (f32, f32),
        color: Rgba,
    ) {
        let min_x = a.0.min(b.0).min(c.0).floor() as i32;
        let max_x = a.0.max(b.0).max(c.0).ceil() as i32;
        let min_y = a.1.min(b.1).min(c.1).floor() as i32;
        let max_y = a.1.max(b.1).max(c.1).ceil() as i32;
        let edge = |p: (f32, f32), q: (f32, f32), x: f32, y: f32| -> f32 {
            (q.0 - p.0) * (y - p.1) - (q.1 - p.1) * (x - p.0)
        };
        for py in min_y.max(0)..=max_y.min(self.height as i32 - 1) {
            for px in min_x.max(0)..=max_x.min(self.width as i32 - 1) {
                let x = px as f32 + 0.5;
                let y = py as f32 + 0.5;
                let e0 = edge(a, b, x, y);
                let e1 = edge(b, c, x, y);
                let e2 = edge(c, a, x, y);
                let has_neg = e0 < -0.01 || e1 < -0.01 || e2 < -0.01;
                let has_pos = e0 > 0.01 || e1 > 0.01 || e2 > 0.01;
                if !(has_neg && has_pos) {
                    self.blend(px, py, color, 1.0);
                }
            }
        }
    }

    fn draw_text(&mut self, x: i32, y: i32, text: &str, scale: i32, color: Rgba) {
        let scale = scale.max(1);
        let mut cursor_x = x;
        for character in text.chars() {
            let glyph = bitmap_glyph(character);
            for (row, bits) in glyph.iter().enumerate() {
                for column in 0..5 {
                    if bits & (1 << (4 - column)) != 0 {
                        self.fill_rect(
                            cursor_x + column * scale,
                            y + row as i32 * scale,
                            scale as u32,
                            scale as u32,
                            color,
                        );
                    }
                }
            }
            cursor_x += 6 * scale;
        }
    }

    fn draw_pill_card(&mut self, bounds: RectBounds, lines: &[String], border: Rgba) {
        let radius = (bounds.height as f32 / 2.0).min(14.0);
        self.fill_rounded_rect(
            bounds.x,
            bounds.y,
            bounds.width,
            bounds.height,
            radius,
            border,
        );
        let inset = 2;
        let inner_width = bounds.width.saturating_sub(inset * 2);
        let inner_height = bounds.height.saturating_sub(inset * 2);
        self.fill_rounded_rect(
            bounds.x + inset as i32,
            bounds.y + inset as i32,
            inner_width,
            inner_height,
            (radius - inset as f32).max(0.0),
            Rgba::INK,
        );
        let text_color = border;
        let mut line_y = bounds.y + PILL_PAD_Y as i32 - 1;
        for line in lines {
            self.draw_text(
                bounds.x + PILL_PAD_X as i32,
                line_y,
                &line.to_uppercase(),
                TEXT_SCALE,
                text_color,
            );
            line_y += TEXT_LINE_HEIGHT as i32;
        }
    }

    fn draw_annotation(&mut self, annotation: &Annotation) {
        let color = parse_color(&annotation.color);
        let stroke = annotation.stroke_width.clamp(1, 20);
        match annotation.kind {
            AnnotationKind::Circle => {
                let (cx, cy, radius) = circle_geometry(annotation);
                self.draw_circle(cx, cy, radius, stroke, color);
            }
            AnnotationKind::Box => {
                let rect = box_rect(annotation);
                self.stroke_rect(
                    rect.x,
                    rect.y,
                    rect.width,
                    rect.height,
                    stroke as u32,
                    color,
                );
            }
            AnnotationKind::Highlight => {
                let rect = box_rect(annotation);
                let fill = color.with_alpha((color.a as f32 * 0.28).round() as u8);
                self.fill_rect(rect.x, rect.y, rect.width, rect.height, fill);
                self.stroke_rect(
                    rect.x,
                    rect.y,
                    rect.width,
                    rect.height,
                    1.max((stroke / 2).min(3)) as u32,
                    color.with_alpha((color.a as f32 * 0.8) as u8),
                );
            }
            AnnotationKind::Arrow => {
                let ((from_x, from_y), (to_x, to_y)) = arrow_points(annotation);
                let dx = to_x as f32 - from_x as f32;
                let dy = to_y as f32 - from_y as f32;
                let length = (dx * dx + dy * dy).sqrt();
                let (unit_x, unit_y) = if length > 0.001 {
                    (dx / length, dy / length)
                } else {
                    (1.0, 0.0)
                };
                let head_len = (12.0 + stroke as f32 * 2.0).min(length.max(12.0));
                let head_half = 7.0 + stroke as f32;
                let base_x = to_x as f32 - unit_x * head_len;
                let base_y = to_y as f32 - unit_y * head_len;
                let perp_x = -unit_y;
                let perp_y = unit_x;
                self.draw_line(
                    from_x as f32,
                    from_y as f32,
                    base_x,
                    base_y,
                    stroke as f32,
                    color,
                );
                self.fill_triangle(
                    (to_x as f32, to_y as f32),
                    (base_x + perp_x * head_half, base_y + perp_y * head_half),
                    (base_x - perp_x * head_half, base_y - perp_y * head_half),
                    color,
                );
            }
            AnnotationKind::Label => {
                let (bounds, lines) = label_layout(annotation);
                self.draw_pill_card(bounds, &lines, color);
            }
            AnnotationKind::Steps => {
                let (bounds, lines) = steps_layout(annotation);
                self.draw_pill_card(bounds, &lines, color);
            }
        }
    }

    fn draw_cursor(&mut self, cursor: &OverlayCursor) {
        if !cursor.visible {
            return;
        }
        let color = parse_color(&cursor.color);
        let x = cursor.x as f32;
        let y = cursor.y as f32;
        // Distinct agent pointer: dark outline triangle plus colored core.
        self.fill_triangle(
            (x, y),
            (x, y + 27.0),
            (x + 19.0, y + 14.0),
            Rgba::OUTLINE,
        );
        self.fill_triangle(
            (x + 3.0, y + 6.0),
            (x + 3.0, y + 21.0),
            (x + 13.0, y + 14.0),
            color,
        );
        self.draw_circle(cursor.x, cursor.y, 5, 2, color);
        if let Some(label) = cursor.label.as_ref() {
            let trimmed = label.trim();
            if !trimmed.is_empty() {
                let pill_w = text_width(&trimmed.to_uppercase(), TEXT_SCALE) + PILL_PAD_X * 2;
                let pill_h = 7 * TEXT_SCALE as u32 + PILL_PAD_Y * 2;
                let bounds = RectBounds {
                    x: cursor.x + 24,
                    y: cursor.y - 4,
                    width: pill_w,
                    height: pill_h,
                };
                let lines = vec![trimmed.to_string()];
                self.draw_pill_card(bounds, &lines, color);
            }
        }
    }

    fn draw_status(&mut self, width: u32, height: u32, status: &OverlayStatus) {
        let Some((bounds, caption)) = status_layout(width, height, status) else {
            return;
        };
        let mode = status.mode.trim().to_ascii_lowercase();
        let border = match mode.as_str() {
            "tutoring" => Rgba::new(196, 181, 253, 255),
            "paused" => Rgba::new(251, 191, 36, 255),
            "error" => Rgba::new(248, 113, 113, 255),
            _ => parse_color(DEFAULT_COLOR),
        };
        let lines = vec![caption];
        self.draw_pill_card(bounds, &lines, border);
    }

    fn draw_bar(&mut self, width: u32, height: u32, bar: &ControlBarState) {
        let Some((bounds, caption)) = bar_layout(width, height, bar) else {
            return;
        };
        let border = if bar.mode == "tutoring" {
            Rgba::new(196, 181, 253, 255)
        } else {
            parse_color(DEFAULT_COLOR)
        };
        let lines = vec![caption];
        self.draw_pill_card(bounds, &lines, border);
    }

    fn fill_circle(&mut self, cx: f32, cy: f32, radius: f32, color: Rgba) {
        if radius <= 0.0 {
            return;
        }
        let min_x = (cx - radius - 1.0).floor() as i32;
        let max_x = (cx + radius + 1.0).ceil() as i32;
        let min_y = (cy - radius - 1.0).floor() as i32;
        let max_y = (cy + radius + 1.0).ceil() as i32;
        for py in min_y.max(0)..=max_y.min(self.height as i32 - 1) {
            for px in min_x.max(0)..=max_x.min(self.width as i32 - 1) {
                let dx = px as f32 + 0.5 - cx;
                let dy = py as f32 + 0.5 - cy;
                let distance = (dx * dx + dy * dy).sqrt();
                let coverage = (radius + 0.5 - distance).clamp(0.0, 1.0);
                if coverage > 0.0 {
                    self.blend(px, py, color, coverage);
                }
            }
        }
    }

    fn draw_font_text(
        &mut self,
        x: f32,
        baseline_y: f32,
        text: &str,
        px: f32,
        color: Rgba,
        opacity: f32,
    ) -> f32 {
        let font = presence_font();
        let mut pen_x = x;
        let baseline = baseline_y.round() as i32;
        for character in text.chars() {
            let (metrics, bitmap) = font.rasterize(character, px);
            if metrics.width > 0 && metrics.height > 0 {
                let glyph_x = pen_x.round() as i32 + metrics.xmin;
                let glyph_y = baseline - (metrics.ymin + metrics.height as i32);
                for row in 0..metrics.height {
                    for column in 0..metrics.width {
                        let coverage = bitmap[row * metrics.width + column];
                        if coverage == 0 {
                            continue;
                        }
                        let coverage =
                            (coverage as f32 / 255.0) * opacity.clamp(0.0, 1.0);
                        if coverage <= 0.0 {
                            continue;
                        }
                        self.blend(
                            glyph_x + column as i32,
                            glyph_y + row as i32,
                            color,
                            coverage,
                        );
                    }
                }
            }
            pen_x += metrics.advance_width;
        }
        pen_x - x
    }

    fn draw_presence_glow(
        &mut self,
        width: u32,
        height: u32,
        opacity: f32,
        composited: bool,
    ) {
        if width < 2 || height < 2 {
            return;
        }
        if composited {
            let alphas = [210u8, 120, 55];
            let glow = PRESENCE_GLOW_PX.min(width / 2).min(height / 2).max(1);
            for depth in 0..glow {
                let base = alphas.get(depth as usize).copied().unwrap_or(30);
                let alpha = (base as f32 * opacity.clamp(0.0, 1.0)).round() as u8;
                if alpha == 0 {
                    continue;
                }
                let color = PRESENCE_ACCENT.with_alpha(alpha);
                let d = depth as i32;
                let inner_w = width.saturating_sub(depth * 2);
                let inner_h = height.saturating_sub(depth * 2);
                if inner_w == 0 || inner_h == 0 {
                    break;
                }
                self.fill_rect(d, d, inner_w, 1, color);
                self.fill_rect(d, height as i32 - d - 1, inner_w, 1, color);
                if inner_h > 2 {
                    self.fill_rect(d, d + 1, 1, inner_h - 2, color);
                    self.fill_rect(width as i32 - d - 1, d + 1, 1, inner_h - 2, color);
                }
            }
        } else {
            let stroke = PRESENCE_GLOW_PX.min(width).min(height).max(1);
            self.stroke_rect(0, 0, width, height, stroke, PRESENCE_ACCENT);
        }
    }

    fn draw_presence_ripple(
        &mut self,
        ripple: &PresenceRippleFrame,
        opacity: f32,
        composited: bool,
    ) {
        let t = ripple.progress.clamp(0.0, 1.0);
        let radius = (10.0 + 22.0 * t).round() as i32;
        let stroke = 2;
        let alpha = if composited {
            (((1.0 - t).powf(1.2) * 230.0 * opacity.clamp(0.0, 1.0)).round() as u8).max(1)
        } else {
            255
        };
        let color = PRESENCE_ACCENT.with_alpha(alpha);
        self.draw_circle(ripple.x, ripple.y, radius, stroke, color);
    }

    fn draw_presence_pill(
        &mut self,
        width: u32,
        scene: &PresenceScene,
        opacity: f32,
        composited: bool,
        pill_top: i32,
    ) {
        let Some(layout) = presence_pill_layout(width, scene, pill_top) else {
            return;
        };
        let fade = if composited { opacity.clamp(0.0, 1.0) } else { 1.0 };
        let scale = |alpha: u8| -> u8 { (alpha as f32 * fade).round() as u8 };
        let (border, background, text_color, hint_color, accent) = if composited {
            (
                Rgba::new(255, 255, 255, scale(38)),
                Rgba::new(16, 18, 24, scale(210)),
                Rgba::new(245, 247, 250, scale(240)),
                Rgba::new(245, 247, 250, scale(150)),
                PRESENCE_ACCENT.with_alpha(scale(255)),
            )
        } else {
            (
                Rgba::new(62, 66, 76, 255),
                Rgba::new(16, 18, 24, 255),
                Rgba::new(245, 247, 250, 255),
                Rgba::new(178, 183, 194, 255),
                PRESENCE_ACCENT,
            )
        };
        let radius = layout.bounds.height as f32 / 2.0;
        self.fill_rounded_rect(
            layout.bounds.x,
            layout.bounds.y,
            layout.bounds.width,
            layout.bounds.height,
            radius,
            border,
        );
        let inset_w = layout.bounds.width.saturating_sub(2);
        let inset_h = layout.bounds.height.saturating_sub(2);
        if inset_w > 0 && inset_h > 0 {
            self.fill_rounded_rect(
                layout.bounds.x + 1,
                layout.bounds.y + 1,
                inset_w,
                inset_h,
                (radius - 1.0).max(0.0),
                background,
            );
        }
        let baseline = presence_baseline(layout.bounds, PRESENCE_TEXT_PX);
        let hint_baseline = presence_baseline(layout.bounds, PRESENCE_HINT_PX);
        self.fill_circle(
            layout.bounds.x as f32 + 15.0,
            layout.bounds.y as f32 + layout.bounds.height as f32 / 2.0,
            3.0,
            accent,
        );
        self.draw_font_text(
            layout.bounds.x as f32 + 25.0,
            baseline,
            &layout.title,
            PRESENCE_TEXT_PX,
            text_color,
            1.0,
        );
        if let Some(hint) = layout.hint.as_ref() {
            let hint_w = presence_text_width(hint, PRESENCE_HINT_PX);
            let hint_x = layout.bounds.x as f32
                + layout.bounds.width as f32
                - 12.0
                - hint_w;
            self.draw_font_text(
                hint_x,
                hint_baseline,
                hint,
                PRESENCE_HINT_PX,
                hint_color,
                1.0,
            );
        }
    }
}

static PRESENCE_FONT: LazyLock<Font> = LazyLock::new(|| {
    Font::from_bytes(
        include_bytes!("fonts/Inter-Medium.ttf") as &[u8],
        FontSettings::default(),
    )
    .expect("embedded Inter presence font must be valid")
});

fn presence_font() -> &'static Font {
    &PRESENCE_FONT
}

/// Force parsing the embedded presence font ahead of the first presence show.
pub fn warm_presence_font() {
    let _ = presence_font();
}

fn presence_text_width(text: &str, px: f32) -> f32 {
    let font = presence_font();
    text.chars()
        .map(|character| font.metrics(character, px).advance_width)
        .sum()
}

fn fit_text_to_width(text: &str, px: f32, max_width: f32) -> String {
    if max_width <= 0.0 {
        return String::new();
    }
    if presence_text_width(text, px) <= max_width {
        return text.to_string();
    }
    let ellipsis = "…";
    let ellipsis_width = presence_text_width(ellipsis, px);
    let budget = (max_width - ellipsis_width).max(0.0);
    let font = presence_font();
    let mut out = String::new();
    let mut used = 0.0f32;
    for character in text.chars() {
        let advance = font.metrics(character, px).advance_width;
        if used + advance > budget {
            break;
        }
        used += advance;
        out.push(character);
    }
    out.push('…');
    out
}

fn presence_baseline(bounds: RectBounds, px: f32) -> f32 {
    let font = presence_font();
    let (ascent, descent) = font
        .horizontal_line_metrics(px)
        .map(|metrics| (metrics.ascent, metrics.descent))
        .unwrap_or((px * 0.8, -px * 0.2));
    bounds.y as f32 + bounds.height as f32 / 2.0 + (ascent + descent) / 2.0
}

struct PresencePillLayout {
    bounds: RectBounds,
    title: String,
    hint: Option<String>,
}

fn presence_pill_layout(width: u32, scene: &PresenceScene, pill_top: i32) -> Option<PresencePillLayout> {
    if width < 32 {
        return None;
    }
    let margin = PRESENCE_PILL_MARGIN.max(0) as u32;
    let max_width = width.saturating_sub(margin * 2).max(48);
    let hint = PRESENCE_HINT;
    let hint_width = presence_text_width(hint, PRESENCE_HINT_PX);
    let dot_area = 25.0f32;
    let right_pad = 12.0f32;
    let gap = 12.0f32;
    let keep_hint = max_width as f32 >= dot_area + right_pad + gap + hint_width + 48.0;
    let title_budget = if keep_hint {
        max_width as f32 - dot_area - right_pad - gap - hint_width
    } else {
        max_width as f32 - dot_area - right_pad
    };
    let raw_title = format!("{} · {}", scene.agent, scene.label);
    let title = fit_text_to_width(&raw_title, PRESENCE_TEXT_PX, title_budget.max(8.0));
    let title_width = presence_text_width(&title, PRESENCE_TEXT_PX);
    let content_width = dot_area
        + title_width
        + right_pad
        + if keep_hint { gap + hint_width } else { 0.0 };
    let pill_width = (content_width.ceil() as u32)
        .clamp(48, max_width)
        .min(width);
    let x = ((width.saturating_sub(pill_width)) / 2) as i32;
    let top = pill_top.max(0);
    Some(PresencePillLayout {
        bounds: RectBounds {
            x,
            y: top,
            width: pill_width,
            height: PRESENCE_PILL_HEIGHT,
        },
        title,
        hint: keep_hint.then(|| hint.to_string()),
    })
}

#[derive(Debug, Clone, Copy)]
pub struct SceneRenderOptions<'a> {
    pub presence: Option<&'a PresenceScene>,
    pub composited: bool,
    pub pill_top: i32,
}

impl Default for SceneRenderOptions<'_> {
    fn default() -> Self {
        Self {
            presence: None,
            composited: true,
            pill_top: PRESENCE_PILL_TOP,
        }
    }
}

pub fn render_scene_rgba_with_options(
    width: u32,
    height: u32,
    annotations: &[Annotation],
    cursor: Option<&OverlayCursor>,
    status: Option<&OverlayStatus>,
    bar: Option<&ControlBarState>,
    options: &SceneRenderOptions<'_>,
) -> Vec<u8> {
    let mut canvas = Canvas::new(width as usize, height as usize);
    if let Some(presence) = options.presence.filter(|presence| presence.visible) {
        canvas.draw_presence_glow(width, height, presence.opacity, options.composited);
    }
    for annotation in annotations {
        canvas.draw_annotation(annotation);
    }
    if let Some(cursor) = cursor {
        canvas.draw_cursor(cursor);
    }
    if let Some(status) = status {
        canvas.draw_status(width, height, status);
    }
    if let Some(bar) = bar {
        canvas.draw_bar(width, height, bar);
    }
    if let Some(presence) = options.presence.filter(|presence| presence.visible) {
        if let Some(ripple) = presence.ripple.as_ref() {
            canvas.draw_presence_ripple(ripple, presence.opacity, options.composited);
        }
        canvas.draw_presence_pill(
            width,
            presence,
            presence.opacity,
            options.composited,
            options.pill_top,
        );
    }
    canvas.pixels
}

pub fn render_scene_rgba(
    width: u32,
    height: u32,
    annotations: &[Annotation],
    cursor: Option<&OverlayCursor>,
    status: Option<&OverlayStatus>,
    bar: Option<&ControlBarState>,
) -> Vec<u8> {
    render_scene_rgba_with_options(
        width,
        height,
        annotations,
        cursor,
        status,
        bar,
        &SceneRenderOptions::default(),
    )
}

/// Render only the minimal/full presence layer (glow, ripple and status pill).
pub fn render_presence_rgba(
    width: u32,
    height: u32,
    presence: &PresenceScene,
    composited: bool,
    pill_top: i32,
) -> Vec<u8> {
    render_scene_rgba_with_options(
        width,
        height,
        &[],
        None,
        None,
        None,
        &SceneRenderOptions {
            presence: Some(presence),
            composited,
            pill_top,
        },
    )
}

/// Render annotations, agent cursor and status caption into a straight RGBA
/// pixel buffer of `width * height * 4` bytes.
pub fn render_overlay_rgba(
    width: u32,
    height: u32,
    annotations: &[Annotation],
    cursor: Option<&OverlayCursor>,
    status: Option<&OverlayStatus>,
) -> Vec<u8> {
    render_scene_rgba(width, height, annotations, cursor, status, None)
}

/// Exact rectangles covering the pixels whose alpha is non-zero. Adjacent
/// identical horizontal runs on consecutive rows are merged vertically, so a
/// hollow ring yields a thin ring of rectangles with an empty interior.
pub fn opaque_bounding_rects(width: u32, height: u32, rgba: &[u8]) -> Vec<RectBounds> {
    if width == 0 || height == 0 {
        return Vec::new();
    }
    let width_usize = width as usize;
    let height_usize = height as usize;
    if rgba.len() < width_usize * height_usize * 4 {
        return Vec::new();
    }
    let mut rects: Vec<RectBounds> = Vec::new();
    let mut active: Vec<(u16, u16, usize)> = Vec::new();
    let mut runs: Vec<(u16, u16)> = Vec::new();
    let mut next_active: Vec<(u16, u16, usize)> = Vec::new();
    for y in 0..height_usize {
        let row_start = y * width_usize * 4;
        runs.clear();
        let mut x = 0usize;
        while x < width_usize {
            if rgba[row_start + x * 4 + 3] == 0 {
                x += 1;
                continue;
            }
            let start = x;
            while x < width_usize && rgba[row_start + x * 4 + 3] != 0 {
                x += 1;
            }
            let run_width = (x - start).min(u16::MAX as usize) as u16;
            runs.push((start.min(u16::MAX as usize) as u16, run_width));
        }
        next_active.clear();
        for &(run_x, run_width) in &runs {
            let mut merged = None;
            for &(active_x, active_width, index) in &active {
                if active_x == run_x && active_width == run_width {
                    let rect = &mut rects[index];
                    if rect.y as i64 + rect.height as i64 == y as i64 {
                        rect.height = rect.height.saturating_add(1);
                        next_active.push((run_x, run_width, index));
                        merged = Some(());
                    }
                    break;
                }
            }
            if merged.is_some() {
                continue;
            }
            let index = rects.len();
            rects.push(RectBounds {
                x: run_x as i32,
                y: y.min(i32::MAX as usize) as i32,
                width: run_width as u32,
                height: 1,
            });
            next_active.push((run_x, run_width, index));
        }
        std::mem::swap(&mut active, &mut next_active);
    }
    rects
}

// Compact 5x7 bitmap font (A-Z, 0-9 and common punctuation).
fn bitmap_glyph(character: char) -> [u8; 7] {
    let upper = character.to_ascii_uppercase();
    match upper {
        'A' => [0b01110, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
        'B' => [0b11110, 0b10001, 0b10001, 0b11110, 0b10001, 0b10001, 0b11110],
        'C' => [0b01110, 0b10001, 0b10000, 0b10000, 0b10000, 0b10001, 0b01110],
        'D' => [0b11110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b11110],
        'E' => [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b11111],
        'F' => [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b10000],
        'G' => [0b01110, 0b10001, 0b10000, 0b10111, 0b10001, 0b10001, 0b01111],
        'H' => [0b10001, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
        'I' => [0b11111, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b11111],
        'J' => [0b00111, 0b00010, 0b00010, 0b00010, 0b00010, 0b10010, 0b01100],
        'K' => [0b10001, 0b10010, 0b10100, 0b11000, 0b10100, 0b10010, 0b10001],
        'L' => [0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b11111],
        'M' => [0b10001, 0b11011, 0b10101, 0b10101, 0b10001, 0b10001, 0b10001],
        'N' => [0b10001, 0b11001, 0b10101, 0b10011, 0b10001, 0b10001, 0b10001],
        'O' => [0b01110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
        'P' => [0b11110, 0b10001, 0b10001, 0b11110, 0b10000, 0b10000, 0b10000],
        'Q' => [0b01110, 0b10001, 0b10001, 0b10001, 0b10101, 0b10010, 0b01101],
        'R' => [0b11110, 0b10001, 0b10001, 0b11110, 0b10100, 0b10010, 0b10001],
        'S' => [0b01111, 0b10000, 0b10000, 0b01110, 0b00001, 0b00001, 0b11110],
        'T' => [0b11111, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100],
        'U' => [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
        'V' => [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01010, 0b00100],
        'W' => [0b10001, 0b10001, 0b10001, 0b10101, 0b10101, 0b10101, 0b01010],
        'X' => [0b10001, 0b10001, 0b01010, 0b00100, 0b01010, 0b10001, 0b10001],
        'Y' => [0b10001, 0b10001, 0b01010, 0b00100, 0b00100, 0b00100, 0b00100],
        'Z' => [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b10000, 0b11111],
        '0' => [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
        '1' => [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
        '2' => [0b01110, 0b10001, 0b00001, 0b00010, 0b00100, 0b01000, 0b11111],
        '3' => [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110],
        '4' => [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
        '5' => [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
        '6' => [0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
        '7' => [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
        '8' => [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
        '9' => [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100],
        ' ' => [0, 0, 0, 0, 0, 0, 0],
        '.' => [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b01100, 0b01100],
        ',' => [0b00000, 0b00000, 0b00000, 0b00000, 0b01100, 0b01100, 0b11000],
        ':' => [0b00000, 0b01100, 0b01100, 0b00000, 0b01100, 0b01100, 0b00000],
        ';' => [0b00000, 0b01100, 0b01100, 0b00000, 0b01100, 0b01100, 0b11000],
        '!' => [0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00000, 0b00100],
        '?' => [0b01110, 0b10001, 0b00001, 0b00010, 0b00100, 0b00000, 0b00100],
        '-' => [0b00000, 0b00000, 0b00000, 0b11111, 0b00000, 0b00000, 0b00000],
        '_' => [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b11111],
        '/' => [0b00001, 0b00010, 0b00010, 0b00100, 0b01000, 0b01000, 0b10000],
        '\\' => [0b10000, 0b01000, 0b01000, 0b00100, 0b00010, 0b00010, 0b00001],
        '+' => [0b00000, 0b00100, 0b00100, 0b11111, 0b00100, 0b00100, 0b00000],
        '=' => [0b00000, 0b00000, 0b11111, 0b00000, 0b11111, 0b00000, 0b00000],
        '(' => [0b00010, 0b00100, 0b01000, 0b01000, 0b01000, 0b00100, 0b00010],
        ')' => [0b01000, 0b00100, 0b00010, 0b00010, 0b00010, 0b00100, 0b01000],
        '\'' => [0b00100, 0b00100, 0b01000, 0b00000, 0b00000, 0b00000, 0b00000],
        '"' => [0b01010, 0b01010, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000],
        '<' => [0b00010, 0b00100, 0b01000, 0b10000, 0b01000, 0b00100, 0b00010],
        '>' => [0b01000, 0b00100, 0b00010, 0b00001, 0b00010, 0b00100, 0b01000],
        '*' => [0b00000, 0b10101, 0b01110, 0b11111, 0b01110, 0b10101, 0b00000],
        _ => [0b01110, 0b10001, 0b00001, 0b00010, 0b00100, 0b00000, 0b00100],
    }
}
