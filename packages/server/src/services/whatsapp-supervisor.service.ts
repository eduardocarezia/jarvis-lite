// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import QRCode from "qrcode";
import WebSocket from "ws";
import {
  DEFAULT_BRIDGE_HOST,
  DEFAULT_WHATSAPP_PORT,
  WHATSAPP_AUTH_HEADER,
  type WhatsAppChat,
  type WhatsAppContact,
  type WhatsAppMessage,
  type WhatsAppPairingState,
  type WhatsAppStatusSnapshot,
} from "@jarvis-lite/shared";

export interface WhatsAppSupervisorOptions {
  homeDir?: string;
  port?: number;
  binaryPath?: string;
  mode?: "live" | "mock";
  autoSpawn?: boolean;
  onUpdate?: (snapshot: WhatsAppStatusSnapshot, recentChats?: WhatsAppChat[]) => void;
}

const DEFAULT_SNAPSHOT: WhatsAppStatusSnapshot = {
  running: false,
  connected: false,
  allowSend: false,
  pairing: { status: "offline" },
  stats: { totalChats: 0, totalMessages: 0, unreadChats: 0, historySynced: false },
};

export class WhatsAppSupervisorService {
  private readonly homeDir: string;
  private readonly port: number;
  private readonly baseUrl: string;
  private readonly tokenPath: string;
  private readonly mode: "live" | "mock";
  private readonly autoSpawn: boolean;
  private readonly onUpdate?: (snapshot: WhatsAppStatusSnapshot, recentChats?: WhatsAppChat[]) => void;

  private binaryPath: string | null;
  private child: ChildProcess | null = null;
  private ws: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private lastQrRaw = "";
  private lastQrSvg = "";
  private cachedSnapshot: WhatsAppStatusSnapshot = structuredClone(DEFAULT_SNAPSHOT);

  constructor(opts: WhatsAppSupervisorOptions = {}) {
    this.homeDir = opts.homeDir ?? (process.env.JARVIS_LITE_HOME || path.join(os.homedir(), ".jarvis-lite"));
    this.port = opts.port ?? Number(process.env.JARVIS_LITE_WHATSAPP_PORT || DEFAULT_WHATSAPP_PORT);
    this.baseUrl = `http://${DEFAULT_BRIDGE_HOST}:${this.port}`;
    this.tokenPath = path.join(this.homeDir, "secrets", "whatsapp.token");
    this.mode = opts.mode ?? (process.env.JARVIS_LITE_WA_MODE === "mock" ? "mock" : "live");
    this.autoSpawn = opts.autoSpawn ?? process.env.JARVIS_LITE_NO_WA_SPAWN !== "1";
    this.onUpdate = opts.onUpdate;
    this.binaryPath = opts.binaryPath ?? this.findBinary();
  }

  getBinaryPath(): string | null {
    return this.binaryPath;
  }

  getCachedSnapshot(): WhatsAppStatusSnapshot {
    return structuredClone(this.cachedSnapshot);
  }

  private findBinary(): string | null {
    const ext = process.platform === "win32" ? ".exe" : "";
    const binName = `jarvis-lite-whatsapp${ext}`;
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      process.env.JARVIS_LITE_WHATSAPP_BIN,
      path.join(this.homeDir, "bin", binName),
      path.resolve(process.cwd(), "services/whatsapp-service/bin", binName),
      path.resolve(here, "../../../../services/whatsapp-service/bin", binName),
      path.resolve(here, "../bin", binName),
      path.resolve(here, binName),
    ].filter((p): p is string => Boolean(p && p.trim()));

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  private readToken(): string {
    try {
      const raw = fs.readFileSync(this.tokenPath, "utf8").trim();
      return raw.length >= 16 ? raw : "";
    } catch {
      return "";
    }
  }

