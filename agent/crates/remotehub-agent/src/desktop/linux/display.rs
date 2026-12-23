//! Finding the signed-in user's X display, and connecting to it (SAA-315).
//!
//! The agent runs as a systemd user service, which does not inherit `DISPLAY` or `XAUTHORITY`
//! from the graphical login. So the candidates are, in order:
//!
//! 1. `DISPLAY` and `XAUTHORITY` from the environment (an agent started from a terminal);
//! 2. X servers visible in `/proc`, with the `-auth` file their command line names (a display
//!    manager's server, which the user's session cannot see otherwise);
//! 3. sockets in `/tmp/.X11-unix`, with the usual cookie files.
//!
//! Xwayland runs under a Wayland session. Its X display shows only X applications, not the
//! desktop, so it is named in the error rather than used.

use std::fs;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};

use x11rb::rust_connection::{DefaultStream, RustConnection};
use x11rb_protocol::xauth::Family;

use crate::desktop::DesktopError;

/// The connection type the backend uses.
pub type Conn = RustConnection;

const X11_SOCKET_DIR: &str = "/tmp/.X11-unix";

/// A display that accepted a connection.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Display {
    pub number: u32,
    /// The cookie file that worked, or `None` when the server needed no cookie.
    pub auth: Option<PathBuf>,
}

impl Display {
    /// The name in the form `DISPLAY` uses, for example `:0`.
    pub fn name(&self) -> String {
        format!(":{}", self.number)
    }
}

/// An X server found in the process table.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServerProcess {
    pub number: u32,
    pub auth: Option<PathBuf>,
    pub xwayland: bool,
}

/// Parse a local `DISPLAY` value such as `:0` or `:1.0`. Remote displays (`host:0`) are not
/// supported, because the screen must be on this computer.
pub fn parse_display_name(value: &str) -> Result<u32, String> {
    let rest = value.strip_prefix(':').ok_or_else(|| format!("DISPLAY={value} is not a local display"))?;
    let number = rest.split('.').next().unwrap_or("");
    number
        .parse::<u32>()
        .map_err(|_| format!("DISPLAY={value} is not a display number"))
}

/// X servers in a `/proc`-style tree. Only the command line is read, which every user may read.
pub fn scan_processes(proc_root: &Path) -> Vec<ServerProcess> {
    let Ok(entries) = fs::read_dir(proc_root) else { return Vec::new() };
    let mut found = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        if !name.to_string_lossy().chars().all(|c| c.is_ascii_digit()) {
            continue;
        }
        let Ok(raw) = fs::read(entry.path().join("cmdline")) else { continue };
        let args: Vec<String> = raw
            .split(|byte| *byte == 0)
            .filter(|arg| !arg.is_empty())
            .map(|arg| String::from_utf8_lossy(arg).into_owned())
            .collect();
        if let Some(server) = server_from_args(&args) {
            found.push(server);
        }
    }
    found
}

/// Recognise an X server from its argument vector.
pub fn server_from_args(args: &[String]) -> Option<ServerProcess> {
    let program = args.first()?;
    let basename = program.rsplit('/').next().unwrap_or(program);
    let xwayland = basename.starts_with("Xwayland");
    if !xwayland && !basename.starts_with('X') {
        return None;
    }
    let number = args.iter().skip(1).find_map(|arg| {
        let rest = arg.strip_prefix(':')?;
        rest.split('.').next()?.parse::<u32>().ok()
    })?;
    let auth = args
        .windows(2)
        .find(|pair| pair[0] == "-auth")
        .map(|pair| PathBuf::from(&pair[1]));
    Some(ServerProcess { number, auth, xwayland })
}

/// Display numbers with a socket in `dir` (`X0`, `X1`, ...).
pub fn scan_sockets(dir: &Path) -> Vec<u32> {
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
    let mut numbers: Vec<u32> = entries
        .flatten()
        .filter_map(|entry| entry.file_name().to_string_lossy().strip_prefix('X')?.parse::<u32>().ok())
        .collect();
    numbers.sort_unstable();
    numbers
}

