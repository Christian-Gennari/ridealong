#![allow(dead_code)]

//! Accessibility API (`AXUIElement`) normalization into the unified RideAlong
//! snapshot tree node shape: `{ role, name, bounds, actions, states }`.

use serde::{Deserialize, Serialize};

use crate::session::Rect;

pub const ACCESSIBILITY_BACKEND: &str = "axuielement";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AxNode {
    pub role: String,
    pub name: String,
    pub bounds: Rect,
    pub actions: Vec<String>,
    pub states: Vec<String>,
}

pub type AccessibilityNode = AxNode;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawAxNode {
    pub role: String,
    pub title: Option<String>,
    pub description: Option<String>,
    pub value: Option<String>,
    pub bounds: Rect,
    pub enabled: Option<bool>,
    pub focused: Option<bool>,
    pub selected: Option<bool>,
    pub expanded: Option<bool>,
    pub actions: Vec<String>,
}

impl Default for RawAxNode {
    fn default() -> Self {
        Self {
            role: String::new(),
            title: None,
            description: None,
            value: None,
            bounds: Rect {
                x: 0,
                y: 0,
                width: 0,
                height: 0,
            },
            enabled: None,
            focused: None,
            selected: None,
            expanded: None,
            actions: Vec::new(),
        }
    }
}

impl RawAxNode {
    pub fn new(role: impl Into<String>, name: impl Into<String>, bounds: Rect) -> Self {
        Self {
            role: role.into(),
            title: Some(name.into()),
            bounds,
            ..Self::default()
        }
    }

    pub fn with_description(mut self, description: impl Into<String>) -> Self {
        self.description = Some(description.into());
        self
    }

    pub fn with_value(mut self, value: impl Into<String>) -> Self {
        self.value = Some(value.into());
        self
    }

    pub fn with_enabled(mut self, enabled: bool) -> Self {
        self.enabled = Some(enabled);
        self
    }

    pub fn with_focused(mut self, focused: bool) -> Self {
        self.focused = Some(focused);
        self
    }

    pub fn with_selected(mut self, selected: bool) -> Self {
        self.selected = Some(selected);
        self
    }

    pub fn with_expanded(mut self, expanded: bool) -> Self {
        self.expanded = Some(expanded);
        self
    }

    pub fn with_actions(mut self, actions: impl IntoIterator<Item = impl Into<String>>) -> Self {
        self.actions = actions.into_iter().map(Into::into).collect();
        self
    }
}

fn strip_ax_prefix(raw: &str) -> &str {
    let trimmed = raw.trim();
    if trimmed.len() >= 2 && trimmed[..2].eq_ignore_ascii_case("ax") {
        &trimmed[2..]
    } else {
        trimmed
    }
}

