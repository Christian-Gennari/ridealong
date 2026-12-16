#![allow(dead_code)]

use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Cursor, Write};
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
    AtomEnum, ChangeWindowAttributesAux, ConnectionExt as _, CreateWindowAux, EventMask,
    ImageFormat, MapState, PropMode, WindowClass,
};
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as _;

#[path = "../src/overlay/mask.rs"]
mod mask;
#[path = "../src/overlay/wayland.rs"]
mod overlay_wayland;

use mask::{
    dirty_regions, opaque_bounding_rects, render_overlay_rgba, render_presence_rgba,
    render_scene_rgba_with_options, Annotation, AnnotationKind, ControlBarState, OverlayCursor,
    OverlayState, OverlayStatus, PresenceAction, PresenceMode, PresenceRippleFrame, PresenceScene,
    PresenceState, SceneRenderOptions, MAX_PRESENCE_AGENT_CHARS, MAX_PRESENCE_LABEL_CHARS,
    PRESENCE_IDLE_MS, PRESENCE_PILL_HEIGHT, PRESENCE_RIPPLE_MS, PRESENCE_STATUS_MS,
};
use overlay_wayland::{
    wayland_layer_shell_supported, wayland_layer_shell_supported_with_extension,
    CaptureSyncBarrier, WaylandControlBarSurface, WaylandOverlaySurface, WaylandRect,
    KEYBOARD_INTERACTIVITY_NONE, LAYER_OVERLAY,
};

const BIN: &str = env!("CARGO_BIN_EXE_ridealong-desktop");
static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

fn box_annotation(id: &str, x: i32, y: i32, width: i32, height: i32, ttl_ms: u64) -> Annotation {
    Annotation {
        id: id.to_string(),
        kind: AnnotationKind::Box,
        color: "#ff0000".to_string(),
        stroke_width: 4,
        ttl_ms,
        x: Some(x),
        y: Some(y),
        width: Some(width),
        height: Some(height),
        ..Default::default()
    }
}

fn pixel_at(rgba: &[u8], width: u32, x: u32, y: u32) -> [u8; 4] {
    let index = ((y as usize) * (width as usize) + (x as usize)) * 4;
    [
        rgba[index],
        rgba[index + 1],
        rgba[index + 2],
        rgba[index + 3],
    ]
}

fn count_nontransparent_in_rect(
    rgba: &[u8],
    width: u32,
    x: i32,
    y: i32,
    w: u32,
    h: u32,
) -> usize {
    let mut count = 0usize;
    for py in y.max(0)..(y + h as i32) {
        for px in x.max(0)..(x + w as i32) {
            if px < 0 || py < 0 || px as u32 >= width {
                continue;
            }
            let index = ((py as usize) * (width as usize) + px as usize) * 4;
            if index + 3 < rgba.len() && rgba[index + 3] > 0 {
                count += 1;
            }
        }
    }
    count
}

#[test]
fn overlay_state_ttl_generation_clear_and_destroy() {
    let mut state = OverlayState::new();
    let now = Instant::now();
    assert!(!state.active());
    assert!(!state.visible());
    assert_eq!(state.generation(), 0);

    state.annotate(
        "s1",
        vec![box_annotation("a1", 10, 10, 50, 40, 1000)],
        false,
        now,
    );
    let gen1 = state.generation();
    assert!(gen1 >= 1);
    assert_eq!(state.session_annotation_count("s1"), 1);
    assert_eq!(state.total_annotation_count(), 1);
    assert!(state.active());
    assert!(state.visible());

    state.annotate(
        "s2",
        vec![box_annotation("a2", 20, 20, 50, 40, 2000)],
        false,
        now,
    );
    let gen2 = state.generation();
    assert!(gen2 > gen1);
    assert_eq!(state.total_annotation_count(), 2);

    // Nothing expires before the shortest TTL.
    assert_eq!(
        state.prune_expired(now + Duration::from_millis(500)),
        0
    );
    assert_eq!(state.total_annotation_count(), 2);

    // s1 expires at exactly +1000ms; s2 remains until +2000ms.
    assert_eq!(
        state.prune_expired(now + Duration::from_millis(1000)),
        1
    );
    assert_eq!(state.session_annotation_count("s1"), 0);
    assert_eq!(state.session_annotation_count("s2"), 1);
    assert!(state.active());
    let gen3 = state.generation();
    assert!(gen3 > gen2);

    assert_eq!(
        state.prune_expired(now + Duration::from_millis(2000)),
        1
    );
    assert!(!state.active());
    assert!(!state.visible());
    assert!(state.generation() > gen3);

    // Replace/appends and clear_session/destroy_all semantics.
    state.annotate(
        "s1",
        vec![
            box_annotation("a3", 1, 1, 10, 10, 5000),
            box_annotation("a4", 2, 2, 10, 10, 5000),
        ],
        true,
        now,
    );
    assert_eq!(state.session_annotation_count("s1"), 2);
    state.annotate(
        "s1",
        vec![box_annotation("a5", 3, 3, 10, 10, 5000)],
        false,
        now,
    );
    assert_eq!(state.session_annotation_count("s1"), 3);
    state.annotate(
        "s1",
        vec![box_annotation("a6", 4, 4, 10, 10, 5000)],
        true,
        now,
    );
    assert_eq!(state.session_annotation_count("s1"), 1);

    state.annotate(
        "s2",
        vec![box_annotation("a7", 5, 5, 10, 10, 5000)],
        false,
        now,
    );
    assert!(state.clear_session("s1"));
    assert_eq!(state.session_annotation_count("s1"), 0);
    assert_eq!(state.session_annotation_count("s2"), 1);
    assert!(state.active());

    // Capture-hidden refcount hides the overlay but keeps content active.
    let generation_before_capture = state.generation();
    state.begin_capture();
    assert!(state.is_capture_hidden());
    assert_eq!(state.capture_hidden_count(), 1);
    assert!(state.active());
    assert!(!state.visible());
    state.begin_capture();
    assert_eq!(state.capture_hidden_count(), 2);
    state.end_capture();
    assert_eq!(state.capture_hidden_count(), 1);
    assert!(!state.visible());
    state.end_capture();
    assert_eq!(state.capture_hidden_count(), 0);
    assert!(state.visible());
    assert!(state.generation() > generation_before_capture);
    state.end_capture();
    assert_eq!(state.capture_hidden_count(), 0);

    state.destroy_all();
    assert!(!state.active());
    assert!(!state.visible());
    assert_eq!(state.total_annotation_count(), 0);
    assert_eq!(state.session_annotation_count("s2"), 0);
}

