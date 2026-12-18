// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { JARVIS_VERSION, type MediaItem, type PageSnapshot, type TabInfo } from "@jarvis-lite/shared";
import type { ChromeHubService } from "./chrome-hub.service.js";
import type { DesktopControlService } from "./desktop-control.service.js";
import type { MediaDownloadService } from "./media-download.service.js";
import type { McpInstallerService } from "./mcp-installer.service.js";
import type { SecurityService } from "./security.service.js";
import type { WhatsAppSupervisorService } from "./whatsapp-supervisor.service.js";

function textContent(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function jsonContent(data: unknown) {
  return textContent(JSON.stringify(data, null, 2));
}

function errorContent(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: "text" as const, text: `Erro: ${message}` }], isError: true };
}

export interface JarvisMcpDependencies {
  hub: ChromeHubService;
  desktop: DesktopControlService;
  whatsapp: WhatsAppSupervisorService;
  mediaService: MediaDownloadService;
  installer: McpInstallerService;
  security: SecurityService;
}

/**
 * Creates the consolidated Jarvis MCP Server (26 focused tools — GAP-13):
 * - 4 composite Desktop PC Control tools (with 5-layer off-focus & Two-Phase Async Layer 4 approval)
 * - 6 WhatsApp local tools (read-only by default + Untrusted External Content envelope)
 * - 16 Chrome tools (including isolated Jarvis window, sandboxed upload & Untrusted envelope)
 */
