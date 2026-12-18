// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import fs from "node:fs";
import path from "node:path";
import type { ChromeActionName, PermissionConfig } from "@jarvis-lite/shared";
import { resolveDefaultJarvisHome } from "./paths.js";

const HARD_BLOCKED_PROTOCOLS = [
  "chrome:",
  "chrome-extension:",
  "edge:",
  "about:",
  "devtools:",
  "file:",
  "view-source:",
  "javascript:",
  "data:",
];

/**
 * Default protected domains (Brazilian banks, payments, government & password vaults).
 * Prevents accidental or prompt-injected actions on sensitive accounts (GAP-02 / P-299).
 */
export const DEFAULT_DENYLIST: readonly string[] = [
  "nubank.com.br",
  "itau.com.br",
  "bradesco.com.br",
  "bb.com.br",
  "santander.com.br",
  "caixa.gov.br",
  "inter.co",
  "bancointer.com.br",
  "c6bank.com.br",
  "btgpactual.com",
  "xp.com.br",
  "sicredi.com.br",
  "sicoob.com.br",
  "mercadopago.com.br",
  "picpay.com",
  "pagseguro.uol.com.br",
  "asaas.com",
  "stripe.com",
  "paypal.com",
  "gov.br",
  "1password.com",
  "vault.bitwarden.com",
];

const DEFAULT_CONFIG: PermissionConfig = {
  mode: "allow_all",
  allowlist: ["localhost", "127.0.0.1"],
  denylist: [...DEFAULT_DENYLIST],
  allowJsEval: false,
  allowDesktopControl: true,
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
    this.filePath = filePath ?? path.join(resolveDefaultJarvisHome(), "permissions.json");
    this.config = this.load();
  }

  private load(): PermissionConfig {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<PermissionConfig> & {
          migratedDefaultsV11?: boolean;
        };
        const rawDeny = Array.isArray(parsed.denylist) ? parsed.denylist.map(String) : [];
        // Upgrade v1.0 empty denylist to safe banking defaults once
        const denylist =
          !parsed.migratedDefaultsV11 && rawDeny.length === 0 ? [...DEFAULT_DENYLIST] : rawDeny;
        return {
          mode: parsed.mode === "allowlist_only" ? "allowlist_only" : "allow_all",
          allowlist: Array.isArray(parsed.allowlist) ? parsed.allowlist.map(String) : [...DEFAULT_CONFIG.allowlist],
          denylist,
          allowJsEval:
            typeof parsed.allowJsEval === "boolean" && parsed.migratedDefaultsV11 ? parsed.allowJsEval : false,
          allowDesktopControl:
            typeof parsed.allowDesktopControl === "boolean" ? parsed.allowDesktopControl : true,
          paused: typeof parsed.paused === "boolean" ? parsed.paused : false,
        };
      }
    } catch {
      // Fallback to defaults if corrupted
    }
    return {
      ...DEFAULT_CONFIG,
      allowlist: [...DEFAULT_CONFIG.allowlist],
      denylist: [...DEFAULT_DENYLIST],
    };
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(
        this.filePath,
        JSON.stringify({ ...this.config, migratedDefaultsV11: true }, null, 2),
        "utf8",
      );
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
    if (typeof patch.allowDesktopControl === "boolean") {
      this.config.allowDesktopControl = patch.allowDesktopControl;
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
    const alwaysAllowedMeta: ChromeActionName[] = [
      "list_tabs",
      "get_active_tab",
      "set_agent_active",
      "close_managed_tabs",
    ];
    if (this.config.paused && !alwaysAllowedMeta.includes(action)) {
      return {
        allowed: false,
        reason: "Controle do navegador está pausado pelo usuário no Jarvis.",
      };
    }

    if (action === "evaluate_js" && !this.config.allowJsEval) {
      return {
        allowed: false,
        reason: "Execução de JavaScript (chrome_evaluate_js) está desativada nas permissões do Jarvis.",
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
        reason: `Protocolo bloqueado por segurança (${parsed.protocol}).`,
      };
    }

    for (const denied of this.config.denylist) {
      if (matchesHostRule(parsed, denied)) {
        return {
          allowed: false,
          reason: `O domínio ${parsed.hostname} está protegido na lista de bloqueio (${denied}).`,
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
