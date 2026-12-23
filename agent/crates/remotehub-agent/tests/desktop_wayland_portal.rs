//! Wayland portal check against a real xdg-desktop-portal on a session bus (SAA-316).
//!
//! Opt-in: set `REMOTEHUB_REAL_PORTAL=1` and run inside a session bus with `xdg-desktop-portal`
//! installed and a `WAYLAND_DISPLAY` (the container recipe is in the SAA-316 test notes). The test
//! checks what a real portal can show without a person at the computer: that the backend reports a
//! plain error when the portal offers no RemoteDesktop, and that `start` fails at once instead of
//! waiting for a consent dialog that would never be answered.
#![cfg(target_os = "linux")]

use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

use remotehub_agent::desktop::{self, ScreenOptions};

fn enabled() -> bool {
    std::env::var_os("REMOTEHUB_REAL_PORTAL").is_some()
}

#[test]
fn a_real_portal_without_remote_desktop_is_reported_in_plain_words() {
    if !enabled() {
        return;
    }
    let started = Instant::now();
    let cancel = AtomicBool::new(false);
    let result = desktop::start(ScreenOptions::default(), &cancel);
    let elapsed = started.elapsed();
    let error = match result {
        Ok(_) => panic!("a portal without RemoteDesktop must not start a session"),
        Err(error) => error,
    };
    println!("start error: {}", error.message);
    assert!(!error.message.contains("os error"), "plain words: {}", error.message);
    assert!(elapsed < Duration::from_secs(20), "fails without waiting for a dialog, took {elapsed:?}");
    assert!(desktop::probe().is_err(), "the probe agrees with start");
}
