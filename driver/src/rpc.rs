use std::ffi::c_void;
use std::fs;
use std::io::{self, BufRead, BufReader, Write};
use std::os::unix::io::AsRawFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use serde_json::{json, Map, Value};

use crate::atspi;
use crate::audio;
use crate::capture::{FrameDeltaResult, FrameStreamState};
use crate::evdev;
use crate::input::actions::{execute_batch, parse_batch_actions, BatchAction, BatchContext};
use crate::overlay::mask::{
    normalize_color, OverlayCursor, PresenceAction, PresenceMode, PresenceScene, PresenceState,
    DEFAULT_COLOR,
};
use crate::overlay::wayland::wayland_layer_shell_supported;
use crate::overlay::{parse_annotation_value, OverlayManager};
use crate::panic::{HumanReleaseCallback, PanicController};
use crate::session::{DriverError, HeldRelease, Rect, SessionManager, SnapshotRef};
use crate::wayland;
use crate::wayland::backend::{
    button_name_to_evdev, crop_rgba, encode_rgba_png, keysym_key_id, WaylandBackend,
};
use crate::x11::damage::{compute_dirty_tiles, TileDiff};
use crate::x11::raw_input::RawInputMonitor;
use crate::x11::input::{
    button_code, button_name, char_needs_shift_when_remapped, char_to_keysym,
    char_to_keysym_for_typing, named_key_to_keysym, KEYSYM_ALT_L, KEYSYM_ALT_R,
    KEYSYM_BACKSPACE, KEYSYM_CONTROL_L, KEYSYM_CONTROL_R, KEYSYM_DELETE, KEYSYM_DOWN,
    KEYSYM_END, KEYSYM_ESCAPE, KEYSYM_F1, KEYSYM_HOME, KEYSYM_LEFT, KEYSYM_PAGE_DOWN,
    KEYSYM_PAGE_UP, KEYSYM_RETURN, KEYSYM_RIGHT, KEYSYM_SHIFT_L, KEYSYM_SHIFT_R, KEYSYM_SPACE,
    KEYSYM_SUPER_L, KEYSYM_SUPER_R, KEYSYM_TAB, KEYSYM_UP,
};
use crate::x11::windows::WindowInfo;
use crate::x11::X11Backend;

pub struct ServeOptions {
    pub socket: PathBuf,
    pub display: String,
    pub backend: String,
    pub host_mode: bool,
    pub evdev_monitor: bool,
}

static SERVE_SIGNAL_WRITE_FD: AtomicI32 = AtomicI32::new(-1);

struct SocketCleanup {
    path: PathBuf,
}

impl Drop for SocketCleanup {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

struct SignalPipe {
    read_fd: i32,
    write_fd: i32,
}

impl SignalPipe {
    fn new() -> io::Result<Self> {
        let mut fds = [0i32; 2];
        let result = unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC | libc::O_NONBLOCK) };
        if result != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            read_fd: fds[0],
            write_fd: fds[1],
        })
    }

    fn install_handlers(&self) -> io::Result<()> {
        SERVE_SIGNAL_WRITE_FD.store(self.write_fd, Ordering::SeqCst);
        unsafe {
            let mut action: libc::sigaction = std::mem::zeroed();
            action.sa_sigaction = serve_signal_handler as *const () as usize;
            libc::sigemptyset(&mut action.sa_mask);
            action.sa_flags = 0;
            for signal in [libc::SIGTERM, libc::SIGINT] {
                if libc::sigaction(signal, &action, std::ptr::null_mut()) == -1 {
                    return Err(io::Error::last_os_error());
                }
            }
            if libc::signal(libc::SIGPIPE, libc::SIG_IGN) == libc::SIG_ERR {
                return Err(io::Error::last_os_error());
            }
        }
        Ok(())
    }

    fn drain(&self) {
        let mut buffer = [0u8; 128];
        loop {
            let count = unsafe {
                libc::read(
                    self.read_fd,
                    buffer.as_mut_ptr() as *mut c_void,
                    buffer.len(),
                )
            };
            if count > 0 {
                continue;
            }
            if count == 0 {
                break;
            }
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            break;
        }
    }
}

impl Drop for SignalPipe {
    fn drop(&mut self) {
        SERVE_SIGNAL_WRITE_FD.store(-1, Ordering::SeqCst);
        unsafe {
            libc::close(self.read_fd);
            libc::close(self.write_fd);
        }
    }
}

extern "C" fn serve_signal_handler(_signal: libc::c_int) {
    let write_fd = SERVE_SIGNAL_WRITE_FD.load(Ordering::SeqCst);
    if write_fd >= 0 {
        let byte: u8 = 1;
        unsafe {
            libc::write(write_fd, &byte as *const u8 as *const c_void, 1);
        }
    }
}

struct Shared {
    display: String,
    backend: String,
    host_mode: bool,
    compositor: String,
    sessions: Arc<Mutex<SessionManager>>,
    x11: Mutex<X11Backend>,
    wayland: Option<Mutex<WaylandBackend>>,
    overlay: Mutex<OverlayManager>,
    frame_stream: Mutex<FrameStreamState>,
    panic: Arc<PanicController>,
    input_monitor: Mutex<Value>,
    presence_mode: PresenceMode,
    presence_tx: Option<Sender<PresenceCommand>>,
    shutting_down: AtomicBool,
}

enum PresenceCommand {
    Apply {
        session_id: Option<String>,
        action: PresenceAction,
    },
    Clear,
    ClearSession(String),
    Quit,
}

impl Shared {
    fn enqueue_presence(&self, command: PresenceCommand) -> bool {
        if self.presence_mode == PresenceMode::Off {
            return false;
        }
        match self.presence_tx.as_ref() {
            Some(sender) => sender.send(command).is_ok(),
            None => false,
        }
    }
}


/// How long a Wayland click holds the button. Short enough to feel instant,
/// long enough that toolkits see a real press before the release.
const WAYLAND_CLICK_HOLD_MS: u64 = 40;
fn spawn_presence_worker(shared: Arc<Shared>, receiver: Receiver<PresenceCommand>) {
    crate::overlay::mask::warm_presence_font();
    thread::spawn(move || {
        let mut state = PresenceState::new();
        let mut active_session: Option<String> = None;
        let mut last_scene = PresenceScene::empty();
        loop {
            let now = Instant::now();
            state.tick(now);
            let scene = state.scene(now);
            let mut retry_scene = false;
            if scene != last_scene {
                let applied = {
                    let mut overlay = lock_overlay(&shared);
                    overlay.set_presence_scene(scene.clone())
                };
                if applied.is_ok() {
                    last_scene = scene;
                } else {
                    // Keep last_scene unchanged and retry soon, so a transient
                    // overlay creation/draw failure does not swallow the show.
                    retry_scene = true;
                }
            }
            let deadline = if retry_scene {
                Some(Instant::now() + Duration::from_millis(50))
            } else {
                state.next_deadline(Instant::now())
            };
            let first = match deadline {
                Some(deadline) => {
                    let wait = deadline.saturating_duration_since(Instant::now());
                    if wait.is_zero() {
                        continue;
                    }
                    match receiver.recv_timeout(wait) {
                        Ok(command) => Some(command),
                        Err(RecvTimeoutError::Timeout) => None,
                        Err(RecvTimeoutError::Disconnected) => break,
                    }
                }
                None => match receiver.recv() {
                    Ok(command) => Some(command),
                    Err(_) => break,
                },
            };
            let Some(first) = first else {
                continue;
            };
            let mut commands = vec![first];
            while let Ok(command) = receiver.try_recv() {
                commands.push(command);
            }
            let applied_at = Instant::now();
            let mut quit = false;
            for command in commands {
                match command {
                    PresenceCommand::Apply { session_id, action } => {
                        active_session = session_id;
                        state.trigger(action, applied_at);
                    }
                    PresenceCommand::Clear => {
                        active_session = None;
                        state.clear();
                    }
                    PresenceCommand::ClearSession(session_id) => {
                        if active_session.as_deref() == Some(session_id.as_str()) {
                            active_session = None;
                            state.clear();
                        }
                    }
                    PresenceCommand::Quit => {
                        quit = true;
                    }
                }
            }
            if quit {
                let mut overlay = lock_overlay(&shared);
                let _ = overlay.clear_presence_scene();
                overlay.destroy_all();
                break;
            }
        }
    });
}

fn spawn_overlay_command_listener(shared: Arc<Shared>) {
    thread::spawn(move || {
        let rule = (|| -> Result<zbus::MatchRule, zbus::Error> {
            let builder = zbus::MatchRule::builder().msg_type(zbus::message::Type::Signal);
            let builder = builder.interface("org.ridealong.Overlay")?;
            let builder = builder.member("Command")?;
            let builder = builder.path("/org/ridealong/Overlay")?;
            Ok(builder.build())
        })();
        let Ok(rule) = rule else {
            return;
        };
        let Ok(connection) = zbus::blocking::Connection::session() else {
            return;
        };
        let Ok(iterator) = zbus::blocking::MessageIterator::for_match_rule(rule, &connection, Some(32))
        else {
            return;
        };
        for message in iterator {
            let Ok(message) = message else {
                continue;
            };
            let Ok(command) = message.body().deserialize::<String>() else {
                continue;
            };
            match command.trim().to_ascii_lowercase().as_str() {
                "stop" => {
                    shared.enqueue_presence(PresenceCommand::Clear);
                    let releases = {
                        let mut sessions = lock_sessions(&shared);
                        shared
                            .panic
                            .trigger_panic("overlay_stop".to_string(), &mut sessions)
                    };
                    let _ = shared.release_releases(&releases);
                    let mut overlay = lock_overlay(&shared);
                    overlay.destroy_all();
                }
                "takeover" => {
                    shared.enqueue_presence(PresenceCommand::Clear);
                    let releases = {
                        let mut sessions = lock_sessions(&shared);
                        shared.panic.trigger_human_activity(
                            crate::panic::HumanActivityKind::ButtonPress,
                            "overlay take over button",
                            &mut sessions,
                        )
                    };
                    let _ = shared.release_releases(&releases);
                }
                "handback" => {
                    let releases = {
                        let mut sessions = lock_sessions(&shared);
                        shared.panic.clear(&mut sessions, None, None, true)
                    };
                    let _ = shared.release_releases(&releases);
                }
                _ => {}
            }
        }
    });
}

fn lock_sessions(shared: &Shared) -> MutexGuard<'_, SessionManager> {
    shared
        .sessions
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn lock_x11(shared: &Shared) -> MutexGuard<'_, X11Backend> {
    shared
        .x11
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn lock_overlay(shared: &Shared) -> MutexGuard<'_, OverlayManager> {
    shared
        .overlay
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn lock_wayland(shared: &Shared) -> Result<MutexGuard<'_, WaylandBackend>, DriverError> {
    let Some(wayland) = shared.wayland.as_ref() else {
        return Err(DriverError::UnsupportedCapability(
            "the Wayland backend is not active (select --backend wayland on a Wayland session)"
                .to_string(),
        ));
    };
    Ok(wayland
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()))
}

fn release_backend_input(
    shared: &Shared,
    releases: &[HeldRelease],
) -> (Vec<String>, Vec<String>) {
    if shared.backend == "wayland" {
        if releases.iter().all(HeldRelease::is_empty) {
            return (Vec::new(), Vec::new());
        }
        match lock_wayland(shared) {
            Ok(mut wayland) => match wayland.ensure_open() {
                Ok(session) => session.release_all(releases),
                Err(_) => {
                    let mut keys = Vec::new();
                    let mut buttons = Vec::new();
                    for release in releases {
                        keys.extend(release.keys.iter().map(|(_, name)| name.clone()));
                        buttons.extend(release.buttons.iter().map(|(_, name)| name.clone()));
                    }
                    (keys, buttons)
                }
            },
            Err(_) => (Vec::new(), Vec::new()),
        }
    } else {
        let mut x11 = lock_x11(shared);
        let result = if releases.iter().all(HeldRelease::is_empty) {
            (Vec::new(), Vec::new())
        } else {
            perform_releases(&mut x11, releases)
        };
        let _ = x11.restore_remapped_keycodes();
        result
    }
}

fn wayland_available() -> bool {
    let env = wayland::current_env();
    let session_type = env
        .get("XDG_SESSION_TYPE")
        .map(|value| value.trim().to_ascii_lowercase())
        .unwrap_or_default();
    session_type == "wayland"
        || env
            .get("WAYLAND_DISPLAY")
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false)
        || env
            .get("WAYLAND_SOCKET")
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false)
        || env
            .get("SWAYSOCK")
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false)
        || env
            .get("HYPRLAND_INSTANCE_SIGNATURE")
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false)
}

fn lock_frame_stream(shared: &Shared) -> MutexGuard<'_, FrameStreamState> {
    shared
        .frame_stream
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Shared {
    fn ensure_lease(
        &self,
        sessions: &SessionManager,
        session_id: &str,
        token: Option<&str>,
    ) -> Result<(), DriverError> {
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err(DriverError::ControlLocked(
                "driver is shutting down".to_string(),
            ));
        }
        if self.panic.is_panic_active() {
            let reason = self
                .panic
                .snapshot()
                .get("panicReason")
                .and_then(Value::as_str)
                .unwrap_or("panic active")
                .to_string();
            return Err(DriverError::ControlLocked(format!(
                "synthetic input is locked: panic active ({reason}); explicit resume required"
            )));
        }
        if self.panic.is_human_active() {
            let reason = self
                .panic
                .snapshot()
                .get("humanReason")
                .and_then(Value::as_str)
                .unwrap_or("human input priority")
                .to_string();
            return Err(DriverError::ControlLocked(format!(
                "synthetic input is locked: human input priority ({reason}); explicit resume required"
            )));
        }
        sessions.check_lease(session_id, token)
    }

    fn tick_watchdogs(&self) {
        if self.shutting_down.load(Ordering::SeqCst) {
            return;
        }
        let now = Instant::now();
        let releases = {
            let mut sessions = lock_sessions(self);
            sessions.drain_expired(now)
        };
        if !releases.is_empty() {
            let _ = release_backend_input(self, &releases);
        }
        let mut overlay = lock_overlay(self);
        overlay.service_events();
        let _ = overlay.prune_expired(now);
    }

    fn release_all_held(&self) -> (Vec<String>, Vec<String>) {
        let releases = {
            let mut sessions = lock_sessions(self);
            sessions.drain_all_input()
        };
        release_backend_input(self, &releases)
    }

    fn release_releases(&self, releases: &[HeldRelease]) -> (Vec<String>, Vec<String>) {
        release_backend_input(self, releases)
    }
}

