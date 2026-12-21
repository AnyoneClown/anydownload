"use strict";

const assert = require("assert").strict;
const Tracker = require("../extension/shared/tracker.js");

class NodeFixture {
  constructor(localName, attributes) {
    this.localName = localName;
    this.attributes = { ...(attributes || {}) };
  }

  getAttribute(name) {
    return this.attributes[name] == null ? null : String(this.attributes[name]);
  }
}

class DocumentFixture {
  constructor(nodes, nextNode, baseNode) {
    this.nodes = nodes;
    this.nextNode = nextNode || null;
    this.baseNode = baseNode || null;
  }

  querySelectorAll() {
    return this.nodes;
  }

  querySelector(selector) {
    return selector === "base[href]" ? this.baseNode : this.nextNode;
  }
}

assert.equal(
  Tracker.normalizePageUrl("https://example.test/gallery#loaded"),
  "https://example.test/gallery"
);
assert.equal(Tracker.normalizePageUrl("javascript:alert(1)"), "");
assert.equal(Tracker.normalizePageUrl("https://user:secret@example.test/gallery"), "");
assert.equal(
  Tracker.permissionPatternForUrl("https://example.test:8443/gallery"),
  "https://example.test/*"
);

const firstSignedUrl = {
  url: "https://cdn.example.test/photo.jpg?size=large&token=first&expires=100"
};
const refreshedSignedUrl = {
  url: "https://cdn.example.test/photo.jpg?expires=200&token=second&size=large"
};
assert.equal(
  Tracker.mediaFingerprint(firstSignedUrl),
  Tracker.mediaFingerprint(refreshedSignedUrl),
  "Expiring credentials must not make an existing file look new"
);
assert.notEqual(
  Tracker.mediaFingerprint(firstSignedUrl),
  Tracker.mediaFingerprint({ url: "https://cdn.example.test/other.jpg?size=large" })
);
assert.equal(Tracker.matchesQuery({ alt: "Summer coast" }, "COAST"), true);
assert.equal(Tracker.matchesQuery({ alt: "Summer coast" }, "winter"), false);
assert.equal(Tracker.wildcardMatches("https://example.test/gallery/photo-01.jpg", "*/gallery/photo-??.jpg"), true);
assert.equal(Tracker.wildcardMatches("https://example.test/thumbs/photo-01.jpg", "*/gallery/*.jpg"), false);
assert.equal(Tracker.matchesTrackerRules({
  url: "https://example.test/gallery/portrait.jpg",
  alt: "Summer portrait"
}, {
  includeText: "portrait",
  excludeText: "thumbnail",
  includePatterns: ["*/gallery/*.jpg"],
  excludePatterns: ["*/thumbs/*"]
}), true);
assert.equal(Tracker.matchesTrackerRules({
  url: "https://example.test/thumbs/portrait.jpg",
  alt: "Summer portrait thumbnail"
}, {
  includeText: "portrait",
  excludeText: "thumbnail",
  includePatterns: ["*.jpg"]
}), false);

assert.equal(
  Tracker.pageUrlFromTemplate("/gallery?page={page}", 3, "https://example.test/gallery"),
  "https://example.test/gallery?page=3"
);
assert.equal(
  Tracker.pageUrlFromTemplate("https://other.test/gallery?page={page}", 2, "https://example.test/gallery"),
  "",
  "Pagination templates must stay on the tracked origin"
);
assert.equal(
  Tracker.extractNextPageUrl(
    new DocumentFixture([], new NodeFixture("a", { href: "/gallery?page=2" })),
    "https://example.test/gallery",
    "a.next"
  ),
  "https://example.test/gallery?page=2"
);
assert.equal(
  Tracker.extractNextPageUrl(
    new DocumentFixture([], new NodeFixture("a", { href: "https://other.test/gallery?page=2" })),
    "https://example.test/gallery",
    "a.next"
  ),
  "",
  "Next-link pagination must not cross origins"
);
for (const baseHref of ["/archive/", "https://example.test/archive/"]) {
  assert.equal(
    Tracker.extractNextPageUrl(
      new DocumentFixture([], new NodeFixture("a", { href: "page2" }), new NodeFixture("base", { href: baseHref })),
      "https://example.test/gallery"
    ),
    "https://example.test/archive/page2",
    "Next links must resolve against the page's base URL"
  );
}
assert.equal(
  Tracker.extractNextPageUrl(
    new DocumentFixture([], new NodeFixture("a", { href: "page2" }), new NodeFixture("base", { href: "https://other.test/archive/" })),
    "https://example.test/gallery"
  ),
  "",
  "A base URL must not allow pagination to cross origins"
);

