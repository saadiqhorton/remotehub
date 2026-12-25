//! The screen encoder: one ffmpeg process grabs the X display and writes H.264 to a pipe (SAA-315).
//!
//! ffmpeg does the grab and the encode, so the agent needs no video library. The stream is
//! Annex-B with access unit delimiters, parsed in `desktop::h264`. Dropping an [`Encoder`] kills
//! the process and joins its reader, so a stop or a lost connection stops the capture at once.

use std::io::{self, Read};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::desktop::h264::{AccessUnitSplitter, FrameQueue, Profile};
use crate::desktop::{DesktopError, ScreenEvent};

use super::display::Display;

const STDERR_TAIL: usize = 512;
/// How long the first key frame may take before the stream is called unavailable.
const FIRST_FRAME_WAIT: Duration = Duration::from_secs(5);

/// The ffmpeg command line for one capture. Pure, so the options are checked by unit tests.
///
/// * `x11grab` reads the root window at `input` size; `scale` fits it to `output` size.
/// * `libx264` with `ultrafast`, `zerolatency`, Baseline profile and no B-frames: nothing is
///   held back for reordering. `aud=1` puts a delimiter before each picture, and
///   `repeat-headers=1` puts SPS and PPS before every key frame, so a viewer can join at any key.
/// * A key frame at least every two seconds (`-g`).
pub fn ffmpeg_args(display: &str, input: (u32, u32), output: (u32, u32), fps: u32) -> Vec<String> {
    let mut args: Vec<String> = [
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-f",
        "x11grab",
        "-framerate",
    ]
    .iter()
    .map(|arg| arg.to_string())
    .collect();
    args.push(fps.to_string());
    args.push("-video_size".into());
    args.push(format!("{}x{}", input.0, input.1));
    args.push("-draw_mouse".into());
    args.push("0".into());
    args.push("-i".into());
    args.push(format!("{display}+0,0"));
    if input != output {
        args.push("-vf".into());
        args.push(format!("scale={}:{}", output.0, output.1));
    }
    args.extend(x264_args(fps));
    args
}

/// The libx264 options shared by the ffmpeg grab and the test encodes: the encoder part of
/// [`ffmpeg_args`], from the codec to the output. Pure.
///
/// The rate control bounds every access unit. Without it, x264 spends whatever a noisy full-screen
/// picture needs on a key frame (over 1 MiB at 1080p), and the browser never gets a picture. The
/// VBV buffer caps one key frame at about its size; see `desktop::h264::VBV_BUFSIZE_KBIT`.
pub fn x264_args(fps: u32) -> Vec<String> {
    let mut args: Vec<String> = [
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-tune",
        "zerolatency",
        "-profile:v",
        "baseline",
        "-pix_fmt",
        "yuv420p",
        "-bf",
        "0",
        "-aud",
        "1",
        "-x264-params",
        "repeat-headers=1",
    ]
    .iter()
    .map(|arg| arg.to_string())
    .collect();
    args.extend([
        "-maxrate".to_string(),
        format!("{}k", crate::desktop::h264::VBV_MAXRATE_KBPS),
        "-bufsize".to_string(),
        format!("{}k", crate::desktop::h264::VBV_BUFSIZE_KBIT),
    ]);
    args.push("-g".into());
    args.push((fps * 2).to_string());
    args.extend(["-f", "h264", "pipe:1"].iter().map(|arg| arg.to_string()));
    args
}

/// A running ffmpeg capture.
pub struct Encoder {
    child: Child,
    reader: Option<JoinHandle<()>>,
    queue: Arc<Mutex<FrameQueue>>,
}

impl Encoder {
    /// The encoder's input, when the command was given a piped one.
    pub fn take_stdin(&mut self) -> Option<std::process::ChildStdin> {
        self.child.stdin.take()
    }

    /// Start capturing `input` pixels of the display and encoding them at `output` size.
    pub fn spawn(display: &Display, input: (u32, u32), output: (u32, u32), fps: u32) -> Result<Encoder, DesktopError> {
        let args = ffmpeg_args(&display.name(), input, output, fps);
        let mut command = Command::new("ffmpeg");
        command.args(&args).env("DISPLAY", display.name()).stdin(Stdio::null());
        if let Some(auth) = &display.auth {
            command.env("XAUTHORITY", auth);
        }
        Encoder::from_command(command, "ffmpeg", fps)
    }

