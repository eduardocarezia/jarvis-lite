// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import crypto from "node:crypto";
import type { WebSocket } from "ws";
import {
  BRIDGE_PROTOCOL_VERSION,
  type ActionLogEntry,
  type ActiveAgentTabInfo,
  type BridgeToExtensionMessage,
  type ChromeActionName,
  type ExtensionToBridgeMessage,
  type HarnessBridgeDescriptor,
  type HarnessRunRecord,
  type PanelStreamEvent,
  type PermissionConfig,
  type TabInfo,
} from "@jarvis-lite/shared";
import type { PermissionService } from "./permission.service.js";
import type { SessionRecorderService } from "./recording.service.js";

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const MAX_ACTION_LOGS = 80;
const DEFAULT_RPC_TIMEOUT_MS = 35_000;

export interface InvokeChromeOptions {
  timeoutMs?: number;
  silent?: boolean;
}

export interface ChromeHubHooks {
  onPanicAll?: () => void;
  onSidebarRunHarness?: (input: {
    bridgeId: string;
    prompt: string;
    includeTabContext?: boolean;
    tabContext?: { tabId?: number; url?: string; title?: string; textExcerpt?: string };
  }) => HarnessRunRecord;
  onSidebarCancelHarness?: (runId: string) => void;
  onSidebarListBridges?: () => { bridges: HarnessBridgeDescriptor[]; runs: HarnessRunRecord[] };
  onChromeFrameForPip?: (frame: {
    appName: string;
    windowTitle: string;
    width: number;
    height: number;
    mimeType: "image/jpeg" | "image/png";
    dataBase64: string;
    stepLabel: string;
  }) => void;
}

const PRE_ACTION_OVERLAY_ACTIONS = new Set<ChromeActionName>([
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
  "evaluate_js",
  "get_console_logs",
  "get_network_requests",
]);

const SILENT_LOG_ACTIONS = new Set<ChromeActionName>(["list_tabs", "get_active_tab", "set_agent_active", "ensure_jarvis_window"]);

const NON_TAB_FALLBACK_ACTIONS = new Set<ChromeActionName>([
  "new_tab",
  "close_tab",
  "switch_tab",
  "list_tabs",
  "get_active_tab",
  "download_media",
  "set_agent_active",
  "ensure_jarvis_window",
]);

export class ChromeHubService {
  private extensionSocket: WebSocket | null = null;
  private panelSockets = new Set<WebSocket>();
  private pendingCalls = new Map<string, PendingCall>();
  private cachedTabs: TabInfo[] = [];
  private actionLogs: ActionLogEntry[] = [];
  private activeOverlayTimers = new Map<number, NodeJS.Timeout>();
  private activeAgentTab: ActiveAgentTabInfo | null = null;
  private hooks: ChromeHubHooks = {};

  constructor(
    private readonly permissions: PermissionService,
    private readonly mcpUrl: string,
    private readonly recorder?: SessionRecorderService,
  ) {}

  setHooks(hooks: ChromeHubHooks): void {
    this.hooks = hooks;
  }

  isExtensionConnected(): boolean {
    return this.extensionSocket !== null && this.extensionSocket.readyState === 1;
  }

  getCachedTabs(): TabInfo[] {
    return [...this.cachedTabs];
  }

  getActionLogs(): ActionLogEntry[] {
    return [...this.actionLogs];
  }

  getActiveAgentTab(): ActiveAgentTabInfo | null {
    return this.activeAgentTab ? { ...this.activeAgentTab } : null;
  }

  getMcpUrl(): string {
    return this.mcpUrl;
  }

  /**
   * Application-level JSON ping resets Chrome MV3 Service Worker 30s idle timer (GAP-19 / OPS-04).
   */
  sendKeepalivePing(): void {
    if (this.extensionSocket && this.extensionSocket.readyState === 1) {
      this.sendToExtension({ type: "ping", ts: Date.now() });
    }
  }

  sendToExtension(msg: BridgeToExtensionMessage): void {
    if (this.extensionSocket && this.extensionSocket.readyState === 1) {
      this.extensionSocket.send(JSON.stringify(msg));
    }
  }

