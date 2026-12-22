//! Keyboard and pointer injection through the X11 XTEST extension (SAA-315).
//!
//! XTEST makes the X server act as if a real device sent the event. Each batch is resolved in
//! full first (coordinates, buttons, and every key's keycode from the server's own keymap), and
//! only then sent, so a batch with one bad key runs nothing. Keys and buttons still held are
//! released when the injector is dropped, so a closed viewer cannot leave Shift stuck down.

use std::collections::BTreeSet;
use std::sync::Arc;

use x11rb::connection::Connection;
use x11rb::protocol::xproto::{ConnectionExt as _, Window};
use x11rb::protocol::xtest::{self, ConnectionExt as _};

use crate::desktop::keys::keysym_for_code;
use crate::desktop::{DesktopError, InputEvent, InputInjector};

use super::display::Conn;

/// Core X11 event type codes, as XTEST's `type` field takes them (X protocol, KeyPress = 2 and so on).
const KEY_PRESS: u8 = 2;
const KEY_RELEASE: u8 = 3;
const BUTTON_PRESS: u8 = 4;
const BUTTON_RELEASE: u8 = 5;
const MOTION_NOTIFY: u8 = 6;

/// Wheel notches map to buttons 4 to 7 (X11's conventional wheel buttons).
const WHEEL_UP: u8 = 4;
const WHEEL_DOWN: u8 = 5;
const WHEEL_LEFT: u8 = 6;
const WHEEL_RIGHT: u8 = 7;

/// The server's keymap: the keysym in each column of each keycode.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Keymap {
    min_keycode: u8,
    columns: usize,
    keysyms: Vec<u32>,
}

impl Keymap {
    /// The keycode that produces `keysym` unshifted (column 0), else in any column.
    pub fn keycode_for(&self, keysym: u32) -> Option<u8> {
        if self.columns == 0 {
            return None;
        }
        let rows = self.keysyms.len() / self.columns;
        let find = |column: usize| {
            (0..rows)
                .find(|&row| self.keysyms[row * self.columns + column] == keysym)
                .map(|row| self.min_keycode.wrapping_add(row as u8))
        };
        find(0).or_else(|| (1..self.columns).find_map(find))
    }
}

/// One step of a resolved batch, ready to send.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    Motion { x: i16, y: i16 },
    Key { keycode: u8, down: bool },
    Button { button: u8, down: bool },
    ReleaseAll,
}

/// Turn one validated batch into steps. Pure, so the mapping is unit tested without a server.
/// `screen` is the root window's size now, and `keymap` the server's keymap.
pub fn resolve(events: &[InputEvent], screen: (u16, u16), keymap: &Keymap) -> Result<Vec<Step>, DesktopError> {
    let mut steps = Vec::new();
    for event in events {
        match event {
            InputEvent::Move { x, y } => {
                let max_x = f64::from(screen.0.saturating_sub(1));
                let max_y = f64::from(screen.1.saturating_sub(1));
                let px = (x.clamp(0.0, 1.0) * max_x).round() as i16;
                let py = (y.clamp(0.0, 1.0) * max_y).round() as i16;
                steps.push(Step::Motion { x: px, y: py });
            }
            InputEvent::Button { button, down } => {
                // DOM 0, 1, 2 are left, middle, right; X buttons 1, 2, 3.
                steps.push(Step::Button { button: button + 1, down: *down });
            }
            InputEvent::Wheel { dx, dy } => {
                let vertical = if *dy < 0 { WHEEL_UP } else { WHEEL_DOWN };
                for _ in 0..dy.unsigned_abs() {
                    steps.push(Step::Button { button: vertical, down: true });
                    steps.push(Step::Button { button: vertical, down: false });
                }
                let horizontal = if *dx < 0 { WHEEL_LEFT } else { WHEEL_RIGHT };
                for _ in 0..dx.unsigned_abs() {
                    steps.push(Step::Button { button: horizontal, down: true });
                    steps.push(Step::Button { button: horizontal, down: false });
                }
            }
            InputEvent::Key { code, down } => {
                let keysym = keysym_for_code(code)
                    .ok_or_else(|| DesktopError::new(format!("the key \"{code}\" is not supported")))?;
                let keycode = keymap
                    .keycode_for(keysym)
                    .ok_or_else(|| DesktopError::new(format!("the remote keyboard has no key for \"{code}\"")))?;
                steps.push(Step::Key { keycode, down: *down });
            }
            InputEvent::ReleaseAll => steps.push(Step::ReleaseAll),
        }
    }
    Ok(steps)
}

