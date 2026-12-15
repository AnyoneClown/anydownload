"use strict";

const assert = require("assert").strict;
const fs = require("fs");
const path = require("path");
const Streams = require("../extension/shared/streams.js");
const Catcher = require("../extension/shared/stream-catcher.js");
const StoryPrivacy = require("../extension/shared/story-privacy.js");
const SettingsPage = require("../extension/settings/settings.js");

const root = path.resolve(__dirname, "..");
const html = fs.readFileSync(path.join(root, "extension/settings/settings.html"), "utf8");
const source = fs.readFileSync(path.join(root, "extension/settings/settings.js"), "utf8");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "extension/manifest.json"), "utf8"));

// --- Markup ----------------------------------------------------------------------

assert.deepEqual(
  Array.from(html.matchAll(/<script src="([^"]+)"><\/script>/g), (match) => match[1]),
  ["../locales/uk.js", "../shared/i18n.js", "../shared/navigation.js", "../shared/streams.js", "../shared/stream-catcher.js", "../shared/story-privacy.js", "settings.js"],
  "Settings scripts must load in dependency order"
);
assert.equal(/<script(?![^>]*\bsrc=)/.test(html), false, "The page has no inline script");
assert.equal(/\son[a-z]+=/i.test(html), false, "The page has no inline event handlers");
assert.equal(/innerHTML|insertAdjacentHTML|document\.write/.test(source), false, "Text is never parsed as HTML");
const ids = Array.from(html.matchAll(/\bid="([^"]+)"/g), (match) => match[1]);
assert.equal(new Set(ids).size, ids.length, "Settings IDs are unique");
for (const id of source.matchAll(/byId\("([a-z-]+)"\)/g)) {
  assert.equal(ids.includes(id[1]), true, `settings.html must contain #${id[1]}`);
}
assert.deepEqual(
  Array.from(html.match(/<select id="concurrency-select"[\s\S]*?<\/select>/)[0].matchAll(/value="(\d+)"/g), (match) => Number(match[1])),
  [1, 2, 3, 4, 5, 6],
  "The queue offers the range the background accepts"
);
assert.deepEqual(
  Array.from(html.match(/<select id="stream-concurrency-select"[\s\S]*?<\/select>/)[0].matchAll(/value="(\d+)"/g), (match) => Number(match[1])),
  Array.from({ length: Streams.MAX_FETCH_CONCURRENCY }, (_value, index) => index + 1),
  "Streaming offers every value the setting accepts"
);
assert.deepEqual(Object.keys(SettingsPage.COMMAND_LABELS), Object.keys(manifest.commands), "Every shortcut in the manifest is named on the page");
// Every page that carries the shared header links to Settings.
for (const page of ["archive", "history", "integrations", "stream", "sync", "tracking", "upload"]) {
  assert.match(
    fs.readFileSync(path.join(root, "extension", page, `${page}.html`), "utf8"),
    /href="\.\.\/settings\/settings\.html"/,
    `${page}.html links to Settings`
  );
}
assert.match(fs.readFileSync(path.join(root, "extension/popup/popup.html"), "utf8"), /id="settings-button"/);
assert.match(
  fs.readFileSync(path.join(root, "extension/shared/navigation.js"), "utf8"),
  /upload\|settings/,
  "An embedded page can switch the manager to Settings"
);

// --- Stream settings -------------------------------------------------------------

assert.deepEqual(Streams.normalizeSettings(null), { concurrency: Streams.LIMITS.FETCH_CONCURRENCY });
assert.deepEqual(Streams.normalizeSettings({ concurrency: 8, extra: true }), { concurrency: 8 });
for (const invalid of [0, 9, 2.5, "4", null, -1, Infinity]) {
  assert.deepEqual(Streams.normalizeSettings({ concurrency: invalid }), { concurrency: Streams.LIMITS.FETCH_CONCURRENCY }, String(invalid));
}
assert.deepEqual(Streams.normalizeSettings([3]), { concurrency: Streams.LIMITS.FETCH_CONCURRENCY });

// --- The page --------------------------------------------------------------------

class FakeElement {
  constructor(id) {
    this.id = id || "";
    this.children = [];
    this.listeners = new Map();
    this.textContent = "";
    this.title = "";
    this.value = "";
    this.checked = false;
    this.disabled = id ? new RegExp(`id="${id}"[^>]*\\sdisabled`).test(html) : false;
    this.hidden = id ? new RegExp(`id="${id}"[^>]*\\shidden`).test(html) : false;
  }

  addEventListener(type, listener) {
    this.listeners.set(type, listener);
  }

  append(...children) {
    this.children.push(...children);
  }

  replaceChildren(...children) {
    this.children = children;
  }

