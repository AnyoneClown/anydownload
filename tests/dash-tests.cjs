"use strict";

const assert = require("assert").strict;
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const Streams = require("../extension/shared/streams.js");
const Dash = require("../extension/shared/dash.js");

const { LIMITS, StreamError } = Streams;
const MANIFEST_URL = "https://cdn.example.com/video/stream/manifest.mpd?token=abc";
const STREAM_BASE = "https://cdn.example.com/video/stream/";
// Invisible or look-alike characters are spelled out so the source stays ASCII.
const BYTE_ORDER_MARK = String.fromCharCode(0xfeff);
const RIGHT_TO_LEFT_OVERRIDE = String.fromCharCode(0x202e);
const ARABIC_DIGIT_FOUR = String.fromCharCode(0x664);

function throwsCode(action, code, message) {
  assert.throws(action, (error) => {
    assert.equal(error instanceof StreamError, true, `${message || code}: expected a StreamError, got ${error}`);
    assert.equal(error.code, code, `${message || code}: ${error.message}`);
    return true;
  }, message);
}

function close(actual, expected, message) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${message || "value"}: ${actual} != ${expected}`);
}

function mpd(body, attributes = "type=\"static\" mediaPresentationDuration=\"PT30S\"") {
  return `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" ${attributes}>
${body}
</MPD>`;
}

// One video representation whose segment information is `segmentXml`.
function videoMpd(segmentXml, attributes, representationAttributes = "") {
  return mpd(`<Period>
  <AdaptationSet mimeType="video/mp4" codecs="avc1.64001f">
    <Representation id="v1" bandwidth="1000000" width="1280" height="720" ${representationAttributes}>
      ${segmentXml}
    </Representation>
  </AdaptationSet>
</Period>`, attributes);
}

function videoSegments(segmentXml, attributes) {
  return Dash.parseMpd(videoMpd(segmentXml, attributes), MANIFEST_URL).video[0].track.segments;
}

function urlsOf(segments) {
  return segments.map((segment) => segment.url.replace(STREAM_BASE, ""));
}

// ---------------------------------------------------------------------------
// Module shape, in Node and as a classic browser script
// ---------------------------------------------------------------------------

assert.deepEqual(Object.keys(Dash).sort(), [
  "DASH_LIMITS",
  "buildPlan",
  "parseIsoDuration",
  "parseMpd",
  "parseXml",
  "resolveIndexedTrack",
  "segmentsFromSidx"
]);

const browserContext = { URL };
vm.createContext(browserContext);
for (const file of ["streams.js", "dash.js"]) {
  vm.runInContext(
    fs.readFileSync(path.resolve(__dirname, "../extension/shared", file), "utf8"),
    browserContext,
    { filename: file }
  );
}
assert.equal(typeof browserContext.AnyDownloadStreams.validatePlan, "function");
assert.equal(
  typeof browserContext.AnyDownloadDash.parseMpd,
  "function",
  "The browser build must expose AnyDownloadDash"
);

// ---------------------------------------------------------------------------
// XML reader
// ---------------------------------------------------------------------------

const xml = Dash.parseXml(`${BYTE_ORDER_MARK}<?xml version="1.0" encoding="UTF-8"?>
<!-- a leading comment with <tags>, -- dashes and & ampersands -->
<?stylesheet anything goes here?>
<ns:root xmlns:ns="urn:example" a="1" b='two "quoted" words' c="&lt;&amp;&gt;&quot;&apos;&#65;&#x1F600;"
    d="line
break">
  text &amp; more<![CDATA[<raw> & ]]>
  <ns:child  key = "v" />
  <empty></empty>
  <!-- inner comment -->
  <?inner instruction?>
  <other:leaf xml:lang='en'>leaf &#x26; text</other:leaf>
</ns:root>
<!-- trailing comment -->
`);
assert.equal(xml.name, "root");
assert.equal(xml.attributes.a, "1");
assert.equal(xml.attributes.b, "two \"quoted\" words");
assert.equal(xml.attributes.c, "<&>\"'A\u{1F600}");
assert.equal(xml.attributes.d, "line break");
assert.equal(xml.attributes["xmlns:ns"], "urn:example");
assert.deepEqual(xml.children.map((child) => child.name), ["child", "empty", "leaf"]);
assert.equal(xml.children[0].attributes.key, "v");
assert.deepEqual(xml.children[0].children, []);
assert.equal(xml.children[1].text, "");
assert.equal(xml.children[2].text, "leaf & text");
assert.equal(xml.children[2].attributes["xml:lang"], "en");
assert.ok(xml.text.includes("text & more<raw> & "));
assert.equal(Object.getPrototypeOf(xml.attributes), null, "Attribute maps must not inherit properties");
assert.equal(Dash.parseXml("<a/>").name, "a");
assert.equal(Dash.parseXml("<a __proto__=\"x\" constructor=\"y\"/>").attributes.constructor, "y");

const malformedXml = {
  "document type": "<!DOCTYPE MPD><MPD/>",
  "internal entity": "<!DOCTYPE a [<!ENTITY x \"y\">]><a>&x;</a>",
  "entity declaration": "<a><!ENTITY x \"y\"></a>",
  "billion laughs": "<!DOCTYPE l [<!ENTITY a \"aaaa\"><!ENTITY b \"&a;&a;&a;\">]><l>&b;</l>",
  "other declaration": "<a><!ELEMENT a ANY></a>",
  "unknown entity": "<a>&nbsp;</a>",
  "bare ampersand": "<a>fish & chips</a>",
  "unterminated entity": "<a b=\"&amp\"/>",
  "overlong entity": "<a>&aaaaaaaaaaaaaaaaaaaaaaaa;</a>",
  "null character reference": "<a>&#0;</a>",
  "surrogate character reference": "<a>&#xD800;</a>",
  "out of range character reference": "<a>&#x110000;</a>",
  "unclosed root": "<a><b></b>",
  "unclosed child": "<a><b></a>",
  "mismatched tags": "<a></b>",
  "mismatched prefix": "<x:a></y:a>",
  "stray closing tag": "</a>",
  "unterminated tag": "<a",
  "unterminated closing tag": "<a></a",
  "unterminated attribute": "<a b=\"1></a>",
  "unquoted attribute": "<a b=1/>",
  "attribute without value": "<a b/>",
  "attributes without a space": "<a b=\"1\"c=\"2\"/>",
  "repeated attribute": "<a b=\"1\" b=\"2\"/>",
  "tag inside attribute": "<a b=\"<c/>\"/>",
  "unterminated comment": "<a><!-- never closed</a>",
  "unterminated CDATA": "<a><![CDATA[never closed</a>",
  "CDATA outside the root": "<![CDATA[x]]><a/>",
  "unterminated instruction": "<?xml version=\"1.0\"<a/>",
  "text before the root": "hello<a/>",
  "text after the root": "<a/>hello",
  "two roots": "<a/><b/>",
  "empty document": "",
  "only whitespace": " \n ",
  "only a comment": "<!-- nothing -->",
  "invalid tag name": "<1a/>",
  "empty tag name": "<>",
  "empty prefix": "<:a/>",
  "double prefix": "<a:b:c/>",
  "bad self-closing tag": "<a / >"
};
for (const [label, source] of Object.entries(malformedXml)) {
  throwsCode(() => Dash.parseXml(source), "invalid", `XML: ${label}`);
}
throwsCode(() => Dash.parseXml(null), "invalid", "XML: not a string");
throwsCode(() => Dash.parseXml(new Uint8Array(4)), "invalid", "XML: bytes");

const maximumDepth = Dash.DASH_LIMITS.MAX_XML_DEPTH;
assert.equal(maximumDepth, 32);
assert.equal(Dash.parseXml("<a>".repeat(maximumDepth) + "</a>".repeat(maximumDepth)).name, "a");
throwsCode(
  () => Dash.parseXml("<a>".repeat(maximumDepth + 1) + "</a>".repeat(maximumDepth + 1)),
  "invalid",
  "XML: nesting deeper than 32"
);
throwsCode(() => Dash.parseXml("<a>".repeat(100000)), "invalid", "XML: unbounded nesting");

const maximumElements = Dash.DASH_LIMITS.MAX_XML_ELEMENTS;
assert.equal(maximumElements, 200000);
assert.equal(
  Dash.parseXml(`<r>${"<a/>".repeat(maximumElements - 1)}</r>`).children.length,
  maximumElements - 1
);
throwsCode(
  () => Dash.parseXml(`<r>${"<a/>".repeat(maximumElements)}</r>`),
  "invalid",
  "XML: more than 200,000 elements"
);

assert.equal(Dash.parseXml(`<a>${" ".repeat(LIMITS.MAX_MANIFEST_BYTES - 7)}</a>`).name, "a");
throwsCode(
  () => Dash.parseXml(`<a>${" ".repeat(LIMITS.MAX_MANIFEST_BYTES)}</a>`),
  "invalid",
  "XML: larger than the manifest limit"
);

// Hostile shapes must stay linear: all of these together take milliseconds.
const hostileStarted = Date.now();
const megabyte = 1024 * 1024;
assert.equal(Dash.parseXml(`<a b="${"x".repeat(3 * megabyte)}"/>`).attributes.b.length, 3 * megabyte);
assert.equal(Dash.parseXml(`<a>${"&amp;".repeat(600000)}</a>`).text.length, 600000);
assert.equal(Dash.parseXml(`<a b="${"&#x41;".repeat(500000)}"/>`).attributes.b.length, 500000);
assert.equal(Dash.parseXml(`<a>${"<!---->".repeat(500000)}</a>`).children.length, 0);
assert.equal(Dash.parseXml(`<a>${"<b></b   >".repeat(190000)}</a>`).children.length, 190000);
for (const source of [
  `<a>${"&".repeat(3 * megabyte)}</a>`,
  `<a>${"&a".repeat(megabyte)};</a>`,
  `<a b="${"&".repeat(3 * megabyte)}"/>`,
  "<".repeat(3 * megabyte),
  `<a${" ".repeat(3 * megabyte)}`,
  `<a ${"b".repeat(3 * megabyte)}`,
  `<a>${"</".repeat(megabyte)}`,
  `<a></a${" ".repeat(3 * megabyte)}`,
  `<a>${"<!--".repeat(900000)}</a>`,
  `<a>${"<![CDATA[".repeat(400000)}</a>`,
  `<a>${"<?".repeat(megabyte)}</a>`,
  `<a ${"b=\"1\" ".repeat(500000)}/>`,
  `<a b="${"x".repeat(3 * megabyte)}`,
  `<${"a".repeat(3 * megabyte)}></b>`
]) {
  throwsCode(() => Dash.parseXml(source), "invalid", "XML: hostile input");
}
assert.ok(Date.now() - hostileStarted < 5000, "Hostile XML must be rejected in linear time");

// ---------------------------------------------------------------------------
// ISO-8601 durations
// ---------------------------------------------------------------------------

assert.equal(Dash.parseIsoDuration("PT1H2M3.5S"), 3723.5);
assert.equal(Dash.parseIsoDuration("PT1M0.0S"), 60);
assert.equal(Dash.parseIsoDuration("PT0H1M59.89S"), 119.89);
assert.equal(Dash.parseIsoDuration("PT0S"), 0);
assert.equal(Dash.parseIsoDuration("PT90M"), 5400);
assert.equal(Dash.parseIsoDuration("P1D"), 86400);
assert.equal(Dash.parseIsoDuration("P1DT1H"), 90000);
assert.equal(Dash.parseIsoDuration("P1Y2M3DT4H5M6S"), ((365 + 60 + 3) * 24 + 4) * 3600 + 5 * 60 + 6);
assert.equal(Dash.parseIsoDuration(" PT5S "), 5);
for (const value of [
  "", "P", "PT", "P1DT", "T5S", "5S", "PT5", "-PT5S", "PT-5S", "PT5S5S", "PT1S1M", "PT1.5M",
  "PT.5S", "PT5.S", "PTNaNS", "PTInfinityS", "PT1e3S", "pt5s", "PT5S ;", "NaN", "30",
  `PT${"9".repeat(40)}S`, `PT${"1".repeat(100000)}`, null, undefined, 30
]) {
  throwsCode(() => Dash.parseIsoDuration(value), "invalid", `Duration ${String(value).slice(0, 20)}`);
}

