#!/usr/bin/env node
// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

// Lightweight Node.js stdio <-> Streamable HTTP MCP bridge fallback.
// For zero-Node setups (e.g. Jarvis Lite.dmg), the static Go binary `jarvis-lite-whatsapp mcp-stdio`
// provides the exact same bridge with ~5ms cold start.

import readline from "node:readline";
import { DEFAULT_BRIDGE_HOST, DEFAULT_BRIDGE_PORT } from "@jarvis-lite/shared";

const endpoint =
  process.env.JARVIS_LITE_MCP_URL ||
  `http://${DEFAULT_BRIDGE_HOST}:${process.env.JARVIS_LITE_PORT || DEFAULT_BRIDGE_PORT}/mcp`;

function parseSseData(raw: string): string[] {
  const out: string[] = [];
  let buf: string[] = [];
  const flush = () => {
    if (!buf.length) return;
    const joined = buf.join("\n").trim();
    if (joined) out.push(joined);
    buf = [];
  };
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) {
      flush();
      continue;
    }
    if (line.startsWith("data:")) {
      buf.push(line.slice(5).trim());
    }
  }
  flush();
  return out;
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  void (async () => {
    let parsedId: unknown = undefined;
    try {
      const obj = JSON.parse(trimmed) as { id?: unknown };
      parsedId = obj.id;
    } catch {
      // ignore
    }

    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: trimmed,
      });

      if (res.status === 202 || res.status === 204) return;
      const text = await res.text();
      const ct = (res.headers.get("content-type") || "").toLowerCase();

      if (ct.includes("text/event-stream")) {
        for (const msg of parseSseData(text)) {
          process.stdout.write(`${msg}\n`);
        }
      } else if (text.trim()) {
        process.stdout.write(`${text.trim()}\n`);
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
              message: `Jarvis Lite offline em ${endpoint} (${msg}). Abra o app Jarvis Lite e tente novamente.`,
            },
          })}\n`,
        );
      }
    }
  })();
});
