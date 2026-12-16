#![allow(dead_code, unused_imports)]

use std::process::Command;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

#[path = "../src/panic.rs"]
mod panic;
#[path = "../src/session.rs"]
mod session;

#[path = "../src/macos/mod.rs"]
mod macos;
#[path = "../src/windows/mod.rs"]
mod windows;

use macos::accessibility::{normalize_ax_node, normalize_ax_role, RawAxNode};
use macos::capture::{agent_capture_filter, ScreenCaptureFilter};
use macos::input::{
    is_synthetic_cg_event, MacEventTapState, MacInputState, CG_KEYCODE_ESCAPE, EVENT_SOURCE_USER_DATA_MAGIC,
};
use macos::overlay::{MacControlBarSpec, MacOverlayWindowSpec};
use macos::permissions::{
    MacPermissionStatus, ACCESSIBILITY_REMEDIATION, INPUT_MONITORING_REMEDIATION,
    SCREEN_RECORDING_REMEDIATION,
};
use macos::{
    macos_capabilities, macos_capabilities_json, BACKEND as MAC_BACKEND,
    CONTAINMENT_LIMITATION as MAC_CONTAINMENT_LIMITATION,
};
use session::{DriverError, Rect};
use windows::capture::{
    affinity_excludes_from_capture, WindowsCaptureDescriptor, WDA_EXCLUDEFROMCAPTURE,
};
use windows::input::{
    is_injected_win_key, is_injected_win_mouse, WindowsHookState, WindowsInputState, LLKHF_INJECTED,
    LLMHF_INJECTED, RIDEALONG_EXTRA_INFO_MAGIC, VK_ESCAPE,
};
use windows::overlay::{WindowsControlBarSpec, WindowsOverlaySpec};
use windows::uac::{check_target_window_elevation, UacElevationState};
use windows::uia::{normalize_uia_control_type, normalize_uia_node, RawUiaNode};
use windows::{
    windows_capabilities, windows_capabilities_json, BACKEND as WINDOWS_BACKEND,
};

#[test]
fn macos_synthetic_cg_event_filtering_magic_vs_zero() {
    assert_eq!(EVENT_SOURCE_USER_DATA_MAGIC, 0x5249_4445_414C_4F4E);
    assert!(is_synthetic_cg_event(EVENT_SOURCE_USER_DATA_MAGIC));
    assert!(!is_synthetic_cg_event(0));
    assert!(!is_synthetic_cg_event(0x1234));

    let base = Instant::now();
    let mut tap = MacEventTapState::default();

    // Synthetic Escape events never count as human activity or double-Esc.
    let synthetic = tap.handle_key_code(
        CG_KEYCODE_ESCAPE,
        true,
        EVENT_SOURCE_USER_DATA_MAGIC,
        base,
    );
    assert!(synthetic.synthetic);
    assert!(!synthetic.human_activity);
    assert!(!synthetic.double_esc);
    let synthetic_mouse = tap.handle_mouse_event(EVENT_SOURCE_USER_DATA_MAGIC);
    assert!(synthetic_mouse.synthetic);
    assert!(!synthetic_mouse.human_activity);
    assert_eq!(tap.synthetic_events_seen(), 2);
    assert_eq!(tap.physical_events_seen(), 0);

    // Physical double-Escape triggers human priority/panic detection.
    assert!(tap.handle_key_code(CG_KEYCODE_ESCAPE, true, 0, base).human_activity);
    assert!(tap
        .handle_key_code(CG_KEYCODE_ESCAPE, false, 0, base + Duration::from_millis(15))
        .human_activity);
    let second = tap.handle_key_code(
        CG_KEYCODE_ESCAPE,
        true,
        0,
        base + Duration::from_millis(40),
    );
    assert!(!second.synthetic);
    assert!(second.human_activity);
    assert!(second.double_esc);
    assert_eq!(tap.physical_events_seen(), 3);

    let physical_mouse = tap.handle_mouse_event(0);
    assert!(!physical_mouse.synthetic);
    assert!(physical_mouse.human_activity);
}