// ---------------------------------------------------------------------------
// SegmentTemplate with SegmentTimeline, as written by ffmpeg
// ---------------------------------------------------------------------------

const FFMPEG_MPD = `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
	xmlns="urn:mpeg:dash:schema:mpd:2011"
	xmlns:xlink="http://www.w3.org/1999/xlink"
	xsi:schemaLocation="urn:mpeg:DASH:schema:MPD:2011 http://standards.iso.org/ittf/PubliclyAvailableStandards/MPEG-DASH_schema_files/DASH-MPD.xsd"
	profiles="urn:mpeg:dash:profile:isoff-live:2011"
	type="static"
	mediaPresentationDuration="PT1M0.0S"
	maxSegmentDuration="PT4.0S"
	minBufferTime="PT8.0S">
	<ProgramInformation>
	</ProgramInformation>
	<ServiceDescription id="0">
	</ServiceDescription>
	<Period id="0" start="PT0.0S">
		<AdaptationSet id="0" contentType="video" startWithSAP="1" segmentAlignment="true" bitstreamSwitching="true" frameRate="30000/1001" maxWidth="1280" maxHeight="720" par="16:9" lang="und">
			<Representation id="0" mimeType="video/mp4" codecs="avc1.64001f" bandwidth="1500000" width="1280" height="720" sar="1:1">
				<SegmentTemplate timescale="15360" initialization="init-stream$RepresentationID$.m4s" media="chunk-stream$RepresentationID$-$Number%05d$.m4s" startNumber="1">
					<SegmentTimeline>
						<S t="0" d="61440" r="14" />
					</SegmentTimeline>
				</SegmentTemplate>
			</Representation>
		</AdaptationSet>
		<AdaptationSet id="1" contentType="audio" startWithSAP="1" segmentAlignment="true" bitstreamSwitching="true" lang="eng">
			<Representation id="1" mimeType="audio/mp4" codecs="mp4a.40.2" bandwidth="128000" audioSamplingRate="48000">
				<AudioChannelConfiguration schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011" value="2" />
				<SegmentTemplate timescale="48000" initialization="init-stream$RepresentationID$.m4s" media="chunk-stream$RepresentationID$-$Number%05d$.m4s" startNumber="1">
					<SegmentTimeline>
						<S t="0" d="191488" />
						<S d="192512" r="12" />
						<S d="185856" />
					</SegmentTimeline>
				</SegmentTemplate>
			</Representation>
		</AdaptationSet>
	</Period>
</MPD>
`;

const ffmpeg = Dash.parseMpd(FFMPEG_MPD, MANIFEST_URL);
assert.equal(ffmpeg.type, "dash");
assert.equal(ffmpeg.durationSeconds, 60);
assert.equal(ffmpeg.video.length, 1);
assert.equal(ffmpeg.audio.length, 1);

const ffmpegVideo = ffmpeg.video[0];
assert.deepEqual(Object.keys(ffmpegVideo), [
  "id", "bandwidth", "width", "height", "frameRate", "codecs", "mimeType", "language", "track"
]);
assert.deepEqual({ ...ffmpegVideo, track: null }, {
  id: "0",
  bandwidth: 1500000,
  width: 1280,
  height: 720,
  frameRate: 29.97,
  codecs: "avc1.64001f",
  mimeType: "video/mp4",
  language: "und",
  track: null
});
assert.deepEqual(Object.keys(ffmpegVideo.track), ["type", "container", "segments"]);
assert.equal(ffmpegVideo.track.type, "video");
assert.equal(ffmpegVideo.track.container, "fmp4");
assert.equal(ffmpegVideo.track.segments.length, 15);
assert.deepEqual(
  urlsOf(ffmpegVideo.track.segments),
  Array.from({ length: 15 }, (_value, index) => `chunk-stream0-${String(index + 1).padStart(5, "0")}.m4s`)
);
assert.equal(ffmpegVideo.track.segments[0].url, `${STREAM_BASE}chunk-stream0-00001.m4s`);
assert.equal(ffmpegVideo.track.segments[14].url, `${STREAM_BASE}chunk-stream0-00015.m4s`);
assert.deepEqual(ffmpegVideo.track.segments[0], {
  url: `${STREAM_BASE}chunk-stream0-00001.m4s`,
  range: null,
  duration: 4,
  init: { url: `${STREAM_BASE}init-stream0.m4s`, range: null },
  key: null,
  discontinuity: false
});
assert.ok(ffmpegVideo.track.segments.every((segment) => segment.duration === 4));
assert.ok(
  ffmpegVideo.track.segments.every((segment) => segment.init === ffmpegVideo.track.segments[0].init),
  "Every segment of a representation must share one init object"
);

const ffmpegAudio = ffmpeg.audio[0];
assert.deepEqual(Object.keys(ffmpegAudio), [
  "id", "bandwidth", "codecs", "mimeType", "language", "channels", "track"
]);
assert.deepEqual({ ...ffmpegAudio, track: null }, {
  id: "1",
  bandwidth: 128000,
  codecs: "mp4a.40.2",
  mimeType: "audio/mp4",
  language: "eng",
  channels: 2,
  track: null
});
assert.equal(ffmpegAudio.track.type, "audio");
assert.equal(ffmpegAudio.track.segments.length, 15);
assert.equal(ffmpegAudio.track.segments[14].url, `${STREAM_BASE}chunk-stream1-00015.m4s`);
assert.equal(ffmpegAudio.track.segments[0].init.url, `${STREAM_BASE}init-stream1.m4s`);
close(ffmpegAudio.track.segments[0].duration, 191488 / 48000);
close(ffmpegAudio.track.segments[1].duration, 192512 / 48000);
close(ffmpegAudio.track.segments[14].duration, 185856 / 48000);
close(ffmpegAudio.track.segments.reduce((total, segment) => total + segment.duration, 0), 60);

const ffmpegPlan = Dash.buildPlan(ffmpeg, "0", "1");
assert.equal(ffmpegPlan.kind, "dash");
assert.deepEqual(ffmpegPlan.tracks.map((track) => track.type), ["video", "audio"]);
assert.deepEqual(ffmpegPlan.tracks.map((track) => track.container), ["fmp4", "fmp4"]);
assert.deepEqual(ffmpegPlan.tracks.map((track) => track.segments.length), [15, 15]);
close(ffmpegPlan.durationSeconds, 60);
assert.equal(ffmpegPlan.tracks[0].segments[3].url, `${STREAM_BASE}chunk-stream0-00004.m4s`);
assert.ok(ffmpegPlan.tracks[0].segments.every((segment) =>
  segment.init === ffmpegPlan.tracks[0].segments[0].init));
assert.equal(Dash.buildPlan(ffmpeg, "0", null).tracks.length, 1);
assert.equal(Dash.buildPlan(ffmpeg, null, "1").tracks[0].type, "audio");
assert.equal(Dash.buildPlan(ffmpeg, "0").tracks[0].type, "video");
throwsCode(() => Dash.buildPlan(ffmpeg, null, null), "invalid", "Plan: nothing chosen");
throwsCode(() => Dash.buildPlan(ffmpeg, "missing", "1"), "invalid", "Plan: unknown video");
throwsCode(() => Dash.buildPlan(ffmpeg, "0", "0"), "invalid", "Plan: unknown audio");
throwsCode(() => Dash.buildPlan(ffmpeg, 0, null), "invalid", "Plan: ids are compared strictly");
throwsCode(() => Dash.buildPlan(null, "0", "1"), "invalid", "Plan: no manifest");
throwsCode(() => Dash.buildPlan({ type: "hls", video: [] }, "0", null), "invalid", "Plan: not DASH");

// The same manifest through the browser global.
const browserMpd = browserContext.AnyDownloadDash.parseMpd(FFMPEG_MPD, MANIFEST_URL);
assert.equal(browserMpd.video[0].track.segments.length, 15);
assert.equal(browserMpd.video[0].track.segments[14].url, `${STREAM_BASE}chunk-stream0-00015.m4s`);
assert.equal(browserContext.AnyDownloadDash.buildPlan(browserMpd, "0", "1").tracks.length, 2);
assert.throws(
  () => browserContext.AnyDownloadDash.parseMpd(FFMPEG_MPD.replace("static", "dynamic"), MANIFEST_URL),
  (error) => error.name === "StreamError" && error.code === "live"
);

// ---------------------------------------------------------------------------
// $Time$, $Bandwidth$, $$ and widths
// ---------------------------------------------------------------------------

const timeSegments = videoSegments(`<SegmentTemplate timescale="1000" presentationTimeOffset="5000"
    initialization="$RepresentationID$/init-$Bandwidth$.mp4" media="$RepresentationID$/t-$Time$.m4s">
  <SegmentTimeline>
    <S t="5000" d="2000" r="1"/>
    <S d="1500"/>
    <S t="10000" d="2000"/>
  </SegmentTimeline>
</SegmentTemplate>`);
assert.deepEqual(urlsOf(timeSegments), [
  "v1/t-5000.m4s", "v1/t-7000.m4s", "v1/t-9000.m4s", "v1/t-10000.m4s"
]);
assert.deepEqual(timeSegments.map((segment) => segment.duration), [2, 2, 1.5, 2]);
assert.equal(timeSegments[0].init.url, `${STREAM_BASE}v1/init-1000000.mp4`);

// 64-bit media times keep every digit.
assert.deepEqual(urlsOf(videoSegments(`<SegmentTemplate timescale="10000000" media="t$Time$.m4s">
  <SegmentTimeline><S t="17000000000000000001" d="20000000" r="2"/></SegmentTimeline>
</SegmentTemplate>`)), [
  "t17000000000000000001.m4s", "t17000000000020000001.m4s", "t17000000000040000001.m4s"
]);

assert.deepEqual(urlsOf(videoSegments(`<SegmentTemplate timescale="1" startNumber="7"
    media="$$$Bandwidth%09d$/$Time%08d$_$Number%03d$_$Number$$$.m4s?id=$RepresentationID$&amp;n=$Number%d$">
  <SegmentTimeline><S t="90" d="10" r="1"/></SegmentTimeline>
</SegmentTemplate>`)), [
  "$001000000/00000090_007_7$.m4s?id=v1&n=7",
  "$001000000/00000100_008_8$.m4s?id=v1&n=8"
]);

// A timeline that starts without @t starts at zero and continues gaplessly.
assert.deepEqual(urlsOf(videoSegments(`<SegmentTemplate timescale="1" media="$Time$.m4s">
  <SegmentTimeline><S d="4"/><S d="4" r="1"/><S d="2"/></SegmentTimeline>
</SegmentTemplate>`)), ["0.m4s", "4.m4s", "8.m4s", "12.m4s"]);

// endNumber cuts a timeline short.
assert.deepEqual(urlsOf(videoSegments(`<SegmentTemplate timescale="1" media="$Number$.m4s" startNumber="3" endNumber="4">
  <SegmentTimeline><S t="0" d="4" r="9"/></SegmentTimeline>
</SegmentTemplate>`)), ["3.m4s", "4.m4s"]);

for (const [label, media] of Object.entries({
  "unbalanced template": "seg-$Number.m4s",
  "unknown identifier": "seg-$Index$.m4s",
  "width on the representation id": "seg-$RepresentationID%05d$.m4s",
  "malformed width": "seg-$Number%5x$.m4s",
  "space padded width": "seg-$Number%5d$.m4s",
  "overlong width": "seg-$Number%0999d$.m4s",
  "empty template": ""
})) {
  throwsCode(() => videoSegments(`<SegmentTemplate timescale="1" media="${media}">
    <SegmentTimeline><S t="0" d="4"/></SegmentTimeline></SegmentTemplate>`), "invalid", `Template: ${label}`);
}
throwsCode(() => videoSegments(`<SegmentTemplate timescale="1" media="$Number$-$SubNumber$.m4s">
  <SegmentTimeline><S t="0" d="4"/></SegmentTimeline></SegmentTemplate>`), "unsupported", "Template: $SubNumber$");
throwsCode(() => videoSegments(`<SegmentTemplate timescale="1" initialization="init-$Number$.mp4" media="$Number$.m4s">
  <SegmentTimeline><S t="0" d="4"/></SegmentTimeline></SegmentTemplate>`), "invalid", "Template: $Number$ in the init address");
throwsCode(() => videoSegments(`<SegmentTemplate timescale="1" initialization="init.mp4">
  <SegmentTimeline><S t="0" d="4"/></SegmentTimeline></SegmentTemplate>`), "invalid", "Template: no media");
