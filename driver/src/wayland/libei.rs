#![allow(dead_code)]

use std::collections::BTreeMap;
use std::os::fd::OwnedFd;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WaylandInputBackend {
    Eis,
    WlrootsVirtual,
    Uinput,
    Unavailable,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WaylandInputRelease {
    pub keys: Vec<String>,
    pub buttons: Vec<String>,
}

impl WaylandInputRelease {
    pub fn is_empty(&self) -> bool {
        self.keys.is_empty() && self.buttons.is_empty()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WaylandInputFallback {
    pub eis: bool,
    pub wlroots_virtual: bool,
    pub uinput: bool,
    pub selected: WaylandInputBackend,
    pub note: String,
}

pub fn wlroots_virtual_available(compositor: &str) -> bool {
    matches!(
        compositor.to_ascii_lowercase().as_str(),
        "sway" | "hyprland" | "river" | "wayfire" | "labwc" | "wlroots" | "dwl"
    )
}

pub fn select_input_backend(
    has_eis: bool,
    compositor: &str,
    uinput_available: bool,
) -> WaylandInputBackend {
    if has_eis {
        WaylandInputBackend::Eis
    } else if wlroots_virtual_available(compositor) {
        WaylandInputBackend::WlrootsVirtual
    } else if uinput_available {
        WaylandInputBackend::Uinput
    } else {
        WaylandInputBackend::Unavailable
    }
}

pub fn describe_input_fallback(
    has_eis: bool,
    compositor: &str,
    uinput_available: bool,
) -> WaylandInputFallback {
    let wlroots_virtual = wlroots_virtual_available(compositor);
    let selected = select_input_backend(has_eis, compositor, uinput_available);
    let note = match selected {
        WaylandInputBackend::Eis => {
            "portal RemoteDesktop ConnectToEIS/libei input is available".to_string()
        }
        WaylandInputBackend::WlrootsVirtual => {
            format!("{compositor} exposes wlr-virtual-pointer and zwp-virtual-keyboard")
        }
        WaylandInputBackend::Uinput => {
            "portal lacks RemoteDesktop and compositor is not wlroots; using /dev/uinput fallback".to_string()
        }
        WaylandInputBackend::Unavailable => {
            "no EIS/libei, wlroots virtual input, or /dev/uinput access is available".to_string()
        }
    };
    WaylandInputFallback {
        eis: has_eis,
        wlroots_virtual,
        uinput: uinput_available,
        selected,
        note,
    }
}

/// Abstract Wayland input session supporting EIS fd handoff, held key/button
/// tracking with release-all, and fallback backend reporting.
pub struct WaylandInputSession {
    backend: WaylandInputBackend,
    eis_fd: Option<OwnedFd>,
    held_keys: BTreeMap<u32, String>,
    held_buttons: BTreeMap<u32, String>,
    closed: bool,
}

impl WaylandInputSession {
    pub fn new(backend: WaylandInputBackend) -> Self {
        Self {
            backend,
            eis_fd: None,
            held_keys: BTreeMap::new(),
            held_buttons: BTreeMap::new(),
            closed: false,
        }
    }

    pub fn with_eis_fd(fd: OwnedFd) -> Self {
        Self {
            backend: WaylandInputBackend::Eis,
            eis_fd: Some(fd),
            held_keys: BTreeMap::new(),
            held_buttons: BTreeMap::new(),
            closed: false,
        }
    }

    pub fn from_capability(
        eis_fd: Option<OwnedFd>,
        compositor: &str,
        uinput_available: bool,
    ) -> Self {
        match eis_fd {
            Some(fd) => Self::with_eis_fd(fd),
            None => Self::new(select_input_backend(false, compositor, uinput_available)),
        }
    }

    pub fn backend(&self) -> WaylandInputBackend {
        self.backend
    }

    pub fn has_eis_fd(&self) -> bool {
        self.eis_fd.is_some()
    }

    /// Hand off the EIS fd to a libei sender context. The caller becomes the
    /// owner of the descriptor; closing the session later will not close it.
    pub fn take_eis_fd(&mut self) -> Option<OwnedFd> {
        self.eis_fd.take()
    }

    pub fn is_closed(&self) -> bool {
        self.closed
    }

    pub fn record_key_down(&mut self, code: u32, name: impl Into<String>) {
        if self.closed {
            return;
        }
        self.held_keys.insert(code, name.into());
    }

    pub fn record_key_up(&mut self, code: u32) {
        self.held_keys.remove(&code);
    }

    pub fn record_button_down(&mut self, code: u32, name: impl Into<String>) {
        if self.closed {
            return;
        }
        self.held_buttons.insert(code, name.into());
    }

    pub fn record_button_up(&mut self, code: u32) {
        self.held_buttons.remove(&code);
    }

    pub fn is_key_held(&self, code: u32) -> bool {
        self.held_keys.contains_key(&code)
    }

    pub fn is_button_held(&self, code: u32) -> bool {
        self.held_buttons.contains_key(&code)
    }

    pub fn held_keys(&self) -> Vec<(u32, String)> {
        self.held_keys
            .iter()
            .map(|(code, name)| (*code, name.clone()))
            .collect()
    }

    pub fn held_buttons(&self) -> Vec<(u32, String)> {
        self.held_buttons
            .iter()
            .map(|(code, name)| (*code, name.clone()))
            .collect()
    }

    /// Clear and return every held key and button. Callers translate these
    /// into EIS/wlroots/uinput release events (or disconnect the device).
    pub fn release_all(&mut self) -> WaylandInputRelease {
        let keys: Vec<String> = self
            .held_keys
            .values()
            .cloned()
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        let buttons: Vec<String> = self
            .held_buttons
            .values()
            .cloned()
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        self.held_keys.clear();
        self.held_buttons.clear();
        WaylandInputRelease { keys, buttons }
    }

    pub fn close(&mut self) {
        if self.closed {
            return;
        }
        let _ = self.release_all();
        self.eis_fd = None;
        self.closed = true;
    }
}

impl Drop for WaylandInputSession {
    fn drop(&mut self) {
        self.close();
    }
}
