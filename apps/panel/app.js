// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

const API_BASE = window.location.origin;

let state = null;
let toastTimer = null;

function esc(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function showToast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 2800);
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(label || "Copiado!");
  } catch {
    showToast("Não foi possível copiar automaticamente.");
  }
}

async function api(method, pathname, body) {
  const res = await fetch(`${API_BASE}${pathname}`, {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Erro HTTP ${res.status}`);
  }
  return data;
}

function setActiveStep(step) {
  document.querySelectorAll(".step-tab").forEach((btn) => {
    const active = btn.dataset.step === step;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });
  document.querySelectorAll(".panel").forEach((p) => {
    p.classList.toggle("active", p.id === `panel-${step}`);
  });
}

function render(snapshot) {
  state = snapshot;
  const chrome = snapshot.chrome;
  const wa = snapshot.whatsapp;

  // Topbar status chips
  const dotChrome = document.getElementById("dot-chrome");
  const lblChrome = document.getElementById("lbl-chrome");
  const numChrome = document.getElementById("num-chrome");
  dotChrome.className = `dot ${chrome.connected ? (chrome.paused ? "warn" : "ok") : ""}`;
  lblChrome.textContent = chrome.connected
    ? chrome.paused
      ? "Pausado"
      : `${chrome.tabCount} aba(s)`
    : "Aguardando";
  numChrome.textContent = chrome.connected ? "✓" : "2";
  numChrome.classList.toggle("done", chrome.connected);

  const dotWa = document.getElementById("dot-wa");
  const lblWa = document.getElementById("lbl-wa");
  const numWa = document.getElementById("num-wa");
  dotWa.className = `dot ${wa.connected ? "ok" : wa.pairing?.status === "awaiting_qr" ? "warn" : ""}`;
  lblWa.textContent = wa.connected
    ? `${wa.stats?.totalChats ?? 0} chats`
    : wa.pairing?.status === "awaiting_qr"
      ? "Escaneie o QR"
      : "Desconectado";
  numWa.textContent = wa.connected ? "✓" : "1";
  numWa.classList.toggle("done", wa.connected);

  const anyConfigured = (snapshot.mcpClients || []).some((c) => c.configured);
  const numMcp = document.getElementById("num-mcp");
  numMcp.textContent = anyConfigured ? "✓" : "3";
  numMcp.classList.toggle("done", anyConfigured);

  // ---- Step 1: WhatsApp ----
  const waPill = document.getElementById("wa-state-pill");
  if (wa.connected) {
    waPill.textContent = "Conectado";
    waPill.className = "pill pill-emerald";
  } else if (wa.pairing?.status === "awaiting_qr" || wa.pairing?.status === "awaiting_phone_code") {
    waPill.textContent = "Aguardando celular";
    waPill.className = "pill pill-amber";
  } else if (wa.running) {
    waPill.textContent = "Pronto para conectar";
    waPill.className = "pill";
  } else {
    waPill.textContent = "Offline";
    waPill.className = "pill";
  }

  document.getElementById("wa-unpaired-view").classList.toggle("hidden", wa.connected);
  document.getElementById("wa-connected-view").classList.toggle("hidden", !wa.connected);

  if (wa.connected) {
    const who = wa.pairing?.pushName || wa.pairing?.jid || "WhatsApp conectado";
    document.getElementById("wa-account-name").textContent = `Conectado: ${who}`;
    document.getElementById("wa-stats-line").textContent =
      `${wa.stats?.totalChats ?? 0} conversas · ${wa.stats?.totalMessages ?? 0} mensagens locais`;
  } else {
    const qrSvgEl = document.getElementById("wa-qr-svg");
    const qrPlaceholder = document.getElementById("wa-qr-placeholder");
    if (wa.pairing?.qrSvg) {
      qrSvgEl.innerHTML = wa.pairing.qrSvg;
      qrSvgEl.classList.remove("hidden");
      qrPlaceholder.classList.add("hidden");
    } else {
      qrSvgEl.classList.add("hidden");
      qrPlaceholder.classList.remove("hidden");
    }

    const codeBox = document.getElementById("wa-phone-code-box");
    if (wa.pairing?.phonePairingCode) {
      document.getElementById("wa-phone-code").textContent = wa.pairing.phonePairingCode;
      codeBox.classList.remove("hidden");
    } else {
      codeBox.classList.add("hidden");
    }
  }

  // Allow send toggle
  const toggleSend = document.getElementById("toggle-allow-send");
  toggleSend.checked = Boolean(wa.allowSend);
  document.getElementById("allow-send-desc").textContent = wa.allowSend
    ? "Ativado (leitura + envio direto): a IA pode ler conversas e enviar mensagens pelo WhatsApp via MCP."
    : "Desativado (somente leitura): a IA pode listar conversas, ler e buscar mensagens, mas não pode enviar nada.";

  // Recent chats preview
  const chatsWrap = document.getElementById("wa-chats-wrap");
  const chatsList = document.getElementById("wa-chats-list");
  const chats = snapshot.recentChats || [];
  chatsWrap.classList.toggle("hidden", chats.length === 0);
  if (chats.length > 0) {
    chatsList.innerHTML = chats
      .slice(0, 8)
      .map(
        (c) => `<div class="list-row">
          <div class="list-main">
            <div class="list-title">${esc(c.chatName || c.chatJid)}</div>
            <div class="list-sub">${esc(c.lastMessageText || "(sem prévia)")}</div>
          </div>
          <div class="list-right">
            ${c.unreadCount > 0 ? `<span class="pill pill-emerald">${c.unreadCount} nova(s)</span>` : ""}
            <span class="pill">${c.isGroup ? "Grupo" : "Direta"}</span>
          </div>
        </div>`,
      )
      .join("");
  }

  // ---- Step 2: Chrome ----
  const chromePill = document.getElementById("chrome-state-pill");
  chromePill.textContent = chrome.connected ? (chrome.paused ? "Pausado" : "Conectado") : "Aguardando";
  chromePill.className = `pill ${chrome.connected ? (chrome.paused ? "pill-amber" : "pill-emerald") : ""}`;

  document.getElementById("input-ext-dir").value = snapshot.extensionDir;
  document.getElementById("btn-chrome-pause").textContent = chrome.paused ? "Retomar controle" : "Pausar controle";

  const tabsWrap = document.getElementById("chrome-tabs-wrap");
  const tabsList = document.getElementById("chrome-tabs-list");
  document.getElementById("chrome-tabs-count").textContent = String(chrome.tabs.length);
  tabsWrap.classList.toggle("hidden", chrome.tabs.length === 0);
  if (chrome.tabs.length > 0) {
    tabsList.innerHTML = chrome.tabs
      .slice(0, 10)
      .map(
        (t) => `<div class="list-row">
          <div class="list-main">
            <div class="list-title">${t.active ? "● " : ""}${esc(t.title || "(sem título)")}</div>
            <div class="list-sub mono">${esc(t.url)}</div>
          </div>
        </div>`,
      )
      .join("");
  }

  if (document.activeElement !== document.getElementById("chrome-denylist")) {
    document.getElementById("chrome-denylist").value = (chrome.permissions?.denylist || []).join("\n");
  }
  document.getElementById("chrome-allow-js").checked = Boolean(chrome.permissions?.allowJsEval ?? true);

  // ---- Step 3: MCP Universal ----
  document.getElementById("mcp-url-input").value = snapshot.mcpUrl;

  const httpSnippet = JSON.stringify(
    {
      mcpServers: {
        "jarvis-lite": {
          serverUrl: snapshot.mcpUrl,
        },
      },
    },
    null,
    2,
  );
  const stdioSnippet = JSON.stringify(
    {
      mcpServers: {
        "jarvis-lite": {
          command: snapshot.stdioCommand,
          args: snapshot.stdioArgs,
        },
      },
    },
    null,
    2,
  );
  document.getElementById("code-json-http").textContent = httpSnippet;
  document.getElementById("code-json-stdio").textContent = stdioSnippet;

  const clientsList = document.getElementById("mcp-clients-list");
  clientsList.innerHTML = (snapshot.mcpClients || [])
    .map(
      (c) => `<div class="list-row">
        <div class="list-main">
          <div class="list-title">${esc(c.name)}</div>
          <div class="list-sub mono">${esc(c.configPath)}</div>
        </div>
        <div class="list-right">
          ${c.configured ? `<span class="pill pill-emerald">Configurado ✓</span>` : c.detected ? `<span class="pill">Detectado</span>` : ""}
          <button class="btn-ghost-sm" data-configure-client="${esc(c.id)}" type="button">
            ${c.configured ? "Reconfigurar" : "Configurar agora"}
          </button>
        </div>
      </div>`,
    )
    .join("");
}

async function refresh() {
  try {
    const snap = await api("GET", "/api/status");
    render(snap);
  } catch {
    // ignore transient startup poll
  }
}

function connectWs() {
  const wsUrl = API_BASE.replace(/^http/, "ws") + "/ws/panel";
  const ws = new WebSocket(wsUrl);
  ws.onmessage = () => {
    void refresh();
  };
  ws.onclose = () => setTimeout(connectWs, 2500);
}

// Navigation
document.querySelectorAll(".step-tab").forEach((btn) => {
  btn.addEventListener("click", () => setActiveStep(btn.dataset.step));
});
document.querySelectorAll("[data-step-jump]").forEach((btn) => {
  btn.addEventListener("click", () => setActiveStep(btn.dataset.stepJump));
});

// WhatsApp mode switch
document.querySelectorAll(".mode-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const mode = btn.dataset.waMode;
    document.querySelectorAll(".mode-btn").forEach((b) => b.classList.toggle("active", b === btn));
    document.getElementById("wa-mode-qr").classList.toggle("active", mode === "qr");
    document.getElementById("wa-mode-phone").classList.toggle("active", mode === "phone");
  });
});

// WhatsApp actions
document.getElementById("btn-wa-qr").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = "Gerando QR...";
  try {
    await api("POST", "/api/whatsapp/qr", {});
    await refresh();
    showToast("QR Code pronto! Escaneie pelo WhatsApp do celular.");
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "Gerar QR Code";
  }
});

document.getElementById("btn-wa-phone").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  const phone = document.getElementById("input-wa-phone").value.trim();
  if (!phone) {
    showToast("Digite seu número com DDI + DDD (ex.: 5511999998888).");
    return;
  }
  btn.disabled = true;
  btn.textContent = "Gerando...";
  try {
    await api("POST", "/api/whatsapp/phone-code", { phoneNumber: phone });
    await refresh();
    showToast("Código gerado! Digite no WhatsApp do seu celular.");
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "Gerar código";
  }
});

document.getElementById("btn-wa-logout").addEventListener("click", async () => {
  try {
    await api("POST", "/api/whatsapp/logout", {});
    await refresh();
    showToast("WhatsApp desconectado.");
  } catch (err) {
    showToast(err.message);
  }
});

document.getElementById("toggle-allow-send").addEventListener("change", async (e) => {
  const allowSend = e.currentTarget.checked;
  try {
    await api("PUT", "/api/whatsapp/allow-send", { allowSend });
    await refresh();
    showToast(allowSend ? "Envio pelo MCP liberado." : "Modo somente leitura ativado.");
  } catch (err) {
    showToast(err.message);
    await refresh();
  }
});

document.getElementById("btn-wa-refresh-chats").addEventListener("click", () => {
  void refresh().then(() => showToast("Conversas atualizadas."));
});

// Chrome actions
document.getElementById("btn-copy-ext-dir").addEventListener("click", () => {
  void copyText(document.getElementById("input-ext-dir").value, "Caminho da extensão copiado!");
});
document.getElementById("btn-reveal-ext").addEventListener("click", async () => {
  await api("POST", "/api/chrome/reveal-extension", {});
  showToast("Pasta da extensão aberta.");
});
document.getElementById("btn-open-chrome-ext").addEventListener("click", async () => {
  await api("POST", "/api/chrome/open-extensions", {});
  showToast("Abrindo chrome://extensions no Google Chrome...");
});
document.getElementById("btn-chrome-pause").addEventListener("click", async () => {
  await api("POST", "/api/pause", { paused: !state?.chrome?.paused });
  await refresh();
});
document.getElementById("btn-save-chrome-perms").addEventListener("click", async () => {
  const denylist = document
    .getElementById("chrome-denylist")
    .value.split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  const allowJsEval = document.getElementById("chrome-allow-js").checked;
  await api("PUT", "/api/permissions", { denylist, allowJsEval });
  await refresh();
  showToast("Regras de segurança do Chrome salvas.");
});

// MCP actions
document.getElementById("btn-copy-mcp-url").addEventListener("click", () => {
  void copyText(document.getElementById("mcp-url-input").value, "URL MCP copiada!");
});
document.getElementById("btn-copy-json-http").addEventListener("click", () => {
  void copyText(document.getElementById("code-json-http").textContent, "JSON HTTP copiado!");
});
document.getElementById("btn-copy-json-stdio").addEventListener("click", () => {
  void copyText(document.getElementById("code-json-stdio").textContent, "JSON stdio copiado!");
});

document.getElementById("mcp-clients-list").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-configure-client]");
  if (!btn) return;
  const clientId = btn.dataset.configureClient;
  btn.disabled = true;
  try {
    const res = await api("POST", "/api/mcp/configure", { clientId });
    await refresh();
    showToast(res.message || "Configurado!");
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
});

document.querySelectorAll("[data-copy-prompt]").forEach((btn) => {
  btn.addEventListener("click", () => {
    void copyText(btn.dataset.copyPrompt, "Prompt copiado! Cole na sua IA.");
  });
});

// Boot
void refresh();
connectWs();
setInterval(refresh, 8000);
