//! Linux Wayland backend: xdg-desktop-portal RemoteDesktop and ScreenCast over D-Bus, with
//! PipeWire frames from `gst-launch-1.0` (SAA-316).
//!
//! Selected when the session is Wayland (see `linux::mod`). It fills the same
//! `ScreenCapture` and `InputInjector` seam as the X11 backend, and nothing outside
//! `desktop::linux` changes for it.
//!
//! Consent: a start shows a dialog on the computer. The wait runs on the agent's worker thread,
//! not the connection loop, and ends on the answer, a timeout (two minutes, for the whole grant),
//! or a stop.
//!
//! Restore token: an accepted grant returns a token that lets a later grant skip the dialog. The
//! token is kept in memory only, for the life of this agent process, so reconnects do not ask
//! again. It is never read from or written to disk by default, because it lets someone start
//! remote control with no dialog. Setting `REMOTEHUB_DESKTOP_PERSIST_RESTORE=1` for the agent
//! opts in to a private file under the user's home (0600 in a 0700 directory), read at the first
//! start and kept up to date. The token is forgotten when the portal returns none.

pub mod input;
pub mod portal;
pub mod screen;

use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Mutex, OnceLock};

use super::output_size;
use crate::desktop::{DesktopError, ScreenInfo, ScreenOptions, Session};
use crate::local_auth;

/// The agent environment variable that opts in to keeping the restore token on disk. Only "1" counts.
pub const PERSIST_RESTORE_ENV: &str = "REMOTEHUB_DESKTOP_PERSIST_RESTORE";

/// `~/.remotehub/desktop-restore-token`, from `HOME`. Used only with the opt-in.
const RESTORE_RELATIVE: &str = ".remotehub/desktop-restore-token";

