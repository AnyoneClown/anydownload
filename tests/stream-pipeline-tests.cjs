"use strict";

const assert = require("assert").strict;
const childProcess = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Streams = require("../extension/shared/streams.js");
const Hls = require("../extension/shared/hls.js");
const I18n = require("../extension/shared/i18n.js");
const Dash = require("../extension/shared/dash.js");
const Pipeline = require("../extension/stream/pipeline.js");
const Runner = require("../extension/stream/runner.js");

const MEDIABUNNY_PATH = path.resolve(__dirname, "../extension/vendor/mediabunny.min.mjs");
// The vendored file must stay the unmodified upstream release (AMO checks
// third-party libraries by checksum). Update both together.
const MEDIABUNNY_VERSION = "1.66.8";
const MEDIABUNNY_SHA256 = "e3792bdb58f6ea8de3d74a30b380057661a7621447a54df21090a0b3c8da8d8b";

async function rejectsWith(promise, expectedCode, label) {
  try {
    await promise;
  } catch (error) {
    assert.equal(error instanceof Streams.StreamError, true, `${label}: expected a StreamError, got ${error && error.stack}`);
    assert.equal(error.code, expectedCode, `${label}: ${error.message}`);
    return error;
  }
  throw new Error(`${label}: expected a rejection`);
}

function response(status, body, headers) {
  const bytes = body instanceof Uint8Array ? body : new Uint8Array(body || 0);
  const map = new Map(Object.entries(headers || {}).map(([name, value]) => [name.toLowerCase(), String(value)]));
  return {
    status,
    headers: { get: (name) => (map.has(name.toLowerCase()) ? map.get(name.toLowerCase()) : null) },
    body: {
      getReader() {
        let offset = 0;
        return {
          async read() {
            if (offset >= bytes.byteLength) {
              return { done: true, value: undefined };
            }
            const chunk = bytes.subarray(offset, Math.min(bytes.byteLength, offset + 1000));
            offset += chunk.byteLength;
            return { done: false, value: chunk };
          }
        };
      }
    }
  };
}

function sequence(length, seed) {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    bytes[index] = (index * 7 + (seed || 0)) & 0xff;
  }
  return bytes;
}

async function fetcherChecks() {
  const calls = [];
  const resource = sequence(5000);
  const fetcher = Pipeline.createFetcher({
    retryDelayMs: 1,
    referrer: "https://site.example/watch",
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith("/ranged")) {
        const match = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range);
        const start = Number(match[1]);
        const end = Number(match[2]);
        return response(206, resource.subarray(start, end + 1), { "Content-Range": `bytes ${start}-${end}/${resource.byteLength}` });
      }
      if (url.endsWith("/ignores-range")) {
        return response(200, resource, { "Content-Length": resource.byteLength });
      }
      if (url.endsWith("/flaky")) {
        return calls.filter((call) => call.url === url).length < 3 ? response(503) : response(200, resource);
      }
      if (url.endsWith("/down")) {
        return response(503);
      }
      if (url.endsWith("/forbidden")) {
        return response(403);
      }
      if (url.endsWith("/throws")) {
        throw new TypeError("NetworkError when attempting to fetch resource.");
      }
      if (url.endsWith("/short")) {
        return response(206, resource.subarray(0, 10), {});
      }
      if (url.endsWith("/no-total")) {
        return response(206, resource.subarray(0, 1), {});
      }
      if (url.endsWith("/huge-declared")) {
        return response(200, resource, { "Content-Length": 999999999 });
      }
      return response(200, resource);
    }
  });

  const whole = await fetcher.fetchBytes({ url: "https://cdn.example/whole", range: null }, 10000);
  assert.deepEqual(whole, resource);
  assert.equal(calls[0].init.credentials, "include");
  assert.equal(calls[0].init.referrer, "https://site.example/watch");
  assert.equal(calls[0].init.headers.Range, undefined);

  const ranged = await fetcher.fetchBytes({ url: "https://cdn.example/ranged", range: { start: 100, end: 299 } }, 10000);
  assert.deepEqual(ranged, resource.subarray(100, 300));
  assert.equal(calls.at(-1).init.headers.Range, "bytes=100-299");

  const sliced = await fetcher.fetchBytes({ url: "https://cdn.example/ignores-range", range: { start: 100, end: 299 } }, 10000);
  assert.deepEqual(sliced, resource.subarray(100, 300), "A 200 answer to a range request is sliced locally");
  await rejectsWith(
    fetcher.fetchBytes({ url: "https://cdn.example/ignores-range", range: { start: 4000, end: 4999 } }, 1000),
    "unsupported",
    "A server ignoring Range for a deep offset"
  );

  assert.equal(await fetcher.probeSize("https://cdn.example/ranged"), 5000);
  await rejectsWith(fetcher.probeSize("https://cdn.example/no-total"), "unsupported", "A probe without a total size");

  assert.deepEqual(await fetcher.fetchBytes({ url: "https://cdn.example/flaky", range: null }, 10000), resource);
  assert.equal(calls.filter((call) => call.url.endsWith("/flaky")).length, 3, "Transient failures are retried");
  await rejectsWith(fetcher.fetchBytes({ url: "https://cdn.example/down", range: null }, 10000), "network", "A persistent 503");
  assert.equal(calls.filter((call) => call.url.endsWith("/down")).length, 4, "Retries are bounded");
  const forbidden = await rejectsWith(fetcher.fetchBytes({ url: "https://cdn.example/forbidden", range: null }, 10000), "network", "HTTP 403");
  assert.match(forbidden.message, /cdn\.example answered HTTP 403/);
  assert.equal(calls.filter((call) => call.url.endsWith("/forbidden")).length, 1, "Client errors are not retried");
  await rejectsWith(fetcher.fetchBytes({ url: "https://cdn.example/throws", range: null }, 10000), "network", "A network failure");
  await rejectsWith(fetcher.fetchBytes({ url: "https://cdn.example/short", range: { start: 0, end: 99 } }, 10000), "network", "A truncated range");
  await rejectsWith(fetcher.fetchBytes({ url: "https://cdn.example/whole", range: null }, 100), "too-large", "A body above the limit");
  await rejectsWith(fetcher.fetchBytes({ url: "https://cdn.example/huge-declared", range: null }, 10000), "too-large", "A declared length above the limit");

  // Byte accounting never drifts when attempts fail.
  let counted = 0;
  const counting = Pipeline.createFetcher({
    retryDelayMs: 1,
    retries: 1,
    onBytes: (delta) => {
      counted += delta;
    },
    fetch: async (url) => (url.endsWith("/a") ? response(200, resource) : response(206, resource.subarray(0, 10)))
  });
  await counting.fetchBytes({ url: "https://cdn.example/a", range: null }, 10000);
  await rejectsWith(counting.fetchBytes({ url: "https://cdn.example/b", range: { start: 0, end: 99 } }, 10000), "network", "Truncated");
  assert.equal(counted, 5000, "Bytes of failed attempts are not counted");

  // Cancellation and timeouts.
  const controller = new AbortController();
  const hanging = Pipeline.createFetcher({
    signal: controller.signal,
    retryDelayMs: 1,
    fetch: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    })
  });
  const pendingFetch = hanging.fetchBytes({ url: "https://cdn.example/hang", range: null }, 10);
  controller.abort();
  await rejectsWith(pendingFetch, "cancelled", "An aborted job");
  await rejectsWith(hanging.fetchBytes({ url: "https://cdn.example/hang", range: null }, 10), "cancelled", "A fetch after cancellation");

  let attempts = 0;
  const slow = Pipeline.createFetcher({
    timeoutMs: 20,
    retries: 1,
    retryDelayMs: 1,
    fetch: (_url, init) => new Promise((_resolve, reject) => {
      attempts += 1;
      init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    })
  });
  const timeout = await rejectsWith(slow.fetchBytes({ url: "https://cdn.example/slow", range: null }, 10), "network", "A stalled server");
  assert.match(timeout.message, /stopped responding/);
  assert.equal(attempts, 2);
}

