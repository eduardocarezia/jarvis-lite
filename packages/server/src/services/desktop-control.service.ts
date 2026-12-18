// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { WebSocket } from "ws";
import type {
  DesktopAppClass,
  DesktopAppLease,
  DesktopApprovalRequest,
  DesktopOcrBlock,
  DesktopPermissionsSnapshot,
  DesktopScreenshotResult,
  DesktopStatusSnapshot,
  DesktopUiNode,
  DesktopWindowInfo,
  PipCursorState,
  PipStreamEvent,
} from "@jarvis-lite/shared";
import type { PermissionService } from "./permission.service.js";
import type { SessionRecorderService } from "./recording.service.js";
import type { SecurityService } from "./security.service.js";

const APP_LEASE_TTL_MS = 15 * 60 * 1000;
const APPROVAL_TTL_MS = 5 * 60 * 1000;
const INLINE_APPROVAL_WAIT_MS = 10_000;
const MIN_FREE_RAM_FOR_SECOND_INSTANCE_BYTES = 1.2 * 1024 * 1024 * 1024;

interface AppStrategyEntry {
  appKey: string;
  preferredLayer: "accessibility" | "ocr_vision" | "cooperative_foreground";
  updatedAt: string;
}

interface PendingApprovalInternal {
  request: DesktopApprovalRequest;
  payloadToRun: {
    windowId?: string;
    pid?: number;
    action: string;
    ref?: string;
    xNorm?: number;
    yNorm?: number;
    text?: string;
    key?: string;
    modifiers?: string[];
    scrollDeltaY?: number;
  };
  waiters: Array<(decision: DesktopApprovalRequest["status"]) => void>;
}

interface RpcClientResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

function classifyApp(appIdOrName: string): DesktopAppClass {
  const s = appIdOrName.toLowerCase();
  if (s.includes("whatsapp")) return "whatsapp";
  if (
    s.includes("chrome") ||
    s.includes("msedge") ||
    s.includes("edge") ||
    s.includes("brave") ||
    s.includes("arc") ||
    s.includes("safari") ||
    s.includes("firefox")
  ) {
    return "web_chrome";
  }
  if (
    s.includes("finder") ||
    s.includes("explorer") ||
    s.includes("notepad") ||
    s.includes("textedit") ||
    s.includes("notes") ||
    s.includes("excel") ||
    s.includes("word") ||
    s.includes("powerpoint") ||
    s.includes("preview") ||
    s.includes("calc") ||
    s.includes("mail")
  ) {
    return "native_doc";
  }
  return "desktop_isolated";
}

export interface DesktopControlOptions {
  ipcEndpoint: string;
  ipcToken: string;
  strategiesPath: string;
  workspacesDir: string;
  binaryPath?: string | null;
  permissions: PermissionService;
  security: SecurityService;
  recorder?: SessionRecorderService;
  onStatusChange?: (snap: DesktopStatusSnapshot) => void;
}

export class DesktopControlService {
  private readonly ipcEndpoint: string;
  private readonly ipcToken: string;
  private readonly strategiesPath: string;
  private readonly workspacesDir: string;
  private readonly binaryPath: string | null;
  private readonly permissions: PermissionService;
  private readonly security: SecurityService;
  private readonly recorder?: SessionRecorderService;
  private readonly onStatusChange?: (snap: DesktopStatusSnapshot) => void;

  private spawnedChild: ChildProcess | null = null;
  private serviceOnline = false;
  private cachedPermissions: DesktopPermissionsSnapshot;
  private managedPids = new Set<number>();
  private activeWindow: { windowId?: string; pid?: number; appName?: string; title?: string } | null = null;
  private activeStepLabel = "Pronto";
  private isOperating = false;
  private strategies = new Map<string, AppStrategyEntry>();
  private leases = new Map<string, DesktopAppLease>();
  private approvals = new Map<string, PendingApprovalInternal>();

  private pipSockets = new Set<WebSocket>();
  private pipInterval: NodeJS.Timeout | null = null;

  constructor(opts: DesktopControlOptions) {
    this.ipcEndpoint = opts.ipcEndpoint;
    this.ipcToken = opts.ipcToken;
    this.strategiesPath = opts.strategiesPath;
    this.workspacesDir = opts.workspacesDir;
    this.binaryPath = opts.binaryPath ?? this.resolveDefaultBinaryPath();
    this.permissions = opts.permissions;
    this.security = opts.security;
    this.recorder = opts.recorder;
    this.onStatusChange = opts.onStatusChange;
    this.cachedPermissions = {
      platform: process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "linux",
      serviceOnline: false,
      accessibility: process.platform === "win32" ? "not_required" : "unknown",
      screenRecording: process.platform === "win32" ? "not_required" : "unknown",
      ocrEngine: process.platform === "darwin" ? "Apple Vision" : "Windows.Media.Ocr",
      captureBackend: process.platform === "darwin" ? "ScreenCaptureKit" : "PrintWindow",
      checkedAt: new Date().toISOString(),
    };
    this.loadStrategies();
  }

