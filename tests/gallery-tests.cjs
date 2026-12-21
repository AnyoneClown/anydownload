"use strict";

const assert = require("assert").strict;
const vm = require("vm");
const Gallery = require("./support/gallery-reference.cjs");
const { loadManager } = require("./support/load-manager.cjs");
const Core = require("../extension/shared/core.js");
const siteKey = "https://gallery.test";
const photo = (name, selected = true) => ({
  url: `https://cdn.test/${name}.jpg`, pageUrl: `${siteKey}/${name}`,
  pageTitle: name, selected, width: 1200, height: 800
});
// What storage.onChanged reports when a site's own record is written with its gallery from `sites`.
const galleryChange = (sites, site = siteKey) =>
  ({ [Gallery.storageKeyForSite(site)]: { newValue: Gallery.getSite(sites, site) } });

let saved = Gallery.updateSites([], { siteKey, epoch: 0, records: [photo("one", false)] });
saved = Gallery.updateSites(saved.sites, { siteKey, epoch: 0, records: [photo("two")] });
assert.deepEqual(saved.gallery.records.map((record) => [record.pageTitle, record.selected]), [["one", false], ["two", true]]);
saved = Gallery.updateSites(saved.sites, {
  siteKey, epoch: 0, records: [{ ...photo("one", false), url: "https://cdn.test/one.jpg?token=refreshed" }]
});
assert.equal(saved.gallery.records.length, 2);
assert.match(saved.gallery.records[0].url, /token=refreshed/);
assert.equal(Gallery.normalizeRecord({ ...photo("unsafe"), url: "javascript:alert(1)" }, siteKey), null);
assert.equal(Gallery.normalizeRecord({ ...photo("cross-site"), pageUrl: "https://other.test" }, siteKey), null);
assert.equal(Gallery.pageUrl("https://user:password@gallery.test/"), "");
const video = Gallery.normalizeRecord({
  ...photo("video"), mediaType: "video", sourceProvider: "youtube", videoId: "abcdefghijk", itag: 18,
  identityKey: "youtube:abcdefghijk:18", url: "https://r1.googlevideo.com/videoplayback?secret=123",
  previewUrl: "https://i.ytimg.com/vi/abcdefghijk/default.jpg"
}, siteKey);
assert.equal(video.url, "https://www.youtube.com/watch?v=abcdefghijk&anydownload_provider=youtube&anydownload_itag=18");
assert.doesNotMatch(JSON.stringify(video), /googlevideo|secret/);
assert.equal(Gallery.normalizeRecord({ ...photo("unknown-video"), url: "https://r1.googlevideo.com/videoplayback?secret=123" }, siteKey), null);
const full = Gallery.updateSites([], { siteKey, epoch: 0, records: Array.from({ length: Gallery.MAX_ITEMS }, (_, i) => photo(String(i))) });
const capped = Gallery.updateSites(full.sites, { siteKey, epoch: 0, records: [photo("overflow")] });
assert.equal(capped.gallery.records.length, Gallery.MAX_ITEMS);
assert.equal(capped.gallery.trimmed, true);
const fapelloSite = "https://ru.fapello.com";
const fapelloRoot = `${fapelloSite}/olyashaa/`;
assert.equal(Gallery.fapelloProfileUrl(`${fapelloRoot}page-2/`), fapelloRoot);
for (const url of [`${fapelloRoot}2716/`, `${fapelloSite}/videos/`, "https://fapello.com.evil.test/olyashaa/",
  "https://user:pass@fapello.com/olyashaa/", `${fapelloRoot}?other=1`]) {
  assert.equal(Gallery.fapelloProfileUrl(url), "", url);
}
assert.equal(Gallery.fapelloNextPageUrl([`${fapelloRoot}page-2/`], fapelloRoot), `${fapelloRoot}page-2/`);
assert.equal(Gallery.fapelloNextPageUrl(["page-3/"], `${fapelloRoot}page-2/`, fapelloRoot), `${fapelloRoot}page-3/`);
assert.equal(Gallery.fapelloNextPageUrl([`${fapelloRoot}page-1/`, `${fapelloRoot}page-4/`,
  `${fapelloSite}/other/page-3/`, "https://fapello.com/olyashaa/page-3/", `${fapelloRoot}page-3/#fragment`,
  `https://user:pass@ru.fapello.com/olyashaa/page-3/`, "javascript:alert(1)"], `${fapelloRoot}page-2/`), "");
const largeFapello = Gallery.updateSites([], { siteKey: fapelloSite, epoch: 0,
  records: Array.from({ length: 2738 }, (_, i) => ({ ...photo(String(i)), pageUrl: fapelloRoot })) });
assert.equal(largeFapello.gallery.records.length, 2738, "Fapello galleries must survive the former 1,500-item cap");
assert.equal(largeFapello.gallery.trimmed, false);
assert.equal(Gallery.normalizeSite(largeFapello.gallery).records.length, 2738);
const cleared = Gallery.updateSites(saved.sites, { siteKey, action: "clear" });
assert.equal(Gallery.updateSites(cleared.sites, { siteKey, epoch: 0, records: [photo("stale")] }).stale, true);
let sites = [];
for (let i = 0; i < 25; i += 1) {
  sites = Gallery.updateSites(sites, { siteKey: `https://site${i}.test`, epoch: 0, records: [] }, i + 1).sites;
}
assert.equal(sites.length, Gallery.MAX_SITES);
assert.equal(sites[0].siteKey, "https://site24.test");

// Exercise the actual popup state transitions with a small DOM and Firefox API stand-in.
class Element {
  constructor(tag = "div") {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.dataset = {};
    this.value = "";
    this.checked = false;
    this.hidden = false;
    this.isConnected = true;
    this.attributes = new Map();
    this.listeners = new Map();
    this.classList = { add() {}, remove() {}, toggle() {} };
  }
  setAttribute(key, value) { this.attributes.set(key, String(value)); }
  getAttribute(key) { return this.attributes.get(key) || ""; }
  removeAttribute(key) { this.attributes.delete(key); }
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { this.append(node); return node; }
  replaceChildren(...nodes) { this.children = nodes; }
  get options() { return this.children; }
  contains() { return true; }
  matches(selector) { return selector === ":popover-open" && this.popoverOpen === true; }
  showPopover() { this.popoverOpen = true; }
  hidePopover() { this.popoverOpen = false; }
  showModal() { this.open = true; }
  close() { this.open = false; this.listeners.get("close")?.(); }
  focus() { this.focused = true; }
  querySelectorAll() { return []; }
  querySelector() { return null; }
  closest() { return this; }
}

// `options.settings` is what storage.local holds (preferences); `options.href`
// replaces the manager-tab address, for the toolbar popup and tracker setup.
// `options.reply` answers a background message instead of the defaults below,
// and `options.setup` completes the page's globals before its scripts run.
function popupHarness(stored = { local: [], session: [] }, options = {}) {
  const elements = new Map();
  const messages = [];
  const timers = new Map();
  let timerId = 0;
  let scrolls = 0;
  const fetchedPages = [];
  let continuePagination = false;
  let profilePages = null;
  let sourceImages = [photo("one")];
  let scanWait = null;
  let scanStarted = null;
  let statusWait = null;
  let statusStarted = null;
  // Gallery requests held until the test releases them, by action.
  const galleryWaits = new Map();
  let updatedListener = null;
  let removedListener = null;
  let clearError = false;
  let scanError = false;
  const scriptCalls = [];
  let resultExtras = {};
  let collectorError = null;
  // How many media each status lookup asked about, and an optional answer.
  const statusRequests = [];
  let statusAnswer = null;
  const statusTimers = [];
  // Reads of a running collector's progress slot, and the reply they get.
  const progressCalls = [];
  let progressReply = null;
  const progressTimers = [];
  const tab = { id: 1, url: `${siteKey}/one`, title: "one", incognito: false, windowId: 1, active: true };
  const context = {
    URL, TextEncoder, TextDecoder, console, Date,
    crypto: require("node:crypto").webcrypto,
    AnyDownloadI18n: require("../extension/shared/i18n.js"),
    location: { href: options.href || "moz-extension://test/popup/popup.html?sourceTabId=1" },
    addEventListener() {},
    document: {
      documentElement: new Element("html"),
      addEventListener() {},
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, new Element());
        return elements.get(id);
      },
      createElement(tag) { return new Element(tag); },
      createDocumentFragment() { return new Element(); }
    },
    setTimeout(callback, delay) {
      const id = ++timerId;
      if (delay === 1200) {
        timers.set(id, setTimeout(callback, 0));
      }
      if (delay === 1000) {
        progressTimers.push(callback);
      }
      if (delay === 600) {
        statusTimers.push(callback);
      }
      return id;
    },
    clearTimeout(id) { clearTimeout(timers.get(id)); timers.delete(id); },
    Image: class extends Element {},
    DOMParser: class {
      parseFromString(html) {
        return {
          html, title: "page two", head: new Element("head"),
          createElement(tag) { return new Element(tag); },
          querySelector(selector) {
            if (continuePagination && selector === "a[rel~='next']") {
              return { getAttribute() { return `${siteKey}/page${Number(new URL(html).pathname.slice(5)) + 1}`; } };
            }
            return null;
          },
          querySelectorAll(selector) {
            assert.equal(selector, "a[href]");
            return (profilePages?.get(html)?.links || []).map(href => ({ getAttribute() { return href; } }));
          }
        };
      }
    },
    browser: {
      storage: {
        local: { async get() { return options.settings || {}; }, async set() {}, async remove() {} },
        session: { async get() { return {}; }, async set() {}, async remove() {} },
        onChanged: { addListener() {} }
      },
      tabs: {
        async get() { return { ...tab }; }, async query() { return [{ ...tab }]; },
        onUpdated: { addListener(listener) { updatedListener = listener; } },
        onRemoved: { addListener(listener) { removedListener = listener; } }
      },
      runtime: {
        getURL: file => `moz-extension://test/${file}`,
        async sendMessage(message) {
          messages.push(message);
          const reply = options.reply && await options.reply(message);
          if (reply) return reply;
          if (message.type === "SITE_GALLERY") {
            if (galleryWaits.has(message.action)) {
              const wait = galleryWaits.get(message.action);
              galleryWaits.delete(message.action);
              wait.started();
              await wait.promise;
            }
            if (message.action === "clear" && clearError) return { ok: false, error: "Clear failed" };
            const area = message.incognito ? "session" : "local";
            if (message.action === "get") {
              return { ok: true, gallery: Gallery.getSite(stored[area], message.siteKey) };
            }
            const result = Gallery.updateSites(stored[area], message);
            stored[area] = result.sites;
            // As the background answers: a summary when the manager asks for one.
            if (message.action === "save" && message.summary === true && !result.stale) {
              return { ok: true, stale: false, trimmed: result.gallery.trimmed, epoch: result.gallery.epoch,
                updatedAt: result.gallery.updatedAt, count: result.gallery.records.length };
            }
            return { ok: true, gallery: result.gallery, stale: result.stale };
          }
          if (message.type === "GET_MEDIA_DOWNLOAD_STATUS") {
            const asked = message.fingerprints || message.items;
            assert.ok(message.fingerprints ? asked.length <= Gallery.MAX_ITEMS : asked.length <= Core.MAX_BATCH_SIZE,
              "Status requests must be bounded");
            if (message.fingerprints) {
              assert.ok(message.fingerprints.every((fingerprint) => /^[a-f0-9]{16}$/.test(fingerprint)));
            }
            statusRequests.push(asked.length);
            if (statusWait) {
              const wait = statusWait;
              statusWait = null;
              statusStarted();
              await wait;
            }
            return { ok: true, statuses: asked.map((_, index) => ({ status: statusAnswer ? statusAnswer(index) : "new" })) };
          }
          return { ok: true, tracker: null };
        }
      },
      scripting: {
        async executeScript({ func, args }) {
          scriptCalls.push({ name: func.name, args });
          if (func.name === "readCollectorProgress") {
            progressCalls.push(args[0]);
            return [{ frameId: 0, result: progressReply ? progressReply(args[0]) : { active: false } }];
          }
          if (func.name === "scrollPage") {
            scrolls += 1;
            if (profilePages) {
              return [{ result: { top: 1000, height: 1600, bottom: true, nextLinks: profilePages.get(tab.url).links } }];
            }
            sourceImages = [photo("two")]; // A virtualized gallery removes the first image.
            return [{ result: { top: 1000, height: 1600, bottom: true, nextLinks: ["/page2"] } }];
          }
          if (func.name === "fetchPage") {
            fetchedPages.push(args[0]);
            return [{ result: { html: args[0], bytes: 20, url: args[0] } }];
          }
          if (func.name === "collectLiveGalleryFingerprint") {
            return [{ result: { fingerprint: "test", pageUrl: tab.url } }];
          }
          if (func.name === "collectImagesFromPage") {
            assert.equal(args[0].maxImages, Gallery.MAX_ITEMS, "A page scan uses collection capacity, not download batch size");
          }
          if (scanWait) {
            const wait = scanWait;
            scanWait = null;
            scanStarted?.();
            scanStarted = null;
            await wait;
          }
          if (scanError) throw new Error("Scan failed");
          if (collectorError && func.name === "collectFromPage") return [{ frameId: 0, error: collectorError }];
          return [{ frameId: 0, result: Object.assign({
            handled: true, images: sourceImages, pageUrl: tab.url, pageTitle: tab.title, warnings: []
          }, resultExtras) }];
        }
      }
    }
  };
  options.setup?.(context, tab);
  // The real manager page; its DOMContentLoaded never fires here, so the
  // checks start what they need. The page collector is a fixture, and the
  // streaming cards stay out of these collection checks.
  loadManager({
    context,
    overrides: {
      ImageDownloaderCollector: function collectImagesFromPage(options, parsed) {
        assert.ok(parsed);
        return { pageUrl: options.pageUrl, pageTitle: "page two",
          images: profilePages?.get(options.pageUrl)?.images || [photo("three")], warnings: [] };
      },
      AnyDownloadStreamLauncher: undefined, AnyDownloadStreamCards: undefined
    }
  });
  const manager = context.AnyDownloadManager;
  const popup = {
    ...manager,
    prepare() { manager.cacheElements(); manager.applySmartFiltersToControls(context.ImageDownloaderFilters.DEFAULT_FILTERS); }
  };
  popup.prepare();
  popup.wireSourceTabLifecycle();
  elements.get("folder-input").value = "Website media";
  elements.get("filename-template-input").value = "{page-title}-{index}-{filename}";
  elements.get("backgrounds-input").checked = true;
  return {
    popup, tab, stored, elements, fetchedPages, scriptCalls, messages,
    // The Gallery module the popup uses, for counting its calls.
    gallery: context.AnyDownloadGallery,
    setResultExtras(extras) { resultExtras = extras || {}; },
    statusRequests,
    answerStatuses(answer) { statusAnswer = answer; },
    // Fires the grouped status lookups the popup scheduled so far.
    runStatusTimers() { for (const callback of statusTimers.splice(0)) callback(); },
    get statusTimerCount() { return statusTimers.length; },
    failCollector(error) { collectorError = error; },
    progressCalls,
    setProgress(reply) { progressReply = reply; },
    // Fires the progress-read timers the popup scheduled so far.
    runProgressTimers() { for (const callback of progressTimers.splice(0)) callback(); },
    enableNextPages() { continuePagination = true; },
    setProfilePages(pages, sourceUrl) {
      profilePages = pages;
      tab.url = sourceUrl;
      sourceImages = pages.get(sourceUrl).images;
    },
    setImages(images) { sourceImages = images; },
    failClear() { clearError = true; },
    failScan(failing = true) { scanError = failing; },
    delayScan(promise) {
      scanWait = promise;
      return new Promise(resolve => { scanStarted = resolve; });
    },
    delayStatuses(promise) {
      statusWait = promise;
      return new Promise(resolve => { statusStarted = resolve; });
    },
    delayGallery(action, promise) {
      return new Promise(resolve => { galleryWaits.set(action, { promise, started: resolve }); });
    },
    navigate(url) { tab.url = url; updatedListener(tab.id, { url, status: "loading" }, tab); },
    // The page changes its address without loading (history.pushState).
    pushState(url) { tab.url = url; updatedListener(tab.id, { url }, tab); },
    closeTab() { removedListener(tab.id); },
    // The empty list's title and explanation.
    emptyText() { return (elements.get("image-list").children[0]?.children || []).map((node) => node.textContent).join(" | "); },
    get scrolls() { return scrolls; }
  };
}

