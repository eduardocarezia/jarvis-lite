// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import {
  DEFAULT_BRIDGE_HOST,
  DEFAULT_BRIDGE_PORT,
  type ActionLogEntry,
  type ActiveAgentTabInfo,
  type BridgeToExtensionMessage,
  type HarnessBridgeDescriptor,
  type HarnessRunRecord,
  type PanelStreamEvent,
  type PermissionConfig,
  type TabInfo,
} from "@jarvis-lite/shared";

interface BridgeMetaView {
  badge?: string;
  statusLabel?: string;
  executionMode?: string;
  headlessReady?: boolean;
}

const STORAGE_BRIDGE_URL_KEY = "jarvisBridgeUrl";
const STORAGE_TOKEN_KEY = "jarvisGatewayToken";
const STORAGE_BRIDGE_ID_KEY = "jarvisPreferredHarnessId";
const DEFAULT_HTTP_URL = `http://${DEFAULT_BRIDGE_HOST}:${DEFAULT_BRIDGE_PORT}`;

let bridgeHttpUrl = DEFAULT_HTTP_URL;
let gatewayToken = "";
let ws: WebSocket | null = null;
let bridgeOnline = false;
let extensionConnected = false;
let isPaused = false;
let currentTabs: TabInfo[] = [];
let actionLogs: ActionLogEntry[] = [];
let activeAgentTab: ActiveAgentTabInfo | null = null;
let bridges: HarnessBridgeDescriptor[] = [];
let activeRunId: string | null = null;
let bridgeCreatorPrompt = "";

const statusDot = document.getElementById("status-dot")!;
const statusText = document.getElementById("status-text")!;
const offlineBanner = document.getElementById("offline-banner")!;
const btnPause = document.getElementById("btn-pause") as HTMLButtonElement;
const pauseLabel = document.getElementById("pause-label")!;
const agentBar = document.getElementById("agent-bar")!;
const agentTitle = document.getElementById("agent-title")!;
const agentAction = document.getElementById("agent-action")!;
const btnJumpTab = document.getElementById("btn-jump-tab") as HTMLButtonElement;
const btnPanicStop = document.getElementById("btn-panic-stop") as HTMLButtonElement;
const activityCount = document.getElementById("activity-count")!;
const tabsCount = document.getElementById("tabs-count")!;
const tabsList = document.getElementById("tabs-list")!;
const actionsList = document.getElementById("actions-list")!;
const btnOpenPanel = document.getElementById("btn-open-panel") as HTMLButtonElement;

// Harness Sidebar elements
const selectBridge = document.getElementById("select-bridge") as HTMLSelectElement;
const bridgeHint = document.getElementById("bridge-hint")!;
const btnRefreshBridges = document.getElementById("btn-refresh-bridges") as HTMLButtonElement;
const taDemand = document.getElementById("ta-demand") as HTMLTextAreaElement;
const checkTabCtx = document.getElementById("check-tab-ctx") as HTMLInputElement;
const btnSendDemand = document.getElementById("btn-send-demand") as HTMLButtonElement;
const btnCancelDemand = document.getElementById("btn-cancel-demand") as HTMLButtonElement;
const runStatusPill = document.getElementById("run-status-pill")!;
const harnessOutput = document.getElementById("harness-output")!;
const btnCopyBridgePrompt = document.getElementById("btn-copy-bridge-prompt") as HTMLButtonElement;
const bridgeCopyMsg = document.getElementById("bridge-copy-msg")!;

// Protection elements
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

function bridgeMeta(b: HarnessBridgeDescriptor): BridgeMetaView {
  return b as unknown as BridgeMetaView;
}

function authHeaders(withJson = false): Record<string, string> {
  const h: Record<string, string> = {};
  if (gatewayToken) h.Authorization = `Bearer ${gatewayToken}`;
  if (withJson) h["Content-Type"] = "application/json";
  return h;
}

