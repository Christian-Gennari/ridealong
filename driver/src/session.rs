use std::collections::BTreeMap;
use std::fmt;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

pub const DEFAULT_HOLD_WINDOW: Duration = Duration::from_secs(10);
pub const DEFAULT_SNAPSHOT_TTL: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl Rect {
    pub fn center(&self) -> (i32, i32) {
        (
            self.x + (self.width as i32) / 2,
            self.y + (self.height as i32) / 2,
        )
    }
}

#[derive(Debug, Clone)]
pub enum DriverError {
    ControlLocked(String),
    StaleRef(String),
    UnsupportedCapability(String),
    InvalidArgs(String),
    Internal(String),
}

impl DriverError {
    pub fn machine_code(&self) -> &'static str {
        match self {
            DriverError::ControlLocked(_) => "control_locked",
            DriverError::StaleRef(_) => "stale_ref",
            DriverError::UnsupportedCapability(_) => "unsupported_capability",
            DriverError::InvalidArgs(_) => "invalid_args",
            DriverError::Internal(_) => "internal_error",
        }
    }

    pub fn rpc_code(&self) -> i32 {
        match self {
            DriverError::ControlLocked(_) => -32001,
            DriverError::StaleRef(_) => -32002,
            DriverError::UnsupportedCapability(_) => -32003,
            DriverError::InvalidArgs(_) => -32602,
            DriverError::Internal(_) => -32000,
        }
    }

    pub fn message(&self) -> &str {
        match self {
            DriverError::ControlLocked(message)
            | DriverError::StaleRef(message)
            | DriverError::UnsupportedCapability(message)
            | DriverError::InvalidArgs(message)
            | DriverError::Internal(message) => message,
        }
    }
}

impl fmt::Display for DriverError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.message())
    }
}

impl std::error::Error for DriverError {}

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct HeldRelease {
    pub session_id: String,
    pub keys: Vec<(u8, String)>,
    pub buttons: Vec<(u8, String)>,
}

