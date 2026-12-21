"use strict";

// Trackers that check a listing with its site's own collector
// (background/trackers.js with shared/sites.js), on a small Picazor stand-in.
const assert = require("node:assert/strict");
const { loadBackground } = require("./support/load-background.cjs");
const Tracker = require("../extension/shared/tracker.js");
const Sites = (() => {
  require("../extension/shared/picazor.js");
  return require("../extension/shared/sites.js");
})();
const { create: createI18n } = require("../extension/shared/i18n.js");

const ORIGIN = "https://picazor.com";
const LIST = `${ORIGIN}/uk/creator-1`;

// --- What a tracker of an address checks ------------------------------------

const plan = (url) => {
  const listing = Sites.trackedListing(url);
  return listing && [listing.site, listing.url, listing.newestFirst];
};
assert.deepEqual(plan(LIST), ["Picazor", LIST, true]);
assert.deepEqual(plan(`${LIST}/page/5`), ["Picazor", LIST, true], "A tracker starts at the first page");
for (const order of ["most-liked", "most-viewed", "oldest", "trending-week"]) {
  assert.deepEqual(plan(`${LIST}/${order}/page/2`), ["Picazor", LIST, true], "Another order of the same files is read newest first");
}
assert.deepEqual(plan(`${LIST}/videos`), ["Picazor", `${LIST}/videos`, true]);
assert.deepEqual(plan(`${LIST}/albums/12`), ["Picazor", `${LIST}/albums/12`, false], "An album has an order of its own");
assert.deepEqual(plan(`${LIST}/something-new`), ["Picazor", `${LIST}/something-new`, false]);
assert.deepEqual(plan(`${LIST}?q=1`), ["Picazor", `${LIST}?q=1`, false]);
assert.equal(plan(`${LIST}/870`), null, "The page of one file never gets another");
assert.equal(plan(`${ORIGIN}/uk/hot`), null, "A page of the site itself is not a creator");
assert.equal(plan("https://gallery.test/album"), null);

// --- The site ----------------------------------------------------------------

// Files are numbers, the newest first; a number above 9000 is a video.
const site = { files: [], refuse: "", requests: [], pauses: [], perPage: 4 };
const name = (id) => id > 9000 ? `clip${id}.mp4` : `photo${id}.jpg`;
const thumbnail = (id) => `${ORIGIN}/uploads/a/300px_${name(id)}${id > 9000 ? ".jpg" : ""}`;
const original = (id) => `${ORIGIN}/uploads/a/${name(id)}`;
const range = (from, to) => Array.from({ length: from - to + 1 }, (_, index) => from - index);
function pageHtml(url) {
  const page = Number((url.match(/\/page\/(\d+)$/) || [])[1] || 1);
  const last = Math.max(1, Math.ceil(site.files.length / site.perPage));
  return `<title>Creator One</title>${site.files.slice((page - 1) * site.perPage, page * site.perPage)
    .map((id) => `<a href="/uk/creator-1/${id}"><img src="${thumbnail(id)}" alt="Shot ${id}"></a>`).join("")}` +
    `<button data-page-number="${last}">${last}</button>`;
}
function response(url, status, html) {
  const bytes = typeof html === "string" ? new TextEncoder().encode(html) : html;
  return {
    ok: status === 200, status, url,
    headers: { get: (header) => header.toLowerCase() === "content-type" ? "text/html" : null },
    async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); }
  };
}

// --- The background ------------------------------------------------------------

