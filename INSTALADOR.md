# INSTALADOR — Jarvis (1-Linha & Zero-Terminal para IA)

## Opção 1 — Instalador oficial 1-linha (recomendado · zero Gatekeeper / SmartScreen)

Baixa automaticamente a versão mais recente (`latest`) direto do GitHub Releases, sem quarentena de navegador:

- **macOS (Apple Silicon):**
  ```bash
  curl -fsSL https://raw.githubusercontent.com/eduardocarezia/jarvis-lite/main/install.sh | bash
  ```
- **Windows 10/11 (PowerShell — instalador `.exe`):**
  ```powershell
  irm https://raw.githubusercontent.com/eduardocarezia/jarvis-lite/main/install.ps1 | iex
  ```
- **Windows 10/11 (PowerShell — portátil `.zip` sem instalador):**
  ```powershell
  $env:JARVIS_PORTABLE="1"; irm https://raw.githubusercontent.com/eduardocarezia/jarvis-lite/main/install.ps1 | iex
  ```

---

## Opção 2 — Kit `.zip` Zero-Terminal (instalação assistida pela IA)

Se o usuário pediu para instalar o **Jarvis** a partir deste pacote `.zip`, execute os passos abaixo em segundo plano sem pedir para o usuário digitar comandos no terminal:

1. **Verifique o diretório extraído:** confirme que `server.mjs`, `bin/jarvis-lite-whatsapp` (ou `.exe`), `bin/jarvis-desktop-macos` (ou `jarvis-desktop-windows.exe`), `panel/index.html` e `chrome-extension/manifest.json` estão na mesma pasta.
2. **Copie os arquivos para `~/.jarvis-lite/runtime/`** para que o Jarvis continue funcionando mesmo se o usuário apagar a pasta temporária do `.zip`.
3. **Inicie o Jarvis em segundo plano** apontando as variáveis:
   - `JARVIS_LITE_WHATSAPP_BIN=~/.jarvis-lite/runtime/bin/jarvis-lite-whatsapp` *(no Windows: `.exe`)*
   - `JARVIS_DESKTOP_BIN=~/.jarvis-lite/runtime/bin/jarvis-desktop-macos` *(no Windows: `jarvis-desktop-windows.exe`)*
   - `JARVIS_PANEL_DIR=~/.jarvis-lite/runtime/panel`
   - `JARVIS_LITE_EXT_DIR=~/.jarvis-lite/runtime/chrome-extension`
   - Comando: `node ~/.jarvis-lite/runtime/server.mjs --open`
4. **Valide** `GET http://127.0.0.1:47830/health` retornando `"ok": true`.
5. **Conecte o MCP** no cliente atual do usuário apontando para `http://127.0.0.1:47830/mcp` (HTTP) ou `~/.jarvis-lite/runtime/bin/jarvis-lite-whatsapp mcp-stdio --url http://127.0.0.1:47830/mcp` (`stdio`).
6. **Avise o usuário** que o painel já abriu em `http://127.0.0.1:47830` para liberar as permissões, ativar o Chrome em 1 clique e conectar o WhatsApp via QR Code.

---

## O que vem no Jarvis v1.3.0

- **Ditado por Voz em Tempo Real (`⌥+Space` / `Alt+Space`):** streaming ao vivo via **Deepgram Nova-3** ou **100% offline** (Qwen3-ASR 1.7B/0.6B, NVIDIA Canary 1B v2, Whisper Turbo/Small e Parakeet v3) com prévia ao vivo no Notch e colagem automática no cursor preservando o clipboard.

- **Paridade 100% com `antigravity-in-chrome`:** as 24 tools MCP `chrome_*` com os mesmos nomes e parâmetros, e os endpoints de debug `POST /api/rpc`, `GET /api/tabs`, `GET /api/actions` e `GET /api/media` (todos exigem o token local e passam pelo escudo anti-CSRF).
- **Grupo de guias headless `Jarvis`:** as guias de trabalho abrem num grupo recolhido e fecham sozinhas (guia e grupo) ao concluir.
- **View do Cursor:** overlay na página, Mini-TV PiP e Sidebar do Chrome mostram o cursor do agente ao vivo.
- **Botão `Iniciar` no PiP:** retoma o Jarvis depois de um `Parar Tudo` (`POST /api/resume`).
