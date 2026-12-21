"use strict";

const assert = require("assert").strict;
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const Streams = require("../extension/shared/streams.js");
const Hls = require("../extension/shared/hls.js");

const browserContext = { URL };
vm.createContext(browserContext);
for (const file of ["streams.js", "hls.js"]) {
  vm.runInContext(
    fs.readFileSync(path.resolve(__dirname, "../extension/shared", file), "utf8"),
    browserContext
  );
}
assert.equal(typeof browserContext.AnyDownloadHls.parsePlaylist, "function", "The browser build must expose AnyDownloadHls");
assert.equal(typeof browserContext.AnyDownloadStreams.validatePlan, "function", "The browser build must expose AnyDownloadStreams");

function code(callback) {
  try {
    callback();
  } catch (error) {
    assert.equal(error instanceof Streams.StreamError, true, `Expected a StreamError, got ${error && error.stack}`);
    return error.code;
  }
  return "no error";
}

const BASE = "https://cdn.example/video/master.m3u8?token=abc";

// --- Streams: URL and plan validation -------------------------------------

assert.equal(Streams.resolveHttpUrl("seg/1.ts", BASE), "https://cdn.example/video/seg/1.ts");
assert.equal(Streams.resolveHttpUrl("https://a.example/x#frag"), "https://a.example/x");
for (const hostile of [
  "javascript:alert(1)", "data:video/mp4;base64,AAAA", "file:///etc/passwd", "blob:https://a.example/1",
  "moz-extension://abc/x.ts", "https://user:pass@a.example/x.ts", "ftp://a.example/x.ts",
  " https://a.example/x.ts", "https://a.example/x .ts", "", `https://a.example/${"a".repeat(20000)}`
]) {
  assert.equal(code(() => Streams.resolveHttpUrl(hostile, BASE)), "invalid", `URL must be rejected: ${hostile.slice(0, 40)}`);
}
assert.equal(code(() => Streams.resolveHttpUrl(null)), "invalid");
assert.equal(code(() => Streams.byteRange(5, 4)), "invalid");
assert.equal(code(() => Streams.byteRange(-1, 4)), "invalid");
assert.equal(code(() => Streams.byteRange(0, Number.MAX_SAFE_INTEGER + 1)), "invalid");
assert.equal(code(() => Streams.byteRange(0, 64 * 1024 * 1024)), "too-large");
assert.deepEqual(Streams.byteRange(10, 19), { start: 10, end: 19 });

assert.equal(Streams.manifestKind("https://a.example/x/index.m3u8?x=1"), "hls");
assert.equal(Streams.manifestKind("https://a.example/x/manifest.mpd"), "dash");
assert.equal(Streams.manifestKind("https://a.example/api/play", "application/vnd.apple.mpegURL; charset=utf-8"), "hls");
assert.equal(Streams.manifestKind("https://a.example/api/play", "application/dash+xml"), "dash");
assert.equal(Streams.manifestKind("https://a.example/video.mp4"), "");
assert.equal(Streams.manifestKind("not a url"), "");
assert.deepEqual(
  Streams.normalizeCandidates([
    "https://a.example/1.m3u8", { url: "https://a.example/1.m3u8" }, { url: "https://a.example/play", kind: "dash" },
    "javascript:1", { url: "https://a.example/video.mp4" }, null, 7
  ]),
  [{ url: "https://a.example/1.m3u8", kind: "hls" }, { url: "https://a.example/play", kind: "dash" }]
);
assert.equal(
  Streams.normalizeCandidates(Array.from({ length: 100 }, (_value, index) => `https://a.example/${index}.m3u8`)).length,
  Streams.LIMITS.MAX_CANDIDATES
);
assert.equal(Streams.qualityLabel({ height: 1080, frameRate: 60, bandwidth: 6200000 }), "1080p60 · 6.2 Mbit/s");
assert.equal(Streams.qualityLabel({ bandwidth: 128000 }), "128 kbit/s");
assert.equal(Streams.qualityLabel({}), "Default quality");
assert.equal(Streams.formatDuration(3725), "1:02:05");
assert.equal(Streams.formatDuration(59.6), "1:00");
assert.equal(Streams.formatBytes(1536), "1.5 KiB");

