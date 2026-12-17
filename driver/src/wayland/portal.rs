#![allow(dead_code)]

use std::collections::HashMap;
use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::os::fd::OwnedFd;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde::Serialize;
use zbus::blocking::connection::Builder as ConnectionBuilder;
use zbus::blocking::{Connection, MessageIterator};
use zbus::message::Type as MessageType;
use zbus::zvariant::{Fd, OwnedObjectPath, OwnedValue, Value};
use zbus::MatchRule;

pub const PORTAL_BUS: &str = "org.freedesktop.portal.Desktop";
pub const PORTAL_PATH: &str = "/org/freedesktop/portal/desktop";
pub const SCREENCAST_IFACE: &str = "org.freedesktop.portal.ScreenCast";
pub const REMOTE_DESKTOP_IFACE: &str = "org.freedesktop.portal.RemoteDesktop";
pub const REQUEST_IFACE: &str = "org.freedesktop.portal.Request";
pub const SESSION_IFACE: &str = "org.freedesktop.portal.Session";
pub const PROPS_IFACE: &str = "org.freedesktop.DBus.Properties";

pub const DEVICE_KEYBOARD: u32 = 1;
pub const DEVICE_POINTER: u32 = 2;
pub const DEVICE_TOUCHSCREEN: u32 = 4;

pub const SOURCE_MONITOR: u32 = 1;
pub const SOURCE_WINDOW: u32 = 2;
pub const SOURCE_VIRTUAL: u32 = 4;

pub const CURSOR_HIDDEN: u32 = 1;
pub const CURSOR_EMBEDDED: u32 = 2;
pub const CURSOR_METADATA: u32 = 4;

pub const PERSIST_NONE: u32 = 0;
pub const PERSIST_TRANSIENT: u32 = 1;
pub const PERSIST_PERSISTENT: u32 = 2;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PortalError {
    Unavailable(String),
    PermissionDenied(String),
    Protocol(String),
    Io(String),
}

impl PortalError {
    pub fn machine_code(&self) -> &'static str {
        match self {
            PortalError::Unavailable(_) => "portal_unavailable",
            PortalError::PermissionDenied(_) => "permission_denied",
            PortalError::Protocol(_) => "portal_error",
            PortalError::Io(_) => "internal_error",
        }
    }

    pub fn message(&self) -> &str {
        match self {
            PortalError::Unavailable(message)
            | PortalError::PermissionDenied(message)
            | PortalError::Protocol(message)
            | PortalError::Io(message) => message,
        }
    }
}

impl fmt::Display for PortalError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.message())
    }
}

impl std::error::Error for PortalError {}

fn map_zbus_error(error: zbus::Error) -> PortalError {
    let text = error.to_string();
    let lower = text.to_ascii_lowercase();
    if lower.contains("denied")
        || lower.contains("not allowed")
        || lower.contains("permission")
        || lower.contains("cancel")
    {
        return PortalError::PermissionDenied(format!(
            "portal permission denied or dismissed: {text}"
        ));
    }
    match error {
        zbus::Error::MethodError(ref name, ref detail, _) => {
            let name_text = name.to_string();
            let lower_name = name_text.to_ascii_lowercase();
            if lower_name.contains("denied")
                || lower_name.contains("notallowed")
                || lower_name.contains("permission")
                || lower_name.contains("cancel")
            {
                PortalError::PermissionDenied(format!(
                    "portal permission denied or dismissed: {name_text} {}",
                    detail.as_deref().unwrap_or("")
                ))
            } else if lower_name.contains("unknownservice")
                || lower_name.contains("servicenotfound")
                || lower_name.contains("namehasnoowner")
            {
                PortalError::Unavailable(format!(
                    "xdg-desktop-portal is unavailable on the session D-Bus: {text}"
                ))
            } else {
                PortalError::Protocol(format!("portal D-Bus error: {text}"))
            }
        }
        zbus::Error::Connection(_, _) | zbus::Error::InputOutput(_) | zbus::Error::Address(_) => {
            PortalError::Unavailable(format!(
                "cannot reach the session D-Bus / xdg-desktop-portal: {text}"
            ))
        }
        other => PortalError::Protocol(format!("portal call failed: {other}")),
    }
}

