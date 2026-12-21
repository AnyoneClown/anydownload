"use strict";

// The background side of streaming downloads: what a stream offers ("probe"),
// starting and cancelling a download, and the helpers they rely on.

const assert = require("assert").strict;
const fs = require("fs");
const path = require("path");
const Streams = require("../extension/shared/streams.js");
const StreamJobs = require("../extension/shared/stream-jobs.js");
const Pipeline = require("../extension/stream/pipeline.js");
const Runner = require("../extension/stream/runner.js");
const Service = require("../extension/stream/service.js");

const root = path.resolve(__dirname, "..");
const MEDIABUNNY_PATH = path.join(root, "extension/vendor/mediabunny.min.mjs");
const EXTENSION = "moz-extension://11111111-2222-3333-4444-555555555555/";
const PAGE = "https://films.example/watch/1";
const MASTER = "https://cdn.example/v/master.m3u8";

// --- Manifest ---------------------------------------------------------------------

const manifest = JSON.parse(fs.readFileSync(path.join(root, "extension/manifest.json"), "utf8"));
const scripts = manifest.background.scripts;
for (const [earlier, later] of [
  ["shared/stream-jobs.js", "stream/runner.js"], ["shared/hls.js", "stream/runner.js"], ["shared/dash.js", "stream/runner.js"],
  ["stream/pipeline.js", "stream/runner.js"], ["stream/runner.js", "stream/service.js"], ["stream/service.js", "background.js"]
]) {
  assert.equal(scripts.includes(earlier) && scripts.indexOf(earlier) < scripts.indexOf(later), true, `${earlier} must load before ${later}`);
}
// The only fixed site access is instagram.com, for anonymous story viewing.
assert.equal(manifest.permissions.includes("<all_urls>"), false,
  "Streams are read with access the user grants per site, not with access to every site");
assert.deepEqual(manifest.host_permissions, ["*://www.instagram.com/*"],
  "No stream site is granted up front");

// --- Stream helpers ---------------------------------------------------------------

const key = Streams.streamKey(MASTER);
assert.match(key, /^[a-f0-9]{16}$/);
assert.equal(Streams.streamKey(MASTER), key, "The same address always has the same key");
assert.equal(Streams.streamKey(`${MASTER}?token=2`), key, "An address that was signed again is the same stream");
assert.notEqual(Streams.streamKey(`${MASTER}?id=2`), key);
assert.equal(key.includes("cdn"), false, "A key says nothing about the address");
assert.equal(StreamJobs.normalizeJob({ id: "job-00000001", state: "downloading", incognito: false, key }).key, key);
assert.equal(StreamJobs.normalizeJob({ id: "job-00000001", state: "downloading", incognito: false, key: MASTER }).key, "",
  "A job record never carries a stream address as its key");

assert.deepEqual(Streams.estimateBytes({ bandwidth: 8000000 }, 96), { bytes: 96000000, exact: false });
assert.deepEqual(Streams.estimateBytes({ bandwidth: 8000000, averageBandwidth: 4000000 }, 96), { bytes: 48000000, exact: true });
assert.equal(Streams.estimateBytes({ bandwidth: 8000000 }, 0), null, "Without a duration there is nothing to estimate");
assert.equal(Streams.estimateBytes({}, 96), null);
assert.equal(Runner.optionText({ label: "1080p · 8.0 Mbit/s", suffix: "1080p", height: 1080, estimate: { bytes: 96000000, exact: false } }),
  "1080p · up to 91.6 MiB");
assert.equal(Runner.optionText({ label: "720p · 4.0 Mbit/s", suffix: "720p", height: 720, estimate: { bytes: 48000000, exact: true } }),
  "720p · about 45.8 MiB");
assert.equal(Runner.optionText({ label: "Audio only", suffix: "", height: 0, estimate: { bytes: 1048576, exact: false } }), "Audio only · up to 1.0 MiB");
assert.equal(Runner.optionText({ label: "Default quality", suffix: "", height: 0, estimate: null }), "Default quality");

