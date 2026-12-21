(function attachTrackingDashboard(root, factory) {
  "use strict";

  const api = factory();
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
    return;
  }
  api.initialize(root);
})(typeof globalThis === "object" ? globalThis : this, function createTrackingDashboard() {
  "use strict";

  const { t, tn, localize } = globalThis.AnyDownloadI18n;

  function count(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
  }

  function summarizeTrackers(trackers, reviews) {
    const values = Array.isArray(trackers) ? trackers : [];
    const summary = values.reduce((result, tracker) => {
      result.total += 1;
      result.active += tracker && tracker.enabled ? 1 : 0;
      result.paused += tracker && !tracker.enabled ? 1 : 0;
      result.issues += tracker && tracker.lastError ? 1 : 0;
      result.queued += count(tracker && tracker.lastQueued);
      result.reviewed += count(tracker && tracker.lastReviewed);
      result.discovered += count(tracker && tracker.lastDiscovered);
      return result;
    }, { total: 0, active: 0, paused: 0, issues: 0, queued: 0, reviewed: 0, discovered: 0, pending: 0 });
    summary.pending = Array.isArray(reviews) ? reviews.length : 0;
    return summary;
  }

  function trackerStatus(tracker) {
    if (tracker && tracker.lastError) {
      return "issue";
    }
    return tracker && tracker.enabled ? "active" : "paused";
  }

  function trackerMatchesFilter(tracker, filter) {
    if (filter === "active") {
      return Boolean(tracker && tracker.enabled);
    }
    if (filter === "paused") {
      return Boolean(tracker && !tracker.enabled);
    }
    if (filter === "issues") {
      return Boolean(tracker && tracker.lastError);
    }
    return true;
  }

  function trackerMatchesSearch(tracker, query) {
    const needle = String(query || "").trim().toLocaleLowerCase();
    if (!needle) {
      return true;
    }
    return [
      tracker && tracker.pageTitle,
      tracker && tracker.url,
      tracker && tracker.folder,
      tracker && tracker.action,
      describeAction(tracker),
      tracker && tracker.query,
      tracker && tracker.matching && tracker.matching.includeText,
      tracker && tracker.matching && tracker.matching.excludeText,
      tracker && tracker.matching && tracker.matching.includePatterns && tracker.matching.includePatterns.join(" "),
      tracker && tracker.matching && tracker.matching.excludePatterns && tracker.matching.excludePatterns.join(" "),
      tracker && tracker.filters && tracker.filters.mediaType,
      tracker && tracker.filters && tracker.filters.format,
      tracker && tracker.lastError,
      // The error is shown translated, so the visible wording must match too.
      localize(tracker && tracker.lastError)
    ].some((value) => String(value || "").toLocaleLowerCase().includes(needle));
  }

  function intervalLabel(value) {
    const minutes = count(value);
    if (minutes % 1440 === 0 && minutes >= 1440) {
      return tn(minutes / 1440, "Every {count} day", "Every {count} days");
    }
    if (minutes % 60 === 0 && minutes >= 60) {
      return tn(minutes / 60, "Every {count} hour", "Every {count} hours");
    }
    return tn(minutes || 15, "Every {count} minutes", "Every {count} minutes");
  }

  function orientationLabel(orientation) {
    switch (orientation) {
      case "landscape": return t("Landscape");
      case "portrait": return t("Portrait");
      case "square": return t("Square");
      default: return orientation[0].toUpperCase() + orientation.slice(1);
    }
  }

  function describeFilters(tracker) {
    const filters = tracker && tracker.filters || {};
    const parts = [];
    if (filters.mediaType === "image") {
      parts.push(t("Images"));
    } else if (filters.mediaType === "video") {
      parts.push(t("Videos"));
    } else {
      parts.push(t("Images & videos"));
    }
    if (filters.photosOnly) {
      parts.push(t("Photos only"));
    }
    if (filters.format && filters.format !== "any") {
      parts.push(String(filters.format).toUpperCase());
    }
    if (filters.minWidth || filters.minHeight) {
      parts.push(t("At least {width} × {height} px", { width: count(filters.minWidth), height: count(filters.minHeight) }));
    }
    if (filters.orientation && filters.orientation !== "any") {
      parts.push(orientationLabel(filters.orientation));
    }
    if (tracker && tracker.query) {
      parts.push(t("Search: “{query}”", { query: tracker.query }));
    }
    return parts.join(" · ");
  }

  function describeMatching(tracker) {
    const matching = tracker && tracker.matching || {};
    const parts = [describeFilters(tracker)];
    if (matching.excludeText) {
      parts.push(t("Excludes “{text}”", { text: matching.excludeText }));
    }
    const includeCount = Array.isArray(matching.includePatterns) ? matching.includePatterns.length : 0;
    const excludeCount = Array.isArray(matching.excludePatterns) ? matching.excludePatterns.length : 0;
    if (includeCount) {
      parts.push(tn(includeCount, "{count} include pattern", "{count} include patterns"));
    }
    if (excludeCount) {
      parts.push(tn(excludeCount, "{count} exclude pattern", "{count} exclude patterns"));
    }
    const maximum = count(matching.maxDownloadsPerRun);
    if (maximum) {
      parts.push(t("Max {count}/check", { count: maximum }));
    }
    return parts.filter(Boolean).join(" · ");
  }

  function describeAction(tracker) {
    const action = tracker && tracker.action;
    if (action === "review") {
      return t("Add to review");
    }
    if (action === "notify") {
      return t("Notify only");
    }
    return t("Download automatically");
  }

  function pageLimit(value) {
    return tn(count(value) || 3, "up to {count} pages", "up to {count} pages");
  }

  function pageCount(value) {
    return tn(count(value), "{count} page", "{count} pages");
  }

  function matchedCount(value) {
    return tn(count(value), "{count} matched", "{count} matched");
  }

  // Why a check ran, as recorded by the background.
  function reasonLabel(reason) {
    switch (reason || "alarm") {
      case "alarm": return t("alarm");
      case "manual": return t("manual");
      case "save": return t("save");
      case "permission": return t("permission");
      default: return reason;
    }
  }

  function describePagination(tracker) {
    const pagination = tracker && tracker.pagination || {};
    if (pagination.mode === "next-link") {
      return `${t("Static Next link")} · ${pageLimit(pagination.maxPages)}`;
    }
    if (pagination.mode === "url-template") {
      return `${t("URL template")} · ${pageLimit(pagination.maxPages)}`;
    }
    return t("First page only");
  }

  function formatDuration(value) {
    const milliseconds = count(value);
    if (!milliseconds) {
      return t("<1s");
    }
    if (milliseconds < 1000) {
      return t("{milliseconds}ms", { milliseconds });
    }
    if (milliseconds < 60000) {
      return t("{seconds}s", { seconds: (milliseconds / 1000).toFixed(milliseconds < 10000 ? 1 : 0) });
    }
    const minutes = Math.floor(milliseconds / 60000);
    const seconds = Math.floor(milliseconds % 60000 / 1000);
    return t("{minutes}m {seconds}s", { minutes, seconds });
  }

  function activityStatusLabel(status) {
    if (status === "baseline") {
      return t("Baseline");
    }
    if (status === "partial") {
      return t("Partial");
    }
    if (status === "error") {
      return t("Failed");
    }
    if (status === "skipped") {
      return t("Skipped");
    }
    return t("Success");
  }

  function actionLabel(tracker) {
    return tracker && tracker.action === "review" ? t("Review")
      : tracker && tracker.action === "notify" ? t("Notify") : t("Download");
  }

  function trackerDomain(value) {
    try {
      return new URL(value).host;
    } catch (_error) {
      return String(value || "");
    }
  }

  function nextCheckAt(tracker) {
    return tracker && tracker.enabled
      ? Math.max(count(tracker.nextRunAt), count(tracker.backoffUntil)) : 0;
  }

  function latestActivity(tracker) {
    const activity = tracker && tracker.activity;
    return Array.isArray(activity) && activity.length ? activity[activity.length - 1] : null;
  }

  function activityOutcome(record) {
    if (count(record.reviewed)) return t("{count} added to review", { count: count(record.reviewed).toLocaleString() });
    if (count(record.queued)) return t("{count} queued", { count: count(record.queued).toLocaleString() });
    if (count(record.discovered)) {
      return tn(count(record.discovered), "{count} new", "{count} new", { count: count(record.discovered).toLocaleString() });
    }
    return "";
  }

  function describeLastResult(tracker) {
    const record = latestActivity(tracker);
    const partial = record && record.status === "partial";
    if (tracker && tracker.lastError && !partial || record && record.status === "error") return t("Failed");
    if (record && record.status === "baseline") {
      return t("Baseline recorded · no action");
    }
    if (record && record.status === "skipped") return localize(record.message) || t("Skipped");
    if (!record && !(tracker && tracker.lastSuccessAt)) return "";
    const outcome = activityOutcome(record || {
      reviewed: tracker.lastReviewed, queued: tracker.lastQueued, discovered: tracker.lastDiscovered
    });
    return partial ? `${t("Partial")}${outcome ? ` · ${outcome}` : ""}` : outcome || t("No new media");
  }

  function formatDate(value) {
    const date = new Date(Number(value));
    if (!Number.isFinite(date.getTime()) || Number(value) <= 0) {
      return t("Not checked yet");
    }
    return date.toLocaleString(undefined, {
      dateStyle: "medium",
      timeStyle: "short"
    });
  }

  function initialize(root) {
    const browser = root.browser;
    const document = root.document;
    const elements = {};
    const busyIds = new Set();
    const reviewBusyIds = new Set();
    const selectedReviewIds = new Set();
    let trackers = [];
    let reviews = [];
    let refreshing = false;
    let loaded = false;
    let refreshPending = false;
    let globalBusy = false;
    let privateContext = false;
    let contextReady = false;
    let reviewResult = "";
    // The review cards on the page by item, with what each was drawn from; only
    // a card whose content changed is drawn again, so its preview stays loaded.
    let reviewCards = new Map();
    let reviewFilterOptions = "";
    let searchTimer = null;
    // Typing in the search box redraws the list once the typing pauses.
    const SEARCH_DELAY_MS = 200;
    const setTimer = typeof root.setTimeout === "function" ? root.setTimeout.bind(root) : setTimeout;
    const clearTimer = typeof root.clearTimeout === "function" ? root.clearTimeout.bind(root) : clearTimeout;
    const expandedActivity = new Set();
    const expandedDetails = new Set();

    function cacheElements() {
      for (const id of [
        "tracker-heading", "tracker-summary", "tracker-tools", "tracker-list",
        "dismiss-selected-button", "download-selected-button",
        "empty-detail", "empty-state", "empty-title", "error-banner",
        "empty-actions", "empty-setup", "create-tracker-button", "reset-filters-button",
        "retry-trackers-button", "open-regular-window-button", "header-create-tracker-button",
        "pause-all-button", "refresh-button", "resume-all-button",
        "review-count", "review-empty", "review-heading", "review-section", "review-link",
        "review-list", "review-select-all", "review-status", "review-tools",
        "review-tracker-filter", "search-input", "status-filter"
      ]) {
        elements[id] = document.getElementById(id);
      }
    }

    // Shows an error. Text from Firefox or the background arrives in English.
    function setError(message) {
      message = localize(message);
      elements["error-banner"].textContent = message || "";
      elements["error-banner"].hidden = !message;
    }

    async function createTracker() {
      if (!contextReady || privateContext) return;
      const buttons = [elements["create-tracker-button"], elements["header-create-tracker-button"]];
      for (const button of buttons) button.disabled = true;
      setError("");
      try {
        if (root.frameElement && typeof root.parent?.AnyDownloadWorkspace?.createTracker === "function") {
          await root.parent.AnyDownloadWorkspace.createTracker();
          return;
        }
        const url = new URL(browser.runtime.getURL("popup/popup.html"));
        url.searchParams.set("createTracker", "1");
        const source = new URL(root.location && root.location.href || url.href).searchParams.get("sourceTabId");
        if (/^\d+$/.test(source || "") && Number.isSafeInteger(Number(source))) url.searchParams.set("sourceTabId", source);
        await browser.tabs.create({ active: true, url: url.href });
      } catch (_error) {
        setError(t("Could not open tracker setup. Try Add tracker again."));
      } finally {
        for (const button of buttons) button.disabled = false;
      }
    }

    async function openRegularWindow() {
      if (!contextReady || !privateContext || typeof browser.windows?.create !== "function") return;
      elements["open-regular-window-button"].disabled = true;
      try {
        await browser.windows.create({ incognito: false, url: browser.runtime.getURL("tracking/tracking.html") });
      } catch (_error) {
        setError(t("Could not open a regular window. Open AnyDownload from a regular Firefox window."));
      } finally {
        elements["open-regular-window-button"].disabled = false;
      }
    }

    async function resolveIncognitoContext() {
      const lookups = [
        browser.tabs && typeof browser.tabs.getCurrent === "function"
          ? () => browser.tabs.getCurrent()
          : null,
        browser.windows && typeof browser.windows.getCurrent === "function"
          ? () => browser.windows.getCurrent()
          : null
      ];
      for (const lookup of lookups) {
        if (!lookup) {
          continue;
        }
        try {
          const context = await lookup();
          if (context && typeof context.incognito === "boolean") {
            return context.incognito;
          }
        } catch (_error) {
          // The next context API or the extension-level fallback may still work.
        }
      }
      return Boolean(browser.extension && browser.extension.inIncognitoContext);
    }

    function createButton(label, className, listener) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = className || "tracker-button";
      button.textContent = label;
      button.addEventListener("click", listener);
      return button;
    }

    function createDetail(label, value, title) {
      const block = document.createElement("div");
      block.className = "detail-block";
      const caption = document.createElement("span");
      caption.textContent = label;
      const content = document.createElement("strong");
      content.textContent = value;
      content.title = title || value;
      block.append(caption, content);
      return block;
    }

    async function openTrackedPage(tracker) {
      try {
        await browser.tabs.create({ active: true, url: tracker.url });
      } catch (error) {
        setError(t("Firefox could not open the tracked page. ({error})", { error: localize(String(error.message || error)) }));
      }
    }

    async function editTracker(tracker) {
      if (privateContext) return;
      try {
        if (root.frameElement && typeof root.parent?.AnyDownloadWorkspace?.editTracker === "function") {
          await root.parent.AnyDownloadWorkspace.editTracker(tracker.id);
          return;
        }
        await browser.tabs.create({
          active: true,
          url: `${browser.runtime.getURL("popup/popup.html")}?editTrackerId=${encodeURIComponent(tracker.id)}`
        });
      } catch (error) {
        setError(t("Firefox could not open the tracker editor. ({error})", { error: localize(String(error.message || error)) }));
      }
    }

    function mergeTracker(updated) {
      if (!updated || !updated.id) {
        return;
      }
      const index = trackers.findIndex((tracker) => tracker.id === updated.id);
      if (index >= 0) {
        trackers[index] = updated;
      } else {
        trackers.push(updated);
      }
    }

    async function performTrackerAction(type, tracker, extra) {
      if (!tracker || busyIds.has(tracker.id) || globalBusy) {
        return;
      }
      if (type === "DELETE_TRACKER" && !root.confirm(t("Remove this background tracker? Its pending review items will be removed; download history will be kept."))) {
        return;
      }
      busyIds.add(tracker.id);
      setError("");
      render();
      try {
        const response = await browser.runtime.sendMessage({ type, id: tracker.id, ...(extra || {}) });
        if (!response || !response.ok) {
          throw new Error(response && response.error || t("Firefox could not update this tracker."));
        }
        if (type === "DELETE_TRACKER") {
          trackers = trackers.filter((item) => item.id !== tracker.id);
          reviews = reviews.filter((item) => item.trackerId !== tracker.id);
          expandedActivity.delete(tracker.id);
          expandedDetails.delete(tracker.id);
        } else {
          mergeTracker(response.tracker);
        }
      } catch (error) {
        setError(error && error.message ? error.message : String(error));
      } finally {
        busyIds.delete(tracker.id);
        render();
      }
    }

    function renderTracker(tracker) {
      const card = document.createElement("article");
      const status = trackerStatus(tracker);
      const busy = busyIds.has(tracker.id);
      card.className = `tracker-item${tracker.lastError ? " has-error" : ""}`;
      card.id = `tracker-${tracker.id}`;
      card.tabIndex = -1;
      card.setAttribute("aria-busy", String(busy));

      const header = document.createElement("div");
      header.className = "tracker-header";
      const copy = document.createElement("div");
      copy.className = "tracker-copy";
      const openButton = createButton(tracker.pageTitle || trackerDomain(tracker.url) || t("Tracked page"), "tracker-title", () => openTrackedPage(tracker));
      openButton.id = `${card.id}-open`;
      openButton.title = tracker.url ? t("Open {url}", { url: tracker.url }) : t("Open tracked page");
      const domain = document.createElement("span");
      domain.className = "tracker-domain";
      domain.textContent = trackerDomain(tracker.url);
      copy.append(openButton, domain);
      const pill = document.createElement("span");
      pill.className = `status-pill ${status}`;
      pill.textContent = tracker.enabled ? status === "issue" ? t("Needs attention") : t("Active")
        : tracker.autoPausedReason
          ? tracker.lastError ? t("Automatically paused · issue") : t("Automatically paused")
          : tracker.lastError ? t("Paused · issue") : t("Paused");

      const actions = document.createElement("div");
      actions.className = "tracker-actions";
      const runButton = createButton(busy ? t("Checking…") : t("Run now"), "tracker-button", () =>
        performTrackerAction("RUN_TRACKER", tracker)
      );
      const toggleButton = createButton(tracker.enabled ? t("Pause") : t("Resume"), "tracker-button", () =>
        performTrackerAction("SET_TRACKER_ENABLED", tracker, { enabled: !tracker.enabled })
      );
      const expanded = expandedDetails.has(tracker.id);
      const detailsButton = createButton(t("Details"), "tracker-button details-button", () => {
        if (expandedDetails.has(tracker.id)) expandedDetails.delete(tracker.id);
        else expandedDetails.add(tracker.id);
        render();
      });
      for (const [action, button] of Object.entries({ run: runButton, toggle: toggleButton, "details-toggle": detailsButton })) {
        button.id = `${card.id}-${action}`;
      }
      detailsButton.setAttribute("aria-expanded", String(expanded));
      detailsButton.setAttribute("aria-controls", `${card.id}-details`);
      for (const button of [openButton, runButton, toggleButton]) button.disabled = busy || globalBusy;
      actions.append(runButton, toggleButton, detailsButton);
      header.append(copy, pill, actions);

      const facts = document.createElement("div");
      facts.className = "tracker-facts";
      const next = nextCheckAt(tracker);
      const nextText = !tracker.enabled ? t("Paused") : busy ? t("Checking…")
        : next ? next <= Date.now() ? t("Due") : formatDate(next) : t("Not scheduled");
      const nextFact = createDetail(t("Next check"), nextText);
      nextFact.className = "tracker-fact";
      nextFact.id = `${card.id}-next-check`;
      if (next) nextFact.title = formatDate(next);
      const record = latestActivity(tracker);
      const completedAt = record && (record.finishedAt || record.startedAt) || (!tracker.lastError && tracker.lastSuccessAt);
      const lastFact = createDetail(t("Last check"), completedAt ? formatDate(completedAt) : tracker.lastError ? "—" : t("Not checked"));
      lastFact.className = "tracker-fact";
      lastFact.id = `${card.id}-last-check`;
      const resultText = describeLastResult(tracker);
      if (resultText && !tracker.lastError) {
        const result = document.createElement("small");
        result.className = `tracker-result${tracker.lastError ? " error" : ""}`;
        result.textContent = resultText;
        lastFact.append(result);
      }
      const actionFact = createDetail(t("Action"), actionLabel(tracker));
      actionFact.className = "tracker-fact";
      facts.append(nextFact, lastFact, actionFact);
      card.append(header, facts);
      if (tracker.lastError) {
        const error = document.createElement("p");
        error.className = "tracker-error";
        // A partial check that still did something leads with that outcome.
        const partialOutcome = record && record.status === "partial" && activityOutcome(record);
        error.textContent = `${partialOutcome ? `${resultText} · ` : ""}${localize(tracker.lastError)}`;
        card.append(error);
      }

      const panel = document.createElement("div");
      panel.className = "tracker-details-panel";
      panel.id = `${card.id}-details`;
      panel.hidden = !expanded;
      const details = document.createElement("div");
      details.className = "tracker-details";
      details.append(
        createDetail(t("Page"), tracker.url || ""),
        createDetail(t("Schedule"), intervalLabel(tracker.intervalMinutes)),
        createDetail(t("Folder"), t("Downloads/{folder}", { folder: tracker.folder || "" })),
        createDetail(t("Matching"), describeMatching(tracker)),
        createDetail(t("Pagination"), describePagination(tracker))
      );
      if (tracker.autoPausedReason) details.append(createDetail(t("Pause reason"), localize(tracker.autoPausedReason)));
      if (count(tracker.consecutiveErrors)) details.append(createDetail(t("Consecutive errors"), count(tracker.consecutiveErrors).toLocaleString()));
      if (record) {
        details.append(createDetail(t("Last check"),
          [matchedCount(record.found), pageCount(record.pagesChecked), formatDuration(record.durationMs)].join(" · ")));
        if (record.message) details.append(createDetail(t("Last result"), localize(record.message)));
      }
      const detailActions = document.createElement("div");
      detailActions.className = "detail-actions";
      const editButton = createButton(t("Edit tracker"), "tracker-button", () => editTracker(tracker));
      const removeButton = createButton(t("Remove"), "tracker-button danger-button", () =>
        performTrackerAction("DELETE_TRACKER", tracker)
      );
      editButton.id = `${card.id}-edit`;
      removeButton.id = `${card.id}-remove`;
      editButton.disabled = busy || globalBusy;
      removeButton.disabled = busy || globalBusy;
      detailActions.append(editButton);
      const activity = Array.isArray(tracker.activity) ? tracker.activity : [];
      if (activity.length) {
        const historyButton = createButton(t("Activity ({count})", { count: activity.length }), "tracker-button activity-button", () => {
          if (expandedActivity.has(tracker.id)) expandedActivity.delete(tracker.id);
          else expandedActivity.add(tracker.id);
          render();
        });
        historyButton.id = `${card.id}-activity`;
        historyButton.setAttribute("aria-expanded", String(expandedActivity.has(tracker.id)));
        historyButton.setAttribute("aria-controls", `${card.id}-activity-list`);
        detailActions.append(historyButton);
      }
      detailActions.append(removeButton);
      panel.append(details, detailActions);
      if (expandedActivity.has(tracker.id) && activity.length) {
        const history = document.createElement("ol");
        history.id = `${card.id}-activity-list`;
        history.className = "activity-list";
        for (const record of activity.slice().reverse()) {
          const row = document.createElement("li");
          row.className = `activity-row ${record.status || "error"}`;
          const heading = document.createElement("div");
          heading.className = "activity-heading";
          const activityPill = document.createElement("span");
          activityPill.className = `activity-status ${record.status || "error"}`;
          activityPill.textContent = activityStatusLabel(record.status);
          const date = document.createElement("time");
          date.dateTime = new Date(Number(record.finishedAt || record.startedAt) || 0).toISOString();
          date.textContent = formatDate(record.finishedAt || record.startedAt);
          heading.append(activityPill, date);
          const metrics = document.createElement("p");
          const actionMetrics = record.status === "baseline" ? t("no action")
            : activityOutcome(record) || (["error", "skipped"].includes(record.status) ? t("no action") : t("No new media"));
          metrics.textContent = [
            pageCount(record.pagesChecked),
            matchedCount(record.found),
            actionMetrics,
            formatDuration(record.durationMs),
            reasonLabel(record.reason)
          ].join(" · ");
          row.append(heading, metrics);
          if (record.message) {
            const message = document.createElement("p");
            message.className = "activity-message";
            message.textContent = localize(record.message);
            row.append(message);
          }
          history.append(row);
        }
        panel.append(history);
      }
      card.append(panel);
      return card;
    }

    async function performReviewAction(items, action) {
      if (!items.length || globalBusy || refreshing || privateContext) {
        return;
      }
      const sourceButton = elements[action === "approve" ? "download-selected-button" : "dismiss-selected-button"];
      const restoreFocus = document.activeElement === sourceButton;
      globalBusy = true;
      for (const review of items) reviewBusyIds.add(review.id);
      reviewResult = "";
      setError("");
      render();
      let queued = 0;
      let failures = [];
      try {
        try {
          const response = await browser.runtime.sendMessage({
            type: "TRACKER_REVIEW_ACTION", action, ids: items.map((review) => review.id)
          });
          if (!response || !response.ok || !Array.isArray(response.reviews)) {
            throw new Error(response && response.error || t("Firefox could not update the review inbox."));
          }
          reviews = response.reviews;
          queued = count(response.queued);
          failures = Array.isArray(response.failed) ? response.failed : [];
        } catch (error) {
          failures = items.map((review) => ({ id: review.id, error: String(error && error.message || error) }));
        }
        const failedIds = new Set(failures.map((failure) => failure.id));
        for (const review of items) {
          if (!failedIds.has(review.id)) selectedReviewIds.delete(review.id);
        }
        const completed = items.length - failures.length;
        for (const tracker of trackers) {
          tracker.pendingReviewCount = reviews.filter((item) => item.trackerId === tracker.id).length;
        }
        reviewResult = action === "dismiss"
          ? tn(completed, "{count} item dismissed.", "{count} items dismissed.")
          : `${t("{count} added to Downloads.", { count: queued })}${completed > queued ? ` ${t("{count} already downloaded.", { count: completed - queued })}` : ""}`;
        if (failures.length) {
          const summary = action === "dismiss"
            ? tn(failures.length, "{count} item could not be dismissed.", "{count} items could not be dismissed.")
            : tn(failures.length, "{count} item could not be downloaded.", "{count} items could not be downloaded.");
          const first = items.find((review) => review.id === failures[0].id);
          setError(`${summary} ${first && first.filename || t("Item")}: ${localize(failures[0].error)} ${t("Remaining items stay in review.")}`);
        }
      } finally {
        reviewBusyIds.clear();
        globalBusy = false;
        render();
        if (restoreFocus && (!document.activeElement || document.activeElement === sourceButton || document.activeElement === document.body)) {
          (!sourceButton.hidden ? sourceButton : elements[elements["review-section"].hidden ? "tracker-heading" : "review-heading"]).focus({ preventScroll: true });
        }
        if (refreshPending) await refreshTrackers(true);
      }
    }

    function renderReviewItem(review, sourceTracker) {
      const card = document.createElement("article");
      card.className = "review-item";
      card.id = `review-${review.id}`;
      card.tabIndex = -1;

      const selectLabel = document.createElement("label");
      selectLabel.className = "review-selection";
      const checkbox = document.createElement("input");
      checkbox.id = `${card.id}-select`;
      checkbox.type = "checkbox";
      const subject = review.filename || review.alt;
      checkbox.setAttribute("aria-label", subject ? t("Select {name}", { name: subject }) : t("Select tracked media"));
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) selectedReviewIds.add(review.id);
        else selectedReviewIds.delete(review.id);
        // Only the selection changed: the list and its previews stay.
        showReviewSelection(visibleReviews());
      });
      selectLabel.append(checkbox);

      const preview = document.createElement("div");
      preview.className = `review-preview${review.mediaType === "video" ? " video" : ""}`;
      const previewUrl = review.previewUrl || (review.mediaType === "image" ? review.url : "");
      if (previewUrl) {
        const image = document.createElement("img");
        image.src = previewUrl;
        image.alt = "";
        image.loading = "lazy";
        image.referrerPolicy = "no-referrer";
        image.addEventListener("error", () => {
          preview.replaceChildren();
          preview.textContent = t("No preview");
        }, { once: true });
        preview.append(image);
      } else {
        preview.textContent = review.mediaType === "video" ? t("Video") : t("No preview");
      }

      const copy = document.createElement("div");
      copy.className = "review-copy";
      const title = document.createElement("strong");
      const reviewName = subject || t("Tracked media");
      title.textContent = reviewName;
      title.title = reviewName;
      const source = document.createElement("span");
      source.textContent = `${sourceTracker && sourceTracker.pageTitle || review.pageTitle || t("Removed tracker")}${review.detectedAt ? ` · ${formatDate(review.detectedAt)}` : ""}`;
      source.title = review.url || "";
      const destination = document.createElement("span");
      destination.className = "review-destination";
      destination.textContent = sourceTracker
        ? t("Destination: Downloads/{folder}", { folder: sourceTracker.folder || "" })
        : t("Tracker removed — dismiss this item");
      copy.append(title, source, destination);

      const actions = document.createElement("div");
      actions.className = "review-actions";
      const open = createButton(t("Preview"), "tracker-button", async () => {
        try {
          await browser.tabs.create({ active: true, url: review.url });
        } catch (error) {
          setError(t("Firefox could not open this media. ({error})", { error: localize(String(error.message || error)) }));
        }
      });
      const approve = createButton(t("Download"), "tracker-button approve-button", () =>
        performReviewAction([review], "approve")
      );
      const dismiss = createButton(t("Dismiss"), "tracker-button", () =>
        performReviewAction([review], "dismiss")
      );
      for (const [action, button] of Object.entries({ preview: open, download: approve, dismiss })) {
        button.id = `${card.id}-${action}`;
      }
      approve.hidden = !sourceTracker;
      actions.append(open, approve, dismiss);
      card.append(selectLabel, preview, copy, actions);

      // What follows the state of the page rather than the item.
      const update = () => {
        const busy = reviewBusyIds.has(review.id);
        card.setAttribute("aria-busy", String(busy));
        card.removeAttribute("data-focus-control");
        checkbox.checked = selectedReviewIds.has(review.id);
        checkbox.disabled = busy || globalBusy;
        approve.textContent = busy ? t("Working…") : t("Download");
        open.disabled = busy || globalBusy;
        approve.disabled = busy || globalBusy || refreshing || !sourceTracker;
        dismiss.disabled = busy || globalBusy || refreshing;
      };
      return { element: card, update };
    }

    // Puts the review cards on the page, keeping the ones already drawn.
    function showReviewCards(visible) {
      const previous = Array.from(reviewCards.values());
      const next = new Map();
      for (const review of visible) {
        const tracker = trackers.find((item) => item.id === review.trackerId);
        const signature = JSON.stringify([review, tracker ? [tracker.pageTitle, tracker.folder] : null]);
        const drawn = reviewCards.get(review.id);
        const card = drawn && drawn.signature === signature
          ? drawn : { signature, ...renderReviewItem(review, tracker) };
        card.update();
        next.set(review.id, card);
      }
      reviewCards = next;
      const cards = Array.from(next.values());
      if (cards.length !== previous.length || cards.some((card, index) => card !== previous[index])) {
        elements["review-list"].replaceChildren(...cards.map((card) => card.element));
      }
    }

    function renderReviews() {
      const ids = new Set(reviews.map((review) => review.id));
      for (const id of selectedReviewIds) {
        if (!ids.has(id)) selectedReviewIds.delete(id);
      }
      const filter = elements["review-tracker-filter"];
      const current = filter.value;
      const trackerIds = [...new Set(reviews.map((review) => review.trackerId))];
      const options = [["all", t("All trackers")], ...trackerIds.map((id) => {
        const tracker = trackers.find((item) => item.id === id);
        return [id, `${tracker && (tracker.pageTitle || tracker.url) || t("Removed tracker")} (${reviews.filter((review) => review.trackerId === id).length})`];
      })];
      // New options close an open list, so they are replaced only when they differ.
      if (reviewFilterOptions !== JSON.stringify(options)) {
        reviewFilterOptions = JSON.stringify(options);
        filter.replaceChildren(...options.map(([value, label]) => {
          const option = document.createElement("option");
          option.value = value;
          option.textContent = label;
          return option;
        }));
        filter.value = trackerIds.includes(current) ? current : "all";
      }
      filter.disabled = privateContext || globalBusy || !reviews.length;
      const visible = visibleReviews();
      showReviewSelection(visible);
      elements["review-count"].textContent = filter.value !== "all"
        ? tn(visible.length, "{count} of {total} item", "{count} of {total} items", {
          count: visible.length.toLocaleString(),
          total: reviews.length.toLocaleString()
        })
        : tn(visible.length, "{count} item", "{count} items", { count: visible.length.toLocaleString() });
      elements["review-section"].hidden = !reviews.length || privateContext;
      elements["review-tools"].hidden = !reviews.length || privateContext;
      elements["review-tracker-filter"].hidden = trackerIds.length < 2;
      elements["review-empty"].hidden = visible.length > 0 || !reviews.length;
      elements["review-empty"].textContent = t("No items from this tracker. Choose All trackers to view the full inbox.");
      showReviewCards(visible);
    }

    // The parts of the review inbox that follow the selection.
    function showReviewSelection(visible) {
      const selectedVisible = visible.filter((review) => selectedReviewIds.has(review.id)).length;
      const selectedCount = selectedReviewIds.size;
      const selectAll = elements["review-select-all"];
      selectAll.checked = visible.length > 0 && selectedVisible === visible.length;
      selectAll.indeterminate = selectedVisible > 0 && selectedVisible < visible.length;
      selectAll.disabled = privateContext || globalBusy || !visible.length;
      for (const id of ["download-selected-button", "dismiss-selected-button"]) {
        elements[id].hidden = !selectedCount;
        elements[id].disabled = privateContext || globalBusy || refreshing || !selectedCount;
      }
      const hidden = selectedCount - selectedVisible;
      const selection = !selectedCount ? ""
        : hidden ? t("{count} selected ({hidden} hidden by the tracker filter).", { count: selectedCount, hidden })
          : t("{count} selected.", { count: selectedCount });
      const statusText = `${reviewResult ? `${reviewResult} ` : ""}${selection}`;
      elements["review-status"].textContent = statusText;
      elements["review-status"].hidden = !statusText;
    }

    function visibleReviews() {
      const filter = elements["review-tracker-filter"].value;
      return reviews.filter((review) => filter === "all" || review.trackerId === filter);
    }

    function sortedVisibleTrackers() {
      const filter = elements["status-filter"].value;
      const query = elements["search-input"].value;
      return trackers
        .filter((tracker) => trackerMatchesFilter(tracker, filter) && trackerMatchesSearch(tracker, query))
        .sort((left, right) =>
          Number(Boolean(right.lastError)) - Number(Boolean(left.lastError)) ||
          Number(right.updatedAt || right.createdAt || 0) - Number(left.updatedAt || left.createdAt || 0)
        );
    }

    function render() {
      const focused = document.activeElement;
      const focusedId = focused && (focused.getAttribute("data-focus-control") || focused.id);
      const focusedCard = focused && focused.closest(".tracker-item, .review-item");
      const focusedReviewControl = focused && ["review-select-all", "review-tracker-filter", "download-selected-button", "dismiss-selected-button", "review-heading"].includes(focused.id);
      const summary = summarizeTrackers(trackers, reviews);
      const counts = [];
      if (summary.active) counts.push(tn(summary.active, "{count} active", "{count} active", { count: summary.active.toLocaleString() }));
      if (summary.paused) counts.push(t("{count} paused", { count: summary.paused.toLocaleString() }));
      if (summary.issues) counts.push(tn(summary.issues, "{count} issue", "{count} issues", { count: summary.issues.toLocaleString() }));
      elements["tracker-summary"].textContent = counts.join(" · ");
      elements["tracker-summary"].hidden = !loaded || privateContext || !counts.length;
      elements["review-link"].hidden = !reviews.length || privateContext;
      elements["review-link"].textContent = t("{count} to review", { count: reviews.length.toLocaleString() });
      elements["review-link"].setAttribute("aria-label", tn(reviews.length,
        "{count} item to review. Go to review inbox.", "{count} items to review. Go to review inbox.",
        { count: reviews.length.toLocaleString() }));
      elements["tracker-tools"].hidden = !trackers.length || privateContext;
      elements["header-create-tracker-button"].hidden = !loaded || !trackers.length || privateContext;
      elements["pause-all-button"].hidden = !summary.active || privateContext;
      elements["resume-all-button"].hidden = !summary.paused || privateContext;
      elements["pause-all-button"].disabled = globalBusy || refreshing || summary.active === 0;
      elements["resume-all-button"].disabled = globalBusy || refreshing || summary.paused === 0;
      elements["refresh-button"].disabled = refreshing || globalBusy || privateContext;
      elements["refresh-button"].setAttribute("aria-busy", String(refreshing));
      elements["search-input"].disabled = privateContext;
      elements["status-filter"].disabled = privateContext;

      renderReviews();
      const visible = sortedVisibleTrackers();
      elements["tracker-list"].replaceChildren(...visible.map(renderTracker));
      elements["tracker-list"].hidden = !visible.length;
      elements["empty-state"].hidden = visible.length > 0;
      const filtered = summary.total > 0;
      const loadFailed = !loaded && Boolean(elements["error-banner"].textContent);
      const firstUse = loaded && !filtered && !privateContext;
      const filterEmpty = loaded && filtered && !visible.length && !privateContext;
      const normalWindowAvailable = privateContext && typeof browser.windows?.create === "function";
      elements["empty-state"].setAttribute("data-state", privateContext ? "private" : !loaded ? loadFailed ? "error" : "loading" : filtered ? "filtered" : "first-use");
      elements["empty-title"].textContent = privateContext ? t("Trackers are unavailable in private windows.")
        : !loaded ? loadFailed ? t("Could not load trackers") : t("Loading trackers…")
        : filtered ? t("No matching trackers") : t("Check a page for new media");
      elements["empty-detail"].textContent = privateContext ? t("Open AnyDownload in a regular Firefox window to create and manage trackers.")
        : !loaded ? loadFailed ? t("Your saved pages could not be read. Retry to load them.") : t("Reading saved pages and pending reviews.")
        : filtered ? tn(summary.total,
          "{count} saved page. Clear the search and status filters to show them.",
          "{count} saved pages. Clear the search and status filters to show them.",
          { count: summary.total.toLocaleString() })
        : t("Save a webpage and check it on a schedule for new images or videos. Checks run while Firefox is open.");
      elements["empty-detail"].hidden = !elements["empty-detail"].textContent;
      elements["create-tracker-button"].hidden = !firstUse;
      elements["reset-filters-button"].hidden = !filterEmpty;
      elements["retry-trackers-button"].hidden = !loadFailed || privateContext;
      elements["retry-trackers-button"].disabled = refreshing;
      elements["open-regular-window-button"].hidden = !normalWindowAvailable;
      elements["empty-actions"].hidden = !(firstUse || filterEmpty || loadFailed && !privateContext || normalWindowAvailable);
      elements["empty-setup"].hidden = !firstUse;
      if (focusedCard) {
        const replacement = document.getElementById(focusedId);
        const fallback = document.getElementById(focusedCard.id) ||
          (focusedCard.className === "review-item" && !elements["review-section"].hidden
            ? elements["review-heading"] : elements["tracker-heading"]);
        if ((!replacement || replacement.disabled) && fallback.id === focusedCard.id) {
          fallback.setAttribute("data-focus-control", focusedId);
        }
        (replacement && !replacement.disabled ? replacement : fallback).focus({ preventScroll: true });
      } else if (focused && (focused.hidden || focusedReviewControl && elements["review-section"].hidden)) {
        const counterpart = focused.id === "pause-all-button" ? elements["resume-all-button"]
          : focused.id === "resume-all-button" ? elements["pause-all-button"] : null;
        const target = counterpart && !counterpart.hidden ? counterpart
          : focusedReviewControl && !elements["review-section"].hidden
            ? elements["review-heading"] : elements["tracker-heading"];
        target.focus({ preventScroll: true });
      }
    }

    async function refreshTrackers(preserveError = false) {
      if (!contextReady || privateContext) {
        return;
      }
      if (refreshing || globalBusy) {
        refreshPending = true;
        return;
      }
      refreshPending = false;
      refreshing = true;
      if (!preserveError) setError("");
      render();
      try {
        const response = await browser.runtime.sendMessage({ type: "GET_TRACKERS" });
        if (!response || !response.ok || !Array.isArray(response.trackers)) {
          throw new Error(response && response.error || t("Firefox could not load background trackers."));
        }
        trackers = response.trackers;
        reviews = Array.isArray(response.reviews) ? response.reviews : [];
        loaded = true;
      } catch (error) {
        if (!preserveError || !elements["error-banner"].textContent) {
          setError(error && error.message ? error.message : String(error));
        }
      } finally {
        refreshing = false;
        render();
        if (refreshPending && !globalBusy) {
          Promise.resolve().then(() => refreshTrackers(true));
        }
      }
    }

    async function setAllTrackersEnabled(enabled) {
      if (globalBusy || refreshing) {
        return;
      }
      const sourceButton = elements[enabled ? "resume-all-button" : "pause-all-button"];
      const restoreFocus = document.activeElement === sourceButton;
      globalBusy = true;
      setError("");
      render();
      try {
        const response = await browser.runtime.sendMessage({
          type: "SET_ALL_TRACKERS_ENABLED",
          enabled
        });
        if (!response || !response.ok || !Array.isArray(response.trackers)) {
          throw new Error(response && response.error || t("Firefox could not update the trackers."));
        }
        trackers = response.trackers;
      } catch (error) {
        setError(error && error.message ? error.message : String(error));
      } finally {
        globalBusy = false;
        render();
        if (restoreFocus && (!document.activeElement || document.activeElement === sourceButton || document.activeElement === document.body)) {
          const counterpart = elements[enabled ? "pause-all-button" : "resume-all-button"];
          (!sourceButton.hidden ? sourceButton : !counterpart.hidden ? counterpart : elements["tracker-heading"]).focus({ preventScroll: true });
        }
        if (refreshPending) await refreshTrackers(true);
      }
    }

    function wireEvents() {
      elements["refresh-button"].addEventListener("click", () => refreshTrackers());
      elements["pause-all-button"].addEventListener("click", () => setAllTrackersEnabled(false));
      elements["resume-all-button"].addEventListener("click", () => setAllTrackersEnabled(true));
      elements["create-tracker-button"].addEventListener("click", createTracker);
      elements["header-create-tracker-button"].addEventListener("click", createTracker);
      elements["open-regular-window-button"].addEventListener("click", openRegularWindow);
      elements["retry-trackers-button"].addEventListener("click", () => refreshTrackers());
      elements["reset-filters-button"].addEventListener("click", () => {
        if (searchTimer !== null) {
          clearTimer(searchTimer);
          searchTimer = null;
        }
        elements["search-input"].value = "";
        elements["status-filter"].value = "all";
        render();
        elements["search-input"].focus({ preventScroll: true });
      });
      elements["search-input"].addEventListener("input", () => {
        if (searchTimer !== null) clearTimer(searchTimer);
        searchTimer = setTimer(() => {
          searchTimer = null;
          render();
        }, SEARCH_DELAY_MS);
      });
      // Enter or leaving the box shows the result at once.
      elements["search-input"].addEventListener("change", () => {
        if (searchTimer === null) return;
        clearTimer(searchTimer);
        searchTimer = null;
        render();
      });
      elements["status-filter"].addEventListener("change", render);
      elements["review-tracker-filter"].addEventListener("change", render);
      elements["review-select-all"].addEventListener("change", () => {
        const visible = visibleReviews();
        for (const review of visible) {
          if (elements["review-select-all"].checked) selectedReviewIds.add(review.id);
          else selectedReviewIds.delete(review.id);
          // The items stay; only their checkboxes follow.
          const checkbox = document.getElementById(`review-${review.id}-select`);
          if (checkbox) checkbox.checked = selectedReviewIds.has(review.id);
        }
        showReviewSelection(visible);
      });
      elements["download-selected-button"].addEventListener("click", () =>
        performReviewAction(reviews.filter((review) => selectedReviewIds.has(review.id)), "approve")
      );
      elements["dismiss-selected-button"].addEventListener("click", () =>
        performReviewAction(reviews.filter((review) => selectedReviewIds.has(review.id)), "dismiss")
      );
      if (browser.storage && browser.storage.onChanged) {
        browser.storage.onChanged.addListener((changes, areaName) => {
          if (
            areaName === "local" &&
            changes &&
            (changes["mediaTrackers:v1"] || changes["trackerReviewItems:v1"]) &&
            !privateContext
          ) {
            refreshTrackers(true);
          }
        });
      }
    }

    document.addEventListener("DOMContentLoaded", async () => {
      cacheElements();
      wireEvents();
      privateContext = await resolveIncognitoContext();
      contextReady = true;
      render();
      if (privateContext) return;
      refreshTrackers();
    }, { once: true });
  }

  return Object.freeze({
    actionLabel,
    activityStatusLabel,
    describeLastResult,
    nextCheckAt,
    trackerDomain,
    describeAction,
    describeFilters,
    describeMatching,
    describePagination,
    formatDuration,
    initialize,
    intervalLabel,
    summarizeTrackers,
    trackerMatchesFilter,
    trackerMatchesSearch,
    trackerStatus
  });
});
