//! Wayland compositors of the wlroots family (Hyprland, Sway, river and others): the screen is
//! copied with `zwlr_screencopy_manager_v1` and input goes through the virtual pointer and virtual
//! keyboard protocols. No portal, no approval dialog, and no VNC server.
//!
//! Their desktop portals have no RemoteDesktop interface, so the portal backend cannot serve them.
//! GNOME and KDE lack these protocols, so they keep using the portal.
//!
//! The first output the compositor announces is shared. A rotated output is sent as the panel
//! holds it, not turned upright.

pub mod input;
pub mod screen;

use std::env;
use std::ffi::OsStr;
use std::fs::{self, File, OpenOptions};
use std::os::unix::fs::{FileTypeExt, OpenOptionsExt};
use std::os::unix::net::UnixStream;
#[cfg(test)]
use std::os::unix::net::UnixListener;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use wayland_client::globals::{registry_queue_init, GlobalList, GlobalListContents};
use wayland_client::protocol::wl_registry::WlRegistry;
use wayland_client::{Connection, Dispatch, EventQueue, QueueHandle};

use super::output_size;
use crate::desktop::{DesktopError, ScreenInfo, ScreenOptions, Session};

const NEEDED: [&str; 3] = ["zwlr_screencopy_manager_v1", "zwlr_virtual_pointer_manager_v1", "zwp_virtual_keyboard_manager_v1"];

/// The Wayland socket of the signed-in user's session, if something is listening on it:
/// `WAYLAND_DISPLAY`, else a `wayland-N` socket in `XDG_RUNTIME_DIR`. The second form matters for
/// the background service, which can start before the compositor has told systemd where it is.
/// A session that says it is X11 is never searched: a compositor nested inside it is not the desktop.
pub fn socket() -> Option<PathBuf> {
    socket_from(
        env::var_os("WAYLAND_DISPLAY").as_deref(),
        env::var_os("XDG_RUNTIME_DIR").as_deref().map(Path::new),
        env::var_os("XDG_SESSION_TYPE").as_deref(),
    )
}

fn socket_from(display: Option<&OsStr>, runtime: Option<&Path>, session: Option<&OsStr>) -> Option<PathBuf> {
    let listening = |path: &Path| UnixStream::connect(path).is_ok();
    if let Some(display) = display.filter(|value| !value.is_empty()) {
        let display = Path::new(display);
        let path = if display.is_absolute() { display.to_path_buf() } else { runtime?.join(display) };
        return listening(&path).then_some(path);
    }
    if session.is_some_and(|kind| kind == "x11") {
        return None;
    }
    let mut found: Vec<PathBuf> = fs::read_dir(runtime?)
        .ok()?
        .flatten()
        .filter(|entry| {
            let name = entry.file_name();
            let number = name.to_str().and_then(|name| name.strip_prefix("wayland-"));
            number.is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
                && entry.file_type().is_ok_and(|kind| kind.is_socket())
        })
        .map(|entry| entry.path())
        .filter(|path| listening(path))
        .collect();
    found.sort();
    found.pop()
}

/// One connection to the compositor, with its globals listed.
pub struct Compositor<S> {
    pub conn: Connection,
    pub queue: EventQueue<S>,
    pub globals: GlobalList,
}

pub fn connect<S>() -> Result<Compositor<S>, DesktopError>
where
    S: Dispatch<WlRegistry, GlobalListContents> + 'static,
{
    let path = socket().ok_or_else(|| DesktopError::new("no graphical session for this user"))?;
    let failed = |error: &dyn std::fmt::Display| DesktopError::new(format!("the desktop session could not be reached: {error}"));
    let stream = UnixStream::connect(&path).map_err(|error| failed(&error))?;
    let conn = Connection::from_socket(stream).map_err(|error| failed(&error))?;
    let (globals, queue) = registry_queue_init::<S>(&conn).map_err(|error| failed(&error))?;
    Ok(Compositor { conn, queue, globals })
}

/// Whether the compositor offers screen copy, a virtual pointer and a virtual keyboard.
pub fn supported() -> bool {
    let Ok(compositor) = connect::<Listing>() else { return false };
    compositor.globals.contents().with_list(|list| NEEDED.iter().all(|name| list.iter().any(|global| global.interface == *name)))
}

struct Listing;

impl Dispatch<WlRegistry, GlobalListContents> for Listing {
    fn event(_: &mut Self, _: &WlRegistry, _: <WlRegistry as wayland_client::Proxy>::Event, _: &GlobalListContents, _: &Connection, _: &QueueHandle<Self>) {}
}