// Runs `task(now)` on a clock that jumps to the next timer as soon as nothing
// else is left to do. `now()` is the time in milliseconds since the start.
async function onFastClock(task) {
  const real = { setTimeout: global.setTimeout, clearTimeout: global.clearTimeout, now: Date.now };
  const startedAt = 1800000000000;
  const timers = new Map();
  let time = startedAt;
  let counter = 0;
  let done = false;
  global.setTimeout = (callback, milliseconds) => {
    counter += 1;
    timers.set(counter, { at: time + (Number(milliseconds) || 0), callback });
    return counter;
  };
  global.clearTimeout = (id) => timers.delete(id);
  Date.now = () => time;
  try {
    const running = task(() => time - startedAt);
    const finish = () => {
      done = true;
    };
    running.then(finish, finish);
    for (let idle = 0; !done && idle < 1000; idle += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      const [next] = Array.from(timers).sort((left, right) => left[1].at - right[1].at);
      if (!done && next) {
        idle = 0;
        timers.delete(next[0]);
        time = Math.max(time, next[1].at);
        next[1].callback();
      }
    }
    assert.equal(done, true, "The task waits for something that never happens");
    return await running;
  } finally {
    global.setTimeout = real.setTimeout;
    global.clearTimeout = real.clearTimeout;
    Date.now = real.now;
  }
}

