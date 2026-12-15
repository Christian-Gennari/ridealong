use std::collections::VecDeque;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::session::{DriverError, Rect};
use crate::x11::damage::{compute_dirty_tiles, encode_rgba_crop_png, TileDiff, DEFAULT_TILE_SIZE};

pub const FRAME_BUFFER_CAPACITY: usize = 4;

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct Frame {
    pub seq: u64,
    pub width: u32,
    pub height: u32,
    pub timestamp_ms: u64,
    pub rgba: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct EncodedTile {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub changed_pixels: u64,
    pub mime_type: String,
    pub data: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct FrameDeltaResult {
    pub seq: u64,
    pub keyframe: bool,
    pub changed: bool,
    pub width: u32,
    pub height: u32,
    pub timestamp_ms: u64,
    pub damage_rects: Vec<TileDiff>,
    pub tiles: Vec<EncodedTile>,
    pub full_frame_png: Option<Vec<u8>>,
}

pub struct FrameStreamState {
    frames: VecDeque<Frame>,
    capacity: usize,
}

#[allow(dead_code)]
impl FrameStreamState {
    pub fn new() -> Self {
        Self::with_capacity(FRAME_BUFFER_CAPACITY)
    }

    pub fn with_capacity(capacity: usize) -> Self {
        Self {
            frames: VecDeque::new(),
            capacity: capacity.max(1),
        }
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }

    pub fn len(&self) -> usize {
        self.frames.len()
    }

    pub fn is_empty(&self) -> bool {
        self.frames.is_empty()
    }

    pub fn latest_seq(&self) -> u64 {
        self.frames.back().map(|frame| frame.seq).unwrap_or(0)
    }

    pub fn latest_frame(&self) -> Option<&Frame> {
        self.frames.back()
    }

    pub fn frame(&self, seq: u64) -> Option<&Frame> {
        self.frames.iter().find(|frame| frame.seq == seq)
    }

    pub fn push_frame(
        &mut self,
        width: u32,
        height: u32,
        rgba: Vec<u8>,
        tile_size: u32,
        force_keyframe: bool,
        since_seq: Option<u64>,
    ) -> Result<FrameDeltaResult, DriverError> {
        if width == 0 || height == 0 {
            return Err(DriverError::InvalidArgs(
                "frame dimensions must be positive".to_string(),
            ));
        }
        let expected = (width as usize)
            .checked_mul(height as usize)
            .and_then(|pixels| pixels.checked_mul(4))
            .ok_or_else(|| DriverError::InvalidArgs("frame dimensions are too large".to_string()))?;
        if rgba.len() != expected {
            return Err(DriverError::InvalidArgs(format!(
                "frame RGBA buffer length {} does not match {}x{}x4 ({expected})",
                rgba.len(),
                width,
                height
            )));
        }
        let tile_size = if tile_size == 0 {
            DEFAULT_TILE_SIZE
        } else {
            tile_size
        };
        let seq = self.latest_seq() + 1;
        let timestamp_ms = now_millis();
        let full_rect = TileDiff {
            x: 0,
            y: 0,
            width,
            height,
            changed_pixels: width as u64 * height as u64,
        };

        let mut keyframe = force_keyframe || self.frames.is_empty();
        let mut reference: Option<&Frame> = None;
        if let Some(latest) = self.frames.back() {
            if latest.width != width || latest.height != height {
                keyframe = true;
            }
            if !keyframe {
                match since_seq {
                    Some(requested) => match self.frame(requested) {
                        Some(frame) if frame.width == width && frame.height == height => {
                            reference = Some(frame);
                        }
                        _ => {
                            keyframe = true;
                        }
                    },
                    None => {
                        reference = Some(latest);
                    }
                }
            }
        }

        let mut damage_rects = Vec::new();
        let mut tiles = Vec::new();
        let mut full_frame_png = None;
        let mut changed = true;

        if keyframe {
            let png = encode_rgba_crop_png(
                &rgba,
                width,
                height,
                Rect {
                    x: 0,
                    y: 0,
                    width,
                    height,
                },
            )?;
            full_frame_png = Some(png);
            damage_rects.push(full_rect);
        } else if let Some(reference) = reference {
            let dirty = compute_dirty_tiles(&reference.rgba, &rgba, width, height, tile_size);
            if dirty.is_empty() {
                changed = false;
            } else {
                let tile_size_u64 = tile_size as u64;
                let tiles_x = (width as u64).div_ceil(tile_size_u64);
                let tiles_y = (height as u64).div_ceil(tile_size_u64);
                let total_tiles = tiles_x.saturating_mul(tiles_y);
                if (dirty.len() as u64).saturating_mul(5) > total_tiles.saturating_mul(3) {
                    keyframe = true;
                    changed = true;
                    let png = encode_rgba_crop_png(
                        &rgba,
                        width,
                        height,
                        Rect {
                            x: 0,
                            y: 0,
                            width,
                            height,
                        },
                    )?;
                    full_frame_png = Some(png);
                    damage_rects.push(full_rect);
                } else {
                    changed = true;
                    for tile in &dirty {
                        let png = encode_rgba_crop_png(
                            &rgba,
                            width,
                            height,
                            Rect {
                                x: tile.x,
                                y: tile.y,
                                width: tile.width,
                                height: tile.height,
                            },
                        )?;
                        tiles.push(EncodedTile {
                            x: tile.x,
                            y: tile.y,
                            width: tile.width,
                            height: tile.height,
                            changed_pixels: tile.changed_pixels,
                            mime_type: "image/png".to_string(),
                            data: png,
                        });
                    }
                    damage_rects = dirty;
                }
            }
        }

        if self.frames.len() >= self.capacity {
            self.frames.pop_front();
        }
        self.frames.push_back(Frame {
            seq,
            width,
            height,
            timestamp_ms,
            rgba,
        });

        Ok(FrameDeltaResult {
            seq,
            keyframe,
            changed,
            width,
            height,
            timestamp_ms,
            damage_rects,
            tiles,
            full_frame_png,
        })
    }
}

impl Default for FrameStreamState {
    fn default() -> Self {
        Self::new()
    }
}
