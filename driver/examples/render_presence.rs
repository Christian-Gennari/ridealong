//! Render presence overlay fixtures to straight RGBA PNGs for visual review.
//!
//! Usage: cargo run --example render_presence -- <output-dir>

#[path = "../src/overlay/mask.rs"]
mod mask;

use std::env;
use std::fs::{self, File};
use std::io::BufWriter;
use std::path::{Path, PathBuf};

use mask::{
    render_presence_rgba, render_scene_rgba_with_options, Annotation, AnnotationKind,
    PresenceRippleFrame, PresenceScene, SceneRenderOptions, PRESENCE_PILL_TOP,
};

fn write_png(path: &Path, width: u32, height: u32, rgba: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let file = File::create(path)?;
    let writer = BufWriter::new(file);
    let mut encoder = png::Encoder::new(writer, width, height);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header()?;
    writer.write_image_data(rgba)?;
    Ok(())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let out = env::args()
        .nth(1)
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp/ridealong-presence"));
    let width = 1280;
    let height = 720;

    let scene = PresenceScene {
        visible: true,
        agent: "Claude".to_string(),
        label: "Typing in Mousepad".to_string(),
        opacity: 1.0,
        ripple: Some(PresenceRippleFrame {
            x: 720,
            y: 430,
            progress: 0.35,
        }),
    };

    let minimal = render_presence_rgba(width, height, &scene, true, PRESENCE_PILL_TOP);
    write_png(&out.join("overlay-minimal.png"), width, height, &minimal)?;

    let fallback = render_presence_rgba(width, height, &scene, false, PRESENCE_PILL_TOP);
    write_png(&out.join("overlay-fallback.png"), width, height, &fallback)?;

    let annotation = Annotation {
        id: "box-1".to_string(),
        kind: AnnotationKind::Box,
        color: "#38bdf8".to_string(),
        stroke_width: 4,
        x: Some(250),
        y: Some(180),
        width: Some(360),
        height: Some(120),
        ..Default::default()
    };
    let full = render_scene_rgba_with_options(
        width,
        height,
        &[annotation],
        None,
        None,
        None,
        &SceneRenderOptions {
            presence: Some(&scene),
            composited: true,
            pill_top: PRESENCE_PILL_TOP,
        },
    );
    write_png(&out.join("overlay-full.png"), width, height, &full)?;

    println!("wrote overlay fixtures to {}", out.display());
    Ok(())
}
