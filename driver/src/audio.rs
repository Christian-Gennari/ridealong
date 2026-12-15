use std::env;
use std::path::Path;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioStatus {
    pub available: bool,
    pub backend: String,
    pub pipewire_socket: bool,
    pub pulse_available: bool,
    pub monitor_supported: bool,
    pub mic_supported: bool,
}

fn command_in_path(name: &str) -> bool {
    env::var_os("PATH")
        .map(|paths| env::split_paths(&paths).any(|dir| dir.join(name).is_file()))
        .unwrap_or(false)
}

fn pipewire_socket_present() -> bool {
    let Some(runtime_dir) = env::var_os("XDG_RUNTIME_DIR") else {
        return false;
    };
    if runtime_dir.is_empty() {
        return false;
    }
    Path::new(&runtime_dir).join("pipewire-0").exists()
}

fn pulse_server_configured() -> bool {
    env::var("PULSE_SERVER")
        .map(|value| !value.trim().is_empty())
        .unwrap_or(false)
}

/// Probe Linux audio capture/routing capabilities without failing when audio
/// services or tools are absent (headless containers, CI, minimal hosts).
pub fn probe() -> AudioStatus {
    let pipewire_socket = pipewire_socket_present();
    let pipewire_cli = command_in_path("pw-cli");
    let pipewire_available = pipewire_socket || pipewire_cli;

    let pulse_available = pulse_server_configured() || command_in_path("pactl");

    let backend = if pipewire_available {
        "pipewire"
    } else if pulse_available {
        "pulseaudio"
    } else {
        "none"
    };
    let available = backend != "none";

    AudioStatus {
        available,
        backend: backend.to_string(),
        pipewire_socket,
        pulse_available,
        monitor_supported: available,
        mic_supported: available,
    }
}

impl AudioStatus {
    pub fn probe() -> Self {
        probe()
    }
}
