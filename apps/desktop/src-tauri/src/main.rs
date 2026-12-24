// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use rand::RngCore;
use sha2::{Digest, Sha256};
use std::fs;
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
#[allow(unused_imports)]
use tauri::{LogicalPosition, LogicalSize};
use tauri::{Manager, RunEvent, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

const PANEL_PORT_START: u16 = 47830;
const PANEL_PORT_END: u16 = 47839;

/// Main window modes: (width, height, min_width, min_height) in logical points.
const MAIN_MODE_SETUP: (f64, f64, f64, f64) = (740.0, 680.0, 520.0, 480.0);
const MAIN_MODE_COMPACT: (f64, f64, f64, f64) = (400.0, 580.0, 340.0, 420.0);
/// Single squircle radius shared by the PiP + drag-guide glass panels (must match the CSS radius).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const GLASS_RADIUS: f64 = 20.0;
const PIP_SIZE: (f64, f64) = (416.0, 316.0);
const PIP_MIN_SIZE: (f64, f64) = (320.0, 224.0);

struct ProcessGuard {
    gateway: Mutex<Option<Child>>,
    desktop_helper: Mutex<Option<Child>>,
    desktop_helper_pid: Mutex<Option<u32>>,
    active_port: Mutex<u16>,
    gateway_token: Mutex<String>,
    /// Last theme chosen by the panel ("dark" | "light" | "system"); lazily created windows (PiP) are born with it.
    window_theme: Mutex<String>,
    /// Collapsed notch frame + current activity-tray extra height.
    notch_geometry: Mutex<Option<NotchGeometry>>,
    /// Currently registered global dictation shortcut (re-registered dynamically when changed in Panel).
    stt_shortcut: Mutex<Option<Shortcut>>,
    /// Stop signal for the active native modifier-only dictation shortcut monitor thread (if any).
    stt_modifier_stop: Mutex<Option<Arc<AtomicBool>>>,
    #[cfg(target_os = "windows")]
    job_handle: Mutex<Option<usize>>,
}

impl ProcessGuard {
    fn kill_all(&self) {
        if let Ok(mut stop_slot) = self.stt_modifier_stop.lock() {
            if let Some(flag) = stop_slot.take() {
                flag.store(true, Ordering::Relaxed);
            }
        }
        #[cfg(target_os = "windows")]
        {
            if let Ok(mut job) = self.job_handle.lock() {
                if let Some(raw) = job.take() {
                    unsafe {
                        windows_sys::Win32::Foundation::CloseHandle(raw as _);
                    }
                }
            }
        }
        Self::terminate_child(&self.gateway);
        Self::terminate_child(&self.desktop_helper);
    }

    fn terminate_child(slot: &Mutex<Option<Child>>) {
        if let Ok(mut guard) = slot.lock() {
            if let Some(mut proc) = guard.take() {
                #[cfg(unix)]
                {
                    unsafe {
                        libc::kill(proc.id() as i32, libc::SIGTERM);
                    }
                    for _ in 0..20 {
                        if let Ok(Some(_)) = proc.try_wait() {
                            return;
                        }
                        std::thread::sleep(Duration::from_millis(100));
                    }
                }
                let _ = proc.kill();
                let _ = proc.wait();
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn create_kill_on_close_job() -> Option<usize> {
    use windows_sys::Win32::System::JobObjects::{
        CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return None;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const _,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if ok == 0 {
            windows_sys::Win32::Foundation::CloseHandle(job);
            return None;
        }
        Some(job as usize)
    }
}

#[cfg(target_os = "windows")]
fn assign_child_to_job(job_raw: Option<usize>, child: &Child) {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
    if let Some(job) = job_raw {
        unsafe {
            let _ = AssignProcessToJobObject(job as _, child.as_raw_handle() as _);
        }
    }
}

fn resolve_jarvis_home() -> PathBuf {
    if let Ok(explicit) = std::env::var("JARVIS_HOME").or_else(|_| std::env::var("JARVIS_LITE_HOME")) {
        if !explicit.trim().is_empty() {
            return PathBuf::from(explicit.trim());
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home).join("Library/Application Support/Jarvis");
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            return PathBuf::from(local).join("Jarvis");
        }
        if let Ok(profile) = std::env::var("USERPROFILE") {
            return PathBuf::from(profile).join("AppData\\Local\\Jarvis");
        }
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home).join(".local/share/jarvis")
}

fn load_or_create_gateway_token(home_dir: &Path) -> String {
    let token_path = home_dir.join("secrets").join("gateway.token");
    if let Ok(existing) = fs::read_to_string(&token_path) {
        let trimmed = existing.trim();
        if trimmed.len() >= 32 {
            return trimmed.to_string();
        }
    }
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    let token: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    if let Some(parent) = token_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let _ = fs::write(&token_path, &token);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&token_path, fs::Permissions::from_mode(0o600));
    }
    token
}

fn compute_desktop_ipc_endpoint(home_dir: &Path) -> String {
    let mut hasher = Sha256::new();
    #[cfg(target_os = "windows")]
    {
        hasher.update(home_dir.to_string_lossy().to_lowercase().as_bytes());
        let hash = format!("{:x}", hasher.finalize());
        return format!("\\\\.\\pipe\\jarvis-desktop-{}", &hash[..12]);
    }
    #[cfg(not(target_os = "windows"))]
    {
        hasher.update(home_dir.to_string_lossy().as_bytes());
        let hash = format!("{:x}", hasher.finalize());
        // Keep outside $TMPDIR so Node tools watching $TMPDIR (e.g. Claude Code) never choke on a .sock inode
        PathBuf::from("/tmp")
            .join(format!("jarvis-desk-{}.sock", &hash[..12]))
            .to_string_lossy()
            .to_string()
    }
}

fn find_free_gateway_port() -> u16 {
    for p in PANEL_PORT_START..=PANEL_PORT_END {
        let addr = format!("127.0.0.1:{p}");
        if TcpStream::connect_timeout(&addr.parse().unwrap(), Duration::from_millis(120)).is_err() {
            return p;
        }
    }
    PANEL_PORT_START
}

struct RuntimeBundle {
    node_bin: PathBuf,
    server_mjs: PathBuf,
    wa_bin: PathBuf,
    desktop_bin: Option<PathBuf>,
    stt_bin: Option<PathBuf>,
    panel_dir: PathBuf,
    ext_dir: PathBuf,
}

fn resolve_runtime_paths(app: &tauri::AppHandle) -> Option<RuntimeBundle> {
    let exe_dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    let res_dir = app.path().resource_dir().ok();

    let exe_ext = if cfg!(target_os = "windows") { ".exe" } else { "" };
    let desktop_name = if cfg!(target_os = "macos") {
        "jarvis-desktop-macos"
    } else {
        "jarvis-desktop-windows.exe"
    };

    let mut rt_candidates: Vec<PathBuf> = Vec::new();
    if let Some(ref rd) = res_dir {
        rt_candidates.push(rd.join("runtime"));
        rt_candidates.push(rd.join("resources").join("runtime"));
    }
    rt_candidates.push(exe_dir.join("runtime"));
    rt_candidates.push(exe_dir.join("resources").join("runtime"));

    for rt in rt_candidates {
        let server_mjs = rt.join("server.mjs");
        if server_mjs.exists() {
            // Prefer Mach-O binaries inside Contents/MacOS (exe_dir) for clean Apple notarization (GAP-09),
            // and runtime/jarvis-node.exe on Windows NSIS + portable builds.
            let node_bin = [
                exe_dir.join(format!("jarvis-node{exe_ext}")),
                rt.join(format!("jarvis-node{exe_ext}")),
                exe_dir.join(format!("jarvis-lite-node{exe_ext}")),
                rt.join(format!("jarvis-lite-node{exe_ext}")),
            ]
            .into_iter()
            .find(|p| p.exists())
            .unwrap_or_else(|| PathBuf::from(format!("node{exe_ext}")));

            let wa_bin = [
                exe_dir.join(format!("jarvis-lite-whatsapp{exe_ext}")),
                rt.join(format!("jarvis-lite-whatsapp{exe_ext}")),
            ]
            .into_iter()
            .find(|p| p.exists())
            .unwrap_or_else(|| rt.join(format!("jarvis-lite-whatsapp{exe_ext}")));

            let desktop_bin = [exe_dir.join(desktop_name), rt.join(desktop_name)]
                .into_iter()
                .find(|p| p.exists());

            let stt_name = format!("jarvis-stt{exe_ext}");
            let stt_bin = [exe_dir.join(&stt_name), rt.join(&stt_name)]
                .into_iter()
                .find(|p| p.exists());

            return Some(RuntimeBundle {
                node_bin,
                server_mjs,
                wa_bin,
                desktop_bin,
                stt_bin,
                panel_dir: rt.join("panel"),
                ext_dir: rt.join("chrome-extension"),
            });
        }
    }

    // Development workspace fallback
    let mut cursor: Option<&Path> = Some(exe_dir.as_path());
    while let Some(dir) = cursor {
        let candidate = dir.join("packages/server/dist-bundle/server.mjs");
        if candidate.exists() {
            let desktop_bin = if cfg!(target_os = "macos") {
                let p = dir.join("services/desktop-service/macos/.build/release/jarvis-desktop-macos");
                p.exists().then_some(p)
            } else {
                let p = dir.join("services/desktop-service/windows/target/release/jarvis-desktop-windows.exe");
                p.exists().then_some(p)
            };
            let stt_p = dir.join(format!("services/stt-service/target/release/jarvis-stt{exe_ext}"));
            let stt_bin = stt_p.exists().then_some(stt_p);
            return Some(RuntimeBundle {
                node_bin: PathBuf::from(format!("node{exe_ext}")),
                server_mjs: candidate,
                wa_bin: dir.join(format!("services/whatsapp-service/bin/jarvis-lite-whatsapp{exe_ext}")),
                desktop_bin,
                stt_bin,
                panel_dir: dir.join("apps/panel"),
                ext_dir: dir.join("packages/extension/dist"),
            });
        }
        cursor = dir.parent();
    }

    None
}

fn spawn_desktop_helper(
    rt: &RuntimeBundle,
    ipc_endpoint: &str,
    token: &str,
    #[cfg(target_os = "windows")] job: Option<usize>,
) -> Option<Child> {
    let bin = rt.desktop_bin.as_ref()?;
    let mut cmd = Command::new(bin);
    if cfg!(target_os = "windows") {
        cmd.args(["--pipe", ipc_endpoint, "--token", token]);
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
    } else {
        let my_pid = std::process::id().to_string();
        cmd.args(["--socket", ipc_endpoint, "--token", token, "--parent-pid", &my_pid]);
    }
    cmd.env("JARVIS_DESKTOP_TOKEN", token)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    let child = cmd.spawn().ok()?;
    #[cfg(target_os = "windows")]
    assign_child_to_job(job, &child);
    Some(child)
}

fn spawn_gateway(
    rt: &RuntimeBundle,
    port: u16,
    home_dir: &Path,
    ipc_endpoint: &str,
    token: &str,
    #[cfg(target_os = "windows")] job: Option<usize>,
) -> Option<Child> {
    let mut cmd = Command::new(&rt.node_bin);
    cmd.arg(&rt.server_mjs)
        .env("JARVIS_PARENT_PID", std::process::id().to_string())
        .env("JARVIS_PORT", port.to_string())
        .env("JARVIS_LITE_PORT", port.to_string())
        .env("JARVIS_HOME", home_dir)
        .env("JARVIS_GATEWAY_TOKEN", token)
        .env("JARVIS_DESKTOP_IPC", ipc_endpoint)
        .env("JARVIS_DESKTOP_TOKEN", token)
        .env("JARVIS_LITE_WHATSAPP_BIN", &rt.wa_bin)
        .env("JARVIS_PANEL_DIR", &rt.panel_dir)
        .env("JARVIS_LITE_EXT_DIR", &rt.ext_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    if let Some(ref db) = rt.desktop_bin {
        cmd.env("JARVIS_DESKTOP_BIN", db);
    }
    if let Some(ref sb) = rt.stt_bin {
        cmd.env("JARVIS_STT_BIN", sb);
    }
    if let Some(app_path) = resolve_app_bundle_path() {
        cmd.env("JARVIS_APP_PATH", app_path);
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }

    let child = cmd.spawn().ok()?;
    #[cfg(target_os = "windows")]
    assign_child_to_job(job, &child);
    Some(child)
}

fn base_url(app: &tauri::AppHandle) -> String {
    let port = app
        .state::<ProcessGuard>()
        .active_port
        .lock()
        .map(|p| *p)
        .unwrap_or(PANEL_PORT_START);
    format!("http://127.0.0.1:{port}")
}

fn current_theme(app: &tauri::AppHandle) -> String {
    app.state::<ProcessGuard>()
        .window_theme
        .lock()
        .map(|t| t.clone())
        .unwrap_or_else(|_| "dark".to_string())
}

#[allow(dead_code)]
fn tauri_theme(theme: &str) -> Option<tauri::Theme> {
    match theme {
        "dark" => Some(tauri::Theme::Dark),
        "light" => Some(tauri::Theme::Light),
        _ => None,
    }
}

// ───────────────────────────── macOS native glass ─────────────────────────────

/// window-vibrancy tags its injected NSVisualEffectView / NSGlassEffectView with these NSView tags.
#[cfg(target_os = "macos")]
const VIBRANCY_VIEW_TAGS: [isize; 2] = [91_376_254, 96_945_937];

#[cfg(target_os = "macos")]
fn ns_window_from_ptr<'a>(ptr: *mut std::ffi::c_void) -> Option<&'a objc2_app_kit::NSWindow> {
    if ptr.is_null() {
        return None;
    }
    Some(unsafe { &*(ptr as *const objc2_app_kit::NSWindow) })
}

/// Must be called on the AppKit main thread.
#[cfg(target_os = "macos")]
fn with_ns_window<R>(win: &tauri::WebviewWindow, f: impl FnOnce(&objc2_app_kit::NSWindow) -> R) -> Option<R> {
    let ptr = win.ns_window().ok()?;
    ns_window_from_ptr(ptr).map(f)
}

/// Clip a view to an Apple continuous-curve squircle.
#[cfg(target_os = "macos")]
#[allow(unused_unsafe)]
fn round_view_layer(view: &objc2_app_kit::NSView, radius: f64) {
    view.setWantsLayer(true);
    if let Some(layer) = view.layer() {
        unsafe {
            layer.setCornerRadius(radius);
            layer.setCornerCurve(objc2_quartz_core::kCACornerCurveContinuous);
            layer.setMasksToBounds(true);
        }
    }
}

/// Root fix for the "square border + rounded border overlapping" defect: a transparent borderless
/// NSWindow gets its shadow from the window rectangle unless the content itself is masked. We mask
/// contentView (+ the vibrancy view) to ONE squircle and only then let AppKit recompute the shadow
/// from that alpha shape, so there is no rectangle left anywhere behind the glass.
#[cfg(target_os = "macos")]
fn apply_mac_glass_shape(ns_win: &objc2_app_kit::NSWindow, radius: f64) {
    use objc2_app_kit::NSColor;
    ns_win.setOpaque(false);
    ns_win.setBackgroundColor(Some(&NSColor::clearColor()));
    if let Some(content) = ns_win.contentView() {
        round_view_layer(&content, radius);
        for tag in VIBRANCY_VIEW_TAGS {
            if let Some(effect) = content.viewWithTag(tag) {
                round_view_layer(&effect, radius);
            }
        }
    }
    ns_win.setHasShadow(true);
    ns_win.invalidateShadow();
}

/// Frosted HUD material (adapts to Aqua / DarkAqua), always active so it never turns flat gray
/// when the window loses focus. Clears first because window-vibrancy inserts a subview per call.
#[cfg(target_os = "macos")]
fn apply_mac_vibrancy(win: &tauri::WebviewWindow, radius: Option<f64>) -> bool {
    use window_vibrancy::{NSVisualEffectMaterial, NSVisualEffectState};
    let _ = window_vibrancy::clear_vibrancy(win);
    window_vibrancy::apply_vibrancy(
        win,
        NSVisualEffectMaterial::HudWindow,
        Some(NSVisualEffectState::Active),
        radius,
    )
    .is_ok()
}

#[cfg(target_os = "macos")]
fn apply_mac_appearance(win: &tauri::WebviewWindow, theme: &str) {
    use objc2_app_kit::{NSAppearance, NSAppearanceCustomization, NSAppearanceNameAqua, NSAppearanceNameDarkAqua};
    with_ns_window(win, |ns_win| {
        let appearance = unsafe {
            match theme {
                "dark" => NSAppearance::appearanceNamed(NSAppearanceNameDarkAqua),
                "light" => NSAppearance::appearanceNamed(NSAppearanceNameAqua),
                _ => None,
            }
        };
        ns_win.setAppearance(appearance.as_deref());
        ns_win.invalidateShadow();
    });
}

/// Main window: transparent titlebar + full-size content over HUD vibrancy, with the AppKit traffic
/// lights hidden (the panel renders its own minimal controls). Native squircle, shadow, resize,
/// ⌘M / ⌘W keep working because the style mask is untouched.
#[cfg(target_os = "macos")]
fn configure_mac_main_window(win: &tauri::WebviewWindow, theme: &str) {
    use objc2_app_kit::{NSColor, NSWindowStyleMask, NSWindowTitleVisibility};
    apply_mac_vibrancy(win, None);
    with_ns_window(win, |ns_win| {
        ns_win.setTitlebarAppearsTransparent(true);
        ns_win.setTitleVisibility(NSWindowTitleVisibility::Hidden);
        let mask = ns_win.styleMask();
        if !mask.contains(NSWindowStyleMask::FullSizeContentView) {
            ns_win.setStyleMask(mask | NSWindowStyleMask::FullSizeContentView);
        }
        ns_win.setOpaque(false);
        ns_win.setBackgroundColor(Some(&NSColor::clearColor()));
        ns_win.setHasShadow(true);
        hide_mac_traffic_lights(ns_win);
    });
    apply_mac_appearance(win, theme);
}

/// AppKit re-shows the standard buttons on some transitions (resize, focus, fullscreen exit), so this
/// is idempotent and re-run from the window event handler.
#[cfg(target_os = "macos")]
fn hide_mac_traffic_lights(ns_win: &objc2_app_kit::NSWindow) {
    use objc2_app_kit::NSWindowButton;
    for kind in [
        NSWindowButton::CloseButton,
        NSWindowButton::MiniaturizeButton,
        NSWindowButton::ZoomButton,
    ] {
        if let Some(button) = ns_win.standardWindowButton(kind) {
            if !button.isHidden() {
                button.setHidden(true);
            }
        }
    }
}

/// Floating glass panel (PiP / drag-guide fallback): single 20pt squircle, squircle-shaped shadow.
#[cfg(target_os = "macos")]
fn configure_mac_glass_panel(win: &tauri::WebviewWindow, level: isize, theme: &str) {
    use objc2_app_kit::NSWindowCollectionBehavior;
    apply_mac_vibrancy(win, Some(GLASS_RADIUS));
    with_ns_window(win, |ns_win| {
        ns_win.setLevel(level);
        ns_win.setCollectionBehavior(
            NSWindowCollectionBehavior::CanJoinAllSpaces | NSWindowCollectionBehavior::FullScreenAuxiliary,
        );
        apply_mac_glass_shape(ns_win, GLASS_RADIUS);
    });
    apply_mac_appearance(win, theme);
}

/// Re-mask + recompute the shadow once the WebView has attached/painted (and after resizes).
#[cfg(target_os = "macos")]
fn schedule_mac_glass_reshape(app: &tauri::AppHandle, label: &'static str) {
    let h = app.clone();
    std::thread::spawn(move || {
        for delay in [120_u64, 480] {
            std::thread::sleep(Duration::from_millis(delay));
            let h2 = h.clone();
            let _ = h.run_on_main_thread(move || {
                if let Some(w) = h2.get_webview_window(label) {
                    with_ns_window(&w, |ns_win| apply_mac_glass_shape(ns_win, GLASS_RADIUS));
                }
            });
        }
    });
}

/// Animated resize keeping the window's top-center fixed and inside the current screen's visibleFrame.
#[cfg(target_os = "macos")]
fn mac_animate_main_frame(win: &tauri::WebviewWindow, mode: (f64, f64, f64, f64)) {
    use objc2_foundation::{NSPoint, NSRect, NSSize};
    let (w, h, min_w, min_h) = mode;
    with_ns_window(win, |ns_win| {
        let frame = ns_win.frame();
        let top = frame.origin.y + frame.size.height;
        let center_x = frame.origin.x + frame.size.width / 2.0;
        let mut x = center_x - w / 2.0;
        let mut y = top - h;
        if let Some(screen) = ns_win.screen() {
            let vf = screen.visibleFrame();
            let max_x = vf.origin.x + vf.size.width - w;
            let max_y = vf.origin.y + vf.size.height - h;
            x = x.min(max_x).max(vf.origin.x);
            y = y.min(max_y).max(vf.origin.y);
        }
        let growing = w > frame.size.width || h > frame.size.height;
        // Never let a stale minimum fight the shrink; when growing apply the new minimum afterwards.
        if !growing {
            ns_win.setContentMinSize(NSSize::new(min_w, min_h));
        } else {
            ns_win.setContentMinSize(NSSize::new(min_w.min(frame.size.width), min_h.min(frame.size.height)));
        }
        let rect = NSRect::new(NSPoint::new(x.round(), y.round()), NSSize::new(w, h));
        ns_win.setFrame_display_animate(rect, true, true);
        ns_win.setContentMinSize(NSSize::new(min_w, min_h));
        hide_mac_traffic_lights(ns_win);
    });
}

// ───────────────────────────── Windows native glass ─────────────────────────────

#[cfg(target_os = "windows")]
fn win_round_corners(win: &tauri::WebviewWindow) {
    use windows_sys::Win32::Graphics::Dwm::DwmSetWindowAttribute;
    const DWMWA_WINDOW_CORNER_PREFERENCE: i32 = 33;
    const DWMWCP_ROUND: i32 = 2;
    if let Ok(hwnd) = win.hwnd() {
        let pref: i32 = DWMWCP_ROUND;
        unsafe {
            // Ignored (returns an error HRESULT) before Windows 11 — harmless.
            let _ = DwmSetWindowAttribute(
                hwnd.0 as _,
                DWMWA_WINDOW_CORNER_PREFERENCE as _,
                &pref as *const i32 as *const std::ffi::c_void,
                std::mem::size_of::<i32>() as u32,
            );
        }
    }
}

#[cfg(target_os = "windows")]
fn win_is_dark(win: &tauri::WebviewWindow, theme: &str) -> bool {
    match theme {
        "dark" => true,
        "light" => false,
        _ => win.theme().map(|t| t == tauri::Theme::Dark).unwrap_or(true),
    }
}

/// Mica on the main window (Win11), Acrylic on floating panels, Blur as last resort (Win10).
#[cfg(target_os = "windows")]
fn win_apply_backdrop(win: &tauri::WebviewWindow, prefer_mica: bool, theme: &str) {
    let dark = win_is_dark(win, theme);
    let tint: (u8, u8, u8, u8) = if dark { (7, 11, 14, 150) } else { (248, 247, 244, 150) };
    let _ = window_vibrancy::clear_mica(win);
    let _ = window_vibrancy::clear_acrylic(win);
    let _ = window_vibrancy::clear_blur(win);
    if prefer_mica && window_vibrancy::apply_mica(win, Some(dark)).is_ok() {
        return;
    }
    if window_vibrancy::apply_acrylic(win, Some(tint)).is_err() {
        let _ = window_vibrancy::apply_blur(win, Some(tint));
    }
}

/// Applies theme + native material to one of our glass windows on any platform.
fn apply_window_theme(win: &tauri::WebviewWindow, theme: &str) {
    #[cfg(target_os = "macos")]
    {
        let w = win.clone();
        let t = theme.to_string();
        let _ = win.run_on_main_thread(move || apply_mac_appearance(&w, &t));
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = win.set_theme(tauri_theme(theme));
    }
    #[cfg(target_os = "windows")]
    {
        win_apply_backdrop(win, win.label() == "main", theme);
    }
}

// ───────────────────────────── Notch activity tray ─────────────────────────────

const NOTCH_TRAY_MAX_EXTRA: f64 = 220.0;
const NOTCH_TRAY_MIN_W: f64 = 344.0;

/// Collapsed notch/pill frame + the anchor the activity tray grows from.
/// macOS: anchor = (notch center x, screen top y in Cocoa coords) → tray grows DOWN under the notch.
/// Windows/Linux: anchor = (pill right edge, pill bottom edge) in logical px → tray grows UP.
#[derive(Clone, Copy, Debug)]
struct NotchGeometry {
    base_w: f64,
    base_h: f64,
    anchor_x: f64,
    anchor_y: f64,
    bounds_x: f64,
    bounds_w: f64,
    extra: f64,
}

impl NotchGeometry {
    fn frame_size(&self) -> (f64, f64) {
        if self.extra > 1.0 {
            (self.base_w.max(NOTCH_TRAY_MIN_W), self.base_h + self.extra.clamp(0.0, NOTCH_TRAY_MAX_EXTRA))
        } else {
            (self.base_w, self.base_h)
        }
    }
}

fn store_notch_geometry(app: &tauri::AppHandle, g: NotchGeometry) {
    if let Ok(mut slot) = app.state::<ProcessGuard>().notch_geometry.lock() {
        *slot = Some(g);
    }
}

fn load_notch_geometry(app: &tauri::AppHandle) -> Option<NotchGeometry> {
    app.state::<ProcessGuard>().notch_geometry.lock().ok().and_then(|g| *g)
}

/// macOS: must run on the main thread.
fn apply_notch_frame(win: &tauri::WebviewWindow, g: &NotchGeometry) {
    let (w, h) = g.frame_size();
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::{NSColor, NSStatusWindowLevel};
        use objc2_foundation::{NSPoint, NSRect, NSSize};
        with_ns_window(win, |ns_win| {
            let max_x = g.bounds_x + g.bounds_w - w;
            let x = (g.anchor_x - w / 2.0).min(max_x).max(g.bounds_x).round();
            // Top stays glued to the screen edge; collapsed == exactly bar_h so nothing below is blocked
            let y = (g.anchor_y - h).round();
            ns_win.setLevel(NSStatusWindowLevel + 3);
            ns_win.setOpaque(false);
            ns_win.setBackgroundColor(Some(&NSColor::clearColor()));
            ns_win.setHasShadow(false);
            ns_win.setFrame_display(NSRect::new(NSPoint::new(x, y), NSSize::new(w, h)), true);
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let x = (g.anchor_x - w).min(g.bounds_x + g.bounds_w - w).max(g.bounds_x);
        let y = (g.anchor_y - h).max(0.0);
        let _ = win.set_size(LogicalSize::new(w, h));
        let _ = win.set_position(LogicalPosition::new(x, y));
    }
}

/// Collapse the tray natively (e.g. when the PiP opens right where the tray would be).
fn collapse_notch_tray(app: &tauri::AppHandle) {
    let Some(mut g) = load_notch_geometry(app) else { return };
    if g.extra <= 1.0 {
        return;
    }
    g.extra = 0.0;
    store_notch_geometry(app, g);
    let h = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(w) = h.get_webview_window("notch") {
            apply_notch_frame(&w, &g);
        }
    });
}

fn emit_pip_visibility(app: &tauri::AppHandle, open: bool) {
    use tauri::Emitter;
    let _ = app.emit("pip-visibility", open);
}

#[cfg(target_os = "macos")]
#[derive(Clone, Copy)]
struct MacNotchMetrics {
    has_notch: bool,
    screen_x: f64,
    screen_w: f64,
    screen_max_y: f64,
    notch_w: f64,
    bar_h: f64,
    center_x: f64,
}

#[cfg(target_os = "macos")]
fn detect_mac_notch_metrics() -> Option<MacNotchMetrics> {
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSScreen;

    let mtm = MainThreadMarker::new()?;
    let screens = NSScreen::screens(mtm);
    let mut chosen = NSScreen::mainScreen(mtm);
    for screen in screens.iter() {
        if screen.safeAreaInsets().top > 0.0 {
            chosen = Some(screen);
            break;
        }
    }
    let screen = chosen?;
    let frame = screen.frame();
    let visible = screen.visibleFrame();
    let insets = screen.safeAreaInsets();
    let screen_max_y = frame.origin.y + frame.size.height;
    let visible_max_y = visible.origin.y + visible.size.height;
    let menu_bar_h = (screen_max_y - visible_max_y).max(insets.top);

    let has_notch = insets.top > 0.0;
    let mut notch_w = 0.0_f64;
    let mut center_x = frame.origin.x + frame.size.width / 2.0;

    if has_notch {
        let left = screen.auxiliaryTopLeftArea();
        let right = screen.auxiliaryTopRightArea();
        let left_end = left.origin.x + left.size.width;
        let right_start = right.origin.x;
        if right_start > left_end + 40.0 {
            notch_w = (right_start - left_end).round();
            center_x = (left_end + right_start) / 2.0;
        } else {
            notch_w = 180.0;
        }
    }

    let bar_h = if has_notch {
        menu_bar_h.clamp(28.0, 40.0).round()
    } else {
        menu_bar_h.clamp(26.0, 32.0).round()
    };

    Some(MacNotchMetrics {
        has_notch,
        screen_x: frame.origin.x,
        screen_w: frame.size.width,
        screen_max_y,
        notch_w,
        bar_h,
        center_x,
    })
}

#[cfg(target_os = "macos")]
fn configure_mac_notch_window(win: &tauri::WebviewWindow, m: &MacNotchMetrics, total_w: f64, total_h: f64) {
    use objc2_app_kit::{NSColor, NSStatusWindowLevel, NSWindow, NSWindowCollectionBehavior};
    use objc2_foundation::{NSPoint, NSRect, NSSize};

    let Ok(ns_ptr) = win.ns_window() else { return };
    if ns_ptr.is_null() {
        return;
    }
    unsafe {
        let ns_win = &*(ns_ptr as *const NSWindow);
        // Sit above the macOS menu bar (NSStatusWindowLevel + 3 = 28) so AppKit never clamps below menu bar
        ns_win.setLevel(NSStatusWindowLevel + 3);
        ns_win.setOpaque(false);
        ns_win.setBackgroundColor(Some(&NSColor::clearColor()));
        ns_win.setHasShadow(false);
        ns_win.setCollectionBehavior(
            NSWindowCollectionBehavior::CanJoinAllSpaces
                | NSWindowCollectionBehavior::Stationary
                | NSWindowCollectionBehavior::IgnoresCycle
                | NSWindowCollectionBehavior::FullScreenAuxiliary,
        );
        let x = (m.center_x - total_w / 2.0).max(m.screen_x).round();
        let y = (m.screen_max_y - total_h).round();
        let rect = NSRect::new(NSPoint::new(x, y), NSSize::new(total_w, total_h));
        ns_win.setFrame_display(rect, true);
        ns_win.orderFrontRegardless();
    }
}

fn ensure_notch_window(app: &tauri::AppHandle) {
    if app.get_webview_window("notch").is_some() {
        return;
    }

    #[cfg(target_os = "macos")]
    {
        let m = detect_mac_notch_metrics().unwrap_or(MacNotchMetrics {
            has_notch: false,
            screen_x: 0.0,
            screen_w: 1440.0,
            screen_max_y: 900.0,
            notch_w: 0.0,
            bar_h: 30.0,
            center_x: 720.0,
        });

        let (width, height, url) = if m.has_notch {
            let wing_w = 64.0_f64;
            let ear_w = 10.0_f64;
            let total_w = m.notch_w + wing_w * 2.0 + ear_w * 2.0;
            let total_h = m.bar_h;
            let u = format!(
                "{}/notch.html?mode=mac-notch&notchW={}&wingW={}&earW={}&barH={}",
                base_url(app),
                m.notch_w as i32,
                wing_w as i32,
                ear_w as i32,
                total_h as i32
            );
            (total_w, total_h, u)
        } else {
            let total_w = 204.0_f64;
            let total_h = m.bar_h;
            let u = format!(
                "{}/notch.html?mode=mac-island&barH={}",
                base_url(app),
                total_h as i32
            );
            (total_w, total_h, u)
        };

        let Ok(parsed) = url.parse() else { return };
        store_notch_geometry(
            app,
            NotchGeometry {
                base_w: width,
                base_h: height,
                anchor_x: m.center_x,
                anchor_y: m.screen_max_y,
                bounds_x: m.screen_x,
                bounds_w: m.screen_w,
                extra: 0.0,
            },
        );
        if let Ok(win) = WebviewWindowBuilder::new(app, "notch", WebviewUrl::External(parsed))
            .title("Jarvis")
            .inner_size(width, height)
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .visible_on_all_workspaces(true)
            .skip_taskbar(true)
            .resizable(false)
            .focused(false)
            .shadow(false)
            .build()
        {
            configure_mac_notch_window(&win, &m, width, height);
            // Re-apply frame once after WebView attaches so macOS never clamps it back below the menu bar
            let h = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(250));
                let h2 = h.clone();
                let _ = h.run_on_main_thread(move || {
                    if let Some(w) = h2.get_webview_window("notch") {
                        configure_mac_notch_window(&w, &m, width, height);
                        // Never undo an activity tray that already expanded during these 250ms
                        if let Some(g) = load_notch_geometry(&h2) {
                            if g.extra > 1.0 {
                                apply_notch_frame(&w, &g);
                            }
                        }
                    }
                });
            });
        }
        return;
    }

    #[cfg(not(target_os = "macos"))]
    {
        let url = format!("{}/notch.html?mode=win-pill", base_url(app));
        let Ok(parsed) = url.parse() else { return };

        let mut x = 520.0_f64;
        let mut y = 600.0_f64;
        let width = 240.0_f64;
        let height = 40.0_f64;
        let mut sw = x + width + 16.0;

        if let Ok(Some(monitor)) = app.primary_monitor() {
            let scale = monitor.scale_factor();
            sw = monitor.size().width as f64 / scale;
            let sh = monitor.size().height as f64 / scale;
            x = (sw - width - 16.0).max(0.0);
            y = (sh - height - 58.0).max(0.0);
        }
        // Pill is anchored by its bottom-right corner; the activity tray grows UP from it
        store_notch_geometry(
            app,
            NotchGeometry {
                base_w: width,
                base_h: height,
                anchor_x: x + width,
                anchor_y: y + height,
                bounds_x: 0.0,
                bounds_w: sw,
                extra: 0.0,
            },
        );

        if let Ok(win) = WebviewWindowBuilder::new(app, "notch", WebviewUrl::External(parsed))
            .title("Jarvis")
            .inner_size(width, height)
            .position(x, y)
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .visible_on_all_workspaces(true)
            .skip_taskbar(true)
            .resizable(false)
            .focused(false)
            .shadow(false)
            .build()
        {
            let _ = win.set_position(LogicalPosition::new(x, y));
        }
    }
}