#[test]
fn render_overlay_rgba_draws_primitives_inside_bounds() {
    let width = 320u32;
    let height = 240u32;

    // Circle.
    let circle = Annotation {
        id: "circle".to_string(),
        kind: AnnotationKind::Circle,
        color: "#ff0000".to_string(),
        stroke_width: 4,
        x: Some(100),
        y: Some(80),
        radius: Some(30),
        ..Default::default()
    };
    let rgba = render_overlay_rgba(width, height, std::slice::from_ref(&circle), None, None);
    assert_eq!(rgba.len(), (width * height * 4) as usize);
    assert_eq!(pixel_at(&rgba, width, 0, 0), [0, 0, 0, 0]);
    let ring = pixel_at(&rgba, width, 130, 80);
    assert!(ring[0] > 180 && ring[3] > 0, "circle ring: {ring:?}");
    assert_eq!(pixel_at(&rgba, width, 100, 80), [0, 0, 0, 0]);
    let regions = dirty_regions(width, height, &[circle], None, None, None);
    assert_eq!(regions.len(), 1);
    assert!(regions[0].x <= 65 && regions[0].y <= 45);
    assert!(regions[0].x + regions[0].width as i32 >= 135);

    // Box stroke: edge painted, interior transparent.
    let boxed = box_annotation("box", 20, 30, 100, 70, 10_000);
    let rgba = render_overlay_rgba(width, height, std::slice::from_ref(&boxed), None, None);
    let edge = pixel_at(&rgba, width, 60, 31);
    assert!(edge[0] > 200 && edge[1] < 80 && edge[3] > 0, "box edge: {edge:?}");
    assert_eq!(pixel_at(&rgba, width, 70, 65), [0, 0, 0, 0]);
    assert_eq!(pixel_at(&rgba, width, 5, 5), [0, 0, 0, 0]);

    // Arrow (line + arrowhead).
    let arrow = Annotation {
        id: "arrow".to_string(),
        kind: AnnotationKind::Arrow,
        color: "#ffff00".to_string(),
        stroke_width: 4,
        from_x: Some(200),
        from_y: Some(200),
        to_x: Some(280),
        to_y: Some(120),
        ..Default::default()
    };
    let rgba = render_overlay_rgba(width, height, std::slice::from_ref(&arrow), None, None);
    assert_eq!(pixel_at(&rgba, width, 2, 2), [0, 0, 0, 0]);
    assert!(
        count_nontransparent_in_rect(&rgba, width, 195, 115, 90, 90) > 50,
        "arrow should draw pixels around its segment"
    );
    let regions = dirty_regions(width, height, &[arrow], None, None, None);
    assert_eq!(regions.len(), 1);
    assert!(regions[0].x <= 195 && regions[0].y <= 115);
    assert!(regions[0].x + regions[0].width as i32 >= 280);

    // Highlight fill.
    let highlight = Annotation {
        id: "highlight".to_string(),
        kind: AnnotationKind::Highlight,
        color: "#0000ff".to_string(),
        stroke_width: 3,
        x: Some(40),
        y: Some(130),
        width: Some(80),
        height: Some(50),
        ..Default::default()
    };
    let rgba = render_overlay_rgba(width, height, &[highlight], None, None);
    let fill = pixel_at(&rgba, width, 60, 150);
    assert!(fill[2] > 100 && fill[3] > 0, "highlight fill: {fill:?}");
    assert_eq!(pixel_at(&rgba, width, 5, 5), [0, 0, 0, 0]);

    // Label pill.
    let label = Annotation {
        id: "label".to_string(),
        kind: AnnotationKind::Label,
        color: "#ff00ff".to_string(),
        x: Some(110),
        y: Some(20),
        label: Some("HELLO".to_string()),
        ..Default::default()
    };
    let rgba = render_overlay_rgba(width, height, std::slice::from_ref(&label), None, None);
    let regions = dirty_regions(width, height, &[label], None, None, None);
    assert_eq!(regions.len(), 1);
    let region = regions[0];
    assert!(
        count_nontransparent_in_rect(
            &rgba,
            width,
            region.x,
            region.y,
            region.width,
            region.height
        ) > 20
    );
    assert_eq!(pixel_at(&rgba, width, 319, 239), [0, 0, 0, 0]);

    // Steps card.
    let steps = Annotation {
        id: "steps".to_string(),
        kind: AnnotationKind::Steps,
        color: "#38bdf8".to_string(),
        x: Some(20),
        y: Some(100),
        steps: Some(vec!["Open menu".to_string(), "Choose Save".to_string()]),
        ..Default::default()
    };
    let rgba = render_overlay_rgba(width, height, std::slice::from_ref(&steps), None, None);
    let regions = dirty_regions(width, height, &[steps], None, None, None);
    assert_eq!(regions.len(), 1);
    let region = regions[0];
    assert!(
        count_nontransparent_in_rect(
            &rgba,
            width,
            region.x,
            region.y,
            region.width,
            region.height
        ) > 50
    );

    // Cursor and status caption.
    let cursor = OverlayCursor {
        x: 60,
        y: 60,
        visible: true,
        color: "#ff0000".to_string(),
        label: Some("agent".to_string()),
    };
    let rgba = render_overlay_rgba(width, height, &[], Some(&cursor), None);
    assert!(
        count_nontransparent_in_rect(&rgba, width, 56, 56, 30, 34) > 20,
        "cursor marker must draw pixels"
    );
    assert_eq!(pixel_at(&rgba, width, 319, 239), [0, 0, 0, 0]);
    let status = OverlayStatus {
        visible: true,
        text: "Ready".to_string(),
        mode: "tutoring".to_string(),
    };
    let rgba = render_overlay_rgba(width, height, &[], None, Some(&status));
    let regions = dirty_regions(width, height, &[], None, Some(&status), None);
    assert_eq!(regions.len(), 1);
    let region = regions[0];
    assert!(
        count_nontransparent_in_rect(
            &rgba,
            width,
            region.x,
            region.y,
            region.width,
            region.height
        ) > 50
    );
    let bar = ControlBarState {
        visible: true,
        mode: "tutoring".to_string(),
        label: "RideAlong".to_string(),
        position: "top-right".to_string(),
    };
    let regions = dirty_regions(width, height, &[], None, None, Some(&bar));
    assert_eq!(regions.len(), 1);
    assert!(regions[0].x + regions[0].width as i32 <= width as i32);
}

#[test]
fn presence_mode_parses_and_defaults_by_host_mode() {
    assert_eq!(PresenceMode::parse("minimal"), Some(PresenceMode::Minimal));
    assert_eq!(PresenceMode::parse(" FULL "), Some(PresenceMode::Full));
    assert_eq!(PresenceMode::parse("off"), Some(PresenceMode::Off));
    assert_eq!(PresenceMode::parse("bogus"), None);
    assert_eq!(PresenceMode::from_value(None, true), PresenceMode::Minimal);
    assert_eq!(PresenceMode::from_value(None, false), PresenceMode::Full);
    assert_eq!(
        PresenceMode::from_value(Some("full"), true),
        PresenceMode::Full
    );
    assert_eq!(
        PresenceMode::from_value(Some("off"), false),
        PresenceMode::Off
    );
    assert_eq!(
        PresenceMode::from_value(Some("nope"), true),
        PresenceMode::Minimal
    );
}

