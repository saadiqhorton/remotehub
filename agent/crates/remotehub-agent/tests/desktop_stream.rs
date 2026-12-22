//! End to end: the real agent binary, a real socket, a real X display (SAA-315).
//!
//! Opt-in. Needs a running X server that the agent finds on its own (the agent is started
//! without `DISPLAY`), `ffmpeg` and `ffprobe` on PATH, and `xev` plus `xdotool` for the input
//! checks. Set `REMOTEHUB_REAL_DESKTOP=1` and, for the resize check, `REMOTEHUB_DESKTOP_HOST_DISPLAY`
//! to the host display of a `Xephyr -resizeable` window. The container recipe is in
//! `agent/README.md`.
//!
//! The test server speaks the agent's outbound WebSocket: it answers the registration hello and
//! then sends `screen.*` requests, exactly as RemoteHub does.

use std::fs;
use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};

use remotehub_agent::audio::base64;
use remotehub_agent::json::{self, Value};

const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

fn enabled() -> bool {
    std::env::var_os("REMOTEHUB_REAL_DESKTOP").is_some()
}

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("rh-desktop-e2e-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

/// One WebSocket peer that behaves as RemoteHub's outbound endpoint.
struct Peer {
    frames: Receiver<Value>,
    stream: TcpStream,
}

impl Peer {
    fn accept(listener: &TcpListener) -> Peer {
        let (mut stream, _) = listener.accept().expect("the agent connects");
        stream.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
        let request = read_http_head(&mut stream);
        let key = request
            .lines()
            .find_map(|line| line.strip_prefix("Sec-WebSocket-Key: ").or_else(|| line.strip_prefix("sec-websocket-key: ")))
            .expect("a websocket key")
            .trim()
            .to_string();
        let accept = accept_key(&key);
        write!(
            stream,
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
        )
        .unwrap();
        let (sender, frames) = mpsc::channel();
        let mut reader = stream.try_clone().unwrap();
        thread::spawn(move || {
            while let Ok(payload) = read_client_frame(&mut reader) {
                if let Some(text) = payload {
                    if let Ok(value) = json::decode(&text) {
                        if sender.send(value).is_err() {
                            break;
                        }
                    }
                }
            }
        });
        Peer { frames, stream }
    }

    fn send(&mut self, value: &Value) {
        write_server_frame(&mut self.stream, value.encode().as_bytes());
    }

    /// The next message matching `wanted`, skipping others. Panics after `within`.
    fn expect(&self, within: Duration, mut wanted: impl FnMut(&Value) -> bool) -> Value {
        let deadline = Instant::now() + within;
        while Instant::now() < deadline {
            if let Ok(value) = self.frames.recv_timeout(Duration::from_millis(50)) {
                if wanted(&value) {
                    return value;
                }
            }
        }
        panic!("the expected message did not arrive within {within:?}");
    }

    fn response(&self, id: &str) -> Value {
        self.expect(Duration::from_secs(10), |value| value.get("id").and_then(Value::as_str) == Some(id))
    }

    fn request(&mut self, id: &str, op: &str, params: &str) -> Value {
        let line = if params.is_empty() {
            format!(r#"{{"id":"{id}","op":"{op}"}}"#)
        } else {
            format!(r#"{{"id":"{id}","op":"{op}","params":{params}}}"#)
        };
        self.send(&json::decode(&line).unwrap());
        self.response(id)
    }
}

fn read_http_head(stream: &mut TcpStream) -> String {
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        stream.read_exact(&mut byte).expect("handshake bytes");
        head.push(byte[0]);
    }
    String::from_utf8_lossy(&head).into_owned()
}

fn accept_key(key: &str) -> String {
    let mut material = key.to_string();
    material.push_str(WS_GUID);
    let digest = ring::digest::digest(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY, material.as_bytes());
    base64(digest.as_ref())
}

/// Read one client frame. Returns the text payload, or `None` for control frames.
fn read_client_frame(stream: &mut TcpStream) -> io::Result<Option<String>> {
    let mut head = [0u8; 2];
    stream.read_exact(&mut head)?;
    let opcode = head[0] & 0x0f;
    let masked = head[1] & 0x80 != 0;
    let len = match head[1] & 0x7f {
        126 => {
            let mut ext = [0u8; 2];
            stream.read_exact(&mut ext)?;
            u64::from(u16::from_be_bytes(ext))
        }
        127 => {
            let mut ext = [0u8; 8];
            stream.read_exact(&mut ext)?;
            u64::from_be_bytes(ext)
        }
        short => u64::from(short),
    } as usize;
    let mut mask = [0u8; 4];
    if masked {
        stream.read_exact(&mut mask)?;
    }
    let mut payload = vec![0u8; len];
    stream.read_exact(&mut payload)?;
    if masked {
        for (index, byte) in payload.iter_mut().enumerate() {
            *byte ^= mask[index % 4];
        }
    }
    match opcode {
        0x1 => Ok(Some(String::from_utf8_lossy(&payload).into_owned())),
        0x8 => Err(io::Error::new(io::ErrorKind::ConnectionAborted, "closed")),
        _ => Ok(None),
    }
}

fn write_server_frame(stream: &mut TcpStream, payload: &[u8]) {
    let mut frame = vec![0x81u8];
    if payload.len() <= 125 {
        frame.push(payload.len() as u8);
    } else if payload.len() <= 65535 {
        frame.push(126);
        frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    } else {
        frame.push(127);
        frame.extend_from_slice(&(payload.len() as u64).to_be_bytes());
    }
    frame.extend_from_slice(payload);
    stream.write_all(&frame).unwrap();
}

/// A running agent process, killed on drop.
struct Agent {
    child: Child,
}

impl Drop for Agent {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Start the agent. `display` sets `DISPLAY` for it; `None` leaves it unset, so the agent has to
/// find the user's display by itself (as a systemd user service does).
fn start_agent(dir: &Path, port: u16, path: Option<&str>, display: Option<&str>) -> Agent {
    let token = dir.join("agent.token");
    fs::write(&token, "e2e-token").unwrap();
    let mut command = Command::new(env!("CARGO_BIN_EXE_remotehub-agent"));
    command
        .args([
            "--mode",
            "persistent",
            "--server",
            &format!("ws://127.0.0.1:{port}"),
            "--host-id",
            "e2e-host",
            "--token-file",
            token.to_str().unwrap(),
        ])
        .env_remove("DISPLAY")
        .env_remove("XAUTHORITY")
        .env_remove("WAYLAND_DISPLAY")
        .env("HOME", dir)
        .env("XDG_RUNTIME_DIR", dir)
        .env("PATH", path.unwrap_or("/usr/local/bin:/usr/bin:/bin"))
        .stdout(Stdio::null())
        .stderr(Stdio::from(fs::File::create(dir.join("agent.log")).unwrap()));
    if let Some(display) = display {
        command.env("DISPLAY", display);
    }
    Agent { child: command.spawn().expect("the agent starts") }
}

/// Accept the agent, read its registration hello, and authenticate it.
fn register(listener: &TcpListener) -> (Peer, Value) {
    let mut peer = Peer::accept(listener);
    let hello = peer.expect(Duration::from_secs(15), |value| value.get("event").and_then(Value::as_str) == Some("hello"));
    peer.send(&json::decode(r#"{"event":"authenticated","protocol":1,"mode":"persistent"}"#).unwrap());
    (peer, hello)
}

fn operations(hello: &Value) -> Vec<String> {
    hello
        .get("operations")
        .and_then(Value::as_array)
        .unwrap_or(&[])
        .iter()
        .filter_map(|op| op.as_str().map(str::to_string))
        .collect()
}

/// Every `screenFrame` for `duration`, as raw Annex-B bytes plus per-frame metadata.
fn collect_frames(peer: &Peer, duration: Duration) -> (Vec<u8>, Vec<bool>) {
    let deadline = Instant::now() + duration;
    let (mut bytes, mut keys) = (Vec::new(), Vec::new());
    let mut stamps: Vec<i64> = Vec::new();
    while Instant::now() < deadline {
        let Ok(value) = peer.frames.recv_timeout(Duration::from_millis(50)) else { continue };
        if value.get("event").and_then(Value::as_str) != Some("screenFrame") {
            continue;
        }
        let data = value.get("data").and_then(Value::as_str).unwrap();
        bytes.extend_from_slice(&decode_base64(data));
        keys.push(value.get("key") == Some(&Value::Bool(true)));
        stamps.push(value.get("ts").and_then(Value::as_i64).unwrap_or(-1));
    }
    eprintln!("collected {} frames; ts from {:?} to {:?}", keys.len(), stamps.first(), stamps.last());
    (bytes, keys)
}

fn decode_base64(text: &str) -> Vec<u8> {
    let table = |c: u8| -> u32 {
        match c {
            b'A'..=b'Z' => u32::from(c - b'A'),
            b'a'..=b'z' => u32::from(c - b'a') + 26,
            b'0'..=b'9' => u32::from(c - b'0') + 52,
            b'+' => 62,
            b'/' => 63,
            _ => 0,
        }
    };
    let bytes: Vec<u8> = text.bytes().filter(|c| *c != b'=').collect();
    let mut out = Vec::new();
    for chunk in bytes.chunks(4) {
        let mut n = 0u32;
        for (index, c) in chunk.iter().enumerate() {
            n |= table(*c) << (18 - 6 * index);
        }
        let produced = chunk.len() * 6 / 8;
        for index in 0..produced {
            out.push((n >> (16 - 8 * index)) as u8);
        }
    }
    out
}

/// The NAL unit types in an Annex-B byte string.
fn nal_types(bytes: &[u8]) -> Vec<u8> {
    let mut types = Vec::new();
    let mut index = 0;
    while index + 3 < bytes.len() {
        if bytes[index] == 0 && bytes[index + 1] == 0 && bytes[index + 2] == 1 {
            types.push(bytes[index + 3] & 0x1f);
            index += 3;
        } else {
            index += 1;
        }
    }
    types
}

/// Split an Annex-B stream at its access unit delimiters (NAL type 9).
fn access_units(bytes: &[u8]) -> Vec<Vec<u8>> {
    let mut starts = Vec::new();
    let mut index = 0;
    while index + 3 < bytes.len() {
        if bytes[index] == 0 && bytes[index + 1] == 0 && bytes[index + 2] == 1 {
            if bytes[index + 3] & 0x1f == 9 {
                starts.push(index);
            }
            index += 3;
        } else {
            index += 1;
        }
    }
    starts
        .iter()
        .enumerate()
        .map(|(i, start)| bytes[*start..starts.get(i + 1).copied().unwrap_or(bytes.len())].to_vec())
        .collect()
}

/// The first video stream's size, and proof that the stream decodes without errors.
fn probe(path: &Path) -> (u32, u32) {
    let output = Command::new("ffprobe")
        .args(["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0"])
        .arg(path)
        .output()
        .expect("ffprobe runs");
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let mut parts = text.split(',');
    let width: u32 = parts.next().unwrap().parse().unwrap_or(0);
    let height: u32 = parts.next().unwrap().parse().unwrap_or(0);
    let decoded = Command::new("ffmpeg")
        .args(["-v", "error", "-i"])
        .arg(path)
        .args(["-f", "null", "-"])
        .output()
        .map(|out| out.status.success() && out.stderr.is_empty())
        .unwrap_or(false);
    assert!(decoded, "ffmpeg decodes the stream without errors");
    (width, height)
}

/// The RGB value at each `(x, y)` of the first decoded picture of `size` pixels wide.
fn first_picture_pixels(path: &Path, width: u32, points: &[(u32, u32)]) -> Vec<(u8, u8, u8)> {
    let output = Command::new("ffmpeg")
        .args(["-v", "error", "-i"])
        .arg(path)
        .args(["-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"])
        .output()
        .expect("ffmpeg decodes");
    let pixels = output.stdout;
    points
        .iter()
        .map(|(x, y)| {
            let at = (((*y as usize) * (width as usize)) + (*x as usize)) * 3;
            (pixels[at], pixels[at + 1], pixels[at + 2])
        })
        .collect()
}

fn x_env(display: &str) -> Vec<(String, String)> {
    let mut env = vec![("DISPLAY".to_string(), display.to_string())];
    if let Some(auth) = std::env::var_os("REMOTEHUB_DESKTOP_AUTH") {
        env.push(("XAUTHORITY".to_string(), auth.to_string_lossy().into_owned()));
    }
    env
}

fn with_env<'a>(command: &'a mut Command, env: &[(String, String)]) -> &'a mut Command {
    for (key, value) in env {
        command.env(key, value);
    }
    command
}

/// Whether an ffmpeg screen capture is still running on this machine.
fn ffmpeg_capturing() -> bool {
    Command::new("pgrep")
        .args(["-f", "x11grab"])
        .stdout(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

/// `screen.stop` ends the capture (ffmpeg exits) and the connection stays up; a new start works.
#[test]
fn screen_stop_ends_the_capture_and_a_new_start_works() {
    if !enabled() {
        return;
    }
    let display = std::env::var("REMOTEHUB_DESKTOP_DISPLAY").expect("REMOTEHUB_DESKTOP_DISPLAY");
    let dir = scratch("stop");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let agent = start_agent(&dir, port, None, Some(&display));
    let (mut peer, _hello) = register(&listener);

    let first = peer.request("s1", "screen.start", r#"{"maxWidth":320,"maxFps":10}"#);
    assert_eq!(first.get("ok"), Some(&Value::Bool(true)));
    let (frames, _) = collect_frames(&peer, Duration::from_secs(1));
    assert!(!frames.is_empty(), "the first stream flows");
    assert!(ffmpeg_capturing(), "ffmpeg is capturing while streaming");

    let stopped = peer.request("x1", "screen.stop", "");
    assert_eq!(stopped.get("ok"), Some(&Value::Bool(true)));
    thread::sleep(Duration::from_millis(800));
    assert!(!ffmpeg_capturing(), "screen.stop ended ffmpeg");
    let ping = peer.request("p1", "ping", "");
    assert_eq!(ping.get("ok"), Some(&Value::Bool(true)), "the connection is still up after the stop");

    let input = peer.request("i1", "screen.input", r#"{"events":[{"k":"key","code":"KeyA","down":true}]}"#);
    assert_eq!(input.get("ok"), Some(&Value::Bool(false)), "input is refused while no stream runs");

    let again = peer.request("s2", "screen.start", r#"{"maxWidth":320,"maxFps":10}"#);
    assert_eq!(again.get("ok"), Some(&Value::Bool(true)), "a new start works: {again:?}");
    let (more, _) = collect_frames(&peer, Duration::from_secs(1));
    assert!(!more.is_empty(), "the second stream flows");
    drop(peer);
    drop(agent);
}

/// The first full decode-and-input check on the host display `DISPLAY` (set by the container).
#[test]
fn the_agent_streams_the_screen_and_takes_keyboard_and_pointer_input() {
    if !enabled() {
        return;
    }
    let display = std::env::var("REMOTEHUB_DESKTOP_DISPLAY").expect("REMOTEHUB_DESKTOP_DISPLAY names the X display under test");
    let env = x_env(&display);
    let dir = scratch("input");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();

    // The desktop: an xev window (white, at 100,100) that logs the events it receives.
    let xev_log = fs::File::create(dir.join("xev.log")).unwrap();
    // stdbuf: xev writes line by line, so the log is complete even though xev is killed at the end.
    let mut xev = with_env(&mut Command::new("stdbuf"), &env)
        .args(["-oL", "xev", "-geometry", "300x300+100+100"])
        .stdout(xev_log)
        .stderr(Stdio::null())
        .spawn()
        .expect("xev starts");
    thread::sleep(Duration::from_secs(1));

    let agent = start_agent(&dir, port, None, None);
    let (mut peer, hello) = register(&listener);
    assert!(operations(&hello).contains(&"screen.capture".to_string()), "the agent advertises screen.capture: {hello:?}");
    assert_eq!(hello.get("capabilities").and_then(|c| c.get("desktop")).and_then(|d| d.get("nativeStream")), Some(&Value::Bool(true)));

    // Start and receive the picture.
    let started = peer.request("s1", "screen.start", r#"{"maxWidth":800,"maxFps":10}"#);
    let result = started.get("result").expect("screen.start succeeds").clone();
    assert_eq!(result.get("width").and_then(Value::as_i64), Some(800));
    assert_eq!(result.get("height").and_then(Value::as_i64), Some(600));
    let codec = result.get("codec").and_then(Value::as_str).unwrap().to_string();
    assert!(codec.starts_with("avc1.42"), "baseline profile: {codec}");

    let (stream, keys) = collect_frames(&peer, Duration::from_secs(3));
    assert!(keys.len() >= 10, "frames flow at roughly the requested rate: {} frames", keys.len());
    assert!(keys.iter().any(|key| *key), "a key frame arrives");
    let stream_path = dir.join("stream.h264");
    fs::write(&stream_path, &stream).unwrap();
    let (width, height) = probe(&stream_path);
    assert_eq!((width, height), (800, 600), "the decoder sees the reported size");
    // The xev window is a white square at (100,100)-(400,400) on the 800x600 screen; the rest of
    // the screen is the root window. Sampling those points proves the picture is this screen.
    let samples = first_picture_pixels(&stream_path, 800, &[(250, 250), (60, 60), (700, 500)]);
    assert!(samples[0].0 > 200 && samples[0].1 > 200 && samples[0].2 > 200, "inside the xev window is white: {:?}", samples[0]);
    let white = |(r, g, b): (u8, u8, u8)| r > 200 && g > 200 && b > 200;
    assert!(!white(samples[1]) && !white(samples[2]), "outside it is the root window, not the white window: {samples:?}");

    // Every key frame carries SPS (7) and PPS (8) before its IDR slice (5): the contract.
    let key_units: Vec<Vec<u8>> = access_units(&stream).into_iter().filter(|unit| nal_types(unit).contains(&5)).collect();
    assert!(!key_units.is_empty(), "key frames are present");
    for unit in &key_units {
        let types = nal_types(unit);
        let sps = types.iter().position(|t| *t == 7);
        let pps = types.iter().position(|t| *t == 8);
        let idr = types.iter().position(|t| *t == 5);
        assert!(matches!((sps, pps, idr), (Some(s), Some(p), Some(i)) if s < i && p < i), "a key frame carries SPS and PPS before its IDR: {types:?}");
    }

    // Pointer over the xev window, then keys and a click into it.
    let input = peer.request(
        "i1",
        "screen.input",
        r#"{"events":[{"k":"move","x":0.4,"y":0.5},{"k":"button","button":0,"down":true},{"k":"button","button":0,"down":false},{"k":"key","code":"KeyA","down":true},{"k":"key","code":"KeyA","down":false},{"k":"key","code":"ShiftLeft","down":true},{"k":"key","code":"KeyB","down":true},{"k":"key","code":"KeyB","down":false},{"k":"key","code":"ShiftLeft","down":false}]}"#,
    );
    assert_eq!(input.get("ok"), Some(&Value::Bool(true)), "input accepted: {input:?}");
    thread::sleep(Duration::from_millis(800));

    // Hold Shift, then lose the connection: the agent must release it on disconnect.
    let held = peer.request("i2", "screen.input", r#"{"events":[{"k":"key","code":"ShiftRight","down":true}]}"#);
    assert_eq!(held.get("ok"), Some(&Value::Bool(true)));
    thread::sleep(Duration::from_millis(300));
    drop(peer);
    thread::sleep(Duration::from_millis(1500));
    drop(agent);
    thread::sleep(Duration::from_millis(500));
    let _ = xev.kill();
    let _ = xev.wait();
    assert!(!ffmpeg_capturing(), "the lost connection stopped the ffmpeg capture");

    let log = fs::read_to_string(dir.join("xev.log")).unwrap_or_default();
    assert!(log.contains("KeyPress") && log.contains("keysym 0x61, a"), "KeyA arrived at the window:\n{log}");
    assert!(log.contains("KeyRelease") && log.contains("keysym 0x61, a"), "KeyA was released");
    assert!(log.contains("ButtonPress") && log.contains("button 1"), "the click arrived at the window:\n{log}");
    assert!(log.contains("keysym 0x42, B"), "shifted B arrived with Shift held:\n{log}");
    assert!(log.contains("root:(320,300)"), "the pointer moved to fraction (0.4, 0.5) of the 800x600 screen:\n{log}");
    assert!(log.contains("keysym 0xffe2, Shift_R"), "ShiftRight was pressed");
    // The last Shift_R event in the log must be a release: the agent released it on disconnect.
    let mut last_shift_r_event = None;
    let mut current = "";
    for line in log.lines() {
        if line.starts_with("KeyPress event") {
            current = "KeyPress";
        } else if line.starts_with("KeyRelease event") {
            current = "KeyRelease";
        }
        if line.contains("keysym 0xffe2, Shift_R") {
            last_shift_r_event = Some(current);
        }
    }
    assert_eq!(last_shift_r_event, Some("KeyRelease"), "the held ShiftRight was released after the disconnect:\n{log}");
}

/// A resize of the screen while streaming: the stream keeps its size and keeps flowing, and input
/// maps to the new screen. Needs the host display of a `Xephyr -resizeable` window.
#[test]
fn a_resized_screen_keeps_the_stream_size_and_keeps_flowing() {
    if !enabled() {
        return;
    }
    let Some(host) = std::env::var_os("REMOTEHUB_DESKTOP_HOST_DISPLAY") else { return };
    let display = std::env::var("REMOTEHUB_DESKTOP_DISPLAY").expect("REMOTEHUB_DESKTOP_DISPLAY");
    let dir = scratch("resize");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let env = x_env(&display);
    let window = {
        let output = with_env(&mut Command::new("xdotool"), &[("DISPLAY".to_string(), host.to_string_lossy().into_owned())])
            .args(["search", "--name", "Xephyr"])
            .output()
            .expect("xdotool");
        String::from_utf8_lossy(&output.stdout).lines().next().unwrap_or("").trim().to_string()
    };
    assert!(!window.is_empty(), "the Xephyr window is found on the host display");

    // Start from a known size, whatever an earlier run left behind.
    let host_env = [("DISPLAY".to_string(), host.to_string_lossy().into_owned())];
    with_env(&mut Command::new("xdotool"), &host_env).args(["windowsize", &window, "800", "600"]).status().expect("xdotool");
    thread::sleep(Duration::from_millis(1500));
    let start_size = with_env(&mut Command::new("xdpyinfo"), &env).output().expect("xdpyinfo");
    assert!(String::from_utf8_lossy(&start_size.stdout).contains("800x600"), "the screen starts at 800x600");

    let agent = start_agent(&dir, port, None, Some(&display));
    let (mut peer, _hello) = register(&listener);
    let started = peer.request("s1", "screen.start", r#"{"maxWidth":800,"maxFps":10}"#);
    assert_eq!(started.get("result").and_then(|r| r.get("width")).and_then(Value::as_i64), Some(800));

    let (before, _) = collect_frames(&peer, Duration::from_secs(2));
    with_env(&mut Command::new("xdotool"), &[("DISPLAY".to_string(), host.to_string_lossy().into_owned())])
        .args(["windowsize", &window, "640", "480"])
        .status()
        .expect("xdotool resizes");
    thread::sleep(Duration::from_millis(1500));
    let dimensions = with_env(&mut Command::new("xdpyinfo"), &env).output().expect("xdpyinfo");
    let dimensions = String::from_utf8_lossy(&dimensions.stdout).into_owned();
    assert!(dimensions.contains("640x480"), "the screen really changed size: {dimensions}");
    let (after, after_keys) = collect_frames(&peer, Duration::from_secs(2));
    assert!(!before.is_empty() && !after.is_empty(), "frames flow before and after the resize");
    assert!(after_keys.iter().any(|key| *key), "a key frame follows the resize");

    let mut joined = before.clone();
    joined.extend_from_slice(&after);
    let path = dir.join("resized.h264");
    fs::write(&path, &joined).unwrap();
    let (width, height) = probe(&path);
    assert_eq!((width, height), (800, 600), "the stream keeps the size it started with");

    let input = peer.request("i1", "screen.input", r#"{"events":[{"k":"move","x":0.5,"y":0.5}]}"#);
    assert_eq!(input.get("ok"), Some(&Value::Bool(true)), "pointer input still works after the resize");
    drop(agent);
}

/// No X display for the user: the agent says so plainly and does not advertise the stream.
#[test]
fn no_graphical_session_is_reported_in_plain_words() {
    if !enabled() {
        return;
    }
    let dir = scratch("nodisplay");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let agent = start_agent(&dir, port, None, None);
    let (mut peer, hello) = register(&listener);
    assert!(!operations(&hello).contains(&"screen.capture".to_string()), "no display, no advertisement");
    assert_eq!(hello.get("capabilities").and_then(|c| c.get("desktop")).and_then(|d| d.get("nativeStream")), Some(&Value::Bool(false)));
    let refused = peer.request("s1", "screen.start", "");
    let message = refused.get("error").and_then(|e| e.get("message")).and_then(Value::as_str).unwrap_or("").to_string();
    assert!(message.contains("no graphical session") || message.contains("could not connect"), "plain words: {message}");
    drop(agent);
}

/// No ffmpeg on the agent's PATH: the stream is unavailable with the reason in plain words.
#[test]
fn missing_ffmpeg_is_reported_in_plain_words() {
    if !enabled() {
        return;
    }
    let dir = scratch("noffmpeg");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let empty = dir.join("empty-bin");
    fs::create_dir_all(&empty).unwrap();
    let agent = start_agent(&dir, port, empty.to_str(), None);
    let (mut peer, hello) = register(&listener);
    assert!(!operations(&hello).contains(&"screen.capture".to_string()));
    let refused = peer.request("s1", "screen.start", "");
    let message = refused.get("error").and_then(|e| e.get("message")).and_then(Value::as_str).unwrap_or("").to_string();
    assert!(message.contains("ffmpeg is not installed"), "plain words: {message}");
    drop(agent);
}
