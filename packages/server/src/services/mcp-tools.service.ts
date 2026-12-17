// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { JARVIS_LITE_VERSION, type PageSnapshot, type TabInfo } from "@jarvis-lite/shared";
import type { ChromeHubService } from "./chrome-hub.service.js";
import { MediaDownloadService } from "./media-download.service.js";
import type { WhatsAppSupervisorService } from "./whatsapp-supervisor.service.js";

function okJson(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errText(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text" as const, text: `Erro: ${message}` }],
  };
}

function formatSnapshotForAgent(snap: PageSnapshot): string {
  const lines: string[] = [
    `# ${snap.title || "(sem título)"}`,
    `URL: ${snap.url}`,
    `Tab ID: ${snap.tabId} | Viewport: ${snap.viewport.width}x${snap.viewport.height} | Scroll: ${snap.viewport.scrollY}/${snap.viewport.scrollHeight}`,
    "",
    `## Elementos Interativos (${snap.elements.length})`,
  ];

  for (const el of snap.elements) {
    const attrs: string[] = [el.tag];
    if (el.role) attrs.push(`role=${el.role}`);
    if (el.type) attrs.push(`type=${el.type}`);
    if (el.name) attrs.push(`name="${el.name}"`);
    if (el.placeholder) attrs.push(`placeholder="${el.placeholder}"`);
    if (el.value) attrs.push(`value="${el.value.slice(0, 80)}"`);
    if (el.href) attrs.push(`href="${el.href.slice(0, 120)}"`);
    if (el.disabled) attrs.push("disabled");
    if (el.checked) attrs.push("checked");

    const label = el.ariaLabel || el.text || "(sem texto)";
    lines.push(
      `[${el.ref}] <${attrs.join(" ")}> "${label.replace(/\s+/g, " ").trim().slice(0, 120)}" @(${Math.round(el.rect.x)},${Math.round(el.rect.y)})`,
    );
  }

  lines.push("", "## Conteúdo Visível da Página", snap.text.slice(0, 12_000));
  return lines.join("\n");
}

