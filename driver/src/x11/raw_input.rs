#![allow(dead_code)]

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use x11rb::connection::Connection;
use x11rb::protocol::xinput::{self, ConnectionExt as _};
use x11rb::protocol::xproto::ConnectionExt as _;
use x11rb::protocol::Event;
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as _;

use crate::panic::{
    DoubleEscDetector, HumanActivityKind, HumanReleaseCallback, PanicController,
};
use crate::session::{HeldRelease, SessionManager};

pub const KEYSYM_ESCAPE_X11: u32 = 0xff1b;

/// XInput2 XTEST slave devices report names containing "XTEST" (for example
/// "Virtual core XTEST pointer" and "Virtual core XTEST keyboard").
pub fn is_xtest_device_name(name: &str) -> bool {
    name.to_ascii_lowercase().contains("xtest")
}

/// Raw events from XTEST slave IDs are synthetic XTest injection and must not
/// count as human activity. Every other source triggers human priority.
pub fn should_trigger_human_activity(source_id: u16, xtest_ids: &HashSet<u16>) -> bool {
    !xtest_ids.contains(&source_id)
}

pub fn query_xtest_device_ids(conn: &RustConnection) -> Result<HashSet<u16>, String> {
    let reply = conn
        .xinput_xi_query_device(0u16)
        .map_err(|error| format!("XInput2 XIQueryDevice request failed: {error}"))?
        .reply()
        .map_err(|error| format!("XInput2 XIQueryDevice failed: {error}"))?;
    let mut ids = HashSet::new();
    for info in &reply.infos {
        let name = String::from_utf8_lossy(&info.name);
        if is_xtest_device_name(&name) {
            ids.insert(info.deviceid);
        }
    }
    Ok(ids)
}

fn escape_keycodes(conn: &RustConnection) -> Result<HashSet<u32>, String> {
    let setup = conn.setup();
    let min_keycode = setup.min_keycode;
    let max_keycode = setup.max_keycode;
    let count = max_keycode.saturating_sub(min_keycode).saturating_add(1);
    let reply = conn
        .get_keyboard_mapping(min_keycode, count)
        .map_err(|error| format!("get keyboard mapping failed: {error}"))?
        .reply()
        .map_err(|error| format!("get keyboard mapping failed: {error}"))?;
    let per_keycode = reply.keysyms_per_keycode.max(1) as usize;
    let mut codes = HashSet::new();
    for (index, chunk) in reply.keysyms.chunks(per_keycode).enumerate() {
        if chunk.iter().any(|&keysym| keysym == KEYSYM_ESCAPE_X11) {
            let keycode = min_keycode.wrapping_add(index as u8) as u32;
            if keycode <= max_keycode as u32 {
                codes.insert(keycode);
            }
        }
    }
    Ok(codes)
}

fn lock_sessions(sessions: &Arc<Mutex<SessionManager>>) -> std::sync::MutexGuard<'_, SessionManager> {
    sessions
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn emit_human_activity(
    panic: &Arc<PanicController>,
    sessions: &Arc<Mutex<SessionManager>>,
    on_release: &HumanReleaseCallback,
    kind: HumanActivityKind,
    reason: String,
) {
    let releases = {
        let mut guard = lock_sessions(sessions);
        panic.trigger_human_activity(kind, reason, &mut guard)
    };
    on_release(&releases);
}

fn emit_panic(
    panic: &Arc<PanicController>,
    sessions: &Arc<Mutex<SessionManager>>,
    on_release: &HumanReleaseCallback,
    kind: HumanActivityKind,
    reason: String,
) -> Vec<HeldRelease> {
    let releases = {
        let mut guard = lock_sessions(sessions);
        panic.trigger_panic_kind(kind, reason, &mut guard)
    };
    on_release(&releases);
    releases
}

