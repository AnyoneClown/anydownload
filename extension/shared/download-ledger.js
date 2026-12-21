(function attachAnyDownloadLedger(root, factory) {
  "use strict";

  const api = factory();
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
    return;
  }
  root.AnyDownloadLedger = api;
})(typeof globalThis === "object" ? globalThis : this, function createAnyDownloadLedger() {
  "use strict";

  const SCHEMA_VERSION = 1;
  const STORAGE_KEY = "downloadLedger:v1";
  // One creator or album can hold thousands of files (a gallery keeps up to
  // 5,000), so a site's share leaves room for several of them. Cloud sync has
  // smaller limits of its own.
  const MAX_ENTRIES = 20000;
  const MAX_ENTRIES_PER_SITE = 10000;
  const MAX_FILENAME_LENGTH = 180;
  const VOLATILE_QUERY_PARAM = /^(?:x-amz-(?:algorithm|credential|date|expires|security-token|signature|signedheaders)|x-goog-(?:algorithm|credential|date|expires|signature|signedheaders)|expires?|expiry|exp|signature|sig|policy|key-pair-id|auth(?:entication)?|access[_-]?token|session[_-]?token|token|utm_[a-z0-9_]+|fbclid|gclid|dclid|_?cb|cache(?:buster)?|timestamp)$/i;

  function safeText(value, maximum) {
    return typeof value === "string"
      ? value.trim().replace(/[\u0000-\u001f\u007f]/g, "").slice(0, maximum || 500)
      : "";
  }

  function safeProperty(value, key) {
    try {
      return value && typeof value === "object" ? value[key] : undefined;
    } catch (_error) {
      return undefined;
    }
  }

  function boundedTime(value, fallback) {
    const number = Number(value);
    if (Number.isFinite(number) && number >= 0) {
      return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(number));
    }
    return Number(fallback) || 0;
  }

  function siteKeyForUrl(value) {
    try {
      const parsed = new URL(safeText(value, 16384));
      return ["http:", "https:"].includes(parsed.protocol) && parsed.hostname
        ? parsed.origin.slice(0, 300)
        : "";
    } catch (_error) {
      return "";
    }
  }

  function normalizeFingerprint(value) {
    const fingerprint = safeText(value, 40).toLowerCase();
    return /^[a-f0-9]{16}$/.test(fingerprint) ? fingerprint : "";
  }

  function shortHash(value) {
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

  function stableMediaValue(item) {
    const identityKey = safeText(safeProperty(item, "identityKey"), 300);
    if (identityKey) {
      return `identity:${identityKey}`;
    }
    const rawUrl = safeText(safeProperty(item, "url"), 500000);
    if (!rawUrl) {
      return "";
    }
    if (/^data:(?:image|video)\//i.test(rawUrl)) {
      return `data:${rawUrl.length}:${shortHash(rawUrl)}`;
    }
    try {
      const parsed = new URL(rawUrl);
      if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname) {
        return "";
      }
      const stableParameters = [];
      for (const [name, value] of parsed.searchParams) {
        if (!VOLATILE_QUERY_PARAM.test(name)) {
          stableParameters.push([name, value]);
        }
      }
      stableParameters.sort(([leftName, leftValue], [rightName, rightValue]) =>
        leftName.localeCompare(rightName) || leftValue.localeCompare(rightValue)
      );
      parsed.search = "";
      for (const [name, value] of stableParameters) {
        parsed.searchParams.append(name, value);
      }
      parsed.hash = "";
      return `url:${parsed.href}`;
    } catch (_error) {
      return "";
    }
  }

  function mediaFingerprint(item) {
    const stable = stableMediaValue(item);
    return stable ? shortHash(stable) : "";
  }

  // `siteKeys` remembers the addresses already parsed: thousands of entries
  // name the same few sites.
  function normalizeEntry(value, fallbackTime, siteKeys) {
    const rawSite = safeProperty(value, "siteKey");
    let siteKey = siteKeys && siteKeys.get(rawSite);
    if (siteKey === undefined) {
      siteKey = siteKeyForUrl(rawSite);
      if (siteKeys) {
        siteKeys.set(rawSite, siteKey);
      }
    }
    const fingerprint = normalizeFingerprint(safeProperty(value, "fingerprint"));
    if (!siteKey || !fingerprint) {
      return null;
    }
    const mediaType = safeText(safeProperty(value, "mediaType"), 20).toLowerCase() === "video"
      ? "video"
      : "image";
    return {
      siteKey,
      fingerprint,
      completedAt: boundedTime(safeProperty(value, "completedAt"), fallbackTime),
      filename: safeText(safeProperty(value, "filename"), MAX_FILENAME_LENGTH),
      mediaType
    };
  }

  // States returned by hydrate are already normalized, deduplicated and
  // sorted; recognizing them skips normalizing every entry again.
  const hydratedStates = new WeakSet();

  function hydratedState(entries) {
    const state = { schemaVersion: SCHEMA_VERSION, entries };
    hydratedStates.add(state);
    return state;
  }

  function emptyState() {
    return hydratedState([]);
  }

  // A short random name each write of the ledger carries, so the writer can
  // tell the storage change of its own write from another context's.
  function revisionOf(value) {
    const revision = safeProperty(value, "revision");
    return typeof revision === "string" && /^[A-Za-z0-9]{1,32}$/.test(revision) ? revision : "";
  }

  // Newest first. Files completed in the same millisecond keep one fixed
  // order, so what a limit cuts off never depends on the order of the input.
  function newestFirst(left, right) {
    return right.completedAt - left.completedAt ||
      (left.siteKey < right.siteKey ? -1 : left.siteKey > right.siteKey ? 1 : 0) ||
      (left.fingerprint < right.fingerprint ? -1 : left.fingerprint > right.fingerprint ? 1 : 0);
  }

  // The newest valid entries, each file once, within the two limits.
  function newestEntries(rawEntries, limits) {
    const siteKeys = new Map();
    return newestNormalized((Array.isArray(rawEntries) ? rawEntries : [])
      .map((entry) => normalizeEntry(entry, 0, siteKeys))
      .filter(Boolean), limits);
  }

  function newestNormalized(normalized, limits) {
    const perSite = limits && limits.perSite || MAX_ENTRIES_PER_SITE;
    const total = limits && limits.total || MAX_ENTRIES;
    const siteCounts = new Map();
    const unique = new Set();
    const entries = [];
    for (const entry of normalized.sort(newestFirst)) {
      if (entries.length >= total) {
        break;
      }
      const key = `${entry.siteKey}\n${entry.fingerprint}`;
      const siteCount = siteCounts.get(entry.siteKey) || 0;
      if (unique.has(key) || siteCount >= perSite) {
        continue;
      }
      unique.add(key);
      siteCounts.set(entry.siteKey, siteCount + 1);
      entries.push(entry);
    }
    return entries;
  }

  function hydrate(value) {
    if (!value || typeof value !== "object") {
      return emptyState();
    }
    if (hydratedStates.has(value)) {
      return value;
    }
    const version = Number(safeProperty(value, "schemaVersion"));
    if (Number.isFinite(version) && version > SCHEMA_VERSION) {
      return emptyState();
    }
    return hydratedState(newestEntries(safeProperty(value, "entries")));
  }

  function recordCompletions(inputState, additions, options) {
    const now = boundedTime(options && options.now, Date.now());
    const current = hydrate(inputState);
    const incoming = [];
    for (const value of Array.isArray(additions) ? additions : []) {
      const entry = normalizeEntry(value, now);
      if (entry) {
        incoming.push(entry);
      }
    }
    return hydratedState(newestNormalized([...incoming, ...current.entries]));
  }

  return Object.freeze({
    SCHEMA_VERSION,
    STORAGE_KEY,
    MAX_ENTRIES,
    MAX_ENTRIES_PER_SITE,
    emptyState,
    hydrate,
    newestEntries,
    revisionOf,
    recordCompletions,
    mediaFingerprint,
    stableMediaValue,
    siteKeyForUrl,
    normalizeFingerprint
  });
});
