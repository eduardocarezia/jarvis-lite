import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(rootDir, "dist");
const assetsDir = path.join(rootDir, "assets");

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(path.join(distDir, "sidepanel"), { recursive: true });
fs.mkdirSync(path.join(distDir, "icons"), { recursive: true });

for (const size of [16, 32, 48, 128]) {
  fs.copyFileSync(
    path.join(assetsDir, "icons", `icon-${size}.png`),
    path.join(distDir, "icons", `icon-${size}.png`),
  );
}

await esbuild.build({
  entryPoints: {
    background: path.join(rootDir, "src/background/service-worker.ts"),
    "sidepanel/app": path.join(rootDir, "src/sidepanel/app.ts"),
  },
  outdir: distDir,
  bundle: true,
  format: "esm",
  target: ["chrome120"],
  sourcemap: false,
});

await esbuild.build({
  entryPoints: {
    content: path.join(rootDir, "src/content/agent-overlay.ts"),
  },
  outdir: distDir,
  bundle: true,
  format: "iife",
  target: ["chrome120"],
  sourcemap: false,
});

fs.copyFileSync(path.join(rootDir, "manifest.json"), path.join(distDir, "manifest.json"));
fs.copyFileSync(
  path.join(rootDir, "src/sidepanel/index.html"),
  path.join(distDir, "sidepanel/index.html"),
);
fs.copyFileSync(
  path.join(rootDir, "src/sidepanel/styles.css"),
  path.join(distDir, "sidepanel/styles.css"),
);

console.log("✓ Extensão Jarvis Lite in Chrome compilada em packages/extension/dist");
