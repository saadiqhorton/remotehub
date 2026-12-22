//! Non-Windows capture backend: present so the agent still links, but every
//! capture call fails with `unsupported_platform`.

use super::{CaptureBackend, CaptureConfig, CaptureError, CaptureMetrics, Frame};

#[derive(Debug, Default)]
pub struct StubCapture {
    metrics: CaptureMetrics,
}

impl StubCapture {
    pub fn new() -> StubCapture {
        StubCapture {
            metrics: CaptureMetrics {
                backend: "stub",
                cursor_mode: "include",
                ..CaptureMetrics::default()
            },
        }
    }
}

impl CaptureBackend for StubCapture {
    fn backend_name(&self) -> &'static str {
        "stub"
    }

    fn start(&mut self, config: CaptureConfig) -> Result<(), CaptureError> {
        self.metrics.cursor_mode = config.cursor.as_str();
        Err(CaptureError::new(
            "unsupported_platform",
            "native desktop capture is only available on Windows in this prototype (SAA-307)",
        ))
    }

    fn grab(&mut self) -> Result<Frame, CaptureError> {
        Err(CaptureError::new("not_started", "capture has not been started"))
    }

    fn stop(&mut self) -> Result<(), CaptureError> {
        Ok(())
    }

    fn metrics(&self) -> CaptureMetrics {
        self.metrics.clone()
    }
}
