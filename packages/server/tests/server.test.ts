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

    // 4. Authenticated Extension WebSocket + MCP tools/list -> 26 consolidated tools
    const extWs = new WebSocket(`ws://127.0.0.1:${port}/ws/extension?token=${encodeURIComponent(token)}`);
    await new Promise<void>((resolve, reject) => {
      extWs.once("open", () => resolve());
      extWs.once("error", reject);
    });
    extWs.send(
      JSON.stringify({
        type: "extension_hello",
        version: "1.1.1",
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

    // 3c. POST /api/mcp/install alias configures ~/.gemini/antigravity/mcp_config.json cleanly
    const mcpInstallRes = await fetch(`http://127.0.0.1:${port}/api/mcp/install`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ clientId: "antigravity" }),
    });
    assert.equal(mcpInstallRes.status, 200);
    const agyCfgPath = path.join(tmpUserHome, ".gemini", "antigravity", "mcp_config.json");
    const agyCfg = JSON.parse(fs.readFileSync(agyCfgPath, "utf8")) as {
      mcpServers: { jarvis: { serverUrl: string; headers: { Authorization: string } } };
    };
    assert.equal(agyCfg.mcpServers.jarvis.serverUrl, mcpUrl);
    assert.equal(agyCfg.mcpServers.jarvis.headers.Authorization, `Bearer ${token}`);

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
