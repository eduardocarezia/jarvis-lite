// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { HarnessBridgeDescriptor, HarnessExecutionMode, HarnessRunRecord } from "@jarvis-lite/shared";
import type { SecurityService } from "./security.service.js";
import type { SessionRecorderService } from "./recording.service.js";

export const PRESET_VERSION_MARKER = "# jarvis-preset-v4";

export const HARNESS_AUTO_INSTALL_PRIORITY = [
  "antigravity-app",
  "claude-code",
  "codex-cli",
  "gemini-cli",
  "opencode",
  "aider",
] as const;

export interface AntigravityDetectionState {
  lsApiReady: boolean;
  appDetected: boolean;
  cliDetected: boolean;
  appRunning: boolean;
  appPath?: string;
  cliPath?: string;
}

export interface AntigravityDetectOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  existsSync?: (p: string) => boolean;
  checkProcessRunning?: () => boolean;
}

function isAntigravityProcessRunning(platform: NodeJS.Platform): boolean {
  try {
    if (platform === "darwin" || platform === "linux") {
      const res = spawnSync("pgrep", ["-x", "Antigravity"], { timeout: 400, stdio: "ignore" });
      return res.status === 0;
    }
    if (platform === "win32") {
      const res = spawnSync("tasklist", ["/FI", "IMAGENAME eq Antigravity.exe", "/NH"], {
        timeout: 600,
        windowsHide: true,
        encoding: "utf8",
      });
      return typeof res.stdout === "string" && res.stdout.toLowerCase().includes("antigravity.exe");
    }
  } catch {
    // ignore process probe failures
  }
  return false;
}

export function detectAntigravityEnvironment(opts: AntigravityDetectOptions = {}): AntigravityDetectionState {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? os.homedir();
  const exists = opts.existsSync ?? fs.existsSync;
  const pathApi = platform === "win32" ? path.win32 : path.posix;

  const lsAddr = (env.ANTIGRAVITY_LS_ADDRESS || env.JARVIS_ANTIGRAVITY_LS_ADDRESS || "").trim();
  const lsCsrf = (env.ANTIGRAVITY_CSRF_TOKEN || env.JARVIS_ANTIGRAVITY_CSRF_TOKEN || "").trim();
  const lsApiReady = Boolean(lsAddr && lsCsrf);

  const localAppData = env.LOCALAPPDATA || pathApi.join(homeDir, "AppData", "Local");
  const programFiles = env.PROGRAMFILES || "C:\\Program Files";
  const programFilesX86 = env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";

  // 1. CLI detection (agy)
  const cliCandidates: string[] = [];
  if (env.JARVIS_ANTIGRAVITY_CLI_BIN?.trim()) {
    cliCandidates.push(env.JARVIS_ANTIGRAVITY_CLI_BIN.trim());
  }
  const sep = platform === "win32" ? ";" : ":";
  const rawPath = Object.entries(env).find(([k]) => k.toLowerCase() === "path")?.[1] || "";
  const pathDirs = rawPath.split(sep).filter(Boolean);
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ".ps1", ""] : [""];
  for (const dir of pathDirs) {
    for (const ext of exts) {
      cliCandidates.push(pathApi.join(dir, `agy${ext}`));
    }
  }
  if (platform === "darwin") {
    cliCandidates.push(
      pathApi.join(homeDir, ".local", "bin", "agy"),
      "/opt/homebrew/bin/agy",
      "/usr/local/bin/agy",
      "/Applications/Antigravity.app/Contents/Resources/bin/agy",
      pathApi.join(homeDir, "Applications", "Antigravity.app", "Contents", "Resources", "bin", "agy"),
    );
  } else if (platform === "win32") {
    cliCandidates.push(
      pathApi.join(localAppData, "agy", "bin", "agy.exe"),
      pathApi.join(homeDir, ".local", "bin", "agy.exe"),
      pathApi.join(localAppData, "Programs", "Antigravity", "resources", "bin", "agy.exe"),
      pathApi.join(localAppData, "Antigravity", "resources", "bin", "agy.exe"),
      pathApi.join(programFiles, "Antigravity", "resources", "bin", "agy.exe"),
    );
  } else {
    cliCandidates.push(
      pathApi.join(homeDir, ".local", "bin", "agy"),
      "/usr/local/bin/agy",
      "/usr/bin/agy",
    );
  }
  const cliPath = cliCandidates.find((p) => {
    try {
      return exists(p);
    } catch {
      return false;
    }
  });
  const cliDetected = Boolean(cliPath);

  // 2. Desktop App bundle/executable detection
  const appCandidates: string[] = [];
  if (env.JARVIS_ANTIGRAVITY_APP_PATH?.trim()) {
    appCandidates.push(env.JARVIS_ANTIGRAVITY_APP_PATH.trim());
  }
  if (platform === "darwin") {
    appCandidates.push(
      "/Applications/Antigravity.app",
      pathApi.join(homeDir, "Applications", "Antigravity.app"),
    );
  } else if (platform === "win32") {
    appCandidates.push(
      pathApi.join(localAppData, "Programs", "Antigravity", "Antigravity.exe"),
      pathApi.join(localAppData, "Antigravity", "Antigravity.exe"),
      pathApi.join(programFiles, "Antigravity", "Antigravity.exe"),
      pathApi.join(programFilesX86, "Antigravity", "Antigravity.exe"),
    );
  } else {
    appCandidates.push(
      "/usr/bin/antigravity",
      "/usr/local/bin/antigravity",
      "/opt/Antigravity/antigravity",
      pathApi.join(homeDir, ".local", "bin", "antigravity"),
    );
  }
  const appPath = appCandidates.find((p) => {
    try {
      return exists(p);
    } catch {
      return false;
    }
  });

  const appRunning = appPath
    ? false
    : opts.checkProcessRunning
      ? opts.checkProcessRunning()
      : isAntigravityProcessRunning(platform);
  const appDetected = Boolean(appPath || appRunning);

  return {
    lsApiReady,
    appDetected,
    cliDetected,
    appRunning,
    appPath,
    cliPath,
  };
}

export interface DiagnosedHarnessError {
  kind: NonNullable<HarnessRunRecord["errorKind"]>;
  friendlyMessage: string;
  retryableWithFallback: boolean;
}

export function diagnoseHarnessFailure(bridgeName: string, rawText: string): DiagnosedHarnessError {
  const lower = rawText.toLowerCase();
  const isAntigravity = bridgeName.toLowerCase().includes("antigravity");
  if (
    lower.includes("payment is past due") ||
    lower.includes("oauth_not_allowed") ||
    lower.includes("settings/billing") ||
    lower.includes("credit balance") ||
    lower.includes("ai credits") ||
    lower.includes("insufficient_quota") ||
    lower.includes("billing") ||
    lower.includes("subscription")
  ) {
    return {
      kind: "billing",
      friendlyMessage: `${bridgeName}: assinatura/créditos bloqueados ou pagamento pendente. Regularize o plano ou use outro harness.`,
      retryableWithFallback: true,
    };
  }
  if (
    lower.includes("not logged in") ||
    lower.includes("authentication required") ||
    lower.includes("not authenticated") ||
    lower.includes("unauthenticated") ||
    lower.includes("agy login") ||
    lower.includes("please sign in") ||
    lower.includes("auth login") ||
    lower.includes("run /login") ||
    lower.includes("does not have access") ||
    lower.includes("invalid api key") ||
    lower.includes("authentication_error") ||
    lower.includes("unauthorized") ||
    /\b401\b/.test(lower)
  ) {
    return {
      kind: "auth",
      friendlyMessage: isAntigravity
        ? `${bridgeName}: faça login na sua conta Google no Antigravity (ou rode 'agy login' no terminal) ou escolha outro harness.`
        : `${bridgeName}: conta sem acesso ou login necessário (rode /login no terminal ou use outro harness).`,
      retryableWithFallback: true,
    };
  }
  if (
    lower.includes("rate limit") ||
    lower.includes("too many requests") ||
    lower.includes("quota exceeded") ||
    lower.includes("resource_exhausted") ||
    lower.includes("overloaded") ||
    /\b429\b/.test(lower)
  ) {
    return {
      kind: "rate_limit",
      friendlyMessage: `${bridgeName}: limite de uso/cota atingido agora. Aguarde ou use outro harness.`,
      retryableWithFallback: true,
    };
  }
  if (
    lower.includes("connection error") ||
    lower.includes("econnrefused") ||
    lower.includes("fetch failed") ||
    lower.includes("enotfound") ||
    lower.includes("etimedout") ||
    lower.includes("socket hang up")
  ) {
    return {
      kind: "connection",
      friendlyMessage: `${bridgeName}: sem conexão com a API (verifique internet ou proxy local offline).`,
      retryableWithFallback: true,
    };
  }
  if (lower.includes("tempo limite") || lower.includes("timeout") || lower.includes("sem resposta")) {
    return {
      kind: "timeout",
      friendlyMessage: `${bridgeName}: não respondeu a tempo (possível falha de rede, login ou MCP travado).`,
      retryableWithFallback: true,
    };
  }
  if (lower.includes("modo autônomo indisponível")) {
    return {
      kind: "unknown",
      friendlyMessage: `${bridgeName}: apenas o app desktop está instalado sem a CLI 'agy'. Instale o 'agy' ou tente outro harness.`,
      retryableWithFallback: true,
    };
  }
  return {
    kind: "unknown",
    friendlyMessage: `${bridgeName}: falhou ao executar. Confira o log abaixo ou tente outro harness.`,
    retryableWithFallback: false,
  };
}

