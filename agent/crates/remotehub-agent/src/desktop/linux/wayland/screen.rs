//! The screen encoder for the Wayland backend: `gst-launch-1.0` reads the PipeWire stream the
//! portal granted and writes H.264 (SAA-316).
//!
//! PipeWire source, from the real `gst-inspect-1.0 pipewiresrc` (gstreamer 1.22, plugin version
//! 0.3.65): `fd` is "The fd to connect with", so the portal's PipeWire socket is handed over as
//! the child's stdin and read with `fd=0`. `target-object` is "The source name/serial to connect
//! to", which takes the `pipewire-serial` the portal sends (or the node id when it does not).
//! The deprecated `path` property is not used.
//!
//! Encoder: `x264enc` with zero-latency settings, no B-frames, AUD on, and SPS/PPS repeated on
//! each key frame, the same contract the X11 path meets with ffmpeg (`desktop::h264`).

use std::os::unix::io::OwnedFd;
use std::process::{Command, Stdio};

use super::super::capture::Encoder;
use crate::desktop::{DesktopError, ScreenCapture, ScreenEvent};

/// The source element for a granted stream. `fd` 0 is the PipeWire socket the child inherits.
pub fn pipewire_source(target: u64) -> String {
    format!("pipewiresrc fd=0 target-object={target} do-timestamp=true")
}

/// The full gst-launch description: source, scale to `output`, limit to `fps`, H.264 out.
/// Pure, so the options are checked by unit tests and by a real encode of a test source.
pub fn pipeline(source: &str, output: (u32, u32), fps: u32) -> String {
    format!(
        "{source} ! videoconvert ! videoscale ! video/x-raw,width={w},height={h} \
         ! videorate ! video/x-raw,framerate={fps}/1 \
         ! x264enc tune=zerolatency speed-preset=ultrafast bframes=0 key-int-max={gop} aud=true \
         pass=cbr bitrate={kbps} vbv-buf-capacity={vbv_ms} \
         ! h264parse config-interval=-1 \
         ! video/x-h264,stream-format=byte-stream,alignment=au,profile=baseline \
         ! fdsink fd=1",
        w = output.0,
        h = output.1,
        fps = fps,
        gop = fps * 2,
        kbps = crate::desktop::h264::VBV_MAXRATE_KBPS,
        vbv_ms = crate::desktop::h264::VBV_BUFFER_MS,
    )
}

/// Whether the GStreamer parts the stream needs are installed. The error names the packages.
pub fn check_tools() -> Result<(), DesktopError> {
    for tool in ["gst-launch-1.0", "gst-inspect-1.0"] {
        match Command::new(tool).arg("--version").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status() {
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Err(DesktopError::new(
                    "GStreamer is not installed on this computer, and the screen cannot be shared without it (for example: sudo apt install gstreamer1.0-tools gstreamer1.0-pipewire gstreamer1.0-plugins-good gstreamer1.0-plugins-ugly gstreamer1.0-plugins-bad)",
                ))
            }
            Err(error) => return Err(DesktopError::new(format!("GStreamer could not run: {error}"))),
        }
    }
    for element in ["pipewiresrc", "videoscale", "videorate", "x264enc", "h264parse"] {
        let found = Command::new("gst-inspect-1.0")
            .arg(element)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|status| status.success())
            .unwrap_or(false);
        if !found {
            return Err(DesktopError::new(format!(
                "GStreamer on this computer has no {element} element, so the screen cannot be shared (for example: sudo apt install gstreamer1.0-pipewire gstreamer1.0-plugins-good gstreamer1.0-plugins-ugly gstreamer1.0-plugins-bad)"
            )));
        }
    }
    Ok(())
}

/// The running capture. Dropping it stops gst-launch and closes the PipeWire socket.
pub struct PipeWireScreen {
    encoder: Encoder,
}

impl PipeWireScreen {
    /// Start the pipeline on `fd`, the portal's PipeWire socket, for the stream `target`.
    pub fn start(fd: OwnedFd, target: u64, output: (u32, u32), fps: u32) -> Result<PipeWireScreen, DesktopError> {
        Self::start_with_source(fd, &pipewire_source(target), output, fps)
    }

    /// Start with an explicit source element. The fd is still stdin, so a test source that ignores
    /// it works the same way. Production uses [`PipeWireScreen::start`].
    pub fn start_with_source(fd: OwnedFd, source: &str, output: (u32, u32), fps: u32) -> Result<PipeWireScreen, DesktopError> {
        let description = pipeline(source, output, fps);
        // gst-launch-1.0 takes the description as separate arguments, one per token: a single
        // argument holding the whole line is a syntax error. The pipeline has no spaces inside a token.
        let mut command = Command::new("gst-launch-1.0");
        command.arg("-q").args(description.split_whitespace()).stdin(Stdio::from(fd));
        let encoder = Encoder::from_command(command, "gst-launch-1.0", fps)?;
        Ok(PipeWireScreen { encoder })
    }

