# Jarvis — Controle de PC em Segundo Plano, Chrome & WhatsApp via MCP (MIT)

Aplicativo local gratuito e open-source (**100% MIT + MPL-2.0**, zero AGPL, zero assinatura, zero store) que conecta **Controle de PC em segundo plano**, **Ditado por Voz em Tempo Real (Deepgram Nova-3 ou 100% offline)**, **Google Chrome real (com Sidebar para mandar demandas ao seu harness)** e **WhatsApp local** a qualquer cliente de IA com suporte a **MCP** (Antigravity, Claude Desktop, Claude Code, Cursor, Windsurf, Codex, VS Code).

## Instalação rápida (1 linha · sem bloqueio do sistema)

Os instaladores oficiais abaixo puxam automaticamente a release mais recente (`latest`) direto do GitHub, sem quarentena de navegador:

- **macOS (Apple Silicon · zero Gatekeeper):**
  ```bash
  curl -fsSL https://raw.githubusercontent.com/eduardocarezia/jarvis-lite/main/install.sh | bash
  ```
- **Windows 10/11 (x64 · PowerShell):**
  ```powershell
  irm https://raw.githubusercontent.com/eduardocarezia/jarvis-lite/main/install.ps1 | iex
  ```
  *(Para usar a versão portátil `.zip` sem instalador: `$env:JARVIS_PORTABLE="1"; irm https://raw.githubusercontent.com/eduardocarezia/jarvis-lite/main/install.ps1 | iex`)*

### Download manual (GitHub Releases)