fn lock_input_monitor(shared: &Shared) -> Value {
    shared
        .input_monitor
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

fn perform_releases(
    x11: &mut X11Backend,
    releases: &[HeldRelease],
) -> (Vec<String>, Vec<String>) {
    let mut released_keys = Vec::new();
    let mut released_buttons = Vec::new();
    for release in releases {
        for (code, name) in &release.keys {
            let _ = x11.key_release(*code);
            released_keys.push(name.clone());
        }
        for (code, name) in &release.buttons {
            let _ = x11.button_release(*code);
            released_buttons.push(name.clone());
        }
    }
    let _ = x11.sync();
    (released_keys, released_buttons)
}

fn platform_backend_mismatch(backend: &str) -> String {
    let current_os = std::env::consts::OS;
    let current_arch = std::env::consts::ARCH;
    let target_os = if backend == "macos" { "macos" } else { "windows" };
    if current_os != target_os {
        format!(
            "platform mismatch: backend '{backend}' is not available on {current_os}/{current_arch} (capability unavailable); select --backend auto, x11 or wayland on this host"
        )
    } else {
        format!(
            "platform mismatch: backend '{backend}' native serve loop is not enabled in this host build (capability unavailable); select --backend auto, x11 or wayland"
        )
    }
}

pub fn run(options: ServeOptions) -> Result<i32, String> {
    let env = wayland::current_env();
    let requested_backend = match options.backend.as_str() {
        "auto" => {
            if wayland_available() {
                "wayland"
            } else {
                "x11"
            }
        }
        "x11" => "x11",
        "macos" => return Err(platform_backend_mismatch("macos")),
        "windows" => return Err(platform_backend_mismatch("windows")),
        "wayland" => "wayland",
        other => {
            return Err(format!(
                "unsupported backend '{other}' (expected 'auto', 'x11', 'wayland', 'macos' or 'windows')"
            ))
        }
    };
    let mut wayland_probe = None;
    let backend = if requested_backend == "wayland" {
        if !wayland::display_available(&env) {
            return Err(
                "Wayland backend unavailable: WAYLAND_DISPLAY/WAYLAND_SOCKET is not set; run inside a Wayland session or select --backend x11".to_string(),
            );
        }
        let probe = wayland::portal::probe_portal();
        let capabilities = wayland::detect_capabilities_from(&env, &probe);
        if !capabilities.portal_available
            || !capabilities.screen_cast
            || !capabilities.remote_desktop
        {
            return Err(format!(
                "Wayland backend unavailable: xdg-desktop-portal ScreenCast and RemoteDesktop are required (portalAvailable={}, screenCast={}, remoteDesktop={}, compositor={}, windowBridge={}, error={}); install/enable xdg-desktop-portal with ScreenCast and RemoteDesktop support and make sure xdg-desktop-portal-gnome is running (remediation: flatpak/session portal), or select --backend x11",
                capabilities.portal_available,
                capabilities.screen_cast,
                capabilities.remote_desktop,
                capabilities.compositor,
                capabilities.window_bridge,
                capabilities.portal_error.as_deref().unwrap_or("portal interfaces missing")
            ));
        }
        wayland_probe = Some(probe);
        "wayland".to_string()
    } else {
        "x11".to_string()
    };
    let compositor = if backend == "wayland" {
        let detected = wayland::detect_wayland_compositor(&env);
        if detected == "unknown" {
            "wayland".to_string()
        } else {
            detected
        }
    } else if wayland::display_available(&env) {
        let detected = wayland::detect_wayland_compositor(&env);
        if detected == "unknown" {
            "x11".to_string()
        } else {
            detected
        }
    } else {
        "x11".to_string()
    };

    let x11 = X11Backend::connect(&options.display).map_err(|error| {
        if backend == "wayland" {
            format!(
                "Wayland portal is available (compositor={compositor}), but the XWayland display '{}' could not be opened: {error}",
                options.display
            )
        } else {
            error
        }
    })?;
    let presence_mode = PresenceMode::from_value(
        std::env::var("RIDEALONG_PRESENCE").ok().as_deref(),
        options.host_mode,
    );
    let wayland_backend = if backend == "wayland" {
        let probe = wayland_probe
            .clone()
            .unwrap_or_else(wayland::portal::probe_portal);
        let capabilities = wayland::detect_capabilities_from(&env, &probe);
        let token_path = wayland::backend::restore_token_path(&env);
        let mut backend_state = WaylandBackend::new(capabilities, token_path);
        backend_state.try_open_if_token_present();
        if let Some(error) = backend_state.open_error() {
            eprintln!("ridealong-desktop: Wayland portal session: {error}");
        }
        Some(Mutex::new(backend_state))
    } else {
        None
    };
    let (presence_tx, presence_rx) = if presence_mode == PresenceMode::Off {
        (None, None)
    } else {
        let (tx, rx) = mpsc::channel();
        (Some(tx), Some(rx))
    };
    let shared = Arc::new(Shared {
        display: options.display.clone(),
        backend: backend.clone(),
        host_mode: options.host_mode,
        compositor,
        sessions: Arc::new(Mutex::new(SessionManager::new())),
        x11: Mutex::new(x11),
        wayland: wayland_backend,
        overlay: Mutex::new(OverlayManager::new(&options.display, &backend)),
        frame_stream: Mutex::new(FrameStreamState::new()),
        panic: Arc::new(PanicController::new()),
        input_monitor: Mutex::new(json!({
            "enabled": false,
            "mode": "none",
            "deviceCount": 0,
            "error": null
        })),
        presence_mode,
        presence_tx,
        shutting_down: AtomicBool::new(false),
    });
    if let Some(receiver) = presence_rx {
        spawn_presence_worker(Arc::clone(&shared), receiver);
    }
    if backend == "wayland" {
        spawn_overlay_command_listener(Arc::clone(&shared));
    }

    let release_callback: HumanReleaseCallback = {
        let shared = Arc::clone(&shared);
        Arc::new(move |releases: &[HeldRelease]| {
            let _ = shared.release_releases(releases);
        })
    };

    let mut monitor_modes: Vec<&'static str> = Vec::new();
    let mut monitor_errors: Vec<String> = Vec::new();
    let mut monitor_device_count: usize = 0usize;
    let mut evdev_handle: Option<evdev::EvdevMonitor> = None;
    let mut raw_input_handle: Option<RawInputMonitor> = None;

    let want_evdev = options.evdev_monitor || (options.host_mode && backend == "wayland");
    if want_evdev {
        match evdev::EvdevMonitor::start(
            Path::new("/dev/input"),
            Path::new("/sys"),
            None,
            Arc::clone(&shared.panic),
            Arc::clone(&shared.sessions),
            Arc::clone(&release_callback),
        ) {
            Ok(monitor) => {
                monitor_device_count = monitor.devices().len();
                if monitor_device_count == 0 {
                    let access = evdev::check_evdev_access(Path::new("/dev/input"));
                    monitor_errors.push(if access.remediation.is_empty() {
                        "no readable physical /dev/input/event* devices; physical human priority and double-Esc are unavailable on this session (viewer Stop still works)".to_string()
                    } else {
                        format!(
                            "{} Physical human priority and double-Esc are unavailable on this session (viewer Stop still works).",
                            access.remediation
                        )
                    });
                } else {
                    monitor_modes.push("evdev");
                    evdev_handle = Some(monitor);
                }
            }
            Err(error) => {
                let access = evdev::check_evdev_access(Path::new("/dev/input"));
                if access.remediation.is_empty() {
                    monitor_errors.push(format!(
                        "evdev monitor failed: {error}; physical human priority and double-Esc are unavailable (viewer Stop still works)"
                    ));
                } else {
                    monitor_errors.push(format!(
                        "evdev monitor failed: {error}; {}. Physical human priority and double-Esc are unavailable (viewer Stop still works)",
                        access.remediation
                    ));
                }
            }
        }
    }

    if options.host_mode && backend != "wayland" {
        let injections = {
            let x11 = lock_x11(&shared);
            x11.injection_tracker()
        };
        match RawInputMonitor::start(
            &options.display,
            injections,
            Arc::clone(&shared.panic),
            Arc::clone(&shared.sessions),
            Arc::clone(&release_callback),
        ) {
            Ok(monitor) => {
                monitor_modes.push("xinput2");
                raw_input_handle = Some(monitor);
            }
            Err(error) => monitor_errors.push(error),
        }
    }

    {
        let mut input_monitor = shared
            .input_monitor
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *input_monitor = json!({
            "enabled": !monitor_modes.is_empty(),
            "mode": if monitor_modes.is_empty() {
                "none".to_string()
            } else {
                monitor_modes.join("+")
            },
            "deviceCount": monitor_device_count,
            "error": if monitor_errors.is_empty() {
                Value::Null
            } else {
                Value::String(monitor_errors.join("; "))
            }
        });
    }

    let listener = setup_listener(&options.socket)
        .map_err(|error| format!("failed to bind desktop socket {}: {error}", options.socket.display()))?;
    let _socket_cleanup = SocketCleanup {
        path: options.socket.clone(),
    };
    let pipe = SignalPipe::new().map_err(|error| format!("failed to create signal pipe: {error}"))?;
    pipe.install_handlers()
        .map_err(|error| format!("failed to install signal handlers: {error}"))?;

    loop {
        shared.tick_watchdogs();
        let mut pollfds = [
            libc::pollfd {
                fd: listener.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            },
            libc::pollfd {
                fd: pipe.read_fd,
                events: libc::POLLIN,
                revents: 0,
            },
        ];
        let ready = unsafe { libc::poll(pollfds.as_mut_ptr(), pollfds.len() as libc::nfds_t, 100) };
        if ready < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            eprintln!("ridealong-desktop serve: poll failed: {error}");
            break;
        }
        if pollfds[1].revents != 0 {
            pipe.drain();
            break;
        }
        if ready > 0 && pollfds[0].revents & (libc::POLLIN | libc::POLLERR | libc::POLLHUP) != 0 {
            loop {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let shared = Arc::clone(&shared);
                        thread::spawn(move || handle_client(stream, shared));
                    }
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    Err(error) => {
                        eprintln!("ridealong-desktop serve: accept failed: {error}");
                        break;
                    }
                }
            }
        }
    }

    shared.shutting_down.store(true, Ordering::SeqCst);
    drop(evdev_handle);
    drop(raw_input_handle);
    shared.enqueue_presence(PresenceCommand::Quit);
    {
        let mut overlay = lock_overlay(&shared);
        overlay.destroy_all();
    }
    let _ = shared.release_all_held();
    if let Ok(mut wayland) = lock_wayland(&shared) {
        wayland.close();
    }
    drop(listener);
    Ok(0)
}

fn setup_listener(path: &Path) -> io::Result<UnixListener> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    match fs::remove_file(path) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let listener = UnixListener::bind(path)?;
    listener.set_nonblocking(true)?;
    Ok(listener)
}

fn handle_client(stream: UnixStream, shared: Arc<Shared>) {
    let reader_stream = match stream.try_clone() {
        Ok(stream) => stream,
        Err(_) => return,
    };
    let mut reader = BufReader::new(reader_stream);
    let mut writer = stream;
    let mut line = Vec::new();
    loop {
        line.clear();
        match reader.read_until(b'\n', &mut line) {
            Ok(0) => break,
            Ok(_) => {
                let text = String::from_utf8_lossy(&line);
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Some(response) = handle_json_line(&shared, trimmed) else {
                    continue;
                };
                if writer.write_all(response.as_bytes()).is_err()
                    || writer.write_all(b"\n").is_err()
                    || writer.flush().is_err()
                {
                    break;
                }
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
}

fn handle_json_line(shared: &Shared, line: &str) -> Option<String> {
    let value: Value = match serde_json::from_str(line) {
        Ok(value) => value,
        Err(error) => {
            return Some(error_json(
                Value::Null,
                -32700,
                format!("parse error: {error}"),
                "invalid_args",
            ));
        }
    };
    if !value.is_object() {
        return Some(error_json(
            Value::Null,
            -32600,
            "invalid request: expected a JSON object",
            "invalid_args",
        ));
    }
    let id = value.get("id").cloned();
    let id_for_response = id.clone().unwrap_or(Value::Null);
    let jsonrpc_ok = value.get("jsonrpc").and_then(Value::as_str) == Some("2.0");
    if !jsonrpc_ok {
        return if id.is_none() {
            Some(error_json(
                Value::Null,
                -32600,
                "invalid request: jsonrpc must be \"2.0\"",
                "invalid_args",
            ))
        } else {
            Some(error_json(
                id_for_response,
                -32600,
                "invalid request: jsonrpc must be \"2.0\"",
                "invalid_args",
            ))
        };
    }
    let Some(method) = value.get("method").and_then(Value::as_str) else {
        return Some(error_json(
            id_for_response,
            -32600,
            "invalid request: missing method",
            "invalid_args",
        ));
    };
    let params = match value.get("params") {
        None | Some(Value::Null) => Map::new(),
        Some(Value::Object(map)) => map.clone(),
        Some(_) => {
            return Some(error_json(
                id_for_response,
                -32602,
                "invalid params: expected an object",
                "invalid_args",
            ));
        }
    };

    let result = dispatch_method(shared, method, &params);
    id.as_ref()?;
    Some(match result {
        Ok(result) => json!({"jsonrpc": "2.0", "id": id_for_response, "result": result}).to_string(),
        Err(error) => error_json(
            id_for_response,
            error.code(),
            error.message(),
            error.machine_code(),
        ),
    })
}

enum RpcError {
    Driver(DriverError),
    MethodNotFound(String),
}

impl From<DriverError> for RpcError {
    fn from(error: DriverError) -> Self {
        RpcError::Driver(error)
    }
}

impl RpcError {
    fn code(&self) -> i32 {
        match self {
            RpcError::Driver(error) => error.rpc_code(),
            RpcError::MethodNotFound(_) => -32601,
        }
    }

    fn machine_code(&self) -> &'static str {
        match self {
            RpcError::Driver(error) => error.machine_code(),
            RpcError::MethodNotFound(_) => "unsupported_capability",
        }
    }

    fn message(&self) -> String {
        match self {
            RpcError::Driver(error) => error.message().to_string(),
            RpcError::MethodNotFound(message) => message.clone(),
        }
    }
}

fn error_json(id: Value, code: i32, message: impl Into<String>, machine_code: &str) -> String {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message.into(),
            "data": {"code": machine_code}
        }
    })
    .to_string()
}

fn dispatch_method(shared: &Shared, method: &str, params: &Map<String, Value>) -> Result<Value, RpcError> {
    let result = match method {
        "capabilities" => method_capabilities(shared),
        "screenshot" => method_screenshot(shared, params),
        "windows" => method_windows(shared, params),
        "focus_window" => method_focus_window(shared, params),
        "close_window" => method_close_window(shared, params),
        "snapshot" => method_snapshot(shared, params),
        "click" => method_click(shared, params),
        "move" => method_move(shared, params),
        "drag" => method_drag(shared, params),
        "scroll" => method_scroll(shared, params),
        "type_text" => method_type_text(shared, params),
        "key" => method_key(shared, params),
        "clipboard_get" => method_clipboard_get(shared, params),
        "clipboard_set" => method_clipboard_set(shared, params),
        "clipboard_restore" => method_clipboard_restore(shared, params),
        "release_input" => method_release_input(shared, params),
        "lease_set" => method_lease_set(shared, params),
        "lease_revoke" => method_lease_revoke(shared, params),
        "session_cleanup" => method_session_cleanup(shared, params),
        "panic" => method_panic(shared, params),
        "human_status" => method_human_status(shared),
        "clear_human_active" => method_clear_human_active(shared, params),
        "events_poll" => method_events_poll(shared, params),
        "overlay_annotate" => method_overlay_annotate(shared, params),
        "overlay_clear" => method_overlay_clear(shared, params),
        "overlay_cursor" => method_overlay_cursor(shared, params),
        "overlay_status" => method_overlay_status(shared, params),
        "overlay_presence" => method_overlay_presence(shared, params),
        "overlay_bar" => method_overlay_bar(shared, params),
        "frame_delta" => method_frame_delta(shared, params),
        "wait_for_change" => method_wait_for_change(shared, params),
        "actions_batch" => method_actions_batch(shared, params),
        "audio_status" => method_audio_status(shared, params),
        other => {
            return Err(RpcError::MethodNotFound(format!(
                "unknown method '{other}'"
            )))
        }
    };
    result.map_err(RpcError::from)
}

fn invalid_args(message: impl Into<String>) -> DriverError {
    DriverError::InvalidArgs(message.into())
}

fn req_string(params: &Map<String, Value>, name: &str) -> Result<String, DriverError> {
    match params.get(name) {
        Some(Value::String(value)) => Ok(value.clone()),
        None => Err(invalid_args(format!("missing required string parameter '{name}'"))),
        Some(_) => Err(invalid_args(format!("parameter '{name}' must be a string"))),
    }
}

fn req_nonempty_string(params: &Map<String, Value>, name: &str) -> Result<String, DriverError> {
    let value = req_string(params, name)?;
    if value.is_empty() {
        return Err(invalid_args(format!(
            "parameter '{name}' must be a non-empty string"
        )));
    }
    Ok(value)
}

fn opt_string(params: &Map<String, Value>, name: &str) -> Result<Option<String>, DriverError> {
    match params.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(invalid_args(format!("parameter '{name}' must be a string"))),
    }
}

fn req_session(params: &Map<String, Value>) -> Result<String, DriverError> {
    req_nonempty_string(params, "sessionId")
}

fn value_as_i64(value: &Value) -> Option<i64> {
    value
        .as_i64()
        .or_else(|| value.as_u64().map(|number| number.min(i64::MAX as u64) as i64))
}

fn value_as_f64(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.is_finite())
}

fn req_i32(params: &Map<String, Value>, name: &str) -> Result<i32, DriverError> {
    let Some(value) = params.get(name) else {
        return Err(invalid_args(format!(
            "missing required numeric parameter '{name}'"
        )));
    };
    let number = if let Some(integer) = value_as_i64(value) {
        integer as f64
    } else if let Some(float) = value_as_f64(value) {
        float
    } else {
        return Err(invalid_args(format!(
            "parameter '{name}' must be a number"
        )));
    };
    if number < i32::MIN as f64 || number > i32::MAX as f64 {
        return Err(invalid_args(format!(
            "parameter '{name}' is out of range"
        )));
    }
    Ok(number.round() as i32)
}

fn opt_i32(params: &Map<String, Value>, name: &str) -> Result<Option<i32>, DriverError> {
    match params.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(_) => req_i32(params, name).map(Some),
    }
}

fn req_u32(params: &Map<String, Value>, name: &str) -> Result<u32, DriverError> {
    let Some(value) = params.get(name) else {
        return Err(invalid_args(format!(
            "missing required unsigned integer parameter '{name}'"
        )));
    };
    let Some(integer) = value_as_i64(value) else {
        return Err(invalid_args(format!(
            "parameter '{name}' must be an unsigned integer"
        )));
    };
    if integer < 0 || integer > u32::MAX as i64 {
        return Err(invalid_args(format!(
            "parameter '{name}' is out of range"
        )));
    }
    Ok(integer as u32)
}

