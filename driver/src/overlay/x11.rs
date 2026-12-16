#![allow(dead_code)]

//! Click-through X11 overlay window using the XShape extension.
//!
//! The overlay is an override-redirect window covering the full screen. Its
//! XShape INPUT region is set to the empty rectangle list, so all pointer and
//! keyboard events pass through to underlying windows and the overlay never
//! takes focus (also marked in WM_HINTS as input=false).
//!
//! On composited desktops a 32-bit ARGB visual is used when available. On
//! non-composited / 24-bit displays (for example headless Xvfb) the window
//! falls back to the root visual and shapes the BOUNDING region to the exact
//! drawn pixels, so underlying windows stay unobstructed while annotations
//! render on screen.

use x11rb::connection::Connection;
use x11rb::protocol::shape::{ConnectionExt as _, SO, SK};
use x11rb::protocol::xproto::{
    Atom, AtomEnum, BackingStore, ClipOrdering, ColormapAlloc, ConfigureWindowAux,
    ConnectionExt as _, CreateGCAux, CreateWindowAux, EventMask, ImageFormat, PropMode, Rectangle,
    StackMode, VisualClass, Window, WindowClass,
};
use x11rb::protocol::Event;
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as _;

use crate::session::DriverError;

use super::mask::{
    opaque_bounding_rects, render_scene_rgba_with_options, Annotation, ControlBarState,
    OverlayCursor, OverlayStatus, PresenceScene, SceneRenderOptions, PRESENCE_PILL_TOP,
};

fn overlay_error(context: &str, error: impl std::fmt::Display) -> DriverError {
    DriverError::Internal(format!("overlay {context}: {error}"))
}

fn unsupported(context: &str) -> DriverError {
    DriverError::UnsupportedCapability(format!("overlay {context}"))
}

pub struct X11Overlay {
    conn: RustConnection,
    root: Window,
    window: Window,
    gc: u32,
    colormap: Option<u32>,
    width: u32,
    height: u32,
    depth: u8,
    argb: bool,
    lsb_order: bool,
    mapped: bool,
    capture_hidden: bool,
    has_content: bool,
    destroyed: bool,
    last_data: Option<Vec<u8>>,
    last_rects: Vec<Rectangle>,
    pill_top: i32,
}