async function checkPopup() {
  const harness = popupHarness();
  const { popup, tab, stored } = harness;
  assert.equal(await popup.scanPage(), true);
  popup.state.selected.clear();
  await popup.saveCurrentGallery();
  popup.beginSidebarTransition(2, null);
  tab.id = 2;
  tab.url = "https://other.test/album";
  tab.title = "other";
  harness.setImages([{ ...photo("other"), pageUrl: tab.url }]);
  assert.equal(await popup.scanPage(), true);
  assert.equal(popup.state.images.length, 1);
  assert.equal(popup.state.images[0].pageTitle, "other");
  popup.beginSidebarTransition(1, null);
  tab.id = 1;
  tab.url = `${siteKey}/two`;
  tab.title = "two";
  harness.setImages([photo("two")]);
  assert.equal(await popup.scanPage(), true);
  assert.deepEqual(Array.from(popup.state.images, (record) => record.pageTitle), ["one", "two"]);
  assert.equal(popup.state.selected.has("https://cdn.test/one.jpg"), false);
  assert.equal(popup.state.selected.has("https://cdn.test/two.jpg"), false, "New media starts unselected");
  assert.match(popup.renderedDownloadItems([popup.state.images[0]])[0].filename, /^one-/);

  const reopened = popupHarness(stored);
  assert.equal(await reopened.popup.scanPage(), true);
  assert.equal(reopened.popup.state.images.length, 2, "Closing/reopening the popup must retain the site's gallery");
  assert.equal(reopened.popup.state.selected.has("https://cdn.test/one.jpg"), false);
  reopened.navigate(`${siteKey}/next`);
  assert.equal(reopened.popup.state.images.length, 2, "Same-site navigation must keep the saved gallery visible");
  await reopened.popup.collectGallery();
  assert.ok(reopened.scrolls >= 4);
  assert.equal(reopened.popup.state.images.length, 3, "Scrolling and pagination must keep virtualized images");
  assert.equal(reopened.popup.state.selected.has("https://cdn.test/one.jpg"), false);

  let release;
  reopened.delayScan(new Promise((resolve) => { release = resolve; }));
  const scanning = reopened.popup.scanPage({ preserveSelection: true, live: true });
  await Promise.resolve();
  await Promise.resolve();
  reopened.popup.beginSidebarTransition(2, null);
  release();
  assert.equal(await scanning, false, "Navigation must invalidate an in-flight scan");
  assert.equal(reopened.popup.state.images.length, 0);

  const privateWindow = popupHarness(stored);
  privateWindow.tab.incognito = true;
  privateWindow.setImages([{ ...photo("private"), pageUrl: `${siteKey}/private` }]);
  assert.equal(await privateWindow.popup.scanPage(), true);
  assert.equal(privateWindow.popup.state.images.length, 1);
  assert.doesNotMatch(JSON.stringify(stored.local), /private\.jpg/);
  assert.match(JSON.stringify(stored.session), /private\.jpg/);
  await privateWindow.popup.clearSiteGallery();
  assert.equal(privateWindow.popup.state.images.length, 0);
  assert.ok(stored.local[0].records.length);

  const shared = popupHarness(stored);
  await shared.popup.scanPage();
  shared.popup.state.selected.delete("https://cdn.test/two.jpg");
  await shared.popup.saveCurrentGallery();
  popup.state.images.push(photo("from-second-tab"));
  popup.state.selected.add("https://cdn.test/from-second-tab.jpg");
  await popup.saveCurrentGallery();
  const combined = Gallery.getSite(stored.local, siteKey);
  assert.equal(combined.records.find((record) => record.pageTitle === "two").selected, false,
    "Saving another tab's new media must not overwrite an unchanged, stale selection");

  const clearing = popupHarness(stored);
  await clearing.popup.scanPage();
  const otherGallery = JSON.stringify(Gallery.getSite(stored.local, "https://other.test"));
  await clearing.popup.clearSiteGallery();
  assert.equal(clearing.popup.state.images.length, 0);
  assert.equal(clearing.popup.state.selected.size, 0);
  assert.equal(Gallery.getSite(stored.local, siteKey).records.length, 0);
  assert.equal(JSON.stringify(Gallery.getSite(stored.local, "https://other.test")), otherGallery);
  assert.equal(clearing.elements.get("clear-gallery-button").disabled, true);
  assert.equal(clearing.elements.get("undo-clear-button").focused, true);
  assert.match(clearing.elements.get("notice-text").textContent, /Downloaded files and history are kept/);
  const fresh = popupHarness(stored);
  fresh.setImages([photo("current-page")]);
  await fresh.popup.scanPage();
  assert.deepEqual(Array.from(fresh.popup.state.images, item => item.url), ["https://cdn.test/current-page.jpg"],
    "Reopening after Clear media must scan the current page without restoring the old gallery");
}

async function checkRefreshMedia() {
  for (const incognito of [false, true]) {
    const harness = popupHarness();
    const { popup, elements, stored } = harness;
    harness.tab.incognito = incognito;
    const area = incognito ? "session" : "local";
    const otherArea = incognito ? "local" : "session";
    stored[otherArea] = Gallery.updateSites([], { siteKey, epoch: 0, records: [photo("unrelated-context")] }).sites;
    stored[area] = Gallery.updateSites([], {
      siteKey: "https://other.test", epoch: 0,
      records: [{ ...photo("other-site"), pageUrl: "https://other.test/page" }]
    }).sites;
    const otherContext = JSON.stringify(stored[otherArea]);
    const otherSite = JSON.stringify(Gallery.getSite(stored[area], "https://other.test"));
    harness.setImages([photo("old"), photo("one")]);
    await popup.scanPage();
    popup.wireEvents();
    popup.state.showSelected = true;
    popup.state.explicitRedownloads.add("old-fingerprint");
    const epoch = Gallery.getSite(stored[area], siteKey).epoch;
    harness.setImages([photo("current")]);
    await elements.get("refresh-media-button").listeners.get("click")();
    assert.deepEqual(Array.from(popup.state.images, item => item.url), [photo("current").url]);
    assert.deepEqual(Array.from(popup.state.selected), [], "A refresh starts with nothing selected");
    assert.equal(popup.state.explicitRedownloads.size, 0);
    assert.equal(popup.state.showSelected, false);
    assert.equal(popup.state.liveCapture, true, "Live updates resume after the fresh scan");
    assert.match(elements.get("notice-text").textContent, /Media refreshed/);
    assert.equal(harness.scrolls, 0, "Refresh must not auto-scroll");
    assert.equal(harness.fetchedPages.length, 0, "Refresh must not crawl linked pages");
    assert.deepEqual(Gallery.getSite(stored[area], siteKey).records.map(item => item.url), [photo("current").url]);
    assert.ok(Gallery.getSite(stored[area], siteKey).epoch > epoch);
    assert.equal(JSON.stringify(stored[otherArea]), otherContext);
    assert.equal(JSON.stringify(Gallery.getSite(stored[area], "https://other.test")), otherSite);

    const reopened = popupHarness(stored);
    reopened.tab.incognito = incognito;
    reopened.setImages([photo("current")]);
    await reopened.popup.scanPage();
    assert.deepEqual(Array.from(reopened.popup.state.images, item => item.url), [photo("current").url],
      "Reopening must not restore the discarded collection");

    harness.setImages([]);
    await elements.get("refresh-media-button").listeners.get("click")();
    assert.equal(popup.state.images.length, 0);
    assert.equal(elements.get("refresh-media-button").disabled, false, "An empty page can be refreshed again");
  }

  for (const failure of ["failClear", "failScan"]) {
    const harness = popupHarness();
    const { popup, elements, stored } = harness;
    harness.setImages([photo("one"), photo("two")]);
    await popup.scanPage();
    popup.state.selected.add(photo("two").url);
    popup.wireEvents();
    await popup.startLiveCapture({ skipInitialScan: true, quiet: true });
    harness[failure]();
    await elements.get("refresh-media-button").listeners.get("click")();
    assert.equal(popup.state.images.length, failure === "failClear" ? 2 : 0, "A failed clear preserves media");
    assert.match(elements.get("notice-text").textContent, /failed/);
    assert.equal(popup.state.busy, false);
    assert.equal(elements.get("gallery-undo").hidden, failure === "failClear",
      "When the scan after it failed, the cleared collection can be brought back");
    if (failure === "failScan") {
      await elements.get("undo-clear-button").listeners.get("click")();
      assert.deepEqual(Array.from(popup.state.images, item => item.url), [photo("one").url, photo("two").url]);
      assert.deepEqual(Array.from(popup.state.selected), [photo("two").url], "Undo restores the selection too");
      assert.equal(Gallery.getSite(stored.local, siteKey).records.length, 2);
      assert.equal(popup.state.liveCapture, true, "Undo turns the live updates on again");
    }
  }
}

async function checkInstagramCollectionRefresh() {
  for (const incognito of [false, true]) {
    const harness = popupHarness();
    const { popup, tab, elements, stored } = harness;
    tab.url = "https://www.instagram.com/alice/";
    tab.incognito = incognito;
    const post = { ...photo("profile-post"), pageUrl: tab.url,
      instagramCollections: [{ type: "post", id: "POST1", owner: "alice" }] };
    const story = { ...photo("active-story"), pageUrl: tab.url,
      instagramCollections: [{ type: "story", id: "alice", owner: "alice" }] };
    harness.setImages([post]);
    assert.equal(await popup.scanPage(), true);
    popup.state.instagramCollectionFilter = "story";
    elements.get("instagram-collection-filter-select").value = "story";
    harness.setImages([story]);
    assert.equal(await popup.scanPage({ instagramCollections: true, preserveSelection: true }), true);
    assert.equal(popup.state.instagramCollectionFilter, "story",
      "Refreshing stories on the same profile must keep the selected story filter");
    assert.equal(elements.get("instagram-collection-filter-select").value, "story");
    assert.deepEqual(Array.from(popup.filteredImages(), item => item.url), [story.url]);
    assert.equal(popup.state.images.length, 2, "The refresh keeps the existing post collection");
    assert.equal(stored[incognito ? "local" : "session"].length, 0);

    harness.setImages([post]);
    assert.equal(await popup.scanPage({ live: true, preserveSelection: true }), true);
    assert.equal(popup.state.instagramCollectionFilter, "story");
    assert.deepEqual(Array.from(popup.filteredImages(), item => item.url), [story.url]);

    tab.url = "https://www.instagram.com/bob/";
    harness.setImages([]);
    assert.equal(await popup.scanPage(), true);
    assert.equal(popup.state.instagramCollectionFilter, "all", "A different profile resets the collection filter");
    popup.state.instagramCollectionFilter = "story";
    tab.incognito = !incognito;
    assert.equal(await popup.scanPage(), true);
    assert.equal(popup.state.instagramCollectionFilter, "all", "A privacy-context change resets the collection filter");
    assert.equal(popup.state.images.length, 0, "Private and normal collections remain separate");
  }
}