const nodes = [
  new NodeFixture("img", {
    "data-original": "/media/original.jpg?token=one",
    src: "/media/thumb.jpg",
    alt: "Gallery portrait",
    width: "1200",
    height: "800"
  }),
  new NodeFixture("video", {
    src: "/media/clip.mp4",
    poster: "/media/poster.jpg",
    type: "video/mp4"
  }),
  new NodeFixture("a", { href: "/assets/direct.webp" }),
  new NodeFixture("a", { href: "/ordinary-page" }),
  new NodeFixture("div", { style: "background-image: url('/assets/background.png')" })
];
const extracted = Tracker.extractMediaFromDocument(
  new DocumentFixture(nodes),
  "https://example.test/gallery/index.html"
);

assert.deepEqual(
  extracted.map((item) => item.url),
  [
    "https://example.test/media/original.jpg?token=one",
    "https://example.test/media/clip.mp4",
    "https://example.test/assets/direct.webp",
    "https://example.test/assets/background.png"
  ],
  "The first static HTML page should yield preferred direct media without thumbnail duplicates"
);
assert.equal(extracted[0].mediaType, "image");
assert.equal(extracted[0].width, 1200);
assert.equal(extracted[1].mediaType, "video");
assert.equal(extracted[1].previewUrl, "https://example.test/media/poster.jpg");
assert.ok(!extracted.some((item) => item.url.endsWith("poster.jpg")), "A video poster is not a video download");

const commaSrcset = Tracker.extractMediaFromDocument(new DocumentFixture([
  new NodeFixture("img", {
    srcset: "https://cdn.example.test/upload/w_300,c_fill/a.jpg 300w, https://cdn.example.test/upload/w_1200,c_fill/a.jpg 1200w"
  })
]), "https://example.test/gallery/");
assert.deepEqual(commaSrcset.map((item) => item.url), ["https://cdn.example.test/upload/w_1200,c_fill/a.jpg"],
  "Commas inside srcset URLs are not candidate separators");
const based = Tracker.extractMediaFromDocument(new DocumentFixture([
  new NodeFixture("img", { src: "photo.jpg" }),
  new NodeFixture("video", { src: "clip.mp4", poster: "poster.jpg" })
], null, new NodeFixture("base", { href: "https://example.test/static/" })), "https://example.test/gallery/page.html");
assert.deepEqual(based.map((item) => item.url),
  ["https://example.test/static/photo.jpg", "https://example.test/static/clip.mp4"],
  "Relative tracked media resolves against <base href> like the page itself");
assert.equal(based[1].previewUrl, "https://example.test/static/poster.jpg");

