// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

let snapshot = null;
let ws = null;
let pipWs = null;
let activeChromeInstallRunId = null;
let activeStep = "pc";
let permPollTimer = null;
let actionLogs = [];
let liveStepLabel = "";
let windowMode = null; // "setup" | "compact"
let userPickedMode = false;
let platformChrome = { platform: "web", nativeTrafficLights: false, vibrancy: false };
let approvalTicker = null;

const STEP_ORDER = ["pc", "mcp", "chrome", "whatsapp", "stt", "recordings"];
const STEP_NAMES = { pc: "PC", mcp: "Sua IA", chrome: "Chrome", whatsapp: "WhatsApp", stt: "Ditado", recordings: "Revisão" };
let recordingShortcut = false;
let recorderActiveMods = new Set();
let recorderPeakMods = new Set();
let recorderCapturedKey = false;
const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");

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

async function invokeTauriStrict(cmd, args = {}) {
  const inv = window.__TAURI__?.core?.invoke;
  if (!inv) return { ok: true, skipped: true };
  try {
    const result = await inv(cmd, args);
    return { ok: true, result };
  } catch (err) {
    console.error(`[Jarvis Tauri] invoke(${cmd}) falhou:`, err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------------------
// Micro-animações táteis ao clicar (Liquid Ripple)
// ---------------------------------------------------------------------------
document.addEventListener("pointerdown", (e) => {
  if (reduceMotion?.matches || e.button !== 0) return;
  const target = e.target?.closest?.(
    ".btn-primary, .btn-ghost, .btn-stop, .btn-danger, .tb-btn, .step-review, .choice-opt, .conn-row, .j-select-trigger, .j-select-option",
  );
  if (!target || target.disabled) return;
  const rect = target.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const size = Math.max(rect.width, rect.height) * 0.9;
  const ripple = document.createElement("span");
  ripple.className = "click-ripple";
  ripple.style.width = `${size}px`;
  ripple.style.height = `${size}px`;
  ripple.style.left = `${e.clientX - rect.left}px`;
  ripple.style.top = `${e.clientY - rect.top}px`;
  target.appendChild(ripple);
  setTimeout(() => ripple.remove(), 480);
});

// ---------------------------------------------------------------------------
// Custom In-App Liquid Glass Dropdowns (substitui <select> nativo do SO)
// ---------------------------------------------------------------------------
const customSelectMap = new WeakMap();
let activeDropdown = null; // { selectEl, wrap, trigger, menu, focusedIdx }

function closeOpenDropdown({ immediate = false } = {}) {
  if (!activeDropdown) return;
  const cur = activeDropdown;
  activeDropdown = null;
  cur.wrap.classList.remove("is-open");
  cur.trigger.setAttribute("aria-expanded", "false");
  const menu = cur.menu;
  if (immediate || reduceMotion?.matches) {
    menu.remove();
    return;
  }
  menu.classList.add("is-closing");
  setTimeout(() => menu.remove(), 150);
}

function positionDropdownMenu(trigger, menu) {
  const rect = trigger.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const margin = 10;
  const gap = 6;
  const minW = Math.max(rect.width, 190);
  const maxW = Math.min(vw - margin * 2, Math.max(minW, 320));
  menu.style.width = `${Math.min(maxW, Math.max(rect.width, 210))}px`;
  menu.style.maxWidth = `${vw - margin * 2}px`;

  const spaceBelow = vh - rect.bottom - margin - gap;
  const spaceAbove = rect.top - margin - gap;
  const openUp = spaceBelow < 180 && spaceAbove > spaceBelow;
  const availH = Math.max(110, Math.min(270, openUp ? spaceAbove : spaceBelow));
  menu.style.maxHeight = `${availH}px`;
  menu.classList.toggle("is-up", openUp);

  const menuRect = menu.getBoundingClientRect();
  let left = rect.left;
  if (left + menuRect.width > vw - margin) {
    left = Math.max(margin, vw - margin - menuRect.width);
  }
  left = Math.max(margin, left);

  const top = openUp
    ? Math.max(margin, rect.top - gap - Math.min(menuRect.height, availH))
    : Math.min(vh - margin - 60, rect.bottom + gap);

  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
}

function syncCustomSelect(selectEl) {
  if (!selectEl) return;
  const entry = customSelectMap.get(selectEl);
  if (!entry) return;
  const { trigger, valueEl } = entry;
  const selectedOpt = selectEl.options[selectEl.selectedIndex] || selectEl.options[0];
  valueEl.textContent = selectedOpt ? selectedOpt.textContent : "";
  trigger.disabled = Boolean(selectEl.disabled);
  trigger.title = selectedOpt ? selectedOpt.textContent : "";
  if (activeDropdown && activeDropdown.selectEl === selectEl) {
    closeOpenDropdown({ immediate: true });
  }
}

function openCustomDropdown(selectEl) {
  const entry = customSelectMap.get(selectEl);
  if (!entry || selectEl.disabled) return;
  if (activeDropdown && activeDropdown.selectEl === selectEl) {
    closeOpenDropdown();
    return;
  }
  closeOpenDropdown({ immediate: true });

  const portal = document.getElementById("dropdown-portal") || document.body;
  const menu = document.createElement("div");
  menu.className = "j-select-menu";
  menu.setAttribute("role", "listbox");

  const options = Array.from(selectEl.options);
  let selectedIdx = Math.max(0, selectEl.selectedIndex);

  options.forEach((opt, idx) => {
    const item = document.createElement("button");
    item.type = "button";
    item.className = `j-select-option${opt.selected ? " is-selected" : ""}`;
    item.setAttribute("role", "option");
    item.setAttribute("aria-selected", opt.selected ? "true" : "false");
    item.dataset.value = opt.value;
    item.dataset.index = String(idx);
    item.innerHTML = `<span class="j-select-opt-label">${esc(opt.textContent)}</span><span class="j-select-opt-check" aria-hidden="true">✓</span>`;
    item.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (selectEl.value !== opt.value) {
        selectEl.value = opt.value;
        syncCustomSelect(selectEl);
        selectEl.dispatchEvent(new Event("change", { bubbles: true }));
      }
      closeOpenDropdown();
      entry.trigger.focus();
    });
    menu.appendChild(item);
  });

  portal.appendChild(menu);
  entry.wrap.classList.add("is-open");
  entry.trigger.setAttribute("aria-expanded", "true");
  positionDropdownMenu(entry.trigger, menu);

  const selectedEl = menu.querySelector(".j-select-option.is-selected");
  if (selectedEl) selectedEl.scrollIntoView({ block: "nearest" });

  activeDropdown = {
    selectEl,
    wrap: entry.wrap,
    trigger: entry.trigger,
    menu,
    focusedIdx: selectedIdx,
  };
}

function enhanceCustomSelect(selectEl) {
  if (!selectEl || customSelectMap.has(selectEl)) return;
  const wrap = document.createElement("div");
  wrap.className = "j-select";
  if (selectEl.classList.contains("select-compact")) wrap.classList.add("j-select-compact");
  if (selectEl.classList.contains("select-device")) wrap.classList.add("j-select-device");

  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "j-select-trigger";
  trigger.setAttribute("aria-haspopup", "listbox");
  trigger.setAttribute("aria-expanded", "false");
  if (selectEl.getAttribute("aria-label")) {
    trigger.setAttribute("aria-label", selectEl.getAttribute("aria-label"));
  }
  trigger.innerHTML = `
    <span class="j-select-value"></span>
    <svg class="j-select-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <polyline points="6 9 12 15 18 9"></polyline>
    </svg>`;

  const valueEl = trigger.querySelector(".j-select-value");

  selectEl.parentNode.insertBefore(wrap, selectEl);
  wrap.appendChild(selectEl);
  wrap.appendChild(trigger);
  selectEl.classList.add("j-select-native");
  selectEl.tabIndex = -1;
  selectEl.setAttribute("aria-hidden", "true");

  customSelectMap.set(selectEl, { wrap, trigger, valueEl });
  syncCustomSelect(selectEl);

  trigger.addEventListener("click", (ev) => {
    ev.stopPropagation();
    openCustomDropdown(selectEl);
  });

  trigger.addEventListener("keydown", (ev) => {
    if (recordingShortcut) return;
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp" || ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      if (!activeDropdown || activeDropdown.selectEl !== selectEl) {
        openCustomDropdown(selectEl);
      }
    }
  });

  selectEl.addEventListener("change", () => syncCustomSelect(selectEl));
}

function enhanceAllCustomSelects() {
  document.querySelectorAll("select.select").forEach((sel) => enhanceCustomSelect(sel));
}

