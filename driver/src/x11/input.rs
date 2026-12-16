use x11rb::connection::Connection;
use x11rb::protocol::xproto::ConnectionExt as _;
use x11rb::protocol::xtest::ConnectionExt as _;

use super::{
    connection_error, event_type_button_press, event_type_button_release,
    event_type_key_press, event_type_key_release, event_type_motion_notify,
    raw_input::InjectedInputKind, X11Backend,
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
        match InjectedInputKind::from_event_type(event_type) {
            Some(InjectedInputKind::Motion) => self.injection_tracker.record_motion(x, y),
            Some(kind) => self.injection_tracker.record(kind, detail as u32),
            None => {}
        }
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

    pub fn has_spare_keycode(&self) -> bool {
        !self.spare_keycodes.is_empty()
    }

    pub fn free_spare_keycode_count(&self) -> usize {
        self.spare_keycodes
            .iter()
            .filter(|keycode| !self.active_remaps.values().any(|active| active == *keycode))
            .count()
    }

    pub fn has_free_spare_keycode(&self) -> bool {
        self.free_spare_keycode_count() > 0
    }

    pub fn remapped_keycode(&self, keysym: u32) -> Option<u8> {
        self.active_remaps.get(&keysym).copied()
    }

    pub fn has_active_remaps(&self) -> bool {
        !self.active_remaps.is_empty()
    }

    fn write_keycode_keysym(
        &mut self,
        keycode: u8,
        keysym: Option<u32>,
    ) -> Result<(), DriverError> {
        let keysyms_per_keycode = self.keysyms_per_keycode.max(1);
        let mut keysyms = vec![0u32; keysyms_per_keycode as usize];
        if let Some(keysym) = keysym {
            keysyms[0] = keysym;
        }
        self.conn
            .change_keyboard_mapping(1, keycode, keysyms_per_keycode, &keysyms)
            .map_err(|error| connection_error("change keyboard mapping", error))?
            .check()
            .map_err(|error| super::reply_error("change keyboard mapping", error))?;
        Ok(())
    }

    pub fn assign_spare_keysyms(
        &mut self,
        needed_keysyms: &[u32],
    ) -> Result<Vec<(u32, u8)>, DriverError> {
        let active: Vec<(u32, u8)> = self
            .active_remaps
            .iter()
            .map(|(keysym, keycode)| (*keysym, *keycode))
            .collect();
        let assignments = plan_spare_assignments(needed_keysyms, &self.spare_keycodes, &active);
        if assignments.is_empty() {
            return Ok(assignments);
        }
        for &(keysym, keycode) in &assignments {
            self.active_remaps.insert(keysym, keycode);
            self.write_keycode_keysym(keycode, Some(keysym))?;
        }
        self.sync()?;
        Ok(assignments)
    }

    pub fn restore_remapped_keycodes(&mut self) -> Result<(), DriverError> {
        if self.active_remaps.is_empty() {
            return Ok(());
        }
        let keycodes: Vec<u8> = self.active_remaps.values().copied().collect();
        self.active_remaps.clear();
        let mut first_error = None;
        for keycode in keycodes {
            if let Err(error) = self.write_keycode_keysym(keycode, None) {
                if first_error.is_none() {
                    first_error = Some(error);
                }
            }
        }
        let sync_result = self.sync();
        if let Some(error) = first_error {
            return Err(error);
        }
        sync_result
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

pub const UNICODE_KEYSYM_BASE: u32 = 0x0100_0000;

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

/// Keysym used when injecting a character with the keyboard: the legacy
/// Latin-1/ASCII keysym when one exists, otherwise the Unicode keysym
/// `0x01000000 | codepoint`.
pub fn char_to_keysym_for_typing(character: char) -> u32 {
    char_to_keysym(character).unwrap_or(UNICODE_KEYSYM_BASE | character as u32)
}

/// XKB pairs legacy uppercase and lowercase keysyms on the first two levels.
/// A temporarily remapped legacy uppercase character therefore needs Shift
/// during the key event; Unicode keysyms are not case-paired by XKB.
pub fn char_needs_shift_when_remapped(character: char) -> bool {
    char_to_keysym(character).is_some() && character.is_uppercase()
}

/// Collect all spare keycodes in `min_keycode..=max_keycode`: keycodes with no
/// keysyms at all.
pub fn select_spare_keycodes(
    min_keycode: u8,
    max_keycode: u8,
    used_keycodes: &[u8],
) -> Vec<u8> {
    if min_keycode > max_keycode {
        return Vec::new();
    }
    (min_keycode..=max_keycode)
        .rev()
        .filter(|keycode| !used_keycodes.contains(keycode))
        .collect()
}

/// Assign distinct needed keysyms to free keycodes from a spare pool. Keysyms
/// that are already mapped remain on their existing keycode. When the pool is
/// exhausted, only the prefix that fits is returned; the caller restores and
/// reuses the pool for the remaining keysyms.
pub fn plan_spare_assignments(
    needed_keysyms: &[u32],
    spare_keycodes: &[u8],
    active: &[(u32, u8)],
) -> Vec<(u32, u8)> {
    let mut assigned_keysyms: Vec<u32> = active.iter().map(|(keysym, _)| *keysym).collect();
    let mut used_keycodes: Vec<u8> = active.iter().map(|(_, keycode)| *keycode).collect();
    let mut assignments = Vec::new();
    for &keysym in needed_keysyms {
        if assigned_keysyms.contains(&keysym) {
            continue;
        }
        let Some(&keycode) = spare_keycodes
            .iter()
            .find(|keycode| !used_keycodes.contains(keycode))
        else {
            break;
        };
        used_keycodes.push(keycode);
        assigned_keysyms.push(keysym);
        assignments.push((keysym, keycode));
    }
    assignments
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn select_spare_keycodes_returns_all_unused_keycodes() {
        assert_eq!(select_spare_keycodes(8, 12, &[]), vec![12, 11, 10, 9, 8]);
        assert_eq!(select_spare_keycodes(8, 12, &[8, 10, 12]), vec![11, 9]);
        assert_eq!(select_spare_keycodes(8, 12, &[8, 9, 10, 11, 12]), Vec::<u8>::new());
        assert_eq!(select_spare_keycodes(12, 8, &[]), Vec::<u8>::new());
    }

    #[test]
    fn plan_spare_assignments_uses_distinct_free_keycodes_and_reuses_after_restore() {
        assert_eq!(
            plan_spare_assignments(&[0x00c5, 0x00c4, 0x00d6], &[248, 8], &[]),
            vec![(0x00c5, 248), (0x00c4, 8)]
        );
        assert_eq!(
            plan_spare_assignments(&[0x00c5, 0x00c4, 0x20ac], &[248, 8], &[(0x00c5, 248)]),
            vec![(0x00c4, 8)]
        );
        assert_eq!(
            plan_spare_assignments(&[0x00c5, 0x00c5, 0x00c4], &[248, 8], &[]),
            vec![(0x00c5, 248), (0x00c4, 8)]
        );
        assert_eq!(
            plan_spare_assignments(&[0x00d6, 0x20ac], &[248, 8], &[]),
            vec![(0x00d6, 248), (0x20ac, 8)]
        );
        assert_eq!(
            plan_spare_assignments(&[0x00c5], &[248, 8], &[(0x00c5, 248), (0x00c4, 8)]),
            Vec::new()
        );
    }

    #[test]
    fn char_to_keysym_for_typing_uses_legacy_then_unicode_keysym() {
        assert_eq!(char_to_keysym_for_typing('a'), 0x0061);
        assert_eq!(char_to_keysym_for_typing('!'), 0x0021);
        assert_eq!(char_to_keysym_for_typing('Å'), 0x00c5);
        assert_eq!(char_to_keysym_for_typing('\n'), KEYSYM_RETURN);
        assert_eq!(char_to_keysym_for_typing('€'), UNICODE_KEYSYM_BASE | 0x20ac);
        assert_eq!(char_to_keysym_for_typing('日'), UNICODE_KEYSYM_BASE | 0x65e5);
        assert_eq!(char_to_keysym_for_typing('😀'), UNICODE_KEYSYM_BASE | 0x1f600);
        assert!(char_needs_shift_when_remapped('Å'));
        assert!(char_needs_shift_when_remapped('A'));
        assert!(!char_needs_shift_when_remapped('å'));
        assert!(!char_needs_shift_when_remapped('×'));
        assert!(!char_needs_shift_when_remapped('Ж'));
        assert!(!char_needs_shift_when_remapped('€'));
    }
}
