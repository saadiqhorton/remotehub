//! Keyboard and pointer through `zwlr_virtual_pointer_v1` and `zwp_virtual_keyboard_v1`.
//!
//! The virtual keyboard carries its own US keymap, so a physical key types what `desktop::keys`
//! says it does, whatever the computer's own layout is. Keys are sent as Linux evdev codes
//! (`linux/input-event-codes.h`), and the modifier state is sent with them.

use std::collections::BTreeSet;
use std::io::Write;
use std::os::fd::AsFd;
use std::time::Instant;

use wayland_client::globals::GlobalListContents;
use wayland_client::protocol::{wl_output::WlOutput, wl_pointer, wl_registry::WlRegistry, wl_seat::WlSeat};
use wayland_client::{delegate_noop, Connection, Dispatch, QueueHandle};
use wayland_protocols_misc::zwp_virtual_keyboard_v1::client::{zwp_virtual_keyboard_manager_v1::ZwpVirtualKeyboardManagerV1, zwp_virtual_keyboard_v1::ZwpVirtualKeyboardV1};
use wayland_protocols_wlr::virtual_pointer::v1::client::{zwlr_virtual_pointer_manager_v1::ZwlrVirtualPointerManagerV1, zwlr_virtual_pointer_v1::ZwlrVirtualPointerV1};

use super::{connect, shared_file, Compositor};
use crate::desktop::{DesktopError, InputEvent, InputInjector};

