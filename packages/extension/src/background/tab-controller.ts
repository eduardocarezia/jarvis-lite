import type {
  ChromeActionName,
  ChromePipFramePayload,
  InteractiveElement,
  MediaItem,
  PageSnapshot,
  PipCursorState,
  TabInfo,
} from "@jarvis-lite/shared";
import type { CdpDebuggerManager } from "./cdp-debugger.js";
import type { MediaSniffer } from "./media-sniffer.js";

const SESSION_STATE_KEY = "jarvisHeadlessGroupState";
const JARVIS_GROUP_TITLE = "Jarvis";
const JARVIS_GROUP_COLOR: chrome.tabGroups.ColorEnum = "cyan";
const PIP_THROTTLE_MS = 260;
const PIP_CLICK_THROTTLE_MS = 100;

export type OnChromePipFrame = (frame: ChromePipFramePayload) => void;

function clampNorm(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.max(0.01, Math.min(0.99, Math.round(value * 1000) / 1000));
}

interface ManagedHeadlessTabMeta {
  tabId: number;
  windowId: number;
  keepOpen: boolean;
  createdAt: number;
  lastUsedAt: number;
}

interface PersistedHeadlessState {
  jarvisGroupId: number | null;
  managedTabs: ManagedHeadlessTabMeta[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toTabInfo(tab: chrome.tabs.Tab, managedByJarvis = false): TabInfo {
  const groupId = typeof tab.groupId === "number" && tab.groupId >= 0 ? tab.groupId : undefined;
  return {
    id: tab.id ?? -1,
    windowId: tab.windowId,
    title: tab.title ?? "",
    url: tab.url ?? "",
    active: Boolean(tab.active),
    favIconUrl: tab.favIconUrl,
    status: tab.status,
    ...(groupId !== undefined ? { groupId } : {}),
    ...(managedByJarvis ? { managedByJarvis: true } : {}),
  };
}

function waitForTabLoad(tabId: number, timeoutMs = 15_000): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };

    const timer = setTimeout(done, timeoutMs);

    const listener = (updatedTabId: number, info: chrome.tabs.TabChangeInfo) => {
      if (updatedTabId === tabId && info.status === "complete") {
        done();
      }
    };

    chrome.tabs.onUpdated.addListener(listener);
    void chrome.tabs
      .get(tabId)
      .then((tab) => {
        if (tab?.status === "complete") done();
      })
      .catch(() => {});
  });
}

export class TabController {
  private activeAgentTabs = new Map<number, string>();
  private screenshotHiddenTabs = new Set<number>();
  private pipHiddenTabs = new Set<number>();
  private pendingOverlayOps = new Map<number, Promise<void>>();
  private tabOverlaySeq = new Map<number, number>();
  private agentGroupId: number | null = null;
  private jarvisGroupId: number | null = null;
  private managedHeadlessTabs = new Map<number, ManagedHeadlessTabMeta>();
  private lastCursorNormByTab = new Map<number, { xNorm: number; yNorm: number }>();
  private lastPipCaptureAt = new Map<number, number>();
  private inflightPipCapture = new Set<number>();
  private groupOpChain: Promise<void> = Promise.resolve();
  private readonly stateReady: Promise<void>;

