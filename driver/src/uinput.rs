#![allow(dead_code)]

use std::collections::BTreeSet;
use std::ffi::CStr;
use std::fmt;
use std::fs::{File, OpenOptions};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;

use crate::evdev::{
    InputEvent, EV_ABS, EV_KEY, EV_REL, EV_SYN, KEY_ESC, KEY_PRESS, KEY_RELEASE, REL_WHEEL,
};

const UINPUT_MAX_NAME_SIZE: usize = 80;
const ABS_CNT: usize = 64;
const EV_SYN_CODE: u16 = 0;
const SYN_REPORT_VALUE: i32 = 0;
const EV_SYN_TYPE: u16 = EV_SYN;

const REL_X: u16 = 0x00;
const REL_Y: u16 = 0x01;
const REL_HWHEEL: u16 = 0x06;
const ABS_X: u16 = 0x00;
const ABS_Y: u16 = 0x01;

const BTN_LEFT: u16 = 0x110;
const BTN_RIGHT: u16 = 0x111;
const BTN_MIDDLE: u16 = 0x112;

const IOC_NONE: u32 = 0;
const IOC_WRITE: u32 = 1;
const IOC_READ: u32 = 2;

const fn ioc(dir: u32, type_: u32, nr: u32, size: usize) -> libc::c_ulong {
    (((dir << 30) | ((size as u32) << 16) | (type_ << 8) | nr) as u64) as libc::c_ulong
}

const fn iow(type_: u32, nr: u32, size: usize) -> libc::c_ulong {
    ioc(IOC_WRITE, type_, nr, size)
}

const fn ior(type_: u32, nr: u32, size: usize) -> libc::c_ulong {
    ioc(IOC_READ, type_, nr, size)
}

const UINPUT_IOCTL_BASE: u32 = b'U' as u32;

const UI_DEV_CREATE: libc::c_ulong = ioc(IOC_NONE, UINPUT_IOCTL_BASE, 1, 0);
const UI_DEV_DESTROY: libc::c_ulong = ioc(IOC_NONE, UINPUT_IOCTL_BASE, 2, 0);
const UI_SET_EVBIT: libc::c_ulong = iow(UINPUT_IOCTL_BASE, 100, std::mem::size_of::<i32>());
const UI_SET_KEYBIT: libc::c_ulong = iow(UINPUT_IOCTL_BASE, 101, std::mem::size_of::<i32>());
const UI_SET_RELBIT: libc::c_ulong = iow(UINPUT_IOCTL_BASE, 102, std::mem::size_of::<i32>());
const UI_SET_ABSBIT: libc::c_ulong = iow(UINPUT_IOCTL_BASE, 103, std::mem::size_of::<i32>());
const UI_DEV_SETUP_NR: u32 = 3;
const UI_GET_SYSNAME_NR: u32 = 44;

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
struct InputId {
    bustype: u16,
    vendor: u16,
    product: u16,
    version: u16,
}

#[repr(C)]
struct UinputSetup {
    id: InputId,
    name: [u8; UINPUT_MAX_NAME_SIZE],
    ff_effects_max: u32,
}

const UI_DEV_SETUP: libc::c_ulong =
    iow(UINPUT_IOCTL_BASE, UI_DEV_SETUP_NR, std::mem::size_of::<UinputSetup>());

#[repr(C)]
struct UinputUserDev {
    name: [u8; UINPUT_MAX_NAME_SIZE],
    id: InputId,
    ff_effects_max: u32,
    absmax: [i32; ABS_CNT],
    absmin: [i32; ABS_CNT],
    absfuzz: [i32; ABS_CNT],
    absflat: [i32; ABS_CNT],
}

fn ui_get_sysname_request(len: usize) -> libc::c_ulong {
    ior(UINPUT_IOCTL_BASE, UI_GET_SYSNAME_NR, len)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UinputError {
    Unavailable(String),
    PermissionDenied(String),
    Unsupported(String),
    Io(String),
}

impl UinputError {
    pub fn machine_code(&self) -> &'static str {
        match self {
            UinputError::Unavailable(_) => "uinput_unavailable",
            UinputError::PermissionDenied(_) => "permission_denied",
            UinputError::Unsupported(_) => "unsupported_capability",
            UinputError::Io(_) => "internal_error",
        }
    }

    pub fn message(&self) -> &str {
        match self {
            UinputError::Unavailable(message)
            | UinputError::PermissionDenied(message)
            | UinputError::Unsupported(message)
            | UinputError::Io(message) => message,
        }
    }
}

impl fmt::Display for UinputError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.message())
    }
}

impl std::error::Error for UinputError {}