const now = Date.UTC(2026, 7, 13, 10, 0, 0);
const normalized = Tracker.normalizeTracker({
  id: "tracker-12345678",
  url: "https://example.test/gallery#section",
  pageTitle: " Example gallery ",
  folder: "Tracked/example.test",
  intervalMinutes: 1,
  filters: { mediaType: "image", photosOnly: false, format: "jpeg" },
  query: "portrait",
  matching: {
    includeText: "portrait",
    excludeText: "thumbnail",
    includePatterns: ["*.jpg", "*.jpg", "*.webp"],
    excludePatterns: "*/thumbs/*\n*/avatars/*",
    maxDownloadsPerRun: 500
  },
  pagination: {
    mode: "url-template",
    maxPages: 99,
    urlTemplate: "/gallery?page={page}"
  },
  notifications: { newMatches: false, errors: true },
  filenameTemplate: "{index}-{filename}",
  seen: [Tracker.mediaFingerprint(firstSignedUrl), "invalid"],
  activity: Array.from({ length: Tracker.MAX_ACTIVITY + 5 }, (_value, index) => ({
    startedAt: now + index,
    finishedAt: now + index + 5,
    durationMs: 5,
    reason: index === Tracker.MAX_ACTIVITY + 4 ? "permission" : "alarm",
    status: "success",
    pagesChecked: 2,
    found: 3,
    queued: 1,
    message: `Run ${index}`
  }))
}, now);
assert.ok(normalized);
assert.equal(normalized.intervalMinutes, Tracker.MIN_INTERVAL_MINUTES);
assert.equal(normalized.url, "https://example.test/gallery");
assert.deepEqual(normalized.filters, {
  mediaType: "image", photosOnly: false, format: "jpeg", minWidth: 0, minHeight: 0, orientation: "any"
});
assert.equal(normalized.seen.length, 1);
assert.deepEqual(normalized.matching.includePatterns, ["*.jpg", "*.webp"]);
assert.deepEqual(normalized.matching.excludePatterns, ["*/thumbs/*", "*/avatars/*"]);
assert.equal(normalized.matching.maxDownloadsPerRun, Tracker.MAX_DOWNLOADS_PER_RUN);
assert.equal(normalized.pagination.mode, "url-template");
assert.equal(normalized.pagination.maxPages, Tracker.MAX_PAGES_PER_RUN);
assert.equal(normalized.pagination.urlTemplate, "/gallery?page={page}");
assert.equal(normalized.action, "download");
assert.deepEqual(normalized.notifications, { newMatches: false, errors: true });
assert.equal(normalized.activity.length, Tracker.MAX_ACTIVITY);
assert.equal(normalized.activity[0].message, "Run 5");
assert.equal(normalized.activity[normalized.activity.length - 1].reason, "permission");

const notifyOnly = Tracker.normalizeTracker({
  ...normalized,
  action: "notify",
  notifications: { newMatches: false, errors: false }
}, now);
assert.equal(notifyOnly.action, "notify");
assert.equal(notifyOnly.notifications.newMatches, true);
assert.equal(notifyOnly.notifications.errors, false);
assert.equal(Tracker.normalizeAction("review"), "review");
assert.equal(Tracker.normalizeAction("unexpected"), "download");

const reviewFingerprint = Tracker.mediaFingerprint({ url: "https://example.test/review.jpg" });
const reviewAddition = Tracker.addReviewItems([], [{
  trackerId: normalized.id,
  fingerprint: reviewFingerprint,
  url: "https://example.test/review.jpg",
  previewUrl: "https://example.test/review-preview.jpg",
  filename: "review.jpg",
  mediaType: "image",
  detectedAt: now,
  pageTitle: "Example gallery",
  pageUrl: normalized.url
}], now);
assert.equal(reviewAddition.items.length, 1);
assert.equal(reviewAddition.acceptedIds.length, 1);
assert.equal(reviewAddition.items[0].id, `${normalized.id}:${reviewFingerprint}`);
const duplicateReview = Tracker.addReviewItems(reviewAddition.items, [{
  ...reviewAddition.items[0],
  url: "https://example.test/review-refreshed.jpg"
}], now + 1);
assert.equal(duplicateReview.items.length, 1);
assert.equal(duplicateReview.items[0].url, "https://example.test/review-refreshed.jpg");
assert.deepEqual(
  Tracker.removeReviewItems(duplicateReview.items, duplicateReview.items[0].id),
  []
);

