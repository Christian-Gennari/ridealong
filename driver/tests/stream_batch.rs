use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Cursor, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde_json::{json, Value};
use x11rb::connection::Connection;
use x11rb::protocol::xproto::{ConnectionExt as _, CreateGCAux, Rectangle};
use x11rb::wrapper::ConnectionExt as _;

#[path = "../src/session.rs"]
#[allow(dead_code)]
mod session;

#[path = "../src/x11/damage.rs"]
#[allow(dead_code)]
mod damage_impl;

mod x11 {
    pub mod damage {
        pub use crate::damage_impl::*;
    }
}

#[path = "../src/capture/stream.rs"]
#[allow(dead_code)]
mod stream_impl;

mod capture {
    pub mod stream {
        pub use crate::stream_impl::*;
    }
}

#[path = "../src/input/actions.rs"]
#[allow(dead_code)]
mod actions_impl;

mod input {
    pub mod actions {
        pub use crate::actions_impl::*;
    }
}

#[path = "../src/audio.rs"]
#[allow(dead_code)]
mod audio;

use capture::stream::{FrameStreamState, FRAME_BUFFER_CAPACITY};
use input::actions::{execute_batch, parse_batch_actions, BatchAction, BatchContext};
use session::{DriverError, Rect};
use x11::damage::{compute_dirty_tiles, encode_rgba_crop_png};

fn make_rgba(width: u32, height: u32, color: [u8; 4]) -> Vec<u8> {
    let mut buffer = Vec::with_capacity((width as usize) * (height as usize) * 4);
    for _ in 0..(width as usize * height as usize) {
        buffer.extend_from_slice(&color);
    }
    buffer
}

fn paint_rect(rgba: &mut [u8], width: u32, x: u32, y: u32, w: u32, h: u32, color: [u8; 4]) {
    for row in y..y + h {
        for column in x..x + w {
            let index = ((row as usize * width as usize) + column as usize) * 4;
            rgba[index..index + 4].copy_from_slice(&color);
        }
    }
}

fn assert_png_data(data: &[u8]) {
    assert!(
        data.len() > 24 && data[..8] == [137, 80, 78, 71, 13, 10, 26, 10],
        "expected PNG data, got {} bytes",
        data.len()
    );
}

// ---------------------------------------------------------------------------
// Pure damage / crop tests
// ---------------------------------------------------------------------------

#[test]
fn compute_dirty_tiles_identical_frames_have_zero_diffs() {
    let frame = make_rgba(256, 256, [10, 20, 30, 255]);
    let diffs = compute_dirty_tiles(&frame, &frame.clone(), 256, 256, 128);
    assert!(diffs.is_empty(), "identical frames must have no dirty tiles");

    // RGB buffers are also supported.
    let rgb = vec![7u8; 32 * 32 * 3];
    let diffs = compute_dirty_tiles(&rgb, &rgb.clone(), 32, 32, 128);
    assert!(diffs.is_empty());
}

#[test]
fn compute_dirty_tiles_single_patch_has_exact_tile_and_pixel_count() {
    let prev = make_rgba(256, 256, [0, 0, 0, 255]);
    let mut curr = prev.clone();
    paint_rect(&mut curr, 256, 10, 20, 16, 16, [255, 255, 255, 255]);
    let diffs = compute_dirty_tiles(&prev, &curr, 256, 256, 128);
    assert_eq!(diffs.len(), 1, "one patch should produce one dirty tile");
    let tile = diffs[0];
    assert_eq!((tile.x, tile.y), (10, 20));
    assert_eq!((tile.width, tile.height), (16, 16));
    assert_eq!(tile.changed_pixels, 256);

    // A patch crossing a 128px tile boundary splits across two tiles.
    let mut crossing = prev.clone();
    paint_rect(&mut crossing, 256, 120, 0, 16, 16, [255, 0, 0, 255]);
    let diffs = compute_dirty_tiles(&prev, &crossing, 256, 256, 128);
    assert_eq!(diffs.len(), 2);
    assert_eq!((diffs[0].x, diffs[0].y, diffs[0].width, diffs[0].height), (120, 0, 8, 16));
    assert_eq!((diffs[1].x, diffs[1].y, diffs[1].width, diffs[1].height), (128, 0, 8, 16));
    assert_eq!(diffs[0].changed_pixels + diffs[1].changed_pixels, 256);
}

