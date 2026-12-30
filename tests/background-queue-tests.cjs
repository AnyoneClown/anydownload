"use strict";

const assert = require("assert").strict;
const { randomFillSync, randomUUID } = require("crypto");
const { loadBackground } = require("./support/load-background.cjs");
const Templates = require("../extension/shared/templates.js");
const DownloadQueue = require("../extension/shared/download-queue.js");
const I18n = require("../extension/shared/i18n.js");

const QUEUE_STORAGE_KEY = "downloadQueueState:v1";
const QUEUE_HISTORY_KEY = "downloadQueueHistory:v1";
const QUEUE_CHANGES_KEY = "downloadQueueChanges:v1";
const DOWNLOAD_SETTINGS_KEY = "downloadSettings:v1";
const EXTENSION_ID = "anydownload@fixture";
// Completed files reach the ledger after 15 seconds, or 100 at once.
const LEDGER_TIMER_MS = 15000;

function copy(value) {
  if (value === undefined) {
    return undefined;
  }
  return JSON.parse(JSON.stringify(value));
}

function storageArea(initial = {}, options = {}) {
  const data = copy(initial);
  const setFailures = Array.isArray(options.setFailures) ? options.setFailures : [];
  // storage.onChanged listeners, called after each write like Firefox does.
  const listeners = options.listeners || [];
  let setCallCount = 0;
  return {
    async get(keys) {
      if (keys == null) {
        return copy(data);
      }
      if (typeof keys === "object" && !Array.isArray(keys)) {
        const result = copy(keys);
        for (const key of Object.keys(keys)) {
          if (Object.prototype.hasOwnProperty.call(data, key)) {
            result[key] = copy(data[key]);
          }
        }
        return result;
      }
      const names = Array.isArray(keys) ? keys : [keys];
      const result = {};
      for (const key of names) {
        if (Object.prototype.hasOwnProperty.call(data, key)) {
          result[key] = copy(data[key]);
        }
      }
      return result;
    },
    async set(values) {
      // The random name of the browser session (see DOWNLOAD_SESSION_KEY in
      // background.js) is not browsing data; only other writes are counted.
      const keys = Object.keys(values || {});
      if (!(keys.length === 1 && keys[0] === "downloadSession:v1")) {
        setCallCount += 1;
      }
      const failureIndex = setFailures.findIndex((failure) =>
        typeof failure.predicate !== "function" || failure.predicate(copy(values))
      );
      if (failureIndex >= 0) {
        const [failure] = setFailures.splice(failureIndex, 1);
        throw new Error(failure.message || "Synthetic storage failure");
      }
      const changes = {};
      for (const [key, value] of Object.entries(values || {})) {
        changes[key] = { oldValue: copy(data[key]), newValue: copy(value) };
        data[key] = copy(value);
      }
      for (const listener of listeners) {
        listener(copy(changes), options.areaName);
      }
    },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        delete data[key];
      }
    },
    dump() {
      return copy(data);
    },
    get setCallCount() {
      return setCallCount;
    }
  };
}

// The queue as stored: running work in QUEUE_STORAGE_KEY, finished jobs in
// QUEUE_HISTORY_KEY, merged in creation order like the background reads it.
function storedQueue(dump) {
  const running = dump[QUEUE_STORAGE_KEY];
  const finished = dump[QUEUE_HISTORY_KEY];
  if (!running && !finished) {
    return undefined;
  }
  const jobs = [...(finished ? finished.jobs : []), ...(running ? running.jobs : [])]
    .sort((left, right) => left.createdAt - right.createdAt);
  return { ...(running || {}), jobs };
}

function activeAndPaused(snapshot) {
  return snapshot.summary.active + snapshot.summary.paused;
}

async function waitFor(predicate, message, timeoutMs = 1500) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(message);
}

function createHarness(options = {}) {
  const localSetFailures = [];
  const storageListeners = [];
  const local = storageArea(options.local, { setFailures: localSetFailures, listeners: storageListeners, areaName: "local" });
  const session = storageArea(options.session, { listeners: storageListeners, areaName: "session" });
  const messageListeners = [];
  const downloadChangeListeners = [];
  const startupListeners = [];
  const installedListeners = [];
  const menuListeners = [];
  const downloadCalls = [];
  const pauseCalls = [];
  const resumeCalls = [];
  const cancelCalls = [];
  const eraseCalls = [];
  const searchFailures = new Set(options.searchFailures || []);
  const rejectingDownloadApis = new Set(options.rejectingDownloadApis || []);
  const rejectFirstDownloads = Math.max(0, Number(options.rejectFirstDownloads) || 0);
  const createdObjectUrls = [];
  const revokedObjectUrls = [];
  const alarms = new Map();
  const alarmListeners = [];
  const clearedAlarms = [];
  const notifications = [];
  const clearedNotifications = [];
  const notificationClickListeners = [];
  const createdTabs = [];
  const timers = new Set();
  // The background sees real time plus this offset, so a test can make a
  // persisted retry time pass without waiting for it.
  let timeOffset = Number(options.timeOffset) || 0;
  let queueHydrationCalls = 0;
  const downloads = new Map();
  for (const item of options.downloads || []) {
    downloads.set(item.id, { byExtensionId: EXTENSION_ID, ...copy(item) });
  }
  let nextDownloadId = Math.max(0, ...downloads.keys()) + 1;

  function downloadSnapshot(item) {
    if (!item) {
      return null;
    }
    const snapshot = { ...item };
    delete snapshot.settle;
    delete snapshot.ranges;
    return copy(snapshot);
  }

  // Stopping and going on as in Firefox 162. A server that sends
  // "Accept-Ranges: none" (ranges: "none") leaves nothing to resume; one that
  // says nothing about ranges ("unknown") looks resumable until it is tried.
  function stopDownload(item, paused) {
    const resumable = paused && item.ranges !== "none";
    const delta = { state: "interrupted", paused: resumable, canResume: resumable, error: "USER_CANCELED" };
    emitDownloadChange(item.id, delta).catch(() => undefined);
  }

  // Answers only when the file has finished.
  function goOnWithDownload(item) {
    const finished = new Promise((resolve, reject) => {
      item.settle = { resolve, reject };
    });
    finished.catch(() => undefined);
    emitDownloadChange(item.id, { state: "in_progress", paused: false, canResume: false, error: "" }).catch(() => undefined);
    if (item.ranges === "unknown") {
      setTimeout(() => emitDownloadChange(item.id, { state: "interrupted", paused: false, error: "NETWORK_FAILED" })
        .catch(() => undefined), 0);
    }
    return finished;
  }

  const browser = {
    action: {
      async setBadgeBackgroundColor() {},
      async setBadgeText() {}
    },
    downloads: {
      onChanged: {
        addListener(listener) {
          downloadChangeListeners.push(listener);
        }
      },
      async download(details) {
        const id = nextDownloadId++;
        downloadCalls.push({ id, ...copy(details) });
        if (downloadCalls.length <= rejectFirstDownloads) {
          throw new Error(`Synthetic start failure ${downloadCalls.length}`);
        }
        downloads.set(id, {
          id,
          incognito: Boolean(details.incognito),
          byExtensionId: EXTENSION_ID,
          ...(typeof options.ranges === "function" ? { ranges: options.ranges(details) } : {}),
          url: details.url,
          filename: `/Users/tester/Downloads/${options.rename ? options.rename(details.filename) : details.filename}`,
          state: "in_progress",
          paused: false,
          bytesReceived: 0,
          totalBytes: 0,
          error: ""
        });
        return id;
      },
      async search(query) {
        if (query && Number.isInteger(query.id)) {
          if (searchFailures.has(query.id)) {
            throw new Error("Transient downloads.search failure");
          }
          const item = downloads.get(query.id);
          return item ? [downloadSnapshot(item)] : [];
        }
        return Array.from(downloads.values(), downloadSnapshot);
      },
      async pause(id) {
        pauseCalls.push(id);
        if (rejectingDownloadApis.has("pause")) {
          throw new Error("Synthetic pause failure");
        }
        const item = downloads.get(id);
        if (!item) {
          throw new Error("Unknown download");
        }
        stopDownload(item, true);
      },
      async resume(id) {
        resumeCalls.push(id);
        if (rejectingDownloadApis.has("resume")) {
          throw new Error("Synthetic resume failure");
        }
        const item = downloads.get(id);
        if (!item) {
          throw new Error("Unknown download");
        }
        if (item.canResume === false) {
          throw new Error(`Download ${id} cannot be resumed`);
        }
        return goOnWithDownload(item);
      },
      async cancel(id) {
        cancelCalls.push(id);
        if (rejectingDownloadApis.has("cancel")) {
          throw new Error("Synthetic cancel failure");
        }
        const item = downloads.get(id);
        if (!item) {
          throw new Error("Unknown download");
        }
        if (item.state === "interrupted" && item.paused !== true) {
          // Already stopped: Firefox deletes what it kept and changes no state.
          await new Promise((resolve) => setTimeout(resolve, 2));
          item.canResume = false;
          return;
        }
        stopDownload(item, false);
      },
      async erase(query) {
        eraseCalls.push(query.id);
        return downloads.delete(query.id) ? [query.id] : [];
      }
    },
    menus: {
      create(_details, callback) {
        if (callback) {
          callback();
        }
      },
      async removeAll() {},
      onClicked: {
        addListener(listener) {
          menuListeners.push(listener);
        }
      }
    },
    runtime: {
      id: EXTENSION_ID,
      lastError: null,
      getURL(value) {
        return `moz-extension://anydownload/${value}`;
      },
      onInstalled: {
        addListener(listener) {
          installedListeners.push(listener);
        }
      },
      onStartup: {
        addListener(listener) {
          startupListeners.push(listener);
        }
      },
      onMessage: {
        addListener(listener) {
          messageListeners.push(listener);
        }
      }
    },
    storage: {
      local,
      session,
      onChanged: {
        addListener(listener) {
          storageListeners.push(listener);
        }
      }
    },
    alarms: {
      create(name, details) {
        alarms.set(name, { name, ...copy(details) });
      },
      async clear(name) {
        clearedAlarms.push(name);
        return alarms.delete(name);
      },
      async getAll() {
        return Array.from(alarms.values(), copy);
      },
      onAlarm: {
        addListener(listener) {
          alarmListeners.push(listener);
        }
      }
    },
    notifications: {
      async create(id, details) {
        notifications.push({ id, details: copy(details) });
        return id;
      },
      async clear(id) {
        clearedNotifications.push(id);
        return true;
      },
      onClicked: {
        addListener(listener) {
          notificationClickListeners.push(listener);
        }
      }
    },
    tabs: {
      async create(details) {
        createdTabs.push(copy(details));
        return { id: 700 };
      },
      async get(id) {
        return { id, windowId: 70, incognito: false };
      },
      async query() {
        return copy(options.tabs || []);
      },
      async update() {}
    },
    windows: {
      async create() {
        return { id: 70, tabs: [{ id: 700 }] };
      },
      async get(id) {
        return { id, incognito: false };
      },
      async update() {},
      ...(options.windows || {})
    },
    scripting: {
      async executeScript() {
        return [];
      }
    }
  };

  for (const name of options.unavailableDownloadApis || []) {
    delete browser.downloads[name];
  }
  for (const name of options.unavailableApis || []) {
    delete browser[name];
  }

  class ShiftedDate extends Date {
    constructor(...args) {
      if (args.length) {
        super(...args);
      } else {
        super(Date.now() + timeOffset);
      }
    }

    static now() {
      return Date.now() + timeOffset;
    }
  }

  // Timers are real, but one that waits several seconds (a scheduled retry)
  // must not keep the test process alive; fireTimers() runs it on demand.
  function trackedSetTimeout(callback, delay, ...args) {
    const entry = { callback, delay: Number(delay) || 0, args, handle: null };
    entry.handle = setTimeout(() => {
      timers.delete(entry);
      callback(...args);
    }, delay);
    if (entry.delay >= 2000) {
      entry.handle.unref();
    }
    timers.add(entry);
    return entry;
  }

  function trackedClearTimeout(entry) {
    if (timers.delete(entry)) {
      clearTimeout(entry.handle);
    }
  }

  class TestURL extends URL {}
  TestURL.createObjectURL = () => {
    const objectUrl = `blob:anydownload-${randomUUID()}`;
    createdObjectUrls.push(objectUrl);
    return objectUrl;
  };
  TestURL.revokeObjectURL = (objectUrl) => {
    revokedObjectUrls.push(objectUrl);
  };

  class AbortControllerFixture {
    constructor() {
      this.signal = { aborted: false };
    }

    abort() {
      this.signal.aborted = true;
    }
  }

  class BlobFixture {
    constructor(parts, blobOptions = {}) {
      this.parts = parts;
      this.type = blobOptions.type || "";
    }
  }

  const globals = {
    AbortController: AbortControllerFixture,
    Blob: options.nativeBlob ? Blob : BlobFixture,
    URL: TestURL,
    clearTimeout: trackedClearTimeout,
    console,
    Date: ShiftedDate,
    crypto: {
      randomUUID,
      getRandomValues(array) {
        return randomFillSync(array);
      }
    },
    fetch: typeof options.fetch === "function"
      ? options.fetch
      : async () => {
          throw new Error("Unexpected fetch");
        },
    setTimeout: trackedSetTimeout
  };
  loadBackground({
    browser,
    globals,
    // Cloud sync answers messages of its own; these checks need the queue's
    // listener only. `contextExtras` replace modules (a Ukrainian dictionary)
    // or add page globals (DOMParser) before background.js starts.
    overrides: { AnyDownloadCloudRuntime: null, ...(options.contextExtras || {}) },
    afterScript(file, context) {
      if (file === "shared/download-queue.js") {
        const model = context.ImageDownloaderDownloadQueue;
        context.ImageDownloaderDownloadQueue = {
          ...model,
          hydrate(...args) {
            queueHydrationCalls += 1;
            return model.hydrate(...args);
          }
        };
      }
    }
  });

  async function send(message) {
    assert.equal(messageListeners.length, 1, "Background must install one message listener");
    // Copy the answer out of the background's realm so deep comparisons work.
    return copy(await messageListeners[0](copy(message), { url: "moz-extension://anydownload/popup/popup.html" }));
  }

  async function emitDownloadChange(id, delta) {
    const item = downloads.get(id);
    assert.ok(item, `Download ${id} must exist before an event is emitted`);
    for (const [key, value] of Object.entries(delta)) {
      item[key] = value;
    }
    if (item.settle && ["complete", "interrupted"].includes(delta.state)) {
      item.settle[delta.state === "complete" ? "resolve" : "reject"](new Error("Download canceled."));
      item.settle = null;
    }
    const change = { id };
    for (const [key, value] of Object.entries(delta)) {
      change[key] = { current: value };
    }
    await Promise.all(downloadChangeListeners.map((listener) =>
      listener(copy(change))
    ));
  }

  async function fireAlarm(name) {
    assert.ok(alarms.has(name), `Alarm ${name} must be scheduled before it fires`);
    alarms.delete(name);
    await Promise.all(alarmListeners.map((listener) => listener({ name })));
  }

  async function fireTimers(minimumDelay) {
    const due = Array.from(timers).filter((entry) => entry.delay >= minimumDelay);
    for (const entry of due) {
      trackedClearTimeout(entry);
      entry.callback(...entry.args);
    }
    // The callbacks start queue operations; let them reach storage.
    await new Promise((resolve) => setTimeout(resolve, 20));
    return due.length;
  }

  async function clickNotification(id) {
    await Promise.all(notificationClickListeners.map((listener) => listener(id)));
  }

  return {
    advanceTime(milliseconds) {
      timeOffset += milliseconds;
    },
    alarms,
    browser,
    cancelCalls,
    changeListeners: downloadChangeListeners,
    clearedAlarms,
    clearedNotifications,
    clickNotification,
    createdObjectUrls,
    createdTabs,
    downloadCalls,
    downloads,
    emitDownloadChange,
    eraseCalls,
    fireAlarm,
    fireTimers,
    notifications,
    pendingTimers(minimumDelay) {
      return Array.from(timers).filter((entry) => entry.delay >= minimumDelay).length;
    },
    get timeOffset() {
      return timeOffset;
    },
    failNextLocalSet(predicate, message) {
      localSetFailures.push({ predicate, message });
    },
    local,
    pauseCalls,
    resumeCalls,
    rejectingDownloadApis,
    revokedObjectUrls,
    get queueHydrationCalls() {
      return queueHydrationCalls;
    },
    searchFailures,
    send,
    session,
    triggerStartup() {
      startupListeners.forEach((listener) => listener());
    }
  };
}

async function testEmptyQueueReadsDoNotWriteStorage() {
  const harness = createHarness();
  const normal = await harness.send({
    type: "GET_DOWNLOAD_DASHBOARD",
    incognito: false
  });
  const privateDashboard = await harness.send({
    type: "GET_DOWNLOAD_DASHBOARD",
    incognito: true
  });
  const lightweight = await harness.send({
    type: "GET_DOWNLOAD_DASHBOARD",
    incognito: false,
    summaryOnly: true
  });
  assert.equal(normal.snapshot.summary.total, 0);
  assert.equal(privateDashboard.snapshot.summary.total, 0);
  assert.deepEqual(Object.keys(lightweight.snapshot), ["summary"]);
  assert.equal(lightweight.snapshot.summary.total, 0);
  assert.equal(
    harness.local.setCallCount,
    0,
    "Reading an unchanged empty queue must not create a durable storage write"
  );
  assert.equal(
    harness.session.setCallCount,
    0,
    "Reading an unchanged private queue must not create a session storage write"
  );
}

async function testQueueConcurrencyProgressAndStatistics() {
  const harness = createHarness();
  const rendered = Templates.render(
    "{page-title}_{index}_{width}x{height}_{name}.{ext}",
    {
      filename: "cat.JPG",
      pageTitle: "Summer Gallery",
      width: 1920,
      height: 1080,
      index: 1
    }
  );
  assert.equal(rendered, "Summer Gallery_0001_1920x1080_cat.jpg");
  const filenames = [rendered, "gallery-0002.jpg", "gallery-0003.webp", "gallery-0004.png"];
  const response = await harness.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/example.test",
    pageTitle: "Summer Gallery",
    pageUrl: "https://example.test/gallery",
    items: filenames.map((filename, index) => ({
      url: `https://cdn.example.test/full/${index + 1}.${index === 2 ? "webp" : "jpg"}`,
      filename
    }))
  });

  assert.equal(response.ok, true);
  assert.equal(response.queued, 4);
  assert.equal(harness.downloadCalls.length, 3, "Only three downloads may start initially");
  assert.deepEqual(
    harness.downloadCalls.map((call) => call.filename),
    filenames.slice(0, 3).map((filename) => `AnyDownload/example.test/${filename}`),
    "Names already rendered from a filename template must reach Firefox unchanged"
  );
  assert.match(
    JSON.stringify(harness.local.dump()),
    /Summer Gallery_0001_1920x1080_cat\.jpg/,
    "The requested template filename must be persisted while the download is active"
  );

  let dashboard = await harness.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  assert.equal(dashboard.ok, true);
  assert.equal(dashboard.snapshot.summary.active, 3);
  assert.equal(dashboard.snapshot.summary.queued, 1);
  assert.equal(dashboard.snapshot.stats.lifetime.enqueued, 4);

  const firstTask = dashboard.snapshot.jobs[0].tasks.find((task) => task.downloadId === 1);
  const paused = await harness.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "pause",
    targetType: "task",
    id: firstTask.id,
    incognito: false
  });
  assert.deepEqual(harness.pauseCalls, [1]);
  assert.equal(paused.snapshot.summary.paused, 1);
  assert.equal(paused.snapshot.summary.queued, 1);
  assert.equal(activeAndPaused(paused.snapshot), 3, "Paused downloads must keep their scheduler slot");
  assert.equal(harness.downloadCalls.length, 3);

  const resumed = await harness.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "resume",
    targetType: "task",
    id: firstTask.id,
    incognito: false
  });
  assert.deepEqual(harness.resumeCalls, [1]);
  assert.equal(resumed.snapshot.summary.active, 3);
  assert.equal(resumed.snapshot.summary.queued, 1);
  assert.equal(activeAndPaused(resumed.snapshot), 3);

  await harness.emitDownloadChange(1, {
    state: "complete",
    bytesReceived: 2048,
    totalBytes: 2048,
    filename: "/Users/tester/Downloads/AnyDownload/example.test/rewritten-by-firefox.jpg"
  });
  await waitFor(
    () => harness.downloadCalls.length === 4,
    "Completing one download must advance the queued item"
  );

  dashboard = await harness.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  assert.equal(dashboard.snapshot.summary.complete, 1);
  assert.equal(dashboard.snapshot.summary.active, 3);
  assert.equal(dashboard.snapshot.summary.queued, 0);
  assert.equal(dashboard.snapshot.stats.lifetime.completed, 1);
  assert.equal(dashboard.snapshot.stats.lifetime.bytes, 2048);
  assert.equal(dashboard.snapshot.stats.today.completed, 1);
  assert.equal(dashboard.snapshot.stats.today.bytes, 2048);

  const persisted = JSON.stringify(harness.local.dump());
  assert.doesNotMatch(persisted, /\/Users\/tester/);
  assert.match(persisted, /rewritten-by-firefox\.jpg/);
}

