# Protocolo Aberto de Harness Bridge — Jarvis (v1.0)

A Sidebar do **Jarvis in Chrome** envia demandas diretamente para o agente/harness de IA que o usuário já usa localmente — com presets prontos (`.sh` para macOS/Linux e `.ps1` para Windows) e protocolo aberto para qualquer IA criar novos bridges automaticamente.

## 1. Presets Pré-Configurados (`bridges/`)
Gerados automaticamente na primeira execução em:
- **macOS:** `~/Library/Application Support/Jarvis/bridges/`
- **Windows:** `%LOCALAPPDATA%\Jarvis\bridges\`

Presets inclusos:
- `claude-code` (`claude -p "$PROMPT" --output-format text`)
- `codex-cli` (`codex exec "$PROMPT"`)
- `gemini-cli` (`gemini -p "$PROMPT"`)
- `opencode` (`opencode run "$PROMPT"`)
- `aider` (`aider --message "$PROMPT" --no-auto-commits --yes-always`)

## 2. Como Criar um Bridge para Qualquer Outro Harness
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
- Recebe variáveis `JARVIS_MCP_URL`, `JARVIS_TAB_URL`, `JARVIS_TAB_TITLE`.
- Tudo que escrever em `STDOUT`/`STDERR` aparece em tempo real na Sidebar do Chrome.
- Exit code `0` indica conclusão com sucesso.

## 3. Segurança
- Somente a extensão autenticada pelo `gateway.token` local pode acionar bridges (anti-CSWSH).
- Quando *"Incluir conteúdo da aba atual"* está marcado, o conteúdo da página é embrulhado em `<untrusted_external_content source="web_page">` para mitigar Prompt Injection.
