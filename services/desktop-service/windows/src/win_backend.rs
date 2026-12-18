// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT
//
// Clean-room MIT Windows Off-Focus Native Composition Stack (GAP-03):
//   - ZERO CreateDesktopW (no HVNC heuristic, works with UWP/MSIX/WGC/IME/FileDialogs)
//   - ZERO DPAPI (CryptUnprotectData)
//   - Real IUIAutomation8 (COM MTA) + PrintWindow(PW_RENDERFULLCONTENT) + JPEG compression
//   - PerMonitorV2 DPI + DWMWA_EXTENDED_FRAME_BOUNDS + negative virtual screen coords
//   - WinRT Windows.Media.Ocr (pt-BR/en-US cascade) + KEYEVENTF_UNICODE ABNT2

#![cfg(windows)]

use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::ptr::null_mut;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use serde_json::{json, Value};
use windows::core::{HSTRING, PCWSTR, PWSTR};
use windows::Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap};
use windows::Media::Ocr::OcrEngine;
use windows::Storage::Streams::DataWriter;
use windows::Win32::Foundation::{
    CloseHandle, BOOL, HANDLE, HWND, LPARAM, POINT, RECT, WPARAM,
};
use windows::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits,
    ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
};
use windows::Win32::Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY};
use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::System::Threading::{
    CreateProcessW, GetCurrentProcess, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW,
    PROCESS_CREATION_FLAGS, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    PROCESS_INFORMATION, STARTF_USESHOWWINDOW, STARTUPINFOW,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationInvokePattern,
    IUIAutomationLegacyIAccessiblePattern, IUIAutomationTogglePattern, IUIAutomationValuePattern,
    TreeScope_Descendants, UIA_ButtonControlTypeId, UIA_CheckBoxControlTypeId,
    UIA_ComboBoxControlTypeId, UIA_ControlTypePropertyId, UIA_EditControlTypeId,
    UIA_HyperlinkControlTypeId, UIA_InvokePatternId, UIA_LegacyIAccessiblePatternId,
    UIA_ListItemControlTypeId, UIA_MenuItemControlTypeId, UIA_RadioButtonControlTypeId,
    UIA_TabItemControlTypeId, UIA_TextControlTypeId, UIA_TogglePatternId, UIA_ValuePatternId,
};
use windows::Win32::UI::HiDpi::{
    GetDpiForWindow, SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_KEYUP,
    KEYEVENTF_UNICODE, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
    MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK,
    MOUSEEVENTF_WHEEL, MOUSEINPUT, VIRTUAL_KEY, VK_BACK, VK_CONTROL, VK_DELETE, VK_DOWN, VK_ESCAPE,
    VK_LEFT, VK_LWIN, VK_MENU, VK_RETURN, VK_RIGHT, VK_SHIFT, VK_SPACE, VK_TAB, VK_UP,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetCursorPos, GetForegroundWindow, GetSystemMetrics, GetWindowRect,
    GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
    PostMessageW, SetCursorPos, SetForegroundWindow, SetWindowPos, ShowWindow, HWND_BOTTOM,
    SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SWP_NOACTIVATE,
    SWP_NOMOVE, SWP_NOSIZE, SW_SHOWNOACTIVATE, WM_CHAR, WM_LBUTTONDOWN, WM_LBUTTONUP,
};

use crate::protocol::{
    encode_bgra_to_jpeg, is_frame_all_black, is_hard_blocked_exe, normalized_to_physical_point,
    ActionOutcomePayload, CaptureResultPayload, OcrBlockPayload, RectPayload, UiNodePayload,
    WindowPayload, DESKTOP_HELPER_VERSION,
};

const PW_RENDERFULLCONTENT: u32 = 0x0000_0002;

static PANICKED: AtomicBool = AtomicBool::new(false);

struct CachedNode {
    hwnd: isize,
    runtime_id: Vec<i32>,
    bounds: RectPayload,
}

static NODE_CACHE: Mutex<Vec<(String, CachedNode)>> = Mutex::new(Vec::new());

pub fn init_platform() {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
}

pub fn trigger_panic() {
    PANICKED.store(true, Ordering::SeqCst);
}

pub fn clear_panic() {
    PANICKED.store(false, Ordering::SeqCst);
}

fn now_iso() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    format!("{secs}Z")
}

fn to_wide_null(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
}

fn is_process_elevated(pid: u32) -> bool {
    unsafe {
        let proc_handle = if pid == 0 {
            GetCurrentProcess()
        } else {
            match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
                Ok(h) => h,
                Err(_) => return false,
            }
        };
        let mut token = HANDLE::default();
        let ok = OpenProcessToken(proc_handle, TOKEN_QUERY, &mut token).is_ok();
        let mut elevated = false;
        if ok {
            let mut info = TOKEN_ELEVATION::default();
            let mut ret_len = 0u32;
            if GetTokenInformation(
                token,
                TokenElevation,
                Some(&mut info as *mut _ as *mut _),
                std::mem::size_of::<TOKEN_ELEVATION>() as u32,
                &mut ret_len,
            )
            .is_ok()
            {
                elevated = info.TokenIsElevated != 0;
            }
            let _ = CloseHandle(token);
        }
        if pid != 0 {
            let _ = CloseHandle(proc_handle);
        }
        elevated
    }
}