fn ensure_pip_window(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    if let Some(existing) = app.get_webview_window("pip") {
        return Some(existing);
    }
    let url = format!("{}/pip.html", base_url(app));
    let parsed = url.parse().ok()?;
    let (width, height) = PIP_SIZE;
    let mut x = 500.0_f64;
    let mut y = 40.0_f64;
    let theme = current_theme(app);

    #[cfg(target_os = "macos")]
    {
        if let Some(m) = detect_mac_notch_metrics() {
            // Centered right under the hardware notch / menu bar
            x = (m.center_x - width / 2.0).max(m.screen_x + 12.0).round();
            y = (m.bar_h + 8.0).round();
        } else if let Ok(Some(monitor)) = app.primary_monitor() {
            let scale = monitor.scale_factor();
            let sw = monitor.size().width as f64 / scale;
            x = ((sw - width) / 2.0).max(16.0);
            y = 38.0;
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        if let Ok(Some(monitor)) = app.primary_monitor() {
            let scale = monitor.scale_factor();
            let sw = monitor.size().width as f64 / scale;
            let sh = monitor.size().height as f64 / scale;
            x = (sw - width - 20.0).max(16.0);
            y = (sh - height - 110.0).max(16.0);
        }
    }

    let builder = WebviewWindowBuilder::new(app, "pip", WebviewUrl::External(parsed))
        .title("Tela do Jarvis")
        .inner_size(width, height)
        .min_inner_size(PIP_MIN_SIZE.0, PIP_MIN_SIZE.1)
        .position(x, y)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .skip_taskbar(true)
        .resizable(true)
        .focused(false)
        .theme(tauri_theme(&theme));
    // Windows: the DWM frame shadow is what draws the square outline behind a CSS-rounded window
    #[cfg(target_os = "windows")]
    let builder = builder.shadow(false);

    let win = builder.build().ok()?;
    // The PiP sits right under the notch: never leave the activity tray expanded on top of it
    collapse_notch_tray(app);
    emit_pip_visibility(app, true);

    #[cfg(target_os = "macos")]
    {
        let w = win.clone();
        let t = theme.clone();
        let _ = app.run_on_main_thread(move || {
            use objc2_app_kit::NSFloatingWindowLevel;
            configure_mac_glass_panel(&w, NSFloatingWindowLevel, &t);
        });
        schedule_mac_glass_reshape(app, "pip");
    }
    #[cfg(target_os = "windows")]
    {
        win_round_corners(&win);
        win_apply_backdrop(&win, false, &theme);
    }
    Some(win)
}

#[tauri::command]
fn show_main_window(app: tauri::AppHandle) {
    // Always close Tela do Jarvis (PiP) when opening the main settings panel so it never lingers on top.
    if let Some(pip) = app.get_webview_window("pip") {
        let _ = pip.close();
    }
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

#[tauri::command]
async fn show_pip_window(app: tauri::AppHandle) {
    if let Some(win) = ensure_pip_window(&app) {
        let _ = win.show();
    }
}

#[tauri::command]
fn hide_pip_window(app: tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("pip") {
        // Destroy lazy PiP WebView on hide to return RAM to 0 MB and stop capture stream (GAP-18)
        let _ = win.close();
    }
}

#[tauri::command]
async fn toggle_pip_window(app: tauri::AppHandle) {
    toggle_pip_window_sync(&app);
}

fn toggle_pip_window_sync(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("pip") {
        let _ = win.close();
    } else if let Some(win) = ensure_pip_window(app) {
        let _ = win.show();
    }
}

#[tauri::command]
async fn open_drag_guide(app: tauri::AppHandle, kind: Option<String>) {
    let k = kind.unwrap_or_else(|| "accessibility".to_string());
    if let Some(existing) = app.get_webview_window("drag-guide") {
        let _ = existing.close();
    }
    let url = format!("{}/drag-guide.html?kind={}", base_url(&app), k);
    let Ok(parsed) = url.parse() else { return };

    let width = 440.0_f64;
    let height = 164.0_f64;
    let mut x = 220.0_f64;
    let mut y = 660.0_f64;
    if let Ok(Some(monitor)) = app.primary_monitor() {
        let scale = monitor.scale_factor();
        let sw = monitor.size().width as f64 / scale;
        let sh = monitor.size().height as f64 / scale;
        // Position cleanly at the bottom right underneath System Settings so the user drags UP into the list
        x = ((sw - width) / 2.0).max(24.0);
        y = (sh - height - 44.0).max(120.0);
    }

    let theme = current_theme(&app);
    let builder = WebviewWindowBuilder::new(&app, "drag-guide", WebviewUrl::External(parsed))
        .title("Arraste o Jarvis para as Permissões")
        .inner_size(width, height)
        .position(x, y)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .skip_taskbar(true)
        .resizable(false)
        .focused(false)
        .theme(tauri_theme(&theme));
    #[cfg(target_os = "windows")]
    let builder = builder.shadow(false);

    if let Ok(win) = builder.build() {
        #[cfg(target_os = "macos")]
        {
            let win_mac = win.clone();
            let t = theme.clone();
            let _ = app.run_on_main_thread(move || {
                use objc2_app_kit::NSStatusWindowLevel;
                configure_mac_glass_panel(&win_mac, NSStatusWindowLevel + 1, &t);
                with_ns_window(&win_mac, |ns_win| ns_win.orderFrontRegardless());
            });
            schedule_mac_glass_reshape(&app, "drag-guide");
        }
        #[cfg(target_os = "windows")]
        {
            win_round_corners(&win);
            win_apply_backdrop(&win, false, &theme);
        }
        let _ = win.show();
    }
}

#[tauri::command]
fn hide_drag_guide(app: tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("drag-guide") {
        let _ = win.close();
    }
}

fn resolve_app_bundle_path() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let mut cur = exe.as_path();
    for _ in 0..6 {
        if cur.extension().and_then(|e| e.to_str()).map(|s| s.eq_ignore_ascii_case("app")) == Some(true) {
            return Some(cur.to_path_buf());
        }
        cur = cur.parent()?;
    }
    Some(exe)
}

#[tauri::command]
fn start_app_drag(app: tauri::AppHandle) -> Result<bool, String> {
    let target = resolve_app_bundle_path().ok_or_else(|| "Caminho do app não encontrado".to_string())?;
    let icon_path = app
        .path()
        .resource_dir()
        .ok()
        .map(|d| d.join("runtime/panel/assets/drag-icon-64.png"))
        .filter(|p| p.exists())
        .or_else(|| {
            std::env::current_exe()
                .ok()
                .and_then(|e| e.parent().map(|p| p.join("runtime/panel/assets/drag-icon-64.png")))
                .filter(|p| p.exists())
        })
        .unwrap_or_else(|| target.clone());

    let window = app
        .get_webview_window("drag-guide")
        .or_else(|| app.get_webview_window("main"))
        .ok_or_else(|| "Janela ativa não encontrada".to_string())?;

    let win_clone = window.as_ref().window();
    app.run_on_main_thread(move || {
        let item = drag::DragItem::Files(vec![target]);
        let image = drag::Image::File(icon_path);
        let options = drag::Options {
            skip_animatation_on_cancel_or_failure: false,
            mode: drag::DragMode::Copy,
        };
        let _ = drag::start_drag(&win_clone, item, image, |_, _| {}, options);
    })
    .map_err(|e| format!("Falha ao iniciar arraste nativo: {e}"))?;
    Ok(true)
}

#[tauri::command]
fn move_to_applications() -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        let bundle = resolve_app_bundle_path().ok_or_else(|| "Bundle .app não encontrado".to_string())?;
        if bundle.extension().and_then(|e| e.to_str()) != Some("app") {
            return Ok("Executando fora de um pacote .app (modo desenvolvimento).".to_string());
        }
        let dest = PathBuf::from("/Applications/Jarvis.app");
        let status = Command::new("/usr/bin/ditto")
            .arg(&bundle)
            .arg(&dest)
            .status()
            .map_err(|e| e.to_string())?;
        if status.success() {
            let _ = Command::new("open").arg("-n").arg(&dest).spawn();
            std::thread::spawn(|| {
                std::thread::sleep(Duration::from_millis(400));
                std::process::exit(0);
            });
            return Ok("Movido para /Applications/Jarvis.app! Reiniciando...".to_string());
        }
        return Err("Arraste o Jarvis para a pasta Aplicativos manualmente.".to_string());
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok("Não necessário neste sistema.".to_string())
    }
}

