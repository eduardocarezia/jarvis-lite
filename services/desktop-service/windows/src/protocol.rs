// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

#![cfg_attr(not(windows), allow(dead_code))]

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const DESKTOP_HELPER_VERSION: &str = "1.1.1";

/// Hard denylist enforced directly inside the native binary (defense-in-depth, GAP-02).
pub const HARD_DENIED_EXES: &[&str] = &[
    "cmd.exe",
    "powershell.exe",
    "pwsh.exe",
    "wt.exe",
    "windowsterminal.exe",
    "conhost.exe",
    "regedit.exe",
    "taskmgr.exe",
    "mmc.exe",
    "secpol.msc",
    "gpedit.msc",
    "credentialuibroker.exe",
    "1password.exe",
    "bitwarden.exe",
    "keepass.exe",
    "keepassxc.exe",
];

pub fn is_hard_blocked_exe(name_or_path: &str) -> bool {
    let lower = name_or_path.trim().to_lowercase();
    if lower.is_empty() {
        return false;
    }
    let file_name = lower
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or(&lower);
    HARD_DENIED_EXES.iter().any(|&blocked| {
        file_name == blocked || lower == blocked || file_name.trim_end_matches(".exe") == blocked.trim_end_matches(".exe")
    })
}

#[derive(Debug, Deserialize)]
pub struct RpcRequest {
    pub id: String,
    pub method: String,
    pub token: Option<String>,
    pub params: Option<Value>,
}

#[derive(Debug, Serialize)]
pub struct RpcError {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Serialize)]
pub struct RpcResponse {
    pub id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
}