fn opt_u32(params: &Map<String, Value>, name: &str) -> Result<Option<u32>, DriverError> {
    match params.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(_) => req_u32(params, name).map(Some),
    }
}

fn parse_window_id_string(text: &str) -> Option<u32> {
    let trimmed = text.trim();
    if let Some(hex) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        u32::from_str_radix(hex, 16).ok()
    } else {
        trimmed.parse::<u32>().ok()
    }
}

fn parse_window_id_value(value: &Value) -> Option<u32> {
    match value {
        Value::Number(_) => value_as_i64(value).and_then(|integer| {
            if (0..=u32::MAX as i64).contains(&integer) {
                Some(integer as u32)
            } else {
                None
            }
        }),
        Value::String(text) => parse_window_id_string(text),
        _ => None,
    }
}

fn req_window_id(params: &Map<String, Value>, name: &str) -> Result<u32, DriverError> {
    let Some(value) = params.get(name) else {
        return Err(invalid_args(format!(
            "missing required window id parameter '{name}'"
        )));
    };
    parse_window_id_value(value)
        .ok_or_else(|| invalid_args(format!("parameter '{name}' must be a window id (integer or hex string)")))
}

fn opt_window_id(params: &Map<String, Value>, name: &str) -> Result<Option<u32>, DriverError> {
    match params.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(_) => req_window_id(params, name).map(Some),
    }
}

fn opt_window_id_array(
    params: &Map<String, Value>,
    name: &str,
) -> Result<Option<Vec<u32>>, DriverError> {
    match params.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(values)) => {
            let mut result = Vec::with_capacity(values.len());
            for value in values {
                let Some(window_id) = parse_window_id_value(value) else {
                    return Err(invalid_args(format!(
                        "parameter '{name}' must be an array of window ids"
                    )));
                };
                result.push(window_id);
            }
            Ok(Some(result))
        }
        Some(_) => Err(invalid_args(format!(
            "parameter '{name}' must be an array of window ids"
        ))),
    }
}

fn parse_region(params: &Map<String, Value>) -> Result<Option<Rect>, DriverError> {
    let Some(value) = params.get("region") else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let Some(object) = value.as_object() else {
        return Err(invalid_args("parameter 'region' must be an object"));
    };
    let x = req_i32(object, "x")?;
    let y = req_i32(object, "y")?;
    let width = req_u32(object, "width")?;
    let height = req_u32(object, "height")?;
    if width == 0 || height == 0 {
        return Err(invalid_args("region width and height must be positive"));
    }
    Ok(Some(Rect {
        x,
        y,
        width,
        height,
    }))
}

fn opt_bool(
    params: &Map<String, Value>,
    name: &str,
    default: bool,
) -> Result<bool, DriverError> {
    match params.get(name) {
        None | Some(Value::Null) => Ok(default),
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err(invalid_args(format!(
            "parameter '{name}' must be a boolean"
        ))),
    }
}

fn opt_bool_value(
    params: &Map<String, Value>,
    name: &str,
) -> Result<Option<bool>, DriverError> {
    match params.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(invalid_args(format!(
            "parameter '{name}' must be a boolean"
        ))),
    }
}

fn req_f64(params: &Map<String, Value>, name: &str) -> Result<f64, DriverError> {
    let Some(value) = params.get(name) else {
        return Err(invalid_args(format!(
            "missing required numeric parameter '{name}'"
        )));
    };
    value_as_f64(value)
        .ok_or_else(|| invalid_args(format!("parameter '{name}' must be a finite number")))
}

fn opt_f64(params: &Map<String, Value>, name: &str) -> Result<Option<f64>, DriverError> {
    match params.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(_) => req_f64(params, name).map(Some),
    }
}

fn opt_string_array(
    params: &Map<String, Value>,
    name: &str,
) -> Result<Option<Vec<String>>, DriverError> {
    match params.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(values)) => {
            let mut result = Vec::with_capacity(values.len());
            for value in values {
                let Some(text) = value.as_str() else {
                    return Err(invalid_args(format!(
                        "parameter '{name}' must be an array of strings"
                    )));
                };
                result.push(text.to_string());
            }
            Ok(Some(result))
        }
        Some(_) => Err(invalid_args(format!(
            "parameter '{name}' must be an array of strings"
        ))),
    }
}

fn opt_i32_array(
    params: &Map<String, Value>,
    name: &str,
) -> Result<Option<Vec<i32>>, DriverError> {
    match params.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(values)) => {
            let mut result = Vec::with_capacity(values.len());
            for value in values {
                let Some(integer) = value_as_i64(value) else {
                    return Err(invalid_args(format!(
                        "parameter '{name}' must be an array of integers"
                    )));
                };
                if integer < i32::MIN as i64 || integer > i32::MAX as i64 {
                    return Err(invalid_args(format!(
                        "parameter '{name}' is out of range"
                    )));
                }
                result.push(integer as i32);
            }
            Ok(Some(result))
        }
        Some(_) => Err(invalid_args(format!(
            "parameter '{name}' must be an array of integers"
        ))),
    }
}

const LINUX_CONTAINMENT_HOST: &str = "systemd_user_slice_cgroup_kill";
const LINUX_CONTAINMENT_CONTAINER: &str = "container_init_subreaper_process_group";
const LINUX_HOST_CONTAINMENT_LIMITATION: &str =
    "Linux containment requires a systemd user session and cgroup v2 for cgroup.kill; --unsafe-no-systemd degrades to process groups without cgroup.kill.";
const LINUX_CONTAINER_CONTAINMENT_LIMITATION: &str =
    "Linux container containment uses the PID 1 init subreaper and per-session process group kill instead of systemd slices or cgroup.kill.";

fn env_flag_enabled(value: Option<&str>) -> bool {
    matches!(
        value.map(|value| value.trim().to_ascii_lowercase()).as_deref(),
        Some("1" | "true" | "yes" | "on")
    )
}

fn select_linux_containment(
    host_mode: bool,
    container_env: Option<&str>,
    dockerenv_present: bool,
    init_sock_env: Option<&str>,
    init_sock_present: bool,
) -> &'static str {
    if host_mode {
        return LINUX_CONTAINMENT_HOST;
    }
    let init_sock_configured = init_sock_env
        .map(|value| !value.trim().is_empty())
        .unwrap_or(false);
    if env_flag_enabled(container_env)
        || dockerenv_present
        || init_sock_configured
        || init_sock_present
    {
        LINUX_CONTAINMENT_CONTAINER
    } else {
        LINUX_CONTAINMENT_HOST
    }
}

fn linux_containment(host_mode: bool) -> &'static str {
    let container_env = std::env::var("RIDEALONG_CONTAINER").ok();
    let init_sock_env = std::env::var("RIDEALONG_INIT_SOCK").ok();
    let dockerenv_present = Path::new("/.dockerenv").exists();
    let init_sock_present = Path::new("/tmp/ridealong/init.sock").exists();
    select_linux_containment(
        host_mode,
        container_env.as_deref(),
        dockerenv_present,
        init_sock_env.as_deref(),
        init_sock_present,
    )
}

fn platform_capabilities_json(host_mode: bool) -> Value {
    match std::env::consts::OS {
        "macos" => crate::macos::platform_capabilities(),
        "windows" => crate::windows::platform_capabilities(),
        _ => {
            let containment = linux_containment(host_mode);
            let containment_limitation = if containment == LINUX_CONTAINMENT_CONTAINER {
                LINUX_CONTAINER_CONTAINMENT_LIMITATION
            } else {
                LINUX_HOST_CONTAINMENT_LIMITATION
            };
            json!({
                "os": std::env::consts::OS,
                "arch": std::env::consts::ARCH,
                "containment": containment,
                "limitations": [
                    containment_limitation,
                    "Wayland capture and input require xdg-desktop-portal ScreenCast and RemoteDesktop."
                ]
            })
        }
    }
}

fn method_capabilities(shared: &Shared) -> Result<Value, DriverError> {
    let (width, height, xtest, xshm, xshape) = {
        let mut x11 = lock_x11(shared);
        let (x11_width, x11_height) = x11.screen_size()?;
        (
            x11_width,
            x11_height,
            x11.has_xtest(),
            x11.has_xshm(),
            x11.has_shape(),
        )
    };
    let atspi_available = atspi::is_available();
    let audio_status = audio::AudioStatus::probe();
    let status = shared.panic.snapshot();
    let platform_capabilities = platform_capabilities_json(shared.host_mode);
    if shared.backend == "wayland" {
        let (wayland_width, wayland_height, wayland_caps, open_error, extension_installed) = {
            let wayland = lock_wayland(shared)?;
            let dims = wayland.dimensions();
            (
                dims.map(|(w, _)| w).unwrap_or(width),
                dims.map(|(_, h)| h).unwrap_or(height),
                wayland.capabilities().clone(),
                wayland.open_error().map(str::to_string),
                crate::overlay::wayland::gnome_extension_installed(),
            )
        };
        let overlay_available = wayland_layer_shell_supported(&shared.compositor);
        let presence_rendering = if overlay_available {
            if extension_installed {
                "gnome-shell-extension"
            } else {
                "layer-shell"
            }
        } else {
            "none"
        };
        let input_monitor = lock_input_monitor(shared);
        let mut remediation: Vec<String> = Vec::new();
        if let Some(error) = open_error {
            remediation.push(format!(
                "Wayland portal restore failed: {error}. Approve the ScreenCast/RemoteDesktop prompt on the desktop, or seed a saved restore token at the configured portal restore-token path."
            ));
        }
        if !overlay_available {
            if shared.compositor == "gnome" {
                remediation.push(format!(
                    "GNOME Wayland has no zwlr_layer_shell_v1; install and enable the optional GNOME Shell extension from driver/src/overlay/gnome (uuid {}) so annotations, the control bar and presence render. Without it overlay/presence degrade to no visible indicator and actions still work.",
                    crate::overlay::wayland::GNOME_EXTENSION_UUID
                ));
            } else {
                remediation.push(format!(
                    "The {} compositor window/overlay bridge is not implemented in this build; annotations and presence degrade to no visible indicator.",
                    shared.compositor
                ));
            }
        }
        let monitor_enabled = input_monitor
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !monitor_enabled {
            let detail = input_monitor
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("no readable physical /dev/input/event* devices");
            remediation.push(format!(
                "Human input priority uses evdev and is unavailable: {detail} Viewer Stop and /api/panic still halt input; double-Esc requires /dev/input access."
            ));
        }
        if !wayland_caps.remote_desktop {
            remediation.push(
                "xdg-desktop-portal RemoteDesktop is required for keyboard and pointer input on Wayland."
                    .to_string(),
            );
        }
        if remediation.is_empty() {
            remediation.push("No missing Wayland capabilities were detected.".to_string());
        }
        return Ok(json!({
            "backend": "wayland",
            "display": shared.display,
            "width": wayland_width,
            "height": wayland_height,
            "capture": "portal_screencast_pipewire",
            "captureBackend": "pipewire",
            "input": "portal_remote_desktop_notify",
            "inputBackend": "portal_remote_desktop_notify",
            "eisAvailable": wayland_caps.connect_to_eis,
            "windows": "atspi",
            "windowBridge": wayland_caps.window_bridge,
            "overlay": overlay_available,
            "overlayBackend": presence_rendering,
            "presence": shared.presence_mode.as_str(),
            "presenceRendering": presence_rendering,
            "atspi": atspi_available,
            "xtest": xtest,
            "xshm": xshm,
            "frameDelta": true,
            "actionsBatch": true,
            "audio": audio_status.available,
            "hostMode": shared.host_mode,
            "humanActive": status.get("humanActive").cloned().unwrap_or(Value::Bool(false)),
            "panicActive": status.get("panicActive").cloned().unwrap_or(Value::Bool(false)),
            "inputMonitor": input_monitor,
            "compositor": shared.compositor,
            "keeper": true,
            "portalAvailable": wayland_caps.portal_available,
            "screenCast": wayland_caps.screen_cast,
            "remoteDesktop": wayland_caps.remote_desktop,
            "connectToEis": wayland_caps.connect_to_eis,
            "screencopyFallback": wayland_caps.screencopy_fallback,
            "wayland": wayland_caps,
            "waylandCapabilities": wayland_caps,
            "remediation": remediation,
            "platform_capabilities": platform_capabilities,
            "platformCapabilities": platform_capabilities_json(shared.host_mode),
        }));
    }
    let overlay_available = xshape;
    let remediation: Vec<String> = Vec::new();
    Ok(json!({
        "backend": shared.backend,
        "display": shared.display,
        "width": width,
        "height": height,
        "capture": "x11_shm",
        "captureBackend": "x11",
        "input": "x11_xtest",
        "windows": "x11",
        "atspi": atspi_available,
        "xtest": xtest,
        "xshm": xshm,
        "overlay": overlay_available,
        "presence": shared.presence_mode.as_str(),
        "presenceRendering": if overlay_available { "x11-overlay" } else { "none" },
        "frameDelta": true,
        "actionsBatch": true,
        "audio": audio_status.available,
        "hostMode": shared.host_mode,
        "humanActive": status.get("humanActive").cloned().unwrap_or(Value::Bool(false)),
        "panicActive": status.get("panicActive").cloned().unwrap_or(Value::Bool(false)),
        "inputMonitor": lock_input_monitor(shared),
        "compositor": shared.compositor,
        "keeper": true,
        "remediation": remediation,
        "platform_capabilities": platform_capabilities,
        "platformCapabilities": platform_capabilities_json(shared.host_mode),
    }))
}

fn epoch_millis_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

fn is_gnome_compositor(compositor: &str) -> bool {
    let lower = compositor.trim().to_ascii_lowercase();
    lower.contains("gnome") || lower.contains("mutter") || lower.contains("ubuntu")
}

fn wait_for_wayland_overlay_ack(expected_generation: u64, timeout: Duration) -> bool {
    let Some(path) = crate::overlay::wayland::overlay_state_ack_path() else {
        return false;
    };
    let deadline = Instant::now() + timeout;
    loop {
        if let Ok(text) = std::fs::read_to_string(&path) {
            if let Ok(value) = serde_json::from_str::<Value>(&text) {
                let generation = value
                    .get("generation")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let capture_hidden = value
                    .get("captureHidden")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if generation >= expected_generation && capture_hidden {
                    return true;
                }
            }
        }
        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(10));
    }
}

fn wayland_screenshot_rgba(
    shared: &Shared,
    window_id: Option<u32>,
    region: Option<Rect>,
    include_overlay: bool,
) -> Result<(u32, u32, Vec<u8>), DriverError> {
    if window_id.filter(|id| *id != 0).is_some() {
        return Err(DriverError::UnsupportedCapability(
            "window-targeted capture is not available on Wayland (Wayland exposes no global window coordinates); capture the full screen or a region and crop from screenshot coordinates"
                .to_string(),
        ));
    }
    let frame = if include_overlay {
        let mut wayland = lock_wayland(shared)?;
        wayland.captured_frame()?
    } else {
        let rendering = wayland_layer_shell_supported(&shared.compositor);
        let extension_rendering =
            is_gnome_compositor(&shared.compositor) && crate::overlay::wayland::gnome_extension_installed();
        let (overlay_active_before, _) = {
            let overlay = lock_overlay(shared);
            (overlay.active(), false)
        };
        if extension_rendering {
            if let Some(path) = crate::overlay::wayland::overlay_state_ack_path() {
                let _ = std::fs::remove_file(path);
            }
        }
        let mut overlay = lock_overlay(shared);
        let capture_generation = overlay.generation() + 1;
        let guard = overlay.begin_capture();
        let mut ack_timestamp = None;
        if extension_rendering
            && overlay_active_before
            && wait_for_wayland_overlay_ack(capture_generation, Duration::from_millis(350))
        {
            ack_timestamp = Some(epoch_millis_now());
        }
        let hide_started = epoch_millis_now();
        let capture_result = {
            let mut wayland = lock_wayland(shared)?;
            if rendering && overlay_active_before {
                if let Some(ack_ms) = ack_timestamp {
                    // The extension hid its actors before writing the ack. Wait
                    // for a frame received after that point (or fall back to
                    // the latest frame once the barrier timeout expires).
                    wayland.captured_frame_after(ack_ms, Duration::from_millis(500))
                } else {
                    wayland.captured_frame_after(hide_started, Duration::from_millis(500))
                }
            } else {
                wayland.captured_frame()
            }
        };
        guard.release();
        drop(overlay);
        capture_result?
    };
    let width = frame.width;
    let height = frame.height;
    let rgba = frame.to_rgba();
    if let Some(region) = region {
        crop_rgba(width, height, &rgba, region)
    } else {
        Ok((width, height, rgba))
    }
}