fn handle_raw_event(
    event: Event,
    xtest_ids: &HashSet<u16>,
    escape_codes: &HashSet<u32>,
    detector: &mut DoubleEscDetector,
    panic: &Arc<PanicController>,
    sessions: &Arc<Mutex<SessionManager>>,
    on_release: &HumanReleaseCallback,
) {
    match event {
        Event::XinputRawKeyPress(raw) => {
            if !should_trigger_human_activity(raw.sourceid, xtest_ids) {
                return;
            }
            let keycode = raw.detail;
            let now = Instant::now();
            if escape_codes.contains(&keycode) {
                if detector.on_key_event(true, true, now) {
                    let _ = emit_panic(
                        panic,
                        sessions,
                        on_release,
                        HumanActivityKind::DoubleEsc,
                        "double escape".to_string(),
                    );
                    return;
                }
                emit_human_activity(
                    panic,
                    sessions,
                    on_release,
                    HumanActivityKind::KeyPress,
                    format!("physical X11 key {keycode} press"),
                );
            } else {
                detector.on_key_event(false, true, now);
                emit_human_activity(
                    panic,
                    sessions,
                    on_release,
                    HumanActivityKind::KeyPress,
                    format!("physical X11 key {keycode} press"),
                );
            }
        }
        Event::XinputRawKeyRelease(raw) => {
            if !should_trigger_human_activity(raw.sourceid, xtest_ids) {
                return;
            }
            let keycode = raw.detail;
            let now = Instant::now();
            if escape_codes.contains(&keycode) {
                detector.on_key_event(true, false, now);
            } else {
                detector.on_key_event(false, false, now);
            }
            emit_human_activity(
                panic,
                sessions,
                on_release,
                HumanActivityKind::KeyRelease,
                format!("physical X11 key {keycode} release"),
            );
        }
        Event::XinputRawButtonPress(raw) => {
            if !should_trigger_human_activity(raw.sourceid, xtest_ids) {
                return;
            }
            emit_human_activity(
                panic,
                sessions,
                on_release,
                HumanActivityKind::ButtonPress,
                format!("physical X11 button {} press", raw.detail),
            );
        }
        Event::XinputRawButtonRelease(raw) => {
            if !should_trigger_human_activity(raw.sourceid, xtest_ids) {
                return;
            }
            emit_human_activity(
                panic,
                sessions,
                on_release,
                HumanActivityKind::ButtonRelease,
                format!("physical X11 button {} release", raw.detail),
            );
        }
        Event::XinputRawMotion(raw) => {
            if !should_trigger_human_activity(raw.sourceid, xtest_ids) {
                return;
            }
            emit_human_activity(
                panic,
                sessions,
                on_release,
                HumanActivityKind::PointerMotion,
                "physical X11 pointer motion".to_string(),
            );
        }
        _ => {}
    }
}

/// XInput2 raw-input monitor running on its own X11 connection thread.
/// It ignores events originating from XTEST slave devices and routes all
/// other physical input into human-priority handling and double-Escape panic.
pub struct RawInputMonitor {
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl RawInputMonitor {
    pub fn start(
        display: &str,
        panic: Arc<PanicController>,
        sessions: Arc<Mutex<SessionManager>>,
        on_release: HumanReleaseCallback,
    ) -> Result<Self, String> {
        let (conn, screen_num) = x11rb::connect(Some(display))
            .map_err(|error| format!("failed to connect XInput2 monitor to '{display}': {error}"))?;
        let root = conn
            .setup()
            .roots
            .get(screen_num)
            .ok_or_else(|| format!("X display '{display}' has no screen {screen_num}"))?
            .root;

        conn.xinput_xi_query_version(2, 2)
            .map_err(|error| format!("XInput2 is unavailable: {error}"))?
            .reply()
            .map_err(|error| format!("XInput2 XIQueryVersion failed: {error}"))?;

        let xtest_ids = query_xtest_device_ids(&conn)?;
        let escape_codes = escape_keycodes(&conn)?;

        let mask = xinput::XIEventMask::RAW_MOTION
            | xinput::XIEventMask::RAW_KEY_PRESS
            | xinput::XIEventMask::RAW_KEY_RELEASE
            | xinput::XIEventMask::RAW_BUTTON_PRESS
            | xinput::XIEventMask::RAW_BUTTON_RELEASE;
        let masks = [xinput::EventMask {
            deviceid: 0,
            mask: vec![mask],
        }];
        conn.xinput_xi_select_events(root, &masks)
            .map_err(|error| format!("XInput2 select raw events failed: {error}"))?
            .check()
            .map_err(|error| format!("XInput2 select raw events failed: {error}"))?;
        conn.sync()
            .map_err(|error| format!("XInput2 initial sync failed: {error}"))?;

        let stop = Arc::new(AtomicBool::new(false));
        let thread_stop = Arc::clone(&stop);
        let handle = thread::Builder::new()
            .name("ridealong-xinput2-raw".to_string())
            .spawn(move || {
                let mut detector = DoubleEscDetector::default();
                while !thread_stop.load(Ordering::Relaxed) {
                    match conn.poll_for_event() {
                        Ok(Some(event)) => {
                            handle_raw_event(
                                event,
                                &xtest_ids,
                                &escape_codes,
                                &mut detector,
                                &panic,
                                &sessions,
                                &on_release,
                            );
                        }
                        Ok(None) => {
                            thread::sleep(Duration::from_millis(5));
                        }
                        Err(_) => break,
                    }
                }
                // Dropping `conn` closes the dedicated X11 connection.
            })
            .map_err(|error| format!("failed to spawn XInput2 monitor thread: {error}"))?;

        Ok(Self {
            stop,
            handle: Some(handle),
        })
    }

    pub fn stop(mut self) {
        self.stop_inner();
    }

    fn stop_inner(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for RawInputMonitor {
    fn drop(&mut self) {
        self.stop_inner();
    }
}
