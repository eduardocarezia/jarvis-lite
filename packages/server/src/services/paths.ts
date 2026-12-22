// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface JarvisPaths {
  homeDir: string;
  secretsDir: string;
  gatewayTokenPath: string;
  whatsappTokenPath: string;
  dataDir: string;
  logsDir: string;
  auditLogPath: string;
  runtimeStatePath: string;
  strategiesPath: string;
  bridgesDir: string;
  bridgeProtocolPath: string;
  extensionDir: string;
  workspacesDir: string;
  recordingsDir: string;
  recordingProtocolPath: string;
  modelsDir: string;
  sttConfigPath: string;
  sttHistoryPath: string;
  sttSecretsPath: string;
  desktopIpcEndpoint: string;
}

export function resolveCanonicalOsJarvisHome(): string {
  const h = os.homedir();
  if (process.platform === "darwin") {
    return path.join(h, "Library", "Application Support", "Jarvis");
  }
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(h, "AppData", "Local");
    return path.join(localAppData, "Jarvis");
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(h, ".local", "share"), "jarvis");
}

export function resolveDefaultJarvisHome(): string {
  const explicit = process.env.JARVIS_HOME || process.env.JARVIS_LITE_HOME;
  if (explicit && explicit.trim()) {
    return path.resolve(explicit.trim());
  }
  return resolveCanonicalOsJarvisHome();
}

/**
 * Visible (non-dotfile, non-CFA) folder for Chrome extension sideloading and AI-guided install.
 * On macOS `~/Library/...` and `~/.jarvis-lite` are hidden in Finder's open dialog;
 * `~/Applications/Jarvis-Extensao` is always visible and writable without admin privileges.
 * On Windows `%LOCALAPPDATA%\Jarvis\Extensao-Chrome` avoids Controlled Folder Access (Documents/Desktop).
 */
export function resolveVisibleExtensionDir(homeDir: string): string {
  const explicit = process.env.JARVIS_VISIBLE_EXT_DIR;
  if (explicit && explicit.trim()) {
    return path.resolve(explicit.trim());
  }
  const isCanonicalHome = path.resolve(homeDir) === path.resolve(resolveCanonicalOsJarvisHome());
  if (!isCanonicalHome) {
    // Isolated test or custom homeDir: keep extension inside homeDir
    return path.join(homeDir, "Extensao-Chrome");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Applications", "Jarvis-Extensao");
  }
  return path.join(homeDir, "Extensao-Chrome");
}

/**
 * Silently migrates WhatsApp DB, secrets and permissions from legacy `~/.jarvis-lite`
 * into the canonical OS data directory when upgrading from v1.0.0 -> v1.1.0.
 */
export function migrateLegacyHomeIfNeeded(targetHomeDir: string): void {
  const isCanonicalHome = path.resolve(targetHomeDir) === path.resolve(resolveCanonicalOsJarvisHome());
  if (!isCanonicalHome) return;
  const legacyDir = path.join(os.homedir(), ".jarvis-lite");
  if (path.resolve(legacyDir) === path.resolve(targetHomeDir)) return;
  if (!fs.existsSync(legacyDir)) return;

  const marker = path.join(targetHomeDir, ".migrated-from-jarvis-lite");
  if (fs.existsSync(marker)) return;

  try {
    fs.mkdirSync(targetHomeDir, { recursive: true });
    const itemsToCopy = ["data", "secrets", "permissions.json"];
    for (const rel of itemsToCopy) {
      const src = path.join(legacyDir, rel);
      const dst = path.join(targetHomeDir, rel);
      if (fs.existsSync(src) && !fs.existsSync(dst)) {
        fs.cpSync(src, dst, { recursive: true, force: false });
      }
    }
    fs.writeFileSync(marker, new Date().toISOString() + "\n", "utf8");
  } catch {
    // Best-effort migration; never block startup
  }
}

export function resolveDesktopIpcEndpoint(homeDir: string): string {
  const explicit = process.env.JARVIS_DESKTOP_IPC;
  if (explicit && explicit.trim()) {
    return explicit.trim();
  }
  if (process.platform === "win32") {
    const hash = crypto.createHash("sha256").update(homeDir.toLowerCase()).digest("hex").slice(0, 12);
    return `\\\\.\\pipe\\jarvis-desktop-${hash}`;
  }
  // Keep Unix socket path short (< 104 bytes limit on macOS sun_path!) and outside $TMPDIR
  // so Node tools that fs.watch($TMPDIR) (like Claude Code) never choke on a .sock inode!
  const hash = crypto.createHash("sha256").update(homeDir).digest("hex").slice(0, 12);
  return path.join("/tmp", `jarvis-desk-${hash}.sock`);
}

export function buildJarvisPaths(explicitHomeDir?: string): JarvisPaths {
  const homeDir = explicitHomeDir ? path.resolve(explicitHomeDir) : resolveDefaultJarvisHome();
  migrateLegacyHomeIfNeeded(homeDir);
  const secretsDir = path.join(homeDir, "secrets");
  const dataDir = path.join(homeDir, "data");
  const logsDir = path.join(homeDir, "logs");
  const bridgesDir = path.join(homeDir, "bridges");
  const extensionDir = resolveVisibleExtensionDir(homeDir);

  return {
    homeDir,
    secretsDir,
    gatewayTokenPath: path.join(secretsDir, "gateway.token"),
    whatsappTokenPath: path.join(secretsDir, "whatsapp.token"),
    dataDir,
    logsDir,
    auditLogPath: path.join(logsDir, "audit.jsonl"),
    runtimeStatePath: path.join(homeDir, "runtime.json"),
    strategiesPath: path.join(homeDir, "app-strategies.json"),
    bridgesDir,
    bridgeProtocolPath: path.join(bridgesDir, "HARNESS-BRIDGE-PROTOCOL.md"),
    extensionDir,
    workspacesDir: path.join(homeDir, "workspaces"),
    recordingsDir: path.join(homeDir, "recordings"),
    recordingProtocolPath: path.join(homeDir, "recordings", "RECORDING-PROTOCOL.md"),
    modelsDir: path.join(homeDir, "models"),
    sttConfigPath: path.join(homeDir, "stt-config.json"),
    sttHistoryPath: path.join(homeDir, "stt-history.json"),
    sttSecretsPath: path.join(secretsDir, "stt-cloud.json"),
    desktopIpcEndpoint: resolveDesktopIpcEndpoint(homeDir),
  };
}