const segment = (index, extra) => ({ url: `https://cdn.example/s${index}.ts`, range: null, duration: 4, init: null, key: null, discontinuity: false, ...extra });
const validPlan = Streams.validatePlan({ kind: "hls", tracks: [{ type: "muxed", container: "ts", segments: [segment(1), segment(2)] }] });
assert.equal(validPlan.durationSeconds, 8);
assert.equal(Object.isFrozen(validPlan.tracks[0].segments), true);
assert.equal(code(() => Streams.validatePlan(null)), "invalid");
assert.equal(code(() => Streams.validatePlan({ kind: "rtmp", tracks: [] })), "invalid");
assert.equal(code(() => Streams.validatePlan({ kind: "hls", tracks: [] })), "unsupported");
assert.equal(code(() => Streams.validatePlan({ kind: "hls", tracks: [{ type: "muxed", segments: [] }] })), "invalid");
assert.equal(code(() => Streams.validatePlan({ kind: "hls", tracks: [{ type: "data", segments: [segment(1)] }] })), "invalid");
assert.equal(code(() => Streams.validatePlan({ kind: "hls", tracks: [{ type: "muxed", segments: [segment(1, { url: "data:x" })] }] })), "invalid");
assert.equal(code(() => Streams.validatePlan({ kind: "hls", tracks: [{ type: "muxed", segments: [segment(1, { duration: NaN })] }] })), "invalid");
assert.equal(code(() => Streams.validatePlan({ kind: "hls", tracks: [{ type: "muxed", segments: [segment(1, { key: { url: "https://k.example/k", iv: "zz" } })] }] })), "invalid");
assert.equal(code(() => Streams.validatePlan({ kind: "hls", tracks: [{ type: "muxed", segments: [segment(1, { duration: 5 * 3600 })] }] })), "invalid");
assert.equal(code(() => Streams.validatePlan({
  kind: "hls",
  tracks: [{ type: "muxed", segments: Array.from({ length: 5000 }, (_value, index) => segment(index, { duration: 3 })) }]
})), "too-large", "Total duration above four hours is refused");
assert.equal(code(() => Streams.validatePlan({
  kind: "hls",
  tracks: [{ type: "muxed", segments: Array.from({ length: Streams.LIMITS.MAX_SEGMENTS + 1 }, (_value, index) => segment(index, { duration: 0.1 })) }]
})), "too-large");
assert.equal(code(() => Streams.validatePlan({
  kind: "hls",
  tracks: [
    { type: "video", segments: [segment(1)] }, { type: "muxed", segments: [segment(2)] }
  ]
})), "unsupported", "Two video tracks are refused");
assert.equal(code(() => Streams.validatePlan({
  kind: "hls",
  tracks: [{
    type: "muxed",
    segments: Array.from({ length: Streams.LIMITS.MAX_KEYS + 1 }, (_value, index) =>
      segment(index, { key: { url: `https://k.example/${index}`, iv: "0".repeat(32) } }))
  }]
})), "too-large", "The number of distinct keys is limited");
// A new key every few parts is ordinary for a long video.
assert.equal(Streams.validatePlan({
  kind: "hls",
  tracks: [{
    type: "muxed",
    segments: Array.from({ length: 400 }, (_value, index) => segment(index, { key: { url: `https://k.example/${index}`, iv: "0".repeat(32) } }))
  }]
}).tracks[0].segments.length, 400);

