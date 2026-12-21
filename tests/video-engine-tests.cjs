"use strict";

const assert = require("assert").strict;
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const Streams = require("../extension/shared/streams.js");
const Formats = require("../extension/engine/formats.js");
const EnginePage = require("../extension/engine/engine-page.js");
const Fetcher = require("../scripts/fetch-video-engine.cjs");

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

// --- Browser globals -----------------------------------------------------------

const browserContext = { URL };
vm.createContext(browserContext);
for (const file of ["shared/streams.js", "shared/hls.js", "engine/formats.js", "engine/engine-page.js"]) {
  vm.runInContext(fs.readFileSync(path.join(root, "extension", file), "utf8"), browserContext);
}
assert.equal(typeof browserContext.AnyDownloadEngineFormats.sourcesFromInfo, "function");
assert.equal(typeof browserContext.AnyDownloadVideoEnginePage.attach, "function");

// --- yt-dlp formats to download choices ----------------------------------------

const youtubeLike = {
  title: "A ‮video\u0000 title",
  extractor_key: "Youtube",
  webpage_url: "https://www.youtube.com/watch?v=abc",
  duration: 212,
  formats: [
    { format_id: "sb0", protocol: "mhtml", ext: "mhtml", url: "https://i.ytimg.com/sb/abc/storyboard.jpg", vcodec: "none", acodec: "none" },
    { format_id: "139", protocol: "https", ext: "m4a", url: "https://r1.googlevideo.com/a139", vcodec: "none", acodec: "mp4a.40.5", abr: 48, language_preference: -1 },
    { format_id: "140", protocol: "https", ext: "m4a", url: "https://r1.googlevideo.com/a140", vcodec: "none", acodec: "mp4a.40.2", abr: 129, language_preference: -1 },
    { format_id: "140-dub", protocol: "https", ext: "m4a", url: "https://r1.googlevideo.com/a140dub", vcodec: "none", acodec: "mp4a.40.2", abr: 160, language_preference: -10 },
    { format_id: "251", protocol: "https", ext: "webm", url: "https://r1.googlevideo.com/a251", vcodec: "none", acodec: "opus", abr: 140, language_preference: -1 },
    { format_id: "18", protocol: "https", ext: "mp4", url: "https://r1.googlevideo.com/v18", vcodec: "avc1.42001E", acodec: "mp4a.40.2", height: 360, width: 640, fps: 30, tbr: 500 },
    { format_id: "137", protocol: "https", ext: "mp4", url: "https://r1.googlevideo.com/v137", vcodec: "avc1.640028", acodec: "none", height: 1080, width: 1920, fps: 30, tbr: 4400,
      http_headers: { "User-Agent": "Mozilla/5.0 Test", Referer: "https://www.youtube.com/", "X-Evil": "1", Origin: "https://www.youtube.com\r\nX-Injected: 1" } },
    { format_id: "248", protocol: "https", ext: "webm", url: "https://r1.googlevideo.com/v248", vcodec: "vp09.00.40.08", acodec: "none", height: 1080, width: 1920, fps: 30, tbr: 2600 },
    { format_id: "drm", protocol: "https", ext: "mp4", url: "https://r1.googlevideo.com/drm", vcodec: "avc1", acodec: "none", height: 2160, has_drm: true },
    { format_id: "rtmp", protocol: "rtmp", ext: "flv", url: "rtmp://example/live", vcodec: "avc1", acodec: "mp4a" },
    { format_id: "js", protocol: "https", ext: "mp4", url: "javascript:alert(1)", vcodec: "avc1", acodec: "mp4a" },
    null
  ]
};
const [youtube] = Formats.sourcesFromInfo(youtubeLike);
assert.equal(youtube.title, "A  video  title", "Control and bidirectional characters are removed from titles");
assert.equal(youtube.extractor, "Youtube");
assert.equal(youtube.durationSeconds, 212);
assert.deepEqual(
  youtube.options.map((option) => option.label),
  ["1080p · 4.4 Mbit/s · avc1", "1080p · 2.6 Mbit/s · vp09", "360p · 500 kbit/s · avc1"],
  "Protected, non-http, storyboard and invalid formats are not offered; MP4 comes first"
);
const avc = youtube.options[0].spec;
assert.equal(avc.mode, "file");
assert.deepEqual(avc.files, [
  { url: "https://r1.googlevideo.com/v137", type: "video" },
  { url: "https://r1.googlevideo.com/a140", type: "audio" }
], "The original-language AAC track is paired with H.264, not the louder dub");
assert.deepEqual(youtube.options[1].spec.files[1], { url: "https://r1.googlevideo.com/a251", type: "audio" }, "Opus is paired with VP9");
assert.deepEqual(youtube.options[2].spec.files, [{ url: "https://r1.googlevideo.com/v18", type: "muxed" }]);
assert.equal(avc.userAgent, "Mozilla/5.0 Test");
assert.deepEqual(avc.ruleHeaders, { Referer: "https://www.youtube.com/" }, "Only Referer/Origin without line breaks become header rules");
assert.equal(youtube.options[0].suffix, "1080p");