#[test]
fn macos_held_input_release_all_drains_keys_and_buttons() {
    let mut input = MacInputState::new();
    input.key_down(56, "Shift");
    input.key_down(59, "Control");
    input.button_down(0, "left");
    assert_eq!(input.held_count(), 3);
    assert!(input.is_key_held(56));
    assert!(input.is_button_held(0));

    let released = input.release_all();
    assert_eq!(released.keys.len(), 2);
    assert_eq!(released.buttons.len(), 1);
    assert_eq!(released.len(), 3);
    assert!(released.keys.iter().any(|(code, name)| *code == 56 && name == "Shift"));
    assert!(released.buttons.iter().any(|(button, name)| *button == 0 && name == "left"));
    assert!(input.is_empty());
    assert_eq!(input.held_count(), 0);
    assert!(input.release_all().is_empty());
}

#[test]
fn macos_permission_remediation_messages() {
    let all = MacPermissionStatus::from_flags(true, true, true);
    assert!(all.all_granted);
    assert!(all.remediation.is_empty());
    assert!(!all.needs_onboarding());
    assert_eq!(all.is_granted("screen_recording"), Some(true));
    assert_eq!(all.is_granted("accessibility"), Some(true));
    assert_eq!(all.is_granted("input_monitoring"), Some(true));

    let denied = MacPermissionStatus::all_denied();
    assert!(!denied.all_granted);
    assert_eq!(denied.remediation.len(), 3);
    assert_eq!(denied.remediation[0], SCREEN_RECORDING_REMEDIATION);
    assert_eq!(denied.remediation[1], ACCESSIBILITY_REMEDIATION);
    assert_eq!(denied.remediation[2], INPUT_MONITORING_REMEDIATION);
    for permission in ["Screen Recording", "Accessibility", "Input Monitoring"] {
        assert!(
            denied
                .remediation
                .iter()
                .any(|line| line.contains("System Settings > Privacy & Security") && line.contains(permission)),
            "missing remediation for {permission}: {:?}",
            denied.remediation
        );
    }

    let missing_accessibility = MacPermissionStatus::from_flags(true, false, true);
    assert!(!missing_accessibility.all_granted);
    assert_eq!(missing_accessibility.remediation, vec![ACCESSIBILITY_REMEDIATION.to_string()]);
    assert!(missing_accessibility.remediation_text().contains("Accessibility"));

    let capabilities = macos_capabilities();
    assert_eq!(capabilities.backend, MAC_BACKEND);
    assert_eq!(capabilities.capture, "screencapturekit");
    assert_eq!(capabilities.input, "coregraphics");
    assert_eq!(capabilities.accessibility, "axuielement");
    assert_eq!(capabilities.overlay, "nswindow");
    assert_eq!(capabilities.containment, "process_group_launchd");
    assert!(capabilities
        .limitations
        .iter()
        .any(|line| line == MAC_CONTAINMENT_LIMITATION));
    assert!(capabilities
        .limitations
        .iter()
        .any(|line| line.contains("cgroups")));
    assert!(capabilities.permissions.all_granted == capabilities.permissions.screen_recording
        && capabilities.permissions.all_granted
            == (capabilities.permissions.screen_recording
                && capabilities.permissions.accessibility
                && capabilities.permissions.input_monitoring));
    let json = macos_capabilities_json();
    assert_eq!(json["permissions"]["screen_recording"], capabilities.permissions.screen_recording);
}

#[test]
fn macos_screencapturekit_always_excludes_own_overlay_windows() {
    let filter = ScreenCaptureFilter::new(7, &[1001, 1002]);
    assert_eq!(filter.display_id, 7);
    assert!(!filter.shows_cursor);
    assert!(filter.excluded(1001));
    assert!(filter.excluded(1002));
    assert!(!filter.excluded(2000));
    assert!(filter.includes_window(2000));
    assert!(filter.excludes_all_overlays(&[1001, 1002]));
    assert!(filter.excludes_overlay_windows(&[1001, 1002]));
    assert_eq!(filter.window_count(), 2);

    let mut filter = filter;
    assert_eq!(filter.ensure_overlay_excluded(&[1002, 1003]), 1);
    assert_eq!(filter.ensure_overlay_excluded(&[1001, 1003]), 0);
    assert!(filter.excludes_all_overlays(&[1001, 1002, 1003]));

    let with_cursor = agent_capture_filter(7, &[1001], true);
    assert!(with_cursor.shows_cursor);
    assert!(with_cursor.excluded(1001));
    assert!(!with_cursor.excludes(1002));

    let descriptor = with_cursor.content_filter_descriptor();
    assert_eq!(descriptor.kind, "display");
    assert_eq!(descriptor.display_id, 7);
    assert_eq!(descriptor.excluded_window_ids, vec![1001]);
    assert!(!descriptor.captures_own_overlay);
}

