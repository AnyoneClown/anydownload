"use strict";

// The website (site/, built by scripts/build-site.cjs): both languages say the
// same things, every page builds, and no page reaches for another host.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Site = require("../scripts/build-site.cjs");

function shape(value, trail = "") {
  if (Array.isArray(value)) return value.flatMap((item, index) => shape(item, `${trail}[${index}]`));
  if (value && typeof value === "object") {
    return Object.keys(value).sort().flatMap((key) => shape(value[key], `${trail}.${key}`));
  }
  return [trail];
}

const en = require(path.join(Site.siteDir, "content", "en.cjs"));
const uk = require(path.join(Site.siteDir, "content", "uk.cjs"));

// Ukrainian has more plural forms, so those three entries are compared apart.
const PLURALS = ["selected", "download", "saved"];
const withoutPlurals = (dictionary) => ({
  ...dictionary,
  demo: Object.fromEntries(Object.entries(dictionary.demo).filter(([key]) => !PLURALS.includes(key)))
});
assert.deepEqual(shape(withoutPlurals(uk)), shape(withoutPlurals(en)), "uk.cjs and en.cjs hold the same entries");
for (const key of PLURALS) {
  assert.deepEqual(Object.keys(en.demo[key]).sort(), ["one", "other"]);
  assert.deepEqual(Object.keys(uk.demo[key]).sort(), ["few", "many", "one", "other"]);
  for (const text of [...Object.values(en.demo[key]), ...Object.values(uk.demo[key])]) assert.match(text, /\{n\}/);
}

const sectionIds = (page, locale) => Array.from(
  fs.readFileSync(path.join(Site.siteDir, "content", "legal", `${page}.${locale}.html`), "utf8").matchAll(/<h2 id="([a-z0-9-]+)">/g),
  (match) => match[1]
);
for (const page of ["privacy", "terms"]) {
  assert.deepEqual(sectionIds(page, "uk"), sectionIds(page, "en"), `${page}: the same sections in both languages`);
}

// A legal page whose text changed must show the day it changed.
for (const [page, { updated, sha256 }] of Object.entries(Site.LEGAL)) {
  assert.match(updated, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(Site.legalHash(page) === sha256,
    `site/content/legal/${page}.*.html changed: in scripts/build-site.cjs set LEGAL.${page}.updated to the day of the change and its sha256 to "${Site.legalHash(page)}"`);
}

const target = fs.mkdtempSync(path.join(os.tmpdir(), "anydownload-site-"));
try {
  const pages = Site.build(target, { quiet: true });
  assert.deepEqual(pages, ["/", "/privacy/", "/terms/", "/uk/", "/uk/privacy/", "/uk/terms/"]);
  for (const page of [...pages, "/404.html"]) {
    const file = path.join(target, page.endsWith("/") ? `${page}index.html` : page);
    const html = fs.readFileSync(file, "utf8");
    // assert.ok keeps a failure to one line; doesNotMatch would print the whole page.
    assert.ok(!/\{(?:home|privacy|terms|amo|repo|changelog|credits|licence|issues|email|site)\}/.test(html), `${page}: every link placeholder is filled`);
    assert.ok(!/\sstyle="/.test(html), `${page}: no inline styles, the content policy forbids them`);
    assert.ok(!/<(?:script|link|img|source)\b[^>]*\s(?:src|href|srcset)="(?:https?:)?\/\//.test(html.replace(/<link rel="(?:canonical|alternate)"[^>]*>/g, "")), `${page}: nothing is loaded from another host`);
    for (const [, reference] of html.matchAll(/\s(?:src|href)="(\/[^"#?]*)(?:\?[^"]*)?(?:#[^"]*)?"/g)) {
      const local = path.join(target, reference.endsWith("/") ? `${reference}index.html` : reference);
      assert.ok(fs.existsSync(local), `${page}: ${reference} exists`);
    }
  }
  assert.match(fs.readFileSync(path.join(target, "_headers"), "utf8"), /Content-Security-Policy: default-src 'none'/);
  assert.match(fs.readFileSync(path.join(target, "sitemap.xml"), "utf8"), new RegExp(`${Site.SITE}/uk/terms/`));
  for (const page of ["privacy", "terms"]) {
    for (const prefix of ["", "/uk"]) {
      assert.ok(fs.readFileSync(path.join(target, `${prefix}/${page}/index.html`), "utf8").includes(`<time datetime="${Site.LEGAL[page].updated}">`),
        `${prefix}/${page}/ shows the day its text last changed`);
    }
    assert.ok(fs.readFileSync(path.join(target, "sitemap.xml"), "utf8").includes(`/${page}/</loc><lastmod>${Site.LEGAL[page].updated}</lastmod>`));
  }
} finally {
  fs.rmSync(target, { recursive: true, force: true });
}

console.log("Site tests passed.");
