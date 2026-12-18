// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import { execFile, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { HarnessBridgeDescriptor, HarnessRunRecord } from "@jarvis-lite/shared";
import type { SecurityService } from "./security.service.js";
import type { SessionRecorderService } from "./recording.service.js";

export const HARNESS_BRIDGE_PROTOCOL_MD = `# Protocolo Aberto de Harness Bridge — Jarvis (v1.0)

A Sidebar do Jarvis no Google Chrome envia demandas diretamente para o **seu** agente/harness de IA local (Claude Code, Codex, Gemini CLI, OpenCode, Aider, Antigravity, Cursor, Cline ou qualquer outro).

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
    id: "claude-code",
    name: "Claude Code",
    description: "Executa demandas usando sua sessão local do Claude Code (`claude -p`).",
    cliCommand: "claude",
    scriptUnix: "claude-code.sh",
    scriptWindows: "claude-code.ps1",
    unixContent: `#!/usr/bin/env bash
set -euo pipefail
PROMPT="$(cat "\${JARVIS_PROMPT_FILE:-/dev/stdin}")"
exec claude -p "$PROMPT" --output-format text
`,
    winContent: `$ErrorActionPreference = "Stop"
$prompt = Get-Content -Raw -Encoding UTF8 $env:JARVIS_PROMPT_FILE
& claude -p $prompt --output-format text
exit $LASTEXITCODE
`,
  },
  {
    id: "codex-cli",
    name: "Codex CLI",
    description: "Envia demandas para o OpenAI Codex CLI (`codex exec`).",
    cliCommand: "codex",
    scriptUnix: "codex-cli.sh",
    scriptWindows: "codex-cli.ps1",
    unixContent: `#!/usr/bin/env bash
set -euo pipefail
PROMPT="$(cat "\${JARVIS_PROMPT_FILE:-/dev/stdin}")"
exec codex exec "$PROMPT"
`,
    winContent: `$ErrorActionPreference = "Stop"
$prompt = Get-Content -Raw -Encoding UTF8 $env:JARVIS_PROMPT_FILE
& codex exec $prompt
exit $LASTEXITCODE
`,
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    description: "Envia demandas para o Google Gemini CLI (`gemini -p`).",
    cliCommand: "gemini",
    scriptUnix: "gemini-cli.sh",
    scriptWindows: "gemini-cli.ps1",
    unixContent: `#!/usr/bin/env bash
set -euo pipefail
PROMPT="$(cat "\${JARVIS_PROMPT_FILE:-/dev/stdin}")"
exec gemini -p "$PROMPT"
`,
    winContent: `$ErrorActionPreference = "Stop"
$prompt = Get-Content -Raw -Encoding UTF8 $env:JARVIS_PROMPT_FILE
& gemini -p $prompt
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
set -euo pipefail
PROMPT="$(cat "\${JARVIS_PROMPT_FILE:-/dev/stdin}")"
exec opencode run "$PROMPT"
`,
    winContent: `$ErrorActionPreference = "Stop"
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
set -euo pipefail
PROMPT="$(cat "\${JARVIS_PROMPT_FILE:-/dev/stdin}")"
exec aider --message "$PROMPT" --no-auto-commits --yes-always
`,
    winContent: `$ErrorActionPreference = "Stop"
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

  constructor(opts: {
    bridgesDir: string;
    protocolPath: string;
    mcpUrl: string;
    security: SecurityService;
    recorder?: SessionRecorderService;
    callbacks?: HarnessBridgeCallbacks;
  }) {
    this.bridgesDir = opts.bridgesDir;
    this.protocolPath = opts.protocolPath;
    this.mcpUrl = opts.mcpUrl;
    this.security = opts.security;
    this.recorder = opts.recorder;
    this.callbacks = opts.callbacks ?? {};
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
        if (!fs.existsSync(unixPath)) {
          fs.writeFileSync(unixPath, preset.unixContent, "utf8");
          if (process.platform !== "win32") fs.chmodSync(unixPath, 0o755);
        }
        if (!fs.existsSync(winPath)) {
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

  listBridges(): HarnessBridgeDescriptor[] {
    if (!fs.existsSync(this.bridgesDir)) return [];
    const presetIds = new Set(PRESET_BRIDGES.map((p) => p.id));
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

        out.push({
          id: m.id,
          name: m.name,
          kind: presetIds.has(m.id) ? "preset" : "custom",
          description: m.description || "",
          scriptPath,
          cliCommand: m.cliCommand,
          available: this.isCliAvailable(m.cliCommand),
          platforms,
        });
      } catch {
        // skip invalid manifest
      }
    }
    return out;
  }

  listRuns(): HarnessRunRecord[] {
    return this.runs.slice(0, 20).map((r) => ({ ...r }));
  }

  startRun(input: {
    bridgeId: string;
    prompt: string;
    includeTabContext?: boolean;
    tabContext?: { tabId?: number; url?: string; title?: string; textExcerpt?: string };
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

    const record: HarnessRunRecord = {
      runId,
      bridgeId: bridge.id,
      bridgeName: bridge.name,
      prompt,
      includeTabContext: Boolean(input.includeTabContext),
      tabUrl: input.tabContext?.url,
      tabTitle: input.tabContext?.title,
      status: "running",
      output: "",
      startedAt: Date.now(),
    };
    this.runs.unshift(record);
    if (this.runs.length > 30) this.runs.pop();

    this.security.audit({
      category: "harness",
      action: `run:${bridge.id}`,
      allowed: true,
      meta: { runId, includeTabContext: record.includeTabContext, tabUrl: record.tabUrl },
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
      JARVIS_PROMPT_FILE: promptFile,
      JARVIS_MCP_URL: this.mcpUrl,
      JARVIS_TAB_URL: input.tabContext?.url || "",
      JARVIS_TAB_TITLE: input.tabContext?.title || "",
    };
    if (process.platform === "darwin") {
      env.PATH = `/opt/homebrew/bin:/usr/local/bin:${process.env.HOME || ""}/.local/bin:${env.PATH || ""}`;
    }

    const child =
      process.platform === "win32"
        ? spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", bridge.scriptPath], {
            env,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
          })
        : spawn("/bin/bash", [bridge.scriptPath], {
            env,
            stdio: ["pipe", "pipe", "pipe"],
          });

    this.activeProcs.set(runId, child);
    this.callbacks.onStarted?.({ ...record });

    try {
      child.stdin?.write(fullPrompt);
      child.stdin?.end();
    } catch {
      // ignore
    }

    const appendChunk = (stream: "stdout" | "stderr", data: Buffer) => {
      const text = data.toString("utf8");
      if (!text) return;
      if (record.output.length < 120_000) {
        record.output += text;
      }
      this.callbacks.onChunk?.(runId, stream, text);
    };

    child.stdout?.on("data", (d: Buffer) => appendChunk("stdout", d));
    child.stderr?.on("data", (d: Buffer) => appendChunk("stderr", d));

    const finish = (status: HarnessRunRecord["status"], exitCode: number | null, errMsg?: string) => {
      if (record.status !== "running") return;
      this.activeProcs.delete(runId);
      try {
        fs.rmSync(promptFile, { force: true });
      } catch {
        // ignore
      }
      record.status = status;
      record.exitCode = exitCode;
      record.finishedAt = Date.now();
      if (errMsg) record.error = errMsg;
      this.recorder?.recordEvent({
        source: "harness",
        appName: bridge.name,
        action: "sidebar_demand",
        summary: `Sidebar → ${bridge.name} (${status})`,
        status: status === "done" ? "done" : "error",
        error: errMsg,
      });
      this.callbacks.onDone?.({ ...record });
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