async function testDirectVideoSingleAndBulkPassthrough() {
  const single = createHarness();
  const singleResponse = await single.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/videos",
    saveAs: true,
    pageTitle: "Video page",
    pageUrl: "https://example.test/videos",
    items: [{
      url: "https://media.example.test/direct/feature.mp4?token=keep",
      filename: "feature.mp4",
      mediaType: "video"
    }]
  });
  assert.equal(singleResponse.ok, true);
  assert.equal(singleResponse.queued, 1);
  assert.equal(single.downloadCalls.length, 1);
  assert.equal(
    single.downloadCalls[0].url,
    "https://media.example.test/direct/feature.mp4?token=keep"
  );
  assert.equal(single.downloadCalls[0].filename, "AnyDownload/videos/feature.mp4");
  assert.equal(single.downloadCalls[0].saveAs, true, "Single-video Save As must remain available");

  const bulk = createHarness();
  const bulkResponse = await bulk.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/video-bulk",
    saveAs: true,
    items: [
      {
        url: "https://media.example.test/direct/first.webm?signature=keep",
        filename: "first.webm",
        mediaType: "video"
      },
      {
        url: "https://media.example.test/direct/second.mov",
        filename: "second.mov",
        mediaType: "video"
      },
      {
        url: "data:video/mp4;base64,AQID",
        filename: "embedded.mp4",
        mediaType: "video"
      }
    ]
  });
  assert.equal(bulkResponse.ok, true);
  assert.equal(bulkResponse.queued, 3);
  assert.equal(bulk.downloadCalls.length, 3);
  assert.deepEqual(
    bulk.downloadCalls.slice(0, 2).map((call) => call.url),
    [
      "https://media.example.test/direct/first.webm?signature=keep",
      "https://media.example.test/direct/second.mov"
    ],
    "Bulk direct video URLs must reach Firefox without rewriting"
  );
  assert.deepEqual(
    bulk.downloadCalls.map((call) => call.filename),
    ["first.webm", "second.mov", "embedded.mp4"]
      .map((name) => `AnyDownload/video-bulk/${name}`)
  );
  assert.ok(bulk.downloadCalls[2].url.startsWith("blob:anydownload-"));
  assert.equal(bulk.createdObjectUrls[0], bulk.downloadCalls[2].url);
  assert.ok(
    bulk.downloadCalls.every((call) => call.saveAs === false),
    "Save As applies only when exactly one media file is requested"
  );
  await bulk.emitDownloadChange(bulk.downloadCalls[2].id, {
    state: "complete",
    bytesReceived: 3,
    totalBytes: 3
  });
  await waitFor(
    () => bulk.revokedObjectUrls.includes(bulk.createdObjectUrls[0]),
    "An embedded video object URL must be released after Firefox finishes"
  );
}

async function testYouTubeProviderReferencesStayDurableAndRefreshOnRetry() {
  const videoId = "dQw4w9WgXcQ";
  const submittedUrl =
    "https://rr0---sn-test.googlevideo.com/videoplayback?itag=18&expire=1111111111&token=submitted-secret";
  const resolvedUrls = [
    "https://rr1---sn-test.googlevideo.com/videoplayback?itag=18&expire=2222222222&token=fresh-first",
    "https://rr2---sn-test.googlevideo.com/videoplayback?itag=18&expire=3333333333&token=fresh-retry"
  ];
  const fetchCalls = [];
  const harness = createHarness({
    // This test is about the manual Retry action; automatic retries have
    // their own tests below.
    local: { [DOWNLOAD_SETTINGS_KEY]: { autoRetry: false } },
    fetch: async (url, init) => {
      const callIndex = fetchCalls.length;
      fetchCalls.push({ url: String(url), init: copy(init) });
      const directUrl = resolvedUrls[Math.min(callIndex, resolvedUrls.length - 1)];
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            playabilityStatus: { status: "OK" },
            videoDetails: {
              videoId,
              title: "Durable YouTube queue fixture",
              lengthSeconds: "42"
            },
            streamingData: {
              formats: [{
                itag: 18,
                url: directUrl,
                mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
                width: 640,
                height: 360,
                qualityLabel: "360p"
              }]
            }
          });
        }
      };
    }
  });

  const accepted = await harness.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/youtube",
    pageTitle: "Durable YouTube queue fixture",
    pageUrl: `https://www.youtube.com/watch?v=${videoId}`,
    items: [{
      url: submittedUrl,
      filename: "youtube-fixture.mp4",
      mediaType: "video"
    }]
  });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.queued, 1);
  await waitFor(() => harness.downloadCalls.length === 1, "The resolved YouTube file starts");
  assert.equal(fetchCalls.length, 1, "A claimed YouTube task must resolve one fresh direct URL");
  assert.equal(harness.downloadCalls[0].url, resolvedUrls[0]);

  let stored = storedQueue(harness.local.dump());
  const durableUrl = new URL(stored.jobs[0].tasks[0].url);
  assert.equal(durableUrl.origin, "https://www.youtube.com");
  assert.equal(durableUrl.pathname, "/watch");
  assert.equal(durableUrl.searchParams.get("v"), videoId);
  assert.equal(durableUrl.searchParams.get("anydownload_provider"), "youtube");
  assert.equal(durableUrl.searchParams.get("anydownload_itag"), "18");
  assert.deepEqual(
    Array.from(durableUrl.searchParams.keys()).sort(),
    ["anydownload_itag", "anydownload_provider", "v"],
    "Only the public video identity and selected itag may be durable"
  );
  const persistedText = JSON.stringify(harness.local.dump());
  assert.doesNotMatch(persistedText, /googlevideo\.com/i);
  assert.doesNotMatch(persistedText, /submitted-secret|fresh-first|fresh-retry/);

  const firstDownloadId = harness.downloadCalls[0].id;
  await harness.emitDownloadChange(firstDownloadId, {
    state: "interrupted",
    error: "NETWORK_FAILED"
  });
  await waitFor(() => {
    const state = storedQueue(harness.local.dump());
    return state && state.jobs[0].tasks[0].status === "interrupted";
  }, "The interrupted YouTube download must become retryable");

  const dashboard = await harness.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  const taskId = dashboard.snapshot.jobs[0].tasks[0].id;
  const retried = await harness.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "retry",
    targetType: "task",
    id: taskId,
    incognito: false
  });
  assert.equal(retried.ok, true);
  await waitFor(() => harness.downloadCalls.length === 2, "The retried YouTube file starts");
  assert.equal(fetchCalls.length, 2, "Retry must re-resolve instead of reusing an expiring media URL");
  assert.equal(harness.downloadCalls.length, 2);
  assert.equal(harness.downloadCalls[1].url, resolvedUrls[1]);
  stored = storedQueue(harness.local.dump());
  assert.equal(stored.jobs[0].tasks[0].url, durableUrl.href);
  assert.doesNotMatch(JSON.stringify(stored), /googlevideo\.com|fresh-first|fresh-retry/);
}

async function testInstagramDownloadsCarryOnlyCanonicalReferer() {
  const harness = createHarness();
  const response = await harness.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/instagram",
    pageTitle: "Instagram post",
    pageUrl: "https://www.instagram.com/p/Fixture123/",
    items: [
      {
        url: "https://scontent.cdninstagram.com/v/t51.29350-15/photo.jpg?token=one",
        filename: "photo.jpg",
        mediaType: "image"
      },
      {
        url: "https://scontent.cdninstagram.com/o1/v/t16/video.mp4?token=two",
        filename: "video.mp4",
        mediaType: "video"
      }
    ]
  });
  assert.equal(response.ok, true);
  assert.equal(response.queued, 2);
  assert.equal(harness.downloadCalls.length, 2);
  for (const call of harness.downloadCalls) {
    assert.deepEqual(call.headers, [
      { name: "Referer", value: "https://www.instagram.com/" }
    ]);
  }
}

async function testNormalAndPrivateStorageIsolation() {
  const harness = createHarness();
  await harness.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/public",
    items: [{ url: "https://public.example/image.jpg", filename: "public.jpg" }]
  });
  await harness.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/private",
    incognito: true,
    items: [{ url: "https://private-secret.example/image.jpg", filename: "secret.jpg" }]
  });

  const localText = JSON.stringify(harness.local.dump());
  const sessionText = JSON.stringify(harness.session.dump());
  assert.match(localText, /public\.example/);
  assert.doesNotMatch(localText, /private-secret\.example/);
  assert.match(sessionText, /private-secret\.example/);
  assert.doesNotMatch(sessionText, /public\.example/);
  assert.deepEqual(harness.downloadCalls.map((call) => call.incognito), [false, true]);

  const normal = await harness.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  const privateDashboard = await harness.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: true });
  assert.equal(normal.snapshot.summary.total, 1);
  assert.equal(privateDashboard.snapshot.summary.total, 1);
}

async function testPersistedRestartRecovery() {
  const first = createHarness();
  await first.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/restart",
    pageTitle: "Restart gallery",
    items: Array.from({ length: 5 }, (_, index) => ({
      url: `https://restart.example/${index + 1}.jpg`,
      filename: `restart-${index + 1}.jpg`
    }))
  });
  assert.equal(first.downloadCalls.length, 3);

  const local = first.local.dump();
  const state = local[QUEUE_STORAGE_KEY];
  const activeTasks = state.jobs[0].tasks.filter((task) => task.status === "in_progress");
  assert.equal(activeTasks.length, 3);
  const stranded = activeTasks[0];
  const strandedDownloadId = stranded.downloadId;
  stranded.status = "starting";
  stranded.downloadId = null;

  const retainedDownloads = Array.from(first.downloads.values())
    .filter((item) => item.id !== strandedDownloadId)
    .map(copy);
  const transientId = retainedDownloads[0].id;
  const restarted = createHarness({
    local,
    downloads: retainedDownloads,
    searchFailures: [transientId]
  });
  await waitFor(
    () => restarted.downloadCalls.length === 1,
    "Background evaluation must recover an unbound starting task and refill the free queue slot"
  );

  const dashboard = await restarted.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  assert.equal(dashboard.snapshot.summary.active, 3);
  assert.equal(dashboard.snapshot.summary.queued, 2);
  assert.equal(dashboard.snapshot.summary.failed, 0, "A transient search failure must not lose a download");
  assert.equal(restarted.downloadCalls[0].filename, "AnyDownload/restart/restart-1.jpg");
  assert.doesNotMatch(JSON.stringify(restarted.local.dump()), /\/Users\/tester/);
}

async function testStorageFailuresDoNotCorruptSchedulerState() {
  const rejectedAcceptance = createHarness();
  await rejectedAcceptance.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  rejectedAcceptance.failNextLocalSet((values) => {
    const state = values[QUEUE_STORAGE_KEY];
    return state && state.jobs.some((job) =>
      job.tasks.some((task) => task.status === "queued" && task.downloadId === null)
    );
  }, "Synthetic queue acceptance failure");
  const rejectedBatch = await rejectedAcceptance.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/rejected-acceptance",
    items: [{ url: "https://storage.example/rejected.jpg", filename: "rejected.jpg" }]
  });
  assert.equal(rejectedBatch.ok, false, "A queue that fails while storing a batch answers instead of rejecting");
  assert.match(rejectedBatch.error, /queue acceptance failure/);
  assert.deepEqual([rejectedBatch.queued, rejectedBatch.failed], [0, 0]);
  let dashboard = await rejectedAcceptance.send({
    type: "GET_DOWNLOAD_DASHBOARD",
    incognito: false
  });
  assert.equal(rejectedAcceptance.downloadCalls.length, 0);
  assert.equal(dashboard.snapshot.summary.total, 0, "A rejected batch must not remain cached for later startup");

  // A claim is not written before Firefox accepts the download: a stored
  // "starting" task without a download reads as queued anyway, so the pump
  // writes once, after binding what it started.
  const beforeStart = createHarness();
  await beforeStart.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  const writesBeforeStart = [];
  const originalSet = beforeStart.local.set.bind(beforeStart.local);
  beforeStart.local.set = async (values) => {
    writesBeforeStart.push(copy(values));
    return originalSet(values);
  };
  const acceptedBeforeStart = await beforeStart.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/pre-start-storage-failure",
    items: [{ url: "https://storage.example/pre-start.jpg", filename: "pre-start.jpg" }]
  });
  assert.equal(acceptedBeforeStart.ok, true);
  assert.equal(beforeStart.downloadCalls.length, 1);
  assert.equal(writesBeforeStart.some((values) => (values[QUEUE_STORAGE_KEY] || { jobs: [] }).jobs
    .some((job) => job.tasks.some((task) => task.status === "starting"))), false,
  "No write records an unstarted claim");
  assert.equal(writesBeforeStart.length, 2, "Acceptance and the pump write once each");
  dashboard = await beforeStart.send({
    type: "GET_DOWNLOAD_DASHBOARD",
    incognito: false
  });
  assert.equal(dashboard.snapshot.summary.active, 1);
  assert.equal(dashboard.snapshot.jobs[0].tasks[0].status, "in_progress");

  const afterStart = createHarness();
  await afterStart.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  afterStart.failNextLocalSet((values) => {
    const state = values[QUEUE_STORAGE_KEY];
    return state && state.jobs.some((job) =>
      job.tasks.some((task) => task.status === "in_progress" && Number.isInteger(task.downloadId))
    );
  }, "Synthetic post-bind persistence failure");
  const acceptedAfterStart = await afterStart.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/post-bind-storage-failure",
    items: [
      { url: "data:image/png;base64,AQID", filename: "embedded.png" },
      { url: "https://storage.example/second.jpg", filename: "second.jpg" },
      { url: "https://storage.example/third.jpg", filename: "third.jpg" },
      { url: "https://storage.example/fourth.jpg", filename: "fourth.jpg" }
    ]
  });
  assert.equal(acceptedAfterStart.ok, true, "A durably queued batch must remain accepted after a bind write fails");
  assert.equal(acceptedAfterStart.queued, 4);
  assert.match(acceptedAfterStart.warning, /post-bind persistence failure/);
  assert.equal(afterStart.downloadCalls.length, 3, "The pump writes once, after starting what it claimed");
  assert.equal(afterStart.createdObjectUrls.length, 1);
  assert.equal(
    afterStart.revokedObjectUrls.includes(afterStart.createdObjectUrls[0]),
    false,
    "A live data-download object URL must survive a post-bind persistence failure"
  );

  dashboard = await afterStart.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  assert.equal(afterStart.downloadCalls.length, 3, "An accepted native download must not be started twice");
  assert.equal(dashboard.snapshot.summary.active, 3);
  assert.equal(dashboard.snapshot.summary.queued, 1);
  assert.equal(dashboard.snapshot.summary.failed, 0);
  assert.ok(
    dashboard.snapshot.jobs[0].tasks.every((task) => task.status !== "starting"),
    "Unstarted claims must return to queued state when post-bind persistence fails"
  );
  const stored = storedQueue(afterStart.local.dump());
  const embeddedTask = stored.jobs[0].tasks.find((task) => task.filename === "embedded.png");
  assert.equal(embeddedTask.status, "in_progress");
  assert.equal(embeddedTask.downloadId, afterStart.downloadCalls[0].id);

  await afterStart.emitDownloadChange(afterStart.downloadCalls[0].id, {
    state: "complete",
    bytesReceived: 3,
    totalBytes: 3
  });
  assert.ok(
    afterStart.revokedObjectUrls.includes(afterStart.createdObjectUrls[0]),
    "The retained object URL must still be released when Firefox finishes"
  );
}

async function testMissedDownloadEventsPersistDuringDashboardReconciliation() {
  const harness = createHarness();
  await harness.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/missed-events",
    pageTitle: "Missed event test",
    items: [{ url: "https://missed.example/photo.jpg", filename: "photo.jpg" }]
  });
  let dashboard = await harness.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  const task = dashboard.snapshot.jobs[0].tasks[0];
  const nativeItem = harness.downloads.get(task.downloadId);

  nativeItem.paused = true;
  nativeItem.bytesReceived = 512;
  nativeItem.totalBytes = 1024;
  dashboard = await harness.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  assert.equal(dashboard.snapshot.summary.paused, 1);
  assert.equal(dashboard.snapshot.jobs[0].tasks[0].bytesReceived, 512);
  let stored = storedQueue(harness.local.dump());
  assert.equal(stored.jobs[0].tasks[0].status, "paused");
  assert.equal(stored.jobs[0].tasks[0].bytesReceived, 512);
  assert.equal(stored.jobs[0].tasks[0].totalBytes, 1024);

  const endTime = Math.max(stored.jobs[0].tasks[0].createdAt, Date.now());
  nativeItem.state = "complete";
  nativeItem.paused = false;
  nativeItem.bytesReceived = 1024;
  nativeItem.totalBytes = 1024;
  nativeItem.endTime = new Date(endTime).toISOString();
  dashboard = await harness.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  assert.equal(dashboard.snapshot.summary.complete, 1);
  assert.equal(dashboard.snapshot.stats.lifetime.completed, 1);
  assert.equal(dashboard.snapshot.stats.lifetime.bytes, 1024);
  stored = storedQueue(harness.local.dump());
  assert.equal(stored.jobs[0].tasks[0].status, "complete");
  assert.equal(stored.jobs[0].tasks[0].completedAt, endTime);
  assert.equal(stored.stats.lifetime.completed, 1);
  assert.equal(stored.stats.lifetime.bytesDownloaded, 1024);
  assert.equal(stored.history[0].finishedAt, endTime);
  assert.equal(stored.history[0].bytesDownloaded, 1024);
}

async function testPauseResumeCancelRetryHistoryAndClear() {
  const harness = createHarness();
  await harness.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/controls",
    pageTitle: "Control test",
    items: [{ url: "https://controls.example/photo.jpg", filename: "controlled-photo.jpg" }]
  });
  let dashboard = await harness.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  const task = dashboard.snapshot.jobs[0].tasks[0];
  const originalDownloadId = task.downloadId;

  let action = await harness.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "pause",
    targetType: "task",
    id: task.id,
    incognito: false
  });
  assert.equal(action.snapshot.summary.paused, 1);
  assert.deepEqual(harness.pauseCalls, [originalDownloadId]);

  action = await harness.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "resume",
    targetType: "job",
    id: dashboard.snapshot.jobs[0].id,
    incognito: false
  });
  assert.equal(action.snapshot.summary.active, 1);
  assert.deepEqual(harness.resumeCalls, [originalDownloadId]);

  action = await harness.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "cancel",
    targetType: "task",
    id: task.id,
    incognito: false
  });
  assert.equal(action.snapshot.summary.cancelled, 1);
  assert.deepEqual(harness.cancelCalls, [originalDownloadId]);
  assert.equal(action.snapshot.stats.lifetime.cancelled, 1);

  action = await harness.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "retry",
    targetType: "task",
    id: task.id,
    incognito: false
  });
  assert.equal(action.snapshot.summary.active, 1);
  assert.equal(harness.downloadCalls.length, 2);
  assert.equal(action.snapshot.jobs[0].tasks[0].attempt, 2);
  const retryDownloadId = action.snapshot.jobs[0].tasks[0].downloadId;

  // Force the terminal-event fallback path: even when downloads.search fails,
  // Firefox's absolute filename must be reduced to a safe leaf before storage.
  harness.searchFailures.add(retryDownloadId);
  await harness.emitDownloadChange(retryDownloadId, {
    state: "complete",
    bytesReceived: 4096,
    totalBytes: 4096,
    filename: "/Users/tester/Downloads/AnyDownload/controls/controlled-photo.jpg"
  });
  await waitFor(
    () => {
      const stored = storedQueue(harness.local.dump());
      return stored && stored.stats.lifetime.completed === 1;
    },
    "Retry completion must be reflected in persisted statistics"
  );

  dashboard = await harness.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  assert.equal(dashboard.snapshot.summary.complete, 1);
  assert.equal(dashboard.snapshot.stats.lifetime.completed, 1);
  assert.equal(dashboard.snapshot.stats.lifetime.cancelled, 1);
  assert.equal(dashboard.snapshot.stats.lifetime.bytes, 4096);
  const persistedBeforeClear = storedQueue(harness.local.dump());
  assert.equal(persistedBeforeClear.history.length, 1, "A finished job must be retained in history");

  action = await harness.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "clear_completed",
    targetType: "all",
    id: "",
    incognito: false
  });
  assert.equal(
    action.snapshot.summary.total,
    1,
    "Clear must retain a completed row while Firefox metadata is still unavailable"
  );
  harness.searchFailures.delete(retryDownloadId);
  await harness.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  action = await harness.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "clear_completed",
    targetType: "all",
    id: "",
    incognito: false
  });
  assert.equal(action.snapshot.summary.total, 0);
  assert.equal(action.snapshot.jobs.length, 1);
  assert.equal(action.snapshot.jobs[0].historyOnly, true);
  assert.equal(action.snapshot.jobs[0].tasks.length, 0);
  assert.equal(action.snapshot.stats.lifetime.completed, 1, "Clearing rows must preserve statistics");
  assert.equal(action.snapshot.stats.lifetime.cancelled, 1);
  assert.doesNotMatch(JSON.stringify(harness.local.dump()), /\/Users\/tester/);
}

