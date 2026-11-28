# AGENTS.md

## Project overview

AnyDownload is a Manifest V3 Firefox extension for desktop and Android. Source code lives in `extension/`; dependency-free Node tests live in `tests/`.

### Main features

- Scans the active page for images and direct video files, preferring exposed full-size sources.
- Provides previews, ignore rules, filters, safe filename templates, destination folders, and bulk downloads.
- Includes a durable download queue, retry controls, history, statistics, and a completed-download ledger.
- Supports live gallery updates, a responsive manager, Firefox Sidebar, and context-menu actions.
- Builds local, image-only ZIP archives with bounded memory and partial-failure reporting.
- Includes bounded adapters for Instagram posts/profiles/stories/highlights, FapFolder group videos, and basic public YouTube progressive formats.
- Tracks static pages periodically with review, notification, or automatic-download actions.
- Downloads unprotected HLS and DASH streams on a dedicated page (`extension/stream/`): it remuxes segments into one MP4 with the vendored Mediabunny library, assembling the file in the origin-private file system (in memory, with a lower limit, in private windows).
- Finds streams a page scan cannot see with optional, off-by-default network detection (`extension/shared/stream-catcher.js`): the background watches responses whose address names a manifest and keeps those addresses per tab in session storage. It needs the optional `webRequest` permission and access to all websites, both requested by the user's click.
- Lists streaming downloads on the Downloads page through a small record the Streaming video page reports to the background (`extension/shared/stream-jobs.js`); the record names the page, never the stream address.
- Has a Settings page (`extension/settings/`, also the add-on's `options_ui`) for download and streaming settings, and keyboard shortcuts declared as manifest `commands`.
- Offers an optional, off-by-default video engine (`extension/engine/`): yt-dlp in Pyodide finds media URLs, and the same pipeline downloads them. YouTube's challenge script runs only in the sandboxed page `engine/sandbox.html`.
- Keeps normal data locally and private-window state in session storage. It never decrypts DRM (Widevine, PlayReady, FairPlay, SAMPLE-AES) and refuses such streams and live broadcasts; it does not capture Blob/Media Source data.

## Development

Run all checks with:

```bash
npm run check   # npm test, then npm run lint (web-ext lint and ESLint)
```

`npm test` runs every `tests/*-tests.cjs` file in parallel and lists all failures; `npm test -- popup` runs only matching files. CI runs the same checks on every push to `main` and on pull requests.

The video engine's runtime is not in the repository. `npm run engine:fetch` installs the pinned, checksum-verified Pyodide and yt-dlp releases from `video-engine.lock.json` into `extension/engine/runtime/`; without it the extension works and the engine panel stays hidden. To move to a newer yt-dlp or Pyodide, update the version, address and checksums in the lock file. `extension/vendor/mediabunny.min.mjs` must stay the unmodified release file whose checksum `tests/stream-pipeline-tests.cjs` pins.

`npm run check:streams` drives the Streaming video page in a real Firefox against streams generated locally with ffmpeg. With the engine installed, web-ext lint reports warnings for the sandbox policy, the three manifest keys older Firefox versions ignore, and Pyodide's own files; it must report no errors.

`npm run screenshots` retakes `docs/screenshots/` (used by `README.md` and the AMO listing) in a headless Firefox on a local demo site. The AMO listing's text and screenshot list live in `amo/`; the manually started **Update AMO listing** workflow sends them with `scripts/amo-listing.cjs`. A release does not change the listing.

Preserve minimal permissions, strict validation, bounded storage/network work, and normal/private-context separation. Streaming video requests host access per site at the moment of use; only turning on the video engine or network detection asks for all websites.

Interface text goes through `t()`, `tn()` or `localize()` from `extension/shared/i18n.js` and needs a Ukrainian entry in `extension/locales/uk.js`; `npm run i18n` reports what is missing. Functions injected into web pages and `extension/shared/` modules keep plain English text, which pages translate with `localize()` when they show it. See **Localization** in `README.md`.

## Publishing a release

1. Write the release notes under **Unreleased** in `CHANGELOG.md`.
2. Run `npm run release:version -- 1.31.0`. It updates `extension/manifest.json` and `package.json` and dates the changelog section.
3. Run `npm run check`, commit, and push `main`.
4. Create and push an annotated matching tag:

```bash
git tag -a v1.13.0 -m "AnyDownload 1.13.0"
git push origin v1.13.0
```

`.github/workflows/release.yml` tests, lints, builds, submits the listed update to AMO, and creates the GitHub release. Firefox distributes it after Mozilla approval.
