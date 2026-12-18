// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

let snapshot = null;
let ws = null;

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function invokeTauri(cmd, args = {}) {
  const inv = window.__TAURI__?.core?.invoke;
  if (inv) return inv(cmd, args).catch(() => null);
  return Promise.resolve(null);
}

async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.body && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(path, { ...opts, headers, credentials: "same-origin" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function setActiveStep(step) {
  document.querySelectorAll(".step-tab").forEach((b) => {
    const active = b.dataset.step === step;
    b.classList.toggle("active", active);
    b.setAttribute("aria-selected", active ? "true" : "false");
  });
  document.querySelectorAll(".panel").forEach((p) => {
    p.classList.toggle("active", p.id === `panel-${step}`);
  });
}

function formatBytes(bytes) {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatMs(ms) {
  const s = Math.floor((ms || 0) / 1000);
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

function renderTopStatus() {
  if (!snapshot) return;
  const d = snapshot.desktop;
  const perms = d?.permissions;
  const pcReady =
    d?.serviceOnline &&
    (perms?.platform === "win32" ||
      (perms?.accessibility === "granted" && perms?.screenRecording === "granted"));

  const dotPc = document.getElementById("dot-pc");
  const lblPc = document.getElementById("lbl-pc");
  dotPc.className = `dot ${pcReady ? "ok" : d?.serviceOnline ? "warn" : ""}`;
  lblPc.textContent = pcReady ? "Pronto" : d?.serviceOnline ? "Permissões" : "Offline";

  const chOk = Boolean(snapshot.chrome?.connected);
  document.getElementById("dot-chrome").className = `dot ${chOk ? "ok" : ""}`;
  document.getElementById("lbl-chrome").textContent = chOk ? `${snapshot.chrome.tabCount} abas` : "Aguardando";

  const waOk = Boolean(snapshot.whatsapp?.connected);
  document.getElementById("dot-wa").className = `dot ${waOk ? "ok" : ""}`;
  document.getElementById("lbl-wa").textContent = waOk ? "Conectado" : "Desconectado";

  document.querySelector('[data-step="pc"]')?.classList.toggle("done", Boolean(pcReady));
  document.querySelector('[data-step="chrome"]')?.classList.toggle("done", chOk);
  document.querySelector('[data-step="whatsapp"]')?.classList.toggle("done", waOk);
  document.querySelector('[data-step="mcp"]')?.classList.toggle("done", (snapshot.connectedMcpClients?.length || 0) > 0);
}

function renderPcSection() {
  if (!snapshot?.desktop) return;
  const d = snapshot.desktop;
  const p = d.permissions;
  const pill = document.getElementById("pc-state-pill");
  const isMac = p.platform === "darwin";
  const allOk = d.serviceOnline && (!isMac || (p.accessibility === "granted" && p.screenRecording === "granted"));
  pill.textContent = allOk ? "Pronto ✓" : d.serviceOnline ? "Faltam permissões" : "Serviço offline";
  pill.className = `pill ${allOk ? "pill-emerald" : "pill-amber"}`;

  document.getElementById("translocation-banner").classList.toggle("hidden", !p.isTranslocated);

  const appBanner = document.getElementById("approval-banner");
  if (d.pendingApproval && d.pendingApproval.status === "pending") {
    appBanner.classList.remove("hidden");
    document.getElementById("approval-banner-text").textContent =
      `${d.pendingApproval.appName} — ${d.pendingApproval.actionSummary}`;
  } else {
    appBanner.classList.add("hidden");
  }

  const toggleEl = document.getElementById("toggle-desktop-control");
  toggleEl.checked = snapshot.chrome?.permissions?.allowDesktopControl !== false;

  const list = document.getElementById("pc-permissions-list");
  if (isMac) {
    const axOk = p.accessibility === "granted";
    const srOk = p.screenRecording === "granted";
    list.innerHTML = `
      <div class="list-row">
        <div class="row-meta">
          <div class="row-title">Acessibilidade (macOS) <span class="pill ${axOk ? "pill-emerald" : "pill-amber"}">${axOk ? "Liberado ✓" : "Pendente"}</span></div>
          <div class="row-sub">Permite clicar, digitar e ler menus em segundo plano sem roubar seu mouse.</div>
        </div>
        <div class="inline-actions">
          ${axOk ? "" : `<button class="btn-primary btn-sm" data-open-perm="accessibility" type="button">Liberar (Arrastar ícone)</button>`}
          <button class="btn-ghost btn-sm" data-reset-perm="accessibility" type="button">Resetar</button>
        </div>
      </div>
      <div class="list-row">
        <div class="row-meta">
          <div class="row-title">Gravação de Tela (macOS) <span class="pill ${srOk ? "pill-emerald" : "pill-amber"}">${srOk ? "Liberado ✓" : "Pendente"}</span></div>
          <div class="row-sub">Usada para Mini-TV PiP, OCR local (${esc(p.ocrEngine)}) e gravação compactada de revisão.</div>
        </div>
        <div class="inline-actions">
          ${srOk ? "" : `<button class="btn-ghost btn-sm" data-open-perm="screen_recording" type="button">Liberar (Arrastar ícone)</button>`}
          <button class="btn-ghost btn-sm" data-reset-perm="screen_recording" type="button">Resetar</button>
        </div>
      </div>`;
  } else {
    list.innerHTML = `
      <div class="list-row">
        <div class="row-meta">
          <div class="row-title">Controle Off-Focus Windows <span class="pill pill-emerald">Pronto out-of-the-box ✓</span></div>
          <div class="row-sub">Motor: ${esc(p.captureBackend)} · OCR: ${esc(p.ocrEngine)} · Sem permissões extras necessárias.</div>
        </div>
        <span class="pill pill-mint">PerMonitorV2</span>
      </div>`;
  }
}

function renderMcpSection() {
  if (!snapshot) return;
  const liveCount = snapshot.connectedMcpClients?.length || 0;
  const pill = document.getElementById("mcp-live-pill");
  pill.textContent = liveCount > 0 ? `${liveCount} IA conectada ao vivo ✓` : "Aguardando conexão da IA";
  pill.className = `pill ${liveCount > 0 ? "pill-emerald" : ""}`;

  document.getElementById("setup-prompt-pre").textContent = snapshot.setupPrompt || "";
  document.getElementById("input-mcp-url").value = snapshot.mcpUrl || "";
  document.getElementById("stdio-snippet").textContent = JSON.stringify(
    {
      mcpServers: {
        jarvis: {
          command: snapshot.stdioCommand,
          args: snapshot.stdioArgs,
        },
      },
    },
    null,
    2,
  );

  const list = document.getElementById("mcp-clients-list");
  list.innerHTML = (snapshot.mcpClients || [])
    .map((c) => {
      const badge = c.liveConnected
        ? `<span class="pill pill-emerald">Conectado ao vivo ✓</span>`
        : c.configured
          ? `<span class="pill pill-amber">Configurado · reinicie o app</span>`
          : c.detected
            ? `<span class="pill">Detectado</span>`
            : `<span class="pill">Não detectado</span>`;
      return `
        <div class="list-row">
          <div class="row-meta">
            <div class="row-title">${esc(c.name)} ${badge}</div>
            <div class="row-sub mono">${esc(c.configPath)}${c.note ? ` · ${esc(c.note)}` : ""}</div>
          </div>
          <button class="btn-ghost btn-sm" data-configure-mcp="${esc(c.id)}" type="button">${c.configured ? "Reconfigurar" : "Configurar 1-clique"}</button>
        </div>`;
    })
    .join("");
}

function renderChromeSection() {
  if (!snapshot) return;
  const ch = snapshot.chrome;
  const pill = document.getElementById("chrome-state-pill");
  pill.textContent = ch.connected ? `Conectado (${ch.tabCount} abas) ✓` : "Aguardando extensão";
  pill.className = `pill ${ch.connected ? "pill-emerald" : "pill-amber"}`;

  document.getElementById("ext-dir-label").textContent = snapshot.extensionDir || "";
  document.getElementById("check-allow-js").checked = Boolean(ch.permissions?.allowJsEval);
  document.getElementById("ta-denylist").value = (ch.permissions?.denylist || []).join("\n");

  const bList = document.getElementById("bridges-list");
  bList.innerHTML = (snapshot.harnessBridges || [])
    .map(
      (b) => `
      <div class="list-row">
        <div class="row-meta">
          <div class="row-title">${esc(b.name)} <span class="pill ${b.available ? "pill-emerald" : ""}">${b.kind === "custom" ? "Custom" : b.available ? "Pronto ✓" : "CLI ausente"}</span></div>
          <div class="row-sub">${esc(b.description)}</div>
        </div>
        <span class="pill mono">${esc(b.id)}</span>
      </div>`,
    )
    .join("");
}

function renderWhatsAppSection() {
  if (!snapshot?.whatsapp) return;
  const wa = snapshot.whatsapp;
  const pill = document.getElementById("wa-state-pill");
  pill.textContent = wa.connected ? "Conectado ✓" : wa.pairing?.status || "Desconectado";
  pill.className = `pill ${wa.connected ? "pill-emerald" : ""}`;

  document.getElementById("wa-unpaired-view").classList.toggle("hidden", wa.connected);
  document.getElementById("wa-paired-view").classList.toggle("hidden", !wa.connected);

  if (wa.connected) {
    document.getElementById("wa-identity").textContent = `${wa.pairing?.pushName || "WhatsApp"} (${wa.pairing?.jid || ""})`;
    document.getElementById("wa-stats").textContent =
      `${wa.stats?.totalChats || 0} conversas · ${wa.stats?.totalMessages || 0} mensagens sincronizadas`;
    document.getElementById("toggle-wa-send").checked = Boolean(wa.allowSend);
    const chatsEl = document.getElementById("wa-chats-list");
    chatsEl.innerHTML = (snapshot.recentChats || [])
      .slice(0, 8)
      .map(
        (c) => `
        <div class="list-row">
          <div class="row-meta">
            <div class="row-title">${esc(c.chatName || c.phone || c.chatJid)}</div>
            <div class="row-sub">${esc((c.lastMessageText || "").slice(0, 90))}</div>
          </div>
          <span class="pill mono">${c.unreadCount ? `${c.unreadCount} novas` : "lida"}</span>
        </div>`,
      )
      .join("");
  } else if (wa.pairing?.qrSvg) {
    document.getElementById("wa-qr-placeholder").classList.add("hidden");
    const svgBox = document.getElementById("wa-qr-svg");
    svgBox.classList.remove("hidden");
    svgBox.innerHTML = wa.pairing.qrSvg;
  } else if (wa.pairing?.phonePairingCode) {
    document.getElementById("wa-phone-code-box").classList.remove("hidden");
    document.getElementById("wa-phone-code").textContent = wa.pairing.phonePairingCode;
  }
}

function renderRecordingsSection() {
  if (!snapshot?.recordings) return;
  const rec = snapshot.recordings;
  const pill = document.getElementById("rec-ffmpeg-pill");
  pill.textContent = rec.ffmpegAvailable ? "FFmpeg ativo (H.264 compacto) ✓" : "Modo timeline (sem FFmpeg)";
  pill.className = `pill ${rec.ffmpegAvailable ? "pill-emerald" : "pill-amber"}`;

  document.getElementById("toggle-rec-enabled").checked = Boolean(rec.config?.enabled);
  document.getElementById("rec-quota-label").textContent =
    `Espaço usado: ${formatBytes(rec.totalBytes)} / ${rec.config?.maxTotalMb || 500} MB · retenção ${rec.config?.retentionDays || 14} dias`;

  const list = document.getElementById("rec-sessions-list");
  if (!rec.sessions || rec.sessions.length === 0) {
    list.innerHTML = `<div class="list-row"><span class="desc-sm">Nenhuma sessão gravada ainda. Assim que o Jarvis agir no PC ou Chrome, ela aparecerá aqui para revisão.</span></div>`;
    return;
  }
  list.innerHTML = rec.sessions
    .map(
      (s) => `
      <div class="list-row">
        <div class="row-meta">
          <div class="row-title">${esc(s.sessionId)} <span class="pill ${s.status === "ready" ? "pill-emerald" : "pill-amber"}">${esc(s.status)}</span></div>
          <div class="row-sub mono">${formatMs(s.durationMs)} · ${s.actionCount} ações · ${formatBytes(s.videoBytes)} · ${(s.appsUsed || []).join(", ") || "Jarvis"}</div>
        </div>
        <div class="inline-actions">
          <button class="btn-ghost btn-sm" data-play-rec="${esc(s.sessionId)}" data-has-video="${s.hasVideo ? "1" : "0"}" type="button">Revisar</button>
          <button class="btn-danger btn-sm" data-del-rec="${esc(s.sessionId)}" type="button">Apagar</button>
        </div>
      </div>`,
    )
    .join("");
}

function renderAll() {
  renderTopStatus();
  renderPcSection();
  renderMcpSection();
  renderChromeSection();
  renderWhatsAppSection();
  renderRecordingsSection();
}

async function loadSnapshot() {
  snapshot = await api("/api/status");
  renderAll();
}

function connectWs() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  ws = new WebSocket(`${proto}//${location.host}/ws/panel`);
  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(String(ev.data));
      if (!snapshot) return;
      // Incremental patches — zero GET /api/status DDoS (GAP-18 / UX-05)
      if (msg.type === "status") {
        snapshot.chrome.connected = msg.extensionConnected;
        snapshot.chrome.paused = msg.paused;
        snapshot.chrome.tabs = msg.tabs || [];
        snapshot.chrome.tabCount = snapshot.chrome.tabs.length;
        renderTopStatus();
        renderChromeSection();
      } else if (msg.type === "permissions_updated") {
        snapshot.chrome.permissions = msg.config;
        renderPcSection();
        renderChromeSection();
      } else if (msg.type === "desktop_updated") {
        snapshot.desktop = msg.desktop;
        renderTopStatus();
        renderPcSection();
      } else if (msg.type === "whatsapp_updated") {
        snapshot.whatsapp = msg.whatsapp;
        if (msg.recentChats) snapshot.recentChats = msg.recentChats;
        renderTopStatus();
        renderWhatsAppSection();
      } else if (msg.type === "harness_updated") {
        snapshot.harnessBridges = msg.bridges;
        snapshot.harnessRuns = msg.runs;
        renderChromeSection();
      } else if (msg.type === "recordings_updated") {
        snapshot.recordings = msg.recordings;
        renderRecordingsSection();
      } else if (msg.type === "mcp_client_connected") {
        snapshot.connectedMcpClients = msg.clients;
        void loadSnapshot();
      }
    } catch {}
  };
  ws.onclose = () => setTimeout(connectWs, 2500);
}

// Navigation & Topbar actions
document.querySelectorAll(".step-tab, [data-step-jump]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const target = btn.dataset.step || btn.dataset.stepJump;
    if (target) setActiveStep(target);
  });
});