fn method_screenshot(shared: &Shared, params: &Map<String, Value>) -> Result<Value, DriverError> {
    let _session_id = opt_string(params, "sessionId")?;
    let window_id = opt_window_id(params, "windowId")?;
    let region = parse_region(params)?;
    let include_overlay = opt_bool(params, "includeOverlay", false)?;
    let viewer_stream_capture = opt_bool(params, "stream", false)?;
    if let Some(format) = opt_string(params, "format")? {
        if !format.eq_ignore_ascii_case("png") {
            return Err(DriverError::UnsupportedCapability(format!(
                "screenshot format '{format}' is not supported; only png is available"
            )));
        }
    }
    let (width, height, png) = if shared.backend == "wayland" {
        // Viewer stream frames keep the overlay/presence visible; only agent
        // screenshots hide the overlay and wait for a fresh capture frame.
        let (width, height, rgba) = wayland_screenshot_rgba(
            shared,
            window_id,
            region,
            include_overlay || viewer_stream_capture,
        )?;
        (width, height, encode_rgba_png(width, height, &rgba)?)
    } else if include_overlay {
        let mut x11 = lock_x11(shared);
        x11.screenshot_png(window_id, region)?
    } else {
        let mut overlay = lock_overlay(shared);
        let guard = overlay.begin_capture();
        let capture_result = {
            let mut x11 = lock_x11(shared);
            x11.screenshot_png(window_id, region)
        };
        guard.release();
        drop(overlay);
        capture_result?
    };
    let data = base64::engine::general_purpose::STANDARD.encode(&png);
    Ok(json!({
        "width": width,
        "height": height,
        "mimeType": "image/png",
        "dataBase64": data,
        "data": data
    }))
}

fn wayland_windows_value() -> Value {
    let list = wayland::windows::list_wayland_windows();
    let windows: Vec<Value> = list
        .windows
        .iter()
        .map(|window| {
            let id = u32::try_from(window.id).unwrap_or(u32::MAX);
            json!({
                "id": id,
                "title": window.title,
                "wmClass": window.wm_class,
                "appId": window.app_id,
                "pid": window.pid,
                "bounds": window.bounds,
                "focused": window.focused,
                "workspace": window.workspace,
            })
        })
        .collect();
    json!({
        "activeWindowId": list.active_window_id.and_then(|id| u32::try_from(id).ok()),
        "windows": windows,
        "compositor": list.compositor,
        "bridge": list.bridge,
    })
}

fn method_windows(shared: &Shared, params: &Map<String, Value>) -> Result<Value, DriverError> {
    if let Some(session) = opt_string(params, "sessionId")? {
        let _ = session;
    }
    if shared.backend == "wayland" {
        return Ok(wayland_windows_value());
    }
    let overlay_window_ids = {
        let overlay = lock_overlay(shared);
        overlay.window_ids()
    };
    let list = {
        let mut x11 = lock_x11(shared);
        x11.list_windows()?
    };
    let mut value = serde_json::to_value(list)
        .map_err(|error| DriverError::Internal(error.to_string()))?;
    if !overlay_window_ids.is_empty() {
        if let Some(windows) = value.get_mut("windows").and_then(Value::as_array_mut) {
            windows.retain(|entry| {
                entry
                    .get("id")
                    .and_then(parse_window_id_value)
                    .map(|id| !overlay_window_ids.contains(&id))
                    .unwrap_or(true)
            });
        }
    }
    Ok(value)
}

fn method_focus_window(shared: &Shared, params: &Map<String, Value>) -> Result<Value, DriverError> {
    let _session_id = req_session(params)?;
    let window_id = req_window_id(params, "windowId")?;
    if shared.backend == "wayland" {
        return Err(DriverError::UnsupportedCapability(format!(
            "focusing window {window_id} is not available on Wayland without compositor window IPC; click the window in its visible area or use desktop_snapshot / screenshot coordinates"
        )));
    }
    {
        let mut x11 = lock_x11(shared);
        x11.focus_window(window_id)?;
    }
    Ok(json!({"ok": true}))
}

fn method_close_window(shared: &Shared, params: &Map<String, Value>) -> Result<Value, DriverError> {
    let _session_id = req_session(params)?;
    let window_id = req_window_id(params, "windowId")?;
    let force = opt_bool(params, "force", false)?;
    if shared.backend == "wayland" {
        return Err(DriverError::UnsupportedCapability(format!(
            "closing window {window_id} is not available on Wayland without compositor window IPC; close the app from its UI or end the MCP session to reap launched apps"
        )));
    }
    let closed = {
        let mut x11 = lock_x11(shared);
        x11.close_window(window_id, force)?
    };
    Ok(json!({"ok": true, "closed": closed}))
}

struct RawTreeEntry {
    role: String,
    name: String,
    bounds: Rect,
    actions: Vec<String>,
    states: Vec<String>,
    text: Option<String>,
    window_id: u32,
    parent_index: Option<usize>,
}

fn overlap_area(a: &Rect, b: &Rect) -> u64 {
    let left = a.x.max(b.x);
    let top = a.y.max(b.y);
    let right = (a.x + a.width as i32).min(b.x + b.width as i32);
    let bottom = (a.y + a.height as i32).min(b.y + b.height as i32);
    if right <= left || bottom <= top {
        0
    } else {
        (right - left) as u64 * (bottom - top) as u64
    }
}

fn pick_window_id(
    bounds: &Rect,
    windows: &[WindowInfo],
    active: Option<u32>,
) -> u32 {
    let mut best: Option<(u64, u32)> = None;
    for window in windows {
        let area = overlap_area(bounds, &window.bounds);
        if area > 0 && best.map(|(best_area, _)| area > best_area).unwrap_or(true) {
            best = Some((area, window.id));
        }
    }
    if let Some((_, id)) = best {
        return id;
    }
    if let Some(active) = active {
        if windows.iter().any(|window| window.id == active) {
            return active;
        }
    }
    windows.first().map(|window| window.id).unwrap_or(0)
}

fn method_snapshot_wayland(
    shared: &Shared,
    params: &Map<String, Value>,
) -> Result<Value, DriverError> {
    let session_id = opt_string(params, "sessionId")?
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "default".to_string());
    let window_id_filter = opt_window_id(params, "windowId")?;
    let max_depth = opt_u32(params, "maxDepth")?.unwrap_or(6).clamp(1, 20);
    let max_nodes = opt_u32(params, "maxNodes")?.unwrap_or(400).clamp(1, 2000) as usize;
    let captured_wall = SystemTime::now();
    let now = Instant::now();
    let list = wayland::windows::list_wayland_windows();
    let mut windows: Vec<WindowInfo> = list
        .windows
        .iter()
        .map(|window| WindowInfo {
            id: u32::try_from(window.id).unwrap_or(u32::MAX),
            title: window.title.clone(),
            wm_class: window.wm_class.clone(),
            pid: window.pid,
            bounds: window.bounds,
            focused: window.focused,
        })
        .collect();
    if let Some(filter) = window_id_filter {
        windows.retain(|window| window.id == filter);
        if windows.is_empty() {
            return Err(DriverError::InvalidArgs(format!(
                "window {filter} was not found"
            )));
        }
    }
    let active_window_id = list.active_window_id.and_then(|id| u32::try_from(id).ok());
    let (screen_width, screen_height) = {
        let wayland = lock_wayland(shared)?;
        wayland.dimensions().unwrap_or((1920, 1080))
    };
    let mut raw_entries = Vec::new();
    if let Some(atspi_nodes) = atspi::capture_tree(max_depth, max_nodes) {
        for node in atspi_nodes {
            let window_id = if let Some(filter) = window_id_filter {
                let bounds = windows
                    .iter()
                    .find(|window| window.id == filter)
                    .map(|window| window.bounds)
                    .unwrap_or(Rect {
                        x: 0,
                        y: 0,
                        width: 0,
                        height: 0,
                    });
                if overlap_area(&node.bounds, &bounds) == 0 && node.role != "window" && node.role != "frame" && node.role != "application" {
                    continue;
                }
                filter
            } else {
                pick_window_id(&node.bounds, &windows, active_window_id)
            };
            raw_entries.push(RawTreeEntry {
                role: node.role,
                name: node.name,
                bounds: node.bounds,
                actions: node.actions,
                states: node.states,
                text: node.text,
                window_id,
                parent_index: node.parent,
            });
        }
    }
    if raw_entries.is_empty() {
        for window in &windows {
            let name = if !window.title.is_empty() {
                window.title.clone()
            } else if !window.wm_class.is_empty() {
                window.wm_class.clone()
            } else {
                format!("window-{}", window.id)
            };
            let mut states = vec!["visible".to_string()];
            if window.focused {
                states.push("focused".to_string());
            }
            raw_entries.push(RawTreeEntry {
                role: "window".to_string(),
                name,
                bounds: window.bounds,
                actions: vec!["activate".to_string(), "close".to_string()],
                states,
                text: None,
                window_id: window.id,
                parent_index: None,
            });
        }
    }
    let snapshot_refs: Vec<SnapshotRef> = raw_entries
        .iter()
        .map(|entry| SnapshotRef {
            role: entry.role.clone(),
            name: entry.name.clone(),
            bounds: entry.bounds,
            window_id: entry.window_id,
        })
        .collect();
    let (generation, names, _expires_at) = {
        let mut sessions = lock_sessions(shared);
        sessions.assign_snapshot(&session_id, now, snapshot_refs)
    };
    let mut tree = Vec::with_capacity(raw_entries.len());
    for (index, entry) in raw_entries.into_iter().enumerate() {
        let ref_name = names
            .get(index)
            .cloned()
            .unwrap_or_else(|| format!("e{}", index + 1));
        let mut object = json!({
            "ref": ref_name,
            "role": entry.role,
            "name": entry.name,
            "bounds": entry.bounds,
            "actions": entry.actions,
            "states": entry.states,
            "windowId": entry.window_id
        });
        if let Some(text) = entry.text {
            object["text"] = Value::String(text);
        }
        if let Some(parent_index) = entry.parent_index {
            if let Some(parent_ref) = names.get(parent_index) {
                object["parentRef"] = Value::String(parent_ref.clone());
            }
        }
        tree.push(object);
    }
    Ok(json!({
        "generation": generation,
        "capturedAt": format_iso8601(captured_wall),
        "screen": {"width": screen_width, "height": screen_height},
        "activeWindowId": active_window_id,
        "windows": windows,
        "tree": tree,
        "bridge": list.bridge,
        "boundsRelative": true,
    }))
}

fn method_snapshot(shared: &Shared, params: &Map<String, Value>) -> Result<Value, DriverError> {
    if shared.backend == "wayland" {
        return method_snapshot_wayland(shared, params);
    }
    let session_id = opt_string(params, "sessionId")?
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "default".to_string());
    let window_id_filter = opt_window_id(params, "windowId")?;
    let max_depth = opt_u32(params, "maxDepth")?.unwrap_or(6).clamp(1, 20);
    let max_nodes = opt_u32(params, "maxNodes")?.unwrap_or(400).clamp(1, 2000) as usize;
    let captured_wall = SystemTime::now();
    let now = Instant::now();

    let overlay_window_ids = {
        let overlay = lock_overlay(shared);
        overlay.window_ids()
    };
    let (mut windows_list, screen_width, screen_height) = {
        let mut x11 = lock_x11(shared);
        let windows_list = x11.list_windows()?;
        let (screen_width, screen_height) = x11.screen_size()?;
        (windows_list, screen_width, screen_height)
    };
    if !overlay_window_ids.is_empty() {
        windows_list
            .windows
            .retain(|window| !overlay_window_ids.contains(&window.id));
    }

    let windows: Vec<WindowInfo> = if let Some(filter) = window_id_filter {
        let filtered: Vec<WindowInfo> = windows_list
            .windows
            .iter()
            .filter(|window| window.id == filter)
            .cloned()
            .collect();
        if filtered.is_empty() {
            return Err(DriverError::InvalidArgs(format!(
                "window {filter} was not found"
            )));
        }
        filtered
    } else {
        windows_list.windows.clone()
    };

    let mut raw_entries = Vec::new();
    if let Some(atspi_nodes) = atspi::capture_tree(max_depth, max_nodes) {
        raw_entries.reserve(atspi_nodes.len());
        for node in atspi_nodes {
            let window_id = if window_id_filter.is_some() {
                if let Some(filter) = window_id_filter {
                    let overlap = overlap_area(
                        &node.bounds,
                        &windows
                            .iter()
                            .find(|window| window.id == filter)
                            .map(|window| window.bounds)
                            .unwrap_or(Rect {
                                x: 0,
                                y: 0,
                                width: 0,
                                height: 0,
                            }),
                    );
                    if overlap == 0 {
                        continue;
                    }
                    filter
                } else {
                    0
                }
            } else {
                pick_window_id(&node.bounds, &windows, windows_list.active_window_id)
            };
            raw_entries.push(RawTreeEntry {
                role: node.role,
                name: node.name,
                bounds: node.bounds,
                actions: node.actions,
                states: node.states,
                text: node.text,
                window_id,
                parent_index: node.parent,
            });
        }
    }

    if raw_entries.is_empty() {
        for window in &windows {
            let name = if !window.title.is_empty() {
                window.title.clone()
            } else if !window.wm_class.is_empty() {
                window.wm_class.clone()
            } else {
                format!("window-{}", window.id)
            };
            let mut states = vec!["visible".to_string()];
            if window.focused {
                states.push("focused".to_string());
            }
            raw_entries.push(RawTreeEntry {
                role: "window".to_string(),
                name,
                bounds: window.bounds,
                actions: vec!["activate".to_string(), "close".to_string()],
                states,
                text: None,
                window_id: window.id,
                parent_index: None,
            });
        }
    }

    let snapshot_refs: Vec<SnapshotRef> = raw_entries
        .iter()
        .map(|entry| SnapshotRef {
            role: entry.role.clone(),
            name: entry.name.clone(),
            bounds: entry.bounds,
            window_id: entry.window_id,
        })
        .collect();

    let (generation, names, _expires_at) = {
        let mut sessions = lock_sessions(shared);
        sessions.assign_snapshot(&session_id, now, snapshot_refs)
    };

    let mut tree = Vec::with_capacity(raw_entries.len());
    for (index, entry) in raw_entries.into_iter().enumerate() {
        let ref_name = names
            .get(index)
            .cloned()
            .unwrap_or_else(|| format!("e{}", index + 1));
        let mut object = json!({
            "ref": ref_name,
            "role": entry.role,
            "name": entry.name,
            "bounds": entry.bounds,
            "actions": entry.actions,
            "states": entry.states,
            "windowId": entry.window_id
        });
        if let Some(text) = entry.text {
            object["text"] = Value::String(text);
        }
        if let Some(parent_index) = entry.parent_index {
            if let Some(parent_ref) = names.get(parent_index) {
                object["parentRef"] = Value::String(parent_ref.clone());
            }
        }
        tree.push(object);
    }

    let windows_value = serde_json::to_value(&windows)
        .map_err(|error| DriverError::Internal(error.to_string()))?;

    Ok(json!({
        "generation": generation,
        "capturedAt": format_iso8601(captured_wall),
        "screen": {"width": screen_width, "height": screen_height},
        "activeWindowId": windows_list.active_window_id,
        "windows": windows_value,
        "tree": tree
    }))
}

fn wayland_button_evdev(button_name: &str) -> Result<i32, DriverError> {
    button_name_to_evdev(button_name).ok_or_else(|| {
        invalid_args(format!(
            "unknown mouse button '{button_name}' (expected left, middle or right)"
        ))
    })
}

