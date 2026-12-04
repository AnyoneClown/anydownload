(function attachAnyDownloadStreamLauncher(root) {
  "use strict";

  const Streams = root.AnyDownloadStreams || (
    typeof module === "object" && module.exports ? require("../shared/streams.js") : null
  );
  const detectStreamCandidates = root.AnyDownloadStreamDetector || (
    typeof module === "object" && module.exports ? require("../shared/stream-detect.js") : null
  );

  const Catcher = root.AnyDownloadStreamCatcher || (
    typeof module === "object" && module.exports ? require("../shared/stream-catcher.js") : null
  );

  const REQUEST_PREFIX = "streamJobRequest:";

  function createJobId(cryptoObject) {
    const source = cryptoObject || root.crypto;
    if (source && typeof source.randomUUID === "function") {
      return source.randomUUID();
    }
    const random = source.getRandomValues(new Uint32Array(3));
    return `${Date.now().toString(36)}-${random[0].toString(36)}-${random[1].toString(36)}-${random[2].toString(36)}`;
  }

  // Scans the source tab for stream manifests: what the page itself exposes,
  // plus what network detection caught for this tab when the user has turned
  // it on. Frames the extension may not inspect are skipped; the scan as a
  // whole never throws.
  async function scanTab(browserObject, tabId) {
    const result = { candidates: [], pageUrl: "", pageTitle: "", inspected: false, caught: 0, media: Streams.normalizeMedia(null) };
    if (!Number.isInteger(tabId)) {
      return result;
    }
    let frames = [];
    try {
      frames = await browserObject.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: detectStreamCandidates
      });
    } catch (_allFramesError) {
      try {
        frames = await browserObject.scripting.executeScript({ target: { tabId }, func: detectStreamCandidates });
      } catch (_error) {
        frames = [];
      }
    }
    const collected = [];
    // The top frame describes the page; a player in a frame describes the
    // video when the page itself says nothing.
    const media = { title: "", poster: "", durationSeconds: 0, items: [] };
    let startedAt = 0;
    for (const frame of Array.isArray(frames) ? frames : []) {
      const value = frame && frame.result;
      if (!value || typeof value !== "object") {
        continue;
      }
      result.inspected = true;
      if (value.topFrame || !result.pageUrl) {
        result.pageUrl = String(value.pageUrl || "");
        result.pageTitle = String(value.pageTitle || "");
      }
      if (value.topFrame) {
        startedAt = Number(value.startedAt) || 0;
      }
      if (Array.isArray(value.candidates)) {
        collected.push(...value.candidates.slice(0, Streams.LIMITS.MAX_CANDIDATES));
      }
      const described = Streams.normalizeMedia(value.media);
      for (const name of ["title", "poster", "durationSeconds"]) {
        if (described[name] && (value.topFrame || !media[name])) {
          media[name] = described[name];
        }
      }
      media.items.push(...described.items);
    }
    result.media = Streams.normalizeMedia(media);
    let caught = [];
    if (Catcher) {
      caught = await Catcher.caughtForTab(browserObject, tabId, { since: startedAt }).catch(() => []);
    }
    result.caught = caught.length;
    result.candidates = Streams.normalizeCandidates([...collected, ...caught]);
    return result;
  }

  // Stores a short-lived job request in session storage (never on disk) and
  // opens the Streaming video page next to the source tab.
  async function openStreamPage(options) {
    const settings = options || {};
    const browserObject = settings.browser || root.browser;
    const scan = await scanTab(browserObject, settings.tabId);
    const jobId = createJobId(settings.crypto);
    const storageKey = `${REQUEST_PREFIX}${jobId}`;
    await browserObject.storage.session.set({
      [storageKey]: {
        createdAt: Date.now(),
        tabId: Number.isInteger(settings.tabId) ? settings.tabId : null,
        incognito: Boolean(settings.incognito),
        pageUrl: String(settings.pageUrl || scan.pageUrl || ""),
        pageTitle: String(settings.pageTitle || scan.pageTitle || ""),
        folder: String(settings.folder || ""),
        candidates: scan.candidates,
        media: scan.media
      }
    });
    const createProperties = {
      url: browserObject.runtime.getURL(`stream/stream.html?job=${encodeURIComponent(jobId)}`),
      active: true
    };
    if (Number.isInteger(settings.windowId)) {
      createProperties.windowId = settings.windowId;
    }
    try {
      await browserObject.tabs.create(createProperties);
    } catch (error) {
      await browserObject.storage.session.remove(storageKey).catch(() => undefined);
      throw error;
    }
    return { jobId, candidates: scan.candidates.length };
  }

  const api = Object.freeze({ REQUEST_PREFIX, createJobId, openStreamPage, scanTab });

  root.AnyDownloadStreamLauncher = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