  private resolveDefaultBinaryPath(): string | null {
    const explicit = process.env.JARVIS_DESKTOP_BIN;
    if (explicit && fs.existsSync(explicit)) return explicit;
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidates =
      process.platform === "darwin"
        ? [
            path.resolve(process.cwd(), "services/desktop-service/macos/.build/release/jarvis-desktop-macos"),
            path.resolve(here, "../../../../services/desktop-service/macos/.build/release/jarvis-desktop-macos"),
            path.resolve(here, "../jarvis-desktop-macos"),
            path.resolve(here, "jarvis-desktop-macos"),
          ]
        : process.platform === "win32"
          ? [
              path.resolve(process.cwd(), "services/desktop-service/windows/target/release/jarvis-desktop-windows.exe"),
              path.resolve(here, "../../../../services/desktop-service/windows/target/release/jarvis-desktop-windows.exe"),
              path.resolve(here, "../jarvis-desktop-windows.exe"),
              path.resolve(here, "jarvis-desktop-windows.exe"),
            ]
          : [];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return null;
  }

  private loadStrategies(): void {
    try {
      if (fs.existsSync(this.strategiesPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.strategiesPath, "utf8")) as Record<string, AppStrategyEntry>;
        for (const [k, v] of Object.entries(parsed)) {
          this.strategies.set(k, v);
        }
      }
    } catch {
      // ignore
    }
  }

  private saveStrategies(): void {
    try {
      fs.mkdirSync(path.dirname(this.strategiesPath), { recursive: true });
      const obj = Object.fromEntries(this.strategies.entries());
      fs.writeFileSync(this.strategiesPath, JSON.stringify(obj, null, 2) + "\n", "utf8");
    } catch {
      // ignore
    }
  }

  async start(): Promise<void> {
    // 1. Check if parent Tauri app already spawned desktop-service on the IPC endpoint (GAP-09 macOS TCC!)
    if (await this.probeHealth()) {
      this.serviceOnline = true;
      await this.refreshPermissions().catch(() => {});
      this.notifyStatus();
      return;
    }

    // 2. Fallback: self-spawn when running standalone in CLI / dev mode
    if (!this.binaryPath || !fs.existsSync(this.binaryPath)) {
      this.serviceOnline = false;
      this.notifyStatus();
      return;
    }

    const args =
      process.platform === "win32"
        ? ["--pipe", this.ipcEndpoint, "--token", this.ipcToken]
        : ["--socket", this.ipcEndpoint, "--token", this.ipcToken, "--parent-pid", String(process.pid)];

    const child = spawn(this.binaryPath, args, {
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, JARVIS_DESKTOP_TOKEN: this.ipcToken },
    });
    this.spawnedChild = child;
    child.on("exit", () => {
      if (this.spawnedChild === child) {
        this.spawnedChild = null;
        this.serviceOnline = false;
        this.notifyStatus();
      }
    });

    // Wait up to 3s for IPC readiness
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (await this.probeHealth()) {
        this.serviceOnline = true;
        await this.refreshPermissions().catch(() => {});
        this.notifyStatus();
        return;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  async stop(): Promise<void> {
    this.stopPipLoop();
    if (this.spawnedChild) {
      const proc = this.spawnedChild;
      this.spawnedChild = null;
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    this.serviceOnline = false;
  }

  private async probeHealth(): Promise<boolean> {
    try {
      const res = await this.rpc<{ ok?: boolean }>("health", {}, 1500);
      return Boolean(res?.ok);
    } catch {
      return false;
    }
  }

  private rpc<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = crypto.randomUUID();
      const socket = net.createConnection(this.ipcEndpoint);
      let settled = false;
      let buffer = "";

      const finish = (err: Error | null, val?: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        if (err) reject(err);
        else resolve(val as T);
      };

      const timer = setTimeout(() => {
        finish(new Error(`Timeout IPC no desktop-service (${method}, ${timeoutMs}ms).`));
      }, timeoutMs);

      socket.on("connect", () => {
        const line = JSON.stringify({ id, method, token: this.ipcToken, params }) + "\n";
        socket.write(line);
      });

      socket.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        const nl = buffer.indexOf("\n");
        if (nl < 0) return;
        const raw = buffer.slice(0, nl).trim();
        try {
          const parsed = JSON.parse(raw) as RpcClientResponse;
          if (!parsed.ok) {
            const err = new Error(parsed.error?.message || `Erro no desktop-service (${parsed.error?.code || "ERROR"})`) as Error & {
              code?: string;
            };
            err.code = parsed.error?.code;
            finish(err);
          } else {
            finish(null, parsed.result as T);
          }
        } catch (e) {
          finish(e instanceof Error ? e : new Error(String(e)));
        }
      });

      socket.on("error", (err) => {
        finish(err);
      });
    });
  }

  async refreshPermissions(opts?: {
    promptAccessibility?: boolean;
    promptScreenRecording?: boolean;
    openSettings?: "accessibility" | "screen_recording";
    showDragGuide?: boolean;
    resetKind?: "accessibility" | "screen_recording";
  }): Promise<DesktopPermissionsSnapshot> {
    try {
      const res = await this.rpc<DesktopPermissionsSnapshot>("permissions", opts ?? {}, 6000);
      this.serviceOnline = true;
      this.cachedPermissions = { ...res, serviceOnline: true };
    } catch {
      this.serviceOnline = false;
      this.cachedPermissions = {
        ...this.cachedPermissions,
        serviceOnline: false,
        checkedAt: new Date().toISOString(),
      };
    }
    this.notifyStatus();
    return this.cachedPermissions;
  }

  getStatusSnapshot(): DesktopStatusSnapshot {
    this.pruneExpiredLeasesAndApprovals();
    const pending = [...this.approvals.values()].find((a) => a.request.status === "pending")?.request ?? null;
    return {
      enabled: this.permissions.getConfig().allowDesktopControl,
      serviceOnline: this.serviceOnline,
      active: this.isOperating || pending !== null,
      activeAppName: this.activeWindow?.appName,
      activeWindowTitle: this.activeWindow?.title,
      activeStepLabel: this.activeStepLabel,
      permissions: { ...this.cachedPermissions },
      managedWindowCount: this.managedPids.size,
      pendingApproval: pending ? { ...pending } : null,
      activeLeases: [...this.leases.values()].map((l) => ({ ...l })),
    };
  }

  async listWindows(opts?: { onScreenOnly?: boolean; pid?: number; appName?: string }): Promise<DesktopWindowInfo[]> {
    const raw = await this.rpc<Array<Omit<DesktopWindowInfo, "managedByJarvis" | "appClass">>>(
      "list_windows",
      opts ?? {},
      8000,
    );
    return (raw ?? []).map((w) => ({
      ...w,
      managedByJarvis: this.managedPids.has(w.pid),
      appClass: classifyApp(w.appId || w.appName),
    }));
  }

  /**
   * Smart 4-Class App Launcher (GAP-04):
   * - Respects Hard Denylist (GAP-02)
   * - Guards against OOM on 8 GB machines (< 1.2 GB free RAM)
   * - Supports persistent isolated workspaces ("login 1x") when requested
   */
  async openApp(input: {
    appName?: string;
    bundleId?: string;
    appPath?: string;
    url?: string;
    isolatedWorkspace?: boolean;
    createNewInstance?: boolean;
  }): Promise<{
    ok: boolean;
    appClass: DesktopAppClass;
    pid?: number;
    appName?: string;
    note: string;
    workspaceDir?: string;
  }> {
    this.ensureDesktopEnabled();
    const targetLabel = input.bundleId || input.appName || input.appPath || "";
    if (this.security.isAppHardBlocked(targetLabel)) {
      this.security.audit({
        category: "desktop",
        action: "open_app",
        allowed: false,
        reason: "hard_denylist",
        meta: { target: targetLabel },
      });
      throw new Error(`Aplicativo protegido (${targetLabel}) bloqueado pela política de segurança do Jarvis.`);
    }

    const appClass = classifyApp(targetLabel);
    if (appClass === "whatsapp") {
      return {
        ok: true,
        appClass,
        note: "WhatsApp já está integrado nativamente via whatsapp_* sem abrir interface gráfica.",
      };
    }

    let createNew = Boolean(input.createNewInstance);
    const args: string[] = [];
    let workspaceDir: string | undefined;

    if (input.isolatedWorkspace) {
      if (os.freemem() < MIN_FREE_RAM_FOR_SECOND_INSTANCE_BYTES) {
        throw new Error(
          "Memória livre abaixo de 1,2 GB: o Jarvis bloqueou a 2ª instância isolada para não travar seu computador. Feche abas ou use a janela atual off-focus.",
        );
      }
      const slug = targetLabel.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "app";
      workspaceDir = path.join(this.workspacesDir, slug);
      fs.mkdirSync(workspaceDir, { recursive: true });
      args.push(`--user-data-dir=${workspaceDir}`);
      createNew = true;
    }

    const res = await this.rpc<{ ok: boolean; pid?: number; appName?: string }>(
      "launch_app",
      {
        appName: input.appName,
        bundleId: input.bundleId,
        appPath: input.appPath,
        url: input.url,
        arguments: args.length ? args : undefined,
        createNewInstance: createNew,
        hide: false,
      },
      12_000,
    );

    if (res.pid && res.pid > 0) {
      this.managedPids.add(res.pid);
      this.activeWindow = { pid: res.pid, appName: res.appName || input.appName };
    }

    this.recorder?.recordEvent({
      source: "desktop",
      appName: res.appName || input.appName,
      action: "open_app",
      summary: `Abrir ${res.appName || targetLabel} em segundo plano`,
      status: "done",
    });
    this.notifyStatus();

    return {
      ok: true,
      appClass,
      pid: res.pid,
      appName: res.appName || input.appName,
      workspaceDir,
      note:
        appClass === "web_chrome"
          ? "Para sites onde você já está logado, prefira as tools chrome_* (Extensão MV3 em grupo de guias em segundo plano)."
          : "Aplicativo iniciado em segundo plano sem roubar foco.",
    };
  }

  async readUiTree(opts: { windowId?: string; pid?: number; maxNodes?: number }): Promise<{
    window: DesktopWindowInfo;
    nodes: DesktopUiNode[];
    compactText: string;
  }> {
    this.ensureDesktopEnabled();
    const res = await this.rpc<{
      window: Omit<DesktopWindowInfo, "managedByJarvis" | "appClass">;
      nodes: Array<DesktopUiNode & { refId?: string }>;
    }>(
      "read_ui_tree",
      {
        windowId: opts.windowId ? Number(opts.windowId) || opts.windowId : undefined,
        pid: opts.pid,
        maxNodes: opts.maxNodes ?? 80,
      },
      12_000,
    );

    const win: DesktopWindowInfo = {
      ...res.window,
      managedByJarvis: this.managedPids.has(res.window.pid),
      appClass: classifyApp(res.window.appId || res.window.appName),
    };
    this.activeWindow = { windowId: win.windowId, pid: win.pid, appName: win.appName, title: win.title };

    const normalizedNodes: DesktopUiNode[] = (res.nodes ?? []).map((n) => ({
      ref: n.ref || n.refId || "",
      role: n.role,
      name: n.name,
      value: n.value,
      enabled: n.enabled,
      boundsNorm: n.boundsNorm,
      actions: n.actions ?? [],
    }));

    const compactLines = normalizedNodes.map((n) => {
      const cx = Math.round((n.boundsNorm.x + n.boundsNorm.width / 2) * 1000);
      const cy = Math.round((n.boundsNorm.y + n.boundsNorm.height / 2) * 1000);
      const valPart = n.value ? ` val="${n.value.slice(0, 40)}"` : "";
      return `[${n.ref}] ${n.role} "${n.name}"${valPart} @(${cx},${cy})`;
    });

    return {
      window: win,
      nodes: normalizedNodes,
      compactText: compactLines.join("\n"),
    };
  }

  async captureWindow(opts: {
    windowId?: string;
    pid?: number;
    maxWidth?: number;
    quality?: number;
    runOcr?: boolean;
    recordToSession?: boolean;
  }): Promise<DesktopScreenshotResult> {
    this.ensureDesktopEnabled();
    const res = await this.rpc<DesktopScreenshotResult>(
      "capture_window",
      {
        windowId: opts.windowId ? Number(opts.windowId) || opts.windowId : undefined,
        pid: opts.pid,
        maxWidth: opts.maxWidth ?? 1280,
        quality: opts.quality ?? 0.68,
        runOcr: opts.runOcr ?? false,
      },
      15_000,
    );

    this.activeWindow = {
      windowId: res.windowId,
      pid: opts.pid ?? this.activeWindow?.pid,
      appName: res.appName,
      title: res.title,
    };

    if (opts.recordToSession !== false && res.dataBase64) {
      this.recorder?.recordFrame(res.dataBase64, res.appName);
    }

    this.broadcastPipEvent({
      type: "pip_frame",
      source: "desktop",
      appName: res.appName,
      windowTitle: res.title,
      width: res.width,
      height: res.height,
      mimeType: res.mimeType,
      dataBase64: res.dataBase64,
      stepLabel: this.activeStepLabel,
      ts: Date.now(),
    });

    return res;
  }

  /**
   * Executes a desktop interaction across the 5-Layer Ladder with Two-Phase Async Approval (Item 2 / GAP-05).
   */
  async interact(input: {
    windowId?: string;
    pid?: number;
    action: "click" | "double_click" | "right_click" | "type" | "press_key" | "scroll" | "focus_window";
    ref?: string;
    targetText?: string;
    xNorm?: number;
    yNorm?: number;
    text?: string;
    key?: string;
    modifiers?: string[];
    scrollDeltaY?: number;
  }): Promise<{
    status: "ok" | "approval_required" | "denied" | "error";
    layerUsed?: string;
    verified?: boolean;
    approvalId?: string;
    message: string;
    windowId?: string;
    appName?: string;
  }> {
    this.ensureDesktopEnabled();

    const rate = this.security.checkUiRateLimit(40);
    if (!rate.allowed) {
      throw new Error("Limite de segurança atingido (40 ações de UI por minuto). Aguarde alguns segundos.");
    }

    // Resolve target window metadata for security checks & strategy lookup
    const windows = await this.listWindows({ pid: input.pid });
    const win =
      (input.windowId ? windows.find((w) => w.windowId === String(input.windowId)) : undefined) ??
      (input.pid ? windows.find((w) => w.pid === input.pid) : undefined) ??
      windows[0];
    if (!win) {
      throw new Error("Nenhuma janela alvo encontrada. Use pc_apps(list_windows) para escolher uma janela.");
    }
    if (this.security.isAppHardBlocked(win.appId) || this.security.isAppHardBlocked(win.appName)) {
      this.security.audit({
        category: "desktop",
        action: input.action,
        allowed: false,
        reason: "hard_denylist",
        meta: { appId: win.appId, appName: win.appName },
      });
      throw new Error(`Aplicativo protegido (${win.appName}) bloqueado pela política de segurança do Jarvis.`);
    }

    // Normalize 0..1000 coordinates to 0..1 automatically if caller passed 0..1000 scale
    let xNorm = input.xNorm;
    let yNorm = input.yNorm;
    if (typeof xNorm === "number" && xNorm > 1) xNorm = xNorm / 1000;
    if (typeof yNorm === "number" && yNorm > 1) yNorm = yNorm / 1000;
    let ref = input.ref;

    // Optional targetText resolution: UI Tree -> OCR (Layer 1 -> Layer 2!)
    if (input.targetText && !ref && (xNorm === undefined || yNorm === undefined)) {
      const needle = input.targetText.trim().toLowerCase();
      try {
        const tree = await this.readUiTree({ windowId: win.windowId, pid: win.pid, maxNodes: 120 });
        const hit = tree.nodes.find((n) => n.name.toLowerCase().includes(needle));
        if (hit) {
          ref = hit.ref;
          xNorm = hit.boundsNorm.x + hit.boundsNorm.width / 2;
          yNorm = hit.boundsNorm.y + hit.boundsNorm.height / 2;
        }
      } catch {
        // continue to OCR
      }
      if (!ref && (xNorm === undefined || yNorm === undefined)) {
        const cap = await this.captureWindow({ windowId: win.windowId, pid: win.pid, runOcr: true, maxWidth: 1280 });
        const ocrHit = (cap.ocrBlocks ?? []).find((b: DesktopOcrBlock) => b.text.toLowerCase().includes(needle));
        if (ocrHit) {
          xNorm = ocrHit.boundsNorm.x + ocrHit.boundsNorm.width / 2;
          yNorm = ocrHit.boundsNorm.y + ocrHit.boundsNorm.height / 2;
        } else {
          return {
            status: "error",
            message: `Texto "${input.targetText}" não encontrado na árvore de acessibilidade nem no OCR de "${win.appName}". Use pc_inspect(mode="screenshot") para localizar visualmente.`,
            windowId: win.windowId,
            appName: win.appName,
          };
        }
      }
    }

    const appKey = (win.appId || win.appName).toLowerCase();
    const actionLabel = this.formatStepLabel(win.appName, input.action, input.targetText || input.text || input.key);
    this.isOperating = true;
    this.activeWindow = { windowId: win.windowId, pid: win.pid, appName: win.appName, title: win.title };
    this.activeStepLabel = actionLabel;
    this.notifyStatus();

    const cursorState: PipCursorState =
      input.action === "double_click"
        ? "double_click"
        : input.action === "type"
          ? "type"
          : input.action === "scroll"
            ? "scroll"
            : "click";

    if (typeof xNorm === "number" && typeof yNorm === "number") {
      this.broadcastPipEvent({
        type: "pip_cursor",
        xNorm,
        yNorm,
        state: "moving",
        label: actionLabel,
        ts: Date.now(),
      });
    }

    // Check if an active 15-min App Lease already authorizes Layer 4 for this app
    this.pruneExpiredLeasesAndApprovals();
    const hasLease = this.leases.has(appKey);
    const knownStrategy = this.strategies.get(appKey);
    const useLayer4Directly = hasLease && knownStrategy?.preferredLayer === "cooperative_foreground";

    const runPayload = {
      windowId: win.windowId,
      pid: win.pid,
      action: input.action,
      ref,
      xNorm,
      yNorm,
      text: input.text,
      key: input.key,
      modifiers: input.modifiers,
      scrollDeltaY: input.scrollDeltaY,
    };

    try {
      const outcome = await this.executeHelperAction(runPayload, useLayer4Directly);

      if (typeof outcome.cursorXNorm === "number" && typeof outcome.cursorYNorm === "number") {
        this.broadcastPipEvent({
          type: "pip_cursor",
          xNorm: outcome.cursorXNorm,
          yNorm: outcome.cursorYNorm,
          state: cursorState,
          label: actionLabel,
          ts: Date.now(),
        });
      }

      if (outcome.ok) {
        this.strategies.set(appKey, {
          appKey,
          preferredLayer: outcome.layerUsed as AppStrategyEntry["preferredLayer"],
          updatedAt: new Date().toISOString(),
        });
        this.saveStrategies();
        this.recordActionAndFrame(win, input.action, actionLabel, "done", outcome.cursorXNorm, outcome.cursorYNorm, cursorState);
        return {
          status: "ok",
          layerUsed: outcome.layerUsed,
          verified: outcome.verified,
          message: `Ação executada em "${win.appName}" (camada: ${outcome.layerUsed}).`,
          windowId: win.windowId,
          appName: win.appName,
        };
      }

      // Needs Layer 4 (Cooperative Micro-Focus) -> Item 2: explicit 1-click user approval!
      if (outcome.requiresLayer4) {
        if (hasLease) {
          const l4 = await this.executeHelperAction(runPayload, true);
          this.strategies.set(appKey, {
            appKey,
            preferredLayer: "cooperative_foreground",
            updatedAt: new Date().toISOString(),
          });
          this.saveStrategies();
          this.recordActionAndFrame(
            win,
            input.action,
            actionLabel,
            l4.ok ? "done" : "error",
            l4.cursorXNorm,
            l4.cursorYNorm,
            cursorState,
          );
          return {
            status: l4.ok ? "ok" : "error",
            layerUsed: "cooperative_foreground",
            verified: l4.verified,
            message: l4.ok
              ? `Ação concluída em "${win.appName}" via Camada 4 (App Lease ativo).`
              : l4.reason || "Falha ao executar em Camada 4.",
            windowId: win.windowId,
            appName: win.appName,
          };
        }

        // Create Two-Phase Async Approval Request (GAP-05)
        const approval = this.createApprovalRequest({
          kind: "layer4_focus",
          appKey,
          appName: win.appName,
          pid: win.pid,
          windowId: win.windowId,
          actionSummary: actionLabel,
          reason:
            outcome.reason ||
            `"${win.appName}" não aceitou clique em segundo plano. Clique 1 vez para autorizar micro-foco rápido (<350ms).`,
          payloadToRun: runPayload,
        });

        this.recorder?.recordEvent({
          source: "desktop",
          appName: win.appName,
          action: input.action,
          summary: `Aguardando aprovação 1-clique (Camada 4): ${actionLabel}`,
          status: "awaiting_approval",
          xNorm,
          yNorm,
          cursorState: "waiting_approval",
        });

        // Wait inline up to 10s so fast clicks finish in a single MCP turn without ever risking client timeout!
        const inlineDecision = await this.waitForApprovalDecision(approval.approvalId, INLINE_APPROVAL_WAIT_MS);
        if (inlineDecision === "approved_once" || inlineDecision === "approved_lease") {
          return await this.executeApprovedAction(approval.approvalId);
        }
        if (inlineDecision === "denied") {
          return {
            status: "denied",
            approvalId: approval.approvalId,
            message: `O usuário recusou o micro-foco em "${win.appName}".`,
            windowId: win.windowId,
            appName: win.appName,
          };
        }

        return {
          status: "approval_required",
          approvalId: approval.approvalId,
          message: `Aguardando 1 clique do usuário no Notch/PiP do Jarvis para aprovar micro-foco em "${win.appName}". Avise brevemente o usuário e chame pc_wait_approval(approvalId="${approval.approvalId}").`,
          windowId: win.windowId,
          appName: win.appName,
        };
      }

      this.recordActionAndFrame(win, input.action, actionLabel, "error", xNorm, yNorm, cursorState, outcome.reason);
      return {
        status: "error",
        layerUsed: outcome.layerUsed,
        message: outcome.reason || "Ação não pôde ser executada.",
        windowId: win.windowId,
        appName: win.appName,
      };
    } finally {
      this.isOperating = false;
      this.notifyStatus();
    }
  }

  private async executeHelperAction(
    payload: PendingApprovalInternal["payloadToRun"],
    allowLayer4: boolean,
  ): Promise<{
    ok: boolean;
    layerUsed: string;
    verified: boolean;
    requiresLayer4: boolean;
    reason?: string;
    cursorXNorm?: number;
    cursorYNorm?: number;
  }> {
    return this.rpc(
      "perform_action",
      {
        windowId: payload.windowId ? Number(payload.windowId) || payload.windowId : undefined,
        pid: payload.pid,
        action: payload.action,
        ref: payload.ref,
        xNorm: payload.xNorm,
        yNorm: payload.yNorm,
        text: payload.text,
        key: payload.key,
        modifiers: payload.modifiers,
        scrollDeltaY: payload.scrollDeltaY,
        allowLayer4,
        verify: true,
      },
      15_000,
    );
  }

  private createApprovalRequest(opts: {
    kind: DesktopApprovalRequest["kind"];
    appKey: string;
    appName: string;
    pid?: number;
    windowId?: string;
    actionSummary: string;
    reason: string;
    payloadToRun: PendingApprovalInternal["payloadToRun"];
  }): DesktopApprovalRequest {
    const now = Date.now();
    const request: DesktopApprovalRequest = {
      approvalId: crypto.randomUUID(),
      kind: opts.kind,
      appKey: opts.appKey,
      appName: opts.appName,
      pid: opts.pid,
      windowId: opts.windowId,
      actionSummary: opts.actionSummary,
      reason: opts.reason,
      createdAt: now,
      expiresAt: now + APPROVAL_TTL_MS,
      status: "pending",
    };
    this.approvals.set(request.approvalId, {
      request,
      payloadToRun: opts.payloadToRun,
      waiters: [],
    });
    this.notifyStatus();
    return request;
  }

  /**
   * Called by the Notch / Jarvis Pill / PiP UI when the user clicks Approve (Lease 15m or Once) or Deny.
   */
  resolveApproval(approvalId: string, decision: "approved_once" | "approved_lease" | "denied"): DesktopApprovalRequest | null {
    const entry = this.approvals.get(approvalId);
    if (!entry) return null;
    if (entry.request.status !== "pending") return { ...entry.request };

    entry.request.status = decision;
    if (decision === "approved_lease") {
      const now = Date.now();
      this.leases.set(entry.request.appKey, {
        appKey: entry.request.appKey,
        appName: entry.request.appName,
        grantedAt: now,
        expiresAt: now + APP_LEASE_TTL_MS,
      });
    }
    this.security.audit({
      category: "desktop",
      action: `approval:${decision}`,
      allowed: decision !== "denied",
      meta: { approvalId, appKey: entry.request.appKey, summary: entry.request.actionSummary },
    });

    const waiters = entry.waiters.splice(0, entry.waiters.length);
    for (const w of waiters) w(decision);
    this.notifyStatus();
    return { ...entry.request };
  }

  private waitForApprovalDecision(approvalId: string, timeoutMs: number): Promise<DesktopApprovalRequest["status"]> {
    const entry = this.approvals.get(approvalId);
    if (!entry) return Promise.resolve("expired");
    if (entry.request.status !== "pending") return Promise.resolve(entry.request.status);

    return new Promise((resolve) => {
      const onDecide = (status: DesktopApprovalRequest["status"]) => {
        clearTimeout(timer);
        resolve(status);
      };
      const timer = setTimeout(() => {
        const idx = entry.waiters.indexOf(onDecide);
        if (idx >= 0) entry.waiters.splice(idx, 1);
        resolve(entry.request.status);
      }, timeoutMs);
      entry.waiters.push(onDecide);
    });
  }

  async waitApprovalAndExecute(
    approvalId: string,
    waitSeconds = 20,
  ): Promise<{
    status: "ok" | "pending" | "denied" | "expired" | "error";
    approvalId: string;
    message: string;
  }> {
    this.pruneExpiredLeasesAndApprovals();
    const entry = this.approvals.get(approvalId);
    if (!entry) {
      return { status: "expired", approvalId, message: "Solicitação de aprovação não encontrada ou expirada." };
    }
    const clampedMs = Math.min(Math.max(waitSeconds, 1), 20) * 1000;
    const decision = await this.waitForApprovalDecision(approvalId, clampedMs);
    if (decision === "approved_once" || decision === "approved_lease") {
      const res = await this.executeApprovedAction(approvalId);
      return {
        status: res.status === "ok" ? "ok" : "error",
        approvalId,
        message: res.message,
      };
    }
    if (decision === "denied") {
      return { status: "denied", approvalId, message: `Usuário recusou a ação em "${entry.request.appName}".` };
    }
    if (decision === "expired") {
      return { status: "expired", approvalId, message: "Tempo de aprovação expirou." };
    }
    return {
      status: "pending",
      approvalId,
      message: `Ainda aguardando clique do usuário no Notch/PiP para "${entry.request.appName}". Chame pc_wait_approval novamente se desejar continuar esperando.`,
    };
  }

  private async executeApprovedAction(approvalId: string): Promise<{
    status: "ok" | "error";
    layerUsed?: string;
    verified?: boolean;
    message: string;
    windowId?: string;
    appName?: string;
  }> {
    const entry = this.approvals.get(approvalId);
    if (!entry) {
      return { status: "error", message: "Aprovação expirada antes da execução." };
    }
    const l4 = await this.executeHelperAction(entry.payloadToRun, true);
    this.strategies.set(entry.request.appKey, {
      appKey: entry.request.appKey,
      preferredLayer: "cooperative_foreground",
      updatedAt: new Date().toISOString(),
    });
    this.saveStrategies();
    this.approvals.delete(approvalId);
    this.notifyStatus();

    this.recorder?.recordEvent({
      source: "desktop",
      appName: entry.request.appName,
      action: entry.payloadToRun.action,
      summary: `${entry.request.actionSummary} (Camada 4 aprovada)`,
      status: l4.ok ? "done" : "error",
      xNorm: l4.cursorXNorm,
      yNorm: l4.cursorYNorm,
      error: l4.reason,
    });
    if (entry.payloadToRun.windowId) {
      void this.captureWindow({
        windowId: entry.payloadToRun.windowId,
        pid: entry.payloadToRun.pid,
        maxWidth: 960,
        quality: 0.62,
      }).catch(() => {});
    }

    return {
      status: l4.ok ? "ok" : "error",
      layerUsed: "cooperative_foreground",
      verified: l4.verified,
      message: l4.ok
        ? `Ação executada em "${entry.request.appName}" após sua aprovação 1-clique.`
        : l4.reason || "Não foi possível executar após aprovação.",
      windowId: entry.request.windowId,
      appName: entry.request.appName,
    };
  }

  async panicAll(): Promise<void> {
    this.leases.clear();
    for (const entry of this.approvals.values()) {
      if (entry.request.status === "pending") {
        entry.request.status = "denied";
        for (const w of entry.waiters.splice(0)) w("denied");
      }
    }
    this.isOperating = false;
    this.activeStepLabel = "Pausado · clique em Iniciar para retomar";
    await this.rpc("panic_abort", {}, 2000).catch(() => {});
    setTimeout(() => {
      void this.rpc("panic_clear", {}, 2000).catch(() => {});
    }, 800);
    this.notifyStatus();
  }

  setEnabled(enabled: boolean): void {
    if (this.permissions.getConfig().allowDesktopControl !== enabled) {
      this.permissions.updateConfig({ allowDesktopControl: enabled });
    }
    this.notifyStatus();
  }

  resume(): void {
    this.isOperating = false;
    this.activeStepLabel = "Pronto · aguardando ação da IA";
    void this.rpc("panic_clear", {}, 2000).catch(() => {});
    this.notifyStatus();
  }

  syncPausedState(): void {
    const paused = this.permissions.getConfig().paused;
    if (paused) {
      this.activeStepLabel = "Pausado · clique em Iniciar para retomar";
    } else if (this.activeStepLabel.toLowerCase().includes("pausado") || this.activeStepLabel.toLowerCase().includes("parado")) {
      this.activeStepLabel = "Pronto · aguardando ação da IA";
    }
    this.notifyStatus();
  }

  // ---- PiP Live Stream (0 fps when no PiP window connected -> 0% CPU idle — GAP-18!) ----

  attachPipSocket(ws: WebSocket): void {
    this.pipSockets.add(ws);
    this.sendPipStatus(ws);
    this.ensurePipLoop();

    ws.on("close", () => {
      this.pipSockets.delete(ws);
      if (this.pipSockets.size === 0) {
        this.stopPipLoop();
      }
    });
  }

  broadcastPipEvent(event: PipStreamEvent): void {
    if (this.pipSockets.size === 0) return;
    const raw = JSON.stringify(event);
    for (const ws of this.pipSockets) {
      if (ws.readyState === 1) ws.send(raw);
    }
  }

  private buildPipStatusEvent(): PipStreamEvent {
    const snap = this.getStatusSnapshot();
    const paused = this.permissions.getConfig().paused;
    const isActive = !paused && snap.active;
    return {
      type: "pip_status",
      active: isActive,
      paused,
      state: paused ? "paused" : isActive ? "active" : "idle",
      source: "desktop",
      appName: snap.activeAppName,
      windowTitle: snap.activeWindowTitle,
      stepLabel: paused
        ? "Pausado · clique em Iniciar para retomar"
        : snap.activeStepLabel || "Pronto · aguardando ação da IA",
      pendingApproval: snap.pendingApproval,
      activeLeases: snap.activeLeases,
    };
  }

  private sendPipStatus(ws: WebSocket): void {
    if (ws.readyState !== 1) return;
    ws.send(JSON.stringify(this.buildPipStatusEvent()));
  }

  private ensurePipLoop(): void {
    if (this.pipInterval) return;
    this.pipInterval = setInterval(() => {
      if (this.pipSockets.size === 0) {
        this.stopPipLoop();
        return;
      }
      if (!this.serviceOnline || !this.activeWindow?.windowId) return;
      void this.captureWindow({
        windowId: this.activeWindow.windowId,
        pid: this.activeWindow.pid,
        maxWidth: 960,
        quality: 0.6,
        runOcr: false,
        recordToSession: false,
      }).catch(() => {});
    }, 350);
    this.pipInterval.unref?.();
  }

  private stopPipLoop(): void {
    if (this.pipInterval) {
      clearInterval(this.pipInterval);
      this.pipInterval = null;
    }
  }

  private recordActionAndFrame(
    win: DesktopWindowInfo,
    action: string,
    summary: string,
    status: "done" | "error",
    xNorm?: number,
    yNorm?: number,
    cursorState?: PipCursorState,
    error?: string,
  ): void {
    this.recorder?.recordEvent({
      source: "desktop",
      appName: win.appName,
      action,
      summary,
      status,
      xNorm,
      yNorm,
      cursorState,
      error,
    });
    // Record a compact review frame right after the action so FFmpeg review video stays accurate
    void this.captureWindow({
      windowId: win.windowId,
      pid: win.pid,
      maxWidth: 960,
      quality: 0.6,
      runOcr: false,
      recordToSession: true,
    }).catch(() => {});
  }

  private ensureDesktopEnabled(): void {
    const cfg = this.permissions.getConfig();
    if (cfg.paused) {
      throw new Error("Jarvis está pausado pelo usuário. Clique em Retomar no painel ou no Notch/PiP.");
    }
    if (!cfg.allowDesktopControl) {
      throw new Error("Controle do PC está desativado nas configurações do Jarvis.");
    }
    if (!this.serviceOnline) {
      throw new Error(
        "Serviço de Controle de PC está offline. Verifique as permissões no Passo 1 do painel do Jarvis.",
      );
    }
  }

  private pruneExpiredLeasesAndApprovals(): void {
    const now = Date.now();
    for (const [k, l] of this.leases.entries()) {
      if (l.expiresAt <= now) this.leases.delete(k);
    }
    for (const [id, entry] of this.approvals.entries()) {
      if (entry.request.status === "pending" && entry.request.expiresAt <= now) {
        entry.request.status = "expired";
        for (const w of entry.waiters.splice(0)) w("expired");
      }
      if (entry.request.expiresAt + 60_000 <= now) {
        this.approvals.delete(id);
      }
    }
  }

  private formatStepLabel(appName: string, action: string, detail?: string): string {
    const short = detail ? ` "${detail.slice(0, 32)}"` : "";
    switch (action) {
      case "click":
        return `Clicando${short} · ${appName}`;
      case "double_click":
        return `Clique duplo${short} · ${appName}`;
      case "right_click":
        return `Clique direito${short} · ${appName}`;
      case "type":
        return `Digitando em ${appName}`;
      case "press_key":
        return `Tecla${short} · ${appName}`;
      case "scroll":
        return `Rolando · ${appName}`;
      default:
        return `${action} · ${appName}`;
    }
  }

  private notifyStatus(): void {
    const snap = this.getStatusSnapshot();
    this.onStatusChange?.(snap);
    this.broadcastPipEvent(this.buildPipStatusEvent());
  }
}
