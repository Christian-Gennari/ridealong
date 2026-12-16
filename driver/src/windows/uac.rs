#![allow(dead_code)]

//! Windows UAC elevation checks.
//!
//! A normal user-session driver cannot inject input into a UAC-elevated
//! (high-integrity) window. Instead of silently failing later, the driver
//! reports `elevated: false` and refuses elevated targets with an explicit
//! `permission_denied` / `control_locked` driver error.

use serde::{Deserialize, Serialize};

use crate::session::DriverError;

pub const UAC_PERMISSION_DENIED_CODE: &str = "permission_denied";
pub const UAC_ELEVATION_REMEDIATION: &str =
    "Run RideAlong elevated (as Administrator) or target a non-elevated window; Windows UIPI blocks input injection into elevated UAC windows.";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct UacElevationState {
    pub driver_elevated: bool,
}

impl UacElevationState {
    pub fn new(driver_elevated: bool) -> Self {
        Self { driver_elevated }
    }

    pub fn detect() -> Self {
        Self {
            driver_elevated: native::is_process_elevated(),
        }
    }

    pub fn elevated(&self) -> bool {
        self.driver_elevated
    }

    pub fn can_control_elevated(&self) -> bool {
        self.driver_elevated
    }

    pub fn check_target(&self, target_elevated: bool) -> Result<(), DriverError> {
        check_target_window_elevation(self.driver_elevated, target_elevated)
    }
}

/// Refuse input injection into an elevated target when the driver itself is
/// not elevated. Non-elevated targets always succeed, and an elevated driver
/// can control both elevated and non-elevated windows.
pub fn check_target_window_elevation(
    driver_elevated: bool,
    target_elevated: bool,
) -> Result<(), DriverError> {
    if !driver_elevated && target_elevated {
        return Err(DriverError::ControlLocked(format!(
            "permission_denied: cannot inject input into an elevated UAC window while the driver is not elevated (driver_elevated=false, target_elevated=true); {UAC_ELEVATION_REMEDIATION}"
        )));
    }
    Ok(())
}

pub fn target_window_error(target_elevated: bool, state: UacElevationState) -> Option<DriverError> {
    check_target_window_elevation(state.driver_elevated, target_elevated).err()
}

#[cfg(target_os = "windows")]
mod native {
    use std::ffi::c_void;

    const TOKEN_QUERY: u32 = 0x0008;
    const TOKEN_ELEVATION_CLASS: u32 = 20;

    #[repr(C)]
    struct TokenElevation {
        token_is_elevated: u32,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> *mut c_void;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn OpenProcessToken(
            process_handle: *mut c_void,
            desired_access: u32,
            token_handle: *mut *mut c_void,
        ) -> i32;
        fn GetTokenInformation(
            token_handle: *mut c_void,
            token_information_class: u32,
            token_information: *mut c_void,
            token_information_length: u32,
            return_length: *mut u32,
        ) -> i32;
    }

    pub fn is_process_elevated() -> bool {
        unsafe {
            let mut token: *mut c_void = std::ptr::null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                return false;
            }
            let mut elevation = TokenElevation {
                token_is_elevated: 0,
            };
            let mut returned_length: u32 = 0;
            let ok = GetTokenInformation(
                token,
                TOKEN_ELEVATION_CLASS,
                &mut elevation as *mut TokenElevation as *mut c_void,
                std::mem::size_of::<TokenElevation>() as u32,
                &mut returned_length,
            );
            CloseHandle(token);
            ok != 0 && elevation.token_is_elevated != 0
        }
    }
}

#[cfg(not(target_os = "windows"))]
mod native {
    pub fn is_process_elevated() -> bool {
        false
    }
}
