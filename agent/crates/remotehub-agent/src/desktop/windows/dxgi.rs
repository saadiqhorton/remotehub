//! DXGI Desktop Duplication capture backend (SAA-307).
//!
//! Captures the first output of the first adapter that has one (multi-monitor
//! selection is out of scope).
//!
//! * Cursor — when the pointer is separate from the desktop image,
//!   `CursorMode::Include` composites the real pointer shape. DXGI reports
//!   position and shape only when they change, so both are cached.
//! * Rotation — the acquired surface is never rotated by DXGI; it is turned
//!   upright here.
//! * Resolution / desktop changes — DXGI_ERROR_ACCESS_LOST drops the duplication
//!   and opens a new one. If that fails (secure desktop, for example), the next
//!   grab tries again.
//! * Metrics — frames, idle timeouts, coalesced updates, processing time.

use std::ffi::c_void;
use std::time::Instant;

use windows::core::Interface;
use windows::Win32::Foundation::HMODULE;
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_UNKNOWN;
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D, D3D11_CPU_ACCESS_READ,
    D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC,
    D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_MODE_ROTATION, DXGI_MODE_ROTATION_ROTATE180, DXGI_MODE_ROTATION_ROTATE270,
    DXGI_MODE_ROTATION_ROTATE90, DXGI_SAMPLE_DESC,
};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIAdapter1, IDXGIFactory1, IDXGIOutput, IDXGIOutput1,
    IDXGIOutputDuplication, IDXGIResource, DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_WAIT_TIMEOUT,
    DXGI_OUTDUPL_FRAME_INFO, DXGI_OUTDUPL_POINTER_SHAPE_INFO,
    DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR, DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR,
    DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME,
};

use crate::desktop::compose::{self, CursorKind, CursorShape, Rotation};
use crate::desktop::{
    CaptureBackend, CaptureConfig, CaptureError, CaptureMetrics, CursorMode, Frame,
};

/// How long one grab waits for the desktop to change.
const ACQUIRE_TIMEOUT_MS: u32 = 100;
/// Reopen attempts within a single grab before giving up.
const MAX_REOPENS: u32 = 3;

struct DxgiState {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    duplication: IDXGIOutputDuplication,
    /// CPU-readable copy target, sized from the first acquired surface.
    staging: Option<(ID3D11Texture2D, D3D11_TEXTURE2D_DESC)>,
    rotation: Rotation,
    /// Upright desktop size.
    width: u32,
    height: u32,
    /// Last reported pointer (`left`, `top`, visible).
    pointer: Option<(i32, i32, bool)>,
    shape: Option<CursorShape>,
}

enum Grabbed {
    Frame(Frame, u32 /* updates coalesced */),
    AccessLost,
}

pub struct DxgiCapture {
    config: Option<CaptureConfig>,
    state: Option<DxgiState>,
    metrics: CaptureMetrics,
}

impl Default for DxgiCapture {
    fn default() -> Self {
        Self::new()
    }
}

fn rotation_from(mode: DXGI_MODE_ROTATION) -> Rotation {
    match mode {
        DXGI_MODE_ROTATION_ROTATE90 => Rotation::Clockwise90,
        DXGI_MODE_ROTATION_ROTATE180 => Rotation::Clockwise180,
        DXGI_MODE_ROTATION_ROTATE270 => Rotation::Clockwise270,
        _ => Rotation::Identity,
    }
}

fn first_output() -> Result<(IDXGIAdapter1, IDXGIOutput), CaptureError> {
    unsafe {
        let factory: IDXGIFactory1 = CreateDXGIFactory1()
            .map_err(|err| CaptureError::new("dxgi_failed", format!("CreateDXGIFactory1: {err}")))?;
        let mut index = 0;
        while let Ok(adapter) = factory.EnumAdapters1(index) {
            if let Ok(output) = adapter.EnumOutputs(0) {
                return Ok((adapter, output));
            }
            index += 1;
        }
        Err(CaptureError::new("no_output", format!("none of {index} adapters has a display output")))
    }
}

/// Fetch the pointer shape of the frame currently held.
fn read_shape(duplication: &IDXGIOutputDuplication, size: u32) -> Option<CursorShape> {
    let mut data = vec![0u8; size as usize];
    let mut required = 0u32;
    let mut info = DXGI_OUTDUPL_POINTER_SHAPE_INFO::default();
    unsafe {
        duplication
            .GetFramePointerShape(size, data.as_mut_ptr().cast::<c_void>(), &mut required, &mut info)
            .ok()?;
    }
    let kind = match info.Type as i32 {
        t if t == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME.0 => CursorKind::Monochrome,
        t if t == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR.0 => CursorKind::Color,
        t if t == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR.0 => CursorKind::MaskedColor,
        _ => return None,
    };
    Some(CursorShape { kind, width: info.Width, height: info.Height, pitch: info.Pitch, data })
}