// HLS renditions: an audio rendition often has no codec at all.
const [hls] = Formats.sourcesFromInfo({
  title: "HLS",
  formats: [
    { format_id: "audio", protocol: "m3u8_native", ext: "mp4", url: "https://cdn.example/a.m3u8", vcodec: "none", acodec: null },
    { format_id: "v", protocol: "m3u8_native", ext: "mp4", url: "https://cdn.example/v.m3u8", vcodec: "avc1.64001f", acodec: "none", height: 720, tbr: 1500 }
  ]
});
assert.deepEqual(hls.options[0].spec.playlists, [
  { url: "https://cdn.example/v.m3u8", type: "video" },
  { url: "https://cdn.example/a.m3u8", type: "audio" }
]);

// DASH fragments become a validated plan with an initialization section.
const fragments = (name) => [{ path: `init-${name}.m4s` }, { path: `${name}-1.m4s`, duration: 2 }, { url: `https://cdn.example/dash/${name}-2.m4s`, duration: 2 }];
const [dash] = Formats.sourcesFromInfo({
  title: "DASH",
  formats: [
    { format_id: "a", protocol: "http_dash_segments", ext: "m4a", url: "https://cdn.example/dash/manifest.mpd", fragment_base_url: "https://cdn.example/dash/", fragments: fragments("a"), vcodec: "none", acodec: "mp4a.40.2", abr: 128 },
    { format_id: "v", protocol: "http_dash_segments", ext: "mp4", url: "https://cdn.example/dash/manifest.mpd", fragment_base_url: "https://cdn.example/dash/", fragments: fragments("v"), vcodec: "avc1.64001f", acodec: "none", height: 480 },
    { format_id: "bad", protocol: "http_dash_segments", ext: "mp4", url: "https://cdn.example/dash/manifest.mpd", fragments: [{ path: "file:///etc/passwd" }, { url: "javascript:1", duration: 2 }], vcodec: "avc1", acodec: "none", height: 2160 },
    { format_id: "empty", protocol: "http_dash_segments", ext: "mp4", url: "https://cdn.example/dash/manifest.mpd", fragments: [], vcodec: "avc1", acodec: "none", height: 4320 }
  ]
});
assert.equal(dash.options.length, 1, "Formats with invalid or missing fragments are dropped");
const plan = dash.options[0].spec.plan;
assert.deepEqual(plan.tracks.map((track) => track.type), ["video", "audio"]);
assert.equal(plan.tracks[0].segments.length, 2);
assert.equal(plan.tracks[0].segments[0].url, "https://cdn.example/dash/v-1.m4s");
assert.deepEqual(plan.tracks[0].segments[0].init, { url: "https://cdn.example/dash/init-v.m4s", range: null, key: null });
assert.equal(plan.durationSeconds, 4);

