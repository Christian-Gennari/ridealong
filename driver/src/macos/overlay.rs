#![allow(dead_code)]

//! macOS `NSWindow` overlay specifications.
//!
//! Annotation and caption windows are click-through (`ignoresMouseEvents =
//! true`) status-bar-plus-one panels that join all Spaces and appear over
//! full-screen apps. The control bar is a separate, non-activating panel that
//! receives mouse events so users can Stop or panic without stealing focus
//! from the app being controlled.

use serde::{Deserialize, Serialize};

pub const STATUS_BAR_PLUS_1: &str = "status_bar_plus_1";
pub const COLLECTION_CAN_JOIN_ALL_SPACES: &str = "canJoinAllSpaces";
pub const COLLECTION_FULL_SCREEN_AUXILIARY: &str = "fullScreenAuxiliary";
pub const PANEL_STYLE_NONACTIVATING: &str = "nonactivatingPanel";
pub const PANEL_CLASS: &str = "NSPanel";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MacOverlayWindowSpec {
    pub level: String,
    pub ignores_mouse_events: bool,
    pub collection_behavior: Vec<String>,
}

impl Default for MacOverlayWindowSpec {
    fn default() -> Self {
        Self::annotation()
    }
}

impl MacOverlayWindowSpec {
    pub fn annotation() -> Self {
        Self {
            level: STATUS_BAR_PLUS_1.to_string(),
            ignores_mouse_events: true,
            collection_behavior: vec![
                COLLECTION_CAN_JOIN_ALL_SPACES.to_string(),
                COLLECTION_FULL_SCREEN_AUXILIARY.to_string(),
            ],
        }
    }

    pub fn overlay() -> Self {
        Self::annotation()
    }

    /// Non-click-through control bar window: mouse events reach the bar while
    /// the panel style stays non-activating so it does not take key focus.
    pub fn control_bar() -> Self {
        Self {
            level: STATUS_BAR_PLUS_1.to_string(),
            ignores_mouse_events: false,
            collection_behavior: vec![
                COLLECTION_CAN_JOIN_ALL_SPACES.to_string(),
                COLLECTION_FULL_SCREEN_AUXILIARY.to_string(),
            ],
        }
    }

    pub fn is_click_through(&self) -> bool {
        self.ignores_mouse_events
    }

    pub fn joins_all_spaces(&self) -> bool {
        self.collection_behavior
            .iter()
            .any(|behavior| behavior == COLLECTION_CAN_JOIN_ALL_SPACES)
    }

    pub fn full_screen_auxiliary(&self) -> bool {
        self.collection_behavior
            .iter()
            .any(|behavior| behavior == COLLECTION_FULL_SCREEN_AUXILIARY)
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.level.trim().is_empty() {
            return Err("overlay window level must not be empty".to_string());
        }
        if self.collection_behavior.is_empty() {
            return Err("overlay bundleIdentifier collectionBehavior must not be empty".to_string());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MacControlBarSpec {
    pub level: String,
    pub ignores_mouse_events: bool,
    pub collection_behavior: Vec<String>,
    pub panel_class: String,
    pub panel_style: String,
    pub non_activating: bool,
    pub accepts_mouse_events: bool,
}

impl Default for MacControlBarSpec {
    fn default() -> Self {
        Self::new()
    }
}

impl MacControlBarSpec {
    pub fn new() -> Self {
        Self {
            level: STATUS_BAR_PLUS_1.to_string(),
            ignores_mouse_events: false,
            collection_behavior: vec![
                COLLECTION_CAN_JOIN_ALL_SPACES.to_string(),
                COLLECTION_FULL_SCREEN_AUXILIARY.to_string(),
            ],
            panel_class: PANEL_CLASS.to_string(),
            panel_style: PANEL_STYLE_NONACTIVATING.to_string(),
            non_activating: true,
            accepts_mouse_events: true,
        }
    }

    pub fn window_spec(&self) -> MacOverlayWindowSpec {
        MacOverlayWindowSpec {
            level: self.level.clone(),
            ignores_mouse_events: self.ignores_mouse_events,
            collection_behavior: self.collection_behavior.clone(),
        }
    }

    pub fn is_non_activating(&self) -> bool {
        self.non_activating && self.panel_style == PANEL_STYLE_NONACTIVATING
    }
}

pub fn macos_overlay_window_spec() -> MacOverlayWindowSpec {
    MacOverlayWindowSpec::annotation()
}

pub fn macos_control_bar_spec() -> MacControlBarSpec {
    MacControlBarSpec::new()
}

#[cfg(target_os = "macos")]
pub mod native {
    // AppKit window property constants used by the Objective-C bridge. Keeping
    // them as plain values lets the Rust model be validated on Linux.
    pub const NS_WINDOW_LEVEL_STATUS_BAR_PLUS_1: isize = 26;
    pub const NS_WINDOW_COLLECTION_BEHAVIOR_CAN_JOIN_ALL_SPACES: u64 = 1 << 0;
    pub const NS_WINDOW_COLLECTION_BEHAVIOR_FULL_SCREEN_AUXILIARY: u64 = 1 << 6;
    pub const NS_WINDOW_STYLE_MASK_NONACTIVATING_PANEL: u64 = 1 << 7;
    pub const NS_WINDOW_STYLE_MASK_BORDERLESS: u64 = 0;

    pub fn annotation_style_mask() -> u64 {
        NS_WINDOW_STYLE_MASK_BORDERLESS
    }

    pub fn control_bar_style_mask() -> u64 {
        NS_WINDOW_STYLE_MASK_NONACTIVATING_PANEL | NS_WINDOW_STYLE_MASK_BORDERLESS
    }
}