  attachExtensionSocket(ws: WebSocket): void {
    if (this.extensionSocket && this.extensionSocket !== ws) {
      try {
        this.extensionSocket.close(1000, "Replaced by newer extension connection");
      } catch {
        // ignore
      }
    }

    this.extensionSocket = ws;
    this.sendToExtension({
      type: "bridge_ready",
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      mcpUrl: this.mcpUrl,
    });
    if (this.hooks.onSidebarListBridges) {
      const { bridges, runs } = this.hooks.onSidebarListBridges();
      this.sendToExtension({ type: "harness_bridges", bridges, activeRuns: runs });
    }

    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as ExtensionToBridgeMessage;
        this.handleExtensionMessage(msg);
      } catch {
        // ignore malformed payloads
      }
    });

    ws.on("close", () => {
      if (this.extensionSocket === ws) {
        this.extensionSocket = null;
        for (const [, pending] of this.pendingCalls) {
          clearTimeout(pending.timer);
          pending.reject(new Error("Extensão do Chrome desconectou durante a ação."));
        }
        this.pendingCalls.clear();
        this.clearAllOverlayState(false);
        this.broadcastStatus();
      }
    });

    this.broadcastStatus();
  }

  attachPanelSocket(ws: WebSocket): void {
    this.panelSockets.add(ws);
    this.sendToPanel(ws, {
      type: "status",
      extensionConnected: this.isExtensionConnected(),
      paused: this.permissions.getConfig().paused,
      mcpUrl: this.mcpUrl,
      tabs: this.cachedTabs,
      activeAgentTab: this.activeAgentTab,
    });
    this.sendToPanel(ws, {
      type: "permissions_updated",
      config: this.permissions.getConfig(),
    });

    ws.on("close", () => {
      this.panelSockets.delete(ws);
    });
  }

  broadcastPanelEvent(event: PanelStreamEvent): void {
    const payload = JSON.stringify(event);
    for (const ws of this.panelSockets) {
      if (ws.readyState === 1) {
        ws.send(payload);
      }
    }
  }

  broadcastStatus(): void {
    this.broadcastPanelEvent({
      type: "status",
      extensionConnected: this.isExtensionConnected(),
      paused: this.permissions.getConfig().paused,
      mcpUrl: this.mcpUrl,
      tabs: this.cachedTabs,
      activeAgentTab: this.activeAgentTab,
    });
  }

  broadcastPermissions(config: PermissionConfig): void {
    this.broadcastPanelEvent({ type: "permissions_updated", config });
    this.broadcastStatus();
  }

  private sendToPanel(ws: WebSocket, event: PanelStreamEvent): void {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify(event));
    }
  }

  private handleExtensionMessage(msg: ExtensionToBridgeMessage): void {
    switch (msg.type) {
      case "extension_hello": {
        this.cachedTabs = msg.tabs ?? [];
        if (typeof msg.paused === "boolean" && msg.paused !== this.permissions.getConfig().paused) {
          this.permissions.setPaused(msg.paused);
        }
        this.broadcastStatus();
        break;
      }
      case "tabs_updated": {
        this.cachedTabs = msg.tabs ?? [];
        const liveIds = new Set(this.cachedTabs.map((t) => t.id));
        for (const tabId of [...this.activeOverlayTimers.keys()]) {
          if (!liveIds.has(tabId)) this.clearOverlayState(tabId, false);
        }
        if (this.activeAgentTab && !liveIds.has(this.activeAgentTab.tabId)) {
          this.activeAgentTab = null;
        }
        this.broadcastStatus();
        break;
      }
      case "agent_paused": {
        const updated = this.permissions.setPaused(msg.paused);
        if (msg.paused) {
          this.clearAllOverlayState(false);
          if (msg.panicAll) {
            this.hooks.onPanicAll?.();
          }
        }
        this.broadcastPermissions(updated);
        break;
      }
      case "sidebar_list_bridges": {
        if (this.hooks.onSidebarListBridges) {
          const { bridges, runs } = this.hooks.onSidebarListBridges();
          this.sendToExtension({ type: "harness_bridges", bridges, activeRuns: runs });
        }
        break;
      }
      case "sidebar_run_harness": {
        if (this.hooks.onSidebarRunHarness) {
          try {
            const run = this.hooks.onSidebarRunHarness({
              bridgeId: msg.bridgeId,
              prompt: msg.prompt,
              includeTabContext: msg.includeTabContext,
              tabContext: msg.tabContext,
            });
            this.sendToExtension({ type: "harness_started", run });
          } catch (err) {
            this.sendToExtension({
              type: "harness_done",
              run: {
                runId: msg.requestId || crypto.randomUUID(),
                bridgeId: msg.bridgeId,
                bridgeName: msg.bridgeId,
                prompt: msg.prompt,
                includeTabContext: Boolean(msg.includeTabContext),
                status: "error",
                output: "",
                startedAt: Date.now(),
                finishedAt: Date.now(),
                error: err instanceof Error ? err.message : String(err),
              },
            });
          }
        }
        break;
      }
      case "sidebar_cancel_harness": {
        this.hooks.onSidebarCancelHarness?.(msg.runId);
        break;
      }
      case "rpc_response": {
        const pending = this.pendingCalls.get(msg.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingCalls.delete(msg.id);
        if (msg.ok) pending.resolve(msg.result);
        else pending.reject(new Error(msg.error || "Erro desconhecido na extensão do Chrome."));
        break;
      }
      case "pong":
        break;
    }
  }

  private resolveTargetUrl(action: ChromeActionName, params: Record<string, unknown>): string | undefined {
    if (action === "new_tab") return typeof params.url === "string" ? params.url : undefined;
    if (action === "navigate" && typeof params.url === "string") return params.url;
    if (action === "list_tabs" || action === "get_active_tab" || action === "set_agent_active" || action === "ensure_jarvis_window") {
      return undefined;
    }
    const tabId = typeof params.tabId === "number" ? params.tabId : undefined;
    const tab = tabId ? this.cachedTabs.find((t) => t.id === tabId) : this.cachedTabs.find((t) => t.active);
    return tab?.url;
  }

  private formatActionSummary(action: ChromeActionName, params: Record<string, unknown>): string {
    switch (action) {
      case "navigate":
        return `Navegar para ${String(params.url ?? "")}`;
      case "new_tab":
        return `Nova aba ${params.url ? String(params.url) : ""}`.trim();
      case "click":
        return `Clicar em ${params.ref ? String(params.ref) : params.selector ? String(params.selector) : `(${params.x}, ${params.y})`}`;
      case "type":
        return `Digitar em ${String(params.ref ?? params.selector ?? "campo focado")}`;
      case "press_key":
        return `Tecla ${String(params.key ?? "")}`;
      case "read_page":
        return "Ler estrutura da página";
      case "screenshot":
        return "Capturar screenshot";
      case "evaluate_js":
        return "Executar JavaScript";
      case "scroll":
        return `Rolar página (${String(params.direction ?? "down")})`;
      case "upload_file": {
        const files = Array.isArray(params.files) ? params.files : [];
        return `Anexar ${files.length} arquivo(s)`;
      }
      case "list_media":
        return "Listar mídia da aba";
      case "download_media":
        return `Baixar mídia (${String(params.filename ?? params.url ?? "")})`;
      default:
        return action.replace(/_/g, " ");
    }
  }

  private recordLog(entry: ActionLogEntry): void {
    const idx = this.actionLogs.findIndex((item) => item.id === entry.id);
    if (idx >= 0) {
      this.actionLogs[idx] = entry;
    } else {
      this.actionLogs.unshift(entry);
      if (this.actionLogs.length > MAX_ACTION_LOGS) this.actionLogs.pop();
    }
    this.broadcastPanelEvent({ type: "action_log", entry });
  }

  private clearOverlayState(tabId: number | undefined, broadcast = true): void {
    if (!tabId) return;
    const prev = this.activeOverlayTimers.get(tabId);
    if (prev) {
      clearTimeout(prev);
      this.activeOverlayTimers.delete(tabId);
    }
    if (this.activeAgentTab?.tabId === tabId) {
      this.activeAgentTab = null;
      if (broadcast) this.broadcastStatus();
    }
  }

  private clearAllOverlayState(broadcast = true): void {
    for (const timer of this.activeOverlayTimers.values()) clearTimeout(timer);
    this.activeOverlayTimers.clear();
    if (this.activeAgentTab !== null) {
      this.activeAgentTab = null;
      if (broadcast) this.broadcastStatus();
    }
  }

  private pulseOverlay(tabId: number | undefined, label: string, tabMeta?: { title?: string; url?: string }): void {
    if (!tabId || !this.isExtensionConnected()) return;
    const prev = this.activeOverlayTimers.get(tabId);
    if (prev) clearTimeout(prev);

    const matchedTab = this.cachedTabs.find((t) => t.id === tabId);
    this.activeAgentTab = {
      tabId,
      title: tabMeta?.title ?? matchedTab?.title,
      url: tabMeta?.url ?? matchedTab?.url,
      label,
    };
    this.broadcastStatus();

    this.sendToExtension({
      type: "rpc_request",
      id: `overlay_${crypto.randomUUID()}`,
      action: "set_agent_active",
      params: { tabId, active: true, label },
    });

    const timer = setTimeout(() => {
      this.activeOverlayTimers.delete(tabId);
      if (this.activeAgentTab?.tabId === tabId) {
        this.activeAgentTab = null;
        this.broadcastStatus();
      }
      if (this.isExtensionConnected()) {
        this.sendToExtension({
          type: "rpc_request",
          id: `overlay_${crypto.randomUUID()}`,
          action: "set_agent_active",
          params: { tabId, active: false },
        });
      }
    }, 15_000);
    timer.unref?.();
    this.activeOverlayTimers.set(tabId, timer);
  }

  async invokeChrome<T = unknown>(
    action: ChromeActionName,
    params: Record<string, unknown> = {},
    timeoutOrOptions: number | InvokeChromeOptions = DEFAULT_RPC_TIMEOUT_MS,
  ): Promise<T> {
    if (!this.isExtensionConnected()) {
      throw new Error(
        "Extensão 'Jarvis in Chrome' não está conectada. Peça para sua IA instalar automaticamente (pc_apps action='setup_chrome_extension_guide') ou carregue no Chrome.",
      );
    }

    const timeoutMs =
      typeof timeoutOrOptions === "number"
        ? timeoutOrOptions
        : (timeoutOrOptions.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS);
    const silent = typeof timeoutOrOptions === "object" && timeoutOrOptions !== null ? Boolean(timeoutOrOptions.silent) : false;

    const targetUrl = this.resolveTargetUrl(action, params);
    const check = this.permissions.checkAction(action, targetUrl);
    const logId = crypto.randomUUID();
    const tabId =
      typeof params.tabId === "number"
        ? params.tabId
        : NON_TAB_FALLBACK_ACTIONS.has(action)
          ? undefined
          : this.cachedTabs.find((t) => t.active)?.id;
    const summary = this.formatActionSummary(action, params);
    const startedAt = Date.now();

    if (!check.allowed) {
      if (!silent && action !== "set_agent_active") {
        this.recordLog({ id: logId, timestamp: startedAt, source: "chrome", action, tabId, summary, status: "blocked", error: check.reason });
        this.recorder?.recordEvent({ source: "chrome", appName: "Chrome", action, summary, status: "blocked", error: check.reason });
      }
      throw new Error(check.reason || "Ação bloqueada pelas permissões do Jarvis.");
    }

    const shouldLog = !silent && !SILENT_LOG_ACTIONS.has(action);
    const shouldPulseBefore = !silent && PRE_ACTION_OVERLAY_ACTIONS.has(action);

    if (shouldLog) {
      this.recordLog({ id: logId, timestamp: startedAt, source: "chrome", action, tabId, summary, status: "running" });
    }
    if (shouldPulseBefore) {
      this.pulseOverlay(tabId, summary);
    }

    const id = crypto.randomUUID();
    try {
      const result = await new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingCalls.delete(id);
          reject(new Error(`Timeout ao executar ${action} no Chrome (${timeoutMs}ms).`));
        }, timeoutMs);

        this.pendingCalls.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
        this.sendToExtension({ type: "rpc_request", id, action, params });
      });

      let resolvedTabId = tabId;
      if (action === "new_tab" && result && typeof result === "object" && "id" in result) {
        const created = result as { id: number; title?: string; url?: string };
        const createdId = Number(created.id);
        if (Number.isFinite(createdId) && createdId > 0) {
          resolvedTabId = createdId;
          if (!silent) this.pulseOverlay(createdId, summary, { title: created.title, url: created.url });
        }
      } else if (action === "close_tab") {
        const closedTabId = typeof params.tabId === "number" ? params.tabId : undefined;
        this.clearOverlayState(closedTabId);
      } else if (action === "screenshot" && result && typeof result === "object" && "dataUrl" in result) {
        const shot = result as unknown as { dataUrl: string; width: number; height: number };
        const commaIdx = shot.dataUrl.indexOf(",");
        const base64 = commaIdx >= 0 ? shot.dataUrl.slice(commaIdx + 1) : shot.dataUrl;
        const matchedTab = this.cachedTabs.find((t) => t.id === resolvedTabId);
        this.recorder?.recordFrame(base64, "Chrome");
        this.hooks.onChromeFrameForPip?.({
          appName: "Google Chrome",
          windowTitle: matchedTab?.title || "Aba do Chrome",
          width: shot.width || 1280,
          height: shot.height || 720,
          mimeType: shot.dataUrl.includes("image/png") ? "image/png" : "image/jpeg",
          dataBase64: base64,
          stepLabel: summary,
        });
      }

      if (shouldLog) {
        this.recordLog({
          id: logId,
          timestamp: startedAt,
          source: "chrome",
          action,
          tabId: resolvedTabId,
          summary,
          status: "done",
          durationMs: Date.now() - startedAt,
        });
        this.recorder?.recordEvent({
          source: "chrome",
          appName: "Chrome",
          action,
          summary,
          status: "done",
        });
      }
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (shouldLog) {
        this.recordLog({
          id: logId,
          timestamp: startedAt,
          source: "chrome",
          action,
          tabId,
          summary,
          status: "error",
          durationMs: Date.now() - startedAt,
          error: message,
        });
        this.recorder?.recordEvent({
          source: "chrome",
          appName: "Chrome",
          action,
          summary,
          status: "error",
          error: message,
        });
      }
      throw err;
    }
  }
}