  dispatch(type) {
    return this.listeners.get(type)();
  }
}

function fakePage(options) {
  const settings = options || {};
  const elements = new Map(ids.map((id) => [id, new FakeElement(id)]));
  const local = new Map(Object.entries(settings.local || {}));
  const stored = { concurrency: 3, autoRetry: true, conflictAction: "uniquify", notifyOnComplete: true };
  const calls = { messages: [], requested: [], removed: [], opened: 0 };
  const state = {
    granted: settings.granted === true,
    broad: settings.broad === true,
    // Access to instagram.com is asked for at install.
    instagram: settings.instagram !== false,
    grantAnswer: settings.grantAnswer !== false
  };
  const forInstagram = (wanted) => Array.isArray(wanted.origins) && wanted.origins.includes(StoryPrivacy.ORIGIN);
  const browser = {
    commands: settings.commands === null ? undefined : {
      getAll: async () => settings.commands || [
        { name: "_execute_action", shortcut: "Alt+Shift+D" },
        { name: "_execute_sidebar_action", shortcut: "Alt+Shift+S" },
        { name: "open-manager", shortcut: "Alt+Shift+M" },
        { name: "open-downloads", shortcut: "" }
      ],
      ...(settings.noShortcutSettings ? {} : { openShortcutSettings: async () => { calls.opened += 1; } })
    },
    notifications: { create() {} },
    permissions: {
      async contains(wanted) {
        if (forInstagram(wanted)) {
          return state.instagram;
        }
        return wanted.permissions ? state.granted : state.broad;
      },
      request(wanted) {
        calls.requested.push(wanted);
        if (state.grantAnswer && forInstagram(wanted)) {
          state.instagram = true;
        } else if (state.grantAnswer) {
          state.granted = true;
          state.broad = true;
        }
        return Promise.resolve(state.grantAnswer);
      },
      remove(wanted) {
        calls.removed.push(wanted);
        state.granted = false;
        return Promise.resolve(true);
      }
    },
    runtime: {
      getURL: (value) => `moz-extension://id/${value}`,
      async sendMessage(message) {
        calls.messages.push(message);
        if (message.type !== "DOWNLOAD_SETTINGS") {
          return { ok: true };
        }
        if (settings.downloadFails) {
          return { ok: false, error: "Unknown download setting." };
        }
        if (message.action === "set") {
          if (message.settings.concurrency > 6) {
            return { ok: false, error: "Simultaneous downloads must be a whole number from 1 to 6." };
          }
          Object.assign(stored, message.settings);
        }
        return { ok: true, settings: { ...stored } };
      }
    },
    storage: { local: {
      async get(key) {
        return local.has(key) ? { [key]: local.get(key) } : {};
      },
      async set(values) {
        if (settings.storageFails) {
          throw new Error("Quota exceeded");
        }
        for (const [key, value] of Object.entries(values)) {
          local.set(key, value);
        }
      }
    } }
  };
  return {
    browser,
    calls,
    elements,
    local,
    state,
    stored,
    get: (id) => elements.get(id),
    options: {
      browser,
      document: { getElementById: (id) => elements.get(id) || null, createElement: () => new FakeElement() },
      navigator: { platform: settings.platform || "Linux x86_64" },
      window: { fetch: async () => ({ ok: settings.engineInstalled === true }) }
    }
  };
}

async function exerciseDownloads() {
  const page = fakePage();
  await SettingsPage.initializeSettingsPage(page.options);
  assert.equal(page.get("concurrency-select").disabled, false);
  assert.equal(page.get("concurrency-select").value, "3");
  assert.equal(page.get("conflict-select").value, "uniquify");
  assert.equal(page.get("auto-retry-checkbox").checked, true);
  assert.equal(page.get("notify-checkbox").checked, true);

  page.get("concurrency-select").value = "6";
  await page.get("concurrency-select").dispatch("change");
  assert.deepEqual(page.calls.messages.at(-1), { type: "DOWNLOAD_SETTINGS", action: "set", settings: { concurrency: 6 } });
  assert.equal(page.stored.concurrency, 6);
  assert.equal(page.get("download-status").textContent, "Saved.");

  // A value the background refuses is shown as not saved and put back.
  page.get("concurrency-select").value = "9";
  await page.get("concurrency-select").dispatch("change");
  assert.match(page.get("download-status").textContent, /^Not saved: Simultaneous downloads must be/);
  assert.equal(page.get("concurrency-select").value, "6");

  page.get("conflict-select").value = "overwrite";
  await page.get("conflict-select").dispatch("change");
  page.get("auto-retry-checkbox").checked = false;
  await page.get("auto-retry-checkbox").dispatch("change");
  page.get("notify-checkbox").checked = false;
  await page.get("notify-checkbox").dispatch("change");
  assert.deepEqual(page.stored, { concurrency: 6, autoRetry: false, conflictAction: "overwrite", notifyOnComplete: false });

  const failing = fakePage({ downloadFails: true });
  await SettingsPage.initializeSettingsPage(failing.options);
  assert.equal(failing.get("concurrency-select").disabled, true, "Controls stay off when the settings did not load");
  assert.match(failing.get("download-status").textContent, /^Settings unavailable: /);
}

