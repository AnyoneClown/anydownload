(function attachAnyDownloadStreamCatcher(root) {
  "use strict";

  // Network detection for streaming video. A page's own Resource Timing buffer
  // holds 250 entries and misses requests made by workers, so on a busy video
  // site the HLS or DASH manifest is often not visible to the page scan.
  //
  // When the user turns network detection on, the background page watches
  // responses whose address names a manifest (.m3u8 or .mpd) and remembers, per
  // tab, where they came from. Nothing else is recorded: no headers, no bodies,
  // and no request that is not a manifest ever reaches the extension.
  //
  // Firefox only reports a request to an extension that may access both the
  // requested address and the page that asked for it. A stream is usually
  // served from another site than the page, so this needs access to all
  // websites in addition to the promptless webRequest permission. Both are
  // optional and are only requested by the user's own click.
  //
  // What is caught lives in session storage: it is never written to disk and
  // is gone when Firefox closes.

  const Streams = root.AnyDownloadStreams || (
    typeof module === "object" && module.exports ? require("./streams.js") : null
  );

  const STORAGE_KEY = "streamCatches:v1";
  const PRIME_ALARM = "anydownload-stream-catcher";
  const PRIME_DELAY_MS = 40 * 1000;
  const SYNC_MESSAGE = "STREAM_CATCHER_SYNC";
  const FLUSH_MESSAGE = "STREAM_CATCHER_FLUSH";
  const URL_FILTERS = Object.freeze(["*://*/*.m3u8*", "*://*/*.mpd*"]);
  const REQUEST_TYPES = Object.freeze(["xmlhttprequest", "media", "other"]);
  const PERMISSIONS = Object.freeze({
    permissions: Object.freeze(["webRequest"]),
    origins: Object.freeze(["<all_urls>"])
  });
  const MAX_TABS = 40;
  const MAX_PER_TAB = Streams.LIMITS.MAX_CANDIDATES;
  const MAX_URL_LENGTH = 4096;
  // Clocks of the page and of the network stack are rounded differently.
  const SAME_DOCUMENT_SLACK_MS = 1000;
  // A live playlist is requested again every few seconds. Such a refresh only
  // moves a known manifest's time (or its signed address), so the background
  // writes it at most this often instead of rewriting the session store, and
  // telling every open page, on each request. A reader asks for what is not
  // written yet before it reads.
  const REFRESH_WRITE_MS = 30 * 1000;

  function permissionRequest() {
    return { permissions: Array.from(PERMISSIONS.permissions), origins: Array.from(PERMISSIONS.origins) };
  }

  function emptyStore() {
    return { tabs: {} };
  }

  // Signed addresses change with every request, so a manifest is identified
  // by its address without the signature; the newest full address is the one
  // kept.
  function entryKey(url) {
    return Streams.manifestAddress(url);
  }

  function normalizeEntry(value) {
    if (!value || typeof value !== "object") {
      return null;
    }
    let url;
    try {
      url = Streams.resolveHttpUrl(String(value.url || ""));
    } catch (_error) {
      return null;
    }
    if (url.length > MAX_URL_LENGTH || (value.kind !== "hls" && value.kind !== "dash")) {
      return null;
    }
    const at = Number(value.at);
    const firstAt = Number(value.firstAt);
    if (!Number.isFinite(at) || at <= 0) {
      return null;
    }
    return { url, kind: value.kind, at, firstAt: Number.isFinite(firstAt) && firstAt > 0 ? Math.min(firstAt, at) : at };
  }

  function normalizeStore(value) {
    const store = emptyStore();
    const tabs = value && typeof value === "object" && value.tabs && typeof value.tabs === "object" ? value.tabs : {};
    for (const [tabId, tab] of Object.entries(tabs)) {
      if (!/^\d{1,12}$/.test(tabId) || !tab || typeof tab !== "object") {
        continue;
      }
      const seen = new Set();
      const entries = [];
      for (const candidate of Array.isArray(tab.entries) ? tab.entries : []) {
        const entry = normalizeEntry(candidate);
        const key = entry ? entryKey(entry.url) : "";
        if (!entry || seen.has(key)) {
          continue;
        }
        seen.add(key);
        entries.push(entry);
        if (entries.length >= MAX_PER_TAB) {
          break;
        }
      }
      if (entries.length) {
        store.tabs[tabId] = {
          incognito: tab.incognito === true,
          updatedAt: entries.reduce((latest, entry) => Math.max(latest, entry.at), 0),
          entries
        };
      }
    }
    pruneTabs(store);
    return store;
  }

  function pruneTabs(store) {
    const ids = Object.keys(store.tabs);
    if (ids.length <= MAX_TABS) {
      return;
    }
    ids.sort((left, right) => store.tabs[left].updatedAt - store.tabs[right].updatedAt);
    for (const id of ids.slice(0, ids.length - MAX_TABS)) {
      delete store.tabs[id];
    }
  }

  function headerValue(headers, name) {
    for (const header of Array.isArray(headers) ? headers : []) {
      if (header && String(header.name || "").toLowerCase() === name) {
        return String(header.value || "");
      }
    }
    return "";
  }

  function fromExtensionPage(details) {
    return [details.originUrl, details.documentUrl].some((value) =>
      typeof value === "string" && /^moz-extension:/i.test(value));
  }

  // Adds one observed response to the store. Returns true when it changed.
  function record(store, details, now) {
    return Boolean(recordChange(store, details, now));
  }

  // Like record(), but says what changed: "added" for a new manifest (or a
  // changed kind or window), "refreshed" when only the time or the signed
  // address of a known one moved, "" for nothing.
  function recordChange(store, details, now) {
    if (!details || typeof details !== "object" || !Number.isInteger(details.tabId) || details.tabId < 0) {
      return "";
    }
    // The Streaming video page reads playlists itself; those are not finds.
    if (fromExtensionPage(details)) {
      return "";
    }
    const status = Number(details.statusCode);
    if (Number.isFinite(status) && status !== 0 && (status < 200 || status > 299)) {
      return "";
    }
    let url;
    try {
      const parsed = new URL(Streams.resolveHttpUrl(String(details.url || "")));
      parsed.hash = "";
      url = parsed.href;
    } catch (_error) {
      return "";
    }
    if (url.length > MAX_URL_LENGTH) {
      return "";
    }
    const kind = Streams.manifestKind(url, headerValue(details.responseHeaders, "content-type"));
    if (!kind) {
      return "";
    }
    const stamp = Number(details.timeStamp);
    const at = Number.isFinite(stamp) && stamp > 0 ? stamp : Number.isFinite(now) ? now : Date.now();
    const tabId = String(details.tabId);
    const tab = store.tabs[tabId] || { incognito: details.incognito === true, updatedAt: 0, entries: [] };
    const key = entryKey(url);
    const existing = tab.entries.find((entry) => entryKey(entry.url) === key);
    if (existing && existing.kind === kind && tab.incognito === (details.incognito === true)) {
      if (existing.url === url && at <= existing.at) {
        return "";
      }
      existing.url = url;
      existing.at = Math.max(existing.at, at);
      tab.updatedAt = Math.max(tab.updatedAt, at);
      return "refreshed";
    }
    tab.incognito = details.incognito === true;
    if (existing) {
      existing.url = url;
      existing.kind = kind;
      existing.at = Math.max(existing.at, at);
    } else {
      if (tab.entries.length >= MAX_PER_TAB) {
        // Keep the newest: an old entry belongs to something played earlier.
        // A playlist that is requested with another query every time makes
        // room among its own entries.
        const file = url.split("?")[0];
        const own = tab.entries.filter((entry) => entry.url.split("?")[0] === file);
        const oldest = (own.length ? own : tab.entries).reduce((left, right) => (right.at < left.at ? right : left));
        tab.entries.splice(tab.entries.indexOf(oldest), 1);
      }
      tab.entries.push({ url, kind, at, firstAt: at });
    }
    tab.updatedAt = Math.max(tab.updatedAt, at);
    store.tabs[tabId] = tab;
    pruneTabs(store);
    return "added";
  }

  // The manifests caught for one tab, in the order they were first requested
  // (a master playlist comes before the playlists it names). `since` is the
  // time the tab's current document started: older requests belong to a page
  // the tab has left.
  function candidatesFor(store, tabId, options) {
    const tab = store && store.tabs && store.tabs[String(tabId)];
    if (!tab) {
      return [];
    }
    const settings = options || {};
    const since = Number(settings.since);
    const privateTab = typeof settings.incognito === "boolean" ? settings.incognito : null;
    if (privateTab !== null && tab.incognito !== privateTab) {
      return [];
    }
    return tab.entries
      .filter((entry) => !(Number.isFinite(since) && since > 0) || entry.at >= since - SAME_DOCUMENT_SLACK_MS)
      .sort((left, right) => left.firstAt - right.firstAt)
      .map((entry) => ({ url: entry.url, kind: entry.kind }));
  }

  async function readStore(browserObject) {
    try {
      const stored = await browserObject.storage.session.get(STORAGE_KEY);
      return normalizeStore(stored && stored[STORAGE_KEY]);
    } catch (_error) {
      return emptyStore();
    }
  }

  // The catcher attached to this page, when this page is the background.
  let attachedHere = null;

  async function caughtForTab(browserObject, tabId, options) {
    if (!Number.isInteger(tabId) || tabId < 0 || !browserObject || !browserObject.storage || !browserObject.storage.session) {
      return [];
    }
    const store = await readStore(browserObject);
    if (!store.tabs[String(tabId)]) {
      return [];
    }
    // The background may hold refreshes it has not written yet.
    if (attachedHere && attachedHere.session === browserObject.storage.session) {
      await attachedHere.flush();
    } else if (browserObject.runtime && typeof browserObject.runtime.sendMessage === "function") {
      try {
        await browserObject.runtime.sendMessage({ type: FLUSH_MESSAGE });
      } catch (_error) {
        return candidatesFor(store, tabId, options);
      }
    } else {
      return candidatesFor(store, tabId, options);
    }
    return candidatesFor(await readStore(browserObject), tabId, options);
  }

  // True when the user has granted what network detection needs.
  async function isEnabled(browserObject) {
    try {
      return Boolean(await browserObject.permissions.contains(permissionRequest()));
    } catch (_error) {
      return false;
    }
  }

  // Wires the catcher into a background page.
  //
  // Firefox wakes a suspended background page for a manifest only if the
  // listener was added while the page was starting. Right after the user has
  // granted access the listener is added late, so an alarm keeps checking
  // until the background has been restarted once; from then on Firefox wakes
  // it by itself.
  function attachToBackground(browserObject) {
    let store = null;
    let writes = Promise.resolve();
    let listening = false;
    let addedLate = false;
    let unwritten = false;
    let writtenAt = 0;
    let writeTimer = null;

    function write() {
      unwritten = false;
      writtenAt = Date.now();
      if (writeTimer !== null) {
        clearTimeout(writeTimer);
        writeTimer = null;
      }
      return browserObject.storage.session.set({ [STORAGE_KEY]: store });
    }

    function onResponse(details) {
      writes = writes.then(async () => {
        if (!store) {
          store = await readStore(browserObject);
        }
        const change = recordChange(store, details, Date.now());
        if (!change) {
          return;
        }
        if (change === "refreshed" && Date.now() - writtenAt < REFRESH_WRITE_MS) {
          unwritten = true;
          if (writeTimer === null) {
            writeTimer = setTimeout(() => {
              writeTimer = null;
              flush();
            }, REFRESH_WRITE_MS);
          }
          return;
        }
        await write();
      }).catch(() => undefined);
      return writes;
    }

    function flush() {
      writes = writes.then(() => (unwritten && store ? write() : undefined)).catch(() => undefined);
      return writes;
    }

    // The last private window closed: its tabs' streams go.
    function forgetPrivateTabs() {
      writes = writes.then(async () => {
        if (!store) {
          store = await readStore(browserObject);
        }
        const before = Object.keys(store.tabs).length;
        for (const [tabId, tab] of Object.entries(store.tabs)) {
          if (tab.incognito) delete store.tabs[tabId];
        }
        if (Object.keys(store.tabs).length !== before) await write();
      }).catch(() => undefined);
      return writes;
    }

    function listen() {
      const event = browserObject.webRequest && browserObject.webRequest.onResponseStarted;
      if (listening || !event || typeof event.addListener !== "function") {
        return false;
      }
      try {
        event.addListener(onResponse, { urls: Array.from(URL_FILTERS), types: Array.from(REQUEST_TYPES) }, ["responseHeaders"]);
      } catch (_error) {
        return false;
      }
      listening = true;
      return true;
    }

    function schedulePrime() {
      if (browserObject.alarms && typeof browserObject.alarms.create === "function") {
        browserObject.alarms.create(PRIME_ALARM, { when: Date.now() + PRIME_DELAY_MS });
      }
    }

    function sync() {
      if (listen()) {
        addedLate = true;
        schedulePrime();
      }
      return listening;
    }

    function forget() {
      store = emptyStore();
      unwritten = false;
      if (writeTimer !== null) {
        clearTimeout(writeTimer);
        writeTimer = null;
      }
      writes = writes.then(() => browserObject.storage.session.remove(STORAGE_KEY)).catch(() => undefined);
      return writes;
    }

    // While the page is starting: the listener Firefox keeps.
    listen();

    const permissions = browserObject.permissions;
    if (permissions && permissions.onAdded && typeof permissions.onAdded.addListener === "function") {
      permissions.onAdded.addListener(() => {
        sync();
      });
    }
    if (permissions && permissions.onRemoved && typeof permissions.onRemoved.addListener === "function") {
      permissions.onRemoved.addListener(() => isEnabled(browserObject).then((enabled) => {
        if (enabled) {
          return undefined;
        }
        listening = false;
        addedLate = false;
        return forget();
      }));
    }
    if (browserObject.alarms && browserObject.alarms.onAlarm && typeof browserObject.alarms.onAlarm.addListener === "function") {
      browserObject.alarms.onAlarm.addListener((alarm) => {
        // Still the page that added the listener late: look again later.
        if (alarm && alarm.name === PRIME_ALARM && addedLate && listening) {
          schedulePrime();
        }
      });
    }
    const runtime = browserObject.runtime;
    if (runtime && runtime.onMessage && typeof runtime.onMessage.addListener === "function") {
      runtime.onMessage.addListener((message) => {
        if (message && message.type === FLUSH_MESSAGE) {
          return flush().then(() => ({ ok: true }));
        }
        if (!message || message.type !== SYNC_MESSAGE) {
          return undefined;
        }
        return Promise.resolve({ ok: true, listening: sync() });
      });
    }
    attachedHere = { session: browserObject.storage && browserObject.storage.session, flush, forgetPrivateTabs };
    return {
      onResponse,
      flush,
      forgetPrivateTabs,
      sync,
      get listening() {
        return listening;
      },
      settled: () => writes
    };
  }

  // Streams caught in private tabs, forgotten in the background page that
  // caught them; elsewhere there is nothing to forget.
  function forgetPrivateTabs() {
    return attachedHere ? attachedHere.forgetPrivateTabs() : Promise.resolve();
  }

  const api = Object.freeze({
    FLUSH_MESSAGE,
    MAX_PER_TAB,
    MAX_TABS,
    MAX_URL_LENGTH,
    PRIME_ALARM,
    REFRESH_WRITE_MS,
    REQUEST_TYPES,
    STORAGE_KEY,
    SYNC_MESSAGE,
    URL_FILTERS,
    attachToBackground,
    candidatesFor,
    caughtForTab,
    entryKey,
    forgetPrivateTabs,
    isEnabled,
    normalizeStore,
    permissionRequest,
    record,
    recordChange
  });

  root.AnyDownloadStreamCatcher = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }

  const inBackgroundPage = Boolean(
    root.location && /\/_generated_background_page\.html$/.test(String(root.location.pathname || ""))
  );
  if (inBackgroundPage && root.browser && root.browser.runtime) {
    attachToBackground(root.browser);
  }
})(typeof globalThis === "object" ? globalThis : this);
