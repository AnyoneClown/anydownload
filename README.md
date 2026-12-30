<p align="center">
  <img src="extension/icons/image-downloader-illustrated-v2-96.png" width="80" height="80" alt="">
</p>

<h1 align="center">AnyDownload</h1>

<p align="center">
  <b>Every photo and video on a page, in one click.</b><br>
  A media downloader for Firefox on desktop and Android.
</p>

<p align="center">
  <a href="https://addons.mozilla.org/firefox/addon/anydownload-media-downloader/"><img src="https://img.shields.io/amo/v/anydownload-media-downloader?label=Firefox%20Add-ons&color=c4532d" alt="Version on Firefox Add-ons"></a>
  <a href="https://addons.mozilla.org/firefox/addon/anydownload-media-downloader/"><img src="https://img.shields.io/amo/users/anydownload-media-downloader?color=c4532d" alt="Users"></a>
  <a href="https://github.com/AnyoneClown/anydownload/actions/workflows/ci.yml"><img src="https://github.com/AnyoneClown/anydownload/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/AnyoneClown/anydownload?color=4b5563" alt="MIT licence"></a>
</p>

<p align="center">
  <a href="https://addons.mozilla.org/firefox/addon/anydownload-media-downloader/"><b>Install from Firefox Add-ons →</b></a><br>
  <a href="https://anydownload.anyoneclown.com">Website</a> ·
  <a href="https://anydownload.anyoneclown.com/privacy/">Privacy policy</a> ·
  <a href="https://anydownload.anyoneclown.com/terms/">Terms of use</a>
</p>

![The media manager lists every photo and video found on a page](docs/screenshots/01-media-manager.jpg)

## What it does

AnyDownload finds the photos and videos on the page you are looking at and saves them in bulk. Open it from the toolbar or the Firefox Sidebar, pick what you want, and choose **Download**.

