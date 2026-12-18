// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import {
  DEFAULT_BRIDGE_HOST,
  DEFAULT_BRIDGE_PORT,
  type BridgeToExtensionMessage,
  type ChromePipFramePayload,
  type ExtensionToBridgeMessage,
} from "@jarvis-lite/shared";
import { CdpDebuggerManager } from "./cdp-debugger.js";
import { MediaSniffer } from "./media-sniffer.js";
import { TabController } from "./tab-controller.js";

const KEEPALIVE_ALARM = "jarvis_keepalive";
const STORAGE_BRIDGE_URL_KEY = "jarvisBridgeUrl";
const STORAGE_TOKEN_KEY = "jarvisGatewayToken";
const DEFAULT_HTTP_URL = `http://${DEFAULT_BRIDGE_HOST}:${DEFAULT_BRIDGE_PORT}`;

let latestPipFrame: ChromePipFramePayload | null = null;
const cdp = new CdpDebuggerManager();
const mediaSniffer = new MediaSniffer();
const controller = new TabController(cdp, mediaSniffer, (frame) => {
  latestPipFrame = frame;
  sendToBridge({ type: "chrome_pip_frame", ...frame });
  void chrome.runtime.sendMessage({ type: "jarvis_chrome_pip_frame", frame }).catch(() => {});
});

let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let isPaused = false;
let currentBridgeHttpUrl = DEFAULT_HTTP_URL;
let currentGatewayToken = "";

function toWsUrl(httpUrl: string, token: string): string {
  const base = httpUrl.replace(/^http/, "ws").replace(/\/$/, "") + "/ws/extension";
  return token ? `${base}?token=${encodeURIComponent(token)}` : base;
}

function updateBadge(state: "connected" | "paused" | "offline"): void {
  if (state === "connected") {
    void chrome.action.setBadgeText({ text: "ON" });
    void chrome.action.setBadgeBackgroundColor({ color: "#4ADE80" });
    void chrome.action.setBadgeTextColor?.({ color: "#070B0E" });
  } else if (state === "paused") {
    void chrome.action.setBadgeText({ text: "II" });
    void chrome.action.setBadgeBackgroundColor({ color: "#FBBF24" });
    void chrome.action.setBadgeTextColor?.({ color: "#070B0E" });
  } else {
    void chrome.action.setBadgeText({ text: "" });
  }
}

function sendToBridge(msg: ExtensionToBridgeMessage): void {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

async function broadcastTabs(): Promise<void> {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    const tabs = await controller.listTabs();
    sendToBridge({ type: "tabs_updated", tabs });
  } catch {
    // ignore
  }
}

function scheduleReconnect(): void {
  if (reconnectTimer) return;
  const delay = Math.min(10_000, 1000 * Math.pow(1.4, reconnectAttempt));
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectBridge();
  }, delay);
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

async function loadConfig(): Promise<void> {
  const bundled = await loadBundledGatewayConfig();
  const stored = await chrome.storage.local.get([STORAGE_BRIDGE_URL_KEY, STORAGE_TOKEN_KEY, "jarvisLiteBridgeUrl"]);

  const storedUrl =
    (typeof stored[STORAGE_BRIDGE_URL_KEY] === "string" && stored[STORAGE_BRIDGE_URL_KEY]) ||
    (typeof stored.jarvisLiteBridgeUrl === "string" && stored.jarvisLiteBridgeUrl);

  if (storedUrl) {
    currentBridgeHttpUrl = storedUrl;
  } else if (bundled.port) {
    currentBridgeHttpUrl = `http://${DEFAULT_BRIDGE_HOST}:${bundled.port}`;
  }

  if (bundled.token) {
    currentGatewayToken = bundled.token;
    await chrome.storage.local.set({ [STORAGE_TOKEN_KEY]: bundled.token });
  } else if (typeof stored[STORAGE_TOKEN_KEY] === "string" && stored[STORAGE_TOKEN_KEY]) {
    currentGatewayToken = stored[STORAGE_TOKEN_KEY];
  }
}

async function connectBridge(): Promise<void> {
  await loadConfig();

  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  try {
    const socket = new WebSocket(toWsUrl(currentBridgeHttpUrl, currentGatewayToken));
    ws = socket;

    socket.onopen = async () => {
      reconnectAttempt = 0;
      updateBadge(isPaused ? "paused" : "connected");
      const tabs = await controller.listTabs();
      sendToBridge({
        type: "extension_hello",
        version: chrome.runtime.getManifest().version,
        tabs,
        paused: isPaused,
      });
    };

    socket.onmessage = async (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as BridgeToExtensionMessage;
        if (msg.type === "ping") {
          sendToBridge({ type: "pong", ts: Date.now() });
          return;
        }
        if (msg.type === "paused_state") {
          isPaused = Boolean(msg.paused);
          updateBadge(isPaused ? "paused" : "connected");
          return;
        }
        if (
          msg.type === "harness_bridges" ||
          msg.type === "harness_started" ||
          msg.type === "harness_chunk" ||
          msg.type === "harness_done"
        ) {
          void chrome.runtime.sendMessage({ type: "jarvis_harness_event", event: msg }).catch(() => {});
          return;
        }
        if (msg.type === "rpc_request") {
          try {
            const result = await controller.execute(msg.action, msg.params);
            sendToBridge({
              type: "rpc_response",
              id: msg.id,
              ok: true,
              result,
            });
          } catch (err) {
            sendToBridge({
              type: "rpc_response",
              id: msg.id,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      } catch {
        // ignore malformed frames
      }
    };

    socket.onclose = () => {
      if (ws === socket) ws = null;
      updateBadge("offline");
      scheduleReconnect();
    };

    socket.onerror = () => {
      try {
        socket.close();
      } catch {
        // ignore
      }
    };
  } catch {
    updateBadge("offline");
    scheduleReconnect();
  }
}

void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      void connectBridge();
    } else {
      sendToBridge({ type: "pong", ts: Date.now() });
    }
  }
});