async function checkProfileSwitch() {
  assert.equal(Gallery.profileKeyForUrl("https://www.instagram.com/Alice/"), "instagram:alice");
  assert.equal(Gallery.profileKeyForUrl("https://www.instagram.com/alice/reels/"), "instagram:alice");
  assert.equal(Gallery.profileKeyForUrl("https://www.instagram.com/alice/p/CODE123/"), "instagram:alice");
  assert.equal(Gallery.profileKeyForUrl("https://www.instagram.com/stories/alice/123/"), "instagram:alice");
  for (const url of ["https://www.instagram.com/", "https://www.instagram.com/p/CODE123/",
    "https://www.instagram.com/explore/", "https://www.instagram.com/stories/highlights/1/", `${siteKey}/alice`]) {
    assert.equal(Gallery.profileKeyForUrl(url), "", `${url} belongs to no single profile`);
  }
  assert.equal(Gallery.profileKeyForUrl(`${fapelloSite}/alice/page-3/`), `fapello:${fapelloSite}/alice/`);

  const instagram = "https://www.instagram.com";
  const media = (name, page) => ({ ...photo(name), pageUrl: `${instagram}/${page}` });
  const harness = popupHarness();
  const { popup, tab, stored, elements } = harness;
  tab.url = `${instagram}/alice/`;
  harness.setImages([media("alice-1", "alice/"), media("alice-2", "alice/")]);
  assert.equal(await popup.scanPage(), true);
  assert.equal(popup.state.images.length, 2);
  assert.equal(Gallery.getSite(stored.local, instagram).profileKey, "instagram:alice");
  for (const image of popup.state.images) popup.state.selected.add(image.url);

  tab.url = `${instagram}/bob/`;
  harness.setImages([media("bob-1", "bob/")]);
  assert.equal(await popup.scanPage(), true);
  assert.deepEqual(Array.from(popup.state.images, (image) => image.pageTitle), ["bob-1"],
    "Opening another profile must not carry over the previous profile's media");
  assert.deepEqual([...popup.state.selected], [], "The previous profile's selection does not carry over");
  assert.deepEqual(Array.from(Gallery.getSite(stored.local, instagram).records, (record) => record.pageTitle), ["bob-1"]);
  assert.equal(Gallery.getSite(stored.local, instagram).profileKey, "instagram:bob");
  assert.match(elements.get("notice-text").textContent, /another profile/);

  tab.url = `${instagram}/p/CODE123/`;
  harness.setImages([media("bob-post", "p/CODE123/")]);
  assert.equal(await popup.scanPage(), true);
  assert.equal(popup.state.images.length, 2, "A post page without an owner keeps the current profile's media");

  harness.navigate(`${instagram}/carol/`);
  assert.equal(popup.state.images.length, 0, "Navigating to another profile drops the old media at once");
  harness.setImages([media("carol-1", "carol/")]);
  assert.equal(await popup.scanPage(), true);
  assert.deepEqual(Array.from(popup.state.images, (image) => image.pageTitle), ["carol-1"]);

  // Galleries saved before profiles were recorded fall back to their pages.
  const legacy = Gallery.updateSites([], { siteKey: instagram, epoch: 0, records: [media("old", "alice/")] }).sites;
  delete legacy[0].profileKey;
  assert.equal(Gallery.normalizeSite(legacy[0]).profileKey, "");
  const reopened = popupHarness({ local: legacy, session: [] });
  reopened.tab.url = `${instagram}/bob/`;
  reopened.setImages([media("bob-1", "bob/")]);
  assert.equal(await reopened.popup.scanPage(), true);
  assert.deepEqual(Array.from(reopened.popup.state.images, (image) => image.pageTitle), ["bob-1"]);

  const sameProfile = popupHarness({ local: legacy, session: [] });
  sameProfile.tab.url = `${instagram}/alice/`;
  sameProfile.setImages([media("new", "alice/")]);
  assert.equal(await sameProfile.popup.scanPage(), true);
  assert.equal(sameProfile.popup.state.images.length, 2, "Returning to the same profile keeps its collection");
}

async function checkInstagramNetworkScope() {
  const harness = popupHarness();
  const { popup, tab, elements } = harness;
  const instagramNetwork = () => harness.scriptCalls
    .filter((call) => call.name === "collectFromPage")
    .map((call) => call.args[0].allowNetwork);
  tab.url = "https://www.instagram.com/alice/";
  const membership = [{ type: "post", id: "POST1", owner: "alice" }];
  const resolved = { ...photo("slide"), url: "https://cdn.test/slide.mp4", mediaType: "video",
    pageUrl: tab.url, identityKey: "instagram:post:alice:POST1:1", instagramCollections: membership };
  const cover = { ...photo("cover"), width: 1440, height: 1800, pageUrl: tab.url,
    identityKey: "instagram:post:alice:POST1:1", instagramCollections: membership };
  const loaded = { ...photo("loaded"), pageUrl: tab.url, identityKey: "instagram:post:alice:POST2:1",
    instagramCollections: [{ type: "post", id: "POST2", owner: "alice" }] };

  harness.setImages([resolved]);
  harness.setResultExtras({ profileCollection: { username: "alice", posts: 1, complete: true } });
  assert.equal(await popup.scanPage(), true);
  assert.deepEqual(instagramNetwork(), [true], "Opening the manager collects the profile through the network");
  assert.match(elements.get("notice-text").textContent, /1 file from 1 post/);
  assert.match(elements.get("notice").className, /success/);

  // Live updates on the same profile re-read only the loaded page and must not
  // replace a resolved slide with its larger grid cover.
  harness.setImages([cover, loaded]);
  harness.setResultExtras({});
  assert.equal(await popup.scanPage({ live: true, preserveSelection: true }), true);
  assert.deepEqual(instagramNetwork(), [true, false]);
  assert.deepEqual(Array.from(popup.state.images, (image) => image.url),
    ["https://cdn.test/slide.mp4", "https://cdn.test/loaded.jpg"]);
  assert.equal(await popup.scanPage({ preserveSelection: true, automatic: true }), true);
  assert.deepEqual(instagramNetwork(), [true, false, false], "Page reloads are automatic scans too");
  assert.equal(await popup.scanPage({ preserveSelection: true }), true);
  assert.deepEqual(instagramNetwork(), [true, false, false, true], "An explicit scan always uses the network");

  // A new route may use the network once; a rate limit pauses automatic runs.
  tab.url = "https://www.instagram.com/bob/";
  harness.setImages([]);
  harness.setResultExtras({
    failure: { code: "rate_limited", httpStatus: 429, retryAfterSeconds: 0 },
    warnings: ["Instagram is limiting requests from this account."]
  });
  assert.equal(await popup.scanPage({ live: true, preserveSelection: true }), true);
  assert.deepEqual(instagramNetwork().slice(-1), [true]);
  assert.match(elements.get("notice").className, /error/);
  assert.match(elements.get("notice-text").textContent, /limiting requests/);
  tab.url = "https://www.instagram.com/carol/";
  harness.setResultExtras({});
  assert.equal(await popup.scanPage({ live: true, preserveSelection: true }), true);
  assert.deepEqual(instagramNetwork().slice(-1), [false], "Automatic scans wait out an Instagram rate limit");
  harness.setImages([loaded]);
  harness.setResultExtras({
    failure: { code: "login_required", httpStatus: 401, retryAfterSeconds: 0 },
    warnings: ["Instagram asked you to log in."]
  });
  assert.equal(await popup.scanPage({ preserveSelection: true }), true);
  assert.deepEqual(instagramNetwork().slice(-1), [true]);
  assert.match(elements.get("notice").className, /warning/, "Partial results after a block are a warning");
  assert.match(elements.get("notice-text").textContent, /log in\. Kept 1 file collected before Instagram stopped/);

  // Firefox returns a collector that threw as { error }; the reason must reach the person.
  tab.url = "https://www.instagram.com/dave/";
  harness.setResultExtras({});
  harness.failCollector(new TypeError("can't access property \"edges\", media is undefined"));
  const consoleError = console.error;
  console.error = () => {};
  try {
    assert.equal(await popup.scanPage({ preserveSelection: true }), true);
  } finally {
    console.error = consoleError;
  }
  assert.match(elements.get("notice-text").textContent, /Instagram collection stopped with an error.*media is undefined/);
  assert.doesNotMatch(elements.get("notice-text").textContent, /did not expose media for this exact route/);
  harness.failCollector(null);
}

async function checkSelectionDuringScan() {
  const harness = popupHarness();
  const { popup, elements } = harness;
  harness.setImages([photo("one"), photo("two")]);
  await popup.scanPage();
  popup.wireEvents();
  popup.state.selected.delete(photo("one").url);
  elements.get("filter-input").value = "one";
  popup.renderImages();

  let release;
  let started = harness.delayScan(new Promise(resolve => { release = resolve; }));
  let scanning = popup.scanPage({ preserveSelection: true, live: true });
  await started;
  assert.equal(elements.get("select-all-button").disabled, false,
    "Select matches must stay available while the library refreshes");
  assert.equal(elements.get("download-button").disabled, true, "Downloads still wait for the scan");
  elements.get("select-all-button").listeners.get("click")();
  assert.deepEqual(Array.from(popup.state.selected), [photo("one").url]);
  const refreshed = { ...photo("one"), url: `${photo("one").url}?token=refreshed` };
  harness.setImages([refreshed, photo("two")]);
  release();
  assert.equal(await scanning, true);
  assert.deepEqual(Array.from(popup.state.selected), [refreshed.url],
    "A finished scan must preserve bulk selection and follow refreshed media URLs");

  started = harness.delayScan(new Promise(resolve => { release = resolve; }));
  scanning = popup.scanPage({ preserveSelection: true, live: true });
  await started;
  const checkbox = popup.makeImageRow(popup.state.images[0]).children[0];
  assert.equal(checkbox.disabled, false, "Photos rendered during live scans must remain selectable");
  checkbox.checked = false;
  checkbox.listeners.get("change")();
  elements.get("filter-input").value = "two";
  popup.renderImages();
  const other = popup.makeImageRow(popup.state.images[1]).children[0];
  other.checked = true;
  other.listeners.get("change")();
  release();
  await scanning;
  assert.deepEqual(Array.from(popup.state.selected), [photo("two").url],
    "A finished scan must preserve individual photo selection and deselection");

  popup.state.selected.clear();
  popup.renderImages();
  const refreshedTwo = { ...photo("two"), url: `${photo("two").url}?token=refreshed` };
  harness.setImages([refreshed, refreshedTwo]);
  // A failed download is asked about again after the scan.
  for (const image of popup.state.images) image.downloadStatus = "failed";
  started = harness.delayStatuses(new Promise(resolve => { release = resolve; }));
  scanning = popup.scanPage({ preserveSelection: true, live: true });
  await started;
  const displayed = elements.get("image-list").children[0].children[0];
  displayed.checked = true;
  displayed.listeners.get("change")();
  assert.deepEqual(Array.from(popup.state.selected), [refreshedTwo.url],
    "Cards must use refreshed URLs while the scan waits for download statuses");
  release();
  await scanning;
  assert.deepEqual(Array.from(popup.state.selected), [refreshedTwo.url]);
  assert.equal(popup.state.liveScanning, false);
}

// A long Instagram network run shows what it has found while it works, keeps
// selection usable, can be stopped, and its own result replaces the preview.
async function checkProgressiveScan() {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const harness = popupHarness();
  const { popup, tab, elements } = harness;
  tab.url = "https://www.instagram.com/alice/";
  const first = { ...photo("first"), pageUrl: tab.url };
  const second = { ...photo("second"), pageUrl: tab.url };
  const late = { ...photo("late"), pageUrl: tab.url };
  harness.setProgress(() => ({
    active: true, changed: [["k1", first], ["k2", second]], removed: [], order: ["k1", "k2"]
  }));
  let release;
  const started = harness.delayScan(new Promise((resolve) => { release = resolve; }));
  const scanning = popup.scanPage();
  await started;
  const collector = harness.scriptCalls.find((call) => call.name === "collectFromPage");
  assert.match(collector.args[0].progressKey, /^[a-z][a-z0-9]{35}$/,
    "A network run publishes its progress under a random key");
  assert.doesNotMatch(collector.args[0].progressKey, /anydownload|progress/i, "The key has no fixed part a page could look for");
  assert.equal(elements.get("stop-gallery-button").hidden, false, "A long run can be stopped");
  assert.equal(popup.state.images.length, 0);

  harness.runProgressTimers();
  await settle();
  assert.deepEqual(Array.from(popup.state.images, (image) => image.url), [first.url, second.url],
    "Media found so far appears before the run finishes");
  assert.equal(popup.state.busy, true);
  assert.equal(popup.state.liveScanning, true, "Selection stays usable while the run continues");
  assert.deepEqual(Array.from(popup.state.selected), [], "Media found so far starts unselected");
  popup.state.selected.add(first.url);
  popup.state.selected.add(second.url);
  assert.match(elements.get("gallery-status").textContent, /Still collecting · 2 items found so far/);
  assert.equal(harness.progressCalls[0].key, collector.args[0].progressKey);
  assert.equal(harness.progressCalls[0].stop, false);
  popup.state.selected.delete(first.url);

  popup.stopGalleryCollection();
  await settle();
  assert.equal(harness.progressCalls.at(-1).stop, true, "Stop reaches the collector without waiting for the next read");
  assert.equal(elements.get("stop-gallery-button").disabled, true);
  assert.match(elements.get("gallery-status").textContent, /Stopping/);

  harness.setImages([first, second, late]);
  harness.setResultExtras({ stopped: true });
  release();
  assert.equal(await scanning, true);
  assert.deepEqual(Array.from(popup.state.images, (image) => image.url), [first.url, second.url, late.url]);
  assert.deepEqual(Array.from(popup.state.selected), [second.url],
    "Choices made during the run are kept; media found after it starts unselected");
  assert.match(elements.get("notice-text").textContent, /^Stopped scanning\. Kept 3 media items found so far\./);
  assert.equal(elements.get("notice").hidden, false);
  popup.wireEvents();
  elements.get("notice-dismiss-button").listeners.get("click")();
  assert.equal(elements.get("notice").hidden, true, "Any notice can be closed by hand");
  assert.equal(elements.get("stop-gallery-button").hidden, true);
  assert.equal(popup.state.liveScanning, false);
  const reads = harness.progressCalls.length;
  harness.runProgressTimers();
  await settle();
  assert.equal(harness.progressCalls.length, reads, "A finished run is not read again");

  // A collector that fails after showing results keeps them.
  const failing = popupHarness();
  failing.tab.url = "https://www.instagram.com/bob/";
  const kept = { ...photo("kept"), pageUrl: failing.tab.url };
  failing.setProgress(() => ({ active: true, changed: [["k1", kept]], removed: [], order: ["k1"] }));
  let fail;
  const failingStarted = failing.delayScan(new Promise((resolve) => { fail = resolve; }));
  const failingScan = failing.popup.scanPage();
  await failingStarted;
  failing.runProgressTimers();
  await settle();
  failing.failCollector({ message: "boom" });
  fail();
  assert.equal(await failingScan, true);
  assert.deepEqual(Array.from(failing.popup.state.images, (image) => image.url), [kept.url],
    "Results shown before a collector error stay in the collection");
  assert.match(failing.elements.get("notice-text").textContent, /stopped with an error/);
}

