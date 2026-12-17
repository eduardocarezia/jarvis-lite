// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChromeActionName, PermissionConfig } from "@jarvis-lite/shared";

const HARD_BLOCKED_PROTOCOLS = ["chrome:", "chrome-extension:", "edge:", "about:", "devtools:"];

const DEFAULT_CONFIG: PermissionConfig = {
  mode: "allow_all",
  allowlist: ["localhost", "127.0.0.1"],
  denylist: [],
  allowJsEval: true,
  paused: false,
};

function normalizeRule(rule: string): string {
  return rule.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
}

function matchesHostRule(urlObj: URL, rawRule: string): boolean {
  const rule = normalizeRule(rawRule);
  if (!rule) return false;
  const host = urlObj.hostname.toLowerCase();
  const hostWithPort = urlObj.port ? `${host}:${urlObj.port}` : host;
  if (rule.includes(":")) return hostWithPort === rule;
  if (rule.startsWith("*.")) {
    const suffix = rule.slice(2);
    return host === suffix || host.endsWith(`.${suffix}`);
  }
  return host === rule || host.endsWith(`.${rule}`);
}

export class PermissionService {
  private config: PermissionConfig;
  private readonly filePath: string;

  constructor(filePath?: string) {
    this.filePath =
      filePath ??
      path.join(process.env.JARVIS_LITE_HOME || path.join(os.homedir(), ".jarvis-lite"), "permissions.json");
    this.config = this.load();
  }

  private load(): PermissionConfig {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<PermissionConfig>;
        return {
          mode: parsed.mode === "allowlist_only" ? "allowlist_only" : "allow_all",
          allowlist: Array.isArray(parsed.allowlist) ? parsed.allowlist.map(String) : [...DEFAULT_CONFIG.allowlist],
          denylist: Array.isArray(parsed.denylist) ? parsed.denylist.map(String) : [],
          allowJsEval: typeof parsed.allowJsEval === "boolean" ? parsed.allowJsEval : DEFAULT_CONFIG.allowJsEval,
          paused: typeof parsed.paused === "boolean" ? parsed.paused : false,
        };
      }
    } catch {
      // Fallback to defaults if corrupted
    }
    return { ...DEFAULT_CONFIG, allowlist: [...DEFAULT_CONFIG.allowlist], denylist: [] };
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(this.config, null, 2), "utf8");
    } catch {
      // Non-fatal in read-only test envs
    }
  }

  getConfig(): PermissionConfig {
    return {
      ...this.config,
      allowlist: [...this.config.allowlist],
      denylist: [...this.config.denylist],
    };
  }

  updateConfig(patch: Partial<PermissionConfig>): PermissionConfig {
    if (patch.mode === "allow_all" || patch.mode === "allowlist_only") {
      this.config.mode = patch.mode;
    }
    if (Array.isArray(patch.allowlist)) {
      this.config.allowlist = patch.allowlist.map((s) => s.trim()).filter(Boolean);
    }
    if (Array.isArray(patch.denylist)) {
      this.config.denylist = patch.denylist.map((s) => s.trim()).filter(Boolean);
    }
    if (typeof patch.allowJsEval === "boolean") {
      this.config.allowJsEval = patch.allowJsEval;
    }
    if (typeof patch.paused === "boolean") {
      this.config.paused = patch.paused;
    }
    this.save();
    return this.getConfig();
  }

  setPaused(paused: boolean): PermissionConfig {
    return this.updateConfig({ paused });
  }

  checkAction(action: ChromeActionName, targetUrl?: string): { allowed: boolean; reason?: string } {
    const readOnlyMeta: ChromeActionName[] = ["list_tabs", "get_active_tab", "set_agent_active"];
    if (this.config.paused && !readOnlyMeta.includes(action)) {
      return {
        allowed: false,
        reason: "Controle do Chrome está pausado pelo usuário no Jarvis Lite.",
      };
    }

    if (action === "evaluate_js" && !this.config.allowJsEval) {
      return {
        allowed: false,
        reason: "Execução de JavaScript (chrome_evaluate_js) está desativada nas permissões.",
      };
    }

    if (!targetUrl) {
      return { allowed: true };
    }

    let parsed: URL;
    try {
      parsed = new URL(targetUrl);
    } catch {
      return { allowed: false, reason: `URL inválida: ${targetUrl}` };
    }

    if (HARD_BLOCKED_PROTOCOLS.includes(parsed.protocol)) {
      return {
        allowed: false,
        reason: `Páginas internas do navegador (${parsed.protocol}) são bloqueadas por segurança.`,
      };
    }

    for (const denied of this.config.denylist) {
      if (matchesHostRule(parsed, denied)) {
        return {
          allowed: false,
          reason: `O domínio ${parsed.hostname} está bloqueado (${denied}).`,
        };
      }
    }

    if (this.config.mode === "allowlist_only") {
      const ok = this.config.allowlist.some((rule) => matchesHostRule(parsed, rule));
      if (!ok) {
        return {
          allowed: false,
          reason: `Modo Allowlist ativo: ${parsed.hostname} não está na lista permitida.`,
        };
      }
    }

    return { allowed: true };
  }
}
