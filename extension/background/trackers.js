(function attachBackgroundTrackers(root) {
  "use strict";

  // Page trackers: stored trackers and their alarms, runs that fetch the
  // tracked pages, review lists, notifications and automatic downloads.
  function create(deps) {
    const { downloadedFingerprintSet, enqueueDownloadBatch, validateBatch } = deps;
    const Core = globalThis.ImageDownloaderCore;
    const Filters = globalThis.ImageDownloaderFilters;
    const Gallery = globalThis.AnyDownloadGallery;
    const Sites = globalThis.AnyDownloadSites;
    const Templates = globalThis.ImageDownloaderTemplates;
    const Tracker = globalThis.AnyDownloadTracker;
    const { t, tn, localize } = globalThis.AnyDownloadI18n;
    // Firefox stops an idle background page after 30 seconds; a check of
    // several pages can take longer.
    const KEEP_ALIVE_MS = 20 * 1000;
    const LISTING_RETRY_MS = 2000;
    const LISTING_PAGE_PAUSE_MS = 250;
    const LISTING_RATE_LIMIT_MS = 60 * 1000;
    const LISTING_RATE_LIMIT_RETRIES = 2;
    // These failures say nothing about the page: they are tried again soon,
    // and only one that comes back is worth a notification.
    const PASSING_ERRORS = ["network", "timeout", "server"];
    const PASSING_RETRY_MINUTES = 5;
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

    async function fetchTrackerHtmlWithSignal(tracker, pageUrl, signal) {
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
      return { html: Tracker.decodeHtml(bytes, contentType), responseUrl };
    }

    async function fetchTrackerHtml(tracker, pageUrl) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), Tracker.REQUEST_TIMEOUT_MS);
      try {
        return await fetchTrackerHtmlWithSignal(tracker, pageUrl, controller.signal);
      } finally {
        clearTimeout(timeout);
      }
    }

    function parseTrackerHtml(html) {
      if (typeof DOMParser !== "function") {
        throw trackerRunError("Firefox could not initialize the tracker HTML parser.", "parser");
      }
      const documentObject = new DOMParser().parseFromString(html, "text/html");
      if (!documentObject || !documentObject.documentElement) {
        throw trackerRunError("Firefox could not parse the tracked page.", "parser");
      }
      return documentObject;
    }

    async function fetchTrackerDocument(tracker, pageUrl) {
      const { html, responseUrl } = await fetchTrackerHtml(tracker, pageUrl);
      return { documentObject: parseTrackerHtml(html), responseUrl };
    }

    // The page as an open tab of the same website gets it, or "". A website
    // that checks its visitors lets that tab read what it refuses to a request
    // of the background page.
    async function fetchThroughOpenTab(pageUrl) {
      if (!browser.tabs || typeof browser.tabs.query !== "function" || !browser.scripting) {
        return "";
      }
      try {
        const { origin } = new URL(pageUrl);
        const tabs = await browser.tabs.query({ url: Tracker.permissionPatternForUrl(pageUrl) });
        const tab = tabs.find((candidate) => !candidate.incognito && !candidate.discarded &&
          candidate.status === "complete" && new URL(candidate.url).origin === origin);
        if (!tab) {
          return "";
        }
        const results = await browser.scripting.executeScript({
          target: { tabId: tab.id }, func: Gallery.fetchPage, args: [pageUrl, tab.url]
        });
        const page = results && results[0] && results[0].result;
        return page && typeof page.html === "string" ? page.html : "";
      } catch (_error) {
        // The tab was closed or left the page; the caller reports the refusal.
        return "";
      }
    }

    function pause(milliseconds) {
      return new Promise((resolve) => setTimeout(resolve, milliseconds));
    }

    // One page of a listing: { html, items, nextUrl }. `walk.refused` is set
    // once the website refused the background, which is then not tried again
    // for the other pages of this check.
    async function readListingPage(tracker, listing, url, walk) {
      if (!walk.refused) {
        try {
          const { html } = await fetchTrackerHtml(tracker, url);
          const page = await listing.readPage({ url, html });
          if (page.listing) {
            return { html, ...page };
          }
        } catch (error) {
          if (!error || error.trackerCode !== "authorization") {
            throw error;
          }
        }
        walk.refused = true;
      }
      const html = await fetchThroughOpenTab(url);
      const page = html ? await listing.readPage({ url, html }) : null;
      if (page && page.listing) {
        return { html, ...page };
      }
      // Not an authorization failure, which pauses the tracker after three:
      // the next check works again once the website let a tab in.
      throw trackerRunError(
        `${listing.site} did not show its files to the tracker. Open the tracked page in a tab, wait until it loads and leave it open; the next check will use it.`,
        "refused"
      );
    }

    // A lost connection is tried again once. A website that limits requests in
    // the middle of a listing gets a minute's rest, unless it asks for more.
    async function readListingPagePatiently(tracker, listing, url, walk) {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await readListingPage(tracker, listing, url, walk);
        } catch (error) {
          const code = error && error.trackerCode;
          const limited = code === "rate_limited" && url !== listing.url && error.retryAfterMinutes <= 1;
          if (limited ? attempt > LISTING_RATE_LIMIT_RETRIES : code && code !== "server" || attempt > 1) {
            throw error;
          }
          await pause(limited ? LISTING_RATE_LIMIT_MS : LISTING_RETRY_MS);
        }
      }
    }

    // Reads a listing with its site's collector, from the first page on:
    //   media    files no earlier check has seen, and the others it met
    //   old      fingerprints to remember without reporting them
    //
    // The first check reads the whole listing. After it, a listing that starts
    // with its newest files is read up to the first page without an unseen
    // file; any other listing is read whole each time.
    async function collectTrackerListing(tracker, listing) {
      const seen = new Set(tracker.seen);
      const review = Tracker.normalizeAction(tracker.action) === "review" ? await loadTrackerReviews() : [];
      for (const item of review) {
        if (item.trackerId === tracker.id) {
          seen.add(item.fingerprint);
        }
      }
      // A tracker from before its site had a collector remembers thumbnails,
      // and only those of the pages it was told to read.
      const upgrade = tracker.initialized && tracker.listingUrl !== listing.url;
      // Only where it checked this very page can it tell new files from old.
      const comparable = listing.newestFirst && tracker.url === listing.url;
      const known = (item, fingerprint) => seen.has(fingerprint) ||
        upgrade && seen.has(Tracker.mediaFingerprint({ url: item.previewUrl }));
      const media = [];
      const old = [];
      const fingerprints = new Set();
      const visited = new Set();
      const walk = { refused: false };
      let pageTitle = tracker.pageTitle;
      let pagesChecked = 0;
      let metKnown = false;
      let url = listing.url;
      while (url && !visited.has(url) && pagesChecked < Tracker.MAX_LISTING_PAGES && fingerprints.size < Tracker.MAX_SEEN) {
        visited.add(url);
        if (pagesChecked) {
          await pause(LISTING_PAGE_PAUSE_MS);
        }
        const page = await readListingPagePatiently(tracker, listing, url, walk);
        pagesChecked += 1;
        if (pagesChecked === 1) {
          pageTitle = String(parseTrackerHtml(page.html).title || "").trim().slice(0, 300) || tracker.pageTitle;
        }
        let unseen = 0;
        for (const item of page.items) {
          const fingerprint = Tracker.mediaFingerprint(item);
          if (!fingerprint || fingerprints.has(fingerprint)) {
            continue;
          }
          if (fingerprints.size >= Tracker.MAX_SEEN) {
            // More than a tracker can remember would be new at every check.
            break;
          }
          fingerprints.add(fingerprint);
          const wasKnown = known(item, fingerprint);
          metKnown = metKnown || wasKnown;
          unseen += wasKnown ? 0 : 1;
          // What such an older tracker never saw below a file it did see
          // was there before, not new.
          if (upgrade && (metKnown || !comparable)) {
            old.push(fingerprint);
          } else {
            media.push(item);
          }
        }
        if (listing.newestFirst && tracker.initialized && !upgrade && page.items.length && !unseen) {
          break;
        }
        url = page.nextUrl;
      }
      if (upgrade && !metKnown) {
        // Nothing in common with what it remembers: start from here.
        old.push(...media.splice(0).map((item) => Tracker.mediaFingerprint(item)));
      }
      return { media, old, pageTitle, pagesChecked, listing };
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
      const listing = Sites.trackedListing(tracker.url);
      if (listing) {
        return collectTrackerListing(tracker, listing);
      }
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
      return { media, old: [], pageTitle, pagesChecked, listing: null };
    }

    function trackerBackoffMinutes(tracker, error, code, consecutiveErrors) {
      const interval = Math.max(Tracker.MIN_INTERVAL_MINUTES, Number(tracker.intervalMinutes) || 60);
      const factor = 2 ** Math.min(6, Math.max(0, consecutiveErrors - 1));
      const delay = PASSING_ERRORS.includes(code)
        ? Math.min(interval, PASSING_RETRY_MINUTES * factor)
        : Math.max(interval, 15 * factor);
      return Math.min(24 * 60, Math.max(delay, Number(error && error.retryAfterMinutes) || 0));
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
      if (reason === "alarm" && globalThis.navigator && globalThis.navigator.onLine === false) {
        // Firefox has no network, which is no failure of the page.
        return trackerPublicSnapshot(await updateStoredTracker(id, (current) => ({
          ...current,
          nextRunAt: startedAt + PASSING_RETRY_MINUTES * 60000
        })));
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
        const { listing } = collected;
        // A listing does not say how large its files are.
        const filters = listing
          ? { ...tracker.filters, minWidth: 0, minHeight: 0, orientation: "any" }
          : tracker.filters;
        const matches = collected.media.filter((item) =>
          Filters.matchesSmartFilters(item, filters) &&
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
        // The files of a listing that match nothing are remembered as well: the
        // next check stops at the first page it knows in full.
        const settled = listing
          ? [...collected.old, ...collected.media.map(Tracker.mediaFingerprint)
            .filter((fingerprint) => fingerprint && !fingerprintsInDocument.has(fingerprint))]
          : [];
        const remember = (fingerprints) => ({
          seen: Tracker.recordSeen(tracker.seen, [...fingerprints, ...settled]),
          listingUrl: listing ? listing.url : ""
        });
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
            ...remember(baseline),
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

        const unseen = fingerprinted.filter((entry) =>
          !seen.has(entry.fingerprint) && !pendingReviewFingerprints.has(entry.fingerprint)
        );
        // Of more files than one check may take, the oldest go first where the
        // newest are listed first: the rest is on top when the next check comes.
        const fresh = listing && listing.newestFirst
          ? unseen.reverse().slice(0, tracker.matching.maxDownloadsPerRun)
          : unseen.slice(0, tracker.matching.maxDownloadsPerRun);
        if (!fresh.length) {
          const finishedAt = Date.now();
          const updated = await finishTrackerRun(id, startedAt, reason, {
            pageTitle,
            initialized: true,
            ...(listing ? remember([]) : {}),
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
            ...remember(downloadedFingerprints),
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

        // The tracker may have been deleted or turned off while its pages were
        // read; then nothing more is added or downloaded for it.
        const current = (await loadTrackers()).find((candidate) => candidate.id === id);
        if (!current || (!current.enabled && reason !== "manual")) {
          return trackerPublicSnapshot(current);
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
          ...remember([...downloadedFingerprints, ...acceptedFingerprints]),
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
        const backoffMinutes = trackerBackoffMinutes(tracker, error, code, consecutiveErrors);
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
        const announce = PASSING_ERRORS.includes(code)
          ? consecutiveErrors === 2
          : consecutiveErrors === 1 || (consecutiveErrors === 2 && !tracker.lastError.startsWith(message));
        if (updated && (announce || shouldAutoPause)) {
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
      const keepAlive = setInterval(() => {
        Promise.resolve(browser.runtime.getPlatformInfo && browser.runtime.getPlatformInfo()).catch(() => undefined);
      }, KEEP_ALIVE_MS);
      const operation = performTrackerRun(id, reason)
        .then(async (tracker) => {
          if (tracker) {
            await syncTrackerAlarm(tracker);
          }
          return tracker;
        })
        .finally(() => {
          clearInterval(keepAlive);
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
          listingUrl: existing ? existing.listingUrl : "",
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

    // Queues the approved items of one tracker as one batch. Each file is named
    // the way a single approval names it. Returns the error of every item the
    // queue did not take, by item id.
    async function queueApprovedReviews(tracker, reviews) {
      const done = await downloadedFingerprintSet(
        false,
        tracker.url,
        reviews.map((review) => review.fingerprint)
      );
      const waiting = reviews.filter((review) => !done.has(review.fingerprint));
      const errors = new Map();
      if (!waiting.length) {
        return { queued: 0, errors };
      }
      let result;
      try {
        result = await enqueueDownloadBatch(validateBatch({
          type: "DOWNLOAD_BATCH",
          folder: tracker.folder,
          saveAs: false,
          incognito: false,
          pageTitle: waiting[0].pageTitle || tracker.pageTitle,
          pageUrl: tracker.url,
          items: waiting.map((review) => trackerDownloadItems(
            { ...tracker, pageTitle: review.pageTitle || tracker.pageTitle },
            [{ ...review, filename: review.sourceFilename || review.filename }]
          )[0])
        }));
      } catch (error) {
        result = { error: String(error && error.message || error) };
      }
      const accepted = new Set(result.acceptedIndexes);
      waiting.forEach((review, index) => {
        if (!accepted.has(index)) {
          const failure = (result.errors || []).find((entry) => entry.index === index);
          errors.set(review.id, failure && failure.error || result.error ||
            result.errors && result.errors[0] && result.errors[0].error ||
            "The review item could not be queued.");
        }
      });
      return { queued: Number(result.queued) || 0, errors };
    }

    // Takes one `id` or a list of `ids`. What could not be done stays in the
    // inbox and is listed in `failed`; a single `id` that failed is an error.
    async function trackerReviewAction(message) {
      const action = String(message && message.action || "");
      const single = !Array.isArray(message && message.ids);
      const ids = [...new Set((single ? [message && message.id] : message.ids)
        .map((id) => String(id || "").slice(0, 160))
        .filter(Boolean))];
      if (!["approve", "dismiss"].includes(action) || !ids.length || ids.length > Tracker.MAX_REVIEW_ITEMS) {
        throw new Error("The review action is invalid.");
      }
      const errors = new Map();
      const found = await queueTrackerMutation(async () => {
        const reviews = await loadTrackerReviews();
        const byId = new Map(reviews.map((item) => [item.id, item]));
        for (const id of ids) {
          if (!byId.has(id)) {
            errors.set(id, "This review item no longer exists.");
          }
        }
        if (action === "dismiss" && errors.size < ids.length) {
          const updated = Tracker.removeReviewItems(reviews, ids);
          await saveTrackerReviews(updated);
          return { reviews: updated };
        }
        return { reviews, byId, trackers: action === "approve" ? await loadTrackers() : [] };
      });

      let queued = 0;
      let reviews = found.reviews;
      if (action === "approve") {
        const byTracker = new Map();
        for (const id of ids.filter((candidate) => !errors.has(candidate))) {
          const review = found.byId.get(id);
          const approved = byTracker.get(review.trackerId) || [];
          approved.push(review);
          byTracker.set(review.trackerId, approved);
        }
        for (const [trackerId, approved] of byTracker) {
          const tracker = found.trackers.find((item) => item.id === trackerId);
          if (!tracker) {
            for (const review of approved) {
              errors.set(review.id, "The tracker for this review item no longer exists. Dismiss the item instead.");
            }
            continue;
          }
          const result = await queueApprovedReviews(tracker, approved);
          queued += result.queued;
          for (const [id, error] of result.errors) {
            errors.set(id, error);
          }
        }
        const finished = ids.filter((id) => !errors.has(id));
        if (finished.length) {
          reviews = await queueTrackerMutation(async () => {
            const updated = Tracker.removeReviewItems(await loadTrackerReviews(), finished);
            await saveTrackerReviews(updated);
            return updated;
          });
        }
      }
      if (single && errors.size) {
        throw new Error(errors.get(ids[0]));
      }
      return {
        ok: true,
        action,
        queued,
        alreadyDownloaded: action === "approve" && queued < ids.length - errors.size,
        failed: Array.from(errors, ([id, error]) => ({ id, error })),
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
