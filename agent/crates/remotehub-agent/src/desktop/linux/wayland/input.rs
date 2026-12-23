//! Keyboard and pointer through the portal's `Notify*` methods (SAA-316).
//!
//! Every event goes to the portal, never to the compositor directly, so the person who granted
//! the session controls exactly what the portal allows. Keys use `NotifyKeyboardKeysym`, which the
//! spec defines as a keyboard symbol. The X backend uses the same keysyms (`desktop::keys`), so
//! both backends type the same characters on the same layout. Buttons use the Linux evdev button
//! codes the spec names: `BTN_LEFT` 0x110, `BTN_RIGHT` 0x111, `BTN_MIDDLE` 0x112 (verified against
//! `linux/input-event-codes.h`). Pointer positions use the stream's logical size.
//!
//! Like the X backend, a batch is resolved in full before any call is made, and held keys and
//! buttons are released when the session ends.

use std::collections::BTreeSet;
use std::sync::Arc;

use zbus::zvariant::{OwnedObjectPath, Value};

use super::portal::PortalSession;
use crate::desktop::keys::keysym_for_code;
use crate::desktop::{DesktopError, InputEvent, InputInjector};

const BTN_LEFT: i32 = 0x110;
const BTN_RIGHT: i32 = 0x111;
const BTN_MIDDLE: i32 = 0x112;
const AXIS_VERTICAL: u32 = 0;
const AXIS_HORIZONTAL: u32 = 1;
const RELEASED: u32 = 0;
const PRESSED: u32 = 1;

/// One portal call, resolved from an input event. Pure, so the mapping is tested without a bus.
#[derive(Clone, Debug, PartialEq)]
pub enum Call {
    Motion { stream: u32, x: f64, y: f64 },
    Button { button: i32, pressed: bool },
    Axis { axis: u32, steps: i32 },
    Key { keysym: i32, pressed: bool },
    /// Release every key and button still held, as the X backend does.
    ReleaseAll,
}

/// Turn one validated batch into portal calls. `size` is the stream's logical size.
pub fn resolve(events: &[InputEvent], stream: u32, size: (u32, u32)) -> Result<Vec<Call>, DesktopError> {
    let mut calls = Vec::new();
    for event in events {
        match event {
            InputEvent::Move { x, y } => calls.push(Call::Motion {
                stream,
                x: x.clamp(0.0, 1.0) * f64::from(size.0),
                y: y.clamp(0.0, 1.0) * f64::from(size.1),
            }),
            InputEvent::Button { button, down } => {
                let code = match button {
                    0 => BTN_LEFT,
                    1 => BTN_MIDDLE,
                    _ => BTN_RIGHT,
                };
                calls.push(Call::Button { button: code, pressed: *down });
            }
            InputEvent::Wheel { dx, dy } => {
                if *dy != 0 {
                    calls.push(Call::Axis { axis: AXIS_VERTICAL, steps: clamp_steps(*dy) });
                }
                if *dx != 0 {
                    calls.push(Call::Axis { axis: AXIS_HORIZONTAL, steps: clamp_steps(*dx) });
                }
            }
            InputEvent::Key { code, down } => {
                let keysym = keysym_for_code(code)
                    .ok_or_else(|| DesktopError::new(format!("the key \"{code}\" is not supported")))?;
                let keysym = i32::try_from(keysym).map_err(|_| DesktopError::new(format!("the key \"{code}\" is not supported")))?;
                calls.push(Call::Key { keysym, pressed: *down });
            }
            InputEvent::ReleaseAll => calls.push(Call::ReleaseAll),
        }
    }
    Ok(calls)
}

fn clamp_steps(value: i64) -> i32 {
    value.clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32
}

/// Input for one portal session. Holds the session so it stays open while input is sent.
pub struct PortalInput {
    session: Arc<PortalSession>,
    stream: u32,
    size: (u32, u32),
    held_keysyms: BTreeSet<i32>,
    held_buttons: BTreeSet<i32>,
}

impl PortalInput {
    pub fn new(session: Arc<PortalSession>, stream: u32, size: (u32, u32)) -> PortalInput {
        PortalInput { session, stream, size, held_keysyms: BTreeSet::new(), held_buttons: BTreeSet::new() }
    }