#[tauri::command]
fn allow_desktop_foreground(state: State<'_, ProcessGuard>) -> bool {
    #[cfg(target_os = "windows")]
    {
        if let Ok(guard) = state.desktop_helper_pid.lock() {
            if let Some(pid) = *guard {
                unsafe {
                    return windows_sys::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow(pid) != 0;
                }
            }
        }
    }
    let _ = state;
    true
}

#[tauri::command]
fn get_platform_chrome() -> serde_json::Value {
    let platform = if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    };
    serde_json::json!({
        "platform": platform,
        "nativeTrafficLights": false,
        "vibrancy": cfg!(any(target_os = "macos", target_os = "windows")),
    })
}

#[tauri::command]
fn set_window_mode(app: tauri::AppHandle, mode: String) -> Result<serde_json::Value, String> {
    let dims = match mode.as_str() {
        "compact" => MAIN_MODE_COMPACT,
        "setup" => MAIN_MODE_SETUP,
        other => return Err(format!("Modo de janela inválido: {other}")),
    };
    let win = app
        .get_webview_window("main")
        .ok_or_else(|| "Janela principal não encontrada".to_string())?;
    if win.is_fullscreen().unwrap_or(false) {
        let _ = win.set_fullscreen(false);
    }
    if win.is_maximized().unwrap_or(false) {
        let _ = win.unmaximize();
    }

    #[cfg(target_os = "macos")]
    {
        let w = win.clone();
        app.run_on_main_thread(move || mac_animate_main_frame(&w, dims))
            .map_err(|e| e.to_string())?;
    }

    #[cfg(not(target_os = "macos"))]
    {
        let (w, h, min_w, min_h) = dims;
        let scale = win.scale_factor().unwrap_or(1.0);
        let old_pos = win.outer_position().ok();
        let old_size = win.outer_size().ok();
        let (cur_w, cur_h) = old_size
            .map(|s| (s.width as f64 / scale, s.height as f64 / scale))
            .unwrap_or((w, h));
        let _ = win.set_min_size(Some(LogicalSize::new(min_w.min(cur_w), min_h.min(cur_h))));
        let _ = win.set_size(LogicalSize::new(w, h));
        let _ = win.set_min_size(Some(LogicalSize::new(min_w, min_h)));
        if let (Some(pos), Some(size)) = (old_pos, old_size) {
            // Keep top-center fixed, clamped inside the monitor
            let center_x = (pos.x as f64 + size.width as f64 / 2.0) / scale;
            let mut x = center_x - w / 2.0;
            let mut y = pos.y as f64 / scale;
            if let Ok(Some(m)) = win.current_monitor() {
                let ms = m.scale_factor();
                let mx = m.position().x as f64 / ms;
                let my = m.position().y as f64 / ms;
                let mw = m.size().width as f64 / ms;
                let mh = m.size().height as f64 / ms;
                x = x.min(mx + mw - w).max(mx);
                y = y.min(my + mh - h - 48.0).max(my);
            }
            let _ = win.set_position(LogicalPosition::new(x.round(), y.round()));
        }
    }

    Ok(serde_json::json!({ "mode": mode, "width": dims.0, "height": dims.1 }))
}

