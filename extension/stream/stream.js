(function attachAnyDownloadStreamPage(root) {
  "use strict";

  const inNode = typeof module === "object" && Boolean(module.exports);
  const Core = root.ImageDownloaderCore || (inNode ? require("../shared/core.js") : null);
  const Streams = root.AnyDownloadStreams || (inNode ? require("../shared/streams.js") : null);
  const Pipeline = root.AnyDownloadStreamPipeline || (inNode ? require("./pipeline.js") : null);
  const Runner = root.AnyDownloadStreamRunner || (inNode ? require("./runner.js") : null);
  const Launcher = root.AnyDownloadStreamLauncher || (inNode ? require("./launcher.js") : null);
  const Cleanup = root.AnyDownloadStreamCleanup || (inNode ? require("../shared/stream-cleanup.js") : null);
  const Catcher = root.AnyDownloadStreamCatcher || (inNode ? require("../shared/stream-catcher.js") : null);
  const StreamJobs = root.AnyDownloadStreamJobs || (inNode ? require("../shared/stream-jobs.js") : null);
  const { LIMITS } = Streams;
  const { describeError, hostOf, hostsLabel } = Runner;

  const { t, tn } = root.AnyDownloadI18n || (inNode ? require("../shared/i18n.js") : null);

  const JOB_ID_PATTERN = /^[a-z0-9-]{8,80}$/i;
  const MAX_SOURCES = LIMITS.MAX_CANDIDATES + 8;
  const PAINT_INTERVAL_MS = 200;

  function validateJobId(value) {
    return typeof value === "string" && JOB_ID_PATTERN.test(value) ? value : "";
  }

  // Validates the request the manager stored for this page.
  function validateJobRequest(payload, now) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error(t("This streaming request is missing or has already been used."));
    }
    const createdAt = Number(payload.createdAt);
    const currentTime = Number.isFinite(now) ? now : Date.now();
    if (!Number.isFinite(createdAt) || createdAt > currentTime + 60000 || currentTime - createdAt > LIMITS.MAX_JOB_AGE_MS) {
      throw new Error(t("This streaming request has expired."));
    }
    if (typeof payload.incognito !== "boolean") {
      throw new Error(t("This streaming request has an invalid browsing mode."));
    }
    let pageUrl = "";
    if (payload.pageUrl) {
      try {
        pageUrl = Streams.resolveHttpUrl(String(payload.pageUrl));
      } catch (_error) {
        pageUrl = "";
      }
    }
    let folder = Core.DEFAULT_FOLDER;
    const folderResult = Core.validateFolderPath(payload.folder || Core.DEFAULT_FOLDER);
    if (folderResult.ok) {
      folder = folderResult.value;
    }
    return {
      createdAt,
      incognito: payload.incognito,
      tabId: Number.isInteger(payload.tabId) && payload.tabId >= 0 ? payload.tabId : null,
      pageUrl,
      pageTitle: Streams.boundedText(payload.pageTitle, 300),
      folder,
      candidates: Streams.normalizeCandidates(payload.candidates),
      media: Streams.normalizeMedia(payload.media)
    };
  }

  async function initializeStreamPage(options) {
    const settings = options || {};
    const browserObject = settings.browser || root.browser;
    const documentObject = settings.document || root.document;
    const locationObject = settings.location || root.location;
    const navigatorObject = settings.navigator || root.navigator;
    const windowObject = settings.window || root;
    if (!browserObject || !documentObject || !locationObject) {
      throw new Error("Streaming video requires a Firefox extension page.");
    }
    const byId = (id) => documentObject.getElementById(id);
    const baseTitle = documentObject.title;
    const state = {
      request: null,
      sources: [],
      active: null,
      jobCounter: 0,
      engine: null,
      tabId: null
    };

    function showFatal(message) {
      byId("fatal-message").textContent = message;
      byId("fatal-panel").hidden = false;
      byId("job-summary").textContent = t("Streaming video could not start.");
      for (const id of ["rescan-button", "manual-button", "manual-input", "engine-button"]) {
        byId(id).disabled = true;
      }
    }

    function makeFetcher(signal, onBytes, headers, retrying) {
      return Pipeline.createFetcher({
        ...retrying,
        fetch: (url, init) => windowObject.fetch(url, init),
        signal,
        onBytes,
        headers,
        referrer: state.request && state.request.pageUrl ? state.request.pageUrl : undefined
      });
    }

    const missingOrigins = (urls) => Runner.missingOrigins(browserObject, urls);

    // A player that was given a list of qualities also requests the lists
    // behind it. Those are the same video, so they are not shown again.
    function markCovered() {
      const covered = new Set();
      for (const source of state.sources) {
        if (source.state === "ready" && source.kind !== "custom") {
          for (const option of source.options) {
            for (const url of option.urls || []) {
              covered.add(Streams.manifestAddress(url));
            }
          }
        }
      }
      for (const source of state.sources) {
        source.covered = !source.manual && source.kind !== "custom" && covered.has(Streams.manifestAddress(source.url)) &&
          !(state.active && state.active.source === source);
      }
    }

    function shownSources() {
      return state.sources.filter((source) => !source.covered);
    }

    function updateSummary() {
      const shown = shownSources();
      const reading = shown.some((source) => source.state === "idle" || source.state === "loading");
      byId("sources-empty").hidden = shown.length > 0;
      const host = hostOf(state.request.pageUrl);
      const title = state.request.media.title || state.request.pageTitle;
      if (title) {
        byId("page-heading").textContent = title;
      }
      byId("job-summary").textContent = shown.length
        ? [
          host,
          tn(shown.length, "{count} video found", "{count} videos found"),
          reading ? t("Reading them…") : ""
        ].filter(Boolean).join(" · ")
        : t("No video stream was found on {host} yet.", { host: host || t("the page") });
      // With nothing to offer, the other ways to find the video are shown.
      if (!shown.length && !state.moreOpened) {
        state.moreOpened = true;
        byId("more-panel").open = true;
      }
    }

    function renderSource(source) {
      const item = source.element;
      const busy = Boolean(state.active) && state.active.source === source;
      item.hidden = Boolean(source.covered);
      item.className = `result-item stream-item${source.state === "error" || source.failed ? " failed" : ""}${source.downloadId != null ? " saved" : ""}`;
      source.titleElement.textContent = source.title;
      source.detailElement.textContent = source.detail;
      source.statusElement.textContent = source.status;
      source.statusElement.hidden = busy || !source.status;
      source.select.hidden = busy || source.state !== "ready" || source.options.length < 2;
      source.downloadButton.hidden = busy || source.state !== "ready";
      source.downloadButton.disabled = Boolean(state.active);
      source.downloadButton.textContent = source.downloadId != null ? t("Download again") : t("Download");
      source.accessButton.hidden = source.state !== "access";
      source.retryButton.hidden = source.state !== "error";
      source.showButton.hidden = busy || source.downloadId == null;
    }

    function renderAll() {
      markCovered();
      for (const source of state.sources) {
        renderSource(source);
      }
      byId("rescan-button").disabled = Boolean(state.active) || !Number.isInteger(state.request.tabId);
      byId("engine-button").disabled = Boolean(state.active) || Boolean(state.engine && state.engine.busy);
      updateSummary();
    }

    function setOptions(source, loaded) {
      source.options = loaded.options.slice(0, LIMITS.MAX_VARIANTS);
      source.select.replaceChildren(...source.options.map((option, index) => {
        const element = documentObject.createElement("option");
        element.value = String(index);
        element.textContent = Runner.optionText(option);
        return element;
      }));
      // What tells this video from another one on the page comes first.
      const best = source.options.length > 1 && source.options[0].height
        ? t("up to {quality}", { quality: `${source.options[0].height}p` })
        : "";
      source.detail = [
        loaded.durationSeconds ? Streams.formatDuration(loaded.durationSeconds) : "",
        best,
        source.baseDetail
      ].filter(Boolean).join(" · ") || source.baseDetail;
      // Sources of the video engine describe themselves.
      source.status = source.kind === "custom" ? loaded.summary : "";
      source.state = "ready";
    }

    async function loadSource(source) {
      if (source.kind === "custom") {
        return;
      }
      try {
        const missing = await missingOrigins([source.url, state.request.pageUrl]);
        if (missing.length) {
          source.missing = missing;
          source.state = "access";
          source.status = t("AnyDownload needs your permission to read this stream from {hosts}.", { hosts: hostsLabel(missing) });
          renderAll();
          return;
        }
        source.state = "loading";
        source.status = t("Reading the stream…");
        renderAll();
        setOptions(source, await Runner.loadSource(makeFetcher(null, null), source, { probe: true }));
      } catch (error) {
        source.state = "error";
        source.status = describeError(error);
      }
      renderAll();
    }

    function createSourceElement(source) {
      const item = documentObject.createElement("li");
      if (source.url) {
        item.dataset.url = source.url;
      }
      const thumb = documentObject.createElement("div");
      thumb.className = "stream-thumb";
      if (source.poster) {
        const image = documentObject.createElement("img");
        image.alt = "";
        image.loading = "lazy";
        image.decoding = "async";
        image.referrerPolicy = "no-referrer";
        // A poster that does not load leaves the plain placeholder.
        image.addEventListener("error", () => image.remove());
        image.src = source.poster;
        thumb.append(image);
      }
      const copy = documentObject.createElement("div");
      copy.className = "stream-copy";
      source.titleElement = documentObject.createElement("strong");
      source.titleElement.className = "stream-title";
      source.detailElement = documentObject.createElement("span");
      source.detailElement.className = "stream-detail";
      if (source.url) {
        source.detailElement.title = source.url;
      }
      source.statusElement = documentObject.createElement("span");
      source.statusElement.className = "stream-status";
      source.statusElement.setAttribute("role", "status");
      copy.append(source.titleElement, source.detailElement, source.statusElement);
      const controls = documentObject.createElement("div");
      controls.className = "stream-controls";
      source.select = documentObject.createElement("select");
      source.select.setAttribute("aria-label", t("Quality"));
      const button = (className, label) => {
        const element = documentObject.createElement("button");
        element.type = "button";
        element.className = className;
        element.textContent = label;
        return element;
      };
      source.downloadButton = button("primary-button", t("Download"));
      source.accessButton = button("quiet-button", t("Allow access"));
      source.retryButton = button("quiet-button", t("Try again"));
      source.showButton = button("quiet-button show-button", t("Show file"));
      controls.append(source.select, source.showButton, source.downloadButton, source.accessButton, source.retryButton);
      item.append(thumb, copy, controls);
      source.element = item;

      // permissions.request must be called directly from the click handler,
      // so the list of sites to ask for is always prepared beforehand.
      source.accessButton.addEventListener("click", () => {
        const origins = source.missing || [];
        Promise.resolve(origins.length ? browserObject.permissions.request({ origins }) : true)
          .then((granted) => {
            if (granted) {
              source.missing = [];
              return loadSource(source);
            }
            source.status = t("Without access to {hosts} this stream cannot be read.", { hosts: hostsLabel(origins) });
            renderAll();
            return undefined;
          })
          .catch((error) => {
            source.status = describeError(error);
            renderAll();
          });
      });
      source.retryButton.addEventListener("click", () => {
        loadSource(source);
      });
      source.showButton.addEventListener("click", () => {
        Promise.resolve(browserObject.downloads.show(source.downloadId)).catch(() => undefined);
      });
      source.downloadButton.addEventListener("click", () => {
        if (state.active) {
          return;
        }
        const option = source.options[Number(source.select.value) || 0];
        if (!option) {
          return;
        }
        const origins = option.missing || [];
        const permission = origins.length
          ? Promise.resolve(browserObject.permissions.request({ origins }))
          : Promise.resolve(true);
        runDownload(source, option, permission, origins);
      });
      byId("sources-list").append(item);
    }

    // Returns the source to read, or null when there is nothing new.
    function addSource(candidate) {
      if (candidate.url && state.sources.some((source) => source.url === candidate.url)) {
        return null;
      }
      // The page signed the address of a known stream again: only the new
      // one is sure to work.
      const address = candidate.url && !candidate.manual ? Streams.manifestAddress(candidate.url) : "";
      const known = address && state.sources.find((source) =>
        source.url && !source.manual && Streams.manifestAddress(source.url) === address);
      if (known) {
        if (state.active && state.active.source === known) {
          return null;
        }
        known.url = candidate.url;
        known.element.dataset.url = known.url;
        known.detailElement.title = known.url;
        return known.state === "loading" ? null : known;
      }
      if (state.sources.length >= MAX_SOURCES) {
        return null;
      }
      const kind = candidate.kind === "dash" ? "DASH" : "HLS";
      const host = hostOf(candidate.url);
      // A pasted address may belong to another page, so it is not shown as
      // this page's video.
      const facts = candidate.manual || !state.request
        ? { title: "", poster: "" }
        : Streams.mediaFor(state.request.media, candidate.url || "");
      const pageTitle = candidate.manual || !state.request ? "" : facts.title || state.request.pageTitle;
      const source = {
        url: candidate.url || "",
        kind: candidate.kind,
        manual: Boolean(candidate.manual),
        title: candidate.title || pageTitle || t("{kind} stream on {host}", { kind, host }),
        detail: "",
        baseDetail: candidate.detail || [host, kind].filter(Boolean).join(" · "),
        poster: facts.poster,
        status: candidate.status || t("Waiting…"),
        state: candidate.options ? "ready" : "idle",
        options: [],
        missing: [],
        covered: false,
        failed: false,
        downloadId: null
      };
      source.detail = source.baseDetail;
      createSourceElement(source);
      if (candidate.options) {
        setOptions(source, { options: candidate.options, summary: candidate.status || "" });
      }
      state.sources.push(source);
      return source;
    }

    function setProgress(heading, description) {
      byId("status-heading").textContent = heading;
      byId("progress-description").textContent = description || "";
    }

    function appendResult(filename, text, className, downloadId) {
      const item = documentObject.createElement("li");
      item.className = `result-item ${className}`;
      const copy = documentObject.createElement("div");
      copy.className = "result-copy";
      const name = documentObject.createElement("strong");
      name.textContent = filename;
      const status = documentObject.createElement("span");
      status.textContent = text;
      copy.append(name, status);
      item.append(copy);
      if (Number.isInteger(downloadId)) {
        const show = documentObject.createElement("button");
        show.type = "button";
        show.className = "show-file-button";
        show.textContent = t("Show file");
        show.addEventListener("click", () => {
          Promise.resolve(browserObject.downloads.show(downloadId)).catch(() => undefined);
        });
        item.append(show);
        byId("show-downloads-button").hidden = false;
      }
      byId("downloads-panel").hidden = false;
      byId("downloads-list").prepend(item);
    }

    // "36% · 20.0 MiB · 0:28 of 1:36 · 0:40 left"
    function progressText(record) {
      const progress = StreamJobs ? StreamJobs.progressOf(record, Date.now()) : { fraction: null, secondsLeft: null };
      return [
        progress.fraction === null ? "" : `${Math.floor(progress.fraction * 100)}%`,
        Streams.formatBytes(record.bytes),
        record.durationSeconds
          ? t("{done} of {total}", { done: Streams.formatDuration(record.seconds), total: Streams.formatDuration(record.durationSeconds) })
          : "",
        record.waiting
          ? t("Waiting for the network…")
          : progress.secondsLeft === null ? "" : t("{time} left", { time: Streams.formatDuration(progress.secondsLeft) })
      ].filter(Boolean).join(" · ");
    }

    async function runDownload(source, option, permission, requestedOrigins) {
      const controller = new AbortController();
      state.jobCounter += 1;
      const job = { controller, source, id: `${state.jobId}-${state.jobCounter}`, lastPaint: 0 };
      state.active = job;
      source.failed = false;
      const privateContext = Boolean(browserObject.extension && browserObject.extension.inIncognitoContext);
      const panel = byId("progress-panel");
      const bar = byId("job-progress");
      // The progress is shown inside the video that is being downloaded.
      source.element.append(panel);
      panel.hidden = false;
      byId("cancel-button").hidden = false;
      byId("keep-open-notice").hidden = false;
      bar.removeAttribute("value");
      setProgress(t("Preparing…"), t("Reading the stream description."));
      renderAll();
      let latest = null;
      const paint = (force) => {
        const now = Date.now();
        if (!latest || (!force && now - job.lastPaint < PAINT_INTERVAL_MS)) {
          return;
        }
        job.lastPaint = now;
        byId("progress-description").textContent = progressText(latest);
        const progress = StreamJobs ? StreamJobs.progressOf(latest, now) : { fraction: null };
        if (progress.fraction !== null) {
          documentObject.title = `${Math.floor(progress.fraction * 100)}% · ${source.title}`;
        }
      };
      const outcome = await Runner.runJob({
        browser: browserObject,
        window: windowObject,
        navigator: navigatorObject,
        privateContext,
        loadMediaLibrary: settings.mediaLibrary ? () => Promise.resolve(settings.mediaLibrary) : undefined,
        report: StreamJobs && browserObject.runtime && typeof browserObject.runtime.sendMessage === "function"
          ? (record) => browserObject.runtime.sendMessage({ type: StreamJobs.MESSAGE, action: "update", job: record })
          : null
      }, {
        id: job.id,
        key: source.url ? Streams.streamKey(source.url) : "",
        controller,
        option,
        title: source.title,
        pageUrl: state.request.pageUrl,
        pageTitle: state.request.pageTitle,
        folder: state.request.folder,
        tabId: state.tabId,
        permission,
        requestedOrigins,
        makeFetcher
      }, {
        stage(name, detail) {
          if (name === "downloading") {
            setProgress(t("Downloading…"), detail);
          } else if (name === "saving") {
            setProgress(t("Saving…"), t("Firefox is copying the finished video into Downloads."));
          }
        },
        listed(record) {
          latest = record;
        },
        bytes(total) {
          if (latest) {
            latest.bytes = total;
            paint(false);
          }
        },
        waiting(value) {
          if (latest) {
            latest.waiting = value;
            paint(true);
          }
        },
        progress(progress, record) {
          latest = record;
          if (Number.isFinite(progress.segmentsTotal)) {
            bar.max = Math.max(1, progress.segmentsTotal);
            bar.value = progress.segmentsDone;
          } else if (progress.durationSeconds > 0) {
            bar.max = Math.max(1, Math.round(progress.durationSeconds));
            bar.value = Math.min(Math.round(progress.seconds), Math.round(progress.durationSeconds));
          }
          paint(true);
        }
      });
      if (outcome.state === "complete") {
        appendResult(
          outcome.filename,
          [
            t("Saved {size} to Downloads/{path}", { size: Streams.formatBytes(outcome.size), path: outcome.targetPath }),
            outcome.notice
          ].filter(Boolean).join(" · "),
          "complete",
          outcome.downloadId
        );
        setProgress(t("Saved"), outcome.filename);
        source.status = [t("Saved as {filename}", { filename: outcome.filename }), outcome.notice].filter(Boolean).join(" · ");
        source.downloadId = outcome.downloadId;
      } else {
        const cancelled = outcome.state === "cancelled";
        setProgress(cancelled ? t("Stopped") : t("Download failed"), outcome.message);
        source.status = outcome.message;
        source.failed = !cancelled;
        if (!cancelled || outcome.stoppedByUser) {
          appendResult(outcome.filename || option.label, outcome.message, "interrupted", null);
        }
      }
      state.active = null;
      documentObject.title = baseTitle;
      byId("cancel-button").hidden = true;
      byId("keep-open-notice").hidden = true;
      panel.hidden = true;
      if (!bar.hasAttribute("value")) {
        bar.value = 0;
      }
      renderAll();
    }

    function stopActive() {
      if (state.active) {
        setProgress(t("Stopping…"), t("Cancelling the download and removing the temporary file."));
        state.active.controller.abort();
      }
    }

    byId("cancel-button").addEventListener("click", stopActive);
    byId("show-downloads-button").addEventListener("click", () => {
      Promise.resolve(browserObject.downloads.showDefaultFolder()).catch(() => undefined);
    });
    byId("manual-form").addEventListener("submit", (event) => {
      event.preventDefault();
      const input = byId("manual-input");
      const [candidate] = Streams.normalizeCandidates([input.value.trim()]);
      if (!candidate) {
        input.setCustomValidity(t("Enter an https address ending in .m3u8 or .mpd."));
        input.reportValidity();
        return;
      }
      input.setCustomValidity("");
      const source = addSource({ ...candidate, manual: true });
      if (source) {
        input.value = "";
        loadSource(source);
      }
      renderAll();
    });
    byId("manual-input").addEventListener("input", () => byId("manual-input").setCustomValidity(""));
    byId("rescan-button").addEventListener("click", async () => {
      byId("rescan-button").disabled = true;
      const scan = await Launcher.scanTab(browserObject, state.request.tabId);
      if (!scan.inspected) {
        byId("job-summary").textContent = t("Firefox no longer lets AnyDownload look at that tab. Open AnyDownload on the page again.");
        byId("rescan-button").disabled = false;
        return;
      }
      if (scan.media.poster || scan.media.title || scan.media.items.length) {
        state.request.media = scan.media;
      }
      for (const candidate of scan.candidates) {
        const source = addSource(candidate);
        if (source) {
          loadSource(source);
        }
      }
      renderAll();
    });
    // The Downloads page can cancel the job this tab is working on.
    const runtimeMessages = browserObject.runtime && browserObject.runtime.onMessage;
    if (StreamJobs && runtimeMessages && typeof runtimeMessages.addListener === "function") {
      runtimeMessages.addListener((message) => {
        if (!message || message.type !== StreamJobs.CANCEL_MESSAGE || !state.active || state.active.id !== message.id) {
          return undefined;
        }
        stopActive();
        return Promise.resolve({ ok: true });
      });
    }

    // Network detection: an optional, explicit grant that lets the background
    // notice stream manifests a page scan cannot see.
    async function setupCatcher() {
      const panel = byId("catcher-panel");
      const button = byId("catcher-button");
      const status = byId("catcher-status");
      const permissions = browserObject.permissions;
      if (!Catcher || !panel || !permissions || typeof permissions.request !== "function") {
        return;
      }
      const onText = () => t("Network detection is on. If the stream is missing, reload the page with the video, start it, then choose Scan the page again.");
      const paint = (enabled) => {
        button.hidden = enabled;
        status.textContent = enabled
          ? onText()
          : t("Some players load the stream where a page scan cannot see it. Network detection notices the addresses of video streams (.m3u8 and .mpd) that pages request, in every tab. It needs access to all websites; only those addresses are kept, in memory, until Firefox closes.");
      };
      paint(await Catcher.isEnabled(browserObject));
      panel.hidden = false;
      button.addEventListener("click", () => {
        // Called directly in the click handler, as Firefox requires.
        Promise.resolve(permissions.request(Catcher.permissionRequest())).then(async (granted) => {
          if (!granted) {
            status.textContent = t("Network detection stays off without access to all websites.");
            return;
          }
          if (browserObject.runtime && typeof browserObject.runtime.sendMessage === "function") {
            await Promise.resolve(browserObject.runtime.sendMessage({ type: Catcher.SYNC_MESSAGE })).catch(() => undefined);
          }
          paint(true);
        }).catch((error) => {
          status.textContent = describeError(error);
        });
      });
    }

    if (windowObject && typeof windowObject.addEventListener === "function") {
      windowObject.addEventListener("beforeunload", (event) => {
        if (state.active) {
          event.preventDefault();
        }
      });
      windowObject.addEventListener("pagehide", () => {
        if (state.active) {
          state.active.controller.abort();
        }
      });
    }

    let storageKey = "";
    try {
      state.jobId = validateJobId(new URL(locationObject.href).searchParams.get("job"));
      if (!state.jobId) {
        throw new Error(t("This streaming request is missing or has already been used."));
      }
      storageKey = `${Launcher.REQUEST_PREFIX}${state.jobId}`;
      const stored = await browserObject.storage.session.get(storageKey);
      await browserObject.storage.session.remove(storageKey);
      state.request = validateJobRequest(stored && stored[storageKey]);
      const privateContext = Boolean(browserObject.extension && browserObject.extension.inIncognitoContext);
      if (state.request.incognito !== privateContext) {
        throw new Error(t("This streaming request belongs to a different browsing mode. Open AnyDownload on the page again."));
      }
    } catch (error) {
      showFatal(describeError(error));
      return { state, addSource, renderAll };
    }
    try {
      const ownTab = browserObject.tabs && typeof browserObject.tabs.getCurrent === "function"
        ? await browserObject.tabs.getCurrent()
        : null;
      state.tabId = ownTab && Number.isInteger(ownTab.id) ? ownTab.id : null;
    } catch (_error) {
      state.tabId = null;
    }
    Cleanup.removeOrphanedScratchFiles({ navigator: navigatorObject }).catch(() => undefined);
    setupCatcher().catch(() => undefined);
    for (const candidate of state.request.candidates) {
      addSource(candidate);
    }
    renderAll();
    await Promise.all(state.sources.map((source) => loadSource(source)));

    const page = { state, addSource, renderAll, makeFetcher, missingOrigins, describeError };
    const Engine = settings.engine || root.AnyDownloadVideoEnginePage;
    if (Engine && typeof Engine.attach === "function") {
      await Engine.attach(page, { browser: browserObject, document: documentObject, window: windowObject, t, tn })
        .catch(() => undefined);
    }
    return page;
  }

  const api = Object.freeze({
    describeError,
    initializeStreamPage,
    loadDashSource: Runner.loadDashSource,
    loadHlsSource: Runner.loadHlsSource,
    originPattern: Runner.originPattern,
    originPatterns: Runner.originPatterns,
    outputFilename: Runner.outputFilename,
    planUrls: Runner.planUrls,
    validateJobId,
    validateJobRequest,
    waitForDownload: Runner.waitForDownload
  });

  root.AnyDownloadStreamPage = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }

  if (root.document && root.browser && root.location && !root.AnyDownloadStreamPageManualStart) {
    const start = () => {
      initializeStreamPage().catch((error) => {
        console.error("Streaming video failed to initialize", error);
      });
    };
    if (root.document.readyState === "loading") {
      root.document.addEventListener("DOMContentLoaded", start, { once: true });
    } else {
      start();
    }
  }
})(typeof globalThis === "object" ? globalThis : this);
