"use strict";

// Builds the AnyDownload website into site/dist.
//
//   node scripts/build-site.cjs
//
// Pages come from site/content: one dictionary per language (en.cjs, uk.cjs)
// for the landing page and the shared header and footer, and one HTML fragment
// per legal page and language in site/content/legal. Everything in site/static
// is copied as it is. The result is plain files: no script on the site talks to
// another host, and site/static/_headers forbids it.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const siteDir = path.join(root, "site");
const staticDir = path.join(siteDir, "static");
const outDir = path.join(siteDir, "dist");

const SITE = "https://anydownload.anyoneclown.com";
const REPO = "https://github.com/AnyoneClown/anydownload";
const EMAIL = "anydownload@anyoneclown.com";
// When each legal page last changed, and a hash of its text in both
// languages. tests/site-tests.cjs fails when the text changes but the hash
// does not: then set that page's date to the day of the change, and its hash
// to the one the test prints.
const LEGAL = Object.freeze({
  privacy: Object.freeze({ updated: "2026-12-21", sha256: "4200f4e4aed652c921ecc0a25e8e3d3a2793d0874acd2e94bdd2e45ec6f89088" }),
  terms: Object.freeze({ updated: "2026-12-05", sha256: "a41a2c282dea4a609a5e810aafe6a206f3fd52a52530335c1926db5daaf23732" })
});
const UPDATED = Object.values(LEGAL).map((entry) => entry.updated).sort().at(-1);
const LOCALES = ["en", "uk"];

// (file name, kind, selected when the page loads); alt text comes from the dictionary.
const TILES = [
  ["alpine-ridge", "image", true],
  ["quiet-bay", "image", true],
  ["forest-stream", "image", true],
  ["lake-at-dusk", "image", false],
  ["blue-harbour", "image", true],
  ["tuscan-hill", "image", false],
  ["evening-field", "image", true],
  ["hidden-waterfall", "image", false],
  ["cloud-peak", "image", false],
  ["red-boat", "video", true],
  ["castle-road", "image", false],
  ["violet-petals", "image", false]
];

const SHOTS = ["popup", "filters", "preview", "streaming-video", "downloads", "trackers"];