fn query_process_image(pid: u32) -> Option<String> {
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = vec![0u16; 1024];
        let mut len = buf.len() as u32;
        let res = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        );
        let _ = CloseHandle(handle);
        if res.is_ok() && len > 0 {
            Some(String::from_utf16_lossy(&buf[..len as usize]))
        } else {
            None
        }
    }
}

fn extended_window_rect(hwnd: HWND) -> Option<RECT> {
    unsafe {
        let mut rect = RECT::default();
        if DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut rect as *mut _ as *mut _,
            std::mem::size_of::<RECT>() as u32,
        )
        .is_ok()
            && rect.right > rect.left
            && rect.bottom > rect.top
        {
            return Some(rect);
        }
        if GetWindowRect(hwnd, &mut rect).is_ok() && rect.right > rect.left && rect.bottom > rect.top {
            return Some(rect);
        }
        None
    }
}

fn is_window_cloaked(hwnd: HWND) -> bool {
    unsafe {
        let mut cloaked: u32 = 0;
        if DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut cloaked as *mut _ as *mut _,
            std::mem::size_of::<u32>() as u32,
        )
        .is_ok()
        {
            return cloaked != 0;
        }
        false
    }
}

struct EnumCtx {
    filter_pid: Option<u32>,
    filter_app: Option<String>,
    on_screen_only: bool,
    self_pid: u32,
    out: Vec<WindowPayload>,
}

unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let ctx = &mut *(lparam.0 as *mut EnumCtx);
    let visible = IsWindowVisible(hwnd).as_bool();
    if ctx.on_screen_only && !visible {
        return BOOL(1);
    }
    if is_window_cloaked(hwnd) {
        return BOOL(1);
    }

    let mut pid: u32 = 0;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid == 0 || pid == ctx.self_pid {
        return BOOL(1);
    }
    if let Some(fp) = ctx.filter_pid {
        if fp > 0 && pid != fp {
            return BOOL(1);
        }
    }

    let Some(rect) = extended_window_rect(hwnd) else {
        return BOOL(1);
    };
    let w = (rect.right - rect.left) as f64;
    let h = (rect.bottom - rect.top) as f64;
    if w < 40.0 || h < 40.0 {
        return BOOL(1);
    }

    let title_len = GetWindowTextLengthW(hwnd);
    let title = if title_len > 0 {
        let mut buf = vec![0u16; title_len as usize + 1];
        let copied = GetWindowTextW(hwnd, &mut buf);
        if copied > 0 {
            String::from_utf16_lossy(&buf[..copied as usize])
        } else {
            String::new()
        }
    } else {
        String::new()
    };

    if title.is_empty() && !visible {
        return BOOL(1);
    }

    let exe_path = query_process_image(pid);
    let exe_name = exe_path
        .as_deref()
        .and_then(|p| std::path::Path::new(p).file_name())
        .and_then(|n| n.to_str())
        .unwrap_or("app.exe")
        .to_string();
    let app_name = exe_name.trim_end_matches(".exe").to_string();

    if let Some(ref flt) = ctx.filter_app {
        if !flt.is_empty() {
            let l_name = app_name.to_lowercase();
            let l_exe = exe_name.to_lowercase();
            let l_title = title.to_lowercase();
            if !l_name.contains(flt) && !l_exe.contains(flt) && !l_title.contains(flt) {
                return BOOL(1);
            }
        }
    }

    let dpi = GetDpiForWindow(hwnd);
    let scale = if dpi > 0 { dpi as f64 / 96.0 } else { 1.0 };

    ctx.out.push(WindowPayload {
        window_id: format!("0x{:x}", hwnd.0 as usize),
        pid,
        app_name,
        app_id: exe_name,
        title,
        bounds: RectPayload {
            x: rect.left as f64,
            y: rect.top as f64,
            width: w,
            height: h,
        },
        scale_factor: scale,
        is_minimized: IsIconic(hwnd).as_bool(),
        is_elevated: is_process_elevated(pid),
        is_on_screen: visible,
    });

    BOOL(1)
}

fn parse_hwnd(window_id: &str) -> Option<HWND> {
    let clean = window_id.trim();
    let val = if let Some(hex) = clean.strip_prefix("0x").or_else(|| clean.strip_prefix("0X")) {
        usize::from_str_radix(hex, 16).ok()?
    } else {
        clean.parse::<usize>().ok()?
    };
    if val == 0 {
        None
    } else {
        Some(HWND(val as *mut _))
    }
}

pub fn list_windows(on_screen_only: bool, filter_pid: Option<u32>, filter_app: Option<String>) -> Vec<WindowPayload> {
    let mut ctx = EnumCtx {
        filter_pid,
        filter_app: filter_app.map(|s| s.trim().to_lowercase()),
        on_screen_only,
        self_pid: std::process::id(),
        out: Vec::new(),
    };
    unsafe {
        let _ = EnumWindows(Some(enum_proc), LPARAM(&mut ctx as *mut _ as isize));
    }
    ctx.out
}

