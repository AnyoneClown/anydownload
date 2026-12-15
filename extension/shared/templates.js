(function attachImageDownloaderTemplates(root, factory) {
  "use strict";

  const core = typeof module === "object" && module && module.exports
    ? require("./core.js")
    : root.ImageDownloaderCore;
  const api = factory(core);

  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
    return;
  }
  root.ImageDownloaderTemplates = api;
})(typeof globalThis === "object" ? globalThis : this, function createImageDownloaderTemplates(Core) {
  "use strict";

  if (!Core || typeof Core.sanitizeFilename !== "function") {
    throw new Error("ImageDownloaderTemplates requires ImageDownloaderCore.");
  }

  // Prefix default filenames with their selected-batch position so sorting the
  // destination folder by name restores the order in which media appeared on
  // the page, regardless of the queue's completion order.
  const DEFAULT_TEMPLATE = "{index}-{filename}";
  const MAX_TEMPLATE_LENGTH = 240;
  // Core.sanitizePathSegment, which backs Core.sanitizeFilename, caps a single
  // Downloads path segment at 100 UTF-16 code units.
  const MAX_FILENAME_LENGTH = 100;
  // Most file systems allow 255 bytes in a name; 100 CJK characters take 300.
  const MAX_FILENAME_BYTES = 255;
  // Tokens whose text comes from the page or the file and can be long. A name
  // that is too long loses text from these first, so that the rest of the
  // template, such as {index}, survives.
  const VARIABLE_TOKENS = Object.freeze(["page-title", "name", "filename"]);
  const TOKENS = Object.freeze([
    "filename",
    "name",
    "ext",
    "index",
    "hostname",
    "page-title",
    "width",
    "height",
    "date"
  ]);
  const TOKEN_SET = new Set(TOKENS);
  const IMAGE_EXTENSIONS = new Set([
    "apng",
    "avif",
    "bmp",
    "gif",
    "ico",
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
  const MIME_EXTENSIONS = Object.freeze({
    "image/apng": "apng",
    "image/avif": "avif",
    "image/bmp": "bmp",
    "image/gif": "gif",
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
  });
  const CONTROL_OR_BIDI = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/;
  const managedUsedNames = new WeakMap();

  function normalize(value) {
    if (typeof value !== "string") {
      return "";
    }
    const normalized = typeof value.normalize === "function" ? value.normalize("NFKC") : value;
    return normalized.trim();
  }

  /**
   * The result of validate(): `value` is the normalized template; a valid one
   * lists its `tokens`, an invalid one explains itself in `error`.
   * @typedef {Readonly<{ ok: boolean, value: string, tokens: readonly string[], error?: string, changed?: boolean }>} TemplateValidation
   */

  /** @returns {TemplateValidation} */
  function validationError(error, value) {
    return Object.freeze({ ok: false, value: value || "", tokens: Object.freeze([]), error });
  }

  /** @returns {TemplateValidation} */
  function validate(value) {
    if (typeof value !== "string") {
      return validationError("Filename templates must be text.", "");
    }

    const template = normalize(value);
    if (!template) {
      return validationError("Enter a filename template.", template);
    }
    if (template.length > MAX_TEMPLATE_LENGTH) {
      return validationError(
        `Filename templates must be ${MAX_TEMPLATE_LENGTH} characters or fewer.`,
        template
      );
    }
    if (CONTROL_OR_BIDI.test(template)) {
      return validationError("Filename templates cannot contain control or bidirectional characters.", template);
    }
    if (/[\\/]/.test(template)) {
      return validationError("Filename templates cannot contain folder separators.", template);
    }

    const foundTokens = [];
    const seenTokens = new Set();
    let cursor = 0;
    while (cursor < template.length) {
      const character = template[cursor];
      if (character === "}") {
        return validationError("Filename template contains an unmatched } character.", template);
      }
      if (character !== "{") {
        cursor += 1;
        continue;
      }

      const close = template.indexOf("}", cursor + 1);
      if (close < 0 || template.slice(cursor + 1, close).includes("{")) {
        return validationError("Filename template contains an unmatched { character.", template);
      }
      const token = template.slice(cursor + 1, close);
      if (!TOKEN_SET.has(token)) {
        const label = token ? `{${token}}` : "{}";
        return validationError(`Unknown filename token: ${label}.`, template);
      }
      if (!seenTokens.has(token)) {
        seenTokens.add(token);
        foundTokens.push(token);
      }
      cursor = close + 1;
    }

    if (!foundTokens.length && !Core.sanitizePathSegment(template, "")) {
      return validationError("Filename template must produce a visible name.", template);
    }

    return Object.freeze({
      ok: true,
      value: template,
      tokens: Object.freeze(foundTokens),
      changed: template !== value
    });
  }

  function safeProperty(object, key) {
    if (!object || (typeof object !== "object" && typeof object !== "function")) {
      return undefined;
    }
    try {
      return object[key];
    } catch (_error) {
      return undefined;
    }
  }

  function safeText(value, maxLength) {
    let text = "";
    try {
      if (typeof value === "string") {
        text = value;
      } else if (["number", "bigint", "boolean"].includes(typeof value)) {
        text = String(value);
      }
    } catch (_error) {
      text = "";
    }
    return text.slice(0, maxLength || 500);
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
  function fitStem(stem, tail) {
    let fitted = truncateWithoutSplittingSurrogate(stem, Math.max(1, MAX_FILENAME_LENGTH - tail.length));
    const budget = MAX_FILENAME_BYTES - utf8Length(tail);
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

  function capBytes(name, fallback) {
    if (name.length * 3 <= MAX_FILENAME_BYTES || utf8Length(name) <= MAX_FILENAME_BYTES) {
      return name;
    }
    const existing = extensionFromFilename(name);
    const tail = existing ? name.slice(-(existing.length + 1)) : "";
    const stem = fitStem(name.slice(0, name.length - tail.length), tail).replace(/[. ]+$/g, "");
    return `${stem || fallback}${tail}`;
  }

  function positiveInteger(value, fallback) {
    let number;
    try {
      number = Number(value);
    } catch (_error) {
      number = NaN;
    }
    if (!Number.isFinite(number) || number <= 0) {
      return fallback;
    }
    return Math.min(1000000000, Math.max(1, Math.round(number)));
  }

  function normalizeMediaType(value) {
    return safeText(value, 20).trim().toLowerCase() === "video" ? "video" : "image";
  }

  function normalizeMediaExtension(value, mediaType) {
    const normalized = safeText(value, 100).split(";", 1)[0].trim().toLowerCase();
    let extension = MIME_EXTENSIONS[normalized] || normalized
      .replace(/^(?:image|video)\//, "")
      .replace(/^\./, "");
    if (extension === "svg+xml") {
      extension = "svg";
    }
    if (["jfif", "jpe"].includes(extension)) {
      extension = "jpg";
    }
    const extensions = mediaType === "image"
      ? IMAGE_EXTENSIONS
      : mediaType === "video"
        ? VIDEO_EXTENSIONS
        : MEDIA_EXTENSIONS;
    return extensions.has(extension) ? extension : "";
  }

  function extensionFromFilename(value, mediaType) {
    const match = safeText(value, 500).match(/\.([a-z0-9]{2,5})$/i);
    return match ? normalizeMediaExtension(match[1], mediaType) : "";
  }

  function extensionFromMime(value, mediaType) {
    const mime = safeText(value, 100).split(";", 1)[0].trim().toLowerCase();
    const extension = MIME_EXTENSIONS[mime] || "";
    return extension ? normalizeMediaExtension(extension, mediaType) : "";
  }

  function equivalentExtension(first, second) {
    const normalizedFirst = ["jpeg", "jpg"].includes(first) ? "jpg" : first;
    const normalizedSecond = ["jpeg", "jpg"].includes(second) ? "jpg" : second;
    const equivalentFirst = ["ogg", "ogv"].includes(normalizedFirst) ? "ogv" : normalizedFirst;
    const equivalentSecond = ["ogg", "ogv"].includes(normalizedSecond) ? "ogv" : normalizedSecond;
    return Boolean(equivalentFirst && equivalentFirst === equivalentSecond);
  }

  function ensureExtension(value, extension, fallback) {
    let safe = Core.sanitizeFilename(value, fallback);
    if (!extension) {
      return capBytes(safe, fallback);
    }

    const existing = extensionFromFilename(safe);
    if (existing && equivalentExtension(existing, extension)) {
      return capBytes(safe, fallback);
    }
    if (existing) {
      safe = safe.slice(0, -(existing.length + 1));
    }
    const extensionText = `.${extension}`;
    const stem = fitStem(safe || fallback, extensionText)
      .replace(/[. ]+$/g, "") || fallback;
    return capBytes(Core.sanitizeFilename(`${stem}.${extension}`, `${fallback}.${extension}`), fallback);
  }

  function formatDate(value) {
    if (value == null || value === "" || typeof value === "boolean") {
      return "unknown-date";
    }
    if (typeof value === "string") {
      const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (match) {
        const timestamp = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
        const date = new Date(timestamp);
        if (
          date.getUTCFullYear() === Number(match[1]) &&
          date.getUTCMonth() + 1 === Number(match[2]) &&
          date.getUTCDate() === Number(match[3])
        ) {
          return value;
        }
      }
    }

    let timestamp = NaN;
    try {
      timestamp = value instanceof Date ? Date.prototype.getTime.call(value) : Number(value);
    } catch (_error) {
      timestamp = NaN;
    }
    if (!Number.isFinite(timestamp)) {
      return "unknown-date";
    }

    const date = new Date(timestamp);
    if (!Number.isFinite(date.getTime())) {
      return "unknown-date";
    }
    const numericYear = date.getFullYear();
    if (!Number.isInteger(numericYear) || numericYear < 0 || numericYear > 9999) {
      return "unknown-date";
    }
    const year = String(numericYear).padStart(4, "0");
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  function hostnameForMetadata(metadata) {
    const explicit = safeText(safeProperty(metadata, "hostname"), 300).trim();
    if (explicit) {
      return explicit;
    }

    const candidates = [safeProperty(metadata, "pageUrl"), safeProperty(metadata, "url")];
    for (const candidate of candidates) {
      try {
        const parsed = new URL(safeText(candidate, 16384));
        if (["http:", "https:"].includes(parsed.protocol) && parsed.hostname) {
          return parsed.hostname;
        }
      } catch (_error) {
        // Try the next candidate.
      }
    }
    return "unknown-host";
  }

  function metadataValues(metadata) {
    const index = positiveInteger(safeProperty(metadata, "index"), 1);
    const sequence = String(index).padStart(4, "0");
    const mediaType = normalizeMediaType(safeProperty(metadata, "mediaType"));
    const fallback = `${mediaType}-${sequence}`;
    const url = safeText(safeProperty(metadata, "url"), 16384);
    const providedFilename = safeText(safeProperty(metadata, "filename"), 500).trim();
    const inferredFilename = Core.filenameForMedia(url, index - 1, mediaType);
    const baseFilename = Core.sanitizeFilename(providedFilename || inferredFilename, fallback);
    const extension = normalizeMediaExtension(safeProperty(metadata, "ext"), mediaType) ||
      extensionFromMime(safeProperty(metadata, "mimeType"), mediaType) ||
      extensionFromFilename(baseFilename, mediaType) ||
      extensionFromFilename(inferredFilename, mediaType) ||
      // Image CDNs often serve addresses without any extension (Boosty's
      // images.boosty.to/image/<uuid>). Without one the saved file opens as a
      // plain document, so name it as JPEG, the usual format of such
      // addresses; image viewers read the real format from the content.
      (mediaType === "image" ? "jpg" : "");
    const filename = ensureExtension(baseFilename, extension, fallback);
    const filenameExtension = extensionFromFilename(filename, mediaType);
    const name = filenameExtension
      ? filename.slice(0, -(filenameExtension.length + 1))
      : filename;
    const pageTitle = safeText(safeProperty(metadata, "pageTitle"), 500).trim() || "untitled";
    const width = positiveInteger(safeProperty(metadata, "width"), 0);
    const height = positiveInteger(safeProperty(metadata, "height"), 0);

    return Object.freeze({
      filename,
      name: name || fallback,
      ext: filenameExtension || extension,
      index: sequence,
      hostname: hostnameForMetadata(metadata),
      "page-title": pageTitle,
      width: width ? String(width) : "unknown",
      height: height ? String(height) : "unknown",
      date: formatDate(safeProperty(metadata, "date")),
      fallback,
      extension: filenameExtension || extension
    });
  }

  function usedNameKey(value) {
    const normalized = typeof value.normalize === "function" ? value.normalize("NFKC") : value;
    return normalized.toLocaleLowerCase("en-US");
  }

  function addManagedName(managed, value) {
    if (managed.names.has(value)) return;
    managed.names.add(value);
    if (typeof value === "string") {
      const alias = usedNameKey(value);
      managed.aliases.set(alias, (managed.aliases.get(alias) || 0) + 1);
    }
  }

  function deleteManagedName(managed, value) {
    if (!managed.names.delete(value)) return false;
    if (typeof value === "string") {
      const alias = usedNameKey(value);
      const count = managed.aliases.get(alias) - 1;
      if (count) managed.aliases.set(alias, count);
      else managed.aliases.delete(alias);
    }
    return true;
  }

  // Index both exact stored values and their folded aliases, matching the
  // compatibility scan below. Folding is not idempotent for every Unicode
  // sequence, so generated keys must be stored without another transformation.
  function createUsedNames(values) {
    const managed = { names: new Set(), aliases: new Map() };
    const registry = Object.freeze({
      get size() { return managed.names.size; },
      has(value) {
        if (managed.names.has(value)) return true;
        if (typeof value !== "string") return false;
        const key = usedNameKey(value);
        return managed.names.has(key) || managed.aliases.has(key);
      },
      add(value) { addManagedName(managed, value); return registry; },
      delete(value) {
        if (deleteManagedName(managed, value)) return true;
        if (typeof value !== "string") return false;
        const key = usedNameKey(value);
        for (const stored of managed.names) {
          if (stored === key || typeof stored === "string" && usedNameKey(stored) === key) {
            return deleteManagedName(managed, stored);
          }
        }
        return false;
      },
      clear() { managed.names.clear(); managed.aliases.clear(); },
      [Symbol.iterator]() { return managed.names[Symbol.iterator](); }
    });
    if (values != null) {
      for (const value of values) registry.add(value);
    }
    managedUsedNames.set(registry, managed);
    return registry;
  }

  function hasUsedName(usedNames, key) {
    const managed = managedUsedNames.get(usedNames);
    if (managed) {
      return managed.names.has(key) || managed.aliases.has(key);
    }
    if (usedNames.has(key)) {
      return true;
    }
    try {
      for (const value of usedNames) {
        if (typeof value === "string" && usedNameKey(value) === key) {
          return true;
        }
      }
    } catch (_error) {
      // Non-iterable set-like objects can still use their has/add methods.
    }
    return false;
  }

  // Per used-name registry: the last suffix tried for each duplicated name,
  // so a batch of identical names stays linear. A registry that shrank since
  // (a deleted name) starts over, so results match a search from -2.
  const lastUniquifySuffixes = new WeakMap();

  function uniquify(value, extension, fallback, usedNames) {
    if (!usedNames) {
      return value;
    }
    if (typeof usedNames.has !== "function" || typeof usedNames.add !== "function") {
      throw new TypeError("options.usedNames must be a Set or set-like object.");
    }

    let candidate = value;
    let suffix = 1;
    // The fallback names the item (`image-0042`), so it is left out of the
    // key: identical names then resume where the last one stopped instead of
    // trying every taken suffix again. The loop below still checks each
    // candidate, so a skipped suffix can never produce a duplicate.
    const resumeKey = `${value}\u0000${extension || ""}`;
    const usedSize = Number(usedNames.size);
    let resume = lastUniquifySuffixes.get(usedNames);
    if (!resume || !Number.isFinite(usedSize) || resume.size > usedSize) {
      resume = { size: 0, suffixes: new Map() };
      lastUniquifySuffixes.set(usedNames, resume);
    }
    const resumeFrom = resume.suffixes.get(resumeKey) || 1;
    while (hasUsedName(usedNames, usedNameKey(candidate))) {
      suffix = Math.max(suffix, resumeFrom - 1) + 1;
      const existingExtension = extensionFromFilename(value);
      const suffixText = `-${suffix}`;
      const extensionText = existingExtension ? `.${existingExtension}` : "";
      const stem = existingExtension
        ? value.slice(0, -(existingExtension.length + 1))
        : value;
      candidate = Core.sanitizeFilename(
        `${fitStem(stem, `${suffixText}${extensionText}`)}${suffixText}${extensionText}`,
        `${fallback}${suffixText}${extensionText}`
      );
      candidate = ensureExtension(candidate, extension, `${fallback}${suffixText}`);
      if (suffix > 1000000) {
        throw new Error("Could not create a unique filename.");
      }
    }
    const key = usedNameKey(candidate);
    const managed = managedUsedNames.get(usedNames);
    if (managed) addManagedName(managed, key);
    else usedNames.add(key);
    if (suffix > 1) resume.suffixes.set(resumeKey, suffix);
    resume.size = Number(usedNames.size);
    return candidate;
  }

  // Whether text, once cleaned and given its extension, fits in one name
  // without being cut.
  function fitsOneName(text, extension) {
    let name = (typeof text.normalize === "function" ? text.normalize("NFKC") : text).replace(/\s+/g, " ").trim();
    const existing = extensionFromFilename(name);
    if (extension && !(existing && equivalentExtension(existing, extension))) {
      name = `${name}.${extension}`;
    }
    return name.length <= MAX_FILENAME_LENGTH && (name.length * 3 <= MAX_FILENAME_BYTES || utf8Length(name) <= MAX_FILENAME_BYTES);
  }

  // The longest cut of the variable tokens (all to the same length) that fits.
  function shortenVariableTokens(tokens, values, fits) {
    const variable = VARIABLE_TOKENS.filter((token) => tokens.includes(token));
    // {filename} keeps its extension.
    const own = extensionFromFilename(values.filename);
    const filenameTail = own ? values.filename.slice(-(own.length + 1)) : "";
    const filenameStem = values.filename.slice(0, values.filename.length - filenameTail.length);
    const cut = (text, length) => {
      if (text.length <= length) {
        return text;
      }
      const truncated = truncateWithoutSplittingSurrogate(text, length);
      return truncated.replace(/[\s.]+$/g, "") || truncated;
    };
    const shortened = (length) => {
      const candidate = { ...values };
      for (const token of variable) {
        candidate[token] = token === "filename" ? `${cut(filenameStem, length)}${filenameTail}` : cut(values[token], length);
      }
      return candidate;
    };
    let low = 1;
    let high = Math.max(1, ...variable.map((token) => (token === "filename" ? filenameStem : values[token]).length));
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fits(shortened(middle))) {
        low = middle;
      } else {
        high = middle - 1;
      }
    }
    return shortened(low);
  }

  function render(template, metadata, options) {
    const result = validate(template);
    if (!result.ok) {
      throw new Error(result.error);
    }

    const values = metadataValues(metadata);
    const fill = (tokens) => result.value.replace(/\{([^{}]+)\}/g, (_match, token) => tokens[token]);
    let output = fill(values);
    if (!fitsOneName(output, values.extension)) {
      output = fill(shortenVariableTokens(result.tokens, values, (candidate) => fitsOneName(fill(candidate), values.extension)));
    }
    const safe = ensureExtension(output, values.extension, values.fallback);
    const usedNames = safeProperty(options, "usedNames");
    return uniquify(safe, values.extension, values.fallback, usedNames);
  }

  function preview(template, metadata, options) {
    const result = validate(template);
    if (!result.ok) {
      return Object.freeze({ ok: false, value: "", template: result.value, error: result.error });
    }

    try {
      let previewOptions;
      const usedNames = safeProperty(options, "usedNames");
      if (usedNames && typeof usedNames[Symbol.iterator] === "function") {
        previewOptions = { usedNames: new Set(usedNames) };
      }
      return Object.freeze({
        ok: true,
        value: render(result.value, metadata, previewOptions),
        template: result.value,
        error: ""
      });
    } catch (error) {
      return Object.freeze({
        ok: false,
        value: "",
        template: result.value,
        error: error && error.message ? error.message : "Could not preview this filename template."
      });
    }
  }

  return Object.freeze({
    DEFAULT_TEMPLATE,
    MAX_FILENAME_LENGTH,
    MAX_TEMPLATE_LENGTH,
    TOKENS,
    createUsedNames,
    normalize,
    validate,
    render,
    preview
  });
});
