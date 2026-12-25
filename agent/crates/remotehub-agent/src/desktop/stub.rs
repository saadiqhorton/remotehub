//! Desktop stream backend for platforms without one yet (macOS, Windows).
//!
//! The agent compiles everywhere, but the probe always fails, so `desktop.nativeStream` stays
//! false and no `screen.capture` operation is advertised there.

use crate::desktop::{DesktopError, ScreenOptions, ScreenInfo, Session};

const NOT_BUILT: &str = "screen streaming is only built for Linux (X11) so far; this computer cannot share its screen yet";

/// Always reports that the backend is not built on this platform.
pub fn probe() -> Result<(), DesktopError> {
    Err(DesktopError::new(NOT_BUILT))
}

/// Always fails: there is no screen backend on this platform.
pub fn start(_options: ScreenOptions, _cancel: &std::sync::atomic::AtomicBool) -> Result<(Session, ScreenInfo), DesktopError> {
    Err(DesktopError::new(NOT_BUILT))
}

pub fn session_present() -> bool {
    false
}
