(function attachAnyDownloadStreamPipeline(root) {
  "use strict";

  const Streams = root.AnyDownloadStreams || (
    typeof module === "object" && module.exports ? require("../shared/streams.js") : null
  );
  const { LIMITS, StreamError, fail } = Streams;

  // The streaming-video download pipeline: bounded fetching with retries,
  // AES-128 segment decryption, per-segment demuxing and remuxing into one
  // file. The media library (Mediabunny) and the output sink are injected so
  // the same code runs in the extension page and in Node tests.
  //
  // Every segment is demuxed on its own (together with its initialization
  // section), so memory is bounded by the fetch window and nothing depends on
  // a sliding read cache over a multi-gigabyte stream.

  const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
  const MISSING_STATUS = new Set([404, 410]);
  const MAX_RETRY_DELAY_MS = 15 * 1000;
  const MAX_RETRY_AFTER_MS = 60 * 1000;
  // Shorter pauses before a retry are not worth telling the user about.
  const NOTICEABLE_WAIT_MS = 3 * 1000;
  const OUTPUT_CHUNK_BYTES = 4 * 1024 * 1024;
  const FILE_BLOCK_BYTES = 2 * 1024 * 1024;
  const FILE_CACHE_BLOCKS = 16;
  const DISCONTINUITY_TOLERANCE_SECONDS = 2;
  const PACKED_AUDIO_CLOCK = "com.apple.streaming.transportStreamTimestamp";
  // What a finished file lacks. The pages translate it.
  const NOTICES = Object.freeze({
    audio: "This file has no sound: the sound starts only partway through the stream.",
    video: "This file has no picture: the picture starts only partway through the stream.",
    parts: "The server did not have every part of this stream, so the file has a gap or ends early."
  });

  function throwIfAborted(signal) {
    if (signal && signal.aborted) {
      fail("cancelled", "The download was cancelled.");
    }
  }

  function delay(milliseconds, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        reject(new StreamError("cancelled", "The download was cancelled."));
        return;
      }
      const timer = setTimeout(() => {
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
        resolve();
      }, milliseconds);
      function onAbort() {
        clearTimeout(timer);
        reject(new StreamError("cancelled", "The download was cancelled."));
      }
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  function concatenate(parts, total) {
    if (parts.length === 1 && parts[0].byteLength === total) {
      return parts[0];
    }
    const result = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      result.set(part, offset);
      offset += part.byteLength;
    }
    return result;
  }

  function hostLabel(url) {
    try {
      return new URL(url).hostname;
    } catch (_error) {
      return "the server";
    }
  }

  // Retry-After in milliseconds: a number of seconds or a date.
  function retryAfterOf(value) {
    const text = String(value || "").trim();
    const wait = /^\d{1,9}$/.test(text) ? Number(text) * 1000 : Date.parse(text) - Date.now();
    return wait > 0 ? Math.min(wait, MAX_RETRY_AFTER_MS) : 0;
  }

  // Creates `fetchBytes(locator, maximumBytes)` and `probeSize(url)`.
  //
  // options: fetch, signal, referrer, headers, timeoutMs, retries,
  // retryDelayMs, patienceMs, onBytes(delta), onWait(), credentials
  //
  // What may pass by itself (no connection, a busy server) is asked for again
  // `retries` times. With `patienceMs`, fetchBytes keeps asking for about that
  // long instead; onWait() is called before each longer pause.
  function createFetcher(options) {
    const settings = options || {};
    const fetchImplementation = settings.fetch || root.fetch;
    if (typeof fetchImplementation !== "function") {
      throw new Error("A fetch implementation is required.");
    }
    const jobSignal = settings.signal || null;
    const timeoutMs = Number.isFinite(settings.timeoutMs) ? settings.timeoutMs : LIMITS.FETCH_TIMEOUT_MS;
    const retries = Number.isInteger(settings.retries) ? settings.retries : LIMITS.FETCH_RETRIES;
    const retryDelayMs = Number.isFinite(settings.retryDelayMs) ? settings.retryDelayMs : 800;
    const patienceMs = Number.isFinite(settings.patienceMs) ? settings.patienceMs : 0;
    const onBytes = typeof settings.onBytes === "function" ? settings.onBytes : null;
    const onWait = typeof settings.onWait === "function" ? settings.onWait : null;

    async function attempt(locator, maximumBytes, wantTotal) {
      throwIfAborted(jobSignal);
      const controller = new AbortController();
      let timedOut = false;
      let timer = null;
      const armTimer = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs);
      };
      const onAbort = () => controller.abort();
      if (jobSignal) {
        jobSignal.addEventListener("abort", onAbort, { once: true });
      }
      armTimer();
      let received = 0;
      try {
        const headers = { ...(settings.headers || {}) };
        if (locator.range) {
          headers.Range = `bytes=${locator.range.start}-${locator.range.end}`;
        }
        const init = {
          method: "GET",
          headers,
          cache: "no-store",
          credentials: settings.credentials || "include",
          redirect: "follow",
          signal: controller.signal
        };
        if (settings.referrer) {
          init.referrer = settings.referrer;
        }
        const response = await fetchImplementation(locator.url, init);
        const status = Number(response.status);
        if (status !== 200 && !(status === 206 && locator.range)) {
          const error = new StreamError(
            "network",
            `${hostLabel(locator.url)} answered HTTP ${status} for a part of the stream.`
          );
          error.retryable = RETRY_STATUS.has(status);
          error.status = status;
          error.retryAfterMs = retryAfterOf(response.headers && response.headers.get("retry-after"));
          throw error;
        }
        const wanted = locator.range ? locator.range.end - locator.range.start + 1 : null;
        const declared = Number(response.headers && response.headers.get("content-length"));
        let total = null;
        if (wantTotal) {
          const contentRange = String(response.headers && response.headers.get("content-range") || "");
          const match = /\/(\d{1,16})$/.exec(contentRange.trim());
          total = match ? Number(match[1]) : (status === 200 && Number.isFinite(declared) ? declared : null);
        }
        // A server that ignores Range answers 200 with the whole resource.
        const sliceWhole = Boolean(locator.range && status === 200);
        const ceiling = sliceWhole ? locator.range.end + 1 : maximumBytes;
        if (sliceWhole && ceiling > maximumBytes * 4) {
          fail("unsupported", `${hostLabel(locator.url)} does not support the byte ranges this stream needs.`);
        }
        if (!sliceWhole && Number.isFinite(declared) && declared > maximumBytes) {
          fail("too-large", "A part of the stream is larger than the per-segment limit.");
        }
        const parts = [];
        let size = 0;
        const accept = (chunk) => {
          size += chunk.byteLength;
          received += chunk.byteLength;
          if (onBytes) {
            onBytes(chunk.byteLength);
          }
          if (!sliceWhole && size > maximumBytes) {
            controller.abort();
            fail("too-large", "A part of the stream is larger than the per-segment limit.");
          }
          parts.push(chunk);
          armTimer();
        };
        const reader = response.body && typeof response.body.getReader === "function"
          ? response.body.getReader()
          : null;
        if (reader) {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) {
              break;
            }
            accept(value instanceof Uint8Array ? value : new Uint8Array(value));
            if (sliceWhole && size >= ceiling) {
              controller.abort();
              break;
            }
          }
        } else {
          accept(new Uint8Array(await response.arrayBuffer()));
        }
        let bytes = concatenate(parts, size);
        if (sliceWhole) {
          bytes = bytes.subarray(locator.range.start, locator.range.end + 1);
        }
        if (wanted !== null && bytes.byteLength !== wanted && !(wantTotal && bytes.byteLength < wanted)) {
          const error = new StreamError("network", "A part of the stream arrived incomplete.");
          error.retryable = true;
          throw error;
        }
        return { bytes, total, url: typeof response.url === "string" && response.url ? response.url : locator.url };
      } catch (error) {
        if (onBytes && received) {
          onBytes(-received);
        }
        if (jobSignal && jobSignal.aborted) {
          fail("cancelled", "The download was cancelled.");
        }
        if (error instanceof StreamError) {
          throw error;
        }
        const wrapped = new StreamError(
          "network",
          timedOut
            ? `${hostLabel(locator.url)} stopped responding while a part of the stream was loading.`
            : `A part of the stream could not be loaded from ${hostLabel(locator.url)}.`
        );
        wrapped.retryable = true;
        throw wrapped;
      } finally {
        clearTimeout(timer);
        if (jobSignal) {
          jobSignal.removeEventListener("abort", onAbort);
        }
      }
    }

    async function withRetries(locator, maximumBytes, wantTotal, patience) {
      let spent = 0;
      for (let attemptNumber = 0; ; attemptNumber += 1) {
        const startedAt = Date.now();
        try {
          return await attempt(locator, maximumBytes, wantTotal);
        } catch (error) {
          if (!(error instanceof StreamError) || !error.retryable) {
            throw error;
          }
          let wait = retryDelayMs * (2 ** attemptNumber);
          if (patience) {
            wait = Math.max(Math.min(wait, MAX_RETRY_DELAY_MS), error.retryAfterMs || 0);
            // An attempt that was receiving for minutes (or slept through
            // them) counts as no more than a silent one.
            spent += Math.min(Date.now() - startedAt, timeoutMs) + wait;
          }
          if (patience ? spent > patience : attemptNumber >= retries) {
            throw error;
          }
          if (onWait && wait >= NOTICEABLE_WAIT_MS) {
            onWait();
          }
          await delay(wait, jobSignal);
        }
      }
    }

    return {
      async fetchBytes(locator, maximumBytes) {
        const limit = Number.isSafeInteger(maximumBytes) ? maximumBytes : LIMITS.MAX_SEGMENT_BYTES;
        return (await withRetries(locator, limit, false, patienceMs)).bytes;
      },
      // Small text resources (playlists, manifests) with the final URL after
      // redirects, which relative references inside must be resolved against.
      async fetchText(url, maximumBytes) {
        const result = await withRetries({ url, range: null }, maximumBytes, false);
        let finalUrl = url;
        try {
          finalUrl = Streams.resolveHttpUrl(result.url);
        } catch (_error) {
          finalUrl = url;
        }
        return { text: new TextDecoder("utf-8").decode(result.bytes), url: finalUrl };
      },
      // Total size of a resource from a one-byte range request.
      async probeSize(url) {
        const result = await withRetries({ url, range: { start: 0, end: 0 } }, 4096, true);
        if (!Number.isSafeInteger(result.total) || result.total <= 0) {
          fail("unsupported", `${hostLabel(url)} did not report the size of the video file.`);
        }
        return result.total;
      }
    };
  }

  // AES-128 (CBC, PKCS#7) whole-segment decryption with a per-URL key cache.
  function createDecryptor(fetchBytes, subtle) {
    const keys = new Map();
    return async function decrypt(key, bytes) {
      if (!subtle) {
        fail("unsupported", "This browser context cannot decrypt AES-128 streams.");
      }
      let keyPromise = keys.get(key.url);
      if (!keyPromise) {
        keyPromise = fetchBytes({ url: key.url, range: null }, 1024).then((raw) => {
          if (raw.byteLength !== 16) {
            fail("unsupported", "The stream's key is not a plain AES-128 key; it may be protected by DRM.");
          }
          return subtle.importKey("raw", raw, { name: "AES-CBC" }, false, ["decrypt"]);
        });
        keyPromise.catch(() => undefined);
        keys.set(key.url, keyPromise);
      }
      const cryptoKey = await keyPromise;
      const iv = new Uint8Array(16);
      for (let index = 0; index < 16; index += 1) {
        iv[index] = Number.parseInt(key.iv.slice(index * 2, index * 2 + 2), 16);
      }
      if (!bytes.byteLength || bytes.byteLength % 16 !== 0) {
        fail("invalid", "An encrypted part of the stream has an invalid length.");
      }
      try {
        return new Uint8Array(await subtle.decrypt({ name: "AES-CBC", iv }, cryptoKey, bytes));
      } catch (_error) {
        return fail("invalid", "A part of the stream could not be decrypted with the key the playlist provides.");
      }
    };
  }

  // Lets the segment readers of several tracks share one limit on requests
  // in flight. Whenever a request ends, every reader tops up its window, so
  // the track that is not being written keeps downloading meanwhile.
  function createRequestBudget(limit) {
    let active = 0;
    const waiting = [];
    const readers = new Set();
    return {
      readers,
      async run(task) {
        if (active < limit) {
          active += 1;
        } else {
          await new Promise((resolve) => waiting.push(resolve));
        }
        try {
          return await task();
        } finally {
          const next = waiting.shift();
          if (next) {
            next();
          } else {
            active -= 1;
          }
          for (const reader of readers) {
            reader.fill();
          }
        }
      }
    };
  }

  // Whether an initialization section is readable as it is. Some packagers
  // name a key in front of a section they did not encrypt.
  function isPlainInit(bytes) {
    return /^(?:ftyp|styp|moov)$/.test(String.fromCharCode(...bytes.subarray(4, 8)));
  }

  // Yields a track's segments in order while keeping up to `concurrency`
  // segments loading or loaded ahead. With a shared `budget` the requests of
  // all tracks together stay within the budget's limit.
  //
  // One slow segment would then leave the other requests idle, so up to
  // `readAhead` segments are kept as long as they stay small together. A
  // segment that is still loading counts as much as the largest one so far.
  function createSegmentReader(track, fetchBytes, decrypt, concurrency, budget, readAhead) {
    const pending = [];
    const inits = new Map();
    let nextIndex = 0;
    let largest = 0;
    const limited = (task) => (budget ? budget.run(task) : task());

    function load(segment, index) {
      const entry = { promise: null, bytes: segment.range ? segment.range.end - segment.range.start + 1 : null };
      let initPromise = null;
      if (segment.init) {
        initPromise = inits.get(segment.init);
        if (!initPromise) {
          initPromise = limited(() => fetchBytes(segment.init, LIMITS.MAX_INDEX_BYTES))
            .then((bytes) => (segment.init.key && !isPlainInit(bytes) ? decrypt(segment.init.key, bytes) : bytes));
          initPromise.catch(() => undefined);
          inits.set(segment.init, initPromise);
        }
      }
      const dataPromise = limited(async () => {
        const bytes = await fetchBytes(segment, LIMITS.MAX_SEGMENT_BYTES);
        entry.bytes = bytes.byteLength;
        largest = Math.max(largest, entry.bytes);
        return bytes;
      }).then((bytes) => (segment.key && bytes.byteLength ? decrypt(segment.key, bytes) : bytes));
      entry.promise = Promise.all([initPromise, dataPromise]).then(
        ([init, data]) => ({ segment, index, init, data, missing: null }),
        (error) => {
          if (segment.optional && MISSING_STATUS.has(error.status)) {
            return { segment, index, init: null, data: null, missing: error };
          }
          throw error;
        }
      );
      entry.promise.catch(() => undefined);
      return entry;
    }

    function roomAhead() {
      return largest > 0 && pending.length < readAhead &&
        pending.reduce((total, entry) => total + (entry.bytes === null ? largest : entry.bytes), 0) < LIMITS.MAX_READ_AHEAD_BYTES;
    }

    function fill() {
      while (nextIndex < track.segments.length && (pending.length < concurrency || roomAhead())) {
        pending.push(load(track.segments[nextIndex], nextIndex));
        nextIndex += 1;
      }
    }

    const reader = {
      total: track.segments.length,
      get remaining() {
        return track.segments.length - nextIndex + pending.length;
      },
      fill,
      // A segment further ahead, without taking it.
      peek(distance) {
        fill();
        return pending[distance] ? pending[distance].promise : null;
      },
      async next() {
        fill();
        return pending.length ? pending.shift().promise : null;
      }
    };
    if (budget) {
      budget.readers.add(reader);
    }
    return reader;
  }

  function wantedKinds(trackType) {
    if (trackType === "video") {
      return ["video"];
    }
    if (trackType === "audio") {
      return ["audio"];
    }
    return ["video", "audio"];
  }

  // Packed audio (RFC 8216, 3.4) has no clock of its own: an ID3 tag in front
  // of each part says when it starts, in 90 kHz ticks. Returns that time in
  // seconds, null when it is not given, and undefined for anything else.
  function packedAudioStart(bytes) {
    let offset = 0;
    let start = null;
    while (offset + 10 <= bytes.byteLength && bytes[offset] === 0x49 && bytes[offset + 1] === 0x44 && bytes[offset + 2] === 0x33) {
      const size = bytes.subarray(offset + 6, offset + 10).reduce((total, byte) => total * 128 + (byte & 127), 0);
      const end = Math.min(bytes.byteLength, offset + 10 + size);
      const name = new TextDecoder("latin1").decode(bytes.subarray(offset, end)).indexOf(`${PACKED_AUDIO_CLOCK}\u0000`);
      const position = offset + name + PACKED_AUDIO_CLOCK.length + 1;
      if (name !== -1 && position + 8 <= end) {
        const view = new DataView(bytes.buffer, bytes.byteOffset + position, 8);
        start = ((view.getUint32(0) & 1) * 0x100000000 + view.getUint32(4)) / 90000;
      }
      offset = end;
    }
    const frame = bytes[offset] === 0xff && (bytes[offset + 1] & 0xe0) === 0xe0;
    return offset > 0 || frame ? start : undefined;
  }

  // Parses one segment (with its initialization section) and returns the
  // elementary tracks the plan track should contribute.
  async function demuxSegment(MB, loaded, trackType) {
    const bytes = loaded.init
      ? concatenate([loaded.init, loaded.data], loaded.init.byteLength + loaded.data.byteLength)
      : loaded.data;
    const input = new MB.Input({ source: new MB.BufferSource(bytes), formats: MB.ALL_FORMATS });
    try {
      const all = await input.getTracks();
      const tracks = [];
      for (const kind of wantedKinds(trackType)) {
        const track = all.find((candidate) =>
          (kind === "video" ? candidate.isVideoTrack() : candidate.isAudioTrack()));
        if (track) {
          tracks.push({ kind, track });
        }
      }
      return { input, tracks };
    } catch (error) {
      input.dispose();
      throw error;
    }
  }

  function createOutput(MB, sink, codecs, fragmented) {
    const mp4 = new MB.Mp4OutputFormat({ fastStart: fragmented ? "fragmented" : false });
    const supported = new Set(mp4.getSupportedCodecs());
    const useMp4 = codecs.every((codec) => supported.has(codec));
    const format = useMp4 ? mp4 : new MB.MkvOutputFormat({ appendOnly: Boolean(fragmented) });
    const writable = new WritableStream({
      write(chunk) {
        return sink.write(chunk.data, chunk.position);
      }
    });
    const output = new MB.Output({
      format,
      target: new MB.StreamTarget(writable, { chunked: true, chunkSize: OUTPUT_CHUNK_BYTES })
    });
    return {
      output,
      extension: useMp4 ? "mp4" : "mkv",
      mimeType: useMp4 ? "video/mp4" : "video/x-matroska"
    };
  }

  function addOutputTrack(MB, output, kind, codec) {
    const source = kind === "video"
      ? new MB.EncodedVideoPacketSource(codec)
      : new MB.EncodedAudioPacketSource(codec);
    if (kind === "video") {
      output.addVideoTrack(source);
    } else {
      output.addAudioTrack(source);
    }
    return source;
  }

  async function describeTrack(entry) {
    const codec = await entry.track.getCodec();
    if (!codec) {
      fail("unsupported", "The stream uses a codec that cannot be copied into a video file.");
    }
    const config = await entry.track.getDecoderConfig();
    if (!config) {
      fail("unsupported", "The stream does not describe its codec well enough to be copied.");
    }
    return { codec, config };
  }

  // What is known about one track of the output file. `latest` is the largest
  // timestamp written, `floor` the largest one before the current key frame.
  function outputTrack(description) {
    return { ...description, source: null, wroteFirst: false, floor: 0, latest: 0 };
  }

  // A sound packet as it is written at `timestamp`, or null for one that is
  // there already: parts that were encoded one by one overlap a little.
  //
  // Mediabunny never lets the decode times of an MP4 track that has only key
  // packets advance by less than they did before. A single late packet (after
  // a hole, or through the rounding of a 90 kHz clock) would so make the decode
  // times of everything after it run ahead of the sound. Hence rounding is
  // undone, and a packet that follows sooner than the one before it did is not
  // marked as a key, upon which Mediabunny measures again.
  function soundPacket(target, packet, timestamp) {
    const rate = target.config.sampleRate;
    let at = Math.round(timestamp * rate);
    if (at <= target.at) {
      return null;
    }
    if (Math.abs(at - target.due) <= rate / 1000) {
      at = target.due;
    }
    const step = at - target.at;
    const type = step < target.step ? "delta" : "key";
    Object.assign(target, { at, step, due: at + Math.round(packet.duration * rate) });
    return packet.clone({ timestamp: at / rate, type });
  }

  function configBytes(value) {
    if (!value) {
      return null;
    }
    if (value instanceof ArrayBuffer) {
      return new Uint8Array(value);
    }
    return ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : null;
  }

  // Whether packets described by `next` can continue a track that was
  // started with `first`: the same codec, picture size, sample rate,
  // channels and codec description.
  function sameFormat(first, next) {
    const left = first.config || {};
    const right = next.config || {};
    if (first.codec !== next.codec || left.codec !== right.codec ||
      left.codedWidth !== right.codedWidth || left.codedHeight !== right.codedHeight ||
      left.sampleRate !== right.sampleRate || left.numberOfChannels !== right.numberOfChannels) {
      return false;
    }
    const leftBytes = configBytes(left.description);
    const rightBytes = configBytes(right.description);
    if (!leftBytes || !rightBytes) {
      return !leftBytes && !rightBytes;
    }
    return leftBytes.byteLength === rightBytes.byteLength && leftBytes.every((byte, index) => byte === rightBytes[index]);
  }

  // On the clock its plan track shares with the others (see advance()).
  async function firstTimestampOf(current) {
    let start = Infinity;
    for (const entry of current.tracks) {
      const first = await entry.track.getFirstTimestampOrNull();
      if (first !== null) {
        start = Math.min(start, first + current.shift);
      }
    }
    return start;
  }

  function unreadable(index, error) {
    if (error instanceof StreamError) {
      return error;
    }
    return new StreamError(
      "invalid",
      `Part ${index + 1} of the stream could not be read as video (${String(error && error.message || error).slice(0, 160)}).`
    );
  }

  function parallelRequests(options) {
    return Math.max(1, Number.isInteger(options.concurrency) ? options.concurrency : LIMITS.FETCH_CONCURRENCY);
  }

  // Downloads a validated plan (HLS or DASH segments) into `sink`. The result
  // carries a `notice` when the file lacks something the stream has.
  //
  // options: MB, plan, sink, fetcher, subtle, signal, fragmented, concurrency,
  // onProgress({ segmentsDone, segmentsTotal, seconds, durationSeconds })
  async function downloadSegments(options) {
    const { MB, sink, fetcher, signal } = options;
    const plan = Streams.validatePlan(options.plan);
    const decrypt = createDecryptor(fetcher.fetchBytes, options.subtle);
    const concurrency = parallelRequests(options);
    // Separate audio and video playlists share one request budget.
    const budget = createRequestBudget(concurrency);
    const states = plan.tracks.map((track) => ({
      type: track.type,
      timeOffset: track.timeOffset,
      reader: createSegmentReader(track, fetcher.fetchBytes, decrypt, concurrency, budget, concurrency * 2),
      outputs: new Map(),
      current: null,
      offset: 0,
      end: 0,
      started: false,
      // The last part was empty.
      empty: false,
      // Which period of the stream (the start, then each discontinuity) the
      // track is in, and the initialization section of its last segment.
      period: 0,
      initKey: ""
    }));
    // Every period is placed on the output timeline with one offset that all
    // tracks share, so audio and video stay together across discontinuities
    // even when one track's previous period ran a little longer.
    const periodOffsets = [];
    // A segment opens a new period at a discontinuity tag, or when its
    // timestamps jump away from where the track ended. A hole in one of two
    // tracks is no such jump: closing it would move that track against the
    // other one.
    const longestHole = states.length > 1 ? plan.durationSeconds : DISCONTINUITY_TOLERANCE_SECONDS;
    const opensPeriod = (state, current, segmentStart) => {
      if (!state.started || current.clockless || !Number.isFinite(segmentStart)) {
        return false;
      }
      const jump = segmentStart + state.offset - state.end;
      return current.loaded.segment.discontinuity || jump < -DISCONTINUITY_TOLERANCE_SECONDS || jump > longestHole;
    };
    // Inserted ads and some live streams change their format midway; packets
    // of another format cannot continue a track of one file.
    const checkFormat = async (state, current) => {
      for (const entry of current.tracks) {
        const target = state.outputs.get(entry.kind);
        if (target && !sameFormat(target, await describeTrack(entry))) {
          fail("unsupported", "The stream changes its format partway through (for example for inserted ads), so its parts cannot be joined into one video file.");
        }
      }
    };
    const notices = new Set();
    const segmentsTotal = states.reduce((total, state) => total + state.reader.total, 0);
    let segmentsDone = 0;
    const report = () => {
      if (typeof options.onProgress === "function") {
        options.onProgress({
          segmentsDone,
          segmentsTotal,
          seconds: Math.min(...states.map((state) => state.end)),
          durationSeconds: plan.durationSeconds
        });
      }
    };

    // The next part that has something in it, or null at the track's end.
    async function nextPart(state) {
      for (;;) {
        const loaded = await state.reader.next();
        if (loaded && loaded.missing) {
          return endBefore(state, loaded);
        }
        if (!loaded || loaded.data.byteLength) {
          if (loaded && state.empty) {
            notices.add("parts");
          }
          state.empty = false;
          return loaded;
        }
        // One empty part is a slip of the packager, usually the last one;
        // two in a row are a server that no longer delivers.
        if (state.empty) {
          throw unreadable(loaded.index, new Error("the server sent no data"));
        }
        state.empty = true;
        segmentsDone += 1;
        report();
      }
    }

    // The track ends before a part that need not exist, provided that none of
    // the parts after it exists either.
    async function endBefore(state, first) {
      let missing = 0;
      for (let part = first; part; part = await state.reader.next()) {
        if (!part.missing) {
          throw first.missing;
        }
        missing += 1;
      }
      // A single one is the rounding of their number, not a loss.
      if (missing > 1) {
        notices.add("parts");
      }
      segmentsDone += missing;
      report();
      return null;
    }

    async function advance(state) {
      state.current = null;
      const loaded = await nextPart(state);
      if (!loaded) {
        return;
      }
      try {
        const demuxed = await demuxSegment(MB, loaded, state.type);
        // `shift` moves the part's own timestamps to the clock of the stream.
        const current = { ...demuxed, loaded, clockless: false, shift: -state.timeOffset };
        state.current = current;
        const packedStart = loaded.init ? undefined : packedAudioStart(loaded.data);
        const first = packedStart === undefined ? Infinity : await firstTimestampOf(current);
        if (Number.isFinite(first)) {
          // Without a clock the part follows the one before it.
          current.clockless = packedStart === null;
          current.shift += (current.clockless ? state.end - state.offset : packedStart) - first;
        }
      } catch (error) {
        throw unreadable(loaded.index, error);
      }
    }

    // Adds what a part that is loading ahead has and the output lacks so far.
    // A part that cannot be read is reported when its turn comes.
    async function describeAhead(state, loading) {
      let demuxed = null;
      try {
        demuxed = await demuxSegment(MB, await loading, state.type);
        for (const entry of demuxed.tracks) {
          if (!state.outputs.has(entry.kind) && await entry.track.getFirstTimestampOrNull() !== null) {
            state.outputs.set(entry.kind, outputTrack(await describeTrack(entry)));
          }
        }
      } catch (_error) {
        // Nothing learned.
      } finally {
        if (demuxed) {
          demuxed.input.dispose();
        }
      }
    }

    let created = null;
    try {
      // The first segment of every track decides the output tracks, the
      // container and the common time origin.
      let origin = Infinity;
      for (const state of states) {
        throwIfAborted(signal);
        await advance(state);
        if (!state.current || !state.current.tracks.length) {
          fail("unsupported", "The stream's first part does not contain the expected audio or video.");
        }
        state.initKey = Streams.initId(state.current.loaded.segment.init);
        for (const entry of state.current.tracks) {
          state.outputs.set(entry.kind, outputTrack(await describeTrack(entry)));
        }
        // The sound (or the picture) may start later than the first part. The
        // parts that load ahead anyway tell what else the stream has.
        for (let ahead = 0; state.type === "muxed" && state.outputs.size < 2; ahead += 1) {
          const loading = state.reader.peek(ahead);
          if (!loading) {
            break;
          }
          await describeAhead(state, loading);
        }
        if (!state.current.clockless) {
          origin = Math.min(origin, await firstTimestampOf(state.current));
        }
      }
      if (!Number.isFinite(origin)) {
        origin = 0;
      }
      created = createOutput(MB, sink, states.flatMap((state) => Array.from(state.outputs.values(), (target) => target.codec)),
        options.fragmented);
      periodOffsets.push(-origin);
      for (const state of states) {
        state.offset = -origin;
        if (state.current.clockless) {
          state.current.shift += origin;
        }
        for (const kind of wantedKinds(state.type)) {
          const target = state.outputs.get(kind);
          if (target) {
            target.source = addOutputTrack(MB, created.output, kind, target.codec);
          }
        }
      }
      await created.output.start();
      report();

      for (;;) {
        throwIfAborted(signal);
        // Advance whichever track is furthest behind so the muxer never has
        // to buffer more than about one segment of the other track.
        let state = null;
        for (const candidate of states) {
          if (candidate.current && (!state || candidate.end < state.end)) {
            state = candidate;
          }
        }
        if (!state) {
          break;
        }
        const current = state.current;
        try {
          const segmentStart = await firstTimestampOf(current);
          const initKey = Streams.initId(current.loaded.segment.init);
          if (opensPeriod(state, current, segmentStart)) {
            const period = state.period + 1;
            if (periodOffsets[period] === undefined) {
              // The first track to reach this period places it right after
              // the longest track, and starts it at the earliest first
              // timestamp of the tracks whose next segment opens it too.
              let start = segmentStart;
              for (const other of states) {
                if (other !== state && other.current && other.period + 1 === period) {
                  const otherStart = await firstTimestampOf(other.current);
                  if (opensPeriod(other, other.current, otherStart)) {
                    start = Math.min(start, otherStart);
                  }
                }
              }
              periodOffsets[period] = Math.max(...states.map((candidate) => candidate.end)) - start;
            }
            state.period = period;
            // Never earlier than where this track ended.
            state.offset = Math.max(periodOffsets[period], state.end - segmentStart);
            await checkFormat(state, current);
          } else if (initKey !== state.initKey || current.loaded.segment.discontinuity) {
            await checkFormat(state, current);
          }
          state.initKey = initKey;
          let segmentEnd = state.end;
          for (const entry of current.tracks) {
            const target = state.outputs.get(entry.kind);
            if (!target) {
              // Seen for the first time now: a file cannot get another track
              // midway, so it is finished without it and says so.
              if (await entry.track.getFirstTimestampOrNull() !== null) {
                notices.add(entry.kind);
              }
              continue;
            }
            const packets = new MB.EncodedPacketSink(entry.track);
            for await (const packet of packets.packets()) {
              throwIfAborted(signal);
              if (!target.wroteFirst && entry.kind === "video" && packet.type !== "key") {
                continue;
              }
              let timestamp = Math.max(0, packet.timestamp + current.shift + state.offset);
              if (entry.kind === "video") {
                // The clock of a file must not run backwards: a picture that
                // overlaps the part before it waits for its turn.
                if (packet.type === "key") {
                  target.floor = target.latest;
                }
                timestamp = Math.max(timestamp, target.floor);
                target.latest = Math.max(target.latest, timestamp);
              }
              const written = entry.kind === "video" ? packet.clone({ timestamp }) : soundPacket(target, packet, timestamp);
              if (!written) {
                continue;
              }
              await target.source.add(written, target.wroteFirst ? undefined : { decoderConfig: target.config });
              target.wroteFirst = true;
              segmentEnd = Math.max(segmentEnd, timestamp + packet.duration);
            }
          }
          state.end = segmentEnd;
          state.started = true;
        } catch (error) {
          throw unreadable(current.loaded.index, error);
        } finally {
          state.current = null;
          current.input.dispose();
        }
        segmentsDone += 1;
        report();
        await advance(state);
      }
      for (const state of states) {
        for (const description of state.outputs.values()) {
          if (!description.wroteFirst) {
            fail("invalid", "The stream did not contain any playable audio or video.");
          }
        }
      }
      await created.output.finalize();
      return {
        extension: created.extension,
        mimeType: created.mimeType,
        durationSeconds: Math.max(...states.map((state) => state.end)),
        // The one that says most.
        notice: NOTICES[["audio", "video", "parts"].find((name) => notices.has(name))] || ""
      };
    } catch (error) {
      for (const state of states) {
        if (state.current) {
          state.current.input.dispose();
          state.current = null;
        }
      }
      if (created) {
        await Promise.resolve(created.output.cancel()).catch(() => undefined);
      }
      throw error;
    }
  }

  // Random-access source over one remote file, read in aligned blocks with a
  // small cache, for containers that are a single resource per track. The
  // `readAhead` blocks after the ones that are read start loading with them.
  function createRemoteFileSource(MB, url, size, fetchBytes, readAhead) {
    const blocks = new Map();
    function block(index) {
      let promise = blocks.get(index);
      if (promise) {
        blocks.delete(index);
        blocks.set(index, promise);
        return promise;
      }
      const start = index * FILE_BLOCK_BYTES;
      const end = Math.min(size, start + FILE_BLOCK_BYTES) - 1;
      promise = fetchBytes({ url, range: { start, end } }, FILE_BLOCK_BYTES);
      promise.catch(() => blocks.delete(index));
      blocks.set(index, promise);
      if (blocks.size > FILE_CACHE_BLOCKS) {
        blocks.delete(blocks.keys().next().value);
      }
      return promise;
    }
    return new MB.CustomSource({
      getSize: () => size,
      async read(start, end) {
        const result = new Uint8Array(end - start);
        const firstBlock = Math.floor(start / FILE_BLOCK_BYTES);
        const lastBlock = Math.floor((end - 1) / FILE_BLOCK_BYTES);
        // No more than the cache holds, or a long read would drop its own blocks.
        const lastAhead = Math.min(lastBlock + readAhead, firstBlock + FILE_CACHE_BLOCKS - 1, Math.ceil(size / FILE_BLOCK_BYTES) - 1);
        for (let index = firstBlock; index <= lastAhead; index += 1) {
          block(index).catch(() => undefined);
        }
        for (let index = firstBlock; index <= lastBlock; index += 1) {
          const bytes = await block(index);
          const blockStart = index * FILE_BLOCK_BYTES;
          const from = Math.max(start, blockStart);
          const to = Math.min(end, blockStart + bytes.byteLength);
          if (to > from) {
            result.set(bytes.subarray(from - blockStart, to - blockStart), from - start);
          }
        }
        return result;
      },
      maxCacheSize: FILE_BLOCK_BYTES * 2
    });
  }

  // Downloads one or two whole-file tracks (for example a video-only and an
  // audio-only file) and merges them into `sink`.
  //
  // options: MB, files: [{ url, type }], sink, fetcher, signal, fragmented,
  // concurrency, maximumBytes, onProgress({ seconds, durationSeconds })
  async function downloadFiles(options) {
    const { MB, sink, fetcher, signal } = options;
    const files = Array.isArray(options.files) ? options.files : [];
    if (!files.length || files.length > LIMITS.MAX_TRACKS) {
      fail("unsupported", "A download needs one video file and at most one separate audio file.");
    }
    const maximumBytes = Number.isSafeInteger(options.maximumBytes) ? options.maximumBytes : LIMITS.MAX_OUTPUT_BYTES;
    const concurrency = parallelRequests(options);
    // Both files share one request budget.
    const budget = createRequestBudget(concurrency);
    const fetchBytes = (locator, limit) => budget.run(() => fetcher.fetchBytes(locator, limit));
    const inputs = [];
    let created = null;
    try {
      const entries = [];
      let totalSize = 0;
      let durationSeconds = 0;
      for (const file of files) {
        throwIfAborted(signal);
        const url = Streams.resolveHttpUrl(file.url);
        const size = await fetcher.probeSize(url);
        totalSize += size;
        if (totalSize > maximumBytes) {
          fail("too-large", `This video is larger than the ${Streams.formatBytes(maximumBytes)} limit.`);
        }
        const source = createRemoteFileSource(MB, url, size, fetchBytes, Math.max(1, concurrency - 1));
        const input = new MB.Input({ source, formats: MB.ALL_FORMATS });
        inputs.push(input);
        const all = await input.getTracks();
        for (const kind of wantedKinds(file.type)) {
          const track = all.find((candidate) =>
            (kind === "video" ? candidate.isVideoTrack() : candidate.isAudioTrack()));
          if (!track) {
            continue;
          }
          const description = await describeTrack({ track });
          durationSeconds = Math.max(durationSeconds, await track.computeDuration().catch(() => 0));
          entries.push({ kind, track, ...description, source: null, iterator: null, next: null, wroteFirst: false });
        }
      }
      if (!entries.length) {
        fail("unsupported", "The video files do not contain audio or video that can be copied.");
      }
      if (entries.filter((entry) => entry.kind === "video").length > 1) {
        fail("unsupported", "A download can contain only one video track.");
      }
      if (durationSeconds > LIMITS.MAX_DURATION_SECONDS) {
        fail("too-large", "The video is longer than the 4 hour limit.");
      }
      created = createOutput(MB, sink, entries.map((entry) => entry.codec), options.fragmented);
      let origin = Infinity;
      for (const entry of entries) {
        entry.source = addOutputTrack(MB, created.output, entry.kind, entry.codec);
        entry.iterator = new MB.EncodedPacketSink(entry.track).packets()[Symbol.asyncIterator]();
        const step = await entry.iterator.next();
        entry.next = step.done ? null : step.value;
        if (entry.next) {
          origin = Math.min(origin, entry.next.timestamp);
        }
      }
      if (!Number.isFinite(origin)) {
        origin = 0;
      }
      await created.output.start();
      let lastReport = -1;
      for (;;) {
        throwIfAborted(signal);
        let entry = null;
        for (const candidate of entries) {
          if (candidate.next && (!entry || candidate.next.timestamp < entry.next.timestamp)) {
            entry = candidate;
          }
        }
        if (!entry) {
          break;
        }
        const packet = entry.next;
        const timestamp = Math.max(0, packet.timestamp - origin);
        if (entry.wroteFirst || entry.kind !== "video" || packet.type === "key") {
          const written = entry.kind === "video" ? packet.clone({ timestamp }) : soundPacket(entry, packet, timestamp);
          if (written) {
            await entry.source.add(written, entry.wroteFirst ? undefined : { decoderConfig: entry.config });
            entry.wroteFirst = true;
          }
        }
        const step = await entry.iterator.next();
        entry.next = step.done ? null : step.value;
        if (typeof options.onProgress === "function" && Math.floor(timestamp) !== lastReport) {
          lastReport = Math.floor(timestamp);
          options.onProgress({ seconds: timestamp, durationSeconds });
        }
      }
      if (entries.some((entry) => !entry.wroteFirst)) {
        fail("invalid", "The video files did not contain any playable audio or video.");
      }
      await created.output.finalize();
      return { extension: created.extension, mimeType: created.mimeType, durationSeconds };
    } catch (error) {
      if (created) {
        await Promise.resolve(created.output.cancel()).catch(() => undefined);
      }
      if (error instanceof StreamError) {
        throw error;
      }
      throw new StreamError(
        "invalid",
        `The video file could not be read (${String(error && error.message || error).slice(0, 160)}).`
      );
    } finally {
      for (const input of inputs) {
        input.dispose();
      }
    }
  }

  // Collects sequential output in memory as Blob parts, with a hard size cap.
  // Used where no disk-backed scratch storage exists (private windows).
  function createMemorySink(maximumBytes, BlobConstructor) {
    const BlobClass = BlobConstructor || root.Blob;
    const limit = Number.isSafeInteger(maximumBytes) ? maximumBytes : LIMITS.MAX_MEMORY_OUTPUT_BYTES;
    let parts = [];
    let size = 0;
    return {
      sequentialOnly: true,
      get size() {
        return size;
      },
      async write(data, position) {
        if (position !== size) {
          fail("unsupported", "This container cannot be written without scratch storage.");
        }
        if (size + data.byteLength > limit) {
          fail("too-large", `This video is larger than the ${Streams.formatBytes(limit)} limit for private windows.`);
        }
        parts.push(new BlobClass([data]));
        size += data.byteLength;
      },
      async finish(mimeType) {
        const blob = new BlobClass(parts, { type: mimeType });
        parts = [];
        return blob;
      },
      async abort() {
        parts = [];
        size = 0;
      }
    };
  }

  const api = Object.freeze({
    NOTICES,
    createDecryptor,
    createFetcher,
    createMemorySink,
    createRequestBudget,
    createSegmentReader,
    downloadFiles,
    downloadSegments
  });

  root.AnyDownloadStreamPipeline = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
