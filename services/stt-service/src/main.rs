// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

mod audio;
mod engine;
mod paste;
mod qwen_ffi;
mod streaming;

use audio::{list_input_devices, rms_energy, AudioCapture, TARGET_SAMPLE_RATE};
use base64::Engine as _;
use engine::LoadedEngine;
use paste::PasteSession;
use serde::{Deserialize, Serialize};
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use streaming::{build_context_prompt, clean_transcript, format_chunk_for_paste, local_agreement_split};

const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Energy threshold above which a 120ms frame counts as speech.
const SPEECH_RMS_THRESHOLD: f32 = 0.013;
/// Pause duration after speech that triggers an immediate real-time clause commit & paste.
/// 1150ms avoids breaking natural mid-sentence breaths while still pasting live as you finish a thought.
const PAUSE_COMMIT_MS: u128 = 1150;
/// Minimum active audio samples (0.60s) before attempting live inference.
const MIN_LIVE_SAMPLES: usize = (TARGET_SAMPLE_RATE as usize) * 6 / 10;
/// How often the live loop runs incremental inference while user speaks.
const LIVE_INFER_INTERVAL_MS: u128 = 720;
/// Maximum continuous speech window before forcing a LocalAgreement-2 commit (14s).
const MAX_CONTINUOUS_WINDOW_SAMPLES: usize = (TARGET_SAMPLE_RATE as usize) * 14;
/// Audio kept as tail after a forced continuous-speech commit (2.4s).
const CONTINUOUS_KEEP_TAIL_SAMPLES: usize = (TARGET_SAMPLE_RATE as usize) * 24 / 10;

#[derive(Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
enum Command {
    ListDevices,
    LoadModel {
        #[serde(rename = "modelId")]
        model_id: String,
        engine: String,
        #[serde(rename = "modelPath")]
        model_path: String,
    },
    UnloadModel,
    Start {
        #[serde(rename = "sessionId")]
        session_id: String,
        language: Option<String>,
        prompt: Option<String>,
        #[serde(rename = "inputDevice")]
        input_device: Option<String>,
        #[serde(rename = "pasteMode")]
        paste_mode: Option<String>,
        #[serde(rename = "preserveClipboard")]
        preserve_clipboard: Option<bool>,
    },
    StartStream {
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(rename = "inputDevice")]
        input_device: Option<String>,
        #[serde(rename = "preserveClipboard")]
        preserve_clipboard: Option<bool>,
    },
    PasteChunk {
        text: String,
    },
    ApplyDelta {
        backspaces: usize,
        text: String,
    },
    FinishStream {
        #[serde(rename = "clipboardOnlyText")]
        clipboard_only_text: Option<String>,
    },
    Stop,
    Cancel,
    Shutdown,
}

#[derive(Serialize)]
#[serde(tag = "event", rename_all = "snake_case")]
enum OutEvent {
    Ready {
        version: String,
        devices: Vec<String>,
    },
    Devices {
        devices: Vec<String>,
    },
    ModelLoading {
        #[serde(rename = "modelId")]
        model_id: String,
    },
    ModelLoaded {
        #[serde(rename = "modelId")]
        model_id: String,
    },
    ModelUnloaded,
    SessionStarted {
        #[serde(rename = "sessionId")]
        session_id: String,
    },
    AudioChunk {
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(rename = "pcm16Base64")]
        pcm16_base64: String,
        level: f32,
        #[serde(rename = "durationMs")]
        duration_ms: u64,
    },
    StreamStopped {
        #[serde(rename = "sessionId")]
        session_id: String,
        pasted: bool,
    },
    Live {
        #[serde(rename = "sessionId")]
        session_id: String,
        state: String,
        #[serde(rename = "committedText")]
        committed_text: String,
        #[serde(rename = "liveText")]
        live_text: String,
        #[serde(rename = "fullText")]
        full_text: String,
        level: f32,
        #[serde(rename = "durationMs")]
        duration_ms: u64,
    },
    SessionFinal {
        #[serde(rename = "sessionId")]
        session_id: String,
        text: String,
        #[serde(rename = "durationMs")]
        duration_ms: u64,
        pasted: bool,
    },
    SessionCancelled {
        #[serde(rename = "sessionId")]
        session_id: String,
    },
    Error {
        code: String,
        message: String,
    },
}

