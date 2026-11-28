(function attachAnyDownloadEngineFormats(root) {
  "use strict";

  const Streams = root.AnyDownloadStreams || (
    typeof module === "object" && module.exports ? require("../shared/streams.js") : null
  );
  const { LIMITS, fail, finiteNumber, boundedText } = Streams;

  // Turns the information yt-dlp extracts about a page into download choices
  // for the Streaming video page. Everything from the engine is treated as
  // untrusted input: URLs are re-validated, text is bounded, and protected or
  // unknown formats are dropped.

  const MAX_ENTRIES = 5;
  const MAX_OPTIONS = 40;
  const MAX_FORMATS = 400;
  const MODES = Object.freeze({
    https: "file", http: "file", m3u8_native: "hls", m3u8: "hls", http_dash_segments: "dash"
  });
  const RULE_HEADER_NAMES = Object.freeze(["Referer", "Origin"]);

  function codecPresent(value) {
    return typeof value === "string" && value !== "" && value !== "none";
  }

  function headerValue(headers, name) {
    if (!headers || typeof headers !== "object") {
      return "";
    }
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === name.toLowerCase() && typeof value === "string" && !/[\r\n\u0000]/.test(value)) {
        return value.slice(0, 2000);
      }
    }
    return "";
  }

  function normalizeFormat(format) {
    if (!format || typeof format !== "object" || format.has_drm) {
      return null;
    }
    const mode = MODES[String(format.protocol || "https")];
    if (!mode || String(format.ext || "") === "mhtml") {
      return null;
    }
    let url = "";
    try {
      url = Streams.resolveHttpUrl(String(format.url || ""));
    } catch (_error) {
      return null;
    }
    let video = codecPresent(format.vcodec);
    let audio = codecPresent(format.acodec);
    const videoUnknown = format.vcodec === undefined || format.vcodec === null;
    const audioUnknown = format.acodec === undefined || format.acodec === null;
    if (videoUnknown && audioUnknown) {
      // Extractors that know nothing about the codecs describe a normal file.
      video = true;
      audio = true;
    } else if (videoUnknown && format.acodec === "none") {
      video = true;
    } else if (audioUnknown && format.vcodec === "none") {
      // An audio rendition whose codec the manifest does not name.
      audio = true;
    }
    if (!video && !audio) {
      return null;
    }
    const normalized = {
      mode,
      url,
      id: boundedText(format.format_id, 80),
      ext: boundedText(format.ext, 12).toLowerCase(),
      video,
      audio,
      videoCodec: video ? boundedText(format.vcodec, 40) : "",
      audioCodec: audio ? boundedText(format.acodec, 40) : "",
      width: Math.max(0, finiteNumber(format.width, 0)),
      height: Math.max(0, finiteNumber(format.height, 0)),
      frameRate: Math.max(0, finiteNumber(format.fps, 0)),
      bandwidth: Math.max(0, finiteNumber(format.tbr, 0) || finiteNumber(format.vbr, 0) || finiteNumber(format.abr, 0)) * 1000,
      languagePreference: finiteNumber(format.language_preference, -1),
      language: boundedText(format.language, 20),
      size: Math.max(0, finiteNumber(format.filesize, 0) || finiteNumber(format.filesize_approx, 0)),
      userAgent: headerValue(format.http_headers, "User-Agent"),
      ruleHeaders: {},
      fragments: null
    };
    for (const name of RULE_HEADER_NAMES) {
      const value = headerValue(format.http_headers, name);
      if (value) {
        normalized.ruleHeaders[name] = value;
      }
    }
    if (mode === "dash") {
      if (!Array.isArray(format.fragments) || !format.fragments.length || format.fragments.length > LIMITS.MAX_SEGMENTS + 1) {
        return null;
      }
      const base = typeof format.fragment_base_url === "string" && format.fragment_base_url ? format.fragment_base_url : url;
      try {
        normalized.fragments = format.fragments.map((fragment) => ({
          url: Streams.resolveHttpUrl(String(fragment.url || fragment.path || ""), fragment.url ? undefined : base),
          duration: fragment.duration === undefined ? null : Math.max(0, finiteNumber(fragment.duration, 0))
        }));
      } catch (_error) {
        return null;
      }
    }
    return normalized;
  }

  function containerFamily(format) {
    if (format.ext === "webm" || /^(?:vp0?[89]|opus|vorbis)/i.test(format.videoCodec || format.audioCodec)) {
      return "webm";
    }
    return "mp4";
  }

  // The best separate audio for a video-only format: same delivery mode,
  // original language first, then a matching container, then bitrate.
  function chooseAudio(video, audios) {
    const family = containerFamily(video);
    const candidates = audios.filter((audio) => audio.mode === video.mode);
    candidates.sort((left, right) =>
      (right.languagePreference - left.languagePreference) ||
      (Number(containerFamily(right) === family) - Number(containerFamily(left) === family)) ||
      (right.bandwidth - left.bandwidth));
    return candidates[0] || null;
  }

  function shortCodec(value) {
    return String(value || "").split(".", 1)[0];
  }

  function optionLabel(video, audio) {
    const parts = [Streams.qualityLabel(video)];
    const codec = shortCodec(video.video ? video.videoCodec : video.audioCodec);
    if (codec) {
      parts.push(codec);
    }
    if (video.mode === "hls") {
      parts.push("HLS");
    }
    if (video.video && !video.audio && !audio) {
      parts.push("no audio");
    }
    return parts.join(" · ");
  }

  // Sites often publish the same picture at several bitrates; one choice per
  // resolution, frame-rate class, codec and delivery method is enough.
  function variantKey(format) {
    const codec = shortCodec(format.video ? format.videoCodec : format.audioCodec).replace(/^vp0?9$/, "vp9");
    return [
      Math.round(format.height) || Math.round(format.width),
      format.frameRate >= 49 ? "high" : "normal",
      codec,
      format.mode,
      format.video ? "" : Math.round(format.bandwidth / 1000)
    ].join("|");
  }

  function fragmentsTrack(format, type) {
    const fragments = format.fragments;
    let init = null;
    let media = fragments;
    if (fragments.length > 1 && fragments[0].duration === null) {
      init = { url: fragments[0].url, range: null };
      media = fragments.slice(1);
    }
    return {
      type,
      container: containerFamily(format) === "webm" ? "webm" : "fmp4",
      segments: media.map((fragment) => ({
        url: fragment.url,
        range: null,
        duration: fragment.duration === null ? 0 : fragment.duration,
        init,
        key: null,
        discontinuity: false
      }))
    };
  }

  // A choice the page can download: `spec.mode` says how.
  //   file  spec.files     [{ url, type }] whole files to merge
  //   dash  spec.plan      a validated segment plan
  //   hls   spec.playlists [{ url, type }] media playlists still to be read
  function buildOption(video, audio) {
    const primaryType = video.video ? (video.audio || !audio ? "muxed" : "video") : "audio";
    const spec = {
      mode: video.mode,
      userAgent: video.userAgent,
      ruleHeaders: video.ruleHeaders,
      urls: [video.url, audio && audio.url].filter(Boolean)
    };
    if (video.mode === "file") {
      spec.files = [{ url: video.url, type: primaryType }];
      if (audio) {
        spec.files.push({ url: audio.url, type: "audio" });
      }
    } else if (video.mode === "dash") {
      const tracks = [fragmentsTrack(video, primaryType)];
      if (audio) {
        tracks.push(fragmentsTrack(audio, "audio"));
      }
      spec.plan = Streams.validatePlan({ kind: "dash", tracks });
      spec.urls = [tracks[0].segments[0].url, audio && tracks[1].segments[0].url].filter(Boolean);
    } else {
      spec.playlists = [{ url: video.url, type: primaryType }];
      if (audio) {
        spec.playlists.push({ url: audio.url, type: "audio" });
      }
    }
    return {
      label: optionLabel(video, audio),
      suffix: video.height ? `${Math.round(video.height)}p` : "",
      spec
    };
  }

  function entrySource(entry) {
    const formats = (Array.isArray(entry.formats) ? entry.formats : [entry])
      .slice(0, MAX_FORMATS)
      .map(normalizeFormat)
      .filter(Boolean);
    const videos = formats.filter((format) => format.video);
    const audios = formats.filter((format) => format.audio && !format.video);
    const primary = videos.length ? videos : audios;
    const ordered = primary.slice().sort((left, right) =>
      (right.height - left.height) ||
      (right.frameRate - left.frameRate) ||
      (Number(containerFamily(right) === "mp4") - Number(containerFamily(left) === "mp4")) ||
      (right.bandwidth - left.bandwidth));
    const options = [];
    const seen = new Set();
    for (const format of ordered) {
      const audio = format.video && !format.audio ? chooseAudio(format, audios) : null;
      let option;
      try {
        option = buildOption(format, audio);
      } catch (_error) {
        // A format whose plan breaks a limit is simply not offered.
        continue;
      }
      const key = variantKey(format);
      if (seen.has(key) || seen.has(option.label)) {
        continue;
      }
      seen.add(key);
      seen.add(option.label);
      options.push(option);
      if (options.length >= MAX_OPTIONS) {
        break;
      }
    }
    if (!options.length) {
      return null;
    }
    const duration = finiteNumber(entry.duration, 0);
    let pageUrl = "";
    try {
      pageUrl = Streams.resolveHttpUrl(String(entry.webpage_url || entry.original_url || ""));
    } catch (_error) {
      pageUrl = "";
    }
    return {
      title: boundedText(entry.title, 200) || "Video",
      detail: pageUrl,
      extractor: boundedText(entry.extractor_key || entry.extractor, 60),
      durationSeconds: duration > 0 ? duration : 0,
      options
    };
  }

  // Reads yt-dlp's result (a video or a short playlist) into sources.
  function sourcesFromInfo(info) {
    if (!info || typeof info !== "object") {
      fail("invalid", "The video engine returned nothing usable.");
    }
    const entries = info._type === "playlist" || Array.isArray(info.entries)
      ? (Array.isArray(info.entries) ? info.entries : []).filter((entry) => entry && typeof entry === "object").slice(0, MAX_ENTRIES)
      : [info];
    const sources = entries.map(entrySource).filter(Boolean);
    if (!sources.length) {
      const protectedOnly = entries.some((entry) =>
        Array.isArray(entry.formats) && entry.formats.length && entry.formats.every((format) => format && format.has_drm));
      if (protectedOnly) {
        fail("drm", "This video is protected by DRM and cannot be downloaded.");
      }
      fail("unsupported", "The video engine found the page but no format it can download.");
    }
    return sources;
  }

  const api = Object.freeze({ chooseAudio, normalizeFormat, sourcesFromInfo });

  root.AnyDownloadEngineFormats = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
