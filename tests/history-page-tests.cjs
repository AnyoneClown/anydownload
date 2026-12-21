"use strict";

const assert = require("assert").strict;
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const I18n = require("../extension/shared/i18n.js");
const Streams = require("../extension/shared/streams.js");
const StreamJobs = require("../extension/shared/stream-jobs.js");

const historySource = fs.readFileSync(
  path.resolve(__dirname, "../extension/history/history.js"),
  "utf8"
);

const historyHtml = fs.readFileSync(path.resolve(__dirname, "../extension/history/history.html"), "utf8");
const ELEMENT_IDS = Array.from(historyHtml.matchAll(/\bid="([^"]+)"/g), match => match[1]);
assert.equal(new Set(ELEMENT_IDS).size, ELEMENT_IDS.length, "History IDs must remain unique");

// The opening tag of an element with an id, to mirror the attributes the
// static page starts with.
function openingTag(id) {
  const match = new RegExp(`<[a-z0-9]+\\b[^>]*\\bid="${id}"[^>]*>`, "i").exec(historyHtml);
  return match ? match[0] : "";
}

class FakeElement {
  constructor(tagName, id) {
    this.tagName = String(tagName || "div").toUpperCase();
    this.id = id || "";
    this.children = [];
    this.className = "";
    this.checked = false;
    this.disabled = /\sdisabled(?=[\s>])/.test(openingTag(id));
    this.dataset = {};
    this.hidden = /\shidden(?=[\s>])/.test(openingTag(id));
    this.listeners = new Map();
    this.max = 1;
    this.replaceCount = 0;
    this.textContent = "";
    this.title = "";
    this.type = "";
    this.value = id === "status-filter" ? "all" : id === "search-input" ? "" : 0;
    this.valueWrites = 0;
  }

  get value() { return this.storedValue; }
  set value(value) { this.storedValue = value; this.valueWrites = (this.valueWrites || 0) + 1; }

  addEventListener(type, listener) {
    this.listeners.set(type, listener);
  }

  append(...children) {
    for (const child of children) {
      if (child && child.isFragment) {
        this.children.push(...child.children);
      } else {
        this.children.push(child);
      }
    }
    this.children.forEach((child) => { child.parentElement = this; });
  }

  setAttribute(name, value) { this[name] = value; }

  focus() { this.ownerDocument.activeElement = this; }

  closest(selector) {
    if (selector === "[data-focus-scope]" && this.dataset.focusScope ||
        selector === ".job-card" && this.className === "job-card") {
      return this;
    }
    return this.parentElement ? this.parentElement.closest(selector) : null;
  }

  querySelectorAll() {
    return descendants(this).filter((element) => element.dataset.focusKey || element.dataset.focusScope);
  }

  replaceChildren(...children) {
    this.replaceCount += 1;
    this.children = [];
    this.append(...children);
  }

  replaceWith(element) {
    const parent = this.parentElement;
    const index = parent ? parent.children.indexOf(this) : -1;
    if (index >= 0) {
      parent.children[index] = element;
      element.parentElement = parent;
      this.parentElement = null;
    }
  }

  async dispatch(type, detail) {
    const listener = this.listeners.get(type);
    if (listener) {
      await listener({ currentTarget: this, target: this, type, ...detail });
    }
  }
}

class FakeDocument {
  constructor() {
    this.elements = new Map(ELEMENT_IDS.map((id) => [id, new FakeElement("div", id)]));
    this.listeners = new Map();
    this.activeElement = null;
    this.elements.forEach((element) => { element.ownerDocument = this; });
  }

  addEventListener(type, listener) {
    this.listeners.set(type, listener);
  }

  createDocumentFragment() {
    const fragment = new FakeElement("fragment");
    fragment.isFragment = true;
    return fragment;
  }

  createElement(tagName) {
    const element = new FakeElement(tagName);
    element.ownerDocument = this;
    return element;
  }

  getElementById(id) {
    return this.elements.get(id) || null;
  }

  async dispatch(type) {
    const listener = this.listeners.get(type);
    if (listener) {
      await listener({ type });
    }
  }
}

function emptySnapshot(overrides) {
  return {
    summary: {
      total: 0,
      queued: 0,
      active: 0,
      paused: 0,
      complete: 0,
      failed: 0,
      cancelled: 0,
      ...(overrides && overrides.summary)
    },
    stats: {
      lifetime: {
        completed: 0,
        failed: 0,
        cancelled: 0,
        bytes: 0,
        ...(overrides && overrides.stats && overrides.stats.lifetime)
      },
      today: {
        completed: 0,
        failed: 0,
        cancelled: 0,
        bytes: 0,
        ...(overrides && overrides.stats && overrides.stats.today)
      }
    },
    jobs: overrides && overrides.jobs || []
  };
}

function descendants(element) {
  const found = [];
  for (const child of element.children || []) {
    if (!child) {
      continue;
    }
    found.push(child, ...descendants(child));
  }
  return found;
}

async function loadHistoryPage({ snapshot, tabs, windows, extension, downloads, settings, notifications, i18n, streams, respond }) {
  const document = new FakeDocument();
  const messages = [];
  const timers = new Map();
  let timerId = 0;
  const storedSettings = {
    concurrency: 3,
    autoRetry: true,
    conflictAction: "uniquify",
    notifyOnComplete: true,
    ...settings
  };
  const settingsFailures = [];
  const browser = {
    downloads,
    extension: extension || { inIncognitoContext: false },
    notifications,
    runtime: {
      async sendMessage(received) {
        // Copy out of the page's realm so deep comparisons work.
        const message = JSON.parse(JSON.stringify(received));
        messages.push(message);
        if (message.type === "DOWNLOAD_SETTINGS") {
          if (settingsFailures.length) {
            return { ok: false, error: settingsFailures.shift() };
          }
          if (message.action === "set") {
            Object.assign(storedSettings, message.settings);
          }
          return { ok: true, settings: { ...storedSettings } };
        }
        if (streams && message.type === StreamJobs.MESSAGE) {
          if (message.action === "list") {
            return { ok: true, jobs: streams.jobs.filter((job) => job.incognito === message.incognito) };
          }
          if (message.action === "clear") {
            streams.jobs = streams.jobs.filter((job) => StreamJobs.isActive(job));
          }
          return { ok: true };
        }
        if (streams && message.type === StreamJobs.CANCEL_MESSAGE) {
          return streams.cancelAnswer;
        }
        if (respond) {
          return respond(message);
        }
        return { ok: true, snapshot };
      }
    },
    tabs,
    windows
  };
  const context = {
    addEventListener() {},
    AnyDownloadI18n: i18n || I18n,
    // Streaming downloads are an optional part of the page.
    ...(streams ? {
      AnyDownloadStreams: Streams,
      AnyDownloadStreamJobs: StreamJobs,
      navigator: { locks: { query: async () => ({ held: streams.held.map((name) => ({ name })) }) } }
    } : {}),
    browser,
    clearTimeout(id) {
      timers.delete(id);
    },
    document,
    URL,
    // Timers run only when a check asks for them.
    setTimeout(callback, delay) {
      timerId += 1;
      timers.set(timerId, { callback, delay });
      return timerId;
    }
  };
  vm.createContext(context);
  vm.runInContext(historySource, context, { filename: "history.js" });
  await document.dispatch("DOMContentLoaded");
  // Runs the waiting timers with this delay, such as the search box's.
  const runTimers = async (delay) => {
    for (const [id, timer] of Array.from(timers)) {
      if (timer.delay === delay) {
        timers.delete(id);
        await timer.callback();
      }
    }
  };
  // Moves the page's clock forward.
  const advanceClock = (ms) => vm.runInContext(`Date.now = ((now) => () => now() + ${Number(ms)})(Date.now);`, context);
  return { document, messages, settingsFailures, storedSettings, runTimers, timers, advanceClock };
}

const SEARCH_DELAY_MS = 200;