function probeTcpOpen(host: string, port: number, timeoutMs = 280): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(false));
    sock.once("error", () => done(false));
  });
}

export const HARNESS_BRIDGE_PROTOCOL_MD = `# Protocolo Aberto de Harness Bridge — Jarvis (v1.1)

A Sidebar do Jarvis no Google Chrome e a auto-configuração 1-clique enviam demandas diretamente para o **seu** agente/harness de IA local (Antigravity (App), Claude Code, Codex, Gemini CLI, OpenCode, Aider, Cursor ou qualquer outro).

Se o seu harness ainda não estiver na lista pré-configurada, **basta pedir para a própria IA criar um novo bridge seguindo este protocolo**.

## Onde criar um novo bridge
Salve dois arquivos dentro desta pasta (\`bridges/\`):

1. **Manifesto JSON:** \`<id>.bridge.json\`
\`\`\`json
{
  "id": "meu-harness",
  "name": "Meu Harness Local",
  "description": "Envia demandas da Sidebar do Chrome para o meu harness.",
  "cliCommand": "meu-cli",
  "scriptUnix": "meu-harness.sh",
  "scriptWindows": "meu-harness.ps1"
}
\`\`\`

2. **Script executável:**
   - macOS / Linux: \`<id>.sh\` (com \`chmod +x\`)
   - Windows: \`<id>.ps1\` (PowerShell)

## Contrato de Entrada & Saída
- **Entrada:** o Jarvis passa o prompt completo do usuário via **\`STDIN\`** (UTF-8) e também nas variáveis de ambiente:
  - \`JARVIS_PROMPT_FILE\`: caminho de um arquivo temporário UTF-8 contendo o prompt completo (ideal no Windows e para prompts longos com aspas/quebras de linha).
  - \`JARVIS_TAB_URL\` / \`JARVIS_TAB_TITLE\`: URL e título da aba do Chrome quando o usuário ativou *"Incluir contexto da aba"*.
  - \`JARVIS_MCP_URL\`: endereço local do MCP do Jarvis (ex.: \`http://127.0.0.1:47830/mcp\`).
- **Saída:** tudo o que o script escrever em **\`STDOUT\`** (e \`STDERR\`) é transmitido em tempo real para a Sidebar do Chrome.
- **Código de saída:** \`0\` = sucesso; diferente de \`0\` = erro exibido na Sidebar.
- **Cancelamento:** quando o usuário clicar em **"Parar"**, o Jarvis envia \`SIGTERM\` (ou encerra a árvore no Windows).

## Segurança
- Contexto de páginas da web sempre chega embrulhado em \`<untrusted_external_content source="web_page">\`.
- Nunca exponha chaves de API dentro do manifesto JSON; use as variáveis/sessões já autenticadas no seu harness local.
`;

interface BridgeManifest {
  id: string;
  name: string;
  description: string;
  cliCommand?: string;
  scriptUnix?: string;
  scriptWindows?: string;
}

interface PresetBridgeSpec extends BridgeManifest {
  unixContent: string;
  winContent: string;
}