// The signature of an address does not name the stream; the rest of the query does.
const FILM = "https://cdn.example/film/master.m3u8";
for (const signed of [
  `${FILM}?token=abc&expires=1800000000`, `${FILM}?Expires=1&Signature=x~y&Key-Pair-Id=K1`, `${FILM}?hdnts=st=1~exp=2~hmac=3`,
  `${FILM}?X-Amz-Date=1&X-Amz-Signature=2`, `${FILM}?sig=a%2Bb&e=1800000000`, `${FILM}?_HLS_msn=5&_HLS_part=2`
]) {
  assert.equal(Streams.manifestAddress(signed), FILM, signed);
  assert.equal(Streams.streamKey(signed), Streams.streamKey(FILM), signed);
}
for (const other of ["id=1", "e=4", "tokens=2", "v=1&lang=en", "q=a%20b+c"]) {
  assert.equal(Streams.manifestAddress(`${FILM}?${other}&token=1`), `${FILM}?${other}`, "Everything else in the query may name the video");
}
assert.deepEqual(
  Streams.normalizeCandidates([`${FILM}?id=1&sig=old`, `${FILM}?id=2&sig=old`, "https://cdn.example/b.mpd", `${FILM}?id=1&sig=new`]).map((item) => item.url),
  [`${FILM}?id=1&sig=new`, `${FILM}?id=2&sig=old`, "https://cdn.example/b.mpd"],
  "A stream that was signed again is listed once, with its newest address"
);
assert.equal(Streams.mediaFor({ items: [{ url: `${FILM}?sig=old`, durationSeconds: 12 }] }, `${FILM}?sig=new`).durationSeconds, 12);

// --- Attribute lists --------------------------------------------------------

assert.deepEqual(
  { ...Hls.parseAttributes('BANDWIDTH=1559508,CODECS="avc1.64001f,mp4a.40.2",RESOLUTION=1280x720, audio="grp"') },
  { BANDWIDTH: "1559508", CODECS: "avc1.64001f,mp4a.40.2", RESOLUTION: "1280x720", AUDIO: "grp" }
);
assert.equal(code(() => Hls.parseAttributes('URI="unterminated')), "invalid");
assert.equal(code(() => Hls.parseAttributes(Array.from({ length: 100 }, (_value, index) => `A${index}=1`).join(","))), "invalid");
assert.equal(Object.getPrototypeOf(Hls.parseAttributes("__proto__=1,A=2")), null, "Attribute maps have no prototype to pollute");

// --- Multivariant playlists ---------------------------------------------------

const master = Hls.parsePlaylist([
  "﻿#EXTM3U",
  "#EXT-X-VERSION:7",
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,CHANNELS="2",URI="audio/en.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Deutsch",LANGUAGE="de",URI="audio/de.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="muxed",NAME="Main",DEFAULT=YES',
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",URI="subs/en.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2",AUDIO="aud"',
  "360/index.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=5000000,AVERAGE-BANDWIDTH=4500000,RESOLUTION=1920x1080,FRAME-RATE=59.940,AUDIO="aud"',
  "https://other.example/1080/index.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,AUDIO="muxed"',
  "720/index.m3u8",
  '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=100000,URI="iframes.m3u8"',
  ""
].join("\r\n"), BASE);
assert.equal(master.type, "master");
assert.deepEqual(master.variants.map((variant) => variant.height), [1080, 720, 360], "Variants are sorted best first");
assert.equal(master.variants[0].url, "https://other.example/1080/index.m3u8");
assert.equal(master.variants[2].url, "https://cdn.example/video/360/index.m3u8");
assert.equal(master.variants[0].frameRate, 59.94);
assert.equal(master.audio.length, 3, "Only audio renditions are kept");
assert.equal(Hls.audioForVariant(master, master.variants[0]).url, "https://cdn.example/video/audio/en.m3u8");
assert.equal(Hls.audioForVariant(master, master.variants[0], "DE").name, "Deutsch");
assert.equal(Hls.audioForVariant(master, master.variants[1]), null, "A rendition without a URI is muxed");
assert.equal(Hls.audioForVariant(master, { audioGroup: "missing" }), null);
assert.equal(Hls.audioForVariant(master, { audioGroup: "" }), null);
// A quality that is only sound is its own audio: nothing is added to it.
const soundOnly = Hls.parsePlaylist([
  "#EXTM3U",
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=YES,URI="en.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2",AUDIO="aud"', "360.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=96000,AUDIO="aud"', "en.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS="mp4a.40.5",AUDIO="aud"', "low.m3u8"
].join("\n"), BASE);
assert.deepEqual(soundOnly.variants.map((variant) => Boolean(Hls.audioForVariant(soundOnly, variant))), [true, false, false]);