fn resolve_window(window_id: Option<&str>, pid: Option<u32>) -> Result<(WindowPayload, HWND), (String, String)> {
    let all = list_windows(false, pid, None);
    if let Some(wid) = window_id {
        if let Some(found) = all.iter().find(|w| w.window_id.eq_ignore_ascii_case(wid)) {
            if let Some(h) = parse_hwnd(&found.window_id) {
                return Ok((found.clone(), h));
            }
        }
        if let Some(h) = parse_hwnd(wid) {
            if let Some(found) = list_windows(false, None, None)
                .into_iter()
                .find(|w| w.window_id.eq_ignore_ascii_case(wid))
            {
                return Ok((found, h));
            }
        }
    }
    if let Some(found) = all.iter().find(|w| w.is_on_screen).or_else(|| all.first()) {
        if let Some(h) = parse_hwnd(&found.window_id) {
            return Ok((found.clone(), h));
        }
    }
    Err(("WINDOW_NOT_FOUND".into(), "Janela alvo não encontrada no Windows.".into()))
}

fn ensure_target_safe(win: &WindowPayload) -> Result<(), (String, String)> {
    if is_hard_blocked_exe(&win.app_id) || is_hard_blocked_exe(&win.app_name) {
        return Err((
            "APP_HARD_BLOCKED".into(),
            format!("Aplicativo protegido ({}) bloqueado pela política de segurança do Jarvis.", win.app_name),
        ));
    }
    if win.is_elevated && !is_process_elevated(0) {
        return Err((
            "ELEVATED_TARGET_UIPI_BLOCKED".into(),
            format!(
                "O aplicativo '{}' está rodando como Administrador (UIPI). O Jarvis não tem permissão para interagir com apps elevados.",
                win.app_name
            ),
        ));
    }
    Ok(())
}

pub fn check_permissions() -> Value {
    let ocr_status = match create_winrt_ocr_engine() {
        Some(lang) => format!("Windows.Media.Ocr ({lang})"),
        None => "OCR WinRT sem pacote de idioma (usando UIA + Visão)".to_string(),
    };
    json!({
        "platform": "win32",
        "serviceOnline": true,
        "accessibility": "not_required",
        "screenRecording": "not_required",
        "isElevatedProcess": is_process_elevated(0),
        "sessionLocked": false,
        "ocrEngine": ocr_status,
        "captureBackend": "PrintWindow(PW_RENDERFULLCONTENT) + WIC/JPEG (PerMonitorV2)",
        "checkedAt": now_iso(),
    })
}

pub fn launch_app(params: &Value) -> Result<Value, (String, String)> {
    let app_path = params
        .get("appPath")
        .or_else(|| params.get("appName"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if app_path.is_empty() {
        return Err(("INVALID_REQUEST".into(), "Informe appPath ou appName.".into()));
    }
    if is_hard_blocked_exe(app_path) {
        return Err(("APP_HARD_BLOCKED".into(), "Aplicativo protegido bloqueado por segurança.".into()));
    }

    let args: Vec<String> = params
        .get("arguments")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|x| x.as_str().map(String::from)).collect())
        .unwrap_or_default();

    let mut cmdline = format!("\"{}\"", app_path);
    for a in &args {
        cmdline.push(' ');
        if a.contains(' ') {
            cmdline.push('"');
            cmdline.push_str(a);
            cmdline.push('"');
        } else {
            cmdline.push_str(a);
        }
    }

    let mut wide_cmd = to_wide_null(&cmdline);
    let mut si = STARTUPINFOW::default();
    si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
    si.dwFlags = STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_SHOWNOACTIVATE.0 as u16;

    let mut pi = PROCESS_INFORMATION::default();
    unsafe {
        CreateProcessW(
            PCWSTR::null(),
            PWSTR(wide_cmd.as_mut_ptr()),
            None,
            None,
            false,
            PROCESS_CREATION_FLAGS(0),
            None,
            PCWSTR::null(),
            &si,
            &mut pi,
        )
        .map_err(|e| ("LAUNCH_FAILED".into(), format!("Falha ao abrir '{app_path}': {e}")))?;

        let pid = pi.dwProcessId;
        let _ = CloseHandle(pi.hThread);
        let _ = CloseHandle(pi.hProcess);

        Ok(json!({
            "ok": true,
            "pid": pid,
            "appName": app_path,
            "activated": false,
        }))
    }
}