// Generic single-file results and playlists.
const [plain] = Formats.sourcesFromInfo({ title: "Plain", url: "https://cdn.example/file.mp4", ext: "mp4" });
assert.deepEqual(plain.options[0].spec.files, [{ url: "https://cdn.example/file.mp4", type: "muxed" }]);
assert.equal(plain.options[0].label, "Default quality");
const playlist = Formats.sourcesFromInfo({
  _type: "playlist",
  entries: Array.from({ length: 9 }, (_value, index) => ({ title: `Entry ${index}`, url: `https://cdn.example/${index}.mp4`, ext: "mp4" }))
});
assert.equal(playlist.length, 5, "Playlists are capped");
const [audioOnly] = Formats.sourcesFromInfo({
  title: "Podcast",
  formats: [{ protocol: "https", url: "https://cdn.example/a.mp3", ext: "mp3", vcodec: "none", acodec: "mp3", abr: 128 }]
});
assert.deepEqual(audioOnly.options[0].spec.files, [{ url: "https://cdn.example/a.mp3", type: "audio" }]);
const [silent] = Formats.sourcesFromInfo({
  title: "Silent",
  formats: [{ protocol: "https", url: "https://cdn.example/v.mp4", ext: "mp4", vcodec: "avc1", acodec: "none", height: 720 }]
});
assert.match(silent.options[0].label, /no audio/);
assert.equal(
  Formats.sourcesFromInfo({
    title: "Many",
    formats: Array.from({ length: 300 }, (_value, index) => ({ protocol: "https", url: `https://cdn.example/${index}.mp4`, ext: "mp4", vcodec: "avc1", acodec: "mp4a", height: 100 + index, tbr: index }))
  })[0].options.length,
  40,
  "The number of choices is capped"
);

assert.equal(code(() => Formats.sourcesFromInfo(null)), "invalid");
assert.equal(code(() => Formats.sourcesFromInfo({ title: "Nothing", formats: [] })), "unsupported");
assert.equal(code(() => Formats.sourcesFromInfo({ title: "Protected", formats: [{ protocol: "https", url: "https://cdn.example/x.mp4", has_drm: true, vcodec: "avc1" }] })), "drm");
assert.equal(code(() => Formats.sourcesFromInfo({ _type: "playlist", entries: [] })), "unsupported");
assert.equal(Formats.normalizeFormat({ protocol: "https", url: "https://user:pw@cdn.example/x.mp4" }), null);
assert.equal(Formats.normalizeFormat({ protocol: "websocket_frag", url: "https://cdn.example/x" }), null);

// --- Header rules ----------------------------------------------------------------

assert.deepEqual(
  EnginePage.ruleHeaderList({ referer: "https://site.example/", ORIGIN: "https://site.example", Cookie: "a=1", "User-Agent": "x", Host: "evil", Referer2: "x", Origin2: "a\r\nb" }),
  [
    { header: "Referer", operation: "set", value: "https://site.example/" },
    { header: "Origin", operation: "set", value: "https://site.example" },
    { header: "Cookie", operation: "set", value: "a=1" }
  ],
  "Only Referer, Origin and Cookie can become request-header rules"
);
assert.deepEqual(EnginePage.ruleHeaderList({ Referer: "https://a.example/\r\nX: 1" }), []);