async function exerciseStreaming() {
  const page = fakePage({ local: { [Streams.SETTINGS_KEY]: { concurrency: 2 } } });
  await SettingsPage.initializeSettingsPage(page.options);
  assert.equal(page.get("stream-concurrency-select").value, "2");
  assert.equal(page.get("stream-concurrency-select").disabled, false);
  page.get("stream-concurrency-select").value = "8";
  await page.get("stream-concurrency-select").dispatch("change");
  assert.deepEqual(page.local.get(Streams.SETTINGS_KEY), { concurrency: 8 });
  assert.equal(page.get("stream-status").textContent, "Saved.");

  // Network detection: off until the user's own click grants it.
  assert.equal(page.get("catcher-state").textContent, "Off");
  assert.equal(page.get("catcher-button").textContent, "Turn on");
  assert.equal(page.get("catcher-button").disabled, false);
  assert.equal(page.calls.requested.length, 0);
  const turningOn = page.get("catcher-button").dispatch("click");
  assert.deepEqual(page.calls.requested, [Catcher.permissionRequest()], "Access is requested directly in the click handler");
  await turningOn;
  assert.deepEqual(page.calls.messages.at(-1), { type: Catcher.SYNC_MESSAGE }, "The background is told to start listening");
  assert.match(page.get("catcher-state").textContent, /^On\. Reload a page with a video/);
  assert.equal(page.get("catcher-button").textContent, "Turn off");
  assert.equal(page.get("access-note").textContent, "");

  // Turning it off withdraws webRequest only, and says what remains.
  await page.get("catcher-button").dispatch("click");
  assert.deepEqual(page.calls.removed, [{ permissions: ["webRequest"] }]);
  assert.equal(page.get("catcher-state").textContent, "Off");
  assert.match(page.get("access-note").textContent, /still has access to all websites/);

  const refused = fakePage({ grantAnswer: false });
  await SettingsPage.initializeSettingsPage(refused.options);
  await refused.get("catcher-button").dispatch("click");
  assert.match(refused.get("catcher-state").textContent, /^Off\. Network detection cannot work/);
  assert.equal(refused.get("catcher-button").textContent, "Turn on");
  assert.equal(refused.calls.messages.some((message) => message.type === Catcher.SYNC_MESSAGE), false);

  const broken = fakePage({ storageFails: true });
  await SettingsPage.initializeSettingsPage(broken.options);
  broken.get("stream-concurrency-select").value = "6";
  await broken.get("stream-concurrency-select").dispatch("change");
  assert.match(broken.get("stream-status").textContent, /^Not saved: Quota exceeded/);
  assert.equal(broken.get("stream-concurrency-select").value, String(Streams.LIMITS.FETCH_CONCURRENCY));

  // The video engine row exists only in a build that contains the engine.
  assert.equal(page.get("engine-row").hidden, true);
  const engine = fakePage({ engineInstalled: true, local: { [SettingsPage.ENGINE_KEY]: true }, broad: true });
  await SettingsPage.initializeSettingsPage(engine.options);
  assert.equal(engine.get("engine-row").hidden, false);
  assert.equal(engine.get("engine-state").textContent, "On");
  assert.equal(engine.get("engine-button").hidden, false);
  assert.equal(engine.get("access-note").textContent, "", "The engine still uses the access");
  await engine.get("engine-button").dispatch("click");
  assert.equal(engine.local.get(SettingsPage.ENGINE_KEY), false);
  assert.equal(engine.get("engine-state").textContent, "Off");
  assert.equal(engine.get("engine-button").hidden, true);
  assert.match(engine.get("access-note").textContent, /still has access to all websites/);
}

