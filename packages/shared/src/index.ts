// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

export const JARVIS_VERSION = "1.3.1";
export const JARVIS_LITE_VERSION = JARVIS_VERSION;
export const JARVIS_PRODUCT_NAME = "Jarvis";
export const DEFAULT_BRIDGE_HOST = "127.0.0.1";
export const DEFAULT_BRIDGE_PORT = 47830;
export const DEFAULT_BRIDGE_PORT_RANGE: readonly [number, number] = [47830, 47839];
export const DEFAULT_WHATSAPP_PORT = 47831;
export const BRIDGE_PROTOCOL_VERSION = 2;
export const WHATSAPP_AUTH_HEADER = "X-Jarvis-Lite-Token";
export const GATEWAY_AUTH_HEADER = "X-Jarvis-Token";

// ---- Chrome Types ----

export interface TabInfo {
  id: number;
  windowId: number;
  title: string;
  url: string;
  active: boolean;
  favIconUrl?: string;
  status?: string;
  groupId?: number;
  managedByJarvis?: boolean;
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
  | "set_agent_active"
  | "ensure_jarvis_group"
  | "ensure_jarvis_window"
  | "close_managed_tabs";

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
  panicAll?: boolean;
}

export interface SidebarRunHarnessMessage {
  type: "sidebar_run_harness";
  requestId: string;
  bridgeId: string;
  prompt: string;
  includeTabContext?: boolean;
  tabContext?: {
    tabId?: number;
    url?: string;
    title?: string;
    textExcerpt?: string;
  };
}

export interface SidebarCancelHarnessMessage {
  type: "sidebar_cancel_harness";
  runId: string;
}

export interface SidebarListBridgesMessage {
  type: "sidebar_list_bridges";
}

export interface ChromePipFramePayload {
  tabId: number;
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
  ts: number;
}

export interface ExtensionChromePipFrameMessage extends ChromePipFramePayload {
  type: "chrome_pip_frame";
}

export type ExtensionToBridgeMessage =
  | ExtensionHelloMessage
  | ExtensionTabsUpdatedMessage
  | ExtensionPausedMessage
  | ExtensionChromePipFrameMessage
  | RpcResponse
  | SidebarRunHarnessMessage
  | SidebarCancelHarnessMessage
  | SidebarListBridgesMessage
  | { type: "pong"; ts: number };

export type BridgeToExtensionMessage =
  | RpcRequest
  | { type: "ping"; ts: number }
  | { type: "bridge_ready"; protocolVersion: number; mcpUrl: string }
  | { type: "paused_state"; paused: boolean }
  | { type: "harness_bridges"; bridges: HarnessBridgeDescriptor[]; activeRuns: HarnessRunRecord[] }
  | { type: "harness_started"; run: HarnessRunRecord }
  | { type: "harness_chunk"; runId: string; stream: "stdout" | "stderr"; chunk: string }
  | { type: "harness_done"; run: HarnessRunRecord };

export type PermissionMode = "allow_all" | "allowlist_only";

export interface PermissionConfig {
  mode: PermissionMode;
  allowlist: string[];
  denylist: string[];
  allowJsEval: boolean;
  allowDesktopControl: boolean;
  paused: boolean;
}

export interface ActionLogEntry {
  id: string;
  timestamp: number;
  source?: "chrome" | "desktop" | "whatsapp" | "harness";
  action: string;
  tabId?: number;
  windowId?: string;
  summary: string;
  status: "running" | "done" | "error" | "blocked" | "awaiting_approval";
  durationMs?: number;
  error?: string;
}

export interface ActiveAgentTabInfo {
  tabId: number;
  title?: string;
  url?: string;
  label: string;
}

// ---- Desktop Control & 5-Layer Off-Focus Types ----

export type DesktopPermissionState = "granted" | "denied" | "not_determined" | "not_required" | "unknown";

