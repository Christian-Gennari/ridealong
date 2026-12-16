#![allow(dead_code)]

use std::collections::{HashSet, VecDeque};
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

/// Every raw event can be human input. On real desktops remote-desktop tools
/// (x11vnc, xrdp, NoMachine, Chrome Remote Desktop) inject through XTEST too,
/// so XTEST devices are not ignored wholesale. The driver records the events
/// it injects itself in an `InjectionTracker` and ignores only those matches.
pub fn should_trigger_human_activity(_source_id: u16, _xtest_ids: &HashSet<u16>) -> bool {
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InjectedInputKind {
    KeyPress,
    KeyRelease,
    ButtonPress,
    ButtonRelease,
    Motion,
}

impl InjectedInputKind {
    pub fn from_event_type(event_type: u8) -> Option<Self> {
        match event_type {
            2 => Some(Self::KeyPress),
            3 => Some(Self::KeyRelease),
            4 => Some(Self::ButtonPress),
            5 => Some(Self::ButtonRelease),
            6 => Some(Self::Motion),
            _ => None,
        }
    }
}

#[derive(Debug, Clone)]
struct PendingInjection {
    kind: InjectedInputKind,
    detail: u32,
    target: Option<(i16, i16)>,
    recorded_at: Instant,
    raw_time: Option<u32>,
}

/// Tracks XTest events emitted by the driver itself, so the XInput2 monitor
/// can tell them apart from XTEST events injected by a remote human.
#[derive(Clone, Default)]
pub struct InjectionTracker {
    pending: Arc<Mutex<VecDeque<PendingInjection>>>,
}

impl InjectionTracker {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, VecDeque<PendingInjection>> {
        self.pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn prune(queue: &mut VecDeque<PendingInjection>, now: Instant) {
        while let Some(front) = queue.front() {
            if now.saturating_duration_since(front.recorded_at) > INJECTION_MATCH_WINDOW
                || now < front.recorded_at
            {
                queue.pop_front();
            } else {
                break;
            }
        }
    }

    /// Record an XTest event before the request is sent to the X server.
    pub fn record(&self, kind: InjectedInputKind, detail: u32) {
        self.record_with_target(kind, detail, None);
    }

    /// Record an XTest pointer motion with its target screen coordinates.
    pub fn record_motion(&self, x: i16, y: i16) {
        self.record_with_target(InjectedInputKind::Motion, 0, Some((x, y)));
    }

    fn record_with_target(
        &self,
        kind: InjectedInputKind,
        detail: u32,
        target: Option<(i16, i16)>,
    ) {
        let now = Instant::now();
        let mut queue = self.lock();
        Self::prune(&mut queue, now);
        queue.push_back(PendingInjection {
            kind,
            detail,
            target,
            recorded_at: now,
            raw_time: None,
        });
    }

    /// True when an XInput2 motion event is the pointer arriving at a
    /// coordinate the driver itself injected (XTest absolute move).
    pub fn is_self_motion_at(&self, x: i32, y: i32) -> bool {
        let now = Instant::now();
        let mut queue = self.lock();
        Self::prune(&mut queue, now);
        queue.iter().any(|pending| {
            pending.kind == InjectedInputKind::Motion
                && pending.target.map(|(tx, ty)| {
                    (x - tx as i32).abs() <= 1 && (y - ty as i32).abs() <= 1
                }) == Some(true)
        })
    }

    /// True when an XInput2 motion event shares its server timestamp with a
    /// raw motion event already matched to a driver injection. The slave
    /// device copy can report the pointer's previous coordinates.
    pub fn was_self_motion_time(&self, raw_time: u32) -> bool {
        let now = Instant::now();
        let mut queue = self.lock();
        Self::prune(&mut queue, now);
        queue.iter().any(|pending| {
            pending.kind == InjectedInputKind::Motion && pending.raw_time == Some(raw_time)
        })
    }

    /// Consume a matching self-injected event. XInput2 delivers one XTest
    /// event twice (slave and master device copies with the same server
    /// timestamp); both copies are suppressed. Returns true when the raw event
    /// belongs to the driver and must not trigger human priority.
    pub fn consume(&self, kind: InjectedInputKind, detail: u32, raw_time: u32) -> bool {
        let now = Instant::now();
        let mut queue = self.lock();
        Self::prune(&mut queue, now);
        if let Some(index) = queue.iter().position(|pending| {
            pending.kind == kind && pending.detail == detail && pending.raw_time.is_none()
        }) {
            queue[index].raw_time = Some(raw_time);
            return true;
        }
        queue.iter().any(|pending| {
            pending.kind == kind && pending.detail == detail && pending.raw_time == Some(raw_time)
        })
    }

    pub fn pending_len(&self) -> usize {
        self.lock().len()
    }
}

const INJECTION_MATCH_WINDOW: Duration = Duration::from_millis(1500);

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
        if chunk.contains(&KEYSYM_ESCAPE_X11) {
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

fn is_self_injected(
    source_id: u16,
    xtest_ids: &HashSet<u16>,
    injections: &InjectionTracker,
    kind: InjectedInputKind,
    detail: u32,
    raw_time: u32,
) -> bool {
    xtest_ids.contains(&source_id) && injections.consume(kind, detail, raw_time)
}

struct RawEventContext<'a> {
    xtest_ids: &'a HashSet<u16>,
    injections: &'a InjectionTracker,
    escape_codes: &'a HashSet<u32>,
    detector: &'a mut DoubleEscDetector,
    panic: &'a Arc<PanicController>,
    sessions: &'a Arc<Mutex<SessionManager>>,
    on_release: &'a HumanReleaseCallback,
}

fn handle_raw_event(event: Event, ctx: &mut RawEventContext<'_>) {
    let xtest_ids = ctx.xtest_ids;
    let injections = ctx.injections;
    let escape_codes = ctx.escape_codes;
    let detector = &mut *ctx.detector;
    let panic = ctx.panic;
    let sessions = ctx.sessions;
    let on_release = ctx.on_release;
    match event {
        Event::XinputRawKeyPress(raw) => {
            if !should_trigger_human_activity(raw.sourceid, xtest_ids) {
                return;
            }
            if is_self_injected(
                raw.sourceid,
                xtest_ids,
                injections,
                InjectedInputKind::KeyPress,
                raw.detail,
                raw.time,
            ) {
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
            if is_self_injected(
                raw.sourceid,
                xtest_ids,
                injections,
                InjectedInputKind::KeyRelease,
                raw.detail,
                raw.time,
            ) {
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
            if is_self_injected(
                raw.sourceid,
                xtest_ids,
                injections,
                InjectedInputKind::ButtonPress,
                raw.detail,
                raw.time,
            ) {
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
            if is_self_injected(
                raw.sourceid,
                xtest_ids,
                injections,
                InjectedInputKind::ButtonRelease,
                raw.detail,
                raw.time,
            ) {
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
            if is_self_injected(
                raw.sourceid,
                xtest_ids,
                injections,
                InjectedInputKind::Motion,
                raw.detail,
                raw.time,
            ) {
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
        Event::XinputMotion(motion) => {
            // XWarpPointer (used by xdotool and some remote desktop tools)
            // moves the master pointer without emitting a raw slave event.
            if !xtest_ids.contains(&motion.sourceid) {
                return;
            }
            let x = motion.root_x / 65_536;
            let y = motion.root_y / 65_536;
            if injections.is_self_motion_at(x, y) || injections.was_self_motion_time(motion.time) {
                return;
            }
            emit_human_activity(
                panic,
                sessions,
                on_release,
                HumanActivityKind::PointerMotion,
                "X11 pointer motion".to_string(),
            );
        }
        _ => {}
    }
}

/// XInput2 raw-input monitor running on its own X11 connection thread.
/// It routes physical and remote-desktop (XTEST) input into human-priority
/// handling and double-Escape panic, ignoring only XTest events the driver
/// injected itself.
pub struct RawInputMonitor {
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl RawInputMonitor {
    pub fn start(
        display: &str,
        injections: InjectionTracker,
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
            | xinput::XIEventMask::RAW_BUTTON_RELEASE
            | xinput::XIEventMask::MOTION;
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
                            let mut ctx = RawEventContext {
                                xtest_ids: &xtest_ids,
                                injections: &injections,
                                escape_codes: &escape_codes,
                                detector: &mut detector,
                                panic: &panic,
                                sessions: &sessions,
                                on_release: &on_release,
                            };
                            handle_raw_event(event, &mut ctx);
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