const KEYMAP: &str = "xkb_keymap {
  xkb_keycodes { include \"evdev+aliases(qwerty)\" };
  xkb_types { include \"complete\" };
  xkb_compatibility { include \"complete\" };
  xkb_symbols { include \"pc+us+inet(evdev)\" };
};\n\0";
const XKB_V1: u32 = 1;
/// The range motion is sent in: the pointer's position as parts of this many.
const EXTENT: u32 = 65535;
/// One wheel notch, in the units `wl_pointer` uses.
const NOTCH: f64 = 15.0;

const SHIFT: u32 = 1;
const CAPS_LOCK: u32 = 2;
const CONTROL: u32 = 4;
const ALT: u32 = 8;
const NUM_LOCK: u32 = 16;
const SUPER: u32 = 64;

/// The evdev code of a DOM `KeyboardEvent.code`.
pub fn evdev_code(code: &str) -> Option<u32> {
    const KEYS: &[(&str, u32)] = &[
        ("Escape", 1), ("Digit1", 2), ("Digit2", 3), ("Digit3", 4), ("Digit4", 5), ("Digit5", 6), ("Digit6", 7),
        ("Digit7", 8), ("Digit8", 9), ("Digit9", 10), ("Digit0", 11), ("Minus", 12), ("Equal", 13), ("Backspace", 14),
        ("Tab", 15), ("KeyQ", 16), ("KeyW", 17), ("KeyE", 18), ("KeyR", 19), ("KeyT", 20), ("KeyY", 21), ("KeyU", 22),
        ("KeyI", 23), ("KeyO", 24), ("KeyP", 25), ("BracketLeft", 26), ("BracketRight", 27), ("Enter", 28),
        ("ControlLeft", 29), ("KeyA", 30), ("KeyS", 31), ("KeyD", 32), ("KeyF", 33), ("KeyG", 34), ("KeyH", 35),
        ("KeyJ", 36), ("KeyK", 37), ("KeyL", 38), ("Semicolon", 39), ("Quote", 40), ("Backquote", 41),
        ("ShiftLeft", 42), ("Backslash", 43), ("KeyZ", 44), ("KeyX", 45), ("KeyC", 46), ("KeyV", 47), ("KeyB", 48),
        ("KeyN", 49), ("KeyM", 50), ("Comma", 51), ("Period", 52), ("Slash", 53), ("ShiftRight", 54),
        ("NumpadMultiply", 55), ("AltLeft", 56), ("Space", 57), ("CapsLock", 58), ("F1", 59), ("F2", 60), ("F3", 61),
        ("F4", 62), ("F5", 63), ("F6", 64), ("F7", 65), ("F8", 66), ("F9", 67), ("F10", 68), ("NumLock", 69),
        ("ScrollLock", 70), ("Numpad7", 71), ("Numpad8", 72), ("Numpad9", 73), ("NumpadSubtract", 74),
        ("Numpad4", 75), ("Numpad5", 76), ("Numpad6", 77), ("NumpadAdd", 78), ("Numpad1", 79), ("Numpad2", 80),
        ("Numpad3", 81), ("Numpad0", 82), ("NumpadDecimal", 83), ("F11", 87), ("F12", 88), ("NumpadEnter", 96),
        ("ControlRight", 97), ("NumpadDivide", 98), ("PrintScreen", 99), ("AltRight", 100), ("Home", 102),
        ("ArrowUp", 103), ("PageUp", 104), ("ArrowLeft", 105), ("ArrowRight", 106), ("End", 107), ("ArrowDown", 108),
        ("PageDown", 109), ("Insert", 110), ("Delete", 111), ("NumpadEqual", 117), ("Pause", 119), ("MetaLeft", 125),
        ("MetaRight", 126), ("ContextMenu", 127),
    ];
    KEYS.iter().find(|(name, _)| *name == code).map(|(_, key)| *key)
}

/// The keys and buttons held, and the locks, from which the modifier state follows.
#[derive(Default)]
pub struct Keyboard {
    pub held: BTreeSet<u32>,
    pub locked: u32,
}

impl Keyboard {
    /// Record one key and return `(depressed, locked)` modifier masks after it.
    pub fn key(&mut self, key: u32, down: bool) -> (u32, u32) {
        let newly = if down {
            self.held.insert(key)
        } else {
            self.held.remove(&key);
            false
        };
        if newly {
            match key {
                58 => self.locked ^= CAPS_LOCK,
                69 => self.locked ^= NUM_LOCK,
                _ => {}
            }
        }
        let depressed = self.held.iter().fold(0, |mask, key| {
            mask | match key {
                42 | 54 => SHIFT,
                29 | 97 => CONTROL,
                56 | 100 => ALT,
                125 | 126 => SUPER,
                _ => 0,
            }
        });
        (depressed, self.locked)
    }
}

struct State;

/// Input for one stream, on its own connection to the compositor.
pub struct VirtualInput {
    compositor: Compositor<State>,
    pointer: ZwlrVirtualPointerV1,
    keyboard: ZwpVirtualKeyboardV1,
    keys: Keyboard,
    buttons: BTreeSet<u32>,
    started: Instant,
}

impl VirtualInput {
    pub fn new() -> Result<VirtualInput, DesktopError> {
        let mut compositor = connect::<State>()?;
        let qh = compositor.queue.handle();
        let missing = |what: &str| DesktopError::new(format!("this desktop offers no {what}, so it cannot be controlled"));
        let seat: WlSeat = compositor.globals.bind(&qh, 1..=1, ()).map_err(|_| missing("seat"))?;
        let output: WlOutput = compositor.globals.bind(&qh, 1..=2, ()).map_err(|_| missing("screen"))?;
        let pointers: ZwlrVirtualPointerManagerV1 = compositor.globals.bind(&qh, 1..=2, ()).map_err(|_| missing("virtual pointer"))?;
        let keyboards: ZwpVirtualKeyboardManagerV1 = compositor.globals.bind(&qh, 1..=1, ()).map_err(|_| missing("virtual keyboard"))?;
        // Version 2 ties absolute motion to the shared screen when there are several.
        let pointer = if wayland_client::Proxy::version(&pointers) >= 2 {
            pointers.create_virtual_pointer_with_output(Some(&seat), Some(&output), &qh, ())
        } else {
            pointers.create_virtual_pointer(Some(&seat), &qh, ())
        };
        let keyboard = keyboards.create_virtual_keyboard(&seat, &qh, ());
        let failed = |error: &dyn std::fmt::Display| DesktopError::new(format!("the keyboard could not be set up: {error}"));
        let mut file = shared_file().map_err(|error| failed(&error))?;
        file.write_all(KEYMAP.as_bytes()).map_err(|error| failed(&error))?;
        keyboard.keymap(XKB_V1, file.as_fd(), KEYMAP.len() as u32);
        compositor.queue.roundtrip(&mut State).map_err(|error| failed(&error))?;
        let keys = Keyboard { held: BTreeSet::new(), locked: NUM_LOCK };
        keyboard.modifiers(0, 0, keys.locked, 0);
        Ok(VirtualInput { compositor, pointer, keyboard, keys, buttons: BTreeSet::new(), started: Instant::now() })
    }

    fn time(&self) -> u32 {
        self.started.elapsed().as_millis() as u32
    }

    fn key(&mut self, key: u32, down: bool) {
        self.keyboard.key(self.time(), key, u32::from(down));
        let (depressed, locked) = self.keys.key(key, down);
        self.keyboard.modifiers(depressed, 0, locked, 0);
    }

    fn button(&mut self, button: u32, down: bool) {
        let state = if down { wl_pointer::ButtonState::Pressed } else { wl_pointer::ButtonState::Released };
        if down {
            self.buttons.insert(button);
        } else {
            self.buttons.remove(&button);
        }
        self.pointer.button(self.time(), button, state);
        self.pointer.frame();
    }

    fn wheel(&mut self, axis: wl_pointer::Axis, notches: i64) {
        if notches != 0 {
            let notches = notches.clamp(-100, 100) as i32;
            self.pointer.axis_source(wl_pointer::AxisSource::Wheel);
            self.pointer.axis_discrete(self.time(), axis, NOTCH * f64::from(notches), notches);
            self.pointer.frame();
        }
    }

    fn let_go(&mut self) {
        for key in self.keys.held.clone() {
            self.key(key, false);
        }
        for button in self.buttons.clone() {
            self.button(button, false);
        }
    }

    fn send(&mut self) -> Result<(), DesktopError> {
        self.compositor
            .queue
            .roundtrip(&mut State)
            .map(drop)
            .map_err(|error| DesktopError::new(format!("the desktop stopped accepting input: {error}")))
    }
}

/// The evdev button for a DOM button number.
fn evdev_button(button: u8) -> Option<u32> {
    match button {
        0 => Some(0x110),
        1 => Some(0x112),
        2 => Some(0x111),
        _ => None,
    }
}

impl InputInjector for VirtualInput {
    fn apply(&mut self, events: &[InputEvent]) -> Result<(), DesktopError> {
        // Resolve every code first, so a batch with an unknown one does nothing.
        for event in events {
            let known = match event {
                InputEvent::Key { code, .. } => evdev_code(code).is_some(),
                InputEvent::Button { button, .. } => evdev_button(*button).is_some(),
                _ => true,
            };
            if !known {
                return Err(DesktopError::new("that key or button is not supported"));
            }
        }
        for event in events {
            match event {
                InputEvent::Move { x, y } => {
                    let part = |value: f64| (value.clamp(0.0, 1.0) * f64::from(EXTENT)).round() as u32;
                    self.pointer.motion_absolute(self.time(), part(*x), part(*y), EXTENT, EXTENT);
                    self.pointer.frame();
                }
                InputEvent::Button { button, down } => {
                    if let Some(button) = evdev_button(*button) {
                        self.button(button, *down);
                    }
                }
                InputEvent::Wheel { dx, dy } => {
                    self.wheel(wl_pointer::Axis::VerticalScroll, *dy);
                    self.wheel(wl_pointer::Axis::HorizontalScroll, *dx);
                }
                InputEvent::Key { code, down } => {
                    if let Some(key) = evdev_code(code) {
                        self.key(key, *down);
                    }
                }
                InputEvent::ReleaseAll => self.let_go(),
            }
        }
        self.send()
    }

    fn release_all(&mut self) {
        self.let_go();
        let _ = self.send();
    }
}

impl Drop for VirtualInput {
    fn drop(&mut self) {
        self.release_all();
        self.keyboard.destroy();
        self.pointer.destroy();
        let _ = self.compositor.conn.flush();
    }
}

impl Dispatch<WlRegistry, GlobalListContents> for State {
    fn event(_: &mut Self, _: &WlRegistry, _: <WlRegistry as wayland_client::Proxy>::Event, _: &GlobalListContents, _: &Connection, _: &QueueHandle<Self>) {}
}

delegate_noop!(State: ignore WlSeat);
delegate_noop!(State: ignore WlOutput);
delegate_noop!(State: ZwlrVirtualPointerManagerV1);
delegate_noop!(State: ZwlrVirtualPointerV1);
delegate_noop!(State: ZwpVirtualKeyboardManagerV1);
delegate_noop!(State: ZwpVirtualKeyboardV1);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_key_the_protocol_accepts_has_an_evdev_code() {
        for letter in 'A'..='Z' {
            assert!(evdev_code(&format!("Key{letter}")).is_some(), "Key{letter}");
        }
        for n in 0..10 {
            assert!(evdev_code(&format!("Digit{n}")).is_some());
            assert!(evdev_code(&format!("Numpad{n}")).is_some());
        }
        for n in 1..=12 {
            assert!(evdev_code(&format!("F{n}")).is_some());
        }
        assert_eq!(evdev_code("KeyA"), Some(30));
        assert_eq!(evdev_code("Mystery"), None);
    }

    #[test]
    fn modifiers_follow_the_held_keys_and_locks_toggle_once_per_press() {
        let mut keyboard = Keyboard::default();
        assert_eq!(keyboard.key(42, true), (SHIFT, 0));
        assert_eq!(keyboard.key(125, true), (SHIFT | SUPER, 0));
        assert_eq!(keyboard.key(42, false), (SUPER, 0));
        assert_eq!(keyboard.key(125, false), (0, 0));
        assert_eq!(keyboard.key(58, true), (0, CAPS_LOCK));
        assert_eq!(keyboard.key(58, true), (0, CAPS_LOCK), "a repeat does not toggle again");
        assert_eq!(keyboard.key(58, false), (0, CAPS_LOCK));
        assert_eq!(keyboard.key(58, true), (0, 0));
    }
}
