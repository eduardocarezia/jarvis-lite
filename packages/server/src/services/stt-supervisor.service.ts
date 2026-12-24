// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import { execFile, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import {
  type SttCloudModelId,
  type SttConfig,
  type SttEngineId,
  type SttHistoryItem,
  type SttLifecycleState,
  type SttLiveSession,
  type SttModelDescriptor,
  type SttModelId,
  type SttPasteMode,
  type SttProviderMode,
  type SttStatusSnapshot,
  type SttTriggerMode,
} from "@jarvis-lite/shared";

interface ModelCatalogEntry {
  id: SttModelId;
  engine: SttEngineId;
  name: string;
  description: string;
  sizeMb: number;
  license: string;
  recommendedForPtBr?: boolean;
  kind: "single_file" | "tar_gz_dir" | "multi_file_dir";
  relativePath: string;
  url?: string;
  files?: Array<{ filename: string; url: string }>;
  readyMarker?: string;
}

export const STT_MODEL_CATALOG: readonly ModelCatalogEntry[] = [
  {
    id: "qwen3-asr-1.7b",
    engine: "qwen",
    name: "Qwen3-ASR 1.7B (Speech LLM)",
    description:
      "Melhor qualidade offline em PT-BR coloquial + termos em inglês, acentuação natural e zero alucinação de silêncio (Apple Accelerate/NEON).",
    sizeMb: 4485,
    license: "Apache-2.0",
    recommendedForPtBr: true,
    kind: "multi_file_dir",
    relativePath: "qwen3-asr-1.7b",
    readyMarker: "model-00001-of-00002.safetensors",
    files: [
      { filename: "config.json", url: "https://huggingface.co/Qwen/Qwen3-ASR-1.7B/resolve/main/config.json" },
      {
        filename: "generation_config.json",
        url: "https://huggingface.co/Qwen/Qwen3-ASR-1.7B/resolve/main/generation_config.json",
      },
      { filename: "vocab.json", url: "https://huggingface.co/Qwen/Qwen3-ASR-1.7B/resolve/main/vocab.json" },
      { filename: "merges.txt", url: "https://huggingface.co/Qwen/Qwen3-ASR-1.7B/resolve/main/merges.txt" },
      {
        filename: "model.safetensors.index.json",
        url: "https://huggingface.co/Qwen/Qwen3-ASR-1.7B/resolve/main/model.safetensors.index.json",
      },
      {
        filename: "model-00002-of-00002.safetensors",
        url: "https://huggingface.co/Qwen/Qwen3-ASR-1.7B/resolve/main/model-00002-of-00002.safetensors",
      },
      {
        filename: "model-00001-of-00002.safetensors",
        url: "https://huggingface.co/Qwen/Qwen3-ASR-1.7B/resolve/main/model-00001-of-00002.safetensors",
      },
    ],
  },
  {
    id: "qwen3-asr-0.6b",
    engine: "qwen",
    name: "Qwen3-ASR 0.6B (Speech LLM Rápido)",
    description: "LLM de voz leve (~1.8 GB) com boa pontuação em PT-BR e menor latência offline.",
    sizeMb: 1795,
    license: "Apache-2.0",
    kind: "multi_file_dir",
    relativePath: "qwen3-asr-0.6b",
    readyMarker: "model.safetensors",
    files: [
      { filename: "config.json", url: "https://huggingface.co/Qwen/Qwen3-ASR-0.6B/resolve/main/config.json" },
      {
        filename: "generation_config.json",
        url: "https://huggingface.co/Qwen/Qwen3-ASR-0.6B/resolve/main/generation_config.json",
      },
      { filename: "vocab.json", url: "https://huggingface.co/Qwen/Qwen3-ASR-0.6B/resolve/main/vocab.json" },
      { filename: "merges.txt", url: "https://huggingface.co/Qwen/Qwen3-ASR-0.6B/resolve/main/merges.txt" },
      {
        filename: "model.safetensors",
        url: "https://huggingface.co/Qwen/Qwen3-ASR-0.6B/resolve/main/model.safetensors",
      },
    ],
  },
  {
    id: "canary-1b-v2-int8",
    engine: "canary",
    name: "NVIDIA Canary 1B v2 (INT8)",
    description:
      "Encoder-decoder 1B com suporte oficial a PT-BR, pontuação/maiúsculas e números (ITN) nativos. Roda em macOS e Windows.",
    sizeMb: 982,
    license: "CC-BY-4.0",
    kind: "multi_file_dir",
    relativePath: "canary-1b-v2-int8",
    readyMarker: "encoder-model.int8.onnx",
    files: [
      {
        filename: "config.json",
        url: "https://huggingface.co/istupakov/canary-1b-v2-onnx/resolve/onnx-asr-v0.13/config.json",
      },
      {
        filename: "vocab.txt",
        url: "https://huggingface.co/istupakov/canary-1b-v2-onnx/resolve/onnx-asr-v0.13/vocab.txt",
      },
      {
        filename: "nemo128.onnx",
        url: "https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx/resolve/main/nemo128.onnx",
      },
      {
        filename: "decoder-model.int8.onnx",
        url: "https://huggingface.co/istupakov/canary-1b-v2-onnx/resolve/onnx-asr-v0.13/decoder-model.int8.onnx",
      },
      {
        filename: "encoder-model.int8.onnx",
        url: "https://huggingface.co/istupakov/canary-1b-v2-onnx/resolve/onnx-asr-v0.13/encoder-model.int8.onnx",
      },
    ],
  },
  {
    id: "whisper-large-v3-turbo-q5_0",
    engine: "whisper",
    name: "Whisper Large v3 Turbo",
    description: "Clássico leve (~574 MB) em Metal/CPU. Alternativa compacta offline.",
    sizeMb: 574,
    license: "MIT",
    kind: "single_file",
    relativePath: "ggml-large-v3-turbo-q5_0.bin",
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin",
  },
  {
    id: "whisper-small-q5_1",
    engine: "whisper",
    name: "Whisper Small (Leve)",
    description: "Download rápido (~190 MB) e consumo mínimo de RAM. Ideal para máquinas modestas.",
    sizeMb: 190,
    license: "MIT",
    kind: "single_file",
    relativePath: "ggml-small-q5_1.bin",
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin",
  },
  {
    id: "parakeet-tdt-0.6b-v3-int8",
    engine: "parakeet",
    name: "NVIDIA Parakeet TDT v3",
    description: "Velocidade extrema via ONNX (25 idiomas europeus com auto-detecção). Ótimo para ditado contínuo.",
    sizeMb: 670,
    license: "CC-BY-4.0",
    kind: "multi_file_dir",
    relativePath: "parakeet-tdt-0.6b-v3-int8",
    readyMarker: "encoder-model.int8.onnx",
    files: [
      {
        filename: "encoder-model.int8.onnx",
        url: "https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx/resolve/main/encoder-model.int8.onnx",
      },
      {
        filename: "decoder_joint-model.int8.onnx",
        url: "https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx/resolve/main/decoder_joint-model.int8.onnx",
      },
      {
        filename: "nemo128.onnx",
        url: "https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx/resolve/main/nemo128.onnx",
      },
      {
        filename: "vocab.txt",
        url: "https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx/resolve/main/vocab.txt",
      },
      {
        filename: "config.json",
        url: "https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx/resolve/main/config.json",
      },
    ],
  },
];

