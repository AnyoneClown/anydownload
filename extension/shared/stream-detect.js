(function attachAnyDownloadStreamDetector(root) {
  "use strict";

  // Finds HLS and DASH manifest URLs a page exposes. Injected with
  // scripting.executeScript, so it must stay self-contained: no closures and
  // no other extension globals.
  //
  // Players that use Media Source Extensions show only a blob: URL in the
  // DOM, so besides markup this reads the page's Resource Timing entries,
  // which list the manifests the page itself has already requested. That
  // buffer is small (250 entries by default) and does not include requests
  // made by workers, so on a busy page this finds nothing: network detection
  // (shared/stream-catcher.js) or a manually pasted URL covers that case.
  function detectStreamCandidates() {
    const MAX_CANDIDATES = 24;
    const MAX_ELEMENTS = 4000;
    const MAX_ENTRIES = 4000;
    const MAX_URL_LENGTH = 16384;
    const found = new Map();

    function kindOf(url, mimeType) {
      const mime = String(mimeType || "").split(";", 1)[0].trim().toLowerCase();
      if (/mpegurl$/.test(mime)) {
        return "hls";
      }
      if (/dash\+xml$/.test(mime)) {
        return "dash";
      }
      const match = /\.(m3u8|mpd)$/i.exec(url.pathname);
      if (match) {
        return match[1].toLowerCase() === "mpd" ? "dash" : "hls";
      }
      return "";
    }

    function add(rawValue, mimeType) {
      if (found.size >= MAX_CANDIDATES || typeof rawValue !== "string") {
        return;
      }
      const value = rawValue.trim();
      if (!value || value.length > MAX_URL_LENGTH) {
        return;
      }
      let url;
      try {
        url = new URL(value, document.baseURI);
      } catch (_error) {
        return;
      }
      if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
        return;
      }
      const kind = kindOf(url, mimeType);
      if (!kind) {
        return;
      }
      url.hash = "";
      if (!found.has(url.href)) {
        found.set(url.href, kind);
      }
    }

    try {
      const elements = document.querySelectorAll(
        "video[src], audio[src], source[src], a[href], link[href], [data-src], [data-hls], [data-stream-url]"
      );
      const count = Math.min(elements.length, MAX_ELEMENTS);
      for (let index = 0; index < count; index += 1) {
        const element = elements[index];
        const type = element.getAttribute("type") || "";
        add(element.getAttribute("src") || "", type);
        add(element.getAttribute("href") || "", type);
        add(element.getAttribute("data-src") || "", type);
        add(element.getAttribute("data-hls") || "", "application/vnd.apple.mpegurl");
        add(element.getAttribute("data-stream-url") || "", type);
      }
    } catch (_error) {
      // A detached or unusual document: fall through to Resource Timing.
    }

    try {
      const entries = performance.getEntriesByType("resource");
      const count = Math.min(entries.length, MAX_ENTRIES);
      for (let index = 0; index < count; index += 1) {
        add(entries[index].name, "");
      }
    } catch (_error) {
      // Resource Timing is unavailable in this document.
    }

    return {
      pageUrl: String(location.href).slice(0, MAX_URL_LENGTH),
      pageTitle: String(document.title || "").slice(0, 300),
      topFrame: window === window.top,
      // When this document started, so that network detection can leave out
      // manifests requested by a page the tab has since left.
      startedAt: Number(performance.timeOrigin) || 0,
      candidates: Array.from(found, ([url, kind]) => ({ url, kind }))
    };
  }

  root.AnyDownloadStreamDetector = detectStreamCandidates;
  if (typeof module === "object" && module.exports) {
    module.exports = detectStreamCandidates;
  }
})(typeof globalThis === "object" ? globalThis : this);