#[test]
fn macos_axuielement_normalization_into_unified_snapshot_tree() {
    assert_eq!(normalize_ax_role("AXButton"), "push_button");
    assert_eq!(normalize_ax_role("AXWindow"), "window");
    assert_eq!(normalize_ax_role("AXTextField"), "entry");
    assert_eq!(normalize_ax_role("AXCheckBox"), "check_box");
    assert_eq!(normalize_ax_role("AXStaticText"), "label");
    assert_eq!(normalize_ax_role("AXMenuItem"), "menu_item");

    let raw = RawAxNode::new(
        "AXButton",
        "Save",
        Rect {
            x: 10,
            y: 20,
            width: 120,
            height: 36,
        },
    )
    .with_enabled(true)
    .with_focused(true)
    .with_actions(["AXPress"]);
    let node = normalize_ax_node(&raw);
    assert_eq!(node.role, "push_button");
    assert_eq!(node.name, "Save");
    assert_eq!(
        node.bounds,
        Rect {
            x: 10,
            y: 20,
            width: 120,
            height: 36
        }
    );
    assert_eq!(node.actions, vec!["press".to_string()]);
    assert!(node.states.contains(&"enabled".to_string()));
    assert!(node.states.contains(&"focused".to_string()));

    let fallback = RawAxNode::new("AXStaticText", " ", Rect { x: 0, y: 0, width: 10, height: 10 })
        .with_description("Status label")
        .with_enabled(false);
    let normalized = normalize_ax_node(&fallback);
    assert_eq!(normalized.role, "label");
    assert_eq!(normalized.name, "Status label");
    assert!(normalized.states.contains(&"disabled".to_string()));
    assert!(normalized.actions.is_empty());
}

#[test]
fn macos_overlay_window_and_control_bar_specs() {
    let overlay = MacOverlayWindowSpec::annotation();
    assert_eq!(overlay.level, "status_bar_plus_1");
    assert!(overlay.ignores_mouse_events);
    assert_eq!(
        overlay.collection_behavior,
        vec!["canJoinAllSpaces".to_string(), "fullScreenAuxiliary".to_string()]
    );
    assert!(overlay.is_click_through());
    assert!(overlay.joins_all_spaces());
    assert!(overlay.full_screen_auxiliary());
    assert!(overlay.validate().is_ok());

    let control = MacOverlayWindowSpec::control_bar();
    assert!(!control.ignores_mouse_events);
    assert!(!control.is_click_through());

    let control_spec = MacControlBarSpec::new();
    assert!(!control_spec.ignores_mouse_events);
    assert!(control_spec.accepts_mouse_events);
    assert!(control_spec.non_activating);
    assert!(control_spec.is_non_activating());
    assert_eq!(control_spec.panel_style, "nonactivatingPanel");
    assert!(!control_spec.window_spec().ignores_mouse_events);
}