async function testBoundControlsRequireNativeApiSuccess() {
  const unavailable = createHarness();
  await unavailable.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/unavailable-controls",
    items: Array.from({ length: 4 }, (_value, index) => ({
      url: `https://controls-unavailable.example/${index + 1}.jpg`,
      filename: `unavailable-${index + 1}.jpg`
    }))
  });
  let dashboard = await unavailable.send({
    type: "GET_DOWNLOAD_DASHBOARD",
    incognito: false
  });
  const activeTasks = dashboard.snapshot.jobs[0].tasks.filter((task) => task.status === "in_progress");
  const queuedTask = dashboard.snapshot.jobs[0].tasks.find((task) => task.status === "queued");
  const pauseApi = unavailable.browser.downloads.pause;
  delete unavailable.browser.downloads.pause;

  let action = await unavailable.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "pause",
    targetType: "task",
    id: activeTasks[0].id,
    incognito: false
  });
  assert.equal(action.ok, false);
  assert.match(action.error, /pause API is unavailable/);
  assert.equal(action.snapshot.jobs[0].tasks.find((task) => task.id === activeTasks[0].id).status, "in_progress");
  assert.equal(unavailable.pauseCalls.length, 0);

  action = await unavailable.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "pause",
    targetType: "task",
    id: queuedTask.id,
    incognito: false
  });
  assert.equal(action.ok, true, "An unbound queued task must pause without a native API");
  assert.equal(action.snapshot.jobs[0].tasks.find((task) => task.id === queuedTask.id).status, "paused");

  delete unavailable.browser.downloads.resume;
  action = await unavailable.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "resume",
    targetType: "task",
    id: queuedTask.id,
    incognito: false
  });
  assert.equal(action.ok, true, "An unbound paused task must resume without a native API");
  assert.equal(action.snapshot.jobs[0].tasks.find((task) => task.id === queuedTask.id).status, "queued");

  delete unavailable.browser.downloads.cancel;
  action = await unavailable.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "cancel",
    targetType: "task",
    id: activeTasks[1].id,
    incognito: false
  });
  assert.equal(action.ok, false);
  assert.match(action.error, /cancel API is unavailable/);
  assert.equal(action.snapshot.jobs[0].tasks.find((task) => task.id === activeTasks[1].id).status, "in_progress");
  assert.equal(unavailable.cancelCalls.length, 0);

  action = await unavailable.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "cancel",
    targetType: "task",
    id: queuedTask.id,
    incognito: false
  });
  assert.equal(action.ok, true, "An unbound task must cancel without a native API");
  assert.equal(action.snapshot.jobs[0].tasks.find((task) => task.id === queuedTask.id).status, "cancelled");

  unavailable.browser.downloads.pause = pauseApi;
  action = await unavailable.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "pause",
    targetType: "task",
    id: activeTasks[2].id,
    incognito: false
  });
  assert.equal(action.ok, true);
  assert.equal(action.snapshot.jobs[0].tasks.find((task) => task.id === activeTasks[2].id).status, "paused");
  action = await unavailable.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "resume",
    targetType: "task",
    id: activeTasks[2].id,
    incognito: false
  });
  assert.equal(action.ok, false);
  assert.match(action.error, /resume API is unavailable/);
  assert.equal(action.snapshot.jobs[0].tasks.find((task) => task.id === activeTasks[2].id).status, "paused");

  const rejecting = createHarness();
  await rejecting.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/rejected-controls",
    items: Array.from({ length: 3 }, (_value, index) => ({
      url: `https://controls-rejected.example/${index + 1}.jpg`,
      filename: `rejected-${index + 1}.jpg`
    }))
  });
  dashboard = await rejecting.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  const rejectedTasks = dashboard.snapshot.jobs[0].tasks;

  rejecting.rejectingDownloadApis.add("pause");
  action = await rejecting.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "pause",
    targetType: "task",
    id: rejectedTasks[0].id,
    incognito: false
  });
  assert.equal(action.ok, false);
  assert.match(action.error, /Synthetic pause failure/);
  assert.equal(action.snapshot.jobs[0].tasks.find((task) => task.id === rejectedTasks[0].id).status, "in_progress");
  assert.equal(rejecting.downloads.get(rejectedTasks[0].downloadId).paused, false);

  rejecting.rejectingDownloadApis.delete("pause");
  action = await rejecting.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "pause",
    targetType: "task",
    id: rejectedTasks[1].id,
    incognito: false
  });
  assert.equal(action.ok, true);
  rejecting.rejectingDownloadApis.add("resume");
  action = await rejecting.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "resume",
    targetType: "task",
    id: rejectedTasks[1].id,
    incognito: false
  });
  assert.equal(action.ok, false);
  assert.match(action.error, /Synthetic resume failure/);
  assert.equal(action.snapshot.jobs[0].tasks.find((task) => task.id === rejectedTasks[1].id).status, "paused");
  assert.equal(rejecting.downloads.get(rejectedTasks[1].downloadId).paused, true);

  rejecting.rejectingDownloadApis.add("cancel");
  action = await rejecting.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "cancel",
    targetType: "task",
    id: rejectedTasks[2].id,
    incognito: false
  });
  assert.equal(action.ok, false);
  assert.match(action.error, /Synthetic cancel failure/);
  assert.equal(action.snapshot.jobs[0].tasks.find((task) => task.id === rejectedTasks[2].id).status, "in_progress");
  assert.equal(rejecting.downloads.get(rejectedTasks[2].downloadId).state, "in_progress");
}

async function testTerminalMetadataReconciliation() {
  const harness = createHarness();
  await harness.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/reconcile",
    pageTitle: "Reconciliation test",
    items: [{ url: "https://reconcile.example/photo.jpg", filename: "photo.jpg" }]
  });
  const initial = await harness.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  const downloadId = initial.snapshot.jobs[0].tasks[0].downloadId;
  harness.searchFailures.add(downloadId);
  await harness.emitDownloadChange(downloadId, { state: "complete" });
  await waitFor(() => {
    const stored = storedQueue(harness.local.dump());
    return stored && stored.jobs[0].tasks[0].needsReconciliation === true;
  }, "A terminal fallback must be persisted for later metadata reconciliation");

  let stored = storedQueue(harness.local.dump());
  assert.equal(stored.stats.lifetime.completed, 1);
  assert.equal(stored.stats.lifetime.bytesDownloaded, 0);
  const nativeItem = harness.downloads.get(downloadId);
  nativeItem.bytesReceived = 8192;
  nativeItem.totalBytes = 8192;
  nativeItem.filename = "/Users/tester/Downloads/AnyDownload/reconcile/final-photo.jpg";
  harness.searchFailures.delete(downloadId);

  const reconciled = await harness.send({
    type: "GET_DOWNLOAD_DASHBOARD",
    incognito: false
  });
  assert.equal(reconciled.snapshot.stats.lifetime.completed, 1);
  assert.equal(reconciled.snapshot.stats.lifetime.bytes, 8192);
  assert.equal(reconciled.snapshot.stats.today.bytes, 8192);
  assert.equal(reconciled.snapshot.jobs[0].tasks[0].filename, "final-photo.jpg");
  stored = storedQueue(harness.local.dump());
  assert.equal(stored.jobs[0].tasks[0].needsReconciliation, false);
  assert.equal(stored.history[0].bytesDownloaded, 8192);
  assert.doesNotMatch(JSON.stringify(stored), /\/Users\/tester/);
}

async function testStartFailuresDoNotStrandQueuedItems() {
  const partiallyFailing = createHarness({ rejectFirstDownloads: 13 });
  await partiallyFailing.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/start-failures",
    items: Array.from({ length: 16 }, (_value, index) => ({
      url: `https://start-failures.example/${index}.jpg`,
      filename: `photo-${index}.jpg`
    }))
  });
  let dashboard = await partiallyFailing.send({
    type: "GET_DOWNLOAD_DASHBOARD",
    incognito: false
  });
  assert.equal(partiallyFailing.downloadCalls.length, 16);
  assert.equal(dashboard.snapshot.summary.failed, 13);
  assert.equal(dashboard.snapshot.summary.active, 3);
  assert.equal(dashboard.snapshot.summary.queued, 0);

  const fullyFailing = createHarness({ rejectFirstDownloads: 20 });
  await fullyFailing.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/all-start-failures",
    items: Array.from({ length: 20 }, (_value, index) => ({
      url: `https://all-start-failures.example/${index}.jpg`,
      filename: `photo-${index}.jpg`
    }))
  });
  dashboard = await fullyFailing.send({
    type: "GET_DOWNLOAD_DASHBOARD",
    incognito: false
  });
  assert.equal(fullyFailing.downloadCalls.length, 20);
  assert.equal(dashboard.snapshot.summary.failed, 20);
  assert.equal(dashboard.snapshot.summary.active, 0);
  assert.equal(dashboard.snapshot.summary.queued, 0);
  const persistedTasks = storedQueue(fullyFailing.local.dump()).jobs[0].tasks;
  assert.ok(persistedTasks.every((task) => task.status === "interrupted"));
}

async function testFinishedDetailsMakeRoomWithoutLosingHistory() {
  let queueState = DownloadQueue.emptyState(Date.UTC(2026, 7, 7));
  for (let index = 0; index < DownloadQueue.MAX_STORED_JOBS; index += 1) {
    const now = Date.UTC(2026, 7, 7) + index + 1;
    const enqueued = DownloadQueue.enqueueBatch(queueState, [{
      url: `https://finished.example/${index}.jpg`,
      filename: `finished-${index}.jpg`
    }], {
      now,
      label: `Finished ${index}`,
      folder: "AnyDownload/finished",
      idFactory(kind) {
        return `${kind}-finished-${index}`;
      }
    });
    queueState = enqueued.state;
    const task = queueState.jobs.find((job) => job.id === enqueued.jobId).tasks[0];
    queueState = DownloadQueue.interruptTask(queueState, task.id, "Synthetic failure", { now });
  }
  assert.equal(queueState.jobs.length, DownloadQueue.MAX_STORED_JOBS);
  assert.equal(queueState.history.length, DownloadQueue.MAX_HISTORY_ITEMS);
  const oldestJobId = queueState.jobs[0].id;

  const harness = createHarness({ local: { [QUEUE_STORAGE_KEY]: queueState } });
  const response = await harness.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/new",
    pageTitle: "New batch",
    items: [{ url: "https://new.example/photo.jpg", filename: "new-photo.jpg" }]
  });
  assert.equal(response.ok, true);
  assert.equal(response.queued, 1);
  const stored = storedQueue(harness.local.dump());
  assert.equal(stored.jobs.length, DownloadQueue.MAX_STORED_JOBS);
  assert.ok(!stored.jobs.some((job) => job.id === oldestJobId));
  assert.ok(stored.jobs.some((job) => job.label === "New batch"));
  assert.ok(stored.history.some((item) => item.jobId === oldestJobId));

  const dashboard = await harness.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  const compact = dashboard.snapshot.jobs.find((job) => job.id === oldestJobId);
  assert.ok(compact, "A pruned finished batch must remain as compact history");
  assert.equal(compact.historyOnly, true);
  assert.equal(compact.tasks.length, 0);
}

async function testLargeBatchPrunesFinishedDetailsInOnePass() {
  const now = Date.UTC(2026, 7, 7);
  const seed = DownloadQueue.enqueueBatch(DownloadQueue.emptyState(now),
    Array.from({ length: 50 }, (_, index) => ({
      url: `https://finished.example/${index}.jpg`, filename: `${index}.jpg`
    })), { now, idFactory: (kind, index) => `${kind}-seed-${index}` });
  const finished = DownloadQueue.cancelTasks(seed.state,
    seed.state.jobs[0].tasks.map((task) => task.id), { now: now + 1 }).state;
  const jobs = Array.from({ length: 100 }, (_, index) => ({
    ...finished.jobs[0],
    id: `job-finished-${index}`,
    createdAt: now + index,
    finishedAt: now + index + 1,
    tasks: finished.jobs[0].tasks.map((task, taskIndex) => ({
      ...task, id: `task-finished-${index}-${taskIndex}`
    }))
  }));
  const queueState = DownloadQueue.hydrate({
    ...finished, jobs,
    history: jobs.map((job) => ({ ...finished.history[0], jobId: job.id })),
    stats: {
      ...finished.stats,
      lifetime: { ...finished.stats.lifetime, enqueued: 5000, cancelled: 5000 }
    }
  }, { now: now + 101, recoverInFlight: false });
  assert.equal(queueState.jobs.flatMap((job) => job.tasks).length, DownloadQueue.MAX_STORED_TASKS);
  const harness = createHarness({ local: { [QUEUE_STORAGE_KEY]: queueState } });
  const response = await harness.send({
    type: "DOWNLOAD_BATCH", pageTitle: "Replacement batch", folder: "AnyDownload/new",
    items: Array.from({ length: 1500 }, (_, index) => ({
      url: `https://new.example/${index}.jpg`, filename: `new-${index}.jpg`
    }))
  });
  assert.equal(response.ok, true);
  assert.equal(response.queued, 1500);
  const stored = storedQueue(harness.local.dump());
  assert.equal(stored.jobs.length, 71);
  assert.equal(stored.jobs.flatMap((job) => job.tasks).length, DownloadQueue.MAX_STORED_TASKS);
  assert.ok(!stored.jobs.some((job) => job.id === "job-finished-29"));
  assert.ok(stored.jobs.some((job) => job.id === "job-finished-30"));
  assert.ok(stored.history.some((item) => item.jobId === "job-finished-0"),
    "Evicted details must retain compact history");
  assert.equal(harness.queueHydrationCalls, 2,
    "Load the stored queue (the empty private one is not loaded) and validate the retained queue once, regardless of jobs evicted");
}

async function testBulkControlsAtQueueLimit() {
  const harness = createHarness();
  const response = await harness.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/large-controls",
    pageTitle: "Large controls",
    items: Array.from({ length: 1500 }, (_value, index) => ({
      url: `https://large-controls.example/${index}.jpg`,
      filename: `large-${index}.jpg`
    }))
  });
  assert.equal(response.queued, 1500);
  assert.equal(harness.downloadCalls.length, 3);

  let action = await harness.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "pause",
    targetType: "all",
    id: "",
    incognito: false
  });
  assert.equal(action.snapshot.summary.paused, 1500);
  assert.equal(harness.pauseCalls.length, 3);
  assert.equal(harness.downloadCalls.length, 3);

  action = await harness.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "resume",
    targetType: "all",
    id: "",
    incognito: false
  });
  assert.equal(action.snapshot.summary.active, 3);
  assert.equal(action.snapshot.summary.queued, 1497);
  assert.equal(harness.resumeCalls.length, 3);
  assert.equal(harness.downloadCalls.length, 3, "Bulk resume must respect concurrency");

  action = await harness.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "cancel",
    targetType: "all",
    id: "",
    incognito: false
  });
  assert.equal(action.snapshot.summary.cancelled, 1500);
  assert.equal(action.snapshot.stats.lifetime.cancelled, 1500);
  assert.equal(harness.cancelCalls.length, 3);
}

async function testBulkRetryLeavesCancelledTasksAlone() {
  const baseTime = Date.now() - 10000;
  let state = DownloadQueue.emptyState(baseTime);
  const mixedResult = DownloadQueue.enqueueBatch(state, [
    { url: "https://retry-scope.example/interrupted.jpg", filename: "interrupted.jpg" },
    { url: "https://retry-scope.example/cancelled.jpg", filename: "cancelled.jpg" }
  ], {
    now: baseTime,
    folder: "AnyDownload/retry-scope",
    label: "Mixed retry scope",
    idFactory(kind, index) {
      return `${kind}-mixed-${index}`;
    }
  });
  state = mixedResult.state;
  const mixedJob = state.jobs.find((job) => job.id === mixedResult.jobId);
  const interruptedTaskId = mixedJob.tasks[0].id;
  const cancelledTaskId = mixedJob.tasks[1].id;
  state = DownloadQueue.interruptTask(state, interruptedTaskId, "Synthetic failure", {
    now: baseTime + 1
  });
  state = DownloadQueue.cancelTask(state, cancelledTaskId, {
    now: baseTime + 2
  });

  const cancelledResult = DownloadQueue.enqueueBatch(state, [{
    url: "https://retry-scope.example/cancelled-job.jpg",
    filename: "cancelled-job.jpg"
  }], {
    now: baseTime + 3,
    folder: "AnyDownload/retry-scope",
    label: "Cancelled job",
    idFactory(kind, index) {
      return `${kind}-cancelled-${index}`;
    }
  });
  state = cancelledResult.state;
  const cancelledJob = state.jobs.find((job) => job.id === cancelledResult.jobId);
  const otherCancelledTaskId = cancelledJob.tasks[0].id;
  state = DownloadQueue.cancelTask(state, otherCancelledTaskId, {
    now: baseTime + 4
  });

  const harness = createHarness({ local: { [QUEUE_STORAGE_KEY]: state } });
  let action = await harness.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "retry",
    targetType: "job",
    id: mixedResult.jobId,
    incognito: false
  });
  assert.equal(harness.downloadCalls.length, 1, "Job retry must restart only interrupted tasks");
  let tasks = action.snapshot.jobs.flatMap((job) => job.tasks);
  assert.equal(tasks.find((task) => task.id === interruptedTaskId).status, "in_progress");
  assert.equal(tasks.find((task) => task.id === cancelledTaskId).status, "cancelled");

  action = await harness.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "retry",
    targetType: "all",
    id: "",
    incognito: false
  });
  assert.equal(harness.downloadCalls.length, 1, "Retry all must not restart cancelled tasks");
  tasks = action.snapshot.jobs.flatMap((job) => job.tasks);
  assert.equal(tasks.find((task) => task.id === cancelledTaskId).status, "cancelled");
  assert.equal(tasks.find((task) => task.id === otherCancelledTaskId).status, "cancelled");

  action = await harness.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "retry",
    targetType: "task",
    id: cancelledTaskId,
    incognito: false
  });
  assert.equal(harness.downloadCalls.length, 2, "An explicit task retry may restart a cancelled task");
  tasks = action.snapshot.jobs.flatMap((job) => job.tasks);
  assert.equal(tasks.find((task) => task.id === cancelledTaskId).status, "in_progress");
  assert.equal(tasks.find((task) => task.id === cancelledTaskId).attempt, 2);
  assert.equal(tasks.find((task) => task.id === otherCancelledTaskId).status, "cancelled");
}

async function testProgressEventsAvoidDurableWriteAmplification() {
  const harness = createHarness();
  await harness.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/progress-writes",
    items: [{
      url: "https://progress.example/photo.jpg",
      filename: "photo.jpg"
    }]
  });

  const writesBeforeProgress = harness.local.setCallCount;
  await harness.emitDownloadChange(1, {
    bytesReceived: 512,
    totalBytes: 4096
  });
  assert.equal(
    harness.local.setCallCount,
    writesBeforeProgress,
    "A byte-only progress event must not rewrite the full durable queue"
  );
  assert.equal(
    storedQueue(harness.local.dump()).jobs[0].tasks[0].bytesReceived,
    0,
    "Transient progress can remain in memory until reconciliation"
  );

  // Open managers ask for statuses after every queue write; reconciling a
  // running download's byte counters must not write again and loop.
  harness.downloads.get(1).bytesReceived = 2048;
  harness.downloads.get(1).totalBytes = 4096;
  for (let request = 0; request < 3; request += 1) {
    await harness.send({
      type: "GET_MEDIA_DOWNLOAD_STATUS",
      pageUrl: "https://progress.example/page",
      incognito: false,
      items: [{ url: "https://progress.example/photo.jpg" }]
    });
  }
  const dashboard = await harness.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  assert.equal(
    harness.local.setCallCount,
    writesBeforeProgress,
    "Status and dashboard reconciles of byte-only progress must not rewrite the durable queue"
  );
  assert.equal(dashboard.snapshot.jobs[0].tasks[0].bytesReceived, 2048, "Live byte counters still reach the dashboard");

  // The Downloads page sends the revision it shows; an unchanged queue
  // answers without a snapshot, a changed one with a new revision.
  assert.equal(typeof dashboard.revision, "string");
  assert.equal(typeof dashboard.snapshot.jobs[0].revision, "string");
  const unchanged = await harness.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false, revision: dashboard.revision });
  assert.deepEqual(unchanged, { ok: true, unchanged: true, revision: dashboard.revision });
  const stale = await harness.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false, revision: "an-older-one" });
  assert.equal(stale.revision, dashboard.revision);
  assert.equal(stale.snapshot.jobs[0].revision, dashboard.snapshot.jobs[0].revision,
    "A job copied without a visible change keeps its revision");
  harness.downloads.get(1).bytesReceived = 3072;
  const progressed = await harness.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false, revision: dashboard.revision });
  assert.notEqual(progressed.revision, dashboard.revision);
  assert.equal(progressed.snapshot.jobs[0].tasks[0].bytesReceived, 3072);
  assert.notEqual(progressed.snapshot.jobs[0].revision, dashboard.snapshot.jobs[0].revision);
  // A batch the page names comes as a reference until it changes.
  const referenced = await harness.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false,
    knownJobs: [progressed.snapshot.jobs[0].revision] });
  assert.deepEqual(referenced.snapshot.jobs[0],
    { id: progressed.snapshot.jobs[0].id, revision: progressed.snapshot.jobs[0].revision, same: true });
  harness.downloads.get(1).bytesReceived = 3500;
  const moved = await harness.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false,
    knownJobs: [progressed.snapshot.jobs[0].revision] });
  assert.equal(moved.snapshot.jobs[0].tasks[0].bytesReceived, 3500);

  await harness.emitDownloadChange(1, {
    state: "complete",
    bytesReceived: 4096,
    totalBytes: 4096
  });
  assert.ok(
    harness.local.setCallCount > writesBeforeProgress,
    "A terminal event must still persist queue and ledger state immediately"
  );
  assert.equal(
    storedQueue(harness.local.dump()).jobs[0].tasks[0].bytesReceived,
    4096
  );
}