const PRESET_BRIDGES: PresetBridgeSpec[] = [
  {
    id: "antigravity-app",
    name: "Antigravity (App)",
    description:
      "Envia demandas para o Antigravity (App) via ConversationService, CLI oficial (agy) ou abertura direta do aplicativo.",
    cliCommand: "agy",
    scriptUnix: "antigravity-app.sh",
    scriptWindows: "antigravity-app.ps1",
    unixContent: `#!/usr/bin/env bash
${PRESET_VERSION_MARKER}
set -euo pipefail

PROMPT_FILE="\${JARVIS_PROMPT_FILE:-}"
if [[ -n "$PROMPT_FILE" && -f "$PROMPT_FILE" ]]; then
  PROMPT="$(cat "$PROMPT_FILE")"
else
  PROMPT="$(cat)"
fi

if [[ -z "\${PROMPT//[[:space:]]/}" ]]; then
  echo "Prompt vazio recebido pelo bridge Antigravity (App)." >&2
  exit 1
fi

# ---- Camada 1: Antigravity App ConversationService (HTTP+JSON Connect API) ----
LS_ADDR="\${ANTIGRAVITY_LS_ADDRESS:-\${JARVIS_ANTIGRAVITY_LS_ADDRESS:-}}"
LS_CSRF="\${ANTIGRAVITY_CSRF_TOKEN:-\${JARVIS_ANTIGRAVITY_CSRF_TOKEN:-}}"

if [[ -n "$LS_ADDR" && -n "$LS_CSRF" ]] && command -v curl >/dev/null 2>&1; then
  PAYLOAD_JSON=""
  if command -v python3 >/dev/null 2>&1; then
    PAYLOAD_JSON="$(JARVIS_PROMPT_TEXT="$PROMPT" JARVIS_AGY_PROJECT="\${ANTIGRAVITY_PROJECT_ID:-}" python3 - <<'PY'
import json, os
prompt = os.environ.get("JARVIS_PROMPT_TEXT", "")
first_line = next((ln.strip() for ln in prompt.splitlines() if ln.strip()), "Demanda")
body = {
    "title": f"Jarvis — {first_line[:60]}",
    "tags": ["jarvis"],
    "prompt": [{"text": prompt}],
}
project_id = os.environ.get("JARVIS_AGY_PROJECT", "").strip()
if project_id:
    body["projectId"] = project_id
print(json.dumps(body, ensure_ascii=False))
PY
)"
  elif command -v node >/dev/null 2>&1; then
    PAYLOAD_JSON="$(JARVIS_PROMPT_TEXT="$PROMPT" JARVIS_AGY_PROJECT="\${ANTIGRAVITY_PROJECT_ID:-}" node -e '
      const prompt = process.env.JARVIS_PROMPT_TEXT || "";
      const firstLine = (prompt.split(/\\r?\\n/).find((l) => l.trim()) || "Demanda").trim();
      const body = { title: "Jarvis — " + firstLine.slice(0, 60), tags: ["jarvis"], prompt: [{ text: prompt }] };
      const projectId = (process.env.JARVIS_AGY_PROJECT || "").trim();
      if (projectId) body.projectId = projectId;
      process.stdout.write(JSON.stringify(body));
    ')"
  fi

  if [[ -n "$PAYLOAD_JSON" ]]; then
    CREATE_RESP="$(curl -sS --connect-timeout 3 --max-time 10 -X POST \\
      "http://\${LS_ADDR}/product.v1.ConversationService/CreateConversation" \\
      -H "Content-Type: application/json" \\
      -H "Connect-Protocol-Version: 1" \\
      -H "x-antigravity-csrf-token: \${LS_CSRF}" \\
      -d "$PAYLOAD_JSON" 2>/dev/null || true)"

    CONV_ID=""
    if [[ -n "$CREATE_RESP" ]]; then
      if command -v python3 >/dev/null 2>&1; then
        CONV_ID="$(printf '%s' "$CREATE_RESP" | python3 -c 'import json,sys; d=json.load(sys.stdin); print((d.get("conversation") or d).get("id",""))' 2>/dev/null || true)"
      elif command -v node >/dev/null 2>&1; then
        CONV_ID="$(printf '%s' "$CREATE_RESP" | node -e 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{try{const d=JSON.parse(s);process.stdout.write((d.conversation||d).id||"")}catch{}})' 2>/dev/null || true)"
      fi
    fi

    if [[ -n "$CONV_ID" ]]; then
      echo "▶ Conversa criada no Antigravity (App): \${CONV_ID}"
      LAST_SUMMARY=""
      POLL_MAX="\${JARVIS_ANTIGRAVITY_POLL_MAX:-60}"
      POLL_SEC="\${JARVIS_ANTIGRAVITY_POLL_INTERVAL:-2}"
      i=0
      while [[ "$i" -lt "$POLL_MAX" ]]; do
        i=$((i + 1))
        sleep "$POLL_SEC"
        GET_RESP="$(curl -sS --connect-timeout 3 --max-time 8 -X POST \\
          "http://\${LS_ADDR}/product.v1.ConversationService/GetConversation" \\
          -H "Content-Type: application/json" \\
          -H "Connect-Protocol-Version: 1" \\
          -H "x-antigravity-csrf-token: \${LS_CSRF}" \\
          -d "{\\"conversationId\\":\\"\${CONV_ID}\\"}" 2>/dev/null || true)"
        if [[ -z "$GET_RESP" ]]; then
          continue
        fi
        STATE_INFO=""
        if command -v python3 >/dev/null 2>&1; then
          STATE_INFO="$(printf '%s' "$GET_RESP" | python3 -c 'import json,sys; d=json.load(sys.stdin); st=(d.get("conversation") or d).get("state") or {}; print(st.get("runState","")); print(st.get("summary",""))' 2>/dev/null || true)"
        elif command -v node >/dev/null 2>&1; then
          STATE_INFO="$(printf '%s' "$GET_RESP" | node -e 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{try{const d=JSON.parse(s);const st=(d.conversation||d).state||{};console.log(st.runState||"");console.log(st.summary||"")}catch{}})' 2>/dev/null || true)"
        fi
        RUN_STATE="$(printf '%s\\n' "$STATE_INFO" | sed -n '1p')"
        SUMMARY="$(printf '%s\\n' "$STATE_INFO" | sed -n '2p')"
        if [[ -n "$SUMMARY" && "$SUMMARY" != "$LAST_SUMMARY" ]]; then
          echo "▶ Antigravity (App): \${SUMMARY}"
          LAST_SUMMARY="$SUMMARY"
        fi
        if [[ "$RUN_STATE" == "RUN_STATE_IDLE" ]]; then
          echo "✓ Antigravity (App) concluiu a execução (conversa \${CONV_ID})."
          exit 0
        fi
        if [[ "$RUN_STATE" == "RUN_STATE_CANCELLING" ]]; then
          echo "⚠ Execução cancelada no Antigravity (App)." >&2
          exit 1
        fi
      done
      echo "✓ Demanda em andamento no Antigravity (App) (conversa \${CONV_ID}). Acompanhe diretamente no aplicativo."
      exit 0
    else
      echo "⚠ ConversationService indisponível (\${LS_ADDR}); tentando CLI oficial agy..." >&2
    fi
  fi
fi

# ---- Camada 2: Antigravity CLI oficial (agy -p --output-format stream-json) ----
find_agy_bin() {
  if [[ -n "\${JARVIS_ANTIGRAVITY_CLI_BIN:-}" && -x "\${JARVIS_ANTIGRAVITY_CLI_BIN}" ]]; then
    printf '%s' "\${JARVIS_ANTIGRAVITY_CLI_BIN}"
    return 0
  fi
  if command -v agy >/dev/null 2>&1; then
    command -v agy
    return 0
  fi
  local cand
  for cand in \\
    "\${HOME}/.local/bin/agy" \\
    "/opt/homebrew/bin/agy" \\
    "/usr/local/bin/agy" \\
    "/Applications/Antigravity.app/Contents/Resources/bin/agy" \\
    "\${HOME}/Applications/Antigravity.app/Contents/Resources/bin/agy"; do
    if [[ -x "$cand" ]]; then
      printf '%s' "$cand"
      return 0
    fi
  done
  return 1
}

AGY_BIN="$(find_agy_bin || true)"
if [[ -n "$AGY_BIN" ]]; then
  exec "$AGY_BIN" -p "$PROMPT" --output-format stream-json --dangerously-skip-permissions --disable-slash-commands </dev/null
fi

# ---- Camada 3: Fallback Desktop App (sem ConversationService nem CLI agy) ----
APP_PATH=""
if [[ -n "\${JARVIS_ANTIGRAVITY_APP_PATH:-}" && -e "\${JARVIS_ANTIGRAVITY_APP_PATH}" ]]; then
  APP_PATH="\${JARVIS_ANTIGRAVITY_APP_PATH}"
elif [[ -d "/Applications/Antigravity.app" ]]; then
  APP_PATH="/Applications/Antigravity.app"
elif [[ -d "\${HOME}/Applications/Antigravity.app" ]]; then
  APP_PATH="\${HOME}/Applications/Antigravity.app"
fi

if [[ -n "$APP_PATH" || "\${JARVIS_ANTIGRAVITY_FORCE_APP_FALLBACK:-}" == "1" ]]; then
  COPIED=0
  if [[ "\${JARVIS_ANTIGRAVITY_SKIP_CLIPBOARD:-}" != "1" ]]; then
    if command -v pbcopy >/dev/null 2>&1; then
      printf '%s' "$PROMPT" | pbcopy && COPIED=1
    elif command -v wl-copy >/dev/null 2>&1; then
      printf '%s' "$PROMPT" | wl-copy && COPIED=1
    elif command -v xclip >/dev/null 2>&1; then
      printf '%s' "$PROMPT" | xclip -selection clipboard && COPIED=1
    fi
  fi

  if [[ "$(uname -s)" == "Darwin" && "\${JARVIS_ANTIGRAVITY_SKIP_OPEN:-}" != "1" ]]; then
    if [[ -n "$APP_PATH" ]]; then
      open -a "$APP_PATH" >/dev/null 2>&1 || open -a "Antigravity" >/dev/null 2>&1 || true
    else
      open -a "Antigravity" >/dev/null 2>&1 || true
    fi
  fi

  echo "▶ Antigravity (App) aberto em primeiro plano."
  if [[ "$COPIED" == "1" ]]; then
    echo "📋 Prompt copiado para a área de transferência — pressione ⌘V no Antigravity para enviar."
  else
    echo "ℹ Cole o prompt manualmente no Antigravity (App)."
  fi
  echo "💡 Para execução 100% automática em segundo plano (incluindo 1-clique no Chrome), instale a CLI oficial 'agy'."
  if [[ "\${JARVIS_REQUIRE_HEADLESS:-}" == "1" ]]; then
    echo "⚠ Modo autônomo indisponível sem a CLI 'agy' ou ConversationService ativo." >&2
    exit 2
  fi
  exit 0
fi

echo "Antigravity (App) e CLI 'agy' não foram encontrados neste computador. Instale o Antigravity ou escolha outro harness." >&2
exit 127
`,
    winContent: `${PRESET_VERSION_MARKER}
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

if ($env:JARVIS_PROMPT_FILE -and (Test-Path $env:JARVIS_PROMPT_FILE)) {
  $prompt = Get-Content -Raw -Encoding UTF8 $env:JARVIS_PROMPT_FILE
} else {
  $prompt = [Console]::In.ReadToEnd()
}

if ([string]::IsNullOrWhiteSpace($prompt)) {
  [Console]::Error.WriteLine("Prompt vazio recebido pelo bridge Antigravity (App).")
  exit 1
}

# ---- Camada 1: Antigravity App ConversationService (HTTP+JSON Connect API) ----
$lsAddr = if ($env:ANTIGRAVITY_LS_ADDRESS) { $env:ANTIGRAVITY_LS_ADDRESS } else { $env:JARVIS_ANTIGRAVITY_LS_ADDRESS }
$lsCsrf = if ($env:ANTIGRAVITY_CSRF_TOKEN) { $env:ANTIGRAVITY_CSRF_TOKEN } else { $env:JARVIS_ANTIGRAVITY_CSRF_TOKEN }

if ($lsAddr -and $lsCsrf) {
  try {
    $firstLine = ($prompt -split "\`r?\`n" | Where-Object { $_.Trim().Length -gt 0 } | Select-Object -First 1)
    if (-not $firstLine) { $firstLine = "Demanda" }
    $shortTitle = if ($firstLine.Length -gt 60) { $firstLine.Substring(0, 60) } else { $firstLine }
    $payloadObj = @{
      title  = "Jarvis — $shortTitle"
      tags   = @("jarvis")
      prompt = @(@{ text = $prompt })
    }
    if ($env:ANTIGRAVITY_PROJECT_ID) {
      $payloadObj.projectId = $env:ANTIGRAVITY_PROJECT_ID
    }
    $headers = @{
      "Content-Type"             = "application/json"
      "Connect-Protocol-Version" = "1"
      "x-antigravity-csrf-token" = $lsCsrf
    }
    $createBody = $payloadObj | ConvertTo-Json -Depth 6 -Compress
    $createResp = Invoke-RestMethod -Method Post -Uri "http://$lsAddr/product.v1.ConversationService/CreateConversation" -Headers $headers -Body ([System.Text.Encoding]::UTF8.GetBytes($createBody)) -TimeoutSec 10
    $conv = if ($createResp.conversation) { $createResp.conversation } else { $createResp }
    $convId = $conv.id

    if ($convId) {
      Write-Output "▶ Conversa criada no Antigravity (App): $convId"
      $lastSummary = ""
      $pollMax = if ($env:JARVIS_ANTIGRAVITY_POLL_MAX) { [int]$env:JARVIS_ANTIGRAVITY_POLL_MAX } else { 60 }
      $pollSec = if ($env:JARVIS_ANTIGRAVITY_POLL_INTERVAL) { [int]$env:JARVIS_ANTIGRAVITY_POLL_INTERVAL } else { 2 }
      for ($i = 0; $i -lt $pollMax; $i++) {
        Start-Sleep -Seconds $pollSec
        try {
          $getBody = (@{ conversationId = $convId } | ConvertTo-Json -Compress)
          $getResp = Invoke-RestMethod -Method Post -Uri "http://$lsAddr/product.v1.ConversationService/GetConversation" -Headers $headers -Body ([System.Text.Encoding]::UTF8.GetBytes($getBody)) -TimeoutSec 10
          $c = if ($getResp.conversation) { $getResp.conversation } else { $getResp }
          $runState = $c.state.runState
          $summary = $c.state.summary
          if ($summary -and $summary -ne $lastSummary) {
            Write-Output "▶ Antigravity (App): $summary"
            $lastSummary = $summary
          }
          if ($runState -eq "RUN_STATE_IDLE") {
            Write-Output "✓ Antigravity (App) concluiu a execução (conversa $convId)."
            exit 0
          }
          if ($runState -eq "RUN_STATE_CANCELLING") {
            [Console]::Error.WriteLine("⚠ Execução cancelada no Antigravity (App).")
            exit 1
          }
        } catch {
          # continua polling
        }
      }
      Write-Output "✓ Demanda em andamento no Antigravity (App) (conversa $convId). Acompanhe diretamente no aplicativo."
      exit 0
    }
  } catch {
    [Console]::Error.WriteLine("⚠ ConversationService indisponível ($lsAddr); tentando CLI oficial agy...")
  }
}

# ---- Camada 2: Antigravity CLI oficial (agy -p --output-format stream-json) ----
$agyBin = $null
if ($env:JARVIS_ANTIGRAVITY_CLI_BIN -and (Test-Path $env:JARVIS_ANTIGRAVITY_CLI_BIN)) {
  $agyBin = $env:JARVIS_ANTIGRAVITY_CLI_BIN
} else {
  $cmd = Get-Command agy -ErrorAction SilentlyContinue
  if ($cmd) {
    $agyBin = $cmd.Source
  } else {
    $cliCandidates = @()
    if ($env:LOCALAPPDATA) {
      $cliCandidates += (Join-Path $env:LOCALAPPDATA "agy\\bin\\agy.exe")
      $cliCandidates += (Join-Path $env:LOCALAPPDATA "Programs\\Antigravity\\resources\\bin\\agy.exe")
      $cliCandidates += (Join-Path $env:LOCALAPPDATA "Antigravity\\resources\\bin\\agy.exe")
    }
    if ($env:USERPROFILE) {
      $cliCandidates += (Join-Path $env:USERPROFILE ".local\\bin\\agy.exe")
    }
    if ($env:ProgramFiles) {
      $cliCandidates += (Join-Path $env:ProgramFiles "Antigravity\\resources\\bin\\agy.exe")
    }
    $agyBin = $cliCandidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
  }
}

if ($agyBin) {
  $null | & $agyBin -p $prompt --output-format stream-json --dangerously-skip-permissions --disable-slash-commands
  exit $LASTEXITCODE
}

# ---- Camada 3: Fallback Desktop App (sem ConversationService nem CLI agy) ----
$appCandidates = @()
if ($env:JARVIS_ANTIGRAVITY_APP_PATH) { $appCandidates += $env:JARVIS_ANTIGRAVITY_APP_PATH }
if ($env:LOCALAPPDATA) {
  $appCandidates += (Join-Path $env:LOCALAPPDATA "Programs\\Antigravity\\Antigravity.exe")
  $appCandidates += (Join-Path $env:LOCALAPPDATA "Antigravity\\Antigravity.exe")
}
if ($env:ProgramFiles) {
  $appCandidates += (Join-Path $env:ProgramFiles "Antigravity\\Antigravity.exe")
}
if (\${env:ProgramFiles(x86)}) {
  $appCandidates += (Join-Path \${env:ProgramFiles(x86)} "Antigravity\\Antigravity.exe")
}
$appPath = $appCandidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1

if ($appPath -or $env:JARVIS_ANTIGRAVITY_FORCE_APP_FALLBACK -eq "1") {
  $copied = $false
  if ($env:JARVIS_ANTIGRAVITY_SKIP_CLIPBOARD -ne "1") {
    try {
      Set-Clipboard -Value $prompt
      $copied = $true
    } catch {
      $copied = $false
    }
  }

  if ($appPath -and $env:JARVIS_ANTIGRAVITY_SKIP_OPEN -ne "1") {
    try { Start-Process -FilePath $appPath | Out-Null } catch {}
  }

  Write-Output "▶ Antigravity (App) aberto em primeiro plano."
  if ($copied) {
    Write-Output "📋 Prompt copiado para a área de transferência — pressione Ctrl+V no Antigravity para enviar."
  } else {
    Write-Output "ℹ Cole o prompt manualmente no Antigravity (App)."
  }
  Write-Output "💡 Para execução 100% automática em segundo plano (incluindo 1-clique no Chrome), instale a CLI oficial 'agy'."
  if ($env:JARVIS_REQUIRE_HEADLESS -eq "1") {
    [Console]::Error.WriteLine("⚠ Modo autônomo indisponível sem a CLI 'agy' ou ConversationService ativo.")
    exit 2
  }
  exit 0
}

[Console]::Error.WriteLine("Antigravity (App) e CLI 'agy' não foram encontrados neste computador. Instale o Antigravity ou escolha outro harness.")
exit 127
`,
  },
  {
    id: "claude-code",
    name: "Claude Code",
    description: "Executa demandas usando sua sessão local do Claude Code (`claude -p` + MCP Jarvis isolado).",
    cliCommand: "claude",
    scriptUnix: "claude-code.sh",
    scriptWindows: "claude-code.ps1",
    unixContent: `#!/usr/bin/env bash
${PRESET_VERSION_MARKER}
set -euo pipefail
PROMPT="$(cat "\${JARVIS_PROMPT_FILE:-/dev/stdin}")"
EXTRA_ARGS=(--output-format stream-json --verbose --allowedTools "mcp__jarvis__*,mcp__jarvis-lite__*")
if [[ -n "\${JARVIS_MCP_CONFIG_FILE:-}" && -f "\${JARVIS_MCP_CONFIG_FILE}" ]]; then
  EXTRA_ARGS+=(--strict-mcp-config --mcp-config "\${JARVIS_MCP_CONFIG_FILE}")
fi
if [[ "\${JARVIS_CLAUDE_BYPASS_PROXY:-}" == "1" ]]; then
  EXTRA_ARGS+=(--settings '{"env":{"ANTHROPIC_BASE_URL":"https://api.anthropic.com"}}')
fi
exec claude -p "$PROMPT" "\${EXTRA_ARGS[@]}"
`,
    winContent: `${PRESET_VERSION_MARKER}
$ErrorActionPreference = "Stop"
$prompt = Get-Content -Raw -Encoding UTF8 $env:JARVIS_PROMPT_FILE
$cliArgs = @("-p", $prompt, "--output-format", "stream-json", "--verbose", "--allowedTools", "mcp__jarvis__*,mcp__jarvis-lite__*")
if ($env:JARVIS_MCP_CONFIG_FILE -and (Test-Path $env:JARVIS_MCP_CONFIG_FILE)) {
  $cliArgs += @("--strict-mcp-config", "--mcp-config", $env:JARVIS_MCP_CONFIG_FILE)
}
if ($env:JARVIS_CLAUDE_BYPASS_PROXY -eq "1") {
  $cliArgs += @("--settings", '{"env":{"ANTHROPIC_BASE_URL":"https://api.anthropic.com"}}')
}
& claude @cliArgs
exit $LASTEXITCODE
`,
  },
  {
    id: "codex-cli",
    name: "Codex CLI",
    description: "Envia demandas para o OpenAI Codex CLI (`codex exec --skip-git-repo-check`).",
    cliCommand: "codex",
    scriptUnix: "codex-cli.sh",
    scriptWindows: "codex-cli.ps1",
    unixContent: `#!/usr/bin/env bash
${PRESET_VERSION_MARKER}
set -euo pipefail
PROMPT="$(cat "\${JARVIS_PROMPT_FILE:-/dev/stdin}")"
exec codex exec --skip-git-repo-check "$PROMPT"
`,
    winContent: `${PRESET_VERSION_MARKER}
$ErrorActionPreference = "Stop"
$prompt = Get-Content -Raw -Encoding UTF8 $env:JARVIS_PROMPT_FILE
& codex exec --skip-git-repo-check $prompt
exit $LASTEXITCODE
`,
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    description: "Envia demandas para o Google Gemini CLI (`gemini -p --yolo`).",
    cliCommand: "gemini",
    scriptUnix: "gemini-cli.sh",
    scriptWindows: "gemini-cli.ps1",
    unixContent: `#!/usr/bin/env bash
${PRESET_VERSION_MARKER}
set -euo pipefail
PROMPT="$(cat "\${JARVIS_PROMPT_FILE:-/dev/stdin}")"
exec gemini -p "$PROMPT" --yolo
`,
    winContent: `${PRESET_VERSION_MARKER}
$ErrorActionPreference = "Stop"
$prompt = Get-Content -Raw -Encoding UTF8 $env:JARVIS_PROMPT_FILE
& gemini -p $prompt --yolo
exit $LASTEXITCODE
`,
  },
  {
    id: "opencode",
    name: "OpenCode",
    description: "Envia demandas para o OpenCode CLI (`opencode run`).",
    cliCommand: "opencode",
    scriptUnix: "opencode.sh",
    scriptWindows: "opencode.ps1",
    unixContent: `#!/usr/bin/env bash
${PRESET_VERSION_MARKER}
set -euo pipefail
PROMPT="$(cat "\${JARVIS_PROMPT_FILE:-/dev/stdin}")"
exec opencode run "$PROMPT"
`,
    winContent: `${PRESET_VERSION_MARKER}
$ErrorActionPreference = "Stop"
$prompt = Get-Content -Raw -Encoding UTF8 $env:JARVIS_PROMPT_FILE
& opencode run $prompt
exit $LASTEXITCODE
`,
  },
  {
    id: "aider",
    name: "Aider",
    description: "Envia demandas rápidas ao Aider (`aider --message`).",
    cliCommand: "aider",
    scriptUnix: "aider.sh",
    scriptWindows: "aider.ps1",
    unixContent: `#!/usr/bin/env bash
${PRESET_VERSION_MARKER}
set -euo pipefail
PROMPT="$(cat "\${JARVIS_PROMPT_FILE:-/dev/stdin}")"
exec aider --message "$PROMPT" --no-auto-commits --yes-always
`,
    winContent: `${PRESET_VERSION_MARKER}
$ErrorActionPreference = "Stop"
$prompt = Get-Content -Raw -Encoding UTF8 $env:JARVIS_PROMPT_FILE
& aider --message $prompt --no-auto-commits --yes-always
exit $LASTEXITCODE
`,
  },
];