const media = Streams.normalizeMedia({
  title: ` ${"T".repeat(400)}`,
  poster: "https://films.example/poster.jpg",
  durationSeconds: 96.4,
  width: 1920.4,
  height: -5,
  extra: "dropped",
  items: [
    { url: MASTER, poster: "javascript:alert(1)", durationSeconds: 12, width: 640, height: 360 },
    { url: MASTER, durationSeconds: 99 },
    { url: "blob:https://films.example/1", durationSeconds: 5 },
    { url: "https://cdn.example/other.mpd", poster: "https://cdn.example/other.jpg", durationSeconds: Infinity },
    null
  ]
});
assert.equal(media.title.length, 300);
assert.deepEqual({ ...media, title: "" }, {
  title: "", poster: "https://films.example/poster.jpg", durationSeconds: 96.4, width: 1920, height: 0,
  items: [
    { url: MASTER, poster: "", durationSeconds: 12, width: 640, height: 360 },
    { url: "https://cdn.example/other.mpd", poster: "https://cdn.example/other.jpg", durationSeconds: 0, width: 0, height: 0 }
  ]
});
assert.deepEqual(Streams.normalizeMedia("nonsense"), { title: "", poster: "", durationSeconds: 0, width: 0, height: 0, items: [] });
assert.deepEqual(Streams.mediaFor(media, MASTER),
  { title: media.title, poster: "https://films.example/poster.jpg", durationSeconds: 12, width: 640, height: 360 },
  "A stream a <video> names shows that video's facts; the page fills in the rest");
assert.equal(Streams.mediaFor(media, "https://cdn.example/other.mpd").poster, "https://cdn.example/other.jpg");
assert.equal(Streams.mediaFor(media, "https://cdn.example/unknown.m3u8").durationSeconds, 96.4);

// --- Job helpers ------------------------------------------------------------------

const started = 1800000000000;
const running = { state: "downloading", createdAt: started, bytes: 10485760, partsDone: 6, partsTotal: 24, seconds: 0, durationSeconds: 0 };
assert.deepEqual(StreamJobs.progressOf(running, started + 10000), { fraction: 0.25, bytesPerSecond: 1048576, secondsLeft: 30 });
assert.deepEqual(StreamJobs.progressOf(running, started + 2000), { fraction: 0.25, bytesPerSecond: 5242880, secondsLeft: null },
  "The first seconds say too little to promise a time");
assert.deepEqual(StreamJobs.progressOf({ ...running, partsTotal: 0, seconds: 48, durationSeconds: 96 }, started + 10000).fraction, 0.5,
  "A single file is measured by video time");
assert.deepEqual(StreamJobs.progressOf({ ...running, partsTotal: 0 }, started + 10000), { fraction: null, bytesPerSecond: 1048576, secondsLeft: null });
assert.deepEqual(StreamJobs.progressOf(null, started), { fraction: null, bytesPerSecond: 0, secondsLeft: null });
assert.equal(StreamJobs.progressOf({ ...running, partsDone: 30 }, started + 10000).fraction, 1);

// --- A fake Firefox ----------------------------------------------------------------

const mediaPlaylist = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\ns1.ts\n#EXTINF:4,\ns2.ts\n#EXT-X-ENDLIST\n";
const files = {
  [MASTER]: [
    "#EXTM3U",
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",DEFAULT=YES,URI="audio.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,AUDIO="a"', "low.m3u8",
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,AVERAGE-BANDWIDTH=4000000,RESOLUTION=1920x1080,AUDIO="a"', "high.m3u8"
  ].join("\n"),
  "https://cdn.example/v/high.m3u8": mediaPlaylist,
  "https://cdn.example/v/low.m3u8": mediaPlaylist,
  "https://cdn.example/v/audio.m3u8": mediaPlaylist,
  "https://cdn.example/live/master.m3u8": '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nnow.m3u8\n',
  "https://cdn.example/live/now.m3u8": "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\ns1.ts\n",
  "https://cdn.example/far/single.m3u8": "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nhttps://parts.example/s1.ts\n#EXT-X-ENDLIST\n"
};
for (const name of ["one", "two", "three", "four"]) {
  files[`https://cdn.example/${name}/single.m3u8`] = mediaPlaylist;
}

