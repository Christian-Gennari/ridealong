#![allow(dead_code)]

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, Read};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Instant;

use serde::{Deserialize, Serialize};

use crate::panic::{
    DoubleEscDetector, HumanActivityKind, HumanReleaseCallback, PanicController,
};
use crate::session::{HeldRelease, SessionManager};

pub const EV_SYN: u16 = 0x00;
pub const EV_KEY: u16 = 0x01;
pub const EV_REL: u16 = 0x02;
pub const EV_ABS: u16 = 0x03;

pub const KEY_ESC: u16 = 1;
pub const KEY_RELEASE: i32 = 0;
pub const KEY_PRESS: i32 = 1;
pub const KEY_REPEAT: i32 = 2;

pub const BTN_MOUSE: u16 = 0x110;
pub const BTN_LEFT: u16 = 0x110;
pub const BTN_RIGHT: u16 = 0x111;
pub const BTN_MIDDLE: u16 = 0x112;

pub const REL_X: u16 = 0x00;
pub const REL_Y: u16 = 0x01;
pub const REL_WHEEL: u16 = 0x08;
pub const ABS_X: u16 = 0x00;
pub const ABS_Y: u16 = 0x01;

/// Linux `struct input_event` for 64-bit and 32-bit ABIs (libc::timeval
/// matches the kernel layout on the target platform).
#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct InputEvent {
    pub time: libc::timeval,
    pub type_: u16,
    pub code: u16,
    pub value: i32,
}

impl InputEvent {
    pub fn new(type_: u16, code: u16, value: i32) -> Self {
        Self {
            time: libc::timeval {
                tv_sec: 0,
                tv_usec: 0,
            },
            type_,
            code,
            value,
        }
    }

    pub fn from_bytes(bytes: &[u8; std::mem::size_of::<InputEvent>()]) -> Self {
        unsafe { std::ptr::read_unaligned(bytes.as_ptr() as *const Self) }
    }
}

fn path_is_virtual_input(canonical: &Path, sysfs_root: &Path) -> bool {
    let text = canonical.to_string_lossy();
    if text.contains("/devices/virtual/input/")
        || text.ends_with("/devices/virtual/input")
        || text == "/devices/virtual/input"
    {
        return true;
    }
    let virtual_root = sysfs_root.join("devices/virtual/input");
    if let Ok(virtual_canonical) = fs::canonicalize(&virtual_root) {
        if canonical.starts_with(&virtual_canonical) {
            return true;
        }
    }
    false
}

fn read_trimmed(path: &Path) -> Option<String> {
    let text = fs::read_to_string(path).ok()?;
    let trimmed = text.trim().trim_end_matches('\0').trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn matches_own_uinput(
    sysfs_root: &Path,
    event_name: &str,
    candidates: &[PathBuf],
    own_uinput_sysname: Option<&str>,
) -> bool {
    let Some(own) = own_uinput_sysname.map(str::trim).filter(|value| !value.is_empty()) else {
        return false;
    };
    if event_name == own {
        return true;
    }
    for candidate in candidates {
        if candidate
            .components()
            .any(|component| component.as_os_str().to_string_lossy() == own)
        {
            return true;
        }
    }
    let mut name_paths: Vec<PathBuf> = Vec::new();
    for candidate in candidates {
        name_paths.push(candidate.join("name"));
        name_paths.push(candidate.join("device").join("name"));
        if let Some(parent) = candidate.parent() {
            name_paths.push(parent.join("name"));
        }
    }
    name_paths.push(
        sysfs_root
            .join("class/input")
            .join(event_name)
            .join("device/name"),
    );
    name_paths.push(
        sysfs_root
            .join("class/input")
            .join(event_name)
            .join("name"),
    );
    for path in name_paths {
        if let Some(name) = read_trimmed(&path) {
            if name == own {
                return true;
            }
        }
    }
    false
}

/// Return true when `/dev/input/<event_name>` refers to a virtual input device
/// (uinput, virtual keyboard/mouse, etc.) or to our own uinput device.
///
/// Physical devices live under `/devices/pci...` or `/devices/platform...`
/// while virtual devices resolve under `/devices/virtual/input/`.
pub fn is_virtual_input_device(
    sysfs_root: &Path,
    event_name: &str,
    own_uinput_sysname: Option<&str>,
) -> bool {
    let class_path = sysfs_root.join("class/input").join(event_name);
    let mut canonical_paths: Vec<PathBuf> = Vec::new();
    if let Ok(canonical) = fs::canonicalize(&class_path) {
        canonical_paths.push(canonical);
    }
    let device_link = class_path.join("device");
    if let Ok(canonical) = fs::canonicalize(&device_link) {
        canonical_paths.push(canonical);
    }

    for canonical in &canonical_paths {
        if path_is_virtual_input(canonical, sysfs_root) {
            return true;
        }
    }

    // If symlink resolution failed (for example in a synthetic sysfs tree),
    // inspect the link target lexically as a fallback.
    if let Ok(target) = fs::read_link(&class_path) {
        if target.to_string_lossy().contains("devices/virtual/input") {
            return true;
        }
    }
    if let Ok(target) = fs::read_link(&device_link) {
        if target.to_string_lossy().contains("devices/virtual/input") {
            return true;
        }
    }

    matches_own_uinput(
        sysfs_root,
        event_name,
        &canonical_paths,
        own_uinput_sysname,
    )
}

fn is_event_name(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("event") else {
        return false;
    };
    !rest.is_empty() && rest.bytes().all(|byte| byte.is_ascii_digit())
}

/// List readable `/dev/input/event*` devices, excluding virtual devices and
/// our own uinput device.
pub fn discover_physical_event_devices(
    dev_input_root: &Path,
    sysfs_root: &Path,
    own_uinput_sysname: Option<&str>,
) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    let Ok(entries) = fs::read_dir(dev_input_root) else {
        return paths;
    };
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        if !is_event_name(name) {
            continue;
        }
        let path = entry.path();
        if File::open(&path).is_err() {
            continue;
        }
        if is_virtual_input_device(sysfs_root, name, own_uinput_sysname) {
            continue;
        }
        paths.push(path);
    }
    paths.sort();
    paths
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EvdevAccessStatus {
    pub accessible: bool,
    pub readable_count: usize,
    pub permission_denied_count: usize,
    pub remediation: String,
}

