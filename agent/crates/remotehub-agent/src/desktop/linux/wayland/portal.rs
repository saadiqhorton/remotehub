//! The xdg-desktop-portal client for the Wayland backend (SAA-316).
//!
//! Interfaces used, from the upstream specs in flatpak/xdg-desktop-portal `data/`:
//!
//! * `org.freedesktop.portal.RemoteDesktop` (CreateSession, SelectDevices, Start, Notify*)
//! * `org.freedesktop.portal.ScreenCast` (SelectSources, OpenPipeWireRemote)
//! * `org.freedesktop.portal.Request` (Response signal, Close) and `Session` (Close)
//!
//! One RemoteDesktop session carries both: ScreenCast sources are selected on it, a single
//! `RemoteDesktop.Start` shows the consent dialog and returns the granted devices and the
//! screen streams, and `ScreenCast.OpenPipeWireRemote` gives the PipeWire socket. Input uses the
//! `Notify*` D-Bus methods, which the spec allows when libei (`ConnectToEIS`) is not used.
//!
//! Every portal call that asks the person something returns a Request handle, and the answer
//! arrives later as a `Response` signal. The subscription is set up before the call, using a
//! `handle_token` chosen here, so an answer cannot be missed.

use std::collections::HashMap;
use std::os::unix::io::{FromRawFd, IntoRawFd, OwnedFd as StdOwnedFd};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_io::Timer;
use futures_util::future::{select, Either};
use futures_util::StreamExt;
use zbus::blocking::{Connection, ConnectionBuilder};
use zbus::zvariant::{OwnedFd, OwnedObjectPath, OwnedValue, Value};
use zbus::{Message, Proxy};

use crate::desktop::DesktopError;

pub const PORTAL_NAME: &str = "org.freedesktop.portal.Desktop";
pub const PORTAL_PATH: &str = "/org/freedesktop/portal/desktop";
const REMOTE: &str = "org.freedesktop.portal.RemoteDesktop";
const SCREEN_CAST: &str = "org.freedesktop.portal.ScreenCast";
const REQUEST: &str = "org.freedesktop.portal.Request";
const SESSION: &str = "org.freedesktop.portal.Session";

/// RemoteDesktop `AvailableDeviceTypes` / `devices` bits (spec: KEYBOARD 1, POINTER 2).
pub const DEVICE_KEYBOARD: u32 = 1;
pub const DEVICE_POINTER: u32 = 2;
/// ScreenCast `AvailableSourceTypes` / `types` bit for a monitor (spec: MONITOR 1).
pub const SOURCE_MONITOR: u32 = 1;
/// ScreenCast cursor mode bits (spec: Hidden 1, Embedded 2, Metadata 4).
const CURSOR_HIDDEN: u32 = 1;
const CURSOR_EMBEDDED: u32 = 2;
/// Persist mode 2: the permission lasts until revoked, so a restore token is returned.
const PERSIST_UNTIL_REVOKED: u32 = 2;

/// How long the person at the computer has to answer the consent dialog.
pub const CONSENT_TIMEOUT: Duration = Duration::from_secs(120);
/// How often a waiting request checks for cancellation and the deadline.
const WAIT_TICK: Duration = Duration::from_millis(200);

static TOKEN_COUNTER: AtomicU64 = AtomicU64::new(0);

/// The session bus address: `DBUS_SESSION_BUS_ADDRESS`, else the standard per-user socket.
pub fn session_bus_address() -> Result<String, DesktopError> {
    if let Some(value) = std::env::var_os("DBUS_SESSION_BUS_ADDRESS").filter(|value| !value.is_empty()) {
        return Ok(value.to_string_lossy().into_owned());
    }
    let runtime = std::env::var_os("XDG_RUNTIME_DIR")
        .filter(|value| !value.is_empty())
        .ok_or_else(|| DesktopError::new("no desktop session bus for this user (DBUS_SESSION_BUS_ADDRESS and XDG_RUNTIME_DIR are not set)"))?;
    Ok(format!("unix:path={}/bus", runtime.to_string_lossy()))
}