function fakeFirefox(options) {
  const settings = options || {};
  const granted = new Set(settings.granted || ["https://cdn.example/*", "https://films.example/*"]);
  const calls = { fetched: [], reports: [], platformInfo: 0, locks: [], hanging: [], notifications: [] };
  let nextId = 0;
  const environment = {
    browser: {
      runtime: {
        getURL: (value) => `${EXTENSION}${value}`,
        getPlatformInfo: async () => {
          calls.platformInfo += 1;
          return { os: "mac" };
        }
      },
      permissions: {
        contains: async ({ origins }) => origins.every((origin) => granted.has(origin))
      },
      storage: { local: { get: async () => ({}) } },
      downloads: {},
      notifications: { create: async (id, details) => { calls.notifications.push({ id, ...details }); } }
    },
    window: {
      // Segments are requested but never answered: the download stays
      // running until the test cancels it or lets the server refuse.
      fetch(url, init) {
        calls.fetched.push(url);
        if (url in files) {
          return Promise.resolve(new Response(files[url], { status: 200 }));
        }
        if (settings.refuseSegments || !/\.ts$/.test(url)) {
          return Promise.resolve(new Response("", { status: 403 }));
        }
        return new Promise((_resolve, reject) => {
          calls.hanging.push(url);
          init.signal.addEventListener("abort", () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })), { once: true });
        });
      },
      crypto: { randomUUID: () => `job-${String(nextId += 1).padStart(8, "0")}`, subtle: null },
      URL
    },
    navigator: {
      // No scratch storage here: the file is built in memory.
      storage: { getDirectory: async () => { throw new Error("No origin-private file system"); } },
      locks: {
        request(name, callback) {
          calls.locks.push(name);
          return Promise.resolve().then(callback);
        }
      }
    },
    report: (record) => {
      calls.reports.push(record);
    },
    loadMediaLibrary: () => import(MEDIABUNNY_PATH),
    keepAliveMs: 5
  };
  return { calls, environment, granted, service: Service.createService(environment) };
}

const fromManager = { url: `${EXTENSION}popup/popup.html?sourceTabId=4` };
const ask = (firefox, action, extra) => firefox.service.handleMessage({
  type: Service.MESSAGE, action, incognito: false, url: MASTER, kind: "hls", pageUrl: PAGE, ...extra
}, fromManager);
const settle = async (check) => {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("The service did not get there in time");
};

// --- Notifications ---------------------------------------------------------------------

async function notificationChecks() {
  const shown = [];
  const cleared = [];
  const fake = (stored, downloads = { show: async (id) => { shown.push(id); } }) => ({
    runtime: { getURL: (value) => `${EXTENSION}${value}` },
    storage: { local: { get: async (key) => (stored === undefined ? {} : { [key]: stored }) } },
    downloads,
    notifications: {
      created: [],
      async create(id, details) { this.created.push({ id, ...details }); },
      async clear(id) { cleared.push(id); }
    }
  });
  const done = { id: "job-00000007", state: "complete", downloadId: 42, filename: "A film.mp4", message: "", missing: [] };
  const browser = fake(undefined);
  await Service.announce(browser, done, "A film");
  assert.deepEqual(browser.notifications.created.map(({ id, title, message }) => ({ id, title, message })),
    [{ id: "anydownload-stream:42:job-00000007", title: "Video downloaded", message: "A film" }]);
  await Service.openNotification(browser, "anydownload-stream:42:job-00000007");
  assert.deepEqual(shown, [42], "A click shows the saved file");
  assert.deepEqual(cleared, ["anydownload-stream:42:job-00000007"]);
  assert.equal(Service.openNotification(browser, "anydownload-downloads:normal:job-1"), undefined, "Other notifications are left to their listeners");
  assert.equal(Service.openNotification(browser, "anydownload-stream:not-a-number:x"), undefined);
  await Service.announce(browser, { ...done, notice: "This file has no sound." }, "A film");
  assert.equal(browser.notifications.created[1].message, "A film\nThis file has no sound.", "A saved file that lacks something says so");

  const android = fake({ notifyOnComplete: true }, {});
  await Service.announce(android, done, "");
  assert.equal(android.notifications.created[0].id, "anydownload-downloads:normal:stream-job-00000007",
    "Without downloads.show, a click opens Downloads");
  assert.equal(android.notifications.created[0].message, "A film.mp4");
  for (const [stored, outcome] of [[{ notifyOnComplete: false }, done], [undefined, { ...done, state: "cancelled" }]]) {
    const quiet = fake(stored);
    await Service.announce(quiet, outcome, "A film");
    assert.deepEqual(quiet.notifications.created, [], "The Downloads notification setting applies; cancelled downloads are not announced");
  }
}

