//! H.264 framing for the native stream: Annex-B access units, the codec string, and the
//! bounded queue that keeps a slow viewer on the live picture (SAA-315).
//!
//! The encoder is asked for access unit delimiters (AUD, NAL type 9), so each access unit
//! starts at an AUD. An access unit is a key frame when it contains an IDR slice (NAL type 5).

use std::collections::VecDeque;

use super::ScreenEvent;

/// Largest access unit the agent will send. The outbound WebSocket frame is capped at 1 MiB and
/// the event is base64 (4/3) plus JSON, so 700 KiB leaves room. Bigger units are dropped and the
/// stream waits for the next key frame.
pub const MAX_ACCESS_UNIT_BYTES: usize = 700 * 1024;

/// Rate control both encoders run with (ffmpeg `-maxrate`/`-bufsize`, GStreamer `bitrate` and
/// `vbv-buf-capacity`). The VBV buffer is 4096 kbit (512 KiB), so one key frame stays under
/// [`MAX_ACCESS_UNIT_BYTES`] even for noise at 1080p; 8 Mbit/s keeps ordinary desktop pictures sharp.
pub const VBV_MAXRATE_KBPS: u32 = 8000;
pub const VBV_BUFSIZE_KBIT: u32 = 4096;
/// The same buffer in milliseconds at `VBV_MAXRATE_KBPS` (4096 / 8000 s).
pub const VBV_BUFFER_MS: u32 = 512;

/// How many key frames in a row may be too large before the capture is called stopped. The viewer
/// then gets a plain-words reason instead of "Loading the screen…" forever.
pub const OVERSIZE_KEY_FRAMES_GIVE_UP: u32 = 3;
const TOO_LARGE_REASON: &str = "its pictures are too large to send, so the screen is too detailed for this stream and no picture can be shown. Try a plainer background or a smaller window.";

const NAL_SPS: u8 = 7;
const NAL_IDR: u8 = 5;
const NAL_AUD: u8 = 9;

/// One encoded picture: Annex-B bytes (start codes included), and whether it is a key frame.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccessUnit {
    pub key: bool,
    pub data: Vec<u8>,
}

/// The first sequence parameter set's `profile_idc`, `constraint_set` flags and `level_idc`.
pub type Profile = [u8; 3];

/// Builds the WebCodecs codec string for an H.264 stream, for example `avc1.42C01F`.
pub fn codec_string(profile: Profile) -> String {
    format!("avc1.{:02X}{:02X}{:02X}", profile[0], profile[1], profile[2])
}

/// Splits a raw Annex-B byte stream into access units, one call at a time.
#[derive(Debug, Default)]
pub struct AccessUnitSplitter {
    /// Unread bytes. While a unit is open, its delimiter is at offset 0.
    buffer: Vec<u8>,
    /// Whether an AUD has opened the unit at offset 0 yet.
    open: bool,
    /// Whether the open unit has an IDR slice.
    unit_is_key: bool,
    /// Next offset to look for a start code.
    scan: usize,
    profile: Option<Profile>,
}

impl AccessUnitSplitter {
    pub fn new() -> AccessUnitSplitter {
        AccessUnitSplitter::default()
    }

    /// The first SPS seen so far, once the stream has produced one.
    pub fn profile(&self) -> Option<Profile> {
        self.profile
    }

    /// Feed more bytes. Returns every access unit that is now complete, in order.
    pub fn push(&mut self, bytes: &[u8]) -> Vec<AccessUnit> {
        self.buffer.extend_from_slice(bytes);
        let mut units = Vec::new();
        while let Some((start, nal_type)) = self.next_nal() {
            match nal_type {
                NAL_AUD => {
                    // A four-byte start code's leading zero belongs to the delimiter, not the unit before.
                    let cut = if start > 0 && self.buffer[start - 1] == 0 { start - 1 } else { start };
                    if self.open {
                        units.push(self.take_unit(cut));
                    } else {
                        // Bytes before the first delimiter cannot start a unit.
                        self.consume(cut);
                    }
                    self.open = true;
                    self.unit_is_key = false;
                }
                NAL_IDR => self.unit_is_key = true,
                NAL_SPS if self.profile.is_none() => {
                    self.profile = Some([self.buffer[start + 4], self.buffer[start + 5], self.buffer[start + 6]]);
                }
                _ => {}
            }
        }
        units
    }

    /// The unit still open at the end of the stream, if any.
    pub fn finish(&mut self) -> Option<AccessUnit> {
        if !self.open {
            return None;
        }
        let end = self.buffer.len();
        Some(self.take_unit(end))
    }