#[test]
fn compute_dirty_tiles_multi_patch_diff() {
    let prev = make_rgba(256, 256, [0, 0, 0, 255]);
    let mut curr = prev.clone();
    paint_rect(&mut curr, 256, 10, 20, 16, 16, [255, 255, 255, 255]);
    paint_rect(&mut curr, 256, 200, 10, 8, 4, [255, 0, 0, 255]);
    paint_rect(&mut curr, 256, 130, 140, 3, 3, [0, 255, 0, 255]);
    let diffs = compute_dirty_tiles(&prev, &curr, 256, 256, 128);
    assert_eq!(diffs.len(), 3);
    let total: u64 = diffs.iter().map(|tile| tile.changed_pixels).sum();
    assert_eq!(total, 256 + 32 + 9);
    assert_eq!((diffs[0].x, diffs[0].y, diffs[0].width, diffs[0].height), (10, 20, 16, 16));
    assert_eq!((diffs[1].x, diffs[1].y, diffs[1].width, diffs[1].height), (200, 10, 8, 4));
    assert_eq!((diffs[2].x, diffs[2].y, diffs[2].width, diffs[2].height), (130, 140, 3, 3));
}

#[test]
fn encode_rgba_crop_png_roundtrips_crop_pixels() {
    let mut frame = make_rgba(64, 64, [0, 0, 0, 255]);
    paint_rect(&mut frame, 64, 10, 12, 8, 6, [11, 22, 33, 255]);
    let rect = Rect {
        x: 10,
        y: 12,
        width: 8,
        height: 6,
    };
    let png = encode_rgba_crop_png(&frame, 64, 64, rect).expect("crop encode");
    assert_png_data(&png);

    let decoder = png::Decoder::new(Cursor::new(png));
    let mut reader = decoder.read_info().expect("read png info");
    let mut buffer = vec![0u8; reader.output_buffer_size()];
    let info = reader.next_frame(&mut buffer).expect("decode png");
    assert_eq!((info.width, info.height), (8, 6));
    assert_eq!(&buffer[..4], &[11, 22, 33, 255]);

    let out_of_bounds = Rect {
        x: 60,
        y: 0,
        width: 8,
        height: 1,
    };
    assert!(matches!(
        encode_rgba_crop_png(&frame, 64, 64, out_of_bounds),
        Err(DriverError::InvalidArgs(_))
    ));
}

// ---------------------------------------------------------------------------
// Frame stream state tests
// ---------------------------------------------------------------------------

#[test]
fn frame_stream_keyframe_delta_and_unchanged_frames() {
    let mut stream = FrameStreamState::new();
    let black = make_rgba(256, 256, [0, 0, 0, 255]);

    let first = stream
        .push_frame(256, 256, black.clone(), 128, false, None)
        .expect("first frame");
    assert_eq!(first.seq, 1);
    assert!(first.keyframe);
    assert!(first.changed);
    assert_eq!(first.tiles.len(), 0);
    assert_eq!(first.damage_rects.len(), 1);
    assert_eq!(first.damage_rects[0].width, 256);
    assert_png_data(first.full_frame_png.as_ref().expect("full frame png"));

    let second = stream
        .push_frame(256, 256, black.clone(), 128, false, Some(1))
        .expect("unchanged frame");
    assert_eq!(second.seq, 2);
    assert!(!second.keyframe);
    assert!(!second.changed);
    assert!(second.full_frame_png.is_none());
    assert!(second.tiles.is_empty());
    assert!(second.damage_rects.is_empty());

    let mut patched = black.clone();
    paint_rect(&mut patched, 256, 40, 60, 16, 16, [255, 255, 255, 255]);
    let third = stream
        .push_frame(256, 256, patched, 128, false, Some(2))
        .expect("delta frame");
    assert_eq!(third.seq, 3);
    assert!(!third.keyframe);
    assert!(third.changed);
    assert!(third.full_frame_png.is_none());
    assert_eq!(third.tiles.len(), 1);
    assert_eq!(third.tiles[0].mime_type, "image/png");
    assert_eq!((third.tiles[0].x, third.tiles[0].y), (40, 60));
    assert_eq!((third.tiles[0].width, third.tiles[0].height), (16, 16));
    assert_png_data(&third.tiles[0].data);
    assert_eq!(third.damage_rects.len(), 1);
    assert_eq!(third.damage_rects[0].changed_pixels, 256);
}

