(function attachBackgroundContextMedia(root) {
  "use strict";

  // The media context menu: finding the full-size media behind the clicked
  // element, then downloading it, previewing it or ignoring it on its site.
  function create(deps) {
    const {
      enqueueDownloadBatch, isStreamingVideoManifestUrl, isYouTubeVideoPageUrl, MENU_IDS, normalizedMediaUrl,
      preferredFilenameForMedia, safeContextMedia, showActionFeedback, storageOperation, validateBatch
    } = deps;
    const Core = globalThis.ImageDownloaderCore;
    const collectImagesFromPage = globalThis.ImageDownloaderCollector;
    const FapFolder = globalThis.AnyDownloadFapFolder;
    const collectFapFolderMediaFromPage = globalThis.AnyDownloadFapFolderCollector ||
      (FapFolder && FapFolder.collectFromPage);
    const Instagram = globalThis.ImageDownloaderInstagram;
    const collectInstagramMediaFromPage = Instagram && Instagram.collectFromPage;
    const YouTube = globalThis.AnyDownloadYouTube;
    const collectYouTubeMediaFromPage = globalThis.AnyDownloadYouTubeCollector ||
      (YouTube && YouTube.collectYouTubeMediaFromPage);
    const Picazor = globalThis.AnyDownloadPicazor;
    const Templates = globalThis.ImageDownloaderTemplates;
    const Gallery = globalThis.AnyDownloadGallery;
    const MAX_IGNORED_PER_SITE = 500;
    const MAX_IGNORED_RULES = 5000;
    const IGNORE_STORAGE_PREFIX = "ignoredImage:";

    async function resolveContextMedia(info, tab) {
      const requestedMediaType = info && info.mediaType === "video" ? "video" : "image";
      const sourceUrl = normalizedMediaUrl(info && info.srcUrl);
      if (globalThis.AnyDownloadTelegram && /^https:\/\/web\.telegram\.org\/k\//i.test(tab && tab.url || "")) {
        const results = await browser.scripting.executeScript({
          target: { tabId: tab.id }, world: "MAIN", func: globalThis.AnyDownloadTelegram.pageMedia,
          args: [{ expectedPage: tab.url, targetUrl: sourceUrl || "unavailable" }]
        });
        const images = results && results[0] && results[0].result && results[0].result.images;
        const original = images && images.length === 1 && safeContextMedia(images[0]);
        if (original) return original;
        throw new Error("Telegram could not identify the original for this item. Scan the chat in AnyDownload instead.");
      }
      // A Picazor thumbnail or poster names its original, so no page is read.
      const picazorFile = Picazor && sourceUrl
        ? safeContextMedia(await Picazor.fileForThumbnail(sourceUrl))
        : null;
      if (picazorFile) {
        return picazorFile;
      }
      let specializedError = "";
      if (
        requestedMediaType === "video" &&
        tab &&
        Number.isInteger(tab.id) &&
        FapFolder &&
        typeof FapFolder.isSupportedUrl === "function" &&
        typeof collectFapFolderMediaFromPage === "function" &&
        FapFolder.isSupportedUrl(tab.url)
      ) {
        try {
          const fapFolderResults = await browser.scripting.executeScript({
            target: { tabId: tab.id },
            func: collectFapFolderMediaFromPage,
            args: [{
              maxItems: Core.MAX_BATCH_SIZE,
              maxPosts: 64,
              maxConcurrency: 3,
              maxDocumentBytes: 2000000,
              maxTotalDocumentBytes: 16000000,
              maxPayloadLength: Core.MAX_BATCH_TOTAL_URL_LENGTH,
              requestTimeoutMs: 8000
            }]
          });
          const fapFolderScan = fapFolderResults && fapFolderResults[0] &&
            fapFolderResults[0].result;
          const videos = fapFolderScan && Array.isArray(fapFolderScan.images)
            ? fapFolderScan.images.map(safeContextMedia)
              .filter((image) => image && image.mediaType === "video")
            : [];
          const exact = videos.find((image) =>
            sourceUrl && (image.url === sourceUrl || image.previewUrl === sourceUrl)
          );
          if (exact || videos.length === 1) {
            return exact || videos[0];
          }
          specializedError = videos.length > 1
            ? "This FapFolder page contains multiple videos; open the media list to choose the correct item."
            : fapFolderScan && Array.isArray(fapFolderScan.warnings)
              ? fapFolderScan.warnings.map((warning) => String(warning).slice(0, 500)).join(" ")
              : "";
        } catch (error) {
          specializedError = `FapFolder-specific collection failed: ${error.message || error}`;
        }
      }
      if (
        requestedMediaType === "video" &&
        tab &&
        Number.isInteger(tab.id) &&
        Instagram &&
        typeof Instagram.isInstagramUrl === "function" &&
        typeof collectInstagramMediaFromPage === "function" &&
        Instagram.isInstagramUrl(tab.url)
      ) {
        try {
          const instagramResults = await browser.scripting.executeScript({
            target: { tabId: tab.id },
            world: "MAIN",
            func: collectInstagramMediaFromPage,
            args: [{
              includeRelated: false,
              maxItems: Core.MAX_BATCH_SIZE,
              maxDocuments: 1,
              maxDocumentBytes: 4000000,
              maxTotalDocumentBytes: 4000000,
              maxPayloadLength: Core.MAX_BATCH_TOTAL_URL_LENGTH
            }]
          });
          const instagramScan = instagramResults && instagramResults[0] && instagramResults[0].result;
          const videos = instagramScan && Array.isArray(instagramScan.images)
            ? instagramScan.images.map(safeContextMedia)
              .filter((image) => image && image.mediaType === "video")
            : [];
          const exact = videos.find((image) =>
            sourceUrl && (image.url === sourceUrl || image.previewUrl === sourceUrl)
          );
          if (exact || videos.length === 1) {
            return exact || videos[0];
          }
          specializedError = videos.length > 1
            ? "This Instagram carousel contains multiple videos; open the media list to choose the correct item."
            : instagramScan && Array.isArray(instagramScan.warnings)
              ? instagramScan.warnings.map((warning) => String(warning).slice(0, 500)).join(" ")
              : "";
        } catch (error) {
          specializedError = `Instagram-specific collection failed: ${error.message || error}`;
        }
      }
      if (
        requestedMediaType === "video" &&
        tab &&
        Number.isInteger(tab.id) &&
        typeof collectYouTubeMediaFromPage === "function" &&
        isYouTubeVideoPageUrl(tab.url)
      ) {
        try {
          const youtubeResults = await browser.scripting.executeScript({
            target: { tabId: tab.id },
            func: collectYouTubeMediaFromPage,
            args: [{
              includeVideoOnly: false,
              maxFormats: 24,
              maxPayloadLength: Core.MAX_BATCH_TOTAL_URL_LENGTH,
              maxResponses: 8,
              maxScripts: 160,
              maxScriptBytes: 4000000,
              maxTotalScriptBytes: 12000000,
              maxResponseBytes: 8000000,
              requestTimeoutMs: 8000
            }]
          });
          const youtubeScan = youtubeResults && youtubeResults[0] && youtubeResults[0].result;
          const discovered = youtubeScan && Array.isArray(youtubeScan.images)
            ? youtubeScan.images.map(safeContextMedia).filter(Boolean)
            : [];
          const complete = discovered.find((image) => image.mediaType === "video" && image.hasAudio);
          const video = complete || discovered.find((image) => image.mediaType === "video");
          if (video) {
            return video;
          }
          specializedError = youtubeScan && Array.isArray(youtubeScan.warnings)
            ? youtubeScan.warnings.map((warning) => String(warning).slice(0, 500)).join(" ")
            : "";
        } catch (error) {
          specializedError = `YouTube-specific collection failed: ${error.message || error}`;
        }
      }
      if (tab && Number.isInteger(tab.id) && typeof collectImagesFromPage === "function") {
        const target = { tabId: tab.id };
        if (Number.isInteger(info && info.frameId)) {
          target.frameIds = [info.frameId];
        }
        try {
          const injectionResults = await browser.scripting.executeScript({
            target,
            func: collectImagesFromPage,
            args: [{
              includeBackgrounds: false,
              maxImages: Core.MAX_BATCH_SIZE,
              maxElements: 10000,
              maxDataUrlLength: 500000,
              maxPayloadLength: Core.MAX_BATCH_TOTAL_URL_LENGTH,
              targetElementId: Number.isInteger(info && info.targetElementId)
                ? info.targetElementId
                : null
            }]
          });
          const discovered = injectionResults
            .flatMap((injection) => injection && injection.result && Array.isArray(injection.result.images)
              ? injection.result.images
              : [])
            .map(safeContextMedia)
            .filter(Boolean);
          const exact = discovered.find((image) =>
            sourceUrl && (image.url === sourceUrl || image.previewUrl === sourceUrl)
          );
          if (exact) {
            return exact;
          }
          const matchingType = discovered.filter((item) => item.mediaType === requestedMediaType);
          if (Number.isInteger(info && info.targetElementId) && matchingType.length === 1) {
            return matchingType[0];
          }
        } catch (_error) {
          // Fall back to Firefox's srcUrl when a protected page/frame blocks injection.
        }
      }
      if (!sourceUrl) {
        throw new Error(specializedError || "Firefox did not expose a downloadable URL for this media item.");
      }
      if (requestedMediaType === "video" && isStreamingVideoManifestUrl(sourceUrl)) {
        throw new Error("This player exposes a streaming manifest, not a standalone video file.");
      }
      return {
        url: sourceUrl,
        previewUrl: "",
        alt: "",
        width: 0,
        height: 0,
        duration: 0,
        mediaType: requestedMediaType,
        mimeType: "",
        kinds: [requestedMediaType === "video" ? "Context video" : "Context image"]
      };
    }

    function createPreviewId() {
      if (crypto.randomUUID) {
        return crypto.randomUUID();
      }
      const random = crypto.getRandomValues(new Uint32Array(2));
      return `${Date.now().toString(36)}-${random[0].toString(36)}-${random[1].toString(36)}`;
    }

    async function openContextPreview(image, tab) {
      const id = createPreviewId();
      const key = `imagePreview:${id}`;
      await browser.storage.session.set({
        [key]: {
          url: image.url,
          previewUrl: image.previewUrl,
          name: preferredFilenameForMedia(image, 0),
          alt: image.alt,
          mediaType: image.mediaType,
          duration: image.duration,
          sourceUrl: /^https?:/i.test(tab && tab.url || "")
            ? (Gallery ? Gallery.pageUrl(tab.url) : normalizedMediaUrl(tab.url)) : "",
          sourceTabId: tab && Number.isSafeInteger(tab.id) && tab.id >= 0 ? tab.id : null,
          incognito: Boolean(tab && tab.incognito),
          createdAt: Date.now()
        }
      });
      const createProperties = {
        active: true,
        url: browser.runtime.getURL(`preview/preview.html?id=${encodeURIComponent(id)}`)
      };
      if (tab && Number.isInteger(tab.windowId)) {
        createProperties.windowId = tab.windowId;
      }
      try {
        await browser.tabs.create(createProperties);
      } catch (error) {
        await browser.storage.session.remove(key).catch(() => undefined);
        throw error;
      }
    }

    function ignoreStoragePrefix(siteKey) {
      return `${IGNORE_STORAGE_PREFIX}${encodeURIComponent(siteKey)}:`;
    }

    async function storeContextIgnoreRule(image, info, tab) {
      return storageOperation(Boolean(tab && tab.incognito), () => storeContextIgnoreRuleLocked(image, info, tab));
    }

    async function ignoreRuleEntries(area) {
      // get(null) also reads the multi-megabyte gallery, queue and ledger
      // records. Read only ignore rules where Firefox can list keys first.
      if (typeof area.getKeys !== "function") {
        return area.get(null);
      }
      const keys = (await area.getKeys())
        .filter((key) => typeof key === "string" && key.startsWith(IGNORE_STORAGE_PREFIX));
      return keys.length ? area.get(keys) : {};
    }

    async function storeContextIgnoreRuleLocked(image, info, tab) {
      const siteKey = Core.siteKeyForUrl(
        info && (info.pageUrl || info.frameUrl) || tab && tab.url || ""
      );
      const imageKey = Core.ignoreKeyForUrl(image.url);
      if (!siteKey || !imageKey) {
        throw new Error("This media item cannot be ignored on this page.");
      }
      const area = tab && tab.incognito ? browser.storage.session : browser.storage.local;
      const storageKey = `${ignoreStoragePrefix(siteKey)}${imageKey}`;
      await area.set({ [storageKey]: Date.now() });
      const stored = await ignoreRuleEntries(area);
      const sitePrefix = ignoreStoragePrefix(siteKey);
      const siteEntries = Object.entries(stored)
        .filter(([key]) => key.startsWith(sitePrefix))
        .sort((left, right) => (Number(left[1]) || 0) - (Number(right[1]) || 0));
      const siteOverflow = siteEntries
        .slice(0, Math.max(0, siteEntries.length - MAX_IGNORED_PER_SITE))
        .map(([key]) => key);
      if (siteOverflow.length) {
        await area.remove(siteOverflow);
        for (const key of siteOverflow) {
          delete stored[key];
        }
      }
      const allEntries = Object.entries(stored)
        .filter(([key]) => key.startsWith(IGNORE_STORAGE_PREFIX))
        .sort((left, right) => (Number(left[1]) || 0) - (Number(right[1]) || 0));
      const globalOverflow = allEntries
        .slice(0, Math.max(0, allEntries.length - MAX_IGNORED_RULES))
        .map(([key]) => key);
      if (globalOverflow.length) {
        await area.remove(globalOverflow);
      }
    }

    function defaultFolderForPage(info, tab) {
      let hostname = "page";
      try {
        hostname = new URL(info && info.pageUrl || tab && tab.url || "").hostname || hostname;
      } catch (_error) {
        // The fallback segment is safe for browser-owned or otherwise unusual pages.
      }
      return `${Core.DEFAULT_FOLDER}/${Core.sanitizePathSegment(hostname, "page")}`;
    }

    async function downloadContextImage(image, info, tab) {
      const stored = await browser.storage.local.get([
        "destinationFolder",
        "askForSingle",
        "filenameTemplate"
      ]);
      const storedFolder = Core.validateFolderPath(stored.destinationFolder);
      const folder = storedFolder.ok ? storedFolder.value : defaultFolderForPage(info, tab);
      let filename = preferredFilenameForMedia(image, 0);
      const template = Templates.validate(stored.filenameTemplate || Templates.DEFAULT_TEMPLATE);
      if (template.ok) {
        filename = Templates.render(template.value, {
          filename,
          url: image.url,
          pageUrl: info && (info.pageUrl || info.frameUrl) || tab && tab.url || "",
          pageTitle: tab && tab.title || "",
          width: image.width,
          height: image.height,
          mediaType: image.mediaType,
          mimeType: image.mimeType,
          index: 1,
          date: Date.now()
        });
      }
      const result = await enqueueDownloadBatch(validateBatch({
        type: "DOWNLOAD_BATCH",
        folder,
        saveAs: Boolean(stored.askForSingle),
        incognito: Boolean(tab && tab.incognito),
        pageTitle: tab && tab.title || "Media download",
        pageUrl: info && (info.pageUrl || info.frameUrl) || tab && tab.url || "",
        items: [{ url: image.url, filename, mediaType: image.mediaType, identityKey: image.identityKey }]
      }));
      if (!result.ok) {
        const firstError = result.errors && result.errors[0] && result.errors[0].error;
        throw new Error(firstError || "Firefox could not start this download.");
      }
    }

    // An album shows small previews from Bunkr's preview server, and only the
    // album's collector learns the address of the file behind one.
    function bunkrPreview(info, tab) {
      return /^https:\/\/(?:www\.)?bunkrr*\.[a-z]{2,12}\//i.test(tab && tab.url || "") &&
        /^https:\/\/[^/]+\/(?:[^/?#]+\/)?thumbs\//i.test(info && info.srcUrl || "");
    }

    async function handleImageMenuClick(info, tab) {
      if (info.menuItemId === MENU_IDS.download && bunkrPreview(info, tab)) {
        throw new Error("This is only Bunkr's small preview. Open AnyDownload on this page to download the file in full size.");
      }
      let youtubePermissionPromise = Promise.resolve(true);
      if (
        info.menuItemId === MENU_IDS.download &&
        info && info.mediaType === "video" &&
        tab && isYouTubeVideoPageUrl(tab.url)
      ) {
        if (!browser.permissions || typeof browser.permissions.request !== "function") {
          throw new Error("Firefox cannot grant the YouTube access needed to refresh this video link.");
        }
        youtubePermissionPromise = browser.permissions.request({
          origins: ["https://www.youtube.com/*"]
        });
      }
      if (!await youtubePermissionPromise) {
        throw new Error("YouTube access was not granted, so no video was queued.");
      }
      const image = await resolveContextMedia(info, tab);
      if (info.menuItemId === MENU_IDS.download) {
        await downloadContextImage(image, info, tab);
      } else if (info.menuItemId === MENU_IDS.preview) {
        await openContextPreview(image, tab);
      } else if (info.menuItemId === MENU_IDS.ignore) {
        await storeContextIgnoreRule(image, info, tab);
      } else {
        return;
      }
      showActionFeedback(tab && tab.id, true);
    }

    return { createPreviewId, handleImageMenuClick };
  }

  const api = Object.freeze({ create });
  root.AnyDownloadBackgroundContextMedia = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