impl X11Overlay {
    pub fn new(display: &str) -> Result<Self, DriverError> {
        let (conn, screen_num) = x11rb::connect(Some(display))
            .map_err(|error| overlay_error("connect", error))?;

        match conn.shape_query_version() {
            Ok(cookie) => match cookie.reply() {
                Ok(_) => {}
                Err(error) => {
                    return Err(unsupported(&format!(
                        "SHAPE extension query failed: {error}"
                    )))
                }
            },
            Err(error) => {
                return Err(unsupported(&format!(
                    "X11 SHAPE extension is required for click-through overlay: {error}"
                )))
            }
        }

        let setup = conn.setup();
        let screen = setup
            .roots
            .get(screen_num)
            .ok_or_else(|| overlay_error("setup", format!("missing screen {screen_num}")))?;
        let root = screen.root;
        let root_depth = screen.root_depth;
        let root_visual = screen.root_visual;
        let root_bpp = setup
            .pixmap_formats
            .iter()
            .find(|format| format.depth == root_depth)
            .map(|format| format.bits_per_pixel)
            .unwrap_or(32);
        let lsb_order = setup.image_byte_order == x11rb::protocol::xproto::ImageOrder::LSB_FIRST;

        let geometry = conn
            .get_geometry(root)
            .map_err(|error| overlay_error("root geometry", error))?
            .reply()
            .map_err(|error| overlay_error("root geometry", error))?;
        let width = geometry.width as u32;
        let height = geometry.height as u32;
        if width == 0 || height == 0 {
            return Err(overlay_error("screen", "root window has zero size"));
        }

        let argb_visual = find_argb_visual(screen);
        let compositing_manager = has_compositing_manager(&conn, screen_num, root);
        let use_argb = argb_visual.is_some() && compositing_manager;

        let mut chosen: Option<(Window, Option<u32>, u8, u32, bool)> = None;
        if use_argb {
            if let Some(visual_id) = argb_visual {
                if let Ok(created) = create_argb_window(
                    &conn,
                    root,
                    visual_id,
                    width,
                    height,
                ) {
                    chosen = Some((created.0, Some(created.1), 32u8, visual_id, true));
                }
            }
        }
        let (window, colormap, depth, _visual, argb) = match chosen {
            Some(chosen) => chosen,
            None => {
                if root_bpp != 32 {
                    return Err(unsupported(&format!(
                        "24-bit XShape fallback requires 32 bits-per-pixel root format, got {root_bpp}"
                    )));
                }
                let window = conn
                    .generate_id()
                    .map_err(|error| overlay_error("generate window id", error))?;
                let aux = CreateWindowAux::new()
                    .background_pixel(0)
                    .border_pixel(0)
                    .backing_store(BackingStore::ALWAYS)
                    .override_redirect(1)
                    .event_mask(EventMask::EXPOSURE | EventMask::STRUCTURE_NOTIFY);
                conn.create_window(
                    root_depth,
                    window,
                    root,
                    0,
                    0,
                    width.min(u16::MAX as u32) as u16,
                    height.min(u16::MAX as u32) as u16,
                    0,
                    WindowClass::INPUT_OUTPUT,
                    root_visual,
                    &aux,
                )
                .map_err(|error| overlay_error("create window", error))?
                .check()
                .map_err(|error| overlay_error("create window", error))?;
                (window, None, root_depth, root_visual, false)
            }
        };

        let gc = conn
            .generate_id()
            .map_err(|error| overlay_error("generate gc id", error))?;
        conn.create_gc(gc, window, &CreateGCAux::new())
            .map_err(|error| overlay_error("create gc", error))?
            .check()
            .map_err(|error| overlay_error("create gc", error))?;

        configure_window_properties(&conn, window, root, root_depth, width, height)?;
        let pill_top = detect_pill_top(&conn, root);

        // Critical click-through invariant: EMPTY XShape input region.
        conn.shape_rectangles(
            SO::SET,
            SK::INPUT,
            ClipOrdering::UNSORTED,
            window,
            0,
            0,
            &[],
        )
        .map_err(|error| overlay_error("shape input", error))?;
        conn.shape_rectangles(
            SO::SET,
            SK::BOUNDING,
            ClipOrdering::UNSORTED,
            window,
            0,
            0,
            &[],
        )
        .map_err(|error| overlay_error("shape bounding", error))?;

        conn.sync()
            .map_err(|error| overlay_error("sync", error))?;

        Ok(Self {
            conn,
            root,
            window,
            gc,
            colormap,
            width,
            height,
            depth,
            argb,
            lsb_order,
            mapped: false,
            capture_hidden: false,
            has_content: false,
            destroyed: false,
            last_data: None,
            last_rects: Vec::new(),
            pill_top,
        })
    }

    pub fn window_id(&self) -> Option<u32> {
        if self.destroyed {
            None
        } else {
            Some(self.window)
        }
    }

