//! Windows native desktop capture (SAA-307).
//!
//! DXGI Desktop Duplication is the first backend. All Win32/DXGI types stay in
//! this module; callers only see [`crate::desktop::CaptureBackend`].

mod dxgi;

pub use dxgi::DxgiCapture;
