use std::time::Duration;

use zbus::blocking::connection::Builder as ConnectionBuilder;
use zbus::blocking::Connection;
use zbus::zvariant::{OwnedObjectPath, OwnedValue};

use crate::session::Rect;

const SESSION_TIMEOUT: Duration = Duration::from_millis(1200);
const CALL_TIMEOUT: Duration = Duration::from_millis(800);
const REGISTRY_BUS: &str = "org.a11y.Bus";
const REGISTRY_PATH: &str = "/org/a11y/bus";
const REGISTRY_IFACE: &str = "org.a11y.Bus";
const ACCESSIBLE_IFACE: &str = "org.a11y.atspi.Accessible";
const COMPONENT_IFACE: &str = "org.a11y.atspi.Component";
const ACTION_IFACE: &str = "org.a11y.atspi.Action";
const TEXT_IFACE: &str = "org.a11y.atspi.Text";
const PROPS_IFACE: &str = "org.freedesktop.DBus.Properties";
const ATSPI_REGISTRY_NAME: &str = "org.a11y.atspi.Registry";
const ATSPI_ROOT_PATH: &str = "/org/a11y/atspi/accessible/root";
const ATSPI_NULL_PATH: &str = "/org/a11y/atspi/null";

#[derive(Debug, Clone)]
pub struct AtspiNode {
    pub parent: Option<usize>,
    pub role: String,
    pub name: String,
    pub bounds: Rect,
    pub actions: Vec<String>,
    pub states: Vec<String>,
    pub text: Option<String>,
    pub pid: Option<u32>,
}

fn connect_accessibility_bus() -> Option<Connection> {
    let session = ConnectionBuilder::session()
        .ok()?
        .method_timeout(SESSION_TIMEOUT)
        .build()
        .ok()?;
    let reply = session
        .call_method(
            Some(REGISTRY_BUS),
            REGISTRY_PATH,
            Some(REGISTRY_IFACE),
            "GetAddress",
            &(),
        )
        .ok()?;
    let address: String = reply.body().deserialize().ok()?;
    if address.trim().is_empty() {
        return None;
    }
    ConnectionBuilder::address(address.as_str())
        .ok()?
        .method_timeout(CALL_TIMEOUT)
        .build()
        .ok()
}

pub fn is_available() -> bool {
    connect_accessibility_bus().is_some()
}

fn call(conn: &Connection, dest: &str, path: &str, iface: &str, method: &str) -> Option<zbus::Message> {
    conn.call_method(Some(dest), path, Some(iface), method, &())
        .ok()
}

fn get_property<T>(conn: &Connection, dest: &str, path: &str, iface: &str, property: &str) -> Option<T>
where
    T: TryFrom<OwnedValue>,
{
    let reply = conn
        .call_method(
            Some(dest),
            path,
            Some(PROPS_IFACE),
            "Get",
            &(iface.to_string(), property.to_string()),
        )
        .ok()?;
    let value: OwnedValue = reply.body().deserialize().ok()?;
    T::try_from(value).ok()
}

fn get_children(conn: &Connection, dest: &str, path: &str) -> Option<Vec<(String, String)>> {
    let reply = call(conn, dest, path, ACCESSIBLE_IFACE, "GetChildren")?;
    let children: Vec<(String, OwnedObjectPath)> = reply.body().deserialize().ok()?;
    let mut result = Vec::with_capacity(children.len());
    for (bus, object_path) in children {
        let path = object_path.to_string();
        if path == ATSPI_NULL_PATH || path.is_empty() {
            continue;
        }
        result.push((bus, path));
    }
    Some(result)
}

fn node_role(conn: &Connection, dest: &str, path: &str) -> String {
    if let Some(reply) = call(conn, dest, path, ACCESSIBLE_IFACE, "GetRoleName") {
        if let Ok(role) = reply.body().deserialize::<String>() {
            let trimmed = role.trim().to_ascii_lowercase().replace(' ', "_");
            if !trimmed.is_empty() {
                return trimmed;
            }
        }
    }
    if let Some(reply) = call(conn, dest, path, ACCESSIBLE_IFACE, "GetRole") {
        if let Ok(role) = reply.body().deserialize::<u32>() {
            return role_name(role).to_string();
        }
    }
    "unknown".to_string()
}