// --- One job, without the service ------------------------------------------------------

async function jobChecks() {
  const segment = (name) => ({ url: `https://cdn.example/${name}.ts`, range: null, duration: 4, init: null, key: null, discontinuity: false });
  const plan = Streams.validatePlan({ kind: "hls", tracks: [{ type: "muxed", container: "ts", segments: [segment("s1"), segment("s2")] }] });
  const run = (resolve, makeFetcher, hooks, controller = new AbortController()) => {
    const { calls, environment } = fakeFirefox();
    const ended = Runner.runJob(environment, {
      id: "job-00000009", key, controller, option: { label: "1080p", resolve }, title: "A film", pageUrl: PAGE, pageTitle: "A film",
      folder: "Films", tabId: null, permission: true, requestedOrigins: [], makeFetcher
    }, hooks);
    return { calls, controller, ended };
  };

  // Cancelling does not wait for a server that is slow to describe the
  // stream; what it still delivers is released.
  let describe = null;
  let released = 0;
  const waiting = run(() => new Promise((resolve) => { describe = resolve; }), () => assert.fail("Nothing is downloaded"));
  await settle(() => describe);
  waiting.controller.abort();
  const cancelled = await waiting.ended;
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.stoppedByUser, true);
  describe({ mode: "segments", plan, release: async () => { released += 1; } });
  await settle(() => released === 1);
  assert.deepEqual(waiting.calls.reports, []);

  // A failed job ends its other requests and reports nothing more.
  let other = null;
  let body = null;
  const seen = [];
  const failing = run(async () => ({ mode: "segments", plan }), (signal, onBytes, headers, retrying) => Pipeline.createFetcher({
    ...retrying,
    signal,
    onBytes,
    headers,
    async fetch(url, init) {
      if (url.endsWith("s2.ts")) {
        other = init.signal;
        return new Response(new ReadableStream({ start(stream) { body = stream; body.enqueue(new Uint8Array(100)); } }));
      }
      await settle(() => seen.includes(100));
      return new Response("", { status: 403 });
    }
  }), { bytes: (total) => seen.push(total) });
  assert.equal((await failing.ended).state, "failed");
  assert.equal(other.aborted, true, "The requests a failed job no longer needs are ended");
  const reports = failing.calls.reports.length;
  const counted = seen.length;
  body.enqueue(new Uint8Array(100));
  await new Promise((resolve) => setTimeout(resolve, 20));
  body.error(new Error("aborted"));
  assert.equal(seen.length, counted);
  assert.equal(failing.calls.reports.length, reports);
  assert.equal(failing.calls.reports.at(-1).state, "failed");

  // The parts of a running download are asked for patiently, and the job
  // says when it waits for the network.
  let retry = null;
  let received = null;
  const told = [];
  const patient = run(async () => ({ mode: "segments", plan }), (signal, onBytes, _headers, retrying) => {
    retry = retrying;
    received = onBytes;
    return { fetchBytes: () => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Streams.StreamError("cancelled", "The download was cancelled.")));
    }) };
  }, { waiting: (value) => told.push(value) });
  await settle(() => patient.calls.reports.length);
  assert.equal(retry.patienceMs, Streams.LIMITS.FETCH_PATIENCE_MS);
  retry.onWait();
  retry.onWait();
  await settle(() => patient.calls.reports.at(-1).waiting === true);
  received(10);
  assert.deepEqual(told, [true, false]);
  patient.controller.abort();
  assert.equal((await patient.ended).state, "cancelled");
  assert.equal(patient.calls.reports.at(-1).waiting, false);
}

