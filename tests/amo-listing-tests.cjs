"use strict";

const assert = require("assert").strict;
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Listing = require("../scripts/amo-listing.cjs");

const root = path.resolve(__dirname, "..");

// --- The listing in the repository is valid ----------------------------------------

const listing = Listing.readListing();
assert.equal(listing.addon, require("../extension/manifest.json").browser_specific_settings.gecko.id);
assert.deepEqual(Object.keys(listing.fields.summary).sort(), ["en-US", "uk"]);
assert.deepEqual(Object.keys(listing.fields.description).sort(), ["en-US", "uk"]);
for (const text of Object.values(listing.fields.summary)) {
  assert.equal(text.length <= 250, true, `Summary is ${text.length} characters`);
}
for (const text of Object.values(listing.fields.description)) {
  assert.equal(text.includes("{"), false, "Descriptions are read from their files");
  assert.match(text, /DRM/);
}
assert.equal(listing.screenshots.length >= 5, true);
for (const shot of listing.screenshots) {
  // JPEG files start with FF D8.
  assert.equal(shot.bytes[0] === 0xff && shot.bytes[1] === 0xd8, true, `${shot.name} is a JPEG image`);
  assert.deepEqual(Object.keys(shot.caption).sort(), ["en-US", "uk"]);
}
// README shows the same images.
const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
for (const image of readme.matchAll(/docs\/screenshots\/[\w.-]+/g)) {
  assert.equal(fs.existsSync(path.join(root, image[0])), true, `${image[0]} exists`);
}

// --- Invalid listings are refused before anything is sent ---------------------------

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "anydownload-amo-"));
function refuses(value, pattern) {
  const file = path.join(scratch, "listing.json");
  fs.writeFileSync(file, JSON.stringify(value));
  assert.throws(() => Listing.readListing(file), pattern);
}
refuses({ fields: {} }, /id or slug/);
refuses({ addon: "x@y.z", fields: { summary: "text" } }, /by language/);
refuses({ addon: "x@y.z", fields: { summary: { "en-US": "x".repeat(251) } } }, /limit is 250/);
refuses({ addon: "x@y.z", fields: { summary: { "../en": "x" } } }, /invalid language code/);
refuses({ addon: "x@y.z", fields: { description: { "en-US": { file: "../../etc/passwd" } } } }, /next to the listing/);
refuses({ addon: "x@y.z", fields: { homepage: { "en-US": "javascript:alert(1)" } } }, /https address/);
refuses({ addon: "x@y.z", fields: { tags: ["a", "a"] } }, /different tag names/);
refuses({ addon: "x@y.z", screenshots: [{ file: "../../../outside.png" }] }, /outside the repository/);
fs.rmSync(scratch, { recursive: true, force: true });

// --- The token is a valid, short-lived HS256 JWT ------------------------------------

const token = Listing.createToken("user:1:2", "secret", 1800000000, "nonce");
const [head, body, signature] = token.split(".");
assert.deepEqual(JSON.parse(Buffer.from(head, "base64url")), { alg: "HS256", typ: "JWT" });
assert.deepEqual(JSON.parse(Buffer.from(body, "base64url")), { iss: "user:1:2", jti: "nonce", iat: 1800000000, exp: 1800000060 });
assert.equal(signature, crypto.createHmac("sha256", "secret").update(`${head}.${body}`).digest("base64url"));
assert.notEqual(Listing.createToken("user:1:2", "secret"), Listing.createToken("user:1:2", "secret"), "Every request gets its own nonce");

// --- The requests sent to AMO -----------------------------------------------------

