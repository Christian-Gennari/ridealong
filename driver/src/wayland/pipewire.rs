#![allow(dead_code)]

//! Minimal PipeWire video stream consumer for xdg-desktop-portal ScreenCast.
//!
//! The driver loads `libpipewire-0.3.so.0` with `dlopen` at runtime instead of
//! linking the library at build time. This keeps host builds and tests free of
//! PipeWire development headers while still using the real PipeWire client
//! stack (and the portal's OpenPipeWireRemote file descriptor) on a Wayland
//! session. SPA POD format parameters are encoded/decoded by hand.

use std::ffi::{c_char, c_int, c_void, CString};
use std::os::fd::{IntoRawFd, OwnedFd};
use std::sync::{Arc, Condvar, Mutex, Once, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const PW_VERSION_STREAM_EVENTS: u32 = 2;
const PW_STREAM_FLAG_AUTOCONNECT: u32 = 1 << 0;
const PW_STREAM_FLAG_MAP_BUFFERS: u32 = 1 << 2;
const PW_STREAM_FLAG_DONT_RECONNECT: u32 = 1 << 7;
const PW_STREAM_FLAG_ASYNC: u32 = 1 << 10;
const PW_DIRECTION_INPUT: u32 = 0;

const SPA_TYPE_ID: u32 = 3;
const SPA_TYPE_RECTANGLE: u32 = 10;
const SPA_TYPE_FRACTION: u32 = 11;
const SPA_TYPE_OBJECT: u32 = 15;
const SPA_TYPE_CHOICE: u32 = 19;
const SPA_TYPE_OBJECT_FORMAT: u32 = 0x0004_0003;
const SPA_PARAM_ENUM_FORMAT: u32 = 3;
const SPA_PARAM_FORMAT: u32 = 4;
const SPA_CHOICE_RANGE: u32 = 1;
const SPA_MEDIA_TYPE_VIDEO: u32 = 2;
const SPA_MEDIA_SUBTYPE_RAW: u32 = 1;
const SPA_FORMAT_MEDIA_TYPE: u32 = 1;
const SPA_FORMAT_MEDIA_SUBTYPE: u32 = 2;
const SPA_FORMAT_VIDEO_FORMAT: u32 = 0x0002_0001;
const SPA_FORMAT_VIDEO_SIZE: u32 = 0x0002_0003;
const SPA_FORMAT_VIDEO_FRAMERATE: u32 = 0x0002_0004;
const SPA_FORMAT_VIDEO_MAX_FRAMERATE: u32 = 0x0002_0005;
const SPA_VIDEO_FORMAT_BGRX: u32 = 8;
const SPA_VIDEO_FORMAT_BGRA: u32 = 12;

type PwInit = unsafe extern "C" fn(*mut c_int, *mut *mut *mut c_char);
type PwMainLoopNew = unsafe extern "C" fn(*const c_void) -> *mut c_void;
type PwMainLoopGetLoop = unsafe extern "C" fn(*mut c_void) -> *mut c_void;
type PwMainLoopRun = unsafe extern "C" fn(*mut c_void) -> c_int;
type PwMainLoopQuit = unsafe extern "C" fn(*mut c_void) -> c_int;
type PwMainLoopDestroy = unsafe extern "C" fn(*mut c_void);
type PwContextNew =
    unsafe extern "C" fn(*mut c_void, *mut c_void, usize) -> *mut c_void;
type PwContextDestroy = unsafe extern "C" fn(*mut c_void);
type PwContextConnectFd =
    unsafe extern "C" fn(*mut c_void, c_int, *mut c_void, usize) -> *mut c_void;
type PwPropertiesNewString = unsafe extern "C" fn(*const c_char) -> *mut c_void;
type PwStreamNew =
    unsafe extern "C" fn(*mut c_void, *const c_char, *mut c_void) -> *mut c_void;
type PwStreamAddListener = unsafe extern "C" fn(
    *mut c_void,
    *mut c_void,
    *const PwStreamEvents,
    *mut c_void,
);
type PwStreamConnect = unsafe extern "C" fn(
    *mut c_void,
    u32,
    u32,
    u32,
    *const *const SpaPod,
    u32,
) -> c_int;
type PwStreamDequeueBuffer = unsafe extern "C" fn(*mut c_void) -> *mut PwBuffer;
type PwStreamQueueBuffer = unsafe extern "C" fn(*mut c_void, *mut PwBuffer) -> c_int;
type PwStreamDestroy = unsafe extern "C" fn(*mut c_void);

struct PwApi {
    _handle: *mut c_void,
    main_loop_new: PwMainLoopNew,
    main_loop_get_loop: PwMainLoopGetLoop,
    main_loop_run: PwMainLoopRun,
    main_loop_quit: PwMainLoopQuit,
    main_loop_destroy: PwMainLoopDestroy,
    context_new: PwContextNew,
    context_destroy: PwContextDestroy,
    context_connect_fd: PwContextConnectFd,
    properties_new_string: PwPropertiesNewString,
    stream_new: PwStreamNew,
    stream_add_listener: PwStreamAddListener,
    stream_connect: PwStreamConnect,
    stream_dequeue_buffer: PwStreamDequeueBuffer,
    stream_queue_buffer: PwStreamQueueBuffer,
    stream_destroy: PwStreamDestroy,
}

// Function pointers are immutable after loading; the shared library handle is
// only used to close the library on process exit (never during runtime).
unsafe impl Send for PwApi {}
unsafe impl Sync for PwApi {}

impl Drop for PwApi {
    fn drop(&mut self) {
        if !self._handle.is_null() {
            unsafe {
                libc::dlclose(self._handle);
            }
        }
    }
}

static PW_INIT: Once = Once::new();
static PW_API: OnceLock<Result<PwApi, String>> = OnceLock::new();

unsafe fn load_symbol<T: Copy>(handle: *mut c_void, name: &str) -> Result<T, String> {
    let cname = CString::new(name).map_err(|error| error.to_string())?;
    let symbol = libc::dlsym(handle, cname.as_ptr());
    if symbol.is_null() {
        return Err(format!("libpipewire is missing symbol {name}"));
    }
    Ok(std::mem::transmute_copy(&symbol))
}

fn api() -> Result<&'static PwApi, String> {
    let result = PW_API.get_or_init(|| unsafe {
        let candidates = ["libpipewire-0.3.so.0", "libpipewire-0.3.so"];
        let mut handle = std::ptr::null_mut();
        for candidate in candidates {
            let name = CString::new(candidate).map_err(|error| error.to_string())?;
            handle = libc::dlopen(name.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL);
            if !handle.is_null() {
                break;
            }
        }
        if handle.is_null() {
            return Err(
                "libpipewire-0.3.so.0 is not installed; install PipeWire (libpipewire-0.3-0) for Wayland ScreenCast capture"
                    .to_string(),
            );
        }
        let init: PwInit = load_symbol(handle, "pw_init")?;
        let api = PwApi {
            _handle: handle,
            main_loop_new: load_symbol(handle, "pw_main_loop_new")?,
            main_loop_get_loop: load_symbol(handle, "pw_main_loop_get_loop")?,
            main_loop_run: load_symbol(handle, "pw_main_loop_run")?,
            main_loop_quit: load_symbol(handle, "pw_main_loop_quit")?,
            main_loop_destroy: load_symbol(handle, "pw_main_loop_destroy")?,
            context_new: load_symbol(handle, "pw_context_new")?,
            context_destroy: load_symbol(handle, "pw_context_destroy")?,
            context_connect_fd: load_symbol(handle, "pw_context_connect_fd")?,
            properties_new_string: load_symbol(handle, "pw_properties_new_string")?,
            stream_new: load_symbol(handle, "pw_stream_new")?,
            stream_add_listener: load_symbol(handle, "pw_stream_add_listener")?,
            stream_connect: load_symbol(handle, "pw_stream_connect")?,
            stream_dequeue_buffer: load_symbol(handle, "pw_stream_dequeue_buffer")?,
            stream_queue_buffer: load_symbol(handle, "pw_stream_queue_buffer")?,
            stream_destroy: load_symbol(handle, "pw_stream_destroy")?,
        };
        PW_INIT.call_once(|| {
            init(std::ptr::null_mut(), std::ptr::null_mut());
        });
        Ok(api)
    });
    result.as_ref().map_err(Clone::clone)
}

