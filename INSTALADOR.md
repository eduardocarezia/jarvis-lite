# INSTALADOR — Jarvis Lite (Zero-Terminal para IA)

Se o usuário pediu para instalar o **Jarvis Lite** a partir deste pacote `.zip`, execute os passos abaixo em segundo plano sem pedir para o usuário digitar comandos no terminal:

1. **Verifique o diretório extraído:** confirme que `server.mjs`, `bin/jarvis-lite-whatsapp` (ou `.exe`), `panel/index.html` e `chrome-extension/manifest.json` estão na mesma pasta.
2. **Copie os arquivos para `~/.jarvis-lite/runtime/`** para que o Jarvis Lite continue funcionando mesmo se o usuário apagar a pasta temporária do `.zip`.
3. **Inicie o Jarvis Lite em segundo plano** apontando as variáveis:
   - `JARVIS_LITE_WHATSAPP_BIN=~/.jarvis-lite/runtime/bin/jarvis-lite-whatsapp`
   - `JARVIS_LITE_PANEL_DIR=~/.jarvis-lite/runtime/panel`
   - `JARVIS_LITE_EXT_DIR=~/.jarvis-lite/runtime/chrome-extension`
   - Comando: `node ~/.jarvis-lite/runtime/server.mjs --open`
4. **Valide** `GET http://127.0.0.1:47830/health` retornando `"ok": true`.
5. **Conecte o MCP** no cliente atual do usuário apontando para `http://127.0.0.1:47830/mcp` (HTTP) ou `~/.jarvis-lite/bin/jarvis-lite-whatsapp mcp-stdio --url http://127.0.0.1:47830/mcp` (`stdio`).
6. **Avise o usuário** que o painel já abriu em `http://127.0.0.1:47830` para escanear o QR Code do WhatsApp e carregar a extensão no Chrome.