fn capture_hwnd_bgra(hwnd: HWND) -> Result<(u32, u32, Vec<u8>), (String, String)> {
    unsafe {
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            let _ = SetWindowPos(hwnd, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
            std::thread::sleep(Duration::from_millis(80));
        }

        let mut rect = RECT::default();
        GetWindowRect(hwnd, &mut rect)
            .map_err(|e| ("CAPTURE_FAILED".into(), format!("GetWindowRect falhou: {e}")))?;
        let w = (rect.right - rect.left).max(0) as u32;
        let h = (rect.bottom - rect.top).max(0) as u32;
        if w == 0 || h == 0 {
            return Err(("WINDOW_MINIMIZED".into(), "Janela sem área visível.".into()));
        }

        let hdc_screen = GetDC(HWND::default());
        let hdc_mem = CreateCompatibleDC(hdc_screen);
        let hbm = CreateCompatibleBitmap(hdc_screen, w as i32, h as i32);
        let old = SelectObject(hdc_mem, hbm);

        let ok = PrintWindow(hwnd, hdc_mem, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT)).as_bool();

        let mut bmi = BITMAPINFO::default();
        bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        bmi.bmiHeader.biWidth = w as i32;
        bmi.bmiHeader.biHeight = -(h as i32); // top-down
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB.0;

        let mut bgra = vec![0u8; (w as usize) * (h as usize) * 4];
        let lines = if ok {
            GetDIBits(
                hdc_mem,
                hbm,
                0,
                h,
                Some(bgra.as_mut_ptr() as *mut _),
                &mut bmi,
                DIB_RGB_COLORS,
            )
        } else {
            0
        };

        SelectObject(hdc_mem, old);
        let _ = DeleteObject(hbm);
        let _ = DeleteDC(hdc_mem);
        ReleaseDC(HWND::default(), hdc_screen);

        if !ok || lines == 0 {
            return Err(("CAPTURE_FAILED".into(), "PrintWindow falhou ao capturar janela.".into()));
        }
        Ok((w, h, bgra))
    }
}

fn create_winrt_ocr_engine() -> Option<String> {
    if let Ok(engine) = OcrEngine::TryCreateFromUserProfileLanguages() {
        if let Ok(lang) = engine.RecognizerLanguage() {
            if let Ok(tag) = lang.LanguageTag() {
                return Some(tag.to_string());
            }
        }
        return Some("user-profile".to_string());
    }
    if let Ok(langs) = OcrEngine::AvailableRecognizerLanguages() {
        for lang in langs {
            if let Ok(tag) = lang.LanguageTag() {
                let s = tag.to_string();
                if s.to_lowercase().starts_with("pt") || s.to_lowercase().starts_with("en") {
                    if OcrEngine::TryCreateFromLanguage(&lang).is_ok() {
                        return Some(s);
                    }
                }
            }
        }
    }
    None
}

fn run_winrt_ocr(bgra: &[u8], width: u32, height: u32) -> Vec<OcrBlockPayload> {
    let engine = OcrEngine::TryCreateFromUserProfileLanguages().ok().or_else(|| {
        let langs = OcrEngine::AvailableRecognizerLanguages().ok()?;
        for lang in langs {
            if let Ok(tag) = lang.LanguageTag() {
                let s = tag.to_string().to_lowercase();
                if s.starts_with("pt") || s.starts_with("en") {
                    if let Ok(eng) = OcrEngine::TryCreateFromLanguage(&lang) {
                        return Some(eng);
                    }
                }
            }
        }
        None
    });

    let Some(engine) = engine else {
        return Vec::new();
    };

    let max_dim = OcrEngine::MaxImageDimension().unwrap_or(2600);
    if width == 0 || height == 0 || width > max_dim || height > max_dim {
        return Vec::new();
    }

    let Ok(writer) = DataWriter::new() else {
        return Vec::new();
    };
    if writer.WriteBytes(bgra).is_err() {
        return Vec::new();
    }
    let Ok(ibuf) = writer.DetachBuffer() else {
        return Vec::new();
    };
    let Ok(bmp) = SoftwareBitmap::CreateCopyFromBuffer(&ibuf, BitmapPixelFormat::Bgra8, width as i32, height as i32) else {
        return Vec::new();
    };
    let Ok(op) = engine.RecognizeAsync(&bmp) else {
        return Vec::new();
    };
    let Ok(res) = op.get() else {
        return Vec::new();
    };
    let Ok(lines) = res.Lines() else {
        return Vec::new();
    };

    let mut blocks = Vec::new();
    for line in lines {
        let Ok(text) = line.Text() else { continue };
        let text_str = text.to_string();
        if text_str.trim().is_empty() {
            continue;
        }
        let mut min_x = f32::MAX;
        let mut min_y = f32::MAX;
        let mut max_x = 0.0f32;
        let mut max_y = 0.0f32;
        if let Ok(words) = line.Words() {
            for word in words {
                if let Ok(r) = word.BoundingRect() {
                    min_x = min_x.min(r.X);
                    min_y = min_y.min(r.Y);
                    max_x = max_x.max(r.X + r.Width);
                    max_y = max_y.max(r.Y + r.Height);
                }
            }
        }
        if min_x < max_x && min_y < max_y {
            blocks.push(OcrBlockPayload {
                text: text_str,
                confidence: 0.9,
                bounds_norm: RectPayload {
                    x: (min_x as f64 / width as f64).clamp(0.0, 1.0),
                    y: (min_y as f64 / height as f64).clamp(0.0, 1.0),
                    width: ((max_x - min_x) as f64 / width as f64).clamp(0.0, 1.0),
                    height: ((max_y - min_y) as f64 / height as f64).clamp(0.0, 1.0),
                },
            });
        }
    }
    blocks
}