async function exerciseErrorsAndLateAnswers() {
  const windowApis = { tabs: { getCurrent: async () => ({ incognito: false }) }, windows: {}, downloads: {} };
  const flush = async () => { for (let index = 0; index < 6; index += 1) await new Promise(setImmediate); };
  const job = (revision, status, counts) => ({ id: "j1", label: "Batch", folder: "x", status, createdAt: 1700000000000, historyOnly: false, revision,
    counts: { total: 1, complete: 0, failed: 0, cancelled: 0, pending: 0, ...counts },
    tasks: [{ id: "t1", filename: "a.jpg", status, bytesReceived: 0, totalBytes: 0 }] });

  const failed = { ok: true, revision: "R1", snapshot: emptySnapshot({ summary: { total: 1, failed: 1 }, jobs: [job("a", "failed", { failed: 1 })] }) };
  let unreachable = false;
  const page = await loadHistoryPage({ ...windowApis, respond: (message) => {
    if (message.type === "DOWNLOAD_QUEUE_ACTION") return { ok: false, error: "The queue is full." };
    if (unreachable) throw new Error("The background did not answer.");
    return failed;
  } });
  const banner = page.document.getElementById("error-banner");
  await page.document.getElementById("retry-failed-button").dispatch("click");
  assert.equal(banner.textContent, "The queue is full.");
  await page.runTimers(4000);
  assert.equal(banner.hidden, false, "A background poll keeps the error of an action");
  assert.equal(banner.textContent, "The queue is full.");
  await page.document.getElementById("refresh-button").dispatch("click");
  assert.equal(banner.hidden, true, "A manual refresh clears it");
  unreachable = true;
  await page.runTimers(4000);
  assert.equal(banner.textContent, "The background did not answer.");
  unreachable = false;
  await page.runTimers(4000);
  assert.equal(banner.hidden, true, "The next successful poll takes back a poll's own error");

  // The answer to a poll arrives after the user paused the queue.
  const queue = (revision, jobRevision, status) => ({ ok: true, revision,
    snapshot: emptySnapshot({ summary: { total: 1, [status === "paused" ? "paused" : "active"]: 1 }, jobs: [job(jobRevision, status, { pending: 1 })] }) });
  for (const late of [{ ok: true, unchanged: true, revision: "R1" }, queue("R2", "b", "in_progress")]) {
    let state = queue("R1", "a", "in_progress");
    let held = null;
    const busy = await loadHistoryPage({ ...windowApis, respond: async (message) => {
      if (message.type === "DOWNLOAD_QUEUE_ACTION") {
        state = queue("R3", "c", "paused");
        return state;
      }
      if (held) {
        await held;
        return late;
      }
      return state;
    } });
    const get = (id) => busy.document.getElementById(id);
    let release;
    held = new Promise((resolve) => { release = resolve; });
    const poll = busy.runTimers(1000);
    await flush();
    await get("pause-all-button").dispatch("click");
    held = null;
    release();
    await poll;
    await flush();
    assert.equal(get("error-banner").hidden, true, "A late answer to an earlier poll is no error");
    assert.equal(get("resume-all-button").hidden, false, "A late answer does not bring back the state before the action");
    assert.equal(get("pause-all-button").hidden, true);
    await busy.runTimers(1000);
    assert.equal(get("resume-all-button").hidden, false, "Polling goes on");
    assert.ok(busy.timers.size > 0);
  }
}

async function exercisePrivateContextAndStats() {
  let windowLookupCount = 0;
  const snapshot = emptySnapshot({
    stats: {
      lifetime: { completed: 18, failed: 2, cancelled: 1, bytes: 4096 },
      today: { completed: 8, failed: 1, cancelled: 1, bytes: 2048 }
    }
  });
  const page = await loadHistoryPage({
    snapshot,
    tabs: { async getCurrent() { return { incognito: true }; } },
    windows: { async getCurrent() { windowLookupCount += 1; return { incognito: false }; } },
    extension: { inIncognitoContext: false },
    downloads: { async showDefaultFolder() {} }
  });

  assert.equal(page.messages[0].type, "GET_DOWNLOAD_DASHBOARD");
  assert.equal(page.messages[0].incognito, true, "The owning tab must select the private queue");
  assert.equal(windowLookupCount, 0, "A conclusive current tab must avoid a second context lookup");
  assert.match(page.document.getElementById("dashboard-subtitle").textContent, /^Private queue/);
  assert.equal(
    page.document.getElementById("completed-detail").textContent,
    "8"
  );
  assert.equal(
    page.document.getElementById("success-detail").textContent,
    "80%"
  );
}

async function exerciseWindowContextFallback() {
  const page = await loadHistoryPage({
    snapshot: emptySnapshot(),
    tabs: { async getCurrent() { return null; } },
    windows: { async getCurrent() { return { incognito: true }; } },
    extension: { inIncognitoContext: false },
    downloads: { async showDefaultFolder() {} }
  });
  assert.equal(page.messages[0].incognito, true, "The owning window must be used when no current tab is returned");
}

async function exerciseRetryControls() {
  const cancelledOnly = emptySnapshot({
    summary: { total: 1, cancelled: 1 },
    jobs: [{
      id: "cancelled-job",
      label: "Cancelled batch",
      folder: "images",
      status: "cancelled",
      createdAt: Date.now(),
      historyOnly: false,
      counts: { total: 1, complete: 0, failed: 0, cancelled: 1, pending: 0 },
      tasks: [{
        id: "cancelled-task",
        filename: "cancelled.jpg",
        status: "cancelled",
        downloadId: null,
        bytesReceived: 0,
        totalBytes: 0,
        error: ""
      }]
    }]
  });
  const cancelledPage = await loadHistoryPage({
    snapshot: cancelledOnly,
    tabs: { async getCurrent() { return { incognito: false }; } },
    downloads: { async showDefaultFolder() {} }
  });
  const cancelledGlobalRetry = cancelledPage.document.getElementById("retry-failed-button");
  assert.equal(cancelledGlobalRetry.disabled, true);
  assert.equal(cancelledGlobalRetry.hidden, true);
  const cancelledButtons = descendants(cancelledPage.document.getElementById("job-list"))
    .filter((element) => element.tagName === "BUTTON")
    .map((element) => element.textContent);
  assert.ok(cancelledButtons.includes("Retry"), "A cancelled file must retain its individual Retry action");
  assert.ok(!cancelledButtons.includes("Retry failed"), "A cancelled-only batch must not offer bulk Retry failed");

  const failed = emptySnapshot({
    summary: { total: 2, failed: 1, cancelled: 1 },
    jobs: [{
      id: "failed-job",
      label: "Mixed batch",
      folder: "images",
      status: "partial",
      createdAt: Date.now(),
      historyOnly: false,
      counts: { total: 2, complete: 0, failed: 1, cancelled: 1, pending: 0 },
      tasks: []
    }]
  });
  const failedPage = await loadHistoryPage({
    snapshot: failed,
    tabs: { async getCurrent() { return { incognito: false }; } },
    downloads: { async showDefaultFolder() {} }
  });
  const failedGlobalRetry = failedPage.document.getElementById("retry-failed-button");
  assert.equal(failedGlobalRetry.disabled, false);
  assert.equal(failedGlobalRetry.hidden, false);
  const failedButtons = descendants(failedPage.document.getElementById("job-list"))
    .filter((element) => element.tagName === "BUTTON")
    .map((element) => element.textContent);
  assert.ok(failedButtons.includes("Retry failed"));
}

async function exerciseUnchangedRefreshSkipsDomRebuild() {
  const page = await loadHistoryPage({
    snapshot: emptySnapshot(),
    tabs: { async getCurrent() { return { incognito: false }; } },
    downloads: { async showDefaultFolder() {} }
  });
  const jobList = page.document.getElementById("job-list");
  assert.equal(jobList.replaceCount, 1);
  await page.document.getElementById("refresh-button").dispatch("click");
  assert.equal(
    jobList.replaceCount,
    1,
    "Polling an unchanged dashboard must not rebuild its job DOM"
  );
}

// The page sends the revision it shows and keeps its cards while the queue
// is unchanged; a changed batch redraws only its own card.
async function exerciseRevisionsAndKeyedCards() {
  const job = (id, revision, bytes) => ({
    id, label: id, folder: id, status: "active", createdAt: id === "first" ? 2000 : 1000, revision,
    counts: { total: 1, active: 1, pending: 1 },
    tasks: [{ id: `${id}-file`, filename: `${id}.jpg`, status: "in_progress", bytesReceived: bytes, totalBytes: 100, downloadId: 1 }]
  });
  let current = { revision: "rev-1", snapshot: emptySnapshot({ summary: { total: 2, active: 2 }, jobs: [job("first", "a-1", 10), job("second", "b-1", 10)] }) };
  const page = await loadHistoryPage({
    snapshot: null,
    downloads: {},
    respond(message) {
      if (message.revision === current.revision) {
        return { ok: true, unchanged: true, revision: current.revision };
      }
      // Batches the page already has come as references, as from the
      // background page.
      const known = new Set(message.knownJobs || []);
      const forget = message.knownJobs && current.forget || new Set();
      return { ok: true, revision: current.revision, snapshot: { ...current.snapshot, jobs: current.snapshot.jobs.map((job) =>
        known.has(job.revision) || forget.has(job.revision) ? { id: job.id, revision: job.revision, same: true } : job) } };
    }
  });
  const list = page.document.getElementById("job-list");
  const dashboardMessages = () => page.messages.filter((message) => message.type === "GET_DOWNLOAD_DASHBOARD");
  assert.equal(dashboardMessages()[0].revision, undefined, "The first request asks for the whole snapshot");
  const [firstCard, secondCard] = list.children;
  await page.document.getElementById("refresh-button").dispatch("click");
  assert.equal(dashboardMessages().at(-1).revision, "rev-1");
  assert.equal(list.replaceCount, 1);
  assert.equal(list.children[0], firstCard, "An unchanged queue keeps every card");
  assert.equal(list.children[1], secondCard);

  current = { revision: "rev-2", snapshot: emptySnapshot({ summary: { total: 2, active: 2 }, jobs: [job("first", "a-1", 10), job("second", "b-2", 60)] }) };
  await page.document.getElementById("refresh-button").dispatch("click");
  assert.deepEqual(dashboardMessages().at(-1).knownJobs, ["a-1", "b-1"], "The page names the batches it has");
  assert.equal(list.replaceCount, 1, "The list is not rebuilt for one changed batch");
  assert.equal(list.children[0], firstCard, "An unchanged batch keeps its card");
  assert.notEqual(list.children[1], secondCard, "The changed batch is drawn again");
  assert.ok(descendants(list.children[1]).some((element) => element.textContent === "60 B / 100 B"));

  // A new batch changes the order: the list is put together again, with the
  // cards that did not change.
  current = { revision: "rev-3", snapshot: emptySnapshot({ summary: { total: 3, active: 3 },
    jobs: [{ ...job("third", "c-1", 0), createdAt: 3000 }, job("first", "a-1", 10), job("second", "b-2", 60)] }) };
  const changedSecond = list.children[1];
  await page.document.getElementById("refresh-button").dispatch("click");
  assert.equal(list.replaceCount, 2);
  assert.deepEqual(list.children.map((card) => card.dataset.focusScope), ["job:third", "job:first", "job:second"]);
  assert.equal(list.children[1], firstCard);
  assert.equal(list.children[2], changedSecond);
  assert.ok(descendants(list.children[1]).some((element) => element.textContent === "10 B / 100 B"),
    "A batch the page had is shown from its own copy");

  // A reference to a batch the page does not have asks again for everything.
  current = { revision: "rev-4", forget: new Set(["d-1"]), snapshot: emptySnapshot({ summary: { total: 1, active: 1 }, jobs: [job("fourth", "d-1", 5)] }) };
  const asked = dashboardMessages().length;
  await page.document.getElementById("refresh-button").dispatch("click");
  assert.equal(dashboardMessages().length, asked + 2);
  assert.equal(dashboardMessages().at(-1).knownJobs, undefined);
  assert.equal(dashboardMessages().at(-1).revision, undefined);
}

