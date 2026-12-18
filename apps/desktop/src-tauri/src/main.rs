// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use rand::RngCore;
use sha2::{Digest, Sha256};
use std::fs;
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{LogicalPosition, Manager, RunEvent, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut};

const PANEL_PORT_START: u16 = 47830;
const PANEL_PORT_END: u16 = 47839;

struct ProcessGuard {
    gateway: Mutex<Option<Child>>,
    desktop_helper: Mutex<Option<Child>>,
    desktop_helper_pid: Mutex<Option<u32>>,
    active_port: Mutex<u16>,
    gateway_token: Mutex<String>,
    #[cfg(target_os = "windows")]
    job_handle: Mutex<Option<usize>>,
}

impl ProcessGuard {
    fn kill_all(&self) {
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
        let tmp = std::env::temp_dir();
        tmp.join(format!("jarvis-desk-{}.sock", &hash[..12]))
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

            return Some(RuntimeBundle {
                node_bin,
                server_mjs,
                wa_bin,
                desktop_bin,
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
            return Some(RuntimeBundle {
                node_bin: PathBuf::from(format!("node{exe_ext}")),
                server_mjs: candidate,
                wa_bin: dir.join(format!("services/whatsapp-service/bin/jarvis-lite-whatsapp{exe_ext}")),
                desktop_bin,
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

fn ensure_notch_window(app: &tauri::AppHandle) {
    if app.get_webview_window("notch").is_some() {
        return;
    }
    let url = format!("{}/notch.html", base_url(app));
    let Ok(parsed) = url.parse() else { return };

    let mut x = 520.0_f64;
    let mut y = 0.0_f64;
    let width = 270.0_f64;
    let height = 42.0_f64;

    if let Ok(Some(monitor)) = app.primary_monitor() {
        let scale = monitor.scale_factor();
        let sw = monitor.size().width as f64 / scale;
        let sh = monitor.size().height as f64 / scale;
        if cfg!(target_os = "macos") {
            x = ((sw - width) / 2.0).max(0.0);
            y = 0.0;
        } else {
            // Windows: compact floating Jarvis Pill at bottom-right above taskbar
            x = (sw - width - 16.0).max(0.0);
            y = (sh - height - 58.0).max(0.0);
        }
    }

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

fn ensure_pip_window(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    if let Some(existing) = app.get_webview_window("pip") {
        return Some(existing);
    }
    let url = format!("{}/pip.html", base_url(app));
    let parsed = url.parse().ok()?;
    let width = 400.0_f64;
    let height = 340.0_f64;
    let mut x = 500.0_f64;
    let mut y = 48.0_f64;

    if let Ok(Some(monitor)) = app.primary_monitor() {
        let scale = monitor.scale_factor();
        let sw = monitor.size().width as f64 / scale;
        let sh = monitor.size().height as f64 / scale;
        if cfg!(target_os = "macos") {
            x = ((sw - width) / 2.0).max(16.0);
            y = 46.0;
        } else {
            x = (sw - width - 20.0).max(16.0);
            y = (sh - height - 110.0).max(16.0);
        }
    }

    WebviewWindowBuilder::new(app, "pip", WebviewUrl::External(parsed))
        .title("Mini-TV Jarvis")
        .inner_size(width, height)
        .position(x, y)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .skip_taskbar(true)
        .resizable(true)
        .focused(false)
        .build()
        .ok()
}

#[tauri::command]
fn show_main_window(app: tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

#[tauri::command]
fn show_pip_window(app: tauri::AppHandle) {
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
fn toggle_pip_window(app: tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("pip") {
        let _ = win.close();
    } else if let Some(win) = ensure_pip_window(&app) {
        let _ = win.show();
    }
}

#[tauri::command]
fn open_drag_guide(app: tauri::AppHandle, kind: Option<String>) {
    let k = kind.unwrap_or_else(|| "accessibility".to_string());
    if let Some(existing) = app.get_webview_window("drag-guide") {
        let _ = existing.close();
    }
    let url = format!("{}/drag-guide.html?kind={}", base_url(&app), k);
    let Ok(parsed) = url.parse() else { return };

    let mut x = 60.0_f64;
    let mut y = 120.0_f64;
    if let Ok(Some(monitor)) = app.primary_monitor() {
        let scale = monitor.scale_factor();
        let sw = monitor.size().width as f64 / scale;
        x = (sw - 370.0).max(24.0);
        y = 110.0;
    }

    if let Ok(win) = WebviewWindowBuilder::new(&app, "drag-guide", WebviewUrl::External(parsed))
        .title("Arraste o Jarvis para as Permissões")
        .inner_size(340.0, 310.0)
        .position(x, y)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .resizable(false)
        .build()
    {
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
        .map(|d| d.join("runtime/panel/assets/alien-logo.png"))
        .filter(|p| p.exists())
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

fn trigger_panic_http(port: u16, token: String) {
    std::thread::spawn(move || {
        if let Ok(mut stream) = TcpStream::connect_timeout(
            &format!("127.0.0.1:{port}").parse().unwrap(),
            Duration::from_millis(600),
        ) {
            use std::io::Write;
            let body = "{}";
            let req = format!(
                "POST /api/panic HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(req.as_bytes());
        }
    });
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
        ])
        .setup(|app| {
            let handle = app.handle().clone();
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

            // Spawn Notch (macOS) / Jarvis Pill (Windows) after gateway is ready (~1.5s)
            let notch_handle = handle.clone();
            std::thread::spawn(move || {
                for _ in 0..30 {
                    if TcpStream::connect_timeout(
                        &format!("127.0.0.1:{port}").parse().unwrap(),
                        Duration::from_millis(150),
                    )
                    .is_ok()
                    {
                        let h = notch_handle.clone();
                        let _ = notch_handle.run_on_main_thread(move || {
                            ensure_notch_window(&h);
                        });
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(250));
                }
            });

            // Menu Bar / Windows System Tray (Left-click toggles Mini-TV PiP immediately!)
            let pip_item = MenuItem::with_id(app, "pip", "Abrir / Fechar Mini-TV PiP", true, None::<&str>)?;
            let open_item = MenuItem::with_id(app, "open", "Abrir Painel do Jarvis", true, None::<&str>)?;
            let panic_item = MenuItem::with_id(app, "panic", "Parar Tudo Agora", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Sair do Jarvis", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&pip_item, &open_item, &panic_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::with_id("jarvis-tray")
                .menu(&menu)
                .tooltip("Jarvis — Clique para abrir Mini-TV PiP")
                .on_menu_event(move |app, event| match event.id().as_ref() {
                    "pip" => toggle_pip_window(app.clone()),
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
                        toggle_pip_window(tray.app_handle().clone());
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let _ = tray_builder.build(app)?;

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    // Hide main panel to tray/notch so MCP + background PC control stays alive
                    api.prevent_close();
                    let _ = window.hide();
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
