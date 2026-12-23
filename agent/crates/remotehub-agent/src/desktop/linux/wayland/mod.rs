//! Linux Wayland backend: xdg-desktop-portal RemoteDesktop and ScreenCast over D-Bus, with
//! PipeWire frames from `gst-launch-1.0` (SAA-316).
//!
//! Selected when the session is Wayland (see `linux::mod`). It fills the same
//! `ScreenCapture` and `InputInjector` seam as the X11 backend, and nothing outside
//! `desktop::linux` changes for it.
//!
//! Consent: the first start shows a dialog on the computer. The wait runs on the agent's worker
//! thread, not the connection loop, and ends on the answer, a timeout (two minutes), or a stop.
//! A restore token from an accepted grant is kept in a private file under the user's home, so the
//! next start can skip the dialog when the portal still honours it. The file holds a credential
//! that can start remote control, so it is written 0600 in a 0700 directory and deleted when the
//! portal returns no new token.

pub mod input;
pub mod portal;
pub mod screen;

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;

use super::output_size;
use crate::desktop::{DesktopError, ScreenInfo, ScreenOptions, Session};
use crate::local_auth;

/// `~/.remotehub/desktop-restore-token`, from `HOME`.
const RESTORE_RELATIVE: &str = ".remotehub/desktop-restore-token";

/// Whether this session is Wayland: a Wayland display is named, or the session type says so.
pub fn is_session() -> bool {
    let set = |name: &str| std::env::var_os(name).filter(|value| !value.is_empty()).is_some();
    set("WAYLAND_DISPLAY") || std::env::var("XDG_SESSION_TYPE").map(|value| value == "wayland").unwrap_or(false)
}

/// Whether the portal and the tools can share the screen now. The error says what is missing.
pub fn probe() -> Result<(), DesktopError> {
    screen::check_tools()?;
    portal::Portal::connect()?.check_support()
}

/// Ask for the grant (dialog on the computer unless a restore token applies), then start the
/// PipeWire capture and the portal input. `cancel` ends a pending dialog.
pub fn start(options: ScreenOptions, cancel: &AtomicBool) -> Result<(Session, ScreenInfo), DesktopError> {
    screen::check_tools()?;
    let portal = portal::Portal::connect()?;
    portal.check_support()?;
    let restore = load_restore_token();
    let grant = portal.request_grant(restore.as_deref(), cancel)?;
    match &grant.restore_token {
        Some(token) => store_restore_token(token),
        None => forget_restore_token(),
    }
    let output = output_size(grant.size, options.max_width);
    let fps = options.max_fps;
    let target = grant.serial.unwrap_or(u64::from(grant.node_id));
    let screen = screen::PipeWireScreen::start(grant.pipewire_fd, target, output, fps)?;
    let profile = screen.wait_for_profile()?;
    let info = ScreenInfo { width: output.0, height: output.1, codec: crate::desktop::h264::codec_string(profile) };
    let input = input::PortalInput::new(grant.session, grant.node_id, grant.size);
    Ok((Session::new(Box::new(screen), Box::new(input)), info))
}

fn restore_path() -> Option<PathBuf> {
    std::env::var_os("HOME").filter(|value| !value.is_empty()).map(|home| restore_path_under(&PathBuf::from(home)))
}

fn restore_path_under(home: &std::path::Path) -> PathBuf {
    home.join(RESTORE_RELATIVE)
}

fn load_restore_token_at(path: &std::path::Path) -> Option<String> {
    let text = fs::read_to_string(path).ok()?;
    let token = text.trim().to_string();
    (!token.is_empty()).then_some(token)
}

fn store_restore_token_at(path: &std::path::Path, token: &str) {
    // A failed write only means the next start asks again; the grant itself is still live.
    let _ = local_auth::write_token_file(path, token);
}

fn forget_restore_token_at(path: &std::path::Path) {
    let _ = fs::remove_file(path);
}

fn load_restore_token() -> Option<String> {
    load_restore_token_at(&restore_path()?)
}

fn store_restore_token(token: &str) {
    if let Some(path) = restore_path() {
        store_restore_token_at(&path, token);
    }
}

fn forget_restore_token() {
    if let Some(path) = restore_path() {
        forget_restore_token_at(&path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_restore_token_is_a_private_file_that_is_replaced_and_forgotten() {
        let home = std::env::temp_dir().join(format!("rh-restore-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&home);
        let path = restore_path_under(&home);
        assert_eq!(load_restore_token_at(&path), None, "no file, no token");
        store_restore_token_at(&path, "tok-a");
        assert_eq!(load_restore_token_at(&path).as_deref(), Some("tok-a"));
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "readable and writable by the owner only");
        }
        store_restore_token_at(&path, "tok-b");
        assert_eq!(load_restore_token_at(&path).as_deref(), Some("tok-b"), "a new token replaces the old one");
        forget_restore_token_at(&path);
        assert_eq!(load_restore_token_at(&path), None, "forgotten when the portal returns none");
        let _ = fs::remove_dir_all(&home);
    }
}
