"use strict";

const assert = require("assert").strict;
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const Variants = require("../extension/shared/variants.js");

const { variantInfo, collapseVariants } = Variants;

// The page build attaches the same API as a global.
{
  const context = {};
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, "../extension/shared/variants.js"), "utf8"), context);
  assert.deepEqual(Object.keys(context.AnyDownloadVariants).sort(), ["collapseVariants", "variantInfo"]);
  assert.ok(Object.isFrozen(Variants));
}

const image = (url, extra = {}) => ({
  url, previewUrl: "", alt: "", width: 0, height: 0, kinds: ["Image"], mediaType: "image", ...extra
});
const urls = (result) => result.images.map((item) => item.url);
const collapse = (...values) => collapseVariants(values.map((value) => typeof value === "string" ? image(value) : value));
const sameKey = (left, right) => {
  const a = variantInfo(left);
  const b = variantInfo(right);
  return Boolean(a && b) && a.key === b.key;
};

// --- What counts as a size variant of the same picture.
for (const [small, large, label] of [
  ["https://blog.test/wp-content/uploads/2026/05/photo-150x150.jpg", "https://blog.test/wp-content/uploads/2026/05/photo.jpg", "WordPress size suffix"],
  ["https://blog.test/uploads/photo-300x200.jpg", "https://blog.test/uploads/photo-1024x683.jpg", "two WordPress sizes"],
  ["https://blog.test/uploads/photo-1024x683.jpg", "https://blog.test/uploads/photo-scaled.jpg", "WordPress scaled copy"],
  ["https://blog.test/uploads/photo-scaled.jpg", "https://blog.test/uploads/photo.jpg", "WordPress original over its scaled copy"],
  ["https://shop.test/files/shoe_300x300.jpg?v=7", "https://shop.test/files/shoe.jpg?v=7", "underscore size suffix"],
  ["https://cdn.test/a/photo.jpg?w=200", "https://cdn.test/a/photo.jpg?w=1200", "width parameter"],
  ["https://cdn.test/a/photo.jpg?width=200&height=150", "https://cdn.test/a/photo.jpg", "sized copy and the bare file"],
  ["https://cdn.test/a/photo.jpg?w=400&h=400&fit=crop", "https://cdn.test/a/photo.jpg?w=1600", "cropped thumbnail parameter"],
  ["https://cdn.test/a/photo.jpg?w=800&q=60", "https://cdn.test/a/photo.jpg?w=800&q=90", "quality parameter"],
  ["https://cdn.test/a/photo.jpg?w=800", "https://cdn.test/a/photo.jpg?w=800&dpr=2", "device pixel ratio"],
  ["https://i0.wp.test/site/photo.jpg?resize=300%2C200&ssl=1", "https://i0.wp.test/site/photo.jpg?fit=1024%2C768&ssl=1", "Photon resize and fit"],
  ["https://site.test/gallery/photo_thumb.jpg", "https://site.test/gallery/photo.jpg", "_thumb suffix"],
  ["https://site.test/gallery/photo-thumbnail.png", "https://site.test/gallery/photo.png", "-thumbnail suffix"],
  ["https://site.test/gallery/photo.th.jpg", "https://site.test/gallery/photo.md.jpg", "thumbnail and medium dot suffix"],
  ["https://site.test/gallery/photo.md.jpg", "https://site.test/gallery/photo.jpg", "medium dot suffix"],
  ["https://site.test/gallery/tn_IMG_0042.jpg", "https://site.test/gallery/IMG_0042.jpg", "tn_ prefix"],
  ["https://site.test/gallery/thumb-IMG_0042.jpg", "https://site.test/gallery/IMG_0042.jpg", "thumb- prefix"],
  ["https://site.test/gallery/thumbs/photo.jpg", "https://site.test/gallery/photo.jpg", "/thumbs/ directory"],
  ["https://site.test/gallery/thumbnails/photo.jpg", "https://site.test/gallery/full/photo.jpg", "/thumbnails/ and /full/ directories"],
  ["https://site.test/gallery/photo.jpg", "https://site.test/gallery/originals/photo.jpg", "an explicit /originals/ copy wins a tie"],
  ["https://pins.test/236x/aa/bb/photo.jpg", "https://pins.test/736x/aa/bb/photo.jpg", "numeric size directories"],
  ["https://pins.test/736x/aa/bb/photo.jpg", "https://pins.test/originals/aa/bb/photo.jpg", "size directory and /originals/"],
  ["https://site.test/img/logo.png", "https://site.test/img/logo@2x.png", "retina suffix"],
  ["https://site.test/img/hero-2x.jpg", "https://site.test/img/hero-3x.jpg", "two retina sizes"],
  ["https://upload.wiki.test/commons/thumb/a/ab/Lake.jpg/220px-Lake.jpg", "https://upload.wiki.test/commons/thumb/a/ab/Lake.jpg/440px-Lake.jpg", "MediaWiki thumbnails"],
  ["https://upload.wiki.test/commons/thumb/a/ab/Lake.jpg/440px-Lake.jpg", "https://upload.wiki.test/commons/a/ab/Lake.jpg", "MediaWiki thumbnail and original"]
]) {
  assert.ok(sameKey(small, large), `${label}: both URLs describe one picture`);
  for (const order of [[small, large], [large, small]]) {
    const result = collapse(...order);
    assert.deepEqual(urls(result), [large], `${label}: the larger file is kept whatever the order`);
    assert.equal(result.images[0].previewUrl, small, `${label}: the dropped file becomes the preview`);
    assert.deepEqual(result.replaced.map(({ dropped, kept }) => [dropped.url, kept.url]), [[small, large]]);
  }
}