fn method_click(shared: &Shared, params: &Map<String, Value>) -> Result<Value, DriverError> {
    let session_id = req_session(params)?;
    let lease_token = opt_string(params, "leaseToken")?;
    {
        let sessions = lock_sessions(shared);
        shared.ensure_lease(&sessions, &session_id, lease_token.as_deref())?;
    }
    let button_name_arg = opt_string(params, "button")?.unwrap_or_else(|| "left".to_string());
    let button = button_code(&button_name_arg).ok_or_else(|| {
        invalid_args(format!(
            "unknown mouse button '{button_name_arg}' (expected left, middle or right)"
        ))
    })?;
    let count = if let Some(value) = params.get("count") {
        if value.is_null() {
            1
        } else {
            let count = req_u32(params, "count")?;
            if count != 1 && count != 2 {
                return Err(invalid_args("parameter 'count' must be 1 or 2"));
            }
            count
        }
    } else if let Some(value) = params.get("clickCount") {
        if value.is_null() {
            1
        } else {
            let count = req_u32(params, "clickCount")?;
            if !(1..=3).contains(&count) {
                return Err(invalid_args("parameter 'clickCount' must be 1, 2 or 3"));
            }
            count
        }
    } else {
        1
    };
    let ref_id = opt_string(params, "ref")?;
    let modifier_names = opt_string_array(params, "modifiers")?.unwrap_or_default();
    if shared.backend == "wayland" {
        let evdev_button = wayland_button_evdev(&button_name_arg)?;
        let mut modifier_specs: Vec<(u32, String)> = Vec::new();
        for modifier in &modifier_names {
            let keysym = named_key_to_keysym(modifier)
                .ok_or_else(|| invalid_args(format!("unknown modifier name '{modifier}'")))?;
            let name = canonical_key_name(keysym, modifier);
            if !modifier_specs.iter().any(|(existing, _)| *existing == keysym) {
                modifier_specs.push((keysym, name));
            }
        }
        let point = {
            let mut sessions = lock_sessions(shared);
            shared.ensure_lease(&sessions, &session_id, lease_token.as_deref())?;
            if let Some(ref_id) = ref_id {
                sessions.resolve_ref_center(&session_id, &ref_id, Instant::now())?
            } else {
                let x = req_i32(params, "x")?;
                let y = req_i32(params, "y")?;
                (x, y)
            }
        };
        for click_index in 0..count {
            let mut newly_pressed: Vec<(u8, u32, String)> = Vec::new();
            {
                let mut sessions = lock_sessions(shared);
                shared.ensure_lease(&sessions, &session_id, lease_token.as_deref())?;
                let mut wayland = lock_wayland(shared)?;
                let session = wayland.ensure_open()?;
                session.pointer_move(point.0, point.1)?;
                // Let Mutter apply the absolute pointer motion before the
                // button event, otherwise the click can land at the old point.
                thread::sleep(Duration::from_millis(80));
                for (keysym, name) in &modifier_specs {
                    let code = keysym_key_id(*keysym);
                    if sessions.is_key_held(&session_id, code) {
                        continue;
                    }
                    if let Err(error) = session.keysym(*keysym, true) {
                        for (_, pressed, _) in newly_pressed.iter().rev() {
                            let _ = session.keysym(*pressed, false);
                            sessions.remove_key(&session_id, keysym_key_id(*pressed));
                        }
                        return Err(error);
                    }
                    sessions.record_key_down(&session_id, code, name.clone(), Instant::now());
                    newly_pressed.push((code, *keysym, name.clone()));
                }
                if let Err(error) = session.pointer_button(evdev_button, true) {
                    for (_, pressed, _) in newly_pressed.iter().rev() {
                        let _ = session.keysym(*pressed, false);
                        sessions.remove_key(&session_id, keysym_key_id(*pressed));
                    }
                    return Err(error);
                }
                sessions.record_button_down(
                    &session_id,
                    button,
                    button_name(button),
                    Instant::now(),
                );
            }
            thread::sleep(Duration::from_millis(WAYLAND_CLICK_HOLD_MS));
            {
                let mut sessions = lock_sessions(shared);
                if let Err(error) =
                    shared.ensure_lease(&sessions, &session_id, lease_token.as_deref())
                {
                    sessions.remove_button(&session_id, button);
                    let mut wayland = lock_wayland(shared)?;
                    if let Ok(session) = wayland.ensure_open() {
                        let _ = session.pointer_button(evdev_button, false);
                        for (_, keysym, _) in newly_pressed.iter().rev() {
                            let _ = session.keysym(*keysym, false);
                        }
                    }
                    for (_, keysym, _) in newly_pressed.iter().rev() {
                        sessions.remove_key(&session_id, keysym_key_id(*keysym));
                    }
                    return Err(error);
                }
                let result = {
                    let mut wayland = lock_wayland(shared)?;
                    let session = wayland.ensure_open()?;
                    let mut result = session.pointer_button(evdev_button, false);
                    if result.is_ok() {
                        for (_, keysym, _) in newly_pressed.iter().rev() {
                            if let Err(error) = session.keysym(*keysym, false) {
                                result = Err(error);
                                break;
                            }
                        }
                    }
                    result
                };
                sessions.remove_button(&session_id, button);
                for (_, keysym, _) in &newly_pressed {
                    sessions.remove_key(&session_id, keysym_key_id(*keysym));
                }
                result?;
            }
            if click_index + 1 < count {
                thread::sleep(Duration::from_millis(40));
            }
        }
        return Ok(json!({"ok": true, "x": point.0, "y": point.1}));
    }
    let modifier_specs: Vec<(u8, String)> = if modifier_names.is_empty() {
        Vec::new()
    } else {
        let x11 = lock_x11(shared);
        let mut specs: Vec<(u8, String)> = Vec::new();
        for modifier in &modifier_names {
            let keysym = named_key_to_keysym(modifier)
                .ok_or_else(|| invalid_args(format!("unknown modifier name '{modifier}'")))?;
            let (keycode, _) = x11.lookup_keysym(keysym).ok_or_else(|| {
                DriverError::UnsupportedCapability(format!(
                    "no keycode is mapped for modifier '{modifier}'"
                ))
            })?;
            if !specs.iter().any(|(existing, _)| *existing == keycode) {
                specs.push((keycode, canonical_key_name(keysym, modifier)));
            }
        }
        specs
    };

    let point = {
        let mut sessions = lock_sessions(shared);
        shared.ensure_lease(&sessions, &session_id, lease_token.as_deref())?;
        if let Some(ref_id) = ref_id {
            sessions.resolve_ref_center(&session_id, &ref_id, Instant::now())?
        } else {
            let x = req_i32(params, "x")?;
            let y = req_i32(params, "y")?;
            (x, y)
        }
    };

    for click_index in 0..count {
        let mut newly_pressed: Vec<u8> = Vec::new();
        {
            let mut sessions = lock_sessions(shared);
            shared.ensure_lease(&sessions, &session_id, lease_token.as_deref())?;
            let mut x11 = lock_x11(shared);
            x11.move_pointer(point.0, point.1)?;
            for (keycode, name) in &modifier_specs {
                if !sessions.is_key_held(&session_id, *keycode) {
                    if let Err(error) = x11.key_press(*keycode) {
                        for pressed in newly_pressed.iter().rev() {
                            let _ = x11.key_release(*pressed);
                            sessions.remove_key(&session_id, *pressed);
                        }
                        return Err(error);
                    }
                    sessions.record_key_down(
                        &session_id,
                        *keycode,
                        name.clone(),
                        Instant::now(),
                    );
                    newly_pressed.push(*keycode);
                }
            }
            if let Err(error) = x11.button_press(button) {
                for pressed in newly_pressed.iter().rev() {
                    let _ = x11.key_release(*pressed);
                    sessions.remove_key(&session_id, *pressed);
                }
                return Err(error);
            }
            x11.sync()?;
            sessions.record_button_down(
                &session_id,
                button,
                button_name(button),
                Instant::now(),
            );
        }
        thread::sleep(Duration::from_millis(12));
        {
            let mut sessions = lock_sessions(shared);
            if let Err(error) =
                shared.ensure_lease(&sessions, &session_id, lease_token.as_deref())
            {
                sessions.remove_button(&session_id, button);
                let mut x11 = lock_x11(shared);
                let _ = x11.button_release(button);
                for pressed in newly_pressed.iter().rev() {
                    sessions.remove_key(&session_id, *pressed);
                    let _ = x11.key_release(*pressed);
                }
                let _ = x11.sync();
                return Err(error);
            }
            let mut x11 = lock_x11(shared);
            let mut result = x11.button_release(button);
            if result.is_ok() {
                for pressed in newly_pressed.iter().rev() {
                    if let Err(error) = x11.key_release(*pressed) {
                        result = Err(error);
                        break;
                    }
                    sessions.remove_key(&session_id, *pressed);
                }
                if result.is_ok() {
                    result = x11.sync();
                }
            }
            sessions.remove_button(&session_id, button);
            for pressed in &newly_pressed {
                sessions.remove_key(&session_id, *pressed);
            }
            result?;
        }
        if click_index + 1 < count {
            thread::sleep(Duration::from_millis(40));
        }
    }
    Ok(json!({"ok": true, "x": point.0, "y": point.1}))
}

fn method_move(shared: &Shared, params: &Map<String, Value>) -> Result<Value, DriverError> {
    let session_id = req_session(params)?;
    let lease_token = opt_string(params, "leaseToken")?;
    {
        let sessions = lock_sessions(shared);
        shared.ensure_lease(&sessions, &session_id, lease_token.as_deref())?;
    }
    let x = req_i32(params, "x")?;
    let y = req_i32(params, "y")?;
    if shared.backend == "wayland" {
        let mut wayland = lock_wayland(shared)?;
        wayland.ensure_open()?.pointer_move(x, y)?;
        return Ok(json!({"ok": true}));
    }
    let mut x11 = lock_x11(shared);
    x11.move_pointer(x, y)?;
    x11.sync()?;
    Ok(json!({"ok": true}))
}

fn method_drag(shared: &Shared, params: &Map<String, Value>) -> Result<Value, DriverError> {
    let session_id = req_session(params)?;
    let lease_token = opt_string(params, "leaseToken")?;
    {
        let sessions = lock_sessions(shared);
        shared.ensure_lease(&sessions, &session_id, lease_token.as_deref())?;
    }
    let from_x = req_i32(params, "fromX")?;
    let from_y = req_i32(params, "fromY")?;
    let to_x = req_i32(params, "toX")?;
    let to_y = req_i32(params, "toY")?;
    let button_name_arg = opt_string(params, "button")?.unwrap_or_else(|| "left".to_string());
    let button = button_code(&button_name_arg).ok_or_else(|| {
        invalid_args(format!(
            "unknown mouse button '{button_name_arg}' (expected left, middle or right)"
        ))
    })?;
    let steps = opt_u32(params, "steps")?.unwrap_or(10).clamp(1, 100);
    if shared.backend == "wayland" {
        let evdev_button = wayland_button_evdev(&button_name_arg)?;
        {
            let mut sessions = lock_sessions(shared);
            shared.ensure_lease(&sessions, &session_id, lease_token.as_deref())?;
            let mut wayland = lock_wayland(shared)?;
            let session = wayland.ensure_open()?;
            session.pointer_move(from_x, from_y)?;
            thread::sleep(Duration::from_millis(80));
            session.pointer_button(evdev_button, true)?;
            sessions.record_button_down(&session_id, button, button_name(button), Instant::now());
        }
        for step in 1..=steps {
            thread::sleep(Duration::from_millis(15));
            let fraction = step as f64 / steps as f64;
            let current_x = if step == steps {
                to_x
            } else {
                (from_x as f64 + (to_x as f64 - from_x as f64) * fraction).round() as i32
            };
            let current_y = if step == steps {
                to_y
            } else {
                (from_y as f64 + (to_y as f64 - from_y as f64) * fraction).round() as i32
            };
            let mut sessions = lock_sessions(shared);
            if let Err(error) =
                shared.ensure_lease(&sessions, &session_id, lease_token.as_deref())
            {
                sessions.remove_button(&session_id, button);
                if let Ok(mut wayland) = lock_wayland(shared) {
                    if let Ok(session) = wayland.ensure_open() {
                        let _ = session.pointer_button(evdev_button, false);
                    }
                }
                return Err(error);
            }
            let mut wayland = lock_wayland(shared)?;
            let session = wayland.ensure_open()?;
            session.pointer_move(current_x, current_y)?;
            if step == steps {
                session.pointer_button(evdev_button, false)?;
                sessions.remove_button(&session_id, button);
            }
        }
        return Ok(json!({"ok": true}));
    }

    {
        let mut sessions = lock_sessions(shared);
        shared.ensure_lease(&sessions, &session_id, lease_token.as_deref())?;
        let mut x11 = lock_x11(shared);
        x11.move_pointer(from_x, from_y)?;
        x11.button_press(button)?;
        x11.sync()?;
        sessions.record_button_down(&session_id, button, button_name(button), Instant::now());
    }

    for step in 1..=steps {
        thread::sleep(Duration::from_millis(15));
        let fraction = step as f64 / steps as f64;
        let current_x = if step == steps {
            to_x
        } else {
            (from_x as f64 + (to_x as f64 - from_x as f64) * fraction).round() as i32
        };
        let current_y = if step == steps {
            to_y
        } else {
            (from_y as f64 + (to_y as f64 - from_y as f64) * fraction).round() as i32
        };
        let mut sessions = lock_sessions(shared);
        if let Err(error) = shared.ensure_lease(&sessions, &session_id, lease_token.as_deref()) {
            sessions.remove_button(&session_id, button);
            let mut x11 = lock_x11(shared);
            let _ = x11.button_release(button);
            let _ = x11.sync();
            return Err(error);
        }
        let mut x11 = lock_x11(shared);
        x11.move_pointer(current_x, current_y)?;
        if step == steps {
            x11.button_release(button)?;
            sessions.remove_button(&session_id, button);
        }
        x11.sync()?;
    }
    Ok(json!({"ok": true}))
}

fn wheel_clicks(delta: f64) -> u32 {
    if delta == 0.0 || !delta.is_finite() {
        return 0;
    }
    let magnitude = delta.abs();
    let clicks = if magnitude >= 100.0 {
        (magnitude / 100.0).round()
    } else {
        magnitude.round()
    };
    clicks.clamp(1.0, 20.0) as u32
}

fn method_scroll(shared: &Shared, params: &Map<String, Value>) -> Result<Value, DriverError> {
    let session_id = req_session(params)?;
    let lease_token = opt_string(params, "leaseToken")?;
    {
        let sessions = lock_sessions(shared);
        shared.ensure_lease(&sessions, &session_id, lease_token.as_deref())?;
    }
    let x = opt_i32(params, "x")?;
    let y = opt_i32(params, "y")?;
    if x.is_some() != y.is_some() {
        return Err(invalid_args("parameters 'x' and 'y' must be provided together"));
    }
    let delta_y = req_f64(params, "deltaY")?;
    let delta_x = opt_f64(params, "deltaX")?.unwrap_or(0.0);

    if shared.backend == "wayland" {
        let mut wayland = lock_wayland(shared)?;
        let session = wayland.ensure_open()?;
        if let (Some(x), Some(y)) = (x, y) {
            session.pointer_move(x, y)?;
        }
        session.scroll(delta_x, delta_y)?;
        return Ok(json!({"ok": true}));
    }

    if let (Some(x), Some(y)) = (x, y) {
        let sessions = lock_sessions(shared);
        shared.ensure_lease(&sessions, &session_id, lease_token.as_deref())?;
        let mut x11 = lock_x11(shared);
        x11.move_pointer(x, y)?;
        x11.sync()?;
    }

    let vertical_button = if delta_y > 0.0 { 5u8 } else { 4u8 };
    let horizontal_button = if delta_x > 0.0 { 7u8 } else { 6u8 };
    let vertical_clicks = wheel_clicks(delta_y);
    let horizontal_clicks = wheel_clicks(delta_x);

    for _ in 0..vertical_clicks {
        let sessions = lock_sessions(shared);
        shared.ensure_lease(&sessions, &session_id, lease_token.as_deref())?;
        let mut x11 = lock_x11(shared);
        x11.button_tap(vertical_button)?;
        x11.sync()?;
    }
    for _ in 0..horizontal_clicks {
        let sessions = lock_sessions(shared);
        shared.ensure_lease(&sessions, &session_id, lease_token.as_deref())?;
        let mut x11 = lock_x11(shared);
        x11.button_tap(horizontal_button)?;
        x11.sync()?;
    }
    Ok(json!({"ok": true}))
}

const REMAP_SETTLE_MS: u64 = 30;
const REMAP_EXHAUSTED_DELAY_MS: u64 = 50;
const REMAP_RESTORE_DELAY_MS: u64 = 100;

fn character_needs_remapping(x11: &X11Backend, character: char) -> bool {
    x11.lookup_keysym(char_to_keysym_for_typing(character)).is_none()
}

fn type_text_uses_clipboard(x11: &X11Backend, characters: &[char], method: &str) -> bool {
    if method == "clipboard" {
        return true;
    }
    if method != "auto" {
        return false;
    }
    characters
        .iter()
        .any(|character| character_needs_remapping(x11, *character))
        && !x11.has_spare_keycode()
}

fn upcoming_unmapped_keysyms(
    x11: &X11Backend,
    characters: &[char],
    start_index: usize,
    limit: usize,
) -> Vec<u32> {
    if limit == 0 {
        return Vec::new();
    }
    let mut keysyms = Vec::new();
    for character in &characters[start_index..] {
        let keysym = char_to_keysym_for_typing(*character);
        if x11.lookup_keysym(keysym).is_some()
            || x11.remapped_keycode(keysym).is_some()
            || keysyms.contains(&keysym)
        {
            continue;
        }
        keysyms.push(keysym);
        if keysyms.len() >= limit {
            break;
        }
    }
    keysyms
}

