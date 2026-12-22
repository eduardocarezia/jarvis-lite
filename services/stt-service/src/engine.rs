// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

use crate::qwen_ffi::QwenAsrEngine;
use std::path::Path;
use transcribe_rs::onnx::canary::{CanaryModel, CanaryParams};
use transcribe_rs::onnx::parakeet::{ParakeetModel, ParakeetParams};
use transcribe_rs::onnx::Quantization;
use transcribe_rs::whisper_cpp::{WhisperEngine, WhisperInferenceParams};

pub enum LoadedEngine {
    Qwen(QwenAsrEngine),
    Canary(CanaryModel),
    Whisper(WhisperEngine),
    Parakeet(ParakeetModel),
}

impl LoadedEngine {
    pub fn load(engine: &str, model_path: &Path) -> Result<Self, String> {
        match engine {
            "qwen" => {
                let eng = QwenAsrEngine::load(model_path)?;
                Ok(Self::Qwen(eng))
            }
            "canary" => {
                let model = CanaryModel::load(model_path, &Quantization::Int8)
                    .map_err(|e| format!("Falha ao carregar modelo NVIDIA Canary 1B v2: {e}"))?;
                Ok(Self::Canary(model))
            }
            "whisper" => {
                let eng = WhisperEngine::load(model_path)
                    .map_err(|e| format!("Falha ao carregar modelo Whisper: {e}"))?;
                Ok(Self::Whisper(eng))
            }
            "parakeet" => {
                let model = ParakeetModel::load(model_path, &Quantization::Int8)
                    .map_err(|e| format!("Falha ao carregar modelo Parakeet ONNX: {e}"))?;
                Ok(Self::Parakeet(model))
            }
            other => Err(format!("Motor de voz desconhecido: {other}")),
        }
    }

    pub fn is_whisper(&self) -> bool {
        matches!(self, Self::Whisper(_))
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
        match self {
            Self::Qwen(eng) => eng.transcribe(samples, language, initial_prompt),
            Self::Canary(model) => {
                let lang = language
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("auto"))
                    .unwrap_or("pt")
                    .to_string();
                let params = CanaryParams {
                    language: Some(lang.clone()),
                    target_language: Some(lang),
                    use_pnc: true,
                    use_itn: true,
                    max_sequence_length: 1024,
                };
                let res = model
                    .transcribe_with(samples, &params)
                    .map_err(|e| format!("Erro na transcrição Canary: {e}"))?;
                Ok(res.text)
            }
            Self::Whisper(eng) => {
                let lang = language
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("auto"))
                    .map(|s| s.to_string());
                let prompt = initial_prompt
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string());
                let params = WhisperInferenceParams {
                    language: lang,
                    translate: false,
                    print_special: false,
                    print_progress: false,
                    print_realtime: false,
                    print_timestamps: false,
                    suppress_blank: true,
                    suppress_non_speech_tokens: true,
                    no_speech_thold: 0.55,
                    n_threads: 0,
                    initial_prompt: prompt,
                    no_context: true,
                };
                let res = eng
                    .transcribe_with(samples, &params)
                    .map_err(|e| format!("Erro na transcrição Whisper: {e}"))?;
                Ok(res.text)
            }
            Self::Parakeet(model) => {
                let params = ParakeetParams::default();
                let res = model
                    .transcribe_with(samples, &params)
                    .map_err(|e| format!("Erro na transcrição Parakeet: {e}"))?;
                Ok(res.text)
            }
        }
    }
}
