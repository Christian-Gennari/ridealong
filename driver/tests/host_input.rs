#![allow(dead_code)]

use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::io::Write;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use serde_json::json;

#[path = "../src/atspi.rs"]
mod atspi;
#[path = "../src/evdev.rs"]
mod evdev;
#[path = "../src/panic.rs"]
mod panic;
#[path = "../src/session.rs"]
mod session;
#[path = "../src/uinput.rs"]
mod uinput;
#[path = "../src/x11/mod.rs"]
mod x11;
use x11::raw_input;
#[path = "../src/wayland/mod.rs"]
mod wayland;

use evdev::{
    check_evdev_access, discover_physical_event_devices, is_virtual_input_device,
    physical_event_names,
};
use panic::{DoubleEscDetector, HumanActivityKind, PanicController};
use session::SessionManager;
use uinput::{UinputConfig, UinputDevice, UinputError};
use wayland::portal::RestoreTokenStore;
use wayland::windows::{parse_hyprland_clients_json, parse_sway_tree_json};

const BIN: &str = env!("CARGO_BIN_EXE_ridealong-desktop");
static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

struct TestDir {
    path: PathBuf,
}

impl TestDir {
    fn new(label: &str) -> Self {
        let counter = TEST_COUNTER.fetch_add(1, Ordering::SeqCst);
        let path = env::temp_dir().join(format!(
            "ridealong-host-input-test-{}-{}-{}",
            std::process::id(),
            label,
            counter
        ));
        fs::create_dir_all(&path).expect("create test directory");
        Self { path }
    }