// A completed file rewrites only the running work, once; finished batches
// and the ledger are written together a little later.
async function testCompletedFilesWriteOnce() {
  const harness = createHarness();
  // Older finished work that a completed file must not rewrite.
  await harness.send(batchMessage(40, "older"));
  for (let id = 1; id <= 40; id += 1) {
    await harness.emitDownloadChange(id, { state: "complete", bytesReceived: 5, totalBytes: 5 });
  }
  await waitFor(() => harness.downloadCalls.length === 40, "The older batch finishes");
  const writes = [];
  const originalSet = harness.local.set.bind(harness.local);
  harness.local.set = async (values) => {
    writes.push(Object.keys(values).sort());
    return originalSet(values);
  };
  const count = 30;
  await harness.send(batchMessage(count, "measured"));
  const firstId = 41;
  writes.length = 0;
  for (let id = firstId; id < firstId + count; id += 1) {
    await harness.emitDownloadChange(id, { state: "complete", bytesReceived: 5, totalBytes: 5 });
  }
  await waitFor(() => storedQueue(harness.local.dump()).jobs.every((job) => job.status === "complete"),
    "The measured batch finishes");
  await harness.fireTimers(LEDGER_TIMER_MS);
  const queueWrites = writes.filter((keys) => keys.includes(QUEUE_STORAGE_KEY)).length;
  const historyWrites = writes.filter((keys) => keys.includes(QUEUE_HISTORY_KEY)).length;
  const ledgerWrites = writes.filter((keys) => keys.includes("downloadLedger:v1")).length;
  assert.ok(queueWrites <= count + 1, `One queue write per completed file (${queueWrites} for ${count})`);
  assert.equal(historyWrites, 1, "Finished batches are written once, not per file");
  assert.equal(ledgerWrites, 1, "The ledger is written once for both batches");
  const stored = harness.local.dump();
  assert.equal(stored[QUEUE_STORAGE_KEY].jobs.length, 0, "Only running work stays in the queue record");
  assert.equal(stored[QUEUE_HISTORY_KEY].jobs.length, 2);
  assert.equal(await mediaStatus(harness, "measured", 3), "downloaded");

  // Files of a long batch reach the ledger in groups while it runs.
  const running = createHarness();
  await running.send(batchMessage(4, "running"));
  await running.emitDownloadChange(1, { state: "complete", bytesReceived: 5, totalBytes: 5 });
  assert.equal(running.local.dump()["downloadLedger:v1"], undefined, "One file of a running batch waits");
  assert.equal(await mediaStatus(running, "running", 1), "downloaded", "The queue still marks it as downloaded");
  await running.fireTimers(LEDGER_TIMER_MS);
  await waitFor(() => running.local.dump()["downloadLedger:v1"], "The ledger is written after a short delay");
  assert.equal(running.local.dump()["downloadLedger:v1"].entries.length, 1);

  // The background may stop before that: the next one writes what is missing.
  const stopped = createHarness();
  await stopped.send(batchMessage(1, "stopped"));
  await stopped.emitDownloadChange(1, { state: "complete", bytesReceived: 5, totalBytes: 5 });
  assert.equal(stopped.local.dump()["downloadLedger:v1"], undefined);
  const next = createHarness({ local: stopped.local.dump(), downloads: Array.from(stopped.downloads.values()) });
  await waitFor(() => next.local.dump()["downloadLedger:v1"], "A background that starts again writes the ledger");
  assert.equal(next.local.dump()["downloadLedger:v1"].entries.length, 1);

  // Clearing finished files writes the ledger first.
  const clearing = createHarness();
  await clearing.send(batchMessage(4, "clearing"));
  await clearing.emitDownloadChange(1, { state: "complete", bytesReceived: 5, totalBytes: 5 });
  await queueAction(clearing, "clear_completed", "all", "");
  assert.equal(clearing.local.dump()["downloadLedger:v1"].entries.length, 1);
}

// Up to 1.35 the queue was one record; it loads as before and the next write
// moves finished jobs to their own record. A ledger written by another
// context (cloud sync) is read again.
// A wake of the background page with nothing running reads only the small
// record of running work; a record from 1.35 is split at its first load.
async function testWakeWithoutRunningWork() {
  const first = createHarness();
  await first.send(batchMessage(3, "finished"));
  for (let id = 1; id <= 3; id += 1) {
    await first.emitDownloadChange(id, { state: "complete", bytesReceived: 5, totalBytes: 5 });
  }
  await first.fireTimers(LEDGER_TIMER_MS);
  await waitFor(() => first.local.dump()[QUEUE_STORAGE_KEY].jobs.length === 0, "The batch is filed as finished");
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const woken = createHarness({ local: first.local.dump(), downloads: Array.from(first.downloads.values()) });
  await settle();
  assert.equal(woken.queueHydrationCalls, 0, "Finished jobs are not read and parsed on a wake");
  const dashboard = await woken.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  assert.equal(dashboard.snapshot.jobs[0].counts.complete, 3, "The Downloads page still lists them");

  const legacy = first.local.dump();
  legacy[QUEUE_STORAGE_KEY] = storedQueue(legacy);
  delete legacy[QUEUE_HISTORY_KEY];
  const upgraded = createHarness({ local: legacy, downloads: Array.from(first.downloads.values()) });
  await settle();
  assert.equal(upgraded.queueHydrationCalls, 1);
  const split = upgraded.local.dump();
  assert.equal(split[QUEUE_STORAGE_KEY].jobs.length, 0, "An old single record is split at once");
  assert.equal(split[QUEUE_HISTORY_KEY].jobs.length, 1);
  const later = createHarness({ local: split, downloads: Array.from(first.downloads.values()) });
  await settle();
  assert.equal(later.queueHydrationCalls, 0);
}

// A Bunkr address signed more than about two hours ago cannot be signed
// again here: the file fails at once with what to do.
async function testExpiredBunkrLinksFailClearly() {
  const harness = createHarness();
  const seconds = Math.floor(Date.now() / 1000);
  const link = (name, ex) => `https://brick.scdn.st/${name}.jpg?token=abcdEFGH1234_-&ex=${ex}`;
  const queued = await harness.send({
    type: "DOWNLOAD_BATCH", folder: "AnyDownload/bunkr", pageTitle: "Album", pageUrl: "https://bunkr.cr/a/AbCd1234",
    items: [
      { url: link("expired", seconds - 60), filename: "expired.jpg" },
      { url: link("valid", seconds + 3600), filename: "valid.jpg" }
    ]
  });
  assert.equal(queued.ok, true);
  await waitFor(() => harness.downloadCalls.length === 1, "The valid file starts");
  assert.match(harness.downloadCalls[0].url, /valid\.jpg/);
  const dashboard = await harness.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  const expired = dashboard.snapshot.jobs[0].tasks.find((task) => task.filename.endsWith("expired.jpg"));
  assert.equal(expired.status, "interrupted");
  assert.equal(expired.error, "The Bunkr link expired. Rescan the album, then download the files again.");
  assert.equal(expired.retryAt, 0, "An expired link is not retried automatically");

  // A large album whose links all expired ends at once, not a few files per
  // write of the whole queue.
  const album = createHarness();
  const writesBefore = album.local.setCallCount;
  await album.send({
    type: "DOWNLOAD_BATCH", folder: "AnyDownload/bunkr", pageUrl: "https://bunkr.cr/a/AbCd1234",
    items: Array.from({ length: 400 }, (_value, index) => ({ url: link(`old-${index}`, seconds - 60), filename: `old-${index}.jpg` }))
  });
  assert.equal(album.downloadCalls.length, 0);
  const ended = (await album.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false })).snapshot;
  assert.equal(ended.jobs[0].status, "interrupted");
  assert.equal(ended.stats.lifetime.failed, 400, "Every file is counted once");
  assert.ok(album.local.setCallCount - writesBefore <= 4, `${album.local.setCallCount - writesBefore} writes`);

  // The same parameters on another site mean nothing.
  const other = createHarness();
  await other.send({
    type: "DOWNLOAD_BATCH", folder: "AnyDownload/other", pageUrl: "https://gallery.example/a/1",
    items: [{ url: link("other", seconds - 60), filename: "other.jpg" }]
  });
  await waitFor(() => other.downloadCalls.length === 1, "Another site's file starts");
}

async function testQueueRecordMigrationAndLedgerCache() {
  const first = createHarness();
  await first.send(batchMessage(2, "legacy"));
  await first.emitDownloadChange(1, { state: "complete", bytesReceived: 5, totalBytes: 5 });
  await first.emitDownloadChange(2, { state: "complete", bytesReceived: 5, totalBytes: 5 });
  await first.send(batchMessage(4, "active"));
  const legacy = first.local.dump();
  legacy[QUEUE_STORAGE_KEY] = storedQueue(legacy);
  delete legacy[QUEUE_HISTORY_KEY];
  const legacyJobs = legacy[QUEUE_STORAGE_KEY].jobs.map((job) => job.id);
  const upgraded = createHarness({ local: legacy, downloads: Array.from(first.downloads.values()) });
  const before = await upgraded.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  assert.deepEqual(before.snapshot.jobs.map((job) => job.id).sort(), legacyJobs.slice().sort());
  await upgraded.emitDownloadChange(3, { state: "complete", bytesReceived: 5, totalBytes: 5 });
  const stored = upgraded.local.dump();
  assert.deepEqual(stored[QUEUE_HISTORY_KEY].jobs.map((job) => job.id), [legacyJobs[0]]);
  assert.deepEqual(stored[QUEUE_STORAGE_KEY].jobs.map((job) => job.id), [legacyJobs[1]]);
  assert.deepEqual(storedQueue(stored).jobs.map((job) => job.id), legacyJobs, "Creation order is kept");
  const after = await upgraded.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  assert.deepEqual(after.snapshot.jobs.map((job) => job.id), before.snapshot.jobs.map((job) => job.id));

  // The ledger is cached between lookups, and a write by another context
  // replaces the cached copy.
  assert.equal(await mediaStatus(upgraded, "other", 1), "new");
  const reads = [];
  const originalGet = upgraded.local.get.bind(upgraded.local);
  upgraded.local.get = async (keys) => {
    reads.push(keys);
    return originalGet(keys);
  };
  assert.equal(await mediaStatus(upgraded, "other", 1), "new");
  assert.equal(reads.filter((keys) => String(keys).includes("downloadLedger")).length, 0, "A cached ledger is not read again");
  const DownloadLedger = require("../extension/shared/download-ledger.js");
  await upgraded.local.set({ "downloadLedger:v1": DownloadLedger.recordCompletions(DownloadLedger.emptyState(), [{
    siteKey: "https://other.example",
    fingerprint: DownloadLedger.mediaFingerprint({ url: "https://cdn.other.example/1.jpg" }),
    filename: "other-1.jpg"
  }]) });
  assert.equal(await mediaStatus(upgraded, "other", 1), "downloaded", "A foreign ledger write is seen");
}

async function testCompletedDownloadLedgerAndStatusLookup() {
  const harness = createHarness();
  const queued = await harness.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/ledger",
    pageTitle: "Ledger gallery",
    pageUrl: "https://gallery.example.test/page",
    items: [{
      url: "https://cdn.example.test/photo.jpg?size=large&token=first&expires=100",
      filename: "photo.jpg",
      identityKey: "gallery-photo-1"
    }]
  });
  assert.equal(queued.ok, true);

  let status = await harness.send({
    type: "GET_MEDIA_DOWNLOAD_STATUS",
    pageUrl: "https://gallery.example.test/other",
    incognito: false,
    items: [{
      url: "https://cdn.example.test/refreshed.jpg?token=second",
      identityKey: "gallery-photo-1"
    }]
  });
  assert.equal(status.ok, true);
  assert.equal(status.statuses[0].status, "queued");
  assert.match(status.statuses[0].fingerprint, /^[a-f0-9]{16}$/);

  await harness.emitDownloadChange(1, {
    state: "complete",
    bytesReceived: 4096,
    totalBytes: 4096,
    filename: "/Users/tester/Downloads/AnyDownload/ledger/final-photo.jpg"
  });
  await harness.fireTimers(LEDGER_TIMER_MS);
  await waitFor(
    () => Boolean(harness.local.dump()["downloadLedger:v1"]),
    "A completed queue task must be written to the download ledger"
  );

  status = await harness.send({
    type: "GET_MEDIA_DOWNLOAD_STATUS",
    pageUrl: "https://gallery.example.test/page-two",
    incognito: false,
    items: [{
      url: "https://cdn.example.test/another-signed-url.jpg?expires=999",
      identityKey: "gallery-photo-1"
    }]
  });
  assert.equal(status.statuses[0].status, "downloaded");
  assert.equal(status.statuses[0].filename, "final-photo.jpg");
  assert.ok(status.statuses[0].completedAt > 0);

  const ledgerJson = JSON.stringify(harness.local.dump()["downloadLedger:v1"]);
  assert.doesNotMatch(ledgerJson, /cdn\.example\.test|token=|expires=/, "The ledger must store fingerprints rather than media URLs");
  const privateStatus = await harness.send({
    type: "GET_MEDIA_DOWNLOAD_STATUS",
    pageUrl: "https://gallery.example.test/page",
    incognito: true,
    items: [{
      url: "https://cdn.example.test/photo.jpg",
      identityKey: "gallery-photo-1"
    }]
  });
  assert.equal(privateStatus.statuses[0].status, "new", "Normal completion state must not leak into private windows");
}

async function testTelegramSourceTransfer() {
  const harness = createHarness({ nativeBlob: true });
  const page = "https://web.telegram.org/k/#-123";
  const source = "blob:https://web.telegram.org/01234567-abcd-1234-abcd-012345678901";
  harness.browser.tabs.query = async () => [{ id: 77, url: page, incognito: false }];
  harness.browser.tabs.get = async (id) => ({ id, url: page, incognito: false });
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]);
  harness.browser.scripting.executeScript = async (options) => {
    assert.equal(options.target.tabId, 77);
    assert.equal(options.world, "MAIN");
    assert.deepEqual(Array.from(options.args), [source, page, 0]);
    return [{ result: { data: bytes.toString("base64"), total: bytes.length, type: "image/jpeg" } }];
  };
  const result = await harness.send({ type: "DOWNLOAD_BATCH", pageUrl: page,
    folder: "Telegram", items: [{ url: source, filename: "photo.jpg", mediaType: "image" }] });
  assert.equal(result.ok, true);
  // The transfer runs outside the queue lock; the download follows it.
  await waitFor(() => harness.downloadCalls.length === 1, "The transferred file starts");
  assert.equal(harness.downloadCalls[0].url, harness.createdObjectUrls[0]);
  assert.notEqual(harness.downloadCalls[0].url, source, "Firefox must receive an extension-owned blob");
  assert.equal(harness.revokedObjectUrls.length, 0, "Retain bytes until native completion");
  await harness.emitDownloadChange(harness.downloadCalls[0].id, { state: "complete", bytesReceived: bytes.length });
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.deepEqual(harness.revokedObjectUrls, harness.createdObjectUrls);
}

// A slow Telegram transfer runs outside the queue lock: other queue work
// answers meanwhile, and a file paused, resumed and claimed again during the
// transfer starts once.
async function testSlowTransferDoesNotHoldTheQueue() {
  const harness = createHarness({ nativeBlob: true });
  const page = "https://web.telegram.org/k/#-123";
  const source = (index) => `blob:https://web.telegram.org/01234567-abcd-1234-abcd-01234567890${index}`;
  harness.browser.tabs.query = async () => [{ id: 77, url: page, incognito: false }];
  harness.browser.tabs.get = async (id) => ({ id, url: page, incognito: false });
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]);
  const transfers = [];
  harness.browser.scripting.executeScript = (options) => new Promise((resolve) => {
    transfers.push({ url: options.args[0], release: () => resolve([{ result: {
      data: bytes.toString("base64"), total: bytes.length, type: "image/jpeg"
    } }]) });
  });
  const accepted = await harness.send({ type: "DOWNLOAD_BATCH", pageUrl: page, folder: "Telegram",
    items: [{ url: source(1), filename: "one.jpg", mediaType: "image" }] });
  assert.equal(accepted.ok, true, "Adding files does not wait for a transfer");
  await waitFor(() => transfers.length === 1, "The transfer starts");
  const dashboard = await dashboardOf(harness);
  assert.equal(dashboard.summary.active, 1, "The file being transferred keeps its slot");
  const taskId = dashboard.jobs[0].tasks[0].id;
  assert.equal((await queueAction(harness, "pause", "task", taskId)).ok, true,
    "Pausing answers while the transfer runs");
  assert.equal((await queueAction(harness, "resume", "task", taskId)).ok, true);
  await waitFor(() => transfers.length === 2, "The file claimed again transfers again");
  transfers[0].release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(harness.downloadCalls.length, 0, "An outdated claim does not start the file");
  transfers[1].release();
  await waitFor(() => harness.downloadCalls.length === 1, "The current claim starts the file");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(harness.downloadCalls.length, 1, "The file starts once");

  // A file cancelled during its transfer does not start.
  const second = await harness.send({ type: "DOWNLOAD_BATCH", pageUrl: page, folder: "Telegram",
    items: [{ url: source(2), filename: "two.jpg", mediaType: "image" }] });
  assert.equal(second.ok, true);
  await waitFor(() => transfers.length === 3, "The second transfer starts");
  const secondTask = (await dashboardOf(harness)).jobs.find((job) => job.tasks[0].filename === "two.jpg").tasks[0];
  await queueAction(harness, "cancel", "task", secondTask.id);
  transfers[2].release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(harness.downloadCalls.length, 1, "A cancelled file does not start");
  assert.equal(harness.revokedObjectUrls.length, harness.createdObjectUrls.length - 1,
    "Bytes of transfers that were not used are released");
}

async function testTrackerRunKeepsConcurrentPauseAndDeletion() {
  let onFetch = null;
  const harness = createHarness({
    fetch: async (url) => {
      if (onFetch) {
        await onFetch();
      }
      return {
        ok: false,
        status: 500,
        url,
        headers: { get: () => null }
      };
    }
  });
  const created = await harness.send({
    type: "UPSERT_TRACKER",
    incognito: false,
    tracker: {
      url: "https://tracked.example/gallery",
      pageTitle: "Tracked gallery",
      folder: "Tracked/race",
      intervalMinutes: 15,
      filters: { mediaType: "image", photosOnly: false, format: "jpeg" },
      query: "",
      filenameTemplate: "{index}-{filename}",
      downloadInitial: false
    }
  });
  assert.equal(created.ok, true, created.error);
  const id = created.tracker.id;
  await harness.send({ type: "SET_TRACKER_ENABLED", id, enabled: true });

  onFetch = async () => {
    const paused = await harness.send({ type: "SET_TRACKER_ENABLED", id, enabled: false });
    assert.equal(paused.tracker.enabled, false);
  };
  const run = await harness.send({ type: "RUN_TRACKER", id });
  assert.equal(run.ok, true, run.error);
  assert.equal(run.tracker.enabled, false, "A failing run must not re-enable a tracker paused while it ran");

  await harness.send({ type: "SET_TRACKER_ENABLED", id, enabled: true });
  onFetch = async () => {
    await harness.send({ type: "DELETE_TRACKER", id });
  };
  const deleted = await harness.send({ type: "RUN_TRACKER", id });
  assert.equal(deleted.ok, true, "A failing run of a tracker deleted mid-run must not crash");
  assert.equal(deleted.tracker, null);
  const listed = await harness.send({ type: "GET_TRACKERS" });
  assert.equal(listed.trackers.length, 0);
}

async function testStaleDownloadIdsFromEarlierSessionsAreNotTrusted() {
  const first = createHarness();
  await first.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/stale-id",
    items: [
      { url: "https://stale.example/old-photo.jpg", filename: "old-photo.jpg" },
      { url: "https://stale.example/renamed.jpg", filename: "renamed.jpg" }
    ]
  });
  assert.equal(first.downloadCalls.length, 2);
  const [staleId, renamedId] = first.downloadCalls.map((call) => call.id);
  // After a browser restart Firefox reuses the first id for an unrelated
  // download; the second keeps its identity under Firefox's "(1)" suffix.
  const restarted = createHarness({
    local: first.local.dump(),
    downloads: [{
      id: staleId,
      url: "https://unrelated.example/archive.zip",
      filename: "/Users/tester/Downloads/archive.zip",
      state: "complete",
      paused: false,
      bytesReceived: 10,
      totalBytes: 10,
      error: ""
    }, {
      id: renamedId,
      url: "https://cdn.example/redirected-elsewhere.jpg",
      filename: "/Users/tester/Downloads/AnyDownload/stale-id/renamed(1).jpg",
      state: "complete",
      paused: false,
      bytesReceived: 5,
      totalBytes: 5,
      error: ""
    }]
  });
  const dashboard = await restarted.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  const tasks = dashboard.snapshot.jobs[0].tasks;
  assert.equal(tasks[0].status, "in_progress", "An unrelated download reusing a stored id must not complete the task");
  assert.deepEqual(restarted.downloadCalls.map((call) => call.url), ["https://stale.example/old-photo.jpg"],
    "A file that was downloading when Firefox closed starts anew");
  assert.equal(tasks[1].status, "complete", "Firefox's uniquified file name must still identify the task");
  assert.equal(dashboard.snapshot.summary.complete, 1);
}