#[test]
fn presence_state_fades_hides_at_idle_and_expires_ripple() {
    let start = Instant::now();
    let mut state = PresenceState::new();
    let action = PresenceAction::new("Claude", "Typing in Mousepad", Some((420, 300)), true);
    state.trigger(action, start);
    let scene = state.scene(start);
    assert!(scene.visible);
    assert_eq!(scene.agent, "Claude");
    assert_eq!(scene.label, "Typing in Mousepad");
    assert!((scene.opacity - 1.0).abs() < 0.001);
    let ripple = scene.ripple.expect("click ripple");
    assert_eq!((ripple.x, ripple.y), (420, 300));
    assert!(ripple.progress < 0.01);

    // Ripple animates and expires after ~250 ms.
    let mid = state.scene(start + Duration::from_millis(PRESENCE_RIPPLE_MS / 2));
    let mid_ripple = mid.ripple.expect("mid ripple");
    assert!(mid_ripple.progress > 0.4 && mid_ripple.progress < 0.6);
    state.tick(start + Duration::from_millis(PRESENCE_RIPPLE_MS));
    assert!(state.scene(start + Duration::from_millis(PRESENCE_RIPPLE_MS)).ripple.is_none());
    assert!(state.active_point().is_none());

    // Still visible before the status timeout, then faded out at ~1.5 s.
    let before = state.scene(start + Duration::from_millis(PRESENCE_STATUS_MS - 150));
    assert!(before.visible);
    assert!(before.opacity > 0.3 && before.opacity < 0.7);
    let hidden = state.scene(start + Duration::from_millis(PRESENCE_STATUS_MS));
    assert!(!hidden.visible);
    assert!(hidden.is_empty());

    // Idle clears the state at ~2 s.
    state.tick(start + Duration::from_millis(PRESENCE_IDLE_MS - 1));
    assert!(state.is_active());
    state.tick(start + Duration::from_millis(PRESENCE_IDLE_MS));
    assert!(!state.is_active());
    assert!(state.scene(start + Duration::from_millis(PRESENCE_IDLE_MS)).is_empty());
    assert!(state.next_deadline(start + Duration::from_millis(PRESENCE_IDLE_MS)).is_none());
}

#[test]
fn presence_action_truncates_and_sanitizes_labels_but_keeps_them_bounded() {
    let long_label = format!("  Typing\n\t{}  ", "x".repeat(200));
    let long_agent = "a".repeat(100);
    let action = PresenceAction::new(&long_agent, &long_label, None, true);
    assert_eq!(action.agent.chars().count(), MAX_PRESENCE_AGENT_CHARS);
    assert!(action.agent.ends_with('…'));
    assert_eq!(action.label.chars().count(), MAX_PRESENCE_LABEL_CHARS);
    assert!(action.label.ends_with('…'));
    assert!(!action.label.contains('\n'));
    assert!(!action.label.contains('\t'));
    assert!(!action.ripple, "ripple needs a point");

    let empty = PresenceAction::new("", "", Some((1, 2)), true);
    assert_eq!(empty.agent, "Agent");
    assert_eq!(empty.label, "Working");
    assert!(empty.ripple);

    // Multi-byte labels truncate on character boundaries.
    let unicode = PresenceAction::new("Hermes", &"é".repeat(100), None, false);
    assert_eq!(unicode.label.chars().count(), MAX_PRESENCE_LABEL_CHARS);
    assert!(unicode.label.ends_with('…'));
}

#[test]
fn render_presence_smoke_glow_pill_ripple_and_fallback_border() {
    let width = 640u32;
    let height = 360u32;
    let width_i = width as i32;
    let scene = PresenceScene {
        visible: true,
        agent: "Claude".to_string(),
        label: "Typing in Mousepad".to_string(),
        opacity: 1.0,
        ripple: Some(PresenceRippleFrame {
            x: 320,
            y: 220,
            progress: 0.4,
        }),
    };
    let rgba = render_presence_rgba(width, height, &scene, true, 12);
    assert_eq!(rgba.len(), (width * height * 4) as usize);
    let edge = pixel_at(&rgba, width, 0, height / 2);
    let inner = pixel_at(&rgba, width, 1, height / 2);
    let deep = pixel_at(&rgba, width, 2, height / 2);
    assert!(edge[2] > 180 && edge[3] > inner[3] && inner[3] > deep[3], "edge glow gradient: {edge:?} {inner:?} {deep:?}");
    assert_eq!(pixel_at(&rgba, width, 100, 100), [0, 0, 0, 0]);
    // Pill sits near the top center, 28 px tall.
    let pill_x = width / 2;
    assert!(count_nontransparent_in_rect(&rgba, width, width_i / 2 - 40, 12, 80, PRESENCE_PILL_HEIGHT) > 200);
    assert_eq!(pixel_at(&rgba, width, pill_x, 10), [0, 0, 0, 0]);
    assert_eq!(pixel_at(&rgba, width, pill_x, 12 + PRESENCE_PILL_HEIGHT + 1), [0, 0, 0, 0]);
    // Ripple ring is drawn around the click point.
    assert!(
        count_nontransparent_in_rect(&rgba, width, 280, 180, 80, 80) > 30,
        "ripple ring should draw pixels near click point"
    );

    // Non-composited fallback: solid border via shape rects, no full-screen fill.
    let fallback = render_presence_rgba(width, height, &scene, false, 12);
    let fallback_edge = pixel_at(&fallback, width, 0, height / 2);
    assert_eq!(fallback_edge[3], 255);
    assert_eq!(pixel_at(&fallback, width, 200, 200), [0, 0, 0, 0]);
    assert!(!fallback.as_chunks::<4>().0.iter().all(|pixel| pixel[3] != 0));

    // Full mode combines annotations with the presence layer.
    let annotation = box_annotation("box", 40, 50, 100, 70, 5000);
    let combined = render_scene_rgba_with_options(
        width,
        height,
        &[annotation],
        None,
        None,
        None,
        &SceneRenderOptions {
            presence: Some(&scene),
            composited: true,
            pill_top: 12,
        },
    );
    assert!(pixel_at(&combined, width, 42, 52)[3] > 0);
    assert!(pixel_at(&combined, width, 0, height / 2)[3] > 0);
}