- **Full-size images and video files.** It prefers the original when a page shows a thumbnail that links to it. The manager leaves out icons, logos and tracking pixels, and you can filter by type, format, size and orientation.
- **Streaming video.** It saves HLS (`.m3u8`) and DASH (`.mpd`) streams as one MP4 file with sound, in the quality you choose. An optional video engine runs [yt-dlp](https://github.com/yt-dlp/yt-dlp) inside Firefox for sites that do not show their streams, including YouTube. Streams protected by DRM and live broadcasts are refused.
- **Bulk downloads.** A queue with pause, resume, automatic retries and history; a folder and filename template of your choice; images as one ZIP archive. Files wait while there is no network or a website stops answering, and a file whose connection breaks goes on where it stopped.
- **Whole pages and collections.** **Load entire page** scrolls a page and follows its Load more and Next links. Instagram posts, profiles, stories and highlights, Bunkr albums and files, and Picazor creator pages (full-size originals from every page of the list), have their own collectors.
- **Anonymous Instagram stories.** Watching a story on instagram.com does not list you among its viewers: AnyDownload stops the one request that marks it as seen. On by default; turn it off in Settings.
- **Trackers.** Check a page on a schedule and add new media to a review list, get a notification, or download it. Picazor creators are checked with the site's own collector: new files arrive in full size, videos included.
- **Minimal access.** It works on a page only when you open it there and asks for access to a site when a feature needs it; the one exception is www.instagram.com, granted at install for anonymous stories. Collections, history and settings stay in Firefox, and private windows keep their data separate.

The interface is in English and Ukrainian.

## Screenshots

| | |
| --- | --- |
| ![The toolbar popup over a photo page](docs/screenshots/02-popup.jpg) Open it from the toolbar on any page | ![A streaming video downloading from its card in the media manager](docs/screenshots/05-streaming-video.jpg) Save streaming video as one MP4 |
| ![Filters for format, size and orientation](docs/screenshots/04-filters.jpg) Filter by type, format, size and orientation | ![A full-size preview of one photo](docs/screenshots/03-preview.jpg) Preview before you download |
| ![The download queue with files in progress](docs/screenshots/07-downloads.jpg) A queue with pause, retries and history | ![Three trackers and their review list](docs/screenshots/06-trackers.jpg) Trackers watch pages for new media |

The screenshots are taken on a demo site by `npm run screenshots`; see [the photo credits](docs/screenshots/CREDITS.md).

## Launch locally

Use Node.js 26 (matching CI) and Firefox desktop 140+. Run commands from the repository root. `npm ci` installs the development tools at the versions `package-lock.json` pins (web-ext, ESLint, TypeScript and Wrangler); the extension itself has no dependencies.

```bash
npm ci
npx web-ext run --source-dir extension --devtools
```

This opens a temporary Firefox profile and reloads the extension when source files change. Open a media page and click the AnyDownload toolbar button.

To load it in your existing Firefox profile:

1. Open `about:debugging` → **This Firefox** → **Load Temporary Add-on**.
2. Select `extension/manifest.json`.
3. Click **Reload** after editing source files. The temporary add-on is removed when Firefox restarts.

## Media manager

Use **All / Images / Videos** above the gallery to narrow the collection. Advanced filters appear as removable chips; filtering preserves your selection, and the footer identifies selected files hidden by filters.

Use **Download** for individual files, or its arrow menu for an image-only ZIP or an Immich upload. Each card's **More** menu offers download and ignore/restore actions. The three main tabs are **Media**, **Downloads**, and **Trackers**; the small buttons at the top right open **Account**, **Integrations** and **Settings**. In **Trackers**, choose **Add tracker** to enter a page URL and set its check interval and action. **Page actions** contains tracking for the current page, **Load entire page** (scrolls the page and follows its Load more and Next links), scan options, and **Clear collection and rescan…**, which resets the saved collection while keeping downloaded files and history. The manager lists photos without the page's icons, logos and tracking pixels, and its summary says how many it left out. When a page has nothing but those, the empty list offers to show them; they stay listed until you close the manager. A tracker has its own **Photos only** setting, which you change when you edit the tracker. The tracker form says what a background check can find on websites that have a collector of their own: a Picazor creator, section or album is read page by page as far as the first page without new files; on the others a tracker reads only the page's HTML, so collect those in the manager. On **Downloads**, a finished batch of more than three files is folded into one line until you open it, and streaming videos are listed with their progress.

The same manager opens in the Firefox Sidebar, with a compact list at narrow widths.

## Settings and keyboard shortcuts

**Settings** (the gear at the top right, or Firefox's add-on preferences) gathers the choices that apply everywhere:

- **Downloads**: how many files download at once (1 to 6), automatic retries, what happens to a file with the same name, and the notification for a finished batch. The same controls remain behind the settings button on **Downloads**.
- **Streaming video**: how many parts of a stream download at once (1 to 8), network detection, and the video engine.
- **Keyboard shortcuts**: `Alt+Shift+D` opens AnyDownload on the current page, `Alt+Shift+S` opens or closes the Sidebar, and `Alt+Shift+M` opens the media manager in a tab; a shortcut for **Downloads** can be assigned. **Change shortcuts…** opens Firefox's own shortcut settings. In the media manager, `/` moves to the filter box and `Ctrl+A` selects everything shown.

## Streaming video

Many players do not expose a video file: they request an HLS (`.m3u8`) or DASH (`.mpd`) stream in small parts. Start the video and open AnyDownload: each stream the page plays appears as a card above the collection, with the video's title, poster, duration and a menu of qualities with their estimated sizes. **Download** saves the video with its audio as one file in the manager's download folder. The download runs in the background: the card and the **Downloads** tab show its progress, and you can close the manager or the page with the video. A notification says when it is saved or has failed (the **Downloads** setting for finished batches turns it off); clicking it shows the file.

**Page actions → Streaming video…** opens a separate page for the cases a card does not cover: pasting a stream address, the video engine, and private windows, whose videos are downloaded inside the private window and need that page to stay open. If no card appears, start the video and wait a few seconds, or choose **Scan the page again** on that page.

A video being downloaded appears on **Downloads** with its progress, an **Open tab** button and **Cancel**; finished videos stay in the history there.

- AnyDownload asks for access only to the sites that serve the stream, when you read or download it.
- Streams protected by DRM and live broadcasts are refused. Streams with a plain AES-128 key from the playlist work.
- A video can be up to 4 hours and 4 GiB. While it downloads it needs about twice its size in free disk space, and the tab must stay open. In a private window the video is assembled in memory and limited to 512 MiB. If the connection drops, the download keeps trying for about a minute and a half before it fails.

### Network detection

A page scan cannot see every stream: a page's own list of requests holds 250 entries and leaves out what its workers request, so on a busy video site the stream is often missing. **Network detection** closes that gap. When it is on, AnyDownload notices the addresses of streams (`.m3u8` and `.mpd`) that pages request, in every tab, and offers them as cards like the ones found on the page.

It is off until you choose **Turn on network detection** on the Streaming video page or in **Settings**. Firefox only reports a request to an add-on that may access both the page and the server, so this asks for access to all websites. Only the addresses of streams are kept, per tab, in memory; they are gone when Firefox closes, and nothing else about your requests is read or stored. After turning it on, reload the page with the video and start it. A stream whose address does not end in `.m3u8` or `.mpd` is still not found this way.

### Video engine

Some sites, YouTube among them, do not show their stream addresses on the page. The optional video engine runs [yt-dlp](https://github.com/yt-dlp/yt-dlp) inside Firefox to find them; the download is then done by the same Streaming video page. It is off until you choose **Turn on the video engine**, which asks for access to all websites because sites keep video on many servers. It needs Firefox 154 or newer and has not been tested on Firefox for Android. Nothing is sent to AnyDownload or any other service: the engine talks only to the site you are on.

For YouTube, yt-dlp has to run a script taken from the site's own player. That script runs only in a sandboxed page that has no network access, no cookies and no extension permissions.

The engine is not stored in the repository. Install the pinned releases before building or loading the extension:

```bash
npm run engine:fetch   # Pyodide and yt-dlp from npm and PyPI, verified against video-engine.lock.json
```

Without it everything else works and the engine section is hidden.

## Test and lint

The Node tests need no installed packages; the lint and type-check tools come from `npm ci`.

```bash
npm test              # every test file, several at a time; lists all failures
npm test -- queue     # only test files whose name contains "queue"
npm run lint          # web-ext lint, then ESLint correctness rules
npm run typecheck     # TypeScript over extension/shared/ (JSDoc types, no build step)
npm run check         # all three
```

`tests/run-all.cjs` finds every `tests/*-tests.cjs` file, so a new test file needs no registration. A file still running after three minutes (`TEST_TIMEOUT_MS`) is stopped and fails. A file with asynchronous checks calls `require("./support/finished.cjs")()` after its last check; without that call it fails, so a promise that never settles cannot end it early with success. Files ending in `-live-tests.cjs` call real services and only run when named, for example `npm test -- cloud-sync-live`. [CI](.github/workflows/ci.yml) runs `npm run check` on every push to `main` and on pull requests.

When ffmpeg is installed, `npm test` also remuxes locally generated streams; without it those checks are skipped with a `SKIPPED:` line at the end of the report (and fail when `CI` is set). To check the Streaming video page and the manager's stream cards in a real Firefox (ffmpeg and Python 3.9+ required; nothing outside `127.0.0.1` is contacted):

```bash
npm run check:streams
```

## Localization

The interface is written in English in the code and follows Firefox's language when a dictionary exists. Ukrainian is included.

- `extension/shared/i18n.js` provides `t("Text")`, `t("Kept {count} media.", { count })`, `tn(count, "{count} file", "{count} files")` for plurals, and `localize(text)` for text that another module already produced in English (collector warnings, validation errors, background replies). Static page text and `title`, `aria-label`, `placeholder` and `alt` attributes are translated when a page loads; add `translate="no"` to an element that must keep its text.
- `extension/locales/uk.js` is the Ukrainian dictionary: `strings` (keyed by the English text), `plurals` (one / few / many forms keyed by the English plural), `messages` (text matched after the fact, with `{placeholder}` patterns) and `unchanged` (text that is deliberately the same).
- `extension/_locales/` holds the add-on's name, description and button titles for the add-ons manager.

`npm run i18n` lists text and error messages without a translation, translations that no longer match anything, and `t()` calls the extractor cannot read; `npm test` runs the same check. To add a language, copy `extension/locales/uk.js` and `extension/_locales/uk/`, translate them, and load the new dictionary before `shared/i18n.js` in the manifest's background scripts and in every page.

## Code structure and performance

| Area | Responsibility |
| --- | --- |
| `extension/shared/` | Reusable validation, collectors, provider adapters, filtering, filenames, queue and storage models. Modules expose browser globals and CommonJS exports for dependency-free tests. |
| `extension/locales/`, `extension/_locales/` | Interface dictionaries and the localized add-on name and description. |
| `extension/background.js` | The event page's entry: it creates the parts in `extension/background/` and registers every listener and the message router while it first runs. |
| `extension/background/` | The background's parts, each a factory with no listeners of its own: download sources, the ledger and settings, the durable queue and its dashboard, context-menu media, trackers, saved galleries and permission follow-ups. Normal and private work use separate storage contexts. |
| `extension/popup/` | The media manager (`popup.js`: gallery state, filters, selection, paginated rendering, scans) and its parts: pure helpers (`manager-helpers.js`), the runs of websites with their own collector (`site-collectors.js`), ignore rules, stream cards, the preview dialog, the upload picker, Sidebar following and tracker setup. The Sidebar reuses this manager. |
| Other extension page folders | Dedicated interfaces for history, tracking, archive creation, uploads, synchronization and integrations. |
| `tests/` | Pure model tests and DOM/Firefox API fixtures that exercise page and background behavior. `tests/support/load-background.cjs` and `load-manager.cjs` run the background scripts and the manager page's scripts in their real order. |

Page scans reuse URL parsing and ancestor metadata within each scan, with bounded URL caches. Complete tree walks avoid a redundant media query; truncated scans retain a separate bounded media pass. The manager formats unselected filename previews as rows become visible and preserves cards when download statuses have not changed. Queue progress updates copy changed tasks, and batched reconciliation updates each affected job once. Queue admission determines all necessary history-detail evictions before validating the retained state.

Selected filename batches use indexed collision checks, preserving filename order and Unicode behavior without rescanning earlier names. Saved-gallery normalization reuses bounded source-page validations and avoids parsing empty optional previews.

Run the synthetic 5,000-task queue benchmarks with:

```bash
npm run benchmark
# Compare working-tree code with a repository revision, e.g. before committing:
npm run benchmark -- --baseline-ref=HEAD
```

The benchmark reports median Node model timings and task-copy counts. These exclude Firefox rendering, storage, network and server latency. Regression tests also check operation counts, cache limits, selected filename uniqueness, download history and private-context separation.

For an actual Firefox comparison, run:

```bash
npm run benchmark:firefox -- --baseline-ref=HEAD
# Optional: executable, artifact directory, or reverse the build order.
npm run benchmark:firefox -- --firefox=/path/to/firefox --output-dir=/tmp/anydownload-firefox-results --variants=optimized,baseline
# Compare an uncommitted snapshot, measuring fresh and saved collection openings.
npm run benchmark:firefox -- --baseline-dir=/path/to/before/extension --opening-samples=3
# Add --opening-only to skip the separate interaction and download regressions.
```

This requires Python 3.9+, Node and desktop Firefox. The default executable is the macOS Firefox application. The harness launches a visible browser in disposable profiles, serves local galleries, and grants the test extension access to localhost and private windows. Identical instrumentation is added to temporary extension copies; the repository extension is left intact. JSON results, logs, screenshots and verified downloads are written to the printed artifact directory. Close other heavy work while measuring, and repeat with the build order reversed.

The earlier scan/interaction comparison against commit `9fc609a` used Firefox 158/macOS and three comparisons, including a reversed build order. Medians over 21 samples per build for a 5,000-image gallery were:

| Operation | Before | Optimized |
| --- | ---: | ---: |
| Collector scan on loaded DOM, including CSS backgrounds | 133 ms | 99 ms |
| Deselect event handler | 60 ms | 18 ms |
| Single checkbox event handler | 53 ms | 10 ms |
| Dimension update with default filename template | 50 ms | <1 ms |

That earlier comparison changed initial manager readiness only slightly (2.88 s to 2.78 s across three launches per build); pagination and debounced search were broadly unchanged. Media records, discovery order and warnings matched. Both builds passed 23 UI checks per run, native download byte checks and private-storage separation checks; later runs also verified live discovery and preserved selection. [Raw samples, methodology and regression results](benchmarks/firefox-2026-10-16.json) describe this desktop localhost test's scope.

The subsequent opening-focused changes compare with a snapshot that already contains those scan/interaction improvements. On the same Firefox 158 desktop fixture, two comparisons in opposite build orders, with six samples per build and mode, measured:

| 5,000-image opening | Before | Optimized | Time reduction |
| --- | ---: | ---: | ---: |
| Fresh collection, full initialization | 2.69 s | 1.07 s | 60% |
| Saved collection, full initialization | 4.25 s | 1.04 s | 76% |
| Fresh collection, interactive-frame proxy | 2.17 s | 0.59 s | 73% |

Every opening retained all 5,000 selections. Full initialization includes gallery persistence and live-capture setup; the frame proxy uses two animation frames after the first non-busy collection render. Selected filename generation fell from 1,583 ms to 50.5 ms for fresh collections. Both builds passed 24 browser UI checks, including Unicode filename collisions, plus native-download, private-storage and live-update checks. [Opening samples, source checksums and startup profiles](benchmarks/firefox-opening-2026-10-16.json) record the exact comparison.

## Build

```bash
npm run engine:fetch   # optional: include the video engine (about 9.5 MB more)
npx web-ext build --source-dir extension --artifacts-dir release-artifacts
```

The ZIP is written to `release-artifacts/`. For permanent installation, submit it for Mozilla signing through the [Firefox Add-on Developer Hub](https://addons.mozilla.org/developers/).

## Publish a release

1. Write the release notes under **Unreleased** in `CHANGELOG.md`.
2. Set the version. This updates `extension/manifest.json`, `package.json` and `package-lock.json` and turns **Unreleased** into a dated section:

   ```bash
   npm run release:version -- 1.31.0
   ```

3. Run `npm run check`, then commit and push `main`.
4. Create and push an annotated tag matching the new version:

```bash
release_version=$(node -p "require('./package.json').version")
git tag -a "v${release_version}" -m "AnyDownload ${release_version}"
git push origin "v${release_version}"
```

Configure the repository secrets `AMO_JWT_ISSUER` and `AMO_JWT_SECRET` before releasing. The [release workflow](.github/workflows/release.yml) tests, lints, builds, submits the listed update to AMO, and publishes the GitHub release with the ZIP and checksum. Firefox distributes the update after Mozilla approval; the GitHub ZIP is unsigned.

## Store listing and screenshots

The add-on's page on addons.mozilla.org is kept in `amo/`: `listing.json` holds the summary, tags and screenshot captions, and `description.*.md` the description in each language. To change the page, edit those files, then run the **Update AMO listing** workflow from the Actions tab. It uses the same AMO credentials as a release; `npm run amo:listing -- --dry-run` checks the files locally without sending anything. AMO allows an author 3 changes a minute, 10 an hour and 24 a day, so the workflow sleeps between changes, keeps screenshots that are already on the page, and continues where it stopped when it is run again. After retaking screenshots, start it with **Upload every screenshot again**.

`npm run screenshots` retakes `docs/screenshots/` in a headless Firefox (ffmpeg and Python 3.9+ required). It opens the extension on a demo site served from your computer, whose photos are downloaded once from picsum.photos. Run it after a visible change to the interface, then update the listing. `docs/screenshots/social-preview.jpg` is the repository's social preview; GitHub only accepts it through **Settings → General → Social preview**.

## Website

`site/` is the project's website, <https://anydownload.anyoneclown.com>: a landing page, the privacy policy and the terms of use, in English and Ukrainian.

- `site/content/en.cjs` and `uk.cjs` hold the text of the landing page, the header and the footer; `site/content/legal/` holds the privacy policy and the terms as one HTML fragment per language. When a legal page changes, set its date in `LEGAL` in `scripts/build-site.cjs` to the day of the change; `npm test -- site` fails until that page's pinned hash is updated too, and prints the new one.
- `site/static/` is copied as it is: the stylesheet (colours taken from `extension/shared/theme.css`), the script for the demo in the hero, images, and `_headers` with a content policy that allows nothing from other hosts.
- `npm run site:build` writes the pages to `site/dist/`. `npm test -- site` checks that both languages hold the same entries and that no page loads anything from another host.
- `npm run site:deploy` builds and publishes to Cloudflare Workers static assets (`site/wrangler.jsonc`); it needs `npx wrangler login` once.

After retaking screenshots, convert the ones the site shows again: `cwebp -q 84 -resize 1600 0` and `-q 82 -resize 960 0` from `docs/screenshots/` into `site/static/img/shots/`.

## Service setup

- [Cloud sync setup](supabase/README.md)
- [Immich integration setup](supabase/INTEGRATIONS.md)
