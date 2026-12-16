#![allow(dead_code)]

//! Windows low-level hook input modelling.
//!
//! Synthetic input is injected with `SendInput`, tagging `dwExtraInfo` with
//! `RIDEALONG_EXTRA_INFO_MAGIC`. The low-level keyboard and mouse hooks treat
//! any event with the injected flag or the RideAlong tag as synthetic, so only
//! physical hardware input triggers human priority or the double-Escape panic
//! gesture.

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::panic::{DoubleEscDetector, DEFAULT_DOUBLE_ESC_WINDOW_MS};

/// `"RIDE"` magic placed in `dwExtraInfo` on every `SendInput` event.
pub const RIDEALONG_EXTRA_INFO_MAGIC: usize = 0x5249_4445;

/// Low-level keyboard hook flag for injected input (`LLKHF_INJECTED`).
pub const LLKHF_INJECTED: u32 = 0x10;
/// Low-level keyboard hook flag for injected input from a lower integrity
/// level (`LLKHF_LOWER_IL_INJECTED`).
pub const LLKHF_LOWER_IL_INJECTED: u32 = 0x02;
/// Low-level mouse hook flag for injected input (`LLMHF_INJECTED`).
pub const LLMHF_INJECTED: u32 = 0x01;
/// Low-level mouse hook flag for lower-integrity injected input.
pub const LLMHF_LOWER_IL_INJECTED: u32 = 0x02;

/// Virtual key code for Escape (`VK_ESCAPE`).
pub const VK_ESCAPE: u16 = 0x1B;

/// True when a low-level keyboard hook event is synthetic (injected).
pub fn is_injected_win_key(flags: u32, extra_info: usize) -> bool {
    (flags & (LLKHF_INJECTED | LLKHF_LOWER_IL_INJECTED)) != 0
        || extra_info == RIDEALONG_EXTRA_INFO_MAGIC
}

/// True when a low-level mouse hook event is synthetic (injected).
pub fn is_injected_win_mouse(flags: u32, extra_info: usize) -> bool {
    (flags & (LLMHF_INJECTED | LLMHF_LOWER_IL_INJECTED)) != 0
        || extra_info == RIDEALONG_EXTRA_INFO_MAGIC
}

pub fn is_physical_win_key(flags: u32, extra_info: usize) -> bool {
    !is_injected_win_key(flags, extra_info)
}

pub fn is_physical_win_mouse(flags: u32, extra_info: usize) -> bool {
    !is_injected_win_mouse(flags, extra_info)
}