fn evdev_event_devices(dev_input_root: &Path) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    let Ok(entries) = fs::read_dir(dev_input_root) else {
        return paths;
    };
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        if is_event_name(name) {
            paths.push(entry.path());
        }
    }
    paths.sort();
    paths
}

/// Check whether physical input devices are readable, returning structured
/// permission diagnostics with remediation text.
pub fn check_evdev_access(dev_input_root: &Path) -> EvdevAccessStatus {
    if !dev_input_root.exists() {
        return EvdevAccessStatus {
            accessible: false,
            readable_count: 0,
            permission_denied_count: 0,
            remediation: format!(
                "Input device directory {} is missing; run inside the user's desktop session with /dev/input available.",
                dev_input_root.display()
            ),
        };
    }

    let devices = evdev_event_devices(dev_input_root);
    if devices.is_empty() {
        return EvdevAccessStatus {
            accessible: false,
            readable_count: 0,
            permission_denied_count: 0,
            remediation: format!(
                "No /dev/input/event* devices found under {}; connect a physical input device or check device passthrough.",
                dev_input_root.display()
            ),
        };
    }

    let mut readable_count = 0usize;
    let mut permission_denied_count = 0usize;
    for path in &devices {
        match File::open(path) {
            Ok(_) => readable_count += 1,
            Err(error) => {
                let denied = error.kind() == io::ErrorKind::PermissionDenied
                    || error.raw_os_error() == Some(libc::EACCES);
                if denied {
                    permission_denied_count += 1;
                }
            }
        }
    }

    let accessible = readable_count > 0;
    let remediation = if accessible {
        String::new()
    } else {
        format!(
            "Cannot read /dev/input/event* devices ({permission_denied_count} permission denied). Add your user to the 'input' group (sudo usermod -aG input $USER, then log out and back in) or install a udev rule granting TAG+=\"uaccess\" for input devices."
        )
    };

    EvdevAccessStatus {
        accessible,
        readable_count,
        permission_denied_count,
        remediation,
    }
}

fn set_nonblocking(file: &File) -> io::Result<()> {
    let fd = file.as_raw_fd();
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);
        if flags < 0 {
            return Err(io::Error::last_os_error());
        }
        if libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

fn lock_sessions(sessions: &Arc<Mutex<SessionManager>>) -> std::sync::MutexGuard<'_, SessionManager> {
    sessions
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn emit_human_activity(
    panic: &Arc<PanicController>,
    sessions: &Arc<Mutex<SessionManager>>,
    on_release: &HumanReleaseCallback,
    kind: HumanActivityKind,
    reason: String,
) {
    let releases = {
        let mut guard = lock_sessions(sessions);
        panic.trigger_human_activity(kind, reason, &mut guard)
    };
    on_release(&releases);
}

