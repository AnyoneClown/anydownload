"use strict";

const assert = require("assert").strict;
const Picazor = require("../extension/shared/picazor.js");

const supported = [
  "https://picazor.com/uk/creator-1",
  "https://picazor.com/creator-1",
  "https://www.picazor.com/en/creator-1/page/3",
  "https://picazor.com/uk/creator-1/most-liked/page/2",
  "https://picazor.com/uk/creator-1/videos",
  "https://picazor.com/uk/creator-1/870",
  "https://picazor.com/uk/creator-1/albums/62"
];
for (const url of supported) {
  assert.equal(Picazor.isSupportedUrl(url), true, url);
}
const unsupported = [
  "https://picazor.com/",
  "https://picazor.com/uk",
  "https://picazor.com/uk/creator-1/albums",
  "https://picazor.com/uk/creator-1/discuss",
  "https://picazor.com/uk/creator-1/reels",
  "https://picazor.com/uk/creator-1/page/0",
  "https://picazor.com/uk/creator-1/page/2/870",
  "http://picazor.com/uk/creator-1",
  "https://picazor.com.evil.test/uk/creator-1",
  "https://notpicazor.com/uk/creator-1"
];
for (const url of unsupported) {
  assert.equal(Picazor.isSupportedUrl(url), false, url);
}
// Every page of one listing shares a key, so live rescans reuse its files.
assert.equal(Picazor.routeKeyForUrl("https://picazor.com/uk/creator-1"), "picazor:creator-1:list:");
assert.equal(Picazor.routeKeyForUrl("https://picazor.com/en/Creator-1/page/7"), "picazor:creator-1:list:");
assert.equal(Picazor.routeKeyForUrl("https://picazor.com/uk/creator-1/most-liked/page/2"), "picazor:creator-1:list:most-liked");
assert.equal(Picazor.routeKeyForUrl("https://picazor.com/uk/creator-1/albums/62"), "picazor:creator-1:album:62");
assert.equal(Picazor.routeKeyForUrl("https://picazor.com/uk/creator-1/870"), "picazor:creator-1:item:870");
assert.equal(Picazor.routeKeyForUrl("https://picazor.com/uk"), "");

// Firefox serializes the function without its module closure.
const collectFromPage = new Function(`return (${Picazor.collectFromPage.toString()});`)();

async function withGlobals(values, callback) {
  const descriptors = new Map();
  for (const [key, value] of Object.entries(values)) {
    descriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  try {
    return await callback();
  } finally {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor);
      } else {
        delete globalThis[key];
      }
    }
  }
}

const UPLOADS = "/uploads/o26/mo19/creator/onlyfans/abc123";

function tile(id, name, linkPrefix = "/uk/creator-1") {
  return `<a class="relative block" href="${linkPrefix}/${id}"><div class="aspect"><img alt="creator-1, photo #${id}" loading="lazy" class="pointer-events-none object-cover" src="${UPLOADS}/300px_${name}"></div></a>`;
}

function listingPage(tiles, { lastPage = 1, extra = "" } = {}) {
  const pages = Array.from({ length: lastPage - 1 }, (_value, index) => index + 2)
    .map((page) => `<a class="pg" data-page-number="${page}" href="/uk/creator-1/page/${page}">${page}</a>`)
    .join("");
  return `<html><head><title>Creator - Picazor</title>
<meta property="og:image" content="https://picazor.com/images/profiles/creator/p/profile.jpg"></head><body>
<a href="/uk/creator-1"><img src="/images/profiles/creator/p/200px_profile.jpg" alt="Profile"></a>
<a href="/uk/creator-1/albums/62"><img src="${UPLOADS}/300px_cover.jpg" alt="Album"></a>
<a href="/uk/someone-else/12"><img src="/uploads/x/300px_other.jpg" alt="Other creator"></a>
${extra}${tiles.join("\n")}
<nav>${pages}</nav></body></html>`;
}

function fakeDocument(html) {
  return { title: "Creator - Picazor", documentElement: { outerHTML: html } };
}

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => body
  };
}

async function run(pageUrl, html, pages, options = {}) {
  const log = [];
  const result = await withGlobals({
    document: fakeDocument(html),
    location: { href: pageUrl },
    fetch: async (url, init) => {
      log.push({ url: String(url), init });
      const body = pages[String(url)];
      return body === undefined ? response(404, "") : response(200, body);
    }
  }, () => collectFromPage(Object.assign({ maxConcurrency: 2 }, options)));
  return { result, log };
}

