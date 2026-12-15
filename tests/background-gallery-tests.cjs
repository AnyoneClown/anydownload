"use strict";

// The background's saved-gallery storage: which records each request reads
// and writes, eviction, index repair, and the move from the old single array.
const assert = require("node:assert/strict");
const Gallery = require("./support/gallery-reference.cjs");
const { loadBackground } = require("./support/load-background.cjs");

const INDEX = Gallery.INDEX_KEY;
const LEGACY = Gallery.LEGACY_STORAGE_KEY;
const keyFor = Gallery.storageKeyForSite;
const SITE = "https://gallery.test";
const OTHER = "https://other.test";
const site = (number) => `https://site${number}.test`;
const copy = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const bytesOf = (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
const photo = (siteKey, name, extra = {}) => ({
  url: `https://cdn.test/${name}.jpg`, pageUrl: `${siteKey}/${name}`, pageTitle: name, selected: true, ...extra
});
const heavyRecords = (siteKey, kilobytes) => Array.from({ length: kilobytes }, (_, index) =>
  photo(siteKey, `heavy-${index}`, { alt: "a".repeat(450), filename: `${"f".repeat(250)}.jpg` }));

// The download queue's and the trackers' own records, which the background
// reads when it starts; they are not gallery data, so the call log leaves
// them out.
const QUEUE_KEYS = new Set(["downloadQueueState:v1", "downloadQueueHistory:v1", "downloadSession:v1",
  "mediaTrackers:v1", "trackerReviewItems:v1"]);

// A storage area that records every call. `listKeys: false` is Firefox
// 140-142, which has no storage.getKeys().
function storageArea(initial = {}, { listKeys = true } = {}) {
  const data = copy(initial);
  const calls = [];
  const failures = [];
  const attempt = (operation, keys) => {
    if (!keys || !keys.every((key) => QUEUE_KEYS.has(key))) {
      calls.push({ operation, keys });
    }
    const position = failures.findIndex((failure) => failure.operation === operation && failure.matches(keys));
    if (position >= 0) {
      failures.splice(position, 1);
      throw new Error(`Synthetic ${operation} failure`);
    }
  };
  const area = {
    async get(keys) {
      attempt("get", keys === null ? null : [].concat(keys));
      const names = keys === null ? Object.keys(data) : [].concat(keys);
      return Object.fromEntries(names.filter((name) => Object.hasOwn(data, name)).map((name) => [name, copy(data[name])]));
    },
    async set(values) {
      attempt("set", Object.keys(values));
      Object.assign(data, copy(values));
    },
    async remove(keys) {
      attempt("remove", [].concat(keys));
      for (const key of [].concat(keys)) delete data[key];
    }
  };
  if (listKeys) {
    area.getKeys = async () => {
      attempt("getKeys", null);
      return Object.keys(data);
    };
  }
  return {
    area, data, calls,
    of(operation) { return calls.filter((call) => call.operation === operation).map((call) => call.keys); },
    forget() { calls.length = 0; },
    failNext(operation, matches = () => true) { failures.push({ operation, matches }); },
    galleryKeys() { return Object.keys(data).filter((key) => key.startsWith(Gallery.SITE_KEY_PREFIX)).sort(); }
  };
}

// One evaluation of the background script. Passing the same storage areas to
// a second harness is Firefox restarting the background.
function background(local = storageArea(), session = storageArea()) {
  const listeners = { message: [], installed: [], startup: [] };
  const errors = [];
  const event = (list) => ({ addListener(listener) { if (list) list.push(listener); } });
  const browser = {
    action: { async setBadgeBackgroundColor() {}, async setBadgeText() {} },
    alarms: { create() {}, async clear() { return true; }, async getAll() { return []; }, onAlarm: event() },
    downloads: { onChanged: event(), async search() { return []; } },
    menus: { create(_details, callback) { if (callback) callback(); }, async removeAll() {}, onClicked: event() },
    notifications: { async create() {}, async clear() {}, onClicked: event() },
    runtime: {
      lastError: null, getURL: (value) => `moz-extension://anydownload/${value}`,
      onInstalled: event(listeners.installed), onStartup: event(listeners.startup), onMessage: event(listeners.message)
    },
    storage: { local: local.area, session: session.area },
    tabs: { async query() { return []; }, onRemoved: event(), onUpdated: event() }
  };
  // Cloud sync reads its own state when it starts; these checks count the
  // gallery's storage calls, so the background runs without it.
  loadBackground({
    browser,
    globals: { console: { ...console, error: (...args) => errors.push(args) } },
    overrides: { AnyDownloadCloudRuntime: null }
  });
  assert.equal(listeners.message.length, 1);
  return {
    local, session, errors,
    // The answer is copied out of the background's realm so deep comparisons work.
    async send(message) {
      return copy(await listeners.message[0](copy({ type: "SITE_GALLERY", ...message }),
        { url: "moz-extension://anydownload/popup/popup.html" }));
    },
    async save(siteKey, records, extra = {}) {
      return this.send({ action: "save", siteKey, epoch: 0, records, ...extra });
    },
    async installed() { await Promise.all(listeners.installed.map((listener) => listener())); },
    async startup() { await Promise.all(listeners.startup.map((listener) => listener())); }
  };
}

function assertIndexMatchesRecords(store, label) {
  const index = store.data[INDEX];
  assert.ok(Gallery.normalizeIndex(index), `${label}: the index is valid`);
  assert.deepEqual(index.map((entry) => keyFor(entry.siteKey)).sort(), store.galleryKeys(), `${label}: one entry per stored gallery`);
  for (const entry of index) {
    const gallery = store.data[keyFor(entry.siteKey)];
    assert.deepEqual(entry, { siteKey: entry.siteKey, updatedAt: gallery.updatedAt, bytes: bytesOf(gallery) }, `${label}: ${entry.siteKey}`);
  }
}

async function checkReadsAndWrites() {
  for (const listKeys of [true, false]) {
    const local = storageArea({ unrelated: 1, "ignoredImage:x": 2 }, { listKeys });
    const session = storageArea({}, { listKeys });
    const app = background(local, session);
    assert.deepEqual(local.calls.concat(session.calls), [], "Loading the background reads no gallery data");

    let saved = await app.save(SITE, [photo(SITE, "one")]);
    assert.deepEqual([saved.ok, saved.stale, saved.gallery.records.length], [true, false, 1]);
    assert.deepEqual(local.of("set"), [[keyFor(SITE), INDEX]], "A save writes the site's record and the index in one call");
    assert.deepEqual(local.of("remove"), []);
    assert.deepEqual(local.of("get"), listKeys ? [[LEGACY], [keyFor(SITE), INDEX]] : [[LEGACY], [keyFor(SITE), INDEX], null],
      "The first save checks for the old record once; without key listing a missing index costs one full read");
    assert.equal(local.of("getKeys").length, listKeys ? 1 : 0);
    assert.deepEqual(local.data[keyFor(SITE)], saved.gallery, "The record is exactly the normalized gallery");
    assertIndexMatchesRecords(local, "first save");

    local.forget();
    await app.save(OTHER, [photo(OTHER, "two")]);
    saved = await app.save(SITE, [photo(SITE, "three")]);
    assert.equal(saved.gallery.records.length, 2);
    assert.deepEqual(local.of("get"), [[keyFor(OTHER), INDEX], [keyFor(SITE), INDEX]], "Later saves read only their site and the index");
    assert.deepEqual(local.of("set"), [[keyFor(OTHER), INDEX], [keyFor(SITE), INDEX]]);
    assert.deepEqual(local.of("getKeys").concat(local.of("remove")), [], "The index is checked against the keys once per background start");
    assertIndexMatchesRecords(local, "three saves");
    assert.deepEqual(local.data[INDEX].map((entry) => entry.siteKey), [SITE, OTHER], "Most recently saved first");

    local.forget();
    const read = await app.send({ action: "get", siteKey: SITE });
    assert.deepEqual(read.gallery, local.data[keyFor(SITE)]);
    assert.deepEqual(local.calls, [{ operation: "get", keys: [keyFor(SITE)] }], "A read touches the site's own record and nothing else");
    assert.deepEqual((await app.send({ action: "get", siteKey: site(404) })).gallery,
      { siteKey: site(404), epoch: 0, profileKey: "", updatedAt: 0, records: [], trimmed: false });
    assert.deepEqual(local.of("set").concat(local.of("remove")), [], "Reading an unknown site stores nothing");

    // A stale epoch reads its record and the index and writes nothing at all.
    local.forget();
    const before = copy(local.data);
    const stale = await app.save(SITE, [photo(SITE, "stale")], { epoch: 5 });
    assert.deepEqual([stale.ok, stale.stale, stale.gallery.records.length], [true, true, 2]);
    assert.deepEqual(local.calls, [{ operation: "get", keys: [keyFor(SITE), INDEX] }]);
    assert.deepEqual(local.data, before);

    // Clear keeps the record as an empty gallery with the next epoch.
    local.forget();
    const cleared = await app.send({ action: "clear", siteKey: SITE, profileKey: "instagram:alice" });
    assert.deepEqual([cleared.gallery.epoch, cleared.gallery.records.length, cleared.gallery.profileKey], [1, 0, "instagram:alice"]);
    assert.deepEqual(local.of("set"), [[keyFor(SITE), INDEX]]);
    assert.deepEqual(local.of("remove"), []);
    assert.equal((await app.save(SITE, [photo(SITE, "old-tab")])).stale, true, "A stale tab cannot bring a cleared gallery back");
    assert.equal((await app.save(SITE, [photo(SITE, "new")], { epoch: 1 })).stale, false);
    assert.equal(local.data[OTHER], undefined);
    assert.equal(local.data[keyFor(OTHER)].records.length, 1, "Clearing one site leaves the others alone");
    assertIndexMatchesRecords(local, "after clear");

    // The manager asks for a summary instead of the whole gallery back.
    const summary = await app.save(SITE, [photo(SITE, "four")], { summary: true, epoch: 1 });
    const written = local.data[keyFor(SITE)];
    assert.deepEqual(summary, { ok: true, stale: false, trimmed: false, epoch: 1, updatedAt: written.updatedAt, count: 2 });
    assertIndexMatchesRecords(local, "summary save");
    const staleSummary = await app.save(SITE, [photo(SITE, "five")], { summary: true, epoch: 7 });
    assert.deepEqual([staleSummary.stale, staleSummary.gallery.records.length], [true, 2], "A stale save still returns the gallery");

    // Requests are still validated first and never reach storage when invalid.
    local.forget();
    assert.deepEqual(await app.send({ action: "drop", siteKey: SITE }), { ok: false, error: "Unknown gallery action." });
    assert.deepEqual(await app.send({ action: "get", siteKey: "about:blank" }),
      { ok: false, error: "A gallery must belong to an HTTP(S) website." });
    assert.deepEqual(local.calls, []);
    // A page address is reduced to its site.
    assert.deepEqual((await app.send({ action: "get", siteKey: `${SITE}/album?page=2` })).gallery, local.data[keyFor(SITE)]);

    assert.deepEqual(session.of("set").concat(session.of("remove")), [], "Normal galleries never touch session storage");
    assert.deepEqual([local.data.unrelated, local.data["ignoredImage:x"]], [1, 2]);
    assert.equal(Object.hasOwn(local.data, LEGACY), false, "The old record is never written again");
    assert.deepEqual(app.errors, []);
  }
}

async function checkPrivateSeparation() {
  const app = background();
  await app.save(SITE, [photo(SITE, "normal")]);
  assert.equal((await app.send({ action: "get", siteKey: SITE, incognito: true })).gallery.records.length, 0,
    "Normal galleries do not appear in private windows");
  await app.save(SITE, [photo(SITE, "private")], { incognito: true });
  assert.doesNotMatch(JSON.stringify(app.local.data), /private\.jpg/);
  assert.doesNotMatch(JSON.stringify(app.session.data), /normal\.jpg/);
  assert.deepEqual(app.session.of("set"), [[keyFor(SITE), INDEX]]);
  assert.deepEqual(app.local.of("set"), [[keyFor(SITE), INDEX]]);
  await app.send({ action: "clear", siteKey: SITE, incognito: true });
  assert.equal(app.local.data[keyFor(SITE)].records.length, 1, "A private clear leaves the normal gallery");
  assert.equal(app.session.data[keyFor(SITE)].epoch, 1);
  assertIndexMatchesRecords(app.local, "normal");
  assertIndexMatchesRecords(app.session, "private");

  // Requests from several tabs at once are applied one after another.
  const results = await Promise.all([
    app.save(OTHER, [photo(OTHER, "a")]), app.save(OTHER, [photo(OTHER, "b")]),
    app.save(site(3), [photo(site(3), "c")]), app.save(OTHER, [photo(OTHER, "d")], { incognito: true })
  ]);
  assert.ok(results.every((result) => result.ok && !result.stale));
  assert.equal(app.local.data[keyFor(OTHER)].records.length, 2, "Concurrent tabs keep both discoveries");
  assert.equal(app.session.data[keyFor(OTHER)].records.length, 1);
  assertIndexMatchesRecords(app.local, "after concurrent saves");
}

async function checkEviction() {
  for (const listKeys of [true, false]) {
    // By count.
    const app = background(storageArea({}, { listKeys }));
    for (let number = 0; number < Gallery.MAX_SITES; number += 1) {
      await app.save(site(number), [photo(site(number), "p")]);
    }
    assert.equal(app.local.galleryKeys().length, Gallery.MAX_SITES);
    await app.save(site(0), [photo(site(0), "refreshed")]);
    app.local.forget();
    const saved = await app.save(site(100), [photo(site(100), "new")]);
    assert.equal(saved.ok, true);
    assert.deepEqual(app.local.of("remove"), [[keyFor(site(1))]], "The least recently updated gallery's record is removed");
    assert.deepEqual(app.local.of("set"), [[keyFor(site(100)), INDEX]]);
    assert.deepEqual(app.local.of("get"), [[keyFor(site(100)), INDEX]], "Eviction reads no other gallery");
    assert.equal(app.local.galleryKeys().length, Gallery.MAX_SITES);
    assert.equal(Object.hasOwn(app.local.data, keyFor(site(1))), false);
    assert.equal(app.local.data[keyFor(site(0))].records.length, 2);
    assertIndexMatchesRecords(app.local, "after eviction by count");
    assert.equal((await app.send({ action: "get", siteKey: site(1) })).gallery.records.length, 0);

    // By total size: the saved gallery always stays, then the most recent that fit.
    const sized = background(storageArea({}, { listKeys }), storageArea({}, { listKeys }));
    for (const incognito of [false, true]) {
      const store = incognito ? sized.session : sized.local;
      await sized.save(site(1), [photo(site(1), "small")], { incognito });
      for (const number of [2, 3, 4]) {
        await sized.save(site(number), heavyRecords(site(number), 1400), { incognito });
      }
      assert.equal(store.galleryKeys().length, 3, "Three large galleries no longer fit beside each other");
      assert.deepEqual(store.data[INDEX].map((entry) => entry.siteKey), [site(4), site(3), site(1)],
        "The oldest large gallery went; the small older one still fits");
      store.forget();
      const big = await sized.save(site(5), heavyRecords(site(5), 2500), { incognito });
      assert.equal(big.gallery.records.length, 2500);
      assert.deepEqual(store.of("remove"), [[keyFor(site(3))]]);
      assert.deepEqual(store.data[INDEX].map((entry) => entry.siteKey), [site(5), site(4), site(1)]);
      assert.ok(store.data[INDEX].reduce((total, entry) => total + entry.bytes, 0) <= Gallery.MAX_BYTES);
      assertIndexMatchesRecords(store, "after eviction by size");
    }
    assert.deepEqual(sized.local.galleryKeys(), sized.session.galleryKeys());
    assert.deepEqual(app.errors.concat(sized.errors), []);
  }
}

async function checkInterruptedSave() {
  // The write fails after evicted records were removed: the gallery being
  // saved keeps its previous content, and the next save puts the index right.
  for (const listKeys of [true, false]) {
    const local = storageArea({}, { listKeys });
    const app = background(local);
    for (let number = 0; number < Gallery.MAX_SITES; number += 1) {
      await app.save(site(number), [photo(site(number), "p")]);
    }
    local.failNext("set");
    const failed = await app.save(site(100), [photo(site(100), "new")]);
    assert.deepEqual(failed, { ok: false, error: "Synthetic set failure" });
    assert.equal(Object.hasOwn(local.data, keyFor(site(100))), false);
    assert.equal(local.data[INDEX].length, Gallery.MAX_SITES, "The index still lists the removed gallery");
    assert.equal(local.galleryKeys().length, Gallery.MAX_SITES - 1);

    const retried = await app.save(site(100), [photo(site(100), "new")]);
    assert.equal(retried.gallery.records.length, 1);
    assertIndexMatchesRecords(local, "after the retry");
    assert.equal(local.galleryKeys().length, Gallery.MAX_SITES);

    // A failed write for an existing gallery loses nothing either.
    const kept = copy(local.data[keyFor(site(5))]);
    local.failNext("set");
    assert.equal((await app.save(site(5), [photo(site(5), "lost")])).ok, false);
    assert.deepEqual(local.data[keyFor(site(5))], kept);
    assert.equal((await app.save(site(5), [photo(site(5), "second-try")])).gallery.records.length, 2);
    assertIndexMatchesRecords(local, "after a failed write");
  }
}

async function checkIndexRepair() {
  const gallery = (siteKey, updatedAt, name = "p") => Gallery.normalizeSite({ siteKey, updatedAt, records: [photo(siteKey, name)] });
  const entry = (value) => ({ siteKey: value.siteKey, updatedAt: value.updatedAt, bytes: bytesOf(value) });
  const stored = () => ({
    [keyFor(site(1))]: gallery(site(1), 10), [keyFor(site(2))]: gallery(site(2), 20), [keyFor(site(3))]: gallery(site(3), 30)
  });

  for (const listKeys of [true, false]) {
    // Missing and damaged indexes are rebuilt from the records that exist.
    for (const damaged of [undefined, "text", { sites: [] }, [{ siteKey: site(1) }], [null]]) {
      const local = storageArea({ ...stored(), ...(damaged === undefined ? {} : { [INDEX]: damaged }), "ignoredImage:x": 1 }, { listKeys });
      const app = background(local);
      assert.equal((await app.send({ action: "get", siteKey: site(2) })).gallery.records.length, 1, "Reads never need the index");
      local.forget();
      await app.save(site(4), [photo(site(4), "new")]);
      assert.deepEqual(local.data[INDEX].map((item) => item.siteKey), [site(4), site(3), site(2), site(1)], JSON.stringify(damaged));
      assertIndexMatchesRecords(local, "rebuilt index");
      assert.deepEqual(local.of("get"), listKeys
        ? [[keyFor(site(4)), INDEX], [keyFor(site(1)), keyFor(site(2)), keyFor(site(3))]]
        : [[keyFor(site(4)), INDEX], null], "Key listing reads only galleries; older Firefox reads the area once");
      local.forget();
      await app.save(site(4), [photo(site(4), "again")]);
      assert.deepEqual(local.of("get"), [[keyFor(site(4)), INDEX]], "A repaired index is trusted again");
      assert.deepEqual(local.of("getKeys"), []);
    }

    // A record the index does not know (its index write was lost) and an entry
    // whose record is gone (eviction was cut short), plus unreadable records.
    const lost = storageArea({
      ...stored(),
      [INDEX]: [entry(gallery(site(1), 10)), entry(gallery(site(9), 5))],
      [keyFor(site(7))]: "garbage", "siteGallery:v2:junk": gallery(site(8), 1)
    }, { listKeys });
    const app = background(lost);
    await app.save(site(1), [photo(site(1), "more")]);
    if (listKeys) {
      assert.deepEqual(lost.data[INDEX].map((item) => item.siteKey), [site(1), site(3), site(2)],
        "The first save after a background start reconciles the index with the stored keys");
      assert.deepEqual(lost.of("remove"), [[keyFor(site(7)), "siteGallery:v2:junk"]], "Unreadable records are removed");
      assert.deepEqual(lost.of("get").at(-1).slice().sort(),
        [keyFor(site(2)), keyFor(site(3)), keyFor(site(7)), "siteGallery:v2:junk"].sort(), "Only untracked records are read");
      assertIndexMatchesRecords(lost, "reconciled index");
    } else {
      // Firefox 140-142 cannot list keys cheaply, so a valid index is trusted
      // until a save touches a record it does not list.
      assert.deepEqual(lost.of("get"), [[LEGACY], [keyFor(site(1)), INDEX]]);
      lost.forget();
      await app.save(site(2), [photo(site(2), "untracked")]);
      assert.deepEqual(lost.of("get"), [[keyFor(site(2)), INDEX], null], "Saving an untracked gallery rebuilds the index");
      assert.deepEqual(lost.data[INDEX].map((item) => item.siteKey), [site(2), site(1), site(3)]);
      assert.deepEqual(lost.of("remove"), [[keyFor(site(7)), "siteGallery:v2:junk"]]);
      assertIndexMatchesRecords(lost, "rebuilt after an untracked save");
    }
    assert.equal(lost.data[keyFor(site(2))].records.length, listKeys ? 1 : 2);
    assert.equal(lost.data[keyFor(site(3))].records.length, 1, "No gallery is lost while the index is repaired");

    // An unreadable value under the site's own key reads as empty and is replaced.
    const broken = storageArea({ [keyFor(SITE)]: { siteKey: OTHER, records: [photo(OTHER, "foreign")] }, [INDEX]: [] }, { listKeys });
    const repaired = background(broken);
    assert.equal((await repaired.send({ action: "get", siteKey: SITE })).gallery.records.length, 0);
    assert.equal((await repaired.save(SITE, [photo(SITE, "fresh")])).gallery.records.length, 1);
    assert.equal(broken.data[keyFor(SITE)].siteKey, SITE);
    assertIndexMatchesRecords(broken, "replaced record");

    // More records than the limit (leaked by an older fault) are evicted, not kept forever.
    const leaked = storageArea(Object.fromEntries(Array.from({ length: 26 }, (_, number) =>
      [keyFor(site(number)), gallery(site(number), number)])), { listKeys });
    await background(leaked).save(site(100), [photo(site(100), "new")]);
    assert.equal(leaked.galleryKeys().length, Gallery.MAX_SITES);
    assert.equal(Object.hasOwn(leaked.data, keyFor(site(6))), false);
    assert.equal(Object.hasOwn(leaked.data, keyFor(site(7))), true);
    assertIndexMatchesRecords(leaked, "after evicting leaked records");
  }
}

async function checkMigration() {
  const legacyFor = (label) => {
    let sites = [];
    sites = Gallery.updateSites(sites, { siteKey: SITE, epoch: 0, records: [photo(SITE, `${label}-one`), photo(SITE, `${label}-two`)] }, 100).sites;
    sites = Gallery.updateSites(sites, { siteKey: OTHER, epoch: 0, records: [photo(OTHER, `${label}-other`)] }, 200).sites;
    sites = Gallery.updateSites(sites, { siteKey: OTHER, action: "clear" }, 300).sites;
    return copy(sites);
  };

  for (const listKeys of [true, false]) {
    const local = storageArea({ [LEGACY]: legacyFor("normal"), "downloadLedger:v1": { entries: [] } }, { listKeys });
    const session = storageArea({ [LEGACY]: legacyFor("private") }, { listKeys });
    const app = background(local, session);
    assert.deepEqual(local.calls.concat(session.calls), [], "Nothing is migrated before it is needed");

    // The first request in an area moves that area only.
    const read = await app.send({ action: "get", siteKey: SITE });
    assert.deepEqual(read.gallery, Gallery.getSite(legacyFor("normal"), SITE), "A read returns the gallery the old record held");
    assert.deepEqual(local.of("set"), [[INDEX, keyFor(OTHER), keyFor(SITE)]], "All sites and the index are written in one call");
    assert.deepEqual(local.of("remove"), [[LEGACY]], "The old record is removed after the new ones exist");
    assert.ok(local.calls.findIndex((call) => call.operation === "set") < local.calls.findIndex((call) => call.operation === "remove"));
    assert.equal(local.of("get").filter((keys) => keys === null).length, listKeys ? 0 : 1);
    assert.deepEqual(Object.keys(local.data).sort(), ["downloadLedger:v1", INDEX, keyFor(OTHER), keyFor(SITE)].sort());
    assert.deepEqual(local.data[keyFor(OTHER)], Gallery.getSite(legacyFor("normal"), OTHER));
    assert.equal(local.data[keyFor(OTHER)].epoch, 1);
    assertIndexMatchesRecords(local, "migrated normal area");
    assert.deepEqual(session.calls, [], "The private area is not touched by a normal request");
    assert.deepEqual(session.data, { [LEGACY]: legacyFor("private") });

    // It runs once per background start: later requests do not look again.
    local.forget();
    await app.send({ action: "get", siteKey: OTHER });
    const saved = await app.save(SITE, [photo(SITE, "after")]);
    assert.equal(saved.gallery.records.length, 3);
    assert.equal(local.of("get").some((keys) => keys && keys.includes(LEGACY)), false);
    assert.deepEqual(local.of("getKeys"), [], "A migrated index was built from the stored keys and needs no second check");
    assert.deepEqual(local.of("set"), [[keyFor(SITE), INDEX]]);
    assert.equal((await app.save(OTHER, [photo(OTHER, "stale")])).stale, true, "Epochs survive the move");

    // Private data moves within storage.session.
    const privateRead = await app.send({ action: "get", siteKey: SITE, incognito: true });
    assert.deepEqual(privateRead.gallery.records.map((record) => record.pageTitle), ["private-one", "private-two"]);
    assert.deepEqual(Object.keys(session.data).sort(), [INDEX, keyFor(OTHER), keyFor(SITE)].sort());
    assertIndexMatchesRecords(session, "migrated private area");
    assert.doesNotMatch(JSON.stringify(local.data), /private-/);
    assert.doesNotMatch(JSON.stringify(session.data), /normal-|after\.jpg/);
    assert.equal(local.of("set").length, 1, "Moving private galleries writes nothing to storage.local");

    // A restarted background checks each area with one small read and writes nothing.
    local.forget();
    session.forget();
    const restarted = background(local, session);
    await restarted.send({ action: "get", siteKey: SITE });
    await restarted.send({ action: "get", siteKey: SITE });
    await restarted.send({ action: "get", siteKey: SITE, incognito: true });
    assert.deepEqual(local.calls, [{ operation: "get", keys: [LEGACY] }, { operation: "get", keys: [keyFor(SITE)] },
      { operation: "get", keys: [keyFor(SITE)] }]);
    assert.deepEqual(session.calls, [{ operation: "get", keys: [LEGACY] }, { operation: "get", keys: [keyFor(SITE)] }]);
    assert.deepEqual(app.errors.concat(restarted.errors), []);
  }

  // Browser start and updates move both areas before any request arrives.
  for (const trigger of ["installed", "startup"]) {
    const local = storageArea({ [LEGACY]: legacyFor("normal") });
    const session = storageArea({ [LEGACY]: legacyFor("private") });
    const app = background(local, session);
    await app[trigger]();
    for (const store of [local, session]) {
      assert.deepEqual(Object.keys(store.data).sort(), [INDEX, keyFor(OTHER), keyFor(SITE)].sort(), trigger);
      assertIndexMatchesRecords(store, trigger);
      store.forget();
    }
    assert.match(JSON.stringify(session.data), /private-one/);
    assert.doesNotMatch(JSON.stringify(local.data), /private-/);
    await app[trigger]();
    await app.send({ action: "get", siteKey: SITE });
    await app.send({ action: "get", siteKey: SITE, incognito: true });
    assert.deepEqual(local.calls.concat(session.calls).map((call) => call.keys), [[keyFor(SITE)], [keyFor(SITE)]],
      "Nothing is checked twice in one background lifetime");
    assert.deepEqual(app.errors, []);

    // With nothing to move, the start-up check is one small read per area.
    const empty = background();
    await empty[trigger]();
    for (const store of [empty.local, empty.session]) {
      assert.deepEqual(store.calls, [{ operation: "get", keys: [LEGACY] }]);
    }
    // A storage failure at start-up is reported and retried by the next request.
    const failing = storageArea({ [LEGACY]: legacyFor("normal") });
    failing.failNext("set");
    const recovering = background(failing);
    await recovering[trigger]();
    assert.equal(recovering.errors.length, 1);
    assert.deepEqual(failing.data, { [LEGACY]: legacyFor("normal") });
    assert.equal((await recovering.send({ action: "get", siteKey: SITE })).gallery.records.length, 2);
    assert.equal(Object.hasOwn(failing.data, LEGACY), false);
  }
}

async function checkInterruptedMigration() {
  const legacy = copy(Gallery.updateSites(
    Gallery.updateSites([], { siteKey: SITE, epoch: 0, records: [photo(SITE, "one")] }, 100).sites,
    { siteKey: OTHER, epoch: 0, records: [photo(OTHER, "two")] }, 200
  ).sites);
  const migrated = storageArea({ [LEGACY]: legacy });
  await background(migrated).send({ action: "get", siteKey: SITE });
  const complete = copy(migrated.data);

  for (const listKeys of [true, false]) {
    // The write of the new records fails: the old record is untouched and the request reports the error.
    const failedWrite = storageArea({ [LEGACY]: legacy }, { listKeys });
    failedWrite.failNext("set");
    let app = background(failedWrite);
    assert.deepEqual(await app.send({ action: "get", siteKey: SITE }), { ok: false, error: "Synthetic set failure" });
    assert.deepEqual(failedWrite.data, { [LEGACY]: legacy });
    assert.equal((await app.send({ action: "get", siteKey: SITE })).gallery.records.length, 1, "The next request tries again");
    assert.deepEqual(failedWrite.data, complete);

    // The background stops after the new records were written but before the old one was removed.
    const halfway = storageArea({ [LEGACY]: legacy }, { listKeys });
    halfway.failNext("remove", (keys) => keys.includes(LEGACY));
    app = background(halfway);
    assert.equal((await app.save(SITE, [photo(SITE, "lost")])).ok, false);
    assert.deepEqual(halfway.data, { ...complete, [LEGACY]: legacy }, "Both forms exist; nothing was lost");
    // A new background finds the old record again, writes no gallery a second time, and finishes.
    halfway.forget();
    app = background(halfway);
    const saved = await app.save(SITE, [photo(SITE, "newer")]);
    assert.equal(saved.gallery.records.length, 2);
    assert.deepEqual(halfway.of("set"), [[INDEX], [keyFor(SITE), INDEX]], "The repeated move rewrites only the index");
    assert.equal(Object.hasOwn(halfway.data, LEGACY), false);
    assert.deepEqual(halfway.data[keyFor(OTHER)], complete[keyFor(OTHER)]);
    assertIndexMatchesRecords(halfway, "after the repeated move");

    // An old record that reappears beside newer per-site data never overwrites it.
    const newer = storageArea({ ...copy(halfway.data), [LEGACY]: legacy }, { listKeys });
    app = background(newer);
    assert.equal((await app.send({ action: "get", siteKey: SITE })).gallery.records.length, 2);
    assert.deepEqual(newer.data, halfway.data);

    // Only part of the new records exists and the index is missing.
    const partial = storageArea({ [LEGACY]: legacy, [keyFor(OTHER)]: complete[keyFor(OTHER)] }, { listKeys });
    app = background(partial);
    assert.equal((await app.send({ action: "get", siteKey: OTHER })).gallery.records.length, 1);
    assert.deepEqual(partial.of("set"), [[INDEX, keyFor(SITE)]]);
    assert.deepEqual(partial.data, complete);
  }

  // Malformed old data is discarded without an error.
  for (const damaged of [null, "text", { [SITE]: [] }, [null, { siteKey: "nowhere" }]]) {
    const local = storageArea({ [LEGACY]: damaged });
    const app = background(local);
    assert.equal((await app.save(SITE, [photo(SITE, "fresh")])).gallery.records.length, 1, JSON.stringify(damaged));
    assert.deepEqual(Object.keys(local.data).sort(), [INDEX, keyFor(SITE)].sort());
    assertIndexMatchesRecords(local, "after malformed old data");
  }
}

(async () => {
  await checkReadsAndWrites();
  await checkPrivateSeparation();
  await checkEviction();
  await checkInterruptedSave();
  await checkIndexRepair();
  await checkMigration();
  await checkInterruptedMigration();
  console.log("Background gallery storage checks passed.");
  require("./support/finished.cjs")();
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