async function checkSavedCollectionView() {
  const first = popupHarness();
  await first.popup.scanPage();
  const urls = () => Array.from(first.popup.filteredImages(), (item) => item.url);
  const notify = () => first.popup.handleGalleryStorageChanges(galleryChange(first.stored.local), "local");
  const second = popupHarness(first.stored);
  second.tab.url = `${siteKey}/other-page`;
  const shared = { ...photo("one"), pageUrl: second.tab.url, url: `${photo("one").url}?token=fresh` };
  second.setImages([shared, { ...photo("other-only"), pageUrl: second.tab.url }]);
  await second.popup.scanPage();
  notify();
  assert.deepEqual(urls(), [shared.url, photo("other-only").url],
    "The saved collection shows refreshed and newly discovered media from other pages");

  await first.popup.collectGallery();
  const collected = urls();
  assert.ok(collected.includes(photo("two").url), "Virtualized source-page discoveries remain visible");
  assert.ok(collected.includes(photo("three").url), "Fetched Next-page discoveries appear in the same collection");
  await first.popup.clearSiteGallery();
  assert.deepEqual(urls(), []);
  await first.popup.undoClearSiteGallery();
  assert.deepEqual(urls(), collected, "Undo restores every page's saved media");

  first.navigate(`${siteKey}/other-page`);
  assert.deepEqual(urls(), collected, "Same-site navigation preserves the entire collection");
  first.navigate(`${siteKey}/one`);
  assert.deepEqual(urls(), collected, "Returning to a page preserves the entire collection");

  first.setImages([photo("one")]);
  await first.popup.scanPage();
  let changed = Gallery.updateSites(first.stored.local, { siteKey, action: "clear" });
  changed = Gallery.updateSites(changed.sites, { siteKey, epoch: changed.gallery.epoch, records: [shared] });
  first.stored.local = changed.sites;
  notify();
  assert.deepEqual(urls(), [shared.url], "A newer clear epoch replaces old records with the current saved collection");

  const normalUrls = urls();
  first.popup.handleGalleryStorageChanges(galleryChange([]), "session");
  assert.deepEqual(urls(), normalUrls, "Private storage changes cannot replace the normal collection");

  // Every site has its own storage record: another site's save is not this view's business.
  const otherSite = "https://other.test";
  const foreign = Gallery.updateSites([], { siteKey: otherSite, epoch: 0,
    records: [{ ...photo("foreign"), pageUrl: `${otherSite}/page` }] });
  first.popup.handleGalleryStorageChanges({
    ...galleryChange(foreign.sites, otherSite), [Gallery.INDEX_KEY]: { newValue: [] },
    [Gallery.LEGACY_STORAGE_KEY]: { newValue: [] }
  }, "local");
  assert.deepEqual(urls(), normalUrls, "A change to another site's record, the index or the old record is ignored");
  // A record stored under this site's key for another site is not this site's gallery either.
  first.popup.handleGalleryStorageChanges({
    [Gallery.storageKeyForSite(siteKey)]: { newValue: foreign.gallery }
  }, "local");
  assert.equal(first.popup.state.images.some((image) => image.pageTitle === "foreign"), false);

  // A removed record means the gallery was evicted. As when a site left the
  // old shared record, that reads as an empty gallery at epoch 0: a view of a
  // collection that was cleared before starts over, a view at epoch 0 stays.
  const removed = { [Gallery.storageKeyForSite(siteKey)]: { oldValue: Gallery.getSite(first.stored.local, siteKey) } };
  const untouched = popupHarness();
  untouched.setImages([photo("kept")]);
  await untouched.popup.scanPage();
  untouched.popup.handleGalleryStorageChanges(removed, "local");
  assert.deepEqual(Array.from(untouched.popup.state.images, (item) => item.url), [photo("kept").url],
    "Removal of a record that was never cleared leaves the visible media alone");
  first.setImages([photo("one")]);
  await first.popup.scanPage();
  assert.ok(Gallery.getSite(first.stored.local, siteKey).epoch > 0 && urls().length > 0);
  first.stored.local = [];
  first.popup.handleGalleryStorageChanges(removed, "local");
  assert.deepEqual(urls(), [], "Removal of a record with a newer epoch empties the view");
  first.setImages([photo("after-removal")]);
  await first.popup.scanPage({ preserveSelection: true, live: true });
  await first.popup.saveCurrentGallery();
  assert.deepEqual(Gallery.getSite(first.stored.local, siteKey).records.map((record) => record.url),
    [photo("after-removal").url], "The view then saves into the new, empty record");
}

async function checkFixedPageLimit() {
  const harness = popupHarness();
  harness.enableNextPages();
  await harness.popup.scanPage();
  await harness.popup.collectGallery();
  assert.equal(harness.fetchedPages.length, Gallery.MAX_PAGES - 1,
    "A never-ending Next chain must stop at the fixed total page cap, including the source page");
  assert.equal(new Set(harness.fetchedPages).size, harness.fetchedPages.length);
  assert.match(harness.elements.get("notice-text").textContent, /Stopped at the 10-page limit/);
}

async function checkAutomaticLargeCollection() {
  for (const incognito of [false, true]) {
    const harness = popupHarness();
    harness.tab.incognito = incognito;
    const images = Array.from({ length: 2738 }, (_, index) => photo(`large-${index}`));
    harness.setImages(images.slice(0, 1530));
    await harness.popup.scanPage();
    assert.equal(harness.popup.state.images.length, 1530, "Ordinary page scans may exceed one download batch");
    assert.equal(harness.popup.state.selected.size, 0, "A scan selects nothing by itself");
    for (const image of harness.popup.state.images) harness.popup.state.selected.add(image.url);
    harness.popup.state.selected.delete(images[0].url);
    harness.setImages(images.slice(1530));
    await harness.popup.scanPage({ preserveSelection: true, live: true });
    assert.equal(harness.popup.state.images.length, 2738, "Scrolling must accumulate past 1,530 without a scan button");
    assert.equal(harness.popup.state.selected.size, 1529, "Media found by later scans starts unselected");
    assert.equal(harness.popup.state.selected.has(images[0].url), false);
    const extra = { ...photo("large-next"), pageUrl: `${siteKey}/page-2/` };
    harness.navigate(extra.pageUrl);
    harness.setImages([extra]);
    await harness.popup.scanPage({ preserveSelection: true, live: true });
    assert.equal(harness.popup.state.images.length, 2739, "Manual same-site pagination keeps the large collection");
    assert.equal(harness.fetchedPages.length, 0);
    assert.equal(harness.scrolls, 0);
    const area = incognito ? "session" : "local";
    assert.equal(Gallery.getSite(harness.stored[area], siteKey).records.length, 2739);
    assert.equal(harness.stored[incognito ? "local" : "session"].length, 0);
    const reopened = popupHarness(harness.stored);
    reopened.tab.incognito = incognito;
    reopened.tab.url = extra.pageUrl;
    reopened.setImages([extra]);
    await reopened.popup.scanPage();
    assert.equal(reopened.popup.state.images.length, 2739);
    assert.equal(reopened.popup.state.selected.has(images[0].url), false);
    reopened.popup.handleGalleryStorageChanges(galleryChange(harness.stored[area]), area);
    assert.equal(reopened.popup.state.images.length, 2739, "Storage updates must not truncate a restored large collection");
  }
}

async function checkFapelloPagination() {
  const pageUrl = number => number === 1 ? fapelloRoot : `${fapelloRoot}page-${number}/`;
  const pages = new Map();
  for (let number = 1; number <= 86; number += 1) {
    pages.set(pageUrl(number), {
      // Mirrors Fapello's plain localized <a href=".../page-N/"> button.
      links: [`${fapelloSite}/other/page-${number + 1}/`, ...(number < 86 ? [pageUrl(number + 1)] : [])],
      images: Array.from({ length: number === 86 ? 18 : 32 }, (_, index) => ({
        ...photo(`fapello-${number}-${index}`), pageUrl: pageUrl(number)
      }))
    });
  }
  for (const startingPage of [1, 2, 70]) {
    const harness = popupHarness();
    harness.tab.incognito = startingPage === 70;
    harness.setProfilePages(pages, pageUrl(startingPage));
    await harness.popup.scanPage();
    const gallerySaves = () => harness.messages.filter((message) => message.type === "SITE_GALLERY" && message.action === "save").length;
    const savesBefore = gallerySaves();
    await harness.popup.collectGallery();
    assert.ok(gallerySaves() - savesBefore < 10, "Fetched pages are saved every few seconds, not one by one");
    assert.equal(harness.fetchedPages.length, 85);
    assert.equal(new Set(harness.fetchedPages).size, 85, "Each additional profile page is fetched only once");
    assert.equal(harness.fetchedPages.includes(pageUrl(startingPage)), false);
    assert.equal(harness.popup.state.images.length, 2738, "Every exposed profile page must contribute media");
    assert.equal(harness.popup.state.selected.size, 0);
    assert.match(harness.elements.get("notice-text").textContent, /2,738 media from 86 pages/);
    assert.doesNotMatch(harness.elements.get("notice-text").textContent, /limit|repeated/);
    const area = harness.tab.incognito ? "session" : "local";
    assert.equal(Gallery.getSite(harness.stored[area], fapelloSite).records.length, 2738);
    assert.equal(harness.stored[harness.tab.incognito ? "local" : "session"].length, 0);
    const reopened = popupHarness(harness.stored);
    reopened.tab.incognito = harness.tab.incognito;
    reopened.setProfilePages(pages, pageUrl(startingPage));
    await reopened.popup.scanPage();
    assert.equal(reopened.popup.state.images.length, 2738, "Live rescans and restores must retain the entire collection");
  }
}

async function checkPhotoStory() {
  const still = { ...photo("story-photo"), identityKey: "instagram:story:alice:alice:102",
    sourceProvider: "instagram", mediaType: "image", originalMediaType: 1,
    previewUrl: "https://cdn.test/photo-preview.jpg",
    width: 640, height: 1136 };
  const video = { ...still, url: "https://cdn.test/story-video.mp4", originalMediaType: undefined,
    previewUrl: "https://cdn.test/video-preview.jpg",
    mediaType: "video", mimeType: "video/mp4", filename: "story-video.mp4",
    width: 1080, height: 1920, duration: 12.5 };
  const harness = popupHarness();
  for (const images of [[video, still], [still, video]]) {
    const result = harness.popup.mergeScanResults([{ frameId: 0, result: { pageUrl: `${siteKey}/one`, images } }]);
    assert.equal(result.images.length, 1);
    assert.equal(result.images[0].mediaType, "image");
    assert.equal(result.images[0].url, still.url);
    assert.equal(result.images[0].width, 640);
    assert.equal(result.images[0].previewUrl, still.previewUrl);
  }
  harness.setImages([video]);
  await harness.popup.scanPage();
  harness.popup.state.selected.add(video.url);
  harness.setImages([still]);
  await harness.popup.scanPage({ preserveSelection: true, live: true });
  const result = harness.popup.state.images[0];
  assert.equal(result.mediaType, "image");
  assert.equal(result.url, still.url);
  assert.equal(result.mimeType, "");
  assert.equal(result.duration, 0);
  assert.equal(result.width, 640);
  assert.equal(harness.popup.state.selected.has(still.url), true);
  assert.match(harness.popup.renderedDownloadItems([result])[0].filename, /\.jpg$/);
  assert.match(harness.popup.renderedDownloadItems([{ ...result, url: "https://cdn.test/file?id=1", filename: "IMG_1.heic" }])[0].filename,
    /IMG_1\.heic$/, "A HEIC photo keeps its name");
  await harness.popup.saveCurrentGallery();
  const saved = Gallery.getSite(harness.stored.local, siteKey);
  assert.equal(saved.records[0].originalMediaType, 1);
  const staleWrite = Gallery.updateSites(harness.stored.local, { siteKey, epoch: saved.epoch, records: [video] });
  assert.equal(staleWrite.gallery.records[0].url, still.url, "A stale manager must not overwrite the confirmed photo");
  const reopened = popupHarness(harness.stored);
  reopened.setImages([video]);
  await reopened.popup.scanPage();
  assert.equal(reopened.popup.state.images[0].url, still.url);
  assert.equal(reopened.popup.state.images[0].mediaType, "image");
}

async function checkUndoAndFilteredScan() {
  const harness = popupHarness();
  const { popup, stored, elements } = harness;
  harness.setImages([photo("one"), photo("two")]);
  await popup.scanPage();
  popup.state.selected.add(photo("two").url);
  await popup.saveCurrentGallery();
  const beforeClear = Gallery.getSite(stored.local, siteKey);
  await popup.startLiveCapture({ skipInitialScan: true, quiet: true });
  await popup.clearSiteGallery();
  assert.equal(elements.get("gallery-undo").hidden, false);
  assert.equal(popup.state.liveCapture, false);
  assert.match(harness.emptyText(), /Automatic live updates are off\./, "The empty list does not promise updates that are off");
  await popup.undoClearSiteGallery();
  assert.equal(popup.state.liveCapture, true, "Undo turns the live updates on again");
  assert.deepEqual(Array.from(popup.state.images, image => image.url), [photo("one").url, photo("two").url],
    "Undo restores the saved website collection");
  assert.deepEqual(Array.from(popup.state.selected), [photo("two").url], "Undo restores deliberate checked and unchecked states");
  assert.ok(Gallery.getSite(stored.local, siteKey).epoch > beforeClear.epoch,
    "Undo must use the post-clear epoch so stale managers cannot resurrect the old collection");
  assert.equal(elements.get("gallery-undo").hidden, true);

  await popup.clearSiteGallery();
  harness.closeTab();
  await popup.undoClearSiteGallery();
  assert.equal(popup.state.images.length, 2);
  assert.equal(popup.state.liveCapture, false, "A closed tab has no live updates to turn on again");

  await popup.clearSiteGallery();
  stored.local = Gallery.updateSites(stored.local, { siteKey, action: "clear" }).sites;
  await popup.undoClearSiteGallery();
  assert.equal(Gallery.getSite(stored.local, siteKey).records.length, 0,
    "An intervening clear from another manager must invalidate Undo");

  harness.setImages([photo("again")]);
  await popup.scanPage();
  await popup.clearSiteGallery();
  popup.beginSidebarTransition(2, null);
  await popup.undoClearSiteGallery();
  assert.equal(Gallery.getSite(stored.local, siteKey).records.length, 0,
    "Undo cannot restore into an abandoned source context");

  const privateWindow = popupHarness(stored);
  privateWindow.tab.incognito = true;
  privateWindow.setImages([photo("private-undo")]);
  await privateWindow.popup.scanPage();
  const normalBefore = JSON.stringify(stored.local);
  await privateWindow.popup.clearSiteGallery();
  await privateWindow.popup.undoClearSiteGallery();
  assert.equal(privateWindow.popup.state.images[0].url, photo("private-undo").url);
  assert.equal(JSON.stringify(stored.local), normalBefore, "Private Undo must never write normal storage");
  assert.equal(Gallery.getSite(stored.session, siteKey).records[0].url, photo("private-undo").url);

  const filtered = popupHarness();
  const clip = { ...photo("clip"), url: "https://cdn.test/clip.mp4", mediaType: "video" };
  filtered.setImages([photo("one"), clip]);
  await filtered.popup.scanPage();
  filtered.popup.state.selected.add(photo("one").url);
  filtered.popup.state.selected.add(clip.url);
  filtered.popup.wireEvents();
  filtered.elements.get("media-type-filter-select").value = "video";
  filtered.elements.get("media-type-filter-select").listeners.get("change")();
  assert.equal(filtered.popup.state.selected.has(photo("one").url), true);
  const addedClip = { ...clip, url: "https://cdn.test/added.mp4" };
  filtered.setImages([photo("one"), clip, photo("new-image"), addedClip]);
  await filtered.popup.scanPage({ preserveSelection: true, live: true });
  assert.deepEqual(Array.from(filtered.popup.state.selected), [photo("one").url, clip.url],
    "Rescans preserve known hidden selections and leave new items unselected");
}