fn map_open_error(path: &Path, error: io::Error) -> UinputError {
    let denied = error.kind() == io::ErrorKind::PermissionDenied
        || error.raw_os_error() == Some(libc::EACCES)
        || error.raw_os_error() == Some(libc::EPERM);
    if denied {
        UinputError::PermissionDenied(format!(
            "permission denied opening {}: add your user to the 'input' group or install a udev rule granting TAG+=\"uaccess\" for /dev/uinput",
            path.display()
        ))
    } else if error.kind() == io::ErrorKind::NotFound {
        UinputError::Unavailable(format!(
            "{} is not available: load the uinput kernel module (sudo modprobe uinput) or expose /dev/uinput to the desktop helper",
            path.display()
        ))
    } else {
        UinputError::Io(format!("failed to open {}: {error}", path.display()))
    }
}

#[derive(Debug, Clone)]
pub struct UinputConfig {
    pub name: String,
    pub vendor: u16,
    pub product: u16,
    pub keys: Vec<u16>,
    pub buttons: Vec<u16>,
    pub rel_axes: Vec<u16>,
    pub abs_axes: Vec<(u16, i32, i32)>,
}

impl Default for UinputConfig {
    fn default() -> Self {
        Self::virtual_pointer_keyboard()
    }
}

impl UinputConfig {
    pub fn virtual_pointer_keyboard() -> Self {
        let mut keys: Vec<u16> = (1..=248).collect();
        if !keys.contains(&KEY_ESC) {
            keys.push(KEY_ESC);
        }
        let buttons = vec![
            BTN_LEFT,
            BTN_RIGHT,
            BTN_MIDDLE,
            0x113,
            0x114,
            0x115,
            0x116,
            0x117,
        ];
        Self {
            name: "ridealong-virtual-input".to_string(),
            vendor: 0x1d6b,
            product: 0x0001,
            keys,
            buttons,
            rel_axes: vec![REL_X, REL_Y, REL_WHEEL, REL_HWHEEL],
            abs_axes: vec![(ABS_X, 0, 65535), (ABS_Y, 0, 65535)],
        }
    }

    pub fn with_name(name: impl Into<String>) -> Self {
        let mut config = Self::virtual_pointer_keyboard();
        config.name = name.into();
        config
    }
}

fn c_name_bytes(name: &str) -> [u8; UINPUT_MAX_NAME_SIZE] {
    let mut bytes = [0u8; UINPUT_MAX_NAME_SIZE];
    let raw = name.as_bytes();
    let count = raw.len().min(UINPUT_MAX_NAME_SIZE - 1);
    bytes[..count].copy_from_slice(&raw[..count]);
    bytes
}