assert.equal(code(() => Hls.parsePlaylist("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\njavascript:alert(1)\n", BASE)), "invalid");
assert.equal(code(() => Hls.parsePlaylist("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n", BASE)), "invalid", "A variant without a URI is not playable");
assert.equal(code(() => Hls.parsePlaylist(
  '#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://key",KEYFORMAT="com.apple.streamingkeydelivery"\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8\n',
  BASE
)), "drm");
assert.equal(code(() => Hls.parsePlaylist(
  `#EXTM3U\n${Array.from({ length: 400 }, (_value, index) => `#EXT-X-STREAM-INF:BANDWIDTH=${index + 1}\nv${index}.m3u8`).join("\n")}\n`,
  BASE
)), "too-large");
assert.equal(
  Hls.parsePlaylist(
    `#EXTM3U\n${Array.from({ length: 100 }, (_value, index) => `#EXT-X-STREAM-INF:BANDWIDTH=${index + 1}\nv${index}.m3u8`).join("\n")}\n`,
    BASE
  ).variants.length,
  Streams.LIMITS.MAX_VARIANTS
);

// --- Media playlists ----------------------------------------------------------

const vod = Hls.parsePlaylist([
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  "#EXT-X-TARGETDURATION:4",
  "#EXT-X-MEDIA-SEQUENCE:7",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  "#EXTINF:4.000000,",
  "seg000.ts",
  "#EXTINF:4.000000,title, with comma",
  "seg001.ts?x=1",
  "#EXT-X-DISCONTINUITY",
  "#EXTINF:2.5,",
  "seg002.ts",
  "#EXT-X-GAP",
  "#EXTINF:4,",
  "missing.ts",
  "#EXT-X-ENDLIST"
].join("\n"), BASE);
assert.equal(vod.type, "media");
assert.equal(vod.live, false);
assert.equal(vod.container, "ts");
assert.equal(vod.segments.length, 3, "Gap segments are skipped");
assert.equal(vod.durationSeconds, 10.5);
assert.equal(vod.segments[1].url, "https://cdn.example/video/seg001.ts?x=1");
assert.deepEqual(vod.segments.map((item) => item.discontinuity), [false, false, true]);
const vodPlan = Hls.buildPlan(vod, null);
assert.equal(vodPlan.tracks.length, 1);
assert.equal(vodPlan.tracks[0].type, "muxed");

const live = Hls.parsePlaylist("#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nlive1.ts\n", BASE);
assert.equal(live.live, true);
assert.equal(code(() => Hls.buildPlan(live, null)), "live");

const fmp4 = Hls.parsePlaylist([
  "#EXTM3U",
  "#EXT-X-TARGETDURATION:6",
  '#EXT-X-MAP:URI="main.mp4",BYTERANGE="720@0"',
  "#EXTINF:6,",
  "#EXT-X-BYTERANGE:1000@720",
  "main.mp4",
  "#EXTINF:6,",
  "#EXT-X-BYTERANGE:500",
  "main.mp4",
  "#EXTINF:6,",
  "#EXT-X-BYTERANGE:300",
  "other.mp4",
  '#EXT-X-MAP:URI="init2.mp4"',
  "#EXTINF:6,",
  "next.m4s",
  "#EXT-X-ENDLIST"
].join("\n"), BASE);
assert.equal(fmp4.container, "fmp4");
assert.deepEqual(fmp4.segments[0].init, { url: "https://cdn.example/video/main.mp4", range: { start: 0, end: 719 }, key: null });
assert.deepEqual(fmp4.segments[0].range, { start: 720, end: 1719 });
assert.deepEqual(fmp4.segments[1].range, { start: 1720, end: 2219 }, "A range without an offset continues the previous one");
assert.deepEqual(fmp4.segments[2].range, { start: 0, end: 299 }, "An implicit offset restarts for a different resource");
assert.deepEqual(fmp4.segments[3].init, { url: "https://cdn.example/video/init2.mp4", range: null, key: null });
assert.equal(fmp4.segments[3].range, null);
const audioMedia = Hls.parsePlaylist("#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\na1.aac\n#EXT-X-ENDLIST\n", BASE);
assert.equal(audioMedia.container, "unknown");
const twoTrackPlan = Hls.buildPlan(fmp4, audioMedia);
assert.deepEqual(twoTrackPlan.tracks.map((track) => track.type), ["video", "audio"]);
assert.equal(twoTrackPlan.tracks[0].segments[0].init, twoTrackPlan.tracks[0].segments[1].init, "Equal initialization sections share one object");