    pub fn dimensions(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    pub fn is_argb(&self) -> bool {
        self.argb
    }

    pub fn is_mapped(&self) -> bool {
        self.mapped
    }

    pub fn is_destroyed(&self) -> bool {
        self.destroyed
    }

    pub fn has_content(&self) -> bool {
        self.has_content
    }

    pub fn is_capture_hidden(&self) -> bool {
        self.capture_hidden
    }

    pub fn sync(&mut self) -> Result<(), DriverError> {
        if self.destroyed {
            return Ok(());
        }
        self.conn
            .sync()
            .map_err(|error| overlay_error("sync", error))
    }

    pub fn show_annotations(
        &mut self,
        annotations: &[Annotation],
        cursor: Option<&OverlayCursor>,
        status: Option<&OverlayStatus>,
        bar: Option<&ControlBarState>,
        presence: Option<&PresenceScene>,
    ) -> Result<(), DriverError> {
        if self.destroyed {
            return Err(overlay_error("show", "overlay window was destroyed"));
        }
        let rgba = render_scene_rgba_with_options(
            self.width,
            self.height,
            annotations,
            cursor,
            status,
            bar,
            &SceneRenderOptions {
                presence,
                composited: self.argb,
                pill_top: self.pill_top,
            },
        );
        let rects = bounding_rects_from_rgba(self.width, self.height, &rgba);
        let data = self.encode_rgba_for_server(&rgba, &rects)?;
        let has_content = !annotations.is_empty()
            || cursor.map(|cursor| cursor.visible).unwrap_or(false)
            || status.map(|status| status.visible).unwrap_or(false)
            || bar.map(|bar| bar.visible).unwrap_or(false)
            || presence.map(|presence| !presence.is_empty()).unwrap_or(false);
        self.has_content = has_content;

        self.apply_shape_rects(SK::BOUNDING, &rects)?;

        if self.has_content && !self.capture_hidden {
            if !self.mapped {
                self.map_and_wait()?;
            }
            self.raise_window()?;
            self.upload_image(&data, &rects)?;
        } else if self.mapped {
            self.unmap_internal()?;
        }

        self.last_data = Some(data);
        self.last_rects = rects;
        self.sync()?;
        self.service_expose()?;
        Ok(())
    }

    /// Drain pending X events on the overlay connection. If an Expose event
    /// arrived for our window (no compositor/backing store, or another window
    /// briefly covered it), redraw and re-upload the cached frame. Returns
    /// true when an Expose was handled.
    pub fn service_expose(&mut self) -> Result<bool, DriverError> {
        if self.destroyed {
            return Ok(false);
        }
        let mut exposed = false;
        loop {
            let event = self
                .conn
                .poll_for_event()
                .map_err(|error| overlay_error("poll event", error))?;
            match event {
                Some(Event::Expose(event)) if event.window == self.window => exposed = true,
                Some(_) => {}
                None => break,
            }
        }
        if !exposed {
            return Ok(false);
        }
        if self.has_content && !self.capture_hidden && self.mapped {
            self.redraw_cached()?;
            self.sync()?;
        }
        Ok(true)
    }

    fn redraw_cached(&self) -> Result<(), DriverError> {
        if let Some(data) = self.last_data.as_deref() {
            self.upload_image(data, &self.last_rects)?;
        }
        Ok(())
    }

    fn map_and_wait(&mut self) -> Result<(), DriverError> {
        self.conn
            .map_window(self.window)
            .map_err(|error| overlay_error("map window", error))?
            .check()
            .map_err(|error| overlay_error("map window", error))?;
        self.mapped = true;
        // The round-trip above confirms MapNotify was generated. Drain any
        // pending Expose/MapNotify events from the map clear now, since the
        // caller uploads the full frame immediately after this returns.
        loop {
            let event = self
                .conn
                .poll_for_event()
                .map_err(|error| overlay_error("map notify", error))?;
            if event.is_none() {
                break;
            }
        }
        Ok(())
    }

    fn raise_window(&mut self) -> Result<(), DriverError> {
        self.conn
            .configure_window(
                self.window,
                &ConfigureWindowAux::new().stack_mode(StackMode::ABOVE),
            )
            .map_err(|error| overlay_error("raise window", error))?
            .check()
            .map_err(|error| overlay_error("raise window", error))?;
        Ok(())
    }

    pub fn clear(&mut self) -> Result<(), DriverError> {
        if self.destroyed {
            return Ok(());
        }
        self.has_content = false;
        if self.mapped {
            self.unmap_internal()?;
        }
        self.last_data = None;
        self.last_rects.clear();
        self.apply_shape_rects(SK::BOUNDING, &[])?;
        self.sync()?;
        Ok(())
    }

    /// Hide the overlay for an agent capture. Unmaps and round-trips through
    /// the X server (`sync`) so a following root capture cannot contain any
    /// overlay pixels.
    pub fn hide_for_capture(&mut self) -> Result<(), DriverError> {
        if self.destroyed {
            return Ok(());
        }
        self.capture_hidden = true;
        let was_mapped = self.mapped;
        if self.mapped {
            self.unmap_internal()?;
        }
        self.sync()?;
        if was_mapped && self.argb {
            // With an active compositor the unmap is processed and the screen
            // repainted asynchronously; give the compositor a frame so a
            // following root capture cannot contain the stale overlay pixels.
            std::thread::sleep(std::time::Duration::from_millis(40));
        }
        Ok(())
    }

    /// Restore the overlay after a capture, remapping and re-uploading the
    /// cached frame when active annotations/content exist.
    pub fn restore_after_capture(&mut self) -> Result<(), DriverError> {
        if self.destroyed {
            return Ok(());
        }
        self.capture_hidden = false;
        if self.has_content {
            if !self.last_rects.is_empty() {
                let rects = std::mem::take(&mut self.last_rects);
                let result = self.apply_shape_rects(SK::BOUNDING, &rects);
                self.last_rects = rects;
                result?;
            }
            if !self.mapped {
                self.map_and_wait()?;
            }
            self.raise_window()?;
            self.redraw_cached()?;
        } else if self.mapped {
            self.unmap_internal()?;
        }
        self.sync()?;
        self.service_expose()?;
        Ok(())
    }

    fn unmap_internal(&mut self) -> Result<(), DriverError> {
        self.conn
            .unmap_window(self.window)
            .map_err(|error| overlay_error("unmap window", error))?
            .check()
            .map_err(|error| overlay_error("unmap window", error))?;
        self.mapped = false;
        Ok(())
    }

    fn apply_shape_rects(&mut self, kind: SK, rects: &[Rectangle]) -> Result<(), DriverError> {
        if rects.is_empty() {
            self.conn
                .shape_rectangles(
                    SO::SET,
                    kind,
                    ClipOrdering::UNSORTED,
                    self.window,
                    0,
                    0,
                    &[],
                )
                .map_err(|error| overlay_error("shape rectangles", error))?
                .check()
                .map_err(|error| overlay_error("shape rectangles", error))?;
            return Ok(());
        }
        const CHUNK: usize = 4096;
        for (index, chunk) in rects.chunks(CHUNK).enumerate() {
            let operation = if index == 0 { SO::SET } else { SO::UNION };
            self.conn
                .shape_rectangles(
                    operation,
                    kind,
                    ClipOrdering::UNSORTED,
                    self.window,
                    0,
                    0,
                    chunk,
                )
                .map_err(|error| overlay_error("shape rectangles", error))?
                .check()
                .map_err(|error| overlay_error("shape rectangles", error))?;
        }
        Ok(())
    }

    fn encode_rgba_for_server(
        &self,
        rgba: &[u8],
        rects: &[Rectangle],
    ) -> Result<Vec<u8>, DriverError> {
        let width = self.width as usize;
        let pixel_count = width * self.height as usize;
        if rgba.len() < pixel_count * 4 {
            return Err(overlay_error("encode", "RGBA buffer is too small"));
        }
        let mut output = vec![0u8; pixel_count * 4];
        const MAX_BAND_BYTES: usize = 128 * 1024;
        for rect in rects {
            if rect.width == 0 || rect.height == 0 {
                continue;
            }
            let rect_x = rect.x.max(0) as usize;
            let rect_y = rect.y.max(0) as usize;
            if rect_x >= width || rect_y >= self.height as usize {
                continue;
            }
            let rect_width = (rect.width as usize).min(width - rect_x);
            let rect_height = (rect.height as usize).min(self.height as usize - rect_y);
            let rows_per_band = (MAX_BAND_BYTES / (rect_width * 4).max(1)).max(1);
            let mut row_offset = 0usize;
            while row_offset < rect_height {
                let rows = rows_per_band.min(rect_height - row_offset);
                for row in row_offset..row_offset + rows {
                    let y = rect_y + row;
                    let row_base = y * width;
                    for x in rect_x..rect_x + rect_width {
                        let index = (row_base + x) * 4;
                        let pixel = &rgba[index..index + 4];
                        let out = &mut output[index..index + 4];
                        if self.argb {
                            // 32-bit ARGB visual expects premultiplied BGRA in
                            // LSB-first byte order (the common X11 ARGB layout).
                            let alpha = pixel[3] as u32;
                            let r = (pixel[0] as u32 * alpha / 255) as u8;
                            let g = (pixel[1] as u32 * alpha / 255) as u8;
                            let b = (pixel[2] as u32 * alpha / 255) as u8;
                            if self.lsb_order {
                                out.copy_from_slice(&[b, g, r, pixel[3]]);
                            } else {
                                out.copy_from_slice(&[pixel[3], r, g, b]);
                            }
                        } else if self.lsb_order {
                            // 24-bit root visual with 32bpp ZPixmap typically
                            // stores BGRX.
                            out.copy_from_slice(&[pixel[2], pixel[1], pixel[0], 0]);
                        } else {
                            out.copy_from_slice(&[0, pixel[0], pixel[1], pixel[2]]);
                        }
                    }
                }
                row_offset += rows;
            }
        }
        Ok(output)
    }

    fn upload_image(&self, data: &[u8], rects: &[Rectangle]) -> Result<(), DriverError> {
        let bytes_per_row = self.width as usize * 4;
        if bytes_per_row == 0 {
            return Ok(());
        }
        if data.len() < bytes_per_row * self.height as usize {
            return Err(overlay_error("put image", "pixel buffer is too small"));
        }
        // Upload only the non-transparent rectangles, and split large ones into
        // bands. Uploading full-screen bands marks the whole screen damaged,
        // and damage trackers such as x11vnc ignore rectangles larger than
        // ~20000 px (treating them as hints for slow scanline polling), so a
        // small presence pill could take seconds to reach the viewer.
        const MAX_DAMAGE_AREA: usize = 16_000;
        // Keep each PutImage request comfortably below the X11 maximum request
        // size (65535 4-byte units).
        const MAX_BAND_BYTES: usize = 128 * 1024;
        for rect in rects {
            if rect.width == 0 || rect.height == 0 {
                continue;
            }
            let rect_x = rect.x.max(0) as usize;
            let rect_y = rect.y.max(0) as usize;
            if rect_x >= self.width as usize || rect_y >= self.height as usize {
                continue;
            }
            let rect_width = (rect.width as usize).min(self.width as usize - rect_x);
            let rect_height = (rect.height as usize).min(self.height as usize - rect_y);
            if rect_width == 0 || rect_height == 0 {
                continue;
            }
            let rect_bytes = rect_width * 4;
            let rows_per_band = (MAX_DAMAGE_AREA / rect_width)
                .max(1)
                .min((MAX_BAND_BYTES / rect_bytes).max(1));
            let mut row_offset = 0usize;
            while row_offset < rect_height {
                let rows = rows_per_band.min(rect_height - row_offset);
                let mut band = Vec::with_capacity(rows * rect_bytes);
                for row in row_offset..row_offset + rows {
                    let start = ((rect_y + row) * self.width as usize + rect_x) * 4;
                    band.extend_from_slice(&data[start..start + rect_bytes]);
                }
                self.conn
                    .put_image(
                        ImageFormat::Z_PIXMAP,
                        self.window,
                        self.gc,
                        rect_width as u16,
                        rows as u16,
                        rect_x as i16,
                        (rect_y + row_offset) as i16,
                        0,
                        self.depth,
                        &band,
                    )
                    .map_err(|error| overlay_error("put image", error))?;
                row_offset += rows;
            }
        }
        Ok(())
    }

    pub fn destroy(&mut self) {
        if self.destroyed {
            return;
        }
        self.destroyed = true;
        self.has_content = false;
        self.mapped = false;
        if let Ok(cookie) = self.conn.destroy_window(self.window) {
            let _ = cookie.check();
        }
        if let Ok(cookie) = self.conn.free_gc(self.gc) {
            let _ = cookie.check();
        }
        if let Some(colormap) = self.colormap.take() {
            if let Ok(cookie) = self.conn.free_colormap(colormap) {
                let _ = cookie.check();
            }
        }
        let _ = self.conn.sync();
    }
}

impl Drop for X11Overlay {
    fn drop(&mut self) {
        self.destroy();
    }
}

fn create_argb_window(
    conn: &RustConnection,
    root: Window,
    visual: u32,
    width: u32,
    height: u32,
) -> Result<(Window, u32), DriverError> {
    let colormap = conn
        .generate_id()
        .map_err(|error| overlay_error("generate colormap id", error))?;
    conn.create_colormap(ColormapAlloc::NONE, colormap, root, visual)
        .map_err(|error| overlay_error("create colormap", error))?
        .check()
        .map_err(|error| overlay_error("create colormap", error))?;
    let window = conn
        .generate_id()
        .map_err(|error| overlay_error("generate window id", error))?;
    let aux = CreateWindowAux::new()
        .background_pixel(0)
        .border_pixel(0)
        .backing_store(BackingStore::ALWAYS)
        .colormap(colormap)
        .override_redirect(1)
        .event_mask(EventMask::EXPOSURE | EventMask::STRUCTURE_NOTIFY);
    if let Err(error) = conn
        .create_window(
            32,
            window,
            root,
            0,
            0,
            width.min(u16::MAX as u32) as u16,
            height.min(u16::MAX as u32) as u16,
            0,
            WindowClass::INPUT_OUTPUT,
            visual,
            &aux,
        )
        .map_err(|error| overlay_error("create ARGB window", error))
        .and_then(|cookie| {
            cookie
                .check()
                .map_err(|error| overlay_error("create ARGB window", error))
        })
    {
        if let Ok(cookie) = conn.free_colormap(colormap) {
            let _ = cookie.check();
        }
        return Err(error);
    }
    Ok((window, colormap))
}

fn configure_window_properties(
    conn: &RustConnection,
    window: Window,
    _root: Window,
    _root_depth: u8,
    _width: u32,
    _height: u32,
) -> Result<(), DriverError> {
    let intern = |name: &str| -> Result<Atom, DriverError> {
        conn.intern_atom(false, name.as_bytes())
            .map_err(|error| overlay_error("intern atom", error))?
            .reply()
            .map(|reply| reply.atom)
            .map_err(|error| overlay_error("intern atom", error))
    };

    // WM_HINTS: InputHint=1, StateHint=2, input=false, initial state normal.
    conn.change_property32(
        PropMode::REPLACE,
        window,
        u32::from(AtomEnum::WM_HINTS),
        u32::from(AtomEnum::WM_HINTS),
        &[3u32, 0, 1, 0, 0, 0, 0, 0, 0],
    )
    .map_err(|error| overlay_error("WM_HINTS", error))?;

    conn.change_property8(
        PropMode::REPLACE,
        window,
        u32::from(AtomEnum::WM_NAME),
        u32::from(AtomEnum::STRING),
        b"ridealong-overlay",
    )
    .map_err(|error| overlay_error("WM_NAME", error))?;

    let utf8_string = intern("UTF8_STRING")?;
    let net_wm_name = intern("_NET_WM_NAME")?;
    conn.change_property8(
        PropMode::REPLACE,
        window,
        net_wm_name,
        utf8_string,
        b"ridealong-overlay",
    )
    .map_err(|error| overlay_error("_NET_WM_NAME", error))?;

    conn.change_property8(
        PropMode::REPLACE,
        window,
        u32::from(AtomEnum::WM_CLASS),
        u32::from(AtomEnum::STRING),
        b"ridealong-overlay\0RideAlongOverlay\0",
    )
    .map_err(|error| overlay_error("WM_CLASS", error))?;

    conn.change_property32(
        PropMode::REPLACE,
        window,
        intern("_NET_WM_PID")?,
        u32::from(AtomEnum::CARDINAL),
        &[std::process::id()],
    )
    .map_err(|error| overlay_error("_NET_WM_PID", error))?;

    let window_type = intern("_NET_WM_WINDOW_TYPE")?;
    let notification = intern("_NET_WM_WINDOW_TYPE_NOTIFICATION")?;
    conn.change_property32(
        PropMode::REPLACE,
        window,
        window_type,
        u32::from(AtomEnum::ATOM),
        &[notification],
    )
    .map_err(|error| overlay_error("_NET_WM_WINDOW_TYPE", error))?;

    let net_wm_state = intern("_NET_WM_STATE")?;
    let above = intern("_NET_WM_STATE_ABOVE")?;
    conn.change_property32(
        PropMode::REPLACE,
        window,
        net_wm_state,
        u32::from(AtomEnum::ATOM),
        &[above],
    )
    .map_err(|error| overlay_error("_NET_WM_STATE", error))?;

    Ok(())
}

/// Top edge for the presence pill. Uses _NET_WORKAREA when a panel reserves
/// space at the top of the screen; otherwise 12 px from the screen top.
fn detect_pill_top(conn: &RustConnection, root: Window) -> i32 {
    let Ok(cookie) = conn.intern_atom(false, b"_NET_WORKAREA") else {
        return PRESENCE_PILL_TOP;
    };
    let Ok(reply) = cookie.reply() else {
        return PRESENCE_PILL_TOP;
    };
    let Ok(cookie) = conn.get_property(
        false,
        root,
        reply.atom,
        AtomEnum::CARDINAL,
        0,
        4,
    ) else {
        return PRESENCE_PILL_TOP;
    };
    let Ok(property) = cookie.reply() else {
        return PRESENCE_PILL_TOP;
    };
    let Some(values) = property.value32() else {
        return PRESENCE_PILL_TOP;
    };
    let mut values = values;
    let x = values.next().unwrap_or(0) as i64;
    let y = values.next().unwrap_or(0) as i64;
    let width = values.next().unwrap_or(0) as i64;
    let height = values.next().unwrap_or(0) as i64;
    if x < 0 || y <= 0 || width <= 0 || height <= 0 || y > i32::MAX as i64 {
        return PRESENCE_PILL_TOP;
    }
    let top = y + 8;
    if top > i32::MAX as i64 {
        PRESENCE_PILL_TOP
    } else {
        top as i32
    }
}

fn find_argb_visual(screen: &x11rb::protocol::xproto::Screen) -> Option<u32> {
    for depth in &screen.allowed_depths {
        if depth.depth != 32 {
            continue;
        }
        for visual in &depth.visuals {
            if visual.class == VisualClass::TRUE_COLOR {
                return Some(visual.visual_id);
            }
        }
    }
    None
}

fn has_compositing_manager(conn: &RustConnection, screen_num: usize, _root: Window) -> bool {
    let selection_name = format!("_NET_WM_CM_S{screen_num}");
    let Ok(cookie) = conn.intern_atom(false, selection_name.as_bytes()) else {
        return false;
    };
    let Ok(reply) = cookie.reply() else {
        return false;
    };
    let Ok(cookie) = conn.get_selection_owner(reply.atom) else {
        return false;
    };
    match cookie.reply() {
        Ok(owner) => owner.owner != 0,
        Err(_) => false,
    }
}

fn bounding_rects_from_rgba(width: u32, height: u32, rgba: &[u8]) -> Vec<Rectangle> {
    opaque_bounding_rects(width, height, rgba)
        .into_iter()
        .filter_map(|rect| {
            if rect.x < 0 || rect.y < 0 {
                return None;
            }
            let x = i16::try_from(rect.x).ok()?;
            let y = i16::try_from(rect.y).ok()?;
            let width = u16::try_from(rect.width).ok()?;
            let height = u16::try_from(rect.height).ok()?;
            if width == 0 || height == 0 {
                return None;
            }
            Some(Rectangle {
                x,
                y,
                width,
                height,
            })
        })
        .collect()
}
