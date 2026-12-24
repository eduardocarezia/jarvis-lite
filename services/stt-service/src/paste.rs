// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

use arboard::Clipboard;
use std::thread;
use std::time::Duration;

/// Manages clipboard preservation across a single dictation session (potentially multiple live pastes).
pub struct PasteSession {
    preserve_clipboard: bool,
    original_clipboard: Option<String>,
    did_paste: bool,
}

impl PasteSession {
    pub fn begin(preserve_clipboard: bool) -> Self {
        let original_clipboard = if preserve_clipboard {
            Clipboard::new().ok().and_then(|mut cb| cb.get_text().ok())
        } else {
            None
        };
        Self {
            preserve_clipboard,
            original_clipboard,
            did_paste: false,
        }
    }

    pub fn did_paste(&self) -> bool {
        self.did_paste
    }

    /// Paste a text chunk into the active cursor immediately.
    pub fn paste_chunk(&mut self, text: &str) -> Result<(), String> {
        if text.is_empty() {
            return Ok(());
        }
        let mut cb = Clipboard::new().map_err(|e| format!("Erro ao acessar clipboard: {e}"))?;
        cb.set_text(text.to_string())
            .map_err(|e| format!("Erro ao copiar texto para clipboard: {e}"))?;
        // Brief pause so macOS/Windows pasteboard finishes committing before Cmd+V / Ctrl+V
        thread::sleep(Duration::from_millis(14));
        send_paste_keystroke()?;
        // Wait so target app reads the pasteboard before another chunk or restore
        thread::sleep(Duration::from_millis(26));
        self.did_paste = true;
        Ok(())
    }

    /// Replace trailing uncommitted characters in the active input via clean backspaces + paste.
    pub fn apply_delta(&mut self, backspaces: usize, text: &str) -> Result<(), String> {
        if backspaces > 0 {
            send_backspaces(backspaces)?;
            thread::sleep(Duration::from_millis(12));
            self.did_paste = true;
        }
        if !text.is_empty() {
            self.paste_chunk(text)?;
        }
        Ok(())
    }

    /// Copy text to clipboard only (without simulating Cmd+V/Ctrl+V).
    pub fn copy_only(&mut self, text: &str) -> Result<(), String> {
        if text.is_empty() {
            return Ok(());
        }
        let mut cb = Clipboard::new().map_err(|e| format!("Erro ao acessar clipboard: {e}"))?;
        cb.set_text(text.to_string())
            .map_err(|e| format!("Erro ao copiar texto para clipboard: {e}"))?;
        // In clipboard-only mode, do not overwrite with previous clipboard
        self.original_clipboard = None;
        Ok(())
    }

    /// Restore original clipboard contents after all pastes in the session finish.
    pub fn finish(self) {
        if self.preserve_clipboard && self.did_paste {
            if let Some(prev) = self.original_clipboard {
                // Give target app a short grace window to finish reading Cmd+V
                thread::sleep(Duration::from_millis(120));
                if let Ok(mut cb) = Clipboard::new() {
                    let _ = cb.set_text(prev);
                }
            }
        }
    }
}

#[cfg(target_os = "macos")]
mod mac_cg {
    use std::thread;
    use std::time::Duration;

    #[repr(C)]
    pub struct __CGEventSource(std::ffi::c_void);
    #[repr(C)]
    pub struct __CGEvent(std::ffi::c_void);

    pub type CGEventSourceRef = *mut __CGEventSource;
    pub type CGEventRef = *mut __CGEvent;
    pub type CGKeyCode = u16;
    pub type CGEventFlags = u64;

