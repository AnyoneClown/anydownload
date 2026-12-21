(function attachAnyDownloadStreams(root) {
  "use strict";

  // Shared model for streaming video (HLS and DASH): limits, typed errors,
  // strict URL and byte-range validation, and the plan the downloader runs.
  //
  // A plan is what the playlist and manifest parsers hand to the downloader:
  //
  //   {
  //     kind: "hls" | "dash",
  //     durationSeconds: number,
  //     tracks: [{
  //       type: "video" | "audio" | "muxed",
  //       container: "ts" | "fmp4" | "webm" | "unknown",
  //       timeOffset: seconds,                       // where the track's own clock starts
  //       segments: [{
  //         url, range: null | { start, end },        // end is inclusive
  //         duration: seconds,
  //         init: null | { url, range, key },        // fMP4/WebM initialization
  //         key: null | { url, iv },                 // AES-128: iv is 32 hex digits
  //         discontinuity: boolean,
  //         optional: boolean                        // the track may end before it
  //       }]
  //     }]
  //   }

  const MIB = 1024 * 1024;
  const LIMITS = Object.freeze({
    MAX_URL_LENGTH: 16384,
    MAX_PLAYLIST_BYTES: 8 * MIB,
    MAX_MANIFEST_BYTES: 4 * MIB,
    MAX_INDEX_BYTES: 4 * MIB,
    MAX_VARIANTS: 64,
    MAX_RENDITIONS: 64,
    MAX_SEGMENTS: 8000,
    MAX_DURATION_SECONDS: 4 * 60 * 60,
    MAX_KEYS: 1000,
    MAX_SEGMENT_BYTES: 64 * MIB,
    // Parts of one track held ahead beyond the number of parallel requests.
    MAX_READ_AHEAD_BYTES: 64 * MIB,
    MAX_OUTPUT_BYTES: 4 * 1024 * MIB,
    MAX_MEMORY_OUTPUT_BYTES: 512 * MIB,
    MAX_TRACKS: 2,
    FETCH_CONCURRENCY: 4,
    FETCH_RETRIES: 3,
    // Silence after which a request is given up and sent again.
    FETCH_TIMEOUT_MS: 20 * 1000,
    // How long a running download keeps asking for one part.
    FETCH_PATIENCE_MS: 90 * 1000,
    MAX_CANDIDATES: 24,
    MAX_JOB_AGE_MS: 10 * 60 * 1000
  });

  const ERROR_CODES = Object.freeze([
    "cancelled", "drm", "invalid", "live", "network", "too-large", "unsupported"
  ]);

  class StreamError extends Error {
    constructor(code, message) {
      super(message);
      this.name = "StreamError";
      this.code = ERROR_CODES.includes(code) ? code : "invalid";
    }
  }

  /** @returns {never} */
  function fail(code, message) {
    throw new StreamError(code, message);
  }

  // Accepts only http(s) URLs without embedded credentials. Relative
  // references are resolved against an already validated base URL.
  function resolveHttpUrl(value, baseUrl) {
    if (typeof value !== "string" || !value || value.length > LIMITS.MAX_URL_LENGTH) {
      fail("invalid", "The stream refers to a missing or overly long URL.");
    }
    if (/[\u0000- \u007f]/.test(value.trim()) || value !== value.trim()) {
      fail("invalid", "The stream refers to a URL containing whitespace or control characters.");
    }
    let parsed;
    try {
      parsed = baseUrl === undefined ? new URL(value) : new URL(value, baseUrl);
    } catch (_error) {
      fail("invalid", "The stream refers to a URL that cannot be parsed.");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      fail("invalid", "Only http and https stream URLs are supported.");
    }
    if (parsed.username || parsed.password) {
      fail("invalid", "Stream URLs with embedded credentials are not supported.");
    }
    if (!parsed.hostname) {
      fail("invalid", "The stream refers to a URL without a host.");
    }
    parsed.hash = "";
    if (parsed.href.length > LIMITS.MAX_URL_LENGTH) {
      fail("invalid", "The stream refers to an overly long URL.");
    }
    return parsed.href;
  }

  function isHttpUrl(value) {
    try {
      resolveHttpUrl(value);
      return true;
    } catch (_error) {
      return false;
    }
  }

  // Inclusive byte range with safe-integer bounds.
  function byteRange(start, end) {
    if (
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 0 || end < start
    ) {
      fail("invalid", "The stream declares an invalid byte range.");
    }
    if (end - start + 1 > LIMITS.MAX_SEGMENT_BYTES) {
      fail("too-large", "A stream segment is larger than the 64 MiB per-segment limit.");
    }
    return Object.freeze({ start, end });
  }

  function finiteNumber(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function boundedText(value, maximum) {
    return String(value == null ? "" : value)
      .replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, " ")
      .trim()
      .slice(0, maximum);
  }

  const TRACK_TYPES = new Set(["video", "audio", "muxed"]);
  const CONTAINERS = new Set(["ts", "fmp4", "webm", "unknown"]);
  const HEX_IV = /^[0-9a-f]{32}$/;

  function validateLocator(value, label) {
    if (!value || typeof value !== "object") {
      fail("invalid", `${label} is missing.`);
    }
    const url = resolveHttpUrl(value.url);
    const range = value.range == null ? null : byteRange(value.range.start, value.range.end);
    return { url, range };
  }

  // Tells initialization sections apart: equal ones share a name.
  function initId(init) {
    return init
      ? [init.url, init.range ? `${init.range.start}-${init.range.end}` : "", init.key ? `${init.key.url} ${init.key.iv}` : ""].join("\n")
      : "";
  }

  function validateKey(value) {
    const url = resolveHttpUrl(value.url);
    const iv = String(value.iv || "").toLowerCase();
    if (!HEX_IV.test(iv)) {
      fail("invalid", "An encrypted segment declares an invalid initialization vector.");
    }
    return Object.freeze({ url, iv });
  }

  // Re-validates a plan from any producer (parser, another extension context,
  // or session storage) and enforces every size, count and duration limit.
  function validatePlan(plan) {
    if (!plan || typeof plan !== "object" || (plan.kind !== "hls" && plan.kind !== "dash")) {
      fail("invalid", "The stream plan is not valid.");
    }
    if (!Array.isArray(plan.tracks) || !plan.tracks.length || plan.tracks.length > LIMITS.MAX_TRACKS) {
      fail("unsupported", "A stream download needs one video track and at most one separate audio track.");
    }
    const keyUrls = new Set();
    const keyOf = (value) => {
      const key = value == null ? null : validateKey(value);
      if (key) {
        keyUrls.add(key.url);
        if (keyUrls.size > LIMITS.MAX_KEYS) {
          fail("too-large", `The stream uses more than ${LIMITS.MAX_KEYS} encryption keys.`);
        }
      }
      return key;
    };
    let longest = 0;
    const tracks = plan.tracks.map((track) => {
      if (!track || !TRACK_TYPES.has(track.type)) {
        fail("invalid", "The stream plan contains an unknown track type.");
      }
      if (!Array.isArray(track.segments) || !track.segments.length) {
        fail("invalid", "The stream has no media segments.");
      }
      if (track.segments.length > LIMITS.MAX_SEGMENTS) {
        fail("too-large", `The stream has more than ${LIMITS.MAX_SEGMENTS} segments.`);
      }
      let duration = 0;
      const inits = new Map();
      const segments = track.segments.map((segment) => {
        const locator = validateLocator(segment, "A media segment");
        const segmentDuration = finiteNumber(segment && segment.duration, NaN);
        if (!(segmentDuration >= 0) || segmentDuration > LIMITS.MAX_DURATION_SECONDS) {
          fail("invalid", "A media segment declares an invalid duration.");
        }
        duration += segmentDuration;
        let init = null;
        if (segment.init != null) {
          const initLocator = validateLocator(segment.init, "A segment initialization section");
          const candidate = Object.freeze({ ...initLocator, key: keyOf(segment.init.key) });
          const initKey = initId(candidate);
          init = inits.get(initKey);
          if (!init) {
            init = candidate;
            inits.set(initKey, init);
          }
        }
        return Object.freeze({
          url: locator.url,
          range: locator.range,
          duration: segmentDuration,
          init,
          key: keyOf(segment.key),
          discontinuity: Boolean(segment.discontinuity),
          optional: Boolean(segment.optional)
        });
      });
      longest = Math.max(longest, duration);
      return Object.freeze({
        type: track.type,
        container: CONTAINERS.has(track.container) ? track.container : "unknown",
        timeOffset: Math.max(0, finiteNumber(track.timeOffset, 0)),
        segments: Object.freeze(segments)
      });
    });
    if (longest > LIMITS.MAX_DURATION_SECONDS) {
      fail("too-large", "The stream is longer than the 4 hour limit.");
    }
    const videoTracks = tracks.filter((track) => track.type !== "audio").length;
    if (videoTracks > 1) {
      fail("unsupported", "A stream download can contain only one video track.");
    }
    return Object.freeze({
      kind: plan.kind,
      durationSeconds: longest,
      tracks: Object.freeze(tracks)
    });
  }

  function formatDuration(seconds) {
    const total = Math.max(0, Math.round(finiteNumber(seconds, 0)));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const rest = total % 60;
    const pad = (value) => String(value).padStart(2, "0");
    return hours ? `${hours}:${pad(minutes)}:${pad(rest)}` : `${minutes}:${pad(rest)}`;
  }

  function formatBytes(value) {
    const bytes = Math.max(0, finiteNumber(value, 0));
    if (bytes < 1024) {
      return `${Math.round(bytes)} B`;
    }
    const units = ["KiB", "MiB", "GiB", "TiB"];
    let scaled = bytes / 1024;
    let unit = 0;
    while (scaled >= 1024 && unit < units.length - 1) {
      scaled /= 1024;
      unit += 1;
    }
    return `${scaled >= 100 ? scaled.toFixed(0) : scaled.toFixed(1)} ${units[unit]}`;
  }

  // "1080p · 4.2 Mbit/s" style label for a variant or representation.
  function qualityLabel(option) {
    const parts = [];
    const height = finiteNumber(option && option.height, 0);
    const width = finiteNumber(option && option.width, 0);
    if (height > 0) {
      const frameRate = finiteNumber(option.frameRate, 0);
      parts.push(`${Math.round(height)}p${frameRate >= 49 ? Math.round(frameRate) : ""}`);
    } else if (width > 0) {
      parts.push(`${Math.round(width)}w`);
    }
    const bandwidth = finiteNumber(option && option.bandwidth, 0);
    if (bandwidth > 0) {
      parts.push(bandwidth >= 1e6
        ? `${(bandwidth / 1e6).toFixed(1)} Mbit/s`
        : `${Math.round(bandwidth / 1e3)} kbit/s`);
    }
    return parts.join(" · ") || "Default quality";
  }

  // Roughly how large a download will be, from the bitrate a manifest
  // declares. `exact` is false when only the peak bitrate is known, which
  // makes the result an upper bound rather than an estimate.
  function estimateBytes(option, durationSeconds) {
    const seconds = finiteNumber(durationSeconds, 0);
    const average = finiteNumber(option && option.averageBandwidth, 0);
    const peak = finiteNumber(option && option.bandwidth, 0);
    const bandwidth = average > 0 ? average : peak;
    if (!(seconds > 0) || !(bandwidth > 0)) {
      return null;
    }
    return { bytes: Math.round(bandwidth * seconds / 8), exact: average > 0 };
  }

  // Query parameters that carry a signature or its expiry date, and the ones
  // a player adds to ask for the newest state of a live playlist. They change
  // while the video stays the same; every other parameter may name the video.
  const SIGNATURE_PARAMETER = /^(?:token|sig|signature|expires|expiry|hdnts|hdnea|hdntl|policy|key-pair-id|x-(?:amz|goog)-[a-z0-9-]+|_hls_[a-z]+)$/i;

  // The address of a manifest without its signature: the same for every
  // signed copy of one address.
  function manifestAddress(url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (_error) {
      return String(url || "");
    }
    const query = parsed.search.slice(1).split("&").filter((pair) => {
      const equals = pair.indexOf("=");
      const name = equals === -1 ? pair : pair.slice(0, equals);
      // "e" is an expiry date only when it holds one: it can be an episode.
      return !SIGNATURE_PARAMETER.test(name) && !/^e=\d{10,13}$/i.test(pair);
    }).join("&");
    return `${parsed.origin}${parsed.pathname}${query ? `?${query}` : ""}`;
  }

  // A short, stable name for a stream, the same for every signed copy of its
  // address. Job records carry it instead of the address itself, which often
  // contains an access token.
  function streamKey(url) {
    const text = manifestAddress(url);
    let left = 0x811c9dc5;
    let right = 0x01000193;
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      left = Math.imul(left ^ code, 0x01000193) >>> 0;
      right = Math.imul(right ^ code, 0x85ebca6b) >>> 0;
      right = ((right << 13) | (right >>> 19)) >>> 0;
    }
    return `${left.toString(16).padStart(8, "0")}${right.toString(16).padStart(8, "0")}`;
  }

  // Highest resolution first, then bitrate; entries without video last.
  function sortByQuality(options) {
    return options.slice().sort((left, right) =>
      (finiteNumber(right.height, 0) - finiteNumber(left.height, 0)) ||
      (finiteNumber(right.width, 0) - finiteNumber(left.width, 0)) ||
      (finiteNumber(right.bandwidth, 0) - finiteNumber(left.bandwidth, 0)));
  }

  const MANIFEST_PATH = /\.(m3u8|mpd)$/i;
  const HLS_MIME = /(?:mpegurl)$/i;
  const DASH_MIME = /(?:dash\+xml)$/i;

  // Classifies a URL (and optional MIME type) as an HLS or DASH manifest.
  function manifestKind(url, mimeType) {
    const mime = String(mimeType || "").split(";", 1)[0].trim().toLowerCase();
    if (HLS_MIME.test(mime)) {
      return "hls";
    }
    if (DASH_MIME.test(mime)) {
      return "dash";
    }
    try {
      const parsed = new URL(url);
      const match = MANIFEST_PATH.exec(parsed.pathname);
      if (match) {
        return match[1].toLowerCase() === "mpd" ? "dash" : "hls";
      }
      const format = (parsed.searchParams.get("format") || parsed.searchParams.get("fm") || "").toLowerCase();
      if (["m3u8", "hls", "mpegurl", "x-mpegurl", "vnd.apple.mpegurl"].includes(format.replace(/^(?:application|video)\//, ""))) {
        return "hls";
      }
      if (["mpd", "dash", "dash+xml"].includes(format.replace(/^(?:application|video)\//, ""))) {
        return "dash";
      }
    } catch (_error) {
      return "";
    }
    return "";
  }

  // Normalizes manifest candidates found on a page into a bounded, unique
  // list. Of several signed copies of one address the last, newest one is kept.
  function normalizeCandidates(values) {
    const seen = new Map();
    const result = [];
    for (const value of Array.isArray(values) ? values : []) {
      const rawUrl = typeof value === "string" ? value : value && value.url;
      let url;
      try {
        url = resolveHttpUrl(rawUrl);
      } catch (_error) {
        continue;
      }
      const declared = value && typeof value === "object" ? value.kind : "";
      const kind = declared === "hls" || declared === "dash" ? declared : manifestKind(url, value && value.mimeType);
      if (!kind) {
        continue;
      }
      const address = manifestAddress(url);
      const known = seen.get(address);
      if (known) {
        known.url = url;
      } else if (result.length < LIMITS.MAX_CANDIDATES) {
        const candidate = { url, kind };
        seen.set(address, candidate);
        result.push(candidate);
      }
    }
    return result;
  }

  function optionalHttpUrl(value) {
    try {
      return value ? resolveHttpUrl(String(value)) : "";
    } catch (_error) {
      return "";
    }
  }

  function mediaFacts(value) {
    const source = value && typeof value === "object" ? value : {};
    const duration = finiteNumber(source.durationSeconds, 0);
    return {
      poster: optionalHttpUrl(source.poster),
      durationSeconds: duration > 0 && duration <= 100 * 60 * 60 ? duration : 0,
      width: Math.max(0, Math.round(finiteNumber(source.width, 0))),
      height: Math.max(0, Math.round(finiteNumber(source.height, 0)))
    };
  }

  // What a page says about its video, so that a stream can be shown as that
  // video rather than as an address: a title, a poster, a duration, and the
  // same for each stream a <video> element names directly.
  function normalizeMedia(value) {
    const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
    const items = [];
    const seen = new Set();
    for (const entry of Array.isArray(source.items) ? source.items : []) {
      const url = optionalHttpUrl(entry && entry.url);
      if (!url || seen.has(url)) {
        continue;
      }
      seen.add(url);
      items.push({ url, ...mediaFacts(entry) });
      if (items.length >= LIMITS.MAX_CANDIDATES) {
        break;
      }
    }
    return { title: boundedText(source.title, 300), ...mediaFacts(source), items };
  }

  // The facts to show for one stream: its own, or else the page's.
  function mediaFor(media, url) {
    const page = normalizeMedia(media);
    const address = manifestAddress(url);
    const own = page.items.find((item) => item.url === url) ||
      page.items.find((item) => manifestAddress(item.url) === address) || {};
    return {
      title: page.title,
      poster: own.poster || page.poster,
      durationSeconds: own.durationSeconds || page.durationSeconds,
      width: own.width || 0,
      height: own.height || 0
    };
  }

  // What the user can change about streaming downloads (Settings page).
  const SETTINGS_KEY = "streamSettings:v1";
  const MAX_FETCH_CONCURRENCY = 8;

  function normalizeSettings(value) {
    const stored = value && typeof value === "object" && !Array.isArray(value) ? value : {};
    const concurrency = Number(stored.concurrency);
    return {
      concurrency: Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= MAX_FETCH_CONCURRENCY
        ? concurrency
        : LIMITS.FETCH_CONCURRENCY
    };
  }

  const api = Object.freeze({
    LIMITS,
    MAX_FETCH_CONCURRENCY,
    SETTINGS_KEY,
    StreamError,
    boundedText,
    byteRange,
    estimateBytes,
    fail,
    finiteNumber,
    formatBytes,
    formatDuration,
    initId,
    isHttpUrl,
    manifestAddress,
    manifestKind,
    mediaFor,
    normalizeCandidates,
    normalizeMedia,
    normalizeSettings,
    qualityLabel,
    resolveHttpUrl,
    sortByQuality,
    streamKey,
    validatePlan
  });

  root.AnyDownloadStreams = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
