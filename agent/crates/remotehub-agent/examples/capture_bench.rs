//! Capture the real desktop for a while, print performance metrics, and save the
//! last frame as a BMP (SAA-307).
//!
//! ```text
//! cargo run --release --example capture_bench -- --seconds 30 --out frame.bmp
//! ```
//!
//! `--fake` swaps in the synthetic backend to check this tool itself on any OS.
//! Its numbers say nothing about real capture performance.

use std::io::Write;
use std::process::ExitCode;
use std::time::{Duration, Instant};

use remotehub_agent::desktop::{self, CaptureBackend, CaptureConfig, CursorMode, FakeCapture, Frame};

const USAGE: &str = "usage: capture_bench [--seconds N] [--cursor include|omit] [--out FILE.bmp] [--fake]";
/// Give up after this long without a single successful grab.
const STALL_LIMIT: Duration = Duration::from_secs(10);

struct Options {
    seconds: u64,
    cursor: CursorMode,
    out: String,
    fake: bool,
}

fn parse(mut args: impl Iterator<Item = String>) -> Option<Options> {
    let mut options = Options { seconds: 30, cursor: CursorMode::Include, out: "capture.bmp".into(), fake: false };
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--seconds" => options.seconds = args.next()?.parse().ok().filter(|n| (1..=3600).contains(n))?,
            "--cursor" => options.cursor = CursorMode::parse(&args.next()?)?,
            "--out" => options.out = args.next()?,
            "--fake" => options.fake = true,
            _ => return None,
        }
    }
    Some(options)
}

/// 32-bit top-down BMP: the captured BGRA rows are already in its pixel order.
fn save_bmp(path: &str, frame: &Frame) -> std::io::Result<()> {
    let image = frame.pixels.len() as u32;
    let mut header = Vec::with_capacity(54);
    header.extend_from_slice(b"BM");
    for value in [54 + image, 0, 54, 40, frame.width, (frame.height as i32).wrapping_neg() as u32] {
        header.extend_from_slice(&value.to_le_bytes());
    }
    header.extend_from_slice(&1u16.to_le_bytes()); // planes
    header.extend_from_slice(&32u16.to_le_bytes()); // bits per pixel
    for value in [0, image, 2835, 2835, 0, 0] {
        header.extend_from_slice(&value.to_le_bytes());
    }
    let mut file = std::fs::File::create(path)?;
    file.write_all(&header)?;
    file.write_all(&frame.pixels)
}

fn summarize(label: &str, mut samples: Vec<Duration>) {
    if samples.is_empty() {
        return;
    }
    samples.sort();
    let ms = |d: Duration| d.as_secs_f64() * 1000.0;
    let at = |percent: usize| ms(samples[(samples.len() - 1) * percent / 100]);
    let mean = ms(samples.iter().sum::<Duration>()) / samples.len() as f64;
    println!("{label}: mean {mean:.2}  p50 {:.2}  p95 {:.2}  p99 {:.2}  max {:.2}", at(50), at(95), at(99), at(100));
}

fn main() -> ExitCode {
    let Some(options) = parse(std::env::args().skip(1)) else {
        eprintln!("{USAGE}");
        return ExitCode::from(2);
    };
    let mut backend: Box<dyn CaptureBackend> = if options.fake {
        Box::new(FakeCapture::new(1920, 1080))
    } else {
        desktop::create_backend()
    };
    if let Err(error) = backend.start(CaptureConfig { cursor: options.cursor }) {
        eprintln!("start failed: {error}");
        return ExitCode::FAILURE;
    }

    println!("capturing with {} for {} s; use the desktop now", backend.backend_name(), options.seconds);
    let started = Instant::now();
    let mut last_success = Instant::now();
    let mut process = Vec::new();
    let mut wait = Vec::new();
    let mut last: Option<Frame> = None;
    let mut errors = 0u64;
    let mut last_error = String::new();
    let mut cursor_frames = 0u64;
    while started.elapsed() < Duration::from_secs(options.seconds) {
        match backend.grab() {
            Ok(frame) => {
                last_success = Instant::now();
                process.push(frame.process_time);
                wait.push(frame.wait_time);
                cursor_frames += u64::from(frame.cursor_visible);
                if let Some(previous) = last.as_ref() {
                    if (previous.width, previous.height) != (frame.width, frame.height) {
                        println!("size changed: {}x{} -> {}x{}", previous.width, previous.height, frame.width, frame.height);
                    }
                }
                last = Some(frame);
            }
            Err(error) if error.code == "no_update" => last_success = Instant::now(),
            Err(error) => {
                errors += 1;
                let message = error.to_string();
                if message != last_error {
                    eprintln!("grab error (will retry): {message}");
                    last_error = message;
                }
                if last_success.elapsed() > STALL_LIMIT {
                    eprintln!("no successful grab for {} s; stopping", STALL_LIMIT.as_secs());
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        }
    }
    let elapsed = started.elapsed().as_secs_f64();
    let metrics = backend.metrics();
    let _ = backend.stop();

    let Some(frame) = last else {
        eprintln!("FAILED: no frame was captured ({errors} errors)");
        return ExitCode::FAILURE;
    };
    println!("backend: {}  cursor: {}", metrics.backend, metrics.cursor_mode);
    println!("size: {}x{}  elapsed: {elapsed:.1} s", frame.width, frame.height);
    println!("frames: {}  ({:.1}/s)", metrics.frames_captured, metrics.frames_captured as f64 / elapsed);
    println!("idle timeouts: {}  coalesced updates: {}", metrics.frames_dropped, metrics.frames_coalesced);
    println!("duplication resets: {}  errors: {errors}", metrics.resolution_resets);
    println!("frames with a separate visible pointer: {cursor_frames}");
    summarize("capture ms (readback, rotation, cursor)", process);
    summarize("wait ms (desktop had nothing new)", wait);
    if let Err(error) = save_bmp(&options.out, &frame) {
        eprintln!("could not save {}: {error}", options.out);
        return ExitCode::FAILURE;
    }
    println!("saved last frame to {}", options.out);
    ExitCode::SUCCESS
}