document.addEventListener("pointerdown", (ev) => {
  if (!activeDropdown) return;
  if (activeDropdown.menu.contains(ev.target) || activeDropdown.wrap.contains(ev.target)) return;
  closeOpenDropdown();
});

window.addEventListener("resize", () => closeOpenDropdown({ immediate: true }));
window.addEventListener("blur", () => closeOpenDropdown({ immediate: true }));
document.getElementById("setup-content")?.addEventListener(
  "scroll",
  () => {
    if (activeDropdown) closeOpenDropdown({ immediate: true });
  },
  { passive: true },
);

document.addEventListener("keydown", (ev) => {
  if (!activeDropdown || recordingShortcut) return;
  const items = Array.from(activeDropdown.menu.querySelectorAll(".j-select-option"));
  if (ev.key === "Escape") {
    ev.preventDefault();
    const trig = activeDropdown.trigger;
    closeOpenDropdown();
    trig.focus();
    return;
  }
  if (!items.length) return;
  if (ev.key === "ArrowDown" || ev.key === "ArrowUp" || ev.key === "Home" || ev.key === "End") {
    ev.preventDefault();
    let next = activeDropdown.focusedIdx;
    if (ev.key === "ArrowDown") next = (next + 1) % items.length;
    else if (ev.key === "ArrowUp") next = (next - 1 + items.length) % items.length;
    else if (ev.key === "Home") next = 0;
    else if (ev.key === "End") next = items.length - 1;
    activeDropdown.focusedIdx = next;
    items.forEach((el, i) => el.classList.toggle("is-focused", i === next));
    items[next].scrollIntoView({ block: "nearest" });
  } else if (ev.key === "Enter" || ev.key === " ") {
    ev.preventDefault();
    items[activeDropdown.focusedIdx]?.click();
  }
});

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

// ---------------------------------------------------------------------------
// Tema Claro / Escuro / Auto (sincronizado entre Painel, Tela do Jarvis e Notch)
// ---------------------------------------------------------------------------
const THEME_KEY = "jarvis.theme";
const THEME_CYCLE = ["dark", "light", "system"];
const THEME_LABEL = { dark: "Escuro", light: "Claro", system: "Auto" };
const darkQuery = window.matchMedia?.("(prefers-color-scheme: dark)");
let themeChannel = null;
try {
  themeChannel = new BroadcastChannel("jarvis-theme");
} catch {}

function readThemePref() {
  try {
    const v = localStorage.getItem(THEME_KEY);
    if (v === "light" || v === "system" || v === "dark") return v;
  } catch {}
  return "dark";
}

function resolveTheme(pref) {
  if (pref === "system") return darkQuery && !darkQuery.matches ? "light" : "dark";
  return pref;
}

function clearThemeAnim() {
  clearTimeout(applyTheme._t);
  applyTheme._t = null;
  document.documentElement.classList.remove("theme-anim");
}

function applyTheme(pref, { animate = false } = {}) {
  const root = document.documentElement;
  const resolved = resolveTheme(pref);
  const canAnimate = animate && !reduceMotion?.matches && !document.hidden && document.visibilityState === "visible";
  clearThemeAnim();
  if (canAnimate) {
    root.classList.add("theme-anim");
    applyTheme._t = setTimeout(clearThemeAnim, 320);
  }
  root.setAttribute("data-theme-pref", pref);
  root.setAttribute("data-theme", resolved);

  const glyph = document.getElementById("btn-theme-glyph");
  const btn = document.getElementById("btn-theme");
  if (glyph && btn) {
    glyph.textContent = pref === "dark" ? "☾" : pref === "light" ? "☀" : "Auto";
    btn.classList.toggle("is-auto", pref === "system");
    btn.title = `Tema: ${THEME_LABEL[pref]} — clique para alternar`;
  }
  const footLabel = document.getElementById("foot-theme-label");
  if (footLabel) footLabel.textContent = THEME_LABEL[pref];
}

function setThemePref(pref) {
  try {
    localStorage.setItem(THEME_KEY, pref);
  } catch {}
  applyTheme(pref, { animate: true });
  try {
    themeChannel?.postMessage({ type: "theme", pref });
  } catch {}
  void invokeTauri("set_window_theme", { theme: pref });
}

function cycleTheme() {
  const cur = readThemePref();
  const next = THEME_CYCLE[(THEME_CYCLE.indexOf(cur) + 1) % THEME_CYCLE.length];
  const btn = document.getElementById("btn-theme");
  if (btn && !reduceMotion?.matches) {
    btn.classList.remove("is-spinning");
    void btn.offsetWidth;
    btn.classList.add("is-spinning");
    setTimeout(() => btn.classList.remove("is-spinning"), 340);
  }
  setThemePref(next);
}

window.addEventListener("storage", (e) => {
  if (e.key === THEME_KEY) applyTheme(readThemePref(), { animate: true });
});
if (themeChannel) {
  themeChannel.onmessage = (e) => {
    if (e.data?.type === "theme") applyTheme(readThemePref(), { animate: true });
  };
}
darkQuery?.addEventListener?.("change", () => {
  if (readThemePref() === "system") applyTheme("system", { animate: true });
});

// ---------------------------------------------------------------------------
// Janela frameless: plataforma, semáforos nativos e controles Windows
// ---------------------------------------------------------------------------
function normalizePlatform(p) {
  const v = String(p || "").toLowerCase();
  if (v.startsWith("mac") || v === "darwin") return "macos";
  if (v.startsWith("win")) return "windows";
  if (v === "linux") return "linux";
  return "web";
}

async function initPlatformChrome() {
  const root = document.documentElement;
  const res = await invokeTauri("get_platform_chrome");
  if (res && typeof res === "object") {
    platformChrome = {
      platform: normalizePlatform(res.platform),
      nativeTrafficLights: Boolean(res.nativeTrafficLights),
      vibrancy: Boolean(res.vibrancy),
    };
  } else {
    platformChrome = { platform: "web", nativeTrafficLights: false, vibrancy: false };
  }
  const inTauri = Boolean(window.__TAURI__?.core?.invoke);
  root.setAttribute("data-platform", platformChrome.platform);
  root.setAttribute("data-traffic", platformChrome.nativeTrafficLights ? "native" : "none");
  root.setAttribute("data-vibrancy", platformChrome.vibrancy ? "true" : "false");
  // Botões próprios (Minimizar + Fechar) sempre que o shell não desenhar semáforos nativos
  root.setAttribute("data-win-controls", inTauri && !platformChrome.nativeTrafficLights ? "true" : "false");
}

document.getElementById("win-min").addEventListener("click", () => invokeTauri("window_minimize"));
document.getElementById("win-close").addEventListener("click", () => invokeTauri("window_close"));

// ---------------------------------------------------------------------------
// Modos da janela: Setup (720×660) ↔ Compacto (400×580)
// ---------------------------------------------------------------------------
function setWindowMode(mode, { fromUser = false } = {}) {
  if (mode !== "setup" && mode !== "compact") return;
  if (fromUser) userPickedMode = true;
  const app = document.getElementById("app");
  const changed = windowMode !== mode;
  windowMode = mode;
  // Evita congelar a animação de entrada no WebKit quando a janela está ocluída
  const occluded = document.hidden || document.visibilityState !== "visible";
  app.classList.toggle("no-anim", occluded);
  app.dataset.mode = mode;
  app.classList.remove("is-booting");

  const btn = document.getElementById("btn-mode");
  if (btn) {
    btn.textContent = mode === "setup" ? "Compacto" : "Configurar";
    btn.title = mode === "setup" ? "Alternar para o modo Compacto (⌘M)" : "Abrir a configuração completa (⌘M)";
  }
  if (changed) void invokeTauri("set_window_mode", { mode });
  schedulePermissionPolling();
}

function toggleWindowMode() {
  setWindowMode(windowMode === "compact" ? "setup" : "compact", { fromUser: true });
}

function openSetupStep(step) {
  setWindowMode("setup", { fromUser: true });
  setActiveStep(step);
}

let autoModeDecided = false;
function decideInitialMode() {
  if (userPickedMode || autoModeDecided) return;
  autoModeDecided = true;
  const ready = isPcReady(snapshot) && hasAnyMcpReady(snapshot) && Boolean(snapshot?.chrome?.connected);
  setWindowMode(ready ? "compact" : "setup");
  if (!ready) {
    // Abre direto no primeiro passo pendente
    if (!isPcReady(snapshot)) setActiveStep("pc", { silent: true });
    else if (!hasAnyMcpReady(snapshot)) setActiveStep("mcp", { silent: true });
    else setActiveStep("chrome", { silent: true });
  }
}