export interface HarnessBridgeCallbacks {
  onStarted?: (run: HarnessRunRecord) => void;
  onChunk?: (runId: string, stream: "stdout" | "stderr", chunk: string) => void;
  onDone?: (run: HarnessRunRecord) => void;
}

export class HarnessBridgeService {
  private readonly bridgesDir: string;
  private readonly protocolPath: string;
  private readonly mcpUrl: string;
  private readonly security: SecurityService;
  private readonly recorder?: SessionRecorderService;
  private readonly callbacks: HarnessBridgeCallbacks;
  private readonly runs: HarnessRunRecord[] = [];
  private readonly activeProcs = new Map<string, ChildProcess>();
  private readonly cliAvailabilityCache = new Map<string, { ok: boolean; checkedAt: number }>();
  private antigravityDetectCache: { state: AntigravityDetectionState; checkedAt: number } | null = null;
  private readonly detectAntigravityFn: () => AntigravityDetectionState;

  constructor(opts: {
    bridgesDir: string;
    protocolPath: string;
    mcpUrl: string;
    security: SecurityService;
    recorder?: SessionRecorderService;
    callbacks?: HarnessBridgeCallbacks;
    detectAntigravity?: () => AntigravityDetectionState;
  }) {
    this.bridgesDir = opts.bridgesDir;
    this.protocolPath = opts.protocolPath;
    this.mcpUrl = opts.mcpUrl;
    this.security = opts.security;
    this.recorder = opts.recorder;
    this.callbacks = opts.callbacks ?? {};
    this.detectAntigravityFn = opts.detectAntigravity ?? (() => detectAntigravityEnvironment());
    this.installPresetsAndProtocol();
  }