/// Find the entry in an Xauthority file (libXau format) that matches this connection.
///
/// The file is a sequence of entries, each `family:u16 be`, then four length-prefixed (`u16 be`)
/// fields: address, display number, protocol name, protocol data. An empty display number or a
/// wildcard family or address matches any value, as x11rb's own lookup does.
pub fn xauth_lookup(bytes: &[u8], family: Family, address: &[u8], number: u32) -> Option<(Vec<u8>, Vec<u8>)> {
    let display = number.to_string();
    let mut rest = bytes;
    while rest.len() >= 2 {
        let entry_family = Family::from(u16::from_be_bytes([rest[0], rest[1]]));
        rest = &rest[2..];
        let entry_address = take_counted(&mut rest)?;
        let entry_number = take_counted(&mut rest)?;
        let name = take_counted(&mut rest)?;
        let data = take_counted(&mut rest)?;
        let family_matches = entry_family == Family::WILD || entry_family == family;
        let address_matches = entry_family == Family::WILD || entry_address == address;
        let number_matches = entry_number.is_empty() || entry_number == display.as_bytes();
        if family_matches && address_matches && number_matches {
            return Some((name, data));
        }
    }
    None
}

fn take_counted(rest: &mut &[u8]) -> Option<Vec<u8>> {
    if rest.len() < 2 {
        return None;
    }
    let len = usize::from(u16::from_be_bytes([rest[0], rest[1]]));
    *rest = &rest[2..];
    if rest.len() < len {
        return None;
    }
    let value = rest[..len].to_vec();
    *rest = &rest[len..];
    Some(value)
}

/// Cookie files a user session commonly has, most specific first.
fn default_auth_files(home: Option<&Path>, uid: Option<u32>, runtime: Option<&Path>) -> Vec<PathBuf> {
    let mut files = Vec::new();
    if let Some(path) = std::env::var_os("XAUTHORITY").filter(|value| !value.is_empty()) {
        files.push(PathBuf::from(path));
    }
    if let Some(home) = home {
        files.push(home.join(".Xauthority"));
    }
    if let Some(runtime) = runtime {
        files.push(runtime.join("gdm").join("Xauthority"));
    }
    if let Some(uid) = uid {
        files.push(PathBuf::from(format!("/run/user/{uid}/gdm/Xauthority")));
    }
    files.dedup();
    files
}

/// Connect to display `number`, trying the given cookie files and then no cookie at all.
fn open(number: u32, auth_files: &[PathBuf]) -> Result<(Conn, Option<PathBuf>), String> {
    let socket = PathBuf::from(format!("{X11_SOCKET_DIR}/X{number}"));
    let mut last_error = String::from("no cookie file matched");
    let attempts = auth_files.iter().map(|path| Some(path.clone())).chain(std::iter::once(None));
    for attempt in attempts {
        let stream = UnixStream::connect(&socket).map_err(|error| format!("{}: {error}", socket.display()))?;
        let (stream, (family, address)) = DefaultStream::from_unix_stream(stream).map_err(|error| error.to_string())?;
        let (name, data) = match &attempt {
            Some(path) => match fs::read(path).ok().and_then(|bytes| xauth_lookup(&bytes, family, &address, number)) {
                Some(found) => found,
                None => {
                    last_error = format!("{} has no entry for this display", path.display());
                    continue;
                }
            },
            None => (Vec::new(), Vec::new()),
        };
        match RustConnection::connect_to_stream_with_auth_info(stream, 0, name, data) {
            Ok(conn) => return Ok((conn, attempt)),
            Err(error) => last_error = error.to_string(),
        }
    }
    Err(last_error)
}