// ---------------------------------------------------------------------------
// Passos (tracinhos de progresso + transição em mola)
// ---------------------------------------------------------------------------
function setActiveStep(step, { silent = false } = {}) {
  const prevIdx = STEP_ORDER.indexOf(activeStep);
  const nextIdx = STEP_ORDER.indexOf(step);
  const dir = nextIdx >= prevIdx ? 1 : -1;
  activeStep = step;
  const occluded = document.hidden || document.visibilityState !== "visible";
  if (occluded) document.getElementById("app")?.classList.add("no-anim");

  document.querySelectorAll(".step-dash, .step-review").forEach((b) => {
    const active = b.dataset.step === step;
    b.classList.toggle("active", active);
    if (b.hasAttribute("role")) b.setAttribute("aria-selected", active ? "true" : "false");
  });
  document.querySelectorAll(".panel").forEach((p) => {
    const isTarget = p.id === `panel-${step}`;
    if (isTarget) {
      p.style.setProperty("--enter-x", silent ? "0px" : `${dir * 16}px`);
      if (!p.classList.contains("active")) {
        p.classList.add("active");
      }
    } else {
      p.classList.remove("active");
    }
  });

  const label = document.getElementById("step-progress-label");
  if (label) {
    label.textContent =
      step === "recordings"
        ? "Revisão de ações"
        : step === "stt"
          ? "Ditado por voz em tempo real"
          : `Passo ${nextIdx + 1} de 4 · ${STEP_NAMES[step]}`;
  }
  closeOpenDropdown({ immediate: true });
  if (recordingShortcut && step !== "stt") {
    void stopShortcutRecording({ restore: true });
  }
  const content = document.getElementById("setup-content");
  if (content && !silent) content.scrollTop = 0;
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

function setStepDone(step, done) {
  const dash = document.querySelector(`.step-dash[data-step="${step}"]`);
  if (dash) dash.classList.toggle("done", Boolean(done));
}

function computeGlobalState() {
  const pcOk = isPcReady(snapshot);
  const mcpOk = hasAnyMcpReady(snapshot);
  const chOk = Boolean(snapshot?.chrome?.connected);
  const running = hasActiveAutomation(snapshot);
  const paused = Boolean(snapshot?.chrome?.paused);
  if (running && !paused) return { key: "live", dot: "dot live", text: "Atuando agora", orb: "live" };
  if (paused) return { key: "paused", dot: "dot warn", text: "Pausado", orb: "paused" };
  if (pcOk && chOk) return { key: "ready", dot: "dot ok", text: "Pronto para uso", orb: "ready" };
  if (pcOk && mcpOk) return { key: "partial", dot: "dot ok", text: "Falta o Chrome", orb: "ready" };
  if (pcOk) return { key: "partial", dot: "dot ok", text: "PC liberado", orb: "ready" };
  if (snapshot?.desktop?.serviceOnline) return { key: "warn", dot: "dot warn", text: "Faltam permissões", orb: "warn" };
  return { key: "offline", dot: "dot", text: "Iniciando serviço", orb: "idle" };
}

function applyPanicButton(btn, { paused, running, filledWhenPaused }) {
  if (!btn) return;
  btn.classList.toggle("active-run", !paused && running);
  btn.classList.toggle("is-paused", paused);
  btn.classList.toggle("is-filled", Boolean(filledWhenPaused && paused));
  btn.textContent = paused ? "Iniciar" : running ? "Parar agora" : "Parar";
  btn.title = paused ? "Retomar todas as automações do Jarvis" : "Parar todas as automações agora";
}

function renderTopStatus() {
  if (!snapshot) return;
  const pcOk = isPcReady(snapshot);
  const mcpOk = hasAnyMcpReady(snapshot);
  const chOk = Boolean(snapshot.chrome?.connected);
  const waOk = Boolean(snapshot.whatsapp?.connected);
  const running = hasActiveAutomation(snapshot);
  const paused = Boolean(snapshot.chrome?.paused);

  setStepDone("pc", pcOk);
  setStepDone("mcp", mcpOk);
  setStepDone("chrome", chOk);
  setStepDone("whatsapp", waOk);

  const state = computeGlobalState();
  const globalDot = document.getElementById("global-dot");
  const globalText = document.getElementById("global-status-text");
  globalDot.className = state.dot;
  globalText.textContent = state.text;
  document.getElementById("orb-setup").dataset.state = state.orb;
  document.getElementById("orb-compact").dataset.state = state.orb;

  applyPanicButton(document.getElementById("btn-panic-top"), { paused, running, filledWhenPaused: false });
  applyPanicButton(document.getElementById("btn-panic-compact"), { paused, running, filledWhenPaused: true });

  const recCount = snapshot.recordings?.sessions?.length || 0;
  const recBadge = document.getElementById("rec-count-badge");
  if (recBadge) {
    recBadge.textContent = String(recCount);
    recBadge.classList.toggle("hidden", recCount === 0);
  }
  const footCount = document.getElementById("foot-rec-count");
  if (footCount) footCount.textContent = `(${recCount})`;

  renderCompact(state);
}

// ---------------------------------------------------------------------------
// Modo Compacto: Hero + conexões + atividade + aprovação inline
// ---------------------------------------------------------------------------
function renderCompact(state = computeGlobalState()) {
  if (!snapshot) return;
  const pcOk = isPcReady(snapshot);
  const chOk = Boolean(snapshot.chrome?.connected);
  const wa = snapshot.whatsapp;
  const waOk = Boolean(wa?.connected);
  const liveCount = snapshot.connectedMcpClients?.length || 0;

  document.getElementById("hero-title").textContent = state.text;
  let sub = "";
  if (state.key === "live") {
    sub = liveStepLabel || snapshot.chrome?.activeAgentTab?.label || "Sua IA está operando agora";
  } else if (state.key === "paused") {
    sub = "Toque em Iniciar para retomar";
  } else if (state.key === "ready") {
    sub = liveCount > 0 ? `${liveCount === 1 ? "1 IA conectada" : `${liveCount} IAs conectadas`} · PC e Chrome prontos` : "PC e Chrome prontos para sua IA";
  } else if (state.key === "offline") {
    sub = "Conectando ao serviço local";
  } else {
    sub = "Toque em uma conexão abaixo para concluir";
  }
  document.getElementById("hero-sub").textContent = sub;

  const setConn = (id, ok, warn, text) => {
    const dot = document.getElementById(`conn-dot-${id}`);
    const st = document.getElementById(`conn-state-${id}`);
    if (dot) dot.className = `conn-dot${ok ? " ok" : warn ? " warn" : ""}`;
    if (st) st.textContent = text;
  };
  const perms = snapshot.desktop?.permissions;
  setConn(
    "pc",
    pcOk,
    !pcOk && Boolean(snapshot.desktop?.serviceOnline),
    pcOk ? "Liberado" : snapshot.desktop?.serviceOnline ? (perms?.platform === "darwin" ? "Liberar permissões" : "Pendente") : "Offline",
  );
  setConn("chrome", chOk, false, chOk ? `Conectado · ${snapshot.chrome?.tabCount || 0} abas` : "Ativar extensão");
  setConn(
    "wa",
    waOk,
    false,
    waOk ? `Conectado · ${wa?.allowSend ? "Ler e responder" : "Só ler mensagens"}` : "Opcional",
  );
  const stt = snapshot.stt;
  const sttModels = stt?.models || [];
  const isCloud = stt?.config?.provider === "cloud_deepgram";
  const sttReady = isCloud ? Boolean(stt?.cloudKeyConfigured) : sttModels.some((m) => m.downloaded);
  const sttLiveNow = stt?.state === "listening" || stt?.state === "transcribing";
  setConn(
    "stt",
    Boolean(stt?.config?.enabled && sttReady && stt?.binaryFound),
    Boolean(stt?.downloadingModelId || stt?.state === "loading_model"),
    sttLiveNow
      ? "Ouvindo ao vivo..."
      : stt?.downloadingModelId
        ? `Baixando ${stt.downloadProgress || 0}%`
        : sttReady
          ? `${isCloud ? "Deepgram" : "Local"} · ${formatShortcutLabel(stt?.config?.shortcut || "Alt+Space")}`
          : isCloud
            ? "Configurar chave"
            : "Baixar modelo",
  );

  renderCompactApproval();
  renderActivity();
}

function renderCompactApproval() {
  const box = document.getElementById("compact-approval");
  const pa = snapshot?.desktop?.pendingApproval;
  const show = Boolean(pa && pa.status === "pending");
  box.classList.toggle("hidden", !show);
  if (!show) {
    if (approvalTicker) {
      clearInterval(approvalTicker);
      approvalTicker = null;
    }
    return;
  }
  document.getElementById("compact-approval-text").textContent = `${pa.appName} — ${pa.actionSummary || pa.reason || ""}`;
  const tick = () => {
    const cur = snapshot?.desktop?.pendingApproval;
    if (!cur || cur.status !== "pending") return;
    const total = Math.max(1, (cur.expiresAt || 0) - (cur.createdAt || 0));
    const left = Math.max(0, (cur.expiresAt || 0) - Date.now());
    const frac = cur.expiresAt ? Math.min(1, left / total) : 1;
    const ring = document.getElementById("compact-ring");
    ring.style.strokeDashoffset = String(94.25 * (1 - frac));
    ring.classList.toggle("low", frac < 0.3);
    document.getElementById("compact-ring-secs").textContent = cur.expiresAt ? String(Math.ceil(left / 1000)) : "--";
  };
  tick();
  if (!approvalTicker) approvalTicker = setInterval(tick, 250);
}

function actionGlyph(status) {
  if (status === "done") return { cls: "done", txt: "✓" };
  if (status === "running") return { cls: "running", txt: "" };
  if (status === "error") return { cls: "error", txt: "✕" };
  return { cls: "wait", txt: "" };
}

const SOURCE_LABEL = { chrome: "Chrome", desktop: "PC", whatsapp: "WhatsApp", harness: "IA" };

function renderActivity() {
  const list = document.getElementById("activity-list");
  const nowEl = document.getElementById("activity-now");
  if (!list) return;
  const items = actionLogs.slice(0, 12);
  if (items.length === 0) {
    list.innerHTML = `<li class="activity-empty">Assim que sua IA usar o Jarvis, cada passo aparece aqui ao vivo.</li>`;
    nowEl.textContent = liveStepLabel || "Sem ações recentes";
    return;
  }
  const running = items.find((a) => a.status === "running");
  nowEl.textContent = running ? running.summary : liveStepLabel || "Em espera";
  list.innerHTML = items
    .map((a) => {
      const g = actionGlyph(a.status);
      const dur =
        typeof a.durationMs === "number"
          ? `${(a.durationMs / 1000).toFixed(a.durationMs < 10_000 ? 1 : 0)} s`
          : a.status === "running"
            ? "…"
            : a.status === "awaiting_approval"
              ? "aguarda"
              : "";
      const src = a.source ? SOURCE_LABEL[a.source] || "" : "";
      const title = a.error ? `${a.summary} — ${a.error}` : a.summary;
      return `
        <li class="activity-item" data-id="${esc(a.id)}" title="${esc(title)}">
          <span class="act-glyph ${g.cls}">${g.txt}</span>
          <span class="act-text">${esc(a.summary)}${src ? `<small>${esc(src)}</small>` : ""}</span>
          <span class="act-dur">${esc(dur)}</span>
        </li>`;
    })
    .join("");
}

async function loadActions() {
  try {
    const res = await api("/api/actions");
    actionLogs = Array.isArray(res.actions) ? res.actions : [];
    actionLogs.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    renderActivity();
  } catch {}
}

function upsertAction(entry) {
  if (!entry?.id) return;
  const idx = actionLogs.findIndex((x) => x.id === entry.id);
  if (idx >= 0) actionLogs[idx] = entry;
  else actionLogs.unshift(entry);
  if (actionLogs.length > 60) actionLogs.length = 60;
  renderActivity();
}

// ---------------------------------------------------------------------------
// Passo 1 — Permissões do PC
// ---------------------------------------------------------------------------
function renderPcSection() {
  if (!snapshot?.desktop) return;
  const d = snapshot.desktop;
  const p = d.permissions || {};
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

  // Máximo 1 CTA preenchido no viewport do Passo 1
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
          <div class="row-sub">Permite enxergar a janela certa e mostrar tudo na Tela do Jarvis.</div>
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

// ---------------------------------------------------------------------------
// Passo 2 — Conectar sua IA
// ---------------------------------------------------------------------------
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

  // Máximo 1 CTA preenchido no Passo 2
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

// ---------------------------------------------------------------------------
// Passo 3 — Google Chrome
// ---------------------------------------------------------------------------
function renderChromeSection() {
  if (!snapshot) return;
  const ch = snapshot.chrome;
  const pill = document.getElementById("chrome-state-pill");
  pill.textContent = ch.connected ? `Conectado (${ch.tabCount} abas)` : "Aguardando";
  pill.className = `state-tag ${ch.connected ? "state-ok" : "state-amber"}`;

  document.getElementById("ext-dir-label").textContent = snapshot.extensionDir || "";
  document.getElementById("check-allow-js").checked = Boolean(ch.permissions?.allowJsEval);
  const ta = document.getElementById("ta-denylist");
  if (document.activeElement !== ta) ta.value = (ch.permissions?.denylist || []).join("\n");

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
    syncCustomSelect(selectEl);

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

  // Caixa ao vivo: visível só enquanto roda, em erro ou recém-finalizada nesta sessão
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

  // Lista técnica completa de bridges fica no <details> recolhido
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

// ---------------------------------------------------------------------------
// Passo 4 — WhatsApp
// ---------------------------------------------------------------------------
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

// ---------------------------------------------------------------------------
// Revisão (gravações)
// ---------------------------------------------------------------------------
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

// ---------------------------------------------------------------------------
// Ditado por Voz Local (Real-Time STT)
// ---------------------------------------------------------------------------
function formatShortcutLabel(spec) {
  const isMac = platformChrome.platform === "macos" || /Mac/i.test(navigator.userAgent || "");
  return String(spec || "Alt+Space")
    .split("+")
    .map((p) => {
      const l = p.trim().toLowerCase();
      if (l === "rightoption" || l === "rightalt" || l === "altright") return isMac ? "⌥ Option Dir" : "Alt Dir";
      if (l === "leftoption" || l === "leftalt" || l === "altleft") return isMac ? "⌥ Option Esq" : "Alt Esq";
      if (l === "leftcontrol" || l === "leftctrl" || l === "controlleft") return isMac ? "⌃ Control Esq" : "Ctrl Esq";
      if (l === "rightcontrol" || l === "rightctrl" || l === "controlright") return isMac ? "⌃ Control Dir" : "Ctrl Dir";
      if (l === "leftcommand" || l === "leftcmd" || l === "leftsuper" || l === "metaleft") return isMac ? "⌘ Cmd Esq" : "Win Esq";
      if (l === "rightcommand" || l === "rightcmd" || l === "rightsuper" || l === "metaright") return isMac ? "⌘ Cmd Dir" : "Win Dir";
      if (l === "leftshift" || l === "shiftleft") return isMac ? "⇧ Shift Esq" : "Shift Esq";
      if (l === "rightshift" || l === "shiftright") return isMac ? "⇧ Shift Dir" : "Shift Dir";
      if (l === "fn" || l === "globe" || l === "function") return isMac ? "🌐 Fn" : "Fn";
      if (l === "alt" || l === "option" || l === "opt") return isMac ? "⌥" : "Alt";
      if (l === "super" || l === "cmd" || l === "command" || l === "meta" || l === "win") return isMac ? "⌘" : "Win";
      if (l === "ctrl" || l === "control") return isMac ? "⌃" : "Ctrl";
      if (l === "shift") return isMac ? "⇧" : "Shift";
      if (l === "space") return "Space";
      if (l === "backquote") return "`";
      if (l === "minus") return "-";
      if (l === "equal") return "=";
      if (l === "bracketleft") return "[";
      if (l === "bracketright") return "]";
      return p.trim().toUpperCase();
    })
    .join(" + ");
}

function renderSttLiveOnly() {
  const stt = snapshot?.stt;
  if (!stt) return;
  const live = stt.live;
  const listening = stt.state === "listening" || stt.state === "transcribing";
  const box = document.getElementById("stt-live-box");
  const dot = document.getElementById("stt-live-dot");
  const title = document.getElementById("stt-live-title");
  const meter = document.getElementById("stt-meter-fill");
  const preview = document.getElementById("stt-live-preview");
  const btn = document.getElementById("btn-stt-toggle-live");
  const badge = document.getElementById("stt-dot-badge");

  if (badge) badge.classList.toggle("hidden", !listening);
  if (box) box.classList.toggle("is-listening", listening);
  if (dot) {
    const isCloud = stt.config?.provider === "cloud_deepgram";
    const isReady = isCloud ? Boolean(stt.cloudKeyConfigured) : (stt.models || []).some((m) => m.downloaded);
    dot.className = `stt-live-dot${listening ? " listening" : isReady && stt.config?.enabled ? " ready" : " warn"}`;
  }
  if (title) {
    const isCloud = stt.config?.provider === "cloud_deepgram";
    if (stt.state === "listening") title.textContent = isCloud ? "Ouvindo via Deepgram (ao vivo)..." : "Ouvindo e transcrevendo localmente...";
    else if (stt.state === "transcribing") title.textContent = "Finalizando transcrição...";
    else if (stt.state === "loading_model") title.textContent = "Carregando modelo local na memória...";
    else if (stt.state === "downloading") title.textContent = stt.downloadMessage || "Baixando modelo...";
    else if (!stt.binaryFound) title.textContent = "Binário jarvis-stt não compilado";
    else if (isCloud && !stt.cloudKeyConfigured) title.textContent = "Adicione sua chave Deepgram abaixo para começar";
    else if (!isCloud && !(stt.models || []).some((m) => m.downloaded)) title.textContent = "Baixe um modelo local abaixo para começar";
    else title.textContent = stt.config?.enabled ? `Pronto para ditar (${isCloud ? `Deepgram ${stt.config?.cloudModel || "nova-3"}` : "Local"})` : "Ditado pausado";
  }
  if (meter) {
    const pct = listening && live ? Math.min(100, Math.round((live.level || 0) * 100)) : 0;
    meter.style.width = `${pct}%`;
  }
  if (btn) {
    btn.textContent = listening ? "Parar ditado" : "Testar ditado";
    btn.className = listening ? "btn-danger btn-sm" : "btn-primary btn-sm";
  }
  if (preview) {
    if (listening && live) {
      const c = String(live.committedText || "").trim();
      const l = String(live.liveText || "").trim();
      if (c || l) {
        preview.innerHTML = `${c ? `<span class="stt-committed">${esc(c)}</span>` : ""}${l ? `${c ? " " : ""}<span class="stt-interim">${esc(l)}</span>` : ""}`;
      } else {
        const isCloud = stt.config?.provider === "cloud_deepgram";
        preview.textContent = isCloud
          ? `Fale agora — streaming ao vivo via Deepgram ${stt.config?.cloudModel || "nova-3"}...`
          : "Fale agora — transcrevendo localmente em tempo real...";
      }
      preview.scrollTop = preview.scrollHeight;
    } else if (stt.history?.length) {
      preview.innerHTML = `<span class="stt-committed">${esc(stt.history[0].text)}</span>`;
    } else {
      preview.textContent =
        "Pressione o atalho em qualquer aplicativo (Chrome, WhatsApp, Antigravity, Slack…) para ver as palavras surgindo ao vivo e sendo coladas no cursor.";
    }
  }
}

function renderSttSection() {
  const stt = snapshot?.stt;
  if (!stt) return;
  const cfg = stt.config || {};
  const models = stt.models || [];
  const isCloud = cfg.provider === "cloud_deepgram";
  const hasModel = models.some((m) => m.downloaded);
  const pill = document.getElementById("stt-state-pill");

  if (pill) {
    if (stt.state === "listening") {
      pill.textContent = "Ouvindo ao vivo";
      pill.className = "state-tag state-ok";
    } else if (stt.state === "transcribing") {
      pill.textContent = "Transcrevendo...";
      pill.className = "state-tag state-ok";
    } else if (stt.state === "downloading") {
      pill.textContent = `Baixando ${stt.downloadProgress || 0}%`;
      pill.className = "state-tag state-amber";
    } else if (stt.state === "loading_model") {
      pill.textContent = "Carregando modelo...";
      pill.className = "state-tag state-amber";
    } else if (!stt.binaryFound) {
      pill.textContent = "Sem binário STT";
      pill.className = "state-tag state-amber";
    } else if (isCloud) {
      if (!stt.cloudKeyConfigured) {
        pill.textContent = "Chave pendente";
        pill.className = "state-tag state-amber";
      } else if (cfg.enabled) {
        pill.textContent = `Deepgram ${cfg.cloudModel || "nova-3"} ✓`;
        pill.className = "state-tag state-ok";
      } else {
        pill.textContent = "Desativado";
        pill.className = "state-tag";
      }
    } else if (!hasModel) {
      pill.textContent = "Modelo pendente";
      pill.className = "state-tag state-amber";
    } else if (cfg.enabled) {
      pill.textContent = stt.loadedModelId ? "Local (em memória)" : "Local pronto";
      pill.className = "state-tag state-ok";
    } else {
      pill.textContent = "Desativado";
      pill.className = "state-tag";
    }
  }

  // Provider toggle UI (Nuvem Deepgram vs Local Offline)
  const btnCloud = document.getElementById("btn-stt-provider-cloud");
  const btnLocal = document.getElementById("btn-stt-provider-local");
  if (btnCloud) {
    btnCloud.classList.toggle("selected", isCloud);
    btnCloud.setAttribute("aria-checked", isCloud ? "true" : "false");
  }
  if (btnLocal) {
    btnLocal.classList.toggle("selected", !isCloud);
    btnLocal.setAttribute("aria-checked", !isCloud ? "true" : "false");
  }
  document.getElementById("stt-cloud-section")?.classList.toggle("hidden", !isCloud);
  document.getElementById("stt-local-section")?.classList.toggle("hidden", isCloud);

  const cloudModelSel = document.getElementById("select-stt-cloud-model");
  if (cloudModelSel && cfg.cloudModel) {
    cloudModelSel.value = cfg.cloudModel;
    syncCustomSelect(cloudModelSel);
  }

  const keyBadge = document.getElementById("stt-cloud-key-badge");
  const keySub = document.getElementById("stt-cloud-key-sub");
  const btnClearKey = document.getElementById("btn-stt-clear-cloud-key");
  if (keyBadge) {
    if (stt.cloudKeyConfigured) {
      const srcMap = {
        saved: `Salva (${stt.cloudKeyMasked || "OK"}) ✓`,
        gemini_env: `Detectada em ~/.gemini/.env (${stt.cloudKeyMasked || "OK"}) ✓`,
        env: `Detectada no ambiente (${stt.cloudKeyMasked || "OK"}) ✓`,
      };
      keyBadge.textContent = srcMap[stt.cloudKeySource] || "Configurada ✓";
      keyBadge.className = "row-status ok";
    } else {
      keyBadge.textContent = "Não configurada";
      keyBadge.className = "row-status warn";
    }
  }
  if (keySub) {
    keySub.textContent = stt.cloudKeyConfigured
      ? "Pronta para streaming em tempo real com Deepgram. Você pode sobrescrever a chave abaixo se quiser."
      : "Cole sua DEEPGRAM_API_KEY abaixo (ou configure no ~/.gemini/.env) para usar Deepgram Nova-3 em tempo real.";
  }
  if (btnClearKey) {
    btnClearKey.classList.toggle("hidden", stt.cloudKeySource !== "saved");
  }

  const errBanner = document.getElementById("stt-error-banner");
  const errText = document.getElementById("stt-error-text");
  if (errBanner && errText) {
    const hasErr = Boolean(stt.error);
    errBanner.classList.toggle("hidden", !hasErr);
    if (hasErr) errText.textContent = stt.error;
  }

  const chip = document.getElementById("stt-shortcut-chip");
  if (chip) chip.textContent = formatShortcutLabel(cfg.shortcut || "Alt+Space");

  const enabledEl = document.getElementById("toggle-stt-enabled");
  if (enabledEl) enabledEl.checked = Boolean(cfg.enabled);

  const preserveEl = document.getElementById("toggle-stt-preserve-clip");
  if (preserveEl) preserveEl.checked = Boolean(cfg.preserveClipboard);

  const scSel = document.getElementById("select-stt-shortcut");
  if (scSel && cfg.shortcut) {
    const exists = Array.from(scSel.options).some((o) => o.value === cfg.shortcut);
    if (!exists) {
      const opt = document.createElement("option");
      opt.value = cfg.shortcut;
      opt.textContent = `${formatShortcutLabel(cfg.shortcut)} (Personalizado)`;
      scSel.appendChild(opt);
    }
    scSel.value = cfg.shortcut;
    syncCustomSelect(scSel);
  }

  const trigSel = document.getElementById("select-stt-trigger");
  if (trigSel && cfg.triggerMode) {
    trigSel.value = cfg.triggerMode;
    syncCustomSelect(trigSel);
  }

  const pasteSel = document.getElementById("select-stt-paste");
  if (pasteSel && cfg.pasteMode) {
    pasteSel.value = cfg.pasteMode;
    syncCustomSelect(pasteSel);
  }

  const langSel = document.getElementById("select-stt-lang");
  if (langSel && cfg.language) {
    langSel.value = cfg.language;
    syncCustomSelect(langSel);
  }

  const devSel = document.getElementById("select-stt-device");
  if (devSel) {
    const devs = stt.devices || [];
    const current = cfg.inputDevice || "";
    const opts = [`<option value="">Microfone padrão do sistema</option>`].concat(
      devs.map((d) => `<option value="${esc(d)}">${esc(d)}</option>`),
    );
    if (current && !devs.includes(current)) {
      opts.push(`<option value="${esc(current)}">${esc(current)}</option>`);
    }
    devSel.innerHTML = opts.join("");
    devSel.value = current;
    syncCustomSelect(devSel);
  }

  const vocabTa = document.getElementById("ta-stt-vocab");
  if (vocabTa && document.activeElement !== vocabTa) {
    vocabTa.value = cfg.customVocabulary || "";
  }

  // Models list
  const modelsList = document.getElementById("stt-models-list");
  if (modelsList) {
    modelsList.innerHTML = models
      .map((m) => {
        const isSelected = cfg.modelId === m.id;
        const isLoaded = stt.loadedModelId === m.id;
        const isDl = Boolean(m.downloading);
        const recBadge = m.recommendedForPtBr ? `<span class="stt-badge-rec">Recomendado PT-BR</span>` : "";
        const progressHtml = isDl
          ? `<div class="stt-progress-bar"><div class="stt-progress-fill" style="width:${m.downloadProgress || 0}%"></div></div>`
          : "";
        let actions = "";
        if (isDl) {
          actions = `
            <span class="row-status warn">${m.downloadProgress || 0}%</span>
            <button class="btn-danger btn-sm" data-stt-cancel-dl="1" type="button">Cancelar</button>`;
        } else if (m.downloaded) {
          actions = `
            ${isSelected ? `<span class="row-status ok">${isLoaded ? "Ativo ✓" : "Selecionado"}</span>` : `<button class="btn-primary btn-sm" data-stt-select-model="${esc(m.id)}" type="button">Usar</button>`}
            <button class="btn-ghost btn-sm" data-stt-delete-model="${esc(m.id)}" type="button">Remover</button>`;
        } else {
          const sizeLabel = m.sizeMb >= 1024 ? `${(m.sizeMb / 1024).toFixed(1)} GB` : `${m.sizeMb} MB`;
          actions = `<button class="btn-primary btn-sm" data-stt-download-model="${esc(m.id)}" ${stt.downloadingModelId ? "disabled" : ""} type="button">Baixar (${sizeLabel})</button>`;
        }
        return `
          <div class="list-row">
            <div class="row-meta">
              <div class="row-title">${esc(m.name)}${recBadge}</div>
              <div class="row-sub">${esc(m.description)} · <span class="mono">${esc(m.license)}</span></div>
              ${progressHtml}
            </div>
            <div class="inline-actions">${actions}</div>
          </div>`;
      })
      .join("");
  }

  // History list
  const histEl = document.getElementById("stt-history-list");
  if (histEl) {
    const hist = stt.history || [];
    if (hist.length === 0) {
      histEl.innerHTML = `<div class="list-row"><span class="desc-sm">Nenhuma transcrição ainda. Aperte ${esc(formatShortcutLabel(cfg.shortcut || "Alt+Space"))} e comece a falar.</span></div>`;
    } else {
      histEl.innerHTML = hist
        .slice(0, 12)
        .map(
          (h) => `
          <div class="list-row">
            <div class="row-meta">
              <div class="row-title">${esc(h.text.slice(0, 120))}${h.text.length > 120 ? "…" : ""}</div>
              <div class="row-sub">${new Date(h.timestamp).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })} · ${formatMs(h.durationMs)}${h.pasted ? " · colado no cursor" : " · copiado"}</div>
            </div>
            <button class="btn-ghost btn-sm" data-stt-copy="${esc(h.id)}" type="button">Copiar</button>
          </div>`,
        )
        .join("");
    }
  }

  renderSttLiveOnly();
}

function renderAll() {
  renderTopStatus();
  renderPcSection();
  renderMcpSection();
  renderChromeSection();
  renderWhatsAppSection();
  renderSttSection();
  renderRecordingsSection();
}

function schedulePermissionPolling() {
  if (permPollTimer) {
    clearTimeout(permPollTimer);
    permPollTimer = null;
  }
  if (!snapshot || windowMode !== "setup" || activeStep !== "pc" || isPcReady(snapshot) || document.hidden) {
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
      } else if (msg.type === "stt_updated") {
        snapshot.stt = msg.stt;
        renderTopStatus();
        renderSttSection();
      } else if (msg.type === "stt_live") {
        if (snapshot.stt) {
          snapshot.stt.live = msg.live;
          snapshot.stt.state = msg.state;
          renderSttLiveOnly();
          renderCompact();
        }
      } else if (msg.type === "mcp_client_connected") {
        snapshot.connectedMcpClients = msg.clients;
        void loadSnapshot();
      } else if (msg.type === "action_log") {
        upsertAction(msg.entry);
      }
    } catch {}
  };
  ws.onclose = () => setTimeout(connectWs, 2500);
}

// Canal /ws/pip: rótulo do passo ao vivo para o Hero e a linha "Agora"
function connectPipWs() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  pipWs = new WebSocket(`${proto}//${location.host}/ws/pip`);
  pipWs.onmessage = (ev) => {
    try {
      const msg = JSON.parse(String(ev.data));
      if (msg.type === "pip_status") {
        liveStepLabel = msg.active && !msg.paused ? String(msg.stepLabel || "") : "";
        if (snapshot) renderCompact();
      }
    } catch {}
  };
  pipWs.onclose = () => setTimeout(connectPipWs, 3000);
}

