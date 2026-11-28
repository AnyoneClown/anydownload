#!/usr/bin/env node
"use strict";

// Update the add-on's page on addons.mozilla.org from amo/listing.json: its
// summary, description, homepage, tags and screenshots. The texts and images
// live in the repository so a change to the listing is reviewed like code.
//
//   node scripts/amo-listing.cjs --dry-run   check the files and print the plan
//   node scripts/amo-listing.cjs             apply it (needs WEB_EXT_API_KEY and
//                                            WEB_EXT_API_SECRET, the same AMO API
//                                            credentials web-ext sign uses)
//   --text-only / --screenshots-only         send one part
//   --replace-screenshots                    upload every image again; without it
//                                            images already on the listing are kept
//                                            and only missing ones and captions sent
//
// AMO limits an author to 3 changes a minute, 10 an hour and 24 a day, and a
// release uses some of them. The script waits when told to and can be run
// again after it stops: it continues where it stopped.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const DEFAULT_LISTING = path.join(ROOT, "amo", "listing.json");
const DEFAULT_API = "https://addons.mozilla.org/api/v5";
const LIMITS = Object.freeze({
  summary: 250,
  caption: 280,
  tags: 10,
  screenshots: 10,
  screenshotBytes: 4 * 1024 * 1024,
  throttleRetries: 8,
  uploadSettleSeconds: 20,
  // The longest wait worth sleeping through is the hourly limit.
  throttleWaitSeconds: 3900
});
const IMAGE_TYPES = Object.freeze({ ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png" });

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function translated(value, name, directory) {
  if (!isRecord(value) || !Object.keys(value).length) {
    throw new Error(`${name} must list its text by language, for example {"en-US": "…"}.`);
  }
  const result = {};
  for (const [locale, entry] of Object.entries(value)) {
    if (!/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(locale)) {
      throw new Error(`${name} has an invalid language code: ${locale}`);
    }
    let text = entry;
    if (isRecord(entry) && typeof entry.file === "string") {
      const file = path.resolve(directory, entry.file);
      if (!file.startsWith(directory + path.sep)) {
        throw new Error(`${name}.${locale} must be a file next to the listing.`);
      }
      text = fs.readFileSync(file, "utf8").trim();
    }
    if (typeof text !== "string" || !text.trim()) {
      throw new Error(`${name}.${locale} is empty.`);
    }
    result[locale] = text;
  }
  return result;
}

function readListing(file = DEFAULT_LISTING) {
  const directory = path.dirname(path.resolve(file));
  const source = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!isRecord(source) || typeof source.addon !== "string" || !/^[\w.@{}-]{3,100}$/.test(source.addon)) {
    throw new Error("listing.json needs the add-on's id or slug in \"addon\".");
  }
  const fields = {};
  const given = isRecord(source.fields) ? source.fields : {};
  for (const name of ["name", "summary", "description", "homepage"]) {
    if (given[name] !== undefined) {
      fields[name] = translated(given[name], name, directory);
    }
  }
  for (const [locale, text] of Object.entries(fields.summary || {})) {
    if (text.length > LIMITS.summary) {
      throw new Error(`The ${locale} summary has ${text.length} characters; the limit is ${LIMITS.summary}.`);
    }
  }
  for (const [locale, url] of Object.entries(fields.homepage || {})) {
    if (!/^https:\/\/[^\s]+$/.test(url)) {
      throw new Error(`The ${locale} homepage must be an https address.`);
    }
  }
  if (given.tags !== undefined) {
    if (!Array.isArray(given.tags) || given.tags.length > LIMITS.tags ||
      given.tags.some((tag) => typeof tag !== "string" || !tag.trim()) || new Set(given.tags).size !== given.tags.length) {
      throw new Error(`"tags" must be up to ${LIMITS.tags} different tag names.`);
    }
    fields.tags = given.tags.slice();
  }
  const screenshots = [];
  const listed = source.screenshots === undefined ? null : source.screenshots;
  if (listed !== null) {
    if (!Array.isArray(listed) || listed.length > LIMITS.screenshots) {
      throw new Error(`"screenshots" must be a list of up to ${LIMITS.screenshots} images.`);
    }
    for (const entry of listed) {
      if (!isRecord(entry) || typeof entry.file !== "string") {
        throw new Error("Every screenshot needs a \"file\".");
      }
      const imagePath = path.resolve(directory, entry.file);
      if (!imagePath.startsWith(ROOT + path.sep)) {
        throw new Error(`${entry.file} is outside the repository.`);
      }
      const type = IMAGE_TYPES[path.extname(imagePath).toLowerCase()];
      if (!type) {
        throw new Error(`${entry.file} must be a JPEG or PNG image.`);
      }
      const bytes = fs.readFileSync(imagePath);
      if (!bytes.length || bytes.length > LIMITS.screenshotBytes) {
        throw new Error(`${entry.file} must be between 1 byte and ${LIMITS.screenshotBytes / 1024 / 1024} MiB.`);
      }
      const caption = entry.caption === undefined ? null : translated(entry.caption, `${entry.file} caption`, directory);
      for (const [locale, text] of Object.entries(caption || {})) {
        if (text.length > LIMITS.caption) {
          throw new Error(`The ${locale} caption of ${entry.file} is longer than ${LIMITS.caption} characters.`);
        }
      }
      screenshots.push({ name: path.basename(imagePath), type, bytes, caption });
    }
  }
  return { addon: source.addon, fields, screenshots: listed === null ? null : screenshots };
}

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

// AMO accepts a short-lived HS256 token made from the API key and secret.
function createToken(issuer, secret, nowSeconds = Math.floor(Date.now() / 1000), nonce = crypto.randomUUID()) {
  const head = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = base64url(JSON.stringify({ iss: issuer, jti: nonce, iat: nowSeconds, exp: nowSeconds + 60 }));
  const signature = crypto.createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${signature}`;
}

function describe(listing) {
  const lines = [`Add-on: ${listing.addon}`];
  for (const [name, value] of Object.entries(listing.fields)) {
    if (Array.isArray(value)) {
      lines.push(`${name}: ${value.join(", ")}`);
    } else {
      for (const [locale, text] of Object.entries(value)) {
        lines.push(`${name} [${locale}]: ${text.length} characters`);
      }
    }
  }
  if (listing.screenshots) {
    lines.push(`screenshots: ${listing.screenshots.length}`);
    listing.screenshots.forEach((shot, index) => lines.push(`  ${index + 1}. ${shot.name}, ${(shot.bytes.length / 1024).toFixed(0)} KiB`));
  }
  return lines;
}

async function syncListing(options) {
  const { listing, issuer, secret } = options;
  const api = String(options.api || DEFAULT_API).replace(/\/+$/, "");
  const fetchImpl = options.fetch || fetch;
  const log = options.log || (() => {});
  const sleep = options.sleep || ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  if (!issuer || !secret) {
    throw new Error("WEB_EXT_API_KEY and WEB_EXT_API_SECRET are required.");
  }
  const base = `${api}/addons/addon/${encodeURIComponent(listing.addon)}/`;

  async function call(method, url, body, attempt = 0) {
    // A token is single use, so a repeated request gets a new one.
    const headers = { Authorization: `JWT ${createToken(issuer, secret)}`, Accept: "application/json" };
    let payload;
    if (body instanceof FormData) {
      payload = body;
    } else if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const response = await fetchImpl(url, { method, headers, body: payload, signal: AbortSignal.timeout(120000) });
    const text = await response.text();
    if (response.status === 429) {
      // AMO lets an author change an add-on 3 times a minute, 10 times an
      // hour and 24 times a day, and says how long to wait.
      const stated = Number(response.headers.get("Retry-After")) || Number((/in (\d+) seconds?/.exec(text) || [])[1]) || 60;
      if (stated > LIMITS.throttleWaitSeconds || attempt >= LIMITS.throttleRetries) {
        throw new Error(`AMO's limit for changes is used up; it asked to wait ${Math.ceil(stated / 60)} min. ` +
          "Run this again later: it continues where it stopped.");
      }
      const seconds = Math.max(stated, 1) + 2;
      log(`AMO asked to wait ${seconds} s before the next change.`);
      await sleep(seconds * 1000);
      return call(method, url, body, attempt + 1);
    }
    if (!response.ok) {
      throw new Error(`${method} ${url} answered HTTP ${response.status}: ${text.slice(0, 1000)}`);
    }
    return text ? JSON.parse(text) : null;
  }

  if (listing.fields.tags) {
    const allowed = await call("GET", `${api}/addons/tags/`);
    const unknown = listing.fields.tags.filter((tag) => !allowed.includes(tag));
    if (unknown.length) {
      throw new Error(`AMO does not have these tags: ${unknown.join(", ")}`);
    }
  }
  const current = await call("GET", base);
  if (options.text !== false && Object.keys(listing.fields).length) {
    await call("PATCH", base, listing.fields);
    log(`Updated ${Object.keys(listing.fields).join(", ")}.`);
  }
  if (options.screenshots !== false && listing.screenshots) {
    const shots = listing.screenshots;
    const hasCaption = (preview, shot) => Boolean(shot.caption) && isRecord(preview.caption) &&
      Object.entries(shot.caption).every(([locale, text]) => preview.caption[locale] === text);
    // Every change counts against AMO's limits, so screenshots already on the
    // listing are kept; --replace-screenshots sends them all again after the
    // images themselves changed. A screenshot is recognised by its caption in
    // any one language, so one captioned by hand on the website is kept too.
    // One without a known caption is an upload this script did not finish, and
    // those were made in listing order, so the oldest is the first one missing.
    let existing = (current.previews || []).slice().sort((first, second) => first.id - second.id);
    if (options.replaceScreenshots) {
      for (const preview of existing) {
        await call("DELETE", `${base}previews/${preview.id}/`);
      }
      log(`Removed ${existing.length} screenshot(s).`);
      existing = [];
    }
    const placed = shots.map(() => null);
    const unrecognised = [];
    for (const preview of existing) {
      const index = shots.findIndex((shot, position) => !placed[position] && isRecord(preview.caption) &&
        Object.entries(shot.caption || {}).some(([locale, text]) => preview.caption[locale] === text));
      if (index >= 0) {
        placed[index] = preview;
      } else {
        unrecognised.push(preview);
      }
    }
    for (const index of placed.keys()) {
      if (!placed[index] && unrecognised.length) {
        placed[index] = unrecognised.shift();
      }
    }
    for (const preview of unrecognised) {
      await call("DELETE", `${base}previews/${preview.id}/`);
      log("Removed a screenshot that is not in the listing.");
    }
    let changed = unrecognised.length > 0;
    for (const [index, shot] of shots.entries()) {
      let preview = placed[index];
      if (!preview) {
        const form = new FormData();
        form.append("image", new Blob([shot.bytes], { type: shot.type }), shot.name);
        preview = await call("POST", `${base}previews/`, form);
        log(`Uploaded ${shot.name}.`);
        // AMO finishes an upload in the background and then saves it again,
        // which undoes a caption set too soon.
        await sleep(LIMITS.uploadSettleSeconds * 1000);
        changed = true;
      }
      if (preview.position !== index || (shot.caption && !hasCaption(preview, shot))) {
        const details = { position: index };
        if (shot.caption) {
          details.caption = shot.caption;
        }
        await call("PATCH", `${base}previews/${preview.id}/`, details);
        log(`Set the caption and place of ${shot.name}.`);
        changed = true;
      }
    }
    if (changed) {
      await sleep(LIMITS.uploadSettleSeconds * 1000);
      const result = ((await call("GET", base)).previews || []).slice().sort((first, second) => first.position - second.position);
      const wrong = shots.filter((shot, index) => !result[index] || result[index].position !== index || (shot.caption && !hasCaption(result[index], shot)));
      if (result.length !== shots.length || wrong.length) {
        throw new Error(`AMO shows ${result.length} of ${shots.length} screenshots and did not keep the caption or place of: ` +
          `${wrong.map((shot) => shot.name).join(", ") || "none"}. Run this again to finish.`);
      }
    }
    log(`All ${shots.length} screenshots are on the listing.`);
  }
  return true;
}

async function main(argv) {
  const dryRun = argv.includes("--dry-run");
  const fileArgument = argv.find((value) => value.startsWith("--listing="));
  const listing = readListing(fileArgument ? path.resolve(fileArgument.slice("--listing=".length)) : DEFAULT_LISTING);
  for (const line of describe(listing)) {
    console.log(line);
  }
  if (dryRun) {
    console.log("Dry run: nothing was sent.");
    return;
  }
  await syncListing({
    listing,
    api: process.env.AMO_API_URL,
    issuer: process.env.WEB_EXT_API_KEY,
    secret: process.env.WEB_EXT_API_SECRET,
    text: !argv.includes("--screenshots-only"),
    screenshots: !argv.includes("--text-only"),
    replaceScreenshots: argv.includes("--replace-screenshots"),
    log: (line) => console.log(line)
  });
  console.log("The listing is up to date.");
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message || error);
    process.exitCode = 1;
  });
}

module.exports = { LIMITS, createToken, describe, readListing, syncListing };