async function exerciseInstagram() {
  // On by default, with the access granted at install: nothing to ask.
  const page = fakePage();
  await SettingsPage.initializeSettingsPage(page.options);
  assert.equal(page.get("story-privacy-checkbox").checked, true);
  assert.equal(page.get("story-privacy-checkbox").disabled, false);
  assert.equal(page.get("story-privacy-access").hidden, true);
  assert.equal(page.get("story-privacy-status").textContent, "");

  page.get("story-privacy-checkbox").checked = false;
  await page.get("story-privacy-checkbox").dispatch("change");
  assert.equal(page.local.get(StoryPrivacy.SETTING_KEY), false);
  assert.deepEqual(page.calls.messages.at(-1), { type: StoryPrivacy.SYNC_MESSAGE }, "The background updates the page script");
  assert.match(page.get("story-privacy-status").textContent, /^Saved\. Reload open Instagram pages/);

  const off = fakePage({ local: { [StoryPrivacy.SETTING_KEY]: false } });
  await SettingsPage.initializeSettingsPage(off.options);
  assert.equal(off.get("story-privacy-checkbox").checked, false);

  // Access removed in Firefox: the page says so and asks again on a click.
  const withoutAccess = fakePage({ instagram: false });
  await SettingsPage.initializeSettingsPage(withoutAccess.options);
  assert.equal(withoutAccess.get("story-privacy-checkbox").checked, true);
  assert.equal(withoutAccess.get("story-privacy-access").hidden, false);
  assert.match(withoutAccess.get("story-privacy-status").textContent, /^Not working: AnyDownload has no access to instagram\.com/);
  const asking = withoutAccess.get("story-privacy-access").dispatch("click");
  assert.deepEqual(withoutAccess.calls.requested, [StoryPrivacy.permissionRequest()], "Access is requested directly in the click handler");
  await asking;
  assert.equal(withoutAccess.get("story-privacy-access").hidden, true);
  assert.match(withoutAccess.get("story-privacy-status").textContent, /^On\. Reload open Instagram pages/);
  assert.deepEqual(withoutAccess.calls.messages.at(-1), { type: StoryPrivacy.SYNC_MESSAGE });

  const refused = fakePage({ instagram: false, grantAnswer: false });
  await SettingsPage.initializeSettingsPage(refused.options);
  await refused.get("story-privacy-access").dispatch("click");
  assert.equal(refused.get("story-privacy-access").hidden, false);
  assert.equal(refused.calls.messages.some((message) => message.type === StoryPrivacy.SYNC_MESSAGE), false);

  // Turned off, missing access is not an error.
  const offWithoutAccess = fakePage({ instagram: false, local: { [StoryPrivacy.SETTING_KEY]: false } });
  await SettingsPage.initializeSettingsPage(offWithoutAccess.options);
  assert.equal(offWithoutAccess.get("story-privacy-access").hidden, true);
  assert.equal(offWithoutAccess.get("story-privacy-status").textContent, "");

  const broken = fakePage({ storageFails: true });
  await SettingsPage.initializeSettingsPage(broken.options);
  broken.get("story-privacy-checkbox").checked = false;
  await broken.get("story-privacy-checkbox").dispatch("change");
  assert.match(broken.get("story-privacy-status").textContent, /^Not saved: Quota exceeded/);
  assert.equal(broken.get("story-privacy-checkbox").checked, true, "A failed save shows the stored value again");
}

async function exerciseShortcuts() {
  const page = fakePage();
  await SettingsPage.initializeSettingsPage(page.options);
  const rows = page.get("shortcut-list").children.map((row) => [
    row.children[0].textContent,
    row.children[1].children.length ? row.children[1].children[0].textContent : row.children[1].textContent
  ]);
  assert.deepEqual(rows, [
    ["Open AnyDownload for the current page", "Alt+Shift+D"],
    ["Open or close the AnyDownload Sidebar", "Alt+Shift+S"],
    ["Open the media manager in a tab", "Alt+Shift+M"],
    ["Open the Downloads page", "Not set"]
  ]);
  assert.equal(page.get("shortcut-button").hidden, false);
  await page.get("shortcut-button").dispatch("click");
  assert.equal(page.calls.opened, 1);
  assert.equal(page.get("modifier-key").textContent, "");

  const older = fakePage({ noShortcutSettings: true, platform: "MacIntel" });
  await SettingsPage.initializeSettingsPage(older.options);
  assert.equal(older.get("shortcut-button").hidden, true);
  assert.match(older.get("shortcut-note").textContent, /Manage Extension Shortcuts/);
  assert.equal(older.get("modifier-key").textContent, "⌘");

  // Firefox for Android has no commands API.
  const android = fakePage({ commands: null });
  await SettingsPage.initializeSettingsPage(android.options);
  assert.equal(android.get("shortcut-list").children.length, 0);
  assert.match(android.get("shortcut-note").textContent, /no keyboard shortcuts/);
}

Promise.resolve()
  .then(exerciseDownloads)
  .then(exerciseStreaming)
  .then(exerciseInstagram)
  .then(exerciseShortcuts)
  .then(() => {
    console.log("All Settings page checks passed.");
    require("./support/finished.cjs")();
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