// ---------------------------------------------------------------------------
// Navegação, titlebar e atalhos
// ---------------------------------------------------------------------------
document.querySelectorAll(".step-dash, .step-review, [data-step-jump]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const target = btn.dataset.step || btn.dataset.stepJump;
    if (target) setActiveStep(target);
  });
});

document.querySelectorAll("[data-open-step]").forEach((btn) => {
  btn.addEventListener("click", () => openSetupStep(btn.dataset.openStep));
});

document.getElementById("btn-theme").addEventListener("click", cycleTheme);
document.getElementById("foot-theme").addEventListener("click", cycleTheme);
document.getElementById("btn-mode").addEventListener("click", toggleWindowMode);
document.getElementById("foot-setup").addEventListener("click", () => openSetupStep(activeStep === "recordings" ? "pc" : activeStep));
document.getElementById("foot-review").addEventListener("click", () => openSetupStep("recordings"));

document.addEventListener("visibilitychange", () => {
  clearThemeAnim();
  if (!document.hidden) document.getElementById("app")?.classList.remove("no-anim");
  schedulePermissionPolling();
});
window.addEventListener("focus", () => {
  clearThemeAnim();
  document.getElementById("app")?.classList.remove("no-anim");
});

// ---------------------------------------------------------------------------
// Gravador interativo de atalho global de ditado (suporta modificadores puros)
// ---------------------------------------------------------------------------
const MODIFIER_CODE_TO_SINGLE = {
  ControlLeft: "LeftControl",
  ControlRight: "RightControl",
  AltLeft: "LeftOption",
  AltRight: "RightOption",
  MetaLeft: "LeftCommand",
  MetaRight: "RightCommand",
  ShiftLeft: "LeftShift",
  ShiftRight: "RightShift",
};