throwsCode(() => Dash.parseMpd(mpd(`<Period><AdaptationSet mimeType="video/mp4">
  <Representation bandwidth="1">
    <SegmentTemplate media="$RepresentationID$/$Number$.m4s" duration="4"/>
  </Representation></AdaptationSet></Period>`), MANIFEST_URL), "invalid", "Template: missing representation id");

// ---------------------------------------------------------------------------
// Duration-based templates
// ---------------------------------------------------------------------------

const numbered = videoSegments(
  "<SegmentTemplate timescale=\"1000\" duration=\"4000\" initialization=\"init.mp4\" media=\"seg-$Number$.m4s\"/>"
);
assert.deepEqual(urlsOf(numbered), [1, 2, 3, 4, 5, 6, 7, 8].map((number) => `seg-${number}.m4s`));
assert.deepEqual(numbered.map((segment) => segment.duration), [4, 4, 4, 4, 4, 4, 4, 2]);
assert.equal(numbered[0].init.url, `${STREAM_BASE}init.mp4`);
assert.ok(numbered.every((segment) => segment.init === numbered[0].init));

assert.deepEqual(
  urlsOf(videoSegments("<SegmentTemplate duration=\"10\" startNumber=\"0\" media=\"$Number%02d$-$Time$.m4s\"/>")),
  ["00-0.m4s", "01-10.m4s", "02-20.m4s"]
);
// An exact multiple does not gain a phantom last segment from float error.
assert.equal(videoSegments(
  "<SegmentTemplate timescale=\"90000\" duration=\"9000\" media=\"$Number$.m4s\"/>",
  "mediaPresentationDuration=\"PT634.5S\""
).length, 6345);
assert.equal(videoSegments(
  "<SegmentTemplate timescale=\"1000\" duration=\"2002\" media=\"$Number$.m4s\"/>",
  "mediaPresentationDuration=\"PT10.01S\""
).length, 5);
assert.equal(videoSegments(
  "<SegmentTemplate timescale=\"1\" duration=\"2\" media=\"$Number$.m4s\"/>",
  "mediaPresentationDuration=\"PT10.01S\""
).length, 6);

const ended = videoSegments(
  "<SegmentTemplate timescale=\"1000\" duration=\"4000\" startNumber=\"5\" endNumber=\"9\" media=\"seg-$Number$.m4s\"/>"
);
assert.deepEqual(urlsOf(ended), [5, 6, 7, 8, 9].map((number) => `seg-${number}.m4s`));
assert.ok(ended.every((segment) => segment.duration === 4));

// Without any duration the segments are still enumerable through endNumber,
// a timeline, a list, or a single-segment template.
const noDuration = "type=\"static\"";
const enumerated = Dash.parseMpd(videoMpd(
  "<SegmentTemplate timescale=\"1000\" duration=\"4000\" endNumber=\"3\" media=\"seg-$Number$.m4s\"/>",
  noDuration
), MANIFEST_URL);
assert.equal(enumerated.video[0].track.segments.length, 3);
assert.equal(enumerated.durationSeconds, 12);
assert.equal(Dash.parseMpd(videoMpd(`<SegmentTemplate timescale="10" media="seg-$Time$.m4s">
  <SegmentTimeline><S t="0" d="25" r="3"/></SegmentTimeline></SegmentTemplate>`, noDuration), MANIFEST_URL)
  .durationSeconds, 10);
const single = Dash.parseMpd(videoMpd(
  "<SegmentTemplate initialization=\"init.mp4\" media=\"whole-$RepresentationID$.m4s\"/>",
  "mediaPresentationDuration=\"PT12.5S\""
), MANIFEST_URL);
assert.deepEqual(urlsOf(single.video[0].track.segments), ["whole-v1.m4s"]);
assert.equal(single.video[0].track.segments[0].duration, 12.5);
throwsCode(() => videoSegments(
  "<SegmentTemplate timescale=\"1000\" duration=\"4000\" media=\"seg-$Number$.m4s\"/>",
  noDuration
), "invalid", "Template: no duration and no segment count");

// Period@duration wins over the presentation duration; Period@start shortens it.
assert.equal(Dash.parseMpd(mpd(`<Period duration="PT8S"><AdaptationSet mimeType="video/mp4">
  <Representation id="v" bandwidth="1"><SegmentTemplate duration="4" media="$Number$.m4s"/></Representation>
</AdaptationSet></Period>`), MANIFEST_URL).video[0].track.segments.length, 2);
const shifted = Dash.parseMpd(mpd(`<Period start="PT10S"><AdaptationSet mimeType="video/mp4">
  <Representation id="v" bandwidth="1"><SegmentTemplate duration="4" media="$Number$.m4s"/></Representation>
</AdaptationSet></Period>`), MANIFEST_URL);
assert.equal(shifted.durationSeconds, 20);
assert.equal(shifted.video[0].track.segments.length, 5);

// ---------------------------------------------------------------------------
// r="-1"
// ---------------------------------------------------------------------------

const openEnded = videoSegments(`<SegmentTemplate timescale="1000" media="seg-$Number$-$Time$.m4s">
  <SegmentTimeline><S t="0" d="4000" r="-1"/></SegmentTimeline>
</SegmentTemplate>`);
assert.deepEqual(urlsOf(openEnded), [
  "seg-1-0.m4s", "seg-2-4000.m4s", "seg-3-8000.m4s", "seg-4-12000.m4s",
  "seg-5-16000.m4s", "seg-6-20000.m4s", "seg-7-24000.m4s", "seg-8-28000.m4s"
]);
assert.deepEqual(openEnded.map((segment) => segment.duration), [4, 4, 4, 4, 4, 4, 4, 2]);

// The repeat stops at the next S@t when there is one.
const bounded = videoSegments(`<SegmentTemplate timescale="1000" media="$Time$.m4s">
  <SegmentTimeline><S t="0" d="4000" r="-1"/><S t="10000" d="1000"/></SegmentTimeline>
</SegmentTemplate>`);
assert.deepEqual(urlsOf(bounded), ["0.m4s", "4000.m4s", "8000.m4s", "10000.m4s"]);
assert.deepEqual(bounded.map((segment) => segment.duration), [4, 4, 2, 1]);

// The period end is measured from the presentation time offset.
assert.deepEqual(urlsOf(videoSegments(`<SegmentTemplate timescale="1" presentationTimeOffset="100" media="$Time$.m4s">
  <SegmentTimeline><S t="100" d="10" r="-1"/></SegmentTimeline>
</SegmentTemplate>`)), ["100.m4s", "110.m4s", "120.m4s"]);

throwsCode(() => videoSegments(`<SegmentTemplate timescale="1000" media="$Time$.m4s">
  <SegmentTimeline><S t="0" d="4000" r="-1"/></SegmentTimeline>
</SegmentTemplate>`, noDuration), "invalid", "Timeline: open-ended repeat without a duration");

// ---------------------------------------------------------------------------
// SegmentList
// ---------------------------------------------------------------------------

const listed = Dash.parseMpd(mpd(`<Period>
  <AdaptationSet contentType="video">
    <Representation id="list" bandwidth="800000" mimeType="video/mp4" codecs="avc1.4d401e" width="640" height="360">
      <BaseURL>media/video.mp4</BaseURL>
      <SegmentList timescale="1000" duration="5000">
        <Initialization range="0-899"/>
        <SegmentURL mediaRange="900-50899"/>
        <SegmentURL mediaRange="50900-99999" indexRange="1-2"/>
        <SegmentURL media="other/part3.m4s"/>
      </SegmentList>
    </Representation>
  </AdaptationSet>
</Period>`, "mediaPresentationDuration=\"PT12S\""), MANIFEST_URL);
const listSegments = listed.video[0].track.segments;
assert.deepEqual(listSegments, [
  {
    url: `${STREAM_BASE}media/video.mp4`,
    range: { start: 900, end: 50899 },
    duration: 5,
    init: { url: `${STREAM_BASE}media/video.mp4`, range: { start: 0, end: 899 } },
    key: null,
    discontinuity: false
  },
  {
    url: `${STREAM_BASE}media/video.mp4`,
    range: { start: 50900, end: 99999 },
    duration: 5,
    init: { url: `${STREAM_BASE}media/video.mp4`, range: { start: 0, end: 899 } },
    key: null,
    discontinuity: false
  },
  {
    url: `${STREAM_BASE}media/other/part3.m4s`,
    range: null,
    duration: 2,
    init: { url: `${STREAM_BASE}media/video.mp4`, range: { start: 0, end: 899 } },
    key: null,
    discontinuity: false
  }
]);
assert.ok(listSegments.every((segment) => segment.init === listSegments[0].init));
const listPlan = Dash.buildPlan(listed, "list", null);
assert.equal(listPlan.durationSeconds, 12);
assert.deepEqual(listPlan.tracks[0].segments[1].range, { start: 50900, end: 99999 });

const listedFiles = videoSegments(`<SegmentList>
  <Initialization sourceURL="list/init.mp4"/>
  <SegmentURL media="list/1.m4s"/><SegmentURL media="list/2.m4s"/><SegmentURL media="list/3.m4s"/>
  <SegmentTimeline><S t="0" d="10" r="1"/><S d="5"/></SegmentTimeline>
</SegmentList>`);
assert.deepEqual(urlsOf(listedFiles), ["list/1.m4s", "list/2.m4s", "list/3.m4s"]);
assert.deepEqual(listedFiles.map((segment) => segment.duration), [10, 10, 5]);
assert.deepEqual(listedFiles[0].init, { url: `${STREAM_BASE}list/init.mp4`, range: null });
// Without any timing the period is shared evenly.
assert.deepEqual(
  videoSegments("<SegmentList><SegmentURL media=\"a.m4s\"/><SegmentURL media=\"b.m4s\"/></SegmentList>")
    .map((segment) => [segment.duration, segment.init]),
  [[15, null], [15, null]]
);

throwsCode(() => videoSegments("<SegmentList duration=\"4\"/>"), "invalid", "List: no segments");
throwsCode(() => videoSegments("<SegmentList duration=\"4\"><SegmentURL mediaRange=\"0-9\"/></SegmentList>"),
  "invalid", "List: range without a media address");
throwsCode(() => videoSegments("<SegmentList><Initialization range=\"0-9\"/><SegmentURL media=\"a.m4s\"/></SegmentList>"),
  "invalid", "List: init range without a media address");
for (const range of ["9-0", "0-", "-9", "a-b", "0-9,20-29", "1.5-9", "0x0-0x9", "0-99999999999999999999"]) {
  throwsCode(() => videoSegments(`<SegmentList><SegmentURL media="a.m4s" mediaRange="${range}"/></SegmentList>`),
    "invalid", `List: media range ${range}`);
  throwsCode(() => videoSegments(`<SegmentList><Initialization sourceURL="i.mp4" range="${range}"/>
    <SegmentURL media="a.m4s"/></SegmentList>`), "invalid", `List: init range ${range}`);
}
throwsCode(() => videoSegments(
  `<SegmentList><SegmentURL media="a.m4s" mediaRange="0-${LIMITS.MAX_SEGMENT_BYTES}"/></SegmentList>`
), "too-large", "List: media range over 64 MiB");
assert.equal(videoSegments(
  `<SegmentList><SegmentURL media="a.m4s" mediaRange="0-${LIMITS.MAX_SEGMENT_BYTES - 1}"/></SegmentList>`
).length, 1);
throwsCode(() => videoSegments(`<SegmentList>
  <Initialization sourceURL="i.mp4" range="0-${LIMITS.MAX_INDEX_BYTES}"/><SegmentURL media="a.m4s"/>
</SegmentList>`), "too-large", "List: init range over 4 MiB");

// ---------------------------------------------------------------------------
// SegmentBase and sidx
// ---------------------------------------------------------------------------

