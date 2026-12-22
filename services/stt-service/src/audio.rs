// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{SampleFormat, Stream, StreamConfig};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

pub const TARGET_SAMPLE_RATE: u32 = 16_000;

/// List all available audio input devices on this machine.
pub fn list_input_devices() -> Vec<String> {
    let host = cpal::default_host();
    let mut out = Vec::new();
    if let Ok(devices) = host.input_devices() {
        for dev in devices {
            if let Ok(name) = dev.name() {
                if !name.trim().is_empty() && !out.contains(&name) {
                    out.push(name);
                }
            }
        }
    }
    out
}

pub struct SharedAudioBuffer {
    pub samples: Mutex<Vec<f32>>,
    /// Latest RMS audio level normalized to 0..1000 (stored as u32 bits/thousandths).
    pub level_milli: AtomicU32,
    pub active: AtomicBool,
}

impl SharedAudioBuffer {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            samples: Mutex::new(Vec::with_capacity(TARGET_SAMPLE_RATE as usize * 30)),
            level_milli: AtomicU32::new(0),
            active: AtomicBool::new(true),
        })
    }

    pub fn level(&self) -> f32 {
        (self.level_milli.load(Ordering::Relaxed) as f32) / 1000.0
    }

    pub fn len(&self) -> usize {
        self.samples.lock().map(|v| v.len()).unwrap_or(0)
    }

    pub fn snapshot(&self) -> Vec<f32> {
        self.samples.lock().map(|v| v.clone()).unwrap_or_default()
    }

    pub fn drain_all(&self) -> Vec<f32> {
        self.samples
            .lock()
            .map(|mut v| std::mem::take(&mut *v))
            .unwrap_or_default()
    }

    /// Keep only the last `keep_samples` samples in the buffer, discarding older audio.
    pub fn trim_front_keep_last(&self, keep_samples: usize) {
        if let Ok(mut v) = self.samples.lock() {
            if v.len() > keep_samples {
                let drop_count = v.len() - keep_samples;
                v.drain(0..drop_count);
            }
        }
    }
}

pub struct AudioCapture {
    _stream: Stream,
    pub shared: Arc<SharedAudioBuffer>,
}

/// Linear resampler from arbitrary source rate -> 16 kHz mono f32.
struct MonoResampler {
    src_rate: u32,
    channels: usize,
    phase: f64,
    prev_sample: f32,
}

impl MonoResampler {
    fn new(src_rate: u32, channels: usize) -> Self {
        Self {
            src_rate: src_rate.max(8_000),
            channels: channels.max(1),
            phase: 0.0,
            prev_sample: 0.0,
        }
    }

    fn process_interleaved(&mut self, input: &[f32], out: &mut Vec<f32>) -> f32 {
        let frames = input.len() / self.channels;
        if frames == 0 {
            return 0.0;
        }
        let mut mono = Vec::with_capacity(frames);
        let mut sum_sq = 0.0_f64;
        for f in 0..frames {
            let mut acc = 0.0_f32;
            for c in 0..self.channels {
                acc += input[f * self.channels + c];
            }
            let s = acc / (self.channels as f32);
            sum_sq += (s as f64) * (s as f64);
            mono.push(s);
        }

        if self.src_rate == TARGET_SAMPLE_RATE {
            out.extend_from_slice(&mono);
        } else {
            let ratio = (self.src_rate as f64) / (TARGET_SAMPLE_RATE as f64);
            let mut pos = self.phase;
            while pos < (frames as f64) {
                let idx = pos.floor() as isize;
                let frac = (pos - (idx as f64)) as f32;
                let s0 = if idx < 0 {
                    self.prev_sample
                } else {
                    mono[idx as usize]
                };
                let s1 = if (idx + 1) as usize >= frames {
                    mono[frames - 1]
                } else {
                    mono[(idx + 1) as usize]
                };
                out.push(s0 + (s1 - s0) * frac);
                pos += ratio;
            }
            self.phase = pos - (frames as f64);
            self.prev_sample = mono[frames - 1];
        }

        let rms = (sum_sq / (frames as f64)).sqrt() as f32;
        // Map typical speech RMS (0.005..0.15) cleanly to 0..1 visual meter
        (rms * 8.5).clamp(0.0, 1.0)
    }
}

