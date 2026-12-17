// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { McpClientTarget } from "@jarvis-lite/shared";

export interface McpInstallerOptions {
  homeDir?: string;
  mcpUrl: string;
  extensionSourceDir?: string;
  whatsappBinaryPath?: string | null;
}

export class McpInstallerService {
  private readonly liteHome: string;
  private readonly userHome: string;
  private readonly mcpUrl: string;
  private readonly extensionDir: string;
  private readonly mcpBinPath: string;

  constructor(opts: McpInstallerOptions) {
    this.userHome = os.homedir();
    this.liteHome = opts.homeDir ?? (process.env.JARVIS_LITE_HOME || path.join(this.userHome, ".jarvis-lite"));
    this.mcpUrl = opts.mcpUrl;
    this.extensionDir = path.join(this.liteHome, "chrome-extension");
    const ext = process.platform === "win32" ? ".exe" : "";
    this.mcpBinPath = path.join(this.liteHome, "bin", `jarvis-lite-whatsapp${ext}`);

    this.stageExtension(opts.extensionSourceDir);
    this.stageMcpBinary(opts.whatsappBinaryPath);
  }

  getExtensionDir(): string {
    return this.extensionDir;
  }

  getStdioSpec(): { command: string; args: string[] } {
    if (fs.existsSync(this.mcpBinPath)) {
      return {
        command: this.mcpBinPath,
        args: ["mcp-stdio", "--url", this.mcpUrl],
      };
    }
    const here = path.dirname(fileURLToPath(import.meta.url));
    const fallbackJs = path.resolve(here, "../mcp-stdio.js");
    return {
      command: "node",
      args: [fallbackJs],
    };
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
        } catch {
          // best effort
        }
        return;
      }
    }
  }

  private stageMcpBinary(srcBin?: string | null): void {
    if (!srcBin || !fs.existsSync(srcBin)) return;
    if (path.resolve(srcBin) === path.resolve(this.mcpBinPath)) return;
    try {
      fs.mkdirSync(path.dirname(this.mcpBinPath), { recursive: true });
      fs.copyFileSync(srcBin, this.mcpBinPath);
      if (process.platform !== "win32") {
        fs.chmodSync(this.mcpBinPath, 0o755);
      }
    } catch {
      // best effort
    }
  }

  private clientSpecs(): Array<{
    id: McpClientTarget["id"];
    name: string;
    transport: "http" | "stdio";
    configPath: string;
    detectPaths: string[];
    urlField: "serverUrl" | "url";
  }> {
    const h = this.userHome;
    const localAppData = process.env.LOCALAPPDATA || path.join(h, "AppData/Local");
    const appData = process.env.APPDATA || path.join(h, "AppData/Roaming");
    const claudeDesktopPath =
      process.platform === "darwin"
        ? path.join(h, "Library/Application Support/Claude/claude_desktop_config.json")
        : process.platform === "win32"
          ? path.join(appData, "Claude/claude_desktop_config.json")
          : path.join(h, ".config/Claude/claude_desktop_config.json");

    return [
      {
        id: "antigravity",
        name: "Antigravity",
        transport: "http",
        configPath: path.join(h, ".gemini/antigravity/mcp_config.json"),
        detectPaths: [
          path.join(h, ".gemini/antigravity"),
          "/Applications/Antigravity.app",
          path.join(localAppData, "Programs/Antigravity/Antigravity.exe"),
        ],
        urlField: "serverUrl",
      },
      {
        id: "claude_desktop",
        name: "Claude Desktop",
        transport: "stdio",
        configPath: claudeDesktopPath,
        detectPaths: [
          path.dirname(claudeDesktopPath),
          "/Applications/Claude.app",
          path.join(localAppData, "AnthropicClaude"),
        ],
        urlField: "url",
      },
      {
        id: "claude_code",
        name: "Claude Code",
        transport: "http",
        configPath: path.join(h, ".claude.json"),
        detectPaths: [path.join(h, ".claude"), path.join(h, ".claude.json")],
        urlField: "url",
      },
      {
        id: "cursor",
        name: "Cursor",
        transport: "http",
        configPath: path.join(h, ".cursor/mcp.json"),
        detectPaths: [
          path.join(h, ".cursor"),
          "/Applications/Cursor.app",
          path.join(localAppData, "Programs/cursor/Cursor.exe"),
        ],
        urlField: "url",
      },
      {
        id: "windsurf",
        name: "Windsurf",
        transport: "http",
        configPath: path.join(h, ".codeium/windsurf/mcp_config.json"),
        detectPaths: [
          path.join(h, ".codeium/windsurf"),
          "/Applications/Windsurf.app",
          path.join(localAppData, "Programs/Windsurf/Windsurf.exe"),
        ],
        urlField: "serverUrl",
      },
      {
        id: "codex",
        name: "Codex",
        transport: "http",
        configPath: path.join(h, ".codex/config.toml"),
        detectPaths: [path.join(h, ".codex")],
        urlField: "url",
      },
    ];
  }

  listClients(): McpClientTarget[] {
    return this.clientSpecs().map((spec) => {
      const detected = spec.detectPaths.some((p) => fs.existsSync(p));
      let configured = false;
      if (fs.existsSync(spec.configPath)) {
        try {
          const text = fs.readFileSync(spec.configPath, "utf8");
          configured = text.includes("jarvis-lite");
        } catch {
          configured = false;
        }
      }
      return {
        id: spec.id,
        name: spec.name,
        transport: spec.transport,
        configPath: spec.configPath,
        detected,
        configured,
      };
    });
  }

  configureClient(clientId: McpClientTarget["id"]): { ok: boolean; configPath: string; message: string } {
    const spec = this.clientSpecs().find((s) => s.id === clientId);
    if (!spec) {
      throw new Error(`Cliente MCP desconhecido: ${clientId}`);
    }

    fs.mkdirSync(path.dirname(spec.configPath), { recursive: true });
    if (fs.existsSync(spec.configPath)) {
      fs.copyFileSync(spec.configPath, `${spec.configPath}.jarvis-lite.bak`);
    }

    if (spec.id === "codex") {
      const current = fs.existsSync(spec.configPath) ? fs.readFileSync(spec.configPath, "utf8") : "";
      const block = `\n[mcp_servers.jarvis-lite]\nurl = "${this.mcpUrl}"\n`;
      if (!current.includes("[mcp_servers.jarvis-lite]")) {
        fs.writeFileSync(spec.configPath, current.trimEnd() + "\n" + block, "utf8");
      }
      return {
        ok: true,
        configPath: spec.configPath,
        message: "Jarvis Lite adicionado ao Codex. Reinicie o cliente para carregar as 30 ferramentas.",
      };
    }

    let root: Record<string, unknown> = {};
    if (fs.existsSync(spec.configPath)) {
      const raw = fs.readFileSync(spec.configPath, "utf8").trim();
      if (raw) {
        root = JSON.parse(raw) as Record<string, unknown>;
      }
    }

    const mcpServers =
      root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)
        ? { ...(root.mcpServers as Record<string, unknown>) }
        : {};

    if (spec.transport === "stdio") {
      const stdio = this.getStdioSpec();
      mcpServers["jarvis-lite"] = {
        command: stdio.command,
        args: stdio.args,
      };
    } else if (spec.id === "claude_code") {
      mcpServers["jarvis-lite"] = {
        type: "http",
        url: this.mcpUrl,
      };
    } else {
      mcpServers["jarvis-lite"] = {
        [spec.urlField]: this.mcpUrl,
      };
    }

    root.mcpServers = mcpServers;
    fs.writeFileSync(spec.configPath, JSON.stringify(root, null, 2) + "\n", "utf8");
    return {
      ok: true,
      configPath: spec.configPath,
      message: `Jarvis Lite configurado em ${spec.name}! Reinicie o app para ativar as ferramentas.`,
    };
  }

  openChromeExtensions(): Promise<boolean> {
    return new Promise((resolve) => {
      if (process.platform === "darwin") {
        execFile("open", ["-a", "Google Chrome", "chrome://extensions"], (err) => resolve(!err));
        return;
      }
      if (process.platform === "win32") {
        const chromeCandidates = [
          path.join(process.env.PROGRAMFILES || "C:\\Program Files", "Google/Chrome/Application/chrome.exe"),
          path.join(process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)", "Google/Chrome/Application/chrome.exe"),
          path.join(process.env.LOCALAPPDATA || path.join(this.userHome, "AppData/Local"), "Google/Chrome/Application/chrome.exe"),
        ];
        const chromeExe = chromeCandidates.find((p) => fs.existsSync(p));
        if (chromeExe) {
          execFile(chromeExe, ["chrome://extensions"], { windowsHide: true }, (err) => resolve(!err));
        } else {
          execFile("cmd", ["/c", "start", "", "chrome", "chrome://extensions"], { windowsHide: true }, (err) =>
            resolve(!err),
          );
        }
        return;
      }
      execFile("xdg-open", ["chrome://extensions"], (err) => resolve(!err));
    });
  }

  revealExtensionFolder(): Promise<boolean> {
    fs.mkdirSync(this.extensionDir, { recursive: true });
    return new Promise((resolve) => {
      if (process.platform === "darwin") {
        execFile("open", [this.extensionDir], (err) => resolve(!err));
        return;
      }
      if (process.platform === "win32") {
        execFile("explorer", [this.extensionDir], { windowsHide: true }, (err) => resolve(!err));
        return;
      }
      execFile("xdg-open", [this.extensionDir], (err) => resolve(!err));
    });
  }
}