struct ProtocolWriter {
    inner: Mutex<Box<dyn Write + Send>>,
}

impl ProtocolWriter {
    fn new() -> Arc<Self> {
        #[cfg(unix)]
        let writer: Box<dyn Write + Send> = {
            use std::os::unix::io::FromRawFd;
            extern "C" {
                fn dup(fd: i32) -> i32;
                fn dup2(oldfd: i32, newfd: i32) -> i32;
            }
            unsafe {
                // Duplicate real stdout for JSON protocol and redirect fd 1 -> stderr (fd 2)
                // so C/C++ libraries (whisper.cpp / onnxruntime) can never corrupt NDJSON output.
                let proto_fd = dup(1);
                if proto_fd >= 0 {
                    dup2(2, 1);
                    Box::new(std::fs::File::from_raw_fd(proto_fd))
                } else {
                    Box::new(io::stdout())
                }
            }
        };
        #[cfg(not(unix))]
        let writer: Box<dyn Write + Send> = Box::new(io::stdout());

        Arc::new(Self {
            inner: Mutex::new(writer),
        })
    }

    fn emit(&self, ev: &OutEvent) {
        if let Ok(line) = serde_json::to_string(ev) {
            if let Ok(mut w) = self.inner.lock() {
                let _ = writeln!(w, "{line}");
                let _ = w.flush();
            }
        }
    }
}

enum WorkerMsg {
    ListDevices,
    LoadModel {
        model_id: String,
        engine: String,
        model_path: String,
    },
    UnloadModel,
    Start(StartParams),
    StartStream(StreamParams),
    Shutdown,
}

struct StreamParams {
    session_id: String,
    input_device: Option<String>,
    preserve_clipboard: bool,
}