function sidxBox(options) {
  const version = options.version || 0;
  const references = options.references;
  const headerSize = options.largeSize ? 16 : 8;
  const count = options.count === undefined ? references.length : options.count;
  const size = headerSize + 12 + (version ? 16 : 8) + 4 + references.length * 12;
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  let offset = 0;
  view.setUint32(0, options.largeSize ? 1 : size);
  bytes.set([0x73, 0x69, 0x64, 0x78], 4);
  if (options.largeSize) {
    view.setUint32(8, 0);
    view.setUint32(12, size);
  }
  offset = headerSize;
  view.setUint8(offset, version);
  view.setUint32(offset + 4, 1);
  view.setUint32(offset + 8, options.timescale);
  offset += 12;
  const firstOffset = options.firstOffset || 0;
  if (version) {
    view.setUint32(offset, 0x12345678);
    view.setUint32(offset + 4, 0x9abcdef0);
    view.setUint32(offset + 8, options.firstOffsetHigh || 0);
    view.setUint32(offset + 12, firstOffset);
    offset += 16;
  } else {
    view.setUint32(offset, 0);
    view.setUint32(offset + 4, firstOffset);
    offset += 8;
  }
  view.setUint16(offset + 2, count);
  offset += 4;
  for (const reference of references) {
    view.setUint32(offset, ((reference.type || 0) << 31 | reference.size) >>> 0);
    view.setUint32(offset + 4, reference.duration);
    view.setUint32(offset + 8, 0x90000000);
    offset += 12;
  }
  return bytes;
}

function box(type, payloadSize) {
  const bytes = new Uint8Array(8 + payloadSize);
  new DataView(bytes.buffer).setUint32(0, bytes.length);
  bytes.set(Array.from(type, (character) => character.charCodeAt(0)), 4);
  return bytes;
}