/// Extra info value used to tag `SendInput` keyboard and mouse events.
pub fn send_input_extra_info() -> usize {
    RIDEALONG_EXTRA_INFO_MAGIC
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct WindowsHeldInput {
    pub keys: Vec<(u16, String)>,
    pub buttons: Vec<(u32, String)>,
}

impl WindowsHeldInput {
    pub fn is_empty(&self) -> bool {
        self.keys.is_empty() && self.buttons.is_empty()
    }

    pub fn len(&self) -> usize {
        self.keys.len() + self.buttons.len()
    }
}

/// Tracks synthetic keys/buttons held by the agent so panic, lease revoke,
/// human activity and cleanup call `release_all()` to emit key-up/button-up
/// events tagged with the RideAlong magic.
#[derive(Debug, Clone, Default)]
pub struct WindowsInputState {
    held_keys: BTreeMap<u16, String>,
    held_buttons: BTreeMap<u32, String>,
}

pub type HeldInputState = WindowsInputState;

impl WindowsInputState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn key_down(&mut self, vk: u16, name: impl Into<String>) {
        self.held_keys.insert(vk, name.into());
    }

    pub fn key_up(&mut self, vk: u16) -> Option<String> {
        self.held_keys.remove(&vk)
    }

    pub fn button_down(&mut self, button: u32, name: impl Into<String>) {
        self.held_buttons.insert(button, name.into());
    }

    pub fn button_up(&mut self, button: u32) -> Option<String> {
        self.held_buttons.remove(&button)
    }

    pub fn is_key_held(&self, vk: u16) -> bool {
        self.held_keys.contains_key(&vk)
    }

    pub fn is_button_held(&self, button: u32) -> bool {
        self.held_buttons.contains_key(&button)
    }

    pub fn held_key_names(&self) -> Vec<String> {
        self.held_keys.values().cloned().collect()
    }

    pub fn held_button_names(&self) -> Vec<String> {
        self.held_buttons.values().cloned().collect()
    }

    pub fn held_count(&self) -> usize {
        self.held_keys.len() + self.held_buttons.len()
    }

    pub fn is_empty(&self) -> bool {
        self.held_keys.is_empty() && self.held_buttons.is_empty()
    }

    pub fn release_all(&mut self) -> WindowsHeldInput {
        let keys = std::mem::take(&mut self.held_keys)
            .into_iter()
            .collect::<Vec<_>>();
        let buttons = std::mem::take(&mut self.held_buttons)
            .into_iter()
            .collect::<Vec<_>>();
        WindowsHeldInput { keys, buttons }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct WindowsHookOutcome {
    pub injected: bool,
    pub human_activity: bool,
    pub double_esc: bool,
}

/// Pure low-level hook state: filters injected events and feeds only physical
/// hardware key events to `DoubleEscDetector`.
#[derive(Debug, Clone)]
pub struct WindowsHookState {
    double_esc: DoubleEscDetector,
    injected_events: u64,
    physical_events: u64,
}

impl Default for WindowsHookState {
    fn default() -> Self {
        Self::new()
    }
}

impl WindowsHookState {
    pub fn new() -> Self {
        Self::with_window(Duration::from_millis(DEFAULT_DOUBLE_ESC_WINDOW_MS))
    }

    pub fn with_window(window: Duration) -> Self {
        Self {
            double_esc: DoubleEscDetector::new(window),
            injected_events: 0,
            physical_events: 0,
        }
    }

    pub fn reset(&mut self) {
        self.double_esc.reset();
    }

    pub fn double_esc(&self) -> &DoubleEscDetector {
        &self.double_esc
    }

    pub fn injected_events_seen(&self) -> u64 {
        self.injected_events
    }

    pub fn physical_events_seen(&self) -> u64 {
        self.physical_events
    }

    /// Feed a `WH_KEYBOARD_LL` event. `pressed` is true for key-down,
    /// false for key-up.
    pub fn handle_key_event(
        &mut self,
        vk_code: u16,
        is_escape: bool,
        pressed: bool,
        flags: u32,
        extra_info: usize,
        now: Instant,
    ) -> WindowsHookOutcome {
        if is_injected_win_key(flags, extra_info) {
            self.injected_events += 1;
            return WindowsHookOutcome {
                injected: true,
                human_activity: false,
                double_esc: false,
            };
        }
        self.physical_events += 1;
        let double_esc = if is_escape {
            self.double_esc.on_key_event(true, pressed, now)
        } else {
            let _ = self.double_esc.on_key_event(false, pressed, now);
            false
        };
        let _ = vk_code;
        WindowsHookOutcome {
            injected: false,
            human_activity: true,
            double_esc,
        }
    }

    pub fn handle_key_code(
        &mut self,
        vk_code: u16,
        pressed: bool,
        flags: u32,
        extra_info: usize,
        now: Instant,
    ) -> WindowsHookOutcome {
        self.handle_key_event(
            vk_code,
            vk_code == VK_ESCAPE,
            pressed,
            flags,
            extra_info,
            now,
        )
    }

    /// Feed a `WH_MOUSE_LL` event.
    pub fn handle_mouse_event(&mut self, flags: u32, extra_info: usize) -> WindowsHookOutcome {
        if is_injected_win_mouse(flags, extra_info) {
            self.injected_events += 1;
            return WindowsHookOutcome {
                injected: true,
                human_activity: false,
                double_esc: false,
            };
        }
        self.physical_events += 1;
        WindowsHookOutcome {
            injected: false,
            human_activity: true,
            double_esc: false,
        }
    }
}

#[derive(Debug, Default)]
pub struct WindowsInputController {
    input: WindowsInputState,
    hook: WindowsHookState,
}

impl WindowsInputController {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn input(&self) -> &WindowsInputState {
        &self.input
    }

    pub fn input_mut(&mut self) -> &mut WindowsInputState {
        &mut self.input
    }

    pub fn hook(&self) -> &WindowsHookState {
        &self.hook
    }

    pub fn record_key_down(&mut self, vk: u16, name: impl Into<String>) {
        self.input.key_down(vk, name);
    }

    pub fn record_key_up(&mut self, vk: u16) -> Option<String> {
        self.input.key_up(vk)
    }

    pub fn record_button_down(&mut self, button: u32, name: impl Into<String>) {
        self.input.button_down(button, name);
    }

    pub fn record_button_up(&mut self, button: u32) -> Option<String> {
        self.input.button_up(button)
    }

    pub fn release_all(&mut self) -> WindowsHeldInput {
        self.input.release_all()
    }

    pub fn handle_hook_key(
        &mut self,
        vk_code: u16,
        pressed: bool,
        flags: u32,
        extra_info: usize,
        now: Instant,
    ) -> WindowsHookOutcome {
        self.hook
            .handle_key_code(vk_code, pressed, flags, extra_info, now)
    }

    pub fn handle_hook_mouse(&mut self, flags: u32, extra_info: usize) -> WindowsHookOutcome {
        self.hook.handle_mouse_event(flags, extra_info)
    }
}

#[cfg(target_os = "windows")]
pub mod native {
    use std::ffi::c_void;

    use super::RIDEALONG_EXTRA_INFO_MAGIC;

    pub const INPUT_KEYBOARD: u32 = 1;
    pub const KEYEVENTF_EXTENDEDKEY: u32 = 0x0001;
    pub const KEYEVENTF_KEYUP: u32 = 0x0002;
    pub const WH_KEYBOARD_LL: i32 = 13;
    pub const WH_MOUSE_LL: i32 = 14;

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub struct KEYBDINPUT {
        pub w_vk: u16,
        pub w_scan: u16,
        pub dw_flags: u32,
        pub time: u32,
        pub dw_extra_info: usize,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub struct MOUSEINPUT {
        pub dx: i32,
        pub dy: i32,
        pub mouse_data: u32,
        pub dw_flags: u32,
        pub time: u32,
        pub dw_extra_info: usize,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub struct HARDWAREINPUT {
        pub u_msg: u32,
        pub w_param_l: u16,
        pub w_param_h: u16,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub union INPUT_UNION {
        pub mi: MOUSEINPUT,
        pub ki: KEYBDINPUT,
        pub hi: HARDWAREINPUT,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub struct INPUT {
        pub type_: u32,
        pub u: INPUT_UNION,
    }

    #[link(name = "user32")]
    extern "system" {
        fn SendInput(c_inputs: u32, p_inputs: *const INPUT, cb_size: i32) -> u32;
        fn SetWindowsHookExW(
            id_hook: i32,
            lpfn: Option<unsafe extern "system" fn(i32, usize, isize) -> isize>,
            hmod: *mut c_void,
            thread_id: u32,
        ) -> *mut c_void;
        fn CallNextHookEx(
            hhk: *mut c_void,
            n_code: i32,
            w_param: usize,
            l_param: isize,
        ) -> isize;
        fn UnhookWindowsHookEx(hhk: *mut c_void) -> i32;
    }

    /// Send a tagged synthetic keyboard event via `SendInput`.
    pub fn send_key(vk: u16, key_up: bool) -> bool {
        let mut flags = 0u32;
        if key_up {
            flags |= KEYEVENTF_KEYUP;
        }
        let input = INPUT {
            type_: INPUT_KEYBOARD,
            u: INPUT_UNION {
                ki: KEYBDINPUT {
                    w_vk: vk,
                    w_scan: 0,
                    dw_flags: flags,
                    time: 0,
                    dw_extra_info: RIDEALONG_EXTRA_INFO_MAGIC,
                },
            },
        };
        unsafe {
            SendInput(1, &input as *const INPUT, std::mem::size_of::<INPUT>() as i32) == 1
        }
    }

    pub unsafe fn install_keyboard_hook(
        proc: unsafe extern "system" fn(i32, usize, isize) -> isize,
    ) -> *mut c_void {
        SetWindowsHookExW(WH_KEYBOARD_LL, Some(proc), std::ptr::null_mut(), 0)
    }

    pub unsafe fn install_mouse_hook(
        proc: unsafe extern "system" fn(i32, usize, isize) -> isize,
    ) -> *mut c_void {
        SetWindowsHookExW(WH_MOUSE_LL, Some(proc), std::ptr::null_mut(), 0)
    }

    pub unsafe fn call_next_hook(
        hook: *mut c_void,
        code: i32,
        w_param: usize,
        l_param: isize,
    ) -> isize {
        CallNextHookEx(hook, code, w_param, l_param)
    }

    pub unsafe fn remove_hook(hook: *mut c_void) -> bool {
        UnhookWindowsHookEx(hook) != 0
    }
}