// What a new user sees after the first scan: likely icons and pixels are
// hidden and not selected, videos are listed, and CSS backgrounds are skipped.
async function checkFirstScanDefaults() {
  const lake = photo("lake");
  const logo = { ...photo("site-logo"), width: 300, height: 200 };
  const pixel = { ...photo("p"), width: 1, height: 1 };
  const clip = { ...photo("clip"), url: "https://cdn.test/clip.mp4", mediaType: "video" };
  const scanOptions = (harness) => harness.scriptCalls.find((call) => call.name === "collectImagesFromPage").args[0];
  const shown = (harness) => Array.from(harness.popup.filteredImages(), (item) => item.url);

  const fresh = popupHarness();
  fresh.setImages([lake, logo, pixel, clip]);
  await fresh.popup.initialize();
  assert.equal(fresh.popup.state.smartFilters.photosOnly, true, "Without saved filters the manager starts with Photos only");
  assert.equal(fresh.elements.get("photos-only-input").checked, true);
  assert.equal(fresh.elements.get("backgrounds-input").checked, false, "Background images are off until the user asks for them");
  assert.equal(scanOptions(fresh).includeBackgrounds, false);
  assert.equal(fresh.popup.state.images.length, 4, "Hidden media is still part of the collection");
  assert.deepEqual(shown(fresh), [lake.url, clip.url]);
  assert.deepEqual(Array.from(fresh.popup.state.selected), [],
    "A first scan selects nothing; the person chooses what to download");
  assert.deepEqual(Gallery.getSite(fresh.stored.local, siteKey).records.map((record) => [record.url, record.selected]),
    [[lake.url, false], [logo.url, false], [pixel.url, false], [clip.url, false]]);
  assert.equal(fresh.messages.some((message) => message.type === "CLOUD_LOCAL_WRITE"), false,
    "Showing the defaults stores nothing");

  // Reset filters goes back to how the manager lists a page: photos, no icons.
  fresh.elements.get("reset-filters-button").listeners.get("click")();
  assert.equal(fresh.popup.state.smartFilters.photosOnly, true);
  assert.deepEqual(shown(fresh), [lake.url, clip.url]);
  assert.deepEqual(
    JSON.parse(JSON.stringify(fresh.messages.filter((message) => message.type === "CLOUD_LOCAL_WRITE").at(-1).values.smartFilters)),
    { mediaType: "any", photosOnly: true, format: "any", minWidth: 0, minHeight: 0, orientation: "any" });

  // Icons shown from the empty list (the hidden checkbox carries that state)
  // stay while this manager is open; it is not saved, so the next one starts
  // without them again.
  fresh.elements.get("photos-only-input").checked = false;
  fresh.elements.get("photos-only-input").listeners.get("change")();
  assert.deepEqual(shown(fresh), [lake.url, logo.url, pixel.url, clip.url]);
  assert.equal(fresh.messages.filter((message) => message.type === "CLOUD_LOCAL_WRITE").at(-1).values.smartFilters.photosOnly, true,
    "Showing icons and logos is never remembered");

  // A user who has saved filters keeps them, except that Photos only is on
  // whatever was saved: an earlier Clear filters must not bring the icons back.
  for (const [smartFilters, kept] of [
    [{ mediaType: "any", photosOnly: false, format: "any", minWidth: 0, minHeight: 0, orientation: "any" }, { format: "any", mediaType: "any" }],
    [{ mediaType: "image" }, { format: "any", mediaType: "image" }],
    [{ photosOnly: true, format: "jpeg" }, { format: "jpeg", mediaType: "any" }]
  ]) {
    const returning = popupHarness(undefined, { settings: { smartFilters, includeBackgrounds: true } });
    returning.setImages([lake, logo, pixel, clip]);
    await returning.popup.initialize();
    assert.equal(returning.popup.state.smartFilters.photosOnly, true, "The manager always starts with Photos only");
    assert.equal(returning.elements.get("photos-only-input").checked, true);
    assert.deepEqual({ format: returning.popup.state.smartFilters.format, mediaType: returning.popup.state.smartFilters.mediaType }, kept,
      "The other saved filters are kept");
    assert.equal(returning.elements.get("backgrounds-input").checked, true, "A saved background choice is kept");
    assert.equal(scanOptions(returning).includeBackgrounds, true);
  }
  const everything = popupHarness(undefined, { settings: { smartFilters: { photosOnly: false } } });
  everything.setImages([lake, logo, pixel, clip]);
  await everything.popup.initialize();
  assert.deepEqual(shown(everything), [lake.url, clip.url],
    "A saved “off” from an earlier version no longer lists icons");
  assert.deepEqual(Array.from(everything.popup.state.selected), []);
  assert.equal(everything.elements.get("backgrounds-input").checked, false,
    "Only an explicit saved choice turns background images on");
}

// One picture exposed in several sizes is listed once, as its largest file.
async function checkSizeVariants() {
  const page = `${siteKey}/one`;
  const thumb = { url: "https://cdn.test/uploads/lake-300x200.jpg", pageUrl: page, pageTitle: "one", alt: "Lake", width: 300, height: 200 };
  const full = { url: "https://cdn.test/uploads/lake.jpg", pageUrl: page, pageTitle: "one", width: 0, height: 0 };
  const other = photo("one");
  const listed = (harness) => Array.from(harness.popup.state.images, (item) => item.url);
  const saves = (harness) => harness.messages.filter((message) => message.type === "SITE_GALLERY" && message.action === "save").length;
  const echo = (harness) => harness.popup.handleGalleryStorageChanges(
    galleryChange(harness.stored.local), "local");

  const harness = popupHarness();
  harness.setImages([thumb, full, other]);
  await harness.popup.scanPage();
  assert.deepEqual(listed(harness), [full.url, other.url], "The smaller size of the same picture is not listed");
  assert.equal(harness.popup.state.images[0].previewUrl, thumb.url, "The page's small file is the grid preview");
  assert.equal(harness.popup.state.images[0].alt, "Lake");
  assert.deepEqual(Array.from(harness.popup.state.selected), []);
  harness.popup.state.selected.add(full.url);
  harness.popup.state.selected.add(other.url);
  await harness.popup.saveCurrentGallery();
  assert.deepEqual(Gallery.getSite(harness.stored.local, siteKey).records.map((record) => record.url), [full.url, other.url],
    "A dropped size never reaches the saved gallery");

  // Scanning the same page again keeps the same record and saves nothing new.
  const savesAfterFirstScan = saves(harness);
  for (let scan = 0; scan < 3; scan += 1) {
    harness.setImages(scan % 2 ? [full, thumb, other] : [other, thumb, full]);
    assert.equal(await harness.popup.scanPage({ preserveSelection: true, live: true }), true);
    assert.deepEqual(listed(harness), [full.url, other.url]);
    assert.equal(harness.popup.state.images[0].previewUrl, thumb.url);
    assert.deepEqual(Array.from(harness.popup.state.selected), [full.url, other.url]);
  }
  assert.equal(saves(harness), savesAfterFirstScan, "Rescans must not churn the saved gallery");
  assert.doesNotMatch(harness.elements.get("notice-text").textContent || "", /added/,
    "A size that is dropped again is not announced as new media");

  // The small size is found first; the full size shows up after scrolling.
  for (const keepSelected of [true, false]) {
    const growing = popupHarness();
    growing.setImages([thumb, other]);
    await growing.popup.scanPage();
    assert.deepEqual(listed(growing), [thumb.url, other.url], "A lone size is listed as it is; no URL is invented");
    if (keepSelected) growing.popup.state.selected.add(thumb.url);
    await growing.popup.saveCurrentGallery();
    growing.setImages([thumb, other, full]);
    await growing.popup.scanPage({ preserveSelection: true, live: true });
    assert.deepEqual(listed(growing), [other.url, full.url], "The larger file replaces the smaller one");
    assert.equal(growing.popup.state.selected.has(full.url), keepSelected,
      "A picture the user deselected stays deselected when its larger file arrives");
    assert.equal(growing.popup.state.selected.has(thumb.url), false);

    // The next save removes the smaller record from storage, and its echo
    // must not bring it back or redraw the collection.
    await growing.popup.saveCurrentGallery();
    assert.deepEqual(Gallery.getSite(growing.stored.local, siteKey).records.map((record) => record.url).sort(),
      [other.url, full.url].sort(), "The replaced smaller file leaves the saved gallery");
    const imagesBefore = growing.popup.state.images;
    echo(growing);
    assert.equal(growing.popup.state.images, imagesBefore, "A storage echo leaves the collapsed collection untouched");

    // Reopening restores the gallery without the smaller size.
    const reopened = popupHarness(growing.stored);
    reopened.setImages([thumb, other, full]);
    await reopened.popup.scanPage();
    assert.deepEqual(listed(reopened), [other.url, full.url]);
    assert.equal(reopened.popup.state.selected.has(full.url), keepSelected, "The saved selection of the kept file is restored");
    echo(reopened);
    assert.deepEqual(listed(reopened), [other.url, full.url]);
  }

  // A gallery saved before sizes were collapsed, opened on another page of the site.
  const legacy = Gallery.updateSites([], { siteKey, epoch: 0, records: [
    { ...thumb, selected: true }, { ...full, selected: false }, { ...other, selected: true }
  ] });
  const upgraded = popupHarness({ local: legacy.sites, session: [] });
  upgraded.setImages([photo("two")]);
  await upgraded.popup.scanPage();
  assert.deepEqual(listed(upgraded), [full.url, other.url, photo("two").url]);
  assert.equal(upgraded.popup.state.selected.has(full.url), false, "The kept file keeps its own saved selection");
  assert.equal(upgraded.popup.state.selected.has(thumb.url), false, "A dropped size cannot stay selected for download");
  await upgraded.popup.saveCurrentGallery();
  assert.equal(Gallery.getSite(upgraded.stored.local, siteKey).records.some((record) => record.url === thumb.url), false,
    "Saving an older gallery drops the sizes it no longer lists");

  // The saved gallery is shown collapsed even when the page cannot be scanned.
  const offline = popupHarness({ local: legacy.sites, session: [] });
  offline.failScan();
  assert.equal(await offline.popup.scanPage(), false);
  assert.deepEqual(listed(offline), [full.url, other.url]);
  assert.deepEqual(Array.from(offline.popup.state.selected), [other.url]);

  // The next page of a paginated gallery (Load entire page) is collapsed too.
  const paged = popupHarness();
  paged.setProfilePages(new Map([
    [`${siteKey}/album`, { links: [`${siteKey}/album2`], images: [{ ...thumb, pageUrl: `${siteKey}/album` }] }],
    [`${siteKey}/album2`, { links: [], images: [{ ...full, pageUrl: `${siteKey}/album2` }] }]
  ]), `${siteKey}/album`);
  await paged.popup.scanPage();
  paged.popup.state.selected.add(thumb.url);
  await paged.popup.collectGallery();
  assert.deepEqual(paged.fetchedPages, [`${siteKey}/album2`]);
  assert.deepEqual(listed(paged), [full.url]);
  assert.equal(paged.popup.state.selected.has(full.url), true);

  // Adapter records and videos have their own identity rules.
  const adapters = popupHarness();
  const story = { ...thumb, identityKey: "instagram:1", sourceProvider: "instagram" };
  const clip = { ...thumb, url: "https://cdn.test/uploads/clip-640x360.jpg", mediaType: "video" };
  const poster = { ...thumb, url: "https://cdn.test/uploads/clip.jpg" };
  adapters.setImages([story, full, clip, poster]);
  await adapters.popup.scanPage();
  assert.deepEqual(listed(adapters), [story.url, full.url, clip.url, poster.url]);
}

// "Load entire page" in Page actions: when it can run, and that only one long scan runs at a time.
async function checkLoadEntirePage() {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 1));
  const harness = popupHarness();
  const { popup, elements } = harness;
  const button = elements.get("load-entire-page-button");
  const stop = elements.get("stop-gallery-button");
  const panel = elements.get("collection-actions-panel");
  popup.wireEvents();
  popup.renderImages();
  assert.equal(button.disabled, true, "Nothing can be loaded before a page was scanned");
  assert.match(button.title, /normal web page/);
  await popup.collectGallery();
  assert.equal(harness.scrolls, 0);

  // Disabled while another scan works.
  let release;
  const started = harness.delayScan(new Promise((resolve) => { release = resolve; }));
  const scanning = popup.scanPage();
  await started;
  popup.renderImages();
  assert.equal(button.disabled, true);
  release();
  assert.equal(await scanning, true);
  assert.equal(button.disabled, false, "A scanned page can be loaded in full");
  assert.match(button.title, /Scroll the page to its end.*Next links/);
  assert.equal(stop.hidden, true);

  // Every notice shown from here on, to check the run stays quiet.
  const notices = [];
  const noticeText = elements.get("notice-text");
  let noticeValue = "";
  Object.defineProperty(noticeText, "textContent", {
    get() { return noticeValue; },
    set(value) { noticeValue = value; notices.push(value); }
  });

  panel.showPopover();
  const loading = button.listeners.get("click")();
  assert.equal(panel.popoverOpen, false, "Starting closes Page actions");
  assert.equal(button.disabled, true, "It cannot be started twice");
  assert.match(button.title, /already being loaded/);
  assert.equal(stop.hidden, false, "The run can be stopped from the toolbar");
  assert.match(elements.get("gallery-status").textContent, /^Loading the entire page on gallery\.test/);
  assert.equal(elements.get("refresh-media-button").hidden, true);
  assert.equal(elements.get("download-button").disabled, true, "Downloads wait for the run to finish");
  await settle();
  const scrollsBeforeSecondStart = harness.scrolls;
  await popup.collectGallery();
  assert.equal(harness.scrolls, scrollsBeforeSecondStart, "A second start is ignored while one runs");
  await loading;
  assert.equal(popup.state.images.length, 3, "Scrolled and Next-page media were collected");
  assert.equal(harness.fetchedPages.length, 1);
  assert.equal(button.disabled, false);
  assert.equal(stop.hidden, true);
  assert.equal(elements.get("gallery-status").textContent, "gallery.test", "The status line returns to the website");
  assert.match(notices.at(-1), /Kept 3 media from 2 pages/);
  assert.equal(notices.some((notice) => /Automatic live updates added/.test(notice)), false,
    "Progress is reported in the status line, not as a notice for every step");

  // Stop works from the toolbar button.
  const stopping = button.listeners.get("click")();
  await settle();
  stop.listeners.get("click")();
  await stopping;
  assert.match(notices.at(-1), /^Scan stopped\./);
  assert.equal(button.disabled, false);
  assert.equal(stop.hidden, true);

  // Pages with their own collector are collected in full by it; the two
  // kinds of long scan never run together.
  const instagram = popupHarness();
  instagram.tab.url = "https://www.instagram.com/alice/";
  instagram.setImages([{ ...photo("first"), pageUrl: instagram.tab.url }]);
  await instagram.popup.scanPage();
  const instagramButton = instagram.elements.get("load-entire-page-button");
  assert.equal(instagramButton.disabled, true);
  assert.match(instagramButton.title, /its own Instagram collector/);
  await instagram.popup.collectGallery();
  assert.equal(instagram.scrolls, 0, "Load entire page does not start on an Instagram page");
  // While an Instagram run is still collecting, the reason is the running scan.
  const running = popupHarness();
  running.tab.url = "https://www.instagram.com/alice/";
  running.setProgress(() => ({ active: true, changed: [], removed: [] }));
  let finish;
  const runStarted = running.delayScan(new Promise((resolve) => { finish = resolve; }));
  const run = running.popup.scanPage();
  await runStarted;
  assert.equal(running.elements.get("stop-gallery-button").hidden, false);
  assert.equal(running.elements.get("load-entire-page-button").disabled, true);
  await running.popup.collectGallery();
  assert.equal(running.scrolls, 0);
  finish();
  await run;

  // The toolbar popup is too small for a long run: it opens the manager tab, which starts it.
  const small = popupHarness(undefined, { href: "moz-extension://test/popup/popup.html" });
  await small.popup.scanPage();
  small.popup.wireEvents();
  assert.equal(small.elements.get("load-entire-page-button").disabled, false);
  small.elements.get("collection-actions-panel").showPopover();
  await small.elements.get("load-entire-page-button").listeners.get("click")();
  assert.equal(small.elements.get("collection-actions-panel").popoverOpen, false);
  assert.deepEqual(
    small.messages.filter((message) => message.type === "OPEN_MANAGER_TAB").map((message) => ({ ...message })),
    [{ type: "OPEN_MANAGER_TAB", sourceTabId: 1, collectGallery: true }]
  );
  assert.equal(small.scrolls, 0, "The popup itself does not scroll the page");

  // Tracker setup reuses this page without a collection.
  const creator = popupHarness(undefined, { href: "moz-extension://test/popup/popup.html?createTracker=1&sourceTabId=1" });
  creator.popup.state.siteKey = siteKey;
  creator.popup.renderImages();
  assert.equal(creator.elements.get("load-entire-page-button").disabled, true);
  assert.match(creator.elements.get("load-entire-page-button").title, /tracker/);
}

