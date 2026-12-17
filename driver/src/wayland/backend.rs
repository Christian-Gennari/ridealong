#![allow(dead_code)]

use std::collections::HashMap;
use std::path::PathBuf;
use std::time::Duration;

use crate::session::{DriverError, HeldRelease};
use crate::wayland::capture::PipeWireStreamMetadata;
use crate::wayland::pipewire::{CapturedFrame, FrameFormat, PipeWireCapture};
use crate::wayland::portal::{
    PortalError, PortalOptions, PortalSession, RestoreTokenStore, CURSOR_EMBEDDED,
    PERSIST_PERSISTENT,
};
use crate::wayland::WaylandCapabilities;

pub const KEY_WARMUP_TIMEOUT: Duration = Duration::from_millis(10);

pub fn restore_token_path(env: &HashMap<String, String>) -> PathBuf {
    if let Some(path) = env
        .get("RIDEALONG_PORTAL_TOKEN_PATH")
        .filter(|value| !value.trim().is_empty())
    {
        return PathBuf::from(path);
    }
    if let Some(dir) = env.get("RIDEALONG_CONFIG_DIR").filter(|value| !value.trim().is_empty()) {
        return PathBuf::from(dir).join("portal-restore-token");
    }
    let config_home = env
        .get("XDG_CONFIG_HOME")
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            env.get("HOME")
                .filter(|value| !value.trim().is_empty())
                .map(|home| PathBuf::from(home).join(".config"))
        })
        .unwrap_or_else(|| PathBuf::from(".config"));
    config_home.join("ridealong").join("portal-restore-token")
}

pub fn portal_error_to_driver(error: PortalError) -> DriverError {
    match error {
        PortalError::PermissionDenied(_) => {
            DriverError::ControlLocked(format!("Wayland portal: {error}"))
        }
        PortalError::Unavailable(_) => {
            DriverError::UnsupportedCapability(format!("Wayland portal unavailable: {error}"))
        }
        PortalError::Protocol(_) | PortalError::Io(_) => DriverError::Internal(format!("Wayland portal: {error}")),
    }
}

pub fn button_name_to_evdev(name: &str) -> Option<i32> {
    match name.to_ascii_lowercase().as_str() {
        "left" => Some(272),
        "right" => Some(273),
        "middle" => Some(274),
        _ => None,
    }
}

pub fn button_evdev_from_session_name(name: &str) -> Option<i32> {
    button_name_to_evdev(name)
}

pub fn button_evdev_from_code(code: u8) -> Option<i32> {
    match code {
        1 => Some(272),
        2 => Some(274),
        3 => Some(273),
        _ => None,
    }
}

/// A stable u8 id for session held-key tracking (SessionManager uses u8 key
/// codes). The held name is what gets released through the portal.
pub fn keysym_key_id(keysym: u32) -> u8 {
    match keysym {
        0xffe1 => 0x91, // Shift_L
        0xffe2 => 0x92, // Shift_R
        0xffe3 => 0x93, // Control_L
        0xffe4 => 0x94, // Control_R
        0xffe9 => 0x95, // Alt_L
        0xffea => 0x96, // Alt_R
        0xffeb => 0x97, // Super_L
        0xffec => 0x98, // Super_R
        0xff08 => 0x08, // BackSpace
        0xff09 => 0x09, // Tab
        0xff0d => 0x0d, // Return
        0xff1b => 0x1b, // Escape
        0xffff => 0x7f, // Delete
        0xff51 => 0x81, // Left
        0xff52 => 0x82, // Up
        0xff53 => 0x83, // Right
        0xff54 => 0x84, // Down
        0xff55 => 0x85, // Page_Up
        0xff56 => 0x86, // Page_Down
        0xff50 => 0x87, // Home
        0xff57 => 0x88, // End
        value if (0x20..=0x7e).contains(&value) => value as u8,
        value => ((value & 0x7f) | 0x80) as u8,
    }
}

pub fn held_key_name_to_keysym(name: &str) -> Option<u32> {
    if name.chars().count() == 1 {
        let character = name.chars().next()?;
        return crate::x11::input::char_to_keysym(character);
    }
    crate::x11::input::named_key_to_keysym(name)
}

pub struct WaylandSession {
    pub capture: PipeWireCapture,
    pub portal: PortalSession,
    pub node_id: u32,
    pub stream_id: u32,
    pub width: u32,
    pub height: u32,
}

