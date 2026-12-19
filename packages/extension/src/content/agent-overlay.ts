(() => {
  const ROOT_ID = "jarvis-chrome-overlay-root";
  const MARKER_KEY = "__jarvisChromeOverlayLoaded";

  // Guard against double injection when auto-injected via chrome.scripting
  const w = window as unknown as Record<string, boolean>;
  if (w[MARKER_KEY]) return;
  w[MARKER_KEY] = true;

  type HighlightRect = { left: number; top: number; width: number; height: number };
  type ScrollDir = "down" | "up" | "left" | "right";
  type CursorFlight = {
    x0: number;
    y0: number;
    cx: number;
    cy: number;
    x1: number;
    y1: number;
    start: number;
    dur: number;
    nextTrailAt: number;
    trailCount: number;
    emitTrail: boolean;
  };

  // Cursor flight physics (quadratic Bézier arc, rAF-driven, interruptible)
  const FLIGHT_MAX_LIFT = 120;
  const FLIGHT_LIFT_RATIO = 0.28;
  const FLIGHT_MIN_MS = 240;
  const FLIGHT_MAX_MS = 620;
  const FLIGHT_BASE_MS = 180;
  const FLIGHT_MS_PER_PX = 0.35;
  const TILT_MAX_DEG = 26;
  const TILT_PER_PX_MS = 12;
  const TILT_SPRING_K = 260;
  const TILT_SPRING_C = 19;
  const TRAIL_DOTS_PER_FLIGHT = 7;
  const TRAIL_MAX_NODES = 8;
  const TRAIL_LIFE_MS = 280;
  const TRAIL_MIN_DIST = 28;

  const reducedMotionQuery: MediaQueryList | null =
    typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;

  function prefersReducedMotion(): boolean {
    return Boolean(reducedMotionQuery?.matches);
  }

  let hostEl: HTMLDivElement | null = null;
  let shadowRoot: ShadowRoot | null = null;
  let borderEl: HTMLDivElement | null = null;
  let highlightEl: HTMLDivElement | null = null;
  let cursorEl: HTMLDivElement | null = null;
  let cursorTagEl: HTMLSpanElement | null = null;
  let cursorSvgEl: SVGSVGElement | null = null;
  let stopBarEl: HTMLDivElement | null = null;
  let stopLabelEl: HTMLSpanElement | null = null;

  let isOverlayActive = false;
  let isHiddenForScreenshot = false;

  let cursorHideTimer: ReturnType<typeof setTimeout> | null = null;
  let highlightHideTimer: ReturnType<typeof setTimeout> | null = null;
  let clickDelayTimer: ReturnType<typeof setTimeout> | null = null;
  let clickReleaseTimer: ReturnType<typeof setTimeout> | null = null;
  let scrollMotionTimer: ReturnType<typeof setTimeout> | null = null;
  let readStepTimer: ReturnType<typeof setTimeout> | null = null;

  let lastCursorX = Math.round(window.innerWidth * 0.5);
  let lastCursorY = Math.round(window.innerHeight * 0.42);
  let lastFeedbackAt = 0;
  let lastFeedbackLabel = "";

  // Presented (on-screen) cursor position — differs from lastCursorX/Y (logical target) mid-flight
  let presentedX = lastCursorX;
  let presentedY = lastCursorY;
  let cursorFlight: CursorFlight | null = null;
  let motionRaf: number | null = null;
  let lastMotionFrameAt = 0;
  let cursorTilt = 0;
  let cursorTiltVel = 0;
  let pendingClickAt: number | null = null;
  let trailDots: HTMLDivElement[] = [];

  function clearPendingTimers(): void {
    if (cursorHideTimer) {
      clearTimeout(cursorHideTimer);
      cursorHideTimer = null;
    }
    if (highlightHideTimer) {
      clearTimeout(highlightHideTimer);
      highlightHideTimer = null;
    }
    if (clickDelayTimer) {
      clearTimeout(clickDelayTimer);
      clickDelayTimer = null;
    }
    if (clickReleaseTimer) {
      clearTimeout(clickReleaseTimer);
      clickReleaseTimer = null;
    }
    if (scrollMotionTimer) {
      clearTimeout(scrollMotionTimer);
      scrollMotionTimer = null;
    }
    if (readStepTimer) {
      clearTimeout(readStepTimer);
      readStepTimer = null;
    }
    pendingClickAt = null;
  }

  function applyHostVisibility(): void {
    if (!hostEl) return;
    if (isHiddenForScreenshot) {
      hostEl.style.display = "none";
      hostEl.style.visibility = "hidden";
    } else {
      hostEl.style.display = "";
      hostEl.style.visibility = "";
    }
    // Force synchronous style/layout commit so the next frame is 100% updated
    void hostEl.offsetHeight;
  }

  function ensureOverlay(): void {
    if (hostEl && shadowRoot && document.contains(hostEl)) return;

    // Remove any stale orphaned host left over from a previous extension reload
    const existing = document.getElementById(ROOT_ID);
    if (existing) {
      existing.remove();
    }

    const host = document.createElement("div");
    host.id = ROOT_ID;
    host.style.position = "fixed";
    host.style.inset = "0";
    host.style.zIndex = "2147483647";
    host.style.pointerEvents = "none";
    if (isHiddenForScreenshot) {
      host.style.display = "none";
      host.style.visibility = "hidden";
    }

    hostEl = host;
    shadowRoot = host.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = `
      @keyframes agyEdgeGlow {
        0%, 100% {
          box-shadow:
            inset 0 0 0 3px rgba(120, 255, 226, 0.92),
            inset 16px 0 34px -6px rgba(92, 230, 201, 0.68),
            inset -16px 0 34px -6px rgba(92, 230, 201, 0.68),
            inset 0 0 42px 4px rgba(47, 124, 116, 0.36);
        }
        50% {
          box-shadow:
            inset 0 0 0 3.5px rgba(168, 255, 237, 0.98),
            inset 22px 0 46px -4px rgba(120, 255, 226, 0.85),
            inset -22px 0 46px -4px rgba(120, 255, 226, 0.85),
            inset 0 0 58px 6px rgba(79, 191, 169, 0.44);
        }
      }
      @keyframes agyBeamSide {
        0% { transform: translateY(-100%); }
        100% { transform: translateY(260%); }
      }
      @keyframes agyRipple {
        0% { transform: translate(-50%, -50%) scale(0.18); opacity: 0.95; }
        100% { transform: translate(-50%, -50%) scale(3.0); opacity: 0; }
      }
      @keyframes agyRippleSoft {
        0% { transform: translate(-50%, -50%) scale(0.3); opacity: 0.75; }
        100% { transform: translate(-50%, -50%) scale(2.3); opacity: 0; }
      }
      @keyframes agyScrollFadeDown {
        0% { opacity: 0; transform: translate(-50%, -18px) scaleY(0.6); }
        30% { opacity: 0.92; }
        100% { opacity: 0; transform: translate(-50%, 34px) scaleY(1.15); }
      }
      @keyframes agyScrollFadeUp {
        0% { opacity: 0; transform: translate(-50%, 18px) scaleY(0.6); }
        30% { opacity: 0.92; }
        100% { opacity: 0; transform: translate(-50%, -34px) scaleY(1.15); }
      }
      @keyframes agyScrollFadeRight {
        0% { opacity: 0; transform: translate(-18px, -50%) scaleX(0.6); }
        30% { opacity: 0.92; }
        100% { opacity: 0; transform: translate(34px, -50%) scaleX(1.15); }
      }
      @keyframes agyScrollFadeLeft {
        0% { opacity: 0; transform: translate(18px, -50%) scaleX(0.6); }
        30% { opacity: 0.92; }
        100% { opacity: 0; transform: translate(-34px, -50%) scaleX(1.15); }
      }
      @keyframes agyTrailFade {
        0% { opacity: 1; transform: translate(-50%, -50%) scale(1); }
        100% { opacity: 0; transform: translate(-50%, -50%) scale(0.35); }
      }
      @keyframes agyDotBreath {
        0%, 100% { transform: scale(1); opacity: 1; }
        38% { transform: scale(0.84); opacity: 0.82; }
        62% { transform: scale(1.06); opacity: 1; }
        80% { transform: scale(0.97); opacity: 0.94; }
      }
      @keyframes agyDotHalo {
        0% { transform: scale(0.6); opacity: 0.55; }
        70% { opacity: 0.08; }
        100% { transform: scale(2.5); opacity: 0; }
      }
      @keyframes agyLabelShimmer {
        0% { background-position: 120% 0; }
        100% { background-position: -20% 0; }
      }
      .agy-border {
        position: fixed;
        inset: 0;
        pointer-events: none;
        opacity: 0;
        transition: opacity 0.2s ease;
        animation: agyEdgeGlow 2.2s ease-in-out infinite;
        overflow: hidden;
      }
      .agy-border.active {
        opacity: 1;
      }
      .agy-border::before {
        content: "";
        position: absolute;
        top: 0;
        left: 0;
        width: 4px;
        height: 36%;
        background: linear-gradient(180deg, transparent, #e8fffa, #78ffe2, transparent);
        filter: blur(1px);
        animation: agyBeamSide 2.6s linear infinite;
      }
      .agy-border::after {
        content: "";
        position: absolute;
        top: 0;
        right: 0;
        width: 4px;
        height: 36%;
        background: linear-gradient(180deg, transparent, #78ffe2, #e8fffa, transparent);
        filter: blur(1px);
        animation: agyBeamSide 2.6s linear infinite reverse;
      }
      .agy-highlight {
        position: fixed;
        pointer-events: none;
        opacity: 0;
        border-radius: 3px;
        border: 2px solid #78ffe2;
        background: rgba(120, 255, 226, 0.12);
        box-shadow:
          0 0 0 1px rgba(232, 255, 250, 0.42),
          0 0 20px rgba(92, 230, 201, 0.65);
        transition:
          left 0.18s cubic-bezier(0.22, 1, 0.36, 1),
          top 0.18s cubic-bezier(0.22, 1, 0.36, 1),
          width 0.18s cubic-bezier(0.22, 1, 0.36, 1),
          height 0.18s cubic-bezier(0.22, 1, 0.36, 1),
          opacity 0.16s ease;
      }
      .agy-highlight.visible {
        opacity: 1;
      }
      .agy-cursor {
        position: fixed;
        top: 0;
        left: 0;
        pointer-events: none;
        opacity: 0;
        transform: translate3d(-100px, -100px, 0);
        transition: opacity 0.16s ease;
        /* transform is driven per-frame by requestAnimationFrame (no CSS transition).
           No filter / will-change: opacity here: they would become a backdrop root and
           kill the frosted glass of the badge. */
        will-change: transform;
        display: flex;
        align-items: flex-start;
      }
      .agy-cursor.visible {
        opacity: 1;
      }
      .agy-cursor.flip-left .agy-cursor-tag {
        position: absolute;
        right: 30px;
        margin-left: 0;
      }
      .agy-cursor-svg {
        width: 26px;
        height: 26px;
        transform-origin: 3px 3px;
        rotate: 0deg;
        transition: transform 0.11s cubic-bezier(0.32, 0.72, 0, 1);
        flex-shrink: 0;
        filter:
          drop-shadow(0 0 9px rgba(120, 255, 226, 0.92))
          drop-shadow(0 5px 12px rgba(5, 18, 20, 0.7));
      }
      .agy-cursor.clicking .agy-cursor-svg {
        transform: scale(0.75);
        transition-duration: 0.07s;
      }
      .agy-cursor.scrolling .agy-cursor-svg {
        transform: scale(0.92);
      }
      .agy-cursor-tag {
        margin-left: 4px;
        margin-top: 15px;
        padding: 3px 9px;
        border-radius: 7px;
        background: rgba(14, 20, 25, 0.58);
        -webkit-backdrop-filter: blur(20px) saturate(180%);
        backdrop-filter: blur(20px) saturate(180%);
        border: 1px solid rgba(255, 255, 255, 0.10);
        box-shadow:
          inset 0 1px 0 rgba(255, 255, 255, 0.18),
          inset 0 0 0 1px rgba(255, 255, 255, 0.08),
          0 6px 18px rgba(0, 0, 0, 0.35);
        color: #5EEAD4;
        font-family: "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 10.5px;
        font-weight: 600;
        line-height: 1.25;
        letter-spacing: 0.04em;
        white-space: nowrap;
        max-width: 190px;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .agy-trail-dot {
        position: fixed;
        width: 5px;
        height: 5px;
        border-radius: 50%;
        background: rgba(74, 222, 128, 0.5);
        box-shadow: 0 0 6px rgba(74, 222, 128, 0.4);
        pointer-events: none;
        animation: agyTrailFade ${TRAIL_LIFE_MS}ms cubic-bezier(0.32, 0.72, 0, 1) forwards;
      }
      .agy-trail-dot.small {
        width: 4px;
        height: 4px;
      }
      .jarvis-stop-bar {
        position: fixed;
        top: 12px;
        left: 50%;
        transform: translateX(-50%) translateY(-14px) scale(0.96);
        filter: blur(6px);
        opacity: 0;
        pointer-events: none;
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 5px 5px 5px 12px;
        border-radius: 999px;
        background: rgba(14, 20, 25, 0.58);
        -webkit-backdrop-filter: blur(20px) saturate(180%);
        backdrop-filter: blur(20px) saturate(180%);
        border: 1px solid rgba(255, 255, 255, 0.10);
        box-shadow:
          inset 0 1px 0 rgba(255, 255, 255, 0.18),
          inset 0 0 0 1px rgba(255, 255, 255, 0.08),
          0 10px 30px rgba(0, 0, 0, 0.35);
        color: #F0F6FA;
        font-family: "Geist", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        font-size: 12px;
        font-weight: 500;
        letter-spacing: 0.005em;
        -webkit-font-smoothing: antialiased;
        transition:
          opacity 0.24s ease,
          transform 0.36s cubic-bezier(0.32, 0.72, 0, 1),
          filter 0.36s cubic-bezier(0.32, 0.72, 0, 1);
      }
      .jarvis-stop-bar::before {
        content: "";
        position: absolute;
        inset: 0;
        z-index: -1;
        border-radius: inherit;
        background: linear-gradient(180deg, rgba(255, 255, 255, 0.07), rgba(255, 255, 255, 0) 55%);
        pointer-events: none;
      }
      .jarvis-stop-bar.visible {
        opacity: 1;
        transform: translateX(-50%) translateY(0) scale(1);
        filter: none;
        pointer-events: auto;
      }
      .jarvis-stop-dot {
        position: relative;
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #4ADE80;
        box-shadow: 0 0 8px rgba(74, 222, 128, 0.75);
        flex-shrink: 0;
        animation: agyDotBreath 2.6s ease-in-out infinite;
      }
      .jarvis-stop-dot::after {
        content: "";
        position: absolute;
        inset: 0;
        border-radius: 50%;
        background: rgba(94, 234, 212, 0.55);
        animation: agyDotHalo 2.6s cubic-bezier(0.32, 0.72, 0, 1) infinite;
      }
      .jarvis-stop-label {
        max-width: 240px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: #F0F6FA;
        background-image: linear-gradient(
          100deg,
          #F0F6FA 0%,
          #F0F6FA 38%,
          #D3FBE6 47%,
          #C8F7EE 53%,
          #F0F6FA 62%,
          #F0F6FA 100%
        );
        background-size: 260% 100%;
        background-position: 120% 0;
        -webkit-background-clip: text;
        background-clip: text;
        -webkit-text-fill-color: transparent;
        animation: agyLabelShimmer 4.8s cubic-bezier(0.45, 0, 0.55, 1) infinite;
      }
      .jarvis-stop-btn {
        appearance: none;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        border: 1px solid rgba(248, 113, 113, 0.26);
        background: rgba(248, 113, 113, 0.16);
        color: #FCA5A5;
        border-radius: 999px;
        padding: 5px 12px 5px 10px;
        font-family: inherit;
        font-size: 11.5px;
        font-weight: 600;
        line-height: 1;
        letter-spacing: 0.01em;
        cursor: pointer;
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.10);
        transition:
          background-color 0.16s ease,
          color 0.16s ease,
          border-color 0.16s ease,
          box-shadow 0.16s ease,
          transform 0.16s cubic-bezier(0.32, 0.72, 0, 1);
      }
      .jarvis-stop-btn:hover {
        background: #F87171;
        border-color: #F87171;
        color: #070B0E;
        box-shadow: 0 4px 14px rgba(248, 113, 113, 0.32);
      }
      .jarvis-stop-btn:active {
        transform: scale(0.97);
        transition-duration: 0s;
      }
      .jarvis-stop-btn:focus-visible {
        outline: 2px solid rgba(94, 234, 212, 0.75);
        outline-offset: 2px;
      }
      .jarvis-stop-btn-icon {
        width: 7px;
        height: 7px;
        border-radius: 1.5px;
        background: currentColor;
        flex-shrink: 0;
      }
      .agy-ripple {
        position: fixed;
        width: 28px;
        height: 28px;
        border-radius: 50%;
        border: 2.5px solid #a8ffed;
        background: rgba(120, 255, 226, 0.32);
        box-shadow: 0 0 18px rgba(120, 255, 226, 0.88);
        pointer-events: none;
        animation: agyRipple 0.52s ease-out forwards;
      }
      .agy-ripple.soft {
        width: 24px;
        height: 24px;
        border-width: 2px;
        background: rgba(120, 255, 226, 0.2);
        animation: agyRippleSoft 0.48s ease-out forwards;
      }
      .agy-scroll-trail {
        position: fixed;
        pointer-events: none;
        border-radius: 999px;
        background: linear-gradient(180deg, rgba(120, 255, 226, 0), rgba(168, 255, 237, 0.95), rgba(92, 230, 201, 0));
        box-shadow: 0 0 16px rgba(120, 255, 226, 0.78);
      }
      .agy-scroll-trail.dir-down {
        width: 4px;
        height: 44px;
        animation: agyScrollFadeDown 0.45s ease-out forwards;
      }
      .agy-scroll-trail.dir-up {
        width: 4px;
        height: 44px;
        animation: agyScrollFadeUp 0.45s ease-out forwards;
      }
      .agy-scroll-trail.dir-right {
        width: 44px;
        height: 4px;
        background: linear-gradient(90deg, rgba(120, 255, 226, 0), rgba(168, 255, 237, 0.95), rgba(92, 230, 201, 0));
        animation: agyScrollFadeRight 0.45s ease-out forwards;
      }
      .agy-scroll-trail.dir-left {
        width: 44px;
        height: 4px;
        background: linear-gradient(90deg, rgba(120, 255, 226, 0), rgba(168, 255, 237, 0.95), rgba(92, 230, 201, 0));
        animation: agyScrollFadeLeft 0.45s ease-out forwards;
      }
      @media (prefers-reduced-motion: reduce) {
        .jarvis-stop-bar,
        .jarvis-stop-bar.visible {
          transform: translateX(-50%);
          filter: none;
          transition: opacity 0.2s ease;
        }
        .jarvis-stop-dot,
        .jarvis-stop-dot::after {
          animation: none;
        }
        .jarvis-stop-dot::after {
          opacity: 0;
        }
        .jarvis-stop-label {
          animation: none;
          background: none;
          -webkit-text-fill-color: #F0F6FA;
        }
        .jarvis-stop-btn {
          transition: background-color 0.12s ease, color 0.12s ease, border-color 0.12s ease;
        }
        .jarvis-stop-btn:active {
          transform: none;
        }
        .agy-cursor-svg {
          rotate: 0deg !important;
        }
        .agy-trail-dot {
          display: none;
        }
      }
    `;

    borderEl = document.createElement("div");
    borderEl.className = "agy-border";

    highlightEl = document.createElement("div");
    highlightEl.className = "agy-highlight";

    // Real-time animated electric-blue AI cursor + compact action badge
    cursorEl = document.createElement("div");
    cursorEl.className = "agy-cursor";
    cursorEl.innerHTML = `
      <svg class="agy-cursor-svg" viewBox="0 0 28 28" fill="none" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="agyCursorBlue" x1="3" y1="3" x2="23" y2="23" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="#a8ffed"/>
            <stop offset="100%" stop-color="#2f7c74"/>
          </linearGradient>
        </defs>
        <path d="M4 3L23.5 11.8L14.8 14.8L11.4 24L4 3Z" fill="url(#agyCursorBlue)" stroke="#e8fffa" stroke-width="2" stroke-linejoin="round"/>
      </svg>
    `;
    cursorSvgEl = cursorEl.querySelector<SVGSVGElement>(".agy-cursor-svg");
    cursorTagEl = document.createElement("span");
    cursorTagEl.className = "agy-cursor-tag";
    cursorTagEl.textContent = "Jarvis";
    cursorEl.appendChild(cursorTagEl);

    // Real interactive "Parar" Kill-Switch pill directly on the controlled tab (GAP-08 / UX-03)
    stopBarEl = document.createElement("div");
    stopBarEl.className = "jarvis-stop-bar";
    const stopDot = document.createElement("span");
    stopDot.className = "jarvis-stop-dot";
    stopLabelEl = document.createElement("span");
    stopLabelEl.className = "jarvis-stop-label";
    stopLabelEl.textContent = "Jarvis operando esta aba";
    const stopBtn = document.createElement("button");
    stopBtn.type = "button";
    stopBtn.className = "jarvis-stop-btn";
    stopBtn.setAttribute("aria-label", "Parar");
    const stopIcon = document.createElement("span");
    stopIcon.className = "jarvis-stop-btn-icon";
    stopIcon.setAttribute("aria-hidden", "true");
    stopBtn.append(stopIcon, document.createTextNode("Parar"));
    stopBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      setOverlayActive(false);
      try {
        chrome.runtime.sendMessage({ type: "jarvis_user_takeover", panicAll: true });
      } catch {
        // ignore
      }
    });
    stopBarEl.append(stopDot, stopLabelEl, stopBtn);

    shadowRoot.append(style, borderEl, highlightEl, cursorEl, stopBarEl);
    (document.documentElement || document.body).appendChild(host);
  }

  function clampCoords(x: number, y: number): { x: number; y: number } {
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    const maxW = Math.max(20, vw - 14);
    const maxH = Math.max(20, vh - 14);
    return {
      x: Math.max(4, Math.min(maxW, Math.round(x))),
      y: Math.max(4, Math.min(maxH, Math.round(y))),
    };
  }

  function formatBadge(actionLabel?: string): string {
    const clean = actionLabel?.trim();
    if (!clean || clean.toLowerCase() === "jarvis") return "Jarvis";
    if (clean.startsWith("Jarvis ·")) return clean;
    return `Jarvis · ${clean}`;
  }

  function activateOverlayIfNeeded(actionLabel?: string): void {
    ensureOverlay();
    if (!isOverlayActive) {
      isOverlayActive = true;
      applyHostVisibility();
      borderEl?.classList.add("active");
      stopBarEl?.classList.add("visible");
    }
    if (stopLabelEl && actionLabel) {
      stopLabelEl.textContent = formatBadge(actionLabel);
    }
  }

  function scheduleCursorIdleFade(): void {
    if (cursorHideTimer) clearTimeout(cursorHideTimer);
    cursorHideTimer = setTimeout(() => {
      cursorEl?.classList.remove("visible");
    }, 12_000);
  }

  function showHighlightBox(rect?: HighlightRect): void {
    if (!isOverlayActive) return;
    ensureOverlay();
    if (!highlightEl || !rect) return;
    highlightEl.style.left = `${Math.max(2, Math.round(rect.left) - 4)}px`;
    highlightEl.style.top = `${Math.max(2, Math.round(rect.top) - 4)}px`;
    highlightEl.style.width = `${Math.max(16, Math.round(rect.width) + 8)}px`;
    highlightEl.style.height = `${Math.max(16, Math.round(rect.height) + 8)}px`;
    highlightEl.classList.add("visible");

    if (highlightHideTimer) clearTimeout(highlightHideTimer);
    highlightHideTimer = setTimeout(() => {
      highlightEl?.classList.remove("visible");
    }, 1800);
  }

  function triggerClickRipple(x: number, y: number, soft = false): void {
    if (!isOverlayActive || !shadowRoot) return;
    const ripple = document.createElement("div");
    ripple.className = soft ? "agy-ripple soft" : "agy-ripple";
    ripple.style.left = `${x}px`;
    ripple.style.top = `${y}px`;
    shadowRoot.appendChild(ripple);
    setTimeout(() => ripple.remove(), 580);
  }

  function spawnScrollTrail(x: number, y: number, dir: ScrollDir): void {
    if (!isOverlayActive || !shadowRoot) return;
    const trail = document.createElement("div");
    trail.className = `agy-scroll-trail dir-${dir}`;
    trail.style.left = `${x}px`;
    trail.style.top = `${y}px`;
    shadowRoot.appendChild(trail);
    setTimeout(() => trail.remove(), 500);
  }

  function easeInOutCubic(t: number): number {
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  }

  function easeInOutCubicDeriv(t: number): number {
    return t < 0.5 ? 12 * t * t : 3 * Math.pow(-2 * t + 2, 2);
  }

  function applyCursorTransform(): void {
    if (!cursorEl) return;
    cursorEl.style.transform = `translate3d(${presentedX.toFixed(2)}px, ${presentedY.toFixed(2)}px, 0)`;
    cursorSvgEl?.style.setProperty("rotate", `${cursorTilt.toFixed(2)}deg`);
  }

  function removeTrailDots(): void {
    for (const dot of trailDots) dot.remove();
    trailDots = [];
    if (shadowRoot) {
      for (const node of shadowRoot.querySelectorAll(".agy-trail-dot")) node.remove();
    }
  }

  function spawnTrailDot(x: number, y: number, index: number): void {
    if (!isOverlayActive || !shadowRoot) return;
    const dot = document.createElement("div");
    dot.className = index % 2 === 0 ? "agy-trail-dot" : "agy-trail-dot small";
    // Anchor on the arrow tip (path starts at ~4,3 of the 26px SVG)
    dot.style.left = `${(x + 4).toFixed(1)}px`;
    dot.style.top = `${(y + 3).toFixed(1)}px`;
    shadowRoot.insertBefore(dot, cursorEl);
    trailDots.push(dot);
    while (trailDots.length > TRAIL_MAX_NODES) {
      trailDots.shift()?.remove();
    }
    setTimeout(() => {
      dot.remove();
      trailDots = trailDots.filter((d) => d !== dot);
    }, TRAIL_LIFE_MS + 30);
  }

  function stopCursorMotion(): void {
    if (motionRaf !== null) {
      cancelAnimationFrame(motionRaf);
      motionRaf = null;
    }
    cursorFlight = null;
    cursorTilt = 0;
    cursorTiltVel = 0;
    cursorSvgEl?.style.setProperty("rotate", "0deg");
    removeTrailDots();
  }

  function ensureMotionLoop(): void {
    if (motionRaf !== null) return;
    lastMotionFrameAt = performance.now();
    motionRaf = requestAnimationFrame(stepCursorMotion);
  }

  function stepCursorMotion(now: number): void {
    motionRaf = null;
    if (!cursorEl) return;
    const dt = Math.min(0.032, Math.max(0.001, (now - lastMotionFrameAt) / 1000));
    lastMotionFrameAt = now;

    let targetTilt = 0;
    let landed = false;
    const f = cursorFlight;
    if (f) {
      const raw = Math.min(1, Math.max(0, (now - f.start) / f.dur));
      const t = easeInOutCubic(raw);
      const u = 1 - t;
      presentedX = u * u * f.x0 + 2 * u * t * f.cx + t * t * f.x1;
      presentedY = u * u * f.y0 + 2 * u * t * f.cy + t * t * f.y1;

      // Lean into the tangent of the arc: horizontal velocity (px/ms) drives the tilt
      const dxdt = 2 * u * (f.cx - f.x0) + 2 * t * (f.x1 - f.cx);
      const vx = (dxdt * easeInOutCubicDeriv(raw)) / f.dur;
      targetTilt = Math.max(-TILT_MAX_DEG, Math.min(TILT_MAX_DEG, vx * TILT_PER_PX_MS));

      if (f.emitTrail) {
        while (raw >= f.nextTrailAt && f.trailCount < TRAIL_DOTS_PER_FLIGHT) {
          spawnTrailDot(presentedX, presentedY, f.trailCount);
          f.trailCount += 1;
          f.nextTrailAt += 1 / (TRAIL_DOTS_PER_FLIGHT + 1);
        }
      }

      if (raw >= 1) {
        presentedX = f.x1;
        presentedY = f.y1;
        cursorFlight = null;
        landed = true;
      }
    }

    // Damped spring on tilt: follows the tangent in flight, settles back to 0 on landing
    const acc = TILT_SPRING_K * (targetTilt - cursorTilt) - TILT_SPRING_C * cursorTiltVel;
    cursorTiltVel += acc * dt;
    cursorTilt += cursorTiltVel * dt;
    cursorTilt = Math.max(-TILT_MAX_DEG, Math.min(TILT_MAX_DEG, cursorTilt));

    const settled = !cursorFlight && Math.abs(cursorTilt) < 0.05 && Math.abs(cursorTiltVel) < 0.05;
    if (settled) {
      cursorTilt = 0;
      cursorTiltVel = 0;
    }
    applyCursorTransform();

    if (landed) onCursorLanded();
    if (!settled && isOverlayActive) {
      motionRaf = requestAnimationFrame(stepCursorMotion);
    }
  }

  /** Starts (or re-targets) a flight from the CURRENT presented position. Returns flight duration in ms. */
  function flyCursorTo(x1: number, y1: number): number {
    const active = cursorFlight;
    if (active && Math.abs(active.x1 - x1) < 1 && Math.abs(active.y1 - y1) < 1) {
      // Same destination already in flight: keep the current arc instead of restarting the easing
      return Math.max(0, active.start + active.dur - performance.now());
    }
    const x0 = presentedX;
    const y0 = presentedY;
    const dist = Math.hypot(x1 - x0, y1 - y0);
    if (dist < 1.5) {
      cursorFlight = null;
      presentedX = x1;
      presentedY = y1;
      applyCursorTransform();
      if (Math.abs(cursorTilt) > 0.05 || Math.abs(cursorTiltVel) > 0.05) ensureMotionLoop();
      return 0;
    }
    const lift = Math.min(FLIGHT_MAX_LIFT, dist * FLIGHT_LIFT_RATIO);
    const midX = (x0 + x1) / 2;
    const midY = (y0 + y1) / 2;
    // Arc apex sits at (midY + cy) / 2 — keep it on-screen (>= 4px from top)
    const cy = Math.max(midY - lift, 8 - midY);
    const dur = Math.max(FLIGHT_MIN_MS, Math.min(FLIGHT_MAX_MS, FLIGHT_BASE_MS + dist * FLIGHT_MS_PER_PX));
    cursorFlight = {
      x0,
      y0,
      cx: midX,
      cy,
      x1,
      y1,
      start: performance.now(),
      dur,
      nextTrailAt: 1 / (TRAIL_DOTS_PER_FLIGHT + 1),
      trailCount: 0,
      emitTrail: dist >= TRAIL_MIN_DIST,
    };
    ensureMotionLoop();
    return dur;
  }

  /** Reduced motion: short opacity cross-fade at the new spot, no arc / tilt / trail. */
  function teleportCursor(x: number, y: number, wasVisible: boolean): void {
    if (!cursorEl) return;
    stopCursorMotion();
    const moved = Math.hypot(x - presentedX, y - presentedY) > 2;
    presentedX = x;
    presentedY = y;
    applyCursorTransform();
    if (moved && wasVisible && typeof cursorEl.animate === "function") {
      cursorEl.animate([{ opacity: 0.15 }, { opacity: 1 }], { duration: 140, easing: "ease-out" });
    }
  }

  function fireClickNow(): void {
    if (!isOverlayActive || !cursorEl) return;
    if (clickReleaseTimer) clearTimeout(clickReleaseTimer);
    const x = Math.round(presentedX);
    const y = Math.round(presentedY);
    cursorEl.classList.add("clicking");
    triggerClickRipple(x, y, false);
    clickReleaseTimer = setTimeout(() => {
      clickReleaseTimer = null;
      cursorEl?.classList.remove("clicking");
    }, 160);
  }

  function tryFirePendingClick(): void {
    clickDelayTimer = null;
    if (pendingClickAt === null) return;
    if (!isOverlayActive || !cursorEl) {
      pendingClickAt = null;
      return;
    }
    // Still flying (possibly re-targeted): the landing will fire it at the final spot
    if (cursorFlight) return;
    const remaining = pendingClickAt - performance.now();
    if (remaining > 1) {
      clickDelayTimer = setTimeout(tryFirePendingClick, remaining);
      return;
    }
    pendingClickAt = null;
    fireClickNow();
  }

  function scheduleClick(delayMs: number): void {
    if (clickDelayTimer) clearTimeout(clickDelayTimer);
    if (clickReleaseTimer) {
      clearTimeout(clickReleaseTimer);
      clickReleaseTimer = null;
    }
    const delay = Math.max(0, delayMs);
    pendingClickAt = performance.now() + delay;
    clickDelayTimer = setTimeout(tryFirePendingClick, delay);
  }

  function onCursorLanded(): void {
    if (pendingClickAt !== null && !clickDelayTimer) tryFirePendingClick();
  }

  function moveCursor(
    x: number,
    y: number,
    actionLabel?: string,
    clickEffect = false,
    rect?: HighlightRect,
    clickDelayMs = 170,
  ): number {
    activateOverlayIfNeeded(actionLabel);
    if (!cursorEl || !cursorTagEl) return 0;

    if (readStepTimer) {
      clearTimeout(readStepTimer);
      readStepTimer = null;
    }

    const { x: clampedX, y: clampedY } = clampCoords(x, y);
    const wasVisible = cursorEl.classList.contains("visible");

    if (!wasVisible) {
      // Re-appear at the last logical position, then fly to the new target
      stopCursorMotion();
      const start = clampCoords(lastCursorX, lastCursorY);
      presentedX = start.x;
      presentedY = start.y;
      applyCursorTransform();
    }

    lastCursorX = clampedX;
    lastCursorY = clampedY;

    cursorTagEl.textContent = formatBadge(actionLabel);
    const vw = window.innerWidth || 1280;
    cursorEl.classList.toggle("flip-left", clampedX > vw - 185);
    cursorEl.classList.add("visible");

    let landingMs = 0;
    if (prefersReducedMotion()) {
      teleportCursor(clampedX, clampedY, wasVisible);
    } else {
      landingMs = flyCursorTo(clampedX, clampedY);
    }

    if (rect) {
      showHighlightBox(rect);
    }

    if (clickEffect) {
      // Click lands with the cursor: max(flight duration, requested delay), at the final position
      scheduleClick(Math.max(clickDelayMs, landingMs));
    }

    scheduleCursorIdleFade();
    return landingMs;
  }

  function animateScroll(
    direction: ScrollDir,
    label?: string,
    targetX?: number,
    targetY?: number,
    rect?: HighlightRect,
  ): void {
    const defaultLabel =
      direction === "up"
        ? "Scroll ↑"
        : direction === "left"
          ? "Scroll ←"
          : direction === "right"
            ? "Scroll →"
            : "Scroll ↓";
    const badge = label || defaultLabel;
    activateOverlayIfNeeded(badge);
    if (!cursorEl) return;

    if (typeof targetX === "number" && typeof targetY === "number") {
      moveCursor(targetX, targetY, badge, false, rect);
      spawnScrollTrail(targetX, targetY, direction);
    } else {
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 720;
      const anchorX = Math.max(Math.round(vw * 0.25), Math.min(Math.round(vw * 0.75), lastCursorX));
      const anchorY = Math.max(Math.round(vh * 0.25), Math.min(Math.round(vh * 0.75), lastCursorY));

      const step = 125;
      const startX =
        direction === "right"
          ? Math.max(Math.round(vw * 0.2), anchorX - Math.round(step * 0.45))
          : direction === "left"
            ? Math.min(Math.round(vw * 0.8), anchorX + Math.round(step * 0.45))
            : anchorX;
      const startY =
        direction === "down"
          ? Math.max(Math.round(vh * 0.2), anchorY - Math.round(step * 0.45))
          : direction === "up"
            ? Math.min(Math.round(vh * 0.8), anchorY + Math.round(step * 0.45))
            : anchorY;

      const endX =
        direction === "right"
          ? Math.min(Math.round(vw * 0.85), startX + step)
          : direction === "left"
            ? Math.max(Math.round(vw * 0.15), startX - step)
            : startX;
      const endY =
        direction === "down"
          ? Math.min(Math.round(vh * 0.84), startY + step)
          : direction === "up"
            ? Math.max(Math.round(vh * 0.16), startY - step)
            : startY;

      // Position near start if cursor wasn't visible yet, then glide in scroll direction
      if (!cursorEl.classList.contains("visible")) {
        lastCursorX = startX;
        lastCursorY = startY;
      }

      moveCursor(endX, endY, badge, false);
      spawnScrollTrail(Math.round((startX + endX) / 2), Math.round((startY + endY) / 2), direction);
    }

    cursorEl.classList.add("scrolling");
    if (scrollMotionTimer) clearTimeout(scrollMotionTimer);
    scrollMotionTimer = setTimeout(() => {
      scrollMotionTimer = null;
      cursorEl?.classList.remove("scrolling");
    }, 320);
  }

  function animateRead(label = "Lendo"): void {
    activateOverlayIfNeeded(label);

    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    const p1x = Math.round(vw * 0.36);
    const p1y = Math.round(vh * 0.32);
    const p2x = Math.round(vw * 0.62);
    const p2y = Math.round(vh * 0.44);

    const firstLandingMs = moveCursor(p1x, p1y, label, false);
    readStepTimer = setTimeout(() => {
      readStepTimer = null;
      if (!isOverlayActive) return;
      moveCursor(p2x, p2y, label, false);
    }, Math.max(220, firstLandingMs + 60));
  }

  function showCursorFeedback(label: string): void {
    activateOverlayIfNeeded(label);
    const now = Date.now();
    const isDuplicate = label === lastFeedbackLabel && now - lastFeedbackAt < 350;
    lastFeedbackLabel = label;
    lastFeedbackAt = now;

    const pos = clampCoords(lastCursorX, lastCursorY);
    moveCursor(pos.x, pos.y, label, false);
    if (!isDuplicate) {
      triggerClickRipple(pos.x, pos.y, true);
    }
  }

  function setOverlayActive(active: boolean, label?: string): void {
    if (active) {
      isOverlayActive = true;
      ensureOverlay();
      applyHostVisibility();
      if (!borderEl) return;
      borderEl.classList.add("active");
      if (stopBarEl) {
        if (stopLabelEl) stopLabelEl.textContent = label ? formatBadge(label) : "Jarvis operando esta aba";
        stopBarEl.classList.add("visible");
      }

      if (label === "Print ✓") {
        showCursorFeedback("Print ✓");
      } else if (cursorEl) {
        if (!cursorEl.classList.contains("visible")) {
          const pos = clampCoords(lastCursorX, lastCursorY);
          moveCursor(pos.x, pos.y, label, false);
        } else if (cursorTagEl && label) {
          cursorTagEl.textContent = formatBadge(label);
        }
      }
    } else {
      isOverlayActive = false;
      clearPendingTimers();
      stopCursorMotion();
      if (!hostEl) return;
      borderEl?.classList.remove("active");
      stopBarEl?.classList.remove("visible");
      cursorEl?.classList.remove("visible", "clicking", "scrolling");
      highlightEl?.classList.remove("visible");
      // Remove any transient ripple or scroll trail nodes immediately
      if (shadowRoot) {
        for (const node of shadowRoot.querySelectorAll(".agy-ripple, .agy-scroll-trail, .agy-trail-dot")) {
          node.remove();
        }
      }
    }
  }

  function setScreenshotHidden(hidden: boolean): void {
    isHiddenForScreenshot = hidden;
    applyHostVisibility();
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== "object") return false;

    if (msg.type === "agy_screenshot_hide") {
      setScreenshotHidden(Boolean(msg.hidden));
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === "jarvis_overlay" || msg.type === "agy_overlay") {
      setOverlayActive(Boolean(msg.active), typeof msg.label === "string" ? msg.label : undefined);
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === "agy_cursor_move" && typeof msg.x === "number" && typeof msg.y === "number") {
      moveCursor(
        msg.x,
        msg.y,
        typeof msg.label === "string" ? msg.label : undefined,
        Boolean(msg.click),
        msg.rect as HighlightRect | undefined,
        typeof msg.clickDelayMs === "number" ? msg.clickDelayMs : 170,
      );
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === "agy_cursor_scroll") {
      const dir: ScrollDir =
        msg.direction === "up" || msg.direction === "left" || msg.direction === "right"
          ? msg.direction
          : "down";
      animateScroll(
        dir,
        typeof msg.label === "string" ? msg.label : undefined,
        typeof msg.x === "number" ? msg.x : undefined,
        typeof msg.y === "number" ? msg.y : undefined,
        msg.rect as HighlightRect | undefined,
      );
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === "agy_cursor_read") {
      animateRead(typeof msg.label === "string" ? msg.label : "Lendo");
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === "agy_cursor_feedback" && typeof msg.label === "string") {
      showCursorFeedback(msg.label);
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === "agy_click_ripple" && typeof msg.x === "number" && typeof msg.y === "number") {
      moveCursor(msg.x, msg.y, "Clique", true);
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });
})();
