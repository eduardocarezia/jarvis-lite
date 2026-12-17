// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import {
  DEFAULT_BRIDGE_HOST,
  DEFAULT_BRIDGE_PORT,
  type ActionLogEntry,
  type ActiveAgentTabInfo,
  type PanelStreamEvent,
  type PermissionConfig,
  type TabInfo,
} from "@jarvis-lite/shared";

const STORAGE_BRIDGE_URL_KEY = "jarvisLiteBridgeUrl";
const DEFAULT_HTTP_URL = `http://${DEFAULT_BRIDGE_HOST}:${DEFAULT_BRIDGE_PORT}`;

let bridgeHttpUrl = DEFAULT_HTTP_URL;
let ws: WebSocket | null = null;
let bridgeOnline = false;
let extensionConnected = false;
let isPaused = false;
let currentTabs: TabInfo[] = [];
let actionLogs: ActionLogEntry[] = [];
let activeAgentTab: ActiveAgentTabInfo | null = null;

const statusDot = document.getElementById("status-dot")!;
const statusText = document.getElementById("status-text")!;
const offlineBanner = document.getElementById("offline-banner")!;
const btnPause = document.getElementById("btn-pause") as HTMLButtonElement;
const pauseLabel = document.getElementById("pause-label")!;
const agentBar = document.getElementById("agent-bar")!;
const agentTitle = document.getElementById("agent-title")!;
const agentAction = document.getElementById("agent-action")!;
const btnJumpTab = document.getElementById("btn-jump-tab") as HTMLButtonElement;
const activityCount = document.getElementById("activity-count")!;
const tabsCount = document.getElementById("tabs-count")!;
const tabsList = document.getElementById("tabs-list")!;
const actionsList = document.getElementById("actions-list")!;
const btnOpenPanel = document.getElementById("btn-open-panel") as HTMLButtonElement;

const inputBridgeUrl = document.getElementById("input-bridge-url") as HTMLInputElement;
const inputMcpUrl = document.getElementById("input-mcp-url") as HTMLInputElement;
const btnSaveBridge = document.getElementById("btn-save-bridge") as HTMLButtonElement;
const btnCopyMcp = document.getElementById("btn-copy-mcp") as HTMLButtonElement;
const selectMode = document.getElementById("select-mode") as HTMLSelectElement;
const checkJs = document.getElementById("check-js") as HTMLInputElement;
const taAllow = document.getElementById("ta-allow") as HTMLTextAreaElement;
const taDeny = document.getElementById("ta-deny") as HTMLTextAreaElement;
const btnSavePerms = document.getElementById("btn-save-perms") as HTMLButtonElement;
const savedMsg = document.getElementById("saved-msg")!;

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function updateStatus(): void {
  offlineBanner.classList.toggle("hidden", bridgeOnline);
  statusDot.classList.remove("connected", "paused", "offline");

  if (!bridgeOnline) {
    statusDot.classList.add("offline");
    statusText.textContent = "Jarvis Lite offline";
  } else if (isPaused) {
    statusDot.classList.add("paused");
    statusText.textContent = "Pausado pelo usuário";
  } else if (extensionConnected) {
    statusDot.classList.add("connected");
    statusText.textContent = "Chrome conectado • MCP ativo";
  } else {
    statusDot.classList.add("paused");
    statusText.textContent = "Aguardando extensão...";
  }

  pauseLabel.textContent = isPaused ? "Retomar" : "Pausar";

  if (activeAgentTab) {
    agentBar.classList.remove("hidden");
    agentTitle.textContent = activeAgentTab.title || `Aba #${activeAgentTab.tabId}`;
    agentAction.textContent = activeAgentTab.label;
  } else {
    agentBar.classList.add("hidden");
  }
}

function renderTabs(): void {
  tabsCount.textContent = String(currentTabs.length);
  if (currentTabs.length === 0) {
    tabsList.innerHTML = `<div class="empty">Nenhuma aba detectada.</div>`;
    return;
  }
  tabsList.innerHTML = currentTabs
    .slice(0, 12)
    .map(
      (t) => `<div class="item">
        <div class="item-title">${t.active ? "● " : ""}${esc(t.title || "(sem título)")}</div>
        <div class="item-sub">${esc(t.url)}</div>
      </div>`,
    )
    .join("");
}

function renderActions(): void {
  activityCount.textContent = String(actionLogs.length);
  if (actionLogs.length === 0) {
    actionsList.innerHTML = `<div class="empty">Nenhuma ação executada ainda.</div>`;
    return;
  }
  actionsList.innerHTML = actionLogs
    .slice(0, 30)
    .map((a) => {
      const cls = a.status === "error" || a.status === "blocked" ? "item-err" : "item-ok";
      return `<div class="item">
        <div class="item-title ${cls}">${esc(a.summary)}</div>
        <div class="item-sub">${esc(a.action)} • ${a.status}${a.durationMs ? ` (${a.durationMs}ms)` : ""}</div>
      </div>`;
    })
    .join("");
}

function applyPermissions(cfg: PermissionConfig): void {
  selectMode.value = cfg.mode;
  checkJs.checked = cfg.allowJsEval;
  taAllow.value = cfg.allowlist.join("\n");
  taDeny.value = cfg.denylist.join("\n");
  isPaused = cfg.paused;
  updateStatus();
}

