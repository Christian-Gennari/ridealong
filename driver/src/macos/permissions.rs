#![allow(dead_code)]

//! macOS TCC permission checks for host takeover.
//!
//! Screen Recording is required by ScreenCaptureKit, Accessibility by the
//! AXUIElement tree, and Input Monitoring by the CoreGraphics event tap used
//! for human input priority and the global double-Escape panic gesture.
//! macOS does not let an installer grant these permissions; the installer and
//! `capabilities` response return System Settings remediation text instead.

use serde::{Deserialize, Serialize};

pub const SCREEN_RECORDING_PANE: &str =
    "System Settings > Privacy & Security > Screen Recording";
pub const ACCESSIBILITY_PANE: &str =
    "System Settings > Privacy & Security > Accessibility";
pub const INPUT_MONITORING_PANE: &str =
    "System Settings > Privacy & Security > Input Monitoring";

pub const SCREEN_RECORDING_REMEDIATION: &str =
    "Open System Settings > Privacy & Security > Screen Recording and enable RideAlong, then restart the host agent.";
pub const ACCESSIBILITY_REMEDIATION: &str =
    "Open System Settings > Privacy & Security > Accessibility and enable RideAlong.";
pub const INPUT_MONITORING_REMEDIATION: &str =
    "Open System Settings > Privacy & Security > Input Monitoring and enable RideAlong, then restart the host agent.";

pub const SCREEN_RECORDING_SETTINGS_URL: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";
pub const ACCESSIBILITY_SETTINGS_URL: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";
pub const INPUT_MONITORING_SETTINGS_URL: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MacPermissionStatus {
    pub screen_recording: bool,
    pub accessibility: bool,
    pub input_monitoring: bool,
    pub all_granted: bool,
    pub remediation: Vec<String>,
}

impl Default for MacPermissionStatus {
    fn default() -> Self {
        Self::all_denied()
    }
}

impl MacPermissionStatus {
    pub fn from_flags(
        screen_recording: bool,
        accessibility: bool,
        input_monitoring: bool,
    ) -> Self {
        let mut remediation = Vec::new();
        if !screen_recording {
            remediation.push(SCREEN_RECORDING_REMEDIATION.to_string());
        }
        if !accessibility {
            remediation.push(ACCESSIBILITY_REMEDIATION.to_string());
        }
        if !input_monitoring {
            remediation.push(INPUT_MONITORING_REMEDIATION.to_string());
        }
        Self {
            screen_recording,
            accessibility,
            input_monitoring,
            all_granted: screen_recording && accessibility && input_monitoring,
            remediation,
        }
    }

    pub fn new(
        screen_recording: bool,
        accessibility: bool,
        input_monitoring: bool,
    ) -> Self {
        Self::from_flags(screen_recording, accessibility, input_monitoring)
    }

    pub fn all_granted() -> Self {
        Self::from_flags(true, true, true)
    }

    pub fn all_denied() -> Self {
        Self::from_flags(false, false, false)
    }

    /// Probe the current TCC state. On non-macOS hosts every permission is
    /// reported missing so capability descriptions stay deterministic.
    pub fn probe() -> Self {
        Self::from_flags(
            native::screen_recording_granted(),
            native::accessibility_granted(),
            native::input_monitoring_granted(),
        )
    }

    pub fn is_granted(&self, permission: &str) -> Option<bool> {
        match permission {
            "screen_recording" | "screen-recording" | "screenRecording" => {
                Some(self.screen_recording)
            }
            "accessibility" => Some(self.accessibility),
            "input_monitoring" | "input-monitoring" | "inputMonitoring" => {
                Some(self.input_monitoring)
            }
            _ => None,
        }
    }

    pub fn remediation_for(permission: &str) -> Option<&'static str> {
        match permission {
            "screen_recording" | "screen-recording" | "screenRecording" => {
                Some(SCREEN_RECORDING_REMEDIATION)
            }
            "accessibility" => Some(ACCESSIBILITY_REMEDIATION),
            "input_monitoring" | "input-monitoring" | "inputMonitoring" => {
                Some(INPUT_MONITORING_REMEDIATION)
            }
            _ => None,
        }
    }

    pub fn remediation_text(&self) -> String {
        self.remediation.join(" ")
    }

    pub fn needs_onboarding(&self) -> bool {
        !self.all_granted
    }
}

pub fn permission_settings_url(permission: &str) -> Option<&'static str> {
    match permission {
        "screen_recording" | "screen-recording" | "screenRecording" => {
            Some(SCREEN_RECORDING_SETTINGS_URL)
        }
        "accessibility" => Some(ACCESSIBILITY_SETTINGS_URL),
        "input_monitoring" | "input-monitoring" | "inputMonitoring" => {
            Some(INPUT_MONITORING_SETTINGS_URL)
        }
        _ => None,
    }
}

pub fn screen_recording_granted() -> bool {
    native::screen_recording_granted()
}

pub fn accessibility_granted() -> bool {
    native::accessibility_granted()
}

pub fn input_monitoring_granted() -> bool {
    native::input_monitoring_granted()
}

#[cfg(target_os = "macos")]
mod native {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> u8;
    }

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> u8;
    }

    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOHIDCheckAccess(request_type: u32) -> u32;
    }

    const K_IO_HID_REQUEST_TYPE_LISTEN_EVENT: u32 = 1;
    const K_IO_HID_ACCESS_TYPE_GRANTED: u32 = 0;

    pub fn screen_recording_granted() -> bool {
        unsafe { CGPreflightScreenCaptureAccess() != 0 }
    }

    pub fn accessibility_granted() -> bool {
        unsafe { AXIsProcessTrusted() != 0 }
    }

    pub fn input_monitoring_granted() -> bool {
        unsafe { IOHIDCheckAccess(K_IO_HID_REQUEST_TYPE_LISTEN_EVENT) == K_IO_HID_ACCESS_TYPE_GRANTED }
    }
}

#[cfg(not(target_os = "macos"))]
mod native {
    pub fn screen_recording_granted() -> bool {
        false
    }

    pub fn accessibility_granted() -> bool {
        false
    }

    pub fn input_monitoring_granted() -> bool {
        false
    }
}
