(function initializeDownloadBackground() {
  "use strict";

  const Tracker = globalThis.AnyDownloadTracker;
  const DownloadLedger = globalThis.AnyDownloadLedger;
  const Gallery = globalThis.AnyDownloadGallery;
  const DownloadQueue = globalThis.ImageDownloaderDownloadQueue;
  // Only text this background shows by itself (notifications, menu titles) is
  // translated here. Text in message replies and stored records stays English
  // and is translated by the page that shows it.
  const { t, localize } = globalThis.AnyDownloadI18n;
  const QUEUE_RETRY_ALARM_PREFIX = "anydownload-queue-retry:";
  const DOWNLOADS_NOTIFICATION_PREFIX = "anydownload-downloads:";
  const MANAGER_TAB_STORAGE_PREFIX = "imageManagerTab:";
  const MENU_IDS = Object.freeze({
    root: "anydownload-image-actions",
    download: "anydownload-download-image",
    preview: "anydownload-preview-image",
    ignore: "anydownload-ignore-image",
    separator: "anydownload-image-separator",
    open: "anydownload-open-popup"
  });
  const badgeTimers = new Map();
  const managerTabQueues = new Map();
  let cloudSync = null;

  function acknowledgeMenuCreation() {
    // Reading lastError prevents duplicate-ID errors from becoming uncaught when
    // a non-persistent background page wakes and the persisted menus still exist.
    void browser.runtime.lastError;
  }

  function createContextMenus() {
    if (!browser.menus || typeof browser.menus.create !== "function") {
      return;
    }
    const common = { contexts: ["image", "video"] };
    const entries = [
      { id: MENU_IDS.root, title: "AnyDownload", ...common },
      {
        id: MENU_IDS.download,
        parentId: MENU_IDS.root,
        title: t("Download media"),
        ...common
      },
      {
        id: MENU_IDS.preview,
        parentId: MENU_IDS.root,
        title: t("Preview media"),
        ...common
      },
      {
        id: MENU_IDS.ignore,
        parentId: MENU_IDS.root,
        title: t("Ignore media on this site"),
        ...common
      },
      {
        id: MENU_IDS.separator,
        parentId: MENU_IDS.root,
        type: "separator",
        ...common
      },
      {
        id: MENU_IDS.open,
        parentId: MENU_IDS.root,
        title: t("Open media list…"),
        ...common
      }
    ];
    for (const entry of entries) {
      browser.menus.create(entry, acknowledgeMenuCreation);
    }
  }

  async function rebuildContextMenus() {
    if (!browser.menus || typeof browser.menus.removeAll !== "function") {
      return;
    }
    await browser.menus.removeAll();
    createContextMenus();
  }

  function managerTabStorageKey(incognito) {
    return `${MANAGER_TAB_STORAGE_PREFIX}${incognito ? "private" : "normal"}`;
  }

  function managerTabUrl(sourceTabId) {
    const launch = encodeURIComponent(createPreviewId());
    return browser.runtime.getURL(
      `popup/popup.html?sourceTabId=${encodeURIComponent(String(sourceTabId))}&launch=${launch}`
    );
  }

  function openManagerTab(tab, collectGallery) {
    if (!tab || !Number.isInteger(tab.id)) {
      return Promise.reject(new Error("Firefox did not identify the source tab."));
    }

    const incognito = Boolean(tab.incognito);
    const storageKey = managerTabStorageKey(incognito);
    const previous = managerTabQueues.get(storageKey) || Promise.resolve();
    const queued = previous.catch(() => undefined).then(async () => {
      const url = managerTabUrl(tab.id) + (collectGallery ? "&collect=1" : "");
      let stored = null;
      try {
        const values = await browser.storage.session.get(storageKey);
        stored = values && values[storageKey];
      } catch (_error) {
        // Session storage is an optimization; a fresh tab can still open.
      }

      if (stored && Number.isInteger(stored.tabId)) {
        try {
          const managerTab = await browser.tabs.get(stored.tabId);
          if (Boolean(managerTab.incognito) === incognito &&
              managerTab.windowId === tab.windowId &&
              managerTab.url.startsWith(browser.runtime.getURL("popup/popup.html?"))) {
            await browser.tabs.update(managerTab.id, { active: true, url });
            return { reused: true, tabId: managerTab.id };
          }
        } catch (_error) {
          // The saved tab may have closed; open a replacement below.
        }
      }

      const createProperties = { active: true, url };
      if (Number.isInteger(tab.windowId)) {
        createProperties.windowId = tab.windowId;
      }
      const managerTab = await browser.tabs.create(createProperties);
      await browser.storage.session.set({
        [storageKey]: { tabId: managerTab.id }
      }).catch(() => undefined);
      return { reused: false, tabId: managerTab.id };
    });

    managerTabQueues.set(storageKey, queued);
    queued.finally(() => {
      if (managerTabQueues.get(storageKey) === queued) {
        managerTabQueues.delete(storageKey);
      }
    }).catch(() => undefined);
    return queued;
  }

  function showActionFeedback(tabId, success) {
    if (!Number.isInteger(tabId) || !browser.action) {
      return;
    }
    const previousTimer = badgeTimers.get(tabId);
    if (previousTimer) {
      clearTimeout(previousTimer);
    }
    Promise.all([
      browser.action.setBadgeBackgroundColor({
        tabId,
        color: success ? "#087443" : "#b42318"
      }),
      browser.action.setBadgeText({ tabId, text: success ? "✓" : "!" })
    ]).catch(() => undefined);
    const timer = setTimeout(() => {
      badgeTimers.delete(tabId);
      browser.action.setBadgeText({ tabId, text: "" }).catch(() => undefined);
    }, 2500);
    badgeTimers.set(tabId, timer);
  }

  // The background's parts (background/*.js), created in this order, each with
  // what it uses from this file and from the parts before it. Only this file
  // registers listeners, all of them while it first runs.
  const Sources = globalThis.AnyDownloadBackgroundSources.create();
  const {
    dataUrlToObjectUrl, downloadHeadersForSource, isStreamingVideoManifestUrl, isYouTubeVideoPageUrl,
    normalizedMediaUrl, preferredFilenameForMedia, resolveQueueMediaUrl, retainObjectUrlUntilFinished,
    safeContextMedia, settleRetainedDownloadFromChange, validateBatch, youtubeQueueTaskDetails
  } = Sources;
  const Records = globalThis.AnyDownloadBackgroundRecords.create({
    resumeStoredQueues: (...args) => resumeStoredQueues(...args)
  });
  const {
    currentDownloadSession, downloadRoutes, downloadSettingsMessage, forgetChangedLedger,
    ledgerIdentityForQueueTask, loadDownloadLedger, loadDownloadSettings, randomToken, rememberDownloadRoute,
    saveDownloadLedger
  } = Records;
  const Queue = globalThis.AnyDownloadBackgroundQueue.create({
    cloudSyncRuntime, currentDownloadSession, dataUrlToObjectUrl, downloadHeadersForSource, downloadRoutes,
    DOWNLOADS_NOTIFICATION_PREFIX, ledgerIdentityForQueueTask, loadDownloadLedger, loadDownloadSettings,
    QUEUE_RETRY_ALARM_PREFIX, rememberDownloadRoute, resolveQueueMediaUrl, retainObjectUrlUntilFinished,
    saveDownloadLedger, youtubeQueueTaskDetails
  });
  const {
    discardPartialFile, discardWaitingPartialFiles, enqueueDownloadBatch, forgetPrivateQueue, handleQueuedDownloadChange,
    persistQueueLocked, pumpQueueLocked, queueOperation, queueTaskIds, reconcileQueueLocked,
    recordCompletedLedgerTasksLocked, resumeStoredQueues, storageOperation, wakeQueueRetries
  } = Queue;
  const Dashboard = globalThis.AnyDownloadBackgroundDashboard.create({
    currentDownloadSession, discardPartialFile, discardWaitingPartialFiles, ledgerIdentityForQueueTask,
    loadDownloadLedger, persistQueueLocked, pumpQueueLocked, queueOperation, queueTaskIds, randomToken, reconcileQueueLocked,
    recordCompletedLedgerTasksLocked
  });
  const {
    downloadedFingerprintSet, downloadQueueAction, getDownloadDashboard, getMediaDownloadStatuses
  } = Dashboard;
  const ContextMedia = globalThis.AnyDownloadBackgroundContextMedia.create({
    enqueueDownloadBatch, isStreamingVideoManifestUrl, isYouTubeVideoPageUrl, MENU_IDS, normalizedMediaUrl,
    preferredFilenameForMedia, safeContextMedia, showActionFeedback, storageOperation, validateBatch
  });
  const { createPreviewId, handleImageMenuClick } = ContextMedia;
  const Trackers = globalThis.AnyDownloadBackgroundTrackers.create({
    downloadedFingerprintSet, enqueueDownloadBatch, validateBatch
  });
  const {
    loadTrackers, notifyTracker, queueTrackerMutation, reconcileTrackerAlarms, restoreTrackerAlarmsIfMissing,
    runTracker, saveTrackers, syncTrackerAlarm, trackerMessage, trackerPermissionGranted, trackerReviewAction
  } = Trackers;
  const Galleries = globalThis.AnyDownloadBackgroundGalleries.create();
  const { migrateSiteGalleries, siteGalleryMessage } = Galleries;
  const FollowUps = globalThis.AnyDownloadBackgroundFollowUps.create({ enqueueDownloadBatch, validateBatch });
  const { followUpGranted, followUpMessage } = FollowUps;

  if (browser.storage && browser.storage.onChanged) {
    browser.storage.onChanged.addListener(forgetChangedLedger);
  }

  browser.downloads.onChanged.addListener((change) => {
    settleRetainedDownloadFromChange(change);
    return handleQueuedDownloadChange(change).catch((error) => {
      console.error("AnyDownload could not update its download queue.", error);
    });
  });

  // The started cloud runtime; normal storage operations wait for its recovery.
  function cloudSyncRuntime() {
    return cloudSync;
  }

  if (globalThis.AnyDownloadCloudRuntime) {
    cloudSync = globalThis.AnyDownloadCloudRuntime.start(browser, {
      withStorageLock: (callback) => storageOperation(false, callback)
    });
  }

  browser.runtime.onInstalled.addListener(() =>
    rebuildContextMenus().catch((error) => {
      console.error("AnyDownload could not rebuild its media context menu.", error);
    }).finally(() => Promise.all([
      resumeStoredQueues(),
      reconcileTrackerAlarms(),
      migrateSiteGalleries()
    ]))
  );

  if (browser.runtime.onStartup && typeof browser.runtime.onStartup.addListener === "function") {
    browser.runtime.onStartup.addListener(() => Promise.all([
      // Firefox keeps the menus of a non-persistent background between
      // sessions with the titles they were created with. Recreate them so a
      // changed Firefox language shows up after the restart it requires.
      rebuildContextMenus().catch((error) => {
        console.error("AnyDownload could not rebuild its media context menu.", error);
      }),
      resumeStoredQueues(),
      reconcileTrackerAlarms(),
      migrateSiteGalleries()
    ]));
  }

  if (browser.alarms && browser.alarms.onAlarm) {
    browser.alarms.onAlarm.addListener((alarm) => {
      const name = String(alarm && alarm.name || "");
      if (name.startsWith(QUEUE_RETRY_ALARM_PREFIX)) {
        const target = name.slice(QUEUE_RETRY_ALARM_PREFIX.length);
        if (target !== "normal" && target !== "private") {
          return undefined;
        }
        // Returning the promise keeps the woken background alive for the pump.
        return wakeQueueRetries(target === "private");
      }
      if (!name.startsWith(Tracker.ALARM_PREFIX)) {
        return undefined;
      }
      const id = name.slice(Tracker.ALARM_PREFIX.length);
      return runTracker(id, "alarm").catch((error) => {
        console.error("AnyDownload tracker run failed.", error);
      });
    });
  }

  async function openDownloadsPage(incognito) {
    const details = { active: true, url: browser.runtime.getURL("history/history.html") };
    if (incognito && typeof browser.tabs.query === "function") {
      // A private batch lives in the private queue, which only a page in a
      // private window shows. Without one, fall back to the current window.
      try {
        const tabs = await browser.tabs.query({ active: true });
        const privateTab = (tabs || []).find((candidate) =>
          candidate && candidate.incognito && Number.isInteger(candidate.windowId));
        if (privateTab) {
          details.windowId = privateTab.windowId;
        }
      } catch (_error) {
        // Open in the current window instead.
      }
    }
    await browser.tabs.create(details);
  }

  // Keyboard shortcuts (manifest "commands"). Firefox opens the popup and the
  // Sidebar itself; these two open a tab. A shortcut counts as the user
  // invoking the extension on the active tab, as a toolbar click does.
  if (browser.commands && browser.commands.onCommand) {
    browser.commands.onCommand.addListener((command, commandTab) => {
      const activeTab = commandTab && Number.isInteger(commandTab.id)
        ? Promise.resolve(commandTab)
        : browser.tabs.query({ active: true, currentWindow: true }).then((tabs) => tabs && tabs[0]);
      if (command === "open-manager") {
        return activeTab.then((tab) => openManagerTab(tab)).catch((error) => {
          console.error("AnyDownload could not open the media manager.", error);
        });
      }
      if (command === "open-downloads") {
        return activeTab.catch(() => null)
          .then((tab) => openDownloadsPage(Boolean(tab && tab.incognito)))
          .catch((error) => {
            console.error("AnyDownload could not open Downloads.", error);
          });
      }
      return undefined;
    });
  }

  if (browser.notifications && browser.notifications.onClicked) {
    browser.notifications.onClicked.addListener((notificationId) => {
      const id = String(notificationId || "");
      let opened;
      if (id.startsWith("anydownload-tracker:")) {
        const url = browser.runtime.getURL("tracking/tracking.html");
        opened = browser.tabs.create({ active: true, url });
      } else if (id.startsWith(DOWNLOADS_NOTIFICATION_PREFIX)) {
        opened = openDownloadsPage(
          id.startsWith(`${DOWNLOADS_NOTIFICATION_PREFIX}private:`)
        );
      } else {
        return undefined;
      }
      return opened.then(() =>
        browser.notifications.clear(notificationId).catch(() => undefined)
      ).catch(() => undefined);
    });
  }

  if (browser.permissions && browser.permissions.onRemoved) {
    browser.permissions.onRemoved.addListener(() => {
      queueTrackerMutation(async () => {
        const trackers = await loadTrackers();
        const updated = [];
        const paused = [];
        for (const tracker of trackers) {
          const granted = await trackerPermissionGranted(tracker).catch(() => true);
          if (granted) {
            updated.push(tracker);
            continue;
          }
          if (!tracker.enabled && tracker.autoPausedReason === "Site access was removed.") {
            updated.push(tracker);
            continue;
          }
          const now = Date.now();
          const message = "Website access was removed. Open the tracked page in AnyDownload and grant access again.";
          const next = Tracker.normalizeTracker({
            ...tracker,
            enabled: false,
            autoPausedReason: "Site access was removed.",
            lastError: message,
            backoffUntil: 0,
            consecutiveErrors: tracker.consecutiveErrors + 1,
            consecutiveAuthorizationErrors: 0,
            lastRunAt: now,
            lastDurationMs: 0,
            updatedAt: now,
            activity: Tracker.appendActivity(tracker.activity, {
              startedAt: now,
              finishedAt: now,
              durationMs: 0,
              reason: "permission",
              status: "error",
              pagesChecked: 0,
              found: 0,
              queued: 0,
              message
            })
          }, now);
          updated.push(next);
          paused.push(next);
        }
        if (paused.length) {
          // Unrelated permission removals must not rewrite every tracker and
          // wake each open tracking page through storage.onChanged.
          await saveTrackers(updated);
        }
        return { updated: paused, paused };
      }).then(({ updated, paused }) => Promise.all([
        ...updated.map(syncTrackerAlarm),
        ...paused.map((tracker) =>
          notifyTracker(tracker, "error", `${tracker.pageTitle}: ${localize(tracker.lastError)}`))
      ])).catch((error) => {
        console.error("AnyDownload could not reconcile removed tracker permissions.", error);
      });
    });
  }

  // The menu has no page of its own to say what went wrong. The message names
  // no file: it may come from a private window.
  function announceMenuError(tab, error) {
    showActionFeedback(tab && tab.id, false);
    if (!browser.notifications || typeof browser.notifications.create !== "function") {
      return;
    }
    Promise.resolve(browser.notifications.create("anydownload-menu-error", {
      type: "basic",
      iconUrl: browser.runtime.getURL("icons/image-downloader-illustrated-v2-96.png"),
      title: "AnyDownload",
      message: localize(String(error && error.message || error).slice(0, 500))
    })).catch(() => undefined);
  }

  if (browser.menus && browser.menus.onClicked) {
    browser.menus.onClicked.addListener((info, tab) => {
      if (info.menuItemId === MENU_IDS.open) {
        return openManagerTab(tab).then(() => {
          showActionFeedback(tab && tab.id, true);
        }).catch((error) => {
          console.error("AnyDownload could not open its media tab.", error);
          announceMenuError(tab, error);
        });
      }
      if (![MENU_IDS.download, MENU_IDS.preview, MENU_IDS.ignore].includes(info.menuItemId)) {
        return undefined;
      }
      return handleImageMenuClick(info, tab).catch((error) => {
        console.error("AnyDownload media action failed.", error);
        announceMenuError(tab, error);
      });
    });
  }

  // Firefox keeps session storage until it quits, not until the private
  // windows close. When the last of them closes, what they left here goes:
  // the private queue, completed-download ledger, saved galleries and ignore
  // rules, the private manager tab's record, private streaming jobs and the
  // streams caught in private tabs. Batches that have not ended go as well:
  // Firefox drops private downloads with the last window. A background that
  // was stopped before it could do this does it when it starts again.
  async function forgetPrivateWindowData() {
    const windows = await browser.windows.getAll();
    if (windows.some((window) => window && window.incognito)) {
      return false;
    }
    await forgetPrivateQueue();
    const session = browser.storage.session;
    const keys = typeof session.getKeys === "function" ? await session.getKeys() : Object.keys(await session.get(null));
    const privateKeys = keys.filter((key) => key === DownloadLedger.STORAGE_KEY ||
      key === MANAGER_TAB_STORAGE_PREFIX + "private" || key.startsWith("ignoredImage:") ||
      key === Gallery.LEGACY_STORAGE_KEY || key === Gallery.INDEX_KEY || key.startsWith(Gallery.SITE_KEY_PREFIX));
    if (privateKeys.length) {
      await session.remove(privateKeys);
    }
    const streamJobs = globalThis.AnyDownloadStreamJobStore;
    await Promise.all([
      streamJobs && typeof streamJobs.clear === "function" ? streamJobs.clear(true, true) : null,
      globalThis.AnyDownloadStreamCatcher ? globalThis.AnyDownloadStreamCatcher.forgetPrivateTabs() : null
    ]);
    return true;
  }

  if (browser.windows && browser.windows.onRemoved && typeof browser.windows.onRemoved.addListener === "function" &&
    typeof browser.windows.getAll === "function" && browser.storage.session) {
    const clearPrivateData = () => forgetPrivateWindowData().catch((error) => {
      console.error("AnyDownload could not clear what private windows left.", error);
    });
    browser.windows.onRemoved.addListener(clearPrivateData);
    clearPrivateData();
  }

  if (typeof globalThis.addEventListener === "function") {
    // Queued files wait while Firefox has no network.
    globalThis.addEventListener("online", () => resumeStoredQueues());
  }

  // Actions the popup hands over before a permission prompt
  // (background/permission-follow-ups.js).
  const FOLLOW_UP_MESSAGE = "PERMISSION_FOLLOW_UP";

  if (browser.permissions && browser.permissions.onAdded && typeof browser.permissions.onAdded.addListener === "function") {
    browser.permissions.onAdded.addListener(followUpGranted);
  }

  // Only the extension's own pages talk to this router. A content script
  // reports the address of the web page it runs in and gets no answer.
  function fromExtensionPage(sender) {
    return Boolean(sender) && typeof sender.url === "string" &&
      sender.url.startsWith(browser.runtime.getURL(""));
  }

  function failedBatch(error) {
    return {
      ok: false,
      total: 0,
      queued: 0,
      failed: 0,
      error: error && error.message ? error.message : String(error),
      errors: []
    };
  }

  browser.runtime.onMessage.addListener((message, sender) => {
    if (!message || !fromExtensionPage(sender)) {
      return undefined;
    }

    if (message.type === FOLLOW_UP_MESSAGE) {
      return followUpMessage(message, sender);
    }

    if (message.type === "OPEN_MANAGER_TAB") {
      if (!Number.isInteger(message.sourceTabId) || message.sourceTabId < 0) {
        return Promise.resolve({
          ok: false,
          error: "The source tab identifier is invalid."
        });
      }
      return browser.tabs.get(message.sourceTabId)
        .then((tab) => openManagerTab(tab, message.collectGallery === true))
        .then((result) => ({ ok: true, ...result }))
        .catch((error) => ({
          ok: false,
          error: error && error.message ? error.message : String(error)
        }));
    }

    if (message.type === "SITE_GALLERY") {
      return siteGalleryMessage(message).catch((error) => ({ ok: false, error: error.message || String(error) }));
    }

    if ([
      "GET_TRACKER",
      "GET_TRACKERS",
      "UPSERT_TRACKER",
      "RUN_TRACKER",
      "SET_TRACKER_ENABLED",
      "SET_ALL_TRACKERS_ENABLED",
      "DELETE_TRACKER"
    ].includes(message.type)) {
      return trackerMessage(message).catch((error) => ({
        ok: false,
        error: error && error.message ? error.message : String(error)
      }));
    }

    if (message.type === "TRACKER_REVIEW_ACTION") {
      return trackerReviewAction(message).catch((error) => ({
        ok: false,
        error: error && error.message ? error.message : String(error)
      }));
    }

    if (message.type === "GET_DOWNLOAD_DASHBOARD") {
      return getDownloadDashboard(Boolean(message.incognito), {
        summaryOnly: message.summaryOnly === true,
        revision: typeof message.revision === "string" ? message.revision.slice(0, 64) : "",
        knownJobs: Array.isArray(message.knownJobs)
          ? new Set(message.knownJobs.slice(0, DownloadQueue.MAX_STORED_JOBS)
            .filter((value) => typeof value === "string" && value.length <= 64))
          : null
      }).catch((error) => ({
        ok: false,
        error: error && error.message ? error.message : String(error)
      }));
    }

    if (message.type === "GET_MEDIA_DOWNLOAD_STATUS") {
      return getMediaDownloadStatuses(message).catch((error) => ({
        ok: false,
        error: error && error.message ? error.message : String(error)
      }));
    }

    if (message.type === "DOWNLOAD_QUEUE_ACTION") {
      return downloadQueueAction(message).catch((error) => ({
        ok: false,
        error: error && error.message ? error.message : String(error)
      }));
    }

    if (message.type === "DOWNLOAD_SETTINGS") {
      return Promise.resolve()
        .then(() => downloadSettingsMessage(message))
        .catch((error) => ({
          ok: false,
          error: error && error.message ? error.message : String(error)
        }));
    }

    if (message.type !== "DOWNLOAD_BATCH") {
      return undefined;
    }

    // A batch that cannot be queued is answered, whether it fails to
    // validate or the queue fails while storing it.
    try {
      return enqueueDownloadBatch(validateBatch(message)).catch(failedBatch);
    } catch (error) {
      return Promise.resolve(failedBatch(error));
    }
  });

  // Firefox can recreate a non-persistent background context without firing
  // runtime.onStartup. Resume persisted work on every evaluation so an
  // unbound task recovered from "starting" cannot remain queued indefinitely.
  resumeStoredQueues().catch((error) => {
    console.error("AnyDownload could not resume its saved queue.", error);
  });
  restoreTrackerAlarmsIfMissing().catch((error) => {
    console.error("AnyDownload could not restore its tracker schedule.", error);
  });
})();