fn role_name(role: u32) -> &'static str {
    match role {
        1 => "accelerator_label",
        2 => "alert",
        3 => "animation",
        4 => "arrow",
        5 => "calendar",
        6 => "canvas",
        7 => "check_box",
        8 => "check_menu_item",
        9 => "color_chooser",
        10 => "column_header",
        11 => "combo_box",
        12 => "date_editor",
        13 => "desktop_icon",
        14 => "desktop_frame",
        15 => "dialog",
        16 => "directory_pane",
        17 => "drawing_area",
        18 => "file_chooser",
        19 => "filler",
        20 => "focus_trail",
        21 => "font_chooser",
        22 => "frame",
        23 => "glass_pane",
        24 => "html_container",
        25 => "icon",
        26 => "image",
        27 => "internal_frame",
        28 => "label",
        29 => "layered_pane",
        30 => "list",
        31 => "list_item",
        32 => "menu",
        33 => "menu_bar",
        34 => "menu_item",
        35 => "option_pane",
        36 => "page_tab",
        37 => "page_tab_list",
        38 => "panel",
        39 => "password_text",
        40 => "popup_menu",
        41 => "progress_bar",
        42 => "push_button",
        43 => "radio_button",
        44 => "radio_menu_item",
        45 => "root_pane",
        46 => "row_header",
        47 => "scroll_bar",
        48 => "scroll_pane",
        49 => "separator",
        50 => "slider",
        51 => "spin_button",
        52 => "split_pane",
        53 => "status_bar",
        54 => "table",
        55 => "table_cell",
        56 => "table_column_header",
        57 => "table_row_header",
        58 => "tearoff_menu_item",
        59 => "terminal",
        60 => "text",
        61 => "toggle_button",
        62 => "tool_bar",
        63 => "tool_tip",
        64 => "tree",
        65 => "tree_table",
        66 => "unknown",
        67 => "viewport",
        68 => "window",
        69 => "extended",
        70 => "header",
        71 => "footer",
        72 => "paragraph",
        73 => "ruler",
        74 => "application",
        75 => "autocomplete",
        76 => "editbar",
        77 => "embedded",
        78 => "entry",
        79 => "chart",
        80 => "caption",
        81 => "document_frame",
        82 => "heading",
        83 => "page",
        84 => "section",
        85 => "redundant_object",
        86 => "form",
        87 => "link",
        88 => "input_method_window",
        89 => "tab_panel",
        90 => "table_row",
        91 => "tree_item",
        92 => "document_spreadsheet",
        93 => "document_presentation",
        94 => "document_text",
        95 => "document_web",
        96 => "column",
        97 => "row",
        98 => "static",
        99 => "math",
        100 => "description_list",
        101 => "description_term",
        102 => "description_value",
        103 => "footnote",
        104 => "content_deletion",
        105 => "content_insertion",
        106 => "markup_pane",
        107 => "comment",
        108 => "list_box",
        109 => "grouping",
        110 => "image_map",
        111 => "notification",
        112 => "info_bar",
        113 => "level_bar",
        114 => "print_page_tab",
        115 => "rating",
        116 => "timer",
        117 => "static_text",
        118 => "subscript",
        119 => "superscript",
        120 => "description",
        121 => "content_deletion2",
        _ => "unknown",
    }
}

const STATE_NAMES: &[(u32, &str)] = &[
    (1, "active"),
    (2, "armed"),
    (3, "busy"),
    (4, "checked"),
    (5, "collapsed"),
    (6, "defunct"),
    (7, "editable"),
    (8, "enabled"),
    (9, "expandable"),
    (10, "expanded"),
    (11, "focusable"),
    (12, "focused"),
    (13, "has_tooltip"),
    (14, "horizontal"),
    (15, "iconified"),
    (16, "modal"),
    (17, "multiline"),
    (18, "multiselectable"),
    (19, "opaque"),
    (20, "pressed"),
    (21, "resizable"),
    (22, "selectable"),
    (23, "selected"),
    (24, "sensitive"),
    (25, "showing"),
    (26, "singleline"),
    (27, "stale"),
    (28, "transient"),
    (29, "vertical"),
    (30, "visible"),
    (31, "manages_descendants"),
    (32, "indeterminate"),
    (33, "truncated"),
    (34, "required"),
    (35, "invalid_entry"),
    (36, "supports_autocompletion"),
    (37, "selectable_text"),
    (38, "is_default"),
    (39, "visited"),
    (40, "checkable"),
    (41, "has_popup"),
    (42, "read_only"),
];

fn node_states(conn: &Connection, dest: &str, path: &str) -> Vec<String> {
    let Some(reply) = call(conn, dest, path, ACCESSIBLE_IFACE, "GetState") else {
        return Vec::new();
    };
    let words: Vec<u32> = reply.body().deserialize().unwrap_or_default();
    let mut states = Vec::new();
    for &(index, name) in STATE_NAMES {
        let word_index = (index / 32) as usize;
        let bit = 1u32 << (index % 32);
        if words
            .get(word_index)
            .map(|word| word & bit != 0)
            .unwrap_or(false)
        {
            states.push(name.to_string());
        }
    }
    states
}