/// What the person at the computer granted, and the stream to capture.
pub struct Grant {
    pub session: Arc<PortalSession>,
    /// PipeWire node id of the selected screen (deprecated for targeting, kept for old clients).
    pub node_id: u32,
    /// `pipewire-serial` when the portal sends it: the id that PipeWire targeting prefers.
    pub serial: Option<u64>,
    /// Logical size of the selected screen, in the coordinates `NotifyPointerMotionAbsolute` uses.
    pub size: (u32, u32),
    /// The PipeWire remote socket. Ownership passes to the caller.
    pub pipewire_fd: StdOwnedFd,
    /// A token to restore this grant next time, when the portal allowed persisting it.
    pub restore_token: Option<String>,
}

/// An open RemoteDesktop session. Dropping the last reference asks the portal to close it.
pub struct PortalSession {
    pub conn: Connection,
    pub path: OwnedObjectPath,
}

impl Drop for PortalSession {
    fn drop(&mut self) {
        let _ = self.conn.call_method(Some(PORTAL_NAME), self.path.as_str(), Some(SESSION), "Close", &());
    }
}

/// A connection to the desktop portal on the signed-in user's session bus.
pub struct Portal {
    conn: Connection,
    unique: String,
}

impl Portal {
    pub fn connect() -> Result<Portal, DesktopError> {
        let address = session_bus_address()?;
        let conn = ConnectionBuilder::address(address.as_str())
            .and_then(|builder| builder.build())
            .map_err(|error| DesktopError::new(format!("the desktop session bus cannot be reached: {error}")))?;
        let unique = conn
            .unique_name()
            .map(|name| name.as_str().trim_start_matches(':').replace('.', "_"))
            .ok_or_else(|| DesktopError::new("the desktop session bus gave no name to this agent"))?;
        Ok(Portal { conn, unique })
    }

    /// Checks that the portal offers what the backend needs: keyboard and pointer control and
    /// monitor screen casting. Each failure says what is missing.
    pub fn check_support(&self) -> Result<(), DesktopError> {
        let devices = self.property(REMOTE, "AvailableDeviceTypes")?;
        if devices & (DEVICE_KEYBOARD | DEVICE_POINTER) != (DEVICE_KEYBOARD | DEVICE_POINTER) {
            return Err(DesktopError::new(
                "the desktop portal on this computer cannot send keyboard and mouse input; this compositor or portal backend lacks RemoteDesktop input support",
            ));
        }
        let sources = self.property(SCREEN_CAST, "AvailableSourceTypes")?;
        if sources & SOURCE_MONITOR == 0 {
            return Err(DesktopError::new("the desktop portal on this computer cannot share a whole screen (no monitor source)"));
        }
        Ok(())
    }

    fn property(&self, interface: &str, name: &str) -> Result<u32, DesktopError> {
        let reply = self
            .conn
            .call_method(Some(PORTAL_NAME), PORTAL_PATH, Some("org.freedesktop.DBus.Properties"), "Get", &(interface, name))
            .map_err(|error| {
                // A portal without the interface answers Properties.Get with InvalidArgs
                // ("No such interface"), not with an Unknown* error, so both are read here.
                let missing = matches!(&error, zbus::Error::MethodError(name, detail, _)
                    if name.as_str() == "org.freedesktop.DBus.Error.InvalidArgs"
                        && detail.as_deref().map(|text| text.starts_with("No such ")).unwrap_or(false));
                if missing {
                    unsupported_portal()
                } else {
                    portal_error(error, "reading its capabilities")
                }
            })?;
        let value: OwnedValue = reply.body().map_err(|error| portal_error_text(error, "reading its capabilities"))?;
        u32::try_from(value).map_err(|_| DesktopError::new(format!("the desktop portal reported an unexpected {name}")))
    }