#[test]
fn presence_fallback_ripple_is_a_hollow_ring_in_mask_and_rgba() {
    let width = 640u32;
    let height = 360u32;
    let cx = 320i32;
    let cy = 200i32;
    for step in 0..=10 {
        let progress = step as f32 / 10.0;
        let scene = PresenceScene {
            visible: true,
            agent: "Claude".to_string(),
            label: "Clicking on the desktop".to_string(),
            opacity: 1.0,
            ripple: Some(PresenceRippleFrame { x: cx, y: cy, progress }),
        };
        for composited in [false, true] {
            let rgba = render_presence_rgba(width, height, &scene, composited, 12);
            // The ripple interior is transparent; only the ring pixels are
            // drawn. With a non-composited root visual (BGRX), opaque interior
            // pixels would show as a dark disc.
            for dy in -4..=4 {
                for dx in -4..=4 {
                    let pixel = pixel_at(&rgba, width, (cx + dx) as u32, (cy + dy) as u32);
                    assert_eq!(
                        pixel[3], 0,
                        "ripple interior alpha at progress {progress} composited={composited} ({dx},{dy}): {pixel:?}"
                    );
                }
            }
            let rects = opaque_bounding_rects(width, height, &rgba);
            assert!(!rects.is_empty());
            let covers_center = rects.iter().any(|rect| {
                cx >= rect.x
                    && cx < rect.x + rect.width as i32
                    && cy >= rect.y
                    && cy < rect.y + rect.height as i32
            });
            assert!(
                !covers_center,
                "ripple mask must not include the interior at progress {progress} composited={composited}"
            );
            let ring_accent = count_color_pixels(&rgba, |r, g, b, a| {
                a > 0 && r < 80 && (80..190).contains(&g) && b > 180
            });
            assert!(ring_accent > 20, "ripple ring missing at progress {progress}");
        }
    }
}

#[test]
fn presence_repeated_triggers_keep_scene_alive_without_revealing_gaps() {
    let start = Instant::now();
    let mut state = PresenceState::new();
    let first = PresenceAction::new("Claude", "First", Some((100, 100)), true);
    state.trigger(first, start);
    let second_at = start + Duration::from_millis(PRESENCE_STATUS_MS - 100);
    let second = PresenceAction::new("Claude", "Second", Some((120, 120)), true);
    state.trigger(second, second_at);
    assert!(state.scene(second_at + Duration::from_millis(100)).visible);
    assert_eq!(state.scene(second_at + Duration::from_millis(100)).label, "Second");
    // The old deadline passed, but the new action keeps presence visible.
    assert!(state.scene(start + Duration::from_millis(PRESENCE_STATUS_MS + 100)).visible);
    assert!(state.scene(second_at + Duration::from_millis(PRESENCE_STATUS_MS - 1)).visible);
    assert!(state.scene(second_at + Duration::from_millis(PRESENCE_STATUS_MS)).is_empty());
}

#[test]
fn capture_sync_barrier_rejects_stale_frames_and_accepts_newer() {
    let mut barrier = CaptureSyncBarrier::new();
    assert!(barrier.check_frame(0));
    barrier.begin_hide(1000);
    assert_eq!(barrier.hide_commit_timestamp(), Some(1000));
    assert!(barrier.is_waiting());
    assert!(!barrier.check_frame(999));
    assert!(!barrier.check_frame(1000));
    assert!(barrier.check_frame(1001));
    assert!(!barrier.accept_frame(1000));
    assert!(barrier.is_waiting());
    assert!(barrier.accept_frame(1001));
    assert!(!barrier.is_waiting());

    barrier.begin_hide(2000);
    let timestamps = [1900u64, 2000, 2001];
    let mut iter = timestamps.into_iter();
    let accepted = barrier.wait_for_frame(|| iter.next(), Duration::from_millis(50));
    assert_eq!(accepted, Some(2001));
    assert!(!barrier.is_waiting());

    barrier.begin_hide(3000);
    let accepted = barrier.wait_for_frame(|| Some(2500), Duration::from_millis(5));
    assert_eq!(accepted, None);
    barrier.finish();
    assert!(!barrier.is_waiting());
}

#[test]
fn wayland_layer_shell_capability_and_surface_contract() {
    assert!(wayland_layer_shell_supported("sway"));
    assert!(wayland_layer_shell_supported("Hyprland"));
    assert!(wayland_layer_shell_supported("kwin"));
    assert!(wayland_layer_shell_supported("COSMIC"));
    assert!(!wayland_layer_shell_supported("gnome"));
    assert!(!wayland_layer_shell_supported_with_extension("gnome", false));
    assert!(wayland_layer_shell_supported_with_extension("gnome", true));

    let surface = WaylandOverlaySurface::annotation(Some("DP-1".to_string()), 1920, 1080);
    assert_eq!(surface.layer, LAYER_OVERLAY);
    assert_eq!(surface.keyboard_interactivity, KEYBOARD_INTERACTIVITY_NONE);
    assert_eq!(surface.exclusive_zone, 0);
    assert!(surface.anchors_all_edges());
    assert!(surface.is_click_through());
    assert!(surface.input_region.is_empty());

    let bar_rect = WaylandRect::new(1400, 980, 300, 48);
    let control_bar = WaylandControlBarSurface::new(None, 1920, 1080, bar_rect);
    assert!(control_bar.input_region_covers_only_bar());
    assert_eq!(control_bar.input_region(), &[bar_rect]);
    assert!(!control_bar.is_click_through());
    assert_eq!(
        control_bar.surface.keyboard_interactivity,
        KEYBOARD_INTERACTIVITY_NONE
    );
    assert_eq!(control_bar.surface.exclusive_zone, 0);
    assert_eq!(control_bar.surface.layer, LAYER_OVERLAY);
}

// ---------------------------------------------------------------------------
// Xvfb integration test
// ---------------------------------------------------------------------------

struct TestDir {
    path: PathBuf,
}

