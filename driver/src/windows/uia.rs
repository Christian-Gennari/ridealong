#![allow(dead_code)]

//! UI Automation control type normalization into the unified RideAlong
//! snapshot tree node shape: `{ role, name, bounds, actions, states }`.

use serde::{Deserialize, Serialize};

use crate::session::Rect;

pub const ACCESSIBILITY_BACKEND: &str = "uiautomation";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UiaNode {
    pub role: String,
    pub name: String,
    pub bounds: Rect,
    pub actions: Vec<String>,
    pub states: Vec<String>,
}

pub type AccessibilityNode = UiaNode;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawUiaNode {
    pub control_type: String,
    pub name: String,
    pub value: Option<String>,
    pub bounds: Rect,
    pub enabled: bool,
    pub focused: bool,
    pub keyboard_focusable: bool,
    pub patterns: Vec<String>,
}

impl Default for RawUiaNode {
    fn default() -> Self {
        Self {
            control_type: String::new(),
            name: String::new(),
            value: None,
            bounds: Rect {
                x: 0,
                y: 0,
                width: 0,
                height: 0,
            },
            enabled: true,
            focused: false,
            keyboard_focusable: false,
            patterns: Vec::new(),
        }
    }
}

impl RawUiaNode {
    pub fn new(
        control_type: impl Into<String>,
        name: impl Into<String>,
        bounds: Rect,
    ) -> Self {
        Self {
            control_type: control_type.into(),
            name: name.into(),
            bounds,
            ..Self::default()
        }
    }

    pub fn with_value(mut self, value: impl Into<String>) -> Self {
        self.value = Some(value.into());
        self
    }

    pub fn with_enabled(mut self, enabled: bool) -> Self {
        self.enabled = enabled;
        self
    }

    pub fn with_focused(mut self, focused: bool) -> Self {
        self.focused = focused;
        self
    }

    pub fn with_keyboard_focusable(mut self, focusable: bool) -> Self {
        self.keyboard_focusable = focusable;
        self
    }

    pub fn with_patterns(mut self, patterns: impl IntoIterator<Item = impl Into<String>>) -> Self {
        self.patterns = patterns.into_iter().map(Into::into).collect();
        self
    }
}

fn compact_key(raw: &str) -> String {
    let mut trimmed = raw.trim();
    if trimmed.len() > 12 && trimmed[..12].eq_ignore_ascii_case("controltype.") {
        trimmed = &trimmed[12..];
    } else if trimmed.len() > 11 && trimmed[..11].eq_ignore_ascii_case("controltype") {
        trimmed = trimmed[11..].trim_start_matches(['.', ' ']);
    }
    trimmed
        .chars()
        .filter(|character| !matches!(character, ' ' | '_' | '-' | '.'))
        .collect::<String>()
        .to_ascii_lowercase()
}

fn to_snake_case(text: &str) -> String {
    let mut output = String::with_capacity(text.len() + 4);
    let mut previous_was_lower_or_digit = false;
    for character in text.chars() {
        if character.is_ascii_uppercase() {
            if previous_was_lower_or_digit && !output.is_empty() {
                output.push('_');
            }
            for lower in character.to_lowercase() {
                output.push(lower);
            }
            previous_was_lower_or_digit = false;
        } else if matches!(character, ' ' | '-' | '.' | '_') {
            if !output.is_empty() && !output.ends_with('_') {
                output.push('_');
            }
            previous_was_lower_or_digit = false;
        } else {
            output.push(character.to_ascii_lowercase());
            previous_was_lower_or_digit = character.is_ascii_alphanumeric();
        }
    }
    while output.ends_with('_') {
        output.pop();
    }
    output
}

/// Normalize a UI Automation ControlType (`ControlType.Button`, `Button`,
/// `Edit`, ...) into the unified RideAlong snapshot role vocabulary.
pub fn normalize_uia_control_type(raw: &str) -> String {
    let key = compact_key(raw);
    let mapped = match key.as_str() {
        "" | "custom" | "unknown" => "unknown",
        "appbar" => "tool_bar",
        "calendar" => "calendar",
        "checkbox" => "check_box",
        "combobox" => "combo_box",
        "edit" => "entry",
        "hyperlink" => "link",
        "image" => "image",
        "listitem" => "list_item",
        "list" => "list",
        "menu" => "menu",
        "menubar" => "menu_bar",
        "menuitem" => "menu_item",
        "progressbar" => "progress_bar",
        "radiobutton" => "radio_button",
        "scrollbar" => "scroll_bar",
        "slider" => "slider",
        "spinner" => "spin_button",
        "statusbar" => "status_bar",
        "tab" => "page_tab",
        "tabitem" => "page_tab",
        "text" => "text",
        "toolbar" => "tool_bar",
        "tooltip" => "tool_tip",
        "tree" => "tree",
        "treeitem" => "tree_item",
        "button" | "splitbutton" => "push_button",
        "group" => "panel",
        "pane" => "panel",
        "window" => "window",
        "document" => "document_text",
        "header" => "header",
        "headeritem" => "column_header",
        "dataitem" => "table_cell",
        "datagrid" | "table" => "table",
        "titlebar" => "header",
        "separator" => "separator",
        "thumb" => "slider",
        "scrollpane" => "scroll_pane",
        _ => {
            if key.is_empty() {
                return "unknown".to_string();
            }
            return to_snake_case(raw.trim());
        }
    };
    mapped.to_string()
}