export const DEFAULT_STT_CONFIG: SttConfig = {
  enabled: true,
  provider: "local",
  cloudModel: "nova-3",
  shortcut: "Alt+Space",
  triggerMode: "smart",
  pasteMode: "realtime",
  preserveClipboard: true,
  modelId: process.platform === "win32" ? "canary-1b-v2-int8" : "qwen3-asr-1.7b",
  language: "pt",
  inputDevice: "",
  customVocabulary: "Jarvis, Automatiza AI, Antigravity, Tauri, Supabase, Next.js, TypeScript, WhatsApp",
  autoLoadOnStartup: true,
};

export interface SttSupervisorOptions {
  homeDir: string;
  modelsDir: string;
  configPath: string;
  historyPath: string;
  secretsPath?: string;
  binaryPath?: string;
  autoSpawn?: boolean;
  allowExternalEnvKeys?: boolean;
  onUpdate?: (snapshot: SttStatusSnapshot) => void;
  onLive?: (live: SttLiveSession | null, state: SttLifecycleState) => void;
}

interface WorkerEvent {
  event: string;
  version?: string;
  devices?: string[];
  modelId?: string;
  sessionId?: string;
  state?: "listening" | "transcribing";
  committedText?: string;
  liveText?: string;
  fullText?: string;
  pcm16Base64?: string;
  level?: number;
  durationMs?: number;
  text?: string;
  pasted?: boolean;
  code?: string;
  message?: string;
}

interface CloudSessionState {
  sessionId: string;
  ws: WebSocket;
  wsOpen: boolean;
  pendingChunks: Buffer[];
  committedText: string;
  liveText: string;
  /** Exact text currently typed into the focused input during realtime streaming */
  typedInInput: string;
  lastLiveSyncAt: number;
  liveSyncTimer: NodeJS.Timeout | null;
  startedAt: number;
  lastLevelEmitAt: number;
  pastedAny: boolean;
  stopping: boolean;
  cancelled: boolean;
  finalizeTimer: NodeJS.Timeout | null;
}

const VALID_PROVIDERS = new Set<SttProviderMode>(["cloud_deepgram", "local"]);
const VALID_CLOUD_MODELS = new Set<SttCloudModelId>(["nova-3", "nova-2"]);
const VALID_TRIGGER_MODES = new Set<SttTriggerMode>(["smart", "toggle", "hold"]);
const VALID_PASTE_MODES = new Set<SttPasteMode>(["realtime", "on_stop", "clipboard_only"]);
const VALID_MODEL_IDS = new Set<SttModelId>(STT_MODEL_CATALOG.map((m) => m.id));
const MAX_HISTORY_ITEMS = 50;

export function computeTextDelta(prev: string, next: string): { backspaces: number; insert: string } {
  const a = Array.from(prev);
  const b = Array.from(next);
  let i = 0;
  const minLen = Math.min(a.length, b.length);
  while (i < minLen && a[i] === b[i]) i += 1;
  return {
    backspaces: a.length - i,
    insert: b.slice(i).join(""),
  };
}

function formatChunkForPaste(alreadyCommitted: string, newChunk: string): string {
  const clean = newChunk.trim();
  if (!clean) return "";
  if (!alreadyCommitted) return clean;
  const first = clean[0] || "";
  if (/[.,;:!?)\]}]/.test(first)) return clean;
  return ` ${clean}`;
}

function joinCommittedAndLive(committed: string, live: string): string {
  const c = committed.trim();
  const l = live.trim();
  if (!c) return l;
  if (!l) return c;
  return `${c}${formatChunkForPaste(c, l)}`;
}

function maskKey(key: string): string {
  const k = key.trim();
  if (k.length <= 8) return "••••••••";
  return `${k.slice(0, 4)}…${k.slice(-4)}`;
}

function readEnvFileKey(filePath: string, keyName: string): string {
  try {
    if (!fs.existsSync(filePath)) return "";
    const raw = fs.readFileSync(filePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const k = trimmed.slice(0, eq).trim();
      if (k !== keyName) continue;
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1).trim();
      }
      if (val) return val;
    }
  } catch {
    // Ignore unreadable env file
  }
  return "";
}

function mapDeepgramLanguage(lang: string): string {
  const l = (lang || "pt").trim().toLowerCase();
  if (l === "pt" || l === "pt-br" || l === "pt_br") return "pt-BR";
  if (l === "en" || l === "en-us") return "en-US";
  if (l === "es") return "es";
  if (l === "auto") return "multi";
  return lang.trim() || "pt-BR";
}

export class SttSupervisorService {
  private readonly homeDir: string;
  private readonly modelsDir: string;
  private readonly configPath: string;
  private readonly historyPath: string;
  private readonly secretsPath: string;
  private readonly autoSpawn: boolean;
  private readonly allowExternalEnvKeys: boolean;
  private readonly onUpdate?: (snapshot: SttStatusSnapshot) => void;
  private readonly onLive?: (live: SttLiveSession | null, state: SttLifecycleState) => void;

  private binaryPath: string | null;
  private child: ChildProcess | null = null;
  private stopped = false;

  private config: SttConfig;
  private history: SttHistoryItem[] = [];
  private devices: string[] = [];
  private state: SttLifecycleState = "idle";
  private loadedModelId: SttModelId | null = null;
  private loadingModelId: SttModelId | null = null;
  private downloadingModelId: SttModelId | null = null;
  private downloadProgress = 0;
  private downloadMessage = "";
  private downloadAbort: AbortController | null = null;
  private lastError = "";
  private live: SttLiveSession | null = null;
  private cloudSession: CloudSessionState | null = null;

  private shortcutPressStartedAt = 0;
  private shortcutActivePress = false;
  private pendingReadyResolvers: Array<() => void> = [];
  private pendingModelLoadResolvers: Array<{ ok: () => void; fail: (err: Error) => void }> = [];
  private workerReady = false;

