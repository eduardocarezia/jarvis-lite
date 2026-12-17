// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath, URL } from "node:url";
import { WebSocketServer } from "ws";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  JARVIS_LITE_VERSION,
  type BridgeHealthResponse,
  type LiteStatusSnapshot,
  type McpClientTarget,
  type PermissionConfig,
} from "@jarvis-lite/shared";
import type { ChromeHubService } from "../services/chrome-hub.service.js";
import type { McpInstallerService } from "../services/mcp-installer.service.js";
import { MediaDownloadService } from "../services/media-download.service.js";
import { createJarvisLiteMcpServer } from "../services/mcp-tools.service.js";
import type { PermissionService } from "../services/permission.service.js";
import type { WhatsAppSupervisorService } from "../services/whatsapp-supervisor.service.js";

export interface LiteServerOptions {
  host: string;
  port: number;
  hub: ChromeHubService;
  permissions: PermissionService;
  whatsapp: WhatsAppSupervisorService;
  installer: McpInstallerService;
  panelDir?: string;
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true;
  const h = hostHeader.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const bare = h.includes(":") ? h.split(":")[0] : h;
  return bare === "127.0.0.1" || bare === "localhost" || bare === "::1";
}

function setCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  if (
    origin &&
    (origin.startsWith("chrome-extension://") ||
      origin.startsWith("http://127.0.0.1") ||
      origin.startsWith("http://localhost") ||
      origin.startsWith("tauri://") ||
      origin.startsWith("http://tauri.localhost"))
  ) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept, Mcp-Session-Id, Authorization");
}

async function readJsonBody<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > 4 * 1024 * 1024) throw new Error("Payload muito grande.");
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {} as T;
  return JSON.parse(raw) as T;
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function resolvePanelDir(explicit?: string): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    explicit,
    process.env.JARVIS_LITE_PANEL_DIR,
    path.resolve(process.cwd(), "apps/panel"),
    path.resolve(here, "../../../../apps/panel"),
    path.resolve(here, "../panel"),
    path.resolve(here, "panel"),
  ].filter((p): p is string => Boolean(p && p.trim()));

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "index.html"))) {
      return dir;
    }
  }
  return null;
}