export function createJarvisLiteMcpServer(deps: JarvisMcpDependencies): McpServer {
  const { hub, desktop, whatsapp, mediaService, installer, security } = deps;
  const server = new McpServer({ name: "jarvis", version: JARVIS_VERSION });

  // =========================================================================
  // DESKTOP PC CONTROL (4 composite tools · 5-Layer Off-Focus + Layer 4 Async)
  // =========================================================================

  server.tool(
    "pc_apps",
    "Gerencia controle do PC local (status/permissões, listar janelas, abrir app em segundo plano, guia para instalar a extensão do Chrome automaticamente ou parar tudo).",
    {
      action: z
        .enum(["status", "list_windows", "open_app", "setup_chrome_extension_guide", "stop_all"])
        .describe("Ação desejada."),
      appName: z.string().optional().describe("Nome do app (ex.: Google Chrome, Notes, Excel, Figma)."),
      bundleId: z.string().optional().describe("Bundle ID macOS opcional (ex.: com.google.Chrome)."),
      appPath: z.string().optional().describe("Caminho do executável opcional."),
      url: z.string().optional().describe("URL opcional para abrir no app."),
      isolatedWorkspace: z
        .boolean()
        .optional()
        .describe("Se true, abre 2ª instância com perfil persistente isolado do Jarvis (somente para apps Desktop/Electron)."),
      onScreenOnly: z.boolean().optional().describe("Para list_windows: retornar apenas janelas visíveis."),
    },
    async ({ action, appName, bundleId, appPath, url, isolatedWorkspace, onScreenOnly }) => {
      try {
        if (action === "status") {
          await desktop.refreshPermissions().catch(() => {});
          return jsonContent(desktop.getStatusSnapshot());
        }
        if (action === "list_windows") {
          const windows = await desktop.listWindows({ onScreenOnly, appName });
          return jsonContent({ count: windows.length, windows });
        }
        if (action === "open_app") {
          const res = await desktop.openApp({ appName, bundleId, appPath, url, isolatedWorkspace });
          return jsonContent(res);
        }
        if (action === "setup_chrome_extension_guide") {
          const extDir = installer.getExtensionDir();
          const chromeConnected = hub.isExtensionConnected();
          if (!chromeConnected) {
            await installer.openChromeExtensions().catch(() => {});
          }
          return jsonContent({
            chromeConnected,
            extensionDir: extDir,
            platform: process.platform,
            instructionsForAi: chromeConnected
              ? "A extensão do Chrome já está conectada ao vivo! Pode usar as tools chrome_* diretamente."
              : [
                  `1. A página chrome://extensions já foi aberta (ou use pc_apps(list_windows, appName='Chrome') para localizar a janela do navegador).`,
                  `2. Use pc_inspect(windowId, mode='full') para localizar o switch 'Modo do desenvolvedor' / 'Developer mode' e ative com pc_interact se estiver desligado.`,
                  `3. Clique no botão 'Carregar sem compactação' / 'Load unpacked' via pc_interact.`,
                  process.platform === "darwin"
                    ? `4. No seletor de pastas do macOS, pressione Cmd+Shift+G (pc_interact action='press_key', key='g', modifiers=['cmd','shift']), digite o caminho exato "${extDir}", aperte Enter e confirme 'Selecionar' / 'Select'.`
                    : `4. No seletor de pastas do Windows, clique na barra de endereço (ou Alt+D), cole o caminho exato "${extDir}", aperte Enter e clique em 'Selecionar pasta'.`,
                  `5. Chame chrome_list_tabs para confirmar que a extensão conectou ao vivo.`,
                ],
          });
        }
        if (action === "stop_all") {
          await desktop.panicAll();
          return textContent("Todas as automações de PC foram interrompidas e os leases revogados.");
        }
        return errorContent("Ação inválida em pc_apps.");
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "pc_inspect",
    "Inspeciona uma janela do PC em segundo plano (sem roubar foco). Prefira mode='ui_tree' (ultra leve em tokens); use 'screenshot' ou 'ocr' para apps sem acessibilidade.",
    {
      windowId: z.string().optional().describe("windowId obtido via pc_apps(list_windows)."),
      pid: z.number().int().optional().describe("PID da janela alvo."),
      mode: z.enum(["ui_tree", "screenshot", "ocr", "full"]).optional().describe("Modo de inspeção (padrão: ui_tree)."),
      maxWidth: z.number().int().min(320).max(1600).optional().describe("Largura máxima do screenshot JPEG (padrão: 1280)."),
    },
    async ({ windowId, pid, mode, maxWidth }) => {
      try {
        const chosen = mode ?? "ui_tree";
        if (chosen === "ui_tree") {
          const tree = await desktop.readUiTree({ windowId, pid });
          return textContent(
            `Janela: ${tree.window.appName} — "${tree.window.title}" (windowId=${tree.window.windowId}, pid=${tree.window.pid})\n` +
              `Elementos (${tree.nodes.length}, coords 0..1000):\n` +
              (tree.compactText || "(árvore vazia — tente mode='ocr' ou mode='screenshot')"),
          );
        }

        const runOcr = chosen === "ocr" || chosen === "full";
        const cap = await desktop.captureWindow({ windowId, pid, maxWidth: maxWidth ?? 1280, runOcr });
        const ocrSummary =
          cap.ocrBlocks && cap.ocrBlocks.length > 0
            ? "\nTextos OCR (coords 0..1000):\n" +
              cap.ocrBlocks
                .slice(0, 80)
                .map((b) => {
                  const cx = Math.round((b.boundsNorm.x + b.boundsNorm.width / 2) * 1000);
                  const cy = Math.round((b.boundsNorm.y + b.boundsNorm.height / 2) * 1000);
                  return `"${b.text}" @(${cx},${cy})`;
                })
                .join("\n")
            : "";

        if (chosen === "ocr") {
          return textContent(
            `OCR de ${cap.appName} — "${cap.title}" (windowId=${cap.windowId}):${ocrSummary || "\n(nenhum texto reconhecido)"}`,
          );
        }

        return {
          content: [
            {
              type: "text" as const,
              text: `Captura de ${cap.appName} — "${cap.title}" (windowId=${cap.windowId}, ${cap.width}x${cap.height})${ocrSummary}`,
            },
            {
              type: "image" as const,
              data: cap.dataBase64,
              mimeType: cap.mimeType,
            },
          ],
        };
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "pc_interact",
    "Executa clique, digitação, atalho de teclado ou rolagem em uma janela do PC usando a escada off-focus de 5 camadas. Se o app exigir Camada 4, retorna approval_required para o usuário aprovar em 1 clique no Notch/PiP.",
    {
      windowId: z.string().optional().describe("windowId da janela alvo."),
      pid: z.number().int().optional().describe("PID da janela alvo."),
      action: z
        .enum(["click", "double_click", "right_click", "type", "press_key", "scroll", "focus_window"])
        .describe("Ação a executar."),
      ref: z.string().optional().describe("Referência do elemento (ex.: u12) obtida via pc_inspect(ui_tree)."),
      targetText: z
        .string()
        .optional()
        .describe("Texto visível do botão/campo (resolve automaticamente via Acessibilidade + OCR)."),
      xNorm: z.number().optional().describe("Coordenada X normalizada (0..1000 ou 0..1) relativa à janela."),
      yNorm: z.number().optional().describe("Coordenada Y normalizada (0..1000 ou 0..1) relativa à janela."),
      text: z.string().optional().describe("Texto a digitar (suporta acentos PT-BR/ABNT2)."),
      key: z.string().optional().describe("Tecla (ex.: Enter, Tab, Escape, g, v, c)."),
      modifiers: z.array(z.string()).optional().describe("Modificadores (cmd, ctrl, shift, alt)."),
      scrollDeltaY: z.number().optional().describe("Delta vertical de rolagem (negativo rola para baixo)."),
    },
    async (params) => {
      try {
        const res = await desktop.interact(params);
        return jsonContent(res);
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "pc_wait_approval",
    "Aguarda até 20 segundos pela aprovação 1-clique do usuário no Notch/PiP (Camada 4) e executa a ação automaticamente assim que aprovada.",
    {
      approvalId: z.string().describe("approvalId retornado por pc_interact quando status='approval_required'."),
      waitSeconds: z.number().int().min(1).max(20).optional().describe("Segundos de espera por chamada (máx 20s)."),
    },
    async ({ approvalId, waitSeconds }) => {
      try {
        const res = await desktop.waitApprovalAndExecute(approvalId, waitSeconds ?? 20);
        return jsonContent(res);
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  // =========================================================================
  // WHATSAPP TOOLS (6 tools · Read-only default + Untrusted Content Envelope)
  // =========================================================================

  server.tool(
    "whatsapp_status",
    "Verifica o status do WhatsApp local no Jarvis (conectado, número pareado, estatísticas e se envio está habilitado).",
    {},
    async () => {
      try {
        const snap = await whatsapp.refreshStatus();
        return jsonContent({
          running: snap.running,
          connected: snap.connected,
          allowSend: snap.allowSend,
          status: snap.pairing.status,
          jid: snap.pairing.jid,
          pushName: snap.pairing.pushName,
          stats: snap.stats,
          error: snap.error,
        });
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "whatsapp_list_chats",
    "Lista conversas recentes do WhatsApp local (contatos e grupos), com busca opcional por nome ou número.",
    {
      query: z.string().optional().describe("Filtro opcional por nome, grupo ou telefone."),
      limit: z.number().int().min(1).max(100).optional().describe("Máximo de conversas (padrão: 25)."),
    },
    async ({ query, limit }) => {
      try {
        const chats = await whatsapp.listChats({ query, limit: limit ?? 25 });
        return textContent(security.wrapUntrustedExternalContent("whatsapp", { count: chats.length, chats }));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "whatsapp_get_messages",
    "Lê mensagens de uma conversa do WhatsApp local por nome, telefone ou JID.",
    {
      chat: z.string().optional().describe("Nome do contato/grupo ou telefone (ex.: 'João', '5511999998888')."),
      chatJid: z.string().optional().describe("JID exato da conversa, se já conhecido."),
      limit: z.number().int().min(1).max(200).optional().describe("Quantidade de mensagens (padrão: 30)."),
      offset: z.number().int().min(0).optional().describe("Deslocamento para paginar mensagens mais antigas."),
    },
    async ({ chat, chatJid, limit, offset }) => {
      try {
        const res = await whatsapp.getMessages({ chat, chatJid, limit: limit ?? 30, offset });
        return textContent(security.wrapUntrustedExternalContent("whatsapp", res));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "whatsapp_search_messages",
    "Busca mensagens por palavra-chave em todo o histórico local do WhatsApp.",
    {
      query: z.string().min(1).describe("Termo ou frase a buscar."),
      chatJid: z.string().optional().describe("Opcional: restringir busca a um chat específico."),
      limit: z.number().int().min(1).max(100).optional().describe("Máximo de resultados (padrão: 25)."),
    },
    async ({ query, chatJid, limit }) => {
      try {
        const found = await whatsapp.searchMessages({ query, chatJid, limit: limit ?? 25 });
        return textContent(security.wrapUntrustedExternalContent("whatsapp", found));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "whatsapp_list_contacts",
    "Lista contatos e grupos sincronizados do WhatsApp local.",
    {
      query: z.string().optional().describe("Filtro opcional por nome ou telefone."),
      limit: z.number().int().min(1).max(200).optional().describe("Máximo de contatos (padrão: 50)."),
    },
    async ({ query, limit }) => {
      try {
        const contacts = await whatsapp.listContacts({ query, limit: limit ?? 50 });
        return textContent(security.wrapUntrustedExternalContent("whatsapp", { count: contacts.length, contacts }));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "whatsapp_send_message",
    "Envia mensagem de texto no WhatsApp local (somente se 'Permitir envio pela IA' estiver ativado no painel; limite de 5 envios/minuto).",
    {
      chat: z.string().optional().describe("Nome do contato/grupo, telefone com DDI+DDD ou JID."),
      phone: z.string().optional().describe("Telefone opcional com DDI+DDD."),
      text: z.string().min(1).describe("Texto da mensagem."),
    },
    async ({ chat, phone, text }) => {
      try {
        const rate = security.checkWhatsAppSendRateLimit(5);
        if (!rate.allowed) {
          throw new Error("Limite de segurança de 5 mensagens WhatsApp por minuto atingido.");
        }
        const res = await whatsapp.sendMessage({ chat: chat || phone, phone, text });
        security.audit({ category: "whatsapp", action: "send_message", allowed: true, meta: { chat: chat || phone } });
        return jsonContent(res);
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  // =========================================================================
  // CHROME TOOLS (16 consolidated tools · Isolated Jarvis Window + Sandboxed)
  // =========================================================================

  server.tool(
    "chrome_list_tabs",
    "Lista abas abertas no Google Chrome real do usuário (já logado).",
    {},
    async () => {
      try {
        const tabs = await hub.invokeChrome<TabInfo[]>("list_tabs");
        return jsonContent({ count: tabs.length, tabs });
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_new_tab",
    "Abre uma nova aba no Chrome (por padrão dentro de uma janela dedicada em segundo plano do Jarvis para não atrapalhar a aba onde o usuário trabalha).",
    {
      url: z.string().optional().describe("URL para abrir."),
      inBackgroundWindow: z
        .boolean()
        .optional()
        .describe("Se true (padrão), abre na janela isolada em segundo plano do Jarvis mantendo logins do Chrome."),
    },
    async ({ url, inBackgroundWindow }) => {
      try {
        const useIsolated = inBackgroundWindow !== false;
        const tab = await hub.invokeChrome<TabInfo>("new_tab", {
          url,
          active: !useIsolated,
          inJarvisWindow: useIsolated,
        });
        return jsonContent(tab);
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_close_tab",
    "Fecha uma aba do Chrome pelo tabId.",
    { tabId: z.number().int() },
    async ({ tabId }) => {
      try {
        await hub.invokeChrome("close_tab", { tabId });
        return textContent(`Aba ${tabId} fechada.`);
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_navigate",
    "Navega uma aba do Chrome para uma URL (também suporta back, forward e reload).",
    {
      tabId: z.number().int().optional(),
      url: z.string().optional().describe("URL completa (obrigatória para navegação normal)."),
      direction: z.enum(["url", "back", "forward", "reload"]).optional().describe("Padrão: url."),
    },
    async ({ tabId, url, direction }) => {
      try {
        const dir = direction ?? "url";
        if (dir === "back") return jsonContent(await hub.invokeChrome("go_back", { tabId }));
        if (dir === "forward") return jsonContent(await hub.invokeChrome("go_forward", { tabId }));
        if (dir === "reload") return jsonContent(await hub.invokeChrome("reload", { tabId }));
        if (!url) throw new Error("Informe url para navegar.");
        return jsonContent(await hub.invokeChrome("navigate", { tabId, url }));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_read_page",
    "Lê texto e lista compacta de elementos interativos (ref e1, e2...) de uma aba do Chrome.",
    {
      tabId: z.number().int().optional(),
      maxElements: z.number().int().min(10).max(200).optional().describe("Máximo de elementos (padrão: 80)."),
    },
    async ({ tabId, maxElements }) => {
      try {
        const snap = await hub.invokeChrome<PageSnapshot>("read_page", { tabId, maxElements: maxElements ?? 80 });
        const summary = [
          `Aba ${snap.tabId}: ${snap.title}`,
          `URL: ${snap.url}`,
          `Viewport: ${snap.viewport.width}x${snap.viewport.height} (scrollY=${snap.viewport.scrollY}/${snap.viewport.scrollHeight})`,
          "",
          `--- ELEMENTOS INTERATIVOS (${snap.elements.length}) ---`,
          ...snap.elements.map((el) => {
            const label = el.text || el.ariaLabel || el.placeholder || el.name || el.href || "";
            const val = el.value ? ` val="${el.value}"` : "";
            return `[${el.ref}] <${el.tag}${el.type ? ` type=${el.type}` : ""}> ${label.slice(0, 70)}${val}`;
          }),
          "",
          "--- TEXTO DA PÁGINA ---",
          snap.text.slice(0, 6000),
        ].join("\n");
        return textContent(security.wrapUntrustedExternalContent("web_page", summary));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_click",
    "Clica em um elemento da aba do Chrome por ref (e1...), seletor CSS ou coordenadas (x, y).",
    {
      tabId: z.number().int().optional(),
      ref: z.string().optional(),
      selector: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      doubleClick: z.boolean().optional(),
    },
    async (params) => {
      try {
        return jsonContent(await hub.invokeChrome("click", params));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_type",
    "Digita texto em um campo da página do Chrome.",
    {
      tabId: z.number().int().optional(),
      ref: z.string().optional(),
      selector: z.string().optional(),
      text: z.string(),
      clear: z.boolean().optional(),
      pressEnter: z.boolean().optional(),
    },
    async (params) => {
      try {
        return jsonContent(await hub.invokeChrome("type", params));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_press_key",
    "Pressiona tecla/atalho na aba do Chrome (Enter, Escape, Tab, ArrowDown etc.).",
    {
      tabId: z.number().int().optional(),
      key: z.string(),
      ctrl: z.boolean().optional(),
      shift: z.boolean().optional(),
      alt: z.boolean().optional(),
      meta: z.boolean().optional(),
    },
    async (params) => {
      try {
        return jsonContent(await hub.invokeChrome("press_key", params));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_scroll",
    "Rola a aba do Chrome para cima/baixo ou até um elemento.",
    {
      tabId: z.number().int().optional(),
      direction: z.enum(["up", "down", "top", "bottom"]).optional(),
      amount: z.number().optional(),
      ref: z.string().optional(),
    },
    async (params) => {
      try {
        return jsonContent(await hub.invokeChrome("scroll", params));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_select_option",
    "Seleciona uma opção em um <select> da página.",
    {
      tabId: z.number().int().optional(),
      ref: z.string().optional(),
      selector: z.string().optional(),
      value: z.string().optional(),
      label: z.string().optional(),
    },
    async (params) => {
      try {
        return jsonContent(await hub.invokeChrome("select_option", params));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_upload_file",
    "Anexa arquivo(s) locais em um <input type='file'> (com sandbox bloqueando pastas sensíveis como ~/.ssh, .env e tokens).",
    {
      tabId: z.number().int().optional(),
      ref: z.string().optional(),
      selector: z.string().optional(),
      files: z.array(z.string()).min(1),
    },
    async (params) => {
      try {
        const check = security.checkUploadPaths(params.files);
        if (!check.allowed) {
          security.audit({
            category: "chrome",
            action: "upload_file",
            allowed: false,
            reason: check.reason,
            meta: { files: params.files },
          });
          throw new Error(check.reason || "Upload bloqueado por segurança.");
        }
        return jsonContent(await hub.invokeChrome("upload_file", params));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_wait_for",
    "Aguarda texto, seletor CSS ou tempo em ms na aba do Chrome.",
    {
      tabId: z.number().int().optional(),
      text: z.string().optional(),
      selector: z.string().optional(),
      timeoutMs: z.number().int().min(100).max(30_000).optional(),
    },
    async (params) => {
      try {
        return jsonContent(await hub.invokeChrome("wait_for", params, (params.timeoutMs ?? 10_000) + 5_000));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_screenshot",
    "Captura screenshot JPEG compactado da aba do Chrome.",
    {
      tabId: z.number().int().optional(),
      fullPage: z.boolean().optional(),
    },
    async ({ tabId, fullPage }) => {
      try {
        const res = await hub.invokeChrome<{ dataUrl: string; width: number; height: number }>("screenshot", {
          tabId,
          fullPage,
          format: "jpeg",
          quality: 70,
        });
        const commaIdx = res.dataUrl.indexOf(",");
        const header = commaIdx >= 0 ? res.dataUrl.slice(0, commaIdx) : "";
        const base64 = commaIdx >= 0 ? res.dataUrl.slice(commaIdx + 1) : res.dataUrl;
        const mimeType = header.includes("image/png") ? "image/png" : "image/jpeg";
        return {
          content: [
            { type: "text" as const, text: `Screenshot capturado (${res.width}x${res.height}).` },
            { type: "image" as const, data: base64, mimeType },
          ],
        };
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_evaluate_js",
    "Executa JavaScript na aba do Chrome (desativado por padrão; exige ativar 'Permitir JS' no painel do Jarvis).",
    {
      tabId: z.number().int().optional(),
      expression: z.string(),
    },
    async (params) => {
      try {
        return jsonContent(await hub.invokeChrome("evaluate_js", params));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_diagnostics",
    "Lê logs de console ou requisições de rede recentes da aba do Chrome.",
    {
      tabId: z.number().int().optional(),
      kind: z.enum(["console", "network"]),
      limit: z.number().int().min(1).max(200).optional(),
    },
    async ({ tabId, kind, limit }) => {
      try {
        const action = kind === "console" ? "get_console_logs" : "get_network_requests";
        return jsonContent(await hub.invokeChrome(action, { tabId, limit: limit ?? 50 }));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_media",
    "Lista ou baixa mídia (vídeo/áudio/HLS) detectada na aba do Chrome.",
    {
      action: z.enum(["list", "download"]),
      tabId: z.number().int().optional(),
      mediaId: z.string().optional(),
      url: z.string().optional(),
      filename: z.string().optional(),
    },
    async ({ action, tabId, mediaId, url, filename }) => {
      try {
        if (action === "list") {
          const items = await hub.invokeChrome<MediaItem[]>("list_media", { tabId });
          return jsonContent({ count: items.length, items });
        }
        if (!url) throw new Error("Informe a URL da mídia para baixar.");
        return jsonContent(await mediaService.download({ url, filename }));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  return server;
}