    /// Wait for the first SPS, which gives the codec string.
    pub fn wait_for_profile(&self) -> Result<crate::desktop::h264::Profile, DesktopError> {
        self.encoder.wait_for_profile()
    }
}

impl ScreenCapture for PipeWireScreen {
    fn try_next(&mut self) -> Option<ScreenEvent> {
        self.encoder.pop()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_pipewire_source_reads_the_inherited_socket_and_the_target_stream() {
        assert_eq!(pipewire_source(57), "pipewiresrc fd=0 target-object=57 do-timestamp=true");
    }

    /// Runs the production pipeline on a test pattern and checks the H.264 it writes. Skipped when
    /// GStreamer is not installed (the CI build machines do not have it).
    #[test]
    fn the_pipeline_writes_baseline_h264_with_delimiters_and_key_frames() {
        let Ok(probe) = Command::new("gst-launch-1.0").arg("--version").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status() else {
            return;
        };
        if !probe.success() {
            return;
        }
        let description = pipeline("videotestsrc num-buffers=60 is-live=false", (320, 240), 15);
        let output = Command::new("gst-launch-1.0")
            .arg("-q")
            .args(description.split_whitespace())
            .stdin(Stdio::null())
            .stderr(Stdio::piped())
            .output()
            .expect("gst-launch-1.0 runs");
        assert!(output.status.success(), "pipeline failed: {}", String::from_utf8_lossy(&output.stderr));
        let mut splitter = crate::desktop::h264::AccessUnitSplitter::new();
        let mut units = splitter.push(&output.stdout);
        units.extend(splitter.finish());
        assert!(units.len() >= 30, "about one unit per frame, got {}", units.len());
        assert!(units.iter().any(|unit| unit.key), "at least one key frame");
        for unit in &units {
            // Each access unit opens with an access unit delimiter (NAL type 9).
            assert_eq!(unit.data.get(4).map(|byte| byte & 0x1f), Some(9), "unit starts with an AUD");
        }
        let profile = splitter.profile().expect("an SPS was seen");
        assert_eq!(profile[0], 66, "profile_idc 66 is Baseline");
    }

    #[test]
    fn the_pipeline_scales_limits_and_encodes_for_zero_latency_baseline() {
        let text = pipeline("videotestsrc", (1024, 768), 15);
        for required in [
            "videoscale ! video/x-raw,width=1024,height=768",
            "framerate=15/1",
            "tune=zerolatency",
            "speed-preset=ultrafast",
            "bframes=0",
            "key-int-max=30",
            "pass=cbr",
            "bitrate=8000",
            "vbv-buf-capacity=512",
            "aud=true",
            "config-interval=-1",
            "stream-format=byte-stream,alignment=au,profile=baseline",
            "fdsink fd=1",
        ] {
            assert!(text.contains(required), "missing {required} in {text}");
        }
        assert!(text.starts_with("videotestsrc ! videoconvert"), "{text}");
    }
    /// The production pipeline on full-HD snow (noise), real GStreamer; skipped without it. Every
    /// access unit must fit the cap, or the browser would never get a picture.
    #[test]
    fn full_hd_noise_stays_under_the_access_unit_cap_with_gstreamer() {
        let Ok(probe) = Command::new("gst-launch-1.0").arg("--version").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status() else {
            return;
        };
        if !probe.success() {
            return;
        }
        let description = pipeline("videotestsrc pattern=snow num-buffers=90 is-live=false", (1920, 1080), 30);
        let output = Command::new("gst-launch-1.0")
            .arg("-q")
            .args(description.split_whitespace())
            .stdin(Stdio::null())
            .stderr(Stdio::piped())
            .output()
            .expect("gst-launch-1.0 runs");
        assert!(output.status.success(), "pipeline failed: {}", String::from_utf8_lossy(&output.stderr));
        let (units, keys, largest) = crate::desktop::h264::unit_summary(&output.stdout);
        eprintln!("gstreamer 1080p noise: {units} units, {keys} key frames, largest {largest} bytes (cap {})", crate::desktop::h264::MAX_ACCESS_UNIT_BYTES);
        assert!(keys >= 1, "a key frame came out");
        assert!(largest <= crate::desktop::h264::MAX_ACCESS_UNIT_BYTES, "largest unit {largest} bytes is over the cap");
    }
}
