pub mod capture;
pub mod clipboard;
pub mod damage;
pub mod input;
pub mod raw_input;
pub mod windows;

use std::collections::HashMap;

use x11rb::connection::Connection;
use x11rb::errors::ReplyError;
use x11rb::protocol::xproto::{Atom, AtomEnum, ConnectionExt as _, ImageOrder, Window};
use x11rb::protocol::ErrorKind;
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as _;

use crate::session::DriverError;

use self::input::select_spare_keycode;

#[derive(Debug, Clone, Copy)]
pub struct Atoms {
    pub net_client_list: Atom,
    pub net_active_window: Atom,
    pub net_wm_name: Atom,
    pub wm_name: Atom,
    pub wm_class: Atom,
    pub net_wm_pid: Atom,
    pub wm_protocols: Atom,
    pub wm_delete_window: Atom,
}

pub struct X11Backend {
    pub(crate) conn: RustConnection,
    pub(crate) root: Window,
    pub(crate) display: String,
    pub(crate) atoms: Atoms,
    pub(crate) keymap: HashMap<u32, (u8, bool)>,
    pub(crate) shift_keycode: u8,
    pub(crate) keysyms_per_keycode: u8,
    pub(crate) spare_keycode: Option<u8>,
    pub(crate) spare_original_keysyms: Vec<u32>,
    pub(crate) has_xtest: bool,
    pub(crate) has_xshm: bool,
    pub(crate) bits_per_pixel: u8,
    pub(crate) scanline_pad: u8,
    pub(crate) lsb_order: bool,
    pub(crate) fallback_clipboard: String,
}

pub(crate) fn connection_error(context: &str, error: impl std::fmt::Display) -> DriverError {
    DriverError::Internal(format!("{context}: {error}"))
}

pub(crate) fn reply_error(context: &str, error: ReplyError) -> DriverError {
    match &error {
        ReplyError::X11Error(x11_error) if x11_error.error_kind == ErrorKind::Window => {
            DriverError::InvalidArgs(format!("{context}: window does not exist"))
        }
        _ => DriverError::Internal(format!("{context}: {error}")),
    }
}

impl X11Backend {
    pub fn connect(display: &str) -> Result<Self, String> {
        let (conn, screen_num) =
            x11rb::connect(Some(display)).map_err(|error| format!("failed to connect to X display '{display}': {error}"))?;

        let setup = conn.setup();
        let screen = setup
            .roots
            .get(screen_num)
            .ok_or_else(|| format!("X display '{display}' has no screen {screen_num}"))?;
        let root = screen.root;
        let root_depth = screen.root_depth;

        let format = setup
            .pixmap_formats
            .iter()
            .find(|format| format.depth == root_depth);
        let bits_per_pixel = format.map(|format| format.bits_per_pixel).unwrap_or(32);
        let scanline_pad = format.map(|format| format.scanline_pad).unwrap_or(32);
        let lsb_order = setup.image_byte_order == ImageOrder::LSB_FIRST;

        let has_xtest = match conn.query_extension(b"XTEST") {
            Ok(cookie) => cookie.reply().map(|reply| reply.present).unwrap_or(false),
            Err(_) => false,
        };
        let has_xshm = match conn.query_extension(b"MIT-SHM") {
            Ok(cookie) => cookie.reply().map(|reply| reply.present).unwrap_or(false),
            Err(_) => false,
        };

        let intern = |name: &str| -> Result<Atom, String> {
            conn.intern_atom(false, name.as_bytes())
                .map_err(|error| format!("failed to intern atom '{name}': {error}"))?
                .reply()
                .map(|reply| reply.atom)
                .map_err(|error| format!("failed to intern atom '{name}': {error}"))
        };

        let wm_name = u32::from(AtomEnum::WM_NAME);
        let wm_class = u32::from(AtomEnum::WM_CLASS);
        let atoms = Atoms {
            net_client_list: intern("_NET_CLIENT_LIST")?,
            net_active_window: intern("_NET_ACTIVE_WINDOW")?,
            net_wm_name: intern("_NET_WM_NAME")?,
            wm_name,
            wm_class,
            net_wm_pid: intern("_NET_WM_PID")?,
            wm_protocols: intern("WM_PROTOCOLS")?,
            wm_delete_window: intern("WM_DELETE_WINDOW")?,
        };

        let keymap_info = build_keymap(&conn)?;

        Ok(Self {
            conn,
            root,
            display: display.to_string(),
            atoms,
            keymap: keymap_info.keymap,
            shift_keycode: keymap_info.shift_keycode,
            keysyms_per_keycode: keymap_info.keysyms_per_keycode,
            spare_keycode: keymap_info.spare_keycode,
            spare_original_keysyms: keymap_info.spare_original_keysyms,
            has_xtest,
            has_xshm,
            bits_per_pixel,
            scanline_pad,
            lsb_order,
            fallback_clipboard: String::new(),
        })
    }

