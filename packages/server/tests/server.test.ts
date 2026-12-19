// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import WebSocket from "ws";
import { createLiteServer } from "../src/server/http-server.js";
import { ChromeHubService } from "../src/services/chrome-hub.service.js";
import { DesktopControlService } from "../src/services/desktop-control.service.js";
import {
  detectAntigravityEnvironment,
  diagnoseHarnessFailure,
  HarnessBridgeService,
  PRESET_VERSION_MARKER,
} from "../src/services/harness-bridge.service.js";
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

test("Jarvis v1.1 enforces P0 security (CSWSH/CSRF/Denylist/Upload Sandbox), exposes 36 unified MCP tools (100% antigravity-chrome parity), Harness Bridges and Recording Protocol", async () => {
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
      headers: { Authorization: `Bearer ${token}`, Origin: "https://evil.example.com", "Sec-Fetch-Site": "cross-site" },
    });
    assert.equal(evilOriginRes.status, 403);

    const noOriginCrossSite = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    assert.equal(noOriginCrossSite.status, 403);

    // Top-level GET navigation from Tauri splash (tauri://localhost -> http://127.0.0.1) sends Sec-Fetch-Site: cross-site + Sec-Fetch-Mode: navigate without Origin
    const topLevelPanelNav = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate" },
    });
    assert.equal(topLevelPanelNav.status, 200);

    // Protected API MUST still reject cross-site navigate/fetch without trusted Origin
    const apiCrossSiteNoOrigin = await fetch(`http://127.0.0.1:${port}/api/status`, {
      headers: { Authorization: `Bearer ${token}`, "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate" },
    });
    assert.equal(apiCrossSiteNoOrigin.status, 403);

    // Trusted Tauri splash & Chrome extension origins send Sec-Fetch-Site: cross-site to 127.0.0.1 and MUST succeed
    const tauriSplashHealth = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { Origin: "tauri://localhost", "Sec-Fetch-Site": "cross-site" },
    });
    assert.equal(tauriSplashHealth.status, 200);

    const extSidebarStatus = await fetch(`http://127.0.0.1:${port}/api/status`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: "chrome-extension://abcdefghijklmnop",
        "Sec-Fetch-Site": "cross-site",
      },
    });
    assert.equal(extSidebarStatus.status, 200);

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

    // 4. Authenticated Extension WebSocket + MCP tools/list -> 36 tools (4 PC + 6 WhatsApp + 24 antigravity-chrome + 2 aliases)
    const extWs = new WebSocket(`ws://127.0.0.1:${port}/ws/extension?token=${encodeURIComponent(token)}`);
    await new Promise<void>((resolve, reject) => {
      extWs.once("open", () => resolve());
      extWs.once("error", reject);
    });
    extWs.send(
      JSON.stringify({
        type: "extension_hello",
        version: "1.2.1",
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
    assert.equal(toolNames.length, 36, `Expected 36 unified MCP tools, got ${toolNames.length}: ${toolNames.join(", ")}`);
    assert.ok(toolNames.includes("pc_apps"));
    assert.ok(toolNames.includes("pc_inspect"));
    assert.ok(toolNames.includes("pc_interact"));
    assert.ok(toolNames.includes("pc_wait_approval"));
    assert.ok(toolNames.includes("whatsapp_list_chats"));
    const expected24ChromeTools = [
      "chrome_list_tabs",
      "chrome_get_active_tab",
      "chrome_new_tab",
      "chrome_close_tab",
      "chrome_switch_tab",
      "chrome_navigate",
      "chrome_go_back",
      "chrome_go_forward",
      "chrome_reload",
      "chrome_read_page",
      "chrome_click",
      "chrome_type",
      "chrome_press_key",
      "chrome_hover",
      "chrome_scroll",
      "chrome_select_option",
      "chrome_upload_file",
      "chrome_wait_for",
      "chrome_screenshot",
      "chrome_evaluate_js",
      "chrome_get_console_logs",
      "chrome_get_network_requests",
      "chrome_list_media",
      "chrome_download_media",
    ];
    for (const expectedTool of expected24ChromeTools) {
      assert.ok(toolNames.includes(expectedTool), `Missing antigravity-chrome parity tool: ${expectedTool}`);
    }
    assert.ok(toolNames.includes("chrome_diagnostics"), "Retrocompatible alias chrome_diagnostics must remain registered");
    assert.ok(toolNames.includes("chrome_media"), "Retrocompatible alias chrome_media must remain registered");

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
    assert.equal(finished?.status, "done", `echo-test failed: ${finished?.error || finished?.output || ""}`);
    assert.match(finished?.output ?? "", /HARNESS_OK:Analise esta pagina/);

    // 6b. 1-click Chrome Auto-Install endpoint via Harness bridge (with live MCP config file injection)
    const autoRes = await fetch(`http://127.0.0.1:${port}/api/chrome/auto-install`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ bridgeId: "echo-test", openBrowser: false }),
    });
    assert.equal(autoRes.status, 200);
    const autoData = (await autoRes.json()) as { ok: boolean; bridgeId: string; run: { runId: string } };
    assert.equal(autoData.ok, true);
    assert.equal(autoData.bridgeId, "echo-test");
    let autoRun = harness.listRuns().find((r) => r.runId === autoData.run.runId);
    for (let i = 0; i < 80 && autoRun?.status === "running"; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      autoRun = harness.listRuns().find((r) => r.runId === autoData.run.runId);
    }
    assert.equal(autoRun?.status, "done", `auto-install failed: ${autoRun?.error || autoRun?.output || ""}`);
    assert.match(autoRun?.output ?? "", /setup_chrome_extension_guide/);

    // 6c. Harness error diagnosis (billing/auth/connection) returns clear PT-BR feedback + failover eligibility
    const billingDiag = diagnoseHarnessFailure(
      "Claude Code",
      "Claude Code can't use your Claude subscription, usually because a payment is past due · https://claude.ai/settings/billing",
    );
    assert.equal(billingDiag.kind, "billing");
    assert.equal(billingDiag.retryableWithFallback, true);
    assert.match(billingDiag.friendlyMessage, /assinatura\/créditos/i);

    const authDiag = diagnoseHarnessFailure(
      "Claude Code",
      "Your account does not have access to Claude Code. Please run /login.",
    );
    assert.equal(authDiag.kind, "auth");
    assert.equal(authDiag.retryableWithFallback, true);

    const connDiag = diagnoseHarnessFailure("Claude Code", "API Error: Connection error.");
    assert.equal(connDiag.kind, "connection");
    assert.equal(connDiag.retryableWithFallback, true);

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

async function waitForRunDone(harness: HarnessBridgeService, runId: string, maxTicks = 80) {
  let rec = harness.listRuns().find((r) => r.runId === runId);
  for (let i = 0; i < maxTicks && rec?.status === "running"; i += 1) {
    await new Promise((r) => setTimeout(r, 50));
    rec = harness.listRuns().find((r) => r.runId === runId);
  }
  return rec;
}