/// Copy the acquired surface into CPU memory, upright and tightly packed.
fn read_surface(state: &mut DxgiState, resource: Option<IDXGIResource>) -> Result<(Vec<u8>, u32, u32), CaptureError> {
    let texture: ID3D11Texture2D = resource
        .ok_or_else(|| CaptureError::new("acquire_failed", "AcquireNextFrame returned no resource"))?
        .cast()
        .map_err(|err| CaptureError::new("acquire_failed", format!("cast to texture: {err}")))?;
    unsafe {
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        texture.GetDesc(&mut desc);
        let reusable = state.staging.as_ref().is_some_and(|(_, held)| {
            held.Width == desc.Width && held.Height == desc.Height && held.Format == desc.Format
        });
        if !reusable {
            let staging_desc = D3D11_TEXTURE2D_DESC {
                Width: desc.Width,
                Height: desc.Height,
                MipLevels: 1,
                ArraySize: 1,
                Format: desc.Format,
                SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                Usage: D3D11_USAGE_STAGING,
                CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                ..Default::default()
            };
            let mut staging = None;
            state
                .device
                .CreateTexture2D(&staging_desc, None, Some(&mut staging))
                .map_err(|err| CaptureError::new("staging_failed", format!("CreateTexture2D: {err}")))?;
            let staging = staging.ok_or_else(|| CaptureError::new("staging_failed", "no staging texture"))?;
            state.staging = Some((staging, staging_desc));
        }
        let Some((staging, _)) = state.staging.as_ref() else {
            return Err(CaptureError::new("staging_failed", "no staging texture"));
        };

        state.context.CopyResource(staging, &texture);
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        state
            .context
            .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
            .map_err(|err| CaptureError::new("map_failed", format!("Map staging: {err}")))?;
        let image = if mapped.pData.is_null() {
            None
        } else {
            let length = mapped.RowPitch as usize * desc.Height as usize;
            let source = std::slice::from_raw_parts(mapped.pData.cast::<u8>(), length);
            compose::upright(source, desc.Width, desc.Height, mapped.RowPitch, state.rotation)
        };
        state.context.Unmap(staging, 0);
        image.ok_or_else(|| CaptureError::new("map_failed", "mapped surface is empty"))
    }
}

impl DxgiCapture {
    pub fn new() -> DxgiCapture {
        DxgiCapture {
            config: None,
            state: None,
            metrics: CaptureMetrics {
                backend: "dxgi",
                cursor_mode: CursorMode::Include.as_str(),
                ..CaptureMetrics::default()
            },
        }
    }

