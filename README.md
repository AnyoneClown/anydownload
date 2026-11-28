# AnyDownload

## Launch locally

Use Node.js 26 (matching CI) and Firefox desktop 140+. Run commands from the repository root.

```bash
npx --yes web-ext@10.8.0 run --source-dir extension --devtools
```

This opens a temporary Firefox profile and reloads the extension when source files change. Open a media page and click the AnyDownload toolbar button.

To load it in your existing Firefox profile:

1. Open `about:debugging` → **This Firefox** → **Load Temporary Add-on**.
2. Select `extension/manifest.json`.
3. Click **Reload** after editing source files. The temporary add-on is removed when Firefox restarts.

## Media manager

Use **All / Images / Videos** above the gallery to narrow the collection. Advanced filters appear as removable chips; filtering preserves your selection, and the footer identifies selected files hidden by filters.

Use **Download** for individual files, or its arrow menu for an image-only ZIP or an Immich upload. Each card's **More** menu offers download and ignore/restore actions. The three main tabs are **Media**, **Downloads**, and **Trackers**; the small buttons at the top right open **Account** and **Integrations**. In **Trackers**, choose **Add tracker** to enter a page URL and set its check interval and action. **Page actions** contains tracking for the current page, **Load entire page** (scrolls the page and follows its Load more and Next links), scan options, and **Clear collection and rescan…**, which resets the saved collection while keeping downloaded files and history. **Photos only** is on for a first scan, so icons and logos are hidden until you remove that filter chip. On **Downloads**, the settings button sets how many files download at once, automatic retries, what happens to a file with the same name, and the notification for a finished batch.

The same manager opens in the Firefox Sidebar, with a compact list at narrow widths.

## Streaming video

Many players do not expose a video file: they request an HLS (`.m3u8`) or DASH (`.mpd`) stream in small parts. Start the video, then choose **Page actions → Streaming video…**. The page that opens lists the streams the tab has requested, lets you choose a quality, and saves the video with its audio as one file in your download folder. If nothing is listed, choose **Scan the page again** after the video starts, or paste the stream address.

- AnyDownload asks for access only to the sites that serve the stream, when you read or download it.
- Streams protected by DRM and live broadcasts are refused. Streams with a plain AES-128 key from the playlist work.
- A video can be up to 4 hours and 4 GiB. While it downloads it needs about twice its size in free disk space, and the tab must stay open. In a private window the video is assembled in memory and limited to 512 MiB.

### Video engine

Some sites, YouTube among them, do not show their stream addresses on the page. The optional video engine runs [yt-dlp](https://github.com/yt-dlp/yt-dlp) inside Firefox to find them; the download is then done by the same Streaming video page. It is off until you choose **Turn on the video engine**, which asks for access to all websites because sites keep video on many servers. It needs Firefox 154 or newer and has not been tested on Firefox for Android. Nothing is sent to AnyDownload or any other service: the engine talks only to the site you are on.

For YouTube, yt-dlp has to run a script taken from the site's own player. That script runs only in a sandboxed page that has no network access, no cookies and no extension permissions.

The engine is not stored in the repository. Install the pinned releases before building or loading the extension:

```bash
npm run engine:fetch   # Pyodide and yt-dlp from npm and PyPI, verified against video-engine.lock.json
```

Without it everything else works and the engine section is hidden.

## Test and lint

The Node tests require no dependency installation.

```bash
npm test              # every test file, several at a time; lists all failures
npm test -- queue     # only test files whose name contains "queue"
npm run lint          # web-ext lint, then ESLint correctness rules
npm run check         # both
```

`tests/run-all.cjs` finds every `tests/*-tests.cjs` file, so a new test file needs no registration. Files ending in `-live-tests.cjs` call real services and only run when named, for example `npm test -- cloud-sync-live`. [CI](.github/workflows/ci.yml) runs `npm run check` on every push to `main` and on pull requests.

When ffmpeg is installed, `npm test` also remuxes locally generated streams. To check the Streaming video page in a real Firefox (ffmpeg and Python 3.9+ required; nothing outside `127.0.0.1` is contacted):

```bash
npm run check:streams
```

## Localization

The interface is written in English in the code and follows Firefox's language when a dictionary exists. Ukrainian is included.

- `extension/shared/i18n.js` provides `t("Text")`, `t("Kept {count} media.", { count })`, `tn(count, "{count} file", "{count} files")` for plurals, and `localize(text)` for text that another module already produced in English (collector warnings, validation errors, background replies). Static page text and `title`, `aria-label`, `placeholder` and `alt` attributes are translated when a page loads; add `translate="no"` to an element that must keep its text.
- `extension/locales/uk.js` is the Ukrainian dictionary: `strings` (keyed by the English text), `plurals` (one / few / many forms keyed by the English plural), `messages` (text matched after the fact, with `{placeholder}` patterns) and `unchanged` (text that is deliberately the same).
- `extension/_locales/` holds the add-on's name, description and button titles for the add-ons manager.

`npm run i18n` lists text without a translation, translations that no longer match anything, and `t()` calls the extractor cannot read; `npm test` runs the same check. To add a language, copy `extension/locales/uk.js` and `extension/_locales/uk/`, translate them, and load the new dictionary before `shared/i18n.js` in the manifest's background scripts and in every page.

## Code structure and performance

| Area | Responsibility |
| --- | --- |
| `extension/shared/` | Reusable validation, collectors, provider adapters, filtering, filenames, queue and storage models. Modules expose browser globals and CommonJS exports for dependency-free tests. |
| `extension/locales/`, `extension/_locales/` | Interface dictionaries and the localized add-on name and description. |
| `extension/background.js` | Firefox APIs, serialized durable queue operations, download reconciliation, trackers, saved galleries and cloud integration. Normal and private work use separate storage contexts. |
| `extension/popup/` | Gallery state, filters, selection, paginated rendering, previews and bounded dimension probes. The Sidebar reuses this manager. |
| Other extension page folders | Dedicated interfaces for history, tracking, archive creation, uploads, synchronization and integrations. |
| `tests/` | Pure model tests and DOM/Firefox API fixtures that exercise page and background behavior. |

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
npx --yes web-ext@10.8.0 build --source-dir extension --artifacts-dir release-artifacts
```

The ZIP is written to `release-artifacts/`. For permanent installation, submit it for Mozilla signing through the [Firefox Add-on Developer Hub](https://addons.mozilla.org/developers/).

## Publish a release

1. Write the release notes under **Unreleased** in `CHANGELOG.md`.
2. Set the version. This updates `extension/manifest.json` and `package.json` and turns **Unreleased** into a dated section:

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

## Service setup

- [Cloud sync setup](supabase/README.md)
- [Immich integration setup](supabase/INTEGRATIONS.md)