fn ioctl_noarg(fd: i32, request: libc::c_ulong) -> io::Result<()> {
    let rc = unsafe { libc::ioctl(fd, request) };
    if rc < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn ioctl_int_arg(fd: i32, request: libc::c_ulong, value: i32) -> io::Result<()> {
    let rc = unsafe { libc::ioctl(fd, request, value as libc::c_int) };
    if rc < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn ioctl_ptr_arg<T>(fd: i32, request: libc::c_ulong, value: *const T) -> io::Result<()> {
    let rc = unsafe { libc::ioctl(fd, request, value) };
    if rc < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn ioctl_sysname(fd: i32, buffer: &mut [u8]) -> io::Result<()> {
    let request = ui_get_sysname_request(buffer.len());
    let rc = unsafe { libc::ioctl(fd, request, buffer.as_mut_ptr()) };
    if rc < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

/// Safe wrapper for an optional `/dev/uinput` virtual pointer+keyboard device.
/// It records its own sysname/name so evdev monitoring can always exclude it,
/// tracks held keys and buttons, releases all of them on demand, and destroys
/// the device cleanly on drop.
pub struct UinputDevice {
    file: File,
    name: String,
    sysname: Option<String>,
    held_keys: BTreeSet<u16>,
    held_buttons: BTreeSet<u16>,
    created: bool,
}

impl UinputDevice {
    pub fn open_default() -> Result<Self, UinputError> {
        Self::open_at(Path::new("/dev/uinput"), UinputConfig::default())
    }

    pub fn open(config: UinputConfig) -> Result<Self, UinputError> {
        Self::open_at(Path::new("/dev/uinput"), config)
    }

    pub fn open_at(path: &Path, config: UinputConfig) -> Result<Self, UinputError> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(libc::O_CLOEXEC)
            .open(path)
            .map_err(|error| map_open_error(path, error))?;
        let fd = file.as_raw_fd();

        if !config.keys.is_empty() || !config.buttons.is_empty() {
            ioctl_int_arg(fd, UI_SET_EVBIT, EV_KEY as i32)
                .map_err(|error| UinputError::Io(format!("UI_SET_EVBIT EV_KEY failed: {error}")))?;
        }
        if !config.rel_axes.is_empty() {
            ioctl_int_arg(fd, UI_SET_EVBIT, EV_REL as i32)
                .map_err(|error| UinputError::Io(format!("UI_SET_EVBIT EV_REL failed: {error}")))?;
        }
        if !config.abs_axes.is_empty() {
            ioctl_int_arg(fd, UI_SET_EVBIT, EV_ABS as i32)
                .map_err(|error| UinputError::Io(format!("UI_SET_EVBIT EV_ABS failed: {error}")))?;
        }
        for code in config.keys.iter().chain(config.buttons.iter()) {
            ioctl_int_arg(fd, UI_SET_KEYBIT, *code as i32)
                .map_err(|error| UinputError::Io(format!("UI_SET_KEYBIT {code} failed: {error}")))?;
        }
        for code in &config.rel_axes {
            ioctl_int_arg(fd, UI_SET_RELBIT, *code as i32)
                .map_err(|error| UinputError::Io(format!("UI_SET_RELBIT {code} failed: {error}")))?;
        }
        for (code, _min, _max) in &config.abs_axes {
            ioctl_int_arg(fd, UI_SET_ABSBIT, *code as i32)
                .map_err(|error| UinputError::Io(format!("UI_SET_ABSBIT {code} failed: {error}")))?;
        }

        let setup = UinputSetup {
            id: InputId {
                bustype: 0x03, // BUS_USB
                vendor: config.vendor,
                product: config.product,
                version: 1,
            },
            name: c_name_bytes(&config.name),
            ff_effects_max: 0,
        };
        match ioctl_ptr_arg(fd, UI_DEV_SETUP, &setup as *const UinputSetup) {
            Ok(()) => {}
            Err(error)
                if matches!(
                    error.raw_os_error(),
                    Some(libc::EINVAL) | Some(libc::ENOTTY) | Some(libc::ENOSYS)
                ) =>
            {
                let mut legacy = UinputUserDev {
                    name: c_name_bytes(&config.name),
                    id: setup.id,
                    ff_effects_max: 0,
                    absmax: [0; ABS_CNT],
                    absmin: [0; ABS_CNT],
                    absfuzz: [0; ABS_CNT],
                    absflat: [0; ABS_CNT],
                };
                for (code, min, max) in &config.abs_axes {
                    let index = *code as usize;
                    if index < ABS_CNT {
                        legacy.absmax[index] = *max;
                        legacy.absmin[index] = *min;
                    }
                }
                let bytes = unsafe {
                    std::slice::from_raw_parts(
                        &legacy as *const UinputUserDev as *const u8,
                        std::mem::size_of::<UinputUserDev>(),
                    )
                };
                write_all_fd(fd, bytes)
                    .map_err(|error| UinputError::Io(format!("legacy uinput setup failed: {error}")))?;
            }
            Err(error) => {
                return Err(UinputError::Io(format!(
                    "UI_DEV_SETUP failed: {error}"
                )))
            }
        }

        ioctl_noarg(fd, UI_DEV_CREATE)
            .map_err(|error| UinputError::Io(format!("UI_DEV_CREATE failed: {error}")))?;

        let mut sysname_buffer = [0u8; 256];
        let sysname = match ioctl_sysname(fd, &mut sysname_buffer) {
            Ok(()) => {
                let nul = sysname_buffer
                    .iter()
                    .position(|&byte| byte == 0)
                    .unwrap_or(sysname_buffer.len());
                let text = String::from_utf8_lossy(&sysname_buffer[..nul]).to_string();
                if text.is_empty() {
                    None
                } else {
                    Some(text)
                }
            }
            Err(_) => None,
        };

        Ok(Self {
            file,
            name: config.name,
            sysname,
            held_keys: BTreeSet::new(),
            held_buttons: BTreeSet::new(),
            created: true,
        })
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn sysname(&self) -> Option<&str> {
        self.sysname.as_deref()
    }

    /// Identifier that evdev sysfs filtering should pass as
    /// `own_uinput_sysname`; the kernel sysname is preferred when available.
    pub fn exclusion_id(&self) -> &str {
        self.sysname.as_deref().unwrap_or(&self.name)
    }

    pub fn held_keys(&self) -> Vec<u16> {
        self.held_keys.iter().copied().collect()
    }

    pub fn held_buttons(&self) -> Vec<u16> {
        self.held_buttons.iter().copied().collect()
    }

    pub fn is_key_held(&self, code: u16) -> bool {
        self.held_keys.contains(&code)
    }

    pub fn is_button_held(&self, code: u16) -> bool {
        self.held_buttons.contains(&code)
    }

    fn write_event(&self, type_: u16, code: u16, value: i32) -> Result<(), UinputError> {
        let event = InputEvent::new(type_, code, value);
        let bytes = unsafe {
            std::slice::from_raw_parts(
                &event as *const InputEvent as *const u8,
                std::mem::size_of::<InputEvent>(),
            )
        };
        write_all_fd(self.file.as_raw_fd(), bytes)
            .map_err(|error| UinputError::Io(format!("uinput write failed: {error}")))
    }

    fn sync(&self) -> Result<(), UinputError> {
        self.write_event(EV_SYN_TYPE, EV_SYN_CODE, SYN_REPORT_VALUE)
    }

    pub fn emit(&self, type_: u16, code: u16, value: i32) -> Result<(), UinputError> {
        self.write_event(type_, code, value)?;
        self.sync()
    }

    pub fn key_press(&mut self, code: u16) -> Result<(), UinputError> {
        self.write_event(EV_KEY, code, KEY_PRESS)?;
        self.sync()?;
        self.held_keys.insert(code);
        Ok(())
    }

    pub fn key_release(&mut self, code: u16) -> Result<(), UinputError> {
        self.write_event(EV_KEY, code, KEY_RELEASE)?;
        self.sync()?;
        self.held_keys.remove(&code);
        Ok(())
    }

    pub fn button_press(&mut self, code: u16) -> Result<(), UinputError> {
        self.write_event(EV_KEY, code, KEY_PRESS)?;
        self.sync()?;
        self.held_buttons.insert(code);
        Ok(())
    }

    pub fn button_release(&mut self, code: u16) -> Result<(), UinputError> {
        self.write_event(EV_KEY, code, KEY_RELEASE)?;
        self.sync()?;
        self.held_buttons.remove(&code);
        Ok(())
    }

    pub fn move_relative(&self, dx: i32, dy: i32) -> Result<(), UinputError> {
        if dx != 0 {
            self.write_event(EV_REL, REL_X, dx)?;
        }
        if dy != 0 {
            self.write_event(EV_REL, REL_Y, dy)?;
        }
        self.sync()
    }

    pub fn move_absolute(&self, x: i32, y: i32) -> Result<(), UinputError> {
        self.write_event(EV_ABS, ABS_X, x)?;
        self.write_event(EV_ABS, ABS_Y, y)?;
        self.sync()
    }

    /// Release every held key and mouse button and emit a final SYN report.
    pub fn release_all(&mut self) -> Result<(), UinputError> {
        let keys: Vec<u16> = self.held_keys.iter().copied().collect();
        let buttons: Vec<u16> = self.held_buttons.iter().copied().collect();
        self.held_keys.clear();
        self.held_buttons.clear();
        if keys.is_empty() && buttons.is_empty() {
            return Ok(());
        }
        let mut first_error: Option<UinputError> = None;
        for code in keys.into_iter().rev() {
            if let Err(error) = self.write_event(EV_KEY, code, KEY_RELEASE) {
                if first_error.is_none() {
                    first_error = Some(error);
                }
            }
        }
        for code in buttons.into_iter().rev() {
            if let Err(error) = self.write_event(EV_KEY, code, KEY_RELEASE) {
                if first_error.is_none() {
                    first_error = Some(error);
                }
            }
        }
        if let Err(error) = self.sync() {
            if first_error.is_none() {
                first_error = Some(error);
            }
        }
        match first_error {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }

    fn destroy_inner(&mut self) {
        if !self.created {
            return;
        }
        let _ = self.release_all();
        let fd = self.file.as_raw_fd();
        let rc = unsafe { libc::ioctl(fd, UI_DEV_DESTROY) };
        if rc < 0 {
            // Best-effort teardown; the fd close below also destroys the
            // device in the kernel.
        }
        self.created = false;
    }
}

impl Drop for UinputDevice {
    fn drop(&mut self) {
        self.destroy_inner();
        // `self.file` closes the uinput descriptor after UI_DEV_DESTROY.
    }
}

fn write_all_fd(fd: i32, mut bytes: &[u8]) -> io::Result<()> {
    while !bytes.is_empty() {
        let written = unsafe {
            libc::write(fd, bytes.as_ptr() as *const libc::c_void, bytes.len())
        };
        if written < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(error);
        }
        if written == 0 {
            return Err(io::Error::new(
                io::ErrorKind::WriteZero,
                "short write to uinput device",
            ));
        }
        bytes = &bytes[written as usize..];
    }
    Ok(())
}

#[allow(dead_code)]
fn _cstr_name(bytes: &[u8]) -> String {
    match CStr::from_bytes_until_nul(bytes) {
        Ok(cstr) => cstr.to_string_lossy().to_string(),
        Err(_) => String::from_utf8_lossy(bytes).to_string(),
    }
}
