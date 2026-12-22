// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const sttDir = path.join(repoRoot, "services", "stt-service");
const ext = process.platform === "win32" ? ".exe" : "";
const outBin = path.join(sttDir, "target", "release", `jarvis-stt${ext}`);

if (process.env.JARVIS_SKIP_STT_BUILD === "1") {
  console.log("[build-stt] JARVIS_SKIP_STT_BUILD=1 — pulando compilação do jarvis-stt.");
  process.exit(0);
}

console.log(`[build-stt] Compilando jarvis-stt${ext} (Rust release MIT · transcribe-rs Whisper + Parakeet)...`);
const env = { ...process.env };
if (process.platform === "darwin") {
  env.PATH = `${process.env.HOME || ""}/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:${env.PATH || ""}`;
}
execFileSync("cargo", ["build", "--release"], { cwd: sttDir, stdio: "inherit", env });
if (!fs.existsSync(outBin)) {
  throw new Error(`Binário não encontrado após build Rust STT: ${outBin}`);
}
console.log(`✓ jarvis-stt${ext} pronto em ${outBin}`);
