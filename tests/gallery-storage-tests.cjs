"use strict";

// The saved-gallery storage model: one record per website, a small index that
// enforces the limits, and the one-time move from the old single array.
const assert = require("node:assert/strict");
const Gallery = require("./support/gallery-reference.cjs");
const CloudSync = require("../extension/shared/cloud-sync.js");

const INDEX = Gallery.INDEX_KEY;
const keyFor = Gallery.storageKeyForSite;
const site = (number) => `https://site${number}.test`;
const photo = (siteKey, name, extra = {}) => ({
  url: `https://cdn.test/${name}.jpg`, pageUrl: `${siteKey}/${name}`, pageTitle: name,
  selected: true, width: 1200, height: 800, ...extra
});
// About `kilobytes` of stored records for one site.
const heavyRecords = (siteKey, kilobytes, label = "heavy") => Array.from({ length: kilobytes }, (_, index) =>
  photo(siteKey, `${label}-${index}`, { alt: "a".repeat(450), filename: `${"f".repeat(250)}.jpg` }));
const bytesOf = (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
const copy = (value) => JSON.parse(JSON.stringify(value));

// The 1.30.1 implementation, kept here word for word (with its private
// helpers) as the behaviour the per-site layout has to reproduce.
function referenceUpdateSites(sites, message, now) {
  const validProfileKey = (value) => {
    const key = String(value || "");
    return key.length <= 300 && /^(?:instagram|fapello):\S+$/.test(key) ? key : "";
  };
  const current = Gallery.getSite(sites, message.siteKey);
  if (!current) {
    throw new Error("A saved gallery must belong to an HTTP(S) website.");
  }
  if (message.action !== "clear" && message.epoch !== current.epoch) {
    return { sites, gallery: current, stale: true };
  }
  const clearing = message.action === "clear";
  const gallery = Gallery.normalizeSite({
    ...current,
    epoch: clearing ? current.epoch + 1 : current.epoch,
    profileKey: clearing ? validProfileKey(message.profileKey)
      : Gallery.galleryProfileKey(current) || validProfileKey(message.profileKey),
    updatedAt: now,
    records: message.action === "clear" ? [] : [
      ...current.records,
      ...(Array.isArray(message.records) ? message.records.slice(0, Gallery.MAX_ITEMS) : [])
    ]
  });
  const remaining = (Array.isArray(sites) ? sites : []).filter((item) => item && item.siteKey !== gallery.siteKey)
    .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
  const kept = [gallery];
  let bytes = bytesOf(gallery);
  for (const raw of remaining.slice(0, Gallery.MAX_SITES)) {
    const normalized = Gallery.normalizeSite(raw);
    const size = normalized && kept.length < Gallery.MAX_SITES ? bytesOf(normalized) : 0;
    if (normalized && kept.length < Gallery.MAX_SITES && bytes + size <= Gallery.MAX_BYTES) {
      kept.push(normalized);
      bytes += size;
    }
  }
  return { sites: kept, gallery, stale: false };
}

// The storage steps the background performs, on a plain object.
function applyToStore(store, message, now) {
  const storageKey = keyFor(message.siteKey);
  const result = Gallery.updateSite(store[storageKey], message, now);
  if (result.stale) {
    return result;
  }
  const index = Gallery.normalizeIndex(store[INDEX]);
  assert.ok(index || !Object.keys(store).length, "A store with galleries always has a valid index");
  // updateSite measures the gallery without serializing it again.
  assert.equal(result.bytes, bytesOf(result.gallery), "updateSite reports the gallery's exact size");
  const plan = Gallery.planSave(index || [], result.gallery, result.bytes);
  for (const evicted of plan.evicted) {
    delete store[keyFor(evicted)];
  }
  store[storageKey] = result.gallery;
  store[INDEX] = plan.index;
  return result;
}

function galleriesOf(store) {
  return Object.keys(store).filter((key) => key.startsWith(Gallery.SITE_KEY_PREFIX)).map((key) => store[key]);
}

// The array form normalized every other site again on each save, which also
// reset their `trimmed` flag (it only describes the save that set it and is
// recomputed by every read). A site's own record keeps the flag from its last
// save, so other sites are compared as they are read.
function assertStoreMatchesArray(store, sites, label) {
  assert.deepEqual(store[INDEX].map((entry) => entry.siteKey), sites.map((item) => item.siteKey),
    `${label}: the same sites stay, in the same order`);
  assert.equal(galleriesOf(store).length, sites.length, `${label}: no record outlives its index entry`);
  for (const [position, expected] of sites.entries()) {
    const stored = store[keyFor(expected.siteKey)];
    if (position === 0) {
      assert.deepEqual(stored, expected, `${label}: the saved site holds the same gallery`);
    } else {
      assert.deepEqual({ ...stored, trimmed: false }, expected, `${label}: ${expected.siteKey} holds the same gallery`);
    }
    assert.deepEqual(Gallery.storedSite(stored, expected.siteKey), Gallery.getSite(sites, expected.siteKey),
      `${label}: ${expected.siteKey} reads the same`);
    assert.deepEqual(store[INDEX][position],
      { siteKey: expected.siteKey, updatedAt: expected.updatedAt, bytes: bytesOf(stored) },
      `${label}: the index describes the stored gallery`);
  }
}

function checkKeys() {
  assert.equal(keyFor("https://gallery.test"), "siteGallery:v2:https://gallery.test");
  assert.equal(keyFor("https://gallery.test:8443"), "siteGallery:v2:https://gallery.test:8443");
  assert.equal(Gallery.siteKeyFromStorageKey("siteGallery:v2:http://gallery.test"), "http://gallery.test");
  for (const value of ["", "gallery.test", "https://gallery.test/", "https://gallery.test/page", "https://GALLERY.test",
    "https://user:pass@gallery.test", "ftp://gallery.test", "moz-extension://abc", null, undefined, 7, {}]) {
    assert.equal(keyFor(value), "", `${String(value)} is not a site key`);
  }
  for (const value of [INDEX, Gallery.LEGACY_STORAGE_KEY, "siteGallery:v2:", "siteGallery:v2:https://gallery.test/page",
    "siteGallery:v1:https://gallery.test", "ignoredImage:https%3A%2F%2Fgallery.test:x", null, 7]) {
    assert.equal(Gallery.siteKeyFromStorageKey(value), "", `${String(value)} is not a gallery record`);
  }

  // No other feature's keys can be mistaken for a gallery, and the other way round.
  assert.equal(Gallery.LEGACY_STORAGE_KEY, "siteGalleries:v1");
  for (const other of [INDEX, Gallery.LEGACY_STORAGE_KEY, "ignoredImage:", "imageManagerTab:normal", "downloadLedger:v1",
    "downloadQueueState:v1", "downloadSettings:v1", "mediaTrackers:v1", "trackerReviewItems:v1", "cloudSyncState"]) {
    assert.equal(other.startsWith(Gallery.SITE_KEY_PREFIX), false, `${other} is not under the gallery prefix`);
  }
  for (const key of [keyFor(site(1)), INDEX, Gallery.LEGACY_STORAGE_KEY]) {
    assert.equal(key.startsWith("ignoredImage:"), false);
    assert.equal(key.startsWith("cloudSync") || key.startsWith("cloudLogin"), false);
    assert.equal(CloudSync.SETTINGS_KEYS.includes(key), false);
  }
  const ignoreKey = `ignoredImage:${encodeURIComponent(site(1))}:abc`;
  const synced = CloudSync.storageKeys([keyFor(site(1)), INDEX, Gallery.LEGACY_STORAGE_KEY, ignoreKey, "downloadQueueState:v1"]);
  assert.ok(synced.includes(ignoreKey));
  assert.equal(synced.some((key) => /^siteGaller/.test(key)), false, "Cloud sync never reads saved galleries");
}

function checkUpdateEquivalence() {
  const instagram = "https://www.instagram.com";
  const operations = [
    { siteKey: site(1), epoch: 0, records: [photo(site(1), "one", { selected: false })] },
    { siteKey: site(1), epoch: 0, records: [photo(site(1), "two")] },
    // The same picture again with a refreshed address, plus records that must be dropped.
    { siteKey: site(1), epoch: 0, records: [
      photo(site(1), "one", { url: "https://cdn.test/one.jpg?token=refreshed", selected: false }),
      photo(site(2), "cross-site"), { ...photo(site(1), "unsafe"), url: "javascript:alert(1)" }, null, "text"
    ] },
    { siteKey: site(2), epoch: 0, records: [photo(site(2), "other")] },
    { siteKey: site(1), epoch: 3, records: [photo(site(1), "stale")] },
    { siteKey: site(1), action: "clear" },
    { siteKey: site(1), epoch: 0, records: [photo(site(1), "stale-after-clear")] },
    { siteKey: site(1), epoch: 1, records: [photo(site(1), "after-clear")] },
    { siteKey: site(3), epoch: 0, records: "not a list" },
    // Profiles: a save claims an unowned gallery, a clear names the next owner.
    { siteKey: instagram, epoch: 0, profileKey: "instagram:alice", records: [photo(instagram, "alice/")] },
    { siteKey: instagram, epoch: 0, profileKey: "instagram:bob", records: [photo(instagram, "alice/2")] },
    { siteKey: instagram, action: "clear", profileKey: "instagram:bob" },
    { siteKey: instagram, epoch: 1, profileKey: "not a profile", records: [photo(instagram, "bob/")] },
    { siteKey: instagram, action: "clear", profileKey: "bogus" },
    { siteKey: instagram, epoch: 2, records: [photo(instagram, "carol/")] },
    {
      siteKey: site(4), epoch: 0, records: [{
        ...photo(site(4), "video"), mediaType: "video", sourceProvider: "youtube", videoId: "abcdefghijk", itag: 18,
        url: "https://r1.googlevideo.com/videoplayback?secret=123"
      }]
    }
  ];
  // Enough sites to pass the site limit, saved out of order and with equal timestamps.
  for (let number = 10; number < 36; number += 1) {
    operations.push({ siteKey: site(number), epoch: 0, records: [photo(site(number), "first")], now: 1000 + (number % 7) });
  }
  operations.push({ siteKey: site(12), epoch: 0, records: [photo(site(12), "again")] });
  operations.push({ siteKey: site(1), epoch: 1, records: [photo(site(1), "evicted-site-returns")] });
  // Large galleries pass the byte limit; a small old one still fits behind them.
  operations.push({ siteKey: site(40), epoch: 0, records: [photo(site(40), "small")] });
  for (let number = 41; number < 47; number += 1) {
    operations.push({ siteKey: site(number), epoch: 0, records: heavyRecords(site(number), 900 + number) });
  }
  operations.push({ siteKey: site(41), epoch: 0, records: heavyRecords(site(41), 1500, "more") });
  operations.push({ siteKey: site(47), epoch: 0, records: heavyRecords(site(47), 2600) });
  operations.push({ siteKey: site(47), epoch: 0, records: heavyRecords(site(47), 2600, "over-the-site-limit") });
  operations.push({ siteKey: site(46), action: "clear" });

  let sites = [];
  const store = {};
  let evictedByCount = false;
  let evictedByBytes = false;
  let trimmed = false;
  operations.forEach((operation, step) => {
    const { now = 5000 + step, ...message } = operation;
    const expected = referenceUpdateSites(sites, message, now);
    const before = Object.keys(store).length;
    const snapshot = JSON.stringify(store);
    const actual = applyToStore(store, message, now);
    const label = `step ${step} (${message.action || "save"} ${message.siteKey})`;
    assert.equal(actual.stale, expected.stale, `${label}: stale`);
    assert.deepEqual(actual.gallery, expected.gallery, `${label}: gallery`);
    if (expected.stale) {
      assert.equal(JSON.stringify(store), snapshot, `${label}: a stale save changes nothing`);
    } else {
      evictedByCount = evictedByCount || (sites.length === Gallery.MAX_SITES && expected.sites.length === Gallery.MAX_SITES &&
        !sites.some((item) => item.siteKey === message.siteKey));
      evictedByBytes = evictedByBytes || (Object.keys(store).length < before && expected.sites.length < Gallery.MAX_SITES);
      trimmed = trimmed || actual.gallery.trimmed;
      sites = expected.sites;
    }
    assertStoreMatchesArray(store, sites, label);
  });
  assert.ok(evictedByCount, "The sequence must exercise eviction by site count");
  assert.ok(evictedByBytes, "The sequence must exercise eviction by total size");
  assert.ok(trimmed, "The sequence must exercise the per-site size limit");
  assert.ok(store[INDEX].reduce((total, entry) => total + entry.bytes, 0) <= Gallery.MAX_BYTES);
  assert.ok(store[INDEX].length <= Gallery.MAX_SITES);

  // The whole-array form that remains in the model agrees with the reference too.
  let reference = [];
  let model = [];
  operations.forEach((operation, step) => {
    const { now = 5000 + step, ...message } = operation;
    const expected = referenceUpdateSites(reference, message, now);
    const actual = Gallery.updateSites(model, message, now);
    assert.deepEqual(actual, expected, `updateSites step ${step}`);
    reference = expected.sites;
    model = actual.sites;
  });

  assert.throws(() => Gallery.updateSite(undefined, { siteKey: "about:blank", epoch: 0, records: [] }), /HTTP\(S\) website/);
  // A record that belongs to another site is not this site's gallery.
  const foreign = Gallery.updateSite(store[keyFor(site(47))], { siteKey: site(48), epoch: 0, records: [photo(site(48), "x")] }, 1);
  assert.deepEqual(foreign.gallery.records.map((record) => record.pageTitle), ["x"]);
  assert.deepEqual(Gallery.storedSite(store[keyFor(site(47))], site(47)), Gallery.getSite([store[keyFor(site(47))]], site(47)));
  assert.deepEqual(Gallery.storedSite("garbage", site(1)), Gallery.getSite([], site(1)));
}

function checkSavePlanning() {
  const gallery = (number, updatedAt, records = []) =>
    Gallery.normalizeSite({ siteKey: site(number), updatedAt, records });
  const entry = (number, updatedAt, bytes) => ({ siteKey: site(number), updatedAt, bytes });

  // By count: the saved site stays although it is the oldest; the least recently updated goes.
  const full = Array.from({ length: Gallery.MAX_SITES }, (_, number) => entry(number, 100 + number, 10));
  let plan = Gallery.planSave(full, gallery(99, 1));
  assert.equal(plan.index.length, Gallery.MAX_SITES);
  assert.equal(plan.index[0].siteKey, site(99));
  assert.deepEqual(plan.index.slice(1).map((item) => item.updatedAt), full.slice(1).map((item) => item.updatedAt).reverse());
  assert.deepEqual(plan.evicted, [site(0)]);
  assert.equal(full.length, Gallery.MAX_SITES, "The stored index is not modified");
  // Saving a site that is already listed replaces its entry and evicts nobody.
  plan = Gallery.planSave(full, gallery(0, 999, [photo(site(0), "new")]));
  assert.deepEqual(plan.evicted, []);
  assert.deepEqual(plan.index[0], { siteKey: site(0), updatedAt: 999, bytes: bytesOf(gallery(0, 999, [photo(site(0), "new")])) });
  assert.equal(plan.index.filter((item) => item.siteKey === site(0)).length, 1);

  // By bytes: most recent first; one that does not fit is skipped, an older smaller one still fits.
  const megabyte = 1024 * 1024;
  const saved = gallery(1, 50);
  const room = Gallery.MAX_BYTES - bytesOf(saved);
  plan = Gallery.planSave([entry(2, 10, 100), entry(3, 40, 3 * megabyte), entry(4, 30, 2 * megabyte),
    entry(5, 20, room - 3 * megabyte)], saved);
  assert.deepEqual(plan.index.map((item) => item.siteKey), [site(1), site(3), site(5)]);
  assert.deepEqual(plan.evicted, [site(4), site(2)]);
  assert.equal(plan.index.reduce((total, item) => total + item.bytes, 0), Gallery.MAX_BYTES, "The limit itself still fits");
  plan = Gallery.planSave([entry(2, 10, room + 1)], saved);
  assert.deepEqual([plan.index.length, plan.evicted], [1, [site(2)]]);

  // As before, only the 20 most recent other sites are considered at all.
  const considered = [entry(50, 500, 3 * megabyte), entry(51, 499, 3 * megabyte),
    ...Array.from({ length: 19 }, (_, number) => entry(number, 100 + number, 10))];
  plan = Gallery.planSave(considered, gallery(99, 1, heavyRecords(site(99), 1200)));
  assert.equal(plan.index.length, 19);
  assert.deepEqual(plan.evicted, [site(50), site(51), site(0)]);
  assert.deepEqual(plan.index.map((item) => item.siteKey),
    referenceUpdateSites(considered.map((item) => (item.bytes > megabyte
      ? { siteKey: item.siteKey, updatedAt: item.updatedAt, records: heavyRecords(item.siteKey, 2800) }
      : { siteKey: item.siteKey, updatedAt: item.updatedAt, records: [] })),
    { siteKey: site(99), epoch: 0, records: heavyRecords(site(99), 1200) }, 1).sites.map((item) => item.siteKey));

  // An index rebuilt from leaked records can be longer than the limit: everything beyond it goes.
  const leaked = Array.from({ length: 30 }, (_, number) => entry(number, number, 1));
  plan = Gallery.planSave(leaked, gallery(99, 1000));
  assert.equal(plan.index.length, Gallery.MAX_SITES);
  assert.equal(plan.evicted.length, 11);
  assert.deepEqual(plan.evicted.slice().sort(), Array.from({ length: 11 }, (_, number) => site(number)).sort());
  assert.deepEqual(Gallery.planSave(null, saved), { index: [{ siteKey: site(1), updatedAt: 50, bytes: bytesOf(saved) }], evicted: [] });
}

function checkIndexHealing() {
  const valid = [{ siteKey: site(1), updatedAt: 5, bytes: 100 }, { siteKey: site(2), updatedAt: 0, bytes: 0 }];
  assert.deepEqual(Gallery.normalizeIndex(valid), valid);
  assert.notEqual(Gallery.normalizeIndex(valid), valid);
  assert.deepEqual(Gallery.normalizeIndex([]), []);
  assert.deepEqual(Gallery.normalizeIndex([{ ...valid[0], extra: "dropped" }]), [valid[0]]);
  for (const damaged of [undefined, null, "", {}, { sites: valid }, [null], ["text"], [{ ...valid[0], siteKey: "gallery.test" }],
    [{ ...valid[0], siteKey: `${site(1)}/page` }], [{ ...valid[0], bytes: -1 }], [{ ...valid[0], bytes: 1.5 }],
    [{ ...valid[0], bytes: "100" }], [{ ...valid[0], updatedAt: NaN }], [{ ...valid[0], updatedAt: "5" }],
    [valid[0], valid[0]], Array.from({ length: Gallery.MAX_SITES + 1 }, (_, number) => ({ siteKey: site(number), updatedAt: 1, bytes: 1 }))]) {
    assert.equal(Gallery.normalizeIndex(damaged), null, JSON.stringify(damaged) || String(damaged));
  }

  const first = Gallery.normalizeSite({ siteKey: site(1), updatedAt: 10, epoch: 2, records: [photo(site(1), "a")] });
  const second = Gallery.normalizeSite({ siteKey: site(2), updatedAt: 30, records: [] });
  const undated = { siteKey: site(3), records: [] };
  const rebuilt = Gallery.rebuildIndex({
    [keyFor(site(1))]: first, [keyFor(site(2))]: second, [keyFor(site(3))]: undated,
    [keyFor(site(4))]: second, [keyFor(site(5))]: null, [keyFor(site(6))]: { siteKey: site(6) },
    "siteGallery:v2:not-a-site": first, "siteGallery:v2:": [],
    [INDEX]: valid, [Gallery.LEGACY_STORAGE_KEY]: [first], "ignoredImage:x": 1, "downloadLedger:v1": { entries: [] }
  });
  assert.deepEqual(rebuilt.index, [
    { siteKey: site(2), updatedAt: 30, bytes: bytesOf(second) },
    { siteKey: site(1), updatedAt: 10, bytes: bytesOf(first) },
    { siteKey: site(3), updatedAt: 0, bytes: bytesOf(undated) }
  ], "Only records that hold their own site's gallery are indexed, most recent first");
  assert.deepEqual(rebuilt.invalid.sort(),
    [keyFor(site(4)), keyFor(site(5)), keyFor(site(6)), "siteGallery:v2:not-a-site", "siteGallery:v2:"].sort(),
    "Unreadable records under the gallery prefix are handed back for removal; other keys are left alone");
  assert.deepEqual(Gallery.rebuildIndex(null), { index: [], invalid: [] });
  assert.deepEqual(Gallery.normalizeIndex(rebuilt.index), rebuilt.index, "A rebuilt index is a valid index");

  // Agreement between the index and the keys that exist.
  const keys = [keyFor(site(1)), keyFor(site(2)), INDEX, "ignoredImage:x", 7, null];
  assert.deepEqual(Gallery.reconcileIndex(valid, keys), { index: valid, untracked: [] });
  assert.deepEqual(Gallery.reconcileIndex(valid, [keyFor(site(2)), keyFor(site(9)), "siteGallery:v2:junk"]),
    { index: [valid[1]], untracked: [keyFor(site(9)), "siteGallery:v2:junk"] },
    "An entry without a record is dropped; a record without an entry is reported");
  assert.deepEqual(Gallery.reconcileIndex(null, keys), { index: [], untracked: [keyFor(site(1)), keyFor(site(2))] });
  assert.deepEqual(Gallery.reconcileIndex(valid, undefined), { index: [], untracked: [] });
}

// Writes a migration plan the way the background does, optionally stopping
// after `steps` of its three steps (remove, set, remove the old record).
function applyMigration(store, steps = 3) {
  if (!Object.hasOwn(store, Gallery.LEGACY_STORAGE_KEY)) {
    return null;
  }
  const existing = Object.fromEntries(Object.entries(store).filter(([key]) => key.startsWith(Gallery.SITE_KEY_PREFIX)));
  const plan = Gallery.planMigration(store[Gallery.LEGACY_STORAGE_KEY], copy(existing));
  if (steps >= 1) {
    for (const key of plan.remove) delete store[key];
  }
  if (steps >= 2) {
    Object.assign(store, copy(plan.set));
  }
  if (steps >= 3) {
    delete store[Gallery.LEGACY_STORAGE_KEY];
  }
  return plan;
}

function checkMigration() {
  // A realistic old record: what 1.30.1 wrote after a few saves and a clear.
  let legacy = [];
  const save = (message, now) => { legacy = referenceUpdateSites(legacy, message, now).sites; };
  save({ siteKey: site(1), epoch: 0, records: [photo(site(1), "a"), photo(site(1), "b", { selected: false })] }, 100);
  save({ siteKey: site(2), epoch: 0, profileKey: "instagram:alice", records: [photo(site(2), "c")] }, 300);
  save({ siteKey: site(3), epoch: 0, records: [photo(site(3), "d")] }, 200);
  save({ siteKey: site(3), action: "clear" }, 250);
  legacy = copy(legacy);

  // Fresh: every site gets its own record with exactly the gallery a read returned before.
  const fresh = { [Gallery.LEGACY_STORAGE_KEY]: copy(legacy), "ignoredImage:x": 1 };
  const plan = applyMigration(fresh);
  assert.deepEqual(plan.remove, []);
  assert.deepEqual(Object.keys(plan.set).sort(), [INDEX, keyFor(site(1)), keyFor(site(2)), keyFor(site(3))].sort());
  assert.equal(Object.hasOwn(fresh, Gallery.LEGACY_STORAGE_KEY), false);
  assert.equal(fresh["ignoredImage:x"], 1);
  for (const item of legacy) {
    assert.deepEqual(fresh[keyFor(item.siteKey)], Gallery.getSite(legacy, item.siteKey), item.siteKey);
  }
  assert.equal(fresh[keyFor(site(3))].epoch, 1, "A cleared gallery keeps its epoch, so stale managers stay stale");
  assert.equal(fresh[keyFor(site(2))].profileKey, "instagram:alice");
  assert.deepEqual(fresh[INDEX], [site(2), site(3), site(1)].map((siteKey) => ({
    siteKey, updatedAt: fresh[keyFor(siteKey)].updatedAt, bytes: bytesOf(fresh[keyFor(siteKey)])
  })), "The index lists the migrated sites, most recent first");
  assert.equal(applyMigration(fresh), null, "Nothing is left to migrate");

  // The next save behaves exactly as it would have on the old record.
  const message = { siteKey: site(1), epoch: 0, records: [photo(site(1), "after")] };
  const expected = referenceUpdateSites(legacy, message, 900);
  assert.deepEqual(applyToStore(fresh, message, 900).gallery, expected.gallery);
  assertStoreMatchesArray(Object.fromEntries(Object.entries(fresh).filter(([key]) => /^siteGallery/.test(key))),
    expected.sites, "first save after migration");

  // Interrupted after the new records were written but before the old one was removed:
  // the second run writes no gallery again and ends in the same state.
  const interrupted = { [Gallery.LEGACY_STORAGE_KEY]: copy(legacy) };
  applyMigration(interrupted, 2);
  assert.ok(Object.hasOwn(interrupted, Gallery.LEGACY_STORAGE_KEY));
  const afterFirstRun = copy(interrupted);
  const rerun = applyMigration(interrupted);
  assert.deepEqual(Object.keys(rerun.set), [INDEX], "A repeated migration rewrites only the index");
  assert.deepEqual(rerun.remove, []);
  delete afterFirstRun[Gallery.LEGACY_STORAGE_KEY];
  assert.deepEqual(interrupted, afterFirstRun);
  assert.deepEqual(new Set(interrupted[INDEX].map((entry) => entry.siteKey)), new Set([site(1), site(2), site(3)]));

  // Interrupted with only some records written and no index (a write that was cut short).
  const partial = { [Gallery.LEGACY_STORAGE_KEY]: copy(legacy), [keyFor(site(2))]: Gallery.getSite(legacy, site(2)) };
  const partialPlan = applyMigration(partial);
  assert.deepEqual(Object.keys(partialPlan.set).sort(), [INDEX, keyFor(site(1)), keyFor(site(3))].sort());
  assert.deepEqual(galleriesOf(partial).length, 3);
  assert.deepEqual(partial[INDEX].map((entry) => entry.siteKey), [site(2), site(3), site(1)]);

  // A site that already has its own record keeps it: that record is newer than the array.
  const newer = Gallery.updateSite(undefined, { siteKey: site(1), epoch: 0, records: [photo(site(1), "newer")] }, 5000).gallery;
  const cleared = Gallery.updateSite(Gallery.getSite(legacy, site(2)), { siteKey: site(2), action: "clear" }, 1).gallery;
  const mixed = { [Gallery.LEGACY_STORAGE_KEY]: copy(legacy), [keyFor(site(1))]: copy(newer), [keyFor(site(2))]: copy(cleared),
    [INDEX]: "damaged" };
  const mixedPlan = applyMigration(mixed);
  assert.deepEqual(Object.keys(mixedPlan.set).sort(), [INDEX, keyFor(site(3))].sort());
  assert.deepEqual(mixed[keyFor(site(1))], newer, "Newer per-site data is never overwritten");
  assert.deepEqual(mixed[keyFor(site(2))], cleared, "A gallery cleared after the move does not come back from the old record");
  assert.deepEqual(mixed[INDEX].map((entry) => [entry.siteKey, entry.updatedAt]), [[site(1), 5000], [site(3), 250], [site(2), 1]]);
  assert.deepEqual(mixed[INDEX].map((entry) => entry.bytes), [newer, fresh[keyFor(site(3))], cleared].map(bytesOf));

  // Malformed old data never throws and never produces an unreadable record.
  for (const damaged of [undefined, null, "text", 7, {}, { [site(1)]: legacy[0] }, [], [null, 7, "text", [], {}],
    [{ siteKey: "not a site", records: [photo(site(1), "x")] }], [{ records: [] }],
    [{ siteKey: `${site(1)}/`, records: [] }], [{ siteKey: 7 }]]) {
    const store = { [Gallery.LEGACY_STORAGE_KEY]: damaged };
    const damagedPlan = applyMigration(store);
    assert.deepEqual(damagedPlan, { set: { [INDEX]: [] }, remove: [] }, JSON.stringify(damaged));
    assert.deepEqual(store, { [INDEX]: [] });
  }
  const untidyLegacy = [
    null,
    // Never returned by a read of site 3, whose key is its origin alone.
    { siteKey: `${site(3)}/some/page`, updatedAt: 99, records: [photo(site(3), "unreachable")] },
    { siteKey: site(1), updatedAt: "yesterday", epoch: -4, records: "none" },
    { siteKey: site(1), updatedAt: 9, records: [photo(site(1), "duplicate-site")] },
    { siteKey: site(2), updatedAt: 7, records: [null, photo(site(2), "kept"), photo(site(1), "cross-site"),
      { ...photo(site(2), "unsafe"), url: "javascript:alert(1)" }] }
  ];
  const untidy = { [Gallery.LEGACY_STORAGE_KEY]: copy(untidyLegacy), [keyFor(site(5))]: "garbage",
    "siteGallery:v2:junk": { siteKey: "junk", records: [] } };
  const untidyPlan = applyMigration(untidy);
  assert.deepEqual(untidyPlan.remove.sort(), [keyFor(site(5)), "siteGallery:v2:junk"].sort(), "Unreadable gallery records are removed");
  assert.deepEqual(Object.keys(untidy).sort(), [INDEX, keyFor(site(1)), keyFor(site(2))].sort());
  for (const siteKey of [site(1), site(2), site(3)]) {
    assert.deepEqual(Gallery.storedSite(untidy[keyFor(siteKey)], siteKey), Gallery.getSite(copy(untidyLegacy), siteKey),
      `${siteKey} reads as it did from the old record`);
  }
  assert.deepEqual(untidy[keyFor(site(1))], { siteKey: site(1), epoch: 0, profileKey: "", updatedAt: 0, records: [], trimmed: false },
    "The first entry for a site wins, normalized");
  assert.deepEqual(untidy[keyFor(site(2))].records.map((record) => record.pageTitle), ["kept"]);
  assert.deepEqual(untidy[INDEX].map((entry) => entry.siteKey), [site(2), site(1)]);

  // More sites than the limit: the most recently updated stay.
  const crowded = { [Gallery.LEGACY_STORAGE_KEY]: Array.from({ length: 27 }, (_, number) => (
    { siteKey: site(number), updatedAt: (number * 7) % 27, records: [photo(site(number), "p")] })) };
  applyMigration(crowded);
  assert.equal(galleriesOf(crowded).length, Gallery.MAX_SITES);
  assert.equal(crowded[INDEX].length, Gallery.MAX_SITES);
  assert.deepEqual(crowded[INDEX].map((entry) => entry.updatedAt), Array.from({ length: 20 }, (_, position) => 26 - position));
  assert.deepEqual(galleriesOf(crowded).map((gallery) => gallery.updatedAt).sort((a, b) => a - b),
    Array.from({ length: 20 }, (_, position) => position + 7));

  // The limit also counts records that already exist; an existing one that no longer fits is removed.
  const existingOld = Gallery.normalizeSite({ siteKey: site(90), updatedAt: -5, records: [photo(site(90), "old")] });
  const existingNew = Gallery.normalizeSite({ siteKey: site(91), updatedAt: 500, records: [photo(site(91), "new")] });
  const crowdedWithExisting = { [Gallery.LEGACY_STORAGE_KEY]: copy(crowded[INDEX].map((entry) => crowded[keyFor(entry.siteKey)])),
    [keyFor(site(90))]: existingOld, [keyFor(site(91))]: existingNew };
  const crowdedPlan = applyMigration(crowdedWithExisting);
  assert.deepEqual(crowdedPlan.remove, [keyFor(site(90))]);
  assert.equal(galleriesOf(crowdedWithExisting).length, Gallery.MAX_SITES);
  assert.equal(crowdedWithExisting[INDEX][0].siteKey, site(91));
  assert.equal(Object.hasOwn(crowdedWithExisting, keyFor(site(90))), false);
  assert.equal(Object.keys(crowdedPlan.set).length, Gallery.MAX_SITES, "19 migrated sites and the index");

  // Oversize: more than the total limit, and one site over its own limit.
  const big = (number, updatedAt, kilobytes) => ({ siteKey: site(number), updatedAt, records: heavyRecords(site(number), kilobytes) });
  const oversize = { [Gallery.LEGACY_STORAGE_KEY]: [big(1, 10, 1300), big(2, 40, 1300), big(3, 30, 1300), big(4, 20, 1300),
    { siteKey: site(5), updatedAt: 1, records: [photo(site(5), "small")] }, big(6, 50, 5200)] };
  assert.ok(bytesOf(oversize[Gallery.LEGACY_STORAGE_KEY]) > 2 * Gallery.MAX_BYTES);
  applyMigration(oversize);
  assert.equal(oversize[keyFor(site(6))].trimmed, true, "One site is cut to its own limit");
  assert.ok(bytesOf(oversize[keyFor(site(6))]) <= Gallery.MAX_SITE_BYTES + 1024 * 1024);
  assert.ok(oversize[keyFor(site(6))].records.length < 5200);
  assert.deepEqual(oversize[INDEX].map((entry) => entry.siteKey), [site(6), site(5)],
    "Most recent first; a gallery that does not fit is left behind, a smaller older one still fits");
  assert.ok(oversize[INDEX].reduce((total, entry) => total + entry.bytes, 0) <= Gallery.MAX_BYTES);
  assert.deepEqual(Object.keys(oversize).sort(), [INDEX, keyFor(site(5)), keyFor(site(6))].sort());
  assert.equal(bytesOf(galleriesOf(oversize)) <= Gallery.MAX_BYTES + 16, true);
}

// A save removes the records it lists in `remove` (smaller size variants the
// manager replaced), but never a record the same save sends.
function checkRemovedRecords() {
  const key = (record) => Gallery.recordKey(Gallery.normalizeRecord(record, site(1)));
  const small = photo(site(1), "small");
  const large = photo(site(1), "large");
  const kept = photo(site(1), "kept");
  const saved = Gallery.updateSite(undefined, { siteKey: site(1), epoch: 0, records: [small, kept] }, 10).gallery;
  const result = Gallery.updateSite(saved, { siteKey: site(1), epoch: 0, records: [large],
    remove: [key(small), "not a key", 7, key(kept).slice(1)] }, 20);
  assert.deepEqual(result.gallery.records.map((record) => record.pageTitle), ["kept", "large"]);
  assert.equal(result.bytes, bytesOf(result.gallery));
  const resent = Gallery.updateSite(saved, { siteKey: site(1), epoch: 0, records: [small], remove: [key(small)] }, 30);
  assert.deepEqual(resent.gallery.records.map((record) => record.pageTitle), ["kept", "small"],
    "A record the save sends again stays");
  const stale = Gallery.updateSite(saved, { siteKey: site(1), epoch: 4, records: [], remove: [key(kept)] }, 40);
  assert.equal(stale.stale, true);
  assert.equal(stale.gallery.records.length, 2, "A stale save removes nothing");
  const cleared = Gallery.updateSite(saved, { siteKey: site(1), action: "clear", remove: [key(kept)] }, 50);
  assert.equal(cleared.bytes, bytesOf(cleared.gallery));
}

checkKeys();
checkUpdateEquivalence();
checkRemovedRecords();
checkSavePlanning();
checkIndexHealing();
checkMigration();
console.log("Gallery storage model checks passed.");