  constructor(
    private readonly cdp: CdpDebuggerManager,
    private readonly media: MediaSniffer,
    private readonly onPipFrame?: OnChromePipFrame,
  ) {
    this.stateReady = this.hydrateSessionState();

    chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
      if (
        changeInfo.status === "complete" &&
        (this.activeAgentTabs.has(tabId) || this.managedHeadlessTabs.has(tabId)) &&
        !this.screenshotHiddenTabs.has(tabId)
      ) {
        const label = this.activeAgentTabs.get(tabId) ?? "Jarvis";
        void this.sendOverlayMessage(
          tabId,
          {
            type: "jarvis_overlay",
            active: true,
            label,
          },
          true,
        );
      }
    });

    chrome.tabs.onActivated?.addListener((activeInfo) => {
      const tabId = activeInfo.tabId;
      if (
        (this.activeAgentTabs.has(tabId) || this.managedHeadlessTabs.has(tabId)) &&
        !this.screenshotHiddenTabs.has(tabId)
      ) {
        const label = this.activeAgentTabs.get(tabId) ?? "Jarvis";
        void this.sendOverlayMessage(
          tabId,
          {
            type: "jarvis_overlay",
            active: true,
            label,
          },
          true,
        );
      }
    });

    chrome.tabs.onRemoved.addListener((tabId) => {
      void this.handleTabRemoved(tabId);
    });

    chrome.tabGroups?.onRemoved?.addListener((group) => {
      if (this.jarvisGroupId === group.id) {
        this.jarvisGroupId = null;
        void this.persistSessionState();
      }
      if (this.agentGroupId === group.id) {
        this.agentGroupId = null;
      }
    });

    chrome.windows.onRemoved.addListener((winId) => {
      void this.handleWindowRemoved(winId);
    });
  }

  private runGroupSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.groupOpChain;
    let release!: () => void;
    this.groupOpChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    return prev.then(fn).finally(() => release());
  }

  private async hydrateSessionState(): Promise<void> {
    try {
      const storage = chrome.storage?.session;
      if (!storage) return;
      const stored = await storage.get(SESSION_STATE_KEY);
      const raw = stored?.[SESSION_STATE_KEY] as PersistedHeadlessState | undefined;
      if (!raw || typeof raw !== "object") return;

      if (typeof raw.jarvisGroupId === "number") {
        try {
          await chrome.tabGroups.get(raw.jarvisGroupId);
          this.jarvisGroupId = raw.jarvisGroupId;
        } catch {
          this.jarvisGroupId = null;
        }
      }

      if (Array.isArray(raw.managedTabs) && raw.managedTabs.length > 0) {
        const liveTabs = await chrome.tabs.query({}).catch(() => [] as chrome.tabs.Tab[]);
        const liveById = new Map<number, chrome.tabs.Tab>();
        for (const t of liveTabs) {
          if (typeof t.id === "number") liveById.set(t.id, t);
        }
        for (const item of raw.managedTabs) {
          if (!item || typeof item.tabId !== "number") continue;
          const live = liveById.get(item.tabId);
          if (!live) continue;
          this.managedHeadlessTabs.set(item.tabId, {
            tabId: item.tabId,
            windowId: live.windowId,
            keepOpen: Boolean(item.keepOpen),
            createdAt: typeof item.createdAt === "number" ? item.createdAt : Date.now(),
            lastUsedAt: typeof item.lastUsedAt === "number" ? item.lastUsedAt : Date.now(),
          });
          if (this.jarvisGroupId === null && typeof live.groupId === "number" && live.groupId >= 0) {
            try {
              const grp = await chrome.tabGroups.get(live.groupId);
              if (grp.title === JARVIS_GROUP_TITLE) {
                this.jarvisGroupId = grp.id;
              }
            } catch {
              // ignore
            }
          }
        }
      }

      await this.persistSessionState();
    } catch {
      // Non-fatal if session storage is unavailable
    }
  }

  private async persistSessionState(): Promise<void> {
    try {
      const storage = chrome.storage?.session;
      if (!storage) return;
      const payload: PersistedHeadlessState = {
        jarvisGroupId: this.jarvisGroupId,
        managedTabs: Array.from(this.managedHeadlessTabs.values()),
      };
      await storage.set({ [SESSION_STATE_KEY]: payload });
    } catch {
      // Non-fatal
    }
  }

  private async handleTabRemoved(tabId: number): Promise<void> {
    await this.stateReady;
    await this.cdp.detach(tabId);
    const wasManaged = this.managedHeadlessTabs.has(tabId);
    this.cleanupTabState(tabId);
    if (wasManaged || this.jarvisGroupId !== null) {
      await this.reconcileJarvisGroup();
    }
    if (wasManaged) {
      await this.persistSessionState();
    }
  }

  private async handleWindowRemoved(winId: number): Promise<void> {
    await this.stateReady;
    let changed = false;
    for (const [tabId, meta] of [...this.managedHeadlessTabs.entries()]) {
      if (meta.windowId === winId) {
        this.cleanupTabState(tabId);
        changed = true;
      }
    }
    if (changed || this.jarvisGroupId !== null) {
      await this.reconcileJarvisGroup();
      await this.persistSessionState();
    }
  }

  private async reconcileJarvisGroup(): Promise<{ groupClosed: boolean; remainingInGroup: number }> {
    if (this.jarvisGroupId === null) {
      return { groupClosed: false, remainingInGroup: 0 };
    }
    const groupId = this.jarvisGroupId;
    try {
      const remaining = await chrome.tabs.query({ groupId });
      if (remaining.length === 0) {
        this.jarvisGroupId = null;
        return { groupClosed: true, remainingInGroup: 0 };
      }
      return { groupClosed: false, remainingInGroup: remaining.length };
    } catch {
      this.jarvisGroupId = null;
      return { groupClosed: true, remainingInGroup: 0 };
    }
  }

  private async findTargetNormalWindow(
    fallbackUrl?: string,
  ): Promise<{ windowId: number; createdFallbackTab?: chrome.tabs.Tab }> {
    try {
      const focused = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
      if (focused && typeof focused.id === "number" && focused.type === "normal") {
        return { windowId: focused.id };
      }
    } catch {
      // Fall through to getAll
    }

    try {
      const allNormal = await chrome.windows.getAll({ windowTypes: ["normal"] });
      const firstNormal = allNormal.find((w) => typeof w.id === "number");
      if (firstNormal && typeof firstNormal.id === "number") {
        return { windowId: firstNormal.id };
      }
    } catch {
      // Fall through to creating a normal window only if none exist
    }

    // Last-resort fallback ONLY when Chrome has zero normal windows open
    const createdWin = await chrome.windows.create({
      url: fallbackUrl || "about:blank",
      focused: false,
      type: "normal",
    });
    if (createdWin?.id) {
      return { windowId: createdWin.id, createdFallbackTab: createdWin.tabs?.[0] };
    }
    throw new Error("Não foi possível localizar uma janela normal do Chrome para o grupo de guias do Jarvis.");
  }

  private async addTabToJarvisGroup(tabId: number, windowId: number, keepOpen: boolean): Promise<number | undefined> {
    return await this.runGroupSerialized(async () => {
      try {
        await chrome.tabs.update(tabId, { autoDiscardable: false });
      } catch {
        // Non-fatal
      }

      let targetGroupId: number | null = null;
      if (this.jarvisGroupId !== null) {
        try {
          const existing = await chrome.tabGroups.get(this.jarvisGroupId);
          if (existing.windowId === windowId) {
            targetGroupId = existing.id;
          }
        } catch {
          this.jarvisGroupId = null;
        }
      }

      // Recover existing "Jarvis" group in this window after MV3 SW restart
      if (targetGroupId === null) {
        try {
          const existingGroups = await chrome.tabGroups.query({ windowId, title: JARVIS_GROUP_TITLE });
          const match = existingGroups.find((g) => typeof g.id === "number" && g.id !== this.agentGroupId);
          if (match && typeof match.id === "number") {
            targetGroupId = match.id;
          }
        } catch {
          // Ignore if tabGroups.query is unavailable
        }
      }

      let groupId: number | undefined;
      try {
        if (targetGroupId !== null) {
          try {
            groupId = await chrome.tabs.group({ groupId: targetGroupId, tabIds: [tabId] });
          } catch {
            groupId = await chrome.tabs.group({ createProperties: { windowId }, tabIds: [tabId] });
          }
        } else {
          groupId = await chrome.tabs.group({ createProperties: { windowId }, tabIds: [tabId] });
        }

        this.jarvisGroupId = groupId;
        try {
          await chrome.tabGroups.update(groupId, {
            title: JARVIS_GROUP_TITLE,
            color: JARVIS_GROUP_COLOR,
            collapsed: true,
          });
        } catch {
          // If a tab in the group is manually active, update title/color without failing on collapsed: true
          await chrome.tabGroups
            .update(groupId, {
              title: JARVIS_GROUP_TITLE,
              color: JARVIS_GROUP_COLOR,
            })
            .catch(() => {});
        }
      } catch {
        // Non-fatal if tabGroups API is temporarily unavailable
      }

      const now = Date.now();
      this.managedHeadlessTabs.set(tabId, {
        tabId,
        windowId,
        keepOpen,
        createdAt: now,
        lastUsedAt: now,
      });
      await this.persistSessionState();
      return groupId;
    });
  }

  private async createHeadlessTab(url?: string, keepOpen = false): Promise<TabInfo> {
    await this.stateReady;
    const { windowId, createdFallbackTab } = await this.findTargetNormalWindow(url);

    let tab: chrome.tabs.Tab;
    if (createdFallbackTab && typeof createdFallbackTab.id === "number") {
      tab = createdFallbackTab;
    } else {
      tab = await chrome.tabs.create({
        windowId,
        url: url || "about:blank",
        active: false,
      });
    }

    if (typeof tab.id !== "number") {
      throw new Error("Não foi possível criar guia em segundo plano no grupo Jarvis.");
    }

    const tabId = tab.id;
    const loadPromise = url ? waitForTabLoad(tabId, 12_000) : null;
    const groupId = await this.addTabToJarvisGroup(tabId, windowId, keepOpen);

    if (loadPromise) {
      await loadPromise;
    }

    const refreshed = await chrome.tabs.get(tabId).catch(() => tab);
    if (refreshed.url && /^https?:\/\//i.test(refreshed.url)) {
      await this.ensureOverlayActive(tabId, "Abrindo página");
      this.emitLivePipFrame(tabId, {
        stepLabel: "Abrindo página",
        cursorXNorm: 0.5,
        cursorYNorm: 0.42,
        click: false,
        cursorState: "moving",
      });
    }
    const info = toTabInfo(refreshed, true);
    if (groupId !== undefined && info.groupId === undefined) {
      info.groupId = groupId;
    }
    return info;
  }

  private async ensureJarvisGroup(
    initialUrl?: string,
    keepOpen = false,
  ): Promise<{ windowId: number; groupId?: number; tab?: TabInfo }> {
    await this.stateReady;
    if (!initialUrl) {
      const existing = await this.getMostRecentManagedTab();
      if (existing && typeof existing.id === "number") {
        const groupId =
          typeof existing.groupId === "number" && existing.groupId >= 0
            ? existing.groupId
            : (this.jarvisGroupId ?? undefined);
        return {
          windowId: existing.windowId,
          groupId,
          tab: toTabInfo(existing, true),
        };
      }
    }
    const created = await this.createHeadlessTab(initialUrl, keepOpen);
    return {
      windowId: created.windowId,
      groupId: created.groupId ?? this.jarvisGroupId ?? undefined,
      tab: created,
    };
  }

  private async getMostRecentManagedTab(): Promise<chrome.tabs.Tab | null> {
    await this.stateReady;
    if (this.managedHeadlessTabs.size === 0) return null;

    const ordered = Array.from(this.managedHeadlessTabs.values()).sort(
      (a, b) => b.lastUsedAt - a.lastUsedAt || b.createdAt - a.createdAt,
    );

    let pruned = false;
    for (const meta of ordered) {
      try {
        const tab = await chrome.tabs.get(meta.tabId);
        if (tab && typeof tab.id === "number") {
          meta.windowId = tab.windowId;
          if (pruned) await this.persistSessionState();
          return tab;
        }
      } catch {
        this.managedHeadlessTabs.delete(meta.tabId);
        pruned = true;
      }
    }
    if (pruned) {
      await this.reconcileJarvisGroup();
      await this.persistSessionState();
    }
    return null;
  }

  private touchManagedTab(tabId: number): void {
    const meta = this.managedHeadlessTabs.get(tabId);
    if (!meta) return;
    meta.lastUsedAt = Date.now();
    void this.persistSessionState();
  }

  private async closeTabById(
    tabId: number,
    options: { onlyIfManagedAndInactive?: boolean } = {},
  ): Promise<{
    closed: boolean;
    skipped?: boolean;
    reason?: string;
    tabId: number;
    groupClosed: boolean;
    remainingInGroup: number;
  }> {
    await this.stateReady;
    const meta = this.managedHeadlessTabs.get(tabId);

    if (options.onlyIfManagedAndInactive) {
      if (!meta) {
        return {
          closed: false,
          skipped: true,
          reason: "Guia não pertence às guias headless gerenciadas pelo Jarvis.",
          tabId,
          groupClosed: false,
          remainingInGroup: this.managedHeadlessTabs.size,
        };
      }
      if (meta.keepOpen) {
        return {
          closed: false,
          skipped: true,
          reason: "Guia marcada com keepOpen=true.",
          tabId,
          groupClosed: false,
          remainingInGroup: this.managedHeadlessTabs.size,
        };
      }
    }

    const tabBefore = await chrome.tabs.get(tabId).catch(() => null);
    if (options.onlyIfManagedAndInactive && tabBefore?.active) {
      return {
        closed: false,
        skipped: true,
        reason: "Usuário está visualizando esta guia no momento.",
        tabId,
        groupClosed: false,
        remainingInGroup: this.managedHeadlessTabs.size,
      };
    }

    const wasManaged = Boolean(meta);
    const checkedGroupId =
      tabBefore && typeof tabBefore.groupId === "number" && tabBefore.groupId >= 0
        ? tabBefore.groupId
        : wasManaged
          ? this.jarvisGroupId
          : null;

    await this.cdp.detach(tabId);
    this.cleanupTabState(tabId);

    if (tabBefore) {
      await chrome.tabs.remove(tabId);
    } else if (!wasManaged && !options.onlyIfManagedAndInactive) {
      await chrome.tabs.remove(tabId);
    }

    let remainingInGroup = 0;
    let groupClosed = false;
    if (checkedGroupId !== null) {
      try {
        const remaining = await chrome.tabs.query({ groupId: checkedGroupId });
        remainingInGroup = remaining.length;
        if (remainingInGroup === 0) {
          groupClosed = true;
          if (this.jarvisGroupId === checkedGroupId) this.jarvisGroupId = null;
          if (this.agentGroupId === checkedGroupId) this.agentGroupId = null;
        } else if (wasManaged && !remaining.some((t) => t.active)) {
          await chrome.tabGroups.update(checkedGroupId, { collapsed: true }).catch(() => {});
        }
      } catch {
        remainingInGroup = 0;
        groupClosed = true;
        if (this.jarvisGroupId === checkedGroupId) this.jarvisGroupId = null;
        if (this.agentGroupId === checkedGroupId) this.agentGroupId = null;
      }
    } else if (wasManaged && this.managedHeadlessTabs.size === 0) {
      this.jarvisGroupId = null;
      groupClosed = true;
    }

    await this.persistSessionState();
    return {
      closed: true,
      tabId,
      groupClosed,
      remainingInGroup,
    };
  }

  private async closeManagedTabs(options: {
    tabIds?: number[];
    force?: boolean;
    includeKeepOpen?: boolean;
    skipActiveUserViewing?: boolean;
  } = {}): Promise<{
    closed: boolean;
    closedTabIds: number[];
    skippedTabIds: number[];
    groupClosed: boolean;
    remainingInGroup: number;
  }> {
    await this.stateReady;
    const force = Boolean(options.force);
    const includeKeepOpen = Boolean(options.includeKeepOpen) || force;
    const skipActiveUserViewing = options.skipActiveUserViewing !== false && !force;

    const requestedIds =
      Array.isArray(options.tabIds) && options.tabIds.length > 0
        ? options.tabIds.filter((id) => typeof id === "number" && this.managedHeadlessTabs.has(id))
        : Array.from(this.managedHeadlessTabs.keys());

    const closedTabIds: number[] = [];
    const skippedTabIds: number[] = [];
    const checkedGroupId = this.jarvisGroupId;

    for (const tabId of requestedIds) {
      const meta = this.managedHeadlessTabs.get(tabId);
      if (!meta) continue;

      if (meta.keepOpen && !includeKeepOpen) {
        skippedTabIds.push(tabId);
        continue;
      }

      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) {
        await this.cdp.detach(tabId);
        this.cleanupTabState(tabId);
        continue;
      }

      if (skipActiveUserViewing && tab.active) {
        skippedTabIds.push(tabId);
        continue;
      }

      await this.cdp.detach(tabId);
      this.cleanupTabState(tabId);
      try {
        await chrome.tabs.remove(tabId);
      } catch {
        // Tab may have been closed concurrently
      }
      closedTabIds.push(tabId);
    }

    let remainingInGroup = 0;
    let groupClosed = false;
    const groupToCheck = checkedGroupId ?? this.jarvisGroupId;
    if (groupToCheck !== null) {
      try {
        const remaining = await chrome.tabs.query({ groupId: groupToCheck });
        remainingInGroup = remaining.length;
        if (remainingInGroup === 0) {
          groupClosed = true;
          if (this.jarvisGroupId === groupToCheck) this.jarvisGroupId = null;
        } else if (!remaining.some((t) => t.active)) {
          await chrome.tabGroups.update(groupToCheck, { collapsed: true }).catch(() => {});
        }
      } catch {
        remainingInGroup = 0;
        groupClosed = closedTabIds.length > 0 || this.jarvisGroupId !== null;
        if (this.jarvisGroupId === groupToCheck) this.jarvisGroupId = null;
      }
    } else if (closedTabIds.length > 0 && this.managedHeadlessTabs.size === 0) {
      groupClosed = true;
    }

    await this.persistSessionState();
    return {
      closed: closedTabIds.length > 0,
      closedTabIds,
      skippedTabIds,
      groupClosed,
      remainingInGroup,
    };
  }

  private cleanupTabState(tabId: number): void {
    this.managedHeadlessTabs.delete(tabId);
    this.activeAgentTabs.delete(tabId);
    this.screenshotHiddenTabs.delete(tabId);
    this.pipHiddenTabs.delete(tabId);
    this.pendingOverlayOps.delete(tabId);
    this.tabOverlaySeq.delete(tabId);
    this.lastCursorNormByTab.delete(tabId);
    this.lastPipCaptureAt.delete(tabId);
    this.inflightPipCapture.delete(tabId);
    if (this.activeAgentTabs.size === 0) {
      this.agentGroupId = null;
    }
  }

  async listTabs(): Promise<TabInfo[]> {
    await this.stateReady;
    const tabs = await chrome.tabs.query({});
    return tabs
      .filter((t) => typeof t.id === "number")
      .map((t) => toTabInfo(t, this.managedHeadlessTabs.has(t.id!)));
  }

  async resolveTab(
    tabId?: number,
    options: { preferManagedHeadless?: boolean } = {},
  ): Promise<chrome.tabs.Tab> {
    await this.stateReady;
    if (typeof tabId === "number") {
      const tab = await chrome.tabs.get(tabId);
      this.touchManagedTab(tabId);
      return tab;
    }
    if (options.preferManagedHeadless !== false) {
      const managed = await this.getMostRecentManagedTab();
      if (managed && typeof managed.id === "number") {
        this.touchManagedTab(managed.id);
        return managed;
      }
    }
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!active || typeof active.id !== "number") {
      const [fallback] = await chrome.tabs.query({ active: true });
      if (!fallback || typeof fallback.id !== "number") {
        throw new Error("Nenhuma aba ativa encontrada no Chrome.");
      }
      return fallback;
    }
    return active;
  }

  async execute(action: ChromeActionName, params: Record<string, unknown>): Promise<unknown> {
    await this.stateReady;

    switch (action) {
      case "list_tabs":
        return await this.listTabs();

      case "get_active_tab": {
        const tab = await this.resolveTab(undefined, { preferManagedHeadless: false });
        return toTabInfo(tab, typeof tab.id === "number" && this.managedHeadlessTabs.has(tab.id));
      }

      case "ensure_jarvis_group":
      case "ensure_jarvis_window": {
        const url = typeof params.url === "string" ? params.url : undefined;
        const keepOpen = params.keepOpen === true;
        return await this.ensureJarvisGroup(url, keepOpen);
      }

      case "new_tab": {
        const url = typeof params.url === "string" ? params.url : undefined;
        const keepOpen = params.keepOpen === true;
        const useHeadlessGroup =
          params.active !== true &&
          params.headless !== false &&
          params.inJarvisGroup !== false &&
          params.inBackgroundWindow !== false;

        if (useHeadlessGroup) {
          return await this.createHeadlessTab(url, keepOpen);
        }

        // Non-headless explicit tab: still opens in the current normal window (never a separate window)
        const { windowId, createdFallbackTab } = await this.findTargetNormalWindow(url);
        const active = params.active === true;
        const created =
          createdFallbackTab ?? (await chrome.tabs.create({ windowId, url, active }));
        if (url && typeof created.id === "number") {
          await waitForTabLoad(created.id, 12_000);
          return toTabInfo(await chrome.tabs.get(created.id), false);
        }
        return toTabInfo(created, false);
      }

      case "close_tab": {
        if (params.closeAllManaged === true) {
          return await this.closeManagedTabs({ force: true, includeKeepOpen: true });
        }
        const rawTabId = typeof params.tabId === "number" && Number.isFinite(params.tabId) ? params.tabId : undefined;
        if (rawTabId !== undefined) {
          return await this.closeTabById(rawTabId, {
            onlyIfManagedAndInactive: params.onlyIfManagedAndInactive === true,
          });
        }
        const recent = await this.getMostRecentManagedTab();
        if (!recent || typeof recent.id !== "number") {
          return {
            closed: false,
            reason: "Nenhuma guia headless do Jarvis aberta para fechar.",
            groupClosed: false,
            remainingInGroup: 0,
          };
        }
        return await this.closeTabById(recent.id);
      }

      case "close_managed_tabs": {
        const tabIds = Array.isArray(params.tabIds)
          ? params.tabIds.filter((id): id is number => typeof id === "number" && Number.isFinite(id))
          : undefined;
        return await this.closeManagedTabs({
          tabIds,
          force: params.force === true,
          includeKeepOpen: params.includeKeepOpen === true,
          skipActiveUserViewing: params.skipActiveUserViewing !== false,
        });
      }

      case "switch_tab": {
        const tabId = Number(params.tabId);
        const tab = await chrome.tabs.update(tabId, { active: true });
        if (params.focusWindow === true && tab?.windowId) {
          await chrome.windows.update(tab.windowId, { focused: true });
        }
        return tab ? toTabInfo(tab, this.managedHeadlessTabs.has(tabId)) : { switched: true, tabId };
      }

      case "navigate": {
        const url = String(params.url ?? "");
        const explicitTabId = typeof params.tabId === "number" ? params.tabId : undefined;
        if (explicitTabId !== undefined) {
          const tab = await this.resolveTab(explicitTabId);
          const loadPromise = waitForTabLoad(tab.id!, 15_000);
          await chrome.tabs.update(tab.id!, { url });
          await loadPromise;
          this.touchManagedTab(tab.id!);
          await this.ensureOverlayActive(tab.id!, "Navegando");
          this.emitLivePipFrame(tab.id!, {
            stepLabel: "Navegando",
            cursorXNorm: 0.5,
            cursorYNorm: 0.42,
            click: false,
            cursorState: "moving",
          });
          return toTabInfo(await chrome.tabs.get(tab.id!), this.managedHeadlessTabs.has(tab.id!));
        }

        // Without explicit tabId: reuse most recent headless tab, or open a new collapsed headless tab
        // (NEVER hijack the user's active tab to navigate to a new URL!)
        const managed = await this.getMostRecentManagedTab();
        if (managed && typeof managed.id === "number") {
          const loadPromise = waitForTabLoad(managed.id, 15_000);
          await chrome.tabs.update(managed.id, { url });
          await loadPromise;
          this.touchManagedTab(managed.id);
          await this.ensureOverlayActive(managed.id, "Navegando");
          this.emitLivePipFrame(managed.id, {
            stepLabel: "Navegando",
            cursorXNorm: 0.5,
            cursorYNorm: 0.42,
            click: false,
            cursorState: "moving",
          });
          return toTabInfo(await chrome.tabs.get(managed.id), true);
        }

        return await this.createHeadlessTab(url, params.keepOpen === true);
      }

      case "go_back": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        await chrome.tabs.goBack(tab.id!);
        await waitForTabLoad(tab.id!, 8_000);
        return toTabInfo(await chrome.tabs.get(tab.id!), this.managedHeadlessTabs.has(tab.id!));
      }

      case "go_forward": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        await chrome.tabs.goForward(tab.id!);
        await waitForTabLoad(tab.id!, 8_000);
        return toTabInfo(await chrome.tabs.get(tab.id!), this.managedHeadlessTabs.has(tab.id!));
      }

      case "reload": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        const loadPromise = waitForTabLoad(tab.id!, 15_000);
        await chrome.tabs.reload(tab.id!, { bypassCache: Boolean(params.bypassCache) });
        await loadPromise;
        return toTabInfo(await chrome.tabs.get(tab.id!), this.managedHeadlessTabs.has(tab.id!));
      }

      case "read_page": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        return await this.readPage(
          tab.id!,
          typeof params.maxElements === "number" ? params.maxElements : 180,
          params.includeText !== false,
        );
      }

      case "click": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        return await this.clickElement(tab.id!, params);
      }

      case "type": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        return await this.typeIntoElement(tab.id!, params);
      }

      case "press_key": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        const key = String(params.key ?? "Enter");
        const modifiers = {
          alt: Boolean(params.alt),
          ctrl: Boolean(params.ctrl),
          meta: Boolean(params.meta),
          shift: Boolean(params.shift),
        };
        const hasModifiers = modifiers.alt || modifiers.ctrl || modifiers.meta || modifiers.shift;
        await this.cdp.dispatchKey(tab.id!, key, hasModifiers ? modifiers : undefined);
        return {
          pressed: key,
          tabId: tab.id,
          ...(hasModifiers ? { modifiers } : {}),
        };
      }

      case "hover": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        return await this.hoverElement(tab.id!, params);
      }

      case "scroll": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        return await this.scrollPage(tab.id!, params);
      }

      case "select_option": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        return await this.selectOption(tab.id!, params);
      }

      case "upload_file": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        const files = Array.isArray(params.files) ? params.files.map(String) : [];
        if (files.length === 0) {
          throw new Error("Informe pelo menos um caminho de arquivo em 'files'.");
        }
        return await this.cdp.setFileInputFiles(tab.id!, {
          ref: typeof params.ref === "string" ? params.ref : undefined,
          selector: typeof params.selector === "string" ? params.selector : undefined,
          files,
        });
      }

      case "wait_for": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        return await this.waitFor(tab.id!, params);
      }

      case "screenshot": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        const format = params.format === "png" ? "png" : "jpeg";
        const quality = typeof params.quality === "number" ? params.quality : 75;
        const fullPage = params.fullPage === true;
        return await this.captureTabScreenshot(tab, format, quality, fullPage);
      }

      case "evaluate_js": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        const expression = String(params.expression ?? "");
        const value = await this.cdp.evaluateJs(tab.id!, expression);
        return { value };
      }

      case "get_console_logs": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        const limit = typeof params.limit === "number" ? params.limit : 50;
        return await this.cdp.getConsoleLogs(tab.id!, limit);
      }

      case "get_network_requests": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        const failedOnly = Boolean(params.failedOnly);
        const limit = typeof params.limit === "number" ? params.limit : 50;
        return await this.cdp.getNetworkRequests(tab.id!, failedOnly, limit);
      }

      case "list_media": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        return await this.listMedia(tab);
      }

      case "download_media": {
        const url = String(params.url ?? "");
        if (!url) throw new Error("Informe a URL da mídia em 'url'.");
        return await this.media.downloadDirect({
          url,
          filename: typeof params.filename === "string" ? params.filename : undefined,
          subfolder: typeof params.subfolder === "string" ? params.subfolder : undefined,
        });
      }

      case "set_agent_active": {
        const tabId = typeof params.tabId === "number" ? params.tabId : undefined;
        if (!tabId) return { ok: true };
        const active = Boolean(params.active);
        const label = typeof params.label === "string" ? params.label : undefined;

        const seq = (this.tabOverlaySeq.get(tabId) ?? 0) + 1;
        this.tabOverlaySeq.set(tabId, seq);

        const isHeadless = this.managedHeadlessTabs.has(tabId);
        if (active) {
          this.activeAgentTabs.set(tabId, label || "Jarvis");
          if (!isHeadless) {
            // Only mark pre-existing user tabs temporarily; managed headless tabs stay in the collapsed "Jarvis" group
            void this.markTabInBlueGroup(tabId, seq);
          }
        } else {
          this.activeAgentTabs.delete(tabId);
          if (this.activeAgentTabs.size === 0) {
            this.agentGroupId = null;
          }
          if (!isHeadless) {
            void this.unmarkTabFromBlueGroup(tabId);
          }
        }

        const op = this.sendOverlayMessage(
          tabId,
          {
            type: "jarvis_overlay",
            active,
            label,
          },
          active,
        );
        this.pendingOverlayOps.set(tabId, op);
        try {
          await op;
        } finally {
          if (this.pendingOverlayOps.get(tabId) === op) {
            this.pendingOverlayOps.delete(tabId);
          }
        }
        return { ok: true };
      }
    }
  }

  private async readPage(tabId: number, maxElements: number, includeText: boolean): Promise<PageSnapshot> {
    await this.showReadingCursor(tabId, "Lendo");

    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [maxElements, includeText],
      func: (maxEls: number, wantText: boolean) => {
        const w = window as unknown as { __agyRefMap?: Map<string, Element> };
        const refMap = new Map<string, Element>();
        w.__agyRefMap = refMap;

        for (const prev of document.querySelectorAll("[data-agy-ref]")) {
          prev.removeAttribute("data-agy-ref");
        }

        const selector = [
          "a[href]",
          "button",
          "input",
          "textarea",
          "select",
          "[role='button']",
          "[role='link']",
          "[role='tab']",
          "[role='menuitem']",
          "[role='checkbox']",
          "[role='radio']",
          "[role='switch']",
          "[role='textbox']",
          "[role='combobox']",
          "[contenteditable='true']",
          "[tabindex]:not([tabindex='-1'])",
        ].join(",");

        const isVisible = (el: Element): boolean => {
          const style = window.getComputedStyle(el);
          if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity) === 0) {
            return false;
          }
          const rect = el.getBoundingClientRect();
          return rect.width > 1 && rect.height > 1;
        };

        const elements: InteractiveElement[] = [];
        const nodes = document.querySelectorAll(selector);
        let counter = 0;

        for (const el of nodes) {
          if (counter >= maxEls) break;
          if (!isVisible(el)) continue;

          counter += 1;
          const ref = `ref_${counter}`;
          refMap.set(ref, el);
          el.setAttribute("data-agy-ref", ref);

          const rect = el.getBoundingClientRect();
          const htmlEl = el as HTMLElement;
          const inputEl = el as HTMLInputElement;
          const anchorEl = el as HTMLAnchorElement;

          const text = (htmlEl.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 140);
          elements.push({
            ref,
            tag: el.tagName.toLowerCase(),
            role: el.getAttribute("role") ?? undefined,
            type: inputEl.type || undefined,
            text,
            ariaLabel: el.getAttribute("aria-label") || el.getAttribute("title") || undefined,
            placeholder: inputEl.placeholder || undefined,
            name: inputEl.name || undefined,
            href: anchorEl.href || undefined,
            value:
              el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT"
                ? inputEl.type === "password"
                  ? "••••••"
                  : String(inputEl.value ?? "").slice(0, 120)
                : undefined,
            disabled: Boolean(inputEl.disabled || el.getAttribute("aria-disabled") === "true") || undefined,
            checked:
              inputEl.type === "checkbox" || inputEl.type === "radio" ? Boolean(inputEl.checked) : undefined,
            rect: {
              x: Math.round(rect.left + rect.width / 2),
              y: Math.round(rect.top + rect.height / 2),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
            },
          });
        }

        const pageText = wantText
          ? (document.body?.innerText || "").replace(/\n{3,}/g, "\n\n").trim().slice(0, 14_000)
          : "";

        return {
          url: window.location.href,
          title: document.title,
          viewport: {
            width: window.innerWidth,
            height: window.innerHeight,
            scrollX: Math.round(window.scrollX),
            scrollY: Math.round(window.scrollY),
            scrollHeight: document.documentElement?.scrollHeight ?? 0,
          },
          text: pageText,
          elements,
        };
      },
    });

    if (!result) {
      throw new Error("Não foi possível ler o DOM desta aba.");
    }

    this.emitLivePipFrame(tabId, {
      stepLabel: "Lendo página",
      cursorXNorm: 0.56,
      cursorYNorm: 0.38,
      click: false,
      cursorState: "moving",
    });

    return {
      tabId,
      ...result,
    };
  }

  private async clickElement(tabId: number, params: Record<string, unknown>): Promise<unknown> {
    const ref = typeof params.ref === "string" ? params.ref : undefined;
    const selector = typeof params.selector === "string" ? params.selector : undefined;
    const doubleClick = Boolean(params.doubleClick);
    const label = doubleClick ? "Duplo clique" : "Clique";

    if (typeof params.x === "number" && typeof params.y === "number" && !ref && !selector) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      const vw = tab && typeof tab.width === "number" && tab.width > 0 ? tab.width : 1280;
      const vh = tab && typeof tab.height === "number" && tab.height > 0 ? tab.height : 720;
      const moved = await this.moveVisualCursor(tabId, params.x, params.y, label, true);
      if (moved) {
        // Let the user watch the cursor glide to (x, y) and press + ripple BEFORE clicking
        await sleep(200);
      }
      await this.cdp.dispatchClick(tabId, params.x, params.y, doubleClick);
      this.emitLivePipFrame(tabId, {
        stepLabel: label,
        cursorXNorm: clampNorm(params.x / vw),
        cursorYNorm: clampNorm(params.y / vh),
        click: true,
        cursorState: doubleClick ? "double_click" : "click",
      });
      return { clicked: true, x: params.x, y: params.y };
    }

    // Step 1: Locate target, scroll into view, and measure rect WITHOUT clicking yet
    const [{ result: located }] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [ref ?? null, selector ?? null],
      func: (elRef: string | null, elSelector: string | null) => {
        const w = window as unknown as {
          __agyRefMap?: Map<string, Element>;
          __agyPendingClickTarget?: Element | null;
        };
        const target = elRef
          ? w.__agyRefMap?.get(elRef) || document.querySelector(`[data-agy-ref="${elRef}"]`)
          : elSelector
            ? document.querySelector(elSelector)
            : null;
        if (!target) {
          w.__agyPendingClickTarget = null;
          return {
            found: false,
            error: `Elemento não encontrado (${elRef ?? elSelector}). Execute chrome_read_page novamente.`,
          };
        }
        target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        const rect = target.getBoundingClientRect();
        const x = Math.round(rect.left + rect.width / 2);
        const y = Math.round(rect.top + rect.height / 2);
        const htmlTarget = target as HTMLElement;
        w.__agyPendingClickTarget = target;
        return {
          found: true,
          x,
          y,
          viewportWidth: window.innerWidth || 1280,
          viewportHeight: window.innerHeight || 720,
          rect: {
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
          tag: target.tagName.toLowerCase(),
          text: (htmlTarget.innerText || target.textContent || "").trim().slice(0, 80),
        };
      },
    });

    if (!located?.found) {
      throw new Error(located?.error || "Elemento não encontrado para clique.");
    }

    // Step 2: Glide cursor to target + highlight box + trigger press & ripple BEFORE actual click
    if (typeof located.x === "number" && typeof located.y === "number") {
      const moved = await this.moveVisualCursor(
        tabId,
        located.x,
        located.y,
        label,
        true,
        located.rect,
      );
      if (moved) {
        await sleep(200);
      }
    }

    // Step 3: Perform the actual click
    await chrome.scripting.executeScript({
      target: { tabId },
      args: [ref ?? null, selector ?? null, doubleClick, located.x ?? 0, located.y ?? 0],
      func: (elRef: string | null, elSelector: string | null, isDbl: boolean, cx: number, cy: number) => {
        const w = window as unknown as {
          __agyRefMap?: Map<string, Element>;
          __agyPendingClickTarget?: Element | null;
        };
        const pending = w.__agyPendingClickTarget;
        w.__agyPendingClickTarget = null;
        const target =
          (pending && document.contains(pending) ? pending : null) ||
          (elRef
            ? w.__agyRefMap?.get(elRef) || document.querySelector(`[data-agy-ref="${elRef}"]`)
            : elSelector
              ? document.querySelector(elSelector)
              : null);
        if (!target) return;
        const htmlTarget = target as HTMLElement;
        htmlTarget.focus?.();
        htmlTarget.click();
        if (isDbl) {
          htmlTarget.dispatchEvent(
            new MouseEvent("dblclick", { bubbles: true, cancelable: true, clientX: cx, clientY: cy }),
          );
        }
      },
    });

    const vw = typeof located.viewportWidth === "number" && located.viewportWidth > 0 ? located.viewportWidth : 1280;
    const vh = typeof located.viewportHeight === "number" && located.viewportHeight > 0 ? located.viewportHeight : 720;
    this.emitLivePipFrame(tabId, {
      stepLabel: located.text ? `${label}: ${located.text.slice(0, 32)}` : label,
      cursorXNorm: typeof located.x === "number" ? clampNorm(located.x / vw) : 0.5,
      cursorYNorm: typeof located.y === "number" ? clampNorm(located.y / vh) : 0.5,
      click: true,
      cursorState: doubleClick ? "double_click" : "click",
    });

    return located;
  }

  private async typeIntoElement(tabId: number, params: Record<string, unknown>): Promise<unknown> {
    const ref = typeof params.ref === "string" ? params.ref : null;
    const selector = typeof params.selector === "string" ? params.selector : null;
    const text = String(params.text ?? "");
    const clearFirst = Boolean(params.clearFirst ?? params.clear);
    const pressEnter = Boolean(params.pressEnter);

    // Step 1: Locate target input and measure rect BEFORE typing
    const [{ result: located }] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [ref, selector],
      func: (elRef: string | null, elSelector: string | null) => {
        const w = window as unknown as {
          __agyRefMap?: Map<string, Element>;
          __agyPendingTypeTarget?: Element | null;
        };
        const target = elRef
          ? w.__agyRefMap?.get(elRef) || document.querySelector(`[data-agy-ref="${elRef}"]`)
          : elSelector
            ? document.querySelector(elSelector)
            : document.activeElement;

        if (!target) {
          w.__agyPendingTypeTarget = null;
          return { ok: false, error: `Campo não encontrado (${elRef ?? elSelector}).` };
        }

        const htmlTarget = target as HTMLElement;
        const isEditable =
          target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          htmlTarget.isContentEditable;
        if (!isEditable) {
          w.__agyPendingTypeTarget = null;
          return { ok: false, error: `Elemento <${target.tagName.toLowerCase()}> não é editável.` };
        }

        htmlTarget.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        const rect = htmlTarget.getBoundingClientRect();
        w.__agyPendingTypeTarget = target;
        return {
          ok: true,
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
          viewportWidth: window.innerWidth || 1280,
          viewportHeight: window.innerHeight || 720,
          rect: {
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
        };
      },
    });

    if (!located?.ok) {
      throw new Error(located?.error || "Falha ao digitar no campo.");
    }

    // Step 2: Glide cursor to target input with "Digitando" badge BEFORE typing
    if (typeof located.x === "number" && typeof located.y === "number") {
      const moved = await this.moveVisualCursor(
        tabId,
        located.x,
        located.y,
        "Digitando",
        false,
        located.rect,
      );
      if (moved) {
        await sleep(180);
      }
    }

    // Step 3: Focus and type text
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [ref, selector, text, clearFirst, pressEnter],
      func: (elRef: string | null, elSelector: string | null, value: string, clear: boolean, enter: boolean) => {
        const w = window as unknown as {
          __agyRefMap?: Map<string, Element>;
          __agyPendingTypeTarget?: Element | null;
        };
        const pending = w.__agyPendingTypeTarget;
        w.__agyPendingTypeTarget = null;
        const target =
          (pending && document.contains(pending) ? pending : null) ||
          (elRef
            ? w.__agyRefMap?.get(elRef) || document.querySelector(`[data-agy-ref="${elRef}"]`)
            : elSelector
              ? document.querySelector(elSelector)
              : document.activeElement);

        if (!target) {
          return { ok: false, error: `Campo não encontrado (${elRef ?? elSelector}).` };
        }

        const htmlTarget = target as HTMLElement;
        htmlTarget.focus();

        if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
          const proto =
            target instanceof HTMLInputElement
              ? HTMLInputElement.prototype
              : HTMLTextAreaElement.prototype;
          const nativeSetter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
          const nextValue = clear ? value : `${target.value}${value}`;
          if (nativeSetter) {
            nativeSetter.call(target, nextValue);
          } else {
            target.value = nextValue;
          }
          target.dispatchEvent(new Event("input", { bubbles: true }));
          target.dispatchEvent(new Event("change", { bubbles: true }));
        } else if (htmlTarget.isContentEditable) {
          if (clear) htmlTarget.textContent = "";
          document.execCommand("insertText", false, value);
          htmlTarget.dispatchEvent(new Event("input", { bubbles: true }));
        } else {
          return { ok: false, error: `Elemento <${target.tagName.toLowerCase()}> não é editável.` };
        }

        if (enter) {
          htmlTarget.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
          htmlTarget.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
          const form = htmlTarget.closest("form");
          if (form) form.requestSubmit();
        }

        const rect = htmlTarget.getBoundingClientRect();
        return {
          ok: true,
          typedLength: value.length,
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
          rect: {
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
        };
      },
    });

    if (!result?.ok) {
      throw new Error(result?.error || "Falha ao digitar no campo.");
    }
    const vw = typeof located.viewportWidth === "number" && located.viewportWidth > 0 ? located.viewportWidth : 1280;
    const vh = typeof located.viewportHeight === "number" && located.viewportHeight > 0 ? located.viewportHeight : 720;
    this.emitLivePipFrame(tabId, {
      stepLabel: "Digitando",
      cursorXNorm: typeof result.x === "number" ? clampNorm(result.x / vw) : 0.5,
      cursorYNorm: typeof result.y === "number" ? clampNorm(result.y / vh) : 0.5,
      click: false,
      cursorState: "type",
    });
    return result;
  }

  private async hoverElement(tabId: number, params: Record<string, unknown>): Promise<unknown> {
    const ref = typeof params.ref === "string" ? params.ref : null;
    const selector = typeof params.selector === "string" ? params.selector : null;

    if (typeof params.x === "number" && typeof params.y === "number" && !ref && !selector) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      const vw = tab && typeof tab.width === "number" && tab.width > 0 ? tab.width : 1280;
      const vh = tab && typeof tab.height === "number" && tab.height > 0 ? tab.height : 720;
      const moved = await this.moveVisualCursor(tabId, params.x, params.y, "Hover", false);
      if (moved) {
        await sleep(180);
      }
      await this.cdp.sendCommand(tabId, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: params.x,
        y: params.y,
      });
      this.emitLivePipFrame(tabId, {
        stepLabel: "Hover",
        cursorXNorm: clampNorm(params.x / vw),
        cursorYNorm: clampNorm(params.y / vh),
        click: false,
        cursorState: "moving",
      });
      return { hovered: true, x: params.x, y: params.y };
    }

    // Step 1: Locate element and measure rect BEFORE dispatching hover
    const [{ result: located }] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [ref, selector],
      func: (elRef: string | null, elSelector: string | null) => {
        const w = window as unknown as {
          __agyRefMap?: Map<string, Element>;
          __agyPendingHoverTarget?: Element | null;
        };
        const target = elRef
          ? w.__agyRefMap?.get(elRef) || document.querySelector(`[data-agy-ref="${elRef}"]`)
          : elSelector
            ? document.querySelector(elSelector)
            : null;
        if (!target) {
          w.__agyPendingHoverTarget = null;
          return { ok: false, error: "Elemento não encontrado para hover." };
        }
        target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        const rect = target.getBoundingClientRect();
        const x = Math.round(rect.left + rect.width / 2);
        const y = Math.round(rect.top + rect.height / 2);
        w.__agyPendingHoverTarget = target;
        return {
          ok: true,
          x,
          y,
          viewportWidth: window.innerWidth || 1280,
          viewportHeight: window.innerHeight || 720,
          rect: {
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
        };
      },
    });

    if (!located?.ok) {
      throw new Error(located?.error || "Elemento não encontrado.");
    }

    // Step 2: Glide cursor to element with "Hover" badge BEFORE dispatching hover events
    if (typeof located.x === "number" && typeof located.y === "number") {
      const moved = await this.moveVisualCursor(
        tabId,
        located.x,
        located.y,
        "Hover",
        false,
        located.rect,
      );
      if (moved) {
        await sleep(180);
      }
    }

    // Step 3: Dispatch hover events
    await chrome.scripting.executeScript({
      target: { tabId },
      args: [ref, selector, located.x ?? 0, located.y ?? 0],
      func: (elRef: string | null, elSelector: string | null, cx: number, cy: number) => {
        const w = window as unknown as {
          __agyRefMap?: Map<string, Element>;
          __agyPendingHoverTarget?: Element | null;
        };
        const pending = w.__agyPendingHoverTarget;
        w.__agyPendingHoverTarget = null;
        const target =
          (pending && document.contains(pending) ? pending : null) ||
          (elRef
            ? w.__agyRefMap?.get(elRef) || document.querySelector(`[data-agy-ref="${elRef}"]`)
            : elSelector
              ? document.querySelector(elSelector)
              : null);
        if (!target) return;
        target.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, clientX: cx, clientY: cy }));
        target.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false, clientX: cx, clientY: cy }));
        target.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: cx, clientY: cy }));
      },
    });

    const vw = typeof located.viewportWidth === "number" && located.viewportWidth > 0 ? located.viewportWidth : 1280;
    const vh = typeof located.viewportHeight === "number" && located.viewportHeight > 0 ? located.viewportHeight : 720;
    this.emitLivePipFrame(tabId, {
      stepLabel: "Hover",
      cursorXNorm: typeof located.x === "number" ? clampNorm(located.x / vw) : 0.5,
      cursorYNorm: typeof located.y === "number" ? clampNorm(located.y / vh) : 0.5,
      click: false,
      cursorState: "moving",
    });

    return { ok: true, x: located.x, y: located.y };
  }

  private async scrollPage(tabId: number, params: Record<string, unknown>): Promise<unknown> {
    const rawDir = typeof params.direction === "string" ? params.direction : undefined;
    const deltaYParam = typeof params.deltaY === "number" && Number.isFinite(params.deltaY) ? params.deltaY : undefined;
    const xParam = typeof params.x === "number" && Number.isFinite(params.x) ? params.x : null;
    const yParam = typeof params.y === "number" && Number.isFinite(params.y) ? params.y : null;
    const amount = typeof params.amount === "number" && Number.isFinite(params.amount) ? params.amount : 600;
    const targetRef =
      typeof params.toRef === "string" && params.toRef.trim()
        ? params.toRef.trim()
        : typeof params.ref === "string" && params.ref.trim()
          ? params.ref.trim()
          : null;
    const targetSelector =
      typeof params.selector === "string" && params.selector.trim() ? params.selector.trim() : null;

    const dirLabel = (d: "down" | "up" | "left" | "right" | "top" | "bottom"): string =>
      d === "top"
        ? "Scroll ↑ topo"
        : d === "bottom"
          ? "Scroll ↓ fim"
          : d === "up"
            ? "Scroll ↑"
            : d === "left"
              ? "Scroll ←"
              : d === "right"
                ? "Scroll →"
                : "Scroll ↓";

    if (targetRef || targetSelector) {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId },
        args: [targetRef, targetSelector],
        func: (ref: string | null, sel: string | null) => {
          const w = window as unknown as { __agyRefMap?: Map<string, Element> };
          const el = ref
            ? w.__agyRefMap?.get(ref) || document.querySelector(`[data-agy-ref="${ref}"]`)
            : sel
              ? document.querySelector(sel)
              : null;
          if (!el) return { ok: false, error: `Elemento ${ref ?? sel} não encontrado.` };
          const beforeRect = el.getBoundingClientRect();
          const scrollDir: "up" | "down" = beforeRect.top < window.innerHeight * 0.45 ? "up" : "down";
          el.scrollIntoView({ block: "center", behavior: "smooth" });
          return {
            ok: true,
            scrollDir,
            scrollX: Math.round(window.scrollX),
            scrollY: Math.round(window.scrollY),
            scrollHeight: document.documentElement?.scrollHeight ?? 0,
          };
        },
      });

      if (!result?.ok) {
        throw new Error(result?.error || "Falha ao rolar página.");
      }

      const refDir: "up" | "down" = result.scrollDir === "up" ? "up" : "down";
      await this.sendCursorScroll(tabId, refDir, dirLabel(refDir));
      await sleep(200);
      const [{ result: afterPos }] = await chrome.scripting.executeScript({
        target: { tabId },
        args: [targetRef, targetSelector],
        func: (ref: string | null, sel: string | null) => {
          const w = window as unknown as { __agyRefMap?: Map<string, Element> };
          const el = ref
            ? w.__agyRefMap?.get(ref) || document.querySelector(`[data-agy-ref="${ref}"]`)
            : sel
              ? document.querySelector(sel)
              : null;
          if (!el) return null;
          const rect = el.getBoundingClientRect();
          return {
            x: Math.round(rect.left + rect.width / 2),
            y: Math.round(rect.top + rect.height / 2),
            viewportWidth: window.innerWidth || 1280,
            viewportHeight: window.innerHeight || 720,
            rect: {
              left: Math.round(rect.left),
              top: Math.round(rect.top),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
            },
            scrollX: Math.round(window.scrollX),
            scrollY: Math.round(window.scrollY),
            scrollHeight: document.documentElement?.scrollHeight ?? 0,
          };
        },
      });
      if (afterPos) {
        await this.sendCursorScroll(tabId, refDir, dirLabel(refDir), afterPos.x, afterPos.y, afterPos.rect);
        const vw = afterPos.viewportWidth > 0 ? afterPos.viewportWidth : 1280;
        const vh = afterPos.viewportHeight > 0 ? afterPos.viewportHeight : 720;
        this.emitLivePipFrame(tabId, {
          stepLabel: dirLabel(refDir),
          cursorXNorm: clampNorm(afterPos.x / vw),
          cursorYNorm: clampNorm(afterPos.y / vh),
          click: false,
          cursorState: "scroll",
        });
        return {
          ok: true,
          scrollX: afterPos.scrollX,
          scrollY: afterPos.scrollY,
          scrollHeight: afterPos.scrollHeight,
        };
      }

      return {
        ok: true,
        scrollX: result.scrollX,
        scrollY: result.scrollY,
        scrollHeight: result.scrollHeight,
      };
    }

    const effectiveDir: "down" | "up" | "left" | "right" | "top" | "bottom" =
      rawDir === "up" ||
      rawDir === "down" ||
      rawDir === "left" ||
      rawDir === "right" ||
      rawDir === "top" ||
      rawDir === "bottom"
        ? rawDir
        : deltaYParam !== undefined
          ? deltaYParam < 0
            ? "up"
            : "down"
          : "down";
    const cursorDir: "down" | "up" | "left" | "right" =
      effectiveDir === "top" ? "up" : effectiveDir === "bottom" ? "down" : effectiveDir;

    // Directional scroll: animate cursor gliding in the real scroll direction right as the page scrolls
    await this.sendCursorScroll(tabId, cursorDir, dirLabel(effectiveDir));
    await sleep(80);

    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [effectiveDir, amount, deltaYParam ?? null, xParam, yParam],
      func: (dir: string, px: number, explicitDeltaY: number | null, cx: number | null, cy: number | null) => {
        const findScrollableAt = (x: number, y: number): Element | null => {
          let node = document.elementFromPoint(x, y);
          while (node && node !== document.body && node !== document.documentElement) {
            const style = window.getComputedStyle(node);
            const canScrollY =
              (style.overflowY === "auto" || style.overflowY === "scroll") &&
              node.scrollHeight > node.clientHeight + 2;
            const canScrollX =
              (style.overflowX === "auto" || style.overflowX === "scroll") &&
              node.scrollWidth > node.clientWidth + 2;
            if (canScrollY || canScrollX) return node;
            node = node.parentElement;
          }
          return null;
        };

        const container = cx !== null && cy !== null ? findScrollableAt(cx, cy) : null;

        if (dir === "top") {
          if (container) container.scrollTo({ top: 0, behavior: "smooth" });
          else window.scrollTo({ top: 0, behavior: "smooth" });
        } else if (dir === "bottom") {
          if (container) container.scrollTo({ top: container.scrollHeight, behavior: "smooth" });
          else {
            const maxH = Math.max(
              document.documentElement?.scrollHeight ?? 0,
              document.body?.scrollHeight ?? 0,
            );
            window.scrollTo({ top: maxH, behavior: "smooth" });
          }
        } else {
          const dx = dir === "left" ? -px : dir === "right" ? px : 0;
          const dy =
            explicitDeltaY !== null
              ? explicitDeltaY
              : dir === "up"
                ? -px
                : dir === "down"
                  ? px
                  : 0;
          if (container) container.scrollBy({ left: dx, top: dy, behavior: "smooth" });
          else window.scrollBy({ left: dx, top: dy, behavior: "smooth" });
        }

        return {
          ok: true,
          direction: dir,
          scrollX: Math.round(window.scrollX),
          scrollY: Math.round(window.scrollY),
          scrollHeight: document.documentElement?.scrollHeight ?? 0,
        };
      },
    });

    if (!result?.ok) {
      throw new Error("Falha ao rolar página.");
    }
    const scrollCoords =
      cursorDir === "up"
        ? { xNorm: 0.5, yNorm: 0.34 }
        : cursorDir === "left"
          ? { xNorm: 0.34, yNorm: 0.5 }
          : cursorDir === "right"
            ? { xNorm: 0.66, yNorm: 0.5 }
            : { xNorm: 0.5, yNorm: 0.64 };
    this.emitLivePipFrame(tabId, {
      stepLabel: dirLabel(effectiveDir),
      cursorXNorm: scrollCoords.xNorm,
      cursorYNorm: scrollCoords.yNorm,
      click: false,
      cursorState: "scroll",
    });
    return result;
  }

  private async selectOption(tabId: number, params: Record<string, unknown>): Promise<unknown> {
    const ref = typeof params.ref === "string" ? params.ref : null;
    const selector = typeof params.selector === "string" ? params.selector : null;
    const value =
      typeof params.value === "string" && params.value.length > 0
        ? params.value
        : typeof params.label === "string"
          ? params.label
          : "";

    // Step 1: Locate <select> and validate option BEFORE changing value
    const [{ result: located }] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [ref, selector, value],
      func: (elRef: string | null, elSelector: string | null, targetVal: string) => {
        const w = window as unknown as {
          __agyRefMap?: Map<string, Element>;
          __agyPendingSelectTarget?: HTMLSelectElement | null;
        };
        const el = elRef
          ? w.__agyRefMap?.get(elRef) || document.querySelector(`[data-agy-ref="${elRef}"]`)
          : elSelector
            ? document.querySelector(elSelector)
            : null;
        if (!(el instanceof HTMLSelectElement)) {
          w.__agyPendingSelectTarget = null;
          return { ok: false, error: "Elemento <select> não encontrado." };
        }
        const opt = Array.from(el.options).find(
          (o) => o.value === targetVal || o.text.trim().toLowerCase() === targetVal.trim().toLowerCase(),
        );
        if (!opt) {
          w.__agyPendingSelectTarget = null;
          return { ok: false, error: `Opção "${targetVal}" não encontrada no select.` };
        }
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        const rect = el.getBoundingClientRect();
        w.__agyPendingSelectTarget = el;
        return {
          ok: true,
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
          viewportWidth: window.innerWidth || 1280,
          viewportHeight: window.innerHeight || 720,
          rect: {
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
          selectedValue: opt.value,
          selectedText: opt.text,
        };
      },
    });

    if (!located?.ok) {
      throw new Error(located?.error || "Falha ao selecionar opção.");
    }

    // Step 2: Glide cursor to <select> with "Selecionando" badge BEFORE applying selection
    if (typeof located.x === "number" && typeof located.y === "number") {
      const moved = await this.moveVisualCursor(
        tabId,
        located.x,
        located.y,
        "Selecionando",
        false,
        located.rect,
      );
      if (moved) {
        await sleep(180);
      }
    }

    // Step 3: Apply selected option
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [ref, selector, located.selectedValue ?? value],
      func: (elRef: string | null, elSelector: string | null, optValue: string) => {
        const w = window as unknown as {
          __agyRefMap?: Map<string, Element>;
          __agyPendingSelectTarget?: HTMLSelectElement | null;
        };
        const pending = w.__agyPendingSelectTarget;
        w.__agyPendingSelectTarget = null;
        const el =
          (pending && document.contains(pending) ? pending : null) ||
          (elRef
            ? w.__agyRefMap?.get(elRef) || document.querySelector(`[data-agy-ref="${elRef}"]`)
            : elSelector
              ? document.querySelector(elSelector)
              : null);
        if (!(el instanceof HTMLSelectElement)) {
          return { ok: false, error: "Elemento <select> não encontrado." };
        }
        el.focus();
        el.value = optValue;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        const selectedOpt = el.options[el.selectedIndex];
        return {
          ok: true,
          selectedValue: el.value,
          selectedText: selectedOpt?.text ?? optValue,
        };
      },
    });

    if (!result?.ok) {
      throw new Error(result?.error || "Falha ao selecionar opção.");
    }
    const vw = typeof located.viewportWidth === "number" && located.viewportWidth > 0 ? located.viewportWidth : 1280;
    const vh = typeof located.viewportHeight === "number" && located.viewportHeight > 0 ? located.viewportHeight : 720;
    this.emitLivePipFrame(tabId, {
      stepLabel: "Selecionando",
      cursorXNorm: typeof located.x === "number" ? clampNorm(located.x / vw) : 0.5,
      cursorYNorm: typeof located.y === "number" ? clampNorm(located.y / vh) : 0.5,
      click: true,
      cursorState: "click",
    });
    return result;
  }

  private async waitFor(tabId: number, params: Record<string, unknown>): Promise<unknown> {
    const expectedText = typeof params.text === "string" && params.text.length > 0 ? params.text : null;
    const expectedSelector = typeof params.selector === "string" && params.selector.length > 0 ? params.selector : null;

    if (typeof params.ms === "number" && Number.isFinite(params.ms) && !expectedText && !expectedSelector) {
      await new Promise((r) => setTimeout(r, Math.max(0, params.ms as number)));
      return { waitedMs: params.ms };
    }

    if (!expectedText && !expectedSelector) {
      throw new Error("Informe 'text', 'selector' ou 'ms' em chrome_wait_for.");
    }

    const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : 8000;
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId },
        args: [expectedText, expectedSelector],
        func: (txt: string | null, sel: string | null) => {
          if (sel && document.querySelector(sel)) return true;
          if (txt && (document.body?.innerText || "").includes(txt)) return true;
          return false;
        },
      });
      if (result) {
        return { matched: true, text: expectedText, selector: expectedSelector };
      }
      await new Promise((r) => setTimeout(r, 300));
    }

    throw new Error(`Timeout (${timeoutMs}ms) aguardando ${expectedText || expectedSelector}.`);
  }

  private async captureTabScreenshot(
    tab: chrome.tabs.Tab,
    format: "jpeg" | "png",
    quality: number,
    fullPage = false,
  ): Promise<{
    dataUrl: string;
    dataBase64: string;
    mimeType: string;
    width: number;
    height: number;
    url: string;
    title: string;
  }> {
    const tabId = tab.id!;
    const mimeType = format === "png" ? "image/png" : "image/jpeg";
    const width = typeof tab.width === "number" && tab.width > 0 ? tab.width : 1280;
    const height = typeof tab.height === "number" && tab.height > 0 ? tab.height : 720;

    // Wait for any in-flight overlay activation so it cannot race with hiding
    const pendingOp = this.pendingOverlayOps.get(tabId);
    if (pendingOp) {
      await pendingOp.catch(() => {});
    }

    this.screenshotHiddenTabs.add(tabId);
    await this.sendOverlayMessage(
      tabId,
      { type: "agy_screenshot_hide", hidden: true },
      false,
    );
    // Allow Chromium to complete a full repaint frame with the overlay host completely hidden
    await sleep(tab.active ? 60 : 30);

    let capturedBase64 = "";
    try {
      if (tab.active && !fullPage) {
        try {
          const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
            format,
            ...(format === "jpeg" ? { quality } : {}),
          });
          const base64 = dataUrl.replace(/^data:image\/\w+;base64,/, "");
          capturedBase64 = base64;
          return {
            dataUrl,
            dataBase64: base64,
            mimeType,
            width,
            height,
            url: tab.url ?? "",
            title: tab.title ?? "",
          };
        } catch {
          // Fallback to CDP
        }
      }

      const base64 = await this.cdp.captureScreenshot(tabId, format, quality, {
        fromSurface: true,
        captureBeyondViewport: fullPage,
      });
      capturedBase64 = base64;
      return {
        dataUrl: `data:${mimeType};base64,${base64}`,
        dataBase64: base64,
        mimeType,
        width,
        height,
        url: tab.url ?? "",
        title: tab.title ?? "",
      };
    } finally {
      this.screenshotHiddenTabs.delete(tabId);
      if (!this.pipHiddenTabs.has(tabId)) {
        await this.sendOverlayMessage(
          tabId,
          { type: "agy_screenshot_hide", hidden: false },
          false,
        );
      }
      await this.ensureOverlayActive(tabId, "Print ✓");
      void this.sendOverlayMessage(
        tabId,
        { type: "agy_cursor_feedback", label: "Print ✓" },
        true,
      );
      if (capturedBase64) {
        const lastPos = this.lastCursorNormByTab.get(tabId);
        this.emitLivePipFrame(tabId, {
          stepLabel: "Screenshot",
          cursorXNorm: lastPos?.xNorm ?? 0.5,
          cursorYNorm: lastPos?.yNorm ?? 0.42,
          click: false,
          cursorState: "moving",
          preCaptured: {
            dataBase64: capturedBase64,
            mimeType,
            width,
            height,
            url: tab.url ?? "",
            title: tab.title ?? "",
          },
        });
      }
    }
  }

  private async sendOverlayMessage(
    tabId: number,
    payload: Record<string, unknown>,
    autoInject = false,
  ): Promise<void> {
    try {
      await chrome.tabs.sendMessage(tabId, payload);
    } catch {
      if (!autoInject) return;
      // Tab may have been open prior to extension install/reload — auto-inject content.js and retry once
      try {
        const tab = await chrome.tabs.get(tabId);
        if (!tab.url || !/^https?:\/\//i.test(tab.url)) return;
        await chrome.scripting.executeScript({
          target: { tabId },
          files: ["content.js"],
        });
        await chrome.tabs.sendMessage(tabId, payload);
      } catch {
        // Ignore on restricted pages (chrome://, Chrome Web Store, etc.)
      }
    }
  }

  private async markTabInBlueGroup(tabId: number, seq: number): Promise<void> {
    try {
      // Never touch or expand tabs managed inside the collapsed headless "Jarvis" group
      if (this.managedHeadlessTabs.has(tabId)) return;
      if (this.tabOverlaySeq.get(tabId) !== seq || !this.activeAgentTabs.has(tabId)) return;
      const tab = await chrome.tabs.get(tabId);
      if (tab.pinned) return;
      if (this.jarvisGroupId !== null && tab.groupId === this.jarvisGroupId) return;
      if (this.tabOverlaySeq.get(tabId) !== seq || !this.activeAgentTabs.has(tabId)) return;

      let targetGroupId: number | null =
        this.agentGroupId !== null && this.agentGroupId !== this.jarvisGroupId ? this.agentGroupId : null;

      let groupId: number;
      if (targetGroupId !== null) {
        try {
          const existing = await chrome.tabGroups.get(targetGroupId);
          if (existing.windowId === tab.windowId) {
            groupId = await chrome.tabs.group({ groupId: targetGroupId, tabIds: [tabId] });
          } else {
            groupId = await chrome.tabs.group({ tabIds: [tabId] });
          }
        } catch {
          groupId = await chrome.tabs.group({ tabIds: [tabId] });
        }
      } else {
        groupId = await chrome.tabs.group({ tabIds: [tabId] });
      }

      // Guard against deactivation while grouping was in flight
      if (this.tabOverlaySeq.get(tabId) !== seq || !this.activeAgentTabs.has(tabId)) {
        try {
          await chrome.tabs.ungroup([tabId]);
        } catch {
          // ignore
        }
        return;
      }

      this.agentGroupId = groupId;
      await chrome.tabGroups.update(groupId, {
        title: JARVIS_GROUP_TITLE,
        color: "blue",
        collapsed: false,
      });
    } catch {
      // Non-fatal if tabGroups is unavailable or tab closed
    }
  }

  private async unmarkTabFromBlueGroup(tabId: number): Promise<void> {
    try {
      // Never ungroup managed headless tabs from the collapsed "Jarvis" group
      if (this.managedHeadlessTabs.has(tabId)) return;
      const tab = await chrome.tabs.get(tabId);
      if (!tab.groupId || tab.groupId === -1) return;
      if (this.jarvisGroupId !== null && tab.groupId === this.jarvisGroupId) return;
      if (tab.groupId === this.agentGroupId) {
        await chrome.tabs.ungroup([tabId]);
        return;
      }
      // Clean up temporary blue highlight group if service worker restarted and lost agentGroupId
      const group = await chrome.tabGroups.get(tab.groupId);
      if (
        (group.title === JARVIS_GROUP_TITLE && group.color === "blue") ||
        (group.title === "✦ Antigravity" && group.color === "blue")
      ) {
        await chrome.tabs.ungroup([tabId]);
      }
    } catch {
      // Ignore if tab already closed or group gone
    }
  }

  private async ensureOverlayActive(tabId: number, label = "Jarvis"): Promise<void> {
    const cleanLabel = label.trim() || "Jarvis";
    this.activeAgentTabs.set(tabId, cleanLabel);

    const pending = this.pendingOverlayOps.get(tabId);
    if (pending) {
      await pending.catch(() => {});
    }
    if (this.screenshotHiddenTabs.has(tabId)) return;

    const op = this.sendOverlayMessage(
      tabId,
      {
        type: "jarvis_overlay",
        active: true,
        label: cleanLabel,
      },
      true,
    );
    this.pendingOverlayOps.set(tabId, op);
    try {
      await op;
    } finally {
      if (this.pendingOverlayOps.get(tabId) === op) {
        this.pendingOverlayOps.delete(tabId);
      }
    }
  }

  private emitLivePipFrame(
    tabId: number,
    info: {
      stepLabel: string;
      cursorXNorm?: number;
      cursorYNorm?: number;
      click?: boolean;
      cursorState?: PipCursorState;
      preCaptured?: {
        dataBase64: string;
        mimeType: "image/jpeg" | "image/png";
        width: number;
        height: number;
        url?: string;
        title?: string;
      };
    },
  ): void {
    if (!this.onPipFrame) return;

    const xNorm =
      typeof info.cursorXNorm === "number"
        ? clampNorm(info.cursorXNorm)
        : (this.lastCursorNormByTab.get(tabId)?.xNorm ?? 0.5);
    const yNorm =
      typeof info.cursorYNorm === "number"
        ? clampNorm(info.cursorYNorm)
        : (this.lastCursorNormByTab.get(tabId)?.yNorm ?? 0.42);
    this.lastCursorNormByTab.set(tabId, { xNorm, yNorm });

    const now = Date.now();
    if (info.preCaptured) {
      this.lastPipCaptureAt.set(tabId, now);
      try {
        this.onPipFrame({
          tabId,
          appName: "Google Chrome",
          windowTitle: info.preCaptured.title || info.preCaptured.url || "Guia do Chrome",
          url: info.preCaptured.url,
          width: info.preCaptured.width,
          height: info.preCaptured.height,
          mimeType: info.preCaptured.mimeType,
          dataBase64: info.preCaptured.dataBase64,
          stepLabel: info.stepLabel,
          cursorXNorm: xNorm,
          cursorYNorm: yNorm,
          click: Boolean(info.click),
          cursorState: info.cursorState ?? (info.click ? "click" : "moving"),
          managedByJarvis: this.managedHeadlessTabs.has(tabId),
          ts: now,
        });
      } catch {
        // Non-fatal
      }
      return;
    }

    const lastAt = this.lastPipCaptureAt.get(tabId) ?? 0;
    const minInterval = info.click ? PIP_CLICK_THROTTLE_MS : PIP_THROTTLE_MS;
    if (this.inflightPipCapture.has(tabId) || now - lastAt < minInterval) {
      return;
    }

    this.lastPipCaptureAt.set(tabId, now);
    this.inflightPipCapture.add(tabId);
    const onPipFrame = this.onPipFrame;

    void (async () => {
      let didHideOverlay = false;
      try {
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (!tab || !tab.url || !/^https?:\/\//i.test(tab.url)) return;

        // Hide on-page overlay before capturing headless PiP frame so Mini-TV/Sidepanel
        // render a clean page with a single crisp vector cursor (no double cursor or duplicate Stop pill)
        if (!tab.active && !this.screenshotHiddenTabs.has(tabId)) {
          this.pipHiddenTabs.add(tabId);
          didHideOverlay = true;
          await this.sendOverlayMessage(tabId, { type: "agy_screenshot_hide", hidden: true }, false);
          await sleep(25);
        }

        const dataBase64 = await this.cdp.captureScreenshot(tabId, "jpeg", 55, {
          fromSurface: true,
          timeoutMs: 3500,
        });
        if (!dataBase64) return;
        const width = typeof tab.width === "number" && tab.width > 0 ? tab.width : 1280;
        const height = typeof tab.height === "number" && tab.height > 0 ? tab.height : 720;
        onPipFrame({
          tabId,
          appName: "Google Chrome",
          windowTitle: tab.title || tab.url || "Guia do Chrome",
          url: tab.url,
          width,
          height,
          mimeType: "image/jpeg",
          dataBase64,
          stepLabel: info.stepLabel,
          cursorXNorm: xNorm,
          cursorYNorm: yNorm,
          click: Boolean(info.click),
          cursorState: info.cursorState ?? (info.click ? "click" : "moving"),
          managedByJarvis: this.managedHeadlessTabs.has(tabId),
          ts: Date.now(),
        });
      } catch {
        // Best-effort live cursor preview; never block or fail the action
      } finally {
        if (didHideOverlay) {
          this.pipHiddenTabs.delete(tabId);
          if (!this.screenshotHiddenTabs.has(tabId)) {
            await this.sendOverlayMessage(tabId, { type: "agy_screenshot_hide", hidden: false }, false);
          }
        }
        this.inflightPipCapture.delete(tabId);
      }
    })();
  }

  private async moveVisualCursor(
    tabId: number,
    x: number,
    y: number,
    label?: string,
    click = false,
    rect?: { left: number; top: number; width: number; height: number },
  ): Promise<boolean> {
    await this.ensureOverlayActive(tabId, label || "Jarvis");
    await this.sendOverlayMessage(
      tabId,
      {
        type: "agy_cursor_move",
        x,
        y,
        label,
        click,
        rect,
        clickDelayMs: 170,
      },
      true,
    );
    return true;
  }

  private async sendCursorScroll(
    tabId: number,
    direction: "down" | "up" | "left" | "right",
    label: string,
    x?: number,
    y?: number,
    rect?: { left: number; top: number; width: number; height: number },
  ): Promise<boolean> {
    await this.ensureOverlayActive(tabId, label);
    await this.sendOverlayMessage(
      tabId,
      {
        type: "agy_cursor_scroll",
        direction,
        label,
        x,
        y,
        rect,
      },
      true,
    );
    return true;
  }

  private async showReadingCursor(tabId: number, label = "Lendo"): Promise<void> {
    await this.ensureOverlayActive(tabId, label);
    await this.sendOverlayMessage(
      tabId,
      {
        type: "agy_cursor_read",
        label,
      },
      true,
    );
  }

  private async listMedia(tab: chrome.tabs.Tab): Promise<{
    tabId: number;
    pageUrl: string;
    pageTitle: string;
    drmDetectedOnPage: boolean;
    items: MediaItem[];
  }> {
    const tabId = tab.id!;
    const networkItems = this.media.getNetworkMedia(tabId).map((item) => ({
      ...item,
      referer: item.referer || tab.url,
      pageTitle: tab.title,
    }));

    let domItems: MediaItem[] = [];
    let drmDetectedOnPage = false;

    try {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
          const videos = Array.from(document.querySelectorAll("video"));
          const found: Array<{
            url: string;
            mimeType?: string;
            drmProtected: boolean;
          }> = [];
          let anyDrm = false;

          for (const v of videos) {
            const hasDrm = Boolean((v as HTMLVideoElement & { mediaKeys?: unknown }).mediaKeys);
            if (hasDrm) anyDrm = true;

            const src = v.currentSrc || v.src;
            if (src) {
              found.push({ url: src, drmProtected: hasDrm });
            }
            for (const s of Array.from(v.querySelectorAll("source"))) {
              if (s.src) {
                found.push({
                  url: s.src,
                  mimeType: s.type || undefined,
                  drmProtected: hasDrm,
                });
              }
            }
          }
          return { found, anyDrm };
        },
      });

      if (result) {
        drmDetectedOnPage = Boolean(result.anyDrm);
        const now = Date.now();
        domItems = result.found.map((entry, idx) => {
          const isBlob = entry.url.startsWith("blob:");
          const isHls = /\.m3u8(\?|#|$)/i.test(entry.url);
          const isDash = /\.mpd(\?|#|$)/i.test(entry.url);
          return {
            id: `dom_${idx}_${now}`,
            tabId,
            url: entry.url,
            kind: isBlob ? "blob" : isHls ? "hls" : isDash ? "dash" : "direct",
            source: "dom",
            mimeType: entry.mimeType,
            referer: tab.url,
            pageTitle: tab.title,
            drmProtected: entry.drmProtected,
            timestamp: now,
          };
        });
      }
    } catch {
      // Restricted page
    }

    // Deduplicate by URL, preferring network entries (which have MIME + sizeBytes)
    const seen = new Map<string, MediaItem>();
    for (const item of networkItems) {
      seen.set(item.url, {
        ...item,
        drmProtected: drmDetectedOnPage || item.drmProtected,
      });
    }
    for (const item of domItems) {
      if (!seen.has(item.url)) {
        seen.set(item.url, item);
      }
    }

    return {
      tabId,
      pageUrl: tab.url ?? "",
      pageTitle: tab.title ?? "",
      drmDetectedOnPage,
      items: Array.from(seen.values()),
    };
  }
}
