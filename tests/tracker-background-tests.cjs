"use strict";

const assert = require("assert").strict;
const { loadBackground } = require("./support/load-background.cjs");
const Tracker = require("../extension/shared/tracker.js");
const DownloadLedger = require("../extension/shared/download-ledger.js");
const DownloadQueue = require("../extension/shared/download-queue.js");
const I18n = require("../extension/shared/i18n.js");

// Writes through set() are reported to storage.onChanged listeners, as in Firefox.
const storageListeners = [];
function storageArea(areaName) {
  const data = {};
  return {
    data,
    async get(keys) {
      if (keys == null) {
        return { ...data };
      }
      const names = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(names.filter((name) => name in data).map((name) => [name, data[name]]));
    },
    async set(values) {
      const changes = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { oldValue: data[key], newValue: value }]));
      Object.assign(data, values);
      for (const listener of storageListeners) listener(changes, areaName);
    },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        delete data[key];
      }
    }
  };
}

class NodeFixture {
  constructor(localName, attributes) {
    this.localName = localName;
    this.attributes = attributes;
  }

  getAttribute(name) {
    return this.attributes[name] == null ? null : this.attributes[name];
  }
}

class DOMParserFixture {
  parseFromString(html) {
    const nodes = [];
    for (const match of String(html).matchAll(/<(img|video|a|link)\b([^>]*)>/gi)) {
      const attributes = {};
      for (const attribute of match[2].matchAll(/([\w-]+)=["']([^"']*)["']/g)) {
        attributes[attribute[1].toLowerCase()] = attribute[2];
      }
      nodes.push(new NodeFixture(match[1].toLowerCase(), attributes));
    }
    const titleMatch = String(html).match(/<title>([^<]*)<\/title>/i);
    return {
      documentElement: {},
      title: titleMatch ? titleMatch[1] : "",
      querySelectorAll() {
        return nodes;
      },
      querySelector(selector) {
        if (selector === "a.next" || selector === ".pagination a.next" || selector === ".pager a.next") {
          return nodes.find((node) => node.localName === "a" && String(node.attributes.class || "").split(/\s+/).includes("next")) || null;
        }
        if (selector === "a[rel~='next']" || selector === "link[rel~='next']") {
          const localName = selector.startsWith("link") ? "link" : "a";
          return nodes.find((node) => node.localName === localName && String(node.attributes.rel || "").split(/\s+/).includes("next")) || null;
        }
        return null;
      }
    };
  }
}

class AbortControllerFixture {
  constructor() {
    this.signal = { aborted: false };
  }

  abort() {
    this.signal.aborted = true;
  }
}

function htmlResponse(url, html) {
  const bytes = new TextEncoder().encode(html);
  return {
    ok: true,
    status: 200,
    url,
    headers: {
      get(name) {
        if (String(name).toLowerCase() === "content-type") {
          return "text/html; charset=utf-8";
        }
        if (String(name).toLowerCase() === "content-length") {
          return String(bytes.byteLength);
        }
        return null;
      }
    },
    async arrayBuffer() {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    }
  };
}

function errorResponse(url, status, retryAfter) {
  return {
    ok: false,
    status,
    url,
    headers: {
      get(name) {
        return String(name).toLowerCase() === "retry-after" ? retryAfter || null : null;
      }
    }
  };
}

