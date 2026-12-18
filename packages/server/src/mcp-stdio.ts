#!/usr/bin/env node
// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

// Lightweight Node.js stdio <-> Streamable HTTP MCP bridge fallback with
// Bearer token auth and incremental line-by-line SSE streaming.

import fs from "node:fs";
import readline from "node:readline";
import { DEFAULT_BRIDGE_HOST, DEFAULT_BRIDGE_PORT } from "@jarvis-lite/shared";
import { buildJarvisPaths } from "./services/paths.js";

const endpoint =
  process.env.JARVIS_MCP_URL ||
  process.env.JARVIS_LITE_MCP_URL ||
  `http://${DEFAULT_BRIDGE_HOST}:${process.env.JARVIS_PORT || process.env.JARVIS_LITE_PORT || DEFAULT_BRIDGE_PORT}/mcp`;

function readGatewayToken(): string {
  if (process.env.JARVIS_GATEWAY_TOKEN?.trim()) return process.env.JARVIS_GATEWAY_TOKEN.trim();
  const paths = buildJarvisPaths();
  try {
    if (fs.existsSync(paths.gatewayTokenPath)) {
      return fs.readFileSync(paths.gatewayTokenPath, "utf8").trim();
    }
  } catch {
    // ignore
  }
  return "";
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

    try {
      const token = readGatewayToken();
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      };
      if (token) headers.Authorization = `Bearer ${token}`;

      const res = await fetch(endpoint, { method: "POST", headers, body: trimmed });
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
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: parsedId,
            error: {
              code: -32000,
              message: `Jarvis offline em ${endpoint} (${msg}). Abra o aplicativo Jarvis e tente novamente.`,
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
    try {
      const token = readGatewayToken();
      const headers: Record<string, string> = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 1500);
      timer.unref?.();
      await fetch(endpoint, { method: "DELETE", headers, signal: ac.signal });
      clearTimeout(timer);
    } catch {
      // Best effort session cleanup notification
    }
  })();
});
