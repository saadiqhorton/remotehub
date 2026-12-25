//! Native desktop streaming for the `nativeStream` backend (SAA-315).
//!
//! The wire contract lives in `docs/native-stream.md`. This module is the platform-neutral
//! seam: lifecycle code talks only to [`Session`], which pairs a [`ScreenCapture`] (encoded
//! H.264 access units) with an [`InputInjector`] (keyboard and pointer). Each platform
//! provides one backend, selected at compile time:
//!
//! * Linux: X11 (`desktop::linux`): ffmpeg `x11grab` + `libx264`, XTEST input via `x11rb`.
//!   A Wayland backend belongs next to it in `desktop::linux`.
//! * macOS and Windows: `desktop::stub`, which reports that the backend is not built yet,
//!   so the agent never advertises `desktop.nativeStream` there.
//!
//! Everything in this file and in `h264`/`keys` compiles on every platform and is unit tested
//! everywhere. Validation of client input happens in `protocol` before anything reaches a
//! backend, so an invalid event never runs.

pub mod h264;
pub mod keys;

#[cfg(target_os = "linux")]
#[path = "linux/mod.rs"]
mod platform;
#[cfg(not(target_os = "linux"))]
#[path = "stub.rs"]
mod platform;

pub use h264::AccessUnit;

/// Default largest captured width, in pixels, when `screen.start` does not say.
pub const DEFAULT_MAX_WIDTH: u32 = 1920;
/// Default frame rate when `screen.start` does not say.
pub const DEFAULT_MAX_FPS: u32 = 30;
/// Most input events one `screen.input` request may carry.
pub const MAX_INPUT_EVENTS: usize = 64;

/// What `screen.start` asks for, already validated by `protocol`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ScreenOptions {
    pub max_width: u32,
    pub max_fps: u32,
}

impl Default for ScreenOptions {
    fn default() -> ScreenOptions {
        ScreenOptions { max_width: DEFAULT_MAX_WIDTH, max_fps: DEFAULT_MAX_FPS }
    }
}

/// The stream a started capture produces; returned in the `screen.start` result.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScreenInfo {
    pub width: u32,
    pub height: u32,
    /// WebCodecs codec string, for example `avc1.42C01F`.
    pub codec: String,
}

/// A user-safe failure. `message` is plain words that may be shown to the person.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DesktopError {
    pub message: String,
}

impl DesktopError {
    pub fn new(message: impl Into<String>) -> DesktopError {
        DesktopError { message: message.into() }
    }
}

impl std::fmt::Display for DesktopError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for DesktopError {}

/// One validated input event. Coordinates are fractions of the captured screen.
#[derive(Clone, Debug, PartialEq)]
pub enum InputEvent {
    Move { x: f64, y: f64 },
    /// DOM button numbering: 0 left, 1 middle, 2 right.
    Button { button: u8, down: bool },
    /// Notches; positive `dy` is down and positive `dx` is right.
    Wheel { dx: i64, dy: i64 },
    /// DOM `KeyboardEvent.code`, for example `KeyA` or `ArrowLeft`.
    Key { code: String, down: bool },
    ReleaseAll,
}

/// One event from the capture side: a whole access unit, or the reason capture ended.
#[derive(Clone, Debug, PartialEq)]
pub enum ScreenEvent {
    Frame(AccessUnit),
    End(String),
}

/// Encoded screen output for one session.
pub trait ScreenCapture: Send {
    /// The next waiting event, without blocking. Returns `End` once, then `None`.
    fn try_next(&mut self) -> Option<ScreenEvent>;
}

/// Keyboard and pointer injection for one session.
pub trait InputInjector: Send {
    /// Apply a batch. Either every event is applied or none is.
    fn apply(&mut self, events: &[InputEvent]) -> Result<(), DesktopError>;
    /// Release every key and button this session has pressed and not yet released.
    fn release_all(&mut self);
}

/// A running screen capture plus its input path. Dropping it stops the encoder and releases
/// any held keys or buttons, so both `screen.stop` and a lost connection clean up the same way.
pub struct Session {
    screen: Box<dyn ScreenCapture>,
    input: Box<dyn InputInjector>,
}

impl Session {
    pub fn new(screen: Box<dyn ScreenCapture>, input: Box<dyn InputInjector>) -> Session {
        Session { screen, input }
    }

    pub fn try_next(&mut self) -> Option<ScreenEvent> {
        self.screen.try_next()
    }

    pub fn input(&mut self, events: &[InputEvent]) -> Result<(), DesktopError> {
        self.input.apply(events)
    }

    pub fn release_all(&mut self) {
        self.input.release_all();
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.input.release_all();
    }
}

/// Whether this host can run a desktop stream right now. The error says why not, in plain
/// words. Called on every outbound connect, so a session that appears after boot is picked up.
pub fn probe() -> Result<(), DesktopError> {
    platform::probe()
}

/// Start capture and input for the signed-in user's desktop. `cancel` ends a consent dialog that
/// is still waiting; it is set when the stream is stopped or the connection is lost.
pub fn start(options: ScreenOptions, cancel: &std::sync::atomic::AtomicBool) -> Result<(Session, ScreenInfo), DesktopError> {
    platform::start(options, cancel)
}

/// Whether a Wayland session of this user exists right now. It is cheap enough to ask while idle.
pub fn session_present() -> bool {
    platform::session_present()
}

/// Whether this build has a desktop backend at all.
pub const SUPPORTED: bool = cfg!(target_os = "linux");

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    struct FakeScreen {
        events: Vec<ScreenEvent>,
    }

    impl ScreenCapture for FakeScreen {
        fn try_next(&mut self) -> Option<ScreenEvent> {
            if self.events.is_empty() {
                None
            } else {
                Some(self.events.remove(0))
            }
        }
    }

    struct RecordingInput {
        log: Arc<Mutex<Vec<String>>>,
    }

    impl InputInjector for RecordingInput {
        fn apply(&mut self, events: &[InputEvent]) -> Result<(), DesktopError> {
            self.log.lock().unwrap().push(format!("apply {}", events.len()));
            Ok(())
        }

        fn release_all(&mut self) {
            self.log.lock().unwrap().push("release".to_string());
        }
    }

    #[test]
    fn dropping_a_session_releases_held_input() {
        let log = Arc::new(Mutex::new(Vec::new()));
        let session = Session::new(
            Box::new(FakeScreen { events: Vec::new() }),
            Box::new(RecordingInput { log: Arc::clone(&log) }),
        );
        drop(session);
        assert_eq!(*log.lock().unwrap(), ["release"]);
    }

    #[test]
    fn session_forwards_frames_and_input_to_its_parts() {
        let log = Arc::new(Mutex::new(Vec::new()));
        let unit = AccessUnit { key: true, data: vec![0, 0, 0, 1, 9] };
        let mut session = Session::new(
            Box::new(FakeScreen { events: vec![ScreenEvent::Frame(unit.clone()), ScreenEvent::End("done".into())] }),
            Box::new(RecordingInput { log: Arc::clone(&log) }),
        );
        assert_eq!(session.try_next(), Some(ScreenEvent::Frame(unit)));
        assert_eq!(session.try_next(), Some(ScreenEvent::End("done".into())));
        assert_eq!(session.try_next(), None);
        session.input(&[InputEvent::ReleaseAll]).unwrap();
        session.release_all();
        assert_eq!(*log.lock().unwrap(), ["apply 1", "release"]);
    }

    #[test]
    fn default_screen_options_match_the_contract() {
        assert_eq!(ScreenOptions::default(), ScreenOptions { max_width: 1920, max_fps: 30 });
    }
}
