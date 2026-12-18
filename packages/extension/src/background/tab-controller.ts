import type {
  ChromeActionName,
  InteractiveElement,
  MediaItem,
  PageSnapshot,
  TabInfo,
} from "@jarvis-lite/shared";
import type { CdpDebuggerManager } from "./cdp-debugger.js";
import type { MediaSniffer } from "./media-sniffer.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toTabInfo(tab: chrome.tabs.Tab): TabInfo {
  return {
    id: tab.id ?? -1,
    windowId: tab.windowId,
    title: tab.title ?? "",
    url: tab.url ?? "",
    active: Boolean(tab.active),
    favIconUrl: tab.favIconUrl,
    status: tab.status,
  };
}

function waitForTabLoad(tabId: number, timeoutMs = 15_000): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }, timeoutMs);

    const listener = (updatedTabId: number, info: chrome.tabs.TabChangeInfo) => {
      if (updatedTabId === tabId && info.status === "complete") {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    };

    chrome.tabs.onUpdated.addListener(listener);
  });
}

export class TabController {
  private activeAgentTabs = new Map<number, string>();
  private screenshotHiddenTabs = new Set<number>();
  private pendingOverlayOps = new Map<number, Promise<void>>();
  private tabOverlaySeq = new Map<number, number>();
  private agentGroupId: number | null = null;
  private jarvisWindowId: number | null = null;

