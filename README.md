# Jarvis — Controle de PC em Segundo Plano, Chrome & WhatsApp via MCP (MIT)

Aplicativo local gratuito e open-source (**100% MIT + MPL-2.0**, zero AGPL, zero voz, zero assinatura, zero store) que conecta **Controle de PC em segundo plano**, **Google Chrome real (com Sidebar para mandar demandas ao seu harness)** e **WhatsApp local** a qualquer cliente de IA com suporte a **MCP** (Antigravity, Claude Desktop, Claude Code, Cursor, Windsurf, Codex, VS Code).

## O que o Jarvis v1.1 entrega

1. **Controle de PC em Segundo Plano (5 Camadas Off-Focus · macOS 13+ & Windows 10/11):**
   - **Camada 0:** Protocolos diretos (`whatsmeow` no WhatsApp + Extensão Chrome MV3 em janela dedicada mantendo logins).
   - **Camada 1:** Acessibilidade nativa (`AXUIElement` com `AXManualAccessibility` no macOS · `IUIAutomation8` real no Windows — zero `CreateDesktopW`/DPAPI).
   - **Camada 2:** OCR offline nativo (`Apple Vision` pt-BR/en-US · `Windows.Media.Ocr`) + screenshots JPEG compactos com correção exata de Retina/DPI (`PerMonitorV2`).
   - **Camada 3:** Verificação pós-ação (diff visual ROI) + memória de estratégia por app (`app-strategies.json`).
   - **Camada 4 (Aprovação 1-Clique — Two-Phase Async MCP):** quando um app recusa controle em segundo plano, o Jarvis **nunca rouba seu foco silenciosamente** — acende o **Notch (macOS)** / **Jarvis Pill & Mini-TV (Windows)** pedindo 1 clique (*"Aprovar neste app por 15 min"* ou *"Só 1x"*).
2. **Notch (macOS) + Bandeja/Pill (Windows) → Mini-TV PiP com Cursor Animado:**
   - Clique no Notch ou no ícone da bandeja para abrir/fechar a **Mini-TV PiP** mostrando o stream ao vivo + **cursor animado do Jarvis** + botão **Parar Tudo** (atalho global `Cmd+Opt+Shift+Esc` / `Ctrl+Alt+Shift+Esc`).
3. **Onboarding com Ícone Arrastável (macOS) + Instalação Guiada da Extensão Chrome pela Própria IA:**
   - No macOS, ao clicar em *Liberar Acessibilidade* ou *Gravação de Tela*, abre os Ajustes + janela flutuante com **ícone nativo arrastável (`NSDraggingSession`)**.
   - Após conectar sua IA em 1 clique, basta copiar o **Prompt Guiado**: sua própria IA usa o controle de PC do Jarvis para instalar a extensão no Chrome automaticamente (sem Chrome Web Store).
4. **Sidebar no Chrome para Mandar Demandas ao seu Harness (`docs/HARNESS-BRIDGE-PROTOCOL.md`):**
   - Scripts `.sh` (macOS/Linux) e `.ps1` (Windows) pré-formatados para **Claude Code**, **Codex CLI**, **Gemini CLI**, **OpenCode** e **Aider**.
   - Protocolo aberto + prompt pronto para a própria IA criar bridges customizados para qualquer outro harness.
5. **Protocolo de Gravação Compactada de Revisão via FFmpeg (`docs/RECORDING-PROTOCOL.md`):**
   - Grava somente durante atividade real (`libx264 -crf 32`, `<= 960px`, ~0,5–1,5 MB/min) com linha do tempo clicável no painel e retenção automática (500 MB / 14 dias).
6. **Segurança Local P0:**
   - Escudo anti-CSWSH/CSRF (`Sec-Fetch-Site` + `Origin` + token local obrigatório em `/api/*`, `/ws/*`, `/ws/pip` e `/mcp`).
   - Hard Denylist imutável bloqueando Terminais, PowerShell, Registro e cofres de senha + 22 bancos/carteiras BR pré-bloqueados no Chrome + `allowJsEval: false` + WhatsApp em modo leitura por padrão (`allowSend: false`).

## Arquitetura (`Frontend -> Backend -> Serviços`)

- **Frontend:** `apps/desktop` (Tauri v2: Painel, Notch/Pill, Mini-TV PiP, Drag Guide, Job Object anti-órfãos) · `apps/panel` (Carbon & Emerald-Cyan) · `packages/extension` (Chrome MV3 + Sidebar + Botão Parar real)
- **Backend:** `packages/server` (Gateway loopback `127.0.0.1:47830`, 26 tools MCP consolidadas, `DesktopControlService`, `HarnessBridgeService`, `SessionRecorderService`, `SecurityService`, `McpInstallerService`)
- **Serviços:** `services/desktop-service/{macos,windows}` (Swift MIT + Rust MIT via UDS `0600` / Named Pipe) · `services/whatsapp-service` (Go + `whatsmeow` + `mcp-stdio` concorrente SSE)

## Desenvolvimento local

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm start -- --open
```

## Empacotamento (`.dmg` macOS & `.exe` Windows)

- **macOS:** `pnpm run package:dmg` → `dist-release/Jarvis-1.1.0-arm64.dmg`
- **Windows:** `pnpm run package:win` → `dist-release/Jarvis-1.1.0-x64-setup.exe` + `Jarvis-1.1.0-win64-portable.zip`
