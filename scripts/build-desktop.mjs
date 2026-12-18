// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");

if (process.platform === "darwin") {
  const macDir = path.join(repoRoot, "services", "desktop-service", "macos");
  const outBin = path.join(macDir, ".build", "release", "jarvis-desktop-macos");
  console.log("[build-desktop] Compilando jarvis-desktop-macos (Swift release >= macOS 13)...");
  execFileSync("swift", ["build", "-c", "release"], { cwd: macDir, stdio: "inherit" });
  if (!fs.existsSync(outBin)) {
    throw new Error(`Binário não encontrado após build Swift: ${outBin}`);
  }
  console.log(`✓ jarvis-desktop-macos pronto em ${outBin}`);
} else if (process.platform === "win32") {
  const winDir = path.join(repoRoot, "services", "desktop-service", "windows");
  const outBin = path.join(winDir, "target", "release", "jarvis-desktop-windows.exe");
  console.log("[build-desktop] Compilando jarvis-desktop-windows.exe (Rust release MIT)...");
  execFileSync("cargo", ["build", "--release"], { cwd: winDir, stdio: "inherit" });
  if (!fs.existsSync(outBin)) {
    throw new Error(`Binário não encontrado após build Rust: ${outBin}`);
  }
  console.log(`✓ jarvis-desktop-windows.exe pronto em ${outBin}`);
} else {
  console.log(`[build-desktop] Plataforma ${process.platform} sem helper nativo desktop (pulando).`);
}