// A video that changes while the queue does not is still drawn again.
async function exerciseStreamChangeWithUnchangedQueue() {
  const now = Date.now();
  const running = StreamJobs.normalizeJob({
    id: "steady-queue-0001", incognito: false, title: "A lecture", state: "downloading", source: "https://video.example/watch/1",
    folder: "Website media/video.example", bytes: 1024, partsDone: 1, partsTotal: 4, createdAt: now - 1000, updatedAt: now
  });
  const streams = { jobs: [running], held: [StreamJobs.lockName(running.id)], cancelAnswer: { ok: true } };
  const page = await loadHistoryPage({
    snapshot: null, downloads: {}, streams,
    respond(message) {
      return message.revision === "steady"
        ? { ok: true, unchanged: true, revision: "steady" }
        : { ok: true, revision: "steady", snapshot: emptySnapshot() };
    }
  });
  const list = page.document.getElementById("job-list");
  const pill = () => descendants(list.children[0]).find((element) => /^status-pill/.test(element.className)).textContent;
  assert.equal(pill(), "Downloading");
  streams.jobs = [StreamJobs.normalizeJob({ ...running, state: "cancelled", finishedAt: now, updatedAt: now })];
  streams.held = [];
  await page.document.getElementById("refresh-button").dispatch("click");
  assert.equal(page.messages.filter((message) => message.type === "GET_DOWNLOAD_DASHBOARD").at(-1).revision, "steady");
  assert.equal(pill(), "Cancelled");
}

// An opened batch shows its files a page at a time.
async function exercisePagedFileLists() {
  const tasks = Array.from({ length: 450 }, (_, index) => ({
    id: `file-${index}`, filename: `photo-${index}.jpg`, status: "complete", bytesReceived: 1, totalBytes: 1, downloadId: index + 1
  }));
  const page = await loadHistoryPage({
    snapshot: emptySnapshot({ jobs: [{
      id: "large", label: "Large set", folder: "large", status: "complete", createdAt: 1000, finishedAt: 2000,
      counts: { total: 450, complete: 450, pending: 0 }, tasks
    }] }),
    downloads: {}
  });
  const list = page.document.getElementById("job-list");
  const rows = () => descendants(list).filter((element) => element.className === "task-row").length;
  const buttons = () => descendants(list).filter((element) => element.className === "show-more-button");
  assert.equal(rows(), 0);
  assert.deepEqual(buttons().map((element) => element.textContent), ["Show 200 files"]);
  await buttons()[0].dispatch("click");
  assert.equal(rows(), 200);
  assert.deepEqual(buttons().map((element) => element.textContent), ["Hide files", "Show 200 more files"]);
  await buttons()[1].dispatch("click");
  assert.equal(rows(), 400);
  assert.deepEqual(buttons().map((element) => element.textContent), ["Hide files", "Show 50 more files"]);
  await buttons()[1].dispatch("click");
  assert.equal(rows(), 450);
  assert.deepEqual(buttons().map((element) => element.textContent), ["Hide files"]);
  await buttons()[0].dispatch("click");
  assert.equal(rows(), 0);

  // Typing in the search box redraws once the typing pauses, or at once on
  // Enter.
  const search = page.document.getElementById("search-input");
  const card = list.children[0];
  search.value = "photo-44";
  await search.dispatch("input");
  assert.equal(list.children[0], card, "Each key press does not redraw the list");
  await page.runTimers(SEARCH_DELAY_MS);
  assert.equal(rows(), 11);
  search.value = "photo-449";
  await search.dispatch("input");
  await search.dispatch("change");
  assert.equal(rows(), 1);
  assert.equal(page.timers.size > 0 && Array.from(page.timers.values()).some((timer) => timer.delay === SEARCH_DELAY_MS), false,
    "Enter leaves no redraw waiting");
}

async function exerciseDownloadsApiFailures() {
  const snapshot = emptySnapshot({
    summary: { total: 1, complete: 1 },
    jobs: [{
      id: "complete-job",
      label: "Complete batch",
      folder: "images",
      status: "complete",
      createdAt: Date.now(),
      historyOnly: false,
      counts: { total: 1, complete: 1, failed: 0, cancelled: 0, pending: 0 },
      tasks: [{
        id: "complete-task",
        filename: "complete.jpg",
        status: "complete",
        downloadId: 17,
        bytesReceived: 1024,
        totalBytes: 1024,
        error: ""
      }]
    }]
  });
  const page = await loadHistoryPage({
    snapshot,
    tabs: { async getCurrent() { return { incognito: false }; } },
    downloads: {
      async show() { throw new Error("Could not reveal file"); },
      async showDefaultFolder() { throw new Error("Could not open folder"); }
    }
  });
  await page.document.getElementById("open-folder-button").dispatch("click");
  assert.equal(page.document.getElementById("error-banner").textContent, "Could not open folder");

  const showButton = descendants(page.document.getElementById("job-list"))
    .find((element) => element.tagName === "BUTTON" && element.textContent === "Show");
  assert.ok(showButton);
  await showButton.dispatch("click");
  assert.equal(page.document.getElementById("error-banner").textContent, "Could not reveal file");

  // Firefox reuses download ids after a restart: Show reveals a file only
  // while Firefox still lists the same finished file under that id.
  const shown = [];
  let listed = { id: 17, state: "complete", filename: "/Users/tester/Downloads/other-archive.zip" };
  const verifying = await loadHistoryPage({
    snapshot,
    tabs: { async getCurrent() { return { incognito: false }; } },
    downloads: {
      async search(query) { return query.id === 17 && listed ? [listed] : []; },
      async show(id) { shown.push(id); }
    }
  });
  const verifiedShow = () => descendants(verifying.document.getElementById("job-list"))
    .find((element) => element.tagName === "BUTTON" && element.textContent === "Show");
  await verifiedShow().dispatch("click");
  assert.deepEqual(shown, [], "Another file listed under a reused id is never revealed");
  assert.equal(verifying.document.getElementById("error-banner").textContent,
    "This file is no longer in Firefox’s download list.");
  listed = null;
  await verifiedShow().dispatch("click");
  assert.deepEqual(shown, []);
  listed = { id: 17, state: "complete", filename: "/Users/tester/Downloads/images/complete(1).jpg" };
  await verifiedShow().dispatch("click");
  assert.deepEqual(shown, [17], "The same file, with Firefox's conflict suffix, is revealed");

  const unsupportedPage = await loadHistoryPage({
    snapshot,
    tabs: { async getCurrent() { return { incognito: false }; } },
    downloads: {}
  });
  assert.equal(unsupportedPage.document.getElementById("open-folder-button").disabled, true);
  const unsupportedShow = descendants(unsupportedPage.document.getElementById("job-list"))
    .find((element) => element.tagName === "BUTTON" && element.textContent === "Show");
  assert.equal(unsupportedShow, undefined, "Unavailable file actions must not create disabled rows");
  assert.equal(unsupportedPage.document.getElementById("open-folder-button").hidden, true);
}

