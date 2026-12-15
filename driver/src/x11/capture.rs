use x11rb::protocol::xproto::{ConnectionExt as _, ImageFormat};

use super::{connection_error, reply_error, X11Backend};
use crate::session::{DriverError, Rect};

impl X11Backend {
    /// Capture the root window (or a window/region) as tightly packed RGBA8.
    pub fn capture_rgba(
        &mut self,
        window_id: Option<u32>,
        region: Option<Rect>,
    ) -> Result<(u32, u32, Vec<u8>), DriverError> {
        let (mut x, mut y, mut width, mut height) = if let Some(region) = region {
            (
                region.x,
                region.y,
                region.width,
                region.height,
            )
        } else if let Some(window_id) = window_id {
            if window_id == 0 || window_id == self.root {
                let geometry = self
                    .conn
                    .get_geometry(self.root)
                    .map_err(|error| connection_error("capture geometry", error))?
                    .reply()
                    .map_err(|error| reply_error("capture geometry", error))?;
                (
                    0i32,
                    0i32,
                    geometry.width as u32,
                    geometry.height as u32,
                )
            } else {
                let geometry = self
                    .conn
                    .get_geometry(window_id)
                    .map_err(|error| connection_error("capture window geometry", error))?
                    .reply()
                    .map_err(|error| reply_error("capture window geometry", error))?;
                let translated = self
                    .conn
                    .translate_coordinates(window_id, self.root, 0, 0)
                    .map_err(|error| {
                        connection_error("capture translate coordinates", error)
                    })?
                    .reply()
                    .map_err(|error| reply_error("capture translate coordinates", error))?;
                (
                    translated.dst_x as i32,
                    translated.dst_y as i32,
                    geometry.width as u32,
                    geometry.height as u32,
                )
            }
        } else {
            let geometry = self
                .conn
                .get_geometry(self.root)
                .map_err(|error| connection_error("capture geometry", error))?
                .reply()
                .map_err(|error| reply_error("capture geometry", error))?;
            (
                0i32,
                0i32,
                geometry.width as u32,
                geometry.height as u32,
            )
        };

        let (screen_width, screen_height) = self.screen_size()?;
        if x < 0 {
            width = width.saturating_sub((-x) as u32);
            x = 0;
        }
        if y < 0 {
            height = height.saturating_sub((-y) as u32);
            y = 0;
        }
        if x as u32 >= screen_width || y as u32 >= screen_height {
            return Err(DriverError::InvalidArgs(
                "capture region is outside the screen".to_string(),
            ));
        }
        width = width.min(screen_width.saturating_sub(x as u32));
        height = height.min(screen_height.saturating_sub(y as u32));
        if width == 0 || height == 0 {
            return Err(DriverError::InvalidArgs(
                "capture region has zero size".to_string(),
            ));
        }

        let reply = self
            .conn
            .get_image(
                ImageFormat::Z_PIXMAP,
                self.root,
                x as i16,
                y as i16,
                width as u16,
                height as u16,
                u32::MAX,
            )
            .map_err(|error| connection_error("capture image", error))?
            .reply()
            .map_err(|error| reply_error("capture image", error))?;

        let rgba = convert_to_rgba(
            &reply.data,
            width,
            height,
            self.bits_per_pixel,
            self.scanline_pad,
            self.lsb_order,
        )?;

        Ok((width, height, rgba))
    }

    pub fn screenshot_png(
        &mut self,
        window_id: Option<u32>,
        region: Option<Rect>,
    ) -> Result<(u32, u32, Vec<u8>), DriverError> {
        let (width, height, rgba) = self.capture_rgba(window_id, region)?;

        let mut output = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut output, width, height);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            encoder.set_compression(png::Compression::Fast);
            let mut writer = encoder
                .write_header()
                .map_err(|error| DriverError::Internal(format!("PNG header failed: {error}")))?;
            writer
                .write_image_data(&rgba)
                .map_err(|error| DriverError::Internal(format!("PNG encode failed: {error}")))?;
            writer
                .finish()
                .map_err(|error| DriverError::Internal(format!("PNG finish failed: {error}")))?;
        }

        Ok((width, height, output))
    }
}

fn convert_to_rgba(
    data: &[u8],
    width: u32,
    height: u32,
    bits_per_pixel: u8,
    scanline_pad: u8,
    lsb_order: bool,
) -> Result<Vec<u8>, DriverError> {
    let width_usize = width as usize;
    let height_usize = height as usize;
    let bpp_bits = bits_per_pixel as usize;
    let pad_bits = scanline_pad.max(8) as usize;
    let stride_bits = (width_usize * bpp_bits + pad_bits - 1) / pad_bits * pad_bits;
    let stride = stride_bits / 8;
    let bytes_per_pixel = (bpp_bits + 7) / 8;
    let required = stride.saturating_mul(height_usize);
    if bytes_per_pixel == 0 || data.len() < required {
        return Err(DriverError::Internal(format!(
            "unexpected X11 image buffer length: got {}, need {required}",
            data.len()
        )));
    }

    let mut rgba = Vec::with_capacity(width_usize * height_usize * 4);
    for row in 0..height_usize {
        let row_data = &data[row * stride..row * stride + stride];
        for column in 0..width_usize {
            let index = column * bytes_per_pixel;
            match bytes_per_pixel {
                4 => {
                    let pixel = &row_data[index..index + 4];
                    let (r, g, b) = if lsb_order {
                        (pixel[2], pixel[1], pixel[0])
                    } else {
                        (pixel[1], pixel[2], pixel[3])
                    };
                    rgba.extend_from_slice(&[r, g, b, 255]);
                }
                3 => {
                    let pixel = &row_data[index..index + 3];
                    let (r, g, b) = if lsb_order {
                        (pixel[2], pixel[1], pixel[0])
                    } else {
                        (pixel[0], pixel[1], pixel[2])
                    };
                    rgba.extend_from_slice(&[r, g, b, 255]);
                }
                2 => {
                    let raw = [row_data[index], row_data[index + 1]];
                    let value = if lsb_order {
                        u16::from_le_bytes(raw)
                    } else {
                        u16::from_be_bytes(raw)
                    };
                    let r = (((value >> 11) & 0x1f) * 255 / 31) as u8;
                    let g = (((value >> 5) & 0x3f) * 255 / 63) as u8;
                    let b = ((value & 0x1f) * 255 / 31) as u8;
                    rgba.extend_from_slice(&[r, g, b, 255]);
                }
                other => {
                    return Err(DriverError::UnsupportedCapability(format!(
                        "unsupported X11 pixel size: {other} bytes"
                    )));
                }
            }
        }
    }
    Ok(rgba)
}
