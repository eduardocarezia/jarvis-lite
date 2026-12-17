import type { MediaItem, MediaKind } from "@jarvis-lite/shared";

const MAX_MEDIA_PER_TAB = 60;

const DIRECT_VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|ogv)(\?|#|$)/i;
const HLS_EXT_RE = /\.m3u8(\?|#|$)/i;
const DASH_EXT_RE = /\.mpd(\?|#|$)/i;
const SEGMENT_EXT_RE = /\.(ts|m4s|m4a|cmfv|cmfa)(\?|#|$)/i;

function normalizeMediaUrl(rawUrl: string): { url: string; strippedRange: boolean } {
  try {
    const parsed = new URL(rawUrl);
    let strippedRange = false;
    if (parsed.searchParams.has("bytestart") || parsed.searchParams.has("byteend")) {
      parsed.searchParams.delete("bytestart");
      parsed.searchParams.delete("byteend");
      strippedRange = true;
    }
    return { url: parsed.toString(), strippedRange };
  } catch {
    return { url: rawUrl, strippedRange: false };
  }
}

function detectTrackType(url: string, contentType?: string, strippedRange?: boolean): "video" | "audio" | "muxed" {
  const ct = (contentType || "").toLowerCase();
  if (ct.startsWith("audio/")) return "audio";

  try {
    const parsed = new URL(url);
    const efg = parsed.searchParams.get("efg");
    if (efg) {
      const decoded = atob(efg.replace(/-/g, "+").replace(/_/g, "/"));
      if (/_audio/i.test(decoded) || /heaac/i.test(decoded)) return "audio";
      if (/dash_/i.test(decoded)) return "video";
    }
  } catch {
    // ignore malformed base64
  }

  if (/audio/i.test(url) && !/video/i.test(url)) return "audio";
  return strippedRange ? "video" : "muxed";
}

function classifyMedia(url: string, contentType?: string): MediaKind | null {
  const ct = (contentType || "").toLowerCase().split(";")[0].trim();

  if (
    ct === "application/vnd.apple.mpegurl" ||
    ct === "application/x-mpegurl" ||
    ct === "audio/mpegurl" ||
    HLS_EXT_RE.test(url)
  ) {
    return "hls";
  }

  if (ct === "application/dash+xml" || DASH_EXT_RE.test(url)) {
    return "dash";
  }

  // Skip raw HLS/DASH media segments so the list stays focused on downloadable videos & playlists
  if (SEGMENT_EXT_RE.test(url) && !ct.startsWith("video/mp4")) {
    return null;
  }

  if (ct.startsWith("video/") || ct === "audio/mp4" || ct === "audio/webm" || DIRECT_VIDEO_EXT_RE.test(url)) {
    return "direct";
  }

  return null;
}

function sanitizeFilename(raw: string, fallbackExt = "mp4"): string {
  const cleaned = raw
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  if (!cleaned) return `video-${Date.now()}.${fallbackExt}`;
  return /\.[a-z0-9]{2,5}$/i.test(cleaned) ? cleaned : `${cleaned}.${fallbackExt}`;
}

export class MediaSniffer {
  private byTab = new Map<number, Map<string, MediaItem>>();

  constructor() {
    chrome.webRequest.onHeadersReceived.addListener(
      (details) => {
        if (details.tabId < 0) return;
        if (details.statusCode && details.statusCode >= 400) return;

        const headers = details.responseHeaders ?? [];
        const ctHeader = headers.find((h) => h.name.toLowerCase() === "content-type")?.value;
        const clHeader = headers.find((h) => h.name.toLowerCase() === "content-length")?.value;
        const kind = classifyMedia(details.url, ctHeader);
        if (!kind) return;

        const sizeBytes = clHeader ? Number(clHeader) : undefined;
        // Ignore tiny 1-2KB tracking/probe video responses
        if (kind === "direct" && sizeBytes !== undefined && sizeBytes > 0 && sizeBytes < 16_384) {
          return;
        }

        const { url: normalizedUrl, strippedRange } = normalizeMediaUrl(details.url);
        const trackType = detectTrackType(normalizedUrl, ctHeader, strippedRange);

        let tabMap = this.byTab.get(details.tabId);
        if (!tabMap) {
          tabMap = new Map();
          this.byTab.set(details.tabId, tabMap);
        }

        const existing = tabMap.get(normalizedUrl);
        const totalSize =
          strippedRange && existing?.sizeBytes && sizeBytes
            ? existing.sizeBytes + sizeBytes
            : Number.isFinite(sizeBytes)
              ? sizeBytes
              : existing?.sizeBytes;

        const item: MediaItem = {
          id: existing?.id ?? `net_${details.requestId}`,
          tabId: details.tabId,
          url: normalizedUrl,
          kind,
          trackType,
          source: "network",
          mimeType: ctHeader?.split(";")[0].trim(),
          sizeBytes: totalSize,
          referer: details.initiator || existing?.referer || undefined,
          timestamp: Date.now(),
        };

        tabMap.set(normalizedUrl, item);
        if (tabMap.size > MAX_MEDIA_PER_TAB) {
          const firstKey = tabMap.keys().next().value;
          if (firstKey) tabMap.delete(firstKey);
        }
      },
      { urls: ["http://*/*", "https://*/*"] },
      ["responseHeaders"],
    );

    chrome.tabs.onRemoved.addListener((tabId) => {
      this.byTab.delete(tabId);
    });

    chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
      if (changeInfo.url) {
        this.byTab.delete(tabId);
      }
    });
  }

  getNetworkMedia(tabId: number): MediaItem[] {
    const tabMap = this.byTab.get(tabId);
    if (!tabMap) return [];
    return Array.from(tabMap.values()).sort((a, b) => b.timestamp - a.timestamp);
  }

  async downloadDirect(options: {
    url: string;
    filename?: string;
    subfolder?: string;
  }): Promise<{ downloadId: number; filename: string; state: string }> {
    const subfolder = (options.subfolder || "antigravity-media").replace(/^\/+|\/+$/g, "");
    let ext = "mp4";
    try {
      const pathname = new URL(options.url).pathname;
      const match = pathname.match(/\.([a-z0-9]{2,5})$/i);
      if (match) ext = match[1].toLowerCase();
    } catch {
      // default mp4
    }

    const baseName = sanitizeFilename(options.filename || `video-${Date.now()}.${ext}`, ext);
    const targetPath = subfolder ? `${subfolder}/${baseName}` : baseName;

    const downloadId = await chrome.downloads.download({
      url: options.url,
      filename: targetPath,
      conflictAction: "uniquify",
      saveAs: false,
    });

    return {
      downloadId,
      filename: targetPath,
      state: "started",
    };
  }
}