test("Antigravity (App) multiplatform detection, v4 presets (.sh/.ps1), 3-layer bridge execution, /api/harnesses & auto-install failover", async () => {
  // 1. Cross-platform detection matrix (macOS, Windows, running process, LS API, unavailable)
  const macBoth = detectAntigravityEnvironment({
    platform: "darwin",
    homeDir: "/Users/tester",
    env: { PATH: "/usr/bin" },
    existsSync: (p) => p === "/Applications/Antigravity.app" || p === "/Users/tester/.local/bin/agy",
    checkProcessRunning: () => false,
  });
  assert.equal(macBoth.appDetected, true);
  assert.equal(macBoth.cliDetected, true);
  assert.equal(macBoth.lsApiReady, false);
  assert.equal(macBoth.appPath, "/Applications/Antigravity.app");
  assert.equal(macBoth.cliPath, "/Users/tester/.local/bin/agy");

  const macUserAppOnly = detectAntigravityEnvironment({
    platform: "darwin",
    homeDir: "/Users/tester",
    env: { PATH: "/usr/bin" },
    existsSync: (p) => p === "/Users/tester/Applications/Antigravity.app",
    checkProcessRunning: () => false,
  });
  assert.equal(macUserAppOnly.appDetected, true);
  assert.equal(macUserAppOnly.cliDetected, false);
  assert.equal(macUserAppOnly.appPath, "/Users/tester/Applications/Antigravity.app");

  const winAppAndCli = detectAntigravityEnvironment({
    platform: "win32",
    homeDir: "C:\\Users\\Tester",
    env: {
      PATH: "C:\\Windows\\System32",
      LOCALAPPDATA: "C:\\Users\\Tester\\AppData\\Local",
      PROGRAMFILES: "C:\\Program Files",
    },
    existsSync: (p) =>
      p === "C:\\Users\\Tester\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe" ||
      p === "C:\\Users\\Tester\\AppData\\Local\\agy\\bin\\agy.exe",
    checkProcessRunning: () => false,
  });
  assert.equal(winAppAndCli.appDetected, true);
  assert.equal(winAppAndCli.cliDetected, true);

  const winProgramFilesOnly = detectAntigravityEnvironment({
    platform: "win32",
    homeDir: "C:\\Users\\Tester",
    env: {
      PATH: "C:\\Windows\\System32",
      LOCALAPPDATA: "C:\\Users\\Tester\\AppData\\Local",
      PROGRAMFILES: "C:\\Program Files",
    },
    existsSync: (p) => p === "C:\\Program Files\\Antigravity\\Antigravity.exe",
    checkProcessRunning: () => false,
  });
  assert.equal(winProgramFilesOnly.appDetected, true);
  assert.equal(winProgramFilesOnly.cliDetected, false);

  const runningProcessOnly = detectAntigravityEnvironment({
    platform: "darwin",
    homeDir: "/Users/tester",
    env: { PATH: "/usr/bin" },
    existsSync: () => false,
    checkProcessRunning: () => true,
  });
  assert.equal(runningProcessOnly.appDetected, true);
  assert.equal(runningProcessOnly.appRunning, true);

  const lsApiState = detectAntigravityEnvironment({
    platform: "darwin",
    homeDir: "/Users/tester",
    env: { PATH: "", ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:41234", ANTIGRAVITY_CSRF_TOKEN: "tok-123" },
    existsSync: () => false,
    checkProcessRunning: () => false,
  });
  assert.equal(lsApiState.lsApiReady, true);

  // 2. Antigravity PT-BR failure diagnosis
  const agyAuthDiag = diagnoseHarnessFailure("Antigravity (App)", "Error: authentication required. Run agy login.");
  assert.equal(agyAuthDiag.kind, "auth");
  assert.equal(agyAuthDiag.retryableWithFallback, true);
  assert.match(agyAuthDiag.friendlyMessage, /agy login/i);

  const agyQuotaDiag = diagnoseHarnessFailure("Antigravity (App)", "RESOURCE_EXHAUSTED: quota exceeded");
  assert.equal(agyQuotaDiag.kind, "rate_limit");
  assert.equal(agyQuotaDiag.retryableWithFallback, true);

  // 3. Full server + isolated userHome + preset v4 upgrade + /api/harnesses + MCP + 3-layer execution
  const savedLsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const savedLsCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  const savedLsProj = process.env.ANTIGRAVITY_PROJECT_ID;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_PROJECT_ID;

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-agy-home-"));
  const tmpUserHome = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-agy-user-"));
  const port = 47886;
  const waPort = 47887;
  const mcpUrl = `http://127.0.0.1:${port}/mcp`;
  const paths = buildJarvisPaths(tmpHome);

  // Seed fake Antigravity dir inside isolated tmpUserHome + legacy v3 claude-code script to verify upgrade
  fs.mkdirSync(path.join(tmpUserHome, ".gemini", "antigravity"), { recursive: true });
  fs.mkdirSync(paths.bridgesDir, { recursive: true });
  fs.writeFileSync(path.join(paths.bridgesDir, "claude-code.sh"), "#!/usr/bin/env bash\n# jarvis-preset-v3\necho old\n", "utf8");
  fs.writeFileSync(path.join(paths.bridgesDir, "aider.sh"), "#!/usr/bin/env bash\n# custom-user-edited\necho keep-me\n", "utf8");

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
  const whatsapp = new WhatsAppSupervisorService({
    homeDir: tmpHome,
    port: waPort,
    binaryPath: null,
    mode: "mock",
    autoSpawn: false,
  });

  let mockAgyDetect = {
    lsApiReady: false,
    appDetected: true,
    cliDetected: true,
    appRunning: false,
    appPath: "/Applications/Antigravity.app",
    cliPath: path.join(tmpHome, "mock-agy.sh"),
  };

  // Create fake agy CLI executable emitting official stream-json NDJSON
  const mockAgyBin = path.join(tmpHome, "mock-agy.sh");
  fs.writeFileSync(
    mockAgyBin,
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${MOCK_AGY_FAIL:-}" == "auth" ]]; then
  echo "authentication required: please run agy login" >&2
  exit 1
fi
STDIN_CHECK="$(cat || true)"
if [[ -n "$STDIN_CHECK" ]]; then
  echo "UNEXPECTED_DUPLICATE_STDIN" >&2
  exit 9
fi
echo '{"event":"init","conversation_id":"conv-cli-1","init":{"cwd":"/tmp","permission_mode":"always-proceed"}}'
echo '{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"tool","tool_name":"pc_apps"}}'
echo '{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"tool","tool_name":"pc_apps"}}'
echo '{"event":"step_update","step_update":{"step_index":2,"state":"DONE","step_type":"agent_response","text_delta":"Extensao pronta via Antigravity CLI!"}}'
echo '{"event":"result","result":{"conversation_id":"conv-cli-1","status":"SUCCESS","response":"Extensao pronta via Antigravity CLI!"}}'
`,
    "utf8",
  );
  if (process.platform !== "win32") fs.chmodSync(mockAgyBin, 0o755);

  const harness = new HarnessBridgeService({
    bridgesDir: paths.bridgesDir,
    protocolPath: paths.bridgeProtocolPath,
    mcpUrl,
    security,
    recorder,
    detectAntigravity: () => mockAgyDetect,
  });

  const installer = new McpInstallerService({
    homeDir: tmpHome,
    userHome: tmpUserHome,
    extensionDir: paths.extensionDir,
    mcpUrl,
    port,
    gatewayToken: token,
    whatsappBinaryPath: null,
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

  try {
    // 3a. Verify preset generation, v4 upgrade, non-overwrite of custom script, and bash syntax validity
    const agyManifestPath = path.join(paths.bridgesDir, "antigravity-app.bridge.json");
    const agyUnixPath = path.join(paths.bridgesDir, "antigravity-app.sh");
    const agyWinPath = path.join(paths.bridgesDir, "antigravity-app.ps1");
    assert.ok(fs.existsSync(agyManifestPath), "antigravity-app.bridge.json must be generated");
    assert.ok(fs.existsSync(agyUnixPath), "antigravity-app.sh must be generated");
    assert.ok(fs.existsSync(agyWinPath), "antigravity-app.ps1 must be generated");

    const unixSrc = fs.readFileSync(agyUnixPath, "utf8");
    const winSrc = fs.readFileSync(agyWinPath, "utf8");
    assert.ok(unixSrc.includes(PRESET_VERSION_MARKER));
    assert.ok(unixSrc.includes("ConversationService/CreateConversation"));
    assert.ok(unixSrc.includes("--output-format stream-json --dangerously-skip-permissions"));
    assert.ok(winSrc.includes(PRESET_VERSION_MARKER));
    assert.ok(winSrc.includes("ConversationService/CreateConversation"));
    assert.ok(winSrc.includes("Start-Process -FilePath $appPath"));
    assert.ok(winSrc.includes("Set-Clipboard"));

    // Legacy v3 claude-code.sh upgraded to v4; user-edited aider.sh preserved untouched
    assert.ok(fs.readFileSync(path.join(paths.bridgesDir, "claude-code.sh"), "utf8").includes(PRESET_VERSION_MARKER));
    assert.ok(fs.readFileSync(path.join(paths.bridgesDir, "aider.sh"), "utf8").includes("# custom-user-edited"));

    if (process.platform !== "win32") {
      execFileSync("bash", ["-n", agyUnixPath]);
    }

    // 3b. GET /api/harnesses and GET /api/status expose antigravity-app first with rich metadata
    const harnessesRes = await fetch(`http://127.0.0.1:${port}/api/harnesses`, { headers: authHeaders });
    assert.equal(harnessesRes.status, 200);
    const harnessesData = (await harnessesRes.json()) as {
      bridges: Array<{
        id: string;
        name: string;
        kind: string;
        badge?: string;
        statusLabel?: string;
        executionMode?: string;
        headlessReady?: boolean;
        appDetected?: boolean;
        cliDetected?: boolean;
        available: boolean;
      }>;
    };
    const agyEntry = harnessesData.bridges[0];
    assert.equal(agyEntry?.id, "antigravity-app");
    assert.equal(agyEntry?.name, "Antigravity (App)");
    assert.equal(agyEntry?.kind, "preset");
    assert.equal(agyEntry?.badge, "App + CLI");
    assert.equal(agyEntry?.statusLabel, "Pronto ✓");
    assert.equal(agyEntry?.executionMode, "cli");
    assert.equal(agyEntry?.headlessReady, true);
    assert.equal(agyEntry?.appDetected, true);
    assert.equal(agyEntry?.cliDetected, true);
    assert.equal(agyEntry?.available, true);

    const statusRes = await fetch(`http://127.0.0.1:${port}/api/status`, { headers: authHeaders });
    assert.equal(statusRes.status, 200);
    const statusData = (await statusRes.json()) as {
      mcpClients: Array<{ id: string; name: string; detected: boolean; configured: boolean }>;
      harnessBridges: Array<{ id: string }>;
    };
    assert.equal(statusData.harnessBridges[0]?.id, "antigravity-app");
    const agyMcp = statusData.mcpClients.find((c) => c.id === "antigravity");
    assert.equal(agyMcp?.name, "Antigravity (App)");
    assert.equal(agyMcp?.detected, true);

    // 3c. POST /api/mcp/install alias configures ~/.gemini/antigravity/mcp_config.json cleanly via stdio (zero fixed port!)
    // Seed a stale legacy HTTP entry to prove migration wipes obsolete serverUrl/headers fields cleanly
    const agyCfgPath = path.join(tmpUserHome, ".gemini", "antigravity", "mcp_config.json");
    fs.writeFileSync(
      agyCfgPath,
      JSON.stringify({ mcpServers: { jarvis: { serverUrl: "http://127.0.0.1:47832/mcp", headers: { Authorization: "Bearer old" } } } }),
      "utf8",
    );
    const mcpInstallRes = await fetch(`http://127.0.0.1:${port}/api/mcp/install`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ clientId: "antigravity" }),
    });
    assert.equal(mcpInstallRes.status, 200);
    const agyCfg = JSON.parse(fs.readFileSync(agyCfgPath, "utf8")) as {
      mcpServers: { jarvis: { command?: string; args?: string[]; serverUrl?: string; url?: string; headers?: unknown } };
    };
    assert.ok(agyCfg.mcpServers.jarvis.command, "antigravity must use stdio command");
    assert.ok(Array.isArray(agyCfg.mcpServers.jarvis.args), "antigravity must use stdio args");
    assert.equal(agyCfg.mcpServers.jarvis.serverUrl, undefined, "obsolete serverUrl must be removed");
    assert.equal(agyCfg.mcpServers.jarvis.url, undefined, "obsolete url must be removed");
    assert.equal(agyCfg.mcpServers.jarvis.headers, undefined, "obsolete headers must be removed");

    // 3c2. Native Go binary installer migrates ALL 7 clients to stdio with command + args: ["mcp-stdio"] (zero --url / fixed port)
    const fakeWaBin = path.join(tmpHome, process.platform === "win32" ? "jarvis-lite-whatsapp.exe" : "jarvis-lite-whatsapp");
    fs.writeFileSync(fakeWaBin, "stub", "utf8");
    const nativeInstaller = new McpInstallerService({
      homeDir: tmpHome,
      userHome: tmpUserHome,
      extensionDir: paths.extensionDir,
      mcpUrl,
      port,
      gatewayToken: token,
      whatsappBinaryPath: fakeWaBin,
    });
    const allClients = nativeInstaller.listClients();
    assert.equal(allClients.length, 7);
    for (const c of allClients) {
      assert.equal(c.transport, "stdio", `client ${c.id} must use stdio transport`);
    }
    nativeInstaller.configureClient("antigravity");
    const nativeAgy = JSON.parse(fs.readFileSync(agyCfgPath, "utf8")) as {
      mcpServers: { jarvis: { command: string; args: string[]; serverUrl?: string; headers?: unknown } };
    };
    assert.equal(nativeAgy.mcpServers.jarvis.command, fakeWaBin);
    assert.deepEqual(nativeAgy.mcpServers.jarvis.args, ["mcp-stdio"]);
    assert.equal(nativeAgy.mcpServers.jarvis.serverUrl, undefined);

    const vscodeRes = nativeInstaller.configureClient("vscode");
    const nativeVscode = JSON.parse(fs.readFileSync(vscodeRes.configPath, "utf8")) as {
      servers: { jarvis: { type: string; command: string; args: string[]; url?: string } };
    };
    assert.equal(nativeVscode.servers.jarvis.type, "stdio");
    assert.equal(nativeVscode.servers.jarvis.command, fakeWaBin);
    assert.deepEqual(nativeVscode.servers.jarvis.args, ["mcp-stdio"]);
    assert.equal(nativeVscode.servers.jarvis.url, undefined);

    const codexRes = nativeInstaller.configureClient("codex");
    const codexToml = fs.readFileSync(codexRes.configPath, "utf8");
    assert.ok(codexToml.includes("mcp-stdio"), "codex config.toml must invoke mcp-stdio");
    assert.ok(!codexToml.includes("http_headers"), "codex config.toml must not contain fixed http_headers");
    assert.ok(!codexToml.includes("47886"), "codex config.toml must not hardcode gateway port");

    if (process.platform !== "win32") {
      // 3d. Layer 2 (agy CLI + stream-json parser) via POST /api/chrome/auto-install (auto-selects antigravity-app!)
      const autoRes = await fetch(`http://127.0.0.1:${port}/api/chrome/auto-install`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ openBrowser: false, autoFallback: false }),
      });
      assert.equal(autoRes.status, 200);
      const autoData = (await autoRes.json()) as { ok: boolean; bridgeId: string; bridgeName: string; run: { runId: string } };
      assert.equal(autoData.bridgeId, "antigravity-app");
      assert.equal(autoData.bridgeName, "Antigravity (App)");
      const cliRun = await waitForRunDone(harness, autoData.run.runId);
      assert.equal(cliRun?.status, "done");
      assert.match(cliRun?.output ?? "", /▶ Executando ferramenta: pc_apps/);
      assert.match(cliRun?.output ?? "", /Extensao pronta via Antigravity CLI!/);
      assert.ok(!(cliRun?.output ?? "").includes('"event":"init"'), "raw stream-json envelopes must be parsed cleanly");

      // 3d2. Auto-failover: if antigravity-app fails with auth error, auto-install fails over to next ready harness!
      const otherPresets = ["claude-code", "codex-cli", "gemini-cli", "opencode", "aider"];
      const stashedManifests: Array<{ from: string; to: string }> = [];
      for (const id of otherPresets) {
        const from = path.join(paths.bridgesDir, `${id}.bridge.json`);
        const to = path.join(paths.bridgesDir, `${id}.bridge.bak`);
        if (fs.existsSync(from)) {
          fs.renameSync(from, to);
          stashedManifests.push({ from, to });
        }
      }
      const fallbackManifest = path.join(paths.bridgesDir, "z-fallback.bridge.json");
      const fallbackSh = path.join(paths.bridgesDir, "z-fallback.sh");
      const fallbackPs1 = path.join(paths.bridgesDir, "z-fallback.ps1");
      fs.writeFileSync(
        fallbackManifest,
        JSON.stringify({
          id: "z-fallback",
          name: "Fallback Harness",
          description: "Fallback de teste",
          scriptUnix: "z-fallback.sh",
          scriptWindows: "z-fallback.ps1",
        }),
      );
      fs.writeFileSync(fallbackSh, '#!/usr/bin/env bash\necho "FAILOVER_OK"\n', "utf8");
      fs.chmodSync(fallbackSh, 0o755);
      fs.writeFileSync(fallbackPs1, 'Write-Output "FAILOVER_OK"\n', "utf8");

      const prevMockFail = process.env.MOCK_AGY_FAIL;
      process.env.MOCK_AGY_FAIL = "auth";
      try {
        const failRes = await fetch(`http://127.0.0.1:${port}/api/chrome/auto-install`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ bridgeId: "antigravity-app", openBrowser: false, autoFallback: true }),
        });
        assert.equal(failRes.status, 200);
        const failData = (await failRes.json()) as { ok: boolean; run: { runId: string } };
        const failedAgyRun = await waitForRunDone(harness, failData.run.runId);
        assert.equal(failedAgyRun?.status, "error");
        assert.equal(failedAgyRun?.errorKind, "auth");
        assert.match(failedAgyRun?.friendlyError ?? "", /agy login/i);

        // Wait for automatic failover run spawned by onFinished
        let failoverRun = harness.listRuns().find((r) => r.fallbackFrom === "Antigravity (App)");
        for (let i = 0; i < 60 && (!failoverRun || failoverRun.status === "running"); i += 1) {
          await new Promise((r) => setTimeout(r, 50));
          failoverRun = harness.listRuns().find((r) => r.fallbackFrom === "Antigravity (App)");
        }
        assert.ok(failoverRun, "failover run must be triggered automatically when antigravity-app fails");
        assert.equal(failoverRun?.bridgeId, "z-fallback");
        assert.equal(failoverRun?.status, "done");
        assert.match(failoverRun?.output ?? "", /FAILOVER_OK/);
      } finally {
        if (prevMockFail === undefined) delete process.env.MOCK_AGY_FAIL;
        else process.env.MOCK_AGY_FAIL = prevMockFail;
        fs.rmSync(fallbackManifest, { force: true });
        fs.rmSync(fallbackSh, { force: true });
        fs.rmSync(fallbackPs1, { force: true });
        for (const item of stashedManifests) {
          if (fs.existsSync(item.to)) fs.renameSync(item.to, item.from);
        }
      }

      // 3e. Layer 1 (ConversationService HTTP+JSON mock)
      let pollCount = 0;
      let receivedCsrf = "";
      let receivedPromptText = "";
      const lsServer = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
          prompt?: Array<{ text?: string }>;
          conversationId?: string;
        };
        receivedCsrf = String(req.headers["x-antigravity-csrf-token"] || "");
        res.writeHead(200, { "Content-Type": "application/json" });
        if (req.url === "/product.v1.ConversationService/CreateConversation") {
          receivedPromptText = body.prompt?.[0]?.text || "";
          res.end(JSON.stringify({ conversation: { id: "conv-ls-99" } }));
          return;
        }
        if (req.url === "/product.v1.ConversationService/GetConversation") {
          pollCount += 1;
          const runState = pollCount >= 2 ? "RUN_STATE_IDLE" : "RUN_STATE_RUNNING";
          res.end(
            JSON.stringify({
              conversation: {
                id: body.conversationId,
                state: { runState, summary: "Configurando extensao do Chrome" },
              },
            }),
          );
          return;
        }
        res.end("{}");
      });
      await new Promise<void>((resolve) => lsServer.listen(0, "127.0.0.1", () => resolve()));
      const lsPort = (lsServer.address() as { port: number }).port;
      try {
        const lsRun = harness.startRun({
          bridgeId: "antigravity-app",
          prompt: "Teste ConversationService",
          extraEnv: {
            ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`,
            ANTIGRAVITY_CSRF_TOKEN: "csrf-secret-xyz",
            JARVIS_ANTIGRAVITY_POLL_INTERVAL: "0.05",
            JARVIS_ANTIGRAVITY_POLL_MAX: "5",
          },
        });
        const lsDone = await waitForRunDone(harness, lsRun.runId);
        assert.equal(lsDone?.status, "done");
        assert.equal(receivedCsrf, "csrf-secret-xyz");
        assert.equal(receivedPromptText, "Teste ConversationService");
        assert.match(lsDone?.output ?? "", /Conversa criada no Antigravity \(App\): conv-ls-99/);
        assert.match(lsDone?.output ?? "", /Configurando extensao do Chrome/);
        assert.match(lsDone?.output ?? "", /concluiu a execução/);
      } finally {
        await new Promise<void>((resolve) => lsServer.close(() => resolve()));
      }

      // 3f. Layer 3 (Desktop App Fallback without LS and without agy CLI)
      const fallbackBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-no-agy-"));
      try {
        const fbRun = harness.startRun({
          bridgeId: "antigravity-app",
          prompt: "Abrir no app desktop",
          extraEnv: {
            ANTIGRAVITY_LS_ADDRESS: "",
            ANTIGRAVITY_CSRF_TOKEN: "",
            JARVIS_ANTIGRAVITY_CLI_BIN: "/nonexistent/agy",
            JARVIS_ANTIGRAVITY_APP_PATH: tmpHome,
            JARVIS_ANTIGRAVITY_SKIP_OPEN: "1",
            JARVIS_ANTIGRAVITY_SKIP_CLIPBOARD: "1",
            HOME: fallbackBinDir,
            PATH: "/usr/bin:/bin",
          },
        });
        const fbDone = await waitForRunDone(harness, fbRun.runId);
        assert.equal(fbDone?.status, "done");
        assert.match(fbDone?.output ?? "", /Antigravity \(App\) aberto em primeiro plano/);

        const fbStrictRun = harness.startRun({
          bridgeId: "antigravity-app",
          prompt: "Precisa headless",
          extraEnv: {
            ANTIGRAVITY_LS_ADDRESS: "",
            ANTIGRAVITY_CSRF_TOKEN: "",
            JARVIS_ANTIGRAVITY_CLI_BIN: "/nonexistent/agy",
            JARVIS_ANTIGRAVITY_APP_PATH: tmpHome,
            JARVIS_ANTIGRAVITY_SKIP_OPEN: "1",
            JARVIS_ANTIGRAVITY_SKIP_CLIPBOARD: "1",
            JARVIS_REQUIRE_HEADLESS: "1",
            HOME: fallbackBinDir,
            PATH: "/usr/bin:/bin",
          },
        });
        const fbStrictDone = await waitForRunDone(harness, fbStrictRun.runId);
        assert.equal(fbStrictDone?.status, "error");
        assert.equal(fbStrictDone?.exitCode, 2);
        assert.match(fbStrictDone?.friendlyError ?? "", /app desktop/i);
      } finally {
        fs.rmSync(fallbackBinDir, { recursive: true, force: true });
      }
    }

    // 3g. App-only state reports badge "App", executionMode "app", headlessReady false, available true
    const appOnlyHarness = new HarnessBridgeService({
      bridgesDir: paths.bridgesDir,
      protocolPath: paths.bridgeProtocolPath,
      mcpUrl,
      security,
      recorder,
      detectAntigravity: () => ({
        lsApiReady: false,
        appDetected: true,
        cliDetected: false,
        appRunning: false,
        appPath: "/Applications/Antigravity.app",
      }),
    });
    const appOnlyBridge = appOnlyHarness.listBridges().find((b) => b.id === "antigravity-app");
    assert.equal(appOnlyBridge?.available, true);
    assert.equal(appOnlyBridge?.headlessReady, false);
    assert.equal(appOnlyBridge?.executionMode, "app");
    assert.equal(appOnlyBridge?.badge, "App");
    assert.equal(appOnlyBridge?.statusLabel, "App detectado");
  } finally {
    harness.cancelAll();
    if (savedLsAddr !== undefined) process.env.ANTIGRAVITY_LS_ADDRESS = savedLsAddr;
    if (savedLsCsrf !== undefined) process.env.ANTIGRAVITY_CSRF_TOKEN = savedLsCsrf;
    if (savedLsProj !== undefined) process.env.ANTIGRAVITY_PROJECT_ID = savedLsProj;
    await recorder.stop();
    await desktop.stop();
    await whatsapp.stop();
    await srv.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
    fs.rmSync(tmpUserHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
  }
});

test("Chrome headless tab group: MCP chrome_new_tab uses inJarvisGroup (no separate window), auto-closes on idle/harness/mcp/panic while protecting keepOpen & user tabs", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-chrome-group-"));
  const port = 47892;
  const waPort = 47893;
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

  let harnessActive = false;
  const pipFrames: Array<{
    dataBase64: string;
    mimeType: string;
    width: number;
    height: number;
    cursorXNorm?: number;
    cursorYNorm?: number;
    click?: boolean;
    stepLabel?: string;
  }> = [];
  const hub = new ChromeHubService(permissions, mcpUrl, recorder, { idleAutoCloseMs: 140 });
  hub.setHooks({
    hasActiveHarnessRuns: () => harnessActive,
    onChromeFrameForPip: (frame) => {
      pipFrames.push({
        dataBase64: frame.dataBase64,
        mimeType: frame.mimeType,
        width: frame.width,
        height: frame.height,
        cursorXNorm: frame.cursorXNorm,
        cursorYNorm: frame.cursorYNorm,
        click: frame.click,
        stepLabel: frame.stepLabel,
      });
    },
  });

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
  const whatsapp = new WhatsAppSupervisorService({
    homeDir: tmpHome,
    port: waPort,
    binaryPath: null,
    mode: "mock",
    autoSpawn: false,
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
    whatsappBinaryPath: null,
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

  // Stateful mock extension simulating a single normal Chrome window with user tab #42 and a collapsed "Jarvis" group #77
  interface MockTab {
    id: number;
    windowId: number;
    title: string;
    url: string;
    active: boolean;
    groupId?: number;
    managedByJarvis?: boolean;
    keepOpen?: boolean;
  }

  let nextTabId = 100;
  let jarvisGroupId: number | null = null;
  const mockTabs = new Map<number, MockTab>([
    [42, { id: 42, windowId: 1, title: "User Work Tab", url: "https://user.example.com", active: true }],
  ]);
  const recordedRpcs: Array<{ action: string; params: Record<string, unknown> }> = [];

  const extWs = new WebSocket(`ws://127.0.0.1:${port}/ws/extension?token=${encodeURIComponent(token)}`);
  const emitTabsUpdated = () => {
    extWs.send(
      JSON.stringify({
        type: "tabs_updated",
        tabs: Array.from(mockTabs.values()).map(({ keepOpen: _k, ...t }) => t),
      }),
    );
  };

  await new Promise<void>((resolve, reject) => {
    extWs.once("open", () => resolve());
    extWs.once("error", reject);
  });

  extWs.on("message", (raw) => {
    const msg = JSON.parse(String(raw)) as {
      type: string;
      id?: string;
      action?: string;
      params?: Record<string, unknown>;
    };
    if (msg.type !== "rpc_request" || !msg.id || !msg.action) return;
    const params = msg.params ?? {};
    recordedRpcs.push({ action: msg.action, params });

    const reply = (ok: boolean, result?: unknown, error?: string) => {
      extWs.send(JSON.stringify({ type: "rpc_response", id: msg.id, ok, result, error }));
    };

    if (msg.action === "set_agent_active") {
      reply(true, { ok: true });
      return;
    }

    if (msg.action === "list_tabs") {
      reply(
        true,
        Array.from(mockTabs.values()).map(({ keepOpen: _k, ...t }) => t),
      );
      return;
    }

    if (msg.action === "new_tab") {
      nextTabId += 1;
      const isHeadless =
        params.headless !== false && params.inJarvisGroup !== false && params.inBackgroundWindow !== false;
      if (isHeadless && jarvisGroupId === null) {
        jarvisGroupId = 77;
      }
      const tab: MockTab = {
        id: nextTabId,
        windowId: 1,
        title: `Page ${nextTabId}`,
        url: typeof params.url === "string" ? params.url : "about:blank",
        active: isHeadless ? false : params.active === true,
        ...(isHeadless && jarvisGroupId !== null ? { groupId: jarvisGroupId, managedByJarvis: true } : {}),
        keepOpen: params.keepOpen === true,
      };
      mockTabs.set(tab.id, tab);
      emitTabsUpdated();
      const { keepOpen: _k, ...pub } = tab;
      reply(true, pub);
      return;
    }

    if (msg.action === "screenshot") {
      const base64 = Buffer.from("fake-jpeg-bytes").toString("base64");
      reply(true, {
        dataBase64: base64,
        dataUrl: `data:image/jpeg;base64,${base64}`,
        mimeType: "image/jpeg",
        width: 1280,
        height: 720,
        url: "https://example.com",
        title: "Example",
      });
      return;
    }

    if (msg.action === "close_tab") {
      const targetId =
        typeof params.tabId === "number"
          ? params.tabId
          : Array.from(mockTabs.values())
              .reverse()
              .find((t) => t.managedByJarvis)?.id;
      if (targetId === undefined) {
        reply(true, { closed: false, groupClosed: false, remainingInGroup: 0 });
        return;
      }
      const target = mockTabs.get(targetId);
      if (params.onlyIfManagedAndInactive === true && (!target?.managedByJarvis || target.keepOpen || target.active)) {
        reply(true, {
          closed: false,
          skipped: true,
          tabId: targetId,
          groupClosed: false,
          remainingInGroup: Array.from(mockTabs.values()).filter((t) => t.groupId === jarvisGroupId).length,
        });
        return;
      }
      const prevGroup = target?.groupId;
      mockTabs.delete(targetId);
      const remaining =
        prevGroup !== undefined ? Array.from(mockTabs.values()).filter((t) => t.groupId === prevGroup).length : 0;
      const groupClosed = prevGroup !== undefined && remaining === 0;
      if (groupClosed && prevGroup === jarvisGroupId) jarvisGroupId = null;
      emitTabsUpdated();
      reply(true, { closed: true, tabId: targetId, groupClosed, remainingInGroup: remaining });
      return;
    }

    if (msg.action === "close_managed_tabs") {
      const force = params.force === true;
      const includeKeepOpen = params.includeKeepOpen === true || force;
      const requested = Array.isArray(params.tabIds)
        ? (params.tabIds as number[])
        : Array.from(mockTabs.values())
            .filter((t) => t.managedByJarvis)
            .map((t) => t.id);
      const closedTabIds: number[] = [];
      const skippedTabIds: number[] = [];
      for (const id of requested) {
        const t = mockTabs.get(id);
        if (!t?.managedByJarvis) continue;
        if (!includeKeepOpen && t.keepOpen) {
          skippedTabIds.push(id);
          continue;
        }
        if (!force && t.active) {
          skippedTabIds.push(id);
          continue;
        }
        mockTabs.delete(id);
        closedTabIds.push(id);
      }
      const remaining =
        jarvisGroupId !== null ? Array.from(mockTabs.values()).filter((t) => t.groupId === jarvisGroupId).length : 0;
      const groupClosed = jarvisGroupId !== null && remaining === 0;
      if (groupClosed) jarvisGroupId = null;
      emitTabsUpdated();
      reply(true, {
        closed: closedTabIds.length > 0,
        closedTabIds,
        skippedTabIds,
        groupClosed,
        remainingInGroup: remaining,
      });
      return;
    }

    reply(true, { ok: true });
  });

  extWs.send(
    JSON.stringify({
      type: "extension_hello",
      version: "1.2.1",
      paused: false,
      tabs: Array.from(mockTabs.values()),
    }),
  );
  await new Promise((r) => setTimeout(r, 80));

  const callMcpTool = async (name: string, args: Record<string, unknown>) => {
    const res = await fetch(mcpUrl, {
      method: "POST",
      headers: { ...authHeaders, Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: Math.floor(Math.random() * 100_000),
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    assert.equal(res.status, 200);
    return parseMcpResponse(await res.text()) as {
      result: { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; isError?: boolean };
    };
  };

  try {
    // 1. chrome_new_tab sends inJarvisGroup: true, active: false, and NEVER inJarvisWindow
    const tab1Res = await callMcpTool("chrome_new_tab", { url: "https://one.example.com" });
    assert.ok(!tab1Res.result.isError);
    const tab1 = JSON.parse(tab1Res.result.content[0]!.text!) as MockTab;
    const tab1Rpc = recordedRpcs.find((r) => r.action === "new_tab" && r.params.url === "https://one.example.com");
    assert.ok(tab1Rpc, "new_tab RPC must be dispatched");
    assert.equal(tab1Rpc.params.inJarvisGroup, true);
    assert.equal(tab1Rpc.params.headless, true);
    assert.equal(tab1Rpc.params.active, false);
    assert.equal("inJarvisWindow" in tab1Rpc.params, false, "must NOT send separate inJarvisWindow");
    assert.equal(tab1.managedByJarvis, true);
    assert.equal(tab1.groupId, 77);

    // 2. chrome_screenshot decodes dataBase64/dataUrl cleanly and feeds PiP frame hook
    const shotRes = await callMcpTool("chrome_screenshot", { tabId: tab1.id });
    assert.ok(!shotRes.result.isError);
    assert.equal(shotRes.result.content[1]?.type, "image");
    assert.equal(shotRes.result.content[1]?.mimeType, "image/jpeg");
    assert.ok(pipFrames.length >= 1, "screenshot must forward decoded frame to PiP hook");

    // 2b. Extension chrome_pip_frame forwards normalized cursor coords & click state to PiP hook and /ws/panel
    const panelWs = new WebSocket(`ws://127.0.0.1:${port}/ws/panel?token=${encodeURIComponent(token)}`);
    const panelPipFrames: Array<{ cursorXNorm?: number; cursorYNorm?: number; click?: boolean; stepLabel?: string }> = [];
    await new Promise<void>((resolve, reject) => {
      panelWs.once("open", () => resolve());
      panelWs.once("error", reject);
    });
    panelWs.on("message", (raw) => {
      const ev = JSON.parse(String(raw)) as {
        type: string;
        frame?: { cursorXNorm?: number; cursorYNorm?: number; click?: boolean; stepLabel?: string };
      };
      if (ev.type === "chrome_pip_frame" && ev.frame) {
        panelPipFrames.push(ev.frame);
      }
    });
    const fakeFrameB64 = Buffer.from("live-cursor-frame").toString("base64");
    extWs.send(
      JSON.stringify({
        type: "chrome_pip_frame",
        tabId: tab1.id,
        appName: "Google Chrome",
        windowTitle: "Page 101",
        url: "https://one.example.com",
        width: 1280,
        height: 720,
        mimeType: "image/jpeg",
        dataBase64: fakeFrameB64,
        stepLabel: "Clique: Enviar",
        cursorXNorm: 0.42,
        cursorYNorm: 0.68,
        click: true,
        cursorState: "click",
        managedByJarvis: true,
        ts: Date.now(),
      }),
    );
    await new Promise((r) => setTimeout(r, 80));
    const latestCursorFrame = pipFrames.find((f) => f.stepLabel === "Clique: Enviar");
    assert.ok(latestCursorFrame, "chrome_pip_frame must reach onChromeFrameForPip hook");
    assert.equal(latestCursorFrame.cursorXNorm, 0.42);
    assert.equal(latestCursorFrame.cursorYNorm, 0.68);
    assert.equal(latestCursorFrame.click, true);
    assert.equal(panelPipFrames.length, 1, "chrome_pip_frame must broadcast to sidepanel/panel WS");
    assert.equal(panelPipFrames[0]?.cursorXNorm, 0.42);
    assert.equal(panelPipFrames[0]?.cursorYNorm, 0.68);
    assert.equal(panelPipFrames[0]?.click, true);
    panelWs.close();

    // 3. Opening a second tab & closing both reports groupClosed: false then groupClosed: true on last tab
    const tab2Res = await callMcpTool("chrome_new_tab", { url: "https://two.example.com" });
    const tab2 = JSON.parse(tab2Res.result.content[0]!.text!) as MockTab;

    const close1Res = await callMcpTool("chrome_close_tab", { tabId: tab1.id });
    const close1 = JSON.parse(close1Res.result.content[0]!.text!) as {
      closed: boolean;
      tabId: number;
      groupClosed: boolean;
      remainingInGroup: number;
    };
    assert.equal(close1.closed, true);
    assert.equal(close1.groupClosed, false);
    assert.equal(close1.remainingInGroup, 1);

    // Omitting tabId closes the most recent headless tab and reports groupClosed: true when last
    const close2Res = await callMcpTool("chrome_close_tab", {});
    const close2 = JSON.parse(close2Res.result.content[0]!.text!) as {
      closed: boolean;
      tabId: number;
      groupClosed: boolean;
      remainingInGroup: number;
    };
    assert.equal(close2.closed, true);
    assert.equal(close2.tabId, tab2.id);
    assert.equal(close2.groupClosed, true);
    assert.equal(close2.remainingInGroup, 0);
    assert.equal(jarvisGroupId, null);
    assert.equal(mockTabs.has(42), true, "user tab #42 must never be closed");

    // 4. Idle auto-close: closes inactive managed tab after timeout, protects keepOpen, active viewing, and user tab
    const idleTabRes = await callMcpTool("chrome_new_tab", { url: "https://idle.example.com" });
    const idleTab = JSON.parse(idleTabRes.result.content[0]!.text!) as MockTab;
    const keepTabRes = await callMcpTool("chrome_new_tab", { url: "https://keep.example.com", keepOpen: true });
    const keepTab = JSON.parse(keepTabRes.result.content[0]!.text!) as MockTab;
    const viewedTabRes = await callMcpTool("chrome_new_tab", { url: "https://viewed.example.com" });
    const viewedTab = JSON.parse(viewedTabRes.result.content[0]!.text!) as MockTab;

    // Simulate user manually clicking viewedTab so it becomes active
    mockTabs.get(viewedTab.id)!.active = true;
    emitTabsUpdated();

    await new Promise((r) => setTimeout(r, 280));
    assert.equal(mockTabs.has(idleTab.id), false, "inactive managed tab must auto-close after idle timeout");
    assert.equal(mockTabs.has(keepTab.id), true, "keepOpen=true managed tab must NOT auto-close");
    assert.equal(mockTabs.has(viewedTab.id), true, "managed tab being actively viewed by user must NOT auto-close");
    assert.equal(mockTabs.has(42), true, "user tab must NEVER auto-close");

    // Once user leaves viewedTab, it auto-closes on the next idle cycle
    mockTabs.get(viewedTab.id)!.active = false;
    emitTabsUpdated();
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(mockTabs.has(viewedTab.id), false, "managed tab must auto-close once user stops viewing it");
    assert.equal(mockTabs.has(keepTab.id), true, "keepOpen tab must still remain open");

    // 5. Active Harness run defers idle close; harness completion triggers close_managed_tabs (still respecting keepOpen)
    harnessActive = true;
    const harnessTabRes = await callMcpTool("chrome_new_tab", { url: "https://harness.example.com" });
    const harnessTab = JSON.parse(harnessTabRes.result.content[0]!.text!) as MockTab;
    await new Promise((r) => setTimeout(r, 240));
    assert.equal(mockTabs.has(harnessTab.id), true, "managed tab must NOT auto-close while a Harness run is active");

    harnessActive = false;
    await hub.onHarnessRunFinished();
    assert.equal(mockTabs.has(harnessTab.id), false, "harness completion must close its managed headless tab");
    assert.equal(mockTabs.has(keepTab.id), true, "harness completion (force=false) must respect keepOpen=true");
    assert.equal(mockTabs.has(42), true, "user tab must stay untouched");

    // 6. MCP session disconnect (DELETE /mcp) closes non-keepOpen managed tabs
    const mcpTabRes = await callMcpTool("chrome_new_tab", { url: "https://mcp-session.example.com" });
    const mcpTab = JSON.parse(mcpTabRes.result.content[0]!.text!) as MockTab;
    const delRes = await fetch(mcpUrl, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(delRes.status, 204);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(mockTabs.has(mcpTab.id), false, "DELETE /mcp must close managed headless tabs");
    assert.equal(mockTabs.has(keepTab.id), true, "DELETE /mcp (force=false) must keep keepOpen tab");

    // 7. /api/panic forces close of ALL managed headless tabs (even keepOpen), broadcasts paused pip_status, and /api/resume resumes cleanly
    const pipWs = new WebSocket(`ws://127.0.0.1:${port}/ws/pip?token=${encodeURIComponent(token)}`);
    const pipStatusEvents: Array<{ paused: boolean; state?: string; stepLabel: string }> = [];
    await new Promise<void>((resolve, reject) => {
      pipWs.once("open", () => resolve());
      pipWs.once("error", reject);
    });
    pipWs.on("message", (raw) => {
      const ev = JSON.parse(String(raw)) as { type: string; paused?: boolean; state?: string; stepLabel?: string };
      if (ev.type === "pip_status") {
        pipStatusEvents.push({
          paused: Boolean(ev.paused),
          state: ev.state,
          stepLabel: String(ev.stepLabel ?? ""),
        });
      }
    });
    await new Promise((r) => setTimeout(r, 40));

    const panicRes = await fetch(`http://127.0.0.1:${port}/api/panic`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(panicRes.status, 200);
    const panicBody = (await panicRes.json()) as { ok: boolean; paused: boolean };
    assert.equal(panicBody.ok, true);
    assert.equal(panicBody.paused, true);
    assert.equal(permissions.getConfig().paused, true);
    assert.equal(mockTabs.has(keepTab.id), false, "/api/panic must force-close all managed headless tabs");
    assert.equal(jarvisGroupId, null, "Jarvis tab group must close when last managed tab is removed");
    assert.equal(mockTabs.has(42), true, "user tab #42 must survive /api/panic untouched");

    await new Promise((r) => setTimeout(r, 60));
    const pausedPipEv = pipStatusEvents.find((e) => e.paused === true);
    assert.ok(pausedPipEv, "/ws/pip must receive pip_status with paused: true after /api/panic");
    assert.equal(pausedPipEv.state, "paused");
    assert.match(pausedPipEv.stepLabel, /Iniciar/i);

    // Late-joining PiP socket while paused immediately receives initial paused: true status
    const latePipWs = new WebSocket(`ws://127.0.0.1:${port}/ws/pip?token=${encodeURIComponent(token)}`);
    const lateInitEvent = await new Promise<{ type: string; paused?: boolean; state?: string }>((resolve, reject) => {
      latePipWs.once("message", (raw) => resolve(JSON.parse(String(raw))));
      latePipWs.once("error", reject);
    });
    assert.equal(lateInitEvent.type, "pip_status");
    assert.equal(lateInitEvent.paused, true);
    assert.equal(lateInitEvent.state, "paused");
    latePipWs.close();

    // POST /api/resume unpauses Jarvis, re-enables desktop control, and broadcasts paused: false on /ws/pip
    const resumeRes = await fetch(`http://127.0.0.1:${port}/api/resume`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(resumeRes.status, 200);
    const resumeBody = (await resumeRes.json()) as { ok: boolean; paused: boolean };
    assert.equal(resumeBody.ok, true);
    assert.equal(resumeBody.paused, false);
    assert.equal(permissions.getConfig().paused, false);
    assert.equal(desktop.getStatusSnapshot().enabled, true);

    await new Promise((r) => setTimeout(r, 60));
    const resumedPipEv = [...pipStatusEvents].reverse().find((e) => e.paused === false && e.state === "idle");
    assert.ok(resumedPipEv, "/ws/pip must receive pip_status with paused: false and state: 'idle' after /api/resume");
    assert.match(resumedPipEv.stepLabel, /Pronto/i);
    pipWs.close();
  } finally {
    extWs.close();
    await recorder.stop();
    await desktop.stop();
    await whatsapp.stop();
    await srv.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
  }
});

test("Extension TabController + CdpDebuggerManager: collapsed 'Jarvis' tab group, no separate window, MV3 session recovery, CDP detach & groupClosed", async () => {
  // Lightweight in-memory mock of Chrome MV3 APIs
  interface FakeTab {
    id: number;
    windowId: number;
    url: string;
    title: string;
    active: boolean;
    status: string;
    groupId: number;
    autoDiscardable: boolean;
    pinned: boolean;
    width: number;
    height: number;
  }
  interface FakeGroup {
    id: number;
    windowId: number;
    title: string;
    color: string;
    collapsed: boolean;
  }

  let nextTabId = 200;
  let nextGroupId = 500;
  let windowsCreateCalls = 0;
  const detachedTabs: number[] = [];
  const cdpCalls: Array<{ tabId: number; method: string; params?: Record<string, unknown> }> = [];
  const sentOverlayMessages: Array<{ tabId: number; payload: Record<string, unknown> }> = [];
  const attachedTabs = new Set<number>();
  const sessionStore: Record<string, unknown> = {};

  const tabs = new Map<number, FakeTab>([
    [
      10,
      {
        id: 10,
        windowId: 1,
        url: "https://user-work.example.com",
        title: "User Tab",
        active: true,
        status: "complete",
        groupId: -1,
        autoDiscardable: true,
        pinned: false,
        width: 1440,
        height: 900,
      },
    ],
  ]);
  const groups = new Map<number, FakeGroup>();
  const onRemovedListeners: Array<(tabId: number) => void> = [];
  const onGroupRemovedListeners: Array<(g: FakeGroup) => void> = [];

  const prevChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
  const fakeChrome = {
    storage: {
      session: {
        get: async (key: string) => ({ [key]: sessionStore[key] }),
        set: async (items: Record<string, unknown>) => {
          Object.assign(sessionStore, items);
        },
      },
    },
    windows: {
      onRemoved: { addListener: () => {} },
      getLastFocused: async () => ({ id: 1, type: "normal", focused: true }),
      getAll: async () => [{ id: 1, type: "normal", focused: true }],
      create: async () => {
        windowsCreateCalls += 1;
        throw new Error("chrome.windows.create must NOT be called when a normal window exists");
      },
      update: async () => ({}),
    },
    tabs: {
      onUpdated: { addListener: () => {}, removeListener: () => {} },
      onRemoved: {
        addListener: (fn: (tabId: number) => void) => {
          onRemovedListeners.push(fn);
        },
      },
      query: async (q: { groupId?: number; active?: boolean; lastFocusedWindow?: boolean }) => {
        let list = Array.from(tabs.values());
        if (typeof q.groupId === "number") list = list.filter((t) => t.groupId === q.groupId);
        if (typeof q.active === "boolean") list = list.filter((t) => t.active === q.active);
        return list;
      },
      get: async (id: number) => {
        const t = tabs.get(id);
        if (!t) throw new Error(`No tab with id: ${id}`);
        return { ...t };
      },
      create: async (opts: { windowId?: number; url?: string; active?: boolean }) => {
        nextTabId += 1;
        const tab: FakeTab = {
          id: nextTabId,
          windowId: opts.windowId ?? 1,
          url: opts.url ?? "about:blank",
          title: `Tab ${nextTabId}`,
          active: Boolean(opts.active),
          status: "complete",
          groupId: -1,
          autoDiscardable: true,
          pinned: false,
          width: 1280,
          height: 720,
        };
        tabs.set(tab.id, tab);
        return { ...tab };
      },
      update: async (id: number, patch: Partial<FakeTab>) => {
        const t = tabs.get(id);
        if (!t) throw new Error(`No tab with id: ${id}`);
        Object.assign(t, patch);
        return { ...t };
      },
      group: async (opts: { groupId?: number; createProperties?: { windowId?: number }; tabIds: number[] }) => {
        let gid = opts.groupId;
        if (gid === undefined) {
          nextGroupId += 1;
          gid = nextGroupId;
          const firstTab = tabs.get(opts.tabIds[0]!);
          groups.set(gid, {
            id: gid,
            windowId: opts.createProperties?.windowId ?? firstTab?.windowId ?? 1,
            title: "",
            color: "grey",
            collapsed: false,
          });
        }
        if (!groups.has(gid)) throw new Error(`No group ${gid}`);
        for (const tid of opts.tabIds) {
          const t = tabs.get(tid);
          if (t) t.groupId = gid;
        }
        return gid;
      },
      ungroup: async (tabIds: number[]) => {
        for (const tid of tabIds) {
          const t = tabs.get(tid);
          if (t) t.groupId = -1;
        }
      },
      remove: async (id: number) => {
        const t = tabs.get(id);
        if (!t) throw new Error(`No tab ${id}`);
        const prevGroup = t.groupId;
        tabs.delete(id);
        if (prevGroup >= 0) {
          const left = Array.from(tabs.values()).filter((x) => x.groupId === prevGroup);
          if (left.length === 0) {
            const grp = groups.get(prevGroup);
            groups.delete(prevGroup);
            if (grp) {
              for (const fn of onGroupRemovedListeners) fn(grp);
            }
          }
        }
        for (const fn of onRemovedListeners) fn(id);
      },
      sendMessage: async (tabId: number, payload: Record<string, unknown>) => {
        sentOverlayMessages.push({ tabId, payload });
        return { ok: true };
      },
      captureVisibleTab: async () => "data:image/jpeg;base64,VklTSUJMRQ==",
    },
    tabGroups: {
      onRemoved: {
        addListener: (fn: (g: FakeGroup) => void) => {
          onGroupRemovedListeners.push(fn);
        },
      },
      get: async (id: number) => {
        const g = groups.get(id);
        if (!g) throw new Error(`No group ${id}`);
        return { ...g };
      },
      query: async (q: { windowId?: number; title?: string; color?: string }) => {
        return Array.from(groups.values()).filter(
          (g) =>
            (q.windowId === undefined || g.windowId === q.windowId) &&
            (q.title === undefined || g.title === q.title) &&
            (q.color === undefined || g.color === q.color),
        );
      },
      update: async (id: number, patch: Partial<FakeGroup>) => {
        const g = groups.get(id);
        if (!g) throw new Error(`No group ${id}`);
        Object.assign(g, patch);
        return { ...g };
      },
    },
    debugger: {
      onEvent: { addListener: () => {} },
      onDetach: { addListener: () => {} },
      attach: async (target: { tabId: number }) => {
        attachedTabs.add(target.tabId);
      },
      detach: async (target: { tabId: number }) => {
        if (!attachedTabs.has(target.tabId)) throw new Error("Not attached");
        attachedTabs.delete(target.tabId);
        detachedTabs.push(target.tabId);
      },
      sendCommand: async (target: { tabId: number }, method: string, params?: Record<string, unknown>) => {
        cdpCalls.push({ tabId: target.tabId, method, params });
        if (method === "Page.captureScreenshot") {
          return { data: Buffer.from("cdp-headless-shot").toString("base64") };
        }
        return {};
      },
    },
    scripting: {
      executeScript: async () => [{ result: { ok: true } }],
    },
    webRequest: {
      onHeadersReceived: { addListener: () => {} },
    },
  };

  (globalThis as unknown as { chrome: unknown }).chrome = fakeChrome;

  try {
    const { CdpDebuggerManager } = await import("../../extension/src/background/cdp-debugger.js");
    const { TabController } = await import("../../extension/src/background/tab-controller.js");
    const fakeMedia = { getNetworkMedia: () => [], downloadDirect: async () => ({}) } as never;

    const cdp = new CdpDebuggerManager();
    const emittedPipFrames: Array<{
      tabId: number;
      appName: string;
      stepLabel: string;
      cursorXNorm?: number;
      cursorYNorm?: number;
      click?: boolean;
      dataBase64: string;
      managedByJarvis?: boolean;
    }> = [];
    const controller = new TabController(cdp, fakeMedia, (frame) => {
      emittedPipFrames.push(frame);
    });

    // 1. new_tab opens background tab in collapsed cyan "Jarvis" group without creating a separate window
    const created1 = (await controller.execute("new_tab", {
      url: "https://docs.example.com",
      inJarvisGroup: true,
      headless: true,
    })) as { id: number; active: boolean; groupId?: number; managedByJarvis?: boolean };
    assert.equal(windowsCreateCalls, 0, "must NEVER create a separate window when a normal window exists");
    assert.equal(created1.active, false, "headless tab must NOT steal focus");
    assert.equal(created1.managedByJarvis, true);
    assert.equal(tabs.get(created1.id)?.autoDiscardable, false);
    assert.equal(tabs.get(10)?.active, true, "user tab must stay active");

    const grp1 = groups.get(created1.groupId!);
    assert.ok(grp1, "Jarvis tab group must exist");
    assert.equal(grp1.title, "Jarvis");
    assert.equal(grp1.color, "cyan");
    assert.equal(grp1.collapsed, true, "Jarvis tab group must be collapsed (headless)");

    // 1b. Cursor overlay guarantee + live PiP frame with normalized coords on click WITHOUT prior set_agent_active
    await new Promise((r) => setTimeout(r, 50));
    sentOverlayMessages.length = 0;
    emittedPipFrames.length = 0;
    await controller.execute("set_agent_active", { tabId: created1.id, active: false });
    sentOverlayMessages.length = 0;
    await controller.execute("click", { tabId: created1.id, x: 320, y: 180 });
    await new Promise((r) => setTimeout(r, 100));

    const overlayOnIdx = sentOverlayMessages.findIndex(
      (m) => m.tabId === created1.id && m.payload.type === "jarvis_overlay" && m.payload.active === true,
    );
    const cursorMoveIdx = sentOverlayMessages.findIndex(
      (m) =>
        m.tabId === created1.id &&
        m.payload.type === "agy_cursor_move" &&
        m.payload.x === 320 &&
        m.payload.y === 180 &&
        m.payload.click === true,
    );
    assert.ok(overlayOnIdx >= 0, "click must auto-activate jarvis_overlay via ensureOverlayActive");
    assert.ok(cursorMoveIdx > overlayOnIdx, "agy_cursor_move must fire right after jarvis_overlay activation");

    const clickPip = emittedPipFrames.find((f) => f.tabId === created1.id && f.click === true);
    assert.ok(clickPip, "click on headless tab must emit live chrome_pip_frame");
    assert.equal(clickPip.appName, "Google Chrome");
    assert.equal(clickPip.cursorXNorm, 0.25);
    assert.equal(clickPip.cursorYNorm, 0.25);
    assert.equal(clickPip.managedByJarvis, true);
    assert.ok(clickPip.dataBase64.length > 0);
    const hideIdx = sentOverlayMessages.findIndex(
      (m) => m.tabId === created1.id && m.payload.type === "agy_screenshot_hide" && m.payload.hidden === true,
    );
    const showIdx = sentOverlayMessages.findIndex(
      (m, idx) =>
        idx > hideIdx &&
        m.tabId === created1.id &&
        m.payload.type === "agy_screenshot_hide" &&
        m.payload.hidden === false,
    );
    assert.ok(hideIdx >= 0 && showIdx > hideIdx, "emitLivePipFrame on inactive tab must temporarily hide & restore overlay for clean PiP frame");

    // 1c. read_page guarantees reading cursor even without prior set_agent_active
    await controller.execute("set_agent_active", { tabId: created1.id, active: false });
    sentOverlayMessages.length = 0;
    await controller.execute("read_page", { tabId: created1.id });
    assert.ok(
      sentOverlayMessages.some((m) => m.tabId === created1.id && m.payload.type === "agy_cursor_read"),
      "read_page must always dispatch agy_cursor_read via ensureOverlayActive",
    );

    // 2. set_agent_active(true/false) on headless tab must NEVER expand or ungroup it
    await controller.execute("set_agent_active", { tabId: created1.id, active: true, label: "Lendo" });
    assert.equal(groups.get(created1.groupId!)?.collapsed, true, "set_agent_active(true) must NOT expand headless group");
    await controller.execute("set_agent_active", { tabId: created1.id, active: false });
    assert.equal(tabs.get(created1.id)?.groupId, created1.groupId, "set_agent_active(false) must NOT ungroup headless tab");

    // 3. screenshot on inactive/collapsed tab uses CDP with fromSurface: true and returns both dataUrl & dataBase64
    const shot = (await controller.execute("screenshot", {})) as {
      dataUrl: string;
      dataBase64: string;
      mimeType: string;
      width: number;
      height: number;
    };
    assert.ok(shot.dataBase64.length > 0);
    assert.ok(shot.dataUrl.startsWith("data:image/jpeg;base64,"));
    assert.equal(shot.width, 1280);
    const shotCmd = cdpCalls.find((c) => c.method === "Page.captureScreenshot");
    assert.ok(shotCmd);
    assert.equal(shotCmd.tabId, created1.id, "screenshot without tabId must prefer managed headless tab");
    assert.equal(shotCmd.params?.fromSurface, true);

    // 4. Simulated MV3 Service Worker restart: new TabController recovers state from chrome.storage.session
    const cdp2 = new CdpDebuggerManager();
    const controllerAfterRestart = new TabController(cdp2, fakeMedia);
    const created2 = (await controllerAfterRestart.execute("new_tab", {
      url: "https://second.example.com",
    })) as { id: number; groupId?: number };
    assert.equal(created2.groupId, created1.groupId, "after SW restart, new headless tab must reuse existing 'Jarvis' group");

    // 5. Closing first tab keeps group open (groupClosed: false, remainingInGroup: 1); closing last closes group & detaches CDP
    const closeFirst = (await controllerAfterRestart.execute("close_tab", { tabId: created1.id })) as {
      closed: boolean;
      groupClosed: boolean;
      remainingInGroup: number;
    };
    assert.equal(closeFirst.closed, true);
    assert.equal(closeFirst.groupClosed, false);
    assert.equal(closeFirst.remainingInGroup, 1);
    assert.ok(detachedTabs.includes(created1.id), "closing tab must detach CDP debugger");

    const closeLast = (await controllerAfterRestart.execute("close_tab", {})) as {
      closed: boolean;
      tabId: number;
      groupClosed: boolean;
      remainingInGroup: number;
    };
    assert.equal(closeLast.closed, true);
    assert.equal(closeLast.tabId, created2.id);
    assert.equal(closeLast.groupClosed, true, "closing last tab in Jarvis group must report groupClosed: true");
    assert.equal(closeLast.remainingInGroup, 0);
    assert.equal(groups.size, 0, "Jarvis group must be destroyed when empty");

    // 6. navigate without tabId when no managed tab exists opens a new collapsed headless tab (never hijacks user tab #10)
    const navTab = (await controllerAfterRestart.execute("navigate", {
      url: "https://navigated.example.com",
    })) as { id: number; url: string; managedByJarvis?: boolean; groupId?: number };
    assert.notEqual(navTab.id, 10, "navigate without tabId must NOT hijack user's active tab");
    assert.equal(navTab.managedByJarvis, true);
    assert.equal(tabs.get(10)?.url, "https://user-work.example.com");
    assert.equal(groups.get(navTab.groupId!)?.collapsed, true);

    // 7. Full antigravity-chrome end-to-end extension checks: press_key modifiers, active new_tab, scroll directions/deltaY/ref/selector, wait_for ms, hover, console/network failedOnly
    cdpCalls.length = 0;
    await controllerAfterRestart.execute("press_key", {
      tabId: navTab.id,
      key: "a",
      ctrl: true,
      shift: true,
    });
    const keyDownCall = cdpCalls.find(
      (c) => c.method === "Input.dispatchKeyEvent" && c.params?.type === "rawKeyDown",
    );
    const keyUpCall = cdpCalls.find(
      (c) => c.method === "Input.dispatchKeyEvent" && c.params?.type === "keyUp",
    );
    const charCall = cdpCalls.find(
      (c) => c.method === "Input.dispatchKeyEvent" && c.params?.type === "char",
    );
    assert.ok(keyDownCall, "press_key must dispatch CDP rawKeyDown");
    assert.equal(keyDownCall.params?.modifiers, 10, "Ctrl(2) | Shift(8) bitmask must equal 10");
    assert.equal(keyDownCall.params?.code, "KeyA");
    assert.equal(keyDownCall.params?.windowsVirtualKeyCode, 65);
    assert.equal(charCall, undefined, "shortcut with ctrl must NOT dispatch char event");
    assert.equal(keyUpCall?.params?.modifiers, 10, "keyUp must carry the same modifier bitmask");

    const activeNonHeadless = (await controllerAfterRestart.execute("new_tab", {
      url: "https://visible.example.com",
      active: true,
    })) as { id: number; active: boolean; managedByJarvis?: boolean; groupId?: number };
    assert.equal(activeNonHeadless.active, true, "new_tab with active: true must open focused tab");
    assert.equal(activeNonHeadless.managedByJarvis, undefined, "active: true tab must NOT be in managed headless group");
    assert.equal(activeNonHeadless.groupId, undefined);
    await chrome.tabs.remove(activeNonHeadless.id);

    cdpCalls.length = 0;
    const hoverRes = (await controllerAfterRestart.execute("hover", {
      tabId: navTab.id,
      x: 120,
      y: 240,
    })) as { hovered: boolean; x: number; y: number };
    assert.equal(hoverRes.hovered, true);
    assert.ok(
      cdpCalls.some((c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mouseMoved" && c.params?.x === 120 && c.params?.y === 240),
      "hover(x,y) must dispatch CDP mouseMoved",
    );

    const waited = (await controllerAfterRestart.execute("wait_for", { tabId: navTab.id, ms: 20 })) as { waitedMs: number };
    assert.equal(waited.waitedMs, 20);

    for (const scrollParams of [
      { tabId: navTab.id, direction: "top" },
      { tabId: navTab.id, direction: "bottom" },
      { tabId: navTab.id, direction: "left", amount: 200 },
      { tabId: navTab.id, direction: "right", amount: 200 },
      { tabId: navTab.id, deltaY: -300, x: 400, y: 300 },
      { tabId: navTab.id, ref: "ref_1" },
      { tabId: navTab.id, selector: "#section-2" },
    ]) {
      const sRes = (await controllerAfterRestart.execute("scroll", scrollParams)) as { ok: boolean };
      assert.equal(sRes.ok, true);
    }

    // Cleanup via close_managed_tabs reports groupClosed: true
    const closeAll = (await controllerAfterRestart.execute("close_managed_tabs", { force: true })) as {
      closed: boolean;
      closedTabIds: number[];
      groupClosed: boolean;
      remainingInGroup: number;
    };
    assert.equal(closeAll.closed, true);
    assert.deepEqual(closeAll.closedTabIds, [navTab.id]);
    assert.equal(closeAll.groupClosed, true);
    assert.equal(closeAll.remainingInGroup, 0);
    assert.equal(tabs.has(10), true, "user tab #10 must NEVER be closed");
    assert.equal(windowsCreateCalls, 0, "chrome.windows.create must never be called");
  } finally {
    if (prevChrome === undefined) {
      delete (globalThis as unknown as { chrome?: unknown }).chrome;
    } else {
      (globalThis as unknown as { chrome: unknown }).chrome = prevChrome;
    }
  }
});

test("Full antigravity-chrome parity: all 24 MCP tools, retrocompatible aliases, HTTP debug endpoints (/api/tabs, /api/actions, /api/media, /api/media/download, /api/rpc), /ws/sidepanel & anti-CSRF", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-chrome-parity-"));
  const port = 47896;
  const waPort = 47897;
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
  const whatsapp = new WhatsAppSupervisorService({
    homeDir: tmpHome,
    port: waPort,
    binaryPath: null,
    mode: "mock",
    autoSpawn: false,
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
    whatsappBinaryPath: null,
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

  const recordedRpcs: Array<{ action: string; params: Record<string, unknown> }> = [];
  let failListTabs = false;

  const sampleTab = { id: 42, windowId: 1, title: "Automatiza AI", url: "https://automatiza-ai.com", active: true };
  const extWs = new WebSocket(`ws://127.0.0.1:${port}/ws/extension?token=${encodeURIComponent(token)}`);
  await new Promise<void>((resolve, reject) => {
    extWs.once("open", () => resolve());
    extWs.once("error", reject);
  });

  extWs.on("message", (raw) => {
    const msg = JSON.parse(String(raw)) as {
      type: string;
      id?: string;
      action?: string;
      params?: Record<string, unknown>;
    };
    if (msg.type !== "rpc_request" || !msg.id || !msg.action) return;
    const params = msg.params ?? {};
    recordedRpcs.push({ action: msg.action, params });
    const reply = (ok: boolean, result?: unknown, error?: string) => {
      extWs.send(JSON.stringify({ type: "rpc_response", id: msg.id, ok, result, error }));
    };

    switch (msg.action) {
      case "list_tabs":
        if (failListTabs) {
          reply(false, undefined, "Simulated list_tabs error");
        } else {
          reply(true, [sampleTab]);
        }
        return;
      case "get_active_tab":
        reply(true, sampleTab);
        return;
      case "new_tab":
        reply(true, {
          id: 101,
          windowId: 1,
          title: "New Tab",
          url: String(params.url ?? "about:blank"),
          active: Boolean(params.active),
          managedByJarvis: params.headless !== false && params.active !== true,
        });
        return;
      case "close_tab":
        reply(true, { closed: true, tabId: params.tabId ?? 101, groupClosed: true, remainingInGroup: 0 });
        return;
      case "switch_tab":
        reply(true, { ...sampleTab, id: Number(params.tabId ?? 42), active: true });
        return;
      case "navigate":
      case "go_back":
      case "go_forward":
      case "reload":
        reply(true, { ...sampleTab, url: typeof params.url === "string" ? params.url : sampleTab.url });
        return;
      case "read_page":
        reply(true, {
          tabId: Number(params.tabId ?? 42),
          url: sampleTab.url,
          title: sampleTab.title,
          viewport: { width: 1280, height: 720, scrollX: 0, scrollY: 0, scrollHeight: 2000 },
          text: params.includeText === false ? "" : "Conteudo visivel da pagina de teste",
          elements: [
            {
              ref: "ref_1",
              tag: "button",
              text: "Enviar",
              rect: { x: 100, y: 200, width: 80, height: 32 },
            },
          ],
        });
        return;
      case "click":
        reply(true, { clicked: true, ref: params.ref, x: params.x, y: params.y });
        return;
      case "type":
        reply(true, { ok: true, typedLength: String(params.text ?? "").length, clearFirst: Boolean(params.clearFirst) });
        return;
      case "press_key":
        reply(true, { pressed: params.key, ctrl: Boolean(params.ctrl), shift: Boolean(params.shift) });
        return;
      case "hover":
        reply(true, { ok: true, hovered: true, ref: params.ref, x: params.x, y: params.y });
        return;
      case "scroll":
        reply(true, { ok: true, direction: params.direction ?? "down", scrollY: 600 });
        return;
      case "select_option":
        reply(true, { ok: true, selectedValue: params.value, selectedText: params.label ?? params.value });
        return;
      case "upload_file":
        reply(true, { attached: true, fileCount: Array.isArray(params.files) ? params.files.length : 0 });
        return;
      case "wait_for":
        reply(true, { waitedMs: params.ms ?? 0, matched: Boolean(params.text || params.selector) });
        return;
      case "screenshot": {
        const b64 = Buffer.from("fake-png-bytes").toString("base64");
        const mimeType = params.format === "png" ? "image/png" : "image/jpeg";
        reply(true, {
          dataBase64: b64,
          dataUrl: `data:${mimeType};base64,${b64}`,
          mimeType,
          width: 1280,
          height: 720,
          url: sampleTab.url,
          title: sampleTab.title,
        });
        return;
      }
      case "evaluate_js":
        reply(true, { value: 42 });
        return;
      case "get_console_logs":
        reply(true, [{ timestamp: Date.now(), level: "error", text: "Console boom" }]);
        return;
      case "get_network_requests": {
        const all = [
          { timestamp: Date.now(), requestId: "r1", method: "GET", url: "https://automatiza-ai.com/ok", status: 200 },
          {
            timestamp: Date.now(),
            requestId: "r2",
            method: "POST",
            url: "https://automatiza-ai.com/fail",
            status: 500,
            failed: true,
          },
        ];
        reply(true, params.failedOnly ? all.filter((r) => r.failed || (r.status ?? 0) >= 400) : all);
        return;
      }
      case "list_media":
        reply(true, {
          tabId: Number(params.tabId ?? 42),
          pageUrl: sampleTab.url,
          pageTitle: sampleTab.title,
          drmDetectedOnPage: false,
          items: [
            {
              id: "net_1",
              tabId: Number(params.tabId ?? 42),
              url: "https://cdn.example.com/demo.mp4",
              kind: "direct",
              source: "network",
              timestamp: Date.now(),
            },
          ],
        });
        return;
      case "download_media":
        reply(true, {
          downloadId: 777,
          filename: `${String(params.subfolder ?? "jarvis-lite-media")}/${String(params.filename ?? "demo.mp4")}`,
          state: "started",
        });
        return;
      default:
        reply(true, { ok: true });
    }
  });

  extWs.send(
    JSON.stringify({
      type: "extension_hello",
      version: "1.2.1",
      paused: false,
      tabs: [sampleTab],
    }),
  );
  await new Promise((r) => setTimeout(r, 80));

  const callMcp = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await fetch(mcpUrl, {
      method: "POST",
      headers: { ...authHeaders, Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: Math.floor(Math.random() * 100_000),
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    assert.equal(res.status, 200);
    return parseMcpResponse(await res.text()) as {
      result: { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; isError?: boolean };
    };
  };

  try {
    // 1. Test ALL 24 antigravity-chrome MCP tools + 2 retrocompatible aliases
    const activeTabRes = await callMcp("chrome_get_active_tab");
    assert.ok(!activeTabRes.result.isError);
    assert.equal(JSON.parse(activeTabRes.result.content[0]!.text!).id, 42);

    const activeNewTab = await callMcp("chrome_new_tab", { url: "https://open.example.com", active: true });
    assert.ok(!activeNewTab.result.isError);
    const activeNewTabRpc = recordedRpcs.find((r) => r.action === "new_tab" && r.params.url === "https://open.example.com");
    assert.equal(activeNewTabRpc?.params.active, true);
    assert.equal(activeNewTabRpc?.params.headless, false);

    const switchRes = await callMcp("chrome_switch_tab", { tabId: 42, focusWindow: true });
    assert.ok(!switchRes.result.isError);
    assert.equal(recordedRpcs.find((r) => r.action === "switch_tab")?.params.focusWindow, true);

    assert.ok(!(await callMcp("chrome_navigate", { tabId: 42, url: "https://automatiza-ai.com/docs" })).result.isError);
    assert.ok(!(await callMcp("chrome_go_back", { tabId: 42 })).result.isError);
    assert.ok(!(await callMcp("chrome_go_forward", { tabId: 42 })).result.isError);

    const reloadRes = await callMcp("chrome_reload", { tabId: 42, bypassCache: true });
    assert.ok(!reloadRes.result.isError);
    assert.equal(recordedRpcs.find((r) => r.action === "reload")?.params.bypassCache, true);

    // chrome_read_page with includeText: true vs includeText: false
    const readWithText = await callMcp("chrome_read_page", { tabId: 42, maxElements: 250, includeText: true });
    assert.ok(!readWithText.result.isError);
    assert.match(readWithText.result.content[0]!.text!, /Conteudo visivel da pagina de teste/);

    const readNoText = await callMcp("chrome_read_page", { tabId: 42, includeText: false });
    assert.ok(!readNoText.result.isError);
    assert.doesNotMatch(readNoText.result.content[0]!.text!, /--- TEXTO DA PÁGINA ---/);
    assert.equal(recordedRpcs.filter((r) => r.action === "read_page").at(-1)?.params.includeText, false);

    assert.ok(!(await callMcp("chrome_click", { tabId: 42, ref: "ref_1", doubleClick: true })).result.isError);

    // chrome_type supports both clearFirst (antigravity-chrome) and clear (jarvis-lite)
    assert.ok(!(await callMcp("chrome_type", { tabId: 42, ref: "ref_1", text: "ola", clearFirst: true, pressEnter: true })).result.isError);
    assert.equal(recordedRpcs.filter((r) => r.action === "type").at(-1)?.params.clearFirst, true);
    assert.ok(!(await callMcp("chrome_type", { tabId: 42, selector: "input", text: "mundo", clear: true })).result.isError);
    assert.equal(recordedRpcs.filter((r) => r.action === "type").at(-1)?.params.clearFirst, true);

    // chrome_press_key with modifiers
    assert.ok(!(await callMcp("chrome_press_key", { tabId: 42, key: "a", ctrl: true, shift: true })).result.isError);
    const keyRpc = recordedRpcs.filter((r) => r.action === "press_key").at(-1);
    assert.equal(keyRpc?.params.ctrl, true);
    assert.equal(keyRpc?.params.shift, true);

    // chrome_hover
    const hoverRes = await callMcp("chrome_hover", { tabId: 42, ref: "ref_1" });
    assert.ok(!hoverRes.result.isError);
    assert.equal(JSON.parse(hoverRes.result.content[0]!.text!).hovered, true);

    // chrome_scroll with left/right/top/bottom/deltaY/toRef/selector
    assert.ok(!(await callMcp("chrome_scroll", { tabId: 42, direction: "left", amount: 300 })).result.isError);
    assert.ok(!(await callMcp("chrome_scroll", { tabId: 42, direction: "bottom" })).result.isError);
    assert.ok(!(await callMcp("chrome_scroll", { tabId: 42, deltaY: 450, x: 200, y: 200 })).result.isError);
    assert.ok(!(await callMcp("chrome_scroll", { tabId: 42, toRef: "ref_1" })).result.isError);
    assert.ok(!(await callMcp("chrome_scroll", { tabId: 42, selector: "#footer" })).result.isError);

    // chrome_select_option with label and value
    assert.ok(!(await callMcp("chrome_select_option", { tabId: 42, ref: "ref_1", value: "br" })).result.isError);
    assert.ok(!(await callMcp("chrome_select_option", { tabId: 42, ref: "ref_1", label: "Brasil" })).result.isError);
    assert.equal(recordedRpcs.filter((r) => r.action === "select_option").at(-1)?.params.value, "Brasil");

    // chrome_upload_file sandbox blocks ~/.ssh/id_rsa, allows real file in tmpHome
    const blockedUpload = await callMcp("chrome_upload_file", {
      tabId: 42,
      files: [path.join(os.homedir(), ".ssh", "id_rsa")],
    });
    assert.equal(blockedUpload.result.isError, true);

    const sampleUploadFile = path.join(tmpHome, "upload-ok.txt");
    fs.writeFileSync(sampleUploadFile, "hello jarvis", "utf8");
    const okUpload = await callMcp("chrome_upload_file", { tabId: 42, files: [sampleUploadFile] });
    assert.ok(!okUpload.result.isError);
    assert.equal(JSON.parse(okUpload.result.content[0]!.text!).attached, true);

    // chrome_wait_for with ms
    const waitRes = await callMcp("chrome_wait_for", { tabId: 42, ms: 150 });
    assert.ok(!waitRes.result.isError);
    assert.equal(JSON.parse(waitRes.result.content[0]!.text!).waitedMs, 150);

    // chrome_screenshot with png + quality + fullPage
    const shotRes = await callMcp("chrome_screenshot", { tabId: 42, format: "png", quality: 90, fullPage: true });
    assert.ok(!shotRes.result.isError);
    assert.equal(shotRes.result.content[1]?.mimeType, "image/png");
    const shotRpc = recordedRpcs.filter((r) => r.action === "screenshot").at(-1);
    assert.equal(shotRpc?.params.format, "png");
    assert.equal(shotRpc?.params.quality, 90);
    assert.equal(shotRpc?.params.fullPage, true);

    // chrome_evaluate_js blocked by default, succeeds when allowJsEval enabled via PUT /api/permissions
    const jsBlocked = await callMcp("chrome_evaluate_js", { tabId: 42, expression: "21*2" });
    assert.equal(jsBlocked.result.isError, true);
    const putPermRes = await fetch(`http://127.0.0.1:${port}/api/permissions`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ allowJsEval: true }),
    });
    assert.equal(putPermRes.status, 200);
    const jsOk = await callMcp("chrome_evaluate_js", { tabId: 42, expression: "21*2" });
    assert.ok(!jsOk.result.isError);
    assert.equal(JSON.parse(jsOk.result.content[0]!.text!).value, 42);

    // chrome_get_console_logs & chrome_get_network_requests (with failedOnly)
    const consoleRes = await callMcp("chrome_get_console_logs", { tabId: 42, limit: 20 });
    assert.ok(!consoleRes.result.isError);
    assert.equal(JSON.parse(consoleRes.result.content[0]!.text!)[0].text, "Console boom");

    const netFailedRes = await callMcp("chrome_get_network_requests", { tabId: 42, failedOnly: true, limit: 10 });
    assert.ok(!netFailedRes.result.isError);
    const netFailed = JSON.parse(netFailedRes.result.content[0]!.text!) as Array<{ status: number }>;
    assert.equal(netFailed.length, 1);
    assert.equal(netFailed[0]!.status, 500);

    // chrome_list_media & chrome_download_media
    const listMediaRes = await callMcp("chrome_list_media", { tabId: 42 });
    assert.ok(!listMediaRes.result.isError);
    assert.equal(JSON.parse(listMediaRes.result.content[0]!.text!).items[0].url, "https://cdn.example.com/demo.mp4");

    const dlMediaRes = await callMcp("chrome_download_media", {
      url: "https://cdn.example.com/demo.mp4",
      filename: "clip",
      subfolder: "my-clips",
      referer: "https://automatiza-ai.com",
      tabId: 42,
    });
    assert.ok(!dlMediaRes.result.isError);
    const dlBody = JSON.parse(dlMediaRes.result.content[0]!.text!) as { ok: boolean; downloadId: number; filename: string };
    assert.equal(dlBody.ok, true);
    assert.equal(dlBody.downloadId, 777);
    assert.equal(dlBody.filename, "my-clips/clip");

    // Retrocompatible aliases still work
    assert.ok(!(await callMcp("chrome_diagnostics", { tabId: 42, kind: "console", limit: 10 })).result.isError);
    const aliasMediaRes = await callMcp("chrome_media", { action: "list", tabId: 42 });
    assert.ok(!aliasMediaRes.result.isError);
    assert.equal(JSON.parse(aliasMediaRes.result.content[0]!.text!).count, 1);

    assert.ok(!(await callMcp("chrome_close_tab", { tabId: 101 })).result.isError);

    // 2. HTTP Debug Endpoints Parity
    // GET /api/tabs (live + fallback to cached tabs)
    const tabsLiveRes = await fetch(`http://127.0.0.1:${port}/api/tabs`, { headers: authHeaders });
    assert.equal(tabsLiveRes.status, 200);
    assert.equal(((await tabsLiveRes.json()) as { tabs: Array<{ id: number }> }).tabs[0]?.id, 42);

    failListTabs = true;
    const tabsFallbackRes = await fetch(`http://127.0.0.1:${port}/api/tabs`, { headers: authHeaders });
    assert.equal(tabsFallbackRes.status, 200);
    assert.equal(((await tabsFallbackRes.json()) as { tabs: Array<{ id: number }> }).tabs[0]?.id, 42);
    failListTabs = false;

    // GET /api/actions
    const actionsRes = await fetch(`http://127.0.0.1:${port}/api/actions`, { headers: authHeaders });
    assert.equal(actionsRes.status, 200);
    const actionsBody = (await actionsRes.json()) as { actions: Array<{ action: string }> };
    assert.ok(Array.isArray(actionsBody.actions) && actionsBody.actions.length > 0);

    // GET /api/media?tabId=42
    const mediaHttpRes = await fetch(`http://127.0.0.1:${port}/api/media?tabId=42`, { headers: authHeaders });
    assert.equal(mediaHttpRes.status, 200);
    const mediaHttpBody = (await mediaHttpRes.json()) as { tabId: number; items: Array<{ url: string }> };
    assert.equal(mediaHttpBody.tabId, 42);
    assert.equal(mediaHttpBody.items[0]?.url, "https://cdn.example.com/demo.mp4");

    const badMediaTabRes = await fetch(`http://127.0.0.1:${port}/api/media?tabId=abc`, { headers: authHeaders });
    assert.equal(badMediaTabRes.status, 400);

    // POST /api/media/download
    const badDlRes = await fetch(`http://127.0.0.1:${port}/api/media/download`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(badDlRes.status, 400);

    const httpDlRes = await fetch(`http://127.0.0.1:${port}/api/media/download`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ url: "https://cdn.example.com/demo.mp4", filename: "http-clip.mp4", subfolder: "debug" }),
    });
    assert.equal(httpDlRes.status, 200);
    const httpDlBody = (await httpDlRes.json()) as { ok: boolean; downloadId: number; filename: string };
    assert.equal(httpDlBody.ok, true);
    assert.equal(httpDlBody.downloadId, 777);
    assert.equal(httpDlBody.filename, "debug/http-clip.mp4");

    // POST /api/rpc (success, invalid action, upload sandbox, anti-CSRF cross-site block, unauth block, text/plain block)
    const rpcRes = await fetch(`http://127.0.0.1:${port}/api/rpc`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ action: "get_network_requests", params: { tabId: 42, failedOnly: true, limit: 10 } }),
    });
    assert.equal(rpcRes.status, 200);
    const rpcBody = (await rpcRes.json()) as { ok: boolean; result: Array<{ status: number }> };
    assert.equal(rpcBody.ok, true);
    assert.equal(rpcBody.result.length, 1);
    assert.equal(rpcBody.result[0]?.status, 500);

    const rpcBadAction = await fetch(`http://127.0.0.1:${port}/api/rpc`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ action: "non_existent_action", params: {} }),
    });
    assert.equal(rpcBadAction.status, 400);

    const rpcEvilOrigin = await fetch(`http://127.0.0.1:${port}/api/rpc`, {
      method: "POST",
      headers: {
        ...authHeaders,
        Origin: "https://evil.example.com",
        "Sec-Fetch-Site": "cross-site",
      },
      body: JSON.stringify({ action: "list_tabs", params: {} }),
    });
    assert.equal(rpcEvilOrigin.status, 403, "Anti-CSRF MUST block cross-site POST /api/rpc");

    const rpcTextPlain = await fetch(`http://127.0.0.1:${port}/api/rpc`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "text/plain" },
      body: JSON.stringify({ action: "list_tabs", params: {} }),
    });
    assert.equal(rpcTextPlain.status, 415, "Anti-CSRF MUST reject text/plain POST /api/rpc");

    const rpcNoAuth = await fetch(`http://127.0.0.1:${port}/api/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "list_tabs", params: {} }),
    });
    assert.equal(rpcNoAuth.status, 401, "POST /api/rpc MUST require Jarvis token");

    const rpcUploadBlocked = await fetch(`http://127.0.0.1:${port}/api/rpc`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ action: "upload_file", params: { files: [path.join(os.homedir(), ".ssh", "id_rsa")] } }),
    });
    assert.equal(rpcUploadBlocked.status, 403, "POST /api/rpc upload_file MUST enforce upload sandbox");

    // 3. WebSocket /ws/sidepanel alias connects to panel stream & receives initial status
    const sidepanelWs = new WebSocket(`ws://127.0.0.1:${port}/ws/sidepanel?token=${encodeURIComponent(token)}`);
    const sidepanelMsg = await new Promise<{ type: string; extensionConnected?: boolean }>((resolve, reject) => {
      sidepanelWs.once("message", (raw) => resolve(JSON.parse(String(raw))));
      sidepanelWs.once("error", reject);
    });
    assert.equal(sidepanelMsg.type, "status");
    assert.equal(sidepanelMsg.extensionConnected, true);
    sidepanelWs.close();
  } finally {
    extWs.close();
    await recorder.stop();
    await desktop.stop();
    await whatsapp.stop();
    await srv.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
  }
});
