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
import { DesktopControlService } from "../src/services/desktop-control.service.js";
import { HarnessBridgeService } from "../src/services/harness-bridge.service.js";
import { McpInstallerService, parseJsoncSafe } from "../src/services/mcp-installer.service.js";
import { buildJarvisPaths } from "../src/services/paths.js";
import { DEFAULT_DENYLIST, PermissionService } from "../src/services/permission.service.js";
import { SessionRecorderService } from "../src/services/recording.service.js";
import { SecurityService } from "../src/services/security.service.js";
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

test("Jarvis v1.1 enforces P0 security (CSWSH/CSRF/Denylist/Upload Sandbox), exposes 26 consolidated MCP tools, Harness Bridges and Recording Protocol", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-v11-test-"));
  const port = 47882;
  const waPort = 47883;
  const mcpUrl = `http://127.0.0.1:${port}/mcp`;
  const paths = buildJarvisPaths(tmpHome);

  const security = new SecurityService({
    gatewayTokenPath: paths.gatewayTokenPath,
    auditLogPath: paths.auditLogPath,
  });
  const token = security.getGatewayToken();
  const authHeaders = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };

  const permissions = new PermissionService(path.join(tmpHome, "permissions.json"));
  const recorder = new SessionRecorderService({
    recordingsDir: paths.recordingsDir,
    configPath: path.join(tmpHome, "recording-config.json"),
    protocolPath: paths.recordingProtocolPath,
  });
  const hub = new ChromeHubService(permissions, mcpUrl, recorder);
  const desktop = new DesktopControlService({
    ipcEndpoint: paths.desktopIpcEndpoint,
    ipcToken: token,
    strategiesPath: paths.strategiesPath,
    workspacesDir: paths.workspacesDir,
    binaryPath: null,
    permissions,
    security,
    recorder,
  });
  const waExt = process.platform === "win32" ? ".exe" : "";
  const waBin = path.resolve(process.cwd(), `../../services/whatsapp-service/bin/jarvis-lite-whatsapp${waExt}`);
  const whatsapp = new WhatsAppSupervisorService({
    homeDir: tmpHome,
    port: waPort,
    binaryPath: waBin,
    mode: "mock",
    autoSpawn: fs.existsSync(waBin),
  });
  const harness = new HarnessBridgeService({
    bridgesDir: paths.bridgesDir,
    protocolPath: paths.bridgeProtocolPath,
    mcpUrl,
    security,
    recorder,
  });
  const installer = new McpInstallerService({
    homeDir: tmpHome,
    extensionDir: paths.extensionDir,
    mcpUrl,
    port,
    gatewayToken: token,
    whatsappBinaryPath: whatsapp.getBinaryPath(),
  });

  const srv = createLiteServer({
    host: "127.0.0.1",
    port,
    hub,
    desktop,
    permissions,
    security,
    whatsapp,
    installer,
    harness,
    recorder,
  });
  await srv.start();
  await whatsapp.start();

  try {
    // 1. P0 Security: defaults block Brazilian banks, file://, and JS eval + JSONC parser
    const parsedJsonc = parseJsoncSafe('{\n  // comment\n  "url": "http://127.0.0.1:47830/mcp", /* trailing */\n}') as { url: string };
    assert.equal(parsedJsonc.url, "http://127.0.0.1:47830/mcp");
    const permCfg = permissions.getConfig();
    assert.equal(permCfg.allowJsEval, false, "allowJsEval MUST default to false");
    assert.ok(permCfg.denylist.includes("nubank.com.br"));
    assert.ok(DEFAULT_DENYLIST.includes("itau.com.br"));
    assert.equal(permissions.checkAction("navigate", "https://app.nubank.com.br").allowed, false);
    assert.equal(permissions.checkAction("navigate", "file:///etc/passwd").allowed, false);
    assert.equal(permissions.checkAction("evaluate_js", "https://example.com").allowed, false);
    assert.equal(security.isAppHardBlocked("com.apple.Terminal"), true);
    assert.equal(security.isAppHardBlocked("powershell.exe"), true);
    assert.equal(security.checkUploadPaths([path.join(os.homedir(), ".ssh", "id_rsa")]).allowed, false);

    // 2. P0 Anti-CSWSH & Anti-CSRF: unauthenticated /api, cross-site WS, text/plain POST must be rejected!
    const unauthApi = await fetch(`http://127.0.0.1:${port}/api/status`);
    assert.equal(unauthApi.status, 401);

    const csrfTextPlain = await fetch(`http://127.0.0.1:${port}/api/pause`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "text/plain" },
      body: JSON.stringify({ paused: true }),
    });
    assert.equal(csrfTextPlain.status, 415);

    const evilOriginRes = await fetch(`http://127.0.0.1:${port}/api/status`, {
      headers: { Authorization: `Bearer ${token}`, Origin: "https://evil.example.com" },
    });
    assert.equal(evilOriginRes.status, 403);

    await assert.rejects(
      () =>
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/pip`, {
            headers: { Origin: "https://evil.example.com" },
          });
          ws.once("open", () => {
            ws.close();
            resolve();
          });
          ws.once("error", (err) => reject(err));
        }),
      "Cross-site /ws/pip upgrade MUST be rejected (anti-CSWSH)",
    );

    // 3. Health check returns Jarvis identity
    const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { ok: boolean; app: string; version: string; whatsappAllowSend: boolean };
    assert.equal(health.ok, true);
    assert.equal(health.app, "jarvis");
    assert.equal(health.whatsappAllowSend, false);

    // 4. Authenticated Extension WebSocket + MCP tools/list -> 26 consolidated tools
    const extWs = new WebSocket(`ws://127.0.0.1:${port}/ws/extension?token=${encodeURIComponent(token)}`);
    await new Promise<void>((resolve, reject) => {
      extWs.once("open", () => resolve());
      extWs.once("error", reject);
    });
    extWs.send(
      JSON.stringify({
        type: "extension_hello",
        version: "1.1.0",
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

    const listRes = await fetch(mcpUrl, {
      method: "POST",
      headers: { ...authHeaders, Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(listRes.status, 200);
    const listData = parseMcpResponse(await listRes.text()) as { result: { tools: Array<{ name: string }> } };
    const toolNames = listData.result.tools.map((t) => t.name);
    assert.equal(toolNames.length, 26, `Expected 26 consolidated MCP tools, got ${toolNames.length}: ${toolNames.join(", ")}`);
    assert.ok(toolNames.includes("pc_apps"));
    assert.ok(toolNames.includes("pc_inspect"));
    assert.ok(toolNames.includes("pc_interact"));
    assert.ok(toolNames.includes("pc_wait_approval"));
    assert.ok(toolNames.includes("chrome_list_tabs"));
    assert.ok(toolNames.includes("whatsapp_list_chats"));

    // 5. Guided Chrome Extension Setup via pc_apps
    const guideRes = await fetch(mcpUrl, {
      method: "POST",
      headers: { ...authHeaders, Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "pc_apps", arguments: { action: "setup_chrome_extension_guide" } },
      }),
    });
    const guideData = parseMcpResponse(await guideRes.text()) as { result: { content: Array<{ text: string }> } };
    assert.match(guideData.result.content[0]!.text, /chromeConnected/);

    // 6. Custom Harness Bridge creation + live streaming run (Sidebar Protocol)
    assert.ok(fs.existsSync(paths.bridgeProtocolPath), "HARNESS-BRIDGE-PROTOCOL.md must exist");
    const customBridgeManifest = path.join(paths.bridgesDir, "echo-test.bridge.json");
    const customUnix = path.join(paths.bridgesDir, "echo-test.sh");
    const customWin = path.join(paths.bridgesDir, "echo-test.ps1");
    fs.writeFileSync(
      customBridgeManifest,
      JSON.stringify({
        id: "echo-test",
        name: "Echo Test Harness",
        description: "Test bridge",
        scriptUnix: "echo-test.sh",
        scriptWindows: "echo-test.ps1",
      }),
    );
    fs.writeFileSync(customUnix, "#!/usr/bin/env bash\necho \"HARNESS_OK:$(cat \"$JARVIS_PROMPT_FILE\")\"\n", "utf8");
    if (process.platform !== "win32") fs.chmodSync(customUnix, 0o755);
    fs.writeFileSync(customWin, "$p = Get-Content -Raw -Encoding UTF8 $env:JARVIS_PROMPT_FILE\nWrite-Output \"HARNESS_OK:$p\"\n", "utf8");

    const run = harness.startRun({ bridgeId: "echo-test", prompt: "Analise esta pagina" });
    let finished = harness.listRuns().find((r) => r.runId === run.runId);
    for (let i = 0; i < 80 && finished?.status === "running"; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      finished = harness.listRuns().find((r) => r.runId === run.runId);
    }
    assert.equal(finished?.status, "done");
    assert.match(finished?.output ?? "", /HARNESS_OK:Analise esta pagina/);

    // 7. Recording Protocol: verify timeline & protocol doc & session finalization
    assert.ok(fs.existsSync(paths.recordingProtocolPath), "RECORDING-PROTOCOL.md must exist");
    recorder.recordEvent({ source: "desktop", appName: "Chrome", action: "click", summary: "Clicou em Carregar", status: "done", xNorm: 0.5, yNorm: 0.5 });
    const recSummary = await recorder.finalizeActiveSession();
    assert.ok(recSummary && recSummary.actionCount >= 1);
    const timeline = recorder.getTimeline(recSummary.sessionId);
    assert.ok(timeline.length >= 1);

    extWs.close();
  } finally {
    await recorder.stop();
    await desktop.stop();
    await whatsapp.stop();
    await srv.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
  }
});
