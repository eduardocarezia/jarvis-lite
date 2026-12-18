// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  PipCursorState,
  RecordingConfig,
  RecordingSessionSummary,
  RecordingsSnapshot,
  RecordingTimelineEntry,
} from "@jarvis-lite/shared";

const DEFAULT_RECORDING_CONFIG: RecordingConfig = {
  enabled: true,
  maxTotalMb: 500,
  retentionDays: 14,
  maxWidth: 960,
  crf: 32,
  fps: 2,
};

export const RECORDING_PROTOCOL_MD = `# Protocolo de Gravação Compactada — Jarvis (v1.0)

O Jarvis grava automaticamente o histórico visual e estruturado de tudo o que executa no PC e no Chrome para auditoria e revisão rápida pelo usuário, ocupando o mínimo possível de espaço em disco.

## Estrutura de Pasta por Sessão
Cada sessão vive em \`recordings/<AAAA-MM-DD_HH-MM-SS>_<id>/\`:

- \`manifest.json\`: metadados da sessão (\`sessionId\`, \`startedAt\`, \`endedAt\`, \`durationMs\`, \`actionCount\`, \`frameCount\`, \`appsUsed\`, \`videoBytes\`, \`codec\`).
- \`timeline.jsonl\`: 1 linha JSON por evento (\`tMs\`, \`ts\`, \`source\`, \`appName\`, \`action\`, \`summary\`, \`status\`, \`xNorm\`, \`yNorm\`, \`cursorState\`). Permite clicar em qualquer passo no player de revisão para pular para o instante exato.
- \`session.mp4\`: vídeo ultracompacto gerado pelo \`ffmpeg\` (quando disponível):
  - Codec: \`libx264\` (\`-preset veryfast -crf 32 -pix_fmt yuv420p -movflags +faststart\`)
  - Resolução máxima: \`960px\` de largura (altura par proporcional)
  - Taxa: \`2 fps\` somente durante atividade real (**0 frames gravados quando ocioso**) → **~0,5 a 1,5 MB por minuto ativo**
- Fallback sem \`ffmpeg\`: mantém keyframes JPEG compactos (\`frames/\`) + \`timeline.jsonl\`, reproduzíveis no player de revisão do Painel.

## Privacidade & Retenção Automática
1. Domínios protegidos na denylist (bancos, cofres de senha) e apps bloqueados **nunca** têm frames gravados.
2. Retenção FIFO automática: padrão **500 MB** máximos totais e **14 dias** (sessões mais antigas são limpas automaticamente ao encerrar uma nova sessão).
3. O usuário pode pausar/desativar gravações, abrir a pasta ou apagar qualquer sessão em 1 clique pelo Painel.
`;

interface ActiveSession {
  sessionId: string;
  dirPath: string;
  framesDir: string;
  timelinePath: string;
  manifestPath: string;
  startedAtMs: number;
  startedAtIso: string;
  lastActivityMs: number;
  actionCount: number;
  frameCount: number;
  appsUsed: Set<string>;
  idleTimer: NodeJS.Timeout | null;
}

export class SessionRecorderService {
  private readonly recordingsDir: string;
  private readonly configPath: string;
  private readonly protocolPath: string;
  private readonly onUpdate?: (snap: RecordingsSnapshot) => void;
  private config: RecordingConfig;
  private ffmpegPath: string | null = null;
  private active: ActiveSession | null = null;

  constructor(opts: {
    recordingsDir: string;
    configPath: string;
    protocolPath: string;
    onUpdate?: (snap: RecordingsSnapshot) => void;
  }) {
    this.recordingsDir = opts.recordingsDir;
    this.configPath = opts.configPath;
    this.protocolPath = opts.protocolPath;
    this.onUpdate = opts.onUpdate;
    this.config = this.loadConfig();
    this.ensureDirsAndProtocol();
    void this.detectFfmpeg();
  }

  private ensureDirsAndProtocol(): void {
    try {
      fs.mkdirSync(this.recordingsDir, { recursive: true });
      fs.writeFileSync(this.protocolPath, RECORDING_PROTOCOL_MD, "utf8");
    } catch {
      // non-fatal
    }
  }