#[test]
fn windows_injected_key_and_mouse_filtering() {
    assert_eq!(RIDEALONG_EXTRA_INFO_MAGIC, 0x5249_4445);
    assert_eq!(LLKHF_INJECTED, 0x10);
    assert_eq!(LLMHF_INJECTED, 0x01);

    // Physical hardware input: untagged and not injected.
    assert!(!is_injected_win_key(0, 0));
    assert!(!is_injected_win_mouse(0, 0));

    // SendInput events: injected flag and/or RideAlong extra-info magic.
    assert!(is_injected_win_key(LLKHF_INJECTED, 0));
    assert!(is_injected_win_key(0, RIDEALONG_EXTRA_INFO_MAGIC));
    assert!(is_injected_win_key(LLKHF_INJECTED, RIDEALONG_EXTRA_INFO_MAGIC));
    assert!(is_injected_win_mouse(LLMHF_INJECTED, 0));
    assert!(is_injected_win_mouse(0, RIDEALONG_EXTRA_INFO_MAGIC));
    assert!(is_injected_win_mouse(LLMHF_INJECTED, RIDEALONG_EXTRA_INFO_MAGIC));

    let base = Instant::now();
    let mut hooks = WindowsHookState::new();
    let injected_key = hooks.handle_key_code(
        VK_ESCAPE,
        true,
        LLKHF_INJECTED,
        0,
        base,
    );
    assert!(injected_key.injected);
    assert!(!injected_key.human_activity);
    assert!(!injected_key.double_esc);
    let tagged_mouse = hooks.handle_mouse_event(0, RIDEALONG_EXTRA_INFO_MAGIC);
    assert!(tagged_mouse.injected);
    assert!(!tagged_mouse.human_activity);
    assert_eq!(hooks.injected_events_seen(), 2);
    assert_eq!(hooks.physical_events_seen(), 0);

    // Physical hardware double-Escape completes the panic gesture.
    assert!(hooks.handle_key_code(VK_ESCAPE, true, 0, 0, base).human_activity);
    assert!(hooks
        .handle_key_code(VK_ESCAPE, false, 0, 0, base + Duration::from_millis(20))
        .human_activity);
    let second = hooks.handle_key_code(
        VK_ESCAPE,
        true,
        0,
        0,
        base + Duration::from_millis(50),
    );
    assert!(!second.injected);
    assert!(second.human_activity);
    assert!(second.double_esc);
    assert_eq!(hooks.physical_events_seen(), 3);

    let physical_mouse = hooks.handle_mouse_event(0, 0);
    assert!(!physical_mouse.injected);
    assert!(physical_mouse.human_activity);
}

#[test]
fn windows_held_input_release_all_drains_keys_and_buttons() {
    let mut input = WindowsInputState::new();
    input.key_down(0x11, "Control");
    input.key_down(0x12, "Alt");
    input.button_down(1, "left");
    assert_eq!(input.held_count(), 3);
    assert!(input.is_key_held(0x11));
    assert!(input.is_button_held(1));

    let released = input.release_all();
    assert_eq!(released.keys.len(), 2);
    assert_eq!(released.buttons.len(), 1);
    assert_eq!(released.len(), 3);
    assert!(released.keys.iter().any(|(vk, name)| *vk == 0x11 && name == "Control"));
    assert!(released.buttons.iter().any(|(button, name)| *button == 1 && name == "left"));
    assert!(input.is_empty());
    assert!(input.release_all().is_empty());
}

#[test]
fn windows_uac_elevation_refusal_cases() {
    assert!(check_target_window_elevation(false, false).is_ok());
    assert!(check_target_window_elevation(true, true).is_ok());
    assert!(check_target_window_elevation(true, false).is_ok());

    let error = check_target_window_elevation(false, true)
        .expect_err("non-elevated driver must refuse elevated UAC windows");
    assert!(matches!(error, DriverError::ControlLocked(_)));
    assert_eq!(error.machine_code(), "control_locked");
    let message = error.message().to_ascii_lowercase();
    assert!(message.contains("permission_denied"));
    assert!(message.contains("elevated"));
    assert!(message.contains("uac"));
    assert!(message.contains("driver_elevated=false"));
    assert!(message.contains("target_elevated=true"));

    let state = UacElevationState { driver_elevated: false };
    assert!(!state.elevated());
    assert!(!state.can_control_elevated());
    assert!(state.check_target(false).is_ok());
    assert!(state.check_target(true).is_err());

    let capabilities = windows_capabilities();
    assert_eq!(capabilities.backend, WINDOWS_BACKEND);
    assert_eq!(capabilities.capture, "wgc_dxgi");
    assert_eq!(capabilities.input, "sendinput");
    assert_eq!(capabilities.accessibility, "uiautomation");
    assert_eq!(capabilities.overlay, "layered_window");
    assert_eq!(capabilities.containment, "job_object_kill_on_close");
    assert!(!capabilities.elevated);
    assert!(!capabilities.uac.driver_elevated);
    assert!(capabilities
        .limitations
        .iter()
        .any(|line| line.contains("UAC") && line.contains("elevated: false")));
}