// Firefox numbers downloads from 1 again after a restart. A finished normal
// task that still holds id 1 must not take the events of a new private
// download with that id.
async function testStaleNormalIdsDoNotSwallowPrivateDownloads() {
  const first = createHarness();
  await first.send({ type: "DOWNLOAD_BATCH", folder: "AnyDownload/old", items: [
    { url: "https://old.example/a.jpg", filename: "a.jpg" },
    { url: "https://old.example/b.jpg", filename: "b.jpg" }
  ] });
  for (const call of first.downloadCalls) {
    await first.emitDownloadChange(call.id, { state: "complete", bytesReceived: 5, totalBytes: 5 });
  }
  const before = await first.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  assert.deepEqual(before.snapshot.jobs[0].tasks.map((task) => [task.status, task.downloadId]),
    [["complete", 1], ["complete", 2]]);

  const second = createHarness({ local: first.local.dump() });
  await second.send({ type: "DOWNLOAD_BATCH", incognito: true, folder: "AnyDownload/private", items:
    [1, 2, 3, 4].map((index) => ({ url: `https://priv.example/secret-${index}.jpg`, filename: `secret-${index}.jpg` })) });
  assert.deepEqual(second.downloadCalls.map((call) => [call.id, call.incognito]), [[1, true], [2, true], [3, true]]);
  await second.emitDownloadChange(1, { state: "complete", bytesReceived: 9, totalBytes: 9 });
  await waitFor(() => second.downloadCalls.length === 4, "The private queue must start its next file");
  const privateQueue = await second.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: true });
  assert.equal(privateQueue.snapshot.summary.complete, 1, "The private download completes its own task");
  const stored = storedQueue(second.local.dump());
  assert.doesNotMatch(JSON.stringify(second.local.dump()), /secret/, "No private file name reaches storage.local");
  assert.deepEqual(stored.jobs[0].tasks.map((task) => [task.status, task.filename]),
    [["complete", "a.jpg"], ["complete", "b.jpg"]]);
  const normal = await second.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: false });
  assert.deepEqual(normal.snapshot.jobs[0].tasks.map((task) => task.downloadId), [null, null],
    "Ids of an earlier browser session are not offered for Show");
  assert.deepEqual(privateQueue.snapshot.jobs[0].tasks.map((task) => task.downloadId).slice(0, 3), [1, 2, 3]);

  // The same browser session after the background restarted: the session
  // name is kept, so a running download keeps receiving its events.
  const resumed = createHarness({
    local: second.local.dump(),
    session: second.session.dump(),
    downloads: Array.from(second.downloads.values())
  });
  await resumed.emitDownloadChange(2, { state: "complete", bytesReceived: 9, totalBytes: 9 });
  const afterRestart = await resumed.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito: true });
  assert.equal(afterRestart.snapshot.summary.complete, 2);
  assert.equal(afterRestart.snapshot.jobs[0].tasks[1].downloadId, 2);

  // A download that Firefox lists without the routing hint still finds its
  // own queue, and never a finished task of the other one.
  const unknownRoute = createHarness({ local: first.local.dump() });
  await unknownRoute.send({ type: "DOWNLOAD_BATCH", incognito: true, folder: "AnyDownload/private", items: [
    { url: "https://priv.example/hidden.jpg", filename: "hidden.jpg" }] });
  delete unknownRoute.downloads.get(1).incognito;
  const fresh = createHarness({ local: unknownRoute.local.dump(), session: unknownRoute.session.dump(),
    downloads: Array.from(unknownRoute.downloads.values()) });
  await fresh.emitDownloadChange(1, { state: "complete", bytesReceived: 3, totalBytes: 3 });
  assert.doesNotMatch(JSON.stringify(fresh.local.dump()), /hidden/);
}

