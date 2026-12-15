(function attachBackgroundTrackers(root) {
  "use strict";

  // Page trackers: stored trackers and their alarms, runs that fetch the
  // tracked pages, review lists, notifications and automatic downloads.
  function create(deps) {
    const { downloadedFingerprintSet, enqueueDownloadBatch, validateBatch } = deps;
    const Core = globalThis.ImageDownloaderCore;
    const Filters = globalThis.ImageDownloaderFilters;
    const Templates = globalThis.ImageDownloaderTemplates;
    const Tracker = globalThis.AnyDownloadTracker;
    const { t, tn, localize } = globalThis.AnyDownloadI18n;
    const trackerRuns = new Map();
    let trackerMutationQueue = Promise.resolve();

    function trackerPublicSnapshot(tracker) {
      if (!tracker) {
        return null;
      }
      const { seen: _seen, ...snapshot } = tracker;
      return { ...snapshot, seenCount: Array.isArray(tracker.seen) ? tracker.seen.length : 0 };
    }

    async function trackerSnapshotWithReviewCount(tracker) {
      const snapshot = tracker && Object.prototype.hasOwnProperty.call(tracker, "seenCount")
        ? { ...tracker }
        : trackerPublicSnapshot(tracker);
      if (!snapshot) {
        return snapshot;
      }
      const reviews = await loadTrackerReviews();
      return {
        ...snapshot,
        pendingReviewCount: reviews.filter((item) => item.trackerId === snapshot.id).length
      };
    }

    async function loadTrackers() {
      const stored = await browser.storage.local.get(Tracker.STORAGE_KEY);
      return Tracker.normalizeTrackers(stored && stored[Tracker.STORAGE_KEY], Date.now());
    }

    async function saveTrackers(trackers) {
      await browser.storage.local.set({
        [Tracker.STORAGE_KEY]: Tracker.normalizeTrackers(trackers, Date.now())
      });
    }

    async function loadTrackerReviews() {
      const stored = await browser.storage.local.get(Tracker.REVIEW_STORAGE_KEY);
      return Tracker.normalizeReviewItems(stored && stored[Tracker.REVIEW_STORAGE_KEY]);
    }

    async function saveTrackerReviews(items) {
      await browser.storage.local.set({
        [Tracker.REVIEW_STORAGE_KEY]: Tracker.normalizeReviewItems(items)
      });
    }

    function trackerReviewPublicSnapshot(item) {
      return item ? { ...item } : null;
    }

    function queueTrackerMutation(callback) {
      const operation = trackerMutationQueue.catch(() => undefined).then(callback);
      trackerMutationQueue = operation;
      operation.catch(() => undefined);
      return operation;
    }

    function updateStoredTracker(id, updater) {
      return queueTrackerMutation(async () => {
        const trackers = await loadTrackers();
        const index = trackers.findIndex((tracker) => tracker.id === id);
        if (index < 0) {
          return null;
        }
        const updated = Tracker.normalizeTracker(updater(trackers[index]), Date.now());
        if (!updated) {
          throw new Error("The tracker update is invalid.");
        }
        trackers[index] = updated;
        await saveTrackers(trackers);
        return updated;
      });
    }

    function trackerAlarmName(id) {
      return `${Tracker.ALARM_PREFIX}${id}`;
    }

    async function syncTrackerAlarm(tracker) {
      if (!browser.alarms) {
        return;
      }
      const name = trackerAlarmName(tracker.id);
      if (!tracker.enabled) {
        await browser.alarms.clear(name);
        return;
      }
      const nextRunAt = Math.max(
        Date.now() + 1000,
        Number(tracker.nextRunAt) || Date.now() + tracker.intervalMinutes * 60000
      );
      browser.alarms.create(name, {
        when: nextRunAt,
        periodInMinutes: tracker.intervalMinutes
      });
    }

    // One rebuild at a time: a start of Firefox runs it from onStartup and
    // from the evaluation of this page.
    let trackerAlarmReconcile = null;

    function reconcileTrackerAlarms() {
      if (!trackerAlarmReconcile) {
        trackerAlarmReconcile = reconcileTrackerAlarmsNow().finally(() => {
          trackerAlarmReconcile = null;
        });
      }
      return trackerAlarmReconcile;
    }

    // A wake of the background page finds the alarms Firefox kept, and every
    // tracker change updates its alarm as it happens. The schedule is gone
    // after a restart, an update or when the add-on was turned off and on: with
    // no tracker alarm left, the saved trackers are read and it is rebuilt.
    // Reading every tracker, with up to 5,000 seen items each, is left out of
    // the other wakes.
    async function restoreTrackerAlarmsIfMissing() {
      if (!browser.alarms || typeof browser.alarms.getAll !== "function") {
        return;
      }
      const alarms = await browser.alarms.getAll();
      if ((alarms || []).some((alarm) => String(alarm && alarm.name || "").startsWith(Tracker.ALARM_PREFIX))) {
        return;
      }
      await reconcileTrackerAlarms();
    }

    async function reconcileTrackerAlarmsNow() {
      if (!browser.alarms || typeof browser.alarms.getAll !== "function") {
        return;
      }
      const trackers = await loadTrackers();
      const known = new Map(trackers.map((tracker) => [trackerAlarmName(tracker.id), tracker]));
      const alarms = await browser.alarms.getAll();
      const existing = new Map((alarms || []).map((alarm) => [alarm.name, alarm]));
      for (const alarm of alarms || []) {
        if (alarm.name.startsWith(Tracker.ALARM_PREFIX) && !known.has(alarm.name)) {
          await browser.alarms.clear(alarm.name);
        }
      }
      for (const tracker of trackers) {
        const alarm = existing.get(trackerAlarmName(tracker.id));
        if (!tracker.enabled) {
          if (alarm) {
            await browser.alarms.clear(alarm.name);
          }
          continue;
        }
        if (!alarm || Number(alarm.periodInMinutes) !== tracker.intervalMinutes) {
          await syncTrackerAlarm(tracker);
        }
      }
    }

    function trackerRunError(message, code, status, retryAfterMinutes) {
      return Object.assign(new Error(message), {
        trackerCode: code || "request",
        httpStatus: Number(status) || 0,
        retryAfterMinutes: Number(retryAfterMinutes) || 0
      });
    }

    function retryAfterMinutes(response) {
      const raw = String(response && response.headers && response.headers.get("retry-after") || "").trim();
      if (!raw) {
        return 0;
      }
      if (/^\d+$/.test(raw)) {
        return Math.min(24 * 60, Math.max(1, Math.ceil(Number(raw) / 60)));
      }
      const time = Date.parse(raw);
      return Number.isFinite(time)
        ? Math.min(24 * 60, Math.max(1, Math.ceil((time - Date.now()) / 60000)))
        : 0;
    }

    async function fetchTrackerDocumentWithSignal(tracker, pageUrl, signal) {
      const response = await fetch(pageUrl, {
        method: "GET",
        credentials: "include",
        cache: "no-store",
        // Follow redirects (http -> https, a trailing slash) and validate where
        // the request ended below instead of failing every redirect.
        redirect: "follow",
        signal,
        headers: { Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1" }
      });
      if (!response.ok) {
        if (response.status === 429) {
          throw trackerRunError(
            "The website rate-limited the tracker (HTTP 429).",
            "rate_limited",
            response.status,
            retryAfterMinutes(response)
          );
        }
        const code = [401, 403].includes(response.status)
          ? "authorization"
          : response.status >= 500
            ? "server"
            : "request";
        throw trackerRunError(`The tracked page returned HTTP ${response.status}.`, code, response.status);
      }
      const responseUrl = Tracker.normalizePageUrl(response.url || pageUrl);
      const finalUrl = responseUrl ? new URL(responseUrl) : null;
      const trackedUrl = new URL(tracker.url);
      if (
        !finalUrl ||
        finalUrl.hostname.toLowerCase() !== trackedUrl.hostname.toLowerCase() ||
        (trackedUrl.protocol === "https:" && finalUrl.protocol !== "https:")
      ) {
        throw trackerRunError("The tracked page redirected to a different website.", "redirect");
      }
      if (
        responseUrl !== pageUrl &&
        browser.permissions && typeof browser.permissions.contains === "function" &&
        !await browser.permissions.contains({
          origins: [Tracker.permissionPatternForUrl(responseUrl)]
        })
      ) {
        throw trackerRunError(
          "The tracked page redirected to an address AnyDownload has no access to.",
          "redirect"
        );
      }
      const contentType = String(response.headers.get("content-type") || "").toLowerCase();
      if (contentType && !/(?:text\/html|application\/xhtml\+xml)/.test(contentType)) {
        throw trackerRunError(
          `The tracked URL returned ${contentType.split(";", 1)[0]} instead of HTML.`,
          "content"
        );
      }
      const declaredLength = Number(response.headers.get("content-length"));
      if (Number.isFinite(declaredLength) && declaredLength > Tracker.MAX_HTML_BYTES) {
        throw trackerRunError("The tracked page is larger than the 4 MB safety limit.", "content");
      }
      let bytes;
      if (response.body && typeof response.body.getReader === "function") {
        const reader = response.body.getReader();
        const chunks = [];
        let total = 0;
        while (true) {
          const result = await reader.read();
          if (result.done) {
            break;
          }
          const chunk = result.value instanceof Uint8Array
            ? result.value
            : new Uint8Array(result.value || 0);
          total += chunk.byteLength;
          if (total > Tracker.MAX_HTML_BYTES) {
            await reader.cancel().catch(() => undefined);
            throw trackerRunError("The tracked page is larger than the 4 MB safety limit.", "content");
          }
          chunks.push(chunk);
        }
        bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
      } else {
        bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.byteLength > Tracker.MAX_HTML_BYTES) {
          throw trackerRunError("The tracked page is larger than the 4 MB safety limit.", "content");
        }
      }
      if (typeof DOMParser !== "function") {
        throw trackerRunError("Firefox could not initialize the tracker HTML parser.", "parser");
      }
      const html = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
      const documentObject = new DOMParser().parseFromString(html, "text/html");
      if (!documentObject || !documentObject.documentElement) {
        throw trackerRunError("Firefox could not parse the tracked page.", "parser");
      }
      return { documentObject, responseUrl };
    }

    async function fetchTrackerDocument(tracker, pageUrl) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), Tracker.REQUEST_TIMEOUT_MS);
      try {
        return await fetchTrackerDocumentWithSignal(tracker, pageUrl, controller.signal);
      } finally {
        clearTimeout(timeout);
      }
    }

    async function trackerPermissionGranted(tracker) {
      if (!browser.permissions || typeof browser.permissions.contains !== "function") {
        return true;
      }
      return browser.permissions.contains({
        origins: [Tracker.permissionPatternForUrl(tracker.url)]
      });
    }

    async function collectTrackerPages(tracker) {
      const pagination = tracker.pagination || { mode: "none", maxPages: 1 };
      const media = [];
      const mediaUrls = new Set();
      const visited = new Set();
      let currentUrl = tracker.url;
      let pageTitle = tracker.pageTitle;
      let payloadLength = 0;
      let pagesChecked = 0;

      while (currentUrl && pagesChecked < pagination.maxPages && !visited.has(currentUrl)) {
        visited.add(currentUrl);
        const { documentObject, responseUrl } = await fetchTrackerDocument(tracker, currentUrl);
        pagesChecked += 1;
        if (pagesChecked === 1) {
          pageTitle = String(documentObject.title || tracker.pageTitle || tracker.url)
            .trim().slice(0, 300) || tracker.pageTitle;
        }
        const remainingItems = Tracker.MAX_ITEMS_PER_SCAN - media.length;
        const remainingPayload = Core.MAX_BATCH_TOTAL_URL_LENGTH - payloadLength;
        const discovered = Tracker.extractMediaFromDocument(documentObject, responseUrl, {
          maxItems: Math.max(1, remainingItems),
          maxPayloadLength: Math.max(1024, remainingPayload)
        });
        let added = 0;
        for (const item of discovered) {
          if (media.length >= Tracker.MAX_ITEMS_PER_SCAN || mediaUrls.has(item.url)) {
            continue;
          }
          const length = String(item.url || "").length;
          if (payloadLength + length > Core.MAX_BATCH_TOTAL_URL_LENGTH) {
            break;
          }
          mediaUrls.add(item.url);
          media.push(item);
          payloadLength += length;
          added += 1;
        }
        if (media.length >= Tracker.MAX_ITEMS_PER_SCAN || pagination.mode === "none") {
          break;
        }
        if (pagination.mode === "next-link") {
          currentUrl = Tracker.extractNextPageUrl(
            documentObject,
            responseUrl,
            pagination.nextSelector
          );
        } else if (pagination.mode === "url-template") {
          if (pagesChecked > 1 && added === 0) {
            break;
          }
          currentUrl = Tracker.pageUrlFromTemplate(
            pagination.urlTemplate,
            pagesChecked + 1,
            tracker.url
          );
        } else {
          currentUrl = "";
        }
      }
      return { media, pageTitle, pagesChecked };
    }

    function trackerBackoffMinutes(tracker, error, consecutiveErrors) {
      const interval = Math.max(Tracker.MIN_INTERVAL_MINUTES, Number(tracker.intervalMinutes) || 60);
      const exponential = Math.min(24 * 60, 15 * (2 ** Math.min(6, Math.max(0, consecutiveErrors - 1))));
      return Math.min(
        24 * 60,
        Math.max(interval, exponential, Number(error && error.retryAfterMinutes) || 0)
      );
    }

    function finishTrackerRun(id, startedAt, reason, changes, activity) {
      const finishedAt = Date.now();
      return updateStoredTracker(id, (current) => ({
        ...current,
        // A function reads the stored tracker, so settings changed while this
        // run was fetching (for example, a pause) are not overwritten.
        ...(typeof changes === "function" ? changes(current) : changes),
        updatedAt: finishedAt,
        lastDurationMs: Math.max(0, finishedAt - startedAt),
        activity: Tracker.appendActivity(current.activity, {
          startedAt,
          finishedAt,
          durationMs: Math.max(0, finishedAt - startedAt),
          reason,
          ...activity
        })
      }));
    }

    // English text that is stored or sent to a page, which translates it when
    // it is shown. Both forms are whole sentences so the dictionary can match
    // each of them.
    function englishCount(count, singular, plural) {
      return (count === 1 ? singular : plural).replace("{count}", String(count));
    }

    // `message` arrives translated: this background shows it by itself.
    async function notifyTracker(tracker, kind, message) {
      if (!tracker || !browser.notifications || typeof browser.notifications.create !== "function") {
        return;
      }
      const enabled = kind === "matches"
        ? tracker.notifications && tracker.notifications.newMatches
        : tracker.notifications && tracker.notifications.errors;
      if (!enabled) {
        return;
      }
      await browser.notifications.create(`anydownload-tracker:${tracker.id}:${kind}`, {
        type: "basic",
        iconUrl: browser.runtime.getURL("icons/image-downloader-illustrated-v2-96.png"),
        title: kind === "matches"
          ? t("AnyDownload found new media")
          : t("AnyDownload tracker needs attention"),
        message: String(message || "").slice(0, 500)
      });
    }

    function trackerDownloadItems(tracker, media) {
      const date = new Date();
      const usedNames = new Set();
      return media.map((item, index) => {
        const mediaType = item.mediaType === "video" ? "video" : "image";
        const fallback = Core.filenameForMedia(
          item.url,
          index,
          mediaType
        );
        const filename = Templates.render(tracker.filenameTemplate, {
          filename: item.filename || fallback,
          url: item.url,
          pageUrl: tracker.url,
          pageTitle: tracker.pageTitle,
          width: item.width,
          height: item.height,
          mimeType: item.mimeType,
          mediaType,
          index: index + 1,
          date
        }, { usedNames });
        return { ...item, filename };
      });
    }

    async function addTrackerReviewMatches(tracker, entries, pageTitle) {
      return queueTrackerMutation(async () => {
        const current = await loadTrackerReviews();
        const rendered = trackerDownloadItems(
          { ...tracker, pageTitle: pageTitle || tracker.pageTitle },
          entries.map((entry) => entry.item)
        );
        const additions = entries.map((entry, index) => ({
          ...rendered[index],
          sourceFilename: entry.item.filename || Core.filenameForMedia(
            entry.item.url,
            index,
            entry.item.mediaType
          ),
          trackerId: tracker.id,
          fingerprint: entry.fingerprint,
          detectedAt: Date.now(),
          pageTitle: pageTitle || tracker.pageTitle,
          pageUrl: tracker.url
        }));
        const added = Tracker.addReviewItems(current, additions, Date.now());
        await saveTrackerReviews(added.items);
        const acceptedIds = new Set(added.acceptedIds);
        return {
          reviews: added.items,
          acceptedFingerprints: additions
            .filter((item) => acceptedIds.has(`${tracker.id}:${item.fingerprint}`))
            .map((item) => item.fingerprint),
          rejected: added.rejected
        };
      });
    }

    async function refreshPendingTrackerReviews(tracker, entries, pageTitle) {
      if (Tracker.normalizeAction(tracker && tracker.action) !== "review") {
        return new Set();
      }
      const current = await loadTrackerReviews();
      const pending = new Map(current
        .filter((item) => item.trackerId === tracker.id)
        .map((item) => [item.fingerprint, item]));
      const refreshed = entries.filter((entry) => {
        const existing = pending.get(entry.fingerprint);
        return existing && (
          existing.url !== entry.item.url ||
          existing.previewUrl !== String(entry.item.previewUrl || "")
        );
      });
      if (refreshed.length) {
        await addTrackerReviewMatches(tracker, refreshed, pageTitle);
      }
      return new Set(pending.keys());
    }

    async function performTrackerRun(id, reason) {
      const trackers = await loadTrackers();
      const tracker = trackers.find((candidate) => candidate.id === id);
      if (!tracker) {
        throw new Error("This tracker no longer exists.");
      }
      if (reason === "alarm" && !tracker.enabled) {
        return trackerPublicSnapshot(tracker);
      }
      const startedAt = Date.now();
      if (reason === "alarm" && Number(tracker.nextRunAt) > startedAt + 1000) {
        return trackerPublicSnapshot(tracker);
      }
      await updateStoredTracker(id, (current) => ({
        ...current,
        lastRunAt: startedAt,
        nextRunAt: startedAt + current.intervalMinutes * 60000
      }));

      let pagesChecked = 0;
      try {
        if (!await trackerPermissionGranted(tracker)) {
          throw trackerRunError(
            "Website access was removed. Open the tracked page in AnyDownload and grant access again.",
            "permission"
          );
        }
        const collected = await collectTrackerPages(tracker);
        pagesChecked = collected.pagesChecked;
        const pageTitle = collected.pageTitle;
        const matches = collected.media.filter((item) =>
          Filters.matchesSmartFilters(item, tracker.filters) &&
          Tracker.matchesTrackerRules(item, tracker.matching)
        );
        const fingerprintsInDocument = new Set();
        const fingerprinted = [];
        for (const item of matches) {
          const fingerprint = Tracker.mediaFingerprint(item);
          if (!fingerprint || fingerprintsInDocument.has(fingerprint)) {
            continue;
          }
          fingerprintsInDocument.add(fingerprint);
          fingerprinted.push({ item, fingerprint });
        }
        const seen = new Set(tracker.seen);
        const pendingReviewFingerprints = await refreshPendingTrackerReviews(
          tracker,
          fingerprinted,
          pageTitle
        );

        if (!tracker.initialized && !tracker.downloadInitial) {
          const baseline = fingerprinted.map((entry) => entry.fingerprint);
          const finishedAt = Date.now();
          const updated = await finishTrackerRun(id, startedAt, reason, {
            pageTitle,
            initialized: true,
            seen: Tracker.recordSeen(tracker.seen, baseline),
            lastSuccessAt: finishedAt,
            nextRunAt: finishedAt + tracker.intervalMinutes * 60000,
            backoffUntil: 0,
            consecutiveErrors: 0,
            consecutiveAuthorizationErrors: 0,
            autoPausedReason: "",
            lastFound: fingerprinted.length,
            lastDiscovered: 0,
            lastReviewed: 0,
            lastQueued: 0,
            lastPagesChecked: pagesChecked,
            lastError: ""
          }, {
            status: "baseline",
            pagesChecked,
            found: fingerprinted.length,
            discovered: 0,
            reviewed: 0,
            queued: 0,
            message: `Baseline recorded with ${fingerprinted.length} matching item${fingerprinted.length === 1 ? "" : "s"}.`
          });
          return trackerPublicSnapshot(updated);
        }

        const fresh = fingerprinted
          .filter((entry) =>
            !seen.has(entry.fingerprint) && !pendingReviewFingerprints.has(entry.fingerprint)
          )
          .slice(0, tracker.matching.maxDownloadsPerRun);
        if (!fresh.length) {
          const finishedAt = Date.now();
          const updated = await finishTrackerRun(id, startedAt, reason, {
            pageTitle,
            initialized: true,
            lastSuccessAt: finishedAt,
            nextRunAt: finishedAt + tracker.intervalMinutes * 60000,
            backoffUntil: 0,
            consecutiveErrors: 0,
            consecutiveAuthorizationErrors: 0,
            autoPausedReason: "",
            lastFound: fingerprinted.length,
            lastDiscovered: 0,
            lastReviewed: 0,
            lastQueued: 0,
            lastPagesChecked: pagesChecked,
            lastError: ""
          }, {
            status: "success",
            pagesChecked,
            found: fingerprinted.length,
            discovered: 0,
            reviewed: 0,
            queued: 0,
            message: "No unseen matching media was found."
          });
          return trackerPublicSnapshot(updated);
        }

        const alreadyDownloaded = await downloadedFingerprintSet(false, tracker.url, fresh);
        const downloadedFingerprints = fresh
          .map((entry) => entry.fingerprint)
          .filter((fingerprint) => alreadyDownloaded.has(fingerprint));
        const actionable = fresh.filter((entry) => !alreadyDownloaded.has(entry.fingerprint));
        if (!actionable.length) {
          const finishedAt = Date.now();
          const updated = await finishTrackerRun(id, startedAt, reason, {
            pageTitle,
            initialized: true,
            seen: Tracker.recordSeen(tracker.seen, downloadedFingerprints),
            lastSuccessAt: finishedAt,
            nextRunAt: finishedAt + tracker.intervalMinutes * 60000,
            backoffUntil: 0,
            consecutiveErrors: 0,
            consecutiveAuthorizationErrors: 0,
            autoPausedReason: "",
            lastFound: fingerprinted.length,
            lastDiscovered: 0,
            lastReviewed: 0,
            lastQueued: 0,
            lastPagesChecked: pagesChecked,
            lastError: ""
          }, {
            status: "success",
            pagesChecked,
            found: fingerprinted.length,
            discovered: 0,
            reviewed: 0,
            queued: 0,
            message: englishCount(
              downloadedFingerprints.length,
              "{count} unseen tracker match was already downloaded or queued.",
              "{count} unseen tracker matches were already downloaded or queued."
            )
          });
          return trackerPublicSnapshot(updated);
        }

        const action = Tracker.normalizeAction(tracker.action);
        let acceptedFingerprints = [];
        let reviewed = 0;
        let queued = 0;
        let partialError = "";
        let successMessage = "";
        let notificationMessage = "";

        if (action === "notify") {
          acceptedFingerprints = actionable.map((entry) => entry.fingerprint);
          successMessage = englishCount(
            acceptedFingerprints.length,
            "Found {count} new match; notification-only mode queued nothing.",
            "Found {count} new matches; notification-only mode queued nothing."
          );
          notificationMessage = tn(
            acceptedFingerprints.length,
            "{count} new match was found on {page}. Nothing was downloaded.",
            "{count} new matches were found on {page}. Nothing was downloaded.",
            { page: pageTitle }
          );
        } else if (action === "review") {
          const reviewResult = await addTrackerReviewMatches(tracker, actionable, pageTitle);
          acceptedFingerprints = reviewResult.acceptedFingerprints;
          reviewed = acceptedFingerprints.length;
          const rejectedCount = actionable.length - acceptedFingerprints.length;
          partialError = rejectedCount
            ? englishCount(
              rejectedCount,
              "{count} new match could not fit in the review inbox and will be retried.",
              "{count} new matches could not fit in the review inbox and will be retried."
            )
            : "";
          successMessage = partialError || englishCount(
            reviewed,
            "Added {count} new match to review.",
            "Added {count} new matches to review."
          );
          if (reviewed) {
            notificationMessage = tn(
              reviewed,
              "{count} new match is waiting for review from {page}.",
              "{count} new matches are waiting for review from {page}.",
              { page: pageTitle }
            );
          }
        } else {
          const downloadItems = trackerDownloadItems(tracker, actionable.map((entry) => entry.item));
          const queueResult = await enqueueDownloadBatch(validateBatch({
            type: "DOWNLOAD_BATCH",
            folder: tracker.folder,
            saveAs: false,
            incognito: false,
            pageTitle,
            pageUrl: tracker.url,
            items: downloadItems
          }));
          const acceptedIndexes = Array.isArray(queueResult.acceptedIndexes)
            ? queueResult.acceptedIndexes
            : [];
          acceptedFingerprints = acceptedIndexes
            .map((index) => actionable[index] && actionable[index].fingerprint)
            .filter(Boolean);
          if (!queueResult.ok || !acceptedFingerprints.length) {
            throw trackerRunError(
              queueResult.error || "No new tracker matches could be queued.",
              "queue"
            );
          }
          queued = acceptedFingerprints.length;
          partialError = queueResult.failed
            ? englishCount(
              queueResult.failed,
              "{count} new match could not be queued and will be retried.",
              "{count} new matches could not be queued and will be retried."
            )
            : "";
          successMessage = partialError || englishCount(
            queued,
            "Queued {count} new match.",
            "Queued {count} new matches."
          );
          notificationMessage = tn(
            queued,
            "{count} new match was added to Downloads from {page}.",
            "{count} new matches were added to Downloads from {page}.",
            { page: pageTitle }
          );
        }

        const finishedAt = Date.now();
        const updated = await finishTrackerRun(id, startedAt, reason, {
          pageTitle,
          initialized: true,
          seen: Tracker.recordSeen(
            tracker.seen,
            [...downloadedFingerprints, ...acceptedFingerprints]
          ),
          lastSuccessAt: finishedAt,
          nextRunAt: finishedAt + tracker.intervalMinutes * 60000,
          backoffUntil: 0,
          consecutiveErrors: 0,
          consecutiveAuthorizationErrors: 0,
          autoPausedReason: "",
          lastFound: fingerprinted.length,
          lastDiscovered: actionable.length,
          lastReviewed: reviewed,
          lastQueued: queued,
          lastPagesChecked: pagesChecked,
          lastError: partialError
        }, {
          status: partialError ? "partial" : "success",
          pagesChecked,
          found: fingerprinted.length,
          discovered: actionable.length,
          reviewed,
          queued,
          message: successMessage
        });
        if (notificationMessage) {
          await notifyTracker(updated, "matches", notificationMessage).catch(() => undefined);
        }
        return trackerPublicSnapshot(updated);
      } catch (error) {
        const message = error && error.name === "AbortError"
          ? "The tracked page did not respond within 15 seconds."
          : error && error.message ? error.message : String(error);
        const code = error && error.name === "AbortError"
          ? "timeout"
          : String(error && error.trackerCode || "network");
        const consecutiveErrors = tracker.consecutiveErrors + 1;
        const consecutiveAuthorizationErrors = code === "authorization"
          ? tracker.consecutiveAuthorizationErrors + 1
          : 0;
        const shouldAutoPause = code === "permission" ||
          consecutiveAuthorizationErrors >= 3;
        const backoffMinutes = trackerBackoffMinutes(tracker, error, consecutiveErrors);
        const finishedAt = Date.now();
        const nextRunAt = finishedAt + backoffMinutes * 60000;
        const autoPausedReason = shouldAutoPause
          ? code === "permission"
            ? "Site access was removed."
            : "Paused after three consecutive authorization failures."
          : "";
        // Each ending is written out with its leading space so the dictionary
        // the pages use can match the stored sentence.
        const displayMessage = !shouldAutoPause
          ? `${message} Next automatic retry is delayed for ${backoffMinutes} minutes.`
          : code === "permission"
            ? `${message} Site access was removed.`
            : `${message} Paused after three consecutive authorization failures.`;
        const updated = await finishTrackerRun(id, startedAt, reason, (current) => ({
          enabled: shouldAutoPause ? false : current.enabled,
          nextRunAt,
          backoffUntil: shouldAutoPause ? 0 : nextRunAt,
          consecutiveErrors,
          consecutiveAuthorizationErrors,
          autoPausedReason,
          lastFound: 0,
          lastDiscovered: 0,
          lastReviewed: 0,
          lastQueued: 0,
          lastPagesChecked: pagesChecked,
          lastError: displayMessage
        }), {
          status: "error",
          pagesChecked,
          found: 0,
          discovered: 0,
          reviewed: 0,
          queued: 0,
          message: displayMessage
        });
        if (updated && (consecutiveErrors === 1 || shouldAutoPause)) {
          await notifyTracker(updated, "error", `${updated.pageTitle}: ${localize(displayMessage)}`)
            .catch(() => undefined);
        }
        return trackerPublicSnapshot(updated);
      }
    }

    function runTracker(id, reason) {
      const existing = trackerRuns.get(id);
      if (existing) {
        return existing;
      }
      const operation = performTrackerRun(id, reason)
        .then(async (tracker) => {
          if (tracker) {
            await syncTrackerAlarm(tracker);
          }
          return tracker;
        })
        .finally(() => {
          if (trackerRuns.get(id) === operation) {
            trackerRuns.delete(id);
          }
        });
      trackerRuns.set(id, operation);
      return operation;
    }

    async function upsertTracker(message) {
      if (message.incognito) {
        throw new Error("Background trackers are unavailable in private windows.");
      }
      const url = Tracker.normalizePageUrl(message.tracker && message.tracker.url);
      const permissionPattern = Tracker.permissionPatternForUrl(url);
      if (!url || !permissionPattern) {
        throw new Error("The tracked page URL is invalid.");
      }
      if (browser.permissions && typeof browser.permissions.contains === "function" &&
        !await browser.permissions.contains({ origins: [permissionPattern] })) {
        throw new Error("Website access was not granted for this tracker.");
      }
      const stored = await queueTrackerMutation(async () => {
        const trackers = await loadTrackers();
        const existingIndex = trackers.findIndex((tracker) => tracker.url === url);
        if (existingIndex < 0 && trackers.length >= Tracker.MAX_TRACKERS) {
          throw new Error(`AnyDownload supports at most ${Tracker.MAX_TRACKERS} trackers.`);
        }
        const now = Date.now();
        const existing = existingIndex >= 0 ? trackers[existingIndex] : null;
        const id = existing && existing.id || `tracker-${crypto.randomUUID()}`;
        const supplied = message.tracker && typeof message.tracker === "object" ? message.tracker : {};
        const suppliedMatching = Object.prototype.hasOwnProperty.call(supplied, "matching")
          ? supplied.matching
          : Object.prototype.hasOwnProperty.call(supplied, "query")
            ? { ...(existing && existing.matching || {}), includeText: supplied.query }
            : existing && existing.matching;
        const recoveringFromAutoPause = Boolean(existing && existing.autoPausedReason);
        const candidate = Tracker.normalizeTracker({
          ...existing,
          ...supplied,
          id,
          url,
          matching: suppliedMatching,
          seen: existing ? existing.seen : [],
          initialized: existing ? existing.initialized : false,
          createdAt: existing ? existing.createdAt : now,
          updatedAt: now,
          enabled: existing && !recoveringFromAutoPause ? existing.enabled : true,
          backoffUntil: recoveringFromAutoPause ? 0 : existing && existing.backoffUntil,
          consecutiveErrors: recoveringFromAutoPause ? 0 : existing && existing.consecutiveErrors,
          consecutiveAuthorizationErrors: recoveringFromAutoPause
            ? 0
            : existing && existing.consecutiveAuthorizationErrors,
          autoPausedReason: recoveringFromAutoPause ? "" : existing && existing.autoPausedReason,
          nextRunAt: 0
        }, now);
        const requestedPaginationMode = String(
          supplied.pagination && supplied.pagination.mode || ""
        ).toLowerCase();
        if (
          candidate &&
          ["next-link", "url-template"].includes(requestedPaginationMode) &&
          candidate.pagination.mode !== requestedPaginationMode
        ) {
          throw new Error("The pagination settings are invalid or point to a different website.");
        }
        const next = candidate && Tracker.normalizeTracker({
          ...candidate,
          nextRunAt: now + candidate.intervalMinutes * 60000
        }, now);
        if (!next) {
          throw new Error("The tracker settings are invalid.");
        }
        if (existingIndex >= 0) {
          trackers[existingIndex] = next;
        } else {
          trackers.push(next);
        }
        await saveTrackers(trackers);
        return next;
      });
      await syncTrackerAlarm(stored);
      return stored.enabled ? runTracker(stored.id, "save") : trackerPublicSnapshot(stored);
    }

    async function trackerReviewAction(message) {
      const action = String(message && message.action || "");
      const id = String(message && message.id || "").slice(0, 160);
      if (!["approve", "dismiss"].includes(action) || !id) {
        throw new Error("The review action is invalid.");
      }
      const snapshot = await queueTrackerMutation(async () => {
        const reviews = await loadTrackerReviews();
        const review = reviews.find((item) => item.id === id);
        if (!review) {
          throw new Error("This review item no longer exists.");
        }
        if (action === "dismiss") {
          const updated = Tracker.removeReviewItems(reviews, [id]);
          await saveTrackerReviews(updated);
          return { review, tracker: null, reviews: updated };
        }
        const trackers = await loadTrackers();
        const tracker = trackers.find((item) => item.id === review.trackerId);
        if (!tracker) {
          throw new Error("The tracker for this review item no longer exists. Dismiss the item instead.");
        }
        return { review, tracker, reviews };
      });
      if (action === "dismiss") {
        return {
          ok: true,
          action,
          queued: 0,
          reviews: snapshot.reviews.map(trackerReviewPublicSnapshot)
        };
      }

      const alreadyDownloaded = await downloadedFingerprintSet(
        false,
        snapshot.tracker.url,
        [snapshot.review.fingerprint]
      );
      let queueResult = null;
      if (!alreadyDownloaded.has(snapshot.review.fingerprint)) {
        const [approvedItem] = trackerDownloadItems(
          {
            ...snapshot.tracker,
            pageTitle: snapshot.review.pageTitle || snapshot.tracker.pageTitle
          },
          [{
            ...snapshot.review,
            filename: snapshot.review.sourceFilename || snapshot.review.filename
          }]
        );
        queueResult = await enqueueDownloadBatch(validateBatch({
          type: "DOWNLOAD_BATCH",
          folder: snapshot.tracker.folder,
          saveAs: false,
          incognito: false,
          pageTitle: snapshot.review.pageTitle || snapshot.tracker.pageTitle,
          pageUrl: snapshot.tracker.url,
          items: [approvedItem]
        }));
        if (!queueResult.ok || !queueResult.queued) {
          throw new Error(queueResult.error || "The review item could not be queued.");
        }
      }
      const reviews = await queueTrackerMutation(async () => {
        const current = await loadTrackerReviews();
        const updated = Tracker.removeReviewItems(current, [id]);
        await saveTrackerReviews(updated);
        return updated;
      });
      return {
        ok: true,
        action,
        queued: queueResult ? Number(queueResult.queued) || 0 : 0,
        alreadyDownloaded: !queueResult,
        reviews: reviews.map(trackerReviewPublicSnapshot)
      };
    }

    async function trackerMessage(message) {
      if (message.type === "GET_TRACKER") {
        const url = Tracker.normalizePageUrl(message.url);
        const trackers = await loadTrackers();
        const tracker = trackers.find((item) => item.url === url);
        const reviews = tracker ? await loadTrackerReviews() : [];
        const snapshot = trackerPublicSnapshot(tracker);
        return {
          ok: true,
          tracker: snapshot
            ? { ...snapshot, pendingReviewCount: reviews.filter((item) => item.trackerId === tracker.id).length }
            : null
        };
      }
      if (message.type === "GET_TRACKERS") {
        const trackers = await loadTrackers();
        const reviews = await loadTrackerReviews();
        return {
          ok: true,
          trackers: trackers.map((tracker) => ({
            ...trackerPublicSnapshot(tracker),
            pendingReviewCount: reviews.filter((item) => item.trackerId === tracker.id).length
          })),
          reviews: reviews.map(trackerReviewPublicSnapshot),
          maxTrackers: Tracker.MAX_TRACKERS,
          maxReviews: Tracker.MAX_REVIEW_ITEMS
        };
      }
      if (message.type === "UPSERT_TRACKER") {
        return { ok: true, tracker: await trackerSnapshotWithReviewCount(await upsertTracker(message)) };
      }
      if (message.type === "RUN_TRACKER") {
        const id = String(message.id || "");
        return { ok: true, tracker: await trackerSnapshotWithReviewCount(await runTracker(id, "manual")) };
      }
      if (message.type === "SET_TRACKER_ENABLED") {
        const enabled = Boolean(message.enabled);
        const updated = await updateStoredTracker(String(message.id || ""), (current) => ({
          ...current,
          enabled,
          updatedAt: Date.now(),
          nextRunAt: Date.now() + current.intervalMinutes * 60000,
          backoffUntil: enabled ? 0 : current.backoffUntil,
          consecutiveErrors: enabled ? 0 : current.consecutiveErrors,
          consecutiveAuthorizationErrors: enabled ? 0 : current.consecutiveAuthorizationErrors,
          autoPausedReason: enabled ? "" : current.autoPausedReason
        }));
        if (!updated) {
          throw new Error("This tracker no longer exists.");
        }
        await syncTrackerAlarm(updated);
        return { ok: true, tracker: await trackerSnapshotWithReviewCount(updated) };
      }
      if (message.type === "SET_ALL_TRACKERS_ENABLED") {
        const enabled = Boolean(message.enabled);
        const updated = await queueTrackerMutation(async () => {
          const now = Date.now();
          const trackers = (await loadTrackers()).map((tracker) => Tracker.normalizeTracker({
            ...tracker,
            enabled,
            updatedAt: now,
            nextRunAt: now + tracker.intervalMinutes * 60000,
            backoffUntil: enabled ? 0 : tracker.backoffUntil,
            consecutiveErrors: enabled ? 0 : tracker.consecutiveErrors,
            consecutiveAuthorizationErrors: enabled ? 0 : tracker.consecutiveAuthorizationErrors,
            autoPausedReason: enabled ? "" : tracker.autoPausedReason
          }, now));
          await saveTrackers(trackers);
          return trackers;
        });
        await Promise.all(updated.map(syncTrackerAlarm));
        return { ok: true, trackers: updated.map(trackerPublicSnapshot) };
      }
      if (message.type === "DELETE_TRACKER") {
        const id = String(message.id || "");
        await queueTrackerMutation(async () => {
          const trackers = await loadTrackers();
          const reviews = await loadTrackerReviews();
          await Promise.all([
            saveTrackers(trackers.filter((tracker) => tracker.id !== id)),
            saveTrackerReviews(reviews.filter((item) => item.trackerId !== id))
          ]);
        });
        if (browser.alarms) {
          await browser.alarms.clear(trackerAlarmName(id));
        }
        return { ok: true, tracker: null };
      }
      return undefined;
    }

    return {
      loadTrackers, notifyTracker, queueTrackerMutation, reconcileTrackerAlarms,
      restoreTrackerAlarmsIfMissing, runTracker, saveTrackers, syncTrackerAlarm, trackerMessage,
      trackerPermissionGranted, trackerReviewAction
    };
  }

  const api = Object.freeze({ create });
  root.AnyDownloadBackgroundTrackers = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
