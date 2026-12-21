(function attachImageDownloaderCore(root) {
  "use strict";

  const DEFAULT_FOLDER = "Website media";
  const MAX_BATCH_SIZE = 1500;
  const MAX_BATCH_TOTAL_URL_LENGTH = 2000000;
  const MAX_HTTP_URL_LENGTH = 16384;
  const MAX_DATA_URL_LENGTH = 500000;
  const RESERVED_WINDOWS_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
  const UNSAFE_FILENAME_CHARACTERS = /[\u0000-\u001f\u007f-\u009f<>:"/\\|?*]/g;
  // Firefox refuses a download whose name has an invisible character, such as
  // the joiner inside many emoji, or half of a surrogate pair.
  const INVISIBLE_CHARACTERS = /[\p{Cf}\p{Cs}]/gu;
  // It refuses files and folders that end like a shortcut, too. A home
  // server is often called something.local.
  const REFUSED_EXTENSION = /\.(lnk|local|scf|url|desktop)$/i;
  const MAX_FILENAME_LENGTH = 100;
  // Most file systems allow 255 bytes in a name; 100 CJK characters take 300.
  // The rest is for what Firefox adds: "(1)" to a name that is taken, and
  // ".part" while the file is downloaded.
  const MAX_FILENAME_BYTES = 240;
  // An archive is named after its folder, with "-part-001.zip" added.
  const MAX_FOLDER_NAME_BYTES = 220;
  const IMAGE_EXTENSIONS = new Set([
    "apng",
    "avif",
    "bmp",
    "gif",
    "heic",
    "heif",
    "ico",
    "jfif",
    "jpeg",
    "jpg",
    "jxl",
    "png",
    "svg",
    "tif",
    "tiff",
    "webp"
  ]);
  const VIDEO_EXTENSIONS = new Set([
    "m4v",
    "mkv",
    "mov",
    "mp4",
    "ogg",
    "ogv",
    "webm"
  ]);
  const MEDIA_EXTENSIONS = new Set([...IMAGE_EXTENSIONS, ...VIDEO_EXTENSIONS]);
  const MIME_EXTENSIONS = {
    "image/apng": "apng",
    "image/avif": "avif",
    "image/bmp": "bmp",
    "image/gif": "gif",
    "image/heic": "heic",
    "image/heif": "heif",
    "image/jpeg": "jpg",
    "image/jxl": "jxl",
    "image/png": "png",
    "image/svg+xml": "svg",
    "image/tiff": "tiff",
    "image/vnd.microsoft.icon": "ico",
    "image/webp": "webp",
    "application/mp4": "mp4",
    "application/ogg": "ogv",
    "application/webm": "webm",
    "application/x-matroska": "mkv",
    "video/m4v": "m4v",
    "video/mp4": "mp4",
    "video/ogg": "ogv",
    "video/quicktime": "mov",
    "video/webm": "webm",
    "video/x-m4v": "m4v",
    "video/x-matroska": "mkv",
    "video/x-quicktime": "mov"
  };

  function normalizeText(value) {
    const text = String(value == null ? "" : value);
    return typeof text.normalize === "function" ? text.normalize("NFKC") : text;
  }

  function truncateWithoutSplittingSurrogate(value, maximum) {
    const text = String(value || "");
    if (text.length <= maximum) {
      return text;
    }
    let truncated = text.slice(0, maximum);
    const lastCodeUnit = truncated.charCodeAt(truncated.length - 1);
    const nextCodeUnit = text.charCodeAt(truncated.length);
    if (
      lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff &&
      nextCodeUnit >= 0xdc00 && nextCodeUnit <= 0xdfff
    ) {
      truncated = truncated.slice(0, -1);
    }
    return truncated;
  }

  function utf8Length(value) {
    let bytes = 0;
    for (const character of value) {
      const point = character.codePointAt(0);
      bytes += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
    }
    return bytes;
  }

  // Shortens `stem` so that it and `tail` fit in one name, by length and by
  // UTF-8 bytes, without splitting a character.
  function fitStem(stem, tail, maximumBytes) {
    let fitted = truncateWithoutSplittingSurrogate(stem, Math.max(1, MAX_FILENAME_LENGTH - tail.length));
    const budget = (maximumBytes || MAX_FILENAME_BYTES) - utf8Length(tail);
    // A UTF-16 code unit takes at most 3 bytes.
    if (fitted.length * 3 > budget && utf8Length(fitted) > budget) {
      let bytes = 0;
      let end = 0;
      for (const character of fitted) {
        bytes += utf8Length(character);
        if (bytes > budget) {
          break;
        }
        end += character.length;
      }
      fitted = fitted.slice(0, end);
    }
    return fitted;
  }

  function cleanPathSegment(value) {
    let safe = normalizeText(value)
      .replace(INVISIBLE_CHARACTERS, "")
      .replace(UNSAFE_FILENAME_CHARACTERS, "_")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^[. ]+|[. ]+$/g, "");

    if (RESERVED_WINDOWS_NAME.test(safe)) {
      safe = `_${safe}`;
    }

    return safe;
  }

  function sanitizePathSegment(value, fallback) {
    const safe = fitStem(cleanPathSegment(value), "", MAX_FOLDER_NAME_BYTES)
      .replace(/[. ]+$/g, "")
      .replace(REFUSED_EXTENSION, "_$1");
    return safe || fallback || "";
  }

  function validateFolderPath(input) {
    const value = normalizeText(input).trim();
    if (!value) {
      return { ok: false, error: "Enter a folder name." };
    }

    if (/^(?:[a-z]:[\\/]|[\\/]|~[\\/])/i.test(value)) {
      return {
        ok: false,
        error: "Use a path relative to Firefox's Downloads folder, not an absolute path."
      };
    }

    const rawParts = value.split(/[\\/]+/);
    if (rawParts.some((part) => part === "." || part === "..")) {
      return { ok: false, error: "Folder paths cannot contain . or .. components." };
    }

    if (rawParts.length > 8) {
      return { ok: false, error: "Use at most 8 nested folders." };
    }

    const parts = rawParts
      .map((part) => sanitizePathSegment(part, ""))
      .filter(Boolean);
    const folder = parts.join("/");

    if (!folder) {
      return { ok: false, error: "Enter a valid folder name." };
    }

    if (folder.length > 240) {
      return { ok: false, error: "The folder path is too long." };
    }

    return { ok: true, value: folder, changed: folder !== value.replace(/\\/g, "/") };
  }

  function safeDecode(value) {
    try {
      return decodeURIComponent(value);
    } catch (_error) {
      return value;
    }
  }

  function mediaExtensionFromMime(mime) {
    return MIME_EXTENSIONS[String(mime || "").toLowerCase()] || "";
  }

  function recognizedExtension(filename, mediaType) {
    const match = String(filename || "").match(/\.([a-z0-9]{2,5})$/i);
    if (!match) {
      return "";
    }
    const extension = match[1].toLowerCase();
    const extensions = mediaType === "image"
      ? IMAGE_EXTENSIONS
      : mediaType === "video"
        ? VIDEO_EXTENSIONS
        : MEDIA_EXTENSIONS;
    return extensions.has(extension) ? extension : "";
  }

  function extensionFromDataUrl(url, mediaType) {
    const match = String(url || "").match(/^data:([^;,]+)/i);
    const extension = match ? mediaExtensionFromMime(match[1]) : "";
    if (!extension) {
      return "";
    }
    const extensions = mediaType === "video" ? VIDEO_EXTENSIONS : IMAGE_EXTENSIONS;
    return extensions.has(extension) ? extension : "";
  }

  function queryFilename(urlObject, mediaType) {
    const keys = ["filename", "file", "name", "download"];
    for (const key of keys) {
      const candidate = urlObject.searchParams.get(key);
      if (candidate && recognizedExtension(candidate, mediaType)) {
        return candidate;
      }
    }
    return "";
  }

  function queryMediaExtension(urlObject, mediaType) {
    const format = (urlObject.searchParams.get("format") || urlObject.searchParams.get("fm") || "")
      .toLowerCase();
    const extension = mediaExtensionFromMime(format) || format.replace(/^(?:image|video)\//, "");
    const extensions = mediaType === "video" ? VIDEO_EXTENSIONS : IMAGE_EXTENSIONS;
    return extensions.has(extension) ? extension : "";
  }

  function sanitizeFilename(value, fallback) {
    let safe = cleanPathSegment(value);
    if (!safe) {
      safe = cleanPathSegment(fallback || "image") || "image";
    }

    const extensionName = recognizedExtension(safe);
    const extension = extensionName
      ? safe.slice(-(extensionName.length + 1))
      : "";
    const stem = extension ? safe.slice(0, -extension.length) : safe;
    const truncatedStem = fitStem(stem, extension).replace(/[. ]+$/g, "");
    return `${truncatedStem || "image"}${extension}`.replace(REFUSED_EXTENSION, "_$1");
  }

  function filenameForMedia(url, index, mediaType) {
    const normalizedMediaType = String(mediaType || "").toLowerCase() === "video"
      ? "video"
      : "image";
    const sequence = String(Number(index) + 1).padStart(4, "0");
    const fallbackBase = `${normalizedMediaType}-${sequence}`;
    let rawName = "";
    let inferredExtension = "";

    if (String(url).startsWith("data:")) {
      inferredExtension = extensionFromDataUrl(url, normalizedMediaType);
    } else {
      try {
        const parsed = new URL(url);
        const pathParts = parsed.pathname.split("/").filter(Boolean);
        rawName = safeDecode(pathParts[pathParts.length - 1] || "");
        rawName = queryFilename(parsed, normalizedMediaType) || rawName;
        inferredExtension = queryMediaExtension(parsed, normalizedMediaType);
      } catch (_error) {
        rawName = "";
      }
    }

    rawName = rawName || fallbackBase;
    if (!recognizedExtension(rawName, normalizedMediaType) && inferredExtension) {
      rawName = `${rawName}.${inferredExtension}`;
    } else if (!recognizedExtension(rawName, normalizedMediaType)) {
      // Do not preserve an executable or otherwise misleading extension merely
      // because a page placed that URL in a media-related attribute.
      rawName = rawName.replace(/\./g, "_");
    }

    return sanitizeFilename(rawName, fallbackBase);
  }

  function filenameForImage(url, index) {
    return filenameForMedia(url, index, "image");
  }

  // Per used-name set: the next suffix worth trying for each duplicated name.
  // Suffixes below it were taken when it was stored; a set that shrank since
  // (a deleted name) starts over, so results match a search from -2.
  const nextFilenameSuffixes = new WeakMap();

  function uniquifyFilename(filename, usedNames) {
    const safeFilename = sanitizeFilename(filename, "image");
    const lowerName = safeFilename.toLocaleLowerCase("en-US");
    if (!usedNames.has(lowerName)) {
      usedNames.add(lowerName);
      return safeFilename;
    }

    const extensionName = recognizedExtension(safeFilename);
    const extension = extensionName
      ? safeFilename.slice(-(extensionName.length + 1))
      : "";
    const stem = extension ? safeFilename.slice(0, -extension.length) : safeFilename;
    let resume = nextFilenameSuffixes.get(usedNames);
    if (!resume || resume.size > usedNames.size) {
      resume = { size: 0, suffixes: new Map() };
      nextFilenameSuffixes.set(usedNames, resume);
    }
    let suffix = resume.suffixes.get(lowerName) || 2;
    let candidate = "";

    do {
      const suffixText = `-${suffix}`;
      candidate = sanitizeFilename(
        `${fitStem(stem, `${suffixText}${extension}`)}${suffixText}${extension}`,
        `image${suffixText}${extension}`
      );
      suffix += 1;
    } while (usedNames.has(candidate.toLocaleLowerCase("en-US")));

    usedNames.add(candidate.toLocaleLowerCase("en-US"));
    resume.suffixes.set(lowerName, suffix);
    resume.size = usedNames.size;
    return candidate;
  }

  function validateMediaUrl(value) {
    if (typeof value !== "string" || !value) {
      return { ok: false, error: "Missing media URL." };
    }

    if (value.startsWith("data:")) {
      if (!/^data:(?:image|video)\/[a-z0-9.+-]+[;,]/i.test(value)) {
        return { ok: false, error: "Only image or video data URLs are allowed." };
      }
      if (value.length > MAX_DATA_URL_LENGTH) {
        return { ok: false, error: "This embedded media is too large to pass safely." };
      }
      return { ok: true, value };
    }

    if (value.length > MAX_HTTP_URL_LENGTH) {
      return { ok: false, error: "The media URL is too long." };
    }

    try {
      const parsed = new URL(value);
      // Telegram's page-owned files are transferred through their source tab.
      if (/^blob:https:\/\/web\.telegram\.org\/[a-z0-9-]+$/i.test(value)) {
        return { ok: true, value };
      }
      if (!["http:", "https:"].includes(parsed.protocol)) {
        return { ok: false, error: `Unsupported URL scheme: ${parsed.protocol}` };
      }
      parsed.hash = "";
      return { ok: true, value: parsed.href };
    } catch (_error) {
      return { ok: false, error: "Invalid media URL." };
    }
  }

  const validateDownloadUrl = validateMediaUrl;

  // Instagram's video CDN answers a desktop browser that sends no Instagram
  // Referer (an extension page never can) with a redirect to video.xx.fbcdn.net
  // carrying Cross-Origin-Resource-Policy: same-origin, so Firefox refuses to
  // play it there. The redirect's own target, with the same signed path and
  // query, is served cross-origin; players retry it once after an error.
  const FACEBOOK_VIDEO_HOST = "video.xx.fbcdn.net";

  function videoPlaybackFallbackUrl(value) {
    if (typeof value !== "string" || !value || value.length > MAX_HTTP_URL_LENGTH) {
      return "";
    }
    try {
      const parsed = new URL(value);
      const hostname = parsed.hostname.toLowerCase();
      if (
        parsed.protocol !== "https:" ||
        hostname === FACEBOOK_VIDEO_HOST ||
        !/(?:^|\.)(?:fbcdn\.net|cdninstagram\.com)$/.test(hostname) ||
        !parsed.pathname.startsWith("/o1/v/")
      ) {
        return "";
      }
      parsed.hostname = FACEBOOK_VIDEO_HOST;
      parsed.port = "";
      parsed.hash = "";
      return parsed.href;
    } catch (_error) {
      return "";
    }
  }

  function shortStableHash(value) {
    let first = 2166136261;
    let second = 2654435761;
    const text = String(value || "");
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      first ^= code;
      first = Math.imul(first, 16777619);
      second ^= code + index;
      second = Math.imul(second, 2246822519);
    }
    return `${(first >>> 0).toString(16).padStart(8, "0")}${(second >>> 0).toString(16).padStart(8, "0")}`;
  }

  function ignoreKeyForUrl(value) {
    const result = validateDownloadUrl(value);
    if (!result.ok) {
      return "";
    }
    const prefix = /^data:(?:image|video)\//i.test(result.value) ? "data" : "url";
    return `${prefix}:${result.value.length}:${shortStableHash(result.value)}`;
  }

  function siteKeyForUrl(value) {
    try {
      const parsed = new URL(String(value || ""));
      return ["http:", "https:"].includes(parsed.protocol) ? parsed.origin : "";
    } catch (_error) {
      return "";
    }
  }

  function buildDownloadPath(folder, filename) {
    const folderResult = validateFolderPath(folder);
    if (!folderResult.ok) {
      throw new Error(folderResult.error);
    }
    return `${folderResult.value}/${sanitizeFilename(filename, "image")}`;
  }

  const api = Object.freeze({
    DEFAULT_FOLDER,
    MAX_BATCH_SIZE,
    MAX_BATCH_TOTAL_URL_LENGTH,
    MAX_FILENAME_BYTES,
    MAX_FILENAME_LENGTH,
    buildDownloadPath,
    filenameForImage,
    filenameForMedia,
    fitStem,
    ignoreKeyForUrl,
    sanitizeFilename,
    sanitizePathSegment,
    siteKeyForUrl,
    uniquifyFilename,
    utf8Length,
    validateDownloadUrl,
    validateMediaUrl,
    validateFolderPath,
    videoPlaybackFallbackUrl
  });

  root.ImageDownloaderCore = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