export interface DesktopPermissionsSnapshot {
  platform: "darwin" | "win32" | "linux";
  serviceOnline: boolean;
  accessibility: DesktopPermissionState;
  screenRecording: DesktopPermissionState;
  isTranslocated?: boolean;
  appBundlePath?: string;
  isElevatedProcess?: boolean;
  sessionLocked?: boolean;
  ocrEngine: string;
  captureBackend: string;
  checkedAt: string;
}

export type DesktopAppClass = "web_chrome" | "whatsapp" | "native_doc" | "desktop_isolated";

export type DesktopLayerUsed = "protocol" | "accessibility" | "ocr_vision" | "cooperative_foreground";

export interface NormalizedRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesktopWindowInfo {
  windowId: string;
  pid: number;
  appName: string;
  appId: string;
  title: string;
  bounds: NormalizedRect;
  scaleFactor: number;
  isMinimized: boolean;
  isElevated?: boolean;
  managedByJarvis: boolean;
  appClass: DesktopAppClass;
}

export interface DesktopUiNode {
  ref: string;
  role: string;
  name: string;
  value?: string;
  enabled: boolean;
  boundsNorm: NormalizedRect;
  actions: string[];
}

export interface DesktopOcrBlock {
  text: string;
  confidence: number;
  boundsNorm: NormalizedRect;
}

export interface DesktopScreenshotResult {
  windowId: string;
  appName: string;
  title: string;
  width: number;
  height: number;
  captureBoundsPoints: NormalizedRect;
  effectiveScaleX: number;
  effectiveScaleY: number;
  mimeType: "image/jpeg" | "image/webp" | "image/png";
  dataBase64: string;
  ocrBlocks?: DesktopOcrBlock[];
  capturedAt: string;
}

export type DesktopApprovalStatus = "pending" | "approved_once" | "approved_lease" | "denied" | "expired";

export interface DesktopApprovalRequest {
  approvalId: string;
  kind: "layer4_focus" | "taint_step_up" | "file_upload";
  appKey: string;
  appName: string;
  pid?: number;
  windowId?: string;
  actionSummary: string;
  reason: string;
  createdAt: number;
  expiresAt: number;
  status: DesktopApprovalStatus;
}

export interface DesktopAppLease {
  appKey: string;
  appName: string;
  grantedAt: number;
  expiresAt: number;
}

export interface DesktopStatusSnapshot {
  enabled: boolean;
  serviceOnline: boolean;
  active: boolean;
  activeAppName?: string;
  activeWindowTitle?: string;
  activeStepLabel?: string;
  permissions: DesktopPermissionsSnapshot;
  managedWindowCount: number;
  pendingApproval: DesktopApprovalRequest | null;
  activeLeases: DesktopAppLease[];
}

// ---- PiP Live Stream & Virtual Cursor ----

export type PipCursorState = "idle" | "moving" | "click" | "double_click" | "type" | "scroll" | "waiting_approval";

export type PipStreamEvent =
  | {
      type: "pip_status";
      active: boolean;
      paused: boolean;
      state?: "idle" | "active" | "paused";
      source?: "desktop" | "chrome";
      appName?: string;
      windowTitle?: string;
      stepLabel: string;
      pendingApproval: DesktopApprovalRequest | null;
      activeLeases: DesktopAppLease[];
    }
  | {
      type: "pip_frame";
      source: "desktop" | "chrome";
      appName: string;
      windowTitle: string;
      width: number;
      height: number;
      mimeType: "image/jpeg" | "image/webp" | "image/png";
      dataBase64: string;
      stepLabel: string;
      cursorXNorm?: number;
      cursorYNorm?: number;
      click?: boolean;
      tabId?: number;
      ts: number;
    }
  | {
      type: "pip_cursor";
      xNorm: number;
      yNorm: number;
      state: PipCursorState;
      label: string;
      targetRectNorm?: NormalizedRect;
      ts: number;
    };

// ---- Harness Bridges (Chrome Sidebar -> Local AI Harness) ----

export type HarnessExecutionMode = "api" | "cli" | "app" | "unavailable";

