"use strict";

const assert = require("assert").strict;
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const StoryPrivacy = require("../extension/shared/story-privacy.js");

const root = path.resolve(__dirname, "..");
const guardSource = fs.readFileSync(path.join(root, "extension/shared/instagram-story-guard.js"), "utf8");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "extension/manifest.json"), "utf8"));

// --- Manifest ---------------------------------------------------------------------

assert.deepEqual(manifest.host_permissions, [StoryPrivacy.ORIGIN], "Only instagram.com is granted at install");
assert.equal(fs.existsSync(path.join(root, "extension", StoryPrivacy.SCRIPT_FILE)), true, "The registered file ships");
assert.equal(
  manifest.background.scripts.indexOf("shared/story-privacy.js") < manifest.background.scripts.indexOf("background.js"),
  true
);
assert.deepEqual(StoryPrivacy.scriptDefinition(), {
  id: StoryPrivacy.SCRIPT_ID,
  matches: [StoryPrivacy.ORIGIN],
  js: [StoryPrivacy.SCRIPT_FILE],
  runAt: "document_start",
  world: "MAIN",
  allFrames: false,
  persistAcrossSessions: true
}, "The guard runs in the page's own world before Instagram's scripts");

// --- The page script ----------------------------------------------------------------

// A page with its own request functions that record what actually went out.
function fakePage() {
  const sent = [];
  class XMLHttpRequest {
    open(method, url) {
      this.method = method;
      this.url = url;
      this.headers = {};
      this.aborted = false;
    }

    setRequestHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    }

    send(body) {
      sent.push({ via: "xhr", method: this.method, url: this.url, headers: this.headers, body });
    }

    abort() {
      this.aborted = true;
    }
  }
  const window = {
    XMLHttpRequest,
    URL,
    URLSearchParams,
    FormData,
    Headers,
    Request,
    location: { href: "https://www.instagram.com/stories/someone/" },
    async fetch(input, init) {
      sent.push({ via: "fetch", input, init });
      return { ok: true };
    },
    navigator: {
      sendBeacon(url, data) {
        sent.push({ via: "beacon", url, data });
        return true;
      }
    }
  };
  window.globalThis = window;
  const context = vm.createContext(window);
  vm.runInContext(guardSource, context);
  return { window: context, sent };
}

const SEEN = "PolarisStoriesV3SeenMutation";
const form = (name) => `av=1&__d=www&fb_api_req_friendly_name=${name}&variables=%7B%7D&doc_id=1`;

function xhr(page, method, url, name, body) {
  const request = new page.window.XMLHttpRequest();
  request.open(method, url);
  if (name) {
    request.setRequestHeader("X-FB-Friendly-Name", name);
  }
  request.send(body);
  return request;
}

async function exerciseGuard() {
  const page = fakePage();

  // The request seen in Firefox: header and form field both name the mutation.
  const blocked = xhr(page, "POST", "/api/graphql", SEEN, form(SEEN));
  assert.equal(blocked.aborted, true);
  assert.equal(page.sent.length, 0, "The seen request never leaves the page");
  // Either signal alone is enough.
  xhr(page, "POST", "/api/graphql", SEEN, "av=1");
  xhr(page, "POST", "/api/graphql", "", form(SEEN));
  xhr(page, "POST", "/api/graphql", "", new URLSearchParams(form(SEEN)));
  const multipart = new FormData();
  multipart.set("fb_api_req_friendly_name", SEEN);
  xhr(page, "POST", "/api/graphql", "", multipart);
  // The older REST endpoint.
  xhr(page, "POST", "https://www.instagram.com/api/v1/stories/reel/seen/", "", "reelMediaId=1");
  xhr(page, "POST", "/api/v1/stories/reel/seen", "", "");
  assert.equal(page.sent.length, 0);

  // Everything else goes out unchanged, read receipts for messages included.
  for (const name of [
    "PolarisStoriesV3ReelPageGalleryQuery",
    "PolarisStoriesV3HighlightsPageQuery",
    "IGDMarkThreadSeenMutation",
    "usePolarisLikeMediaLikeMutation",
    ""
  ]) {
    const request = xhr(page, "POST", "/api/graphql", name, form(name || "SomeQuery"));
    assert.equal(request.aborted, false, name);
  }
  xhr(page, "GET", "/api/v1/stories/reel/seen/", "", null);
  xhr(page, "POST", "/api/v1/stories/reel/seen_by/", "", "");
  assert.equal(page.sent.length, 7);
  assert.deepEqual(page.sent[0].headers, { "x-fb-friendly-name": "PolarisStoriesV3ReelPageGalleryQuery" });
  page.sent.length = 0;

  await assert.rejects(page.window.fetch("/api/graphql", {
    method: "POST", headers: { "X-FB-Friendly-Name": SEEN }, body: form(SEEN)
  }), { name: "TypeError" });
  await assert.rejects(page.window.fetch("/api/graphql", { method: "post", body: new URLSearchParams(form(SEEN)) }), { name: "TypeError" });
  await assert.rejects(page.window.fetch(new Request("https://www.instagram.com/api/graphql", {
    method: "POST", headers: { "X-FB-Friendly-Name": SEEN }
  })), { name: "TypeError" });
  assert.equal(page.sent.length, 0);
  await page.window.fetch("/api/graphql", { method: "POST", headers: { "X-FB-Friendly-Name": "PolarisProfilePageContentQuery" } });
  await page.window.fetch("/data/manifest.json");
  assert.equal(page.sent.length, 2);
  page.sent.length = 0;

  assert.equal(page.window.navigator.sendBeacon("/api/graphql", form(SEEN)), true);
  assert.equal(page.sent.length, 0, "A beacon is answered as queued and dropped");
  page.window.navigator.sendBeacon("/logging/falco", "{}");
  assert.equal(page.sent.length, 1);

  // Registered twice, the script wraps the page only once.
  const wrapped = page.window.fetch;
  vm.runInContext(guardSource, page.window);
  assert.equal(page.window.fetch, wrapped);
}