async function exerciseFileFiltersAndLiveFocus() {
  const snapshot = emptySnapshot({
    summary: { total: 3, active: 1, failed: 1, complete: 1 },
    jobs: [{
      id: "mixed-job", label: "Photos", source: "https://gallery.example/album", status: "in_progress",
      counts: { total: 3, active: 1, failed: 1, complete: 1, pending: 1 },
      tasks: [
        { id: "active", filename: "active.jpg", status: "in_progress", bytesReceived: 1 },
        { id: "failed", filename: "missing.jpg", status: "interrupted" },
        { id: "complete", filename: "saved.jpg", status: "complete" }
      ]
    }]
  });
  const page = await loadHistoryPage({ snapshot, downloads: {} });
  const list = page.document.getElementById("job-list");
  const filter = page.document.getElementById("status-filter");
  filter.value = "failed";
  await filter.dispatch("change");
  assert.deepEqual(descendants(list).filter((element) => element.className === "task-title").map((element) => element.textContent), ["missing.jpg"],
    "Failed files in active batches must be discoverable without showing unrelated files");
  const retry = descendants(list).find((element) => element.dataset.focusKey === "task:failed:retry");
  retry.focus();
  snapshot.jobs[0].tasks[0].bytesReceived = 2;
  await page.document.getElementById("refresh-button").dispatch("click");
  assert.notEqual(page.document.activeElement, retry, "The test must exercise an actual DOM rebuild");
  assert.equal(page.document.activeElement.dataset.focusKey, "task:failed:retry");
  snapshot.jobs[0].tasks[1].status = "queued";
  await page.document.activeElement.dispatch("click");
  assert.equal(page.document.activeElement, filter, "When the retried row leaves the filter, focus must reach a usable control");
  filter.value = "all";
  await filter.dispatch("change");
  const pause = descendants(list).find((element) => element.dataset.focusKey === "task:active:pause");
  pause.focus();
  snapshot.jobs[0].tasks[0].status = "paused";
  await pause.dispatch("click");
  assert.equal(page.document.activeElement.dataset.focusScope, "task:active", "A changed task action must keep focus in its own row");
  const search = page.document.getElementById("search-input");
  search.value = "SAVED.JPG";
  await search.dispatch("input");
  await page.runTimers(SEARCH_DELAY_MS);
  assert.deepEqual(descendants(list).filter((element) => element.className === "task-title").map((element) => element.textContent), ["saved.jpg"]);
  search.value = "gallery.example";
  await search.dispatch("input");
  await page.runTimers(SEARCH_DELAY_MS);
  assert.equal(descendants(list).filter((element) => element.className === "task-row").length, 3);
  search.value = "does-not-exist";
  await search.dispatch("input");
  await page.runTimers(SEARCH_DELAY_MS);
  assert.equal(list.children.length, 0);
  assert.equal(page.document.getElementById("history-empty").hidden, false);
}

async function exerciseCompactEmptyAndStatistics() {
  assert.match(historyHtml, /<body class="downloads-page">/, "Downloads owns its compact layout");
  assert.doesNotMatch(historyHtml, /stats-grid|stat-card|eyebrow|section-label/);
  assert.match(historyHtml, /<details id="statistics-panel"[^>]*hidden>/);
  assert.doesNotMatch(historyHtml, /<details id="statistics-panel"[^>]*\bopen\b/,
    "Lifetime totals must stay collapsed until requested");
  const page = await loadHistoryPage({ snapshot: emptySnapshot(), downloads: {} });
  const get = id => page.document.getElementById(id);
  assert.equal(get("history-empty-title").textContent, "No downloads yet");
  assert.equal(get("history-empty-detail").textContent, "Select files in Media to start downloading.");
  for (const id of ["queue-section", "history-tools", "statistics-panel", "pause-all-button",
    "resume-all-button", "cancel-pending-button", "retry-failed-button", "clear-completed-button",
    "clear-history-button", "clear-history-confirm", "settings-panel"]) {
    assert.equal(get(id).hidden, true, `An empty page must not show ${id}`);
  }
  const populated = await loadHistoryPage({ snapshot: emptySnapshot({ stats: {
    lifetime: { completed: 8, failed: 1, cancelled: 1, bytes: 8192 },
    today: { completed: 2, failed: 0, cancelled: 0, bytes: 2048 }
  } }), downloads: {} });
  const stats = id => populated.document.getElementById(id);
  assert.equal(stats("statistics-panel").hidden, false);
  assert.equal(stats("completed-stat").textContent, "8");
  assert.equal(stats("failed-stat").textContent, "1");
  assert.equal(stats("cancelled-stat").textContent, "1");
  assert.equal(stats("bytes-stat").textContent, "8 KiB");
  assert.equal(stats("success-stat").textContent, "80%");
  assert.equal(stats("success-detail").textContent, "100%");
  assert.equal(stats("history-empty-title").textContent, "No recent downloads",
    "Cleared detailed history must not imply the user has never downloaded anything");
}

async function exerciseUsefulBatchRowsAndIndeterminateSizes() {
  const snapshot = emptySnapshot({
    summary: { total: 4, active: 1, queued: 1, complete: 1, failed: 1 },
    jobs: [
      { id: "archived", label: "Earlier photos", folder: "Earlier", status: "complete", historyOnly: true,
        createdAt: 1700000000000, finishedAt: 1700000005000,
        counts: { total: 40, complete: 40, failed: 0, cancelled: 0, pending: 0 }, tasks: [] },
      { id: "current", label: "Summer trip", source: "https://photos.example/trips/2026?token=private",
        folder: "Summer", status: "active", createdAt: 1700000010000, historyOnly: false,
        counts: { total: 4, complete: 1, active: 1, queued: 1, failed: 1, cancelled: 0, pending: 2 },
        tasks: [
          { id: "saved", filename: "/home/me/Downloads/Summer/photo.jpg", status: "complete", bytesReceived: 2048, totalBytes: 2048 },
          { id: "loading", filename: "loading.jpg", status: "in_progress", bytesReceived: 1024, totalBytes: 0 },
          { id: "waiting", filename: "waiting.jpg", status: "queued", bytesReceived: 0, totalBytes: 0 },
          { id: "broken", filename: "broken.jpg", status: "interrupted", error: "Server returned 404", bytesReceived: 0, totalBytes: 0 },
          { id: "expired", filename: "expired.jpg", status: "interrupted", error: "SERVER_FORBIDDEN", bytesReceived: 0, totalBytes: 0 }
        ] }
    ]
  });
  const page = await loadHistoryPage({ snapshot, downloads: {} });
  const get = id => page.document.getElementById(id);
  const rows = get("job-list").children;
  assert.equal(rows[0].dataset.focusScope, "job:current", "Active batches take priority over recorded history");
  const current = descendants(rows[0]);
  const source = current.find(element => element.className === "job-source");
  assert.equal(source.textContent, "photos.example/trips/2026");
  assert.equal(source.href, snapshot.jobs[1].source);
  assert.equal(source.rel, "noopener noreferrer");
  assert.equal(current.find(element => element.className === "job-folder").textContent, "Downloads/Summer");
  assert.equal(current.find(element => element.className === "job-count").textContent, "1 / 4 complete · 1 failed");
  assert.equal(current.find(element => element.className === "job-size").textContent, "3 KiB received",
    "A batch with unknown file sizes must not invent a total-byte denominator");
  const timestamp = current.find(element => element.className === "job-time");
  assert.match(timestamp.textContent, /^Added /);
  assert.equal(timestamp.dateTime, new Date(snapshot.jobs[1].createdAt).toISOString());
  assert.equal(get("queue-section").hidden, false);
  assert.equal(get("queue-description").textContent, "1 downloading · 1 queued");
  assert.equal(get("queue-progress").max, 4, "Queue progress excludes already archived batches");
  assert.equal(get("queue-progress").value, 2, "Finished progress includes the failed file without calling it completed");
  const files = current.filter(element => element.className === "task-row");
  assert.equal(descendants(files[0]).find(element => element.className === "task-title").textContent, "photo.jpg");
  assert.equal(descendants(files[0]).find(element => element.className === "task-size").textContent, "2 KiB");
  const unknownProgress = descendants(files[1]).find(element => element.className === "task-progress");
  assert.equal(unknownProgress.valueWrites, 0, "Unknown byte totals keep native progress indeterminate");
  const unknownSize = descendants(files[2]).find(element => element.className === "task-size");
  assert.equal(unknownSize.textContent, "—");
  assert.equal(unknownSize.title, "Size unknown");
  assert.equal(descendants(files[3]).find(element => element.className === "task-meta").textContent, "Server returned 404");
  const expiredMeta = descendants(files[4]).find(element => element.className === "task-meta");
  assert.match(expiredMeta.textContent, /refused this file.*rescan the page, then retry/,
    "Firefox interruption codes are explained with a next step");
  assert.equal(expiredMeta.title, "SERVER_FORBIDDEN", "The raw Firefox code stays available");
  const retry = descendants(files[4]).find(element => element.tagName === "BUTTON" && element.textContent === "Retry");
  assert.equal(retry["aria-label"], "Retry expired.jpg", "Repeated row actions name their file after the visible label");
  const pause = descendants(rows[0]).find(element => element.tagName === "BUTTON" && element.textContent === "Pause" &&
    element.className === "quiet-button");
  assert.equal(pause["aria-label"], "Pause Summer trip");
  assert.equal(descendants(rows[1]).some(element => element.tagName === "BUTTON"), false,
    "A cleared batch summary must not offer file or queue actions");
  assert.equal(descendants(rows[1]).some(element => element.className === "job-size"), false,
    "Archived summaries without byte data must not display fabricated zero sizes");
  source.focus();
  snapshot.jobs[1].tasks[1].bytesReceived += 1;
  await get("refresh-button").dispatch("click");
  assert.equal(page.document.activeElement.dataset.focusKey, "job:current:source",
    "Polling preserves focus on the recreated source link");
  snapshot.jobs[1].source = "javascript:alert(1)";
  await get("refresh-button").dispatch("click");
  const unsafeSource = descendants(get("job-list")).find(element => element.className === "job-source");
  assert.equal(unsafeSource.tagName, "SPAN", "Only HTTP(S) source pages may become navigation links");
}