    /// Find the next start code at or after `scan` whose NAL header (and, for an SPS, its three
    /// profile bytes) is already buffered. Returns the offset of the 0x000001 pattern and the NAL
    /// type. Leaves `scan` at the byte after the header, so each NAL is visited once.
    fn next_nal(&mut self) -> Option<(usize, u8)> {
        let buffer = &self.buffer;
        let mut at = self.scan;
        while at + 3 < buffer.len() {
            if buffer[at] == 0 && buffer[at + 1] == 0 && buffer[at + 2] == 1 {
                let header = buffer[at + 3];
                let nal_type = header & 0x1f;
                if nal_type == NAL_SPS && self.profile.is_none() && at + 7 > buffer.len() {
                    // Wait for the profile bytes before moving past this SPS.
                    self.scan = at;
                    return None;
                }
                self.scan = at + 4;
                return Some((at, nal_type));
            }
            at += 1;
        }
        // Keep the last three bytes: a start code may be split across two pushes.
        self.scan = buffer.len().saturating_sub(3).max(self.scan);
        None
    }

    /// Close the open unit at `end` (its bytes are `buffer[..end]`) and hand it out.
    fn take_unit(&mut self, end: usize) -> AccessUnit {
        let data = self.buffer[..end].to_vec();
        let key = self.unit_is_key;
        self.consume(end);
        self.open = false;
        self.unit_is_key = false;
        AccessUnit { key, data }
    }

    /// Drop the first `end` bytes of the buffer and move the scan position with them.
    fn consume(&mut self, end: usize) {
        self.buffer.drain(..end);
        self.scan = self.scan.saturating_sub(end);
    }
}

/// Access units waiting for the connection, at most about one second of them.
///
/// When the queue is full, or a unit is too large to send, everything up to the next key frame
/// is dropped: a delta frame without its reference is useless to the viewer. Pushing never blocks.
#[derive(Debug)]
pub struct FrameQueue {
    frames: VecDeque<AccessUnit>,
    capacity: usize,
    /// True until a key frame arrives; delta frames are dropped meanwhile.
    waiting_for_key: bool,
    dropped: u64,
    /// Key frames in a row that were too large to send, with nothing queued in between.
    oversize_keys: u32,
    end: Option<String>,
    end_delivered: bool,
    profile: Option<Profile>,
}

impl FrameQueue {
    /// A queue holding `fps` frames, which is one second of video.
    pub fn new(fps: u32) -> FrameQueue {
        FrameQueue {
            frames: VecDeque::new(),
            capacity: fps.max(1) as usize,
            waiting_for_key: true,
            dropped: 0,
            oversize_keys: 0,
            end: None,
            end_delivered: false,
            profile: None,
        }
    }

    pub fn set_profile(&mut self, profile: Profile) {
        self.profile.get_or_insert(profile);
    }

    pub fn profile(&self) -> Option<Profile> {
        self.profile
    }

    pub fn dropped(&self) -> u64 {
        self.dropped
    }

    pub fn push(&mut self, unit: AccessUnit) {
        if self.end.is_some() || self.end_delivered {
            return;
        }
        if unit.data.len() > MAX_ACCESS_UNIT_BYTES {
            self.dropped += 1;
            self.waiting_for_key = true;
            if unit.key {
                self.oversize_keys += 1;
                if self.oversize_keys >= OVERSIZE_KEY_FRAMES_GIVE_UP {
                    self.finish(TOO_LARGE_REASON.to_string());
                }
            }
            return;
        }
        if self.waiting_for_key && !unit.key {
            self.dropped += 1;
            return;
        }
        if self.frames.len() >= self.capacity {
            self.dropped += self.frames.len() as u64;
            self.frames.clear();
            self.waiting_for_key = true;
            if !unit.key {
                self.dropped += 1;
                return;
            }
        }
        self.waiting_for_key = false;
        self.oversize_keys = 0;
        self.frames.push_back(unit);
    }

    /// Record why capture stopped. The first reason wins.
    pub fn finish(&mut self, reason: String) {
        if !self.end_delivered {
            self.end.get_or_insert(reason);
        }
    }

    pub fn has_end(&self) -> bool {
        self.end.is_some() || self.end_delivered
    }

    /// Queued frames first, then the end, once.
    pub fn pop(&mut self) -> Option<ScreenEvent> {
        if let Some(unit) = self.frames.pop_front() {
            return Some(ScreenEvent::Frame(unit));
        }
        let end = self.end.take()?;
        self.end_delivered = true;
        Some(ScreenEvent::End(end))
    }
}

/// For tests that encode for real: (units, key frames, largest unit in bytes) of an Annex-B stream.
#[cfg(test)]
pub fn unit_summary(stream: &[u8]) -> (usize, usize, usize) {
    let mut splitter = AccessUnitSplitter::new();
    let mut units = splitter.push(stream);
    units.extend(splitter.finish());
    let keys = units.iter().filter(|unit| unit.key).count();
    let largest = units.iter().map(|unit| unit.data.len()).max().unwrap_or(0);
    (units.len(), keys, largest)
}