async function loadBundledGatewayConfig(): Promise<{ port?: number; token?: string }> {
  try {
    const res = await fetch(chrome.runtime.getURL("gateway-config.json"));
    if (!res.ok) return {};
    return (await res.json()) as { port?: number; token?: string };
  } catch {
    return {};
  }
}

function updateStatus(): void {
  offlineBanner.classList.toggle("hidden", bridgeOnline);
  statusDot.classList.remove("connected", "paused", "offline");

  if (!bridgeOnline) {
    statusDot.classList.add("offline");
    statusText.textContent = "Offline";
  } else if (isPaused) {
    statusDot.classList.add("paused");
    statusText.textContent = "Pausado";
  } else if (extensionConnected) {
    statusDot.classList.add("connected");
    statusText.textContent = "Conectado";
  } else {
    statusDot.classList.add("paused");
    statusText.textContent = "Conectando...";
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

function renderBridges(): void {
  const prev = selectBridge.value;
  if (bridges.length === 0) {
    selectBridge.innerHTML = `<option value="">Nenhum assistente encontrado</option>`;
    bridgeHint.textContent = "Abra o aplicativo Jarvis para carregar seus assistentes locais.";
    return;
  }

  const ready = bridges.filter((b) => b.available);
  const unavailable = bridges.filter((b) => !b.available);
  const ordered = [...ready, ...unavailable];

  selectBridge.innerHTML = ordered
    .map((b) => {
      const meta = bridgeMeta(b);
      if (b.available) {
        const suffix = meta.executionMode === "app" ? " (abre o app)" : "";
        return `<option value="${esc(b.id)}">${esc(b.name)}${suffix}</option>`;
      }
      return `<option value="${esc(b.id)}">${esc(b.name)} (não instalado)</option>`;
    })
    .join("");

  if (prev && ordered.some((b) => b.id === prev)) {
    selectBridge.value = prev;
  } else if (ready.length > 0) {
    const preferred =
      ready.find((b) => b.id === "antigravity-app" && bridgeMeta(b).headlessReady !== false) ??
      ready.find((b) => b.id === "antigravity-app") ??
      ready[0];
    if (preferred) selectBridge.value = preferred.id;
  } else if (ordered[0]) {
    selectBridge.value = ordered[0].id;
  }
  updateBridgeHint();
}

function updateBridgeHint(): void {
  const sel = bridges.find((b) => b.id === selectBridge.value);
  if (!sel) {
    bridgeHint.textContent = "";
    return;
  }
  const meta = bridgeMeta(sel);
  if (sel.available) {
    const suffix = meta.badge ? ` · ${meta.badge}` : "";
    bridgeHint.textContent = `${sel.description}${suffix}`;
  } else {
    bridgeHint.textContent =
      meta.statusLabel === "Não instalado"
        ? `${sel.name} não foi detectado neste computador. Escolha outro assistente pronto acima.`
        : `Assistente '${sel.name}' não detectado. Escolha outro pronto acima ou conecte sua IA abaixo.`;
  }
}

function setRunningUi(running: boolean, statusLabel?: string): void {
  btnSendDemand.disabled = running;
  btnCancelDemand.classList.toggle("hidden", !running);
  if (statusLabel) {
    runStatusPill.textContent = statusLabel;
    runStatusPill.classList.remove("hidden");
  } else if (!running) {
    runStatusPill.classList.add("hidden");
  }
}

function renderTabs(): void {
  tabsCount.textContent = String(currentTabs.length);
  if (currentTabs.length === 0) {
    tabsList.innerHTML = `<div class="empty">Nenhuma aba detectada.</div>`;
    return;
  }
  tabsList.innerHTML = currentTabs
    .slice(0, 14)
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
        <div class="item-sub">${esc(a.action)} · ${a.status}${a.durationMs ? ` (${a.durationMs}ms)` : ""}</div>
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
    const res = await fetch(`${bridgeHttpUrl}/api/status`, { headers: authHeaders() });
    if (!res.ok) throw new Error("offline");
    const data = await res.json();
    bridgeOnline = true;
    extensionConnected = Boolean(data.chrome?.connected);
    isPaused = Boolean(data.chrome?.paused);
    currentTabs = Array.isArray(data.chrome?.tabs) ? data.chrome.tabs : [];
    actionLogs = Array.isArray(data.chrome?.actions) ? data.chrome.actions : [];
    activeAgentTab = data.chrome?.activeAgentTab ?? null;
    bridges = Array.isArray(data.harnessBridges) ? data.harnessBridges : [];
    bridgeCreatorPrompt = typeof data.bridgeCreatorPrompt === "string" ? data.bridgeCreatorPrompt : "";
    if (data.mcpUrl) inputMcpUrl.value = data.mcpUrl;
    if (data.chrome?.permissions) applyPermissions(data.chrome.permissions);
    updateStatus();
    renderBridges();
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
  const base = bridgeHttpUrl.replace(/^http/, "ws").replace(/\/$/, "") + "/ws/panel";
  const wsUrl = gatewayToken ? `${base}?token=${encodeURIComponent(gatewayToken)}` : base;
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
        } else if (msg.type === "harness_updated") {
          bridges = msg.bridges;
          renderBridges();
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

// Live streaming events relayed from service-worker
chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== "jarvis_harness_event" || !message.event) return;
  const ev = message.event as BridgeToExtensionMessage;
  if (ev.type === "harness_bridges") {
    bridges = ev.bridges;
    renderBridges();
  } else if (ev.type === "harness_started") {
    activeRunId = ev.run.runId;
    harnessOutput.textContent = `▶ Enviado para ${ev.run.bridgeName}...\n\n`;
    setRunningUi(true, "Executando");
  } else if (ev.type === "harness_chunk") {
    if (!activeRunId || ev.runId === activeRunId) {
      harnessOutput.textContent += ev.chunk;
      harnessOutput.scrollTop = harnessOutput.scrollHeight;
    }
  } else if (ev.type === "harness_done") {
    const run: HarnessRunRecord = ev.run;
    if (!activeRunId || run.runId === activeRunId) {
      activeRunId = null;
      if (run.error) {
        harnessOutput.textContent += `\n\n[Erro] ${run.friendlyError || run.error}`;
      } else if (!harnessOutput.textContent?.trim() && run.output) {
        harnessOutput.textContent = run.output;
      }
      setRunningUi(false, run.status === "done" ? "Concluído" : run.status === "cancelled" ? "Parado" : "Erro");
    }
  }
});