/// The display this user's session draws on, connected and ready. Errors explain, in plain words,
/// what is missing.
pub fn connect() -> Result<(Display, Conn), DesktopError> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let runtime = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from);
    let uid = current_uid();
    let shared_files = default_auth_files(home.as_deref(), uid, runtime.as_deref());

    let mut candidates: Vec<(u32, Vec<PathBuf>)> = Vec::new();
    let mut xwayland_only = false;
    let mut problems: Vec<String> = Vec::new();

    if let Some(value) = std::env::var_os("DISPLAY").filter(|value| !value.is_empty()) {
        match parse_display_name(&value.to_string_lossy()) {
            Ok(number) => candidates.push((number, shared_files.clone())),
            Err(reason) => problems.push(reason),
        }
    }
    for server in scan_processes(Path::new("/proc")) {
        if server.xwayland {
            xwayland_only = true;
            continue;
        }
        let mut files: Vec<PathBuf> = server.auth.into_iter().collect();
        files.extend(shared_files.iter().cloned());
        candidates.push((server.number, files));
    }
    for number in scan_sockets(Path::new(X11_SOCKET_DIR)) {
        candidates.push((number, shared_files.clone()));
    }

    for (number, files) in unique_candidates(candidates) {
        match open(number, &files) {
            Ok((conn, auth)) => return Ok((Display { number, auth }, conn)),
            Err(reason) => problems.push(format!(":{number}: {reason}")),
        }
    }

    if xwayland_only {
        return Err(DesktopError::new(
            "this session runs Wayland. The only X display is Xwayland, which shows X applications but not the desktop, so the desktop cannot be shared yet",
        ));
    }
    if std::env::var_os("WAYLAND_DISPLAY").is_some() && problems.is_empty() {
        return Err(DesktopError::new(
            "this session runs Wayland and has no X11 display, so the desktop cannot be shared yet",
        ));
    }
    if problems.is_empty() {
        return Err(DesktopError::new(
            "no graphical session for this user: no X display was found (DISPLAY is not set and no X server is running for this user)",
        ));
    }
    Err(DesktopError::new(format!("could not connect to the X display: {}", problems.join("; "))))
}

/// Drop only exact repeats of a (display number, cookie files) pair, keeping the first. A display
/// number seen twice with different cookie files is kept both times: the first may be a shared
/// cookie that the server rejects while the second, from the server's own `-auth` file, works.
fn unique_candidates(candidates: Vec<(u32, Vec<PathBuf>)>) -> Vec<(u32, Vec<PathBuf>)> {
    let mut unique: Vec<(u32, Vec<PathBuf>)> = Vec::new();
    for candidate in candidates {
        if !unique.contains(&candidate) {
            unique.push(candidate);
        }
    }
    unique
}