const MODIFIER_CODE_TO_GROUP = {
  ControlLeft: "Ctrl",
  ControlRight: "Ctrl",
  AltLeft: "Alt",
  AltRight: "Alt",
  MetaLeft: "Super",
  MetaRight: "Super",
  ShiftLeft: "Shift",
  ShiftRight: "Shift",
};

const MODIFIER_KEYS_SET = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "OS"]);
const BARE_ALLOWED_CODES = new Set([
  "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
  "F13", "F14", "F15", "F16", "F17", "F18", "F19", "F20",
]);

function normalizeRegularKeyCode(e) {
  const code = e.code || "";
  if (code === "Space" || e.key === " ") return "Space";
  if (code.startsWith("Key") && code.length === 4) return code.slice(3);
  if (code.startsWith("Digit") && code.length === 6) return code.slice(5);
  if (/^F([1-9]|1[0-9]|20)$/.test(code)) return code;
  const passthrough = new Set([
    "Enter", "Tab", "Backspace", "Delete", "Backquote", "Minus", "Equal",
    "BracketLeft", "BracketRight", "Backslash", "Semicolon", "Quote",
    "Comma", "Period", "Slash", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
  ]);
  if (passthrough.has(code)) return code;
  if (e.key && e.key.length === 1 && /^[a-z0-9]$/i.test(e.key)) return e.key.toUpperCase();
  return null;
}

