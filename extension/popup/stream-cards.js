(function attachAnyDownloadStreamCards(root) {
  "use strict";

  // A video that is played as a stream has no file the collection could list.
  // The media manager shows each one as a card instead: the page's poster and
  // title, the qualities the stream offers, and a Download button. In normal
  // windows the background page reads the stream and downloads it, so nothing
  // depends on this page staying open; the card follows the job's progress
  // through the same record the Downloads page reads. Private windows keep
  // their streams inside the private window: there the card opens the
  // Streaming video page.

  const inNode = typeof module === "object" && Boolean(module.exports);
  const Streams = root.AnyDownloadStreams || (inNode ? require("../shared/streams.js") : null);
  const StreamJobs = root.AnyDownloadStreamJobs || (inNode ? require("../shared/stream-jobs.js") : null);
  const { t, tn, localize } = root.AnyDownloadI18n || (inNode ? require("../shared/i18n.js") : null);

  const SERVICE_MESSAGE = "STREAM_SERVICE";
  const FOLLOW_UP_MESSAGE = "PERMISSION_FOLLOW_UP";
  const MAX_SHOWN = 3;
  // How long a failure stays on its card after it happened.
  const RECENT_FAILURE_MS = 10 * 60 * 1000;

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

  // "36% · 20.0 MiB · 0:40 left"
  function progressText(job, now) {
    const progress = StreamJobs.progressOf(job, now);
    if (job.state === "saving") {
      return t("Saving the finished video…");
    }
    return [
      progress.fraction === null ? "" : `${Math.floor(progress.fraction * 100)}%`,
      job.bytes ? Streams.formatBytes(job.bytes) : "",
      job.waiting
        ? t("Waiting for the network…")
        : progress.secondsLeft === null ? "" : t("{time} left", { time: Streams.formatDuration(progress.secondsLeft) })
    ].filter(Boolean).join(" · ") || t("Starting…");
  }

  // The newest job of each stream, by stream key.
  function latestJobs(jobs, incognito) {
    const byKey = new Map();
    for (const job of Array.isArray(jobs) ? jobs : []) {
      if (job && job.key && job.incognito === incognito && !byKey.has(job.key)) {
        byKey.set(job.key, job);
      }
    }
    return byKey;
  }

  // What a card shows for its stream: one of
  //   busy      a download is running
  //   starting  the background was asked to start one
  //   private   a private window: the Streaming video page takes over
  //   reading   the stream's qualities are being read
  //   access    the stream's site may not be read yet
  //   ready     qualities are known
  //   failed    the stream cannot be read
  function cardView(card, job, now) {
    const currentTime = Number.isFinite(now) ? now : Date.now();
    const view = { mode: "ready", status: "", tone: "", saved: null };
    if (job && StreamJobs.isActive(job)) {
      view.mode = "busy";
      view.status = progressText(job, currentTime);
      return view;
    }
    if (card.starting) {
      view.mode = "starting";
      view.status = t("Starting…");
      return view;
    }
    if (card.private) {
      view.mode = "private";
    } else if (card.probe === "reading" || card.probe === "idle") {
      view.mode = "reading";
      view.status = t("Reading the stream…");
    } else if (card.probe === "access") {
      view.mode = "access";
      view.status = t("Allow access to {hosts} to see this video's qualities.", { hosts: hostsLabel(card.access) });
    } else if (card.probe === "failed") {
      view.mode = "failed";
      view.status = card.error;
      view.tone = "danger";
    }
    if (view.mode === "ready" && card.error) {
      // What just went wrong says more than what is still needed.
      view.status = card.error;
      view.tone = "danger";
    } else if (view.mode === "ready" && card.access.length) {
      view.status = t("This video also needs access to {hosts}.", { hosts: hostsLabel(card.access) });
    }
    if (job && job.state === "complete") {
      view.saved = job;
      if (!view.status || view.mode === "private") {
        // A saved file that lacks something says so.
        view.status = [t("Saved as {filename}", { filename: job.filename || job.title }), localize(job.error)].filter(Boolean).join(" · ");
        view.tone = job.error ? "" : "success";
      }
    } else if (job && !view.status && !card.dismissed.has(job.id) && currentTime - job.finishedAt < RECENT_FAILURE_MS) {
      view.status = job.state === "cancelled" ? t("Download cancelled.") : localize(job.error) || t("Download failed");
      view.tone = job.state === "cancelled" ? "" : "danger";
    }
    return view;
  }

  function create(options) {
    const browserObject = options.browser;
    const documentObject = options.document;
    const section = options.section;
    const list = options.list;
    const moreButton = options.moreButton;
    const context = options.context;
    const cards = new Map();
    let order = [];
    let media = Streams.normalizeMedia(null);
    let jobs = new Map();
    let expanded = false;
    let suppressed = false;
    let disposed = false;
    let jobsRequested = false;
    let announced = 0;

    const privateWindow = () => context().incognito === true;

    function element(tag, className, text) {
      const node = documentObject.createElement(tag);
      if (className) {
        node.className = className;
      }
      if (text) {
        node.textContent = text;
      }
      return node;
    }

    function button(className, label, handler) {
      const node = element("button", className, label);
      node.type = "button";
      node.addEventListener("click", handler);
      return node;
    }

    function send(message) {
      return Promise.resolve(browserObject.runtime.sendMessage(message));
    }

    function request(action, card, extra) {
      const current = context();
      return send({
        type: SERVICE_MESSAGE,
        action,
        incognito: false,
        url: card.url,
        kind: card.kind,
        pageUrl: current.pageUrl,
        ...extra
      });
    }

    function failureText(reply, fallback) {
      return reply && reply.error ? localize(String(reply.error)) : fallback;
    }

    async function probe(card) {
      if (card.private || card.probe === "reading") {
        return;
      }
      card.probe = "reading";
      card.error = "";
      render();
      let reply = null;
      try {
        reply = await request("probe", card);
      } catch (error) {
        reply = { ok: false, error: error && error.message ? error.message : String(error) };
      }
      if (disposed || cards.get(card.key) !== card) {
        return;
      }
      if (reply && reply.ok && Array.isArray(reply.access) && reply.access.length) {
        card.probe = "access";
        card.access = reply.access;
      } else if (reply && reply.ok && reply.info && Array.isArray(reply.info.options) && reply.info.options.length) {
        card.probe = "ready";
        card.access = [];
        card.info = reply.info;
        card.select.replaceChildren(...reply.info.options.map((option, index) => {
          const node = documentObject.createElement("option");
          node.value = String(index);
          node.textContent = String(option.text || option.label || "");
          return node;
        }));
      } else {
        card.probe = "failed";
        card.error = failureText(reply, t("This stream could not be read."));
      }
      render();
    }

    // permissions.request must be called directly from the click handler.
    function askFor(origins) {
      if (!origins.length) {
        return Promise.resolve(true);
      }
      try {
        return Promise.resolve(browserObject.permissions.request({ origins }));
      } catch (error) {
        return Promise.reject(error);
      }
    }

    // Firefox closes the toolbar popup while it asks for access, and the
    // download would go with it. So the download is first handed to the
    // background, which starts it once the access is granted; when this page
    // is still open for the answer it takes the download back. Resolves to
    // { granted, here }: here is false when the background already started it.
    function holdUntilGranted(origins, task) {
      const answer = (permission) => permission.then((granted) => ({ granted, here: true }));
      if (!origins.length) {
        return answer;
      }
      const cryptoObject = root.crypto;
      const id = cryptoObject && typeof cryptoObject.randomUUID === "function"
        ? cryptoObject.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
      const tell = (message) => {
        try {
          return send({ type: FOLLOW_UP_MESSAGE, id, ...message });
        } catch (error) {
          return Promise.reject(error);
        }
      };
      tell({ action: "hold", origins, task }).catch(() => undefined);
      const claim = () => tell({ action: "claim" }).then((reply) => !(reply && reply.ok && reply.started), () => true);
      return (permission) => permission.then(
        (granted) => claim().then((here) => ({ granted, here })),
        (error) => claim().then(() => Promise.reject(error)));
    }

    function allow(card) {
      const origins = card.access.slice();
      askFor(origins).then((granted) => {
        if (granted) {
          card.access = [];
          card.probe = "idle";
          return probe(card);
        }
        card.probe = "access";
        render();
        return undefined;
      }).catch((error) => {
        card.probe = "failed";
        card.error = error && error.message ? error.message : String(error);
        render();
      });
    }

    function download(card) {
      if (card.starting) {
        return;
      }
      if (card.private) {
        Promise.resolve(options.openStreamPage()).catch((error) => {
          card.error = error && error.message ? error.message : String(error);
          render();
        });
        return;
      }
      const origins = card.access.slice();
      const current = context();
      const option = Number(card.select.value) || 0;
      const settle = holdUntilGranted(origins, {
        kind: "stream", url: card.url, streamKind: card.kind, pageUrl: current.pageUrl, option,
        pageTitle: current.pageTitle, title: card.title, folder: current.folder
      });
      const permission = settle(askFor(origins));
      const job = jobs.get(card.key);
      if (job) {
        card.dismissed.add(job.id);
      }
      card.starting = true;
      card.error = "";
      render();
      permission.then(async ({ granted, here }) => {
        if (!granted) {
          card.error = t("Without access to {hosts} this video cannot be downloaded.", { hosts: hostsLabel(origins) });
          return;
        }
        card.access = [];
        if (!here) {
          // The background started it when the access was granted.
          await refreshJobs();
          return;
        }
        const reply = await request("start", card, {
          option,
          pageTitle: current.pageTitle,
          title: card.title,
          folder: current.folder
        });
        if (reply && reply.ok) {
          await refreshJobs();
        } else if (reply && Array.isArray(reply.access) && reply.access.length) {
          // The video's parts are on other sites than its description.
          card.access = reply.access;
        } else if (!reply || !reply.cancelled) {
          card.error = failureText(reply, t("Download failed"));
        }
      }).catch((error) => {
        card.error = error && error.message ? error.message : String(error);
      }).finally(() => {
        card.starting = false;
        render();
      });
    }

    async function cancel(card) {
      const job = jobs.get(card.key);
      if (!job) {
        return;
      }
      card.cancelButton.disabled = true;
      try {
        const answer = await send({ type: StreamJobs.CANCEL_MESSAGE, id: job.id });
        if (!answer || !answer.ok) {
          // Nobody is working on it any more.
          await send({ type: StreamJobs.MESSAGE, action: "interrupt", id: job.id });
        }
      } catch (_error) {
        // The next report shows what happened.
      }
      card.cancelButton.disabled = false;
      await refreshJobs();
    }

    function show(card) {
      const job = jobs.get(card.key);
      if (job && job.downloadId != null) {
        Promise.resolve(browserObject.downloads.show(job.downloadId)).catch(() => {
          card.error = t("Firefox cannot reveal this downloaded file.");
          render();
        });
      }
    }

    function createCard(candidate) {
      const kind = candidate.kind === "dash" ? "DASH" : "HLS";
      const host = hostOf(candidate.url);
      const card = {
        url: candidate.url,
        kind: candidate.kind,
        key: Streams.streamKey(candidate.url),
        host,
        kindLabel: kind,
        title: "",
        poster: "",
        private: privateWindow(),
        probe: "idle",
        info: null,
        access: [],
        error: "",
        starting: false,
        dismissed: new Set()
      };
      card.element = element("li", "stream-card");
      card.thumb = element("div", "stream-card-thumb");
      const copy = element("div", "stream-card-copy");
      card.titleElement = element("strong", "stream-card-title");
      card.metaElement = element("span", "stream-card-meta");
      card.statusElement = element("span", "stream-card-status");
      card.statusElement.setAttribute("role", "status");
      copy.append(card.titleElement, card.metaElement, card.statusElement);
      const controls = element("div", "stream-card-controls");
      card.select = element("select", "stream-card-quality");
      card.select.setAttribute("aria-label", t("Quality"));
      card.showButton = button("toolbar-button", t("Show file"), () => show(card));
      card.downloadButton = button("primary-button", t("Download"), () => download(card));
      card.allowButton = button("primary-button", t("Allow access"), () => allow(card));
      card.retryButton = button("toolbar-button", t("Try again"), () => probe(card));
      card.cancelButton = button("toolbar-button danger-button", t("Cancel"), () => cancel(card));
      controls.append(card.select, card.showButton, card.downloadButton, card.allowButton, card.retryButton, card.cancelButton);
      card.progress = documentObject.createElement("progress");
      card.progress.className = "stream-card-progress";
      card.element.append(card.thumb, copy, controls, card.progress);
      return card;
    }

    function paintPoster(card, poster) {
      if (card.poster === poster) {
        return;
      }
      card.poster = poster;
      card.thumb.replaceChildren();
      if (!poster) {
        return;
      }
      const image = documentObject.createElement("img");
      image.alt = "";
      image.loading = "lazy";
      image.decoding = "async";
      image.referrerPolicy = "no-referrer";
      // A poster that does not load leaves the plain play mark.
      image.addEventListener("error", () => image.remove());
      image.src = poster;
      card.thumb.append(image);
    }

    // A player that was given a list of qualities also requests the lists
    // behind it. Those are the same video, so they get no card of their own.
    function shownCards() {
      const covered = new Set();
      for (const card of cards.values()) {
        for (const key of (card.info && Array.isArray(card.info.covers) ? card.info.covers : [])) {
          covered.add(key);
        }
      }
      return order.map((key) => cards.get(key)).filter((card) => card && !covered.has(card.key));
    }

    function renderCard(card, now) {
      const current = context();
      const facts = Streams.mediaFor(media, card.url);
      const job = jobs.get(card.key) || null;
      const view = cardView(card, job, now);
      card.title = facts.title || current.pageTitle || t("{kind} stream on {host}", { kind: card.kindLabel, host: card.host });
      card.titleElement.textContent = card.title;
      card.titleElement.title = card.title;
      paintPoster(card, facts.poster);
      const duration = card.info && card.info.durationSeconds ? card.info.durationSeconds : facts.durationSeconds;
      const best = card.info && card.info.options[0] && card.info.options[0].height
        ? t("up to {quality}", { quality: `${card.info.options[0].height}p` })
        : "";
      card.metaElement.textContent = [
        duration ? Streams.formatDuration(duration) : "",
        card.info && card.info.options.length > 1 ? best : "",
        card.host,
        card.kindLabel
      ].filter(Boolean).join(" · ");
      card.statusElement.textContent = view.status;
      card.statusElement.title = view.status;
      card.statusElement.hidden = !view.status;
      card.statusElement.dataset.tone = view.tone;
      card.element.dataset.mode = view.mode;
      const ready = view.mode === "ready";
      card.select.hidden = !ready || !card.info || card.info.options.length < 2;
      card.downloadButton.hidden = !(ready || view.mode === "starting" || view.mode === "private");
      card.downloadButton.disabled = view.mode === "starting";
      card.downloadButton.textContent = card.private
        ? t("Download video…")
        : card.access.length
          ? t("Allow and download")
          : view.saved ? t("Download again") : t("Download");
      card.allowButton.hidden = view.mode !== "access";
      card.retryButton.hidden = view.mode !== "failed";
      card.cancelButton.hidden = view.mode !== "busy";
      card.showButton.hidden = view.mode === "busy" || !view.saved || view.saved.downloadId == null;
      card.progress.hidden = view.mode !== "busy";
      if (view.mode === "busy") {
        const fraction = job.state === "saving" ? null : StreamJobs.progressOf(job, now).fraction;
        if (fraction === null) {
          card.progress.removeAttribute("value");
        } else {
          card.progress.max = 1;
          card.progress.value = fraction;
        }
        card.progress.setAttribute("aria-label", t("{name}: download progress", { name: card.title }));
      }
    }

    function render() {
      if (disposed) {
        return;
      }
      const shown = shownCards();
      if (shown.length !== announced) {
        // The manager counts these videos on its tabs.
        announced = shown.length;
        if (typeof options.onCount === "function") {
          options.onCount(announced);
        }
      }
      section.hidden = suppressed || !shown.length;
      if (section.hidden) {
        return;
      }
      const visible = expanded ? shown : shown.slice(0, MAX_SHOWN);
      const now = Date.now();
      for (const card of visible) {
        renderCard(card, now);
        if (card.probe === "idle" && !card.private) {
          probe(card);
        }
      }
      const wanted = visible.map((card) => card.element);
      const present = Array.from(list.children);
      if (wanted.length !== present.length || wanted.some((node, index) => node !== present[index])) {
        list.replaceChildren(...wanted);
      }
      const rest = shown.length - visible.length;
      moreButton.hidden = rest <= 0;
      if (rest > 0) {
        moreButton.textContent = tn(rest, "Show {count} more video", "Show {count} more videos");
      }
    }

    async function refreshJobs() {
      if (disposed) {
        return;
      }
      try {
        const reply = await send({ type: StreamJobs.MESSAGE, action: "list", incognito: privateWindow() });
        if (reply && reply.ok && !disposed) {
          jobs = latestJobs(reply.jobs, privateWindow());
          render();
        }
      } catch (_error) {
        // The cards keep what they showed.
      }
    }

    function onStorageChanged(changes, area) {
      if ((area === "session" && changes[StreamJobs.SESSION_KEY]) || (area === "local" && changes[StreamJobs.HISTORY_KEY])) {
        refreshJobs();
      }
    }

    moreButton.addEventListener("click", () => {
      expanded = true;
      render();
    });
    if (browserObject.storage && browserObject.storage.onChanged) {
      browserObject.storage.onChanged.addListener(onStorageChanged);
    }

    return {
      // The streams found on the page, with what the page says about them.
      update(candidates, pageMedia) {
        const next = Streams.normalizeCandidates(candidates);
        media = Streams.normalizeMedia(pageMedia);
        order = next.map((candidate) => Streams.streamKey(candidate.url));
        for (const key of Array.from(cards.keys())) {
          if (!order.includes(key)) {
            cards.delete(key);
          }
        }
        next.forEach((candidate, index) => {
          const card = cards.get(order[index]);
          if (!card) {
            cards.set(order[index], createCard(candidate));
          } else if (card.url !== candidate.url) {
            // The page signed the address again; the old one may have expired.
            card.url = candidate.url;
            if (card.probe === "failed") {
              card.probe = "idle";
              card.error = "";
            }
          }
        });
        if (!next.length) {
          expanded = false;
        } else if (!jobsRequested) {
          jobsRequested = true;
          refreshJobs();
        }
        render();
      },
      // Hides the cards without forgetting them (a view that lists no video).
      suppress(value) {
        if (suppressed !== Boolean(value)) {
          suppressed = Boolean(value);
          render();
        }
      },
      count: () => shownCards().length,
      render,
      refreshJobs,
      dispose() {
        disposed = true;
        if (browserObject.storage && browserObject.storage.onChanged) {
          browserObject.storage.onChanged.removeListener(onStorageChanged);
        }
      }
    };
  }

  const api = Object.freeze({ MAX_SHOWN, SERVICE_MESSAGE, cardView, create, latestJobs, progressText });

  root.AnyDownloadStreamCards = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