function esc(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const versions = new Map();
function asset(file) {
  if (!versions.has(file)) {
    const hash = crypto.createHash("sha256").update(fs.readFileSync(path.join(staticDir, file))).digest("hex");
    versions.set(file, hash.slice(0, 10));
  }
  return `/${file}?v=${versions.get(file)}`;
}

function prefix(locale) {
  return locale === "en" ? "" : `/${locale}`;
}

function links(locale) {
  return {
    home: `${prefix(locale)}/`,
    privacy: `${prefix(locale)}/privacy/`,
    terms: `${prefix(locale)}/terms/`,
    amo: `https://addons.mozilla.org/${locale === "uk" ? "uk" : "en-US"}/firefox/addon/anydownload-media-downloader/`,
    repo: REPO,
    changelog: `${REPO}/blob/main/CHANGELOG.md`,
    credits: `${REPO}/blob/main/docs/screenshots/CREDITS.md`,
    licence: `${REPO}/blob/main/LICENSE`,
    issues: `${REPO}/issues`,
    email: EMAIL,
    site: SITE
  };
}

// Dictionary text may hold {privacy}, {terms}, {repo} and the other link names.
function fill(text, locale) {
  const map = links(locale);
  return String(text).replace(/\{(\w+)\}/g, (match, key) => (key in map ? map[key] : match));
}

const DOWNLOAD_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11"/><path d="m7 11 5 5 5-5"/><path d="M5 20h14"/></svg>';

function layout({ locale, t, page, title, description, main, current }) {
  const url = links(locale);
  const other = LOCALES.find((code) => code !== locale);
  const pagePath = { home: "/", privacy: "/privacy/", terms: "/terms/" }[page];
  const alternates = pagePath
    ? LOCALES.map((code) => `<link rel="alternate" hreflang="${code}" href="${SITE}${prefix(code)}${pagePath}">`).join("\n") +
      `\n<link rel="alternate" hreflang="x-default" href="${SITE}${pagePath}">`
    : "";
  const canonical = pagePath ? `<link rel="canonical" href="${SITE}${prefix(locale)}${pagePath}">` : '<meta name="robots" content="noindex">';
  // Links marked "wide" are left out of the header on a phone; the hero and the footer repeat them.
  const navLink = (key, href, label, wide) =>
    `<a href="${href}"${wide ? ' class="nav-wide"' : ""}${current === key ? ' aria-current="page"' : ""}>${esc(label)}</a>`;
  return `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
${canonical}
${alternates}
<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#1c1f20" media="(prefers-color-scheme: dark)">
<meta property="og:type" content="website">
<meta property="og:site_name" content="AnyDownload">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:image" content="${SITE}/img/social-preview.jpg">
<meta property="og:url" content="${SITE}${prefix(locale)}${pagePath || "/"}">
<meta name="twitter:card" content="summary_large_image">
<link rel="icon" type="image/png" href="${asset("favicon.png")}">
<link rel="apple-touch-icon" href="${asset("img/icon-192.png")}">
<link rel="stylesheet" href="${asset("assets/site.css")}">
<script src="${asset("assets/site.js")}"></script>
</head>
<body>
<a class="skip-link" href="#main">${esc(t.skip)}</a>
<header class="site-header">
  <div class="wrap">
    <a class="brand" href="${url.home}"><img src="${asset("img/icon-96.png")}" width="32" height="32" alt="">AnyDownload</a>
    <nav class="site-nav" aria-label="${esc(t.navLabel)}">
      ${navLink("features", `${url.home}#features`, t.nav.features, true)}
      ${navLink("privacy", url.privacy, t.nav.privacy)}
      ${navLink("terms", url.terms, t.nav.terms)}
      <a class="nav-wide" href="${url.repo}">GitHub</a>
      <a href="${prefix(other)}${pagePath || "/"}" lang="${other}" hreflang="${other}">${esc(t.otherLanguage)}</a>
    </nav>
    <a class="button button-primary button-small" href="${url.amo}">${esc(t.install)}</a>
  </div>
</header>
<main id="main">
${main}
</main>
<footer class="site-footer">
  <div class="wrap">
    <ul class="footer-links">
      <li><a href="${url.privacy}">${esc(t.footer.privacy)}</a></li>
      <li><a href="${url.terms}">${esc(t.footer.terms)}</a></li>
      <li><a href="${url.repo}">${esc(t.footer.source)}</a></li>
      <li><a href="${url.changelog}">${esc(t.footer.changelog)}</a></li>
      <li><a href="${url.credits}">${esc(t.footer.credits)}</a></li>
      <li><a href="mailto:${EMAIL}">${EMAIL}</a></li>
    </ul>
    <p class="footer-note">${esc(t.footer.note)}</p>
  </div>
</footer>
</body>
</html>
`;
}

function manager(locale, t) {
  const d = t.demo;
  const counts = { all: TILES.length, video: TILES.filter((tile) => tile[1] === "video").length };
  counts.image = counts.all - counts.video;
  const strings = { selected: d.selected, download: d.download, saved: d.saved, savedTail: d.savedTail };
  const tiles = TILES.map(([name, kind, chosen], index) => `
        <li><button class="tile" type="button" data-kind="${kind}" aria-pressed="${chosen}">
          <img src="${asset(`img/demo/${name}.webp`)}" width="360" height="360" alt="${esc(d.alts[index])}" decoding="async">
          <span class="tile-number" aria-hidden="true"></span>${kind === "video" ? `
          <span class="tile-kind">${esc(d.video)} 0:09</span>` : ""}
        </button></li>`).join("");
  return `<section class="manager" data-manager data-strings="${esc(JSON.stringify(strings))}" aria-label="${esc(d.label)}">
      <div class="manager-head">
        <span class="manager-title">Northlight — Coast &amp; Mountains</span>
        <span class="manager-host">northlight.example</span>
      </div>
      <div class="manager-tools">
        <div class="segments" role="group" aria-label="${esc(d.show)}">
          <button type="button" data-show="all" aria-pressed="true">${esc(d.all)} (${counts.all})</button>
          <button type="button" data-show="image" aria-pressed="false">${esc(d.images)} (${counts.image})</button>
          <button type="button" data-show="video" aria-pressed="false">${esc(d.videos)} (${counts.video})</button>
        </div>
        <span class="manager-hint">${esc(d.hint)}</span>
      </div>
      <ul class="tiles">${tiles}
      </ul>
      <div class="manager-bar">
        <span class="manager-count" data-count aria-live="polite">${esc(d.selected.other.replace("{n}", TILES.filter((tile) => tile[2]).length))}</span>
        <button class="quiet" type="button" data-select-all>${esc(d.selectAll)}</button>
        <button class="quiet" type="button" data-deselect>${esc(d.deselect)}</button>
        <button class="manager-download" type="button" data-download>${DOWNLOAD_ICON}<span data-download-label>${esc(d.download.other.replace("{n}", TILES.filter((tile) => tile[2]).length))}</span></button>
      </div>
      <p class="manager-status" data-status role="status" hidden></p>
    </section>`;
}

function home(locale, t) {
  const url = links(locale);
  const tour = t.tour.items.map((item, index) => {
    const shot = SHOTS[index];
    return `
      <div class="tour-item${index === 0 ? " is-active" : ""}">
        <div class="tour-text">
          <h3><button type="button">${esc(item.title)}</button></h3>
          <p>${esc(item.text)}</p>
        </div>
        <figure class="tour-shot shot">
          <img src="${asset(`img/shots/${shot}-960.webp`)}" srcset="${asset(`img/shots/${shot}-960.webp`)} 960w, ${asset(`img/shots/${shot}-1600.webp`)} 1600w" sizes="(min-width: 940px) 62vw, 94vw" width="1600" height="1000" alt="${esc(item.alt)}" loading="lazy" decoding="async">
        </figure>
      </div>`;
  }).join("");
  const asks = t.access.rows.map(([what, when]) => `
          <tr><th scope="row">${esc(what)}</th><td>${esc(when)}</td></tr>`).join("");
  const facts = t.facts.items.map(([term, text]) => `
      <div><dt>${esc(term)}</dt><dd>${fill(text, locale)}</dd></div>`).join("");
  const structured = {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: "AnyDownload",
    applicationCategory: "BrowserApplication",
    operatingSystem: "Firefox 140+, Firefox for Android 142+",
    description: t.description,
    url: `${SITE}${prefix(locale)}/`,
    downloadUrl: url.amo,
    license: url.licence,
    offers: { "@type": "Offer", price: "0", priceCurrency: "USD" }
  };
  const main = `<section class="hero">
  <div class="wrap">
    <div>
      <h1>${esc(t.hero.title)}</h1>
      <p class="hero-lede">${esc(t.hero.lede)}</p>
      <div class="hero-actions">
        <a class="button button-primary" href="${url.amo}">${DOWNLOAD_ICON}${esc(t.install)}</a>
        <a class="button" href="${url.repo}">${esc(t.hero.source)}</a>
      </div>
      <p class="hero-note">${esc(t.hero.note)}</p>
    </div>
    ${manager(locale, t)}
  </div>
</section>

<section class="section tour-band" id="features">
  <div class="wrap">
    <h2 class="section-title">${esc(t.tour.title)}</h2>
    <div class="tour">${tour}
    </div>
  </div>
</section>

<section class="section access" id="access">
  <div class="wrap">
    <div>
      <h2 class="section-title">${esc(t.access.title)}</h2>
      <p class="section-lede">${esc(t.access.lede)}</p>
      <p class="access-more"><a href="${url.privacy}">${esc(t.access.more)}</a></p>
    </div>
    <table class="asks">
      <caption>${esc(t.access.caption)}</caption>
      <thead><tr><th scope="col">${esc(t.access.head[0])}</th><th scope="col">${esc(t.access.head[1])}</th></tr></thead>
      <tbody>${asks}
      </tbody>
    </table>
  </div>
</section>

<section class="section" id="facts">
  <div class="wrap">
    <h2 class="section-title">${esc(t.facts.title)}</h2>
    <dl class="facts">${facts}
    </dl>
  </div>
</section>

<section class="section closing">
  <div class="wrap">
    <h2 class="section-title">${esc(t.closing.title)}</h2>
    <a class="button button-primary" href="${url.amo}">${DOWNLOAD_ICON}${esc(t.install)}</a>
  </div>
</section>
<script type="application/ld+json">${JSON.stringify(structured).replace(/</g, "\\u003c")}</script>`;
  return layout({ locale, t, page: "home", title: t.title, description: t.description, main });
}

function legalHash(page) {
  const hash = crypto.createHash("sha256");
  for (const locale of LOCALES) {
    hash.update(fs.readFileSync(path.join(siteDir, "content", "legal", `${page}.${locale}.html`), "utf8").replace(/\r\n/g, "\n"));
    hash.update("\0");
  }
  return hash.digest("hex");
}

function legal(locale, t, page) {
  const body = fill(fs.readFileSync(path.join(siteDir, "content", "legal", `${page}.${locale}.html`), "utf8"), locale);
  const heading = /<h1>([^<]+)<\/h1>/.exec(body);
  const sections = Array.from(body.matchAll(/<h2 id="([a-z0-9-]+)">([^<]+)<\/h2>/g));
  if (!heading || !sections.length) throw new Error(`${page}.${locale}.html needs an <h1> and <h2 id="…"> sections`);
  const date = new Intl.DateTimeFormat(locale === "uk" ? "uk-UA" : "en-GB", { dateStyle: "long", timeZone: "UTC" })
    .format(new Date(`${LEGAL[page].updated}T00:00:00Z`));
  const contents = sections.map(([, id, text]) => `<li><a href="#${id}">${text}</a></li>`).join("\n        ");
  const dated = body.replace("</h1>", `</h1>\n<p class="doc-date">${esc(t.legal.updated)} <time datetime="${LEGAL[page].updated}">${esc(date)}</time></p>`);
  const main = `<div class="doc">
  <div class="wrap">
    <nav class="doc-nav" aria-label="${esc(t.legal.contents)}">
      <p>${esc(t.legal.contents)}</p>
      <ol>
        ${contents}
      </ol>
    </nav>
    <article class="doc-body">
${dated}
    </article>
  </div>
</div>`;
  return layout({ locale, t, page, current: page, title: `${heading[1]} – AnyDownload`, description: t.legal.descriptions[page], main });
}

function notFound(t) {
  const main = `<section class="notfound">
  <div class="wrap">
    <h1 class="section-title">${esc(t.notFound.title)}</h1>
    <p>${esc(t.notFound.text)}</p>
    <a class="button button-primary" href="/">${esc(t.notFound.back)}</a>
  </div>
</section>`;
  return layout({ locale: "en", t, page: "", title: `${t.notFound.title} – AnyDownload`, description: t.notFound.text, main });
}

function build(target = outDir, { quiet = false } = {}) {
  const write = (file, text) => {
    const destination = path.join(target, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, text);
  };
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(staticDir, target, { recursive: true, filter: (source) => path.basename(source) !== ".DS_Store" });
  const pages = [];
  for (const locale of LOCALES) {
    const t = require(path.join(siteDir, "content", `${locale}.cjs`));
    const base = prefix(locale).slice(1);
    write(path.join(base, "index.html"), home(locale, t));
    write(path.join(base, "privacy", "index.html"), legal(locale, t, "privacy"));
    write(path.join(base, "terms", "index.html"), legal(locale, t, "terms"));
    pages.push(`${prefix(locale)}/`, `${prefix(locale)}/privacy/`, `${prefix(locale)}/terms/`);
    if (locale === "en") write("404.html", notFound(t));
  }
  write("sitemap.xml", `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${pages.map((page) => `  <url><loc>${SITE}${page}</loc><lastmod>${(LEGAL[page.split("/").at(-2)] || {}).updated || UPDATED}</lastmod></url>`).join("\n")}
</urlset>
`);
  write("robots.txt", `User-agent: *\nAllow: /\n\nSitemap: ${SITE}/sitemap.xml\n`);
  if (!quiet) console.log(`Built ${pages.length + 1} pages into ${path.relative(root, target)}`);
  return pages;
}

if (require.main === module) build();

module.exports = { build, legalHash, siteDir, LEGAL, LOCALES, SITE };