// --- What is never collapsed. A false merge hides a distinct image.
for (const [left, right, label] of [
  ["https://a.test/photo-150x150.jpg", "https://b.test/photo.jpg", "different hosts"],
  ["http://a.test/photo-150x150.jpg", "https://a.test/photo.jpg", "different schemes"],
  ["https://a.test/one/photo-150x150.jpg", "https://a.test/two/photo.jpg", "different directories"],
  ["https://a.test/photo-150x150.jpg", "https://a.test/photo.png", "different file types"],
  ["https://a.test/photo-150x150.JPG", "https://a.test/photo.jpg", "extension case"],
  ["https://a.test/Photo_thumb.jpg", "https://a.test/photo.jpg", "name case"],
  ["https://a.test/photo-1.jpg", "https://a.test/photo-2.jpg", "numbered files"],
  ["https://a.test/photo-1.jpg", "https://a.test/photo.jpg", "a numbered file and its base name"],
  ["https://a.test/dress_small.jpg", "https://a.test/dress_large.jpg", "size words are product names too"],
  ["https://a.test/dogs/small/1.jpg", "https://a.test/dogs/large/1.jpg", "size-word directories can be categories"],
  ["https://a.test/gallery/thumbs/1.jpg", "https://a.test/gallery/images/1.jpg", "an unrelated sibling directory"],
  ["https://a.test/season/s2023/a.jpg", "https://a.test/season/s2024/a.jpg", "numbered directories"],
  ["https://a.test/photo.jpg?id=1&w=200", "https://a.test/photo.jpg?id=2&w=1200", "another parameter differs"],
  ["https://a.test/photo.jpg?w=200&crop=0,0,50,50", "https://a.test/photo.jpg?w=200&crop=50,50,50,50", "different crops"],
  ["https://a.test/photo.jpg?w=200&format=webp", "https://a.test/photo.jpg?w=1200", "a format conversion"],
  ["https://a.test/photo.jpg?w=200&sig=aaa", "https://a.test/photo.jpg?w=1200&sig=bbb", "signed transforms"],
  ["https://a.test/photo.jpg?s=64", "https://a.test/photo.jpg?s=512", "an ambiguous parameter"],
  ["https://a.test/photo.jpg?h=83920144", "https://a.test/photo.jpg?h=11223344", "a hash that looks like a height"],
  ["https://a.test/photo.jpg?w=wide", "https://a.test/photo.jpg?w=narrow", "non-numeric sizing values"],
  ["https://a.test/image.php?id=7&w=200", "https://a.test/image.php?id=7&w=1200", "an endpoint that is not an image file"],
  ["https://a.test/_next/image?url=%2Fa.jpg&w=640", "https://a.test/_next/image?url=%2Fa.jpg&w=1920", "an image endpoint without a file name"],
  ["https://a.test/icon.svg?w=16", "https://a.test/icon.svg?w=64", "vector images"],
  ["https://a.test/photo.jpg", "https://a.test/photo.jpg#zoom", "the same file"]
]) {
  const result = collapse(left, right);
  assert.deepEqual(urls(result), [left, right], `${label} must stay separate`);
  assert.deepEqual(result.replaced, []);
  assert.equal(result.images[0].previewUrl, "", `${label}: nothing is rewritten`);
}