    /// Asks the person to allow screen and keyboard/pointer sharing, and waits for the answer.
    /// `restore` is a token from an earlier grant; when the portal accepts it, no dialog appears.
    /// `cancel` ends the wait early (the Request is closed, so the dialog goes away).
    /// The whole grant gets one CONSENT_TIMEOUT, counted from this call: a silent portal cannot
    /// hold the start past that, whichever of its requests it is stuck on.
    pub fn request_grant(&self, restore: Option<&str>, cancel: &AtomicBool) -> Result<Grant, DesktopError> {
        let deadline = Instant::now() + CONSENT_TIMEOUT;
        let session_token = next_token("session");
        let created = self.request(REMOTE, "CreateSession", |token| {
            let mut options = options_with(token);
            options.insert("session_handle_token", Value::from(session_token.clone()));
            (options,)
        }, cancel, deadline)?;
        let session_path = created
            .results
            .get("session_handle")
            .and_then(|value| String::try_from(value.clone()).ok())
            .ok_or_else(|| DesktopError::new("the desktop portal did not open a session"))?;
        let session = OwnedObjectPath::try_from(session_path.as_str())
            .map_err(|_| DesktopError::new("the desktop portal returned a bad session handle"))?;
        let portal_session = Arc::new(PortalSession { conn: self.conn.clone(), path: session.clone() });

        // SelectDevices: keyboard and pointer, persisted with a restore token when allowed.
        let selected = self.request(REMOTE, "SelectDevices", |token| {
            let mut options = options_with(token);
            options.insert("types", Value::from(DEVICE_KEYBOARD | DEVICE_POINTER));
            options.insert("persist_mode", Value::from(PERSIST_UNTIL_REVOKED));
            if let Some(restore) = restore {
                options.insert("restore_token", Value::from(restore.to_string()));
            }
            (session.clone(), options)
        }, cancel, deadline);
        check_answer(&selected?, "choosing keyboard and mouse control")?;

        // ScreenCast sources on the same session. Persistence is not set here: the spec says a
        // remote desktop session persists only through RemoteDesktop.SelectDevices.
        let cursor = if self.cursor_embedded_supported()? { CURSOR_EMBEDDED } else { CURSOR_HIDDEN };
        let sources = self.request(SCREEN_CAST, "SelectSources", |token| {
            let mut options = options_with(token);
            options.insert("types", Value::from(SOURCE_MONITOR));
            options.insert("multiple", Value::from(false));
            options.insert("cursor_mode", Value::from(cursor));
            (session.clone(), options)
        }, cancel, deadline);
        check_answer(&sources?, "choosing which screen to share")?;

        // Start: the consent dialog. This is the answer that waits on the person.
        let started = self.request(REMOTE, "Start", |token| {
            (session.clone(), String::new(), options_with(token))
        }, cancel, deadline)?;
        match started.response {
            0 => {}
            1 => return Err(DesktopError::new("the person on this computer declined screen and keyboard sharing")),
            _ => return Err(DesktopError::new("the desktop portal ended the screen sharing request without allowing it")),
        }
        let devices = started
            .results
            .get("devices")
            .and_then(|value| u32::try_from(value.clone()).ok())
            .unwrap_or(0);
        if devices & (DEVICE_KEYBOARD | DEVICE_POINTER) != (DEVICE_KEYBOARD | DEVICE_POINTER) {
            return Err(DesktopError::new(
                "the person on this computer allowed screen sharing without keyboard and mouse control, so remote control cannot start",
            ));
        }
        let restore_token = started
            .results
            .get("restore_token")
            .and_then(|value| String::try_from(value.clone()).ok())
            .filter(|value| !value.is_empty());
        let (node_id, serial, size) = first_stream(&started.results)?;

        let pipewire = self
            .conn
            .call_method(Some(PORTAL_NAME), PORTAL_PATH, Some(SCREEN_CAST), "OpenPipeWireRemote", &(session.clone(), HashMap::<&str, Value>::new()))
            .map_err(|error| portal_error(error, "opening the screen stream"))?;
        let fd: OwnedFd = pipewire.body().map_err(|error| portal_error_text(error, "opening the screen stream"))?;
        // SAFETY: `into_raw_fd` gives up zvariant's ownership and nothing else holds this
        // descriptor, so the std owner created here is the only one that will close it.
        let pipewire_fd = unsafe { StdOwnedFd::from_raw_fd(fd.into_raw_fd()) };

        Ok(Grant { session: portal_session, node_id, serial, size, pipewire_fd, restore_token })
    }

    fn cursor_embedded_supported(&self) -> Result<bool, DesktopError> {
        Ok(self.property(SCREEN_CAST, "AvailableCursorModes").map(|modes| modes & CURSOR_EMBEDDED != 0).unwrap_or(false))
    }