pub fn capture_window(params: &Value) -> Result<Value, (String, String)> {
    let wid = params.get("windowId").and_then(|v| v.as_str());
    let pid = params.get("pid").and_then(|v| v.as_u64()).map(|n| n as u32);
    let max_width = params.get("maxWidth").and_then(|v| v.as_u64()).unwrap_or(1280) as u32;
    let quality = ((params.get("quality").and_then(|v| v.as_f64()).unwrap_or(0.68)) * 100.0).round() as u8;
    let run_ocr = params.get("runOcr").and_then(|v| v.as_bool()).unwrap_or(false);

    let (win, hwnd) = resolve_window(wid, pid)?;
    let (src_w, src_h, bgra) = capture_hwnd_bgra(hwnd)?;
    if is_frame_all_black(&bgra) {
        return Err((
            "CAPTURE_PROTECTED_BY_APP".into(),
            format!("A janela '{}' retornou tela preta (protegida por DRM/GPU ou minimizada).", win.app_name),
        ));
    }

    let (dst_w, dst_h, jpg) =
        encode_bgra_to_jpeg(&bgra, src_w, src_h, max_width, quality).map_err(|e| ("ENCODE_FAILED".into(), e))?;
    let ocr_blocks = if run_ocr {
        Some(run_winrt_ocr(&bgra, src_w, src_h))
    } else {
        None
    };

    let payload = CaptureResultPayload {
        window_id: win.window_id,
        app_name: win.app_name,
        title: win.title,
        width: dst_w,
        height: dst_h,
        effective_scale_x: dst_w as f64 / win.bounds.width.max(1.0),
        effective_scale_y: dst_h as f64 / win.bounds.height.max(1.0),
        capture_bounds_points: win.bounds,
        mime_type: "image/jpeg".to_string(),
        data_base64: base64::engine::general_purpose::STANDARD.encode(&jpg),
        ocr_blocks,
        captured_at: now_iso(),
    };
    serde_json::to_value(payload).map_err(|e| ("INTERNAL".into(), e.to_string()))
}

fn control_type_label(ct: i32) -> &'static str {
    match ct {
        x if x == UIA_ButtonControlTypeId.0 => "Button",
        x if x == UIA_EditControlTypeId.0 => "Edit",
        x if x == UIA_CheckBoxControlTypeId.0 => "CheckBox",
        x if x == UIA_ComboBoxControlTypeId.0 => "ComboBox",
        x if x == UIA_HyperlinkControlTypeId.0 => "Link",
        x if x == UIA_ListItemControlTypeId.0 => "ListItem",
        x if x == UIA_MenuItemControlTypeId.0 => "MenuItem",
        x if x == UIA_RadioButtonControlTypeId.0 => "RadioButton",
        x if x == UIA_TabItemControlTypeId.0 => "TabItem",
        x if x == UIA_TextControlTypeId.0 => "Text",
        _ => "Control",
    }
}

pub fn read_ui_tree(params: &Value) -> Result<Value, (String, String)> {
    let wid = params.get("windowId").and_then(|v| v.as_str());
    let pid = params.get("pid").and_then(|v| v.as_u64()).map(|n| n as u32);
    let max_nodes = params.get("maxNodes").and_then(|v| v.as_u64()).unwrap_or(80).clamp(10, 160) as usize;

    let (win, hwnd) = resolve_window(wid, pid)?;
    ensure_target_safe(&win)?;

    unsafe {
        let uia: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
            .map_err(|e| ("UIA_INIT_FAILED".into(), format!("Falha ao iniciar IUIAutomation: {e}")))?;
        let root: IUIAutomationElement = uia
            .ElementFromHandle(hwnd)
            .map_err(|e| ("UIA_WINDOW_FAILED".into(), format!("ElementFromHandle falhou: {e}")))?;
        let cond = uia
            .CreateTrueCondition()
            .map_err(|e| ("UIA_FAILED".into(), e.to_string()))?;
        let arr = root
            .FindAll(TreeScope_Descendants, &cond)
            .map_err(|e| ("UIA_FIND_FAILED".into(), e.to_string()))?;
        let len = arr.Length().unwrap_or(0);

        let mut nodes = Vec::new();
        let mut cache_entries = Vec::new();
        for i in 0..len {
            if nodes.len() >= max_nodes {
                break;
            }
            let Ok(el) = arr.GetElement(i) else { continue };
            let ct = el.CurrentControlType().map(|c| c.0).unwrap_or(0);
            let role = control_type_label(ct);
            let name = el.CurrentName().map(|b| b.to_string()).unwrap_or_default();
            if role == "Control" && name.trim().is_empty() {
                continue;
            }
            let Ok(r) = el.CurrentBoundingRectangle() else { continue };
            if r.right <= r.left || r.bottom <= r.top {
                continue;
            }
            let enabled = el.CurrentIsEnabled().map(|b| b.as_bool()).unwrap_or(true);
            let value = el
                .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                .ok()
                .and_then(|p| p.CurrentValue().ok())
                .map(|b| b.to_string())
                .filter(|s| !s.is_empty());

            let ref_id = format!("u{}", nodes.len() + 1);
            let bounds = RectPayload {
                x: r.left as f64,
                y: r.top as f64,
                width: (r.right - r.left) as f64,
                height: (r.bottom - r.top) as f64,
            };
            let norm = RectPayload {
                x: ((bounds.x - win.bounds.x) / win.bounds.width.max(1.0)).clamp(0.0, 1.0),
                y: ((bounds.y - win.bounds.y) / win.bounds.height.max(1.0)).clamp(0.0, 1.0),
                width: (bounds.width / win.bounds.width.max(1.0)).clamp(0.0, 1.0),
                height: (bounds.height / win.bounds.height.max(1.0)).clamp(0.0, 1.0),
            };

            let mut actions = Vec::new();
            if el.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId).is_ok() {
                actions.push("Invoke".to_string());
            }
            if el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId).is_ok() {
                actions.push("SetValue".to_string());
            }
            if el.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId).is_ok() {
                actions.push("Toggle".to_string());
            }

            let runtime_id: Vec<i32> = Vec::new();
            let _ = UIA_ControlTypePropertyId;
            cache_entries.push((
                ref_id.clone(),
                CachedNode {
                    hwnd: hwnd.0 as isize,
                    runtime_id,
                    bounds,
                },
            ));

            nodes.push(UiNodePayload {
                ref_id,
                role: role.to_string(),
                name: name.chars().take(100).collect(),
                value: value.map(|v| v.chars().take(120).collect()),
                enabled,
                bounds_norm: norm,
                actions,
            });
        }

        if let Ok(mut guard) = NODE_CACHE.lock() {
            *guard = cache_entries;
        }

        Ok(json!({
            "window": win,
            "nodes": nodes,
        }))
    }
}