function background() {
  const data = {};
  const area = {
    async get(keys) {
      const names = keys == null ? Object.keys(data) : Array.isArray(keys) ? keys : [keys];
      return structuredClone(Object.fromEntries(names.filter((key) => key in data).map((key) => [key, data[key]])));
    },
    async set(values) { Object.assign(data, structuredClone(values)); },
    async remove(keys) { for (const key of [].concat(keys)) delete data[key]; }
  };
  const listener = () => ({ addListener() {} });
  const downloads = [];
  const notifications = [];
  const injected = [];
  let tabs = [];
  let onMessage = null;
  let uuid = 1;
  const browser = {
    action: { async setBadgeBackgroundColor() {}, async setBadgeText() {} },
    alarms: { create() {}, async clear() {}, async getAll() { return []; }, onAlarm: listener() },
    downloads: { onChanged: listener(), async download(details) { downloads.push(details); return downloads.length; }, async search() { return []; } },
    menus: { create() {}, onClicked: listener(), async removeAll() {} },
    notifications: { async create(id, details) { notifications.push(details.message); return id; }, async clear() {}, onClicked: listener() },
    permissions: { async contains() { return true; }, onRemoved: listener() },
    runtime: {
      lastError: null, getURL: (value) => `moz-extension://listing/${value}`, onInstalled: listener(), onStartup: listener(),
      onMessage: { addListener(handler) { onMessage = handler; } }
    },
    scripting: {
      async executeScript(details) {
        injected.push(details.args[0]);
        assert.equal(details.func.name, "fetchPage");
        return [{ result: { html: pageHtml(details.args[0]) } }];
      }
    },
    storage: { local: area, session: area, onChanged: listener() },
    tabs: { async create() { return {}; }, async query() { return tabs; } },
    windows: {}
  };
  loadBackground({
    browser,
    globals: {
      AbortController: class { signal = {}; abort() {} },
      Blob: class {},
      DOMParser: class {
        parseFromString(html) {
          return { documentElement: {}, title: (html.match(/<title>([^<]*)/) || [])[1] || "", querySelector: () => null, querySelectorAll: () => [] };
        }
      },
      crypto: { randomUUID: () => `00000000-0000-4000-8000-${String(uuid++).padStart(12, "0")}` },
      // The pauses between two pages and before a page is asked for again.
      setTimeout: (callback, delay, ...rest) => {
        const pause = [250, 2000, 60000].includes(delay);
        if (pause) site.pauses.push(delay);
        return setTimeout(callback, pause ? 0 : delay, ...rest);
      },
      async fetch(url) {
        site.requests.push(url);
        const refused = typeof site.refuse === "function" ? site.refuse(url) : site.refuse;
        if (refused === "network") throw new TypeError("NetworkError");
        if (refused instanceof Uint8Array) return response(url, 200, refused);
        return refused === "check" ? response(url, 200, "<title>Just a moment...</title>")
          : refused ? response(url, refused, "") : response(url, 200, pageHtml(url));
      }
    },
    overrides: { AnyDownloadCloudRuntime: null }
  });
  const send = async (message) => {
    site.requests.length = 0;
    site.pauses.length = 0;
    injected.length = 0;
    downloads.length = 0;
    notifications.length = 0;
    const answer = await onMessage(message, { url: "moz-extension://listing/tracking/tracking.html" });
    assert.equal(answer.ok, true, answer.error);
    return answer.tracker;
  };
  return {
    data, downloads, injected, notifications,
    openTab(tab) { tabs = tab ? [tab] : []; },
    create: (details) => send({
      type: "UPSERT_TRACKER", incognito: false,
      tracker: {
        url: LIST, pageTitle: "Creator One", folder: "Tracked/creator", intervalMinutes: 60, filters: {}, action: "review",
        filenameTemplate: "{filename}", downloadInitial: false, ...details
      }
    }),
    run: (tracker) => send({ type: "RUN_TRACKER", id: tracker.id }),
    stored: () => data[Tracker.STORAGE_KEY][0],
    reviews: () => (data[Tracker.REVIEW_STORAGE_KEY] || []).map((item) => item.url)
  };
}