#[test]
fn frame_stream_dimension_change_and_forced_keyframe() {
    let mut stream = FrameStreamState::new();
    let first = stream
        .push_frame(128, 128, make_rgba(128, 128, [0, 0, 0, 255]), 128, false, None)
        .expect("first frame");
    assert!(first.keyframe);

    let resized = stream
        .push_frame(64, 64, make_rgba(64, 64, [0, 0, 0, 255]), 128, false, Some(1))
        .expect("resized frame");
    assert_eq!(resized.seq, 2);
    assert!(resized.keyframe);
    assert!(resized.changed);
    assert_eq!((resized.width, resized.height), (64, 64));
    assert_eq!(resized.damage_rects.len(), 1);
    assert_eq!((resized.damage_rects[0].width, resized.damage_rects[0].height), (64, 64));
    assert_png_data(resized.full_frame_png.as_ref().expect("full frame png"));

    let forced = stream
        .push_frame(64, 64, make_rgba(64, 64, [0, 0, 0, 255]), 128, true, Some(2))
        .expect("forced keyframe");
    assert_eq!(forced.seq, 3);
    assert!(forced.keyframe);
    assert!(forced.changed);
    assert!(forced.full_frame_png.is_some());
}

#[test]
fn frame_stream_old_since_seq_recovers_with_keyframe() {
    let mut stream = FrameStreamState::new();
    let frame = make_rgba(64, 64, [5, 5, 5, 255]);
    for index in 0..(FRAME_BUFFER_CAPACITY + 2) {
        let result = stream
            .push_frame(64, 64, frame.clone(), 128, false, Some(index as u64))
            .expect("push frame");
        assert_eq!(result.seq, index as u64 + 1);
    }
    assert_eq!(stream.len(), FRAME_BUFFER_CAPACITY);
    let result = stream
        .push_frame(64, 64, frame, 128, false, Some(1))
        .expect("stale since seq");
    assert!(result.keyframe, "sinceSeq older than the ring buffer must keyframe");
    assert!(result.changed);
    assert!(result.full_frame_png.is_some());
}