#[cfg(test)]
mod tests {
    use super::*;

    const PPS: [u8; 7] = [0, 0, 0, 1, 0x68, 0xCE, 0x3C];
    const AUD: [u8; 6] = [0, 0, 0, 1, 0x09, 0xF0];

    fn key_unit() -> Vec<u8> {
        // AUD, SPS (level byte 0x1F), PPS, IDR slice.
        let mut out = AUD.to_vec();
        out.extend_from_slice(&[0, 0, 0, 1, 0x67, 0x42, 0xC0, 0x1F]);
        out.extend_from_slice(&PPS);
        out.extend_from_slice(&[0, 0, 0, 1, 0x65, 0x88, 0x84]);
        out
    }

    fn delta_unit() -> Vec<u8> {
        let mut out = AUD.to_vec();
        out.extend_from_slice(&[0, 0, 0, 1, 0x41, 0x9A, 0x22]);
        out
    }

    fn stream(units: &[Vec<u8>]) -> Vec<u8> {
        units.concat()
    }

    fn split_all(bytes: &[u8], chunk: usize) -> Vec<AccessUnit> {
        let mut splitter = AccessUnitSplitter::new();
        let mut out = Vec::new();
        for piece in bytes.chunks(chunk) {
            out.extend(splitter.push(piece));
        }
        out.extend(splitter.finish());
        out
    }

    #[test]
    fn splits_on_access_unit_delimiters_and_marks_key_frames() {
        let bytes = stream(&[key_unit(), delta_unit(), delta_unit(), key_unit()]);
        let units = split_all(&bytes, bytes.len());
        assert_eq!(units.len(), 4);
        assert_eq!(units.iter().map(|unit| unit.key).collect::<Vec<_>>(), [true, false, false, true]);
        assert_eq!(units[0].data, key_unit());
        assert_eq!(units[1].data, delta_unit());
    }

    #[test]
    fn the_result_does_not_depend_on_how_the_bytes_arrive() {
        let bytes = stream(&[key_unit(), delta_unit(), key_unit()]);
        let whole = split_all(&bytes, bytes.len());
        for chunk in 1..=9 {
            assert_eq!(split_all(&bytes, chunk), whole, "chunk size {chunk}");
        }
    }

    #[test]
    fn the_open_unit_is_held_until_the_next_delimiter_or_the_end() {
        let mut splitter = AccessUnitSplitter::new();
        assert!(splitter.push(&key_unit()).is_empty(), "no delimiter after it yet");
        let units = splitter.push(&AUD);
        assert_eq!(units.len(), 1);
        assert_eq!(units[0].data, key_unit());
        let last = splitter.finish().expect("the trailing unit");
        assert_eq!(last.data, AUD.to_vec());
        assert!(!last.key);
        assert!(splitter.finish().is_none());
    }

    #[test]
    fn bytes_before_the_first_delimiter_are_discarded() {
        let mut bytes = vec![0xAA, 0xBB, 0, 0, 1, 0x41, 0x01];
        bytes.extend_from_slice(&key_unit());
        let units = split_all(&bytes, bytes.len());
        assert_eq!(units.len(), 1);
        assert_eq!(units[0].data, key_unit());
    }

    #[test]
    fn the_first_sps_gives_the_profile_for_the_codec_string() {
        let mut splitter = AccessUnitSplitter::new();
        assert_eq!(splitter.profile(), None);
        splitter.push(&key_unit());
        assert_eq!(splitter.profile(), Some([0x42, 0xC0, 0x1F]));
        assert_eq!(codec_string([0x42, 0xC0, 0x1F]), "avc1.42C01F");
        assert_eq!(codec_string([0x64, 0x00, 0x28]), "avc1.640028");
    }

    #[test]
    fn an_sps_split_across_pushes_still_yields_its_profile() {
        let bytes = key_unit();
        let mut splitter = AccessUnitSplitter::new();
        splitter.push(&bytes[..6]);
        assert_eq!(splitter.profile(), None);
        splitter.push(&bytes[6..]);
        assert_eq!(splitter.profile(), Some([0x42, 0xC0, 0x1F]));
    }

    fn unit(key: bool, marker: u8) -> AccessUnit {
        AccessUnit { key, data: vec![marker; 4] }
    }

    fn drain(queue: &mut FrameQueue) -> Vec<ScreenEvent> {
        let mut out = Vec::new();
        while let Some(event) = queue.pop() {
            out.push(event);
        }
        out
    }

    #[test]
    fn a_stream_starts_at_its_first_key_frame() {
        let mut queue = FrameQueue::new(30);
        queue.push(unit(false, 1));
        queue.push(unit(true, 2));
        queue.push(unit(false, 3));
        assert_eq!(queue.dropped(), 1, "the delta before any key frame is dropped");
        assert_eq!(
            drain(&mut queue),
            vec![ScreenEvent::Frame(unit(true, 2)), ScreenEvent::Frame(unit(false, 3))]
        );
    }