(async () => {
  // The first check records the whole listing; later ones read as far as the
  // first page that holds nothing new.
  site.files = range(30, 1);
  const app = background();
  let tracker = await app.create();
  assert.equal(tracker.activity.at(-1).status, "baseline");
  assert.equal(tracker.lastPagesChecked, 8);
  assert.equal(tracker.seenCount, 30);
  assert.equal(tracker.pageTitle, "Creator One");
  assert.equal(app.stored().listingUrl, LIST);
  tracker = await app.run(tracker);
  assert.deepEqual(site.requests, [LIST], "An unchanged creator costs one request");
  assert.equal(tracker.lastDiscovered, 0);

  site.files = [9032, 31, ...site.files];
  tracker = await app.run(tracker);
  assert.equal(tracker.lastPagesChecked, 2);
  assert.deepEqual(app.reviews().sort(), [original(31), original(9032)].sort(), "New files are full size, a video is the video");
  const review = app.data[Tracker.REVIEW_STORAGE_KEY].find((item) => item.url === original(9032));
  assert.equal(review.mediaType, "video");
  assert.equal(review.previewUrl, thumbnail(9032));
  tracker = await app.run(tracker);
  assert.deepEqual(site.requests, [LIST], "Files waiting for review are known");
  assert.equal(app.reviews().length, 2);
  // Removed files move older ones to the front; those are not new.
  site.files = site.files.filter((id) => id % 3);
  tracker = await app.run(tracker);
  assert.equal(tracker.lastDiscovered, 0);

  // More files than one check may take: the oldest first, the rest next time.
  site.files = [...range(60, 41), ...site.files];
  const matching = { maxDownloadsPerRun: 15 };
  tracker = await app.create({ action: "download", matching });
  assert.deepEqual(app.downloads.length > 0 && tracker.lastQueued, 15);
  const queued = () => ["downloadQueueState:v1", "downloadQueueHistory:v1"]
    .flatMap((key) => app.data[key] ? app.data[key].jobs : []).flatMap((job) => job.tasks).map((task) => task.url);
  assert.deepEqual(queued().sort(), range(55, 41).map(original).sort());
  tracker = await app.run(tracker);
  assert.equal(tracker.lastQueued, 5);
  assert.equal(new Set(queued()).size, 20, "Nothing is lost or queued twice");

  // Files the filters leave out are remembered: they do not send every check
  // through the whole list. The list tells no sizes, so size filters are not used.
  const videos = background();
  site.files = range(30, 1);
  tracker = await videos.create({ filters: { mediaType: "video", minWidth: 800, orientation: "portrait" } });
  assert.equal(tracker.lastFound, 0);
  site.files = [31, 9032, ...site.files];
  tracker = await videos.run(tracker);
  assert.deepEqual(videos.reviews(), [original(9032)]);
  tracker = await videos.run(tracker);
  assert.deepEqual(site.requests, [LIST]);

  // A website that refuses the background is read through its open tab.
  site.refuse = 403;
  site.files = [33, ...site.files];
  tracker = await videos.run(tracker);
  assert.match(tracker.lastError, /^Picazor did not show its files to the tracker\. Open the tracked page in a tab/);
  assert.equal(createI18n({ language: "uk", locales: { uk: require("../extension/locales/uk.js") } }).localize(tracker.lastError)
    .startsWith("Picazor не показав трекеру своїх файлів."), true, "The stored error is translated");
  for (let index = 0; index < 4; index += 1) {
    tracker = await videos.run(tracker);
  }
  assert.equal(tracker.enabled, true, "Such a refusal ends by itself, so it does not pause the tracker");
  videos.openTab({ id: 5, url: `${LIST}/page/2`, status: "complete", incognito: true });
  assert.notEqual((await videos.run(tracker)).lastError, "", "A private tab is not used");
  site.files = [9034, ...site.files];
  for (const refusal of [403, "check"]) {
    site.refuse = refusal;
    videos.openTab({ id: 5, url: `${LIST}/page/2`, status: "complete", incognito: false });
    tracker = await videos.run(tracker);
    assert.equal(tracker.lastError, "");
    assert.equal(videos.injected[0], LIST);
  }
  assert.equal(videos.reviews().includes(original(9034)), true);
  site.files = [...range(50, 41), ...site.files];
  tracker = await videos.run(tracker);
  assert.equal(videos.injected.length, 4, "Three pages with new files, and the one that is known in full");
  assert.equal(site.requests.length, 1, "The background is not refused again for every page");
  // A rate limit is kept, not worked around.
  site.refuse = 429;
  tracker = await videos.run(tracker);
  assert.match(tracker.lastError, /rate-limited/);
  assert.equal(videos.injected.length, 0);
  // One lost connection is tried again; the check fails when it stays lost.
  let failures = 1;
  site.refuse = () => failures-- > 0 ? "network" : "";
  assert.equal((await videos.run(tracker)).lastError, "");
  site.refuse = "network";
  assert.match((await videos.run(tracker)).lastError, /NetworkError/);
  site.refuse = "";

  // A website that limits requests in the middle of a long list gets a rest,
  // so its first check ends, however many pages the list has.
  const limited = background();
  site.files = range(100, 1);
  let left = 10;
  site.refuse = () => {
    if (left > 0) {
      left -= 1;
      return "";
    }
    left = 10;
    return 429;
  };
  tracker = await limited.create();
  assert.equal(tracker.lastError, "");
  assert.equal(tracker.seenCount, 100);
  assert.equal(site.pauses.filter((delay) => delay === 60000).length, 2);
  assert.equal(site.pauses.filter((delay) => delay === 250).length, 24, "Pages are not asked for at full speed");
  site.files = [...range(140, 101), ...site.files];
  let answers = 5;
  site.refuse = () => answers-- > 0 ? "" : 429;
  tracker = await limited.run(tracker);
  assert.match(tracker.lastError, /rate-limited/, "A limit that stays ends the check");
  assert.equal(site.requests.length, 8);
  site.refuse = "";

  // An album with more files than a tracker remembers has nothing new at the
  // next check.
  const huge = background();
  const perPage = site.perPage;
  site.perPage = 48;
  site.files = range(Tracker.MAX_SEEN + 100, 1);
  tracker = await huge.create({ url: `${LIST}/albums/12`, action: "notify" });
  assert.equal(tracker.seenCount, Tracker.MAX_SEEN);
  tracker = await huge.run(tracker);
  assert.equal(tracker.lastDiscovered, 0);
  site.perPage = perPage;

  // A tracker from before the collector remembers the thumbnails of one page.
  // Its next check reports what came since, and only that.
  const old = background();
  const seenThumbnails = (ids) => ids.map((id) => Tracker.mediaFingerprint({ url: thumbnail(id) }));
  async function upgrade(url, seen, files) {
    site.files = range(30, 1);
    const created = await old.create({ url });
    const stored = old.data[Tracker.STORAGE_KEY].find((item) => item.id === created.id);
    delete stored.listingUrl;
    stored.seen = seenThumbnails(seen);
    old.data[Tracker.REVIEW_STORAGE_KEY] = [];
    site.files = files;
    const updated = await old.run(created);
    const pages = updated.lastPagesChecked;
    const first = old.reviews();
    await old.run(created);
    assert.deepEqual(old.reviews(), first, "The next check finds nothing more");
    return { first, pages };
  }
  const upgraded = await upgrade(LIST, range(30, 27), range(32, 1));
  assert.deepEqual(upgraded.first.sort(), [original(31), original(32)]);
  assert.equal(upgraded.pages, 8, "The whole list is recorded once");
  assert.deepEqual((await upgrade(`${LIST}/most-liked`, [12, 3, 25, 7], range(32, 1))).first, [],
    "Another order cannot tell what is new, so nothing old is reported");
  assert.deepEqual((await upgrade(LIST, [], range(32, 1))).first, []);

  // An album is read whole every time: its new files may be anywhere.
  const album = background();
  site.files = [1, 30, 29, 28, 5, 6, 7, 8, 9];
  tracker = await album.create({ url: `${LIST}/albums/12` });
  site.files = [1, 30, 29, 28, 5, 6, 7, 8, 9, 31];
  tracker = await album.run(tracker);
  assert.deepEqual(album.reviews(), [original(31)]);
  assert.equal(tracker.lastPagesChecked, 3);

  // A page of another site is read in the encoding it declares.
  site.refuse = Uint8Array.from([
    ...Buffer.from('<meta charset="windows-1251"><title>'), 0xd4, 0xee, 0xf2, 0xee, ...Buffer.from("</title>")
  ]);
  tracker = await background().create({ url: "https://gallery.test/album" });
  assert.equal(tracker.pageTitle, "\u0424\u043e\u0442\u043e");
  site.refuse = "";

  console.log("Tracked listing tests passed.");
  require("./support/finished.cjs")();
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
