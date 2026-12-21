"use strict";

const assert = require("assert").strict;
const fs = require("fs");
const path = require("path");
const Core = require("../extension/shared/core.js");

const root = path.resolve(__dirname, "../extension");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));

function assertLocalResource(basePath, resourcePath, label) {
  assert.ok(
    typeof resourcePath === "string" && resourcePath.length > 0,
    `${label} must name a local resource`
  );
  assert.ok(!/^(?:[a-z]+:|\/\/|#)/i.test(resourcePath), `${label} must be local: ${resourcePath}`);
  const absoluteResourcePath = path.resolve(basePath, resourcePath);
  assert.ok(
    absoluteResourcePath.startsWith(`${root}${path.sep}`) && fs.existsSync(absoluteResourcePath),
    `${label} is missing: ${resourcePath}`
  );
  return absoluteResourcePath;
}

assert.equal(
  manifest.action && manifest.action.default_popup,
  "popup/popup.html",
  "The toolbar action must open the compact popup"
);
const popupRelativePath = manifest.action.default_popup;
const popupPath = assertLocalResource(root, popupRelativePath, "Manifest popup");
assert.equal(manifest.sidebar_action && manifest.sidebar_action.default_title, "__MSG_sidebarTitle__");
assert.equal(manifest.sidebar_action && manifest.sidebar_action.default_panel, "sidebar/sidebar.html");
assert.equal(manifest.sidebar_action && manifest.sidebar_action.open_at_install, false);
const sidebarPath = assertLocalResource(
  root,
  manifest.sidebar_action.default_panel,
  "Manifest sidebar panel"
);
for (const [size, iconPath] of Object.entries(manifest.sidebar_action.default_icon || {})) {
  assertLocalResource(root, iconPath, `Sidebar ${size}px icon`);
}
const popupCss = fs.readFileSync(path.join(root, "popup/popup.css"), "utf8");
const popupHtml = fs.readFileSync(popupPath, "utf8");
const popupJs = fs.readFileSync(path.join(root, "popup/popup.js"), "utf8");
// The manager's own scripts: popup.js and its parts in popup/.
const managerJs = Array.from(popupHtml.matchAll(/<script src="([^"/]+\.js)"><\/script>/g),
  (match) => fs.readFileSync(path.join(root, "popup", match[1]), "utf8")).join("\n");
const archivePagePath = path.join(root, "archive/archive.html");
const archivePageHtml = fs.readFileSync(archivePagePath, "utf8");
const archivePageCss = fs.readFileSync(path.join(root, "archive/archive.css"), "utf8");
const previewHtml = fs.readFileSync(path.join(root, "preview/preview.html"), "utf8");
const sidebarHtml = fs.readFileSync(sidebarPath, "utf8");
const historyPath = path.join(root, "history/history.html");
const historyHtml = fs.readFileSync(historyPath, "utf8");
const trackingPath = path.join(root, "tracking/tracking.html");
const trackingHtml = fs.readFileSync(trackingPath, "utf8");
const trackingCss = fs.readFileSync(path.join(root, "tracking/tracking.css"), "utf8");

assert.equal(manifest.manifest_version, 3);
// Name, description and titles come from _locales; English is the default.
const manifestMessages = (locale) => JSON.parse(fs.readFileSync(path.join(root, "_locales", locale, "messages.json"), "utf8"));
const englishMessages = manifestMessages("en");
assert.equal(manifest.default_locale, "en");
assert.equal(manifest.name, "__MSG_extensionName__");
assert.equal(manifest.description, "__MSG_extensionDescription__");
assert.equal(manifest.action.default_title, "__MSG_actionTitle__");
assert.equal(manifest.sidebar_action.default_title, "__MSG_sidebarTitle__");
assert.equal(englishMessages.extensionName.message, "AnyDownload — Page Media Downloader");
assert.equal(englishMessages.actionTitle.message, "Download page media");
for (const locale of fs.readdirSync(path.join(root, "_locales"))) {
  const messages = manifestMessages(locale);
  assert.deepEqual(Object.keys(messages).sort(), Object.keys(englishMessages).sort(), `${locale} defines the same manifest messages as English`);
  for (const [key, entry] of Object.entries(messages)) {
    assert.ok(typeof entry.message === "string" && entry.message.trim(), `${locale} ${key} has text`);
  }
  // Firefox and AMO limits: 45 characters for a name, 132 for a description.
  assert.ok(messages.extensionName.message.length <= 45, `${locale} extension name is short enough`);
  assert.ok(messages.extensionDescription.message.length <= 132, `${locale} description is short enough`);
}
// package.json is the single place the release script and CI compare against.
assert.equal(manifest.version, require("../package.json").version, "manifest.json and package.json versions match");
assert.equal(require("../package-lock.json").version, require("../package.json").version, "package-lock.json names the same version");
assert.equal(require("../package-lock.json").packages[""].version, require("../package.json").version);
assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
assert.equal(Core.MAX_BATCH_TOTAL_URL_LENGTH, 2000000);
// declarativeNetRequestWithHostAccess cannot be optional in Firefox; it shows
// no prompt and only acts on sites the user has granted. The video engine
// uses it for temporary Referer/Origin rules on its own requests.
assert.deepEqual(manifest.permissions.sort(), ["activeTab", "alarms", "declarativeNetRequestWithHostAccess", "downloads", "menus", "notifications", "scripting", "storage"]);
// webRequest is optional and promptless. Only network detection uses it, and
// only after the user turns that on together with access to all websites.
assert.deepEqual(manifest.optional_permissions, ["webRequest"], "Network detection is the only optional API permission");
assert.deepEqual(manifest.optional_host_permissions, ["<all_urls>"]);
// Anonymous story viewing is on by default, so its one site is granted at
// install. Every other site is still asked for when a feature needs it.
assert.deepEqual(manifest.host_permissions, ["*://www.instagram.com/*"]);
assert.deepEqual(
  manifest.background.scripts,
  [
    "locales/uk.js",
    "shared/i18n.js",
    "shared/core.js",
    "shared/image-fetch.js",
    "shared/telegram.js",
    "shared/collector.js",
    "shared/fapfolder.js",
    "shared/instagram.js",
    "shared/story-privacy.js",
    "shared/picazor.js",
    "shared/youtube.js",
    "shared/sites.js",
    "shared/filters.js",
    "shared/templates.js",
    "shared/tracker.js",
    "shared/download-ledger.js",
    "shared/gallery.js",
    "shared/download-queue.js",
    "shared/cloud-sync.js",
    "shared/integrations.js",
    "shared/cloud-sync-runtime.js",
    "shared/stream-cleanup.js",
    "shared/streams.js",
    "shared/stream-catcher.js",
    "shared/stream-jobs.js",
    "shared/hls.js",
    "shared/dash.js",
    "stream/pipeline.js",
    "stream/runner.js",
    "stream/service.js",
    "background/download-sources.js",
    "background/download-records.js",
    "background/queue.js",
    "background/queue-dashboard.js",
    "background/context-media.js",
    "background/trackers.js",
    "background/galleries.js",
    "background/permission-follow-ups.js",
    "background.js"
  ]
);
assert.deepEqual(manifest.options_ui, { page: "settings/settings.html", open_in_tab: true });
assert.deepEqual(
  Object.keys(manifest.commands),
  ["_execute_action", "_execute_sidebar_action", "open-manager", "open-downloads"],
  "Keyboard shortcuts cover the popup, the Sidebar, the manager tab and Downloads"
);
for (const [name, command] of Object.entries(manifest.commands)) {
  const key = /^__MSG_(\w+)__$/.exec(command.description);
  assert.ok(key, `${name} has a localized description`);
  for (const locale of ["en", "uk"]) {
    const messages = manifestMessages(locale);
    assert.ok(messages[key[1]] && messages[key[1]].message, `${locale} names the ${name} shortcut`);
  }
  if (command.suggested_key) {
    assert.match(command.suggested_key.default, /^Alt\+Shift\+[A-Z]$/, `${name} uses a shortcut Firefox does not reserve`);
  }
}
assert.match(manifest.content_security_policy.extension_pages, /connect-src 'self' http: https: data: blob:/);
assert.match(
  manifest.content_security_policy.extension_pages,
  /^script-src 'self' 'wasm-unsafe-eval';/,
  "Extension pages may compile the bundled WebAssembly runtime but never evaluate strings"
);
assert.doesNotMatch(manifest.content_security_policy.extension_pages, /'unsafe-eval'|'unsafe-inline'|https?:\/\//);
assert.deepEqual(manifest.sandbox, { pages: ["engine/sandbox.html"] }, "Only the engine sandbox may be a sandboxed page");
assert.equal(
  manifest.content_security_policy.sandbox,
  "sandbox allow-scripts; default-src 'none'; script-src 'self' 'unsafe-eval'",
  "The sandbox may evaluate scripts but has no network, no same-origin access and no extension APIs"
);
assert.match(
  manifest.content_security_policy.extension_pages,
  /media-src 'self' http: https: data: blob:/,
  "Extension pages must be allowed to preview direct HTTP, data, and blob video sources"
);
assert.deepEqual(
  manifest.browser_specific_settings.gecko.data_collection_permissions.required,
  ["none"]
);
assert.equal(manifest.browser_specific_settings.gecko_android.strict_min_version, "142.0");
assert.deepEqual(manifest.browser_specific_settings.gecko.data_collection_permissions.optional,
  ["authenticationInfo", "personallyIdentifyingInfo", "browsingActivity", "websiteActivity", "websiteContent"]);
assert.match(popupHtml, /^<!doctype html>/i, "Popup must use standards mode for reliable Firefox sizing");
const popupScriptSources = Array.from(
  popupHtml.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*><\/script>/gi),
  (match) => match[1]
);
assert.deepEqual(
  popupScriptSources,
  [
    "../locales/uk.js",
    "../shared/i18n.js",
    "../shared/core.js",
    "../shared/image-fetch.js",
    "../shared/telegram.js",
    "../shared/collector.js",
    "../shared/fapfolder.js",
    "../shared/bunkr.js",
    "../shared/picazor.js",
    "../shared/instagram.js",
    "../shared/story-privacy.js",
    "../shared/youtube.js",
    "../shared/sites.js",
    "../shared/filters.js",
    "../shared/templates.js",
    "../shared/tracker.js",
    "../shared/download-ledger.js",
    "../shared/gallery.js",
    "../shared/variants.js",
    "../shared/immich.js",
    "../shared/integrations.js",
    "../shared/streams.js",
    "../shared/stream-detect.js",
    "../shared/stream-catcher.js",
    "../shared/stream-jobs.js",
    "../stream/launcher.js",
    "stream-cards.js",
    "manager-helpers.js",
    "ignore-rules.js",
    "site-collectors.js",
    "stream-strip.js",
    "preview-dialog.js",
    "upload-picker.js",
    "sidebar-follow.js",
    "tracker-setup.js",
    "popup.js"
  ],
  "Popup scripts must load in dependency order"
);
assert.ok(
  !manifest.background.scripts.includes("shared/variants.js"),
  "Size variants are collapsed by the media manager only; the background does not load them"
);
assert.doesNotMatch(popupHtml, /shared\/duplicates\.js/);
const popupResourcePaths = [
  ...popupScriptSources,
  ...Array.from(
    popupHtml.matchAll(/<link\b[^>]*\bhref=["']([^"']+)["'][^>]*>/gi),
    (match) => match[1]
  )
];
for (const resourcePath of popupResourcePaths) {
  assertLocalResource(path.dirname(popupPath), resourcePath, "Popup resource");
}
assert.match(popupCss, /html,\s*body\s*\{[^}]*width:\s*780px;[^}]*height:\s*600px;[^}]*min-width:\s*0;[^}]*min-height:\s*0;/s);
assert.doesNotMatch(popupCss, /html,\s*body\s*\{[^}]*max-(?:width|height):/s);
// Grid tiles out of view skip layout and painting; list rows, which let their
// content overflow, do not.
assert.match(popupCss, /\.image-list\[data-view="grid"\] \.image-row\s*\{[^}]*content-visibility:\s*auto;[^}]*contain-intrinsic-size:\s*auto 132px;/s);
assert.equal((popupCss.match(/content-visibility/g) || []).length, 1, "Only grid tiles skip drawing");
assert.match(popupCss, /\.app-shell\s*\{[^}]*height:\s*600px;[^}]*min-height:\s*0;[^}]*overflow:\s*hidden;/s);
assert.match(popupCss, /\.media-workspace\s*\{[^}]*grid-template-rows:\s*auto minmax\(0,\s*1fr\) auto auto;/s);
assert.match(
  popupCss,
  /\.media-workspace\s*\{[^}]*grid-template-areas:\s*"controls"\s*"media"\s*"pagination"\s*"actions";/s,
  "Notices must not shift the footer into the flexible media row during scanning"
);
for (const [selector, area] of [
  ["app-header", "header"],
  ["controls", "controls"],
  // Notices and Undo float over the media, so showing them never moves the grid.
  ["notice", "media"],
  ["gallery-undo", "media"],
  ["image-list", "media"],
  ["action-bar", "actions"]
]) {
  assert.match(
    popupCss,
    new RegExp(`\\.${selector}\\s*\\{[^}]*grid-area:\\s*${area};`, "s"),
    `${selector} must remain pinned to the ${area} grid area`
  );
}
assert.match(popupCss, /\.app-shell\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/s);
assert.match(popupCss, /\.app-shell\s*\{[^}]*grid-template-rows:\s*auto minmax\(0,\s*1fr\);/s);
assert.match(popupCss, /\.app-shell\s*\{[^}]*grid-template-areas:\s*"header"\s*"workspace";/s);
assert.match(popupCss, /\.app-shell\s*>\s*\*\s*\{[^}]*min-width:\s*0;/s);
assert.match(popupCss, /html\.responsive-surface,\s*html\.responsive-surface body\s*\{[^}]*width:\s*100%;[^}]*height:\s*100%;/s);
assert.match(popupCss, /html\.responsive-surface \.app-shell\s*\{[^}]*height:\s*100dvh;/s);
assert.match(popupCss, /\.image-list\s*\{[^}]*overflow-x:\s*hidden;/s);
assert.match(popupCss, /\.action-bar\s*\{[^}]*min-width:\s*0;/s);
// Tiles of an Instagram group are as wide as the list's other tiles in every
// width of the manager: no narrow layout may give them a fixed one.
assert.doesNotMatch(popupCss, /\.ig-group-tiles\s*>\s*\.image-row\s*\{[^}]*\bwidth:/s);
assert.match(popupCss, /@container \(max-width: 700px\)[\s\S]*?\.media-type-tabs\s*\{[^}]*flex-wrap:\s*wrap;/,
  "Media tabs that do not fit a narrow manager go to a second row");