impl AudioCapture {
    pub fn start(preferred_device: Option<&str>) -> Result<Self, String> {
        let host = cpal::default_host();
        let device = if let Some(name) = preferred_device.filter(|s| !s.trim().is_empty()) {
            let mut matched = None;
            if let Ok(devs) = host.input_devices() {
                for d in devs {
                    if d.name().ok().as_deref() == Some(name) {
                        matched = Some(d);
                        break;
                    }
                }
            }
            matched
                .or_else(|| host.default_input_device())
                .ok_or_else(|| "Nenhum microfone disponível neste computador.".to_string())?
        } else {
            host.default_input_device()
                .ok_or_else(|| "Nenhum microfone padrão encontrado.".to_string())?
        };

        let supported = device
            .default_input_config()
            .map_err(|e| format!("Falha ao obter configuração do microfone: {e}"))?;

        let sample_format = supported.sample_format();
        let config: StreamConfig = supported.into();
        let src_rate = config.sample_rate.0;
        let channels = config.channels as usize;

        let shared = SharedAudioBuffer::new();
        let shared_cb = Arc::clone(&shared);
        let resampler = Arc::new(Mutex::new(MonoResampler::new(src_rate, channels)));

        let err_fn = |err| {
            eprintln!("[jarvis-stt] audio stream error: {err}");
        };

        let stream = match sample_format {
            SampleFormat::F32 => {
                let resampler = Arc::clone(&resampler);
                device.build_input_stream(
                    &config,
                    move |data: &[f32], _| {
                        if !shared_cb.active.load(Ordering::Relaxed) {
                            return;
                        }
                        let mut tmp = Vec::with_capacity(data.len() / channels + 16);
                        let level = if let Ok(mut r) = resampler.lock() {
                            r.process_interleaved(data, &mut tmp)
                        } else {
                            0.0
                        };
                        shared_cb
                            .level_milli
                            .store((level * 1000.0) as u32, Ordering::Relaxed);
                        if let Ok(mut buf) = shared_cb.samples.lock() {
                            buf.extend_from_slice(&tmp);
                        }
                    },
                    err_fn,
                    None,
                )
            }
            SampleFormat::I16 => {
                let resampler = Arc::clone(&resampler);
                device.build_input_stream(
                    &config,
                    move |data: &[i16], _| {
                        if !shared_cb.active.load(Ordering::Relaxed) {
                            return;
                        }
                        let f32_data: Vec<f32> =
                            data.iter().map(|&s| (s as f32) / 32768.0).collect();
                        let mut tmp = Vec::with_capacity(f32_data.len() / channels + 16);
                        let level = if let Ok(mut r) = resampler.lock() {
                            r.process_interleaved(&f32_data, &mut tmp)
                        } else {
                            0.0
                        };
                        shared_cb
                            .level_milli
                            .store((level * 1000.0) as u32, Ordering::Relaxed);
                        if let Ok(mut buf) = shared_cb.samples.lock() {
                            buf.extend_from_slice(&tmp);
                        }
                    },
                    err_fn,
                    None,
                )
            }
            SampleFormat::U16 => {
                let resampler = Arc::clone(&resampler);
                device.build_input_stream(
                    &config,
                    move |data: &[u16], _| {
                        if !shared_cb.active.load(Ordering::Relaxed) {
                            return;
                        }
                        let f32_data: Vec<f32> = data
                            .iter()
                            .map(|&s| ((s as f32) - 32768.0) / 32768.0)
                            .collect();
                        let mut tmp = Vec::with_capacity(f32_data.len() / channels + 16);
                        let level = if let Ok(mut r) = resampler.lock() {
                            r.process_interleaved(&f32_data, &mut tmp)
                        } else {
                            0.0
                        };
                        shared_cb
                            .level_milli
                            .store((level * 1000.0) as u32, Ordering::Relaxed);
                        if let Ok(mut buf) = shared_cb.samples.lock() {
                            buf.extend_from_slice(&tmp);
                        }
                    },
                    err_fn,
                    None,
                )
            }
            other => {
                return Err(format!("Formato de áudio não suportado: {other:?}"));
            }
        }
        .map_err(|e| format!("Falha ao abrir microfone (verifique permissão de Microfone): {e}"))?;

        stream
            .play()
            .map_err(|e| format!("Falha ao iniciar captura do microfone: {e}"))?;

        Ok(Self {
            _stream: stream,
            shared,
        })
    }

    pub fn stop(&self) {
        self.shared.active.store(false, Ordering::Relaxed);
        self.shared.level_milli.store(0, Ordering::Relaxed);
    }
}

/// Compute RMS energy of a slice of samples.
pub fn rms_energy(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let sum_sq: f64 = samples.iter().map(|&s| (s as f64) * (s as f64)).sum();
    (sum_sq / (samples.len() as f64)).sqrt() as f32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resamples_48k_stereo_to_16k_mono() {
        let mut r = MonoResampler::new(48_000, 2);
        // 4800 stereo frames = 0.1s at 48kHz => ~1600 samples at 16kHz
        let mut input = vec![0.0_f32; 4800 * 2];
        for i in 0..4800 {
            let v = (i as f32 / 4800.0).sin() * 0.5;
            input[i * 2] = v;
            input[i * 2 + 1] = v;
        }
        let mut out = Vec::new();
        let lvl = r.process_interleaved(&input, &mut out);
        assert!((out.len() as isize - 1600).abs() <= 2);
        assert!(lvl > 0.1);
    }
}
