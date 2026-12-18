// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import WebSocket from "ws";
import { createLiteServer } from "../src/server/http-server.js";
import { ChromeHubService } from "../src/services/chrome-hub.service.js";
import { McpInstallerService } from "../src/services/mcp-installer.service.js";
import { PermissionService } from "../src/services/permission.service.js";
import { WhatsAppSupervisorService } from "../src/services/whatsapp-supervisor.service.js";

function parseMcpResponse(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed) as Record<string, unknown>;
  for (const line of trimmed.split(/\r?\n/)) {
    if (line.startsWith("data:")) {
      const payload = line.slice(5).trim();
      if (payload.startsWith("{")) return JSON.parse(payload) as Record<string, unknown>;
    }
  }
  throw new Error(`Unexpected MCP body: ${raw}`);
}

test("Jarvis Lite unified MCP exposes all 30 tools (24 Chrome + 6 WhatsApp) and routes Chrome + WhatsApp mock cleanly", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-lite-test-"));
  const port = 47880;
  const waPort = 47881;
  const mcpUrl = `http://127.0.0.1:${port}/mcp`;

  const permissions = new PermissionService(path.join(tmpHome, "permissions.json"));
  const hub = new ChromeHubService(permissions, mcpUrl);
  const waExt = process.platform === "win32" ? ".exe" : "";
  const waBin = path.resolve(process.cwd(), `../../services/whatsapp-service/bin/jarvis-lite-whatsapp${waExt}`);
  const whatsapp = new WhatsAppSupervisorService({
    homeDir: tmpHome,
    port: waPort,
    binaryPath: waBin,
    mode: "mock",
    autoSpawn: fs.existsSync(waBin),
  });
  const installer = new McpInstallerService({
    homeDir: tmpHome,
    mcpUrl,
    whatsappBinaryPath: whatsapp.getBinaryPath(),
  });

  const srv = createLiteServer({ host: "127.0.0.1", port, hub, permissions, whatsapp, installer });
  await srv.start();
  await whatsapp.start();

  try {
    // 1. Check /health
    const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { ok: boolean; whatsappRunning: boolean; whatsappAllowSend: boolean };
    assert.equal(health.ok, true);
    assert.equal(health.whatsappRunning, true);
    assert.equal(health.whatsappAllowSend, false);

    // 2. Connect simulated Chrome extension and answer list_tabs RPC
    const extWs = new WebSocket(`ws://127.0.0.1:${port}/ws/extension`);
    await new Promise<void>((resolve, reject) => {
      extWs.once("open", () => resolve());
      extWs.once("error", reject);
    });
    extWs.send(
      JSON.stringify({
        type: "extension_hello",
        version: "1.0.0",
        paused: false,
        tabs: [{ id: 42, windowId: 1, title: "Automatiza AI", url: "https://automatiza-ai.com", active: true }],
      }),
    );
    extWs.on("message", (raw) => {
      const msg = JSON.parse(String(raw)) as { type: string; id?: string; action?: string };
      if (msg.type === "rpc_request" && msg.action === "list_tabs" && msg.id) {
        extWs.send(
          JSON.stringify({
            type: "rpc_response",
            id: msg.id,
            ok: true,
            result: [{ id: 42, windowId: 1, title: "Automatiza AI", url: "https://automatiza-ai.com", active: true }],
          }),
        );
      }
    });
    await new Promise((r) => setTimeout(r, 120));

    // 3. Call MCP tools/list -> verify 30 unified tools (24 Chrome + 6 WhatsApp)
    const listRes = await fetch(mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(listRes.status, 200);
    const listData = parseMcpResponse(await listRes.text()) as { result: { tools: Array<{ name: string }> } };
    const toolNames = listData.result.tools.map((t) => t.name);
    assert.equal(toolNames.length, 30, `Expected 30 MCP tools, got ${toolNames.length}`);
    assert.ok(toolNames.includes("chrome_list_tabs"));
    assert.ok(toolNames.includes("chrome_read_page"));
    assert.ok(toolNames.includes("whatsapp_status"));
    assert.ok(toolNames.includes("whatsapp_list_chats"));
    assert.ok(toolNames.includes("whatsapp_get_messages"));
    assert.ok(toolNames.includes("whatsapp_search_messages"));
    assert.ok(toolNames.includes("whatsapp_list_contacts"));
    assert.ok(toolNames.includes("whatsapp_send_message"));

    // 4. Call chrome_list_tabs via MCP
    const tabsRes = await fetch(mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "chrome_list_tabs", arguments: {} },
      }),
    });
    const tabsData = parseMcpResponse(await tabsRes.text()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    assert.notEqual(tabsData.result.isError, true);
    assert.match(tabsData.result.content[0]!.text, /Automatiza AI/);

    // 5. Generate WhatsApp QR -> verify offline SVG generated
    const qrRes = await fetch(`http://127.0.0.1:${port}/api/whatsapp/qr`, { method: "POST" });
    assert.equal(qrRes.status, 200);
    const qrData = (await qrRes.json()) as { status: string; qrSvg?: string };
    assert.equal(qrData.status, "awaiting_qr");
    assert.ok(qrData.qrSvg?.includes("<svg"), "Expected offline SVG QR code");

    // 6. Call whatsapp_send_message via MCP while toggle is OFF -> MUST return isError: true
    const sendBlockedRes = await fetch(mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "whatsapp_send_message", arguments: { phone: "5511999998888", text: "Oi" } },
      }),
    });
    const sendBlocked = parseMcpResponse(await sendBlockedRes.text()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    assert.equal(sendBlocked.result.isError, true);
    assert.match(sendBlocked.result.content[0]!.text, /desativado/i);

    // 7. Toggle allowSend ON via API -> verify persisted
    const toggleRes = await fetch(`http://127.0.0.1:${port}/api/whatsapp/allow-send`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ allowSend: true }),
    });
    assert.equal(toggleRes.status, 200);
    const toggleJson = (await toggleRes.json()) as { allowSend: boolean };
    assert.equal(toggleJson.allowSend, true);

    extWs.close();
  } finally {
    await whatsapp.stop();
    await srv.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
  }
});