#[repr(C)]
#[derive(Clone, Copy)]
struct SpaPod {
    size: u32,
    type_: u32,
}

#[repr(C)]
struct SpaChunk {
    offset: u32,
    size: u32,
    stride: i32,
    flags: i32,
}

#[repr(C)]
struct SpaData {
    type_: u32,
    flags: u32,
    fd: i64,
    mapoffset: u32,
    maxsize: u32,
    data: *mut c_void,
    chunk: *mut SpaChunk,
}

#[repr(C)]
struct SpaBuffer {
    n_metas: u32,
    n_datas: u32,
    metas: *mut c_void,
    datas: *mut SpaData,
}

#[repr(C)]
struct PwBuffer {
    buffer: *mut SpaBuffer,
    user_data: *mut c_void,
    size: u64,
    requested: u64,
    time: u64,
}

#[repr(C)]
struct PwStreamEvents {
    version: u32,
    destroy: Option<unsafe extern "C" fn(*mut c_void)>,
    state_changed: Option<unsafe extern "C" fn(*mut c_void, i32, i32, *const c_char)>,
    control_info: Option<unsafe extern "C" fn(*mut c_void, u32, *const c_void)>,
    io_changed: Option<unsafe extern "C" fn(*mut c_void, u32, *mut c_void, u32)>,
    param_changed: Option<unsafe extern "C" fn(*mut c_void, u32, *const SpaPod)>,
    add_buffer: Option<unsafe extern "C" fn(*mut c_void, *mut PwBuffer)>,
    remove_buffer: Option<unsafe extern "C" fn(*mut c_void, *mut PwBuffer)>,
    process: Option<unsafe extern "C" fn(*mut c_void)>,
    drained: Option<unsafe extern "C" fn(*mut c_void)>,
    command: Option<unsafe extern "C" fn(*mut c_void, *const c_void)>,
    trigger_done: Option<unsafe extern "C" fn(*mut c_void)>,
}

