use x11rb::connection::Connection;
use x11rb::protocol::xtest::ConnectionExt as _;

use super::{
    connection_error, event_type_button_press, event_type_button_release,
    event_type_key_press, event_type_key_release, event_type_motion_notify, X11Backend,
};
use crate::session::DriverError;

pub const KEYSYM_RETURN: u32 = 0xff0d;
pub const KEYSYM_ESCAPE: u32 = 0xff1b;
pub const KEYSYM_TAB: u32 = 0xff09;
pub const KEYSYM_BACKSPACE: u32 = 0xff08;
pub const KEYSYM_DELETE: u32 = 0xffff;
pub const KEYSYM_SPACE: u32 = 0x0020;
pub const KEYSYM_UP: u32 = 0xff52;
pub const KEYSYM_DOWN: u32 = 0xff54;
pub const KEYSYM_LEFT: u32 = 0xff51;
pub const KEYSYM_RIGHT: u32 = 0xff53;
pub const KEYSYM_HOME: u32 = 0xff50;
pub const KEYSYM_END: u32 = 0xff57;
pub const KEYSYM_PAGE_UP: u32 = 0xff55;
pub const KEYSYM_PAGE_DOWN: u32 = 0xff56;
pub const KEYSYM_F1: u32 = 0xffbe;
pub const KEYSYM_SHIFT_L: u32 = 0xffe1;
pub const KEYSYM_SHIFT_R: u32 = 0xffe2;
pub const KEYSYM_CONTROL_L: u32 = 0xffe3;
pub const KEYSYM_CONTROL_R: u32 = 0xffe4;
pub const KEYSYM_ALT_L: u32 = 0xffe9;
pub const KEYSYM_ALT_R: u32 = 0xffea;
pub const KEYSYM_SUPER_L: u32 = 0xffeb;
pub const KEYSYM_SUPER_R: u32 = 0xffec;
pub const KEYSYM_INSERT: u32 = 0xff63;
pub const KEYSYM_CAPS_LOCK: u32 = 0xffe5;
pub const KEYSYM_NUM_LOCK: u32 = 0xff7f;
pub const KEYSYM_SCROLL_LOCK: u32 = 0xff14;
pub const KEYSYM_PRINT: u32 = 0xff61;
pub const KEYSYM_PAUSE: u32 = 0xff13;
pub const KEYSYM_MENU: u32 = 0xff67;

impl X11Backend {
    fn fake_input(&mut self, event_type: u8, detail: u8, x: i16, y: i16) -> Result<(), DriverError> {
        self.conn
            .xtest_fake_input(event_type, detail, 0, self.root, x, y, 0)
            .map_err(|error| connection_error("XTest fake input", error))?
            .check()
            .map_err(|error| super::reply_error("XTest fake input", error))
    }

    pub fn move_pointer(&mut self, x: i32, y: i32) -> Result<(), DriverError> {
        let x = x.clamp(i16::MIN as i32, i16::MAX as i32) as i16;
        let y = y.clamp(i16::MIN as i32, i16::MAX as i32) as i16;
        self.fake_input(event_type_motion_notify(), 0, x, y)?;
        self.conn
            .flush()
            .map_err(|error| connection_error("flush pointer motion", error))
    }

    pub fn button_press(&mut self, button: u8) -> Result<(), DriverError> {
        self.fake_input(event_type_button_press(), button, 0, 0)?;
        self.conn
            .flush()
            .map_err(|error| connection_error("flush button press", error))
    }

    pub fn button_release(&mut self, button: u8) -> Result<(), DriverError> {
        self.fake_input(event_type_button_release(), button, 0, 0)?;
        self.conn
            .flush()
            .map_err(|error| connection_error("flush button release", error))
    }

    pub fn button_tap(&mut self, button: u8) -> Result<(), DriverError> {
        self.fake_input(event_type_button_press(), button, 0, 0)?;
        self.fake_input(event_type_button_release(), button, 0, 0)?;
        self.conn
            .flush()
            .map_err(|error| connection_error("flush button tap", error))
    }

    pub fn key_press(&mut self, keycode: u8) -> Result<(), DriverError> {
        self.fake_input(event_type_key_press(), keycode, 0, 0)?;
        self.conn
            .flush()
            .map_err(|error| connection_error("flush key press", error))
    }

    pub fn key_release(&mut self, keycode: u8) -> Result<(), DriverError> {
        self.fake_input(event_type_key_release(), keycode, 0, 0)?;
        self.conn
            .flush()
            .map_err(|error| connection_error("flush key release", error))
    }

    pub fn key_tap(&mut self, keycode: u8) -> Result<(), DriverError> {
        self.fake_input(event_type_key_press(), keycode, 0, 0)?;
        self.fake_input(event_type_key_release(), keycode, 0, 0)?;
        self.conn
            .flush()
            .map_err(|error| connection_error("flush key tap", error))
    }