  constructor(opts: SttSupervisorOptions) {
    this.homeDir = opts.homeDir;
    this.modelsDir = opts.modelsDir;
    this.configPath = opts.configPath;
    this.historyPath = opts.historyPath;
    this.secretsPath = opts.secretsPath ?? path.join(opts.homeDir, "secrets", "stt-cloud.json");
    this.autoSpawn = opts.autoSpawn ?? process.env.JARVIS_NO_STT_SPAWN !== "1";
    this.allowExternalEnvKeys = opts.allowExternalEnvKeys ?? true;
    this.onUpdate = opts.onUpdate;
    this.onLive = opts.onLive;
    this.binaryPath = opts.binaryPath ?? this.findBinary();
    this.config = this.loadConfig();
    this.history = this.loadHistory();
  }

  getBinaryPath(): string | null {
    return this.binaryPath;
  }

  private findBinary(): string | null {
    const ext = process.platform === "win32" ? ".exe" : "";
    const binName = `jarvis-stt${ext}`;
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      process.env.JARVIS_STT_BIN,
      path.join(this.homeDir, "bin", binName),
      path.resolve(process.cwd(), "services/stt-service/target/release", binName),
      path.resolve(here, "../../../../services/stt-service/target/release", binName),
      path.resolve(here, "../bin", binName),
      path.resolve(here, binName),
    ].filter((p): p is string => Boolean(p && p.trim()));

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  }

  private resolveDeepgramKey(): { key: string; source: "saved" | "env" | "gemini_env" | "none" } {
    try {
      if (fs.existsSync(this.secretsPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.secretsPath, "utf8")) as { deepgramApiKey?: string };
        const saved = typeof parsed.deepgramApiKey === "string" ? parsed.deepgramApiKey.trim() : "";
        if (saved) return { key: saved, source: "saved" };
      }
    } catch {
      // Ignore corrupt secret file
    }

    if (this.allowExternalEnvKeys) {
      const envKey = (process.env.DEEPGRAM_API_KEY || "").trim();
      if (envKey) return { key: envKey, source: "env" };

      const geminiEnvPath = path.join(os.homedir(), ".gemini", ".env");
      const geminiKey = readEnvFileKey(geminiEnvPath, "DEEPGRAM_API_KEY");
      if (geminiKey) return { key: geminiKey, source: "gemini_env" };
    }

    return { key: "", source: "none" };
  }

  saveCloudKey(apiKey: string): SttStatusSnapshot {
    const trimmed = (apiKey || "").trim();
    fs.mkdirSync(path.dirname(this.secretsPath), { recursive: true });
    if (!trimmed) {
      try {
        fs.rmSync(this.secretsPath, { force: true });
      } catch {}
    } else {
      fs.writeFileSync(this.secretsPath, JSON.stringify({ deepgramApiKey: trimmed }, null, 2) + "\n", {
        encoding: "utf8",
        mode: 0o600,
      });
      try {
        fs.chmodSync(this.secretsPath, 0o600);
      } catch {}
    }
    this.lastError = "";
    this.emitUpdate();
    return this.getSnapshot();
  }

  private loadConfig(): SttConfig {
    const hasKey = this.resolveDeepgramKey().source !== "none";
    const defaultProvider: SttProviderMode = hasKey ? "cloud_deepgram" : "local";

    try {
      if (fs.existsSync(this.configPath)) {
        const raw = JSON.parse(fs.readFileSync(this.configPath, "utf8")) as Partial<SttConfig>;
        return {
          enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_STT_CONFIG.enabled,
          provider: raw.provider && VALID_PROVIDERS.has(raw.provider) ? raw.provider : defaultProvider,
          cloudModel:
            raw.cloudModel && VALID_CLOUD_MODELS.has(raw.cloudModel) ? raw.cloudModel : DEFAULT_STT_CONFIG.cloudModel,
          shortcut:
            typeof raw.shortcut === "string" && raw.shortcut.trim() ? raw.shortcut.trim() : DEFAULT_STT_CONFIG.shortcut,
          triggerMode:
            raw.triggerMode && VALID_TRIGGER_MODES.has(raw.triggerMode)
              ? raw.triggerMode
              : DEFAULT_STT_CONFIG.triggerMode,
          pasteMode:
            raw.pasteMode && VALID_PASTE_MODES.has(raw.pasteMode) ? raw.pasteMode : DEFAULT_STT_CONFIG.pasteMode,
          preserveClipboard:
            typeof raw.preserveClipboard === "boolean" ? raw.preserveClipboard : DEFAULT_STT_CONFIG.preserveClipboard,
          modelId: raw.modelId && VALID_MODEL_IDS.has(raw.modelId) ? raw.modelId : DEFAULT_STT_CONFIG.modelId,
          language:
            typeof raw.language === "string" && raw.language.trim() ? raw.language.trim() : DEFAULT_STT_CONFIG.language,
          inputDevice: typeof raw.inputDevice === "string" ? raw.inputDevice : "",
          customVocabulary:
            typeof raw.customVocabulary === "string" ? raw.customVocabulary : DEFAULT_STT_CONFIG.customVocabulary,
          autoLoadOnStartup:
            typeof raw.autoLoadOnStartup === "boolean" ? raw.autoLoadOnStartup : DEFAULT_STT_CONFIG.autoLoadOnStartup,
        };
      }
    } catch {
      // Fall back to defaults
    }
    return { ...DEFAULT_STT_CONFIG, provider: defaultProvider };
  }

  private saveConfig(): void {
    try {
      fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
      fs.writeFileSync(this.configPath, JSON.stringify(this.config, null, 2) + "\n", "utf8");
    } catch {
      // Best effort
    }
  }

  private loadHistory(): SttHistoryItem[] {
    try {
      if (fs.existsSync(this.historyPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.historyPath, "utf8"));
        if (Array.isArray(parsed)) return parsed.slice(0, MAX_HISTORY_ITEMS) as SttHistoryItem[];
      }
    } catch {
      // Ignore corrupt history
    }
    return [];
  }

  private saveHistory(): void {
    try {
      fs.mkdirSync(path.dirname(this.historyPath), { recursive: true });
      fs.writeFileSync(this.historyPath, JSON.stringify(this.history.slice(0, MAX_HISTORY_ITEMS), null, 2) + "\n", "utf8");
    } catch {
      // Best effort
    }
  }

  private getModelLocalPath(entry: ModelCatalogEntry): string {
    return path.join(this.modelsDir, entry.relativePath);
  }

  private isModelDownloaded(entry: ModelCatalogEntry): boolean {
    const target = this.getModelLocalPath(entry);
    try {
      if (entry.kind === "single_file") {
        const st = fs.statSync(target);
        return st.isFile() && st.size > 10 * 1024 * 1024;
      }
      if (entry.kind === "multi_file_dir" && entry.files) {
        return entry.files.every((f) => {
          const p = path.join(target, f.filename);
          return fs.existsSync(p) && fs.statSync(p).size > 0;
        });
      }
      if (entry.readyMarker) {
        return fs.existsSync(path.join(target, entry.readyMarker));
      }
      return fs.existsSync(target);
    } catch {
      return false;
    }
  }

  private buildModelsSnapshot(): SttModelDescriptor[] {
    return STT_MODEL_CATALOG.map((entry) => {
      const downloaded = this.isModelDownloaded(entry);
      const isDownloading = this.downloadingModelId === entry.id;
      return {
        id: entry.id,
        engine: entry.engine,
        name: entry.name,
        description: entry.description,
        sizeMb: entry.sizeMb,
        license: entry.license,
        recommendedForPtBr: entry.recommendedForPtBr,
        downloaded,
        downloading: isDownloading,
        downloadProgress: isDownloading ? this.downloadProgress : downloaded ? 100 : 0,
        localPath: downloaded ? this.getModelLocalPath(entry) : undefined,
      };
    });
  }

  getSnapshot(): SttStatusSnapshot {
    const models = this.buildModelsSnapshot();
    const binaryFound = Boolean(this.binaryPath && fs.existsSync(this.binaryPath));
    const dg = this.resolveDeepgramKey();
    return {
      available: binaryFound,
      binaryFound,
      serviceRunning: Boolean(this.child && !this.child.killed && this.workerReady),
      state: this.state,
      loadedModelId: this.loadedModelId,
      downloadingModelId: this.downloadingModelId,
      downloadProgress: this.downloadProgress,
      downloadMessage: this.downloadMessage || undefined,
      error: this.lastError || undefined,
      cloudKeyConfigured: dg.source !== "none",
      cloudKeySource: dg.source,
      cloudKeyMasked: dg.key ? maskKey(dg.key) : undefined,
      config: { ...this.config },
      models,
      devices: [...this.devices],
      live: this.live ? { ...this.live } : null,
      history: this.history.slice(0, 20),
    };
  }

  private emitUpdate(): void {
    this.onUpdate?.(this.getSnapshot());
  }

  private emitLive(): void {
    this.onLive?.(this.live ? { ...this.live } : null, this.state);
  }

  async start(): Promise<void> {
    this.stopped = false;
    fs.mkdirSync(this.modelsDir, { recursive: true });
    if (!this.binaryPath) {
      this.binaryPath = this.findBinary();
    }
    if (!this.autoSpawn || !this.binaryPath || !fs.existsSync(this.binaryPath)) {
      return;
    }

    await this.ensureWorkerRunning().catch((err) => {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.emitUpdate();
    });

    // Only pre-load heavy local weights into RAM when provider is "local"
    if (this.config.enabled && this.config.provider === "local" && this.config.autoLoadOnStartup) {
      const entry = STT_MODEL_CATALOG.find((m) => m.id === this.config.modelId);
      if (entry && this.isModelDownloaded(entry)) {
        void this.ensureModelLoaded(entry.id).catch(() => {});
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.cleanupCloudSession();
    if (this.downloadAbort) {
      this.downloadAbort.abort();
      this.downloadAbort = null;
    }
    if (this.child) {
      try {
        this.sendCommand({ cmd: "shutdown" });
      } catch {
        // Ignore
      }
      const proc = this.child;
      this.child = null;
      this.workerReady = false;
      setTimeout(() => {
        try {
          if (!proc.killed) proc.kill("SIGKILL");
        } catch {}
      }, 800).unref?.();
    }
  }

  private async ensureWorkerRunning(): Promise<void> {
    if (this.child && !this.child.killed && this.workerReady) return;
    if (!this.binaryPath) this.binaryPath = this.findBinary();
    if (!this.binaryPath || !fs.existsSync(this.binaryPath)) {
      throw new Error("Binário local jarvis-stt não encontrado. Execute pnpm run build:stt.");
    }

    if (!this.child || this.child.killed) {
      this.workerReady = false;
      const proc = spawn(this.binaryPath, ["serve"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      this.child = proc;

      if (proc.stdout) {
        const rl = readline.createInterface({ input: proc.stdout });
        rl.on("line", (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          try {
            const ev = JSON.parse(trimmed) as WorkerEvent;
            this.handleWorkerEvent(ev);
          } catch {
            process.stderr.write(`[stt] stdout não-JSON: ${trimmed}\n`);
          }
        });
      }

      proc.stderr?.on("data", (chunk) => {
        const text = String(chunk).trim();
        if (text) process.stderr.write(`[stt] ${text}\n`);
      });

      proc.on("exit", (code) => {
        if (this.child === proc) {
          this.child = null;
          this.workerReady = false;
          this.loadedModelId = null;
          this.loadingModelId = null;
          this.cleanupCloudSession();
          if (this.live) {
            this.live = null;
            this.emitLive();
          }
          if (!this.stopped) {
            this.state = code && code !== 0 ? "error" : "idle";
            if (code && code !== 0 && !this.lastError) {
              this.lastError = `Serviço de voz encerrou inesperadamente (código ${code}).`;
            }
            for (const p of this.pendingModelLoadResolvers.splice(0)) {
              p.fail(new Error(this.lastError || "Serviço de voz reiniciado."));
            }
            this.emitUpdate();
          }
        }
      });
    }

    if (!this.workerReady) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error("Tempo esgotado aguardando inicialização do serviço de voz local."));
        }, 6000);
        this.pendingReadyResolvers.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  private sendCommand(payload: Record<string, unknown>): void {
    if (!this.child || !this.child.stdin || this.child.killed) {
      throw new Error("Serviço de voz local não está em execução.");
    }
    this.child.stdin.write(JSON.stringify(payload) + "\n");
  }

  private handleWorkerEvent(ev: WorkerEvent): void {
    switch (ev.event) {
      case "ready": {
        this.workerReady = true;
        if (Array.isArray(ev.devices)) this.devices = ev.devices;
        this.lastError = "";
        for (const r of this.pendingReadyResolvers.splice(0)) r();
        this.emitUpdate();
        break;
      }
      case "devices": {
        if (Array.isArray(ev.devices)) this.devices = ev.devices;
        this.emitUpdate();
        break;
      }
      case "model_loading": {
        this.state = "loading_model";
        this.loadingModelId = (ev.modelId as SttModelId) ?? this.loadingModelId;
        this.lastError = "";
        this.emitUpdate();
        break;
      }
      case "model_loaded": {
        this.loadedModelId = (ev.modelId as SttModelId) ?? this.loadingModelId;
        this.loadingModelId = null;
        if (this.state === "loading_model") this.state = "idle";
        this.lastError = "";
        for (const p of this.pendingModelLoadResolvers.splice(0)) p.ok();
        this.emitUpdate();
        break;
      }
      case "model_unloaded": {
        this.loadedModelId = null;
        this.loadingModelId = null;
        if (this.state === "loading_model") this.state = "idle";
        this.emitUpdate();
        break;
      }
      case "session_started": {
        this.state = "listening";
        this.lastError = "";
        this.live = {
          sessionId: ev.sessionId || crypto.randomUUID(),
          state: "listening",
          committedText: "",
          liveText: "",
          fullText: "",
          level: 0,
          durationMs: 0,
          startedAt: Date.now(),
        };
        this.emitLive();
        this.emitUpdate();
        break;
      }
      case "audio_chunk": {
        const cs = this.cloudSession;
        if (!cs || cs.sessionId !== ev.sessionId || cs.cancelled) break;
        if (ev.pcm16Base64) {
          const buf = Buffer.from(ev.pcm16Base64, "base64");
          if (cs.wsOpen && cs.ws.readyState === WebSocket.OPEN) {
            cs.ws.send(buf);
          } else if (cs.pendingChunks.length < 120) {
            cs.pendingChunks.push(buf);
          }
        }
        const now = Date.now();
        if (this.live && now - cs.lastLevelEmitAt >= 100) {
          cs.lastLevelEmitAt = now;
          this.live.level = typeof ev.level === "number" ? ev.level : 0;
          this.live.durationMs = typeof ev.durationMs === "number" ? ev.durationMs : now - cs.startedAt;
          this.emitLive();
        }
        break;
      }
      case "stream_stopped": {
        const cs = this.cloudSession;
        if (!cs || cs.sessionId !== ev.sessionId) break;
        if (cs.cancelled) {
          this.finalizeCloudSession(true);
          break;
        }
        // Tell Deepgram to flush any remaining audio and close cleanly
        if (cs.wsOpen && cs.ws.readyState === WebSocket.OPEN) {
          try {
            cs.ws.send(JSON.stringify({ type: "Finalize" }));
            cs.ws.send(JSON.stringify({ type: "CloseStream" }));
          } catch {}
        }
        if (!cs.finalizeTimer) {
          cs.finalizeTimer = setTimeout(() => {
            this.finalizeCloudSession(false);
          }, 900);
        }
        break;
      }
      case "live": {
        const nextState = ev.state === "transcribing" ? "transcribing" : "listening";
        this.state = nextState;
        this.live = {
          sessionId: ev.sessionId || this.live?.sessionId || "",
          state: nextState,
          committedText: ev.committedText ?? this.live?.committedText ?? "",
          liveText: ev.liveText ?? "",
          fullText: ev.fullText ?? joinCommittedAndLive(ev.committedText ?? "", ev.liveText ?? ""),
          level: typeof ev.level === "number" ? ev.level : 0,
          durationMs: typeof ev.durationMs === "number" ? ev.durationMs : 0,
          startedAt: this.live?.startedAt ?? Date.now(),
        };
        this.emitLive();
        break;
      }
      case "session_final": {
        const finalText = (ev.text ?? "").trim();
        this.live = null;
        this.state = "idle";
        this.shortcutActivePress = false;
        if (finalText) {
          this.pushHistoryItem({
            id: ev.sessionId || crypto.randomUUID(),
            timestamp: Date.now(),
            text: finalText,
            modelId: this.loadedModelId ?? this.config.modelId,
            durationMs: ev.durationMs ?? 0,
            pasted: Boolean(ev.pasted),
          });
        }
        this.emitLive();
        this.emitUpdate();
        break;
      }
      case "session_cancelled": {
        this.live = null;
        this.state = "idle";
        this.shortcutActivePress = false;
        this.emitLive();
        this.emitUpdate();
        break;
      }
      case "error": {
        const msg = ev.message || "Erro no serviço de reconhecimento de voz local.";
        this.lastError = msg;
        if (this.state === "loading_model") {
          this.loadingModelId = null;
          for (const p of this.pendingModelLoadResolvers.splice(0)) p.fail(new Error(msg));
        }
        this.cleanupCloudSession();
        if (this.live) {
          this.live = null;
          this.emitLive();
        }
        this.state = "error";
        this.emitUpdate();
        break;
      }
    }
  }

  private pushHistoryItem(item: SttHistoryItem): void {
    this.history.unshift(item);
    if (this.history.length > MAX_HISTORY_ITEMS) this.history.length = MAX_HISTORY_ITEMS;
    this.saveHistory();
  }

  private cleanupCloudSession(): void {
    const cs = this.cloudSession;
    if (!cs) return;
    this.cloudSession = null;
    if (cs.liveSyncTimer) {
      clearTimeout(cs.liveSyncTimer);
      cs.liveSyncTimer = null;
    }
    if (cs.finalizeTimer) {
      clearTimeout(cs.finalizeTimer);
      cs.finalizeTimer = null;
    }
    try {
      if (cs.ws.readyState === WebSocket.OPEN || cs.ws.readyState === WebSocket.CONNECTING) {
        cs.ws.close();
      }
    } catch {}
  }

  private syncCloudRealtimeInput(cs: CloudSessionState, immediate: boolean): void {
    if (this.config.pasteMode !== "realtime" || cs.cancelled) return;
    if (!this.child || !this.workerReady) return;

    const flush = () => {
      if (cs.liveSyncTimer) {
        clearTimeout(cs.liveSyncTimer);
        cs.liveSyncTimer = null;
      }
      if (cs.cancelled || !this.child || !this.workerReady) return;
      const target = joinCommittedAndLive(cs.committedText, cs.liveText);
      if (target === cs.typedInInput) return;
      const { backspaces, insert } = computeTextDelta(cs.typedInInput, target);
      if (backspaces === 0 && !insert) return;
      try {
        this.sendCommand({ cmd: "apply_delta", backspaces, text: insert });
        cs.typedInInput = target;
        cs.lastLiveSyncAt = Date.now();
        cs.pastedAny = true;
      } catch {}
    };

    if (immediate) {
      flush();
      return;
    }

    const elapsed = Date.now() - cs.lastLiveSyncAt;
    if (elapsed >= 120) {
      flush();
    } else if (!cs.liveSyncTimer) {
      cs.liveSyncTimer = setTimeout(flush, Math.max(25, 120 - elapsed));
    }
  }

  private finalizeCloudSession(cancelled: boolean): void {
    const cs = this.cloudSession;
    if (!cs) return;
    this.cloudSession = null;
    if (cs.liveSyncTimer) {
      clearTimeout(cs.liveSyncTimer);
      cs.liveSyncTimer = null;
    }
    if (cs.finalizeTimer) {
      clearTimeout(cs.finalizeTimer);
      cs.finalizeTimer = null;
    }
    try {
      if (cs.ws.readyState === WebSocket.OPEN || cs.ws.readyState === WebSocket.CONNECTING) {
        cs.ws.close();
      }
    } catch {}

    // Include any trailing interim text if Deepgram closed before promoting it to is_final
    let finalText = cs.committedText;
    if (!cancelled && cs.liveText.trim()) {
      const tailPaste = formatChunkForPaste(finalText, cs.liveText);
      finalText += tailPaste;
    }
    finalText = finalText.trim();

    if (!cancelled && this.config.pasteMode === "realtime" && finalText !== cs.typedInInput && this.child && this.workerReady) {
      const { backspaces, insert } = computeTextDelta(cs.typedInInput, finalText);
      if (backspaces > 0 || insert) {
        try {
          this.sendCommand({ cmd: "apply_delta", backspaces, text: insert });
          cs.typedInInput = finalText;
          cs.pastedAny = true;
        } catch {}
      }
    }

    let clipboardOnlyText: string | null = null;
    if (!cancelled && finalText) {
      if (this.config.pasteMode === "clipboard_only") {
        clipboardOnlyText = finalText;
      } else if (this.config.pasteMode === "on_stop" && this.child && this.workerReady) {
        try {
          this.sendCommand({ cmd: "paste_chunk", text: finalText });
          cs.pastedAny = true;
        } catch {}
      }
    }

    if (this.child && this.workerReady) {
      try {
        this.sendCommand({ cmd: "finish_stream", clipboardOnlyText });
      } catch {}
    }

    const durationMs = Date.now() - cs.startedAt;
    this.live = null;
    this.state = "idle";
    this.shortcutActivePress = false;

    if (!cancelled && finalText) {
      this.pushHistoryItem({
        id: cs.sessionId,
        timestamp: Date.now(),
        text: finalText,
        modelId: `deepgram:${this.config.cloudModel}`,
        durationMs,
        pasted: cs.pastedAny,
      });
    }
    this.emitLive();
    this.emitUpdate();
  }

  private async startDeepgramCloudSession(): Promise<SttStatusSnapshot> {
    const dg = this.resolveDeepgramKey();
    if (!dg.key) {
      this.lastError = "Configure sua chave da Deepgram na aba Ditado (ou defina DEEPGRAM_API_KEY).";
      this.state = "error";
      this.emitUpdate();
      throw new Error(this.lastError);
    }

    await this.ensureWorkerRunning();
    if (this.loadedModelId && this.child && this.workerReady) {
      try {
        this.sendCommand({ cmd: "unload_model" });
      } catch {}
      this.loadedModelId = null;
    }
    const sessionId = crypto.randomUUID();
    const model = this.config.cloudModel || "nova-3";
    const language = mapDeepgramLanguage(this.config.language);

    const params = new URLSearchParams({
      model,
      language,
      encoding: "linear16",
      sample_rate: "16000",
      channels: "1",
      smart_format: "true",
      punctuate: "true",
      interim_results: "true",
      endpointing: "350",
    });

    const wsUrl = `wss://api.deepgram.com/v1/listen?${params.toString()}`;
    const ws = new WebSocket(wsUrl, {
      headers: {
        Authorization: `Token ${dg.key}`,
      },
    });

    const cs: CloudSessionState = {
      sessionId,
      ws,
      wsOpen: false,
      pendingChunks: [],
      committedText: "",
      liveText: "",
      typedInInput: "",
      lastLiveSyncAt: 0,
      liveSyncTimer: null,
      startedAt: Date.now(),
      lastLevelEmitAt: 0,
      pastedAny: false,
      stopping: false,
      cancelled: false,
      finalizeTimer: null,
    };
    this.cloudSession = cs;

    const failCloudSession = (message: string) => {
      if (this.cloudSession !== cs) return;
      this.lastError = message;
      if (this.child && this.workerReady) {
        try {
          this.sendCommand({ cmd: "finish_stream", clipboardOnlyText: null });
        } catch {}
      }
      this.cleanupCloudSession();
      this.live = null;
      this.state = "error";
      this.shortcutActivePress = false;
      this.emitLive();
      this.emitUpdate();
    };

    ws.on("open", () => {
      if (this.cloudSession !== cs) return;
      cs.wsOpen = true;
      for (const chunk of cs.pendingChunks.splice(0)) {
        if (ws.readyState === WebSocket.OPEN) ws.send(chunk);
      }
    });

    ws.on("unexpected-response", (_req, res) => {
      let body = "";
      res.on("data", (d) => {
        body += String(d);
      });
      res.on("end", () => {
        const detail = body.trim().slice(0, 180);
        failCloudSession(
          `Deepgram recusou a conexão (HTTP ${res.statusCode || "?"})${detail ? `: ${detail}` : " — verifique sua DEEPGRAM_API_KEY."}`,
        );
      });
    });

    ws.on("message", (data) => {
      if (this.cloudSession !== cs || cs.cancelled) return;
      try {
        const msg = JSON.parse(String(data)) as {
          type?: string;
          is_final?: boolean;
          speech_final?: boolean;
          channel?: { alternatives?: Array<{ transcript?: string }> };
        };
        if (msg.type !== "Results") return;
        const transcript = String(msg.channel?.alternatives?.[0]?.transcript || "").trim();

        if (msg.is_final) {
          cs.liveText = "";
          if (transcript) {
            const toPaste = formatChunkForPaste(cs.committedText, transcript);
            cs.committedText += toPaste;
          }
          this.syncCloudRealtimeInput(cs, true);
        } else if (transcript) {
          cs.liveText = transcript;
          this.syncCloudRealtimeInput(cs, false);
        }

        if (this.live) {
          this.live.committedText = cs.committedText.trim();
          this.live.liveText = cs.liveText;
          this.live.fullText = joinCommittedAndLive(cs.committedText, cs.liveText);
          this.live.durationMs = Date.now() - cs.startedAt;
          this.emitLive();
        }
      } catch {
        // Ignore non-JSON frames
      }
    });

    ws.on("error", (err) => {
      failCloudSession(`Erro na conexão Deepgram (${model}): ${err.message || String(err)}`);
    });

    ws.on("close", (code) => {
      if (this.cloudSession !== cs) return;
      if (cs.stopping || cs.cancelled) {
        this.finalizeCloudSession(cs.cancelled);
      } else if (!cs.wsOpen) {
        failCloudSession(`Conexão Deepgram encerrada antes de abrir (código ${code}). Verifique sua internet ou chave da API.`);
      } else {
        // Unexpected close mid-session: finalize gracefully so audio capture & Notch never stay stuck
        this.finalizeCloudSession(false);
      }
    });

    this.sendCommand({
      cmd: "start_stream",
      sessionId,
      inputDevice: this.config.inputDevice || null,
      preserveClipboard: this.config.preserveClipboard,
    });

    return this.getSnapshot();
  }

  async refreshDevices(): Promise<string[]> {
    await this.ensureWorkerRunning();
    this.sendCommand({ cmd: "list_devices" });
    await new Promise((r) => setTimeout(r, 150));
    return [...this.devices];
  }

  async updateConfig(patch: Partial<SttConfig>): Promise<SttStatusSnapshot> {
    const prevModel = this.config.modelId;
    const prevProvider = this.config.provider;
    const next: SttConfig = {
      ...this.config,
      enabled: typeof patch.enabled === "boolean" ? patch.enabled : this.config.enabled,
      provider: patch.provider && VALID_PROVIDERS.has(patch.provider) ? patch.provider : this.config.provider,
      cloudModel:
        patch.cloudModel && VALID_CLOUD_MODELS.has(patch.cloudModel) ? patch.cloudModel : this.config.cloudModel,
      shortcut:
        typeof patch.shortcut === "string" && patch.shortcut.trim() ? patch.shortcut.trim() : this.config.shortcut,
      triggerMode:
        patch.triggerMode && VALID_TRIGGER_MODES.has(patch.triggerMode) ? patch.triggerMode : this.config.triggerMode,
      pasteMode: patch.pasteMode && VALID_PASTE_MODES.has(patch.pasteMode) ? patch.pasteMode : this.config.pasteMode,
      preserveClipboard:
        typeof patch.preserveClipboard === "boolean" ? patch.preserveClipboard : this.config.preserveClipboard,
      modelId: patch.modelId && VALID_MODEL_IDS.has(patch.modelId) ? patch.modelId : this.config.modelId,
      language:
        typeof patch.language === "string" && patch.language.trim() ? patch.language.trim() : this.config.language,
      inputDevice: typeof patch.inputDevice === "string" ? patch.inputDevice : this.config.inputDevice,
      customVocabulary:
        typeof patch.customVocabulary === "string" ? patch.customVocabulary : this.config.customVocabulary,
      autoLoadOnStartup:
        typeof patch.autoLoadOnStartup === "boolean" ? patch.autoLoadOnStartup : this.config.autoLoadOnStartup,
    };

    this.config = next;
    this.saveConfig();
    this.lastError = "";

    if (this.child && this.workerReady) {
      if (next.provider === "cloud_deepgram" && this.loadedModelId) {
        // Free local model RAM when switching to cloud mode
        try {
          this.sendCommand({ cmd: "unload_model" });
        } catch {}
        this.loadedModelId = null;
      } else if (next.provider === "local" && (next.modelId !== prevModel || prevProvider !== "local")) {
        const entry = STT_MODEL_CATALOG.find((m) => m.id === next.modelId);
        if (entry && this.isModelDownloaded(entry)) {
          void this.ensureModelLoaded(entry.id).catch(() => {});
        }
      }
    }

    this.emitUpdate();
    return this.getSnapshot();
  }

  async ensureModelLoaded(modelId: SttModelId): Promise<void> {
    const entry = STT_MODEL_CATALOG.find((m) => m.id === modelId);
    if (!entry) throw new Error(`Modelo desconhecido: ${modelId}`);
    if (!this.isModelDownloaded(entry)) {
      throw new Error(`Modelo "${entry.name}" ainda não foi baixado. Clique em Baixar na aba Ditado.`);
    }
    await this.ensureWorkerRunning();
    if (this.loadedModelId === modelId) return;

    const modelPath = this.getModelLocalPath(entry);
    this.loadingModelId = modelId;
    this.state = "loading_model";
    this.emitUpdate();

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Tempo esgotado carregando modelo ${entry.name}.`));
      }, 90_000);
      this.pendingModelLoadResolvers.push({
        ok: () => {
          clearTimeout(timer);
          resolve();
        },
        fail: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.sendCommand({
        cmd: "load_model",
        modelId: entry.id,
        engine: entry.engine,
        modelPath,
      });
    });
  }

  async downloadModel(modelId: SttModelId): Promise<SttStatusSnapshot> {
    const entry = STT_MODEL_CATALOG.find((m) => m.id === modelId);
    if (!entry) throw new Error(`Modelo desconhecido: ${modelId}`);
    if (this.downloadingModelId) {
      throw new Error(`Já existe um download em andamento (${this.downloadingModelId}).`);
    }

    fs.mkdirSync(this.modelsDir, { recursive: true });
    this.downloadingModelId = modelId;
    this.downloadProgress = 0;
    this.downloadMessage = `Baixando ${entry.name}...`;
    this.state = "downloading";
    this.lastError = "";
    this.downloadAbort = new AbortController();
    this.emitUpdate();

    const signal = this.downloadAbort.signal;

    try {
      if (entry.kind === "single_file" && entry.url) {
        const dest = this.getModelLocalPath(entry);
        await this.downloadFileWithProgress(entry.url, dest, signal, (pct) => {
          this.downloadProgress = pct;
          this.downloadMessage = `Baixando ${entry.name} (${pct}%)`;
          this.emitUpdate();
        });
      } else if (entry.kind === "multi_file_dir" && entry.files) {
        const dir = this.getModelLocalPath(entry);
        fs.mkdirSync(dir, { recursive: true });
        const totalFiles = entry.files.length;
        for (let i = 0; i < totalFiles; i += 1) {
          const f = entry.files[i]!;
          const dest = path.join(dir, f.filename);
          const basePct = Math.round((i / totalFiles) * 100);
          await this.downloadFileWithProgress(f.url, dest, signal, (filePct) => {
            const overall = Math.min(99, Math.round(basePct + filePct / totalFiles));
            this.downloadProgress = overall;
            this.downloadMessage = `Baixando ${entry.name} (${i + 1}/${totalFiles} · ${overall}%)`;
            this.emitUpdate();
          });
        }
      }

      this.downloadingModelId = null;
      this.downloadProgress = 100;
      this.downloadMessage = "";
      this.downloadAbort = null;
      this.state = "idle";
      this.config.modelId = modelId;
      this.saveConfig();
      this.emitUpdate();

      if (this.config.provider === "local" && this.binaryPath && fs.existsSync(this.binaryPath)) {
        void this.ensureModelLoaded(modelId).catch(() => {});
      }
      return this.getSnapshot();
    } catch (err) {
      this.downloadingModelId = null;
      this.downloadProgress = 0;
      this.downloadMessage = "";
      this.downloadAbort = null;
      const aborted = signal.aborted;
      this.state = aborted ? "idle" : "error";
      this.lastError = aborted ? "" : err instanceof Error ? err.message : String(err);
      this.emitUpdate();
      if (!aborted) throw err;
      return this.getSnapshot();
    }
  }

  cancelDownload(): SttStatusSnapshot {
    if (this.downloadAbort) {
      this.downloadAbort.abort();
    }
    return this.getSnapshot();
  }

  async deleteModel(modelId: SttModelId): Promise<SttStatusSnapshot> {
    const entry = STT_MODEL_CATALOG.find((m) => m.id === modelId);
    if (!entry) throw new Error(`Modelo desconhecido: ${modelId}`);
    if (this.downloadingModelId === modelId) {
      this.cancelDownload();
    }
    if (this.loadedModelId === modelId && this.child && this.workerReady) {
      try {
        this.sendCommand({ cmd: "unload_model" });
      } catch {}
      this.loadedModelId = null;
    }
    const target = this.getModelLocalPath(entry);
    fs.rmSync(target, { recursive: true, force: true });
    this.emitUpdate();
    return this.getSnapshot();
  }

  private async downloadFileWithProgress(
    url: string,
    destPath: string,
    signal: AbortSignal,
    onProgress: (pct: number) => void,
  ): Promise<void> {
    const tmpPath = `${destPath}.part`;
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const res = await fetch(url, { redirect: "follow", signal });
    if (!res.ok || !res.body) {
      throw new Error(`Falha ao baixar modelo (HTTP ${res.status}).`);
    }
    const total = Number(res.headers.get("content-length") || "0");
    let received = 0;
    let lastPct = -1;

    const out = fs.createWriteStream(tmpPath);
    const reader = res.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          received += value.byteLength;
          if (!out.write(Buffer.from(value))) {
            await new Promise<void>((r) => out.once("drain", r));
          }
          if (total > 0) {
            const pct = Math.min(99, Math.floor((received / total) * 100));
            if (pct !== lastPct) {
              lastPct = pct;
              onProgress(pct);
            }
          }
        }
      }
      await new Promise<void>((resolve, reject) => {
        out.end((err?: Error | null) => (err ? reject(err) : resolve()));
      });
      fs.renameSync(tmpPath, destPath);
      onProgress(100);
    } catch (err) {
      out.destroy();
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {}
      throw err;
    }
  }

  async startDictation(): Promise<SttStatusSnapshot> {
    if (!this.config.enabled) {
      throw new Error("Ditado está desativado nas configurações.");
    }
    if (this.state === "listening" || this.state === "transcribing") {
      return this.getSnapshot();
    }

    if (this.config.provider === "cloud_deepgram") {
      return this.startDeepgramCloudSession();
    }

    if (this.downloadingModelId) {
      throw new Error("Aguarde o download do modelo de voz terminar.");
    }
    const entry = STT_MODEL_CATALOG.find((m) => m.id === this.config.modelId);
    if (!entry || !this.isModelDownloaded(entry)) {
      this.lastError = "Baixe um modelo de voz local na aba Ditado antes de usar o atalho (ou mude para Nuvem Deepgram Nova-3).";
      this.state = "error";
      this.emitUpdate();
      throw new Error(this.lastError);
    }

    await this.ensureModelLoaded(entry.id);
    const sessionId = crypto.randomUUID();
    this.sendCommand({
      cmd: "start",
      sessionId,
      language: this.config.language,
      prompt: this.config.customVocabulary,
      inputDevice: this.config.inputDevice || null,
      pasteMode: this.config.pasteMode,
      preserveClipboard: this.config.preserveClipboard,
    });
    return this.getSnapshot();
  }

  async stopDictation(): Promise<SttStatusSnapshot> {
    if (!this.child || !this.workerReady) return this.getSnapshot();
    if (this.cloudSession) {
      const cs = this.cloudSession;
      if (!cs.stopping) {
        cs.stopping = true;
        this.state = "transcribing";
        if (this.live) {
          this.live.state = "transcribing";
          this.emitLive();
        }
        this.sendCommand({ cmd: "stop" });
        this.emitUpdate();
      }
      return this.getSnapshot();
    }
    if (this.state === "listening") {
      this.state = "transcribing";
      if (this.live) {
        this.live.state = "transcribing";
        this.emitLive();
      }
      this.sendCommand({ cmd: "stop" });
      this.emitUpdate();
    }
    return this.getSnapshot();
  }

  async cancelDictation(): Promise<SttStatusSnapshot> {
    this.shortcutActivePress = false;
    if (this.cloudSession) {
      this.cloudSession.cancelled = true;
      if (this.child && this.workerReady) {
        try {
          this.sendCommand({ cmd: "stop" });
        } catch {}
      }
      this.finalizeCloudSession(true);
      return this.getSnapshot();
    }
    if (this.child && this.workerReady && (this.state === "listening" || this.state === "transcribing")) {
      this.sendCommand({ cmd: "cancel" });
    }
    this.live = null;
    if (this.state === "listening" || this.state === "transcribing") {
      this.state = "idle";
    }
    this.emitLive();
    this.emitUpdate();
    return this.getSnapshot();
  }

  async handleShortcutEvent(phase: "pressed" | "released"): Promise<SttStatusSnapshot> {
    if (!this.config.enabled) return this.getSnapshot();

    const mode = this.config.triggerMode;
    if (phase === "pressed") {
      // Guard against stuck shortcutActivePress if a previous OS release event was dropped
      if (this.shortcutActivePress && Date.now() - this.shortcutPressStartedAt < 4000) {
        return this.getSnapshot();
      }
      this.shortcutActivePress = true;
      this.shortcutPressStartedAt = Date.now();

      try {
        if (mode === "toggle") {
          if (this.state === "listening") return await this.stopDictation();
          if (this.state === "idle" || this.state === "error") return await this.startDictation();
          return this.getSnapshot();
        }
        if (mode === "hold") {
          if (this.state === "idle" || this.state === "error") return await this.startDictation();
          return this.getSnapshot();
        }
        if (this.state === "listening") {
          return await this.stopDictation();
        }
        if (this.state === "idle" || this.state === "error") {
          return await this.startDictation();
        }
        return this.getSnapshot();
      } catch (err) {
        this.shortcutActivePress = false;
        throw err;
      }
    }

    const heldMs = Date.now() - this.shortcutPressStartedAt;
    this.shortcutActivePress = false;

    if (mode === "hold") {
      if (this.state === "listening") return this.stopDictation();
      return this.getSnapshot();
    }
    if (mode === "smart") {
      if (this.state === "listening" && heldMs >= 380) {
        return this.stopDictation();
      }
    }
    return this.getSnapshot();
  }

  clearHistory(): SttStatusSnapshot {
    this.history = [];
    this.saveHistory();
    this.emitUpdate();
    return this.getSnapshot();
  }

  revealModelsFolder(): Promise<boolean> {
    fs.mkdirSync(this.modelsDir, { recursive: true });
    return new Promise((resolve) => {
      if (process.platform === "darwin") {
        execFile("open", [this.modelsDir], (err) => resolve(!err));
      } else if (process.platform === "win32") {
        execFile("explorer", [this.modelsDir], { windowsHide: true }, (err) => resolve(!err));
      } else {
        execFile("xdg-open", [this.modelsDir], (err) => resolve(!err));
      }
    });
  }
}