fn current_uid() -> Option<u32> {
    let status = fs::read_to_string("/proc/self/status").ok()?;
    status
        .lines()
        .find_map(|line| line.strip_prefix("Uid:"))
        .and_then(|rest| rest.split_whitespace().next())
        .and_then(|uid| uid.parse().ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(family: u16, address: &[u8], number: &[u8], name: &[u8], data: &[u8]) -> Vec<u8> {
        let mut out = family.to_be_bytes().to_vec();
        for field in [address, number, name, data] {
            out.extend_from_slice(&(field.len() as u16).to_be_bytes());
            out.extend_from_slice(field);
        }
        out
    }

    #[test]
    fn display_names_must_be_local_numbers() {
        assert_eq!(parse_display_name(":0"), Ok(0));
        assert_eq!(parse_display_name(":12.1"), Ok(12));
        assert!(parse_display_name("remote:0").is_err());
        assert!(parse_display_name(":x").is_err());
    }

    #[test]
    fn x_servers_are_recognised_with_their_cookie_file() {
        let args: Vec<String> = ["/usr/lib/xorg/Xorg", ":0", "-seat", "seat0", "-auth", "/run/user/1000/gdm/Xauthority"]
            .iter()
            .map(|arg| arg.to_string())
            .collect();
        let server = server_from_args(&args).expect("an X server");
        assert_eq!(server.number, 0);
        assert_eq!(server.auth, Some(PathBuf::from("/run/user/1000/gdm/Xauthority")));
        assert!(!server.xwayland);

        let xwayland: Vec<String> = ["/usr/bin/Xwayland", ":1", "-auth", "/run/user/1000/.mutter-Xwaylandauth.ABC"]
            .iter()
            .map(|arg| arg.to_string())
            .collect();
        assert!(server_from_args(&xwayland).expect("Xwayland").xwayland);

        let not_x: Vec<String> = ["/usr/bin/bash", ":0"].iter().map(|arg| arg.to_string()).collect();
        assert_eq!(server_from_args(&not_x), None, "only X servers count");
    }

    #[test]
    fn xauth_entries_match_by_family_address_and_display() {
        let mut file = entry(256, b"host", b"0", b"MIT-MAGIC-COOKIE-1", &[1, 2, 3]);
        file.extend(entry(256, b"host", b"1", b"MIT-MAGIC-COOKIE-1", &[9, 9]));
        file.extend(entry(65535, b"", b"", b"MIT-MAGIC-COOKIE-1", &[7]));
        let (name, data) = xauth_lookup(&file, Family::LOCAL, b"host", 0).expect("entry for :0");
        assert_eq!(name, b"MIT-MAGIC-COOKIE-1");
        assert_eq!(data, [1, 2, 3]);
        let (_, other) = xauth_lookup(&file, Family::LOCAL, b"host", 1).expect("entry for :1");
        assert_eq!(other, [9, 9]);
        let (_, wild) = xauth_lookup(&file, Family::LOCAL, b"elsewhere", 5).expect("wildcard entry");
        assert_eq!(wild, [7]);
    }

    #[test]
    fn a_truncated_or_empty_cookie_file_matches_nothing() {
        assert_eq!(xauth_lookup(&[], Family::LOCAL, b"host", 0), None);
        let mut file = entry(256, b"host", b"0", b"MIT-MAGIC-COOKIE-1", &[1, 2, 3]);
        file.truncate(file.len() - 2);
        assert_eq!(xauth_lookup(&file, Family::LOCAL, b"host", 0), None);
    }

    #[test]
    fn a_failed_shared_cookie_does_not_hide_the_server_cookie_for_the_same_display() {
        let shared = vec![PathBuf::from("/home/u/.Xauthority")];
        let server_files = vec![PathBuf::from("/run/user/1000/gdm/Xauthority"), PathBuf::from("/home/u/.Xauthority")];
        let candidates = vec![(0, shared.clone()), (0, server_files.clone()), (0, shared.clone())];
        let unique = unique_candidates(candidates);
        assert_eq!(unique, vec![(0, shared), (0, server_files)], "same number, different cookies: both tried; exact repeats: once");
    }

    #[test]
    fn process_and_socket_scans_read_plain_directories() {
        let root = std::env::temp_dir().join(format!("rh-display-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("42")).unwrap();
        fs::write(root.join("42").join("cmdline"), b"/usr/bin/Xvfb\0:99\0-auth\0/tmp/x/xauth\0").unwrap();
        fs::create_dir_all(root.join("self")).unwrap();
        fs::write(root.join("self").join("cmdline"), b"/usr/bin/sleep\0").unwrap();
        let servers = scan_processes(&root);
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0].number, 99);
        assert_eq!(servers[0].auth, Some(PathBuf::from("/tmp/x/xauth")));

        fs::create_dir_all(root.join("sockets")).unwrap();
        for name in ["X10", "X2", "not-a-socket"] {
            fs::write(root.join("sockets").join(name), b"").unwrap();
        }
        assert_eq!(scan_sockets(&root.join("sockets")), [2, 10]);
        assert_eq!(scan_sockets(&root.join("missing")), Vec::<u32>::new());
        let _ = fs::remove_dir_all(&root);
    }
}