async function main() {
  // The open page is read as it is; the other pages are fetched once each and
  // their files keep the site's order. Thumbnails become the originals.
  {
    const first = listingPage([
      tile(6, "creator-onlyfans-f6.jpg"),
      tile(5, "creator-onlyfans-v5.mp4.jpg"),
      tile(4, "creator-onlyfans-f4.webp")
    ], { lastPage: 3 });
    const pages = {
      "https://picazor.com/uk/creator-1/page/2": listingPage([tile(3, "creator-onlyfans-f3.jpg")], { lastPage: 3 }),
      "https://picazor.com/uk/creator-1/page/3": listingPage([
        tile(2, "creator-onlyfans-f2.jpg"),
        tile(1, "creator-onlyfans-f6.jpg")
      ], { lastPage: 3 })
    };
    const { result, log } = await run("https://picazor.com/uk/creator-1", first, pages);
    assert.equal(result.handled, true);
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(log.map((entry) => entry.url).sort(), Object.keys(pages).sort());
    assert.ok(log.every((entry) => entry.init.credentials === "include"));
    assert.deepEqual(result.images.map((image) => image.url), [
      `https://picazor.com${UPLOADS}/creator-onlyfans-f6.jpg`,
      `https://picazor.com${UPLOADS}/creator-onlyfans-v5.mp4`,
      `https://picazor.com${UPLOADS}/creator-onlyfans-f4.webp`,
      `https://picazor.com${UPLOADS}/creator-onlyfans-f3.jpg`,
      `https://picazor.com${UPLOADS}/creator-onlyfans-f2.jpg`
    ], "Files of other creators, albums, profile pictures and repeats are left out");
    const video = result.images[1];
    assert.equal(video.mediaType, "video");
    assert.equal(video.mimeType, "video/mp4");
    assert.equal(video.filename, "creator-onlyfans-v5.mp4");
    assert.equal(video.previewUrl, `https://picazor.com${UPLOADS}/300px_creator-onlyfans-v5.mp4.jpg`);
    assert.equal(video.sourcePostUrl, "https://picazor.com/uk/creator-1/5");
    assert.equal(video.sourceProvider, "picazor");
    assert.equal(video.identityKey, `picazor:${UPLOADS}/creator-onlyfans-v5.mp4`);
    assert.equal(result.images[0].mediaType, "image");
    assert.equal(result.images[0].mimeType, "image/jpeg");
    assert.equal(result.images[2].mimeType, "image/webp");
    assert.equal(result.images[0].alt, "creator-1, photo #6");
  }

  // From a later page of a sorted listing, page 1 and the rest are fetched
  // with the same sort and query; links of another locale still count.
  {
    const current = listingPage([tile(9, "b.jpg", "/en/creator-1/most-liked")], { lastPage: 2 });
    const pages = {
      "https://picazor.com/creator-1/most-liked?x=1": listingPage([tile(10, "a.jpg", "/en/creator-1/most-liked")], { lastPage: 2 })
    };
    const { result, log } = await run("https://picazor.com/creator-1/most-liked/page/2?x=1", current, pages);
    assert.deepEqual(log.map((entry) => entry.url), Object.keys(pages));
    assert.deepEqual(result.images.map((image) => image.filename), ["a.jpg", "b.jpg"]);
  }

  // A page without files of this creator is left to the ordinary scan,
  // without any request.
  {
    const { result, log } = await run("https://picazor.com/uk/search", listingPage([], { lastPage: 5 }), {});
    assert.equal(result.handled, false);
    assert.equal(log.length, 0);
  }

  // A page that cannot be read is reported; the rest is kept.
  {
    const first = listingPage([tile(3, "c.jpg")], { lastPage: 3 });
    const pages = { "https://picazor.com/uk/creator-1/page/3": listingPage([tile(1, "a.jpg")], { lastPage: 3 }) };
    const { result } = await run("https://picazor.com/uk/creator-1", first, pages);
    assert.equal(result.handled, true);
    assert.deepEqual(result.images.map((image) => image.filename), ["c.jpg", "a.jpg"]);
    assert.deepEqual(result.warnings, ["1 Picazor page could not be read; its files are missing."]);
  }

  // Page and item limits hold.
  {
    const first = listingPage([tile(3, "c.jpg"), tile(2, "b.jpg")], { lastPage: 900 });
    const { result, log } = await run("https://picazor.com/uk/creator-1", first, {}, { maxPages: 4, maxItems: 1 });
    assert.equal(log.length, 3, "Only pages 2 to 4 are requested");
    assert.equal(result.images.length, 1);
    assert.ok(result.warnings.includes("Picazor collection stopped at the 4-page safety limit."));
    assert.ok(result.warnings.includes("Picazor collection reached the 1-item safety limit."));
  }

  // A file's own page names its original in its meta tags.
  {
    const html = `<html><head>
<meta property="og:image" content="https://picazor.com${UPLOADS}/clip.mp4.jpg">
<meta content="https://picazor.com${UPLOADS}/clip.mp4" property="og:video"></head>
<body><video><source src="${UPLOADS}/clip.mp4"></video></body></html>`;
    const { result, log } = await run("https://picazor.com/uk/creator-1/638", html, {});
    assert.equal(log.length, 0);
    assert.deepEqual(result.images.map((image) => [image.mediaType, image.url]), [
      ["video", `https://picazor.com${UPLOADS}/clip.mp4`]
    ]);
    const photo = `<meta property="og:image" content="https://picazor.com${UPLOADS}/photo.jpg">`;
    const { result: photoResult } = await run("https://picazor.com/uk/creator-1/870", photo, {});
    assert.deepEqual(photoResult.images.map((image) => image.url), [`https://picazor.com${UPLOADS}/photo.jpg`]);
    // An address outside the site's uploads is never taken.
    const foreign = "<meta property=\"og:image\" content=\"https://evil.test/uploads/x.jpg\">";
    const { result: foreignResult } = await run("https://picazor.com/uk/creator-1/870", foreign, {});
    assert.equal(foreignResult.handled, false);
  }

  // Stop ends the run and keeps what was found.
  {
    const key = "picazorProgressKey0123456789ABCDEF";
    const first = listingPage([tile(3, "c.jpg")], { lastPage: 50 });
    let requests = 0;
    const result = await withGlobals({
      document: fakeDocument(first),
      location: { href: "https://picazor.com/uk/creator-1" },
      fetch: async () => {
        requests += 1;
        if (requests === 2) globalThis[key].stop();
        return response(200, listingPage([tile(100 + requests, `p${requests}.jpg`)], { lastPage: 50 }));
      }
    }, () => collectFromPage({ progressKey: key, maxConcurrency: 1 }));
    assert.equal(result.stopped, true);
    assert.equal(requests, 2);
    assert.deepEqual(result.images.map((image) => image.filename), ["c.jpg", "p1.jpg", "p2.jpg"]);
    assert.equal(globalThis[key], undefined, "The progress slot is released");
  }

  console.log("Picazor tests passed.");
  require("./support/finished.cjs")();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
