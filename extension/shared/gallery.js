(function attachGallery(root, factory) {
  "use strict";
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./core.js"), require("./download-ledger.js"));
  } else {
    root.AnyDownloadGallery = factory(root.ImageDownloaderCore, root.AnyDownloadLedger);
  }
})(globalThis, function createGallery(Core, Ledger) {
  "use strict";

  // Each website's gallery is its own storage record, SITE_KEY_PREFIX followed
  // by the site's origin, so saving one site neither reads nor rewrites the
  // others. INDEX_KEY holds [{ siteKey, updatedAt, bytes }] and exists only to
  // enforce MAX_SITES and MAX_BYTES without reading every gallery. Versions
  // up to 1.30 kept all sites in one array under LEGACY_STORAGE_KEY.
  const LEGACY_STORAGE_KEY = "siteGalleries:v1";
  const SITE_KEY_PREFIX = "siteGallery:v2:";
  const INDEX_KEY = "siteGalleryIndex:v2";
  const MAX_SITES = 20;
  const MAX_BYTES = 4 * 1024 * 1024;
  const MAX_SITE_BYTES = 3 * 1024 * 1024;
  const MAX_PAGES = 10;
  const MAX_FAPELLO_PAGES = 200;
  const MAX_ITEMS = 5000;
  const MAX_STEPS = 120;
  const MAX_DURATION_MS = 5 * 60 * 1000;
  const MAX_SOURCE_URL_CACHE = 128;

  function parsedPageUrl(value) {
    try {
      const url = new URL(String(value || ""));
      if (!["http:", "https:"].includes(url.protocol) ||
        url.username || url.password || url.href.length > 16384) {
        return null;
      }
      if (url.origin !== "https://web.telegram.org") url.hash = "";
      return url;
    } catch (_error) {
      return null;
    }
  }

  function pageUrl(value) {
    const url = parsedPageUrl(value);
    return url ? url.href : "";
  }

  function mediaUrl(value) {
    const result = Core.validateMediaUrl(value);
    if (!result.ok) {
      return "";
    }
    if (result.value.startsWith("data:")) return result.value;
    const url = parsedPageUrl(result.value);
    return url && !/(^|\.)googlevideo\.com$/i.test(url.hostname) ? url.href : "";
  }

  function isFapelloUrl(value) {
    try {
      return /(^|\.)fapello\.(?:com|su)$/i.test(new URL(pageUrl(value)).hostname);
    } catch (_error) {
      return false;
    }
  }

  function fapelloProfileUrl(value) {
    if (!isFapelloUrl(value)) return "";
    const url = new URL(pageUrl(value));
    const match = url.pathname.match(/^\/([a-z0-9_-]{1,100})(?:\/page-[1-9]\d{0,5})?\/$/i);
    if (!match || url.search || /^(?:hot|new|videos|posts|tags|search_v2|trending|random|login|signup|upload|welcome)$/i.test(match[1])) {
      return "";
    }
    return `${url.origin}/${match[1]}/`;
  }

  // Fapello's localized Next button has neither rel=next nor a next class.
  // Only follow an exposed consecutive page belonging to this exact profile.
  function fapelloNextPageUrl(links, currentUrl, baseUrl = currentUrl) {
    const profileUrl = fapelloProfileUrl(currentUrl);
    if (!profileUrl) return "";
    const current = new URL(currentUrl);
    const match = current.pathname.match(/\/page-(\d+)\/$/);
    const nextUrl = `${profileUrl}page-${(match ? Number(match[1]) : 1) + 1}/`;
    for (const href of (Array.isArray(links) ? links : []).slice(0, 1000)) {
      try {
        if (typeof href !== "string" || !href.trim()) continue;
        const candidate = new URL(href, baseUrl);
        if (!candidate.hash && pageUrl(candidate.href) === nextUrl) return nextUrl;
      } catch (_error) {
        // Ignore malformed links and bases.
      }
    }
    return "";
  }

  const INSTAGRAM_RESERVED = new Set([
    "about", "accounts", "api", "challenge", "developer", "direct", "directory",
    "emails", "explore", "legal", "p", "press", "privacy", "reel", "reels",
    "static", "stories", "terms", "tv", "web"
  ]);

  // Identifies whose media a page shows (an Instagram account or a Fapello
  // profile), or "" when the page belongs to no single profile. A saved
  // gallery is cleared when the user opens a different profile.
  function profileKeyForUrl(value) {
    const url = parsedPageUrl(value);
    if (!url) return "";
    if (/(^|\.)instagram\.com$/i.test(url.hostname)) {
      let segments;
      try {
        segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      } catch (_error) {
        return "";
      }
      const first = String(segments[0] || "").toLowerCase();
      const name = first === "stories" && String(segments[1] || "").toLowerCase() !== "highlights"
        ? String(segments[1] || "").toLowerCase()
        : INSTAGRAM_RESERVED.has(first) ? "" : first;
      return /^[a-z0-9._]{1,80}$/.test(name) ? `instagram:${name}` : "";
    }
    const fapello = fapelloProfileUrl(url.href);
    return fapello ? `fapello:${fapello}` : "";
  }

  function validProfileKey(value) {
    const key = String(value || "");
    return key.length <= 300 && /^(?:instagram|fapello):\S+$/.test(key) ? key : "";
  }

  // The profile a saved gallery was collected from. Galleries saved before
  // this was stored fall back to the profile of their first profile page.
  function galleryProfileKey(gallery) {
    if (!gallery) return "";
    if (gallery.profileKey) return gallery.profileKey;
    for (const record of Array.isArray(gallery.records) ? gallery.records.slice(0, MAX_ITEMS) : []) {
      const key = profileKeyForUrl(record && record.pageUrl);
      if (key) return key;
    }
    return "";
  }

  // True when a page of profile `profileKey` must not inherit this gallery.
  function profileChanged(gallery, profileKey) {
    const next = validProfileKey(profileKey);
    const current = galleryProfileKey(gallery);
    return Boolean(next && current && next !== current &&
      gallery && Array.isArray(gallery.records) && gallery.records.length);
  }

  function youtubeUrl(image) {
    if (image && image.sourceProvider === "youtube" &&
      /^[A-Za-z0-9_-]{11}$/.test(image.videoId) &&
      Number.isSafeInteger(image.itag) && image.itag > 0 && image.itag <= 1000000) {
      return `https://www.youtube.com/watch?v=${image.videoId}&anydownload_provider=youtube&anydownload_itag=${image.itag}`;
    }
    return "";
  }

  function normalizeRecord(value, siteKey) {
    return normalizeRecordWithSources(value, siteKey, null);
  }

  function normalizeRecordWithSources(value, siteKey, sources) {
    if (!value || typeof value !== "object") {
      return null;
    }
    const sourceValue = value.pageUrl;
    let source;
    if (sources && typeof sourceValue === "string" && sources.has(sourceValue)) {
      source = sources.get(sourceValue);
    } else {
      source = parsedPageUrl(sourceValue);
      // Records commonly share one page. Cache only within this normalization,
      // with a small bound even when every record has a different source page.
      if (sources && typeof sourceValue === "string" && sources.size < MAX_SOURCE_URL_CACHE) {
        sources.set(sourceValue, source);
      }
    }
    if (!source || source.origin !== siteKey) {
      return null;
    }
    const sourceUrl = source.href;
    // Telegram files belong to an open tab/session and must be rescanned.
    if (/^https:\/\/web\.telegram\.org\//i.test(sourceUrl)) return null;
    const providerUrl = youtubeUrl(value);
    const url = providerUrl || mediaUrl(value.url);
    if (!url) {
      return null;
    }
    const record = {
      url,
      identityKey: String(value.identityKey || "").slice(0, 300),
      previewUrl: mediaUrl(value.previewUrl),
      pageUrl: sourceUrl,
      pageTitle: String(value.pageTitle || "").slice(0, 300),
      selected: value.selected === true,
      mediaType: value.mediaType === "video" ? "video" : "image"
    };
    for (const key of ["filename", "alt", "mimeType", "sourceProvider", "videoId", "qualityLabel"]) {
      record[key] = String(value[key] || "").slice(0, key === "alt" || key === "filename" ? 500 : 100);
    }
    for (const key of ["width", "height", "duration", "itag"]) {
      record[key] = Math.max(0, Math.min(1000000, Number(value[key]) || 0));
    }
    record.hasAudio = typeof value.hasAudio === "boolean" ? value.hasAudio : null;
    if (value.originalMediaType === 1 && record.mediaType === "image" && record.sourceProvider === "instagram") {
      record.originalMediaType = 1;
    }
    record.kinds = (Array.isArray(value.kinds) ? value.kinds : []).slice(0, 8)
      .map((kind) => String(kind).slice(0, 50));
    record.instagramCollections = (Array.isArray(value.instagramCollections) ? value.instagramCollections : [])
      .slice(0, 32).filter((item) => item && ["post", "story", "highlight"].includes(item.type))
      .map((item) => ({
        type: item.type, id: String(item.id || "").slice(0, 100),
        title: String(item.title || "").slice(0, 120), owner: String(item.owner || "").slice(0, 80)
      }));
    if (providerUrl) {
      record.identityKey = `youtube:${record.videoId}:${record.itag}`;
    }
    return record;
  }

  function recordKey(record) {
    return Ledger.mediaFingerprint(record);
  }

  let utf8Encoder = null;

  function byteLength(value) {
    utf8Encoder = utf8Encoder || new TextEncoder();
    return utf8Encoder.encode(JSON.stringify(value)).byteLength;
  }

  function normalizeSite(value) {
    const siteUrl = parsedPageUrl(value && value.siteKey);
    const siteKey = siteUrl ? siteUrl.origin : "";
    if (!siteKey) {
      return null;
    }
    const records = new Map();
    const recordBytes = new Map();
    const sources = new Map();
    let bytes = 0;
    let urls = 0;
    let trimmed = false;
    for (const raw of (Array.isArray(value.records) ? value.records : []).slice(0, MAX_ITEMS * 2)) {
      let record = normalizeRecordWithSources(raw, siteKey, sources);
      if (!record) {
        continue;
      }
      const key = recordKey(record);
      const previous = records.get(key);
      if (previous && previous.originalMediaType === 1 && record.originalMediaType !== 1) {
        record = { ...previous, selected: record.selected };
      }
      const size = byteLength(record);
      const addedBytes = size - (previous ? recordBytes.get(key) : 0);
      const addedUrls = record.url.length + record.previewUrl.length -
        (previous ? previous.url.length + previous.previewUrl.length : 0);
      if ((!previous && records.size >= MAX_ITEMS) ||
        bytes + addedBytes > MAX_SITE_BYTES || urls + addedUrls > Core.MAX_BATCH_TOTAL_URL_LENGTH) {
        trimmed = true;
        continue;
      }
      records.set(key, record);
      recordBytes.set(key, size);
      bytes += addedBytes;
      urls += addedUrls;
    }
    return {
      siteKey,
      epoch: Number.isSafeInteger(value.epoch) && value.epoch >= 0 ? value.epoch : 0,
      profileKey: validProfileKey(value.profileKey),
      updatedAt: Number.isFinite(value.updatedAt) ? value.updatedAt : 0,
      records: Array.from(records.values()),
      trimmed
    };
  }

  function hasNormalizedRecordShape(record) {
    return Boolean(record) && typeof record === "object" && typeof record.url === "string" && record.url &&
      typeof record.previewUrl === "string" && typeof record.pageUrl === "string" &&
      typeof record.identityKey === "string" && typeof record.selected === "boolean" &&
      Array.isArray(record.kinds) && Array.isArray(record.instagramCollections);
  }

  // The background replies with, and stores, normalizeSite output. Re-running
  // the full normalization (a stringify and encode per record) on every popup
  // open or storage echo costs tens of milliseconds for a large gallery, so a
  // value that already has that shape for the expected site is used as is.
  function normalizedSite(value, siteKey) {
    if (value && typeof value === "object" && typeof siteKey === "string" && value.siteKey === siteKey &&
      Number.isSafeInteger(value.epoch) && value.epoch >= 0 && typeof value.profileKey === "string" &&
      (!value.profileKey || validProfileKey(value.profileKey) === value.profileKey) &&
      Number.isFinite(value.updatedAt) && typeof value.trimmed === "boolean" &&
      Array.isArray(value.records) && value.records.length <= MAX_ITEMS &&
      value.records.every(hasNormalizedRecordShape)) {
      return value;
    }
    return normalizeSite(value);
  }

  function storageKeyForSite(siteKey) {
    const url = typeof siteKey === "string" ? parsedPageUrl(siteKey) : null;
    return url && url.origin === siteKey ? `${SITE_KEY_PREFIX}${siteKey}` : "";
  }

  function siteKeyFromStorageKey(storageKey) {
    const siteKey = typeof storageKey === "string" && storageKey.startsWith(SITE_KEY_PREFIX)
      ? storageKey.slice(SITE_KEY_PREFIX.length)
      : "";
    return storageKeyForSite(siteKey) ? siteKey : "";
  }

  // The gallery held by a site's own storage record. A missing record, or one
  // that belongs to another site, reads as an empty gallery.
  function storedSite(value, siteKey) {
    return normalizeSite(value && typeof value === "object" && value.siteKey === siteKey
      ? value
      : { siteKey, records: [] });
  }

  // The UTF-8 size of `records` as JSON array items, without the brackets
  // and commas: the sum of each record's byteLength, measured in one pass.
  function recordsByteLength(records) {
    return records.length ? byteLength(records) - 2 - (records.length - 1) : 0;
  }

  // Applies a save or clear to one site's stored gallery. Nothing may be
  // written when the result is stale. A save adds or replaces the records it
  // names and removes the records whose keys it lists in `remove` (smaller
  // size variants the manager replaced). The stored gallery is already
  // normalized and within the limits, so only the records the save names are
  // normalized and measured. `bytes` is byteLength(gallery), for planSave.
  function updateSite(stored, message, now = Date.now()) {
    const siteKey = message.siteKey;
    const current = stored && typeof stored === "object" && stored.siteKey === siteKey
      ? normalizedSite(stored, siteKey)
      : storedSite(null, siteKey);
    if (!current) {
      throw new Error("A saved gallery must belong to an HTTP(S) website.");
    }
    if (message.action !== "clear" && message.epoch !== current.epoch) {
      return { gallery: current, stale: true };
    }
    const clearing = message.action === "clear";
    const fields = {
      siteKey: current.siteKey,
      epoch: clearing ? current.epoch + 1 : current.epoch,
      // A clear starts a new collection for the profile it names; a save only
      // claims a gallery that does not belong to a profile yet.
      profileKey: clearing ? validProfileKey(message.profileKey)
        : galleryProfileKey(current) || validProfileKey(message.profileKey),
      updatedAt: Number.isFinite(now) ? now : 0
    };
    const removed = new Set((clearing || !Array.isArray(message.remove) ? [] : message.remove.slice(0, MAX_ITEMS * 2))
      .map((key) => Ledger.normalizeFingerprint(key)).filter(Boolean));
    const records = new Map();
    const recordBytes = new Map();
    let urls = 0;
    for (const record of clearing ? [] : current.records) {
      const key = recordKey(record);
      if (!removed.has(key) && !records.has(key)) {
        records.set(key, record);
        urls += record.url.length + record.previewUrl.length;
      }
    }
    let bytes = recordsByteLength(Array.from(records.values()));
    let trimmed = false;
    const sources = new Map();
    for (const raw of clearing || !Array.isArray(message.records) ? [] : message.records.slice(0, MAX_ITEMS)) {
      let record = normalizeRecordWithSources(raw, current.siteKey, sources);
      if (!record) {
        continue;
      }
      const key = recordKey(record);
      const previous = records.get(key);
      if (previous && previous.originalMediaType === 1 && record.originalMediaType !== 1) {
        record = { ...previous, selected: record.selected };
      }
      const size = byteLength(record);
      const previousSize = !previous ? 0 : recordBytes.has(key) ? recordBytes.get(key) : byteLength(previous);
      const addedUrls = record.url.length + record.previewUrl.length -
        (previous ? previous.url.length + previous.previewUrl.length : 0);
      if ((!previous && records.size >= MAX_ITEMS) ||
        bytes + size - previousSize > MAX_SITE_BYTES || urls + addedUrls > Core.MAX_BATCH_TOTAL_URL_LENGTH) {
        trimmed = true;
        continue;
      }
      records.set(key, record);
      recordBytes.set(key, size);
      bytes += size - previousSize;
      urls += addedUrls;
    }
    const gallery = { ...fields, records: Array.from(records.values()), trimmed };
    // byteLength(gallery): the gallery with an empty list, then the records
    // and the commas between them inside that list.
    const galleryBytes = byteLength({ ...gallery, records: [] }) + bytes + Math.max(0, records.size - 1);
    return { gallery, stale: false, bytes: galleryBytes };
  }

  function indexEntry(gallery, bytes) {
    return {
      siteKey: gallery.siteKey,
      updatedAt: gallery.updatedAt,
      bytes: Number.isSafeInteger(bytes) && bytes > 0 ? bytes : byteLength(gallery)
    };
  }

  // The stored index as a list of entries, or null when it is missing or
  // damaged and has to be rebuilt from the galleries that exist.
  function normalizeIndex(value) {
    if (!Array.isArray(value) || value.length > MAX_SITES) {
      return null;
    }
    const seen = new Set();
    const entries = [];
    for (const entry of value) {
      if (!entry || typeof entry !== "object" || !storageKeyForSite(entry.siteKey) || seen.has(entry.siteKey) ||
        !Number.isFinite(entry.updatedAt) || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0) {
        return null;
      }
      seen.add(entry.siteKey);
      entries.push({ siteKey: entry.siteKey, updatedAt: entry.updatedAt, bytes: entry.bytes });
    }
    return entries;
  }

  // Applies the limits the way a save always has: `first` (the gallery being
  // saved) stays, then the most recently updated candidates that fit MAX_SITES
  // and MAX_BYTES. `measure` turns a candidate into its index entry and runs
  // only for candidates that can still be kept.
  function keepWithinLimits(first, candidates, measure) {
    const kept = first ? [first] : [];
    const evicted = [];
    let bytes = first ? first.bytes : 0;
    candidates.slice().sort((a, b) => b.updatedAt - a.updatedAt).forEach((candidate, position) => {
      const entry = position < MAX_SITES && kept.length < MAX_SITES ? measure(candidate) : null;
      if (entry && bytes + entry.bytes <= MAX_BYTES) {
        kept.push(entry);
        bytes += entry.bytes;
      } else {
        evicted.push(candidate.siteKey);
      }
    });
    return { index: kept, evicted };
  }

  // The index after `gallery` is saved, and the sites that no longer fit;
  // the caller removes their records from storage. `bytes`, when known, is
  // byteLength(gallery) (updateSite measures it).
  function planSave(index, gallery, bytes) {
    const entry = indexEntry(gallery, bytes);
    return keepWithinLimits(entry,
      (Array.isArray(index) ? index : []).filter((item) => item.siteKey !== entry.siteKey), (item) => item);
  }

  // Index entries for the galleries in `stored`, a map of storage keys to
  // values; keys of other features are ignored. A value under a gallery key
  // that is not that site's gallery cannot be read, so its key is listed as
  // `invalid` for the caller to remove.
  function rebuildIndex(stored) {
    const index = [];
    const invalid = [];
    for (const [storageKey, value] of Object.entries(stored && typeof stored === "object" ? stored : {})) {
      if (!storageKey.startsWith(SITE_KEY_PREFIX)) {
        continue;
      }
      const siteKey = siteKeyFromStorageKey(storageKey);
      if (siteKey && value && typeof value === "object" && value.siteKey === siteKey && Array.isArray(value.records)) {
        index.push({
          siteKey, updatedAt: Number.isFinite(value.updatedAt) ? value.updatedAt : 0, bytes: byteLength(value)
        });
      } else {
        invalid.push(storageKey);
      }
    }
    index.sort((a, b) => b.updatedAt - a.updatedAt);
    return { index, invalid };
  }

  // Compares the index with the storage keys that exist. `index` keeps the
  // entries whose gallery is still stored; `untracked` lists gallery keys the
  // index does not know, for the caller to read and pass to rebuildIndex.
  function reconcileIndex(index, storageKeys) {
    const present = new Set((Array.isArray(storageKeys) ? storageKeys : [])
      .filter((key) => typeof key === "string" && key.startsWith(SITE_KEY_PREFIX)));
    const kept = [];
    for (const entry of Array.isArray(index) ? index : []) {
      if (present.delete(storageKeyForSite(entry.siteKey))) {
        kept.push(entry);
      }
    }
    return { index: kept, untracked: Array.from(present) };
  }

  // Plans the move from the v1 array to per-site records. `stored` maps every
  // gallery key that already exists to its value; a site that already has its
  // own record keeps it, because that record is newer than the array. Returns
  // the values to write in one call (the new site records and a fresh index)
  // and the keys to remove. The caller removes LEGACY_STORAGE_KEY last, so a
  // migration that was interrupted runs again and finds its own work done.
  function planMigration(legacy, stored) {
    const existing = rebuildIndex(stored);
    const known = new Set(existing.index.map((entry) => entry.siteKey));
    const legacySites = new Map();
    for (const raw of Array.isArray(legacy) ? legacy : []) {
      // As when the array was read: a site is its first entry with exactly that key.
      const siteKey = raw && typeof raw === "object" && storageKeyForSite(raw.siteKey) ? raw.siteKey : "";
      if (siteKey && !known.has(siteKey) && !legacySites.has(siteKey)) {
        legacySites.set(siteKey, raw);
      }
    }
    const migrated = new Map();
    const plan = keepWithinLimits(null, [
      ...existing.index,
      ...Array.from(legacySites, ([siteKey, raw]) => ({
        siteKey, updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0
      }))
    ], (candidate) => {
      if (!legacySites.has(candidate.siteKey)) {
        return candidate;
      }
      const site = normalizeSite(legacySites.get(candidate.siteKey));
      migrated.set(candidate.siteKey, site);
      return indexEntry(site);
    });
    const values = { [INDEX_KEY]: plan.index };
    for (const entry of plan.index) {
      if (migrated.has(entry.siteKey)) {
        values[storageKeyForSite(entry.siteKey)] = migrated.get(entry.siteKey);
      }
    }
    return {
      set: values,
      remove: existing.invalid.concat(
        plan.evicted.filter((siteKey) => !legacySites.has(siteKey)).map(storageKeyForSite)
      )
    };
  }

  // This function is serialized into the source tab; keep it self-contained.
  function scrollPage(expectedUrl, allowLoadMore, restart) {
    if (location.href.split("#")[0] !== String(expectedUrl).split("#")[0]) {
      throw new Error("The source page changed. Collected media has been kept.");
    }
    const root = document.scrollingElement || document.documentElement;
    const height = root.scrollHeight;
    const top = root.scrollTop;
    const viewport = root.clientHeight || window.innerHeight || 600;
    root.scrollTo({ top: restart ? 0 : top + Math.max(300, viewport * 0.8), behavior: "instant" });
    const bottom = root.scrollTop + viewport >= height - 4;
    // A "see more" control may be a link; it then has no disabled or form.
    const more = bottom && allowLoadMore && Array.from(/** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll(
      'button, .js_see-more[data-get="photos"][data-type="group"]'
    ))).find((button) =>
      /^(?:load|show|see) more(?: (?:images|photos|videos|media|posts|results))?$/i
        .test(String(button.textContent || "").trim()) &&
      !button.disabled && !button.form && !button.closest("form") &&
      button.getAttribute("aria-disabled") !== "true" && button.getClientRects().length);
    if (more) {
      more.click();
    }
    const fapello = /(^|\.)fapello\.(?:com|su)$/i.test(location.hostname || new URL(location.href).hostname);
    const nextLinks = Array.from(/** @type {NodeListOf<HTMLAnchorElement | HTMLLinkElement>} */ (document.querySelectorAll(fapello ? "a[href*='page-']" :
      "a[rel~='next'],link[rel~='next'],a.next,.pagination a.next,.pager a.next,a[aria-label*='next' i]"
    ))).slice(0, fapello ? 1000 : 30).map((node) => node.href || node.getAttribute("href"));
    return {
      top: root.scrollTop, height,
      bottom, clickedMore: Boolean(more),
      nextLinks
    };
  }

  // Fetch in the source tab to retain its session, including private context.
  async function fetchPage(urlValue, expectedUrl) {
    const source = new URL(location.href);
    const url = new URL(urlValue);
    if (source.href.split("#")[0] !== String(expectedUrl).split("#")[0] ||
      url.origin !== source.origin || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw new Error("Collection can only follow pages on the original website.");
    }
    // The same rules as decodeHtml in shared/tracker.js, which a page function
    // cannot call.
    function decode(page, contentType) {
      const head = new TextDecoder("latin1").decode(page.subarray(0, 4096));
      const named = head.startsWith("\u00ef\u00bb\u00bf") ? null
        : /charset\s*=\s*["']?\s*([^\s"';,]+)/i.exec(contentType || "") ||
          /<meta\b[^>]*charset\s*=\s*["']?\s*(?!utf-16)([^\s"';,/>]+)/i.exec(head);
      try {
        return new TextDecoder(named ? named[1] : "utf-8").decode(page);
      } catch (_error) {
        return new TextDecoder().decode(page);
      }
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    const limit = 4 * 1024 * 1024;
    try {
      const response = await fetch(url.href, {
        credentials: "include", redirect: "error", signal: controller.signal,
        headers: { Accept: "text/html,application/xhtml+xml" }
      });
      if (!response.ok) {
        throw new Error(`The next page returned HTTP ${response.status}.`);
      }
      if (response.url && new URL(response.url).origin !== source.origin) {
        throw new Error("The next page redirected to another website.");
      }
      if (!/(?:text\/html|application\/xhtml\+xml)/i.test(response.headers.get("content-type") || "text/html") ||
        Number(response.headers.get("content-length")) > limit) {
        throw new Error("The next page is not HTML or exceeds the 4 MB limit.");
      }
      if (!response.body || typeof response.body.getReader !== "function") {
        throw new Error("Firefox cannot read the next page within the collection size limit.");
      }
      const reader = response.body.getReader();
      const page = new Uint8Array(limit);
      let bytes = 0;
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) {
          break;
        }
        if (bytes + chunk.value.byteLength > limit) {
          await reader.cancel();
          throw new Error("The next page exceeds the 4 MB limit.");
        }
        page.set(chunk.value, bytes);
        bytes += chunk.value.byteLength;
      }
      return { html: decode(page.subarray(0, bytes), response.headers.get("content-type")), bytes, url: url.href };
    } finally {
      clearTimeout(timeout);
      controller.abort();
    }
  }

  return {
    LEGACY_STORAGE_KEY, SITE_KEY_PREFIX, INDEX_KEY,
    MAX_SITES, MAX_BYTES, MAX_SITE_BYTES, MAX_ITEMS, MAX_PAGES, MAX_FAPELLO_PAGES, MAX_STEPS, MAX_DURATION_MS,
    pageUrl, isFapelloUrl, fapelloProfileUrl, fapelloNextPageUrl,
    profileKeyForUrl, galleryProfileKey, profileChanged,
    youtubeUrl, normalizeRecord, recordKey, normalizeSite, normalizedSite,
    storageKeyForSite, siteKeyFromStorageKey, storedSite, updateSite,
    normalizeIndex, planSave, rebuildIndex, reconcileIndex, planMigration, scrollPage, fetchPage
  };
});
