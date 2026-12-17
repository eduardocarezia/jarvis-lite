import type { ConsoleLogEntry, NetworkRequestEntry } from "@jarvis-lite/shared";

const MAX_BUFFER = 120;

interface TabDebugState {
  attached: boolean;
  consoleLogs: ConsoleLogEntry[];
  networkRequests: NetworkRequestEntry[];
  requestIndex: Map<string, NetworkRequestEntry>;
}

export class CdpDebuggerManager {
  private states = new Map<number, TabDebugState>();

  constructor() {
    chrome.debugger.onEvent.addListener((source, method, params) => {
      if (typeof source.tabId !== "number") return;
      this.handleDebuggerEvent(source.tabId, method, (params ?? {}) as Record<string, unknown>);
    });

    chrome.debugger.onDetach.addListener((source) => {
      if (typeof source.tabId !== "number") return;
      const state = this.states.get(source.tabId);
      if (state) state.attached = false;
    });

    chrome.tabs.onRemoved.addListener((tabId) => {
      this.states.delete(tabId);
    });
  }

  private getOrCreateState(tabId: number): TabDebugState {
    let state = this.states.get(tabId);
    if (!state) {
      state = {
        attached: false,
        consoleLogs: [],
        networkRequests: [],
        requestIndex: new Map(),
      };
      this.states.set(tabId, state);
    }
    return state;
  }

  async ensureAttached(tabId: number): Promise<void> {
    const state = this.getOrCreateState(tabId);
    if (state.attached) return;

    try {
      await chrome.debugger.attach({ tabId }, "1.3");
      state.attached = true;
      await Promise.allSettled([
        chrome.debugger.sendCommand({ tabId }, "DOM.enable"),
        chrome.debugger.sendCommand({ tabId }, "Runtime.enable"),
        chrome.debugger.sendCommand({ tabId }, "Log.enable"),
        chrome.debugger.sendCommand({ tabId }, "Network.enable"),
        chrome.debugger.sendCommand({ tabId }, "Page.enable"),
      ]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("Already attached")) {
        state.attached = true;
        return;
      }
      throw new Error(`Não foi possível anexar o Chrome Debugger à aba ${tabId}: ${msg}`);
    }
  }

  async sendCommand<T = Record<string, unknown>>(
    tabId: number,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    await this.ensureAttached(tabId);
    return (await chrome.debugger.sendCommand({ tabId }, method, params)) as T;
  }

  async getConsoleLogs(tabId: number, limit = 50): Promise<ConsoleLogEntry[]> {
    await this.ensureAttached(tabId);
    const state = this.getOrCreateState(tabId);
    return state.consoleLogs.slice(-limit);
  }

  async getNetworkRequests(
    tabId: number,
    failedOnly = false,
    limit = 50,
  ): Promise<NetworkRequestEntry[]> {
    await this.ensureAttached(tabId);
    const state = this.getOrCreateState(tabId);
    const list = failedOnly
      ? state.networkRequests.filter((r) => r.failed || (r.status !== undefined && r.status >= 400))
      : state.networkRequests;
    return list.slice(-limit);
  }

  async captureScreenshot(
    tabId: number,
    format: "jpeg" | "png" = "jpeg",
    quality = 75,
  ): Promise<string> {
    const res = await this.sendCommand<{ data: string }>(tabId, "Page.captureScreenshot", {
      format,
      ...(format === "jpeg" ? { quality } : {}),
    });
    return res.data;
  }