/// XTEST input for one X connection.
pub struct XtestInput {
    conn: Arc<Conn>,
    root: Window,
    keymap: Keymap,
    held_keys: BTreeSet<u8>,
    held_buttons: BTreeSet<u8>,
}

impl XtestInput {
    /// Check that the server has XTEST and load its keymap.
    pub fn new(conn: Arc<Conn>, root: Window) -> Result<XtestInput, DesktopError> {
        conn.xtest_get_version(2, 2)
            .map_err(|error| DesktopError::new(format!("the X server cannot send input: {error}")))?
            .reply()
            .map_err(|_| {
                DesktopError::new("the X server has no XTEST extension, so keyboard and mouse input cannot be sent")
            })?;
        let mut input = XtestInput { conn, root, keymap: Keymap::default(), held_keys: BTreeSet::new(), held_buttons: BTreeSet::new() };
        input.load_keymap()?;
        Ok(input)
    }

    fn load_keymap(&mut self) -> Result<(), DesktopError> {
        let setup = self.conn.setup();
        let (min, max) = (setup.min_keycode, setup.max_keycode);
        let count = max - min + 1;
        let reply = self
            .conn
            .get_keyboard_mapping(min, count)
            .map_err(keyboard_error)?
            .reply()
            .map_err(keyboard_error)?;
        self.keymap = Keymap {
            min_keycode: min,
            columns: usize::from(reply.keysyms_per_keycode),
            keysyms: reply.keysyms,
        };
        Ok(())
    }

    fn screen_size(&self) -> Result<(u16, u16), DesktopError> {
        let reply = self
            .conn
            .get_geometry(self.root)
            .map_err(keyboard_error)?
            .reply()
            .map_err(keyboard_error)?;
        Ok((reply.width, reply.height))
    }

    fn send(&mut self, step: Step) -> Result<(), DesktopError> {
        let result = match step {
            Step::Motion { x, y } => xtest::fake_input(&*self.conn, MOTION_NOTIFY, 0, x11rb::CURRENT_TIME, self.root, x, y, 0),
            Step::Key { keycode, down } => {
                if down {
                    self.held_keys.insert(keycode);
                } else {
                    self.held_keys.remove(&keycode);
                }
                xtest::fake_input(&*self.conn, if down { KEY_PRESS } else { KEY_RELEASE }, keycode, x11rb::CURRENT_TIME, self.root, 0, 0, 0)
            }
            Step::Button { button, down } => {
                if down {
                    self.held_buttons.insert(button);
                } else {
                    self.held_buttons.remove(&button);
                }
                xtest::fake_input(&*self.conn, if down { BUTTON_PRESS } else { BUTTON_RELEASE }, button, x11rb::CURRENT_TIME, self.root, 0, 0, 0)
            }
            Step::ReleaseAll => {
                self.release_everything()?;
                return Ok(());
            }
        };
        result.map(|_| ()).map_err(keyboard_error)
    }

    /// Send a release for every key and button still held.
    fn release_everything(&mut self) -> Result<(), DesktopError> {
        let keys: Vec<u8> = self.held_keys.iter().copied().collect();
        let buttons: Vec<u8> = self.held_buttons.iter().copied().collect();
        self.held_keys.clear();
        self.held_buttons.clear();
        for keycode in keys {
            xtest::fake_input(&*self.conn, KEY_RELEASE, keycode, x11rb::CURRENT_TIME, self.root, 0, 0, 0).map_err(keyboard_error)?;
        }
        for button in buttons {
            xtest::fake_input(&*self.conn, BUTTON_RELEASE, button, x11rb::CURRENT_TIME, self.root, 0, 0, 0).map_err(keyboard_error)?;
        }
        self.conn.flush().map_err(keyboard_error)?;
        Ok(())
    }
}

fn keyboard_error(error: impl std::fmt::Display) -> DesktopError {
    DesktopError::new(format!("the X server stopped accepting input: {error}"))
}