pub fn normalize_uia_action(raw: &str) -> String {
    let key = raw
        .trim()
        .to_ascii_lowercase()
        .replace([' ', '-'], "_");
    let key = key.strip_prefix("pattern.").unwrap_or(&key).to_string();
    let key = key.trim_end_matches("pattern");
    let mapped = match key {
        "" => return String::new(),
        "invoke" | "press" | "click" => "press",
        "toggle" => "toggle",
        "value" | "rangevalue" => "set_value",
        "selectionitem" => "select",
        "expandcollapse" => "expand_collapse",
        "scroll" => "scroll",
        "scrollitem" => "scroll_into_view",
        "text" => "text",
        "window" => "activate",
        "transform" => "transform",
        "griditem" => "select",
        _ => return to_snake_case(raw.trim()),
    };
    mapped.to_string()
}

fn actions_from_patterns(patterns: &[String]) -> Vec<String> {
    let mut actions = Vec::new();
    let mut push = |action: String| {
        if !action.is_empty() && !actions.contains(&action) {
            actions.push(action);
        }
    };
    for pattern in patterns {
        let normalized = pattern
            .trim()
            .to_ascii_lowercase()
            .replace([' ', '-', '.'], "");
        let base = normalized
            .strip_suffix("pattern")
            .unwrap_or(&normalized)
            .to_string();
        match base.as_str() {
            "invoke" => push("press".to_string()),
            "toggle" => push("toggle".to_string()),
            "value" => push("set_value".to_string()),
            "rangevalue" => {
                push("set_value".to_string());
                push("increment".to_string());
                push("decrement".to_string());
            }
            "selectionitem" => push("select".to_string()),
            "expandcollapse" => {
                push("expand".to_string());
                push("collapse".to_string());
            }
            "scroll" => {
                push("scroll".to_string());
                push("set_scroll_percent".to_string());
            }
            "scrollitem" => push("scroll_into_view".to_string()),
            "window" => {
                push("activate".to_string());
                push("close".to_string());
            }
            "text" => push("text".to_string()),
            "griditem" => push("select".to_string()),
            other if !other.is_empty() => push(other.to_string()),
            _ => {}
        }
    }
    actions
}

fn node_name(raw: &RawUiaNode) -> String {
    let trimmed = raw.name.trim();
    if !trimmed.is_empty() {
        return trimmed.to_string();
    }
    if let Some(value) = &raw.value {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    String::new()
}

fn node_states(raw: &RawUiaNode) -> Vec<String> {
    let mut states = Vec::new();
    states.push(if raw.enabled { "enabled" } else { "disabled" }.to_string());
    if raw.focused {
        states.push("focused".to_string());
    }
    if raw.keyboard_focusable {
        states.push("focusable".to_string());
    }
    states
}

pub fn normalize_uia_node(raw: &RawUiaNode) -> UiaNode {
    UiaNode {
        role: normalize_uia_control_type(&raw.control_type),
        name: node_name(raw),
        bounds: raw.bounds,
        actions: actions_from_patterns(&raw.patterns),
        states: node_states(raw),
    }
}

pub fn normalize_uia_nodes(raw_nodes: &[RawUiaNode]) -> Vec<UiaNode> {
    raw_nodes.iter().map(normalize_uia_node).collect()
}

#[cfg(target_os = "windows")]
pub mod native {
    use std::ffi::c_void;

    #[link(name = "ole32")]
    extern "system" {
        fn CoInitializeEx(reserved: *mut c_void, coinit: u32) -> i32;
    }

    #[link(name = "UIAutomationCore")]
    extern "system" {
        fn UiaHostProviderFromHwnd(hwnd: isize, provider: *mut *mut c_void) -> i32;
    }

    pub const COINIT_MULTITHREADED: u32 = 0x0;

    /// Initialize COM for a UI Automation worker thread.
    pub fn initialize_com() -> bool {
        unsafe {
            let hr = CoInitializeEx(std::ptr::null_mut(), COINIT_MULTITHREADED);
            hr == 0 || hr == 1
        }
    }

    pub unsafe fn provider_from_hwnd(hwnd: isize) -> Option<*mut c_void> {
        let mut provider: *mut c_void = std::ptr::null_mut();
        if UiaHostProviderFromHwnd(hwnd, &mut provider) == 0 && !provider.is_null() {
            Some(provider)
        } else {
            None
        }
    }
}
