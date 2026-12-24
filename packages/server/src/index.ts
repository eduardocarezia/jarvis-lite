#!/usr/bin/env node
// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  DEFAULT_BRIDGE_HOST,
  DEFAULT_BRIDGE_PORT,
  DEFAULT_BRIDGE_PORT_RANGE,
  DEFAULT_WHATSAPP_PORT,
  JARVIS_VERSION,
} from "@jarvis-lite/shared";
import { createLiteServer } from "./server/http-server.js";
import { ChromeHubService } from "./services/chrome-hub.service.js";
import { DesktopControlService } from "./services/desktop-control.service.js";
import { HarnessBridgeService } from "./services/harness-bridge.service.js";
import { McpInstallerService } from "./services/mcp-installer.service.js";
import { buildJarvisPaths } from "./services/paths.js";
import { PermissionService } from "./services/permission.service.js";
import { SessionRecorderService } from "./services/recording.service.js";
import { SecurityService } from "./services/security.service.js";
import { SttSupervisorService } from "./services/stt-supervisor.service.js";
import { WhatsAppSupervisorService } from "./services/whatsapp-supervisor.service.js";

function parseArgs(argv: string[]) {
  const out = {
    version: false,
    openBrowser: false,
    port: Number(process.env.JARVIS_PORT || process.env.JARVIS_LITE_PORT || DEFAULT_BRIDGE_PORT),
    waPort: Number(process.env.JARVIS_WHATSAPP_PORT || process.env.JARVIS_LITE_WHATSAPP_PORT || DEFAULT_WHATSAPP_PORT),
    homeDir: process.env.JARVIS_HOME || process.env.JARVIS_LITE_HOME || undefined,
    waMode: (process.env.JARVIS_LITE_WA_MODE === "mock" ? "mock" : "live") as "live" | "mock",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--version" || a === "-v") out.version = true;
    else if (a === "--open") out.openBrowser = true;
    else if (a === "--port" && argv[i + 1]) out.port = Number(argv[++i]);
    else if (a === "--whatsapp-port" && argv[i + 1]) out.waPort = Number(argv[++i]);
    else if (a === "--home" && argv[i + 1]) out.homeDir = argv[++i]!;
    else if (a === "--whatsapp-mode" && argv[i + 1]) out.waMode = argv[++i] === "mock" ? "mock" : "live";
  }
  return out;
}

function isPortAvailable(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.once("listening", () => {
      probe.close(() => resolve(true));
    });
    probe.listen(port, host);
  });
}

async function resolveAvailablePort(host: string, preferred: number): Promise<number> {
  if (await isPortAvailable(host, preferred)) return preferred;
  const [minP, maxP] = DEFAULT_BRIDGE_PORT_RANGE;
  for (let p = minP; p <= maxP; p += 1) {
    if (p === preferred) continue;
    if (await isPortAvailable(host, p)) return p;
  }
  return preferred;
}