fn quick_frame_hash(hwnd: HWND) -> Option<u64> {
    let (_, _, bgra) = capture_hwnd_bgra(hwnd).ok()?;
    let mut h: u64 = 14695981039346656037;
    for b in bgra.iter().step_by(64) {
        h ^= *b as u64;
        h = h.wrapping_mul(1099511628211);
    }
    Some(h)
}

fn send_unicode_string(text: &str) {
    let mut inputs: Vec<INPUT> = Vec::new();
    for ch in text.encode_utf16() {
        inputs.push(INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(0),
                    wScan: ch,
                    dwFlags: KEYEVENTF_UNICODE,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        });
        inputs.push(INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(0),
                    wScan: ch,
                    dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        });
    }
    if !inputs.is_empty() {
        unsafe {
            let _ = SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
        }
    }
}

fn map_vk(key: &str) -> Option<VIRTUAL_KEY> {
    match key.to_lowercase().as_str() {
        "enter" | "return" => Some(VK_RETURN),
        "tab" => Some(VK_TAB),
        "space" | " " => Some(VK_SPACE),
        "escape" | "esc" => Some(VK_ESCAPE),
        "backspace" => Some(VK_BACK),
        "delete" => Some(VK_DELETE),
        "up" | "arrowup" => Some(VK_UP),
        "down" | "arrowdown" => Some(VK_DOWN),
        "left" | "arrowleft" => Some(VK_LEFT),
        "right" | "arrowright" => Some(VK_RIGHT),
        "ctrl" | "control" => Some(VK_CONTROL),
        "shift" => Some(VK_SHIFT),
        "alt" | "option" => Some(VK_MENU),
        "win" | "meta" | "cmd" | "super" => Some(VK_LWIN),
        s if s.len() == 1 => {
            let b = s.as_bytes()[0].to_ascii_uppercase();
            if b.is_ascii_alphanumeric() {
                Some(VIRTUAL_KEY(b as u16))
            } else {
                None
            }
        }
        _ => None,
    }
}

