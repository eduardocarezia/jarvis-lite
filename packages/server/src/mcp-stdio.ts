#!/usr/bin/env node
// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

// Lightweight Node.js stdio <-> Streamable HTTP MCP bridge fallback with
// dynamic port discovery, silent auto-launch of Jarvis, transparent retry,
// Bearer token auth, and incremental line-by-line SSE streaming.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { DEFAULT_BRIDGE_HOST, DEFAULT_BRIDGE_PORT_RANGE } from "@jarvis-lite/shared";
import { buildJarvisPaths } from "./services/paths.js";

const RUNTIME_PROBE_TIMEOUT_MS = 350;
const PORT_SCAN_PROBE_TIMEOUT_MS = 250;
const AUTO_LAUNCH_COOLDOWN_MS = 15_000;
const AUTO_LAUNCH_POLL_STEP_MS = 250;
const AUTO_LAUNCH_MAX_WAIT_MS = 9_000;

function resolveExplicitEndpoint(): string | null {
  const rawUrl = (process.env.JARVIS_MCP_URL || process.env.JARVIS_LITE_MCP_URL || "").trim();
  if (rawUrl && rawUrl.toLowerCase() !== "auto") {
    return rawUrl;
  }
  const rawPort = (process.env.JARVIS_PORT || process.env.JARVIS_LITE_PORT || "").trim();
  if (rawPort && rawPort.toLowerCase() !== "auto") {
    const n = Number(rawPort);
    if (Number.isFinite(n) && n > 0) {
      return `http://${DEFAULT_BRIDGE_HOST}:${n}/mcp`;
    }
  }
  return null;
}

const explicitEndpoint = resolveExplicitEndpoint();
let activeEndpoint: string | null = explicitEndpoint;
let inflightResolve: Promise<string | null> | null = null;
let lastLaunchAt = 0;

function readGatewayToken(): string {
  if (process.env.JARVIS_GATEWAY_TOKEN?.trim()) return process.env.JARVIS_GATEWAY_TOKEN.trim();
  const paths = buildJarvisPaths();
  const candidates = [paths.gatewayTokenPath, path.join(os.homedir(), ".jarvis-lite", "secrets", "gateway.token")];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const tok = fs.readFileSync(p, "utf8").trim();
        if (tok.length >= 16) return tok;
      }
    } catch {
      // ignore
    }
  }
  return "";
}

function endpointToBaseUrl(endpointUrl: string): string {
  return endpointUrl.trim().replace(/\/+$/, "").replace(/\/mcp$/i, "");
}

async function probeHealth(baseUrl: string, timeoutMs: number): Promise<boolean> {
  if (!baseUrl) return false;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/health`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: ac.signal,
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { ok?: boolean; app?: string };
    return data.ok === true && String(data.app || "").toLowerCase() === "jarvis";
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

interface RuntimeDiscoveryResult {
  endpoint: string | null;
  hintAppPath: string | null;
}

async function discoverEndpoint(): Promise<RuntimeDiscoveryResult> {
  let hintAppPath: string | null = null;
  const paths = buildJarvisPaths();
  const runtimeFiles = Array.from(
    new Set([paths.runtimeStatePath, path.join(os.homedir(), ".jarvis-lite", "runtime.json")]),
  );

  for (const runtimePath of runtimeFiles) {
    try {
      if (!fs.existsSync(runtimePath)) continue;
      const state = JSON.parse(fs.readFileSync(runtimePath, "utf8")) as {
        host?: string;
        port?: number;
        mcpUrl?: string;
        appPath?: string | null;
      };
      if (!hintAppPath && typeof state.appPath === "string" && state.appPath.trim()) {
        hintAppPath = state.appPath.trim();
      }
      const candidate =
        (typeof state.mcpUrl === "string" && state.mcpUrl.trim()) ||
        (typeof state.port === "number" && state.port > 0
          ? `http://${state.host?.trim() || DEFAULT_BRIDGE_HOST}:${state.port}/mcp`
          : "");
      if (candidate && (await probeHealth(endpointToBaseUrl(candidate), RUNTIME_PROBE_TIMEOUT_MS))) {
        return { endpoint: candidate, hintAppPath };
      }
    } catch {
      // ignore invalid or unreadable runtime.json
    }
  }

  const [minPort, maxPort] = DEFAULT_BRIDGE_PORT_RANGE;
  const ports: number[] = [];
  for (let p = minPort; p <= maxPort; p += 1) ports.push(p);

  const results = await Promise.all(
    ports.map(async (p) => ({
      port: p,
      ok: await probeHealth(`http://${DEFAULT_BRIDGE_HOST}:${p}`, PORT_SCAN_PROBE_TIMEOUT_MS),
    })),
  );
  const alive = results.find((r) => r.ok);
  if (alive) {
    return { endpoint: `http://${DEFAULT_BRIDGE_HOST}:${alive.port}/mcp`, hintAppPath };
  }
  return { endpoint: null, hintAppPath };
}

function findJarvisAppPath(hintAppPath: string | null): string | null {
  const hint = hintAppPath?.trim() || "";
  if (process.platform === "darwin") {
    const candidates = [
      hint && hint.toLowerCase().endsWith(".app") ? hint : "",
      "/Applications/Jarvis.app",
      path.join(os.homedir(), "Applications", "Jarvis.app"),
    ].filter(Boolean);
    return candidates.find((p) => fs.existsSync(p)) ?? null;
  }
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const candidates = [
      hint,
      path.join(localAppData, "Programs", "Jarvis", "Jarvis.exe"),
      path.join(localAppData, "Jarvis", "Jarvis.exe"),
    ].filter(Boolean);
    return candidates.find((p) => fs.existsSync(p)) ?? null;
  }
  return hint && fs.existsSync(hint) ? hint : null;
}

