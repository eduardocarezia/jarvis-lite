# Jarvis Lite — Chrome + WhatsApp via MCP Local

Versão enxuta, gratuita e open-source (MIT) do Jarvis criada pela **Automatiza AI** para conectar o seu **Google Chrome real** e o seu **WhatsApp local** em **qualquer IA que suporte MCP** (Antigravity, Claude Desktop, Claude Code, Cursor, Windsurf, Codex, etc.).

- **100% local:** zero servidores externos, zero assinatura, zero API paga. Tudo fica salvo em `~/.jarvis-lite/`.
- **Configuração simplíssima em 3 passos:**
  1. **WhatsApp** — escaneie o QR Code (ou use o código por número). Suas conversas recentes sincronizam automaticamente para a IA ler na hora. O envio de mensagens começa **desativado (somente leitura)** e você libera ou bloqueia quando quiser com 1 clique.
  2. **Google Chrome** — carregue a extensão `Jarvis Lite in Chrome` já preparada em `~/.jarvis-lite/chrome-extension/`. Funciona no seu Chrome real (com seus logins e cookies) e tem botão **Parar** na tela.
  3. **Conectar na sua IA** — clique em **Configurar agora** ou copie a URL MCP universal (`http://127.0.0.1:47830/mcp`) / JSON `stdio`.
- **Sem voz, sem harnesses, sem bloat:** apenas um servidor MCP local unificado com **30 ferramentas** (6 do WhatsApp + 24 do Chrome).

---

## Como usar

### Opção 1 — App Desktop macOS & Windows (Zero-Terminal · Recomendado)

- **macOS:** baixe **`Jarvis-Lite-1.0.0-arm64.dmg`**, arraste **Jarvis Lite** para `Aplicativos` e abra.
- **Windows:** baixe **`Jarvis-Lite-1.0.0-x64-setup.exe`** (ou o `.zip` portátil) e execute o instalador.
- Não precisa instalar Node.js nem Go em nenhum dos dois sistemas — tudo já vem embutido.
- Siga os 3 passos na tela (WhatsApp → Chrome → Conectar na sua IA). Ao fechar a janela, o Jarvis Lite fica na barra de menu / bandeja mantendo o MCP ativo.

### Opção 2 — Kit `.zip` Zero-Terminal (macOS ou Windows)

1. Baixe `jarvis-lite-kit-1.0.0-darwin-arm64.zip` (Mac) ou `jarvis-lite-kit-1.0.0-win32-x64.zip` (Windows).
2. Coloque dentro da pasta do seu projeto na IA (Antigravity, Claude Code, Cursor, etc.) e peça: *"Extrai esse zip do Jarvis Lite, segue o INSTALADOR.md e abre o painel pra mim."* (Ou no Windows, dê duplo clique em `iniciar.bat`.)

### Opção 3 — Rodar pelo código-fonte (Desenvolvimento)

```bash
pnpm install
pnpm build
pnpm start -- --open
```

O painel abrirá em `http://127.0.0.1:47830` e o servidor MCP ficará disponível em `http://127.0.0.1:47830/mcp`.

---

## Ferramentas MCP incluídas (30)

### WhatsApp (6 ferramentas)
- `whatsapp_status` — estado da conexão, conta pareada, contagem de conversas/mensagens e status do toggle de envio
- `whatsapp_list_chats` — lista conversas recentes (filtro por nome, grupos, diretas, não lidas)
- `whatsapp_get_messages` — lê mensagens de qualquer conversa por `chatJid`, nome (`chat: "Maria"`) ou telefone
- `whatsapp_search_messages` — busca textual em todas as mensagens sincronizadas localmente
- `whatsapp_list_contacts` — lista contatos e grupos sincronizados
- `whatsapp_send_message` — envia mensagem de texto (controlado pelo toggle **Permitir envio pelo MCP** no painel; bloqueado por padrão)

### Google Chrome (24 ferramentas)
- **Abas:** `chrome_list_tabs`, `chrome_get_active_tab`, `chrome_new_tab`, `chrome_close_tab`, `chrome_switch_tab`
- **Navegação:** `chrome_navigate`, `chrome_go_back`, `chrome_go_forward`, `chrome_reload`, `chrome_wait_for`
- **Leitura e ações:** `chrome_read_page`, `chrome_click`, `chrome_type`, `chrome_press_key`, `chrome_hover`, `chrome_scroll`, `chrome_select_option`, `chrome_upload_file`
- **Inspeção e mídia:** `chrome_screenshot`, `chrome_get_console_logs`, `chrome_get_network_requests`, `chrome_evaluate_js`, `chrome_list_media`, `chrome_download_media`

---

## Arquitetura (Frontend → Backend → Serviços)

- **Frontend:** `apps/panel` (Painel Web em Carbon & Emerald-Cyan), `apps/desktop` (wrapper Tauri v2 leve com bandeja), `packages/extension` (Extensão Chrome MV3).
- **Backend:** `packages/server` (Gateway HTTP/WS + Servidor MCP Streamable HTTP & stdio em `127.0.0.1:47830`).
- **Serviços:** `services/whatsapp-service` (Go + SQLite puro + `whatsmeow` com `HistorySync` em `127.0.0.1:47831` e proxy nativo `mcp-stdio`) e `packages/shared`.

## Licença

[MIT](./LICENSE) © 2026 Eduardo Carezia / Automatiza AI (com atribuições de terceiros em [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)).
