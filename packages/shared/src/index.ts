// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

export const JARVIS_LITE_VERSION = "1.0.0";
export const DEFAULT_BRIDGE_HOST = "127.0.0.1";
export const DEFAULT_BRIDGE_PORT = 47830;
export const DEFAULT_WHATSAPP_PORT = 47831;
export const BRIDGE_PROTOCOL_VERSION = 1;
export const WHATSAPP_AUTH_HEADER = "X-Jarvis-Lite-Token";

// ---- Chrome Types ----

export interface TabInfo {
  id: number;
  windowId: number;
  title: string;
  url: string;
  active: boolean;
  favIconUrl?: string;
  status?: string;
}

export interface InteractiveElement {
  ref: string;
  tag: string;
  role?: string;
  type?: string;
  text: string;
  ariaLabel?: string;
  placeholder?: string;
  name?: string;
  href?: string;
  value?: string;
  disabled?: boolean;
  checked?: boolean;
  rect: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
}

export interface PageSnapshot {
  tabId: number;
  url: string;
  title: string;
  viewport: {
    width: number;
    height: number;
    scrollX: number;
    scrollY: number;
    scrollHeight: number;
  };
  text: string;
  elements: InteractiveElement[];
}

export interface ConsoleLogEntry {
  timestamp: number;
  level: string;
  text: string;
  url?: string;
  lineNumber?: number;
}

export interface NetworkRequestEntry {
  timestamp: number;
  requestId: string;
  method: string;
  url: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  failed?: boolean;
  errorText?: string;
}

export type MediaKind = "direct" | "hls" | "dash" | "blob";

export interface MediaItem {
  id: string;
  tabId: number;
  url: string;
  kind: MediaKind;
  trackType?: "video" | "audio" | "muxed";
  source: "network" | "dom";
  mimeType?: string;
  sizeBytes?: number;
  referer?: string;
  pageTitle?: string;
  drmProtected?: boolean;
  timestamp: number;
}

export type ChromeActionName =
  | "list_tabs"
  | "get_active_tab"
  | "new_tab"
  | "close_tab"
  | "switch_tab"
  | "navigate"
  | "go_back"
  | "go_forward"
  | "reload"
  | "read_page"
  | "click"
  | "type"
  | "press_key"
  | "hover"
  | "scroll"
  | "select_option"
  | "upload_file"
  | "wait_for"
  | "screenshot"
  | "evaluate_js"
  | "get_console_logs"
  | "get_network_requests"
  | "list_media"
  | "download_media"
  | "set_agent_active";

export interface RpcRequest {
  type: "rpc_request";
  id: string;
  action: ChromeActionName;
  params: Record<string, unknown>;
}

export interface RpcResponse {
  type: "rpc_response";
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface ExtensionHelloMessage {
  type: "extension_hello";
  version: string;
  tabs: TabInfo[];
  paused: boolean;
}

export interface ExtensionTabsUpdatedMessage {
  type: "tabs_updated";
  tabs: TabInfo[];
}

export interface ExtensionPausedMessage {
  type: "agent_paused";
  paused: boolean;
  tabId?: number;
  reason?: string;
}

export type ExtensionToBridgeMessage =
  | ExtensionHelloMessage
  | ExtensionTabsUpdatedMessage
  | ExtensionPausedMessage
  | RpcResponse
  | { type: "pong"; ts: number };

export type BridgeToExtensionMessage =
  | RpcRequest
  | { type: "ping"; ts: number }
  | { type: "bridge_ready"; protocolVersion: number; mcpUrl: string };

export type PermissionMode = "allow_all" | "allowlist_only";

export interface PermissionConfig {
  mode: PermissionMode;
  allowlist: string[];
  denylist: string[];
  allowJsEval: boolean;
  paused: boolean;
}

export interface ActionLogEntry {
  id: string;
  timestamp: number;
  action: ChromeActionName;
  tabId?: number;
  summary: string;
  status: "running" | "done" | "error" | "blocked";
  durationMs?: number;
  error?: string;
}

export interface ActiveAgentTabInfo {
  tabId: number;
  title?: string;
  url?: string;
  label: string;
}

// ---- WhatsApp Types ----

export type WhatsAppPairingStatus =
  | "offline"
  | "unpaired"
  | "awaiting_qr"
  | "awaiting_phone_code"
  | "connecting"
  | "paired"
  | "reconnecting"
  | "logged_out"
  | "error";

export interface WhatsAppPairingState {
  status: WhatsAppPairingStatus;
  method?: "qr" | "phone_code";
  qrCodeData?: string;
  qrSvg?: string;
  phonePairingCode?: string;
  phoneNumberMasked?: string;
  jid?: string;
  pushName?: string;
  pairedAt?: string;
  lastConnectedAt?: string;
  error?: string;
}

export interface WhatsAppChat {
  chatJid: string;
  chatName: string;
  phone?: string;
  isGroup: boolean;
  archived: boolean;
  unreadCount: number;
  lastMessageId?: string;
  lastMessageText?: string;
  lastMessageAt?: string;
  updatedAt: string;
}

export interface WhatsAppMessage {
  messageId: string;
  chatJid: string;
  chatName: string;
  isGroup: boolean;
  senderJid: string;
  senderName: string;
  fromMe: boolean;
  kind: string;
  text?: string;
  caption?: string;
  mediaLocalPath?: string;
  mimeType?: string;
  timestamp: string;
}

export interface WhatsAppContact {
  jid: string;
  name: string;
  phone?: string;
  isGroup: boolean;
  updatedAt: string;
}

export interface WhatsAppStats {
  totalChats: number;
  totalMessages: number;
  unreadChats: number;
  historySynced: boolean;
}

export interface WhatsAppStatusSnapshot {
  running: boolean;
  connected: boolean;
  allowSend: boolean;
  pairing: WhatsAppPairingState;
  stats: WhatsAppStats;
  waVersion?: string;
  error?: string;
}

// ---- Unified Jarvis Lite Status & Panel Events ----

export interface McpClientTarget {
  id: "claude_desktop" | "claude_code" | "cursor" | "antigravity" | "windsurf" | "codex";
  name: string;
  transport: "http" | "stdio";
  configPath: string;
  detected: boolean;
  configured: boolean;
}

export interface LiteStatusSnapshot {
  version: string;
  mcpUrl: string;
  stdioCommand: string;
  stdioArgs: string[];
  extensionDir: string;
  chrome: {
    connected: boolean;
    paused: boolean;
    tabCount: number;
    tabs: TabInfo[];
    activeAgentTab: ActiveAgentTabInfo | null;
    permissions: PermissionConfig;
    actions: ActionLogEntry[];
  };
  whatsapp: WhatsAppStatusSnapshot;
  recentChats: WhatsAppChat[];
  mcpClients: McpClientTarget[];
}

export type PanelStreamEvent =
  | { type: "snapshot"; data: LiteStatusSnapshot }
  | {
      type: "status";
      extensionConnected: boolean;
      paused: boolean;
      mcpUrl: string;
      tabs: TabInfo[];
      activeAgentTab?: ActiveAgentTabInfo | null;
    }
  | { type: "action_log"; entry: ActionLogEntry }
  | { type: "permissions_updated"; config: PermissionConfig }
  | { type: "whatsapp_updated"; whatsapp: WhatsAppStatusSnapshot; recentChats?: WhatsAppChat[] };

export interface BridgeHealthResponse {
  ok: boolean;
  version: string;
  extensionConnected: boolean;
  whatsappRunning: boolean;
  whatsappConnected: boolean;
  whatsappAllowSend: boolean;
  paused: boolean;
  tabCount: number;
  mcpUrl: string;
}