(async () => {
  const updates = [];
  const sessionRules = [];
  const fakeBrowser = {
    declarativeNetRequest: {
      async updateSessionRules(change) {
        updates.push(change);
        for (const rule of change.addRules || []) {
          sessionRules.push(rule);
        }
        for (const id of change.removeRuleIds || []) {
          const index = sessionRules.findIndex((rule) => rule.id === id);
          if (index !== -1) {
            sessionRules.splice(index, 1);
          }
        }
      },
      async getSessionRules() {
        return sessionRules.slice();
      }
    },
    tabs: { get: async (id) => (id === 7 ? {} : Promise.reject(new Error("No tab"))) }
  };
  const rules = EnginePage.createHeaderRules(fakeBrowser, 7);
  assert.equal(await rules.forUrl("https://site.example/api", { "User-Agent": "x" }), null, "No rule is created when nothing needs one");
  const id = await rules.forUrl("https://site.example/api?x=1", { Referer: "https://site.example/" });
  assert.equal(Number.isInteger(id) && id >= 1000000, true);
  assert.deepEqual(sessionRules[0].condition, { urlFilter: "|https://site.example/api?x=1", tabIds: [7], resourceTypes: ["xmlhttprequest", "media", "other"] });
  assert.equal(sessionRules[0].action.type, "modifyHeaders");
  const hostRule = await rules.forHosts(["https://a.cdn.example/1", "https://a.cdn.example/2", "https://b.cdn.example/1"], { Origin: "https://site.example" });
  assert.deepEqual(sessionRules[1].condition.requestDomains, ["a.cdn.example", "b.cdn.example"]);
  assert.deepEqual(sessionRules[1].condition.tabIds, [7], "Rules only ever apply to requests from the page's own tab");
  await rules.remove(id);
  await rules.remove(id);
  assert.deepEqual(sessionRules.map((rule) => rule.id), [hostRule]);
  // Rules of closed tabs are swept; rules of other features are left alone.
  sessionRules.push(
    { id: 1500000, condition: { tabIds: [99] } },
    { id: 1600000, condition: { tabIds: [7] } },
    { id: 5, condition: { tabIds: [99] } }
  );
  await rules.sweep();
  assert.deepEqual(sessionRules.map((rule) => rule.id).sort((a, b) => a - b), [5, hostRule, 1600000].sort((a, b) => a - b));
  await rules.removeAll();
  assert.equal(sessionRules.some((rule) => rule.id === hostRule), false);

  // Without the runtime files the engine panel never appears.
  assert.equal(await EnginePage.unavailableReason(
    { runtime: { getURL: (value) => `moz-extension://id/${value}` } },
    { fetch: async () => ({ ok: false }), WebAssembly: { Suspending() {} } }
  ), "missing");
  assert.equal(await EnginePage.unavailableReason(
    { runtime: { getURL: (value) => `moz-extension://id/${value}` } },
    { fetch: async () => ({ ok: true, json: async () => ({}) }), WebAssembly: {} }
  ), "old-firefox");
  assert.equal(await EnginePage.unavailableReason(
    { runtime: { getURL: (value) => `moz-extension://id/${value}` } },
    { fetch: async () => ({ ok: true, json: async () => ({}) }), WebAssembly: { Suspending() {} } }
  ), "");

  // --- Reproducible runtime -------------------------------------------------------

  const lock = Fetcher.readLock();
  assert.deepEqual(lock.components.map((component) => component.name), ["pyodide", "yt-dlp", "yt-dlp-ejs"]);
  for (const component of lock.components) {
    assert.match(component.url, /^https:\/\/(registry\.npmjs\.org|files\.pythonhosted\.org)\//, "Engine components come from official registries only");
    assert.equal(component.url.includes(component.version), true, `${component.name} must be pinned to a release`);
    assert.equal(typeof component.licence, "string");
  }
  assert.deepEqual(Fetcher.runtimeManifest(lock).wheels.map((name) => name.split("-")[0]), ["yt_dlp", "yt_dlp_ejs"]);
  const runtime = path.join(root, lock.target);
  if (fs.existsSync(runtime)) {
    assert.deepEqual(Fetcher.verifyInstalled(lock, runtime), [], "The installed engine must match video-engine.lock.json exactly");
    console.log("Installed video engine matches the lock file.");
  } else {
    console.log("Video engine runtime is not installed: checksum verification skipped.");
  }
  assert.match(fs.readFileSync(path.join(root, ".gitignore"), "utf8"), /^extension\/engine\/runtime\/$/m, "The runtime is installed, not committed");
  // `web-ext build` silently drops *.zip, *.xpi and dotfiles: nothing the
  // extension needs at run time may have such a name.
  const dropped = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(file);
      } else if (/\.(?:zip|xpi)$/i.test(entry.name) || (entry.name.startsWith(".") && entry.name !== ".DS_Store")) {
        dropped.push(path.relative(root, file));
      }
    }
  };
  walk(path.join(root, "extension"));
  assert.deepEqual(dropped, [], "Files web-ext would leave out of the package");
  assert.equal(Fetcher.runtimeManifest(lock).standardLibrary, "python_stdlib.bin");

  // The worker and sandbox never load code from the network.
  const worker = fs.readFileSync(path.join(root, "extension/engine/worker.js"), "utf8");
  assert.equal(/https?:\/\/(?!\$)[a-z0-9.-]+\.[a-z]{2,}/i.test(worker.replace(/\/\/.*$/gm, "")), false, "The worker must not reference remote hosts");
  assert.match(worker, /indexURL: RUNTIME_URL/);
  const sandbox = fs.readFileSync(path.join(root, "extension/engine/sandbox.js"), "utf8");
  assert.match(sandbox, /event\.source !== window\.parent/);
  assert.equal(/fetch\(|XMLHttpRequest|importScripts|browser\./.test(sandbox.replace(/\/\/.*$/gm, "")), false, "The sandbox has no network or extension API use");
  const bridge = fs.readFileSync(path.join(root, "extension/engine/bridge.py"), "utf8");
  assert.match(bridge, /'remote_components': \[\]/, "yt-dlp must not download solver components at runtime");
  assert.match(bridge, /'js_runtimes': \{\}/);

  console.log("All video engine checks passed.");
  require("./support/finished.cjs")();
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