// AES-128 with explicit and sequence-derived IVs.
const aes = Hls.parsePlaylist([
  "#EXTM3U",
  "#EXT-X-MEDIA-SEQUENCE:258",
  '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x28591E2BCC54D2CE694122569514C9E9',
  "#EXTINF:4,",
  "a.ts",
  '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example/k2",KEYFORMAT="identity"',
  "#EXTINF:4,",
  "b.ts",
  "#EXTINF:4,",
  "c.ts",
  "#EXT-X-KEY:METHOD=NONE",
  "#EXTINF:4,",
  "d.ts",
  "#EXT-X-ENDLIST"
].join("\n"), BASE);
assert.equal(aes.encrypted, true);
assert.deepEqual(aes.segments[0].key, { url: "https://cdn.example/video/key.bin", iv: "28591e2bcc54d2ce694122569514c9e9" });
assert.deepEqual(aes.segments[1].key, { url: "https://keys.example/k2", iv: "00000000000000000000000000000103" });
assert.equal(aes.segments[2].key.iv, "00000000000000000000000000000104");
assert.equal(aes.segments[3].key, null);
assert.equal(Hls.buildPlan(aes, null).tracks[0].segments[0].key.iv.length, 32);

// A key in front of the initialization section covers it as well, when it
// names its IV: the section has no sequence number to derive one from.
const IV = "28591e2bcc54d2ce694122569514c9e9";
const encryptedInit = Hls.buildPlan(Hls.parsePlaylist([
  "#EXTM3U",
  '#EXT-X-MAP:URI="clear.mp4"', "#EXTINF:4,", "0.m4s",
  `#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x${IV}`, '#EXT-X-MAP:URI="init.mp4"', "#EXTINF:4,", "1.m4s",
  '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"', '#EXT-X-MAP:URI="init.mp4"', "#EXTINF:4,", "2.m4s",
  "#EXT-X-ENDLIST"
].join("\n"), BASE), null).tracks[0].segments;
assert.deepEqual(encryptedInit.map((item) => item.init.key), [null, { url: "https://cdn.example/video/key.bin", iv: IV }, null]);
assert.notEqual(encryptedInit[1].init, encryptedInit[2].init, "The same section with and without a key is not the same");

// DRM and unsupported encryption are refused before any segment is planned.
const keyCases = [
  ['METHOD=SAMPLE-AES,URI="skd://abc",KEYFORMAT="com.apple.streamingkeydelivery",KEYFORMATVERSIONS="1"', "drm"],
  ['METHOD=SAMPLE-AES-CTR,URI="data:text/plain;base64,AAAA",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"', "drm"],
  ['METHOD=SAMPLE-AES,URI="https://k.example/key",KEYFORMAT="com.microsoft.playready"', "drm"],
  ['METHOD=AES-128,URI="https://k.example/key",KEYFORMAT="com.widevine"', "drm"],
  ['METHOD=AES-128,URI="skd://abc"', "drm"],
  ['METHOD=AES-128,URI="data:application/octet-stream;base64,AAAA"', "drm"],
  ["METHOD=AES-128", "drm"],
  ['METHOD=SAMPLE-AES,URI="skd://abc"', "drm"],
  ['METHOD=SAMPLE-AES,URI="https://k.example/key"', "unsupported"],
  ['METHOD=SAMPLE-AES-CTR,URI="key.bin",KEYFORMAT="identity"', "unsupported"],
  ['METHOD=AES-256-GCM,URI="key.bin"', "unsupported"],
  ['METHOD=AES-128,URI="key.bin",IV=0xZZ', "invalid"],
  ['METHOD=AES-128,URI="key.bin",IV=28591e2b', "invalid"]
];
for (const [attributes, expected] of keyCases) {
  assert.equal(
    code(() => Hls.parsePlaylist(`#EXTM3U\n#EXT-X-KEY:${attributes}\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST\n`, BASE)),
    expected,
    attributes
  );
}