document.getElementById("btn-open-pip").addEventListener("click", () => invokeTauri("toggle_pip_window"));
document.getElementById("btn-open-pip-top").addEventListener("click", () => invokeTauri("toggle_pip_window"));
document.getElementById("btn-move-apps").addEventListener("click", () => invokeTauri("move_to_applications"));

document.getElementById("btn-panic-top").addEventListener("click", async () => {
  await api("/api/panic", { method: "POST", body: "{}" }).catch(() => {});
  await loadSnapshot();
});

document.getElementById("btn-refresh-pc").addEventListener("click", async () => {
  await api("/api/desktop/permissions").catch(() => {});
  await loadSnapshot();
});

document.getElementById("toggle-desktop-control").addEventListener("change", async (e) => {
  await api("/api/permissions", {
    method: "PUT",
    body: JSON.stringify({ allowDesktopControl: e.target.checked }),
  });
});

// Layer 4 Approval buttons inside Panel
async function decideApproval(decision) {
  const id = snapshot?.desktop?.pendingApproval?.approvalId;
  if (!id) return;
  await invokeTauri("allow_desktop_foreground");
  await api("/api/desktop/approval", { method: "POST", body: JSON.stringify({ approvalId: id, decision }) });
  await loadSnapshot();
}
document.getElementById("btn-approve-lease").addEventListener("click", () => decideApproval("approved_lease"));
document.getElementById("btn-approve-once").addEventListener("click", () => decideApproval("approved_once"));
document.getElementById("btn-approve-deny").addEventListener("click", () => decideApproval("denied"));

