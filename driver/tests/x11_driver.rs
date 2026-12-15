use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde_json::{json, Value};
use x11rb::connection::Connection;
use x11rb::protocol::Event;
use x11rb::protocol::xproto::{
    AtomEnum, ConnectionExt as _, CreateWindowAux, EventMask, PropMode, WindowClass,
};
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as _;

#[path = "../src/session.rs"]
#[allow(dead_code)]
mod session;

use session::{DriverError, SessionManager, SnapshotRef, Rect};

const BIN: &str = env!("CARGO_BIN_EXE_ridealong-desktop");
static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

#[test]
fn session_manager_lease_state_machine_and_release() {
    let mut manager = SessionManager::new();
    manager
        .check_lease("s1", None)
        .expect("unlocked manager allows input");

    assert!(manager
        .set_lease(Some("tok-1".to_string()), Some("s1".to_string()), false)
        .is_empty());
    manager
        .check_lease("s1", Some("tok-1"))
        .expect("owner with matching token is allowed");
    assert!(matches!(
        manager.check_lease("s1", None),
        Err(DriverError::ControlLocked(_))
    ));
    assert_eq!(
        manager.check_lease("s1", None).unwrap_err().machine_code(),
        "control_locked"
    );
    assert!(matches!(
        manager.check_lease("s2", Some("tok-1")),
        Err(DriverError::ControlLocked(_))
    ));

    let now = Instant::now();
    assert!(manager.record_key_down("s1", 50, "Shift_L".to_string(), now));
    assert!(!manager.record_key_down("s1", 50, "Shift_L".to_string(), now));
    assert_eq!(manager.held_key_names("s1"), vec!["Shift_L".to_string()]);

    let releases = manager.set_lease(Some("tok-2".to_string()), Some("s2".to_string()), false);
    assert_eq!(releases.len(), 1);
    assert_eq!(releases[0].session_id, "s1");
    assert_eq!(releases[0].keys[0].1, "Shift_L");
    assert!(manager.held_key_names("s1").is_empty());
    manager
        .check_lease("s2", Some("tok-2"))
        .expect("new owner is allowed");

    manager.record_button_down("s1", 1, "left".to_string(), now);
    manager.record_button_down("2-session", 3, "right".to_string(), now);
    let releases = manager.lease_revoke(Some("panic".to_string()));
    assert!(manager.is_locked());
    assert_eq!(manager.lease_reason(), Some("panic"));
    assert!(matches!(
        manager.check_lease("s2", Some("tok-2")),
        Err(DriverError::ControlLocked(_))
    ));
    let released_buttons: Vec<String> = releases
        .iter()
        .flat_map(|release| release.buttons.iter().map(|(_, name)| name.clone()))
        .collect();
    assert!(released_buttons.contains(&"left".to_string()));
    assert!(released_buttons.contains(&"right".to_string()));
    assert!(manager.held_button_names("s1").is_empty());
    assert!(manager.held_button_names("2-session").is_empty());

    let releases = manager.set_lease(None, None, false);
    assert!(releases.is_empty());
    manager
        .check_lease("any-session", None)
        .expect("unlocked lease allows any session");
}