// The button's own text names the folder; an aria-label would replace it.
const downloadSettingsButton = popupHtml.match(/<button id="download-settings-button"[^>]*>[\s\S]*?<\/button>/)[0];
assert.doesNotMatch(downloadSettingsButton, /aria-label=/);
assert.match(downloadSettingsButton, /<span class="visually-hidden">Download settings<\/span><span id="action-detail">/);
for (const panel of ["download-settings-panel", "tracker-panel", "smart-filter-panel",
  "collection-actions-panel", "download-options-panel"]) {
  assert.match(popupHtml, new RegExp(`id="${panel}"[^>]*popover`));
  assert.match(popupHtml, new RegExp(`popovertarget="${panel}"`));
}
assert.match(popupHtml, /id="grid-view-button"[^>]*aria-pressed="true"/);
assert.match(popupHtml, /id="list-view-button"[^>]*aria-pressed="false"/);
assert.match(popupHtml, /id="folder-help"[^>]*role="status"[^>]*aria-live="polite"[^>]*hidden/);
assert.match(popupHtml, /class="folder-toolbar"/);
assert.match(popupHtml, /class="folder-options"/);
assert.match(popupHtml, /id="history-button"[^>]*title="Download queue and statistics"/);
assert.match(popupHtml, /id="queue-badge"[^>]*hidden/);
assert.match(popupHtml, /id="tracking-dashboard-button"[^>]*title="Background trackers"/);
const popupWorkspaceNav = popupHtml.match(/<nav\b[^>]*class="workspace-nav"[^>]*>([\s\S]*?)<\/nav>/)?.[1] || "";
for (const controlId of ["media-button", "history-button", "tracking-dashboard-button"]) {
  assert.match(popupWorkspaceNav, new RegExp(`id="${controlId}"[^>]*class="nav-link(?: [^"]*)?"`), `${controlId} must be in the main navigation`);
}
const popupUtilities = popupHtml.match(/<div\b[^>]*class="workspace-utilities"[^>]*>([\s\S]*?)<\/div>/)?.[1] || "";
for (const [controlId, label] of [["sync-button", "Account"], ["integrations-button", "Integrations"]]) {
  assert.doesNotMatch(popupWorkspaceNav, new RegExp(`id="${controlId}"`), `${label} is a utility, not a main tab`);
  assert.match(popupUtilities, new RegExp(`id="${controlId}"[^>]*class="utility-button"[^>]*aria-label="${label}"`));
}
const popupPanel = id => popupHtml.match(new RegExp(`<section\\b[^>]*id="${id}"[^>]*>([\\s\\S]*?)</section>`))?.[1] || "";
assert.match(popupHtml, /<iframe\b[^>]*id="workspace-frame"[^>]*title="[^"]+"[^>]*hidden/);
assert.match(trackingHtml, /data-source-link href="\.\.\/integrations\/integrations\.html"/,
  "The standalone Trackers dashboard must also offer Integrations");