#[test]
fn frame_stream_promotes_large_change_to_keyframe() {
    let mut stream = FrameStreamState::new();
    let black = make_rgba(256, 256, [0, 0, 0, 255]);
    stream
        .push_frame(256, 256, black.clone(), 128, false, None)
        .expect("keyframe");

    // 3 of 4 tiles changed = 75% > 60% -> keyframe.
    let mut large = black.clone();
    paint_rect(&mut large, 256, 0, 0, 128, 128, [255, 255, 255, 255]);
    paint_rect(&mut large, 256, 128, 0, 128, 128, [255, 255, 255, 255]);
    paint_rect(&mut large, 256, 0, 128, 128, 128, [255, 255, 255, 255]);
    let promoted = stream
        .push_frame(256, 256, large, 128, false, Some(1))
        .expect("large change");
    assert!(promoted.keyframe);
    assert!(promoted.changed);
    assert!(promoted.full_frame_png.is_some());
    assert!(promoted.tiles.is_empty());
    assert_eq!(promoted.damage_rects.len(), 1);
    assert_eq!(promoted.damage_rects[0].width, 256);

    // 2 of 4 tiles changed = 50% <= 60% -> delta.
    let mut stream = FrameStreamState::new();
    stream
        .push_frame(256, 256, black.clone(), 128, false, None)
        .expect("keyframe");
    let mut medium = black;
    paint_rect(&mut medium, 256, 0, 0, 128, 128, [255, 255, 255, 255]);
    paint_rect(&mut medium, 256, 128, 0, 128, 128, [255, 255, 255, 255]);
    let delta = stream
        .push_frame(256, 256, medium, 128, false, Some(1))
        .expect("medium change");
    assert!(!delta.keyframe);
    assert!(delta.changed);
    assert_eq!(delta.tiles.len(), 2);
    assert_eq!(delta.damage_rects.len(), 2);
    assert_eq!(
        delta.damage_rects.iter().map(|tile| tile.changed_pixels).sum::<u64>(),
        2 * 128 * 128
    );
}

// ---------------------------------------------------------------------------
// Batch parsing / execution tests
// ---------------------------------------------------------------------------

#[test]
fn parse_batch_actions_accepts_valid_batch_and_clamps_wait() {
    let actions = parse_batch_actions(&json!([
        {"type": "click", "x": 10, "y": 20, "button": "right", "count": 2, "modifiers": ["ctrl"]},
        {"type": "click", "ref": "e1"},
        {"type": "move", "x": 5, "y": 6},
        {"type": "drag", "fromX": 1, "fromY": 2, "toX": 3, "toY": 4, "steps": 5},
        {"type": "scroll", "deltaY": -120, "x": 50, "y": 60},
        {"type": "type_text", "text": "hello", "method": "keyboard"},
        {"type": "key", "key": "ctrl+shift+t"},
        {"type": "wait", "durationMs": 99999}
    ]))
    .expect("valid batch");
    assert_eq!(actions.len(), 8);
    assert!(matches!(
        &actions[0],
        BatchAction::Click { x: Some(10), y: Some(20), ref_id: None, button, count: 2, modifiers }
            if button == "right" && modifiers == &vec!["ctrl".to_string()]
    ));
    assert!(matches!(
        &actions[1],
        BatchAction::Click { ref_id: Some(ref_id), x: None, y: None, button, count: 1, .. }
            if ref_id == "e1" && button == "left"
    ));
    assert_eq!(actions[2], BatchAction::Move { x: 5, y: 6 });
    assert_eq!(
        actions[3],
        BatchAction::Drag {
            from_x: 1,
            from_y: 2,
            to_x: 3,
            to_y: 4,
            button: "left".to_string(),
            steps: 5
        }
    );
    assert_eq!(
        actions[4],
        BatchAction::Scroll {
            x: Some(50),
            y: Some(60),
            delta_x: 0.0,
            delta_y: -120.0
        }
    );
    assert_eq!(
        actions[5],
        BatchAction::TypeText {
            text: "hello".to_string(),
            method: "keyboard".to_string()
        }
    );
    assert_eq!(
        actions[6],
        BatchAction::Key {
            key: "t".to_string(),
            modifiers: vec!["ctrl".to_string(), "shift".to_string()],
            action: "tap".to_string()
        }
    );
    assert_eq!(actions[7], BatchAction::Wait { ms: 5000 });
}