// How long a running download keeps asking for a part.
async function patienceChecks() {
  const part = { url: "https://cdn.example/part", range: null };
  // `answer(now, attempt)` returns a response, throws, or returns null for a
  // server that stays silent.
  const ask = (answer, options, use) => onFastClock(async (now) => {
    const waits = [];
    const times = [];
    const fetcher = Pipeline.createFetcher({
      patienceMs: Streams.LIMITS.FETCH_PATIENCE_MS,
      onWait: () => waits.push(now()),
      ...options,
      fetch: async (_url, init) => {
        times.push(now());
        const reply = answer(now(), times.length);
        return reply || new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
    });
    let error = null;
    try {
      await (use || ((value) => value.fetchBytes(part, 1000)))(fetcher, now);
    } catch (reason) {
      error = reason;
    }
    return { error, times, waits, endedAt: now() };
  });
  const offline = () => {
    throw new TypeError("NetworkError when attempting to fetch resource.");
  };
  const good = () => response(200, sequence(10));

  const minute = await ask((now) => (now < 60000 ? offline() : good()));
  assert.equal(minute.error, null, "A minute without a connection does not cost the download");
  assert.equal(minute.waits.length > 0 && minute.waits[0] < 6000, true, "The user is told once the pauses get longer");
  assert.equal(minute.times.every((time, index) => !index || time - minute.times[index - 1] <= 15000), true, "It is noticed soon that the connection is back");

  const gone = await ask(offline);
  assert.equal(gone.error.code, "network");
  assert.equal(gone.endedAt > 70000 && gone.endedAt <= 100000, true, `A connection that stays away is given up after about 90 s (${gone.endedAt} ms)`);
  const dead = await ask(() => null);
  assert.match(dead.error.message, /stopped responding/);
  assert.equal(dead.endedAt > 70000 && dead.endedAt <= 110000, true, `So is a server that stays silent (${dead.endedAt} ms)`);

  const stalled = await ask((_now, attempt) => (attempt === 1 ? null : good()));
  assert.equal(stalled.error, null);
  assert.equal(stalled.endedAt < 25000, true, `A connection that went silent is replaced soon (${stalled.endedAt} ms)`);

  // The server says when to come back: in seconds, or as a date.
  const busy = (value) => (now, attempt) => (attempt === 1 ? response(429, null, { "Retry-After": value }) : good());
  assert.deepEqual((await ask(busy("8"))).times, [0, 8000]);
  assert.deepEqual((await ask(busy(new Date(1800000030000).toUTCString()))).times, [0, 30000]);
  assert.deepEqual((await ask(busy("3600"))).times, [0, 60000], "No server is waited for longer than a minute at once");
  assert.deepEqual((await ask(busy("soon"))).times, [0, 800]);

  // Reading a stream's description is not worth that much patience.
  for (const use of [(fetcher) => fetcher.fetchText(part.url, 1000), (fetcher) => fetcher.probeSize(part.url)]) {
    const brief = await ask(offline, null, use);
    assert.equal(brief.times.length, 4);
    assert.equal(brief.endedAt < 10000, true);
  }

  // Cancelling during a pause is immediate.
  const controller = new AbortController();
  const cancelled = await ask(offline, { signal: controller.signal, onWait: () => setImmediate(() => controller.abort()) });
  assert.equal(cancelled.error.code, "cancelled");
  assert.equal(cancelled.endedAt < 10000, true);
}

async function decryptorChecks() {
  const key = crypto.randomBytes(16);
  const iv = crypto.randomBytes(16);
  const plain = sequence(1000, 3);
  const cipher = crypto.createCipheriv("aes-128-cbc", key, iv);
  const encrypted = new Uint8Array(Buffer.concat([cipher.update(plain), cipher.final()]));
  let keyFetches = 0;
  const fetchBytes = async (locator) => {
    keyFetches += 1;
    if (locator.url.endsWith("/bad")) {
      return new Uint8Array(24);
    }
    return new Uint8Array(key);
  };
  const decrypt = Pipeline.createDecryptor(fetchBytes, crypto.webcrypto.subtle);
  const keyRef = { url: "https://keys.example/k", iv: iv.toString("hex") };
  assert.deepEqual(await decrypt(keyRef, encrypted), plain);
  assert.deepEqual(await decrypt(keyRef, encrypted), plain);
  assert.equal(keyFetches, 1, "Keys are fetched once per URL");
  await rejectsWith(decrypt(keyRef, encrypted.subarray(0, 100)), "invalid", "A ciphertext that is not block aligned");
  await rejectsWith(decrypt({ url: keyRef.url, iv: "0".repeat(32) }, encrypted.subarray(0, 16)), "invalid", "A wrong IV breaks the padding");
  await rejectsWith(decrypt({ url: "https://keys.example/bad", iv: keyRef.iv }, encrypted), "unsupported", "A key that is not 16 bytes");
  await rejectsWith(Pipeline.createDecryptor(fetchBytes, null)(keyRef, encrypted), "unsupported", "No WebCrypto");
}

async function readerChecks() {
  const init = { url: "https://cdn.example/init.mp4", range: null };
  const track = {
    segments: Array.from({ length: 10 }, (_value, index) => ({
      url: `https://cdn.example/${index}.m4s`, range: null, init, key: index === 3 ? { url: "https://k.example/k", iv: "0".repeat(32) } : null
    }))
  };
  let inFlight = 0;
  let peak = 0;
  const fetched = [];
  const fetchBytes = async (locator) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, locator.url.endsWith("/0.m4s") ? 15 : 2));
    inFlight -= 1;
    fetched.push(locator.url);
    return new Uint8Array([Number(/(\d+)\.m4s$/.exec(locator.url)?.[1] ?? 255)]);
  };
  const reader = Pipeline.createSegmentReader(track, fetchBytes, async (_key, bytes) => new Uint8Array([bytes[0] + 100]), 3);
  const order = [];
  for (let loaded = await reader.next(); loaded; loaded = await reader.next()) {
    order.push(loaded.data[0]);
    assert.deepEqual(loaded.init, new Uint8Array([255]));
  }
  assert.deepEqual(order, [0, 1, 2, 103, 4, 5, 6, 7, 8, 9], "Segments arrive in order and encrypted ones are decrypted");
  assert.equal(peak <= 4, true, `At most the window plus the shared init are in flight (saw ${peak})`);
  assert.equal(fetched.filter((url) => url.endsWith("init.mp4")).length, 1, "A shared initialization section is fetched once");

  // Two tracks share one request budget: together they stay within it, and
  // the track that is not being read keeps loading meanwhile.
  const budget = Pipeline.createRequestBudget(3);
  let sharedInFlight = 0;
  let sharedPeak = 0;
  const loadedWhileIdle = [];
  const sharedFetch = (label) => async (locator) => {
    sharedInFlight += 1;
    sharedPeak = Math.max(sharedPeak, sharedInFlight);
    await new Promise((resolve) => setTimeout(resolve, 3));
    sharedInFlight -= 1;
    loadedWhileIdle.push(label);
    return new Uint8Array([Number(/(\d+)\.m4s$/.exec(locator.url)?.[1] ?? 255)]);
  };
  const plainTrack = { segments: track.segments.map((segment) => ({ ...segment, key: null })) };
  const videoReader = Pipeline.createSegmentReader(plainTrack, sharedFetch("video"), async (_key, bytes) => bytes, 3, budget);
  const audioReader = Pipeline.createSegmentReader(plainTrack, sharedFetch("audio"), async (_key, bytes) => bytes, 3, budget);
  await audioReader.next();
  loadedWhileIdle.length = 0;
  const videoOrder = [];
  for (let loaded = await videoReader.next(); loaded; loaded = await videoReader.next()) {
    videoOrder.push(loaded.data[0]);
  }
  assert.deepEqual(videoOrder, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.ok(loadedWhileIdle.includes("audio"), "The other track keeps loading while one is read");
  assert.ok(sharedPeak <= 3, `Both tracks together stay within the budget (saw ${sharedPeak})`);
  const audioOrder = [];
  for (let loaded = await audioReader.next(); loaded; loaded = await audioReader.next()) {
    audioOrder.push(loaded.data[0]);
  }
  assert.deepEqual(audioOrder, [1, 2, 3, 4, 5, 6, 7, 8, 9]);

  const failing = Pipeline.createSegmentReader(track, async (locator) => {
    if (locator.url.endsWith("/2.m4s")) {
      throw new Streams.StreamError("network", "boom");
    }
    return new Uint8Array(1);
  }, async (_key, bytes) => bytes, 4);
  await failing.next();
  await failing.next();
  await rejectsWith(failing.next(), "network", "A failed segment surfaces in order");

  // One slow part does not leave the other requests idle: small parts are
  // read further ahead, large ones only as far as there are requests.
  for (const [bytes, expected] of [[1000, 6], [30 * 1024 * 1024, 3]]) {
    let release = null;
    let active = 0;
    let most = 0;
    const started = [];
    const ahead = Pipeline.createSegmentReader(plainTrack, async (locator) => {
      started.push(locator.url);
      active += 1;
      most = Math.max(most, active);
      await (locator.url.endsWith("/0.m4s") ? new Promise((resolve) => { release = resolve; }) : Promise.resolve());
      active -= 1;
      return { byteLength: locator === init ? 1 : bytes };
    }, null, 3, Pipeline.createRequestBudget(3), 6);
    const first = ahead.next();
    await new Promise((resolve) => setTimeout(resolve, 5));
    // The part that is being waited for is not one of those held.
    assert.equal(started.filter((url) => url !== init.url).length, expected + 1, `Parts of ${bytes} bytes`);
    assert.equal(most, 3);
    release();
    assert.equal((await first).index, 0);
  }
}

async function memorySinkChecks() {
  const sink = Pipeline.createMemorySink(10);
  await sink.write(new Uint8Array([1, 2, 3]), 0);
  await sink.write(new Uint8Array([4, 5]), 3);
  assert.equal(sink.size, 5);
  await rejectsWith(sink.write(new Uint8Array([9]), 0), "unsupported", "A rewrite needs scratch storage");
  await rejectsWith(sink.write(new Uint8Array(6), 5), "too-large", "The memory cap is enforced");
  const blob = await sink.finish("video/mp4");
  assert.equal(blob.type, "video/mp4");
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), new Uint8Array([1, 2, 3, 4, 5]));
  await sink.abort();
  assert.equal(sink.size, 0);
}

// --- Real remuxing, when ffmpeg is installed --------------------------------

function ffmpegAvailable() {
  return ["ffmpeg", "ffprobe"].every((tool) => childProcess.spawnSync(tool, ["-version"], { stdio: "ignore" }).status === 0);
}