struct StartParams {
    session_id: String,
    language: Option<String>,
    prompt: String,
    input_device: Option<String>,
    paste_mode: String,
    preserve_clipboard: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SessionSignal {
    Running,
    Stop,
    Cancel,
}

fn worker_loop(
    rx: Receiver<WorkerMsg>,
    signal: Arc<Mutex<SessionSignal>>,
    stream_paste: Arc<Mutex<Option<PasteSession>>>,
    proto: Arc<ProtocolWriter>,
) {
    let mut loaded: Option<(String, LoadedEngine)> = None;

    while let Ok(msg) = rx.recv() {
        match msg {
            WorkerMsg::ListDevices => {
                proto.emit(&OutEvent::Devices {
                    devices: list_input_devices(),
                });
            }
            WorkerMsg::LoadModel {
                model_id,
                engine,
                model_path,
            } => {
                proto.emit(&OutEvent::ModelLoading {
                    model_id: model_id.clone(),
                });
                match LoadedEngine::load(&engine, &PathBuf::from(&model_path)) {
                    Ok(eng) => {
                        loaded = Some((model_id.clone(), eng));
                        proto.emit(&OutEvent::ModelLoaded { model_id });
                    }
                    Err(e) => {
                        loaded = None;
                        proto.emit(&OutEvent::Error {
                            code: "MODEL_LOAD_FAILED".into(),
                            message: e,
                        });
                    }
                }
            }
            WorkerMsg::UnloadModel => {
                loaded = None;
                proto.emit(&OutEvent::ModelUnloaded);
            }
            WorkerMsg::Start(params) => {
                let Some((_, ref mut eng)) = loaded else {
                    proto.emit(&OutEvent::Error {
                        code: "MODEL_NOT_LOADED".into(),
                        message: "Nenhum modelo de voz carregado. Baixe e selecione um modelo na aba Ditado."
                            .into(),
                    });
                    continue;
                };

                if let Ok(mut s) = signal.lock() {
                    *s = SessionSignal::Running;
                }

                run_live_session(eng, params, &signal, &proto);
            }
            WorkerMsg::StartStream(params) => {
                if let Ok(mut s) = signal.lock() {
                    *s = SessionSignal::Running;
                }
                run_audio_stream_session(params, &signal, &stream_paste, &proto);
            }
            WorkerMsg::Shutdown => {
                break;
            }
        }
    }
}

fn run_audio_stream_session(
    params: StreamParams,
    signal: &Arc<Mutex<SessionSignal>>,
    stream_paste: &Arc<Mutex<Option<PasteSession>>>,
    proto: &Arc<ProtocolWriter>,
) {
    let capture = match AudioCapture::start(params.input_device.as_deref()) {
        Ok(c) => c,
        Err(e) => {
            proto.emit(&OutEvent::Error {
                code: "AUDIO_CAPTURE_FAILED".into(),
                message: e,
            });
            return;
        }
    };

    if let Ok(mut ps) = stream_paste.lock() {
        *ps = Some(PasteSession::begin(params.preserve_clipboard));
    }

    let started = Instant::now();
    proto.emit(&OutEvent::SessionStarted {
        session_id: params.session_id.clone(),
    });

    loop {
        let cur_sig = signal.lock().map(|s| *s).unwrap_or(SessionSignal::Stop);
        if cur_sig != SessionSignal::Running {
            break;
        }
        thread::sleep(Duration::from_millis(60));
        let samples = capture.shared.drain_all();
        let level = capture.shared.level();
        let duration_ms = started.elapsed().as_millis() as u64;
        if samples.is_empty() {
            continue;
        }
        let mut bytes = Vec::with_capacity(samples.len() * 2);
        for s in samples {
            let clamped = (s * 32767.0).clamp(-32768.0, 32767.0) as i16;
            bytes.extend_from_slice(&clamped.to_le_bytes());
        }
        let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
        proto.emit(&OutEvent::AudioChunk {
            session_id: params.session_id.clone(),
            pcm16_base64: encoded,
            level,
            duration_ms,
        });
    }

    capture.stop();
    // Flush any remaining captured samples before signaling stream stop
    let tail = capture.shared.drain_all();
    if !tail.is_empty() {
        let mut bytes = Vec::with_capacity(tail.len() * 2);
        for s in tail {
            let clamped = (s * 32767.0).clamp(-32768.0, 32767.0) as i16;
            bytes.extend_from_slice(&clamped.to_le_bytes());
        }
        let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
        proto.emit(&OutEvent::AudioChunk {
            session_id: params.session_id.clone(),
            pcm16_base64: encoded,
            level: 0.0,
            duration_ms: started.elapsed().as_millis() as u64,
        });
    }

    let pasted = stream_paste
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(|p| p.did_paste()))
        .unwrap_or(false);

    proto.emit(&OutEvent::StreamStopped {
        session_id: params.session_id,
        pasted,
    });
}