async function testPausedObjectUrlDownloadsKeepTheirSource() {
  const harness = createHarness();
  await harness.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/paused-blob",
    items: [{ url: "data:image/png;base64,AQID", filename: "embedded.png" }]
  });
  assert.equal(harness.downloadCalls.length, 1);
  assert.equal(harness.createdObjectUrls.length, 1);
  const objectUrl = harness.createdObjectUrls[0];
  const id = harness.downloadCalls[0].id;
  await harness.emitDownloadChange(id, { state: "interrupted", paused: true, error: "USER_CANCELED" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(harness.revokedObjectUrls.includes(objectUrl), false, "A paused blob download must stay resumable");
  await harness.emitDownloadChange(id, { state: "in_progress", paused: false, error: "" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(harness.revokedObjectUrls.includes(objectUrl), false);
  await harness.emitDownloadChange(id, { state: "complete" });
  await waitFor(() => harness.revokedObjectUrls.includes(objectUrl), "A completed blob download must release its URL");

  await harness.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/paused-blob",
    items: [{ url: "data:image/png;base64,BAUG", filename: "cancelled.png" }]
  });
  const secondUrl = harness.createdObjectUrls[1];
  const secondId = harness.downloadCalls[harness.downloadCalls.length - 1].id;
  await harness.emitDownloadChange(secondId, { state: "interrupted", paused: true, error: "USER_CANCELED" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(harness.revokedObjectUrls.includes(secondUrl), false);
  // Cancelling a paused download only flips paused back to false.
  await harness.emitDownloadChange(secondId, { paused: false });
  await waitFor(() => harness.revokedObjectUrls.includes(secondUrl), "A cancelled paused blob download must release its URL");
}

async function testTrackerFollowsSameSiteRedirectsOnly() {
  const requests = [];
  let finalUrl = "";
  const html = "<title>Redirected gallery</title>";
  const harness = createHarness({
    contextExtras: {
      DOMParser: class {
        parseFromString() {
          return {
            documentElement: {},
            title: "Redirected gallery",
            querySelectorAll: () => [],
            querySelector: () => null
          };
        }
      }
    },
    fetch: async (url, fetchOptions) => {
      requests.push({ url, options: fetchOptions });
      const bytes = new TextEncoder().encode(html);
      return {
        ok: true,
        status: 200,
        url: finalUrl || url,
        headers: {
          get: (name) => String(name).toLowerCase() === "content-type" ? "text/html" : null
        },
        async arrayBuffer() {
          return bytes.buffer;
        }
      };
    }
  });
  const granted = new Set(["http://redirect.example/*", "https://redirect.example/*"]);
  harness.browser.permissions = {
    async contains(details) {
      return details.origins.every((origin) => granted.has(origin));
    }
  };
  const payload = {
    pageTitle: "Redirected gallery",
    folder: "Tracked/redirect",
    intervalMinutes: 15,
    filters: { mediaType: "image", photosOnly: false, format: "jpeg" },
    query: "",
    filenameTemplate: "{index}-{filename}",
    downloadInitial: false
  };

  finalUrl = "https://redirect.example/gallery/";
  const slash = await harness.send({
    type: "UPSERT_TRACKER",
    incognito: false,
    tracker: { ...payload, url: "http://redirect.example/gallery" }
  });
  assert.equal(slash.ok, true, slash.error);
  assert.equal(requests[0].options.redirect, "follow");
  assert.equal(slash.tracker.lastError, "", "An http -> https or trailing-slash redirect on the same host must succeed");
  assert.equal(slash.tracker.activity[0].status, "baseline");
  const id = slash.tracker.id;

  finalUrl = "https://elsewhere.example/gallery";
  let run = await harness.send({ type: "RUN_TRACKER", id });
  assert.match(run.tracker.lastError, /redirected to a different website/);
  assert.equal(run.tracker.enabled, true, "A cross-site redirect must not auto-pause the tracker");

  granted.delete("https://redirect.example/*");
  finalUrl = "https://redirect.example/gallery/";
  run = await harness.send({ type: "RUN_TRACKER", id });
  assert.match(run.tracker.lastError, /no access to/, "The final host must be covered by a granted permission");
}

const RETRY_ALARM = "anydownload-queue-retry:normal";
const PRIVATE_RETRY_ALARM = "anydownload-queue-retry:private";
const RETRY_TIMER_MS = 4000;
const DEFAULT_DOWNLOAD_SETTINGS = {
  concurrency: 3,
  autoRetry: true,
  conflictAction: "uniquify",
  notifyOnComplete: true
};

function batchMessage(count, tag, extra = {}) {
  return {
    type: "DOWNLOAD_BATCH",
    folder: `AnyDownload/${tag}`,
    pageTitle: `Secret ${tag} album`,
    pageUrl: `https://${tag}.example/album`,
    items: Array.from({ length: count }, (_, index) => ({
      url: `https://cdn.${tag}.example/${index + 1}.jpg`,
      filename: `${tag}-${index + 1}.jpg`
    })),
    ...extra
  };
}

function dashboardOf(harness, incognito = false) {
  return harness.send({ type: "GET_DOWNLOAD_DASHBOARD", incognito })
    .then((response) => {
      assert.equal(response.ok, true);
      return response.snapshot;
    });
}

function queueAction(harness, action, targetType, id, incognito = false) {
  return harness.send({
    type: "DOWNLOAD_QUEUE_ACTION",
    action,
    targetType,
    id: id || "",
    incognito
  });
}

function setDownloadSettings(harness, settings) {
  return harness.send({ type: "DOWNLOAD_SETTINGS", action: "set", settings });
}

function interrupt(harness, id, error) {
  return harness.emitDownloadChange(id, { state: "interrupted", paused: false, error });
}

function mediaStatus(harness, tag, index, incognito = false) {
  return harness.send({
    type: "GET_MEDIA_DOWNLOAD_STATUS",
    pageUrl: `https://${tag}.example/album`,
    incognito,
    items: [{ url: `https://cdn.${tag}.example/${index}.jpg` }]
  }).then((response) => response.statuses[0].status);
}

async function testTransientFailuresRetryAutomatically() {
  const harness = createHarness();
  await harness.send(batchMessage(4, "retry"));
  assert.equal(harness.downloadCalls.length, 3);

  const failedAt = Date.now();
  await interrupt(harness, 1, "NETWORK_FAILED");
  assert.equal(harness.downloadCalls.length, 4, "The waiting file frees its slot for the next queued file");
  let snapshot = await dashboardOf(harness);
  let waiting = snapshot.jobs[0].tasks[0];
  assert.equal(waiting.status, "queued", "A network drop must not leave a failure to retry by hand");
  assert.equal(waiting.autoRetries, 1);
  assert.equal(waiting.error, "NETWORK_FAILED");
  assert.equal(waiting.downloadId, null);
  assert.ok(
    waiting.retryAt >= failedAt + 5000 && waiting.retryAt <= Date.now() + 5000,
    "The first retry is due about five seconds after the interruption"
  );
  assert.equal(snapshot.autoRetryLimit, 2);
  assert.equal(snapshot.summary.failed, 0);
  assert.equal(snapshot.summary.retrying, 1);
  assert.equal(snapshot.summary.queued, 1);
  assert.equal(snapshot.summary.active, 3);
  assert.equal(snapshot.jobs[0].counts.retrying, 1);
  assert.equal(snapshot.jobs[0].finishedAt, 0);
  assert.equal(snapshot.stats.lifetime.failed, 1, "The failed attempt still counts in the statistics");
  assert.equal(await mediaStatus(harness, "retry", 1), "queued",
    "The manager must not show the media as failed while a retry is pending");

  const stored = storedQueue(harness.local.dump());
  assert.equal(stored.jobs[0].tasks[0].retryAt, waiting.retryAt, "The retry time is durable state");
  assert.equal(stored.jobs[0].tasks[0].autoRetries, 1);
  assert.equal(stored.history.length, 0);
  assert.deepEqual(harness.alarms.get(RETRY_ALARM), { name: RETRY_ALARM, when: waiting.retryAt },
    "An alarm is the wake-up that survives a suspended background");
  assert.equal(harness.pendingTimers(RETRY_TIMER_MS), 1);
  assert.equal(harness.session.setCallCount, 0, "A normal-window retry must not touch private storage");
  assert.equal(harness.downloadCalls.length, 4, "Polling the dashboard must not start the retry early");

  // Due, but all three slots are busy: the limit still applies.
  harness.advanceTime(6000);
  await harness.fireAlarm(RETRY_ALARM);
  assert.equal(harness.downloadCalls.length, 4, "A due retry waits for a free slot");
  assert.equal(harness.pendingTimers(RETRY_TIMER_MS), 0, "A handled wake-up leaves no timer behind");
  await harness.emitDownloadChange(2, { state: "complete", bytesReceived: 10, totalBytes: 10 });
  assert.equal(harness.downloadCalls.length, 5);
  assert.equal(harness.downloadCalls[4].filename, "AnyDownload/retry/retry-1.jpg");
  assert.equal(harness.downloadCalls[4].url, "https://cdn.retry.example/1.jpg");
  snapshot = await dashboardOf(harness);
  assert.equal(snapshot.jobs[0].tasks[0].status, "in_progress");
  assert.equal(snapshot.jobs[0].tasks[0].retryAt, 0);
  assert.equal(snapshot.jobs[0].tasks[0].error, "");
  assert.equal(snapshot.jobs[0].tasks[0].autoRetries, 1);
  assert.equal(snapshot.jobs[0].tasks[0].attempt, 2);
  assert.equal(snapshot.summary.retrying, 0);

  // The second automatic attempt waits longer; this time the in-memory timer
  // delivers the wake-up.
  const secondFailureAt = Date.now() + harness.timeOffset;
  await interrupt(harness, 5, "SERVER_FAILED");
  snapshot = await dashboardOf(harness);
  waiting = snapshot.jobs[0].tasks[0];
  assert.equal(waiting.status, "queued");
  assert.equal(waiting.autoRetries, 2);
  assert.ok(waiting.retryAt >= secondFailureAt + 30000 && waiting.retryAt <= secondFailureAt + 31000);
  assert.equal(harness.alarms.get(RETRY_ALARM).when, waiting.retryAt);
  assert.equal(harness.downloadCalls.length, 5);
  harness.advanceTime(10000);
  await harness.fireTimers(RETRY_TIMER_MS);
  assert.equal(harness.downloadCalls.length, 5, "Ten seconds is too early for the second retry");
  // That early wake-up re-armed itself for the remaining time.
  assert.equal(harness.pendingTimers(RETRY_TIMER_MS), 1);
  harness.advanceTime(21000);
  assert.equal(await harness.fireTimers(RETRY_TIMER_MS), 1);
  assert.equal(harness.downloadCalls.length, 6);
  assert.equal(harness.downloadCalls[5].filename, "AnyDownload/retry/retry-1.jpg");

  // Third failure: two automatic attempts were the limit.
  await interrupt(harness, 6, "NETWORK_FAILED");
  snapshot = await dashboardOf(harness);
  assert.equal(snapshot.jobs[0].tasks[0].status, "interrupted");
  assert.equal(snapshot.jobs[0].tasks[0].autoRetries, 2);
  assert.equal(snapshot.jobs[0].tasks[0].retryAt, 0);
  assert.equal(snapshot.summary.failed, 1);
  assert.equal(snapshot.summary.retrying, 0);
  assert.equal(snapshot.stats.lifetime.failed, 3);
  assert.equal(harness.alarms.has(RETRY_ALARM), false, "No retry is pending, so no alarm may stay behind");
  assert.equal(harness.pendingTimers(RETRY_TIMER_MS), 0);
  assert.equal(harness.downloadCalls.length, 6);
  assert.equal(await mediaStatus(harness, "retry", 1), "failed");

  // A manual retry gets a fresh budget of automatic attempts.
  const taskId = snapshot.jobs[0].tasks[0].id;
  await queueAction(harness, "retry", "task", taskId);
  assert.equal(harness.downloadCalls.length, 7);
  await interrupt(harness, 7, "NETWORK_FAILED");
  snapshot = await dashboardOf(harness);
  assert.equal(snapshot.jobs[0].tasks[0].status, "queued");
  assert.equal(snapshot.jobs[0].tasks[0].autoRetries, 1);
  assert.equal(snapshot.jobs[0].tasks[0].attempt, 5);
  assert.ok(harness.alarms.has(RETRY_ALARM));

  // Without the alarms API the timer alone still retries.
  const timerOnly = createHarness({ unavailableApis: ["alarms"] });
  await timerOnly.send(batchMessage(1, "timer"));
  await interrupt(timerOnly, 1, "NETWORK_TIMEOUT");
  assert.equal((await dashboardOf(timerOnly)).summary.retrying, 1);
  timerOnly.advanceTime(6000);
  assert.equal(await timerOnly.fireTimers(RETRY_TIMER_MS), 1);
  assert.equal(timerOnly.downloadCalls.length, 2);
}

async function testAutomaticRetryLeavesOtherInterruptionsAlone() {
  const harness = createHarness();
  await harness.send(batchMessage(3, "permanent"));
  await interrupt(harness, 1, "USER_CANCELED");
  await interrupt(harness, 2, "FILE_FAILED");
  await interrupt(harness, 3, "SERVER_FORBIDDEN");
  let snapshot = await dashboardOf(harness);
  assert.deepEqual(
    snapshot.jobs[0].tasks.map((task) => [task.status, task.autoRetries, task.retryAt, task.error]),
    [
      ["interrupted", 0, 0, "USER_CANCELED"],
      ["interrupted", 0, 0, "FILE_FAILED"],
      ["interrupted", 0, 0, "SERVER_FORBIDDEN"]
    ],
    "A cancellation, a file error and a server refusal are never retried automatically"
  );
  assert.equal(snapshot.summary.failed, 3);
  assert.equal(harness.alarms.size, 0);
  assert.equal(harness.pendingTimers(RETRY_TIMER_MS), 0);
  assert.equal(harness.downloadCalls.length, 3);

  const failedStart = createHarness({ rejectFirstDownloads: 1 });
  await failedStart.send(batchMessage(1, "start"));
  snapshot = await dashboardOf(failedStart);
  assert.equal(snapshot.jobs[0].tasks[0].status, "interrupted", "A download Firefox refused to start is not retried");
  assert.equal(failedStart.alarms.size, 0);
  assert.equal(failedStart.downloadCalls.length, 1);

  // Firefox reports a pause as "interrupted" with paused: true. It stays a
  // resumable pause that keeps its slot, with or without automatic retries.
  const paused = createHarness();
  await paused.send(batchMessage(4, "pause"));
  await paused.emitDownloadChange(1, { state: "interrupted", paused: true, error: "USER_CANCELED" });
  snapshot = await dashboardOf(paused);
  assert.equal(snapshot.jobs[0].tasks[0].status, "paused");
  assert.equal(snapshot.jobs[0].tasks[0].downloadId, 1);
  assert.equal(snapshot.summary.failed, 0);
  assert.equal(snapshot.summary.retrying, 0);
  assert.equal(paused.alarms.size, 0);
  assert.equal(paused.downloadCalls.length, 3, "A paused download keeps its queue slot");
  await paused.emitDownloadChange(1, { state: "in_progress", paused: false, error: "" });
  snapshot = await dashboardOf(paused);
  assert.equal(snapshot.jobs[0].tasks[0].status, "in_progress");
  // The first failure after the resume starts the file anew; a later one is
  // an ordinary failure and is retried.
  await interrupt(paused, 1, "NETWORK_FAILED");
  snapshot = await dashboardOf(paused);
  assert.deepEqual([snapshot.jobs[0].tasks[0].status, snapshot.jobs[0].tasks[0].autoRetries], ["in_progress", 0]);
  await interrupt(paused, paused.downloadCalls.at(-1).id, "NETWORK_FAILED");
  snapshot = await dashboardOf(paused);
  assert.equal(snapshot.jobs[0].tasks[0].status, "queued");
  assert.equal(snapshot.summary.retrying, 1);

  const disabled = createHarness({ local: { [DOWNLOAD_SETTINGS_KEY]: { autoRetry: false } } });
  await disabled.send(batchMessage(2, "disabled"));
  await interrupt(disabled, 1, "NETWORK_FAILED");
  snapshot = await dashboardOf(disabled);
  assert.equal(snapshot.jobs[0].tasks[0].status, "interrupted", "Turning the setting off restores plain failures");
  assert.equal(snapshot.summary.failed, 1);
  assert.equal(disabled.alarms.size, 0);
  // Turning it on applies to the next interruption, never to old failures.
  assert.equal((await setDownloadSettings(disabled, { autoRetry: true })).ok, true);
  snapshot = await dashboardOf(disabled);
  assert.equal(snapshot.jobs[0].tasks[0].status, "interrupted");
  await interrupt(disabled, 2, "NETWORK_FAILED");
  snapshot = await dashboardOf(disabled);
  assert.deepEqual(snapshot.jobs[0].tasks.map((task) => task.status), ["interrupted", "queued"]);
}

async function testAutomaticRetrySurvivesBackgroundRestart() {
  const first = createHarness();
  await first.send(batchMessage(2, "restart-retry"));
  await interrupt(first, 1, "NETWORK_FAILED");
  const local = first.local.dump();
  const retryAt = local[QUEUE_STORAGE_KEY].jobs[0].tasks[0].retryAt;
  assert.ok(retryAt > Date.now());
  const downloads = Array.from(first.downloads.values()).map(copy);

  // Suspended and woken before the retry is due: nothing starts, and the
  // wake-up is armed again from the persisted time alone.
  const early = createHarness({ local, downloads });
  let snapshot = await dashboardOf(early);
  assert.equal(early.downloadCalls.length, 0);
  assert.equal(snapshot.summary.retrying, 1);
  assert.equal(snapshot.jobs[0].tasks[0].retryAt, retryAt);
  assert.equal(early.alarms.get(RETRY_ALARM).when, retryAt);
  early.advanceTime(6000);
  await early.fireAlarm(RETRY_ALARM);
  assert.equal(early.downloadCalls.length, 1, "The alarm starts the retry in a freshly woken background");
  assert.equal(early.downloadCalls[0].filename, "AnyDownload/restart-retry/restart-retry-1.jpg");

  // Woken after the retry time passed, with no alarm left (alarms do not
  // survive a browser restart): resuming the stored queue picks it up.
  const late = createHarness({ local, downloads, timeOffset: 60000 });
  await waitFor(
    () => late.downloadCalls.length === 1,
    "Resuming the stored queue must start a retry that became due while the background was gone"
  );
  assert.equal(late.downloadCalls[0].filename, "AnyDownload/restart-retry/restart-retry-1.jpg");
  snapshot = await dashboardOf(late);
  assert.equal(snapshot.jobs[0].tasks[0].status, "in_progress");
  assert.equal(snapshot.jobs[0].tasks[0].autoRetries, 1);
  assert.equal(snapshot.summary.retrying, 0);
  assert.equal(late.alarms.size, 0);

  // A download that failed while the background was suspended is found by
  // reconciliation and retried the same way.
  const missed = createHarness();
  await missed.send(batchMessage(2, "missed"));
  const missedDownloads = Array.from(missed.downloads.values()).map(copy);
  Object.assign(missedDownloads[0], { state: "interrupted", error: "NETWORK_FAILED" });
  const woken = createHarness({ local: missed.local.dump(), downloads: missedDownloads });
  snapshot = await dashboardOf(woken);
  assert.deepEqual(snapshot.jobs[0].tasks.map((task) => task.status), ["queued", "in_progress"]);
  assert.equal(snapshot.jobs[0].tasks[0].autoRetries, 1);
  assert.equal(snapshot.summary.failed, 0);
  assert.ok(woken.alarms.has(RETRY_ALARM));
}

async function testCancellingAWaitingRetryCancelsIt() {
  const harness = createHarness();
  await harness.send(batchMessage(2, "cancel-retry"));
  await interrupt(harness, 1, "NETWORK_FAILED");
  let snapshot = await dashboardOf(harness);
  const taskId = snapshot.jobs[0].tasks[0].id;
  assert.ok(harness.alarms.has(RETRY_ALARM));
  const cancelled = await queueAction(harness, "cancel", "task", taskId);
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.snapshot.jobs[0].tasks[0].status, "cancelled");
  assert.equal(cancelled.snapshot.jobs[0].tasks[0].retryAt, 0);
  assert.equal(cancelled.snapshot.summary.retrying, 0);
  assert.deepEqual(harness.cancelCalls, [], "A waiting file has no Firefox download to cancel");
  assert.equal(harness.alarms.has(RETRY_ALARM), false, "Cancelling the file cancels its wake-up");
  assert.equal(harness.pendingTimers(RETRY_TIMER_MS), 0);
  harness.advanceTime(60000);
  await dashboardOf(harness);
  assert.equal(harness.downloadCalls.length, 2, "A cancelled retry must never start");

  // Cancelling the whole batch covers its waiting retries.
  const batch = createHarness();
  await batch.send(batchMessage(3, "cancel-job"));
  await interrupt(batch, 1, "CRASH");
  await interrupt(batch, 2, "NETWORK_DISCONNECTED");
  snapshot = await dashboardOf(batch);
  assert.equal(snapshot.summary.retrying, 2);
  const jobCancelled = await queueAction(batch, "cancel", "job", snapshot.jobs[0].id);
  assert.deepEqual(jobCancelled.snapshot.jobs[0].tasks.map((task) => task.status),
    ["cancelled", "cancelled", "cancelled"]);
  assert.deepEqual(batch.cancelCalls, [1, 3], "The crashed file lost its partial data, the running one is cancelled");
  assert.equal(batch.alarms.has(RETRY_ALARM), false);
  batch.advanceTime(60000);
  await dashboardOf(batch);
  assert.equal(batch.downloadCalls.length, 3);

  // "Retry now" on a waiting file skips only the delay.
  const now = createHarness();
  await now.send(batchMessage(1, "retry-now"));
  await interrupt(now, 1, "NETWORK_FAILED");
  snapshot = await dashboardOf(now);
  const retried = await queueAction(now, "retry", "task", snapshot.jobs[0].tasks[0].id);
  assert.equal(retried.ok, true);
  assert.equal(now.downloadCalls.length, 2);
  assert.equal(retried.snapshot.jobs[0].tasks[0].autoRetries, 1);
  assert.equal(retried.snapshot.jobs[0].tasks[0].attempt, 2);
  assert.equal(now.alarms.has(RETRY_ALARM), false);

  // A private batch keeps its retry in session storage and its own alarm.
  const privateWindow = createHarness();
  await privateWindow.send(batchMessage(1, "private-retry", { incognito: true }));
  await interrupt(privateWindow, 1, "NETWORK_FAILED");
  assert.ok(privateWindow.alarms.has(PRIVATE_RETRY_ALARM));
  assert.equal(privateWindow.alarms.has(RETRY_ALARM), false);
  assert.equal(storedQueue(privateWindow.session.dump()).jobs[0].tasks[0].autoRetries, 1);
  assert.equal(storedQueue(privateWindow.local.dump()), undefined);
  privateWindow.advanceTime(6000);
  await privateWindow.fireAlarm(PRIVATE_RETRY_ALARM);
  assert.equal(privateWindow.downloadCalls.length, 2);
  assert.equal(privateWindow.downloadCalls[1].incognito, true);
}

async function testConcurrencySettingAppliesToTheRunningQueue() {
  const harness = createHarness();
  const initial = await harness.send({ type: "DOWNLOAD_SETTINGS", action: "get" });
  assert.deepEqual(initial, { ok: true, settings: DEFAULT_DOWNLOAD_SETTINGS });
  assert.equal(harness.local.setCallCount, 0, "Reading the defaults must not write storage");

  let saved = await setDownloadSettings(harness, { concurrency: 1 });
  assert.deepEqual(saved, { ok: true, settings: { ...DEFAULT_DOWNLOAD_SETTINGS, concurrency: 1 } });
  assert.deepEqual(harness.local.dump()[DOWNLOAD_SETTINGS_KEY],
    { ...DEFAULT_DOWNLOAD_SETTINGS, concurrency: 1 });
  assert.equal(harness.session.dump()[DOWNLOAD_SETTINGS_KEY], undefined);

  await harness.send(batchMessage(8, "limit"));
  assert.equal(harness.downloadCalls.length, 1, "One download at a time");

  saved = await setDownloadSettings(harness, { concurrency: 4 });
  assert.equal(saved.ok, true);
  assert.equal(harness.downloadCalls.length, 4, "A higher limit applies to the running queue at once");
  assert.equal((await dashboardOf(harness)).summary.active, 4);

  saved = await setDownloadSettings(harness, { concurrency: 2 });
  assert.equal(saved.ok, true);
  let snapshot = await dashboardOf(harness);
  assert.equal(snapshot.summary.active, 4, "Lowering the limit must not stop active downloads");
  assert.deepEqual(harness.cancelCalls, []);
  assert.deepEqual(harness.pauseCalls, []);
  await harness.emitDownloadChange(1, { state: "complete" });
  await harness.emitDownloadChange(2, { state: "complete" });
  assert.equal(harness.downloadCalls.length, 4, "Nothing new starts while the lower limit is exceeded or met");
  await harness.emitDownloadChange(3, { state: "complete" });
  assert.equal(harness.downloadCalls.length, 5, "The queue continues once it is below the new limit");
  snapshot = await dashboardOf(harness);
  assert.equal(snapshot.summary.active, 2);

  // A paused Firefox download still reserves its slot under the new limit.
  const pausedTask = snapshot.jobs[0].tasks.find((task) => task.downloadId === 4);
  await queueAction(harness, "pause", "task", pausedTask.id);
  await harness.emitDownloadChange(5, { state: "complete" });
  assert.equal(harness.downloadCalls.length, 6);
  snapshot = await dashboardOf(harness);
  assert.equal(activeAndPaused(snapshot), 2);

  // The preference also governs private-window downloads.
  await harness.send(batchMessage(5, "private-limit", { incognito: true }));
  assert.equal(harness.downloadCalls.filter((call) => call.incognito).length, 2);

  // The choice survives a new background context.
  const restarted = createHarness({ local: { [DOWNLOAD_SETTINGS_KEY]: harness.local.dump()[DOWNLOAD_SETTINGS_KEY] } });
  await restarted.send(batchMessage(5, "persisted"));
  assert.equal(restarted.downloadCalls.length, 2);
  await setDownloadSettings(restarted, { concurrency: 6 });
  assert.equal(restarted.downloadCalls.length, 5);
  await restarted.send(batchMessage(4, "six"));
  assert.equal((await dashboardOf(restarted)).summary.active, 6, "Six is the upper bound");

  // Strict validation: nothing invalid is stored or applied.
  const storedBefore = JSON.stringify(harness.local.dump()[DOWNLOAD_SETTINGS_KEY]);
  const invalidChanges = [
    { concurrency: 0 },
    { concurrency: 7 },
    { concurrency: 2.5 },
    { concurrency: "3" },
    { concurrency: null },
    { concurrency: true },
    { autoRetry: "true" },
    { autoRetry: 1 },
    { notifyOnComplete: null },
    { conflictAction: "prompt" },
    { conflictAction: "OVERWRITE" },
    { conflictAction: "" },
    { concurrency: 2, unknownSetting: true },
    {},
    null,
    "concurrency",
    [3]
  ];
  for (const settings of invalidChanges) {
    const rejected = await setDownloadSettings(harness, settings);
    assert.equal(rejected.ok, false, `${JSON.stringify(settings)} must be rejected`);
    assert.equal(typeof rejected.error, "string");
    assert.equal(JSON.stringify(harness.local.dump()[DOWNLOAD_SETTINGS_KEY]), storedBefore);
  }
  assert.equal((await harness.send({ type: "DOWNLOAD_SETTINGS", action: "reset" })).ok, false);

  // Damaged stored data falls back to the safe defaults field by field.
  for (const damaged of [
    { concurrency: 99, autoRetry: "yes", conflictAction: "prompt", notifyOnComplete: 1 },
    { concurrency: "6", autoRetry: null, conflictAction: ["overwrite"], notifyOnComplete: "false" },
    "broken",
    [6, false, "overwrite", false],
    null
  ]) {
    const recovered = createHarness({ local: { [DOWNLOAD_SETTINGS_KEY]: damaged } });
    assert.deepEqual(
      (await recovered.send({ type: "DOWNLOAD_SETTINGS", action: "get" })).settings,
      DEFAULT_DOWNLOAD_SETTINGS
    );
    await recovered.send(batchMessage(5, "damaged"));
    assert.equal(recovered.downloadCalls.length, 3);
    assert.ok(recovered.downloadCalls.every((call) => call.conflictAction === "uniquify"));
  }
  const partial = createHarness({ local: { [DOWNLOAD_SETTINGS_KEY]: { concurrency: 5, conflictAction: "bogus" } } });
  assert.deepEqual(
    (await partial.send({ type: "DOWNLOAD_SETTINGS", action: "get" })).settings,
    { ...DEFAULT_DOWNLOAD_SETTINGS, concurrency: 5 },
    "A valid field survives next to an invalid one"
  );
}

async function testConflictActionSetting() {
  const harness = createHarness();
  await harness.send(batchMessage(2, "keep-both"));
  assert.ok(harness.downloadCalls.every((call) => call.conflictAction === "uniquify"),
    "Keeping both files is the default");

  const saved = await setDownloadSettings(harness, { conflictAction: "overwrite" });
  assert.equal(saved.settings.conflictAction, "overwrite");
  await harness.send(batchMessage(1, "replace"));
  await harness.send(batchMessage(1, "replace-private", { incognito: true }));
  assert.deepEqual(harness.downloadCalls.slice(2).map((call) => [call.filename, call.conflictAction, call.incognito]), [
    ["AnyDownload/replace/replace-1.jpg", "overwrite", false],
    ["AnyDownload/replace-private/replace-private-1.jpg", "overwrite", true]
  ]);
  assert.equal((await setDownloadSettings(harness, { conflictAction: "uniquify" })).settings.conflictAction, "uniquify");
  await harness.emitDownloadChange(1, { state: "complete" });
  await harness.send(batchMessage(1, "keep-again"));
  assert.equal(harness.downloadCalls[harness.downloadCalls.length - 1].conflictAction, "uniquify");

  // Firefox does not rename an overwritten file, so after a browser restart
  // the stored id is still checked by URL and by the unchanged file name.
  const first = createHarness({ local: { [DOWNLOAD_SETTINGS_KEY]: { conflictAction: "overwrite" } } });
  await first.send({
    type: "DOWNLOAD_BATCH",
    folder: "AnyDownload/overwrite-id",
    items: [
      { url: "https://stale.example/old-photo.jpg", filename: "old-photo.jpg" },
      { url: "https://stale.example/same-name.jpg", filename: "same-name.jpg" },
      { url: "https://stale.example/same-url.jpg", filename: "same-url.jpg" }
    ]
  });
  assert.ok(first.downloadCalls.every((call) => call.conflictAction === "overwrite"));
  const [staleId, sameNameId, sameUrlId] = first.downloadCalls.map((call) => call.id);
  const restarted = createHarness({
    local: first.local.dump(),
    downloads: [{
      id: staleId,
      url: "https://unrelated.example/archive.zip",
      filename: "/Users/tester/Downloads/archive.zip",
      state: "complete", paused: false, bytesReceived: 10, totalBytes: 10, error: ""
    }, {
      id: sameNameId,
      url: "https://cdn.example/redirected-elsewhere.jpg",
      filename: "/Users/tester/Downloads/AnyDownload/overwrite-id/same-name.jpg",
      state: "complete", paused: false, bytesReceived: 5, totalBytes: 5, error: ""
    }, {
      id: sameUrlId,
      url: "https://stale.example/same-url.jpg",
      filename: "/Users/tester/Downloads/elsewhere/renamed-by-user.jpg",
      state: "complete", paused: false, bytesReceived: 7, totalBytes: 7, error: ""
    }]
  });
  const snapshot = await dashboardOf(restarted);
  assert.deepEqual(snapshot.jobs[0].tasks.map((task) => task.status), ["in_progress", "complete", "complete"],
    "Reconciliation must reject a reused id and still accept an unrenamed file under overwrite");
  assert.equal(restarted.downloadCalls.length, 1);
  assert.equal(snapshot.jobs[0].tasks[0].autoRetries, 0, "A stale id is not a transient interruption");
  assert.equal(restarted.alarms.size, 0);
}

async function testCompletionNotifications() {
  const harness = createHarness();
  await harness.send(batchMessage(3, "notify"));
  await harness.emitDownloadChange(1, { state: "complete", bytesReceived: 10, totalBytes: 10 });
  await harness.emitDownloadChange(2, { state: "complete", bytesReceived: 10, totalBytes: 10 });
  assert.deepEqual(harness.notifications, [], "A running batch is not announced file by file");
  await interrupt(harness, 3, "FILE_FAILED");
  await waitFor(() => harness.notifications.length === 1, "A finished batch must be announced");
  const [notice] = harness.notifications;
  assert.match(notice.id, /^anydownload-downloads:normal:[A-Za-z0-9._-]+$/);
  assert.deepEqual(notice.details, {
    type: "basic",
    iconUrl: "moz-extension://anydownload/icons/image-downloader-illustrated-v2-96.png",
    title: "Downloads finished",
    message: "2 files downloaded · 1 failed"
  });
  assert.doesNotMatch(
    JSON.stringify(notice),
    /Secret|album|notify\.example|notify-\d|\.jpg|https?:/,
    "A notification carries counts only: no page title, URL or file name"
  );
  const stored = harness.local.dump();
  assert.equal(storedQueue(stored).jobs[0].completionNotified, true,
    "That the batch was announced is durable state");

  // Later polls, status lookups and events never repeat it.
  await dashboardOf(harness);
  await mediaStatus(harness, "notify", 1);
  await harness.emitDownloadChange(1, { endTime: new Date().toISOString() });
  assert.equal(harness.notifications.length, 1);

  // A restarted background that reconciles the finished batch stays quiet.
  const downloads = Array.from(harness.downloads.values()).map(copy);
  const restarted = createHarness({ local: stored, downloads });
  await dashboardOf(restarted);
  restarted.triggerStartup();
  await dashboardOf(restarted);
  assert.deepEqual(restarted.notifications, []);

  // Clicking opens the Downloads page and dismisses the notification.
  await harness.clickNotification(notice.id);
  assert.deepEqual(harness.createdTabs, [{
    active: true,
    url: "moz-extension://anydownload/history/history.html"
  }]);
  assert.deepEqual(harness.clearedNotifications, [notice.id]);
  await harness.clickNotification("some-other-extension-notice");
  assert.equal(harness.createdTabs.length, 1);

  // Retrying the failed file reopens the batch; its end is announced again.
  await queueAction(harness, "retry", "job", storedQueue(stored).jobs[0].id);
  assert.equal(harness.downloadCalls.length, 4);
  await harness.emitDownloadChange(4, { state: "complete", bytesReceived: 10, totalBytes: 10 });
  await waitFor(() => harness.notifications.length === 2, "A retried batch is announced when it finishes again");
  assert.equal(harness.notifications[1].details.message, "3 files downloaded");

  // The batch finished while the background was suspended: one notice after
  // the wake-up, none after the next one.
  const suspended = createHarness();
  await suspended.send(batchMessage(2, "suspended"));
  await suspended.emitDownloadChange(1, { state: "complete" });
  const finishedDownloads = Array.from(suspended.downloads.values()).map(copy);
  finishedDownloads[1].state = "complete";
  const woken = createHarness({ local: suspended.local.dump(), downloads: finishedDownloads });
  await dashboardOf(woken);
  await waitFor(() => woken.notifications.length === 1, "A batch that finished during suspension is announced once");
  assert.equal(woken.notifications[0].details.message, "2 files downloaded");
  const wokenAgain = createHarness({ local: woken.local.dump(), downloads: finishedDownloads });
  await dashboardOf(wokenAgain);
  assert.deepEqual(wokenAgain.notifications, []);

  // A batch stored as finished by a version without notifications is old news.
  // Versions up to 1.35 kept every job in one record.
  const legacy = woken.local.dump();
  legacy[QUEUE_STORAGE_KEY] = storedQueue(legacy);
  delete legacy[QUEUE_HISTORY_KEY];
  delete legacy[QUEUE_STORAGE_KEY].jobs[0].completionNotified;
  const upgraded = createHarness({ local: legacy, downloads: finishedDownloads });
  await dashboardOf(upgraded);
  assert.deepEqual(upgraded.notifications, []);

  // One file is never announced.
  const single = createHarness();
  await single.send(batchMessage(1, "single"));
  await single.emitDownloadChange(1, { state: "complete" });
  await dashboardOf(single);
  assert.deepEqual(single.notifications, []);

  // A pending automatic retry means the batch is not finished yet.
  const retrying = createHarness();
  await retrying.send(batchMessage(2, "retry-notice"));
  await retrying.emitDownloadChange(1, { state: "complete" });
  await interrupt(retrying, 2, "NETWORK_FAILED");
  await dashboardOf(retrying);
  assert.deepEqual(retrying.notifications, []);
  retrying.advanceTime(6000);
  await retrying.fireAlarm(RETRY_ALARM);
  assert.equal(retrying.downloadCalls.length, 3);
  await retrying.emitDownloadChange(3, { state: "complete" });
  await waitFor(() => retrying.notifications.length === 1, "The batch is announced after its retry finished");
  assert.equal(retrying.notifications[0].details.message, "2 files downloaded");

  // Turned off: nothing is shown, and nothing is shown later either.
  const silenced = createHarness({ local: { [DOWNLOAD_SETTINGS_KEY]: { notifyOnComplete: false } } });
  await silenced.send(batchMessage(2, "silenced"));
  await silenced.emitDownloadChange(1, { state: "complete" });
  await silenced.emitDownloadChange(2, { state: "complete" });
  await dashboardOf(silenced);
  assert.deepEqual(silenced.notifications, []);
  assert.equal(storedQueue(silenced.local.dump()).jobs[0].completionNotified, true);
  await setDownloadSettings(silenced, { notifyOnComplete: true });
  await dashboardOf(silenced);
  assert.deepEqual(silenced.notifications, [], "Enabling notifications must not announce old batches");

  // A batch the user cancelled entirely needs no announcement.
  const cancelled = createHarness();
  await cancelled.send(batchMessage(2, "cancelled"));
  const cancelledSnapshot = await dashboardOf(cancelled);
  await queueAction(cancelled, "cancel", "job", cancelledSnapshot.jobs[0].id);
  await dashboardOf(cancelled);
  assert.deepEqual(cancelled.notifications, []);
  const partlyCancelled = createHarness();
  await partlyCancelled.send(batchMessage(2, "partly"));
  await partlyCancelled.emitDownloadChange(1, { state: "complete" });
  await queueAction(partlyCancelled, "cancel", "all", "");
  await waitFor(() => partlyCancelled.notifications.length === 1, "A partly cancelled batch still reports its files");
  assert.equal(partlyCancelled.notifications[0].details.message, "1 file downloaded · 1 cancelled");
  const nothingSaved = createHarness();
  await nothingSaved.send(batchMessage(2, "nothing"));
  await interrupt(nothingSaved, 1, "FILE_FAILED");
  await interrupt(nothingSaved, 2, "FILE_FAILED");
  await waitFor(() => nothingSaved.notifications.length === 1, "A fully failed batch is reported");
  assert.equal(nothingSaved.notifications[0].details.message, "No files downloaded · 2 failed");

  // Private batches: their own id space, their own storage, and the click
  // opens the page in a private window when one is open.
  const privateWindow = createHarness({
    tabs: [
      { id: 1, active: true, incognito: false, windowId: 10 },
      { id: 2, active: true, incognito: true, windowId: 99 }
    ]
  });
  await privateWindow.send(batchMessage(2, "private-notice", { incognito: true }));
  await privateWindow.emitDownloadChange(1, { state: "complete" });
  await privateWindow.emitDownloadChange(2, { state: "complete" });
  await waitFor(() => privateWindow.notifications.length === 1, "A private batch is announced with counts only");
  assert.match(privateWindow.notifications[0].id, /^anydownload-downloads:private:[A-Za-z0-9._-]+$/);
  assert.doesNotMatch(JSON.stringify(privateWindow.notifications), /Secret|private-notice|\.jpg|https?:/);
  assert.equal(storedQueue(privateWindow.session.dump()).jobs[0].completionNotified, true);
  assert.equal(storedQueue(privateWindow.local.dump()), undefined,
    "Announcing a private batch must not write normal storage");
  await privateWindow.clickNotification(privateWindow.notifications[0].id);
  assert.deepEqual(privateWindow.createdTabs, [{
    active: true,
    url: "moz-extension://anydownload/history/history.html",
    windowId: 99
  }]);

  // The background shows the notification by itself, so it translates it.
  // What it stores and answers stays English for the page that shows it.
  const ukrainian = createHarness({
    contextExtras: {
      AnyDownloadI18n: I18n.create({
        language: "uk",
        locales: {
          uk: {
            strings: {
              "Downloads finished": "Завантаження завершено",
              "{count} failed": "не вдалося: {count}"
            },
            plurals: {
              "{count} files downloaded": [
                "Завантажено {count} файл",
                "Завантажено {count} файли",
                "Завантажено {count} файлів"
              ]
            }
          }
        }
      })
    }
  });
  await ukrainian.send(batchMessage(3, "ukrainian"));
  await ukrainian.emitDownloadChange(1, { state: "complete" });
  await ukrainian.emitDownloadChange(2, { state: "complete" });
  await interrupt(ukrainian, 3, "FILE_FAILED");
  await waitFor(() => ukrainian.notifications.length === 1, "A finished batch is announced in Ukrainian");
  assert.deepEqual(ukrainian.notifications[0].details, {
    type: "basic",
    iconUrl: "moz-extension://anydownload/icons/image-downloader-illustrated-v2-96.png",
    title: "Завантаження завершено",
    message: "Завантажено 2 файли · не вдалося: 1"
  });
  const ukrainianSnapshot = await dashboardOf(ukrainian);
  assert.equal(ukrainianSnapshot.jobs[0].tasks[2].error, "FILE_FAILED",
    "Queue records stay untranslated");

  // Without the notifications API (Firefox for Android) downloads just finish.
  const android = createHarness({ unavailableApis: ["notifications"] });
  await android.send(batchMessage(2, "android"));
  await android.emitDownloadChange(1, { state: "complete" });
  await android.emitDownloadChange(2, { state: "complete" });
  const androidSnapshot = await dashboardOf(android);
  assert.equal(androidSnapshot.summary.complete, 2);
  assert.equal(storedQueue(android.local.dump()).jobs[0].completionNotified, true);
}

async function testClearHistoryAction() {
  const harness = createHarness();
  await harness.send(batchMessage(2, "done"));
  await harness.emitDownloadChange(1, { state: "complete", bytesReceived: 100, totalBytes: 100 });
  await harness.emitDownloadChange(2, { state: "complete", bytesReceived: 100, totalBytes: 100 });
  await harness.send(batchMessage(1, "failed"));
  await interrupt(harness, 3, "FILE_FAILED");
  await harness.send(batchMessage(1, "summary"));
  await harness.emitDownloadChange(4, { state: "complete", bytesReceived: 50, totalBytes: 50 });
  await harness.send(batchMessage(5, "active"));
  await interrupt(harness, 5, "NETWORK_FAILED");
  const activeJobBefore = (await dashboardOf(harness)).jobs.find((job) => job.label === "Secret active album");
  const pausedTask = activeJobBefore.tasks.find((task) => task.downloadId === 6);
  await queueAction(harness, "pause", "task", pausedTask.id);
  await harness.send(batchMessage(2, "private-done", { incognito: true }));
  const privateIds = harness.downloadCalls.filter((call) => call.incognito).map((call) => call.id);
  await harness.emitDownloadChange(privateIds[0], { state: "complete" });
  await harness.emitDownloadChange(privateIds[1], { state: "complete" });
  await harness.fireTimers(LEDGER_TIMER_MS);

  let snapshot = await dashboardOf(harness);
  assert.deepEqual(
    snapshot.jobs.map((job) => job.label).sort(),
    ["Secret active album", "Secret done album", "Secret failed album", "Secret summary album"]
  );
  const activeBefore = snapshot.jobs.find((job) => job.label === "Secret active album");
  assert.deepEqual(
    activeBefore.tasks.map((task) => task.status).sort(),
    ["in_progress", "in_progress", "paused", "queued", "queued"],
    "The fixture holds active, paused, queued and retry-pending work"
  );
  assert.equal(activeBefore.counts.retrying, 1);
  const statsBefore = JSON.stringify(snapshot.stats);
  const ledgerBefore = JSON.stringify(harness.local.dump()["downloadLedger:v1"]);
  assert.match(ledgerBefore, /[a-f0-9]{16}/);
  const downloadCallsBefore = harness.downloadCalls.length;

  const cleared = await queueAction(harness, "clear_history", "all", "");
  assert.equal(cleared.ok, true);
  assert.deepEqual(cleared.snapshot.jobs.map((job) => job.label), ["Secret active album"],
    "Finished batches leave the list; the batch with pending work stays");
  assert.deepEqual(cleared.snapshot.jobs[0].tasks, activeBefore.tasks,
    "Active, paused, queued and retry-pending files are untouched");
  assert.equal(JSON.stringify(cleared.snapshot.stats), statsBefore, "Statistics are kept");
  const queueAfterClear = storedQueue(harness.local.dump());
  assert.deepEqual(queueAfterClear.history, []);
  assert.equal(queueAfterClear.jobs.length, 1);
  assert.equal(JSON.stringify(harness.local.dump()["downloadLedger:v1"]), ledgerBefore,
    "The completed-download ledger is not touched");
  assert.equal(await mediaStatus(harness, "done", 1), "downloaded",
    "Cleared media stays marked as already downloaded");
  assert.equal(await mediaStatus(harness, "failed", 1), "new");
  assert.equal(await mediaStatus(harness, "active", 1), "queued");
  // 3 failed on a full disk; its partial data went then.
  assert.deepEqual(harness.cancelCalls, [3], "Clearing history must not cancel or remove any download");
  assert.equal(harness.downloadCalls.length, downloadCallsBefore);
  assert.ok(harness.alarms.has(RETRY_ALARM), "The pending retry keeps its wake-up");

  // Each context clears only its own history.
  let privateSnapshot = await dashboardOf(harness, true);
  assert.deepEqual(privateSnapshot.jobs.map((job) => job.label), ["Secret private-done album"]);
  assert.equal(storedQueue(harness.session.dump()).history.length, 1);
  const privateCleared = await queueAction(harness, "clear_history", "all", "", true);
  assert.equal(privateCleared.ok, true);
  assert.deepEqual(privateCleared.snapshot.jobs, []);
  assert.deepEqual(storedQueue(harness.session.dump()).history, []);
  snapshot = await dashboardOf(harness);
  assert.deepEqual(snapshot.jobs.map((job) => job.label), ["Secret active album"]);
  privateSnapshot = await dashboardOf(harness, true);
  assert.equal(privateSnapshot.stats.lifetime.completed, 2);

  // The retry that was pending during the clear still runs.
  harness.advanceTime(6000);
  await harness.fireAlarm(RETRY_ALARM);
  await harness.emitDownloadChange(7, { state: "complete" });
  await waitFor(
    () => harness.downloadCalls.some((call, index) => index >= downloadCallsBefore &&
      call.filename === "AnyDownload/active/active-1.jpg"),
    "A retry that was waiting when history was cleared must still start"
  );

  // Summaries left behind by "Clear completed details" are history too.
  const summaries = createHarness();
  await summaries.send(batchMessage(1, "old"));
  await summaries.emitDownloadChange(1, { state: "complete" });
  await queueAction(summaries, "clear_completed", "all", "");
  snapshot = await dashboardOf(summaries);
  assert.equal(snapshot.jobs.length, 1);
  assert.equal(snapshot.jobs[0].historyOnly, true);
  assert.deepEqual((await queueAction(summaries, "clear_history", "all", "")).snapshot.jobs, []);
  assert.equal((await queueAction(summaries, "clear_everything", "all", "")).ok, false);
}

// Firefox's resume() answers only when the file has finished.
async function testResumeDoesNotWaitForTheFile() {
  const harness = createHarness();
  await harness.send(batchMessage(4, "resume"));
  await queueAction(harness, "pause", "all", "");
  assert.deepEqual((await dashboardOf(harness)).jobs[0].tasks.map((task) => task.status), Array(4).fill("paused"));
  const resumed = await Promise.race([
    queueAction(harness, "resume", "all", ""),
    new Promise((resolve) => setTimeout(() => resolve("waiting"), 500))
  ]);
  assert.equal(resumed.ok, true, "Resume all answers while the files are still downloading");
  assert.deepEqual(resumed.snapshot.jobs[0].tasks.map((task) => task.status),
    ["in_progress", "in_progress", "in_progress", "queued"]);
  assert.deepEqual(harness.resumeCalls, [1, 2, 3], "All of them go on at once");
  await harness.emitDownloadChange(2, { state: "complete", bytesReceived: 5, totalBytes: 5 });
  assert.equal(harness.downloadCalls.length, 4, "The next file starts as soon as one has finished");
}

// A server that cannot send the rest of a file: Firefox either keeps nothing
// when it stops, or fails as soon as it goes on. Both files start anew.
async function testPausedFilesOfServersWithoutRangesStartAnew() {
  const harness = createHarness({ ranges: (details) => /2\.jpg$/.test(details.url) ? "none" : /3\.jpg$/.test(details.url) ? "unknown" : "" });
  await harness.send(batchMessage(3, "ranges"));
  const paused = await queueAction(harness, "pause", "all", "");
  assert.equal(paused.ok, true, paused.error);
  assert.deepEqual((await dashboardOf(harness)).jobs[0].tasks.map((task) => [task.status, task.error]), Array(3).fill(["paused", ""]));
  const resumed = await queueAction(harness, "resume", "all", "");
  assert.equal(resumed.ok, true, resumed.error);
  assert.deepEqual(harness.resumeCalls, [1, 3], "There is nothing to resume of the file Firefox dropped");
  await waitFor(() => harness.downloadCalls.length === 5, "Both files must start anew by themselves");
  assert.deepEqual(harness.downloadCalls.slice(3).map((call) => call.url).sort(),
    [harness.downloadCalls[1].url, harness.downloadCalls[2].url].sort());
  const snapshot = await dashboardOf(harness);
  assert.deepEqual(snapshot.jobs[0].tasks.map((task) => [task.status, task.autoRetries]), Array(3).fill(["in_progress", 0]));
  assert.equal(snapshot.stats.lifetime.failed, 0, "That is no failure of the file");
}

// When the computer sleeps, Firefox stops what runs and goes on some seconds
// after it wakes up, with the same download ids.
async function testSleepAndWakeKeepTheBatchGoing() {
  const harness = createHarness();
  await harness.send(batchMessage(3, "sleep"));
  const stopped = { state: "interrupted", error: "USER_CANCELED" };
  await harness.emitDownloadChange(1, { ...stopped, paused: true, canResume: true });
  await harness.emitDownloadChange(2, { ...stopped, paused: true, canResume: true });
  await harness.emitDownloadChange(3, { ...stopped, paused: false, canResume: false });
  const running = { state: "in_progress", paused: false, canResume: false, error: "" };
  for (const id of [1, 2, 3]) {
    await harness.emitDownloadChange(id, running);
  }
  await harness.emitDownloadChange(2, { state: "interrupted", paused: false, error: "NETWORK_FAILED" });
  let snapshot = await dashboardOf(harness);
  assert.deepEqual(snapshot.jobs[0].tasks.map((task) => [task.status, task.downloadId, task.autoRetries]),
    [["in_progress", 1, 0], ["in_progress", 4, 0], ["in_progress", 3, 0]]);
  for (const id of [1, 3, 4]) {
    await harness.emitDownloadChange(id, { state: "complete", bytesReceived: 5, totalBytes: 5 });
  }
  snapshot = await dashboardOf(harness);
  assert.equal(snapshot.jobs[0].status, "complete");
  assert.equal(harness.downloadCalls.length, 4, "No file is downloaded a second time");
  await harness.fireTimers(LEDGER_TIMER_MS);
  assert.equal(harness.local.dump()["downloadLedger:v1"].entries.length, 3);
}

// Firefox keeps NAME.part and an empty NAME when a connection breaks. A retry
// goes on with them; when nothing goes on with them any more, both must go.
const MIB = 1024 * 1024;
const BROKEN = { state: "interrupted", paused: false, canResume: true, error: "NETWORK_FAILED", totalBytes: 100 * MIB };

async function retryNow(harness, delay) {
  harness.advanceTime(delay);
  await harness.fireAlarm(RETRY_ALARM);
}

async function testBrokenDownloadsGoOnWhereTheyStopped() {
  const harness = createHarness();
  await harness.send(batchMessage(1, "broken"));
  await harness.emitDownloadChange(1, { ...BROKEN, bytesReceived: 10 * MIB });
  let [task] = (await dashboardOf(harness)).jobs[0].tasks;
  assert.deepEqual([task.status, task.bytesReceived, task.totalBytes], ["queued", 10 * MIB, 100 * MIB]);
  await retryNow(harness, 6000);
  [task] = (await dashboardOf(harness)).jobs[0].tasks;
  assert.deepEqual([task.status, task.downloadId, harness.resumeCalls], ["in_progress", 1, [1]]);

  // Every try that gets further leaves the file all its retries.
  for (let part = 2; part <= 6; part += 1) {
    await harness.emitDownloadChange(1, { ...BROKEN, bytesReceived: part * 10 * MIB });
    [task] = (await dashboardOf(harness)).jobs[0].tasks;
    assert.deepEqual([task.status, task.autoRetries], ["queued", 1], `break ${part}`);
    await retryNow(harness, 6000);
  }
  await harness.emitDownloadChange(1, { state: "complete", canResume: false, error: "", bytesReceived: 100 * MIB });
  assert.equal((await dashboardOf(harness)).jobs[0].status, "complete");
  assert.deepEqual([harness.downloadCalls.length, harness.cancelCalls, harness.eraseCalls], [1, [], []]);

  // Tries that get nothing more use the retries up, and nothing is left.
  const dead = createHarness();
  await dead.send(batchMessage(1, "dead"));
  await dead.emitDownloadChange(1, { ...BROKEN, bytesReceived: 10 * MIB });
  await retryNow(dead, 6000);
  await dead.emitDownloadChange(1, { ...BROKEN, bytesReceived: 0 });
  assert.equal((await dashboardOf(dead)).jobs[0].tasks[0].bytesReceived, 10 * MIB, "Firefox still has these");
  assert.deepEqual(dead.cancelCalls, []);
  await retryNow(dead, 31000);
  await dead.emitDownloadChange(1, { ...BROKEN, bytesReceived: 0 });
  assert.equal((await dashboardOf(dead)).jobs[0].status, "interrupted");
  assert.deepEqual([dead.downloadCalls.length, dead.resumeCalls, dead.cancelCalls, dead.eraseCalls], [1, [1, 1], [1], [1]]);
}

// The server sends the whole file again or has another one now, or it answers
// with an error: the file starts anew, under its own name.
async function testBrokenDownloadsStartAnewWhenTheyCannotGoOn() {
  const whole = createHarness({ ranges: () => "unknown" });
  await whole.send(batchMessage(1, "whole"));
  await whole.emitDownloadChange(1, BROKEN);
  await retryNow(whole, 6000);
  await waitFor(() => whole.downloadCalls.length === 2, "The file starts anew at once");
  const [task] = (await dashboardOf(whole)).jobs[0].tasks;
  assert.deepEqual([task.status, task.downloadId, task.autoRetries, task.bytesReceived], ["in_progress", 2, 1, 0]);
  assert.equal(whole.downloadCalls[1].filename, whole.downloadCalls[0].filename);

  // An address that is no longer accepted: the old try is deleted first.
  const refused = createHarness();
  await refused.send(batchMessage(1, "refused"));
  await refused.emitDownloadChange(1, BROKEN);
  await retryNow(refused, 6000);
  const start = refused.browser.downloads.download;
  refused.browser.downloads.download = (details) => {
    assert.deepEqual(refused.eraseCalls, [1], "The next try started before the partial file was deleted");
    return start(details);
  };
  await refused.emitDownloadChange(1, { ...BROKEN, error: "SERVER_FORBIDDEN" });
  assert.equal(refused.downloadCalls.length, 2);
  await refused.emitDownloadChange(2, { ...BROKEN, canResume: false, error: "SERVER_FORBIDDEN" });
  assert.equal((await dashboardOf(refused)).jobs[0].status, "interrupted", "Its own answer is final");

  // A busy server gets a second chance to go on; the last retry starts anew.
  const busy = createHarness();
  await busy.send(batchMessage(1, "busy"));
  await busy.emitDownloadChange(1, BROKEN);
  await retryNow(busy, 6000);
  await busy.emitDownloadChange(1, { ...BROKEN, error: "SERVER_FAILED", bytesReceived: 0 });
  assert.deepEqual(busy.eraseCalls, [1]);
  await retryNow(busy, 31000);
  assert.deepEqual([busy.downloadCalls.length, busy.resumeCalls], [2, [1]]);

  // The user removed the broken download in Firefox.
  const removed = createHarness();
  await removed.send(batchMessage(1, "removed"));
  await removed.emitDownloadChange(1, BROKEN);
  removed.downloads.delete(1);
  await retryNow(removed, 6000);
  assert.deepEqual([removed.resumeCalls, removed.downloadCalls.map((call) => call.conflictAction)],
    [[], ["uniquify", "uniquify"]]);
}

async function testBrokenDownloadsLeaveNoPartialFiles() {
  // Cancelled while it waits for its retry, alone or paused first.
  const cancelled = createHarness();
  await cancelled.send(batchMessage(2, "cancelled"));
  await cancelled.emitDownloadChange(1, BROKEN);
  await cancelled.emitDownloadChange(2, BROKEN);
  const [first, second] = (await dashboardOf(cancelled)).jobs[0].tasks;
  await queueAction(cancelled, "cancel", "task", first.id);
  assert.deepEqual([cancelled.cancelCalls, cancelled.eraseCalls], [[1], [1]]);
  await queueAction(cancelled, "pause", "task", second.id);
  assert.deepEqual(cancelled.eraseCalls, [1], "A paused file may go on later");
  await queueAction(cancelled, "cancel", "all", "");
  assert.deepEqual([cancelled.cancelCalls, cancelled.eraseCalls], [[1, 2], [1, 2]]);

  // Automatic retries are off, or the disk is full: nothing goes on.
  const final = createHarness({ local: { [DOWNLOAD_SETTINGS_KEY]: { autoRetry: false } } });
  await final.send(batchMessage(2, "final"));
  await final.emitDownloadChange(1, BROKEN);
  await final.emitDownloadChange(2, { ...BROKEN, canResume: false, error: "FILE_FAILED" });
  assert.deepEqual([final.cancelCalls, final.eraseCalls], [[1, 2], [1, 2]]);

  // Nothing is kept of a refused file; paused files and files stopped by a
  // sleeping computer are still Firefox's to go on with.
  const others = createHarness();
  await others.send(batchMessage(3, "others"));
  await others.emitDownloadChange(1, { ...BROKEN, canResume: false, error: "SERVER_FORBIDDEN" });
  await others.emitDownloadChange(2, { ...BROKEN, paused: true, error: "USER_CANCELED" });
  await others.emitDownloadChange(3, { ...BROKEN, canResume: false, error: "USER_CANCELED" });
  assert.deepEqual([others.cancelCalls, others.eraseCalls], [[], []]);

  // The background missed the event and finds the broken file later.
  const missed = createHarness({ local: { [DOWNLOAD_SETTINGS_KEY]: { autoRetry: false } } });
  await missed.send(batchMessage(1, "missed"));
  Object.assign(missed.downloads.get(1), BROKEN);
  await dashboardOf(missed);
  assert.deepEqual([missed.cancelCalls, missed.eraseCalls], [[1], [1]]);

  // A Bunkr address that expired while its file waited.
  const expired = createHarness();
  const expires = Math.floor(Date.now() / 1000) + 40;
  await expired.send(batchMessage(1, "expired", { pageUrl: "https://bunkr.cr/a/album", items: [
    { url: `https://cdn.bunkr.example/1.mp4?token=a&ex=${expires}`, filename: "1.mp4", mediaType: "video" }] }));
  await expired.emitDownloadChange(1, BROKEN);
  await retryNow(expired, 20000);
  assert.match((await dashboardOf(expired)).jobs[0].tasks[0].error, /Bunkr link expired/);
  assert.deepEqual([expired.resumeCalls, expired.eraseCalls], [[], [1]]);
}

// Firefox's own list offers Retry for a file that waits here, and events come
// late when the background is busy.
async function testWaitingFilesFollowFirefox() {
  const harness = createHarness();
  await harness.send(batchMessage(1, "follow"));
  await harness.emitDownloadChange(1, { ...BROKEN, bytesReceived: MIB });
  // An event from before the break.
  harness.downloads.get(1).state = "interrupted";
  const late = { id: 1, state: { current: "in_progress" } };
  await harness.changeListeners[0](late);
  assert.equal((await dashboardOf(harness)).jobs[0].tasks[0].status, "queued");
  await harness.emitDownloadChange(1, { state: "in_progress", canResume: false, error: "" });
  const [task] = (await dashboardOf(harness)).jobs[0].tasks;
  assert.deepEqual([task.status, task.downloadId], ["in_progress", 1]);
  await harness.emitDownloadChange(1, { state: "complete", bytesReceived: 100 * MIB });
  assert.equal((await dashboardOf(harness)).jobs[0].status, "complete");
  assert.deepEqual([harness.downloadCalls.length, harness.resumeCalls], [1, []]);

  // The background stopped while the file waited: the next one goes on with
  // it. After a restart of Firefox the file starts anew in its own place.
  const first = createHarness();
  await first.send(batchMessage(1, "woken"));
  await first.emitDownloadChange(1, BROKEN);
  const woken = createHarness({ local: first.local.dump(), session: first.session.dump(), timeOffset: 6000,
    downloads: Array.from(first.downloads.values()) });
  await dashboardOf(woken);
  assert.deepEqual([woken.resumeCalls, woken.downloadCalls.length], [[1], 0]);
  const restarted = createHarness({ local: first.local.dump(), timeOffset: 6000, downloads: [{
    id: 1, url: "https://elsewhere.example/other.zip", filename: "/Users/tester/Downloads/other.zip", incognito: false,
    state: "interrupted", canResume: true, paused: false, error: "NETWORK_FAILED" }] });
  await dashboardOf(restarted);
  assert.deepEqual([restarted.resumeCalls, restarted.cancelCalls, restarted.downloadCalls.map((call) => call.conflictAction)],
    [[], [], ["overwrite"]]);
}

// An extension cannot delete what Firefox leaves when it closes in the middle
// of a file, so the file starts at the same name and uses it up. Only a name
// Firefox gave to this file may be written over.
async function testFilesOfAClosedFirefoxTakeTheirPlaceBack() {
  const first = createHarness({ rename: (name) => name.replace(/closed-1\.jpg$/, "closed-1(1).jpg") });
  await first.send(batchMessage(4, "closed"));
  assert.deepEqual(first.downloadCalls.map((call) => call.conflictAction), ["uniquify", "uniquify", "uniquify"]);
  await queueAction(first, "pause", "task", (await dashboardOf(first)).jobs[0].tasks[2].id);
  const stored = first.local.dump();

  const next = createHarness({ local: stored });
  await dashboardOf(next);
  const startsOf = (harness) => harness.downloadCalls.map((call) => [call.filename.split("/").pop(), call.conflictAction]);
  assert.deepEqual(startsOf(next),
    [["closed-1(1).jpg", "overwrite"], ["closed-2.jpg", "overwrite"], ["closed-4.jpg", "uniquify"]]);
  await next.emitDownloadChange(1, { state: "complete", bytesReceived: 5, totalBytes: 5 });
  await queueAction(next, "resume", "task", (await dashboardOf(next)).jobs[0].tasks[2].id);
  assert.deepEqual(startsOf(next)[3], ["closed-3.jpg", "uniquify"], "A paused file may resume days later");

  // Another file of the queue has the name.
  const taken = copy(stored);
  taken[QUEUE_STORAGE_KEY].jobs[0].tasks[3].filename = "CLOSED-2.jpg";
  const shared = createHarness({ local: taken });
  await dashboardOf(shared);
  assert.deepEqual(startsOf(shared).slice(0, 2), [["closed-1(1).jpg", "overwrite"], ["closed-2.jpg", "uniquify"]]);

  // A record of an older version does not say whose name it is.
  const older = copy(stored);
  older[QUEUE_STORAGE_KEY].jobs[0].tasks.forEach((task) => delete task.placed);
  const upgraded = createHarness({ local: older });
  await dashboardOf(upgraded);
  assert.ok(startsOf(upgraded).every(([, action]) => action === "uniquify"));
}

// A host that is down or limits requests must not fail a whole batch: its
// files wait, and one file at a time finds out whether it works again.
async function testHeldHostKeepsItsFilesWaiting() {
  const harness = createHarness();
  await harness.send(batchMessage(40, "held"));
  const others = { type: "DOWNLOAD_BATCH", incognito: false, folder: "AnyDownload/other", items: [
    { url: "https://other.example/x.jpg", filename: "x.jpg" }] };
  for (const id of [1, 2, 3]) {
    await interrupt(harness, id, "SERVER_FAILED");
  }
  let started = harness.downloadCalls.length;
  assert.ok(started <= 5, `${started} files started`);
  for (const call of harness.downloadCalls.slice(3)) {
    await interrupt(harness, call.id, "SERVER_FAILED");
  }
  started = harness.downloadCalls.length;
  let snapshot = await dashboardOf(harness);
  assert.deepEqual([snapshot.summary.failed, snapshot.summary.pending], [0, 40]);
  assert.ok(snapshot.summary.retrying >= 3, "The tried files are shown as waiting");
  const waits = snapshot.jobs[0].tasks.filter((task) => task.retryAt).map((task) => task.retryAt - Date.now());
  assert.ok(waits.every((wait) => wait > 25000 && wait <= 30000), waits.join());
  assert.ok(harness.alarms.has(RETRY_ALARM), "An alarm wakes the queue when the wait is over");

  // Another host goes on meanwhile.
  await harness.send(others);
  assert.equal(harness.downloadCalls.at(-1).url, "https://other.example/x.jpg");
  await harness.emitDownloadChange(harness.downloadCalls.at(-1).id, { state: "complete" });
  started += 1;

  // The state survives a stopped background; one file is tried, one that has
  // not failed before, and twice as long a wait follows.
  const woken = createHarness({ local: harness.local.dump(), session: harness.session.dump(),
    downloads: Array.from(harness.downloads.values()), timeOffset: 31000 });
  await waitFor(() => woken.downloadCalls.length === 1, "One file must be tried after the wait");
  await dashboardOf(woken);
  assert.equal(woken.downloadCalls.length, 1);
  assert.equal(harness.downloadCalls.some((call) => call.url === woken.downloadCalls[0].url), false);
  await interrupt(woken, woken.downloadCalls[0].id, "NETWORK_FAILED");
  snapshot = await dashboardOf(woken);
  assert.equal(snapshot.summary.failed, 0);
  assert.ok(Math.abs(woken.alarms.get(RETRY_ALARM).when - Date.now() - 31000 - 60000) < 5000, "The next wait is a minute");

  // The host works again: the whole batch goes on.
  woken.advanceTime(61000);
  await woken.fireAlarm(RETRY_ALARM);
  assert.equal(woken.downloadCalls.length, 2);
  await woken.emitDownloadChange(woken.downloadCalls[1].id, { state: "complete" });
  assert.equal(woken.downloadCalls.length, 5, "One finished file ends the wait for all");
}

async function testRetryAndResumeEndAHostsWait() {
  for (const action of ["retry", "resume"]) {
    const harness = createHarness();
    await harness.send(batchMessage(10, action));
    for (let index = 0; index < harness.downloadCalls.length; index += 1) {
      await interrupt(harness, harness.downloadCalls[index].id, "SERVER_FAILED");
    }
    const tried = harness.downloadCalls.length;
    assert.ok(tried < 6);
    const waiting = (await dashboardOf(harness)).jobs[0].tasks.find((task) => task.retryAt);
    if (action === "resume") {
      await queueAction(harness, "pause", "all", "");
    }
    await queueAction(harness, action, action === "resume" ? "all" : "task", action === "resume" ? "" : waiting.id);
    assert.equal(harness.downloadCalls.length, tried + 3, `${action} starts files again`);
  }
}

// Firefox reports 410, 429 and 5xx answers alike. A host that never recovers
// still fails its files, after some minutes and with few requests.
async function testHostThatNeverRecoversFailsItsFiles() {
  const harness = createHarness();
  await harness.send(batchMessage(30, "gone"));
  let minutes = 0;
  for (let index = 0; index < harness.downloadCalls.length || harness.alarms.size; index += 1) {
    if (index === harness.downloadCalls.length) {
      const wait = Math.max(0, harness.alarms.get(RETRY_ALARM).when - Date.now() - harness.timeOffset) + 50;
      harness.advanceTime(wait);
      minutes += wait / 60000;
      await harness.fireAlarm(RETRY_ALARM);
      index -= 1;
      assert.ok(minutes < 60, "The waits must end");
      continue;
    }
    await interrupt(harness, harness.downloadCalls[index].id, "SERVER_FAILED");
  }
  const snapshot = await dashboardOf(harness);
  assert.equal(snapshot.summary.failed, 30);
  assert.ok(minutes < 20, `${minutes} minutes`);
  assert.ok(harness.downloadCalls.length <= 45, `${harness.downloadCalls.length} requests for 30 files`);

  // An answer that Firefox can tell apart fails its files at once, as before.
  const refused = createHarness();
  await refused.send(batchMessage(8, "refused"));
  for (let index = 0; index < refused.downloadCalls.length; index += 1) {
    await interrupt(refused, refused.downloadCalls[index].id, index % 2 ? "SERVER_FORBIDDEN" : "SERVER_BAD_CONTENT");
  }
  assert.equal((await dashboardOf(refused)).summary.failed, 8);
  assert.equal(refused.downloadCalls.length, 8);
}

async function testNothingStartsWithoutANetwork() {
  const navigator = { onLine: false };
  const listeners = {};
  const harness = createHarness({ contextExtras: {
    navigator, addEventListener: (name, listener) => { listeners[name] = listener; }
  } });
  await harness.send(batchMessage(5, "offline"));
  let snapshot = await dashboardOf(harness);
  assert.equal(harness.downloadCalls.length, 0);
  assert.equal(snapshot.summary.queued, 5, "The files wait");
  assert.ok(harness.alarms.has(RETRY_ALARM), "A stopped background looks again later");
  navigator.onLine = true;
  listeners.online();
  await waitFor(() => harness.downloadCalls.length === 3, "The queue must go on when the network is back");
  assert.equal(harness.alarms.size, 0);

  // A file that was running when the network went away waits for it as well.
  navigator.onLine = false;
  await interrupt(harness, 1, "NETWORK_FAILED");
  harness.advanceTime(3600000);
  await harness.fireAlarm(RETRY_ALARM);
  snapshot = await dashboardOf(harness);
  assert.equal(harness.downloadCalls.length, 3);
  assert.equal(snapshot.summary.failed, 0);
}

// The Save As dialog stays open as long as the user likes; the queue goes on.
async function testSaveAsDialogDoesNotHoldTheQueue() {
  const saveAs = (name) => ({ type: "DOWNLOAD_BATCH", incognito: false, saveAs: true, folder: "AnyDownload",
    items: [{ url: `https://example.test/${name}.jpg`, filename: `${name}.jpg` }] });
  const harness = createHarness();
  const dialogs = [];
  const { download } = harness.browser.downloads;
  harness.browser.downloads.download = async (details) => {
    if (details.saveAs) {
      await new Promise((resolve, reject) => dialogs.push({ resolve, reject }));
    }
    return download(details);
  };
  await harness.send(batchMessage(1, "running"));
  const accepted = await Promise.race([
    harness.send(saveAs("chosen")), new Promise((resolve) => setTimeout(() => resolve("waiting"), 500))]);
  assert.equal(accepted.ok, true, "The batch is accepted while the dialog is open");
  await waitFor(() => dialogs.length === 1, "The dialog must open");
  await harness.emitDownloadChange(1, { state: "complete", bytesReceived: 3, totalBytes: 3 });
  let snapshot = await dashboardOf(harness);
  assert.equal(snapshot.summary.complete, 1, "Another file ends meanwhile");

  // A small file can end before the queue learns its download id.
  harness.browser.downloads.download = async (details) => {
    const id = await download(details);
    await harness.emitDownloadChange(id, { state: "complete", bytesReceived: 3, totalBytes: 3 });
    return id;
  };
  await harness.send(saveAs("quick"));
  dialogs[0].resolve();
  await waitFor(() => harness.downloadCalls.length === 3, "Both files must start");
  await waitFor(() => storedQueue(harness.local.dump()).jobs.filter((job) => job.status === "complete").length === 2,
    "The quick file must be known as finished");

  // Closing the dialog cancels the file; it is not a failure.
  harness.browser.downloads.download = async () => {
    // What Firefox rejects with is no Error of this realm.
    throw { message: "Download canceled by the user" };
  };
  await harness.send(saveAs("closed"));
  await waitFor(() => storedQueue(harness.local.dump()).jobs.some((job) => job.status === "cancelled"), "The file must be cancelled");
  snapshot = await dashboardOf(harness);
  assert.deepEqual([snapshot.summary.failed, snapshot.summary.cancelled], [0, 1]);

  // A file cancelled in the queue while its dialog is open is not kept.
  const late = createHarness();
  const lateDownload = late.browser.downloads.download;
  let choose = null;
  late.browser.downloads.download = async (details) => {
    await new Promise((resolve) => { choose = resolve; });
    return lateDownload(details);
  };
  await late.send(saveAs("late"));
  await waitFor(() => choose, "The dialog must open");
  await queueAction(late, "cancel", "all", "");
  choose();
  await waitFor(() => late.cancelCalls.length === 1, "The download must be cancelled in Firefox");
  assert.equal((await dashboardOf(late)).summary.cancelled, 1);
}

// Closing the last private window removes its downloads from Firefox without
// a change event, and Firefox would still start private downloads after that.
async function testPrivateQueueEndsWithItsWindows() {
  const windows = [{ id: 1, incognito: false }, { id: 2, incognito: true }];
  let windowRemoved = null;
  const setup = (options) => createHarness({ ...options, windows: {
    getAll: async () => windows, onRemoved: { addListener(listener) { windowRemoved = listener; } } } });
  const harness = setup();
  await harness.send(batchMessage(6, "secret", { incognito: true }));
  await interrupt(harness, 1, "NETWORK_FAILED");
  assert.equal(harness.downloadCalls.length, 4);
  const session = harness.session.dump();
  windows.pop();
  for (const id of [2, 3, 4]) {
    harness.downloads.delete(id);
  }
  await windowRemoved(2);
  assert.doesNotMatch(JSON.stringify(harness.session.dump()), /secret/, "Everything private goes at once");
  assert.equal(harness.alarms.has(PRIVATE_RETRY_ALARM), false);
  harness.advanceTime(60000);
  await harness.fireTimers(RETRY_TIMER_MS);
  assert.equal(harness.downloadCalls.length, 4, "No private file starts without a private window");

  // The background was stopped before it could clear them: the next wake does.
  const woken = setup({ session, timeOffset: 60000 });
  await waitFor(() => !/secret/.test(JSON.stringify(woken.session.dump())), "A later wake must clear what is left");
  assert.equal(woken.downloadCalls.length, 0);
}

// Each finished file of a big batch writes a small record, not the whole one.
async function testBigBatchesWriteOnlyWhatChanged() {
  let written = 0;
  const harness = createHarness();
  const { set } = harness.local;
  harness.local.set = (values) => {
    written += JSON.stringify(values).length;
    return set(values);
  };
  await harness.send(batchMessage(600, "big"));
  const whole = JSON.stringify(harness.local.dump()[QUEUE_STORAGE_KEY]).length;
  written = 0;
  for (let id = 1; id <= 120; id += 1) {
    await harness.emitDownloadChange(id, { state: "complete", bytesReceived: 7, totalBytes: 7 });
  }
  assert.ok(written < whole * 10, `${written} bytes written for 120 files of a ${whole}-byte queue`);

  // A background that starts again reads the queue as it was.
  const options = { session: harness.session.dump(), downloads: Array.from(harness.downloads.values()) };
  const woken = createHarness({ ...options, local: harness.local.dump() });
  const snapshot = await dashboardOf(woken);
  assert.deepEqual([snapshot.summary.complete, snapshot.summary.active, snapshot.summary.queued], [120, 3, 477]);
  assert.equal(snapshot.stats.lifetime.completed, 120);
  assert.equal(snapshot.stats.lifetime.bytes, 840);
  assert.equal(woken.downloadCalls.length, 0, "A file that already runs is not started twice");
  assert.equal(harness.downloadCalls.length, 123);

  // The next file after the wake writes little as well.
  written = 0;
  const wokenSet = woken.local.set;
  woken.local.set = (values) => {
    written += JSON.stringify(values).length;
    return wokenSet(values);
  };
  await woken.emitDownloadChange(121, { state: "complete", bytesReceived: 7, totalBytes: 7 });
  assert.ok(written < whole / 4, `${written} bytes written for one file of a ${whole}-byte queue`);

  // Changes left behind by a version that does not know them are ignored.
  const stored = woken.local.dump();
  const downgraded = createHarness({ ...options, local: {
    ...stored, [QUEUE_STORAGE_KEY]: { ...stored[QUEUE_STORAGE_KEY], save: undefined, jobs: [] } } });
  assert.equal((await dashboardOf(downgraded)).summary.total, 0);

  // Once the batch has ended, none of its addresses stay in the small record.
  await queueAction(woken, "cancel", "all", "");
  assert.doesNotMatch(JSON.stringify(woken.local.dump()[QUEUE_CHANGES_KEY]), /big/);
}

// Any download in Firefox wakes the background; one that is not the
// extension's own must not make it read the queue.
async function testOtherDownloadsDoNotReadTheQueue() {
  const first = createHarness();
  await first.send(batchMessage(2, "done"));
  for (const id of [1, 2]) {
    await first.emitDownloadChange(id, { state: "complete", bytesReceived: 5, totalBytes: 5 });
  }
  const woken = createHarness({ local: first.local.dump(), session: first.session.dump(), downloads: [{
    id: 9, url: "https://elsewhere.example/report.pdf", filename: "/Users/tester/Downloads/report.pdf", byExtensionId: null,
    incognito: false, state: "in_progress", paused: false, bytesReceived: 0, totalBytes: 9, error: ""
  }] });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const before = woken.queueHydrationCalls;
  await woken.emitDownloadChange(9, { state: "complete", bytesReceived: 9 });
  assert.equal(woken.queueHydrationCalls, before);
}

(async () => {
  await testResumeDoesNotWaitForTheFile();
  await testPausedFilesOfServersWithoutRangesStartAnew();
  await testSleepAndWakeKeepTheBatchGoing();
  await testBrokenDownloadsGoOnWhereTheyStopped();
  await testBrokenDownloadsStartAnewWhenTheyCannotGoOn();
  await testBrokenDownloadsLeaveNoPartialFiles();
  await testWaitingFilesFollowFirefox();
  await testFilesOfAClosedFirefoxTakeTheirPlaceBack();
  await testHeldHostKeepsItsFilesWaiting();
  await testRetryAndResumeEndAHostsWait();
  await testHostThatNeverRecoversFailsItsFiles();
  await testNothingStartsWithoutANetwork();
  await testSaveAsDialogDoesNotHoldTheQueue();
  await testPrivateQueueEndsWithItsWindows();
  await testBigBatchesWriteOnlyWhatChanged();
  await testOtherDownloadsDoNotReadTheQueue();
  await testTrackerFollowsSameSiteRedirectsOnly();
  await testStaleDownloadIdsFromEarlierSessionsAreNotTrusted();
  await testStaleNormalIdsDoNotSwallowPrivateDownloads();
  await testCompletedFilesWriteOnce();
  await testQueueRecordMigrationAndLedgerCache();
  await testPausedObjectUrlDownloadsKeepTheirSource();
  await testTrackerRunKeepsConcurrentPauseAndDeletion();
  await testTelegramSourceTransfer();
  await testSlowTransferDoesNotHoldTheQueue();
  await testWakeWithoutRunningWork();
  await testExpiredBunkrLinksFailClearly();
  const galleries = createHarness();
  const galleryMessage = { type: "SITE_GALLERY", siteKey: "https://gallery.test", epoch: 0 };
  await Promise.all(["first", "second"].map((name) => galleries.send({
    ...galleryMessage, action: "save", records: [{
      url: `https://cdn.test/${name}.jpg`, pageUrl: `https://gallery.test/${name}`, selected: true
    }]
  })));
  const savedGallery = await galleries.send({ ...galleryMessage, action: "get" });
  assert.equal(savedGallery.gallery.records.length, 2, "Concurrent tabs must retain both discoveries");
  const privateGallery = await galleries.send({ ...galleryMessage, action: "get", incognito: true });
  assert.equal(privateGallery.gallery.records.length, 0, "Normal galleries must not appear in private windows");
  await galleries.send({ ...galleryMessage, action: "save", incognito: true, records: [{
    url: "https://cdn.test/private.jpg", pageUrl: "https://gallery.test/private", selected: false
  }] });
  assert.doesNotMatch(JSON.stringify(galleries.local.dump()), /private\.jpg/);
  assert.match(JSON.stringify(galleries.session.dump()), /private\.jpg/);
  await galleries.send({ ...galleryMessage, action: "clear" });
  const staleGallery = await galleries.send({ ...galleryMessage, action: "save", records: savedGallery.gallery.records });
  assert.equal(staleGallery.stale, true, "A stale tab must not resurrect a cleared gallery");
  await testEmptyQueueReadsDoNotWriteStorage();
  await testQueueConcurrencyProgressAndStatistics();
  await testDirectVideoSingleAndBulkPassthrough();
  await testYouTubeProviderReferencesStayDurableAndRefreshOnRetry();
  await testInstagramDownloadsCarryOnlyCanonicalReferer();
  await testNormalAndPrivateStorageIsolation();
  await testPersistedRestartRecovery();
  await testStorageFailuresDoNotCorruptSchedulerState();
  await testMissedDownloadEventsPersistDuringDashboardReconciliation();
  await testPauseResumeCancelRetryHistoryAndClear();
  await testBoundControlsRequireNativeApiSuccess();
  await testTerminalMetadataReconciliation();
  await testStartFailuresDoNotStrandQueuedItems();
  await testFinishedDetailsMakeRoomWithoutLosingHistory();
  await testLargeBatchPrunesFinishedDetailsInOnePass();
  await testBulkControlsAtQueueLimit();
  await testBulkRetryLeavesCancelledTasksAlone();
  await testProgressEventsAvoidDurableWriteAmplification();
  await testCompletedDownloadLedgerAndStatusLookup();
  await testTransientFailuresRetryAutomatically();
  await testAutomaticRetryLeavesOtherInterruptionsAlone();
  await testAutomaticRetrySurvivesBackgroundRestart();
  await testCancellingAWaitingRetryCancelsIt();
  await testConcurrencySettingAppliesToTheRunningQueue();
  await testConflictActionSetting();
  await testCompletionNotifications();
  await testClearHistoryAction();
  console.log("All background queue integration checks passed.");
  require("./support/finished.cjs")();
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