    fn open() -> Result<DxgiState, CaptureError> {
        // The device must live on the adapter that drives the output.
        let (adapter, output) = first_output()?;
        unsafe {
            let mut device: Option<ID3D11Device> = None;
            let mut context: Option<ID3D11DeviceContext> = None;
            D3D11CreateDevice(
                &adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                HMODULE::default(),
                Default::default(),
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
            .map_err(|err| CaptureError::new("device_failed", format!("D3D11CreateDevice: {err}")))?;
            let device = device.ok_or_else(|| CaptureError::new("device_failed", "no D3D11 device"))?;
            let context =
                context.ok_or_else(|| CaptureError::new("device_failed", "no D3D11 context"))?;

            let output1: IDXGIOutput1 = output
                .cast()
                .map_err(|err| CaptureError::new("dxgi_failed", format!("IDXGIOutput1: {err}")))?;
            let duplication = output1
                .DuplicateOutput(&device)
                .map_err(|err| CaptureError::new("duplication_failed", format!("DuplicateOutput: {err}")))?;

            let desc = duplication.GetDesc();
            let rotation = rotation_from(desc.Rotation);
            // Only a first estimate; each frame takes its size from the acquired surface.
            let (width, height) = (desc.ModeDesc.Width, desc.ModeDesc.Height);
            if width == 0 || height == 0 {
                return Err(CaptureError::new("duplication_failed", "desktop reported zero size"));
            }

            Ok(DxgiState {
                device,
                context,
                duplication,
                staging: None,
                rotation,
                width,
                height,
                pointer: None,
                shape: None,
            })
        }
    }

    fn grab_once(state: &mut DxgiState, cursor: CursorMode) -> Result<Grabbed, CaptureError> {
        let started = Instant::now();
        let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
        let mut resource: Option<IDXGIResource> = None;
        match unsafe { state.duplication.AcquireNextFrame(ACQUIRE_TIMEOUT_MS, &mut info, &mut resource) } {
            Ok(()) => {}
            Err(err) if err.code() == DXGI_ERROR_WAIT_TIMEOUT => {
                return Err(CaptureError::new("no_update", "desktop produced no new frame"));
            }
            Err(err) if err.code() == DXGI_ERROR_ACCESS_LOST => return Ok(Grabbed::AccessLost),
            Err(err) => {
                return Err(CaptureError::new("acquire_failed", format!("AcquireNextFrame: {err}")));
            }
        }
        let wait_time = started.elapsed();
        let acquired = Instant::now();

        // Everything below needs the frame held; release it whatever happens.
        if info.LastMouseUpdateTime != 0 {
            let pointer = info.PointerPosition;
            state.pointer = Some((pointer.Position.x, pointer.Position.y, pointer.Visible.as_bool()));
        }
        if info.PointerShapeBufferSize != 0 {
            if let Some(shape) = read_shape(&state.duplication, info.PointerShapeBufferSize) {
                state.shape = Some(shape);
            }
        }
        let image = read_surface(state, resource);
        let _ = unsafe { state.duplication.ReleaseFrame() };
        let (mut pixels, width, height) = image?;

        // The pointer position and shape are in upright desktop coordinates.
        let (left, top, cursor_visible) = state.pointer.unwrap_or((0, 0, false));
        if cursor == CursorMode::Include && cursor_visible {
            if let Some(shape) = state.shape.as_ref() {
                compose::composite_cursor(&mut pixels, width, height, shape, left, top);
            }
        }
        state.width = width;
        state.height = height;

        let frame = Frame {
            width,
            height,
            stride: width * 4,
            pixels,
            cursor_visible,
            wait_time,
            process_time: acquired.elapsed(),
        };
        Ok(Grabbed::Frame(frame, info.AccumulatedFrames.saturating_sub(1)))
    }
}

impl CaptureBackend for DxgiCapture {
    fn backend_name(&self) -> &'static str {
        "dxgi"
    }

    fn start(&mut self, config: CaptureConfig) -> Result<(), CaptureError> {
        self.stop()?;
        let state = Self::open()?;
        // Counters describe one session.
        self.metrics = CaptureMetrics { backend: "dxgi", cursor_mode: config.cursor.as_str(), ..CaptureMetrics::default() };
        self.metrics.last_width = state.width;
        self.metrics.last_height = state.height;
        self.state = Some(state);
        self.config = Some(config);
        Ok(())
    }

    fn grab(&mut self) -> Result<Frame, CaptureError> {
        let cursor = self
            .config
            .as_ref()
            .map(|config| config.cursor)
            .ok_or_else(|| CaptureError::new("not_started", "capture has not been started"))?;
        for _ in 0..=MAX_REOPENS {
            let state = match self.state.as_mut() {
                Some(state) => state,
                None => {
                    let state = Self::open()?;
                    self.metrics.resolution_resets += 1;
                    self.state.insert(state)
                }
            };
            match Self::grab_once(state, cursor) {
                Ok(Grabbed::Frame(frame, coalesced)) => {
                    self.metrics.frames_captured += 1;
                    self.metrics.frames_coalesced += u64::from(coalesced);
                    self.metrics.total_capture_ns += frame.process_time.as_nanos() as u64;
                    self.metrics.last_width = frame.width;
                    self.metrics.last_height = frame.height;
                    return Ok(frame);
                }
                // A duplication must be released before the output can be duplicated again.
                Ok(Grabbed::AccessLost) => self.state = None,
                Err(error) if error.code == "no_update" => {
                    self.metrics.frames_dropped += 1;
                    return Err(error);
                }
                // Device removal and the like: start over on the next grab.
                Err(error) => {
                    self.state = None;
                    return Err(error);
                }
            }
        }
        Err(CaptureError::new("access_lost", "desktop duplication keeps being revoked"))
    }

    fn stop(&mut self) -> Result<(), CaptureError> {
        self.state = None;
        self.config = None;
        Ok(())
    }

    fn metrics(&self) -> CaptureMetrics {
        self.metrics.clone()
    }
}