fn tap_keycode_with_shift(
    x11: &mut X11Backend,
    sessions: &SessionManager,
    session_id: &str,
    keycode: u8,
    needs_shift: bool,
) -> Result<(), DriverError> {
    let shift_keycode = x11.shift_keycode();
    let shift_already_held = sessions.is_key_held(session_id, shift_keycode);
    let press_shift = needs_shift && !shift_already_held;
    if press_shift {
        x11.key_press(shift_keycode)?;
    }
    let result = x11
        .key_tap(keycode)
        .and_then(|_| {
            if press_shift {
                x11.key_release(shift_keycode)
            } else {
                Ok(())
            }
        })
        .and_then(|_| x11.sync());
    if let Err(error) = result {
        if press_shift {
            let _ = x11.key_release(shift_keycode);
        }
        return Err(error);
    }
    Ok(())
}

fn finish_remapped_keycodes(shared: &Shared) -> Result<(), DriverError> {
    let has_active = {
        let x11 = lock_x11(shared);
        x11.has_active_remaps()
    };
    if !has_active {
        return Ok(());
    }
    thread::sleep(Duration::from_millis(REMAP_RESTORE_DELAY_MS));
    let mut x11 = lock_x11(shared);
    x11.restore_remapped_keycodes()
}

fn method_type_text(
    shared: &Shared,
    params: &Map<String, Value>,
) -> Result<Value, DriverError> {
    let result = method_type_text_inner(shared, params);
    let finish = finish_remapped_keycodes(shared);
    match result {
        Ok(value) => {
            finish?;
            Ok(value)
        }
        Err(error) => {
            let _ = finish;
            Err(error)
        }
    }
}

fn method_type_text_inner(
    shared: &Shared,
    params: &Map<String, Value>,
) -> Result<Value, DriverError> {
    let session_id = req_session(params)?;
    let lease_token = opt_string(params, "leaseToken")?;
    {
        let sessions = lock_sessions(shared);
        shared.ensure_lease(&sessions, &session_id, lease_token.as_deref())?;
    }
    let text = req_string(params, "text")?;
    let method = opt_string(params, "method")?.unwrap_or_else(|| "auto".to_string());
    if method != "auto" && method != "keyboard" && method != "clipboard" {
        return Err(invalid_args(format!(
            "unknown type_text method '{method}' (expected auto, keyboard or clipboard)"
        )));
    }

    let characters: Vec<char> = text.chars().collect();
    if shared.backend == "wayland" {
        if method == "clipboard" {
            return Err(DriverError::UnsupportedCapability(
                "type_text method 'clipboard' is not available on Wayland (clipboard portal integration is not implemented); use method 'auto' or 'keyboard'"
                    .to_string(),
            ));
        }
        for (index, character) in characters.iter().enumerate() {
            {
                let sessions = lock_sessions(shared);
                shared.ensure_lease(&sessions, &session_id, lease_token.as_deref())?;
            }
            let keysym = char_to_keysym_for_typing(*character);
            let mut wayland = lock_wayland(shared)?;
            let session = wayland.ensure_open()?;
            session.keysym(keysym, true)?;
            session.keysym(keysym, false)?;
            drop(wayland);
            if index + 1 < characters.len() {
                thread::sleep(Duration::from_millis(2));
            }
        }
        return Ok(json!({"ok": true, "method": "keyboard", "usedClipboard": false}));
    }
    let use_clipboard = {
        let x11 = lock_x11(shared);
        type_text_uses_clipboard(&x11, &characters, &method)
    };

    if use_clipboard {
        let sessions = lock_sessions(shared);
        shared.ensure_lease(&sessions, &session_id, lease_token.as_deref())?;
        let mut x11 = lock_x11(shared);
        let previous = x11.clipboard_set(&text)?;
        let (ctrl_code, _) = x11.lookup_keysym(KEYSYM_CONTROL_L).ok_or_else(|| {
            DriverError::UnsupportedCapability("no keycode is mapped for Control_L".to_string())
        })?;
        let v_keysym = char_to_keysym('v').ok_or_else(|| {
            DriverError::UnsupportedCapability("cannot map 'v' for clipboard paste".to_string())
        })?;
        let (v_code, _) = x11.lookup_keysym(v_keysym).ok_or_else(|| {
            DriverError::UnsupportedCapability("no keycode is mapped for 'v'".to_string())
        })?;
        let ctrl_already_held = sessions.is_key_held(&session_id, ctrl_code);
        if !ctrl_already_held {
            x11.key_press(ctrl_code)?;
        }
        let paste_result = x11
            .key_tap(v_code)
            .and_then(|_| {
                if !ctrl_already_held {
                    x11.key_release(ctrl_code)
                } else {
                    Ok(())
                }
            })
            .and_then(|_| x11.sync());
        if let Err(error) = paste_result {
            if !ctrl_already_held {
                let _ = x11.key_release(ctrl_code);
            }
            return Err(error);
        }
        return Ok(json!({
            "ok": true,
            "method": "clipboard",
            "usedClipboard": true,
            "previousText": previous,
            "writtenText": text
        }));
    }

    let mut index = 0;
    while index < characters.len() {
        let character = characters[index];
        let keysym = char_to_keysym_for_typing(character);
        let mapping_changed;
        {
            let sessions = lock_sessions(shared);
            shared.ensure_lease(&sessions, &session_id, lease_token.as_deref())?;
            let mut x11 = lock_x11(shared);
            if let Some((keycode, needs_shift)) = x11.lookup_keysym(keysym) {
                tap_keycode_with_shift(
                    &mut x11,
                    &sessions,
                    &session_id,
                    keycode,
                    needs_shift,
                )?;
                mapping_changed = false;
            } else if let Some(keycode) = x11.remapped_keycode(keysym) {
                let needs_shift = char_needs_shift_when_remapped(character);
                tap_keycode_with_shift(
                    &mut x11,
                    &sessions,
                    &session_id,
                    keycode,
                    needs_shift,
                )?;
                mapping_changed = false;
            } else if x11.has_free_spare_keycode() {
                let free = x11.free_spare_keycode_count();
                let upcoming = upcoming_unmapped_keysyms(&x11, &characters, index, free);
                let assignments = x11.assign_spare_keysyms(&upcoming)?;
                if assignments.is_empty() {
                    return Err(DriverError::UnsupportedCapability(format!(
                        "no spare keycode is available for character U+{:04X}",
                        character as u32
                    )));
                }
                mapping_changed = true;
            } else if x11.has_spare_keycode() {
                drop(x11);
                drop(sessions);
                thread::sleep(Duration::from_millis(REMAP_EXHAUSTED_DELAY_MS));
                let sessions = lock_sessions(shared);
                shared.ensure_lease(&sessions, &session_id, lease_token.as_deref())?;
                let mut x11 = lock_x11(shared);
                x11.restore_remapped_keycodes()?;
                let free = x11.free_spare_keycode_count();
                let upcoming = upcoming_unmapped_keysyms(&x11, &characters, index, free);
                let assignments = x11.assign_spare_keysyms(&upcoming)?;
                if assignments.is_empty() {
                    return Err(DriverError::UnsupportedCapability(format!(
                        "no spare keycode is available for character U+{:04X}",
                        character as u32
                    )));
                }
                mapping_changed = true;
            } else if char_to_keysym(character).is_some() {
                return Err(DriverError::UnsupportedCapability(format!(
                    "no keycode is mapped for character U+{:04X}",
                    character as u32
                )));
            } else {
                return Err(DriverError::UnsupportedCapability(format!(
                    "cannot type character U+{:04X}",
                    character as u32
                )));
            }
        }
        if mapping_changed {
            thread::sleep(Duration::from_millis(REMAP_SETTLE_MS));
            continue;
        }
        index += 1;
        if index < characters.len() {
            thread::sleep(Duration::from_millis(2));
        }
    }
    Ok(json!({"ok": true, "method": "keyboard", "usedClipboard": false}))
}

fn canonical_key_name(keysym: u32, fallback: &str) -> String {
    match keysym {
        KEYSYM_RETURN => "Return".to_string(),
        KEYSYM_ESCAPE => "Escape".to_string(),
        KEYSYM_TAB => "Tab".to_string(),
        KEYSYM_BACKSPACE => "BackSpace".to_string(),
        KEYSYM_DELETE => "Delete".to_string(),
        KEYSYM_SPACE => "Space".to_string(),
        KEYSYM_UP => "Up".to_string(),
        KEYSYM_DOWN => "Down".to_string(),
        KEYSYM_LEFT => "Left".to_string(),
        KEYSYM_RIGHT => "Right".to_string(),
        KEYSYM_HOME => "Home".to_string(),
        KEYSYM_END => "End".to_string(),
        KEYSYM_PAGE_UP => "Page_Up".to_string(),
        KEYSYM_PAGE_DOWN => "Page_Down".to_string(),
        KEYSYM_F1..=0xffc9 => format!("F{}", keysym - KEYSYM_F1 + 1),
        KEYSYM_SHIFT_L => "Shift_L".to_string(),
        KEYSYM_SHIFT_R => "Shift_R".to_string(),
        KEYSYM_CONTROL_L => "Control_L".to_string(),
        KEYSYM_CONTROL_R => "Control_R".to_string(),
        KEYSYM_ALT_L => "Alt_L".to_string(),
        KEYSYM_ALT_R => "Alt_R".to_string(),
        KEYSYM_SUPER_L => "Super_L".to_string(),
        KEYSYM_SUPER_R => "Super_R".to_string(),
        _ => fallback.to_string(),
    }
}

fn method_key(shared: &Shared, params: &Map<String, Value>) -> Result<Value, DriverError> {
    let session_id = req_session(params)?;
    let lease_token = opt_string(params, "leaseToken")?;
    {
        let sessions = lock_sessions(shared);
        shared.ensure_lease(&sessions, &session_id, lease_token.as_deref())?;
    }
    let mut key_name = req_string(params, "key")?;
    if key_name.is_empty() {
        return Err(invalid_args("parameter 'key' must not be empty"));
    }
    let mut modifiers = opt_string_array(params, "modifiers")?.unwrap_or_default();
    if key_name.chars().count() > 1 && key_name.contains('+') {
        let parts: Vec<String> = key_name.split('+').map(|part| part.trim().to_string()).collect();
        if parts.len() >= 2 && parts.iter().all(|part| !part.is_empty()) {
            for modifier in &parts[..parts.len() - 1] {
                modifiers.push(modifier.clone());
            }
            key_name = parts[parts.len() - 1].clone();
        } else {
            return Err(invalid_args(format!("invalid key combination '{key_name}'")));
        }
    }
    let action = opt_string(params, "action")?.unwrap_or_else(|| "tap".to_string());
    if action != "tap" && action != "down" && action != "up" {
        return Err(invalid_args(format!(
            "unknown key action '{action}' (expected tap, down or up)"
        )));
    }

    if shared.backend == "wayland" {
        let main_keysym = named_key_to_keysym(&key_name)
            .ok_or_else(|| invalid_args(format!("unknown key name '{key_name}'")))?;
        let main_name = canonical_key_name(main_keysym, &key_name);
        let mut modifier_specs: Vec<(u32, String)> = Vec::new();
        for modifier in &modifiers {
            let keysym = named_key_to_keysym(modifier)
                .ok_or_else(|| invalid_args(format!("unknown modifier name '{modifier}'")))?;
            let name = canonical_key_name(keysym, modifier);
            if !modifier_specs.iter().any(|(existing, _)| *existing == keysym) {
                modifier_specs.push((keysym, name));
            }
        }
        let mut sessions = lock_sessions(shared);
        shared.ensure_lease(&sessions, &session_id, lease_token.as_deref())?;
        let mut wayland = lock_wayland(shared)?;
        let session = wayland.ensure_open()?;
        match action.as_str() {
            "tap" => {
                let mut pressed_modifiers: Vec<(u32, String)> = Vec::new();
                for (keysym, name) in &modifier_specs {
                    let code = keysym_key_id(*keysym);
                    if sessions.is_key_held(&session_id, code) {
                        continue;
                    }
                    if let Err(error) = session.keysym(*keysym, true) {
                        for (pressed_keysym, _) in pressed_modifiers.iter().rev() {
                            let _ = session.keysym(*pressed_keysym, false);
                        }
                        return Err(error);
                    }
                    pressed_modifiers.push((*keysym, name.clone()));
                }
                let result = session
                    .keysym(main_keysym, true)
                    .and_then(|_| session.keysym(main_keysym, false))
                    .and_then(|_| {
                        for (keysym, _) in pressed_modifiers.iter().rev() {
                            session.keysym(*keysym, false)?;
                        }
                        Ok(())
                    });
                if let Err(error) = result {
                    let _ = session.keysym(main_keysym, false);
                    for (keysym, _) in pressed_modifiers.iter().rev() {
                        let _ = session.keysym(*keysym, false);
                    }
                    return Err(error);
                }
            }
            "down" => {
                let mut newly_pressed: Vec<(u8, u32, String)> = Vec::new();
                for (keysym, name) in &modifier_specs {
                    let code = keysym_key_id(*keysym);
                    if !sessions.is_key_held(&session_id, code) {
                        if let Err(error) = session.keysym(*keysym, true) {
                            for (_, pressed_keysym, _) in newly_pressed.iter().rev() {
                                let _ = session.keysym(*pressed_keysym, false);
                                sessions.remove_key(&session_id, keysym_key_id(*pressed_keysym));
                            }
                            return Err(error);
                        }
                        newly_pressed.push((code, *keysym, name.clone()));
                    }
                    sessions.record_key_down(&session_id, code, name.clone(), Instant::now());
                }
                let main_code = keysym_key_id(main_keysym);
                if !sessions.is_key_held(&session_id, main_code) {
                    if let Err(error) = session.keysym(main_keysym, true) {
                        for (_, pressed_keysym, _) in newly_pressed.iter().rev() {
                            let _ = session.keysym(*pressed_keysym, false);
                            sessions.remove_key(&session_id, keysym_key_id(*pressed_keysym));
                        }
                        return Err(error);
                    }
                }
                sessions.record_key_down(&session_id, main_code, main_name, Instant::now());
            }
            "up" => {
                session.keysym(main_keysym, false)?;
                sessions.remove_key(&session_id, keysym_key_id(main_keysym));
                for (keysym, _) in modifier_specs.iter().rev() {
                    session.keysym(*keysym, false)?;
                    sessions.remove_key(&session_id, keysym_key_id(*keysym));
                }
            }
            _ => unreachable!(),
        }
        return Ok(json!({"ok": true}));
    }

    let mut sessions = lock_sessions(shared);
    shared.ensure_lease(&sessions, &session_id, lease_token.as_deref())?;
    let mut x11 = lock_x11(shared);

    let main_keysym = named_key_to_keysym(&key_name)
        .ok_or_else(|| invalid_args(format!("unknown key name '{key_name}'")))?;
    let main_name = canonical_key_name(main_keysym, &key_name);
    let (main_keycode, main_needs_shift) = x11.lookup_keysym(main_keysym).ok_or_else(|| {
        DriverError::UnsupportedCapability(format!(
            "no keycode is mapped for key '{key_name}'"
        ))
    })?;

    let mut modifier_specs: Vec<(u8, String)> = Vec::new();
    for modifier in &modifiers {
        let keysym = named_key_to_keysym(modifier)
            .ok_or_else(|| invalid_args(format!("unknown modifier name '{modifier}'")))?;
        let name = canonical_key_name(keysym, modifier);
        let (keycode, _) = x11.lookup_keysym(keysym).ok_or_else(|| {
            DriverError::UnsupportedCapability(format!(
                "no keycode is mapped for modifier '{modifier}'"
            ))
        })?;
        if !modifier_specs.iter().any(|(existing, _)| *existing == keycode) {
            modifier_specs.push((keycode, name));
        }
    }
    if main_needs_shift {
        let shift_keycode = x11.shift_keycode();
        if !modifier_specs.iter().any(|(code, _)| *code == shift_keycode)
            && !sessions.is_key_held(&session_id, shift_keycode)
        {
            modifier_specs.push((shift_keycode, "Shift_L".to_string()));
        }
    }

    match action.as_str() {
        "tap" => {
            let mut newly_pressed: Vec<u8> = Vec::new();
            for (keycode, _) in &modifier_specs {
                if !sessions.is_key_held(&session_id, *keycode) {
                    if let Err(error) = x11.key_press(*keycode) {
                        for pressed in newly_pressed.iter().rev() {
                            let _ = x11.key_release(*pressed);
                        }
                        return Err(error);
                    }
                    newly_pressed.push(*keycode);
                }
            }
            let press_result = x11.key_press(main_keycode);
            let tap_result = press_result.and_then(|_| {
                x11.key_release(main_keycode)?;
                for pressed in newly_pressed.iter().rev() {
                    x11.key_release(*pressed)?;
                }
                x11.sync()
            });
            if let Err(error) = tap_result {
                let _ = x11.key_release(main_keycode);
                for pressed in newly_pressed.iter().rev() {
                    let _ = x11.key_release(*pressed);
                }
                return Err(error);
            }
        }
        "down" => {
            let mut newly_pressed: Vec<(u8, String)> = Vec::new();
            for (keycode, name) in &modifier_specs {
                if !sessions.is_key_held(&session_id, *keycode) {
                    if let Err(error) = x11.key_press(*keycode) {
                        for (pressed_code, _) in newly_pressed.iter().rev() {
                            let _ = x11.key_release(*pressed_code);
                            sessions.remove_key(&session_id, *pressed_code);
                        }
                        return Err(error);
                    }
                    sessions.record_key_down(
                        &session_id,
                        *keycode,
                        name.clone(),
                        Instant::now(),
                    );
                    newly_pressed.push((*keycode, name.clone()));
                } else {
                    sessions.record_key_down(
                        &session_id,
                        *keycode,
                        name.clone(),
                        Instant::now(),
                    );
                }
            }
            if !sessions.is_key_held(&session_id, main_keycode) {
                if let Err(error) = x11.key_press(main_keycode) {
                    for (pressed_code, _) in newly_pressed.iter().rev() {
                        let _ = x11.key_release(*pressed_code);
                        sessions.remove_key(&session_id, *pressed_code);
                    }
                    return Err(error);
                }
            }
            sessions.record_key_down(
                &session_id,
                main_keycode,
                main_name,
                Instant::now(),
            );
            x11.sync()?;
        }
        "up" => {
            x11.key_release(main_keycode)?;
            sessions.remove_key(&session_id, main_keycode);
            for (keycode, _) in modifier_specs.iter().rev() {
                x11.key_release(*keycode)?;
                sessions.remove_key(&session_id, *keycode);
            }
            x11.sync()?;
        }
        _ => unreachable!(),
    }
    Ok(json!({"ok": true}))
}

