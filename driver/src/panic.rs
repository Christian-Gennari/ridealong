#![allow(dead_code)]

use std::collections::VecDeque;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use std::sync::Arc;

use crate::session::{HeldRelease, SessionManager};

pub const DEFAULT_DOUBLE_ESC_WINDOW_MS: u64 = 500;
pub const EVENT_BUFFER_CAPACITY: usize = 256;

/// Callback invoked immediately by input monitors with the held keys/buttons
/// drained by a human-activity or panic transition.
pub type HumanReleaseCallback = Arc<dyn Fn(&[HeldRelease]) + Send + Sync + 'static>;

fn epoch_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

/// Pure state machine for the global double-Escape panic gesture.
///
/// A trigger requires two Escape key-down events with a key-release between
/// them, both within the configured window. Auto-repeat key-down events
/// without an intervening release are ignored, other key events reset an
/// in-progress sequence, and a slow second press starts a fresh sequence.
#[derive(Debug, Clone)]
pub struct DoubleEscDetector {
    window: Duration,
    first_down: Option<Instant>,
    esc_down: bool,
    armed: bool,
}

impl Default for DoubleEscDetector {
    fn default() -> Self {
        Self::new(Duration::from_millis(DEFAULT_DOUBLE_ESC_WINDOW_MS))
    }
}

impl DoubleEscDetector {
    pub fn new(window: Duration) -> Self {
        Self {
            window,
            first_down: None,
            esc_down: false,
            armed: false,
        }
    }

    pub fn window(&self) -> Duration {
        self.window
    }

    pub fn reset(&mut self) {
        self.first_down = None;
        self.esc_down = false;
        self.armed = false;
    }

    pub fn is_esc_down(&self) -> bool {
        self.esc_down
    }

    /// Feed any key event. `is_escape` is true when the key is Escape,
    /// `pressed` is true for key-down (including auto-repeat) and false for
    /// key-up. Returns true exactly when the double-Escape gesture completes.
    pub fn on_key_event(&mut self, is_escape: bool, pressed: bool, now: Instant) -> bool {
        if !is_escape {
            // Any other key resets an in-progress sequence. Keep tracking the
            // physical Escape hold state so a held key cannot be reused.
            self.first_down = None;
            self.armed = false;
            return false;
        }

        if pressed {
            if self.esc_down {
                // Auto-repeat without a key-release: ignore completely.
                return false;
            }
            self.esc_down = true;
            if self.armed {
                if let Some(first) = self.first_down {
                    let elapsed = now.saturating_duration_since(first);
                    if elapsed <= self.window {
                        self.first_down = None;
                        self.armed = false;
                        // Keep esc_down set until the physical release so a
                        // repeat cannot immediately begin a new sequence.
                        return true;
                    }
                }
                // Too slow: this press becomes the first press of a new pair.
                self.first_down = Some(now);
                self.armed = false;
                return false;
            }
            self.first_down = Some(now);
            self.armed = false;
            false
        } else {
            if !self.esc_down {
                return false;
            }
            self.esc_down = false;
            match self.first_down {
                Some(first) if now.saturating_duration_since(first) <= self.window => {
                    self.armed = true;
                }
                _ => {
                    self.first_down = None;
                    self.armed = false;
                }
            }
            false
        }
    }