// Live updates of a Bunkr album reuse its signed files instead of looking up
// and signing every file again, until the links come close to expiring.
async function checkBunkrLiveReuse() {
  const harness = popupHarness();
  const { popup, tab, scriptCalls, elements } = harness;
  tab.url = "https://bunkr.cr/a/Album123";
  const signedFor = (name, expiresInMs) => ({
    url: `https://mlk-b.cdn.cr/storage/media/${name}.jpg?token=79271aa0626f7230c02f&ex=${Math.floor((Date.now() + expiresInMs) / 1000)}`,
    previewUrl: `https://static.scdn.st/thumbs/${name}.png`, pageUrl: tab.url, filename: `${name}.jpg`,
    mediaType: "image", sourceProvider: "bunkr", identityKey: `bunkr:${name}`,
    sourcePostUrl: `https://bunkr.cr/f/${name}`, width: 0, height: 0
  });
  harness.setImages([signedFor("first", 2 * 3600000), signedFor("second", 2 * 3600000)]);
  const collectorRuns = () => scriptCalls.filter((call) => call.name === "collectFromPage").length;
  const live = { preserveSelection: true, quiet: true, pinnedSource: true, live: true };
  assert.equal(await popup.scanPage(), true);
  assert.equal(collectorRuns(), 1);
  assert.equal(popup.state.images.length, 2);
  popup.state.selected.add(popup.state.images[1].url);
  assert.equal(await popup.scanPage(live), true);
  assert.equal(collectorRuns(), 1, "A live rescan reuses the album's signed files");
  assert.equal(popup.state.images.length, 2);
  assert.deepEqual(Array.from(popup.state.selected), [popup.state.images[1].url], "Selection survives the reuse");
  // A different album on the same mirror is collected.
  tab.url = "https://bunkr.cr/a/Other456";
  assert.equal(await popup.scanPage(live), true);
  assert.equal(collectorRuns(), 2, "Another album is resolved");
  // An explicit scan always resolves the files again.
  harness.setImages([signedFor("first", 5 * 60000), signedFor("second", 2 * 3600000)]);
  assert.equal(await popup.scanPage(), true);
  assert.equal(collectorRuns(), 3, "Refresh always signs again");
  // Links that expire within ten minutes are signed again.
  assert.equal(await popup.scanPage(live), true);
  assert.equal(collectorRuns(), 4, "Links close to expiry are never reused");
  harness.setImages([signedFor("first", 2 * 3600000), signedFor("second", 2 * 3600000)]);
  assert.equal(await popup.scanPage(live), true);
  assert.equal(collectorRuns(), 5);
  assert.match(popup.state.images[0].url, new RegExp(`ex=${Math.floor((Date.now() + 2 * 3600000) / 1000)}`.slice(0, -2)),
    "Newly signed links replace the expiring ones");
  assert.equal(await popup.scanPage(live), true);
  assert.equal(collectorRuns(), 5, "Freshly signed links are reused again");
  // The website's other albums stay in the list with links that expired long
  // ago; they are no reason to sign this album's files again and again.
  popup.state.images.push({ ...signedFor("old", -20 * 3600000), pageUrl: "https://bunkr.cr/a/Yesterday1" });
  assert.equal(await popup.scanPage(live), true);
  assert.equal(collectorRuns(), 5, "Another album's expired links do not count");
  assert.equal(popup.state.images.length, 3, "…and that album stays in the list");
  // Bunkr pages are collected by their own collector, never by Load entire page.
  popup.renderImages();
  assert.equal(elements.get("load-entire-page-button").disabled, true);
  assert.match(elements.get("load-entire-page-button").title, /its own Bunkr collector/);
  await popup.collectGallery();
  assert.equal(harness.scrolls, 0, "Load entire page does not start on a Bunkr page");
}

// Live updates of a Picazor listing, its other pages included, reuse what the
// last run read instead of reading every page again.
async function checkPicazorLiveReuse() {
  const harness = popupHarness();
  const { popup, tab, scriptCalls, elements } = harness;
  tab.url = "https://picazor.com/uk/creator-1";
  const file = (name) => ({
    url: `https://picazor.com/uploads/a/${name}.jpg`, previewUrl: `https://picazor.com/uploads/a/300px_${name}.jpg`,
    pageUrl: tab.url, filename: `${name}.jpg`, mediaType: "image", sourceProvider: "picazor",
    identityKey: `picazor:/uploads/a/${name}.jpg`, sourcePostUrl: "https://picazor.com/uk/creator-1/1", width: 0, height: 0
  });
  harness.setImages([file("first"), file("second")]);
  const collectorRuns = () => scriptCalls.filter((call) => call.name === "collectFromPage").length;
  const live = { preserveSelection: true, quiet: true, pinnedSource: true, live: true };
  assert.equal(await popup.scanPage(), true);
  assert.equal(collectorRuns(), 1);
  assert.equal(popup.state.images.length, 2);
  tab.url = "https://picazor.com/uk/creator-1/page/5";
  assert.equal(await popup.scanPage(live), true);
  assert.equal(collectorRuns(), 1, "Another page of the same listing reuses the files");
  assert.equal(popup.state.images.length, 2);
  tab.url = "https://picazor.com/uk/creator-1/most-liked";
  assert.equal(await popup.scanPage(live), true);
  assert.equal(collectorRuns(), 2, "Another sort order is read again");
  assert.equal(await popup.scanPage(), true);
  assert.equal(collectorRuns(), 3, "Refresh always reads every page again");
  tab.url = "https://picazor.com/uk/creator-2";
  harness.setImages([file("third")]);
  assert.equal(await popup.scanPage({ preserveSelection: true }), true);
  assert.equal(popup.state.images.length, 3);
  assert.equal(elements.get("notice-text").textContent, "Found 1 full-size file on every Picazor page.",
    "The notice counts this creator's files, not the whole collection");
  popup.renderImages();
  assert.equal(elements.get("load-entire-page-button").disabled, true);
  assert.match(elements.get("load-entire-page-button").title, /its own Picazor collector/);
}

// A collection is asked about in one message; afterwards only media whose
// answer can still change is asked about again.
async function checkStatusLookups() {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 1));
  const harness = popupHarness();
  const { popup, statusRequests } = harness;
  const many = Array.from({ length: 2000 }, (_, index) => photo(`many-${index}`));
  harness.setImages(many);
  assert.equal(await popup.scanPage(), true);
  assert.deepEqual(statusRequests, [2000], "One lookup for the whole collection");
  harness.setImages([...many, photo("added")]);
  assert.equal(await popup.scanPage({ preserveSelection: true, quiet: true, pinnedSource: true, live: true }), true);
  assert.deepEqual(statusRequests.slice(1), [1], "A live scan asks only about new media");
  // Queue writes are grouped; one lookup follows, asking only about queued media.
  popup.state.images[0].downloadStatus = "queued";
  popup.state.images[1].downloadStatus = "failed";
  for (let index = 0; index < 5; index += 1) {
    popup.handleDownloadStatusStorageChanges({ [index % 2 ? "downloadQueueState:v1" : "downloadQueueChanges:v1"]: {} }, "local");
  }
  assert.equal(harness.statusTimerCount, 1, "Several queue writes schedule one lookup");
  harness.answerStatuses((index) => index === 0 ? "downloaded" : "new");
  harness.runStatusTimers();
  await settle();
  assert.deepEqual(statusRequests.slice(2), [2], "Only queued and failed media are asked about again");
  assert.equal(popup.state.images[0].downloadStatus, "downloaded");
  // A ledger write (another window, cloud sync) can mark anything as downloaded.
  popup.handleDownloadStatusStorageChanges({ "downloadLedger:v1": {} }, "local");
  harness.runStatusTimers();
  await settle();
  assert.deepEqual(statusRequests.slice(3), [2001]);
  // An explicit scan asks about everything again.
  assert.equal(await popup.scanPage(), true);
  assert.deepEqual(statusRequests.slice(4), [2001]);
  // A big running batch writes only the files that changed.
  const timers = harness.statusTimerCount;
  popup.handleDownloadStatusStorageChanges({ "downloadQueueChanges:v1": {} }, "local");
  assert.equal(harness.statusTimerCount, timers + 1);

  // A live scan during a lookup for everything does not make it useless.
  const live = { preserveSelection: true, quiet: true, pinnedSource: true, live: true };
  const interrupted = async (images) => {
    harness.answerStatuses(() => "downloaded");
    for (const image of popup.state.images) image.downloadStatus = "new";
    let release;
    const started = harness.delayStatuses(new Promise((resolve) => { release = resolve; }));
    popup.handleDownloadStatusStorageChanges({ "downloadLedger:v1": {} }, "local");
    harness.runStatusTimers();
    await started;
    harness.setImages(images);
    assert.equal(await popup.scanPage(live), true);
    release();
    await settle();
    return popup.state.images.filter((image) => image.downloadStatus !== "downloaded").length;
  };
  assert.equal(await interrupted([...many, photo("added")]), 0, "A scan with nothing to ask lets the lookup finish");
  assert.equal(await interrupted([...many, photo("added"), photo("late")]), 0,
    "A scan with new media asks about everything in its place");
}

