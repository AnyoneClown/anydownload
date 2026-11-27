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
- Keeps normal data locally and private-window state in session storage. It does not decrypt DRM, mux tracks, or reconstruct Blob/HLS/DASH streams.

## Development

Run all checks with:

```bash
npm run check   # npm test, then npm run lint (web-ext lint and ESLint)
```

`npm test` runs every `tests/*-tests.cjs` file in parallel and lists all failures; `npm test -- popup` runs only matching files. CI runs the same checks on every push to `main` and on pull requests.

Preserve minimal permissions, strict validation, bounded storage/network work, and normal/private-context separation.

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