#[test]
fn parse_batch_actions_rejects_invalid_empty_and_oversized_batches() {
    assert!(matches!(
        parse_batch_actions(&json!({"type": "move", "x": 1, "y": 2})),
        Err(DriverError::InvalidArgs(_))
    ));
    assert!(matches!(
        parse_batch_actions(&json!([])),
        Err(DriverError::InvalidArgs(_))
    ));
    let oversized = Value::Array(
        (0..65)
            .map(|_| json!({"type": "move", "x": 0, "y": 0}))
            .collect(),
    );
    assert!(matches!(
        parse_batch_actions(&oversized),
        Err(DriverError::InvalidArgs(_))
    ));

    let invalid_batches = [
        json!([{"type": "unknown"}]),
        json!([{"type": "move", "x": 1}]),
        json!([{"type": "click", "x": 1, "y": 2, "button": "thumb"}]),
        json!([{"type": "click", "x": 1, "y": 2, "count": 9}]),
        json!([{"type": "drag", "fromX": 1, "fromY": 2}]),
        json!([{"type": "scroll", "deltaY": 10, "x": 1}]),
        json!([{"type": "type_text", "text": "hi", "method": "magic"}]),
        json!([{"type": "type_text"}]),
        json!([{"type": "key", "key": ""}]),
        json!([{"type": "key", "key": "a", "action": "hold"}]),
        json!([{"type": "wait", "ms": "soon"}]),
        json!(["not-an-object"]),
    ];
    for batch in invalid_batches {
        assert!(
            parse_batch_actions(&batch).is_err(),
            "batch should be rejected: {batch}"
        );
    }
}

struct FakeBatchContext {
    fail_on_check: usize,
    checks: usize,
    released: Vec<String>,
    runs: Vec<&'static str>,
}

impl BatchContext for FakeBatchContext {
    fn ensure_active(&mut self) -> Result<(), DriverError> {
        self.checks += 1;
        if self.checks >= self.fail_on_check {
            Err(DriverError::ControlLocked("lease revoked".to_string()))
        } else {
            Ok(())
        }
    }

    fn run_action(&mut self, action: &BatchAction) -> Result<Value, DriverError> {
        self.runs.push(action.kind());
        Ok(json!({"ok": true}))
    }

    fn release_session_input(&mut self, session_id: &str) -> (Vec<String>, Vec<String>) {
        self.released.push(session_id.to_string());
        (vec!["Shift_L".to_string()], vec!["left".to_string()])
    }
}

#[test]
fn execute_batch_aborts_mid_wait_and_releases_held_input() {
    let actions = parse_batch_actions(&json!([
        {"type": "move", "x": 1, "y": 2},
        {"type": "wait", "ms": 5000},
        {"type": "click", "x": 3, "y": 4}
    ]))
    .expect("batch");
    let mut context = FakeBatchContext {
        fail_on_check: 3,
        checks: 0,
        released: Vec::new(),
        runs: Vec::new(),
    };
    let start = Instant::now();
    let result = execute_batch("s1", &actions, &mut context);
    let elapsed = start.elapsed();
    assert!(
        elapsed < Duration::from_millis(500),
        "wait must abort in small slices, took {elapsed:?}"
    );
    assert_eq!(result["ok"], false);
    assert_eq!(result["completed"], 1);
    assert_eq!(result["total"], 3);
    assert_eq!(result["abortedAt"], 1);
    assert_eq!(result["error"]["code"], "control_locked");
    assert_eq!(result["results"].as_array().expect("results").len(), 1);
    assert_eq!(context.runs, vec!["move"]);
    assert_eq!(context.released, vec!["s1".to_string()]);
    assert_eq!(result["releasedKeys"], json!(["Shift_L"]));
    assert_eq!(result["releasedButtons"], json!(["left"]));
}

// ---------------------------------------------------------------------------
// Audio capability probe test
// ---------------------------------------------------------------------------

#[test]
fn audio_status_probe_returns_structured_json() {
    let status = audio::probe();
    let value = serde_json::to_value(&status).expect("serialize audio status");
    for field in [
        "available",
        "backend",
        "pipewireSocket",
        "pulseAvailable",
        "monitorSupported",
        "micSupported",
    ] {
        assert!(value.get(field).is_some(), "missing audio field {field}: {value}");
    }
    let backend = value["backend"].as_str().expect("backend string");
    assert!(
        matches!(backend, "pipewire" | "pulseaudio" | "none"),
        "unexpected backend {backend}"
    );
    assert_eq!(value["available"], json!(backend != "none"));
    assert!(value["pipewireSocket"].is_boolean());
    assert!(value["pulseAvailable"].is_boolean());
    assert!(value["monitorSupported"].is_boolean());
    assert!(value["micSupported"].is_boolean());
    if backend == "none" {
        assert_eq!(value["available"], false);
        assert_eq!(value["monitorSupported"], false);
        assert_eq!(value["micSupported"], false);
    }
}