impl WaylandSession {
    pub fn open(
        capabilities: &WaylandCapabilities,
        store: &RestoreTokenStore,
    ) -> Result<Self, DriverError> {
        let restore_token = store.load().map_err(|error| {
            DriverError::Internal(format!("cannot read portal restore token: {error}"))
        })?;
        let options = PortalOptions {
            remote_desktop: true,
            request_keyboard: true,
            request_pointer: true,
            request_touchscreen: false,
            select_monitor: true,
            cursor_mode: CURSOR_EMBEDDED,
            persist_mode: PERSIST_PERSISTENT,
            restore_token,
            parent_window: String::new(),
        };
        let mut portal = PortalSession::open(&options).map_err(portal_error_to_driver)?;
        let (node_id, metadata) = {
            let result = portal.start_result().ok_or_else(|| {
                DriverError::Internal("portal Start returned no start result".to_string())
            })?;
            let stream = result.streams.first().ok_or_else(|| {
                DriverError::UnsupportedCapability(
                    "xdg-desktop-portal ScreenCast returned no PipeWire streams; check ScreenCast permissions and that a monitor is selected"
                        .to_string(),
                )
            })?;
            let metadata = PipeWireStreamMetadata::from_properties(
                stream.node_id,
                &stream.properties,
            );
            (stream.node_id, metadata)
        };
        if let Some(token) = portal
            .start_result()
            .and_then(|result| result.restore_token.clone())
            .filter(|token| !token.is_empty())
        {
            if let Err(error) = store.save(&token) {
                eprintln!("ridealong-desktop: could not save portal restore token: {error}");
            }
        }
        let (width, height) = metadata
            .logical_or_pixel_size()
            .unwrap_or((1920, 1080));
        let stream_id = node_id;
        let fd = portal.open_pipewire_remote().map_err(portal_error_to_driver)?;
        let capture = PipeWireCapture::new(
            fd,
            node_id,
            width.max(1),
            height.max(1),
            Duration::from_secs(5),
        )
        .map_err(|error| {
            DriverError::UnsupportedCapability(format!(
                "Wayland ScreenCast PipeWire capture failed (portal={}, screenCast={}, remoteDesktop={}): {error}",
                capabilities.portal_available, capabilities.screen_cast, capabilities.remote_desktop
            ))
        })?;
        let (capture_width, capture_height) = capture.dimensions();
        let width = if capture_width > 0 {
            capture_width
        } else {
            width
        };
        let height = if capture_height > 0 {
            capture_height
        } else {
            height
        };
        // Mutter creates the virtual keyboard on the first key event and drops
        // that event while creating the device. Tap Shift to warm it up so the
        // first real key reaches the focused application.
        let _ = portal.notify_keyboard_keysym(0xffe1, 1);
        let _ = portal.notify_keyboard_keysym(0xffe1, 0);
        Ok(Self {
            capture,
            portal,
            node_id,
            stream_id,
            width,
            height,
        })
    }

    pub fn frame(&self) -> Result<CapturedFrame, DriverError> {
        self.capture.frame().ok_or_else(|| {
            DriverError::Internal("no ScreenCast frame is available yet".to_string())
        })
    }

    pub fn capture_after(
        &self,
        after_timestamp_ms: u64,
        timeout: Duration,
    ) -> Result<CapturedFrame, DriverError> {
        self.capture
            .wait_for_frame_after(after_timestamp_ms, timeout)
            .ok_or_else(|| {
                DriverError::Internal("no ScreenCast frame is available yet".to_string())
            })
    }

    pub fn pointer_move(&self, x: i32, y: i32) -> Result<(), DriverError> {
        let x = x.clamp(0, self.width.saturating_sub(1) as i32) as f64;
        let y = y.clamp(0, self.height.saturating_sub(1) as i32) as f64;
        self.portal
            .notify_pointer_motion_absolute(self.node_id, x, y)
            .map_err(portal_error_to_driver)?;
        // Mutter does not always pick the surface under the pointer for a
        // single absolute motion from an idle stage, so the app never gets
        // the crossing (enter) event and later presses go nowhere. A second
        // motion to the same point after a short gap makes it re-pick.
        std::thread::sleep(std::time::Duration::from_millis(16));
        self.portal
            .notify_pointer_motion_absolute(self.node_id, x, y)
            .map_err(portal_error_to_driver)
    }

    pub fn pointer_button(&self, button: i32, pressed: bool) -> Result<(), DriverError> {
        self.portal
            .notify_pointer_button(button, if pressed { 1 } else { 0 })
            .map_err(portal_error_to_driver)
    }