function buildModifierOnlyCombo(modCodesSet) {
  const codes = Array.from(modCodesSet).filter((c) => c in MODIFIER_CODE_TO_SINGLE);
  if (codes.length === 0) return null;
  if (codes.length === 1) return MODIFIER_CODE_TO_SINGLE[codes[0]];
  const groups = new Set(codes.map((c) => MODIFIER_CODE_TO_GROUP[c]));
  const ordered = ["Super", "Ctrl", "Alt", "Shift"].filter((g) => groups.has(g));
  return ordered.length >= 2 ? ordered.join("+") : MODIFIER_CODE_TO_SINGLE[codes[0]];
}

function renderRecorderKeys(tokens, hintText, isWarn = false) {
  const keysEl = document.getElementById("stt-recorder-keys");
  const hintEl = document.getElementById("stt-recorder-hint");
  if (keysEl) {
    if (!tokens || tokens.length === 0) {
      keysEl.innerHTML = `<span class="stt-recorder-placeholder">Aperte o atalho desejado...</span>`;
    } else {
      keysEl.innerHTML = tokens
        .map((t) => `<kbd class="keycap">${esc(t)}</kbd>`)
        .join(`<span class="keycap-plus">+</span>`);
    }
  }
  if (hintEl && typeof hintText === "string") {
    hintEl.textContent = hintText;
    hintEl.classList.toggle("is-warn", isWarn);
  }
}