    pub fn lookup_keysym(&self, keysym: u32) -> Option<(u8, bool)> {
        self.keymap.get(&keysym).copied()
    }

    pub fn shift_keycode(&self) -> u8 {
        self.shift_keycode
    }

}

pub fn button_code(name: &str) -> Option<u8> {
    match name {
        "left" => Some(1),
        "middle" => Some(2),
        "right" => Some(3),
        _ => None,
    }
}

pub fn button_name(code: u8) -> String {
    match code {
        1 => "left".to_string(),
        2 => "middle".to_string(),
        3 => "right".to_string(),
        4 => "scroll_up".to_string(),
        5 => "scroll_down".to_string(),
        6 => "scroll_left".to_string(),
        7 => "scroll_right".to_string(),
        other => format!("button{other}"),
    }
}

pub fn char_to_keysym(character: char) -> Option<u32> {
    match character {
        '\n' | '\r' => Some(KEYSYM_RETURN),
        '\t' => Some(KEYSYM_TAB),
        '\u{8}' | '\u{7f}' => Some(KEYSYM_BACKSPACE),
        ' '..='~' => Some(character as u32),
        c if (c as u32) >= 0xa0 && (c as u32) <= 0xff => Some(c as u32),
        _ => None,
    }
}

pub fn named_key_to_keysym(name: &str) -> Option<u32> {
    if name.chars().count() == 1 {
        let character = name.chars().next()?;
        return char_to_keysym(character);
    }
    let normalized = name.to_ascii_lowercase().replace('-', "_");
    if let Some(rest) = normalized.strip_prefix('f') {
        if let Ok(number) = rest.parse::<u32>() {
            if (1..=24).contains(&number) {
                return Some(KEYSYM_F1 + number - 1);
            }
        }
    }
    let keysym = match normalized.as_str() {
        "return" | "enter" => KEYSYM_RETURN,
        "escape" | "esc" => KEYSYM_ESCAPE,
        "tab" => KEYSYM_TAB,
        "backspace" | "back_space" | "back" | "bksp" => KEYSYM_BACKSPACE,
        "delete" | "del" => KEYSYM_DELETE,
        "insert" | "ins" => KEYSYM_INSERT,
        "space" | "spacebar" => KEYSYM_SPACE,
        "up" | "up_arrow" | "arrowup" => KEYSYM_UP,
        "down" | "down_arrow" | "arrowdown" => KEYSYM_DOWN,
        "left" | "left_arrow" | "arrowleft" => KEYSYM_LEFT,
        "right" | "right_arrow" | "arrowright" => KEYSYM_RIGHT,
        "home" => KEYSYM_HOME,
        "end" => KEYSYM_END,
        "page_up" | "pageup" | "pgup" | "prior" => KEYSYM_PAGE_UP,
        "page_down" | "pagedown" | "pgdn" | "next" => KEYSYM_PAGE_DOWN,
        "control_l" | "ctrl" | "ctrl_l" | "control" | "controlleft" => KEYSYM_CONTROL_L,
        "control_r" | "ctrl_r" | "controlright" => KEYSYM_CONTROL_R,
        "alt_l" | "alt" | "altleft" | "option" | "opt" => KEYSYM_ALT_L,
        "alt_r" | "altright" | "altgr" => KEYSYM_ALT_R,
        "shift_l" | "shift" | "shiftleft" => KEYSYM_SHIFT_L,
        "shift_r" | "shiftright" => KEYSYM_SHIFT_R,
        "super_l" | "super" | "meta" | "win" | "windows" | "superleft" | "cmd" | "command" => KEYSYM_SUPER_L,
        "super_r" | "superright" => KEYSYM_SUPER_R,
        "capslock" | "caps_lock" => KEYSYM_CAPS_LOCK,
        "numlock" | "num_lock" => KEYSYM_NUM_LOCK,
        "scrolllock" | "scroll_lock" => KEYSYM_SCROLL_LOCK,
        "printscreen" | "print_screen" | "print" => KEYSYM_PRINT,
        "pause" => KEYSYM_PAUSE,
        "menu" | "contextmenu" | "context_menu" => KEYSYM_MENU,
        "plus" => 0x002b,
        "minus" => 0x002d,
        "comma" => 0x002c,
        "period" | "dot" => 0x002e,
        "slash" => 0x002f,
        "backslash" => 0x005c,
        "semicolon" => 0x003b,
        "apostrophe" | "quote" => 0x0027,
        "grave" | "backquote" | "backtick" => 0x0060,
        "bracketleft" | "leftbracket" => 0x005b,
        "bracketright" | "rightbracket" => 0x005d,
        "equal" | "equals" => 0x003d,
        _ => return None,
    };
    Some(keysym)
}
