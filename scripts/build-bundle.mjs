#!/usr/bin/env node
// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverDir = path.join(rootDir, "packages", "server");
const outDir = path.join(serverDir, "dist-bundle");

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const common = {
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  sourcemap: false,
  banner: {
    js: 'import { createRequire as __jarvisCreateRequire } from "node:module"; const require = __jarvisCreateRequire(import.meta.url);',
  },
};

await esbuild.build({
  ...common,
  entryPoints: [path.join(serverDir, "src/index.ts")],
  outfile: path.join(outDir, "server.mjs"),
});

await esbuild.build({
  ...common,
  entryPoints: [path.join(serverDir, "src/mcp-stdio.ts")],
  outfile: path.join(outDir, "mcp-stdio.mjs"),
});

console.log(`✓ Bundles standalone gerados em ${outDir}`);