// A run of a website's collector that failed is not started again by every
// live update; a scan the person asks for always runs.
async function checkFailedCollectorPause() {
  const live = { preserveSelection: true, quiet: true, pinnedSource: true, live: true };
  let later = 0;
  const setup = (context) => { context.Date = class extends Date { static now() { return Date.now() + later; } }; };
  for (const kept of [false, true]) {
    later = 0;
    const harness = popupHarness(undefined, { setup });
    const { popup, tab, elements, scriptCalls } = harness;
    const runs = (name) => scriptCalls.filter((call) => call.name === name).length;
    tab.url = "https://picazor.com/uk/creator-1";
    const file = { ...photo("found"), pageUrl: tab.url, sourceProvider: "picazor", identityKey: "picazor:/found.jpg" };
    harness.setImages([file]);
    harness.failCollector({ message: "boom" });
    let release;
    const started = harness.delayScan(new Promise((resolve) => { release = resolve; }));
    const scanning = popup.scanPage();
    await started;
    if (kept) {
      harness.setProgress(() => ({ active: true, changed: [["k1", file]], removed: [], order: ["k1"] }));
      harness.runProgressTimers();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    release();
    assert.equal(await scanning, true);
    assert.equal(runs("collectFromPage"), 1);
    assert.equal(runs("collectImagesFromPage"), kept ? 0 : 1);
    const warning = elements.get("notice-text").textContent;
    for (let index = 0; index < 3; index += 1) assert.equal(await popup.scanPage(live), true);
    assert.equal(runs("collectFromPage"), 1, "Live updates do not start a failed run again");
    assert.equal(runs("collectImagesFromPage"), kept ? 0 : 4, "The visible page is scanned only when the run left nothing");
    assert.deepEqual(Array.from(popup.state.images, (image) => image.url), [file.url]);
    assert.equal(elements.get("notice-text").textContent, warning);
    assert.equal(await popup.scanPage(), true);
    assert.equal(runs("collectFromPage"), 2, "An explicit scan runs at once");
    later = 6 * 60000;
    assert.equal(await popup.scanPage(live), true);
    assert.equal(runs("collectFromPage"), 3, "Live updates try again after a few minutes");
    harness.failCollector(null);
    tab.url = "https://picazor.com/uk/creator-2";
    assert.equal(await popup.scanPage(live), true);
    assert.equal(runs("collectFromPage"), 4, "Another page is read at once");
    assert.equal(await popup.scanPage(live), true);
    assert.equal(runs("collectFromPage"), 4);
  }
}

// What live updates may put into the notice line and the page label.
async function checkLiveNotices() {
  const live = { preserveSelection: true, quiet: true, pinnedSource: true, live: true };
  const harness = popupHarness();
  const { popup, elements } = harness;
  popup.wireEvents();
  const notice = () => elements.get("notice").hidden ? "" : elements.get("notice-text").textContent;
  const dismiss = () => elements.get("notice-dismiss-button").listeners.get("click")();
  const partly = "Some embedded frames could not be inspected; the main page was scanned.";
  harness.setResultExtras({ warnings: [partly] });
  await popup.scanPage();
  assert.equal(notice(), partly);
  await popup.scanPage(live);
  assert.equal(notice(), partly, "A warning stays visible during automatic updates");
  dismiss();
  await popup.scanPage(live);
  assert.equal(notice(), "", "A dismissed warning does not come back with the next automatic update");
  harness.setResultExtras({ warnings: ["Another warning."] });
  await popup.scanPage(live);
  assert.equal(notice(), "Another warning.", "A new warning is shown");
  await popup.scanPage();
  assert.equal(notice(), "Another warning.", "A scan the person starts reports its warnings again");

  const empty = popupHarness();
  empty.setImages([]);
  empty.popup.wireEvents();
  await empty.popup.scanPage();
  assert.match(empty.elements.get("notice-text").textContent, /^No downloadable media/);
  empty.elements.get("notice-dismiss-button").listeners.get("click")();
  await empty.popup.scanPage(live);
  assert.equal(empty.elements.get("notice").hidden, true, "An empty page is not announced again by every update");

  // A failed scan does not leave the label at what it was doing.
  const failing = popupHarness();
  failing.tab.url = "https://picazor.com/uk/creator-1";
  failing.tab.title = "Creator One";
  failing.failScan();
  assert.equal(await failing.popup.scanPage(), false);
  assert.equal(failing.elements.get("page-label").textContent, "Creator One");
}

// The Sidebar keeps its list when the page changes its address without
// loading, as a manager tab does, and scans the page again.
async function checkSidebarInPageNavigation() {
  const harness = popupHarness(undefined, {
    href: "moz-extension://test/popup/popup.html?sidebar=1",
    setup(context, tab) {
      tab.status = "complete";
      const { setTimeout: scheduled, clearTimeout: cancelled } = context;
      context.setTimeout = (callback, delay) => delay === 0 || delay === 140 ? setTimeout(callback, 0) : scheduled(callback, delay);
      context.clearTimeout = (id) => typeof id === "object" ? clearTimeout(id) : cancelled(id);
      context.browser.windows = { getCurrent: async () => ({ id: tab.windowId }) };
      context.browser.permissions = { contains: async () => true };
    }
  });
  const { popup, tab, scriptCalls } = harness;
  // The Sidebar scans from timers of its own: wait for the scan, not a time.
  const listed = async (count) => {
    for (let turn = 0; turn < 500 && !(popup.state.images.length === count && popup.state.liveCapture); turn += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    assert.equal(popup.state.images.length, count);
    assert.equal(popup.state.liveCapture, true);
  };
  harness.setImages([photo("one"), photo("two")]);
  await popup.initialize();
  await listed(2);
  popup.state.selected.add(photo("two").url);
  const scans = () => scriptCalls.filter((call) => call.name === "collectImagesFromPage").length;
  const before = scans();
  harness.setImages([photo("one"), photo("two"), photo("three")]);
  harness.pushState(`${siteKey}/one/photo/2`);
  assert.equal(popup.state.images.length, 2, "The list stays while the page is scanned again");
  await listed(3);
  assert.equal(scans(), before + 1);
  assert.deepEqual(Array.from(popup.state.selected), [photo("two").url]);

  // The next slide of an Instagram post is the same list.
  tab.url = "https://www.instagram.com/p/AAA/?img_index=1";
  harness.navigate(tab.url);
  assert.equal(popup.state.images.length, 0, "Another page still starts over");
  await popup.scanPage();
  const collected = scriptCalls.length;
  harness.pushState("https://www.instagram.com/p/AAA/?img_index=2");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(popup.state.images.length, 3);
  assert.equal(popup.state.pageUrl, tab.url);
  assert.equal(scriptCalls.length, collected, "The same post is not collected again");
}

// The streams of a page leave the list together with its media.
async function checkStreamsLeaveWithPage() {
  let context;
  const harness = popupHarness(undefined, { setup(value) { context = value; } });
  context.AnyDownloadStreamLauncher = {
    scanTab: async () => ({ candidates: [{ url: "https://cdn.test/live/master.m3u8", kind: "hls" }], media: null })
  };
  await harness.popup.scanPage();
  await harness.popup.refreshStreamStrip();
  assert.equal(harness.popup.state.streams.length, 1);
  harness.navigate("https://elsewhere.test/article");
  assert.equal(harness.popup.state.images.length, 0);
  assert.equal(harness.popup.state.streams.length, 0, "Another website does not show the last page's streams");
}

// What a download or an archive was started with stays, whatever page the
// source tab opens while Firefox asks for access or a setting is saved.
async function checkActionContext() {
  const elsewhere = "https://elsewhere.test/article";
  const session = {};
  const batches = [];
  let harness;
  const start = async (images) => {
    harness = popupHarness(undefined, {
      async reply(message) {
        if (message.type === "CLOUD_LOCAL_WRITE") {
          harness.tab.title = "elsewhere";
          harness.navigate(elsewhere);
          return { ok: true };
        }
        if (message.type === "PERMISSION_FOLLOW_UP") return { ok: true, started: false };
        if (message.type !== "DOWNLOAD_BATCH") return null;
        batches.push(message);
        return { ok: true, queued: message.items.length, failed: 0, total: message.items.length };
      },
      setup(context) {
        context.browser.permissions = { request: async () => true };
        context.browser.tabs.create = async () => ({});
        context.browser.storage.session.set = async (values) => Object.assign(session, values);
      }
    });
    harness.setImages(images);
    await harness.popup.scanPage();
    harness.popup.wireEvents();
    for (const image of harness.popup.state.images) harness.popup.state.selected.add(image.url);
  };
  // Without a title of its own a file is named after the page.
  const untitled = { ...photo("one"), pageTitle: "", pageUrl: "" };
  await start([untitled, photo("two")]);
  harness.popup.state.images[0].pageTitle = "";
  const [redownload] = harness.popup.state.images;
  Object.assign(redownload, { downloadStatus: "downloaded", downloadFingerprint: "again" });
  harness.popup.state.explicitRedownloads.add("again");
  await harness.elements.get("download-button").listeners.get("click")();
  assert.equal(harness.popup.state.pageUrl, "", "The tab opened another website meanwhile");
  assert.equal(batches.length, 1);
  assert.deepEqual([batches[0].pageUrl, batches[0].pageTitle, batches[0].incognito], [`${siteKey}/one`, "one", false]);
  assert.deepEqual(Array.from(batches[0].items, (item) => item.filename), ["one-0001-one.jpg", "two-0002-two.jpg"],
    "Names and files are those of the click, a chosen repeat download included");

  await start([photo("one"), photo("two")]);
  harness.popup.state.images[0].pageTitle = "";
  await harness.elements.get("archive-footer-button").listeners.get("click")();
  const [job] = Object.values(session);
  assert.deepEqual([job.pageUrl, job.pageTitle, job.incognito], [`${siteKey}/one`, "one", false]);
  assert.deepEqual(Array.from(job.items, (item) => item.filename), ["one-0001-one.jpg", "two-0002-two.jpg"]);
}

// The folder named after a website is never remembered, so every site gets
// its own; a folder the person entered is, whichever action stores it.
async function checkDestinationFolder() {
  const store = {};
  const folders = [];
  let tracked = null;
  const open = async (url) => {
    const harness = popupHarness(undefined, {
      settings: store,
      async reply(message) {
        if (message.type === "CLOUD_LOCAL_WRITE") {
          Object.assign(store, message.values);
          return { ok: true };
        }
        if (message.type === "UPSERT_TRACKER") {
          tracked = { id: "tracker", enabled: true, ...message.tracker };
          return { ok: true, tracker: tracked };
        }
        if (message.type === "GET_TRACKER") return { ok: true, tracker: null };
        if (message.type === "PERMISSION_FOLLOW_UP") return { ok: true, started: false };
        if (message.type !== "DOWNLOAD_BATCH") return null;
        folders.push(message.folder);
        return { ok: true, queued: message.items.length, failed: 0, total: message.items.length };
      },
      setup(context) {
        context.browser.permissions = { request: async () => true };
        context.browser.tabs.create = async () => ({});
      }
    });
    harness.tab.url = url;
    harness.setImages([{ ...photo("file"), pageUrl: url }]);
    await harness.popup.initialize();
    harness.popup.state.selected.add(photo("file").url);
    return harness;
  };
  const input = (harness) => harness.elements.get("folder-input");
  const click = (harness, id) => harness.elements.get(id).listeners.get("click")();

  const first = await open("https://first.test/a");
  assert.equal(input(first).value, "Website media/first.test");
  await click(first, "download-button");
  first.popup.state.images[0].downloadStatus = "new";
  first.popup.state.selected.add(photo("file").url);
  await click(first, "archive-footer-button");
  await first.popup.saveTracker();
  assert.equal(tracked.folder, "Website media/first.test");
  assert.equal("destinationFolder" in store, false, "The website's own folder is not stored");
  input(first).listeners.get("change")();
  assert.equal("destinationFolder" in store, false, "…nor when its field is left unchanged");
  first.tab.url = "https://moved.test/b";
  assert.equal(await first.popup.scanPage(), true);
  assert.equal(input(first).value, "Website media/moved.test", "Another website in the same tab gets its own folder");

  const second = await open("https://second.test/b");
  assert.equal(input(second).value, "Website media/second.test");
  // Typed, but the field has not reported a change: a finished scan leaves it
  // alone, and Download remembers it.
  input(second).value = "Trips/2026";
  await second.popup.scanPage({ preserveSelection: true, quiet: true, pinnedSource: true, live: true });
  assert.equal(input(second).value, "Trips/2026", "A live update does not replace what is being typed");
  await click(second, "download-button");
  assert.deepEqual(folders, ["Website media/first.test", "Trips/2026"]);
  assert.equal(store.destinationFolder, "Trips/2026");
  second.tab.url = "https://moved.test/b";
  assert.equal(await second.popup.scanPage(), true);
  assert.equal(input(second).value, "Trips/2026", "The person's own folder stays on another website");

  const third = await open("https://third.test/c");
  assert.equal(input(third).value, "Trips/2026", "…and in the next manager");
  third.popup.handleSettingsStorageChanges({ destinationFolder: { oldValue: "Trips/2026" } }, "local");
  assert.equal(input(third).value, "Website media/third.test", "Without a stored folder the website's own is back");
}

// The tracker form keeps what is being entered while scans and background
// checks go on, and a new tracker does not start with the manager's Photos only.
async function checkTrackerForm() {
  const live = { preserveSelection: true, quiet: true, pinnedSource: true, live: true };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 1));
  let tracker = {
    id: "tracker", url: `${siteKey}/one`, enabled: true, intervalMinutes: 60, action: "review", downloadInitial: false,
    matching: { includeText: "", excludeText: "" }, notifications: {}, pagination: { mode: "none" }, lastSuccessAt: 1
  };
  const listeners = [];
  const harness = popupHarness(undefined, {
    reply: async (message) => message.type === "GET_TRACKER" ? { ok: true, tracker: tracker && { ...tracker } } : null,
    setup(context) { context.browser.storage.onChanged = { addListener(listener) { listeners.push(listener); } }; }
  });
  const get = (id) => harness.elements.get(id);
  harness.popup.cacheElements();
  get("tracker-interval-select").children = [{ value: "15" }, { value: "60" }, { value: "1440" }];
  await harness.popup.initialize();
  await settle();
  const checked = async () => {
    for (const listener of listeners) listener({ "mediaTrackers:v1": { newValue: [] } }, "local");
    await settle();
  };
  const form = () => [get("tracker-interval-select").value, get("tracker-action-select").value,
    get("tracker-exclude-text-input").value, get("tracker-download-initial-input").checked];
  assert.deepEqual(form(), ["60", "review", "", false]);
  get("tracker-interval-select").value = "1440";
  get("tracker-action-select").value = "download";
  get("tracker-exclude-text-input").value = "advert";
  get("tracker-download-initial-input").checked = true;
  await harness.popup.scanPage(live);
  await settle();
  assert.deepEqual(form(), ["1440", "download", "advert", true], "A live update keeps the edited form");
  tracker = { ...tracker, lastError: "The page did not answer." };
  await checked();
  assert.deepEqual(form(), ["1440", "download", "advert", true], "So does a background check");
  assert.match(get("tracker-status").textContent, /The page did not answer/, "…whose result is still shown");
  tracker = { ...tracker, intervalMinutes: 15 };
  await checked();
  assert.deepEqual(form(), ["15", "review", "", false], "Settings saved in another window do replace the form");

  tracker = null;
  await checked();
  get("tracker-exclude-text-input").value = "advert";
  get("filter-input").value = "lake";
  await checked();
  assert.equal(get("tracker-exclude-text-input").value, "advert", "A page without a tracker keeps the form too");
  assert.equal(get("tracker-include-text-input").value, "lake", "The current search is offered as the text to include");
  get("tracker-include-text-input").value = "forest";
  get("filter-input").value = "sea";
  await checked();
  assert.equal(get("tracker-include-text-input").value, "forest", "A text entered by hand stays");

  for (const existing of [null, { ...tracker, id: "own", url: `${siteKey}/one`, folder: "Own", filenameTemplate: "{filename}",
    filters: { photosOnly: true } }]) {
    const creator = popupHarness(undefined, {
      href: "moz-extension://test/popup/popup.html?createTracker=1&sourceTabId=1",
      settings: { smartFilters: { photosOnly: true, format: "png" } },
      reply: async (message) => message.type === "GET_TRACKER" ? { ok: true, tracker: existing } : null,
      setup(context) { context.browser.tabs.getCurrent = async () => ({ incognito: false }); }
    });
    await creator.popup.initializeTrackerCreator();
    assert.equal(creator.popup.state.smartFilters.photosOnly, Boolean(existing),
      existing ? "A tracker's own Photos only is kept" : "The manager's Photos only is not a new tracker's choice");
    if (!existing) assert.equal(creator.popup.state.smartFilters.format, "png", "Its other filters are");
  }
}