function ffmpeg(directory, args) {
  const result = childProcess.spawnSync("ffmpeg", ["-loglevel", "error", "-y", ...args], { cwd: directory, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

function probe(file) {
  const result = childProcess.spawnSync("ffprobe", [
    "-v", "error", "-count_packets", "-show_entries", "format=duration:stream=codec_name,nb_read_packets", "-of", "json", file
  ], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  const decode = childProcess.spawnSync("ffmpeg", ["-v", "error", "-i", file, "-f", "null", "-"], { encoding: "utf8" });
  return {
    duration: Number(parsed.format.duration),
    streams: Object.fromEntries(parsed.streams.map((stream) => [stream.codec_name, Number(stream.nb_read_packets)])),
    decodeErrors: decode.stderr.trim()
  };
}

function fileFetch(rootDirectory, log) {
  return async (url, init) => {
    const parsed = new URL(url);
    const file = path.join(rootDirectory, decodeURIComponent(parsed.pathname));
    if (log) {
      log.push(parsed.pathname);
    }
    if (!file.startsWith(rootDirectory) || !fs.existsSync(file)) {
      return response(404);
    }
    const bytes = new Uint8Array(fs.readFileSync(file));
    const range = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range || "");
    if (range) {
      const start = Number(range[1]);
      const end = Math.min(bytes.byteLength - 1, Number(range[2]));
      return response(206, bytes.subarray(start, end + 1), { "Content-Range": `bytes ${start}-${end}/${bytes.byteLength}` });
    }
    return response(200, bytes, { "Content-Length": bytes.byteLength });
  };
}

function fileSink(file) {
  const handle = fs.openSync(file, "w");
  let size = 0;
  return {
    get size() {
      return size;
    },
    async write(data, position) {
      fs.writeSync(handle, data, 0, data.byteLength, position);
      size = Math.max(size, position + data.byteLength);
    },
    close() {
      fs.closeSync(handle);
    }
  };
}

async function hlsPlan(fetchImplementation, masterOrMediaUrl) {
  const fetcher = Pipeline.createFetcher({ fetch: fetchImplementation, retryDelayMs: 1 });
  const read = async (url) => Hls.parsePlaylist(new TextDecoder().decode(await fetcher.fetchBytes({ url, range: null }, 1e6)), url);
  const first = await read(masterOrMediaUrl);
  if (first.type === "media") {
    return Hls.buildPlan(first, null);
  }
  const variant = first.variants[0];
  const audio = Hls.audioForVariant(first, variant);
  return Hls.buildPlan(await read(variant.url), audio ? await read(audio.url) : null);
}

function packetTimes(file, selector, field) {
  return childProcess.spawnSync("ffprobe", [
    "-v", "error", "-select_streams", selector, "-show_entries", `packet=${field || "pts_time"}`, "-of", "csv=p=0", file
  ], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean).map((line) => parseFloat(line)).sort((left, right) => left - right);
}

// The longest pause between two packets that follow each other.
function longestHole(times) {
  return times.reduce((most, time, index) => Math.max(most, index ? time - times[index - 1] : 0), 0);
}

// Sound is decoded in the order it is heard: any other decode times let a
// player that goes by them play it early or late.
function steadySound(file) {
  assert.deepEqual(packetTimes(file, "a", "dts_time"), packetTimes(file, "a"), `Decode times of the sound in ${path.basename(file)}`);
}

function playlist(...lines) {
  return ["#EXTM3U", "#EXT-X-TARGETDURATION:2", ...lines, "#EXT-X-ENDLIST", ""].join("\n");
}

const parts = (...names) => names.flatMap((name) => ["#EXTINF:2,", name]);

// Streams that packagers and servers get slightly wrong, or build in a way
// the ordinary ones do not. `run` is the one of remuxChecks, whose fixtures
// (six seconds in parts of two) are used again.
async function unusualStreamChecks(MB, directory, source, run) {
  const write = (name, ...lines) => fs.writeFileSync(path.join(directory, name), playlist(...lines));
  const output = (name) => path.join(directory, `${name}.out`);
  for (const name of ["odd", "packed"]) {
    fs.mkdirSync(path.join(directory, name));
  }
  const ts = ["../ts/seg000.ts", "../ts/seg001.ts", "../ts/seg002.ts"];

  // Sound that starts after a silent opening, and a picture that starts after
  // a spoken one, are both in the file.
  ffmpeg(directory, [...source, "-t", "2", "-map", "0:v", "-f", "mpegts", "odd/silent.ts"]);
  ffmpeg(directory, [...source, "-t", "2", "-map", "1:a", "-f", "mpegts", "odd/spoken.ts"]);
  for (const opening of ["silent", "spoken"]) {
    write(`odd/${opening}.m3u8`, ...parts(`${opening}.ts`), "#EXT-X-DISCONTINUITY", ...parts(...ts));
    const opened = await run(opening, `odd/${opening}.m3u8`);
    assert.deepEqual(Object.keys(opened.probe.streams).sort(), ["aac", "h264"], `${opening} opening`);
    assert.equal(opened.probe.streams.h264, opening === "silent" ? 200 : 150);
    assert.equal(opened.probe.decodeErrors, "");
    assert.equal(opened.result.notice, "");
    const late = packetTimes(output(opening), opening === "silent" ? "a" : "v")[0];
    assert.equal(Math.abs(late - 2) < 0.1, true, `What starts late keeps its place (${late})`);
  }
  // Beyond the parts that load ahead nothing can be added any more; the file
  // is finished and what it lacks is named.
  write("odd/later.m3u8", ...parts("silent.ts", "silent.ts", "silent.ts").flatMap((line) => (line.endsWith(".ts") ? [line, "#EXT-X-DISCONTINUITY"] : [line])),
    ...parts(...ts));
  const later = await run("later", "odd/later.m3u8", { concurrency: 1 });
  assert.deepEqual(later.probe.streams, { h264: 300 });
  assert.equal(later.result.notice, Pipeline.NOTICES.audio);
  // The job hands that on: to whoever started it and to the job's record.
  const reports = [];
  const saved = [];
  const outcome = await Runner.runJob({
    browser: {
      permissions: { contains: async () => true },
      storage: { local: { get: async () => ({ [Streams.SETTINGS_KEY]: { concurrency: 1 } }) } },
      downloads: { download: async (details) => saved.push(details.filename), search: async () => [{ state: "complete" }] }
    },
    window: { crypto: crypto.webcrypto, URL: { createObjectURL: () => "blob:x", revokeObjectURL: () => undefined } },
    navigator: { storage: {}, locks: { request: async () => undefined } },
    report: (record) => reports.push(record),
    loadMediaLibrary: async () => MB
  }, {
    id: "job-00000001", key: "", controller: new AbortController(), title: "A film", pageUrl: "https://site.example/", pageTitle: "A film",
    folder: "Films", permission: true, option: { label: "", resolve: async () => ({ mode: "segments", plan: later.plan }) },
    makeFetcher: (signal, onBytes, headers, retrying) => Pipeline.createFetcher({ ...retrying, fetch: fileFetch(directory), signal, onBytes, headers })
  }, null);
  assert.equal(outcome.state, "complete", outcome.message);
  assert.equal(saved.length, 1);
  assert.equal(outcome.notice, later.result.notice);
  assert.deepEqual([reports.at(-1).state, reports.at(-1).error], ["complete", later.result.notice]);

  // Packed audio: every part starts at zero, and only a tag in front of it
  // says where it belongs (here half a second after the picture starts, or
  // with a hole of three seconds). Without the tag the parts follow each other.
  ffmpeg(directory, [...source, "-map", "1:a", "-f", "adts", "packed/all.aac"]);
  ffmpeg(directory, [...source, "-map", "0:v", "-f", "hls", "-hls_time", "2", "-hls_playlist_type", "vod",
    "-hls_segment_filename", "packed/v%d.ts", "packed/v.m3u8"]);
  const all = fs.readFileSync(path.join(directory, "packed/all.aac"));
  const frames = [];
  for (let offset = 0; offset < all.length;) {
    const size = ((all[offset + 3] & 3) << 11) | (all[offset + 4] << 3) | (all[offset + 5] >> 5);
    frames.push(all.subarray(offset, offset + size));
    offset += size;
  }
  const videoStart = packetTimes(path.join(directory, "packed/v0.ts"), "v")[0];
  const tag = (seconds) => {
    const body = Buffer.concat([Buffer.from("com.apple.streaming.transportStreamTimestamp\u0000", "latin1"), Buffer.alloc(8)]);
    body.writeBigUInt64BE(BigInt(Math.round(seconds * 90000)), body.length - 8);
    return Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, body.length + 10]), Buffer.from("PRIV"),
      Buffer.from([0, 0, 0, body.length, 0, 0]), body]);
  };
  const perPart = 43;
  for (const kind of ["tagged", "holed", "plain"]) {
    const names = [];
    const late = kind === "plain" ? 0 : 0.5;
    for (let index = 0; index < frames.length; index += perPart) {
      names.push(`${kind}${names.length}.aac`);
      fs.writeFileSync(path.join(directory, "packed", names.at(-1)), Buffer.concat([
        ...(kind === "plain" ? [] : [tag(videoStart + late + index * 1024 / 44100)]), ...frames.slice(index, index + perPart)
      ]));
    }
    write(`packed/${kind}.m3u8`, ...names.flatMap((name, index) => [
      ...(kind === "holed" && index > 0 && index < 4 ? ["#EXT-X-GAP"] : []), "#EXTINF:1,", name
    ]));
    fs.writeFileSync(path.join(directory, `packed/${kind}-master.m3u8`), [
      "#EXTM3U", `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",DEFAULT=YES,URI="${kind}.m3u8"`,
      '#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=160x90,AUDIO="a"', "v.m3u8", ""
    ].join("\n"));
    const packed = await run(kind, `packed/${kind}-master.m3u8`);
    const times = packetTimes(output(kind), "a");
    assert.equal(packed.probe.streams.h264, 150);
    const expected = frames.map((_frame, index) => late + index * 1024 / 44100)
      .filter((_time, index) => kind !== "holed" || index < perPart || index >= perPart * 4);
    assert.equal(times.length, expected.length, `${kind}: every sound packet is kept`);
    assert.equal(times.every((time, index) => Math.abs(time - expected[index]) < 0.002), true, `${kind}: the sound is where it belongs`);
    assert.equal(packed.probe.decodeErrors, "");
    steadySound(output(kind));
  }

  // Parts that were encoded one by one overlap a little: the sound by its
  // lead-in, the picture here by two frames.
  for (const index of [0, 1, 2]) {
    ffmpeg(directory, [...source, "-t", "2.08", "-muxdelay", "0", "-output_ts_offset", String(10 + index * 2), "-f", "mpegts", `odd/own${index}.ts`]);
  }
  write("odd/own.m3u8", ...parts("own0.ts", "own1.ts", "own2.ts"));
  const own = await run("own", "odd/own.m3u8");
  assert.equal(own.probe.streams.h264, 156, "No picture is lost where parts overlap");
  assert.equal(Math.abs(own.probe.duration - 6.1) < 0.1, true, `Overlapping parts do not make the video longer (${own.probe.duration})`);
  const ownAudio = packetTimes(output("own"), "a");
  assert.equal(longestHole(ownAudio) < 0.05, true, "The sound has no holes");
  steadySound(output("own"));
  assert.equal(ownAudio.every((time, index) => !index || time > ownAudio[index - 1]), true, "No sound is there twice");

  // One empty part is skipped, the last one silently; two in a row are not.
  fs.writeFileSync(path.join(directory, "odd/empty.ts"), "");
  write("odd/tail.m3u8", ...parts(...ts, "empty.ts"));
  write("odd/middle.m3u8", ...parts(ts[0], "empty.ts", ts[1], ts[2]));
  write("odd/hollow.m3u8", ...parts(ts[0], "empty.ts", "empty.ts", ts[1]));
  const tail = await run("tail", "odd/tail.m3u8");
  assert.deepEqual([tail.probe.streams.h264, tail.result.notice], [150, ""]);
  assert.equal(tail.progress.at(-1).segmentsDone, 4);
  const middle = await run("middle", "odd/middle.m3u8");
  assert.deepEqual([middle.probe.streams.h264, middle.result.notice],
    [150, Pipeline.NOTICES.parts]);
  const hollow = await rejectsWith(run("hollow", "odd/hollow.m3u8"), "invalid", "Two empty parts in a row");
  assert.match(hollow.message, /^Part 3 of the stream could not be read/);

  // The key in front of an initialization section covers it too, unless the
  // packager left it readable.
  const key = crypto.randomBytes(16);
  const iv = crypto.randomBytes(16);
  const encrypt = (name) => {
    const cipher = crypto.createCipheriv("aes-128-cbc", key, iv);
    return Buffer.concat([cipher.update(fs.readFileSync(path.join(directory, name))), cipher.final()]);
  };
  const media = ["s0_000.m4s", "s0_001.m4s", "s0_002.m4s"];
  fs.writeFileSync(path.join(directory, "odd/key.bin"), key);
  fs.writeFileSync(path.join(directory, "odd/init.mp4"), encrypt("sep/init_0.mp4"));
  media.forEach((name) => fs.writeFileSync(path.join(directory, "odd", name), encrypt(`sep/${name}`)));
  for (const [name, init] of [["locked", "init.mp4"], ["open", "../sep/init_0.mp4"]]) {
    write(`odd/${name}.m3u8`, `#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x${iv.toString("hex")}`, `#EXT-X-MAP:URI="${init}"`, ...parts(...media));
    const decrypted = await run(name, `odd/${name}.m3u8`);
    assert.equal(decrypted.probe.streams.h264, 150, `${name} initialization section`);
    assert.equal(decrypted.probe.decodeErrors, "");
  }

  // DASH parts of equal length: how many there are follows from the length of
  // the presentation, so the last ones may not exist. One of them missing is
  // rounding, more are named, and a hole before the end is a failure.
  const manifest = (seconds, audioAttributes, audioName) => Dash.buildPlan(Dash.parseMpd(`<MPD type="static" mediaPresentationDuration="PT${seconds}S"><Period>
    <AdaptationSet mimeType="video/mp4"><SegmentTemplate duration="2" startNumber="0" initialization="init_0.mp4" media="s0_$Number%03d$.m4s"/>
      <Representation id="v" bandwidth="2" height="90"/></AdaptationSet>
    <AdaptationSet mimeType="audio/mp4"><SegmentTemplate timescale="1000" duration="2000" startNumber="0" ${audioAttributes}/>
      <Representation id="a" bandwidth="1" codecs="mp4a.40.2"/></AdaptationSet>
    </Period></MPD>`, `https://fixture.example/${audioName}/manifest.mpd`), "v", "a");
  const plainAudio = 'initialization="init_1.mp4" media="s1_$Number%03d$.m4s"';
  const rounded = await run("rounded", manifest(8, plainAudio, "sep"));
  assert.deepEqual([rounded.probe.streams.h264, rounded.result.notice], [150, ""]);
  assert.equal(rounded.progress.at(-1).segmentsDone, rounded.progress.at(-1).segmentsTotal);
  assert.equal((await run("short", manifest(10, plainAudio, "sep"))).result.notice, Pipeline.NOTICES.parts);
  const files = fileFetch(directory);
  await rejectsWith(run("absent", manifest(6, plainAudio, "sep"), {
    fetcher: Pipeline.createFetcher({ fetch: async (url, init) => (url.endsWith("s1_001.m4s") ? response(404) : files(url, init)) })
  }), "network", "A missing part with parts after it");

  // Each track has a clock of its own, and the manifest says where it starts.
  fs.mkdirSync(path.join(directory, "clock"));
  ffmpeg(directory, [...source, "-map", "1:a", "-output_ts_offset", "100", "-f", "hls", "-hls_time", "2", "-hls_playlist_type", "vod",
    "-hls_segment_type", "fmp4", "-hls_segment_filename", "clock/a%d.m4s", "-hls_fmp4_init_filename", "ai.mp4", "clock/a.m3u8"]);
  for (const name of ["init_0.mp4", ...media]) {
    fs.copyFileSync(path.join(directory, "sep", name), path.join(directory, "clock", name));
  }
  await run("clock", manifest(6, 'presentationTimeOffset="100000" initialization="ai.mp4" media="a$Number$.m4s"', "clock"));
  const [videoAt, audioAt] = ["v", "a"].map((selector) => packetTimes(output("clock"), selector)[0]);
  assert.equal(Math.abs(videoAt - audioAt) < 0.05, true, `Sound and picture start together (${videoAt} and ${audioAt})`);

  // A whole file on a 90 kHz clock.
  ffmpeg(directory, [...source, "-f", "mpegts", "files/clock.ts"]);
  const clockSink = fileSink(output("clock"));
  await Pipeline.downloadFiles({
    MB, files: [{ url: "https://fixture.example/files/clock.ts", type: "muxed" }], sink: clockSink, fetcher: Pipeline.createFetcher({ fetch: files })
  });
  clockSink.close();
  assert.equal(probe(output("clock")).streams.h264, 150);
  steadySound(output("clock"));

  // A whole file is read with as many requests at once as the settings allow,
  // and no block twice.
  ffmpeg(directory, ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "90", "-ac", "2", "-c:a", "pcm_s16le", "files/long.mov"]);
  let active = 0;
  let most = 0;
  const ranges = [];
  const sink = fileSink(output("long"));
  const long = await Pipeline.downloadFiles({
    MB,
    files: [{ url: "https://fixture.example/files/long.mov", type: "muxed" }],
    sink,
    concurrency: 4,
    fetcher: Pipeline.createFetcher({ fetch: async (url, init) => {
      active += 1;
      most = Math.max(most, active);
      ranges.push(init.headers.Range);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active -= 1;
      return files(url, init);
    } })
  });
  sink.close();
  assert.equal(Math.abs(long.durationSeconds - 90) < 0.1, true);
  assert.equal(probe(output("long")).decodeErrors, "");
  assert.equal(most, 4);
  assert.equal(new Set(ranges).size, ranges.length, "No part of the file is read twice");
}