// Tabs
document.querySelectorAll<HTMLButtonElement>(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    const tab = btn.dataset.tab;
    document.querySelectorAll(".tab").forEach((b) => {
      const active = b === btn;
      b.classList.toggle("active", active);
      b.setAttribute("aria-selected", active ? "true" : "false");
    });
    document.getElementById("view-harness")!.classList.toggle("active", tab === "harness");
    document.getElementById("view-activity")!.classList.toggle("active", tab === "activity");
    document.getElementById("view-permissions")!.classList.toggle("active", tab === "permissions");
  });
});

selectBridge.addEventListener("change", () => {
  updateBridgeHint();
  void chrome.storage.local.set({ [STORAGE_BRIDGE_ID_KEY]: selectBridge.value });
});

btnRefreshBridges.addEventListener("click", () => {
  void fetchStatus();
  void chrome.runtime.sendMessage({ type: "jarvis_sidebar_list_bridges" });
});

btnSendDemand.addEventListener("click", async () => {
  const prompt = taDemand.value.trim();
  const bridgeId = selectBridge.value;
  if (!prompt || !bridgeId) return;

  setRunningUi(true, "Iniciando...");
  harnessOutput.textContent = "▶ Preparando contexto e enviando demanda...\n";

  let tabContext: { tabId?: number; url?: string; title?: string; textExcerpt?: string } | undefined;
  if (checkTabCtx.checked) {
    try {
      const ctxRes = await chrome.runtime.sendMessage({ type: "jarvis_get_active_tab_context" });
      if (ctxRes?.ok) {
        tabContext = {
          tabId: ctxRes.tabId,
          url: ctxRes.url,
          title: ctxRes.title,
          textExcerpt: ctxRes.textExcerpt,
        };
      }
    } catch {
      // continue without context
    }
  }

  void chrome.runtime.sendMessage({
    type: "jarvis_sidebar_run_harness",
    requestId: String(Date.now()),
    bridgeId,
    prompt,
    includeTabContext: checkTabCtx.checked,
    tabContext,
  });
});

