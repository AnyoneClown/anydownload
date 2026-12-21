(function attachBackgroundSources(root) {
  "use strict";

  // What a download really fetches: context-menu media, YouTube and Bunkr
  // addresses resolved again when their turn comes, data: URLs handed to
  // Firefox as object URLs until the download ends, and validated batches.
  function create() {
    const Core = globalThis.ImageDownloaderCore;
    const YouTube = globalThis.AnyDownloadYouTube;
    const collectYouTubeMediaFromPage = globalThis.AnyDownloadYouTubeCollector ||
      (YouTube && YouTube.collectYouTubeMediaFromPage);
    const DownloadLedger = globalThis.AnyDownloadLedger;
    const { t } = globalThis.AnyDownloadI18n;
    const DOWNLOAD_SETTINGS_KEY = "downloadSettings:v1";
    const DOWNLOAD_RETENTION_POLL_MS = 1000;
    const DOWNLOAD_RETENTION_POLL_MAX_MS = 30000;
    const DOWNLOAD_RETENTION_MAX_MS = 24 * 60 * 60 * 1000;
    const retainedObjectUrls = new Map();
    const youtubeResolutionCache = new Map();

    function normalizedMediaUrl(value) {
      const result = Core.validateMediaUrl(value);
      return result.ok ? result.value : "";
    }

    function isStreamingVideoManifestUrl(value) {
      try {
        const parsed = new URL(String(value || ""));
        if (/\.(?:m3u8|mpd)$/i.test(parsed.pathname)) {
          return true;
        }
        const format = (parsed.searchParams.get("format") || parsed.searchParams.get("fm") || "")
          .toLowerCase()
          .replace(/^(?:application|video)\//, "");
        return ["dash+xml", "dash", "hls", "m3u8", "mpd", "mpegurl", "vnd.apple.mpegurl", "x-mpegurl"]
          .includes(format);
      } catch (_error) {
        return false;
      }
    }

    function safeContextMedia(image) {
      const url = normalizedMediaUrl(image && image.url);
      if (!url) {
        return null;
      }
      return {
        url,
        previewUrl: normalizedMediaUrl(image && image.previewUrl),
        filename: String(image && image.filename || "").slice(0, 500),
        identityKey: String(image && image.identityKey || "").slice(0, 300),
        alt: String(image && image.alt || "").slice(0, 500),
        width: Math.max(0, Number(image && image.width) || 0),
        height: Math.max(0, Number(image && image.height) || 0),
        duration: Math.max(0, Number(image && image.duration) || 0),
        mediaType: image && image.mediaType === "video" ? "video" : "image",
        mimeType: String(image && image.mimeType || "").slice(0, 100),
        sourceProvider: String(image && image.sourceProvider || "").slice(0, 50),
        videoId: /^[A-Za-z0-9_-]{11}$/.test(String(image && image.videoId || ""))
          ? String(image.videoId)
          : "",
        qualityLabel: String(image && image.qualityLabel || "").slice(0, 40),
        hasAudio: typeof (image && image.hasAudio) === "boolean" ? image.hasAudio : null,
        itag: Math.max(0, Math.round(Number(image && image.itag) || 0)),
        kinds: Array.from(image && image.kinds || [])
          .slice(0, 8)
          .map((kind) => String(kind).slice(0, 50))
      };
    }

    function isYouTubeVideoPageUrl(value) {
      return Boolean(
        YouTube &&
        typeof YouTube.isYouTubeUrl === "function" &&
        YouTube.isYouTubeUrl(value) &&
        /(?:[?&]v=[A-Za-z0-9_-]{11}(?:[&#]|$)|\/(?:embed|live|shorts|v)\/[A-Za-z0-9_-]{11}(?:[/?#]|$)|youtu\.be\/[A-Za-z0-9_-]{11}(?:[/?#]|$))/i.test(String(value || ""))
      );
    }

    function youtubeVideoIdFromPageUrl(value) {
      if (!isYouTubeVideoPageUrl(value)) {
        return "";
      }
      try {
        const parsed = new URL(String(value || ""));
        const queryId = String(parsed.searchParams.get("v") || "");
        if (/^[A-Za-z0-9_-]{11}$/.test(queryId)) {
          return queryId;
        }
        const parts = parsed.pathname.split("/").filter(Boolean);
        const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
        const candidate = hostname === "youtu.be"
          ? parts[0]
          : ["embed", "live", "shorts", "v"].includes(String(parts[0] || "").toLowerCase())
            ? parts[1]
            : "";
        return /^[A-Za-z0-9_-]{11}$/.test(String(candidate || "")) ? candidate : "";
      } catch (_error) {
        return "";
      }
    }

    function youtubeQueueUrl(pageUrl, mediaUrl, mediaType) {
      const videoId = mediaType === "video" ? youtubeVideoIdFromPageUrl(pageUrl) : "";
      if (!videoId) {
        return "";
      }
      try {
        const media = new URL(String(mediaUrl || ""));
        const hostname = media.hostname.toLowerCase().replace(/\.$/, "");
        if (media.protocol !== "https:" ||
          (hostname !== "googlevideo.com" && !hostname.endsWith(".googlevideo.com"))) {
          return "";
        }
        const itag = Number(media.searchParams.get("itag"));
        const queued = new URL("https://www.youtube.com/watch");
        queued.searchParams.set("v", videoId);
        queued.searchParams.set("anydownload_provider", "youtube");
        if (Number.isSafeInteger(itag) && itag > 0 && itag <= 1000000) {
          queued.searchParams.set("anydownload_itag", String(itag));
        }
        return queued.href;
      } catch (_error) {
        return "";
      }
    }

    function youtubeQueueTaskDetails(value) {
      try {
        const parsed = new URL(String(value || ""));
        if (
          parsed.protocol !== "https:" ||
          parsed.hostname.toLowerCase().replace(/\.$/, "") !== "www.youtube.com" ||
          parsed.pathname !== "/watch" ||
          parsed.searchParams.get("anydownload_provider") !== "youtube"
        ) {
          return null;
        }
        const videoId = String(parsed.searchParams.get("v") || "");
        if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
          return null;
        }
        const rawItag = Number(parsed.searchParams.get("anydownload_itag"));
        return {
          videoId,
          itag: Number.isSafeInteger(rawItag) && rawItag > 0 && rawItag <= 1000000
            ? rawItag
            : 0,
          pageUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`
        };
      } catch (_error) {
        return null;
      }
    }

    function validatedGoogleVideoUrl(value) {
      const normalized = normalizedMediaUrl(value);
      if (!normalized) {
        return "";
      }
      try {
        const parsed = new URL(normalized);
        const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
        return parsed.protocol === "https:" &&
          (hostname === "googlevideo.com" || hostname.endsWith(".googlevideo.com"))
          ? normalized
          : "";
      } catch (_error) {
        return "";
      }
    }

    // The chosen quality of a video can be gone when its turn to download
    // comes. The message names no video: it may come from a private window.
    async function announceOtherQuality(videoId, format) {
      if (!browser.notifications || typeof browser.notifications.create !== "function") {
        return;
      }
      const stored = (await browser.storage.local.get(DOWNLOAD_SETTINGS_KEY))[DOWNLOAD_SETTINGS_KEY];
      const quality = String(format.qualityLabel || format.height && `${format.height}p` || "").slice(0, 40);
      if (!quality || stored && stored.notifyOnComplete === false) {
        return;
      }
      await browser.notifications.create(`anydownload-quality:${videoId}`, {
        type: "basic",
        iconUrl: browser.runtime.getURL("icons/image-downloader-illustrated-v2-96.png"),
        title: t("Another video quality"),
        message: t("YouTube no longer offers the quality you chose. AnyDownload is downloading {quality} instead.", { quality })
      });
    }

    async function resolveQueueMediaUrl(task) {
      const details = youtubeQueueTaskDetails(task && task.url);
      if (!details) {
        return task.url;
      }
      if (typeof collectYouTubeMediaFromPage !== "function") {
        throw new Error("The YouTube direct-file resolver is unavailable.");
      }

      const now = Date.now();
      if (Number(task && task.attempt) > 1) {
        youtubeResolutionCache.delete(details.videoId);
      }
      let cached = youtubeResolutionCache.get(details.videoId);
      if (!cached || cached.expiresAt <= now) {
        const scan = await collectYouTubeMediaFromPage({
          pageUrl: details.pageUrl,
          pageTitle: String(task && task.filename || "YouTube video").slice(0, 300),
          includeVideoOnly: true,
          maxFormats: 24,
          maxPayloadLength: Core.MAX_BATCH_TOTAL_URL_LENGTH,
          maxResponses: 1,
          maxScripts: 0,
          maxResponseBytes: 8000000,
          requestTimeoutMs: 10000
        });
        const images = scan && Array.isArray(scan.images)
          ? scan.images.filter((image) => image && image.mediaType === "video")
          : [];
        if (!images.length) {
          const explanation = scan && Array.isArray(scan.warnings)
            ? scan.warnings.map((warning) => String(warning).slice(0, 500)).join(" ")
            : "";
          throw new Error(explanation || "YouTube did not expose a complete direct video file.");
        }
        cached = { images, expiresAt: now + 120000 };
        if (youtubeResolutionCache.size >= 16) {
          youtubeResolutionCache.delete(youtubeResolutionCache.keys().next().value);
        }
        youtubeResolutionCache.set(details.videoId, cached);
      }

      const selected = details.itag
        ? cached.images.find((image) => Number(image.itag) === details.itag)
        : null;
      const candidate = selected ||
        cached.images.find((image) => image.hasAudio === true) ||
        cached.images[0];
      const directUrl = validatedGoogleVideoUrl(candidate && candidate.url);
      if (!directUrl) {
        throw new Error("YouTube returned an invalid direct video URL.");
      }
      if (details.itag && !selected) {
        announceOtherQuality(details.videoId, candidate).catch(() => undefined);
      }
      return directUrl;
    }

    function downloadHeadersForSource(value) {
      try {
        const parsed = new URL(String(value || ""));
        const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
        if (hostname === "instagram.com" || hostname.endsWith(".instagram.com")) {
          return [{ name: "Referer", value: "https://www.instagram.com/" }];
        }
      } catch (_error) {
        // Unknown sources receive no extra request headers.
      }
      return [];
    }

    function preferredFilenameForMedia(image, index) {
      const mediaType = image && image.mediaType === "video" ? "video" : "image";
      const inferred = Core.filenameForMedia(
        image && image.url,
        index,
        mediaType
      );
      const suggested = String(image && image.filename || "").slice(0, 500).trim();
      const recognized = mediaType === "video"
        ? /\.(?:m4v|mkv|mov|mp4|ogg|ogv|webm)$/i.test(suggested)
        : /\.(?:apng|avif|bmp|gif|hei[cf]|ico|jfif|jpe?g|jxl|png|svg|tiff?|webp)$/i.test(suggested);
      return recognized ? Core.sanitizeFilename(suggested, inferred) : inferred;
    }

    function finishRetainedDownload(downloadId, state, error) {
      const retained = retainedObjectUrls.get(downloadId);
      if (!retained) {
        return;
      }
      retainedObjectUrls.delete(downloadId);
      if (retained.pollTimer !== null) {
        clearTimeout(retained.pollTimer);
      }
      URL.revokeObjectURL(retained.objectUrl);
      retained.resolve({
        state: state || "complete",
        error: error || ""
      });
    }

    function retainedDownloadIsTerminal(item) {
      // Firefox reports a user pause as state "interrupted" with paused: true.
      // That download can still resume from its blob: source, so keep it.
      return Boolean(item) && (
        item.state === "complete" ||
        (item.state === "interrupted" && item.paused !== true)
      );
    }

    function settleRetainedDownloadFromChange(change) {
      if (!change || !retainedObjectUrls.has(change.id)) {
        return;
      }
      const state = change.state && change.state.current;
      const paused = change.paused && typeof change.paused.current === "boolean"
        ? change.paused.current
        : null;
      if (state === "complete") {
        finishRetainedDownload(change.id, "complete", "");
        return;
      }
      if (state === "interrupted" && paused === true) {
        return;
      }
      if (state === "interrupted" && paused === false) {
        finishRetainedDownload(change.id, "interrupted", change.error && change.error.current);
        return;
      }
      if (state !== "interrupted" && paused !== false) {
        return;
      }
      // Either an interruption without a paused delta, or a paused download
      // that was cancelled (paused -> false while still interrupted). Confirm.
      browser.downloads.search({ id: change.id }).then((matches) => {
        const item = matches && matches[0];
        if (!item) {
          finishRetainedDownload(change.id, "interrupted", "Download no longer exists.");
        } else if (retainedDownloadIsTerminal(item)) {
          finishRetainedDownload(change.id, item.state, item.error);
        }
      }).catch(() => undefined);
    }

    function decodeDataMediaUrl(dataUrl) {
      const commaIndex = dataUrl.indexOf(",");
      if (commaIndex < 0) {
        throw new Error("Malformed embedded media URL.");
      }
      const header = dataUrl.slice(5, commaIndex);
      const payload = dataUrl.slice(commaIndex + 1);
      const mimeType = (header.split(";")[0] || "application/octet-stream").toLowerCase();
      let bytes;

      if (/;base64(?:;|$)/i.test(header)) {
        const binary = atob(payload.replace(/\s/g, ""));
        bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) {
          bytes[index] = binary.charCodeAt(index);
        }
      } else {
        bytes = new TextEncoder().encode(decodeURIComponent(payload));
      }

      return { bytes, mimeType };
    }

    function dataUrlToObjectUrl(dataUrl) {
      const decoded = decodeDataMediaUrl(dataUrl);
      return URL.createObjectURL(new Blob([decoded.bytes], { type: decoded.mimeType }));
    }

    function retainObjectUrlUntilFinished(downloadId, objectUrl) {
      return new Promise((resolve) => {
        const retained = {
          objectUrl,
          resolve,
          startedAt: Date.now(),
          pollTimer: null,
          pollDelay: DOWNLOAD_RETENTION_POLL_MS
        };
        retainedObjectUrls.set(downloadId, retained);

        async function poll() {
          if (retainedObjectUrls.get(downloadId) !== retained) {
            return;
          }
          try {
            const matches = await browser.downloads.search({ id: downloadId });
            const item = matches[0];
            if (retainedDownloadIsTerminal(item)) {
              finishRetainedDownload(downloadId, item.state, item.error);
              return;
            }
          } catch (_error) {
            // A later poll or downloads.onChanged can still observe completion.
          }
          if (Date.now() - retained.startedAt >= DOWNLOAD_RETENTION_MAX_MS) {
            finishRetainedDownload(
              downloadId,
              "interrupted",
              "AnyDownload stopped waiting for Firefox after 24 hours"
            );
            return;
          }
          // downloads.onChanged is the primary signal; this fallback backs off
          // so a long or paused download is not searched every second for hours.
          retained.pollTimer = setTimeout(poll, retained.pollDelay);
          retained.pollDelay = Math.min(DOWNLOAD_RETENTION_POLL_MAX_MS, retained.pollDelay * 2);
        }

        poll();
      });
    }

    function validateBatch(message) {
      if (!message || message.type !== "DOWNLOAD_BATCH") {
        throw new Error("Unsupported message.");
      }

      const folderResult = Core.validateFolderPath(message.folder);
      if (!folderResult.ok) {
        throw new Error(folderResult.error);
      }

      if (!Array.isArray(message.items) || message.items.length === 0) {
        throw new Error("Choose at least one media file.");
      }

      if (message.items.length > Core.MAX_BATCH_SIZE) {
        throw new Error(`A batch can contain at most ${Core.MAX_BATCH_SIZE} media files.`);
      }

      const items = [];
      const validationErrors = [];
      const usedNames = new Set();
      const siteKey = DownloadLedger.siteKeyForUrl(message.pageUrl);
      let totalUrlLength = 0;
      message.items.forEach((item, index) => {
        const directUrlResult = Core.validateMediaUrl(item && item.url);
        if (!directUrlResult.ok) {
          validationErrors.push({ index, error: `Media file ${index + 1}: ${directUrlResult.error}` });
          return;
        }
        const mediaType = item && item.mediaType === "video" ? "video" : "image";
        const providerUrl = youtubeQueueUrl(
          message.pageUrl,
          directUrlResult.value,
          mediaType
        );
        const queuedUrl = providerUrl || directUrlResult.value;
        if (totalUrlLength + queuedUrl.length > Core.MAX_BATCH_TOTAL_URL_LENGTH) {
          validationErrors.push({ index, error: `Media file ${index + 1}: the batch URL payload is too large.` });
          return;
        }
        totalUrlLength += queuedUrl.length;
        const fallbackName = Core.filenameForMedia(
          directUrlResult.value,
          index,
          mediaType
        );
        const suppliedName = typeof (item && item.filename) === "string"
          ? Core.sanitizeFilename(item.filename, fallbackName)
          : fallbackName;
        const filename = Core.uniquifyFilename(suppliedName, usedNames);
        const identityKey = typeof (item && item.identityKey) === "string"
          ? item.identityKey.trim().replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 300)
          : "";
        items.push({
          url: queuedUrl,
          filename,
          mediaType,
          originalIndex: index,
          siteKey,
          mediaFingerprint: DownloadLedger.mediaFingerprint({ url: queuedUrl, identityKey })
        });
      });

      if (!items.length) {
        throw new Error(validationErrors[0] ? validationErrors[0].error : "No valid media URLs were supplied.");
      }

      return {
        folder: folderResult.value,
        items,
        saveAs: Boolean(message.saveAs) && message.items.length === 1 && items.length === 1,
        incognito: Boolean(message.incognito),
        label: String(message.pageTitle || "Download").trim().slice(0, 200) || "Download",
        source: String(message.pageUrl || "").slice(0, 500),
        total: message.items.length,
        validationErrors
      };
    }

    return {
      dataUrlToObjectUrl, downloadHeadersForSource, isStreamingVideoManifestUrl, isYouTubeVideoPageUrl,
      normalizedMediaUrl, preferredFilenameForMedia, resolveQueueMediaUrl, retainObjectUrlUntilFinished,
      safeContextMedia, settleRetainedDownloadFromChange, validateBatch, youtubeQueueTaskDetails
    };
  }

  const api = Object.freeze({ create });
  root.AnyDownloadBackgroundSources = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