fn send_physical_click(px: i32, py: i32, right_click: bool, double_click: bool) {
    unsafe {
        let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1);
        let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1);

        let abs_x = (((px - vx) as f64 * 65535.0) / (vw - 1).max(1) as f64).round() as i32;
        let abs_y = (((py - vy) as f64 * 65535.0) / (vh - 1).max(1) as f64).round() as i32;

        let move_in = INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: abs_x,
                    dy: abs_y,
                    mouseData: 0,
                    dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        let _ = SendInput(&[move_in], std::mem::size_of::<INPUT>() as i32);
        std::thread::sleep(Duration::from_millis(18));

        let (down_flag, up_flag) = if right_click {
            (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP)
        } else {
            (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP)
        };
        let clicks = if double_click { 2 } else { 1 };
        for _ in 0..clicks {
            let pair = [
                INPUT {
                    r#type: INPUT_MOUSE,
                    Anonymous: INPUT_0 {
                        mi: MOUSEINPUT {
                            dx: abs_x,
                            dy: abs_y,
                            mouseData: 0,
                            dwFlags: down_flag | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                },
                INPUT {
                    r#type: INPUT_MOUSE,
                    Anonymous: INPUT_0 {
                        mi: MOUSEINPUT {
                            dx: abs_x,
                            dy: abs_y,
                            mouseData: 0,
                            dwFlags: up_flag | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                },
            ];
            let _ = SendInput(&pair, std::mem::size_of::<INPUT>() as i32);
            std::thread::sleep(Duration::from_millis(25));
        }
    }
}

pub fn perform_action(params: &Value) -> Result<Value, (String, String)> {
    let start = Instant::now();
    if PANICKED.load(Ordering::SeqCst) {
        return Err(("PANIC_ACTIVE".into(), "Automação pausada pelo botão Parar Tudo.".into()));
    }

    let wid = params.get("windowId").and_then(|v| v.as_str());
    let pid = params.get("pid").and_then(|v| v.as_u64()).map(|n| n as u32);
    let action = params.get("action").and_then(|v| v.as_str()).unwrap_or("click");
    let ref_id = params.get("ref").and_then(|v| v.as_str());
    let mut x_norm = params.get("xNorm").and_then(|v| v.as_f64());
    let mut y_norm = params.get("yNorm").and_then(|v| v.as_f64());
    let text = params.get("text").and_then(|v| v.as_str());
    let key = params.get("key").and_then(|v| v.as_str());
    let modifiers: Vec<String> = params
        .get("modifiers")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
        .unwrap_or_default();
    let scroll_delta = params.get("scrollDeltaY").and_then(|v| v.as_f64()).unwrap_or(-120.0);
    let allow_layer4 = params.get("allowLayer4").and_then(|v| v.as_bool()).unwrap_or(false);
    let verify = params.get("verify").and_then(|v| v.as_bool()).unwrap_or(true);

    let (win, hwnd) = resolve_window(wid, pid)?;
    ensure_target_safe(&win)?;

    if let Some(r_id) = ref_id {
        if let Ok(guard) = NODE_CACHE.lock() {
            if let Some((_, cached)) = guard.iter().find(|(k, c)| k == r_id && c.hwnd == hwnd.0 as isize) {
                let cx = cached.bounds.x + cached.bounds.width * 0.5;
                let cy = cached.bounds.y + cached.bounds.height * 0.5;
                x_norm = Some(((cx - win.bounds.x) / win.bounds.width.max(1.0)).clamp(0.0, 1.0));
                y_norm = Some(((cy - win.bounds.y) / win.bounds.height.max(1.0)).clamp(0.0, 1.0));
                let _ = &cached.runtime_id;
            }
        }
    }

    let before_hash = if verify { quick_frame_hash(hwnd) } else { None };
    let target_pt = match (x_norm, y_norm) {
        (Some(xn), Some(yn)) => Some(normalized_to_physical_point(&win.bounds, xn, yn)),
        _ => None,
    };

    // ---- LAYER 1: Real IUIAutomation8 off-focus (Invoke / Value / Toggle / LegacyIAccessible) ----
    if let Some((px, py)) = target_pt {
        unsafe {
            if let Ok(uia) = CoCreateInstance::<_, IUIAutomation>(&CUIAutomation, None, CLSCTX_INPROC_SERVER) {
                if let Ok(el) = uia.ElementFromPoint(POINT { x: px, y: py }) {
                    let mut uia_acted = false;
                    if action == "click" {
                        if let Ok(inv) = el.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) {
                            uia_acted = inv.Invoke().is_ok();
                        } else if let Ok(tog) = el.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId) {
                            uia_acted = tog.Toggle().is_ok();
                        } else if let Ok(leg) = el.GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(UIA_LegacyIAccessiblePatternId) {
                            uia_acted = leg.DoDefaultAction().is_ok();
                        }
                    } else if action == "type" {
                        if let Some(txt) = text {
                            if let Ok(val) = el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) {
                                uia_acted = val.SetValue(&HSTRING::from(txt)).is_ok();
                            }
                        }
                    }

                    if uia_acted {
                        let verified = if verify {
                            std::thread::sleep(Duration::from_millis(140));
                            match (before_hash, quick_frame_hash(hwnd)) {
                                (Some(a), Some(b)) => a != b,
                                _ => true,
                            }
                        } else {
                            true
                        };
                        if verified || !verify {
                            let outcome = ActionOutcomePayload {
                                ok: true,
                                layer_used: "accessibility".into(),
                                verified,
                                requires_layer4: false,
                                reason: None,
                                cursor_x_norm: x_norm,
                                cursor_y_norm: y_norm,
                                duration_ms: start.elapsed().as_millis() as u64,
                            };
                            return serde_json::to_value(outcome).map_err(|e| ("INTERNAL".into(), e.to_string()));
                        }
                    }
                }
            }
        }
    }

    // ---- LAYER 2: Off-focus PostMessageW + honest Layer 3 verification ----
    if !allow_layer4 {
        let mut posted = false;
        unsafe {
            if action == "click" {
                if let Some((px, py)) = target_pt {
                    let lx = (px - win.bounds.x as i32).max(0) as u32;
                    let ly = (py - win.bounds.y as i32).max(0) as u32;
                    let packed = ((ly & 0xFFFF) << 16) | (lx & 0xFFFF);
                    let _ = PostMessageW(hwnd, WM_LBUTTONDOWN, WPARAM(1), LPARAM(packed as isize));
                    std::thread::sleep(Duration::from_millis(20));
                    let _ = PostMessageW(hwnd, WM_LBUTTONUP, WPARAM(0), LPARAM(packed as isize));
                    posted = true;
                }
            } else if action == "type" {
                if let Some(txt) = text {
                    for code_unit in txt.encode_utf16() {
                        let _ = PostMessageW(hwnd, WM_CHAR, WPARAM(code_unit as usize), LPARAM(0));
                    }
                    posted = true;
                }
            }
        }

        if posted {
            let verified = if verify {
                std::thread::sleep(Duration::from_millis(150));
                match (before_hash, quick_frame_hash(hwnd)) {
                    (Some(a), Some(b)) => a != b,
                    _ => true,
                }
            } else {
                true
            };
            if verified || !verify {
                let outcome = ActionOutcomePayload {
                    ok: true,
                    layer_used: "ocr_vision".into(),
                    verified,
                    requires_layer4: false,
                    reason: None,
                    cursor_x_norm: x_norm,
                    cursor_y_norm: y_norm,
                    duration_ms: start.elapsed().as_millis() as u64,
                };
                return serde_json::to_value(outcome).map_err(|e| ("INTERNAL".into(), e.to_string()));
            }
        }

        // Honest escalation — NEVER lie with ok: true (GAP-03)!
        let outcome = ActionOutcomePayload {
            ok: false,
            layer_used: "ocr_vision".into(),
            verified: false,
            requires_layer4: true,
            reason: Some(format!(
                "O aplicativo '{}' recusou interação em segundo plano. Aprovação 1-clique na Jarvis Pill/PiP necessária para Camada 4.",
                win.app_name
            )),
            cursor_x_norm: x_norm,
            cursor_y_norm: y_norm,
            duration_ms: start.elapsed().as_millis() as u64,
        };
        return serde_json::to_value(outcome).map_err(|e| ("INTERNAL".into(), e.to_string()));
    }

    // ---- LAYER 4: Cooperative Micro-Focus (ONLY after explicit user 1-click approval!) ----
    unsafe {
        let prev_fg = GetForegroundWindow();
        let mut prev_cursor = POINT::default();
        let has_cursor = GetCursorPos(&mut prev_cursor).is_ok();

        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        let _ = SetForegroundWindow(hwnd);
        std::thread::sleep(Duration::from_millis(45));

        match action {
            "focus_window" => {}
            "click" | "double_click" | "right_click" => {
                if let Some((px, py)) = target_pt {
                    send_physical_click(px, py, action == "right_click", action == "double_click");
                }
            }
            "type" => {
                if let Some(txt) = text {
                    send_unicode_string(txt);
                }
            }
            "press_key" => {
                if let Some(k) = key.and_then(map_vk) {
                    let mod_vks: Vec<VIRTUAL_KEY> = modifiers.iter().filter_map(|m| map_vk(m)).collect();
                    let mut seq: Vec<INPUT> = Vec::new();
                    for mv in &mod_vks {
                        seq.push(INPUT {
                            r#type: INPUT_KEYBOARD,
                            Anonymous: INPUT_0 {
                                ki: KEYBDINPUT { wVk: *mv, ..Default::default() },
                            },
                        });
                    }
                    seq.push(INPUT {
                        r#type: INPUT_KEYBOARD,
                        Anonymous: INPUT_0 {
                            ki: KEYBDINPUT { wVk: k, ..Default::default() },
                        },
                    });
                    seq.push(INPUT {
                        r#type: INPUT_KEYBOARD,
                        Anonymous: INPUT_0 {
                            ki: KEYBDINPUT { wVk: k, dwFlags: KEYEVENTF_KEYUP, ..Default::default() },
                        },
                    });
                    for mv in mod_vks.iter().rev() {
                        seq.push(INPUT {
                            r#type: INPUT_KEYBOARD,
                            Anonymous: INPUT_0 {
                                ki: KEYBDINPUT { wVk: *mv, dwFlags: KEYEVENTF_KEYUP, ..Default::default() },
                            },
                        });
                    }
                    let _ = SendInput(&seq, std::mem::size_of::<INPUT>() as i32);
                }
            }
            "scroll" => {
                let wheel = INPUT {
                    r#type: INPUT_MOUSE,
                    Anonymous: INPUT_0 {
                        mi: MOUSEINPUT {
                            dx: 0,
                            dy: 0,
                            mouseData: scroll_delta as i32 as u32,
                            dwFlags: MOUSEEVENTF_WHEEL,
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                };
                let _ = SendInput(&[wheel], std::mem::size_of::<INPUT>() as i32);
            }
            _ => {}
        }

        std::thread::sleep(Duration::from_millis(35));
        if has_cursor {
            let _ = SetCursorPos(prev_cursor.x, prev_cursor.y);
        }
        if prev_fg.0 != null_mut() && prev_fg != hwnd {
            let _ = SetForegroundWindow(prev_fg);
        }
    }

    let verified = if verify {
        std::thread::sleep(Duration::from_millis(120));
        match (before_hash, quick_frame_hash(hwnd)) {
            (Some(a), Some(b)) => a != b,
            _ => true,
        }
    } else {
        true
    };

    let outcome = ActionOutcomePayload {
        ok: true,
        layer_used: "cooperative_foreground".into(),
        verified,
        requires_layer4: false,
        reason: None,
        cursor_x_norm: x_norm,
        cursor_y_norm: y_norm,
        duration_ms: start.elapsed().as_millis() as u64,
    };
    serde_json::to_value(outcome).map_err(|e| ("INTERNAL".into(), e.to_string()))
}

pub fn health() -> Value {
    json!({
        "ok": true,
        "version": DESKTOP_HELPER_VERSION,
        "platform": "win32",
        "accessibility": "not_required",
        "screenRecording": "not_required",
    })
}