function openUrlInBrowser(url: string): void {
  if (process.platform === "darwin") {
    execFile("open", [url], () => {});
  } else if (process.platform === "win32") {
    execFile("cmd", ["/c", "start", "", url], { windowsHide: true }, () => {});
  } else {
    execFile("xdg-open", [url], () => {});
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.version) {
    console.log(`jarvis ${JARVIS_VERSION}`);
    return;
  }

  const host = DEFAULT_BRIDGE_HOST;
  const port = await resolveAvailablePort(host, args.port);
  const paths = buildJarvisPaths(args.homeDir);
  const panelUrl = `http://${host}:${port}`;
  const mcpUrl = `${panelUrl}/mcp`;

  const security = new SecurityService({
    gatewayTokenPath: paths.gatewayTokenPath,
    auditLogPath: paths.auditLogPath,
    fixedToken: process.env.JARVIS_GATEWAY_TOKEN,
  });

  const permissions = new PermissionService(path.join(paths.homeDir, "permissions.json"));

  let hubRef: ChromeHubService | null = null;

  const recorder = new SessionRecorderService({
    recordingsDir: paths.recordingsDir,
    configPath: path.join(paths.homeDir, "recording-config.json"),
    protocolPath: paths.recordingProtocolPath,
    onUpdate: (snap) => {
      hubRef?.broadcastPanelEvent({ type: "recordings_updated", recordings: snap });
    },
  });

  const hub = new ChromeHubService(permissions, mcpUrl, recorder);
  hubRef = hub;

  const desktop = new DesktopControlService({
    ipcEndpoint: paths.desktopIpcEndpoint,
    ipcToken: process.env.JARVIS_DESKTOP_TOKEN || security.getGatewayToken(),
    strategiesPath: paths.strategiesPath,
    workspacesDir: paths.workspacesDir,
    permissions,
    security,
    recorder,
    onStatusChange: (snap) => {
      hub.broadcastPanelEvent({ type: "desktop_updated", desktop: snap });
    },
  });

  const whatsapp = new WhatsAppSupervisorService({
    homeDir: paths.homeDir,
    port: args.waPort,
    mode: args.waMode,
    onUpdate: (snap, recentChats) => {
      hub.broadcastPanelEvent({ type: "whatsapp_updated", whatsapp: snap, recentChats });
    },
  });

  const stt = new SttSupervisorService({
    homeDir: paths.homeDir,
    modelsDir: paths.modelsDir,
    configPath: paths.sttConfigPath,
    historyPath: paths.sttHistoryPath,
    secretsPath: paths.sttSecretsPath,
    onUpdate: (snap) => {
      hub.broadcastPanelEvent({ type: "stt_updated", stt: snap });
    },
    onLive: (live, state) => {
      const cfg = stt.getSnapshot().config;
      hub.broadcastPanelEvent({
        type: "stt_live",
        live,
        state,
        provider: cfg.provider,
        cloudModel: cfg.cloudModel,
        pasteMode: cfg.pasteMode,
      });
    },
  });

  const harness = new HarnessBridgeService({
    bridgesDir: paths.bridgesDir,
    protocolPath: paths.bridgeProtocolPath,
    mcpUrl,
    security,
    recorder,
    callbacks: {
      onStarted: (run) => {
        hub.onHarnessRunStarted();
        hub.broadcastPanelEvent({ type: "harness_updated", bridges: harness.listBridges(), runs: harness.listRuns() });
        hub.sendToExtension({ type: "harness_started", run });
      },
      onChunk: (runId, stream, chunk) => {
        hub.broadcastPanelEvent({ type: "harness_chunk", runId, stream, chunk });
        hub.sendToExtension({ type: "harness_chunk", runId, stream, chunk });
      },
      onDone: (run) => {
        hub.broadcastPanelEvent({ type: "harness_updated", bridges: harness.listBridges(), runs: harness.listRuns() });
        hub.sendToExtension({ type: "harness_done", run });
        void hub.onHarnessRunFinished();
      },
    },
  });

  hub.setHooks({
    hasActiveHarnessRuns: () => harness.hasActiveRuns(),
    onPausedChanged: (paused) => {
      if (paused) desktop.syncPausedState();
      else desktop.resume();
    },
    onPanicAll: () => {
      void desktop.panicAll();
      void stt.cancelDictation().catch(() => {});
      harness.cancelAll();
      void hub.closeManagedHeadlessTabs({ reason: "panic", force: true }).catch(() => {});
    },
    onSidebarRunHarness: (input) => harness.startRun(input),
    onSidebarCancelHarness: (runId) => {
      harness.cancelRun(runId);
    },
    onSidebarListBridges: () => ({ bridges: harness.listBridges(), runs: harness.listRuns() }),
    onChromeFrameForPip: (frame) => {
      const ts = frame.ts ?? Date.now();
      desktop.broadcastPipEvent({
        type: "pip_frame",
        source: "chrome",
        appName: frame.appName,
        windowTitle: frame.windowTitle,
        width: frame.width,
        height: frame.height,
        mimeType: frame.mimeType,
        dataBase64: frame.dataBase64,
        stepLabel: frame.stepLabel,
        cursorXNorm: frame.cursorXNorm,
        cursorYNorm: frame.cursorYNorm,
        click: frame.click,
        tabId: frame.tabId,
        ts,
      });
      if (typeof frame.cursorXNorm === "number" && typeof frame.cursorYNorm === "number") {
        desktop.broadcastPipEvent({
          type: "pip_cursor",
          xNorm: frame.cursorXNorm,
          yNorm: frame.cursorYNorm,
          state: frame.cursorState ?? (frame.click ? "click" : "moving"),
          label: frame.stepLabel || "Jarvis",
          ts,
        });
      }
    },
  });

  const installer = new McpInstallerService({
    homeDir: paths.homeDir,
    extensionDir: paths.extensionDir,
    mcpUrl,
    port,
    gatewayToken: security.getGatewayToken(),
    whatsappBinaryPath: whatsapp.getBinaryPath(),
  });

  const liteServer = createLiteServer({
    host,
    port,
    hub,
    desktop,
    permissions,
    security,
    whatsapp,
    installer,
    harness,
    recorder,
    stt,
  });

  await Promise.all([whatsapp.start(), desktop.start(), stt.start()]);
  await liteServer.start();

  // Persist runtime discovery metadata for Tauri / native clients (GAP-14)
  try {
    fs.mkdirSync(paths.homeDir, { recursive: true });
    fs.writeFileSync(
      paths.runtimeStatePath,
      JSON.stringify(
        {
          app: "jarvis",
          version: JARVIS_VERSION,
          pid: process.pid,
          host,
          port,
          mcpUrl,
          panelUrl,
          extensionDir: paths.extensionDir,
          bridgesDir: paths.bridgesDir,
          desktopIpcEndpoint: paths.desktopIpcEndpoint,
          appPath: process.env.JARVIS_APP_PATH || null,
          startedAt: new Date().toISOString(),
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
  } catch {
    // ignore
  }

  console.log(`\n⚡ Jarvis v${JARVIS_VERSION} pronto!`);
  console.log(`   • Painel Web:    ${panelUrl}`);
  console.log(`   • MCP HTTP:      ${mcpUrl}`);
  console.log(`   • Extensão:      ${installer.getExtensionDir()}`);
  console.log(`   • Bridges:       ${harness.getBridgesDir()}`);
  console.log(`   • Controle PC:   ${desktop.getStatusSnapshot().serviceOnline ? "online ✓" : "aguardando helper"}`);
  console.log(`   • WhatsApp:      ${whatsapp.getCachedSnapshot().running ? "online ✓" : "aguardando binário"}`);
  console.log(`   • Ditado STT:    ${stt.getSnapshot().serviceRunning ? "online ✓" : "aguardando binário"}\n`);

  if (args.openBrowser) {
    openUrlInBrowser(panelUrl);
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log("\nEncerrando Jarvis...");
    harness.cancelAll();
    await hub.closeManagedHeadlessTabs({ reason: "shutdown", force: true }).catch(() => {});
    await recorder.stop();
    await stt.stop();
    await desktop.stop();
    await whatsapp.stop();
    await liteServer.stop();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  const parentPid = Number(process.env.JARVIS_PARENT_PID || "0");
  if (Number.isFinite(parentPid) && parentPid > 1) {
    const watchdog = setInterval(() => {
      try {
        process.kill(parentPid, 0);
      } catch {
        clearInterval(watchdog);
        void shutdown();
      }
    }, 2500);
    watchdog.unref();
  }
}

main().catch((err) => {
  console.error("Erro ao iniciar Jarvis:", err);
  process.exit(1);
});