  private loadConfig(): RecordingConfig {
    try {
      if (fs.existsSync(this.configPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.configPath, "utf8")) as Partial<RecordingConfig>;
        return {
          enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : DEFAULT_RECORDING_CONFIG.enabled,
          maxTotalMb: Math.min(Math.max(Number(parsed.maxTotalMb) || 500, 50), 10_000),
          retentionDays: Math.min(Math.max(Number(parsed.retentionDays) || 14, 1), 365),
          maxWidth: Math.min(Math.max(Number(parsed.maxWidth) || 960, 480), 1920),
          crf: Math.min(Math.max(Number(parsed.crf) || 32, 22), 40),
          fps: Math.min(Math.max(Number(parsed.fps) || 2, 1), 8),
        };
      }
    } catch {
      // ignore
    }
    return { ...DEFAULT_RECORDING_CONFIG };
  }

  private saveConfig(): void {
    try {
      fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
      fs.writeFileSync(this.configPath, JSON.stringify(this.config, null, 2) + "\n", "utf8");
    } catch {
      // ignore
    }
  }

  private detectFfmpeg(): Promise<string | null> {
    return new Promise((resolve) => {
      const cmd = process.platform === "win32" ? "where" : "which";
      execFile(cmd, ["ffmpeg"], { windowsHide: true }, (err, stdout) => {
        if (!err && stdout.trim()) {
          this.ffmpegPath = stdout.trim().split(/\r?\n/)[0]!.trim();
          resolve(this.ffmpegPath);
          return;
        }
        // macOS Homebrew fallback when GUI app PATH doesn't include /opt/homebrew/bin
        const fallbacks = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"];
        for (const fb of fallbacks) {
          if (fs.existsSync(fb)) {
            this.ffmpegPath = fb;
            resolve(fb);
            return;
          }
        }
        this.ffmpegPath = null;
        resolve(null);
      });
    });
  }

  isFfmpegAvailable(): boolean {
    return this.ffmpegPath !== null;
  }

  getConfig(): RecordingConfig {
    return { ...this.config };
  }

  updateConfig(patch: Partial<RecordingConfig>): RecordingConfig {
    if (typeof patch.enabled === "boolean") this.config.enabled = patch.enabled;
    if (typeof patch.maxTotalMb === "number") this.config.maxTotalMb = Math.min(Math.max(patch.maxTotalMb, 50), 10_000);
    if (typeof patch.retentionDays === "number") this.config.retentionDays = Math.min(Math.max(patch.retentionDays, 1), 365);
    if (typeof patch.maxWidth === "number") this.config.maxWidth = Math.min(Math.max(patch.maxWidth, 480), 1920);
    if (typeof patch.crf === "number") this.config.crf = Math.min(Math.max(patch.crf, 22), 40);
    if (typeof patch.fps === "number") this.config.fps = Math.min(Math.max(patch.fps, 1), 8);
    this.saveConfig();
    if (!this.config.enabled && this.active) {
      void this.finalizeActiveSession();
    }
    this.notify();
    return this.getConfig();
  }

  private ensureActiveSession(): ActiveSession | null {
    if (!this.config.enabled) return null;
    if (this.active) {
      this.resetIdleTimer(this.active);
      return this.active;
    }

    const now = new Date();
    const stamp = now
      .toISOString()
      .replace(/[:.]/g, "-")
      .replace("T", "_")
      .slice(0, 19);
    const shortId = crypto.randomBytes(3).toString("hex");
    const sessionId = `${stamp}_${shortId}`;
    const dirPath = path.join(this.recordingsDir, sessionId);
    const framesDir = path.join(dirPath, "frames");
    fs.mkdirSync(framesDir, { recursive: true });

    const session: ActiveSession = {
      sessionId,
      dirPath,
      framesDir,
      timelinePath: path.join(dirPath, "timeline.jsonl"),
      manifestPath: path.join(dirPath, "manifest.json"),
      startedAtMs: now.getTime(),
      startedAtIso: now.toISOString(),
      lastActivityMs: now.getTime(),
      actionCount: 0,
      frameCount: 0,
      appsUsed: new Set<string>(),
      idleTimer: null,
    };

    this.active = session;
    this.writeManifest(session, "recording", 0, "pending");
    this.resetIdleTimer(session);
    this.notify();
    return session;
  }

  private resetIdleTimer(session: ActiveSession): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      if (this.active?.sessionId === session.sessionId) {
        void this.finalizeActiveSession();
      }
    }, 25_000);
    session.idleTimer.unref?.();
  }

  recordEvent(entry: {
    source: "desktop" | "chrome" | "whatsapp" | "harness";
    appName?: string;
    action: string;
    summary: string;
    status: "running" | "done" | "error" | "blocked" | "awaiting_approval";
    xNorm?: number;
    yNorm?: number;
    cursorState?: PipCursorState;
    error?: string;
  }): void {
    const session = this.ensureActiveSession();
    if (!session) return;
    const nowMs = Date.now();
    session.lastActivityMs = nowMs;
    session.actionCount += 1;
    if (entry.appName) session.appsUsed.add(entry.appName);

    const record: RecordingTimelineEntry = {
      tMs: Math.max(0, nowMs - session.startedAtMs),
      ts: new Date(nowMs).toISOString(),
      source: entry.source,
      appName: entry.appName,
      action: entry.action,
      summary: entry.summary,
      status: entry.status,
      xNorm: entry.xNorm,
      yNorm: entry.yNorm,
      cursorState: entry.cursorState,
      error: entry.error,
    };
    try {
      fs.appendFileSync(session.timelinePath, JSON.stringify(record) + "\n", "utf8");
      this.writeManifest(session, "recording", 0, "pending");
    } catch {
      // non-fatal
    }
  }

  recordFrame(jpegBase64: string, appName?: string): void {
    const session = this.ensureActiveSession();
    if (!session || !jpegBase64) return;
    // Cap to ~1200 frames (~10 min at 2 fps) per session so one session stays ultra-compact
    if (session.frameCount >= 1200) return;

    session.lastActivityMs = Date.now();
    session.frameCount += 1;
    if (appName) session.appsUsed.add(appName);

    const fileName = `frame_${String(session.frameCount).padStart(6, "0")}.jpg`;
    try {
      const buf = Buffer.from(jpegBase64, "base64");
      fs.writeFileSync(path.join(session.framesDir, fileName), buf);
    } catch {
      // non-fatal
    }
  }

  async finalizeActiveSession(): Promise<RecordingSessionSummary | null> {
    const session = this.active;
    if (!session) return null;
    this.active = null;
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }

    this.writeManifest(session, "finalizing", 0, "encoding");
    this.notify();

    let videoBytes = 0;
    let codec = "jpeg-keyframes";

    if (session.frameCount > 0 && this.ffmpegPath) {
      const outVideo = path.join(session.dirPath, "session.mp4");
      const ok = await this.encodeSessionMp4(session.framesDir, outVideo);
      if (ok && fs.existsSync(outVideo)) {
        videoBytes = fs.statSync(outVideo).size;
        codec = `h264-crf${this.config.crf}`;
        // Clean raw JPEG frames once compacted into session.mp4 to save disk space!
        try {
          fs.rmSync(session.framesDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    } else if (session.frameCount > 0) {
      videoBytes = this.dirSizeBytes(session.framesDir);
    }

    const summary = this.writeManifest(session, "ready", videoBytes, codec);
    this.enforceRetention();
    this.notify();
    return summary;
  }

  private encodeSessionMp4(framesDir: string, outVideoPath: string): Promise<boolean> {
    const ffmpeg = this.ffmpegPath;
    if (!ffmpeg) return Promise.resolve(false);
    const pattern = path.join(framesDir, "frame_%06d.jpg");
    const vf = `scale='min(${this.config.maxWidth},iw)':-2:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2`;
    const args = [
      "-y",
      "-framerate",
      String(this.config.fps),
      "-i",
      pattern,
      "-vf",
      vf,
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      String(this.config.crf),
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      outVideoPath,
    ];
    return new Promise((resolve) => {
      const child = spawn(ffmpeg, args, { stdio: "ignore", windowsHide: true });
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve(false);
      }, 60_000);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve(code === 0);
      });
      child.on("error", () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
  }

  private writeManifest(
    session: ActiveSession,
    status: RecordingSessionSummary["status"],
    videoBytes: number,
    codec: string,
  ): RecordingSessionSummary {
    const nowIso = new Date().toISOString();
    const durationMs = Math.max(0, Date.now() - session.startedAtMs);
    const videoFile = path.join(session.dirPath, "session.mp4");
    const hasVideo = fs.existsSync(videoFile);
    const summary: RecordingSessionSummary = {
      sessionId: session.sessionId,
      startedAt: session.startedAtIso,
      endedAt: status === "ready" ? nowIso : undefined,
      durationMs,
      status,
      actionCount: session.actionCount,
      frameCount: session.frameCount,
      appsUsed: Array.from(session.appsUsed),
      hasVideo,
      videoUrl: hasVideo ? `/api/recordings/${encodeURIComponent(session.sessionId)}/video` : undefined,
      videoBytes,
      codec,
      ffmpegAvailable: this.isFfmpegAvailable(),
      dirPath: session.dirPath,
    };
    try {
      fs.writeFileSync(session.manifestPath, JSON.stringify(summary, null, 2) + "\n", "utf8");
    } catch {
      // ignore
    }
    return summary;
  }

  listSessions(): RecordingSessionSummary[] {
    if (!fs.existsSync(this.recordingsDir)) return [];
    const entries = fs.readdirSync(this.recordingsDir, { withFileTypes: true });
    const out: RecordingSessionSummary[] = [];
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const manifestPath = path.join(this.recordingsDir, ent.name, "manifest.json");
      if (!fs.existsSync(manifestPath)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as RecordingSessionSummary;
        out.push(parsed);
      } catch {
        // skip corrupted manifest
      }
    }
    return out.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
  }

  getTimeline(sessionId: string): RecordingTimelineEntry[] {
    const safeId = path.basename(sessionId);
    const timelinePath = path.join(this.recordingsDir, safeId, "timeline.jsonl");
    if (!fs.existsSync(timelinePath)) return [];
    const lines = fs.readFileSync(timelinePath, "utf8").split(/\r?\n/).filter(Boolean);
    const out: RecordingTimelineEntry[] = [];
    for (const line of lines) {
      try {
        out.push(JSON.parse(line) as RecordingTimelineEntry);
      } catch {
        // ignore bad line
      }
    }
    return out;
  }

  getVideoPath(sessionId: string): string | null {
    const safeId = path.basename(sessionId);
    const p = path.join(this.recordingsDir, safeId, "session.mp4");
    return fs.existsSync(p) ? p : null;
  }

  deleteSession(sessionId: string): boolean {
    const safeId = path.basename(sessionId);
    if (this.active?.sessionId === safeId) {
      return false;
    }
    const dir = path.join(this.recordingsDir, safeId);
    if (!fs.existsSync(dir)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    this.notify();
    return true;
  }

  getSnapshot(): RecordingsSnapshot {
    const sessions = this.listSessions();
    const totalBytes = sessions.reduce((acc, s) => acc + (s.videoBytes || 0), 0);
    return {
      config: this.getConfig(),
      ffmpegAvailable: this.isFfmpegAvailable(),
      activeSessionId: this.active?.sessionId ?? null,
      totalBytes,
      sessions: sessions.slice(0, 40),
    };
  }

  private enforceRetention(): void {
    const sessions = this.listSessions(); // newest first
    const maxBytes = this.config.maxTotalMb * 1024 * 1024;
    const cutoffMs = Date.now() - this.config.retentionDays * 24 * 60 * 60 * 1000;
    let runningBytes = 0;

    for (const s of sessions) {
      if (this.active?.sessionId === s.sessionId) continue;
      const startedMs = Date.parse(s.startedAt) || 0;
      const tooOld = startedMs > 0 && startedMs < cutoffMs;
      const overQuota = runningBytes + (s.videoBytes || 0) > maxBytes;
      if (tooOld || overQuota) {
        try {
          fs.rmSync(s.dirPath, { recursive: true, force: true });
        } catch {
          // ignore
        }
      } else {
        runningBytes += s.videoBytes || 0;
      }
    }
  }

  private dirSizeBytes(dir: string): number {
    let total = 0;
    try {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isFile()) total += fs.statSync(full).size;
      }
    } catch {
      // ignore
    }
    return total;
  }

  private notify(): void {
    if (this.onUpdate) {
      this.onUpdate(this.getSnapshot());
    }
  }

  async stop(): Promise<void> {
    await this.finalizeActiveSession();
  }
}