export function createLiteServer(opts: LiteServerOptions): {
  server: http.Server;
  wss: WebSocketServer;
  start: () => Promise<void>;
  stop: () => Promise<void>;
} {
  const { host, port, hub, permissions, whatsapp, installer } = opts;
  const mediaService = new MediaDownloadService(hub);
  const panelDir = resolvePanelDir(opts.panelDir);

  async function buildSnapshot(): Promise<LiteStatusSnapshot> {
    const waSnap = await whatsapp.refreshStatus();
    const recentChats = waSnap.running ? await whatsapp.listChats({ limit: 15 }).catch(() => []) : [];
    const stdio = installer.getStdioSpec();
    return {
      version: JARVIS_LITE_VERSION,
      mcpUrl: hub.getMcpUrl(),
      stdioCommand: stdio.command,
      stdioArgs: stdio.args,
      extensionDir: installer.getExtensionDir(),
      chrome: {
        connected: hub.isExtensionConnected(),
        paused: permissions.getConfig().paused,
        tabCount: hub.getCachedTabs().length,
        tabs: hub.getCachedTabs(),
        activeAgentTab: hub.getActiveAgentTab(),
        permissions: permissions.getConfig(),
        actions: hub.getActionLogs(),
      },
      whatsapp: waSnap,
      recentChats,
      mcpClients: installer.listClients(),
    };
  }

  const server = http.createServer(async (req, res) => {
    if (!isLoopbackHost(req.headers.host)) {
      sendJson(res, 403, { error: "Somente requisições locais (127.0.0.1 / localhost) são permitidas." });
      return;
    }

    setCorsHeaders(req, res);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", `http://${host}:${port}`);
    const pathname = url.pathname;

    try {
      // ---- Unified Streamable HTTP MCP Endpoint (Chrome + WhatsApp = 30 tools) ----
      if (pathname === "/mcp" || pathname === "/mcp/") {
        if (req.method === "POST") {
          const body = await readJsonBody(req);
          const mcpServer = createJarvisLiteMcpServer(hub, whatsapp, mediaService);
          const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
          res.on("close", () => {
            void transport.close();
            void mcpServer.close();
          });
          await mcpServer.connect(transport);
          await transport.handleRequest(req, res, body);
          return;
        }
        if (req.method === "DELETE") {
          res.writeHead(204);
          res.end();
          return;
        }
        sendJson(res, 405, {
          jsonrpc: "2.0",
          error: { code: -32000, message: "Endpoint MCP aceita requisições POST JSON-RPC 2.0." },
          id: null,
        });
        return;
      }

      // ---- Health & Unified Status ----
      if (pathname === "/health" && req.method === "GET") {
        const wa = whatsapp.getCachedSnapshot();
        const health: BridgeHealthResponse = {
          ok: true,
          version: JARVIS_LITE_VERSION,
          extensionConnected: hub.isExtensionConnected(),
          whatsappRunning: wa.running,
          whatsappConnected: wa.connected,
          whatsappAllowSend: wa.allowSend,
          paused: permissions.getConfig().paused,
          tabCount: hub.getCachedTabs().length,
          mcpUrl: hub.getMcpUrl(),
        };
        sendJson(res, 200, health);
        return;
      }

      if (pathname === "/api/status" && req.method === "GET") {
        sendJson(res, 200, await buildSnapshot());
        return;
      }

      // ---- Chrome Control & Permissions ----
      if (pathname === "/api/tabs" && req.method === "GET") {
        if (hub.isExtensionConnected()) {
          const tabs = await hub.invokeChrome("list_tabs", {}, { silent: true });
          sendJson(res, 200, { tabs });
        } else {
          sendJson(res, 200, { tabs: [] });
        }
        return;
      }

      if (pathname === "/api/permissions" && req.method === "GET") {
        sendJson(res, 200, permissions.getConfig());
        return;
      }

      if (pathname === "/api/permissions" && req.method === "PUT") {
        const patch = await readJsonBody<Partial<PermissionConfig>>(req);
        const updated = permissions.updateConfig(patch);
        hub.broadcastPermissions(updated);
        sendJson(res, 200, updated);
        return;
      }

      if (pathname === "/api/pause" && req.method === "POST") {
        const body = await readJsonBody<{ paused?: boolean }>(req);
        const nextPaused = typeof body.paused === "boolean" ? body.paused : !permissions.getConfig().paused;
        const updated = permissions.setPaused(nextPaused);
        hub.broadcastPermissions(updated);
        sendJson(res, 200, updated);
        return;
      }

      if (pathname === "/api/chrome/open-extensions" && req.method === "POST") {
        const opened = await installer.openChromeExtensions();
        sendJson(res, 200, { ok: opened, extensionDir: installer.getExtensionDir() });
        return;
      }

      if (pathname === "/api/chrome/reveal-extension" && req.method === "POST") {
        const opened = await installer.revealExtensionFolder();
        sendJson(res, 200, { ok: opened, extensionDir: installer.getExtensionDir() });
        return;
      }

      // ---- WhatsApp Pairing, Toggle & Messages ----
      if (pathname === "/api/whatsapp/status" && req.method === "GET") {
        sendJson(res, 200, await whatsapp.refreshStatus());
        return;
      }

      if (pathname === "/api/whatsapp/qr" && req.method === "POST") {
        sendJson(res, 200, await whatsapp.startQrPairing());
        return;
      }

      if (pathname === "/api/whatsapp/phone-code" && req.method === "POST") {
        const body = await readJsonBody<{ phoneNumber?: string; phone?: string }>(req);
        const phone = (body.phoneNumber || body.phone || "").trim();
        if (!phone) {
          sendJson(res, 400, { error: "Informe o telefone com DDI + DDD (ex.: 5511999998888)." });
          return;
        }
        sendJson(res, 200, await whatsapp.startPhoneCodePairing(phone));
        return;
      }

      if (pathname === "/api/whatsapp/logout" && req.method === "POST") {
        sendJson(res, 200, await whatsapp.logout());
        return;
      }

      if (pathname === "/api/whatsapp/allow-send" && req.method === "PUT") {
        const body = await readJsonBody<{ allowSend?: boolean }>(req);
        sendJson(res, 200, await whatsapp.setAllowSend(Boolean(body.allowSend)));
        return;
      }

      if (pathname === "/api/whatsapp/chats" && req.method === "GET") {
        const chats = await whatsapp.listChats({
          query: url.searchParams.get("query") || undefined,
          limit: Number(url.searchParams.get("limit") || 30),
        });
        sendJson(res, 200, { chats, count: chats.length });
        return;
      }

      if (pathname === "/api/whatsapp/messages" && req.method === "GET") {
        const data = await whatsapp.getMessages({
          chatJid: url.searchParams.get("chatJid") || undefined,
          chat: url.searchParams.get("chat") || undefined,
          limit: Number(url.searchParams.get("limit") || 30),
        });
        sendJson(res, 200, data);
        return;
      }

      // ---- 1-Click MCP Configuration ----
      if (pathname === "/api/mcp/clients" && req.method === "GET") {
        const stdio = installer.getStdioSpec();
        sendJson(res, 200, {
          mcpUrl: hub.getMcpUrl(),
          stdioCommand: stdio.command,
          stdioArgs: stdio.args,
          clients: installer.listClients(),
        });
        return;
      }

      if (pathname === "/api/mcp/configure" && req.method === "POST") {
        const body = await readJsonBody<{ clientId?: McpClientTarget["id"] }>(req);
        if (!body.clientId) {
          sendJson(res, 400, { error: "clientId é obrigatório." });
          return;
        }
        const result = installer.configureClient(body.clientId);
        sendJson(res, 200, { ...result, clients: installer.listClients() });
        return;
      }

      // ---- Static Panel Web UI (Frontend) ----
      if (panelDir && req.method === "GET") {
        const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
        const resolved = path.resolve(panelDir, rel);
        if (resolved.startsWith(path.resolve(panelDir)) && fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
          const ext = path.extname(resolved).toLowerCase();
          res.writeHead(200, { "Content-Type": MIME_BY_EXT[ext] || "application/octet-stream" });
          fs.createReadStream(resolved).pipe(res);
          return;
        }
      }

      sendJson(res, 404, { error: "Endpoint não encontrado." });
    } catch (err) {
      const e = err as Error & { status?: number; code?: string };
      const status = typeof e.status === "number" && e.status >= 400 && e.status < 600 ? e.status : 500;
      if (!res.headersSent) {
        sendJson(res, status, { ok: false, code: e.code, error: e.message || String(err) });
      }
    }
  });

  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", `http://${host}:${port}`);
    if (url.pathname === "/ws/extension" || url.pathname === "/ws/panel" || url.pathname === "/ws/sidepanel") {
      wss.handleUpgrade(req, socket, head, (ws) => {
        if (url.pathname === "/ws/extension") {
          hub.attachExtensionSocket(ws);
        } else {
          hub.attachPanelSocket(ws);
        }
      });
      return;
    }
    socket.destroy();
  });

  const pingInterval = setInterval(() => {
    for (const client of wss.clients) {
      if (client.readyState === 1) client.ping();
    }
  }, 20_000);
  pingInterval.unref?.();

  return {
    server,
    wss,
    start: () =>
      new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve();
        });
      }),
    stop: async () => {
      clearInterval(pingInterval);
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
