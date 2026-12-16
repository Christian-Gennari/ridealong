#![allow(dead_code)]

//! Windows host-takeover driver models and native bridge hooks.
//!
//! The pure Rust filters and validators compile and are tested on every
//! platform. Native WGC/DXGI, SendInput, UI Automation, layered-window and
//! low-level hook bridges are compiled only with `#[cfg(target_os = "windows")]`.

pub mod capture;
pub mod input;
pub mod overlay;
pub mod uac;
pub mod uia;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const BACKEND: &str = "windows";
pub const CAPTURE_BACKEND: &str = "wgc_dxgi";
pub const INPUT_BACKEND: &str = "sendinput";
pub const ACCESSIBILITY_BACKEND: &str = "uiautomation";
pub const OVERLAY_BACKEND: &str = "layered_window";
pub const CONTAINMENT_BACKEND: &str = "job_object_kill_on_close";

pub const UAC_LIMITATION: &str =
    "Windows UAC elevation cannot be injected by a normal user process; driver reports elevated: false and refuses elevated windows instead of silently failing.";
pub const JOB_OBJECT_LIMITATION: &str =
    "Win32 Job Object cleanup uses JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE so closing the job handle terminates all assigned child processes.";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowsCapabilities {
    pub backend: String,
    pub capture: String,
    pub input: String,
    pub accessibility: String,
    pub overlay: String,
    pub containment: String,
    pub elevated: bool,
    pub uac: uac::UacElevationState,
    pub limitations: Vec<String>,
}

impl Default for WindowsCapabilities {
    fn default() -> Self {
        windows_capabilities()
    }
}

pub fn windows_capabilities() -> WindowsCapabilities {
    WindowsCapabilities {
        backend: BACKEND.to_string(),
        capture: CAPTURE_BACKEND.to_string(),
        input: INPUT_BACKEND.to_string(),
        accessibility: ACCESSIBILITY_BACKEND.to_string(),
        overlay: OVERLAY_BACKEND.to_string(),
        containment: CONTAINMENT_BACKEND.to_string(),
        elevated: false,
        uac: uac::UacElevationState { driver_elevated: false },
        limitations: vec![
            UAC_LIMITATION.to_string(),
            JOB_OBJECT_LIMITATION.to_string(),
        ],
    }
}

pub fn windows_capabilities_json() -> Value {
    serde_json::to_value(windows_capabilities()).unwrap_or_else(|_| json!({}))
}

/// Platform capability summary embedded in the driver `capabilities` RPC.
pub fn platform_capabilities() -> Value {
    json!({
        "os": "windows",
        "arch": std::env::consts::ARCH,
        "containment": CONTAINMENT_BACKEND,
        "limitations": [
            UAC_LIMITATION,
            JOB_OBJECT_LIMITATION
        ]
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_capability_descriptor_has_required_fields() {
        let capabilities = windows_capabilities();
        assert_eq!(capabilities.backend, "windows");
        assert_eq!(capabilities.capture, "wgc_dxgi");
        assert_eq!(capabilities.input, "sendinput");
        assert_eq!(capabilities.accessibility, "uiautomation");
        assert_eq!(capabilities.overlay, "layered_window");
        assert_eq!(capabilities.containment, "job_object_kill_on_close");
        assert!(!capabilities.elevated);
        assert!(!capabilities.uac.driver_elevated);
        let json = windows_capabilities_json();
        assert_eq!(json["backend"], "windows");
        assert_eq!(json["elevated"], false);
    }
}