async function ensureJarvisAppRunning(hintAppPath: string | null): Promise<string | null> {
  if (process.env.JARVIS_DISABLE_AUTO_LAUNCH === "1") return null;
  if (lastLaunchAt > 0 && Date.now() - lastLaunchAt < AUTO_LAUNCH_COOLDOWN_MS) {
    return (await discoverEndpoint()).endpoint;
  }
  const appPath = findJarvisAppPath(hintAppPath);
  if (!appPath) return null;

  lastLaunchAt = Date.now();
  try {
    if (process.platform === "darwin") {
      spawn("open", ["-g", "-a", appPath], { detached: true, stdio: "ignore" }).unref();
    } else if (process.platform === "win32") {
      spawn(appPath, [], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    } else {
      spawn(appPath, [], { detached: true, stdio: "ignore" }).unref();
    }
  } catch {
    return null;
  }

  const deadline = Date.now() + AUTO_LAUNCH_MAX_WAIT_MS;
  while (Date.now() < deadline) {
    const { endpoint } = await discoverEndpoint();
    if (endpoint) return endpoint;
    await new Promise((r) => setTimeout(r, AUTO_LAUNCH_POLL_STEP_MS));
  }
  return (await discoverEndpoint()).endpoint;
}

async function resolveEndpoint(forceRefresh = false, failedEndpoint?: string): Promise<string | null> {
  if (explicitEndpoint) return explicitEndpoint;
  if (!forceRefresh && activeEndpoint) return activeEndpoint;

  if (forceRefresh && failedEndpoint && activeEndpoint && activeEndpoint !== failedEndpoint) {
    return activeEndpoint;
  }
  if (forceRefresh) {
    activeEndpoint = null;
  }

  if (!inflightResolve) {
    inflightResolve = (async () => {
      const { endpoint, hintAppPath } = await discoverEndpoint();
      if (endpoint) {
        activeEndpoint = endpoint;
        return endpoint;
      }
      const launched = await ensureJarvisAppRunning(hintAppPath);
      if (launched) {
        activeEndpoint = launched;
        return launched;
      }
      return null;
    })().finally(() => {
      inflightResolve = null;
    });
  }
  return inflightResolve;
}

async function sendRpc(endpoint: string, body: string): Promise<Response> {
  const token = readGatewayToken();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(endpoint, { method: "POST", headers, body });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const inflight = new Set<Promise<void>>();
let sawRequest = false;

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  sawRequest = true;

  const task = (async () => {
    let parsedId: unknown = undefined;
    try {
      const obj = JSON.parse(trimmed) as { id?: unknown };
      parsedId = obj.id;
    } catch {
      // ignore
    }

    let usedEndpoint = activeEndpoint || explicitEndpoint || "";
    try {
      const endpoint = await resolveEndpoint(false);
      if (!endpoint) {
        throw new Error("nenhuma instância ativa do Jarvis encontrada");
      }
      usedEndpoint = endpoint;

      let res: Response;
      try {
        res = await sendRpc(endpoint, trimmed);
      } catch (firstErr) {
        if (explicitEndpoint) throw firstErr;
        const retryEndpoint = await resolveEndpoint(true, endpoint);
        if (!retryEndpoint) throw firstErr;
        usedEndpoint = retryEndpoint;
        res = await sendRpc(retryEndpoint, trimmed);
      }

      if (res.status === 202 || res.status === 204) return;

      const ct = (res.headers.get("content-type") || "").toLowerCase();
      if (ct.includes("text/event-stream") && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let carry = "";
        let dataLines: string[] = [];
        const flush = () => {
          if (!dataLines.length) return;
          const joined = dataLines.join("\n").trim();
          dataLines = [];
          if (joined) process.stdout.write(`${joined}\n`);
        };
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          carry += decoder.decode(value, { stream: true });
          const lines = carry.split(/\r?\n/);
          carry = lines.pop() ?? "";
          for (const l of lines) {
            if (!l.trim()) flush();
            else if (l.startsWith("data:")) dataLines.push(l.slice(5).trim());
          }
        }
        if (carry.startsWith("data:")) dataLines.push(carry.slice(5).trim());
        flush();
      } else {
        const text = (await res.text()).trim();
        if (text) process.stdout.write(`${text}\n`);
      }
    } catch (err) {
      if (parsedId !== undefined) {
        const msg = err instanceof Error ? err.message : String(err);
        const target = usedEndpoint || `127.0.0.1:${DEFAULT_BRIDGE_PORT_RANGE[0]}..${DEFAULT_BRIDGE_PORT_RANGE[1]}`;
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: parsedId,
            error: {
              code: -32000,
              message: `Jarvis offline em ${target} (${msg}). Abra o aplicativo Jarvis e tente novamente.`,
            },
          })}\n`,
        );
      }
    }
  })();

  inflight.add(task);
  void task.finally(() => inflight.delete(task));
});

rl.on("close", () => {
  if (!sawRequest) return;
  void (async () => {
    await Promise.allSettled(Array.from(inflight));
    const target = activeEndpoint || explicitEndpoint;
    if (!target) return;
    try {
      const token = readGatewayToken();
      const headers: Record<string, string> = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 1200);
      timer.unref?.();
      await fetch(target, { method: "DELETE", headers, signal: ac.signal });
      clearTimeout(timer);
    } catch {
      // Best effort session cleanup notification
    }
  })();
});