// ---------------------------------------------------------------------------
// Xvfb integration test
// ---------------------------------------------------------------------------

const BIN: &str = env!("CARGO_BIN_EXE_ridealong-desktop");
static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

struct TestDir {
    path: PathBuf,
}

impl TestDir {
    fn new(label: &str) -> Self {
        let counter = TEST_COUNTER.fetch_add(1, Ordering::SeqCst);
        let path = env::temp_dir().join(format!(
            "ridealong-stream-test-{}-{}-{}",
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
    let start = 140u32;
    for offset in 0..60u32 {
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

    fn result(&mut self, method: &str, params: Option<Value>) -> Value {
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
        if let Some(error) = value.get("error") {
            panic!("{method} failed: {error}");
        }
        value
            .get("result")
            .cloned()
            .unwrap_or_else(|| panic!("{method} response missing result: {value}"))
    }
}

fn paint_root_white(display: &str, width: u16, height: u16) {
    let Ok((conn, screen_num)) = x11rb::connect(Some(display)) else {
        return;
    };
    let screen = &conn.setup().roots[screen_num];
    let root = screen.root;
    let white = screen.white_pixel;
    let gc = conn.generate_id().expect("generate gc id");
    conn.create_gc(gc, root, &CreateGCAux::new().foreground(white))
        .expect("create gc request")
        .check()
        .expect("create gc");
    conn.poly_fill_rectangle(
        root,
        gc,
        &[Rectangle {
            x: 40,
            y: 40,
            width,
            height,
        }],
    )
    .expect("fill request")
    .check()
    .expect("fill rectangle");
    conn.sync().expect("sync paint");
}

fn assert_png_base64(data: &str) {
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(data.as_bytes())
        .expect("decode base64 PNG");
    assert_png_data(&decoded);
}

#[test]
fn xvfb_frame_delta_wait_for_change_and_batch_abort() {
    let Some(xvfb) = start_xvfb() else {
        eprintln!("skipping Xvfb frame delta integration test: Xvfb is not available in PATH");
        return;
    };
    let dir = TestDir::new("xvfb");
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
    let _server = ChildGuard::new(child);

    let mut client = RpcClient::connect(&socket_path);
    let capabilities = client.result("capabilities", None);
    assert_eq!(capabilities["backend"], "x11");
    assert_eq!(capabilities["frameDelta"], true);
    assert_eq!(capabilities["actionsBatch"], true);
    assert!(capabilities["audio"].is_boolean());

    let first = client.result("frame_delta", Some(json!({"sessionId": "s1"})));
    assert_eq!(first["keyframe"], true);
    assert_eq!(first["changed"], true);
    assert_eq!(first["seq"], 1);
    assert_eq!(first["width"], 1024);
    assert_eq!(first["height"], 768);
    assert_eq!(first["type"], "frame.keyframe");
    assert!(first["tiles"].as_array().expect("tiles").is_empty());
    assert!(
        !first["damageRects"]
            .as_array()
            .expect("damageRects")
            .is_empty()
    );
    assert_png_base64(
        first["fullFrame"]
            .as_str()
            .expect("keyframe fullFrame base64"),
    );

    let second = client.result(
        "frame_delta",
        Some(json!({"sessionId": "s1", "sinceSeq": 1})),
    );
    assert_eq!(second["keyframe"], false);
    assert_eq!(second["changed"], false);
    assert_eq!(second["seq"], 2);
    assert_eq!(second["type"], "frame.delta");
    assert!(second["tiles"].as_array().expect("tiles").is_empty());
    assert!(second["damageRects"]
        .as_array()
        .expect("damageRects")
        .is_empty());
    assert!(second
        .get("fullFrame")
        .map_or(true, Value::is_null));

    // wait_for_change should detect a live screen update after a short poll.
    let display_for_painter = xvfb.display.clone();
    let painter = thread::spawn(move || {
        thread::sleep(Duration::from_millis(250));
        paint_root_white(&display_for_painter, 160, 120);
    });
    let change = client.result(
        "wait_for_change",
        Some(json!({
            "sessionId": "s1",
            "timeoutMs": 3000,
            "pollMs": 25,
            "minChangedPixels": 1
        })),
    );
    painter.join().expect("painter thread");
    assert_eq!(change["changed"], true, "screen change not detected: {change}");
    assert!(change["changedPixels"].as_u64().expect("changedPixels") >= 1);
    assert!(
        !change["damageRects"]
            .as_array()
            .expect("damageRects")
            .is_empty()
    );
    let elapsed = change["elapsedMs"].as_u64().expect("elapsedMs");
    assert!(elapsed >= 100, "change detected too early: {elapsed}ms");
    assert!(elapsed < 3000, "change detection timed out: {elapsed}ms");
    assert!(change["seq"].as_u64().is_some());

    // A normal batch completes all steps in order.
    let completed_batch = client.result(
        "actions_batch",
        Some(json!({
            "sessionId": "s1",
            "actions": [
                {"type": "move", "x": 100, "y": 100},
                {"type": "wait", "ms": 30},
                {"type": "click", "x": 150, "y": 150}
            ]
        })),
    );
    assert_eq!(completed_batch["ok"], true, "batch failed: {completed_batch}");
    assert_eq!(completed_batch["completed"], 3);
    assert_eq!(completed_batch["total"], 3);
    assert!(completed_batch["abortedAt"].is_null());

    // Revoke the lease mid-wait and check that the batch aborts immediately.
    let revoke_socket = socket_path.clone();
    let revoker = thread::spawn(move || {
        thread::sleep(Duration::from_millis(80));
        let mut revoke_client = RpcClient::connect(&revoke_socket);
        revoke_client.result(
            "lease_revoke",
            Some(json!({"reason": "test mid-batch abort"})),
        )
    });
    let start = Instant::now();
    let aborted = client.result(
        "actions_batch",
        Some(json!({
            "sessionId": "s1",
            "actions": [
                {"type": "move", "x": 120, "y": 120},
                {"type": "wait", "ms": 400},
                {"type": "click", "x": 180, "y": 180}
            ]
        })),
    );
    let abort_elapsed = start.elapsed();
    let revoke_result = revoker.join().expect("revoker thread");
    assert_eq!(revoke_result["ok"], true);
    assert_eq!(aborted["ok"], false, "batch should abort: {aborted}");
    let completed = aborted["completed"].as_u64().expect("completed");
    assert!(
        completed < 3,
        "batch should abort before all actions complete: {aborted}"
    );
    assert_eq!(aborted["total"], 3);
    assert_eq!(aborted["error"]["code"], "control_locked", "unexpected error: {aborted}");
    assert!(aborted["abortedAt"].as_u64().is_some());
    assert_eq!(
        aborted["results"].as_array().expect("results").len() as u64,
        completed
    );
    assert!(
        abort_elapsed < Duration::from_millis(350),
        "batch abort waited too long: {abort_elapsed:?}"
    );

    // No keys or buttons may remain held for the session.
    let released = client.result("release_input", Some(json!({"sessionId": "s1"})));
    assert!(
        released["releasedKeys"].as_array().expect("keys").is_empty(),
        "keys still held after abort: {released}"
    );
    assert!(
        released["releasedButtons"].as_array().expect("buttons").is_empty(),
        "buttons still held after abort: {released}"
    );
}