    /// Run `command`, whose stdout is an Annex-B H.264 stream, and queue its access units.
    /// The caller sets the program's arguments and stdin; stdout and stderr are taken here.
    pub fn from_command(mut command: Command, program: &str, fps: u32) -> Result<Encoder, DesktopError> {
        command.stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = command
            .spawn()
            .map_err(|error| DesktopError::new(format!("{program} could not start: {error}")))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| DesktopError::new("ffmpeg has no output pipe"))?;
        let stderr = child.stderr.take();
        let queue = Arc::new(Mutex::new(FrameQueue::new(fps)));
        let reader_queue = Arc::clone(&queue);
        let reader = thread::spawn(move || pump(stdout, stderr, &reader_queue));
        Ok(Encoder { child, reader: Some(reader), queue })
    }

    fn lock(&self) -> MutexGuard<'_, FrameQueue> {
        self.queue.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The next queued access unit, or the reason the encoder stopped (once).
    pub fn pop(&self) -> Option<ScreenEvent> {
        self.lock().pop()
    }

    /// Wait for the first SPS, which gives the codec string. Fails with the encoder's own
    /// words if it stops first, or after `FIRST_FRAME_WAIT`.
    pub fn wait_for_profile(&self) -> Result<Profile, DesktopError> {
        let deadline = Instant::now() + FIRST_FRAME_WAIT;
        loop {
            {
                let queue = self.lock();
                if let Some(profile) = queue.profile() {
                    return Ok(profile);
                }
                if queue.has_end() {
                    drop(queue);
                    return Err(self.stopped_reason());
                }
            }
            if Instant::now() >= deadline {
                return Err(DesktopError::new("the screen encoder produced no picture within five seconds"));
            }
            thread::sleep(Duration::from_millis(5));
        }
    }

    fn stopped_reason(&self) -> DesktopError {
        let mut queue = self.lock();
        match queue.pop() {
            Some(ScreenEvent::End(reason)) => DesktopError::new(reason),
            _ => DesktopError::new("the screen encoder stopped"),
        }
    }
}

impl Drop for Encoder {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
    }
}

/// Read ffmpeg's pipe until it closes, splitting access units into the queue.
fn pump(mut stdout: impl Read, stderr: Option<impl Read + Send + 'static>, queue: &Mutex<FrameQueue>) {
    let stderr_reader = stderr.map(|mut stderr| {
        thread::spawn(move || {
            let mut text = Vec::new();
            let _ = stderr.read_to_end(&mut text);
            let text = String::from_utf8_lossy(&text).trim().to_string();
            let start = text.len().saturating_sub(STDERR_TAIL);
            text.get(start..).unwrap_or("").to_string()
        })
    });
    let mut splitter = AccessUnitSplitter::new();
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        match stdout.read(&mut buffer) {
            Ok(0) | Err(_) => break,
            Ok(read) => {
                let units = splitter.push(&buffer[..read]);
                let mut frames = lock(queue);
                if let Some(profile) = splitter.profile() {
                    frames.set_profile(profile);
                }
                for unit in units {
                    frames.push(unit);
                }
            }
        }
    }
    let last = splitter.finish();
    let detail = stderr_reader.and_then(|reader| reader.join().ok()).unwrap_or_default();
    let mut frames = lock(queue);
    if let Some(unit) = last {
        frames.push(unit);
    }
    let reason = if detail.is_empty() {
        "the screen capture stopped".to_string()
    } else {
        format!("the screen capture stopped: {detail}")
    };
    frames.finish(reason);
}

fn lock(queue: &Mutex<FrameQueue>) -> MutexGuard<'_, FrameQueue> {
    queue.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Whether an `ffmpeg` executable is on PATH, and whether it has the parts the stream needs.
