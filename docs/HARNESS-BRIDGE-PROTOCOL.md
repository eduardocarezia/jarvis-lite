# Protocolo Aberto de Harness Bridge — Jarvis (v1.1)

A Sidebar do **Jarvis in Chrome** e a auto-configuração 1-clique da Etapa 3 enviam demandas diretamente para o agente/harness de IA que o usuário já usa localmente — com presets prontos (`.sh` para macOS/Linux e `.ps1` para Windows) e protocolo aberto para qualquer IA criar novos bridges automaticamente.

## 1. Presets Pré-Configurados (`bridges/`)
Gerados automaticamente na primeira execução em:
- **macOS:** `~/Library/Application Support/Jarvis/bridges/`
- **Windows:** `%LOCALAPPDATA%\Jarvis\bridges\`

Presets inclusos (versão `# jarvis-preset-v4`):
- `antigravity-app` (**Antigravity (App)**) — execução em 3 camadas:
  1. `ConversationService/CreateConversation` + polling em `GetConversation` quando `ANTIGRAVITY_LS_ADDRESS` e `ANTIGRAVITY_CSRF_TOKEN` estão disponíveis;
  2. CLI oficial `agy -p "$PROMPT" --output-format stream-json --dangerously-skip-permissions --disable-slash-commands`;
  3. Fallback desktop: copia o prompt para a área de transferência e abre `/Applications/Antigravity.app` (macOS) ou `Antigravity.exe` (Windows) com instruções claras em PT-BR.
- `claude-code` (`claude -p "$PROMPT" --output-format stream-json --verbose ...`)
- `codex-cli` (`codex exec --skip-git-repo-check "$PROMPT"`)
- `gemini-cli` (`gemini -p "$PROMPT" --yolo`)
- `opencode` (`opencode run "$PROMPT"`)
- `aider` (`aider --message "$PROMPT" --no-auto-commits --yes-always`)

## 2. Descoberta via API Local
- `GET /api/harnesses` (alias de `GET /api/harness/bridges`) e `GET /api/status` (`harnessBridges[]`) retornam cada bridge com:
  - `id`, `name`, `kind` (`"preset" | "custom"`), `badge` (`"App + API" | "App + CLI" | "App" | "CLI" | "Custom"`),
  - `statusLabel` (`"Pronto ✓" | "App detectado" | "Não instalado"`),
  - `executionMode` (`"api" | "cli" | "app" | "unavailable"`), `headlessReady`, `appDetected`, `cliDetected`, `available`, `platforms`.

## 3. Como Criar um Bridge para Qualquer Outro Harness
Basta criar dois arquivos dentro da pasta `bridges/`:

1. Manifesto `<id>.bridge.json`:
```json
{
  "id": "meu-harness",
  "name": "Meu Harness Local",
  "description": "Envia demandas da Sidebar do Chrome para o meu agente local.",
  "cliCommand": "meu-cli",
  "scriptUnix": "meu-harness.sh",
  "scriptWindows": "meu-harness.ps1"
}
```

2. Script executável (`<id>.sh` com `chmod +x` no macOS/Linux; `<id>.ps1` no Windows):
- Recebe o prompt completo via `STDIN` (UTF-8) e também no arquivo temporário `$JARVIS_PROMPT_FILE`.
- Recebe variáveis `JARVIS_MCP_URL`, `JARVIS_MCP_CONFIG_FILE`, `JARVIS_TAB_URL`, `JARVIS_TAB_TITLE`.
- Tudo que escrever em `STDOUT`/`STDERR` aparece em tempo real na Sidebar do Chrome.
- Exit code `0` indica conclusão com sucesso.

## 4. Segurança
- Somente a extensão ou o painel autenticados pelo `gateway.token` local podem acionar bridges (anti-CSWSH).
- Quando *"Incluir conteúdo da aba atual"* está marcado, o conteúdo da página é embrulhado em `<untrusted_external_content source="web_page">` para mitigar Prompt Injection.
