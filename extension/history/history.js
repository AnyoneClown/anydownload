(function initializeDownloadHistory(root) {
  "use strict";

  const { t, tn, localize } = globalThis.AnyDownloadI18n;
  // Streaming video downloads report here; without the modules the page
  // simply shows the download queue.
  const Streams = globalThis.AnyDownloadStreams || null;
  const StreamJobs = Streams && globalThis.AnyDownloadStreamJobs || null;
  const POLL_ACTIVE_MS = 1000;
  const POLL_IDLE_MS = 4000;
  const INITIAL_TASK_LIMIT = 12;
  // An opened batch shows its files a page at a time.
  const EXPANDED_TASK_PAGE = 200;
  // Typing in the search box redraws the list once the typing pauses.
  const SEARCH_DELAY_MS = 200;
  // A finished batch with more files than this shows one summary line until
  // it is opened; small batches keep their files and Show buttons in view.
  const COLLAPSE_COMPLETE_ABOVE = 3;
  const DEFAULT_AUTO_RETRY_LIMIT = 2;
  // The files of a website that stopped answering wait up to five minutes.
  const MAX_RETRY_COUNTDOWN_MS = 300000;
  const SETTING_CONTROL_IDS = Object.freeze([
    "concurrency-select",
    "conflict-select",
    "auto-retry-checkbox",
    "notify-checkbox"
  ]);
  const elements = {};
  // Opened batches and how many of their files they show.
  const expandedJobs = new Map();
  // The cards on the page by key, with what each was drawn from, and their
  // order; only a card whose content changed is drawn again.
  let renderedCards = new Map();
  let renderedOrder = null;
  let searchTimer = null;
  let snapshot = null;
  // The queue revision `snapshot` belongs to, from the background page.
  let snapshotRevision = "";
  // Grows with every action that brought a snapshot: the answer to a poll sent
  // before it is older than what the page shows.
  let actionRevision = 0;
  let streamJobs = [];
  let renderedSnapshotSignature = "";
  let pollTimer = null;
  let refreshing = false;
  let errorSource = "";
  let privateContext = false;
  let confirmingClearHistory = false;
  let downloadSettings = null;
  // Firefox reports interruptions as reason codes. Show what happened and
  // what to do next; the raw code stays available in the tooltip.
  const DOWNLOAD_ERROR_MESSAGES = Object.freeze({
    FILE_FAILED: () => t("Firefox could not save the file. Check the download folder, then retry."),
    FILE_ACCESS_DENIED: () => t("Firefox is not allowed to write to the download folder."),
    FILE_NO_SPACE: () => t("There is not enough disk space for this file."),
    FILE_NAME_TOO_LONG: () => t("The file name or folder path is too long. Use a shorter filename template or folder."),
    FILE_TOO_LARGE: () => t("The file is too large for the download folder's drive."),
    FILE_VIRUS_INFECTED: () => t("Firefox blocked this file because it may be harmful."),
    FILE_TRANSIENT_ERROR: () => t("Firefox hit a temporary file error. Retry the download."),
    FILE_BLOCKED: () => t("Firefox or the system blocked this file."),
    FILE_SECURITY_CHECK_FAILED: () => t("This file failed a security check."),
    FILE_TOO_SHORT: () => t("The file ended early. Retry the download."),
    NETWORK_FAILED: () => t("The network connection failed. Check your connection, then retry."),
    NETWORK_TIMEOUT: () => t("The server took too long to respond. Retry later."),
    NETWORK_DISCONNECTED: () => t("The network connection was lost. Retry when you are back online."),
    NETWORK_SERVER_DOWN: () => t("The server is unreachable. Retry later."),
    NETWORK_INVALID_REQUEST: () => t("The server rejected the request."),
    SERVER_FAILED: () => t("The server could not send the file. Retry later."),
    SERVER_NO_RANGE: () => t("The server cannot resume this download. Retry to start it again."),
    SERVER_BAD_CONTENT: () => t("The server sent an incomplete or invalid file."),
    SERVER_UNAUTHORIZED: () => t("The server requires a login for this file. Sign in on the website, rescan the page, then retry."),
    SERVER_CERT_PROBLEM: () => t("The server's security certificate is not trusted."),
    SERVER_FORBIDDEN: () => t("The server refused this file. Links from Instagram and similar sites expire, so rescan the page, then retry."),
    USER_CANCELED: () => t("The download was cancelled in Firefox."),
    USER_SHUTDOWN: () => t("Firefox closed before the download finished. Retry the download."),
    CRASH: () => t("Firefox stopped during the download. Retry the download.")
  });

  function describeTaskError(value) {
    const text = String(value || "");
    // Anything else was written by the queue in English.
    return Object.prototype.hasOwnProperty.call(DOWNLOAD_ERROR_MESSAGES, text)
      ? DOWNLOAD_ERROR_MESSAGES[text]()
      : localize(text);
  }

  // A file that waits for its automatic retry stays "queued" in the queue and
  // carries the time of the next attempt.
  function retryWaitMs(task) {
    const retryAt = Number(task && task.retryAt) || 0;
    if (!retryAt || task.status !== "queued") {
      return 0;
    }
    const remaining = retryAt - Date.now();
    return remaining > 0 ? Math.min(remaining, MAX_RETRY_COUNTDOWN_MS) : 0;
  }

  function autoRetryLimit() {
    return Math.max(1, Number(snapshot && snapshot.autoRetryLimit) || DEFAULT_AUTO_RETRY_LIMIT);
  }

  function snapshotHasRetryCountdown(value) {
    return (value && Array.isArray(value.jobs) ? value.jobs : []).some((job) =>
      (Array.isArray(job.tasks) ? job.tasks : []).some((task) => retryWaitMs(task) > 0));
  }

  function taskDisplayName(task) {
    return String(task && task.filename || "").split(/[\\/]/).pop() || t("Media download");
  }

  function cacheElements() {
    for (const id of [
      "auto-retry-checkbox",
      "bytes-detail",
      "bytes-stat",
      "cancel-pending-button",
      "cancelled-detail",
      "cancelled-stat",
      "clear-completed-button",
      "clear-history-button",
      "clear-history-cancel-button",
      "clear-history-confirm",
      "clear-history-confirm-button",
      "completed-detail",
      "completed-stat",
      "concurrency-select",
      "conflict-select",
      "dashboard-subtitle",
      "error-banner",
      "failed-detail",
      "failed-stat",
      "history-empty",
      "history-empty-title",
      "history-empty-detail",
      "history-search",
      "history-status",
      "history-tools",
      "job-list",
      "main-content",
      "notify-checkbox",
      "open-folder-button",
      "pause-all-button",
      "queue-description",
      "queue-progress",
      "queue-section",
      "refresh-button",
      "resume-all-button",
      "retry-failed-button",
      "reset-filters-button",
      "search-input",
      "settings-button",
      "settings-panel",
      "settings-status",
      "status-filter",
      "statistics-panel",
      "success-detail",
      "success-stat"
    ]) {
      elements[id] = document.getElementById(id);
    }
  }

  async function resolveIncognitoContext() {
    const contextLookups = [
      browser.tabs && typeof browser.tabs.getCurrent === "function"
        ? () => browser.tabs.getCurrent()
        : null,
      browser.windows && typeof browser.windows.getCurrent === "function"
        ? () => browser.windows.getCurrent()
        : null
    ];
    for (const lookup of contextLookups) {
      if (!lookup) {
        continue;
      }
      try {
        const context = await lookup();
        if (context && typeof context.incognito === "boolean") {
          return context.incognito;
        }
      } catch (_error) {
        // A second context API, or the extension-level fallback, may still work.
      }
    }
    return Boolean(browser.extension && browser.extension.inIncognitoContext);
  }

  function formatBytes(value) {
    let amount = Math.max(0, Number(value) || 0);
    if (amount < 1024) {
      return t("{amount} B", { amount: Math.round(amount).toLocaleString() });
    }
    // One literal per unit, so that each unit can be translated.
    const units = [
      (text) => t("{amount} KiB", { amount: text }),
      (text) => t("{amount} MiB", { amount: text }),
      (text) => t("{amount} GiB", { amount: text }),
      (text) => t("{amount} TiB", { amount: text })
    ];
    let unit = units[0];
    for (const candidate of units) {
      amount /= 1024;
      unit = candidate;
      if (amount < 1024 || candidate === units[units.length - 1]) {
        break;
      }
    }
    return unit(amount.toLocaleString(undefined, { maximumFractionDigits: amount >= 100 ? 0 : amount >= 10 ? 1 : 2 }));
  }

  function formatDate(value) {
    const date = new Date(Number(value));
    if (!(Number(value) > 0) || !Number.isFinite(date.getTime())) {
      return "";
    }
    return date.toLocaleString(undefined, {
      dateStyle: "medium",
      timeStyle: "short"
    });
  }

  // Shows an error. Text from Firefox or the background arrives in English.
  function setError(message, source) {
    message = localize(message);
    errorSource = message && source || "";
    elements["error-banner"].textContent = message || "";
    elements["error-banner"].hidden = !message;
  }

  // The message of a caught error, translated when it is one of ours.
  function errorText(error) {
    return localize(String(error && error.message ? error.message : error));
  }

  function waitingToRetry(count) {
    return tn(count, "{count} waiting to retry", "{count} waiting to retry", { count: count.toLocaleString() });
  }

  function snapshotSignature(value) {
    try {
      // A revision from the background stands for the whole queue snapshot.
      const queue = snapshotRevision ? `r:${snapshotRevision}` : JSON.stringify(value);
      return streamJobs.length ? `${queue}\n${JSON.stringify(streamJobs)}` : queue;
    } catch (_error) {
      return null;
    }
  }

  function streamJobStatus(job) {
    return StreamJobs && StreamJobs.isActive(job) ? "active" : job.state;
  }

  // Running streaming downloads and, for normal windows, the finished ones.
  // A job whose Streaming video tab is gone is shown as failed and closed.
  async function loadStreamJobs() {
    if (!StreamJobs) {
      return [];
    }
    try {
      const response = await browser.runtime.sendMessage({
        type: StreamJobs.MESSAGE,
        action: "list",
        incognito: privateContext
      });
      const jobs = response && response.ok && Array.isArray(response.jobs) ? response.jobs : [];
      const held = jobs.some(StreamJobs.isActive) ? await StreamJobs.heldLocks(root.navigator) : null;
      return jobs.map((job) => {
        const live = StreamJobs.withLiveness(job, held, Date.now());
        if (live.orphaned) {
          Promise.resolve(browser.runtime.sendMessage({ type: StreamJobs.MESSAGE, action: "interrupt", id: job.id }))
            .catch(() => undefined);
        }
        return live.job;
      });
    } catch (_error) {
      return streamJobs;
    }
  }

  async function cancelStreamJob(job) {
    setError("");
    try {
      const answer = await browser.runtime.sendMessage({ type: StreamJobs.CANCEL_MESSAGE, id: job.id });
      if (!answer || !answer.ok) {
        // No Streaming video tab answered: the job has no owner any more.
        await browser.runtime.sendMessage({ type: StreamJobs.MESSAGE, action: "interrupt", id: job.id });
      }
    } catch (error) {
      setError(error && error.message ? error.message : String(error));
    }
    await refresh();
  }

  async function openStreamTab(job) {
    setError("");
    try {
      const tab = await browser.tabs.update(job.tabId, { active: true });
      if (tab && Number.isInteger(tab.windowId) && browser.windows && typeof browser.windows.update === "function") {
        await browser.windows.update(tab.windowId, { focused: true });
      }
    } catch (_error) {
      setError(t("The Streaming video tab is no longer open."));
    }
  }

  function renderStreamJob(job) {
    const card = document.createElement("article");
    card.className = "job-card";
    card.dataset.focusScope = `stream:${job.id}`;
    card.tabIndex = -1;
    const active = StreamJobs.isActive(job);
    const header = document.createElement("div");
    header.className = "job-header";
    const copy = document.createElement("div");
    copy.className = "job-copy";
    const title = document.createElement("h2");
    title.className = "job-title";
    // A file name or the page's own title: shown as it is.
    const name = job.filename || job.title || t("Streaming video");
    title.textContent = name;
    title.title = name;
    copy.append(title);
    const location = document.createElement("div");
    location.className = "job-location";
    const kind = document.createElement("span");
    kind.className = "job-kind";
    kind.textContent = t("Streaming video");
    location.append(kind);
    if (job.source) {
      let sourceUrl = null;
      try {
        sourceUrl = new URL(job.source);
      } catch (_error) { /* The record keeps only http(s) addresses. */ }
      if (sourceUrl) {
        const source = document.createElement("a");
        source.className = "job-source";
        source.textContent = `${sourceUrl.hostname}${sourceUrl.pathname === "/" ? "" : sourceUrl.pathname}`;
        source.title = job.source;
        source.dataset.focusKey = `stream:${job.id}:source`;
        source.href = sourceUrl.href;
        source.target = "_blank";
        source.rel = "noopener noreferrer";
        location.append(source);
      }
    }
    if (job.folder) {
      const folder = document.createElement("span");
      folder.className = "job-folder";
      folder.textContent = t("Downloads/{folder}", { folder: job.folder });
      location.append(folder);
    }
    copy.append(location);
    const pill = document.createElement("span");
    pill.className = `status-pill ${active ? "in_progress" : job.state}`;
    pill.textContent = job.state === "saving" ? t("Saving") : statusLabel(active ? "in_progress" : job.state);
    const actions = document.createElement("div");
    actions.className = "job-actions";
    const action = (label, key, className, accessibleName, handler) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = className;
      button.textContent = label;
      button.setAttribute("aria-label", accessibleName);
      button.dataset.focusKey = `stream:${job.id}:${key}`;
      button.addEventListener("click", handler);
      actions.append(button);
    };
    if (active && Number.isInteger(job.tabId) && browser.tabs && typeof browser.tabs.update === "function") {
      action(t("Open tab"), "open", "quiet-button", t("Open the tab that is downloading {name}", { name }), () => openStreamTab(job));
    }
    if (active) {
      action(t("Cancel"), "cancel", "danger-button", t("Cancel {name}", { name }), () => cancelStreamJob(job));
    }
    if (job.state === "complete" && job.downloadId != null && browser.downloads && typeof browser.downloads.show === "function") {
      action(t("Show"), "show", "quiet-button", t("Show {name}", { name }), () => showDownloadedFile(
        job.downloadId,
        job.filename
      ));
    }
    header.append(copy, pill, actions);
    card.append(header);
    const meta = document.createElement("div");
    meta.className = "job-meta";
    const fact = (className, text) => {
      if (!text) {
        return;
      }
      const element = document.createElement("span");
      element.className = className;
      element.textContent = text;
      meta.append(element);
    };
    const progressNow = active ? StreamJobs.progressOf(job, Date.now()) : null;
    fact("job-count", progressNow && progressNow.fraction !== null && job.state === "downloading"
      ? `${Math.floor(progressNow.fraction * 100)}%`
      : "");
    fact("job-duration", job.durationSeconds
      ? active
        ? `${Streams.formatDuration(job.seconds)} / ${Streams.formatDuration(job.durationSeconds)}`
        : Streams.formatDuration(job.durationSeconds)
      : "");
    fact("job-size", job.bytes ? active ? t("{size} received", { size: formatBytes(job.bytes) }) : formatBytes(job.bytes) : "");
    fact("job-left", active && job.waiting
      ? t("Waiting for the network…")
      : progressNow && progressNow.secondsLeft !== null && job.state === "downloading"
        ? t("{time} left", { time: Streams.formatDuration(progressNow.secondsLeft) })
        : "");
    fact("job-quality", job.quality);
    const dateValue = job.finishedAt || job.createdAt;
    const dateText = formatDate(dateValue);
    if (dateText) {
      const date = document.createElement("time");
      date.className = "job-time";
      date.dateTime = new Date(Number(dateValue)).toISOString();
      date.textContent = job.finishedAt ? t("Finished {date}", { date: dateText }) : t("Added {date}", { date: dateText });
      meta.append(date);
    }
    card.append(meta);
    if (active) {
      const progress = document.createElement("progress");
      progress.className = "job-progress";
      const total = job.partsTotal || Math.round(job.durationSeconds);
      if (job.state === "downloading" && total > 0) {
        progress.max = total;
        progress.value = Math.min(total, job.partsTotal ? job.partsDone : Math.round(job.seconds));
      }
      progress.setAttribute("aria-label", t("{name}: download progress", { name }));
      card.append(progress);
      const note = document.createElement("p");
      note.className = "history-note";
      // A job without a tab runs in the background and needs no page open.
      note.textContent = Number.isInteger(job.tabId)
        ? t("Keep the Streaming video tab open until the video is saved.")
        : t("Downloading in the background. You can close this page.");
      card.append(note);
    } else if (job.error) {
      const note = document.createElement("p");
      note.className = "history-note";
      note.textContent = localize(job.error);
      card.append(note);
    }
    return card;
  }

  async function performDownloadsAction(method, args, unsupportedMessage) {
    setError("");
    const downloadsApi = browser.downloads;
    if (!downloadsApi || typeof downloadsApi[method] !== "function") {
      setError(unsupportedMessage);
      return;
    }
    try {
      await Promise.resolve(downloadsApi[method](...(args || [])));
    } catch (error) {
      setError(error && error.message ? error.message : String(error));
    }
  }

  // A file name without its folder, extension and Firefox's " (1)" suffix.
  function fileNameStem(value) {
    return String(value || "").split(/[\\/]/).pop()
      .toLowerCase()
      .replace(/\.[a-z0-9]{1,8}$/, "")
      .replace(/\s*\(\d{1,6}\)$/, "")
      .trim();
  }

  // Firefox numbers downloads from 1 again after a restart, so a kept id can
  // name another file now. It is revealed only while Firefox still lists the
  // same finished file under it.
  async function showDownloadedFile(downloadId, filename) {
    const downloadsApi = browser.downloads;
    if (downloadsApi && typeof downloadsApi.search === "function") {
      setError("");
      try {
        const matches = await downloadsApi.search({ id: downloadId });
        const item = matches && matches[0];
        const expected = fileNameStem(filename);
        const actual = fileNameStem(item && item.filename);
        const shorter = expected.length < actual.length ? expected : actual;
        const longer = shorter === expected ? actual : expected;
        const sameFile = !expected || !actual || expected === actual ||
          (shorter.length >= 16 && longer.startsWith(shorter));
        if (!item || item.state !== "complete" || item.exists === false || !sameFile) {
          setError(t("This file is no longer in Firefox’s download list."));
          return;
        }
      } catch (error) {
        setError(error && error.message ? error.message : String(error));
        return;
      }
    }
    await performDownloadsAction("show", [downloadId], t("Firefox cannot reveal this downloaded file."));
  }

  function statusLabel(value) {
    switch (value) {
      case "queued": return t("Queued");
      case "starting": return t("Starting");
      case "in_progress": return t("Downloading");
      case "active": return t("Active");
      case "paused": return t("Paused");
      case "retrying": return t("Retrying");
      case "complete": return t("Complete");
      case "interrupted":
      case "failed": return t("Failed");
      case "partial": return t("Partial");
      case "cancelled": return t("Cancelled");
      default: return t("Unknown");
    }
  }

  function createButton(label, action, targetType, id, className, accessibleName) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = className || "task-button";
    button.textContent = label;
    if (accessibleName) {
      // Repeated row actions need distinct names; the visible label comes first.
      button.setAttribute("aria-label", accessibleName);
    }
    button.dataset.focusKey = `${targetType}:${id}:${action}`;
    button.addEventListener("click", () => performAction(action, targetType, id));
    return button;
  }

  function taskActions(task) {
    const fragment = document.createDocumentFragment();
    const name = taskDisplayName(task);
    if (["queued", "starting", "in_progress"].includes(task.status)) {
      fragment.append(createButton(t("Pause"), "pause", "task", task.id, "", t("Pause {name}", { name })));
    }
    if (task.status === "paused") {
      fragment.append(createButton(t("Resume"), "resume", "task", task.id, "", t("Resume {name}", { name })));
    }
    if (["queued", "starting", "in_progress", "paused"].includes(task.status)) {
      fragment.append(createButton(t("Cancel"), "cancel", "task", task.id, "", t("Cancel {name}", { name })));
    }
    if (["failed", "interrupted", "cancelled"].includes(task.status)) {
      fragment.append(createButton(t("Retry"), "retry", "task", task.id, "", t("Retry {name}", { name })));
    } else if (retryWaitMs(task) > 0) {
      fragment.append(createButton(t("Retry now"), "retry", "task", task.id, "", t("Retry now {name}", { name })));
    }
    if (task.downloadId != null && task.status === "complete" &&
      browser.downloads && typeof browser.downloads.show === "function") {
      const show = document.createElement("button");
      show.type = "button";
      show.className = "task-button";
      show.textContent = t("Show");
      show.setAttribute("aria-label", t("Show {name}", { name }));
      show.dataset.focusKey = `task:${task.id}:show`;
      show.addEventListener("click", () => showDownloadedFile(task.downloadId, task.filename));
      fragment.append(show);
    }
    return fragment;
  }

  function renderTask(task) {
    const item = document.createElement("li");
    item.className = "task-row";
    item.dataset.focusScope = `task:${task.id}`;
    item.tabIndex = -1;
    const copy = document.createElement("div");
    copy.className = "task-copy";
    const title = document.createElement("strong");
    title.className = "task-title";
    const name = taskDisplayName(task);
    title.textContent = name;
    title.title = task.filename || "";
    const received = Number(task.bytesReceived) || 0;
    const total = Number(task.totalBytes) || 0;
    copy.append(title);
    const retries = Math.min(Math.max(0, Math.floor(Number(task.autoRetries) || 0)), autoRetryLimit());
    const waitMs = retryWaitMs(task);
    if (retries > 0 && ["queued", "starting", "in_progress", "paused"].includes(task.status)) {
      // An automatic retry is under way or scheduled: say so instead of
      // showing the interruption as a failure.
      const detail = document.createElement("span");
      detail.className = "task-meta retry-meta";
      const attempt = { attempt: retries, limit: autoRetryLimit() };
      // The first sentence of the explanation says what interrupted the file.
      const reason = task.error && waitMs ? (/^[^.]*\./.exec(describeTaskError(task.error)) || [""])[0] : "";
      detail.textContent = waitMs
        ? `${t("Retry {attempt} of {limit} in {seconds} s", { ...attempt, seconds: Math.ceil(waitMs / 1000) })}${reason ? ` · ${reason}` : ""}`
        : t("Retry {attempt} of {limit}", attempt);
      if (task.error && waitMs) detail.title = String(task.error);
      copy.append(detail);
    } else if (task.error) {
      const detail = document.createElement("span");
      detail.className = "task-meta";
      const explanation = describeTaskError(task.error);
      if (explanation !== task.error) detail.title = String(task.error);
      detail.textContent = retries > 0 && ["failed", "interrupted"].includes(task.status)
        ? `${explanation} ${tn(retries, "Retried automatically once.", "Retried automatically {count} times.")}`
        : explanation;
      copy.append(detail);
    }
    const size = document.createElement("span");
    size.className = "task-size";
    const sizeText = task.status === "complete"
      ? received || total ? formatBytes(received || total) : ""
      : total ? `${formatBytes(received)} / ${formatBytes(total)}`
        : received ? t("{size} received", { size: formatBytes(received) }) : "";
    size.textContent = sizeText || "—";
    size.title = sizeText || t("Size unknown");
    if (["starting", "in_progress"].includes(task.status) || total > 0 && task.status === "paused") {
      const progress = document.createElement("progress");
      progress.className = "task-progress";
      if (total > 0) {
        progress.max = total;
        progress.value = Math.min(total, received);
      }
      progress.setAttribute("aria-label", t("{name}: download progress", { name }));
      copy.append(progress);
    }
    const pill = document.createElement("span");
    const pillStatus = waitMs ? "retrying" : task.status;
    pill.className = `status-pill ${pillStatus || "unknown"}`;
    pill.textContent = statusLabel(pillStatus);
    const actions = document.createElement("div");
    actions.className = "task-actions";
    actions.append(taskActions(task));
    item.append(copy, size, pill, actions);
    return item;
  }

  function statusMatchesFilter(status, filter) {
    if (filter === "all") {
      return true;
    }
    if (filter === "active") {
      return ["queued", "starting", "in_progress", "active", "paused"].includes(status);
    }
    if (filter === "failed") {
      return ["failed", "interrupted", "partial"].includes(status);
    }
    return status === filter;
  }

  function renderJob(job, tasks) {
    const card = document.createElement("article");
    card.className = "job-card";
    card.dataset.focusScope = `job:${job.id}`;
    card.tabIndex = -1;
    const header = document.createElement("div");
    header.className = "job-header";
    const copy = document.createElement("div");
    copy.className = "job-copy";
    const title = document.createElement("h2");
    title.className = "job-title";
    // The label is the page title or a name the user chose, so it stays as it is.
    const jobName = job.label || job.folder || t("Download batch");
    title.textContent = jobName;
    title.title = jobName;
    const counts = job.counts || {};
    const allTasks = Array.isArray(job.tasks) ? job.tasks : [];
    copy.append(title);
    const location = document.createElement("div");
    location.className = "job-location";
    if (job.source) {
      let sourceUrl;
      try {
        const candidate = new URL(job.source);
        if (["http:", "https:"].includes(candidate.protocol)) sourceUrl = candidate;
      } catch (_error) { /* Keep unparseable sources as plain text. */ }
      const source = document.createElement(sourceUrl ? "a" : "span");
      source.className = "job-source";
      source.textContent = sourceUrl ? `${sourceUrl.hostname}${sourceUrl.pathname === "/" ? "" : sourceUrl.pathname}` : job.source;
      source.title = job.source;
      if (sourceUrl) {
        source.dataset.focusKey = `job:${job.id}:source`;
        source.href = sourceUrl.href;
        source.target = "_blank";
        source.rel = "noopener noreferrer";
      }
      location.append(source);
    }
    if (job.folder) {
      const folder = document.createElement("span");
      folder.className = "job-folder";
      folder.textContent = t("Downloads/{folder}", { folder: job.folder });
      location.append(folder);
    }
    copy.append(location);
    const pill = document.createElement("span");
    const retrying = job.historyOnly ? 0 : Number(counts.retrying) || 0;
    // Nothing else is pending: the batch only waits for automatic retries.
    const jobStatus = retrying > 0 && retrying === Number(counts.pending || 0) ? "retrying" : job.status;
    pill.className = `status-pill ${jobStatus || "unknown"}`;
    pill.textContent = statusLabel(jobStatus);
    const actions = document.createElement("div");
    actions.className = "job-actions";
    if (!job.historyOnly && Number(counts.active || 0) + Number(counts.queued || 0) > 0) {
      actions.append(createButton(t("Pause"), "pause", "job", job.id, "quiet-button", t("Pause {name}", { name: jobName })));
    }
    if (!job.historyOnly && Number(counts.paused || 0) > 0) {
      actions.append(createButton(t("Resume"), "resume", "job", job.id, "quiet-button", t("Resume {name}", { name: jobName })));
    }
    if (!job.historyOnly && Number(counts.pending || 0) > 0) {
      actions.append(createButton(t("Cancel"), "cancel", "job", job.id, "danger-button", t("Cancel {name}", { name: jobName })));
    }
    if (!job.historyOnly && Number(counts.failed || 0) > 0) {
      actions.append(createButton(t("Retry failed"), "retry", "job", job.id, "quiet-button", t("Retry failed in {name}", { name: jobName })));
    }
    header.append(copy, pill, actions);
    card.append(header);
    const meta = document.createElement("div");
    meta.className = "job-meta";
    const count = document.createElement("span");
    count.className = "job-count";
    count.textContent = [
      t("{done} / {total} complete", {
        done: Number(counts.complete || 0).toLocaleString(),
        total: Number(counts.total || 0).toLocaleString()
      }),
      Number(counts.failed) ? t("{count} failed", { count: Number(counts.failed).toLocaleString() }) : "",
      Number(counts.cancelled) ? t("{count} cancelled", { count: Number(counts.cancelled).toLocaleString() }) : "",
      retrying ? waitingToRetry(retrying) : ""
    ].filter(Boolean).join(" · ");
    meta.append(count);
    const received = allTasks.reduce((sum, task) => sum + (Number(task.bytesReceived) || 0), 0);
    const totalBytes = allTasks.reduce((sum, task) => sum + (Number(task.totalBytes) ||
      (task.status === "complete" ? Number(task.bytesReceived) || 0 : 0)), 0);
    const totalKnown = allTasks.length > 0 && allTasks.every((task) => Number(task.totalBytes) > 0 ||
      task.status === "complete" && Number(task.bytesReceived) > 0);
    if (received || totalKnown && totalBytes) {
      const size = document.createElement("span");
      size.className = "job-size";
      size.textContent = totalKnown
        ? received < totalBytes ? `${formatBytes(received)} / ${formatBytes(totalBytes)}` : formatBytes(received)
        : t("{size} received", { size: formatBytes(received) });
      meta.append(size);
    }
    const dateValue = job.finishedAt || job.createdAt;
    const dateText = formatDate(dateValue);
    if (dateText) {
      const date = document.createElement("time");
      date.className = "job-time";
      date.dateTime = new Date(Number(dateValue)).toISOString();
      date.textContent = job.finishedAt ? t("Finished {date}", { date: dateText }) : t("Added {date}", { date: dateText });
      meta.append(date);
    }
    card.append(meta);
    if (Number(counts.pending || 0) > 0) {
      const progress = document.createElement("progress");
      progress.className = "job-progress";
      progress.max = Math.max(1, Number(counts.total) || 1);
      progress.value = Math.min(progress.max, Number(counts.complete || 0) + Number(counts.failed || 0) + Number(counts.cancelled || 0));
      progress.setAttribute("aria-label", t("{name}: finished files, including failed and cancelled files", { name: jobName }));
      card.append(progress);
    }

    if (job.historyOnly) {
      const note = document.createElement("p");
      note.className = "history-note";
      note.textContent = t("File details cleared");
      card.append(note);
      return card;
    }
    const expanded = expandedJobs.has(job.id);
    const expandedLimit = expandedJobs.get(job.id) || EXPANDED_TASK_PAGE;
    // Every file of the batch arrived: one line says so until it is opened.
    const collapsed = job.status === "complete" && tasks.length === allTasks.length &&
      tasks.length > COLLAPSE_COMPLETE_ABOVE;
    if (tasks.length !== (job.tasks || []).length) {
      const note = document.createElement("p");
      note.className = "history-note";
      const shown = tn(job.tasks.length, "{shown} of {count} files shown", "{shown} of {count} files shown", {
        shown: tasks.length.toLocaleString(),
        count: job.tasks.length.toLocaleString()
      });
      note.textContent = `${shown} · ${t("Batch actions affect all files.")}`;
      card.append(note);
    }
    const visible = expanded ? tasks.slice(0, expandedLimit) : collapsed ? [] : tasks.slice(0, INITIAL_TASK_LIMIT);
    if (visible.length) {
      const list = document.createElement("ol");
      list.className = "task-list";
      visible.forEach((task) => list.append(renderTask(task)));
      card.append(list);
    }
    if (collapsed || tasks.length > INITIAL_TASK_LIMIT) {
      const more = document.createElement("button");
      more.type = "button";
      more.className = "show-more-button";
      more.dataset.focusKey = `job:${job.id}:expand`;
      more.setAttribute("aria-expanded", String(expanded));
      // Opening shows the first page of files.
      const opening = Math.min(tasks.length, EXPANDED_TASK_PAGE);
      more.textContent = expanded
        ? collapsed ? t("Hide files") : t("Show fewer files")
        : collapsed
          ? tn(opening, "Show {count} file", "Show {count} files")
          : tn(opening - INITIAL_TASK_LIMIT, "Show {count} more files", "Show {count} more files");
      more.addEventListener("click", () => {
        if (expanded) {
          expandedJobs.delete(job.id);
        } else {
          expandedJobs.set(job.id, EXPANDED_TASK_PAGE);
        }
        render();
      });
      card.append(more);
    }
    if (expanded && tasks.length > expandedLimit) {
      const next = document.createElement("button");
      next.type = "button";
      next.className = "show-more-button";
      next.dataset.focusKey = `job:${job.id}:next`;
      next.textContent = tn(Math.min(EXPANDED_TASK_PAGE, tasks.length - expandedLimit),
        "Show {count} more files", "Show {count} more files");
      next.addEventListener("click", () => {
        expandedJobs.set(job.id, expandedLimit + EXPANDED_TASK_PAGE);
        render();
      });
      card.append(next);
    }
    return card;
  }

  // What a batch card is drawn from. The background page gives every batch
  // a revision that changes with its content; a snapshot without one is
  // compared in full.
  function jobCardSignature(job, tasks, filter, query) {
    const content = job.revision ? `r:${job.revision}` : JSON.stringify(job);
    // A retry countdown follows the clock: the seconds each row shows.
    const countdown = tasks.map((task) => Math.ceil(retryWaitMs(task) / 1000)).filter(Boolean).join(",");
    return [content, tasks.length, expandedJobs.get(job.id) || 0, filter, query, autoRetryLimit(), countdown].join("\n");
  }

  // Puts the cards on the page, drawing only those whose signature changed.
  function showCards(cards) {
    const list = elements["job-list"];
    const nextCards = new Map();
    const order = [];
    const replaced = [];
    for (const card of cards) {
      const previous = renderedCards.get(card.key);
      if (previous && previous.signature === card.signature) {
        nextCards.set(card.key, previous);
      } else {
        const element = card.render();
        nextCards.set(card.key, { signature: card.signature, element });
        if (previous) {
          replaced.push([previous.element, element]);
        }
      }
      order.push(card.key);
    }
    const sameOrder = renderedOrder && renderedOrder.length === order.length &&
      order.every((key, index) => renderedOrder[index] === key);
    if (sameOrder) {
      for (const [before, after] of replaced) {
        before.replaceWith(after);
      }
    } else {
      list.replaceChildren(...order.map((key) => nextCards.get(key).element));
    }
    renderedCards = nextCards;
    renderedOrder = order;
  }

  function fallbackFocusTarget() {
    return !elements["history-status"].hidden ? elements["status-filter"] :
      !elements["history-search"].hidden ? elements["search-input"] :
        !elements["refresh-button"].disabled ? elements["refresh-button"] : elements["main-content"];
  }

  function render() {
    const focused = document.activeElement;
    const focusedKey = focused && focused.dataset && focused.dataset.focusKey;
    const focusedScope = focused && focused.closest("[data-focus-scope]");
    const focusedJob = focused && focused.closest(".job-card");
    const data = snapshot || {};
    const summary = data.summary || {};
    const stats = data.stats || {};
    const lifetime = stats.lifetime || {};
    const today = stats.today || {};
    const completed = Number(lifetime.completed) || 0;
    const failed = Number(lifetime.failed) || 0;
    const cancelled = Number(lifetime.cancelled) || 0;
    const finished = completed + failed + cancelled;
    const todayCompleted = Number(today.completed) || 0;
    const todayFailed = Number(today.failed) || 0;
    const todayCancelled = Number(today.cancelled) || 0;
    const todayFinished = todayCompleted + todayFailed + todayCancelled;
    const queued = Number(summary.queued) || 0;
    const active = Number(summary.active) || 0;
    const paused = Number(summary.paused) || 0;
    // "retrying" is the part of the queued files that waits for an automatic retry.
    const retrying = Math.min(queued, Number(summary.retrying) || 0);
    const currentFailed = Number(summary.failed) || 0;
    const allJobs = Array.isArray(data.jobs) ? data.jobs : [];

    elements["completed-stat"].textContent = completed.toLocaleString();
    elements["completed-detail"].textContent = todayCompleted.toLocaleString();
    elements["failed-stat"].textContent = failed.toLocaleString();
    elements["failed-detail"].textContent = todayFailed.toLocaleString();
    elements["cancelled-stat"].textContent = cancelled.toLocaleString();
    elements["cancelled-detail"].textContent = todayCancelled.toLocaleString();
    elements["bytes-stat"].textContent = formatBytes(lifetime.bytes);
    elements["bytes-detail"].textContent = formatBytes(today.bytes);
    elements["success-stat"].textContent = finished ? `${Math.round((completed / finished) * 100)}%` : "—";
    elements["success-detail"].textContent = todayFinished ? `${Math.round((todayCompleted / todayFinished) * 100)}%` : "—";
    elements["statistics-panel"].hidden = !(finished || todayFinished || Number(lifetime.bytes) || Number(today.bytes));

    const activeJobs = allJobs.filter((job) => Number(job.counts && job.counts.pending) > 0);
    const queueTotal = activeJobs.reduce((sum, job) => sum + (Number(job.counts.total) || 0), 0);
    const queueFinished = activeJobs.reduce((sum, job) => sum + (Number(job.counts.complete) || 0) +
      (Number(job.counts.failed) || 0) + (Number(job.counts.cancelled) || 0), 0);
    elements["queue-section"].hidden = active + queued + paused === 0;
    elements["queue-progress"].max = Math.max(1, queueTotal);
    elements["queue-progress"].value = Math.min(elements["queue-progress"].max, queueFinished);
    const announcement = [
      active ? tn(active, "{count} downloading", "{count} downloading", { count: active.toLocaleString() }) : "",
      queued - retrying ? t("{count} queued", { count: (queued - retrying).toLocaleString() }) : "",
      retrying ? waitingToRetry(retrying) : "",
      paused ? t("{count} paused", { count: paused.toLocaleString() }) : ""
    ].filter(Boolean).join(" · ");
    if (elements["queue-description"].textContent !== announcement) {
      elements["queue-description"].textContent = announcement;
    }
    elements["dashboard-subtitle"].textContent = privateContext ? t("Private queue") : "";
    elements["dashboard-subtitle"].title = privateContext ? t("Private downloads are cleared when Firefox closes.") : "";
    elements["dashboard-subtitle"].hidden = !privateContext;

    elements["pause-all-button"].disabled = active + queued === 0;
    elements["pause-all-button"].hidden = active + queued === 0;
    elements["resume-all-button"].disabled = paused === 0;
    elements["resume-all-button"].hidden = paused === 0;
    elements["cancel-pending-button"].disabled = active + queued + paused === 0;
    elements["cancel-pending-button"].hidden = active + queued + paused === 0;
    elements["retry-failed-button"].disabled = currentFailed === 0;
    elements["retry-failed-button"].hidden = currentFailed === 0;
    const canClear = allJobs.some((job) => !job.historyOnly && job.status === "complete");
    elements["clear-completed-button"].disabled = !canClear;
    elements["clear-completed-button"].hidden = !canClear;
    // Only batches with nothing left to do can be cleared; anything queued,
    // running, paused or waiting to retry still counts as pending.
    const finishedStreams = streamJobs.filter((job) => streamJobStatus(job) !== "active");
    const canClearHistory = finishedStreams.length > 0 || allJobs.some((job) => job.historyOnly ||
      !(Number(job.counts && job.counts.pending) > 0));
    if (!canClearHistory) {
      confirmingClearHistory = false;
    }
    elements["clear-history-button"].disabled = !canClearHistory;
    elements["clear-history-button"].hidden = !canClearHistory || confirmingClearHistory;
    elements["clear-history-confirm"].hidden = !canClearHistory || !confirmingClearHistory;

    const filter = elements["status-filter"].value;
    const query = elements["search-input"].value.trim().toLocaleLowerCase();
    const fileCount = allJobs.reduce((sum, job) => sum + (Number(job.counts && job.counts.total) || 0), 0) +
      streamJobs.length;
    const statuses = new Set(streamJobs.map(streamJobStatus));
    for (const job of allJobs) {
      if (!(job.tasks || []).length) statuses.add(job.status);
      for (const task of job.tasks || []) {
        statuses.add(statusMatchesFilter(task.status, "active") ? "active" :
          statusMatchesFilter(task.status, "failed") ? "failed" : task.status);
      }
    }
    const batchCount = allJobs.length + streamJobs.length;
    elements["history-search"].hidden = !query && batchCount < 2 && fileCount < 8;
    elements["history-status"].hidden = filter === "all" && statuses.size < 2;
    elements["history-tools"].hidden = elements["history-search"].hidden && elements["history-status"].hidden &&
      elements["retry-failed-button"].hidden && elements["clear-completed-button"].hidden &&
      elements["clear-history-button"].hidden && elements["clear-history-confirm"].hidden;
    const jobs = allJobs.map((job) => {
      const matchesBatch = [job.label, job.folder, job.source].some((value) =>
        String(value || "").toLocaleLowerCase().includes(query));
      const tasks = (Array.isArray(job.tasks) ? job.tasks : []).filter((task) =>
        statusMatchesFilter(task.status, filter) &&
        (matchesBatch || String(task.filename || "").toLocaleLowerCase().includes(query)));
      return { job, tasks, matchesBatch };
    }).filter(({ job, tasks, matchesBatch }) => tasks.length ||
      (!(job.tasks || []).length && matchesBatch && statusMatchesFilter(job.status, filter)));
    jobs.sort((left, right) => Number(Number(right.job.counts && right.job.counts.pending) > 0) -
      Number(Number(left.job.counts && left.job.counts.pending) > 0));
    const cards = jobs.map(({ job, tasks }) => ({
      key: `job:${job.id}`,
      signature: jobCardSignature(job, tasks, filter, query),
      pending: Number(job.counts && job.counts.pending) > 0,
      time: Number(job.finishedAt || job.createdAt) || 0,
      render: () => renderJob(job, tasks)
    }));
    const streams = streamJobs.filter((job) =>
      statusMatchesFilter(streamJobStatus(job), filter) &&
      [job.title, job.filename, job.source, job.folder].some((value) =>
        String(value || "").toLocaleLowerCase().includes(query)));
    // Running videos lead the list. A finished one goes above the first
    // finished batch that is older, which leaves the batches in their order.
    for (const job of streams.slice().reverse()) {
      const pending = StreamJobs.isActive(job);
      const card = {
        key: `stream:${job.id}`,
        // A running video's progress follows the clock.
        signature: pending ? `${Date.now()}` : JSON.stringify(job),
        pending,
        time: job.finishedAt || job.createdAt,
        render: () => renderStreamJob(job)
      };
      if (card.pending) {
        cards.unshift(card);
        continue;
      }
      const index = cards.findIndex((other) => !other.pending && other.time <= card.time);
      cards.splice(index < 0 ? cards.length : index, 0, card);
    }
    showCards(cards);
    const fallback = fallbackFocusTarget();
    if (focusedScope) {
      const controls = Array.from(elements["job-list"].querySelectorAll("[data-focus-key], [data-focus-scope]"));
      const target = controls.find((element) => focusedKey && element.dataset.focusKey === focusedKey && !element.disabled) ||
        controls.find((element) => element.dataset.focusScope === focusedScope.dataset.focusScope) ||
        controls.find((element) => focusedJob && element.dataset.focusScope === focusedJob.dataset.focusScope) ||
        fallback;
      target.focus({ preventScroll: true });
    } else if (focused && (focused.hidden ||
      focused === elements["search-input"] && elements["history-search"].hidden ||
      focused === elements["status-filter"] && elements["history-status"].hidden)) {
      const nextQueueAction = ["pause-all-button", "resume-all-button", "cancel-pending-button"]
        .map((id) => elements[id]).find((button) => !button.hidden && !button.disabled);
      const queueControl = ["pause-all-button", "resume-all-button", "cancel-pending-button"]
        .some((id) => elements[id] === focused);
      (queueControl && nextQueueAction || fallback).focus({ preventScroll: true });
    }
    elements["history-empty"].hidden = cards.length > 0;
    elements["history-empty-title"].textContent = batchCount ? t("No matching downloads")
      : finished ? t("No recent downloads") : t("No downloads yet");
    elements["history-empty-detail"].textContent = batchCount
      ? t("Try another filename or clear the filters.")
      : t("Select files in Media to start downloading.");
    elements["history-empty-detail"].hidden = cards.length > 0;
    elements["reset-filters-button"].hidden = cards.length > 0 || !batchCount;

  }

  function schedulePoll() {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    // A hidden page refreshes once it is shown again.
    if (root.document && root.document.visibilityState === "hidden") {
      return;
    }
    const summary = snapshot && snapshot.summary || {};
    const active = Number(summary.active || 0) + Number(summary.queued || 0) + Number(summary.paused || 0) +
      streamJobs.filter((job) => streamJobStatus(job) === "active").length;
    pollTimer = setTimeout(refresh, active ? POLL_ACTIVE_MS : POLL_IDLE_MS);
  }

  // Asks for the queue. The background answers `unchanged` while the queue
  // is the revision this page shows, and leaves out the batches the page
  // already has (`same`), which are taken from the current snapshot.
  async function requestDashboard(reuse) {
    const held = new Map();
    for (const job of reuse && snapshot && Array.isArray(snapshot.jobs) ? snapshot.jobs : []) {
      if (job && !job.historyOnly && typeof job.revision === "string" && job.revision) {
        held.set(job.revision, job);
      }
    }
    const response = await browser.runtime.sendMessage({
      type: "GET_DOWNLOAD_DASHBOARD",
      incognito: privateContext,
      ...(reuse && snapshot && snapshotRevision ? { revision: snapshotRevision } : {}),
      ...(held.size ? { knownJobs: Array.from(held.keys()) } : {})
    });
    const jobs = response && response.ok && response.snapshot && Array.isArray(response.snapshot.jobs)
      ? response.snapshot.jobs : null;
    if (!jobs || !jobs.some((job) => job && job.same === true)) {
      return response;
    }
    if (jobs.some((job) => job && job.same === true && !held.has(job.revision))) {
      if (!reuse) {
        throw new Error(t("The download queue did not respond."));
      }
      // Nothing to take a batch from: ask for all of it.
      return requestDashboard(false);
    }
    return {
      ...response,
      snapshot: { ...response.snapshot, jobs: jobs.map((job) => job && job.same === true ? held.get(job.revision) : job) }
    };
  }

  // Only a manual refresh shows its busy state; background polls would
  // otherwise blink the button every second while downloads run.
  async function refresh(options) {
    if (refreshing) {
      return;
    }
    const manual = Boolean(options && options.manual);
    refreshing = true;
    if (manual) {
      elements["refresh-button"].disabled = true;
      elements["refresh-button"].setAttribute("aria-busy", "true");
    }
    try {
      const askedAt = actionRevision;
      const [response, nextStreamJobs] = await Promise.all([
        requestDashboard(true),
        loadStreamJobs()
      ]);
      if (askedAt !== actionRevision) {
        return;
      }
      const unchanged = Boolean(response && response.ok && response.unchanged === true && snapshot &&
        snapshotRevision && response.revision === snapshotRevision);
      if (!response || !response.ok || !response.snapshot && !unchanged) {
        throw new Error(response && response.error || t("The download queue did not respond."));
      }
      streamJobs = nextStreamJobs;
      const nextSnapshot = unchanged ? snapshot : response.snapshot;
      snapshotRevision = typeof response.revision === "string" ? response.revision : "";
      // Streaming videos are part of the signature; with a revision it no
      // longer reads the whole queue.
      const nextSignature = snapshotSignature(nextSnapshot);
      snapshot = nextSnapshot;
      // A poll takes back only its own error; what went wrong with an action
      // stays until the next one or a manual refresh.
      if (manual || errorSource === "refresh") {
        setError("");
      }
      // A retry countdown changes with the clock, not with the snapshot.
      if (
        nextSignature === null ||
        nextSignature !== renderedSnapshotSignature ||
        snapshotHasRetryCountdown(nextSnapshot)
      ) {
        renderedSnapshotSignature = nextSignature || "";
        render();
      }
    } catch (error) {
      setError(error && error.message ? error.message : String(error), "refresh");
      if (!snapshot) {
        elements["history-empty-title"].textContent = t("Downloads unavailable");
        elements["history-empty-detail"].textContent = t("Refresh to try again.");
        elements["history-empty-detail"].hidden = false;
      }
    } finally {
      refreshing = false;
      if (manual) {
        elements["refresh-button"].disabled = false;
        elements["refresh-button"].setAttribute("aria-busy", "false");
      }
      schedulePoll();
    }
  }

  async function performAction(action, targetType, id) {
    setError("");
    try {
      const response = await browser.runtime.sendMessage({
        type: "DOWNLOAD_QUEUE_ACTION",
        action,
        targetType,
        id: id || "",
        incognito: privateContext
      });
      if (!response || !response.ok) {
        throw new Error(response && response.error || t("Firefox could not update the queue."));
      }
      if (response.snapshot) {
        snapshot = response.snapshot;
        snapshotRevision = typeof response.revision === "string" ? response.revision : "";
        actionRevision += 1;
      }
      renderedSnapshotSignature = snapshotSignature(snapshot) || "";
      render();
      await refresh();
    } catch (error) {
      setError(error && error.message ? error.message : String(error));
    }
  }

  function setSettingsStatus(message) {
    elements["settings-status"].textContent = message || "";
  }

  function showDownloadSettings() {
    const loaded = Boolean(downloadSettings);
    for (const id of SETTING_CONTROL_IDS) {
      elements[id].disabled = !loaded;
    }
    if (!loaded) {
      return;
    }
    elements["concurrency-select"].value = String(downloadSettings.concurrency);
    elements["conflict-select"].value = String(downloadSettings.conflictAction);
    elements["auto-retry-checkbox"].checked = downloadSettings.autoRetry === true;
    elements["notify-checkbox"].checked = downloadSettings.notifyOnComplete === true;
    if (!browser.notifications || typeof browser.notifications.create !== "function") {
      elements["notify-checkbox"].disabled = true;
      elements["notify-checkbox"].title = t("Notifications are not available in this Firefox.");
    }
  }

  async function exchangeDownloadSettings(message, failure) {
    const response = await browser.runtime.sendMessage({ type: "DOWNLOAD_SETTINGS", ...message });
    if (!response || !response.ok || !response.settings) {
      throw new Error(response && response.error || failure);
    }
    downloadSettings = response.settings;
  }

  async function loadDownloadSettings() {
    try {
      await exchangeDownloadSettings({ action: "get" }, t("The download settings did not load."));
      setSettingsStatus("");
    } catch (error) {
      setSettingsStatus(t("Settings unavailable: {error}", { error: errorText(error) }));
    }
    showDownloadSettings();
  }

  async function saveDownloadSetting(key, value) {
    setSettingsStatus("");
    try {
      await exchangeDownloadSettings(
        { action: "set", settings: { [key]: value } },
        t("Firefox could not save this setting.")
      );
      setSettingsStatus(t("Saved."));
    } catch (error) {
      setSettingsStatus(t("Not saved: {error}", { error: errorText(error) }));
    }
    // Shows the stored values again, which also undoes a rejected change.
    showDownloadSettings();
  }

  function toggleSettingsPanel() {
    const open = elements["settings-panel"].hidden;
    elements["settings-panel"].hidden = !open;
    elements["settings-button"].setAttribute("aria-expanded", String(open));
    if (open) {
      loadDownloadSettings();
    }
  }

  function setClearHistoryConfirmation(confirming) {
    confirmingClearHistory = confirming;
    render();
    const target = confirming ? elements["clear-history-cancel-button"] :
      !elements["clear-history-button"].hidden ? elements["clear-history-button"] : fallbackFocusTarget();
    target.focus({ preventScroll: true });
  }

  function wireEvents() {
    elements["refresh-button"].addEventListener("click", () => refresh({ manual: true }));
    elements["settings-button"].addEventListener("click", toggleSettingsPanel);
    elements["concurrency-select"].addEventListener("change", () =>
      saveDownloadSetting("concurrency", Number(elements["concurrency-select"].value)));
    elements["conflict-select"].addEventListener("change", () =>
      saveDownloadSetting("conflictAction", String(elements["conflict-select"].value)));
    elements["auto-retry-checkbox"].addEventListener("change", () =>
      saveDownloadSetting("autoRetry", elements["auto-retry-checkbox"].checked === true));
    elements["notify-checkbox"].addEventListener("change", () =>
      saveDownloadSetting("notifyOnComplete", elements["notify-checkbox"].checked === true));
    elements["clear-history-button"].addEventListener("click", () => setClearHistoryConfirmation(true));
    elements["clear-history-cancel-button"].addEventListener("click", () => setClearHistoryConfirmation(false));
    elements["clear-history-confirm"].addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        setClearHistoryConfirmation(false);
      }
    });
    elements["clear-history-confirm-button"].addEventListener("click", async () => {
      confirmingClearHistory = false;
      if (StreamJobs) {
        await Promise.resolve(browser.runtime.sendMessage({
          type: StreamJobs.MESSAGE,
          action: "clear",
          incognito: privateContext
        })).catch(() => undefined);
      }
      await performAction("clear_history", "all", "");
      setClearHistoryConfirmation(false);
    });
    if (root.document && typeof root.document.addEventListener === "function") {
      root.document.addEventListener("visibilitychange", () => {
        if (root.document.visibilityState !== "hidden" && pollTimer === null && !refreshing) refresh();
      });
    }
    const canOpenFolder = browser.downloads && typeof browser.downloads.showDefaultFolder === "function";
    elements["open-folder-button"].disabled = !canOpenFolder;
    elements["open-folder-button"].hidden = !canOpenFolder;
    if (!canOpenFolder) {
      elements["open-folder-button"].title = t("Firefox cannot open the Downloads folder in this environment.");
    }
    elements["open-folder-button"].addEventListener("click", () => performDownloadsAction(
      "showDefaultFolder",
      [],
      t("Firefox cannot open the Downloads folder.")
    ));
    elements["reset-filters-button"].addEventListener("click", () => {
      if (searchTimer !== null) {
        clearTimeout(searchTimer);
        searchTimer = null;
      }
      elements["search-input"].value = "";
      elements["status-filter"].value = "all";
      render();
      const target = !elements["history-search"].hidden ? elements["search-input"] :
        !elements["history-status"].hidden ? elements["status-filter"] : elements["refresh-button"];
      target.focus({ preventScroll: true });
    });
    elements["status-filter"].addEventListener("change", render);
    elements["search-input"].addEventListener("input", () => {
      if (searchTimer !== null) {
        clearTimeout(searchTimer);
      }
      searchTimer = setTimeout(() => {
        searchTimer = null;
        render();
      }, SEARCH_DELAY_MS);
    });
    // Enter or leaving the box shows the result at once.
    elements["search-input"].addEventListener("change", () => {
      if (searchTimer !== null) {
        clearTimeout(searchTimer);
        searchTimer = null;
        render();
      }
    });
    elements["pause-all-button"].addEventListener("click", () => performAction("pause", "all", ""));
    elements["resume-all-button"].addEventListener("click", () => performAction("resume", "all", ""));
    elements["cancel-pending-button"].addEventListener("click", () => performAction("cancel", "all", ""));
    elements["retry-failed-button"].addEventListener("click", () => performAction("retry", "all", ""));
    elements["clear-completed-button"].addEventListener("click", () => performAction("clear_completed", "all", ""));
    root.addEventListener("beforeunload", () => {
      if (pollTimer !== null) {
        clearTimeout(pollTimer);
      }
    }, { once: true });
  }

  document.addEventListener("DOMContentLoaded", async () => {
    cacheElements();
    privateContext = await resolveIncognitoContext();
    wireEvents();
    await refresh();
  }, { once: true });
})(globalThis);
