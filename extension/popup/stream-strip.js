(function attachManagerStreamStrip(globalScope) {
  "use strict";

  // The streaming videos the page plays, as cards above the collection
  // (popup/stream-cards.js), and opening the Streaming video page.
  function create(deps) {
    const { elements, setNotice, state, updateMediaTypeTabs } = deps;
    const { t, tn } = globalScope.AnyDownloadI18n;
    const Core = globalThis.ImageDownloaderCore;
    const Sites = globalThis.AnyDownloadSites;

    // A video that is played as a stream has no file the collection could list.
    // When the page (or network detection) reveals such a stream, a card above
    // the collection offers it (popup/stream-cards.js).
    const STREAM_SCAN_INTERVAL_MS = 5000;
    const STREAM_SKIPPED_WARNING = /^\d+ streaming video manifests? (?:was|were) skipped\b/;
    let streamScanAt = 0;
    let streamScanGeneration = 0;
    let streamScanPageUrl = "";
    let streamCards = null;
    let streamCardsShown = null;

    // How many stream cards there are, shown or not.
    function streamCardCount() {
      return streamCards && typeof streamCards.count === "function" ? streamCards.count() : 0;
    }

    function streamCardsController() {
      const StreamCards = globalThis.AnyDownloadStreamCards;
      if (!streamCards && StreamCards && elements["stream-strip"] && elements["stream-cards-list"]) {
        streamCards = StreamCards.create({
          browser,
          document,
          section: elements["stream-strip"],
          list: elements["stream-cards-list"],
          moreButton: elements["stream-cards-more"],
          context: () => {
            const folder = Core.validateFolderPath(elements["folder-input"].value);
            return {
              incognito: state.incognito,
              pageUrl: state.pageUrl,
              pageTitle: state.pageTitle,
              folder: folder.ok ? folder.value : ""
            };
          },
          openStreamPage: openStreamingVideo,
          onCount: () => updateMediaTypeTabs()
        });
      }
      return streamCards;
    }

    function renderStreamStrip() {
      const controller = streamCardsController();
      if (!controller) {
        return;
      }
      controller.suppress(state.smartFilters.mediaType === "image" || state.showSelected || state.showIgnored);
      // Called on every repaint of the collection: the cards are rebuilt only
      // when the streams themselves changed.
      if (streamCardsShown !== state.streams) {
        streamCardsShown = state.streams;
        controller.update(state.streams, state.streamMedia);
      }
    }

    function clearStreamStrip() {
      streamScanGeneration += 1;
      streamScanAt = 0;
      streamScanPageUrl = "";
      if (state.streams.length) {
        state.streams = [];
      }
      renderStreamStrip();
    }

    // Looks for streams on the source tab, at most once every few seconds. The
    // pages that have their own collector are left to it and to the video engine.
    async function refreshStreamStrip() {
      const launcher = globalThis.AnyDownloadStreamLauncher;
      const tabId = state.sourceTabId;
      if (!launcher || !Number.isInteger(tabId) || !/^https?:/i.test(state.pageUrl) || Sites.nameForUrl(state.pageUrl)) {
        if (state.streams.length) clearStreamStrip();
        return;
      }
      const pageChanged = streamScanPageUrl !== state.pageUrl;
      const now = Date.now();
      if (!pageChanged && now - streamScanAt < STREAM_SCAN_INTERVAL_MS) {
        return;
      }
      if (pageChanged && state.streams.length) {
        state.streams = [];
        renderStreamStrip();
      }
      streamScanAt = now;
      streamScanPageUrl = state.pageUrl;
      const generation = ++streamScanGeneration;
      let scan;
      try {
        scan = await launcher.scanTab(browser, tabId);
      } catch (_error) {
        return;
      }
      if (generation !== streamScanGeneration || tabId !== state.sourceTabId) {
        return;
      }
      // The same streams as before keep their cards and what was read for them.
      const unchanged = scan.candidates.length === state.streams.length &&
        scan.candidates.every((candidate, index) => candidate.url === state.streams[index].url);
      if (unchanged && JSON.stringify(scan.media) === JSON.stringify(state.streamMedia)) {
        return;
      }
      state.streamMedia = scan.media;
      state.streams = scan.candidates;
      renderStreamStrip();
    }

    // Streaming video (HLS/DASH) is handled on its own page: it looks for the
    // manifests this tab has requested and saves the chosen quality as one file.
    async function openStreamingVideo() {
      const launcher = globalThis.AnyDownloadStreamLauncher;
      if (!launcher) {
        throw new Error(t("Streaming video is unavailable."));
      }
      const folder = Core.validateFolderPath(elements["folder-input"].value);
      const opened = await launcher.openStreamPage({
        tabId: state.sourceTabId,
        windowId: state.sourceWindowId,
        incognito: state.incognito,
        pageUrl: state.pageUrl,
        pageTitle: state.pageTitle,
        folder: folder.ok ? folder.value : ""
      });
      setNotice(
        opened.candidates
          ? tn(opened.candidates, "Opened Streaming video with {count} stream found on this page.", "Opened Streaming video with {count} streams found on this page.")
          : t("Opened Streaming video. No stream was found yet: start the video on the page, then scan it again there."),
        "success"
      );
    }

    return {
      clearStreamStrip, openStreamingVideo, refreshStreamStrip, renderStreamStrip, STREAM_SKIPPED_WARNING,
      streamCardCount
    };
  }

  const api = Object.freeze({ create });
  globalScope.AnyDownloadManagerStreamStrip = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