#[repr(C)]
struct SpaHook {
    _opaque: [usize; 8],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameFormat {
    Bgrx,
    Bgra,
    Rgbx,
    Rgba,
}

impl FrameFormat {
    fn from_spa(value: u32) -> Option<Self> {
        match value {
            SPA_VIDEO_FORMAT_BGRX => Some(Self::Bgrx),
            SPA_VIDEO_FORMAT_BGRA => Some(Self::Bgra),
            7 => Some(Self::Rgbx),
            11 => Some(Self::Rgba),
            _ => None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct CapturedFrame {
    pub width: u32,
    pub height: u32,
    pub format: FrameFormat,
    pub bytes: Vec<u8>,
    pub timestamp_ms: u64,
    pub sequence: u64,
}

impl CapturedFrame {
    /// Convert the packed PipeWire frame to straight RGBA bytes.
    pub fn to_rgba(&self) -> Vec<u8> {
        let pixels = (self.width as usize) * (self.height as usize);
        let mut rgba = vec![0u8; pixels * 4];
        let bytes = &self.bytes;
        let (chunks, _) = bytes.as_chunks::<4>();
        match self.format {
            FrameFormat::Bgrx => {
                for (index, pixel) in chunks.iter().take(pixels).enumerate() {
                    let out = index * 4;
                    rgba[out] = pixel[2];
                    rgba[out + 1] = pixel[1];
                    rgba[out + 2] = pixel[0];
                    rgba[out + 3] = 255;
                }
            }
            FrameFormat::Bgra => {
                for (index, pixel) in chunks.iter().take(pixels).enumerate() {
                    let out = index * 4;
                    rgba[out] = pixel[2];
                    rgba[out + 1] = pixel[1];
                    rgba[out + 2] = pixel[0];
                    rgba[out + 3] = 255;
                }
            }
            FrameFormat::Rgbx => {
                for (index, pixel) in chunks.iter().take(pixels).enumerate() {
                    let out = index * 4;
                    rgba[out] = pixel[0];
                    rgba[out + 1] = pixel[1];
                    rgba[out + 2] = pixel[2];
                    rgba[out + 3] = 255;
                }
            }
            FrameFormat::Rgba => {
                rgba.copy_from_slice(&bytes[..pixels * 4]);
            }
        }
        rgba
    }
}

struct SharedState {
    frames: Mutex<FrameState>,
    condvar: Condvar,
}

struct FrameState {
    frame: Option<CapturedFrame>,
    format: Option<FrameFormat>,
    width: u32,
    height: u32,
    error: Option<String>,
    state: i32,
    sequence: u64,
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

fn align8(value: usize) -> usize {
    (value + 7) & !7
}

fn write_u32(bytes: &mut Vec<u8>, value: u32) {
    bytes.extend_from_slice(&value.to_le_bytes());
}

fn write_pod(size: u32, type_: u32, body: &[u8]) -> Vec<u8> {
    let mut pod = Vec::with_capacity(8 + body.len());
    write_u32(&mut pod, size);
    write_u32(&mut pod, type_);
    pod.extend_from_slice(body);
    pod
}

fn pod_id(value: u32) -> Vec<u8> {
    let mut body = Vec::with_capacity(4);
    write_u32(&mut body, value);
    write_pod(4, SPA_TYPE_ID, &body)
}

fn pod_rectangle(width: u32, height: u32) -> Vec<u8> {
    let mut body = Vec::with_capacity(8);
    write_u32(&mut body, width);
    write_u32(&mut body, height);
    write_pod(8, SPA_TYPE_RECTANGLE, &body)
}

fn pod_fraction(num: u32, denom: u32) -> Vec<u8> {
    let mut body = Vec::with_capacity(8);
    write_u32(&mut body, num);
    write_u32(&mut body, denom);
    write_pod(8, SPA_TYPE_FRACTION, &body)
}

fn pod_range_fraction(default: (u32, u32), min: (u32, u32), max: (u32, u32)) -> Vec<u8> {
    let mut body = Vec::new();
    write_u32(&mut body, SPA_CHOICE_RANGE);
    write_u32(&mut body, 0);
    // Child pod header: one Fraction value (8-byte body), then values.
    write_u32(&mut body, 8);
    write_u32(&mut body, SPA_TYPE_FRACTION);
    for (num, denom) in [default, min, max] {
        write_u32(&mut body, num);
        write_u32(&mut body, denom);
    }
    write_pod(body.len() as u32, SPA_TYPE_CHOICE, &body)
}

fn push_prop(object: &mut Vec<u8>, key: u32, value: &[u8]) {
    write_u32(object, key);
    write_u32(object, 0);
    object.extend_from_slice(value);
    let padded = align8(object.len());
    if padded > object.len() {
        object.resize(padded, 0);
    }
}

fn build_enum_format_pod(width: u32, height: u32) -> Vec<u8> {
    let mut pod = Vec::with_capacity(256);
    write_u32(&mut pod, 0); // size patched at the end
    write_u32(&mut pod, SPA_TYPE_OBJECT);
    write_u32(&mut pod, SPA_TYPE_OBJECT_FORMAT);
    write_u32(&mut pod, SPA_PARAM_ENUM_FORMAT);
    push_prop(
        &mut pod,
        SPA_FORMAT_MEDIA_TYPE,
        &pod_id(SPA_MEDIA_TYPE_VIDEO),
    );
    push_prop(
        &mut pod,
        SPA_FORMAT_MEDIA_SUBTYPE,
        &pod_id(SPA_MEDIA_SUBTYPE_RAW),
    );
    push_prop(
        &mut pod,
        SPA_FORMAT_VIDEO_FORMAT,
        &pod_id(SPA_VIDEO_FORMAT_BGRX),
    );
    push_prop(
        &mut pod,
        SPA_FORMAT_VIDEO_SIZE,
        &pod_rectangle(width.max(1), height.max(1)),
    );
    push_prop(
        &mut pod,
        SPA_FORMAT_VIDEO_FRAMERATE,
        &pod_fraction(0, 1),
    );
    push_prop(
        &mut pod,
        SPA_FORMAT_VIDEO_MAX_FRAMERATE,
        &pod_range_fraction((60, 1), (1, 1), (60, 1)),
    );
    let total = align8(pod.len());
    pod.resize(total, 0);
    let size = (pod.len() - 8) as u32;
    pod[..4].copy_from_slice(&size.to_le_bytes());
    pod
}

fn read_u32(bytes: &[u8], offset: usize) -> Option<u32> {
    let slice = bytes.get(offset..offset + 4)?;
    Some(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

/// Parse a SPA_TYPE_OBJECT_Format POD into (format, width, height).
pub fn parse_format_pod_bytes(bytes: &[u8]) -> Option<(FrameFormat, u32, u32)> {
    let size = read_u32(bytes, 0)? as usize;
    let type_ = read_u32(bytes, 4)?;
    if type_ != SPA_TYPE_OBJECT || bytes.len() < 8 + size {
        return None;
    }
    let object_type = read_u32(bytes, 8)?;
    if object_type != SPA_TYPE_OBJECT_FORMAT {
        return None;
    }
    let mut offset = 16usize;
    let end = 8 + size;
    let mut format = None;
    let mut width = 0u32;
    let mut height = 0u32;
    while offset + 16 <= end {
        let key = read_u32(bytes, offset)?;
        let value_type = read_u32(bytes, offset + 12)?;
        let value_size = read_u32(bytes, offset + 8)? as usize;
        let value_body = offset + 16;
        if value_body + value_size > end {
            break;
        }
        let (effective_body, effective_type) = if value_type == SPA_TYPE_CHOICE {
            // Choice body: type(4), flags(4), child pod header(8), values...
            (value_body + 16, read_u32(bytes, value_body + 12)?)
        } else {
            (value_body, value_type)
        };
        match key {
            SPA_FORMAT_VIDEO_FORMAT if effective_type == SPA_TYPE_ID => {
                if let Some(raw) = read_u32(bytes, effective_body) {
                    format = FrameFormat::from_spa(raw);
                }
            }
            SPA_FORMAT_VIDEO_SIZE if effective_type == SPA_TYPE_RECTANGLE => {
                if let (Some(w), Some(h)) = (
                    read_u32(bytes, effective_body),
                    read_u32(bytes, effective_body + 4),
                ) {
                    width = w;
                    height = h;
                }
            }
            _ => {}
        }
        offset += align8(16 + value_size);
    }
    Some((format?, width, height))
}

unsafe fn parse_format_pointer(param: *const SpaPod) -> Option<(FrameFormat, u32, u32)> {
    if param.is_null() {
        return None;
    }
    let size = (*param).size as usize;
    if size > 64 * 1024 {
        return None;
    }
    let slice = std::slice::from_raw_parts(param as *const u8, 8 + size);
    parse_format_pod_bytes(slice)
}

unsafe extern "C" fn on_state_changed(
    data: *mut c_void,
    _old: i32,
    state: i32,
    error: *const c_char,
) {
    let capture = &*(data as *const CaptureCallback);
    let shared = &*capture.shared;
    let mut frames = shared.frames.lock().unwrap_or_else(|p| p.into_inner());
    frames.state = state;
    if state == -1 || !error.is_null() {
        let text = if error.is_null() {
            "PipeWire stream error".to_string()
        } else {
            std::ffi::CStr::from_ptr(error)
                .to_string_lossy()
                .to_string()
        };
        frames.error = Some(text);
        shared.condvar.notify_all();
    }
}

unsafe extern "C" fn on_param_changed(
    data: *mut c_void,
    id: u32,
    param: *const SpaPod,
) {
    if id != SPA_PARAM_FORMAT {
        return;
    }
    let capture = &*(data as *const CaptureCallback);
    let shared = &*capture.shared;
    if let Some((format, width, height)) = parse_format_pointer(param) {
        let mut frames = shared.frames.lock().unwrap_or_else(|p| p.into_inner());
        frames.format = Some(format);
        if width > 0 && height > 0 {
            frames.width = width;
            frames.height = height;
        }
        shared.condvar.notify_all();
    }
}

unsafe extern "C" fn on_process(data: *mut c_void) {
    let capture = &*(data as *const CaptureCallback);
    let shared = &*capture.shared;
    let api = match api() {
        Ok(api) => api,
        Err(_) => return,
    };
    let buffer = (api.stream_dequeue_buffer)(capture.stream);
    if buffer.is_null() {
        return;
    }
    let pw_buffer = &*buffer;
    if !pw_buffer.buffer.is_null() && (*pw_buffer.buffer).n_datas > 0 {
        let datas = (*pw_buffer.buffer).datas;
        if !datas.is_null() {
            let data = &*datas;
            if !data.data.is_null() && !data.chunk.is_null() {
                let chunk = &*data.chunk;
                let offset = chunk.offset as usize;
                let size = chunk.size as usize;
                let stride = chunk.stride;
                let (width, height, format) = {
                    let frames = shared.frames.lock().unwrap_or_else(|p| p.into_inner());
                    (frames.width, frames.height, frames.format)
                };
                if let Some(format) = format {
                    if width > 0
                        && height > 0
                        && stride > 0
                        && stride as usize >= width as usize * 4
                        && offset + size <= data.maxsize as usize
                        && size >= (height as usize - 1) * stride as usize + width as usize * 4
                    {
                        let source =
                            std::slice::from_raw_parts(data.data as *const u8, data.maxsize as usize);
                        let row_bytes = width as usize * 4;
                        let mut bytes = vec![0u8; row_bytes * height as usize];
                        for row in 0..height as usize {
                            let start = offset + row * stride as usize;
                            bytes[row * row_bytes..(row + 1) * row_bytes]
                                .copy_from_slice(&source[start..start + row_bytes]);
                        }
                        let mut frames = shared.frames.lock().unwrap_or_else(|p| p.into_inner());
                        frames.sequence = frames.sequence.wrapping_add(1);
                        let sequence = frames.sequence;
                        frames.frame = Some(CapturedFrame {
                            width,
                            height,
                            format,
                            bytes,
                            timestamp_ms: now_millis(),
                            sequence,
                        });
                        shared.condvar.notify_all();
                    }
                }
            }
        }
    }
    let _ = (api.stream_queue_buffer)(capture.stream, buffer);
}

struct CaptureCallback {
    shared: Arc<SharedState>,
    stream: *mut c_void,
}

unsafe impl Send for CaptureCallback {}
unsafe impl Sync for CaptureCallback {}

pub struct PipeWireCapture {
    shared: Arc<SharedState>,
    callback: Arc<CaptureCallback>,
    api: &'static PwApi,
    main_loop: *mut c_void,
    context: *mut c_void,
    stream: *mut c_void,
    events: Box<PwStreamEvents>,
    listener: Box<SpaHook>,
    loop_thread: Option<JoinHandle<()>>,
    closed: bool,
}

unsafe impl Send for PipeWireCapture {}

impl PipeWireCapture {
    pub fn new(
        fd: OwnedFd,
        node_id: u32,
        width: u32,
        height: u32,
        wait_timeout: Duration,
    ) -> Result<Self, String> {
        let api = api()?;
        let raw_fd = fd.into_raw_fd();
        let main_loop = unsafe { (api.main_loop_new)(std::ptr::null()) };
        if main_loop.is_null() {
            unsafe { libc::close(raw_fd) };
            return Err("failed to create PipeWire main loop".to_string());
        }
        let loop_ptr = unsafe { (api.main_loop_get_loop)(main_loop) };
        let context = unsafe { (api.context_new)(loop_ptr, std::ptr::null_mut(), 0) };
        if context.is_null() {
            unsafe {
                libc::close(raw_fd);
                (api.main_loop_destroy)(main_loop);
            }
            return Err("failed to create PipeWire context".to_string());
        }
        let core = unsafe { (api.context_connect_fd)(context, raw_fd, std::ptr::null_mut(), 0) };
        if core.is_null() {
            let error = std::io::Error::last_os_error();
            unsafe {
                // pw_context_connect_fd closes the fd on error in some paths;
                // avoid a double close by not closing raw_fd here.
                (api.context_destroy)(context);
                (api.main_loop_destroy)(main_loop);
            }
            return Err(format!("failed to connect to PipeWire remote fd: {error}"));
        }
        let props = CString::new(
            "media.type=Video media.category=Capture media.role=Screen stream.capture.sink=false",
        )
        .map_err(|error| error.to_string())?;
        let properties = unsafe { (api.properties_new_string)(props.as_ptr()) };
        if properties.is_null() {
            unsafe {
                (api.context_destroy)(context);
                (api.main_loop_destroy)(main_loop);
            }
            return Err("failed to allocate PipeWire properties".to_string());
        }
        let name = CString::new("ridealong-capture").map_err(|error| error.to_string())?;
        let stream = unsafe { (api.stream_new)(core, name.as_ptr(), properties) };
        if stream.is_null() {
            unsafe {
                (api.context_destroy)(context);
                (api.main_loop_destroy)(main_loop);
            }
            return Err("failed to create PipeWire stream".to_string());
        }
        let shared = Arc::new(SharedState {
            frames: Mutex::new(FrameState {
                frame: None,
                format: None,
                width,
                height,
                error: None,
                state: 0,
                sequence: 0,
            }),
            condvar: Condvar::new(),
        });
        let callback = Arc::new(CaptureCallback {
            shared: Arc::clone(&shared),
            stream,
        });
        let events = Box::new(PwStreamEvents {
            version: PW_VERSION_STREAM_EVENTS,
            destroy: None,
            state_changed: Some(on_state_changed),
            control_info: None,
            io_changed: None,
            param_changed: Some(on_param_changed),
            add_buffer: None,
            remove_buffer: None,
            process: Some(on_process),
            drained: None,
            command: None,
            trigger_done: None,
        });
        let mut listener = Box::new(SpaHook {
            _opaque: [0usize; 8],
        });
        unsafe {
            (api.stream_add_listener)(
                stream,
                listener.as_mut() as *mut SpaHook as *mut c_void,
                events.as_ref(),
                Arc::as_ptr(&callback) as *mut c_void,
            );
        }
        let pod = build_enum_format_pod(width.max(1), height.max(1));
        let pod_ref = pod.as_ptr() as *const SpaPod;
        let params = [pod_ref];
        let flags = PW_STREAM_FLAG_AUTOCONNECT
            | PW_STREAM_FLAG_MAP_BUFFERS
            | PW_STREAM_FLAG_ASYNC
            | PW_STREAM_FLAG_DONT_RECONNECT;
        let result = unsafe {
            (api.stream_connect)(
                stream,
                PW_DIRECTION_INPUT,
                node_id,
                flags,
                params.as_ptr(),
                params.len() as u32,
            )
        };
        if result < 0 {
            let error = std::io::Error::from_raw_os_error(-result);
            unsafe {
                (api.stream_destroy)(stream);
                (api.context_destroy)(context);
                (api.main_loop_destroy)(main_loop);
            }
            return Err(format!("PipeWire stream connect failed: {error}"));
        }
        let loop_addr = main_loop as usize;
        let loop_thread = thread::Builder::new()
            .name("ridealong-pipewire".to_string())
            .spawn(move || unsafe {
                let loop_ptr = loop_addr as *mut c_void;
                (api.main_loop_run)(loop_ptr);
            })
            .map_err(|error| {
                unsafe {
                    (api.stream_destroy)(stream);
                    (api.context_destroy)(context);
                    (api.main_loop_destroy)(main_loop);
                }
                error.to_string()
            })?;
        let mut capture = Self {
            shared,
            callback,
            api,
            main_loop,
            context,
            stream,
            events,
            listener,
            loop_thread: Some(loop_thread),
            closed: false,
        };
        // Wait for the initial frame / format negotiation or an error.
        let mut frames = capture
            .shared
            .frames
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let deadline = std::time::Instant::now() + wait_timeout;
        loop {
            if frames.frame.is_some() {
                break;
            }
            if let Some(error) = frames.error.clone() {
                drop(frames);
                capture.close();
                return Err(format!("PipeWire stream failed: {error}"));
            }
            let now = std::time::Instant::now();
            if now >= deadline {
                let state = frames.state;
                let error = frames.error.clone();
                drop(frames);
                capture.close();
                return Err(format!(
                    "timed out waiting for the first ScreenCast frame (PipeWire state {state}{})",
                    error
                        .map(|value| format!(", {value}"))
                        .unwrap_or_default()
                ));
            }
            let wait = deadline.saturating_duration_since(now);
            let (guard, _) = capture
                .shared
                .condvar
                .wait_timeout(frames, wait)
                .unwrap_or_else(|p| p.into_inner());
            frames = guard;
        }
        drop(frames);
        Ok(capture)
    }

    pub fn frame(&self) -> Option<CapturedFrame> {
        let frames = self.shared.frames.lock().unwrap_or_else(|p| p.into_inner());
        frames.frame.clone()
    }

    pub fn wait_for_frame_after(
        &self,
        after_timestamp_ms: u64,
        timeout: Duration,
    ) -> Option<CapturedFrame> {
        let mut frames = self.shared.frames.lock().unwrap_or_else(|p| p.into_inner());
        let deadline = std::time::Instant::now() + timeout;
        loop {
            if let Some(frame) = frames.frame.as_ref() {
                if frame.timestamp_ms > after_timestamp_ms {
                    return Some(frame.clone());
                }
            }
            let now = std::time::Instant::now();
            if now >= deadline {
                return frames.frame.clone();
            }
            let wait = deadline.saturating_duration_since(now);
            let (guard, _) = self
                .shared
                .condvar
                .wait_timeout(frames, wait)
                .unwrap_or_else(|p| p.into_inner());
            frames = guard;
        }
    }

    pub fn wait_for_next_frame(
        &self,
        after_sequence: u64,
        timeout: Duration,
    ) -> Option<CapturedFrame> {
        let mut frames = self.shared.frames.lock().unwrap_or_else(|p| p.into_inner());
        let deadline = std::time::Instant::now() + timeout;
        loop {
            if let Some(frame) = frames.frame.as_ref() {
                if frame.sequence > after_sequence {
                    return Some(frame.clone());
                }
            }
            let now = std::time::Instant::now();
            if now >= deadline {
                return frames.frame.clone();
            }
            let wait = deadline.saturating_duration_since(now);
            let (guard, _) = self
                .shared
                .condvar
                .wait_timeout(frames, wait)
                .unwrap_or_else(|p| p.into_inner());
            frames = guard;
        }
    }

    pub fn dimensions(&self) -> (u32, u32) {
        let frames = self.shared.frames.lock().unwrap_or_else(|p| p.into_inner());
        (frames.width, frames.height)
    }

    pub fn close(&mut self) {
        if self.closed {
            return;
        }
        self.closed = true;
        unsafe {
            (self.api.main_loop_quit)(self.main_loop);
        }
        if let Some(thread) = self.loop_thread.take() {
            let _ = thread.join();
        }
        unsafe {
            (self.api.stream_destroy)(self.stream);
            (self.api.context_destroy)(self.context);
            (self.api.main_loop_destroy)(self.main_loop);
        }
        self.stream = std::ptr::null_mut();
        self.context = std::ptr::null_mut();
        self.main_loop = std::ptr::null_mut();
        let _ = &self.callback;
        let _ = &self.events;
        let _ = &self.listener;
    }
}

impl Drop for PipeWireCapture {
    fn drop(&mut self) {
        self.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enum_format_pod_roundtrips_through_parser() {
        let pod = build_enum_format_pod(1280, 720);
        let size = read_u32(&pod, 0).unwrap() as usize;
        assert_eq!(size + 8, pod.len());
        assert_eq!(read_u32(&pod, 4).unwrap(), SPA_TYPE_OBJECT);
        assert_eq!(
            parse_format_pod_bytes(&pod),
            Some((FrameFormat::Bgrx, 1280, 720))
        );
        // Build a fixed Format POD by replacing the format choice and size
        // with fixed Id / Rectangle values.
        let mut fixed = Vec::new();
        write_u32(&mut fixed, 0);
        write_u32(&mut fixed, SPA_TYPE_OBJECT);
        write_u32(&mut fixed, SPA_TYPE_OBJECT_FORMAT);
        write_u32(&mut fixed, SPA_PARAM_FORMAT);
        push_prop(
            &mut fixed,
            SPA_FORMAT_MEDIA_TYPE,
            &pod_id(SPA_MEDIA_TYPE_VIDEO),
        );
        push_prop(
            &mut fixed,
            SPA_FORMAT_MEDIA_SUBTYPE,
            &pod_id(SPA_MEDIA_SUBTYPE_RAW),
        );
        push_prop(&mut fixed, SPA_FORMAT_VIDEO_FORMAT, &pod_id(SPA_VIDEO_FORMAT_BGRA));
        push_prop(&mut fixed, SPA_FORMAT_VIDEO_SIZE, &pod_rectangle(640, 480));
        let total = align8(fixed.len());
        fixed.resize(total, 0);
        let body_size = (fixed.len() - 8) as u32;
        fixed[..4].copy_from_slice(&body_size.to_le_bytes());
        let parsed = parse_format_pod_bytes(&fixed).expect("parse fixed format");
        assert_eq!(parsed, (FrameFormat::Bgra, 640, 480));
    }
}
