// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

let snapshot = null;
let ws = null;
let activeChromeInstallRunId = null;
let activeStep = "pc";
let permPollTimer = null;

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function invokeTauri(cmd, args = {}) {
  const inv = window.__TAURI__?.core?.invoke;
  if (inv) {
    return inv(cmd, args).catch((err) => {
      console.error(`[Jarvis Tauri] invoke(${cmd}) falhou:`, err);
      return null;
    });
  }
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
  activeStep = step;
  document.querySelectorAll(".step-tab").forEach((b) => {
    const active = b.dataset.step === step;
    b.classList.toggle("active", active);
    b.setAttribute("aria-selected", active ? "true" : "false");
  });
  document.querySelectorAll(".panel").forEach((p) => {
    p.classList.toggle("active", p.id === `panel-${step}`);
  });
  schedulePermissionPolling();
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

function formatSessionTitle(session) {
  if (session.startedAt) {
    const d = new Date(session.startedAt);
    if (!Number.isNaN(d.getTime())) {
      const dateStr = d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" });
      const timeStr = d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
      const apps = (session.appsUsed || []).slice(0, 2).join(", ");
      return apps ? `${apps} · ${dateStr} ${timeStr}` : `Sessão ${dateStr} às ${timeStr}`;
    }
  }
  return session.sessionId;
}

function displayClientName(client) {
  if (client.id === "antigravity" && client.name === "Antigravity") {
    return "Antigravity (App)";
  }
  return client.name;
}

function isPcReady(snap) {
  const d = snap?.desktop;
  const perms = d?.permissions;
  if (!d?.serviceOnline) return false;
  if (perms?.platform !== "darwin") return true;
  return perms?.accessibility === "granted" && perms?.screenRecording === "granted";
}

function hasAnyMcpReady(snap) {
  if ((snap?.connectedMcpClients?.length || 0) > 0) return true;
  return (snap?.mcpClients || []).some((c) => c.configured || c.liveConnected);
}

function hasActiveAutomation(snap) {
  if (!snap) return false;
  if (snap.desktop?.active) return true;
  if (snap.chrome?.activeAgentTab) return true;
  return (snap.harnessRuns || []).some((r) => r.status === "running");
}

function setStepDone(step, done, numberText) {
  const tab = document.querySelector(`.step-tab[data-step="${step}"]`);
  const circle = tab?.querySelector(".step-circle");
  if (tab) tab.classList.toggle("done", Boolean(done));
  if (circle) circle.textContent = done ? "✓" : numberText;
  const conn = document.querySelector(`.step-connector[data-after="${step}"]`);
  if (conn) conn.classList.toggle("done", Boolean(done));
}

function renderTopStatus() {
  if (!snapshot) return;
  const pcOk = isPcReady(snapshot);
  const mcpOk = hasAnyMcpReady(snapshot);
  const chOk = Boolean(snapshot.chrome?.connected);
  const waOk = Boolean(snapshot.whatsapp?.connected);
  const running = hasActiveAutomation(snapshot);
  const paused = Boolean(snapshot.chrome?.paused);

  setStepDone("pc", pcOk, "1");
  setStepDone("mcp", mcpOk, "2");
  setStepDone("chrome", chOk, "3");
  setStepDone("whatsapp", waOk, "4");

  const globalDot = document.getElementById("global-dot");
  const globalText = document.getElementById("global-status-text");
  if (running) {
    globalDot.className = "dot live";
    globalText.textContent = "Atuando agora";
  } else if (paused) {
    globalDot.className = "dot warn";
    globalText.textContent = "Pausado";
  } else if (pcOk && chOk) {
    globalDot.className = "dot ok";
    globalText.textContent = "Pronto para uso";
  } else if (pcOk) {
    globalDot.className = "dot ok";
    globalText.textContent = "PC liberado";
  } else if (snapshot.desktop?.serviceOnline) {
    globalDot.className = "dot warn";
    globalText.textContent = "Faltam permissões";
  } else {
    globalDot.className = "dot";
    globalText.textContent = "Iniciando serviço";
  }

  const panicBtn = document.getElementById("btn-panic-top");
  if (panicBtn) {
    panicBtn.classList.toggle("active-run", !paused && running);
    panicBtn.classList.toggle("is-paused", paused);
    panicBtn.textContent = paused ? "Iniciar" : running ? "Parar agora" : "Parar";
    panicBtn.title = paused ? "Retomar todas as automações do Jarvis" : "Parar todas as automações agora";
  }

  const recCount = snapshot.recordings?.sessions?.length || 0;
  const recBadge = document.getElementById("rec-count-badge");
  if (recBadge) {
    recBadge.textContent = String(recCount);
    recBadge.classList.toggle("hidden", recCount === 0);
  }
}

function renderPcSection() {
  if (!snapshot?.desktop) return;
  const d = snapshot.desktop;
  const p = d.permissions;
  const isMac = p.platform === "darwin";
  const allOk = isPcReady(snapshot);

  const pill = document.getElementById("pc-state-pill");
  pill.textContent = allOk ? "Liberado" : d.serviceOnline ? "Pendente" : "Offline";
  pill.className = `state-tag ${allOk ? "state-ok" : "state-amber"}`;

  const showTranslocation = Boolean(p.isTranslocated);
  document.getElementById("translocation-banner").classList.toggle("hidden", !showTranslocation);

  const showApproval = Boolean(d.pendingApproval && d.pendingApproval.status === "pending");
  const appBanner = document.getElementById("approval-banner");
  if (showApproval) {
    appBanner.classList.remove("hidden");
    document.getElementById("approval-banner-text").textContent =
      `${d.pendingApproval.appName} — ${d.pendingApproval.actionSummary}`;
  } else {
    appBanner.classList.add("hidden");
  }

  const toggleEl = document.getElementById("toggle-desktop-control");
  toggleEl.checked = snapshot.chrome?.permissions?.allowDesktopControl !== false;

  const recTogglePc = document.getElementById("toggle-rec-enabled-pc");
  if (recTogglePc && snapshot.recordings?.config) {
    recTogglePc.checked = Boolean(snapshot.recordings.config.enabled);
  }

  // Enforce max 1 primary filled CTA in Step 1 viewport
  let primaryClaimed = showTranslocation || showApproval;

  const list = document.getElementById("pc-permissions-list");
  if (isMac) {
    const axOk = p.accessibility === "granted";
    const srOk = p.screenRecording === "granted";
    const axBtnClass = !axOk && !primaryClaimed ? "btn-primary btn-sm" : "btn-ghost btn-sm";
    if (!axOk && !primaryClaimed) primaryClaimed = true;
    const srBtnClass = !srOk && !primaryClaimed ? "btn-primary btn-sm" : "btn-ghost btn-sm";
    if (!srOk && !primaryClaimed) primaryClaimed = true;

    list.innerHTML = `
      <div class="list-row">
        <div class="row-meta">
          <div class="row-title">Acessibilidade</div>
          <div class="row-sub">Permite clicar e digitar nos aplicativos em segundo plano.</div>
        </div>
        <div class="inline-actions">
          <span class="row-status ${axOk ? "ok" : "warn"}">${axOk ? "Liberado" : "Pendente"}</span>
          ${axOk ? "" : `<button class="${axBtnClass}" data-open-perm="accessibility" type="button">Liberar</button>`}
        </div>
      </div>
      <div class="list-row">
        <div class="row-meta">
          <div class="row-title">Gravação de Tela</div>
          <div class="row-sub">Permite enxergar a janela certa e mostrar tudo na Mini-TV.</div>
        </div>
        <div class="inline-actions">
          <span class="row-status ${srOk ? "ok" : "warn"}">${srOk ? "Liberado" : "Pendente"}</span>
          ${srOk ? "" : `<button class="${srBtnClass}" data-open-perm="screen_recording" type="button">Liberar</button>`}
        </div>
      </div>`;
  } else {
    list.innerHTML = `
      <div class="list-row">
        <div class="row-meta">
          <div class="row-title">Controle do computador</div>
          <div class="row-sub">Nenhuma permissão adicional é necessária no Windows.</div>
        </div>
        <span class="row-status ok">Liberado</span>
      </div>`;
  }

  const nextBtn = document.getElementById("btn-next-pc");
  if (nextBtn) {
    nextBtn.className = primaryClaimed ? "btn-ghost" : "btn-primary";
  }

  const footerNote = document.getElementById("pc-footer-note");
  if (footerNote) {
    footerNote.textContent = allOk
      ? "Permissões liberadas. Você já pode seguir."
      : "Clique em Liberar e arraste o ícone do Jarvis para a lista.";
  }

  schedulePermissionPolling();
}

function renderMcpClientRow(client, usePrimary) {
  const name = displayClientName(client);
  let statusHtml = `<span class="row-status">Instalado</span>`;
  let subtitle = "Pronto para conectar em 1 clique.";

  if (client.liveConnected) {
    statusHtml = `<span class="row-status ok">Conectado</span>`;
    subtitle = "Ativo e conversando com o Jarvis agora.";
  } else if (client.configured) {
    statusHtml = `<span class="row-status warn">Configurado</span>`;
    subtitle = "Reinicie o aplicativo da sua IA para ativar.";
  } else if (!client.detected) {
    statusHtml = `<span class="row-status">Não detectado</span>`;
    subtitle = "Você ainda pode configurar antecipadamente.";
  } else if (client.note) {
    subtitle = client.note;
  }

  const btnLabel = client.configured || client.liveConnected ? "Reconectar" : "Conectar";
  const btnCls = usePrimary ? "btn-primary btn-sm" : "btn-ghost btn-sm";

  return `
    <div class="list-row">
      <div class="row-meta">
        <div class="row-title">${esc(name)}</div>
        <div class="row-sub">${esc(subtitle)}</div>
      </div>
      <div class="inline-actions">
        ${statusHtml}
        <button class="${btnCls}" data-configure-mcp="${esc(client.id)}" type="button">${btnLabel}</button>
      </div>
    </div>`;
}

function renderMcpSection() {
  if (!snapshot) return;
  const liveCount = snapshot.connectedMcpClients?.length || 0;
  const clients = snapshot.mcpClients || [];
  const anyConfigured = clients.some((c) => c.configured || c.liveConnected);

  const pill = document.getElementById("mcp-live-pill");
  if (liveCount > 0) {
    pill.textContent = liveCount === 1 ? "1 IA conectada" : `${liveCount} IAs conectadas`;
    pill.className = "state-tag state-ok";
  } else if (anyConfigured) {
    pill.textContent = "Configurado";
    pill.className = "state-tag state-amber";
  } else {
    pill.textContent = "Aguardando IA";
    pill.className = "state-tag";
  }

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

  const primaryList = clients.filter((c) => c.detected || c.configured || c.liveConnected);
  const secondaryList = clients.filter((c) => !c.detected && !c.configured && !c.liveConnected);
  const visibleMain = primaryList.length > 0 ? primaryList : clients;
  const visibleHidden = primaryList.length > 0 ? secondaryList : [];

  // Max 1 primary filled CTA in Step 2:
  // If no AI is configured yet, highlight the top unconfigured detected AI's "Conectar";
  // once at least one AI is configured/connected, promote "Continuar →" instead.
  let primaryClaimed = false;
  const list = document.getElementById("mcp-clients-list");
  list.innerHTML = visibleMain
    .map((c) => {
      const makePrimary = !anyConfigured && !primaryClaimed && !c.configured && !c.liveConnected;
      if (makePrimary) primaryClaimed = true;
      return renderMcpClientRow(c, makePrimary);
    })
    .join("");

  const otherWrap = document.getElementById("mcp-other-clients-wrap");
  const otherSummary = document.getElementById("mcp-other-clients-summary");
  const otherList = document.getElementById("mcp-other-clients-list");
  if (visibleHidden.length > 0) {
    otherWrap.classList.remove("hidden");
    otherSummary.textContent = `Outras IAs não detectadas (${visibleHidden.length})`;
    otherList.innerHTML = visibleHidden.map((c) => renderMcpClientRow(c, false)).join("");
  } else {
    otherWrap.classList.add("hidden");
    otherList.innerHTML = "";
  }

  const skipBtn = document.getElementById("btn-skip-mcp");
  const nextBtn = document.getElementById("btn-next-mcp");
  if (skipBtn) skipBtn.classList.toggle("hidden", anyConfigured);
  if (nextBtn) nextBtn.className = primaryClaimed ? "btn-ghost" : "btn-primary";
}

function renderChromeSection() {
  if (!snapshot) return;
  const ch = snapshot.chrome;
  const pill = document.getElementById("chrome-state-pill");
  pill.textContent = ch.connected ? `Conectado (${ch.tabCount} abas)` : "Aguardando";
  pill.className = `state-tag ${ch.connected ? "state-ok" : "state-amber"}`;

  document.getElementById("ext-dir-label").textContent = snapshot.extensionDir || "";
  document.getElementById("check-allow-js").checked = Boolean(ch.permissions?.allowJsEval);
  document.getElementById("ta-denylist").value = (ch.permissions?.denylist || []).join("\n");

  const bridges = snapshot.harnessBridges || [];
  const readyBridges = bridges.filter((b) => b.available);
  const selectEl = document.getElementById("select-chrome-harness");
  const btnAuto = document.getElementById("btn-auto-install-chrome");
  const heroTitle = document.getElementById("chrome-hero-title");
  const hintEl = document.getElementById("chrome-harness-hint");

  const isRunning = Boolean(
    activeChromeInstallRunId &&
      (snapshot.harnessRuns || []).some((r) => r.runId === activeChromeInstallRunId && r.status === "running"),
  );

  if (selectEl && btnAuto) {
    const prevVal = selectEl.value;
    if (readyBridges.length > 0) {
      selectEl.disabled = false;
      selectEl.innerHTML = readyBridges
        .map((b) => {
          const suffix = b.executionMode === "app" ? " (abre o app)" : "";
          return `<option value="${esc(b.id)}">${esc(b.name)}${suffix}</option>`;
        })
        .join("");

      if (prevVal && readyBridges.some((b) => b.id === prevVal)) {
        selectEl.value = prevVal;
      } else {
        const headlessReady = readyBridges.filter((b) => b.headlessReady !== false);
        const pool = headlessReady.length > 0 ? headlessReady : readyBridges;
        const preferred = ["antigravity-app", "claude-code", "codex-cli", "gemini-cli"].find((id) =>
          pool.some((b) => b.id === id),
        );
        selectEl.value = preferred || pool[0].id;
      }
    } else {
      selectEl.disabled = true;
      selectEl.innerHTML = `<option value="">Nenhum assistente pronto</option>`;
    }

    btnAuto.disabled = readyBridges.length === 0 || isRunning;

    if (ch.connected) {
      heroTitle.textContent = "Extensão conectada no Chrome";
      hintEl.textContent = "Tudo certo — sua IA já consegue operar o Google Chrome com segurança.";
      btnAuto.textContent = isRunning ? "Ativando..." : "Reinstalar";
      btnAuto.className = "btn-ghost";
    } else if (readyBridges.length === 0) {
      heroTitle.textContent = "Nenhum assistente automático detectado";
      hintEl.textContent = "Abra as opções avançadas abaixo para instalar manualmente ou copiar o prompt para sua IA.";
      btnAuto.textContent = "Ativar no Chrome";
      btnAuto.className = "btn-ghost";
    } else {
      heroTitle.textContent = "Ativação automática em 1 clique";
      hintEl.textContent =
        "Escolha seu assistente pronto ao lado — o Jarvis abre o Chrome e ativa a extensão para você.";
      btnAuto.textContent = isRunning ? "Ativando..." : "Ativar no Chrome";
      btnAuto.className = "btn-primary";
    }
  }

  const skipBtn = document.getElementById("btn-skip-chrome");
  const nextBtn = document.getElementById("btn-next-chrome");
  const heroIsPrimary = !ch.connected && readyBridges.length > 0;
  if (skipBtn) skipBtn.classList.toggle("hidden", Boolean(ch.connected));
  if (nextBtn) nextBtn.className = heroIsPrimary ? "btn-ghost" : "btn-primary";

  // Live progress box: visible ONLY while running or on error/just-finished triggered in this session
  const liveBox = document.getElementById("chrome-install-live");
  if (activeChromeInstallRunId && liveBox) {
    const run = (snapshot.harnessRuns || []).find((r) => r.runId === activeChromeInstallRunId);
    const statusPill = document.getElementById("chrome-install-status");
    const logPre = document.getElementById("chrome-install-log");
    const cancelBtn = document.getElementById("btn-install-cancel");
    const closeBtn = document.getElementById("btn-install-close-live");
    const msgEl = document.getElementById("chrome-install-msg");

    if (run && statusPill && logPre) {
      const showLive = run.status === "running" || run.status === "error" || !ch.connected;
      liveBox.classList.toggle("hidden", !showLive);

      if (ch.connected) {
        statusPill.textContent = `Conectado via ${run.bridgeName}`;
        statusPill.className = "state-tag state-ok";
        if (msgEl) {
          msgEl.style.color = "var(--emerald)";
          msgEl.textContent = `Extensão ativada no Chrome via ${run.bridgeName}!`;
        }
      } else if (run.status === "running") {
        statusPill.textContent = run.fallbackFrom
          ? `Tentando com ${run.bridgeName}...`
          : `Ativando via ${run.bridgeName}...`;
        statusPill.className = "state-tag state-amber";
      } else if (run.status === "done") {
        statusPill.textContent = `${run.bridgeName} finalizou`;
        statusPill.className = "state-tag state-ok";
      } else if (run.status === "cancelled") {
        statusPill.textContent = "Interrompido";
        statusPill.className = "state-tag";
      } else {
        statusPill.textContent = `Erro no ${run.bridgeName}`;
        statusPill.className = "state-tag state-red";
        if (msgEl) {
          msgEl.style.color = "var(--amber)";
          msgEl.textContent =
            run.friendlyError ||
            run.error ||
            `Não foi possível ativar com ${run.bridgeName}. Tente outro assistente ou use o modo manual abaixo.`;
        }
      }

      if (cancelBtn) cancelBtn.classList.toggle("hidden", run.status !== "running");
      if (closeBtn) closeBtn.classList.toggle("hidden", run.status === "running");

      if (run.output) {
        logPre.textContent = run.output;
        logPre.scrollTop = logPre.scrollHeight;
      } else if (run.friendlyError || run.error) {
        logPre.textContent = run.friendlyError || run.error;
      }
    }
  } else if (liveBox) {
    liveBox.classList.add("hidden");
  }

  // Full technical bridge list lives inside collapsed <details>
  const bList = document.getElementById("bridges-list");
  bList.innerHTML = bridges
    .map((b) => {
      const statusText = b.statusLabel || (b.kind === "custom" ? "Custom" : b.available ? "Pronto" : "Não instalado");
      const metaTag = b.badge ? ` · ${b.badge}` : "";
      return `
      <div class="list-row">
        <div class="row-meta">
          <div class="row-title">${esc(b.name)}</div>
          <div class="row-sub">${esc(b.description)}${esc(metaTag)}</div>
        </div>
        <span class="row-status ${b.available ? "ok" : ""}">${esc(statusText)}</span>
      </div>`;
    })
    .join("");
}

function updateWhatsAppPermissionChoice(allowSend) {
  const toggleEl = document.getElementById("toggle-wa-send");
  if (toggleEl) toggleEl.checked = Boolean(allowSend);

  const btnRead = document.getElementById("btn-wa-mode-read");
  const btnReply = document.getElementById("btn-wa-mode-reply");
  if (btnRead) {
    btnRead.classList.toggle("selected", !allowSend);
    btnRead.setAttribute("aria-checked", !allowSend ? "true" : "false");
  }
  if (btnReply) {
    btnReply.classList.toggle("selected", Boolean(allowSend));
    btnReply.setAttribute("aria-checked", allowSend ? "true" : "false");
  }
}

function renderWhatsAppSection() {
  if (!snapshot?.whatsapp) return;
  const wa = snapshot.whatsapp;
  const pill = document.getElementById("wa-state-pill");

  const statusMap = {
    paired: "Conectado",
    awaiting_qr: "Aguardando leitura",
    awaiting_phone_code: "Aguardando código",
    connecting: "Conectando...",
    reconnecting: "Reconectando...",
    unpaired: "Aguardando leitura",
    offline: "Aguardando leitura",
    logged_out: "Desconectado",
    error: "Erro na conexão",
  };
  const label = wa.connected ? "Conectado" : statusMap[wa.pairing?.status] || "Aguardando leitura";
  pill.textContent = label;
  pill.className = `state-tag ${wa.connected ? "state-ok" : ""}`;

  document.getElementById("wa-unpaired-view").classList.toggle("hidden", wa.connected);
  document.getElementById("wa-paired-view").classList.toggle("hidden", !wa.connected);

  updateWhatsAppPermissionChoice(Boolean(wa.allowSend));

  const skipBtn = document.getElementById("btn-skip-wa");
  const nextBtn = document.getElementById("btn-next-wa");
  if (skipBtn) skipBtn.classList.toggle("hidden", Boolean(wa.connected));
  if (nextBtn) {
    nextBtn.className = wa.connected ? "btn-primary" : "btn-ghost";
    nextBtn.textContent = wa.connected ? "Concluir →" : "Ver revisão →";
  }

  if (wa.connected) {
    const identityName = wa.pairing?.pushName || "WhatsApp conectado";
    document.getElementById("wa-identity").textContent = identityName;
    document.getElementById("wa-stats").textContent =
      `${wa.stats?.totalChats || 0} conversas · ${wa.stats?.totalMessages || 0} mensagens sincronizadas`;
    const chatsEl = document.getElementById("wa-chats-list");
    const chats = (snapshot.recentChats || []).slice(0, 5);
    if (chats.length === 0) {
      chatsEl.innerHTML = `<div class="list-row"><span class="desc-sm">Sincronizando conversas recentes...</span></div>`;
    } else {
      chatsEl.innerHTML = chats
        .map(
          (c) => `
          <div class="list-row">
            <div class="row-meta">
              <div class="row-title">${esc(c.chatName || c.phone || c.chatJid)}</div>
              <div class="row-sub">${esc((c.lastMessageText || "").slice(0, 80))}</div>
            </div>
            <span class="row-status">${c.unreadCount ? `${c.unreadCount} novas` : "Lida"}</span>
          </div>`,
        )
        .join("");
    }
  } else {
    const placeholder = document.getElementById("wa-qr-placeholder");
    const svgBox = document.getElementById("wa-qr-svg");
    if (wa.pairing?.qrSvg) {
      placeholder.classList.add("hidden");
      svgBox.classList.remove("hidden");
      svgBox.innerHTML = wa.pairing.qrSvg;
    } else {
      placeholder.classList.remove("hidden");
      svgBox.classList.add("hidden");
      svgBox.innerHTML = "";
    }

    const phoneCodeBox = document.getElementById("wa-phone-code-box");
    if (wa.pairing?.phonePairingCode) {
      phoneCodeBox.classList.remove("hidden");
      document.getElementById("wa-phone-code").textContent = wa.pairing.phonePairingCode;
    } else {
      phoneCodeBox.classList.add("hidden");
    }
  }
}

function renderRecordingsSection() {
  if (!snapshot?.recordings) return;
  const rec = snapshot.recordings;
  const enabled = Boolean(rec.config?.enabled);

  const pill = document.getElementById("rec-status-pill");
  if (!enabled) {
    pill.textContent = "Pausado";
    pill.className = "state-tag";
  } else if (rec.ffmpegAvailable) {
    pill.textContent = "Gravação ativa";
    pill.className = "state-tag state-ok";
  } else {
    pill.textContent = "Linha do tempo";
    pill.className = "state-tag state-amber";
  }

  document.getElementById("toggle-rec-enabled").checked = enabled;
  const recTogglePc = document.getElementById("toggle-rec-enabled-pc");
  if (recTogglePc) recTogglePc.checked = enabled;

  document.getElementById("rec-quota-label").textContent =
    `Espaço usado: ${formatBytes(rec.totalBytes)} / ${rec.config?.maxTotalMb || 500} MB · retenção de ${rec.config?.retentionDays || 14} dias`;

  const list = document.getElementById("rec-sessions-list");
  if (!rec.sessions || rec.sessions.length === 0) {
    list.innerHTML = `<div class="list-row"><span class="desc-sm">Nenhuma sessão gravada ainda. Assim que o Jarvis agir no PC ou no Chrome, ela aparecerá aqui.</span></div>`;
    return;
  }

  const statusLabels = {
    ready: "Pronta",
    recording: "Gravando",
    finalizing: "Salvando",
    error: "Incompleta",
  };

  list.innerHTML = rec.sessions
    .map(
      (s) => `
      <div class="list-row">
        <div class="row-meta">
          <div class="row-title">${esc(formatSessionTitle(s))}</div>
          <div class="row-sub">${formatMs(s.durationMs)} · ${s.actionCount} ${s.actionCount === 1 ? "ação" : "ações"}${s.videoBytes ? ` · ${formatBytes(s.videoBytes)}` : ""}</div>
        </div>
        <div class="inline-actions">
          <span class="row-status ${s.status === "ready" ? "ok" : "warn"}">${esc(statusLabels[s.status] || s.status)}</span>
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

function schedulePermissionPolling() {
  if (permPollTimer) {
    clearTimeout(permPollTimer);
    permPollTimer = null;
  }
  if (!snapshot || activeStep !== "pc" || isPcReady(snapshot) || document.hidden) {
    return;
  }
  permPollTimer = setTimeout(async () => {
    try {
      const perms = await api("/api/desktop/permissions");
      if (snapshot?.desktop && perms) {
        snapshot.desktop.permissions = perms;
        renderTopStatus();
        renderPcSection();
      }
    } catch {}
    schedulePermissionPolling();
  }, 2500);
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
      if (msg.type === "status") {
        snapshot.chrome.connected = msg.extensionConnected;
        snapshot.chrome.paused = msg.paused;
        snapshot.chrome.tabs = msg.tabs || [];
        snapshot.chrome.tabCount = snapshot.chrome.tabs.length;
        snapshot.chrome.activeAgentTab = msg.activeAgentTab ?? null;
        renderTopStatus();
        renderChromeSection();
      } else if (msg.type === "permissions_updated") {
        snapshot.chrome.permissions = msg.config;
        if (typeof msg.config?.paused === "boolean") {
          snapshot.chrome.paused = msg.config.paused;
        }
        renderTopStatus();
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
        renderTopStatus();
        renderChromeSection();
      } else if (msg.type === "harness_failover") {
        if (activeChromeInstallRunId && msg.fromRunId === activeChromeInstallRunId) {
          activeChromeInstallRunId = msg.toRunId;
          const msgEl = document.getElementById("chrome-install-msg");
          if (msgEl) {
            msgEl.style.color = "var(--amber)";
            msgEl.textContent = `${msg.reason} Tentando automaticamente com ${msg.toName}...`;
          }
          renderChromeSection();
        }
      } else if (msg.type === "harness_chunk") {
        if (activeChromeInstallRunId && msg.runId === activeChromeInstallRunId) {
          const logPre = document.getElementById("chrome-install-log");
          if (logPre) {
            logPre.textContent += msg.chunk || "";
            logPre.scrollTop = logPre.scrollHeight;
          }
        }
      } else if (msg.type === "recordings_updated") {
        snapshot.recordings = msg.recordings;
        renderTopStatus();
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

document.addEventListener("visibilitychange", () => schedulePermissionPolling());

document.getElementById("btn-open-pip-top").addEventListener("click", () => invokeTauri("toggle_pip_window"));
document.getElementById("btn-move-apps").addEventListener("click", () => invokeTauri("move_to_applications"));

document.getElementById("btn-panic-top").addEventListener("click", async () => {
  const paused = Boolean(snapshot?.chrome?.paused);
  await api(paused ? "/api/resume" : "/api/panic", { method: "POST", body: "{}" }).catch(() => {});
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

async function updateRecordingEnabled(enabled) {
  await api("/api/recordings/config", {
    method: "PUT",
    body: JSON.stringify({ enabled: Boolean(enabled) }),
  });
  if (snapshot?.recordings?.config) {
    snapshot.recordings.config.enabled = Boolean(enabled);
  }
  renderRecordingsSection();
}

document.getElementById("toggle-rec-enabled-pc").addEventListener("change", (e) => {
  void updateRecordingEnabled(e.target.checked);
});

document.getElementById("toggle-rec-enabled").addEventListener("change", (e) => {
  void updateRecordingEnabled(e.target.checked);
});

// Approval buttons inside Panel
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
    const isMac = snapshot?.desktop?.permissions?.platform === "darwin" || navigator.platform.toLowerCase().includes("mac");
    await api("/api/desktop/permissions/open", {
      method: "POST",
      body: JSON.stringify({ pane, prompt: false, showDragGuide: isMac }),
    }).catch(() => {});
    if (!isMac) {
      await invokeTauri("open_drag_guide", { kind: pane });
    }
    schedulePermissionPolling();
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
    const msgEl = document.getElementById("setup-prompt-msg");
    try {
      const res = await api("/api/mcp/configure", { method: "POST", body: JSON.stringify({ clientId }) });
      if (msgEl) {
        msgEl.style.color = "var(--emerald)";
        msgEl.textContent = res.message || "Conectado! Reinicie o aplicativo da sua IA.";
      }
      await loadSnapshot();
    } catch (err) {
      if (msgEl) {
        msgEl.style.color = "var(--amber)";
        msgEl.textContent = `Não foi possível conectar: ${err.message}`;
      }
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
    const session = (snapshot?.recordings?.sessions || []).find((s) => s.sessionId === id);
    document.getElementById("rec-active-title").textContent = session ? formatSessionTitle(session) : `Sessão ${id}`;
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

// Chrome 1-click activation & advanced actions
document.getElementById("btn-auto-install-chrome").addEventListener("click", async () => {
  const selectEl = document.getElementById("select-chrome-harness");
  const bridgeId = selectEl?.value || "";
  const msgEl = document.getElementById("chrome-install-msg");
  const liveBox = document.getElementById("chrome-install-live");
  const logPre = document.getElementById("chrome-install-log");
  const statusPill = document.getElementById("chrome-install-status");
  msgEl.textContent = "";
  try {
    if (liveBox && logPre && statusPill) {
      liveBox.classList.remove("hidden");
      logPre.textContent = "Abrindo o Google Chrome e acionando seu assistente...\n";
      statusPill.textContent = "Iniciando...";
      statusPill.className = "state-tag state-amber";
    }
    const res = await api("/api/chrome/auto-install", {
      method: "POST",
      body: JSON.stringify({ bridgeId }),
    });
    activeChromeInstallRunId = res.run?.runId || null;
    msgEl.style.color = "var(--emerald)";
    msgEl.textContent = `${res.bridgeName} iniciado — acompanhe abaixo ou na Mini-TV.`;
    await loadSnapshot();
  } catch (err) {
    msgEl.style.color = "var(--amber)";
    msgEl.textContent = err instanceof Error ? err.message : String(err);
  }
});

document.getElementById("btn-install-open-pip").addEventListener("click", () => invokeTauri("show_pip_window"));

document.getElementById("btn-install-cancel").addEventListener("click", async () => {
  if (!activeChromeInstallRunId) return;
  await api("/api/harness/cancel", {
    method: "POST",
    body: JSON.stringify({ runId: activeChromeInstallRunId }),
  }).catch(() => {});
  await loadSnapshot();
});

document.getElementById("btn-install-close-live").addEventListener("click", () => {
  activeChromeInstallRunId = null;
  document.getElementById("chrome-install-live").classList.add("hidden");
});

document.getElementById("btn-copy-chrome-prompt").addEventListener("click", async () => {
  await navigator.clipboard.writeText(snapshot?.setupPrompt || "");
  const msgEl = document.getElementById("chrome-install-msg");
  msgEl.style.color = "var(--emerald)";
  msgEl.textContent = "Prompt copiado! Cole na sua IA para ativar a extensão no Chrome.";
});

document.getElementById("btn-copy-setup-prompt").addEventListener("click", async () => {
  await navigator.clipboard.writeText(snapshot?.setupPrompt || "");
  const msgEl = document.getElementById("setup-prompt-msg");
  msgEl.style.color = "var(--emerald)";
  msgEl.textContent = "Prompt copiado! Cole na sua IA para concluir a configuração.";
});

document.getElementById("btn-copy-mcp-url").addEventListener("click", async () => {
  await navigator.clipboard.writeText(snapshot?.mcpUrl || "");
  const btn = document.getElementById("btn-copy-mcp-url");
  btn.textContent = "Copiado";
  setTimeout(() => {
    btn.textContent = "Copiar URL";
  }, 1500);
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
  document.getElementById("bridge-msg").textContent =
    "Protocolo copiado! Cole na sua IA para ela criar um bridge customizado.";
});

document.getElementById("btn-save-perms").addEventListener("click", async () => {
  const denylist = document
    .getElementById("ta-denylist")
    .value.split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  const allowJsEval = document.getElementById("check-allow-js").checked;
  await api("/api/permissions", { method: "PUT", body: JSON.stringify({ denylist, allowJsEval }) });
  document.getElementById("perms-saved-msg").textContent = "Proteção salva";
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

document.querySelectorAll("[data-wa-allow-send]").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const allowSend = btn.dataset.waAllowSend === "true";
    updateWhatsAppPermissionChoice(allowSend);
    const msgEl = document.getElementById("wa-mode-msg");
    try {
      await api("/api/whatsapp/allow-send", {
        method: "PUT",
        body: JSON.stringify({ allowSend }),
      });
      if (snapshot?.whatsapp) snapshot.whatsapp.allowSend = allowSend;
      if (msgEl) {
        msgEl.style.color = "var(--emerald)";
        msgEl.textContent = allowSend ? "Modo atualizado: Ler e responder" : "Modo atualizado: Só ler mensagens";
        setTimeout(() => {
          msgEl.textContent = "";
        }, 2200);
      }
    } catch {
      if (msgEl) {
        msgEl.style.color = "var(--muted)";
        msgEl.textContent = "Conecte o WhatsApp primeiro para aplicar esta preferência.";
      }
    }
  });
});

// Recordings actions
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
