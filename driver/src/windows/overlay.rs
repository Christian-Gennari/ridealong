#![allow(dead_code)]

//! Windows layered overlay specifications.
//!
//! Annotation and caption windows use `WS_EX_LAYERED | WS_EX_TRANSPARENT |
//! WS_EX_NOACTIVATE | WS_EX_TOPMOST` and `WDA_EXCLUDEFROMCAPTURE` so they are
//! click-through, never activate, stay above apps and are omitted from agent
//! captures. The separate control bar is interactive and omits
//! `WS_EX_TRANSPARENT` while remaining non-activating and excluded from
//! captures.

use serde::{Deserialize, Serialize};

pub const WS_EX_LAYERED: &str = "WS_EX_LAYERED";
pub const WS_EX_TRANSPARENT: &str = "WS_EX_TRANSPARENT";
pub const WS_EX_NOACTIVATE: &str = "WS_EX_NOACTIVATE";
pub const WS_EX_TOPMOST: &str = "WS_EX_TOPMOST";
pub const DISPLAY_AFFINITY_EXCLUDED: &str = "WDA_EXCLUDEFROMCAPTURE";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowsOverlaySpec {
    pub ex_style: Vec<String>,
    pub display_affinity: String,
}

impl Default for WindowsOverlaySpec {
    fn default() -> Self {
        Self::annotation()
    }
}

impl WindowsOverlaySpec {
    pub fn annotation() -> Self {
        Self {
            ex_style: vec![
                WS_EX_LAYERED.to_string(),
                WS_EX_TRANSPARENT.to_string(),
                WS_EX_NOACTIVATE.to_string(),
                WS_EX_TOPMOST.to_string(),
            ],
            display_affinity: DISPLAY_AFFINITY_EXCLUDED.to_string(),
        }
    }

    pub fn overlay() -> Self {
        Self::annotation()
    }

    pub fn has_ex_style(&self, style: &str) -> bool {
        self.ex_style.iter().any(|entry| entry == style)
    }

    pub fn is_click_through(&self) -> bool {
        self.has_ex_style(WS_EX_LAYERED)
            && self.has_ex_style(WS_EX_TRANSPARENT)
            && self.has_ex_style(WS_EX_NOACTIVATE)
    }

    pub fn is_topmost(&self) -> bool {
        self.has_ex_style(WS_EX_TOPMOST)
    }

    pub fn excludes_from_capture(&self) -> bool {
        self.display_affinity == DISPLAY_AFFINITY_EXCLUDED
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowsControlBarSpec {
    pub ex_style: Vec<String>,
    pub display_affinity: String,
    pub interactive: bool,
    pub accepts_input: bool,
}

impl Default for WindowsControlBarSpec {
    fn default() -> Self {
        Self::new()
    }
}

impl WindowsControlBarSpec {
    pub fn new() -> Self {
        Self {
            ex_style: vec![
                WS_EX_LAYERED.to_string(),
                WS_EX_NOACTIVATE.to_string(),
                WS_EX_TOPMOST.to_string(),
            ],
            display_affinity: DISPLAY_AFFINITY_EXCLUDED.to_string(),
            interactive: true,
            accepts_input: true,
        }
    }

    pub fn window_spec(&self) -> WindowsOverlaySpec {
        WindowsOverlaySpec {
            ex_style: self.ex_style.clone(),
            display_affinity: self.display_affinity.clone(),
        }
    }

    pub fn is_click_through(&self) -> bool {
        self.ex_style.iter().any(|style| style == WS_EX_TRANSPARENT)
    }

    pub fn is_interactive(&self) -> bool {
        self.interactive && self.accepts_input && !self.is_click_through()
    }

    pub fn excludes_from_capture(&self) -> bool {
        self.display_affinity == DISPLAY_AFFINITY_EXCLUDED
    }
}

pub fn windows_overlay_spec() -> WindowsOverlaySpec {
    WindowsOverlaySpec::annotation()
}

pub fn windows_control_bar_spec() -> WindowsControlBarSpec {
    WindowsControlBarSpec::new()
}

#[cfg(target_os = "windows")]
pub mod native {
    pub const WS_EX_LAYERED_VALUE: u32 = 0x0008_0000;
    pub const WS_EX_TRANSPARENT_VALUE: u32 = 0x0000_0020;
    pub const WS_EX_NOACTIVATE_VALUE: u32 = 0x0800_0000;
    pub const WS_EX_TOPMOST_VALUE: u32 = 0x0000_0008;

    pub fn annotation_ex_style_mask() -> u32 {
        WS_EX_LAYERED_VALUE
            | WS_EX_TRANSPARENT_VALUE
            | WS_EX_NOACTIVATE_VALUE
            | WS_EX_TOPMOST_VALUE
    }

    pub fn control_bar_ex_style_mask() -> u32 {
        WS_EX_LAYERED_VALUE | WS_EX_NOACTIVATE_VALUE | WS_EX_TOPMOST_VALUE
    }
}
