(function attachImageDownloaderCollector(root) {
  "use strict";

  function collectImagesFromPage(options, sourceDocument) {
    const document = sourceDocument || globalThis.document;
    const settings = Object.assign(
      {
        // CSS backgrounds are mostly decoration; callers ask for them.
        includeBackgrounds: false,
        maxImages: 1500,
        maxElements: 10000,
        maxDataUrlLength: 500000,
        maxPayloadLength: 2000000
      },
      options || {}
    );
    const found = new Map();
    // Candidate resolution, preview selection and insertion often normalize the
    // same source repeatedly. Keep this cache local to one scan and bound both
    // its entries and URL text so a large gallery cannot retain unbounded data.
    const normalizedUrls = new Map();
    const parsedUrls = new Map();
    let cachedUrlLength = 0;
    const fullImageDimensions = new WeakMap();
    const fullImageSources = new WeakMap();
    const telegramPage = /^https:\/\/web\.telegram\.org\/(?:k|a)\//i.test(document.baseURI);
    const warnings = [];
    const IMAGE_EXTENSION = /\.(?:apng|avif|bmp|gif|hei[cf]|ico|jfif|jpe?g|jxl|png|svg|tiff?|webp)$/i;
    const VIDEO_EXTENSION = /\.(?:m4v|mkv|mov|mp4|ogg|ogv|webm)$/i;
    const VIDEO_MANIFEST_EXTENSION = /\.(?:m3u8|mpd)$/i;
    const LAZY_VIDEO_SOURCE_ATTRIBUTES = [
      "data-src",
      "data-lazy-src",
      "data-video-src",
      "data-video-url",
      "data-url"
    ];
    const LAZY_VIDEO_POSTER_ATTRIBUTES = ["data-poster", "data-poster-src"];
    const FULL_IMAGE_ATTRIBUTES = [
      "data-full",
      "data-full-src",
      "data-full-image",
      "data-full-image-src",
      "data-fullsize",
      "data-fullsize-src",
      "data-original",
      "data-original-src",
      "data-image",
      "data-hires",
      "data-hi-res",
      "data-high-res",
      "data-high-res-src",
      "data-large",
      "data-large-src",
      "data-large-image",
      "data-large_image",
      "data-src-full",
      "data-src-large",
      "data-zoom-image",
      "data-zoom-src",
      "data-pin-media"
    ];
    const LAZY_IMAGE_ATTRIBUTES = ["data-src", "data-lazy-src", "data-url"];
    const FULL_IMAGE_DIMENSION_ATTRIBUTES = [
      ["data-full-width", "data-full-height"],
      ["data-full-image-width", "data-full-image-height"],
      ["data-fullsize-width", "data-fullsize-height"],
      ["data-original-width", "data-original-height"],
      ["data-image-width", "data-image-height"],
      ["data-large-width", "data-large-height"],
      ["data-hires-width", "data-hires-height"],
      ["data-hi-res-width", "data-hi-res-height"],
      ["data-high-res-width", "data-high-res-height"],
      ["data-natural-width", "data-natural-height"],
      ["data-photo-width", "data-photo-height"],
      ["data-media-width", "data-media-height"],
      ["data-width", "data-height"]
    ];
    let truncated = false;
    let payloadLimitReached = false;
    let skippedLargeDataUrls = 0;
    let skippedLargeVideoDataUrls = 0;
    let skippedBlobUrls = 0;
    let skippedBlobVideoUrls = 0;
    let skippedLongUrls = 0;
    let skippedLongVideoUrls = 0;
    const skippedVideoManifestUrls = new Set();
    let totalUrlLength = 0;
    let sawVideoMedia = false;

    function safeText(value, maxLength) {
      return String(value == null ? "" : value).slice(0, maxLength);
    }

    function normalizeUrl(rawValue, mediaType, recordSkip) {
      if (typeof rawValue !== "string") {
        return "";
      }
      const expectedMediaType = mediaType === "video" ? "video" : "image";
      const shouldRecordSkip = recordSkip !== false;
      const value = rawValue.trim();
      if (!value) {
        return "";
      }
      if (/^data:/i.test(value)) {
        const dataPattern = expectedMediaType === "video"
          ? /^data:video\/[a-z0-9.+-]+[;,]/i
          : /^data:image\/[a-z0-9.+-]+[;,]/i;
        if (!dataPattern.test(value)) {
          return "";
        }
        if (value.length > settings.maxDataUrlLength) {
          if (shouldRecordSkip) {
            if (expectedMediaType === "video") {
              skippedLargeVideoDataUrls += 1;
            } else {
              skippedLargeDataUrls += 1;
            }
          }
          return "";
        }
        return `data:${value.slice(5)}`;
      }
      if (value.length > 16384) {
        if (shouldRecordSkip) {
          if (expectedMediaType === "video") {
            skippedLongVideoUrls += 1;
          } else {
            skippedLongUrls += 1;
          }
        }
        return "";
      }

      const cachedUrl = normalizedUrls.get(value);
      if (cachedUrl) {
        return cachedUrl;
      }

      try {
        const parsed = new URL(value, document.baseURI);
        if (parsed.protocol === "blob:") {
          if (telegramPage && /^blob:https:\/\/web\.telegram\.org\/[a-z0-9-]+$/i.test(value)) {
            return value;
          }
          if (shouldRecordSkip) {
            if (expectedMediaType === "video") {
              skippedBlobVideoUrls += 1;
            } else {
              skippedBlobUrls += 1;
            }
          }
          return "";
        }
        if (!["http:", "https:"].includes(parsed.protocol)) {
          return "";
        }
        parsed.hash = "";
        const url = parsed.href;
        if (normalizedUrls.size >= 1023 || cachedUrlLength + value.length + url.length > 262144) {
          normalizedUrls.clear();
          parsedUrls.clear();
          cachedUrlLength = 0;
        }
        normalizedUrls.set(value, url);
        normalizedUrls.set(url, url);
        parsedUrls.set(url, parsed);
        cachedUrlLength += value.length + url.length;
        return url;
      } catch (_error) {
        return "";
      }
    }

    function parsedUrl(url) {
      // Callers only read these objects; URL rewrites must use a fresh URL.
      return parsedUrls.get(url) || new URL(url);
    }

    function isVideoManifestMimeType(rawValue) {
      const mimeType = normalizedMimeType(rawValue);
      return /(?:mpegurl|dash\+xml)$/.test(mimeType);
    }

    function normalizeVideoUrl(rawValue, recordSkip, declaredType) {
      const url = normalizeUrl(rawValue, "video", recordSkip);
      if (!url || /^data:video\//i.test(url)) {
        return url;
      }
      try {
        const parsed = parsedUrl(url);
        const format = (parsed.searchParams.get("format") || parsed.searchParams.get("fm") || "")
          .toLowerCase()
          .replace(/^(?:application|video)\//, "");
        if (
          VIDEO_MANIFEST_EXTENSION.test(parsed.pathname) ||
          (telegramPage && /\/(?:hls|hls_stream|hls_quality_file)\//i.test(parsed.pathname)) ||
          ["dash+xml", "dash", "hls", "m3u8", "mpd", "mpegurl", "vnd.apple.mpegurl", "x-mpegurl"]
            .includes(format) ||
          isVideoManifestMimeType(declaredType)
        ) {
          if (recordSkip !== false) {
            skippedVideoManifestUrls.add(url);
          }
          return "";
        }
      } catch (_error) {
        return "";
      }
      return url;
    }

    function normalizedMimeType(rawValue) {
      const mimeType = safeText(rawValue, 200).split(";", 1)[0].trim().toLowerCase();
      return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mimeType)
        ? mimeType
        : "";
    }

    function isVideoMimeType(rawValue) {
      const mimeType = normalizedMimeType(rawValue);
      return /^video\//.test(mimeType) ||
        mimeType === "application/mp4" ||
        mimeType === "application/ogg" ||
        mimeType === "application/webm" ||
        mimeType === "application/x-matroska";
    }

    function videoMimeType(rawUrl, declaredType) {
      const normalizedDeclaredType = normalizedMimeType(declaredType);
      if (isVideoMimeType(normalizedDeclaredType)) {
        return normalizedDeclaredType;
      }

      const dataMatch = String(rawUrl || "").match(/^data:(video\/[a-z0-9.+-]+)[;,]/i);
      if (dataMatch) {
        return dataMatch[1].toLowerCase();
      }

      try {
        const pathname = parsedUrl(rawUrl).pathname.toLowerCase();
        if (/\.mp4$/i.test(pathname)) {
          return "video/mp4";
        }
        if (/\.webm$/i.test(pathname)) {
          return "video/webm";
        }
        if (/\.(?:ogg|ogv)$/i.test(pathname)) {
          return "video/ogg";
        }
        if (/\.mov$/i.test(pathname)) {
          return "video/quicktime";
        }
        if (/\.m4v$/i.test(pathname)) {
          return "video/x-m4v";
        }
        if (/\.mkv$/i.test(pathname)) {
          return "video/x-matroska";
        }
      } catch (_error) {
        return "";
      }
      return "";
    }

    function normalizedDuration(rawValue) {
      const duration = Number(rawValue);
      return Number.isFinite(duration) && duration > 0 ? duration : 0;
    }

    function parseDimensionHint(value) {
      const text = String(value == null ? "" : value).trim();
      if (!/^\d+(?:\.\d+)?$/.test(text)) {
        return 0;
      }
      const dimension = Math.round(Number(text));
      return Number.isSafeInteger(dimension) && dimension > 0 && dimension <= 1000000
        ? dimension
        : 0;
    }

    function fullImageDimensionHints(element) {
      const cached = fullImageDimensions.get(element);
      if (cached) {
        return cached;
      }
      let candidate = element;
      for (let depth = 0; candidate && depth <= 4; depth += 1) {
        for (const [widthAttribute, heightAttribute] of FULL_IMAGE_DIMENSION_ATTRIBUTES) {
          if (!candidate.getAttribute) {
            continue;
          }
          const rawWidth = candidate.getAttribute(widthAttribute);
          const rawHeight = candidate.getAttribute(heightAttribute);
          if (rawWidth == null && rawHeight == null) {
            continue;
          }
          const width = parseDimensionHint(rawWidth);
          const height = parseDimensionHint(rawHeight);
          if (width || height) {
            const dimensions = { width, height };
            fullImageDimensions.set(element, dimensions);
            return dimensions;
          }
        }
        candidate = candidate.parentElement || candidate.parentNode;
      }
      const dimensions = { width: 0, height: 0 };
      fullImageDimensions.set(element, dimensions);
      return dimensions;
    }

    function namesMediaFile(value) {
      const path = String(value).trim().split(/[?#]/, 1)[0];
      return IMAGE_EXTENSION.test(path) || VIDEO_EXTENSION.test(path);
    }

    // Pages also keep flags, record IDs and JSON in these attributes.
    function looksLikeAddress(value) {
      const text = String(value || "").trim();
      return !/^[{[]/.test(text) && (namesMediaFile(text) || /^\S*[/?]/.test(text));
    }

    // The addresses in an element's lazy-loading attributes, by attribute.
    // data-url also names the page a file belongs to: unless it names a file,
    // it counts only where the element has no other source.
    function lazyAddresses(element, attributes, hasSource) {
      return attributes
        .map((attribute) => ({ attribute, value: element.getAttribute && element.getAttribute(attribute) }))
        .filter(({ attribute, value }) => looksLikeAddress(value) &&
          (attribute !== "data-url" || !hasSource || namesMediaFile(value)))
        .map(({ value }) => value);
    }

    function fullImageAttributeValues(element) {
      const cached = fullImageSources.get(element);
      if (cached) {
        return cached;
      }
      const values = [];
      if (element.getAttribute) {
        for (const attribute of FULL_IMAGE_ATTRIBUTES) {
          const value = element.getAttribute(attribute);
          if (value && looksLikeAddress(value)) {
            values.push(value);
          }
        }
      }
      // Sibling images often inspect the same wrappers, body and root element.
      // Preserve attribute priority while avoiding those repeated DOM reads.
      fullImageSources.set(element, values);
      return values;
    }

    function addImage(rawUrl, details) {
      details = details || {};
      const url = normalizeUrl(rawUrl, "image");
      if (!url) {
        return;
      }
      const normalizedPreviewUrl = normalizeUrl(details.previewUrl, "image", false);
      const previewUrl = normalizedPreviewUrl && normalizedPreviewUrl !== url
        ? normalizedPreviewUrl
        : "";
      const existing = found.get(url);
      if (existing) {
        if (existing.mediaType !== "image") {
          return;
        }
        if (details.kind && existing.kinds.length < 8 && !existing.kinds.includes(details.kind)) {
          existing.kinds.push(details.kind);
        }
        existing.width = Math.max(existing.width || 0, Number(details.width) || 0);
        existing.height = Math.max(existing.height || 0, Number(details.height) || 0);
        existing.alt = existing.alt || safeText(details.alt, 500);
        if (!existing.previewUrl && previewUrl &&
          totalUrlLength + previewUrl.length <= settings.maxPayloadLength) {
          existing.previewUrl = previewUrl;
          totalUrlLength += previewUrl.length;
        }
        return;
      }

      if (found.size >= settings.maxImages) {
        truncated = true;
        return;
      }
      if (totalUrlLength + url.length > settings.maxPayloadLength) {
        payloadLimitReached = true;
        return;
      }

      totalUrlLength += url.length;
      const storedPreviewUrl = previewUrl &&
        totalUrlLength + previewUrl.length <= settings.maxPayloadLength
        ? previewUrl
        : "";
      totalUrlLength += storedPreviewUrl.length;
      found.set(url, {
        url,
        previewUrl: storedPreviewUrl,
        alt: safeText(details.alt, 500),
        width: Math.max(0, Number(details.width) || 0),
        height: Math.max(0, Number(details.height) || 0),
        kinds: [safeText(details.kind || "Page image", 50)],
        mediaType: "image"
      });
    }

    function addVideo(rawUrl, details) {
      details = details || {};
      sawVideoMedia = true;
      const url = normalizeVideoUrl(rawUrl, true, details.mimeType);
      if (!url) {
        return;
      }
      const normalizedPreviewUrl = normalizeUrl(details.previewUrl, "image", false);
      const previewUrl = normalizedPreviewUrl && normalizedPreviewUrl !== url
        ? normalizedPreviewUrl
        : "";
      const duration = normalizedDuration(details.duration);
      const mimeType = videoMimeType(url, details.mimeType);
      const existing = found.get(url);
      if (existing) {
        existing.mediaType = "video";
        if (details.kind && existing.kinds.length < 8 && !existing.kinds.includes(details.kind)) {
          existing.kinds.push(details.kind);
        }
        existing.width = Math.max(existing.width || 0, Number(details.width) || 0);
        existing.height = Math.max(existing.height || 0, Number(details.height) || 0);
        existing.alt = existing.alt || safeText(details.alt, 500);
        if (!existing.previewUrl && previewUrl &&
          totalUrlLength + previewUrl.length <= settings.maxPayloadLength) {
          existing.previewUrl = previewUrl;
          totalUrlLength += previewUrl.length;
        }
        if (duration) {
          existing.duration = Math.max(existing.duration || 0, duration);
        }
        if (!existing.mimeType && mimeType) {
          existing.mimeType = mimeType;
        }
        return;
      }

      if (found.size >= settings.maxImages) {
        truncated = true;
        return;
      }
      if (totalUrlLength + url.length > settings.maxPayloadLength) {
        payloadLimitReached = true;
        return;
      }

      totalUrlLength += url.length;
      const storedPreviewUrl = previewUrl &&
        totalUrlLength + previewUrl.length <= settings.maxPayloadLength
        ? previewUrl
        : "";
      totalUrlLength += storedPreviewUrl.length;
      const record = {
        url,
        previewUrl: storedPreviewUrl,
        alt: safeText(details.alt, 500),
        width: Math.max(0, Number(details.width) || 0),
        height: Math.max(0, Number(details.height) || 0),
        kinds: [safeText(details.kind || "Video", 50)],
        mediaType: "video"
      };
      if (duration) {
        record.duration = duration;
      }
      if (mimeType) {
        record.mimeType = mimeType;
      }
      found.set(url, record);
    }

    function parseSrcset(srcset) {
      if (typeof srcset !== "string" || !srcset.trim()) {
        return [];
      }
      const input = srcset.slice(0, 200000);
      const rawCandidates = [];
      const isSpace = (character) => /[\t\n\f\r ]/.test(character || "");
      let position = 0;

      while (position < input.length && rawCandidates.length < 64) {
        while (position < input.length && (isSpace(input[position]) || input[position] === ",")) {
          position += 1;
        }
        if (position >= input.length) {
          break;
        }

        const urlStart = position;
        while (position < input.length && !isSpace(input[position])) {
          position += 1;
        }
        let url = input.slice(urlStart, position);
        let descriptorText = "";

        if (url.endsWith(",")) {
          let end = url.length;
          while (end > 0 && url[end - 1] === ",") end -= 1;
          url = url.slice(0, end);
        } else {
          while (position < input.length && isSpace(input[position])) {
            position += 1;
          }
          const descriptorStart = position;
          let parentheses = 0;
          while (position < input.length) {
            const character = input[position];
            if (character === "(") {
              parentheses += 1;
            } else if (character === ")" && parentheses > 0) {
              parentheses -= 1;
            } else if (character === "," && parentheses === 0) {
              break;
            }
            position += 1;
          }
          descriptorText = input.slice(descriptorStart, position).trim();
          if (input[position] === ",") {
            position += 1;
          }
        }

        if (url) {
          rawCandidates.push({ url, descriptors: descriptorText.split(/\s+/).filter(Boolean) });
        }
      }

      // As in the HTML parser, an invalid candidate is dropped on its own:
      // a repeated descriptor, w with x, h without w, or an unknown one.
      const candidates = [];
      for (const rawCandidate of rawCandidates) {
        let width = 0;
        let density = 0;
        let height = 0;
        let valid = true;
        for (const descriptor of rawCandidate.descriptors) {
          const widthMatch = descriptor.match(/^(\d+)w$/i);
          const densityMatch = descriptor.match(/^(?:(\d+(?:\.\d+)?)|(\.\d+))x$/i);
          const heightMatch = descriptor.match(/^(\d+)h$/i);
          if (widthMatch && !width && Number(widthMatch[1]) > 0) {
            width = Number(widthMatch[1]);
          } else if (densityMatch && !density && Number(densityMatch[1] || densityMatch[2]) > 0) {
            density = Number(densityMatch[1] || densityMatch[2]);
          } else if (heightMatch && !height && Number(heightMatch[1]) > 0) {
            height = Number(heightMatch[1]);
          } else {
            valid = false;
          }
        }
        if (!valid || (width && density) || (height && !width)) {
          continue;
        }
        candidates.push({
          url: rawCandidate.url,
          width,
          density: width ? 0 : density || 1,
          descriptorValue: width || density || 1
        });
      }
      return candidates;
    }

    // The largest candidate. A set that mixes widths and densities is ranked
    // by its widths: a width says more about the file than a density does.
    function bestSrcsetCandidate(srcset) {
      const candidates = parseSrcset(srcset);
      const widths = candidates.filter((candidate) => candidate.width > 0);
      let best = null;
      for (const candidate of widths.length ? widths : candidates) {
        if (!best || candidate.descriptorValue > best.descriptorValue) {
          best = candidate;
        }
      }
      return best;
    }

    function cssUrls(value) {
      const urls = [];
      const pattern = /url\(\s*(?:(["'])(.*?)\1|([^)]*))\s*\)/gi;
      const boundedValue = String(value || "").slice(0, 200000);
      let match;
      while ((match = pattern.exec(boundedValue))) {
        urls.push((match[2] || match[3] || "").trim());
      }
      return urls;
    }

    // A page about a file has an address that ends in the file's name, too:
    // MediaWiki's /wiki/File:Photo.jpg, GitHub's and GitLab's /blob/main/photo.png.
    function isFilePage(parsed) {
      return /\/(?:[a-z_]|%[0-9a-f]{2})+:[^/]+$/i.test(parsed.pathname) ||
        /\/-\/blob\//.test(parsed.pathname) ||
        /(?:^|\.)github\./i.test(parsed.hostname) && /^\/[^/]+\/[^/]+\/blob\//.test(parsed.pathname) &&
          !parsed.searchParams.has("raw");
    }

    function isClearlyImageLink(anchor, normalizedUrl) {
      if (!normalizedUrl) {
        return false;
      }
      if (/^data:image\//i.test(normalizedUrl)) {
        return true;
      }
      const declaredType = safeText(anchor && anchor.getAttribute && anchor.getAttribute("type"), 100);
      if (/^image\//i.test(declaredType.trim())) {
        return true;
      }
      try {
        const parsed = parsedUrl(normalizedUrl);
        if (isFilePage(parsed)) {
          return false;
        }
        if (IMAGE_EXTENSION.test(parsed.pathname)) {
          return true;
        }
        const format = (parsed.searchParams.get("format") || parsed.searchParams.get("fm") || "")
          .replace(/^image\//i, "");
        if (IMAGE_EXTENSION.test(`file.${format}`)) {
          return true;
        }
        const downloadName = safeText(anchor && anchor.getAttribute && anchor.getAttribute("download"), 500);
        return IMAGE_EXTENSION.test(downloadName);
      } catch (_error) {
        return false;
      }
    }

    function isClearlyVideoLink(anchor, normalizedUrl) {
      const declaredType = anchor && anchor.getAttribute
        ? anchor.getAttribute("type")
        : "";
      if (isVideoMimeType(declaredType)) {
        return true;
      }
      const downloadName = safeText(anchor && anchor.getAttribute && anchor.getAttribute("download"), 500);
      if (VIDEO_EXTENSION.test(downloadName)) {
        return true;
      }
      if (!normalizedUrl) {
        return false;
      }
      if (/^data:video\//i.test(normalizedUrl)) {
        return true;
      }
      try {
        const parsed = parsedUrl(normalizedUrl);
        if (isFilePage(parsed)) {
          return false;
        }
        if (VIDEO_EXTENSION.test(parsed.pathname)) {
          return true;
        }
        const format = (parsed.searchParams.get("format") || parsed.searchParams.get("fm") || "")
          .replace(/^video\//i, "");
        if (VIDEO_EXTENSION.test(`file.${format}`)) {
          return true;
        }
        return false;
      } catch (_error) {
        return false;
      }
    }

    function derivedOriginalUrls(normalizedUrl) {
      if (!normalizedUrl || /^data:/i.test(normalizedUrl)) {
        return [];
      }
      const derived = [];
      try {
        const parsed = parsedUrl(normalizedUrl);
        const hostname = parsed.hostname.toLowerCase();
        const originalPath = parsed.pathname;

        if (/\/_next\/image$/i.test(originalPath)) {
          const embedded = parsed.searchParams.get("url");
          if (embedded) {
            derived.push(new URL(embedded, parsed.origin).href);
          }
        }

        if (hostname === "fap.onl" && /^\/uploads\/preview\//i.test(originalPath)) {
          const original = new URL(parsed.href);
          original.pathname = original.pathname
            .replace(/^\/uploads\/preview\//i, "/uploads/photos/")
            .replace(/_(?:middle|small|thumb|thumbnail|\d+px)(?=\.(?:avif|gif|jpe?g|png|webp)$)/i, "");
          derived.push(original.href);
        }

        // MediaWiki: /thumb/a/ab/Photo.jpg/250px-Photo.jpg is made from /a/ab/Photo.jpg.
        const wikiThumb = originalPath.match(/^(.*)\/thumb\/([0-9a-f])\/(\2[0-9a-f])\/([^/]+)\/[^/]*\d+px-[^/]+$/);
        if (wikiThumb && IMAGE_EXTENSION.test(wikiThumb[4])) {
          const original = new URL(parsed.href);
          original.pathname = `${wikiThumb[1]}/${wikiThumb[2]}/${wikiThumb[3]}/${wikiThumb[4]}`;
          derived.push(original.href);
        }

        const isFapelloHost = hostname === "fapello.com" || hostname.endsWith(".fapello.com") ||
          hostname === "fapello.su" || hostname.endsWith(".fapello.su") ||
          hostname === "ahcdn.com" || hostname.endsWith(".ahcdn.com");
        if (isFapelloHost && /\/content\//i.test(originalPath)) {
          const original = new URL(parsed.href);
          original.pathname = original.pathname
            .replace(/\.(?:md|th)(?=\.(?:avif|gif|jpe?g|png|webp)$)/i, "")
            .replace(/_\d+px(?=\.(?:avif|gif|jpe?g|png|webp)$)/i, "");
          if (original.pathname !== originalPath) {
            derived.push(original.href);
          }
        }
      } catch (_error) {
        return [];
      }
      return derived;
    }

    function mediaMatches(source) {
      const media = safeText(source && source.getAttribute && source.getAttribute("media"), 1000).trim();
      if (!media) {
        return true;
      }
      try {
        return typeof matchMedia === "function" ? Boolean(matchMedia(media).matches) : false;
      } catch (_error) {
        return false;
      }
    }

    // The full-size attribute of a wrapper around a whole gallery names one
    // more picture, such as its cover, not every picture inside. One picture
    // may still come as two <img>, a blurred one and the real one.
    const wrapsGallery = new WeakMap();
    function isGalleryWrapper(wrapper) {
      if (!wrapsGallery.has(wrapper)) {
        const gallery = Boolean(wrapper.querySelectorAll) && wrapper.querySelectorAll("img").length > 2;
        wrapsGallery.set(wrapper, gallery);
        if (gallery && !targetMedia) {
          addImage(fullImageAttributeValues(wrapper)[0], { kind: "Full-size image", ...fullImageDimensionHints(wrapper) });
        }
      }
      return wrapsGallery.get(wrapper);
    }

    function resolveImageElement(element) {
      const candidates = new Map();
      const naturalWidth = Math.max(0, Number(element.naturalWidth) || 0);
      const naturalHeight = Math.max(0, Number(element.naturalHeight) || 0);
      const rawCurrentUrl = element.currentSrc || element.src || element.getAttribute("src") || "";
      // Skipped blob/data/long sources are counted once, by consider(); the
      // lookups below only compare or reuse already-considered values.
      const currentUrl = normalizeUrl(rawCurrentUrl, "image", false);
      const looksLikePlaceholder = /^data:/i.test(String(rawCurrentUrl || "")) &&
        naturalWidth <= 2 && naturalHeight <= 2;
      const lazyValues = lazyAddresses(element, LAZY_IMAGE_ATTRIBUTES, Boolean(currentUrl) && !looksLikePlaceholder);
      let candidateOrder = 0;

      function betterCandidate(left, right) {
        if (!right) {
          return true;
        }
        if (left.priority !== right.priority) {
          return left.priority > right.priority;
        }
        const leftResolution = left.width || (left.density ? left.density * 1000 : 0);
        const rightResolution = right.width || (right.density ? right.density * 1000 : 0);
        if (leftResolution !== rightResolution) {
          return leftResolution > rightResolution;
        }
        return left.order < right.order;
      }

      function consider(rawUrl, details) {
        if (candidates.size >= 40) {
          return false;
        }
        const url = normalizeUrl(rawUrl);
        if (!url) {
          return false;
        }
        const candidate = {
          url,
          kind: details.kind,
          priority: Number(details.priority) || 0,
          width: Math.max(0, Number(details.width) || 0),
          height: Math.max(0, Number(details.height) || 0),
          density: Math.max(0, Number(details.density) || 0),
          order: candidateOrder
        };
        candidateOrder += 1;
        if (betterCandidate(candidate, candidates.get(url))) {
          candidates.set(url, candidate);
        }
        return true;
      }

      function considerSrcset(srcset, details) {
        const candidate = bestSrcsetCandidate(srcset);
        if (!candidate) {
          return;
        }
        consider(candidate.url, {
          kind: details.kind,
          priority: details.priority,
          width: candidate.width,
          density: candidate.density
        });
      }

      if (!looksLikePlaceholder || lazyValues.length === 0) {
        consider(rawCurrentUrl, { kind: "Image", priority: 100 });
      }
      for (const lazyUrl of lazyValues) {
        consider(lazyUrl, { kind: "Lazy image", priority: 220 });
      }
      considerSrcset(element.getAttribute("srcset"), {
        kind: "Largest responsive image",
        priority: 350
      });
      considerSrcset(element.getAttribute("data-srcset"), {
        kind: "Largest responsive image",
        priority: 350
      });
      considerSrcset(element.getAttribute("data-lazy-srcset"), {
        kind: "Largest responsive image",
        priority: 350
      });

      const parent = element.parentElement || element.parentNode;
      if (parent && String(parent.localName || "").toLowerCase() === "picture") {
        const sources = Array.from(parent.children || [])
          .filter((child) => String(child.localName || "").toLowerCase() === "source" && mediaMatches(child));
        let activeSource = null;
        for (const source of sources) {
          const sourceSet = source.getAttribute("srcset") ||
            source.getAttribute("data-srcset") ||
            source.getAttribute("data-lazy-srcset");
          const sourceCandidates = parseSrcset(sourceSet);
          if (currentUrl && sourceCandidates.some((candidate) =>
            normalizeUrl(candidate.url, "image", false) === currentUrl)) {
            activeSource = source;
            break;
          }
        }
        activeSource = activeSource || sources[0] || null;
        if (activeSource) {
          const sourceSet = activeSource.getAttribute("srcset") ||
            activeSource.getAttribute("data-srcset") ||
            activeSource.getAttribute("data-lazy-srcset");
          // Without a media condition a source is the same picture in another
          // format, so a larger file in the <img> itself wins.
          const sourceWidth = (bestSrcsetCandidate(sourceSet) || {}).width;
          const ownWidth = (bestSrcsetCandidate(element.getAttribute("srcset")) || {}).width;
          const ownIsLarger = sourceWidth > 0 && ownWidth > sourceWidth && !activeSource.getAttribute("media");
          considerSrcset(sourceSet, { kind: "Largest responsive image", priority: ownIsLarger ? 340 : 380 });
        }
      }

      let ancestor = element;
      for (let depth = 0; ancestor && depth <= 4; depth += 1) {
        let foundExplicitAtDepth = false;
        const explicitValues = fullImageAttributeValues(ancestor);
        if (depth && explicitValues.length && isGalleryWrapper(ancestor)) {
          break;
        }
        for (const rawValue of explicitValues) {
          const dimensions = fullImageDimensionHints(ancestor);
          if (consider(rawValue, {
            kind: "Full-size image",
            priority: 600 - depth,
            width: dimensions.width,
            height: dimensions.height
          })) {
            foundExplicitAtDepth = true;
          }
        }
        if (foundExplicitAtDepth) {
          break;
        }
        ancestor = ancestor.parentElement || ancestor.parentNode;
      }

      let anchor = element;
      for (let depth = 0; anchor && depth <= 5; depth += 1) {
        if (String(anchor.localName || "").toLowerCase() === "a") {
          const href = normalizeUrl(anchor.getAttribute && anchor.getAttribute("href"), "image", false);
          if (isClearlyImageLink(anchor, href)) {
            consider(href, { kind: "Linked full-size image", priority: 500 });
          }
          break;
        }
        anchor = anchor.parentElement || anchor.parentNode;
      }

      const derivationBases = Array.from(candidates.values());
      for (const baseCandidate of derivationBases) {
        for (const derivedUrl of derivedOriginalUrls(baseCandidate.url)) {
          consider(derivedUrl, { kind: "Original image", priority: 450 });
        }
      }

      let best = null;
      for (const candidate of candidates.values()) {
        if (betterCandidate(candidate, best)) {
          best = candidate;
        }
      }
      if (!best) {
        return null;
      }

      let previewUrl = !looksLikePlaceholder ? currentUrl : "";
      if (!previewUrl) {
        for (const lazyUrl of lazyValues) {
          previewUrl = normalizeUrl(lazyUrl, "image", false);
          if (previewUrl) {
            break;
          }
        }
      }
      if (previewUrl === best.url) {
        previewUrl = "";
      }

      let width = 0;
      let height = 0;
      if (best.width || best.height) {
        width = best.width || 0;
        height = best.height || 0;
      } else if (best.url === currentUrl) {
        width = naturalWidth;
        height = naturalHeight;
      }

      return {
        url: best.url,
        previewUrl,
        alt: element.alt || element.getAttribute("alt") || "",
        width,
        height,
        kind: best.kind
      };
    }

    function resolveVideoElement(element) {
      const sources = Array.from(element.children || [])
        .filter((child) => String(child.localName || "").toLowerCase() === "source");
      const candidates = [];
      const seenRawUrls = new Set();
      const sourceUrl = (source) => source.src || (source.getAttribute && source.getAttribute("src")) || "";

      // Players name the quality of each <source>, as size="1080" or
      // label="1080p".
      function sourceQuality(source) {
        for (const attribute of ["size", "res", "data-res", "data-quality", "label"]) {
          const match = /(?:^|\D)(\d{3,4})(?!\d)/.exec(source.getAttribute && source.getAttribute(attribute) || "");
          if (match) {
            return Number(match[1]);
          }
        }
        return 0;
      }

      // The source to take instead of the playing one, or null: the same video
      // in the best quality the page names.
      function betterSource() {
        const currentUrl = normalizeUrl(element.currentSrc, "video", false);
        const playing = sources.find((source) => normalizeUrl(sourceUrl(source), "video", false) === currentUrl);
        if (currentUrl && !playing) {
          return null;
        }
        let best = playing || null;
        for (const source of sources) {
          if (sourceQuality(source) > (best ? sourceQuality(best) : 0) &&
            normalizeVideoUrl(sourceUrl(source), false, source.getAttribute && source.getAttribute("type"))) {
            best = source;
          }
        }
        return best === playing ? null : best;
      }

      function consider(rawUrl, source, kind) {
        const rawText = typeof rawUrl === "string" ? rawUrl.trim() : "";
        if (!rawText || seenRawUrls.has(rawText)) {
          return;
        }
        seenRawUrls.add(rawText);
        candidates.push({ rawUrl: rawText, source, kind });
      }

      const better = betterSource();
      if (better) {
        consider(sourceUrl(better), better, "Video source");
      }
      consider(element.currentSrc, null, "Video");
      consider(sourceUrl(element), element, "Video");
      for (const address of lazyAddresses(element, LAZY_VIDEO_SOURCE_ATTRIBUTES, sources.length > 0)) {
        consider(address, element, "Lazy video");
      }
      for (const source of sources) {
        consider(sourceUrl(source), source, "Video source");
        for (const address of lazyAddresses(source, LAZY_VIDEO_SOURCE_ATTRIBUTES, Boolean(sourceUrl(source)))) {
          consider(address, source, "Lazy video source");
        }
      }

      for (const candidate of candidates) {
        let declaredType = candidate.source && candidate.source.getAttribute
          ? candidate.source.getAttribute("type")
          : element.getAttribute && element.getAttribute("type");
        if (!declaredType) {
          const candidateUrl = normalizeUrl(candidate.rawUrl, "video", false);
          for (const source of sources) {
            const sourceValues = [
              sourceUrl(source),
              ...LAZY_VIDEO_SOURCE_ATTRIBUTES.map((attribute) =>
                source.getAttribute && source.getAttribute(attribute)
              )
            ];
            if (sourceValues.some((value) =>
              normalizeUrl(value, "video", false) === candidateUrl
            )) {
              declaredType = source.getAttribute && source.getAttribute("type");
              break;
            }
          }
        }
        const url = normalizeVideoUrl(candidate.rawUrl, true, declaredType);
        if (!url) {
          continue;
        }

        let previewUrl = element.poster ||
          (element.getAttribute && element.getAttribute("poster")) || "";
        if (!previewUrl) {
          for (const attribute of LAZY_VIDEO_POSTER_ATTRIBUTES) {
            previewUrl = element.getAttribute && element.getAttribute(attribute);
            if (previewUrl) {
              break;
            }
          }
        }

        return {
          url,
          previewUrl,
          alt: (element.getAttribute && (
            element.getAttribute("aria-label") || element.getAttribute("title")
          )) || "",
          // The playing file's size does not describe a better one.
          width: better && candidate.source === better ? 0 : Math.max(0, Number(element.videoWidth) || 0),
          height: better && candidate.source === better ? 0 : Math.max(0, Number(element.videoHeight) || 0),
          duration: element.duration,
          mimeType: videoMimeType(url, declaredType),
          kind: candidate.kind
        };
      }
      return null;
    }

    let targetMedia = null;
    if (Number.isInteger(settings.targetElementId)) {
      try {
        if (
          typeof browser === "object" &&
          browser &&
          browser.menus &&
          typeof browser.menus.getTargetElement === "function"
        ) {
          const targetElement = browser.menus.getTargetElement(settings.targetElementId);
          const targetTagName = targetElement && String(targetElement.localName || "").toLowerCase();
          if (targetTagName === "img" || targetTagName === "video") {
            targetMedia = targetElement;
          }
        }
      } catch (_error) {
        // A stale target ID is equivalent to the fast path being unavailable.
      }
    }

    const roots = [document];
    const visitedRoots = new Set(roots);
    const allElements = targetMedia ? [targetMedia] : [];
    let elementLimitReached = false;
    let traversalInterrupted = false;
    for (let rootIndex = 0; !targetMedia && rootIndex < roots.length && allElements.length < settings.maxElements; rootIndex += 1) {
      try {
        const walker = document.createTreeWalker(roots[rootIndex], NodeFilter.SHOW_ELEMENT);
        let element;
        while ((element = walker.nextNode())) {
          if (allElements.length >= settings.maxElements) {
            elementLimitReached = true;
            break;
          }
          allElements.push(element);
          // Firefox shows an extension closed shadow roots as well.
          const shadowRoot = element.openOrClosedShadowRoot || element.shadowRoot;
          if (shadowRoot && !visitedRoots.has(shadowRoot)) {
            visitedRoots.add(shadowRoot);
            roots.push(shadowRoot);
          }
        }
      } catch (_error) {
        // Detached or browser-owned roots can disappear while being walked.
        traversalInterrupted = true;
      }
      if (elementLimitReached) {
        break;
      }
      if (allElements.length >= settings.maxElements && rootIndex + 1 < roots.length) {
        elementLimitReached = true;
      }
    }
    if (elementLimitReached) {
      warnings.push(`Backgrounds, links and embedded frames were limited to the first ${settings.maxElements.toLocaleString()} page elements.`);
    }

    // Long galleries can have many wrappers per image. Keep the general DOM
    // and computed-style budget, but also inspect a bounded set of direct media
    // beyond that prefix so newly loaded photos are still discoverable.
    const generalElementCount = allElements.length;
    if (!targetMedia && (elementLimitReached || traversalInterrupted)) {
      const visitedElements = new Set(allElements);
      let mediaElementCount = 0;
      let mediaElementLimitReached = false;
      for (const root of roots) {
        try {
          const mediaElements = root.querySelectorAll("img, video, image, input[type='image']");
          for (const element of mediaElements) {
            if (mediaElementCount >= settings.maxElements) {
              mediaElementLimitReached = true;
              break;
            }
            mediaElementCount += 1;
            if (!visitedElements.has(element)) {
              visitedElements.add(element);
              allElements.push(element);
            }
          }
        } catch (_error) {
          // Detached or browser-owned roots may no longer expose selectors.
        }
        if (mediaElementLimitReached) {
          break;
        }
      }
      if (mediaElementLimitReached) {
        warnings.push(`Only the first ${settings.maxElements.toLocaleString()} direct media elements were scanned.`);
      }
    }

    // Elements that never paint a CSS image: computed styles there only cost
    // page time. SVG shapes do not draw CSS backgrounds either.
    const NON_RENDERING_STYLE_TAGS = new Set([
      "base", "br", "col", "colgroup", "head", "link", "meta", "noscript", "param",
      "script", "source", "style", "template", "title", "track", "wbr"
    ]);
    function nonRenderingStyleElement(element, tagName) {
      if (NON_RENDERING_STYLE_TAGS.has(tagName)) return true;
      return element.namespaceURI === "http://www.w3.org/2000/svg" && tagName !== "svg";
    }

    let embeddedFrameCount = 0;
    for (let elementIndex = 0; elementIndex < allElements.length; elementIndex += 1) {
      const element = allElements[elementIndex];
      const tagName = String(element.localName || "").toLowerCase();
      if (tagName === "iframe" || tagName === "frame") {
        embeddedFrameCount += 1;
      }
      if (tagName === "a") {
        const rawHref = element.href || (element.getAttribute && element.getAttribute("href"));
        const href = normalizeUrl(rawHref, "video", false);
        const alt = (element.getAttribute && (
          element.getAttribute("aria-label") ||
          element.getAttribute("title") ||
          element.getAttribute("download")
        )) || "";
        // A link around an <img> is resolved with that image below, and one to
        // a part of this page leads to no file.
        if (/^https?:/i.test(href) && isClearlyImageLink(element, href) && !element.querySelector("img") &&
          href !== normalizeUrl(String(settings.pageUrl || document.baseURI), "image", false)) {
          addImage(rawHref, { kind: "Linked image", alt });
        }
        if (isClearlyVideoLink(element, href)) {
          addVideo(rawHref, {
            kind: "Linked video",
            alt,
            mimeType: videoMimeType(
              href,
              element.getAttribute && element.getAttribute("type")
            )
          });
        }
      }
      if (tagName === "img") {
        // Ignore Telegram avatars, emoji and blurred placeholders.
        if (telegramPage && element.closest &&
          (element.closest(".avatar, .Avatar, .emoji, .thumbnail") ||
            !element.closest(".bubble, .Message, .media-viewer-whole, #MediaViewer, .media-container"))) {
          continue;
        }
        const resolved = resolveImageElement(element);
        if (resolved) {
          if (telegramPage && resolved.url.startsWith("blob:")) {
            try {
              const canvas = document.createElement("canvas");
              const scale = Math.min(1, 240 / Math.max(element.naturalWidth, element.naturalHeight));
              canvas.width = Math.max(1, Math.round(element.naturalWidth * scale));
              canvas.height = Math.max(1, Math.round(element.naturalHeight * scale));
              canvas.getContext("2d").drawImage(element, 0, 0, canvas.width, canvas.height);
              resolved.previewUrl = canvas.toDataURL("image/jpeg", 0.7);
            } catch (_error) {
              // An unloaded thumbnail must not prevent collecting the source.
            }
            resolved.kind = "Telegram photo";
          }
          addImage(resolved.url, resolved);
        }
      } else if (tagName === "image" && element.namespaceURI === "http://www.w3.org/2000/svg") {
        const href = element.href && element.href.baseVal
          ? element.href.baseVal
          : element.getAttribute("href") || element.getAttribute("xlink:href");
        const bounds = element.getBoundingClientRect();
        addImage(href, {
          kind: "SVG image",
          alt: element.getAttribute("aria-label") || "",
          width: bounds.width,
          height: bounds.height
        });
      } else if (tagName === "input" && String(element.type).toLowerCase() === "image") {
        addImage(element.src || element.getAttribute("src"), {
          kind: "Image input",
          alt: element.alt,
          width: element.width,
          height: element.height
        });
      } else if (tagName === "video") {
        sawVideoMedia = true;
        if (element.poster) {
          addImage(element.poster, {
            kind: "Video poster",
            alt: element.getAttribute("aria-label") || "",
            width: element.videoWidth,
            height: element.videoHeight
          });
        }
        const resolved = resolveVideoElement(element);
        if (resolved) {
          addVideo(resolved.url, resolved);
        }
      }

      if (
        elementIndex < generalElementCount && settings.includeBackgrounds &&
        !telegramPage && !truncated && !payloadLimitReached &&
        !nonRenderingStyleElement(element, tagName)
      ) {
        try {
          const style = sourceDocument ? element.style : getComputedStyle(element);
          // Gecko's -webkit-mask-image is an alias of mask-image; read it only
          // where the standard property is missing.
          const values = [
            style.backgroundImage,
            style.borderImageSource,
            style.listStyleImage,
            style.maskImage === undefined ? style.webkitMaskImage : style.maskImage
          ];
          for (const value of values) {
            if (!value || value === "none") {
              continue;
            }
            for (const url of cssUrls(value)) {
              addImage(url, {
                kind: "CSS image",
                alt: element.getAttribute("aria-label") || "",
                width: element.clientWidth,
                height: element.clientHeight
              });
            }
          }
        } catch (_error) {
          // Some browser-owned or detached nodes do not expose computed styles.
        }
      }
    }

    if (truncated) {
      warnings.push(`The scan reached its safety limit of ${settings.maxImages.toLocaleString()} distinct ${sawVideoMedia ? "media items" : "images"}.`);
    }
    if (payloadLimitReached) {
      warnings.push(`Some ${sawVideoMedia ? "media items" : "images"} were skipped because their combined URL data exceeded the 2 MB safety limit.`);
    }
    if (skippedLargeDataUrls) {
      warnings.push(`${skippedLargeDataUrls} very large embedded image${skippedLargeDataUrls === 1 ? " was" : "s were"} skipped.`);
    }
    if (skippedLargeVideoDataUrls) {
      warnings.push(`${skippedLargeVideoDataUrls} very large embedded video${skippedLargeVideoDataUrls === 1 ? " was" : "s were"} skipped.`);
    }
    if (skippedBlobUrls) {
      warnings.push(`${skippedBlobUrls} page-owned blob image${skippedBlobUrls === 1 ? " was" : "s were"} skipped because Firefox cannot download it from an extension.`);
    }
    if (skippedBlobVideoUrls) {
      warnings.push(`${skippedBlobVideoUrls} page-owned blob video URL${skippedBlobVideoUrls === 1 ? " was" : "s were"} skipped because Firefox cannot download it from an extension.`);
    }
    if (skippedLongUrls) {
      warnings.push(`${skippedLongUrls} unusually long image URL${skippedLongUrls === 1 ? " was" : "s were"} skipped.`);
    }
    if (skippedLongVideoUrls) {
      warnings.push(`${skippedLongVideoUrls} unusually long video URL${skippedLongVideoUrls === 1 ? " was" : "s were"} skipped.`);
    }
    if (skippedVideoManifestUrls.size) {
      warnings.push(`${skippedVideoManifestUrls.size} streaming video manifest${skippedVideoManifestUrls.size === 1 ? " was" : "s were"} skipped because it is not a standalone video file.`);
    }
    if (document.querySelector("canvas")) {
      warnings.push("Canvas pixels are not downloadable as source images.");
    }

    if (telegramPage) {
      warnings.push("Telegram: only loaded media is collected. Open photos/videos and scroll the chat, then rescan. Keep this Telegram tab and chat open while downloading (64 MiB per file). Expired blobs and HLS/DASH streams are not supported.");
    }
    return {
      pageUrl: safeText(settings.pageUrl || location.href, 16384),
      pageTitle: safeText(document.title, 300),
      embeddedFrameCount,
      images: Array.from(found.values()),
      warnings
    };
  }

  root.ImageDownloaderCollector = collectImagesFromPage;
  if (typeof module === "object" && module.exports) {
    module.exports = collectImagesFromPage;
  }
})(typeof globalThis === "object" ? globalThis : this);
