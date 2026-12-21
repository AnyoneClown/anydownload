"use strict";

const assert = require("node:assert/strict");
for (const name of ["core", "instagram", "fapfolder", "bunkr", "picazor", "youtube", "telegram"]) {
  require(`../extension/shared/${name}.js`);
}
const Sites = require("../extension/shared/sites.js");
const { loadManager } = require("./support/load-manager.cjs");

// --- Which site an address belongs to -----------------------------------------

for (const [url, name] of [
  ["https://www.instagram.com/alice/", "Instagram"],
  ["https://bunkr.cr/a/Album123", "Bunkr"],
  ["https://picazor.com/uk/creator-1/page/5", "Picazor"],
  ["https://www.youtube.com/watch?v=abcdefghijk", "YouTube"],
  ["https://youtu.be/abcdefghijk?t=5", "YouTube"],
  ["https://www.youtube.com/watch?list=1&v=abcdefghijk&t=5", "YouTube"],
  ["https://www.youtube.com/@channel/videos", ""],
  ["https://web.telegram.org/k/#@chat", "Telegram"],
  ["https://web.telegram.org/a/#1", "Telegram"],
  ["https://web.telegram.org.evil.test/k/", ""],
  ["https://gallery.test/album", ""],
  ["not an address", ""],
  ["", ""],
  [undefined, ""]
]) {
  assert.equal(Sites.nameForUrl(url), name, String(url));
}
assert.equal(new Set(Sites.SITES.map((site) => site.name)).size, Sites.SITES.length);
for (const site of Sites.SITES) {
  assert.equal(typeof Sites.collectorOf(site), "function", `${site.name} has a collector`);
  assert.ok(site.ownScan || site.limits && site.success, `${site.name} says how it is scanned`);
}
assert.equal(Sites.collectorOf(null), null);

// --- What an automatic rescan may keep ----------------------------------------

const site = (name) => Sites.SITES.find((entry) => entry.name === name);
const now = Date.UTC(2026, 11, 21);
const signed = (minutes, pageUrl = "https://bunkr.cr/a/Album123") => ({
  sourceProvider: "bunkr", pageUrl, url: `https://cdn.test/a.jpg?token=1&ex=${Math.floor(now / 1000) + minutes * 60}`
});
const bunkr = (images, sameRoute = true) => site("Bunkr").reusable({ images, sameRoute, now, url: "https://bunkr.cr/a/Album123" }).length;
assert.equal(bunkr([signed(60), signed(30), { sourceProvider: "" }]), 2);
assert.equal(bunkr([signed(60), signed(5)]), 0, "Links close to expiry are signed again");
assert.equal(bunkr([signed(60), { ...signed(60), url: "https://cdn.test/a.jpg" }]), 0, "An unsigned link is not reused");
assert.equal(bunkr([signed(60, "https://bunkr.cr/a/Album123?advanced=1"), signed(-900, "https://bunkr.cr/a/Other456")]), 1,
  "Another album of the collection, long expired, does not count");
assert.equal(bunkr([signed(60, "https://bunkr.cr/a/Other456")]), 0, "…nor does it stand for this one");
assert.equal(bunkr([signed(60)], false), 0, "Another album is resolved");
assert.equal(bunkr([]), 0);
const youtube = (url) => site("YouTube").reusable({
  images: [{ sourceProvider: "youtube", videoId: "abcdefghijk" }], sameRoute: false, now, url
}).length;
assert.equal(youtube("https://www.youtube.com/watch?v=abcdefghijk"), 1);
assert.equal(youtube("https://www.youtube.com/watch?v=zbcdefghijk"), 0);

// --- Every site the manager scans with the common steps has its texts ---------

(async () => {
  const label = { textContent: "" };
  const calls = [];
  let answer = null;
  const context = loadManager({
    globals: {
      browser: { scripting: { async executeScript(details) { calls.push(details); return answer(); } } },
      document: { addEventListener() {}, getElementById: () => null, documentElement: { classList: { add() {} } } },
      location: { href: "moz-extension://test/popup/popup.html" }, URL, console, setTimeout, clearTimeout
    }
  });
  const collectors = context.AnyDownloadManagerSiteCollectors.create({
    elements: { "page-label": label }, errorText: (error) => error.message, state: { pageTitle: "", scanWarnings: [] }
  });
  const pages = {
    FapFolder: "https://fapfolder.club/groups/example/videos", Bunkr: "https://bunkr.cr/a/Album123", Picazor: "https://picazor.com/creator-1",
    YouTube: "https://www.youtube.com/watch?v=abcdefghijk"
  };
  const contextSites = context.AnyDownloadSites;
  for (const entry of contextSites.SITES.filter((candidate) => !candidate.ownScan)) {
    const url = pages[entry.name];
    assert.ok(url && contextSites.forUrl(url) === entry, `${entry.name} needs an example address here`);
    const scan = (extra) => ({
      tab: { id: 7, url, title: "Page" }, settings: {}, previousImages: [],
      runWithProgress: async (collector) => { calls.push(collector); return answer(); },
      partialResults: () => null, ...extra
    });
    answer = () => [{ result: { handled: true, images: [{ mediaType: "video", url: "https://cdn.test/a.mp4" }], stopped: true } }];
    const done = await collectors.collect(scan());
    assert.equal(done.results[0].result.images.length, 1);
    assert.equal(done.stopped, true);
    assert.match(done.foundNotice(2, { count: "2" }), /^Found 2 /);
    assert.ok(label.textContent.endsWith("…"));
    const options = calls.at(-1).options || calls.at(-1).args[0];
    assert.equal(options.maxItems, context.AnyDownloadGallery.MAX_ITEMS);
    assert.equal(options.maxPayloadLength, context.ImageDownloaderCore.MAX_BATCH_TOTAL_URL_LENGTH);
    // The collector says why it has nothing; the visible page is scanned then.
    answer = () => [{ result: { handled: false, images: [], warnings: ["Nothing here."] } }];
    const unhandled = await collectors.collect(scan());
    assert.equal(unhandled.results, null);
    assert.deepEqual([...unhandled.warnings], ["Nothing here."]);
    answer = () => { throw new Error("Broken"); };
    const failed = await collectors.collect(scan());
    assert.equal(failed.results, null);
    assert.match(failed.warnings[0], /the visible page was scanned instead\. \(Broken\)$/);
    if (entry.progress) {
      const kept = await collectors.collect(scan({ partialResults: (warning) => [{ result: { images: [{}], warnings: [warning] } }] }));
      assert.match(kept.results[0].result.warnings[0], /stopped early; the .* found so far were kept\. \(Broken\)$/);
      assert.equal(kept.warnings.length, 0);
    }
  }
  const ordinary = await collectors.collect({ tab: { id: 7, url: "https://gallery.test/", title: "" }, settings: {}, previousImages: [] });
  assert.equal(ordinary.results, null, "An ordinary page is left to the page collector");
  console.log("Site registry tests passed.");
  require("./support/finished.cjs")();
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