/// An unnamed file in memory to share with the compositor.
pub fn shared_file() -> std::io::Result<File> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let dir = env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).unwrap_or_else(env::temp_dir);
    let path = dir.join(format!("remotehub-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    let file = OpenOptions::new().read(true).write(true).create_new(true).mode(0o600).open(&path)?;
    fs::remove_file(&path)?;
    Ok(file)
}

pub fn probe() -> Result<(), DesktopError> {
    screen::check_tools()?;
    screen::Grabber::open().map(drop)
}

pub fn start(options: ScreenOptions) -> Result<(Session, ScreenInfo), DesktopError> {
    screen::check_tools()?;
    let grabber = screen::Grabber::open()?;
    let input = input::VirtualInput::new()?;
    let size = grabber.size();
    let output = output_size(size, options.max_width);
    let screen = screen::CopyScreen::start(grabber, output, options.max_fps)?;
    let profile = screen.wait_for_profile()?;
    let info = ScreenInfo { width: output.0, height: output.1, codec: crate::desktop::h264::codec_string(profile) };
    Ok((Session::new(Box::new(screen), Box::new(input)), info))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn runtime_dir(name: &str) -> PathBuf {
        let dir = env::temp_dir().join(format!("rh-wl-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_named_display_counts_only_once_something_listens_on_it() {
        let dir = runtime_dir("named");
        let named = Some(OsStr::new("wayland-1"));
        assert_eq!(socket_from(named, Some(&dir), None), None, "not created yet");
        let listener = UnixListener::bind(dir.join("wayland-1")).unwrap();
        assert_eq!(socket_from(named, Some(&dir), None), Some(dir.join("wayland-1")));
        assert_eq!(socket_from(Some(dir.join("wayland-1").as_os_str()), None, None), Some(dir.join("wayland-1")));
        drop(listener);
        assert_eq!(socket_from(named, Some(&dir), None), None, "a socket left behind");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn without_a_name_only_a_live_socket_outside_an_x11_session_counts() {
        let dir = runtime_dir("found");
        fs::write(dir.join("wayland-0"), "not a socket").unwrap();
        drop(UnixListener::bind(dir.join("wayland-2")).unwrap());
        assert_eq!(socket_from(None, Some(&dir), None), None);
        let _listener = UnixListener::bind(dir.join("wayland-1")).unwrap();
        assert_eq!(socket_from(Some(OsStr::new("")), Some(&dir), None), Some(dir.join("wayland-1")));
        assert_eq!(socket_from(None, Some(&dir), Some(OsStr::new("x11"))), None);
        let _ = fs::remove_dir_all(&dir);
    }
}

/// Against a live wlroots compositor (opt-in, see `agent/tests/wlroots-desktop.sh`): a terminal
/// running `cat > $REMOTEHUB_TYPED` fills the screen, on a green background.
#[cfg(test)]
mod real {
    use std::io::Write;
    use std::time::{Duration, Instant};

    use crate::desktop::{self, InputEvent, ScreenEvent, ScreenOptions};

    fn collect(session: &mut desktop::Session, time: Duration, into: &mut Vec<u8>) -> usize {
        let until = Instant::now() + time;
        let mut frames = 0;
        while Instant::now() < until {
            match session.try_next() {
                Some(ScreenEvent::Frame(unit)) => {
                    into.extend_from_slice(&unit.data);
                    frames += 1;
                }
                Some(ScreenEvent::End(reason)) => panic!("the stream ended: {reason}"),
                None => std::thread::sleep(Duration::from_millis(5)),
            }
        }
        frames
    }

    #[test]
    fn a_real_compositor_is_captured_and_typed_into() {
        if std::env::var_os("REMOTEHUB_REAL_WLROOTS").is_none() {
            return;
        }
        let typed = std::env::var("REMOTEHUB_TYPED").expect("REMOTEHUB_TYPED");
        desktop::probe().expect("probe");
        let (mut session, info) = desktop::start(ScreenOptions { max_width: 960, max_fps: 30 }, &Default::default()).expect("start");
        let mut video = Vec::new();
        let frames = collect(&mut session, Duration::from_secs(2), &mut video);
        eprintln!("{}x{} {} with {frames} frames in two seconds", info.width, info.height, info.codec);
        assert!(frames >= 20, "only {frames} frames");

        let key = |code: &str, down| InputEvent::Key { code: code.into(), down };
        let press = |code: &str| [key(code, true), key(code, false)];
        let mut events = vec![InputEvent::Move { x: 0.5, y: 0.5 }, InputEvent::Button { button: 0, down: true }, InputEvent::Button { button: 0, down: false }];
        for code in ["KeyH", "KeyI", "Space", "Digit4", "Slash", "Numpad7"] {
            events.extend(press(code));
        }
        events.push(key("ShiftLeft", true));
        events.extend(press("KeyA"));
        events.extend(press("Digit1"));
        events.push(key("ShiftLeft", false));
        events.extend(press("CapsLock"));
        events.extend(press("KeyB"));
        events.extend(press("CapsLock"));
        events.extend(press("Enter"));
        session.input(&events).expect("input");
        collect(&mut session, Duration::from_secs(1), &mut video);
        assert_eq!(std::fs::read_to_string(&typed).expect("typed file"), "hi 4/7A!B\n");
        std::fs::File::create(format!("{typed}.h264")).and_then(|mut file| file.write_all(&video)).expect("save the stream");
    }
}