function concatenate(parts) {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

const MEDIA_URL = "https://cdn.example.com/video/stream/video_1000k.mp4";
const threeReferences = [
  { size: 1000, duration: 180000 },
  { size: 2000, duration: 180000 },
  { size: 1500, duration: 90000 }
];
const sidxV0 = sidxBox({ timescale: 90000, references: threeReferences });
assert.equal(sidxV0.length, 68);

const indexedMpd = Dash.parseMpd(mpd(`<Period>
  <AdaptationSet contentType="video" mimeType="video/mp4">
    <Representation id="v1" bandwidth="1000000" codecs="avc1.64001f" width="1280" height="720">
      <BaseURL>video_1000k.mp4</BaseURL>
      <SegmentBase indexRange="837-904" timescale="90000">
        <Initialization range="0-836"/>
      </SegmentBase>
    </Representation>
  </AdaptationSet>
  <AdaptationSet contentType="audio" mimeType="audio/mp4" lang="en">
    <Representation id="a1" bandwidth="96000" codecs="mp4a.40.2">
      <BaseURL>audio_96k.mp4</BaseURL>
      <SegmentBase><RepresentationIndex range="700-799"/></SegmentBase>
    </Representation>
  </AdaptationSet>
</Period>`, "mediaPresentationDuration=\"PT5S\""), MANIFEST_URL);
assert.deepEqual(indexedMpd.video[0].track, {
  type: "video",
  container: "fmp4",
  indexed: {
    url: MEDIA_URL,
    initRange: { start: 0, end: 836 },
    indexRange: { start: 837, end: 904 }
  }
});
assert.deepEqual(indexedMpd.audio[0].track, {
  type: "audio",
  container: "fmp4",
  indexed: {
    url: `${STREAM_BASE}audio_96k.mp4`,
    initRange: null,
    indexRange: { start: 700, end: 799 }
  }
});
assert.equal(indexedMpd.durationSeconds, 5);
throwsCode(() => Dash.buildPlan(indexedMpd, "v1", null), "unsupported", "Plan: unresolved index");
throwsCode(() => Dash.buildPlan(indexedMpd, null, "a1"), "unsupported", "Plan: unresolved audio index");

const initLocator = { url: MEDIA_URL, range: { start: 0, end: 836 } };
const fromV0 = Dash.segmentsFromSidx(sidxV0, 837, MEDIA_URL, initLocator);
assert.deepEqual(fromV0, [
  { url: MEDIA_URL, range: { start: 905, end: 1904 }, duration: 2, init: initLocator, key: null, discontinuity: false },
  { url: MEDIA_URL, range: { start: 1905, end: 3904 }, duration: 2, init: initLocator, key: null, discontinuity: false },
  { url: MEDIA_URL, range: { start: 3905, end: 5404 }, duration: 1, init: initLocator, key: null, discontinuity: false }
]);
assert.ok(fromV0.every((segment) => segment.init === fromV0[0].init));
assert.deepEqual(
  Dash.segmentsFromSidx(sidxV0.buffer, 0, MEDIA_URL, null).map((segment) => [segment.range.start, segment.init]),
  [[68, null], [1068, null], [3068, null]]
);
// A view into a larger buffer is read from its own offset.
const padded = concatenate([new Uint8Array(13), sidxV0, new Uint8Array(7)]);
assert.deepEqual(
  Dash.segmentsFromSidx(padded.subarray(13, 13 + sidxV0.length), 837, MEDIA_URL, null)
    .map((segment) => segment.range),
  fromV0.map((segment) => segment.range)
);

// Bytes from another realm (an extension page handing them to a shared script).
assert.equal(browserContext.AnyDownloadDash.segmentsFromSidx(sidxV0, 837, MEDIA_URL, null)[2].range.end, 5404);
assert.equal(
  browserContext.AnyDownloadDash.resolveIndexedTrack(indexedMpd.video[0].track, sidxV0.buffer).segments.length,
  3
);

// Version 1 with 64-bit fields, a first_offset, and a box in front of the index.
const sidxV1 = sidxBox({ version: 1, timescale: 48000, firstOffset: 100, references: threeReferences });
assert.equal(sidxV1.length, 76);
const fromV1 = Dash.segmentsFromSidx(concatenate([box("free", 8), sidxV1]), 5000000000, MEDIA_URL, null);
const anchor = 5000000000 + 16 + 76 + 100;
assert.deepEqual(fromV1.map((segment) => segment.range), [
  { start: anchor, end: anchor + 999 },
  { start: anchor + 1000, end: anchor + 2999 },
  { start: anchor + 3000, end: anchor + 4499 }
]);
close(fromV1[0].duration, 3.75);
close(fromV1[2].duration, 1.875);
// A first_offset above 32 bits stays exact.
assert.equal(
  Dash.segmentsFromSidx(
    sidxBox({ version: 1, timescale: 1, firstOffset: 5, firstOffsetHigh: 3, references: [{ size: 10, duration: 1 }] }),
    0,
    MEDIA_URL,
    null
  )[0].range.start,
  76 - 24 + 3 * 0x100000000 + 5
);
// 64-bit box sizes are understood too.
assert.deepEqual(
  Dash.segmentsFromSidx(
    sidxBox({ largeSize: true, timescale: 1000, references: [{ size: 4096, duration: 2500 }] }),
    1000,
    MEDIA_URL,
    null
  ),
  [{ url: MEDIA_URL, range: { start: 1052, end: 5147 }, duration: 2.5, init: null, key: null, discontinuity: false }]
);

// Through the manifest: resolve the indexed track, then plan it.
const resolvedVideo = Dash.resolveIndexedTrack(indexedMpd.video[0].track, sidxV0);
assert.equal(resolvedVideo.type, "video");
assert.equal(resolvedVideo.container, "fmp4");
assert.deepEqual(resolvedVideo.segments.map((segment) => segment.range), fromV0.map((segment) => segment.range));
assert.deepEqual(resolvedVideo.segments[0].init, initLocator);
assert.ok(resolvedVideo.segments.every((segment) => segment.init === resolvedVideo.segments[0].init));
assert.equal(Dash.resolveIndexedTrack(resolvedVideo, sidxV0), resolvedVideo, "Resolved tracks pass through");
indexedMpd.video[0].track = resolvedVideo;
indexedMpd.audio[0].track = Dash.resolveIndexedTrack(
  indexedMpd.audio[0].track,
  sidxBox({ timescale: 48000, references: [{ size: 5000, duration: 240000 }] })
);
assert.equal(indexedMpd.audio[0].track.segments[0].init, null);
assert.deepEqual(indexedMpd.audio[0].track.segments[0].range, { start: 744, end: 5743 });
const indexedPlan = Dash.buildPlan(indexedMpd, "v1", "a1");
assert.equal(indexedPlan.durationSeconds, 5);
assert.deepEqual(indexedPlan.tracks.map((track) => track.segments.length), [3, 1]);
assert.deepEqual(indexedPlan.tracks[0].segments[2].range, { start: 3905, end: 5404 });

// The media clock of a track may start anywhere; the plan says where, for
// every kind of segment list.
const offsetTracks = Dash.parseMpd(mpd(`<Period>
  <AdaptationSet contentType="video" mimeType="video/mp4">
    <Representation id="template" bandwidth="3"><SegmentTemplate timescale="1000" presentationTimeOffset="2500" duration="10000" media="$Number$.m4s"/></Representation>
    <Representation id="list" bandwidth="2"><SegmentList duration="30" presentationTimeOffset="7"><SegmentURL media="a.m4s"/></SegmentList></Representation>
    <Representation id="base" bandwidth="1"><BaseURL>v.mp4</BaseURL><SegmentBase timescale="90000" presentationTimeOffset="180000" indexRange="837-904"/></Representation>
  </AdaptationSet>
</Period>`), MANIFEST_URL);
assert.deepEqual(offsetTracks.video.map((entry) => entry.track.timeOffset), [2.5, 7, 2]);
assert.equal(Dash.resolveIndexedTrack(offsetTracks.video[2].track, sidxV0).timeOffset, 2);
assert.equal(Dash.buildPlan(offsetTracks, "template", null).tracks[0].timeOffset, 2.5);
assert.equal(ffmpegPlan.tracks[0].timeOffset, 0);

// The number of parts of equal length follows from the length of the whole
// presentation; a track may be shorter, so its last ones may not exist.
const optionalParts = (template) => videoSegments(template, "type=\"static\" mediaPresentationDuration=\"PT60S\"")
  .map((segment) => (segment.optional ? "?" : ".")).join("");
assert.equal(optionalParts('<SegmentTemplate duration="4" media="$Number$.m4s"/>'), ".......????????");
assert.equal(optionalParts('<SegmentTemplate duration="40" media="$Number$.m4s"/>'), ".?");
assert.equal(optionalParts('<SegmentTemplate duration="60" media="$Number$.m4s"/>'), ".", "The first part is never optional");
assert.equal(optionalParts('<SegmentTemplate duration="4" endNumber="5" media="$Number$.m4s"/>'), ".....", "Their number was given");
assert.equal(optionalParts('<SegmentTemplate media="$Number$.m4s"><SegmentTimeline><S d="4" r="14"/></SegmentTimeline></SegmentTemplate>'),
  "...............", "Every part was listed");

const indexedTrack = {
  type: "video",
  container: "fmp4",
  indexed: { url: MEDIA_URL, initRange: null, indexRange: { start: 837, end: 904 } }
};
throwsCode(() => Dash.resolveIndexedTrack(indexedTrack, concatenate([sidxV0, new Uint8Array(1)])),
  "invalid", "Index: more bytes than requested");
throwsCode(() => Dash.resolveIndexedTrack({ ...indexedTrack, container: "webm" }, sidxV0),
  "unsupported", "Index: WebM cues");
throwsCode(() => Dash.resolveIndexedTrack(null, sidxV0), "invalid", "Index: no track");
throwsCode(() => Dash.resolveIndexedTrack({ type: "video" }, sidxV0), "invalid", "Index: empty track");
throwsCode(() => Dash.resolveIndexedTrack({ ...indexedTrack, indexed: { url: MEDIA_URL } }, sidxV0),
  "invalid", "Index: no index range");
throwsCode(() => Dash.resolveIndexedTrack(
  { ...indexedTrack, indexed: { ...indexedTrack.indexed, url: "javascript:alert(1)" } },
  sidxV0
), "invalid", "Index: script URL");

// Damaged, truncated and hostile indexes.
for (let length = 0; length < sidxV0.length; length += 1) {
  throwsCode(() => Dash.segmentsFromSidx(sidxV0.subarray(0, length), 837, MEDIA_URL, null),
    "invalid", `Index: truncated to ${length} bytes`);
}
for (let length = 0; length < sidxV1.length; length += 7) {
  throwsCode(() => Dash.segmentsFromSidx(sidxV1.subarray(0, length), 0, MEDIA_URL, null),
    "invalid", `Index: version 1 truncated to ${length} bytes`);
}
const sidxCases = [
  ["invalid", "no sidx box", concatenate([box("ftyp", 16), box("moov", 32)])],
  ["invalid", "random bytes", Uint8Array.from({ length: 64 }, (_value, index) => (index * 37) & 0xff)],
  ["invalid", "box smaller than its header", Uint8Array.from([0, 0, 0, 4, 0x66, 0x72, 0x65, 0x65, 0, 0, 0, 0])],
  ["invalid", "reference count beyond the box", sidxBox({ timescale: 1, count: 4, references: threeReferences })],
  ["invalid", "no references", sidxBox({ timescale: 1, references: [] })],
  ["invalid", "zero timescale", sidxBox({ timescale: 0, references: threeReferences })],
  ["invalid", "empty segment", sidxBox({ timescale: 1, references: [{ size: 0, duration: 1 }] })],
  ["invalid", "first_offset beyond safe integers", sidxBox({
    version: 1, timescale: 1, firstOffsetHigh: 0x200000, references: threeReferences
  })],
  ["unsupported", "unknown version", (() => {
    const bytes = sidxBox({ timescale: 1, references: threeReferences });
    bytes[8] = 2;
    return bytes;
  })()],
  ["unsupported", "hierarchical index", sidxBox({
    timescale: 1, references: [{ size: 100, duration: 1 }, { type: 1, size: 100, duration: 1 }]
  })],
  ["too-large", "segment over 64 MiB", sidxBox({
    timescale: 1, references: [{ size: LIMITS.MAX_SEGMENT_BYTES + 1, duration: 1 }]
  })],
  ["too-large", "too many segments", sidxBox({
    timescale: 1000,
    references: Array.from({ length: LIMITS.MAX_SEGMENTS + 1 }, () => ({ size: 10, duration: 1 }))
  })],
  ["too-large", "longer than four hours", sidxBox({
    timescale: 1, references: [{ size: 10, duration: 9000 }, { size: 10, duration: 9000 }]
  })],
  ["too-large", "index over 4 MiB", new Uint8Array(LIMITS.MAX_INDEX_BYTES + 1)]
];
for (const [code, label, bytes] of sidxCases) {
  throwsCode(() => Dash.segmentsFromSidx(bytes, 0, MEDIA_URL, null), code, `Index: ${label}`);
}
assert.equal(Dash.segmentsFromSidx(sidxBox({
  timescale: 1000,
  references: Array.from({ length: LIMITS.MAX_SEGMENTS }, () => ({ size: 10, duration: 1 }))
}), 0, MEDIA_URL, null).length, LIMITS.MAX_SEGMENTS);
assert.equal(Dash.segmentsFromSidx(sidxBox({
  timescale: 1, references: [{ size: LIMITS.MAX_SEGMENT_BYTES, duration: 1 }]
}), 0, MEDIA_URL, null)[0].range.end, 44 + LIMITS.MAX_SEGMENT_BYTES - 1);
for (const [label, action] of Object.entries({
  "text instead of bytes": () => Dash.segmentsFromSidx("sidx", 0, MEDIA_URL, null),
  "array instead of bytes": () => Dash.segmentsFromSidx(Array.from(sidxV0), 0, MEDIA_URL, null),
  "negative offset": () => Dash.segmentsFromSidx(sidxV0, -1, MEDIA_URL, null),
  "fractional offset": () => Dash.segmentsFromSidx(sidxV0, 1.5, MEDIA_URL, null),
  "non-finite offset": () => Dash.segmentsFromSidx(sidxV0, NaN, MEDIA_URL, null),
  "offset beyond safe integers": () => Dash.segmentsFromSidx(sidxV0, Number.MAX_SAFE_INTEGER, MEDIA_URL, null),
  "script URL": () => Dash.segmentsFromSidx(sidxV0, 0, "javascript:alert(1)", null),
  "relative URL": () => Dash.segmentsFromSidx(sidxV0, 0, "video.mp4", null),
  "script init URL": () => Dash.segmentsFromSidx(sidxV0, 0, MEDIA_URL, { url: "data:video/mp4,AAAA", range: null }),
  "reversed init range": () => Dash.segmentsFromSidx(sidxV0, 0, MEDIA_URL, {
    url: MEDIA_URL, range: { start: 9, end: 0 }
  }),
  "init that is not an object": () => Dash.segmentsFromSidx(sidxV0, 0, MEDIA_URL, "init.mp4")
})) {
  throwsCode(action, "invalid", `Index: ${label}`);
}
throwsCode(() => Dash.segmentsFromSidx(sidxV0, 0, MEDIA_URL, {
  url: MEDIA_URL, range: { start: 0, end: LIMITS.MAX_INDEX_BYTES }
}), "too-large", "Index: init range over 4 MiB");

// SegmentBase forms that cannot be downloaded yet, and bad ranges.
const baseUrl = "<BaseURL>file.mp4</BaseURL>";
throwsCode(() => videoSegments(baseUrl), "unsupported", "Base: only a BaseURL");
throwsCode(() => videoSegments(""), "unsupported", "Base: no segment information at all");
throwsCode(() => videoSegments(`${baseUrl}<SegmentBase><Initialization range="0-99"/></SegmentBase>`),
  "unsupported", "Base: no index range");
throwsCode(() => videoSegments(`${baseUrl}<SegmentBase indexRange="100-199">
  <Initialization sourceURL="init.mp4"/></SegmentBase>`), "unsupported", "Base: separate init file");
throwsCode(() => videoSegments("<SegmentBase indexRange=\"100-199\"/>"), "invalid", "Base: no media address");
throwsCode(() => videoSegments(`${baseUrl}<SegmentBase indexRange="199-100"/>`), "invalid", "Base: reversed index range");
throwsCode(() => videoSegments(`${baseUrl}<SegmentBase indexRange="NaN-Infinity"/>`), "invalid", "Base: NaN index range");
throwsCode(() => videoSegments(`${baseUrl}<SegmentBase indexRange="0-99"><Initialization range="-5-9"/></SegmentBase>`),
  "invalid", "Base: negative init range");
throwsCode(() => videoSegments(`${baseUrl}<SegmentBase indexRange="0-${LIMITS.MAX_INDEX_BYTES}"/>`),
  "too-large", "Base: index range over 4 MiB");
throwsCode(() => videoSegments(`${baseUrl}<SegmentBase indexRange="0-99999999"/>`),
  "too-large", "Base: huge index range");
throwsCode(() => videoSegments(`${baseUrl}<SegmentBase indexRange="100-199">
  <Initialization range="0-${LIMITS.MAX_INDEX_BYTES}"/></SegmentBase>`), "too-large", "Base: init range over 4 MiB");
const webmIndexed = Dash.parseMpd(mpd(`<Period><AdaptationSet mimeType="video/webm" codecs="vp09.00.40.08">
  <Representation id="w" bandwidth="1"><BaseURL>video.webm</BaseURL>
    <SegmentBase indexRange="300-900"><Initialization range="0-299"/></SegmentBase>
  </Representation></AdaptationSet></Period>`), MANIFEST_URL);
assert.equal(webmIndexed.video[0].track.container, "webm");
assert.deepEqual(webmIndexed.video[0].track.indexed.indexRange, { start: 300, end: 900 });

// ---------------------------------------------------------------------------
// BaseURL chains
// ---------------------------------------------------------------------------

function chained(mpdBase, periodBase, setBase, representationBase) {
  const wrap = (value) => (value === null ? "" : `<BaseURL>${value}</BaseURL>`);
  const parsed = Dash.parseMpd(mpd(`${wrap(mpdBase)}<BaseURL>https://ignored.example.org/second/</BaseURL>
<Period>${wrap(periodBase)}
  <AdaptationSet mimeType="video/mp4">${wrap(setBase)}
    <Representation id="r" bandwidth="1">${wrap(representationBase)}
      <SegmentTemplate duration="30" initialization="init.mp4" media="seg-$Number$.m4s"/>
    </Representation>
  </AdaptationSet>
</Period>`), MANIFEST_URL);
  const segment = parsed.video[0].track.segments[0];
  return [segment.url, segment.init.url];
}

assert.deepEqual(chained("https://media.example.net/root/", "period/", "set/", "rep/"), [
  "https://media.example.net/root/period/set/rep/seg-1.m4s",
  "https://media.example.net/root/period/set/rep/init.mp4"
]);
assert.deepEqual(chained(null, null, null, null), [
  "https://ignored.example.org/second/seg-1.m4s",
  "https://ignored.example.org/second/init.mp4"
]);
assert.deepEqual(chained("  \n  dash/\n  ", null, "../other/", null), [
  "https://cdn.example.com/video/stream/other/seg-1.m4s",
  "https://cdn.example.com/video/stream/other/init.mp4"
]);
assert.deepEqual(chained("//mirror.example.net/a/", "/abs/", null, "deep/er/"), [
  "https://mirror.example.net/abs/deep/er/seg-1.m4s",
  "https://mirror.example.net/abs/deep/er/init.mp4"
]);
assert.deepEqual(chained("http://plain.example.net/a/?ignored=1", "b/", "https://other.example.net/c/", "d/"), [
  "https://other.example.net/c/d/seg-1.m4s",
  "https://other.example.net/c/d/init.mp4"
]);
assert.deepEqual(chained("<![CDATA[https://cdata.example.net/a/?x=1&y=2]]>", "p/?sig=1&amp;exp=2", null, null), [
  "https://cdata.example.net/a/p/seg-1.m4s",
  "https://cdata.example.net/a/p/init.mp4"
]);
// Fragments are dropped; the manifest query is not inherited by segments.
assert.equal(
  Dash.parseMpd(videoMpd("<SegmentTemplate duration=\"30\" media=\"seg-$Number$.m4s?sig=abc#frag\"/>"), MANIFEST_URL)
    .video[0].track.segments[0].url,
  `${STREAM_BASE}seg-1.m4s?sig=abc`
);
// Media addresses may themselves be absolute.
assert.equal(
  videoSegments("<SegmentTemplate duration=\"30\" media=\"https://elsewhere.example.org/$Number$.m4s\"/>")[0].url,
  "https://elsewhere.example.org/1.m4s"
);

const hostileUrls = [
  "javascript:alert(1)",
  "data:video/mp4;base64,AAAA",
  "https://user:secret@cdn.example.com/a/",
  "https://user@cdn.example.com/a/",
  "ftp://cdn.example.com/a/",
  "file:///etc/passwd",
  "blob:https://cdn.example.com/1234",
  "chrome://settings/",
  "moz-extension://abcdef/page.html",
  "https://",
  "https://exa mple.com/a/",
  "seg ments/",
  "a\u0000b/",
  `https://cdn.example.com/${"a".repeat(LIMITS.MAX_URL_LENGTH)}`
];
for (const url of hostileUrls) {
  const label = JSON.stringify(url.slice(0, 40));
  for (const position of [0, 1, 2, 3]) {
    const bases = [null, null, null, null];
    bases[position] = url;
    throwsCode(() => chained(...bases), "invalid", `BaseURL ${label} at level ${position}`);
  }
  throwsCode(() => Dash.parseMpd(FFMPEG_MPD, url), "invalid", `Manifest URL ${label}`);
  throwsCode(() => videoSegments(`<SegmentTemplate duration="30" media="${url}"/>`),
    "invalid", `Media template ${label}`);
  throwsCode(() => videoSegments(`<SegmentTemplate duration="30" initialization="${url}" media="$Number$.m4s"/>`),
    "invalid", `Initialization template ${label}`);
  throwsCode(() => videoSegments(`<SegmentList><SegmentURL media="${url}"/></SegmentList>`),
    "invalid", `SegmentURL ${label}`);
  throwsCode(() => videoSegments(`<SegmentList><Initialization sourceURL="${url}"/>
    <SegmentURL media="a.m4s"/></SegmentList>`), "invalid", `Initialization ${label}`);
  throwsCode(() => videoSegments(`<BaseURL>${url}</BaseURL><SegmentBase indexRange="0-9"/>`),
    "invalid", `SegmentBase ${label}`);
}
// A representation id cannot smuggle a scheme into a template either.
throwsCode(() => Dash.parseMpd(mpd(`<Period><AdaptationSet mimeType="video/mp4">
  <Representation id="javascript:alert(1)//" bandwidth="1">
    <SegmentTemplate duration="30" media="$RepresentationID$/$Number$.m4s"/>
  </Representation></AdaptationSet></Period>`), MANIFEST_URL), "invalid", "Representation id as a URL scheme");
throwsCode(() => Dash.parseMpd(FFMPEG_MPD), "invalid", "Manifest URL missing");
throwsCode(() => Dash.parseMpd(FFMPEG_MPD, "manifest.mpd"), "invalid", "Manifest URL relative");

// ---------------------------------------------------------------------------
// Template inheritance
// ---------------------------------------------------------------------------

const inheritedMpd = Dash.parseMpd(mpd(`<Period>
  <SegmentTemplate timescale="1000" initialization="p/$RepresentationID$/init.mp4" media="p/$RepresentationID$/$Number$.m4s">
    <SegmentTimeline><S t="0" d="10000" r="2"/></SegmentTimeline>
  </SegmentTemplate>
  <AdaptationSet mimeType="video/mp4" codecs="avc1.64001f">
    <SegmentTemplate startNumber="10"/>
    <Representation id="a" bandwidth="3000000" height="1080">
      <SegmentTemplate media="r/$RepresentationID$-$Number$.m4s"/>
    </Representation>
    <Representation id="b" bandwidth="2000000" height="720"/>
    <Representation id="c" bandwidth="1000000" height="480">
      <SegmentTemplate timescale="500" startNumber="1">
        <SegmentTimeline><S t="0" d="7500" r="1"/></SegmentTimeline>
      </SegmentTemplate>
    </Representation>
  </AdaptationSet>
  <AdaptationSet mimeType="audio/mp4" codecs="mp4a.40.2">
    <Representation id="d" bandwidth="64000"/>
    <Representation id="e" bandwidth="32000">
      <BaseURL>e.mp4</BaseURL>
      <SegmentBase indexRange="10-99"/>
    </Representation>
  </AdaptationSet>
</Period>`), MANIFEST_URL);
const [repA, repB, repC] = inheritedMpd.video;
assert.deepEqual(urlsOf(repA.track.segments), ["r/a-10.m4s", "r/a-11.m4s", "r/a-12.m4s"]);
assert.equal(repA.track.segments[0].init.url, `${STREAM_BASE}p/a/init.mp4`);
assert.deepEqual(repA.track.segments.map((segment) => segment.duration), [10, 10, 10]);
assert.deepEqual(urlsOf(repB.track.segments), ["p/b/10.m4s", "p/b/11.m4s", "p/b/12.m4s"]);
assert.equal(repB.track.segments[0].init.url, `${STREAM_BASE}p/b/init.mp4`);
assert.deepEqual(urlsOf(repC.track.segments), ["p/c/1.m4s", "p/c/2.m4s"]);
assert.deepEqual(repC.track.segments.map((segment) => segment.duration), [15, 15]);
assert.deepEqual(urlsOf(inheritedMpd.audio[0].track.segments), ["p/d/1.m4s", "p/d/2.m4s", "p/d/3.m4s"]);
// The innermost level decides the addressing mode.
assert.deepEqual(inheritedMpd.audio[1].track.indexed, {
  url: `${STREAM_BASE}e.mp4`,
  initRange: null,
  indexRange: { start: 10, end: 99 }
});
assert.notEqual(repA.track.segments[0].init, repB.track.segments[0].init);

// ---------------------------------------------------------------------------
// Classification, metadata and sorting
// ---------------------------------------------------------------------------

const template = "<SegmentTemplate duration=\"30\" media=\"$RepresentationID$/$Number$.m4s\"/>";
const mixed = Dash.parseMpd(mpd(`<Period>
  ${template}
  <AdaptationSet contentType="video" mimeType="video/mp4" frameRate="25" lang="uk">
    <Representation id="360" bandwidth="800000" width="640" height="360" codecs="avc1.4d401e"/>
    <Representation id="1080-low" bandwidth="5000000" width="1920" height="1080" codecs="avc1.640028"/>
    <Representation id="1080-high" bandwidth="6000000" width="1920" height="1080" codecs="avc1.640028" frameRate="50"/>
    <Representation id="720" bandwidth="3000000" width="1280" height="720" codecs="avc1.64001f" frameRate="60000/1001"/>
  </AdaptationSet>
  <AdaptationSet mimeType="video/webm">
    <Representation id="2160-webm" bandwidth="12000000" width="3840" height="2160" codecs="vp09.00.50.08"/>
    <Representation id="1080-wide" bandwidth="5500000" width="2560" height="1080" codecs="vp09.00.40.08"/>
  </AdaptationSet>
  <AdaptationSet mimeType="video/mp4" codecs="avc1.4d400d">
    <EssentialProperty schemeIdUri="http://dashif.org/guidelines/trickmode" value="1"/>
    <Representation id="trick" bandwidth="100000" width="9999" height="9999"/>
  </AdaptationSet>
  <AdaptationSet mimeType="video/mp4" codecs="avc1.4d400d">
    <SupplementalProperty schemeIdUri="http://dashif.org/guidelines/trickmode" value="1"/>
    <Representation id="trick-supplemental" bandwidth="100000" width="9999" height="9999"/>
  </AdaptationSet>
  <AdaptationSet mimeType="video/mp4" codecs="avc1.4d400d">
    <Representation id="trick-representation" bandwidth="100000" width="9999" height="9999">
      <EssentialProperty schemeIdUri="http://dashif.org/guidelines/trickmode" value="1"/>
    </Representation>
  </AdaptationSet>
  <AdaptationSet contentType="image" mimeType="image/jpeg">
    <EssentialProperty schemeIdUri="http://dashif.org/guidelines/thumbnail_tile" value="10x10"/>
    <Representation id="thumbnails" bandwidth="10000" width="1600" height="900"/>
  </AdaptationSet>
  <AdaptationSet mimeType="image/jpeg">
    <Representation id="thumbnails-by-mime" bandwidth="10000" width="1600" height="900"/>
  </AdaptationSet>
  <AdaptationSet contentType="text" mimeType="text/vtt" lang="en">
    <Representation id="subtitles" bandwidth="256"><BaseURL>javascript:alert(1)</BaseURL></Representation>
  </AdaptationSet>
  <AdaptationSet mimeType="application/ttml+xml" lang="de">
    <Representation id="ttml" bandwidth="NaN"><BaseURL>subs.xml</BaseURL></Representation>
  </AdaptationSet>
  <AdaptationSet mimeType="application/mp4" codecs="stpp.ttml.im1t" lang="fr">
    <Representation id="stpp" bandwidth="1000"/>
  </AdaptationSet>
  <AdaptationSet mimeType="application/mp4" codecs="wvtt">
    <Representation id="wvtt" bandwidth="1000"/>
  </AdaptationSet>
  <AdaptationSet contentType="audio" lang="en">
    <AudioChannelConfiguration schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011" value="2"/>
    <Representation id="aac-64" bandwidth="64000" mimeType="audio/mp4" codecs="mp4a.40.5"/>
    <Representation id="aac-128" bandwidth="128000" mimeType="audio/mp4" codecs="mp4a.40.2"/>
    <Representation id="aac-96" bandwidth="96000" mimeType="audio/mp4" codecs="mp4a.40.2"/>
  </AdaptationSet>
  <AdaptationSet lang="uk">
    <Representation id="opus" bandwidth="160000" mimeType="audio/webm" codecs="opus">
      <AudioChannelConfiguration schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011" value="6"/>
    </Representation>
    <Representation id="ec3" bandwidth="640000" codecs="ec-3">
      <AudioChannelConfiguration schemeIdUri="tag:dolby.com,2014:dash:audio_channel_configuration:2011" value="F801"/>
    </Representation>
    <Representation id="audio-in-video-mime" bandwidth="48000" mimeType="video/mp4" codecs="mp4a.40.2"/>
    <Representation id="by-sampling-rate" bandwidth="1" audioSamplingRate="44100"/>
    <Representation id="unknown" bandwidth="999999999"/>
  </AdaptationSet>
  <AdaptationSet>
    <ContentComponent contentType="video"/>
    <Representation id="by-component" bandwidth="1"/>
    <Representation id="muxed" bandwidth="2" codecs="mp4a.40.2, avc1.42c00d" width="320" height="180"/>
  </AdaptationSet>
  <AdaptationSet>
    <Representation id="by-codecs" bandwidth="3" codecs="hvc1.1.6.L93.B0"/>
    <Representation id="by-size" bandwidth="4" width="100" height="50"/>
    <Representation id="ts" bandwidth="5" mimeType="video/mp2t" codecs="avc1.42c00d"/>
  </AdaptationSet>
</Period>`), MANIFEST_URL);

assert.deepEqual(mixed.video.map((entry) => entry.id), [
  "2160-webm", "1080-high", "1080-wide", "1080-low", "720", "360", "muxed", "by-size",
  "ts", "by-codecs", "by-component"
]);
assert.deepEqual(mixed.audio.map((entry) => entry.id), [
  "aac-128", "aac-96", "aac-64", "ec3", "opus", "audio-in-video-mime", "by-sampling-rate"
], "The language the manifest names first comes first, each in its best quality");

// The soundtrack a player would pick is first: not a dub, a commentary or a
// description for blind viewers, however many bits those have.
const audioSet = (id, bandwidth, attributes, ...roles) => `<AdaptationSet contentType="audio" mimeType="audio/mp4" ${attributes}>${
  roles.map((role) => `<Role schemeIdUri="urn:mpeg:dash:role:2011" value="${role}"/>`).join("")
}<SegmentTemplate duration="4" media="${id}-$Number$.m4s"/><Representation id="${id}" bandwidth="${bandwidth}" codecs="mp4a.40.2"/></AdaptationSet>`;
const audioOrder = (...sets) => Dash.parseMpd(mpd(`<Period>${sets.join("")}</Period>`), MANIFEST_URL).audio.map((entry) => entry.id);
assert.deepEqual(audioOrder(
  audioSet("commentary", 196000, "lang=\"en\"", "commentary"),
  audioSet("described", 256000, "lang=\"en\"", "main", "description"),
  audioSet("dub", 192000, "lang=\"es\"", "dub"),
  audioSet("main-low", 64000, "lang=\"en\"", "main"),
  audioSet("main", 128000, "lang=\"en\"", "main"),
  audioSet("other-language", 256000, "lang=\"fr\"")
), ["main", "main-low", "other-language", "dub", "described", "commentary"]);
assert.deepEqual(audioOrder(
  audioSet("first", 128000, "lang=\"en\""),
  audioSet("preferred", 64000, "lang=\"fr\" selectionPriority=\"5\"")
), ["preferred", "first"]);
const byId = (id) => mixed.video.concat(mixed.audio).find((entry) => entry.id === id);
assert.equal(byId("2160-webm").track.container, "webm");
assert.equal(byId("2160-webm").language, "");
assert.equal(byId("2160-webm").frameRate, 0);
assert.equal(byId("1080-high").track.container, "fmp4");
assert.equal(byId("1080-high").frameRate, 50);
assert.equal(byId("1080-high").language, "uk");
assert.equal(byId("1080-low").frameRate, 25);
assert.equal(byId("720").frameRate, 59.94);
assert.equal(byId("720").track.type, "video");
assert.equal(byId("ts").track.container, "ts");
assert.equal(byId("muxed").track.type, "video");
assert.equal(byId("opus").track.container, "webm");
assert.equal(byId("opus").track.type, "audio");
assert.equal(byId("opus").channels, 6);
assert.equal(byId("opus").language, "uk");
assert.equal(byId("ec3").channels, 0);
assert.equal(byId("aac-128").channels, 2);
assert.equal(byId("aac-128").language, "en");
assert.equal(byId("audio-in-video-mime").track.type, "audio");
assert.equal(byId("aac-64").track.segments[0].url, `${STREAM_BASE}aac-64/1.m4s`);
for (const entry of mixed.video.concat(mixed.audio)) {
  for (const [key, value] of Object.entries(entry)) {
    if (typeof value === "number") {
      assert.ok(Number.isFinite(value) && value >= 0, `${entry.id}.${key} must be a finite number`);
    }
  }
}
assert.equal(Dash.buildPlan(mixed, "1080-high", "opus").tracks.length, 2);

// Descriptive numbers never poison the result.
const sloppy = Dash.parseMpd(mpd(`<Period>${template}
  <AdaptationSet contentType="video" lang="${"x".repeat(500)}">
    <Representation id="  spaced${RIGHT_TO_LEFT_OVERRIDE} id  " bandwidth="5" width="NaN" height="-720" frameRate="30/0"
        codecs="${"c".repeat(500)}" mimeType="VIDEO/MP4"/>
    <Representation bandwidth="4" width="1e3" height="99999999999" frameRate="Infinity"/>
    <Representation id="dup" bandwidth="3"/>
    <Representation id="dup" bandwidth="2"/>
    <Representation bandwidth="1"/>
  </AdaptationSet>
</Period>`.replace(template, "<SegmentTemplate duration=\"30\" media=\"$Bandwidth$/$Number$.m4s\"/>")), MANIFEST_URL);
assert.deepEqual(sloppy.video.map((entry) => entry.id), ["spaced  id", "video-2", "dup", "dup#2", "video-5"]);
assert.deepEqual(sloppy.video.map((entry) => [entry.width, entry.height, entry.frameRate]), [
  [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]
]);
assert.equal(sloppy.video[0].codecs.length, 128);
assert.equal(sloppy.video[0].mimeType, "video/mp4");
assert.equal(sloppy.video[0].language.length, 35);
assert.equal(new Set(sloppy.video.map((entry) => entry.id)).size, 5);
assert.equal(Dash.buildPlan(sloppy, "dup#2", null).tracks[0].segments[0].url, `${STREAM_BASE}2/1.m4s`);

// Audio-only is fine; nothing playable is not.
const audioOnly = Dash.parseMpd(mpd(`<Period><AdaptationSet mimeType="audio/mp4" codecs="mp4a.40.2">
  <Representation id="a" bandwidth="128000">${template}</Representation>
</AdaptationSet></Period>`), MANIFEST_URL);
assert.deepEqual(audioOnly.video, []);
assert.equal(audioOnly.audio.length, 1);
assert.equal(Dash.buildPlan(audioOnly, null, "a").tracks[0].type, "audio");
throwsCode(() => Dash.buildPlan(audioOnly, "a", null), "invalid", "Plan: audio id used as video");
throwsCode(() => Dash.parseMpd(mpd(`<Period><AdaptationSet contentType="text" mimeType="text/vtt">
  <Representation id="s" bandwidth="1"><BaseURL>s.vtt</BaseURL></Representation>
</AdaptationSet></Period>`), MANIFEST_URL), "unsupported", "MPD: subtitles only");
throwsCode(() => Dash.parseMpd(mpd("<Period/>"), MANIFEST_URL), "unsupported", "MPD: empty period");
throwsCode(() => Dash.parseMpd(mpd("<Period><AdaptationSet mimeType=\"video/mp4\"/></Period>"), MANIFEST_URL),
  "unsupported", "MPD: no representations");

// Only the best qualities are kept.
const manyVideo = Array.from({ length: LIMITS.MAX_VARIANTS + 6 }, (_value, index) =>
  `<Representation id="v${index}" bandwidth="${1000 + index}" height="${100 + index}"/>`).join("");
const manyAudio = Array.from({ length: LIMITS.MAX_RENDITIONS + 9 }, (_value, index) =>
  `<Representation id="a${index}" bandwidth="${(index * 37) % 73 + 1}"/>`).join("");
const many = Dash.parseMpd(mpd(`<Period>${template}
  <AdaptationSet contentType="video">${manyVideo}</AdaptationSet>
  <AdaptationSet contentType="audio">${manyAudio}</AdaptationSet>
</Period>`), MANIFEST_URL);
assert.equal(many.video.length, LIMITS.MAX_VARIANTS);
assert.equal(many.video[0].height, 100 + LIMITS.MAX_VARIANTS + 5);
assert.equal(many.video[LIMITS.MAX_VARIANTS - 1].height, 106);
assert.equal(many.audio.length, LIMITS.MAX_RENDITIONS);
assert.equal(many.audio[0].bandwidth, 73);
for (let index = 1; index < many.audio.length; index += 1) {
  assert.ok(many.audio[index - 1].bandwidth >= many.audio[index].bandwidth, "Audio is sorted by bandwidth");
}
assert.ok(many.audio[many.audio.length - 1].bandwidth > 9);

// A manifest cannot make the parser build an unbounded number of segments:
// lower qualities are left out once the shared budget is used up.
const heavySet = (type, count) => `<AdaptationSet contentType="${type}">${
  Array.from({ length: count }, (_value, index) =>
    `<Representation id="${type[0]}${index}" bandwidth="${count - index}"/>`).join("")
}</AdaptationSet>`;
const heavyStarted = Date.now();
const heavy = Dash.parseMpd(mpd(`<Period>
  <SegmentTemplate timescale="1" duration="1" media="$RepresentationID$/$Number$.m4s"/>
  ${heavySet("video", 64)}${heavySet("audio", 64)}
</Period>`, "mediaPresentationDuration=\"PT2H13M20S\""), MANIFEST_URL);
const heavySegments = heavy.video.concat(heavy.audio)
  .reduce((total, entry) => total + entry.track.segments.length, 0);
assert.equal(heavy.video[0].track.segments.length, LIMITS.MAX_SEGMENTS);
assert.equal(heavySegments, Dash.DASH_LIMITS.MAX_TOTAL_SEGMENTS);
assert.deepEqual([heavy.video.length, heavy.audio.length], [16, 16]);
assert.deepEqual([heavy.video[0].id, heavy.audio[0].id, heavy.video[15].id], ["v0", "a0", "v15"]);
assert.ok(Date.now() - heavyStarted < 20000, "A maximal manifest must still parse in bounded time");

// Neither can a flood of representations, even when they all share one id or
// hang off a long shared segment list.
const floodStarted = Date.now();
const flood = Dash.parseMpd(mpd(`<Period>${template}<AdaptationSet contentType="video">${
  "<Representation id=\"a\"/>".repeat(150000)
}</AdaptationSet></Period>`), MANIFEST_URL);
assert.equal(flood.video.length, LIMITS.MAX_VARIANTS);
assert.deepEqual(flood.video.slice(0, 3).map((entry) => entry.id), ["a", "a#2", "a#3"]);
assert.equal(new Set(flood.video.map((entry) => entry.id)).size, LIMITS.MAX_VARIANTS);
const floodList = Dash.parseMpd(mpd(`<Period>
  <SegmentList duration="1">${"<SegmentURL media=\"s\"/>".repeat(LIMITS.MAX_SEGMENTS)}</SegmentList>
  <AdaptationSet contentType="audio">${"<Representation/>".repeat(180000)}</AdaptationSet>
</Period>`, "type=\"static\""), MANIFEST_URL);
assert.equal(floodList.audio.length, 32);
assert.equal(floodList.audio[31].id, "audio-32");
assert.equal(floodList.durationSeconds, LIMITS.MAX_SEGMENTS);
assert.equal(Dash.parseXml(`<a>${"x<b/>".repeat(190000)}</a>`).text.length, 190000);
assert.ok(Date.now() - floodStarted < 20000, "A flood of representations must parse in bounded time");

// ---------------------------------------------------------------------------
// Refusals: DRM, live, multi-period, remote elements
// ---------------------------------------------------------------------------

const protection = {
  "Widevine on the adaptation set": ["<ContentProtection schemeIdUri=\"urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed\"/>", ""],
  "common encryption on the adaptation set": ["<ContentProtection schemeIdUri=\"urn:mpeg:dash:mp4protection:2011\" value=\"cenc\"/>", ""],
  "ClearKey on the adaptation set": ["<ContentProtection schemeIdUri=\"urn:uuid:e2719d58-a985-b3c9-781a-b030af78d30e\"/>", ""],
  "PlayReady on the representation": ["", "<ContentProtection schemeIdUri=\"urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95\"><pro xmlns=\"urn:microsoft:playready\">AAAA</pro></ContentProtection>"],
  "ClearKey on the representation": ["", "<ContentProtection schemeIdUri=\"urn:uuid:1077efec-c0b2-4d02-ace3-3c1e52e2fb4b\" value=\"ClearKey1.0\"/>"],
  "prefixed element": ["<mpd:ContentProtection xmlns:mpd=\"urn:mpeg:dash:schema:mpd:2011\"/>", ""]
};
for (const [label, [inSet, inRepresentation]] of Object.entries(protection)) {
  const source = mpd(`<Period><AdaptationSet mimeType="video/mp4">${inSet}
    <Representation id="v" bandwidth="1">${inRepresentation}${template}</Representation>
  </AdaptationSet></Period>`);
  assert.throws(() => Dash.parseMpd(source, MANIFEST_URL), (error) => {
    assert.equal(error instanceof StreamError, true);
    assert.equal(error.code, "drm", `DRM: ${label}`);
    assert.equal(error.message, "This stream is protected by DRM and cannot be downloaded.");
    return true;
  });
}
// Protected audio next to clear video is still refused.
throwsCode(() => Dash.parseMpd(FFMPEG_MPD.replace(
  "<AudioChannelConfiguration",
  "<ContentProtection schemeIdUri=\"urn:mpeg:dash:mp4protection:2011\" value=\"cbcs\"/><AudioChannelConfiguration"
), MANIFEST_URL), "drm", "DRM: audio only");

throwsCode(() => Dash.parseMpd(FFMPEG_MPD.replace("type=\"static\"", "type=\"dynamic\""), MANIFEST_URL),
  "live", "MPD: dynamic");
throwsCode(() => Dash.parseMpd(mpd("<Period/>", "type=\"dynamic\" availabilityStartTime=\"2026-01-01T00:00:00Z\""),
  MANIFEST_URL), "live", "MPD: dynamic without media");
assert.equal(Dash.parseMpd(videoMpd(template, "mediaPresentationDuration=\"PT30S\""), MANIFEST_URL).type, "dash",
  "A missing MPD@type means static");

const onePeriod = `<Period duration="PT10S"><AdaptationSet mimeType="video/mp4">
  <Representation id="v" bandwidth="1">${template}</Representation></AdaptationSet></Period>`;
assert.throws(() => Dash.parseMpd(mpd(onePeriod + onePeriod), MANIFEST_URL), (error) => {
  assert.equal(error.code, "unsupported");
  assert.match(error.message, /multi-period/i);
  return true;
});
throwsCode(() => Dash.parseMpd(mpd(onePeriod + "<Period id=\"ad\"/>"), MANIFEST_URL), "unsupported", "MPD: two periods");
throwsCode(() => Dash.parseMpd(mpd(
  "<Period xmlns:xlink=\"http://www.w3.org/1999/xlink\" xlink:href=\"https://ads.example.com/period.xml\"/>"
), MANIFEST_URL), "unsupported", "MPD: remote period");
throwsCode(() => Dash.parseMpd(mpd(`<Period>
  <AdaptationSet xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="https://ads.example.com/set.xml" mimeType="video/mp4"/>
</Period>`), MANIFEST_URL), "unsupported", "MPD: remote adaptation set");
throwsCode(() => videoSegments(
  "<SegmentList xmlns:xlink=\"http://www.w3.org/1999/xlink\" xlink:href=\"https://ads.example.com/list.xml\"/>"
), "unsupported", "MPD: remote segment list");

throwsCode(() => Dash.parseMpd(mpd(""), MANIFEST_URL), "invalid", "MPD: no period");
throwsCode(() => Dash.parseMpd("<html><body>Not found</body></html>", MANIFEST_URL), "invalid", "MPD: HTML page");
throwsCode(() => Dash.parseMpd("<Period/>", MANIFEST_URL), "invalid", "MPD: wrong root");
throwsCode(() => Dash.parseMpd("#EXTM3U\n#EXT-X-VERSION:3\n", MANIFEST_URL), "invalid", "MPD: HLS playlist");
throwsCode(() => Dash.parseMpd("", MANIFEST_URL), "invalid", "MPD: empty");
throwsCode(() => Dash.parseMpd(undefined, MANIFEST_URL), "invalid", "MPD: missing text");
throwsCode(() => Dash.parseMpd(`<!DOCTYPE MPD [<!ENTITY x SYSTEM "file:///etc/passwd">]>${FFMPEG_MPD}`, MANIFEST_URL),
  "invalid", "MPD: external entity");
throwsCode(() => Dash.parseMpd(FFMPEG_MPD.replace("</MPD>", ""), MANIFEST_URL), "invalid", "MPD: unclosed root");
throwsCode(() => Dash.parseMpd(FFMPEG_MPD.replace("</AdaptationSet>", ""), MANIFEST_URL), "invalid", "MPD: unclosed tag");
throwsCode(() => Dash.parseMpd(FFMPEG_MPD + " ".repeat(LIMITS.MAX_MANIFEST_BYTES), MANIFEST_URL),
  "invalid", "MPD: oversized");

// ---------------------------------------------------------------------------
// Hostile numbers and sizes
// ---------------------------------------------------------------------------

function timelineMpd(segmentAttributes, templateAttributes = "timescale=\"1000\"", attributes) {
  return () => videoSegments(`<SegmentTemplate ${templateAttributes} media="$Number$-$Time$.m4s">
    <SegmentTimeline><S ${segmentAttributes}/></SegmentTimeline></SegmentTemplate>`, attributes);
}

const numberStarted = Date.now();
for (const repeat of ["999999999", "8000", "99999999999999", "999999999999999"]) {
  throwsCode(timelineMpd(`t="0" d="1" r="${repeat}"`), "too-large", `Timeline: r=${repeat}`);
}
for (const repeat of ["-2", "-1.5", "1.5", "NaN", "Infinity", "1e9", "0x10", "", " ", "9999999999999999", "--1", "+5"]) {
  throwsCode(timelineMpd(`t="0" d="1000" r="${repeat}"`), "invalid", `Timeline: r=${JSON.stringify(repeat)}`);
}
for (const duration of ["0", "-5", "NaN", "Infinity", "-Infinity", "1e9", "4.5", "0x10", "", "9999999999999999", ARABIC_DIGIT_FOUR]) {
  throwsCode(timelineMpd(`t="0" d="${duration}"`), "invalid", `Timeline: d=${JSON.stringify(duration)}`);
}
throwsCode(timelineMpd("t=\"0\""), "invalid", "Timeline: missing d");
for (const time of ["-1", "NaN", "1.5", "Infinity", "1e3", "", "999999999999999999999"]) {
  throwsCode(timelineMpd(`t="${time}" d="1000"`), "invalid", `Timeline: t=${JSON.stringify(time)}`);
}
for (const timescale of ["0", "-1", "NaN", "Infinity", "1e3", "1.5", "", "0x10", "9999999999999999"]) {
  const attributes = `timescale="${timescale}"`;
  throwsCode(timelineMpd("t=\"0\" d=\"1000\"", attributes), "invalid", `Timeline: timescale=${JSON.stringify(timescale)}`);
  throwsCode(() => videoSegments(`<SegmentTemplate ${attributes} duration="4" media="$Number$.m4s"/>`),
    "invalid", `Template: timescale=${JSON.stringify(timescale)}`);
  throwsCode(() => videoSegments(`<SegmentList ${attributes} duration="4"><SegmentURL media="a.m4s"/></SegmentList>`),
    "invalid", `List: timescale=${JSON.stringify(timescale)}`);
}
for (const duration of ["0", "0.0", "-4", "NaN", "Infinity", "1e3", "", "0x10", "4,5", "4.", ".5"]) {
  throwsCode(() => videoSegments(`<SegmentTemplate duration="${duration}" media="$Number$.m4s"/>`),
    "invalid", `Template: duration=${JSON.stringify(duration)}`);
  throwsCode(() => videoSegments(`<SegmentList duration="${duration}"><SegmentURL media="a.m4s"/></SegmentList>`),
    "invalid", `List: duration=${JSON.stringify(duration)}`);
}
for (const number of ["-1", "NaN", "1.5", "Infinity", "", "1e3", "9999999999999999"]) {
  throwsCode(() => videoSegments(`<SegmentTemplate duration="4" startNumber="${number}" media="$Number$.m4s"/>`),
    "invalid", `Template: startNumber=${JSON.stringify(number)}`);
  throwsCode(() => videoSegments(`<SegmentTemplate duration="4" endNumber="${number}" media="$Number$.m4s"/>`),
    "invalid", `Template: endNumber=${JSON.stringify(number)}`);
  throwsCode(() => videoSegments(
    `<SegmentTemplate duration="4" presentationTimeOffset="${number.repeat(2)}" media="$Number$.m4s"/>`
  ), "invalid", `Template: presentationTimeOffset=${JSON.stringify(number)}`);
}
throwsCode(() => videoSegments("<SegmentTemplate duration=\"4\" startNumber=\"5\" endNumber=\"4\" media=\"$Number$.m4s\"/>"),
  "invalid", "Template: endNumber before startNumber");
for (const bandwidth of ["-1", "NaN", "Infinity", "1e6", "1.5", "", "99999999999999999999"]) {
  throwsCode(() => Dash.parseMpd(mpd(`<Period><AdaptationSet mimeType="video/mp4">
    <Representation id="v" bandwidth="${bandwidth}">${template}</Representation>
  </AdaptationSet></Period>`), MANIFEST_URL), "invalid", `Representation: bandwidth=${JSON.stringify(bandwidth)}`);
}
for (const duration of ["PT-5S", "-PT5S", "NaN", "PTNaNS", "PTInfinityS", "30", "P", "PT", "", "P1DT"]) {
  throwsCode(() => videoSegments(template, `mediaPresentationDuration="${duration}"`),
    "invalid", `MPD: mediaPresentationDuration=${JSON.stringify(duration)}`);
  throwsCode(() => Dash.parseMpd(mpd(`<Period duration="${duration}"/>`), MANIFEST_URL),
    "invalid", `MPD: Period@duration=${JSON.stringify(duration)}`);
  throwsCode(() => Dash.parseMpd(mpd(`<Period start="${duration}"/>`), MANIFEST_URL),
    "invalid", `MPD: Period@start=${JSON.stringify(duration)}`);
}

// Too long or too many segments.
for (const duration of ["PT4H0M1S", "PT5H", "P1D", "P1DT1H", "P1Y", "PT999999999H", "PT999999999S"]) {
  throwsCode(() => videoSegments(template, `mediaPresentationDuration="${duration}"`),
    "too-large", `MPD: mediaPresentationDuration=${duration}`);
  throwsCode(() => Dash.parseMpd(mpd(onePeriod.replace("PT10S", duration)), MANIFEST_URL),
    "too-large", `MPD: Period@duration=${duration}`);
}
const fourHours = "mediaPresentationDuration=\"PT4H\"";
assert.equal(videoSegments(
  "<SegmentTemplate duration=\"2\" media=\"$Number$.m4s\"/>", fourHours
).length, 7200);
assert.equal(videoSegments(
  "<SegmentTemplate timescale=\"10\" duration=\"18\" media=\"$Number$.m4s\"/>", fourHours
).length, LIMITS.MAX_SEGMENTS);
throwsCode(() => videoSegments("<SegmentTemplate duration=\"1\" media=\"$Number$.m4s\"/>", fourHours),
  "too-large", "Template: 14400 one-second segments");
throwsCode(() => videoSegments(
  "<SegmentTemplate timescale=\"1000000000\" duration=\"1\" media=\"$Number$.m4s\"/>", fourHours
), "too-large", "Template: nanosecond segments");
throwsCode(() => videoSegments(
  "<SegmentTemplate duration=\"0.000000001\" media=\"$Number$.m4s\"/>", fourHours
), "too-large", "Template: fractional nanosecond segments");
throwsCode(() => videoSegments(
  "<SegmentTemplate duration=\"4\" endNumber=\"999999999999999\" media=\"$Number$.m4s\"/>"
), "too-large", "Template: huge endNumber");
throwsCode(() => videoSegments(
  `<SegmentTemplate duration="4" startNumber="0" endNumber="${LIMITS.MAX_SEGMENTS}" media="$Number$.m4s"/>`
), "too-large", "Template: one segment too many");
throwsCode(timelineMpd("t=\"0\" d=\"1\" r=\"-1\"", "timescale=\"1000000000\"", fourHours),
  "too-large", "Timeline: open-ended nanosecond repeat");
throwsCode(timelineMpd(`t="0" d="1000" r="${LIMITS.MAX_SEGMENTS}"`), "too-large", "Timeline: one repeat too many");
throwsCode(() => videoSegments(`<SegmentTemplate timescale="1000" media="$Time$.m4s"><SegmentTimeline>${
  "<S d=\"1\"/>".repeat(LIMITS.MAX_SEGMENTS + 1)
}</SegmentTimeline></SegmentTemplate>`), "too-large", "Timeline: too many entries");
assert.equal(videoSegments(`<SegmentTemplate timescale="1000" media="$Time$.m4s"><SegmentTimeline>${
  "<S d=\"1\"/>".repeat(LIMITS.MAX_SEGMENTS)
}</SegmentTimeline></SegmentTemplate>`).length, LIMITS.MAX_SEGMENTS);
throwsCode(() => videoSegments(`<SegmentList duration="1">${
  "<SegmentURL media=\"a.m4s\"/>".repeat(LIMITS.MAX_SEGMENTS + 1)
}</SegmentList>`), "too-large", "List: too many segments");
// Segments may add up to more than the limit even when no duration is declared.
throwsCode(timelineMpd("t=\"0\" d=\"3600\" r=\"4\"", "timescale=\"1\"", noDuration),
  "too-large", "Timeline: five hours of segments");
throwsCode(timelineMpd("t=\"0\" d=\"999999999999999\"", "timescale=\"1\"", noDuration),
  "too-large", "Timeline: one absurdly long segment");
throwsCode(() => videoSegments(
  "<SegmentTemplate duration=\"999999999999999\" endNumber=\"3\" media=\"$Number$.m4s\"/>", noDuration
), "too-large", "Template: absurdly long segments");
assert.equal(timelineMpd("t=\"0\" d=\"1000\"")().length, 1);
// Empty timelines and timelines that end before they start.
throwsCode(() => videoSegments(
  "<SegmentTemplate media=\"$Time$.m4s\"><SegmentTimeline/></SegmentTemplate>"
), "invalid", "Timeline: empty");
throwsCode(timelineMpd("t=\"99999999\" d=\"1000\" r=\"-1\""), "invalid", "Timeline: starts after the end");

// A 3 MB attribute or text node is rejected wherever it lands.
const huge = "a".repeat(3 * megabyte);
throwsCode(() => videoSegments(`<SegmentTemplate duration="30" media="${huge}$Number$.m4s"/>`),
  "invalid", "Huge media template");
throwsCode(() => videoSegments(`<SegmentTemplate duration="30" initialization="${huge}" media="$Number$.m4s"/>`),
  "invalid", "Huge initialization template");
throwsCode(() => videoSegments(`<SegmentTemplate duration="${huge}" media="$Number$.m4s"/>`),
  "invalid", "Huge duration");
throwsCode(() => videoSegments(`<SegmentTemplate timescale="${"9".repeat(3 * megabyte)}" duration="1" media="$Number$.m4s"/>`),
  "invalid", "Huge timescale");
throwsCode(timelineMpd(`t="0" d="1000" r="${"9".repeat(3 * megabyte)}"`), "invalid", "Huge repeat count");
throwsCode(() => videoSegments(`<BaseURL>${huge}</BaseURL>${template}`), "invalid", "Huge BaseURL");
throwsCode(() => videoSegments(template, `mediaPresentationDuration="PT${"9".repeat(3 * megabyte)}S"`),
  "invalid", "Huge presentation duration");
const hugeId = videoMpd(template).replace("id=\"v1\"", `id="${huge}"`);
assert.ok(hugeId.length < LIMITS.MAX_MANIFEST_BYTES);
throwsCode(() => Dash.parseMpd(hugeId, MANIFEST_URL), "invalid", "Huge representation id");
assert.equal(Dash.parseMpd(videoMpd(template).replace("avc1.64001f", huge), MANIFEST_URL).video[0].codecs.length, 128);
assert.equal(Dash.parseMpd(videoMpd(template, undefined, `frameRate="${huge}"`), MANIFEST_URL).video[0].frameRate, 0);
assert.equal(Dash.parseMpd(videoMpd(template, undefined, `sar="${huge}"`), MANIFEST_URL).video.length, 1);
assert.ok(Date.now() - numberStarted < 20000, "Hostile numbers must be rejected without long work");

// A valid result is always a plain, serializable structure.
const roundTripped = JSON.parse(JSON.stringify(ffmpeg));
assert.deepEqual(roundTripped, ffmpeg);
assert.equal(Dash.buildPlan(roundTripped, "0", "1").tracks[1].segments.length, 15);

console.log("All DASH manifest checks passed.");
