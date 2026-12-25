//! Screen frames by `zwlr_screencopy_manager_v1`, encoded by one ffmpeg process.
//!
//! The compositor writes each frame into a shared memory file, the agent reads it back and pipes
//! the raw pixels to ffmpeg, which writes the same H.264 the X11 path does.

use std::io::Write;
use std::os::fd::AsFd;
use std::os::unix::fs::FileExt;
use std::process::{ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use wayland_client::globals::GlobalListContents;
use wayland_client::protocol::{wl_buffer::WlBuffer, wl_output::WlOutput, wl_registry::WlRegistry, wl_seat::WlSeat, wl_shm, wl_shm::WlShm, wl_shm_pool::WlShmPool};
use wayland_client::{delegate_noop, Connection, Dispatch, QueueHandle, WEnum};
use wayland_protocols_wlr::screencopy::v1::client::zwlr_screencopy_frame_v1::{self, ZwlrScreencopyFrameV1};
use wayland_protocols_wlr::screencopy::v1::client::zwlr_screencopy_manager_v1::ZwlrScreencopyManagerV1;

use super::{connect, shared_file, Compositor};
use super::super::capture::{x264_args, Encoder};
use crate::desktop::{DesktopError, ScreenCapture, ScreenEvent};

/// How long one frame may take before the capture is given up.
const FRAME_WAIT: Duration = Duration::from_secs(5);
/// The largest frame accepted: 8K at four bytes a pixel.
const MAX_FRAME_BYTES: u64 = 7680 * 4320 * 4;

/// Whether ffmpeg with libx264 is installed. The error says how to get it.
pub fn check_tools() -> Result<(), DesktopError> {
    let result = Command::new("ffmpeg").args(["-hide_banner", "-encoders"]).stdin(Stdio::null()).stderr(Stdio::null()).output();
    match result {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Err(DesktopError::new(
            "ffmpeg is not installed on this computer, and the screen cannot be shared without it (Arch: sudo pacman -S ffmpeg; Debian and Ubuntu: sudo apt install ffmpeg)",
        )),
        Err(error) => Err(DesktopError::new(format!("ffmpeg could not run: {error}"))),
        Ok(output) if !String::from_utf8_lossy(&output.stdout).contains("libx264") => {
            Err(DesktopError::new("ffmpeg on this computer has no libx264 H.264 encoder"))
        }
        Ok(_) => Ok(()),
    }
}

/// How the compositor lays out a frame.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Layout {
    pub width: u32,
    pub height: u32,
    pub stride: u32,
    pub format: wl_shm::Format,
}

/// The ffmpeg name for a 32-bit shared memory format (little-endian byte order).
pub fn pixel_format(format: wl_shm::Format) -> Option<&'static str> {
    Some(match format {
        wl_shm::Format::Xrgb8888 => "bgr0",
        wl_shm::Format::Argb8888 => "bgra",
        wl_shm::Format::Xbgr8888 => "rgb0",
        wl_shm::Format::Abgr8888 => "rgba",
        wl_shm::Format::Xrgb2101010 | wl_shm::Format::Argb2101010 => "x2rgb10le",
        wl_shm::Format::Xbgr2101010 | wl_shm::Format::Abgr2101010 => "x2bgr10le",
        _ => return None,
    })
}

/// Copy `raw` (rows of `stride` bytes) into `packed` without row padding, bottom row first when
/// the compositor says the picture is upside down.
pub fn pack_rows(raw: &[u8], layout: Layout, upside_down: bool, packed: &mut Vec<u8>) {
    let row = layout.width as usize * 4;
    packed.clear();
    let rows = raw.chunks_exact(layout.stride as usize).map(|line| &line[..row]);
    if upside_down {
        rows.rev().for_each(|line| packed.extend_from_slice(line));
    } else {
        rows.for_each(|line| packed.extend_from_slice(line));
    }
}

