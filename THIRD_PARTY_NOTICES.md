# Third-Party Notices

**Jarvis** (repositório `jarvis-lite`) is open-source software authored by Eduardo Carezia / Automatiza AI and licensed under the [MIT License](./LICENSE).

It bundles or depends on the third-party open-source components below, each under its own permissive or file-level copyleft license:

| Component | How it is used | License |
| --- | --- | --- |
| [whatsmeow](https://github.com/tulir/whatsmeow) | Embedded WhatsApp multi-device protocol client in `services/whatsapp-service` | MPL-2.0 |
| [modernc.org/sqlite](https://gitlab.com/cznic/sqlite) | Pure-Go embedded SQLite driver in `services/whatsapp-service` | BSD-3-Clause |
| [Model Context Protocol TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) | Streamable HTTP & stdio MCP server in `packages/server` | MIT |
| [Tauri](https://tauri.app) v2 + `tauri-plugin-single-instance`, `tauri-plugin-global-shortcut`, `tauri-plugin-drag` / `drag` | Native desktop shell, Notch/Pill, Mini-TV PiP, and macOS Accessibility drag guide in `apps/desktop` | MIT OR Apache-2.0 |
| [windows-rs / windows-sys](https://github.com/microsoft/windows-rs) + [jpeg-encoder](https://github.com/vstrokelius/jpeg-encoder) | Clean-room Windows IUIAutomation, PrintWindow, WinRT OCR, DPI PerMonitorV2, and Job Object support | MIT OR Apache-2.0 |
| [Node.js](https://nodejs.org) | Bundled runtime inside self-contained desktop release builds | MIT |
| [ws](https://github.com/websockets/ws), [zod](https://zod.dev), [qrcode](https://github.com/soldair/node-qrcode), [jsonc-parser](https://github.com/microsoft/node-jsonc-parser), [smol-toml](https://github.com/squirrelchat/smol-toml), [esbuild](https://esbuild.github.io) | Local WebSocket bridge, validation, offline QR SVG, JSONC/TOML config installer, and bundling | MIT |
| [transcribe-rs](https://github.com/cjpais/transcribe-rs), [whisper.cpp](https://github.com/ggml-org/whisper.cpp) (`whisper-rs`), [ort](https://github.com/pykeio/ort), [cpal](https://github.com/RustAudio/cpal), [arboard](https://github.com/1Password/arboard) | Offline real-time speech-to-text microservice (`services/stt-service`) supporting Whisper (MIT), NVIDIA Canary 1B v2 & Parakeet v3 (CC-BY-4.0) | MIT / Apache-2.0 / Unlicense |
| [antirez/qwen-asr](https://github.com/antirez/qwen-asr) | Pure-C local inference engine (Apple Accelerate/NEON) for [Qwen3-ASR 1.7B & 0.6B](https://huggingface.co/Qwen/Qwen3-ASR-1.7B) Speech LLMs (Apache-2.0 weights) vendored in `services/stt-service/vendor/qwen-asr` | MIT |

## Zero AGPL / Zero Proprietary Upstream Code

This repository contains **zero** code derived from `EricTechPro/jarvis` or any AGPL-licensed repository. All source files in `packages/*`, `apps/*`, `services/*`, `docs/*`, and `scripts/*` are clean-room works by Eduardo Carezia / Automatiza AI.