// A save normalizes and serializes only media that changed, and the storage
// change of the page's own save is not compared record by record.
async function checkGallerySaveCost() {
  const harness = popupHarness();
  const { popup, gallery } = harness;
  harness.setImages(Array.from({ length: 300 }, (_, index) => photo(`cost-${index}`)));
  assert.equal(await popup.scanPage(), true);
  await popup.saveCurrentGallery();
  let normalized = 0;
  const normalizeRecord = gallery.normalizeRecord;
  gallery.normalizeRecord = (...args) => {
    normalized += 1;
    return normalizeRecord(...args);
  };
  const saves = () => harness.messages.filter((message) => message.type === "SITE_GALLERY" && message.action === "save");
  const savesBefore = saves().length;
  await popup.saveCurrentGallery();
  assert.equal(normalized, 0, "Unchanged media is not normalized again");
  assert.equal(saves().length, savesBefore, "Nothing changed, nothing is sent");
  popup.state.selected.add(popup.state.images[5].url);
  popup.applyDimensionResult(popup.state.images[7].url, { width: 640, height: 480 });
  await popup.saveCurrentGallery();
  assert.equal(normalized, 2, "Only the selected and the measured media are normalized");
  assert.equal(saves().at(-1).records.length, 2);
  assert.equal(saves().at(-1).summary, true, "The manager asks for a summary reply");

  // The page's own write comes back as a storage change; it is recognized
  // without comparing records.
  normalized = 0;
  const imagesBefore = popup.state.images;
  popup.handleGalleryStorageChanges(galleryChange(harness.stored.local), "local");
  assert.equal(normalized, 0, "The page's own save is not compared again");
  assert.equal(popup.state.images, imagesBefore);
  // A write by another window is compared and shown.
  const other = Gallery.updateSites(harness.stored.local, { siteKey, epoch: 0, records: [photo("from-another-window")] }, Date.now() + 5);
  harness.stored.local = other.sites;
  popup.handleGalleryStorageChanges(galleryChange(harness.stored.local), "local");
  assert.ok(popup.state.images.some((image) => image.url === photo("from-another-window").url));
  gallery.normalizeRecord = normalizeRecord;
}

// Opening the manager: the page collector runs while the saved gallery is
// read, results show before their download status arrives, and the scan
// does not wait for the gallery write.
async function checkOpenPath() {
  const harness = popupHarness();
  const { popup, elements, scriptCalls } = harness;
  harness.setImages([photo("open-1"), photo("open-2")]);
  let releaseGet;
  const getStarted = harness.delayGallery("get", new Promise((resolve) => { releaseGet = resolve; }));
  const scanning = popup.scanPage();
  await getStarted;
  await new Promise((resolve) => setTimeout(resolve, 1));
  assert.ok(scriptCalls.some((call) => call.name === "collectImagesFromPage"),
    "The page collector starts before the saved gallery arrives");
  let releaseStatuses;
  const statusesStarted = harness.delayStatuses(new Promise((resolve) => { releaseStatuses = resolve; }));
  releaseGet();
  await statusesStarted;
  assert.equal(elements.get("image-list").children.length, 2, "Results show while their status is looked up");
  let releaseSave;
  harness.delayGallery("save", new Promise((resolve) => { releaseSave = resolve; }));
  releaseStatuses();
  assert.equal(await scanning, true, "The scan finishes without waiting for the gallery write");
  assert.equal(Gallery.getSite(harness.stored.local, siteKey).records.length, 0, "The write is still running");
  releaseSave();
  await popup.saveCurrentGallery();
  assert.equal(Gallery.getSite(harness.stored.local, siteKey).records.length, 2);
}

// A live rescan that finds the same media keeps the same media objects, so
// their cards, saved form and download status stay cached.
async function checkRescanKeepsMediaObjects() {
  const harness = popupHarness();
  const { popup } = harness;
  harness.setImages([photo("same-1"), photo("same-2")]);
  assert.equal(await popup.scanPage(), true);
  assert.equal(await popup.scanPage({ preserveSelection: true, quiet: true, live: true }), true);
  const before = popup.state.images.slice();
  harness.setImages([photo("same-1"), { ...photo("same-2"), width: 4000, height: 3000 }, photo("same-3")]);
  assert.equal(await popup.scanPage({ preserveSelection: true, quiet: true, live: true }), true);
  assert.equal(popup.state.images[0], before[0], "Unchanged media keeps its object");
  assert.notEqual(popup.state.images[1], before[1], "Changed media gets a new object");
  assert.equal(popup.state.images[1].width, 4000);
  assert.equal(popup.state.images.length, 3);

  // So does an Instagram scan that only reads the page.
  const instagram = popupHarness();
  instagram.tab.url = "https://www.instagram.com/alice/";
  const post = (name, type = "post") => ({ ...photo(name), pageUrl: instagram.tab.url, sourceProvider: "instagram",
    identityKey: `instagram:post:${name}:0`, instagramCollections: [{ type, id: name, owner: "alice" }] });
  instagram.setImages([post("first"), post("second")]);
  const live = { preserveSelection: true, quiet: true, live: true };
  assert.equal(await instagram.popup.scanPage(), true);
  const posts = instagram.popup.state.images.slice();
  const highlight = { ...post("second", "highlight"), width: 10, height: 10 };
  instagram.setImages([post("first"), highlight]);
  assert.equal(await instagram.popup.scanPage(live), true);
  assert.equal(instagram.popup.state.images[0], posts[0], "Unchanged Instagram media keeps its object");
  assert.deepEqual(Array.from(instagram.popup.state.images[1].instagramCollections, (item) => item.type), ["post", "highlight"]);
  assert.equal(instagram.popup.state.images[1].width, posts[1].width, "A page-only scan does not replace what was resolved");

  // Counting the profile's tabs reads each file's collections once.
  let reads = 0;
  for (const image of instagram.popup.state.images) {
    const { instagramCollections } = image;
    Object.defineProperty(image, "instagramCollections", { get() { reads += 1; return instagramCollections; } });
  }
  instagram.popup.updateSummary();
  assert.equal(reads, 2);
  assert.deepEqual(instagram.elements.get("instagram-collection-tabs").children.map((button) => button.textContent),
    ["All (2)", "Posts (2)", "Story (0)", "Highlights (1)"]);
}

async function checkFetch() {
  const context = {
    location: { href: `${siteKey}/one` }, URL, AbortController, TextDecoder, setTimeout, clearTimeout,
    async fetch(url, options) {
      assert.equal(options.credentials, "include");
      assert.equal(options.redirect, "error");
      return new Response("<img src='/full.jpg'>", { headers: { "content-type": "text/html" } });
    }
  };
  const fetchPage = vm.runInNewContext(`(${Gallery.fetchPage.toString()})`, context);
  assert.match((await fetchPage(`${siteKey}/two`, `${siteKey}/one`)).html, /full\.jpg/);
  await assert.rejects(fetchPage("https://other.test/", `${siteKey}/one`), /original website/);
  await assert.rejects(fetchPage(`${siteKey}/two`, `${siteKey}/changed`), /original website/);
  context.fetch = async () => new Response("too large", { headers: { "content-length": "5000000" } });
  await assert.rejects(fetchPage(`${siteKey}/two`, `${siteKey}/one`), /4 MB/);
  context.fetch = async () => new Response(new Uint8Array(4 * 1024 * 1024 + 1));
  await assert.rejects(fetchPage(`${siteKey}/two`, `${siteKey}/one`), /4 MB/);
  context.fetch = async () => new Response("unauthorized", { status: 403 });
  await assert.rejects(fetchPage(`${siteKey}/two`, `${siteKey}/one`), /HTTP 403/);
  // The page is read in the encoding it declares, in the header or in itself.
  const cyrillic = Uint8Array.from([0xd4, 0xee, 0xf2, 0xee]);
  const page = (head) => new Uint8Array([...Buffer.from(head), ...cyrillic]);
  for (const [body, type, expected] of [
    [cyrillic, "text/html; charset=windows-1251", "\u0424\u043e\u0442\u043e"],
    [page('<meta charset="windows-1251">'), "text/html", "\u0424\u043e\u0442\u043e"],
    [Buffer.from("\u0424\u043e\u0442\u043e"), "text/html; charset=no-such-encoding", "\u0424\u043e\u0442\u043e"],
    [Buffer.from("\u0424\u043e\u0442\u043e"), "text/html", "\u0424\u043e\u0442\u043e"]
  ]) {
    context.fetch = async () => new Response(body, { headers: { "content-type": type } });
    assert.ok((await fetchPage(`${siteKey}/two`, `${siteKey}/one`)).html.endsWith(expected), type);
  }
}

function checkScrolling() {
  const root = {
    scrollTop: 0, scrollHeight: 1600, clientHeight: 600,
    scrollTo({ top }) { this.scrollTop = Math.min(1000, top); }
  };
  let clicks = 0;
  let enclosingForm = null;
  let visible = true;
  let moreControls = null;
  const nextLink = {
    href: `${siteKey}/archive/page2`,
    getAttribute(name) { return name === "href" ? "page2" : null; }
  };
  const attributes = {};
  const more = {
    tagName: "BUTTON", className: "",
    textContent: "Load more photos", disabled: false, form: null,
    getAttribute(name) { return attributes[name] || null; },
    closest(selector) { assert.equal(selector, "form"); return enclosingForm; },
    getClientRects() { return visible ? [{}] : []; }, click() { clicks += 1; }
  };
  const scroll = vm.runInNewContext(`(${Gallery.scrollPage.toString()})`, {
    URL,
    location: { href: `${siteKey}/one` }, window: { innerHeight: 600 },
    document: { scrollingElement: root, querySelectorAll(selector) {
      if (!selector.startsWith("button")) return [nextLink];
      if (moreControls) return moreControls;
      return more.tagName === "BUTTON" || (
        selector.includes('.js_see-more[data-get="photos"][data-type="group"]') &&
        more.className === "js_see-more" && attributes["data-get"] === "photos" &&
        attributes["data-type"] === "group"
      ) ? [more] : [];
    } }
  });
  assert.equal(scroll(`${siteKey}/one`, true).bottom, false);
  assert.equal(clicks, 0);
  scroll(`${siteKey}/one`, true);
  assert.equal(scroll(`${siteKey}/one`, true).clickedMore, true);
  assert.equal(clicks, 1);
  more.textContent = "Load more videos";
  assert.equal(scroll(`${siteKey}/one`, true).clickedMore, true, "Video galleries must load their next batch");
  assert.equal(clicks, 2);
  assert.equal(scroll(`${siteKey}/one`, false).nextLinks[0], nextLink.href,
    "Live Next links must retain the browser's resolution of the page's base URL");
  more.form = {};
  assert.equal(scroll(`${siteKey}/one`, true).clickedMore, false, "Collection must never submit a form");
  more.form = null;
  more.tagName = "DIV";
  more.className = "js_see-more";
  more.textContent = " See More ";
  attributes["data-get"] = "photos";
  attributes["data-type"] = "group";
  assert.equal(scroll(`${siteKey}/one`, true).clickedMore, true, "FapFolder uses a JavaScript div for photo pagination");
  assert.equal(clicks, 3);
  enclosingForm = {};
  assert.equal(scroll(`${siteKey}/one`, true).clickedMore, false, "JavaScript controls inside forms must also be skipped");
  enclosingForm = null;
  attributes["aria-disabled"] = "true";
  assert.equal(scroll(`${siteKey}/one`, true).clickedMore, false);
  delete attributes["aria-disabled"];
  visible = false;
  assert.equal(scroll(`${siteKey}/one`, true).clickedMore, false);
  visible = true;
  assert.equal(scroll(`${siteKey}/one`, false).clickedMore, false, "The caller's load-more limit must still apply");
  more.className = "";
  assert.equal(scroll(`${siteKey}/one`, true).clickedMore, false, "Unrecognized divs must not be clicked based only on text");
  more.className = "js_see-more";
  attributes["data-get"] = "members";
  assert.equal(scroll(`${siteKey}/one`, true).clickedMore, false, "Only the known photo-pagination action is supported");
  // Every card of a long gallery can have buttons of its own before the control.
  const cardButton = { ...more, textContent: "Like", getAttribute: () => null, form: null };
  more.className = "js_see-more";
  attributes["data-get"] = "photos";
  moreControls = [...Array.from({ length: 700 }, () => cardButton), more];
  assert.equal(scroll(`${siteKey}/one`, true).clickedMore, true, "The control is found after hundreds of other buttons");
  moreControls = null;
  assert.equal(scroll(`${siteKey}/one`, false, true).top, 0, "A complete collection must also visit content above the starting position");
  assert.throws(() => scroll(`${siteKey}/elsewhere`, true), /source page changed/);

  // A Fapello profile links every photo before the link to its next page.
  const fapelloNext = { href: `${fapelloRoot}page-2/`, getAttribute: () => "" };
  const fapelloScroll = vm.runInNewContext(`(${Gallery.scrollPage.toString()})`, {
    URL, location: { href: fapelloRoot, hostname: "ru.fapello.com" }, window: { innerHeight: 600 },
    document: { scrollingElement: { ...root }, querySelectorAll(selector) {
      if (selector.startsWith("button")) return [];
      const links = Array.from({ length: 1200 }, (_unused, index) => ({ href: `${fapelloRoot}${index}/`, getAttribute: () => "" }));
      const part = /^a\[href\*=['"]([^'"]+)['"]\]$/.exec(selector);
      return [...links, fapelloNext].filter((link) => !part || link.href.includes(part[1]));
    } }
  });
  assert.equal(Gallery.fapelloNextPageUrl(Array.from(fapelloScroll(fapelloRoot, false).nextLinks), fapelloRoot), fapelloNext.href);
}

(async () => {
  await checkPopup();
  await checkRefreshMedia();
  await checkInstagramCollectionRefresh();
  await checkInstagramNetworkScope();
  await checkProfileSwitch();
  await checkSelectionDuringScan();
  await checkProgressiveScan();
  await checkSavedCollectionView();
  await checkFixedPageLimit();
  await checkAutomaticLargeCollection();
  await checkFapelloPagination();
  await checkPhotoStory();
  await checkUndoAndFilteredScan();
  await checkFirstScanDefaults();
  await checkSizeVariants();
  await checkLoadEntirePage();
  await checkBunkrLiveReuse();
  await checkPicazorLiveReuse();
  await checkStatusLookups();
  await checkFailedCollectorPause();
  await checkLiveNotices();
  await checkSidebarInPageNavigation();
  await checkStreamsLeaveWithPage();
  await checkActionContext();
  await checkDestinationFolder();
  await checkTrackerForm();
  await checkGallerySaveCost();
  await checkOpenPath();
  await checkRescanKeepsMediaObjects();
  await checkFetch();
  checkScrolling();
  const stoppable = popupHarness();
  await stoppable.popup.scanPage();
  const collecting = stoppable.popup.collectGallery();
  await new Promise((resolve) => setTimeout(resolve, 1));
  stoppable.popup.stopGalleryCollection();
  await collecting;
  assert.ok(stoppable.popup.state.images.length > 0);
  assert.match(stoppable.elements.get("notice-text").textContent, /Scan stopped/);
  assert.ok(stoppable.scrolls < 10, "Stop must end automatic scrolling promptly");
  console.log("All saved-gallery and collection checks passed.");
  require("./support/finished.cjs")();
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
