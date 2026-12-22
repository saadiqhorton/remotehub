//! Platform-independent pixel work for captured frames (SAA-307): display
//! rotation and hardware cursor compositing over BGRA8 pixels.
//!
//! Backends translate their native descriptions into [`Rotation`] and
//! [`CursorShape`]; nothing here knows about any particular OS, so it is unit
//! tested on every platform.

/// How the display is rotated relative to the surface the backend reads.
/// The angle is the clockwise turn that makes the surface upright.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Rotation {
    #[default]
    Identity,
    Clockwise90,
    Clockwise180,
    Clockwise270,
}

impl Rotation {
    /// Upright size of a `width` x `height` surface.
    pub fn apply_to_size(self, width: u32, height: u32) -> (u32, u32) {
        match self {
            Rotation::Identity | Rotation::Clockwise180 => (width, height),
            Rotation::Clockwise90 | Rotation::Clockwise270 => (height, width),
        }
    }
}

/// Copy a surface whose rows are `stride` bytes apart into tightly packed,
/// upright BGRA8 pixels. Returns the pixels with their width and height, or
/// `None` if `source` is too small for the stated geometry.
pub fn upright(source: &[u8], width: u32, height: u32, stride: u32, rotation: Rotation) -> Option<(Vec<u8>, u32, u32)> {
    let (w, h, stride) = (width as usize, height as usize, stride as usize);
    let row = w.checked_mul(4)?;
    if w == 0 || h == 0 || stride < row || source.len() < stride.checked_mul(h - 1)?.checked_add(row)? {
        return None;
    }
    let (out_width, out_height) = rotation.apply_to_size(width, height);
    let out_row = out_width as usize * 4;
    let mut pixels = vec![0u8; out_row * out_height as usize];
    if rotation == Rotation::Identity {
        for (y, out) in pixels.chunks_exact_mut(row).enumerate() {
            out.copy_from_slice(&source[y * stride..y * stride + row]);
        }
    } else {
        for (dy, out) in pixels.chunks_exact_mut(out_row).enumerate() {
            for (dx, pixel) in out.chunks_exact_mut(4).enumerate() {
                let (sx, sy) = match rotation {
                    Rotation::Clockwise90 => (dy, h - 1 - dx),
                    Rotation::Clockwise180 => (w - 1 - dx, h - 1 - dy),
                    Rotation::Clockwise270 => (w - 1 - dy, dx),
                    Rotation::Identity => (dx, dy),
                };
                let i = sy * stride + sx * 4;
                pixel.copy_from_slice(&source[i..i + 4]);
            }
        }
    }
    Some((pixels, out_width, out_height))
}

/// The three pointer bitmap formats a display driver hands out.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CursorKind {
    /// 1 bit per pixel, most significant bit first: an AND mask followed by an
    /// XOR mask of the same size. `CursorShape::height` counts both.
    Monochrome,
    /// 32-bit BGRA with straight (not premultiplied) alpha.
    Color,
    /// 32-bit BGRA where alpha is a mask: 0 replaces the screen pixel, 0xFF
    /// XORs the colour with it.
    MaskedColor,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CursorShape {
    pub kind: CursorKind,
    pub width: u32,
    pub height: u32,
    /// Bytes per bitmap row.
    pub pitch: u32,
    pub data: Vec<u8>,
}

impl CursorShape {
    /// Rows the cursor covers on screen.
    pub fn visible_height(&self) -> u32 {
        match self.kind {
            CursorKind::Monochrome => self.height / 2,
            CursorKind::Color | CursorKind::MaskedColor => self.height,
        }
    }

    fn is_complete(&self) -> bool {
        let row = match self.kind {
            CursorKind::Monochrome => (self.width as usize).div_ceil(8),
            CursorKind::Color | CursorKind::MaskedColor => self.width as usize * 4,
        };
        let pitch = self.pitch as usize;
        pitch >= row && pitch.checked_mul(self.height as usize).is_some_and(|needed| self.data.len() >= needed)
    }
}