// A lone variant is left alone: its full-size URL is never invented.
{
  const input = [image("https://blog.test/uploads/photo-150x150.jpg"), image("https://blog.test/uploads/other.jpg")];
  const result = collapseVariants(input);
  assert.equal(result.images, input, "Nothing to collapse returns the same array");
  assert.deepEqual(result.replaced, []);
}
assert.deepEqual(collapseVariants(null), { images: [], replaced: [] });
assert.deepEqual(collapseVariants([null, "text", { url: 7 }]).images, [null, "text", { url: 7 }]);

// URLs that are never variants.
for (const value of [
  "", null, 42, "data:image/png;base64,AAAA", "blob:https://web.telegram.org/abc", "ftp://a.test/photo.jpg",
  "https://user:pass@a.test/photo-150x150.jpg", "https://a.test/video-640x360.mp4", "https://a.test/photo",
  "https://a.test/.jpg", `https://a.test/${"a".repeat(2100)}.jpg`,
  `https://a.test/${Array.from({ length: 40 }, () => "d").join("/")}/photo.jpg`,
  `https://a.test/photo.jpg?${Array.from({ length: 17 }, (_unused, index) => `p${index}=1`).join("&")}`
]) {
  assert.equal(variantInfo(value), null, `${String(value).slice(0, 60)} is not a size variant`);
}

// Only plain page images take part: no videos, embedded or blob data, or adapter records.
{
  const small = "https://cdn.test/media/clip-320x180.jpg";
  const large = "https://cdn.test/media/clip.jpg";
  for (const [extra, label] of [
    [{ mediaType: "video" }, "videos"],
    [{ identityKey: "instagram:123" }, "records with their own identity"],
    [{ sourceProvider: "telegram" }, "Telegram records"],
    [{ sourceProvider: "youtube", videoId: "abcdefghijk" }, "YouTube records"],
    [{ sourceProvider: "fapfolder" }, "FapFolder records"],
    [{ originalMediaType: 1 }, "Instagram photo stories"],
    [{ instagramCollections: [{ type: "post", id: "1" }] }, "Instagram collection members"]
  ]) {
    const result = collapseVariants([image(small, extra), image(large)]);
    assert.deepEqual(urls(result), [small, large], `${label} are not collapsed`);
    assert.deepEqual(urls(collapseVariants([image(small), image(large, extra)])), [small, large], `${label} do not absorb page images`);
  }
  const data = "data:image/png;base64,iVBORw0KGgo=";
  const blob = "blob:https://site.test/1f0c";
  assert.deepEqual(urls(collapse(data, blob, small)), [data, blob, small]);
}

// --- The kept record.
{
  const page = [
    image("https://blog.test/uploads/a-150x150.jpg", { alt: "Lake at dawn", width: 150, height: 150 }),
    image("https://blog.test/uploads/unrelated.jpg"),
    image("https://blog.test/uploads/a-1024x683.jpg"),
    image("https://blog.test/uploads/a.jpg", { kinds: ["Linked full-size image"] }),
    image("https://blog.test/uploads/a-768x512.jpg"),
    image("https://blog.test/uploads/b.jpg?w=1600", { previewUrl: "https://blog.test/uploads/b-preview.jpg", alt: "Own text" }),
    image("https://blog.test/uploads/b.jpg?w=320", { alt: "Other text" })
  ];
  const frozen = JSON.stringify(page);
  const result = collapseVariants(page);
  assert.equal(JSON.stringify(page), frozen, "Input records are never changed");
  assert.deepEqual(urls(result), [
    "https://blog.test/uploads/unrelated.jpg",
    "https://blog.test/uploads/a.jpg",
    "https://blog.test/uploads/b.jpg?w=1600"
  ], "Records keep their page order");
  assert.equal(result.images[0], page[1], "Untouched records are passed through as they are");
  const kept = result.images[1];
  assert.equal(kept.previewUrl, "https://blog.test/uploads/a-768x512.jpg",
    "The smallest variant that is still sharp in the grid becomes the preview");
  assert.equal(kept.alt, "Lake at dawn", "A description the kept record lacks is taken from a variant");
  assert.deepEqual(kept.kinds, ["Linked full-size image"]);
  assert.equal(result.images[2], page[5], "A record that already has a preview and text is not copied");
  assert.equal(result.images[2].previewUrl, "https://blog.test/uploads/b-preview.jpg");
  assert.equal(result.replaced.length, 4);
  assert.ok(result.replaced.every(({ kept: record }) => result.images.includes(record)),
    "Replaced pairs point at the records that were returned");

  // Only small variants: the largest of them is the preview.
  const small = collapse("https://x.test/p-80x80.jpg", "https://x.test/p.jpg", "https://x.test/p-150x150.jpg");
  assert.equal(small.images[0].previewUrl, "https://x.test/p-150x150.jpg");
}