pub fn ffmpeg_capabilities() -> Result<(), DesktopError> {
    let output = |args: &[&str]| -> Result<String, DesktopError> {
        let result = Command::new("ffmpeg")
            .args(args)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .map_err(|error| match error.kind() {
                io::ErrorKind::NotFound => DesktopError::new(
                    "ffmpeg is not installed on this computer, and the screen cannot be shared without it (for example: sudo apt install ffmpeg)",
                ),
                _ => DesktopError::new(format!("ffmpeg could not run: {error}")),
            })?;
        Ok(String::from_utf8_lossy(&result.stdout).into_owned())
    };
    if !output(&["-hide_banner", "-encoders"])?.contains("libx264") {
        return Err(DesktopError::new("ffmpeg on this computer has no libx264 H.264 encoder"));
    }
    if !output(&["-hide_banner", "-devices"])?.contains("x11grab") {
        return Err(DesktopError::new("ffmpeg on this computer was built without X11 screen capture (x11grab)"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_command_line_grabs_the_display_and_encodes_for_zero_latency() {
        let args = ffmpeg_args(":99", (1024, 768), (1024, 768), 30);
        let joined = args.join(" ");
        assert!(joined.contains("-f x11grab -framerate 30 -video_size 1024x768"), "{joined}");
        assert!(joined.contains("-i :99+0,0"), "{joined}");
        assert!(!joined.contains("scale="), "no scaling when the size is unchanged");
        for required in ["libx264", "ultrafast", "zerolatency", "baseline", "yuv420p", "-bf 0", "-aud 1", "repeat-headers=1", "-g 60", "-f h264 pipe:1"] {
            assert!(joined.contains(required), "missing {required} in {joined}");
        }
    }

    #[test]
    fn a_resized_grab_is_scaled_to_the_stream_size() {
        let args = ffmpeg_args(":0", (800, 600), (1024, 768), 15);
        let joined = args.join(" ");
        assert!(joined.contains("-video_size 800x600"), "{joined}");
        assert!(joined.contains("-vf scale=1024:768"), "{joined}");
        assert!(joined.contains("-g 30"), "two seconds at 15 fps: {joined}");
    }

    #[test]
    fn a_missing_ffmpeg_is_reported_in_plain_words_or_checked_for_parts() {
        // The result depends on the host; the wording must never be a raw OS error on NotFound.
        if let Err(error) = ffmpeg_capabilities() {
            assert!(!error.message.is_empty());
            assert!(!error.message.contains("os error"), "{}", error.message);
        }
    }

    #[test]
    fn a_missing_display_stops_the_encoder_with_a_reason() {
        let display = Display { number: 98, auth: None };
        // With no X server on :98 ffmpeg exits at once, and the reason reaches the caller.
        if let Ok(encoder) = Encoder::spawn(&display, (320, 240), (320, 240), 5) {
            assert!(encoder.wait_for_profile().is_err());
        }
    }
    #[test]
    fn the_grab_is_rate_limited_so_a_key_frame_fits_the_cap() {
        let joined = ffmpeg_args(":0", (1920, 1080), (1920, 1080), 30).join(" ");
        assert!(joined.contains("-maxrate 8000k -bufsize 4096k"), "{joined}");
    }

    /// Encodes three seconds of full-HD noise with the production libx264 options (ffmpeg present
    /// only; skipped without it) and checks that every access unit fits the cap.
    #[test]
    fn full_hd_noise_stays_under_the_access_unit_cap_with_ffmpeg() {
        let Ok(probe) = Command::new("ffmpeg").arg("-version").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status() else {
            return;
        };
        if !probe.success() {
            return;
        }
        let mut args: Vec<String> = ["-hide_banner", "-loglevel", "error", "-nostdin", "-f", "lavfi", "-i", "color=c=gray:s=1920x1080:r=30", "-vf", "noise=alls=100:allf=t", "-t", "3"]
            .iter()
            .map(|arg| arg.to_string())
            .collect();
        args.extend(x264_args(30));
        let output = Command::new("ffmpeg").args(&args).stdin(Stdio::null()).stderr(Stdio::piped()).output().expect("ffmpeg runs");
        assert!(output.status.success(), "ffmpeg failed: {}", String::from_utf8_lossy(&output.stderr));
        let (units, keys, largest) = crate::desktop::h264::unit_summary(&output.stdout);
        eprintln!("ffmpeg 1080p noise: {units} units, {keys} key frames, largest {largest} bytes (cap {})", crate::desktop::h264::MAX_ACCESS_UNIT_BYTES);
        assert!(keys >= 1, "a key frame came out");
        assert!(largest <= crate::desktop::h264::MAX_ACCESS_UNIT_BYTES, "largest unit {largest} bytes is over the cap");
    }
}
