"use strict";

const assert = require("assert").strict;
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const Streams = require("../extension/shared/streams.js");
const Launcher = require("../extension/stream/launcher.js");
const Cleanup = require("../extension/shared/stream-cleanup.js");
const StreamPage = require("../extension/stream/stream.js");

const root = path.resolve(__dirname, "..");

function code(callback) {
  try {
    callback();
  } catch (error) {
    assert.equal(error instanceof Streams.StreamError, true, `Expected a StreamError, got ${error && error.stack}`);
    return error.code;
  }
  return "no error";
}

// --- Page markup and script order ----------------------------------------------

const html = fs.readFileSync(path.join(root, "extension/stream/stream.html"), "utf8");
assert.deepEqual(
  Array.from(html.matchAll(/<script src="([^"]+)"><\/script>/g), (match) => match[1]),
  [
    "../locales/uk.js", "../shared/i18n.js", "../shared/navigation.js", "../shared/core.js", "../shared/streams.js", "../shared/hls.js", "../shared/dash.js",
    "../shared/stream-detect.js", "../shared/stream-cleanup.js", "../shared/stream-catcher.js", "../shared/stream-jobs.js",
    "pipeline.js", "runner.js", "launcher.js",
    "../engine/formats.js", "../engine/engine-page.js", "stream.js"
  ],
  "Streaming video scripts must load in dependency order"
);
assert.equal(/<script(?![^>]*\bsrc=)/.test(html), false, "The page has no inline script");
assert.equal(/\son[a-z]+=/i.test(html), false, "The page has no inline event handlers");
const pageSource = fs.readFileSync(path.join(root, "extension/stream/stream.js"), "utf8");
for (const id of pageSource.matchAll(/byId\("([a-z-]+)"\)/g)) {
  assert.equal(html.includes(`id="${id[1]}"`), true, `stream.html must contain #${id[1]}`);
}
const engineSource = fs.readFileSync(path.join(root, "extension/engine/engine-page.js"), "utf8");
for (const id of engineSource.matchAll(/byId\("([a-z-]+)"\)/g)) {
  assert.equal(html.includes(`id="${id[1]}"`), true, `stream.html must contain #${id[1]}`);
}
assert.equal(/innerHTML|insertAdjacentHTML|document\.write/.test(pageSource + engineSource), false, "Remote text is never parsed as HTML");
assert.match(
  fs.readFileSync(path.join(root, "extension/popup/popup.html"), "utf8"),
  /id="stream-video-button"/,
  "Page actions must offer Streaming video"
);

// --- Job request validation -------------------------------------------------------

const now = 1800000000000;
const request = StreamPage.validateJobRequest({
  createdAt: now - 1000,
  incognito: false,
  tabId: 12,
  pageUrl: "https://site.example/watch?v=1#t=5",
  pageTitle: "A ‮title\u0000 ".padEnd(400, "x"),
  folder: "Videos/Site",
  candidates: [
    { url: "https://cdn.example/a.m3u8", kind: "hls" }, "javascript:alert(1)", { url: "https://cdn.example/b", kind: "dash" },
    { url: "https://cdn.example/c.mp4" }
  ]
}, now);
assert.equal(request.pageUrl, "https://site.example/watch?v=1");
assert.equal(request.pageTitle.length <= 300, true);
assert.equal(/[\u0000‮]/.test(request.pageTitle), false);
assert.equal(request.folder, "Videos/Site");
assert.equal(request.tabId, 12);
assert.deepEqual(request.candidates, [{ url: "https://cdn.example/a.m3u8", kind: "hls" }, { url: "https://cdn.example/b", kind: "dash" }]);
const loose = StreamPage.validateJobRequest({
  createdAt: now, incognito: true, tabId: -4, pageUrl: "file:///etc/passwd", folder: "../../etc", candidates: "nope"
}, now);
assert.equal(loose.pageUrl, "", "A page URL that is not http(s) is dropped");
assert.equal(loose.folder, "Website media", "An unsafe folder falls back to the default");
assert.equal(loose.tabId, null);
assert.deepEqual(loose.candidates, []);
assert.throws(() => StreamPage.validateJobRequest(null, now), /missing or has already been used/);
assert.throws(() => StreamPage.validateJobRequest([], now), /missing or has already been used/);
assert.throws(() => StreamPage.validateJobRequest({ createdAt: now - 11 * 60 * 1000, incognito: false }, now), /expired/);
assert.throws(() => StreamPage.validateJobRequest({ createdAt: now + 5 * 60 * 1000, incognito: false }, now), /expired/);
assert.throws(() => StreamPage.validateJobRequest({ createdAt: now, incognito: "no" }, now), /browsing mode/);
assert.equal(StreamPage.validateJobId("3f6c1f0e-1111-2222-3333-444455556666"), "3f6c1f0e-1111-2222-3333-444455556666");
assert.equal(StreamPage.validateJobId("../x"), "");
assert.equal(StreamPage.validateJobId(null), "");

