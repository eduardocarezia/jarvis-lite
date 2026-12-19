// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as TOML from "smol-toml";
import type { ConnectedMcpClientInfo, McpClientId, McpClientTarget } from "@jarvis-lite/shared";
import { resolveDefaultJarvisHome, resolveVisibleExtensionDir } from "./paths.js";

/**
 * Pure-TS JSONC parser (strips //, /* *\/ comments & trailing commas safely without touching strings like "http://...").
 * Avoids UMD dynamic require() failures in esbuild standalone bundles.
 */
export function parseJsoncSafe(raw: string): unknown {
  let out = "";
  let i = 0;
  const n = raw.length;
  let inString = false;
  let escaped = false;

  while (i < n) {
    const ch = raw[i]!;
    const next = i + 1 < n ? raw[i + 1] : "";

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    // Line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && raw[i] !== "\n" && raw[i] !== "\r") i += 1;
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < n && !(raw[i] === "*" && raw[i + 1] === "/")) i += 1;
      i = Math.min(n, i + 2);
      continue;
    }

    out += ch;
    i += 1;
  }

  // Strip trailing commas before } or ] outside strings
  let cleaned = "";
  inString = false;
  escaped = false;
  for (let j = 0; j < out.length; j += 1) {
    const ch = out[j]!;
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k]!)) k += 1;
      if (k < out.length && (out[k] === "}" || out[k] === "]")) {
        continue;
      }
    }
    cleaned += ch;
  }

  return JSON.parse(cleaned);
}

export interface McpInstallerOptions {
  homeDir?: string;
  userHome?: string;
  extensionDir?: string;
  mcpUrl: string;
  port: number;
  gatewayToken: string;
  extensionSourceDir?: string;
  whatsappBinaryPath?: string | null;
}

interface ClientSpec {
  id: McpClientId;
  name: string;
  transport: "http" | "stdio";
  configPath: string;
  extraSyncPaths?: string[];
  detectPaths: string[];
  rootKey: "mcpServers" | "servers";
  urlField: "serverUrl" | "url";
  note?: string;
}

export class McpInstallerService {
  private readonly homeDir: string;
  private readonly userHome: string;
  private readonly mcpUrl: string;
  private readonly port: number;
  private readonly gatewayToken: string;
  private readonly extensionDir: string;
  private readonly mcpBinPath: string;
  private readonly liveClients = new Map<string, ConnectedMcpClientInfo>();

  constructor(opts: McpInstallerOptions) {
    this.userHome = opts.userHome ?? os.homedir();
    this.homeDir = opts.homeDir ?? resolveDefaultJarvisHome();
    this.mcpUrl = opts.mcpUrl;
    this.port = opts.port;
    this.gatewayToken = opts.gatewayToken;
    this.extensionDir = opts.extensionDir ?? resolveVisibleExtensionDir(this.homeDir);

    // Run MCP stdio binary directly from its installed location when possible (avoids EBUSY on Windows — GAP-12)
    const ext = process.platform === "win32" ? ".exe" : "";
    if (opts.whatsappBinaryPath && fs.existsSync(opts.whatsappBinaryPath)) {
      this.mcpBinPath = path.resolve(opts.whatsappBinaryPath);
    } else {
      this.mcpBinPath = path.join(this.homeDir, "bin", `jarvis-lite-whatsapp${ext}`);
    }

    this.stageExtension(opts.extensionSourceDir);
  }

  getExtensionDir(): string {
    return this.extensionDir;
  }

  getStdioSpec(): { command: string; args: string[] } {
    if (fs.existsSync(this.mcpBinPath)) {
      return {
        command: this.mcpBinPath,
        args: ["mcp-stdio"],
      };
    }
    const here = path.dirname(fileURLToPath(import.meta.url));
    const fallbackJs = path.resolve(here, "../mcp-stdio.js");
    return {
      command: "node",
      args: [fallbackJs],
    };
  }