    fn join(&self, name: &str) -> PathBuf {
        self.path.join(name)
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

struct ChildGuard {
    child: Option<Child>,
}

impl ChildGuard {
    fn new(child: Child) -> Self {
        Self { child: Some(child) }
    }

    fn wait_timeout(&mut self, timeout: Duration) -> Option<ExitStatus> {
        let deadline = Instant::now() + timeout;
        loop {
            let child = self.child.as_mut()?;
            match child.try_wait() {
                Ok(Some(status)) => {
                    self.child = None;
                    return Some(status);
                }
                Ok(None) => {}
                Err(_) => return None,
            }
            if Instant::now() >= deadline {
                return None;
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

#[test]
fn double_esc_triggers_within_window() {
    let mut detector = DoubleEscDetector::default();
    assert_eq!(detector.window(), Duration::from_millis(500));
    let base = Instant::now();
    assert!(!detector.on_key_event(true, true, base));
    assert!(!detector.on_key_event(true, false, base + Duration::from_millis(25)));
    let trigger_start = Instant::now();
    let triggered = detector.on_key_event(true, true, base + Duration::from_millis(50));
    let elapsed = trigger_start.elapsed();
    assert!(triggered, "down-up-down within 500ms must trigger");
    assert!(
        elapsed < Duration::from_millis(50),
        "double-Esc detection took {elapsed:?}"
    );
    // After triggering, a held repeat must not trigger another sequence.
    assert!(!detector.on_key_event(true, true, base + Duration::from_millis(60)));
}

#[test]
fn double_esc_ignores_auto_repeat_without_release() {
    let mut detector = DoubleEscDetector::new(Duration::from_millis(500));
    let base = Instant::now();
    assert!(!detector.on_key_event(true, true, base));
    assert!(!detector.on_key_event(true, true, base + Duration::from_millis(20)));
    assert!(!detector.on_key_event(true, true, base + Duration::from_millis(40)));
    assert!(!detector.on_key_event(true, true, base + Duration::from_millis(100)));
    // A proper release followed by a second down within the window is valid.
    assert!(!detector.on_key_event(true, false, base + Duration::from_millis(120)));
    assert!(detector.on_key_event(true, true, base + Duration::from_millis(150)));
}

#[test]
fn double_esc_ignores_slow_gap() {
    let mut detector = DoubleEscDetector::default();
    let base = Instant::now();
    assert!(!detector.on_key_event(true, true, base));
    assert!(!detector.on_key_event(true, false, base + Duration::from_millis(50)));
    assert!(!detector.on_key_event(true, true, base + Duration::from_millis(600)));
    // The slow second press becomes the first press of a new pair.
    assert!(!detector.on_key_event(true, false, base + Duration::from_millis(650)));
    assert!(detector.on_key_event(true, true, base + Duration::from_millis(700)));
}

#[test]
fn double_esc_resets_on_intervening_key() {
    let mut detector = DoubleEscDetector::default();
    let base = Instant::now();
    assert!(!detector.on_key_event(true, true, base));
    assert!(!detector.on_key_event(true, false, base + Duration::from_millis(20)));
    assert!(!detector.on_key_event(false, true, base + Duration::from_millis(40)));
    assert!(!detector.on_key_event(false, false, base + Duration::from_millis(45)));
    assert!(!detector.on_key_event(true, true, base + Duration::from_millis(60)));
    assert!(!detector.on_key_event(true, false, base + Duration::from_millis(80)));
    assert!(detector.on_key_event(true, true, base + Duration::from_millis(100)));
}

fn make_sysfs_tree(root: &Path) {
    // Physical device under devices/pci0000:00/...
    let physical_event = root.join(
        "devices/pci0000:00/0000:00:1d.0/usb1/1-1/input/input3/event3",
    );
    fs::create_dir_all(physical_event.parent().unwrap()).unwrap();
    fs::write(&physical_event, b"").unwrap();
    fs::write(
        physical_event.parent().unwrap().join("name"),
        "Logitech USB Keyboard\n",
    )
    .unwrap();
    let class_input = root.join("class/input");
    fs::create_dir_all(&class_input).unwrap();
    symlink(
        "../../devices/pci0000:00/0000:00:1d.0/usb1/1-1/input/input3/event3",
        class_input.join("event3"),
    )
    .unwrap();

    // Virtual device under devices/virtual/input/...
    let virtual_event = root.join("devices/virtual/input/input9/event9");
    fs::create_dir_all(virtual_event.parent().unwrap()).unwrap();
    fs::write(&virtual_event, b"").unwrap();
    fs::write(virtual_event.parent().unwrap().join("name"), "uinput\n").unwrap();
    symlink(
        "../../devices/virtual/input/input9/event9",
        class_input.join("event9"),
    )
    .unwrap();

    // class/input/eventX directory with a `device` symlink into virtual input.
    let virtual_device_dir = root.join("devices/virtual/input/input10");
    fs::create_dir_all(&virtual_device_dir).unwrap();
    fs::write(virtual_device_dir.join("event10"), b"").unwrap();
    let event10_class = class_input.join("event10");
    fs::create_dir_all(&event10_class).unwrap();
    symlink("../../../devices/virtual/input/input10", event10_class.join("device")).unwrap();

    // Physical-looking device that carries our uinput name/sysname.
    let own_event = root.join(
        "devices/pci0000:00/0000:00:1d.0/usb1/1-2/input/input42/event42",
    );
    fs::create_dir_all(own_event.parent().unwrap()).unwrap();
    fs::write(&own_event, b"").unwrap();
    fs::write(
        own_event.parent().unwrap().join("name"),
        "ridealong-virtual-input\n",
    )
    .unwrap();
    symlink(
        "../../devices/pci0000:00/0000:00:1d.0/usb1/1-2/input/input42/event42",
        class_input.join("event42"),
    )
    .unwrap();
}

#[test]
fn evdev_sysfs_filter_skips_virtual_and_own_uinput_devices() {
    let dir = TestDir::new("sysfs");
    let sysfs = dir.join("sys");
    let dev_input = dir.join("dev");
    make_sysfs_tree(&sysfs);
    fs::create_dir_all(&dev_input).unwrap();
    for name in ["event3", "event9", "event10", "event42", "mouse0"] {
        fs::write(dev_input.join(name), b"").unwrap();
    }

    assert!(!is_virtual_input_device(&sysfs, "event3", None));
    assert!(is_virtual_input_device(&sysfs, "event9", None));
    assert!(is_virtual_input_device(&sysfs, "event10", None));
    assert!(is_virtual_input_device(
        &sysfs,
        "event42",
        Some("ridealong-virtual-input")
    ));
    assert!(!is_virtual_input_device(&sysfs, "event42", None));
    assert!(is_virtual_input_device(&sysfs, "event42", Some("input42")));

    let devices = discover_physical_event_devices(
        &dev_input,
        &sysfs,
        Some("ridealong-virtual-input"),
    );
    assert_eq!(devices, vec![dev_input.join("event3")]);
    let names = physical_event_names(&dev_input, &sysfs, Some("ridealong-virtual-input"));
    assert_eq!(names, vec!["event3".to_string()]);

    let status = check_evdev_access(&dev_input);
    assert!(status.accessible);
    assert_eq!(status.readable_count, 4);
    assert_eq!(status.permission_denied_count, 0);
    assert!(status.remediation.is_empty());

    let missing = check_evdev_access(&dir.join("missing"));
    assert!(!missing.accessible);
    assert!(!missing.remediation.is_empty());
}

#[test]
fn panic_controller_human_priority_and_explicit_resume() {
    let controller = Arc::new(PanicController::new());
    let mut sessions = SessionManager::new();
    sessions.set_lease(Some("tok-1".to_string()), Some("s1".to_string()), false);
    let now = Instant::now();
    assert!(sessions.record_key_down("s1", 50, "Shift_L".to_string(), now));
    assert!(sessions.record_button_down("s1", 1, "left".to_string(), now));
    sessions
        .check_lease("s1", Some("tok-1"))
        .expect("lease initially valid");

    // Physical pointer motion immediately revokes the lease and returns held input.
    let releases = controller.trigger_human_activity(
        HumanActivityKind::PointerMotion,
        "physical mouse motion",
        &mut sessions,
    );
    assert_eq!(releases.len(), 1);
    assert_eq!(releases[0].session_id, "s1");
    assert_eq!(releases[0].keys, vec![(50u8, "Shift_L".to_string())]);
    assert_eq!(releases[0].buttons, vec![(1u8, "left".to_string())]);
    assert!(controller.is_human_active());
    assert!(sessions.is_locked());
    assert_eq!(
        sessions
            .check_lease("s1", Some("tok-1"))
            .unwrap_err()
            .machine_code(),
        "control_locked"
    );

    let snapshot = controller.snapshot();
    assert_eq!(snapshot["humanActive"], json!(true));
    assert!(snapshot["humanSince"].as_u64().unwrap() > 0);
    assert_eq!(snapshot["humanReason"], json!("physical mouse motion"));
    assert_eq!(snapshot["panicActive"], json!(false));
    let events = controller.events_since(0);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["kind"], json!("pointer_motion"));
    assert_eq!(events[0]["reason"], json!("physical mouse motion"));
    assert!(events[0]["timestampMs"].as_u64().unwrap() > 0);
    assert!(events[0]["seq"].as_u64().unwrap() >= 1);

    // Explicit resume only.
    let releases =
        controller.clear_human_active(&mut sessions, Some("tok-2".to_string()), Some("s1".to_string()));
    assert!(releases.is_empty());
    assert!(!controller.is_human_active());
    assert!(!sessions.is_locked());
    sessions
        .check_lease("s1", Some("tok-2"))
        .expect("lease valid after explicit resume");

    // Held drag button, then double-Esc panic.
    assert!(sessions.record_button_down("s1", 1, "left".to_string(), now));
    let releases = controller.trigger_panic_kind(
        HumanActivityKind::DoubleEsc,
        "double escape",
        &mut sessions,
    );
    assert_eq!(releases.len(), 1);
    assert_eq!(releases[0].buttons, vec![(1u8, "left".to_string())]);
    assert!(controller.is_human_active());
    assert!(controller.is_panic_active());
    let snapshot = controller.snapshot();
    assert_eq!(snapshot["panicActive"], json!(true));
    assert!(snapshot["panicAt"].as_u64().unwrap() > 0);
    assert_eq!(snapshot["panicReason"], json!("double escape"));
    assert_eq!(
        sessions
            .check_lease("s1", Some("tok-2"))
            .unwrap_err()
            .machine_code(),
        "control_locked"
    );

    // Clearing human-active without clearing panic keeps the lease locked.
    controller.clear_human_active(&mut sessions, Some("tok-3".to_string()), Some("s1".to_string()));
    assert!(!controller.is_human_active());
    assert!(controller.is_panic_active());
    assert!(sessions.is_locked());

    // Clearing panic resumes explicitly.
    controller.clear_panic(&mut sessions, Some("tok-3".to_string()), Some("s1".to_string()));
    assert!(!controller.is_panic_active());
    assert!(!controller.is_human_active());
    sessions
        .check_lease("s1", Some("tok-3"))
        .expect("lease valid after clear_panic");

    let panic_releases = controller.trigger_panic("stop button", &mut sessions);
    assert!(panic_releases.is_empty());
    let all_events = controller.events_since(0);
    let last = all_events.last().expect("panic event recorded");
    assert_eq!(last["kind"], json!("manual_panic"));
    assert_eq!(last["reason"], json!("stop button"));
}

#[test]
fn xinput2_helpers_filter_xtest_devices() {
    assert!(raw_input::is_xtest_device_name("Virtual core XTEST pointer"));
    assert!(raw_input::is_xtest_device_name("Virtual core XTEST keyboard"));
    assert!(raw_input::is_xtest_device_name("xtest device"));
    assert!(!raw_input::is_xtest_device_name("Logitech USB Optical Mouse"));
    assert!(!raw_input::is_xtest_device_name("AT Translated Set 2 keyboard"));

    let mut xtest_ids = HashSet::new();
    xtest_ids.insert(4);
    xtest_ids.insert(5);
    // Remote desktops inject through XTEST too, so XTEST sources can be human.
    assert!(raw_input::should_trigger_human_activity(4, &xtest_ids));
    assert!(raw_input::should_trigger_human_activity(5, &xtest_ids));
    assert!(raw_input::should_trigger_human_activity(6, &xtest_ids));
    assert!(raw_input::should_trigger_human_activity(
        9,
        &HashSet::new()
    ));

    // Only matching driver-injected events are suppressed.
    let tracker = raw_input::InjectionTracker::new();
    tracker.record(raw_input::InjectedInputKind::ButtonPress, 1);
    assert!(tracker.consume(raw_input::InjectedInputKind::ButtonPress, 1, 100));
    assert!(tracker.consume(raw_input::InjectedInputKind::ButtonPress, 1, 100), "duplicate master copy is suppressed");
    assert!(!tracker.consume(raw_input::InjectedInputKind::ButtonPress, 1, 200), "later external event is human");
    assert_eq!(tracker.pending_len(), 1);
}

#[test]
fn restore_token_store_atomic_0600_write_read_delete() {
    let dir = TestDir::new("restore-token");
    let token_path = dir.join("state/portal-restore-token");
    let store = RestoreTokenStore::new(&token_path);
    assert_eq!(store.load().expect("load missing token"), None);

    store.save("token-abc-123").expect("save token");
    let metadata = fs::metadata(&token_path).expect("token metadata");
    assert_eq!(metadata.permissions().mode() & 0o777, 0o600);
    assert_eq!(
        store.load().expect("load token"),
        Some("token-abc-123".to_string())
    );
    let entries: Vec<_> = fs::read_dir(token_path.parent().unwrap())
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().to_string())
        .collect();
    assert_eq!(entries, vec!["portal-restore-token".to_string()]);

    store.save("token-xyz-789").expect("overwrite token");
    let metadata = fs::metadata(&token_path).expect("token metadata after overwrite");
    assert_eq!(metadata.permissions().mode() & 0o777, 0o600);
    assert_eq!(
        store.load().expect("load overwritten token"),
        Some("token-xyz-789".to_string())
    );

    store.delete().expect("delete token");
    assert_eq!(store.load().expect("load deleted token"), None);
    store.delete().expect("delete missing token is idempotent");
    assert!(!token_path.exists());
}

#[test]
fn sway_tree_parser_extracts_windows_and_focus() {
    let tree = r#"{
        "id": 1,
        "type": "root",
        "name": "root",
        "rect": {"x": 0, "y": 0, "width": 1920, "height": 1080},
        "focused": false,
        "nodes": [
            {
                "id": 2,
                "type": "output",
                "name": "HDMI-1",
                "focused": false,
                "nodes": [
                    {
                        "id": 3,
                        "type": "workspace",
                        "name": "1:web",
                        "focused": false,
                        "nodes": [
                            {
                                "id": 10,
                                "type": "con",
                                "name": "Firefox",
                                "app_id": "firefox",
                                "pid": 1234,
                                "focused": true,
                                "rect": {"x": 10, "y": 20, "width": 800, "height": 600},
                                "nodes": [],
                                "floating_nodes": []
                            },
                            {
                                "id": 11,
                                "type": "con",
                                "name": "XTerm",
                                "window": 123,
                                "window_properties": {"class": "XTerm", "title": "xterm"},
                                "pid": 5678,
                                "focused": false,
                                "rect": {"x": 100, "y": 200, "width": 400, "height": 300},
                                "nodes": [],
                                "floating_nodes": []
                            }
                        ],
                        "floating_nodes": []
                    }
                ]
            }
        ]
    }"#;
    let parsed = parse_sway_tree_json(tree).expect("parse Sway tree");
    assert_eq!(parsed.compositor, "sway");
    assert_eq!(parsed.bridge, "sway-ipc");
    assert_eq!(parsed.active_window_id, Some(10));
    assert_eq!(parsed.windows.len(), 2);
    let firefox = &parsed.windows[0];
    assert_eq!(firefox.id, 10);
    assert_eq!(firefox.title, "Firefox");
    assert_eq!(firefox.app_id, "firefox");
    assert_eq!(firefox.wm_class, "firefox");
    assert_eq!(firefox.pid, Some(1234));
    assert_eq!(firefox.bounds.x, 10);
    assert_eq!(firefox.bounds.y, 20);
    assert_eq!(firefox.bounds.width, 800);
    assert_eq!(firefox.bounds.height, 600);
    assert!(firefox.focused);
    assert_eq!(firefox.workspace.as_deref(), Some("1:web"));
    let xterm = &parsed.windows[1];
    assert_eq!(xterm.id, 11);
    assert_eq!(xterm.wm_class, "XTerm");
    assert_eq!(xterm.app_id, "XTerm");
    assert_eq!(xterm.pid, Some(5678));
    assert!(!xterm.focused);
}

#[test]
fn hyprland_clients_parser_extracts_windows_and_focus() {
    let clients = r#"[
        {
            "address": "0x55aa",
            "at": [10, 20],
            "size": [800, 600],
            "workspace": {"id": 1, "name": "1"},
            "class": "firefox",
            "title": "Mozilla Firefox",
            "pid": 1234,
            "focusHistoryID": 0
        },
        {
            "address": "0x55bb",
            "at": [0, 0],
            "size": [300, 200],
            "workspace": {"id": 1, "name": "1"},
            "class": "kitty",
            "title": "Terminal",
            "pid": 4321,
            "focusHistoryID": 2
        }
    ]"#;
    let parsed = parse_hyprland_clients_json(clients).expect("parse Hyprland clients");
    assert_eq!(parsed.compositor, "hyprland");
    assert_eq!(parsed.bridge, "hyprland-ipc");
    assert_eq!(parsed.active_window_id, Some(0x55aa));
    assert_eq!(parsed.windows.len(), 2);
    let firefox = &parsed.windows[0];
    assert_eq!(firefox.id, 0x55aa);
    assert_eq!(firefox.title, "Mozilla Firefox");
    assert_eq!(firefox.wm_class, "firefox");
    assert_eq!(firefox.app_id, "firefox");
    assert_eq!(firefox.pid, Some(1234));
    assert_eq!(firefox.bounds.x, 10);
    assert_eq!(firefox.bounds.y, 20);
    assert_eq!(firefox.bounds.width, 800);
    assert_eq!(firefox.bounds.height, 600);
    assert!(firefox.focused);
    assert_eq!(firefox.workspace.as_deref(), Some("1"));
    assert!(!parsed.windows[1].focused);

    let active = wayland::windows::parse_hyprland_activewindow_json(
        r#"{"address": "0x55bb", "class": "kitty"}"#,
    )
    .expect("parse active window");
    assert_eq!(active, Some(0x55bb));
}

#[test]
fn wayland_compositor_detection_and_uinput_missing_error() {
    let mut env = HashMap::new();
    env.insert("XDG_CURRENT_DESKTOP".to_string(), "sway".to_string());
    assert_eq!(wayland::detect_wayland_compositor(&env), "sway");
    env.insert("XDG_CURRENT_DESKTOP".to_string(), "KDE".to_string());
    assert_eq!(wayland::detect_wayland_compositor(&env), "kwin");
    env.insert("XDG_CURRENT_DESKTOP".to_string(), "GNOME".to_string());
    assert_eq!(wayland::detect_wayland_compositor(&env), "gnome");

    let error = UinputDevice::open_at(
        Path::new("/nonexistent/ridealong-test/uinput"),
        UinputConfig::default(),
    )
    .err()
    .expect("missing uinput path must error");
    match error {
        UinputError::Unavailable(message) => assert!(
            message.contains("uinput"),
            "unexpected error message: {message}"
        ),
        other => panic!("expected Unavailable error, got {other:?}"),
    }
}

fn make_fake_systemctl(dir: &Path) -> PathBuf {
    let script = dir.join("fake-systemctl");
    fs::write(
        &script,
        "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$FAKE_SYSTEMCTL_LOG\"\n",
    )
    .expect("write fake systemctl");
    fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
    script
}

fn accept_keeper_connection(listener: &UnixListener, timeout: Duration) -> UnixStream {
    listener.set_nonblocking(true).unwrap();
    let deadline = Instant::now() + timeout;
    loop {
        match listener.accept() {
            Ok((stream, _)) => {
                let _ = stream.set_nonblocking(false);
                return stream;
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                if Instant::now() >= deadline {
                    panic!("keeper did not connect within {timeout:?}");
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(error) => panic!("accept failed: {error}"),
        }
    }
}

fn wait_for_file(path: &Path, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if path.exists() {
            return true;
        }
        thread::sleep(Duration::from_millis(10));
    }
    path.exists()
}

#[test]
fn keeper_stops_slice_after_abrupt_socket_close() {
    let dir = TestDir::new("keeper-crash");
    let sock = dir.join("watch.sock");
    let listener = UnixListener::bind(&sock).expect("bind watch socket");
    let log = dir.join("systemctl-args.log");
    let script = make_fake_systemctl(&dir.path);
    let cgroup = dir.join("cgroup");
    fs::create_dir_all(&cgroup).unwrap();
    fs::write(cgroup.join("cgroup.kill"), b"").unwrap();

    let child = Command::new(BIN)
        .args([
            "keeper",
            "--slice",
            "ridealong-test.slice",
            "--watch-sock",
            sock.to_str().unwrap(),
            "--cgroup-path",
            cgroup.to_str().unwrap(),
            "--grace-ms",
            "50",
            "--systemctl-bin",
            script.to_str().unwrap(),
        ])
        .env("FAKE_SYSTEMCTL_LOG", &log)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn keeper");
    let mut child = ChildGuard::new(child);

    let stream = accept_keeper_connection(&listener, Duration::from_secs(1));
    drop(stream);

    assert!(
        wait_for_file(&log, Duration::from_secs(1)),
        "fake systemctl was not invoked within 1s"
    );
    let args = fs::read_to_string(&log).expect("read fake systemctl log");
    let args: Vec<&str> = args.lines().collect();
    assert_eq!(args, vec!["--user", "stop", "ridealong-test.slice"]);
    assert_eq!(
        fs::read_to_string(cgroup.join("cgroup.kill")).unwrap(),
        "1"
    );
    let status = child
        .wait_timeout(Duration::from_secs(1))
        .expect("keeper should exit");
    assert!(status.success(), "keeper exited with {status:?}");
    let _ = child;
}

#[test]
fn keeper_disarm_exits_cleanly_without_stopping_slice() {
    let dir = TestDir::new("keeper-disarm");
    let sock = dir.join("watch.sock");
    let listener = UnixListener::bind(&sock).expect("bind watch socket");
    let log = dir.join("systemctl-args.log");
    let script = make_fake_systemctl(&dir.path);

    let child = Command::new(BIN)
        .args([
            "keeper",
            "--slice",
            "ridealong-test.slice",
            "--watch-sock",
            sock.to_str().unwrap(),
            "--grace-ms",
            "50",
            "--systemctl-bin",
            script.to_str().unwrap(),
        ])
        .env("FAKE_SYSTEMCTL_LOG", &log)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn keeper");
    let mut child = ChildGuard::new(child);

    let mut stream = accept_keeper_connection(&listener, Duration::from_secs(1));
    stream
        .write_all(b"{\"op\":\"disarm\"}\n")
        .expect("write disarm");
    stream.flush().expect("flush disarm");
    drop(stream);

    let status = child
        .wait_timeout(Duration::from_secs(1))
        .expect("keeper should exit after disarm");
    assert!(status.success(), "keeper exited with {status:?}");
    thread::sleep(Duration::from_millis(250));
    assert!(
        !log.exists(),
        "fake systemctl must not be invoked after disarm"
    );
    let _ = child;
}
