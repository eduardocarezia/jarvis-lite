#!/usr/bin/env node
// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_BRIDGE_HOST,
  DEFAULT_BRIDGE_PORT,
  DEFAULT_WHATSAPP_PORT,
  JARVIS_LITE_VERSION,
} from "@jarvis-lite/shared";
import { createLiteServer } from "./server/http-server.js";
import { ChromeHubService } from "./services/chrome-hub.service.js";
import { McpInstallerService } from "./services/mcp-installer.service.js";
import { PermissionService } from "./services/permission.service.js";
import { WhatsAppSupervisorService } from "./services/whatsapp-supervisor.service.js";

function parseArgs(argv: string[]) {
  const out = {
    version: false,
    openBrowser: false,
    port: Number(process.env.JARVIS_LITE_PORT || DEFAULT_BRIDGE_PORT),
    waPort: Number(process.env.JARVIS_LITE_WHATSAPP_PORT || DEFAULT_WHATSAPP_PORT),
    homeDir: process.env.JARVIS_LITE_HOME || path.join(os.homedir(), ".jarvis-lite"),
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
    console.log(`jarvis-lite ${JARVIS_LITE_VERSION}`);
    return;
  }

  const host = DEFAULT_BRIDGE_HOST;
  const panelUrl = `http://${host}:${args.port}`;
  const mcpUrl = `${panelUrl}/mcp`;

  const permissions = new PermissionService(path.join(args.homeDir, "permissions.json"));
  const hub = new ChromeHubService(permissions, mcpUrl);

  const whatsapp = new WhatsAppSupervisorService({
    homeDir: args.homeDir,
    port: args.waPort,
    mode: args.waMode,
    onUpdate: (snap, recentChats) => {
      hub.broadcastPanelEvent({ type: "whatsapp_updated", whatsapp: snap, recentChats });
    },
  });

  const installer = new McpInstallerService({
    homeDir: args.homeDir,
    mcpUrl,
    whatsappBinaryPath: whatsapp.getBinaryPath(),
  });

  const liteServer = createLiteServer({
    host,
    port: args.port,
    hub,
    permissions,
    whatsapp,
    installer,
  });

  await whatsapp.start();
  await liteServer.start();

  console.log(`\n⚡ Jarvis Lite v${JARVIS_LITE_VERSION} pronto!`);
  console.log(`   • Painel Web:    ${panelUrl}`);
  console.log(`   • MCP HTTP:      ${mcpUrl}`);
  console.log(`   • Extensão:      ${installer.getExtensionDir()}`);
  console.log(`   • WhatsApp:      ${whatsapp.getCachedSnapshot().running ? "online ✓" : "aguardando binário"}\n`);

  if (args.openBrowser) {
    openUrlInBrowser(panelUrl);
  }

  const shutdown = async () => {
    console.log("\nEncerrando Jarvis Lite...");
    await whatsapp.stop();
    await liteServer.stop();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error("Erro ao iniciar Jarvis Lite:", err);
  process.exit(1);
});