// Variables.
const withVariables = Hls.parsePlaylist(
  '#EXTM3U\n#EXT-X-DEFINE:NAME="host",VALUE="media.example"\n#EXTINF:4,\nhttps://{$host}/a.ts\n#EXT-X-ENDLIST\n',
  BASE
);
assert.equal(withVariables.segments[0].url, "https://media.example/a.ts");
assert.equal(code(() => Hls.parsePlaylist("#EXTM3U\n#EXTINF:4,\nhttps://{$missing}/a.ts\n#EXT-X-ENDLIST\n", BASE)), "unsupported");
assert.equal(code(() => Hls.parsePlaylist('#EXTM3U\n#EXT-X-DEFINE:IMPORT="token"\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST\n', BASE)), "unsupported");
const variableKey = Hls.parsePlaylist([
  "#EXTM3U", '#EXT-X-DEFINE:QUERYPARAM="token"', '#EXT-X-DEFINE:NAME="iv",VALUE="0x01"',
  '#EXT-X-KEY:METHOD=AES-128,URI="k.bin?t={$token}",IV={$iv}', "#EXTINF:4,", "a.ts?t={$token}", "#EXT-X-ENDLIST"
].join("\n"), "https://cdn.example/v.m3u8?x=1&token=a+b%3D");
assert.equal(variableKey.segments[0].url, "https://cdn.example/a.ts?t=a+b=", "A value from the playlist's own address");
assert.deepEqual(variableKey.segments[0].key, { url: "https://cdn.example/k.bin?t=a+b=", iv: "1".padStart(32, "0") }, "Keys may use variables too");
assert.equal(code(() => Hls.parsePlaylist(
  '#EXTM3U\n#EXT-X-DEFINE:NAME="k",VALUE="skd:"\n#EXT-X-KEY:METHOD=AES-128,URI="{$k}//key"\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST\n', BASE
)), "drm", "A variable does not hide a key system");
assert.equal(code(() => Hls.parsePlaylist('#EXTM3U\n#EXT-X-DEFINE:QUERYPARAM="other"\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST\n', BASE)), "unsupported");

// A list that says it is complete needs no end mark; plain spaces in file
// names are read as what they are.
const complete = Hls.parsePlaylist("#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:4,\nmy video 0.ts\n", BASE);
assert.equal(complete.live, false);
assert.equal(Hls.buildPlan(complete, null).tracks[0].segments[0].url, "https://cdn.example/video/my%20video%200.ts");
assert.equal(Hls.parsePlaylist("#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXTINF:4,\na.ts\n", BASE).live, true);

