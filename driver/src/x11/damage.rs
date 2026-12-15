use crate::session::{DriverError, Rect};

pub const DEFAULT_TILE_SIZE: u32 = 128;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TileDiff {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub changed_pixels: u64,
}

/// Compare two same-sized RGBA (or RGB) buffers tile by tile.
///
/// Each dirty tile produces a minimal bounding rectangle covering the changed
/// pixels inside that tile, together with the number of changed pixels in the
/// tile. Identical frames return an empty vector.
pub fn compute_dirty_tiles(
    prev_rgba: &[u8],
    curr_rgba: &[u8],
    width: u32,
    height: u32,
    tile_size: u32,
) -> Vec<TileDiff> {
    let w = width as usize;
    let h = height as usize;
    if w == 0 || h == 0 {
        return Vec::new();
    }
    let Some(pixels) = w.checked_mul(h) else {
        return Vec::new();
    };
    let Some(expected_rgba) = pixels.checked_mul(4) else {
        return Vec::new();
    };
    let Some(expected_rgb) = pixels.checked_mul(3) else {
        return Vec::new();
    };
    let channels = if prev_rgba.len() == expected_rgba && curr_rgba.len() == expected_rgba {
        4usize
    } else if prev_rgba.len() == expected_rgb && curr_rgba.len() == expected_rgb {
        3usize
    } else {
        return Vec::new();
    };

    let tile = if tile_size == 0 {
        DEFAULT_TILE_SIZE as usize
    } else {
        tile_size as usize
    };
    let tiles_x = (w + tile - 1) / tile;
    let tiles_y = (h + tile - 1) / tile;
    let mut diffs = Vec::new();

    for tile_y in 0..tiles_y {
        let y_start = tile_y * tile;
        let y_end = (y_start + tile).min(h);
        for tile_x in 0..tiles_x {
            let x_start = tile_x * tile;
            let x_end = (x_start + tile).min(w);
            let mut changed_pixels: u64 = 0;
            let mut min_x = x_end;
            let mut min_y = y_end;
            let mut max_x = 0usize;
            let mut max_y = 0usize;
            let mut any = false;

            for y in y_start..y_end {
                let row_start = y * w;
                for x in x_start..x_end {
                    let index = (row_start + x) * channels;
                    if prev_rgba[index..index + channels] != curr_rgba[index..index + channels] {
                        changed_pixels += 1;
                        any = true;
                        if x < min_x {
                            min_x = x;
                        }
                        if y < min_y {
                            min_y = y;
                        }
                        if x > max_x {
                            max_x = x;
                        }
                        if y > max_y {
                            max_y = y;
                        }
                    }
                }
            }

            if any {
                diffs.push(TileDiff {
                    x: min_x as i32,
                    y: min_y as i32,
                    width: (max_x - min_x + 1) as u32,
                    height: (max_y - min_y + 1) as u32,
                    changed_pixels,
                });
            }
        }
    }

    diffs
}

/// Crop a rectangle out of an RGBA buffer and encode it as a PNG image.
pub fn encode_rgba_crop_png(
    rgba: &[u8],
    full_width: u32,
    full_height: u32,
    rect: Rect,
) -> Result<Vec<u8>, DriverError> {
    if full_width == 0 || full_height == 0 {
        return Err(DriverError::InvalidArgs(
            "image dimensions must be positive".to_string(),
        ));
    }
    let full_w = full_width as usize;
    let full_h = full_height as usize;
    let expected = full_w
        .checked_mul(full_h)
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or_else(|| DriverError::InvalidArgs("image dimensions are too large".to_string()))?;
    if rgba.len() < expected {
        return Err(DriverError::InvalidArgs(format!(
            "RGBA buffer length {} is smaller than {}x{}x4 ({expected})",
            rgba.len(),
            full_width,
            full_height
        )));
    }
    if rect.width == 0 || rect.height == 0 {
        return Err(DriverError::InvalidArgs(
            "crop rectangle must have positive width and height".to_string(),
        ));
    }
    if rect.x < 0 || rect.y < 0 {
        return Err(DriverError::InvalidArgs(
            "crop rectangle origin must not be negative".to_string(),
        ));
    }
    let x = rect.x as usize;
    let y = rect.y as usize;
    let crop_w = rect.width as usize;
    let crop_h = rect.height as usize;
    let x_end = x
        .checked_add(crop_w)
        .ok_or_else(|| DriverError::InvalidArgs("crop rectangle is out of range".to_string()))?;
    let y_end = y
        .checked_add(crop_h)
        .ok_or_else(|| DriverError::InvalidArgs("crop rectangle is out of range".to_string()))?;
    if x_end > full_w || y_end > full_h {
        return Err(DriverError::InvalidArgs(format!(
            "crop rectangle ({},{} {}x{}) is outside the {}x{} image",
            rect.x, rect.y, rect.width, rect.height, full_width, full_height
        )));
    }

    let row_bytes = crop_w * 4;
    let mut cropped = Vec::with_capacity(row_bytes * crop_h);
    for row in y..y_end {
        let start = (row * full_w + x) * 4;
        cropped.extend_from_slice(&rgba[start..start + row_bytes]);
    }

    let mut output = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut output, rect.width, rect.height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder
            .write_header()
            .map_err(|error| DriverError::Internal(format!("PNG header failed: {error}")))?;
        writer
            .write_image_data(&cropped)
            .map_err(|error| DriverError::Internal(format!("PNG encode failed: {error}")))?;
        writer
            .finish()
            .map_err(|error| DriverError::Internal(format!("PNG finish failed: {error}")))?;
    }
    Ok(output)
}
