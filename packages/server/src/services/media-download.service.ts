import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MediaKind } from "@jarvis-lite/shared";
import type { ChromeHubService } from "./chrome-hub.service.js";

const DEFAULT_OUTPUT_DIR = path.join(os.homedir(), "Downloads", "jarvis-lite-media");

const DRM_MARKERS = [
  /ContentProtection/i,
  /edef8ba9-79d6-4ace-a3c8-27dcd51d21ed/i, // Widevine
  /9a04f079-9840-4286-ab92-e65be0885f95/i, // PlayReady
  /com\.apple\.streamingkeydelivery/i, // FairPlay
  /SAMPLE-AES/i,
  /cenc:pssh/i,
];

function findFfmpeg(): string | null {
  const candidates = [process.env.FFMPEG_BIN, "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"].filter(
    Boolean,
  ) as string[];
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    const resolved = execFileSync(cmd, ["ffmpeg"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)[0]
      ?.trim();
    if (resolved) return resolved;
  } catch {
    // not found
  }
  return null;
}

function sanitizeBaseName(raw: string): string {
  const clean = raw
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, "-")
    .replace(/\.+$/g, "")
    .trim()
    .slice(0, 100);
  return clean || `video-${Date.now()}`;
}

export function inspectManifestForProtection(manifestText: string): {
  protected: boolean;
  reason?: string;
} {
  for (const regex of DRM_MARKERS) {
    if (regex.test(manifestText)) {
      return {
        protected: true,
        reason: "Stream protegido por DRM (Widevine/FairPlay/PlayReady/CENC). Download não suportado.",
      };
    }
  }

  // Check HLS #EXT-X-KEY directives (allow only METHOD=NONE)
  const keyMatches = manifestText.matchAll(/^#EXT-X-KEY:(.*)$/gim);
  for (const match of keyMatches) {
    const attrs = match[1] ?? "";
    if (!/METHOD=NONE/i.test(attrs)) {
      return {
        protected: true,
        reason: "Manifesto HLS criptografado (#EXT-X-KEY detectado). A extensão baixa apenas streams não criptografados.",
      };
    }
  }

  return { protected: false };
}

export interface DownloadMediaOptions {
  url: string;
  audioUrl?: string;
  kind?: MediaKind;
  filename?: string;
  subfolder?: string;
  referer?: string;
  drmProtected?: boolean;
  outputDir?: string;
  tabId?: number;
}

export class MediaDownloadService {
  private readonly ffmpegBin: string | null;

  constructor(private readonly hub: ChromeHubService) {
    this.ffmpegBin = findFfmpeg();
  }

  hasFfmpeg(): boolean {
    return this.ffmpegBin !== null;
  }

  private inferKind(url: string, explicit?: MediaKind): MediaKind {
    if (explicit) return explicit;
    if (url.startsWith("blob:")) return "blob";
    if (/\.m3u8(\?|#|$)/i.test(url)) return "hls";
    if (/\.mpd(\?|#|$)/i.test(url)) return "dash";
    return "direct";
  }

  private async verifyManifestUnencrypted(url: string, referer?: string, depth = 0): Promise<void> {
    if (depth > 2) return;
    const headers: Record<string, string> = {};
    if (referer) headers.Referer = referer;

    const res = await fetch(url, { headers });
    if (!res.ok) {
      throw new Error(`Não foi possível ler o manifesto (${res.status} ${res.statusText}).`);
    }
    const text = await res.text();
    const check = inspectManifestForProtection(text);
    if (check.protected) {
      throw new Error(check.reason || "Stream protegido/criptografado não suportado.");
    }

    // If HLS master playlist, also inspect first variant media playlist for encryption markers
    if (/#EXT-X-STREAM-INF/i.test(text)) {
      const lines = text.split(/\r?\n/).map((l) => l.trim());
      for (let i = 0; i < lines.length - 1; i++) {
        if (lines[i].startsWith("#EXT-X-STREAM-INF")) {
          const variantLine = lines[i + 1];
          if (variantLine && !variantLine.startsWith("#")) {
            const variantUrl = new URL(variantLine, url).toString();
            await this.verifyManifestUnencrypted(variantUrl, referer, depth + 1);
            break;
          }
        }
      }
    }
  }

  async download(opts: DownloadMediaOptions): Promise<Record<string, unknown>> {
    if (opts.drmProtected) {
      throw new Error("Este vídeo está marcado com proteção DRM (EME) e não pode ser baixado pela extensão.");
    }

    const kind = this.inferKind(opts.url, opts.kind);
    if (kind === "blob") {
      throw new Error(
        "URLs blob: são buffers internos do player. Use a URL de vídeo direto (.mp4/.webm) ou manifesto HLS (.m3u8) capturada em Networking.",
      );
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(opts.url);
    } catch {
      throw new Error(`URL inválida: ${opts.url}`);
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error(`Protocolo não suportado para download: ${parsedUrl.protocol}`);
    }

    // Direct video + separate audio track (e.g. Instagram/Facebook DASH tracks) -> lossless mux via ffmpeg
    if (kind === "direct" && opts.audioUrl) {
      if (!this.ffmpegBin) {
        throw new Error("ffmpeg não encontrado no sistema para unir vídeo e áudio.");
      }
      const outDir = opts.outputDir ? path.resolve(opts.outputDir) : DEFAULT_OUTPUT_DIR;
      fs.mkdirSync(outDir, { recursive: true });
      const base = sanitizeBaseName(
        opts.filename ? opts.filename.replace(/\.(mp4|m3u8|mpd|webm|mov)$/i, "") : `video-${Date.now()}`,
      );
      const outPath = path.join(outDir, `${base}.mp4`);

      const ffArgs: string[] = [
        "-y",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "file,http,https,tcp,tls",
      ];
      if (opts.referer) {
        ffArgs.push("-headers", `Referer: ${opts.referer}\r\n`);
      }
      ffArgs.push("-i", opts.url);
      if (opts.referer) {
        ffArgs.push("-headers", `Referer: ${opts.referer}\r\n`);
      }
      ffArgs.push("-i", opts.audioUrl, "-c", "copy", "-movflags", "+faststart", outPath);

      await new Promise<void>((resolve, reject) => {
        const proc = spawn(this.ffmpegBin!, ffArgs, { stdio: ["ignore", "pipe", "pipe"] });
        let stderr = "";
        proc.stderr.on("data", (d) => (stderr += d.toString("utf8")));
        proc.on("error", reject);
        const timer = setTimeout(() => {
          proc.kill("SIGTERM");
          reject(new Error("Timeout (5 min) ao unir vídeo e áudio via ffmpeg."));
        }, 5 * 60_000);
        proc.on("close", (code) => {
          clearTimeout(timer);
          if (code === 0) resolve();
          else reject(new Error(`ffmpeg falhou (código ${code}): ${stderr.trim().slice(0, 400)}`));
        });
      });

      const stat = fs.statSync(outPath);
      return {
        ok: true,
        method: "ffmpeg_mux_video_audio",
        outputPath: outPath,
        sizeBytes: stat.size,
        sizeMB: Number((stat.size / (1024 * 1024)).toFixed(2)),
        url: opts.url,
        audioUrl: opts.audioUrl,
      };
    }

    // Direct video download -> Chrome native chrome.downloads (honors Chrome HTTPS/HSTS natively)
    if (kind === "direct") {
      const res = await this.hub.invokeChrome<{ downloadId: number; filename: string; state: string }>(
        "download_media",
        {
          url: opts.url,
          filename: opts.filename,
          subfolder: opts.subfolder ?? "jarvis-lite-media",
          ...(opts.referer ? { referer: opts.referer } : {}),
          ...(typeof opts.tabId === "number" ? { tabId: opts.tabId } : {}),
        },
      );
      return {
        ok: true,
        method: "chrome_downloads",
        ...res,
        url: opts.url,
      };
    }

    // Unencrypted HLS (.m3u8) or DASH (.mpd) -> verify non-DRM/unencrypted and remux via local ffmpeg
    if (!this.ffmpegBin) {
      throw new Error("ffmpeg não encontrado no sistema para baixar/remuxar streams HLS/DASH.");
    }

    await this.verifyManifestUnencrypted(opts.url, opts.referer);

    const outDir = opts.outputDir ? path.resolve(opts.outputDir) : DEFAULT_OUTPUT_DIR;
    fs.mkdirSync(outDir, { recursive: true });

    const base = sanitizeBaseName(
      opts.filename ? opts.filename.replace(/\.(mp4|m3u8|mpd|webm|mov)$/i, "") : `hls-${Date.now()}`,
    );
    const outPath = path.join(outDir, `${base}.mp4`);

    const ffArgs: string[] = [
      "-y",
      "-loglevel",
      "error",
      // Explicitly omit 'crypto' from protocol_whitelist so encrypted streams cannot be processed
      "-protocol_whitelist",
      "file,http,https,tcp,tls",
    ];
    if (opts.referer) {
      ffArgs.push("-headers", `Referer: ${opts.referer}\r\n`);
    }
    ffArgs.push("-i", opts.url, "-c", "copy", "-movflags", "+faststart", outPath);

    await new Promise<void>((resolve, reject) => {
      const proc = spawn(this.ffmpegBin!, ffArgs, { stdio: ["ignore", "pipe", "pipe"] });
      let stderr = "";
      proc.stderr.on("data", (d) => (stderr += d.toString("utf8")));
      proc.on("error", reject);
      const timer = setTimeout(() => {
        proc.kill("SIGTERM");
        reject(new Error("Timeout (5 min) durante o download/remux via ffmpeg."));
      }, 5 * 60_000);
      proc.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg falhou (código ${code}): ${stderr.trim().slice(0, 400)}`));
      });
    });

    const stat = fs.statSync(outPath);
    return {
      ok: true,
      method: "ffmpeg_hls_remux",
      outputPath: outPath,
      sizeBytes: stat.size,
      sizeMB: Number((stat.size / (1024 * 1024)).toFixed(2)),
      url: opts.url,
    };
  }
}