async function exerciseConditionalActionsAndFilterRecovery() {
  const snapshot = emptySnapshot({
    summary: { total: 1, active: 1 },
    jobs: [{ id: "one", label: "Photo", status: "active", counts: { total: 1, active: 1, pending: 1 },
      tasks: [{ id: "file", filename: "photo.jpg", status: "in_progress", totalBytes: 4096, bytesReceived: 1024 }] }]
  });
  const page = await loadHistoryPage({ snapshot, downloads: {} });
  const get = id => page.document.getElementById(id);
  assert.equal(get("history-search").hidden, true, "A single-file queue does not need a search field");
  assert.equal(get("history-status").hidden, true, "A single-status queue does not need a status selector");
  const pause = get("pause-all-button");
  pause.focus();
  snapshot.summary.active = 0;
  snapshot.summary.paused = 1;
  Object.assign(snapshot.jobs[0].counts, { active: 0, paused: 1 });
  snapshot.jobs[0].tasks[0].status = "paused";
  await pause.dispatch("click");
  assert.equal(pause.hidden, true);
  assert.equal(page.document.activeElement, get("resume-all-button"),
    "Pausing the queue transfers keyboard focus to its newly relevant Resume action");
  Object.assign(snapshot.summary, { paused: 0, complete: 1 });
  Object.assign(snapshot.jobs[0].counts, { paused: 0, pending: 0, complete: 1 });
  snapshot.jobs[0].status = "complete";
  snapshot.jobs[0].tasks[0].status = "complete";
  await get("refresh-button").dispatch("click");
  assert.equal(get("queue-section").hidden, true);
  const clear = get("clear-completed-button");
  clear.focus();
  snapshot.jobs[0].historyOnly = true;
  snapshot.jobs[0].tasks = [];
  await clear.dispatch("click");
  assert.equal(clear.hidden, true);
  assert.equal(page.document.activeElement, get("refresh-button"),
    "Clearing the last detailed batch restores focus to an available control");
  const search = get("search-input");
  search.value = "missing";
  await search.dispatch("input");
  await page.runTimers(SEARCH_DELAY_MS);
  assert.equal(get("history-empty-title").textContent, "No matching downloads");
  assert.equal(get("reset-filters-button").hidden, false);
  await get("reset-filters-button").dispatch("click");
  assert.equal(search.value, "");
  assert.equal(get("status-filter").value, "all");
  assert.equal(get("history-empty").hidden, true);
  assert.equal(page.document.activeElement, get("refresh-button"));
}

async function exerciseAutomaticRetryRows() {
  const soon = Date.now() + 12000;
  const snapshot = emptySnapshot({
    summary: { total: 7, active: 2, queued: 3, retrying: 2, failed: 1, complete: 1 },
    jobs: [
      { id: "retries", label: "Trip", status: "active", createdAt: 1700000010000,
        counts: { total: 6, active: 2, queued: 2, retrying: 1, failed: 1, complete: 0, pending: 4 },
        tasks: [
          { id: "waiting", filename: "waiting.jpg", status: "queued", error: "NETWORK_FAILED", autoRetries: 1, retryAt: soon },
          { id: "due", filename: "due.jpg", status: "queued", error: "NETWORK_FAILED", autoRetries: 1, retryAt: 0 },
          { id: "again", filename: "again.jpg", status: "in_progress", error: "", autoRetries: 2, retryAt: 0 },
          { id: "gave-up", filename: "gave-up.jpg", status: "interrupted", error: "NETWORK_FAILED", autoRetries: 2, retryAt: 0 },
          { id: "plain", filename: "plain.jpg", status: "in_progress", error: "", autoRetries: 0, retryAt: 0 },
          { id: "once", filename: "once.jpg", status: "interrupted", error: "SERVER_FAILED", autoRetries: 1, retryAt: 0 }
        ] },
      { id: "only-waiting", label: "Almost done", status: "queued", createdAt: 1700000000000,
        counts: { total: 2, complete: 1, queued: 1, retrying: 1, pending: 1 },
        tasks: [
          { id: "saved", filename: "saved.jpg", status: "complete", bytesReceived: 10, totalBytes: 10 },
          { id: "last", filename: "last.jpg", status: "queued", error: "CRASH", autoRetries: 2, retryAt: soon + 18000 }
        ] }
    ]
  });
  snapshot.autoRetryLimit = 2;
  const page = await loadHistoryPage({ snapshot, downloads: {} });
  const get = id => page.document.getElementById(id);
  const list = get("job-list");
  const rows = descendants(list).filter(element => element.className === "task-row");
  const row = id => rows.find(element => element.dataset.focusScope === `task:${id}`);
  const part = (id, className) => descendants(row(id)).find(element => element.className === className);
  const buttons = id => descendants(row(id)).filter(element => element.tagName === "BUTTON").map(element => element.textContent);

  assert.equal(part("waiting", "status-pill retrying").textContent, "Retrying",
    "A file that waits for its automatic retry must not look like a failure");
  assert.match(part("waiting", "task-meta retry-meta").textContent,
    /^Retry 1 of 2 in 1[12] s · The network connection failed\.$/);
  assert.equal(part("waiting", "task-meta retry-meta").title, "NETWORK_FAILED");
  assert.equal(part("waiting", "task-meta"), undefined, "The red failure line is reserved for real failures");
  assert.deepEqual(buttons("waiting"), ["Pause", "Cancel", "Retry now"]);
  assert.equal(descendants(row("waiting")).find(element => element.textContent === "Retry now")["aria-label"], "Retry now waiting.jpg");

  assert.equal(part("due", "status-pill queued").textContent, "Queued");
  assert.equal(part("due", "task-meta retry-meta").textContent, "Retry 1 of 2");
  assert.deepEqual(buttons("due"), ["Pause", "Cancel"]);
  assert.equal(part("again", "task-meta retry-meta").textContent, "Retry 2 of 2");
  assert.equal(part("plain", "task-meta retry-meta"), undefined);

  assert.equal(part("gave-up", "status-pill interrupted").textContent, "Failed");
  assert.equal(part("gave-up", "task-meta").textContent,
    "The network connection failed. Check your connection, then retry. Retried automatically 2 times.");
  assert.match(part("once", "task-meta").textContent, / Retried automatically once\.$/);
  assert.deepEqual(buttons("gave-up"), ["Retry"]);

  const cards = descendants(list).filter(element => element.className === "job-card");
  const card = id => descendants(cards.find(element => element.dataset.focusScope === `job:${id}`));
  assert.equal(card("retries").find(element => element.className === "job-count").textContent,
    "0 / 6 complete · 1 failed · 1 waiting to retry");
  assert.equal(card("retries").find(element => element.className === "status-pill active").textContent, "Active");
  assert.equal(card("only-waiting").find(element => element.className === "status-pill retrying").textContent, "Retrying",
    "A batch that only waits for retries says so");
  assert.match(card("only-waiting").find(element => element.className === "task-meta retry-meta").textContent,
    /^Retry 2 of 2 in (?:29|30) s · Firefox stopped during the download\.$/);
  assert.equal(get("queue-description").textContent, "2 downloading · 1 queued · 2 waiting to retry");
  assert.equal(get("queue-section").hidden, false);

  // The countdown follows the clock, so an unchanged snapshot is redrawn
  // once its seconds change; only the cards with a countdown are.
  const drawn = list.replaceCount;
  const cardsBefore = list.children.slice();
  page.advanceClock(1000);
  await get("refresh-button").dispatch("click");
  assert.equal(list.replaceCount, drawn, "The list keeps its other cards");
  assert.ok(list.children.every((card, index) => card !== cardsBefore[index]),
    "A visible retry countdown must keep counting");

  const retryNow = descendants(list).find(element => element.dataset.focusKey === "task:waiting:retry");
  await retryNow.dispatch("click");
  const action = page.messages.find(message => message.type === "DOWNLOAD_QUEUE_ACTION");
  assert.deepEqual(action, { type: "DOWNLOAD_QUEUE_ACTION", action: "retry", targetType: "task", id: "waiting", incognito: false });

  // Once nothing waits, an unchanged snapshot is left alone again.
  snapshot.jobs.forEach(job => job.tasks.forEach(task => { task.retryAt = 0; }));
  await get("refresh-button").dispatch("click");
  const settled = list.replaceCount;
  const settledCards = list.children.slice();
  await get("refresh-button").dispatch("click");
  assert.equal(list.replaceCount, settled);
  assert.ok(list.children.every((card, index) => card === settledCards[index]));
}