export function createJarvisLiteMcpServer(
  hub: ChromeHubService,
  whatsapp: WhatsAppSupervisorService,
  mediaService?: MediaDownloadService,
): McpServer {
  const media = mediaService ?? new MediaDownloadService(hub);
  const server = new McpServer({
    name: "jarvis-lite",
    version: JARVIS_LITE_VERSION,
  });

  // ============================================================
  // WHATSAPP TOOLS (6) — Leitura + Envio controlado por toggle
  // ============================================================

  server.tool(
    "whatsapp_status",
    "Retorna o status da conexão local do WhatsApp no Jarvis Lite, conta pareada, total de conversas/mensagens sincronizadas e se o envio pelo MCP está liberado.",
    {},
    async () => {
      try {
        const snap = await whatsapp.refreshStatus();
        return okJson(snap);
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "whatsapp_list_chats",
    "Lista conversas recentes do WhatsApp sincronizadas localmente (diretas e grupos). Permite filtrar por nome/número, apenas grupos, apenas diretas ou apenas não lidas.",
    {
      query: z.string().optional().describe("Filtro opcional por nome da conversa, número ou última mensagem."),
      includeArchived: z.boolean().optional().default(false).describe("Incluir conversas arquivadas."),
      groupsOnly: z.boolean().optional().default(false).describe("Listar apenas grupos."),
      directOnly: z.boolean().optional().default(false).describe("Listar apenas conversas individuais."),
      unreadOnly: z.boolean().optional().default(false).describe("Listar apenas conversas com mensagens não lidas."),
      limit: z.number().int().min(1).max(300).optional().default(50).describe("Máximo de conversas (padrão: 50)."),
    },
    async (params) => {
      try {
        const chats = await whatsapp.listChats(params);
        return okJson({ count: chats.length, chats });
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "whatsapp_get_messages",
    "Lê mensagens recentes do WhatsApp. Aceita 'chatJid' exato OU 'chat' com nome/telefone (busca automática inteligente). Se ambos forem omitidos, retorna as mensagens mais recentes de todas as conversas.",
    {
      chatJid: z.string().optional().describe("JID exato da conversa (ex.: 5511999998888@s.whatsapp.net ou 120363...@g.us)."),
      chat: z.string().optional().describe("Nome do contato/grupo ou telefone (ex.: 'Maria' ou '5511999998888')."),
      kind: z.string().optional().describe("Filtrar por tipo: text, audio, ptt_voice_note, image, video, document."),
      fromMe: z.boolean().optional().describe("Se true, apenas mensagens enviadas por você; se false, apenas recebidas."),
      limit: z.number().int().min(1).max(300).optional().default(50).describe("Quantidade de mensagens (padrão: 50)."),
      offset: z.number().int().min(0).optional().default(0).describe("Deslocamento para paginação."),
    },
    async (params) => {
      try {
        const res = await whatsapp.getMessages(params);
        return okJson(res);
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "whatsapp_search_messages",
    "Busca textual em todas as mensagens do WhatsApp sincronizadas localmente (ou dentro de uma conversa específica).",
    {
      query: z.string().min(1).describe("Palavra ou trecho para pesquisar nas mensagens."),
      chatJid: z.string().optional().describe("Opcional: restringir busca a um chatJid específico."),
      chat: z.string().optional().describe("Opcional: restringir busca pelo nome do contato ou grupo."),
      limit: z.number().int().min(1).max(300).optional().default(50),
      offset: z.number().int().min(0).optional().default(0),
    },
    async (params) => {
      try {
        const res = await whatsapp.searchMessages(params);
        return okJson(res);
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "whatsapp_list_contacts",
    "Lista contatos e grupos sincronizados do WhatsApp para encontrar JIDs e números rapidamente.",
    {
      query: z.string().optional().describe("Filtrar por nome ou telefone."),
      limit: z.number().int().min(1).max(300).optional().default(100),
    },
    async (params) => {
      try {
        const contacts = await whatsapp.listContacts(params);
        return okJson({ count: contacts.length, contacts });
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "whatsapp_send_message",
    "Envia uma mensagem de texto pelo WhatsApp local. Requer que a chave 'Permitir envio pelo MCP' esteja ativada no painel do Jarvis Lite.",
    {
      chatJid: z.string().optional().describe("JID da conversa ou grupo (ex.: 5511999998888@s.whatsapp.net)."),
      chat: z.string().optional().describe("Nome do contato ou grupo para envio."),
      phone: z.string().optional().describe("Telefone com DDI+DDD (ex.: 5511999998888)."),
      text: z.string().min(1).describe("Texto da mensagem a enviar."),
      replyToMessageId: z.string().optional().describe("ID opcional da mensagem sendo respondida."),
    },
    async (params) => {
      try {
        const res = await whatsapp.sendMessage(params);
        return okJson(res);
      } catch (err) {
        return errText(err);
      }
    },
  );

  // ============================================================
  // CHROME TOOLS (24) — Navegador real (logins, cookies, abas)
  // ============================================================

  server.tool(
    "chrome_list_tabs",
    "Lista todas as abas abertas no Google Chrome real do usuário (com seus logins, cookies e sessões ativas).",
    {},
    async () => {
      try {
        const tabs = await hub.invokeChrome<TabInfo[]>("list_tabs");
        return okJson(tabs);
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "chrome_get_active_tab",
    "Retorna informações da aba ativa atual do Google Chrome do usuário.",
    {},
    async () => {
      try {
        return okJson(await hub.invokeChrome<TabInfo>("get_active_tab"));
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "chrome_new_tab",
    "Abre uma nova aba no Google Chrome em segundo plano por padrão (sem roubar o foco).",
    {
      url: z.string().url().optional().describe("URL para abrir."),
      active: z.boolean().optional().default(false),
    },
    async ({ url, active }) => {
      try {
        return okJson(await hub.invokeChrome<TabInfo>("new_tab", { url, active }));
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "chrome_close_tab",
    "Fecha uma aba específica do Google Chrome pelo tabId.",
    { tabId: z.number().int() },
    async ({ tabId }) => {
      try {
        return okJson(await hub.invokeChrome("close_tab", { tabId }));
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "chrome_switch_tab",
    "Ativa uma aba específica do Google Chrome.",
    {
      tabId: z.number().int(),
      focusWindow: z.boolean().optional().default(false),
    },
    async (params) => {
      try {
        return okJson(await hub.invokeChrome("switch_tab", params));
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "chrome_navigate",
    "Navega uma aba (ou a aba ativa) para uma URL e aguarda o carregamento.",
    {
      url: z.string().url(),
      tabId: z.number().int().optional(),
    },
    async (params) => {
      try {
        return okJson(await hub.invokeChrome("navigate", params));
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "chrome_go_back",
    "Volta uma página no histórico da aba.",
    { tabId: z.number().int().optional() },
    async (params) => {
      try {
        return okJson(await hub.invokeChrome("go_back", params));
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "chrome_go_forward",
    "Avança uma página no histórico da aba.",
    { tabId: z.number().int().optional() },
    async (params) => {
      try {
        return okJson(await hub.invokeChrome("go_forward", params));
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "chrome_reload",
    "Recarrega a aba atual ou informada.",
    {
      tabId: z.number().int().optional(),
      bypassCache: z.boolean().optional().default(false),
    },
    async (params) => {
      try {
        return okJson(await hub.invokeChrome("reload", params));
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "chrome_read_page",
    "Lê o conteúdo visível e lista todos os elementos interativos da página com referências [ref_1], [ref_2]... para clicar ou digitar com precisão.",
    {
      tabId: z.number().int().optional(),
      maxElements: z.number().int().min(10).max(400).optional().default(180),
      includeText: z.boolean().optional().default(true),
    },
    async (params) => {
      try {
        const snap = await hub.invokeChrome<PageSnapshot>("read_page", params);
        return { content: [{ type: "text" as const, text: formatSnapshotForAgent(snap) }] };
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "chrome_click",
    "Clica em um elemento usando ref (obtido no chrome_read_page), seletor CSS ou coordenadas (x, y).",
    {
      tabId: z.number().int().optional(),
      ref: z.string().optional(),
      selector: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      doubleClick: z.boolean().optional().default(false),
    },
    async (params) => {
      try {
        return okJson(await hub.invokeChrome("click", params));
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "chrome_type",
    "Foca um campo de texto (por ref ou selector) e digita o texto informado.",
    {
      tabId: z.number().int().optional(),
      ref: z.string().optional(),
      selector: z.string().optional(),
      text: z.string(),
      clearFirst: z.boolean().optional().default(false),
      pressEnter: z.boolean().optional().default(false),
    },
    async (params) => {
      try {
        return okJson(await hub.invokeChrome("type", params));
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "chrome_press_key",
    "Pressiona uma tecla ou atalho (ex.: Enter, Escape, Tab, ArrowDown, Backspace).",
    {
      tabId: z.number().int().optional(),
      key: z.string(),
    },
    async (params) => {
      try {
        return okJson(await hub.invokeChrome("press_key", params));
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "chrome_hover",
    "Move o cursor sobre um elemento (por ref, selector ou x/y).",
    {
      tabId: z.number().int().optional(),
      ref: z.string().optional(),
      selector: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
    },
    async (params) => {
      try {
        return okJson(await hub.invokeChrome("hover", params));
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "chrome_scroll",
    "Rola a página ou centraliza um elemento (toRef).",
    {
      tabId: z.number().int().optional(),
      direction: z.enum(["up", "down", "left", "right"]).optional().default("down"),
      amount: z.number().int().min(50).max(5000).optional().default(600),
      toRef: z.string().optional(),
    },
    async (params) => {
      try {
        return okJson(await hub.invokeChrome("scroll", params));
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "chrome_select_option",
    "Seleciona uma opção em um <select> por valor ou texto visível.",
    {
      tabId: z.number().int().optional(),
      ref: z.string().optional(),
      selector: z.string().optional(),
      value: z.string(),
    },
    async (params) => {
      try {
        return okJson(await hub.invokeChrome("select_option", params));
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "chrome_upload_file",
    "Anexa arquivos locais do disco diretamente em um <input type='file'> via CDP.",
    {
      tabId: z.number().int().optional(),
      ref: z.string().optional(),
      selector: z.string().optional(),
      files: z.array(z.string().min(1)).min(1),
    },
    async ({ tabId, ref, selector, files }) => {
      try {
        const resolvedFiles: string[] = [];
        for (const rawPath of files) {
          const absPath = path.resolve(rawPath);
          if (!fs.existsSync(absPath)) throw new Error(`Arquivo não encontrado: ${absPath}`);
          resolvedFiles.push(absPath);
        }
        return okJson(
          await hub.invokeChrome("upload_file", {
            tabId,
            ref,
            selector: selector || (!ref ? "input[type='file']" : undefined),
            files: resolvedFiles,
          }),
        );
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "chrome_wait_for",
    "Aguarda um texto, seletor CSS ou tempo fixo em ms na página.",
    {
      tabId: z.number().int().optional(),
      text: z.string().optional(),
      selector: z.string().optional(),
      ms: z.number().int().min(100).max(15000).optional(),
      timeoutMs: z.number().int().min(500).max(20000).optional().default(8000),
    },
    async (params) => {
      try {
        return okJson(await hub.invokeChrome("wait_for", params, (params.timeoutMs ?? 8000) + 5000));
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "chrome_screenshot",
    "Captura um screenshot da aba no Chrome e retorna a imagem real para a IA.",
    {
      tabId: z.number().int().optional(),
      format: z.enum(["jpeg", "png"]).optional().default("jpeg"),
      quality: z.number().int().min(20).max(100).optional().default(75),
    },
    async ({ tabId, format, quality }) => {
      try {
        const res = await hub.invokeChrome<{ dataBase64: string; mimeType: string; url: string; title: string }>(
          "screenshot",
          { tabId, format, quality },
        );
        return {
          content: [
            { type: "text" as const, text: `Screenshot de "${res.title}" (${res.url})` },
            { type: "image" as const, data: res.dataBase64, mimeType: res.mimeType },
          ],
        };
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "chrome_get_console_logs",
    "Retorna logs e erros recentes do console da aba.",
    {
      tabId: z.number().int().optional(),
      limit: z.number().int().min(1).max(200).optional().default(50),
    },
    async (params) => {
      try {
        return okJson(await hub.invokeChrome("get_console_logs", params));
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "chrome_get_network_requests",
    "Retorna requisições de rede recentes e erros HTTP da aba.",
    {
      tabId: z.number().int().optional(),
      failedOnly: z.boolean().optional().default(false),
      limit: z.number().int().min(1).max(200).optional().default(50),
    },
    async (params) => {
      try {
        return okJson(await hub.invokeChrome("get_network_requests", params));
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "chrome_evaluate_js",
    "Executa uma expressão JavaScript na página (requer allowJsEval ativo).",
    {
      tabId: z.number().int().optional(),
      expression: z.string(),
    },
    async (params) => {
      try {
        return okJson(await hub.invokeChrome("evaluate_js", params));
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "chrome_list_media",
    "Lista vídeos e streams capturados na aba via rede e DOM.",
    { tabId: z.number().int().optional() },
    async ({ tabId }) => {
      try {
        return okJson(await hub.invokeChrome("list_media", { tabId }));
      } catch (err) {
        return errText(err);
      }
    },
  );

  server.tool(
    "chrome_download_media",
    "Baixa um vídeo direto ou stream HLS sem DRM detectado em chrome_list_media.",
    {
      url: z.string().url(),
      audioUrl: z.string().url().optional(),
      kind: z.enum(["direct", "hls", "dash"]).optional(),
      filename: z.string().optional(),
      referer: z.string().optional(),
      outputDir: z.string().optional(),
    },
    async (params) => {
      try {
        return okJson(await media.download(params));
      } catch (err) {
        return errText(err);
      }
    },
  );

  return server;
}