impl RpcResponse {
    pub fn ok(id: String, result: Value) -> Self {
        Self {
            id,
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    pub fn err(id: String, code: &str, message: impl Into<String>) -> Self {
        Self {
            id,
            ok: false,
            result: None,
            error: Some(RpcError {
                code: code.to_string(),
                message: message.into(),
            }),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RectPayload {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowPayload {
    pub window_id: String,
    pub pid: u32,
    pub app_name: String,
    pub app_id: String,
    pub title: String,
    pub bounds: RectPayload,
    pub scale_factor: f64,
    pub is_minimized: bool,
    pub is_elevated: bool,
    pub is_on_screen: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiNodePayload {
    pub ref_id: String,
    pub role: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    pub enabled: bool,
    pub bounds_norm: RectPayload,
    pub actions: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrBlockPayload {
    pub text: String,
    pub confidence: f64,
    pub bounds_norm: RectPayload,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureResultPayload {
    pub window_id: String,
    pub app_name: String,
    pub title: String,
    pub width: u32,
    pub height: u32,
    pub capture_bounds_points: RectPayload,
    pub effective_scale_x: f64,
    pub effective_scale_y: f64,
    pub mime_type: String,
    pub data_base64: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ocr_blocks: Option<Vec<OcrBlockPayload>>,
    pub captured_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionOutcomePayload {
    pub ok: bool,
    pub layer_used: String,
    pub verified: bool,
    pub requires_layer4: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor_x_norm: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor_y_norm: Option<f64>,
    pub duration_ms: u64,
}

/// Converts normalized window coordinates (0..1) to physical virtual-screen pixels, supporting negative multi-monitor coordinates (GAP-07).
pub fn normalized_to_physical_point(bounds: &RectPayload, x_norm: f64, y_norm: f64) -> (i32, i32) {
    let xn = x_norm.clamp(0.0, 1.0);
    let yn = y_norm.clamp(0.0, 1.0);
    let px = (bounds.x + xn * bounds.width).round() as i32;
    let py = (bounds.y + yn * bounds.height).round() as i32;
    (px, py)
}

/// Converts a BGRA pixel buffer to compressed RGB JPEG bytes, optionally downscaling to `max_width` (eliminating 8.3 MB PNGs — GAP-03).
pub fn encode_bgra_to_jpeg(bgra: &[u8], src_w: u32, src_h: u32, max_width: u32, quality: u8) -> Result<(u32, u32, Vec<u8>), String> {
    if src_w == 0 || src_h == 0 || bgra.len() < (src_w as usize * src_h as usize * 4) {
        return Err("Invalid BGRA frame dimensions".to_string());
    }
    let clamped_max = max_width.clamp(320, 1920);
    let (dst_w, dst_h) = if src_w > clamped_max {
        let ratio = clamped_max as f64 / src_w as f64;
        (clamped_max, ((src_h as f64 * ratio).round() as u32).max(1))
    } else {
        (src_w, src_h)
    };

    let mut rgb = Vec::with_capacity((dst_w as usize) * (dst_h as usize) * 3);
    for dy in 0..dst_h {
        let sy = ((dy as u64 * src_h as u64) / dst_h as u64).min((src_h - 1) as u64) as usize;
        for dx in 0..dst_w {
            let sx = ((dx as u64 * src_w as u64) / dst_w as u64).min((src_w - 1) as u64) as usize;
            let idx = (sy * src_w as usize + sx) * 4;
            rgb.push(bgra[idx + 2]); // R
            rgb.push(bgra[idx + 1]); // G
            rgb.push(bgra[idx]);     // B
        }
    }

    let mut out = Vec::new();
    let encoder = jpeg_encoder::Encoder::new(&mut out, quality.clamp(35, 92));
    encoder
        .encode(&rgb, dst_w as u16, dst_h as u16, jpeg_encoder::ColorType::Rgb)
        .map_err(|e| format!("JPEG encode failed: {e}"))?;
    Ok((dst_w, dst_h, out))
}

/// Detects completely black/DRM-protected frames (low color variance — GAP-16).
pub fn is_frame_all_black(bgra: &[u8]) -> bool {
    if bgra.len() < 16 {
        return true;
    }
    let step = (bgra.len() / 256).max(4) & !3;
    let mut i = 0;
    while i + 2 < bgra.len() {
        if bgra[i] > 3 || bgra[i + 1] > 3 || bgra[i + 2] > 3 {
            return false;
        }
        i += step;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hard_denylist_blocks_terminals_and_vaults() {
        assert!(is_hard_blocked_exe("C:\\Windows\\System32\\powershell.exe"));
        assert!(is_hard_blocked_exe("cmd.exe"));
        assert!(is_hard_blocked_exe("WT.EXE"));
        assert!(is_hard_blocked_exe("1Password.exe"));
        assert!(!is_hard_blocked_exe("chrome.exe"));
        assert!(!is_hard_blocked_exe("notepad.exe"));
    }

    #[test]
    fn negative_multimonitor_coords_map_accurately() {
        let rect = RectPayload {
            x: -1920.0,
            y: 100.0,
            width: 1200.0,
            height: 800.0,
        };
        assert_eq!(normalized_to_physical_point(&rect, 0.5, 0.25), (-1320, 300));
    }

    #[test]
    fn jpeg_encoder_downscales_and_compresses() {
        let w = 640u32;
        let h = 360u32;
        let mut bgra = vec![0u8; (w * h * 4) as usize];
        for px in bgra.chunks_exact_mut(4) {
            px[0] = 80;
            px[1] = 222;
            px[2] = 74;
            px[3] = 255;
        }
        assert!(!is_frame_all_black(&bgra));
        let (dw, dh, jpg) = encode_bgra_to_jpeg(&bgra, w, h, 320, 70).expect("jpeg");
        assert_eq!(dw, 320);
        assert_eq!(dh, 180);
        assert!(jpg.len() < 15_000);
        assert_eq!(&jpg[0..2], &[0xFF, 0xD8]); // SOI marker
    }

    #[test]
    fn detects_black_drm_frames() {
        let black = vec![0u8; 4096];
        assert!(is_frame_all_black(&black));
    }
}