Se preferir baixar manualmente na aba [Releases](https://github.com/eduardocarezia/jarvis-lite/releases/latest):
- **macOS (Apple Silicon):** `Jarvis-*-arm64.dmg` *(arraste `Jarvis.app` para `Aplicativos`; no primeiro acesso pelo navegador, use clique direito → **Abrir** ou rode `xattr -dr com.apple.quarantine /Applications/Jarvis.app`)*
- **Windows (Instalador):** `Jarvis-*-x64-setup.exe` *(no aviso do SmartScreen, clique em **Mais informações → Executar assim mesmo**)*
- **Windows (Portátil):** `Jarvis-*-win64-portable.zip`
- **Kits Zero-Terminal para IA:** `jarvis-lite-kit-*-darwin-arm64.zip` e `jarvis-lite-kit-*-win32-x64.zip` (veja [`INSTALADOR.md`](./INSTALADOR.md))

## O que o Jarvis v1.3.0 entrega

1. **Controle de PC em Segundo Plano (5 Camadas Off-Focus · macOS 13+ & Windows 10/11):**
   - **Camada 0:** Protocolos diretos (`whatsmeow` no WhatsApp + Extensão Chrome MV3 em **grupo de guias headless recolhido `Jarvis`** mantendo logins sem abrir janela extra nem deixar guias soltas, com **fechamento automático** da guia e do grupo ao concluir).
   - **Camada 1:** Acessibilidade nativa (`AXUIElement` com `AXManualAccessibility` no macOS · `IUIAutomation8` real no Windows — zero `CreateDesktopW`/DPAPI).
   - **Camada 2:** OCR offline nativo (`Apple Vision` pt-BR/en-US · `Windows.Media.Ocr`) + screenshots JPEG compactos com correção exata de Retina/DPI (`PerMonitorV2`).
   - **Camada 3:** Verificação pós-ação (diff visual ROI) + memória de estratégia por app (`app-strategies.json`).
   - **Camada 4 (Aprovação 1-Clique — Two-Phase Async MCP):** quando um app recusa controle em segundo plano, o Jarvis **nunca rouba seu foco silenciosamente** — acende o **Notch (macOS)** / **Jarvis Pill & Mini-TV (Windows)** pedindo 1 clique (*"Aprovar neste app por 15 min"* ou *"Só 1x"*).
2. **Notch Nativo (macOS) + Bandeja/Pill (Windows) → Mini-TV PiP & View do Cursor ao Vivo:**
   - Notch integrado no topo do MacBook (ou Pill na bandeja do Windows) para acompanhar ações e abrir/fechar a **Mini-TV PiP** ao vivo com **View do Cursor** completa (overlay animado direto na página + preview pixel-exato em tempo real na Mini-TV PiP e na Sidebar do Chrome), botão **Iniciar** (`POST /api/resume` sincronizado) e botão **Parar Tudo** (`Cmd+Opt+Shift+Esc` / `Ctrl+Alt+Shift+Esc`).
3. **Interface Step-by-Step + Painel Nativo Swift 1-Grab + Assinatura Persistente (macOS):**
   - Fluxo guiado passo a passo com logo oficial do Jarvis, painel nativo Swift com ícone arrastável em 1 gesto (`NSDraggingSession`) para liberar Acessibilidade/Gravação de Tela e **assinatura persistente** que preserva as permissões TCC entre futuras atualizações.
   - Instalação da extensão Chrome em **1 clique com failover automático** (e prompt guiado de backup pela própria IA).
4. **Sidebar no Chrome + Bridge Antigravity App (`docs/HARNESS-BRIDGE-PROTOCOL.md`):**
   - Integração nativa em 3 camadas com o **Antigravity (App)** no macOS e Windows, além de bridges prontos `.sh`/`.ps1` para **Claude Code**, **Codex CLI**, **Gemini CLI**, **OpenCode** e **Aider**.
   - Protocolo aberto + prompt pronto para a própria IA criar bridges customizados para qualquer outro harness.
5. **Protocolo de Gravação Compactada de Revisão via FFmpeg (`docs/RECORDING-PROTOCOL.md`):**
   - Grava somente durante atividade real (`libx264 -crf 32`, `<= 960px`, ~0,5–1,5 MB/min) com linha do tempo clicável no painel e retenção automática (500 MB / 14 dias).
6. **Paridade 100% com `antigravity-in-chrome` (usar e debugar o Chrome):**
   - As **24 tools MCP `chrome_*`** com os mesmos nomes e parâmetros (`chrome_list_tabs`, `chrome_new_tab`, `chrome_read_page`, `chrome_click`, `chrome_type`, `chrome_press_key`, `chrome_scroll`, `chrome_screenshot`, `chrome_get_console_logs`, `chrome_get_network_requests`, `chrome_list_media`, `chrome_download_media` e demais), mantendo os aliases `chrome_diagnostics` e `chrome_media`.
   - Endpoints HTTP de debug protegidos pelo escudo anti-CSRF: `POST /api/rpc` (`{ "action": "list_tabs", "params": {} }`), `GET /api/tabs`, `GET /api/actions`, `GET /api/media`, `POST /api/media/download` e WebSocket `/ws/sidepanel`.
7. **Ditado por Voz em Tempo Real (Atalho Global `⌥+Space` / `Alt+Space` · Nuvem ou Offline):**
   - Pressione o atalho configurável (modos **Inteligente**, **Segurar** ou **Alternar**) em qualquer aplicativo para ver a transcrição ao vivo no **Notch (macOS)** / **Pill (Windows)** com colagem automática no cursor preservando o clipboard anterior.
   - **Modo Nuvem:** streaming WebSocket nativo via **Deepgram Nova-3 / Nova-2** (~200 ms, PT-BR com pontuação inteligente, detecção automática de `DEEPGRAM_API_KEY` ou chave salva em `0600`).
   - **Modo Local 100% Offline (custo zero):** microserviço Rust `services/stt-service` (`jarvis-stt`) suportando **Qwen3-ASR 1.7B / 0.6B** (C puro + Apple Accelerate/NEON), **NVIDIA Canary 1B v2** (ONNX INT8), **Whisper Large v3 Turbo / Small** (Metal/CPU) e **NVIDIA Parakeet TDT v3**.
8. **Segurança Local P0:**
   - Escudo anti-CSWSH/CSRF (`Sec-Fetch-Site` + `Origin` + token local obrigatório em `/api/*`, `/ws/*`, `/ws/pip` e `/mcp`, incluindo proteção anti-CSRF no restart).
   - Hard Denylist imutável bloqueando Terminais, PowerShell, Registro e cofres de senha + 22 bancos/carteiras BR pré-bloqueados no Chrome + `allowJsEval: false` + WhatsApp em modo leitura por padrão (`allowSend: false`).

## Arquitetura (`Frontend -> Backend -> Serviços`)

- **Frontend:** `apps/desktop` (Tauri v2: Painel, Notch/Pill, Mini-TV PiP, Drag Guide, Job Object anti-órfãos) · `apps/panel` (Carbon & Emerald-Cyan) · `packages/extension` (Chrome MV3 + Sidebar + Botão Parar real)
- **Backend:** `packages/server` (Gateway loopback `127.0.0.1:47830`, 26 tools MCP consolidadas, `DesktopControlService`, `HarnessBridgeService`, `SessionRecorderService`, `SecurityService`, `McpInstallerService`)
- **Serviços:** `services/desktop-service/{macos,windows}` (Swift MIT + Rust MIT via UDS `0600` / Named Pipe) · `services/stt-service` (Rust MIT · `jarvis-stt` com `transcribe-rs` + `antirez/qwen-asr` + streaming PCM16) · `services/whatsapp-service` (Go + `whatsmeow` + `mcp-stdio` concorrente SSE)

## Desenvolvimento local

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm start -- --open
```

## Empacotamento (`.dmg` macOS & `.exe` Windows)

- **macOS:** `pnpm run package:dmg` → `dist-release/Jarvis-1.3.0-arm64.dmg`
- **Windows:** `pnpm run package:win` → `dist-release/Jarvis-1.3.0-x64-setup.exe` + `Jarvis-1.3.0-win64-portable.zip`
