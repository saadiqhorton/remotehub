//! DOM `KeyboardEvent.code` to X11 keysym (SAA-315).
//!
//! `code` names a physical key, as the UI Events specification defines it
//! (<https://www.w3.org/TR/uievents-code/>). The keysym is the character that key produces with
//! no modifiers on the US layout, for example `KeyA` is `a` and `Digit1` is `1`. The platform
//! backend looks that keysym up in the server's own keymap, so the key a viewer presses is the
//! key the remote system types, and Shift, AltGr and Caps Lock come from the events the browser
//! also sends.
//!
//! Keysym values are from X11 `keysymdef.h` (Latin-1 characters use their code point; the
//! function keys and modifiers are in the `0xff..` range).

/// The unshifted keysym for a DOM `code`, or `None` if the code is not one this table knows.
pub fn keysym_for_code(code: &str) -> Option<u32> {
    if let Some(letter) = code.strip_prefix("Key") {
        let mut chars = letter.chars();
        if let (Some(c), None) = (chars.next(), chars.next()) {
            if c.is_ascii_uppercase() {
                return Some(u32::from(c.to_ascii_lowercase()));
            }
        }
        return None;
    }
    if let Some(digit) = code.strip_prefix("Digit") {
        return match digit.as_bytes() {
            [d @ b'0'..=b'9'] => Some(u32::from(*d)),
            _ => None,
        };
    }
    if let Some(number) = code.strip_prefix("Numpad") {
        return match number {
            "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" => {
                Some(0xffb0 + u32::from(number.as_bytes()[0] - b'0'))
            }
            "Decimal" => Some(0xffae),
            "Add" => Some(0xffab),
            "Subtract" => Some(0xffad),
            "Multiply" => Some(0xffaa),
            "Divide" => Some(0xffaf),
            "Enter" => Some(0xff8d),
            "Equal" => Some(0xffbd),
            _ => None,
        };
    }
    if let Some(number) = code.strip_prefix('F') {
        if let Ok(n) = number.parse::<u32>() {
            if (1..=12).contains(&n) && !number.starts_with('+') && !number.starts_with('0') {
                return Some(0xffbe + n - 1);
            }
        }
        return None;
    }
    Some(match code {
        "Minus" => 0x2d,
        "Equal" => 0x3d,
        "BracketLeft" => 0x5b,
        "BracketRight" => 0x5d,
        "Backslash" => 0x5c,
        "Semicolon" => 0x3b,
        "Quote" => 0x27,
        "Backquote" => 0x60,
        "Comma" => 0x2c,
        "Period" => 0x2e,
        "Slash" => 0x2f,
        "Space" => 0x20,
        "Enter" => 0xff0d,
        "Tab" => 0xff09,
        "Backspace" => 0xff08,
        "Escape" => 0xff1b,
        "CapsLock" => 0xffe5,
        "ShiftLeft" => 0xffe1,
        "ShiftRight" => 0xffe2,
        "ControlLeft" => 0xffe3,
        "ControlRight" => 0xffe4,
        "AltLeft" => 0xffe9,
        "AltRight" => 0xffea,
        "MetaLeft" => 0xffeb,
        "MetaRight" => 0xffec,
        "ContextMenu" => 0xff67,
        "ArrowLeft" => 0xff51,
        "ArrowUp" => 0xff52,
        "ArrowRight" => 0xff53,
        "ArrowDown" => 0xff54,
        "Home" => 0xff50,
        "End" => 0xff57,
        "PageUp" => 0xff55,
        "PageDown" => 0xff56,
        "Insert" => 0xff63,
        "Delete" => 0xffff,
        "NumLock" => 0xff7f,
        "PrintScreen" => 0xff61,
        "ScrollLock" => 0xff14,
        "Pause" => 0xff13,
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn letters_and_digits_are_their_unshifted_characters() {
        assert_eq!(keysym_for_code("KeyA"), Some(0x61));
        assert_eq!(keysym_for_code("KeyZ"), Some(0x7a));
        assert_eq!(keysym_for_code("Digit0"), Some(0x30));
        assert_eq!(keysym_for_code("Digit9"), Some(0x39));
        assert_eq!(keysym_for_code("KeyAB"), None);
        assert_eq!(keysym_for_code("Keya"), None);
        assert_eq!(keysym_for_code("Digit10"), None);
    }

    #[test]
    fn modifiers_editing_and_navigation_use_x_names() {
        assert_eq!(keysym_for_code("ShiftLeft"), Some(0xffe1));
        assert_eq!(keysym_for_code("Enter"), Some(0xff0d));
        assert_eq!(keysym_for_code("Backspace"), Some(0xff08));
        assert_eq!(keysym_for_code("ArrowLeft"), Some(0xff51));
        assert_eq!(keysym_for_code("Delete"), Some(0xffff));
        assert_eq!(keysym_for_code("Quote"), Some(0x27));
    }

    #[test]
    fn function_and_keypad_keys_are_covered() {
        assert_eq!(keysym_for_code("F1"), Some(0xffbe));
        assert_eq!(keysym_for_code("F12"), Some(0xffc9));
        assert_eq!(keysym_for_code("F13"), None);
        assert_eq!(keysym_for_code("F0"), None);
        assert_eq!(keysym_for_code("Numpad7"), Some(0xffb7));
        assert_eq!(keysym_for_code("NumpadEnter"), Some(0xff8d));
    }

    #[test]
    fn unknown_codes_are_refused_not_guessed() {
        assert_eq!(keysym_for_code(""), None);
        assert_eq!(keysym_for_code("Unidentified"), None);
        assert_eq!(keysym_for_code("IntlBackslash"), None);
        assert_eq!(keysym_for_code("AudioVolumeUp"), None);
    }
}