    // Private state (-1) isolates synthetic events from physically held modifier keys (e.g. Option/Control during Push-to-Talk)
    pub const K_CG_EVENT_SOURCE_STATE_PRIVATE: i32 = -1;
    pub const K_CG_HID_EVENT_TAP: u32 = 0;
    pub const K_CG_EVENT_FLAG_MASK_COMMAND: CGEventFlags = 0x0010_0000;
    pub const KEYCODE_V: CGKeyCode = 9;
    pub const KEYCODE_DELETE: CGKeyCode = 51;

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn CGEventSourceCreate(state_id: i32) -> CGEventSourceRef;
        fn CGEventCreateKeyboardEvent(
            source: CGEventSourceRef,
            virtual_key: CGKeyCode,
            key_down: bool,
        ) -> CGEventRef;
        fn CGEventSetFlags(event: CGEventRef, flags: CGEventFlags);
        fn CGEventPost(tap: u32, event: CGEventRef);
        fn CFRelease(cf: *mut std::ffi::c_void);
    }

    pub fn post_key(keycode: CGKeyCode, flags: CGEventFlags) -> Result<(), String> {
        unsafe {
            let src = CGEventSourceCreate(K_CG_EVENT_SOURCE_STATE_PRIVATE);
            let down = CGEventCreateKeyboardEvent(src, keycode, true);
            let up = CGEventCreateKeyboardEvent(src, keycode, false);
            if down.is_null() || up.is_null() {
                if !down.is_null() {
                    CFRelease(down as *mut _);
                }
                if !up.is_null() {
                    CFRelease(up as *mut _);
                }
                if !src.is_null() {
                    CFRelease(src as *mut _);
                }
                return Err("Falha ao criar CGEvent de teclado (verifique permissão de Acessibilidade).".into());
            }
            CGEventSetFlags(down, flags);
            CGEventSetFlags(up, flags);
            CGEventPost(K_CG_HID_EVENT_TAP, down);
            thread::sleep(Duration::from_millis(5));
            CGEventPost(K_CG_HID_EVENT_TAP, up);
            CFRelease(down as *mut _);
            CFRelease(up as *mut _);
            if !src.is_null() {
                CFRelease(src as *mut _);
            }
        }
        Ok(())
    }
}

#[cfg(target_os = "macos")]
fn send_paste_keystroke() -> Result<(), String> {
    mac_cg::post_key(mac_cg::KEYCODE_V, mac_cg::K_CG_EVENT_FLAG_MASK_COMMAND)
}

#[cfg(target_os = "macos")]
fn send_backspaces(count: usize) -> Result<(), String> {
    for _ in 0..count {
        mac_cg::post_key(mac_cg::KEYCODE_DELETE, 0)?;
        thread::sleep(Duration::from_millis(5));
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn send_paste_keystroke() -> Result<(), String> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, VK_CONTROL, VK_V,
    };

    fn kb_input(vk: u16, key_up: bool) -> INPUT {
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    wScan: 0,
                    dwFlags: if key_up { KEYEVENTF_KEYUP } else { 0 },
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        }
    }

    let inputs = [
        kb_input(VK_CONTROL, false),
        kb_input(VK_V, false),
        kb_input(VK_V, true),
        kb_input(VK_CONTROL, true),
    ];

    unsafe {
        let sent = SendInput(
            inputs.len() as u32,
            inputs.as_ptr(),
            std::mem::size_of::<INPUT>() as i32,
        );
        if sent == 0 {
            return Err("Falha ao enviar Ctrl+V via SendInput.".into());
        }
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn send_backspaces(count: usize) -> Result<(), String> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, VK_BACK,
    };

    fn kb_input(vk: u16, key_up: bool) -> INPUT {
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    wScan: 0,
                    dwFlags: if key_up { KEYEVENTF_KEYUP } else { 0 },
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        }
    }

    let mut inputs = Vec::with_capacity(count * 2);
    for _ in 0..count {
        inputs.push(kb_input(VK_BACK, false));
        inputs.push(kb_input(VK_BACK, true));
    }
    if inputs.is_empty() {
        return Ok(());
    }
    unsafe {
        let sent = SendInput(
            inputs.len() as u32,
            inputs.as_ptr(),
            std::mem::size_of::<INPUT>() as i32,
        );
        if sent == 0 {
            return Err("Falha ao enviar Backspace via SendInput.".into());
        }
    }
    Ok(())
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn send_paste_keystroke() -> Result<(), String> {
    Err("Colagem automática não suportada nesta plataforma.".into())
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn send_backspaces(_count: usize) -> Result<(), String> {
    Err("Edição automática não suportada nesta plataforma.".into())
}