/// Whether this session is Wayland: a Wayland display is named, or the session type says so.
pub fn is_session() -> bool {
    let set = |name: &str| std::env::var_os(name).filter(|value| !value.is_empty()).is_some();
    set("WAYLAND_DISPLAY") || super::wlroots::socket().is_some() || std::env::var("XDG_SESSION_TYPE").map(|value| value == "wayland").unwrap_or(false)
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
    let tokens = restore_tokens();
    let restore = tokens.load();
    let grant = portal.request_grant(restore.as_deref(), cancel)?;
    match &grant.restore_token {
        Some(token) => tokens.store(token),
        None => tokens.forget(),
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

/// Where the restore token lives: in memory always, and in `file` only when persisting is on.
pub struct RestoreTokens {
    memory: Mutex<Option<String>>,
    file: Option<PathBuf>,
}

impl RestoreTokens {
    pub fn new(file: Option<PathBuf>) -> RestoreTokens {
        RestoreTokens { memory: Mutex::new(None), file }
    }

    /// The token to restore the grant with: the one kept in memory, else (when persisting) the file's.
    pub fn load(&self) -> Option<String> {
        if let Some(token) = self.memory.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone() {
            return Some(token);
        }
        load_restore_token_at(self.file.as_deref()?)
    }

    pub fn store(&self, token: &str) {
        *self.memory.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(token.to_string());
        if let Some(path) = &self.file {
            store_restore_token_at(path, token);
        }
    }

    pub fn forget(&self) {
        *self.memory.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        if let Some(path) = &self.file {
            forget_restore_token_at(path);
        }
    }
}

static RESTORE_TOKENS: OnceLock<RestoreTokens> = OnceLock::new();

/// The process-wide token store. Its file is decided once, from the agent's environment.
fn restore_tokens() -> &'static RestoreTokens {
    RESTORE_TOKENS.get_or_init(|| {
        let file = persist_path(std::env::var_os(PERSIST_RESTORE_ENV).as_deref(), std::env::var_os("HOME").as_deref());
        RestoreTokens::new(file)
    })
}

/// The file to persist the token to: only with the explicit opt-in ("1") and a usable HOME.
pub fn persist_path(opt_in: Option<&OsStr>, home: Option<&OsStr>) -> Option<PathBuf> {
    if opt_in.and_then(OsStr::to_str) != Some("1") {
        return None;
    }
    let home = home.filter(|value| !value.is_empty())?;
    Some(restore_path_under(Path::new(home)))
}

fn restore_path_under(home: &Path) -> PathBuf {
    home.join(RESTORE_RELATIVE)
}

fn load_restore_token_at(path: &Path) -> Option<String> {
    let text = fs::read_to_string(path).ok()?;
    let token = text.trim().to_string();
    (!token.is_empty()).then_some(token)
}

fn store_restore_token_at(path: &Path, token: &str) {
    // A failed write only means the next start asks again; the grant itself is still live.
    let _ = local_auth::write_token_file(path, token);
}

fn forget_restore_token_at(path: &Path) {
    let _ = fs::remove_file(path);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_home(name: &str) -> PathBuf {
        let home = std::env::temp_dir().join(format!("rh-restore-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&home);
        home
    }

    #[test]
    fn by_default_the_token_is_kept_in_memory_and_nothing_is_written_or_read() {
        let home = temp_home("default");
        let path = restore_path_under(&home);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "left-over-from-an-older-agent\n").unwrap();
        // The default: no opt-in, so no file path at all, even with HOME set.
        assert_eq!(persist_path(None, Some(home.as_os_str())), None);
        let tokens = RestoreTokens::new(persist_path(None, Some(home.as_os_str())));
        assert_eq!(tokens.load(), None, "an existing file is not read by default");
        tokens.store("tok-a");
        assert_eq!(tokens.load().as_deref(), Some("tok-a"), "kept for later starts in this process");
        assert_eq!(fs::read_to_string(&path).unwrap(), "left-over-from-an-older-agent\n", "the file is not rewritten");
        tokens.forget();
        assert_eq!(tokens.load(), None, "forgotten when the portal returns none");
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn the_token_survives_a_reconnect_within_the_process_without_a_file() {
        // A reconnect is a new screen.start on the same process: the same store answers it.
        let tokens = RestoreTokens::new(None);
        tokens.store("tok-kept");
        assert_eq!(tokens.load().as_deref(), Some("tok-kept"));
        tokens.store("tok-new");
        assert_eq!(tokens.load().as_deref(), Some("tok-new"), "a new grant's token replaces the old one");
    }

    #[test]
    fn persistence_needs_the_explicit_opt_in_and_a_home() {
        let home = temp_home("optin");
        let home_os = home.as_os_str();
        let expected = restore_path_under(&home);
        assert_eq!(persist_path(Some(OsStr::new("1")), Some(home_os)), Some(expected));
        for value in ["0", "true", "yes", "", " 1"] {
            assert_eq!(persist_path(Some(OsStr::new(value)), Some(home_os)), None, "{value:?} is not the opt-in");
        }
        assert_eq!(persist_path(Some(OsStr::new("1")), None), None, "no HOME, no file");
        assert_eq!(persist_path(Some(OsStr::new("1")), Some(OsStr::new(""))), None, "an empty HOME is no HOME");
    }

    #[test]
    fn with_the_opt_in_the_token_is_a_private_file_read_and_replaced_and_forgotten() {
        let home = temp_home("persist");
        let path = restore_path_under(&home);
        let tokens = RestoreTokens::new(Some(path.clone()));
        assert_eq!(tokens.load(), None, "no file, no token");
        tokens.store("tok-a");
        assert_eq!(load_restore_token_at(&path).as_deref(), Some("tok-a"));
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "readable and writable by the owner only");
        }
        // A later process (fresh store, same file) restores from the file.
        assert_eq!(RestoreTokens::new(Some(path.clone())).load().as_deref(), Some("tok-a"));
        tokens.store("tok-b");
        assert_eq!(load_restore_token_at(&path).as_deref(), Some("tok-b"), "a new token replaces the old one");
        tokens.forget();
        assert_eq!(load_restore_token_at(&path), None, "forgotten when the portal returns none");
        assert_eq!(tokens.load(), None);
        let _ = fs::remove_dir_all(&home);
    }
}