let tabSyncTimer: ReturnType<typeof setTimeout> | null = null;
const triggerTabSync = () => {
  if (tabSyncTimer) clearTimeout(tabSyncTimer);
  tabSyncTimer = setTimeout(() => {
    tabSyncTimer = null;
    void broadcastTabs();
  }, 200);
};

chrome.tabs.onActivated.addListener(triggerTabSync);
chrome.tabs.onCreated.addListener(triggerTabSync);
chrome.tabs.onRemoved.addListener((tabId) => {
  if (latestPipFrame?.tabId === tabId) {
    latestPipFrame = null;
  }
  triggerTabSync();
});
chrome.tabs.onUpdated.addListener((_, changeInfo) => {
  if (
    changeInfo.status === "complete" ||
    changeInfo.title ||
    changeInfo.url ||
    changeInfo.groupId !== undefined
  ) {
    triggerTabSync();
  }
});
chrome.tabGroups?.onRemoved?.addListener(triggerTabSync);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "agy_user_takeover" || message?.type === "jarvis_user_takeover") {
    isPaused = true;
    updateBadge("paused");
    if (message.panicAll) {
      void controller.execute("close_managed_tabs", { force: true, reason: "user_panic" }).catch(() => {});
    }
    sendToBridge({
      type: "agent_paused",
      paused: true,
      panicAll: Boolean(message.panicAll),
      tabId: sender.tab?.id,
      reason: "Usuário clicou em Parar na aba do Chrome.",
    });
    sendResponse({ ok: true });
    return true;
  }

  if (message?.type === "jarvis_set_paused") {
    isPaused = Boolean(message.paused);
    updateBadge(ws && ws.readyState === WebSocket.OPEN ? (isPaused ? "paused" : "connected") : "offline");
    sendResponse({ ok: true });
    return true;
  }

  if (message?.type === "jarvis_sidebar_list_bridges") {
    sendToBridge({ type: "sidebar_list_bridges" });
    sendResponse({ ok: true });
    return true;
  }

  if (message?.type === "jarvis_sidebar_run_harness") {
    sendToBridge({
      type: "sidebar_run_harness",
      requestId: String(message.requestId || Date.now()),
      bridgeId: String(message.bridgeId || ""),
      prompt: String(message.prompt || ""),
      includeTabContext: Boolean(message.includeTabContext),
      tabContext: message.tabContext,
    });
    sendResponse({ ok: true });
    return true;
  }

  if (message?.type === "jarvis_sidebar_cancel_harness") {
    sendToBridge({ type: "sidebar_cancel_harness", runId: String(message.runId || "") });
    sendResponse({ ok: true });
    return true;
  }

  if (message?.type === "jarvis_get_latest_pip_frame") {
    sendResponse({ ok: true, frame: latestPipFrame });
    return true;
  }

  if (message?.type === "jarvis_close_tab" && typeof message.tabId === "number") {
    void (async () => {
      try {
        const res = await controller.execute("close_tab", { tabId: message.tabId });
        if (latestPipFrame?.tabId === message.tabId) latestPipFrame = null;
        await broadcastTabs();
        sendResponse({ ok: true, result: res });
      } catch (err) {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
    return true;
  }

  if (message?.type === "jarvis_close_all_managed_tabs") {
    void (async () => {
      try {
        const res = await controller.execute("close_managed_tabs", {
          force: true,
          includeKeepOpen: true,
          reason: "sidepanel_close_all",
        });
        latestPipFrame = null;
        await broadcastTabs();
        sendResponse({ ok: true, result: res });
      } catch (err) {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
    return true;
  }

  if (message?.type === "jarvis_get_active_tab_context") {
    void (async () => {
      try {
        const tab = await controller.resolveTab(undefined, { preferManagedHeadless: false });
        let textExcerpt = "";
        if (tab.id && tab.url && /^https?:\/\//i.test(tab.url)) {
          try {
            const snap = (await controller.execute("read_page", { tabId: tab.id, maxElements: 10 })) as {
              text?: string;
            };
            textExcerpt = (snap?.text || "").slice(0, 4000);
          } catch {
            // ignore non-scriptable pages
          }
        }
        sendResponse({ ok: true, tabId: tab.id, url: tab.url || "", title: tab.title || "", textExcerpt });
      } catch (err) {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
    return true;
  }

  if (message?.type === "jarvis_reconnect_bridge") {
    if (typeof message.bridgeHttpUrl === "string" && message.bridgeHttpUrl) {
      currentBridgeHttpUrl = message.bridgeHttpUrl;
      void chrome.storage.local.set({ [STORAGE_BRIDGE_URL_KEY]: currentBridgeHttpUrl });
    }
    if (typeof message.token === "string" && message.token) {
      currentGatewayToken = message.token;
      void chrome.storage.local.set({ [STORAGE_TOKEN_KEY]: currentGatewayToken });
    }
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
      ws = null;
    }
    reconnectAttempt = 0;
    void connectBridge();
    sendResponse({ ok: true });
    return true;
  }

  return false;
});

void connectBridge();
