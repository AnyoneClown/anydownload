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
  const calls = [];
  let nextId = 100;
  async function fakeFetch(url, options) {
    const record = { method: options.method, url, type: options.headers["Content-Type"] || "", authorized: /^JWT \S+\.\S+\.\S+$/.test(options.headers.Authorization) };
    if (options.body instanceof FormData) {
      const image = options.body.get("image");
      record.image = { name: image.name, type: image.type, size: image.size };
    } else if (options.body) {
      record.body = JSON.parse(options.body);
    }
    calls.push(record);
    const answer = (value, status = 200) => new Response(value === null ? null : JSON.stringify(value), { status });
    if (url.endsWith("/addons/tags/")) {
      return answer(["download", "streaming", "video downloader", "youtube", "social media"]);
    }
    if (options.method === "GET") {
      return answer({ previews: [{ id: 7 }, { id: 8 }] });
    }
    if (options.method === "DELETE") {
      return answer(null, 204);
    }
    if (options.method === "POST") {
      nextId += 1;
      return answer({ id: nextId }, 201);
    }
    return answer({});
  }
  const lines = [];
  const base = "https://amo.test/api/v5/addons/addon/page-image-downloader%40local.invalid/";
  const run = (extra) => Listing.syncListing({
    listing, issuer: "user:1:2", secret: "secret", api: "https://amo.test/api/v5/", fetch: fakeFetch, log: (line) => lines.push(line), ...extra
  });

  // Replacing everything: text, then old screenshots out and all new ones in.
  await run({ replaceScreenshots: true });
  assert.equal(calls.every((call) => call.authorized), true, "Every request is signed");
  assert.deepEqual(calls.slice(0, 5).map((call) => `${call.method} ${call.url}`), [
    "GET https://amo.test/api/v5/addons/tags/", `GET ${base}`, `PATCH ${base}`, `DELETE ${base}previews/7/`, `DELETE ${base}previews/8/`
  ]);
  assert.equal(calls[2].type, "application/json");
  assert.deepEqual(Object.keys(calls[2].body).sort(), ["description", "homepage", "name", "summary", "tags"]);
  assert.equal(calls[2].body.description["en-US"], listing.fields.description["en-US"]);
  const uploads = calls.slice(5);
  assert.equal(uploads.length, listing.screenshots.length * 2);
  assert.deepEqual(uploads[0], {
    method: "POST", url: `${base}previews/`, type: "", authorized: true,
    image: { name: listing.screenshots[0].name, type: "image/jpeg", size: listing.screenshots[0].bytes.length }
  });
  assert.deepEqual(uploads[1], {
    method: "PATCH", url: `${base}previews/101/`, type: "application/json", authorized: true,
    body: { position: 0, caption: listing.screenshots[0].caption }
  });
  assert.equal(uploads[uploads.length - 1].body.position, listing.screenshots.length - 1);

  // By default the screenshots already there are kept: the two existing ones
  // only get their captions, and the missing ones are uploaded.
  calls.length = 0;
  await run({ text: false });
  const changes = calls.filter((call) => call.method !== "GET");
  assert.deepEqual(changes.slice(0, 2).map((call) => `${call.method} ${call.url}`), [`PATCH ${base}previews/7/`, `PATCH ${base}previews/8/`]);
  assert.deepEqual(changes[0].body, { position: 0, caption: listing.screenshots[0].caption });
  assert.equal(changes.filter((call) => call.method === "POST").length, listing.screenshots.length - 2);
  assert.equal(changes.some((call) => call.method === "DELETE" || call.url === base), false);

  // A listing that already matches is left alone.
  calls.length = 0;
  const complete = listing.screenshots.map((shot, index) => ({ id: index + 1, position: index, caption: shot.caption }));
  await Listing.syncListing({
    listing, issuer: "a", secret: "b", api: "https://amo.test/api/v5", text: false,
    fetch: async (url, options) => {
      calls.push(options.method);
      return new Response(JSON.stringify(url.endsWith("/tags/") ? listing.fields.tags : { previews: complete.concat({ id: 99, position: 99, caption: null }) }));
    }
  });
  assert.deepEqual(calls, ["GET", "GET", "DELETE"], "Only the extra screenshot is removed");
  calls.length = 0;
  await run({ screenshots: false });
  assert.deepEqual(calls.map((call) => call.method), ["GET", "GET", "PATCH"]);

  // A tag AMO does not know stops the run before anything is changed.
  calls.length = 0;
  await assert.rejects(Listing.syncListing({
    listing: { ...listing, fields: { tags: ["download", "made up"] } }, issuer: "a", secret: "b", api: "https://amo.test/api/v5", fetch: fakeFetch
  }), /does not have these tags: made up/);
  assert.deepEqual(calls.map((call) => call.method), ["GET"]);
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
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