(async () => {
  const base = "https://amo.test/api/v5/addons/addon/page-image-downloader%40local.invalid/";
  const knownTags = ["download", "streaming", "video downloader", "youtube", "social media"];
  // A small stand-in for AMO that remembers the screenshots it was given.
  function fakeAmo(previews) {
    const amo = { calls: [], previews: previews.map((preview) => ({ position: 0, caption: null, ...preview })), nextId: 100, waits: [], lines: [] };
    amo.fetch = async (url, options) => {
      const record = { method: options.method, url, type: options.headers["Content-Type"] || "", authorized: /^JWT \S+\.\S+\.\S+$/.test(options.headers.Authorization) };
      if (options.body instanceof FormData) {
        const image = options.body.get("image");
        record.image = { name: image.name, type: image.type, size: image.size };
      } else if (options.body) {
        record.body = JSON.parse(options.body);
      }
      amo.calls.push(record);
      const answer = (value, status = 200) => new Response(value === null ? null : JSON.stringify(value), { status });
      const id = Number((/previews\/(\d+)\/$/.exec(url) || [])[1]);
      if (url.endsWith("/addons/tags/")) {
        return answer(knownTags);
      }
      if (options.method === "GET") {
        return answer({ previews: amo.previews });
      }
      if (options.method === "DELETE") {
        amo.previews = amo.previews.filter((preview) => preview.id !== id);
        return answer(null, 204);
      }
      if (options.method === "POST") {
        amo.nextId += 1;
        amo.previews.push({ id: amo.nextId, position: 0, caption: null });
        return answer({ id: amo.nextId, position: 0, caption: null }, 201);
      }
      if (id) {
        Object.assign(amo.previews.find((preview) => preview.id === id), record.body);
      }
      return answer({});
    };
    amo.run = (extra) => Listing.syncListing({
      listing, issuer: "user:1:2", secret: "secret", api: "https://amo.test/api/v5/", fetch: amo.fetch,
      log: (line) => amo.lines.push(line), sleep: async (milliseconds) => amo.waits.push(milliseconds), ...extra
    });
    amo.changes = () => amo.calls.filter((call) => call.method !== "GET").map((call) => `${call.method} ${call.url.replace(base, "")}`);
    amo.matches = () => amo.previews.length === listing.screenshots.length && listing.screenshots.every((shot, index) => {
      const preview = amo.previews.find((item) => item.position === index);
      return preview && JSON.stringify(preview.caption) === JSON.stringify(shot.caption);
    });
    return amo;
  }
  const count = listing.screenshots.length;

  // Replacing everything: text, then old screenshots out and all new ones in.
  const replaced = fakeAmo([{ id: 7 }, { id: 8 }]);
  await replaced.run({ replaceScreenshots: true });
  const calls = replaced.calls;
  assert.equal(calls.every((call) => call.authorized), true, "Every request is signed");
  assert.deepEqual(calls.slice(0, 5).map((call) => `${call.method} ${call.url}`), [
    "GET https://amo.test/api/v5/addons/tags/", `GET ${base}`, `PATCH ${base}`, `DELETE ${base}previews/7/`, `DELETE ${base}previews/8/`
  ]);
  assert.equal(calls[2].type, "application/json");
  assert.deepEqual(Object.keys(calls[2].body).sort(), ["description", "homepage", "name", "summary", "tags"]);
  assert.equal(calls[2].body.description["en-US"], listing.fields.description["en-US"]);
  assert.deepEqual(calls[5], {
    method: "POST", url: `${base}previews/`, type: "", authorized: true,
    image: { name: listing.screenshots[0].name, type: "image/jpeg", size: listing.screenshots[0].bytes.length }
  });
  assert.deepEqual(calls[6], {
    method: "PATCH", url: `${base}previews/101/`, type: "application/json", authorized: true,
    body: { position: 0, caption: listing.screenshots[0].caption }
  });
  assert.equal(replaced.changes().length, 3 + count * 2);
  assert.equal(replaced.matches(), true);
  assert.equal(replaced.waits.length, count + 1, "It waits after every upload before captioning it, and before checking");

  // An interrupted run is finished without sending what is already there. This
  // is the state a real run left: captions on the first and third screenshot,
  // two uploads whose caption AMO dropped, and three screenshots missing.
  const interrupted = fakeAmo([
    { id: 55, position: 0, caption: listing.screenshots[0].caption },
    { id: 62, position: 0 },
    { id: 64, position: 0 },
    { id: 63, position: 2, caption: listing.screenshots[2].caption }
  ]);
  await interrupted.run({ text: false });
  assert.deepEqual(interrupted.changes(), [
    "PATCH previews/62/", "PATCH previews/64/",
    "POST previews/", "PATCH previews/101/", "POST previews/", "PATCH previews/102/", "POST previews/", "PATCH previews/103/"
  ]);
  assert.deepEqual(interrupted.calls.filter((call) => call.url.endsWith("previews/64/"))[0].body, { position: 3, caption: listing.screenshots[3].caption });
  assert.equal(interrupted.matches(), true);

  // Screenshots added by hand on the website, in another order and with only
  // an English caption, are recognised: they get the missing translation and
  // their place, and nothing is uploaded again.
  const byHand = fakeAmo(listing.screenshots.map((shot, index) => ({ id: 50 - index, position: count - 1 - index, caption: { "en-US": shot.caption["en-US"] } })));
  await byHand.run({ text: false });
  assert.equal(byHand.changes().every((change) => change.startsWith("PATCH previews/")), true);
  assert.equal(byHand.changes().length, count);
  assert.equal(byHand.matches(), true);

  // A listing that already matches only loses a screenshot it does not list.
  const complete = fakeAmo(listing.screenshots.map((shot, index) => ({ id: index + 1, position: index, caption: shot.caption })).concat({ id: 99, position: 99 }));
  await complete.run({ text: false });
  assert.deepEqual(complete.changes(), ["DELETE previews/99/"]);
  complete.calls.length = 0;
  await complete.run({ text: false });
  assert.deepEqual(complete.changes(), [], "Nothing is sent when nothing differs");
  await complete.run({ screenshots: false });
  assert.deepEqual(complete.changes(), ["PATCH "]);

  // A caption AMO did not keep is reported instead of being taken on trust.
  const forgetful = fakeAmo([]);
  const keep = forgetful.fetch;
  forgetful.fetch = async (url, options) => {
    const response = await keep(url, options);
    if (options.method === "PATCH" && url.endsWith("previews/102/")) {
      forgetful.previews.find((preview) => preview.id === 102).caption = null;
    }
    return response;
  };
  await assert.rejects(forgetful.run({ text: false }), new RegExp(`did not keep the caption or place of: ${listing.screenshots[1].name}\\. Run this again`));

  const fakeFetch = fakeAmo([]).fetch;
  const callsBefore = [];
  // A tag AMO does not know stops the run before anything is changed.
  await assert.rejects(Listing.syncListing({
    listing: { ...listing, fields: { tags: ["download", "made up"] } }, issuer: "a", secret: "b", api: "https://amo.test/api/v5",
    fetch: async (url, options) => {
      callsBefore.push(options.method);
      return fakeFetch(url, options);
    }
  }), /does not have these tags: made up/);
  assert.deepEqual(callsBefore, ["GET"]);
  // An error answer is reported with what AMO said.
  await assert.rejects(Listing.syncListing({
    listing: { addon: "x@y.z", fields: {}, screenshots: null }, issuer: "a", secret: "b", api: "https://amo.test/api/v5",
    fetch: async () => new Response('{"detail":"Authentication credentials were not provided."}', { status: 401 })
  }), /HTTP 401: .*credentials were not provided/);
  await assert.rejects(Listing.syncListing({ listing, issuer: "", secret: "", fetch: fakeFetch }), /WEB_EXT_API_KEY/);

  // AMO throttles changes; the script waits as long as it is told and repeats.
  const waits = [];
  let throttled = 2;
  const patches = [];
  await Listing.syncListing({
    listing: { addon: "x@y.z", fields: { summary: { "en-US": "Text" } }, screenshots: null }, issuer: "a", secret: "b", api: "https://amo.test/api/v5",
    sleep: async (milliseconds) => waits.push(milliseconds),
    fetch: async (_url, options) => {
      if (options.method !== "PATCH") {
        return new Response("{}");
      }
      patches.push(options.headers.Authorization);
      if (throttled > 0) {
        throttled -= 1;
        return throttled
          ? new Response('{"detail":"Request was throttled. Expected available in 57 seconds."}', { status: 429 })
          : new Response('{"detail":"Request was throttled."}', { status: 429, headers: { "Retry-After": "9" } });
      }
      return new Response("{}");
    }
  });
  assert.deepEqual(waits, [59000, 11000]);
  assert.equal(new Set(patches).size, 3, "A repeated request is signed again");
  // A wait as long as the daily limit is not slept through.
  await assert.rejects(Listing.syncListing({
    listing: { addon: "x@y.z", fields: { summary: { "en-US": "Text" } }, screenshots: null }, issuer: "a", secret: "b", api: "https://amo.test/api/v5",
    sleep: async () => assert.fail("must not wait"),
    fetch: async (_url, options) => (options.method === "PATCH"
      ? new Response('{"detail":"Request was throttled. Expected available in 40000 seconds."}', { status: 429 })
      : new Response("{}"))
  }), /asked to wait 667 min\. Run this again later/);

  console.log("All AMO listing checks passed.");
  require("./support/finished.cjs")();
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