export interface HarnessBridgeDescriptor {
  id: string;
  name: string;
  kind: "preset" | "custom";
  badge?: string;
  statusLabel?: string;
  executionMode?: HarnessExecutionMode;
  headlessReady?: boolean;
  appDetected?: boolean;
  cliDetected?: boolean;
  description: string;
  scriptPath: string;
  cliCommand?: string;
  available: boolean;
  platforms: Array<"darwin" | "win32" | "linux">;
}

export type HarnessRunStatus = "running" | "done" | "error" | "cancelled";

export interface HarnessRunRecord {
  runId: string;
  bridgeId: string;
  bridgeName: string;
  prompt: string;
  includeTabContext: boolean;
  tabUrl?: string;
  tabTitle?: string;
  status: HarnessRunStatus;
  output: string;
  startedAt: number;
  finishedAt?: number;
  exitCode?: number | null;
  error?: string;
  friendlyError?: string;
  errorKind?: "billing" | "auth" | "rate_limit" | "connection" | "timeout" | "unknown";
  fallbackFrom?: string;
}

// ---- Session Recording Protocol (FFmpeg Compact Review) ----

export interface RecordingConfig {
  enabled: boolean;
  maxTotalMb: number;
  retentionDays: number;
  maxWidth: number;
  crf: number;
  fps: number;
}

export interface RecordingTimelineEntry {
  tMs: number;
  ts: string;
  source: "desktop" | "chrome" | "whatsapp" | "harness";
  appName?: string;
  action: string;
  summary: string;
  status: "running" | "done" | "error" | "blocked" | "awaiting_approval";
  xNorm?: number;
  yNorm?: number;
  cursorState?: PipCursorState;
  error?: string;
}

export interface RecordingSessionSummary {
  sessionId: string;
  startedAt: string;
  endedAt?: string;
  durationMs: number;
  status: "recording" | "finalizing" | "ready" | "error";
  actionCount: number;
  frameCount: number;
  appsUsed: string[];
  hasVideo: boolean;
  videoUrl?: string;
  videoBytes: number;
  codec: string;
  ffmpegAvailable: boolean;
  dirPath: string;
}