#[derive(Default)]
struct State {
    offered: Option<Layout>,
    /// Every buffer type has been listed (version 3), so a copy may start.
    listed: bool,
    upside_down: bool,
    done: Option<bool>,
}

/// One connection that copies frames of one output.
pub struct Grabber {
    compositor: Compositor<State>,
    state: State,
    shm: WlShm,
    screencopy: ZwlrScreencopyManagerV1,
    output: WlOutput,
    buffer: Option<(Layout, std::fs::File, WlBuffer)>,
    raw: Vec<u8>,
    layout: Layout,
    pixels: Vec<u8>,
}

impl Grabber {
    /// Connect and copy one frame, which proves capture works and gives the screen size.
    pub fn open() -> Result<Grabber, DesktopError> {
        let compositor = connect::<State>()?;
        let qh = compositor.queue.handle();
        let missing = |what: &str| DesktopError::new(format!("this desktop offers no {what}, so its screen cannot be shared"));
        let shm: WlShm = compositor.globals.bind(&qh, 1..=1, ()).map_err(|_| missing("shared memory"))?;
        let screencopy: ZwlrScreencopyManagerV1 = compositor.globals.bind(&qh, 1..=3, ()).map_err(|_| missing("screen copy"))?;
        let output: WlOutput = compositor.globals.bind(&qh, 1..=2, ()).map_err(|_| missing("screen"))?;
        let empty = Layout { width: 0, height: 0, stride: 0, format: wl_shm::Format::Xrgb8888 };
        let mut grabber = Grabber { compositor, state: State::default(), shm, screencopy, output, buffer: None, raw: Vec::new(), layout: empty, pixels: Vec::new() };
        grabber.grab(&AtomicBool::new(false))?;
        Ok(grabber)
    }

    pub fn size(&self) -> (u32, u32) {
        (self.layout.width, self.layout.height)
    }

    /// Wait until `ready` holds. A round trip always returns, so `stop` and the deadline are seen
    /// even when the compositor has nothing to say (a screen that is switched off).
    fn wait(&mut self, stop: &AtomicBool, ready: fn(&State) -> bool) -> Result<(), DesktopError> {
        let deadline = Instant::now() + FRAME_WAIT;
        loop {
            self.compositor
                .queue
                .roundtrip(&mut self.state)
                .map_err(|error| DesktopError::new(format!("the desktop session ended: {error}")))?;
            if ready(&self.state) {
                return Ok(());
            }
            if stop.load(Ordering::SeqCst) || Instant::now() >= deadline {
                return Err(DesktopError::new("the desktop sent no picture (is the screen switched off?)"));
            }
            thread::sleep(Duration::from_millis(2));
        }
    }

    /// Copy the screen, with the pointer drawn in, into `pixels`.
    pub fn grab(&mut self, stop: &AtomicBool) -> Result<(), DesktopError> {
        let qh = self.compositor.queue.handle();
        self.state = State::default();
        let frame = self.screencopy.capture_output(1, &self.output, &qh, ());
        let result = self.copy_frame(&frame, &qh, stop);
        frame.destroy();
        result
    }

