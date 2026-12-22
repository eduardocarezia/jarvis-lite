// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath, URL } from "node:url";
import { WebSocketServer } from "ws";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  JARVIS_PRODUCT_NAME,
  JARVIS_VERSION,
  type BridgeHealthResponse,
  type ChromeActionName,
  type LiteStatusSnapshot,
  type McpClientId,
  type PermissionConfig,
  type RecordingConfig,
  type SttConfig,
  type SttModelId,
} from "@jarvis-lite/shared";
import type { ChromeHubService } from "../services/chrome-hub.service.js";
import type { DesktopControlService } from "../services/desktop-control.service.js";
import type { HarnessBridgeService } from "../services/harness-bridge.service.js";
import type { McpInstallerService } from "../services/mcp-installer.service.js";
import { MediaDownloadService, type DownloadMediaOptions } from "../services/media-download.service.js";
import { createJarvisLiteMcpServer } from "../services/mcp-tools.service.js";
import type { PermissionService } from "../services/permission.service.js";
import type { SessionRecorderService } from "../services/recording.service.js";
import type { SecurityService } from "../services/security.service.js";
import type { SttSupervisorService } from "../services/stt-supervisor.service.js";
import type { WhatsAppSupervisorService } from "../services/whatsapp-supervisor.service.js";

export interface LiteServerOptions {
  host: string;
  port: number;
  hub: ChromeHubService;
  desktop: DesktopControlService;
  permissions: PermissionService;
  security: SecurityService;
  whatsapp: WhatsAppSupervisorService;
  installer: McpInstallerService;
  harness: HarnessBridgeService;
  recorder: SessionRecorderService;
  stt?: SttSupervisorService;
  panelDir?: string;
  onPanicAll?: () => Promise<void>;
}

const VALID_CHROME_ACTIONS = new Set<ChromeActionName>([
  "list_tabs",
  "get_active_tab",
  "new_tab",
  "close_tab",
  "switch_tab",
  "navigate",
  "go_back",
  "go_forward",
  "reload",
  "read_page",
  "click",
  "type",
  "press_key",
  "hover",
  "scroll",
  "select_option",
  "upload_file",
  "wait_for",
  "screenshot",
  "evaluate_js",
  "get_console_logs",
  "get_network_requests",
  "list_media",
  "download_media",
  "set_agent_active",
  "ensure_jarvis_group",
  "ensure_jarvis_window",
  "close_managed_tabs",
]);

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".mp4": "video/mp4",
};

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

function sendJson(res: ServerResponse, statusCode: number, data: unknown, extraHeaders?: Record<string, string>): void {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8", ...(extraHeaders ?? {}) });
  res.end(JSON.stringify(data));
}

function resolvePanelDir(explicit?: string): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    explicit,
    process.env.JARVIS_PANEL_DIR,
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