fn node_bounds(conn: &Connection, dest: &str, path: &str) -> Rect {
    let reply = conn
        .call_method(
            Some(dest),
            path,
            Some(COMPONENT_IFACE),
            "GetExtents",
            &0u32,
        )
        .ok();
    if let Some(reply) = reply {
        if let Ok((x, y, width, height)) = reply.body().deserialize::<(i32, i32, i32, i32)>() {
            return Rect {
                x,
                y,
                width: width.max(0) as u32,
                height: height.max(0) as u32,
            };
        }
    }
    Rect {
        x: 0,
        y: 0,
        width: 0,
        height: 0,
    }
}

fn node_actions(conn: &Connection, dest: &str, path: &str) -> Vec<String> {
    let Some(reply) = call(conn, dest, path, ACTION_IFACE, "GetActions") else {
        return Vec::new();
    };
    let actions: Vec<(String, String, String)> = match reply.body().deserialize() {
        Ok(actions) => actions,
        Err(_) => return Vec::new(),
    };
    actions
        .into_iter()
        .map(|(name, _description, _keybinding)| name)
        .filter(|name| !name.is_empty())
        .collect()
}

fn node_text(conn: &Connection, dest: &str, path: &str) -> Option<String> {
    let count: i32 = get_property(conn, dest, path, TEXT_IFACE, "CharacterCount")?;
    if count <= 0 {
        return None;
    }
    let end = count.min(2000);
    let reply = conn
        .call_method(
            Some(dest),
            path,
            Some(TEXT_IFACE),
            "GetText",
            &(0i32, end),
        )
        .ok()?;
    let text: String = reply.body().deserialize().ok()?;
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

#[allow(clippy::too_many_arguments)]
fn visit_node(
    conn: &Connection,
    dest: &str,
    path: &str,
    depth: u32,
    max_depth: u32,
    budget: &mut usize,
    parent: Option<usize>,
    pid: Option<u32>,
    nodes: &mut Vec<AtspiNode>,
) {
    if *budget == 0 || depth > max_depth || path.is_empty() || path == ATSPI_NULL_PATH {
        return;
    }
    *budget -= 1;

    let role = node_role(conn, dest, path);
    let name: String = get_property(conn, dest, path, ACCESSIBLE_IFACE, "Name").unwrap_or_default();
    let states = node_states(conn, dest, path);
    if states.iter().any(|state| state == "defunct") {
        return;
    }
    let bounds = node_bounds(conn, dest, path);
    let actions = node_actions(conn, dest, path);
    let text = node_text(conn, dest, path);

    let index = nodes.len();
    nodes.push(AtspiNode {
        parent,
        role,
        name,
        bounds,
        actions,
        states,
        text,
        pid,
    });

    if depth >= max_depth {
        return;
    }
    let Some(children) = get_children(conn, dest, path) else {
        return;
    };
    for (child_dest, child_path) in children.into_iter().take(200) {
        if *budget == 0 {
            break;
        }
        let destination = if child_dest.is_empty() {
            dest.to_string()
        } else {
            child_dest
        };
        visit_node(
            conn,
            &destination,
            &child_path,
            depth + 1,
            max_depth,
            budget,
            Some(index),
            pid,
            nodes,
        );
    }
}

pub fn capture_tree(max_depth: u32, max_nodes: usize) -> Option<Vec<AtspiNode>> {
    let conn = connect_accessibility_bus()?;
    let children = get_children(&conn, ATSPI_REGISTRY_NAME, ATSPI_ROOT_PATH)?;
    let mut nodes = Vec::new();
    let mut budget = max_nodes;
    for (destination, path) in children {
        if budget == 0 {
            break;
        }
        let pid = conn
            .call_method(
                Some("org.freedesktop.DBus"),
                "/org/freedesktop/DBus",
                Some("org.freedesktop.DBus"),
                "GetConnectionUnixProcessID",
                &(destination.as_str(),),
            )
            .ok()
            .and_then(|reply| reply.body().deserialize::<u32>().ok());
        visit_node(
            &conn,
            &destination,
            &path,
            0,
            max_depth,
            &mut budget,
            None,
            pid,
            &mut nodes,
        );
    }
    if nodes.is_empty() {
        None
    } else {
        Some(nodes)
    }
}