btnCancelDemand.addEventListener("click", () => {
  if (activeRunId) {
    void chrome.runtime.sendMessage({ type: "jarvis_sidebar_cancel_harness", runId: activeRunId });
  }
});

btnCopyBridgePrompt.addEventListener("click", async () => {
  const text =
    bridgeCreatorPrompt ||
    "Leia o arquivo HARNESS-BRIDGE-PROTOCOL.md dentro da pasta bridges do Jarvis e crie um bridge para o meu harness atual.";
  await navigator.clipboard.writeText(text);
  bridgeCopyMsg.textContent = "Prompt copiado! Cole na sua IA para criar a conexão.";
  setTimeout(() => {
    bridgeCopyMsg.textContent = "";
  }, 3500);
});

btnPause.addEventListener("click", async () => {
  try {
    const res = await fetch(`${bridgeHttpUrl}/api/pause`, {
      method: "POST",
      headers: authHeaders(true),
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

btnPanicStop.addEventListener("click", async () => {
  try {
    await fetch(`${bridgeHttpUrl}/api/panic`, {
      method: "POST",
      headers: authHeaders(true),
      body: JSON.stringify({}),
    });
    void fetchStatus();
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
  await chrome.runtime.sendMessage({ type: "jarvis_reconnect_bridge", bridgeHttpUrl: next, token: gatewayToken });
  connectWs();
});

btnCopyMcp.addEventListener("click", async () => {
  await navigator.clipboard.writeText(inputMcpUrl.value);
  btnCopyMcp.textContent = "Copiado";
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
    headers: authHeaders(true),
    body: JSON.stringify(payload),
  });
  if (res.ok) {
    savedMsg.textContent = "Salvo";
    setTimeout(() => {
      savedMsg.textContent = "";
    }, 2000);
  }
});

async function init(): Promise<void> {
  const bundled = await loadBundledGatewayConfig();
  const stored = await chrome.storage.local.get([
    STORAGE_BRIDGE_URL_KEY,
    STORAGE_TOKEN_KEY,
    STORAGE_BRIDGE_ID_KEY,
    "jarvisLiteBridgeUrl",
  ]);
  const savedUrl =
    (typeof stored[STORAGE_BRIDGE_URL_KEY] === "string" && stored[STORAGE_BRIDGE_URL_KEY]) ||
    (typeof stored.jarvisLiteBridgeUrl === "string" && stored.jarvisLiteBridgeUrl);
  if (savedUrl) {
    bridgeHttpUrl = savedUrl;
  } else if (bundled.port) {
    bridgeHttpUrl = `http://${DEFAULT_BRIDGE_HOST}:${bundled.port}`;
  }
  if (bundled.token) {
    gatewayToken = bundled.token;
  } else if (typeof stored[STORAGE_TOKEN_KEY] === "string") {
    gatewayToken = stored[STORAGE_TOKEN_KEY];
  }

  inputBridgeUrl.value = bridgeHttpUrl;
  inputMcpUrl.value = `${bridgeHttpUrl}/mcp`;
  await fetchStatus();
  if (typeof stored[STORAGE_BRIDGE_ID_KEY] === "string" && stored[STORAGE_BRIDGE_ID_KEY]) {
    if (bridges.some((b) => b.id === stored[STORAGE_BRIDGE_ID_KEY])) {
      selectBridge.value = stored[STORAGE_BRIDGE_ID_KEY];
      updateBridgeHint();
    }
  }
  connectWs();
}

void init();