async function exerciseDownloadSettingsPanel() {
  assert.match(historyHtml, /<section id="settings-panel"[^>]*\bhidden>/, "Settings stay out of the way until requested");
  assert.match(historyHtml, /<button id="settings-button"[^>]*aria-label="Download settings"[^>]*aria-expanded="false"[^>]*aria-controls="settings-panel"/);
  assert.deepEqual(
    Array.from(historyHtml.matchAll(/<option value="([^"]+)">([^<]+)<\/option>/g), match => `${match[1]}=${match[2]}`)
      .filter(option => !/^(?:all|active|complete|failed|cancelled)=/.test(option)),
    ["1=1", "2=2", "3=3", "4=4", "5=5", "6=6",
      "uniquify=Keep both (add a number)", "overwrite=Replace the existing file"]
  );
  for (const id of ["concurrency-select", "conflict-select", "auto-retry-checkbox", "notify-checkbox"]) {
    assert.match(historyHtml, new RegExp(`id="${id}"[^>]*\\bdisabled>`), `${id} waits for the stored value`);
  }
  assert.match(historyHtml, /also apply to private windows/);

  const page = await loadHistoryPage({
    snapshot: emptySnapshot(),
    downloads: {},
    notifications: { async create() {} },
    settings: { concurrency: 4, autoRetry: false, conflictAction: "overwrite" }
  });
  const get = id => page.document.getElementById(id);
  const settingsMessages = () => page.messages.filter(message => message.type === "DOWNLOAD_SETTINGS");
  assert.equal(page.messages[0].type, "GET_DOWNLOAD_DASHBOARD");
  assert.deepEqual(settingsMessages(), [], "Settings are read when the panel opens, not on every page load");
  assert.equal(get("settings-panel").hidden, true);
  assert.equal(get("concurrency-select").disabled, true);

  await get("settings-button").dispatch("click");
  await Promise.resolve();
  assert.equal(get("settings-panel").hidden, false);
  assert.equal(get("settings-button")["aria-expanded"], "true");
  assert.deepEqual(settingsMessages(), [{ type: "DOWNLOAD_SETTINGS", action: "get" }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(get("concurrency-select").value, "4");
  assert.equal(get("conflict-select").value, "overwrite");
  assert.equal(get("auto-retry-checkbox").checked, false);
  assert.equal(get("notify-checkbox").checked, true);
  for (const id of ["concurrency-select", "conflict-select", "auto-retry-checkbox", "notify-checkbox"]) {
    assert.equal(get(id).disabled, false, `${id} becomes usable once the stored value is shown`);
  }

  get("concurrency-select").value = "6";
  await get("concurrency-select").dispatch("change");
  get("conflict-select").value = "uniquify";
  await get("conflict-select").dispatch("change");
  get("auto-retry-checkbox").checked = true;
  await get("auto-retry-checkbox").dispatch("change");
  get("notify-checkbox").checked = false;
  await get("notify-checkbox").dispatch("change");
  assert.deepEqual(settingsMessages().slice(1), [
    { type: "DOWNLOAD_SETTINGS", action: "set", settings: { concurrency: 6 } },
    { type: "DOWNLOAD_SETTINGS", action: "set", settings: { conflictAction: "uniquify" } },
    { type: "DOWNLOAD_SETTINGS", action: "set", settings: { autoRetry: true } },
    { type: "DOWNLOAD_SETTINGS", action: "set", settings: { notifyOnComplete: false } }
  ], "Each control saves only its own, typed value");
  assert.deepEqual(page.storedSettings,
    { concurrency: 6, autoRetry: true, conflictAction: "uniquify", notifyOnComplete: false });
  assert.equal(get("settings-status").textContent, "Saved.");
  assert.ok(settingsMessages().every(message => !("incognito" in message)),
    "The preferences are shared by normal and private windows");

  // A rejected change is reported and the control shows the stored value again.
  page.settingsFailures.push("Simultaneous downloads must be a whole number from 1 to 6.");
  get("concurrency-select").value = "2";
  await get("concurrency-select").dispatch("change");
  assert.equal(get("settings-status").textContent,
    "Not saved: Simultaneous downloads must be a whole number from 1 to 6.");
  assert.equal(get("concurrency-select").value, "6");
  assert.equal(get("error-banner").hidden, true, "A settings problem stays inside the settings panel");

  await get("settings-button").dispatch("click");
  assert.equal(get("settings-panel").hidden, true);
  assert.equal(get("settings-button")["aria-expanded"], "false");
  assert.equal(settingsMessages().length, 6, "Closing the panel sends nothing");

  // Settings that cannot be read leave the controls disabled.
  const broken = await loadHistoryPage({ snapshot: emptySnapshot(), downloads: {} });
  broken.settingsFailures.push("Storage is unavailable.");
  await broken.document.getElementById("settings-button").dispatch("click");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(broken.document.getElementById("settings-status").textContent, "Settings unavailable: Storage is unavailable.");
  assert.equal(broken.document.getElementById("concurrency-select").disabled, true);
  // Reopening tries again; without the notifications API that choice is off.
  await broken.document.getElementById("settings-button").dispatch("click");
  await broken.document.getElementById("settings-button").dispatch("click");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(broken.document.getElementById("settings-status").textContent, "");
  assert.equal(broken.document.getElementById("concurrency-select").disabled, false);
  assert.equal(broken.document.getElementById("concurrency-select").value, "3");
  assert.equal(broken.document.getElementById("notify-checkbox").disabled, true);
  assert.match(broken.document.getElementById("notify-checkbox").title, /not available/);
}

async function exerciseClearHistoryConfirmation() {
  assert.doesNotMatch(historySource, /\bconfirm\s*\(/, "The confirmation is inline, not a browser dialog");
  const clearTag = openingTag("clear-history-button");
  assert.match(clearTag, /title="[^"]*Downloaded files[^"]*"/);
  assert.match(clearTag, /title="[^"]*waiting to retry[^"]*"/);
  assert.match(clearTag, /title="[^"]*already downloaded[^"]*"/);
  assert.ok(historyHtml.indexOf('id="clear-completed-button"') < historyHtml.indexOf('id="clear-history-button"'));

  const activeJob = { id: "active", label: "Running", status: "active", createdAt: 1700000020000,
    counts: { total: 2, active: 1, queued: 1, retrying: 1, pending: 2 },
    tasks: [
      { id: "running", filename: "running.jpg", status: "in_progress" },
      { id: "waiting", filename: "waiting.jpg", status: "queued", autoRetries: 1, retryAt: Date.now() + 9000, error: "NETWORK_FAILED" }
    ] };
  const finishedJob = { id: "finished", label: "Finished", status: "interrupted", createdAt: 1700000010000,
    counts: { total: 2, complete: 1, failed: 1, pending: 0 },
    tasks: [
      { id: "ok", filename: "ok.jpg", status: "complete" },
      { id: "bad", filename: "bad.jpg", status: "interrupted", error: "FILE_FAILED" }
    ] };

  const onlyActive = await loadHistoryPage({
    snapshot: emptySnapshot({ summary: { total: 2, active: 1, queued: 1, retrying: 1 }, jobs: [activeJob] }),
    downloads: {}
  });
  assert.equal(onlyActive.document.getElementById("clear-history-button").hidden, true,
    "Pending work alone is not history that can be cleared");

  const snapshot = emptySnapshot({
    summary: { total: 4, active: 1, queued: 1, retrying: 1, complete: 1, failed: 1 },
    jobs: [activeJob, finishedJob]
  });
  const page = await loadHistoryPage({
    snapshot,
    tabs: { async getCurrent() { return { incognito: true }; } },
    downloads: {}
  });
  const get = id => page.document.getElementById(id);
  const actions = () => page.messages.filter(message => message.type === "DOWNLOAD_QUEUE_ACTION");
  assert.equal(get("history-tools").hidden, false);
  assert.equal(get("clear-history-button").hidden, false);
  assert.equal(get("clear-history-button").disabled, false);
  assert.equal(get("clear-history-confirm").hidden, true);

  get("clear-history-button").focus();
  await get("clear-history-button").dispatch("click");
  assert.deepEqual(actions(), [], "The first click only asks");
  assert.equal(get("clear-history-button").hidden, true);
  assert.equal(get("clear-history-confirm").hidden, false);
  assert.equal(page.document.activeElement, get("clear-history-cancel-button"),
    "Focus lands on the safe choice");

  // A poll while the question is open keeps it open.
  await get("refresh-button").dispatch("click");
  assert.equal(get("clear-history-confirm").hidden, false);

  await get("clear-history-cancel-button").dispatch("click");
  assert.deepEqual(actions(), []);
  assert.equal(get("clear-history-confirm").hidden, true);
  assert.equal(get("clear-history-button").hidden, false);
  assert.equal(page.document.activeElement, get("clear-history-button"));

  await get("clear-history-button").dispatch("click");
  await get("clear-history-confirm").dispatch("keydown", { key: "Enter" });
  assert.equal(get("clear-history-confirm").hidden, false);
  await get("clear-history-confirm").dispatch("keydown", { key: "Escape" });
  assert.equal(get("clear-history-confirm").hidden, true, "Escape answers the question with no");
  assert.deepEqual(actions(), []);

  await get("clear-history-button").dispatch("click");
  snapshot.jobs = [activeJob];
  Object.assign(snapshot.summary, { total: 2, complete: 0, failed: 0 });
  await get("clear-history-confirm-button").dispatch("click");
  assert.deepEqual(actions(), [{
    type: "DOWNLOAD_QUEUE_ACTION",
    action: "clear_history",
    targetType: "all",
    id: "",
    incognito: true
  }], "A private page clears only the private queue's history");
  assert.equal(get("clear-history-confirm").hidden, true);
  assert.equal(get("clear-history-button").hidden, true, "Nothing is left to clear");
  assert.equal(page.document.activeElement, get("refresh-button"),
    "Focus moves to a control that still exists");
  assert.equal(descendants(get("job-list")).filter(element => element.className === "job-card").length, 1);

  // A history-only summary is clearable, and the question closes by itself
  // when another view already cleared it.
  const summaryOnly = emptySnapshot({ jobs: [{ id: "old", label: "Old", status: "complete", historyOnly: true,
    counts: { total: 3, complete: 3, pending: 0 }, tasks: [] }] });
  const summaryPage = await loadHistoryPage({ snapshot: summaryOnly, downloads: {} });
  const summaryGet = id => summaryPage.document.getElementById(id);
  assert.equal(summaryGet("clear-history-button").hidden, false);
  assert.equal(summaryGet("clear-completed-button").hidden, true);
  await summaryGet("clear-history-button").dispatch("click");
  summaryOnly.jobs = [];
  await summaryGet("refresh-button").dispatch("click");
  assert.equal(summaryGet("clear-history-confirm").hidden, true);
  assert.equal(summaryGet("clear-history-button").hidden, true);
  assert.equal(summaryGet("history-tools").hidden, true);
}

// The Ukrainian text comes from the shipped dictionary.
function ukrainianDictionary() {
  for (const file of ["../extension/locales/uk.js"]) {
    const resolved = path.resolve(__dirname, file);
    if (fs.existsSync(resolved)) {
      return require(resolved);
    }
  }
  return null;
}

async function exerciseUkrainianText() {
  const dictionary = ukrainianDictionary();
  if (!dictionary) {
    return;
  }
  const i18n = I18n.create({ language: "uk", locales: { uk: dictionary } });
  assert.equal(i18n.locale, "uk");
  const failedTask = (id, autoRetries) =>
    ({ id, filename: `${id}.jpg`, status: "interrupted", error: "NETWORK_FAILED", autoRetries, retryAt: 0 });
  const snapshot = emptySnapshot({
    summary: { total: 5, active: 1, queued: 3, retrying: 2, failed: 3 },
    jobs: [{ id: "trip", label: "Trip", folder: "Summer", status: "active", createdAt: 1700000010000,
      counts: { total: 7, complete: 0, active: 1, queued: 3, retrying: 2, failed: 3, pending: 4 },
      tasks: [
        failedTask("once", 1),
        failedTask("twice", 2),
        failedTask("five", 5),
        { id: "waiting", filename: "waiting.jpg", status: "queued", error: "CRASH", autoRetries: 1, retryAt: Date.now() + 12000 },
        { id: "loading", filename: "loading.jpg", status: "in_progress", bytesReceived: 2048, totalBytes: 0 }
      ] }]
  });
  snapshot.autoRetryLimit = 5;
  const page = await loadHistoryPage({ snapshot, downloads: {}, i18n });
  const get = id => page.document.getElementById(id);
  const rows = descendants(get("job-list")).filter(element => element.className === "task-row");
  const row = id => descendants(rows.find(element => element.dataset.focusScope === `task:${id}`));
  const part = (id, className) => row(id).find(element => element.className === className);

  assert.equal(part("once", "task-meta").textContent,
    "Збій з’єднання з мережею. Перевірте підключення й повторіть спробу. Автоматично повторено 1 раз.");
  assert.match(part("twice", "task-meta").textContent, / Автоматично повторено 2 рази\.$/);
  assert.match(part("five", "task-meta").textContent, / Автоматично повторено 5 разів\.$/);
  assert.equal(part("once", "task-meta").title, "NETWORK_FAILED", "The raw Firefox code is not translated");
  assert.equal(part("once", "status-pill interrupted").textContent, "Не вдалося");
  const retry = row("once").find(element => element.tagName === "BUTTON");
  assert.equal(retry.textContent, "Повторити");
  assert.equal(retry["aria-label"], "Повторити once.jpg");
  assert.match(part("waiting", "task-meta retry-meta").textContent,
    /^Повторна спроба 1 з 5 через 1[12] с · Firefox припинив роботу під час завантаження\.$/);
  assert.equal(part("waiting", "status-pill retrying").textContent, "Повторна спроба");
  assert.equal(part("loading", "task-size").textContent, "Отримано 2 КіБ");

  const card = descendants(get("job-list"));
  assert.equal(card.find(element => element.className === "job-count").textContent,
    "0 / 7 завершено · 3 не вдалося · 2 очікують повторної спроби");
  assert.equal(card.find(element => element.className === "job-folder").textContent, "Завантаження/Summer");
  assert.match(card.find(element => element.className === "job-time").textContent, /^Додано /);
  assert.equal(card.find(element => element.className === "job-title").textContent, "Trip", "Page titles are user content");
  assert.equal(get("queue-description").textContent, "1 завантажується · 1 у черзі · 2 очікують повторної спроби");

  // Text that the background wrote in English is translated where it is shown.
  page.settingsFailures.push("Simultaneous downloads must be a whole number from 1 to 6.");
  await get("settings-button").dispatch("click");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(get("settings-status").textContent,
    "Налаштування недоступні: Кількість одночасних завантажень має бути цілим числом від 1 до 6.");

  const empty = await loadHistoryPage({ snapshot: emptySnapshot(), downloads: {}, i18n });
  assert.equal(empty.document.getElementById("history-empty-title").textContent, "Завантажень ще немає");
}

async function exerciseCollapsedFinishedBatches() {
  const task = (index, status) => ({
    id: `file-${index}`, filename: `set/photo-${index}.jpg`, status, bytesReceived: 1000, totalBytes: 1000, downloadId: index
  });
  const finished = {
    id: "done", label: "Finished set", folder: "set", source: "https://gallery.example/set", status: "complete", createdAt: 1000, finishedAt: 2000,
    counts: { total: 5, complete: 5, failed: 0, cancelled: 0, pending: 0, active: 0, queued: 0, paused: 0 },
    tasks: [1, 2, 3, 4, 5].map((index) => task(index, "complete"))
  };
  const small = {
    id: "small", label: "Small set", folder: "small", status: "complete", createdAt: 900, finishedAt: 950,
    counts: { total: 3, complete: 3, failed: 0, cancelled: 0, pending: 0, active: 0, queued: 0, paused: 0 },
    tasks: [6, 7, 8].map((index) => task(index, "complete"))
  };
  const partial = {
    id: "partial", label: "Partial set", folder: "partial", status: "partial", createdAt: 800, finishedAt: 850,
    counts: { total: 5, complete: 4, failed: 1, cancelled: 0, pending: 0, active: 0, queued: 0, paused: 0 },
    tasks: [9, 10, 11, 12].map((index) => task(index, "complete")).concat(task(13, "failed"))
  };
  const page = await loadHistoryPage({
    snapshot: emptySnapshot({ jobs: [finished, small, partial] }),
    downloads: { show: async () => undefined }
  });
  const list = page.document.getElementById("job-list");
  const rowsOf = (card) => descendants(card).filter((element) => element.className === "task-row").length;
  const moreOf = (card) => descendants(card).find((element) => element.className === "show-more-button");
  assert.deepEqual(list.children.map(rowsOf), [0, 3, 5],
    "Only a large batch whose files all arrived is folded into its summary");
  assert.equal(moreOf(list.children[0]).textContent, "Show 5 files");
  assert.equal(moreOf(list.children[0])["aria-expanded"], "false");
  assert.equal(moreOf(list.children[1]), undefined);
  await moreOf(list.children[0]).dispatch("click");
  assert.equal(rowsOf(list.children[0]), 5);
  assert.equal(moreOf(list.children[0]).textContent, "Hide files");
  await moreOf(list.children[0]).dispatch("click");
  assert.equal(rowsOf(list.children[0]), 0);

  // A search or a status filter shows what it found instead of the summary.
  const search = page.document.getElementById("search-input");
  search.value = "photo-2";
  await search.dispatch("input");
  await page.runTimers(SEARCH_DELAY_MS);
  assert.deepEqual(descendants(list).filter((element) => element.className === "task-title").map((element) => element.textContent), ["photo-2.jpg"]);
}

async function exerciseStreamingDownloads() {
  const now = Date.now();
  const base = {
    incognito: false, title: "A lecture", filename: "", quality: "1080p · 6.1 Mbit/s",
    source: "https://video.example/watch/42", folder: "Website media/video.example", error: "",
    bytes: 0, partsDone: 0, partsTotal: 0, seconds: 0, durationSeconds: 0, finishedAt: 0, tabId: null, downloadId: null
  };
  const running = StreamJobs.normalizeJob({
    ...base, id: "running-job-0001", state: "downloading", bytes: 28416409, partsDone: 9, partsTotal: 24,
    seconds: 36, durationSeconds: 96, createdAt: now - 5000, updatedAt: now, tabId: 77
  });
  // Started from the media manager: the background page downloads it.
  const background = StreamJobs.normalizeJob({
    ...base, id: "background-job-0001", title: "A talk", state: "downloading", bytes: 1048576, partsDone: 1, partsTotal: 10,
    waiting: true, createdAt: now - 60000, updatedAt: now
  });
  const saved = StreamJobs.normalizeJob({
    ...base, id: "saved-job-0001", state: "complete", filename: "A lecture 720p.mp4", bytes: 5242880,
    durationSeconds: 96, createdAt: 1500, updatedAt: 1800, finishedAt: 1800, downloadId: 31
  });
  const lost = StreamJobs.normalizeJob({
    ...base, id: "lost-job-0001", state: "downloading", partsDone: 2, partsTotal: 24, createdAt: 1200, updatedAt: 1300, tabId: 78
  });
  const privateJob = StreamJobs.normalizeJob({ ...base, id: "private-job-0001", incognito: true, state: "complete", createdAt: 1, updatedAt: 2 });
  const streams = {
    jobs: [running, background, saved, lost, privateJob],
    held: [StreamJobs.lockName(running.id), StreamJobs.lockName(background.id)],
    cancelAnswer: { ok: true }
  };
  const batch = {
    id: "older", label: "Older batch", folder: "old", status: "complete", createdAt: 1000, finishedAt: 1100,
    counts: { total: 1, complete: 1, failed: 0, cancelled: 0, pending: 0, active: 0, queued: 0, paused: 0 },
    tasks: [{ id: "one", filename: "old/one.jpg", status: "complete", bytesReceived: 10, totalBytes: 10 }]
  };
  const newer = { ...batch, id: "newer", label: "Newer batch", createdAt: 3000, finishedAt: 3100, tasks: [{ ...batch.tasks[0], id: "two" }] };
  const shown = [];
  const updated = [];
  const page = await loadHistoryPage({
    snapshot: emptySnapshot({ jobs: [newer, batch] }),
    streams,
    downloads: { show: async (id) => shown.push(id) },
    tabs: {
      async getCurrent() { return { incognito: false }; },
      async update(id, properties) { updated.push([id, properties]); return { windowId: 4 }; }
    },
    windows: { async update(id, properties) { updated.push(["window", id, properties]); } }
  });
  const list = page.document.getElementById("job-list");
  const titles = () => list.children.map((card) => descendants(card).find((element) => element.className === "job-title").textContent);
  assert.deepEqual(titles(), ["A lecture", "A talk", "Newer batch", "A lecture 720p.mp4", "A lecture", "Older batch"],
    "Running videos lead; finished ones sit among the batches by time; a private job is not shown");
  const text = (card, className) => descendants(card).filter((element) => element.className === className).map((element) => element.textContent);
  const [runningCard, backgroundCard, , savedCard, lostCard] = list.children;
  assert.deepEqual(text(runningCard, "job-kind"), ["Streaming video"]);
  assert.deepEqual(text(runningCard, "status-pill in_progress"), ["Downloading"]);
  assert.deepEqual(text(runningCard, "job-count"), ["37%"], "Progress is a share of the video, not a number of parts");
  assert.deepEqual(text(runningCard, "job-left"), ["0:08 left"]);
  assert.deepEqual(text(backgroundCard, "job-left"), ["Waiting for the network…"]);
  assert.deepEqual(text(runningCard, "job-duration"), ["0:36 / 1:36"]);
  assert.deepEqual(text(runningCard, "job-size"), ["27.1 MiB received"]);
  assert.deepEqual(text(runningCard, "history-note"), ["Keep the Streaming video tab open until the video is saved."]);
  const progress = descendants(runningCard).find((element) => element.className === "job-progress");
  assert.equal(progress.max, 24);
  assert.equal(progress.value, 9);
  const button = (card, key) => descendants(card).find((element) => String(element.dataset.focusKey || "").endsWith(`:${key}`));
  assert.equal(button(runningCard, "open").textContent, "Open tab");
  assert.equal(button(runningCard, "cancel").textContent, "Cancel");
  assert.equal(button(runningCard, "show"), undefined);
  assert.deepEqual(text(backgroundCard, "history-note"), ["Downloading in the background. You can close this page."]);
  assert.equal(button(backgroundCard, "open"), undefined, "A background download has no tab to open");
  assert.equal(button(backgroundCard, "cancel").textContent, "Cancel");

  assert.deepEqual(text(savedCard, "status-pill complete"), ["Complete"]);
  assert.deepEqual(text(savedCard, "job-size"), ["5 MiB"]);
  assert.equal(button(savedCard, "cancel"), undefined);
  await button(savedCard, "show").dispatch("click");
  assert.deepEqual(shown, [31]);

  // Its tab is gone: shown as failed, and the background is told to close it.
  assert.deepEqual(text(lostCard, "status-pill failed"), ["Failed"]);
  assert.deepEqual(text(lostCard, "history-note"), [StreamJobs.CLOSED_TAB_ERROR]);
  assert.equal(button(lostCard, "cancel"), undefined);
  assert.deepEqual(page.messages.filter((message) => message.action === "interrupt"), [
    { type: StreamJobs.MESSAGE, action: "interrupt", id: lost.id }
  ]);

  await button(runningCard, "open").dispatch("click");
  // Copied out of the page's realm so deep comparison works.
  assert.deepEqual(JSON.parse(JSON.stringify(updated)), [[77, { active: true }], ["window", 4, { focused: true }]]);
  await button(list.children[0], "cancel").dispatch("click");
  assert.deepEqual(page.messages.filter((message) => message.type === StreamJobs.CANCEL_MESSAGE), [
    { type: StreamJobs.CANCEL_MESSAGE, id: running.id }
  ]);
  // No Streaming video tab answers: the job is closed instead.
  streams.cancelAnswer = undefined;
  await button(list.children[0], "cancel").dispatch("click");
  assert.equal(page.messages.filter((message) => message.action === "interrupt" && message.id === running.id).length, 1);

  // Filters and search cover videos too.
  const filter = page.document.getElementById("status-filter");
  filter.value = "active";
  await filter.dispatch("change");
  assert.deepEqual(titles(), ["A lecture", "A talk"]);
  filter.value = "all";
  const search = page.document.getElementById("search-input");
  search.value = "720P";
  await search.dispatch("input");
  await page.runTimers(SEARCH_DELAY_MS);
  assert.deepEqual(titles(), ["A lecture 720p.mp4"]);
  search.value = "";
  await search.dispatch("input");
  await page.runTimers(SEARCH_DELAY_MS);

  // Clear history removes finished videos as well as finished batches.
  await page.document.getElementById("clear-history-button").dispatch("click");
  await page.document.getElementById("clear-history-confirm-button").dispatch("click");
  assert.deepEqual(page.messages.filter((message) => message.action === "clear"), [
    { type: StreamJobs.MESSAGE, action: "clear", incognito: false }
  ]);

  // A private window lists its own jobs only.
  const privatePage = await loadHistoryPage({
    snapshot: emptySnapshot(),
    streams: { jobs: [running, privateJob], held: [], cancelAnswer: { ok: true } },
    tabs: { async getCurrent() { return { incognito: true }; } }
  });
  assert.equal(privatePage.document.getElementById("job-list").children.length, 1);
}

Promise.resolve()
  .then(exerciseCollapsedFinishedBatches)
  .then(exerciseStreamingDownloads)
  .then(exerciseCompactEmptyAndStatistics)
  .then(exerciseUsefulBatchRowsAndIndeterminateSizes)
  .then(exerciseConditionalActionsAndFilterRecovery)
  .then(exercisePrivateContextAndStats)
  .then(exerciseWindowContextFallback)
  .then(exerciseRetryControls)
  .then(exerciseUnchangedRefreshSkipsDomRebuild)
  .then(exerciseRevisionsAndKeyedCards)
  .then(exercisePagedFileLists)
  .then(exerciseStreamChangeWithUnchangedQueue)
  .then(exerciseDownloadsApiFailures)
  .then(exerciseErrorsAndLateAnswers)
  .then(exerciseFileFiltersAndLiveFocus)
  .then(exerciseAutomaticRetryRows)
  .then(exerciseDownloadSettingsPanel)
  .then(exerciseClearHistoryConfirmation)
  .then(exerciseUkrainianText)
  .then(() => {
    console.log("All download dashboard page checks passed.");
    require("./support/finished.cjs")();
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
