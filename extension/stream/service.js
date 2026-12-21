(function attachAnyDownloadStreamService(root) {
  "use strict";

  // Streaming downloads of normal windows, run by the background page so
  // that they need no tab of their own: the media manager asks what a stream
  // offers ("probe") and starts a download ("start"); progress goes to the
  // job store, where the manager and the Downloads page read it.
  //
  // Private windows never come here. The background page is not private, so
  // its requests would carry the normal session's cookies; their streams are
  // downloaded on the Streaming video page, inside the private window.

  const inNode = typeof module === "object" && Boolean(module.exports);
  const Core = root.ImageDownloaderCore || (inNode ? require("../shared/core.js") : null);
  const Streams = root.AnyDownloadStreams || (inNode ? require("../shared/streams.js") : null);
  const StreamJobs = root.AnyDownloadStreamJobs || (inNode ? require("../shared/stream-jobs.js") : null);
  const Pipeline = root.AnyDownloadStreamPipeline || (inNode ? require("./pipeline.js") : null);
  const Runner = root.AnyDownloadStreamRunner || (inNode ? require("./runner.js") : null);
  const { t, localize } = root.AnyDownloadI18n || (inNode ? require("../shared/i18n.js") : null);

  const MESSAGE = "STREAM_SERVICE";
  const MAX_RUNNING = 3;
  const MAX_PROBES = 24;
  const PROBE_TTL_MS = 5 * 60 * 1000;
  // Firefox stops an idle background page after 30 seconds. A download that
  // is waiting for a slow server makes no extension calls, so one is made
  // for it.
  const KEEP_ALIVE_MS = 20 * 1000;
  const PRIVATE_ERROR = "Streams of private windows are downloaded on the Streaming video page.";
  const BUSY_ERROR = `${MAX_RUNNING} streaming downloads are already running. Wait for one to finish.`;
  // A finished video's notification: a click shows the file. A failed one
  // uses the prefix of the queue's notifications, whose click opens Downloads.
  const NOTIFICATION_PREFIX = "anydownload-stream:";
  const DOWNLOADS_NOTIFICATION_PREFIX = "anydownload-downloads:normal:";
  const DOWNLOAD_SETTINGS_KEY = "downloadSettings:v1";

  // Tells the user that a download running in the background has ended, unless
  // "Notify when downloads finish" (Settings and Downloads) is turned off. Only downloads
  // of normal windows run here, so the video's name may be shown.
  async function announce(browserObject, outcome, name) {
    const notifications = browserObject.notifications;
    if (!notifications || typeof notifications.create !== "function" || !["complete", "failed"].includes(outcome.state)) {
      return;
    }
    const stored = (await browserObject.storage.local.get(DOWNLOAD_SETTINGS_KEY))[DOWNLOAD_SETTINGS_KEY];
    if (stored && stored.notifyOnComplete === false) {
      return;
    }
    const complete = outcome.state === "complete";
    const showable = complete && Number.isInteger(outcome.downloadId) && outcome.downloadId >= 0 &&
      Boolean(browserObject.downloads) && typeof browserObject.downloads.show === "function";
    const label = Streams.boundedText(name, 200) || outcome.filename || t("Streaming video");
    await notifications.create(showable
      ? `${NOTIFICATION_PREFIX}${outcome.downloadId}:${outcome.id}`
      : `${DOWNLOADS_NOTIFICATION_PREFIX}stream-${outcome.id}`, {
      type: "basic",
      iconUrl: browserObject.runtime.getURL("icons/image-downloader-illustrated-v2-96.png"),
      title: complete ? t("Video downloaded") : t("Video download failed"),
      message: [label, complete ? outcome.notice : localize(outcome.message)].filter(Boolean).join("\n")
    });
  }

  // A click on a finished video's notification shows the file in its folder.
  function openNotification(browserObject, notificationId) {
    const match = /^anydownload-stream:(\d{1,15}):/.exec(String(notificationId || ""));
    if (!match) {
      return undefined;
    }
    return Promise.resolve()
      .then(() => browserObject.downloads.show(Number(match[1])))
      .catch(() => undefined)
      .then(() => browserObject.notifications.clear(notificationId))
      .catch(() => undefined);
  }

  function createService(options) {
    const settings = options || {};
    const browserObject = settings.browser || root.browser;
    const windowObject = settings.window || root;
    const navigatorObject = settings.navigator || root.navigator;
    const deliver = settings.report || ((record) => root.AnyDownloadStreamJobStore.update(record));
    const keepAliveMs = Number.isFinite(settings.keepAliveMs) ? settings.keepAliveMs : KEEP_ALIVE_MS;
    const probes = new Map();
    const running = new Map();
    // Streams whose download was asked for and is not under way yet, so that
    // two requests arriving together start one download.
    const starting = new Map();
    let keepAliveTimer = null;

    function keepAlive() {
      if (running.size && keepAliveTimer === null) {
        keepAliveTimer = setInterval(() => {
          Promise.resolve(browserObject.runtime.getPlatformInfo()).catch(() => undefined);
        }, keepAliveMs);
      } else if (!running.size && keepAliveTimer !== null) {
        clearInterval(keepAliveTimer);
        keepAliveTimer = null;
      }
    }

    function fetcherFor(pageUrl) {
      return (signal, onBytes, headers, retrying) => Pipeline.createFetcher({
        ...retrying,
        fetch: (url, init) => windowObject.fetch(url, init),
        signal,
        onBytes,
        headers,
        referrer: pageUrl || undefined
      });
    }

    function targetOf(message) {
      const [candidate] = Streams.normalizeCandidates([{ url: message.url, kind: message.kind }]);
      if (!candidate) {
        Streams.fail("invalid", "This is not the address of an HLS or DASH stream.");
      }
      let pageUrl = "";
      try {
        pageUrl = message.pageUrl ? Streams.resolveHttpUrl(String(message.pageUrl)) : "";
      } catch (_error) {
        pageUrl = "";
      }
      return { url: candidate.url, kind: candidate.kind, pageUrl };
    }

    // The stream's qualities. Kept for a few minutes, so choosing a quality
    // right after looking at them does not read the manifest twice.
    function read(target) {
      const cached = probes.get(target.url);
      if (cached && cached.pageUrl === target.pageUrl && Date.now() - cached.at < PROBE_TTL_MS) {
        return cached.loaded;
      }
      const loaded = Runner.loadSource(fetcherFor(target.pageUrl)(null, null), target, { probe: true });
      const entry = { at: Date.now(), pageUrl: target.pageUrl, loaded };
      probes.delete(target.url);
      probes.set(target.url, entry);
      while (probes.size > MAX_PROBES) {
        probes.delete(probes.keys().next().value);
      }
      loaded.catch(() => {
        if (probes.get(target.url) === entry) {
          probes.delete(target.url);
        }
      });
      return loaded;
    }

    function describe(loaded) {
      return {
        summary: loaded.summary,
        durationSeconds: loaded.durationSeconds || 0,
        // The lists behind this one, named by key: a page that also shows
        // them as streams of their own can tell they are the same video.
        covers: Array.from(new Set(loaded.options.flatMap((option) => option.urls || []).map(Streams.streamKey))).slice(0, 200),
        options: loaded.options.map((option) => ({
          label: option.label,
          text: Runner.optionText(option),
          height: option.height || 0
        }))
      };
    }

    async function probe(message) {
      const target = targetOf(message);
      const access = await Runner.missingOrigins(browserObject, [target.url, target.pageUrl]);
      if (access.length) {
        return { ok: true, access };
      }
      return { ok: true, info: describe(await read(target)) };
    }

    function start(message) {
      const target = targetOf(message);
      const key = Streams.streamKey(target.url);
      for (const [id, entry] of running) {
        if (entry.key === key) {
          return Promise.resolve({ ok: true, id });
        }
      }
      if (starting.has(key)) {
        return starting.get(key);
      }
      if (running.size + starting.size >= MAX_RUNNING) {
        return Promise.resolve({ ok: false, error: BUSY_ERROR });
      }
      const answer = begin(target, key, message).finally(() => starting.delete(key));
      starting.set(key, answer);
      return answer;
    }

    async function begin(target, key, message) {
      const access = await Runner.missingOrigins(browserObject, [target.url, target.pageUrl]);
      if (access.length) {
        return { ok: false, access };
      }
      const loaded = await read(target);
      const index = Number.isInteger(message.option) && message.option >= 0 && message.option < loaded.options.length
        ? message.option
        : 0;
      const folder = Core.validateFolderPath(message.folder || Core.DEFAULT_FOLDER);
      // The name on the card is the name of the download and of its file.
      const name = Streams.boundedText(message.title, 300) || Streams.boundedText(message.pageTitle, 300);
      const id = windowObject.crypto.randomUUID();
      const controller = new AbortController();
      running.set(id, { key, controller });
      starting.delete(key);
      keepAlive();
      return new Promise((resolve) => {
        let answered = false;
        let listed = false;
        const answer = (value) => {
          if (!answered) {
            answered = true;
            resolve(value);
          }
        };
        Runner.runJob({
          browser: browserObject,
          window: windowObject,
          navigator: navigatorObject,
          privateContext: false,
          report: deliver,
          loadMediaLibrary: settings.loadMediaLibrary
        }, {
          id,
          key,
          controller,
          // The job notes on its own copy which sites it still needs.
          option: { ...loaded.options[index] },
          title: name,
          pageUrl: target.pageUrl,
          pageTitle: name,
          folder: folder.ok ? folder.value : Core.DEFAULT_FOLDER,
          tabId: null,
          permission: true,
          requestedOrigins: [],
          makeFetcher: fetcherFor(target.pageUrl)
        }, {
          // The manager hears back as soon as the download is under way.
          listed: () => {
            listed = true;
            answer({ ok: true, id });
          }
        }).then((outcome) => {
          running.delete(id);
          keepAlive();
          // Until it is listed, the manager that asked shows the outcome itself.
          if (listed && !outcome.stoppedByUser) {
            announce(browserObject, outcome, name).catch(() => undefined);
          }
          if (outcome.missing.length) {
            answer({ ok: false, access: outcome.missing });
          } else if (outcome.state === "complete") {
            answer({ ok: true, id });
          } else {
            answer({ ok: false, error: outcome.message, cancelled: outcome.state === "cancelled" });
          }
        });
      });
    }

    function cancel(id) {
      const entry = running.get(id);
      if (!entry) {
        return false;
      }
      entry.controller.abort();
      return true;
    }

    // Only the extension's own pages may ask: a script injected into a
    // website must not be able to start downloads.
    function trusted(sender) {
      const base = browserObject.runtime.getURL("");
      return Boolean(sender) && typeof sender.url === "string" && sender.url.startsWith(base);
    }

    function handleMessage(message, sender) {
      if (!message) {
        return undefined;
      }
      if (StreamJobs && message.type === StreamJobs.CANCEL_MESSAGE) {
        // Jobs of Streaming video pages are answered by those pages.
        return cancel(message.id) ? Promise.resolve({ ok: true }) : undefined;
      }
      if (message.type !== MESSAGE) {
        return undefined;
      }
      if (!trusted(sender)) {
        return Promise.resolve({ ok: false, error: "This request did not come from AnyDownload." });
      }
      if (message.incognito !== false) {
        return Promise.resolve({ ok: false, error: PRIVATE_ERROR });
      }
      const task = message.action === "probe" ? probe : message.action === "start" ? start : null;
      if (!task) {
        return Promise.resolve({ ok: false, error: "Unknown streaming request." });
      }
      return Promise.resolve()
        .then(() => task(message))
        .catch((error) => ({
          ok: false,
          // The page that asked translates what it shows.
          error: error && error.message ? String(error.message) : String(error),
          code: error instanceof Streams.StreamError ? error.code : ""
        }));
    }

    return { cancel, handleMessage, probe, running, start };
  }

  // The background page's own service, for a download the background starts
  // itself (one the toolbar popup asked for before Firefox closed it).
  let backgroundService = null;

  const api = Object.freeze({
    BUSY_ERROR, MAX_RUNNING, MESSAGE, NOTIFICATION_PREFIX, PRIVATE_ERROR, announce, createService, openNotification,
    background: () => backgroundService
  });

  root.AnyDownloadStreamService = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }

  const inBackgroundPage = Boolean(
    root.location && /\/_generated_background_page\.html$/.test(String(root.location.pathname || ""))
  );
  const runtime = root.browser && root.browser.runtime;
  if (inBackgroundPage && runtime && runtime.onMessage) {
    const service = createService();
    backgroundService = service;
    runtime.onMessage.addListener((message, sender) => service.handleMessage(message, sender));
    const notifications = root.browser.notifications;
    if (notifications && notifications.onClicked) {
      notifications.onClicked.addListener((notificationId) => openNotification(root.browser, notificationId));
    }
  }
})(typeof globalThis === "object" ? globalThis : this);
