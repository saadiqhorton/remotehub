//! Native desktop capture backends (SAA-307).
//!
//! Shared agent code talks only to [`CaptureBackend`]. Platform details stay in
//! `desktop::windows` (DXGI Desktop Duplication) and never leak into the protocol
//! or lifecycle layers. Non-Windows builds use a stub that reports
//! `unsupported_platform`.
//!
//! This is a capture prototype only. `capabilities.desktop.nativeStream` stays
//! false on every platform so real Desktop sessions keep using guacd (SAA-361,
//! SAA-362).

pub mod compose;
mod stub;
#[cfg(windows)]
mod windows;

use std::time::{Duration, Instant};

use crate::json::Value;

pub use stub::StubCapture;
#[cfg(windows)]
pub use windows::DxgiCapture;

/// How a capture session should treat the hardware cursor.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CursorMode {
    /// Leave the cursor out of the frame buffer (pointer shape is tracked separately).
    Omit,
    /// Composite the hardware cursor into the captured pixels when available.
    Include,
}

impl CursorMode {
    pub fn parse(value: &str) -> Option<CursorMode> {
        match value {
            "omit" => Some(CursorMode::Omit),
            "include" => Some(CursorMode::Include),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            CursorMode::Omit => "omit",
            CursorMode::Include => "include",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CaptureConfig {
    pub cursor: CursorMode,
}

impl Default for CaptureConfig {
    fn default() -> CaptureConfig {
        CaptureConfig { cursor: CursorMode::Include }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Frame {
    pub width: u32,
    pub height: u32,
    pub stride: u32,
    /// Packed BGRA8 pixels.
    pub pixels: Vec<u8>,
    pub cursor_visible: bool,
    /// Time spent waiting for the desktop to present something new.
    pub wait_time: Duration,
    /// Time spent turning that update into these pixels (readback, rotation,
    /// cursor). This is the capture cost; `wait_time` is mostly desktop idleness.
    pub process_time: Duration,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct CaptureMetrics {
    pub frames_captured: u64,
    /// Grabs that timed out because nothing on screen changed.
    pub frames_dropped: u64,
    /// Desktop updates merged into a later frame because the caller was busy.
    pub frames_coalesced: u64,
    pub resolution_resets: u64,
    pub total_capture_ns: u64,
    pub last_width: u32,
    pub last_height: u32,
    pub cursor_mode: &'static str,
    pub backend: &'static str,
}

impl CaptureMetrics {
    pub fn average_capture_ms(&self) -> f64 {
        if self.frames_captured == 0 {
            0.0
        } else {
            (self.total_capture_ns as f64 / self.frames_captured as f64) / 1_000_000.0
        }
    }

    pub fn to_value(&self) -> Value {
        Value::object(vec![
            ("backend", Value::string(self.backend)),
            ("framesCaptured", Value::Number(self.frames_captured as f64)),
            ("framesDropped", Value::Number(self.frames_dropped as f64)),
            ("framesCoalesced", Value::Number(self.frames_coalesced as f64)),
            ("resolutionResets", Value::Number(self.resolution_resets as f64)),
            ("averageCaptureMs", Value::Number(self.average_capture_ms())),
            ("lastWidth", Value::Number(self.last_width as f64)),
            ("lastHeight", Value::Number(self.last_height as f64)),
            ("cursorMode", Value::string(self.cursor_mode)),
        ])
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CaptureError {
    pub code: &'static str,
    pub message: String,
}

impl CaptureError {
    pub fn new(code: &'static str, message: impl Into<String>) -> CaptureError {
        CaptureError { code, message: message.into() }
    }
}

impl std::fmt::Display for CaptureError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for CaptureError {}

/// Platform-agnostic capture surface. Lifecycle never names DXGI or Win32 types.
pub trait CaptureBackend: Send {
    fn backend_name(&self) -> &'static str;
    fn start(&mut self, config: CaptureConfig) -> Result<(), CaptureError>;
    fn grab(&mut self) -> Result<Frame, CaptureError>;
    fn stop(&mut self) -> Result<(), CaptureError>;
    fn metrics(&self) -> CaptureMetrics;
}

/// Build the best available backend for this host.
pub fn create_backend() -> Box<dyn CaptureBackend> {
    #[cfg(windows)]
    {
        Box::new(DxgiCapture::new())
    }
    #[cfg(not(windows))]
    {
        Box::new(StubCapture::new())
    }
}

/// In-memory backend used by unit tests and as a workload harness.
#[derive(Debug)]
pub struct FakeCapture {
    config: Option<CaptureConfig>,
    metrics: CaptureMetrics,
    width: u32,
    height: u32,
    pending_resize: Option<(u32, u32)>,
    fail_next: bool,
}

impl FakeCapture {
    pub fn new(width: u32, height: u32) -> FakeCapture {
        FakeCapture {
            config: None,
            metrics: CaptureMetrics { backend: "fake", cursor_mode: CursorMode::Include.as_str(), ..CaptureMetrics::default() },
            width,
            height,
            pending_resize: None,
            fail_next: false,
        }
    }

    /// Queue a resolution change that the next `grab` must recover from.
    pub fn queue_resize(&mut self, width: u32, height: u32) {
        self.pending_resize = Some((width, height));
    }
}

impl CaptureBackend for FakeCapture {
    fn backend_name(&self) -> &'static str {
        "fake"
    }

    fn start(&mut self, config: CaptureConfig) -> Result<(), CaptureError> {
        // Counters describe one session.
        self.metrics = CaptureMetrics { backend: "fake", cursor_mode: config.cursor.as_str(), ..CaptureMetrics::default() };
        self.config = Some(config);
        Ok(())
    }

    fn grab(&mut self) -> Result<Frame, CaptureError> {
        if self.config.is_none() {
            return Err(CaptureError::new("not_started", "capture has not been started"));
        }
        if self.fail_next {
            self.fail_next = false;
            return Err(CaptureError::new("capture_failed", "injected failure"));
        }
        let started = Instant::now();
        if let Some((width, height)) = self.pending_resize.take() {
            self.width = width;
            self.height = height;
            self.metrics.resolution_resets += 1;
        }
        let stride = self.width * 4;
        let mut pixels = vec![0u8; (stride * self.height) as usize];
        // Checkerboard so tests (and metrics workloads) have non-trivial pixels.
        for y in 0..self.height {
            for x in 0..self.width {
                let i = ((y * stride) + x * 4) as usize;
                let on = ((x / 16) + (y / 16)) % 2 == 0;
                pixels[i] = if on { 40 } else { 200 }; // B
                pixels[i + 1] = if on { 80 } else { 160 }; // G
                pixels[i + 2] = if on { 120 } else { 80 }; // R
                pixels[i + 3] = 255;
            }
        }
        let cursor_visible = matches!(self.config.as_ref().map(|c| c.cursor), Some(CursorMode::Include));
        if cursor_visible {
            // Draw a 4x4 white cursor hotspot near the center.
            let cx = self.width / 2;
            let cy = self.height / 2;
            for dy in 0..4 {
                for dx in 0..4 {
                    let x = cx + dx;
                    let y = cy + dy;
                    if x < self.width && y < self.height {
                        let i = ((y * stride) + x * 4) as usize;
                        pixels[i] = 255;
                        pixels[i + 1] = 255;
                        pixels[i + 2] = 255;
                        pixels[i + 3] = 255;
                    }
                }
            }
        }
        let elapsed = started.elapsed();
        self.metrics.frames_captured += 1;
        self.metrics.total_capture_ns += elapsed.as_nanos() as u64;
        self.metrics.last_width = self.width;
        self.metrics.last_height = self.height;
        Ok(Frame {
            width: self.width,
            height: self.height,
            stride,
            pixels,
            cursor_visible,
            wait_time: Duration::ZERO,
            process_time: elapsed,
        })
    }

    fn stop(&mut self) -> Result<(), CaptureError> {
        self.config = None;
        Ok(())
    }

    fn metrics(&self) -> CaptureMetrics {
        self.metrics.clone()
    }
}

/// Drive `frames` grabs against `backend` and return the recorded metrics.
/// Used as the "realistic desktop workload" harness for SAA-307 acceptance.
pub fn run_workload(backend: &mut dyn CaptureBackend, config: CaptureConfig, frames: u32) -> Result<CaptureMetrics, CaptureError> {
    backend.start(config)?;
    for _ in 0..frames {
        match backend.grab() {
            Ok(_) => {}
            // Idle desktops surface no_update; backends that care already counted a drop.
            Err(error) if error.code == "timeout" || error.code == "no_update" => {}
            Err(error) => {
                let _ = backend.stop();
                return Err(error);
            }
        }
    }
    let metrics = backend.metrics();
    backend.stop()?;
    Ok(metrics)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fake_capture_records_metrics_and_cursor() {
        let mut capture = FakeCapture::new(64, 48);
        let metrics = run_workload(&mut capture, CaptureConfig { cursor: CursorMode::Include }, 5).unwrap();
        assert_eq!(metrics.frames_captured, 5);
        assert_eq!(metrics.last_width, 64);
        assert_eq!(metrics.last_height, 48);
        assert_eq!(metrics.cursor_mode, "include");
        assert_eq!(metrics.backend, "fake");
        assert!(metrics.average_capture_ms() >= 0.0);
    }

    #[test]
    fn resolution_change_is_tracked() {
        let mut capture = FakeCapture::new(64, 48);
        capture.start(CaptureConfig::default()).unwrap();
        capture.grab().unwrap();
        capture.queue_resize(128, 96);
        let frame = capture.grab().unwrap();
        assert_eq!(frame.width, 128);
        assert_eq!(frame.height, 96);
        assert_eq!(capture.metrics().resolution_resets, 1);
        capture.start(CaptureConfig::default()).unwrap();
        assert_eq!(capture.metrics().frames_captured, 0, "counters restart with the session");
        assert_eq!(capture.metrics().resolution_resets, 0);
    }

    #[test]
    fn create_backend_is_platform_specific() {
        let backend = create_backend();
        #[cfg(windows)]
        assert_eq!(backend.backend_name(), "dxgi");
        #[cfg(not(windows))]
        assert_eq!(backend.backend_name(), "stub");
    }

    #[test]
    fn abstraction_does_not_expose_windows_types() {
        // Compile-time guard: CaptureBackend is object-safe and returns only shared types.
        fn assert_object_safe(_: &dyn CaptureBackend) {}
        let backend = create_backend();
        assert_object_safe(backend.as_ref());
    }
}