export interface RecordingsSnapshot {
  config: RecordingConfig;
  ffmpegAvailable: boolean;
  activeSessionId: string | null;
  totalBytes: number;
  sessions: RecordingSessionSummary[];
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

// ---- Local Real-Time Speech-to-Text (Ditado Local MIT) ----

export type SttProviderMode = "cloud_deepgram" | "local";

export type SttCloudModelId = "nova-3" | "nova-2";

export type SttEngineId = "qwen" | "canary" | "whisper" | "parakeet";

export type SttModelId =
  | "qwen3-asr-1.7b"
  | "qwen3-asr-0.6b"
  | "canary-1b-v2-int8"
  | "whisper-large-v3-turbo-q5_0"
  | "whisper-small-q5_1"
  | "parakeet-tdt-0.6b-v3-int8";

export type SttTriggerMode = "smart" | "toggle" | "hold";

export type SttPasteMode = "realtime" | "on_stop" | "clipboard_only";

export type SttLifecycleState =
  | "idle"
  | "loading_model"
  | "listening"
  | "transcribing"
  | "downloading"
  | "error";

export interface SttModelDescriptor {
  id: SttModelId;
  engine: SttEngineId;
  name: string;
  description: string;
  sizeMb: number;
  license: string;
  recommendedForPtBr?: boolean;
  downloaded: boolean;
  downloading?: boolean;
  downloadProgress?: number;
  localPath?: string;
}

export interface SttConfig {
  enabled: boolean;
  provider: SttProviderMode;
  cloudModel: SttCloudModelId;
  shortcut: string;
  triggerMode: SttTriggerMode;
  pasteMode: SttPasteMode;
  preserveClipboard: boolean;
  modelId: SttModelId;
  language: string;
  inputDevice?: string;
  customVocabulary: string;
  autoLoadOnStartup: boolean;
}

export interface SttHistoryItem {
  id: string;
  timestamp: number;
  text: string;
  modelId: string;
  durationMs: number;
  pasted: boolean;
}

export interface SttLiveSession {
  sessionId: string;
  state: "listening" | "transcribing";
  committedText: string;
  liveText: string;
  fullText: string;
  level: number;
  durationMs: number;
  startedAt: number;
}

export interface SttStatusSnapshot {
  available: boolean;
  binaryFound: boolean;
  serviceRunning: boolean;
  state: SttLifecycleState;
  loadedModelId: SttModelId | null;
  downloadingModelId: SttModelId | null;
  downloadProgress: number;
  downloadMessage?: string;
  error?: string;
  cloudKeyConfigured: boolean;
  cloudKeySource: "saved" | "env" | "gemini_env" | "none";
  cloudKeyMasked?: string;
  config: SttConfig;
  models: SttModelDescriptor[];
  devices: string[];
  live: SttLiveSession | null;
  history: SttHistoryItem[];
}

// ---- Unified Jarvis Status & Panel Events ----

export type McpClientId =
  | "antigravity"
  | "claude_desktop"
  | "claude_code"
  | "cursor"
  | "windsurf"
  | "codex"
  | "vscode";

export interface McpClientTarget {
  id: McpClientId;
  name: string;
  transport: "http" | "stdio";
  configPath: string;
  detected: boolean;
  configured: boolean;
  liveConnected?: boolean;
  lastSeenAt?: string;
  note?: string;
}

export interface ConnectedMcpClientInfo {
  clientName: string;
  clientVersion?: string;
  lastSeenAt: string;
}

export interface LiteStatusSnapshot {
  version: string;
  productName: string;
  mcpUrl: string;
  stdioCommand: string;
  stdioArgs: string[];
  extensionDir: string;
  bridgesDir: string;
  bridgeProtocolPath: string;
  setupPrompt: string;
  bridgeCreatorPrompt: string;
  chrome: {
    connected: boolean;
    paused: boolean;
    tabCount: number;
    tabs: TabInfo[];
    activeAgentTab: ActiveAgentTabInfo | null;
    permissions: PermissionConfig;
    actions: ActionLogEntry[];
  };
  desktop: DesktopStatusSnapshot;
  whatsapp: WhatsAppStatusSnapshot;
  recentChats: WhatsAppChat[];
  mcpClients: McpClientTarget[];
  connectedMcpClients: ConnectedMcpClientInfo[];
  harnessBridges: HarnessBridgeDescriptor[];
  harnessRuns: HarnessRunRecord[];
  recordings: RecordingsSnapshot;
  stt: SttStatusSnapshot;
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
  | { type: "whatsapp_updated"; whatsapp: WhatsAppStatusSnapshot; recentChats?: WhatsAppChat[] }
  | { type: "desktop_updated"; desktop: DesktopStatusSnapshot }
  | { type: "harness_updated"; bridges: HarnessBridgeDescriptor[]; runs: HarnessRunRecord[] }
  | { type: "harness_chunk"; runId: string; stream: "stdout" | "stderr"; chunk: string }
  | { type: "harness_failover"; fromRunId: string; toRunId: string; fromName: string; toName: string; reason: string }
  | { type: "recordings_updated"; recordings: RecordingsSnapshot }
  | { type: "stt_updated"; stt: SttStatusSnapshot }
  | {
      type: "stt_live";
      live: SttLiveSession | null;
      state: SttLifecycleState;
      provider?: SttProviderMode;
      cloudModel?: SttCloudModelId;
      pasteMode?: SttPasteMode;
    }
  | { type: "mcp_client_connected"; clients: ConnectedMcpClientInfo[] }
  | { type: "chrome_pip_frame"; frame: ChromePipFramePayload };

export interface BridgeHealthResponse {
  ok: boolean;
  app: "jarvis";
  version: string;
  pid: number;
  port: number;
  extensionConnected: boolean;
  desktopServiceOnline: boolean;
  whatsappRunning: boolean;
  whatsappConnected: boolean;
  whatsappAllowSend: boolean;
  paused: boolean;
  tabCount: number;
  mcpUrl: string;
}
