//! Linux desktop backend: X11 (SAA-315).
//!
//! Screen: ffmpeg `x11grab` + `libx264` (see `capture`). Input: XTEST over an `x11rb` connection
//! (see `input`). The display is found in the signed-in user's session (see `display`).
//!
//! A Wayland backend is a second implementation of the same `ScreenCapture` and `InputInjector`
//! pair, selected in [`start`] and [`probe`] before this X11 path.
//!
//! Resolution changes: the root window can change size while a stream runs. The stream keeps the
//! size it started with (`screen.start` reported it and the viewer is decoding at that size), so
//! the grab is restarted at the new size and scaled to the original stream size. The picture
//! then stretches if the aspect ratio changed. The contract has no event for a new stream size.

pub mod capture;
pub mod display;
pub mod input;
pub mod wayland;
pub mod wlroots;

use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::{Duration, Instant};

use x11rb::connection::Connection;
use x11rb::protocol::xproto::ConnectionExt as _;

use crate::desktop::h264::codec_string;
use crate::desktop::{DesktopError, ScreenCapture, ScreenEvent, ScreenInfo, ScreenOptions, Session};

use capture::Encoder;
use display::{Conn, Display};
use input::XtestInput;

/// How often the root window's size is checked while a stream runs.
const GEOMETRY_POLL: Duration = Duration::from_millis(500);
/// Grab restarts allowed in ten seconds. More means the display is flapping, so the stream ends.
const MAX_RESTARTS_PER_TEN_SECONDS: usize = 5;

pub fn session_present() -> bool {
    wlroots::socket().is_some()
}

/// Whether this host can share the desktop now. The error says what is missing.
pub fn probe() -> Result<(), DesktopError> {
    if wayland::is_session() {
        return if wlroots::supported() { wlroots::probe() } else { wayland::probe() };
    }
    capture::ffmpeg_capabilities()?;
    display::connect()?;
    Ok(())
}

/// Start capture and input for the signed-in user's desktop: the portal on Wayland, else X11.
/// `cancel` ends a consent dialog that is still waiting for an answer; X11 never waits on one.
pub fn start(options: ScreenOptions, cancel: &AtomicBool) -> Result<(Session, ScreenInfo), DesktopError> {
    if wayland::is_session() {
        return if wlroots::supported() { wlroots::start(options) } else { wayland::start(options, cancel) };
    }
    capture::ffmpeg_capabilities()?;
    let (display, conn) = display::connect()?;
    let conn = Arc::new(conn);
    let root = conn.setup().roots[0].root;
    let input_size = root_size(&conn, root)?;
    let output = output_size(input_size, options.max_width);
    let fps = options.max_fps;
    let encoder = Encoder::spawn(&display, input_size, output, fps)?;
    let profile = encoder.wait_for_profile()?;
    let info = ScreenInfo { width: output.0, height: output.1, codec: codec_string(profile) };
    let input = XtestInput::new(Arc::clone(&conn), root)?;
    let screen = X11Screen {
        conn,
        root,
        display,
        output,
        fps,
        input_size,
        encoder: Some(encoder),
        last_check: Instant::now(),
        restarts: Vec::new(),
        failure: None,
    };
    Ok((Session::new(Box::new(screen), Box::new(input)), info))
}

/// The stream size for a screen: at most `max_width` wide, keeping the aspect ratio, with even
/// dimensions (H.264 4:2:0 needs them) and at least 2 pixels each way.
pub fn output_size(input: (u32, u32), max_width: u32) -> (u32, u32) {
    let (mut width, mut height) = (input.0.max(1), input.1.max(1));
    if width > max_width {
        height = (u64::from(height) * u64::from(max_width) / u64::from(width)) as u32;
        width = max_width;
    }
    (even(width), even(height))
}

fn even(value: u32) -> u32 {
    (value & !1).max(2)
}