  async dispatchClick(tabId: number, x: number, y: number, doubleClick = false): Promise<void> {
    await this.sendCommand(tabId, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x,
      y,
    });
    const clickCount = doubleClick ? 2 : 1;
    for (let i = 1; i <= clickCount; i++) {
      await this.sendCommand(tabId, "Input.dispatchMouseEvent", {
        type: "mousePressed",
        x,
        y,
        button: "left",
        clickCount: i,
      });
      await this.sendCommand(tabId, "Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x,
        y,
        button: "left",
        clickCount: i,
      });
    }
  }

  async dispatchKey(tabId: number, key: string): Promise<void> {
    const specialMap: Record<string, { code: string; keyCode: number; text?: string }> = {
      Enter: { code: "Enter", keyCode: 13, text: "\r" },
      Tab: { code: "Tab", keyCode: 9 },
      Escape: { code: "Escape", keyCode: 27 },
      Backspace: { code: "Backspace", keyCode: 8 },
      ArrowDown: { code: "ArrowDown", keyCode: 40 },
      ArrowUp: { code: "ArrowUp", keyCode: 38 },
      ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
      ArrowRight: { code: "ArrowRight", keyCode: 39 },
      Space: { code: "Space", keyCode: 32, text: " " },
    };

    const meta = specialMap[key];
    await this.sendCommand(tabId, "Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: key === "Space" ? " " : key,
      code: meta?.code ?? key,
      windowsVirtualKeyCode: meta?.keyCode ?? key.charCodeAt(0),
      ...(meta?.text ? { text: meta.text } : {}),
    });
    if (meta?.text) {
      await this.sendCommand(tabId, "Input.dispatchKeyEvent", {
        type: "char",
        text: meta.text,
      });
    }
    await this.sendCommand(tabId, "Input.dispatchKeyEvent", {
      type: "keyUp",
      key: key === "Space" ? " " : key,
      code: meta?.code ?? key,
      windowsVirtualKeyCode: meta?.keyCode ?? key.charCodeAt(0),
    });
  }

  async evaluateJs(tabId: number, expression: string): Promise<unknown> {
    const res = await this.sendCommand<{
      result?: { value?: unknown; description?: string; type?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(tabId, "Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });

    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          "Erro ao executar JavaScript.",
      );
    }

    return res.result?.value ?? res.result?.description ?? null;
  }

  async setFileInputFiles(
    tabId: number,
    options: { ref?: string; selector?: string; files: string[] },
  ): Promise<{ attached: boolean; fileCount: number }> {
    await this.ensureAttached(tabId);
    await this.sendCommand(tabId, "DOM.getDocument", { depth: 0 });

    const lookupExpr = options.ref
      ? `document.querySelector('[data-agy-ref=' + ${JSON.stringify(JSON.stringify(options.ref))} + ']')`
      : `document.querySelector(${JSON.stringify(options.selector || "input[type='file']")})`;

    const evalRes = await this.sendCommand<{
      result?: { objectId?: string; subtype?: string };
      exceptionDetails?: { text?: string };
    }>(tabId, "Runtime.evaluate", {
      expression: lookupExpr,
      returnByValue: false,
    });

    const objectId = evalRes.result?.objectId;
    if (!objectId) {
      throw new Error(
        `Elemento <input type="file"> não encontrado (${options.ref ?? options.selector ?? "input[type='file']"}).`,
      );
    }

    const nodeRes = await this.sendCommand<{ nodeId?: number }>(tabId, "DOM.requestNode", {
      objectId,
    });
    if (!nodeRes.nodeId) {
      throw new Error("Não foi possível resolver o nodeId do input de arquivo via CDP.");
    }

    await this.sendCommand(tabId, "DOM.setFileInputFiles", {
      nodeId: nodeRes.nodeId,
      files: options.files,
    });

    return {
      attached: true,
      fileCount: options.files.length,
    };
  }

  private handleDebuggerEvent(tabId: number, method: string, params: Record<string, unknown>): void {
    const state = this.getOrCreateState(tabId);

    if (method === "Runtime.consoleAPICalled") {
      const args = (params.args as Array<{ value?: unknown; description?: string }> | undefined) ?? [];
      const text = args
        .map((a) => (a.value !== undefined ? String(a.value) : a.description ?? ""))
        .join(" ");
      state.consoleLogs.push({
        timestamp: Date.now(),
        level: String(params.type ?? "log"),
        text: text.slice(0, 1000),
      });
      if (state.consoleLogs.length > MAX_BUFFER) state.consoleLogs.shift();
      return;
    }

    if (method === "Log.entryAdded") {
      const entry = (params.entry ?? {}) as Record<string, unknown>;
      state.consoleLogs.push({
        timestamp: Date.now(),
        level: String(entry.level ?? "error"),
        text: String(entry.text ?? "").slice(0, 1000),
        url: typeof entry.url === "string" ? entry.url : undefined,
        lineNumber: typeof entry.lineNumber === "number" ? entry.lineNumber : undefined,
      });
      if (state.consoleLogs.length > MAX_BUFFER) state.consoleLogs.shift();
      return;
    }

    if (method === "Network.requestWillBeSent") {
      const req = (params.request ?? {}) as Record<string, unknown>;
      const requestId = String(params.requestId ?? "");
      if (!requestId) return;
      const entry: NetworkRequestEntry = {
        timestamp: Date.now(),
        requestId,
        method: String(req.method ?? "GET"),
        url: String(req.url ?? "").slice(0, 500),
      };
      state.requestIndex.set(requestId, entry);
      state.networkRequests.push(entry);
      if (state.networkRequests.length > MAX_BUFFER) {
        const removed = state.networkRequests.shift();
        if (removed) state.requestIndex.delete(removed.requestId);
      }
      return;
    }

    if (method === "Network.responseReceived") {
      const requestId = String(params.requestId ?? "");
      const response = (params.response ?? {}) as Record<string, unknown>;
      const entry = state.requestIndex.get(requestId);
      if (entry) {
        entry.status = typeof response.status === "number" ? response.status : undefined;
        entry.statusText = typeof response.statusText === "string" ? response.statusText : undefined;
        entry.mimeType = typeof response.mimeType === "string" ? response.mimeType : undefined;
      }
      return;
    }

    if (method === "Network.loadingFailed") {
      const requestId = String(params.requestId ?? "");
      const entry = state.requestIndex.get(requestId);
      if (entry) {
        entry.failed = true;
        entry.errorText = String(params.errorText ?? "Failed");
      }
    }
  }
}