async function remuxChecks(MB) {
  if (!ffmpegAvailable()) {
    // CI installs ffmpeg, so there a missing one is a broken setup, not a skip.
    if (process.env.CI) {
      throw new Error("ffmpeg and ffprobe are required when CI is set: the real remuxing checks cannot run.");
    }
    console.log("SKIPPED: ffmpeg is not installed, so the real remuxing checks did not run.");
    return;
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "anydownload-stream-test-"));
  try {
    const source = [
      "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=25",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
      "-t", "6", "-c:v", "libx264", "-preset", "ultrafast", "-g", "25", "-keyint_min", "25", "-sc_threshold", "0",
      "-pix_fmt", "yuv420p", "-b:v", "100k", "-c:a", "aac", "-b:a", "48k", "-ac", "2"
    ];
    const hls = ["-f", "hls", "-hls_time", "2", "-hls_playlist_type", "vod"];
    for (const name of ["ts", "fmp4", "sep", "aes", "disc", "files", "large", "change"]) {
      fs.mkdirSync(path.join(directory, name));
    }
    ffmpeg(directory, [...source, ...hls, "-hls_segment_filename", "ts/seg%03d.ts", "ts/index.m3u8"]);
    ffmpeg(directory, [...source, ...hls, "-hls_segment_type", "fmp4", "-hls_flags", "single_file", "fmp4/index.m3u8"]);
    ffmpeg(directory, [
      ...source, "-map", "0:v", "-map", "1:a", ...hls, "-hls_segment_type", "fmp4",
      "-var_stream_map", "v:0,agroup:aud a:0,agroup:aud,default:yes", "-master_pl_name", "master.m3u8",
      "-hls_segment_filename", "sep/s%v_%03d.m4s", "-hls_fmp4_init_filename", "init_%v.mp4", "sep/s%v.m3u8"
    ]);
    fs.writeFileSync(path.join(directory, "aes/key.bin"), crypto.randomBytes(16));
    fs.writeFileSync(path.join(directory, "aes/keyinfo"), `key.bin\n${path.join(directory, "aes/key.bin")}\n`);
    ffmpeg(directory, [...source, ...hls, "-hls_key_info_file", "aes/keyinfo", "-hls_segment_filename", "aes/seg%03d.ts", "aes/index.m3u8"]);
    ffmpeg(directory, [...source, "-map", "0:v", "-an", "-movflags", "+faststart", "files/video.mp4"]);
    // The same content at another picture size and sample rate.
    ffmpeg(directory, [
      "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=25", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=22050",
      "-t", "4", "-c:v", "libx264", "-preset", "ultrafast", "-g", "25", "-sc_threshold", "0", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-ac", "2", ...hls, "-hls_segment_filename", "large/seg%03d.ts", "large/index.m3u8"
    ]);
    ffmpeg(directory, [...source, "-map", "1:a", "-vn", "files/audio.m4a"]);
    // A playlist that plays the same three segments twice with a
    // discontinuity in between: timestamps restart and must be rebased.
    const tsSegments = fs.readFileSync(path.join(directory, "ts/index.m3u8"), "utf8")
      .split("\n").filter((line) => line && !line.startsWith("#"));
    fs.writeFileSync(path.join(directory, "disc/index.m3u8"), [
      "#EXTM3U", "#EXT-X-TARGETDURATION:2",
      ...tsSegments.flatMap((name) => ["#EXTINF:2,", `../ts/${name}`]),
      "#EXT-X-DISCONTINUITY",
      ...tsSegments.flatMap((name) => ["#EXTINF:2,", `../ts/${name}`]),
      "#EXT-X-ENDLIST", ""
    ].join("\n"));
    // An inserted part (an ad) in another format after a discontinuity.
    const largeSegments = fs.readFileSync(path.join(directory, "large/index.m3u8"), "utf8")
      .split("\n").filter((line) => line && !line.startsWith("#"));
    fs.writeFileSync(path.join(directory, "change/index.m3u8"), [
      "#EXTM3U", "#EXT-X-TARGETDURATION:2",
      ...tsSegments.flatMap((name) => ["#EXTINF:2,", `../ts/${name}`]),
      "#EXT-X-DISCONTINUITY",
      ...largeSegments.flatMap((name) => ["#EXTINF:2,", `../large/${name}`]),
      "#EXT-X-ENDLIST", ""
    ].join("\n"));
    // Separate audio and video playlists that play their periods four times,
    // with a discontinuity before each repeat. The audio of a period runs a
    // little longer than its video.
    for (const variant of ["0", "1"]) {
      const body = fs.readFileSync(path.join(directory, `sep/s${variant}.m3u8`), "utf8").split("\n")
        .filter((line) => line.startsWith("#EXTINF") || line.startsWith("#EXT-X-MAP") || (line && !line.startsWith("#")));
      const lines = ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-TARGETDURATION:2"];
      for (let period = 0; period < 4; period += 1) {
        lines.push(...(period ? ["#EXT-X-DISCONTINUITY"] : []), ...body);
      }
      fs.writeFileSync(path.join(directory, `sep/d${variant}.m3u8`), [...lines, "#EXT-X-ENDLIST", ""].join("\n"));
    }
    fs.writeFileSync(path.join(directory, "sep/dmaster.m3u8"), fs.readFileSync(path.join(directory, "sep/master.m3u8"), "utf8")
      .replace(/s0\.m3u8/g, "d0.m3u8").replace(/s1\.m3u8/g, "d1.m3u8"));

    // `stream` is the path of a playlist or a finished plan.
    const run = async (name, stream, extra) => {
      const requests = [];
      const fetchImplementation = fileFetch(directory, requests);
      const plan = typeof stream === "string" ? await hlsPlan(fetchImplementation, `https://fixture.example/${stream}`) : stream;
      const output = path.join(directory, `${name}.out`);
      const sink = fileSink(output);
      const progress = [];
      const result = await Pipeline.downloadSegments({
        MB,
        plan,
        sink,
        fetcher: Pipeline.createFetcher({ fetch: fetchImplementation, retryDelayMs: 1 }),
        subtle: crypto.webcrypto.subtle,
        onProgress: (value) => progress.push(value),
        ...extra
      });
      sink.close();
      return { result, plan, probe: probe(output), progress, requests, size: sink.size };
    };

    const ts = await run("ts", "ts/index.m3u8");
    assert.equal(ts.result.extension, "mp4");
    assert.deepEqual(Object.keys(ts.probe.streams).sort(), ["aac", "h264"]);
    assert.equal(ts.probe.streams.h264, 150, "Every video frame of the TS stream is kept");
    assert.equal(ts.probe.decodeErrors, "");
    assert.equal(Math.abs(ts.probe.duration - 6) < 0.2, true, `TS duration ${ts.probe.duration}`);
    assert.equal(ts.progress.at(-1).segmentsDone, ts.progress.at(-1).segmentsTotal);
    assert.equal(ts.progress.at(-1).segmentsTotal, 3);

    const fmp4 = await run("fmp4", "fmp4/index.m3u8");
    assert.equal(fmp4.probe.streams.h264, 150, "Byte-range fMP4 segments are kept completely");
    assert.equal(fmp4.probe.decodeErrors, "");
    assert.equal(fmp4.plan.tracks[0].segments[0].range !== null, true, "The single-file fixture uses byte ranges");

    const separate = await run("sep", "sep/master.m3u8");
    assert.equal(separate.plan.tracks.length, 2);
    assert.equal(separate.probe.streams.h264, 150);
    assert.equal(separate.probe.streams.aac > 200, true, "The separate audio rendition is merged");
    assert.equal(separate.probe.decodeErrors, "");

    const aes = await run("aes", "aes/index.m3u8");
    assert.equal(aes.plan.tracks[0].segments[0].key !== null, true);
    assert.equal(aes.probe.streams.h264, 150, "AES-128 segments are decrypted");
    assert.equal(aes.probe.decodeErrors, "");
    assert.equal(aes.requests.filter((name) => name.endsWith("key.bin")).length, 1);

    const fragmented = await run("fragmented", "ts/index.m3u8", { fragmented: true });
    assert.equal(fragmented.probe.streams.h264, 150, "Append-only output keeps every frame");
    assert.equal(fragmented.probe.decodeErrors, "");
    // The 90 kHz clock of these parts cannot say exactly when 44.1 kHz sound starts.
    steadySound(path.join(directory, "ts.out"));
    const flags = childProcess.spawnSync("ffprobe", [
      "-v", "error", "-select_streams", "a", "-show_entries", "packet=flags", "-of", "csv=p=0", path.join(directory, "ts.out")
    ], { encoding: "utf8" }).stdout.trim().split("\n");
    assert.equal(flags.every((value) => value.startsWith("K")), true, "A player may start with any packet of the sound");
    steadySound(path.join(directory, "fragmented.out"));

    const discontinuity = await run("disc", "disc/index.m3u8");
    assert.equal(discontinuity.probe.streams.h264, 300);
    assert.equal(Math.abs(discontinuity.probe.duration - 12) < 0.3, true, `Rebased duration ${discontinuity.probe.duration}`);
    assert.equal(discontinuity.probe.decodeErrors, "");

    // Audio and video start each period together as in the source; the
    // difference does not grow with every discontinuity.
    const periods = await run("sepdisc", "sep/dmaster.m3u8");
    assert.equal(periods.probe.decodeErrors, "");
    const video = packetTimes(path.join(directory, "sepdisc.out"), "v");
    const audio = packetTimes(path.join(directory, "sepdisc.out"), "a");
    assert.equal(video.length, 600);
    const lags = [0, 1, 2, 3].map((period) =>
      audio[Math.round(period * audio.length / 4)] - video[period * 150]);
    assert.ok(Math.max(...lags) - Math.min(...lags) < 0.002,
      `Audio stays with video across discontinuities (audio minus video per period: ${lags.map((lag) => lag.toFixed(4)).join(", ")})`);

    // A part in another format cannot continue the file.
    const changed = await rejectsWith(run("change", "change/index.m3u8"), "unsupported", "A format change after a discontinuity");
    assert.match(changed.message, /changes its format/);

    await unusualStreamChecks(MB, directory, source, run);

    // Whole-file tracks: a video-only and an audio-only file are merged.
    const fileRequests = [];
    const fileFetcher = Pipeline.createFetcher({ fetch: fileFetch(directory, fileRequests), retryDelayMs: 1 });
    const merged = path.join(directory, "merged.out");
    const mergedSink = fileSink(merged);
    const mergedResult = await Pipeline.downloadFiles({
      MB,
      files: [
        { url: "https://fixture.example/files/video.mp4", type: "video" },
        { url: "https://fixture.example/files/audio.m4a", type: "audio" }
      ],
      sink: mergedSink,
      fetcher: fileFetcher
    });
    mergedSink.close();
    const mergedProbe = probe(merged);
    assert.equal(mergedResult.extension, "mp4");
    assert.equal(mergedProbe.streams.h264, 150);
    assert.equal(mergedProbe.streams.aac > 200, true);
    assert.equal(mergedProbe.decodeErrors, "");
    await rejectsWith(Pipeline.downloadFiles({
      MB,
      files: [{ url: "https://fixture.example/files/video.mp4", type: "video" }],
      sink: fileSink(path.join(directory, "small.out")),
      fetcher: fileFetcher,
      maximumBytes: 1000
    }), "too-large", "A file above the output limit");

    // A corrupt segment fails the whole job instead of producing a partial file.
    const corruptFetch = fileFetch(directory);
    const corrupt = async (url, init) => (url.endsWith("seg001.ts") ? response(200, crypto.randomBytes(4000)) : corruptFetch(url, init));
    const corruptPlan = await hlsPlan(fileFetch(directory), "https://fixture.example/ts/index.m3u8");
    await rejectsWith(Pipeline.downloadSegments({
      MB,
      plan: corruptPlan,
      sink: fileSink(path.join(directory, "corrupt.out")),
      fetcher: Pipeline.createFetcher({ fetch: corrupt, retryDelayMs: 1 }),
      subtle: crypto.webcrypto.subtle
    }), "invalid", "A corrupt segment");

    // A missing segment is a network failure, and cancellation stops promptly.
    const missing = async (url, init) => (url.endsWith("seg002.ts") ? response(404) : corruptFetch(url, init));
    await rejectsWith(Pipeline.downloadSegments({
      MB,
      plan: corruptPlan,
      sink: fileSink(path.join(directory, "missing.out")),
      fetcher: Pipeline.createFetcher({ fetch: missing, retryDelayMs: 1 }),
      subtle: crypto.webcrypto.subtle
    }), "network", "A missing segment");
    const controller = new AbortController();
    const cancelled = Pipeline.downloadSegments({
      MB,
      plan: corruptPlan,
      sink: fileSink(path.join(directory, "cancelled.out")),
      fetcher: Pipeline.createFetcher({ fetch: fileFetch(directory), retryDelayMs: 1, signal: controller.signal }),
      subtle: crypto.webcrypto.subtle,
      signal: controller.signal,
      onProgress: () => controller.abort()
    });
    await rejectsWith(cancelled, "cancelled", "A cancelled download");
    console.log("Real remuxing checks passed (HLS TS, fMP4 byte ranges, separate audio, AES-128, discontinuity, file merge, unusual streams).");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

(async () => {
  const digest = crypto.createHash("sha256").update(fs.readFileSync(MEDIABUNNY_PATH)).digest("hex");
  assert.equal(digest, MEDIABUNNY_SHA256, `extension/vendor/mediabunny.min.mjs must be the unmodified Mediabunny ${MEDIABUNNY_VERSION} release file`);
  assert.equal(fs.existsSync(path.resolve(__dirname, "../extension/vendor/mediabunny.LICENSE.txt")), true, "The Mediabunny licence must ship with it");

  await fetcherChecks();
  await patienceChecks();
  await decryptorChecks();
  await readerChecks();
  await memorySinkChecks();
  // npm run i18n finds the texts of errors, not these.
  const { localize } = I18n.create({ language: "uk", locales: { uk: require("../extension/locales/uk.js") } });
  for (const notice of Object.values(Pipeline.NOTICES)) {
    assert.notEqual(localize(notice), notice, `A Ukrainian text for "${notice}"`);
  }
  const MB = await import(MEDIABUNNY_PATH);
  for (const name of ["Input", "Output", "BufferSource", "CustomSource", "StreamTarget", "Mp4OutputFormat", "MkvOutputFormat", "EncodedPacketSink", "EncodedVideoPacketSource", "EncodedAudioPacketSource", "ALL_FORMATS"]) {
    assert.equal(name in MB, true, `Mediabunny must export ${name}`);
  }
  await remuxChecks(MB);
  console.log("All stream pipeline checks passed.");
  require("./support/finished.cjs")();
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