    /// Calls a portal method that returns a Request handle, then waits for its Response.
    /// The handle is predicted from `handle_token`, so the subscription is in place first.
    fn request<B, F>(&self, interface: &str, method: &str, body: F, cancel: &AtomicBool, deadline: Instant) -> Result<Answer, DesktopError>
    where
        F: FnOnce(&str) -> B,
        B: zbus::zvariant::export::serde::Serialize + zbus::zvariant::DynamicType,
    {
        let token = next_token("req");
        let expected = format!("/org/freedesktop/portal/desktop/request/{}/{}", self.unique, token);
        let stream_path = expected.clone();
        let args = body(&token);
        let subscription = self.subscribe(&stream_path)?;
        let reply = self
            .conn
            .call_method(Some(PORTAL_NAME), PORTAL_PATH, Some(interface), method, &args)
            .map_err(|error| portal_error(error, "asking the person on this computer"))?;
        let handle: OwnedObjectPath = reply.body().map_err(|error| portal_error_text(error, "asking the person on this computer"))?;
        let mut subscription = subscription;
        if handle.as_str() != expected {
            // The spec allows a different handle; subscribe to it as the spec recommends.
            subscription = self.subscribe(handle.as_str())?;
        }
        match wait_for_response(&mut subscription, cancel, deadline) {
            Wait::Answered(message) => {
                let (response, results): (u32, HashMap<String, OwnedValue>) = message
                    .body()
                    .map_err(|error| DesktopError::new(format!("the desktop portal sent an answer this agent cannot read: {error}")))?;
                Ok(Answer { response, results })
            }
            Wait::TimedOut => {
                self.close_request(handle.as_str());
                Err(DesktopError::new("nobody answered the screen sharing request on this computer within two minutes"))
            }
            Wait::Cancelled => {
                self.close_request(handle.as_str());
                Err(DesktopError::new("screen sharing was stopped before the person on this computer answered"))
            }
            Wait::Closed => Err(DesktopError::new("the desktop portal stopped answering the screen sharing request")),
        }
    }

    fn subscribe(&self, path: &str) -> Result<zbus::SignalStream<'static>, DesktopError> {
        let proxy: Proxy<'static> = zbus::blocking::Proxy::new(&self.conn, PORTAL_NAME, path.to_string(), REQUEST)
            .map(|proxy| proxy.into_inner())
            .map_err(|error| DesktopError::new(format!("the desktop portal request cannot be watched: {error}")))?;
        async_io::block_on(proxy.receive_signal("Response"))
            .map_err(|error| DesktopError::new(format!("the desktop portal request cannot be watched: {error}")))
    }

    fn close_request(&self, path: &str) {
        let _ = self.conn.call_method(Some(PORTAL_NAME), path, Some(REQUEST), "Close", &());
    }
}

/// The parts of a Response the backend reads.
pub struct Answer {
    pub response: u32,
    pub results: HashMap<String, OwnedValue>,
}

enum Wait {
    Answered(Arc<Message>),
    TimedOut,
    Cancelled,
    Closed,
}

/// Waits for the next Response on `stream`, checking `cancel` and `deadline` between short ticks.
/// The wait never blocks other traffic on the connection.
fn wait_for_response(stream: &mut zbus::SignalStream<'static>, cancel: &AtomicBool, deadline: Instant) -> Wait {
    async_io::block_on(async {
        loop {
            if cancel.load(Ordering::SeqCst) {
                return Wait::Cancelled;
            }
            if Instant::now() >= deadline {
                return Wait::TimedOut;
            }
            match select(stream.next(), Timer::after(WAIT_TICK)).await {
                Either::Left((Some(message), _)) => return Wait::Answered(message),
                Either::Left((None, _)) => return Wait::Closed,
                Either::Right(_) => {}
            }
        }
    })
}

fn check_answer(answer: &Answer, step: &str) -> Result<(), DesktopError> {
    match answer.response {
        0 => Ok(()),
        1 => Err(DesktopError::new(format!("the person on this computer declined screen sharing while {step}"))),
        _ => Err(DesktopError::new(format!("the desktop portal stopped while {step}"))),
    }
}