#[tauri::command]
fn set_window_theme(app: tauri::AppHandle, theme: String) -> Result<String, String> {
    let t = match theme.as_str() {
        "dark" | "light" | "system" => theme.clone(),
        other => return Err(format!("Tema inválido: {other}")),
    };
    if let Ok(mut slot) = app.state::<ProcessGuard>().window_theme.lock() {
        *slot = t.clone();
    }
    for label in ["main", "pip", "drag-guide"] {
        if let Some(win) = app.get_webview_window(label) {
            apply_window_theme(&win, &t);
        }
    }
    Ok(t)
}

#[tauri::command]
fn window_minimize(app: tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.minimize();
    }
}

#[tauri::command]
fn window_toggle_maximize(app: tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        if win.is_maximized().unwrap_or(false) {
            let _ = win.unmaximize();
        } else {
            let _ = win.maximize();
        }
    }
}

/// Same semantics as the native close button: hide to Notch / Tray, keep MCP + PC control alive.
#[tauri::command]
fn window_close(app: tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
    }
}

/// Dynamic-Island activity tray under the notch (macOS) / above the pill (Windows).
/// `extra_height <= 1` collapses back to the exact notch/pill frame (never blocks clicks below it).
#[tauri::command]
fn set_notch_tray_height(app: tauri::AppHandle, extra_height: f64) -> Result<serde_json::Value, String> {
    let mut g = load_notch_geometry(&app).ok_or_else(|| "Notch ainda não foi criado".to_string())?;
    let extra = if extra_height.is_finite() && extra_height > 1.0 {
        extra_height.clamp(0.0, NOTCH_TRAY_MAX_EXTRA)
    } else {
        0.0
    };
    g.extra = extra;
    store_notch_geometry(&app, g);
    let (w, h) = g.frame_size();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        if let Some(win) = handle.get_webview_window("notch") {
            apply_notch_frame(&win, &g);
        }
    })
    .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "expanded": extra > 1.0, "width": w, "height": h }))
}