for (const controlId of ["media-button", "history-button", "tracking-dashboard-button", "sync-button", "integrations-button"]) {
  const button = popupHtml.match(new RegExp(`<button\\b[^>]*id="${controlId}"[^>]*>[\\s\\S]*?</button>`))?.[0] || "";
  assert.match(button, /<svg[^>]*aria-hidden="true"/,
    `${controlId} must keep its navigation icon`);
}
assert.match(popupHtml, /id="filename-template-button"[^>]*aria-controls="filename-template-panel"/);
assert.match(popupHtml, /id="filename-template-input"[^>]*value="\{index\}-\{filename\}"[^>]*maxlength="240"/);
assert.match(popupHtml, /id="filename-template-help"[^>]*>[^<]*\{hostname\}[^<]*\{page-title\}[^<]*\{date\}/);
assert.match(popupHtml, /zero-padded \{index\} follows selected page order/);
for (const removedControlId of [
  "deduplicate-button",
  "duplicate-panel",
  "duplicates-button",
  "hide-duplicates-input",
  "live-capture-button",
  "rescan-button",
  "open-window-button",
  "sidebar-button",
  "collection-scope-select",
  "gallery-pages-select",
  "page-tools-panel"
]) {
  assert.doesNotMatch(
    popupHtml,
    new RegExp(`id=["']${removedControlId}["']`),
    `${removedControlId} must not remain in the popup`
  );
}
assert.match(popupHtml, />Save As for one file<\/span>/);
assert.match(popupHtml, /id="backgrounds-input"[^>]*type="checkbox"/);
assert.doesNotMatch(
  popupHtml.match(/<input\b[^>]*id="backgrounds-input"[^>]*>/)[0],
  /\bchecked\b/,
  "Background images are scanned only on request"
);
assert.match(
  fs.readFileSync(path.join(root, "shared/collector.js"), "utf8"),
  /includeBackgrounds: false,\s*maxImages: 1500/,
  "The collector collects CSS backgrounds only when a caller asks"
);
assert.match(popupHtml, /id="ignored-button"[^>]*aria-pressed="false"/);
assert.match(popupHtml, /id="clear-ignored-button"/);
assert.match(popupHtml, /id="downloaded-button"[^>]*aria-pressed="false"/);
assert.match(popupHtml, /src="\.\.\/shared\/collector\.js"/);
assert.match(popupHtml, /src="\.\.\/shared\/youtube\.js"/);
assert.match(popupHtml, /src="\.\.\/shared\/filters\.js"/);
assert.match(popupHtml, /id="archive-footer-button"[^>]*disabled/);
assert.match(popupHtml, /id="download-button"[^>]*disabled>Download selected<\/button>/);
assert.match(popupHtml, /id="download-options-button"[^>]*popovertarget="download-options-panel"/);
assert.match(popupHtml, /id="archive-selection-help"/);
const popupFooter = popupHtml.match(/<footer\b[^>]*class="action-bar"[^>]*>([\s\S]*?)<\/footer>/)?.[1] || "";
for (const controlId of ["archive-footer-button", "upload-button"]) {
  assert.match(popupPanel("download-options-panel"), new RegExp(`id="${controlId}"`));
  assert.doesNotMatch(popupFooter, new RegExp(`id="${controlId}"`), "Secondary download actions belong in their menu");
}
assert.match(popupHtml, /id="media-actions-panel"[^>]*popover/);
for (const action of ["preview", "download", "ignore"]) {
  assert.match(popupHtml, new RegExp(`id="media-action-${action}-button"`));
}
for (const removedTopActionId of ["bulk-download-button", "archive-download-button"]) {
  assert.doesNotMatch(
    popupHtml,
    new RegExp(`id=["']${removedTopActionId}["']`),
    `${removedTopActionId} must not duplicate the footer download actions`
  );
}
assert.doesNotMatch(popupCss, /\.bulk-download-button\b/);
assert.doesNotMatch(popupCss, /\.archive-download-button\b/);
assert.match(popupHtml, /id="sidebar-follow-button"[^>]*hidden>Enable auto-follow<\/button>/);
assert.match(popupHtml, /id="instagram-collections-button"[^>]*hidden>Stories &amp; highlights<\/button>/);
assert.match(popupHtml, /id="instagram-collection-filter-select"/);
for (const collectionFilter of ["all", "posts", "story", "highlights"]) {
  assert.match(
    popupHtml,
    new RegExp(`<option value=["']${collectionFilter}["']`),
    `Missing Instagram collection filter: ${collectionFilter}`
  );
}
assert.match(popupHtml, /id="smart-filter-panel"[^>]*popover/);
assert.match(popupHtml, /id="smart-filters-button"[^>]*aria-expanded="false"[^>]*aria-controls="smart-filter-panel"/);
assert.match(popupHtml, /id="tracker-button"[^>]*aria-controls="tracker-panel"[^>]*disabled/);
assert.match(popupHtml, /id="tracker-panel"[^>]*popover/);
assert.match(popupHtml, /id="tracker-download-initial-input"[^>]*type="checkbox"/);
for (const trackerAction of ["review", "notify", "download"]) {
  assert.match(popupHtml, new RegExp(`<option value=["']${trackerAction}["']`));
}
for (const trackerControlId of [
  "tracker-action-select",
  "tracker-include-text-input",
  "tracker-exclude-text-input",
  "tracker-include-patterns-input",
  "tracker-exclude-patterns-input",
  "tracker-max-downloads-select",
  "tracker-pagination-mode-select",
  "tracker-max-pages-select",
  "tracker-next-selector-input",
  "tracker-url-template-input",
  "tracker-notify-matches-input",
  "tracker-notify-errors-input"
]) {
  assert.match(popupHtml, new RegExp(`id=["']${trackerControlId}["']`));
}
assert.match(popupHtml, /AJAX “More” requests are not replayed yet/);
assert.equal(
  (popupHtml.match(/id=["']photos-only-input["']/g) || []).length,
  1,
  "Photos only must be exposed exactly once"
);
assert.match(
  popupHtml,
  /<div id="smart-filter-panel"[^>]*popover[^>]*>[\s\S]*?<input id="photos-only-input"[^>]*type="checkbox"[\s\S]*?<\/div>/,
  "Photos only must live inside the Filters popover"
);
assert.match(popupHtml, /<label id="photos-only-field" class="[^"]*" hidden>/,
  "The manager has no Photos only checkbox: it stays hidden until tracker setup shows it");
assert.match(popupHtml, /<p id="photos-only-help" class="[^"]*" hidden><\/p>/);
assert.equal(managerJs.split('elements["photos-only-field"].hidden = false;').length, 2,
  "Only tracker setup shows the Photos only checkbox");
assert.equal(managerJs.split("showTrackerPhotosOnlyControl();").length, 3,
  "…in the tracker editor and the tracker creator");
const popupFilters = popupHtml.slice(popupHtml.indexOf('<div id="smart-filter-panel"'), popupHtml.indexOf('<div id="active-filter-chips"'));
assert.ok(popupFilters.includes('id="photos-only-input"'), "The filters slice must cover the Filters popover");
for (const controlId of ["backgrounds-input", "clear-gallery-button"]) {
  assert.doesNotMatch(popupFilters, new RegExp(`id="${controlId}"`), `${controlId} belongs in collection actions, not view filters`);
}
for (const controlId of ["refresh-media-button", "tracker-button", "backgrounds-input", "clear-gallery-button",
  "load-entire-page-button"]) {
  assert.match(popupPanel("collection-actions-panel"), new RegExp(`id="${controlId}"`));
}
// Load entire page lives in Page actions; the toolbar stays as it was.
const popupToolbar = popupHtml.slice(popupHtml.indexOf('<div class="search-toolbar">'), popupHtml.indexOf('<div id="smart-filter-panel"'));
assert.ok(popupToolbar.includes('id="stop-gallery-button"'), "The toolbar slice must cover the toolbar");
assert.doesNotMatch(popupToolbar, /load-entire-page/);
assert.match(
  popupPanel("collection-actions-panel"),
  /<button id="load-entire-page-button"[^>]*aria-describedby="load-entire-page-help"[^>]*title="[^"]*Next links[^"]*"[^>]*disabled>Load entire page<\/button>\s*<p id="load-entire-page-help"[^>]*>[^<]*scrolls[^<]*Next links[^<]*<\/p>/i,
  "Load entire page explains that it scrolls the page and follows Next links"
);
for (const mediaType of ["any", "image", "video"]) {
  const button = popupHtml.match(new RegExp(`<button\\b[^>]*id="media-type-${mediaType}-button"[^>]*>`))?.[0] || "";
  assert.match(button, new RegExp(`aria-pressed="${mediaType === "any"}"`));
  assert.doesNotMatch(button, /\bhidden\b/, "Frequently used media-type filters must be visible");
}
assert.match(popupHtml, /id="active-filter-chips"/);
assert.doesNotMatch(popupHtml, /collect-gallery-button|fapello-pages-button|scan-help|>Find more media<|>Scan all pages</);
assert.match(popupHtml, /id="refresh-media-button"[^>]*>[^<]*Clear collection and rescan/);
assert.match(popupHtml, /id="stop-gallery-button"/);
assert.doesNotMatch(popupHtml, /Collection settings|Saved website|>This page<|>Collect gallery</);
assert.match(popupHtml, /id="media-type-filter-select"/);
for (const format of ["mp4", "webm", "ogv", "mov", "m4v", "mkv"]) {
  assert.match(popupHtml, new RegExp(`<option value=["']${format}["']`));
}
assert.match(popupHtml, /id="format-filter-select"/);
assert.match(popupHtml, /id="reset-filters-button"/);
for (const id of ["min-width-input", "min-height-input", "orientation-filter-select", "sort-select"]) {
  assert.ok(popupHtml.includes(`id="${id}"`), `${id} must remain available in media controls`);
}
for (const removedElementId of [
  "deduplicate-button",
  "duplicate-panel",
  "duplicates-button",
  "hide-duplicates-input",
  "live-capture-button",
  "rescan-button",
  "open-window-button",
  "sidebar-button",
  "collection-scope-select",
  "gallery-pages-select",
  "page-tools-panel"
]) {
  assert.ok(!popupHtml.includes(`id="${removedElementId}"`), `${removedElementId} must not come back to the manager`);
}
assert.equal(
  popupJs.split("const ALWAYS_PHOTOS_ONLY = !trackerSetup;").length, 2,
  "scripts/benchmark-firefox.py switches this line off for its SVG fixtures"
);
assert.match(archivePageHtml, /^<!doctype html>/i);
assert.match(archivePageHtml, /id="job-progress"/);
assert.match(archivePageHtml, /id="cancel-button"/);
assert.match(archivePageHtml, /src="\.\.\/shared\/core\.js"/);
assert.match(archivePageHtml, /src="\.\.\/shared\/archive\.js"/);
assert.match(archivePageHtml, /src="archive\.js"/);
assert.match(archivePageCss, /@media\s*\(max-width:\s*480px\)/);
assert.match(previewHtml, /id="image-button"[^>]*aria-pressed="false"/);
assert.match(previewHtml, /<video id="preview-video"[^>]*controls[^>]*preload="metadata"[^>]*playsinline[^>]*hidden><\/video>/);

assert.match(sidebarHtml, /^<!doctype html>/i, "Sidebar must use standards mode");
assert.match(sidebarHtml, /id="sidebar-status"[^>]*role="status"[^>]*aria-live="polite"/);
assert.match(sidebarHtml, /id="open-manager-link"[^>]*href="\.\.\/popup\/popup\.html\?sidebar=1"/);
const sidebarScriptSources = Array.from(
  sidebarHtml.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*><\/script>/gi),
  (match) => match[1]
);
assert.deepEqual(sidebarScriptSources, ["../locales/uk.js", "../shared/i18n.js", "sidebar.js"]);
for (const resourcePath of sidebarScriptSources) {
  assertLocalResource(path.dirname(sidebarPath), resourcePath, "Sidebar resource");
}

assert.match(historyHtml, /^<!doctype html>/i, "Download dashboard must use standards mode");
assert.match(historyHtml, /<title>AnyDownload — Downloads<\/title>/);
assert.match(historyHtml, /id="completed-stat"/);
assert.match(historyHtml, /id="bytes-stat"/);
assert.match(historyHtml, /id="success-stat"/);
assert.match(historyHtml, /id="queue-section"/);
assert.match(historyHtml, /<details\b[^>]*id="statistics-panel"/);
assert.match(historyHtml, /id="job-list"/);
assert.match(historyHtml, /id="pause-all-button"/);
assert.match(historyHtml, /id="resume-all-button"/);
assert.match(historyHtml, /id="cancel-pending-button"/);
assert.match(historyHtml, /id="retry-failed-button"/);
assert.match(historyHtml, /id="clear-completed-button"/);
const historyScriptSources = Array.from(
  historyHtml.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*><\/script>/gi),
  (match) => match[1]
);
assert.deepEqual(historyScriptSources, [
  "../locales/uk.js", "../shared/i18n.js", "../shared/navigation.js",
  "../shared/streams.js", "../shared/stream-jobs.js", "history.js"
]);
const historyResourcePaths = [
  ...historyScriptSources,
  ...Array.from(
    historyHtml.matchAll(/<(?:link|img)\b[^>]*(?:href|src)=["']([^"']+)["'][^>]*>/gi),
    (match) => match[1]
  )
];
for (const resourcePath of historyResourcePaths) {
  assertLocalResource(path.dirname(historyPath), resourcePath, "Download dashboard resource");
}