fn root_size(conn: &Conn, root: u32) -> Result<(u32, u32), DesktopError> {
    let reply = conn
        .get_geometry(root)
        .map_err(|error| DesktopError::new(format!("the X display stopped answering: {error}")))?
        .reply()
        .map_err(|error| DesktopError::new(format!("the X display stopped answering: {error}")))?;
    Ok((u32::from(reply.width), u32::from(reply.height)))
}

/// The screen half of a session: the encoder, restarted when the root window changes size.
pub struct X11Screen {
    conn: Arc<Conn>,
    root: u32,
    display: Display,
    /// The stream size. Fixed for the whole session.
    output: (u32, u32),
    fps: u32,
    /// The size the current grab reads.
    input_size: (u32, u32),
    encoder: Option<Encoder>,
    last_check: Instant,
    restarts: Vec<Instant>,
    failure: Option<String>,
}

impl X11Screen {
    /// Restart the grab at `size` if the root window has changed. Returns false when the
    /// restart budget is spent.
    fn restart_at(&mut self, size: (u32, u32)) -> bool {
        let now = Instant::now();
        self.restarts.retain(|at| now.duration_since(*at) < Duration::from_secs(10));
        if self.restarts.len() >= MAX_RESTARTS_PER_TEN_SECONDS {
            return false;
        }
        self.restarts.push(now);
        self.encoder = None; // stops the old ffmpeg before the new one starts
        match Encoder::spawn(&self.display, size, self.output, self.fps) {
            Ok(encoder) => {
                self.encoder = Some(encoder);
                self.input_size = size;
                true
            }
            Err(error) => {
                self.failure = Some(error.message);
                false
            }
        }
    }

    fn check_geometry(&mut self) -> Result<(), String> {
        if self.last_check.elapsed() < GEOMETRY_POLL {
            return Ok(());
        }
        self.last_check = Instant::now();
        let size = root_size(&self.conn, self.root).map_err(|error| error.message)?;
        if size != self.input_size && !self.restart_at(size) {
            return Err(self.failure.take().unwrap_or_else(|| "the screen changed size too often to follow".to_string()));
        }
        Ok(())
    }
}

impl ScreenCapture for X11Screen {
    fn try_next(&mut self) -> Option<ScreenEvent> {
        if let Some(reason) = self.failure.take() {
            return Some(ScreenEvent::End(reason));
        }
        if let Err(reason) = self.check_geometry() {
            return Some(ScreenEvent::End(reason));
        }
        let encoder = self.encoder.as_ref()?;
        match encoder.pop()? {
            ScreenEvent::End(reason) => {
                // A resize can stop ffmpeg before the poll sees it. Restart quietly in that case.
                match root_size(&self.conn, self.root) {
                    Ok(size) if size != self.input_size && self.restart_at(size) => None,
                    _ => Some(ScreenEvent::End(reason)),
                }
            }
            frame => Some(frame),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stream_size_fits_the_limit_and_keeps_even_dimensions() {
        assert_eq!(output_size((1024, 768), 1920), (1024, 768));
        assert_eq!(output_size((3840, 2160), 1920), (1920, 1080));
        assert_eq!(output_size((1366, 768), 1920), (1366, 768));
        assert_eq!(output_size((1001, 601), 1920), (1000, 600), "odd sizes round down to even");
        assert_eq!(output_size((4000, 1), 1920), (1920, 2), "never below two pixels");
    }

    #[test]
    fn the_real_server_reports_a_root_window_size() {
        // Runs only where an X display is reachable (the test container). Elsewhere it is a no-op.
        if std::env::var_os("DISPLAY").is_none() {
            return;
        }
        let Ok((_, conn)) = display::connect() else { return };
        let conn = Arc::new(conn);
        let root = conn.setup().roots[0].root;
        let (width, height) = root_size(&conn, root).expect("root geometry");
        assert!(width > 0 && height > 0);
    }
}