async function fetchStatus(): Promise<void> {
  try {
    const res = await fetch(`${bridgeHttpUrl}/api/status`);
    if (!res.ok) throw new Error("offline");
    const data = await res.json();
    bridgeOnline = true;
    extensionConnected = Boolean(data.chrome?.connected);
    isPaused = Boolean(data.chrome?.paused);
    currentTabs = Array.isArray(data.chrome?.tabs) ? data.chrome.tabs : [];
    actionLogs = Array.isArray(data.chrome?.actions) ? data.chrome.actions : [];
    activeAgentTab = data.chrome?.activeAgentTab ?? null;
    if (data.mcpUrl) inputMcpUrl.value = data.mcpUrl;
    if (data.chrome?.permissions) applyPermissions(data.chrome.permissions);
    updateStatus();
    renderTabs();
    renderActions();
  } catch {
    bridgeOnline = false;
    updateStatus();
  }
}

function connectWs(): void {
  if (ws) {
    try {
      ws.close();
    } catch {
      // ignore
    }
    ws = null;
  }
  const wsUrl = bridgeHttpUrl.replace(/^http/, "ws").replace(/\/$/, "") + "/ws/panel";
  try {
    const socket = new WebSocket(wsUrl);
    ws = socket;
    socket.onopen = () => {
      bridgeOnline = true;
      void fetchStatus();
    };
    socket.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as PanelStreamEvent;
        if (msg.type === "status") {
          bridgeOnline = true;
          extensionConnected = msg.extensionConnected;
          isPaused = msg.paused;
          currentTabs = msg.tabs;
          activeAgentTab = msg.activeAgentTab ?? null;
          inputMcpUrl.value = msg.mcpUrl;
          updateStatus();
          renderTabs();
        } else if (msg.type === "action_log") {
          const idx = actionLogs.findIndex((x) => x.id === msg.entry.id);
          if (idx >= 0) actionLogs[idx] = msg.entry;
          else actionLogs.unshift(msg.entry);
          renderActions();
        } else if (msg.type === "permissions_updated") {
          applyPermissions(msg.config);
        }
      } catch {
        // ignore
      }
    };
    socket.onclose = () => {
      bridgeOnline = false;
      updateStatus();
      setTimeout(connectWs, 2500);
    };
  } catch {
    setTimeout(connectWs, 2500);
  }
}

// Tabs
document.querySelectorAll<HTMLButtonElement>(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    const tab = btn.dataset.tab;
    document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b === btn));
    document.getElementById("view-activity")!.classList.toggle("active", tab === "activity");
    document.getElementById("view-permissions")!.classList.toggle("active", tab === "permissions");
  });
});

btnPause.addEventListener("click", async () => {
  try {
    const res = await fetch(`${bridgeHttpUrl}/api/pause`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paused: !isPaused }),
    });
    if (res.ok) {
      const cfg = (await res.json()) as PermissionConfig;
      applyPermissions(cfg);
      void chrome.runtime.sendMessage({ type: "jarvis_set_paused", paused: cfg.paused });
    }
  } catch {
    // ignore
  }
});

btnOpenPanel.addEventListener("click", () => {
  void chrome.tabs.create({ url: bridgeHttpUrl });
});

btnJumpTab.addEventListener("click", () => {
  if (activeAgentTab?.tabId) {
    void chrome.tabs.update(activeAgentTab.tabId, { active: true });
  }
});

btnSaveBridge.addEventListener("click", async () => {
  const next = inputBridgeUrl.value.trim().replace(/\/$/, "") || DEFAULT_HTTP_URL;
  bridgeHttpUrl = next;
  inputMcpUrl.value = `${next}/mcp`;
  await chrome.storage.local.set({ [STORAGE_BRIDGE_URL_KEY]: next });
  await chrome.runtime.sendMessage({ type: "jarvis_reconnect_bridge", bridgeHttpUrl: next });
  connectWs();
});

btnCopyMcp.addEventListener("click", async () => {
  await navigator.clipboard.writeText(inputMcpUrl.value);
  btnCopyMcp.textContent = "Copiado!";
  setTimeout(() => {
    btnCopyMcp.textContent = "Copiar";
  }, 1500);
});

btnSavePerms.addEventListener("click", async () => {
  const payload: Partial<PermissionConfig> = {
    mode: selectMode.value === "allowlist_only" ? "allowlist_only" : "allow_all",
    allowJsEval: checkJs.checked,
    allowlist: taAllow.value.split("\n").map((s) => s.trim()).filter(Boolean),
    denylist: taDeny.value.split("\n").map((s) => s.trim()).filter(Boolean),
  };
  const res = await fetch(`${bridgeHttpUrl}/api/permissions`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (res.ok) {
    savedMsg.textContent = "Salvo ✓";
    setTimeout(() => {
      savedMsg.textContent = "";
    }, 2000);
  }
});

async function init(): Promise<void> {
  const stored = await chrome.storage.local.get([STORAGE_BRIDGE_URL_KEY]);
  if (typeof stored[STORAGE_BRIDGE_URL_KEY] === "string" && stored[STORAGE_BRIDGE_URL_KEY]) {
    bridgeHttpUrl = stored[STORAGE_BRIDGE_URL_KEY];
  }
  inputBridgeUrl.value = bridgeHttpUrl;
  inputMcpUrl.value = `${bridgeHttpUrl}/mcp`;
  await fetchStatus();
  connectWs();
}

void init();
