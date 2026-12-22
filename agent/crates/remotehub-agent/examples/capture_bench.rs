//! Capture the real desktop for a while, print performance metrics, and save the
//! last frame as a BMP (SAA-307).
//!
//! With no arguments (a double-click) it runs for 30 seconds, writes `frame.bmp`
//! and `capture-results.txt` next to the executable, and waits for Enter so the
//! window stays open.
//!
//! ```text
//! cargo run --release --example capture_bench -- --seconds 30 --out frame.bmp
//! ```
//!
//! `--fake` swaps in the synthetic backend to check this tool itself on any OS.
//! Its numbers say nothing about real capture performance.

use std::io::{IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::{Duration, Instant};

use remotehub_agent::desktop::{self, CaptureBackend, CaptureConfig, CursorMode, FakeCapture, Frame};

const USAGE: &str = "usage: capture_bench [--seconds N] [--cursor include|omit] [--out FILE.bmp] [--fake]";
/// Give up after this long without a single successful grab.
const STALL_LIMIT: Duration = Duration::from_secs(10);

struct Options {
    seconds: u64,
    cursor: CursorMode,
    out: PathBuf,
    fake: bool,
}

/// The executable's folder, so a double-click leaves its files where the user looks.
fn default_out() -> PathBuf {
    let folder = std::env::current_exe().ok().and_then(|exe| exe.parent().map(Path::to_path_buf));
    folder.unwrap_or_default().join("frame.bmp")
}

/// Everything shown to the user, kept so it can also be written to a file.
#[derive(Default)]
struct Report(String);

impl Report {
    fn line(&mut self, text: impl AsRef<str>) {
        println!("{}", text.as_ref());
        self.0.push_str(text.as_ref());
        self.0.push_str("\r\n");
    }
}

fn parse(mut args: impl Iterator<Item = String>) -> Option<Options> {
    let mut options = Options { seconds: 30, cursor: CursorMode::Include, out: default_out(), fake: false };
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--seconds" => options.seconds = args.next()?.parse().ok().filter(|n| (1..=3600).contains(n))?,
            "--cursor" => options.cursor = CursorMode::parse(&args.next()?)?,
            "--out" => options.out = args.next()?.into(),
            "--fake" => options.fake = true,
            _ => return None,
        }
    }
    Some(options)
}

/// 32-bit top-down BMP: the captured BGRA rows are already in its pixel order.
fn save_bmp(path: &Path, frame: &Frame) -> std::io::Result<()> {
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

fn summarize(report: &mut Report, label: &str, mut samples: Vec<Duration>) {
    if samples.is_empty() {
        return;
    }
    samples.sort();
    let ms = |d: Duration| d.as_secs_f64() * 1000.0;
    let at = |percent: usize| ms(samples[(samples.len() - 1) * percent / 100]);
    let mean = ms(samples.iter().sum::<Duration>()) / samples.len() as f64;
    report.line(format!("{label}: mean {mean:.2}  p50 {:.2}  p95 {:.2}  p99 {:.2}  max {:.2}", at(50), at(95), at(99), at(100)));
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    // No arguments at a console most likely means a double-click: keep the window.
    let pause = args.is_empty() && std::io::stdin().is_terminal();
    let code = match parse(args.into_iter()) {
        Some(options) => {
            let mut report = Report::default();
            let code = run(&options, &mut report);
            let results = options.out.with_file_name("capture-results.txt");
            match std::fs::write(&results, &report.0) {
                Ok(()) => println!("saved these results to {}", results.display()),
                Err(error) => eprintln!("could not save {}: {error}", results.display()),
            }
            code
        }
        None => {
            eprintln!("{USAGE}");
            ExitCode::from(2)
        }
    };
    if pause {
        println!("\nPress Enter to close this window.");
        let _ = std::io::stdin().read_line(&mut String::new());
    }
    code
}

fn run(options: &Options, report: &mut Report) -> ExitCode {
    let mut backend: Box<dyn CaptureBackend> = if options.fake {
        Box::new(FakeCapture::new(1920, 1080))
    } else {
        desktop::create_backend()
    };
    if let Err(error) = backend.start(CaptureConfig { cursor: options.cursor }) {
        report.line(format!("start failed: {error}"));
        return ExitCode::FAILURE;
    }

    report.line(format!("capturing with {} for {} s", backend.backend_name(), options.seconds));
    println!("use the desktop now: scroll, drag windows, play a video, hover over text and links");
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
                        report.line(format!("size changed: {}x{} -> {}x{}", previous.width, previous.height, frame.width, frame.height));
                    }
                }
                last = Some(frame);
            }
            Err(error) if error.code == "no_update" => last_success = Instant::now(),
            Err(error) => {
                errors += 1;
                let message = error.to_string();
                if message != last_error {
                    report.line(format!("grab error (will retry): {message}"));
                    last_error = message;
                }
                if last_success.elapsed() > STALL_LIMIT {
                    report.line(format!("no successful grab for {} s; stopping", STALL_LIMIT.as_secs()));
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
        report.line(format!("FAILED: no frame was captured ({errors} errors)"));
        return ExitCode::FAILURE;
    };
    report.line(format!("backend: {}  cursor: {}", metrics.backend, metrics.cursor_mode));
    report.line(format!("size: {}x{}  elapsed: {elapsed:.1} s", frame.width, frame.height));
    report.line(format!("frames: {}  ({:.1}/s)", metrics.frames_captured, metrics.frames_captured as f64 / elapsed));
    report.line(format!("idle timeouts: {}  coalesced updates: {}", metrics.frames_dropped, metrics.frames_coalesced));
    report.line(format!("duplication resets: {}  errors: {errors}", metrics.resolution_resets));
    report.line(format!("frames with a separate visible pointer: {cursor_frames}"));
    summarize(report, "capture ms (readback, rotation, cursor)", process);
    summarize(report, "wait ms (desktop had nothing new)", wait);
    if let Err(error) = save_bmp(&options.out, &frame) {
        report.line(format!("could not save {}: {error}", options.out.display()));
        return ExitCode::FAILURE;
    }
    report.line(format!("saved last frame to {}", options.out.display()));
    ExitCode::SUCCESS
}