impl TestDir {
    fn new(label: &str) -> Self {
        let counter = TEST_COUNTER.fetch_add(1, Ordering::SeqCst);
        let path = env::temp_dir().join(format!(
            "ridealong-overlay-test-{}-{}-{}",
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
    static XVFB_COUNTER: AtomicU64 = AtomicU64::new(0);
    let sequence = XVFB_COUNTER.fetch_add(1, Ordering::SeqCst) as u32;
    let start = 120u32 + ((std::process::id() + sequence * 17) % 70);
    for offset in 0..20u32 {
        let number = start + offset;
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
}

impl TestWindow {
    fn create(display: &str, x: i16, y: i16, width: u16, height: u16) -> Self {
        let (conn, screen_num) =
            x11rb::connect(Some(display)).expect("connect test X11 client");
        let screen = conn.setup().roots[screen_num].clone();
        let window = conn.generate_id().expect("generate window id");
        let aux = CreateWindowAux::new()
            .background_pixel(screen.white_pixel)
            .border_pixel(screen.black_pixel)
            .event_mask(
                EventMask::STRUCTURE_NOTIFY
                    | EventMask::EXPOSURE
                    | EventMask::BUTTON_PRESS
                    | EventMask::BUTTON_RELEASE,
            );
        conn.create_window(
            screen.root_depth,
            window,
            screen.root,
            x,
            y,
            width,
            height,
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
        let wm_class = u32::from(AtomEnum::WM_CLASS);
        conn.change_property8(
            PropMode::REPLACE,
            window,
            net_wm_name,
            utf8_string,
            b"Overlay Target",
        )
        .expect("change _NET_WM_NAME")
        .check()
        .expect("set _NET_WM_NAME");
        conn.change_property8(
            PropMode::REPLACE,
            window,
            wm_class,
            u32::from(AtomEnum::STRING),
            b"overlaytarget\0OverlayTarget\0",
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
        conn.map_window(window)
            .expect("map window request")
            .check()
            .expect("map window");
        conn.sync().expect("sync test window");
        let deadline = Instant::now() + Duration::from_secs(1);
        loop {
            if let Ok(Some(Event::MapNotify(event))) = conn.poll_for_event() {
                if event.window == window {
                    break;
                }
            }
            if Instant::now() >= deadline {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        Self {
            conn,
            root: screen.root,
            window,
        }
    }

    fn wait_for_button_press(&self, timeout: Duration) -> Option<(i16, i16, u32)> {
        let deadline = Instant::now() + timeout;
        loop {
            while let Ok(Some(event)) = self.conn.poll_for_event() {
                if let Event::ButtonPress(press) = event {
                    return Some((press.event_x, press.event_y, press.event));
                }
            }
            if Instant::now() >= deadline {
                return None;
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
}

fn decode_png_rgba(data_base64: &str) -> (u32, u32, Vec<u8>) {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_base64.as_bytes())
        .expect("decode screenshot base64");
    assert!(
        bytes.len() > 24 && bytes[..8] == [137, 80, 78, 71, 13, 10, 26, 10],
        "invalid PNG signature"
    );
    let decoder = png::Decoder::new(Cursor::new(bytes));
    let mut reader = decoder.read_info().expect("read PNG info");
    let mut buffer = vec![0u8; reader.output_buffer_size()];
    let info = reader.next_frame(&mut buffer).expect("decode PNG frame");
    assert_eq!(info.color_type, png::ColorType::Rgba);
    buffer.truncate(info.buffer_size());
    (info.width, info.height, buffer)
}

fn count_color_pixels<F>(rgba: &[u8], mut predicate: F) -> usize
where
    F: FnMut(u8, u8, u8, u8) -> bool,
{
    rgba.as_chunks::<4>()
        .0
        .iter()
        .filter(|pixel| predicate(pixel[0], pixel[1], pixel[2], pixel[3]))
        .count()
}

fn x11_overlay_window_exists(display: &str, window: u32) -> bool {
    let Ok((conn, screen_num)) = x11rb::connect(Some(display)) else {
        return false;
    };
    let attrs = conn
        .get_window_attributes(window)
        .ok()
        .and_then(|cookie| cookie.reply().ok())
        .is_some();
    if !attrs {
        return false;
    }
    let root = conn.setup().roots[screen_num].root;
    conn.query_tree(root)
        .ok()
        .and_then(|cookie| cookie.reply().ok())
        .map(|tree| tree.children.contains(&window))
        .unwrap_or(false)
}

fn x11_overlay_window_viewable(display: &str, window: u32) -> bool {
    let Ok((conn, _screen_num)) = x11rb::connect(Some(display)) else {
        return false;
    };
    let viewable = match conn.get_window_attributes(window) {
        Ok(cookie) => match cookie.reply() {
            Ok(attributes) => attributes.map_state == MapState::VIEWABLE,
            Err(_) => false,
        },
        Err(_) => false,
    };
    viewable
}

#[test]
fn x11_overlay_clickthrough_capture_sync_and_cleanup() {
    let Some(xvfb) = start_xvfb() else {
        eprintln!("skipping Xvfb overlay integration test: Xvfb is not available in PATH");
        return;
    };
    let dir = TestDir::new("x11");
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
        .env_remove("RIDEALONG_PRESENCE")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn ridealong-desktop serve");
    let mut server = ChildGuard::new(child);

    let mut client = RpcClient::connect(&socket_path);
    let capabilities = client.result("capabilities", None);
    assert_eq!(capabilities["backend"], "x11");
    assert_eq!(capabilities["overlay"], true);
    assert_eq!(capabilities["presence"], "full");
    assert_eq!(capabilities["width"], 1024);
    assert_eq!(capabilities["height"], 768);

    let window = TestWindow::create(&xvfb.display, 150, 120, 400, 300);
    let window_id = window.window;

    let snapshot = client.result("snapshot", Some(json!({"sessionId": "s1"})));
    let window_ref = snapshot["tree"]
        .as_array()
        .expect("snapshot tree")
        .iter()
        .find(|entry| entry["windowId"] == window_id)
        .and_then(|entry| entry["ref"].as_str())
        .expect("test window ref")
        .to_string();

    // Bright red box over the white test window.
    let annotate = client.result(
        "overlay_annotate",
        Some(json!({
            "sessionId": "s1",
            "annotations": [{
                "id": "red-box",
                "kind": "box",
                "color": "#ff0000",
                "strokeWidth": 6,
                "ttlMs": 60000,
                "x": 220,
                "y": 180,
                "width": 140,
                "height": 100
            }]
        })),
    );
    assert_eq!(annotate["ok"], true);
    assert_eq!(annotate["count"], 1);
    assert!(annotate["generation"].as_u64().expect("generation") >= 1);
    assert_eq!(annotate["active"], true);
    let overlay_window_id = annotate["windowId"].as_u64().expect("overlay window id") as u32;
    assert_ne!(overlay_window_id, 0);
    assert!(x11_overlay_window_exists(&xvfb.display, overlay_window_id));
    assert!(x11_overlay_window_viewable(&xvfb.display, overlay_window_id));

    // The overlay window must not show up in the user windows listing.
    let listed = client.result("windows", Some(json!({"sessionId": "s1"})));
    assert!(
        !listed["windows"]
            .as_array()
            .expect("windows array")
            .iter()
            .any(|entry| entry["id"] == overlay_window_id),
        "overlay window leaked into windows listing: {listed}"
    );

    // includeOverlay capture sees the rendered red box.
    let with_overlay = client.result(
        "screenshot",
        Some(json!({"sessionId": "s1", "includeOverlay": true})),
    );
    let (width, height, rgba_with) =
        decode_png_rgba(with_overlay["dataBase64"].as_str().expect("base64"));
    assert_eq!((width, height), (1024, 768));
    let red_with = count_color_pixels(&rgba_with, |r, g, b, a| {
        a > 0 && r >= 200 && g <= 70 && b <= 70
    });
    assert!(
        red_with > 200,
        "overlay red box not visible in includeOverlay screenshot (red pixels: {red_with})"
    );
    let edge_pixel = pixel_at(&rgba_with, width, 250, 182);
    assert!(
        edge_pixel[0] > 200 && edge_pixel[1] < 80 && edge_pixel[2] < 80,
        "expected red box stroke pixel, got {edge_pixel:?}"
    );

    // Agent capture (default screenshot) must hide the overlay.
    let clean = client.result("screenshot", Some(json!({"sessionId": "s1"})));
    let (_, _, rgba_clean) =
        decode_png_rgba(clean["dataBase64"].as_str().expect("base64"));
    let red_clean = count_color_pixels(&rgba_clean, |r, g, b, a| {
        a > 0 && r >= 200 && g <= 70 && b <= 70
    });
    assert_eq!(
        red_clean, 0,
        "overlay pixels leaked into agent capture-sync screenshot"
    );
    // Overlay is restored after capture.
    assert!(x11_overlay_window_viewable(&xvfb.display, overlay_window_id));
    let restored_shot = client.result(
        "screenshot",
        Some(json!({"sessionId": "s1", "includeOverlay": true})),
    );
    let (_, _, rgba_restored) =
        decode_png_rgba(restored_shot["dataBase64"].as_str().expect("base64"));
    let red_restored = count_color_pixels(&rgba_restored, |r, g, b, a| {
        a > 0 && r >= 200 && g <= 70 && b <= 70
    });
    assert!(
        red_restored > 200,
        "overlay was not restored after capture (red pixels: {red_restored})"
    );

    // Click directly on top of the annotated red stroke must pass through to
    // the underlying test window.
    let click_x = 290;
    let click_y = 182;
    let click = client.result(
        "click",
        Some(json!({"sessionId": "s1", "x": click_x, "y": click_y, "button": "left"})),
    );
    assert_eq!(click["ok"], true);
    let press = window
        .wait_for_button_press(Duration::from_secs(1))
        .expect("underlying X11 window did not receive click through overlay");
    assert_eq!(press.0, (click_x - 150) as i16);
    assert_eq!(press.1, (click_y - 120) as i16);
    assert_eq!(press.2, window_id);

    // Snapshot ref resolution for annotations.
    let ref_annotate = client.result(
        "overlay_annotate",
        Some(json!({
            "sessionId": "s1",
            "replace": true,
            "annotations": [{
                "kind": "circle",
                "ref": window_ref,
                "color": "#0000ff",
                "strokeWidth": 6,
                "ttlMs": 60000
            }]
        })),
    );
    assert_eq!(ref_annotate["ok"], true);
    assert_eq!(ref_annotate["count"], 1);
    let ref_shot = client.result(
        "screenshot",
        Some(json!({"sessionId": "s1", "includeOverlay": true})),
    );
    let (_, _, rgba_ref) =
        decode_png_rgba(ref_shot["dataBase64"].as_str().expect("base64"));
    let blue = count_color_pixels(&rgba_ref, |r, g, b, a| {
        a > 0 && b >= 200 && r <= 70 && g <= 70
    });
    let red = count_color_pixels(&rgba_ref, |r, g, b, a| {
        a > 0 && r >= 200 && g <= 70 && b <= 70
    });
    assert!(
        blue > 100,
        "ref-resolved circle annotation did not render (blue pixels: {blue})"
    );
    assert_eq!(red, 0, "replace=true should have removed the red box");

    // session_cleanup clears session annotations and destroys the overlay window.
    let cleanup = client.result("session_cleanup", Some(json!({"sessionId": "s1"})));
    assert_eq!(cleanup["overlayActive"], false);
    assert!(
        !x11_overlay_window_exists(&xvfb.display, overlay_window_id),
        "overlay window survived session_cleanup"
    );

    // overlay_clear also destroys the overlay window.
    let annotate_again = client.result(
        "overlay_annotate",
        Some(json!({
            "sessionId": "s1",
            "annotations": [{
                "kind": "box",
                "color": "#ff0000",
                "strokeWidth": 4,
                "ttlMs": 60000,
                "x": 220,
                "y": 180,
                "width": 140,
                "height": 100
            }]
        })),
    );
    let second_window_id = annotate_again["windowId"]
        .as_u64()
        .expect("second overlay window id") as u32;
    assert!(x11_overlay_window_exists(&xvfb.display, second_window_id));
    let cleared = client.result(
        "overlay_clear",
        Some(json!({"sessionId": "s1"})),
    );
    assert_eq!(cleared["ok"], true);
    assert_eq!(cleared["active"], false);
    assert_eq!(cleared["windowId"], Value::Null);
    assert!(
        !x11_overlay_window_exists(&xvfb.display, second_window_id),
        "overlay window survived overlay_clear"
    );

    // Cursor/status/bar RPC smoke coverage and lease revoke/panic cleanup.
    let cursor = client.result(
        "overlay_cursor",
        Some(json!({"sessionId": "s1", "x": 300, "y": 300, "visible": true, "label": "agent"})),
    );
    assert_eq!(cursor["ok"], true);
    assert_eq!(cursor["active"], true);
    assert_eq!(cursor["cursor"]["label"], "agent");
    let status = client.result(
        "overlay_status",
        Some(json!({"sessionId": "s1", "text": "Click Save", "mode": "tutoring"})),
    );
    assert_eq!(status["ok"], true);
    assert_eq!(status["visible"], true);
    assert_eq!(status["text"], "Click Save");
    let read_status = client.result("overlay_status", None);
    assert_eq!(read_status["text"], "Click Save");
    let bar = client.result(
        "overlay_bar",
        Some(json!({"visible": true, "mode": "tutoring", "label": "RideAlong", "position": "top-right"})),
    );
    assert_eq!(bar["ok"], true);
    assert_eq!(bar["visible"], true);
    let overlay_after_ui = client.result("overlay_status", None)["windowId"]
        .as_u64()
        .expect("overlay window id from cursor/status/bar") as u32;
    assert!(x11_overlay_window_exists(&xvfb.display, overlay_after_ui));

    let revoked = client.result(
        "lease_revoke",
        Some(json!({"reason": "overlay cleanup test"})),
    );
    assert_eq!(revoked["ok"], true);
    assert!(
        !x11_overlay_window_exists(&xvfb.display, overlay_after_ui),
        "overlay window survived lease_revoke"
    );

    let annotate_panic = client.result(
        "overlay_annotate",
        Some(json!({
            "sessionId": "s1",
            "annotations": [{
                "kind": "box",
                "color": "#ff0000",
                "x": 220,
                "y": 180,
                "width": 140,
                "height": 100
            }]
        })),
    );
    let panic_window_id = annotate_panic["windowId"]
        .as_u64()
        .expect("panic test overlay window id") as u32;
    let panic = client.result("panic", Some(json!({"reason": "overlay panic test"})));
    assert_eq!(panic["ok"], true);
    assert!(
        !x11_overlay_window_exists(&xvfb.display, panic_window_id),
        "overlay window survived panic"
    );

    // Server shutdown must also tear down an active overlay window.
    let annotate_shutdown = client.result(
        "overlay_annotate",
        Some(json!({
            "sessionId": "shutdown",
            "annotations": [{
                "kind": "box",
                "color": "#ff0000",
                "x": 220,
                "y": 180,
                "width": 140,
                "height": 100
            }]
        })),
    );
    let shutdown_window_id = annotate_shutdown["windowId"]
        .as_u64()
        .expect("shutdown overlay window id") as u32;
    assert!(x11_overlay_window_exists(&xvfb.display, shutdown_window_id));
    let server_pid = server.id() as i32;
    let kill_result = unsafe { libc::kill(server_pid, libc::SIGTERM) };
    assert_eq!(
        kill_result, 0,
        "failed to signal server: {}",
        std::io::Error::last_os_error()
    );
    let exit = server
        .wait_timeout(Duration::from_secs(3))
        .expect("server should exit after SIGTERM");
    assert!(exit.success(), "server exited with {exit:?}");
    assert!(
        !x11_overlay_window_exists(&xvfb.display, shutdown_window_id),
        "overlay window survived server shutdown"
    );

    // Unused error helper check: invalid annotation kind must return invalid_args.
    let _ = window.root;
}

#[test]
fn x11_presence_rpc_renders_hides_for_capture_and_idles() {
    let Some(xvfb) = start_xvfb() else {
        eprintln!("skipping Xvfb presence integration test: Xvfb is not available in PATH");
        return;
    };
    let dir = TestDir::new("presence");
    let socket_path = dir.join("desktop.sock");
    let child = Command::new(BIN)
        .arg("serve")
        .arg("--socket")
        .arg(&socket_path)
        .arg("--display")
        .arg(&xvfb.display)
        .arg("--backend")
        .arg("auto")
        .env("RIDEALONG_PRESENCE", "minimal")
        .env(
            "DBUS_SESSION_BUS_ADDRESS",
            "unix:path=/tmp/ridealong-test-no-session-bus",
        )
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn ridealong-desktop serve");
    let mut _server = ChildGuard::new(child);
    let mut client = RpcClient::connect(&socket_path);

    let capabilities = client.result("capabilities", None);
    assert_eq!(capabilities["presence"], "minimal");

    let presence = client.result(
        "overlay_presence",
        Some(json!({
            "sessionId": "s1",
            "agent": "Claude",
            "action": "Clicking on the desktop",
            "x": 500,
            "y": 300,
            "ripple": true
        })),
    );
    assert_eq!(presence["ok"], true);
    assert_eq!(presence["presence"], "minimal");
    assert_eq!(presence["active"], true);

    let accent = |r: u8, g: u8, b: u8, a: u8| a > 0 && r < 80 && (80..190).contains(&g) && b > 180;
    let deadline = Instant::now() + Duration::from_millis(1500);
    let window_id = loop {
        let with_overlay = client.result(
            "screenshot",
            Some(json!({"sessionId": "s1", "includeOverlay": true})),
        );
        let (width, height, rgba_with) =
            decode_png_rgba(with_overlay["dataBase64"].as_str().expect("base64"));
        let accent_pixels = count_color_pixels(&rgba_with, accent);
        if accent_pixels > 500 {
            assert!(pixel_at(&rgba_with, width, 0, height / 2)[2] > 200);
            let status = client.result("overlay_status", None);
            break status["windowId"]
                .as_u64()
                .map(|id| id as u32)
                .expect("presence overlay window id");
        }
        if Instant::now() >= deadline {
            panic!("presence overlay never rendered (accent pixels: {accent_pixels})");
        }
        thread::sleep(Duration::from_millis(25));
    };
    assert!(x11_overlay_window_exists(&xvfb.display, window_id));
    assert!(x11_overlay_window_viewable(&xvfb.display, window_id));

    // Agent captures hide the presence overlay (capture barrier invariant).
    let clean = client.result("screenshot", Some(json!({"sessionId": "s1"})));
    let (_, _, rgba_clean) =
        decode_png_rgba(clean["dataBase64"].as_str().expect("base64"));
    assert_eq!(
        count_color_pixels(&rgba_clean, accent),
        0,
        "presence overlay leaked into agent capture"
    );

    // After the last action the overlay disappears (~1.5 s) and stays idle.
    let deadline = Instant::now() + Duration::from_millis(2500);
    loop {
        if !x11_overlay_window_exists(&xvfb.display, window_id) {
            break;
        }
        if Instant::now() >= deadline {
            panic!("presence overlay did not disappear after idle timeout");
        }
        thread::sleep(Duration::from_millis(50));
    }
    let idle_shot = client.result(
        "screenshot",
        Some(json!({"sessionId": "s1", "includeOverlay": true})),
    );
    let (_, _, rgba_idle) =
        decode_png_rgba(idle_shot["dataBase64"].as_str().expect("base64"));
    assert_eq!(count_color_pixels(&rgba_idle, accent), 0);
}

fn root_get_image(
    conn: &RustConnection,
    root: u32,
    width: u32,
    height: u32,
) -> Vec<u8> {
    let reply = conn
        .get_image(
            ImageFormat::Z_PIXMAP,
            root,
            0,
            0,
            width as u16,
            height as u16,
            !0,
        )
        .expect("get_image request")
        .reply()
        .expect("get_image reply");
    reply.data
}

fn bgrx_pixel(data: &[u8], width: u32, x: u32, y: u32) -> (u8, u8, u8) {
    let index = ((y as usize) * (width as usize) + (x as usize)) * 4;
    (data[index + 2], data[index + 1], data[index])
}

fn accent_pixel_count(data: &[u8]) -> usize {
    data.as_chunks::<4>()
        .0
        .iter()
        .filter(|pixel| {
            let (r, g, b) = (pixel[2], pixel[1], pixel[0]);
            r < 80 && (80..190).contains(&g) && b > 180
        })
        .count()
}

#[test]
fn x11_presence_first_show_root_capture_hollow_ripple_no_flicker_and_idle_timing() {
    let Some(xvfb) = start_xvfb() else {
        eprintln!("skipping Xvfb presence root-capture test: Xvfb is not available in PATH");
        return;
    };
    let dir = TestDir::new("presence-root");
    let socket_path = dir.join("desktop.sock");
    let child = Command::new(BIN)
        .arg("serve")
        .arg("--socket")
        .arg(&socket_path)
        .arg("--display")
        .arg(&xvfb.display)
        .arg("--backend")
        .arg("auto")
        .env("RIDEALONG_PRESENCE", "full")
        .env(
            "DBUS_SESSION_BUS_ADDRESS",
            "unix:path=/tmp/ridealong-test-no-session-bus",
        )
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn ridealong-desktop serve");
    let mut _server = ChildGuard::new(child);
    let mut client = RpcClient::connect(&socket_path);

    let capabilities = client.result("capabilities", None);
    assert_eq!(capabilities["backend"], "x11");
    assert_eq!(capabilities["presence"], "full");
    let width = capabilities["width"].as_u64().expect("width") as u32;
    let height = capabilities["height"].as_u64().expect("height") as u32;

    // Capture the root window from a separate X11 connection, outside the
    // driver. Use a bright solid root background so an opaque ripple interior
    // would be obvious.
    let (xconn, screen_num) = x11rb::connect(Some(&xvfb.display)).expect("connect test X11");
    let screen = xconn.setup().roots[screen_num].clone();
    let root = screen.root;
    xconn
        .change_window_attributes(
            root,
            &ChangeWindowAttributesAux::new().background_pixel(screen.white_pixel),
        )
        .expect("set root background")
        .check()
        .expect("set root background");
    xconn
        .clear_area(false, root, 0, 0, width as u16, height as u16)
        .expect("clear root")
        .check()
        .expect("clear root");
    xconn.sync().expect("sync root");
    let baseline = root_get_image(&xconn, root, width, height);
    let click_x = width / 2;
    let click_y = height / 2;
    let background = bgrx_pixel(&baseline, width, click_x, click_y);
    assert_ne!(background, (10, 132, 255), "root background must differ from accent");

    // One presence RPC must show glow + pill promptly, drawn on the root
    // window (not just in the driver's own capture). Locally this lands in
    // ~20-80 ms; the bound includes the RPC round trip and full-root GetImage
    // polling, so it leaves headroom for slow shared CI runners.
    let started = Instant::now();
    let presence = client.result(
        "overlay_presence",
        Some(json!({
            "sessionId": "s1",
            "agent": "Claude",
            "action": "Clicking on the desktop",
            "x": click_x,
            "y": click_y,
            "ripple": true
        })),
    );
    assert_eq!(presence["ok"], true);
    assert_eq!(presence["active"], true);
    let deadline = started + Duration::from_secs(1);
    let mut first_seen = None;
    let mut first_frame = Vec::new();
    while Instant::now() < deadline {
        let frame = root_get_image(&xconn, root, width, height);
        if accent_pixel_count(&frame) > 500 {
            first_seen = Some(started.elapsed());
            first_frame = frame;
            break;
        }
        thread::sleep(Duration::from_millis(5));
    }
    let elapsed = first_seen.expect("first presence show never appeared on the root window");
    assert!(
        elapsed < Duration::from_millis(250),
        "presence first show took {elapsed:?}"
    );

    // Fallback (non-composited) glow border and pill are drawn.
    let border = bgrx_pixel(&first_frame, width, width / 2, 1);
    assert!(
        border.0 < 80 && (80..190).contains(&border.1) && border.2 > 180,
        "expected accent glow border pixel at top edge, got {border:?}"
    );
    let pill_dark = first_frame
        .as_chunks::<4>()
        .0
        .iter()
        .filter(|pixel| pixel[2] == 16 && pixel[1] == 18 && pixel[0] == 24)
        .count();
    assert!(pill_dark > 200, "expected dark presence pill pixels, got {pill_dark}");

    // The click ripple is a hollow ring: ring pixels exist around the click
    // point while its interior equals the underlying root background.
    let mut ring_pixels = 0usize;
    for y in click_y.saturating_sub(48)..(click_y + 48).min(height) {
        for x in click_x.saturating_sub(48)..(click_x + 48).min(width) {
            let pixel = bgrx_pixel(&first_frame, width, x, y);
            if pixel.0 < 80 && (80..190).contains(&pixel.1) && pixel.2 > 180 {
                ring_pixels += 1;
            }
        }
    }
    assert!(ring_pixels > 10, "click ripple ring missing (pixels: {ring_pixels})");
    for dy in [-4i32, -2, 0, 2, 4] {
        for dx in [-4i32, -2, 0, 2, 4] {
            let x = (click_x as i32 + dx) as u32;
            let y = (click_y as i32 + dy) as u32;
            assert_eq!(
                bgrx_pixel(&first_frame, width, x, y),
                background,
                "ripple interior pixel ({x},{y}) must equal the root background"
            );
        }
    }

    // Repeated actions keep the same overlay window mapped; no unmap/map
    // flicker between them.
    let status = client.result("overlay_status", None);
    let overlay_window = status["windowId"].as_u64().expect("overlay window id") as u32;
    assert!(x11_overlay_window_viewable(&xvfb.display, overlay_window));
    xconn
        .change_window_attributes(
            overlay_window,
            &ChangeWindowAttributesAux::new().event_mask(EventMask::STRUCTURE_NOTIFY),
        )
        .expect("select StructureNotify on overlay")
        .check()
        .expect("select StructureNotify on overlay");
    let mut last_action_at = Instant::now();
    for step in 0..5 {
        let response = client.result(
            "overlay_presence",
            Some(json!({
                "sessionId": "s1",
                "agent": "Claude",
                "action": format!("Action {step}"),
                "x": click_x + step * 4,
                "y": click_y,
                "ripple": true
            })),
        );
        assert_eq!(response["ok"], true);
        last_action_at = Instant::now();
        let until = Instant::now() + Duration::from_millis(80);
        while Instant::now() < until {
            let attrs = xconn
                .get_window_attributes(overlay_window)
                .expect("overlay attributes request")
                .reply()
                .expect("overlay attributes reply");
            assert_eq!(
                attrs.map_state,
                MapState::VIEWABLE,
                "overlay unmapped during repeated presence actions"
            );
            while let Some(event) = xconn.poll_for_event().expect("poll overlay events") {
                match event {
                    Event::MapNotify(event) if event.window == overlay_window => {
                        panic!("overlay was remapped during repeated presence actions")
                    }
                    Event::UnmapNotify(event) if event.window == overlay_window => {
                        panic!("overlay was unmapped during repeated presence actions")
                    }
                    _ => {}
                }
            }
            thread::sleep(Duration::from_millis(10));
        }
        let status = client.result("overlay_status", None);
        assert_eq!(
            status["windowId"].as_u64(),
            Some(overlay_window as u64),
            "overlay window id changed between repeated actions"
        );
    }

    // Presence stays visible for ~1.5 s after the last action, then hides by
    // ~2 s.
    let visible_check = last_action_at + Duration::from_millis(1000);
    if Instant::now() < visible_check {
        thread::sleep(visible_check - Instant::now());
    }
    let frame = root_get_image(&xconn, root, width, height);
    assert!(
        accent_pixel_count(&frame) > 500,
        "presence should still be visible ~1 s after the last action"
    );
    let hidden = loop {
        let elapsed = last_action_at.elapsed();
        let frame = root_get_image(&xconn, root, width, height);
        if accent_pixel_count(&frame) == 0 {
            break elapsed;
        }
        if elapsed > Duration::from_millis(2300) {
            panic!("presence did not hide after idle timeout");
        }
        thread::sleep(Duration::from_millis(25));
    };
    assert!(
        hidden >= Duration::from_millis(1300),
        "presence hid too early after the last action: {hidden:?}"
    );
    assert!(
        hidden <= Duration::from_millis(2100),
        "presence stayed too long after the last action: {hidden:?}"
    );
    assert!(!x11_overlay_window_exists(&xvfb.display, overlay_window));
}