function streamVideoWithRange(req: IncomingMessage, res: ServerResponse, filePath: string): void {
  const stat = fs.statSync(filePath);
  const total = stat.size;
  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(range);
    if (match) {
      const start = Math.min(Number(match[1]), Math.max(0, total - 1));
      const end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${total}`,
        "Accept-Ranges": "bytes",
        "Content-Length": String(end - start + 1),
        "Content-Type": "video/mp4",
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }
  }
  res.writeHead(200, {
    "Accept-Ranges": "bytes",
    "Content-Length": String(total),
    "Content-Type": "video/mp4",
  });
  fs.createReadStream(filePath).pipe(res);
}

export function createLiteServer(opts: LiteServerOptions): {
  server: http.Server;
  wss: WebSocketServer;
  start: () => Promise<void>;
  stop: () => Promise<void>;
} {
  const { host, port, hub, desktop, permissions, security, whatsapp, installer, harness, recorder, stt, onPanicAll } = opts;
  const mediaService = new MediaDownloadService(hub);
  const panelDir = resolvePanelDir(opts.panelDir);

  function setCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
    const origin = req.headers.origin;
    if (origin && security.isAllowedOrigin(origin, port)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept, Mcp-Session-Id, Authorization, X-Jarvis-Token");
  }

  async function buildSnapshot(): Promise<LiteStatusSnapshot> {
    const waSnap = await whatsapp.refreshStatus();
    const recentChats = waSnap.running ? await whatsapp.listChats({ limit: 15 }).catch(() => []) : [];
    const stdio = installer.getStdioSpec();
    return {
      version: JARVIS_VERSION,
      productName: JARVIS_PRODUCT_NAME,
      mcpUrl: hub.getMcpUrl(),
      stdioCommand: stdio.command,
      stdioArgs: stdio.args,
      extensionDir: installer.getExtensionDir(),
      bridgesDir: harness.getBridgesDir(),
      bridgeProtocolPath: harness.getProtocolPath(),
      setupPrompt: installer.buildGuidedSetupPrompt(harness.getBridgesDir(), harness.getProtocolPath()),
      bridgeCreatorPrompt: harness.buildBridgeCreatorPrompt(),
      chrome: {
        connected: hub.isExtensionConnected(),
        paused: permissions.getConfig().paused,
        tabCount: hub.getCachedTabs().length,
        tabs: hub.getCachedTabs(),
        activeAgentTab: hub.getActiveAgentTab(),
        permissions: permissions.getConfig(),
        actions: hub.getActionLogs(),
      },
      desktop: desktop.getStatusSnapshot(),
      whatsapp: waSnap,
      recentChats,
      mcpClients: installer.listClients(),
      connectedMcpClients: installer.getConnectedClients(),
      harnessBridges: harness.listBridges(),
      harnessRuns: harness.listRuns(),
      recordings: recorder.getSnapshot(),
      stt: stt
        ? stt.getSnapshot()
        : {
            available: false,
            binaryFound: false,
            serviceRunning: false,
            state: "idle",
            loadedModelId: null,
            downloadingModelId: null,
            downloadProgress: 0,
            config: {
              enabled: false,
              provider: "local",
              cloudModel: "nova-3",
              shortcut: "Alt+Space",
              triggerMode: "smart",
              pasteMode: "realtime",
              preserveClipboard: true,
              modelId: "qwen3-asr-1.7b",
              language: "pt",
              inputDevice: "",
              customVocabulary: "",
              autoLoadOnStartup: true,
            },
            cloudKeyConfigured: false,
            cloudKeySource: "none",
            models: [],
            devices: [],
            live: null,
            history: [],
          },
    };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${host}:${port}`);
    const pathname = url.pathname;
    setCorsHeaders(req, res);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    // Health endpoint is public on loopback only (no secrets exposed) for Tauri/splash boot probing
    if (pathname === "/health" && req.method === "GET") {
      const check = security.validateHttpRequest(req, url, port, { requireToken: false });
      if (!check.ok) {
        sendJson(res, check.status, { error: check.reason });
        return;
      }
      const wa = whatsapp.getCachedSnapshot();
      const health: BridgeHealthResponse = {
        ok: true,
        app: "jarvis",
        version: JARVIS_VERSION,
        pid: process.pid,
        port,
        extensionConnected: hub.isExtensionConnected(),
        desktopServiceOnline: desktop.getStatusSnapshot().serviceOnline,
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

    // ---- Static Panel / Notch / PiP / Drag-Guide Web UI ----
    // Issues HttpOnly SameSite=Strict session cookie on loopback page load so panel fetches work cleanly without exposing secrets cross-site!
    const isProtectedEndpoint = pathname === "/mcp" || pathname === "/mcp/" || pathname.startsWith("/api/");
    if (!isProtectedEndpoint && panelDir && req.method === "GET") {
      const check = security.validateHttpRequest(req, url, port, {
        requireToken: false,
        allowTopLevelNavigate: true,
      });
      if (!check.ok) {
        sendJson(res, check.status, { error: check.reason });
        return;
      }
      const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      const resolved = path.resolve(panelDir, rel);
      if (resolved.startsWith(path.resolve(panelDir)) && fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        const ext = path.extname(resolved).toLowerCase();
        const headers: Record<string, string> = {
          "Content-Type": MIME_BY_EXT[ext] || "application/octet-stream",
          "X-Frame-Options": "DENY",
        };
        if (ext === ".html") {
          headers["Set-Cookie"] = `jarvis_session=${encodeURIComponent(security.getGatewayToken())}; HttpOnly; SameSite=Strict; Path=/`;
        }
        res.writeHead(200, headers);
        fs.createReadStream(resolved).pipe(res);
        return;
      }
    }

    // ---- Strict Anti-CSWSH / Anti-CSRF / Token Auth Gate for /mcp and /api/* (GAP-01) ----
    const gate = security.validateHttpRequest(req, url, port, {
      requireToken: true,
      requireJsonContentType: true,
    });
    if (!gate.ok) {
      security.audit({
        category: "security",
        action: `http_blocked:${pathname}`,
        allowed: false,
        reason: gate.reason,
        meta: { method: req.method, origin: req.headers.origin, fetchSite: req.headers["sec-fetch-site"] },
      });
      sendJson(res, gate.status, { ok: false, error: gate.reason });
      return;
    }

    try {
      // ---- Unified Streamable HTTP MCP Endpoint (36 tools: PC + WhatsApp + 24 antigravity-chrome + 2 aliases) ----
      if (pathname === "/mcp" || pathname === "/mcp/") {
        if (req.method === "POST") {
          const body = await readJsonBody<Record<string, unknown>>(req);
          // Track live client identity on MCP initialize so Panel shows "Conectado ao vivo ✓" (GAP-12)
          if (body && body.method === "initialize" && body.params && typeof body.params === "object") {
            const ci = (body.params as { clientInfo?: { name?: string; version?: string } }).clientInfo;
            if (ci?.name) {
              const clients = installer.recordLiveClient(ci.name, ci.version);
              hub.broadcastPanelEvent({ type: "mcp_client_connected", clients });
            }
          }

          const mcpServer = createJarvisLiteMcpServer({
            hub,
            desktop,
            whatsapp,
            mediaService,
            installer,
            security,
          });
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
          void hub.closeManagedHeadlessTabs({ reason: "mcp_session_closed", force: false }).catch(() => {});
          res.writeHead(204);
          res.end();
          return;
        }
        sendJson(
          res,
          405,
          {
            jsonrpc: "2.0",
            error: { code: -32000, message: "Endpoint MCP aceita requisições POST JSON-RPC 2.0." },
            id: null,
          },
          { Allow: "POST, DELETE, OPTIONS" },
        );
        return;
      }

      // ---- Unified Status ----
      if (pathname === "/api/status" && req.method === "GET") {
        sendJson(res, 200, await buildSnapshot());
        return;
      }

      if (pathname === "/api/panic" && req.method === "POST") {
        const updated = permissions.setPaused(true);
        await desktop.panicAll();
        harness.cancelAll();
        await hub.closeManagedHeadlessTabs({ reason: "panic", force: true }).catch(() => {});
        hub.broadcastPermissions(updated);
        desktop.syncPausedState();
        await onPanicAll?.();
        sendJson(res, 200, { ok: true, paused: true });
        return;
      }

      if (pathname === "/api/resume" && req.method === "POST") {
        const updated = permissions.updateConfig({ paused: false, allowDesktopControl: true });
        desktop.setEnabled(true);
        desktop.resume();
        hub.broadcastPermissions(updated);
        sendJson(res, 200, { ok: true, paused: false, config: updated });
        return;
      }

      // ---- Desktop PC Control, Permissions & Layer 4 Approvals ----
      if (pathname === "/api/desktop/status" && req.method === "GET") {
        sendJson(res, 200, desktop.getStatusSnapshot());
        return;
      }

      if (pathname === "/api/desktop/permissions" && req.method === "GET") {
        sendJson(res, 200, await desktop.refreshPermissions());
        return;
      }

      if (pathname === "/api/desktop/permissions/open" && req.method === "POST") {
        const body = await readJsonBody<{
          pane?: "accessibility" | "screen_recording";
          prompt?: boolean;
          showDragGuide?: boolean;
        }>(req);
        const pane = body.pane === "screen_recording" ? "screen_recording" : "accessibility";
        const perms = await desktop.refreshPermissions({
          openSettings: pane,
          showDragGuide: body.showDragGuide !== false,
          promptAccessibility: pane === "accessibility" && body.prompt === true,
          promptScreenRecording: pane === "screen_recording" && body.prompt === true,
        });
        sendJson(res, 200, perms);
        return;
      }

      if (pathname === "/api/desktop/permissions/reset" && req.method === "POST") {
        const body = await readJsonBody<{ kind?: "accessibility" | "screen_recording" }>(req);
        const kind = body.kind === "screen_recording" ? "screen_recording" : "accessibility";
        const perms = await desktop.refreshPermissions({ resetKind: kind });
        sendJson(res, 200, perms);
        return;
      }

      if (pathname === "/api/desktop/windows" && req.method === "GET") {
        const windows = await desktop.listWindows({ onScreenOnly: url.searchParams.get("onScreenOnly") === "true" });
        sendJson(res, 200, { count: windows.length, windows });
        return;
      }

      if (pathname === "/api/desktop/approval" && req.method === "POST") {
        const body = await readJsonBody<{
          approvalId?: string;
          decision?: "approved_once" | "approved_lease" | "denied";
        }>(req);
        if (!body.approvalId || !body.decision) {
          sendJson(res, 400, { error: "approvalId e decision são obrigatórios." });
          return;
        }
        const resolved = desktop.resolveApproval(body.approvalId, body.decision);
        if (!resolved) {
          sendJson(res, 404, { error: "Aprovação não encontrada ou já expirada." });
          return;
        }
        sendJson(res, 200, { ok: true, approval: resolved });
        return;
      }

      // ---- Harness Bridges (Chrome Sidebar -> Local AI Harness) ----
      if ((pathname === "/api/harness/bridges" || pathname === "/api/harnesses") && req.method === "GET") {
        sendJson(res, 200, {
          bridgesDir: harness.getBridgesDir(),
          protocolPath: harness.getProtocolPath(),
          bridgeCreatorPrompt: harness.buildBridgeCreatorPrompt(),
          bridges: harness.listBridges(),
          runs: harness.listRuns(),
        });
        return;
      }

      if (pathname === "/api/harness/run" && req.method === "POST") {
        const body = await readJsonBody<{
          bridgeId?: string;
          prompt?: string;
          includeTabContext?: boolean;
          tabContext?: { tabId?: number; url?: string; title?: string; textExcerpt?: string };
        }>(req);
        if (!body.bridgeId || !body.prompt) {
          sendJson(res, 400, { error: "bridgeId e prompt são obrigatórios." });
          return;
        }
        const run = harness.startRun({
          bridgeId: body.bridgeId,
          prompt: body.prompt,
          includeTabContext: body.includeTabContext,
          tabContext: body.tabContext,
        });
        sendJson(res, 200, { ok: true, run });
        return;
      }

      if (pathname === "/api/harness/cancel" && req.method === "POST") {
        const body = await readJsonBody<{ runId?: string }>(req);
        const ok = body.runId ? harness.cancelRun(body.runId) : false;
        sendJson(res, 200, { ok });
        return;
      }

      if (pathname === "/api/harness/reveal-bridges" && req.method === "POST") {
        const ok = await installer.revealFolder(harness.getBridgesDir());
        sendJson(res, 200, { ok, bridgesDir: harness.getBridgesDir() });
        return;
      }

      // ---- Compact FFmpeg Session Recordings (Review Protocol) ----
      if (pathname === "/api/recordings" && req.method === "GET") {
        sendJson(res, 200, recorder.getSnapshot());
        return;
      }

      if (pathname === "/api/recordings/config" && req.method === "PUT") {
        const patch = await readJsonBody<Partial<RecordingConfig>>(req);
        sendJson(res, 200, recorder.updateConfig(patch));
        return;
      }

      if (pathname === "/api/recordings/finalize" && req.method === "POST") {
        const session = await recorder.finalizeActiveSession();
        sendJson(res, 200, { ok: true, session, recordings: recorder.getSnapshot() });
        return;
      }

      const recTimelineMatch = /^\/api\/recordings\/([^/]+)\/timeline$/.exec(pathname);
      if (recTimelineMatch && req.method === "GET") {
        const id = decodeURIComponent(recTimelineMatch[1]!);
        sendJson(res, 200, { sessionId: id, entries: recorder.getTimeline(id) });
        return;
      }

      const recVideoMatch = /^\/api\/recordings\/([^/]+)\/video$/.exec(pathname);
      if (recVideoMatch && req.method === "GET") {
        const id = decodeURIComponent(recVideoMatch[1]!);
        const videoPath = recorder.getVideoPath(id);
        if (!videoPath) {
          sendJson(res, 404, { error: "Vídeo da sessão não encontrado." });
          return;
        }
        streamVideoWithRange(req, res, videoPath);
        return;
      }

      const recDeleteMatch = /^\/api\/recordings\/([^/]+)$/.exec(pathname);
      if (recDeleteMatch && req.method === "DELETE") {
        const id = decodeURIComponent(recDeleteMatch[1]!);
        const ok = recorder.deleteSession(id);
        sendJson(res, ok ? 200 : 404, { ok });
        return;
      }

      // ---- Chrome Control, Debug & Permissions (100% parity with antigravity-in-chrome) ----
      if (pathname === "/api/tabs" && req.method === "GET") {
        if (hub.isExtensionConnected()) {
          try {
            const tabs = await hub.invokeChrome("list_tabs", {}, { silent: true });
            sendJson(res, 200, { tabs });
            return;
          } catch {
            sendJson(res, 200, { tabs: hub.getCachedTabs() });
            return;
          }
        }
        sendJson(res, 200, { tabs: hub.getCachedTabs() });
        return;
      }

      if (pathname === "/api/actions" && req.method === "GET") {
        sendJson(res, 200, { actions: hub.getActionLogs() });
        return;
      }

      if (pathname === "/api/media" && req.method === "GET") {
        if (!hub.isExtensionConnected()) {
          sendJson(res, 200, { items: [], drmDetectedOnPage: false });
          return;
        }
        const tabIdParam = url.searchParams.get("tabId");
        const parsedTabId = tabIdParam !== null && tabIdParam.trim() !== "" ? Number(tabIdParam) : undefined;
        if (parsedTabId !== undefined && (!Number.isInteger(parsedTabId) || parsedTabId < 0)) {
          sendJson(res, 400, { ok: false, error: "Parâmetro 'tabId' inválido." });
          return;
        }
        const data = await hub.invokeChrome("list_media", parsedTabId !== undefined ? { tabId: parsedTabId } : {}, {
          silent: true,
        });
        sendJson(res, 200, data);
        return;
      }

      if (pathname === "/api/media/download" && req.method === "POST") {
        const body = await readJsonBody<DownloadMediaOptions>(req);
        if (!body.url || typeof body.url !== "string") {
          sendJson(res, 400, { ok: false, error: "Campo 'url' é obrigatório." });
          return;
        }
        const result = await mediaService.download(body);
        sendJson(res, 200, result);
        return;
      }

      if (pathname === "/api/rpc" && req.method === "POST") {
        const body = await readJsonBody<{
          action?: ChromeActionName;
          params?: Record<string, unknown>;
          timeoutMs?: number;
          silent?: boolean;
        }>(req);
        if (!body.action || typeof body.action !== "string" || !VALID_CHROME_ACTIONS.has(body.action)) {
          sendJson(res, 400, {
            ok: false,
            error: `Campo 'action' inválido ou ausente: ${String(body.action ?? "")}`,
          });
          return;
        }
        const rpcParams = body.params && typeof body.params === "object" ? body.params : {};
        if (body.action === "upload_file") {
          const files = Array.isArray(rpcParams.files) ? rpcParams.files.map(String) : [];
          if (files.length > 0) {
            const check = security.checkUploadPaths(files);
            if (!check.allowed) {
              security.audit({
                category: "chrome",
                action: "upload_file",
                allowed: false,
                reason: check.reason,
                meta: { files, via: "http_rpc" },
              });
              sendJson(res, 403, { ok: false, error: check.reason || "Upload bloqueado por segurança." });
              return;
            }
          }
        }
        const result = await hub.invokeChrome(body.action, rpcParams, {
          timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
          silent: typeof body.silent === "boolean" ? body.silent : undefined,
        });
        sendJson(res, 200, { ok: true, result });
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
        desktop.syncPausedState();
        sendJson(res, 200, updated);
        return;
      }

      if (pathname === "/api/pause" && req.method === "POST") {
        const body = await readJsonBody<{ paused?: boolean }>(req);
        const nextPaused = typeof body.paused === "boolean" ? body.paused : !permissions.getConfig().paused;
        const updated = permissions.setPaused(nextPaused);
        hub.broadcastPermissions(updated);
        if (updated.paused) {
          desktop.syncPausedState();
        } else {
          desktop.resume();
        }
        sendJson(res, 200, updated);
        return;
      }

      if (pathname === "/api/chrome/open-extensions" && req.method === "POST") {
        const opened = await installer.openChromeExtensions();
        sendJson(res, 200, { ...opened, extensionDir: installer.getExtensionDir() });
        return;
      }

      if (pathname === "/api/chrome/auto-install" && req.method === "POST") {
        const body = await readJsonBody<{ bridgeId?: string; openBrowser?: boolean; autoFallback?: boolean }>(req);
        const { all: bridges, ready: orderedReady, headlessReady } = harness.getChromeAutoInstallCandidates();

        const chosen = body.bridgeId
          ? bridges.find((b) => b.id === body.bridgeId)
          : orderedReady[0];
        if (!chosen) {
          sendJson(res, 400, {
            ok: false,
            error:
              "Nenhum harness local encontrado (Antigravity (App), Claude Code, Codex CLI, Gemini CLI). Instale um deles ou use 'Copiar prompt' na sua IA.",
          });
          return;
        }

        const bridgeToMcpClient: Partial<Record<string, McpClientId>> = {
          "antigravity-app": "antigravity",
          "claude-code": "claude_code",
          "codex-cli": "codex",
        };
        const syncMcpFor = (bridgeId: string) => {
          const mcpClientId = bridgeToMcpClient[bridgeId];
          if (mcpClientId) {
            try {
              installer.configureClient(mcpClientId);
            } catch {
              // Non-fatal
            }
          }
        };

        let browserInfo = { ok: true, browser: "Chrome" };
        if (body.openBrowser !== false) {
          browserInfo = await installer.openChromeExtensions().catch(() => ({ ok: false, browser: "Chrome" }));
        }

        const prompt = harness.buildChromeAutoInstallPrompt(installer.getExtensionDir());
        const remainingFallbacks =
          body.autoFallback === false ? [] : headlessReady.filter((b) => b.id !== chosen.id);

        const launchWithFallback = async (
          targetBridge: (typeof bridges)[number],
          fallbacks: Array<(typeof bridges)[number]>,
          preludePrefix = "",
          fallbackFrom?: string,
        ) => {
          syncMcpFor(targetBridge.id);
          const extraEnv: Record<string, string> = {};
          let preludeLog = preludePrefix;

          if (targetBridge.id === "claude-code") {
            const deadProxy = await harness.detectDeadClaudeLocalProxy();
            if (deadProxy) {
              extraEnv.JARVIS_CLAUDE_BYPASS_PROXY = "1";
              preludeLog += `⚠ Proxy local do Claude Code (${deadProxy}) está offline — conectando direto na API da Anthropic...\n`;
            }
          }

          return harness.startRun({
            bridgeId: targetBridge.id,
            prompt,
            extraEnv,
            preludeLog: preludeLog || undefined,
            fallbackFrom,
            onFinished: (finishedRun) => {
              const shouldFallback = finishedRun.status === "error" && !hub.isExtensionConnected() && fallbacks.length > 0;
              if (shouldFallback) {
                const [nextBridge, ...rest] = fallbacks;
                if (!nextBridge) return;
                const reason = finishedRun.friendlyError || finishedRun.error || "Falha ao executar";
                const fbPrelude = `⚠ ${reason}\n↻ Tentando automaticamente com ${nextBridge.name}...\n\n`;
                void launchWithFallback(nextBridge, rest, fbPrelude, targetBridge.name).then((nextRun) => {
                  hub.broadcastPanelEvent({
                    type: "harness_failover",
                    fromRunId: finishedRun.runId,
                    toRunId: nextRun.runId,
                    fromName: targetBridge.name,
                    toName: nextBridge.name,
                    reason,
                  });
                });
              }
            },
          });
        };

        const run = await launchWithFallback(chosen, remainingFallbacks);
        sendJson(res, 200, {
          ok: true,
          run,
          bridgeId: chosen.id,
          bridgeName: chosen.name,
          browser: browserInfo.browser,
          extensionDir: installer.getExtensionDir(),
        });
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
          connectedClients: installer.getConnectedClients(),
        });
        return;
      }

      if ((pathname === "/api/mcp/configure" || pathname === "/api/mcp/install") && req.method === "POST") {
        const body = await readJsonBody<{ clientId?: McpClientId }>(req);
        if (!body.clientId) {
          sendJson(res, 400, { error: "clientId é obrigatório." });
          return;
        }
        const result = installer.configureClient(body.clientId);
        sendJson(res, 200, { ...result, clients: installer.listClients() });
        return;
      }

      // ---- Local Real-Time Speech-to-Text (Ditado Local) ----
      if (pathname.startsWith("/api/stt")) {
        if (!stt) {
          sendJson(res, 503, { ok: false, error: "Serviço de Ditado local não inicializado." });
          return;
        }
        if (pathname === "/api/stt/status" && req.method === "GET") {
          sendJson(res, 200, stt.getSnapshot());
          return;
        }
        if (pathname === "/api/stt/config" && req.method === "PUT") {
          const body = await readJsonBody<Partial<SttConfig>>(req);
          sendJson(res, 200, { ok: true, stt: await stt.updateConfig(body) });
          return;
        }
        if (pathname === "/api/stt/cloud-key" && req.method === "POST") {
          const body = await readJsonBody<{ apiKey?: string }>(req);
          sendJson(res, 200, { ok: true, stt: stt.saveCloudKey(String(body.apiKey ?? "")) });
          return;
        }
        if (pathname === "/api/stt/devices" && req.method === "POST") {
          const devices = await stt.refreshDevices();
          sendJson(res, 200, { ok: true, devices, stt: stt.getSnapshot() });
          return;
        }
        if (pathname === "/api/stt/models/download" && req.method === "POST") {
          const body = await readJsonBody<{ modelId?: SttModelId }>(req);
          if (!body.modelId) {
            sendJson(res, 400, { ok: false, error: "modelId é obrigatório." });
            return;
          }
          // Kick off download asynchronously so UI receives streaming progress via WebSocket immediately
          void stt.downloadModel(body.modelId).catch(() => {});
          sendJson(res, 202, { ok: true, stt: stt.getSnapshot() });
          return;
        }
        if (pathname === "/api/stt/models/cancel-download" && req.method === "POST") {
          sendJson(res, 200, { ok: true, stt: stt.cancelDownload() });
          return;
        }
        if (pathname === "/api/stt/models/delete" && req.method === "POST") {
          const body = await readJsonBody<{ modelId?: SttModelId }>(req);
          if (!body.modelId) {
            sendJson(res, 400, { ok: false, error: "modelId é obrigatório." });
            return;
          }
          sendJson(res, 200, { ok: true, stt: await stt.deleteModel(body.modelId) });
          return;
        }
        if (pathname === "/api/stt/start" && req.method === "POST") {
          sendJson(res, 200, { ok: true, stt: await stt.startDictation() });
          return;
        }
        if (pathname === "/api/stt/stop" && req.method === "POST") {
          sendJson(res, 200, { ok: true, stt: await stt.stopDictation() });
          return;
        }
        if (pathname === "/api/stt/cancel" && req.method === "POST") {
          sendJson(res, 200, { ok: true, stt: await stt.cancelDictation() });
          return;
        }
        if (pathname === "/api/stt/shortcut" && req.method === "POST") {
          const body = await readJsonBody<{ phase?: "pressed" | "released" }>(req);
          const phase = body.phase === "released" ? "released" : "pressed";
          const snap = await stt.handleShortcutEvent(phase).catch((err) => {
            throw err;
          });
          sendJson(res, 200, { ok: true, stt: snap });
          return;
        }
        if (pathname === "/api/stt/history/clear" && req.method === "POST") {
          sendJson(res, 200, { ok: true, stt: stt.clearHistory() });
          return;
        }
        if (pathname === "/api/stt/reveal-models" && req.method === "POST") {
          const opened = await stt.revealModelsFolder();
          sendJson(res, 200, { ok: opened });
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
    // Anti-CSWSH mandatory check on EVERY WebSocket upgrade (GAP-01)!
    const wsGate = security.validateWebSocketUpgrade(req, url, port);
    if (!wsGate.ok) {
      security.audit({
        category: "security",
        action: `ws_blocked:${url.pathname}`,
        allowed: false,
        reason: wsGate.reason,
        meta: { origin: req.headers.origin, fetchSite: req.headers["sec-fetch-site"] },
      });
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    if (
      url.pathname === "/ws/extension" ||
      url.pathname === "/ws/panel" ||
      url.pathname === "/ws/sidepanel" ||
      url.pathname === "/ws/pip"
    ) {
      wss.handleUpgrade(req, socket, head, (ws) => {
        if (url.pathname === "/ws/extension") {
          hub.attachExtensionSocket(ws);
        } else if (url.pathname === "/ws/pip") {
          desktop.attachPipSocket(ws);
        } else {
          hub.attachPanelSocket(ws);
        }
      });
      return;
    }
    socket.destroy();
  });

  const pingInterval = setInterval(() => {
    // Protocol ping for panel/pip sockets + JSON application ping for Chrome MV3 Service Worker keepalive (GAP-19)
    hub.sendKeepalivePing();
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
      hub.dispose();
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