fn emit_panic(
    panic: &Arc<PanicController>,
    sessions: &Arc<Mutex<SessionManager>>,
    on_release: &HumanReleaseCallback,
    kind: HumanActivityKind,
    reason: String,
) -> Vec<HeldRelease> {
    let releases = {
        let mut guard = lock_sessions(sessions);
        panic.trigger_panic_kind(kind, reason, &mut guard)
    };
    on_release(&releases);
    releases
}

fn process_event(
    event: &InputEvent,
    detector: &mut DoubleEscDetector,
    now: Instant,
    panic: &Arc<PanicController>,
    sessions: &Arc<Mutex<SessionManager>>,
    on_release: &HumanReleaseCallback,
) {
    match event.type_ {
        EV_KEY => {
            let pressed = event.value != KEY_RELEASE;
            let is_escape = event.code == KEY_ESC;
            if is_escape {
                if pressed {
                    if event.value != KEY_REPEAT
                        && detector.on_key_event(true, true, now)
                    {
                        let _ = emit_panic(
                            panic,
                            sessions,
                            on_release,
                            HumanActivityKind::DoubleEsc,
                            "double escape".to_string(),
                        );
                        return;
                    }
                    if event.value == KEY_REPEAT {
                        // Feed auto-repeat as a held key-down; the detector
                        // ignores it because Escape is already down.
                        let _ = detector.on_key_event(true, true, now);
                    }
                    emit_human_activity(
                        panic,
                        sessions,
                        on_release,
                        HumanActivityKind::KeyPress,
                        format!("physical Escape key {} press", event.code),
                    );
                } else {
                    detector.on_key_event(true, false, now);
                    emit_human_activity(
                        panic,
                        sessions,
                        on_release,
                        HumanActivityKind::KeyRelease,
                        format!("physical Escape key {} release", event.code),
                    );
                }
                return;
            }

            if event.code >= BTN_MOUSE {
                let kind = if pressed {
                    HumanActivityKind::ButtonPress
                } else {
                    HumanActivityKind::ButtonRelease
                };
                emit_human_activity(
                    panic,
                    sessions,
                    on_release,
                    kind,
                    format!(
                        "physical button {} {}",
                        event.code,
                        if pressed { "press" } else { "release" }
                    ),
                );
            } else {
                let kind = if pressed {
                    HumanActivityKind::KeyPress
                } else {
                    HumanActivityKind::KeyRelease
                };
                emit_human_activity(
                    panic,
                    sessions,
                    on_release,
                    kind,
                    format!(
                        "physical key {} {}",
                        event.code,
                        if pressed { "press" } else { "release" }
                    ),
                );
            }
        }
        EV_REL => {
            emit_human_activity(
                panic,
                sessions,
                on_release,
                HumanActivityKind::PointerMotion,
                format!("relative pointer motion code {} value {}", event.code, event.value),
            );
        }
        EV_ABS => {
            emit_human_activity(
                panic,
                sessions,
                on_release,
                HumanActivityKind::PointerMotion,
                format!("absolute pointer motion code {} value {}", event.code, event.value),
            );
        }
        _ => {}
    }
}

/// Background physical input monitor reading `/dev/input/event*` through
/// non-blocking fds and a stop pipe. Any physical event triggers human input
/// priority; double-Escape triggers panic. Dropping stops the thread and
/// closes all descriptors.
pub struct EvdevMonitor {
    stop_write_fd: i32,
    handle: Option<JoinHandle<()>>,
    devices: Vec<PathBuf>,
}

