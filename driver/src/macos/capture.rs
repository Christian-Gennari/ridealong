#![allow(dead_code)]

//! ScreenCaptureKit filter model.
//!
//! Agent captures must never contain RideAlong's own overlay windows (captions,
//! annotations and the control bar). The `ScreenCaptureFilter` records those
//! window IDs in `excluded_window_ids`; constructors and `ensure_overlay_excluded`
//! always add every own overlay window ID so it cannot be captured by agents.

use serde::{Deserialize, Serialize};

pub const CAPTURE_BACKEND: &str = "screencapturekit";
pub const FULL_DISPLAY_CAPTURE: &str = "display";
pub const DESKTOP_INDEPENDENT_WINDOWS: &str = "desktop_independent_windows";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScreenCaptureFilter {
    pub excluded_window_ids: Vec<u32>,
    pub display_id: u32,
    pub shows_cursor: bool,
}

impl ScreenCaptureFilter {
    /// Build an agent capture filter for `display_id`, always excluding the
    /// supplied own overlay window IDs.
    pub fn new(display_id: u32, overlay_window_ids: &[u32]) -> Self {
        let mut filter = Self {
            excluded_window_ids: Vec::new(),
            display_id,
            shows_cursor: false,
        };
        filter.ensure_overlay_excluded(overlay_window_ids);
        filter
    }

    pub fn agent_capture(
        display_id: u32,
        overlay_window_ids: &[u32],
        shows_cursor: bool,
    ) -> Self {
        let mut filter = Self::new(display_id, overlay_window_ids);
        filter.shows_cursor = shows_cursor;
        filter
    }

    /// User-facing capture that deliberately includes overlay content. This is
    /// never used for agent perception; it has no exclusions by default.
    pub fn including_overlay(display_id: u32, shows_cursor: bool) -> Self {
        Self {
            excluded_window_ids: Vec::new(),
            display_id,
            shows_cursor,
        }
    }

    /// Add any own overlay IDs that are not excluded yet. Returns the number of
    /// IDs added.
    pub fn ensure_overlay_excluded(&mut self, overlay_window_ids: &[u32]) -> usize {
        let mut added = 0usize;
        for window_id in overlay_window_ids {
            if !self.excluded_window_ids.contains(window_id) {
                self.excluded_window_ids.push(*window_id);
                added += 1;
            }
        }
        added
    }

    /// True when `window_id` is excluded from the capture.
    pub fn excluded(&self, window_id: u32) -> bool {
        self.excluded_window_ids.contains(&window_id)
    }

    pub fn excludes(&self, window_id: u32) -> bool {
        self.excluded(window_id)
    }

    pub fn includes_window(&self, window_id: u32) -> bool {
        !self.excluded(window_id)
    }

    pub fn excludes_all_overlays(&self, overlay_window_ids: &[u32]) -> bool {
        overlay_window_ids
            .iter()
            .all(|window_id| self.excluded_window_ids.contains(window_id))
    }

    pub fn excludes_overlay_windows(&self, overlay_window_ids: &[u32]) -> bool {
        self.excludes_all_overlays(overlay_window_ids)
    }

    pub fn with_cursor(mut self, shows_cursor: bool) -> Self {
        self.shows_cursor = shows_cursor;
        self
    }

    pub fn with_overlay_windows(mut self, overlay_window_ids: &[u32]) -> Self {
        self.ensure_overlay_excluded(overlay_window_ids);
        self
    }

    pub fn window_count(&self) -> usize {
        self.excluded_window_ids.len()
    }

    /// ScreenCaptureKit `SCContentFilter` construction descriptor. The own
    /// overlay window IDs are passed as desktop-independent windows that must be
    /// excluded from the capture filter before starting the stream.
    pub fn content_filter_descriptor(&self) -> ScreenCaptureKitFilterDescriptor {
        ScreenCaptureKitFilterDescriptor {
            kind: FULL_DISPLAY_CAPTURE.to_string(),
            display_id: self.display_id,
            excluded_window_ids: self.excluded_window_ids.clone(),
            shows_cursor: self.shows_cursor,
            captures_own_overlay: self.excluded_window_ids.is_empty(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScreenCaptureKitFilterDescriptor {
    pub kind: String,
    pub display_id: u32,
    pub excluded_window_ids: Vec<u32>,
    pub shows_cursor: bool,
    pub captures_own_overlay: bool,
}

/// Convenience constructor used by the driver when creating an agent stream.
pub fn agent_capture_filter(
    display_id: u32,
    own_overlay_window_ids: &[u32],
    shows_cursor: bool,
) -> ScreenCaptureFilter {
    ScreenCaptureFilter::agent_capture(display_id, own_overlay_window_ids, shows_cursor)
}

pub fn overlay_exclusion_filter(display_id: u32, own_overlay_window_ids: &[u32]) -> ScreenCaptureFilter {
    ScreenCaptureFilter::new(display_id, own_overlay_window_ids)
}

#[cfg(target_os = "macos")]
pub mod native {
    use std::ffi::c_void;

    /// Opaque pointers for ScreenCaptureKit/Objective-C objects. The native
    /// bridge is intentionally small: it documents the selectors and keeps the
    /// pure `ScreenCaptureFilter` model testable on every platform.
    #[repr(C)]
    pub struct SCShareableContent {
        _private: [u8; 0],
    }

    #[repr(C)]
    pub struct SCContentFilter {
        _private: [u8; 0],
    }

    #[link(name = "ScreenCaptureKit", kind = "framework")]
    extern "C" {
        fn SCShareableContentGetCurrent(
            completion: *const c_void,
            context: *mut c_void,
        );
    }

    pub fn shareable_content_available() -> bool {
        // Real content enumeration is asynchronous; callers check permission
        // first and then request current content on the main run loop.
        true
    }

    pub unsafe fn request_shareable_content(completion: *const c_void, context: *mut c_void) {
        SCShareableContentGetCurrent(completion, context);
    }
}