    pub fn scroll(&self, delta_x: f64, delta_y: f64) -> Result<(), DriverError> {
        if delta_y != 0.0 {
            let vertical = if delta_y > 0.0 { -1 } else { 1 };
            let steps = scroll_steps(delta_y) as i32;
            self.portal
                .notify_pointer_axis_discrete(0, vertical * steps)
                .map_err(portal_error_to_driver)?;
        }
        if delta_x != 0.0 {
            let horizontal = if delta_x > 0.0 { 1 } else { -1 };
            let steps = scroll_steps(delta_x) as i32;
            self.portal
                .notify_pointer_axis_discrete(1, horizontal * steps)
                .map_err(portal_error_to_driver)?;
        }
        Ok(())
    }

    pub fn keysym(&self, keysym: u32, pressed: bool) -> Result<(), DriverError> {
        self.portal
            .notify_keyboard_keysym(keysym as i32, if pressed { 1 } else { 0 })
            .map_err(portal_error_to_driver)
    }

    pub fn keycode(&self, keycode: u32, pressed: bool) -> Result<(), DriverError> {
        self.portal
            .notify_keyboard_keycode(keycode as i32, if pressed { 1 } else { 0 })
            .map_err(portal_error_to_driver)
    }

    pub fn release_name(&self, name: &str) -> Result<(), DriverError> {
        if let Some(keysym) = held_key_name_to_keysym(name) {
            self.keysym(keysym, false)?;
        }
        Ok(())
    }

    pub fn release_button_name(&self, name: &str) -> Result<(), DriverError> {
        if let Some(button) = button_evdev_from_session_name(name) {
            self.pointer_button(button, false)?;
        }
        Ok(())
    }

    pub fn release_all(&self, releases: &[HeldRelease]) -> (Vec<String>, Vec<String>) {
        let mut released_keys = Vec::new();
        let mut released_buttons = Vec::new();
        for release in releases {
            for (_, name) in &release.keys {
                if let Some(keysym) = held_key_name_to_keysym(name) {
                    let _ = self.portal.notify_keyboard_keysym(keysym as i32, 0);
                }
                released_keys.push(name.clone());
            }
            for (code, name) in &release.buttons {
                if let Some(button) = button_evdev_from_code(*code)
                    .or_else(|| button_evdev_from_session_name(name))
                {
                    let _ = self.portal.notify_pointer_button(button, 0);
                }
                released_buttons.push(name.clone());
            }
        }
        (released_keys, released_buttons)
    }

    pub fn close(&mut self) {
        self.capture.close();
        self.portal.close();
    }
}

fn scroll_steps(delta: f64) -> u32 {
    let magnitude = delta.abs();
    let clicks = if magnitude >= 100.0 {
        (magnitude / 100.0).round()
    } else {
        magnitude.round()
    };
    clicks.clamp(1.0, 20.0) as u32
}

pub struct WaylandBackend {
    capabilities: WaylandCapabilities,
    restore_store: RestoreTokenStore,
    session: Option<WaylandSession>,
    open_error: Option<String>,
}

impl WaylandBackend {
    pub fn new(capabilities: WaylandCapabilities, token_path: PathBuf) -> Self {
        Self {
            capabilities,
            restore_store: RestoreTokenStore::new(token_path),
            session: None,
            open_error: None,
        }
    }

    pub fn capabilities(&self) -> &WaylandCapabilities {
        &self.capabilities
    }

    pub fn open_error(&self) -> Option<&str> {
        self.open_error.as_deref()
    }

    pub fn is_open(&self) -> bool {
        self.session.is_some()
    }

    pub fn has_restore_token(&self) -> bool {
        matches!(self.restore_store.load(), Ok(Some(_)))
    }

    pub fn try_open_if_token_present(&mut self) {
        if self.session.is_some() || !self.has_restore_token() {
            return;
        }
        if let Err(error) = self.ensure_open() {
            self.open_error = Some(error.message().to_string());
        }
    }

    pub fn ensure_open(&mut self) -> Result<&mut WaylandSession, DriverError> {
        if self.session.is_none() {
            match WaylandSession::open(&self.capabilities, &self.restore_store) {
                Ok(session) => {
                    self.session = Some(session);
                    self.open_error = None;
                }
                Err(error) => {
                    self.open_error = Some(error.message().to_string());
                    return Err(error);
                }
            }
        }
        self.session.as_mut().ok_or_else(|| {
            DriverError::Internal("Wayland portal session is not open".to_string())
        })
    }

    pub fn dimensions(&self) -> Option<(u32, u32)> {
        self.session
            .as_ref()
            .map(|session| (session.width, session.height))
    }