// --- Stability: the same page scanned again must keep the same record.
{
  const variants = [
    "https://blog.test/uploads/a-150x150.jpg",
    "https://blog.test/uploads/a-scaled.jpg",
    "https://blog.test/uploads/a-1024x683.jpg",
    "https://blog.test/uploads/a.jpg",
    "https://blog.test/uploads/thumbs/a.jpg",
    "https://blog.test/uploads/a.jpg?w=640"
  ];
  // Every arrival order chooses the same file.
  for (let rotation = 0; rotation < variants.length; rotation += 1) {
    const order = [...variants.slice(rotation), ...variants.slice(0, rotation)];
    assert.deepEqual(urls(collapse(...order)), ["https://blog.test/uploads/a.jpg"]);
    assert.deepEqual(urls(collapse(...order.reverse())), ["https://blog.test/uploads/a.jpg"]);
  }
  // Equal sizes fall back to the URL, not to the order.
  for (const order of [
    ["https://x.test/p_thumb.jpg", "https://x.test/thumb_p.jpg"],
    ["https://x.test/thumb_p.jpg", "https://x.test/p_thumb.jpg"]
  ]) {
    assert.deepEqual(urls(collapse(...order)), ["https://x.test/p_thumb.jpg"]);
  }

  // A live rescan: the kept record is known, the page exposes every size again.
  let gallery = collapse(...variants).images;
  for (let scan = 0; scan < 4; scan += 1) {
    const rescanned = collapseVariants([...gallery, ...variants.filter((url) => url !== gallery[0].url).map((url) => image(url))]);
    assert.deepEqual(urls(rescanned), ["https://blog.test/uploads/a.jpg"]);
    assert.equal(rescanned.images[0], gallery[0], "A rescan does not even copy the kept record");
    gallery = rescanned.images;
  }
  assert.equal(collapseVariants(gallery).images, gallery, "Collapsing is idempotent");

  // Measured dimensions never change the choice, so a size that is only
  // known for the kept record (a dropped one is forgotten) cannot flip it.
  const measured = collapseVariants([
    image("https://blog.test/uploads/c.jpg", { width: 400, height: 300 }),
    image("https://blog.test/uploads/c-1024x768.jpg")
  ]);
  assert.deepEqual(urls(measured), ["https://blog.test/uploads/c.jpg"]);
}

// A file measured larger than the chosen one is not its smaller variant:
// both stay, from then on in every scan, instead of dropping the larger file.
{
  const bare = image("https://cdn.test/p.jpg", { width: 800, height: 600 });
  const upscaled = image("https://cdn.test/p.jpg?w=1600", { width: 1600, height: 1200 });
  for (const order of [[bare, upscaled], [upscaled, bare]]) {
    const result = collapseVariants(order);
    assert.deepEqual(urls(result), order.map((item) => item.url));
    assert.deepEqual(result.replaced, []);
  }
  // Sizes of CSS boxes are not file sizes and veto nothing.
  const box = image("https://cdn.test/q-300x200.jpg", { width: 1200, height: 800, kinds: ["CSS image"] });
  const natural = image("https://cdn.test/q.jpg", { width: 600, height: 400 });
  assert.deepEqual(urls(collapseVariants([box, natural])), ["https://cdn.test/q.jpg"]);
  // An unknown size on either side leaves the URL's word.
  assert.deepEqual(urls(collapseVariants([
    image("https://cdn.test/r-300x200.jpg", { width: 300, height: 200 }),
    image("https://cdn.test/r.jpg")
  ])), ["https://cdn.test/r.jpg"]);
}

// --- Bounded: linear in the number of records.
{
  const many = [];
  for (let index = 0; index < 5000; index += 1) {
    many.push(image(`https://big.test/gallery/photo-${index}-300x200.jpg`));
    many.push(image(`https://big.test/gallery/photo-${index}.jpg`));
    many.push(image(`https://big.test/gallery/single-${index}.jpg`));
  }
  const started = process.hrtime.bigint();
  const result = collapseVariants(many);
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(result.images.length, 10000);
  assert.equal(result.replaced.length, 5000);
  assert.ok(elapsedMs < 2000, `15,000 records must collapse quickly (took ${elapsedMs.toFixed(0)} ms)`);
}

console.log("All size-variant checks passed.");