impl InputInjector for XtestInput {
    fn apply(&mut self, events: &[InputEvent]) -> Result<(), DesktopError> {
        let needs_keymap = events.iter().any(|event| matches!(event, InputEvent::Key { .. }));
        if needs_keymap {
            self.load_keymap()?;
        }
        let screen = if events.iter().any(|event| matches!(event, InputEvent::Move { .. })) {
            self.screen_size()?
        } else {
            (1, 1)
        };
        // Resolve everything before sending anything.
        let steps = resolve(events, screen, &self.keymap)?;
        for step in steps {
            self.send(step)?;
        }
        self.conn.flush().map_err(keyboard_error)?;
        Ok(())
    }

    fn release_all(&mut self) {
        let _ = self.release_everything();
    }
}

impl Drop for XtestInput {
    fn drop(&mut self) {
        self.release_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keymap() -> Keymap {
        // Keycodes 8..=11 with two columns (unshifted, shifted).
        Keymap {
            min_keycode: 8,
            columns: 2,
            keysyms: vec![
                0x61, 0x41, // keycode 8: a, A
                0x31, 0x21, // keycode 9: 1, !
                0xffe1, 0x0, // keycode 10: Shift_L
                0x62, 0x42, // keycode 11: b, B
            ],
        }
    }

    #[test]
    fn keysyms_resolve_to_keycodes_preferring_the_unshifted_column() {
        let map = keymap();
        assert_eq!(map.keycode_for(0x61), Some(8));
        assert_eq!(map.keycode_for(0x21), Some(9), "a shifted-only keysym is found in its column");
        assert_eq!(map.keycode_for(0xffe1), Some(10));
        assert_eq!(map.keycode_for(0x7a), None, "a key the remote keyboard lacks");
    }

    #[test]
    fn a_batch_resolves_to_xtest_steps_in_order() {
        let steps = resolve(
            &[
                InputEvent::Key { code: "KeyA".into(), down: true },
                InputEvent::Key { code: "KeyA".into(), down: false },
                InputEvent::Button { button: 2, down: true },
                InputEvent::Move { x: 0.5, y: 1.0 },
            ],
            (101, 51),
            &keymap(),
        )
        .unwrap();
        assert_eq!(
            steps,
            vec![
                Step::Key { keycode: 8, down: true },
                Step::Key { keycode: 8, down: false },
                Step::Button { button: 3, down: true },
                Step::Motion { x: 50, y: 50 },
            ]
        );
    }

    #[test]
    fn wheel_notches_become_press_and_release_pairs_on_the_wheel_buttons() {
        let steps = resolve(&[InputEvent::Wheel { dx: -1, dy: 2 }], (10, 10), &keymap()).unwrap();
        assert_eq!(
            steps,
            vec![
                Step::Button { button: 5, down: true },
                Step::Button { button: 5, down: false },
                Step::Button { button: 5, down: true },
                Step::Button { button: 5, down: false },
                Step::Button { button: 6, down: true },
                Step::Button { button: 6, down: false },
            ],
            "positive dy is down (button 5), negative dx is left (button 6)"
        );
        let up = resolve(&[InputEvent::Wheel { dx: 0, dy: -1 }], (10, 10), &keymap()).unwrap();
        assert_eq!(up[0], Step::Button { button: 4, down: true });
    }

    #[test]
    fn a_key_missing_from_the_keymap_fails_the_whole_batch_before_anything_is_sent() {
        let result = resolve(
            &[
                InputEvent::Key { code: "KeyA".into(), down: true },
                InputEvent::Key { code: "KeyZ".into(), down: true },
            ],
            (10, 10),
            &keymap(),
        );
        assert_eq!(result.unwrap_err().message, "the remote keyboard has no key for \"KeyZ\"");
        let unknown = resolve(&[InputEvent::Key { code: "Mystery".into(), down: true }], (10, 10), &keymap());
        assert!(unknown.unwrap_err().message.contains("not supported"));
    }

    #[test]
    fn moves_clamp_to_the_screen() {
        let steps = resolve(&[InputEvent::Move { x: 2.0, y: -1.0 }], (1920, 1080), &keymap()).unwrap();
        assert_eq!(steps, vec![Step::Motion { x: 1919, y: 0 }]);
    }
}