fn connect_session(timeout_ms: u64) -> Result<Connection, PortalError> {
    ConnectionBuilder::session()
        .map_err(|error| {
            PortalError::Unavailable(format!(
                "cannot connect to the user session D-Bus: {error}"
            ))
        })?
        .method_timeout(Duration::from_millis(timeout_ms))
        .build()
        .map_err(|error| {
            PortalError::Unavailable(format!(
                "cannot connect to the user session D-Bus: {error}"
            ))
        })
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PortalProbe {
    pub available: bool,
    pub screen_cast: bool,
    pub remote_desktop: bool,
    pub screen_cast_version: u32,
    pub remote_desktop_version: u32,
    pub connect_to_eis: bool,
    pub error: Option<String>,
}

fn portal_interface_version(conn: &Connection, interface: &str) -> Result<u32, String> {
    let reply = conn
        .call_method(
            Some(PORTAL_BUS),
            PORTAL_PATH,
            Some(PROPS_IFACE),
            "Get",
            &(interface.to_string(), "version".to_string()),
        )
        .map_err(|error| format!("{interface} version query failed: {error}"))?;
    let value: OwnedValue = reply
        .body()
        .deserialize()
        .map_err(|error| format!("{interface} version reply invalid: {error}"))?;
    u32::try_from(value).map_err(|error| format!("{interface} version type invalid: {error}"))
}

/// Probe whether the xdg-desktop-portal ScreenCast and RemoteDesktop interfaces
/// are reachable on the user's session bus.
pub fn probe_portal() -> PortalProbe {
    let conn = match connect_session(800) {
        Ok(conn) => conn,
        Err(error) => {
            return PortalProbe {
                available: false,
                screen_cast: false,
                remote_desktop: false,
                screen_cast_version: 0,
                remote_desktop_version: 0,
                connect_to_eis: false,
                error: Some(error.to_string()),
            }
        }
    };
    let mut errors = Vec::new();
    let screen_cast_version = match portal_interface_version(&conn, SCREENCAST_IFACE) {
        Ok(version) => version,
        Err(error) => {
            errors.push(error);
            0
        }
    };
    let remote_desktop_version = match portal_interface_version(&conn, REMOTE_DESKTOP_IFACE) {
        Ok(version) => version,
        Err(error) => {
            errors.push(error);
            0
        }
    };
    let screen_cast = screen_cast_version > 0;
    let remote_desktop = remote_desktop_version > 0;
    let available = screen_cast || remote_desktop;
    PortalProbe {
        available,
        screen_cast,
        remote_desktop,
        screen_cast_version,
        remote_desktop_version,
        connect_to_eis: remote_desktop && remote_desktop_version >= 2,
        error: if errors.is_empty() || available {
            None
        } else {
            Some(errors.join("; "))
        },
    }
}

#[derive(Debug, Clone)]
pub struct RestoreTokenStore {
    path: PathBuf,
}

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

impl RestoreTokenStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn load(&self) -> io::Result<Option<String>> {
        match fs::read_to_string(&self.path) {
            Ok(text) => {
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    Ok(None)
                } else {
                    Ok(Some(trimmed.to_string()))
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Atomically write the restore token with mode `0600` (temp file in the
    /// same directory, explicit permissions, fsync, rename).
    pub fn save(&self, token: &str) -> io::Result<()> {
        let parent = self
            .path
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
        fs::create_dir_all(&parent)?;
        let file_name = self
            .path
            .file_name()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "token path has no filename"))?;
        let counter = TEMP_COUNTER.fetch_add(1, Ordering::SeqCst);
        let temp_path = parent.join(format!(
            ".{}.tmp-{}-{}",
            file_name.to_string_lossy(),
            std::process::id(),
            counter
        ));

        let write_result = (|| -> io::Result<()> {
            let mut options = OpenOptions::new();
            options.write(true).create_new(true).mode(0o600);
            let mut file = options.open(&temp_path)?;
            file.write_all(token.as_bytes())?;
            file.write_all(b"\n")?;
            file.sync_all()?;
            fs::set_permissions(&temp_path, fs::Permissions::from_mode(0o600))?;
            Ok(())
        })();

        if let Err(error) = write_result {
            let _ = fs::remove_file(&temp_path);
            return Err(error);
        }

        if let Err(error) = fs::set_permissions(&temp_path, fs::Permissions::from_mode(0o600)) {
            let _ = fs::remove_file(&temp_path);
            return Err(error);
        }
        if let Err(error) = fs::rename(&temp_path, &self.path) {
            let _ = fs::remove_file(&temp_path);
            return Err(error);
        }
        if let Ok(directory) = fs::File::open(&parent) {
            let _ = directory.sync_all();
        }
        Ok(())
    }

    pub fn delete(&self) -> io::Result<()> {
        match fs::remove_file(&self.path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        }
    }
}

#[derive(Debug, Clone)]
pub struct PortalOptions {
    pub remote_desktop: bool,
    pub request_keyboard: bool,
    pub request_pointer: bool,
    pub request_touchscreen: bool,
    pub select_monitor: bool,
    pub cursor_mode: u32,
    pub persist_mode: u32,
    pub restore_token: Option<String>,
    pub parent_window: String,
}

impl Default for PortalOptions {
    fn default() -> Self {
        Self {
            remote_desktop: true,
            request_keyboard: true,
            request_pointer: true,
            request_touchscreen: false,
            select_monitor: true,
            cursor_mode: CURSOR_EMBEDDED,
            persist_mode: PERSIST_PERSISTENT,
            restore_token: None,
            parent_window: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct PortalStream {
    pub node_id: u32,
    pub properties: HashMap<String, OwnedValue>,
}

#[derive(Debug, Clone)]
pub struct PortalStartResult {
    pub streams: Vec<PortalStream>,
    pub restore_token: Option<String>,
    pub devices: u32,
    pub results: HashMap<String, OwnedValue>,
}

impl PortalStartResult {
    pub fn stream_node_ids(&self) -> Vec<u32> {
        self.streams.iter().map(|stream| stream.node_id).collect()
    }
}

fn extract_object_path(value: OwnedValue) -> Result<OwnedObjectPath, PortalError> {
    if let Ok(path) = OwnedObjectPath::try_from(value.try_clone().map_err(|error| {
        PortalError::Protocol(format!("cannot clone object path value: {error}"))
    })?) {
        return Ok(path);
    }
    if let Ok(text) = String::try_from(value) {
        return OwnedObjectPath::try_from(text.as_str()).map_err(|error| {
            PortalError::Protocol(format!("portal returned an invalid object path: {error}"))
        });
    }
    Err(PortalError::Protocol(
        "portal response missing a valid object path".to_string(),
    ))
}

fn extract_string(results: &HashMap<String, OwnedValue>, key: &str) -> Option<String> {
    let value = results.get(key)?.try_clone().ok()?;
    String::try_from(value).ok()
}

fn extract_u32(results: &HashMap<String, OwnedValue>, key: &str) -> Option<u32> {
    let value = results.get(key)?.try_clone().ok()?;
    u32::try_from(value).ok()
}

fn extract_streams(
    results: &HashMap<String, OwnedValue>,
) -> Result<Vec<PortalStream>, PortalError> {
    let Some(value) = results.get("streams") else {
        return Ok(Vec::new());
    };
    let value = value
        .try_clone()
        .map_err(|error| PortalError::Protocol(format!("cannot clone streams value: {error}")))?;
    let pairs: Vec<(u32, HashMap<String, OwnedValue>)> = value.try_into().map_err(|error| {
        PortalError::Protocol(format!("portal streams response has unexpected type: {error}"))
    })?;
    Ok(pairs
        .into_iter()
        .map(|(node_id, properties)| PortalStream {
            node_id,
            properties,
        })
        .collect())
}

fn wait_portal_request<F>(
    conn: &Connection,
    call: F,
) -> Result<HashMap<String, OwnedValue>, PortalError>
where
    F: FnOnce() -> Result<zbus::Message, zbus::Error>,
{
    let rule = MatchRule::builder()
        .msg_type(MessageType::Signal)
        .interface(REQUEST_IFACE)
        .map_err(|error| PortalError::Protocol(format!("invalid portal match rule: {error}")))?
        .member("Response")
        .map_err(|error| PortalError::Protocol(format!("invalid portal match rule: {error}")))?
        .build();
    let mut iterator = MessageIterator::for_match_rule(rule, conn, Some(128)).map_err(|error| {
        PortalError::Protocol(format!("cannot subscribe to portal Response signals: {error}"))
    })?;
    let reply = call().map_err(map_zbus_error)?;
    let request_handle: OwnedObjectPath = reply.body().deserialize().map_err(|error| {
        PortalError::Protocol(format!("portal request handle reply invalid: {error}"))
    })?;
    let target_path = request_handle.to_string();

    loop {
        let message = match iterator.next() {
            Some(Ok(message)) => message,
            Some(Err(error)) => return Err(map_zbus_error(error)),
            None => {
                return Err(PortalError::Protocol(
                    "portal response signal stream ended before Response".to_string(),
                ))
            }
        };
        let header = message.header();
        let Some(path) = header.path() else {
            continue;
        };
        if path.as_str() != target_path {
            continue;
        }
        let (response_code, results): (u32, HashMap<String, OwnedValue>) =
            message.body().deserialize().map_err(|error| {
                PortalError::Protocol(format!("portal Response body invalid: {error}"))
            })?;
        match response_code {
            0 => return Ok(results),
            1 => {
                return Err(PortalError::PermissionDenied(
                    "portal prompt was denied or dismissed by the user".to_string(),
                ))
            }
            other => {
                let detail = extract_string(&results, "error")
                    .or_else(|| extract_string(&results, "message"))
                    .unwrap_or_default();
                return Err(PortalError::Protocol(format!(
                    "portal request failed with response code {other}: {detail}"
                )));
            }
        }
    }
}

/// Stateful xdg-desktop-portal combined ScreenCast + RemoteDesktop session.
/// Every request token is unique; dropping or closing tears down the session.
pub struct PortalSession {
    conn: Connection,
    session_handle: OwnedObjectPath,
    request_counter: u64,
    remote_desktop_session: bool,
    started: bool,
    closed: bool,
    start_result: Option<PortalStartResult>,
}

impl PortalSession {
    /// Connect to the session bus and run `CreateSession` only. Callers that
    /// want the whole handshake can use `open`.
    pub fn create(options: &PortalOptions) -> Result<Self, PortalError> {
        let conn = connect_session(10_000)?;
        Self::create_with_connection(conn, options)
    }

    pub fn create_with_connection(
        conn: Connection,
        options: &PortalOptions,
    ) -> Result<Self, PortalError> {
        let mut helper = Self {
            conn,
            session_handle: OwnedObjectPath::try_from("/org/freedesktop/portal/desktop/session/placeholder")
                .map_err(|error| PortalError::Protocol(format!("invalid placeholder path: {error}")))?,
            request_counter: 0,
            remote_desktop_session: options.remote_desktop,
            started: false,
            closed: false,
            start_result: None,
        };

        let handle_token = helper.next_token("create");
        let session_token = helper.next_token("session");
        let mut portal_options: HashMap<String, Value> = HashMap::new();
        portal_options.insert("handle_token".to_string(), Value::from(handle_token));
        portal_options.insert(
            "session_handle_token".to_string(),
            Value::from(session_token),
        );
        let interface = if options.remote_desktop {
            REMOTE_DESKTOP_IFACE
        } else {
            SCREENCAST_IFACE
        };
        let conn_ref = &helper.conn;
        let results = wait_portal_request(conn_ref, || {
            conn_ref.call_method(
                Some(PORTAL_BUS),
                PORTAL_PATH,
                Some(interface),
                "CreateSession",
                &portal_options,
            )
        })?;
        let session_value = results.get("session_handle").cloned().ok_or_else(|| {
            PortalError::Protocol("CreateSession response omitted session_handle".to_string())
        })?;
        let session_handle = extract_object_path(session_value)?;
        helper.session_handle = session_handle;
        Ok(helper)
    }

    /// Connect and perform CreateSession + SelectDevices + SelectSources + Start.
    pub fn open(options: &PortalOptions) -> Result<Self, PortalError> {
        let mut session = Self::create(options)?;
        if options.remote_desktop {
            let mut device_types = 0u32;
            if options.request_keyboard {
                device_types |= DEVICE_KEYBOARD;
            }
            if options.request_pointer {
                device_types |= DEVICE_POINTER;
            }
            if options.request_touchscreen {
                device_types |= DEVICE_TOUCHSCREEN;
            }
            if device_types == 0 {
                device_types = DEVICE_KEYBOARD | DEVICE_POINTER;
            }
            session.select_devices(
                device_types,
                options.restore_token.as_deref(),
                options.persist_mode,
            )?;
        }
        let source_type = if options.select_monitor {
            SOURCE_MONITOR
        } else {
            SOURCE_WINDOW
        };
        session.select_sources(source_type, options.cursor_mode)?;
        session.start(&options.parent_window)?;
        Ok(session)
    }

    fn next_token(&mut self, prefix: &str) -> String {
        self.request_counter = self.request_counter.wrapping_add(1);
        format!(
            "ridealong_{}_{}_{}",
            prefix,
            std::process::id(),
            self.request_counter
        )
    }

    pub fn session_handle(&self) -> &str {
        self.session_handle.as_str()
    }

    pub fn is_started(&self) -> bool {
        self.started
    }

    pub fn start_result(&self) -> Option<&PortalStartResult> {
        self.start_result.as_ref()
    }

    pub fn select_devices(
        &mut self,
        types: u32,
        restore_token: Option<&str>,
        persist_mode: u32,
    ) -> Result<(), PortalError> {
        let handle_token = self.next_token("devices");
        let mut options: HashMap<String, Value> = HashMap::new();
        options.insert("handle_token".to_string(), Value::from(handle_token));
        options.insert("types".to_string(), Value::from(types));
        if let Some(token) = restore_token.filter(|token| !token.is_empty()) {
            options.insert("restore_token".to_string(), Value::from(token.to_string()));
        }
        if persist_mode > 0 {
            options.insert("persist_mode".to_string(), Value::from(persist_mode));
        }
        let results = {
            let conn = &self.conn;
            let session_handle = &self.session_handle;
            wait_portal_request(conn, || {
                conn.call_method(
                    Some(PORTAL_BUS),
                    PORTAL_PATH,
                    Some(REMOTE_DESKTOP_IFACE),
                    "SelectDevices",
                    &(session_handle, &options),
                )
            })
        };
        match results {
            Ok(_) => Ok(()),
            Err(error) => {
                self.close();
                Err(error)
            }
        }
    }

    pub fn select_sources(
        &mut self,
        source_type: u32,
        cursor_mode: u32,
    ) -> Result<(), PortalError> {
        let handle_token = self.next_token("sources");
        let mut options: HashMap<String, Value> = HashMap::new();
        options.insert("handle_token".to_string(), Value::from(handle_token));
        options.insert("types".to_string(), Value::from(source_type));
        options.insert("multiple".to_string(), Value::from(false));
        options.insert("cursor_mode".to_string(), Value::from(cursor_mode));
        let results = {
            let conn = &self.conn;
            let session_handle = &self.session_handle;
            wait_portal_request(conn, || {
                conn.call_method(
                    Some(PORTAL_BUS),
                    PORTAL_PATH,
                    Some(SCREENCAST_IFACE),
                    "SelectSources",
                    &(session_handle, &options),
                )
            })
        };
        match results {
            Ok(_) => Ok(()),
            Err(error) => {
                self.close();
                Err(error)
            }
        }
    }

    pub fn start(&mut self, parent_window: &str) -> Result<&PortalStartResult, PortalError> {
        let handle_token = self.next_token("start");
        let mut options: HashMap<String, Value> = HashMap::new();
        options.insert("handle_token".to_string(), Value::from(handle_token));
        let interface = if self.remote_desktop_session {
            REMOTE_DESKTOP_IFACE
        } else {
            SCREENCAST_IFACE
        };
        let results = {
            let conn = &self.conn;
            let session_handle = &self.session_handle;
            let parent_window = parent_window.to_string();
            wait_portal_request(conn, || {
                conn.call_method(
                    Some(PORTAL_BUS),
                    PORTAL_PATH,
                    Some(interface),
                    "Start",
                    &(session_handle, parent_window, &options),
                )
            })
        };
        match results {
            Ok(results) => {
                let streams = match extract_streams(&results) {
                    Ok(streams) => streams,
                    Err(error) => {
                        self.close();
                        return Err(error);
                    }
                };
                let restore_token = extract_string(&results, "restore_token");
                let devices = extract_u32(&results, "devices").unwrap_or(0);
                self.started = true;
                self.start_result = Some(PortalStartResult {
                    streams,
                    restore_token,
                    devices,
                    results,
                });
                Ok(self.start_result.as_ref().expect("start_result just set"))
            }
            Err(error) => {
                self.close();
                Err(error)
            }
        }
    }

    pub fn open_pipewire_remote(&mut self) -> Result<OwnedFd, PortalError> {
        let options: HashMap<String, Value> = HashMap::new();
        let reply = self
            .conn
            .call_method(
                Some(PORTAL_BUS),
                PORTAL_PATH,
                Some(SCREENCAST_IFACE),
                "OpenPipeWireRemote",
                &(&self.session_handle, &options),
            )
            .map_err(map_zbus_error)?;
        let body = reply.body();
        let fd: Fd<'_> = body.deserialize().map_err(|error| {
            PortalError::Protocol(format!("OpenPipeWireRemote reply invalid: {error}"))
        })?;
        OwnedFd::try_from(fd).map_err(|error| {
            PortalError::Protocol(format!("OpenPipeWireRemote returned invalid fd: {error}"))
        })
    }

    pub fn connect_to_eis(&mut self) -> Result<OwnedFd, PortalError> {
        let options: HashMap<String, Value> = HashMap::new();
        let reply = self
            .conn
            .call_method(
                Some(PORTAL_BUS),
                PORTAL_PATH,
                Some(REMOTE_DESKTOP_IFACE),
                "ConnectToEIS",
                &(&self.session_handle, &options),
            )
            .map_err(map_zbus_error)?;
        let body = reply.body();
        let fd: Fd<'_> = body.deserialize().map_err(|error| {
            PortalError::Protocol(format!("ConnectToEIS reply invalid: {error}"))
        })?;
        OwnedFd::try_from(fd).map_err(|error| {
            PortalError::Protocol(format!("ConnectToEIS returned invalid fd: {error}"))
        })
    }

    pub fn notify_pointer_motion(&self, dx: f64, dy: f64) -> Result<(), PortalError> {
        let options: HashMap<String, Value> = HashMap::new();
        self.conn
            .call_method(
                Some(PORTAL_BUS),
                PORTAL_PATH,
                Some(REMOTE_DESKTOP_IFACE),
                "NotifyPointerMotion",
                &(&self.session_handle, &options, dx, dy),
            )
            .map_err(map_zbus_error)?;
        Ok(())
    }

    pub fn notify_pointer_motion_absolute(
        &self,
        stream: u32,
        x: f64,
        y: f64,
    ) -> Result<(), PortalError> {
        let options: HashMap<String, Value> = HashMap::new();
        self.conn
            .call_method(
                Some(PORTAL_BUS),
                PORTAL_PATH,
                Some(REMOTE_DESKTOP_IFACE),
                "NotifyPointerMotionAbsolute",
                &(&self.session_handle, &options, stream, x, y),
            )
            .map_err(map_zbus_error)?;
        Ok(())
    }

    pub fn notify_pointer_button(&self, button: i32, state: u32) -> Result<(), PortalError> {
        let options: HashMap<String, Value> = HashMap::new();
        self.conn
            .call_method(
                Some(PORTAL_BUS),
                PORTAL_PATH,
                Some(REMOTE_DESKTOP_IFACE),
                "NotifyPointerButton",
                &(&self.session_handle, &options, button, state),
            )
            .map_err(map_zbus_error)?;
        Ok(())
    }

    pub fn notify_pointer_axis(
        &self,
        dx: f64,
        dy: f64,
        finish: bool,
    ) -> Result<(), PortalError> {
        let mut options: HashMap<String, Value> = HashMap::new();
        options.insert("finish".to_string(), Value::from(finish));
        self.conn
            .call_method(
                Some(PORTAL_BUS),
                PORTAL_PATH,
                Some(REMOTE_DESKTOP_IFACE),
                "NotifyPointerAxis",
                &(&self.session_handle, &options, dx, dy),
            )
            .map_err(map_zbus_error)?;
        Ok(())
    }

    pub fn notify_pointer_axis_discrete(
        &self,
        axis: u32,
        steps: i32,
    ) -> Result<(), PortalError> {
        let options: HashMap<String, Value> = HashMap::new();
        self.conn
            .call_method(
                Some(PORTAL_BUS),
                PORTAL_PATH,
                Some(REMOTE_DESKTOP_IFACE),
                "NotifyPointerAxisDiscrete",
                &(&self.session_handle, &options, axis, steps),
            )
            .map_err(map_zbus_error)?;
        Ok(())
    }

    pub fn notify_keyboard_keysym(&self, keysym: i32, state: u32) -> Result<(), PortalError> {
        let options: HashMap<String, Value> = HashMap::new();
        self.conn
            .call_method(
                Some(PORTAL_BUS),
                PORTAL_PATH,
                Some(REMOTE_DESKTOP_IFACE),
                "NotifyKeyboardKeysym",
                &(&self.session_handle, &options, keysym, state),
            )
            .map_err(map_zbus_error)?;
        Ok(())
    }

    pub fn notify_keyboard_keycode(&self, keycode: i32, state: u32) -> Result<(), PortalError> {
        let options: HashMap<String, Value> = HashMap::new();
        self.conn
            .call_method(
                Some(PORTAL_BUS),
                PORTAL_PATH,
                Some(REMOTE_DESKTOP_IFACE),
                "NotifyKeyboardKeycode",
                &(&self.session_handle, &options, keycode, state),
            )
            .map_err(map_zbus_error)?;
        Ok(())
    }

    pub fn close(&mut self) {
        if self.closed {
            return;
        }
        self.closed = true;
        let _ = self.conn.call_method(
            Some(PORTAL_BUS),
            self.session_handle.as_str(),
            Some(SESSION_IFACE),
            "Close",
            &(),
        );
    }
}

impl Drop for PortalSession {
    fn drop(&mut self) {
        self.close();
    }
}
