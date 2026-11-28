(function attachAnyDownloadStreamPage(root) {
  "use strict";

  const inNode = typeof module === "object" && Boolean(module.exports);
  const Core = root.ImageDownloaderCore || (inNode ? require("../shared/core.js") : null);
  const Streams = root.AnyDownloadStreams || (inNode ? require("../shared/streams.js") : null);
  const Hls = root.AnyDownloadHls || (inNode ? require("../shared/hls.js") : null);
  const Dash = root.AnyDownloadDash || (inNode ? require("../shared/dash.js") : null);
  const Pipeline = root.AnyDownloadStreamPipeline || (inNode ? require("./pipeline.js") : null);
  const Launcher = root.AnyDownloadStreamLauncher || (inNode ? require("./launcher.js") : null);
  const Cleanup = root.AnyDownloadStreamCleanup || (inNode ? require("../shared/stream-cleanup.js") : null);
  const Catcher = root.AnyDownloadStreamCatcher || (inNode ? require("../shared/stream-catcher.js") : null);
  const StreamJobs = root.AnyDownloadStreamJobs || (inNode ? require("../shared/stream-jobs.js") : null);
  const { LIMITS, StreamError, fail } = Streams;

  const { t, tn, localize } = root.AnyDownloadI18n || (inNode ? require("../shared/i18n.js") : null);

  const JOB_ID_PATTERN = /^[a-z0-9-]{8,80}$/i;
  const MAX_SOURCES = LIMITS.MAX_CANDIDATES + 8;
  const MAX_PERMISSION_ORIGINS = 40;
  const DOWNLOAD_POLL_MS = 500;
  const DOWNLOAD_WAIT_MAX_MS = 24 * 60 * 60 * 1000;
  const JOB_REPORT_INTERVAL_MS = 1000;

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
      candidates: Streams.normalizeCandidates(payload.candidates)
    };
  }

  // Match pattern covering one URL's site, as permissions.request expects.
  function originPattern(url) {
    const parsed = new URL(Streams.resolveHttpUrl(url));
    return `${parsed.protocol}//${parsed.hostname}/*`;
  }

  function originPatterns(urls) {
    const patterns = new Set();
    for (const url of urls) {
      if (!url) {
        continue;
      }
      try {
        patterns.add(originPattern(url));
      } catch (_error) {
        // Not a fetchable URL: nothing to ask for.
      }
    }
    if (patterns.size > MAX_PERMISSION_ORIGINS) {
      fail("unsupported", t("This stream is spread over too many sites to download safely."));
    }
    return Array.from(patterns).sort();
  }

  function planUrls(plan) {
    const urls = new Set();
    for (const track of plan.tracks) {
      let previousInit = null;
      for (const segment of track.segments) {
        urls.add(new URL(segment.url).origin);
        if (segment.key) {
          urls.add(new URL(segment.key.url).origin);
        }
        if (segment.init && segment.init !== previousInit) {
          previousInit = segment.init;
          urls.add(new URL(segment.init.url).origin);
        }
      }
    }
    return Array.from(urls, (origin) => `${origin}/`);
  }

  function hostOf(url) {
    try {
      return new URL(url).hostname;
    } catch (_error) {
      return "";
    }
  }

  function hostsLabel(patterns) {
    return patterns.map((pattern) => pattern.replace(/^https?:\/\//, "").replace(/\/\*$/, "")).join(", ");
  }

  function outputFilename(title, quality, extension) {
    const stem = Streams.boundedText(title, 120) || "video";
    const suffix = Streams.boundedText(quality, 30).replace(/[^A-Za-z0-9 ]+/g, " ").trim();
    const safeExtension = /^[a-z0-9]{2,5}$/.test(String(extension)) ? extension : "mp4";
    const base = Core.sanitizeFilename(suffix ? `${stem} ${suffix}` : stem, "video").replace(/\.[A-Za-z0-9]{2,5}$/, "");
    return `${base.slice(0, 90).replace(/[. ]+$/g, "") || "video"}.${safeExtension}`;
  }

  function describeError(error) {
    if (error instanceof StreamError) {
      // Shared modules report in English; the page translates what it shows.
      return localize(error.message);
    }
    const name = error && error.name;
    if (name === "QuotaExceededError") {
      return t("There is not enough free disk space for the temporary video file.");
    }
    return error && error.message ? String(error.message) : String(error);
  }

  function trackSampleUrls(track) {
    if (!track) {
      return [];
    }
    if (track.indexed) {
      return [track.indexed.url];
    }
    const segments = track.segments || [];
    const first = segments[0];
    const last = segments[segments.length - 1];
    return [first && first.url, last && last.url, first && first.init && first.init.url].filter(Boolean);
  }

  // Reads an HLS playlist into quality options the page can offer.
  async function loadHlsSource(fetcher, url) {
    const fetched = await fetcher.fetchText(url, LIMITS.MAX_PLAYLIST_BYTES);
    const playlist = Hls.parsePlaylist(fetched.text, fetched.url);
    const readMedia = async (mediaUrl) => {
      const media = await fetcher.fetchText(mediaUrl, LIMITS.MAX_PLAYLIST_BYTES);
      const parsed = Hls.parsePlaylist(media.text, media.url);
      if (parsed.type !== "media") {
        fail("invalid", t("The stream's quality list points to another list instead of video."));
      }
      return parsed;
    };
    if (playlist.type === "media") {
      const plan = Hls.buildPlan(playlist, null);
      return {
        summary: t("{duration} long", { duration: Streams.formatDuration(plan.durationSeconds) }),
        options: [{
          label: t("Default quality"),
          urls: planUrls(plan),
          resolve: async () => ({ mode: "segments", plan })
        }]
      };
    }
    return {
      summary: tn(playlist.variants.length, "{count} quality", "{count} qualities"),
      options: playlist.variants.map((variant) => {
        const audio = Hls.audioForVariant(playlist, variant);
        return {
          label: Streams.qualityLabel(variant),
          suffix: variant.height ? `${variant.height}p` : "",
          urls: [variant.url, audio && audio.url].filter(Boolean),
          resolve: async () => ({
            mode: "segments",
            plan: Hls.buildPlan(await readMedia(variant.url), audio ? await readMedia(audio.url) : null)
          })
        };
      })
    };
  }

  // Reads a DASH manifest into quality options.
  async function loadDashSource(fetcher, url) {
    const fetched = await fetcher.fetchText(url, LIMITS.MAX_MANIFEST_BYTES);
    const mpd = Dash.parseMpd(fetched.text, fetched.url);
    const audio = mpd.audio[0] || null;
    const resolveTrack = async (track) => {
      if (!track.indexed) {
        return track;
      }
      const range = track.indexed.indexRange;
      const bytes = await fetcher.fetchBytes({ url: track.indexed.url, range }, LIMITS.MAX_INDEX_BYTES);
      return Dash.resolveIndexedTrack(track, bytes);
    };
    const option = (video, label) => ({
      label,
      suffix: video && video.height ? `${video.height}p` : "",
      urls: [...trackSampleUrls(video && video.track), ...trackSampleUrls(audio && audio.track)],
      resolve: async () => {
        const tracks = [];
        if (video) {
          const track = await resolveTrack(video.track);
          // Without a separate audio representation the video one may carry
          // its own audio, so keep whatever it contains.
          tracks.push(audio ? track : { ...track, type: "muxed" });
        }
        if (audio) {
          tracks.push(await resolveTrack(audio.track));
        }
        return { mode: "segments", plan: Streams.validatePlan({ kind: "dash", tracks }) };
      }
    });
    const options = mpd.video.length
      ? mpd.video.map((video) => option(video, Streams.qualityLabel(video)))
      : [option(null, t("Audio only"))];
    return {
      summary: [
        tn(options.length, "{count} quality", "{count} qualities"),
        mpd.durationSeconds ? t("{duration} long", { duration: Streams.formatDuration(mpd.durationSeconds) }) : ""
      ].filter(Boolean).join(" · "),
      options
    };
  }

  // Scratch file in the origin-private file system. Firefox copies it into
  // Downloads when the video is complete, then it is deleted.
  async function createScratchSink(navigatorObject, name, maximumBytes) {
    const directory = await navigatorObject.storage.getDirectory();
    const handle = await directory.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    let size = 0;
    let closed = false;
    const remove = () => directory.removeEntry(name).catch(() => undefined);
    return {
      sequentialOnly: false,
      get size() {
        return size;
      },
      async write(data, position) {
        const end = position + data.byteLength;
        if (end > maximumBytes) {
          fail("too-large", t("This video is larger than the {limit} limit.", { limit: Streams.formatBytes(maximumBytes) }));
        }
        try {
          await writable.write({ type: "write", position, data });
        } catch (error) {
          if (error && error.name === "QuotaExceededError") {
            fail("too-large", t("There is not enough free disk space for the temporary video file."));
          }
          throw error;
        }
        size = Math.max(size, end);
      },
      async finish() {
        await writable.close();
        closed = true;
        return handle.getFile();
      },
      async abort() {
        if (!closed) {
          await Promise.resolve(writable.abort()).catch(() => undefined);
        }
        await remove();
      },
      cleanup: remove
    };
  }

  // Waits until Firefox has finished (or given up on) a download.
  function waitForDownload(downloadsApi, downloadId, signal) {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      let timer = null;
      const finish = (state, error) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve({ state, error: String(error || "") });
      };
      function onAbort() {
        Promise.resolve(downloadsApi.cancel(downloadId)).catch(() => undefined);
        finish("interrupted", t("Cancelled."));
      }
      async function poll() {
        try {
          const [item] = await downloadsApi.search({ id: downloadId });
          if (!item) {
            finish("interrupted", t("Firefox removed the download."));
            return;
          }
          // A paused download reports "interrupted" but can still resume.
          if (item.state === "complete" || (item.state === "interrupted" && !item.paused)) {
            finish(item.state, item.error);
            return;
          }
        } catch (_error) {
          // Keep waiting; the next poll retries.
        }
        if (Date.now() - startedAt > DOWNLOAD_WAIT_MAX_MS) {
          finish("interrupted", t("Firefox did not finish saving the file."));
          return;
        }
        timer = setTimeout(poll, DOWNLOAD_POLL_MS);
      }
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      poll();
    });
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
    const state = {
      request: null,
      sources: [],
      active: null,
      jobCounter: 0,
      mediaLibrary: null,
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

    function makeFetcher(signal, onBytes, headers) {
      return Pipeline.createFetcher({
        fetch: (url, init) => windowObject.fetch(url, init),
        signal,
        onBytes,
        headers,
        referrer: state.request && state.request.pageUrl ? state.request.pageUrl : undefined
      });
    }

    async function missingOrigins(urls) {
      const patterns = originPatterns(urls);
      const missing = [];
      for (const pattern of patterns) {
        if (!await browserObject.permissions.contains({ origins: [pattern] })) {
          missing.push(pattern);
        }
      }
      return missing;
    }

    function updateSummary() {
      const ready = state.sources.filter((source) => source.state === "ready").length;
      byId("sources-empty").hidden = state.sources.length > 0;
      const host = hostOf(state.request.pageUrl);
      byId("job-summary").textContent = state.sources.length
        ? tn(state.sources.length, "{count} stream found on {host}", "{count} streams found on {host}", { host: host || t("the page") }) +
          (ready ? "" : ` ${t("Reading them…")}`)
        : t("No video stream was found on {host} yet.", { host: host || t("the page") });
    }

    function renderSource(source) {
      const item = source.element;
      item.className = `result-item stream-item${source.state === "error" ? " failed" : ""}`;
      source.titleElement.textContent = source.title;
      source.detailElement.textContent = source.detail;
      source.statusElement.textContent = source.status;
      source.select.hidden = source.state !== "ready" || source.options.length < 2;
      source.downloadButton.hidden = source.state !== "ready";
      source.downloadButton.disabled = Boolean(state.active);
      source.accessButton.hidden = source.state !== "access";
      source.retryButton.hidden = source.state !== "error";
    }

    function renderAll() {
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
        element.textContent = option.label;
        return element;
      }));
      source.summary = loaded.summary;
      source.status = loaded.summary;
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
        const fetcher = makeFetcher(null, null);
        const loaded = source.kind === "dash"
          ? await loadDashSource(fetcher, source.url)
          : await loadHlsSource(fetcher, source.url);
        setOptions(source, loaded);
      } catch (error) {
        source.state = "error";
        source.status = describeError(error);
      }
      renderAll();
    }

    function createSourceElement(source) {
      const item = documentObject.createElement("li");
      const copy = documentObject.createElement("div");
      copy.className = "stream-copy";
      source.titleElement = documentObject.createElement("strong");
      source.titleElement.className = "stream-title";
      source.detailElement = documentObject.createElement("span");
      source.detailElement.className = "stream-detail";
      source.statusElement = documentObject.createElement("span");
      source.statusElement.className = "stream-status";
      source.statusElement.setAttribute("role", "status");
      copy.append(source.titleElement, source.detailElement, source.statusElement);
      const controls = documentObject.createElement("div");
      controls.className = "stream-controls";
      source.select = documentObject.createElement("select");
      source.select.setAttribute("aria-label", t("Quality"));
      source.downloadButton = documentObject.createElement("button");
      source.downloadButton.type = "button";
      source.downloadButton.className = "primary-button";
      source.downloadButton.textContent = t("Download");
      source.accessButton = documentObject.createElement("button");
      source.accessButton.type = "button";
      source.accessButton.className = "quiet-button";
      source.accessButton.textContent = t("Allow access");
      source.retryButton = documentObject.createElement("button");
      source.retryButton.type = "button";
      source.retryButton.className = "quiet-button";
      source.retryButton.textContent = t("Try again");
      controls.append(source.select, source.downloadButton, source.accessButton, source.retryButton);
      item.append(copy, controls);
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

    function addSource(candidate) {
      if (state.sources.length >= MAX_SOURCES) {
        return null;
      }
      if (candidate.url && state.sources.some((source) => source.url === candidate.url)) {
        return null;
      }
      const source = {
        url: candidate.url || "",
        kind: candidate.kind,
        title: candidate.title || t("{kind} stream on {host}", {
          kind: candidate.kind === "dash" ? "DASH" : "HLS",
          host: hostOf(candidate.url)
        }),
        detail: candidate.detail || candidate.url || "",
        status: candidate.status || t("Waiting…"),
        state: candidate.options ? "ready" : "idle",
        options: [],
        missing: []
      };
      createSourceElement(source);
      if (candidate.options) {
        setOptions(source, { options: candidate.options, summary: candidate.status || "" });
      }
      state.sources.push(source);
      return source;
    }

    async function loadMediaLibrary() {
      if (!state.mediaLibrary) {
        state.mediaLibrary = settings.mediaLibrary
          ? Promise.resolve(settings.mediaLibrary)
          : import("../vendor/mediabunny.min.mjs");
      }
      return state.mediaLibrary;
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
      byId("downloads-empty").hidden = true;
      byId("downloads-list").prepend(item);
    }

    async function readStreamSettings() {
      try {
        const stored = await browserObject.storage.local.get(Streams.SETTINGS_KEY);
        return Streams.normalizeSettings(stored && stored[Streams.SETTINGS_KEY]);
      } catch (_error) {
        return Streams.normalizeSettings(null);
      }
    }

    // Tells the Downloads page how a job is doing. A job is listed there from
    // the moment it starts downloading; progress is reported about once a
    // second, changes of state at once.
    function createJobReporter(record) {
      const runtime = browserObject.runtime;
      const canSend = Boolean(StreamJobs && runtime && typeof runtime.sendMessage === "function");
      let lastSent = 0;
      let timer = null;
      const send = () => {
        if (timer !== null) {
          windowObject.clearTimeout(timer);
          timer = null;
        }
        lastSent = Date.now();
        record.updatedAt = lastSent;
        return Promise.resolve(runtime.sendMessage({ type: StreamJobs.MESSAGE, action: "update", job: { ...record } }))
          .catch(() => undefined);
      };
      return (changes, force) => {
        Object.assign(record, changes);
        if (!canSend) {
          return Promise.resolve();
        }
        const wait = JOB_REPORT_INTERVAL_MS - (Date.now() - lastSent);
        if (force || wait <= 0) {
          return send();
        }
        // The latest progress is sent when the interval ends, even if the
        // download reports nothing more until then.
        if (timer === null && typeof windowObject.setTimeout === "function") {
          timer = windowObject.setTimeout(() => {
            timer = null;
            send();
          }, wait);
        }
        return Promise.resolve();
      };
    }

    async function runDownload(source, option, permission, requestedOrigins) {
      const controller = new AbortController();
      const job = { controller, source, sink: null, releaseLock: null, releaseJobLock: null, bytes: 0, lastPaint: 0, id: "" };
      state.active = job;
      state.jobCounter += 1;
      const privateContext = Boolean(browserObject.extension && browserObject.extension.inIncognitoContext);
      const record = {
        id: `${state.jobId}-${state.jobCounter}`,
        incognito: privateContext,
        state: "downloading",
        title: source.title,
        filename: "",
        quality: option.label,
        source: state.request.pageUrl,
        folder: state.request.folder,
        error: "",
        bytes: 0,
        partsDone: 0,
        partsTotal: 0,
        seconds: 0,
        durationSeconds: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        finishedAt: 0,
        tabId: state.tabId,
        downloadId: null
      };
      job.id = record.id;
      const report = createJobReporter(record);
      let reported = false;
      byId("progress-panel").hidden = false;
      byId("cancel-button").hidden = false;
      byId("keep-open-notice").hidden = false;
      byId("job-progress").removeAttribute("value");
      byId("parts-done").textContent = "0";
      byId("parts-total").textContent = "0";
      byId("time-label").textContent = "0:00";
      byId("byte-count").textContent = Streams.formatBytes(0);
      byId("destination-label").textContent = `Downloads/${state.request.folder}`;
      setProgress(t("Preparing…"), t("Reading the stream description."));
      renderAll();
      let filename = "";
      let release = null;
      try {
        if (!await permission) {
          fail("cancelled", t("Without access to {hosts} this stream cannot be downloaded.", { hosts: hostsLabel(requestedOrigins) }));
        }
        option.missing = [];
        const resolved = await option.resolve({ signal: controller.signal });
        release = typeof resolved.release === "function" ? resolved.release : null;
        const needed = resolved.mode === "segments"
          ? planUrls(resolved.plan)
          : resolved.files.map((file) => file.url);
        const missing = await missingOrigins([...needed, state.request.pageUrl]);
        if (missing.length) {
          // More sites than the playlist revealed: ask on the next click.
          option.missing = missing;
          fail("cancelled", t("This stream also needs access to {hosts}. Choose Download again to allow it.", { hosts: hostsLabel(missing) }));
        }
        const onBytes = (delta) => {
          job.bytes += delta;
          const now = Date.now();
          if (now - job.lastPaint > 200) {
            job.lastPaint = now;
            byId("byte-count").textContent = Streams.formatBytes(job.bytes);
          }
          if (reported) {
            report({ bytes: job.bytes });
          }
        };
        const fetcher = makeFetcher(controller.signal, onBytes, resolved.headers);
        const MB = await loadMediaLibrary();
        const scratchName = `${Cleanup.SCRATCH_PREFIX}${state.jobId}-${state.jobCounter}${Cleanup.SCRATCH_SUFFIX}`;
        let fragmented = true;
        if (!privateContext) {
          try {
            job.sink = await createScratchSink(navigatorObject, scratchName, LIMITS.MAX_OUTPUT_BYTES);
            fragmented = false;
            navigatorObject.locks.request(Cleanup.lockName(scratchName), () => new Promise((resolve) => {
              job.releaseLock = resolve;
            })).catch(() => undefined);
          } catch (_error) {
            job.sink = null;
          }
        }
        if (!job.sink) {
          // No scratch storage (private windows): build the file in memory.
          job.sink = Pipeline.createMemorySink(LIMITS.MAX_MEMORY_OUTPUT_BYTES);
        }
        setProgress(t("Downloading…"), option.label);
        // From here on the job is listed on the Downloads page. The lock tells
        // that page this tab is still working on it.
        if (StreamJobs && navigatorObject && navigatorObject.locks && typeof navigatorObject.locks.request === "function") {
          navigatorObject.locks.request(StreamJobs.lockName(record.id), () => new Promise((resolve) => {
            job.releaseJobLock = resolve;
          })).catch(() => undefined);
        }
        reported = true;
        report({ title: resolved.title || state.request.pageTitle || source.title }, true);
        const streamSettings = await readStreamSettings();
        const onProgress = (progress) => {
          report({
            partsDone: Number.isFinite(progress.segmentsDone) ? progress.segmentsDone : 0,
            partsTotal: Number.isFinite(progress.segmentsTotal) ? progress.segmentsTotal : 0,
            seconds: progress.seconds || 0,
            durationSeconds: progress.durationSeconds || 0,
            bytes: job.bytes
          });
          if (Number.isFinite(progress.segmentsTotal)) {
            byId("job-progress").max = Math.max(1, progress.segmentsTotal);
            byId("job-progress").value = progress.segmentsDone;
            byId("parts-done").textContent = progress.segmentsDone.toLocaleString();
            byId("parts-total").textContent = progress.segmentsTotal.toLocaleString();
          } else if (progress.durationSeconds > 0) {
            byId("job-progress").max = Math.max(1, Math.round(progress.durationSeconds));
            byId("job-progress").value = Math.min(Math.round(progress.seconds), Math.round(progress.durationSeconds));
          }
          byId("time-label").textContent = progress.durationSeconds
            ? `${Streams.formatDuration(progress.seconds)} / ${Streams.formatDuration(progress.durationSeconds)}`
            : Streams.formatDuration(progress.seconds);
        };
        const common = { MB, sink: job.sink, fetcher, signal: controller.signal, fragmented, onProgress };
        const result = resolved.mode === "segments"
          ? await Pipeline.downloadSegments({
            ...common,
            plan: resolved.plan,
            subtle: windowObject.crypto && windowObject.crypto.subtle,
            concurrency: streamSettings.concurrency
          })
          : await Pipeline.downloadFiles({
            ...common,
            files: resolved.files,
            maximumBytes: fragmented ? LIMITS.MAX_MEMORY_OUTPUT_BYTES : LIMITS.MAX_OUTPUT_BYTES
          });
        byId("byte-count").textContent = Streams.formatBytes(job.bytes);
        setProgress(t("Saving…"), t("Firefox is copying the finished video into Downloads."));
        const file = await job.sink.finish(result.mimeType);
        filename = outputFilename(resolved.title || state.request.pageTitle || hostOf(state.request.pageUrl), option.suffix || "", result.extension);
        const targetPath = Core.buildDownloadPath(state.request.folder, filename);
        report({ state: "saving", filename, bytes: file.size }, true);
        const objectUrl = windowObject.URL.createObjectURL(file);
        try {
          const downloadId = await browserObject.downloads.download({
            url: objectUrl,
            filename: targetPath,
            conflictAction: "uniquify",
            saveAs: false,
            incognito: privateContext
          });
          if (!Number.isInteger(downloadId)) {
            throw new Error(t("Firefox did not start saving the video."));
          }
          const terminal = await waitForDownload(browserObject.downloads, downloadId, controller.signal);
          if (terminal.state !== "complete") {
            fail(controller.signal.aborted ? "cancelled" : "network", t("Firefox could not save the video: {reason}", { reason: terminal.error || t("unknown error") }));
          }
          appendResult(
            filename,
            t("Saved {size} to Downloads/{path}", { size: Streams.formatBytes(file.size), path: targetPath }),
            "complete",
            downloadId
          );
          setProgress(t("Saved"), filename);
          source.status = t("Saved as {filename}", { filename });
          await report({ state: "complete", downloadId, bytes: file.size, finishedAt: Date.now() }, true);
        } finally {
          windowObject.URL.revokeObjectURL(objectUrl);
        }
      } catch (error) {
        const cancelled = error instanceof StreamError && error.code === "cancelled";
        const message = describeError(error);
        setProgress(cancelled ? t("Stopped") : t("Download failed"), message);
        source.status = message;
        if (!cancelled || controller.signal.aborted) {
          appendResult(filename || option.label, message, "interrupted", null);
        }
        if (reported) {
          await report({
            state: cancelled ? "cancelled" : "failed",
            // The Downloads page translates what it shows.
            error: error instanceof StreamError ? error.message : message,
            finishedAt: Date.now()
          }, true);
        }
        if (job.sink) {
          await job.sink.abort().catch(() => undefined);
          job.sink = null;
        }
      } finally {
        if (release) {
          await Promise.resolve(release()).catch(() => undefined);
        }
        if (job.sink && typeof job.sink.cleanup === "function") {
          await job.sink.cleanup();
        }
        if (job.releaseLock) {
          job.releaseLock();
        }
        if (job.releaseJobLock) {
          job.releaseJobLock();
        }
        state.active = null;
        byId("cancel-button").hidden = true;
        byId("keep-open-notice").hidden = true;
        if (!byId("job-progress").hasAttribute("value")) {
          byId("job-progress").value = 0;
        }
        renderAll();
      }
    }

    byId("cancel-button").addEventListener("click", () => {
      if (state.active) {
        setProgress(t("Stopping…"), t("Cancelling the download and removing the temporary file."));
        state.active.controller.abort();
      }
    });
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
      const source = addSource(candidate);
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
        setProgress(t("Stopping…"), t("Cancelling the download and removing the temporary file."));
        state.active.controller.abort();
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
    loadDashSource,
    loadHlsSource,
    originPattern,
    originPatterns,
    outputFilename,
    planUrls,
    validateJobId,
    validateJobRequest,
    waitForDownload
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