fn compact_key(raw: &str) -> String {
    strip_ax_prefix(raw)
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
        } else if character == ' ' || character == '-' || character == '.' || character == '_' {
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

/// Normalize an AXUIElement role (for example `AXButton`, `AXTextField`,
/// `AXWindow`) to the unified RideAlong snapshot role vocabulary used by the
/// Linux AT-SPI driver.
pub fn normalize_ax_role(raw: &str) -> String {
    let key = compact_key(raw);
    let mapped = match key.as_str() {
        "" | "unknown" => "unknown",
        "application" => "application",
        "window" => "window",
        "dialog" | "sheet" => "dialog",
        "alert" => "alert",
        "systemdialog" => "alert",
        "button" | "pushbutton" => "push_button",
        "checkbox" => "check_box",
        "radiobutton" => "radio_button",
        "toggle" | "togglebutton" => "toggle_button",
        "textfield" | "searchfield" => "entry",
        "textarea" => "text",
        "securetextfield" | "passwordfield" => "password_text",
        "statictext" | "text" => "label",
        "heading" => "heading",
        "paragraph" => "paragraph",
        "link" => "link",
        "image" => "image",
        "icon" => "icon",
        "menu" => "menu",
        "menubar" => "menu_bar",
        "menuitem" => "menu_item",
        "menubutton" => "push_button",
        "popupbutton" | "combobox" => "combo_box",
        "list" => "list",
        "listitem" | "row" => "list_item",
        "table" => "table",
        "cell" => "table_cell",
        "outline" => "tree",
        "treeitem" => "tree_item",
        "slider" => "slider",
        "progressindicator" => "progress_bar",
        "scrollbar" => "scroll_bar",
        "scrollarea" => "scroll_pane",
        "tabgroup" => "page_tab_list",
        "tab" => "page_tab",
        "toolbar" => "tool_bar",
        "group" | "pane" | "splitgroup" => "panel",
        "splitter" => "separator",
        "separator" => "separator",
        "webarea" => "document_web",
        "document" => "document_text",
        "comboboxitem" => "menu_item",
        "disclosuretriangle" => "toggle_button",
        _ => {
            if key.is_empty() {
                return "unknown".to_string();
            }
            return to_snake_case(strip_ax_prefix(raw));
        }
    };
    mapped.to_string()
}

pub fn normalize_ax_action(raw: &str) -> String {
    let key = compact_key(raw);
    let mapped = match key.as_str() {
        "" => return String::new(),
        "press" | "click" => "press",
        "showmenu" => "show_menu",
        "confirm" => "confirm",
        "cancel" => "cancel",
        "increment" => "increment",
        "decrement" => "decrement",
        "open" => "open",
        "pick" => "pick",
        "raise" => "raise",
        "scrolltovisible" => "scroll_to_visible",
        "setvalue" => "set_value",
        _ => return to_snake_case(strip_ax_prefix(raw)),
    };
    mapped.to_string()
}

fn node_name(raw: &RawAxNode) -> String {
    for candidate in [&raw.title, &raw.description, &raw.value] {
        if let Some(text) = candidate {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    String::new()
}

fn node_states(raw: &RawAxNode) -> Vec<String> {
    let mut states = Vec::new();
    if let Some(enabled) = raw.enabled {
        states.push(if enabled { "enabled" } else { "disabled" }.to_string());
    }
    if raw.focused == Some(true) {
        states.push("focused".to_string());
    }
    if raw.selected == Some(true) {
        states.push("selected".to_string());
    }
    if raw.expanded == Some(true) {
        states.push("expanded".to_string());
    }
    states
}

pub fn normalize_ax_node(raw: &RawAxNode) -> AxNode {
    let mut actions = Vec::new();
    for action in &raw.actions {
        let normalized = normalize_ax_action(action);
        if !normalized.is_empty() && !actions.contains(&normalized) {
            actions.push(normalized);
        }
    }
    AxNode {
        role: normalize_ax_role(&raw.role),
        name: node_name(raw),
        bounds: raw.bounds,
        actions,
        states: node_states(raw),
    }
}

pub fn normalize_ax_nodes(raw_nodes: &[RawAxNode]) -> Vec<AxNode> {
    raw_nodes.iter().map(normalize_ax_node).collect()
}

#[cfg(target_os = "macos")]
pub mod native {
    use std::ffi::c_void;

    pub type AXUIElementRef = *mut c_void;
    pub type CFTypeRef = *const c_void;
    pub type CFStringRef = *const c_void;

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXUIElementCreateApplication(pid: i32) -> AXUIElementRef;
        fn AXUIElementCopyAttributeValue(
            element: AXUIElementRef,
            attribute: CFStringRef,
            value: *mut CFTypeRef,
        ) -> i32;
        fn AXUIElementCopyActionNames(
            element: AXUIElementRef,
            names: *mut CFTypeRef,
        ) -> i32;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: *const c_void);
    }

    pub unsafe fn create_application(pid: i32) -> AXUIElementRef {
        AXUIElementCreateApplication(pid)
    }

    pub unsafe fn copy_attribute_value(
        element: AXUIElementRef,
        attribute: CFStringRef,
    ) -> Option<CFTypeRef> {
        let mut value: CFTypeRef = std::ptr::null();
        let result = AXUIElementCopyAttributeValue(element, attribute, &mut value);
        if result == 0 && !value.is_null() {
            Some(value)
        } else {
            None
        }
    }

    pub unsafe fn copy_action_names(element: AXUIElementRef) -> Option<CFTypeRef> {
        let mut names: CFTypeRef = std::ptr::null();
        let result = AXUIElementCopyActionNames(element, &mut names);
        if result == 0 && !names.is_null() {
            Some(names)
        } else {
            None
        }
    }

    pub unsafe fn release_value(value: CFTypeRef) {
        if !value.is_null() {
            CFRelease(value);
        }
    }
}