fn method_clipboard_get(shared: &Shared, params: &Map<String, Value>) -> Result<Value, DriverError> {
    let _session_id = req_session(params)?;
    if shared.backend == "wayland" {
        return Err(DriverError::UnsupportedCapability(
            "clipboard_get is not available on Wayland (clipboard portal integration is not implemented); read text through the app UI or file instead"
                .to_string(),
        ));
    }
    let mut x11 = lock_x11(shared);
    let text = x11.clipboard_get();
    Ok(json!({"text": text}))
}

fn method_clipboard_set(shared: &Shared, params: &Map<String, Value>) -> Result<Value, DriverError> {
    let _session_id = req_session(params)?;
    let text = req_string(params, "text")?;
    if shared.backend == "wayland" {
        return Err(DriverError::UnsupportedCapability(
            "clipboard_set is not available on Wayland (clipboard portal integration is not implemented); type text with desktop_type or write a file instead"
                .to_string(),
        ));
    }
    let mut x11 = lock_x11(shared);
    let previous = x11.clipboard_set(&text)?;
    Ok(json!({"ok": true, "previousText": previous}))
}

fn method_clipboard_restore(
    shared: &Shared,
    params: &Map<String, Value>,
) -> Result<Value, DriverError> {
    let _session_id = req_session(params)?;
    let expected_current = req_string(params, "expectedCurrent")?;
    let restore_text = opt_string(params, "restoreText")?.unwrap_or_default();
    if shared.backend == "wayland" {
        return Ok(json!({"restored": false}));
    }
    let mut x11 = lock_x11(shared);
    let restored = x11.clipboard_restore(&expected_current, &restore_text)?;
    Ok(json!({"restored": restored}))
}

fn method_release_input(shared: &Shared, params: &Map<String, Value>) -> Result<Value, DriverError> {
    let session_id = opt_string(params, "sessionId")?;
    let releases = {
        let mut sessions = lock_sessions(shared);
        match session_id.as_deref() {
            Some(session_id) => vec![sessions.drain_session_input(session_id)],
            None => sessions.drain_all_input(),
        }
    };
    let (released_keys, released_buttons) = release_backend_input(shared, &releases);
    Ok(json!({
        "releasedKeys": released_keys,
        "releasedButtons": released_buttons
    }))
}

fn method_lease_set(shared: &Shared, params: &Map<String, Value>) -> Result<Value, DriverError> {
    let lease_token = opt_string(params, "leaseToken")?;
    let owner_session = opt_string(params, "ownerSessionId")?;
    let locked = opt_bool(params, "locked", false)?;
    if !locked && (shared.panic.is_human_active() || shared.panic.is_panic_active()) {
        return Err(DriverError::ControlLocked(
            "cannot unlock input lease while human activity or panic is active; call clear_human_active explicitly".to_string(),
        ));
    }
    let releases = {
        let mut sessions = lock_sessions(shared);
        sessions.set_lease(lease_token, owner_session, locked)
    };
    let (released_keys, released_buttons) = release_backend_input(shared, &releases);
    Ok(json!({
        "ok": true,
        "releasedKeys": released_keys,
        "releasedButtons": released_buttons
    }))
}

fn method_lease_revoke(shared: &Shared, params: &Map<String, Value>) -> Result<Value, DriverError> {
    shared.enqueue_presence(PresenceCommand::Clear);
    let reason = opt_string(params, "reason")?;
    let releases = {
        let mut sessions = lock_sessions(shared);
        sessions.lease_revoke(reason)
    };
    let (released_keys, released_buttons) = release_backend_input(shared, &releases);
    {
        let mut overlay = lock_overlay(shared);
        overlay.destroy_all();
    }
    Ok(json!({
        "ok": true,
        "releasedKeys": released_keys,
        "releasedButtons": released_buttons
    }))
}

fn opt_u64(params: &Map<String, Value>, name: &str) -> Result<Option<u64>, DriverError> {
    match params.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(number)) => number
            .as_u64()
            .or_else(|| number.as_i64().and_then(|value| u64::try_from(value).ok()))
            .map(Some)
            .ok_or_else(|| invalid_args(format!("parameter '{name}' must be a non-negative integer"))),
        Some(_) => Err(invalid_args(format!(
            "parameter '{name}' must be a non-negative integer"
        ))),
    }
}

fn method_panic(shared: &Shared, params: &Map<String, Value>) -> Result<Value, DriverError> {
    shared.enqueue_presence(PresenceCommand::Clear);
    let reason = opt_string(params, "reason")?
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "manual panic".to_string());
    let releases = {
        let mut sessions = lock_sessions(shared);
        shared.panic.trigger_panic(reason, &mut sessions)
    };
    let (released_keys, released_buttons) = shared.release_releases(&releases);
    {
        let mut overlay = lock_overlay(shared);
        overlay.destroy_all();
    }
    Ok(json!({
        "ok": true,
        "releasedKeys": released_keys,
        "releasedButtons": released_buttons,
        "status": shared.panic.snapshot()
    }))
}

fn method_human_status(shared: &Shared) -> Result<Value, DriverError> {
    Ok(shared.panic.snapshot())
}

fn method_clear_human_active(
    shared: &Shared,
    params: &Map<String, Value>,
) -> Result<Value, DriverError> {
    let lease_token = opt_string(params, "leaseToken")?;
    let owner_session = opt_string(params, "ownerSessionId")?;
    let clear_panic = opt_bool(params, "clearPanic", false)?;
    let releases = {
        let mut sessions = lock_sessions(shared);
        shared
            .panic
            .clear(&mut sessions, lease_token, owner_session, clear_panic)
    };
    let (released_keys, released_buttons) = shared.release_releases(&releases);
    Ok(json!({
        "ok": true,
        "releasedKeys": released_keys,
        "releasedButtons": released_buttons,
        "status": shared.panic.snapshot()
    }))
}

fn method_events_poll(shared: &Shared, params: &Map<String, Value>) -> Result<Value, DriverError> {
    let since_seq = opt_u64(params, "sinceSeq")?.unwrap_or(0);
    let events = shared.panic.events_since(since_seq);
    let status = shared.panic.snapshot();
    Ok(json!({
        "events": events,
        "status": status
    }))
}

fn method_overlay_annotate(
    shared: &Shared,
    params: &Map<String, Value>,
) -> Result<Value, DriverError> {
    let session_id = req_session(params)?;
    let Some(raw_annotations) = params.get("annotations") else {
        return Err(invalid_args(
            "missing required array parameter 'annotations'",
        ));
    };
    let Some(items) = raw_annotations.as_array() else {
        return Err(invalid_args("parameter 'annotations' must be an array"));
    };
    let mut annotations = Vec::with_capacity(items.len());
    for (index, item) in items.iter().enumerate() {
        annotations.push(parse_annotation_value(item, index)?);
    }
    let replace = opt_bool(params, "replace", false)?;
    let now = Instant::now();
    let result = {
        let mut sessions = lock_sessions(shared);
        let mut overlay = lock_overlay(shared);
        let mut resolver = |ref_id: &str| -> Result<Rect, DriverError> {
            sessions
                .resolve_ref_entry(&session_id, ref_id, now)
                .map(|entry| entry.bounds)
        };
        overlay.annotate(&session_id, annotations, &mut resolver, replace, now)?
    };
    Ok(json!({
        "ok": true,
        "generation": result.generation,
        "count": result.count,
        "windowId": result.window_id,
        "active": result.active
    }))
}

fn method_overlay_clear(
    shared: &Shared,
    params: &Map<String, Value>,
) -> Result<Value, DriverError> {
    let session_id = opt_string(params, "sessionId")?.filter(|value| !value.is_empty());
    match session_id.as_deref() {
        Some(id) => {
            shared.enqueue_presence(PresenceCommand::ClearSession(id.to_string()));
        }
        None => {
            shared.enqueue_presence(PresenceCommand::Clear);
        }
    }
    let (generation, active, window_id) = {
        let mut overlay = lock_overlay(shared);
        overlay.clear(session_id.as_deref())?;
        (overlay.generation(), overlay.active(), overlay.window_id())
    };
    Ok(json!({
        "ok": true,
        "active": active,
        "generation": generation,
        "windowId": window_id
    }))
}

fn method_overlay_cursor(
    shared: &Shared,
    params: &Map<String, Value>,
) -> Result<Value, DriverError> {
    let session_id = req_session(params)?;
    let x = req_i32(params, "x")?;
    let y = req_i32(params, "y")?;
    let visible = opt_bool(params, "visible", true)?;
    let color = match opt_string(params, "color")? {
        Some(color) => normalize_color(&color),
        None => DEFAULT_COLOR.to_string(),
    };
    let label = opt_string(params, "label")?;
    let cursor = OverlayCursor {
        x,
        y,
        visible,
        color,
        label,
    };
    let cursor_value = serde_json::to_value(&cursor)
        .map_err(|error| DriverError::Internal(error.to_string()))?;
    let (generation, active, window_id) = {
        let mut overlay = lock_overlay(shared);
        overlay.set_cursor(&session_id, cursor)?;
        (overlay.generation(), overlay.active(), overlay.window_id())
    };
    Ok(json!({
        "ok": true,
        "generation": generation,
        "active": active,
        "windowId": window_id,
        "cursor": cursor_value
    }))
}

fn method_overlay_status(
    shared: &Shared,
    params: &Map<String, Value>,
) -> Result<Value, DriverError> {
    let session_id = opt_string(params, "sessionId")?.filter(|value| !value.is_empty());
    let raw_text = opt_string(params, "text")?;
    let caption = opt_string(params, "caption")?;
    let text = match raw_text {
        Some(value) => Some(value),
        None => caption,
    };
    let mode = opt_string(params, "mode")?;
    let state_hint = opt_string(params, "state")?;
    let tutoring = opt_bool_value(params, "tutoring")?;
    let mode = mode.or(state_hint).or_else(|| {
        tutoring.map(|enabled| {
            if enabled {
                "tutoring".to_string()
            } else {
                "normal".to_string()
            }
        })
    });
    let visible = opt_bool_value(params, "visible")?;
    let has_update =
        text.is_some() || mode.is_some() || visible.is_some() || tutoring.is_some();
    let (generation, active, window_id, status) = {
        let mut overlay = lock_overlay(shared);
        if has_update {
            overlay.update_status(session_id.as_deref(), text, mode, visible)?;
        }
        let status = overlay.status().clone();
        (
            overlay.generation(),
            overlay.active(),
            overlay.window_id(),
            status,
        )
    };
    let status_value = serde_json::to_value(&status)
        .map_err(|error| DriverError::Internal(error.to_string()))?;
    Ok(json!({
        "ok": true,
        "generation": generation,
        "active": active,
        "windowId": window_id,
        "status": status_value,
        "visible": status.visible,
        "text": status.text,
        "mode": status.mode
    }))
}

fn method_overlay_presence(
    shared: &Shared,
    params: &Map<String, Value>,
) -> Result<Value, DriverError> {
    let raw_action = match opt_string(params, "action")?.or(opt_string(params, "label")?) {
        Some(value) => value,
        None => {
            return Err(invalid_args(
                "missing required string parameter 'action'",
            ))
        }
    };
    let agent = opt_string(params, "agent")?
        .or(opt_string(params, "sessionLabel")?)
        .unwrap_or_else(|| "Agent".to_string());
    let session_id = opt_string(params, "sessionId")?.filter(|value| !value.is_empty());
    let x = opt_i32(params, "x")?;
    let y = opt_i32(params, "y")?;
    if x.is_some() != y.is_some() {
        return Err(invalid_args(
            "parameters 'x' and 'y' must be provided together",
        ));
    }
    let default_ripple = x.is_some() && y.is_some();
    let ripple = opt_bool(params, "ripple", default_ripple)?;
    let point = match (x, y) {
        (Some(x), Some(y)) => Some((x, y)),
        _ => None,
    };
    let action = PresenceAction::new(&agent, &raw_action, point, ripple);
    let active = shared.enqueue_presence(PresenceCommand::Apply {
        session_id,
        action,
    });
    Ok(json!({
        "ok": true,
        "presence": shared.presence_mode.as_str(),
        "active": active
    }))
}

fn method_overlay_bar(
    shared: &Shared,
    params: &Map<String, Value>,
) -> Result<Value, DriverError> {
    let visible = opt_bool_value(params, "visible")?;
    let mode = opt_string(params, "mode")?;
    let label = opt_string(params, "label")?;
    let position = opt_string(params, "position")?;
    let has_update = visible.is_some() || mode.is_some() || label.is_some() || position.is_some();
    let (generation, active, window_id, bar) = {
        let mut overlay = lock_overlay(shared);
        if has_update {
            overlay.update_bar(visible, mode, label, position)?;
        }
        let bar = overlay.bar().clone();
        (
            overlay.generation(),
            overlay.active(),
            overlay.window_id(),
            bar,
        )
    };
    let bar_value = serde_json::to_value(&bar)
        .map_err(|error| DriverError::Internal(error.to_string()))?;
    Ok(json!({
        "ok": true,
        "generation": generation,
        "active": active,
        "windowId": window_id,
        "bar": bar_value,
        "visible": bar.visible,
        "mode": bar.mode,
        "label": bar.label,
        "position": bar.position
    }))
}

fn method_session_cleanup(shared: &Shared, params: &Map<String, Value>) -> Result<Value, DriverError> {
    let session_id = req_session(params)?;
    shared.enqueue_presence(PresenceCommand::ClearSession(session_id.clone()));
    let pids = opt_i32_array(params, "pids")?.unwrap_or_default();
    let pgids = opt_i32_array(params, "pgids")?.unwrap_or_default();
    let window_ids = opt_window_id_array(params, "windowIds")?.unwrap_or_default();

    let overlay_active = {
        let mut overlay = lock_overlay(shared);
        overlay.cleanup_session(&session_id)?;
        overlay.active()
    };
    let overlay_window_ids = {
        let overlay = lock_overlay(shared);
        overlay.window_ids()
    };

    let releases = {
        let mut sessions = lock_sessions(shared);
        let release = sessions.cleanup_session(&session_id);
        if release.is_empty() {
            Vec::new()
        } else {
            vec![release]
        }
    };
    let (released_keys, released_buttons) = release_backend_input(shared, &releases);
    if shared.backend == "wayland" {
        return Ok(json!({
            "closedWindows": [],
            "remainingWindows": [],
            "releasedKeys": released_keys,
            "releasedButtons": released_buttons,
            "overlayActive": overlay_active,
            "note": "Wayland session cleanup relies on the host session ledger and process groups/systemd slice; apps are reaped by the daemon, not by X11 WM_DELETE_WINDOW"
        }));
    }

    let matched = {
        let mut x11 = lock_x11(shared);
        let mut matched = x11.windows_for_session(&pids, &pgids, &window_ids)?;
        if !overlay_window_ids.is_empty() {
            matched.retain(|id| !overlay_window_ids.contains(id));
        }
        for &window_id in &matched {
            let _ = x11.send_delete_window(window_id);
        }
        matched
    };

    let deadline = Instant::now() + Duration::from_millis(400);
    let remaining = loop {
        let remaining: Vec<u32> = {
            let mut x11 = lock_x11(shared);
            matched
                .iter()
                .copied()
                .filter(|&window_id| x11.window_exists(window_id))
                .collect()
        };
        if remaining.is_empty() || Instant::now() >= deadline {
            break remaining;
        }
        thread::sleep(Duration::from_millis(25));
    };
    let closed: Vec<u32> = matched
        .iter()
        .copied()
        .filter(|window_id| !remaining.contains(window_id))
        .collect();

    Ok(json!({
        "closedWindows": closed,
        "remainingWindows": remaining,
        "releasedKeys": released_keys,
        "releasedButtons": released_buttons,
        "overlayActive": overlay_active
    }))
}