  private async probeHealth(): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(1000) });
      if (!res.ok) return false;
      const data = (await res.json()) as { ok?: boolean };
      return Boolean(data.ok);
    } catch {
      return false;
    }
  }

  async start(): Promise<void> {
    this.stopped = false;
    const alreadyUp = await this.probeHealth();
    if (!alreadyUp && this.autoSpawn) {
      if (!this.binaryPath) {
        this.binaryPath = this.findBinary();
      }
      if (this.binaryPath && fs.existsSync(this.binaryPath)) {
        const dbPath = path.join(this.homeDir, "data", "whatsapp.db");
        const mediaDir = path.join(this.homeDir, "data", "whatsapp-media");
        this.child = spawn(
          this.binaryPath,
          [
            "serve",
            "--port",
            String(this.port),
            "--db",
            dbPath,
            "--token-file",
            this.tokenPath,
            "--media-dir",
            mediaDir,
            "--mode",
            this.mode,
          ],
          {
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          },
        );

        this.child.stderr?.on("data", (chunk) => {
          const line = String(chunk).trim();
          if (line) process.stderr.write(`[whatsapp] ${line}\n`);
        });

        this.child.on("exit", () => {
          this.child = null;
          if (!this.stopped) {
            this.cachedSnapshot = {
              ...this.cachedSnapshot,
              running: false,
              connected: false,
              pairing: { status: "offline" },
            };
            this.onUpdate?.(this.getCachedSnapshot());
          }
        });

        // Wait up to 6s for service to bind loopback port
        const deadline = Date.now() + 6000;
        while (Date.now() < deadline && !this.stopped) {
          if (await this.probeHealth()) break;
          await new Promise((r) => setTimeout(r, 180));
        }
      }
    }

    await this.refreshStatus().catch(() => undefined);
    this.connectEventsWs();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    if (this.child) {
      const proc = this.child;
      this.child = null;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        }, 2500);
        proc.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          proc.kill("SIGTERM");
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
  }

  private connectEventsWs(): void {
    if (this.stopped) return;
    const token = this.readToken();
    if (!token) {
      this.scheduleWsReconnect();
      return;
    }

    const wsUrl = `ws://${DEFAULT_BRIDGE_HOST}:${this.port}/ws/events?token=${encodeURIComponent(token)}`;
    try {
      const socket = new WebSocket(wsUrl);
      this.ws = socket;
      socket.on("message", () => {
        void this.refreshAndNotify();
      });
      socket.on("close", () => {
        if (this.ws === socket) this.ws = null;
        this.scheduleWsReconnect();
      });
      socket.on("error", () => {
        try {
          socket.close();
        } catch {
          // ignore
        }
      });
    } catch {
      this.scheduleWsReconnect();
    }
  }

  private scheduleWsReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectEventsWs();
    }, 3000);
    this.reconnectTimer.unref?.();
  }

  private async request<T>(method: string, pathname: string, body?: unknown, timeoutMs = 15_000): Promise<T> {
    const token = this.readToken();
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token) headers[WHATSAPP_AUTH_HEADER] = token;

    const res = await fetch(`${this.baseUrl}${pathname}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const errObj = data && typeof data === "object" ? (data as { error?: { message?: string; code?: string } }) : null;
      const msg = errObj?.error?.message || `Serviço WhatsApp respondeu HTTP ${res.status}`;
      const err = new Error(msg) as Error & { status?: number; code?: string };
      err.status = res.status;
      err.code = errObj?.error?.code;
      throw err;
    }
    return data as T;
  }

  private async enrichPairingWithQrSvg(pairing: WhatsAppPairingState): Promise<WhatsAppPairingState> {
    if (!pairing.qrCodeData) return pairing;
    if (pairing.qrCodeData === this.lastQrRaw && this.lastQrSvg) {
      return { ...pairing, qrSvg: this.lastQrSvg };
    }
    try {
      const svg = await QRCode.toString(pairing.qrCodeData, {
        type: "svg",
        margin: 1,
        width: 240,
        color: { dark: "#070B0E", light: "#FFFFFF" },
      });
      this.lastQrRaw = pairing.qrCodeData;
      this.lastQrSvg = svg;
      return { ...pairing, qrSvg: svg };
    } catch {
      return pairing;
    }
  }

  async refreshStatus(): Promise<WhatsAppStatusSnapshot> {
    try {
      const raw = await this.request<WhatsAppStatusSnapshot>("GET", "/api/v1/status", undefined, 4000);
      const pairing = await this.enrichPairingWithQrSvg(raw.pairing);
      this.cachedSnapshot = {
        running: true,
        connected: Boolean(raw.connected),
        allowSend: Boolean(raw.allowSend),
        pairing,
        stats: raw.stats ?? { totalChats: 0, totalMessages: 0, unreadChats: 0, historySynced: false },
        waVersion: raw.waVersion,
      };
      return this.getCachedSnapshot();
    } catch (err) {
      this.cachedSnapshot = {
        ...DEFAULT_SNAPSHOT,
        error: this.binaryPath
          ? err instanceof Error
            ? err.message
            : String(err)
          : "Serviço local de WhatsApp não está disponível nesta instalação. Reinstale o aplicativo Jarvis.",
      };
      return this.getCachedSnapshot();
    }
  }

  private async refreshAndNotify(): Promise<void> {
    const snap = await this.refreshStatus();
    let chats: WhatsAppChat[] | undefined;
    if (snap.running) {
      chats = await this.listChats({ limit: 15 }).catch(() => undefined);
    }
    this.onUpdate?.(snap, chats);
  }

  async startQrPairing(): Promise<WhatsAppPairingState> {
    const st = await this.request<WhatsAppPairingState>("POST", "/api/v1/pairing/qr", {}, 20_000);
    const enriched = await this.enrichPairingWithQrSvg(st);
    await this.refreshAndNotify();
    return enriched;
  }

  async startPhoneCodePairing(phoneNumber: string): Promise<WhatsAppPairingState> {
    const st = await this.request<WhatsAppPairingState>("POST", "/api/v1/pairing/code", { phoneNumber }, 20_000);
    await this.refreshAndNotify();
    return st;
  }

  async logout(): Promise<WhatsAppPairingState> {
    const st = await this.request<WhatsAppPairingState>("POST", "/api/v1/pairing/logout", {}, 15_000);
    this.lastQrRaw = "";
    this.lastQrSvg = "";
    await this.refreshAndNotify();
    return st;
  }

  async setAllowSend(allowSend: boolean): Promise<{ allowSend: boolean }> {
    const res = await this.request<{ allowSend: boolean }>("PUT", "/api/v1/settings", { allowSend });
    await this.refreshAndNotify();
    return res;
  }

  async listChats(opts: {
    query?: string;
    includeArchived?: boolean;
    groupsOnly?: boolean;
    directOnly?: boolean;
    unreadOnly?: boolean;
    limit?: number;
  } = {}): Promise<WhatsAppChat[]> {
    const qs = new URLSearchParams();
    if (opts.query) qs.set("query", opts.query);
    if (opts.includeArchived) qs.set("includeArchived", "true");
    if (opts.groupsOnly) qs.set("groupsOnly", "true");
    if (opts.directOnly) qs.set("directOnly", "true");
    if (opts.unreadOnly) qs.set("unreadOnly", "true");
    if (opts.limit) qs.set("limit", String(opts.limit));
    const q = qs.toString();
    const res = await this.request<{ chats: WhatsAppChat[] }>("GET", `/api/v1/chats${q ? `?${q}` : ""}`);
    return res.chats ?? [];
  }

  async getMessages(opts: {
    chatJid?: string;
    chat?: string;
    kind?: string;
    fromMe?: boolean;
    limit?: number;
    offset?: number;
  } = {}): Promise<{ messages: WhatsAppMessage[]; count: number; chat?: WhatsAppChat }> {
    const qs = new URLSearchParams();
    if (opts.chatJid) qs.set("chatJid", opts.chatJid);
    if (opts.chat) qs.set("chat", opts.chat);
    if (opts.kind) qs.set("kind", opts.kind);
    if (typeof opts.fromMe === "boolean") qs.set("fromMe", String(opts.fromMe));
    if (opts.limit) qs.set("limit", String(opts.limit));
    if (opts.offset) qs.set("offset", String(opts.offset));
    const q = qs.toString();
    return this.request<{ messages: WhatsAppMessage[]; count: number; chat?: WhatsAppChat }>(
      "GET",
      `/api/v1/messages${q ? `?${q}` : ""}`,
    );
  }

  async searchMessages(opts: {
    query: string;
    chatJid?: string;
    chat?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ query: string; messages: WhatsAppMessage[]; count: number; chat?: WhatsAppChat }> {
    const qs = new URLSearchParams({ query: opts.query });
    if (opts.chatJid) qs.set("chatJid", opts.chatJid);
    if (opts.chat) qs.set("chat", opts.chat);
    if (opts.limit) qs.set("limit", String(opts.limit));
    if (opts.offset) qs.set("offset", String(opts.offset));
    return this.request("GET", `/api/v1/messages/search?${qs.toString()}`);
  }

  async listContacts(opts: { query?: string; limit?: number } = {}): Promise<WhatsAppContact[]> {
    const qs = new URLSearchParams();
    if (opts.query) qs.set("query", opts.query);
    if (opts.limit) qs.set("limit", String(opts.limit));
    const q = qs.toString();
    const res = await this.request<{ contacts: WhatsAppContact[] }>("GET", `/api/v1/contacts${q ? `?${q}` : ""}`);
    return res.contacts ?? [];
  }

  async sendMessage(opts: {
    chatJid?: string;
    chat?: string;
    phone?: string;
    text: string;
    replyToMessageId?: string;
  }): Promise<{ sent: boolean; messageId: string; chatJid: string; chatName: string; message: WhatsAppMessage }> {
    const res = await this.request<{
      sent: boolean;
      messageId: string;
      chatJid: string;
      chatName: string;
      message: WhatsAppMessage;
    }>("POST", "/api/v1/send", opts);
    await this.refreshAndNotify();
    return res;
  }
}
