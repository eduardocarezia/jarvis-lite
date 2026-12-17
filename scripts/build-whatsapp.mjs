#!/usr/bin/env node
// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const waDir = path.join(rootDir, "services", "whatsapp-service");
const binDir = path.join(waDir, "bin");
fs.mkdirSync(binDir, { recursive: true });

const targetArg = process.argv.find((a) => a.startsWith("--target="))?.split("=")[1] || "host";

function buildTarget(goos, goarch, outName) {
  const outBin = path.join(binDir, outName);
  const env = { ...process.env, CGO_ENABLED: "0" };
  if (goos) env.GOOS = goos;
  if (goarch) env.GOARCH = goarch;
  execFileSync("go", ["build", "-trimpath", "-ldflags=-s -w", "-o", outBin, "./cmd/jarvis-lite-whatsapp"], {
    cwd: waDir,
    stdio: "inherit",
    env,
  });
  if (process.platform !== "win32" && !outName.endsWith(".exe")) {
    fs.chmodSync(outBin, 0o755);
  }
  console.log(`✓ Binário Go compilado em ${outBin}`);
}

if (targetArg === "all") {
  buildTarget("darwin", "arm64", "jarvis-lite-whatsapp");
  buildTarget("windows", "amd64", "jarvis-lite-whatsapp.exe");
} else if (targetArg === "windows") {
  buildTarget("windows", "amd64", "jarvis-lite-whatsapp.exe");
} else if (targetArg === "macos") {
  buildTarget("darwin", process.arch === "x64" ? "amd64" : "arm64", "jarvis-lite-whatsapp");
} else {
  const ext = process.platform === "win32" ? ".exe" : "";
  buildTarget(undefined, undefined, `jarvis-lite-whatsapp${ext}`);
}