(async () => {
  const local = storageArea("local");
  const session = storageArea("session");
  // Every task of the queue: running work and finished jobs are kept apart.
  const queueTasks = () => ["downloadQueueState:v1", "downloadQueueHistory:v1"]
    .flatMap((key) => local.data[key] ? local.data[key].jobs : [])
    .flatMap((job) => job.tasks);
  const alarms = new Map();
  const fetchRequests = [];
  const fetchOverrides = new Map();
  const downloadRequests = [];
  const notificationRequests = [];
  const openedTabs = [];
  let pageHtml = "";
  let runtimeMessage = null;
  let alarmListener = null;
  let notificationClickListener = null;
  let permissionRemovedListener = null;
  let permissionGranted = true;
  let nextDownloadId = 100;
  let nextUuid = 1;

  const browser = {
    action: {
      async setBadgeBackgroundColor() {},
      async setBadgeText() {}
    },
    alarms: {
      create(name, details) {
        alarms.set(name, { name, ...details, periodInMinutes: details.periodInMinutes });
      },
      async clear(name) {
        return alarms.delete(name);
      },
      async getAll() {
        return Array.from(alarms.values());
      },
      onAlarm: {
        addListener(listener) {
          alarmListener = listener;
        }
      }
    },
    downloads: {
      onChanged: { addListener() {} },
      async download(details) {
        downloadRequests.push(details);
        return nextDownloadId++;
      },
      async search() {
        return [];
      }
    },
    menus: {
      create() {},
      onClicked: { addListener() {} },
      async removeAll() {}
    },
    notifications: {
      async create(id, details) {
        notificationRequests.push({ id, details });
        return id;
      },
      async clear() {
        return true;
      },
      onClicked: {
        addListener(listener) {
          notificationClickListener = listener;
        }
      }
    },
    permissions: {
      async contains(details) {
        return permissionGranted &&
          JSON.stringify(details) === JSON.stringify({ origins: ["https://example.test/*"] });
      },
      onRemoved: {
        addListener(listener) {
          permissionRemovedListener = listener;
        }
      }
    },
    runtime: {
      lastError: null,
      getURL(value) {
        return `moz-extension://tracker-test/${value}`;
      },
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: {
        addListener(listener) {
          runtimeMessage = (message, sender = { url: "moz-extension://tracker-test/tracking/tracking.html" }) =>
            listener(message, sender);
        }
      }
    },
    storage: { local, session, onChanged: { addListener(listener) { storageListeners.push(listener); } } },
    tabs: {
      async create(details) {
        openedTabs.push(details);
        return { id: openedTabs.length, ...details };
      }
    },
    windows: {}
  };

  const trackedUrl = "https://example.test/gallery";
  // One start of the background page. Cloud sync has its own message
  // listener; these checks use the tracker's.
  const startBackground = (backgroundBrowser, overrides = {}) => loadBackground({
    browser: backgroundBrowser,
    globals: {
      AbortController: AbortControllerFixture,
      Blob: class BlobFixture {},
      DOMParser: DOMParserFixture,
      crypto: {
        randomUUID() {
          return `00000000-0000-4000-8000-${String(nextUuid++).padStart(12, "0")}`;
        }
      },
      async fetch(url, options) {
        fetchRequests.push({ url, options });
        if (fetchOverrides.has(url)) {
          const override = fetchOverrides.get(url);
          return typeof override === "function" ? override(url, options) : override;
        }
        return htmlResponse(url, pageHtml);
      }
    },
    overrides: { AnyDownloadCloudRuntime: null, ...overrides }
  });
  startBackground(browser);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(typeof runtimeMessage, "function");
  assert.equal(typeof alarmListener, "function");
  assert.equal(typeof notificationClickListener, "function");
  assert.equal(typeof permissionRemovedListener, "function");

  pageHtml = "<!doctype html><title>Tracked gallery</title><img src='/media/one.jpg' alt='portrait'>";
  const created = await runtimeMessage({
    type: "UPSERT_TRACKER",
    incognito: false,
    tracker: {
      url: trackedUrl,
      pageTitle: "Tracked gallery",
      folder: "Tracked/example.test",
      intervalMinutes: 15,
      filters: { mediaType: "image", photosOnly: false, format: "jpeg" },
      query: "",
      filenameTemplate: "{index}-{filename}",
      downloadInitial: false
    }
  });
  assert.equal(created.ok, true);
  assert.equal(created.tracker.initialized, true);
  assert.equal(created.tracker.action, "download", "Existing tracker payloads must keep automatic-download behavior");
  assert.equal(created.tracker.seenCount, 1);
  assert.equal(created.tracker.lastQueued, 0, "The default first check only records a baseline");
  assert.equal(created.tracker.activity.length, 1);
  assert.equal(created.tracker.activity[0].status, "baseline");
  assert.equal(created.tracker.activity[0].pagesChecked, 1);
  assert.equal(downloadRequests.length, 0);
  assert.ok(alarms.has(`${Tracker.ALARM_PREFIX}${created.tracker.id}`));
  assert.equal(fetchRequests[0].options.credentials, "include");
  assert.equal(fetchRequests[0].options.cache, "no-store");
  assert.equal(fetchRequests[0].options.redirect, "follow");
  const initialList = await runtimeMessage({ type: "GET_TRACKERS" });
  assert.equal(initialList.ok, true);
  assert.equal(initialList.trackers.length, 1);
  assert.equal(initialList.trackers[0].id, created.tracker.id);
  assert.equal(initialList.maxTrackers, Tracker.MAX_TRACKERS);

  pageHtml = [
    "<!doctype html><title>Tracked gallery</title>",
    "<img src='/media/one.jpg' alt='portrait'>",
    "<img src='/media/two.jpg?token=fresh' alt='portrait'>"
  ].join("");
  const manual = await runtimeMessage({ type: "RUN_TRACKER", id: created.tracker.id });
  assert.equal(manual.ok, true);
  assert.equal(manual.tracker.lastQueued, 1);
  assert.equal(downloadRequests.length, 1);
  assert.equal(downloadRequests[0].url, "https://example.test/media/two.jpg?token=fresh");
  assert.equal(downloadRequests[0].filename, "Tracked/example.test/0001-two.jpg");
  assert.equal(manual.tracker.activity.length, 2);
  assert.equal(manual.tracker.activity[1].status, "success");
  assert.equal(notificationRequests.length, 1);
  assert.match(notificationRequests[0].details.message, /1 new match was added/);

  await notificationClickListener(notificationRequests[0].id);
  assert.equal(openedTabs.length, 1);
  assert.equal(openedTabs[0].url, "moz-extension://tracker-test/tracking/tracking.html");

  pageHtml += "<img src='/media/three.jpg' alt='portrait'>";
  local.data[Tracker.STORAGE_KEY][0].nextRunAt = 0;
  await alarmListener({ name: `${Tracker.ALARM_PREFIX}${created.tracker.id}` });
  assert.equal(downloadRequests.length, 2, "The alarm should queue only the newly discovered media");
  assert.equal(downloadRequests[1].url, "https://example.test/media/three.jpg");

  const pageTwoUrl = "https://example.test/gallery?page=2";
  const pageThreeUrl = "https://example.test/gallery?page=3";
  fetchOverrides.set(trackedUrl, htmlResponse(trackedUrl, pageHtml));
  fetchOverrides.set(pageTwoUrl, htmlResponse(pageTwoUrl, "<title>Page two</title><img src='/media/four.jpg' alt='portrait'>"));
  fetchOverrides.set(pageThreeUrl, htmlResponse(pageThreeUrl, "<title>Page three</title><img src='/media/five.jpg' alt='portrait'>"));
  const paginated = await runtimeMessage({
    type: "UPSERT_TRACKER",
    incognito: false,
    tracker: {
      url: trackedUrl,
      pageTitle: "Tracked gallery",
      folder: "Tracked/example.test",
      intervalMinutes: 15,
      filters: { mediaType: "image", photosOnly: false, format: "jpeg" },
      matching: {
        includeText: "portrait",
        excludeText: "thumbnail",
        includePatterns: ["*.jpg", "*.jpg?*"],
        excludePatterns: ["*/thumbs/*"],
        maxDownloadsPerRun: 1
      },
      pagination: {
        mode: "url-template",
        maxPages: 3,
        urlTemplate: "https://example.test/gallery?page={page}"
      },
      notifications: { newMatches: true, errors: true },
      filenameTemplate: "{index}-{filename}",
      downloadInitial: false
    }
  });
  assert.equal(paginated.ok, true);
  assert.equal(paginated.tracker.lastPagesChecked, 3);
  assert.equal(paginated.tracker.lastFound, 5);
  assert.equal(paginated.tracker.lastQueued, 1, "The per-check cap should leave later matches unseen for the next check");
  assert.equal(downloadRequests[2].url, "https://example.test/media/four.jpg");
  assert.ok(fetchRequests.some((request) => request.url === pageTwoUrl));
  assert.ok(fetchRequests.some((request) => request.url === pageThreeUrl));
  assert.equal(paginated.tracker.activity[paginated.tracker.activity.length - 1].pagesChecked, 3);
  fetchOverrides.clear();

  const paused = await runtimeMessage({
    type: "SET_TRACKER_ENABLED",
    id: created.tracker.id,
    enabled: false
  });
  assert.equal(paused.ok, true);
  assert.equal(paused.tracker.enabled, false);
  assert.ok(!alarms.has(`${Tracker.ALARM_PREFIX}${created.tracker.id}`));
  const fetchCountBeforePausedAlarm = fetchRequests.length;
  await alarmListener({ name: `${Tracker.ALARM_PREFIX}${created.tracker.id}` });
  assert.equal(fetchRequests.length, fetchCountBeforePausedAlarm, "A stale alarm must not run a paused tracker");

  const updatedWhilePaused = await runtimeMessage({
    type: "UPSERT_TRACKER",
    incognito: false,
    tracker: {
      url: trackedUrl,
      pageTitle: "Tracked gallery",
      folder: "Tracked/updated",
      intervalMinutes: 60,
      filters: { mediaType: "image", photosOnly: false, format: "jpeg" },
      query: "",
      filenameTemplate: "{index}-{filename}",
      downloadInitial: false
    }
  });
  assert.equal(updatedWhilePaused.ok, true);
  assert.equal(updatedWhilePaused.tracker.enabled, false, "Editing a paused tracker must not resume it");
  assert.equal(updatedWhilePaused.tracker.folder, "Tracked/updated");
  assert.equal(fetchRequests.length, fetchCountBeforePausedAlarm, "Editing a paused tracker must not run it");

  const resumedAll = await runtimeMessage({ type: "SET_ALL_TRACKERS_ENABLED", enabled: true });
  assert.equal(resumedAll.ok, true);
  assert.equal(resumedAll.trackers[0].enabled, true);
  assert.ok(alarms.has(`${Tracker.ALARM_PREFIX}${created.tracker.id}`));

  fetchOverrides.set(trackedUrl, errorResponse(trackedUrl, 429, "120"));
  const rateLimited = await runtimeMessage({ type: "RUN_TRACKER", id: created.tracker.id });
  assert.equal(rateLimited.ok, true);
  assert.equal(rateLimited.tracker.enabled, true);
  assert.equal(rateLimited.tracker.consecutiveErrors, 1);
  assert.equal(rateLimited.tracker.consecutiveAuthorizationErrors, 0);
  assert.ok(rateLimited.tracker.backoffUntil > Date.now());
  assert.match(rateLimited.tracker.lastError, /rate-limited/);
  assert.equal(rateLimited.tracker.activity[rateLimited.tracker.activity.length - 1].status, "error");
  assert.match(notificationRequests[notificationRequests.length - 1].details.title, /needs attention/);
  fetchOverrides.clear();

  fetchOverrides.set(trackedUrl, errorResponse(trackedUrl, 403));
  const firstAuthorizationFailure = await runtimeMessage({ type: "RUN_TRACKER", id: created.tracker.id });
  const secondAuthorizationFailure = await runtimeMessage({ type: "RUN_TRACKER", id: created.tracker.id });
  const thirdAuthorizationFailure = await runtimeMessage({ type: "RUN_TRACKER", id: created.tracker.id });
  assert.equal(firstAuthorizationFailure.tracker.enabled, true);
  assert.equal(firstAuthorizationFailure.tracker.consecutiveAuthorizationErrors, 1);
  assert.equal(secondAuthorizationFailure.tracker.enabled, true);
  assert.equal(secondAuthorizationFailure.tracker.consecutiveAuthorizationErrors, 2);
  assert.equal(thirdAuthorizationFailure.tracker.enabled, false);
  assert.equal(thirdAuthorizationFailure.tracker.consecutiveAuthorizationErrors, 3);
  assert.match(thirdAuthorizationFailure.tracker.autoPausedReason, /three consecutive authorization failures/);
  assert.ok(!alarms.has(`${Tracker.ALARM_PREFIX}${created.tracker.id}`));
  fetchOverrides.clear();

  const resumedAfterAuthorization = await runtimeMessage({ type: "SET_TRACKER_ENABLED", id: created.tracker.id, enabled: true });
  assert.equal(resumedAfterAuthorization.tracker.enabled, true);
  assert.equal(resumedAfterAuthorization.tracker.consecutiveAuthorizationErrors, 0);

  permissionGranted = false;
  const accessRemoved = await runtimeMessage({ type: "RUN_TRACKER", id: created.tracker.id });
  assert.equal(accessRemoved.ok, true);
  assert.equal(accessRemoved.tracker.enabled, false);
  assert.equal(accessRemoved.tracker.autoPausedReason, "Site access was removed.");
  assert.equal(accessRemoved.tracker.backoffUntil, 0);
  assert.ok(!alarms.has(`${Tracker.ALARM_PREFIX}${created.tracker.id}`));
  permissionGranted = true;

  const resumedAfterPermission = await runtimeMessage({ type: "SET_ALL_TRACKERS_ENABLED", enabled: true });
  assert.equal(resumedAfterPermission.trackers[0].enabled, true);
  assert.equal(resumedAfterPermission.trackers[0].consecutiveErrors, 0);
  assert.equal(resumedAfterPermission.trackers[0].autoPausedReason, "");
  const pausedAll = await runtimeMessage({ type: "SET_ALL_TRACKERS_ENABLED", enabled: false });
  assert.equal(pausedAll.ok, true);
  assert.equal(pausedAll.trackers[0].enabled, false);
  assert.ok(!alarms.has(`${Tracker.ALARM_PREFIX}${created.tracker.id}`));

  const removed = await runtimeMessage({ type: "DELETE_TRACKER", id: created.tracker.id });
  assert.equal(removed.ok, true);
  assert.equal(removed.tracker, null);
  const fetchedTracker = await runtimeMessage({ type: "GET_TRACKER", url: trackedUrl });
  assert.equal(fetchedTracker.tracker, null);

  pageHtml = "<!doctype html><title>Review gallery</title><img src='/media/review-baseline.jpg' alt='baseline'>";
  const reviewTracker = await runtimeMessage({
    type: "UPSERT_TRACKER",
    incognito: false,
    tracker: {
      url: trackedUrl,
      pageTitle: "Review gallery",
      folder: "Tracked/review",
      intervalMinutes: 15,
      filters: { mediaType: "image", photosOnly: false, format: "jpeg" },
      action: "review",
      notifications: { newMatches: true, errors: true },
      filenameTemplate: "{index}-{filename}",
      downloadInitial: false
    }
  });
  assert.equal(reviewTracker.ok, true);
  assert.equal(reviewTracker.tracker.action, "review");
  assert.equal(reviewTracker.tracker.pendingReviewCount, 0);
  const downloadsBeforeReview = downloadRequests.length;
  pageHtml += "<img src='/media/review-me.jpg?token=one' alt='review me'>";
  const reviewed = await runtimeMessage({ type: "RUN_TRACKER", id: reviewTracker.tracker.id });
  assert.equal(reviewed.tracker.lastReviewed, 1);
  assert.equal(reviewed.tracker.lastQueued, 0);
  assert.equal(reviewed.tracker.pendingReviewCount, 1);
  assert.equal(downloadRequests.length, downloadsBeforeReview, "Review mode must not download before approval");

  pageHtml = pageHtml.replace("token=one", "token=two");
  const refreshedReview = await runtimeMessage({ type: "RUN_TRACKER", id: reviewTracker.tracker.id });
  assert.equal(refreshedReview.tracker.lastReviewed, 0, "Refreshing a pending signed URL must not create another review action");
  let reviewList = await runtimeMessage({ type: "GET_TRACKERS" });
  assert.equal(reviewList.reviews.length, 1);
  assert.equal(reviewList.reviews[0].url, "https://example.test/media/review-me.jpg?token=two");
  assert.equal(reviewList.trackers[0].pendingReviewCount, 1);
  const approved = await runtimeMessage({
    type: "TRACKER_REVIEW_ACTION",
    action: "approve",
    id: reviewList.reviews[0].id
  });
  assert.equal(approved.ok, true);
  assert.equal(approved.queued, 1);
  assert.equal(approved.reviews.length, 0);
  const approvedTask = queueTasks()
    .find((task) => task.url === "https://example.test/media/review-me.jpg?token=two");
  assert.ok(
    approvedTask,
    "Approving a review item must persist it in the durable queue even when all start slots are occupied"
  );
  assert.equal(approvedTask.filename, "0001-review-me.jpg", "Approval must render the current template exactly once");

  const notifyTracker = await runtimeMessage({
    type: "UPSERT_TRACKER",
    tracker: {
      url: trackedUrl,
      pageTitle: "Review gallery",
      folder: "Tracked/review",
      intervalMinutes: 15,
      filters: { mediaType: "image", photosOnly: false, format: "jpeg" },
      action: "notify",
      notifications: { newMatches: false, errors: true },
      filenameTemplate: "{index}-{filename}",
      downloadInitial: false
    }
  });
  assert.equal(notifyTracker.tracker.action, "notify");
  assert.equal(notifyTracker.tracker.notifications.newMatches, true, "Notify-only mode must keep match notifications enabled");
  pageHtml += "<img src='/media/notify-me.jpg' alt='notify me'>";
  const downloadsBeforeNotify = downloadRequests.length;
  const notified = await runtimeMessage({ type: "RUN_TRACKER", id: notifyTracker.tracker.id });
  assert.equal(notified.tracker.lastDiscovered, 1);
  assert.equal(notified.tracker.lastQueued, 0);
  assert.equal(downloadRequests.length, downloadsBeforeNotify, "Notify-only mode must never enqueue media");
  assert.match(notificationRequests[notificationRequests.length - 1].details.message, /Nothing was downloaded/);

  await runtimeMessage({
    type: "UPSERT_TRACKER",
    tracker: {
      url: trackedUrl,
      pageTitle: "Review gallery",
      folder: "Tracked/review",
      intervalMinutes: 15,
      filters: { mediaType: "image", photosOnly: false, format: "jpeg" },
      action: "review",
      filenameTemplate: "{index}-{filename}",
      downloadInitial: false
    }
  });
  pageHtml += "<img src='/media/dismiss-me.jpg' alt='dismiss me'>";
  await runtimeMessage({ type: "RUN_TRACKER", id: notifyTracker.tracker.id });
  reviewList = await runtimeMessage({ type: "GET_TRACKERS" });
  assert.equal(reviewList.reviews.length, 1);
  const dismissed = await runtimeMessage({
    type: "TRACKER_REVIEW_ACTION",
    action: "dismiss",
    id: reviewList.reviews[0].id
  });
  assert.equal(dismissed.ok, true);
  assert.equal(dismissed.queued, 0);
  assert.equal(dismissed.reviews.length, 0);

  // Selected items are approved in one message: one batch per tracker and one
  // write of the inbox, with every file named as a single approval names it.
  const reviewItem = (name, trackerId = notifyTracker.tracker.id) => ({
    trackerId,
    fingerprint: Tracker.mediaFingerprint({ url: `https://example.test/media/${name}.jpg` }),
    url: `https://example.test/media/${name}.jpg`,
    filename: `0001-${name}.jpg`,
    sourceFilename: `${name}.jpg`,
    mediaType: "image",
    detectedAt: Date.now(),
    pageTitle: "Review gallery",
    pageUrl: trackedUrl
  });
  const storeReviews = async (items) => {
    await local.set({ [Tracker.REVIEW_STORAGE_KEY]: Tracker.normalizeReviewItems(items) });
    return local.data[Tracker.REVIEW_STORAGE_KEY].map((item) => item.id);
  };
  const queueJobs = () => ["downloadQueueState:v1", "downloadQueueHistory:v1"]
    .flatMap((key) => local.data[key] ? local.data[key].jobs : []);
  let reviewWrites = 0;
  storageListeners.push((changes) => { reviewWrites += Tracker.REVIEW_STORAGE_KEY in changes ? 1 : 0; });
  const bulkIds = await storeReviews([
    reviewItem("bulk-one"), reviewItem("bulk-two"), reviewItem("bulk-three"), reviewItem("bulk-orphan", "tracker-gone")
  ]);
  const jobsBeforeBulk = new Set(queueJobs().map((job) => job.id));
  reviewWrites = 0;
  const bulk = await runtimeMessage({ type: "TRACKER_REVIEW_ACTION", action: "approve", ids: [...bulkIds, "tracker-gone:missing"] });
  assert.equal(bulk.ok, true);
  assert.equal(bulk.queued, 3);
  assert.equal(reviewWrites, 1, "A bulk approval writes the review inbox once");
  const bulkJobs = queueJobs().filter((job) => !jobsBeforeBulk.has(job.id));
  assert.equal(bulkJobs.length, 1, "A bulk approval makes one batch per tracker");
  assert.equal(bulkJobs[0].folder, "Tracked/review");
  assert.equal(bulkJobs[0].source, trackedUrl);
  assert.deepEqual(Array.from(bulkJobs[0].tasks, (task) => task.filename).sort(),
    ["0001-bulk-one.jpg", "0001-bulk-three.jpg", "0001-bulk-two.jpg"]);
  assert.deepEqual(Array.from(bulk.reviews, (item) => item.trackerId), ["tracker-gone"], "What could not be queued stays in the inbox");
  assert.deepEqual(Object.fromEntries(Array.from(bulk.failed, ({ id, error }) => [id, error])), {
    [bulk.reviews[0].id]: "The tracker for this review item no longer exists. Dismiss the item instead.",
    "tracker-gone:missing": "This review item no longer exists."
  });
  const repeatedIds = await storeReviews([reviewItem("bulk-one"), reviewItem("bulk-two")]);
  const repeated = await runtimeMessage({ type: "TRACKER_REVIEW_ACTION", action: "approve", ids: repeatedIds });
  assert.deepEqual([repeated.queued, repeated.alreadyDownloaded, repeated.failed.length, repeated.reviews.length], [0, true, 0, 0],
    "Files already in Downloads leave the inbox without a second download");
  const dismissIds = await storeReviews([reviewItem("bulk-four"), reviewItem("bulk-five"), reviewItem("bulk-six")]);
  reviewWrites = 0;
  const bulkDismissed = await runtimeMessage({ type: "TRACKER_REVIEW_ACTION", action: "dismiss", ids: dismissIds.slice(0, 2) });
  assert.deepEqual([bulkDismissed.queued, bulkDismissed.failed.length], [0, 0]);
  assert.deepEqual(Array.from(bulkDismissed.reviews, (item) => item.id), [dismissIds[2]]);
  assert.equal(reviewWrites, 1, "A bulk dismissal writes the review inbox once");
  for (const ids of [[], Array.from({ length: Tracker.MAX_REVIEW_ITEMS + 1 }, (_unused, index) => `item-${index}`)]) {
    const invalid = await runtimeMessage({ type: "TRACKER_REVIEW_ACTION", action: "dismiss", ids });
    assert.equal(invalid.error, "The review action is invalid.");
  }
  await storeReviews([]);

  const autoTracker = await runtimeMessage({
    type: "UPSERT_TRACKER",
    tracker: {
      url: trackedUrl,
      pageTitle: "Review gallery",
      folder: "Tracked/review",
      intervalMinutes: 15,
      filters: { mediaType: "image", photosOnly: false, format: "jpeg" },
      action: "download",
      filenameTemplate: "{index}-{filename}",
      downloadInitial: false
    }
  });
  const completedUrl = "https://example.test/media/already-downloaded.jpg";
  const completedFingerprint = Tracker.mediaFingerprint({ url: completedUrl });
  await local.set({ [DownloadLedger.STORAGE_KEY]: DownloadLedger.recordCompletions(
    DownloadLedger.emptyState(),
    [{
      siteKey: trackedUrl,
      fingerprint: completedFingerprint,
      filename: "already-downloaded.jpg",
      completedAt: Date.now()
    }]
  ) });
  const queueTasksBeforeCompletedMatch = queueTasks().length;
  pageHtml += "<img src='/media/already-downloaded.jpg' alt='already downloaded'>";
  const skippedCompleted = await runtimeMessage({ type: "RUN_TRACKER", id: autoTracker.tracker.id });
  const queueTasksAfterCompletedMatch = queueTasks().length;
  assert.equal(skippedCompleted.tracker.lastQueued, 0);
  assert.equal(skippedCompleted.tracker.lastDiscovered, 0);
  assert.equal(queueTasksAfterCompletedMatch, queueTasksBeforeCompletedMatch, "Trackers must not enqueue media already completed manually");

  // A background started in Ukrainian translates the notifications it shows
  // by itself. What it stores for the tracking page stays English.
  startBackground(browser, {
    AnyDownloadI18n: I18n.create({
      language: "uk",
      locales: {
        uk: {
          strings: {
            "AnyDownload found new media": "AnyDownload знайшов нові медіа",
            "AnyDownload tracker needs attention": "Трекер AnyDownload потребує уваги"
          },
          plurals: {
            "{count} new matches were added to Downloads from {page}.": [
              "До «Завантажень» додано {count} новий збіг зі сторінки «{page}».",
              "До «Завантажень» додано {count} нові збіги зі сторінки «{page}».",
              "До «Завантажень» додано {count} нових збігів зі сторінки «{page}»."
            ]
          },
          messages: {
            "The website rate-limited the tracker (HTTP 429).": "Сайт обмежив частоту запитів трекера (HTTP 429).",
            "{message} Next automatic retry is delayed for {minutes} minutes.":
              "{message} Наступну автоматичну спробу відкладено на {minutes} хв."
          }
        }
      }
    })
  });
  await new Promise((resolve) => setImmediate(resolve));
  fetchOverrides.set(trackedUrl, errorResponse(trackedUrl, 429, "120"));
  const ukrainianFailure = await runtimeMessage({ type: "RUN_TRACKER", id: autoTracker.tracker.id });
  fetchOverrides.clear();
  const englishFailure = "The website rate-limited the tracker (HTTP 429). Next automatic retry is delayed for 15 minutes.";
  assert.equal(ukrainianFailure.tracker.lastError, englishFailure);
  assert.equal(ukrainianFailure.tracker.activity[ukrainianFailure.tracker.activity.length - 1].message, englishFailure);
  assert.deepEqual({ ...notificationRequests[notificationRequests.length - 1].details }, {
    type: "basic",
    iconUrl: "moz-extension://tracker-test/icons/image-downloader-illustrated-v2-96.png",
    title: "Трекер AnyDownload потребує уваги",
    message: "Review gallery: Сайт обмежив частоту запитів трекера (HTTP 429). Наступну автоматичну спробу відкладено на 15 хв."
  });
  pageHtml += "<img src='/media/ukrainian-one.jpg' alt='one'><img src='/media/ukrainian-two.jpg' alt='two'>";
  const ukrainianMatches = await runtimeMessage({ type: "RUN_TRACKER", id: autoTracker.tracker.id });
  assert.equal(ukrainianMatches.tracker.lastQueued, 2);
  assert.equal(
    ukrainianMatches.tracker.activity[ukrainianMatches.tracker.activity.length - 1].message,
    "Queued 2 new matches."
  );
  assert.deepEqual({ ...notificationRequests[notificationRequests.length - 1].details }, {
    type: "basic",
    iconUrl: "moz-extension://tracker-test/icons/image-downloader-illustrated-v2-96.png",
    title: "AnyDownload знайшов нові медіа",
    message: "До «Завантажень» додано 2 нові збіги зі сторінки «Review gallery»."
  });

  // A later wake of the background page: the alarms Firefox kept are the
  // schedule, so the saved trackers are not read. With no tracker alarm left, as after a restart, it is rebuilt.
  const wake = async () => {
    const reads = [];
    const counting = (area) => ({ ...area, async get(keys) {
      reads.push(...(Array.isArray(keys) ? keys : [keys]));
      return area.get(keys);
    } });
    const wakeStorage = { ...browser.storage, local: counting(local), session: counting(session) };
    startBackground({ ...browser, storage: wakeStorage });
    await new Promise((resolve) => setTimeout(resolve, 20));
    return reads;
  };
  const scheduled = Array.from(alarms.keys()).filter((name) => name.startsWith(Tracker.ALARM_PREFIX)).sort();
  assert.ok(scheduled.length > 0);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const quietWake = await wake();
  assert.equal(quietWake.includes(Tracker.STORAGE_KEY), false, "A wake with the schedule in place does not read every tracker");
  for (const name of scheduled) {
    alarms.delete(name);
  }
  const restartWake = await wake();
  assert.ok(restartWake.includes(Tracker.STORAGE_KEY));
  assert.deepEqual(Array.from(alarms.keys()).filter((name) => name.startsWith(Tracker.ALARM_PREFIX)).sort(), scheduled,
    "With no tracker alarm left, the schedule is rebuilt");

  // A queue with room for one more file takes one approved item. The others
  // stay in the inbox.
  let fullQueue = DownloadQueue.emptyState();
  while (fullQueue.jobs.reduce((total, job) => total + job.tasks.length, 0) < DownloadQueue.MAX_STORED_TASKS - 1) {
    const waiting = DownloadQueue.MAX_STORED_TASKS - 1 - fullQueue.jobs.reduce((total, job) => total + job.tasks.length, 0);
    fullQueue = DownloadQueue.enqueueBatch(fullQueue, Array.from({ length: Math.min(waiting, DownloadQueue.MAX_BATCH_SIZE) },
      (_unused, index) => ({ url: `https://example.test/f/${fullQueue.jobs.length}-${index}`, filename: `${index}.jpg` })), { folder: "Busy" }).state;
  }
  delete local.data["downloadQueueHistory:v1"];
  local.data["downloadQueueState:v1"] = fullQueue;
  startBackground(browser);
  await new Promise((resolve) => setImmediate(resolve));
  const crowdedIds = await storeReviews([reviewItem("last-one"), reviewItem("last-two"), reviewItem("last-three")]);
  const crowded = await runtimeMessage({ type: "TRACKER_REVIEW_ACTION", action: "approve", ids: crowdedIds });
  assert.equal(crowded.queued, 1);
  assert.deepEqual(Array.from(crowded.reviews, (item) => item.id), crowdedIds.slice(1), "Items the queue did not take stay in the inbox");
  assert.deepEqual(Array.from(crowded.failed, ({ id, error }) => [id, error]),
    crowdedIds.slice(1).map((id) => [id, "Queue capacity reached."]));
  const refused = await runtimeMessage({ type: "TRACKER_REVIEW_ACTION", action: "approve", id: crowdedIds[1] });
  assert.equal(refused.error, "Queue capacity reached.", "A single approval that failed is still an error");

  // --- Failures of the network, and trackers that change while they run ---
  for (const key of Object.keys(local.data)) {
    delete local.data[key];
  }
  alarms.clear();
  const keepAlives = [];
  const navigator = { onLine: true };
  startBackground(browser, {
    navigator,
    setInterval: (callback, delay) => keepAlives.push(delay),
    clearInterval: () => keepAlives.pop()
  });
  await new Promise((resolve) => setImmediate(resolve));
  pageHtml = "<!doctype html><title>Flaky gallery</title><img src='/media/a.jpg' alt='a'>";
  const flaky = await runtimeMessage({ type: "UPSERT_TRACKER", tracker: {
    url: trackedUrl, pageTitle: "Flaky gallery", folder: "Tracked/flaky", intervalMinutes: 1440, filters: {}, action: "download",
    notifications: { newMatches: true, errors: true }, filenameTemplate: "{filename}", downloadInitial: false
  } });
  const flakyId = flaky.tracker.id;
  const stored = () => local.data[Tracker.STORAGE_KEY].find((tracker) => tracker.id === flakyId);
  const runByAlarm = async () => {
    stored().nextRunAt = 0;
    await alarmListener({ name: `${Tracker.ALARM_PREFIX}${flakyId}` });
    return Math.round((stored().nextRunAt - Date.now()) / 60000);
  };

  // A daily tracker that found no network is not put off for a day, and a
  // single such failure is not announced.
  notificationRequests.length = 0;
  fetchOverrides.set(trackedUrl, () => { throw new TypeError("NetworkError when attempting to fetch resource."); });
  assert.equal(await runByAlarm(), 5);
  assert.equal(notificationRequests.length, 0);
  assert.equal(await runByAlarm(), 10);
  assert.equal(notificationRequests.length, 1, "The second failure in a row is announced");
  assert.equal(await runByAlarm(), 20);
  assert.equal(notificationRequests.length, 1);
  fetchOverrides.set(trackedUrl, errorResponse(trackedUrl, 503));
  assert.equal(await runByAlarm(), 40);
  fetchOverrides.set(trackedUrl, errorResponse(trackedUrl, 404));
  assert.equal(await runByAlarm(), 1440, "A page that is gone waits for the next ordinary check");

  // Another failure after one that was not announced is.
  stored().consecutiveErrors = 0;
  notificationRequests.length = 0;
  fetchOverrides.set(trackedUrl, errorResponse(trackedUrl, 503));
  await runByAlarm();
  fetchOverrides.set(trackedUrl, errorResponse(trackedUrl, 404));
  await runByAlarm();
  await runByAlarm();
  assert.deepEqual(notificationRequests.map(({ details }) => /HTTP 404/.test(details.message)), [true]);

  // Without a network nothing is fetched, and that is no failure of the page.
  navigator.onLine = false;
  const errorsBefore = stored().consecutiveErrors;
  const fetchesBefore = fetchRequests.length;
  assert.equal(await runByAlarm(), 5);
  assert.equal(fetchRequests.length, fetchesBefore);
  assert.equal(stored().consecutiveErrors, errorsBefore);
  navigator.onLine = true;

  // While its page is read, Firefox must not stop the background, and the
  // tracker may be turned off or deleted: then nothing is downloaded for it.
  pageHtml += "<img src='/media/b.jpg' alt='b'>";
  const downloadsBefore = downloadRequests.length;
  fetchOverrides.set(trackedUrl, async () => {
    assert.deepEqual(keepAlives.filter((delay) => delay === 20000), [20000], "A check keeps the background awake");
    await runtimeMessage({ type: "SET_TRACKER_ENABLED", id: flakyId, enabled: false });
    return htmlResponse(trackedUrl, pageHtml);
  });
  await runByAlarm();
  assert.equal(keepAlives.length, 0);
  assert.equal(downloadRequests.length, downloadsBefore);
  assert.equal(stored().enabled, false);
  await runtimeMessage({ type: "SET_TRACKER_ENABLED", id: flakyId, enabled: true });
  stored().action = "review";
  fetchOverrides.set(trackedUrl, async () => {
    await runtimeMessage({ type: "DELETE_TRACKER", id: flakyId });
    return htmlResponse(trackedUrl, pageHtml);
  });
  const deletedRun = await runtimeMessage({ type: "RUN_TRACKER", id: flakyId });
  assert.deepEqual([deletedRun.ok, deletedRun.tracker], [true, null]);
  assert.equal((local.data[Tracker.REVIEW_STORAGE_KEY] || []).length, 0, "A deleted tracker leaves nothing to review");
  assert.equal(downloadRequests.length, downloadsBefore);
  fetchOverrides.clear();

  console.log("Background tracker integration tests passed.");
  require("./support/finished.cjs")();
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