    #[test]
    fn a_full_queue_drops_to_the_next_key_frame() {
        let mut queue = FrameQueue::new(3);
        queue.push(unit(true, 0));
        queue.push(unit(false, 1));
        queue.push(unit(false, 2));
        // Full: the viewer is behind. Everything queued and the deltas that follow are dropped.
        queue.push(unit(false, 3));
        assert_eq!(queue.dropped(), 4, "three queued frames and the one that did not fit");
        queue.push(unit(false, 4));
        assert_eq!(queue.dropped(), 5, "deltas wait for a key frame");
        queue.push(unit(true, 5));
        assert_eq!(drain(&mut queue), vec![ScreenEvent::Frame(unit(true, 5))]);
    }

    #[test]
    fn the_queue_never_holds_more_than_one_second_of_frames() {
        let mut queue = FrameQueue::new(30);
        queue.push(unit(true, 0));
        for marker in 1..=200 {
            queue.push(unit(false, marker));
        }
        assert!(queue.frames.len() <= 30, "held {} frames", queue.frames.len());
    }

    #[test]
    fn an_oversized_access_unit_is_dropped_and_the_stream_waits_for_a_key_frame() {
        let mut queue = FrameQueue::new(30);
        queue.push(unit(true, 1));
        queue.push(AccessUnit { key: false, data: vec![0; MAX_ACCESS_UNIT_BYTES + 1] });
        queue.push(unit(false, 2));
        queue.push(unit(true, 3));
        assert_eq!(
            drain(&mut queue),
            vec![ScreenEvent::Frame(unit(true, 1)), ScreenEvent::Frame(unit(true, 3))]
        );
    }

    #[test]
    fn the_end_is_reported_once_after_the_queued_frames() {
        let mut queue = FrameQueue::new(30);
        queue.push(unit(true, 1));
        queue.finish("ffmpeg stopped".to_string());
        queue.finish("a later reason is ignored".to_string());
        assert_eq!(
            drain(&mut queue),
            vec![ScreenEvent::Frame(unit(true, 1)), ScreenEvent::End("ffmpeg stopped".to_string())]
        );
        queue.push(unit(true, 9));
        assert!(queue.pop().is_none(), "nothing is queued after the end");
    }

    #[test]
    fn the_first_profile_wins() {
        let mut queue = FrameQueue::new(30);
        queue.set_profile([1, 2, 3]);
        queue.set_profile([9, 9, 9]);
        assert_eq!(queue.profile(), Some([1, 2, 3]));
    }

    fn oversize_key() -> AccessUnit {
        AccessUnit { key: true, data: vec![0; MAX_ACCESS_UNIT_BYTES + 1] }
    }

    fn small_delta() -> AccessUnit {
        AccessUnit { key: false, data: vec![0; 64] }
    }

    #[test]
    fn key_frames_too_large_to_send_end_the_stream_in_plain_words() {
        let mut queue = FrameQueue::new(30);
        for _ in 0..OVERSIZE_KEY_FRAMES_GIVE_UP - 1 {
            queue.push(oversize_key());
            queue.push(small_delta()); // waits for a key frame, so it is dropped
            assert!(queue.pop().is_none(), "a few seconds of drops are allowed before the stream is called stopped");
        }
        queue.push(oversize_key());
        match queue.pop() {
            Some(ScreenEvent::End(reason)) => {
                assert!(reason.contains("too large to send"), "{reason}");
                assert!(!reason.contains("Loading"), "{reason}");
            }
            other => panic!("expected the end, got {other:?}"),
        }
    }

    #[test]
    fn a_picture_that_gets_through_resets_the_count_of_oversize_key_frames() {
        let mut queue = FrameQueue::new(30);
        for _ in 0..OVERSIZE_KEY_FRAMES_GIVE_UP * 3 {
            queue.push(oversize_key());
            queue.push(AccessUnit { key: true, data: vec![0; 1024] });
            assert!(matches!(queue.pop(), Some(ScreenEvent::Frame(_))), "the small key frame is shown");
            while queue.pop().is_some() {}
        }
        assert!(!queue.has_end(), "no stop while pictures get through");
    }

    #[test]
    fn units_under_the_cap_never_count_as_too_large() {
        let mut queue = FrameQueue::new(30);
        for _ in 0..OVERSIZE_KEY_FRAMES_GIVE_UP * 2 {
            queue.push(AccessUnit { key: true, data: vec![0; MAX_ACCESS_UNIT_BYTES] });
            assert!(matches!(queue.pop(), Some(ScreenEvent::Frame(_))));
        }
        assert!(!queue.has_end());
    }
}