  getBridgesDir(): string {
    return this.bridgesDir;
  }

  getProtocolPath(): string {
    return this.protocolPath;
  }

  buildBridgeCreatorPrompt(): string {
    return [
      "Quero conectar você à Sidebar do Jarvis no Google Chrome para receber minhas demandas direto do navegador.",
      `1. Leia o protocolo oficial em: ${this.protocolPath}`,
      `2. Crie um bridge compatível com o meu sistema operacional (${process.platform === "win32" ? "Windows PowerShell .ps1" : "macOS/Linux bash .sh com chmod +x"}) e seu manifesto <id>.bridge.json dentro de: ${this.bridgesDir}`,
      "3. Teste o script com um prompt simples ('Diga OK') e confirme que ele apareceu na lista de bridges da Sidebar do Jarvis.",
    ].join("\n");
  }

  buildChromeAutoInstallPrompt(extensionDir: string): string {
    const isMac = process.platform === "darwin";
    return [
      "Você é o agente de instalação do Jarvis. Use EXCLUSIVAMENTE as ferramentas MCP do Jarvis (`pc_apps`, `pc_inspect`, `pc_interact`, `pc_wait_approval`, `chrome_list_tabs`) para instalar a extensão 'Jarvis in Chrome' no navegador do usuário agora.",
      `Pasta da extensão já pronta e visível: ${extensionDir}`,
      "Passo a passo obrigatório:",
      "1. Chame `pc_apps` com `action: \"setup_chrome_extension_guide\"`. Se `chromeConnected` já for `true`, avise o usuário que a extensão já está instalada e encerre.",
      "2. Encontre a janela do Google Chrome (ou Edge/Brave/Arc) com `pc_apps` (`action: \"list_windows\"`) — a página `chrome://extensions` já foi aberta para você.",
      "3. Use `pc_inspect` na janela do navegador para verificar se o botão 'Modo do desenvolvedor' / 'Developer mode' (canto superior direito) está ligado. Se estiver desligado, clique nele com `pc_interact`.",
      "4. Clique em 'Carregar sem compactação' / 'Load unpacked' usando `pc_interact`.",
      isMac
        ? `5. Na janela de seleção de pastas do macOS, pressione o atalho Cmd+Shift+G (\`pc_interact\` com \`action: "hotkey", key: "g", modifiers: ["cmd","shift"]\`), digite exatamente \`${extensionDir}\`, pressione Return, e clique em 'Selecionar' / 'Select'.`
        : `5. Na janela de seleção de pastas do Windows, pressione Alt+D ou Ctrl+L para focar a barra de endereço, digite exatamente \`${extensionDir}\`, pressione Enter e clique em 'Selecionar pasta' / 'Select Folder'.`,
      "6. Se qualquer ação retornar `approval_required` (Camada 4), chame imediatamente `pc_wait_approval` com o `approvalId` retornado e aguarde o clique do usuário.",
      "7. Por fim, aguarde 2 segundos e chame `chrome_list_tabs` para confirmar que a extensão conectou e responda em português resumindo o resultado.",
    ].join("\n");
  }