    pub fn has_xtest(&self) -> bool {
        self.has_xtest
    }

    pub fn has_xshm(&self) -> bool {
        self.has_xshm
    }

    pub fn has_shape(&self) -> bool {
        use x11rb::protocol::shape::ConnectionExt as _;
        match self.conn.shape_query_version() {
            Ok(cookie) => cookie.reply().is_ok(),
            Err(_) => false,
        }
    }

    pub fn screen_size(&mut self) -> Result<(u32, u32), DriverError> {
        let geometry = self
            .conn
            .get_geometry(self.root)
            .map_err(|error| connection_error("query root geometry", error))?
            .reply()
            .map_err(|error| reply_error("query root geometry", error))?;
        Ok((geometry.width as u32, geometry.height as u32))
    }

    pub fn sync(&mut self) -> Result<(), DriverError> {
        self.conn
            .sync()
            .map_err(|error| reply_error("sync X connection", error))
    }

    pub fn send_client_message(
        &mut self,
        destination: Window,
        event_mask: x11rb::protocol::xproto::EventMask,
        window: Window,
        message_type: Atom,
        data: [u32; 5],
    ) -> Result<(), DriverError> {
        use x11rb::protocol::xproto::ClientMessageEvent;
        let event = ClientMessageEvent::new(32, window, message_type, data);
        self.conn
            .send_event(false, destination, event_mask, event)
            .map_err(|error| connection_error("send client message", error))?
            .check()
            .map_err(|error| reply_error("send client message", error))
    }
}

struct KeymapInfo {
    keymap: HashMap<u32, (u8, bool)>,
    shift_keycode: u8,
    keysyms_per_keycode: u8,
    spare_keycode: Option<u8>,
    spare_original_keysyms: Vec<u32>,
}

fn build_keymap(conn: &RustConnection) -> Result<KeymapInfo, String> {
    let setup = conn.setup();
    let min_keycode = setup.min_keycode;
    let max_keycode = setup.max_keycode;
    let count = max_keycode.saturating_sub(min_keycode).saturating_add(1);
    let reply = conn
        .get_keyboard_mapping(min_keycode, count)
        .map_err(|error| format!("get keyboard mapping: {error}"))?
        .reply()
        .map_err(|error| format!("get keyboard mapping: {error}"))?;
    let per_keycode = reply.keysyms_per_keycode.max(1) as usize;
    let mut keymap = HashMap::new();
    let mut used_keycodes = Vec::new();
    let mut rows: Vec<(u8, Vec<u32>)> = Vec::new();

    for (index, chunk) in reply.keysyms.chunks(per_keycode).enumerate() {
        let keycode = min_keycode.wrapping_add(index as u8);
        if keycode > max_keycode {
            break;
        }
        let mut row = vec![0u32; per_keycode];
        let copy_len = chunk.len().min(per_keycode);
        row[..copy_len].copy_from_slice(&chunk[..copy_len]);
        if row.iter().any(|&keysym| keysym != 0) {
            used_keycodes.push(keycode);
        }
        rows.push((keycode, row));
    }

    for column in 0..per_keycode.min(2) {
        for (keycode, row) in &rows {
            let keysym = row[column];
            if keysym == 0 {
                continue;
            }
            if column == 0 {
                keymap.insert(keysym, (*keycode, false));
            } else {
                keymap.entry(keysym).or_insert((*keycode, true));
            }
        }
    }

    let spare_keycode = select_spare_keycode(min_keycode, max_keycode, &used_keycodes);
    let spare_original_keysyms = spare_keycode
        .and_then(|keycode| {
            rows.iter()
                .find(|(candidate, _)| *candidate == keycode)
                .map(|(_, row)| row.clone())
        })
        .unwrap_or_default();

    let shift_keycode = keymap
        .get(&0xffe1)
        .map(|(keycode, _)| *keycode)
        .unwrap_or(50);
    Ok(KeymapInfo {
        keymap,
        shift_keycode,
        keysyms_per_keycode: per_keycode as u8,
        spare_keycode,
        spare_original_keysyms,
    })
}

pub(crate) fn event_type_key_press() -> u8 {
    2
}

pub(crate) fn event_type_motion_notify() -> u8 {
    6
}

pub(crate) fn event_type_key_release() -> u8 {
    3
}

pub(crate) fn event_type_button_press() -> u8 {
    4
}

pub(crate) fn event_type_button_release() -> u8 {
    5
}