/// The first screen the person selected: node id, PipeWire serial, and logical size.
fn first_stream(results: &HashMap<String, OwnedValue>) -> Result<(u32, Option<u64>, (u32, u32)), DesktopError> {
    let streams = results
        .get("streams")
        .cloned()
        .ok_or_else(|| DesktopError::new("the person on this computer did not select a screen to share"))?;
    let streams: Vec<(u32, HashMap<String, OwnedValue>)> = streams
        .try_into()
        .map_err(|_| DesktopError::new("the desktop portal sent a screen list this agent cannot read"))?;
    let (node_id, props) = streams
        .into_iter()
        .next()
        .ok_or_else(|| DesktopError::new("the person on this computer did not select a screen to share"))?;
    let serial = props.get("pipewire-serial").and_then(|value| u64::try_from(value.clone()).ok());
    let size = props
        .get("size")
        .and_then(|value| <(i32, i32)>::try_from(value.clone()).ok())
        .filter(|(w, h)| *w > 0 && *h > 0)
        .map(|(w, h)| (w as u32, h as u32))
        .ok_or_else(|| DesktopError::new("the desktop portal did not report the size of the selected screen"))?;
    Ok((node_id, serial, size))
}

fn options_with(token: &str) -> HashMap<&'static str, Value<'static>> {
    let mut options = HashMap::new();
    options.insert("handle_token", Value::from(token.to_string()));
    options
}

fn next_token(kind: &str) -> String {
    let n = TOKEN_COUNTER.fetch_add(1, Ordering::SeqCst);
    format!("rh_{kind}_{}_{n}", std::process::id())
}

/// Maps a D-Bus error from the portal into words a person can act on.
fn portal_error(error: zbus::Error, doing: &str) -> DesktopError {
    if let zbus::Error::MethodError(name, detail, _) = &error {
        let name = name.as_str();
        if name == "org.freedesktop.DBus.Error.ServiceUnknown" || name == "org.freedesktop.DBus.Error.NameHasNoOwner" {
            return DesktopError::new("the desktop portal (xdg-desktop-portal) is not running on this computer, so the screen cannot be shared");
        }
        if matches!(
            name,
            "org.freedesktop.DBus.Error.UnknownMethod"
                | "org.freedesktop.DBus.Error.UnknownInterface"
                | "org.freedesktop.DBus.Error.UnknownProperty"
                | "org.freedesktop.DBus.Error.UnknownObject"
        ) {
            return unsupported_portal();
        }
        let text = detail.clone().unwrap_or_default();
        return DesktopError::new(format!("the desktop portal failed while {doing}: {text}"));
    }
    DesktopError::new(format!("the desktop portal failed while {doing}: {error}"))
}

/// The portal is running but offers no RemoteDesktop (for example a wlroots or other portal backend).
fn unsupported_portal() -> DesktopError {
    DesktopError::new(
        "the desktop portal on this computer does not offer remote desktop control; this compositor or portal backend lacks RemoteDesktop support",
    )
}

fn portal_error_text(error: zbus::Error, doing: &str) -> DesktopError {
    DesktopError::new(format!("the desktop portal failed while {doing}: {error}"))
}

#[cfg(test)]
mod fake_portal_tests {
    //! Runs the portal client against `agent/tests/fixtures/fake_portal.py` on a private session
    //! bus (SAA-316). Opt-in: `REMOTEHUB_FAKE_PORTAL=1`, with `FAKE_PORTAL_CONTROL` (the mode file)
    //! and `FAKE_PORTAL_LOG` (the call log) set, and `DBUS_SESSION_BUS_ADDRESS` pointing at the bus.
    use std::fs;
    use std::path::PathBuf;
    use std::thread;

    use super::*;
    use super::super::input::PortalInput;
    use crate::desktop::{InputEvent, InputInjector};

    fn paths() -> Option<(PathBuf, PathBuf)> {
        if std::env::var_os("REMOTEHUB_FAKE_PORTAL").is_none() {
            return None;
        }
        let control = PathBuf::from(std::env::var_os("FAKE_PORTAL_CONTROL")?);
        let log = PathBuf::from(std::env::var_os("FAKE_PORTAL_LOG")?);
        Some((control, log))
    }