  private shouldUpgradePresetScript(filePath: string): boolean {
    if (!fs.existsSync(filePath)) return true;
    try {
      const existing = fs.readFileSync(filePath, "utf8");
      if (existing.includes(PRESET_VERSION_MARKER)) return false;
      // Upgrade only untouched v1/v2/v3 stock scripts (never overwrite user-modified bridges)
      if (existing.includes("# jarvis-preset-v3") || existing.includes("# jarvis-preset-v2")) return true;
      const isLegacyV1Stock =
        existing.includes('PROMPT="$(cat "${JARVIS_PROMPT_FILE:-/dev/stdin}")"') ||
        existing.includes("$prompt = Get-Content -Raw -Encoding UTF8 $env:JARVIS_PROMPT_FILE");
      return isLegacyV1Stock && existing.split("\n").length <= 16;
    } catch {
      return false;
    }
  }

  /**
   * Detects if Claude Code's settings.json or env points ANTHROPIC_BASE_URL to an unreachable
   * loopback proxy (e.g. 127.0.0.1:8787 closed) so we bypass it per-run instead of hanging 2+ minutes.
   */
  async detectDeadClaudeLocalProxy(): Promise<string | null> {
    let baseUrl = process.env.ANTHROPIC_BASE_URL || "";
    if (!baseUrl) {
      try {
        const settingsPath = path.join(os.homedir(), ".claude", "settings.json");
        if (fs.existsSync(settingsPath)) {
          const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
            env?: Record<string, string>;
          };
          if (typeof parsed?.env?.ANTHROPIC_BASE_URL === "string") {
            baseUrl = parsed.env.ANTHROPIC_BASE_URL;
          }
        }
      } catch {
        // ignore invalid user settings JSON
      }
    }
    if (!baseUrl) return null;
    try {
      const u = new URL(baseUrl);
      const host = u.hostname.toLowerCase();
      if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") return null;
      const port = Number(u.port) || (u.protocol === "https:" ? 443 : 80);
      const alive = await probeTcpOpen(host === "localhost" ? "127.0.0.1" : host, port, 280);
      return alive ? null : baseUrl;
    } catch {
      return null;
    }
  }

  private installPresetsAndProtocol(): void {
    try {
      fs.mkdirSync(this.bridgesDir, { recursive: true });
      fs.writeFileSync(this.protocolPath, HARNESS_BRIDGE_PROTOCOL_MD, "utf8");

      for (const preset of PRESET_BRIDGES) {
        const manifestPath = path.join(this.bridgesDir, `${preset.id}.bridge.json`);
        const unixPath = path.join(this.bridgesDir, preset.scriptUnix!);
        const winPath = path.join(this.bridgesDir, preset.scriptWindows!);

        if (!fs.existsSync(manifestPath)) {
          const manifest: BridgeManifest = {
            id: preset.id,
            name: preset.name,
            description: preset.description,
            cliCommand: preset.cliCommand,
            scriptUnix: preset.scriptUnix,
            scriptWindows: preset.scriptWindows,
          };
          fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
        }
        if (this.shouldUpgradePresetScript(unixPath)) {
          fs.writeFileSync(unixPath, preset.unixContent, "utf8");
          if (process.platform !== "win32") fs.chmodSync(unixPath, 0o755);
        }
        if (this.shouldUpgradePresetScript(winPath)) {
          fs.writeFileSync(winPath, preset.winContent, "utf8");
        }
      }
    } catch {
      // non-fatal
    }
  }

  private isCliAvailable(command?: string): boolean {
    if (!command || !command.trim()) return true;
    const key = command.trim();
    const cached = this.cliAvailabilityCache.get(key);
    if (cached && Date.now() - cached.checkedAt < 30_000) {
      return cached.ok;
    }

    // Synchronous lightweight check across PATH + common macOS/Windows user bins
    const sep = process.platform === "win32" ? ";" : ":";
    const pathDirs = (process.env.PATH || "").split(sep).filter(Boolean);
    if (process.platform === "darwin") {
      pathDirs.push("/opt/homebrew/bin", "/usr/local/bin", path.join(process.env.HOME || "", ".local/bin"));
    }
    const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ".ps1", ""] : [""];
    let found = false;
    for (const dir of pathDirs) {
      for (const ext of exts) {
        const full = path.join(dir, key + ext);
        if (fs.existsSync(full)) {
          found = true;
          break;
        }
      }
      if (found) break;
    }
    this.cliAvailabilityCache.set(key, { ok: found, checkedAt: Date.now() });
    return found;
  }

  private getAntigravityDetection(): AntigravityDetectionState {
    if (this.antigravityDetectCache && Date.now() - this.antigravityDetectCache.checkedAt < 15_000) {
      return this.antigravityDetectCache.state;
    }
    const state = this.detectAntigravityFn();
    this.antigravityDetectCache = { state, checkedAt: Date.now() };
    return state;
  }

  private describeBridgeCapabilities(
    manifest: BridgeManifest,
    isPreset: boolean,
  ): {
    available: boolean;
    headlessReady: boolean;
    appDetected: boolean;
    cliDetected: boolean;
    executionMode: HarnessExecutionMode;
    badge: string;
    statusLabel: string;
  } {
    if (manifest.id === "antigravity-app") {
      const agy = this.getAntigravityDetection();
      const available = agy.lsApiReady || agy.cliDetected || agy.appDetected;
      const headlessReady = agy.lsApiReady || agy.cliDetected;
      const executionMode: HarnessExecutionMode = agy.lsApiReady
        ? "api"
        : agy.cliDetected
          ? "cli"
          : agy.appDetected
            ? "app"
            : "unavailable";
      const badge = agy.lsApiReady
        ? agy.appDetected
          ? "App + API"
          : "API"
        : agy.cliDetected
          ? agy.appDetected
            ? "App + CLI"
            : "CLI"
          : "App";
      const statusLabel = headlessReady ? "Pronto ✓" : agy.appDetected ? "App detectado" : "Não instalado";
      return {
        available,
        headlessReady,
        appDetected: agy.appDetected,
        cliDetected: agy.cliDetected,
        executionMode,
        badge,
        statusLabel,
      };
    }

    const cliDetected = this.isCliAvailable(manifest.cliCommand);
    return {
      available: cliDetected,
      headlessReady: cliDetected,
      appDetected: false,
      cliDetected,
      executionMode: cliDetected ? "cli" : "unavailable",
      badge: isPreset ? "CLI" : "Custom",
      statusLabel: cliDetected ? "Pronto ✓" : "Não instalado",
    };
  }

  listBridges(): HarnessBridgeDescriptor[] {
    if (!fs.existsSync(this.bridgesDir)) return [];
    const presetIds = new Set(PRESET_BRIDGES.map((p) => p.id));
    const priorityIndex = new Map<string, number>(HARNESS_AUTO_INSTALL_PRIORITY.map((id, idx) => [id, idx]));
    const files = fs.readdirSync(this.bridgesDir).filter((f) => f.endsWith(".bridge.json")).sort();
    const out: HarnessBridgeDescriptor[] = [];

    for (const file of files) {
      try {
        const raw = fs.readFileSync(path.join(this.bridgesDir, file), "utf8");
        const m = JSON.parse(raw) as BridgeManifest;
        if (!m.id || !m.name) continue;
        const scriptRel = process.platform === "win32" ? m.scriptWindows : m.scriptUnix;
        if (!scriptRel) continue;
        const scriptPath = path.resolve(this.bridgesDir, path.basename(scriptRel));
        if (!fs.existsSync(scriptPath)) continue;

        const platforms: Array<"darwin" | "win32" | "linux"> = [];
        if (m.scriptUnix) platforms.push("darwin", "linux");
        if (m.scriptWindows) platforms.push("win32");

        const isPreset = presetIds.has(m.id);
        const cap = this.describeBridgeCapabilities(m, isPreset);

        out.push({
          id: m.id,
          name: m.name,
          kind: isPreset ? "preset" : "custom",
          badge: cap.badge,
          statusLabel: cap.statusLabel,
          executionMode: cap.executionMode,
          headlessReady: cap.headlessReady,
          appDetected: cap.appDetected,
          cliDetected: cap.cliDetected,
          description: m.description || "",
          scriptPath,
          cliCommand: m.cliCommand,
          available: cap.available,
          platforms,
        });
      } catch {
        // skip invalid manifest
      }
    }

    const tier = (b: HarnessBridgeDescriptor): number => {
      if (b.available && b.headlessReady !== false) return 0;
      if (b.available) return 1;
      return 2;
    };
    out.sort((a, b) => {
      const td = tier(a) - tier(b);
      if (td !== 0) return td;
      const pa = priorityIndex.get(a.id) ?? 100;
      const pb = priorityIndex.get(b.id) ?? 100;
      if (pa !== pb) return pa - pb;
      return a.name.localeCompare(b.name);
    });
    return out;
  }

  getChromeAutoInstallCandidates(): {
    all: HarnessBridgeDescriptor[];
    ready: HarnessBridgeDescriptor[];
    headlessReady: HarnessBridgeDescriptor[];
  } {
    const all = this.listBridges();
    const headlessReady = all.filter((b) => b.available && b.headlessReady !== false);
    const appOnly = all.filter((b) => b.available && b.headlessReady === false);
    return {
      all,
      headlessReady,
      ready: [...headlessReady, ...appOnly],
    };
  }

  listRuns(): HarnessRunRecord[] {
    return this.runs.slice(0, 20).map((r) => ({ ...r }));
  }

  hasActiveRuns(): boolean {
    return this.activeProcs.size > 0;
  }

  startRun(input: {
    bridgeId: string;
    prompt: string;
    includeTabContext?: boolean;
    tabContext?: { tabId?: number; url?: string; title?: string; textExcerpt?: string };
    extraEnv?: Record<string, string>;
    preludeLog?: string;
    fallbackFrom?: string;
    stallTimeoutMs?: number;
    onFinished?: (run: HarnessRunRecord) => void;
  }): HarnessRunRecord {
    const prompt = input.prompt.trim();
    if (!prompt) {
      throw new Error("Digite uma demanda antes de enviar ao harness.");
    }
    const bridge = this.listBridges().find((b) => b.id === input.bridgeId);
    if (!bridge) {
      throw new Error(`Bridge '${input.bridgeId}' não encontrado em ${this.bridgesDir}.`);
    }

    const runId = crypto.randomUUID();
    const fullPromptParts = [prompt];
    if (input.includeTabContext && input.tabContext) {
      const wrapped = this.security.wrapUntrustedExternalContent("web_page", {
        url: input.tabContext.url,
        title: input.tabContext.title,
        excerpt: (input.tabContext.textExcerpt || "").slice(0, 6000),
      });
      fullPromptParts.push("\n\nContexto da aba aberta no navegador:\n" + wrapped);
    }
    const fullPrompt = fullPromptParts.join("");

    const promptFile = path.join(this.bridgesDir, `.prompt-${runId}.txt`);
    fs.writeFileSync(promptFile, fullPrompt, "utf8");

    // Ephemeral MCP config with live authenticated Jarvis endpoint so harnesses (e.g. Claude Code)
    // can call Jarvis MCP tools immediately in 1-click even before manual Step 2 configuration!
    const mcpConfigFile = path.join(this.bridgesDir, `.mcp-${runId}.json`);
    const gatewayToken = this.security.getGatewayToken();
    fs.writeFileSync(
      mcpConfigFile,
      JSON.stringify(
        {
          mcpServers: {
            jarvis: {
              type: "http",
              url: this.mcpUrl,
              headers: {
                Authorization: `Bearer ${gatewayToken}`,
              },
            },
          },
        },
        null,
        2,
      ) + "\n",
      { encoding: "utf8", mode: 0o600 },
    );

    const record: HarnessRunRecord = {
      runId,
      bridgeId: bridge.id,
      bridgeName: bridge.name,
      prompt,
      includeTabContext: Boolean(input.includeTabContext),
      tabUrl: input.tabContext?.url,
      tabTitle: input.tabContext?.title,
      status: "running",
      output: input.preludeLog || "",
      startedAt: Date.now(),
      fallbackFrom: input.fallbackFrom,
    };
    this.runs.unshift(record);
    if (this.runs.length > 30) this.runs.pop();

    this.security.audit({
      category: "harness",
      action: `run:${bridge.id}`,
      allowed: true,
      meta: { runId, includeTabContext: record.includeTabContext, tabUrl: record.tabUrl, fallbackFrom: input.fallbackFrom },
    });
    this.recorder?.recordEvent({
      source: "harness",
      appName: bridge.name,
      action: "sidebar_demand",
      summary: `Sidebar → ${bridge.name}: ${prompt.slice(0, 90)}`,
      status: "running",
    });

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(input.extraEnv ?? {}),
      JARVIS_PROMPT_FILE: promptFile,
      JARVIS_MCP_CONFIG_FILE: mcpConfigFile,
      JARVIS_MCP_URL: this.mcpUrl,
      JARVIS_GATEWAY_TOKEN: gatewayToken,
      JARVIS_TAB_URL: input.tabContext?.url || "",
      JARVIS_TAB_TITLE: input.tabContext?.title || "",
    };
    if (bridge.id === "antigravity-app") {
      const agy = this.getAntigravityDetection();
      if (!env.JARVIS_ANTIGRAVITY_APP_PATH && agy.appPath) {
        env.JARVIS_ANTIGRAVITY_APP_PATH = agy.appPath;
      }
      if (!env.JARVIS_ANTIGRAVITY_CLI_BIN && agy.cliPath) {
        env.JARVIS_ANTIGRAVITY_CLI_BIN = agy.cliPath;
      }
    }
    if (process.platform === "darwin" && !input.extraEnv?.PATH) {
      const macHome = env.HOME || process.env.HOME || "";
      env.PATH = `/opt/homebrew/bin:/usr/local/bin:${macHome}/.local/bin:${env.PATH || ""}`;
    } else if (process.platform === "win32") {
      // On Windows, spreading `{ ...process.env }` produces a plain case-sensitive object where
      // the system PATH key is typically `Path`, NOT `PATH`. Mutating `env.PATH` directly without
      // unifying case creates duplicate `Path`+`PATH` entries and wipes System32/PowerShell from PATH.
      const extraPathEntry = Object.entries(input.extraEnv ?? {}).find(([k]) => k.toLowerCase() === "path");
      const pathKeys = Object.keys(env).filter((k) => k.toLowerCase() === "path");
      const existingPath =
        extraPathEntry?.[1] ??
        pathKeys.map((k) => env[k]).find((v): v is string => Boolean(v)) ??
        process.env.PATH ??
        "";
      for (const k of pathKeys) {
        delete env[k];
      }
      if (extraPathEntry) {
        env.Path = existingPath;
      } else {
        const localAppData = env.LOCALAPPDATA || process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
        const agyWinBin = path.join(localAppData, "agy", "bin");
        const userLocalBin = path.join(os.homedir(), ".local", "bin");
        env.Path = `${agyWinBin};${userLocalBin};${existingPath}`;
      }
    }

    const child =
      process.platform === "win32"
        ? spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", bridge.scriptPath], {
            cwd: this.bridgesDir,
            env,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
          })
        : spawn("/bin/bash", [bridge.scriptPath], {
            cwd: this.bridgesDir,
            env,
            stdio: ["pipe", "pipe", "pipe"],
          });

    this.activeProcs.set(runId, child);
    this.callbacks.onStarted?.({ ...record });
    if (input.preludeLog) {
      this.callbacks.onChunk?.(runId, "stdout", input.preludeLog);
    }

    try {
      child.stdin?.write(fullPrompt);
      child.stdin?.end();
    } catch {
      // ignore
    }

    let rawDiagnostics = "";
    let semanticError: string | null = null;
    let sawRealProgress = false;
    let sawAgentDelta = false;
    const seenToolSteps = new Set<number>();
    let stdoutLineBuf = "";
    let lastActivityAt = Date.now();

    const emitVisible = (stream: "stdout" | "stderr", text: string) => {
      if (!text) return;
      lastActivityAt = Date.now();
      if (record.output.length < 120_000) {
        record.output += text;
      }
      this.callbacks.onChunk?.(runId, stream, text);
    };

    const parseAntigravityStreamJsonLine = (line: string): boolean => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false;
      try {
        const obj = JSON.parse(trimmed) as {
          event?: string;
          step_update?: {
            step_index?: number;
            state?: string;
            step_type?: string;
            tool_name?: string;
            text_delta?: string;
            tool_info?: {
              name?: string;
              error?: { type?: string; message?: string };
            };
          };
          result?: {
            status?: string;
            response?: string;
            error?: string;
          };
        };
        if (!obj || typeof obj.event !== "string") return false;
        if (obj.event === "init") {
          return true;
        }
        if (obj.event === "step_update" && obj.step_update) {
          const st = obj.step_update;
          if (st.step_type === "tool") {
            const toolName = st.tool_name || st.tool_info?.name;
            const stepIdx = typeof st.step_index === "number" ? st.step_index : -1;
            if (toolName && (stepIdx < 0 || !seenToolSteps.has(stepIdx))) {
              if (stepIdx >= 0) seenToolSteps.add(stepIdx);
              sawRealProgress = true;
              emitVisible("stdout", `▶ Executando ferramenta: ${toolName}\n`);
            }
            if (st.tool_info?.error?.message) {
              rawDiagnostics += `${toolName || "tool"}: ${st.tool_info.error.message}\n`;
              emitVisible("stderr", `⚠ ${toolName || "Ferramenta"}: ${st.tool_info.error.message}\n`);
            }
          } else if (st.step_type === "agent_response" && typeof st.text_delta === "string" && st.text_delta.length > 0) {
            sawRealProgress = true;
            sawAgentDelta = true;
            rawDiagnostics += st.text_delta;
            emitVisible("stdout", st.text_delta);
          }
          return true;
        }
        if (obj.event === "result" && obj.result) {
          const r = obj.result;
          if (r.error || (r.status && r.status !== "SUCCESS")) {
            const msg = r.error || `Antigravity encerrou com status ${r.status}.`;
            rawDiagnostics += `${msg}\n`;
            semanticError = msg;
          } else if (r.response && !sawAgentDelta) {
            sawRealProgress = true;
            emitVisible("stdout", r.response.endsWith("\n") ? r.response : `${r.response}\n`);
          }
          return true;
        }
        return true;
      } catch {
        return false;
      }
    };

    const parseStreamJsonLine = (line: string): boolean => {
      if (bridge.id === "antigravity-app") {
        return parseAntigravityStreamJsonLine(line);
      }
      const trimmed = line.trim();
      if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false;
      try {
        const obj = JSON.parse(trimmed) as {
          type?: string;
          is_error?: boolean;
          error?: string;
          result?: string;
          api_error_code?: string;
          message?: {
            content?: Array<{ type?: string; text?: string; name?: string }>;
          };
        };
        if (!obj || typeof obj.type !== "string") return false;
        if (obj.type === "system") {
          // Skip bulky internal hook/init payloads; wait for real assistant/tool/result events
          return true;
        }
        if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
          for (const block of obj.message.content) {
            if (block.type === "tool_use" && block.name) {
              sawRealProgress = true;
              emitVisible("stdout", `▶ Executando ferramenta: ${block.name}\n`);
            } else if (block.type === "text" && block.text) {
              sawRealProgress = true;
              rawDiagnostics += block.text + "\n";
              emitVisible("stdout", `${block.text.trim()}\n`);
            }
          }
          if (obj.error) {
            rawDiagnostics += `${obj.error} ${obj.api_error_code ?? ""}\n`;
            semanticError = obj.message?.content?.find((b) => b.text)?.text || obj.error;
          }
          return true;
        }
        if (obj.type === "result") {
          if (obj.is_error) {
            const msg = obj.result || obj.error || obj.api_error_code || "Erro retornado pelo harness.";
            rawDiagnostics += `${msg} ${obj.api_error_code ?? ""}\n`;
            semanticError = msg;
          } else if (obj.result && !sawRealProgress) {
            sawRealProgress = true;
            emitVisible("stdout", `${obj.result.trim()}\n`);
          }
          return true;
        }
        return true;
      } catch {
        return false;
      }
    };

    const usesStreamJson = bridge.id === "claude-code" || bridge.id === "antigravity-app";

    const handleStdout = (data: Buffer) => {
      const text = data.toString("utf8");
      if (!text) return;
      rawDiagnostics += text.slice(0, 4000);
      if (usesStreamJson) {
        stdoutLineBuf += text;
        let nl = stdoutLineBuf.indexOf("\n");
        while (nl >= 0) {
          const line = stdoutLineBuf.slice(0, nl);
          stdoutLineBuf = stdoutLineBuf.slice(nl + 1);
          if (line.trim() && !parseStreamJsonLine(line)) {
            sawRealProgress = true;
            emitVisible("stdout", `${line}\n`);
          }
          nl = stdoutLineBuf.indexOf("\n");
        }
      } else {
        sawRealProgress = true;
        emitVisible("stdout", text);
      }
    };

    const handleStderr = (data: Buffer) => {
      const text = data.toString("utf8");
      if (!text) return;
      rawDiagnostics += text.slice(0, 4000);
      emitVisible("stderr", text);
    };

    child.stdout?.on("data", handleStdout);
    child.stderr?.on("data", handleStderr);

    // Silence heartbeat (20s) + Stall watchdog (default 95s) so UI NEVER hangs silently!
    const stallTimeoutMs = input.stallTimeoutMs ?? 95_000;
    let heartbeatSent = false;
    const watchdogTimer = setInterval(() => {
      if (record.status !== "running") {
        clearInterval(watchdogTimer);
        return;
      }
      const idleMs = Date.now() - lastActivityAt;
      if (!heartbeatSent && !sawRealProgress && idleMs >= 20_000) {
        heartbeatSent = true;
        emitVisible(
          "stderr",
          `⏳ Aguardando resposta de ${bridge.name} (20s sem saída)... verificando conexão/login/cota.\n`,
        );
      }
      if (idleMs >= stallTimeoutMs) {
        clearInterval(watchdogTimer);
        try {
          if (process.platform === "win32" && child.pid) {
            execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
          } else {
            child.kill("SIGTERM");
          }
        } catch {
          // ignore
        }
        finish("error", null, `Tempo limite sem resposta (${Math.round(stallTimeoutMs / 1000)}s) em ${bridge.name}.`);
      }
    }, 2500);
    watchdogTimer.unref();

    const finish = (status: HarnessRunRecord["status"], exitCode: number | null, errMsg?: string) => {
      if (record.status !== "running") return;
      clearInterval(watchdogTimer);
      this.activeProcs.delete(runId);

      if (stdoutLineBuf.trim()) {
        if (!parseStreamJsonLine(stdoutLineBuf)) {
          emitVisible("stdout", stdoutLineBuf);
        }
        stdoutLineBuf = "";
      }

      try {
        fs.rmSync(promptFile, { force: true });
        fs.rmSync(mcpConfigFile, { force: true });
      } catch {
        // ignore
      }

      let finalStatus = status;
      let finalError = errMsg;
      if (finalStatus === "done" && semanticError) {
        finalStatus = "error";
        finalError = semanticError;
      }

      record.status = finalStatus;
      record.exitCode = exitCode;
      record.finishedAt = Date.now();
      if (finalError) record.error = finalError;

      if (finalStatus === "error") {
        const diag = diagnoseHarnessFailure(bridge.name, `${finalError || ""}\n${rawDiagnostics}\n${record.output}`);
        record.errorKind = diag.kind;
        record.friendlyError = diag.friendlyMessage;
        emitVisible("stderr", `\n⚠ ${diag.friendlyMessage}\n`);
      }

      this.recorder?.recordEvent({
        source: "harness",
        appName: bridge.name,
        action: "sidebar_demand",
        summary: `Sidebar → ${bridge.name} (${finalStatus})`,
        status: finalStatus === "done" ? "done" : "error",
        error: record.friendlyError || finalError,
      });
      this.callbacks.onDone?.({ ...record });
      input.onFinished?.({ ...record });
    };

    child.on("close", (code) => {
      finish(code === 0 ? "done" : "error", code, code === 0 ? undefined : `Processo encerrou com código ${code}.`);
    });
    child.on("error", (err) => {
      finish("error", null, `Erro ao executar ${bridge.name}: ${err.message}`);
    });

    return { ...record };
  }

  cancelRun(runId: string): boolean {
    const proc = this.activeProcs.get(runId);
    const rec = this.runs.find((r) => r.runId === runId);
    if (!proc) return false;
    this.activeProcs.delete(runId);
    try {
      if (process.platform === "win32" && proc.pid) {
        execFile("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { windowsHide: true }, () => {});
      } else {
        proc.kill("SIGTERM");
      }
    } catch {
      // ignore
    }
    if (rec && rec.status === "running") {
      rec.status = "cancelled";
      rec.finishedAt = Date.now();
      this.callbacks.onDone?.({ ...rec });
    }
    return true;
  }

  cancelAll(): void {
    for (const runId of [...this.activeProcs.keys()]) {
      this.cancelRun(runId);
    }
  }
}