    fn copy_frame(&mut self, frame: &ZwlrScreencopyFrameV1, qh: &QueueHandle<State>, stop: &AtomicBool) -> Result<(), DesktopError> {
        // Version 3 lists several buffer types and then says it is done; older ones send only one.
        if self.screencopy_version() >= 3 {
            self.wait(stop, |state| state.listed || state.done == Some(false))?;
        } else {
            self.wait(stop, |state| state.offered.is_some() || state.done == Some(false))?;
        }
        let Some(layout) = self.state.offered else {
            return Err(DesktopError::new("the desktop refused to copy the screen"));
        };
        let length = u64::from(layout.stride) * u64::from(layout.height);
        if length == 0 || length > MAX_FRAME_BYTES || u64::from(layout.width) * 4 > u64::from(layout.stride) {
            return Err(DesktopError::new("the desktop offered a screen size that cannot be shared"));
        }
        if !matches!(&self.buffer, Some((held, ..)) if *held == layout) {
            let memory = |error: std::io::Error| DesktopError::new(format!("no shared memory for the screen: {error}"));
            let file = shared_file().map_err(memory)?;
            file.set_len(length).map_err(memory)?;
            let pool = self.shm.create_pool(file.as_fd(), length as i32, qh, ());
            let buffer = pool.create_buffer(0, layout.width as i32, layout.height as i32, layout.stride as i32, layout.format, qh, ());
            pool.destroy();
            if let Some((_, _, old)) = self.buffer.replace((layout, file, buffer)) {
                old.destroy();
            }
        }
        let Some((_, file, buffer)) = &self.buffer else { return Ok(()) };
        frame.copy(buffer);
        self.raw.resize(length as usize, 0);
        let file = file.try_clone().map_err(|error| DesktopError::new(format!("the screen could not be read: {error}")))?;
        self.wait(stop, |state| state.done.is_some())?;
        if self.state.done != Some(true) {
            return Err(DesktopError::new("the desktop could not copy the screen"));
        }
        file.read_exact_at(&mut self.raw, 0).map_err(|error| DesktopError::new(format!("the screen could not be read: {error}")))?;
        self.layout = layout;
        pack_rows(&self.raw, layout, self.state.upside_down, &mut self.pixels);
        Ok(())
    }

    fn screencopy_version(&self) -> u32 {
        wayland_client::Proxy::version(&self.screencopy)
    }
}

/// The ffmpeg command line that turns raw frames on stdin into the stream. Pure, for tests.
pub fn ffmpeg_args(format: &str, input: (u32, u32), output: (u32, u32), fps: u32) -> Vec<String> {
    let size = format!("{}x{}", input.0, input.1);
    let rate = fps.to_string();
    let mut args: Vec<String> = ["-hide_banner", "-loglevel", "error", "-probesize", "32", "-analyzeduration", "0", "-f", "rawvideo", "-pix_fmt", format, "-video_size", &size, "-framerate", &rate, "-i", "pipe:0"]
        .iter()
        .map(|arg| arg.to_string())
        .collect();
    if input != output {
        args.push("-vf".into());
        args.push(format!("scale={}:{}", output.0, output.1));
    }
    args.extend(x264_args(fps));
    args
}

/// The running capture: a thread copies frames into ffmpeg at the stream's frame rate.
pub struct CopyScreen {
    encoder: Encoder,
    stop: Arc<AtomicBool>,
}

impl CopyScreen {
    pub fn start(grabber: Grabber, output: (u32, u32), fps: u32) -> Result<CopyScreen, DesktopError> {
        let format = pixel_format(grabber.layout.format)
            .ok_or_else(|| DesktopError::new(format!("the screen uses a pixel format RemoteHub cannot read ({:?})", grabber.layout.format)))?;
        let mut command = Command::new("ffmpeg");
        command.args(ffmpeg_args(format, grabber.size(), output, fps)).stdin(Stdio::piped());
        let mut encoder = Encoder::from_command(command, "ffmpeg", fps)?;
        let stdin = encoder.take_stdin().ok_or_else(|| DesktopError::new("ffmpeg has no input pipe"))?;
        let stop = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&stop);
        thread::spawn(move || feed(grabber, stdin, fps, &flag));
        Ok(CopyScreen { encoder, stop })
    }

    pub fn wait_for_profile(&self) -> Result<crate::desktop::h264::Profile, DesktopError> {
        self.encoder.wait_for_profile()
    }
}