/// Draw `shape` onto packed BGRA8 `pixels` of `width` x `height`, with the
/// bitmap's top-left corner at (`left`, `top`). The position may be negative or
/// past an edge; the cursor is clipped. The hotspot plays no part: capture APIs
/// report the position of the bitmap, not of the click point.
///
/// A malformed shape or frame is ignored and `false` is returned.
pub fn composite_cursor(pixels: &mut [u8], width: u32, height: u32, shape: &CursorShape, left: i32, top: i32) -> bool {
    let (width, height) = (width as usize, height as usize);
    if !shape.is_complete() || !width.checked_mul(height).and_then(|n| n.checked_mul(4)).is_some_and(|n| pixels.len() >= n) {
        return false;
    }
    let pitch = shape.pitch as usize;
    let rows = shape.visible_height() as usize;
    for row in 0..rows {
        let y = i64::from(top) + row as i64;
        if y < 0 || y >= height as i64 {
            continue;
        }
        for column in 0..shape.width as usize {
            let x = i64::from(left) + column as i64;
            if x < 0 || x >= width as i64 {
                continue;
            }
            let at = (y as usize * width + x as usize) * 4;
            let screen = &mut pixels[at..at + 3];
            match shape.kind {
                CursorKind::Monochrome => {
                    let bit = 0x80u8 >> (column % 8);
                    let and = if shape.data[row * pitch + column / 8] & bit != 0 { 0xFF } else { 0x00 };
                    let xor = if shape.data[(rows + row) * pitch + column / 8] & bit != 0 { 0xFF } else { 0x00 };
                    for channel in screen {
                        *channel = (*channel & and) ^ xor;
                    }
                }
                CursorKind::Color => {
                    let source = &shape.data[row * pitch + column * 4..][..4];
                    let alpha = u32::from(source[3]);
                    for (channel, value) in screen.iter_mut().zip(source) {
                        *channel = ((u32::from(*value) * alpha + u32::from(*channel) * (255 - alpha) + 127) / 255) as u8;
                    }
                }
                CursorKind::MaskedColor => {
                    let source = &shape.data[row * pitch + column * 4..][..4];
                    for (channel, value) in screen.iter_mut().zip(source) {
                        *channel = if source[3] == 0 { *value } else { *channel ^ *value };
                    }
                }
            }
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A frame whose every pixel is `bgr` with opaque alpha.
    fn solid(width: usize, height: usize, bgr: [u8; 3]) -> Vec<u8> {
        [bgr[0], bgr[1], bgr[2], 255].repeat(width * height)
    }

    fn pixel(pixels: &[u8], width: usize, x: usize, y: usize) -> [u8; 4] {
        pixels[(y * width + x) * 4..][..4].try_into().unwrap()
    }

    #[test]
    fn monochrome_applies_the_and_then_xor_masks() {
        // Four columns: black, white, transparent, inverted.
        let shape = CursorShape {
            kind: CursorKind::Monochrome,
            width: 4,
            height: 2,
            pitch: 1,
            data: vec![0b0011_0000, 0b0101_0000],
        };
        let mut frame = solid(4, 1, [10, 20, 30]);
        assert!(composite_cursor(&mut frame, 4, 1, &shape, 0, 0));
        assert_eq!(pixel(&frame, 4, 0, 0), [0, 0, 0, 255]);
        assert_eq!(pixel(&frame, 4, 1, 0), [255, 255, 255, 255]);
        assert_eq!(pixel(&frame, 4, 2, 0), [10, 20, 30, 255]);
        assert_eq!(pixel(&frame, 4, 3, 0), [245, 235, 225, 255]);
    }

    #[test]
    fn monochrome_reads_bits_past_the_first_byte_and_honours_pitch() {
        // 9 columns, 2 rows on screen, 4-byte pitch. Only column 8 of row 1 is white.
        let mut data = vec![0u8; 16];
        data[0..8].copy_from_slice(&[0xFF, 0x80, 0, 0, 0xFF, 0x80, 0, 0]); // AND: keep screen
        data[4..6].copy_from_slice(&[0xFF, 0x00]); // row 1, column 8: clear AND
        data[12..14].copy_from_slice(&[0x00, 0x80]); // row 1, column 8: set XOR
        let shape = CursorShape { kind: CursorKind::Monochrome, width: 9, height: 4, pitch: 4, data };
        let mut frame = solid(9, 2, [10, 20, 30]);
        let mut expected = frame.clone();
        expected[(9 + 8) * 4..][..3].fill(255);
        assert!(composite_cursor(&mut frame, 9, 2, &shape, 0, 0));
        assert_eq!(frame, expected);
    }

    #[test]
    fn color_alpha_blends() {
        let shape = CursorShape {
            kind: CursorKind::Color,
            width: 3,
            height: 1,
            pitch: 12,
            data: vec![200, 100, 50, 255, 200, 100, 50, 0, 200, 100, 50, 128],
        };
        let mut frame = solid(3, 1, [0, 0, 0]);
        assert!(composite_cursor(&mut frame, 3, 1, &shape, 0, 0));
        assert_eq!(pixel(&frame, 3, 0, 0), [200, 100, 50, 255]);
        assert_eq!(pixel(&frame, 3, 1, 0), [0, 0, 0, 255]);
        assert_eq!(pixel(&frame, 3, 2, 0), [100, 50, 25, 255]);
    }

    #[test]
    fn masked_color_replaces_or_xors_by_mask() {
        let shape = CursorShape {
            kind: CursorKind::MaskedColor,
            width: 2,
            height: 1,
            pitch: 8,
            data: vec![1, 2, 3, 0x00, 0xFF, 0x0F, 0x00, 0xFF],
        };
        let mut frame = solid(2, 1, [10, 20, 30]);
        assert!(composite_cursor(&mut frame, 2, 1, &shape, 0, 0));
        assert_eq!(pixel(&frame, 2, 0, 0), [1, 2, 3, 255]);
        assert_eq!(pixel(&frame, 2, 1, 0), [245, 27, 30, 255]);
    }

    #[test]
    fn cursor_is_clipped_at_every_edge_using_the_matching_shape_pixels() {
        // 2x2 opaque shape with a different blue value in each pixel.
        let data = [1u8, 2, 3, 4].iter().flat_map(|v| [*v, 0, 0, 255]).collect();
        let shape = CursorShape { kind: CursorKind::Color, width: 2, height: 2, pitch: 8, data };
        for (left, top, x, y, blue) in [(-1, -1, 0, 0, 4), (2, -1, 2, 0, 3), (-1, 2, 0, 2, 2), (2, 2, 2, 2, 1)] {
            let mut frame = solid(3, 3, [0, 0, 0]);
            assert!(composite_cursor(&mut frame, 3, 3, &shape, left, top));
            let mut expected = solid(3, 3, [0, 0, 0]);
            expected[(y * 3 + x) * 4] = blue;
            assert_eq!(frame, expected, "at ({left}, {top})");
        }
        let mut frame = solid(3, 3, [0, 0, 0]);
        composite_cursor(&mut frame, 3, 3, &shape, i32::MIN, i32::MAX);
        assert_eq!(frame, solid(3, 3, [0, 0, 0]));
    }

    #[test]
    fn malformed_shape_is_ignored() {
        let shape = CursorShape { kind: CursorKind::Color, width: 32, height: 32, pitch: 128, data: vec![255; 16] };
        let mut frame = solid(4, 4, [1, 1, 1]);
        assert!(!composite_cursor(&mut frame, 4, 4, &shape, 0, 0));
        assert_eq!(frame, solid(4, 4, [1, 1, 1]));
    }

    /// A 3x2 surface with pixels numbered in reading order and 4 bytes of row padding.
    fn numbered() -> Vec<u8> {
        [1u8, 2, 3, 0, 4, 5, 6, 0].iter().flat_map(|v| [*v; 4]).collect()
    }

    #[test]
    fn rotation_produces_upright_packed_pixels() {
        let cases: [(Rotation, (u32, u32), &[u8]); 4] = [
            (Rotation::Identity, (3, 2), &[1, 2, 3, 4, 5, 6]),
            (Rotation::Clockwise90, (2, 3), &[4, 1, 5, 2, 6, 3]),
            (Rotation::Clockwise180, (3, 2), &[6, 5, 4, 3, 2, 1]),
            (Rotation::Clockwise270, (2, 3), &[3, 6, 2, 5, 1, 4]),
        ];
        for (rotation, size, order) in cases {
            let (pixels, width, height) = upright(&numbered(), 3, 2, 16, rotation).unwrap();
            assert_eq!((width, height), size, "{rotation:?}");
            assert_eq!(pixels, order.iter().flat_map(|v| [*v; 4]).collect::<Vec<u8>>(), "{rotation:?}");
        }
    }

    #[test]
    fn short_surface_is_rejected() {
        assert!(upright(&[0; 8], 3, 2, 16, Rotation::Identity).is_none());
        assert!(upright(&numbered(), 3, 2, 4, Rotation::Identity).is_none());
    }
}
