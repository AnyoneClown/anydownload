(function attachManagerHelpers(globalScope) {
  "use strict";

  // The media manager's helpers that need no page of their own: scan results
  // merged and selected, collector progress read, media identity, launch
  // options and notices. popup.js uses them; the tests load them in Node.

  // Interface text goes through t() and tn(). Text another context produced in
  // English (collector warnings, background replies, validation errors) is
  // translated with localize() where it is shown. Functions injected into a
  // page (collectLiveGalleryFingerprint, readCollectorProgress) use neither.
  const { t, tn, localize } = typeof module === "object" && module && module.exports
    ? require("../shared/i18n.js")
    : globalScope.AnyDownloadI18n;

  // kind "video" reads a video's metadata (duration and frame size) through a
  // detached <video preload="metadata"> and drops its connection afterwards.
  function createDimensionProbeScheduler(options) {
    const settings = Object.assign({
      kind: "image",
      maxConcurrency: 3,
      timeoutMs: 15000,
      createImage: () => new Image(),
      createVideo: () => document.createElement("video"),
      setTimer: (callback, delay) => setTimeout(callback, delay),
      clearTimer: (timerId) => clearTimeout(timerId),
      isPaused: () => false,
      canStart: () => true
    }, options || {});
    const video = settings.kind === "video";
    const records = new Map();
    const queue = [];
    let activeCount = 0;

    function safeResult(result) {
      const safe = {
        width: Number(result && result.width) || 0,
        height: Number(result && result.height) || 0,
        cancelled: Boolean(result && result.cancelled)
      };
      if (video) {
        const duration = Number(result && result.duration);
        safe.duration = Number.isFinite(duration) && duration > 0 && duration <= 1000000 ? duration : 0;
      }
      return safe;
    }

    function cancelRecord(record) {
      if (!record || record.status !== "queued") {
        return false;
      }
      record.status = "cancelled";
      if (records.get(record.url) === record) {
        records.delete(record.url);
      }
      record.resolve(safeResult({ cancelled: true }));
      return true;
    }

    function startRecord(record) {
      record.status = "loading";
      activeCount += 1;
      let probe = null;
      let timerId = null;
      let settled = false;

      function detach() {
        if (probe) {
          probe.onload = null;
          probe.onerror = null;
          probe.onloadedmetadata = null;
        }
      }

      function finish(result) {
        if (settled) {
          return;
        }
        settled = true;
        if (timerId !== null) {
          settings.clearTimer(timerId);
        }
        detach();
        if (video && probe) {
          // Metadata is all a probe needs; stop the rest of the file.
          try {
            probe.removeAttribute("src");
            probe.load();
          } catch (_error) {
            // A detached element without a source holds no connection.
          }
        }
        activeCount = Math.max(0, activeCount - 1);
        record.status = "settled";
        record.result = safeResult(result);
        record.resolve(record.result);
        pump();
      }

      try {
        probe = video ? settings.createVideo() : settings.createImage();
        if (!probe) {
          throw new Error("The media probe could not be created.");
        }
        if (video) {
          probe.preload = "metadata";
          probe.muted = true;
          probe.onloadedmetadata = () => finish({
            width: probe.videoWidth,
            height: probe.videoHeight,
            duration: probe.duration
          });
        } else {
          probe.referrerPolicy = "no-referrer";
          probe.decoding = "async";
          probe.fetchPriority = "low";
          probe.onload = () => finish({
            width: probe.naturalWidth,
            height: probe.naturalHeight
          });
        }
        probe.onerror = () => finish({ width: 0, height: 0 });
        timerId = settings.setTimer(() => {
          if (settled) {
            return;
          }
          detach();
          if (!video) {
            try {
              probe.src = "";
            } catch (_error) {
              // The failure result below still releases the queue slot.
            }
          }
          finish({ width: 0, height: 0 });
        }, settings.timeoutMs);
        probe.src = record.url;
      } catch (_error) {
        finish({ width: 0, height: 0 });
      }
    }

    function pump() {
      let paused = true;
      try {
        paused = Boolean(settings.isPaused());
      } catch (_error) {
        paused = true;
      }
      if (paused) {
        return;
      }

      while (activeCount < settings.maxConcurrency && queue.length) {
        const record = queue.shift();
        if (!record || record.status !== "queued") {
          continue;
        }
        let allowed = false;
        try {
          allowed = Boolean(settings.canStart(record.url, record.context));
        } catch (_error) {
          allowed = false;
        }
        if (!allowed) {
          cancelRecord(record);
          continue;
        }
        startRecord(record);
      }
    }

    function request(url, context) {
      const existing = records.get(url);
      if (existing) {
        return existing.promise;
      }

      let resolveRecord;
      const promise = new Promise((resolve) => {
        resolveRecord = resolve;
      });
      const record = {
        url,
        context,
        status: "queued",
        result: null,
        resolve: resolveRecord,
        promise
      };
      records.set(url, record);
      queue.push(record);
      pump();
      return promise;
    }

    function cancelQueued(predicate) {
      const cancelledUrls = [];
      for (let index = queue.length - 1; index >= 0; index -= 1) {
        const record = queue[index];
        if (record.status !== "queued" || !predicate(record.url, record.context)) {
          continue;
        }
        queue.splice(index, 1);
        if (cancelRecord(record)) {
          cancelledUrls.push(record.url);
        }
      }
      return cancelledUrls;
    }

    function getResult(url) {
      const record = records.get(url);
      return record && record.status === "settled" ? record.result : null;
    }

    function getStatus(url) {
      const record = records.get(url);
      return record ? record.status : "none";
    }

    return {
      request,
      pump,
      cancelQueued,
      getResult,
      getStatus,
      get activeCount() {
        return activeCount;
      },
      get queuedCount() {
        return queue.filter((record) => record.status === "queued").length;
      }
    };
  }

  function sourceTabIdFromUrl(urlValue) {
    try {
      const value = new URL(String(urlValue || "")).searchParams.get("sourceTabId");
      if (!/^\d+$/.test(value || "")) {
        return null;
      }
      const tabId = Number(value);
      return Number.isSafeInteger(tabId) ? tabId : null;
    } catch (_error) {
      return null;
    }
  }

  function launchOptionsFromUrl(urlValue) {
    try {
      const params = new URL(String(urlValue || "")).searchParams;
      return { sidebar: params.get("sidebar") === "1" };
    } catch (_error) {
      return { sidebar: false };
    }
  }

  function collectLiveGalleryFingerprint(options) {
    "use strict";

    const maxElements = Math.max(100, Math.min(5000, Number(options && options.maxElements) || 2500));
    const selector = [
      "img",
      "picture source",
      "svg image",
      "video",
      "video source",
      "input[type='image']",
      "a[data-full]",
      "a[data-original]",
      "a[data-image]",
      "a[download]",
      "a[type^='video/' i]",
      "a[type='application/mp4' i]",
      "a[type='application/ogg' i]",
      "a[type='application/webm' i]",
      "a[type='application/x-matroska' i]",
      "a[href$='.jpg' i]",
      "a[href$='.jpeg' i]",
      "a[href$='.png' i]",
      "a[href$='.webp' i]",
      "a[href$='.avif' i]",
      "a[href$='.gif' i]",
      "a[href$='.heic' i]",
      "a[href$='.heif' i]",
      "a[href$='.jxl' i]",
      "a[href$='.mp4' i]",
      "a[href$='.webm' i]",
      "a[href$='.ogv' i]",
      "a[href$='.ogg' i]",
      "a[href$='.mov' i]",
      "a[href$='.m4v' i]",
      "a[href$='.mkv' i]",
      "[data-src]",
      "[data-srcset]",
      "[data-original]",
      "[data-full]",
      "[style*='url']"
    ].join(",");
    // Only what names media: addresses, and the url(...) parts of an inline
    // style. Classes, sizes and the rest of a style change with every hover,
    // slide or animation and are no reason to rescan.
    const attributes = [
      "src", "currentSrc", "srcset", "href", "type", "download", "poster", "data-src", "data-srcset",
      "data-lazy-src", "data-original", "data-original-src", "data-full", "data-full-src", "data-large",
      "data-zoom-image", "style"
    ];
    const pageUrl = String(document.URL || "").slice(0, 16384);
    const pageRoot = document.documentElement;
    const height = pageRoot ? pageRoot.scrollHeight : 0;
    const width = pageRoot ? pageRoot.scrollWidth : 0;
    const viewport = typeof window === "object" ?
      `${window.innerWidth}:${window.innerHeight}:${window.devicePixelRatio || 1}` : "";
    const cacheKey = "__anyDownloadLiveFingerprintV2";
    let cache = globalThis[cacheKey];
    if (cache && (cache.document !== document || cache.pageRoot !== pageRoot ||
        cache.maxElements !== maxElements)) {
      cache.observer.disconnect();
      clearTimeout(cache.expiryTimer);
      delete globalThis[cacheKey];
      cache = null;
    }
    if (cache && cache.observer.takeRecords().length) cache.dirty = true;
    if (cache && !cache.dirty && cache.pageUrl === pageUrl && cache.height === height &&
        cache.width === width && cache.viewport === viewport) {
      clearTimeout(cache.expiryTimer);
      cache.expiryTimer = setTimeout(() => {
        cache.observer.disconnect();
        if (globalThis[cacheKey] === cache) delete globalThis[cacheKey];
      }, 10000);
      cache.expiryTimer.unref?.();
      return cache.result;
    }
    let hash = 2166136261;
    let count = 0;

    function add(value) {
      const text = String(value == null ? "" : value).slice(0, 4096);
      for (let index = 0; index < text.length; index += 1) {
        hash ^= text.charCodeAt(index);
        hash = Math.imul(hash, 16777619) >>> 0;
      }
      hash ^= 31;
      hash = Math.imul(hash, 16777619) >>> 0;
    }

    add(pageUrl);
    add(document.images ? document.images.length : 0);
    try {
      add(document.querySelectorAll("video").length);
    } catch (_error) {
      add(0);
    }
    add(height);
    add(width);
    add(viewport);

    /** @type {ArrayLike<any>} */
    let nodes = [];
    try {
      nodes = document.querySelectorAll(selector);
    } catch (_error) {
      nodes = [];
    }
    const limit = Math.min(nodes.length, maxElements);
    for (let index = 0; index < limit; index += 1) {
      const node = nodes[index];
      add(node.localName || "");
      for (const attribute of attributes) {
        let value = "";
        try {
          value = attribute === "currentSrc"
            ? node.currentSrc
            : node.getAttribute && node.getAttribute(attribute);
        } catch (_error) {
          value = "";
        }
        if (value && attribute === "style") {
          value = (String(value).match(/url\([^)]*\)/gi) || []).join(" ");
        }
        if (value) {
          add(attribute);
          add(value);
        }
      }
      try {
        const linkedOriginal = node.closest && node.closest("a[href]");
        if (linkedOriginal) {
          add("linked-original");
          add(linkedOriginal.getAttribute("href"));
        }
      } catch (_error) {
        // The direct image attributes still provide a stable fingerprint.
      }
      count += 1;
    }

    const result = {
      fingerprint: `${nodes.length}:${count}:${hash.toString(16).padStart(8, "0")}`,
      pageUrl
    };
    if (typeof MutationObserver === "function" && pageRoot) {
      try {
        if (!cache) {
          cache = { document, pageRoot, maxElements, dirty: false };
          cache.observer = new MutationObserver(() => { cache.dirty = true; });
          cache.observer.observe(document, { subtree: true, childList: true, attributes: true,
            attributeFilter: ["src", "srcset", "sizes", "href", "type", "download", "poster", "data-src", "data-srcset",
              "data-lazy-src", "data-lazy-srcset", "data-original", "data-original-src", "data-full",
              "data-full-src", "data-large", "data-zoom-image", "style", "media"] });
          globalThis[cacheKey] = cache;
        }
        cache.dirty = false;
        cache.pageUrl = pageUrl;
        cache.height = height;
        cache.width = width;
        cache.viewport = viewport;
        cache.result = result;
        clearTimeout(cache.expiryTimer);
        cache.expiryTimer = setTimeout(() => {
          cache.observer.disconnect();
          if (globalThis[cacheKey] === cache) delete globalThis[cacheKey];
        }, 10000);
        cache.expiryTimer.unref?.();
      } catch (_error) {
        cache?.observer?.disconnect();
        if (globalThis[cacheKey] === cache) delete globalThis[cacheKey];
      }
    }
    return result;
  }

  // Runs in the source tab, in the same world as a long collector run (see
  // the progress slot in instagram.js and fapfolder.js), while that run is
  // still working. Returns the records added or changed since the previous
  // read, keys that disappeared, and the record order when it changed.
  // Firefox serializes this function, so it uses nothing from outside it.
  function readCollectorProgress(options) {
    "use strict";

    const key = String(options && options.key || "");
    if (!/^[A-Za-z][A-Za-z0-9]{23,63}$/.test(key)) {
      return { active: false };
    }
    let slot = null;
    try {
      slot = globalThis[key];
    } catch (_error) {
      slot = null;
    }
    const found = slot && slot.found;
    if (!found || typeof found.forEach !== "function") {
      return { active: false };
    }
    if (options.stop === true) {
      slot.stopped = true;
      try {
        if (typeof slot.stop === "function") {
          slot.stop();
        }
      } catch (_error) {
        // The flag alone still ends the run at its next request.
      }
    }
    const maxRecords = Math.max(1, Math.min(2000, Math.floor(Number(options.maxRecords) || 400)));
    if (!(slot.sent instanceof Map)) {
      slot.sent = new Map();
    }
    const sent = slot.sent;
    const changed = [];
    const keys = [];
    found.forEach((record, recordKey) => {
      if (typeof recordKey !== "string") {
        return;
      }
      keys.push(recordKey);
      // Records left out stay unsent and go with the next read.
      if (changed.length >= maxRecords) {
        return;
      }
      let signature = "";
      try {
        signature = JSON.stringify(record);
      } catch (_error) {
        return;
      }
      if (sent.get(recordKey) !== signature) {
        sent.set(recordKey, signature);
        changed.push([recordKey, record]);
      }
    });
    const removed = [];
    if (sent.size > keys.length) {
      const current = new Set(keys);
      for (const recordKey of sent.keys()) {
        if (!current.has(recordKey)) {
          sent.delete(recordKey);
          removed.push(recordKey);
        }
      }
    }
    const result = { active: true, changed, removed };
    const order = keys.join("\n");
    if (slot.sentOrder !== order) {
      slot.sentOrder = order;
      result.order = keys;
    }
    return result;
  }

  function normalizedInstagramCollections(value) {
    const collections = [];
    const seen = new Set();
    for (const raw of Array.isArray(value) ? value : []) {
      if (!raw || typeof raw !== "object") {
        continue;
      }
      const type = ["post", "story", "highlight"].includes(String(raw.type || ""))
        ? String(raw.type)
        : "";
      const id = String(raw.id || "").slice(0, 120);
      if (!type || !id) {
        continue;
      }
      const title = String(raw.title || "").slice(0, 120);
      const owner = String(raw.owner || "").slice(0, 80).toLowerCase();
      const key = `${type}:${id}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      collections.push({ type, id, title, owner });
      if (collections.length >= 32) {
        break;
      }
    }
    return collections;
  }

  function mergeInstagramCollections(left, right) {
    return normalizedInstagramCollections([
      ...normalizedInstagramCollections(left),
      ...normalizedInstagramCollections(right)
    ]);
  }

  function matchesInstagramCollectionFilter(image, filterValue) {
    const filter = String(filterValue || "all");
    if (filter === "all") {
      return true;
    }
    const collections = normalizedInstagramCollections(image && image.instagramCollections);
    if (filter === "posts") {
      return collections.some((collection) => collection.type === "post");
    }
    if (filter === "story") {
      return collections.some((collection) => collection.type === "story");
    }
    if (filter === "highlights") {
      return collections.some((collection) => collection.type === "highlight");
    }
    if (filter.startsWith("highlight:")) {
      const highlightId = filter.slice("highlight:".length);
      return Boolean(highlightId) && collections.some((collection) =>
        collection.type === "highlight" && collection.id === highlightId
      );
    }
    return false;
  }

  function canRetainSameInstagramRoute(currentScopeKey, nextScopeKey, isLoading) {
    const current = String(currentScopeKey || "");
    const next = String(nextScopeKey || "");
    return !isLoading && Boolean(current) && current === next &&
      current.startsWith("instagram:");
  }

  const VOLATILE_MEDIA_QUERY_PARAM = new RegExp([
    "^(?:",
    "x-amz-(?:algorithm|credential|date|expires|security-token|signature|signedheaders)|",
    "x-goog-(?:algorithm|credential|date|expires|signature|signedheaders)|",
    "expires?|expiry|exp|signature|sig|policy|key-pair-id|",
    "auth(?:entication)?|access[_-]?token|session[_-]?token|token|",
    "utm_[a-z0-9_]+|fbclid|gclid|dclid|_?cb|cache(?:buster)?|timestamp",
    ")$"
  ].join(""), "i");
  const mediaIdentityCache = new WeakMap();

  function normalizedMediaIdentity(value) {
    return String(value == null ? "" : value)
      .trim()
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .slice(0, 300);
  }

  function mediaIdentityKey(image) {
    const cacheable = Boolean(image) && (typeof image === "object" || typeof image === "function");
    const cached = cacheable ? mediaIdentityCache.get(image) : null;
    // The same identity and address as last time: nothing to normalize.
    if (cached && cached.rawIdentity === image.identityKey && cached.rawUrl === image.url) {
      return cached.key;
    }
    const explicit = normalizedMediaIdentity(image && image.identityKey);
    if (explicit) {
      if (cached && cached.identityKey === explicit) {
        return cached.key;
      }
      const key = `identity:${explicit}`;
      if (cacheable) {
        mediaIdentityCache.set(image, {
          identityKey: explicit, url: "", key, rawIdentity: image.identityKey, rawUrl: image.url
        });
      }
      return key;
    }

    const value = String(image && image.url || "");
    if (cached && !cached.identityKey && cached.url === value) {
      return cached.key;
    }

    let key;
    if (!value || /^data:/i.test(value)) {
      key = `url:${value}`;
    } else {
      try {
        const parsed = new URL(value);
        const stableParameters = [];
        for (const [name, parameterValue] of parsed.searchParams) {
          // Signed CDN URLs often rotate these credentials while continuing to
          // address the same media path. Keep all transform/content parameters
          // intact so distinct responsive or cropped assets stay separate.
          if (VOLATILE_MEDIA_QUERY_PARAM.test(name)) {
            continue;
          }
          stableParameters.push([name, parameterValue]);
        }
        stableParameters.sort(([leftName, leftValue], [rightName, rightValue]) =>
          leftName.localeCompare(rightName) || leftValue.localeCompare(rightValue)
        );
        parsed.search = "";
        for (const [name, parameterValue] of stableParameters) {
          parsed.searchParams.append(name, parameterValue);
        }
        parsed.hash = "";
        key = `url:${parsed.href}`;
      } catch (_error) {
        key = `url:${value}`;
      }
    }
    if (cacheable) {
      mediaIdentityCache.set(image, { identityKey: "", url: value, key, rawIdentity: image.identityKey, rawUrl: image.url });
    }
    return key;
  }

  function sameMediaValue(left, right) {
    if (left === right) {
      return true;
    }
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((item, index) => {
      const other = right[index];
      return item === other || (item && other && typeof item === "object" && typeof other === "object" &&
        Object.keys(item).length === Object.keys(other).length &&
        Object.keys(item).every((key) => item[key] === other[key]));
    });
  }

  // A rescan finds most media unchanged. Keeping the existing object then
  // keeps what is cached for it: its card, saved form and download status.
  function mergeMediaRecord(existing, incoming) {
    if (!existing) {
      return incoming;
    }
    if (!incoming || incoming === existing) {
      return existing;
    }
    const merged = mergedMediaRecord(existing, incoming);
    for (const key of Object.keys(merged)) {
      if (!sameMediaValue(merged[key], existing[key])) {
        return merged;
      }
    }
    return existing;
  }

  function mergedMediaRecord(existing, incoming) {
    const photo = incoming.originalMediaType === 1 ? incoming : existing.originalMediaType === 1 ? existing : null;
    return Object.assign({}, existing, incoming, photo, photo ? {
      mimeType: photo.mimeType || "", filename: photo.filename || "", duration: 0
    } : null, {
      identityKey: normalizedMediaIdentity(incoming.identityKey) ||
        normalizedMediaIdentity(existing.identityKey),
      previewUrl: photo ? photo.previewUrl || "" : incoming.previewUrl || existing.previewUrl || "",
      alt: incoming.alt || existing.alt || "",
      width: photo ? Number(photo.width) || 0 : Math.max(Number(existing.width) || 0, Number(incoming.width) || 0),
      height: photo ? Number(photo.height) || 0 : Math.max(Number(existing.height) || 0, Number(incoming.height) || 0),
      duration: photo ? 0 : Math.max(Number(existing.duration) || 0, Number(incoming.duration) || 0),
      instagramCollections: mergeInstagramCollections(
        existing.instagramCollections,
        incoming.instagramCollections
      )
    });
  }

  // The length of the addresses a list of media holds, measured once per list.
  const mediaUrlLengths = new WeakMap();
  function mediaUrlLength(images) {
    if (!mediaUrlLengths.has(images)) {
      mediaUrlLengths.set(images, images.reduce((total, image) =>
        total + image.url.length + String(image.previewUrl || "").length, 0));
    }
    return mediaUrlLengths.get(images);
  }

  function accumulateLiveImages(previousImages, scannedImages, options) {
    const settings = Object.assign({
      maxImages: 5000, maxPayloadLength: 2000000, preferExisting: false
    }, options || {});
    const byIdentity = new Map();
    const previousKeys = new Set();
    for (const image of previousImages || []) {
      if (image && typeof image.url === "string" && image.url) {
        const key = mediaIdentityKey(image);
        previousKeys.add(key);
        byIdentity.set(key, mergeMediaRecord(byIdentity.get(key), image));
      }
    }
    for (const image of scannedImages || []) {
      if (image && typeof image.url === "string" && image.url) {
        const key = mediaIdentityKey(image);
        const current = byIdentity.get(key);
        if (!settings.preferExisting || !current || !previousKeys.has(key)) {
          byIdentity.set(key, mergeMediaRecord(current, image));
          continue;
        }
        // An unchanged record stays the same object, so its caches stay too.
        const instagramCollections = mergeInstagramCollections(current.instagramCollections, image.instagramCollections);
        if (!sameMediaValue(instagramCollections, current.instagramCollections)) {
          byIdentity.set(key, Object.assign({}, current, { instagramCollections }));
        }
      }
    }

    const images = [];
    let payloadLength = 0;
    for (const image of byIdentity.values()) {
      const imageLength = image.url.length + String(image.previewUrl || "").length;
      if (
        images.length >= settings.maxImages ||
        payloadLength + imageLength > settings.maxPayloadLength
      ) {
        continue;
      }
      images.push(image);
      payloadLength += imageLength;
    }
    return { images, trimmed: images.length < byIdentity.size };
  }

  function reconcileScanSelection(nextImages, previousImages, previousSelected, preserve, isEligible) {
    const previousByIdentity = new Map();
    for (const image of previousImages || []) {
      if (image && typeof image.url === "string" && image.url) {
        previousByIdentity.set(mediaIdentityKey(image), image);
      }
    }
    const selectedBefore = previousSelected instanceof Set
      ? previousSelected
      : new Set(previousSelected || []);
    const eligible = typeof isEligible === "function" ? isEligible : () => true;
    const selected = new Set();
    for (const image of nextImages || []) {
      if (!image || typeof image.url !== "string" || !eligible(image)) {
        continue;
      }
      // Nothing is selected for the person: only media they selected before
      // stays selected when a refresh finds it again.
      const previous = previousByIdentity.get(mediaIdentityKey(image));
      if (preserve && previous && selectedBefore.has(previous.url)) {
        selected.add(image.url);
      }
    }
    return selected;
  }

  function hostPermissionPatternsForImages(images) {
    const patterns = new Set();
    for (const image of images || []) {
      const value = typeof image === "string" ? image : image && image.url;
      try {
        const url = new URL(String(value || ""));
        if (url.protocol === "http:" || url.protocol === "https:") {
          // Firefox match patterns do not include ports. A host grant covers
          // that hostname on every port for the requested scheme.
          patterns.add(`${url.protocol}//${url.hostname}/*`);
        }
      } catch (_error) {
        // Invalid and embedded URLs do not create host-permission requests.
      }
    }
    return Array.from(patterns).sort();
  }

  function downloadBatchNotice(result) {
    const queuedValue = Number(result && result.queued);
    if (!Number.isFinite(queuedValue)) {
      return null;
    }
    const queued = Math.max(0, Math.floor(queuedValue));
    const failed = Math.max(0, Math.floor(Number(result && result.failed) || 0));
    const total = Math.max(queued + failed, Math.floor(Number(result && result.total) || 0));
    const firstError = result && Array.isArray(result.errors) && result.errors[0] &&
      typeof result.errors[0].error === "string"
      ? result.errors[0].error
      : "";
    if (failed > 0) {
      const counts = {
        queued: queued.toLocaleString(),
        total: total.toLocaleString(),
        failed: failed.toLocaleString()
      };
      return {
        type: "error",
        message: firstError
          ? t("Added {queued} of {total} downloads to the queue. {failed} could not be queued. First problem: {problem}",
            { ...counts, problem: localize(firstError) })
          : t("Added {queued} of {total} downloads to the queue. {failed} could not be queued.", counts)
      };
    }
    return {
      type: "success",
      message: tn(queued,
        "Added {count} download to the queue. Open Downloads to monitor progress.",
        "Added {count} downloads to the queue. Open Downloads to monitor progress.",
        { count: queued.toLocaleString() })
    };
  }

  function renderFilenameBatch(images, filenameForImage) {
    if (typeof filenameForImage !== "function") {
      throw new TypeError("filenameForImage must be a function.");
    }
    const templates = typeof module === "object" && module && module.exports
      ? require("../shared/templates.js")
      : globalScope.ImageDownloaderTemplates;
    const usedNames = templates.createUsedNames();
    return (Array.isArray(images) ? images : []).map((image, index) => ({
      url: image && typeof image.url === "string" ? image.url : "",
      filename: filenameForImage(image, index, usedNames),
      mediaType: image && image.mediaType === "video" ? "video" : "image",
      identityKey: normalizedMediaIdentity(image && image.identityKey)
    }));
  }

  const api = Object.freeze({
    accumulateLiveImages,
    canRetainSameInstagramRoute,
    collectLiveGalleryFingerprint,
    createDimensionProbeScheduler,
    downloadBatchNotice,
    hostPermissionPatternsForImages,
    launchOptionsFromUrl,
    matchesInstagramCollectionFilter,
    mediaIdentityKey,
    mediaUrlLength,
    mergeInstagramCollections,
    mergeMediaRecord,
    normalizedInstagramCollections,
    normalizedMediaIdentity,
    readCollectorProgress,
    reconcileScanSelection,
    renderFilenameBatch,
    sourceTabIdFromUrl
  });
  globalScope.AnyDownloadManagerHelpers = api;
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