    fn send(&mut self, call: &Call) -> Result<(), DesktopError> {
        if let Call::ReleaseAll = call {
            self.release_everything();
            return Ok(());
        }
        let path: &OwnedObjectPath = &self.session.path;
        let options = std::collections::HashMap::<&str, Value>::new();
        let conn = &self.session.conn;
        let result = match call {
            Call::Motion { stream, x, y } => conn.call_method(
                Some(super::portal::PORTAL_NAME),
                super::portal::PORTAL_PATH,
                Some("org.freedesktop.portal.RemoteDesktop"),
                "NotifyPointerMotionAbsolute",
                &(path, options, *stream, *x, *y),
            ),
            Call::Button { button, pressed } => {
                let state = if *pressed { PRESSED } else { RELEASED };
                if *pressed {
                    self.held_buttons.insert(*button);
                } else {
                    self.held_buttons.remove(button);
                }
                conn.call_method(
                    Some(super::portal::PORTAL_NAME),
                    super::portal::PORTAL_PATH,
                    Some("org.freedesktop.portal.RemoteDesktop"),
                    "NotifyPointerButton",
                    &(path, options, *button, state),
                )
            }
            Call::Axis { axis, steps } => conn.call_method(
                Some(super::portal::PORTAL_NAME),
                super::portal::PORTAL_PATH,
                Some("org.freedesktop.portal.RemoteDesktop"),
                "NotifyPointerAxisDiscrete",
                &(path, options, *axis, *steps),
            ),
            Call::Key { keysym, pressed } => {
                let state = if *pressed { PRESSED } else { RELEASED };
                if *pressed {
                    self.held_keysyms.insert(*keysym);
                } else {
                    self.held_keysyms.remove(keysym);
                }
                conn.call_method(
                    Some(super::portal::PORTAL_NAME),
                    super::portal::PORTAL_PATH,
                    Some("org.freedesktop.portal.RemoteDesktop"),
                    "NotifyKeyboardKeysym",
                    &(path, options, *keysym, state),
                )
            }
            Call::ReleaseAll => unreachable!("handled above"),
        };
        result.map(|_| ()).map_err(|error| DesktopError::new(format!("the desktop portal stopped accepting input: {error}")))
    }

    fn release_everything(&mut self) {
        let keys: Vec<i32> = self.held_keysyms.iter().copied().collect();
        for keysym in keys {
            let _ = self.send(&Call::Key { keysym, pressed: false });
        }
        let buttons: Vec<i32> = self.held_buttons.iter().copied().collect();
        for button in buttons {
            let _ = self.send(&Call::Button { button, pressed: false });
        }
    }
}

impl InputInjector for PortalInput {
    fn apply(&mut self, events: &[InputEvent]) -> Result<(), DesktopError> {
        let calls = resolve(events, self.stream, self.size)?;
        for call in &calls {
            self.send(call)?;
        }
        Ok(())
    }

    fn release_all(&mut self) {
        self.release_everything();
    }
}

impl Drop for PortalInput {
    fn drop(&mut self) {
        self.release_everything();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pointer_buttons_map_to_evdev_codes_in_dom_order() {
        let calls = resolve(
            &[
                InputEvent::Button { button: 0, down: true },
                InputEvent::Button { button: 1, down: false },
                InputEvent::Button { button: 2, down: true },
            ],
            7,
            (100, 100),
        )
        .unwrap();
        assert_eq!(
            calls,
            vec![
                Call::Button { button: 0x110, pressed: true },
                Call::Button { button: 0x112, pressed: false },
                Call::Button { button: 0x111, pressed: true },
            ]
        );
    }

    #[test]
    fn moves_are_fractions_of_the_stream_size_and_clamped() {
        let calls = resolve(&[InputEvent::Move { x: 0.5, y: 2.0 }], 9, (800, 600)).unwrap();
        assert_eq!(calls, vec![Call::Motion { stream: 9, x: 400.0, y: 600.0 }]);
    }

    #[test]
    fn keys_go_by_keysym_and_an_unknown_key_fails_the_whole_batch() {
        let calls = resolve(&[InputEvent::Key { code: "KeyA".into(), down: true }], 1, (10, 10)).unwrap();
        assert_eq!(calls, vec![Call::Key { keysym: 0x61, pressed: true }]);
        let failed = resolve(
            &[InputEvent::Key { code: "KeyA".into(), down: true }, InputEvent::Key { code: "Mystery".into(), down: true }],
            1,
            (10, 10),
        );
        assert!(failed.unwrap_err().message.contains("not supported"));
    }

    #[test]
    fn release_all_is_resolved_in_batch_order_so_held_keys_and_buttons_are_let_go() {
        let calls = resolve(
            &[
                InputEvent::Key { code: "KeyA".into(), down: true },
                InputEvent::Button { button: 0, down: true },
                InputEvent::ReleaseAll,
            ],
            1,
            (10, 10),
        )
        .unwrap();
        assert_eq!(
            calls,
            vec![
                Call::Key { keysym: 0x61, pressed: true },
                Call::Button { button: 0x110, pressed: true },
                Call::ReleaseAll,
            ],
            "releaseAll must reach the backend, which releases what is held"
        );
    }

    #[test]
    fn wheel_notches_become_axis_steps_with_dom_sign_convention() {
        let calls = resolve(&[InputEvent::Wheel { dx: -2, dy: 3 }], 1, (10, 10)).unwrap();
        assert_eq!(
            calls,
            vec![Call::Axis { axis: 0, steps: 3 }, Call::Axis { axis: 1, steps: -2 }],
            "positive dy is down (vertical axis), negative dx is left (horizontal axis)"
        );
    }
}
