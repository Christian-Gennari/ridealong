#![allow(dead_code)]

pub mod backend;
pub mod capture;
pub mod libei;
pub mod pipewire;
pub mod portal;
pub mod windows;

use std::collections::HashMap;

use serde::Serialize;

use crate::wayland::capture::detect_screencopy_fallback;
use crate::wayland::libei::{select_input_backend, WaylandInputBackend};
use crate::wayland::portal::{probe_portal, PortalProbe};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WaylandCapabilities {
    pub portal_available: bool,
    pub remote_desktop: bool,
    pub screen_cast: bool,
    pub connect_to_eis: bool,
    pub compositor: String,
    pub window_bridge: String,
    pub display_available: bool,
    pub screen_cast_version: u32,
    pub remote_desktop_version: u32,
    pub screencopy_fallback: bool,
    pub input_backend: WaylandInputBackend,
    pub portal_error: Option<String>,
}

pub fn current_env() -> HashMap<String, String> {
    std::env::vars().collect()
}

/// Detect the Wayland compositor from environment variables such as
/// XDG_CURRENT_DESKTOP, SWAYSOCK, HYPRLAND_INSTANCE_SIGNATURE.
pub fn detect_wayland_compositor<K, V>(env: &HashMap<K, V>) -> String
where
    K: std::borrow::Borrow<str> + Eq + std::hash::Hash,
    V: AsRef<str>,
{
    for key in ["XDG_CURRENT_DESKTOP", "DESKTOP_SESSION", "XDG_SESSION_DESKTOP"] {
        if let Some(value) = env.get(key) {
            let lower = value.as_ref().to_ascii_lowercase();
            if lower.contains("sway") {
                return "sway".to_string();
            }
            if lower.contains("hyprland") {
                return "hyprland".to_string();
            }
            if lower.contains("kde") || lower.contains("plasma") {
                return "kwin".to_string();
            }
            if lower.contains("gnome") || lower.contains("ubuntu") {
                return "gnome".to_string();
            }
            if lower.contains("cosmic") {
                return "cosmic".to_string();
            }
            if lower.contains("river") {
                return "river".to_string();
            }
            if lower.contains("wayfire") {
                return "wayfire".to_string();
            }
            if lower.contains("labwc") {
                return "labwc".to_string();
            }
        }
    }
    if env
        .get("SWAYSOCK")
        .map(|value| !value.as_ref().trim().is_empty())
        .unwrap_or(false)
    {
        return "sway".to_string();
    }
    if env
        .get("HYPRLAND_INSTANCE_SIGNATURE")
        .map(|value| !value.as_ref().trim().is_empty())
        .unwrap_or(false)
    {
        return "hyprland".to_string();
    }
    "unknown".to_string()
}

pub fn window_bridge_for(compositor: &str) -> String {
    match compositor.to_ascii_lowercase().as_str() {
        "sway" => "sway-ipc".to_string(),
        "hyprland" => "hyprland-ipc".to_string(),
        "kwin" => "kwin-atspi".to_string(),
        _ => "atspi".to_string(),
    }
}

pub fn display_available(env: &HashMap<String, String>) -> bool {
    ["WAYLAND_DISPLAY", "WAYLAND_SOCKET"].iter().any(|key| {
        env.get(*key)
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false)
    })
}

fn uinput_available() -> bool {
    std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open("/dev/uinput")
        .is_ok()
}

pub fn detect_capabilities_from(
    env: &HashMap<String, String>,
    probe: &PortalProbe,
) -> WaylandCapabilities {
    let compositor = detect_wayland_compositor(env);
    let window_bridge = window_bridge_for(&compositor);
    let display = display_available(env);
    let screencopy = detect_screencopy_fallback(&compositor, env);
    let input_backend = select_input_backend(
        probe.connect_to_eis,
        &compositor,
        uinput_available(),
    );
    WaylandCapabilities {
        portal_available: probe.available,
        remote_desktop: probe.remote_desktop,
        screen_cast: probe.screen_cast,
        connect_to_eis: probe.connect_to_eis,
        compositor,
        window_bridge,
        display_available: display,
        screen_cast_version: probe.screen_cast_version,
        remote_desktop_version: probe.remote_desktop_version,
        screencopy_fallback: screencopy.available,
        input_backend,
        portal_error: probe.error.clone(),
    }
}

/// Probe the current Wayland session: compositor, portal interfaces, fallback
/// capture/input capabilities and window bridge.
pub fn detect_capabilities() -> WaylandCapabilities {
    let env = current_env();
    let probe = probe_portal();
    detect_capabilities_from(&env, &probe)
}
