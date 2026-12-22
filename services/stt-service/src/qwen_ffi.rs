// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

//! Safe Rust FFI wrapper for antirez/qwen-asr (MIT), supporting Qwen3-ASR 1.7B & 0.6B.

#[cfg(has_qwen_asr)]
mod imp {
    use std::ffi::{CStr, CString};
    use std::os::raw::{c_char, c_float, c_int, c_void};
    use std::path::Path;

    #[repr(C)]
    struct QwenCtx {
        _private: [u8; 0],
    }

    extern "C" {
        static mut qwen_verbose: c_int;
        fn qwen_load(model_dir: *const c_char) -> *mut QwenCtx;
        fn qwen_free(ctx: *mut QwenCtx);
        fn qwen_set_prompt(ctx: *mut QwenCtx, prompt: *const c_char) -> c_int;
        fn qwen_set_force_language(ctx: *mut QwenCtx, language: *const c_char) -> c_int;
        fn qwen_transcribe_audio(
            ctx: *mut QwenCtx,
            samples: *const c_float,
            n_samples: c_int,
        ) -> *mut c_char;
        fn free(ptr: *mut c_void);
    }

    pub struct QwenAsrEngine {
        ctx: *mut QwenCtx,
        last_lang: String,
        last_prompt: String,
    }

    // QwenCtx is owned exclusively by the dedicated inference worker thread.
    unsafe impl Send for QwenAsrEngine {}

    impl QwenAsrEngine {
        pub fn load(model_dir: &Path) -> Result<Self, String> {
            let dir_str = model_dir
                .to_str()
                .ok_or_else(|| "Caminho do modelo Qwen3-ASR inválido (UTF-8).".to_string())?;
            let c_dir = CString::new(dir_str)
                .map_err(|_| "Caminho do modelo contém byte nulo.".to_string())?;
            unsafe {
                qwen_verbose = 0;
                let ctx = qwen_load(c_dir.as_ptr());
                if ctx.is_null() {
                    return Err(format!(
                        "Falha ao carregar modelo Qwen3-ASR em '{dir_str}'. Verifique se todos os arquivos (.safetensors, config.json, vocab.json, merges.txt) foram baixados."
                    ));
                }
                Ok(Self {
                    ctx,
                    last_lang: String::new(),
                    last_prompt: String::new(),
                })
            }
        }

        pub fn transcribe(
            &mut self,
            samples: &[f32],
            language: Option<&str>,
            initial_prompt: Option<&str>,
        ) -> Result<String, String> {
            if samples.len() < 1600 {
                return Ok(String::new());
            }

            let mapped_lang = map_qwen_language(language);
            if mapped_lang != self.last_lang {
                let c_lang = CString::new(mapped_lang.as_str()).unwrap_or_default();
                unsafe {
                    let _ = qwen_set_force_language(self.ctx, c_lang.as_ptr());
                }
                self.last_lang = mapped_lang;
            }

            let prompt_clean = initial_prompt.unwrap_or("").trim().to_string();
            if prompt_clean != self.last_prompt {
                let c_prompt = CString::new(prompt_clean.as_str()).unwrap_or_default();
                unsafe {
                    let _ = qwen_set_prompt(self.ctx, c_prompt.as_ptr());
                }
                self.last_prompt = prompt_clean;
            }

            unsafe {
                let raw = qwen_transcribe_audio(
                    self.ctx,
                    samples.as_ptr(),
                    samples.len() as c_int,
                );
                if raw.is_null() {
                    return Ok(String::new());
                }
                let text = CStr::from_ptr(raw).to_string_lossy().into_owned();
                free(raw as *mut c_void);
                Ok(text)
            }
        }
    }

    impl Drop for QwenAsrEngine {
        fn drop(&mut self) {
            if !self.ctx.is_null() {
                unsafe {
                    qwen_free(self.ctx);
                }
                self.ctx = std::ptr::null_mut();
            }
        }
    }

    fn map_qwen_language(lang: Option<&str>) -> String {
        match lang.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
            Some("pt") | Some("pt-br") | Some("pt_br") | Some("portuguese") => {
                "Portuguese".to_string()
            }
            Some("en") | Some("en-us") | Some("english") => "English".to_string(),
            Some("es") | Some("spanish") => "Spanish".to_string(),
            Some("fr") | Some("french") => "French".to_string(),
            Some("de") | Some("german") => "German".to_string(),
            Some("it") | Some("italian") => "Italian".to_string(),
            _ => String::new(), // auto-detect
        }
    }
}

#[cfg(not(has_qwen_asr))]
mod imp {
    use std::path::Path;

    pub struct QwenAsrEngine;

    impl QwenAsrEngine {
        pub fn load(_model_dir: &Path) -> Result<Self, String> {
            Err("Qwen3-ASR nativo em C está disponível no macOS/Linux. No Windows, use NVIDIA Canary 1B v2, Parakeet v3 ou Whisper.".to_string())
        }

        pub fn transcribe(
            &mut self,
            _samples: &[f32],
            _language: Option<&str>,
            _initial_prompt: Option<&str>,
        ) -> Result<String, String> {
            Err("Qwen3-ASR indisponível nesta plataforma.".to_string())
        }
    }
}

pub use imp::QwenAsrEngine;
