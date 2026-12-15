#![allow(dead_code)]

//! macOS host-takeover driver models and native bridge hooks.
//!
//! The pure Rust models in this module compile and are tested on every
//! platform. Native ScreenCaptureKit, CoreGraphics, AXUIElement, NSWindow and
//! TCC hooks are compiled only with `#[cfg(target_os = "macos")]`.

pub mod accessibility;
pub mod capture;
pub mod input;
pub mod overlay;
pub mod permissions;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const BACKEND: &str = "macos";
pub const CAPTURE_BACKEND: &str = "screencapturekit";
pub const INPUT_BACKEND: &str = "coregraphics";
pub const ACCESSIBILITY_BACKEND: &str = "axuielement";
pub const OVERLAY_BACKEND: &str = "nswindow";
pub const CONTAINMENT_BACKEND: &str = "process_group_launchd";

pub const CONTAINMENT_LIMITATION: &str =
    "macOS lacks Linux cgroups; cleanup uses process groups and launchd";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MacCapabilities {
    pub backend: String,
    pub capture: String,
    pub input: String,
    pub accessibility: String,
    pub overlay: String,
    pub containment: String,
    pub permissions: permissions::MacPermissionStatus,
    pub limitations: Vec<String>,
}

impl Default for MacCapabilities {
    fn default() -> Self {
        macos_capabilities()
    }
}

pub fn macos_capabilities() -> MacCapabilities {
    MacCapabilities {
        backend: BACKEND.to_string(),
        capture: CAPTURE_BACKEND.to_string(),
        input: INPUT_BACKEND.to_string(),
        accessibility: ACCESSIBILITY_BACKEND.to_string(),
        overlay: OVERLAY_BACKEND.to_string(),
        containment: CONTAINMENT_BACKEND.to_string(),
        permissions: permissions::MacPermissionStatus::probe(),
        limitations: vec![
            CONTAINMENT_LIMITATION.to_string(),
            "Screen Recording, Accessibility and Input Monitoring must be granted in System Settings > Privacy & Security; macOS does not allow an installer to grant them.".to_string(),
        ],
    }
}

pub fn macos_capabilities_json() -> Value {
    serde_json::to_value(macos_capabilities()).unwrap_or_else(|_| json!({}))
}

/// Platform capability summary embedded in the driver `capabilities` RPC.
pub fn platform_capabilities() -> Value {
    json!({
        "os": "macos",
        "arch": std::env::consts::ARCH,
        "containment": CONTAINMENT_BACKEND,
        "limitations": [
            CONTAINMENT_LIMITATION,
            "Screen Recording, Accessibility and Input Monitoring require manual approval in System Settings > Privacy & Security."
        ]
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn macos_capability_descriptor_has_required_fields() {
        let capabilities = macos_capabilities();
        assert_eq!(capabilities.backend, "macos");
        assert_eq!(capabilities.capture, "screencapturekit");
        assert_eq!(capabilities.input, "coregraphics");
        assert_eq!(capabilities.accessibility, "axuielement");
        assert_eq!(capabilities.overlay, "nswindow");
        assert_eq!(capabilities.containment, "process_group_launchd");
        assert!(!capabilities.limitations.is_empty());
        let json = macos_capabilities_json();
        assert_eq!(json["backend"], "macos");
        assert!(json["permissions"].is_object());
    }
}