async function startShortcutRecording() {
  if (recordingShortcut) return;
  closeOpenDropdown({ immediate: true });
  recordingShortcut = true;
  recorderActiveMods = new Set();
  recorderPeakMods = new Set();
  recorderCapturedKey = false;

  const btn = document.getElementById("btn-stt-record-shortcut");
  const box = document.getElementById("stt-shortcut-recorder");
  if (btn) {
    btn.blur();
    btn.textContent = "Ouvindo...";
    btn.classList.add("stt-recording-shortcut");
  }
  if (box) box.classList.remove("hidden");
  renderRecorderKeys(
    [],
    "Aceita tecla modificadora sozinha (⌃ Control, ⌥ Option), pares (⌃ + ⌥) ou combinações (⌥ + Space). Esc cancela.",
  );

  // Pausa temporariamente o atalho global no SO para não interceptar nem disparar ditado durante a gravação
  await invokeTauri("set_stt_shortcut", { shortcut: "", enabled: false });
}

async function stopShortcutRecording({ restore = false } = {}) {
  if (!recordingShortcut) return;
  recordingShortcut = false;
  recorderActiveMods.clear();
  recorderPeakMods.clear();
  recorderCapturedKey = false;

  const btn = document.getElementById("btn-stt-record-shortcut");
  const box = document.getElementById("stt-shortcut-recorder");
  if (btn) {
    btn.textContent = "Gravar";
    btn.classList.remove("stt-recording-shortcut");
  }
  if (box) box.classList.add("hidden");

  if (restore && snapshot?.stt?.config) {
    const cfg = snapshot.stt.config;
    await invokeTauri("set_stt_shortcut", {
      shortcut: cfg.shortcut || "Alt+Space",
      enabled: Boolean(cfg.enabled),
    });
  }
}

function flashShortcutSaved() {
  const chip = document.getElementById("stt-shortcut-chip");
  if (!chip) return;
  chip.classList.remove("is-saved");
  void chip.offsetWidth;
  chip.classList.add("is-saved");
  setTimeout(() => chip.classList.remove("is-saved"), 750);
}

window.addEventListener(
  "keydown",
  (e) => {
    if (!recordingShortcut) return;
    e.preventDefault();
    e.stopPropagation();

    if (e.key === "Escape" && recorderActiveMods.size === 0 && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
      void stopShortcutRecording({ restore: true });
      return;
    }

    const isModifier = MODIFIER_KEYS_SET.has(e.key) || e.code in MODIFIER_CODE_TO_SINGLE;
    if (isModifier) {
      const modCode = e.code in MODIFIER_CODE_TO_SINGLE
        ? e.code
        : e.key === "Control"
          ? "ControlLeft"
          : e.key === "Alt"
            ? "AltLeft"
            : e.key === "Meta"
              ? "MetaLeft"
              : e.key === "Shift"
                ? "ShiftLeft"
                : null;
      if (modCode) {
        recorderActiveMods.add(modCode);
        recorderPeakMods.add(modCode);
        const previewCombo = buildModifierOnlyCombo(recorderPeakMods);
        if (previewCombo) {
          renderRecorderKeys(
            formatShortcutLabel(previewCombo).split(" + "),
            "Solte agora para usar só modificador, ou aperte mais uma tecla...",
          );
        }
      }
      return;
    }

    const regularKey = normalizeRegularKeyCode(e);
    if (!regularKey) {
      renderRecorderKeys([], "Tecla não suportada. Tente Control, Option, F5 ou uma combinação com Space/letra.", true);
      return;
    }

    const hasMod = e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || recorderActiveMods.size > 0;
    if (!hasMod && !BARE_ALLOWED_CODES.has(regularKey)) {
      renderRecorderKeys(
        [regularKey],
        "Para letras/Space, combine com ⌃, ⌥, ⌘ ou ⇧ — ou solte uma tecla modificadora pura.",
        true,
      );
      return;
    }

    const parts = [];
    if (e.metaKey || recorderActiveMods.has("MetaLeft") || recorderActiveMods.has("MetaRight")) parts.push("Super");
    if (e.ctrlKey || recorderActiveMods.has("ControlLeft") || recorderActiveMods.has("ControlRight")) parts.push("Ctrl");
    if (e.altKey || recorderActiveMods.has("AltLeft") || recorderActiveMods.has("AltRight")) parts.push("Alt");
    if (e.shiftKey || recorderActiveMods.has("ShiftLeft") || recorderActiveMods.has("ShiftRight")) parts.push("Shift");
    parts.push(regularKey);

    const combo = parts.join("+");
    recorderCapturedKey = true;
    void stopShortcutRecording({ restore: false });
    void saveSttConfig({ shortcut: combo }, { flash: true });
  },
  { capture: true },
);

window.addEventListener(
  "keyup",
  (e) => {
    if (!recordingShortcut) return;
    e.preventDefault();
    e.stopPropagation();

    const modCode = e.code in MODIFIER_CODE_TO_SINGLE
      ? e.code
      : e.key === "Control"
        ? "ControlLeft"
        : e.key === "Alt"
          ? "AltLeft"
          : e.key === "Meta"
            ? "MetaLeft"
            : e.key === "Shift"
              ? "ShiftLeft"
              : null;
    if (modCode) {
      recorderActiveMods.delete(modCode);
    }
    if (!e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
      recorderActiveMods.clear();
    }

    // Quando todas as teclas modificadoras forem soltas sem nenhuma tecla comum -> salva o modificador puro / par!
    if (!recorderCapturedKey && recorderActiveMods.size === 0 && recorderPeakMods.size > 0) {
      const combo = buildModifierOnlyCombo(recorderPeakMods);
      if (combo) {
        void stopShortcutRecording({ restore: false });
        void saveSttConfig({ shortcut: combo }, { flash: true });
      }
    }
  },
  { capture: true },
);

window.addEventListener("blur", () => {
  if (recordingShortcut) {
    void stopShortcutRecording({ restore: true });
  }
});

document.addEventListener("keydown", (e) => {
  if (recordingShortcut) return;

  const mod = e.metaKey || e.ctrlKey;
  if (!mod || e.altKey) return;
  const tag = (e.target?.tagName || "").toLowerCase();
  const typing = tag === "input" || tag === "textarea" || tag === "select";
  const k = e.key.toLowerCase();
  const stepByKey = { 1: "pc", 2: "mcp", 3: "chrome", 4: "whatsapp", 5: "stt", 6: "recordings" };
  if (stepByKey[k] && !e.shiftKey) {
    e.preventDefault();
    openSetupStep(stepByKey[k]);
  } else if (k === "m" && !e.shiftKey && !typing) {
    e.preventDefault();
    toggleWindowMode();
  } else if (k === "t" && !e.shiftKey && !typing) {
    e.preventDefault();
    void invokeTauri("toggle_pip_window");
  }
});

document.getElementById("btn-open-pip-top").addEventListener("click", () => invokeTauri("toggle_pip_window"));
document.getElementById("btn-pip-compact").addEventListener("click", () => invokeTauri("toggle_pip_window"));
document.getElementById("btn-move-apps").addEventListener("click", () => invokeTauri("move_to_applications"));

async function togglePanic() {
  const paused = Boolean(snapshot?.chrome?.paused);
  await api(paused ? "/api/resume" : "/api/panic", { method: "POST", body: "{}" }).catch(() => {});
  await loadSnapshot();
}
document.getElementById("btn-panic-top").addEventListener("click", togglePanic);
document.getElementById("btn-panic-compact").addEventListener("click", togglePanic);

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