#[test]
fn windows_capture_descriptor_excludes_overlay_with_wda_excludefromcapture() {
    assert_eq!(WDA_EXCLUDEFROMCAPTURE, 0x0000_0011);
    assert!(affinity_excludes_from_capture(WDA_EXCLUDEFROMCAPTURE));
    assert!(!affinity_excludes_from_capture(0));

    let mut descriptor = WindowsCaptureDescriptor::new(2, &[500, 501]);
    assert_eq!(descriptor.backend, "wgc_dxgi");
    assert_eq!(descriptor.display_id, 2);
    assert!(!descriptor.shows_cursor);
    assert_eq!(descriptor.overlay_display_affinity, WDA_EXCLUDEFROMCAPTURE);
    assert!(descriptor.own_overlay_excluded());
    assert!(descriptor.excluded(500));
    assert!(descriptor.excluded(501));
    assert!(!descriptor.excluded(600));
    assert!(descriptor.excludes_all_overlays(&[500, 501]));
    assert_eq!(descriptor.ensure_overlay_excluded(&[501, 502]), 1);
    assert!(descriptor.excludes_all_overlays(&[500, 501, 502]));
    assert!(descriptor.uses_wgc());
    assert!(descriptor.dxgi_fallback_available());

    let cursor = WindowsCaptureDescriptor::agent_capture(2, &[777], true);
    assert!(cursor.shows_cursor);
    assert!(cursor.excluded(777));
    assert!(!cursor.excluded(778));
}

#[test]
fn windows_uia_normalization_into_unified_snapshot_tree() {
    assert_eq!(normalize_uia_control_type("ControlType.Button"), "push_button");
    assert_eq!(normalize_uia_control_type("Button"), "push_button");
    assert_eq!(normalize_uia_control_type("ControlType.Edit"), "entry");
    assert_eq!(normalize_uia_control_type("ControlType.Window"), "window");
    assert_eq!(normalize_uia_control_type("ControlType.CheckBox"), "check_box");
    assert_eq!(normalize_uia_control_type("ControlType.MenuItem"), "menu_item");
    assert_eq!(normalize_uia_control_type("Custom"), "unknown");

    let raw = RawUiaNode::new(
        "ControlType.Button",
        "OK",
        Rect {
            x: 40,
            y: 50,
            width: 80,
            height: 30,
        },
    )
    .with_enabled(true)
    .with_focused(true)
    .with_keyboard_focusable(true)
    .with_patterns(["InvokePattern"]);
    let node = normalize_uia_node(&raw);
    assert_eq!(node.role, "push_button");
    assert_eq!(node.name, "OK");
    assert_eq!(
        node.bounds,
        Rect {
            x: 40,
            y: 50,
            width: 80,
            height: 30
        }
    );
    assert_eq!(node.actions, vec!["press".to_string()]);
    assert!(node.states.contains(&"enabled".to_string()));
    assert!(node.states.contains(&"focused".to_string()));
    assert!(node.states.contains(&"focusable".to_string()));

    let edit = RawUiaNode::new(
        "ControlType.Edit",
        "",
        Rect {
            x: 0,
            y: 0,
            width: 100,
            height: 24,
        },
    )
    .with_value("hello")
    .with_enabled(false)
    .with_patterns(["ValuePattern", "RangeValuePattern"]);
    let edit_node = normalize_uia_node(&edit);
    assert_eq!(edit_node.role, "entry");
    assert_eq!(edit_node.name, "hello");
    assert!(edit_node.actions.contains(&"set_value".to_string()));
    assert!(edit_node.actions.contains(&"increment".to_string()));
    assert!(edit_node.states.contains(&"disabled".to_string()));
}

#[test]
fn windows_overlay_and_control_bar_specs() {
    let overlay = WindowsOverlaySpec::annotation();
    assert_eq!(
        overlay.ex_style,
        vec![
            "WS_EX_LAYERED".to_string(),
            "WS_EX_TRANSPARENT".to_string(),
            "WS_EX_NOACTIVATE".to_string(),
            "WS_EX_TOPMOST".to_string()
        ]
    );
    assert_eq!(overlay.display_affinity, "WDA_EXCLUDEFROMCAPTURE");
    assert!(overlay.is_click_through());
    assert!(overlay.is_topmost());
    assert!(overlay.excludes_from_capture());

    let control = WindowsControlBarSpec::new();
    assert_eq!(
        control.ex_style,
        vec![
            "WS_EX_LAYERED".to_string(),
            "WS_EX_NOACTIVATE".to_string(),
            "WS_EX_TOPMOST".to_string()
        ]
    );
    assert_eq!(control.display_affinity, "WDA_EXCLUDEFROMCAPTURE");
    assert!(control.interactive);
    assert!(control.accepts_input);
    assert!(control.is_interactive());
    assert!(!control.is_click_through());
    assert!(!control.ex_style.iter().any(|style| style == "WS_EX_TRANSPARENT"));
    assert!(control.excludes_from_capture());
}

