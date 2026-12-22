#!/usr/bin/env node
// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
const version = pkg.version || "1.2.1";
const releaseDir = path.join(rootDir, "dist-release");
fs.mkdirSync(releaseDir, { recursive: true });

const serverBundle = path.join(rootDir, "packages/server/dist-bundle/server.mjs");
const stdioBundle = path.join(rootDir, "packages/server/dist-bundle/mcp-stdio.mjs");
const extDist = path.join(rootDir, "packages/extension/dist");
const panelDir = path.join(rootDir, "apps/panel");

const targetArg = process.argv.find((a) => a.startsWith("--target="))?.split("=")[1] || "all";

function packageFor(platform, arch, waBinName) {
  const waBin = path.join(rootDir, "services/whatsapp-service/bin", waBinName);
  for (const reqPath of [
    serverBundle,
    stdioBundle,
    path.join(extDist, "manifest.json"),
    path.join(panelDir, "index.html"),
    waBin,
  ]) {
    if (!fs.existsSync(reqPath)) {
      throw new Error(`Artefato obrigatório não encontrado: ${reqPath}. Rode 'pnpm build' primeiro.`);
    }
  }

  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), `jarvis-lite-kit-${platform}-`));
  const kitDir = path.join(stageRoot, "jarvis-lite-kit");

  try {
    fs.mkdirSync(path.join(kitDir, "bin"), { recursive: true });
    fs.copyFileSync(serverBundle, path.join(kitDir, "server.mjs"));
    fs.copyFileSync(stdioBundle, path.join(kitDir, "mcp-stdio.mjs"));
    fs.cpSync(extDist, path.join(kitDir, "chrome-extension"), { recursive: true });
    fs.cpSync(panelDir, path.join(kitDir, "panel"), { recursive: true });
    fs.copyFileSync(waBin, path.join(kitDir, "bin", waBinName));
    if (platform !== "win32" && process.platform !== "win32") {
      fs.chmodSync(path.join(kitDir, "bin", waBinName), 0o755);
    }
    const desktopSrc =
      platform === "win32"
        ? path.join(rootDir, "services/desktop-service/windows/target/release/jarvis-desktop-windows.exe")
        : path.join(rootDir, "services/desktop-service/macos/.build/release/jarvis-desktop-macos");
    if (fs.existsSync(desktopSrc)) {
      const desktopDest = path.join(kitDir, "bin", path.basename(desktopSrc));
      fs.copyFileSync(desktopSrc, desktopDest);
      if (platform !== "win32" && process.platform !== "win32") {
        fs.chmodSync(desktopDest, 0o755);
      }
    }
    const sttSrc =
      platform === "win32"
        ? path.join(rootDir, "services/stt-service/target/release/jarvis-stt.exe")
        : path.join(rootDir, "services/stt-service/target/release/jarvis-stt");
    if (fs.existsSync(sttSrc)) {
      const sttDest = path.join(kitDir, "bin", path.basename(sttSrc));
      fs.copyFileSync(sttSrc, sttDest);
      if (platform !== "win32" && process.platform !== "win32") {
        fs.chmodSync(sttDest, 0o755);
      }
    }
    if (fs.existsSync(path.join(rootDir, "docs"))) {
      fs.cpSync(path.join(rootDir, "docs"), path.join(kitDir, "docs"), { recursive: true });
    }

    fs.copyFileSync(path.join(rootDir, "INSTALADOR.md"), path.join(kitDir, "INSTALADOR.md"));
    fs.copyFileSync(path.join(rootDir, "README.md"), path.join(kitDir, "README.md"));
    fs.copyFileSync(path.join(rootDir, "LICENSE"), path.join(kitDir, "LICENSE"));
    fs.copyFileSync(path.join(rootDir, "THIRD_PARTY_NOTICES.md"), path.join(kitDir, "THIRD_PARTY_NOTICES.md"));

    if (platform === "win32") {
      fs.writeFileSync(
        path.join(kitDir, "iniciar.bat"),
        `@echo off\r\nchcp 65001 >nul\r\nsetlocal\r\nset "DIR=%~dp0"\r\nset "JARVIS_LITE_WHATSAPP_BIN=%DIR%bin\\jarvis-lite-whatsapp.exe"\r\nset "JARVIS_DESKTOP_BIN=%DIR%bin\\jarvis-desktop-windows.exe"\r\nset "JARVIS_STT_BIN=%DIR%bin\\jarvis-stt.exe"\r\nset "JARVIS_PANEL_DIR=%DIR%panel"\r\nset "JARVIS_LITE_EXT_DIR=%DIR%chrome-extension"\r\nnode "%DIR%server.mjs" --open %*\r\n`,
      );
      fs.writeFileSync(
        path.join(kitDir, "iniciar.ps1"),
        `$ErrorActionPreference = "Stop"\r\n$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path\r\n$env:JARVIS_LITE_WHATSAPP_BIN = Join-Path $Dir "bin\\jarvis-lite-whatsapp.exe"\r\n$env:JARVIS_DESKTOP_BIN = Join-Path $Dir "bin\\jarvis-desktop-windows.exe"\r\n$env:JARVIS_STT_BIN = Join-Path $Dir "bin\\jarvis-stt.exe"\r\n$env:JARVIS_PANEL_DIR = Join-Path $Dir "panel"\r\n$env:JARVIS_LITE_EXT_DIR = Join-Path $Dir "chrome-extension"\r\nnode (Join-Path $Dir "server.mjs") --open @args\r\n`,
      );
    } else {
      fs.writeFileSync(
        path.join(kitDir, "iniciar.sh"),
        `#!/usr/bin/env bash\nset -euo pipefail\nDIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"\nexport JARVIS_LITE_WHATSAPP_BIN="$DIR/bin/jarvis-lite-whatsapp"\nexport JARVIS_DESKTOP_BIN="$DIR/bin/jarvis-desktop-macos"\nexport JARVIS_STT_BIN="$DIR/bin/jarvis-stt"\nexport JARVIS_PANEL_DIR="$DIR/panel"\nexport JARVIS_LITE_EXT_DIR="$DIR/chrome-extension"\nexec node "$DIR/server.mjs" --open "$@"\n`,
        { mode: 0o755 },
      );
    }

    const zipName = `jarvis-lite-kit-${version}-${platform}-${arch}.zip`;
    const zipPath = path.join(releaseDir, zipName);
    fs.rmSync(zipPath, { force: true });

    if (process.platform === "win32") {
      execFileSync(
        "powershell",
        [
          "-NoProfile",
          "-Command",
          `Compress-Archive -Path '${kitDir}' -DestinationPath '${zipPath}' -Force`,
        ],
        { stdio: "inherit" },
      );
    } else {
      execFileSync("zip", ["-rq", zipPath, "jarvis-lite-kit"], { cwd: stageRoot });
    }

    const sizeMB = (fs.statSync(zipPath).size / (1024 * 1024)).toFixed(2);
    console.log(`✓ Kit zero-terminal (${platform}/${arch}) empacotado em ${zipPath} (${sizeMB} MB)`);
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
}

if (targetArg === "all") {
  if (fs.existsSync(path.join(rootDir, "services/whatsapp-service/bin/jarvis-lite-whatsapp"))) {
    packageFor("darwin", process.arch === "x64" ? "x64" : "arm64", "jarvis-lite-whatsapp");
  }
  if (fs.existsSync(path.join(rootDir, "services/whatsapp-service/bin/jarvis-lite-whatsapp.exe"))) {
    packageFor("win32", "x64", "jarvis-lite-whatsapp.exe");
  }
} else if (targetArg === "windows") {
  packageFor("win32", "x64", "jarvis-lite-whatsapp.exe");
} else if (targetArg === "macos") {
  packageFor("darwin", process.arch === "x64" ? "x64" : "arm64", "jarvis-lite-whatsapp");
} else {
  const isWin = process.platform === "win32";
  packageFor(process.platform, process.arch, isWin ? "jarvis-lite-whatsapp.exe" : "jarvis-lite-whatsapp");
}