#[tauri::command]
fn is_pip_open(app: tauri::AppHandle) -> bool {
    app.get_webview_window("pip").is_some()
}

fn trigger_panic_http(port: u16, token: String) {
    post_gateway_http(port, token, "/api/panic", "{}".to_string());
}

fn post_gateway_http(port: u16, token: String, path: &'static str, body: String) {
    std::thread::spawn(move || {
        if let Ok(mut stream) = TcpStream::connect_timeout(
            &format!("127.0.0.1:{port}").parse().unwrap(),
            Duration::from_millis(600),
        ) {
            use std::io::Write;
            let req = format!(
                "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(req.as_bytes());
        }
    });
}

const MOD_BIT_SHIFT: u8 = 1 << 0;
const MOD_BIT_CTRL: u8 = 1 << 1;
const MOD_BIT_ALT: u8 = 1 << 2;
const MOD_BIT_SUPER: u8 = 1 << 3;
const MOD_BIT_FN: u8 = 1 << 4;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ModifierShortcutSpec {
    /// Exact macOS virtual keycode when a single left/right modifier is targeted
    /// (LeftOption=58, RightOption=61, LeftControl=59, RightControl=62,
    /// LeftCommand=55, RightCommand=54, LeftShift=56, RightShift=60, Fn=63).
    exact_keycode: Option<u16>,
    /// Bitmask of required MOD_BIT_* flags.
    required_mods: u8,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum ParsedSttShortcut {
    Standard(Shortcut),
    ModifierOnly(ModifierShortcutSpec),
}

fn parse_stt_shortcut(spec: &str) -> Option<ParsedSttShortcut> {
    let mut mods = Modifiers::empty();
    let mut mod_bits: u8 = 0;
    let mut exact_kc: Option<u16> = None;
    let mut mod_tokens: usize = 0;
    let mut key_code: Option<Code> = None;

    for raw_part in spec.split('+') {
        let part = raw_part.trim();
        if part.is_empty() {
            continue;
        }
        match part.to_ascii_lowercase().as_str() {
            "alt" | "option" | "opt" => {
                mods |= Modifiers::ALT;
                mod_bits |= MOD_BIT_ALT;
                mod_tokens += 1;
            }
            "leftalt" | "altleft" | "leftoption" | "optionleft" => {
                mods |= Modifiers::ALT;
                mod_bits |= MOD_BIT_ALT;
                exact_kc = Some(58);
                mod_tokens += 1;
            }
            "rightalt" | "altright" | "rightoption" | "optionright" => {
                mods |= Modifiers::ALT;
                mod_bits |= MOD_BIT_ALT;
                exact_kc = Some(61);
                mod_tokens += 1;
            }
            "ctrl" | "control" => {
                mods |= Modifiers::CONTROL;
                mod_bits |= MOD_BIT_CTRL;
                mod_tokens += 1;
            }
            "leftctrl" | "ctrlleft" | "leftcontrol" | "controlleft" => {
                mods |= Modifiers::CONTROL;
                mod_bits |= MOD_BIT_CTRL;
                exact_kc = Some(59);
                mod_tokens += 1;
            }
            "rightctrl" | "ctrlright" | "rightcontrol" | "controlright" => {
                mods |= Modifiers::CONTROL;
                mod_bits |= MOD_BIT_CTRL;
                exact_kc = Some(62);
                mod_tokens += 1;
            }
            "shift" => {
                mods |= Modifiers::SHIFT;
                mod_bits |= MOD_BIT_SHIFT;
                mod_tokens += 1;
            }
            "leftshift" | "shiftleft" => {
                mods |= Modifiers::SHIFT;
                mod_bits |= MOD_BIT_SHIFT;
                exact_kc = Some(56);
                mod_tokens += 1;
            }
            "rightshift" | "shiftright" => {
                mods |= Modifiers::SHIFT;
                mod_bits |= MOD_BIT_SHIFT;
                exact_kc = Some(60);
                mod_tokens += 1;
            }
            "super" | "cmd" | "command" | "meta" | "win" => {
                mods |= Modifiers::SUPER;
                mod_bits |= MOD_BIT_SUPER;
                mod_tokens += 1;
            }
            "leftsuper" | "leftcmd" | "leftcommand" | "metaleft" | "superleft" => {
                mods |= Modifiers::SUPER;
                mod_bits |= MOD_BIT_SUPER;
                exact_kc = Some(55);
                mod_tokens += 1;
            }
            "rightsuper" | "rightcmd" | "rightcommand" | "metaright" | "superright" => {
                mods |= Modifiers::SUPER;
                mod_bits |= MOD_BIT_SUPER;
                exact_kc = Some(54);
                mod_tokens += 1;
            }
            "fn" | "globe" | "function" => {
                mod_bits |= MOD_BIT_FN;
                exact_kc = Some(63);
                mod_tokens += 1;
            }
            "space" => key_code = Some(Code::Space),
            "enter" | "return" => key_code = Some(Code::Enter),
            "tab" => key_code = Some(Code::Tab),
            "backspace" => key_code = Some(Code::Backspace),
            "delete" => key_code = Some(Code::Delete),
            "escape" | "esc" => key_code = Some(Code::Escape),
            "backquote" | "`" => key_code = Some(Code::Backquote),
            "minus" | "-" => key_code = Some(Code::Minus),
            "equal" | "=" => key_code = Some(Code::Equal),
            "slash" | "/" => key_code = Some(Code::Slash),
            "backslash" | "\\" => key_code = Some(Code::Backslash),
            "quote" | "'" => key_code = Some(Code::Quote),
            "period" | "." => key_code = Some(Code::Period),
            "comma" | "," => key_code = Some(Code::Comma),
            "semicolon" | ";" => key_code = Some(Code::Semicolon),
            "bracketleft" | "[" => key_code = Some(Code::BracketLeft),
            "bracketright" | "]" => key_code = Some(Code::BracketRight),
            "arrowup" | "up" => key_code = Some(Code::ArrowUp),
            "arrowdown" | "down" => key_code = Some(Code::ArrowDown),
            "arrowleft" | "left" => key_code = Some(Code::ArrowLeft),
            "arrowright" | "right" => key_code = Some(Code::ArrowRight),
            "f1" => key_code = Some(Code::F1),
            "f2" => key_code = Some(Code::F2),
            "f3" => key_code = Some(Code::F3),
            "f4" => key_code = Some(Code::F4),
            "f5" => key_code = Some(Code::F5),
            "f6" => key_code = Some(Code::F6),
            "f7" => key_code = Some(Code::F7),
            "f8" => key_code = Some(Code::F8),
            "f9" => key_code = Some(Code::F9),
            "f10" => key_code = Some(Code::F10),
            "f11" => key_code = Some(Code::F11),
            "f12" => key_code = Some(Code::F12),
            "f13" => key_code = Some(Code::F13),
            "f14" => key_code = Some(Code::F14),
            "f15" => key_code = Some(Code::F15),
            "f16" => key_code = Some(Code::F16),
            "f17" => key_code = Some(Code::F17),
            "f18" => key_code = Some(Code::F18),
            "f19" => key_code = Some(Code::F19),
            "f20" => key_code = Some(Code::F20),
            s => {
                let up = s.trim_start_matches("key").trim_start_matches("digit").to_ascii_uppercase();
                key_code = match up.as_str() {
                    "A" => Some(Code::KeyA),
                    "B" => Some(Code::KeyB),
                    "C" => Some(Code::KeyC),
                    "D" => Some(Code::KeyD),
                    "E" => Some(Code::KeyE),
                    "F" => Some(Code::KeyF),
                    "G" => Some(Code::KeyG),
                    "H" => Some(Code::KeyH),
                    "I" => Some(Code::KeyI),
                    "J" => Some(Code::KeyJ),
                    "K" => Some(Code::KeyK),
                    "L" => Some(Code::KeyL),
                    "M" => Some(Code::KeyM),
                    "N" => Some(Code::KeyN),
                    "O" => Some(Code::KeyO),
                    "P" => Some(Code::KeyP),
                    "Q" => Some(Code::KeyQ),
                    "R" => Some(Code::KeyR),
                    "S" => Some(Code::KeyS),
                    "T" => Some(Code::KeyT),
                    "U" => Some(Code::KeyU),
                    "V" => Some(Code::KeyV),
                    "W" => Some(Code::KeyW),
                    "X" => Some(Code::KeyX),
                    "Y" => Some(Code::KeyY),
                    "Z" => Some(Code::KeyZ),
                    "0" => Some(Code::Digit0),
                    "1" => Some(Code::Digit1),
                    "2" => Some(Code::Digit2),
                    "3" => Some(Code::Digit3),
                    "4" => Some(Code::Digit4),
                    "5" => Some(Code::Digit5),
                    "6" => Some(Code::Digit6),
                    "7" => Some(Code::Digit7),
                    "8" => Some(Code::Digit8),
                    "9" => Some(Code::Digit9),
                    _ => return None,
                };
            }
        }
    }

    if let Some(code) = key_code {
        let mods_opt = if mods.is_empty() { None } else { Some(mods) };
        return Some(ParsedSttShortcut::Standard(Shortcut::new(mods_opt, code)));
    }

    if mod_bits != 0 {
        // Only preserve exact_keycode when a single side-specific modifier token was provided.
        let exact = if mod_tokens == 1 { exact_kc } else { None };
        return Some(ParsedSttShortcut::ModifierOnly(ModifierShortcutSpec {
            exact_keycode: exact,
            required_mods: mod_bits,
        }));
    }

    None
}

#[cfg(target_os = "macos")]
#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventSourceKeyState(state_id: i32, key: u16) -> bool;
    fn CGEventSourceFlagsState(state_id: i32) -> u64;
}

#[cfg(target_os = "macos")]
fn mac_current_mod_bits(include_fn: bool) -> u8 {
    // kCGEventSourceStateCombinedSessionState = 0
    let flags = unsafe { CGEventSourceFlagsState(0) };
    let mut bits = 0u8;
    if (flags & 0x0002_0000) != 0 {
        bits |= MOD_BIT_SHIFT;
    }
    if (flags & 0x0004_0000) != 0 {
        bits |= MOD_BIT_CTRL;
    }
    if (flags & 0x0008_0000) != 0 {
        bits |= MOD_BIT_ALT;
    }
    if (flags & 0x0010_0000) != 0 {
        bits |= MOD_BIT_SUPER;
    }
    if include_fn && ((flags & 0x0080_0000) != 0 || unsafe { CGEventSourceKeyState(0, 63) }) {
        bits |= MOD_BIT_FN;
    }
    bits
}

#[cfg(target_os = "macos")]
fn mac_any_non_modifier_key_down() -> bool {
    for kc in 0u16..128 {
        // Skip macOS modifier keycodes (54..=63: RCmd, LCmd, LShift, CapsLock, LOpt, LCtrl, RShift, ROpt, RCtrl, Fn)
        if (54..=63).contains(&kc) {
            continue;
        }
        if unsafe { CGEventSourceKeyState(0, kc) } {
            return true;
        }
    }
    false
}

#[cfg(target_os = "macos")]
fn mac_spec_matched(spec: ModifierShortcutSpec) -> bool {
    let include_fn = (spec.required_mods & MOD_BIT_FN) != 0;
    let cur_mods = mac_current_mod_bits(include_fn);
    if cur_mods != spec.required_mods {
        return false;
    }
    if let Some(kc) = spec.exact_keycode {
        return unsafe { CGEventSourceKeyState(0, kc) };
    }
    true
}

#[cfg(target_os = "macos")]
fn spawn_modifier_shortcut_monitor(spec: ModifierShortcutSpec, port: u16, token: String) -> Arc<AtomicBool> {
    let stop = Arc::new(AtomicBool::new(false));
    let stop_flag = stop.clone();
    let is_chord = spec.required_mods.count_ones() >= 2;
    let include_fn = (spec.required_mods & MOD_BIT_FN) != 0;

    std::thread::spawn(move || {
        #[derive(Clone, Copy, PartialEq, Eq)]
        enum Phase {
            Idle,
            Pending(Instant),
            Active,
            Suppressed,
        }

        let mut phase = Phase::Idle;
        while !stop_flag.load(Ordering::Relaxed) {
            let matched = mac_spec_matched(spec);
            let cur_mods = mac_current_mod_bits(include_fn);
            let other_key = mac_any_non_modifier_key_down();

            match phase {
                Phase::Idle => {
                    if matched && !other_key {
                        if is_chord {
                            phase = Phase::Active;
                            post_gateway_http(port, token.clone(), "/api/stt/shortcut", r#"{"phase":"pressed"}"#.to_string());
                        } else {
                            phase = Phase::Pending(Instant::now());
                        }
                    } else if other_key && cur_mods != 0 {
                        phase = Phase::Suppressed;
                    }
                }
                Phase::Pending(started) => {
                    if other_key || (cur_mods & !spec.required_mods) != 0 {
                        // User combined the modifier with another key (e.g. Ctrl+C / Opt+E) -> do not trigger dictation.
                        phase = Phase::Suppressed;
                    } else if !matched {
                        // Clean solo tap released quickly -> toggle dictation cleanly.
                        post_gateway_http(port, token.clone(), "/api/stt/shortcut", r#"{"phase":"pressed"}"#.to_string());
                        std::thread::sleep(Duration::from_millis(35));
                        post_gateway_http(port, token.clone(), "/api/stt/shortcut", r#"{"phase":"released"}"#.to_string());
                        phase = Phase::Idle;
                    } else if started.elapsed() >= Duration::from_millis(140) {
                        // Intentional hold -> enter active dictation (supports Push-to-Talk & Smart mode).
                        phase = Phase::Active;
                        post_gateway_http(port, token.clone(), "/api/stt/shortcut", r#"{"phase":"pressed"}"#.to_string());
                    }
                }
                Phase::Active => {
                    if !matched {
                        post_gateway_http(port, token.clone(), "/api/stt/shortcut", r#"{"phase":"released"}"#.to_string());
                        phase = Phase::Idle;
                    }
                }
                Phase::Suppressed => {
                    if cur_mods == 0 && !other_key {
                        phase = Phase::Idle;
                    }
                }
            }

            std::thread::sleep(Duration::from_millis(20));
        }
    });

    stop
}

fn load_saved_stt_shortcut_config(home_dir: &Path) -> (bool, String) {
    let cfg_path = home_dir.join("stt-config.json");
    if let Ok(raw) = fs::read_to_string(&cfg_path) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            let enabled = val.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
            let shortcut = val
                .get("shortcut")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "Alt+Space".to_string());
            return (enabled, shortcut);
        }
    }
    (true, "Alt+Space".to_string())
}

fn stop_stt_modifier_monitor(guard: &ProcessGuard) {
    if let Ok(mut stop_slot) = guard.stt_modifier_stop.lock() {
        if let Some(flag) = stop_slot.take() {
            flag.store(true, Ordering::Relaxed);
        }
    }
}

fn apply_stt_shortcut(app: &tauri::AppHandle, shortcut_str: &str, enabled: bool) -> Result<(), String> {
    let guard = app.state::<ProcessGuard>();
    stop_stt_modifier_monitor(&guard);
    if let Ok(mut slot) = guard.stt_shortcut.lock() {
        if let Some(prev) = slot.take() {
            let _ = app.global_shortcut().unregister(prev);
        }
    }
    if !enabled || shortcut_str.trim().is_empty() {
        return Ok(());
    }
    let parsed = parse_stt_shortcut(shortcut_str)
        .ok_or_else(|| format!("Atalho inválido: {shortcut_str}"))?;
    let port = guard.active_port.lock().map(|p| *p).unwrap_or(PANEL_PORT_START);
    let token = guard.gateway_token.lock().map(|t| t.clone()).unwrap_or_default();

    match parsed {
        ParsedSttShortcut::Standard(shortcut) => {
            app.global_shortcut()
                .on_shortcut(shortcut, move |_app, _sc, ev| {
                    let phase = match ev.state() {
                        ShortcutState::Pressed => "pressed",
                        ShortcutState::Released => "released",
                    };
                    post_gateway_http(
                        port,
                        token.clone(),
                        "/api/stt/shortcut",
                        format!(r#"{{"phase":"{phase}"}}"#),
                    );
                })
                .map_err(|e| format!("Não foi possível registrar atalho '{shortcut_str}': {e}"))?;

            if let Ok(mut slot) = guard.stt_shortcut.lock() {
                *slot = Some(shortcut);
            }
            Ok(())
        }
        ParsedSttShortcut::ModifierOnly(spec) => {
            #[cfg(target_os = "macos")]
            {
                let stop_flag = spawn_modifier_shortcut_monitor(spec, port, token);
                if let Ok(mut stop_slot) = guard.stt_modifier_stop.lock() {
                    *stop_slot = Some(stop_flag);
                }
                Ok(())
            }
            #[cfg(not(target_os = "macos"))]
            {
                let _ = spec;
                Err("Atalhos somente com tecla modificadora estão disponíveis no macOS. Combine com outra tecla (ex.: Alt+Space ou F5).".to_string())
            }
        }
    }
}

#[tauri::command]
fn set_stt_shortcut(app: tauri::AppHandle, shortcut: String, enabled: bool) -> Result<serde_json::Value, String> {
    apply_stt_shortcut(&app, &shortcut, enabled)?;
    Ok(serde_json::json!({ "ok": true, "shortcut": shortcut, "enabled": enabled }))
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app.clone());
        }))
        .plugin(tauri_plugin_drag::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(ProcessGuard {
            gateway: Mutex::new(None),
            desktop_helper: Mutex::new(None),
            desktop_helper_pid: Mutex::new(None),
            active_port: Mutex::new(PANEL_PORT_START),
            gateway_token: Mutex::new(String::new()),
            window_theme: Mutex::new("dark".to_string()),
            notch_geometry: Mutex::new(None),
            stt_shortcut: Mutex::new(None),
            stt_modifier_stop: Mutex::new(None),
            #[cfg(target_os = "windows")]
            job_handle: Mutex::new(create_kill_on_close_job()),
        })
        .invoke_handler(tauri::generate_handler![
            show_main_window,
            show_pip_window,
            hide_pip_window,
            toggle_pip_window,
            open_drag_guide,
            hide_drag_guide,
            start_app_drag,
            move_to_applications,
            allow_desktop_foreground,
            get_platform_chrome,
            set_window_mode,
            set_window_theme,
            window_minimize,
            window_toggle_maximize,
            window_close,
            set_notch_tray_height,
            is_pip_open,
            set_stt_shortcut,
        ])
        .setup(|app| {
            let handle = app.handle().clone();

            // Native window chrome for the main panel (frameless + glass) before anything paints
            if let Some(main_win) = app.get_webview_window("main") {
                #[cfg(target_os = "macos")]
                configure_mac_main_window(&main_win, &current_theme(&handle));
                #[cfg(target_os = "windows")]
                {
                    let _ = main_win.set_decorations(false);
                    let _ = main_win.set_shadow(true);
                    win_round_corners(&main_win);
                    win_apply_backdrop(&main_win, true, &current_theme(&handle));
                }
                #[cfg(not(any(target_os = "macos", target_os = "windows")))]
                let _ = &main_win;
            }
            let home_dir = resolve_jarvis_home();
            let token = load_or_create_gateway_token(&home_dir);
            let ipc_endpoint = compute_desktop_ipc_endpoint(&home_dir);
            let port = find_free_gateway_port();

            {
                let guard = app.state::<ProcessGuard>();
                if let Ok(mut p) = guard.active_port.lock() {
                    *p = port;
                }
                if let Ok(mut t) = guard.gateway_token.lock() {
                    *t = token.clone();
                }

                if let Some(rt) = resolve_runtime_paths(&handle) {
                    #[cfg(target_os = "windows")]
                    let job = guard.job_handle.lock().ok().and_then(|j| *j);

                    // 1. Spawn desktop-service directly as child of Jarvis.app (preserves macOS TCC Responsible Process — GAP-09)
                    if let Some(helper) = spawn_desktop_helper(
                        &rt,
                        &ipc_endpoint,
                        &token,
                        #[cfg(target_os = "windows")]
                        job,
                    ) {
                        let pid = helper.id();
                        if let Ok(mut slot) = guard.desktop_helper_pid.lock() {
                            *slot = Some(pid);
                        }
                        if let Ok(mut slot) = guard.desktop_helper.lock() {
                            *slot = Some(helper);
                        }
                    }

                    // 2. Spawn Node Gateway sharing the exact same token + IPC endpoint
                    if let Some(gw) = spawn_gateway(
                        &rt,
                        port,
                        &home_dir,
                        &ipc_endpoint,
                        &token,
                        #[cfg(target_os = "windows")]
                        job,
                    ) {
                        if let Ok(mut slot) = guard.gateway.lock() {
                            *slot = Some(gw);
                        }
                    }
                }
            }

            // Global Kill-Switch Shortcut: Cmd+Opt+Shift+Esc (macOS) / Ctrl+Alt+Shift+Esc (Windows)
            let panic_shortcut = if cfg!(target_os = "macos") {
                Shortcut::new(Some(Modifiers::SUPER | Modifiers::ALT | Modifiers::SHIFT), Code::Escape)
            } else {
                Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT | Modifiers::SHIFT), Code::Escape)
            };
            let panic_token = token.clone();
            let _ = app.global_shortcut().on_shortcut(panic_shortcut, move |_app, _shortcut, _ev| {
                trigger_panic_http(port, panic_token.clone());
            });

            // Global Local Speech-to-Text Dictation Shortcut (default: Option+Space / Alt+Space)
            let (stt_enabled, stt_shortcut_str) = load_saved_stt_shortcut_config(&home_dir);
            let _ = apply_stt_shortcut(&handle, &stt_shortcut_str, stt_enabled);

            // Once gateway is listening, immediately navigate main window (avoids any splash WebView CORS delay)
            // and spawn the native macOS Notch / Windows Jarvis Pill
            let ready_handle = handle.clone();
            std::thread::spawn(move || {
                for _ in 0..48 {
                    if TcpStream::connect_timeout(
                        &format!("127.0.0.1:{port}").parse().unwrap(),
                        Duration::from_millis(150),
                    )
                    .is_ok()
                    {
                        let h = ready_handle.clone();
                        let panel_url = format!("http://127.0.0.1:{port}/");
                        let _ = ready_handle.run_on_main_thread(move || {
                            if let Some(main_win) = h.get_webview_window("main") {
                                if let Ok(parsed) = panel_url.parse() {
                                    let _ = main_win.navigate(parsed);
                                }
                            }
                            ensure_notch_window(&h);
                        });
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(250));
                }
            });

            // Menu Bar / Windows System Tray (Left-click toggles Tela do Jarvis immediately!)
            let pip_item = MenuItem::with_id(app, "pip", "Abrir / Fechar Tela do Jarvis", true, None::<&str>)?;
            let stt_item = MenuItem::with_id(app, "stt_toggle", "Ditado por Voz (Iniciar / Parar)", true, None::<&str>)?;
            let open_item = MenuItem::with_id(app, "open", "Abrir Painel do Jarvis", true, None::<&str>)?;
            let panic_item = MenuItem::with_id(app, "panic", "Parar Tudo Agora", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Sair do Jarvis", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&pip_item, &stt_item, &open_item, &panic_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::with_id("jarvis-tray")
                .menu(&menu)
                .tooltip("Jarvis — Clique para abrir a Tela do Jarvis")
                .on_menu_event(move |app, event| match event.id().as_ref() {
                    "pip" => toggle_pip_window_sync(app),
                    "stt_toggle" => {
                        let st = app.state::<ProcessGuard>();
                        let p = st.active_port.lock().map(|v| *v).unwrap_or(PANEL_PORT_START);
                        let t = st.gateway_token.lock().map(|v| v.clone()).unwrap_or_default();
                        post_gateway_http(p, t, "/api/stt/shortcut", r#"{"phase":"pressed"}"#.to_string());
                    }
                    "open" => show_main_window(app.clone()),
                    "panic" => {
                        let st = app.state::<ProcessGuard>();
                        let p = st.active_port.lock().map(|v| *v).unwrap_or(PANEL_PORT_START);
                        let t = st.gateway_token.lock().map(|v| v.clone()).unwrap_or_default();
                        trigger_panic_http(p, t);
                    }
                    "quit" => {
                        app.state::<ProcessGuard>().kill_all();
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_pip_window_sync(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let _ = tray_builder.build(app)?;

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "pip" {
                if let WindowEvent::Destroyed = event {
                    emit_pip_visibility(window.app_handle(), false);
                }
            }
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    // Hide main panel to tray/notch so MCP + background PC control stays alive
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
            // Keep the squircle mask + squircle-shaped shadow exact while the glass panels resize
            #[cfg(target_os = "macos")]
            if window.label() == "main" {
                if let WindowEvent::Resized(_) | WindowEvent::Focused(_) | WindowEvent::ThemeChanged(_) = event {
                    if let Ok(ptr) = window.ns_window() {
                        if let Some(ns_win) = ns_window_from_ptr(ptr) {
                            hide_mac_traffic_lights(ns_win);
                        }
                    }
                }
            }
            #[cfg(target_os = "macos")]
            if matches!(window.label(), "pip" | "drag-guide") {
                if let WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } = event {
                    if let Ok(ptr) = window.ns_window() {
                        if let Some(ns_win) = ns_window_from_ptr(ptr) {
                            apply_mac_glass_shape(ns_win, GLASS_RADIUS);
                        }
                    }
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("failed to build Jarvis");

    app.run(|app_handle, event| match event {
        RunEvent::ExitRequested { .. } | RunEvent::Exit => {
            app_handle.state::<ProcessGuard>().kill_all();
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => {
            show_main_window(app_handle.clone());
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_standard_and_modifier_only_shortcuts() {
        assert_eq!(
            parse_stt_shortcut("Alt+Space"),
            Some(ParsedSttShortcut::Standard(Shortcut::new(Some(Modifiers::ALT), Code::Space)))
        );
        assert_eq!(
            parse_stt_shortcut("Ctrl+Shift+Space"),
            Some(ParsedSttShortcut::Standard(Shortcut::new(
                Some(Modifiers::CONTROL | Modifiers::SHIFT),
                Code::Space
            )))
        );
        assert_eq!(
            parse_stt_shortcut("RightOption"),
            Some(ParsedSttShortcut::ModifierOnly(ModifierShortcutSpec {
                exact_keycode: Some(61),
                required_mods: MOD_BIT_ALT,
            }))
        );
        assert_eq!(
            parse_stt_shortcut("LeftControl"),
            Some(ParsedSttShortcut::ModifierOnly(ModifierShortcutSpec {
                exact_keycode: Some(59),
                required_mods: MOD_BIT_CTRL,
            }))
        );
        assert_eq!(
            parse_stt_shortcut("Ctrl+Alt"),
            Some(ParsedSttShortcut::ModifierOnly(ModifierShortcutSpec {
                exact_keycode: None,
                required_mods: MOD_BIT_CTRL | MOD_BIT_ALT,
            }))
        );
        assert_eq!(
            parse_stt_shortcut("Fn"),
            Some(ParsedSttShortcut::ModifierOnly(ModifierShortcutSpec {
                exact_keycode: Some(63),
                required_mods: MOD_BIT_FN,
            }))
        );
        assert_eq!(parse_stt_shortcut("InvalidKeyName99"), None);
    }
}