    #[test]
    fn consent_input_restore_denial_and_cancel_against_a_fake_portal() {
        let Some((control, log)) = paths() else { return };
        let calls = || fs::read_to_string(&log).unwrap_or_default();
        let set_mode = |mode: &str| fs::write(&control, mode).expect("control file");
        let portal = Portal::connect().expect("the private session bus");
        portal.check_support().expect("the fake portal offers keyboard, pointer and monitors");

        // 1. Accepted: the dialog is answered and the grant carries the stream and a restore token.
        set_mode("allow");
        let idle = AtomicBool::new(false);
        let grant = portal.request_grant(None, &idle).expect("granted");
        assert_eq!((grant.node_id, grant.serial, grant.size), (42, Some(4242), (1920, 1080)));
        assert_eq!(grant.restore_token.as_deref(), Some("tok-1"));
        assert!(calls().contains("start dialog allow"), "the dialog was shown: {}", calls());
        assert!(calls().contains("select-devices types=3 persist=2 restore=-"), "{}", calls());
        assert!(calls().contains("select-sources types=1 cursor=2"), "embedded cursor when offered: {}", calls());
        assert!(!calls().contains("screencast-persistence-used"), "persistence only through RemoteDesktop");
        assert!(calls().contains("open-pipewire-remote"));
        drop(grant.pipewire_fd);

        // Input goes only through the portal's Notify calls; held keys and buttons are released.
        let mut input = PortalInput::new(Arc::clone(&grant.session), grant.node_id, grant.size);
        input
            .apply(&[
                InputEvent::Move { x: 0.5, y: 0.5 },
                InputEvent::Button { button: 0, down: true },
                InputEvent::Key { code: "KeyA".into(), down: true },
                InputEvent::Wheel { dx: 0, dy: 2 },
            ])
            .expect("input sent");
        drop(input);
        let after = calls();
        assert!(after.contains("motion 42 960.0 540.0"), "{after}");
        assert!(after.contains("button 0x110 1"), "{after}");
        assert!(after.contains("keysym 0x61 1"), "{after}");
        assert!(after.contains("axis 0 2"), "{after}");
        assert!(after.contains("button 0x110 0"), "a held button is released on drop: {after}");
        assert!(after.contains("keysym 0x61 0"), "a held key is released on drop: {after}");

        // 2. The restore token from grant 1 starts the session without a dialog.
        let restored = portal.request_grant(Some("tok-1"), &idle).expect("restored");
        assert!(calls().contains("select-devices types=3 persist=2 restore=tok-1"), "{}", calls());
        assert!(calls().contains("start restored"), "no dialog for a valid restore token: {}", calls());
        assert_eq!(restored.restore_token.as_deref(), Some("tok-2"), "a new token replaces the used one");

        // 3. Declined on the computer: a plain refusal.
        set_mode("deny");
        let refused = portal.request_grant(None, &idle).err().expect("declined");
        assert!(refused.message.contains("declined"), "{}", refused.message);

        // 4. No answer, then a stop: the wait ends and the Request is closed (so the dialog goes away).
        set_mode("hang");
        let stop = Arc::new(AtomicBool::new(false));
        let stopper = Arc::clone(&stop);
        thread::spawn(move || {
            thread::sleep(Duration::from_secs(1));
            stopper.store(true, Ordering::SeqCst);
        });
        let started = Instant::now();
        let cancelled = portal.request_grant(None, &stop).err().expect("stopped");
        assert!(cancelled.message.contains("stopped before"), "{}", cancelled.message);
        assert!(started.elapsed() < Duration::from_secs(30), "the stop ends the wait at once");
        assert!(calls().contains("request-close"), "the portal request is closed on stop: {}", calls());

        // 5. The whole backend start: a granted dialog, then the PipeWire step. The fake gives a
        // socket that is not PipeWire, so the pipeline fails there and says so in plain words.
        set_mode("allow");
        let whole = super::super::start(crate::desktop::ScreenOptions::default(), &idle);
        match whole {
            Ok(_) => panic!("the fake PipeWire socket cannot carry a stream"),
            Err(error) => println!("start after consent: {}", error.message),
        }
    }
}