(async () => {
  await jobChecks();

  // A quality that cannot fit is refused before anything is downloaded.
  const GIB = 1024 * 1024 * 1024;
  const disk = (free) => ({ storage: { estimate: async () => ({ quota: 100 * GIB, usage: 100 * GIB - free }) } });
  const tooLarge = async (promise) => {
    try {
      await promise;
    } catch (error) {
      assert.equal(error.code, "too-large");
      return error.message;
    }
    throw new Error("Expected the quality to be refused");
  };
  assert.match(await tooLarge(Runner.checkEstimatedSize(disk(50 * GIB), { estimate: { bytes: 600 * 1024 * 1024, exact: true } },
    Streams.LIMITS.MAX_MEMORY_OUTPUT_BYTES, false)), /about 600 MiB, more than the 512 MiB limit/);
  // A peak-bitrate estimate can be twice the real size.
  await Runner.checkEstimatedSize(disk(50 * GIB), { estimate: { bytes: 900 * 1024 * 1024, exact: false } },
    Streams.LIMITS.MAX_MEMORY_OUTPUT_BYTES, false);
  assert.match(await tooLarge(Runner.checkEstimatedSize(disk(GIB), { estimate: { bytes: 3 * GIB, exact: true } },
    Streams.LIMITS.MAX_OUTPUT_BYTES, true)), /free disk space.*only 1(\.0)? GiB is available/);
  await Runner.checkEstimatedSize(disk(GIB), { estimate: { bytes: 3 * GIB, exact: true } }, Streams.LIMITS.MAX_OUTPUT_BYTES, false);
  await Runner.checkEstimatedSize(disk(GIB), { estimate: null }, Streams.LIMITS.MAX_OUTPUT_BYTES, true);
  await Runner.checkEstimatedSize({}, { estimate: { bytes: GIB, exact: true } }, Streams.LIMITS.MAX_OUTPUT_BYTES, true);

  // --- Who may ask ------------------------------------------------------------------

  const firefox = fakeFirefox();
  assert.equal(firefox.service.handleMessage(null, fromManager), undefined);
  assert.equal(firefox.service.handleMessage({ type: "SOMETHING_ELSE" }, fromManager), undefined, "Other messages are left to their own listeners");
  for (const sender of [undefined, {}, { url: "https://films.example/watch/1" }, { url: "moz-extension://another-extension/popup.html" }]) {
    assert.deepEqual(
      await firefox.service.handleMessage({ type: Service.MESSAGE, action: "start", incognito: false, url: MASTER, kind: "hls" }, sender),
      { ok: false, error: "This request did not come from AnyDownload." },
      "A website's script cannot start downloads"
    );
  }
  for (const incognito of [true, undefined, "false"]) {
    assert.deepEqual(await ask(firefox, "probe", { incognito }), { ok: false, error: Service.PRIVATE_ERROR },
      "The background page is not private, so a private window's stream is never read here");
  }
  assert.deepEqual(await ask(firefox, "delete"), { ok: false, error: "Unknown streaming request." });
  assert.deepEqual(firefox.calls.fetched, [], "A refused request reads nothing");
  const invalid = await ask(firefox, "probe", { url: "ftp://cdn.example/master.m3u8" });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, "invalid");
  assert.equal((await ask(firefox, "start", { url: "file:///etc/passwd.m3u8" })).code, "invalid");

  // --- Probe --------------------------------------------------------------------------

  const locked = fakeFirefox({ granted: ["https://films.example/*"] });
  assert.deepEqual(await ask(locked, "probe"), { ok: true, access: ["https://cdn.example/*"] });
  assert.deepEqual(await ask(locked, "start"), { ok: false, access: ["https://cdn.example/*"] });
  assert.deepEqual(locked.calls.fetched, [], "Nothing is requested from a site the user has not allowed");
  assert.deepEqual((await ask(fakeFirefox({ granted: [] }), "probe")).access, ["https://cdn.example/*", "https://films.example/*"],
    "The page's own site is needed too: it is sent as the referrer");

  const probed = await ask(firefox, "probe");
  assert.deepEqual(probed, {
    ok: true,
    info: {
      summary: "0:08 · 2 qualities",
      durationSeconds: 8,
      covers: ["https://cdn.example/v/high.m3u8", "https://cdn.example/v/audio.m3u8", "https://cdn.example/v/low.m3u8"].map(Streams.streamKey),
      options: [
        { label: "1080p · 5.0 Mbit/s", text: "1080p · about 3.8 MiB", height: 1080 },
        { label: "360p · 800 kbit/s", text: "360p · up to 781 KiB", height: 360 }
      ]
    }
  });
  assert.deepEqual(firefox.calls.fetched, [MASTER, "https://cdn.example/v/high.m3u8"],
    "A probe reads the list of qualities and the best quality's own list, which says how long the video is");
  await ask(firefox, "probe");
  assert.equal(firefox.calls.fetched.length, 2, "Looking again within a few minutes reads nothing twice");
  await ask(firefox, "probe", { pageUrl: "https://films.example/watch/2" });
  assert.equal(firefox.calls.fetched.length, 4, "Another page is another referrer");

  const live = await ask(firefox, "probe", { url: "https://cdn.example/live/master.m3u8" });
  assert.equal(live.ok, false);
  assert.equal(live.code, "live");
  assert.match(live.error, /^Live streams cannot be downloaded/);

  // --- Start --------------------------------------------------------------------------

  // The video's parts are on a site its description did not name.
  const far = await ask(firefox, "start", { url: "https://cdn.example/far/single.m3u8" });
  assert.deepEqual(far, { ok: false, access: ["https://parts.example/*"] });
  assert.deepEqual(firefox.calls.reports, [], "A download that never began is not listed on the Downloads page");
  assert.equal(firefox.service.running.size, 0);

  const first = ask(firefox, "start", { option: 1, pageTitle: "Watch a film", title: "A film", folder: "Films/2026" });
  const twin = ask(firefox, "start", { option: 0 });
  const answer = await first;
  assert.equal(answer.ok, true, "The manager hears back as soon as the download is under way");
  assert.match(answer.id, /^job-\d{8}$/);
  assert.deepEqual(await twin, answer, "Two requests for one stream start one download");
  assert.deepEqual(await ask(firefox, "start"), answer, "A stream that is being downloaded is not started again");
  assert.deepEqual(await ask(firefox, "start", { url: `${MASTER}?token=new` }), answer, "Nor is it when the page signed its address again");
  assert.equal(firefox.service.running.size, 1);
  const listed = StreamJobs.normalizeJob(firefox.calls.reports[0]);
  assert.deepEqual(
    { id: listed.id, key: listed.key, incognito: listed.incognito, state: listed.state, title: listed.title, quality: listed.quality,
      source: listed.source, folder: listed.folder, tabId: listed.tabId },
    { id: answer.id, key, incognito: false, state: "downloading", title: "A film", quality: "360p · 800 kbit/s",
      source: PAGE, folder: "Films/2026", tabId: null },
    "The record carries the name on the card, the page and the stream's key; no tab runs this job"
  );
  assert.equal(JSON.stringify(firefox.calls.reports).includes("cdn.example"), false, "The stream's address is never written to the job record");
  assert.equal(firefox.calls.locks.includes(StreamJobs.lockName(answer.id)), true, "The job's lock tells the Downloads page it is alive");
  await settle(() => firefox.calls.hanging.length > 0 && firefox.calls.platformInfo > 0);
  assert.equal(firefox.calls.hanging.every((url) => /\/v\/s[12]\.ts$/.test(url)), true);

  // Cancelling: by the job's id, from any page.
  assert.equal(firefox.service.handleMessage({ type: StreamJobs.CANCEL_MESSAGE, id: "job-99999999" }, fromManager), undefined,
    "A job of a Streaming video page is answered by that page");
  assert.deepEqual(await firefox.service.handleMessage({ type: StreamJobs.CANCEL_MESSAGE, id: answer.id }, fromManager), { ok: true });
  await settle(() => firefox.service.running.size === 0);
  const last = StreamJobs.normalizeJob(firefox.calls.reports.at(-1));
  assert.equal(last.state, "cancelled");
  assert.equal(last.id, answer.id);
  const pings = firefox.calls.platformInfo;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(firefox.calls.platformInfo, pings, "The background page is kept awake only while a download runs");

  // A folder that is not allowed falls back to the default one.
  const outside = await ask(firefox, "start", { folder: "../../outside", option: 99 });
  assert.equal(outside.ok, true);
  await settle(() => firefox.calls.reports.some((record) => record.id === outside.id));
  const fallback = firefox.calls.reports.find((record) => record.id === outside.id);
  assert.equal(fallback.folder.includes(".."), false);
  assert.equal(fallback.quality, "1080p · 5.0 Mbit/s", "An unknown quality number means the best one");
  firefox.service.cancel(outside.id);
  await settle(() => firefox.service.running.size === 0);

  // --- A server that refuses the video's parts ------------------------------------------

  const refusing = fakeFirefox({ refuseSegments: true });
  const refused = await ask(refusing, "start");
  assert.equal(refused.ok, true);
  await settle(() => refusing.service.running.size === 0);
  const failure = StreamJobs.normalizeJob(refusing.calls.reports.at(-1));
  assert.equal(failure.state, "failed");
  assert.equal(failure.error, "cdn.example answered HTTP 403 for a part of the stream.", "The record keeps the English text; pages translate it");
  assert.equal(failure.tabId, null);
  await settle(() => refusing.calls.notifications.length === 1);
  assert.deepEqual(refusing.calls.notifications[0], {
    id: `anydownload-downloads:normal:stream-${refused.id}`, type: "basic",
    iconUrl: `${EXTENSION}icons/image-downloader-illustrated-v2-96.png`, title: "Video download failed",
    message: "Streaming video\ncdn.example answered HTTP 403 for a part of the stream."
  }, "A failed background download says so; a click opens Downloads");
  assert.deepEqual(firefox.calls.notifications, [], "Downloads the user cancelled, or that never began, are not announced");
  await notificationChecks();

  // --- Not more than a few at once ------------------------------------------------------

  const busy = fakeFirefox();
  const many = await Promise.all(["one", "two", "three", "four"].map((name) =>
    ask(busy, "start", { url: `https://cdn.example/${name}/single.m3u8` })));
  assert.deepEqual(many.map((reply) => reply.ok), [true, true, true, false]);
  assert.deepEqual(many[3], { ok: false, error: Service.BUSY_ERROR });
  assert.equal(Service.BUSY_ERROR, "3 streaming downloads are already running. Wait for one to finish.");
  for (const id of Array.from(busy.service.running.keys())) {
    busy.service.cancel(id);
  }
  await settle(() => busy.service.running.size === 0);
  assert.equal((await ask(busy, "start", { url: "https://cdn.example/four/single.m3u8" })).ok, true, "A finished download frees its place");
  for (const id of Array.from(busy.service.running.keys())) {
    busy.service.cancel(id);
  }
  await settle(() => busy.service.running.size === 0);

  console.log("All streaming service checks passed.");
  require("./support/finished.cjs")();
})().catch((error) => {
  console.error(error);
  // Requests the fake server never answers would keep the process alive.
  process.exit(1);
});