    /// Convenience wrapper for key-code based sources (evdev or X11 keycodes).
    pub fn handle_key_code(
        &mut self,
        code: u16,
        escape_code: u16,
        pressed: bool,
        now: Instant,
    ) -> bool {
        self.on_key_event(code == escape_code, pressed, now)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HumanActivityKind {
    KeyPress,
    KeyRelease,
    PointerMotion,
    ButtonPress,
    ButtonRelease,
    DoubleEsc,
    ManualPanic,
}

impl HumanActivityKind {
    pub fn as_str(self) -> &'static str {
        match self {
            HumanActivityKind::KeyPress => "key_press",
            HumanActivityKind::KeyRelease => "key_release",
            HumanActivityKind::PointerMotion => "pointer_motion",
            HumanActivityKind::ButtonPress => "button_press",
            HumanActivityKind::ButtonRelease => "button_release",
            HumanActivityKind::DoubleEsc => "double_esc",
            HumanActivityKind::ManualPanic => "manual_panic",
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HumanPriorityEvent {
    pub seq: u64,
    pub kind: HumanActivityKind,
    pub reason: String,
    pub timestamp_ms: u64,
}

impl HumanPriorityEvent {
    fn to_json(&self) -> Value {
        json!({
            "seq": self.seq,
            "kind": self.kind.as_str(),
            "reason": self.reason,
            "timestampMs": self.timestamp_ms,
        })
    }
}

#[derive(Debug)]
struct PanicInner {
    human_active: bool,
    human_since_ms: Option<u64>,
    human_reason: Option<String>,
    panic_active: bool,
    panic_at_ms: Option<u64>,
    panic_reason: Option<String>,
    events: VecDeque<HumanPriorityEvent>,
    last_seq: u64,
}

impl PanicInner {
    fn new() -> Self {
        Self {
            human_active: false,
            human_since_ms: None,
            human_reason: None,
            panic_active: false,
            panic_at_ms: None,
            panic_reason: None,
            events: VecDeque::with_capacity(EVENT_BUFFER_CAPACITY),
            last_seq: 0,
        }
    }

    fn record(&mut self, kind: HumanActivityKind, reason: String, timestamp_ms: u64) {
        self.last_seq = self.last_seq.wrapping_add(1);
        let event = HumanPriorityEvent {
            seq: self.last_seq,
            kind,
            reason,
            timestamp_ms,
        };
        if self.events.len() >= EVENT_BUFFER_CAPACITY {
            self.events.pop_front();
        }
        self.events.push_back(event);
    }
}

/// Independent controller for human input priority and the panic switch.
///
/// It is shared (`Arc`) by the RPC server, the raw-input monitors and the
/// session manager lease logic. All transitions are explicit; human-active
/// and panic states never clear themselves silently.
pub struct PanicController {
    inner: Mutex<PanicInner>,
}

impl Default for PanicController {
    fn default() -> Self {
        Self::new()
    }
}

impl PanicController {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(PanicInner::new()),
        }
    }

    fn lock_inner(&self) -> std::sync::MutexGuard<'_, PanicInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn is_human_active(&self) -> bool {
        self.lock_inner().human_active
    }

    pub fn is_panic_active(&self) -> bool {
        self.lock_inner().panic_active
    }

    /// Mark human activity and revoke the synthetic input lease immediately.
    /// The returned held keys/buttons must be released by the caller without
    /// waiting for the Node control loop.
    pub fn trigger_human_activity(
        &self,
        kind: HumanActivityKind,
        reason: impl Into<String>,
        sessions: &mut SessionManager,
    ) -> Vec<HeldRelease> {
        let reason = reason.into();
        let now_ms = epoch_millis();
        {
            let mut inner = self.lock_inner();
            inner.human_active = true;
            if inner.human_since_ms.is_none() {
                inner.human_since_ms = Some(now_ms);
            }
            inner.human_reason = Some(reason.clone());
            inner.record(kind, reason.clone(), now_ms);
        }
        sessions.lease_revoke(Some(format!("human activity: {reason}")))
    }

    /// Trigger the manual panic switch: human-active and panic-active, lease
    /// locked, all held input drained and recorded as a panic event.
    pub fn trigger_panic(
        &self,
        reason: impl Into<String>,
        sessions: &mut SessionManager,
    ) -> Vec<HeldRelease> {
        self.trigger_panic_kind(HumanActivityKind::ManualPanic, reason, sessions)
    }

    /// Panic trigger with an explicit event kind (`DoubleEsc` for the physical
    /// double-Escape gesture, `ManualPanic` for the RPC/Stop button).
    pub fn trigger_panic_kind(
        &self,
        kind: HumanActivityKind,
        reason: impl Into<String>,
        sessions: &mut SessionManager,
    ) -> Vec<HeldRelease> {
        let reason = reason.into();
        let now_ms = epoch_millis();
        {
            let mut inner = self.lock_inner();
            let was_panic = inner.panic_active;
            inner.human_active = true;
            if inner.human_since_ms.is_none() {
                inner.human_since_ms = Some(now_ms);
            }
            inner.human_reason = Some(reason.clone());
            inner.panic_active = true;
            if !was_panic || inner.panic_at_ms.is_none() {
                inner.panic_at_ms = Some(now_ms);
            }
            inner.panic_reason = Some(reason.clone());
            inner.record(kind, reason.clone(), now_ms);
        }
        sessions.lease_revoke(Some(format!("panic: {reason}")))
    }

    /// Explicit resume from human-active. If a panic is still active the lease
    /// stays locked; use `clear_panic` (or pass clearPanic on the RPC) to also
    /// clear the panic state. Never called implicitly.
    pub fn clear_human_active(
        &self,
        sessions: &mut SessionManager,
        new_token: Option<String>,
        owner_session: Option<String>,
    ) -> Vec<HeldRelease> {
        let panic_still_active = {
            let mut inner = self.lock_inner();
            inner.human_active = false;
            inner.human_since_ms = None;
            inner.human_reason = None;
            inner.panic_active
        };
        sessions.set_lease(new_token, owner_session, panic_still_active)
    }

    /// Explicit resume from panic: clears both panic and human-active state
    /// and unlocks the lease with the provided token/owner.
    pub fn clear_panic(
        &self,
        sessions: &mut SessionManager,
        new_token: Option<String>,
        owner_session: Option<String>,
    ) -> Vec<HeldRelease> {
        {
            let mut inner = self.lock_inner();
            inner.panic_active = false;
            inner.panic_at_ms = None;
            inner.panic_reason = None;
            inner.human_active = false;
            inner.human_since_ms = None;
            inner.human_reason = None;
        }
        sessions.set_lease(new_token, owner_session, false)
    }

    /// Explicit resume that clears panic when `clear_panic` is true, otherwise
    /// clears only human-active state (leaving an active panic locked).
    pub fn clear(
        &self,
        sessions: &mut SessionManager,
        new_token: Option<String>,
        owner_session: Option<String>,
        clear_panic: bool,
    ) -> Vec<HeldRelease> {
        if clear_panic {
            self.clear_panic(sessions, new_token, owner_session)
        } else {
            self.clear_human_active(sessions, new_token, owner_session)
        }
    }

    pub fn snapshot(&self) -> Value {
        let inner = self.lock_inner();
        json!({
            "humanActive": inner.human_active,
            "humanSince": inner.human_since_ms,
            "humanReason": inner.human_reason,
            "panicActive": inner.panic_active,
            "panicAt": inner.panic_at_ms,
            "panicReason": inner.panic_reason,
            "lastSeq": inner.last_seq,
        })
    }

    /// Poll buffered events with sequence number greater than `seq`.
    pub fn events_since(&self, seq: u64) -> Vec<Value> {
        let inner = self.lock_inner();
        inner
            .events
            .iter()
            .filter(|event| event.seq > seq)
            .map(HumanPriorityEvent::to_json)
            .collect()
    }

    pub fn last_seq(&self) -> u64 {
        self.lock_inner().last_seq
    }
}