fn capture_screen_rgba(
    shared: &Shared,
    window_id: Option<u32>,
    region: Option<Rect>,
    include_overlay: bool,
) -> Result<(u32, u32, Vec<u8>), DriverError> {
    if shared.backend == "wayland" {
        return wayland_screenshot_rgba(shared, window_id, region, include_overlay);
    }
    if include_overlay {
        let mut x11 = lock_x11(shared);
        x11.capture_rgba(window_id, region)
    } else {
        let mut overlay = lock_overlay(shared);
        let guard = overlay.begin_capture();
        let result = {
            let mut x11 = lock_x11(shared);
            x11.capture_rgba(window_id, region)
        };
        guard.release();
        drop(overlay);
        result
    }
}

fn tile_diffs_to_json(diffs: &[TileDiff]) -> Value {
    Value::Array(
        diffs
            .iter()
            .map(|tile| {
                json!({
                    "x": tile.x,
                    "y": tile.y,
                    "width": tile.width,
                    "height": tile.height,
                    "changedPixels": tile.changed_pixels,
                })
            })
            .collect(),
    )
}

fn frame_delta_result_to_json(result: FrameDeltaResult) -> Value {
    let tiles: Vec<Value> = result
        .tiles
        .iter()
        .map(|tile| {
            let data = base64::engine::general_purpose::STANDARD.encode(&tile.data);
            json!({
                "x": tile.x,
                "y": tile.y,
                "width": tile.width,
                "height": tile.height,
                "changedPixels": tile.changed_pixels,
                "mimeType": tile.mime_type,
                "data": data,
            })
        })
        .collect();
    let mut value = json!({
        "type": if result.keyframe { "frame.keyframe" } else { "frame.delta" },
        "seq": result.seq,
        "keyframe": result.keyframe,
        "changed": result.changed,
        "width": result.width,
        "height": result.height,
        "timestampMs": result.timestamp_ms,
        "damageRects": tile_diffs_to_json(&result.damage_rects),
        "tiles": tiles,
    });
    if let Some(png) = &result.full_frame_png {
        let data = base64::engine::general_purpose::STANDARD.encode(png);
        value["fullFrame"] = Value::String(data.clone());
        value["fullFramePng"] = Value::String(data);
        value["fullFrameMimeType"] = json!("image/png");
    }
    value
}

fn method_frame_delta(shared: &Shared, params: &Map<String, Value>) -> Result<Value, DriverError> {
    let _session_id = opt_string(params, "sessionId")?;
    let since_seq = opt_u64(params, "sinceSeq")?;
    let force_keyframe = opt_bool(params, "keyframe", false)?;
    let tile_size = match opt_u32(params, "tileSize")? {
        None => 128,
        Some(0) => return Err(invalid_args("parameter 'tileSize' must be positive")),
        Some(value) => value,
    };
    let include_overlay = opt_bool(params, "includeOverlay", false)?;
    let (width, height, rgba) = capture_screen_rgba(shared, None, None, include_overlay)?;
    let result = {
        let mut stream = lock_frame_stream(shared);
        stream.push_frame(width, height, rgba, tile_size, force_keyframe, since_seq)?
    };
    Ok(frame_delta_result_to_json(result))
}

fn method_wait_for_change(
    shared: &Shared,
    params: &Map<String, Value>,
) -> Result<Value, DriverError> {
    let _session_id = opt_string(params, "sessionId")?;
    let since_seq = opt_u64(params, "sinceSeq")?;
    let timeout_ms = opt_u64(params, "timeoutMs")?.unwrap_or(3000).min(30_000);
    let poll_ms = opt_u64(params, "pollMs")?.unwrap_or(100).max(25);
    let min_changed_pixels = opt_u64(params, "minChangedPixels")?.unwrap_or(1).max(1);

    let baseline = if let Some(since) = since_seq {
        let stored = {
            let stream = lock_frame_stream(shared);
            stream
                .frame(since)
                .map(|frame| (frame.width, frame.height, frame.rgba.clone()))
        };
        match stored {
            Some(frame) => frame,
            None => capture_screen_rgba(shared, None, None, false)?,
        }
    } else {
        capture_screen_rgba(shared, None, None, false)?
    };
    let (baseline_width, baseline_height, baseline_rgba) = baseline;

    let start = Instant::now();
    let deadline = start + Duration::from_millis(timeout_ms);

    loop {
        let (width, height, rgba) = capture_screen_rgba(shared, None, None, false)?;
        let (changed_pixels, damage_rects) =
            if width != baseline_width || height != baseline_height {
                let total = width as u64 * height as u64;
                (
                    total,
                    vec![TileDiff {
                        x: 0,
                        y: 0,
                        width,
                        height,
                        changed_pixels: total,
                    }],
                )
            } else {
                let tiles = compute_dirty_tiles(&baseline_rgba, &rgba, width, height, 128);
                let total: u64 = tiles.iter().map(|tile| tile.changed_pixels).sum();
                (total, tiles)
            };

        if changed_pixels >= min_changed_pixels {
            let seq = lock_frame_stream(shared).latest_seq();
            let elapsed_ms = start.elapsed().as_millis() as u64;
            return Ok(json!({
                "changed": true,
                "seq": seq,
                "elapsedMs": elapsed_ms,
                "changedPixels": changed_pixels,
                "damageRects": tile_diffs_to_json(&damage_rects),
            }));
        }

        let now = Instant::now();
        if now >= deadline {
            let seq = lock_frame_stream(shared).latest_seq();
            let elapsed_ms = now.duration_since(start).as_millis() as u64;
            return Ok(json!({
                "changed": false,
                "seq": seq,
                "elapsedMs": elapsed_ms,
                "changedPixels": changed_pixels,
                "damageRects": tile_diffs_to_json(&damage_rects),
            }));
        }
        let remaining = deadline.saturating_duration_since(now);
        let sleep = Duration::from_millis(poll_ms).min(remaining);
        if !sleep.is_zero() {
            thread::sleep(sleep);
        }
    }
}

fn method_audio_status(
    _shared: &Shared,
    _params: &Map<String, Value>,
) -> Result<Value, DriverError> {
    serde_json::to_value(audio::AudioStatus::probe())
        .map_err(|error| DriverError::Internal(error.to_string()))
}

struct RpcBatchContext<'a> {
    shared: &'a Shared,
    session_id: String,
    lease_token: Option<String>,
}

impl RpcBatchContext<'_> {
    fn base_params(&self) -> Map<String, Value> {
        let mut params = Map::new();
        params.insert(
            "sessionId".to_string(),
            Value::String(self.session_id.clone()),
        );
        if let Some(token) = &self.lease_token {
            params.insert(
                "leaseToken".to_string(),
                Value::String(token.clone()),
            );
        }
        params
    }
}

impl BatchContext for RpcBatchContext<'_> {
    fn ensure_active(&mut self) -> Result<(), DriverError> {
        let sessions = lock_sessions(self.shared);
        self.shared
            .ensure_lease(&sessions, &self.session_id, self.lease_token.as_deref())
    }

    fn run_action(&mut self, action: &BatchAction) -> Result<Value, DriverError> {
        let mut params = self.base_params();
        match action {
            BatchAction::Click {
                x,
                y,
                ref_id,
                button,
                count,
                modifiers,
            } => {
                if let Some(ref_id) = ref_id {
                    params.insert("ref".to_string(), Value::String(ref_id.clone()));
                } else {
                    if let Some(x) = x {
                        params.insert("x".to_string(), json!(x));
                    }
                    if let Some(y) = y {
                        params.insert("y".to_string(), json!(y));
                    }
                }
                params.insert("button".to_string(), Value::String(button.clone()));
                params.insert("clickCount".to_string(), json!(count));
                if !modifiers.is_empty() {
                    params.insert("modifiers".to_string(), json!(modifiers));
                }
                method_click(self.shared, &params)
            }
            BatchAction::Move { x, y } => {
                params.insert("x".to_string(), json!(x));
                params.insert("y".to_string(), json!(y));
                method_move(self.shared, &params)
            }
            BatchAction::Drag {
                from_x,
                from_y,
                to_x,
                to_y,
                button,
                steps,
            } => {
                params.insert("fromX".to_string(), json!(from_x));
                params.insert("fromY".to_string(), json!(from_y));
                params.insert("toX".to_string(), json!(to_x));
                params.insert("toY".to_string(), json!(to_y));
                params.insert("button".to_string(), Value::String(button.clone()));
                params.insert("steps".to_string(), json!(steps));
                method_drag(self.shared, &params)
            }
            BatchAction::Scroll {
                x,
                y,
                delta_x,
                delta_y,
            } => {
                if let (Some(x), Some(y)) = (x, y) {
                    params.insert("x".to_string(), json!(x));
                    params.insert("y".to_string(), json!(y));
                }
                params.insert("deltaX".to_string(), json!(delta_x));
                params.insert("deltaY".to_string(), json!(delta_y));
                method_scroll(self.shared, &params)
            }
            BatchAction::TypeText { text, method } => {
                params.insert("text".to_string(), Value::String(text.clone()));
                params.insert("method".to_string(), Value::String(method.clone()));
                method_type_text_inner(self.shared, &params)
            }
            BatchAction::Key {
                key,
                modifiers,
                action,
            } => {
                params.insert("key".to_string(), Value::String(key.clone()));
                if !modifiers.is_empty() {
                    params.insert("modifiers".to_string(), json!(modifiers));
                }
                params.insert("action".to_string(), Value::String(action.clone()));
                method_key(self.shared, &params)
            }
            BatchAction::Wait { .. } => Ok(json!({"ok": true})),
        }
    }

    fn release_session_input(&mut self, session_id: &str) -> (Vec<String>, Vec<String>) {
        let releases = {
            let mut sessions = lock_sessions(self.shared);
            let release = sessions.drain_session_input(session_id);
            if release.is_empty() {
                Vec::new()
            } else {
                vec![release]
            }
        };
        if releases.is_empty() {
            return (Vec::new(), Vec::new());
        }
        release_backend_input(self.shared, &releases)
    }
}

fn preflight_batch_actions(
    x11: &X11Backend,
    actions: &[BatchAction],
) -> Result<(), DriverError> {
    for (index, action) in actions.iter().enumerate() {
        match action {
            BatchAction::Click { modifiers, .. } => {
                for modifier in modifiers {
                    let keysym = named_key_to_keysym(modifier).ok_or_else(|| {
                        invalid_args(format!(
                            "actions[{index}] unknown modifier name '{modifier}'"
                        ))
                    })?;
                    if x11.lookup_keysym(keysym).is_none() {
                        return Err(DriverError::UnsupportedCapability(format!(
                            "actions[{index}] no keycode is mapped for modifier '{modifier}'"
                        )));
                    }
                }
            }
            BatchAction::Key { key, modifiers, .. } => {
                let keysym = named_key_to_keysym(key).ok_or_else(|| {
                    invalid_args(format!("actions[{index}] unknown key name '{key}'"))
                })?;
                if x11.lookup_keysym(keysym).is_none() {
                    return Err(DriverError::UnsupportedCapability(format!(
                        "actions[{index}] no keycode is mapped for key '{key}'"
                    )));
                }
                for modifier in modifiers {
                    let keysym = named_key_to_keysym(modifier).ok_or_else(|| {
                        invalid_args(format!(
                            "actions[{index}] unknown modifier name '{modifier}'"
                        ))
                    })?;
                    if x11.lookup_keysym(keysym).is_none() {
                        return Err(DriverError::UnsupportedCapability(format!(
                            "actions[{index}] no keycode is mapped for modifier '{modifier}'"
                        )));
                    }
                }
            }
            BatchAction::TypeText { text, method } => {
                let characters: Vec<char> = text.chars().collect();
                let needs_remap = characters
                    .iter()
                    .any(|character| character_needs_remapping(x11, *character));
                let needs_clipboard = method == "clipboard"
                    || (method == "auto" && needs_remap && !x11.has_spare_keycode());
                if needs_clipboard {
                    if x11.lookup_keysym(KEYSYM_CONTROL_L).is_none() {
                        return Err(DriverError::UnsupportedCapability(format!(
                            "actions[{index}] no keycode is mapped for Control_L"
                        )));
                    }
                    let v_keysym = char_to_keysym('v').ok_or_else(|| {
                        DriverError::UnsupportedCapability(format!(
                            "actions[{index}] cannot map 'v' for clipboard paste"
                        ))
                    })?;
                    if x11.lookup_keysym(v_keysym).is_none() {
                        return Err(DriverError::UnsupportedCapability(format!(
                            "actions[{index}] no keycode is mapped for 'v'"
                        )));
                    }
                } else if method == "keyboard" && needs_remap && !x11.has_spare_keycode() {
                    for character in &characters {
                        if !character_needs_remapping(x11, *character) {
                            continue;
                        }
                        if char_to_keysym(*character).is_none() {
                            return Err(DriverError::UnsupportedCapability(format!(
                                "actions[{index}] cannot type character U+{:04X}",
                                *character as u32
                            )));
                        }
                        return Err(DriverError::UnsupportedCapability(format!(
                            "actions[{index}] no keycode is mapped for character U+{:04X}",
                            *character as u32
                        )));
                    }
                }
            }
            _ => {}
        }
    }
    Ok(())
}

fn method_actions_batch(
    shared: &Shared,
    params: &Map<String, Value>,
) -> Result<Value, DriverError> {
    let session_id = req_session(params)?;
    let lease_token = opt_string(params, "leaseToken")?;
    let Some(raw_actions) = params.get("actions") else {
        return Err(invalid_args("missing required array parameter 'actions'"));
    };
    let actions = parse_batch_actions(raw_actions)?;

    let now = Instant::now();
    {
        let mut sessions = lock_sessions(shared);
        for action in &actions {
            if let BatchAction::Click {
                ref_id: Some(ref_id),
                ..
            } = action
            {
                sessions.resolve_ref_entry(&session_id, ref_id, now)?;
            }
        }
    }
    if shared.backend != "wayland" {
        let x11 = lock_x11(shared);
        preflight_batch_actions(&x11, &actions)?;
    }

    let mut context = RpcBatchContext {
        shared,
        session_id: session_id.clone(),
        lease_token,
    };
    let result = execute_batch(&session_id, &actions, &mut context);
    let _ = finish_remapped_keycodes(shared);
    Ok(result)
}

fn format_iso8601(time: SystemTime) -> String {
    let duration = time.duration_since(UNIX_EPOCH).unwrap_or_default();
    let seconds = duration.as_secs() as i64;
    let millis = duration.subsec_millis();
    let days = seconds.div_euclid(86_400);
    let seconds_of_day = seconds.rem_euclid(86_400);
    let hour = seconds_of_day / 3_600;
    let minute = (seconds_of_day % 3_600) / 60;
    let second = seconds_of_day % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let day_of_era = z - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let mut year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_prime + 2) / 5 + 1;
    let month = month_prime + if month_prime < 10 { 3 } else { -9 };
    if month <= 2 {
        year += 1;
    }
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year, month, day, hour, minute, second, millis
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linux_containment_selection_detects_container_and_keeps_host_mode() {
        assert_eq!(
            select_linux_containment(false, None, false, None, false),
            LINUX_CONTAINMENT_HOST
        );
        assert_eq!(
            select_linux_containment(
                true,
                Some("1"),
                true,
                Some("/tmp/ridealong/init.sock"),
                true
            ),
            LINUX_CONTAINMENT_HOST
        );
        assert_eq!(
            select_linux_containment(false, Some("1"), false, None, false),
            LINUX_CONTAINMENT_CONTAINER
        );
        assert_eq!(
            select_linux_containment(false, None, true, None, false),
            LINUX_CONTAINMENT_CONTAINER
        );
        assert_eq!(
            select_linux_containment(false, None, false, Some("/tmp/ridealong/init.sock"), false),
            LINUX_CONTAINMENT_CONTAINER
        );
        assert_eq!(
            select_linux_containment(false, None, false, None, true),
            LINUX_CONTAINMENT_CONTAINER
        );
        assert_eq!(
            select_linux_containment(false, Some("0"), false, Some(""), false),
            LINUX_CONTAINMENT_HOST
        );
    }
}