const invalidPagination = Tracker.normalizePagination({
  mode: "url-template",
  urlTemplate: "https://other.test/gallery?page={page}"
}, "https://example.test/gallery");
assert.equal(invalidPagination.mode, "none");
assert.equal(invalidPagination.maxPages, 1);

const oldest = Array.from({ length: Tracker.MAX_SEEN }, (_value, index) =>
  index.toString(16).padStart(16, "0")
);
const newest = "ffffffffffffffff";
const recorded = Tracker.recordSeen(oldest, [newest]);
assert.equal(recorded.length, Tracker.MAX_SEEN);
assert.equal(recorded[0], newest);
assert.ok(!recorded.includes(oldest[oldest.length - 1]));

// Flags, record IDs and JSON in lazy-loading attributes are no addresses, and
// a link to a page about a file is no file.
assert.deepEqual(Tracker.extractMediaFromDocument(new DocumentFixture([
  new NodeFixture("img", { "data-full": "true", "data-original": "42", "data-src": "{\"id\": 1}", src: "/photo.jpg" }),
  new NodeFixture("img", { "data-src": "/lazy/photo", src: "/blank.gif" }),
  new NodeFixture("img", { "data-src": "image.php?id=5" }),
  new NodeFixture("a", { href: "https://en.wikipedia.org/wiki/File:Photo.jpg" }),
  new NodeFixture("a", { href: "https://github.com/owner/project/blob/main/photo.png" }),
  new NodeFixture("a", { href: "/files/photo.heic" })
]), "https://example.test/gallery/").map((item) => item.url), [
  "https://example.test/photo.jpg",
  "https://example.test/lazy/photo",
  "https://example.test/gallery/image.php?id=5",
  "https://example.test/files/photo.heic"
]);

// A slider's arrow, <a class="next" href="#">, does not hide the next page.
{
  const pages = {
    "a[rel~='next']": new NodeFixture("a", { href: "#" }),
    ".pagination a.next": new NodeFixture("a", { href: "/gallery?page=2" })
  };
  const documentObject = { querySelector: (selector) => pages[selector] || null };
  assert.equal(Tracker.extractNextPageUrl(documentObject, "https://example.test/gallery", ""),
    "https://example.test/gallery?page=2");
}

// Thousands of commas in a srcset are read in linear time.
{
  const startedAt = Date.now();
  Tracker.extractMediaFromDocument(new DocumentFixture(Array.from({ length: 40 }, () =>
    new NodeFixture("img", { srcset: `/a.jpg${",".repeat(16000)}x, /b.jpg 2x`, src: "/a.jpg" })
  )), "https://example.test/gallery");
  assert.ok(Date.now() - startedAt < 1000, `The srcsets took ${Date.now() - startedAt} ms`);
}

// A page is read in the encoding it declares: byte order mark, header, meta.
{
  const cyrillic = Uint8Array.from([0xd4, 0xee, 0xf2, 0xee]);
  const word = "\u0424\u043e\u0442\u043e";
  const page = (head) => new Uint8Array([...Buffer.from(head), ...cyrillic]);
  assert.equal(Tracker.decodeHtml(cyrillic, "text/html; charset=windows-1251"), word);
  assert.ok(Tracker.decodeHtml(page('<meta charset="windows-1251">'), "text/html").endsWith(word));
  assert.ok(Tracker.decodeHtml(page('<meta http-equiv="Content-Type" content="text/html; charset=windows-1251">'), "")
    .endsWith(word));
  assert.equal(Tracker.decodeHtml(Buffer.from(`\ufeff${word}`), "text/html; charset=windows-1251"), word);
  assert.equal(Tracker.decodeHtml(Buffer.from(word), "text/html; charset=no-such-encoding"), word);
  assert.equal(Tracker.decodeHtml(Buffer.from(word), ""), word);
}

console.log("Tracker model tests passed.");