// Malformed and hostile input.
assert.equal(code(() => Hls.parsePlaylist("<html>not a playlist</html>", BASE)), "invalid");
assert.equal(code(() => Hls.parsePlaylist("", BASE)), "invalid");
assert.equal(code(() => Hls.parsePlaylist(null, BASE)), "invalid");
assert.equal(code(() => Hls.parsePlaylist("#EXTM3U\n", BASE)), "invalid");
assert.equal(code(() => Hls.parsePlaylist("#EXTM3U\n#EXTINF:4,\na.ts\n", "file:///tmp/x.m3u8")), "invalid");
assert.equal(code(() => Hls.parsePlaylist(`#EXTM3U\n${"#".repeat(Streams.LIMITS.MAX_PLAYLIST_BYTES)}`, BASE)), "too-large");
// Long signed addresses make the list of a film several MiB large.
assert.equal(Hls.parsePlaylist(`#EXTM3U\n${Array.from({ length: 3000 }, (_value, index) =>
  `#EXTINF:4,\n${index}.ts?sig=${"s".repeat(1000)}`).join("\n")}\n#EXT-X-ENDLIST\n`, BASE).segments.length, 3000);
assert.equal(code(() => Hls.parsePlaylist(`#EXTM3U\n#EXTINF:4,\n${"a".repeat(30000)}.ts\n`, BASE)), "invalid");
assert.equal(code(() => Hls.parsePlaylist("#EXTM3U\n#EXTINF:abc,\na.ts\n", BASE)), "invalid");
assert.equal(code(() => Hls.parsePlaylist("#EXTM3U\n#EXTINF:-4,\na.ts\n", BASE)), "invalid");
assert.equal(code(() => Hls.parsePlaylist("#EXTM3U\n#EXTINF:1e99,\na.ts\n", BASE)), "invalid");
assert.equal(code(() => Hls.parsePlaylist("#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:99999999999999999999\n#EXTINF:4,\na.ts\n", BASE)), "invalid");
assert.equal(code(() => Hls.parsePlaylist("#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:-1\n#EXTINF:4,\na.ts\n", BASE)), "invalid");
assert.equal(code(() => Hls.parsePlaylist("#EXTM3U\n#EXTINF:4,\n#EXT-X-BYTERANGE:0@0\na.ts\n", BASE)), "invalid");
assert.equal(code(() => Hls.parsePlaylist("#EXTM3U\n#EXTINF:4,\n#EXT-X-BYTERANGE:abc\na.ts\n", BASE)), "invalid");
assert.equal(code(() => Hls.parsePlaylist("#EXTM3U\n#EXTINF:4,\n#EXT-X-BYTERANGE:99999999999@0\na.ts\n", BASE)), "too-large");
assert.equal(code(() => Hls.parsePlaylist("#EXTM3U\n#EXTINF:4,\n#EXT-X-BYTERANGE:10@9007199254740993\na.ts\n", BASE)), "invalid");
assert.equal(code(() => Hls.parsePlaylist('#EXTM3U\n#EXT-X-MAP:BYTERANGE="10@0"\n#EXTINF:4,\na.m4s\n', BASE)), "invalid");
assert.equal(code(() => Hls.parsePlaylist('#EXTM3U\n#EXT-X-MAP:URI="file:///etc/passwd"\n#EXTINF:4,\na.m4s\n', BASE)), "invalid");
assert.equal(code(() => Hls.parsePlaylist('#EXTM3U\n#EXT-X-MAP:URI="init.mp4",BYTERANGE="9999999@0"\n#EXTINF:4,\na.m4s\n', BASE)), "too-large");
assert.equal(code(() => Hls.parsePlaylist("#EXTM3U\n#EXT-X-I-FRAMES-ONLY\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST\n", BASE)), "unsupported");
assert.equal(code(() => Hls.parsePlaylist("#EXTM3U\n#EXTINF:4,\nhttps://user:pw@cdn.example/a.ts\n", BASE)), "invalid");
assert.equal(code(() => Hls.parsePlaylist(
  `#EXTM3U\n${Array.from({ length: Streams.LIMITS.MAX_SEGMENTS + 1 }, (_value, index) => `#EXTINF:1,\n${index}.ts`).join("\n")}\n#EXT-X-ENDLIST\n`,
  BASE
)), "too-large");
assert.equal(code(() => Hls.buildPlan(master, null)), "invalid", "A multivariant playlist cannot be planned directly");

// A URI line without EXTINF is ignored rather than treated as a segment.
const stray = Hls.parsePlaylist("#EXTM3U\nstray.ts\n#EXTINF:4,\nreal.ts\n#EXT-X-ENDLIST\n", BASE);
assert.deepEqual(stray.segments.map((item) => item.url), ["https://cdn.example/video/real.ts"]);

// Linear-time behaviour on a pathological attribute list.
const started = Date.now();
assert.equal(code(() => Hls.parsePlaylist(`#EXTM3U\n#EXT-X-KEY:${"A=1,".repeat(5000)}\n#EXTINF:4,\na.ts\n`, BASE)), "invalid");
assert.equal(Date.now() - started < 1000, true, "Hostile attribute lists are handled quickly");

console.log("All HLS playlist and stream plan checks passed.");