/// Write frames until told to stop or something fails. Closing stdin then ends ffmpeg, which
/// ends the stream. A changed screen size also ends it: the next start reads the new size.
fn feed(mut grabber: Grabber, mut stdin: ChildStdin, fps: u32, stop: &AtomicBool) {
    let interval = Duration::from_secs(1) / fps.max(1);
    let first = grabber.layout;
    let mut next = Instant::now();
    while !stop.load(Ordering::SeqCst) {
        if stdin.write_all(&grabber.pixels).is_err() {
            break;
        }
        next += interval;
        match next.checked_duration_since(Instant::now()) {
            Some(wait) => thread::sleep(wait),
            None => next = Instant::now(),
        }
        if let Err(error) = grabber.grab(stop) {
            eprintln!("{}: screen capture: {error}", crate::config::AGENT_NAME);
            break;
        }
        if grabber.layout != first {
            break;
        }
    }
    let _ = grabber.compositor.conn.flush();
}

impl ScreenCapture for CopyScreen {
    fn try_next(&mut self) -> Option<ScreenEvent> {
        self.encoder.pop()
    }
}

impl Drop for CopyScreen {
    fn drop(&mut self) {
        // The thread is not joined: killing ffmpeg (the encoder's drop) unblocks its write.
        self.stop.store(true, Ordering::SeqCst);
    }
}

impl Dispatch<WlRegistry, GlobalListContents> for State {
    fn event(_: &mut Self, _: &WlRegistry, _: <WlRegistry as wayland_client::Proxy>::Event, _: &GlobalListContents, _: &Connection, _: &QueueHandle<Self>) {}
}

impl Dispatch<ZwlrScreencopyFrameV1, ()> for State {
    fn event(state: &mut Self, _: &ZwlrScreencopyFrameV1, event: zwlr_screencopy_frame_v1::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {
        use zwlr_screencopy_frame_v1::Event;
        match event {
            Event::Buffer { format: WEnum::Value(format), width, height, stride } => {
                state.offered = Some(Layout { width, height, stride, format });
            }
            Event::BufferDone => state.listed = true,
            Event::Flags { flags: WEnum::Value(flags) } => {
                state.upside_down = flags.contains(zwlr_screencopy_frame_v1::Flags::YInvert);
            }
            Event::Ready { .. } => state.done = Some(true),
            Event::Failed => state.done = Some(false),
            _ => {}
        }
    }
}

delegate_noop!(State: ignore WlShm);
delegate_noop!(State: ignore WlOutput);
delegate_noop!(State: ignore WlSeat);
delegate_noop!(State: ignore WlBuffer);
delegate_noop!(State: WlShmPool);
delegate_noop!(State: ZwlrScreencopyManagerV1);

#[cfg(test)]
mod tests {
    use super::*;

    const LAYOUT: Layout = Layout { width: 1, height: 2, stride: 8, format: wl_shm::Format::Xrgb8888 };

    #[test]
    fn row_padding_is_dropped_and_an_upside_down_frame_is_turned_over() {
        let raw = [1, 1, 1, 1, 0, 0, 0, 0, 2, 2, 2, 2, 0, 0, 0, 0];
        let mut packed = Vec::new();
        pack_rows(&raw, LAYOUT, false, &mut packed);
        assert_eq!(packed, [1, 1, 1, 1, 2, 2, 2, 2]);
        pack_rows(&raw, LAYOUT, true, &mut packed);
        assert_eq!(packed, [2, 2, 2, 2, 1, 1, 1, 1]);
    }

    #[test]
    fn frames_are_read_raw_and_encoded_like_the_x11_stream() {
        let joined = ffmpeg_args("bgr0", (2560, 1440), (1920, 1080), 30).join(" ");
        assert!(joined.contains("-f rawvideo -pix_fmt bgr0 -video_size 2560x1440 -framerate 30 -i pipe:0 -vf scale=1920:1080"), "{joined}");
        assert!(joined.ends_with("-f h264 pipe:1"), "{joined}");
        assert_eq!(pixel_format(wl_shm::Format::Xbgr8888), Some("rgb0"));
        assert_eq!(pixel_format(wl_shm::Format::Rgb565), None);
    }
}