impl HeldRelease {
    pub fn is_empty(&self) -> bool {
        self.keys.is_empty() && self.buttons.is_empty()
    }
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct HeldKey {
    pub code: u8,
    pub name: String,
    pub pressed_at: Instant,
    pub expires_at: Instant,
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct HeldButton {
    pub code: u8,
    pub name: String,
    pub pressed_at: Instant,
    pub expires_at: Instant,
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct SnapshotRef {
    pub role: String,
    pub name: String,
    pub bounds: Rect,
    pub window_id: u32,
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
struct SnapshotState {
    generation: u64,
    captured_at: Instant,
    expires_at: Instant,
    refs: BTreeMap<String, SnapshotRef>,
}

#[derive(Debug, Default)]
struct SessionState {
    held_keys: BTreeMap<u8, HeldKey>,
    held_buttons: BTreeMap<u8, HeldButton>,
    snapshot: Option<SnapshotState>,
    next_ref_id: u64,
}

#[derive(Debug, Clone, Default)]
struct LeaseState {
    token: Option<String>,
    owner_session: Option<String>,
    locked: bool,
    reason: Option<String>,
}

pub struct SessionManager {
    lease: LeaseState,
    sessions: BTreeMap<String, SessionState>,
    next_generation: u64,
    hold_window: Duration,
    snapshot_ttl: Duration,
}

#[allow(dead_code)]
impl SessionManager {
    pub fn new() -> Self {
        Self::with_timeouts(DEFAULT_HOLD_WINDOW, DEFAULT_SNAPSHOT_TTL)
    }

    pub fn with_timeouts(hold_window: Duration, snapshot_ttl: Duration) -> Self {
        Self {
            lease: LeaseState::default(),
            sessions: BTreeMap::new(),
            next_generation: 0,
            hold_window,
            snapshot_ttl,
        }
    }

    pub fn hold_window(&self) -> Duration {
        self.hold_window
    }

    pub fn snapshot_ttl(&self) -> Duration {
        self.snapshot_ttl
    }

    pub fn is_locked(&self) -> bool {
        self.lease.locked
    }

    pub fn lease_owner(&self) -> Option<&str> {
        self.lease.owner_session.as_deref()
    }

    pub fn lease_token(&self) -> Option<&str> {
        self.lease.token.as_deref()
    }

    pub fn lease_reason(&self) -> Option<&str> {
        self.lease.reason.as_deref()
    }

    pub fn check_lease(&self, session_id: &str, token: Option<&str>) -> Result<(), DriverError> {
        if self.lease.locked {
            let detail = self
                .lease
                .reason
                .as_deref()
                .unwrap_or("input lease is locked");
            return Err(DriverError::ControlLocked(format!(
                "synthetic input is locked: {detail}"
            )));
        }
        if let Some(owner) = self.lease.owner_session.as_deref() {
            if owner != session_id {
                return Err(DriverError::ControlLocked(format!(
                    "input lease belongs to session '{owner}', not '{session_id}'"
                )));
            }
        }
        if let Some(expected) = self.lease.token.as_deref() {
            if token != Some(expected) {
                return Err(DriverError::ControlLocked(
                    "input lease token does not match".to_string(),
                ));
            }
        }
        Ok(())
    }

    pub fn set_lease(
        &mut self,
        token: Option<String>,
        owner_session: Option<String>,
        locked: bool,
    ) -> Vec<HeldRelease> {
        let previous_owner = self.lease.owner_session.clone();
        let owner_changed = previous_owner != owner_session;
        self.lease.token = token;
        self.lease.owner_session = owner_session.clone();
        self.lease.locked = locked;
        if !locked {
            self.lease.reason = None;
        }

        if locked {
            return self.drain_all_input();
        }
        if owner_changed {
            let targets: Vec<String> = self
                .sessions
                .keys()
                .filter(|session| match owner_session.as_deref() {
                    Some(owner) => session.as_str() != owner,
                    None => true,
                })
                .cloned()
                .collect();
            let mut releases = Vec::new();
            for session in targets {
                if let Some(state) = self.sessions.get_mut(&session) {
                    let release = Self::take_session_input(&session, state);
                    if !release.is_empty() {
                        releases.push(release);
                    }
                }
            }
            return releases;
        }
        Vec::new()
    }

    pub fn lease_revoke(&mut self, reason: Option<String>) -> Vec<HeldRelease> {
        self.lease.locked = true;
        self.lease.reason = Some(reason.unwrap_or_else(|| "lease revoked".to_string()));
        self.drain_all_input()
    }

    pub fn is_key_held(&self, session_id: &str, code: u8) -> bool {
        self.sessions
            .get(session_id)
            .map(|state| state.held_keys.contains_key(&code))
            .unwrap_or(false)
    }

    pub fn is_button_held(&self, session_id: &str, code: u8) -> bool {
        self.sessions
            .get(session_id)
            .map(|state| state.held_buttons.contains_key(&code))
            .unwrap_or(false)
    }

    pub fn record_key_down(
        &mut self,
        session_id: &str,
        code: u8,
        name: String,
        now: Instant,
    ) -> bool {
        let state = self.sessions.entry(session_id.to_string()).or_default();
        let was_new = !state.held_keys.contains_key(&code);
        state.held_keys.insert(
            code,
            HeldKey {
                code,
                name,
                pressed_at: now,
                expires_at: now + self.hold_window,
            },
        );
        was_new
    }

    pub fn remove_key(&mut self, session_id: &str, code: u8) -> Option<HeldKey> {
        self.sessions
            .get_mut(session_id)
            .and_then(|state| state.held_keys.remove(&code))
    }

    pub fn record_button_down(
        &mut self,
        session_id: &str,
        code: u8,
        name: String,
        now: Instant,
    ) -> bool {
        let state = self.sessions.entry(session_id.to_string()).or_default();
        let was_new = !state.held_buttons.contains_key(&code);
        state.held_buttons.insert(
            code,
            HeldButton {
                code,
                name,
                pressed_at: now,
                expires_at: now + self.hold_window,
            },
        );
        was_new
    }

    pub fn remove_button(&mut self, session_id: &str, code: u8) -> Option<HeldButton> {
        self.sessions
            .get_mut(session_id)
            .and_then(|state| state.held_buttons.remove(&code))
    }

    fn take_session_input(session_id: &str, state: &mut SessionState) -> HeldRelease {
        let keys = std::mem::take(&mut state.held_keys)
            .into_values()
            .map(|key| (key.code, key.name))
            .collect();
        let buttons = std::mem::take(&mut state.held_buttons)
            .into_values()
            .map(|button| (button.code, button.name))
            .collect();
        HeldRelease {
            session_id: session_id.to_string(),
            keys,
            buttons,
        }
    }

    pub fn drain_session_input(&mut self, session_id: &str) -> HeldRelease {
        match self.sessions.get_mut(session_id) {
            Some(state) => Self::take_session_input(session_id, state),
            None => HeldRelease {
                session_id: session_id.to_string(),
                keys: Vec::new(),
                buttons: Vec::new(),
            },
        }
    }

    pub fn drain_all_input(&mut self) -> Vec<HeldRelease> {
        let sessions: Vec<String> = self.sessions.keys().cloned().collect();
        let mut releases = Vec::new();
        for session in sessions {
            if let Some(state) = self.sessions.get_mut(&session) {
                let release = Self::take_session_input(&session, state);
                if !release.is_empty() {
                    releases.push(release);
                }
            }
        }
        releases
    }

    pub fn cleanup_session(&mut self, session_id: &str) -> HeldRelease {
        match self.sessions.remove(session_id) {
            Some(mut state) => Self::take_session_input(session_id, &mut state),
            None => HeldRelease {
                session_id: session_id.to_string(),
                keys: Vec::new(),
                buttons: Vec::new(),
            },
        }
    }

    pub fn drain_expired(&mut self, now: Instant) -> Vec<HeldRelease> {
        let mut releases = Vec::new();
        for (session_id, state) in self.sessions.iter_mut() {
            let mut keys = Vec::new();
            let old_keys = std::mem::take(&mut state.held_keys);
            for (code, key) in old_keys {
                if key.expires_at <= now {
                    keys.push((code, key.name));
                } else {
                    state.held_keys.insert(code, key);
                }
            }
            let mut buttons = Vec::new();
            let old_buttons = std::mem::take(&mut state.held_buttons);
            for (code, button) in old_buttons {
                if button.expires_at <= now {
                    buttons.push((code, button.name));
                } else {
                    state.held_buttons.insert(code, button);
                }
            }
            if !keys.is_empty() || !buttons.is_empty() {
                releases.push(HeldRelease {
                    session_id: session_id.clone(),
                    keys,
                    buttons,
                });
            }
        }
        releases
    }

    pub fn assign_snapshot(
        &mut self,
        session_id: &str,
        now: Instant,
        refs: Vec<SnapshotRef>,
    ) -> (u64, Vec<String>, Instant) {
        self.next_generation += 1;
        let generation = self.next_generation;
        let expires_at = now + self.snapshot_ttl;
        let state = self.sessions.entry(session_id.to_string()).or_default();
        let mut map = BTreeMap::new();
        let mut names = Vec::with_capacity(refs.len());
        for entry in refs {
            state.next_ref_id += 1;
            let name = format!("e{}", state.next_ref_id);
            names.push(name.clone());
            map.insert(name, entry);
        }
        state.snapshot = Some(SnapshotState {
            generation,
            captured_at: now,
            expires_at,
            refs: map,
        });
        (generation, names, expires_at)
    }

    pub fn snapshot_generation(&self, session_id: &str) -> Option<u64> {
        self.sessions
            .get(session_id)
            .and_then(|state| state.snapshot.as_ref())
            .map(|snapshot| snapshot.generation)
    }

    pub fn snapshot_captured_at(&self, session_id: &str) -> Option<Instant> {
        self.sessions
            .get(session_id)
            .and_then(|state| state.snapshot.as_ref())
            .map(|snapshot| snapshot.captured_at)
    }

    pub fn resolve_ref_center(
        &mut self,
        session_id: &str,
        ref_id: &str,
        now: Instant,
    ) -> Result<(i32, i32), DriverError> {
        let Some(state) = self.sessions.get_mut(session_id) else {
            return Err(DriverError::StaleRef(format!(
                "ref '{ref_id}' is stale: no snapshot exists for session '{session_id}'; take a new snapshot"
            )));
        };
        let expired = match state.snapshot.as_ref() {
            None => {
                return Err(DriverError::StaleRef(format!(
                    "ref '{ref_id}' is stale: no snapshot exists for session '{session_id}'; take a new snapshot"
                )))
            }
            Some(snapshot) => now >= snapshot.expires_at,
        };
        if expired {
            state.snapshot = None;
            return Err(DriverError::StaleRef(format!(
                "ref '{ref_id}' is stale: snapshot for session '{session_id}' expired; take a new snapshot"
            )));
        }
        let snapshot = state.snapshot.as_ref().expect("snapshot checked above");
        let Some(entry) = snapshot.refs.get(ref_id) else {
            return Err(DriverError::StaleRef(format!(
                "ref '{ref_id}' is unknown or stale in generation {}; take a new snapshot",
                snapshot.generation
            )));
        };
        Ok(entry.bounds.center())
    }

    pub fn resolve_ref_entry(
        &mut self,
        session_id: &str,
        ref_id: &str,
        now: Instant,
    ) -> Result<SnapshotRef, DriverError> {
        let Some(state) = self.sessions.get_mut(session_id) else {
            return Err(DriverError::StaleRef(format!(
                "ref '{ref_id}' is stale: no snapshot exists for session '{session_id}'; take a new snapshot"
            )));
        };
        let expired = match state.snapshot.as_ref() {
            None => {
                return Err(DriverError::StaleRef(format!(
                    "ref '{ref_id}' is stale: no snapshot exists for session '{session_id}'; take a new snapshot"
                )))
            }
            Some(snapshot) => now >= snapshot.expires_at,
        };
        if expired {
            state.snapshot = None;
            return Err(DriverError::StaleRef(format!(
                "ref '{ref_id}' is stale: snapshot for session '{session_id}' expired; take a new snapshot"
            )));
        }
        let snapshot = state.snapshot.as_ref().expect("snapshot checked above");
        snapshot.refs.get(ref_id).cloned().ok_or_else(|| {
            DriverError::StaleRef(format!(
                "ref '{ref_id}' is unknown or stale in generation {}; take a new snapshot",
                snapshot.generation
            ))
        })
    }

    pub fn held_key_names(&self, session_id: &str) -> Vec<String> {
        self.sessions
            .get(session_id)
            .map(|state| state.held_keys.values().map(|key| key.name.clone()).collect())
            .unwrap_or_default()
    }

    pub fn held_button_names(&self, session_id: &str) -> Vec<String> {
        self.sessions
            .get(session_id)
            .map(|state| {
                state
                    .held_buttons
                    .values()
                    .map(|button| button.name.clone())
                    .collect()
            })
            .unwrap_or_default()
    }
}

impl Default for SessionManager {
    fn default() -> Self {
        Self::new()
    }
}