fn run_live_session(
    eng: &mut LoadedEngine,
    params: StartParams,
    signal: &Arc<Mutex<SessionSignal>>,
    proto: &Arc<ProtocolWriter>,
) {
    let capture = match AudioCapture::start(params.input_device.as_deref()) {
        Ok(c) => c,
        Err(e) => {
            proto.emit(&OutEvent::Error {
                code: "AUDIO_CAPTURE_FAILED".into(),
                message: e,
            });
            return;
        }
    };

    let started = Instant::now();
    let mut paste_session = PasteSession::begin(params.preserve_clipboard);
    let mut committed_text = String::new();
    let mut live_text = String::new();
    let mut prev_hyp = String::new();

    let mut last_infer_at = Instant::now();
    let mut last_emit_at = Instant::now();
    let mut last_speech_at: Option<Instant> = None;
    let mut saw_speech_in_window = false;
    let mut last_sample_count: usize = 0;

    let realtime_paste = params.paste_mode == "realtime";
    let clipboard_only = params.paste_mode == "clipboard_only";

    proto.emit(&OutEvent::SessionStarted {
        session_id: params.session_id.clone(),
    });

    loop {
        let cur_sig = signal.lock().map(|s| *s).unwrap_or(SessionSignal::Stop);
        if cur_sig != SessionSignal::Running {
            break;
        }

        thread::sleep(Duration::from_millis(60));

        let level = capture.shared.level();
        let duration_ms = started.elapsed().as_millis() as u64;
        let cur_samples = capture.shared.snapshot();

        // Check energy of the newest ~120ms slice to detect speech vs pause
        let recent_start = cur_samples.len().saturating_sub(1920);
        let recent_rms = rms_energy(&cur_samples[recent_start..]);
        if recent_rms >= SPEECH_RMS_THRESHOLD {
            last_speech_at = Some(Instant::now());
            saw_speech_in_window = true;
        }

        // Emit lightweight level updates every ~120ms so Notch waveform stays buttery smooth
        if last_emit_at.elapsed().as_millis() >= 120 {
            last_emit_at = Instant::now();
            let full_text = join_committed_and_live(&committed_text, &live_text);
            proto.emit(&OutEvent::Live {
                session_id: params.session_id.clone(),
                state: "listening".into(),
                committed_text: committed_text.clone(),
                live_text: live_text.clone(),
                full_text,
                level,
                duration_ms,
            });
        }

        // Decide whether to run live inference or pause-commit now
        let pause_elapsed_ms = last_speech_at
            .map(|t| t.elapsed().as_millis())
            .unwrap_or(0);
        let pause_ready = saw_speech_in_window
            && pause_elapsed_ms >= PAUSE_COMMIT_MS
            && cur_samples.len() >= MIN_LIVE_SAMPLES;
        let continuous_limit_hit =
            saw_speech_in_window && cur_samples.len() >= MAX_CONTINUOUS_WINDOW_SAMPLES;
        let periodic_ready = saw_speech_in_window
            && cur_samples.len() >= MIN_LIVE_SAMPLES
            && cur_samples.len() > last_sample_count + 3200
            && last_infer_at.elapsed().as_millis() >= LIVE_INFER_INTERVAL_MS;

        if !pause_ready && !continuous_limit_hit && !periodic_ready {
            // Trim dead leading silence so buffer doesn't grow while user hasn't started talking
            if !saw_speech_in_window && cur_samples.len() > TARGET_SAMPLE_RATE as usize {
                capture
                    .shared
                    .trim_front_keep_last((TARGET_SAMPLE_RATE as usize) / 4);
            }
            continue;
        }

        last_infer_at = Instant::now();
        last_sample_count = cur_samples.len();

        let prompt = build_context_prompt(&params.prompt, &committed_text);
        let raw_text = match eng.transcribe(&cur_samples, params.language.as_deref(), prompt.as_deref()) {
            Ok(t) => clean_transcript(&t, eng.is_whisper()),
            Err(e) => {
                eprintln!("[jarvis-stt] live infer error: {e}");
                continue;
            }
        };

        if pause_ready {
            // User paused naturally -> commit this entire clause immediately!
            let _ = capture.shared.drain_all();
            saw_speech_in_window = false;
            last_speech_at = None;
            last_sample_count = 0;
            prev_hyp.clear();
            live_text.clear();

            if !raw_text.is_empty() {
                let to_paste = format_chunk_for_paste(&committed_text, &raw_text);
                committed_text.push_str(&to_paste);
                if realtime_paste {
                    if let Err(e) = paste_session.paste_chunk(&to_paste) {
                        eprintln!("[jarvis-stt] realtime paste error: {e}");
                    }
                }
            }
        } else if continuous_limit_hit {
            // Long uninterrupted speech -> commit stable prefix via LocalAgreement-2 and keep trailing 2.2s
            let (stable, tail) = local_agreement_split(&prev_hyp, &raw_text);
            let chunk_to_commit = if !stable.is_empty() {
                stable
            } else {
                raw_text.clone()
            };
            capture
                .shared
                .trim_front_keep_last(CONTINUOUS_KEEP_TAIL_SAMPLES);
            last_sample_count = capture.shared.len();
            prev_hyp = tail.clone();
            live_text = tail;

            if !chunk_to_commit.is_empty() {
                let to_paste = format_chunk_for_paste(&committed_text, &chunk_to_commit);
                committed_text.push_str(&to_paste);
                if realtime_paste {
                    if let Err(e) = paste_session.paste_chunk(&to_paste) {
                        eprintln!("[jarvis-stt] continuous paste error: {e}");
                    }
                }
            }
        } else {
            // Live interim update while user is still speaking
            prev_hyp = raw_text.clone();
            live_text = raw_text;
        }

        let full_text = join_committed_and_live(&committed_text, &live_text);
        proto.emit(&OutEvent::Live {
            session_id: params.session_id.clone(),
            state: "listening".into(),
            committed_text: committed_text.clone(),
            live_text: live_text.clone(),
            full_text,
            level: capture.shared.level(),
            duration_ms: started.elapsed().as_millis() as u64,
        });
    }

    // Stop capturing audio immediately
    capture.stop();
    let final_sig = signal.lock().map(|s| *s).unwrap_or(SessionSignal::Stop);

    if final_sig == SessionSignal::Cancel {
        paste_session.finish();
        proto.emit(&OutEvent::SessionCancelled {
            session_id: params.session_id,
        });
        return;
    }

    // Final flush on remaining audio buffer
    let remaining = capture.shared.drain_all();
    let has_speech_tail =
        saw_speech_in_window || rms_energy(&remaining) >= SPEECH_RMS_THRESHOLD * 0.8;

    if has_speech_tail && remaining.len() >= 2400 {
        proto.emit(&OutEvent::Live {
            session_id: params.session_id.clone(),
            state: "transcribing".into(),
            committed_text: committed_text.clone(),
            live_text: live_text.clone(),
            full_text: join_committed_and_live(&committed_text, &live_text),
            level: 0.0,
            duration_ms: started.elapsed().as_millis() as u64,
        });

        let prompt = build_context_prompt(&params.prompt, &committed_text);
        if let Ok(raw_tail) =
            eng.transcribe(&remaining, params.language.as_deref(), prompt.as_deref())
        {
            let tail = clean_transcript(&raw_tail, eng.is_whisper());
            if !tail.is_empty() {
                let to_paste = format_chunk_for_paste(&committed_text, &tail);
                committed_text.push_str(&to_paste);
                if realtime_paste {
                    if let Err(e) = paste_session.paste_chunk(&to_paste) {
                        eprintln!("[jarvis-stt] final tail paste error: {e}");
                    }
                }
            }
        }
    }

    let final_text = committed_text.trim().to_string();
    if !final_text.is_empty() {
        if clipboard_only {
            if let Err(e) = paste_session.copy_only(&final_text) {
                eprintln!("[jarvis-stt] clipboard copy error: {e}");
            }
        } else if !realtime_paste {
            // "on_stop" mode: paste entire transcript cleanly in one shot
            if let Err(e) = paste_session.paste_chunk(&final_text) {
                eprintln!("[jarvis-stt] on_stop paste error: {e}");
            }
        }
    }

    let pasted = paste_session.did_paste();
    paste_session.finish();

    proto.emit(&OutEvent::SessionFinal {
        session_id: params.session_id,
        text: final_text,
        duration_ms: started.elapsed().as_millis() as u64,
        pasted,
    });
}