// --- Permissions asked for are per site, never broader ---------------------------

assert.equal(StreamPage.originPattern("https://cdn.example:8443/a/b.m3u8?x=1"), "https://cdn.example/*");
assert.deepEqual(
  StreamPage.originPatterns(["https://b.example/1", "http://a.example/2", "https://b.example/3", "", "data:x", null]),
  ["http://a.example/*", "https://b.example/*"]
);
assert.equal(code(() => StreamPage.originPatterns(Array.from({ length: 60 }, (_value, index) => `https://h${index}.example/x`))), "unsupported");
const plan = Streams.validatePlan({
  kind: "hls",
  tracks: [{
    type: "muxed",
    segments: [
      { url: "https://a.cdn.example/1.m4s", range: null, duration: 2, init: { url: "https://init.example/i.mp4", range: null }, key: { url: "https://keys.example/k", iv: "0".repeat(32) } },
      { url: "https://b.cdn.example/2.m4s", range: null, duration: 2, init: { url: "https://init.example/i.mp4", range: null, key: { url: "https://init-keys.example/k", iv: "0".repeat(32) } }, key: null }
    ]
  }]
});
assert.deepEqual(
  StreamPage.planUrls(plan).sort(),
  ["https://a.cdn.example/", "https://b.cdn.example/", "https://init-keys.example/", "https://init.example/", "https://keys.example/"]
);

// --- File names --------------------------------------------------------------------

