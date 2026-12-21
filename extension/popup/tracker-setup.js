(function attachManagerTrackerSetup(globalScope) {
  "use strict";

  // Setting up a page tracker from the manager: the new-tracker form and the
  // tracker editor, with their permission requests and status.
  function create(deps) {
    const {
      applySmartFiltersToControls, createTrackerMode, editTrackerId, elements, errorText, folderSettings,
      folderStatus, hostFromUrl, launchSourceTabId, navigationWorkspaces, persistSettings,
      requireValidFilenameTemplate, setIncognitoContext, setNotice, showTrackerPhotosOnlyControl, smartFiltersFromControls,
      smartFiltersToStore, state, trackerFiltersFromControls, updateFilenameTemplateUi,
      updateSmartFilterButton, workspaces
    } = deps;
    const { t, tn, localize } = globalScope.AnyDownloadI18n;
    const Core = globalThis.ImageDownloaderCore;
    const Templates = globalThis.ImageDownloaderTemplates;
    const Gallery = globalThis.AnyDownloadGallery;
    const Sites = globalThis.AnyDownloadSites;
    // What the form took from the search field for a page without a tracker.
    let suggestedIncludeText = "";
    let trackerCreatorRevision = 0;
    let trackerCreatorLookup = false;

    function trackerPermissionPattern(pageUrl) {
      try {
        const parsed = new URL(String(pageUrl || ""));
        return ["http:", "https:"].includes(parsed.protocol) && parsed.hostname
          ? `${parsed.protocol}//${parsed.hostname}/*`
          : "";
      } catch (_error) {
        return "";
      }
    }

    function formatTrackerTime(value) {
      const time = Number(value);
      if (!Number.isFinite(time) || time <= 0) {
        return t("not checked yet");
      }
      return new Intl.DateTimeFormat(undefined, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit"
      }).format(new Date(time));
    }

    function setTrackerBusy(busy, status) {
      state.trackerBusy = Boolean(busy);
      elements["tracker-page-input"].disabled = state.trackerBusy || state.incognito;
      if (createTrackerMode) {
        elements["download-settings-button"].disabled = state.trackerBusy;
        elements["smart-filters-button"].disabled = state.trackerBusy;
      }
      for (const id of [
        "tracker-save-button",
        "tracker-run-button",
        "tracker-pause-button",
        "tracker-delete-button",
        "tracker-action-select",
        "tracker-interval-select",
        "tracker-download-initial-input",
        "tracker-exclude-patterns-input",
        "tracker-exclude-text-input",
        "tracker-include-patterns-input",
        "tracker-include-text-input",
        "tracker-max-downloads-select",
        "tracker-max-pages-select",
        "tracker-next-selector-input",
        "tracker-notify-errors-input",
        "tracker-notify-matches-input",
        "tracker-pagination-mode-select",
        "tracker-url-template-input"
      ]) {
        elements[id].disabled = state.trackerBusy;
      }
      elements["tracker-button"].disabled = state.trackerBusy || state.incognito || !state.pageUrl;
      updateTrackerActionFields();
      if (status) {
        elements["tracker-status"].textContent = status;
        elements["tracker-status"].classList.remove("error");
      }
    }

    // Which files a background check of this page can find: the site's own
    // collector where trackers can use it, or only what is in the page's HTML.
    function trackerSiteNote() {
      const site = state.pageUrl ? Sites.nameForUrl(state.pageUrl) : "";
      if (!site) {
        return "";
      }
      if (!Sites.trackedListing(state.pageUrl)) {
        return t("A tracker cannot use the {site} collector on this page. It reads only the page’s HTML, so it finds thumbnails at best and often nothing. To get full-size files, open the page and collect it in the manager.", { site });
      }
      const note = t("Checked with the {site} collector: full-size photos and videos from every page that has new files.", { site });
      const filters = smartFiltersFromControls();
      return filters.minWidth || filters.minHeight || filters.orientation !== "any"
        ? `${note} ${t("The list does not say how large files are, so size and orientation filters are ignored here.")}`
        : note;
    }

    function updateTrackerSiteNote() {
      const note = trackerSiteNote();
      elements["tracker-site-note"].textContent = note;
      elements["tracker-site-note"].hidden = !note;
    }

    function updateTrackerPaginationFields() {
      // The site's collector finds the pages by itself.
      const listing = Boolean(state.pageUrl && Sites.trackedListing(state.pageUrl));
      const mode = listing ? "none" : elements["tracker-pagination-mode-select"].value;
      elements["tracker-pagination-field"].hidden = listing;
      elements["tracker-max-pages-field"].hidden = mode === "none";
      elements["tracker-next-selector-field"].hidden = mode !== "next-link";
      elements["tracker-url-template-field"].hidden = mode !== "url-template";
    }

    function updateTrackerActionFields() {
      const notifyOnly = elements["tracker-action-select"].value === "notify";
      if (notifyOnly) {
        elements["tracker-notify-matches-input"].checked = true;
      }
      elements["tracker-notify-matches-input"].disabled = state.trackerBusy ||
        state.incognito || !state.pageUrl || notifyOnly;
    }

    // The settings the form shows. A background check changes only a tracker's
    // results, so it must not refill a form someone is editing.
    function trackerFormKey(tracker) {
      return tracker
        ? JSON.stringify([tracker.id, tracker.intervalMinutes, tracker.downloadInitial, tracker.matching,
          tracker.pagination, tracker.action, tracker.notifications])
        : "";
    }

    function suggestIncludeText() {
      suggestedIncludeText = elements["filter-input"].value.trim();
      elements["tracker-include-text-input"].value = suggestedIncludeText;
    }

    function populateTrackerControls(tracker) {
      const matching = tracker && tracker.matching || {};
      const pagination = tracker && tracker.pagination || {};
      const notifications = tracker && tracker.notifications || {};
      if (tracker) {
        const interval = String(tracker.intervalMinutes || 60);
        if (Array.from(elements["tracker-interval-select"].options).some((option) => option.value === interval)) {
          elements["tracker-interval-select"].value = interval;
        }
        elements["tracker-download-initial-input"].checked = Boolean(tracker.downloadInitial);
      }
      if (matching.includeText == null) {
        suggestIncludeText();
      } else {
        elements["tracker-include-text-input"].value = matching.includeText;
      }
      elements["tracker-exclude-text-input"].value = matching.excludeText || "";
      elements["tracker-include-patterns-input"].value = Array.isArray(matching.includePatterns)
        ? matching.includePatterns.join("\n")
        : "";
      elements["tracker-exclude-patterns-input"].value = Array.isArray(matching.excludePatterns)
        ? matching.excludePatterns.join("\n")
        : "";
      elements["tracker-max-downloads-select"].value = String(matching.maxDownloadsPerRun || 100);
      elements["tracker-pagination-mode-select"].value = pagination.mode || "none";
      elements["tracker-max-pages-select"].value = String(pagination.maxPages || 3);
      elements["tracker-next-selector-input"].value = pagination.nextSelector || "";
      elements["tracker-url-template-input"].value = pagination.urlTemplate || "";
      elements["tracker-action-select"].value = tracker && tracker.action || "review";
      elements["tracker-notify-matches-input"].checked = notifications.newMatches !== false;
      elements["tracker-notify-errors-input"].checked = notifications.errors !== false;
      updateTrackerPaginationFields();
      updateTrackerActionFields();
    }

    function updateTrackerUi() {
      const tracker = state.tracker;
      const available = Boolean(state.pageUrl) && !state.incognito;
      elements["tracker-button"].disabled = state.trackerBusy || !available;
      elements["tracking-dashboard-button"].disabled = state.incognito;
      elements["tracker-page-input"].disabled = state.trackerBusy || state.incognito;
      elements["tracker-button"].classList.toggle("active", Boolean(tracker));
      elements["tracker-button"].textContent = tracker ? t("Tracking") : t("Track page");
      elements["tracker-button"].title = state.incognito
        ? t("Background trackers are unavailable in private windows")
        : t("Check this URL regularly and notify, review, or download newly discovered matches");
      for (const id of [
        "tracker-save-button",
        "tracker-run-button",
        "tracker-pause-button",
        "tracker-delete-button",
        "tracker-action-select",
        "tracker-interval-select",
        "tracker-exclude-patterns-input",
        "tracker-exclude-text-input",
        "tracker-include-patterns-input",
        "tracker-include-text-input",
        "tracker-max-downloads-select",
        "tracker-max-pages-select",
        "tracker-next-selector-input",
        "tracker-notify-errors-input",
        "tracker-notify-matches-input",
        "tracker-pagination-mode-select",
        "tracker-url-template-input"
      ]) {
        elements[id].disabled = state.trackerBusy || !available;
      }

      elements["tracker-state-label"].textContent = tracker
        ? tracker.enabled ? t("Active") : t("Paused")
        : state.incognito ? t("Unavailable in private windows") : t("Not active");
      elements["tracker-save-button"].textContent = tracker ? t("Update tracker") : t("Start tracking");
      elements["tracker-run-button"].hidden = !tracker;
      elements["tracker-pause-button"].hidden = !tracker;
      elements["tracker-delete-button"].hidden = !tracker;
      elements["tracker-pause-button"].textContent = tracker && tracker.enabled ? t("Pause") : t("Resume");
      updateTrackerActionFields();
      updateTrackerPaginationFields();
      updateTrackerSiteNote();

      if (tracker) {
        elements["tracker-download-initial-input"].disabled = state.trackerBusy || !available || Boolean(tracker.initialized);
        elements["tracker-status"].classList.toggle("error", Boolean(tracker.lastError));
        if (tracker.lastError) {
          const error = localize(tracker.lastError);
          elements["tracker-status"].textContent = tracker.autoPausedReason
            ? t("Last check reported an issue: {error} · Automatically paused", { error })
            : tracker.backoffUntil > Date.now()
              ? t("Last check reported an issue: {error} · Retry after {time}",
                { error, time: formatTrackerTime(tracker.backoffUntil) })
              : t("Last check reported an issue: {error}", { error });
        } else if (tracker.lastSuccessAt) {
          const number = (value) => Number(value || 0).toLocaleString();
          const actionResult = tracker.action === "review"
            ? t("{reviewed} added to review · {pending} pending",
              { reviewed: number(tracker.lastReviewed), pending: number(tracker.pendingReviewCount) })
            : tracker.action === "notify"
              ? t("{count} notified · nothing queued", { count: number(tracker.lastDiscovered) })
              : t("{count} queued", { count: number(tracker.lastQueued) });
          const pagesChecked = Number(tracker.lastPagesChecked || 1);
          elements["tracker-status"].textContent = t("Checked {time} · {pages} · {matched} matched · {result}.", {
            time: formatTrackerTime(tracker.lastSuccessAt),
            pages: tn(pagesChecked, "{count} page", "{count} pages", { count: pagesChecked.toLocaleString() }),
            matched: number(tracker.lastFound),
            result: actionResult
          });
        } else {
          elements["tracker-status"].textContent = t("Waiting for the first check.");
        }
      } else {
        elements["tracker-download-initial-input"].disabled = state.trackerBusy || !available;
        elements["tracker-status"].classList.remove("error");
        elements["tracker-status"].textContent = state.incognito
          ? t("Open this page in a regular window to create a background tracker.")
          // The manager shows videos next to its photos; a tracker saved with
          // Photos only does not.
          : state.smartFilters.mediaType === "any" && !editTrackerId && !createTrackerMode && trackerFiltersFromControls().photosOnly
            ? t("Start tracking to create a baseline. Current matches are skipped unless you opt in above. This tracker will follow photos only: to include videos, edit it on the Trackers tab.")
            : t("Start tracking to create a baseline. Current matches are skipped unless you opt in above.");
      }
      if (createTrackerMode) {
        elements["tracker-save-button"].disabled = state.trackerBusy || !available || trackerCreatorLookup || state.trackerPageUrl !== state.pageUrl;
        elements["tracker-page-field"].setAttribute("aria-busy", String(trackerCreatorLookup));
        if (trackerCreatorLookup) elements["tracker-status"].textContent = t("Checking for an existing tracker…");
      }
    }

    async function refreshTrackerStatus(force) {
      if (!state.pageUrl || state.incognito) {
        state.tracker = null;
        state.trackerPageUrl = state.incognito ? state.pageUrl : "";
        populateTrackerControls(null);
        updateTrackerUi();
        return;
      }
      if (!force && state.trackerPageUrl === state.pageUrl) {
        updateTrackerUi();
        return;
      }
      const requestedUrl = state.pageUrl;
      const creatorRevision = trackerCreatorRevision;
      const response = await browser.runtime.sendMessage({
        type: "GET_TRACKER",
        url: requestedUrl
      });
      if (requestedUrl !== state.pageUrl || createTrackerMode && creatorRevision !== trackerCreatorRevision) {
        return;
      }
      if (!response || !response.ok) {
        throw new Error(response && response.error || t("Firefox could not read the tracker state."));
      }
      const nextTracker = response.tracker || null;
      const changedTarget = state.trackerPageUrl !== requestedUrl || state.tracker?.id !== nextTracker?.id;
      const changedForm = changedTarget || trackerFormKey(state.tracker) !== trackerFormKey(nextTracker);
      state.tracker = nextTracker;
      state.trackerPageUrl = requestedUrl;
      if (createTrackerMode && state.tracker && changedTarget) {
        state.pageTitle = state.tracker.pageTitle || hostFromUrl(requestedUrl);
        elements["folder-input"].value = state.tracker.folder;
        elements["filename-template-input"].value = state.tracker.filenameTemplate;
        state.hasStoredFolder = true;
        applySmartFiltersToControls(state.tracker.filters);
        updateFilenameTemplateUi();
        updateSmartFilterButton();
        elements["action-detail"].textContent = t("Downloads/{folder}", { folder: state.tracker.folder });
      }
      if (createTrackerMode ? state.tracker && changedTarget : changedForm) {
        populateTrackerControls(state.tracker);
      } else if (!createTrackerMode && !state.tracker && elements["tracker-include-text-input"].value === suggestedIncludeText) {
        // The search may have changed since the form was filled.
        suggestIncludeText();
      }
      updateTrackerUi();
    }

    function trackerOutcomeNotice(tracker, saved) {
      if (!tracker) {
        return saved ? t("Tracker saved.") : t("Tracker is up to date.");
      }
      if (tracker.action === "review" && Number(tracker.lastReviewed)) {
        const reviewed = Number(tracker.lastReviewed);
        const count = reviewed.toLocaleString();
        return saved
          ? tn(reviewed, "Tracker saved and added {count} new match to review.",
            "Tracker saved and added {count} new matches to review.", { count })
          : tn(reviewed, "Added {count} new match to review.", "Added {count} new matches to review.", { count });
      }
      if (tracker.action === "notify" && Number(tracker.lastDiscovered)) {
        const discovered = Number(tracker.lastDiscovered);
        const count = discovered.toLocaleString();
        return saved
          ? tn(discovered, "Tracker saved and found {count} new match; nothing was downloaded.",
            "Tracker saved and found {count} new matches; nothing was downloaded.", { count })
          : tn(discovered, "Found {count} new match; nothing was downloaded.",
            "Found {count} new matches; nothing was downloaded.", { count });
      }
      if (Number(tracker.lastQueued)) {
        const queued = Number(tracker.lastQueued);
        const count = queued.toLocaleString();
        return saved
          ? tn(queued, "Tracker saved and queued {count} new match.", "Tracker saved and queued {count} new matches.", { count })
          : tn(queued, "Queued {count} new match.", "Queued {count} new matches.", { count });
      }
      if (saved) {
        return tracker.action === "review"
          ? t("Tracker saved. New matches will wait in Tracking for review.")
          : tracker.action === "notify"
            ? t("Tracker saved. New matches will trigger a notification without downloading.")
            : t("Tracker saved. New matches will be added to the download queue in the background.");
      }
      return t("Tracker is up to date; no new matches required action.");
    }

    async function saveTracker() {
      if (state.trackerBusy || state.incognito || createTrackerMode && (trackerCreatorLookup || state.trackerPageUrl !== state.pageUrl)) {
        return;
      }
      const requestedPageUrl = state.pageUrl;
      const requestedPageTitle = state.pageTitle;
      const pattern = trackerPermissionPattern(requestedPageUrl);
      const folder = folderStatus();
      const template = requireValidFilenameTemplate();
      if (!pattern || !folder.ok || !template) {
        if (!pattern) {
          setNotice(t("This page cannot be tracked in the background."), "error");
        } else if (!folder.ok) {
          elements["download-settings-panel"].showPopover();
          elements["folder-input"].focus();
        }
        return;
      }
      const paginationMode = Sites.trackedListing(requestedPageUrl)
        ? "none"
        : elements["tracker-pagination-mode-select"].value;
      const paginationTemplate = elements["tracker-url-template-input"].value.trim();
      const nextSelector = elements["tracker-next-selector-input"].value.trim();
      if (paginationMode === "next-link" && nextSelector) {
        try {
          document.querySelector(nextSelector);
        } catch (_error) {
          setNotice(t("The custom Next-link selector is not valid CSS."), "error");
          elements["tracker-next-selector-input"].focus();
          return;
        }
      }
      if (paginationMode === "url-template" && !paginationTemplate.includes("{page}")) {
        setNotice(t("The pagination URL template must contain {page}."), "error");
        elements["tracker-url-template-input"].focus();
        return;
      }
      if (paginationMode === "url-template") {
        try {
          const base = new URL(requestedPageUrl);
          const candidate = new URL(paginationTemplate.split("{page}").join("2"), base);
          if (candidate.origin !== base.origin || !["http:", "https:"].includes(candidate.protocol)) {
            throw new Error("different origin");
          }
        } catch (_error) {
          setNotice(t("The pagination URL template must be a valid URL on the same website."), "error");
          elements["tracker-url-template-input"].focus();
          return;
        }
      }
      if (!browser.permissions || typeof browser.permissions.request !== "function") {
        setNotice(t("This Firefox build cannot grant the site access needed by background trackers."), "error");
        return;
      }

      let permissionPromise;
      try {
        permissionPromise = browser.permissions.request({ origins: [pattern] });
      } catch (error) {
        setNotice(t("Firefox could not request access to this site. ({error})", { error: errorText(error) }), "error");
        return;
      }

      setTrackerBusy(true, state.tracker ? t("Updating tracker…") : t("Creating the first baseline…"));
      try {
        if (!await permissionPromise) {
          throw new Error(t("Site access was not granted, so the tracker was not created."));
        }
        if (state.incognito || state.pageUrl !== requestedPageUrl) {
          throw new Error(t("The page changed while permission was requested. Review the page and start tracking again."));
        }
        const filters = trackerFiltersFromControls();
        const includeText = elements["tracker-include-text-input"].value.trim();
        state.smartFilters = smartFiltersFromControls();
        const response = await browser.runtime.sendMessage({
          type: "UPSERT_TRACKER",
          incognito: state.incognito,
          tracker: {
            url: requestedPageUrl,
            pageTitle: requestedPageTitle,
            folder: folder.value,
            intervalMinutes: Number(elements["tracker-interval-select"].value),
            filters,
            query: includeText,
            matching: {
              includeText,
              excludeText: elements["tracker-exclude-text-input"].value.trim(),
              includePatterns: elements["tracker-include-patterns-input"].value.split(/\n+/),
              excludePatterns: elements["tracker-exclude-patterns-input"].value.split(/\n+/),
              maxDownloadsPerRun: Number(elements["tracker-max-downloads-select"].value)
            },
            action: elements["tracker-action-select"].value,
            pagination: {
              mode: paginationMode,
              maxPages: Number(elements["tracker-max-pages-select"].value),
              nextSelector,
              urlTemplate: paginationTemplate
            },
            notifications: {
              newMatches: elements["tracker-action-select"].value === "notify" ||
                elements["tracker-notify-matches-input"].checked,
              errors: elements["tracker-notify-errors-input"].checked
            },
            filenameTemplate: template.value,
            downloadInitial: elements["tracker-download-initial-input"].checked
          }
        });
        if (!response || !response.ok) {
          throw new Error(response && response.error || t("Firefox could not save the tracker."));
        }
        if (state.incognito || state.pageUrl !== requestedPageUrl) {
          setNotice(t("Tracker saved for the previous page. Open Trackers to manage it."), "success");
          return;
        }
        state.tracker = response.tracker || null;
        state.trackerPageUrl = state.pageUrl;
        populateTrackerControls(state.tracker);
        await persistSettings({
          ...folderSettings(folder.value),
          filenameTemplate: template.value,
          smartFilters: smartFiltersToStore()
        });
        setNotice(
          state.tracker && state.tracker.lastError
            ? t("Tracker saved, but its first check needs attention. ({error})", { error: localize(state.tracker.lastError) })
            : state.tracker && !state.tracker.enabled
              ? t("Tracker updated and remains paused.")
            : trackerOutcomeNotice(state.tracker, true),
          state.tracker && state.tracker.lastError ? "error" : "success"
        );
      } catch (error) {
        setNotice(error && error.message ? error.message : String(error), "error");
      } finally {
        setTrackerBusy(false);
        updateTrackerUi();
      }
    }

    async function runTrackerNow() {
      if (!state.tracker || state.trackerBusy) {
        return;
      }
      setTrackerBusy(true, t("Checking the tracked page…"));
      try {
        const response = await browser.runtime.sendMessage({
          type: "RUN_TRACKER",
          id: state.tracker.id
        });
        if (!response || !response.ok) {
          throw new Error(response && response.error || t("The tracker check failed."));
        }
        state.tracker = response.tracker;
        populateTrackerControls(state.tracker);
        setNotice(
          state.tracker.lastError
            ? t("Tracker check needs attention. ({error})", { error: localize(state.tracker.lastError) })
            : trackerOutcomeNotice(state.tracker, false),
          state.tracker.lastError ? "error" : "success"
        );
      } catch (error) {
        setNotice(error && error.message ? error.message : String(error), "error");
      } finally {
        setTrackerBusy(false);
        updateTrackerUi();
      }
    }

    async function toggleTrackerEnabled() {
      if (!state.tracker || state.trackerBusy) {
        return;
      }
      const enabled = !state.tracker.enabled;
      setTrackerBusy(true, enabled ? t("Resuming tracker…") : t("Pausing tracker…"));
      try {
        const response = await browser.runtime.sendMessage({
          type: "SET_TRACKER_ENABLED",
          id: state.tracker.id,
          enabled
        });
        if (!response || !response.ok) {
          throw new Error(response && response.error || t("Firefox could not update the tracker."));
        }
        state.tracker = response.tracker;
        populateTrackerControls(state.tracker);
        setNotice(enabled ? t("Tracker resumed.") : t("Tracker paused."), "success");
      } catch (error) {
        setNotice(error && error.message ? error.message : String(error), "error");
      } finally {
        setTrackerBusy(false);
        updateTrackerUi();
      }
    }

    async function deleteTracker() {
      if (!state.tracker || state.trackerBusy || !window.confirm(t("Remove this background tracker? Its pending review items will be removed; download history will be kept."))) {
        return;
      }
      setTrackerBusy(true, t("Removing tracker…"));
      try {
        const response = await browser.runtime.sendMessage({
          type: "DELETE_TRACKER",
          id: state.tracker.id
        });
        if (!response || !response.ok) {
          throw new Error(response && response.error || t("Firefox could not remove the tracker."));
        }
        state.tracker = null;
        state.trackerPageUrl = state.pageUrl;
        populateTrackerControls(null);
        setNotice(t("Tracker removed."), "success");
      } catch (error) {
        setNotice(error && error.message ? error.message : String(error), "error");
      } finally {
        setTrackerBusy(false);
        updateTrackerUi();
      }
    }

    function handleTrackerStorageChanges(changes, areaName) {
      if (areaName !== "local" || !changes || !changes["mediaTrackers:v1"] || !state.pageUrl || state.incognito || state.trackerBusy) {
        return;
      }
      refreshTrackerStatus(true).catch((error) => {
        console.error("AnyDownload could not refresh its tracker state.", error);
      });
    }

    async function initializeTrackerEditor() {
      if (browser.extension && browser.extension.inIncognitoContext) throw new Error(t("Trackers cannot be edited in private windows."));
      if (editTrackerId.length > 200) throw new Error(t("This tracker link is invalid."));
      const response = await browser.runtime.sendMessage({ type: "GET_TRACKERS" });
      const tracker = response && response.ok && Array.isArray(response.trackers) && response.trackers.find((item) => item.id === editTrackerId);
      if (!tracker || !Gallery.pageUrl(tracker.url)) throw new Error(t("This tracker no longer exists. Open Trackers to choose another one."));
      document.documentElement.classList.add("tracker-editor");
      showTrackerPhotosOnlyControl();
      setIncognitoContext(false);
      state.tracker = tracker;
      state.pageUrl = tracker.url;
      state.siteKey = Core.siteKeyForUrl(tracker.url);
      state.pageTitle = tracker.pageTitle || hostFromUrl(tracker.url);
      state.trackerPageUrl = tracker.url;
      state.hasStoredFolder = true;
      elements["page-label"].textContent = t("Edit tracker · {title}", { title: state.pageTitle });
      elements["gallery-status"].textContent = tracker.url;
      elements["editor-source-link"].href = Gallery.pageUrl(tracker.url);
      elements["editor-source-link"].hidden = false;
      elements["folder-input"].value = tracker.folder;
      elements["filename-template-input"].value = tracker.filenameTemplate;
      applySmartFiltersToControls(tracker.filters);
      populateTrackerControls(tracker);
      updateTrackerUi();
      updateSmartFilterButton();
      elements["tracker-panel"].removeAttribute("popover");
      elements["tracker-button"].setAttribute("aria-expanded", "true");
      elements["action-detail"].textContent = t("Downloads/{folder}", { folder: tracker.folder });
      updateFilenameTemplateUi();
      elements["tracker-interval-select"].focus();
    }

    async function updateTrackerCreatorUrl() {
      if (state.trackerBusy) return;
      const url = Gallery.pageUrl(elements["tracker-page-input"].value.trim());
      if (url || !elements["tracker-page-input"].value.trim()) elements["tracker-page-input"].removeAttribute("aria-invalid");
      if (state.pageUrl === url && (!url || state.trackerPageUrl === url || trackerCreatorLookup)) return;
      if (state.pageUrl !== url) {
        state.tracker = null;
        state.trackerPageUrl = "";
      }
      state.pageUrl = url;
      state.siteKey = url ? Core.siteKeyForUrl(url) : "";
      state.pageTitle = url ? hostFromUrl(url) : "";
      const revision = ++trackerCreatorRevision;
      trackerCreatorLookup = Boolean(url);
      elements["tracker-page-retry"].hidden = true;
      updateTrackerUi();
      if (!url) return;
      try {
        await refreshTrackerStatus(true);
      } catch (_error) {
        if (revision === trackerCreatorRevision) {
          elements["tracker-page-retry"].hidden = false;
          setNotice(t("Could not check saved trackers. Retry before saving this page."), "error");
        }
      } finally {
        if (revision === trackerCreatorRevision) {
          trackerCreatorLookup = false;
          updateTrackerUi();
        }
      }
    }

    async function initializeTrackerCreator() {
      const current = await browser.tabs.getCurrent();
      if (browser.extension?.inIncognitoContext || current?.incognito) {
        throw new Error(t("Trackers are unavailable in private windows."));
      }
      let source;
      if (Number.isInteger(launchSourceTabId)) {
        try { source = await browser.tabs.get(launchSourceTabId); } catch (_error) { /* A URL can still be entered when the source tab has closed. */ }
        if (source?.incognito) throw new Error(t("Trackers are unavailable in private windows."));
      }
      document.documentElement.classList.add("tracker-editor", "tracker-creator");
      showTrackerPhotosOnlyControl();
      setIncognitoContext(false);
      elements["skip-to-content"].href = "#tracker-page-input";
      state.busy = false;
      state.tracker = null;
      elements["page-label"].textContent = t("Add tracker");
      elements["gallery-status"].textContent = t("Choose a page, check interval, and action for new media.");
      elements["tracker-page-field"].hidden = false;
      elements["tracker-page-input"].value = Gallery.pageUrl(source?.url) || "";
      elements["tracker-panel"].removeAttribute("popover");
      elements["tracker-destination-field"].hidden = false;
      elements["tracker-destination-field"].appendChild(elements["download-settings-button"]);
      try {
        const stored = await browser.storage.local.get(["destinationFolder", "filenameTemplate", "smartFilters"]);
        if (stored.destinationFolder) { elements["folder-input"].value = stored.destinationFolder; state.hasStoredFolder = true; }
        const template = Templates.validate(stored.filenameTemplate);
        if (template.ok) elements["filename-template-input"].value = template.value;
        // Photos only is always on in the manager's saved filters, where it
        // keeps videos. In a tracker it skips them, so it is chosen here.
        applySmartFiltersToControls({ ...stored.smartFilters, photosOnly: false });
      } catch (_error) { /* The form defaults are sufficient when preferences cannot be read. */ }
      elements["tracker-page-input"].addEventListener("input", updateTrackerCreatorUrl);
      elements["tracker-page-retry"].addEventListener("click", () => {
        setNotice("");
        return updateTrackerCreatorUrl();
      });
      elements["tracker-page-input"].addEventListener("blur", () => {
        if (state.trackerBusy) return;
        updateTrackerCreatorUrl();
        const invalid = Boolean(elements["tracker-page-input"].value.trim()) && !state.pageUrl;
        elements["tracker-page-input"].setAttribute("aria-invalid", String(invalid));
        if (invalid) {
          elements["tracker-status"].textContent = t("Enter a full HTTP or HTTPS page URL without a username or password.");
          elements["tracker-status"].classList.add("error");
        }
      });
      await updateTrackerCreatorUrl();
      updateTrackerUi();
      updateFilenameTemplateUi();
      elements["action-detail"].textContent = t("Downloads/{folder}", { folder: folderStatus().value || "" });
      for (const view of navigationWorkspaces) {
        const button = elements[workspaces[view][0]];
        button.classList.toggle("current", view === "tracking");
        if (view === "tracking") button.setAttribute("aria-current", "page");
        else button.removeAttribute("aria-current");
      }
      elements["tracker-page-input"].focus();
    }

    return {
      deleteTracker, handleTrackerStorageChanges, initializeTrackerCreator, initializeTrackerEditor,
      refreshTrackerStatus, runTrackerNow, saveTracker, toggleTrackerEnabled, updateTrackerActionFields,
      updateTrackerPaginationFields, updateTrackerSiteNote, updateTrackerUi
    };
  }

  const api = Object.freeze({ create });
  globalScope.AnyDownloadManagerTrackerSetup = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