// --- Registration -------------------------------------------------------------------

function fakeBrowser(options) {
  const settings = options || {};
  const local = new Map(Object.entries(settings.local || {}));
  const scripts = new Map((settings.registered || []).map((script) => [script.id, script]));
  const listeners = { storage: [], added: [], removed: [], message: [] };
  const calls = { register: 0, update: 0, unregister: 0 };
  const state = { access: settings.access !== false };
  const browser = {
    permissions: {
      async contains(wanted) {
        assert.deepEqual(wanted, { origins: [StoryPrivacy.ORIGIN] });
        return state.access;
      },
      onAdded: { addListener: (listener) => listeners.added.push(listener) },
      onRemoved: { addListener: (listener) => listeners.removed.push(listener) }
    },
    runtime: { onMessage: { addListener: (listener) => listeners.message.push(listener) } },
    scripting: {
      async getRegisteredContentScripts(filter) {
        return Array.from(scripts.values()).filter((script) => filter.ids.includes(script.id));
      },
      async registerContentScripts(list) {
        calls.register += 1;
        for (const script of list) {
          if (scripts.has(script.id)) {
            throw new Error(`Content script with id "${script.id}" is already registered.`);
          }
          scripts.set(script.id, script);
        }
      },
      async updateContentScripts(list) {
        calls.update += 1;
        for (const script of list) {
          scripts.set(script.id, script);
        }
      },
      async unregisterContentScripts(filter) {
        calls.unregister += 1;
        for (const id of filter.ids) {
          scripts.delete(id);
        }
      }
    },
    storage: {
      local: {
        async get(key) {
          return local.has(key) ? { [key]: local.get(key) } : {};
        },
        async set(values) {
          for (const [key, value] of Object.entries(values)) {
            local.set(key, value);
          }
        }
      },
      onChanged: { addListener: (listener) => listeners.storage.push(listener) }
    }
  };
  return { browser, calls, listeners, local, scripts, state };
}

