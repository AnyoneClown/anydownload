(function initializeDownloadHistory(root) {
  "use strict";

  const { t, tn, localize } = globalThis.AnyDownloadI18n;
  const POLL_ACTIVE_MS = 1000;
  const POLL_IDLE_MS = 4000;
  const INITIAL_TASK_LIMIT = 12;
  const DEFAULT_AUTO_RETRY_LIMIT = 2;
  const MAX_RETRY_COUNTDOWN_MS = 60000;
  const SETTING_CONTROL_IDS = Object.freeze([
    "concurrency-select",
    "conflict-select",
    "auto-retry-checkbox",
    "notify-checkbox"
  ]);
  const elements = {};
  const expandedJobs = new Set();
  let snapshot = null;
  let renderedSnapshotSignature = "";
  let pollTimer = null;
  let refreshing = false;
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
  function setError(message) {
    message = localize(message);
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
      return JSON.stringify(value);
    } catch (_error) {
      return null;
    }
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
      show.addEventListener("click", () => performDownloadsAction(
        "show",
        [task.downloadId],
        t("Firefox cannot reveal this downloaded file.")
      ));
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
    const visible = expanded ? tasks : tasks.slice(0, INITIAL_TASK_LIMIT);
    const list = document.createElement("ol");
    list.className = "task-list";
    visible.forEach((task) => list.append(renderTask(task)));
    card.append(list);
    if (tasks.length > INITIAL_TASK_LIMIT) {
      const more = document.createElement("button");
      more.type = "button";
      more.className = "show-more-button";
      more.dataset.focusKey = `job:${job.id}:expand`;
      more.setAttribute("aria-expanded", String(expanded));
      more.textContent = expanded
        ? t("Show fewer files")
        : tn(tasks.length - INITIAL_TASK_LIMIT, "Show {count} more files", "Show {count} more files");
      more.addEventListener("click", () => {
        if (expanded) {
          expandedJobs.delete(job.id);
        } else {
          expandedJobs.add(job.id);
        }
        render();
      });
      card.append(more);
    }
    return card;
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
    const canClearHistory = allJobs.some((job) => job.historyOnly ||
      !(Number(job.counts && job.counts.pending) > 0));
    if (!canClearHistory) {
      confirmingClearHistory = false;
    }
    elements["clear-history-button"].disabled = !canClearHistory;
    elements["clear-history-button"].hidden = !canClearHistory || confirmingClearHistory;
    elements["clear-history-confirm"].hidden = !canClearHistory || !confirmingClearHistory;

    const filter = elements["status-filter"].value;
    const query = elements["search-input"].value.trim().toLocaleLowerCase();
    const fileCount = allJobs.reduce((sum, job) => sum + (Number(job.counts && job.counts.total) || 0), 0);
    const statuses = new Set();
    for (const job of allJobs) {
      if (!(job.tasks || []).length) statuses.add(job.status);
      for (const task of job.tasks || []) {
        statuses.add(statusMatchesFilter(task.status, "active") ? "active" :
          statusMatchesFilter(task.status, "failed") ? "failed" : task.status);
      }
    }
    elements["history-search"].hidden = !query && allJobs.length < 2 && fileCount < 8;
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
    elements["job-list"].replaceChildren(...jobs.map(({ job, tasks }) => renderJob(job, tasks)));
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
    elements["history-empty"].hidden = jobs.length > 0;
    elements["history-empty-title"].textContent = allJobs.length ? t("No matching downloads")
      : finished ? t("No recent downloads") : t("No downloads yet");
    elements["history-empty-detail"].textContent = allJobs.length
      ? t("Try another filename or clear the filters.")
      : t("Select files in Media to start downloading.");
    elements["history-empty-detail"].hidden = jobs.length > 0;
    elements["reset-filters-button"].hidden = jobs.length > 0 || !allJobs.length;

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
    const active = Number(summary.active || 0) + Number(summary.queued || 0) + Number(summary.paused || 0);
    pollTimer = setTimeout(refresh, active ? POLL_ACTIVE_MS : POLL_IDLE_MS);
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
      const response = await browser.runtime.sendMessage({
        type: "GET_DOWNLOAD_DASHBOARD",
        incognito: privateContext
      });
      if (!response || !response.ok || !response.snapshot) {
        throw new Error(response && response.error || t("The download queue did not respond."));
      }
      const nextSnapshot = response.snapshot;
      const nextSignature = snapshotSignature(nextSnapshot);
      snapshot = nextSnapshot;
      setError("");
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
      setError(error && error.message ? error.message : String(error));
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
      snapshot = response.snapshot || snapshot;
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
      elements["search-input"].value = "";
      elements["status-filter"].value = "all";
      render();
      const target = !elements["history-search"].hidden ? elements["search-input"] :
        !elements["history-status"].hidden ? elements["status-filter"] : elements["refresh-button"];
      target.focus({ preventScroll: true });
    });
    elements["status-filter"].addEventListener("change", render);
    elements["search-input"].addEventListener("input", render);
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