  constructor(
    private readonly cdp: CdpDebuggerManager,
    private readonly media: MediaSniffer,
  ) {
    chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
      if (
        changeInfo.status === "complete" &&
        this.activeAgentTabs.has(tabId) &&
        !this.screenshotHiddenTabs.has(tabId)
      ) {
        const label = this.activeAgentTabs.get(tabId);
        void this.sendOverlayMessage(
          tabId,
          {
            type: "jarvis_overlay",
            active: true,
            label,
          },
          true,
        );
      }
    });

    chrome.tabs.onRemoved.addListener((tabId) => {
      this.cleanupTabState(tabId);
    });

    chrome.windows.onRemoved.addListener((winId) => {
      if (this.jarvisWindowId === winId) {
        this.jarvisWindowId = null;
      }
    });
  }

  private async ensureJarvisWindow(initialUrl?: string): Promise<{ windowId: number; firstTab?: chrome.tabs.Tab }> {
    if (this.jarvisWindowId !== null) {
      try {
        await chrome.windows.get(this.jarvisWindowId);
        return { windowId: this.jarvisWindowId };
      } catch {
        this.jarvisWindowId = null;
      }
    }
    const createdWin = await chrome.windows.create({
      url: initialUrl || "about:blank",
      focused: false,
      type: "normal",
    });
    if (createdWin?.id) {
      this.jarvisWindowId = createdWin.id;
      return { windowId: createdWin.id, firstTab: createdWin.tabs?.[0] };
    }
    throw new Error("Não foi possível criar janela dedicada em segundo plano do Jarvis.");
  }

  private cleanupTabState(tabId: number): void {
    this.activeAgentTabs.delete(tabId);
    this.screenshotHiddenTabs.delete(tabId);
    this.pendingOverlayOps.delete(tabId);
    this.tabOverlaySeq.delete(tabId);
    if (this.activeAgentTabs.size === 0) {
      this.agentGroupId = null;
    }
  }

  async listTabs(): Promise<TabInfo[]> {
    const tabs = await chrome.tabs.query({});
    return tabs.filter((t) => typeof t.id === "number").map(toTabInfo);
  }

  async resolveTab(tabId?: number): Promise<chrome.tabs.Tab> {
    if (typeof tabId === "number") {
      return await chrome.tabs.get(tabId);
    }
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!active || typeof active.id !== "number") {
      const [fallback] = await chrome.tabs.query({ active: true });
      if (!fallback || typeof fallback.id !== "number") {
        throw new Error("Nenhuma aba ativa encontrada no Chrome.");
      }
      return fallback;
    }
    return active;
  }

  async execute(action: ChromeActionName, params: Record<string, unknown>): Promise<unknown> {
    switch (action) {
      case "list_tabs":
        return await this.listTabs();

      case "get_active_tab": {
        const tab = await this.resolveTab();
        return toTabInfo(tab);
      }

      case "ensure_jarvis_window": {
        const url = typeof params.url === "string" ? params.url : undefined;
        const { windowId, firstTab } = await this.ensureJarvisWindow(url);
        return { windowId, tab: firstTab ? toTabInfo(firstTab) : undefined };
      }

      case "new_tab": {
        const url = typeof params.url === "string" ? params.url : undefined;
        const inJarvisWindow = params.inJarvisWindow === true;
        if (inJarvisWindow) {
          const { windowId, firstTab } = await this.ensureJarvisWindow(url);
          if (firstTab && firstTab.id !== undefined) {
            if (url) await waitForTabLoad(firstTab.id, 12_000);
            const refreshed = await chrome.tabs.get(firstTab.id);
            return { ...toTabInfo(refreshed), managedByJarvis: true };
          }
          const created = await chrome.tabs.create({ windowId, url, active: true });
          if (url && typeof created.id === "number") {
            await waitForTabLoad(created.id, 12_000);
            return { ...toTabInfo(await chrome.tabs.get(created.id)), managedByJarvis: true };
          }
          return { ...toTabInfo(created), managedByJarvis: true };
        }
        // Default to background tab (active: false) so user's current tab focus is never stolen
        const active = params.active === true;
        const created = await chrome.tabs.create({ url, active });
        if (url && typeof created.id === "number") {
          await waitForTabLoad(created.id, 12_000);
          return toTabInfo(await chrome.tabs.get(created.id));
        }
        return toTabInfo(created);
      }

      case "close_tab": {
        const tabId = Number(params.tabId);
        this.cleanupTabState(tabId);
        await chrome.tabs.remove(tabId);
        return { closed: true, tabId };
      }

      case "switch_tab": {
        const tabId = Number(params.tabId);
        const tab = await chrome.tabs.update(tabId, { active: true });
        if (params.focusWindow === true && tab?.windowId) {
          await chrome.windows.update(tab.windowId, { focused: true });
        }
        return tab ? toTabInfo(tab) : { switched: true, tabId };
      }

      case "navigate": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        const url = String(params.url ?? "");
        const loadPromise = waitForTabLoad(tab.id!, 15_000);
        await chrome.tabs.update(tab.id!, { url });
        await loadPromise;
        return toTabInfo(await chrome.tabs.get(tab.id!));
      }

      case "go_back": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        await chrome.tabs.goBack(tab.id!);
        await waitForTabLoad(tab.id!, 8_000);
        return toTabInfo(await chrome.tabs.get(tab.id!));
      }

      case "go_forward": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        await chrome.tabs.goForward(tab.id!);
        await waitForTabLoad(tab.id!, 8_000);
        return toTabInfo(await chrome.tabs.get(tab.id!));
      }

      case "reload": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        const loadPromise = waitForTabLoad(tab.id!, 15_000);
        await chrome.tabs.reload(tab.id!, { bypassCache: Boolean(params.bypassCache) });
        await loadPromise;
        return toTabInfo(await chrome.tabs.get(tab.id!));
      }

      case "read_page": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        return await this.readPage(
          tab.id!,
          typeof params.maxElements === "number" ? params.maxElements : 180,
          params.includeText !== false,
        );
      }

      case "click": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        return await this.clickElement(tab.id!, params);
      }

      case "type": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        return await this.typeIntoElement(tab.id!, params);
      }

      case "press_key": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        const key = String(params.key ?? "Enter");
        await this.cdp.dispatchKey(tab.id!, key);
        return { pressed: key, tabId: tab.id };
      }

      case "hover": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        return await this.hoverElement(tab.id!, params);
      }

      case "scroll": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        return await this.scrollPage(tab.id!, params);
      }

      case "select_option": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        return await this.selectOption(tab.id!, params);
      }

      case "upload_file": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        const files = Array.isArray(params.files) ? params.files.map(String) : [];
        if (files.length === 0) {
          throw new Error("Informe pelo menos um caminho de arquivo em 'files'.");
        }
        return await this.cdp.setFileInputFiles(tab.id!, {
          ref: typeof params.ref === "string" ? params.ref : undefined,
          selector: typeof params.selector === "string" ? params.selector : undefined,
          files,
        });
      }

      case "wait_for": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        return await this.waitFor(tab.id!, params);
      }

      case "screenshot": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        const format = params.format === "png" ? "png" : "jpeg";
        const quality = typeof params.quality === "number" ? params.quality : 75;
        return await this.captureTabScreenshot(tab, format, quality);
      }

      case "evaluate_js": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        const expression = String(params.expression ?? "");
        const value = await this.cdp.evaluateJs(tab.id!, expression);
        return { value };
      }

      case "get_console_logs": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        const limit = typeof params.limit === "number" ? params.limit : 50;
        return await this.cdp.getConsoleLogs(tab.id!, limit);
      }

      case "get_network_requests": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        const failedOnly = Boolean(params.failedOnly);
        const limit = typeof params.limit === "number" ? params.limit : 50;
        return await this.cdp.getNetworkRequests(tab.id!, failedOnly, limit);
      }

      case "list_media": {
        const tab = await this.resolveTab(typeof params.tabId === "number" ? params.tabId : undefined);
        return await this.listMedia(tab);
      }

      case "download_media": {
        const url = String(params.url ?? "");
        if (!url) throw new Error("Informe a URL da mídia em 'url'.");
        return await this.media.downloadDirect({
          url,
          filename: typeof params.filename === "string" ? params.filename : undefined,
          subfolder: typeof params.subfolder === "string" ? params.subfolder : undefined,
        });
      }

      case "set_agent_active": {
        const tabId = typeof params.tabId === "number" ? params.tabId : undefined;
        if (!tabId) return { ok: true };
        const active = Boolean(params.active);
        const label = typeof params.label === "string" ? params.label : undefined;

        const seq = (this.tabOverlaySeq.get(tabId) ?? 0) + 1;
        this.tabOverlaySeq.set(tabId, seq);

        if (active) {
          this.activeAgentTabs.set(tabId, label || "Jarvis");
          void this.markTabInBlueGroup(tabId, seq);
        } else {
          this.activeAgentTabs.delete(tabId);
          if (this.activeAgentTabs.size === 0) {
            this.agentGroupId = null;
          }
          void this.unmarkTabFromBlueGroup(tabId);
        }

        const op = this.sendOverlayMessage(
          tabId,
          {
            type: "jarvis_overlay",
            active,
            label,
          },
          active,
        );
        this.pendingOverlayOps.set(tabId, op);
        try {
          await op;
        } finally {
          if (this.pendingOverlayOps.get(tabId) === op) {
            this.pendingOverlayOps.delete(tabId);
          }
        }
        return { ok: true };
      }
    }
  }

  private async readPage(tabId: number, maxElements: number, includeText: boolean): Promise<PageSnapshot> {
    if (this.activeAgentTabs.has(tabId)) {
      void this.showReadingCursor(tabId);
    }

    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [maxElements, includeText],
      func: (maxEls: number, wantText: boolean) => {
        const w = window as unknown as { __agyRefMap?: Map<string, Element> };
        const refMap = new Map<string, Element>();
        w.__agyRefMap = refMap;

        for (const prev of document.querySelectorAll("[data-agy-ref]")) {
          prev.removeAttribute("data-agy-ref");
        }

        const selector = [
          "a[href]",
          "button",
          "input",
          "textarea",
          "select",
          "[role='button']",
          "[role='link']",
          "[role='tab']",
          "[role='menuitem']",
          "[role='checkbox']",
          "[role='radio']",
          "[role='switch']",
          "[role='textbox']",
          "[role='combobox']",
          "[contenteditable='true']",
          "[tabindex]:not([tabindex='-1'])",
        ].join(",");

        const isVisible = (el: Element): boolean => {
          const style = window.getComputedStyle(el);
          if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity) === 0) {
            return false;
          }
          const rect = el.getBoundingClientRect();
          return rect.width > 1 && rect.height > 1;
        };

        const elements: InteractiveElement[] = [];
        const nodes = document.querySelectorAll(selector);
        let counter = 0;

        for (const el of nodes) {
          if (counter >= maxEls) break;
          if (!isVisible(el)) continue;

          counter += 1;
          const ref = `ref_${counter}`;
          refMap.set(ref, el);
          el.setAttribute("data-agy-ref", ref);

          const rect = el.getBoundingClientRect();
          const htmlEl = el as HTMLElement;
          const inputEl = el as HTMLInputElement;
          const anchorEl = el as HTMLAnchorElement;

          const text = (htmlEl.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 140);
          elements.push({
            ref,
            tag: el.tagName.toLowerCase(),
            role: el.getAttribute("role") ?? undefined,
            type: inputEl.type || undefined,
            text,
            ariaLabel: el.getAttribute("aria-label") || el.getAttribute("title") || undefined,
            placeholder: inputEl.placeholder || undefined,
            name: inputEl.name || undefined,
            href: anchorEl.href || undefined,
            value:
              el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT"
                ? inputEl.type === "password"
                  ? "••••••"
                  : String(inputEl.value ?? "").slice(0, 120)
                : undefined,
            disabled: Boolean(inputEl.disabled || el.getAttribute("aria-disabled") === "true") || undefined,
            checked:
              inputEl.type === "checkbox" || inputEl.type === "radio" ? Boolean(inputEl.checked) : undefined,
            rect: {
              x: Math.round(rect.left + rect.width / 2),
              y: Math.round(rect.top + rect.height / 2),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
            },
          });
        }

        const pageText = wantText
          ? (document.body?.innerText || "").replace(/\n{3,}/g, "\n\n").trim().slice(0, 14_000)
          : "";

        return {
          url: window.location.href,
          title: document.title,
          viewport: {
            width: window.innerWidth,
            height: window.innerHeight,
            scrollX: Math.round(window.scrollX),
            scrollY: Math.round(window.scrollY),
            scrollHeight: document.documentElement?.scrollHeight ?? 0,
          },
          text: pageText,
          elements,
        };
      },
    });

    if (!result) {
      throw new Error("Não foi possível ler o DOM desta aba.");
    }

    return {
      tabId,
      ...result,
    };
  }

  private async clickElement(tabId: number, params: Record<string, unknown>): Promise<unknown> {
    const ref = typeof params.ref === "string" ? params.ref : undefined;
    const selector = typeof params.selector === "string" ? params.selector : undefined;
    const doubleClick = Boolean(params.doubleClick);
    const label = doubleClick ? "Duplo clique" : "Clique";

    if (typeof params.x === "number" && typeof params.y === "number" && !ref && !selector) {
      const moved = await this.moveVisualCursor(tabId, params.x, params.y, label, true);
      if (moved) {
        // Let the user watch the cursor glide to (x, y) and press + ripple BEFORE clicking
        await sleep(200);
      }
      await this.cdp.dispatchClick(tabId, params.x, params.y, doubleClick);
      return { clicked: true, x: params.x, y: params.y };
    }

    // Step 1: Locate target, scroll into view, and measure rect WITHOUT clicking yet
    const [{ result: located }] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [ref ?? null, selector ?? null],
      func: (elRef: string | null, elSelector: string | null) => {
        const w = window as unknown as {
          __agyRefMap?: Map<string, Element>;
          __agyPendingClickTarget?: Element | null;
        };
        const target = elRef
          ? w.__agyRefMap?.get(elRef) || document.querySelector(`[data-agy-ref="${elRef}"]`)
          : elSelector
            ? document.querySelector(elSelector)
            : null;
        if (!target) {
          w.__agyPendingClickTarget = null;
          return {
            found: false,
            error: `Elemento não encontrado (${elRef ?? elSelector}). Execute chrome_read_page novamente.`,
          };
        }
        target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        const rect = target.getBoundingClientRect();
        const x = Math.round(rect.left + rect.width / 2);
        const y = Math.round(rect.top + rect.height / 2);
        const htmlTarget = target as HTMLElement;
        w.__agyPendingClickTarget = target;
        return {
          found: true,
          x,
          y,
          rect: {
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
          tag: target.tagName.toLowerCase(),
          text: (htmlTarget.innerText || target.textContent || "").trim().slice(0, 80),
        };
      },
    });

    if (!located?.found) {
      throw new Error(located?.error || "Elemento não encontrado para clique.");
    }

    // Step 2: Glide cursor to target + highlight box + trigger press & ripple BEFORE actual click
    if (typeof located.x === "number" && typeof located.y === "number") {
      const moved = await this.moveVisualCursor(
        tabId,
        located.x,
        located.y,
        label,
        true,
        located.rect,
      );
      if (moved) {
        await sleep(200);
      }
    }

    // Step 3: Perform the actual click
    await chrome.scripting.executeScript({
      target: { tabId },
      args: [ref ?? null, selector ?? null, doubleClick, located.x ?? 0, located.y ?? 0],
      func: (elRef: string | null, elSelector: string | null, isDbl: boolean, cx: number, cy: number) => {
        const w = window as unknown as {
          __agyRefMap?: Map<string, Element>;
          __agyPendingClickTarget?: Element | null;
        };
        const pending = w.__agyPendingClickTarget;
        w.__agyPendingClickTarget = null;
        const target =
          (pending && document.contains(pending) ? pending : null) ||
          (elRef
            ? w.__agyRefMap?.get(elRef) || document.querySelector(`[data-agy-ref="${elRef}"]`)
            : elSelector
              ? document.querySelector(elSelector)
              : null);
        if (!target) return;
        const htmlTarget = target as HTMLElement;
        htmlTarget.focus?.();
        htmlTarget.click();
        if (isDbl) {
          htmlTarget.dispatchEvent(
            new MouseEvent("dblclick", { bubbles: true, cancelable: true, clientX: cx, clientY: cy }),
          );
        }
      },
    });

    return located;
  }

  private async typeIntoElement(tabId: number, params: Record<string, unknown>): Promise<unknown> {
    const ref = typeof params.ref === "string" ? params.ref : null;
    const selector = typeof params.selector === "string" ? params.selector : null;
    const text = String(params.text ?? "");
    const clearFirst = Boolean(params.clearFirst);
    const pressEnter = Boolean(params.pressEnter);

    // Step 1: Locate target input and measure rect BEFORE typing
    const [{ result: located }] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [ref, selector],
      func: (elRef: string | null, elSelector: string | null) => {
        const w = window as unknown as {
          __agyRefMap?: Map<string, Element>;
          __agyPendingTypeTarget?: Element | null;
        };
        const target = elRef
          ? w.__agyRefMap?.get(elRef) || document.querySelector(`[data-agy-ref="${elRef}"]`)
          : elSelector
            ? document.querySelector(elSelector)
            : document.activeElement;

        if (!target) {
          w.__agyPendingTypeTarget = null;
          return { ok: false, error: `Campo não encontrado (${elRef ?? elSelector}).` };
        }

        const htmlTarget = target as HTMLElement;
        const isEditable =
          target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          htmlTarget.isContentEditable;
        if (!isEditable) {
          w.__agyPendingTypeTarget = null;
          return { ok: false, error: `Elemento <${target.tagName.toLowerCase()}> não é editável.` };
        }

        htmlTarget.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        const rect = htmlTarget.getBoundingClientRect();
        w.__agyPendingTypeTarget = target;
        return {
          ok: true,
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
          rect: {
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
        };
      },
    });

    if (!located?.ok) {
      throw new Error(located?.error || "Falha ao digitar no campo.");
    }

    // Step 2: Glide cursor to target input with "Digitando" badge BEFORE typing
    if (typeof located.x === "number" && typeof located.y === "number") {
      const moved = await this.moveVisualCursor(
        tabId,
        located.x,
        located.y,
        "Digitando",
        false,
        located.rect,
      );
      if (moved) {
        await sleep(180);
      }
    }

    // Step 3: Focus and type text
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [ref, selector, text, clearFirst, pressEnter],
      func: (elRef: string | null, elSelector: string | null, value: string, clear: boolean, enter: boolean) => {
        const w = window as unknown as {
          __agyRefMap?: Map<string, Element>;
          __agyPendingTypeTarget?: Element | null;
        };
        const pending = w.__agyPendingTypeTarget;
        w.__agyPendingTypeTarget = null;
        const target =
          (pending && document.contains(pending) ? pending : null) ||
          (elRef
            ? w.__agyRefMap?.get(elRef) || document.querySelector(`[data-agy-ref="${elRef}"]`)
            : elSelector
              ? document.querySelector(elSelector)
              : document.activeElement);

        if (!target) {
          return { ok: false, error: `Campo não encontrado (${elRef ?? elSelector}).` };
        }

        const htmlTarget = target as HTMLElement;
        htmlTarget.focus();

        if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
          const proto =
            target instanceof HTMLInputElement
              ? HTMLInputElement.prototype
              : HTMLTextAreaElement.prototype;
          const nativeSetter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
          const nextValue = clear ? value : `${target.value}${value}`;
          if (nativeSetter) {
            nativeSetter.call(target, nextValue);
          } else {
            target.value = nextValue;
          }
          target.dispatchEvent(new Event("input", { bubbles: true }));
          target.dispatchEvent(new Event("change", { bubbles: true }));
        } else if (htmlTarget.isContentEditable) {
          if (clear) htmlTarget.textContent = "";
          document.execCommand("insertText", false, value);
          htmlTarget.dispatchEvent(new Event("input", { bubbles: true }));
        } else {
          return { ok: false, error: `Elemento <${target.tagName.toLowerCase()}> não é editável.` };
        }

        if (enter) {
          htmlTarget.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
          htmlTarget.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
          const form = htmlTarget.closest("form");
          if (form) form.requestSubmit();
        }

        const rect = htmlTarget.getBoundingClientRect();
        return {
          ok: true,
          typedLength: value.length,
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
          rect: {
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
        };
      },
    });

    if (!result?.ok) {
      throw new Error(result?.error || "Falha ao digitar no campo.");
    }
    return result;
  }

  private async hoverElement(tabId: number, params: Record<string, unknown>): Promise<unknown> {
    const ref = typeof params.ref === "string" ? params.ref : null;
    const selector = typeof params.selector === "string" ? params.selector : null;

    if (typeof params.x === "number" && typeof params.y === "number" && !ref && !selector) {
      const moved = await this.moveVisualCursor(tabId, params.x, params.y, "Hover", false);
      if (moved) {
        await sleep(180);
      }
      await this.cdp.sendCommand(tabId, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: params.x,
        y: params.y,
      });
      return { hovered: true, x: params.x, y: params.y };
    }

    // Step 1: Locate element and measure rect BEFORE dispatching hover
    const [{ result: located }] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [ref, selector],
      func: (elRef: string | null, elSelector: string | null) => {
        const w = window as unknown as {
          __agyRefMap?: Map<string, Element>;
          __agyPendingHoverTarget?: Element | null;
        };
        const target = elRef
          ? w.__agyRefMap?.get(elRef) || document.querySelector(`[data-agy-ref="${elRef}"]`)
          : elSelector
            ? document.querySelector(elSelector)
            : null;
        if (!target) {
          w.__agyPendingHoverTarget = null;
          return { ok: false, error: "Elemento não encontrado para hover." };
        }
        target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        const rect = target.getBoundingClientRect();
        const x = Math.round(rect.left + rect.width / 2);
        const y = Math.round(rect.top + rect.height / 2);
        w.__agyPendingHoverTarget = target;
        return {
          ok: true,
          x,
          y,
          rect: {
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
        };
      },
    });

    if (!located?.ok) {
      throw new Error(located?.error || "Elemento não encontrado.");
    }

    // Step 2: Glide cursor to element with "Hover" badge BEFORE dispatching hover events
    if (typeof located.x === "number" && typeof located.y === "number") {
      const moved = await this.moveVisualCursor(
        tabId,
        located.x,
        located.y,
        "Hover",
        false,
        located.rect,
      );
      if (moved) {
        await sleep(180);
      }
    }

    // Step 3: Dispatch hover events
    await chrome.scripting.executeScript({
      target: { tabId },
      args: [ref, selector, located.x ?? 0, located.y ?? 0],
      func: (elRef: string | null, elSelector: string | null, cx: number, cy: number) => {
        const w = window as unknown as {
          __agyRefMap?: Map<string, Element>;
          __agyPendingHoverTarget?: Element | null;
        };
        const pending = w.__agyPendingHoverTarget;
        w.__agyPendingHoverTarget = null;
        const target =
          (pending && document.contains(pending) ? pending : null) ||
          (elRef
            ? w.__agyRefMap?.get(elRef) || document.querySelector(`[data-agy-ref="${elRef}"]`)
            : elSelector
              ? document.querySelector(elSelector)
              : null);
        if (!target) return;
        target.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, clientX: cx, clientY: cy }));
        target.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false, clientX: cx, clientY: cy }));
        target.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: cx, clientY: cy }));
      },
    });

    return { ok: true, x: located.x, y: located.y };
  }

  private async scrollPage(tabId: number, params: Record<string, unknown>): Promise<unknown> {
    const rawDir = String(params.direction ?? "down");
    const direction: "down" | "up" | "left" | "right" =
      rawDir === "up" || rawDir === "left" || rawDir === "right" ? rawDir : "down";
    const amount = typeof params.amount === "number" ? params.amount : 600;
    const toRef = typeof params.toRef === "string" ? params.toRef : null;

    const dirLabel = (d: "down" | "up" | "left" | "right"): string =>
      d === "up" ? "Scroll ↑" : d === "left" ? "Scroll ←" : d === "right" ? "Scroll →" : "Scroll ↓";

    if (toRef) {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId },
        args: [toRef],
        func: (ref: string) => {
          const w = window as unknown as { __agyRefMap?: Map<string, Element> };
          const el = w.__agyRefMap?.get(ref) || document.querySelector(`[data-agy-ref="${ref}"]`);
          if (!el) return { ok: false, error: `Elemento ${ref} não encontrado.` };
          const beforeRect = el.getBoundingClientRect();
          const scrollDir: "up" | "down" = beforeRect.top < window.innerHeight * 0.45 ? "up" : "down";
          el.scrollIntoView({ block: "center", behavior: "smooth" });
          return {
            ok: true,
            scrollDir,
            scrollX: Math.round(window.scrollX),
            scrollY: Math.round(window.scrollY),
            scrollHeight: document.documentElement?.scrollHeight ?? 0,
          };
        },
      });

      if (!result?.ok) {
        throw new Error(result?.error || "Falha ao rolar página.");
      }

      const refDir: "up" | "down" = result.scrollDir === "up" ? "up" : "down";
      if (this.activeAgentTabs.has(tabId)) {
        await this.sendCursorScroll(tabId, refDir, dirLabel(refDir));
        await sleep(200);
        const [{ result: afterPos }] = await chrome.scripting.executeScript({
          target: { tabId },
          args: [toRef],
          func: (ref: string) => {
            const w = window as unknown as { __agyRefMap?: Map<string, Element> };
            const el = w.__agyRefMap?.get(ref) || document.querySelector(`[data-agy-ref="${ref}"]`);
            if (!el) return null;
            const rect = el.getBoundingClientRect();
            return {
              x: Math.round(rect.left + rect.width / 2),
              y: Math.round(rect.top + rect.height / 2),
              rect: {
                left: Math.round(rect.left),
                top: Math.round(rect.top),
                width: Math.round(rect.width),
                height: Math.round(rect.height),
              },
              scrollX: Math.round(window.scrollX),
              scrollY: Math.round(window.scrollY),
              scrollHeight: document.documentElement?.scrollHeight ?? 0,
            };
          },
        });
        if (afterPos) {
          await this.sendCursorScroll(tabId, refDir, dirLabel(refDir), afterPos.x, afterPos.y, afterPos.rect);
          return {
            ok: true,
            scrollX: afterPos.scrollX,
            scrollY: afterPos.scrollY,
            scrollHeight: afterPos.scrollHeight,
          };
        }
      }

      return {
        ok: true,
        scrollX: result.scrollX,
        scrollY: result.scrollY,
        scrollHeight: result.scrollHeight,
      };
    }

    // Directional scroll: animate cursor gliding in the real scroll direction right as the page scrolls
    if (this.activeAgentTabs.has(tabId)) {
      await this.sendCursorScroll(tabId, direction, dirLabel(direction));
      await sleep(80);
    }

    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [direction, amount],
      func: (dir: string, px: number) => {
        const dx = dir === "left" ? -px : dir === "right" ? px : 0;
        const dy = dir === "up" ? -px : dir === "down" ? px : 0;
        window.scrollBy({ left: dx, top: dy, behavior: "smooth" });
        return {
          ok: true,
          scrollX: Math.round(window.scrollX),
          scrollY: Math.round(window.scrollY),
          scrollHeight: document.documentElement?.scrollHeight ?? 0,
        };
      },
    });

    if (!result?.ok) {
      throw new Error("Falha ao rolar página.");
    }
    return result;
  }

  private async selectOption(tabId: number, params: Record<string, unknown>): Promise<unknown> {
    const ref = typeof params.ref === "string" ? params.ref : null;
    const selector = typeof params.selector === "string" ? params.selector : null;
    const value = String(params.value ?? "");

    // Step 1: Locate <select> and validate option BEFORE changing value
    const [{ result: located }] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [ref, selector, value],
      func: (elRef: string | null, elSelector: string | null, targetVal: string) => {
        const w = window as unknown as {
          __agyRefMap?: Map<string, Element>;
          __agyPendingSelectTarget?: HTMLSelectElement | null;
        };
        const el = elRef
          ? w.__agyRefMap?.get(elRef) || document.querySelector(`[data-agy-ref="${elRef}"]`)
          : elSelector
            ? document.querySelector(elSelector)
            : null;
        if (!(el instanceof HTMLSelectElement)) {
          w.__agyPendingSelectTarget = null;
          return { ok: false, error: "Elemento <select> não encontrado." };
        }
        const opt = Array.from(el.options).find(
          (o) => o.value === targetVal || o.text.trim().toLowerCase() === targetVal.trim().toLowerCase(),
        );
        if (!opt) {
          w.__agyPendingSelectTarget = null;
          return { ok: false, error: `Opção "${targetVal}" não encontrada no select.` };
        }
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        const rect = el.getBoundingClientRect();
        w.__agyPendingSelectTarget = el;
        return {
          ok: true,
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
          rect: {
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
          selectedValue: opt.value,
          selectedText: opt.text,
        };
      },
    });

    if (!located?.ok) {
      throw new Error(located?.error || "Falha ao selecionar opção.");
    }

    // Step 2: Glide cursor to <select> with "Selecionando" badge BEFORE applying selection
    if (typeof located.x === "number" && typeof located.y === "number") {
      const moved = await this.moveVisualCursor(
        tabId,
        located.x,
        located.y,
        "Selecionando",
        false,
        located.rect,
      );
      if (moved) {
        await sleep(180);
      }
    }

    // Step 3: Apply selected option
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [ref, selector, located.selectedValue ?? value],
      func: (elRef: string | null, elSelector: string | null, optValue: string) => {
        const w = window as unknown as {
          __agyRefMap?: Map<string, Element>;
          __agyPendingSelectTarget?: HTMLSelectElement | null;
        };
        const pending = w.__agyPendingSelectTarget;
        w.__agyPendingSelectTarget = null;
        const el =
          (pending && document.contains(pending) ? pending : null) ||
          (elRef
            ? w.__agyRefMap?.get(elRef) || document.querySelector(`[data-agy-ref="${elRef}"]`)
            : elSelector
              ? document.querySelector(elSelector)
              : null);
        if (!(el instanceof HTMLSelectElement)) {
          return { ok: false, error: "Elemento <select> não encontrado." };
        }
        el.focus();
        el.value = optValue;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        const selectedOpt = el.options[el.selectedIndex];
        return {
          ok: true,
          selectedValue: el.value,
          selectedText: selectedOpt?.text ?? optValue,
        };
      },
    });

    if (!result?.ok) {
      throw new Error(result?.error || "Falha ao selecionar opção.");
    }
    return result;
  }

  private async waitFor(tabId: number, params: Record<string, unknown>): Promise<unknown> {
    if (typeof params.ms === "number" && !params.text && !params.selector) {
      await new Promise((r) => setTimeout(r, params.ms as number));
      return { waitedMs: params.ms };
    }

    const expectedText = typeof params.text === "string" ? params.text : null;
    const expectedSelector = typeof params.selector === "string" ? params.selector : null;
    const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : 8000;
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId },
        args: [expectedText, expectedSelector],
        func: (txt: string | null, sel: string | null) => {
          if (sel && document.querySelector(sel)) return true;
          if (txt && (document.body?.innerText || "").includes(txt)) return true;
          return false;
        },
      });
      if (result) {
        return { matched: true, text: expectedText, selector: expectedSelector };
      }
      await new Promise((r) => setTimeout(r, 300));
    }

    throw new Error(`Timeout (${timeoutMs}ms) aguardando ${expectedText || expectedSelector}.`);
  }

  private async captureTabScreenshot(
    tab: chrome.tabs.Tab,
    format: "jpeg" | "png",
    quality: number,
  ): Promise<{ dataBase64: string; mimeType: string; url: string; title: string }> {
    const tabId = tab.id!;
    const mimeType = format === "png" ? "image/png" : "image/jpeg";

    // Wait for any in-flight overlay activation so it cannot race with hiding
    const pendingOp = this.pendingOverlayOps.get(tabId);
    if (pendingOp) {
      await pendingOp.catch(() => {});
    }

    this.screenshotHiddenTabs.add(tabId);
    await this.sendOverlayMessage(
      tabId,
      { type: "agy_screenshot_hide", hidden: true },
      false,
    );
    // Allow Chromium to complete a full repaint frame with the overlay host completely hidden
    await sleep(60);

    try {
      if (tab.active) {
        try {
          const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
            format,
            ...(format === "jpeg" ? { quality } : {}),
          });
          const base64 = dataUrl.replace(/^data:image\/\w+;base64,/, "");
          return {
            dataBase64: base64,
            mimeType,
            url: tab.url ?? "",
            title: tab.title ?? "",
          };
        } catch {
          // Fallback to CDP
        }
      }

      const base64 = await this.cdp.captureScreenshot(tabId, format, quality);
      return {
        dataBase64: base64,
        mimeType,
        url: tab.url ?? "",
        title: tab.title ?? "",
      };
    } finally {
      this.screenshotHiddenTabs.delete(tabId);
      await this.sendOverlayMessage(
        tabId,
        { type: "agy_screenshot_hide", hidden: false },
        false,
      );
      if (this.activeAgentTabs.has(tabId)) {
        void this.sendOverlayMessage(
          tabId,
          { type: "agy_cursor_feedback", label: "Print ✓" },
          false,
        );
      }
    }
  }

  private async sendOverlayMessage(
    tabId: number,
    payload: Record<string, unknown>,
    autoInject = false,
  ): Promise<void> {
    try {
      await chrome.tabs.sendMessage(tabId, payload);
    } catch {
      if (!autoInject) return;
      // Tab may have been open prior to extension install/reload — auto-inject content.js and retry once
      try {
        const tab = await chrome.tabs.get(tabId);
        if (!tab.url || !/^https?:\/\//i.test(tab.url)) return;
        await chrome.scripting.executeScript({
          target: { tabId },
          files: ["content.js"],
        });
        await chrome.tabs.sendMessage(tabId, payload);
      } catch {
        // Ignore on restricted pages (chrome://, Chrome Web Store, etc.)
      }
    }
  }

  private async markTabInBlueGroup(tabId: number, seq: number): Promise<void> {
    try {
      if (this.tabOverlaySeq.get(tabId) !== seq || !this.activeAgentTabs.has(tabId)) return;
      const tab = await chrome.tabs.get(tabId);
      if (tab.pinned) return;
      if (this.tabOverlaySeq.get(tabId) !== seq || !this.activeAgentTabs.has(tabId)) return;

      let targetGroupId: number | null = this.agentGroupId;
      if (targetGroupId === null) {
        try {
          const existingGroups = await chrome.tabGroups.query({
            windowId: tab.windowId,
            title: "Jarvis",
            color: "cyan",
          });
          if (existingGroups.length > 0 && typeof existingGroups[0].id === "number") {
            targetGroupId = existingGroups[0].id;
          }
        } catch {
          // Ignore if tabGroups.query is unavailable
        }
      }

      let groupId: number;
      if (targetGroupId !== null) {
        try {
          const existing = await chrome.tabGroups.get(targetGroupId);
          if (existing.windowId === tab.windowId) {
            groupId = await chrome.tabs.group({ groupId: targetGroupId, tabIds: [tabId] });
          } else {
            groupId = await chrome.tabs.group({ tabIds: [tabId] });
          }
        } catch {
          groupId = await chrome.tabs.group({ tabIds: [tabId] });
        }
      } else {
        groupId = await chrome.tabs.group({ tabIds: [tabId] });
      }

      // Guard against deactivation while grouping was in flight
      if (this.tabOverlaySeq.get(tabId) !== seq || !this.activeAgentTabs.has(tabId)) {
        try {
          await chrome.tabs.ungroup([tabId]);
        } catch {
          // ignore
        }
        return;
      }

      this.agentGroupId = groupId;
      await chrome.tabGroups.update(groupId, {
        title: "Jarvis",
        color: "cyan",
        collapsed: false,
      });
    } catch {
      // Non-fatal if tabGroups is unavailable or tab closed
    }
  }

  private async unmarkTabFromBlueGroup(tabId: number): Promise<void> {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (!tab.groupId || tab.groupId === -1) return;
      if (tab.groupId === this.agentGroupId) {
        await chrome.tabs.ungroup([tabId]);
        return;
      }
      // Also clean up Jarvis group if service worker restarted and lost agentGroupId
      const group = await chrome.tabGroups.get(tab.groupId);
      if (
        (group.title === "Jarvis" && group.color === "cyan") ||
        (group.title === "✦ Antigravity" && group.color === "blue")
      ) {
        await chrome.tabs.ungroup([tabId]);
      }
    } catch {
      // Ignore if tab already closed or group gone
    }
  }

  private async waitForOverlayReady(tabId: number): Promise<boolean> {
    if (!this.activeAgentTabs.has(tabId)) return false;
    const pending = this.pendingOverlayOps.get(tabId);
    if (pending) {
      await pending.catch(() => {});
    }
    return this.activeAgentTabs.has(tabId);
  }

  private async moveVisualCursor(
    tabId: number,
    x: number,
    y: number,
    label?: string,
    click = false,
    rect?: { left: number; top: number; width: number; height: number },
  ): Promise<boolean> {
    if (!(await this.waitForOverlayReady(tabId))) return false;
    await this.sendOverlayMessage(
      tabId,
      {
        type: "agy_cursor_move",
        x,
        y,
        label,
        click,
        rect,
        clickDelayMs: 170,
      },
      false,
    );
    return true;
  }

  private async sendCursorScroll(
    tabId: number,
    direction: "down" | "up" | "left" | "right",
    label: string,
    x?: number,
    y?: number,
    rect?: { left: number; top: number; width: number; height: number },
  ): Promise<boolean> {
    if (!(await this.waitForOverlayReady(tabId))) return false;
    await this.sendOverlayMessage(
      tabId,
      {
        type: "agy_cursor_scroll",
        direction,
        label,
        x,
        y,
        rect,
      },
      false,
    );
    return true;
  }

  private async showReadingCursor(tabId: number): Promise<void> {
    if (!(await this.waitForOverlayReady(tabId))) return;
    await this.sendOverlayMessage(
      tabId,
      {
        type: "agy_cursor_read",
        label: "Lendo",
      },
      false,
    );
  }

  private async listMedia(tab: chrome.tabs.Tab): Promise<{
    tabId: number;
    pageUrl: string;
    pageTitle: string;
    drmDetectedOnPage: boolean;
    items: MediaItem[];
  }> {
    const tabId = tab.id!;
    const networkItems = this.media.getNetworkMedia(tabId).map((item) => ({
      ...item,
      referer: item.referer || tab.url,
      pageTitle: tab.title,
    }));

    let domItems: MediaItem[] = [];
    let drmDetectedOnPage = false;

    try {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
          const videos = Array.from(document.querySelectorAll("video"));
          const found: Array<{
            url: string;
            mimeType?: string;
            drmProtected: boolean;
          }> = [];
          let anyDrm = false;

          for (const v of videos) {
            const hasDrm = Boolean((v as HTMLVideoElement & { mediaKeys?: unknown }).mediaKeys);
            if (hasDrm) anyDrm = true;

            const src = v.currentSrc || v.src;
            if (src) {
              found.push({ url: src, drmProtected: hasDrm });
            }
            for (const s of Array.from(v.querySelectorAll("source"))) {
              if (s.src) {
                found.push({
                  url: s.src,
                  mimeType: s.type || undefined,
                  drmProtected: hasDrm,
                });
              }
            }
          }
          return { found, anyDrm };
        },
      });

      if (result) {
        drmDetectedOnPage = Boolean(result.anyDrm);
        const now = Date.now();
        domItems = result.found.map((entry, idx) => {
          const isBlob = entry.url.startsWith("blob:");
          const isHls = /\.m3u8(\?|#|$)/i.test(entry.url);
          const isDash = /\.mpd(\?|#|$)/i.test(entry.url);
          return {
            id: `dom_${idx}_${now}`,
            tabId,
            url: entry.url,
            kind: isBlob ? "blob" : isHls ? "hls" : isDash ? "dash" : "direct",
            source: "dom",
            mimeType: entry.mimeType,
            referer: tab.url,
            pageTitle: tab.title,
            drmProtected: entry.drmProtected,
            timestamp: now,
          };
        });
      }
    } catch {
      // Restricted page
    }

    // Deduplicate by URL, preferring network entries (which have MIME + sizeBytes)
    const seen = new Map<string, MediaItem>();
    for (const item of networkItems) {
      seen.set(item.url, {
        ...item,
        drmProtected: drmDetectedOnPage || item.drmProtected,
      });
    }
    for (const item of domItems) {
      if (!seen.has(item.url)) {
        seen.set(item.url, item);
      }
    }

    return {
      tabId,
      pageUrl: tab.url ?? "",
      pageTitle: tab.title ?? "",
      drmDetectedOnPage,
      items: Array.from(seen.values()),
    };
  }
}
