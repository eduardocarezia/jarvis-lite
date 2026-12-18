// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

mod protocol;
#[cfg(windows)]
mod win_backend;

use std::io::{self, BufRead, Write};
use serde_json::json;

use protocol::{RpcRequest, RpcResponse, DESKTOP_HELPER_VERSION};

fn dispatch(req: RpcRequest, expected_token: Option<&str>) -> RpcResponse {
    if let Some(exp) = expected_token {
        if !exp.is_empty() && req.token.as_deref() != Some(exp) {
            return RpcResponse::err(req.id, "UNAUTHORIZED", "Invalid desktop IPC token.");
        }
    }

    let params = req.params.unwrap_or_else(|| json!({}));

    #[cfg(windows)]
    {
        match req.method.as_str() {
            "health" => RpcResponse::ok(req.id, win_backend::health()),
            "permissions" => RpcResponse::ok(req.id, win_backend::check_permissions()),
            "list_windows" => {
                let on_screen = params.get("onScreenOnly").and_then(|v| v.as_bool()).unwrap_or(false);
                let pid = params.get("pid").and_then(|v| v.as_u64()).map(|n| n as u32);
                let app = params.get("appName").and_then(|v| v.as_str()).map(String::from);
                let list = win_backend::list_windows(on_screen, pid, app);
                RpcResponse::ok(req.id, serde_json::to_value(list).unwrap_or_else(|_| json!([])))
            }
            "launch_app" => match win_backend::launch_app(&params) {
                Ok(v) => RpcResponse::ok(req.id, v),
                Err((c, m)) => RpcResponse::err(req.id, &c, m),
            },
            "read_ui_tree" => match win_backend::read_ui_tree(&params) {
                Ok(v) => RpcResponse::ok(req.id, v),
                Err((c, m)) => RpcResponse::err(req.id, &c, m),
            },
            "capture_window" => match win_backend::capture_window(&params) {
                Ok(v) => RpcResponse::ok(req.id, v),
                Err((c, m)) => RpcResponse::err(req.id, &c, m),
            },
            "perform_action" => match win_backend::perform_action(&params) {
                Ok(v) => RpcResponse::ok(req.id, v),
                Err((c, m)) => RpcResponse::err(req.id, &c, m),
            },
            "panic_abort" => {
                win_backend::trigger_panic();
                RpcResponse::ok(req.id, json!({ "panicked": true }))
            }
            "panic_clear" => {
                win_backend::clear_panic();
                RpcResponse::ok(req.id, json!({ "panicked": false }))
            }
            other => RpcResponse::err(req.id, "UNKNOWN_METHOD", format!("Método desconhecido: {other}")),
        }
    }

    #[cfg(not(windows))]
    {
        let _ = params;
        match req.method.as_str() {
            "health" => RpcResponse::ok(
                req.id,
                json!({
                    "ok": true,
                    "version": DESKTOP_HELPER_VERSION,
                    "platform": "portable-stub",
                }),
            ),
            other => RpcResponse::err(
                req.id,
                "PLATFORM_UNSUPPORTED",
                format!("Método '{other}' disponível apenas no executável Windows."),
            ),
        }
    }
}

#[cfg(windows)]
fn serve_named_pipe(pipe_name: &str, token: Option<String>) -> io::Result<()> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{FromRawHandle, RawHandle};
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows::Win32::Storage::FileSystem::PIPE_ACCESS_DUPLEX;
    use windows::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE,
        PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
    };

    let wide: Vec<u16> = OsStr::new(pipe_name)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    loop {
        let handle = unsafe {
            CreateNamedPipeW(
                PCWSTR(wide.as_ptr()),
                PIPE_ACCESS_DUPLEX,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                PIPE_UNLIMITED_INSTANCES,
                1024 * 1024,
                1024 * 1024,
                0,
                None,
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }

        let connected = unsafe { ConnectNamedPipe(handle, None).is_ok() }
            || io::Error::last_os_error().raw_os_error() == Some(535); // ERROR_PIPE_CONNECTED
        if !connected {
            unsafe {
                let _ = CloseHandle(handle);
            }
            continue;
        }

        let tok = token.clone();
        let raw_handle = handle.0 as isize;
        std::thread::spawn(move || {
            let pipe_handle = HANDLE(raw_handle as *mut core::ffi::c_void);
            let file = unsafe { std::fs::File::from_raw_handle(raw_handle as RawHandle) };
            let mut reader = io::BufReader::new(&file);
            let mut writer = &file;
            let mut line = String::new();
            while let Ok(n) = reader.read_line(&mut line) {
                if n == 0 {
                    break;
                }
                let trimmed = line.trim();
                if !trimmed.is_empty() {
                    let resp = match serde_json::from_str::<RpcRequest>(trimmed) {
                        Ok(req) => dispatch(req, tok.as_deref()),
                        Err(e) => RpcResponse::err("parse_error".into(), "INVALID_JSON", e.to_string()),
                    };
                    if let Ok(mut encoded) = serde_json::to_string(&resp) {
                        encoded.push('\n');
                        let _ = writer.write_all(encoded.as_bytes());
                        let _ = writer.flush();
                    }
                }
                line.clear();
            }
            unsafe {
                let _ = DisconnectNamedPipe(pipe_handle);
            }
            drop(file);
        });
    }
}

fn serve_stdio(token: Option<String>) {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = stdout.lock();
    for line in stdin.lock().lines() {
        let Ok(raw) = line else { break };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let resp = match serde_json::from_str::<RpcRequest>(trimmed) {
            Ok(req) => dispatch(req, token.as_deref()),
            Err(e) => RpcResponse::err("parse_error".into(), "INVALID_JSON", e.to_string()),
        };
        if let Ok(encoded) = serde_json::to_string(&resp) {
            let _ = writeln!(out, "{encoded}");
            let _ = out.flush();
        }
    }
}

fn main() {
    #[cfg(windows)]
    win_backend::init_platform();

    let args: Vec<String> = std::env::args().collect();
    let mut pipe_name: Option<String> = None;
    let mut token: Option<String> = std::env::var("JARVIS_DESKTOP_TOKEN").ok();
    let mut stdio_mode = false;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--pipe" | "--socket" if i + 1 < args.len() => {
                pipe_name = Some(args[i + 1].clone());
                i += 1;
            }
            "--token" if i + 1 < args.len() => {
                token = Some(args[i + 1].clone());
                i += 1;
            }
            "--stdio" => stdio_mode = true,
            "--version" => {
                println!("jarvis-desktop-windows {DESKTOP_HELPER_VERSION}");
                return;
            }
            _ => {}
        }
        i += 1;
    }

    #[cfg(windows)]
    if !stdio_mode {
        if let Some(ref p) = pipe_name {
            if let Err(e) = serve_named_pipe(p, token) {
                eprintln!("jarvis-desktop-windows pipe error: {e}");
                std::process::exit(1);
            }
            return;
        }
    }

    let _ = (pipe_name, stdio_mode);
    serve_stdio(token);
}
