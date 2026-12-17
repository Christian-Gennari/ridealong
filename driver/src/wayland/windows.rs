#![allow(dead_code)]

use std::collections::HashMap;
use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::session::Rect;
use crate::wayland::detect_wayland_compositor;

pub const I3_IPC_MAGIC: &[u8; 6] = b"i3-ipc";
pub const I3_IPC_HEADER_LEN: usize = 14;
pub const I3_IPC_GET_TREE: u32 = 4;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WaylandWindowInfo {
    pub id: u64,
    pub title: String,
    pub wm_class: String,
    pub app_id: String,
    pub pid: Option<u32>,
    pub bounds: Rect,
    pub focused: bool,
    pub workspace: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WaylandWindowList {
    pub compositor: String,
    pub bridge: String,
    pub active_window_id: Option<u64>,
    pub windows: Vec<WaylandWindowInfo>,
}

fn json_u64(value: Option<&Value>) -> Option<u64> {
    value.and_then(|value| {
        value
            .as_u64()
            .or_else(|| value.as_i64().and_then(|number| u64::try_from(number).ok()))
    })
}

fn json_i32(value: Option<&Value>) -> Option<i32> {
    value.and_then(|value| {
        value
            .as_i64()
            .and_then(|number| i32::try_from(number).ok())
            .or_else(|| {
                value
                    .as_u64()
                    .and_then(|number| i32::try_from(number).ok())
            })
    })
}

fn rect_from_object(value: Option<&Value>) -> Rect {
    let Some(object) = value.and_then(Value::as_object) else {
        return Rect {
            x: 0,
            y: 0,
            width: 0,
            height: 0,
        };
    };
    Rect {
        x: json_i32(object.get("x")).unwrap_or(0),
        y: json_i32(object.get("y")).unwrap_or(0),
        width: json_u64(object.get("width"))
            .and_then(|number| u32::try_from(number).ok())
            .unwrap_or(0),
        height: json_u64(object.get("height"))
            .and_then(|number| u32::try_from(number).ok())
            .unwrap_or(0),
    }
}

/// Parse Sway's `GET_TREE` JSON response into the unified Wayland window list.
pub fn parse_sway_tree_json(json: &str) -> Result<WaylandWindowList, String> {
    let value: Value = serde_json::from_str(json).map_err(|error| format!("invalid Sway tree JSON: {error}"))?;
    if !value.is_object() {
        return Err("Sway tree JSON must be an object".to_string());
    }
    let mut windows = Vec::new();
    let mut active_window_id: Option<u64> = None;

    fn visit(
        node: &Value,
        workspace: Option<&str>,
        windows: &mut Vec<WaylandWindowInfo>,
        active_window_id: &mut Option<u64>,
    ) {
        let node_type = node.get("type").and_then(Value::as_str).unwrap_or("");
        let next_workspace = if node_type == "workspace" {
            node.get("name").and_then(Value::as_str)
        } else {
            workspace
        };

        let app_id = node
            .get("app_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(ToOwned::to_owned);
        let window_properties = node.get("window_properties").and_then(Value::as_object);
        let class_from_props = window_properties
            .and_then(|props| props.get("class"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(ToOwned::to_owned);
        let title_from_props = window_properties
            .and_then(|props| props.get("title"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let window_xid = json_u64(node.get("window")).filter(|id| *id > 0);
        let is_window = app_id.is_some()
            || window_properties.is_some()
            || window_xid.is_some();

        if is_window {
            let id = json_u64(node.get("id"))
                .or(window_xid)
                .unwrap_or_else(|| windows.len() as u64 + 1);
            let title = node
                .get("name")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
                .or(title_from_props)
                .unwrap_or_default();
            let app = app_id
                .clone()
                .or_else(|| class_from_props.clone())
                .unwrap_or_default();
            let pid = json_u64(node.get("pid"))
                .or_else(|| window_properties.and_then(|props| json_u64(props.get("pid"))))
                .and_then(|value| u32::try_from(value).ok());
            let focused = node
                .get("focused")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if focused {
                *active_window_id = Some(id);
            }
            windows.push(WaylandWindowInfo {
                id,
                title,
                wm_class: class_from_props.unwrap_or_else(|| app.clone()),
                app_id: app.clone(),
                pid,
                bounds: rect_from_object(node.get("rect")),
                focused,
                workspace: next_workspace.map(ToOwned::to_owned),
            });
        }

        if let Some(children) = node.get("nodes").and_then(Value::as_array) {
            for child in children {
                visit(child, next_workspace, windows, active_window_id);
            }
        }
        if let Some(children) = node.get("floating_nodes").and_then(Value::as_array) {
            for child in children {
                visit(child, next_workspace, windows, active_window_id);
            }
        }
    }

    visit(&value, None, &mut windows, &mut active_window_id);
    Ok(WaylandWindowList {
        compositor: "sway".to_string(),
        bridge: "sway-ipc".to_string(),
        active_window_id,
        windows,
    })
}

fn encode_sway_message(msg_type: u32, payload: &[u8]) -> Vec<u8> {
    let mut message = Vec::with_capacity(I3_IPC_HEADER_LEN + payload.len());
    message.extend_from_slice(I3_IPC_MAGIC);
    message.extend_from_slice(&(payload.len() as u32).to_ne_bytes());
    message.extend_from_slice(&msg_type.to_ne_bytes());
    message.extend_from_slice(payload);
    message
}

fn parse_sway_header(header: &[u8]) -> Result<(u32, u32), String> {
    if header.len() < I3_IPC_HEADER_LEN {
        return Err("short i3-ipc header".to_string());
    }
    if &header[..6] != I3_IPC_MAGIC {
        return Err("invalid i3-ipc magic".to_string());
    }
    let payload_len = u32::from_ne_bytes([header[6], header[7], header[8], header[9]]);
    let message_type = u32::from_ne_bytes([header[10], header[11], header[12], header[13]]);
    Ok((payload_len, message_type))
}

fn sway_request(socket: &Path, message_type: u32, payload: &[u8]) -> Result<Vec<u8>, String> {
    let mut stream = UnixStream::connect(socket)
        .map_err(|error| format!("cannot connect to Sway IPC socket {}: {error}", socket.display()))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let message = encode_sway_message(message_type, payload);
    stream
        .write_all(&message)
        .map_err(|error| format!("failed to write Sway IPC request: {error}"))?;
    let mut header = [0u8; I3_IPC_HEADER_LEN];
    stream
        .read_exact(&mut header)
        .map_err(|error| format!("failed to read Sway IPC header: {error}"))?;
    let (payload_len, reply_type) = parse_sway_header(&header)?;
    if reply_type != message_type {
        return Err(format!(
            "unexpected Sway IPC reply type {reply_type} (expected {message_type})"
        ));
    }
    let mut body = vec![0u8; payload_len as usize];
    stream
        .read_exact(&mut body)
        .map_err(|error| format!("failed to read Sway IPC body: {error}"))?;
    Ok(body)
}

pub fn list_sway_windows(socket: &Path) -> Result<WaylandWindowList, String> {
    let payload = sway_request(socket, I3_IPC_GET_TREE, &[])?;
    let text = String::from_utf8(payload)
        .map_err(|error| format!("Sway IPC reply is not UTF-8: {error}"))?;
    parse_sway_tree_json(&text)
}

/// Parse Hyprland `hyprctl -j clients` JSON into the unified window list.
pub fn parse_hyprland_clients_json(clients_json: &str) -> Result<WaylandWindowList, String> {
    let value: Value = serde_json::from_str(clients_json)
        .map_err(|error| format!("invalid Hyprland clients JSON: {error}"))?;
    let Some(clients) = value.as_array() else {
        return Err("Hyprland clients JSON must be an array".to_string());
    };
    let mut windows = Vec::with_capacity(clients.len());
    let mut active_window_id: Option<u64> = None;
    for (index, client) in clients.iter().enumerate() {
        let Some(object) = client.as_object() else {
            continue;
        };
        let address = object
            .get("address")
            .and_then(Value::as_str)
            .unwrap_or("");
        let id = parse_hyprland_address(address).unwrap_or((index + 1) as u64);
        let class = object
            .get("class")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| {
                object
                    .get("initialClass")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string()
            });
        let title = object
            .get("title")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| {
                object
                    .get("initialTitle")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string()
            });
        let at = object
            .get("at")
            .and_then(Value::as_array)
            .map(|values| values.as_slice());
        let size = object
            .get("size")
            .and_then(Value::as_array)
            .map(|values| values.as_slice());
        let x = at.and_then(|values| json_i32(values.first())).unwrap_or(0);
        let y = at.and_then(|values| json_i32(values.get(1))).unwrap_or(0);
        let width = size
            .and_then(|values| json_u64(values.first()))
            .and_then(|number| u32::try_from(number).ok())
            .unwrap_or(0);
        let height = size
            .and_then(|values| json_u64(values.get(1)))
            .and_then(|number| u32::try_from(number).ok())
            .unwrap_or(0);
        let pid = json_u64(object.get("pid")).and_then(|value| u32::try_from(value).ok());
        let explicit_active = object.get("active").and_then(Value::as_bool);
        let focus_history = json_u64(object.get("focusHistoryID"));
        let focused = explicit_active.unwrap_or_else(|| focus_history == Some(0));
        if focused {
            active_window_id = Some(id);
        }
        let workspace = object.get("workspace").and_then(|workspace| {
            workspace
                .get("name")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
                .or_else(|| {
                    json_u64(workspace.get("id")).map(|id| id.to_string())
                })
        });
        windows.push(WaylandWindowInfo {
            id,
            title,
            wm_class: class.clone(),
            app_id: class,
            pid,
            bounds: Rect {
                x,
                y,
                width,
                height,
            },
            focused,
            workspace,
        });
    }
    if active_window_id.is_none() {
        if let Some(window) = windows.iter().find(|window| window.focused) {
            active_window_id = Some(window.id);
        }
    }
    Ok(WaylandWindowList {
        compositor: "hyprland".to_string(),
        bridge: "hyprland-ipc".to_string(),
        active_window_id,
        windows,
    })
}

fn parse_hyprland_address(address: &str) -> Option<u64> {
    let trimmed = address.trim();
    let hex = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    if hex.is_empty() {
        return None;
    }
    u64::from_str_radix(hex, 16).ok()
}

pub fn parse_hyprland_activewindow_json(active_json: &str) -> Result<Option<u64>, String> {
    let value: Value = serde_json::from_str(active_json)
        .map_err(|error| format!("invalid Hyprland activewindow JSON: {error}"))?;
    let Some(object) = value.as_object() else {
        return Ok(None);
    };
    let Some(address) = object.get("address").and_then(Value::as_str) else {
        return Ok(None);
    };
    Ok(parse_hyprland_address(address))
}

fn hyprland_request(socket: &Path, command: &str) -> Result<String, String> {
    let mut stream = UnixStream::connect(socket).map_err(|error| {
        format!(
            "cannot connect to Hyprland IPC socket {}: {error}",
            socket.display()
        )
    })?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    stream
        .write_all(command.as_bytes())
        .map_err(|error| format!("failed to write Hyprland IPC request: {error}"))?;
    let mut response = String::new();
    stream
        .read_to_string(&mut response)
        .map_err(|error| format!("failed to read Hyprland IPC response: {error}"))?;
    Ok(response)
}

pub fn list_hyprland_windows() -> Result<WaylandWindowList, String> {
    let runtime_dir = std::env::var("XDG_RUNTIME_DIR")
        .map_err(|_| "XDG_RUNTIME_DIR is not set for Hyprland IPC".to_string())?;
    let signature = std::env::var("HYPRLAND_INSTANCE_SIGNATURE")
        .map_err(|_| "HYPRLAND_INSTANCE_SIGNATURE is not set".to_string())?;
    let socket = Path::new(&runtime_dir)
        .join("hypr")
        .join(signature)
        .join(".socket.sock");
    let clients_json = hyprland_request(&socket, "j/clients")?;
    let mut list = parse_hyprland_clients_json(&clients_json)?;
    if let Ok(active_json) = hyprland_request(&socket, "j/activewindow") {
        if let Ok(Some(active_id)) = parse_hyprland_activewindow_json(&active_json) {
            list.active_window_id = Some(active_id);
            for window in &mut list.windows {
                window.focused = window.id == active_id;
            }
        }
    }
    Ok(list)
}

/// AT-SPI fallback used for KWin/GNOME/other compositors when no compositor
/// window IPC is available.
pub fn list_atspi_windows_for(compositor: &str) -> WaylandWindowList {
    let mut windows = Vec::new();
    let nodes = crate::atspi::capture_tree(2, 400).unwrap_or_default();
    let mut active_window_id = None;
    for (index, node) in nodes.iter().enumerate() {
        if !matches!(
            node.role.as_str(),
            "window" | "frame" | "dialog" | "file_chooser" | "alert"
        ) {
            continue;
        }
        let app_id = node
            .parent
            .and_then(|parent| nodes.get(parent))
            .filter(|parent| parent.role == "application")
            .map(|parent| parent.name.clone())
            .unwrap_or_default();
        if app_id == "gnome-shell" {
            continue;
        }
        let id = (index as u64) + 1;
        let focused = node
            .states
            .iter()
            .any(|state| state == "focused" || state == "active");
        if focused {
            active_window_id = Some(id);
        }
        windows.push(WaylandWindowInfo {
            id,
            title: node.name.clone(),
            wm_class: app_id.clone(),
            app_id,
            pid: node.pid,
            bounds: node.bounds,
            focused,
            workspace: None,
        });
    }
    if active_window_id.is_none() {
        if let Some(window) = windows.first_mut() {
            window.focused = true;
            active_window_id = Some(window.id);
        }
    }
    let bridge = if compositor.eq_ignore_ascii_case("kwin") {
        "kwin-atspi".to_string()
    } else {
        "atspi".to_string()
    };
    WaylandWindowList {
        compositor: compositor.to_string(),
        bridge,
        active_window_id,
        windows,
    }
}

/// Unified Wayland window bridge: Sway IPC, Hyprland IPC, and AT-SPI2
/// fallback for KWin/GNOME/other compositors.
pub fn list_wayland_windows() -> WaylandWindowList {
    let env: HashMap<String, String> = std::env::vars().collect();
    let compositor = detect_wayland_compositor(&env);
    match compositor.as_str() {
        "sway" => {
            if let Ok(socket) = std::env::var("SWAYSOCK") {
                if !socket.is_empty() {
                    if let Ok(list) = list_sway_windows(Path::new(&socket)) {
                        return list;
                    }
                }
            }
            list_atspi_windows_for("sway")
        }
        "hyprland" => {
            if let Ok(list) = list_hyprland_windows() {
                return list;
            }
            list_atspi_windows_for("hyprland")
        }
        other => list_atspi_windows_for(other),
    }
}