// Delegated clicks for dynamic rows (Permissions, MCP Clients, Recordings)
document.body.addEventListener("click", async (e) => {
  const openPerm = e.target.closest("[data-open-perm]");
  if (openPerm) {
    const pane = openPerm.dataset.openPerm;
    await api("/api/desktop/permissions/open", {
      method: "POST",
      body: JSON.stringify({ pane, prompt: true }),
    }).catch(() => {});
    await invokeTauri("open_drag_guide", { kind: pane });
    return;
  }

  const resetPerm = e.target.closest("[data-reset-perm]");
  if (resetPerm) {
    const kind = resetPerm.dataset.resetPerm;
    await api("/api/desktop/permissions/reset", { method: "POST", body: JSON.stringify({ kind }) }).catch(() => {});
    await loadSnapshot();
    return;
  }

  const cfgBtn = e.target.closest("[data-configure-mcp]");
  if (cfgBtn) {
    const clientId = cfgBtn.dataset.configureMcp;
    cfgBtn.disabled = true;
    try {
      const res = await api("/api/mcp/configure", { method: "POST", body: JSON.stringify({ clientId }) });
      document.getElementById("setup-prompt-msg").textContent = res.message || "Configurado ✓";
      await loadSnapshot();
    } catch (err) {
      document.getElementById("setup-prompt-msg").textContent = `Erro: ${err.message}`;
    } finally {
      cfgBtn.disabled = false;
    }
    return;
  }

  const playRec = e.target.closest("[data-play-rec]");
  if (playRec) {
    const id = playRec.dataset.playRec;
    const hasVideo = playRec.dataset.hasVideo === "1";
    const wrap = document.getElementById("rec-player-wrap");
    const videoEl = document.getElementById("rec-video");
    const fb = document.getElementById("rec-video-fallback");
    wrap.classList.remove("hidden");
    document.getElementById("rec-active-title").textContent = `Sessão ${id}`;
    if (hasVideo) {
      videoEl.style.display = "block";
      fb.classList.add("hidden");
      videoEl.src = `/api/recordings/${encodeURIComponent(id)}/video`;
    } else {
      videoEl.style.display = "none";
      fb.classList.remove("hidden");
    }
    const tl = await api(`/api/recordings/${encodeURIComponent(id)}/timeline`);
    const tlBox = document.getElementById("rec-timeline-list");
    tlBox.innerHTML = (tl.entries || [])
      .map(
        (item) => `
        <button class="timeline-item" data-seek-ms="${item.tMs}" type="button">
          <span class="timeline-ts">${formatMs(item.tMs)}</span>
          <span>${esc(item.summary)}</span>
        </button>`,
      )
      .join("");
    return;
  }

  const seekBtn = e.target.closest("[data-seek-ms]");
  if (seekBtn) {
    const videoEl = document.getElementById("rec-video");
    const sec = Number(seekBtn.dataset.seekMs || 0) / 1000;
    if (videoEl && Number.isFinite(sec)) {
      videoEl.currentTime = sec;
      void videoEl.play().catch(() => {});
    }
    return;
  }

  const delRec = e.target.closest("[data-del-rec]");
  if (delRec) {
    const id = delRec.dataset.delRec;
    await api(`/api/recordings/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => {});
    await loadSnapshot();
  }
});

// Prompt & Chrome & Bridges actions
document.getElementById("btn-copy-setup-prompt").addEventListener("click", async () => {
  await navigator.clipboard.writeText(snapshot?.setupPrompt || "");
  document.getElementById("setup-prompt-msg").textContent =
    "Prompt copiado! Cole agora na sua IA para instalar a extensão do Chrome e configurar a Sidebar.";
});

document.getElementById("btn-copy-mcp-url").addEventListener("click", async () => {
  await navigator.clipboard.writeText(snapshot?.mcpUrl || "");
});

document.getElementById("btn-open-chrome-ext").addEventListener("click", () => {
  void api("/api/chrome/open-extensions", { method: "POST", body: "{}" });
});
document.getElementById("btn-reveal-ext").addEventListener("click", () => {
  void api("/api/chrome/reveal-extension", { method: "POST", body: "{}" });
});
document.getElementById("btn-reveal-bridges").addEventListener("click", () => {
  void api("/api/harness/reveal-bridges", { method: "POST", body: "{}" });
});
document.getElementById("btn-copy-bridge-prompt").addEventListener("click", async () => {
  await navigator.clipboard.writeText(snapshot?.bridgeCreatorPrompt || "");
  document.getElementById("bridge-msg").textContent = "Protocolo copiado! Cole na sua IA para ela criar um bridge customizado.";
});

document.getElementById("btn-save-perms").addEventListener("click", async () => {
  const denylist = document
    .getElementById("ta-denylist")
    .value.split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  const allowJsEval = document.getElementById("check-allow-js").checked;
  await api("/api/permissions", { method: "PUT", body: JSON.stringify({ denylist, allowJsEval }) });
  document.getElementById("perms-saved-msg").textContent = "Proteção salva ✓";
  setTimeout(() => {
    document.getElementById("perms-saved-msg").textContent = "";
  }, 2000);
});

// WhatsApp actions
document.querySelectorAll(".mode-btn").forEach((b) => {
  b.addEventListener("click", () => {
    const mode = b.dataset.waMode;
    document.querySelectorAll(".mode-btn").forEach((x) => x.classList.toggle("active", x === b));
    document.getElementById("wa-mode-qr").classList.toggle("active", mode === "qr");
    document.getElementById("wa-mode-phone").classList.toggle("active", mode === "phone");
  });
});

document.getElementById("btn-wa-qr").addEventListener("click", async () => {
  await api("/api/whatsapp/qr", { method: "POST", body: "{}" });
  await loadSnapshot();
});
document.getElementById("btn-wa-phone").addEventListener("click", async () => {
  const phoneNumber = document.getElementById("input-wa-phone").value.trim();
  if (!phoneNumber) return;
  await api("/api/whatsapp/phone-code", { method: "POST", body: JSON.stringify({ phoneNumber }) });
  await loadSnapshot();
});
document.getElementById("btn-wa-logout").addEventListener("click", async () => {
  await api("/api/whatsapp/logout", { method: "POST", body: "{}" });
  await loadSnapshot();
});
document.getElementById("toggle-wa-send").addEventListener("change", async (e) => {
  await api("/api/whatsapp/allow-send", { method: "PUT", body: JSON.stringify({ allowSend: e.target.checked }) });
});

// Recordings actions
document.getElementById("toggle-rec-enabled").addEventListener("change", async (e) => {
  await api("/api/recordings/config", { method: "PUT", body: JSON.stringify({ enabled: e.target.checked }) });
});
document.getElementById("btn-rec-finalize").addEventListener("click", async () => {
  await api("/api/recordings/finalize", { method: "POST", body: "{}" });
  await loadSnapshot();
});
document.getElementById("btn-rec-close-player").addEventListener("click", () => {
  document.getElementById("rec-player-wrap").classList.add("hidden");
  const v = document.getElementById("rec-video");
  v.pause();
  v.removeAttribute("src");
});

void loadSnapshot().then(() => connectWs());
