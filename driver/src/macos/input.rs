#![allow(dead_code)]

//! macOS CoreGraphics input modelling.
//!
//! RideAlong tags every synthetic `CGEvent` with `EVENT_SOURCE_USER_DATA_MAGIC`
//! in `kCGEventSourceUserData`. The event tap treats only untagged events as
//! physical hardware input, so synthetic events can never pause the agent or
//! complete the global double-Escape panic gesture.

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::panic::{DoubleEscDetector, DEFAULT_DOUBLE_ESC_WINDOW_MS};

/// `"RIDEALON"` stored in `kCGEventSourceUserData` on every injected event.
pub const EVENT_SOURCE_USER_DATA_MAGIC: i64 = 0x5249_4445_414C_4F4E;
/// macOS virtual keycode for Escape (`kVK_Escape`).
pub const CG_KEYCODE_ESCAPE: u16 = 53;

/// CoreGraphics event field number for `kCGEventSourceUserData`
/// (`CGEventSetIntegerValueField`).
pub const K_CG_EVENT_SOURCE_USER_DATA_FIELD: u32 = 42;

/// True when a CoreGraphics event carries the RideAlong synthetic tag.
///
/// Physical hardware events have source user data `0` (or another untagged
/// value) and are therefore never treated as synthetic.
pub fn is_synthetic_cg_event(event_source_user_data: i64) -> bool {
    event_source_user_data == EVENT_SOURCE_USER_DATA_MAGIC
}

