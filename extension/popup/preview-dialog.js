(function attachManagerPreviewDialog(globalScope) {
  "use strict";

  // The preview dialog of the collection and the preview tab of one file.
  function create(deps) {
    const {
      applyVideoProbeResult, downloadStatusFor, elements, errorText, filteredImages, friendlyFilename,
      galleryCollectionRunning, imageCanBeSelected, imageMetaText, isImageIgnored, mediaTypeFor, setNotice,
      state
    } = deps;
    const { t, localize } = globalScope.AnyDownloadI18n;
    const { mediaIdentityKey } = globalScope.AnyDownloadManagerHelpers;
    const Core = globalThis.ImageDownloaderCore;
    const Telegram = globalThis.AnyDownloadTelegram;
    const Gallery = globalThis.AnyDownloadGallery;
    let previewItems = [];
    let telegramPreviewController = null;
    let telegramPreviewUrl = "";
    let telegramPreviewQueue = Promise.resolve();
    let previewIndex = 0;
    let previewOpener = null;

    function createPreviewId() {
      if (crypto.randomUUID) {
        return crypto.randomUUID();
      }
      const random = crypto.getRandomValues(new Uint32Array(2));
      return `${Date.now().toString(36)}-${random[0].toString(36)}-${random[1].toString(36)}`;
    }

    function openGalleryPreview(image, opener = document.activeElement) {
      previewItems = filteredImages().map(mediaIdentityKey);
      previewIndex = previewItems.indexOf(mediaIdentityKey(image));
      if (previewIndex < 0) {
        previewItems = [mediaIdentityKey(image)];
        previewIndex = 0;
      }
      previewOpener = opener;
      updateGalleryPreview();
      elements["media-preview-dialog"].showModal();
    }

    function focusCollectionControl(preferred) {
      const focusKey = preferred && preferred.dataset && preferred.dataset.focusKey;
      const replacement = focusKey && Array.from(elements["image-list"].querySelectorAll("[data-focus-key]"))
        .find((node) => node.dataset.focusKey === focusKey && !node.disabled);
      for (const target of [preferred, replacement, elements["selected-label"], elements["filter-input"]]) {
        if (target && target.isConnected && !target.disabled && !target.hidden) {
          target.focus({ preventScroll: true });
          return;
        }
      }
    }

    function currentPreviewImage() {
      return state.images.find((image) => mediaIdentityKey(image) === previewItems[previewIndex]);
    }

    function updatePreviewSelection(image) {
      if (!image) return;
      const status = downloadStatusFor(image);
      elements["preview-selected-input"].checked = state.selected.has(image.url) && imageCanBeSelected(image);
      elements["preview-selected-input"].disabled = state.busy || isImageIgnored(image) || status === "queued";
      elements["preview-selected-text"].textContent = status === "downloaded" ? t("Select to download again") : t("Selected for download");
      elements["preview-download-button"].textContent = status === "downloaded" ? t("Download again") : status === "queued" ? t("Queued") : t("Download");
      elements["preview-download-button"].disabled = state.busy || galleryCollectionRunning() || isImageIgnored(image) || status === "queued";
    }

    function updateGalleryPreview() {
      const image = currentPreviewImage();
      const stage = elements["media-preview-stage"];
      clearPreviewStage();
      elements["media-preview-error"].hidden = true;
      if (!image) {
        if (elements["media-preview-dialog"].open) elements["media-preview-dialog"].close();
        return;
      }
      const youtube = Boolean(Gallery.youtubeUrl(image));
      const telegram = Telegram && Telegram.isMediaUrl(image.url);
      const video = mediaTypeFor(image) === "video" && !youtube;
      const result = Core.validateMediaUrl(youtube || telegram ? image.previewUrl : image.url);
      if (result.ok || telegram) {
        const media = document.createElement(video ? "video" : "img");
        media.referrerPolicy = "no-referrer";
        if (video) {
          media.controls = true;
          media.preload = "metadata";
          media.playsInline = true;
        } else {
          media.alt = String(image.alt || friendlyFilename(image)).slice(0, 500);
        }
        const loading = document.createElement("p");
        loading.className = "field-help preview-loading";
        loading.textContent = telegram
          ? video ? t("Loading original video from Telegram…") : t("Loading original photo from Telegram…")
          : video ? t("Loading video preview…") : t("Loading image preview…");
        loading.setAttribute("role", "status");
        stage.setAttribute("aria-busy", "true");
        const finishLoading = () => {
          if (!media.isConnected) return;
          loading.remove();
          stage.setAttribute("aria-busy", "false");
        };
        media.addEventListener(video ? "loadedmetadata" : "load", () => {
          finishLoading();
          // The player already read the file's length and size; keep them.
          if (video && media.isConnected && applyVideoProbeResult(image.url, {
            width: media.videoWidth, height: media.videoHeight, duration: media.duration
          })) {
            elements["media-preview-meta"].textContent = imageMetaText(image);
          }
        }, { once: true });
        let fallbackUrl = video && !telegram ? Core.videoPlaybackFallbackUrl(result.value) : "";
        media.addEventListener("error", () => {
          if (!media.isConnected) return;
          if (fallbackUrl) {
            media.src = fallbackUrl;
            fallbackUrl = "";
            return;
          }
          finishLoading();
          elements["media-preview-error"].hidden = false;
        });
        stage.appendChild(media);
        stage.appendChild(loading);
        if (telegram) {
          const controller = new AbortController();
          telegramPreviewController = controller;
          if (video && image.previewUrl) media.poster = image.previewUrl;
          const previewTask = { url: image.url, source: image.pageUrl || state.pageUrl,
            mediaType: mediaTypeFor(image), filename: image.filename };
          const previewIncognito = state.incognito;
          telegramPreviewQueue = telegramPreviewQueue.catch(() => undefined).then(async () => {
            try {
              const blob = await Telegram.transfer(browser, previewTask, previewIncognito,
                globalThis.ImageDownloaderImageFetch.mediaBlob, controller.signal);
              if (controller.signal.aborted) return;
              telegramPreviewUrl = URL.createObjectURL(blob);
              media.src = telegramPreviewUrl;
            } catch (error) {
              if (!controller.signal.aborted) {
                loading.textContent = error.message ? localize(error.message) : t("Telegram preview unavailable.");
                stage.setAttribute("aria-busy", "false");
              }
            }
          });
        } else {
          media.src = result.value;
        }
      } else {
        elements["media-preview-error"].hidden = false;
      }
      elements["media-preview-title"].textContent = friendlyFilename(image);
      elements["media-preview-meta"].textContent = youtube
        ? t("{details} · Open in new tab to play on YouTube", { details: imageMetaText(image) })
        : imageMetaText(image);
      elements["media-preview-position"].textContent = t("{position} of {total}",
        { position: previewIndex + 1, total: previewItems.length });
      elements["preview-previous-button"].disabled = previewIndex <= 0;
      elements["preview-next-button"].disabled = previewIndex >= previewItems.length - 1;
      const sourceUrl = Gallery.pageUrl(image.pageUrl || state.pageUrl);
      elements["preview-source-link"].hidden = !sourceUrl;
      if (sourceUrl) elements["preview-source-link"].href = sourceUrl;
      updatePreviewSelection(image);
    }

    function moveGalleryPreview(offset) {
      const next = previewIndex + offset;
      if (next >= 0 && next < previewItems.length) {
        const active = document.activeElement;
        previewIndex = next;
        updateGalleryPreview();
        if (active === elements["preview-previous-button"] && active.disabled) {
          elements["preview-next-button"].focus({ preventScroll: true });
        } else if (active === elements["preview-next-button"] && active.disabled) {
          elements["preview-previous-button"].focus({ preventScroll: true });
        }
      }
    }

    // The preview dialog closed: forget its items and return focus.
    function closeGalleryPreview() {
      clearPreviewStage();
      previewItems = [];
      const opener = previewOpener;
      previewOpener = null;
      focusCollectionControl(opener);
    }

    function clearPreviewStage() {
      if (telegramPreviewController) telegramPreviewController.abort();
      telegramPreviewController = null;
      if (telegramPreviewUrl) URL.revokeObjectURL(telegramPreviewUrl);
      telegramPreviewUrl = "";
      const stage = elements["media-preview-stage"];
      for (const video of stage.querySelectorAll("video")) {
        video.pause();
        video.removeAttribute("src");
        video.load();
      }
      stage.replaceChildren();
      stage.setAttribute("aria-busy", "false");
    }

    async function openImagePreview(image) {
      if (Gallery.youtubeUrl(image)) {
        const createProperties = { active: true, url: `https://www.youtube.com/watch?v=${image.videoId}` };
        if (Number.isInteger(state.sourceWindowId)) {
          createProperties.windowId = state.sourceWindowId;
        }
        await browser.tabs.create(createProperties).catch((error) => setNotice(error.message, "error"));
        return;
      }
      const urlResult = Core.validateMediaUrl(image && image.url);
      if (!urlResult.ok) {
        setNotice(t("Cannot preview this media file: {error}", { error: localize(urlResult.error) }), "error");
        return;
      }

      const previewResult = image && image.previewUrl
        ? Core.validateMediaUrl(image.previewUrl)
        : { ok: false };

      const id = createPreviewId();
      const key = `imagePreview:${id}`;
      const payload = {
        url: urlResult.value,
        previewUrl: previewResult.ok ? previewResult.value : "",
        name: friendlyFilename(image),
        alt: String(image.alt || "").slice(0, 500),
        duration: Math.max(0, Number(image.duration) || 0),
        mediaType: mediaTypeFor(image),
        sourceUrl: Gallery.pageUrl(image.pageUrl || state.pageUrl),
        sourceTabId: state.sourceTabId,
        incognito: state.incognito,
        createdAt: Date.now()
      };
      try {
        await browser.storage.session.set({ [key]: payload });
      } catch (error) {
        setNotice(t("Firefox could not prepare the in-memory media preview: {error}", { error: errorText(error) }), "error");
        return;
      }

      const previewUrl = browser.runtime.getURL(`preview/preview.html?id=${encodeURIComponent(id)}`);
      const createProperties = { url: previewUrl, active: true };
      if (Number.isInteger(state.sourceWindowId)) {
        createProperties.windowId = state.sourceWindowId;
      }
      try {
        await browser.tabs.create(createProperties);
      } catch (error) {
        await browser.storage.session.remove(key).catch(() => undefined);
        setNotice(t("Firefox could not open the preview tab: {error}", { error: errorText(error) }), "error");
      }
    }

    return {
      closeGalleryPreview, createPreviewId, currentPreviewImage, focusCollectionControl, moveGalleryPreview,
      openGalleryPreview, openImagePreview, updatePreviewSelection
    };
  }

  const api = Object.freeze({ create });
  globalScope.AnyDownloadManagerPreviewDialog = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
