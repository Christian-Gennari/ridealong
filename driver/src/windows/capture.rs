#![allow(dead_code)]

//! Windows Graphics Capture (WGC) / DXGI Desktop Duplication descriptor and
//! own-overlay window exclusion.
//!
//! Overlay windows call `SetWindowDisplayAffinity(hwnd,
//! WDA_EXCLUDEFROMCAPTURE)` so Windows 10 2004+ capture APIs omit them from
//! agent captures. The descriptor also lists own overlay HWNDs so WGC can
//! exclude them explicitly where display affinity is unavailable.

use serde::{Deserialize, Serialize};

pub const CAPTURE_BACKEND: &str = "wgc_dxgi";
pub const WINDOWS_GRAPHICS_CAPTURE: &str = "wgc";
pub const DXGI_DESKTOP_DUPLICATION: &str = "dxgi_desktop_duplication";

/// `WDA_EXCLUDEFROMCAPTURE` (Windows 10 version 2004+): the window is visible
/// on screen but omitted from capture APIs.
pub const WDA_EXCLUDEFROMCAPTURE: u32 = 0x0000_0011;
pub const WDA_NONE: u32 = 0x0000_0000;
pub const WDA_MONITOR: u32 = 0x0000_0001;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowsCaptureDescriptor {
    pub backend: String,
    pub display_id: u32,
    pub shows_cursor: bool,
    pub excluded_window_ids: Vec<u64>,
    pub overlay_display_affinity: u32,
}

pub type WindowsCaptureFilter = WindowsCaptureDescriptor;

impl WindowsCaptureDescriptor {
    /// Agent capture descriptor for `display_id`, always excluding the given
    /// own overlay HWNDs and marking overlay display affinity.
    pub fn new(display_id: u32, overlay_window_ids: &[u64]) -> Self {
        let mut descriptor = Self {
            backend: CAPTURE_BACKEND.to_string(),
            display_id,
            shows_cursor: false,
            excluded_window_ids: Vec::new(),
            overlay_display_affinity: WDA_EXCLUDEFROMCAPTURE,
        };
        descriptor.ensure_overlay_excluded(overlay_window_ids);
        descriptor
    }

    pub fn agent_capture(
        display_id: u32,
        overlay_window_ids: &[u64],
        shows_cursor: bool,
    ) -> Self {
        let mut descriptor = Self::new(display_id, overlay_window_ids);
        descriptor.shows_cursor = shows_cursor;
        descriptor
    }

    pub fn capture_backend(&self) -> &str {
        &self.backend
    }

    pub fn uses_wgc(&self) -> bool {
        self.backend == CAPTURE_BACKEND || self.backend == WINDOWS_GRAPHICS_CAPTURE
    }

    pub fn dxgi_fallback_available(&self) -> bool {
        self.backend == CAPTURE_BACKEND || self.backend == DXGI_DESKTOP_DUPLICATION
    }

    pub fn ensure_overlay_excluded(&mut self, overlay_window_ids: &[u64]) -> usize {
        let mut added = 0usize;
        for window_id in overlay_window_ids {
            if !self.excluded_window_ids.contains(window_id) {
                self.excluded_window_ids.push(*window_id);
                added += 1;
            }
        }
        added
    }

    pub fn excluded(&self, window_id: u64) -> bool {
        self.excluded_window_ids.contains(&window_id)
    }

    pub fn excludes(&self, window_id: u64) -> bool {
        self.excluded(window_id)
    }

    pub fn includes_window(&self, window_id: u64) -> bool {
        !self.excluded(window_id)
    }

    pub fn excludes_all_overlays(&self, overlay_window_ids: &[u64]) -> bool {
        overlay_window_ids
            .iter()
            .all(|window_id| self.excluded_window_ids.contains(window_id))
    }

    pub fn own_overlay_excluded(&self) -> bool {
        self.overlay_display_affinity == WDA_EXCLUDEFROMCAPTURE
    }

    pub fn with_cursor(mut self, shows_cursor: bool) -> Self {
        self.shows_cursor = shows_cursor;
        self
    }

    pub fn with_overlay_windows(mut self, overlay_window_ids: &[u64]) -> Self {
        self.ensure_overlay_excluded(overlay_window_ids);
        self
    }
}

pub fn windows_capture_filter(
    display_id: u32,
    own_overlay_window_ids: &[u64],
    shows_cursor: bool,
) -> WindowsCaptureDescriptor {
    WindowsCaptureDescriptor::agent_capture(display_id, own_overlay_window_ids, shows_cursor)
}

/// Display affinity value applied to every RideAlong overlay window.
pub fn own_overlay_display_affinity() -> u32 {
    WDA_EXCLUDEFROMCAPTURE
}

/// True when a window's display affinity omits it from capture.
pub fn affinity_excludes_from_capture(affinity: u32) -> bool {
    affinity == WDA_EXCLUDEFROMCAPTURE
}

pub fn overlay_window_excluded_from_capture(affinity: u32) -> bool {
    affinity_excludes_from_capture(affinity)
}

#[cfg(target_os = "windows")]
pub mod native {
    use super::WDA_EXCLUDEFROMCAPTURE;

    #[link(name = "user32")]
    extern "system" {
        fn SetWindowDisplayAffinity(hwnd: isize, dw_affinity: u32) -> i32;
        fn GetWindowDisplayAffinity(hwnd: isize, pdw_affinity: *mut u32) -> i32;
    }

    pub fn exclude_overlay_from_capture(hwnd: isize) -> bool {
        unsafe { SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) != 0 }
    }

    pub fn window_affinity(hwnd: isize) -> Option<u32> {
        let mut affinity = 0u32;
        let ok = unsafe { GetWindowDisplayAffinity(hwnd, &mut affinity) };
        if ok != 0 {
            Some(affinity)
        } else {
            None
        }
    }
}