pub fn is_physical_cg_event(event_source_user_data: i64) -> bool {
    !is_synthetic_cg_event(event_source_user_data)
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct MacHeldInput {
    pub keys: Vec<(u16, String)>,
    pub buttons: Vec<(u32, String)>,
}

impl MacHeldInput {
    pub fn is_empty(&self) -> bool {
        self.keys.is_empty() && self.buttons.is_empty()
    }

    pub fn len(&self) -> usize {
        self.keys.len() + self.buttons.len()
    }
}

/// Tracks synthetic keys/buttons currently held down so panic, lease revoke,
/// human activity and session cleanup always generate matching key/button-up
/// events via `release_all()`.
#[derive(Debug, Clone, Default)]
pub struct MacInputState {
    held_keys: BTreeMap<u16, String>,
    held_buttons: BTreeMap<u32, String>,
}

pub type HeldInputState = MacInputState;

impl MacInputState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn key_down(&mut self, code: u16, name: impl Into<String>) {
        self.held_keys.insert(code, name.into());
    }

    pub fn key_up(&mut self, code: u16) -> Option<String> {
        self.held_keys.remove(&code)
    }

    pub fn button_down(&mut self, button: u32, name: impl Into<String>) {
        self.held_buttons.insert(button, name.into());
    }

    pub fn button_up(&mut self, button: u32) -> Option<String> {
        self.held_buttons.remove(&button)
    }

    pub fn is_key_held(&self, code: u16) -> bool {
        self.held_keys.contains_key(&code)
    }

    pub fn is_button_held(&self, button: u32) -> bool {
        self.held_buttons.contains_key(&button)
    }

    pub fn held_key_names(&self) -> Vec<String> {
        self.held_keys.values().cloned().collect()
    }

    pub fn held_button_names(&self) -> Vec<String> {
        self.held_buttons.values().cloned().collect()
    }

    pub fn held_count(&self) -> usize {
        self.held_keys.len() + self.held_buttons.len()
    }

    pub fn is_empty(&self) -> bool {
        self.held_keys.is_empty() && self.held_buttons.is_empty()
    }

    /// Drain all held keys/buttons. The caller posts the matching release
    /// events and tags them with `EVENT_SOURCE_USER_DATA_MAGIC`.
    pub fn release_all(&mut self) -> MacHeldInput {
        let keys = std::mem::take(&mut self.held_keys)
            .into_iter()
            .collect::<Vec<_>>();
        let buttons = std::mem::take(&mut self.held_buttons)
            .into_iter()
            .collect::<Vec<_>>();
        MacHeldInput { keys, buttons }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct MacEventTapOutcome {
    pub synthetic: bool,
    pub human_activity: bool,
    pub double_esc: bool,
}

/// Pure event-tap state: filters synthetic events and feeds only physical
/// hardware key events to `DoubleEscDetector`.
#[derive(Debug, Clone)]
pub struct MacEventTapState {
    double_esc: DoubleEscDetector,
    synthetic_events: u64,
    physical_events: u64,
}

impl Default for MacEventTapState {
    fn default() -> Self {
        Self::new()
    }
}

impl MacEventTapState {
    pub fn new() -> Self {
        Self::with_window(Duration::from_millis(DEFAULT_DOUBLE_ESC_WINDOW_MS))
    }

    pub fn with_window(window: Duration) -> Self {
        Self {
            double_esc: DoubleEscDetector::new(window),
            synthetic_events: 0,
            physical_events: 0,
        }
    }

    pub fn reset(&mut self) {
        self.double_esc.reset();
    }

    pub fn double_esc(&self) -> &DoubleEscDetector {
        &self.double_esc
    }

    pub fn synthetic_events_seen(&self) -> u64 {
        self.synthetic_events
    }

    pub fn physical_events_seen(&self) -> u64 {
        self.physical_events
    }

    /// Feed a key event from the CoreGraphics event tap.
    pub fn handle_key_event(
        &mut self,
        key_code: u16,
        is_escape: bool,
        pressed: bool,
        event_source_user_data: i64,
        now: Instant,
    ) -> MacEventTapOutcome {
        if is_synthetic_cg_event(event_source_user_data) {
            self.synthetic_events += 1;
            return MacEventTapOutcome {
                synthetic: true,
                human_activity: false,
                double_esc: false,
            };
        }
        self.physical_events += 1;
        let double_esc = if is_escape {
            self.double_esc.on_key_event(true, pressed, now)
        } else {
            let _ = self.double_esc.on_key_event(false, pressed, now);
            false
        };
        let _ = key_code;
        MacEventTapOutcome {
            synthetic: false,
            human_activity: true,
            double_esc,
        }
    }

    pub fn handle_key_code(
        &mut self,
        key_code: u16,
        pressed: bool,
        event_source_user_data: i64,
        now: Instant,
    ) -> MacEventTapOutcome {
        self.handle_key_event(
            key_code,
            key_code == CG_KEYCODE_ESCAPE,
            pressed,
            event_source_user_data,
            now,
        )
    }

    /// Feed a mouse/pointer event from the CoreGraphics event tap.
    pub fn handle_mouse_event(&mut self, event_source_user_data: i64) -> MacEventTapOutcome {
        if is_synthetic_cg_event(event_source_user_data) {
            self.synthetic_events += 1;
            return MacEventTapOutcome {
                synthetic: true,
                human_activity: false,
                double_esc: false,
            };
        }
        self.physical_events += 1;
        MacEventTapOutcome {
            synthetic: false,
            human_activity: true,
            double_esc: false,
        }
    }
}

#[derive(Debug, Default)]
pub struct MacInputController {
    input: MacInputState,
    tap: MacEventTapState,
}

impl MacInputController {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn input(&self) -> &MacInputState {
        &self.input
    }

    pub fn input_mut(&mut self) -> &mut MacInputState {
        &mut self.input
    }

    pub fn tap(&self) -> &MacEventTapState {
        &self.tap
    }

    pub fn record_key_down(&mut self, code: u16, name: impl Into<String>) {
        self.input.key_down(code, name);
    }

    pub fn record_key_up(&mut self, code: u16) -> Option<String> {
        self.input.key_up(code)
    }

    pub fn record_button_down(&mut self, button: u32, name: impl Into<String>) {
        self.input.button_down(button, name);
    }

    pub fn record_button_up(&mut self, button: u32) -> Option<String> {
        self.input.button_up(button)
    }

    pub fn release_all(&mut self) -> MacHeldInput {
        self.input.release_all()
    }

    pub fn handle_event_tap_key(
        &mut self,
        key_code: u16,
        pressed: bool,
        event_source_user_data: i64,
        now: Instant,
    ) -> MacEventTapOutcome {
        self.tap
            .handle_key_code(key_code, pressed, event_source_user_data, now)
    }

    pub fn handle_event_tap_mouse(&mut self, event_source_user_data: i64) -> MacEventTapOutcome {
        self.tap.handle_mouse_event(event_source_user_data)
    }
}

/// Chromium/CoreGraphics key naming helper used by tests and the native bridge.
pub fn short_key_name(code: u16) -> &'static str {
    match code {
        53 => "Escape",
        36 => "Return",
        48 => "Tab",
        49 => "Space",
        51 => "BackSpace",
        55 | 54 => "Command",
        56 | 60 => "Shift",
        58 | 61 => "Option",
        59 | 62 => "Control",
        _ => "Key",
    }
}

#[cfg(target_os = "macos")]
pub mod native {
    use std::ffi::c_void;

    use super::{EVENT_SOURCE_USER_DATA_MAGIC, K_CG_EVENT_SOURCE_USER_DATA_FIELD};

    pub const K_CG_HID_EVENT_TAP: u32 = 0;
    pub const K_CG_SESSION_EVENT_TAP: u32 = 1;
    pub const K_CG_EVENT_KEY_DOWN: u32 = 10;
    pub const K_CG_EVENT_KEY_UP: u32 = 11;
    pub const K_CG_EVENT_FLAGS_CHANGED: u32 = 12;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventCreateKeyboardEvent(
            source: *mut c_void,
            virtual_key: u16,
            key_down: bool,
        ) -> *mut c_void;
        fn CGEventSetIntegerValueField(event: *mut c_void, field: u32, value: i64);
        fn CGEventPost(tap: u32, event: *mut c_void);
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: *mut c_void);
    }

    /// Tag a synthetic CoreGraphics event so the event tap can ignore it.
    pub unsafe fn tag_synthetic_event(event: *mut c_void) {
        CGEventSetIntegerValueField(
            event,
            K_CG_EVENT_SOURCE_USER_DATA_FIELD,
            EVENT_SOURCE_USER_DATA_MAGIC,
        );
    }

    /// Post a tagged synthetic keyboard event through the HID tap.
    pub fn post_key_event(virtual_key: u16, key_down: bool) -> bool {
        unsafe {
            let event = CGEventCreateKeyboardEvent(std::ptr::null_mut(), virtual_key, key_down);
            if event.is_null() {
                return false;
            }
            tag_synthetic_event(event);
            CGEventPost(K_CG_HID_EVENT_TAP, event);
            CFRelease(event);
            true
        }
    }
}