async function exerciseRegistration() {
  assert.equal(StoryPrivacy.enabledFrom({}), true, "On unless turned off");
  assert.equal(StoryPrivacy.enabledFrom(null), true);
  assert.equal(StoryPrivacy.enabledFrom({ [StoryPrivacy.SETTING_KEY]: true }), true);
  assert.equal(StoryPrivacy.enabledFrom({ [StoryPrivacy.SETTING_KEY]: false }), false);
  assert.equal(StoryPrivacy.enabledFrom({ [StoryPrivacy.SETTING_KEY]: "false" }), true, "Only an explicit false turns it off");

  // A fresh install: on, with the access granted at install.
  const fresh = fakeBrowser();
  assert.deepEqual(await StoryPrivacy.apply(fresh.browser), { enabled: true, access: true, active: true });
  assert.deepEqual(fresh.scripts.get(StoryPrivacy.SCRIPT_ID), StoryPrivacy.scriptDefinition());
  // Again (every wake of the background page): a current registration is
  // left alone, as Firefox writes each update of it to disk.
  await StoryPrivacy.apply(fresh.browser);
  assert.deepEqual(fresh.calls, { register: 1, update: 0, unregister: 0 });
  // Firefox may report the file with the add-on's address and fewer fields.
  const reported = fakeBrowser({ registered: [{ id: StoryPrivacy.SCRIPT_ID, matches: [StoryPrivacy.ORIGIN],
    js: [`moz-extension://0000/${StoryPrivacy.SCRIPT_FILE}`], runAt: "document_start" }] });
  await StoryPrivacy.apply(reported.browser);
  assert.deepEqual(reported.calls, { register: 0, update: 0, unregister: 0 });

  // A registration kept from an earlier version takes the current definition.
  const stale = fakeBrowser({ registered: [{ id: StoryPrivacy.SCRIPT_ID, js: ["old.js"], matches: [StoryPrivacy.ORIGIN] }] });
  await StoryPrivacy.apply(stale.browser);
  assert.deepEqual(stale.scripts.get(StoryPrivacy.SCRIPT_ID).js, [StoryPrivacy.SCRIPT_FILE]);
  const isolated = fakeBrowser({ registered: [{ ...StoryPrivacy.scriptDefinition(), world: "ISOLATED" }] });
  await StoryPrivacy.apply(isolated.browser);
  assert.equal(isolated.calls.update, 1);
  assert.equal(isolated.scripts.get(StoryPrivacy.SCRIPT_ID).world, "MAIN");

  const off = fakeBrowser({ local: { [StoryPrivacy.SETTING_KEY]: false }, registered: [StoryPrivacy.scriptDefinition()] });
  assert.deepEqual(await StoryPrivacy.apply(off.browser), { enabled: false, access: true, active: false });
  assert.equal(off.scripts.size, 0);

  const withoutAccess = fakeBrowser({ access: false, registered: [StoryPrivacy.scriptDefinition()] });
  assert.deepEqual(await StoryPrivacy.apply(withoutAccess.browser), { enabled: true, access: false, active: false });
  assert.equal(withoutAccess.scripts.size, 0);

  // Firefox without the scripting API does nothing and says so.
  const bare = fakeBrowser();
  delete bare.browser.scripting;
  assert.deepEqual(await StoryPrivacy.apply(bare.browser), { enabled: true, access: true, active: false });

  // The background page: registers on start and follows every change.
  const page = fakeBrowser();
  const attached = StoryPrivacy.attachToBackground(page.browser);
  await attached.sync();
  assert.equal(page.scripts.has(StoryPrivacy.SCRIPT_ID), true);

  page.local.set(StoryPrivacy.SETTING_KEY, false);
  page.listeners.storage.forEach((listener) => listener({ [StoryPrivacy.SETTING_KEY]: { newValue: false } }, "local"));
  await attached.sync();
  assert.equal(page.scripts.has(StoryPrivacy.SCRIPT_ID), false, "Turning it off removes the script");

  page.local.set(StoryPrivacy.SETTING_KEY, true);
  // A change in another area or to another key is ignored.
  page.listeners.storage.forEach((listener) => listener({ [StoryPrivacy.SETTING_KEY]: { newValue: true } }, "session"));
  page.listeners.storage.forEach((listener) => listener({ other: { newValue: 1 } }, "local"));
  await attached.sync().then(() => undefined);
  assert.equal(page.scripts.has(StoryPrivacy.SCRIPT_ID), true);

  page.state.access = false;
  page.listeners.removed.forEach((listener) => listener({ origins: [StoryPrivacy.ORIGIN] }));
  await attached.sync();
  assert.equal(page.scripts.has(StoryPrivacy.SCRIPT_ID), false, "Removing the access removes the script");

  page.state.access = true;
  page.listeners.added.forEach((listener) => listener({ origins: [StoryPrivacy.ORIGIN] }));
  const reply = await page.listeners.message[0]({ type: StoryPrivacy.SYNC_MESSAGE });
  assert.deepEqual(reply, { ok: true, enabled: true, access: true, active: true });
  assert.equal(page.scripts.has(StoryPrivacy.SCRIPT_ID), true);
  assert.equal(page.listeners.message[0]({ type: "OTHER" }), undefined, "Other messages are left to other listeners");

  // Overlapping changes run one after another, so no id is registered twice.
  const busy = fakeBrowser();
  const attachedBusy = StoryPrivacy.attachToBackground(busy.browser);
  await Promise.all([attachedBusy.sync(), attachedBusy.sync(), attachedBusy.sync()]);
  assert.equal(busy.calls.register, 1);

  const failing = fakeBrowser();
  failing.browser.scripting.registerContentScripts = async () => {
    throw new Error("Invalid world");
  };
  const originalError = console.error;
  console.error = () => {};
  try {
    const attachedFailing = StoryPrivacy.attachToBackground(failing.browser);
    const answer = await failing.listeners.message[0]({ type: StoryPrivacy.SYNC_MESSAGE });
    assert.deepEqual(answer, { ok: false, error: "Invalid world" });
    // A failure does not stop later changes.
    failing.browser.scripting.registerContentScripts = async (list) => {
      failing.scripts.set(list[0].id, list[0]);
    };
    await attachedFailing.sync();
    assert.equal(failing.scripts.has(StoryPrivacy.SCRIPT_ID), true);
  } finally {
    console.error = originalError;
  }
}

Promise.resolve()
  .then(exerciseGuard)
  .then(exerciseRegistration)
  .then(() => {
    console.log("All anonymous story viewing checks passed.");
    require("./support/finished.cjs")();
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