  /**
   * Generates the copy-paste prompt that instructs the user's own AI harness to:
   * 1) Verify MCP connectivity,
   * 2) Automatically install the Jarvis Chrome extension using Jarvis's PC control tools,
   * 3) Optionally wire a custom bridge for the Chrome Sidebar!
   */
  buildGuidedSetupPrompt(bridgesDir: string, bridgeProtocolPath: string): string {
    const extPath = this.extensionDir;
    const isMac = process.platform === "darwin";
    return [
      "Acabei de conectar o MCP do Jarvis neste computador. Faça a configuração guiada completa agora:",
      "1. Chame `pc_apps` com `action: \"setup_chrome_extension_guide\"` e verifique se `chrome_list_tabs` já está conectado.",
      `2. Se a extensão do Chrome ainda não estiver conectada, use as ferramentas do Jarvis (\`pc_apps\`, \`pc_inspect\`, \`pc_interact\`) para abrir o Google Chrome em \`chrome://extensions\`, ativar o 'Modo do desenvolvedor', clicar em 'Carregar sem compactação' e selecionar esta pasta visível: ${extPath}${isMac ? " (no seletor do macOS, use Cmd+Shift+G para colar o caminho e aperte Enter)" : " (cole o caminho na barra de endereço do Explorer e aperte Enter)"}.`,
      "3. Assim que carregar, chame `chrome_list_tabs` para confirmar que o Chrome conectou ao vivo.",
      `4. Por fim, verifique se meu harness atual já está nos bridges pré-configurados em \`${bridgesDir}\`; se não estiver, leia \`${bridgeProtocolPath}\` e crie o bridge para eu poder mandar demandas direto pela Sidebar do Chrome.`,
    ].join("\n");
  }

  recordLiveClient(clientName: string, clientVersion?: string): ConnectedMcpClientInfo[] {
    const cleanName = clientName.trim() || "Cliente MCP";
    this.liveClients.set(cleanName.toLowerCase(), {
      clientName: cleanName,
      clientVersion,
      lastSeenAt: new Date().toISOString(),
    });
    return this.getConnectedClients();
  }

  getConnectedClients(): ConnectedMcpClientInfo[] {
    return [...this.liveClients.values()];
  }

  private stageExtension(explicitSource?: string): void {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      explicitSource,
      process.env.JARVIS_LITE_EXT_DIR,
      path.resolve(process.cwd(), "packages/extension/dist"),
      path.resolve(here, "../../../extension/dist"),
      path.resolve(here, "../chrome-extension"),
      path.resolve(here, "chrome-extension"),
    ].filter((p): p is string => Boolean(p && p.trim()));