fn linux_capability_descriptor() -> Value {
    json!({
        "backend": "linux",
        "capture": "x11_shm_wayland_pipewire",
        "input": "xtest_uinput_libei",
        "accessibility": "atspi",
        "overlay": "x11_shape_wayland_layer_shell",
        "containment": "systemd_user_slice_cgroup_kill",
        "elevated": false,
        "limitations": [
            "Linux containment requires a systemd user session and cgroup v2 for cgroup.kill; --unsafe-no-systemd degrades to process groups without cgroup.kill.",
            "Wayland capture and input require xdg-desktop-portal ScreenCast and RemoteDesktop."
        ]
    })
}

fn assert_unified_capability_descriptor(
    descriptor: &Value,
    expected_backend: &str,
    expected_containment: &str,
) {
    for key in [
        "backend",
        "capture",
        "input",
        "accessibility",
        "overlay",
        "containment",
        "limitations",
    ] {
        assert!(
            descriptor.get(key).is_some(),
            "descriptor for {expected_backend} is missing '{key}'"
        );
    }
    assert_eq!(descriptor["backend"], expected_backend);
    for key in ["capture", "input", "accessibility", "overlay", "containment"] {
        assert!(
            descriptor[key]
                .as_str()
                .map(|value| !value.is_empty())
                .unwrap_or(false),
            "{expected_backend}.{key} must be a non-empty string"
        );
    }
    assert_eq!(descriptor["containment"], expected_containment);
    let limitations = descriptor["limitations"]
        .as_array()
        .expect("limitations must be an array");
    assert!(!limitations.is_empty());
    assert!(limitations.iter().all(|entry| entry.is_string()));
}

#[test]
fn unified_capability_contract_across_linux_macos_windows() {
    let linux = linux_capability_descriptor();
    let macos = macos_capabilities_json();
    let windows = windows_capabilities_json();

    assert_unified_capability_descriptor(&linux, "linux", "systemd_user_slice_cgroup_kill");
    assert_unified_capability_descriptor(&macos, "macos", "process_group_launchd");
    assert_unified_capability_descriptor(&windows, "windows", "job_object_kill_on_close");

    assert_eq!(macos["capture"], "screencapturekit");
    assert_eq!(macos["input"], "coregraphics");
    assert_eq!(macos["accessibility"], "axuielement");
    assert_eq!(macos["overlay"], "nswindow");
    assert!(macos["permissions"].is_object());
    assert!(macos["permissions"]["remediation"].is_array());

    assert_eq!(windows["capture"], "wgc_dxgi");
    assert_eq!(windows["input"], "sendinput");
    assert_eq!(windows["accessibility"], "uiautomation");
    assert_eq!(windows["overlay"], "layered_window");
    assert_eq!(windows["elevated"], false);
    assert_eq!(windows["uac"]["driver_elevated"], false);

    for descriptor in [&linux, &macos, &windows] {
        assert!(!descriptor["backend"].as_str().unwrap().is_empty());
        assert!(descriptor["limitations"]
            .as_array()
            .unwrap()
            .iter()
            .any(|line| line.as_str().unwrap().len() > 10));
    }
}

#[test]
fn serve_backend_macos_and_windows_report_platform_mismatch_on_linux() {
    let bin = env!("CARGO_BIN_EXE_ridealong-desktop");
    for backend in ["macos", "windows"] {
        let output = Command::new(bin)
            .args([
                "serve",
                "--backend",
                backend,
                "--socket",
                "/tmp/ridealong-platform-mismatch-test.sock",
            ])
            .output()
            .expect("run ridealong-desktop serve");
        assert!(
            !output.status.success(),
            "serve --backend {backend} must fail on a mismatched platform"
        );
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            stderr.contains("platform mismatch"),
            "stderr for {backend} should explain the platform mismatch: {stderr}"
        );
        assert!(
            stderr.contains(backend) && stderr.to_ascii_lowercase().contains("capability"),
            "stderr for {backend} should name the backend and capability error: {stderr}"
        );
        if cfg!(not(target_os = "linux")) {
            // The mismatch check is Linux-specific; other platforms still
            // return a clear capability error for unsupported native serve loops.
            assert!(stderr.contains("not available") || stderr.contains("not enabled"));
        }
    }
}
