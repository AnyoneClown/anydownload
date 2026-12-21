(function attachAnyDownloadStreamRunner(root) {
  "use strict";

  // Reads a stream's qualities and runs one streaming download from start to
  // finish: plan, fetch and remux, then hand the finished file to Firefox.
  //
  // Two places run it. The background page downloads the streams a normal
  // window's media manager starts, so nothing depends on a tab staying open.
  // The Streaming video page runs its own jobs: the ones of private windows
  // (the background page is not private) and the ones the video engine finds.
  // The caller supplies what differs between them: where reports go, how
  // requests are made and which sites may be read.

  const inNode = typeof module === "object" && Boolean(module.exports);
  const Core = root.ImageDownloaderCore || (inNode ? require("../shared/core.js") : null);
  const Streams = root.AnyDownloadStreams || (inNode ? require("../shared/streams.js") : null);
  const Hls = root.AnyDownloadHls || (inNode ? require("../shared/hls.js") : null);
  const Dash = root.AnyDownloadDash || (inNode ? require("../shared/dash.js") : null);
  const Pipeline = root.AnyDownloadStreamPipeline || (inNode ? require("./pipeline.js") : null);
  const Cleanup = root.AnyDownloadStreamCleanup || (inNode ? require("../shared/stream-cleanup.js") : null);
  const StreamJobs = root.AnyDownloadStreamJobs || (inNode ? require("../shared/stream-jobs.js") : null);
  const { LIMITS, StreamError, fail } = Streams;

  const { t, tn, localize } = root.AnyDownloadI18n || (inNode ? require("../shared/i18n.js") : null);

  const MAX_PERMISSION_ORIGINS = 40;
  const DOWNLOAD_POLL_MS = 500;
  const DOWNLOAD_WAIT_MAX_MS = 24 * 60 * 60 * 1000;
  const JOB_REPORT_INTERVAL_MS = 1000;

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

  // The sites among `urls` the extension may not read yet.
  async function missingOrigins(browserObject, urls) {
    const missing = [];
    for (const pattern of originPatterns(urls)) {
      if (!await browserObject.permissions.contains({ origins: [pattern] })) {
        missing.push(pattern);
      }
    }
    return missing;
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
          if (segment.init.key) {
            urls.add(new URL(segment.init.key.url).origin);
          }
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
    return localize(error && error.message ? String(error.message) : String(error));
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

  function summaryOf(count, durationSeconds) {
    return [
      durationSeconds > 0 ? Streams.formatDuration(durationSeconds) : "",
      count > 1 ? tn(count, "{count} quality", "{count} qualities") : ""
    ].filter(Boolean).join(" · ");
  }

  // Reads an HLS playlist into quality options the page can offer. With
  // `probe` the best quality's own playlist is read as well, which is the
  // only place HLS says how long the video is and whether it is live.
  async function loadHlsSource(fetcher, url, options) {
    const settings = options || {};
    const fetched = await fetcher.fetchText(url, LIMITS.MAX_PLAYLIST_BYTES);
    const playlist = Hls.parsePlaylist(fetched.text, fetched.url);
    const mediaCache = new Map();
    const readMedia = (mediaUrl) => {
      if (!mediaCache.has(mediaUrl)) {
        const reading = (async () => {
          const media = await fetcher.fetchText(mediaUrl, LIMITS.MAX_PLAYLIST_BYTES);
          const parsed = Hls.parsePlaylist(media.text, media.url);
          if (parsed.type !== "media") {
            fail("invalid", t("The stream's quality list points to another list instead of video."));
          }
          return parsed;
        })();
        // A failed read is tried again when the quality is chosen.
        reading.catch(() => mediaCache.delete(mediaUrl));
        mediaCache.set(mediaUrl, reading);
      }
      return mediaCache.get(mediaUrl);
    };
    if (playlist.type === "media") {
      const plan = Hls.buildPlan(playlist, null);
      return {
        summary: t("{duration} long", { duration: Streams.formatDuration(plan.durationSeconds) }),
        durationSeconds: plan.durationSeconds,
        options: [{
          label: t("Default quality"),
          suffix: "",
          height: 0,
          estimate: null,
          urls: planUrls(plan),
          resolve: async () => ({ mode: "segments", plan })
        }]
      };
    }
    let durationSeconds = 0;
    if (settings.probe && playlist.variants.length) {
      try {
        const media = await readMedia(playlist.variants[0].url);
        if (media.live) {
          fail("live", "Live streams cannot be downloaded; only finished videos are supported.");
        }
        durationSeconds = Streams.finiteNumber(media.durationSeconds, 0);
      } catch (error) {
        // What makes every quality useless is reported now; anything else
        // is left for the download itself to report.
        if (error instanceof StreamError && (error.code === "live" || error.code === "drm")) {
          throw error;
        }
      }
    }
    return {
      summary: durationSeconds
        ? summaryOf(playlist.variants.length, durationSeconds)
        : tn(playlist.variants.length, "{count} quality", "{count} qualities"),
      durationSeconds,
      options: playlist.variants.map((variant) => {
        const audio = Hls.audioForVariant(playlist, variant);
        return {
          label: Streams.qualityLabel(variant),
          suffix: variant.height ? `${variant.height}p` : "",
          height: Streams.finiteNumber(variant.height, 0),
          estimate: Streams.estimateBytes(variant, durationSeconds),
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
    const durationSeconds = Streams.finiteNumber(mpd.durationSeconds, 0);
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
      height: Streams.finiteNumber(video && video.height, 0),
      // A representation declares the bitrate it needs, not its average.
      estimate: Streams.estimateBytes({
        bandwidth: Streams.finiteNumber(video && video.bandwidth, 0) + Streams.finiteNumber(audio && audio.bandwidth, 0)
      }, durationSeconds),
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
        durationSeconds ? t("{duration} long", { duration: Streams.formatDuration(durationSeconds) }) : ""
      ].filter(Boolean).join(" · "),
      durationSeconds,
      options
    };
  }

  function loadSource(fetcher, candidate, options) {
    return candidate.kind === "dash"
      ? loadDashSource(fetcher, candidate.url)
      : loadHlsSource(fetcher, candidate.url, options);
  }

  // "1080p · up to 73.5 MiB": what a quality menu shows for one option.
  function optionText(option) {
    const estimate = option && option.estimate;
    if (!estimate || !(estimate.bytes > 0)) {
      return option.label;
    }
    const size = Streams.formatBytes(estimate.bytes);
    const short = option.height > 0 ? option.suffix || option.label : option.label;
    return estimate.exact
      ? t("{quality} · about {size}", { quality: short, size })
      : t("{quality} · up to {size}", { quality: short, size });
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

  // Refuses, before anything is downloaded, a quality that cannot fit:
  // larger than the output limit (`limit`), or, with a temporary file
  // (`scratch`), than the free space the browser reports. An estimate from
  // the average bitrate is close; one from the peak bitrate can be about
  // twice the real size, so only half of it is held against the limits.
  async function checkEstimatedSize(navigatorObject, option, limit, scratch) {
    const estimate = option && option.estimate;
    if (!estimate || !(estimate.bytes > 0)) {
      return;
    }
    const bytes = estimate.exact ? estimate.bytes : estimate.bytes / 2;
    if (bytes > limit) {
      fail("too-large", t("This video is about {size}, more than the {limit} limit.", {
        size: Streams.formatBytes(bytes), limit: Streams.formatBytes(limit)
      }));
    }
    if (!scratch || !navigatorObject || !navigatorObject.storage || typeof navigatorObject.storage.estimate !== "function") {
      return;
    }
    let free = Infinity;
    try {
      const storage = await navigatorObject.storage.estimate();
      if (Number.isFinite(storage && storage.quota) && Number.isFinite(storage && storage.usage)) {
        free = Math.max(0, storage.quota - storage.usage);
      }
    } catch (_error) {
      // Without an answer the write itself reports a full disk.
    }
    if (bytes > free) {
      fail("too-large", t("This video needs about {size} of free disk space for its temporary file, but only {free} is available.", {
        size: Streams.formatBytes(bytes), free: Streams.formatBytes(free)
      }));
    }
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

  let mediaLibrary = null;

  // Mediabunny, loaded on first use.
  function loadMediaLibrary() {
    if (!mediaLibrary) {
      mediaLibrary = import("../vendor/mediabunny.min.mjs");
      mediaLibrary.catch(() => {
        mediaLibrary = null;
      });
    }
    return mediaLibrary;
  }

  // Tells the Downloads page how a job is doing. A job is listed there from
  // the moment it starts downloading; progress is reported about once a
  // second, changes of state at once.
  function createJobReporter(deliver, record) {
    const canSend = typeof deliver === "function";
    let lastSent = 0;
    let timer = null;
    const send = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      lastSent = Date.now();
      record.updatedAt = lastSent;
      return Promise.resolve()
        .then(() => deliver({ ...record }))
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
      if (timer === null) {
        timer = setTimeout(() => {
          timer = null;
          send();
        }, wait);
      }
      return Promise.resolve();
    };
  }

  // Waits for a stream's description, but no longer than until the job is
  // cancelled. What arrives after that is released again.
  function untilCancelled(resolving, signal) {
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        reject(new StreamError("cancelled", "The download was cancelled."));
        resolving.then((resolved) => {
          if (typeof resolved.release === "function") {
            return resolved.release();
          }
          return undefined;
        }).catch(() => undefined);
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      resolving.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  }

  // Runs one download.
  //
  //   environment  browser, window (fetch, URL, crypto), navigator,
  //                privateContext, report(record), loadMediaLibrary()
  //   job          id, key, controller, option, title, pageUrl, pageTitle,
  //                folder, tabId, permission, requestedOrigins,
  //                makeFetcher(signal, onBytes, headers, retrying)
  //   hooks        stage(name, detail), listed(record), bytes(total),
  //                progress(progress), waiting(value)
  //
  // Never throws: the result says how it ended. `missing` lists sites the
  // stream turned out to need that the extension may not read yet, `notice`
  // says what a saved file lacks.
  async function runJob(environment, job, hooks) {
    const browserObject = environment.browser;
    const windowObject = environment.window;
    const navigatorObject = environment.navigator;
    const privateContext = Boolean(environment.privateContext);
    const controller = job.controller;
    const option = job.option;
    const notify = (name, ...values) => {
      if (hooks && typeof hooks[name] === "function") {
        try {
          hooks[name](...values);
        } catch (_error) {
          // A page that cannot paint must not stop the download.
        }
      }
    };
    const work = { sink: null, releaseLock: null, releaseJobLock: null, bytes: 0 };
    const record = {
      id: job.id,
      key: job.key || "",
      incognito: privateContext,
      state: "downloading",
      title: job.title,
      filename: "",
      quality: option.label,
      source: job.pageUrl,
      folder: job.folder,
      error: "",
      bytes: 0,
      partsDone: 0,
      partsTotal: 0,
      seconds: 0,
      durationSeconds: 0,
      waiting: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      finishedAt: 0,
      tabId: Number.isInteger(job.tabId) ? job.tabId : null,
      downloadId: null
    };
    const report = createJobReporter(environment.report, record);
    const outcome = {
      id: job.id, state: "failed", message: "", notice: "", missing: [], filename: "", targetPath: "", size: 0, downloadId: null,
      stoppedByUser: false
    };
    let reported = false;
    let release = null;
    // Ends the requests that are still running when the job no longer needs them.
    const requests = new AbortController();
    try {
      notify("stage", "preparing");
      if (!await job.permission) {
        fail("cancelled", t("Without access to {hosts} this stream cannot be downloaded.", { hosts: hostsLabel(job.requestedOrigins || []) }));
      }
      option.missing = [];
      const resolved = await untilCancelled(option.resolve({ signal: controller.signal }), controller.signal);
      release = typeof resolved.release === "function" ? resolved.release : null;
      const needed = resolved.mode === "segments"
        ? planUrls(resolved.plan)
        : resolved.files.map((file) => file.url);
      const missing = await missingOrigins(browserObject, [...needed, job.pageUrl]);
      if (missing.length) {
        // More sites than the playlist revealed: ask on the next click.
        option.missing = missing;
        outcome.missing = missing;
        fail("cancelled", t("This stream also needs access to {hosts}. Choose Download again to allow it.", { hosts: hostsLabel(missing) }));
      }
      const setWaiting = (value) => {
        if (reported && record.waiting !== value) {
          report({ waiting: value }, value);
          notify("waiting", value);
        }
      };
      const onBytes = (delta) => {
        if (requests.signal.aborted) {
          return;
        }
        if (delta > 0) {
          setWaiting(false);
        }
        work.bytes += delta;
        notify("bytes", work.bytes);
        if (reported) {
          report({ bytes: work.bytes });
        }
      };
      // A connection that is gone for a minute does not cost the download.
      const fetcher = job.makeFetcher(AbortSignal.any([controller.signal, requests.signal]), onBytes, resolved.headers, {
        patienceMs: LIMITS.FETCH_PATIENCE_MS,
        onWait: () => setWaiting(true)
      });
      const MB = await (environment.loadMediaLibrary || loadMediaLibrary)();
      if (controller.signal.aborted) {
        fail("cancelled", "The download was cancelled.");
      }
      const scratchName = `${Cleanup.SCRATCH_PREFIX}${job.id}${Cleanup.SCRATCH_SUFFIX}`;
      let fragmented = true;
      if (!privateContext) {
        try {
          work.sink = await createScratchSink(navigatorObject, scratchName, LIMITS.MAX_OUTPUT_BYTES);
          fragmented = false;
          navigatorObject.locks.request(Cleanup.lockName(scratchName), () => new Promise((resolve) => {
            work.releaseLock = resolve;
          })).catch(() => undefined);
        } catch (_error) {
          work.sink = null;
        }
      }
      if (!work.sink) {
        // No scratch storage (private windows): build the file in memory.
        work.sink = Pipeline.createMemorySink(LIMITS.MAX_MEMORY_OUTPUT_BYTES);
      }
      await checkEstimatedSize(navigatorObject, option,
        fragmented ? LIMITS.MAX_MEMORY_OUTPUT_BYTES : LIMITS.MAX_OUTPUT_BYTES, !fragmented);
      // From here on the job is listed on the Downloads page. The lock tells
      // that page somebody is still working on it.
      if (StreamJobs && navigatorObject && navigatorObject.locks && typeof navigatorObject.locks.request === "function") {
        navigatorObject.locks.request(StreamJobs.lockName(record.id), () => new Promise((resolve) => {
          work.releaseJobLock = resolve;
        })).catch(() => undefined);
      }
      reported = true;
      const title = resolved.title || job.pageTitle || job.title;
      report({ title }, true);
      notify("listed", { ...record });
      notify("stage", "downloading", option.label);
      const streamSettings = await readStreamSettings(browserObject);
      const onProgress = (progress) => {
        report({
          partsDone: Number.isFinite(progress.segmentsDone) ? progress.segmentsDone : 0,
          partsTotal: Number.isFinite(progress.segmentsTotal) ? progress.segmentsTotal : 0,
          seconds: progress.seconds || 0,
          durationSeconds: progress.durationSeconds || 0,
          bytes: work.bytes
        });
        notify("progress", progress, { ...record });
      };
      const common = { MB, sink: work.sink, fetcher, signal: controller.signal, fragmented, concurrency: streamSettings.concurrency, onProgress };
      const result = resolved.mode === "segments"
        ? await Pipeline.downloadSegments({
          ...common,
          plan: resolved.plan,
          subtle: windowObject.crypto && windowObject.crypto.subtle
        })
        : await Pipeline.downloadFiles({
          ...common,
          files: resolved.files,
          maximumBytes: fragmented ? LIMITS.MAX_MEMORY_OUTPUT_BYTES : LIMITS.MAX_OUTPUT_BYTES
        });
      requests.abort();
      notify("bytes", work.bytes);
      notify("stage", "saving");
      const file = await work.sink.finish(result.mimeType);
      const filename = outputFilename(resolved.title || job.pageTitle || hostOf(job.pageUrl), option.suffix || "", result.extension);
      const targetPath = Core.buildDownloadPath(job.folder, filename);
      outcome.filename = filename;
      outcome.targetPath = targetPath;
      outcome.size = file.size;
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
        outcome.state = "complete";
        outcome.downloadId = downloadId;
        outcome.notice = result.notice ? localize(result.notice) : "";
        notify("stage", "saved", filename);
        // What the file lacks is kept where a failed job keeps its reason.
        await report({ state: "complete", error: result.notice || "", downloadId, bytes: file.size, finishedAt: Date.now() }, true);
      } finally {
        windowObject.URL.revokeObjectURL(objectUrl);
      }
    } catch (error) {
      requests.abort();
      const cancelled = error instanceof StreamError && error.code === "cancelled";
      outcome.state = cancelled ? "cancelled" : "failed";
      outcome.stoppedByUser = controller.signal.aborted;
      outcome.message = describeError(error);
      notify("stage", cancelled ? "stopped" : "failed", outcome.message);
      if (reported) {
        await report({
          state: outcome.state,
          // The Downloads page translates what it shows.
          error: error instanceof StreamError ? error.message : outcome.message,
          finishedAt: Date.now()
        }, true);
      }
      if (work.sink) {
        await work.sink.abort().catch(() => undefined);
        work.sink = null;
      }
    } finally {
      if (release) {
        await Promise.resolve(release()).catch(() => undefined);
      }
      if (work.sink && typeof work.sink.cleanup === "function") {
        await work.sink.cleanup();
      }
      if (work.releaseLock) {
        work.releaseLock();
      }
      if (work.releaseJobLock) {
        work.releaseJobLock();
      }
    }
    return outcome;
  }

  async function readStreamSettings(browserObject) {
    try {
      const stored = await browserObject.storage.local.get(Streams.SETTINGS_KEY);
      return Streams.normalizeSettings(stored && stored[Streams.SETTINGS_KEY]);
    } catch (_error) {
      return Streams.normalizeSettings(null);
    }
  }

  const api = Object.freeze({
    checkEstimatedSize,
    createJobReporter,
    createScratchSink,
    describeError,
    hostOf,
    hostsLabel,
    loadDashSource,
    loadHlsSource,
    loadMediaLibrary,
    loadSource,
    missingOrigins,
    optionText,
    originPattern,
    originPatterns,
    outputFilename,
    planUrls,
    runJob,
    waitForDownload
  });

  root.AnyDownloadStreamRunner = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
