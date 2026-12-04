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
    const MAX_VIDEOS = 40;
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

    // What the page says about its video: enough to show a stream as "this
    // video" instead of an address. A <video> that names a manifest directly
    // describes that stream; the largest one describes the page.
    const media = { title: "", poster: "", durationSeconds: 0, items: [] };
    function httpUrl(rawValue) {
      try {
        const value = String(rawValue || "").trim();
        if (!value) {
          // An empty address would resolve to the page itself.
          return "";
        }
        const url = new URL(value, document.baseURI);
        url.hash = "";
        return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password &&
          url.href.length <= MAX_URL_LENGTH ? url.href : "";
      } catch (_error) {
        return "";
      }
    }
    try {
      const meta = (selector) => {
        const element = document.querySelector(selector);
        return element ? String(element.getAttribute("content") || "") : "";
      };
      media.title = meta('meta[property="og:title"]').slice(0, 300);
      media.poster = httpUrl(meta('meta[property="og:image"]') || meta('meta[name="twitter:image"]'));
      const declared = Number(meta('meta[property="video:duration"]') || meta('meta[property="og:video:duration"]'));
      if (Number.isFinite(declared) && declared > 0) {
        media.durationSeconds = declared;
      }
      const videos = document.querySelectorAll("video");
      let largest = 0;
      for (let index = 0; index < Math.min(videos.length, MAX_VIDEOS); index += 1) {
        const video = videos[index];
        const facts = {
          poster: httpUrl(video.getAttribute("poster")),
          durationSeconds: Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0,
          width: Number(video.videoWidth) || 0,
          height: Number(video.videoHeight) || 0
        };
        const named = [video.currentSrc, video.getAttribute("src")];
        const sources = video.querySelectorAll("source[src]");
        for (let position = 0; position < Math.min(sources.length, 8); position += 1) {
          named.push(sources[position].getAttribute("src"));
        }
        for (const value of named) {
          const url = httpUrl(value);
          if (url && found.has(url) && media.items.length < MAX_CANDIDATES) {
            media.items.push({ url, ...facts });
          }
        }
        const box = video.getBoundingClientRect();
        const area = box.width * box.height;
        if (area > largest && (facts.poster || facts.durationSeconds)) {
          largest = area;
          media.poster = facts.poster || media.poster;
          media.durationSeconds = facts.durationSeconds || media.durationSeconds;
        }
      }
    } catch (_error) {
      // The page keeps whatever was read before it failed.
    }

    return {
      pageUrl: String(location.href).slice(0, MAX_URL_LENGTH),
      pageTitle: String(document.title || "").slice(0, 300),
      topFrame: window === window.top,
      // When this document started, so that network detection can leave out
      // manifests requested by a page the tab has since left.
      startedAt: Number(performance.timeOrigin) || 0,
      candidates: Array.from(found, ([url, kind]) => ({ url, kind })),
      media
    };
  }

  root.AnyDownloadStreamDetector = detectStreamCandidates;
  if (typeof module === "object" && module.exports) {
    module.exports = detectStreamCandidates;
  }
})(typeof globalThis === "object" ? globalThis : this);
