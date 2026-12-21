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
      // A function answers by how often its page was asked for.
      const answer = pages[String(url)];
      const body = typeof answer === "function"
        ? answer(log.filter((entry) => entry.url === String(url)).length)
        : answer;
      if (body && typeof body === "object") return body;
      return body === undefined ? response(404, "") : response(200, body);
    }
  }, () => collectFromPage(Object.assign({ maxConcurrency: 2, retryDelayMs: 1 }, options)));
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

  // The site's protection answers with a page of its own, also with status
  // 200. Such a page is asked for once more, and reported when it stays unread.
  {
    const base = "https://picazor.com/uk/creator-1";
    const first = listingPage([tile(4, "d.jpg")], { lastPage: 4 });
    const page = (id, name) => listingPage([tile(id, name)], { lastPage: 4 });
    const check = "<html><title>Just a moment...</title></html>";
    const recovered = await run(base, first, {
      [`${base}/page/2`]: (attempt) => attempt === 1 ? check : page(3, "c.jpg"),
      [`${base}/page/3`]: (attempt) => attempt === 1 ? response(503, "") : page(2, "b.jpg"),
      [`${base}/page/4`]: page(1, "a.jpg")
    });
    assert.deepEqual(recovered.result.images.map((image) => image.filename), ["d.jpg", "c.jpg", "b.jpg", "a.jpg"]);
    assert.deepEqual(recovered.result.warnings, []);
    assert.equal(recovered.log.length, 5, "Only the two unread pages are asked for again");

    const blocked = await run(base, first, {
      [`${base}/page/2`]: page(3, "c.jpg"), [`${base}/page/3`]: check, [`${base}/page/4`]: page(1, "a.jpg")
    });
    assert.deepEqual(blocked.result.images.map((image) => image.filename), ["d.jpg", "c.jpg", "a.jpg"]);
    assert.deepEqual(blocked.result.warnings, ["1 Picazor page could not be read; its files are missing."]);

    // The listing got shorter: its last page is empty, not unread.
    const shorter = await run(base, listingPage([tile(4, "d.jpg")], { lastPage: 3 }), {
      [`${base}/page/2`]: listingPage([tile(3, "c.jpg")], { lastPage: 3 }), [`${base}/page/3`]: listingPage([], { lastPage: 2 })
    });
    assert.deepEqual(shorter.result.warnings, []);
  }

  // A site that refuses every request is not asked for all of its pages.
  {
    const base = "https://picazor.com/uk/creator-1";
    const refused = Object.fromEntries(Array.from({ length: 299 }, (_value, index) => [`${base}/page/${index + 2}`, () => response(403, "")]));
    const { result, log } = await run(base, listingPage([tile(1, "a.jpg")], { lastPage: 300 }), refused, { maxConcurrency: 4 });
    assert.ok(log.length <= 20, `${log.length} requests`);
    assert.equal(result.images.length, 1);
    assert.deepEqual(result.warnings, [
      "299 Picazor pages could not be read; their files are missing.",
      "Picazor stopped answering. Reload the page in its tab, wait until it opens, then open AnyDownload again."
    ]);
  }

  // Page and item limits hold.
  {
    const base = "https://picazor.com/uk/creator-1";
    const first = listingPage([tile(3, "c.jpg"), tile(2, "b.jpg")], { lastPage: 900 });
    const pages = Object.fromEntries(Array.from({ length: 899 }, (_value, index) =>
      [`${base}/page/${index + 2}`, listingPage([tile(index + 10, `p${index}.jpg`)], { lastPage: 900 })]));
    const paged = await run(base, first, pages, { maxPages: 4 });
    assert.equal(paged.log.length, 3, "Only pages 2 to 4 are requested");
    assert.equal(paged.result.images.length, 5);
    assert.deepEqual(paged.result.warnings, ["Picazor collection stopped at the 4-page safety limit."]);
    const limited = await run(base, first, pages, { maxPages: 1000, maxItems: 4, maxConcurrency: 1 });
    assert.equal(limited.log.length, 2, "Pages past the item limit are not requested");
    assert.equal(limited.result.images.length, 4);
    assert.deepEqual(limited.result.warnings, ["Picazor collection reached the 4-item safety limit."]);
  }

  // A site that limits its visitors is read on after each pause it asks for,
  // in seconds or as a date, while it answers and for two minutes at most.
  {
    const base = "https://picazor.com/uk/creator-1";
    const collect = async (answers, options = {}) => {
      let now = Date.now();
      let requests = 0;
      let waitedMs = 0;
      const result = await withGlobals({
        document: fakeDocument(listingPage([tile(1, "a.jpg")], { lastPage: 60 })),
        location: { href: base },
        Date: class extends Date { static now() { return now; } },
        // Pauses pass at once; only their length is counted.
        setTimeout: (callback, delay) => {
          if (delay > 200) return 0;
          waitedMs += delay;
          now += delay;
          queueMicrotask(callback);
          return 0;
        },
        clearTimeout: () => undefined,
        fetch: async (url) => {
          requests += 1;
          const page = Number(String(url).split("/").pop());
          const retryAfter = answers(requests, now);
          return retryAfter === null
            ? response(200, listingPage([tile(page + 100, `p${page}.jpg`)], { lastPage: 60 }))
            : { ...response(429, ""), headers: { get: (name) => name === "retry-after" ? retryAfter : null } };
        }
      }, () => collectFromPage(options));
      return { result, requests, waitedMs };
    };
    // Twenty answers, then a refusal until the named pause has passed.
    const limitedFor = (pauseMs, retryAfter) => {
      let answered = 0;
      let refusedUntil = 0;
      return (_requests, now) => {
        if (now < refusedUntil) return retryAfter(now);
        if (refusedUntil) { refusedUntil = 0; answered = 0; }
        if (answered === 20) {
          refusedUntil = now + pauseMs;
          return retryAfter(now);
        }
        answered += 1;
        return null;
      };
    };
    const seconds = await collect(limitedFor(30000, () => "30"));
    assert.equal(seconds.result.images.length, 60, "Every page is read in three rounds");
    assert.deepEqual(seconds.result.warnings, []);
    assert.equal(seconds.waitedMs, 60000);
    const date = await collect(limitedFor(30000, (now) => new Date(now + 31000).toUTCString()));
    assert.equal(date.result.images.length, 60);
    const slow = await collect((requests) => requests % 9 ? "50" : null);
    assert.ok(slow.waitedMs <= 120000, `${slow.waitedMs} ms of pauses`);
    assert.ok(slow.result.warnings.some((warning) => /could not be read/.test(warning)));
  }

  // Stop works during a pause.
  {
    const key = "picazorProgressKey0123456789ABCDEF";
    const startedAt = Date.now();
    const result = await withGlobals({
      document: fakeDocument(listingPage([tile(1, "a.jpg")], { lastPage: 2 })),
      location: { href: "https://picazor.com/uk/creator-1" },
      fetch: async () => {
        setTimeout(() => globalThis[key] && globalThis[key].stop(), 20);
        return response(503, "");
      }
    }, () => collectFromPage({ progressKey: key, retryDelayMs: 10000 }));
    assert.equal(result.stopped, true);
    assert.equal(result.images.length, 1);
    assert.ok(Date.now() - startedAt < 3000, "Stop ends a pause");
  }

  // Pages the site no longer has at the end of a listing are not missing.
  {
    const base = "https://picazor.com/uk/creator-1";
    const { result } = await run(base, listingPage([tile(4, "d.jpg")], { lastPage: 4 }), {
      [`${base}/page/2`]: listingPage([tile(3, "c.jpg")], { lastPage: 4 })
    });
    assert.deepEqual(result.images.map((image) => image.filename), ["d.jpg", "c.jpg"]);
    assert.deepEqual(result.warnings, []);
  }

  // A tracker of an address with marks of another site's link checks the list
  // itself; a real query keeps its meaning.
  {
    const listing = (query) => Picazor.trackedListing(`https://picazor.com/uk/creator-1/page/3${query}`);
    for (const query of ["", "?utm_source=x&utm_medium=y", "?fbclid=abc", "?ref=home&gclid=1"]) {
      assert.deepEqual(listing(query), { url: "https://picazor.com/uk/creator-1", newestFirst: true }, query);
    }
    assert.deepEqual(listing("?q=red%20hat&fbclid=abc"), { url: "https://picazor.com/uk/creator-1?q=red+hat", newestFirst: false });
    assert.deepEqual(listing("?q=red%20hat"), { url: "https://picazor.com/uk/creator-1?q=red%20hat", newestFirst: false });
  }

  // The context menu asks for the file of one thumbnail.
  {
    const photo = await Picazor.fileForThumbnail(`https://picazor.com${UPLOADS}/300px_photo.jpg`);
    assert.equal(photo.url, `https://picazor.com${UPLOADS}/photo.jpg`);
    assert.equal(photo.identityKey, `picazor:${UPLOADS}/photo.jpg`);
    assert.equal(photo.previewUrl, `https://picazor.com${UPLOADS}/300px_photo.jpg`);
    const video = await Picazor.fileForThumbnail(`https://picazor.com${UPLOADS}/300px_clip.mp4.jpg`);
    assert.equal(video.url, `https://picazor.com${UPLOADS}/clip.mp4`);
    assert.equal(video.mediaType, "video");
    for (const other of ["https://picazor.com/images/profiles/x/200px_profile.jpg", "https://evil.test/uploads/300px_x.jpg", "data:,x", ""]) {
      assert.equal(await Picazor.fileForThumbnail(other), null, other);
    }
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
