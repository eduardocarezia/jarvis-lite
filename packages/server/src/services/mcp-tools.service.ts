// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import fs from "node:fs";
import path from "node:path";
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
 * Creates the unified Jarvis MCP Server (36 tools):
 * - 4 composite Desktop PC Control tools (with 5-layer off-focus & Two-Phase Async Layer 4 approval)
 * - 6 WhatsApp local tools (read-only by default + Untrusted External Content envelope)
 * - 24 full-parity antigravity-chrome tools + 2 retrocompatible aliases (chrome_diagnostics, chrome_media)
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
  // CHROME TOOLS (24 full-parity antigravity-chrome tools + 2 aliases)
  // =========================================================================

  server.tool(
    "chrome_list_tabs",
    "Lista todas as abas abertas no Google Chrome real do usuário (com seus logins, cookies e sessões ativas).",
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
    "chrome_get_active_tab",
    "Retorna informações da aba ativa atual do Google Chrome do usuário.",
    {},
    async () => {
      try {
        const tab = await hub.invokeChrome<TabInfo>("get_active_tab");
        return jsonContent(tab);
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_new_tab",
    "Abre uma nova guia em segundo plano dentro do grupo de guias recolhido 'Jarvis' por padrão (modo headless, na mesma janela do Chrome, sem roubar foco e sem abrir janela separada). Passe active=true ou headless=false para abrir uma guia normal focada. IMPORTANTE: chame chrome_close_tab ao terminar (guias headless também fecham automaticamente após 30s de inatividade).",
    {
      url: z.string().optional().describe("URL para abrir na nova aba."),
      active: z
        .boolean()
        .optional()
        .describe("Se deve focar a nova aba (padrão: false para não interromper o usuário e abrir no grupo headless 'Jarvis')."),
      headless: z
        .boolean()
        .optional()
        .describe("Se true (padrão quando active !== true), abre em segundo plano no grupo de guias recolhido 'Jarvis' mantendo logins do Chrome."),
      keepOpen: z
        .boolean()
        .optional()
        .describe("Se true, desativa o fechamento automático por inatividade (só use se o usuário pedir para manter a guia aberta)."),
      inBackgroundWindow: z
        .boolean()
        .optional()
        .describe("Alias legado retrocompatível para 'headless' (abre no grupo de guias em segundo plano, nunca em janela separada)."),
    },
    async ({ url, active, headless, keepOpen, inBackgroundWindow }) => {
      try {
        const useHeadless =
          active === true
            ? false
            : headless !== undefined
              ? headless
              : inBackgroundWindow !== false;
        const shouldActivate = active !== undefined ? active : !useHeadless;
        const tab = await hub.invokeChrome<TabInfo>("new_tab", {
          url,
          active: shouldActivate,
          headless: useHeadless,
          inJarvisGroup: useHeadless,
          keepOpen: Boolean(keepOpen),
        });
        return jsonContent(tab);
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_close_tab",
    "Fecha uma guia do Chrome pelo tabId (ou fecha a guia headless atual do Jarvis se tabId for omitido, ou todas com closeAllManaged=true). Se for a última guia do grupo 'Jarvis', o grupo fecha junto automaticamente.",
    {
      tabId: z.number().int().optional().describe("ID da guia a fechar. Se omitido, fecha a guia headless mais recente do Jarvis."),
      closeAllManaged: z
        .boolean()
        .optional()
        .describe("Se true, fecha todas as guias headless gerenciadas pelo Jarvis (nunca fecha guias do usuário)."),
    },
    async ({ tabId, closeAllManaged }) => {
      try {
        if (closeAllManaged) {
          const res = await hub.invokeChrome("close_managed_tabs", {
            force: true,
            includeKeepOpen: true,
            reason: "mcp_close_all",
          });
          return jsonContent(res);
        }
        const res = await hub.invokeChrome("close_tab", { tabId });
        return jsonContent(res);
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_switch_tab",
    "Ativa uma aba específica do Google Chrome (evite usar sem necessidade para não roubar o foco do usuário).",
    {
      tabId: z.number().int().describe("ID da aba a focar."),
      focusWindow: z
        .boolean()
        .optional()
        .default(false)
        .describe("Se também deve trazer a janela do Chrome para frente (padrão: false)."),
    },
    async ({ tabId, focusWindow }) => {
      try {
        return jsonContent(await hub.invokeChrome("switch_tab", { tabId, focusWindow }));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_navigate",
    "Navega uma guia do Chrome para uma URL (também suporta direction='back'|'forward'|'reload'). Sem tabId, reutiliza a guia headless do grupo 'Jarvis' ou abre uma nova guia headless em segundo plano sem mexer na aba ativa do usuário.",
    {
      tabId: z.number().int().optional().describe("ID da aba alvo. Se omitido, usa a guia headless do Jarvis."),
      url: z.string().optional().describe("URL completa (https://... ou http://localhost:...). Obrigatória para navegação normal."),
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
    "chrome_go_back",
    "Volta uma página no histórico da aba.",
    {
      tabId: z.number().int().optional().describe("ID da aba. Se omitido, usa a aba alvo atual."),
    },
    async ({ tabId }) => {
      try {
        return jsonContent(await hub.invokeChrome("go_back", { tabId }));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_go_forward",
    "Avança uma página no histórico da aba.",
    {
      tabId: z.number().int().optional().describe("ID da aba. Se omitido, usa a aba alvo atual."),
    },
    async ({ tabId }) => {
      try {
        return jsonContent(await hub.invokeChrome("go_forward", { tabId }));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_reload",
    "Recarrega a aba atual ou informada.",
    {
      tabId: z.number().int().optional().describe("ID da aba. Se omitido, usa a aba alvo atual."),
      bypassCache: z.boolean().optional().default(false).describe("Ignorar cache do navegador ao recarregar (padrão: false)."),
    },
    async ({ tabId, bypassCache }) => {
      try {
        return jsonContent(await hub.invokeChrome("reload", { tabId, bypassCache }));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_read_page",
    "Lê o conteúdo visível e lista todos os elementos interativos da página com referências [ref_1], [ref_2]... para clicar ou digitar com precisão.",
    {
      tabId: z.number().int().optional().describe("ID da aba. Se omitido, usa a guia headless do Jarvis ou aba ativa."),
      maxElements: z.number().int().min(10).max(400).optional().default(180).describe("Máximo de elementos (padrão: 180)."),
      includeText: z.boolean().optional().default(true).describe("Se deve incluir o texto visível da página (padrão: true)."),
    },
    async ({ tabId, maxElements, includeText }) => {
      try {
        const wantText = includeText !== false;
        const snap = await hub.invokeChrome<PageSnapshot>("read_page", {
          tabId,
          maxElements: maxElements ?? 180,
          includeText: wantText,
        });
        const lines: string[] = [
          `Aba ${snap.tabId}: ${snap.title}`,
          `URL: ${snap.url}`,
          `Viewport: ${snap.viewport.width}x${snap.viewport.height} (scrollY=${snap.viewport.scrollY}/${snap.viewport.scrollHeight})`,
          "",
          `--- ELEMENTOS INTERATIVOS (${snap.elements.length}) ---`,
          ...snap.elements.map((el) => {
            const attrs: string[] = [el.tag];
            if (el.role) attrs.push(`role=${el.role}`);
            if (el.type) attrs.push(`type=${el.type}`);
            if (el.name) attrs.push(`name="${el.name}"`);
            if (el.placeholder) attrs.push(`placeholder="${el.placeholder}"`);
            if (el.value) attrs.push(`val="${el.value.slice(0, 80)}"`);
            if (el.href) attrs.push(`href="${el.href.slice(0, 120)}"`);
            if (el.disabled) attrs.push("disabled");
            if (el.checked) attrs.push("checked");
            const label = el.ariaLabel || el.text || "";
            const pos = el.rect ? ` @(${Math.round(el.rect.x)},${Math.round(el.rect.y)})` : "";
            return `[${el.ref}] <${attrs.join(" ")}> ${label.replace(/\s+/g, " ").trim().slice(0, 100)}${pos}`;
          }),
        ];
        if (wantText) {
          lines.push("", "--- TEXTO DA PÁGINA ---", (snap.text ?? "").slice(0, 12_000));
        }
        return textContent(security.wrapUntrustedExternalContent("web_page", lines.join("\n")));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_click",
    "Clica em um elemento usando ref (ex.: 'ref_4' obtido no chrome_read_page), seletor CSS ou coordenadas (x, y).",
    {
      tabId: z.number().int().optional(),
      ref: z.string().optional().describe("Referência do elemento obtida via chrome_read_page (ex.: ref_12)."),
      selector: z.string().optional().describe("Seletor CSS alternativo."),
      x: z.number().optional().describe("Coordenada X na viewport."),
      y: z.number().optional().describe("Coordenada Y na viewport."),
      doubleClick: z.boolean().optional().default(false),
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
    "Foca um campo de texto (por ref ou selector) e digita o texto informado.",
    {
      tabId: z.number().int().optional(),
      ref: z.string().optional().describe("Referência do input/textarea (ex.: ref_3)."),
      selector: z.string().optional().describe("Seletor CSS do input."),
      text: z.string().describe("Texto a digitar."),
      clearFirst: z.boolean().optional().describe("Limpar conteúdo atual antes de digitar."),
      clear: z.boolean().optional().describe("Alias para clearFirst: limpar conteúdo atual antes de digitar."),
      pressEnter: z.boolean().optional().default(false).describe("Pressionar Enter após digitar."),
    },
    async ({ tabId, ref, selector, text, clearFirst, clear, pressEnter }) => {
      try {
        const shouldClear = Boolean(clearFirst ?? clear);
        return jsonContent(
          await hub.invokeChrome("type", {
            tabId,
            ref,
            selector,
            text,
            clearFirst: shouldClear,
            clear: shouldClear,
            pressEnter: Boolean(pressEnter),
          }),
        );
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_press_key",
    "Pressiona uma tecla ou atalho com modificadores opcionais (ex.: Enter, Escape, Tab, ArrowDown, Backspace, Ctrl+A).",
    {
      tabId: z.number().int().optional(),
      key: z.string().describe("Nome da tecla (ex.: Enter, Escape, Tab, ArrowDown)."),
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
    "chrome_hover",
    "Move o cursor sobre um elemento (por ref, selector ou x/y) para abrir menus ou tooltips.",
    {
      tabId: z.number().int().optional(),
      ref: z.string().optional(),
      selector: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
    },
    async (params) => {
      try {
        return jsonContent(await hub.invokeChrome("hover", params));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_scroll",
    "Rola a página (up/down/left/right/top/bottom ou deltaY) ou rola até um elemento específico (toRef/ref/selector).",
    {
      tabId: z.number().int().optional(),
      direction: z.enum(["up", "down", "left", "right", "top", "bottom"]).optional(),
      amount: z.number().optional().describe("Quantidade de pixels para rolar (padrão: 600)."),
      x: z.number().optional().describe("Coordenada X opcional na viewport para rolar container específico."),
      y: z.number().optional().describe("Coordenada Y opcional na viewport para rolar container específico."),
      deltaY: z.number().optional().describe("Deslocamento vertical em pixels (positivo rola para baixo, negativo para cima)."),
      toRef: z.string().optional().describe("Referência de elemento para centralizar na tela."),
      ref: z.string().optional().describe("Alias para toRef: referência de elemento para centralizar na tela."),
      selector: z.string().optional().describe("Seletor CSS do elemento para centralizar na tela."),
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
    "Seleciona uma opção em um elemento <select> por valor ou texto visível (label).",
    {
      tabId: z.number().int().optional(),
      ref: z.string().optional(),
      selector: z.string().optional(),
      value: z.string().optional().describe("Valor ou label da opção a selecionar."),
      label: z.string().optional().describe("Texto visível (label) alternativo da opção a selecionar."),
    },
    async ({ tabId, ref, selector, value, label }) => {
      try {
        const chosen = value ?? label;
        if (!chosen) {
          throw new Error("Informe 'value' ou 'label' da opção a selecionar.");
        }
        return jsonContent(
          await hub.invokeChrome("select_option", { tabId, ref, selector, value: chosen, label }),
        );
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_upload_file",
    "Anexa um ou mais arquivos locais do disco diretamente em um <input type='file'> via CDP DOM.setFileInputFiles (com sandbox bloqueando pastas sensíveis como ~/.ssh, .env e tokens).",
    {
      tabId: z.number().int().optional().describe("ID da aba. Se omitido, usa a aba alvo atual."),
      ref: z.string().optional().describe("Referência do <input type='file'> obtida em chrome_read_page (ex.: ref_3)."),
      selector: z.string().optional().describe("Seletor CSS do <input type='file'> (padrão: input[type='file'])."),
      files: z
        .array(z.string().min(1))
        .min(1)
        .describe("Caminhos absolutos dos arquivos locais no disco para enviar."),
    },
    async ({ tabId, ref, selector, files }) => {
      try {
        const check = security.checkUploadPaths(files);
        if (!check.allowed) {
          security.audit({
            category: "chrome",
            action: "upload_file",
            allowed: false,
            reason: check.reason,
            meta: { files },
          });
          throw new Error(check.reason || "Upload bloqueado por segurança.");
        }

        const resolvedFiles: string[] = [];
        const fileStats: Array<{ path: string; sizeBytes: number; sizeMB: number }> = [];
        for (const rawPath of files) {
          const absPath = path.resolve(rawPath);
          if (!fs.existsSync(absPath)) {
            throw new Error(`Arquivo não encontrado no disco: ${absPath}`);
          }
          const stat = fs.statSync(absPath);
          if (!stat.isFile()) {
            throw new Error(`O caminho não é um arquivo regular: ${absPath}`);
          }
          resolvedFiles.push(absPath);
          fileStats.push({
            path: absPath,
            sizeBytes: stat.size,
            sizeMB: Number((stat.size / (1024 * 1024)).toFixed(2)),
          });
        }

        const res = await hub.invokeChrome("upload_file", {
          tabId,
          ref,
          selector: selector || (!ref ? "input[type='file']" : undefined),
          files: resolvedFiles,
        });

        return jsonContent({
          ...(typeof res === "object" && res !== null ? res : { result: res }),
          files: fileStats,
        });
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_wait_for",
    "Aguarda até que um texto apareça na página, um seletor exista, ou um tempo em ms passe.",
    {
      tabId: z.number().int().optional(),
      text: z.string().optional().describe("Texto esperado na página."),
      selector: z.string().optional().describe("Seletor CSS esperado."),
      ms: z.number().int().min(50).max(30_000).optional().describe("Tempo fixo de espera em ms."),
      timeoutMs: z.number().int().min(100).max(30_000).optional().default(8000),
    },
    async (params) => {
      try {
        const rpcTimeout = Math.max(params.timeoutMs ?? 8_000, params.ms ?? 0) + 5_000;
        return jsonContent(await hub.invokeChrome("wait_for", params, rpcTimeout));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_screenshot",
    "Captura uma imagem (screenshot) da aba do Chrome e retorna a imagem para inspeção visual.",
    {
      tabId: z.number().int().optional(),
      fullPage: z.boolean().optional(),
      format: z.enum(["jpeg", "png"]).optional().default("jpeg"),
      quality: z.number().int().min(20).max(100).optional().default(75),
    },
    async ({ tabId, fullPage, format, quality }) => {
      try {
        const chosenFormat = format ?? "jpeg";
        const chosenQuality = quality ?? 75;
        const res = await hub.invokeChrome<{
          dataUrl?: string;
          dataBase64?: string;
          mimeType?: string;
          width?: number;
          height?: number;
          url?: string;
          title?: string;
        }>("screenshot", {
          tabId,
          fullPage,
          format: chosenFormat,
          quality: chosenQuality,
        });
        let base64 = res.dataBase64 ?? "";
        let mimeType = res.mimeType ?? (chosenFormat === "png" ? "image/png" : "image/jpeg");
        if (!base64 && typeof res.dataUrl === "string") {
          const commaIdx = res.dataUrl.indexOf(",");
          const header = commaIdx >= 0 ? res.dataUrl.slice(0, commaIdx) : "";
          base64 = commaIdx >= 0 ? res.dataUrl.slice(commaIdx + 1) : res.dataUrl;
          if (header.includes("image/png")) mimeType = "image/png";
        }
        if (!base64) {
          throw new Error("A extensão retornou screenshot vazio.");
        }
        const width = res.width ?? 1280;
        const height = res.height ?? 720;
        const meta = res.title || res.url ? ` de "${res.title ?? ""}" (${res.url ?? ""})` : "";
        return {
          content: [
            { type: "text" as const, text: `Screenshot capturado${meta} (${width}x${height}).` },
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
    "Executa uma expressão JavaScript no contexto da página (desativado por padrão; exige ativar 'Permitir JS' / allowJsEval nas permissões do Jarvis).",
    {
      tabId: z.number().int().optional(),
      expression: z.string().describe("Expressão ou IIFE JavaScript a executar."),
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
    "chrome_get_console_logs",
    "Retorna logs e erros recentes do console da aba (capturados via Chrome Debugger).",
    {
      tabId: z.number().int().optional(),
      limit: z.number().int().min(1).max(200).optional().default(50),
    },
    async ({ tabId, limit }) => {
      try {
        return jsonContent(await hub.invokeChrome("get_console_logs", { tabId, limit: limit ?? 50 }));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_get_network_requests",
    "Retorna requisições de rede recentes (e erros HTTP) capturadas na aba.",
    {
      tabId: z.number().int().optional(),
      failedOnly: z.boolean().optional().default(false),
      limit: z.number().int().min(1).max(200).optional().default(50),
    },
    async ({ tabId, failedOnly, limit }) => {
      try {
        return jsonContent(
          await hub.invokeChrome("get_network_requests", {
            tabId,
            failedOnly: Boolean(failedOnly),
            limit: limit ?? 50,
          }),
        );
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_list_media",
    "Lista vídeos e streams capturados na aba via Networking (webRequest: .mp4, .webm, .mov, .m3u8 HLS, .mpd) e elementos <video> do DOM, sinalizando se há proteção DRM (EME).",
    {
      tabId: z.number().int().optional().describe("ID da aba. Se omitido, usa a aba alvo atual."),
    },
    async ({ tabId }) => {
      try {
        return jsonContent(await hub.invokeChrome("list_media", { tabId }));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_download_media",
    "Baixa um vídeo direto (.mp4/.webm/.mov via chrome.downloads respeitando HTTPS/HSTS), une vídeo + áudio separados (passando audioUrl via ffmpeg sem perda), ou baixa stream HLS (.m3u8) não criptografado (via ffmpeg para ~/Downloads/jarvis-lite-media). Streams protegidos por DRM ou criptografia são recusados.",
    {
      url: z.string().min(1).describe("URL do vídeo ou manifesto .m3u8 obtido em chrome_list_media."),
      audioUrl: z.string().optional().describe("URL da faixa de áudio separada (ex.: Instagram/Facebook DASH) para unir ao vídeo via ffmpeg."),
      kind: z.enum(["direct", "hls", "dash"]).optional().describe("Tipo de mídia (detectado automaticamente se omitido)."),
      filename: z.string().optional().describe("Nome de arquivo desejado (sem precisar de extensão)."),
      subfolder: z.string().optional().describe("Subpasta dentro da pasta de Downloads do Chrome para downloads diretos."),
      referer: z.string().optional().describe("URL da página de origem (Referer)."),
      outputDir: z.string().optional().describe("Pasta destino local (apenas para HLS/mux ffmpeg; padrão: ~/Downloads/jarvis-lite-media)."),
      tabId: z.number().int().optional().describe("ID da aba de origem opcional."),
    },
    async (params) => {
      try {
        return jsonContent(await mediaService.download(params));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  // Retrocompatible aliases kept from Jarvis v1.1
  server.tool(
    "chrome_diagnostics",
    "Alias retrocompatível: lê logs de console ou requisições de rede recentes da aba do Chrome.",
    {
      tabId: z.number().int().optional(),
      kind: z.enum(["console", "network"]),
      failedOnly: z.boolean().optional(),
      limit: z.number().int().min(1).max(200).optional(),
    },
    async ({ tabId, kind, failedOnly, limit }) => {
      try {
        if (kind === "console") {
          return jsonContent(await hub.invokeChrome("get_console_logs", { tabId, limit: limit ?? 50 }));
        }
        return jsonContent(
          await hub.invokeChrome("get_network_requests", {
            tabId,
            failedOnly: Boolean(failedOnly),
            limit: limit ?? 50,
          }),
        );
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  server.tool(
    "chrome_media",
    "Alias retrocompatível: lista ou baixa mídia (vídeo/áudio/HLS) detectada na aba do Chrome.",
    {
      action: z.enum(["list", "download"]),
      tabId: z.number().int().optional(),
      mediaId: z.string().optional(),
      url: z.string().optional(),
      audioUrl: z.string().optional(),
      filename: z.string().optional(),
      subfolder: z.string().optional(),
      referer: z.string().optional(),
    },
    async ({ action, tabId, url, audioUrl, filename, subfolder, referer }) => {
      try {
        if (action === "list") {
          const listed = await hub.invokeChrome<MediaItem[] | { items?: MediaItem[] }>("list_media", { tabId });
          if (Array.isArray(listed)) {
            return jsonContent({ count: listed.length, items: listed });
          }
          const items = Array.isArray(listed?.items) ? listed.items : [];
          return jsonContent({ ...listed, count: items.length, items });
        }
        if (!url) throw new Error("Informe a URL da mídia para baixar.");
        return jsonContent(await mediaService.download({ url, audioUrl, filename, subfolder, referer, tabId }));
      } catch (e) {
        return errorContent(e);
      }
    },
  );

  return server;
}