    pub fn captured_frame(&mut self) -> Result<CapturedFrame, DriverError> {
        let session = self.ensure_open()?;
        session.frame()
    }

    pub fn captured_frame_after(
        &mut self,
        after_timestamp_ms: u64,
        timeout: Duration,
    ) -> Result<CapturedFrame, DriverError> {
        let session = self.ensure_open()?;
        session.capture_after(after_timestamp_ms, timeout)
    }

    pub fn close(&mut self) {
        if let Some(mut session) = self.session.take() {
            session.close();
        }
    }
}

impl Drop for WaylandBackend {
    fn drop(&mut self) {
        self.close();
    }
}

pub fn encode_rgba_png(
    width: u32,
    height: u32,
    rgba: &[u8],
) -> Result<Vec<u8>, DriverError> {
    let mut output = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut output, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder
            .write_header()
            .map_err(|error| DriverError::Internal(format!("PNG header failed: {error}")))?;
        writer
            .write_image_data(rgba)
            .map_err(|error| DriverError::Internal(format!("PNG encode failed: {error}")))?;
        writer
            .finish()
            .map_err(|error| DriverError::Internal(format!("PNG finish failed: {error}")))?;
    }
    Ok(output)
}

pub fn crop_rgba(
    width: u32,
    height: u32,
    rgba: &[u8],
    region: crate::session::Rect,
) -> Result<(u32, u32, Vec<u8>), DriverError> {
    let x = region.x.max(0) as u32;
    let y = region.y.max(0) as u32;
    if x >= width || y >= height {
        return Err(DriverError::InvalidArgs(
            "capture region is outside the screen".to_string(),
        ));
    }
    let crop_width = region.width.min(width - x);
    let crop_height = region.height.min(height - y);
    if crop_width == 0 || crop_height == 0 {
        return Err(DriverError::InvalidArgs(
            "capture region has zero size".to_string(),
        ));
    }
    let mut output = vec![0u8; (crop_width * crop_height * 4) as usize];
    for row in 0..crop_height as usize {
        let source = ((y as usize + row) * width as usize + x as usize) * 4;
        let destination = row * crop_width as usize * 4;
        output[destination..destination + crop_width as usize * 4]
            .copy_from_slice(&rgba[source..source + crop_width as usize * 4]);
    }
    Ok((crop_width, crop_height, output))
}

#[allow(dead_code)]
fn _format_is_supported(format: FrameFormat) -> bool {
    matches!(
        format,
        FrameFormat::Bgrx | FrameFormat::Bgra | FrameFormat::Rgbx | FrameFormat::Rgba
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn restore_token_path_prefers_config_dir_and_falls_back_to_xdg() {
        let mut env = HashMap::new();
        env.insert("HOME".to_string(), "/home/me".to_string());
        assert_eq!(
            restore_token_path(&env),
            PathBuf::from("/home/me/.config/ridealong/portal-restore-token")
        );
        env.insert("XDG_CONFIG_HOME".to_string(), "/xdg".to_string());
        assert_eq!(
            restore_token_path(&env),
            PathBuf::from("/xdg/ridealong/portal-restore-token")
        );
        env.insert("RIDEALONG_CONFIG_DIR".to_string(), "/cfg/ridealong".to_string());
        assert_eq!(
            restore_token_path(&env),
            PathBuf::from("/cfg/ridealong/portal-restore-token")
        );
        env.insert(
            "RIDEALONG_PORTAL_TOKEN_PATH".to_string(),
            "/override/token".to_string(),
        );
        assert_eq!(restore_token_path(&env), PathBuf::from("/override/token"));
    }

    #[test]
    fn wayland_input_mappings_match_linux_evdev_and_x11_keysyms() {
        assert_eq!(button_name_to_evdev("left"), Some(272));
        assert_eq!(button_name_to_evdev("right"), Some(273));
        assert_eq!(button_name_to_evdev("middle"), Some(274));
        assert_eq!(button_evdev_from_code(1), Some(272));
        assert_eq!(button_evdev_from_code(2), Some(274));
        assert_eq!(button_evdev_from_code(3), Some(273));
        assert_eq!(held_key_name_to_keysym("Return"), Some(0xff0d));
        assert_eq!(held_key_name_to_keysym("Control_L"), Some(0xffe3));
        assert_eq!(held_key_name_to_keysym("a"), Some(0x61));
        assert_ne!(keysym_key_id(0xffe1), keysym_key_id(0xffe3));
        assert_eq!(keysym_key_id(0x61), 0x61);
    }
}