// Aprovação Camada 4 (banner do Passo 1 + faixa inline do Compacto)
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
document.getElementById("c-approve-lease").addEventListener("click", () => decideApproval("approved_lease"));
document.getElementById("c-approve-once").addEventListener("click", () => decideApproval("approved_once"));
document.getElementById("c-approve-deny").addEventListener("click", () => decideApproval("denied"));

// Cliques delegados em linhas dinâmicas (Permissões, Clientes MCP, Gravações)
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
    return;
  }

  // Ditado Local (modelos e histórico)
  const dlModel = e.target.closest("[data-stt-download-model]");
  if (dlModel) {
    const modelId = dlModel.dataset.sttDownloadModel;
    await api("/api/stt/models/download", { method: "POST", body: JSON.stringify({ modelId }) }).catch(() => {});
    await loadSnapshot();
    return;
  }

  const cancelDl = e.target.closest("[data-stt-cancel-dl]");
  if (cancelDl) {
    await api("/api/stt/models/cancel-download", { method: "POST", body: "{}" }).catch(() => {});
    await loadSnapshot();
    return;
  }

  const selModel = e.target.closest("[data-stt-select-model]");
  if (selModel) {
    await saveSttConfig({ modelId: selModel.dataset.sttSelectModel });
    return;
  }

  const delModel = e.target.closest("[data-stt-delete-model]");
  if (delModel) {
    const modelId = delModel.dataset.sttDeleteModel;
    await api("/api/stt/models/delete", { method: "POST", body: JSON.stringify({ modelId }) }).catch(() => {});
    await loadSnapshot();
    return;
  }

  const copyHist = e.target.closest("[data-stt-copy]");
  if (copyHist) {
    const id = copyHist.dataset.sttCopy;
    const item = (snapshot?.stt?.history || []).find((h) => h.id === id);
    if (item?.text) {
      await navigator.clipboard.writeText(item.text).catch(() => {});
      copyHist.textContent = "Copiado";
      setTimeout(() => {
        copyHist.textContent = "Copiar";
      }, 1400);
    }
  }
});

// Ditado por Voz — configurações e controles
async function saveSttConfig(patch, { flash = false } = {}) {
  try {
    if (snapshot?.stt?.config && patch.provider) {
      snapshot.stt.config.provider = patch.provider;
      renderSttSection();
    }
    const res = await api("/api/stt/config", { method: "PUT", body: JSON.stringify(patch) });
    if (res?.stt) {
      snapshot.stt = res.stt;
      if ("shortcut" in patch || "enabled" in patch) {
        const cfg = res.stt.config;
        const reg = await invokeTauriStrict("set_stt_shortcut", {
          shortcut: cfg.shortcut,
          enabled: Boolean(cfg.enabled),
        });
        if (!reg.ok) {
          snapshot.stt.error = reg.error || "Não foi possível registrar esse atalho no sistema. Tente outra combinação.";
        } else if (flash) {
          flashShortcutSaved();
        }
      }
      renderTopStatus();
      renderSttSection();
    }
  } catch (err) {
    if (snapshot?.stt) {
      snapshot.stt.error = err instanceof Error ? err.message : String(err);
      renderSttSection();
    }
  }
}

document.querySelectorAll("[data-stt-provider]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const provider = btn.dataset.sttProvider;
    if (provider) void saveSttConfig({ provider });
  });
});
document.getElementById("select-stt-cloud-model")?.addEventListener("change", (e) => {
  void saveSttConfig({ cloudModel: e.target.value });
});
document.getElementById("btn-stt-save-cloud-key")?.addEventListener("click", async () => {
  const input = document.getElementById("input-stt-cloud-key");
  const msg = document.getElementById("stt-cloud-key-msg");
  const apiKey = (input?.value || "").trim();
  if (!apiKey) {
    if (msg) {
      msg.style.color = "var(--amber)";
      msg.textContent = "Cole uma chave Deepgram válida antes de salvar.";
    }
    return;
  }
  const res = await api("/api/stt/cloud-key", { method: "POST", body: JSON.stringify({ apiKey }) });
  if (input) input.value = "";
  if (res?.stt) {
    snapshot.stt = res.stt;
    renderTopStatus();
    renderSttSection();
  }
  if (msg) {
    msg.style.color = "var(--emerald)";
    msg.textContent = "Chave Deepgram salva localmente com segurança (permissão 0600).";
    setTimeout(() => {
      msg.textContent = "";
    }, 2600);
  }
});
document.getElementById("btn-stt-clear-cloud-key")?.addEventListener("click", async () => {
  const res = await api("/api/stt/cloud-key", { method: "POST", body: JSON.stringify({ apiKey: "" }) });
  if (res?.stt) {
    snapshot.stt = res.stt;
    renderTopStatus();
    renderSttSection();
  }
});
document.getElementById("toggle-stt-enabled")?.addEventListener("change", (e) => {
  void saveSttConfig({ enabled: e.target.checked });
});
document.getElementById("toggle-stt-preserve-clip")?.addEventListener("change", (e) => {
  void saveSttConfig({ preserveClipboard: e.target.checked });
});
document.getElementById("select-stt-shortcut")?.addEventListener("change", (e) => {
  void saveSttConfig({ shortcut: e.target.value }, { flash: true });
});
document.getElementById("select-stt-trigger")?.addEventListener("change", (e) => {
  void saveSttConfig({ triggerMode: e.target.value });
});
document.getElementById("select-stt-paste")?.addEventListener("change", (e) => {
  void saveSttConfig({ pasteMode: e.target.value });
});
document.getElementById("select-stt-lang")?.addEventListener("change", (e) => {
  void saveSttConfig({ language: e.target.value });
});
document.getElementById("select-stt-device")?.addEventListener("change", (e) => {
  void saveSttConfig({ inputDevice: e.target.value });
});
document.getElementById("btn-stt-refresh-devices")?.addEventListener("click", async () => {
  await api("/api/stt/devices", { method: "POST", body: "{}" }).catch(() => {});
  await loadSnapshot();
});
document.getElementById("btn-stt-reveal-models")?.addEventListener("click", () => {
  void api("/api/stt/reveal-models", { method: "POST", body: "{}" });
});
document.getElementById("btn-stt-clear-history")?.addEventListener("click", async () => {
  await api("/api/stt/history/clear", { method: "POST", body: "{}" }).catch(() => {});
  await loadSnapshot();
});
document.getElementById("btn-stt-save-vocab")?.addEventListener("click", async () => {
  const val = document.getElementById("ta-stt-vocab")?.value || "";
  await saveSttConfig({ customVocabulary: val });
  const msg = document.getElementById("stt-vocab-msg");
  if (msg) {
    msg.textContent = "Dicionário salvo";
    setTimeout(() => {
      msg.textContent = "";
    }, 1800);
  }
});
document.getElementById("btn-stt-record-shortcut")?.addEventListener("click", () => {
  if (recordingShortcut) {
    void stopShortcutRecording({ restore: true });
  } else {
    void startShortcutRecording();
  }
});
document.getElementById("btn-stt-cancel-record")?.addEventListener("click", () => {
  void stopShortcutRecording({ restore: true });
});
document.getElementById("btn-stt-toggle-live")?.addEventListener("click", async () => {
  const st = snapshot?.stt?.state;
  const isLive = st === "listening" || st === "transcribing";
  try {
    await api(isLive ? "/api/stt/stop" : "/api/stt/start", { method: "POST", body: "{}" });
  } catch (err) {
    if (snapshot?.stt) {
      snapshot.stt.error = err instanceof Error ? err.message : String(err);
      renderSttSection();
    }
  }
});

// Ativação do Chrome em 1 clique e ações avançadas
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
    msgEl.textContent = `${res.bridgeName} iniciado — acompanhe abaixo ou na Tela do Jarvis.`;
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

// WhatsApp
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
      renderCompact();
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

// Gravações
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

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
applyTheme(readThemePref());
enhanceAllCustomSelects();
void invokeTauri("set_window_theme", { theme: readThemePref() });
void initPlatformChrome();

// Rede de segurança: nunca deixa a janela em branco se o serviço demorar
const bootFallback = setTimeout(() => {
  if (!windowMode) setWindowMode("setup");
}, 1800);

async function boot() {
  for (let attempt = 0; ; attempt++) {
    try {
      await loadSnapshot();
      break;
    } catch {
      if (!windowMode && attempt === 0) setWindowMode("setup");
      await new Promise((r) => setTimeout(r, Math.min(4000, 800 + attempt * 400)));
    }
  }
  clearTimeout(bootFallback);
  decideInitialMode();
  connectWs();
  connectPipWs();
  void loadActions();
}

void boot();
