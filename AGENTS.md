# AGENTS.md

## Project overview

AnyDownload is a Manifest V3 Firefox extension for desktop and Android. Source code lives in `extension/`; dependency-free Node tests live in `tests/`.

### Main features

- Scans the active page for images and direct video files, preferring exposed full-size sources.
- Provides previews, ignore rules, filters, safe filename templates, destination folders, and bulk downloads.
- Includes a durable download queue, retry controls, history, statistics, and a completed-download ledger. A running batch keeps the files changed since the last whole write in `downloadQueueChanges:v1`; a host that fails three files in a row is held, and one probe file decides when the others go on. A retry resumes the unfinished file Firefox kept (`partial` on the task); whatever the queue does not go on with is deleted through `discardPartialFile` in `extension/background/queue.js`, so no `.part` file stays behind.
- Supports live gallery updates, a responsive manager, Firefox Sidebar, and context-menu actions.
- Builds local, image-only ZIP archives with bounded memory and partial-failure reporting.
- Includes bounded adapters for Instagram posts/profiles/stories/highlights, FapFolder group videos, Bunkr albums and file pages (`extension/shared/bunkr.js`: full-size files through the site's own storage API and per-file signing service, signed addresses last about two hours), Picazor creator lists, albums and file pages (`extension/shared/picazor.js`: reads every page of the list from the open page, turns `NNNpx_` thumbnails into the originals and `.mp4.jpg` posters into their videos), and basic public YouTube progressive formats.
- Watches Instagram stories anonymously, on by default (`extension/shared/story-privacy.js`): the background registers `shared/instagram-story-guard.js` on www.instagram.com in the page's own world at document_start, and it drops only the request that marks a story as seen (`PolarisStoriesV3SeenMutation` on `/api/graphql`, or the older `/api/v1/stories/reel/seen`). Access to www.instagram.com is the manifest's only `host_permissions` entry; Settings turns the feature off or asks for the access again.
- Selects nothing on its own: a scan leaves new media unselected and keeps only what the user selected before.
- Tracks static pages periodically with review, notification, or automatic-download actions. A site marked `tracked` in `extension/shared/sites.js` (Picazor) is walked with its own collector: the first check records the whole listing, later ones stop at the first page without an unseen file, and a page the site refuses to the background is read through an open tab of that site.
- Downloads unprotected HLS and DASH streams (`extension/stream/`): `runner.js` remuxes segments into one MP4 with the vendored Mediabunny library, assembling the file in the origin-private file system (in memory, with a lower limit, in private windows). A complete job's `error` says what its file lacks; stream keys leave out signature parameters (`Streams.manifestAddress`).
- Shows each stream of the page as a card in the media manager (`extension/popup/stream-cards.js`) with the video's title, poster, duration and qualities. In normal windows the background page downloads it (`extension/stream/service.js`), so no tab has to stay open; the Streaming video page remains for private windows (the background page is not private), pasted stream addresses and the video engine.
- Finds streams a page scan cannot see with optional, off-by-default network detection (`extension/shared/stream-catcher.js`): the background watches responses whose address names a manifest and keeps those addresses per tab in session storage. It needs the optional `webRequest` permission and access to all websites, both requested by the user's click.
- Lists streaming downloads on the Downloads page through a small record whoever runs the download reports to the background (`extension/shared/stream-jobs.js`); the record names the page and carries a hash of the stream address, never the address itself.
- Has a Settings page (`extension/settings/`, also the add-on's `options_ui`) for download and streaming settings, and keyboard shortcuts declared as manifest `commands`.
- Offers an optional, off-by-default video engine (`extension/engine/`): yt-dlp in Pyodide finds media URLs, and the same pipeline downloads them. YouTube's challenge script runs only in the sandboxed page `engine/sandbox.html`.
- Keeps normal data locally and private-window state in session storage. It never decrypts DRM (Widevine, PlayReady, FairPlay, SAMPLE-AES) and refuses such streams and live broadcasts; it does not capture Blob/Media Source data.

## Development

Run all checks with:

```bash
npm ci          # once: the pinned web-ext, ESLint, TypeScript and Wrangler
npm run check   # npm test, npm run lint (web-ext lint and ESLint), npm run typecheck
```

`npm test` runs every `tests/*-tests.cjs` file in parallel and lists all failures; `npm test -- popup` runs only matching files. `npm run typecheck` checks `extension/shared/` with TypeScript (`tsconfig.json`, JSDoc types, globals in `types/globals.d.ts`). CI runs the same checks on every push to `main` and on pull requests, with ffmpeg installed (the stream remux tests fail instead of skipping when `CI` is set and ffmpeg is missing), plus `deno check` and `deno lint` on `supabase/functions`. Workflow actions are pinned to commit SHAs.

The video engine's runtime is not in the repository. `npm run engine:fetch` installs the pinned, checksum-verified Pyodide and yt-dlp releases from `video-engine.lock.json` into `extension/engine/runtime/`; without it the extension works and the engine panel stays hidden. To move to a newer yt-dlp or Pyodide, update the version, address and checksums in the lock file. `extension/vendor/mediabunny.min.mjs` must stay the unmodified release file whose checksum `tests/stream-pipeline-tests.cjs` pins.

`npm run check:streams` drives the Streaming video page and the media manager's stream cards in a real Firefox against streams generated locally with ffmpeg. With the engine installed, web-ext lint reports warnings for the sandbox policy, the three manifest keys older Firefox versions ignore, and Pyodide's own files; it must report no errors.

`npm run screenshots` retakes `docs/screenshots/` (used by `README.md` and the AMO listing) in a headless Firefox on a local demo site. The AMO listing's text and screenshot list live in `amo/`; the manually started **Update AMO listing** workflow sends them with `scripts/amo-listing.cjs`. A release does not change the listing.

The website (landing page, privacy policy, terms of use; English and Ukrainian) lives in `site/` and is built by `scripts/build-site.cjs` (`npm run site:build`) into `site/dist/`; `npm run site:deploy` publishes it to Cloudflare at anydownload.anyoneclown.com. Its pages load nothing from other hosts (`site/static/_headers`), and a change to what the extension stores or sends needs the same change in `site/content/legal/privacy.*.html`. See **Website** in `README.md`.

`extension/background.js` creates the parts in `extension/background/` (factories that register no listeners) and registers every listener at its top level; `extension/popup/popup.js` does the same for the manager's parts in `extension/popup/`. Tests run both in their real script order through `tests/support/load-background.cjs` and `tests/support/load-manager.cjs`. The functions `scripts/benchmark-firefox.py` wraps must stay function declarations in `popup.js`, and parts receive them as calls by name.

`extension/shared/sites.js` is the one list of websites with a collector of their own: which addresses each covers, its collector and limits, and what an automatic rescan may reuse. `extension/popup/site-collectors.js` runs them for `scanPage` and holds their interface texts. A new site needs its module, an entry there, its texts and its script in `popup.html` (and in the manifest's background scripts if trackers use it), not a new branch in `scanPage`.

Preserve minimal permissions, strict validation, bounded storage/network work, and normal/private-context separation. Streaming video requests host access per site at the moment of use; only turning on the video engine or network detection, or choosing **Enable auto-follow** in the Sidebar, asks for all websites; with that access the open Sidebar scans each tab the user switches to. www.instagram.com, for anonymous stories, is the only site granted at install.

Interface text goes through `t()`, `tn()` or `localize()` from `extension/shared/i18n.js` and needs a Ukrainian entry in `extension/locales/uk.js`; `npm run i18n` reports what is missing, including error texts of `background/`, `shared/` and `stream/`; an error nobody can see goes into `INTERNAL_MESSAGES` in `scripts/i18n-extract.cjs`. Functions injected into web pages and `extension/shared/` modules keep plain English text, which pages translate with `localize()` when they show it. See **Localization** in `README.md`.

## Publishing a release

1. Write the release notes under **Unreleased** in `CHANGELOG.md`.
2. Run `npm run release:version -- 1.31.0`. It updates `extension/manifest.json`, `package.json` and `package-lock.json` and dates the changelog section.
3. Run `npm run check`, commit, and push `main`.
4. Create and push an annotated matching tag:

```bash
git tag -a v1.13.0 -m "AnyDownload 1.13.0"
git push origin v1.13.0
```

`.github/workflows/release.yml` tests, lints, builds, submits the listed update to AMO, and creates the GitHub release. Firefox distributes it after Mozilla approval.