#[test]
fn session_manager_snapshot_refs_expire_and_become_stale() {
    let mut manager = SessionManager::with_timeouts(Duration::from_secs(10), Duration::from_secs(1));
    let now = Instant::now();
    let refs = vec![
        SnapshotRef {
            role: "window".to_string(),
            name: "First".to_string(),
            bounds: Rect {
                x: 0,
                y: 0,
                width: 100,
                height: 80,
            },
            window_id: 10,
        },
        SnapshotRef {
            role: "button".to_string(),
            name: "OK".to_string(),
            bounds: Rect {
                x: 20,
                y: 30,
                width: 40,
                height: 20,
            },
            window_id: 10,
        },
    ];
    let (generation, names, _expires_at) = manager.assign_snapshot("s1", now, refs);
    assert_eq!(generation, 1);
    assert_eq!(names, vec!["e1".to_string(), "e2".to_string()]);
    assert_eq!(
        manager.resolve_ref_center("s1", "e1", now).unwrap(),
        (50, 40)
    );
    assert_eq!(
        manager.resolve_ref_center("s1", "e2", now).unwrap(),
        (40, 40)
    );
    let error = manager.resolve_ref_center("s1", "e99", now).unwrap_err();
    assert_eq!(error.machine_code(), "stale_ref");
    assert!(matches!(error, DriverError::StaleRef(_)));

    let (generation2, names2, _) = manager.assign_snapshot(
        "s1",
        now,
        vec![SnapshotRef {
            role: "window".to_string(),
            name: "Second".to_string(),
            bounds: Rect {
                x: 5,
                y: 6,
                width: 10,
                height: 10,
            },
            window_id: 11,
        }],
    );
    assert_eq!(generation2, 2);
    assert_eq!(names2, vec!["e3".to_string()]);
    assert!(matches!(
        manager.resolve_ref_center("s1", "e1", now),
        Err(DriverError::StaleRef(_))
    ));
    assert_eq!(
        manager.resolve_ref_center("s1", "e3", now).unwrap(),
        (10, 11)
    );
    let later = now + Duration::from_secs(2);
    assert!(matches!(
        manager.resolve_ref_center("s1", "e3", later),
        Err(DriverError::StaleRef(_))
    ));
    assert_eq!(manager.snapshot_generation("s1"), None);
}

#[test]
fn session_manager_held_watchdog_and_cleanup() {
    let mut manager = SessionManager::with_timeouts(Duration::from_millis(50), Duration::from_secs(120));
    let now = Instant::now();
    assert!(manager.record_key_down("s1", 50, "Shift_L".to_string(), now));
    assert!(manager.record_button_down("s1", 1, "left".to_string(), now));
    assert!(manager.is_key_held("s1", 50));
    assert!(manager.is_button_held("s1", 1));

    assert!(manager.drain_expired(now + Duration::from_millis(25)).is_empty());
    let released = manager.drain_expired(now + Duration::from_millis(60));
    assert_eq!(released.len(), 1);
    assert_eq!(released[0].keys, vec![(50, "Shift_L".to_string())]);
    assert_eq!(released[0].buttons, vec![(1, "left".to_string())]);
    assert!(!manager.is_key_held("s1", 50));
    assert!(!manager.is_button_held("s1", 1));

    manager.record_key_down("cleanup-session", 36, "Return".to_string(), now);
    manager.record_button_down("cleanup-session", 3, "right".to_string(), now);
    let release = manager.cleanup_session("cleanup-session");
    assert_eq!(release.keys, vec![(36, "Return".to_string())]);
    assert_eq!(release.buttons, vec![(3, "right".to_string())]);
    assert!(manager.held_key_names("cleanup-session").is_empty());
    assert!(manager.drain_session_input("missing").is_empty());
}

struct TestDir {
    path: PathBuf,
}