impl EvdevMonitor {
    pub fn start(
        dev_input_root: &Path,
        sysfs_root: &Path,
        own_uinput_sysname: Option<&str>,
        panic: Arc<PanicController>,
        sessions: Arc<Mutex<SessionManager>>,
        on_release: HumanReleaseCallback,
    ) -> io::Result<Self> {
        let device_paths =
            discover_physical_event_devices(dev_input_root, sysfs_root, own_uinput_sysname);
        let mut files = Vec::with_capacity(device_paths.len());
        let mut opened_paths = Vec::with_capacity(device_paths.len());
        for path in &device_paths {
            match File::open(path) {
                Ok(file) => {
                    if set_nonblocking(&file).is_ok() {
                        files.push(file);
                        opened_paths.push(path.clone());
                    }
                }
                Err(error) => {
                    if error.kind() != io::ErrorKind::PermissionDenied {
                        continue;
                    }
                }
            }
        }

        let mut stop_fds = [0i32; 2];
        let rc = unsafe {
            libc::pipe2(
                stop_fds.as_mut_ptr(),
                libc::O_CLOEXEC | libc::O_NONBLOCK,
            )
        };
        if rc != 0 {
            return Err(io::Error::last_os_error());
        }
        let stop_read_fd = stop_fds[0];
        let stop_write_fd = stop_fds[1];

        let handle = match thread::Builder::new()
            .name("ridealong-evdev-monitor".to_string())
            .spawn(move || {
                let mut detector = DoubleEscDetector::default();
                let mut pollfds: Vec<libc::pollfd> = Vec::with_capacity(files.len() + 1);
                let mut buffer = [0u8; std::mem::size_of::<InputEvent>() * 64];
                loop {
                    pollfds.clear();
                    pollfds.push(libc::pollfd {
                        fd: stop_read_fd,
                        events: libc::POLLIN,
                        revents: 0,
                    });
                    for file in &files {
                        pollfds.push(libc::pollfd {
                            fd: file.as_raw_fd(),
                            events: libc::POLLIN,
                            revents: 0,
                        });
                    }
                    let ready = unsafe {
                        libc::poll(pollfds.as_mut_ptr(), pollfds.len() as libc::nfds_t, -1)
                    };
                    if ready < 0 {
                        let error = io::Error::last_os_error();
                        if error.kind() == io::ErrorKind::Interrupted {
                            continue;
                        }
                        break;
                    }
                    if pollfds[0].revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0 {
                        break;
                    }
                    for (index, file) in files.iter().enumerate() {
                        let revents = pollfds[index + 1].revents;
                        if revents & (libc::POLLIN | libc::POLLERR | libc::POLLHUP) == 0 {
                            continue;
                        }
                        loop {
                            match (&*file).read(&mut buffer) {
                                Ok(0) => break,
                                Ok(count) => {
                                    let size = std::mem::size_of::<InputEvent>();
                                    let mut offset = 0usize;
                                    while offset + size <= count {
                                        let mut raw = [0u8; std::mem::size_of::<InputEvent>()];
                                        raw.copy_from_slice(&buffer[offset..offset + size]);
                                        let event = InputEvent::from_bytes(&raw);
                                        let now = Instant::now();
                                        process_event(
                                            &event,
                                            &mut detector,
                                            now,
                                            &panic,
                                            &sessions,
                                            &on_release,
                                        );
                                        offset += size;
                                    }
                                }
                                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                                Err(_) => break,
                            }
                        }
                    }
                }
                unsafe {
                    libc::close(stop_read_fd);
                }
                // `files` is dropped here, closing all evdev descriptors.
            }) {
            Ok(handle) => handle,
            Err(error) => {
                unsafe {
                    libc::close(stop_read_fd);
                    libc::close(stop_write_fd);
                }
                return Err(error);
            }
        };

        Ok(Self {
            stop_write_fd,
            handle: Some(handle),
            devices: opened_paths,
        })
    }

    pub fn devices(&self) -> &[PathBuf] {
        &self.devices
    }

    pub fn stop(mut self) {
        self.stop_inner();
    }

    fn stop_inner(&mut self) {
        if self.stop_write_fd >= 0 {
            let byte: u8 = 1;
            unsafe {
                libc::write(
                    self.stop_write_fd,
                    &byte as *const u8 as *const libc::c_void,
                    1,
                );
            }
            let fd = self.stop_write_fd;
            self.stop_write_fd = -1;
            unsafe {
                libc::close(fd);
            }
        }
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for EvdevMonitor {
    fn drop(&mut self) {
        self.stop_inner();
    }
}

/// Filter existing evdev event names against the sysfs filter. Useful for
/// diagnostics and tests.
pub fn physical_event_names(
    dev_input_root: &Path,
    sysfs_root: &Path,
    own_uinput_sysname: Option<&str>,
) -> Vec<String> {
    let mut names: Vec<String> = discover_physical_event_devices(
        dev_input_root,
        sysfs_root,
        own_uinput_sysname,
    )
    .into_iter()
    .filter_map(|path| {
        path.file_name()
            .map(|name| name.to_string_lossy().to_string())
    })
    .collect::<HashSet<_>>()
    .into_iter()
    .collect();
    names.sort();
    names
}
