// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, RunEvent, WindowEvent};

const PANEL_PORT: u16 = 47830;

struct BackendState {
    child: Mutex<Option<Child>>,
}

impl BackendState {
    fn kill(&self) {
        if let Ok(mut guard) = self.child.lock() {
            if let Some(mut proc) = guard.take() {
                let _ = proc.kill();
                let _ = proc.wait();
            }
        }
    }
}

fn is_server_listening(port: u16) -> bool {
    TcpStream::connect_timeout(
        &format!("127.0.0.1:{}", port).parse().unwrap(),
        Duration::from_millis(200),
    )
    .is_ok()
}

fn resolve_runtime_paths(app: &tauri::AppHandle) -> Option<(PathBuf, PathBuf, PathBuf, PathBuf, PathBuf)> {
    let exe_dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    let res_dir = app.path().resource_dir().ok();

    let node_ext = if cfg!(target_os = "windows") { ".exe" } else { "" };
    let wa_ext = if cfg!(target_os = "windows") { ".exe" } else { "" };

    // 1. Self-contained release bundle paths (macOS Contents/Resources/runtime & Windows exe_dir/runtime)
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
            let bundled_node_exe = exe_dir.join(format!("jarvis-lite-node{}", node_ext));
            let bundled_node_rt = rt.join(format!("jarvis-lite-node{}", node_ext));
            let node_bin = if bundled_node_exe.exists() {
                bundled_node_exe
            } else if bundled_node_rt.exists() {
                bundled_node_rt
            } else {
                PathBuf::from(format!("node{}", node_ext))
            };
            let wa_bin = rt.join(format!("jarvis-lite-whatsapp{}", wa_ext));
            let panel_dir = rt.join("panel");
            let ext_dir = rt.join("chrome-extension");
            return Some((node_bin, server_mjs, wa_bin, panel_dir, ext_dir));
        }
    }

    // 2. Development workspace fallback (running from apps/desktop/src-tauri/target/...)
    let mut cursor: Option<&Path> = Some(exe_dir.as_path());
    while let Some(dir) = cursor {
        let candidate = dir.join("packages/server/dist-bundle/server.mjs");
        if candidate.exists() {
            let wa_bin = dir.join(format!("services/whatsapp-service/bin/jarvis-lite-whatsapp{}", wa_ext));
            let panel_dir = dir.join("apps/panel");
            let ext_dir = dir.join("packages/extension/dist");
            return Some((
                PathBuf::from(format!("node{}", node_ext)),
                candidate,
                wa_bin,
                panel_dir,
                ext_dir,
            ));
        }
        cursor = dir.parent();
    }

    None
}

fn spawn_backend(app: &tauri::AppHandle) -> Option<Child> {
    if is_server_listening(PANEL_PORT) {
        return None;
    }
    let (node_bin, server_mjs, wa_bin, panel_dir, ext_dir) = resolve_runtime_paths(app)?;

    let mut cmd = Command::new(&node_bin);
    cmd.arg(&server_mjs)
        .env("JARVIS_LITE_PORT", PANEL_PORT.to_string())
        .env("JARVIS_LITE_WHATSAPP_BIN", &wa_bin)
        .env("JARVIS_LITE_PANEL_DIR", &panel_dir)
        .env("JARVIS_LITE_EXT_DIR", &ext_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }

    cmd.spawn().ok()
}

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn main() {
    let app = tauri::Builder::default()
        .manage(BackendState {
            child: Mutex::new(None),
        })
        .setup(|app| {
            let handle = app.handle();
            if let Some(child) = spawn_backend(handle) {
                if let Ok(mut guard) = app.state::<BackendState>().child.lock() {
                    *guard = Some(child);
                }
            }

            // Menu Bar / System Tray
            let open_item = MenuItem::with_id(app, "open", "Abrir Jarvis Lite", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Sair do Jarvis Lite", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::with_id("jarvis-lite-tray")
                .menu(&menu)
                .tooltip("Jarvis Lite — MCP Local (Chrome + WhatsApp)")
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "open" => show_main_window(app),
                    "quit" => {
                        app.state::<BackendState>().kill();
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
                        show_main_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let _ = tray_builder.build(app)?;

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // Hide to tray so MCP stays alive in background for the user's AI.
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("failed to build Jarvis Lite");

    app.run(|app_handle, event| match event {
        RunEvent::ExitRequested { .. } | RunEvent::Exit => {
            app_handle.state::<BackendState>().kill();
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => {
            show_main_window(app_handle);
        }
        _ => {}
    });
}