fn join_committed_and_live(committed: &str, live: &str) -> String {
    let c = committed.trim();
    let l = live.trim();
    match (c.is_empty(), l.is_empty()) {
        (true, true) => String::new(),
        (false, true) => c.to_string(),
        (true, false) => l.to_string(),
        (false, false) => format!("{c}{}", format_chunk_for_paste(c, l)),
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--version" || a == "-v") {
        println!("jarvis-stt {VERSION}");
        return;
    }

    let proto = ProtocolWriter::new();
    let (tx, rx): (Sender<WorkerMsg>, Receiver<WorkerMsg>) = mpsc::channel();
    let signal = Arc::new(Mutex::new(SessionSignal::Running));
    let stream_paste: Arc<Mutex<Option<PasteSession>>> = Arc::new(Mutex::new(None));

    let worker_signal = Arc::clone(&signal);
    let worker_paste = Arc::clone(&stream_paste);
    let worker_proto = Arc::clone(&proto);
    let worker = thread::spawn(move || {
        worker_loop(rx, worker_signal, worker_paste, worker_proto);
    });

    proto.emit(&OutEvent::Ready {
        version: VERSION.to_string(),
        devices: list_input_devices(),
    });

    let stdin = io::stdin();
    for line_res in stdin.lock().lines() {
        let Ok(line) = line_res else {
            break;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let cmd: Command = match serde_json::from_str(trimmed) {
            Ok(c) => c,
            Err(e) => {
                proto.emit(&OutEvent::Error {
                    code: "INVALID_COMMAND".into(),
                    message: format!("Comando JSON inválido: {e}"),
                });
                continue;
            }
        };

        match cmd {
            Command::ListDevices => {
                let _ = tx.send(WorkerMsg::ListDevices);
            }
            Command::LoadModel {
                model_id,
                engine,
                model_path,
            } => {
                let _ = tx.send(WorkerMsg::LoadModel {
                    model_id,
                    engine,
                    model_path,
                });
            }
            Command::UnloadModel => {
                let _ = tx.send(WorkerMsg::UnloadModel);
            }
            Command::Start {
                session_id,
                language,
                prompt,
                input_device,
                paste_mode,
                preserve_clipboard,
            } => {
                let _ = tx.send(WorkerMsg::Start(StartParams {
                    session_id,
                    language,
                    prompt: prompt.unwrap_or_default(),
                    input_device,
                    paste_mode: paste_mode.unwrap_or_else(|| "realtime".into()),
                    preserve_clipboard: preserve_clipboard.unwrap_or(true),
                }));
            }
            Command::StartStream {
                session_id,
                input_device,
                preserve_clipboard,
            } => {
                let _ = tx.send(WorkerMsg::StartStream(StreamParams {
                    session_id,
                    input_device,
                    preserve_clipboard: preserve_clipboard.unwrap_or(true),
                }));
            }
            Command::PasteChunk { text } => {
                if let Ok(mut guard) = stream_paste.lock() {
                    if let Some(ref mut ps) = *guard {
                        if let Err(e) = ps.paste_chunk(&text) {
                            eprintln!("[jarvis-stt] stream paste error: {e}");
                        }
                    } else {
                        let mut ps = PasteSession::begin(true);
                        if let Err(e) = ps.paste_chunk(&text) {
                            eprintln!("[jarvis-stt] ad-hoc paste error: {e}");
                        }
                        ps.finish();
                    }
                }
            }
            Command::ApplyDelta { backspaces, text } => {
                if let Ok(mut guard) = stream_paste.lock() {
                    if let Some(ref mut ps) = *guard {
                        if let Err(e) = ps.apply_delta(backspaces, &text) {
                            eprintln!("[jarvis-stt] stream delta error: {e}");
                        }
                    } else {
                        let mut ps = PasteSession::begin(true);
                        if let Err(e) = ps.apply_delta(backspaces, &text) {
                            eprintln!("[jarvis-stt] ad-hoc delta error: {e}");
                        }
                        ps.finish();
                    }
                }
            }
            Command::FinishStream { clipboard_only_text } => {
                if let Ok(mut s) = signal.lock() {
                    *s = SessionSignal::Stop;
                }
                if let Ok(mut guard) = stream_paste.lock() {
                    if let Some(mut ps) = guard.take() {
                        if let Some(txt) = clipboard_only_text.filter(|t| !t.is_empty()) {
                            let _ = ps.copy_only(&txt);
                        }
                        ps.finish();
                    }
                }
            }
            Command::Stop => {
                if let Ok(mut s) = signal.lock() {
                    *s = SessionSignal::Stop;
                }
            }
            Command::Cancel => {
                if let Ok(mut s) = signal.lock() {
                    *s = SessionSignal::Cancel;
                }
            }
            Command::Shutdown => {
                if let Ok(mut s) = signal.lock() {
                    *s = SessionSignal::Cancel;
                }
                let _ = tx.send(WorkerMsg::Shutdown);
                break;
            }
        }
    }

    if let Ok(mut s) = signal.lock() {
        *s = SessionSignal::Cancel;
    }
    let _ = tx.send(WorkerMsg::Shutdown);
    let _ = worker.join();
}