assert.equal(StreamPage.outputFilename("My video", "1080p", "mp4"), "My video 1080p.mp4");
assert.equal(StreamPage.outputFilename("", "", "mkv"), "video.mkv");
assert.equal(StreamPage.outputFilename("clip.mp4", "", "mp4"), "clip.mp4", "A title that already ends in the extension is not doubled");
const hostile = StreamPage.outputFilename("..\\..\\evil/‮name:<>|?*\u0000 CON", "../1080p", "exe; rm -rf");
assert.match(hostile, /^[^/\\:*?"<>|\u0000-\u001f‪-‮]+\.mp4$/, hostile);
assert.equal(hostile.startsWith("."), false);
assert.equal(StreamPage.outputFilename("x".repeat(500), "2160p", "mp4").length <= 100, true);
assert.equal(StreamPage.describeError(new Streams.StreamError("drm", "Protected.")), "Protected.");
assert.match(StreamPage.describeError(Object.assign(new Error("x"), { name: "QuotaExceededError" })), /free disk space/);

// --- Reading sources with a fake fetcher --------------------------------------------

function fakeFetcher(files) {
  const requested = [];
  return {
    requested,
    async fetchText(url) {
      requested.push(url);
      if (!(url in files)) {
        throw new Streams.StreamError("network", `HTTP 404 for ${url}`);
      }
      return { text: files[url], url };
    },
    async fetchBytes(locator) {
      requested.push(locator.url);
      return files[locator.url];
    }
  };
}

(async () => {
  const media = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\ns1.ts\n#EXTINF:4,\ns2.ts\n#EXT-X-ENDLIST\n";
  const hlsFiles = {
    "https://cdn.example/v/master.m3u8": [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",DEFAULT=YES,URI="audio.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,AUDIO="a"', "low.m3u8",
      '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="a"', "high.m3u8"
    ].join("\n"),
    "https://cdn.example/v/high.m3u8": media,
    "https://cdn.example/v/low.m3u8": media,
    "https://cdn.example/v/audio.m3u8": media,
    "https://cdn.example/v/single.m3u8": media,
    "https://cdn.example/v/loop.m3u8": '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nloop.m3u8\n'
  };
  const hlsFetcher = fakeFetcher(hlsFiles);
  const master = await StreamPage.loadHlsSource(hlsFetcher, "https://cdn.example/v/master.m3u8");
  assert.deepEqual(master.options.map((option) => option.label), ["1080p · 5.0 Mbit/s", "360p · 800 kbit/s"]);
  assert.deepEqual(master.options[0].urls, ["https://cdn.example/v/high.m3u8", "https://cdn.example/v/audio.m3u8"]);
  assert.equal(master.options[0].suffix, "1080p");
  assert.deepEqual(hlsFetcher.requested, ["https://cdn.example/v/master.m3u8"], "Variant playlists are read only when a quality is chosen");
  const resolved = await master.options[0].resolve();
  assert.equal(resolved.mode, "segments");
  assert.deepEqual(resolved.plan.tracks.map((track) => track.type), ["video", "audio"]);
  assert.equal(resolved.plan.durationSeconds, 8);
  const single = await StreamPage.loadHlsSource(fakeFetcher(hlsFiles), "https://cdn.example/v/single.m3u8");
  assert.equal(single.options.length, 1);
  assert.equal((await single.options[0].resolve()).plan.tracks[0].type, "muxed");
  const looping = await StreamPage.loadHlsSource(fakeFetcher(hlsFiles), "https://cdn.example/v/loop.m3u8");
  await assert.rejects(looping.options[0].resolve(), (error) => error.code === "invalid", "A variant that is another list is refused");

  const mpd = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT8S">
 <Period>
  <AdaptationSet contentType="video">
   <Representation id="v1" mimeType="video/mp4" codecs="avc1.64001f" bandwidth="1500000" width="1280" height="720">
    <SegmentTemplate timescale="1" duration="4" initialization="init-$RepresentationID$.m4s" media="seg-$RepresentationID$-$Number$.m4s" startNumber="1"/>
   </Representation>
  </AdaptationSet>
  <AdaptationSet contentType="audio">
   <Representation id="a1" mimeType="audio/mp4" codecs="mp4a.40.2" bandwidth="128000">
    <SegmentTemplate timescale="1" duration="4" initialization="init-$RepresentationID$.m4s" media="seg-$RepresentationID$-$Number$.m4s" startNumber="1"/>
   </Representation>
  </AdaptationSet>
 </Period>
</MPD>`;
  const dash = await StreamPage.loadDashSource(fakeFetcher({ "https://cdn.example/d/manifest.mpd": mpd }), "https://cdn.example/d/manifest.mpd");
  assert.deepEqual(dash.options.map((option) => option.label), ["720p · 1.5 Mbit/s"]);
  const dashPlan = (await dash.options[0].resolve()).plan;
  assert.deepEqual(dashPlan.tracks.map((track) => track.type), ["video", "audio"]);
  assert.equal(dashPlan.tracks[0].segments[1].url, "https://cdn.example/d/seg-v1-2.m4s");
  const videoOnly = await StreamPage.loadDashSource(
    fakeFetcher({ "https://cdn.example/d/v.mpd": mpd.replace(/<AdaptationSet contentType="audio">[\s\S]*?<\/AdaptationSet>/, "") }),
    "https://cdn.example/d/v.mpd"
  );
  assert.equal((await videoOnly.options[0].resolve()).plan.tracks[0].type, "muxed", "A lone representation keeps any audio it carries");

  // --- Launcher --------------------------------------------------------------------

  function fakeBrowser(frames, options) {
    const settings = options || {};
    const calls = { executeScript: [], set: [], removed: [], created: [] };
    return {
      calls,
      scripting: {
        async executeScript(details) {
          calls.executeScript.push(details);
          if (details.target.allFrames && settings.allFramesFails) {
            throw new Error("Missing host permission for a frame");
          }
          if (settings.scriptFails) {
            throw new Error("Missing host permission for the tab");
          }
          return frames;
        }
      },
      storage: { session: {
        async set(value) {
          calls.set.push(value);
        },
        async remove(key) {
          calls.removed.push(key);
        }
      } },
      tabs: {
        async create(properties) {
          calls.created.push(properties);
          if (settings.createFails) {
            throw new Error("No window");
          }
          return { id: 99 };
        }
      },
      runtime: { getURL: (value) => `moz-extension://id/${value}` }
    };
  }
  const frames = [
    { result: { topFrame: true, pageUrl: "https://site.example/watch", pageTitle: "Watch", candidates: [{ url: "https://cdn.example/a.m3u8", kind: "hls" }] } },
    { result: { topFrame: false, pageUrl: "https://embed.example/p", pageTitle: "Player", candidates: [{ url: "https://cdn.example/a.m3u8", kind: "hls" }, { url: "https://cdn.example/b.mpd", kind: "dash" }, { url: "ftp://x/y.m3u8", kind: "hls" }] } },
    { result: null }, null
  ];
  const browser = fakeBrowser(frames);
  const opened = await Launcher.openStreamPage({
    browser, tabId: 5, windowId: 3, incognito: true, pageUrl: "https://site.example/watch", pageTitle: "Watch", folder: "Videos",
    crypto: { randomUUID: () => "11111111-2222-3333-4444-555555555555" }
  });
  assert.deepEqual(opened, { jobId: "11111111-2222-3333-4444-555555555555", candidates: 2 });
  assert.equal(browser.calls.executeScript[0].target.allFrames, true);
  assert.equal(typeof browser.calls.executeScript[0].func, "function");
  const stored = browser.calls.set[0]["streamJobRequest:11111111-2222-3333-4444-555555555555"];
  assert.equal(stored.incognito, true);
  assert.equal(stored.tabId, 5);
  assert.deepEqual(stored.candidates, [{ url: "https://cdn.example/a.m3u8", kind: "hls" }, { url: "https://cdn.example/b.mpd", kind: "dash" }]);
  assert.deepEqual(browser.calls.created, [{ url: "moz-extension://id/stream/stream.html?job=11111111-2222-3333-4444-555555555555", active: true, windowId: 3 }]);
  assert.doesNotThrow(() => StreamPage.validateJobRequest(stored));

  const partial = fakeBrowser([frames[0]], { allFramesFails: true });
  assert.equal((await Launcher.scanTab(partial, 5)).candidates.length, 1, "A frame that cannot be inspected does not hide the page's own streams");
  assert.equal(partial.calls.executeScript.length, 2);
  const blocked = await Launcher.scanTab(fakeBrowser([], { scriptFails: true }), 5);
  assert.deepEqual(blocked, {
    candidates: [], pageUrl: "", pageTitle: "", inspected: false, caught: 0,
    media: { title: "", poster: "", durationSeconds: 0, width: 0, height: 0, items: [] }
  });
  assert.equal((await Launcher.scanTab(fakeBrowser(frames), undefined)).inspected, false);
  const failing = fakeBrowser(frames, { createFails: true });
  await assert.rejects(Launcher.openStreamPage({ browser: failing, tabId: 5, incognito: false }), /No window/);
  assert.equal(failing.calls.removed.length, 1, "A request whose page could not open is removed again");
  assert.equal(/^[a-z0-9-]{8,80}$/i.test(Launcher.createJobId({ getRandomValues: (array) => array.fill(7) })), true);

  // --- Detector (runs inside the page) ---------------------------------------------

  function detect(documentFake, entries, href) {
    const context = {
      URL,
      document: { baseURI: href, title: "T", ...documentFake },
      performance: { getEntriesByType: () => entries },
      location: { href }
    };
    context.window = context;
    context.top = context;
    vm.createContext(context);
    // The function is injected as source text, so it may not rely on anything
    // outside its own body.
    const source = require("../extension/shared/stream-detect.js").toString();
    return JSON.parse(JSON.stringify(vm.runInContext(`(${source})()`, context)));
  }
  const element = (attributes) => ({ getAttribute: (name) => (name in attributes ? attributes[name] : null) });
  const detected = detect({
    querySelectorAll: () => [
      element({ src: "/video/master.m3u8?x=1#frag" }),
      element({ src: "blob:https://site.example/1234" }),
      element({ src: "/play?id=5", type: "application/dash+xml" }),
      element({ href: "https://user:pw@cdn.example/a.m3u8" }),
      element({ href: "javascript:alert(1)//.m3u8" }),
      element({ "data-hls": "//cdn.example/live/index" }),
      element({ src: "/video.mp4" })
    ]
  }, [
    { name: "https://cdn.example/seg1.ts" }, { name: "https://cdn.example/hidden/playlist.m3u8?token=1" },
    { name: "data:application/vnd.apple.mpegurl,x" }, { name: 5 }
  ], "https://site.example/watch");
  assert.deepEqual(detected.candidates, [
    { url: "https://site.example/video/master.m3u8?x=1", kind: "hls" },
    { url: "https://site.example/play?id=5", kind: "dash" },
    { url: "https://cdn.example/live/index", kind: "hls" },
    { url: "https://cdn.example/hidden/playlist.m3u8?token=1", kind: "hls" }
  ]);
  assert.equal(detected.topFrame, true);
  assert.equal(detected.pageUrl, "https://site.example/watch");
  const flood = detect(
    { querySelectorAll: () => Array.from({ length: 10000 }, (_value, index) => element({ src: `/s/${index}.m3u8` })) },
    [],
    "https://site.example/"
  );
  assert.equal(flood.candidates.length, 24, "The number of candidates is bounded");
  const broken = detect({ querySelectorAll: () => {
    throw new Error("detached");
  } }, [{ name: "https://cdn.example/x.mpd" }], "https://site.example/");
  assert.deepEqual(broken.candidates, [{ url: "https://cdn.example/x.mpd", kind: "dash" }]);

  // What the page says about its video travels with the candidates.
  const metas = {
    'meta[property="og:title"]': element({ content: "A Slow Summer" }),
    'meta[property="og:image"]': element({ content: "/poster.jpg#top" }),
    'meta[property="video:duration"]': element({ content: "96" })
  };
  const videoElement = (attributes, facts) => ({
    ...element(attributes),
    currentSrc: facts.currentSrc || "",
    duration: facts.duration,
    videoWidth: facts.width || 0,
    videoHeight: facts.height || 0,
    querySelectorAll: () => (facts.sources || []).map((src) => element({ src })),
    getBoundingClientRect: () => ({ width: facts.boxWidth || 0, height: facts.boxHeight || 0 })
  });
  const videos = [
    videoElement({ src: "/video/master.m3u8", poster: "thumb.jpg" }, { duration: 95.5, width: 1920, height: 1080, boxWidth: 640, boxHeight: 360 }),
    videoElement({ poster: "javascript:alert(1)" }, { duration: NaN, sources: ["/other/list.mpd"], boxWidth: 1280, boxHeight: 720 }),
    // No poster and nothing known yet: it must not replace what the page says.
    videoElement({ src: "/video/later.m3u8" }, { duration: NaN, boxWidth: 1920, boxHeight: 1080 }),
    videoElement({}, { currentSrc: "blob:https://site.example/1", duration: 12, boxWidth: 100, boxHeight: 50 })
  ];
  const described = detect({
    querySelector: (selector) => metas[selector] || null,
    querySelectorAll: (selector) => (selector === "video" ? videos : [element({ src: "/video/master.m3u8" }), element({ src: "/other/list.mpd" })])
  }, [], "https://site.example/watch");
  assert.deepEqual(described.media, {
    title: "A Slow Summer",
    poster: "https://site.example/thumb.jpg",
    durationSeconds: 95.5,
    items: [
      { url: "https://site.example/video/master.m3u8", poster: "https://site.example/thumb.jpg", durationSeconds: 95.5, width: 1920, height: 1080 },
      { url: "https://site.example/other/list.mpd", poster: "", durationSeconds: 0, width: 0, height: 0 }
    ]
  }, "The largest video that says anything describes the page; a video that names a stream describes that stream");
  const plain = detect({ querySelector: (selector) => metas[selector] || null, querySelectorAll: () => [] }, [], "https://site.example/watch");
  assert.deepEqual(plain.media, { title: "A Slow Summer", poster: "https://site.example/poster.jpg", durationSeconds: 96, items: [] });
  const bare = detect({
    querySelector: (selector) => metas[selector] || null,
    querySelectorAll: (selector) => (selector === "video"
      ? [videoElement({ src: "/video/master.m3u8" }, { duration: NaN, boxWidth: 640, boxHeight: 360 })]
      : [element({ src: "/video/master.m3u8" })])
  }, [], "https://site.example/watch");
  assert.deepEqual(bare.media, {
    title: "A Slow Summer", poster: "https://site.example/poster.jpg", durationSeconds: 96,
    items: [{ url: "https://site.example/video/master.m3u8", poster: "", durationSeconds: 0, width: 0, height: 0 }]
  }, "A video without a poster has none: the page's address is not a picture");
  assert.deepEqual(detected.media, { title: "", poster: "", durationSeconds: 0, items: [] }, "A document that cannot be asked keeps the streams it found");

  // --- The page's list of videos -------------------------------------------------------

  // A page signs the addresses of its streams again and again: the list
  // behind a quality is recognised all the same, and another scan renews the
  // address of a known video instead of listing it twice.
  function fakeNode() {
    const node = {
      dataset: {}, listeners: {}, hidden: false, disabled: false, value: "", textContent: "", className: "",
      append() {}, prepend() {}, replaceChildren() {}, remove() {}, setAttribute() {}, removeAttribute() {}, hasAttribute: () => true,
      addEventListener: (name, listener) => { node.listeners[name] = listener; }
    };
    return node;
  }
  const FILM = "https://cdn.example/film";
  const nodes = new Map();
  const readAddresses = [];
  const signedList = (token) => [{ url: `${FILM}/master.m3u8?token=${token}`, kind: "hls" }, { url: `${FILM}/high.m3u8?token=p${token}`, kind: "hls" }];
  const listPage = await StreamPage.initializeStreamPage({
    browser: {
      storage: { session: {
        get: async (key) => ({ [key]: { createdAt: Date.now(), incognito: false, tabId: 5, pageUrl: "https://site.example/watch", candidates: signedList(1) } }),
        remove: async () => undefined
      } },
      permissions: { contains: async () => true },
      scripting: { executeScript: async () => [{ result: { topFrame: true, pageUrl: "https://site.example/watch", candidates: signedList(2) } }] }
    },
    document: {
      title: "Streaming video",
      createElement: fakeNode,
      getElementById: (id) => nodes.get(id) || nodes.set(id, fakeNode()).get(id)
    },
    location: { href: "moz-extension://id/stream/stream.html?job=11111111-2222-3333" },
    navigator: {},
    window: {
      fetch: async (url) => {
        readAddresses.push(url);
        return new Response(url.includes("master")
          ? "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nhigh.m3u8?token=server\n"
          : "#EXTM3U\n#EXTINF:4,\ns1.ts\n#EXT-X-ENDLIST\n");
      }
    }
  });
  const listed = () => listPage.state.sources.map((source) => [source.url, source.state, source.covered]);
  assert.deepEqual(listed(), [[`${FILM}/master.m3u8?token=1`, "ready", false], [`${FILM}/high.m3u8?token=p1`, "ready", true]]);
  readAddresses.length = 0;
  await nodes.get("rescan-button").listeners.click();
  // The list of qualities, its best quality and that quality on its own.
  for (let turn = 0; turn < 400 && (readAddresses.length < 3 || listPage.state.sources.some((source) => source.state !== "ready")); turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.deepEqual(listed(), [[`${FILM}/master.m3u8?token=2`, "ready", false], [`${FILM}/high.m3u8?token=p2`, "ready", true]]);
  assert.equal(readAddresses.includes(`${FILM}/master.m3u8?token=2`), true, "The new address is read: the old one may have expired");
  assert.equal(listPage.addSource({ url: `${FILM}/master.m3u8?token=2`, kind: "hls" }), null, "Nothing new is not read again");
  assert.equal(listPage.addSource({ url: `${FILM}/master.m3u8?token=3`, kind: "hls", manual: true }).manual, true, "A pasted address is taken as it is");

  // --- Scratch file cleanup ----------------------------------------------------------

  assert.equal(Cleanup.isScratchName("stream-3f6c1f0e-1.part"), true);
  for (const name of ["stream-.part/../x", "other.part", "stream-a.txt", "stream-a b.part", `stream-${"a".repeat(200)}.part`, 5]) {
    assert.equal(Cleanup.isScratchName(name), false, String(name));
  }
  function fakeNavigator(names, heldLocks) {
    const removed = [];
    return {
      removed,
      storage: {
        async getDirectory() {
          return {
            async *keys() {
              yield* names;
            },
            async removeEntry(name) {
              removed.push(name);
            }
          };
        }
      },
      locks: {
        async request(name, options, callback) {
          assert.equal(options.ifAvailable, true);
          return callback(heldLocks.has(name) ? null : { name });
        }
      }
    };
  }
  const navigatorFake = fakeNavigator(
    ["stream-dead-1.part", "stream-live-1.part", "notes.txt", "stream-x.tmp"],
    new Set([Cleanup.lockName("stream-live-1.part")])
  );
  assert.deepEqual(await Cleanup.removeOrphanedScratchFiles({ navigator: navigatorFake }), ["stream-dead-1.part"]);
  assert.deepEqual(navigatorFake.removed, ["stream-dead-1.part"], "Only unowned scratch files are deleted");
  assert.deepEqual(await Cleanup.removeOrphanedScratchFiles({ navigator: {} }), []);
  assert.deepEqual(await Cleanup.removeOrphanedScratchFiles({
    navigator: { locks: { request() {} }, storage: { getDirectory: async () => {
      throw new DOMException("Security error", "SecurityError");
    } } }
  }), [], "Private windows have no scratch storage to clean");

  console.log("All Streaming video page, launcher, detector and cleanup checks passed.");
  require("./support/finished.cjs")();
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
