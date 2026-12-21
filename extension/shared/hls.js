(function attachAnyDownloadHls(root) {
  "use strict";

  const Streams = root.AnyDownloadStreams || (
    typeof module === "object" && module.exports ? require("./streams.js") : null
  );
  const { LIMITS, fail, resolveHttpUrl, byteRange, finiteNumber, boundedText } = Streams;

  // HTTP Live Streaming playlists (RFC 8216). Only what a downloader needs is
  // read: variants and audio renditions from a multivariant playlist, and
  // segments, byte ranges, initialization sections, AES-128 keys and
  // discontinuities from a media playlist. Anything that signals DRM or
  // sample-level encryption is refused before a single segment is fetched.

  const MAX_LINE_LENGTH = LIMITS.MAX_URL_LENGTH + 4096;
  const MAX_ATTRIBUTES = 64;
  const MAX_DEFINITIONS = 64;
  const AUDIO_CODEC = /^(?:mp4a|ac-[34]|ec-3|opus|flac|alac|mp3)(?:\.|$)/i;

  // Parses an attribute list such as `BANDWIDTH=1,CODECS="a,b",IV=0x00`.
  // Names are upper-cased; quoted values lose their quotes.
  function parseAttributes(text) {
    const attributes = Object.create(null);
    const source = String(text || "");
    let position = 0;
    let count = 0;
    while (position < source.length) {
      while (source[position] === "," || source[position] === " ") {
        position += 1;
      }
      const equals = source.indexOf("=", position);
      if (equals === -1) {
        break;
      }
      const name = source.slice(position, equals).trim().toUpperCase();
      position = equals + 1;
      let value;
      if (source[position] === "\"") {
        const close = source.indexOf("\"", position + 1);
        if (close === -1) {
          fail("invalid", "The playlist contains an unterminated quoted attribute.");
        }
        value = source.slice(position + 1, close);
        position = close + 1;
      } else {
        let end = source.indexOf(",", position);
        if (end === -1) {
          end = source.length;
        }
        value = source.slice(position, end).trim();
        position = end;
      }
      if (/^[A-Z0-9-]+$/.test(name)) {
        count += 1;
        if (count > MAX_ATTRIBUTES) {
          fail("invalid", "A playlist tag has too many attributes.");
        }
        attributes[name] = value;
      }
    }
    return attributes;
  }

  function decimalInteger(value, label) {
    if (!/^\d{1,16}$/.test(String(value == null ? "" : value).trim())) {
      fail("invalid", `The playlist declares an invalid ${label}.`);
    }
    const number = Number(String(value).trim());
    if (!Number.isSafeInteger(number)) {
      fail("invalid", `The playlist declares an invalid ${label}.`);
    }
    return number;
  }

  // `length[@offset]`; without an offset the range continues after `previousEnd`.
  function parseByteRange(value, previousEnd) {
    const match = /^(\d{1,16})(?:@(\d{1,16}))?$/.exec(String(value || "").trim());
    if (!match) {
      fail("invalid", "The playlist declares an invalid byte range.");
    }
    const length = Number(match[1]);
    const start = match[2] === undefined ? previousEnd + 1 : Number(match[2]);
    if (length < 1) {
      fail("invalid", "The playlist declares an empty byte range.");
    }
    return byteRange(start, start + length - 1);
  }

  function substituteVariables(text, definitions) {
    if (text.indexOf("{$") === -1) {
      return text;
    }
    const replaced = text.replace(/\{\$([A-Za-z0-9_-]+)\}/g, (match, name) =>
      (definitions.has(name) ? definitions.get(name) : match));
    if (replaced.indexOf("{$") !== -1) {
      fail("unsupported", "The playlist uses variables that cannot be resolved.");
    }
    return replaced;
  }

  // A URI of the playlist as an absolute address. Some servers write file
  // names with plain spaces.
  function resolveUri(text, playlistUrl, definitions) {
    return resolveHttpUrl(substituteVariables(text, definitions).trim().replace(/ /g, "%20"), playlistUrl);
  }

  // The value EXT-X-DEFINE:QUERYPARAM takes from the playlist's own address.
  function queryParameter(playlistUrl, name) {
    // URLSearchParams would read a "+" of a signature as a space.
    const value = new URLSearchParams(new URL(playlistUrl).search.replace(/\+/g, "%2B")).get(name);
    if (!value) {
      fail("unsupported", "The playlist uses variables that cannot be resolved.");
    }
    return value;
  }

  // Decides what an EXT-X-KEY or EXT-X-SESSION-KEY tag means for a downloader:
  // null (clear), an AES-128 whole-segment key, or a refusal.
  function interpretKey(attributes, playlistUrl, definitions) {
    const method = String(attributes.METHOD || "").toUpperCase();
    if (!method || method === "NONE") {
      return null;
    }
    const keyFormat = String(attributes.KEYFORMAT || "identity").toLowerCase();
    if (keyFormat !== "identity") {
      fail("drm", "This stream is protected by DRM and cannot be downloaded.");
    }
    if (method !== "AES-128") {
      if (/^skd:/i.test(String(attributes.URI || ""))) {
        fail("drm", "This stream is protected by DRM and cannot be downloaded.");
      }
      fail("unsupported", `This stream uses ${boundedText(method, 40)} sample encryption, which is not supported.`);
    }
    const rawUri = substituteVariables(String(attributes.URI || ""), definitions);
    if (!rawUri || !/^(?:https?:|[^:/?#]*(?:[/?#]|$))/i.test(rawUri)) {
      // A key that is not served over http(s) (skd:, data:, ...) is delivered
      // by a key system, not by the playlist.
      fail("drm", "This stream is protected by DRM and cannot be downloaded.");
    }
    let iv = null;
    if (attributes.IV !== undefined) {
      const match = /^0x([0-9a-f]{1,32})$/i.exec(substituteVariables(String(attributes.IV), definitions).trim());
      if (!match) {
        fail("invalid", "The playlist declares an invalid encryption IV.");
      }
      iv = match[1].toLowerCase().padStart(32, "0");
    }
    return { url: resolveUri(rawUri, playlistUrl, definitions), iv };
  }

  function sequenceIv(sequence) {
    return sequence.toString(16).padStart(32, "0");
  }

  function containerHint(url, hasInit) {
    if (hasInit) {
      return "fmp4";
    }
    let pathname = "";
    try {
      pathname = new URL(url).pathname.toLowerCase();
    } catch (_error) {
      return "unknown";
    }
    if (/\.(?:ts|tsv|tsa|m2ts)$/.test(pathname)) {
      return "ts";
    }
    if (/\.(?:m4s|mp4|m4v|m4a|cmfv|cmfa|cmf)$/.test(pathname)) {
      return "fmp4";
    }
    return "unknown";
  }

  function parseResolution(value) {
    const match = /^(\d{1,5})x(\d{1,5})$/i.exec(String(value || "").trim());
    return match ? { width: Number(match[1]), height: Number(match[2]) } : { width: 0, height: 0 };
  }

  function parseMaster(lines, playlistUrl, definitions) {
    const variants = [];
    const audio = [];
    let pendingVariant = null;
    for (const line of lines) {
      if (line.startsWith("#EXT-X-STREAM-INF:")) {
        const attributes = parseAttributes(line.slice(18));
        const resolution = parseResolution(attributes.RESOLUTION);
        pendingVariant = {
          bandwidth: Math.max(0, finiteNumber(attributes.BANDWIDTH, 0)),
          averageBandwidth: Math.max(0, finiteNumber(attributes["AVERAGE-BANDWIDTH"], 0)),
          width: resolution.width,
          height: resolution.height,
          frameRate: Math.max(0, finiteNumber(attributes["FRAME-RATE"], 0)),
          codecs: boundedText(attributes.CODECS, 200),
          audioGroup: boundedText(attributes.AUDIO, 200)
        };
      } else if (line.startsWith("#EXT-X-MEDIA:")) {
        const attributes = parseAttributes(line.slice(13));
        if (String(attributes.TYPE || "").toUpperCase() !== "AUDIO") {
          continue;
        }
        if (audio.length >= LIMITS.MAX_RENDITIONS) {
          continue;
        }
        audio.push({
          groupId: boundedText(attributes["GROUP-ID"], 200),
          name: boundedText(attributes.NAME, 200),
          language: boundedText(attributes.LANGUAGE, 40),
          channels: boundedText(attributes.CHANNELS, 20),
          isDefault: String(attributes.DEFAULT || "").toUpperCase() === "YES",
          autoselect: String(attributes.AUTOSELECT || "").toUpperCase() === "YES",
          url: attributes.URI
            ? resolveUri(attributes.URI, playlistUrl, definitions)
            : null
        });
      } else if (line.startsWith("#EXT-X-SESSION-KEY:")) {
        // Throws for DRM and sample encryption; a clear AES-128 key is fine.
        interpretKey(parseAttributes(line.slice(19)), playlistUrl, definitions);
      } else if (line[0] !== "#" && pendingVariant) {
        const variant = pendingVariant;
        pendingVariant = null;
        variant.url = resolveUri(line, playlistUrl, definitions);
        if (!variants.some((existing) => existing.url === variant.url)) {
          variants.push(variant);
        }
        if (variants.length > LIMITS.MAX_VARIANTS * 4) {
          fail("too-large", "The playlist lists too many variants.");
        }
      }
    }
    if (!variants.length) {
      fail("invalid", "The playlist does not list any playable variant.");
    }
    return {
      type: "master",
      url: playlistUrl,
      variants: Streams.sortByQuality(variants).slice(0, LIMITS.MAX_VARIANTS),
      audio
    };
  }

  function parseMedia(lines, playlistUrl, definitions) {
    const segments = [];
    let mediaSequence = 0;
    let targetDuration = 0;
    let playlistType = "";
    let endList = false;
    let currentKey = null;
    let currentInit = null;
    let pendingDuration = null;
    let pendingRange = null;
    let pendingDiscontinuity = false;
    let pendingGap = false;
    let previousRangeUrl = "";
    let previousRangeEnd = -1;
    let sequence = 0;
    let totalDuration = 0;
    let encrypted = false;

    for (const line of lines) {
      if (line[0] !== "#") {
        if (pendingDuration === null) {
          // A URI without EXTINF is not a media segment.
          continue;
        }
        const url = resolveUri(line, playlistUrl, definitions);
        let range = null;
        if (pendingRange !== null) {
          range = parseByteRange(pendingRange, previousRangeUrl === url ? previousRangeEnd : -1);
          previousRangeUrl = url;
          previousRangeEnd = range.end;
        } else {
          previousRangeUrl = "";
          previousRangeEnd = -1;
        }
        const segmentSequence = mediaSequence + sequence;
        sequence += 1;
        if (!pendingGap) {
          segments.push({
            url,
            range,
            duration: pendingDuration,
            init: currentInit,
            key: currentKey
              ? { url: currentKey.url, iv: currentKey.iv || sequenceIv(segmentSequence) }
              : null,
            discontinuity: pendingDiscontinuity && segments.length > 0
          });
          totalDuration += pendingDuration;
          if (segments.length > LIMITS.MAX_SEGMENTS) {
            fail("too-large", `The stream has more than ${LIMITS.MAX_SEGMENTS} segments.`);
          }
          pendingDiscontinuity = false;
        }
        pendingDuration = null;
        pendingRange = null;
        pendingGap = false;
        continue;
      }
      if (line.startsWith("#EXTINF:")) {
        const duration = Number.parseFloat(line.slice(8));
        if (!Number.isFinite(duration) || duration < 0 || duration > LIMITS.MAX_DURATION_SECONDS) {
          fail("invalid", "The playlist declares an invalid segment duration.");
        }
        pendingDuration = duration;
      } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
        pendingRange = line.slice(17);
      } else if (line.startsWith("#EXT-X-KEY:")) {
        currentKey = interpretKey(parseAttributes(line.slice(11)), playlistUrl, definitions);
        encrypted = encrypted || Boolean(currentKey);
      } else if (line.startsWith("#EXT-X-MAP:")) {
        const attributes = parseAttributes(line.slice(11));
        if (!attributes.URI) {
          fail("invalid", "The playlist declares an initialization section without a URI.");
        }
        const initRange = attributes.BYTERANGE === undefined
          ? null
          : parseByteRange(attributes.BYTERANGE, -1);
        if (initRange && initRange.end - initRange.start + 1 > LIMITS.MAX_INDEX_BYTES) {
          fail("too-large", "The stream initialization section is too large.");
        }
        currentInit = {
          url: resolveUri(attributes.URI, playlistUrl, definitions),
          range: initRange,
          // A key in front of the section covers it too; it must name its IV
          // then, because the section has no sequence number to derive one from.
          key: currentKey && currentKey.iv ? currentKey : null
        };
      } else if (line === "#EXT-X-DISCONTINUITY") {
        pendingDiscontinuity = true;
      } else if (line === "#EXT-X-GAP") {
        pendingGap = true;
      } else if (line === "#EXT-X-ENDLIST") {
        endList = true;
      } else if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
        mediaSequence = decimalInteger(line.slice(22), "media sequence number");
      } else if (line.startsWith("#EXT-X-TARGETDURATION:")) {
        targetDuration = decimalInteger(line.slice(22), "target duration");
      } else if (line.startsWith("#EXT-X-PLAYLIST-TYPE:")) {
        playlistType = line.slice(21).trim().toUpperCase();
      } else if (line === "#EXT-X-I-FRAMES-ONLY") {
        fail("unsupported", "I-frame-only playlists cannot be downloaded as video.");
      }
    }
    if (!segments.length) {
      fail("invalid", "The playlist does not list any media segment.");
    }
    return {
      type: "media",
      url: playlistUrl,
      // A finished list may lack its end mark when it says it is complete.
      live: !endList && playlistType !== "VOD",
      playlistType,
      targetDuration,
      mediaSequence,
      encrypted,
      durationSeconds: totalDuration,
      container: containerHint(segments[0].url, Boolean(segments[0].init)),
      segments
    };
  }

  // Parses either kind of playlist. `playlistUrl` is the final URL the text
  // was fetched from; every URI inside is resolved against it and validated.
  function parsePlaylist(text, playlistUrl) {
    const baseUrl = resolveHttpUrl(playlistUrl);
    if (typeof text !== "string") {
      fail("invalid", "The playlist is not text.");
    }
    if (text.length > LIMITS.MAX_PLAYLIST_BYTES) {
      fail("too-large", "The playlist is larger than the 8 MiB limit.");
    }
    const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    const lines = [];
    const definitions = new Map();
    let master = false;
    let start = 0;
    while (start <= source.length) {
      let end = source.indexOf("\n", start);
      if (end === -1) {
        end = source.length;
      }
      const line = source.slice(start, end).trim();
      start = end + 1;
      if (!line) {
        continue;
      }
      if (line.length > MAX_LINE_LENGTH) {
        fail("invalid", "The playlist contains an overly long line.");
      }
      if (!lines.length && line !== "#EXTM3U") {
        fail("invalid", "This is not an HLS playlist.");
      }
      if (line.startsWith("#EXT-X-DEFINE:")) {
        const attributes = parseAttributes(line.slice(14));
        const fromAddress = attributes.QUERYPARAM !== undefined;
        if (!fromAddress && (attributes.NAME === undefined || attributes.VALUE === undefined)) {
          fail("unsupported", "The playlist imports variables, which is not supported.");
        }
        if (definitions.size >= MAX_DEFINITIONS) {
          fail("invalid", "The playlist defines too many variables.");
        }
        definitions.set(fromAddress ? attributes.QUERYPARAM : attributes.NAME,
          String(fromAddress ? queryParameter(baseUrl, attributes.QUERYPARAM) : attributes.VALUE).slice(0, 2000));
        continue;
      }
      if (line.startsWith("#EXT-X-STREAM-INF:")) {
        master = true;
      }
      lines.push(line);
    }
    if (!lines.length) {
      fail("invalid", "This is not an HLS playlist.");
    }
    return master
      ? parseMaster(lines, baseUrl, definitions)
      : parseMedia(lines, baseUrl, definitions);
  }

  // A quality without picture: its own playlist is the audio.
  function isAudioOnly(variant) {
    return !variant.height && Boolean(variant.codecs) &&
      variant.codecs.split(",").every((codec) => AUDIO_CODEC.test(codec.trim()));
  }

  // The separate audio playlist a variant needs, or null when the variant's
  // own segments already carry audio (or there is none).
  function audioForVariant(master, variant, preferredLanguage) {
    if (!master || !variant || !variant.audioGroup || isAudioOnly(variant)) {
      return null;
    }
    const group = master.audio.filter((rendition) => rendition.groupId === variant.audioGroup);
    if (!group.length) {
      return null;
    }
    const language = String(preferredLanguage || "").toLowerCase();
    const chosen =
      (language && group.find((rendition) => rendition.language.toLowerCase() === language)) ||
      group.find((rendition) => rendition.isDefault) ||
      group.find((rendition) => rendition.autoselect) ||
      group[0];
    // A rendition without a URI is muxed into the variant's segments.
    return chosen && chosen.url && chosen.url !== variant.url ? chosen : null;
  }

  function planTrack(media, type) {
    if (!media || media.type !== "media") {
      fail("invalid", "A media playlist is required to plan a download.");
    }
    if (media.live) {
      fail("live", "Live streams cannot be downloaded; only finished videos are supported.");
    }
    return { type, container: media.container, segments: media.segments };
  }

  // Builds the download plan from a video (or muxed) media playlist and an
  // optional separate audio media playlist.
  function buildPlan(videoMedia, audioMedia) {
    const tracks = [planTrack(videoMedia, audioMedia ? "video" : "muxed")];
    if (audioMedia) {
      tracks.push(planTrack(audioMedia, "audio"));
    }
    return Streams.validatePlan({ kind: "hls", tracks });
  }

  const api = Object.freeze({
    audioForVariant,
    buildPlan,
    parseAttributes,
    parsePlaylist
  });

  root.AnyDownloadHls = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