impl TestDir {
    fn new(label: &str) -> Self {
        let counter = TEST_COUNTER.fetch_add(1, Ordering::SeqCst);
        let path = env::temp_dir().join(format!(
            "ridealong-x11-test-{}-{}-{}",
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

    fn id(&self) -> u32 {
        self.child.as_ref().expect("child is present").id()
    }

    fn try_wait(&mut self) -> Option<ExitStatus> {
        let child = self.child.as_mut()?;
        match child.try_wait() {
            Ok(Some(status)) => {
                self.child = None;
                Some(status)
            }
            Ok(None) => None,
            Err(_) => None,
        }
    }

    fn wait_timeout(&mut self, timeout: Duration) -> Option<ExitStatus> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(status) = self.try_wait() {
                return Some(status);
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

struct XvfbGuard {
    child: Child,
    display: String,
    number: u32,
}

impl Drop for XvfbGuard {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = fs::remove_file(format!("/tmp/.X{}-lock", self.number));
        let _ = fs::remove_file(format!("/tmp/.X11-unix/X{}", self.number));
    }
}

fn command_exists(name: &str) -> bool {
    env::var_os("PATH")
        .map(|paths| env::split_paths(&paths).any(|dir| dir.join(name).is_file()))
        .unwrap_or(false)
}

fn start_xvfb() -> Option<XvfbGuard> {
    if !command_exists("Xvfb") {
        return None;
    }
    let start = 98u32;
    for offset in 0..80u32 {
        let number = start + ((std::process::id() + offset * 7) % 60) + offset;
        let display = format!(":{number}");
        let socket_path = format!("/tmp/.X11-unix/X{number}");
        let lock_path = format!("/tmp/.X{number}-lock");
        if Path::new(&socket_path).exists() || Path::new(&lock_path).exists() {
            continue;
        }
        let child = match Command::new("Xvfb")
            .arg(&display)
            .args(["-screen", "0", "1024x768x24", "-nolisten", "tcp", "-ac"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            Ok(child) => child,
            Err(_) => continue,
        };
        let mut guard = XvfbGuard {
            child,
            display: display.clone(),
            number,
        };
        let deadline = Instant::now() + Duration::from_secs(4);
        loop {
            if let Ok(Some(_status)) = guard.child.try_wait() {
                break;
            }
            if Path::new(&socket_path).exists() {
                return Some(guard);
            }
            if Instant::now() >= deadline {
                let _ = guard.child.kill();
                let _ = guard.child.wait();
                let _ = fs::remove_file(&lock_path);
                let _ = fs::remove_file(&socket_path);
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
    }
    None
}

fn connect_socket(path: &Path, timeout: Duration) -> UnixStream {
    let deadline = Instant::now() + timeout;
    loop {
        match UnixStream::connect(path) {
            Ok(stream) => return stream,
            Err(error) => {
                if Instant::now() >= deadline {
                    panic!("could not connect to {}: {error}", path.display());
                }
                thread::sleep(Duration::from_millis(20));
            }
        }
    }
}

struct RpcClient {
    stream: UnixStream,
    reader: BufReader<UnixStream>,
    next_id: u64,
}

impl RpcClient {
    fn connect(path: &Path) -> Self {
        let stream = connect_socket(path, Duration::from_secs(5));
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .expect("set read timeout");
        stream
            .set_write_timeout(Some(Duration::from_secs(10)))
            .expect("set write timeout");
        let reader = BufReader::new(stream.try_clone().expect("clone stream"));
        Self {
            stream,
            reader,
            next_id: 0,
        }
    }

    fn send(&mut self, method: &str, params: Option<Value>) -> Value {
        self.next_id += 1;
        let id = self.next_id;
        let mut request = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method
        });
        if let Some(params) = params {
            request["params"] = params;
        }
        let mut line = serde_json::to_string(&request).expect("serialize request");
        line.push('\n');
        self.stream
            .write_all(line.as_bytes())
            .expect("write request");
        self.stream.flush().expect("flush request");
        let mut response = String::new();
        let count = self
            .reader
            .read_line(&mut response)
            .expect("read response");
        assert!(count > 0, "connection closed while waiting for {method}");
        let value: Value = serde_json::from_str(response.trim())
            .unwrap_or_else(|error| panic!("invalid JSON response {response:?}: {error}"));
        assert_eq!(value["jsonrpc"], "2.0");
        assert_eq!(value["id"], json!(id));
        value
    }

    fn result(&mut self, method: &str, params: Option<Value>) -> Value {
        let response = self.send(method, params);
        if let Some(error) = response.get("error") {
            panic!("{method} failed: {error}");
        }
        response
            .get("result")
            .cloned()
            .unwrap_or_else(|| panic!("{method} response missing result: {response}"))
    }

    fn error(&mut self, method: &str, params: Option<Value>) -> Value {
        let response = self.send(method, params);
        assert!(
            response.get("result").is_none(),
            "{method} unexpectedly succeeded: {response}"
        );
        response
            .get("error")
            .cloned()
            .unwrap_or_else(|| panic!("{method} response missing error: {response}"))
    }
}

fn intern(conn: &RustConnection, name: &str) -> u32 {
    conn.intern_atom(false, name.as_bytes())
        .expect("intern atom request")
        .reply()
        .expect("intern atom reply")
        .atom
}

struct TestWindow {
    conn: RustConnection,
    root: u32,
    window: u32,
    wm_protocols: u32,
    wm_delete: u32,
}

impl TestWindow {
    fn create(display: &str) -> Self {
        let (conn, screen_num) =
            x11rb::connect(Some(display)).expect("connect test X11 client");
        let screen = conn.setup().roots[screen_num].clone();
        let window = conn.generate_id().expect("generate window id");
        let aux = CreateWindowAux::new()
            .background_pixel(screen.black_pixel)
            .event_mask(
                EventMask::STRUCTURE_NOTIFY
                    | EventMask::EXPOSURE
                    | EventMask::KEY_PRESS
                    | EventMask::KEY_RELEASE
                    | EventMask::BUTTON_PRESS
                    | EventMask::BUTTON_RELEASE,
            );
        conn.create_window(
            screen.root_depth,
            window,
            screen.root,
            50,
            60,
            300,
            200,
            0,
            WindowClass::INPUT_OUTPUT,
            screen.root_visual,
            &aux,
        )
        .expect("create window request")
        .check()
        .expect("create window");

        let net_wm_name = intern(&conn, "_NET_WM_NAME");
        let utf8_string = intern(&conn, "UTF8_STRING");
        let net_wm_pid = intern(&conn, "_NET_WM_PID");
        let wm_protocols = intern(&conn, "WM_PROTOCOLS");
        let wm_delete = intern(&conn, "WM_DELETE_WINDOW");
        let wm_class = u32::from(AtomEnum::WM_CLASS);

        conn.change_property8(
            PropMode::REPLACE,
            window,
            net_wm_name,
            utf8_string,
            b"Test Window",
        )
        .expect("change _NET_WM_NAME")
        .check()
        .expect("set _NET_WM_NAME");
        conn.change_property8(
            PropMode::REPLACE,
            window,
            wm_class,
            u32::from(AtomEnum::STRING),
            b"testwin\0TestWin\0",
        )
        .expect("change WM_CLASS")
        .check()
        .expect("set WM_CLASS");
        conn.change_property32(
            PropMode::REPLACE,
            window,
            net_wm_pid,
            u32::from(AtomEnum::CARDINAL),
            &[std::process::id()],
        )
        .expect("change _NET_WM_PID")
        .check()
        .expect("set _NET_WM_PID");
        conn.change_property32(
            PropMode::REPLACE,
            window,
            wm_protocols,
            u32::from(AtomEnum::ATOM),
            &[wm_delete],
        )
        .expect("change WM_PROTOCOLS")
        .check()
        .expect("set WM_PROTOCOLS");
        conn.map_window(window)
            .expect("map window request")
            .check()
            .expect("map window");
        conn.sync().expect("sync test window");
        thread::sleep(Duration::from_millis(30));
        Self {
            conn,
            root: screen.root,
            window,
            wm_protocols,
            wm_delete,
        }
    }

    fn keymap_lookup(&self, keysym: u32) -> Option<u8> {
        let setup = self.conn.setup();
        let min = setup.min_keycode;
        let max = setup.max_keycode;
        let reply = self
            .conn
            .get_keyboard_mapping(min, max - min + 1)
            .expect("keyboard mapping request")
            .reply()
            .expect("keyboard mapping reply");
        let per = reply.keysyms_per_keycode.max(1) as usize;
        for column in 0..per.min(2) {
            for (index, chunk) in reply.keysyms.chunks(per).enumerate() {
                if chunk.get(column) == Some(&keysym) {
                    return Some(min.wrapping_add(index as u8));
                }
            }
        }
        None
    }

    fn key_is_down(&self, keycode: u8) -> bool {
        let reply = self
            .conn
            .query_keymap()
            .expect("query keymap request")
            .reply()
            .expect("query keymap reply");
        let byte = reply.keys[(keycode / 8) as usize];
        byte & (1 << (keycode % 8)) != 0
    }

    fn pointer(&self) -> (i16, i16, u16) {
        let reply = self
            .conn
            .query_pointer(self.root)
            .expect("query pointer request")
            .reply()
            .expect("query pointer reply");
        (reply.root_x, reply.root_y, u16::from(reply.mask))
    }

    fn wait_for_close_message(&mut self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            while let Ok(Some(event)) = self.conn.poll_for_event() {
                if let Event::ClientMessage(message) = event {
                    if message.type_ == self.wm_protocols
                        && message.format == 32
                        && message.data.as_data32()[0] == self.wm_delete
                    {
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
}

fn decode_png_dimensions(data_base64: &str) -> (Vec<u8>, u32, u32) {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_base64.as_bytes())
        .expect("decode screenshot base64");
    assert!(
        bytes.len() > 24 && bytes[..8] == [137, 80, 78, 71, 13, 10, 26, 10],
        "invalid PNG signature"
    );
    let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    (bytes, width, height)
}

#[test]
fn x11_driver_serves_under_xvfb() {
    let Some(xvfb) = start_xvfb() else {
        eprintln!("skipping Xvfb integration test: Xvfb is not available in PATH");
        return;
    };
    let dir = TestDir::new("serve");
    let socket_path = dir.join("desktop.sock");

    let child = Command::new(BIN)
        .arg("serve")
        .arg("--socket")
        .arg(&socket_path)
        .arg("--display")
        .arg(&xvfb.display)
        .arg("--backend")
        .arg("auto")
        .env(
            "DBUS_SESSION_BUS_ADDRESS",
            "unix:path=/tmp/ridealong-test-no-session-bus",
        )
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn ridealong-desktop serve");
    let mut server = ChildGuard::new(child);

    let mut client = RpcClient::connect(&socket_path);

    let capabilities = client.result("capabilities", None);
    assert_eq!(capabilities["backend"], "x11");
    assert_eq!(capabilities["display"], xvfb.display.as_str());
    assert_eq!(capabilities["width"], 1024);
    assert_eq!(capabilities["height"], 768);
    assert_eq!(capabilities["atspi"], false);
    assert_eq!(capabilities["xtest"], true);
    assert_eq!(capabilities["overlay"], false);
    assert!(capabilities["xshm"].is_boolean());

    let screenshot = client.result("screenshot", Some(json!({"sessionId": "s1"})));
    assert_eq!(screenshot["mimeType"], "image/png");
    assert_eq!(screenshot["width"], 1024);
    assert_eq!(screenshot["height"], 768);
    let (_, png_width, png_height) =
        decode_png_dimensions(screenshot["dataBase64"].as_str().expect("base64 string"));
    assert_eq!((png_width, png_height), (1024, 768));

    if !command_exists("xclip") {
        let initial = client.result("clipboard_get", Some(json!({"sessionId": "s1"})));
        assert_eq!(initial["text"], "");
        let set = client.result(
            "clipboard_set",
            Some(json!({"sessionId": "s1", "text": "hello"})),
        );
        assert_eq!(set["ok"], true);
        assert_eq!(set["previousText"], "");
        let got = client.result("clipboard_get", Some(json!({"sessionId": "s1"})));
        assert_eq!(got["text"], "hello");
        let restored = client.result(
            "clipboard_restore",
            Some(json!({
                "sessionId": "s1",
                "expectedCurrent": "hello",
                "restoreText": ""
            })),
        );
        assert_eq!(restored["restored"], true);
        let got = client.result("clipboard_get", Some(json!({"sessionId": "s1"})));
        assert_eq!(got["text"], "");

        client.result(
            "clipboard_set",
            Some(json!({"sessionId": "s1", "text": "agent-copy"})),
        );
        let not_restored = client.result(
            "clipboard_restore",
            Some(json!({
                "sessionId": "s1",
                "expectedCurrent": "human-copy",
                "restoreText": "old"
            })),
        );
        assert_eq!(not_restored["restored"], false);
        let got = client.result("clipboard_get", Some(json!({"sessionId": "s1"})));
        assert_eq!(got["text"], "agent-copy");
    }

    let mut window = TestWindow::create(&xvfb.display);
    let window_id = window.window;

    let windows = client.result("windows", Some(json!({"sessionId": "s1"})));
    let listed = windows["windows"]
        .as_array()
        .expect("windows array")
        .iter()
        .find(|entry| entry["id"] == window_id)
        .unwrap_or_else(|| panic!("test window not listed: {windows}"));
    assert_eq!(listed["title"], "Test Window");
    assert_eq!(listed["wmClass"], "TestWin");
    assert_eq!(listed["pid"], std::process::id());
    assert_eq!(listed["bounds"]["x"], 50);
    assert_eq!(listed["bounds"]["y"], 60);
    assert_eq!(listed["bounds"]["width"], 300);
    assert_eq!(listed["bounds"]["height"], 200);
    assert_eq!(listed["focused"], false);

    let focused = client.result(
        "focus_window",
        Some(json!({"sessionId": "s1", "windowId": window_id})),
    );
    assert_eq!(focused["ok"], true);
    let windows = client.result("windows", Some(json!({"sessionId": "s1"})));
    assert_eq!(windows["activeWindowId"], window_id);
    let listed = windows["windows"]
        .as_array()
        .expect("windows array")
        .iter()
        .find(|entry| entry["id"] == window_id)
        .expect("focused window listed");
    assert_eq!(listed["focused"], true);

    let window_shot = client.result(
        "screenshot",
        Some(json!({"sessionId": "s1", "windowId": window_id})),
    );
    assert_eq!(window_shot["width"], 300);
    assert_eq!(window_shot["height"], 200);
    let (_, window_png_width, window_png_height) =
        decode_png_dimensions(window_shot["dataBase64"].as_str().expect("base64 string"));
    assert_eq!((window_png_width, window_png_height), (300, 200));

    let snapshot = client.result("snapshot", Some(json!({"sessionId": "s1"})));
    assert_eq!(snapshot["generation"], 1);
    assert!(snapshot["capturedAt"].as_str().is_some());
    assert_eq!(snapshot["screen"]["width"], 1024);
    assert_eq!(snapshot["screen"]["height"], 768);
    assert_eq!(snapshot["activeWindowId"], window_id);
    let tree = snapshot["tree"].as_array().expect("tree array");
    let node = tree
        .iter()
        .find(|entry| entry["windowId"] == window_id)
        .unwrap_or_else(|| panic!("window fallback node missing: {snapshot}"));
    let first_ref = node["ref"].as_str().expect("ref string").to_string();
    assert_eq!(node["role"], "window");
    assert_eq!(node["name"], "Test Window");
    assert_eq!(node["bounds"]["x"], 50);
    assert_eq!(node["bounds"]["width"], 300);
    assert!(node["actions"]
        .as_array()
        .expect("actions array")
        .contains(&json!("activate")));
    assert!(node["states"]
        .as_array()
        .expect("states array")
        .contains(&json!("focused")));

    let by_ref = client.result(
        "click",
        Some(json!({"sessionId": "s1", "ref": first_ref, "button": "left"})),
    );
    assert_eq!(by_ref["ok"], true);
    let (px, py, _) = window.pointer();
    assert_eq!((px, py), (200, 160));

    let unknown_ref = client.error(
        "click",
        Some(json!({"sessionId": "s1", "ref": "e999"})),
    );
    assert_eq!(unknown_ref["data"]["code"], "stale_ref");

    let snapshot2 = client.result("snapshot", Some(json!({"sessionId": "s1"})));
    assert_eq!(snapshot2["generation"], 2);
    let stale = client.error(
        "click",
        Some(json!({"sessionId": "s1", "ref": first_ref})),
    );
    assert_eq!(stale["data"]["code"], "stale_ref");

    let moved = client.result(
        "move",
        Some(json!({"sessionId": "s1", "x": 100, "y": 100})),
    );
    assert_eq!(moved["ok"], true);
    let (px, py, _) = window.pointer();
    assert_eq!((px, py), (100, 100));

    while let Ok(Some(_event)) = window.conn.poll_for_event() {}
    let typed = client.result(
        "type_text",
        Some(json!({"sessionId": "s1", "text": "Hi!"})),
    );
    assert_eq!(typed["ok"], true);
    let expected_h = window.keymap_lookup(b'h' as u32).expect("h keycode");
    let expected_i = window.keymap_lookup(b'i' as u32).expect("i keycode");
    let expected_bang = window.keymap_lookup(b'1' as u32).expect("1 keycode");
    let deadline = Instant::now() + Duration::from_secs(1);
    let mut seen_keycodes = Vec::new();
    while seen_keycodes.len() < 3 && Instant::now() < deadline {
        while let Ok(Some(event)) = window.conn.poll_for_event() {
            if let Event::KeyPress(key) = event {
                seen_keycodes.push(key.detail);
            }
        }
        if seen_keycodes.len() < 3 {
            thread::sleep(Duration::from_millis(10));
        }
    }
    assert!(
        seen_keycodes.contains(&expected_h),
        "typed H keycode {expected_h} not seen in {seen_keycodes:?}"
    );
    assert!(
        seen_keycodes.contains(&expected_i),
        "typed i keycode {expected_i} not seen in {seen_keycodes:?}"
    );
    assert!(
        seen_keycodes.contains(&expected_bang),
        "typed ! keycode {expected_bang} not seen in {seen_keycodes:?}"
    );
    let shift_keycode = window.keymap_lookup(0xffe1).expect("Shift_L keycode");
    assert!(
        !window.key_is_down(shift_keycode),
        "type_text left Shift_L held"
    );

    let click = client.result(
        "click",
        Some(json!({"sessionId": "s1", "x": 120, "y": 130, "button": "right", "count": 2})),
    );
    assert_eq!(click["ok"], true);
    let (px, py, _) = window.pointer();
    assert_eq!((px, py), (120, 130));

    let invalid_key = client.error(
        "key",
        Some(json!({"sessionId": "s1", "key": "NotARealKey"})),
    );
    assert_eq!(invalid_key["code"], -32602);
    assert_eq!(invalid_key["data"]["code"], "invalid_args");

    let key_down = client.result(
        "key",
        Some(json!({"sessionId": "s1", "key": "Shift_L", "action": "down"})),
    );
    assert_eq!(key_down["ok"], true);
    assert!(
        window.key_is_down(shift_keycode),
        "Shift_L should be held in XQueryKeymap"
    );
    let released = client.result(
        "release_input",
        Some(json!({"sessionId": "s1"})),
    );
    assert!(released["releasedKeys"]
        .as_array()
        .expect("releasedKeys array")
        .contains(&json!("Shift_L")));
    assert!(
        !window.key_is_down(shift_keycode),
        "release_input did not release Shift_L"
    );

    let lease = client.result(
        "lease_set",
        Some(json!({
            "leaseToken": "tok-1",
            "ownerSessionId": "s1",
            "locked": false
        })),
    );
    assert_eq!(lease["ok"], true);
    let wrong_token = client.error(
        "click",
        Some(json!({"sessionId": "s1", "leaseToken": "bad", "x": 10, "y": 10})),
    );
    assert_eq!(wrong_token["data"]["code"], "control_locked");
    let wrong_owner = client.error(
        "click",
        Some(json!({"sessionId": "s2", "leaseToken": "tok-1", "x": 10, "y": 10})),
    );
    assert_eq!(wrong_owner["data"]["code"], "control_locked");
    let allowed = client.result(
        "click",
        Some(json!({"sessionId": "s1", "leaseToken": "tok-1", "x": 140, "y": 140})),
    );
    assert_eq!(allowed["ok"], true);

    let socket_for_thread = socket_path.clone();
    let drag_thread = thread::spawn(move || {
        let mut drag_client = RpcClient::connect(&socket_for_thread);
        drag_client.send(
            "drag",
            Some(json!({
                "sessionId": "s1",
                "leaseToken": "tok-1",
                "fromX": 100,
                "fromY": 100,
                "toX": 300,
                "toY": 300,
                "button": "left",
                "steps": 30
            })),
        )
    });
    thread::sleep(Duration::from_millis(110));
    let revoked = client.result("lease_revoke", Some(json!({"reason": "test revoke"})));
    assert_eq!(revoked["ok"], true);
    let dragged = drag_thread.join().expect("drag thread joins");
    assert_eq!(
        dragged["error"]["data"]["code"], "control_locked",
        "drag should fail with control_locked after revoke: {dragged}"
    );
    let (_, _, pointer_mask) = window.pointer();
    assert_eq!(
        pointer_mask & u16::from(x11rb::protocol::xproto::KeyButMask::BUTTON1),
        0,
        "revoke left button held after drag abort"
    );
    let locked_click = client.error(
        "click",
        Some(json!({"sessionId": "s1", "x": 10, "y": 10})),
    );
    assert_eq!(locked_click["data"]["code"], "control_locked");

    let unlock = client.result(
        "lease_set",
        Some(json!({
            "leaseToken": null,
            "ownerSessionId": null,
            "locked": false
        })),
    );
    assert_eq!(unlock["ok"], true);

    let pre_cleanup_key = client.result(
        "key",
        Some(json!({"sessionId": "s1", "key": "Shift_L", "action": "down"})),
    );
    assert_eq!(pre_cleanup_key["ok"], true);
    assert!(window.key_is_down(shift_keycode));

    let socket_for_cleanup = socket_path.clone();
    let cleanup_thread = thread::spawn(move || {
        let mut cleanup_client = RpcClient::connect(&socket_for_cleanup);
        cleanup_client.send(
            "session_cleanup",
            Some(json!({
                "sessionId": "s1",
                "pids": [std::process::id()],
                "windowIds": [window_id]
            })),
        )
    });
    let got_close = window.wait_for_close_message(Duration::from_secs(1));
    assert!(got_close, "session_cleanup did not send WM_DELETE_WINDOW");
    window
        .conn
        .destroy_window(window_id)
        .expect("destroy window request")
        .check()
        .expect("destroy window");
    window.conn.sync().expect("sync destroy");
    let cleanup = cleanup_thread.join().expect("cleanup thread joins");
    if let Some(error) = cleanup.get("error") {
        panic!("session_cleanup failed: {error}");
    }
    let cleanup = cleanup["result"].clone();
    assert!(
        cleanup["closedWindows"]
            .as_array()
            .expect("closedWindows array")
            .contains(&json!(window_id)),
        "cleanup result: {cleanup}"
    );
    assert!(cleanup["remainingWindows"]
        .as_array()
        .expect("remainingWindows array")
        .is_empty());
    assert!(cleanup["releasedKeys"]
        .as_array()
        .expect("releasedKeys array")
        .contains(&json!("Shift_L")));
    assert!(
        !window.key_is_down(shift_keycode),
        "session_cleanup did not release Shift_L"
    );

    let windows_after = client.result("windows", Some(json!({"sessionId": "s1"})));
    assert!(
        !windows_after["windows"]
            .as_array()
            .expect("windows array")
            .iter()
            .any(|entry| entry["id"] == window_id),
        "destroyed window remained listed: {windows_after}"
    );

    let shutdown_key = client.result(
        "key",
        Some(json!({"sessionId": "shutdown-session", "key": "Shift_L", "action": "down"})),
    );
    assert_eq!(shutdown_key["ok"], true);
    assert!(window.key_is_down(shift_keycode));
    let server_pid = server.id() as i32;
    let kill_result = unsafe { libc::kill(server_pid, libc::SIGTERM) };
    assert_eq!(
        kill_result,
        0,
        "failed to signal server: {}",
        std::io::Error::last_os_error()
    );
    let status = server
        .wait_timeout(Duration::from_secs(3))
        .expect("server should exit after SIGTERM");
    assert!(status.success(), "server exited with {status:?}");
    assert!(
        !socket_path.exists(),
        "desktop socket must be removed on shutdown"
    );
    assert!(
        !window.key_is_down(shift_keycode),
        "SIGTERM shutdown did not release held keys"
    );
}
