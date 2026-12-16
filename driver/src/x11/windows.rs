use std::collections::BTreeSet;
use std::fs;

use serde::Serialize;
use x11rb::protocol::xproto::{
    Atom, AtomEnum, ConfigureWindowAux, ConnectionExt as _, EventMask, InputFocus, MapState,
    StackMode, Window,
};

use super::{connection_error, reply_error, X11Backend};
use crate::session::{DriverError, Rect};

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WindowInfo {
    pub id: u32,
    pub title: String,
    pub wm_class: String,
    pub pid: Option<u32>,
    pub bounds: Rect,
    pub focused: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowsList {
    pub active_window_id: Option<u32>,
    pub windows: Vec<WindowInfo>,
}

impl X11Backend {
    fn property_reply(
        &mut self,
        window: Window,
        property: Atom,
        type_: Atom,
        long_length: u32,
    ) -> Result<Option<x11rb::protocol::xproto::GetPropertyReply>, DriverError> {
        let reply = self
            .conn
            .get_property(false, window, property, type_, 0, long_length)
            .map_err(|error| connection_error("get window property", error))?
            .reply();
        match reply {
            Ok(reply) if reply.type_ != 0 => Ok(Some(reply)),
            Ok(_) => Ok(None),
            Err(error) => match &error {
                x11rb::errors::ReplyError::X11Error(x11_error)
                    if x11_error.error_kind == x11rb::protocol::ErrorKind::Window =>
                {
                    Ok(None)
                }
                _ => Err(reply_error("get window property", error)),
            },
        }
    }

    fn property_u32_list(
        &mut self,
        window: Window,
        property: Atom,
        type_: Atom,
        long_length: u32,
    ) -> Result<Option<Vec<u32>>, DriverError> {
        let Some(reply) = self.property_reply(window, property, type_, long_length)? else {
            return Ok(None);
        };
        Ok(Some(
            reply
                .value32()
                .map(|values| values.collect::<Vec<u32>>())
                .unwrap_or_default(),
        ))
    }

    fn decode_string(bytes: &[u8]) -> String {
        let trimmed = bytes
            .iter()
            .copied()
            .take_while(|&byte| byte != 0)
            .collect::<Vec<u8>>();
        match String::from_utf8(trimmed.clone()) {
            Ok(text) => text,
            Err(_) => trimmed.iter().map(|&byte| byte as char).collect(),
        }
    }

    fn string_property(
        &mut self,
        window: Window,
        property: Atom,
        type_: Atom,
    ) -> Result<Option<String>, DriverError> {
        let Some(reply) = self.property_reply(window, property, type_, 1024)? else {
            return Ok(None);
        };
        if reply.value.is_empty() {
            return Ok(Some(String::new()));
        }
        Ok(Some(Self::decode_string(&reply.value)))
    }

    pub fn window_title(&mut self, window: Window) -> Result<String, DriverError> {
        if let Some(reply) = self.property_reply(
            window,
            self.atoms.net_wm_name,
            u32::from(AtomEnum::ANY),
            1024,
        )? {
            if !reply.value.is_empty() {
                let trimmed = reply
                    .value
                    .iter()
                    .copied()
                    .take_while(|&byte| byte != 0)
                    .collect::<Vec<u8>>();
                let title = String::from_utf8_lossy(&trimmed).to_string();
                if !title.is_empty() {
                    return Ok(title);
                }
            }
        }
        let wm_name = self.atoms.wm_name;
        if let Some(title) = self.string_property(window, wm_name, u32::from(AtomEnum::ANY))? {
            return Ok(title);
        }
        Ok(String::new())
    }

    pub fn window_wm_class(&mut self, window: Window) -> Result<String, DriverError> {
        let wm_class = self.atoms.wm_class;
        let Some(reply) = self.property_reply(
            window,
            wm_class,
            u32::from(AtomEnum::STRING),
            1024,
        )? else {
            return Ok(String::new());
        };
        let mut parts = reply
            .value
            .split(|&byte| byte == 0)
            .filter(|part| !part.is_empty())
            .map(Self::decode_string);
        let instance = parts.next();
        let class = parts.next();
        Ok(class.or(instance).unwrap_or_default())
    }

    pub fn window_pid(&mut self, window: Window) -> Result<Option<u32>, DriverError> {
        let pid_atom = self.atoms.net_wm_pid;
        let values = self.property_u32_list(
            window,
            pid_atom,
            u32::from(AtomEnum::CARDINAL),
            1,
        )?;
        Ok(values.and_then(|mut values| values.drain(..).next()).filter(|pid| *pid != 0))
    }

    fn active_window(&mut self) -> Result<Option<u32>, DriverError> {
        let root = self.root;
        let active_atom = self.atoms.net_active_window;
        if let Some(values) = self.property_u32_list(
            root,
            active_atom,
            u32::from(AtomEnum::WINDOW),
            1,
        )? {
            if let Some(&window) = values.first() {
                if window != 0 {
                    return Ok(Some(window));
                }
            }
        }
        let focus = self
            .conn
            .get_input_focus()
            .map_err(|error| connection_error("get input focus", error))?
            .reply()
            .map_err(|error| reply_error("get input focus", error))?
            .focus;
        if focus > 1 && focus != self.root && self.window_exists(focus) {
            Ok(Some(focus))
        } else {
            Ok(None)
        }
    }

    pub fn window_exists(&mut self, window: Window) -> bool {
        match self.conn.get_window_attributes(window) {
            Ok(cookie) => cookie.reply().is_ok(),
            Err(_) => false,
        }
    }

    fn fallback_root_window_ids(&mut self) -> Result<Vec<u32>, DriverError> {
        let root = self.root;
        let tree = self
            .conn
            .query_tree(root)
            .map_err(|error| connection_error("query window tree", error))?
            .reply()
            .map_err(|error| reply_error("query window tree", error))?;
        let mut ids = Vec::new();
        for child in tree.children {
            if !self.is_viewable(child) {
                continue;
            }
            let has_identity = self.window_pid(child).ok().flatten().is_some()
                || !self.window_title(child).unwrap_or_default().is_empty()
                || !self.window_wm_class(child).unwrap_or_default().is_empty();
            if has_identity {
                ids.push(child);
                continue;
            }
            let grandchildren = match self.conn.query_tree(child) {
                Ok(cookie) => match cookie.reply() {
                    Ok(child_tree) => child_tree.children,
                    Err(_) => Vec::new(),
                },
                Err(_) => Vec::new(),
            };
            let mut added_client_child = false;
            for grandchild in grandchildren {
                if !self.is_viewable(grandchild) {
                    continue;
                }
                let grandchild_has_identity = self.window_pid(grandchild).ok().flatten().is_some()
                    || !self.window_title(grandchild).unwrap_or_default().is_empty()
                    || !self.window_wm_class(grandchild).unwrap_or_default().is_empty();
                if grandchild_has_identity {
                    ids.push(grandchild);
                    added_client_child = true;
                }
            }
            if !added_client_child {
                ids.push(child);
            }
        }
        Ok(ids)
    }

    fn client_window_ids(&mut self) -> Result<Vec<u32>, DriverError> {
        let root = self.root;
        let client_list_atom = self.atoms.net_client_list;
        if let Some(values) = self.property_u32_list(
            root,
            client_list_atom,
            u32::from(AtomEnum::WINDOW),
            4096,
        )? {
            return Ok(values);
        }
        self.fallback_root_window_ids()
    }

    fn is_viewable(&mut self, window: Window) -> bool {
        match self.conn.get_window_attributes(window) {
            Ok(cookie) => match cookie.reply() {
                Ok(attributes) => attributes.map_state == MapState::VIEWABLE,
                Err(_) => false,
            },
            Err(_) => false,
        }
    }

    fn all_top_level_window_ids(&mut self) -> Result<Vec<u32>, DriverError> {
        let mut result = BTreeSet::new();
        for id in self.client_window_ids()? {
            result.insert(id);
        }
        for id in self.fallback_root_window_ids()? {
            result.insert(id);
        }
        Ok(result.into_iter().collect())
    }

    fn window_bounds(&mut self, window: Window) -> Result<Option<Rect>, DriverError> {
        let geometry = match self.conn.get_geometry(window) {
            Ok(cookie) => match cookie.reply() {
                Ok(geometry) => geometry,
                Err(error) => match &error {
                    x11rb::errors::ReplyError::X11Error(x11_error)
                        if x11_error.error_kind == x11rb::protocol::ErrorKind::Window =>
                    {
                        return Ok(None)
                    }
                    _ => return Err(reply_error("get window geometry", error)),
                },
            },
            Err(error) => return Err(connection_error("get window geometry", error)),
        };
        let translated = match self
            .conn
            .translate_coordinates(window, self.root, 0, 0)
        {
            Ok(cookie) => match cookie.reply() {
                Ok(reply) => reply,
                Err(error) => match &error {
                    x11rb::errors::ReplyError::X11Error(x11_error)
                        if x11_error.error_kind == x11rb::protocol::ErrorKind::Window =>
                    {
                        return Ok(None)
                    }
                    _ => return Err(reply_error("translate window coordinates", error)),
                },
            },
            Err(error) => return Err(connection_error("translate window coordinates", error)),
        };
        if geometry.width == 0 || geometry.height == 0 {
            return Ok(None);
        }
        Ok(Some(Rect {
            x: translated.dst_x as i32,
            y: translated.dst_y as i32,
            width: geometry.width as u32,
            height: geometry.height as u32,
        }))
    }

    fn window_info(
        &mut self,
        window: Window,
        active: Option<u32>,
    ) -> Result<Option<WindowInfo>, DriverError> {
        let Some(bounds) = self.window_bounds(window)? else {
            return Ok(None);
        };
        let title = self.window_title(window)?;
        let wm_class = self.window_wm_class(window)?;
        let pid = self.window_pid(window)?;
        Ok(Some(WindowInfo {
            id: window,
            title,
            wm_class,
            pid,
            bounds,
            focused: active == Some(window),
        }))
    }

    pub fn list_windows(&mut self) -> Result<WindowsList, DriverError> {
        let active = self.active_window()?;
        let ids = self.client_window_ids()?;
        let mut windows = Vec::new();
        for id in ids {
            if let Ok(Some(info)) = self.window_info(id, active) {
                windows.push(info);
            }
        }
        Ok(WindowsList {
            active_window_id: active,
            windows,
        })
    }

    pub fn focus_window(&mut self, window_id: u32) -> Result<(), DriverError> {
        let exists = match self.conn.get_window_attributes(window_id) {
            Ok(cookie) => cookie.reply().is_ok(),
            Err(error) => {
                return Err(connection_error("focus window attributes", error));
            }
        };
        if !exists {
            return Err(DriverError::InvalidArgs(format!(
                "window {window_id} does not exist"
            )));
        }
        let root = self.root;
        let active_atom = self.atoms.net_active_window;
        let data = [1u32, 0, 0, 0, 0];
        let _ = self.send_client_message(
            root,
            EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY,
            window_id,
            active_atom,
            data,
        );
        self.conn
            .configure_window(
                window_id,
                &ConfigureWindowAux::new().stack_mode(StackMode::ABOVE),
            )
            .map_err(|error| connection_error("raise window", error))?
            .check()
            .map_err(|error| reply_error("raise window", error))?;
        self.conn
            .set_input_focus(InputFocus::PARENT, window_id, x11rb::CURRENT_TIME)
            .map_err(|error| connection_error("set input focus", error))?
            .check()
            .map_err(|error| reply_error("set input focus", error))?;
        self.sync()?;
        Ok(())
    }

    pub fn close_window(&mut self, window_id: u32, force: bool) -> Result<bool, DriverError> {
        if !self.window_exists(window_id) {
            return Ok(false);
        }
        if force {
            let cookie = self
                .conn
                .destroy_window(window_id)
                .map_err(|error| connection_error("destroy window", error))?;
            match cookie.check() {
                Ok(()) => {
                    self.sync()?;
                    Ok(true)
                }
                Err(error) => match &error {
                    x11rb::errors::ReplyError::X11Error(x11_error)
                        if x11_error.error_kind == x11rb::protocol::ErrorKind::Window =>
                    {
                        Ok(false)
                    }
                    _ => Err(reply_error("destroy window", error)),
                },
            }
        } else {
            self.send_delete_window(window_id)?;
            Ok(true)
        }
    }

    pub fn send_delete_window(&mut self, window_id: u32) -> Result<(), DriverError> {
        let protocols_atom = self.atoms.wm_protocols;
        let delete_atom = self.atoms.wm_delete_window;
        let event = x11rb::protocol::xproto::ClientMessageEvent::new(
            32,
            window_id,
            protocols_atom,
            [delete_atom, 0, 0, 0, 0],
        );
        let result = self
            .conn
            .send_event(false, window_id, EventMask::NO_EVENT, event)
            .map_err(|error| connection_error("send WM_DELETE_WINDOW", error))?
            .check();
        match result {
            Ok(()) => Ok(()),
            Err(error) => match &error {
                x11rb::errors::ReplyError::X11Error(x11_error)
                    if x11_error.error_kind == x11rb::protocol::ErrorKind::Window =>
                {
                    Ok(())
                }
                _ => Err(reply_error("send WM_DELETE_WINDOW", error)),
            },
        }
    }

    pub fn windows_for_session(
        &mut self,
        pids: &[i32],
        pgids: &[i32],
        window_ids: &[u32],
    ) -> Result<Vec<u32>, DriverError> {
        let mut matched = BTreeSet::new();
        for &window_id in window_ids {
            if self.window_exists(window_id) {
                matched.insert(window_id);
            }
        }
        let candidates = self.all_top_level_window_ids()?;
        for window_id in candidates {
            if window_ids.contains(&window_id) {
                matched.insert(window_id);
                continue;
            }
            let Ok(Some(pid)) = self.window_pid(window_id) else {
                continue;
            };
            let pid_i32 = pid as i32;
            let mut hit = pids.contains(&pid_i32) || pgids.contains(&pid_i32);
            if !hit {
                if let Some(pgrp) = process_group(pid_i32) {
                    hit = pgids.contains(&pgrp);
                }
            }
            if hit {
                matched.insert(window_id);
            }
        }
        Ok(matched.into_iter().collect())
    }


}

fn process_group(pid: i32) -> Option<i32> {
    let content = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let right_paren = content.rfind(')')?;
    let rest = content.get(right_paren + 1..)?.trim_start();
    let mut fields = rest.split_whitespace();
    let _state = fields.next()?;
    let _ppid = fields.next()?;
    fields.next()?.parse::<i32>().ok()
}