assert.match(historyHtml, /href="\.\.\/tracking\/tracking\.html"><svg\b[^>]*>[\s\S]*?<\/svg>Trackers<\/a>/);

assert.match(trackingHtml, /^<!doctype html>/i, "Tracking dashboard must use standards mode");
assert.match(trackingHtml, /<title>AnyDownload — Tracking<\/title>/);
assert.match(trackingHtml, /id="tracker-summary"/);
assert.match(trackingHtml, /id="tracker-tools"/);
assert.match(trackingHtml, /id="review-section"/);
assert.match(trackingHtml, /id="tracker-list"/);
assert.match(trackingHtml, /id="review-status"[^>]*role="status"/);
assert.doesNotMatch(trackingHtml, /id="(?:tracker-list|review-list)"[^>]*aria-live/);
assert.match(trackingHtml, /id="pause-all-button"/);
assert.match(trackingHtml, /id="resume-all-button"/);
assert.match(trackingHtml, /href="\.\.\/history\/history\.html"><svg\b[^>]*>[\s\S]*?<\/svg>Downloads<\/a>/);
const trackingResourcePaths = [
  ...Array.from(
    trackingHtml.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*><\/script>/gi),
    (match) => match[1]
  ),
  ...Array.from(
    trackingHtml.matchAll(/<(?:link|img)\b[^>]*(?:href|src)=["']([^"']+)["'][^>]*>/gi),
    (match) => match[1]
  )
];
for (const resourcePath of trackingResourcePaths) {
  assertLocalResource(path.dirname(trackingPath), resourcePath, "Tracking dashboard resource");
}
assert.match(trackingCss, /\.activity-list\s*\{/);
assert.match(trackingCss, /@media\s*\(max-width:\s*560px\)/);

// Every page's scripts, styles and images are files of the extension, and so
// is every background script.
for (const script of manifest.background.scripts) {
  assertLocalResource(root, script, "Background script");
}
{
  const pages = [];
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory() && file !== path.join(root, "engine", "runtime")) visit(file);
      else if (entry.name.endsWith(".html")) pages.push(file);
    }
  };
  visit(root);
  assert.ok(pages.length >= 10, "The extension's pages were found");
  for (const page of pages) {
    const html = fs.readFileSync(page, "utf8");
    for (const match of html.matchAll(/<(?:script|link|img)\b[^>]*\b(?:src|href)=["']([^"']+)["'][^>]*>/gi)) {
      assertLocalResource(path.dirname(page), match[1], `${path.relative(root, page)} resource`);
    }
  }
}

console.log("All extension checks passed.");
require("./support/finished.cjs")();
