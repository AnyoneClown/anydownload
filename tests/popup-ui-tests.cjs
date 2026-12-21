"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { loadManager, rerunManager } = require("./support/load-manager.cjs");
const Core = require("../extension/shared/core.js");
const Filters = require("../extension/shared/filters.js");
const Templates = require("../extension/shared/templates.js");
const templateCalls = { preview: 0, render: 0 };
const MeasuredTemplates = {
  ...Templates,
  preview(...args) { templateCalls.preview += 1; return Templates.preview(...args); },
  render(...args) { templateCalls.render += 1; return Templates.render(...args); }
};
const Immich = require("../extension/shared/immich.js");
const integrationOwner = "11111111-1111-4111-8111-111111111111";
const integrationConnection = {
  id: "22222222-2222-4222-8222-222222222222", provider: "immich",
  serverUrl: "https://immich.example", defaultAlbumId: null
};
const integrationAlbum = "33333333-3333-4333-8333-333333333333";
const PickerImmich = { ...Immich, listAlbums: async () => [{ id: integrationAlbum, name: "Camera roll" }] };
const browserEvent = () => ({ addListener() {}, removeListener() {} });

class Element {
  constructor(tagName = "div") {
    this.tagName = tagName.toUpperCase();
    this.value = "";
    this.textContent = "";
    this.dataset = {};
    this.children = [];
    this.isConnected = true;
    this.attributes = {};
    this.listeners = {};
    const classes = new Set();
    this.classList = {
      add: name => classes.add(name),
      remove: name => classes.delete(name),
      toggle(name, enabled) {
        if (enabled) classes.add(name);
        else classes.delete(name);
      }
    };
  }
  setAttribute(name, value) { this.attributes[name] = value; }
  getAttribute(name) { return this.attributes[name] ?? null; }
  get src() { return this.attributes.src || ""; }
  set src(value) { this.attributes.src = value; this.srcWrites = (this.srcWrites || 0) + 1; }
  setConnected(connected) {
    this.isConnected = connected;
    for (const child of this.children) child.setConnected(connected);
  }
  remove() {
    if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(child => child !== this);
    this.setConnected(false);
  }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener(name, callback) { this.listeners[name] = callback; }
  append(...children) {
    this.children.push(...children);
    for (const child of children) {
      child.parentElement = this;
      child.setConnected(this.isConnected);
    }
  }
  appendChild(child) { this.append(child); }
  replaceChildren(...children) {
    for (const child of this.children) child.setConnected(false);
    this.children = [];
    this.append(...children);
  }
  querySelectorAll(selector) {
    return this.children.flatMap(child => [
      ...(selector === "[data-focus-key]" ? child.dataset.focusKey ? [child] : []
        : selector.split(",").map(tag => tag.trim().toUpperCase()).includes(child.tagName) ? [child] : []),
      ...child.querySelectorAll(selector)
    ]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  matches(selector) { return selector === ":popover-open" && this.open === true; }
  closest(selector) {
    return selector.split(", ").includes(this.tagName.toLowerCase())
      ? this : this.parentElement?.closest(selector) || null;
  }
  click() {
    if (this.disabled) return;
    if (this.type === "checkbox") this.checked = !this.checked;
    for (let node = this; node; node = node.parentElement) {
      node.listeners.click?.({ target: this });
    }
    if (this.type === "checkbox") this.listeners.change?.();
  }
  focus() { this.focused = true; context.document.activeElement = this; }
  showPopover() { this.open = true; }
  hidePopover() { this.open = false; }
  showModal() { this.open = true; }
  close() { this.open = false; this.listeners.close?.(); }
  pause() { this.paused = true; }
  load() { this.reloaded = true; }
}

const html = fs.readFileSync(path.join(__dirname, "../extension/popup/popup.html"), "utf8");
const nodes = new Map();
for (const [tag, id] of Array.from(html.matchAll(/<[^>]+\bid="([^"]+)"[^>]*>/g), match => [match[0], match[1]])) {
  assert.ok(!nodes.has(id), `Duplicate popup ID: ${id}`);
  const node = new Element(/^<(\w+)/.exec(tag)[1]);
  node.value = /\bvalue="([^"]*)"/.exec(tag)?.[1] || "";
  node.hidden = /\bhidden\b/.test(tag);
  node.checked = /\bchecked\b/.test(tag);
  nodes.set(id, node);
}
for (const match of html.matchAll(/<select[^>]+id="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
  const select = nodes.get(match[1]);
  select.options = Array.from(match[2].matchAll(/<option[^>]+value="([^"]*)"[^>]*>/g), option => ({ value: option[1] }));
  select.value = select.options[0]?.value || "";
}
const saved = {};
const previewSession = {};
const openedTabs = [];
const settingsMessages = [];
const downloadMessages = [];
// What was handed to the background before a permission prompt, and the prompts.
const followUps = [];
let followUpStarted = false;
const Telegram = require("../extension/shared/telegram.js");
const telegramTransfers = [];
const revokedPreviews = [];
class PreviewURL extends URL {}
PreviewURL.createObjectURL = () => "blob:extension-preview";
PreviewURL.revokeObjectURL = (url) => revokedPreviews.push(url);
const telegramApi = { ...Telegram, transfer: async (_browser, task, incognito, _validate, signal) => {
  telegramTransfers.push({ task, incognito, signal });
  if (signal.aborted) throw new Error("cancelled");
  return new Blob(["fixture"], { type: "video/mp4" });
} };
const globals = {
  URL: PreviewURL, URLSearchParams, console, AbortController, TextEncoder, TextDecoder, Blob,
  crypto: require("node:crypto").webcrypto,
  location: { href: "moz-extension://test/popup/popup.html?sourceTabId=7" },
  setTimeout: () => 1, clearTimeout() {}, addEventListener() {},
  browser: {
    storage: {
      local: { get: async () => saved, set: async value => Object.assign(saved, value) },
      session: { get: async () => previewSession, set: async value => Object.assign(previewSession, value),
        remove: async key => { delete previewSession[key]; } },
      onChanged: browserEvent()
    },
    runtime: {
      id: "test-extension",
      onMessage: browserEvent(),
      getURL: file => `moz-extension://test/${file}`,
      sendMessage: async message => {
        if (message.type === "INTEGRATIONS") {
          if (message.action === "status") return { ok: true, signedIn: true, ownerId: integrationOwner, email: "owner@example.com" };
          if (message.action === "list") return { ok: true, connections: [integrationConnection] };
          if (message.action === "credential") return { ok: true, ownerId: integrationOwner,
            connection: integrationConnection, apiKey: "test-key" };
        }
        if (message.type === "PERMISSION_FOLLOW_UP") {
          followUps.push(message);
          return { ok: true, started: message.action === "claim" && followUpStarted };
        }
        if (message.type === "DOWNLOAD_BATCH") {
          downloadMessages.push(message);
          return { ok: true, queued: message.items.length, failed: 0, total: message.items.length };
        }
        if (message.type === "GET_MEDIA_DOWNLOAD_STATUS") return {
          ok: true, statuses: message.fingerprints.map(() => ({ status: "new" }))
        };
        if (message.type === "GET_DOWNLOAD_DASHBOARD") return { ok: true, snapshot: { summary: {} } };
        settingsMessages.push(message);
        assert.equal(message.type, "CLOUD_LOCAL_WRITE");
        if (message.action === "set") Object.assign(saved, message.values);
        else for (const key of [].concat(message.keys)) delete saved[key];
        return { ok: true };
      }
    },
    tabs: { create: async properties => openedTabs.push(properties), getCurrent: async () => ({ incognito: false }) },
    permissions: { request: async details => { followUps.push({ action: "request", details }); return true; },
      contains: async () => true, onRemoved: browserEvent() }
  },
  document: {
    documentElement: new Element(),
    getElementById(id) {
      assert.ok(nodes.has(id), `Missing popup element: ${id}`);
      return nodes.get(id);
    },
    createElement: tagName => new Element(tagName),
    createDocumentFragment: () => new Element(),
    body: new Element("body"),
    listeners: {},
    querySelector: () => null,
    addEventListener(name, callback) { this.listeners[name] = callback; }
  }
};
// The real manager, whose DOMContentLoaded never fires here: no page scan
// starts, and the checks call its functions directly.
const context = loadManager({
  globals,
  overrides: {
    AnyDownloadTelegram: telegramApi, ImageDownloaderImageFetch: { mediaBlob() {} },
    ImageDownloaderTemplates: MeasuredTemplates, ImageDownloaderImmich: PickerImmich,
    // The stream checks install their own launcher and cards when they need them.
    AnyDownloadStreamLauncher: undefined, AnyDownloadStreamCards: undefined
  }
});
const ui = context.AnyDownloadManager;
ui.cacheElements();
assert.equal(ui.state.incognito, true, "Settings writes start disabled until the source context is known");
ui.state.incognito = false;
ui.applySmartFiltersToControls(Filters.DEFAULT_FILTERS);
ui.wireEvents();
const get = id => nodes.get(id);

get("tracker-panel").showPopover();
get("tracker-panel").listeners.toggle();
assert.equal(get("tracker-interval-select").focused, true, "Opening tracking focuses the schedule");
assert.equal(get("tracker-button").attributes["aria-expanded"], "true");
get("tracker-panel").hidePopover();
get("tracker-panel").listeners.toggle();
assert.equal(get("tracker-button").attributes["aria-expanded"], "false", "Closing tracking resets its button");
get("download-settings-panel").showPopover();
get("download-settings-panel").listeners.toggle();
assert.equal(get("download-settings-button").getAttribute("aria-expanded"), "true",
  "Download settings exposes its open state to assistive technology");
get("download-settings-panel").hidePopover();
get("download-settings-panel").listeners.toggle();
assert.equal(get("download-settings-button").getAttribute("aria-expanded"), "false");

get("list-view-button").listeners.click();
assert.equal(get("image-list").dataset.view, "list");
assert.equal(get("list-view-button").attributes["aria-pressed"], "true");
assert.equal(get("grid-view-button").attributes["aria-pressed"], "false");
assert.equal(saved.mediaLayout, "list");
ui.applyMediaView("unexpected stored value");
assert.equal(get("image-list").dataset.view, "grid");
assert.equal(get("grid-view-button").attributes["aria-pressed"], "true");

const first = { url: "https://photos.example/lake.jpg", width: 1000, height: 600, kinds: ["image"] };
const second = { url: "https://photos.example/forest.jpg", width: 1000, height: 600, kinds: ["image"] };
ui.state.images = [first, second];
ui.state.selected.add(first.url);
ui.state.selected.add(second.url);
get("filter-input").value = "lake";
ui.updateSummary();
assert.equal(get("selected-label").textContent, "2 selected · 1 hidden");
assert.equal(get("download-button").textContent, "Download 2 images", "A one-type selection names its media type");
assert.match(get("selection-warning").textContent, /includes 1 file hidden/);
assert.match(get("selected-label").getAttribute("aria-label"), /including 1 hidden by filters/);
assert.equal(ui.state.selected.size, 2, "Searching must preserve existing selections");

const workspaceButtons = {
  media: "media-button", history: "history-button", tracking: "tracking-dashboard-button",
  integrations: "integrations-button", sync: "sync-button", settings: "settings-button"
};
const workspaceFrame = get("workspace-frame");
for (const view of ["history", "tracking", "integrations", "sync", "settings", "media"]) {
  get(workspaceButtons[view]).click();
  assert.equal(ui.state.workspace, view, `${view} opens in the popup workspace`);
  assert.equal(get("media-workspace").hidden, view !== "media");
  assert.equal(workspaceFrame.hidden, view === "media");
  assert.equal(get("skip-to-content").href, view === "media" ? "#image-list" : "#workspace-frame",
    "Skip navigation targets the currently visible workspace");
  for (const [name, id] of Object.entries(workspaceButtons)) {
    assert.equal(get(id).getAttribute("aria-current") === "page", name === view,
      "Only the visible workspace is marked current");
  }
  if (view === "media") {
    assert.equal(workspaceFrame.getAttribute("src"), null, "Returning to Media unloads the dashboard");
  } else {
    const url = new URL(workspaceFrame.src);
    assert.equal(url.pathname, `/${view}/${view}.html`);
    assert.equal(url.searchParams.get("embedded"), "1");
    assert.equal(url.searchParams.get("sourceTabId"), "7", "Dashboard navigation retains the scanned tab");
    const writes = workspaceFrame.srcWrites;
    get(workspaceButtons[view]).click();
    assert.equal(workspaceFrame.srcWrites, writes, "Clicking the current section preserves its form state");
  }
  assert.equal(openedTabs.length, 0, "Workspace navigation never opens an external tab");
  assert.deepEqual([...ui.state.selected], [first.url, second.url], "Switching workspaces preserves media selection");
  assert.equal(get("filter-input").value, "lake", "Switching workspaces preserves the media search");
}
context.AnyDownloadWorkspace.editTracker("tracker-7");
assert.equal(ui.state.workspace, "tracking", "Editing a tracker stays in its workspace");
assert.equal(new URL(workspaceFrame.src).pathname, "/popup/popup.html");
assert.equal(new URL(workspaceFrame.src).searchParams.get("editTrackerId"), "tracker-7");
context.AnyDownloadWorkspace.createTracker();
assert.equal(ui.state.workspace, "tracking");
assert.equal(new URL(workspaceFrame.src).pathname, "/popup/popup.html");
assert.equal(new URL(workspaceFrame.src).searchParams.get("createTracker"), "1", "Add tracker opens setup directly");
assert.equal(new URL(workspaceFrame.src).searchParams.get("sourceTabId"), "7");
assert.equal(workspaceFrame.title, "New tracker");
get("tracking-dashboard-button").click();
assert.equal(new URL(workspaceFrame.src).pathname, "/tracking/tracking.html", "The Trackers button returns from its editor");
get("media-button").click();
for (const view of ["unexpected", "__proto__", "https://unexpected.example"]) {
  ui.showWorkspace(view);
  assert.equal(ui.state.workspace, "media", "Only known extension workspaces can be embedded");
}
get("integrations-button").click();
ui.setIncognitoContext(true);
for (const id of ["sync-button", "integrations-button"]) {
  assert.equal(get(id).disabled, true, "Visible account destinations stay disabled in private contexts");
  assert.match(get(id).title, /unavailable in private windows/);
}
assert.equal(ui.state.workspace, "media", "A private-context switch immediately closes account integrations");
assert.equal(workspaceFrame.getAttribute("src"), null, "Private browsing unloads the protected document");
for (const view of ["tracking", "sync", "integrations"]) {
  ui.showWorkspace(view);
  assert.equal(ui.state.workspace, "media", "Private restrictions cannot be bypassed by invoking navigation");
}
context.AnyDownloadWorkspace.createTracker();
assert.equal(ui.state.workspace, "media", "Private windows cannot open the tracker creator through the API");
get("history-button").click();
assert.equal(ui.state.workspace, "history", "Private download history remains accessible");
const historyWrites = workspaceFrame.srcWrites;
ui.setIncognitoContext(false);
for (const id of ["sync-button", "integrations-button"]) {
  assert.equal(get(id).disabled, false, "Account destinations become available in a regular context");
}
assert.ok(workspaceFrame.srcWrites > historyWrites, "Download history reloads when its privacy context changes");
get("media-button").click();

get("smart-filter-panel").open = true;
get("smart-filter-panel").listeners.toggle();
assert.equal(get("smart-filters-button").attributes["aria-expanded"], "true");
get("filter-input").value = "no matching media";
ui.renderImages();
const empty = get("image-list").children[0];
assert.equal(empty.children[0].textContent, "No matching media");
const reset = empty.children.find(child => child.textContent === "Clear filters");
assert.ok(reset, "An empty search must offer recovery");
reset.listeners.click();
assert.equal(get("filter-input").value, "");
assert.equal(get("filter-input").focused, true);
assert.equal(get("smart-filter-panel").open, false);
ui.focusIgnoredToggle();
assert.equal(get("smart-filters-button").focused, true, "Ignore actions must focus a visible control");
assert.equal(get("selected-label").textContent, "2 selected");
assert.equal(ui.state.selected.size, 2, "Resetting filters must not silently select or deselect media");

ui.state.selected.clear();
const row = ui.makeImageRow(first);
const [checkbox, thumbnail, copy, actions] = row.children;
thumbnail.children[0].click();
assert.equal(ui.state.selected.has(first.url), true, "Clicking the image selects it for download");
copy.children[0].children[0].click();
assert.equal(ui.state.selected.has(first.url), false, "Clicking card text toggles selection");
row.click();
assert.equal(checkbox.checked, true, "Clicking card whitespace toggles its checkbox");
checkbox.click();
assert.equal(ui.state.selected.has(first.url), false, "The checkbox must toggle only once");
for (const button of actions.children) {
  row.listeners.click({ target: button });
  assert.equal(checkbox.checked, false, "Card buttons must not toggle selection");
}
const previewButton = actions.children[0];
assert.equal(previewButton.tagName, "BUTTON");
assert.equal(previewButton.textContent, "Preview");
assert.equal(actions.children.length, 2, "Cards expose preview and a compact per-file actions menu");
assert.match(actions.children[1].className, /row-more-button/);
assert.equal(thumbnail.tagName, "DIV");
assert.equal(openedTabs.length, 0, "Card clicks must not open previews");

first.downloadStatus = "queued";
ui.makeImageRow(first).click();
assert.equal(ui.state.selected.size, 0, "Queued cards cannot be selected");
delete first.downloadStatus;
ui.state.busy = true;
row.click();
assert.equal(ui.state.selected.size, 0, "Cards rendered before a download starts must also refuse selection");
assert.equal(checkbox.checked, false, "A refused checkbox change must restore its checked state");
const busyRow = ui.makeImageRow(first);
busyRow.click();
assert.equal(ui.state.selected.size, 0, "Busy cards cannot be selected");
assert.equal(busyRow.children[3].children[0].disabled, true);
assert.equal(busyRow.children[3].children[1].disabled, true,
  "Busy cards disable More alongside Preview on their initial render");
actions.children[1].listeners.click();
assert.equal(get("media-actions-panel").open, undefined,
  "A stale card cannot open a menu of unavailable actions after an operation starts");
ui.updateSummary();
assert.equal(actions.children[0].disabled, true);
assert.equal(actions.children[1].disabled, true, "Summary updates disable existing card actions without rebuilding the gallery");
ui.state.busy = false;
get("filename-template-input").listeners.input();
assert.equal(actions.children[0].disabled, false);
assert.equal(actions.children[1].disabled, false, "Filename refreshes re-enable card actions after the operation finishes");
ui.state.busy = true;
get("filename-template-input").listeners.input();
assert.equal(actions.children[0].disabled, true);
assert.equal(actions.children[1].disabled, true, "Filename refreshes also preserve the busy state");
ui.state.busy = false;
ui.updateSummary();
assert.equal(actions.children[0].disabled, false);
assert.equal(actions.children[1].disabled, false, "Summary updates re-enable existing card actions when idle");
ui.state.busy = true;
ui.state.liveScanning = true;
ui.state.selected.add(second.url);
get("filter-input").value = "lake";
ui.updateSummary();
assert.equal(get("select-all-button").textContent, "Select matches only");
get("select-all-button").click();
assert.deepEqual([...ui.state.selected], [first.url], "Select matches must work during a live scan and clear hidden selections");
assert.equal(get("download-button").disabled, true, "Downloads still wait for a live scan to finish");
ui.state.selected.add(second.url);
ui.updateSummary();
assert.equal(get("select-none-button").textContent, "Deselect");
get("select-none-button").click();
assert.equal(ui.state.selected.size, 0, "Deselect clears visible and filtered-out selections during a live scan");
const liveRow = ui.makeImageRow(first);
liveRow.click();
assert.equal(ui.state.selected.has(first.url), true, "Cards rendered during a live scan remain selectable");
liveRow.children[0].click();
assert.equal(ui.state.selected.size, 0);
get("filter-input").value = "";
ui.state.liveScanning = false;
ui.state.busy = false;
ui.state.ignoredKeys.add(Core.ignoreKeyForUrl(first.url));
const ignoredRow = ui.makeImageRow(first);
ignoredRow.click();
assert.equal(ui.state.selected.size, 0, "Ignored cards must be restored before selecting");
assert.equal(ignoredRow.children[2].children[0].textContent, "Preview");
ui.state.ignoredKeys.clear();
first.downloadStatus = "downloaded";
first.downloadFingerprint = "completed-image";
const completedRow = ui.makeImageRow(first);
completedRow.click();
assert.equal(ui.state.explicitRedownloads.has(first.downloadFingerprint), true);
completedRow.click();
assert.equal(ui.state.explicitRedownloads.size, 0);
assert.equal(ui.state.selected.size, 0);
delete first.downloadStatus;
delete first.downloadFingerprint;

{
  const range = ["a", "b", "c", "d", "e"].map(name => ({
    url: `https://photos.example/range-${name}.jpg`, width: 1000, height: 600, kinds: ["image"]
  }));
  range[3].downloadStatus = "downloaded";
  range[3].downloadFingerprint = "range-d";
  ui.state.images = range;
  ui.state.selected.clear();
  const list = get("image-list");
  const ownQuery = list.querySelectorAll;
  let rows = [];
  list.querySelectorAll = selector => selector === ".image-row" ? rows : ownQuery.call(list, selector);
  rows = range.map(image => Object.assign(ui.makeImageRow(image), { getClientRects: () => [{}] }));
  const shiftClick = (row, target = row) => {
    let prevented = false;
    row.listeners.click({ target, shiftKey: true, preventDefault() { prevented = true; } });
    return prevented;
  };
  shiftClick(rows[2]);
  assert.deepEqual([...ui.state.selected], [range[2].url], "Shift+click without an anchor selects one card");
  rows[0].click();
  shiftClick(rows[4]);
  assert.deepEqual([...ui.state.selected].sort(), [range[0], range[1], range[2], range[4]].map(image => image.url).sort(),
    "Shift+click selects every card between the anchor and the target, skipping completed media");
  const checkbox = rows[1].children[0];
  checkbox.checked = false; // Firefox flips the checkbox before the click reaches the card.
  assert.equal(shiftClick(rows[1], checkbox), true, "A Shift+click on a checkbox replaces its own toggle");
  assert.deepEqual([...ui.state.selected], [range[0].url], "Shift+click on a selected card deselects the range");
  ui.state.busy = true;
  shiftClick(rows[4]);
  assert.deepEqual([...ui.state.selected], [range[0].url], "Busy cards refuse range selection");
  ui.state.busy = false;

  const keydown = context.document.listeners.keydown;
  const press = (key, extra = {}) => {
    let prevented = false;
    keydown({ key, ctrlKey: true, target: context.document.body, preventDefault() { prevented = true; }, ...extra });
    return prevented;
  };
  ui.updateSummary();
  get("select-all-button").getClientRects = () => [{}];
  assert.equal(press("a", { target: { closest: selector => /textarea/.test(selector) ? get("filter-input") : null } }), false, "Ctrl+A in the search field selects its text");
  assert.equal(press("a"), true);
  assert.deepEqual([...ui.state.selected].sort(), [range[0], range[1], range[2], range[4]].map(image => image.url).sort(),
    "Ctrl/Cmd+A selects every selectable card like Select all");
  ui.state.selected.clear();
  assert.equal(press("a", { ctrlKey: false, metaKey: true }), true, "Cmd+A works on macOS");
  assert.equal(ui.state.selected.size, 4);
  list.querySelectorAll = ownQuery;
  ui.state.images = [first, second];
}
ui.state.selected.clear();
ui.state.selected.add(first.url);
ui.state.selected.add(second.url);

get("filename-template-input").value = "{not-a-token}";
assert.equal(ui.requireValidFilenameTemplate(), null);
assert.equal(get("download-settings-panel").open, true, "Invalid settings must be revealed before focusing them");
assert.equal(get("filename-template-input").focused, true);
assert.equal(get("download-button").disabled, true);
assert.equal(get("filename-template-preview").textContent, "Example: lake.jpg", "Invalid templates retain the safe original filename example");

get("filename-template-input").value = Templates.DEFAULT_TEMPLATE;
get("folder-input").value = "../outside";
get("download-settings-panel").open = false;
ui.requestDownloads([first]);
assert.equal(get("download-settings-panel").open, true);
assert.equal(get("folder-input").focused, true);
ui.updateSummary();
assert.equal(get("download-button").disabled, true);
assert.match(get("action-detail").textContent, /folder|path|\.\./i);

const navigation = fs.readFileSync(path.join(__dirname, "../extension/shared/navigation.js"), "utf8");
for (const sourceId of ["7", "", "-1", "3.5", "9007199254740992", "https://unexpected.example"]) {
  const link = { href: "moz-extension://test/popup/popup.html", hidden: true };
  vm.runInNewContext(navigation, {
    URL, location: { href: `moz-extension://test/history/history.html?sourceTabId=${encodeURIComponent(sourceId)}` },
    document: { querySelectorAll: () => [link] }
  });
  assert.equal(link.hidden, sourceId !== "7");
  assert.equal(new URL(link.href).searchParams.get("sourceTabId"), sourceId === "7" ? "7" : null);
}
for (const embedded of [false, true]) {
  const links = [
    ["moz-extension://test/popup/popup.html", "media"],
    ...["history", "tracking", "sync", "integrations"].map(view => [`moz-extension://test/${view}/${view}.html`, view]),
    ["moz-extension://test/upload/upload.html?job=job-12345", "upload"],
    ["moz-extension://test/tracking/history.html", null],
    ["moz-extension://another-extension/sync/sync.html", null],
    ["https://test/sync/sync.html", null]
  ].map(([href, view]) => Object.assign(new Element("a"), { href, view }));
  const classes = [];
  const opened = [];
  vm.runInNewContext(navigation, {
    URL, location: { href: `moz-extension://test/tracking/tracking.html?embedded=${Number(embedded)}` },
    parent: { AnyDownloadWorkspace: { open: (view, route) => opened.push([view, route]) } },
    document: { querySelectorAll: () => links, documentElement: { classList: { add: name => classes.push(name) } } }
  });
  assert.deepEqual(classes, embedded ? ["embedded-workspace"] : []);
  for (const link of links) {
    let prevented = false;
    link.listeners.click?.({ preventDefault() { prevented = true; } });
    assert.equal(prevented, embedded && Boolean(link.view),
      "Only known same-extension destinations may route through an embedded workspace");
  }
  assert.deepEqual(opened, embedded ? [
    ["media", ""], ["history", ""], ["tracking", ""], ["sync", ""], ["integrations", ""],
    ["upload", "?job=job-12345"]
  ] : [],
    "Embedded navigation works without a source tab and updates workspace navigation");
}

(async () => {
  // --- A stream the page plays gets a card above the collection ---------------------
  {
    const strip = get("stream-strip");
    const scans = [];
    const calls = [];
    let created = null;
    const previous = { pageUrl: ui.state.pageUrl, tabId: ui.state.sourceTabId, mediaType: ui.state.smartFilters.mediaType };
    assert.equal(strip.hidden, true, "Nothing is offered before a stream was found");
    await ui.refreshStreamStrip();
    assert.equal(strip.hidden, true, "Without the launcher the cards stay out of the way");

    // The cards themselves are covered by stream-cards-tests.cjs; here the
    // manager is checked to hand them the right streams at the right time.
    let shown = [];
    let suppressed = false;
    const paint = () => { strip.hidden = suppressed || !shown.length; };
    context.AnyDownloadStreamCards = {
      create(options) {
        created = options;
        return {
          update(candidates, media) {
            shown = candidates;
            calls.push({ urls: candidates.map((candidate) => candidate.url), media });
            paint();
          },
          suppress(value) {
            suppressed = value;
            paint();
          },
          count: () => shown.length
        };
      }
    };
    let found = [{ url: "https://cdn.example/film/master.m3u8", kind: "hls" }];
    const media = { title: "A film", poster: "", durationSeconds: 96, width: 0, height: 0, items: [] };
    context.AnyDownloadStreamLauncher = {
      scanTab: async (_browser, tabId) => {
        scans.push(tabId);
        return { candidates: found, media };
      },
      openStreamPage: async (options) => {
        scans.push(options);
        return { candidates: found.length };
      }
    };
    ui.state.sourceTabId = 7;
    ui.state.pageUrl = "https://films.example/watch/1";
    ui.state.pageTitle = "Watch a film";
    await ui.refreshStreamStrip();
    assert.deepEqual(scans, [7]);
    assert.equal(strip.hidden, false);
    assert.equal(created.section, strip);
    assert.equal(created.list, get("stream-cards-list"));
    assert.equal(created.moreButton, get("stream-cards-more"));
    assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ urls: ["https://cdn.example/film/master.m3u8"], media }]);
    get("folder-input").value = "Films/2026";
    assert.deepEqual(JSON.parse(JSON.stringify(created.context())), {
      incognito: false, pageUrl: "https://films.example/watch/1", pageTitle: "Watch a film", folder: "Films/2026"
    }, "A card downloads into the manager's folder and names the page it came from");
    get("folder-input").value = "../outside";
    assert.equal(created.context().folder, "", "A folder that is not allowed is left to the default");
    get("folder-input").value = "";

    // Scans are spaced out: a second call right away asks nothing.
    await ui.refreshStreamStrip();
    assert.deepEqual(scans, [7]);

    // The Images tab is about images; the cards return with the other tabs.
    get("media-type-image-button").listeners.click();
    assert.equal(strip.hidden, true);
    get("media-type-any-button").listeners.click();
    assert.equal(strip.hidden, false);
    assert.equal(calls.length, 1, "Repainting the collection does not rebuild the cards");
    const videosBefore = get("media-type-video-button").textContent;
    created.onCount(1);
    assert.equal(get("media-type-video-button").textContent, videosBefore, "The tabs already count the card");
    assert.match(videosBefore, /^Videos \(\d+\)$/);

    // Another page of the same tab is scanned at once and starts empty.
    found = [
      { url: "https://a.example/one.m3u8", kind: "hls" }, { url: "https://b.example/two.mpd", kind: "dash" },
      { url: "https://c.example/three.m3u8", kind: "hls" }
    ];
    ui.state.pageUrl = "https://films.example/watch/2";
    await ui.refreshStreamStrip();
    assert.deepEqual(scans, [7, 7]);
    assert.deepEqual(calls.map((call) => call.urls.length), [1, 0, 3]);

    await created.openStreamPage();
    assert.equal(scans.at(-1).tabId, 7, "A card that cannot download here opens Streaming video for the source tab");
    assert.equal(scans.at(-1).pageUrl, "https://films.example/watch/2");

    // Pages with their own collector are left to it.
    ui.state.pageUrl = "https://www.instagram.com/someone/";
    await ui.refreshStreamStrip();
    assert.equal(strip.hidden, true);
    assert.equal(scans.filter((entry) => entry === 7).length, 2);

    ui.state.pageUrl = "https://films.example/watch/3";
    await ui.refreshStreamStrip();
    assert.equal(strip.hidden, false);
    // With only streamed videos found, the empty collection points at their cards.
    const collection = { images: ui.state.images, busy: ui.state.busy };
    const emptyText = () => get("image-list").children[0].children.map((node) => node.textContent).join(" | ");
    ui.state.images = [];
    ui.state.busy = false;
    ui.renderImages();
    assert.equal(emptyText(), "No other media found yet | The videos above are played as a stream: download them from their cards.");
    get("media-type-image-button").listeners.click();
    assert.match(emptyText(), /^No media found yet \| /, "The Images tab hides the cards, so it does not mention them");
    get("media-type-any-button").listeners.click();
    ui.clearStreamStrip();
    assert.equal(strip.hidden, true, "Leaving the tab clears what was found there");
    ui.renderImages();
    assert.match(emptyText(), /^No media found yet \| Scroll or expand/);
    Object.assign(ui.state, collection);

    delete context.AnyDownloadStreamLauncher;
    ui.state.pageUrl = previous.pageUrl;
    ui.state.sourceTabId = previous.tabId;
    get("notice-dismiss-button").listeners.click();
  }
  ui.renderImages();
  const previewOpener = get("image-list").querySelectorAll("button")
    .find(button => button.dataset.focusKey === previewButton.dataset.focusKey);
  previewOpener.focus();
  previewOpener.click();
  assert.equal(get("media-preview-dialog").open, true, "Preview opens inside the gallery");
  assert.equal(openedTabs.length, 0);
  assert.equal(get("media-preview-stage").children[0].src, first.url);
  assert.equal(get("media-preview-stage").getAttribute("aria-busy"), "true");
  assert.match(get("media-preview-stage").children[1].textContent, /Loading image preview/);
  const loadedPreview = get("media-preview-stage").children[0];
  assert.equal(loadedPreview.alt, get("media-preview-title").textContent,
    "A preview without page alt text retains its current filename as a useful accessible name");
  loadedPreview.listeners.load();
  assert.equal(get("media-preview-stage").getAttribute("aria-busy"), "false");
  assert.equal(get("media-preview-stage").children.length, 1, "Loaded previews remove their loading feedback");
  get("media-preview-dialog").listeners.keydown({ key: "ArrowRight", target: get("preview-selected-input"), preventDefault() {} });
  assert.equal(get("media-preview-stage").children[0].src, first.url, "Arrow keys on form controls must keep their native behavior");
  assert.equal(get("media-preview-position").textContent, "1 of 2");
  assert.equal(get("preview-previous-button").disabled, true);
  get("preview-next-button").focus();
  get("preview-next-button").listeners.click();
  assert.equal(get("media-preview-stage").children[0].src, second.url);
  assert.equal(get("preview-next-button").disabled, true);
  loadedPreview.listeners.load();
  assert.equal(get("media-preview-stage").getAttribute("aria-busy"), "true",
    "A delayed event from the previous image cannot clear the current preview's loading state");
  assert.equal(context.document.activeElement, get("preview-previous-button"),
    "Reaching the final preview keeps focus on an available navigation control");
  get("media-preview-stage").children[0].listeners.error();
  assert.equal(get("media-preview-error").hidden, false);
  assert.equal(get("media-preview-stage").getAttribute("aria-busy"), "false");
  assert.equal(get("media-preview-stage").children.length, 1, "A failed preview replaces loading with actionable feedback");
  get("media-preview-dialog").listeners.keydown({ key: "ArrowLeft", target: get("close-preview-button"), preventDefault() {} });
  assert.equal(get("media-preview-stage").children[0].src, first.url);
  get("preview-selected-input").checked = false;
  get("preview-selected-input").listeners.change();
  assert.equal(ui.state.selected.has(first.url), false);
  get("preview-selected-input").checked = true;
  get("preview-selected-input").listeners.change();
  assert.equal(ui.state.selected.has(first.url), true);
  get("close-preview-button").listeners.click();
  assert.equal(get("media-preview-dialog").open, false);
  assert.equal(context.document.activeElement.dataset.focusKey, previewOpener.dataset.focusKey,
    "Closing preview restores keyboard focus to its current card control");
  assert.equal(context.document.activeElement.disabled, false);
  ui.state.pageUrl = "https://photos.example/gallery";
  await ui.openImagePreview(first);
  const writesBeforePrivate = settingsMessages.length;
  ui.state.incognito = true;
  await ui.persistSettings({ filenameTemplate: "private-{name}.{ext}", destinationFolder: "private" });
  get("list-view-button").listeners.click();
  get("ask-single-input").listeners.change();
  get("backgrounds-input").listeners.change();
  assert.equal(settingsMessages.length, writesBeforePrivate, "Private settings must never reach cloud/local persistence");
  await ui.ignoreStorageArea(true).set({ privateRule: 1 });
  assert.equal(previewSession.privateRule, 1);
  assert.equal(settingsMessages.length, writesBeforePrivate, "Private ignores must stay in session storage");
  {
    // Loading ignore rules must not read the whole local area (galleries, queue, ledger).
    const local = context.browser.storage.local;
    const siteKeyBefore = ui.state.siteKey;
    const ruleKey = `ignoredImage:${encodeURIComponent("https://photos.example")}:${Core.ignoreKeyForUrl("https://photos.example/a.jpg")}`;
    const reads = [];
    context.browser.storage.local = { ...local,
      getKeys: async () => ["siteGallery:v2:https://photos.example", "siteGalleryIndex:v2", "downloadLedger:v1", ruleKey],
      get: async (keys) => { reads.push(keys); return keys === null ? { "siteGalleryIndex:v2": [], [ruleKey]: 1 } : { [ruleKey]: 1 }; } };
    ui.state.siteKey = "https://photos.example";
    ui.state.incognito = false;
    await ui.loadIgnoredKeys();
    ui.state.incognito = true;
    assert.deepEqual(reads.map((keys) => keys && Array.from(keys)), [[ruleKey]], "Only ignore-rule keys are read");
    assert.equal(ui.state.ignoredKeys.has(ruleKey.split(":").slice(-3).join(":")), true);
    context.browser.storage.local = local;
    ui.state.siteKey = siteKeyBefore;
    ui.state.ignoredKeys.clear();
  }
  ui.state.incognito = false;
  context.browser.extension = { inIncognitoContext: true };
  await ui.persistSettings({ filenameTemplate: "still-private-{name}.{ext}" });
  assert.equal(settingsMessages.length, writesBeforePrivate, "Firefox's private extension context also prevents persistence");
  context.browser.extension.inIncognitoContext = false;
  await ui.persistSettings({ filenameTemplate: Templates.DEFAULT_TEMPLATE });
  assert.equal(settingsMessages.at(-1).type, "CLOUD_LOCAL_WRITE");
  await ui.ignoreStorageArea(false).set({ normalRule: 1 });
  await ui.ignoreStorageArea(false).remove("normalRule");
  assert.equal(saved.normalRule, undefined);
  assert.equal(settingsMessages.at(-1).action, "remove", "Ignore removal must use the same background lock as sync");
  assert.deepEqual(Array.from(settingsMessages.at(-1).keys), ["normalRule"], "Single-item Restore sends the background's key-array format");
  get("filename-template-input").value = "edited-{name}.{ext}";
  ui.handleSettingsStorageChanges({ filenameTemplate: { oldValue: Templates.DEFAULT_TEMPLATE, newValue: "cloud-{name}.{ext}" } }, "local");
  assert.equal(get("filename-template-input").value, "edited-{name}.{ext}", "Incoming sync must preserve an unsaved template edit");
  get("filename-template-input").value = Templates.DEFAULT_TEMPLATE;
  ui.handleSettingsStorageChanges({ filenameTemplate: { oldValue: Templates.DEFAULT_TEMPLATE, newValue: "cloud-{name}.{ext}" } }, "local");
  assert.equal(get("filename-template-input").value, "cloud-{name}.{ext}", "Unedited settings update in open managers");
  assert.equal(openedTabs.length, 1);
  const id = new URL(openedTabs[0].url).searchParams.get("id");
  assert.equal(previewSession[`imagePreview:${id}`].url, first.url);
  assert.equal(previewSession[`imagePreview:${id}`].sourceUrl, ui.state.pageUrl);
  assert.equal(previewSession[`imagePreview:${id}`].sourceTabId, 7);
  assert.deepEqual(new Set(ui.state.selected), new Set([first.url, second.url]), "Preview must preserve download selection");

  const clip = { url: "https://photos.example/clip.mp4", width: 1920, height: 1080, mediaType: "video" };
  ui.state.images = [first, second, clip];
  ui.state.selected.clear();
  for (const image of ui.state.images) ui.state.selected.add(image.url);
  const selectedBeforeFilters = [...ui.state.selected];
  ui.updateSummary();
  assert.equal(get("selected-label").textContent, "3 selected · 1 video", "A mixed selection names its videos");
  assert.match(get("selected-label").getAttribute("aria-label"), /: 2 images and 1 video/);
  assert.equal(get("download-button").textContent, "Download 3 files");
  assert.equal(get("archive-footer-button").disabled, true, "ZIP refuses mixed image and video selections");
  assert.equal(get("archive-selection-help").hidden, false, "Image-only help explains the disabled ZIP action");
  assert.doesNotMatch(get("selection-warning").textContent, /ZIP/, "ZIP limitations stay beside the ZIP action");
  const typeLabels = { any: "All (3)", image: "Images (2)", video: "Videos (1)" };
  for (const type of ["image", "video", "any"]) {
    get(`media-type-${type}-button`).click();
    assert.equal(get("media-type-filter-select").value, type, "Visible tabs keep the filter model synchronized");
    for (const [name, label] of Object.entries(typeLabels)) {
      const button = get(`media-type-${name}-button`);
      assert.equal(button.getAttribute("aria-pressed"), String(name === type), "Exactly one media type is active");
      assert.equal(button.textContent, label);
    }
    assert.equal(ui.filteredImages().length, type === "any" ? 3 : type === "image" ? 2 : 1);
    assert.deepEqual([...ui.state.selected], selectedBeforeFilters, "Changing media tabs preserves hidden selections");
  }
  get("media-type-filter-select").value = "video";
  get("media-type-filter-select").listeners.change();
  assert.deepEqual(Array.from(ui.filteredImages(), item => item.url), [clip.url]);
  assert.deepEqual([...ui.state.selected], selectedBeforeFilters, "Media-type filters preserve hidden selections");
  get("min-width-input").value = "2500";
  get("min-width-input").listeners.change();
  assert.equal(ui.filteredImages().length, 0);
  assert.deepEqual(Array.from(ui.selectedDownloadableImages(), item => item.url), selectedBeforeFilters);
  const widthChip = get("active-filter-chips").children.find(button => button.dataset.filterKey === "minWidth");
  assert.ok(widthChip, "An active dimension filter has a removable visible chip");
  widthChip.click();
  assert.equal(ui.state.smartFilters.minWidth, 0);
  assert.equal(get("media-type-filter-select").value, "video", "Removing a chip preserves other active filters");
  assert.deepEqual(Array.from(ui.filteredImages(), item => item.url), [clip.url]);
  assert.deepEqual([...ui.state.selected], selectedBeforeFilters, "Removing a chip never silently changes selection");
  assert.equal(get("active-filter-chips").children.some(button => button.dataset.filterKey === "minWidth"), false);
  get("min-width-input").value = "2500";
  get("min-width-input").listeners.change();
  get("selected-label").listeners.click();
  assert.equal(ui.state.showSelected, true);
  assert.equal(get("selected-label").attributes["aria-pressed"], "true");
  assert.equal(ui.filteredImages().length, 3, "Review selected must reveal every selected file despite the filters");
  get("back-to-collection-button").listeners.click();
  assert.equal(ui.state.showSelected, false);
  assert.equal(ui.filteredImages().length, 0, "Returning to the collection preserves its filters");
  ui.resetMediaFilters();

  first.instagramCollections = [{ type: "post", id: "post-one" }];
  second.instagramCollections = [{ type: "story", id: "story-two" }];
  get("instagram-collection-filter-select").value = "story";
  get("instagram-collection-filter-select").listeners.change();
  assert.deepEqual(Array.from(ui.filteredImages(), item => item.url), [second.url]);
  assert.deepEqual([...ui.state.selected], selectedBeforeFilters, "Instagram collection filters preserve selections");
  ui.resetMediaFilters();

  // Each selected tile shows the {index} its file will be saved with.
  const originalKinds = first.kinds;
  first.kinds = ["Instagram post 2/4 image"];
  ui.markFilenamePreviewsDirty();
  ui.renderImages();
  const descendants = node => node.children.flatMap(child => [child, ...descendants(child)]);
  const tiles = () => descendants(get("image-list")).filter(row => /^image-row\b/.test(row.className || ""));
  const tilePart = (row, className) => row.children[1].children.find(child => child.className === className);
  const tileNumbers = () => tiles().map(row => tilePart(row, "selection-number").textContent);
  assert.deepEqual(tileNumbers(), ["1", "2", "3"], "Selection marks follow the saved filename order");
  tiles()[1].children[0].click();
  assert.deepEqual(tileNumbers(), ["1", "", "2"], "Deselecting a file renumbers the files after it");
  tiles()[1].children[0].click();
  assert.deepEqual(tileNumbers(), ["1", "2", "3"]);
  const firstFacts = tilePart(tiles()[0], "thumbnail-facts").children;
  assert.equal(firstFacts.find(fact => fact.className === "thumbnail-fact slides").textContent, "2/4",
    "Carousel slides show their position in the post");
  assert.equal(firstFacts.find(fact => fact.className === "thumbnail-fact size").textContent, "1,000 × 600");
  const videoChip = () => tilePart(tiles()[2], "thumbnail-facts").children.find(fact => fact.className === "thumbnail-fact play");
  assert.equal(videoChip().textContent, "Video", "A video of unknown length is still marked as a video");
  clip.duration = 83;
  ui.renderImages();
  assert.equal(videoChip().textContent, "1:23", "A known length replaces the video label");
  delete clip.duration;
  ui.renderImages();
  first.kinds = originalKinds;
  ui.state.selected.clear();
  for (const url of selectedBeforeFilters) ui.state.selected.add(url);
  first.downloadStatus = "downloaded";
  first.downloadFingerprint = "completed-first";
  ui.state.explicitRedownloads.add(first.downloadFingerprint);
  get("downloaded-button").listeners.click();
  assert.equal(ui.filteredImages().some(item => item.url === first.url), false);
  assert.equal(ui.state.selected.has(first.url), true, "Hide downloaded must preserve deliberate redownload selections");
  assert.equal(ui.state.explicitRedownloads.has(first.downloadFingerprint), true);
  ui.resetMediaFilters();
  delete first.downloadStatus;
  delete first.downloadFingerprint;
  ui.state.explicitRedownloads.clear();

  ui.state.pageUrl = "https://photos.example/scope-gallery";
  first.pageUrl = `${ui.state.pageUrl}#photo-1`;
  second.pageUrl = "https://photos.example/older-gallery";
  clip.pageUrl = ui.state.pageUrl;
  assert.deepEqual(Array.from(ui.filteredImages(), item => item.url), [first.url, second.url, clip.url],
    "One collection retains media from this website's previous pages");
  assert.deepEqual([...ui.state.selected], selectedBeforeFilters);
  get("sort-select").value = "name";
  get("sort-select").listeners.change();
  assert.deepEqual(Array.from(ui.filteredImages(), item => item.url), [clip.url, second.url, first.url]);
  get("sort-select").value = "resolution";
  get("sort-select").listeners.change();
  assert.equal(ui.filteredImages()[0].url, clip.url);
  assert.deepEqual(Array.from(ui.state.images, item => item.url), [first.url, second.url, clip.url],
    "Sorting the view must not change page discovery order");

  ui.state.sort = "page";
  ui.state.images = Array.from({ length: 701 }, (_, index) => ({ ...first, url: `https://photos.example/${index}.jpg` }));
  ui.state.selected.clear();
  ui.state.galleryPage = 0;
  ui.renderImages();
  const rows = () => get("image-list").children.flatMap(node => node.tagName === "ARTICLE" ? [node] : node.children.filter(child => child.tagName === "ARTICLE"));
  assert.equal(rows().length, 350);
  const focusedSelection = rows()[0].children[0];
  focusedSelection.focus();
  const firstThumbnail = rows()[0].anydownloadThumbnail;
  const thumbnailWrites = firstThumbnail.srcWrites;
  ui.renderImages();
  assert.equal(rows()[0].children[0], focusedSelection, "Gallery updates reuse unchanged cards");
  assert.equal(rows()[0].anydownloadThumbnail.srcWrites, thumbnailWrites, "Reused cards keep their loaded thumbnail");
  assert.equal(context.document.activeElement, rows()[0].children[0],
    "Gallery updates preserve keyboard focus on the equivalent media control");
  const detachedPreviewOpener = rows()[0].children.at(-1).children[0];
  detachedPreviewOpener.click();
  ui.renderImages();
  get("close-preview-button").click();
  assert.equal(context.document.activeElement, rows()[0].children.at(-1).children[0],
    "Closing a preview after a live gallery render focuses its replacement card button");
  rows()[0].children[0].focus();
  get("filter-input").value = "no matching media";
  ui.renderImages();
  assert.equal(get("selected-label").disabled, true);
  assert.equal(context.document.activeElement, get("filter-input"),
    "When a focused card disappears, an empty selection cannot receive focus");
  get("filter-input").value = "";
  ui.renderImages();
  assert.equal(get("gallery-pagination").hidden, false);
  assert.equal(get("previous-page-button").disabled, true);
  get("next-page-button").listeners.click();
  assert.equal(ui.state.galleryPage, 1);
  assert.equal(rows().length, 350);
  get("next-page-button").listeners.click();
  assert.equal(ui.state.galleryPage, 2);
  assert.equal(rows().length, 1, "The final page makes items beyond the rendering limit browsable");
  rows()[0].children[0].checked = true;
  rows()[0].children[0].listeners.change();
  assert.equal(ui.state.selected.has(ui.state.images[700].url), true);
  assert.equal(get("next-page-button").disabled, true);
  get("previous-page-button").listeners.click();
  assert.equal(ui.state.selected.size, 1, "Paging preserves selection");
  get("min-width-input").value = "1200";
  get("min-width-input").listeners.change();
  assert.equal(ui.state.galleryPage, 0, "Changing filters resets pagination");

  ui.resetMediaFilters();
  ui.state.images = Array.from({ length: 5000 }, (_, index) => ({
    url: `https://photos.example/performance-${index}.jpg`, filename: "photo.jpg", width: 1000, height: 600
  }));
  ui.state.selected.clear();
  get("filename-template-input").value = "{width}x{height}-{index}-{filename}";
  ui.markFilenamePreviewsDirty();
  templateCalls.preview = 0;
  templateCalls.render = 0;
  ui.renderImages();
  assert.equal(templateCalls.preview, 350, "A 5,000-item gallery only formats the first page's 350 unselected previews");
  assert.equal(templateCalls.render, 0);
  assert.equal(ui.state.filenamePreviewByUrl.size, 350, "Off-page filename previews remain deferred");
  get("next-page-button").listeners.click();
  assert.equal(templateCalls.preview, 700, "Paging computes only newly visible names");
  const measured = ui.state.images[350];
  templateCalls.preview = 0;
  ui.applyDimensionResult(measured.url, { width: 1920, height: 1080 });
  assert.equal(templateCalls.preview, 351, "Dimension-dependent previews refresh visible rows and the example only");
  assert.equal(rows()[0].children[2].children[0].children[0].textContent, "1920x1080-0001-photo.jpg");

  get("filename-template-input").value = Templates.DEFAULT_TEMPLATE;
  ui.renderImages();
  templateCalls.preview = 0;
  templateCalls.render = 0;
  ui.applyDimensionResult(measured.url, { width: 2560, height: 1440 });
  assert.deepEqual(templateCalls, { preview: 0, render: 0 }, "Measuring dimensions does not rebuild names for templates without dimension tokens");

  ui.state.selected.add(ui.state.images[4000].url);
  ui.state.selected.add(ui.state.images[350].url);
  get("filename-template-input").value = "{filename}";
  ui.renderImages();
  assert.equal(ui.state.filenamePreviewByUrl.get(ui.state.images[350].url), "photo.jpg");
  assert.equal(ui.friendlyFilename(ui.state.images[4000]), "photo-2.jpg",
    "Selected off-page names retain full discovery order and collision handling");
  get("filename-template-input").value = "{width}-{filename}";
  ui.renderImages();
  ui.applyDimensionResult(measured.url, { width: 1000, height: 600 });
  assert.equal(ui.state.filenamePreviewByUrl.get(measured.url), "1000-photo.jpg");
  assert.equal(ui.friendlyFilename(ui.state.images[4000]), "1000-photo-2.jpg",
    "Changing a selected item's dimensions also updates off-page filename collisions");

  // With many items selected, a redraw makes the names of the rows it
  // shows, in selection order, and not the names of every selected item.
  ui.state.images.slice(0, 800).forEach((image) => ui.state.selected.add(image.url));
  get("filename-template-input").value = "{filename}";
  templateCalls.render = 0;
  ui.renderImages();
  assert.equal(ui.state.galleryPage, 1);
  assert.equal(templateCalls.render, 700, "The second page's rows are named, after the first page's");
  assert.equal(ui.friendlyFilename(ui.state.images[799]), "photo-800.jpg", "A later name still follows every earlier one");
  assert.equal(templateCalls.render, 800);
  assert.equal(ui.friendlyFilename(ui.state.images[1]), "photo-2.jpg");
  ui.state.selected.clear();
  ui.state.selected.add(ui.state.images[4000].url);
  ui.state.selected.add(ui.state.images[350].url);
  const unchangedPage = get("image-list").children[0];
  await ui.refreshDownloadStatuses();
  assert.equal(get("image-list").children[0], unchangedPage,
    "Unchanged download status does not recreate cards, observers, or thumbnail requests");
  const statusSender = context.browser.runtime.sendMessage;
  context.browser.runtime.sendMessage = async message => message.type === "GET_MEDIA_DOWNLOAD_STATUS"
    ? { ok: true, statuses: message.fingerprints.map(fingerprint => ({
      status: fingerprint === context.AnyDownloadLedger.mediaFingerprint({ url: measured.url, identityKey: "" }) ? "queued" : "new"
    })) }
    : statusSender(message);
  // Media answered as new is asked about again only by a full lookup.
  await ui.refreshDownloadStatuses();
  assert.equal(unchangedPage.anydownloadParts.statusBadge.textContent, "New");
  await ui.refreshDownloadStatuses({ all: true });
  assert.equal(get("image-list").children[0], unchangedPage, "Changed status updates the card in place");
  assert.equal(unchangedPage.anydownloadParts.statusBadge.textContent, "Queued", "Changed status still refreshes visible cards");
  assert.match(unchangedPage.anydownloadParts.statusBadge.className, /\bqueued\b/);
  assert.equal(ui.state.selected.has(measured.url), false, "Queued media are removed from selection during status refresh");
  assert.equal(rows()[0].children[0].disabled, true);
  context.browser.runtime.sendMessage = statusSender;

  ui.resetMediaFilters();
  ui.state.images = [first, second];
  ui.state.selected.clear();
  ui.state.selected.add(first.url);
  ui.state.selected.add(second.url);
  get("folder-input").value = "Website media";
  get("filename-template-input").value = Templates.DEFAULT_TEMPLATE;
  get("media-type-filter-select").value = "video";
  get("media-type-filter-select").listeners.change();
  get("download-options-panel").showPopover();
  await get("archive-footer-button").listeners.click();
  assert.equal(get("download-options-panel").open, false, "Starting a ZIP closes its action menu");
  const archive = Object.entries(previewSession).find(([key]) => key.startsWith("archiveJobRequest:"))?.[1];
  assert.ok(archive, "Filtered selections must still create an archive");
  assert.deepEqual(Array.from(archive.items, item => item.url), [first.url, second.url]);
  // Firefox closes the toolbar popup while it asks for access, so the archive
  // is handed to the background before the prompt and taken back after it.
  {
    const [hold, request, claim] = followUps.splice(0);
    assert.deepEqual([hold.action, request.action, claim.action], ["hold", "request", "claim"]);
    assert.equal(claim.id, hold.id);
    assert.deepEqual(Array.from(hold.origins), Array.from(request.details.origins));
    assert.equal(hold.task.kind, "archive");
    assert.equal(hold.task.folder, "Website media");
    assert.deepEqual(Array.from(hold.task.items, item => item.url), [first.url, second.url]);
    // The background already opened Archive Progress: the page opens no second one.
    for (const key of Object.keys(previewSession)) delete previewSession[key];
    followUpStarted = true;
    await get("archive-footer-button").listeners.click();
    followUpStarted = false;
    assert.equal(Object.keys(previewSession).some(key => key.startsWith("archiveJobRequest:")), false);
    assert.match(get("notice-text").textContent, /^Opened Archive Progress for 2 selected images/);
    followUps.length = 0;
    // A private window keeps its archive to itself.
    ui.state.incognito = true;
    await get("archive-footer-button").listeners.click();
    ui.state.incognito = false;
    assert.deepEqual(followUps.map(entry => entry.action), ["request"]);
    assert.equal(Object.values(previewSession).find(value => value && value.items)?.incognito, true);
    for (const key of Object.keys(previewSession)) delete previewSession[key];
    followUps.length = 0;
  }
  await ui.requestDownloads(ui.selectedDownloadableImages());
  assert.deepEqual(Array.from(downloadMessages.at(-1).items, item => item.url), [first.url, second.url],
    "Downloads must enqueue selected files hidden by any view filter");

  const originalSendMessage = context.browser.runtime.sendMessage;
  const previousPageUrl = ui.state.pageUrl;
  const statusRequests = [];
  let rejectLaterBatch = false;
  let requestedBatches = 0;
  context.browser.runtime.sendMessage = async message => {
    if (message.type === "GET_MEDIA_DOWNLOAD_STATUS") {
      statusRequests.push(message);
      assert.ok(message.fingerprints.length <= 5000, "A status lookup names at most a collection's worth of media");
    }
    if (message.type === "DOWNLOAD_BATCH") {
      requestedBatches += 1;
      assert.ok(message.items.length <= Core.MAX_BATCH_SIZE);
      if (rejectLaterBatch && requestedBatches > 1) return { ok: false, error: "Queue capacity reached." };
    }
    return originalSendMessage(message);
  };
  const largeSelection = Array.from({ length: 2738 }, (_, index) => ({ ...first,
    url: `https://cdn.fapello.com/large-${index}.jpg`, pageUrl: "https://ru.fapello.com/olyashaa/",
    downloadStatus: "new", downloadFingerprint: "", filename: "photo.jpg"
  }));
  ui.resetMediaFilters();
  ui.state.pageUrl = "https://ru.fapello.com/olyashaa/";
  ui.state.images = largeSelection;
  ui.state.selected.clear();
  for (const image of largeSelection) ui.state.selected.add(image.url);
  get("filename-template-input").value = "{index}-{filename}";
  const beforeLargeDownload = downloadMessages.length;
  await ui.requestDownloads(largeSelection);
  const largeBatches = downloadMessages.slice(beforeLargeDownload);
  assert.deepEqual(largeBatches.map(message => message.items.length), [1500, 1238]);
  assert.equal(new Set(largeBatches.flatMap(message => Array.from(message.items, item => item.filename))).size, 2738,
    "Filename indices and duplicate resolution continue across batch boundaries");
  assert.equal(ui.state.selected.size, 0);
  assert.deepEqual(statusRequests.map(message => message.fingerprints.length), [2738]);
  assert.match(get("notice-text").textContent, /Added 2,738 downloads/);

  requestedBatches = 0;
  rejectLaterBatch = true;
  for (const image of largeSelection) image.downloadStatus = "new";
  ui.state.selected.clear();
  for (const image of largeSelection) ui.state.selected.add(image.url);
  await ui.requestDownloads(largeSelection);
  assert.deepEqual(Array.from(ui.state.selected), largeSelection.slice(1500).map(item => item.url),
    "A later batch failure keeps only unaccepted items selected for retry");
  assert.match(get("notice-text").textContent, /Added 1,500 of 2,738 downloads/);
  context.browser.runtime.sendMessage = originalSendMessage;

  // Instagram profile: stories and highlights fold into reusable chips.
  const storyItem = index => ({ url: `https://cdn.example/story-${index}.jpg`, width: 1080, height: 1920,
    kinds: ["image"], instagramCollections: [{ type: "story", id: "active" }] });
  const highlightItem = index => ({ url: `https://cdn.example/highlight-${index}.jpg`, width: 1080, height: 1920,
    kinds: ["image"], instagramCollections: [{ type: "highlight", id: `h${index}`, title: `Trip ${index}` }] });
  ui.state.pageUrl = "https://www.instagram.com/example_user/";
  ui.state.images = [storyItem(1), storyItem(2), ...Array.from({ length: 5 }, (_, index) => highlightItem(index)),
    { url: "https://cdn.example/post.jpg", width: 1080, height: 1350, kinds: ["image"] }];
  ui.state.selected.clear();
  ui.renderImages();
  const igList = get("image-list");
  const igStrip = igList.children[1];
  assert.equal(igStrip.className, "ig-strip");
  const igGroups = () => igStrip.children.map(wrapper => ({
    wrapper, select: wrapper.children[0].children[0], expand: wrapper.children[0].children[1], tiles: wrapper.children[1]
  }));
  assert.equal(igGroups().length, 6);
  assert.deepEqual(igGroups().map(group => group.tiles.hidden), [false, true, true, true, true, true],
    "With many highlights only the active story starts open");
  assert.deepEqual(igGroups().map(group => group.tiles.children.length), [2, 0, 0, 0, 0, 0],
    "Closed highlights do not build their cards");
  const igWrappers = igGroups().map(group => group.wrapper);
  const storyTiles = [...igGroups()[0].tiles.children];
  ui.state.selected.add(ui.state.images[0].url);
  ui.renderImages();
  assert.equal(igList.children[1], igStrip, "A re-render keeps the story and highlights block in place");
  assert.deepEqual(igGroups().map(group => group.wrapper), igWrappers);
  assert.deepEqual(igGroups()[0].tiles.children, storyTiles, "Open groups keep their cards across renders");
  assert.equal(igGroups()[0].select.getAttribute("aria-pressed"), "mixed");
  igGroups()[1].expand.listeners.click();
  assert.equal(igGroups()[1].tiles.hidden, false);
  assert.equal(igGroups()[1].expand.getAttribute("aria-expanded"), "true");
  assert.equal(igGroups()[1].tiles.children.length, 1);
  igGroups()[1].select.listeners.click();
  assert.ok(ui.state.selected.has("https://cdn.example/highlight-0.jpg"), "The chip tick selects the whole highlight");
  assert.equal(igGroups()[1].select.getAttribute("aria-pressed"), "true");
  const igToggleAll = igList.children[0].children[2];
  assert.equal(igToggleAll.textContent, "Show all");
  igToggleAll.listeners.click();
  assert.ok(igGroups().every(group => !group.tiles.hidden));
  assert.equal(igToggleAll.textContent, "Hide all");
  igToggleAll.listeners.click();
  assert.ok(igGroups().every(group => group.tiles.hidden));
  assert.equal(igList.children[2].children[0].textContent, "Posts and reels");
  ui.state.selected.clear();
  ui.state.pageUrl = previousPageUrl;
  ui.state.images = [first, second];
  ui.state.selected.clear();
  get("filename-template-input").value = Templates.DEFAULT_TEMPLATE;
  ui.openGalleryPreview(first);
  get("preview-download-button").listeners.click();
  await new Promise(setImmediate);
  assert.equal(get("media-preview-dialog").open, false);
  assert.deepEqual(Array.from(downloadMessages.at(-1).items, item => item.url), [first.url],
    "The preview Download action queues its current media file");

  ui.state.images = [clip];
  ui.openGalleryPreview(clip);
  const playing = get("media-preview-stage").children[0];
  assert.equal(playing.tagName, "VIDEO");
  assert.equal(playing.controls, true);
  playing.listeners.loadedmetadata();
  assert.equal(get("media-preview-stage").getAttribute("aria-busy"), "false",
    "Metadata-only video previews become ready without requiring playback");
  get("close-preview-button").listeners.click();
  assert.equal(playing.paused, true, "Closing an inline video must stop playback");
  assert.equal(playing.src, "");
  assert.equal(playing.reloaded, true, "Closing video must release its media connection");

  const telegramClip = { ...clip, url: "https://web.telegram.org/k/?anydownload_telegram=1&peer=-123&mid=2&id=777&kind=video",
    pageUrl: "https://web.telegram.org/k/#-123", filename: "holiday.mp4", mimeType: "video/mp4", sourceProvider: "telegram" };
  ui.state.images = [telegramClip];
  ui.openGalleryPreview(telegramClip);
  const telegramPlayer = get("media-preview-stage").children[0];
  assert.equal(telegramPlayer.tagName, "VIDEO", "Telegram files must use a playable video element");
  assert.equal(telegramPlayer.controls, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(telegramPlayer.src, "blob:extension-preview");
  assert.equal(telegramTransfers[0].task.source, telegramClip.pageUrl);
  get("close-preview-button").listeners.click();
  assert.equal(telegramPlayer.paused, true);
  assert.equal(telegramTransfers[0].signal.aborted, true);
  assert.deepEqual(revokedPreviews, ["blob:extension-preview"], "Closing Telegram preview must release transferred bytes");

  ui.resetMediaFilters();
  const signed = [
    { ...first, url: "https://photos.example/signed.jpg?token=old" },
    { ...second, identityKey: "carousel:item-2", url: "https://photos.example/old-path.jpg" }
  ];
  ui.state.images = signed;
  ui.state.selected.clear();
  ui.openGalleryPreview(signed[0]);
  const refreshed = [
    { ...signed[0], url: "https://photos.example/signed.jpg?token=new" },
    { ...signed[1], url: "https://photos.example/new-path.jpg" }
  ];
  ui.state.images = refreshed;
  ui.updateSummary();
  get("preview-selected-input").checked = true;
  get("preview-selected-input").listeners.change();
  assert.deepEqual([...ui.state.selected], [refreshed[0].url], "Preview selection follows a refreshed signed URL");
  await get("preview-tab-button").listeners.click();
  const refreshedPreviewId = new URL(openedTabs.at(-1).url).searchParams.get("id");
  assert.equal(previewSession[`imagePreview:${refreshedPreviewId}`].url, refreshed[0].url,
    "Opening the preview in a tab uses the current media URL");
  get("preview-next-button").listeners.click();
  assert.equal(get("media-preview-dialog").open, true);
  assert.equal(get("media-preview-stage").children[0].src, refreshed[1].url,
    "Next finds the refreshed adapter record by stable identity");
  get("preview-download-button").listeners.click();
  await new Promise(setImmediate);
  assert.deepEqual(Array.from(downloadMessages.at(-1).items, item => item.url), [refreshed[1].url],
    "Preview download uses the latest record after live URL rotation");

  const openRowActions = image => {
    const menuRow = ui.makeImageRow(image);
    const more = menuRow.children.at(-1).children.find(button => /row-more-button/.test(button.className));
    assert.ok(more, "Every card has a per-file actions button");
    more.click();
    assert.equal(get("media-actions-panel").open, true);
    return more;
  };
  ui.state.images = [first];
  const escapeMenuOpener = openRowActions(first);
  let preventedMenuEscape = false;
  get("media-actions-panel").listeners.keydown({ key: "Escape", preventDefault() { preventedMenuEscape = true; } });
  assert.equal(preventedMenuEscape, true);
  assert.equal(get("media-actions-panel").open, false);
  assert.equal(escapeMenuOpener.getAttribute("aria-expanded"), "false");
  assert.equal(context.document.activeElement, escapeMenuOpener,
    "Escape from a script-opened media menu restores focus to its card button");
  ui.state.images = signed;
  ui.state.selected.clear();
  const menuPreviewOpener = openRowActions(signed[0]);
  ui.state.images = refreshed;
  ui.updateSummary();
  get("media-action-preview-button").listeners.click();
  assert.equal(get("media-preview-stage").children[0].src, refreshed[0].url,
    "Per-file preview resolves the latest signed URL instead of its stale card object");
  assert.equal(get("media-actions-panel").open, false, "Opening preview closes its action menu");
  get("close-preview-button").listeners.click();
  assert.equal(context.document.activeElement, menuPreviewOpener,
    "Closing a menu-opened preview returns focus to the visible card action button");
  assert.equal(ui.state.selected.size, 0, "Opening a per-file menu or preview never selects its card");

  ui.state.images = signed;
  openRowActions(signed[1]);
  ui.state.images = refreshed;
  ui.updateSummary();
  await get("media-action-download-button").listeners.click();
  await new Promise(setImmediate);
  assert.deepEqual(Array.from(downloadMessages.at(-1).items, item => item.url), [refreshed[1].url],
    "Per-file download follows stable adapter identity after live URL rotation");

  ui.state.images = [second];
  openRowActions(second);
  ui.state.images = [{ ...second, downloadStatus: "queued" }];
  ui.updateSummary();
  assert.equal(get("media-action-download-button").disabled, true,
    "A live queue update disables an already open per-file download action");
  get("media-actions-panel").hidePopover();

  ui.state.images = [first];
  first.downloadStatus = "downloaded";
  first.downloadFingerprint = "per-file-redownload";
  openRowActions(first);
  assert.match(get("media-action-download-button").textContent, /again/i);
  await get("media-action-download-button").listeners.click();
  await new Promise(setImmediate);
  assert.deepEqual(Array.from(downloadMessages.at(-1).items, item => item.url), [first.url],
    "The per-file menu explicitly allows downloading a completed file again");
  delete first.downloadStatus;
  delete first.downloadFingerprint;
  ui.state.explicitRedownloads.clear();

  ui.state.images = [second];
  ui.state.ignoredKeys.add(Core.ignoreKeyForUrl(second.url));
  openRowActions(second);
  assert.match(get("media-action-ignore-button").textContent, /^Restore\b/);
  await get("media-action-ignore-button").listeners.click();
  await new Promise(setImmediate);
  assert.equal(ui.state.ignoredKeys.has(Core.ignoreKeyForUrl(second.url)), false,
    "The same per-file menu restores ignored media");

  ui.state.images = [first];
  openRowActions(first);
  const requestsBeforeRemoval = downloadMessages.length;
  ui.state.images = [];
  ui.updateSummary();
  assert.equal(get("media-actions-panel").open, false, "Removing the current media closes its action menu");
  await get("media-action-download-button").listeners.click();
  await new Promise(setImmediate);
  assert.equal(downloadMessages.length, requestsBeforeRemoval, "A stale per-file action never downloads a removed record");
  ui.state.images = [first];
  openRowActions(first);
  ui.state.images = [];
  await get("media-action-download-button").listeners.click();
  await new Promise(setImmediate);
  assert.equal(downloadMessages.length, requestsBeforeRemoval,
    "Action handlers also reject removed records before the next gallery render");

  ui.state.images = [first];
  openRowActions(first);
  ui.setIncognitoContext(true);
  assert.equal(get("media-actions-panel").open, false, "A privacy-context switch closes per-file actions");
  await get("media-action-download-button").listeners.click();
  await new Promise(setImmediate);
  assert.equal(downloadMessages.length, requestsBeforeRemoval,
    "A closed action cannot download a normal-context record after entering private browsing");
  ui.setIncognitoContext(false);

  const menuSource = { sourceTabId: ui.state.sourceTabId, sourceWindowId: ui.state.sourceWindowId,
    pageUrl: ui.state.pageUrl, pageTitle: ui.state.pageTitle };
  ui.state.images = [first];
  openRowActions(first);
  ui.beginSidebarTransition(8, { id: 8, windowId: 1, url: "https://other.example/", title: "Another page", incognito: false });
  assert.equal(get("media-actions-panel").open, false, "Following another tab closes the old media actions");
  ui.state.images = [first];
  await get("media-action-download-button").listeners.click();
  await new Promise(setImmediate);
  assert.equal(downloadMessages.length, requestsBeforeRemoval,
    "A stale action cannot target the same media identity in a different source-page generation");
  Object.assign(ui.state, menuSource);

  ui.state.images = [clip];
  ui.openGalleryPreview(clip);
  const clearedVideo = get("media-preview-stage").children[0];
  ui.state.images = [];
  ui.renderImages();
  assert.equal(get("media-preview-dialog").open, false, "An external collection clear closes a preview whose record disappeared");
  assert.equal(clearedVideo.paused, true);
  assert.equal(clearedVideo.src, "", "Clearing the collection releases active video playback");

  ui.state.images = [first, clip];
  ui.state.incognito = false;
  first.downloadStatus = "downloaded";
  first.downloadFingerprint = "previous-local-download";
  ui.state.explicitRedownloads.add(first.downloadFingerprint);
  ui.state.selected.add(first.url);
  ui.state.selected.add(clip.url);
  get("filename-template-input").value = "{filename}";
  ui.updateSummary();
  assert.equal(get("upload-button").disabled, false, "Selected images and direct videos are eligible for Immich upload");
  const downloadsBeforeUpload = downloadMessages.length;
  const tabsBeforeUpload = openedTabs.length;
  await get("upload-button").listeners.click();
  assert.equal(get("upload-destination-dialog").open, true, "Upload selected opens an in-widget destination picker");
  assert.equal(ui.state.workspace, "media", "Choosing an album keeps Media selected");
  assert.equal(get("upload-album-select").value, "", "The Immich library is available without loading albums");
  assert.equal(get("upload-album-select").children.some(option => option.value === integrationAlbum), true,
    "Opening Upload selected automatically refreshes writable Immich albums");
  // Cancel while Firefox still asks for the access: a later yes starts nothing.
  {
    const { request } = context.browser.permissions;
    let allow;
    context.browser.permissions.request = () => new Promise(resolve => { allow = resolve; });
    const confirming = get("confirm-upload-destination-button").listeners.click();
    get("cancel-upload-destination-button").listeners.click();
    allow(true);
    await confirming;
    context.browser.permissions.request = request;
    assert.equal(ui.state.workspace, "media", "A cancelled upload does not start");
    assert.equal(Object.keys(previewSession).some(key => key.startsWith("uploadJobRequest:")), false);
    await get("upload-button").listeners.click();
    assert.equal(get("upload-destination-dialog").open, true);
    assert.equal(get("confirm-upload-destination-button").disabled, false, "The next upload can be started as usual");
  }
  get("upload-album-select").value = integrationAlbum;
  await get("confirm-upload-destination-button").listeners.click();
  assert.equal(ui.state.workspace, "upload", "Confirming the album opens upload progress inside the widget");
  assert.equal(get("media-button").getAttribute("aria-current"), "page", "Upload progress keeps the Media tab selected");
  const uploadUrl = new URL(workspaceFrame.src);
  assert.equal(uploadUrl.pathname, "/upload/upload.html");
  assert.equal(uploadUrl.searchParams.get("embedded"), "1");
  const uploadId = uploadUrl.searchParams.get("request");
  assert.equal(previewSession[`uploadJobRequest:${uploadId}`].items[0].url, first.url);
  assert.equal(previewSession[`uploadJobRequest:${uploadId}`].items.find(item => item.mediaType === "video").url, clip.url);
  assert.equal(previewSession[`uploadJobRequest:${uploadId}`].connectionId, integrationConnection.id);
  assert.equal(previewSession[`uploadJobRequest:${uploadId}`].albumId, integrationAlbum);
  assert.equal(previewSession[`uploadJobRequest:${uploadId}`].autoStart, true);
  assert.equal(openedTabs.length, tabsBeforeUpload, "Upload selected does not open a browser tab");
  assert.equal(downloadMessages.length, downloadsBeforeUpload, "Upload does not enqueue a local download");
  assert.equal(first.downloadStatus, "downloaded", "Upload does not overwrite local completion state");
  const uploadSrcBeforePrivateUpload = workspaceFrame.src;
  ui.state.incognito = true;
  ui.updateSummary();
  assert.equal(get("upload-button").hidden, true);
  await get("upload-button").listeners.click();
  assert.equal(workspaceFrame.src, uploadSrcBeforePrivateUpload);
  ui.state.incognito = false;

  // --- Photos only is how the manager lists images: always on, without a chip of its own.
  {
    const before = {
      images: ui.state.images, selected: [...ui.state.selected], filters: ui.state.smartFilters,
      query: get("filter-input").value, pageUrl: ui.state.pageUrl, tracker: ui.state.tracker,
      backgrounds: get("backgrounds-input").checked
    };
    const item = (url, width, height, extra) => ({ url, width, height, kinds: ["Image"], mediaType: "image", ...extra });
    const lake = item("https://site.example/gallery/lake.jpg", 1600, 1000);
    const logo = item("https://site.example/assets/logo.png", 400, 300);
    const pixel = item("https://site.example/p.gif", 1, 1);
    const unmeasured = item("https://site.example/gallery/unmeasured.jpg", 0, 0);
    const handPicked = item("https://site.example/gallery/hand-picked.jpg", 0, 0);
    const movie = item("https://site.example/clip.mp4", 0, 0, { mediaType: "video", kinds: ["Video"] });
    const shown = () => Array.from(ui.filteredImages(), image => image.url);
    const photosChip = () => get("active-filter-chips").children.find(button => button.dataset.filterKey === "photosOnly");
    ui.state.showSelected = false;
    ui.state.showIgnored = false;
    ui.state.hideDownloaded = false;
    get("filter-input").value = "";
    ui.state.images = [lake, logo, pixel, unmeasured, handPicked, movie];
    ui.state.selected.clear();
    ui.applySmartFiltersToControls({ ...Filters.DEFAULT_FILTERS, photosOnly: true });
    ui.renderImages();
    assert.deepEqual(shown(), [lake.url, unmeasured.url, handPicked.url, movie.url],
      "Photos only hides likely icons and pixels, keeps unmeasured images, and never hides videos");
    assert.equal(photosChip(), undefined, "The manager's own way of listing images is not shown as a filter the user set");
    assert.equal(get("active-filter-chips").hidden, true);
    assert.equal(get("smart-filters-button").textContent, "Filters", "…and is not counted as one");
    assert.equal(get("summary-label").textContent, "4 of 6 available shown · icons and logos hidden: 2",
      "The summary says how much is hidden");
    assert.equal(get("select-all-button").textContent, "Select matches only");

    get("media-type-video-button").click();
    assert.deepEqual(shown(), [movie.url], "The Videos tab lists videos while Photos only is on");
    get("media-type-any-button").click();
    assert.equal(photosChip(), undefined);

    // When nothing is hidden the view is simply the collection.
    ui.state.images = [lake, movie];
    ui.renderImages();
    assert.equal(get("summary-label").textContent, "2 media items");
    assert.equal(get("select-all-button").textContent, "Select all");
    ui.state.images = [lake, logo, pixel, unmeasured, handPicked, movie];
    ui.renderImages();

    // A file whose size was unknown is selected like any other. When its
    // real size shows it is an icon, an automatic selection is dropped and a
    // selection made by hand is kept and reported as hidden.
    ui.state.selected.add(unmeasured.url);
    assert.equal(ui.selectImage(handPicked, true), true);
    ui.applyDimensionResult(unmeasured.url, { width: 48, height: 48 });
    ui.applyDimensionResult(handPicked.url, { width: 48, height: 48 });
    ui.renderImages();
    assert.equal(ui.state.selected.has(unmeasured.url), false, "A measured icon must not stay selected automatically");
    assert.equal(ui.state.selected.has(handPicked.url), true, "A hand-made selection survives the measurement");
    assert.deepEqual(shown(), [lake.url, movie.url]);
    assert.equal(get("summary-label").textContent, "2 of 6 available shown · icons and logos hidden: 4");
    assert.equal(get("selected-label").textContent, "1 selected · 1 hidden");
    ui.selectImage(handPicked, false);
    ui.state.selected.add(handPicked.url);
    ui.applyDimensionResult(lake.url, { width: 1600, height: 1000 });
    assert.equal(ui.state.selected.has(handPicked.url), true, "Only a measurement that hides a file deselects it");

    // Media was found but Photos only hides all of it: say so, with the count and a way to show it.
    ui.state.images = [logo, pixel];
    ui.state.selected.clear();
    ui.applySmartFiltersToControls({ ...Filters.DEFAULT_FILTERS, photosOnly: true });
    ui.renderImages();
    let emptyState = get("image-list").children[0];
    assert.equal(emptyState.children[0].textContent, "2 images are hidden");
    assert.match(emptyState.children[1].textContent, /^They look like icons, logos, or other small graphics\. Show them/);
    assert.deepEqual(emptyState.children.slice(2).map(child => child.textContent), ["Show 2 hidden images"],
      "With no other filter, Clear filters would only repeat the same action");
    assert.equal(ui.state.selected.size, 0, "Hidden icons are never selected for download");
    // An automatic update draws the list again; it must not take the button away.
    emptyState.children[2].focus();
    ui.renderImages();
    assert.equal(get("image-list").children[0], emptyState, "An empty list with the same text stays the same");
    assert.equal(context.document.activeElement, emptyState.children[2]);
    emptyState.children[2].listeners.click();
    assert.equal(context.document.activeElement, get("image-list").querySelector("[data-focus-key]"),
      "Showing the hidden images moves the focus to the first of them");
    assert.equal(ui.state.smartFilters.photosOnly, false);
    assert.equal(saved.smartFilters.photosOnly, true, "Showing icons and logos is not remembered: the next manager starts without them");
    assert.deepEqual(shown(), [logo.url, pixel.url]);
    assert.equal(photosChip(), undefined);
    assert.equal(get("summary-label").textContent, "2 media items");

    ui.applySmartFiltersToControls({ ...Filters.DEFAULT_FILTERS, photosOnly: true });
    get("filter-input").value = "logo";
    ui.renderImages();
    emptyState = get("image-list").children[0];
    assert.equal(emptyState.children[0].textContent, "1 image is hidden");
    assert.match(emptyState.children[1].textContent, /^It looks like an icon, a logo, or another small graphic\. Show it/);
    assert.deepEqual(emptyState.children.slice(2).map(child => child.textContent), ["Show 1 hidden image", "Clear filters"],
      "Another active filter keeps its own recovery");
    get("filter-input").value = "nothing matches this";
    ui.renderImages();
    emptyState = get("image-list").children[0];
    assert.equal(emptyState.children[0].textContent, "No matching media", "A search with no hidden matches keeps the usual message");
    assert.deepEqual(emptyState.children.slice(2).map(child => child.textContent), ["Clear filters"]);
    get("filter-input").value = "";

    // Settings changed in another window: nothing stored means the manager's
    // defaults (Photos only on, backgrounds off), not the shared ones.
    ui.applySmartFiltersToControls({ ...Filters.DEFAULT_FILTERS, photosOnly: true });
    get("backgrounds-input").checked = false;
    ui.handleSettingsStorageChanges({
      includeBackgrounds: { newValue: true },
      smartFilters: { newValue: { ...Filters.DEFAULT_FILTERS, format: "png" } }
    }, "local");
    assert.equal(get("backgrounds-input").checked, true, "A first stored background choice reaches an open manager");
    assert.equal(ui.state.smartFilters.format, "png", "A first stored filter choice reaches a manager showing its defaults");
    assert.equal(ui.state.smartFilters.photosOnly, true, "Whatever was stored, the manager keeps Photos only as it is");
    ui.handleSettingsStorageChanges({
      includeBackgrounds: { oldValue: true },
      smartFilters: { oldValue: { ...Filters.DEFAULT_FILTERS, format: "png" } }
    }, "local");
    assert.equal(get("backgrounds-input").checked, false, "Removed settings fall back to backgrounds off");
    assert.deepEqual({ ...ui.state.smartFilters }, { ...Filters.DEFAULT_FILTERS, photosOnly: true },
      "Removed filters fall back to the manager's Photos only default");
    assert.equal(Filters.DEFAULT_FILTERS.photosOnly, false, "The shared default that trackers and sync normalize against is unchanged");

    // A tracker saved from the manager keeps the tracker meaning of Photos
    // only (videos skipped too), and the panel says so before it is saved.
    ui.state.pageUrl = "https://site.example/gallery";
    ui.state.tracker = null;
    ui.updateTrackerUi();
    assert.match(get("tracker-status").textContent, /This tracker will follow photos only: to include videos, edit it on the Trackers tab\.$/);
    assert.deepEqual({ ...ui.trackerFiltersFromControls() }, { ...Filters.DEFAULT_FILTERS, photosOnly: true });
    get("media-type-filter-select").value = "image";
    get("media-type-filter-select").listeners.change();
    ui.updateTrackerUi();
    assert.doesNotMatch(get("tracker-status").textContent, /photos only/);
    get("media-type-filter-select").value = "video";
    get("media-type-filter-select").listeners.change();
    assert.deepEqual({ ...ui.trackerFiltersFromControls() }, { ...Filters.DEFAULT_FILTERS, mediaType: "video" },
      "The Videos view, where Photos only does nothing, is tracked without it");
    assert.equal(ui.state.smartFilters.photosOnly, true, "The manager's own filters are not changed by that");
    ui.applySmartFiltersToControls(Filters.DEFAULT_FILTERS);
    ui.updateTrackerUi();
    assert.doesNotMatch(get("tracker-status").textContent, /photos only/);

    // The panel says what a background check of this website can find.
    const note = get("tracker-site-note");
    assert.equal(note.hidden, true, "An ordinary page needs no note");
    assert.equal(get("tracker-pagination-field").hidden, false);
    ui.applySmartFiltersToControls({ ...Filters.DEFAULT_FILTERS, photosOnly: true });
    ui.state.smartFilters = { ...Filters.DEFAULT_FILTERS, photosOnly: true };
    ui.state.pageUrl = "https://picazor.com/uk/creator-1/page/3";
    ui.updateTrackerUi();
    assert.equal(note.hidden, false);
    assert.match(note.textContent, /^Checked with the Picazor collector: full-size photos and videos .* new files\.$/);
    assert.doesNotMatch(get("tracker-status").textContent, /photos only/, "A site's own list keeps its videos");
    assert.equal(ui.trackerFiltersFromControls().photosOnly, false);
    assert.equal(get("tracker-pagination-field").hidden, true, "The collector finds the pages by itself");
    get("min-width-input").value = "800";
    get("min-width-input").listeners.change();
    assert.match(note.textContent, /size and orientation filters are ignored here\.$/);
    for (const [url, site] of [
      ["https://picazor.com/uk/creator-1/870", "Picazor"], ["https://bunkr.cr/a/Album123", "Bunkr"],
      ["https://www.instagram.com/alice/", "Instagram"]
    ]) {
      ui.state.pageUrl = url;
      ui.updateTrackerUi();
      assert.ok(note.textContent.startsWith(`A tracker cannot use the ${site} collector on this page.`), url);
      assert.equal(get("tracker-pagination-field").hidden, false);
    }
    ui.applySmartFiltersToControls(Filters.DEFAULT_FILTERS);
    ui.state.smartFilters = { ...Filters.DEFAULT_FILTERS };

    ui.state.pageUrl = before.pageUrl;
    ui.state.tracker = before.tracker;
    get("backgrounds-input").checked = before.backgrounds;
    get("filter-input").value = before.query;
    ui.state.images = before.images;
    ui.state.selected.clear();
    for (const url of before.selected) ui.state.selected.add(url);
    ui.applySmartFiltersToControls(before.filters);
    ui.renderImages();
  }

  const tracker = context.AnyDownloadTracker.normalizeTracker({
    id: "tracker-editor-001", url: "https://tracked.example/album", pageTitle: "Tracked album",
    folder: "Tracked photos", filenameTemplate: "{filename}", intervalMinutes: 60,
    filters: { ...Filters.DEFAULT_FILTERS, minWidth: 1600, orientation: "landscape" },
    matching: { includeText: "keep", excludeText: "skip", includePatterns: ["*/full/*"], excludePatterns: [], maxDownloadsPerRun: 50 },
    pagination: { mode: "next-link", maxPages: 3 },
    action: "review", enabled: false
  });
  assert.ok(tracker);
  const trackerMessages = [];
  let availableTrackers = [tracker];
  const editorBrowser = {
    ...context.browser,
    extension: { inIncognitoContext: true },
    permissions: { request: async () => true },
    runtime: { ...context.browser.runtime, sendMessage: async message => {
      trackerMessages.push(message);
      if (message.type === "GET_TRACKERS") return { ok: true, trackers: availableTrackers };
      assert.equal(message.type, "UPSERT_TRACKER", "Editing a tracker must not overwrite gallery preferences");
      return { ok: true, tracker: { ...tracker, ...message.tracker } };
    } }
  };
  const editor = vm.createContext({ ...context, browser: editorBrowser,
    location: { href: `moz-extension://test/popup/popup.html?editTrackerId=${tracker.id}` } });
  editor.ui = rerunManager(editor);
  editor.ui.cacheElements();
  await assert.rejects(editor.ui.initializeTrackerEditor(), /private windows/);
  assert.equal(trackerMessages.length, 0, "Private edit links must not load normal trackers");
  editorBrowser.extension.inIncognitoContext = false;
  get("filter-input").value = "unrelated gallery search";
  // The page ships the Photos only checkbox hidden; only tracker setup shows it.
  get("photos-only-field").hidden = true;
  get("photos-only-help").hidden = true;
  await editor.ui.initializeTrackerEditor();
  assert.equal(get("photos-only-field").hidden, false, "A tracker's own Photos only setting is edited here");
  assert.equal(get("photos-only-help").hidden, false);
  assert.match(get("photos-only-help").textContent, /^Tracks photos only: videos and images that look like icons/,
    "Tracker setup describes what Photos only means for a background check");
  assert.equal(editor.ui.state.tracker.id, tracker.id);
  assert.equal(editor.ui.state.pageUrl, tracker.url);
  assert.equal(get("folder-input").value, tracker.folder);
  assert.equal(get("min-width-input").value, "1600");
  assert.equal(get("orientation-filter-select").value, "landscape");
  assert.equal(get("tracker-include-text-input").value, "keep");
  get("tracker-interval-select").value = "360";
  await editor.ui.saveTracker();
  const updatedTracker = trackerMessages.find(message => message.type === "UPSERT_TRACKER").tracker;
  assert.equal(updatedTracker.url, tracker.url, "Editing must preserve the tracked page instead of using the current tab");
  assert.equal(updatedTracker.intervalMinutes, 360);
  assert.equal(updatedTracker.filters.minWidth, 1600);
  assert.equal(updatedTracker.filters.orientation, "landscape");
  assert.equal(updatedTracker.query, "keep");
  assert.equal(updatedTracker.matching.excludeText, "skip");
  assert.equal(editor.ui.state.tracker.enabled, false, "Updating a paused tracker must preserve its state");
  availableTrackers = [];
  await assert.rejects(editor.ui.initializeTrackerEditor(), /no longer exists/);

  const creatorMessages = [], creatorPermissions = [];
  let creatorStorageReads = 0;
  let resolveCreatorPermission;
  let creatorPrivate = false, sourcePrivate = false;
  let creatorExistingTracker = null;
  let deferCreatorLookup = false, failCreatorLookup = false, resolveCreatorLookup;
  const creatorBrowser = {
    ...context.browser,
    extension: { inIncognitoContext: true },
    tabs: { ...context.browser.tabs, getCurrent: async () => ({ incognito: creatorPrivate }),
      get: async () => ({ incognito: sourcePrivate, url: "https://photos.example/gallery", title: "Photo gallery" }) },
    storage: { ...context.browser.storage, local: { ...context.browser.storage.local,
      get: async () => { creatorStorageReads += 1; return {}; } } },
    permissions: { request: request => {
      creatorPermissions.push(request);
      return new Promise(resolve => { resolveCreatorPermission = resolve; });
    } },
    runtime: { ...context.browser.runtime, sendMessage: async message => {
      creatorMessages.push(message);
      if (message.type === "GET_DOWNLOAD_DASHBOARD") return { ok: true, snapshot: { summary: {} } };
      if (message.type === "GET_TRACKER") {
        if (failCreatorLookup) throw new Error("Lookup unavailable");
        const matching = creatorExistingTracker?.url === message.url ? creatorExistingTracker : null;
        if (deferCreatorLookup) await new Promise(resolve => { resolveCreatorLookup = resolve; });
        return { ok: true, tracker: matching };
      }
      assert.equal(message.type, "UPSERT_TRACKER", "The new-tracker form must not change gallery preferences");
      return { ok: true, tracker: context.AnyDownloadTracker.normalizeTracker({ ...message.tracker, id: "new-tracker" }) };
    } }
  };
  const creator = vm.createContext({ ...context, browser: creatorBrowser,
    location: { href: "moz-extension://test/popup/popup.html?createTracker=1&sourceTabId=9" } });
  creator.ui = rerunManager(creator);
  creator.ui.cacheElements();
  creator.ui.wireEvents();
  creator.ui.applySmartFiltersToControls(Filters.DEFAULT_FILTERS);
  await assert.rejects(creator.ui.initializeTrackerCreator(), /private windows/);
  creatorBrowser.extension.inIncognitoContext = false;
  creatorPrivate = true;
  await assert.rejects(creator.ui.initializeTrackerCreator(), /private windows/);
  creatorPrivate = false;
  sourcePrivate = true;
  await assert.rejects(creator.ui.initializeTrackerCreator(), /private windows/);
  assert.equal(creatorStorageReads, 0, "Private creation routes must return before reading regular preferences");
  assert.equal(creatorMessages.length, 0);
  sourcePrivate = false;
  get("photos-only-help").textContent = "";
  get("photos-only-field").hidden = true;
  get("photos-only-help").hidden = true;
  await creator.ui.initializeTrackerCreator();
  assert.equal(get("photos-only-field").hidden, false);
  assert.equal(get("photos-only-help").hidden, false);
  assert.match(get("photos-only-help").textContent, /^Tracks photos only/);
  assert.deepEqual({ ...creator.ui.state.smartFilters }, { ...Filters.DEFAULT_FILTERS },
    "A new tracker without saved filters keeps the shared defaults: Photos only stays off");
  assert.equal(get("photos-only-input").checked, false);
  assert.equal(get("tracker-page-field").hidden, false);
  assert.equal(get("tracker-page-input").value, "https://photos.example/gallery");
  assert.equal(creator.ui.state.pageUrl, "https://photos.example/gallery");
  assert.equal(get("tracking-dashboard-button").getAttribute("aria-current"), "page");
  assert.equal(get("skip-to-content").href, "#tracker-page-input", "The setup skip link targets its visible form");
  assert.equal(creatorPermissions.length, 0, "Opening setup must never prompt for access or start tracking");
  assert.equal(creatorMessages.some(message => message.type === "UPSERT_TRACKER"), false);
  get("tracker-page-input").value = "javascript:alert(1)";
  get("tracker-page-input").listeners.input();
  assert.equal(get("tracker-save-button").disabled, true);
  await creator.ui.saveTracker();
  assert.equal(creatorPermissions.length, 0, "Invalid URLs cannot trigger permission requests");
  get("tracker-page-input").listeners.blur();
  assert.equal(get("tracker-page-input").getAttribute("aria-invalid"), "true");
  get("tracker-page-input").value = "https://new.example/photos";
  await get("tracker-page-input").listeners.input();
  assert.equal(get("tracker-page-input").getAttribute("aria-invalid"), null);
  assert.equal(get("tracker-save-button").disabled, false);
  get("tracker-interval-select").value = "360";
  get("tracker-action-select").value = "review";
  const creating = creator.ui.saveTracker();
  assert.equal(creatorPermissions.length, 1, "Start tracking requests site access in the click handler's direct stack");
  assert.deepEqual(JSON.parse(JSON.stringify(creatorPermissions[0])), { origins: ["https://new.example/*"] });
  assert.equal(get("tracker-page-input").disabled, true, "The page cannot change during permission approval or a tracker save");
  get("tracker-page-input").value = "https://different.example/";
  get("tracker-page-input").listeners.input();
  get("tracker-page-input").listeners.blur();
  assert.equal(creator.ui.state.pageUrl, "https://new.example/photos", "Pending-operation input events cannot change the approved page");
  get("tracker-page-input").value = creator.ui.state.pageUrl;
  resolveCreatorPermission(true);
  await creating;
  const created = creatorMessages.find(message => message.type === "UPSERT_TRACKER").tracker;
  assert.equal(created.url, "https://new.example/photos");
  assert.equal(created.intervalMinutes, 360);
  assert.equal(created.action, "review");
  assert.equal(get("tracker-site-note").hidden, true);
  creatorExistingTracker = tracker;
  get("tracker-page-input").value = tracker.url;
  get("tracker-page-input").listeners.input();
  get("tracker-page-input").listeners.blur();
  for (let i = 0; i < 4; i++) await new Promise(setImmediate);
  assert.equal(creator.ui.state.tracker.id, tracker.id);
  assert.equal(get("folder-input").value, tracker.folder, "Recognizing an existing tracker restores its destination");
  assert.equal(get("filename-template-input").value, tracker.filenameTemplate);
  assert.equal(get("min-width-input").value, "1600");
  assert.equal(get("orientation-filter-select").value, "landscape");
  assert.equal(get("tracker-include-text-input").value, "keep");
  const readsBeforeBlur = creatorMessages.filter(message => message.type === "GET_TRACKER").length;
  get("tracker-interval-select").value = "1440";
  get("tracker-page-input").listeners.blur();
  await new Promise(setImmediate);
  assert.equal(get("tracker-interval-select").value, "1440", "Returning to an unchanged URL must preserve unsaved form edits");
  assert.equal(creatorMessages.filter(message => message.type === "GET_TRACKER").length, readsBeforeBlur);

  get("tracker-page-input").value = "https://other.example/";
  await get("tracker-page-input").listeners.input();
  get("folder-input").value = "Device defaults";
  get("filename-template-input").value = "{index}-{filename}";
  creator.ui.applySmartFiltersToControls(Filters.DEFAULT_FILTERS);
  deferCreatorLookup = true;
  get("tracker-page-input").value = tracker.url;
  const pendingLookup = get("tracker-page-input").listeners.input();
  assert.equal(get("tracker-save-button").disabled, true, "An existing URL must finish its lookup before the form can save");
  const requestsBeforeLookup = creatorPermissions.length;
  await creator.ui.saveTracker();
  assert.equal(creatorPermissions.length, requestsBeforeLookup, "A direct call cannot bypass a pending tracker lookup");
  resolveCreatorLookup();
  deferCreatorLookup = false;
  await pendingLookup;
  assert.equal(get("tracker-save-button").disabled, false);
  assert.equal(get("folder-input").value, tracker.folder);
  assert.equal(get("action-detail").textContent, `Downloads/${tracker.folder}`);
  const savingExisting = creator.ui.saveTracker();
  resolveCreatorPermission(true);
  await savingExisting;
  const savedExisting = creatorMessages.filter(message => message.type === "UPSERT_TRACKER").at(-1).tracker;
  assert.equal(savedExisting.folder, tracker.folder);
  assert.equal(savedExisting.pageTitle, tracker.pageTitle, "Updating an existing URL preserves its saved page title");
  assert.equal(savedExisting.filenameTemplate, tracker.filenameTemplate);
  assert.equal(savedExisting.filters.minWidth, 1600);
  assert.equal(savedExisting.pagination.mode, "next-link");
  assert.equal(savedExisting.pagination.maxPages, 3);

  failCreatorLookup = true;
  get("tracker-page-input").value = "https://unavailable.example/";
  await get("tracker-page-input").listeners.input();
  assert.equal(get("tracker-save-button").disabled, true, "A failed lookup must not risk overwriting unknown saved settings");
  assert.equal(get("tracker-page-retry").hidden, false);
  failCreatorLookup = false;
  await get("tracker-page-retry").listeners.click();
  assert.equal(get("tracker-page-retry").hidden, true);
  assert.equal(get("tracker-save-button").disabled, false);

  deferCreatorLookup = true;
  get("tracker-page-input").value = tracker.url;
  const staleLookup = get("tracker-page-input").listeners.input();
  const resolveStaleLookup = resolveCreatorLookup;
  deferCreatorLookup = false;
  get("tracker-page-input").value = "https://latest.example/";
  await get("tracker-page-input").listeners.input();
  resolveStaleLookup();
  await staleLookup;
  assert.equal(creator.ui.state.pageUrl, "https://latest.example/");
  assert.equal(creator.ui.state.tracker, null, "Late lookup results cannot restore a previously selected tracker");
  get("tracking-dashboard-button").click();
  assert.equal(new URL(creator.location.href).pathname, "/tracking/tracking.html", "Standalone setup can return to Trackers");
  assert.equal(new URL(creator.location.href).searchParams.get("sourceTabId"), "9");

  // The same manager with the Ukrainian dictionary: labels, plural forms,
  // text from other modules, and data that must stay as it is.
  const ukrainianSource = ["../extension/locales/uk.js"]
    .map(file => path.join(__dirname, file)).find(file => fs.existsSync(file));
  if (ukrainianSource) {
    const dictionary = ukrainianSource.endsWith(".json")
      ? JSON.parse(fs.readFileSync(ukrainianSource, "utf8")) : require(ukrainianSource);
    const ukNodes = new Map();
    for (const [tag, id] of Array.from(html.matchAll(/<[^>]+\bid="([^"]+)"[^>]*>/g), match => [match[0], match[1]])) {
      const node = new Element(/^<(\w+)/.exec(tag)[1]);
      node.value = /\bvalue="([^"]*)"/.exec(tag)?.[1] || "";
      node.hidden = /\bhidden\b/.test(tag);
      ukNodes.set(id, node);
    }
    for (const match of html.matchAll(/<select[^>]+id="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
      const select = ukNodes.get(match[1]);
      select.options = Array.from(match[2].matchAll(/<option[^>]+value="([^"]*)"[^>]*>/g), option => ({ value: option[1] }));
      select.value = select.options[0]?.value || "";
    }
    const uk = vm.createContext({
      ...context,
      AnyDownloadI18n: require("../extension/shared/i18n.js").create({
        language: "uk-UA",
        locales: { uk: { ...dictionary, messages: {
          ...dictionary.messages, "Enter a filename template.": "Введіть шаблон імені файлу."
        } } }
      }),
      document: { ...context.document, documentElement: new Element(), body: new Element("body"), listeners: {},
        getElementById: id => ukNodes.get(id) }
    });
    uk.ui = rerunManager(uk);
    uk.ui.cacheElements();
    uk.ui.state.incognito = false;
    uk.ui.applySmartFiltersToControls(Filters.DEFAULT_FILTERS);
    const ukGet = id => ukNodes.get(id);
    const photo = name => ({ url: `https://photos.example/${name}.jpg`, width: 800, height: 600, kinds: ["image"] });
    const clip = name => ({ url: `https://photos.example/${name}.mp4`, mediaType: "video", kinds: ["Video"] });
    const select = images => {
      uk.ui.state.images = images;
      uk.ui.state.selected.clear();
      for (const image of images) uk.ui.state.selected.add(image.url);
      uk.ui.markFilenamePreviewsDirty();
      uk.ui.updateSummary();
    };
    select([]);
    assert.equal(ukGet("download-button").textContent, "Завантажити вибране");
    assert.equal(ukGet("selected-label").textContent, "Вибрано: 0");
    assert.equal(ukGet("action-detail").textContent, "Виберіть файли для завантаження");
    assert.equal(ukGet("media-type-image-button").textContent, "Зображення (0)");
    select([photo("one")]);
    assert.equal(ukGet("download-button").textContent, "Завантажити зображення");
    assert.equal(ukGet("action-detail").textContent, "Завантаження/Website media",
      "The Downloads folder is named in Ukrainian; the default folder name is data and stays");
    assert.equal(ukGet("folder-input").value, "Website media");
    select([photo("one"), photo("two")]);
    assert.equal(ukGet("download-button").textContent, "Завантажити 2 зображення");
    select(["one", "two", "three", "four", "five"].map(photo));
    assert.equal(ukGet("download-button").textContent, "Завантажити 5 зображень");
    assert.equal(ukGet("selected-label").getAttribute("aria-label"), "Переглянути 5 вибраних файлів");
    select([photo("one"), photo("two"), photo("three"), clip("four"), clip("five")]);
    assert.equal(ukGet("download-button").textContent, "Завантажити 5 файлів");
    assert.equal(ukGet("selected-label").textContent, "Вибрано: 5 · 2 відео");
    select([clip("one"), clip("two")]);
    assert.equal(ukGet("download-button").textContent, "Завантажити 2 відео");

    const slide = { ...photo("slide"), kinds: ["Instagram post 2/4 image"] };
    select([slide]);
    const card = uk.ui.makeImageRow(slide).anydownloadParts;
    assert.equal(card.meta.textContent, "800 × 600 · Instagram: допис 2/4, зображення",
      "A collector's source label is translated where the card shows it");
    assert.equal(card.statusBadge.textContent, "Нове");
    assert.match(card.checkbox.getAttribute("aria-label"), /^Вибрати .*slide\.jpg$/);
    assert.deepEqual(slide.kinds, ["Instagram post 2/4 image"], "The saved label itself stays in English");

    await uk.ui.requestDownloads([]);
    assert.equal(ukGet("notice-text").textContent, "Не вибрано жодного медіафайлу, який можна завантажити.");
    ukGet("filename-template-input").value = "";
    assert.equal(uk.ui.requireValidFilenameTemplate(), null);
    assert.equal(ukGet("notice-text").textContent, "Введіть шаблон імені файлу.",
      "A validation message from a shared module is translated where the notice shows it");
    assert.equal(ukGet("filename-template-help").textContent, "Введіть шаблон імені файлу.");
    assert.match(ukGet("filename-template-preview").textContent, /^Приклад: /);
  }
  {
    // The manager keeps one thumbnail and one size observer for the page's
    // lifetime; a redraw only changes what they watch.
    const observers = [];
    class FakeIntersectionObserver {
      constructor(callback) {
        this.callback = callback;
        this.targets = new Set();
        this.disconnects = 0;
        observers.push(this);
      }
      observe(target) { this.targets.add(target); }
      unobserve(target) { this.targets.delete(target); }
      disconnect() { this.disconnects += 1; this.targets.clear(); }
    }
    const watched = vm.createContext({ ...context, IntersectionObserver: FakeIntersectionObserver });
    watched.ui = rerunManager(watched);
    watched.ui.cacheElements();
    watched.ui.elements["filter-input"].value = "";
    watched.ui.resetMediaFilters();
    watched.ui.state.images = Array.from({ length: 3 }, (_, index) => ({
      url: `https://photos.example/observed-${index}.jpg`, previewUrl: `https://photos.example/observed-${index}-small.jpg`,
      filename: `observed-${index}.jpg`
    }));
    watched.ui.renderImages();
    assert.equal(observers.length, 2);
    const [thumbnails] = observers;
    const firstTargets = Array.from(thumbnails.targets);
    assert.equal(firstTargets.length, 3);
    watched.ui.state.images = watched.ui.state.images.slice(0, 2);
    watched.ui.renderImages();
    watched.ui.renderImages();
    assert.equal(observers.length, 2, "Redraws keep the same observers");
    assert.ok(thumbnails.disconnects >= 2);
    assert.equal(thumbnails.targets.size, 2, "Only the shown rows are watched");
    // An answer about a row from an earlier redraw only stops watching it.
    thumbnails.observe(firstTargets[2]);
    thumbnails.callback([{ target: firstTargets[2], isIntersecting: true }]);
    assert.equal(thumbnails.targets.has(firstTargets[2]), false);
  }
  console.log("Popup UI tests passed: selection, media tabs, filter chips, per-file actions, live updates, preview focus, privacy, and navigation.");
  require("./support/finished.cjs")();
})().catch(error => { console.error(error); process.exitCode = 1; });
