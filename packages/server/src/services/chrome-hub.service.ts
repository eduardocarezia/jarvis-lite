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
  type ChromePipFramePayload,
  type ExtensionToBridgeMessage,
  type HarnessBridgeDescriptor,
  type HarnessRunRecord,
  type PanelStreamEvent,
  type PermissionConfig,
  type PipCursorState,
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
export const DEFAULT_IDLE_AUTO_CLOSE_MS = 30_000;

export interface ChromeHubOptions {
  idleAutoCloseMs?: number;
}

export interface CloseManagedTabsResult {
  closed: boolean;
  closedTabIds: number[];
  skippedTabIds?: number[];
  groupClosed: boolean;
  remainingInGroup: number;
}

interface ManagedHeadlessTabState {
  tabId: number;
  keepOpen: boolean;
  lastActionAt: number;
  idleTimer: NodeJS.Timeout | null;
}

export interface InvokeChromeOptions {
  timeoutMs?: number;
  silent?: boolean;
}

export interface ChromeHubHooks {
  onPanicAll?: () => void;
  onPausedChanged?: (paused: boolean) => void;
  hasActiveHarnessRuns?: () => boolean;
  onSidebarRunHarness?: (input: {
    bridgeId: string;
    prompt: string;
    includeTabContext?: boolean;
    tabContext?: { tabId?: number; url?: string; title?: string; textExcerpt?: string };
  }) => HarnessRunRecord;
  onSidebarCancelHarness?: (runId: string) => void;
  onSidebarListBridges?: () => { bridges: HarnessBridgeDescriptor[]; runs: HarnessRunRecord[] };
  onChromeFrameForPip?: (frame: {
    tabId?: number;
    appName: string;
    windowTitle: string;
    url?: string;
    width: number;
    height: number;
    mimeType: "image/jpeg" | "image/png";
    dataBase64: string;
    stepLabel: string;
    cursorXNorm?: number;
    cursorYNorm?: number;
    click?: boolean;
    cursorState?: PipCursorState;
    managedByJarvis?: boolean;
    ts?: number;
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

const SILENT_LOG_ACTIONS = new Set<ChromeActionName>([
  "list_tabs",
  "get_active_tab",
  "set_agent_active",
  "ensure_jarvis_window",
  "ensure_jarvis_group",
]);

const NON_TAB_FALLBACK_ACTIONS = new Set<ChromeActionName>([
  "new_tab",
  "close_tab",
  "close_managed_tabs",
  "switch_tab",
  "list_tabs",
  "get_active_tab",
  "download_media",
  "set_agent_active",
  "ensure_jarvis_window",
  "ensure_jarvis_group",
]);

export class ChromeHubService {
  private extensionSocket: WebSocket | null = null;
  private panelSockets = new Set<WebSocket>();
  private pendingCalls = new Map<string, PendingCall>();
  private cachedTabs: TabInfo[] = [];
  private actionLogs: ActionLogEntry[] = [];
  private activeOverlayTimers = new Map<number, NodeJS.Timeout>();
  private managedHeadlessTabs = new Map<number, ManagedHeadlessTabState>();
  private latestPipFrame: ChromePipFramePayload | null = null;
  private pendingHarnessCleanup = false;
  private activeAgentTab: ActiveAgentTabInfo | null = null;
  private hooks: ChromeHubHooks = {};
  private readonly idleAutoCloseMs: number;

  constructor(
    private readonly permissions: PermissionService,
    private readonly mcpUrl: string,
    private readonly recorder?: SessionRecorderService,
    options: ChromeHubOptions = {},
  ) {
    this.idleAutoCloseMs =
      typeof options.idleAutoCloseMs === "number" && options.idleAutoCloseMs > 0
        ? options.idleAutoCloseMs
        : DEFAULT_IDLE_AUTO_CLOSE_MS;
  }

  getManagedHeadlessTabIds(): number[] {
    return Array.from(this.managedHeadlessTabs.keys());
  }

  onHarnessRunStarted(): void {
    this.pendingHarnessCleanup = false;
  }

  async onHarnessRunFinished(): Promise<void> {
    if (this.hooks.hasActiveHarnessRuns?.()) {
      return;
    }
    if (this.pendingCalls.size > 0) {
      this.pendingHarnessCleanup = true;
      return;
    }
    this.pendingHarnessCleanup = false;
    await this.closeManagedHeadlessTabs({ reason: "harness_done", force: false }).catch(() => {});
  }

  dispose(): void {
    this.clearAllOverlayState(false);
    this.clearAllManagedHeadlessState();
    for (const [, pending] of this.pendingCalls) {
      clearTimeout(pending.timer);
    }
    this.pendingCalls.clear();
  }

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

  getLatestPipFrame(): ChromePipFramePayload | null {
    return this.latestPipFrame ? { ...this.latestPipFrame } : null;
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
        this.clearAllManagedHeadlessState();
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
    this.sendToExtension({ type: "paused_state", paused: config.paused });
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
        this.syncManagedTabsFromList(this.cachedTabs);
        if (typeof msg.paused === "boolean" && msg.paused !== this.permissions.getConfig().paused) {
          this.permissions.setPaused(msg.paused);
        }
        this.broadcastStatus();
        break;
      }
      case "tabs_updated": {
        this.cachedTabs = msg.tabs ?? [];
        this.syncManagedTabsFromList(this.cachedTabs);
        const liveIds = new Set(this.cachedTabs.map((t) => t.id));
        for (const tabId of [...this.activeOverlayTimers.keys()]) {
          if (!liveIds.has(tabId)) this.clearOverlayState(tabId, false);
        }
        if (this.activeAgentTab && !liveIds.has(this.activeAgentTab.tabId)) {
          this.activeAgentTab = null;
        }
        if (this.latestPipFrame && !liveIds.has(this.latestPipFrame.tabId)) {
          this.latestPipFrame = null;
        }
        this.broadcastStatus();
        break;
      }
      case "chrome_pip_frame": {
        const { type: _msgType, ...frame } = msg;
        this.latestPipFrame = frame;
        this.recorder?.recordFrame(frame.dataBase64, "Chrome");
        this.hooks.onChromeFrameForPip?.(frame);
        this.broadcastPanelEvent({ type: "chrome_pip_frame", frame });
        break;
      }
      case "agent_paused": {
        const updated = this.permissions.setPaused(msg.paused);
        if (msg.paused) {
          this.latestPipFrame = null;
          this.clearAllOverlayState(false);
          if (msg.panicAll) {
            void this.closeManagedHeadlessTabs({ reason: "panic", force: true }).catch(() => {});
            this.hooks.onPanicAll?.();
          }
        }
        this.broadcastPermissions(updated);
        this.hooks.onPausedChanged?.(updated.paused);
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

  private getMostRecentManagedTabId(): number | undefined {
    let best: ManagedHeadlessTabState | null = null;
    for (const state of this.managedHeadlessTabs.values()) {
      if (!best || state.lastActionAt > best.lastActionAt) {
        best = state;
      }
    }
    return best?.tabId;
  }

  private resolveDefaultTabId(action: ChromeActionName, params: Record<string, unknown>): number | undefined {
    if (typeof params.tabId === "number") return params.tabId;
    if (NON_TAB_FALLBACK_ACTIONS.has(action)) return undefined;
    const recentManaged = this.getMostRecentManagedTabId();
    if (recentManaged !== undefined) return recentManaged;
    // navigate without tabId opens a new headless tab if none is managed yet (never targets user's active tab)
    if (action === "navigate") return undefined;
    return this.cachedTabs.find((t) => t.active)?.id;
  }

  private trackManagedTab(tabId: number, keepOpen = false): void {
    const existing = this.managedHeadlessTabs.get(tabId);
    if (existing) {
      if (existing.idleTimer) {
        clearTimeout(existing.idleTimer);
        existing.idleTimer = null;
      }
      existing.keepOpen = existing.keepOpen || keepOpen;
      existing.lastActionAt = Date.now();
      if (!existing.keepOpen) {
        this.scheduleIdleClose(tabId);
      }
      return;
    }

    this.managedHeadlessTabs.set(tabId, {
      tabId,
      keepOpen,
      lastActionAt: Date.now(),
      idleTimer: null,
    });
    if (!keepOpen) {
      this.scheduleIdleClose(tabId);
    }
  }

  private touchManagedTab(tabId: number | undefined): void {
    if (tabId === undefined) return;
    const state = this.managedHeadlessTabs.get(tabId);
    if (!state) return;
    state.lastActionAt = Date.now();
    if (!state.keepOpen) {
      this.scheduleIdleClose(tabId);
    }
  }

  private pauseIdleTimer(tabId: number | undefined): void {
    if (tabId === undefined) return;
    const state = this.managedHeadlessTabs.get(tabId);
    if (state?.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
  }

  private untrackManagedTab(tabId: number | undefined): void {
    if (tabId === undefined) return;
    const state = this.managedHeadlessTabs.get(tabId);
    if (!state) return;
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
    this.managedHeadlessTabs.delete(tabId);
  }

  private clearAllManagedHeadlessState(): void {
    for (const state of this.managedHeadlessTabs.values()) {
      if (state.idleTimer) clearTimeout(state.idleTimer);
    }
    this.managedHeadlessTabs.clear();
    this.pendingHarnessCleanup = false;
  }

  private syncManagedTabsFromList(tabs: TabInfo[]): void {
    const liveIds = new Set(tabs.map((t) => t.id));
    for (const tabId of [...this.managedHeadlessTabs.keys()]) {
      if (!liveIds.has(tabId)) {
        this.untrackManagedTab(tabId);
      }
    }
    for (const tab of tabs) {
      if (tab.managedByJarvis && !this.managedHeadlessTabs.has(tab.id)) {
        this.trackManagedTab(tab.id, false);
      }
    }
  }

  private scheduleIdleClose(tabId: number): void {
    const state = this.managedHeadlessTabs.get(tabId);
    if (!state || state.keepOpen) return;
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
    }
    const timer = setTimeout(() => {
      void this.triggerIdleAutoClose(tabId);
    }, this.idleAutoCloseMs);
    timer.unref?.();
    state.idleTimer = timer;
  }

  private async triggerIdleAutoClose(tabId: number): Promise<void> {
    const state = this.managedHeadlessTabs.get(tabId);
    if (!state || state.keepOpen) return;
    state.idleTimer = null;

    if (!this.isExtensionConnected()) return;

    // Never close while paused, while any Chrome RPC is in-flight, or while a Harness run is active
    if (
      this.permissions.getConfig().paused ||
      this.pendingCalls.size > 0 ||
      this.hooks.hasActiveHarnessRuns?.()
    ) {
      this.scheduleIdleClose(tabId);
      return;
    }

    // Never close if the user clicked into the tab and is actively viewing it
    const cached = this.cachedTabs.find((t) => t.id === tabId);
    if (cached?.active === true) {
      this.scheduleIdleClose(tabId);
      return;
    }

    try {
      const res = await this.invokeChrome<{
        closed?: boolean;
        skipped?: boolean;
        tabId?: number;
        groupClosed?: boolean;
        remainingInGroup?: number;
      }>(
        "close_tab",
        { tabId, onlyIfManagedAndInactive: true, reason: "idle_timeout" },
        { silent: true, timeoutMs: 10_000 },
      );
      if (res?.skipped) {
        if (this.managedHeadlessTabs.has(tabId)) {
          this.scheduleIdleClose(tabId);
        }
        return;
      }
      this.untrackManagedTab(tabId);
      this.clearOverlayState(tabId, false);
    } catch {
      if (this.managedHeadlessTabs.has(tabId) && this.isExtensionConnected()) {
        this.scheduleIdleClose(tabId);
      }
    }
  }

  async closeManagedHeadlessTabs(
    options: { force?: boolean; reason?: string; tabIds?: number[] } = {},
  ): Promise<CloseManagedTabsResult> {
    const force = Boolean(options.force);
    if (!this.isExtensionConnected()) {
      return { closed: false, closedTabIds: [], groupClosed: false, remainingInGroup: 0 };
    }
    if (!force && (this.pendingCalls.size > 0 || this.hooks.hasActiveHarnessRuns?.())) {
      return {
        closed: false,
        closedTabIds: [],
        groupClosed: false,
        remainingInGroup: this.managedHeadlessTabs.size,
      };
    }

    const candidateIds = new Set<number>();
    if (Array.isArray(options.tabIds) && options.tabIds.length > 0) {
      for (const id of options.tabIds) {
        if (this.managedHeadlessTabs.has(id) || this.cachedTabs.some((t) => t.id === id && t.managedByJarvis)) {
          candidateIds.add(id);
        }
      }
    } else {
      for (const id of this.managedHeadlessTabs.keys()) candidateIds.add(id);
      for (const t of this.cachedTabs) {
        if (t.managedByJarvis) candidateIds.add(t.id);
      }
    }

    const eligibleIds: number[] = [];
    const skippedIds: number[] = [];
    for (const id of candidateIds) {
      const state = this.managedHeadlessTabs.get(id);
      const cached = this.cachedTabs.find((t) => t.id === id);
      if (!force && (state?.keepOpen || cached?.active === true)) {
        skippedIds.push(id);
        continue;
      }
      eligibleIds.push(id);
    }

    if (eligibleIds.length === 0) {
      return {
        closed: false,
        closedTabIds: [],
        skippedTabIds: skippedIds,
        groupClosed: false,
        remainingInGroup: candidateIds.size,
      };
    }

    const res = await this.invokeChrome<CloseManagedTabsResult>(
      "close_managed_tabs",
      {
        tabIds: eligibleIds,
        force,
        includeKeepOpen: force,
        skipActiveUserViewing: !force,
        reason: options.reason ?? "auto",
      },
      { silent: true, timeoutMs: 10_000 },
    );

    const closedIds = Array.isArray(res?.closedTabIds) ? res.closedTabIds : [];
    for (const id of closedIds) {
      this.untrackManagedTab(id);
      this.clearOverlayState(id, false);
    }

    return {
      closed: Boolean(res?.closed || closedIds.length > 0),
      closedTabIds: closedIds,
      skippedTabIds: [...skippedIds, ...(Array.isArray(res?.skippedTabIds) ? res.skippedTabIds : [])],
      groupClosed: Boolean(res?.groupClosed),
      remainingInGroup: typeof res?.remainingInGroup === "number" ? res.remainingInGroup : 0,
    };
  }

  private resolveTargetUrl(action: ChromeActionName, params: Record<string, unknown>): string | undefined {
    if (action === "new_tab") return typeof params.url === "string" ? params.url : undefined;
    if (action === "navigate" && typeof params.url === "string") return params.url;
    if (
      action === "list_tabs" ||
      action === "get_active_tab" ||
      action === "set_agent_active" ||
      action === "ensure_jarvis_window" ||
      action === "ensure_jarvis_group" ||
      action === "close_tab" ||
      action === "close_managed_tabs"
    ) {
      return undefined;
    }
    const tabId = this.resolveDefaultTabId(action, params);
    const tab = tabId !== undefined ? this.cachedTabs.find((t) => t.id === tabId) : undefined;
    return tab?.url;
  }

  private formatActionSummary(action: ChromeActionName, params: Record<string, unknown>): string {
    switch (action) {
      case "navigate":
        return `Navegar para ${String(params.url ?? "")}`;
      case "new_tab":
        return `Nova guia ${params.url ? String(params.url) : ""}`.trim();
      case "close_tab":
        return typeof params.tabId === "number" ? `Fechar guia #${params.tabId}` : "Fechar guia headless do Jarvis";
      case "close_managed_tabs":
        return "Fechar guias headless do Jarvis";
      case "ensure_jarvis_group":
      case "ensure_jarvis_window":
        return "Grupo de guias headless do Jarvis";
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
      case "switch_tab":
        return `Alternar para guia #${String(params.tabId ?? "")}`;
      case "go_back":
        return "Voltar página";
      case "go_forward":
        return "Avançar página";
      case "reload":
        return params.bypassCache ? "Recarregar sem cache" : "Recarregar página";
      case "hover":
        return `Hover em ${params.ref ? String(params.ref) : params.selector ? String(params.selector) : `(${params.x}, ${params.y})`}`;
      case "wait_for":
        return `Aguardar ${params.text ? `"${String(params.text)}"` : params.selector ? String(params.selector) : `${String(params.ms ?? params.timeoutMs ?? "")}ms`}`;
      case "get_console_logs":
        return "Ler logs do console";
      case "get_network_requests":
        return params.failedOnly ? "Ler falhas de rede" : "Ler requisições de rede";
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
    const tabId = this.resolveDefaultTabId(action, params);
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
    if (shouldPulseBefore && tabId !== undefined) {
      this.pulseOverlay(tabId, summary);
    }

    // Pause idle timer on managed tab while RPC is in flight
    this.pauseIdleTimer(tabId);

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
        const created = result as { id: number; title?: string; url?: string; managedByJarvis?: boolean };
        const createdId = Number(created.id);
        if (Number.isFinite(createdId) && createdId > 0) {
          resolvedTabId = createdId;
          const isManaged =
            created.managedByJarvis === true ||
            (created.managedByJarvis !== false &&
              params.active !== true &&
              params.headless !== false &&
              params.inJarvisGroup !== false &&
              params.inBackgroundWindow !== false);
          if (isManaged) {
            this.trackManagedTab(createdId, params.keepOpen === true);
          }
          if (!silent) this.pulseOverlay(createdId, summary, { title: created.title, url: created.url });
        }
      } else if (
        (action === "ensure_jarvis_group" || action === "ensure_jarvis_window") &&
        result &&
        typeof result === "object" &&
        "tab" in result
      ) {
        const ensured = result as { tab?: { id?: number; managedByJarvis?: boolean } };
        if (typeof ensured.tab?.id === "number" && ensured.tab.id > 0 && ensured.tab.managedByJarvis !== false) {
          resolvedTabId = ensured.tab.id;
          this.trackManagedTab(ensured.tab.id, params.keepOpen === true);
        }
      } else if (action === "navigate" && result && typeof result === "object" && "id" in result) {
        const navigated = result as { id: number; title?: string; url?: string; managedByJarvis?: boolean };
        const navId = Number(navigated.id);
        if (Number.isFinite(navId) && navId > 0) {
          resolvedTabId = navId;
          if (navigated.managedByJarvis === true && !this.managedHeadlessTabs.has(navId)) {
            this.trackManagedTab(navId, params.keepOpen === true);
          } else {
            this.touchManagedTab(navId);
          }
          if (!silent && tabId === undefined) {
            this.pulseOverlay(navId, summary, { title: navigated.title, url: navigated.url });
          }
        }
      } else if (action === "close_tab") {
        const resObj = (result && typeof result === "object" ? result : {}) as {
          tabId?: number;
          closed?: boolean;
          skipped?: boolean;
          closedTabIds?: number[];
        };
        if (Array.isArray(resObj.closedTabIds)) {
          for (const cid of resObj.closedTabIds) {
            this.untrackManagedTab(cid);
            this.clearOverlayState(cid);
          }
        } else if (resObj.skipped !== true && resObj.closed !== false) {
          const closedTabId =
            typeof resObj.tabId === "number"
              ? resObj.tabId
              : typeof params.tabId === "number"
                ? params.tabId
                : undefined;
          this.untrackManagedTab(closedTabId);
          this.clearOverlayState(closedTabId);
        }
      } else if (action === "close_managed_tabs") {
        const resObj = (result && typeof result === "object" ? result : {}) as { closedTabIds?: number[] };
        if (Array.isArray(resObj.closedTabIds)) {
          for (const cid of resObj.closedTabIds) {
            this.untrackManagedTab(cid);
            this.clearOverlayState(cid, false);
          }
        }
      } else if (action === "screenshot" && result && typeof result === "object") {
        const shot = result as unknown as {
          dataUrl?: string;
          dataBase64?: string;
          mimeType?: string;
          width?: number;
          height?: number;
        };
        let base64 = shot.dataBase64 ?? "";
        let mimeType: "image/jpeg" | "image/png" = shot.mimeType === "image/png" ? "image/png" : "image/jpeg";
        if (!base64 && typeof shot.dataUrl === "string") {
          const commaIdx = shot.dataUrl.indexOf(",");
          base64 = commaIdx >= 0 ? shot.dataUrl.slice(commaIdx + 1) : shot.dataUrl;
          if (shot.dataUrl.includes("image/png")) mimeType = "image/png";
        }
        if (base64) {
          const recentlyEmitted =
            this.latestPipFrame &&
            this.latestPipFrame.tabId === resolvedTabId &&
            Date.now() - this.latestPipFrame.ts < 500;
          if (!recentlyEmitted) {
            const matchedTab = this.cachedTabs.find((t) => t.id === resolvedTabId);
            const pipFrame: ChromePipFramePayload = {
              tabId: resolvedTabId ?? 0,
              appName: "Google Chrome",
              windowTitle: matchedTab?.title || "Aba do Chrome",
              url: matchedTab?.url,
              width: shot.width || 1280,
              height: shot.height || 720,
              mimeType,
              dataBase64: base64,
              stepLabel: summary,
              cursorXNorm: 0.5,
              cursorYNorm: 0.42,
              click: false,
              cursorState: "moving",
              managedByJarvis: resolvedTabId !== undefined && this.managedHeadlessTabs.has(resolvedTabId),
              ts: Date.now(),
            };
            this.latestPipFrame = pipFrame;
            this.recorder?.recordFrame(base64, "Chrome");
            this.hooks.onChromeFrameForPip?.(pipFrame);
            this.broadcastPanelEvent({ type: "chrome_pip_frame", frame: pipFrame });
          }
        }
        this.touchManagedTab(resolvedTabId);
      } else {
        const resTabId =
          result && typeof result === "object" && "tabId" in result && typeof (result as { tabId?: unknown }).tabId === "number"
            ? (result as { tabId: number }).tabId
            : resolvedTabId;
        if (typeof resTabId === "number") {
          resolvedTabId = resTabId;
          this.touchManagedTab(resTabId);
        }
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
      // Reschedule idle timer if an action on a managed tab failed
      this.touchManagedTab(tabId);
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
    } finally {
      if (
        action !== "close_managed_tabs" &&
        this.pendingHarnessCleanup &&
        this.pendingCalls.size === 0 &&
        !this.hooks.hasActiveHarnessRuns?.()
      ) {
        this.pendingHarnessCleanup = false;
        void this.closeManagedHeadlessTabs({ reason: "harness_done", force: false }).catch(() => {});
      }
    }
  }
}