    for (const src of candidates) {
      if (fs.existsSync(path.join(src, "manifest.json"))) {
        try {
          fs.mkdirSync(this.extensionDir, { recursive: true });
          fs.cpSync(src, this.extensionDir, { recursive: true, force: true });
          // Write local gateway auth config inside the staged extension folder (GAP-01 anti-CSWSH!)
          fs.writeFileSync(
            path.join(this.extensionDir, "gateway-config.json"),
            JSON.stringify(
              {
                port: this.port,
                mcpUrl: this.mcpUrl,
                token: this.gatewayToken,
                updatedAt: new Date().toISOString(),
              },
              null,
              2,
            ) + "\n",
            "utf8",
          );
        } catch {
          // best effort
        }
        return;
      }
    }
  }

  /**
   * Detects Windows MSIX / Microsoft Store sandboxed Claude Desktop config path (GAP-12 / WIN-12).
   */
  private detectWindowsClaudeMsixConfigPath(localAppData: string): string | null {
    if (process.platform !== "win32") return null;
    const packagesDir = path.join(localAppData, "Packages");
    if (!fs.existsSync(packagesDir)) return null;
    try {
      const dirs = fs.readdirSync(packagesDir);
      const claudePkg = dirs.find((d) => d.startsWith("Claude_"));
      if (claudePkg) {
        return path.join(packagesDir, claudePkg, "LocalCache", "Roaming", "Claude", "claude_desktop_config.json");
      }
    } catch {
      // ignore
    }
    return null;
  }

  private clientSpecs(): ClientSpec[] {
    const h = this.userHome;
    const localAppData = process.env.LOCALAPPDATA || path.join(h, "AppData", "Local");
    const appData = process.env.APPDATA || path.join(h, "AppData", "Roaming");
    const programFiles = process.env.PROGRAMFILES || "C:\\Program Files";
    const programFilesX86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";

    const winClaudeMsix = this.detectWindowsClaudeMsixConfigPath(localAppData);
    const classicWinClaude = path.join(appData, "Claude", "claude_desktop_config.json");
    const claudeDesktopPath =
      process.platform === "darwin"
        ? path.join(h, "Library", "Application Support", "Claude", "claude_desktop_config.json")
        : process.platform === "win32"
          ? winClaudeMsix || classicWinClaude
          : path.join(h, ".config", "Claude", "claude_desktop_config.json");

    const vsCodeUserDir =
      process.platform === "darwin"
        ? path.join(h, "Library", "Application Support", "Code", "User")
        : process.platform === "win32"
          ? path.join(appData, "Code", "User")
          : path.join(h, ".config", "Code", "User");

    return [
      {
        id: "antigravity",
        name: "Antigravity (App)",
        transport: "stdio",
        configPath: path.join(h, ".gemini", "antigravity", "mcp_config.json"),
        detectPaths: [
          path.join(h, ".gemini", "antigravity"),
          path.join(h, ".gemini", "antigravity-cli"),
          "/Applications/Antigravity.app",
          path.join(h, "Applications", "Antigravity.app"),
          path.join(h, ".local", "bin", "agy"),
          path.join(localAppData, "Programs", "Antigravity", "Antigravity.exe"),
          path.join(localAppData, "Antigravity", "Antigravity.exe"),
          path.join(programFiles, "Antigravity", "Antigravity.exe"),
          path.join(programFilesX86, "Antigravity", "Antigravity.exe"),
          path.join(localAppData, "agy", "bin", "agy.exe"),
        ],
        rootKey: "mcpServers",
        urlField: "serverUrl",
      },
      {
        id: "claude_desktop",
        name: "Claude Desktop",
        transport: "stdio",
        configPath: claudeDesktopPath,
        extraSyncPaths: winClaudeMsix ? [classicWinClaude] : undefined,
        detectPaths: [
          path.dirname(claudeDesktopPath),
          "/Applications/Claude.app",
          path.join(localAppData, "AnthropicClaude"),
          ...(winClaudeMsix ? [path.dirname(winClaudeMsix)] : []),
        ],
        rootKey: "mcpServers",
        urlField: "url",
        note: winClaudeMsix ? "Microsoft Store (MSIX) detectado" : undefined,
      },
      {
        id: "claude_code",
        name: "Claude Code",
        transport: "stdio",
        configPath: path.join(h, ".claude.json"),
        detectPaths: [path.join(h, ".claude"), path.join(h, ".claude.json")],
        rootKey: "mcpServers",
        urlField: "url",
      },
      {
        id: "cursor",
        name: "Cursor",
        transport: "stdio",
        configPath: path.join(h, ".cursor", "mcp.json"),
        detectPaths: [
          path.join(h, ".cursor"),
          "/Applications/Cursor.app",
          path.join(localAppData, "Programs", "cursor", "Cursor.exe"),
        ],
        rootKey: "mcpServers",
        urlField: "url",
      },
      {
        id: "windsurf",
        name: "Windsurf",
        transport: "stdio",
        configPath: path.join(h, ".codeium", "windsurf", "mcp_config.json"),
        detectPaths: [
          path.join(h, ".codeium", "windsurf"),
          "/Applications/Windsurf.app",
          path.join(localAppData, "Programs", "Windsurf", "Windsurf.exe"),
        ],
        rootKey: "mcpServers",
        urlField: "serverUrl",
      },
      {
        id: "codex",
        name: "Codex",
        transport: "stdio",
        configPath: path.join(h, ".codex", "config.toml"),
        detectPaths: [path.join(h, ".codex")],
        rootKey: "mcpServers",
        urlField: "url",
      },
      {
        id: "vscode",
        name: "VS Code",
        transport: "stdio",
        configPath: path.join(vsCodeUserDir, "mcp.json"),
        detectPaths: [
          vsCodeUserDir,
          "/Applications/Visual Studio Code.app",
          path.join(localAppData, "Programs", "Microsoft VS Code", "Code.exe"),
        ],
        rootKey: "servers",
        urlField: "url",
      },
    ];
  }

  private matchesLiveClient(specId: McpClientId): ConnectedMcpClientInfo | undefined {
    const patterns: Record<McpClientId, string[]> = {
      antigravity: ["antigravity", "agy", "gemini-coder"],
      claude_desktop: ["claude-ai", "claude desktop", "claude"],
      claude_code: ["claude-code", "claude code"],
      cursor: ["cursor"],
      windsurf: ["windsurf", "codeium"],
      codex: ["codex", "openai"],
      vscode: ["visual studio code", "vscode", "copilot"],
    };
    const pats = patterns[specId] ?? [];
    for (const live of this.liveClients.values()) {
      const lower = live.clientName.toLowerCase();
      if (pats.some((p) => lower.includes(p))) return live;
    }
    return undefined;
  }

  listClients(): McpClientTarget[] {
    return this.clientSpecs().map((spec) => {
      const detected = spec.detectPaths.some((p) => fs.existsSync(p));
      let configured = false;
      if (fs.existsSync(spec.configPath)) {
        try {
          const text = fs.readFileSync(spec.configPath, "utf8");
          configured = text.includes('"jarvis"') || text.includes("[mcp_servers.jarvis]") || text.includes("jarvis-lite");
        } catch {
          configured = false;
        }
      }
      const live = this.matchesLiveClient(spec.id);
      return {
        id: spec.id,
        name: spec.name,
        transport: spec.transport,
        configPath: spec.configPath,
        detected,
        configured,
        liveConnected: Boolean(live),
        lastSeenAt: live?.lastSeenAt,
        note: spec.note,
      };
    });
  }

  configureClient(clientId: McpClientId): { ok: boolean; configPath: string; message: string } {
    const spec = this.clientSpecs().find((s) => s.id === clientId);
    if (!spec) {
      throw new Error(`Cliente MCP desconhecido: ${clientId}`);
    }

    const targets = [spec.configPath, ...(spec.extraSyncPaths ?? [])];
    for (const targetPath of targets) {
      this.writeClientConfig(spec, targetPath);
    }

    return {
      ok: true,
      configPath: spec.configPath,
      message: `Jarvis configurado em ${spec.name}! Reinicie o app para ver o selo 'Conectado ao vivo'.`,
    };
  }

  private writeClientConfig(spec: ClientSpec, targetPath: string): void {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    if (fs.existsSync(targetPath)) {
      fs.copyFileSync(targetPath, `${targetPath}.jarvis.bak`);
    }

    if (spec.id === "codex") {
      let parsed: Record<string, unknown> = {};
      if (fs.existsSync(targetPath)) {
        const raw = fs.readFileSync(targetPath, "utf8").trim();
        if (raw) {
          try {
            parsed = TOML.parse(raw) as Record<string, unknown>;
          } catch {
            parsed = {};
          }
        }
      }
      const servers =
        parsed.mcp_servers && typeof parsed.mcp_servers === "object"
          ? { ...(parsed.mcp_servers as Record<string, unknown>) }
          : {};
      delete servers["jarvis-lite"];
      const stdio = this.getStdioSpec();
      servers.jarvis = {
        command: stdio.command,
        args: stdio.args,
        startup_timeout_sec: 30,
        tool_timeout_sec: 120,
      };
      parsed.mcp_servers = servers;
      fs.writeFileSync(targetPath, TOML.stringify(parsed) + "\n", "utf8");
      return;
    }

    let root: Record<string, unknown> = {};
    if (fs.existsSync(targetPath)) {
      const raw = fs.readFileSync(targetPath, "utf8").trim();
      if (raw) {
        const parsed = parseJsoncSafe(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          root = parsed as Record<string, unknown>;
        }
      }
    }

    const bucketKey = spec.rootKey;
    const existingBucket = root[bucketKey];
    const servers =
      existingBucket && typeof existingBucket === "object" && !Array.isArray(existingBucket)
        ? { ...(existingBucket as Record<string, unknown>) }
        : {};

    // Upgrade legacy "jarvis-lite" entry cleanly to "jarvis"
    delete servers["jarvis-lite"];

    if (spec.transport === "stdio") {
      const stdio = this.getStdioSpec();
      servers.jarvis =
        spec.id === "vscode"
          ? {
              type: "stdio",
              command: stdio.command,
              args: stdio.args,
            }
          : {
              command: stdio.command,
              args: stdio.args,
            };
    } else if (spec.id === "claude_code" || spec.id === "vscode") {
      servers.jarvis = {
        type: "http",
        url: this.mcpUrl,
        headers: {
          Authorization: `Bearer ${this.gatewayToken}`,
        },
      };
    } else {
      servers.jarvis = {
        [spec.urlField]: this.mcpUrl,
        headers: {
          Authorization: `Bearer ${this.gatewayToken}`,
        },
      };
    }

    root[bucketKey] = servers;
    fs.writeFileSync(targetPath, JSON.stringify(root, null, 2) + "\n", "utf8");
  }

  /**
   * Detects installed Chromium browser (Chrome, Edge, Brave, Arc) and opens its extensions page (GAP-20).
   */
  openChromeExtensions(): Promise<{ ok: boolean; browser: string }> {
    return new Promise((resolve) => {
      if (process.platform === "darwin") {
        const macBrowsers = [
          { name: "Google Chrome", app: "/Applications/Google Chrome.app", url: "chrome://extensions" },
          { name: "Brave Browser", app: "/Applications/Brave Browser.app", url: "brave://extensions" },
          { name: "Microsoft Edge", app: "/Applications/Microsoft Edge.app", url: "edge://extensions" },
          { name: "Arc", app: "/Applications/Arc.app", url: "arc://extensions" },
        ];
        const found = macBrowsers.find((b) => fs.existsSync(b.app)) ?? macBrowsers[0]!;
        execFile("open", ["-a", found.name, found.url], (err) => resolve({ ok: !err, browser: found.name }));
        return;
      }
      if (process.platform === "win32") {
        const pf = process.env.PROGRAMFILES || "C:\\Program Files";
        const pf86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
        const la = process.env.LOCALAPPDATA || path.join(this.userHome, "AppData", "Local");
        const winBrowsers = [
          { name: "Google Chrome", exe: path.join(pf, "Google/Chrome/Application/chrome.exe"), url: "chrome://extensions" },
          { name: "Google Chrome", exe: path.join(pf86, "Google/Chrome/Application/chrome.exe"), url: "chrome://extensions" },
          { name: "Google Chrome", exe: path.join(la, "Google/Chrome/Application/chrome.exe"), url: "chrome://extensions" },
          { name: "Brave Browser", exe: path.join(pf, "BraveSoftware/Brave-Browser/Application/brave.exe"), url: "brave://extensions" },
          { name: "Microsoft Edge", exe: path.join(pf86, "Microsoft/Edge/Application/msedge.exe"), url: "edge://extensions" },
          { name: "Microsoft Edge", exe: path.join(pf, "Microsoft/Edge/Application/msedge.exe"), url: "edge://extensions" },
        ];
        const found = winBrowsers.find((b) => fs.existsSync(b.exe));
        if (found) {
          execFile(found.exe, [found.url], { windowsHide: true }, (err) => resolve({ ok: !err, browser: found.name }));
          return;
        }
        execFile("cmd", ["/c", "start", "", "chrome", "chrome://extensions"], { windowsHide: true }, (err) =>
          resolve({ ok: !err, browser: "Google Chrome" }),
        );
        return;
      }
      execFile("xdg-open", ["chrome://extensions"], (err) => resolve({ ok: !err, browser: "Chromium" }));
    });
  }

  revealFolder(dirPath: string): Promise<boolean> {
    fs.mkdirSync(dirPath, { recursive: true });
    return new Promise((resolve) => {
      if (process.platform === "darwin") {
        execFile("open", [dirPath], (err) => resolve(!err));
        return;
      }
      if (process.platform === "win32") {
        execFile("explorer", [dirPath], { windowsHide: true }, (err) => resolve(!err));
        return;
      }
      execFile("xdg-open", [dirPath], (err) => resolve(!err));
    });
  }

  revealExtensionFolder(): Promise<boolean> {
    return this.revealFolder(this.extensionDir);
  }
}
