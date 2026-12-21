"use strict";

const assert = require("assert").strict;
const Catcher = require("../extension/shared/stream-catcher.js");
const Launcher = require("../extension/stream/launcher.js");

const T0 = 1800000000000;

function response(overrides) {
  return {
    tabId: 7,
    url: "https://cdn.example/video/master.m3u8?token=a",
    statusCode: 200,
    timeStamp: T0,
    incognito: false,
    originUrl: "https://site.example/watch",
    documentUrl: "https://site.example/watch",
    responseHeaders: [{ name: "Content-Type", value: "application/vnd.apple.mpegurl" }],
    ...overrides
  };
}

// --- What is recorded ------------------------------------------------------------

{
  const store = Catcher.normalizeStore(null);
  assert.equal(Catcher.record(store, response(), T0), true);
  assert.deepEqual(Catcher.candidatesFor(store, 7), [{ url: "https://cdn.example/video/master.m3u8?token=a", kind: "hls" }]);

  // A signed address changes with every request: it stays one entry and the
  // newest address wins.
  assert.equal(Catcher.record(store, response({ url: "https://cdn.example/video/master.m3u8?token=b#frag", timeStamp: T0 + 5000 }), T0), true);
  assert.deepEqual(Catcher.candidatesFor(store, 7), [{ url: "https://cdn.example/video/master.m3u8?token=b", kind: "hls" }]);

  // The content type decides when the address has no extension.
  assert.equal(Catcher.record(store, response({
    url: "https://cdn.example/manifest?id=4",
    timeStamp: T0 + 6000,
    responseHeaders: [{ name: "content-type", value: "application/dash+xml; charset=utf-8" }]
  }), T0), true);
  assert.deepEqual(Catcher.candidatesFor(store, 7).map((entry) => entry.kind), ["hls", "dash"]);

  for (const [label, details] of [
    ["a request outside a tab", response({ tabId: -1 })],
    ["a failed response", response({ url: "https://cdn.example/x.m3u8", statusCode: 404 })],
    ["a redirect", response({ url: "https://cdn.example/x.m3u8", statusCode: 302 })],
    ["the Streaming video page's own request", response({ url: "https://cdn.example/x.m3u8", originUrl: "moz-extension://id/stream/stream.html" })],
    ["a request from an extension document", response({ url: "https://cdn.example/x.m3u8", documentUrl: "moz-extension://id/engine/worker.js" })],
    ["something that is not a manifest", response({ url: "https://cdn.example/x.mp4", responseHeaders: [] })],
    ["an address with credentials", response({ url: "https://user:pw@cdn.example/x.m3u8" })],
    ["a non-http address", response({ url: "ftp://cdn.example/x.m3u8" })],
    ["an overly long address", response({ url: `https://cdn.example/x.m3u8?q=${"a".repeat(Catcher.MAX_URL_LENGTH)}` })],
    ["nothing", null]
  ]) {
    assert.equal(Catcher.record(store, details, T0), false, `${label} is not recorded`);
  }
  assert.equal(Catcher.candidatesFor(store, 7).length, 2);

  // A page the tab has left: only what the current document requested counts.
  assert.deepEqual(Catcher.candidatesFor(store, 7, { since: T0 + 6500 }).map((entry) => entry.kind), ["dash"]);
  assert.equal(Catcher.candidatesFor(store, 7, { since: T0 + 5000 + 900 }).length, 2, "Clock rounding is tolerated");
  assert.equal(Catcher.candidatesFor(store, 7, { since: T0 + 60000 }).length, 0);
  assert.deepEqual(Catcher.candidatesFor(store, 8), []);
  assert.deepEqual(Catcher.candidatesFor(store, 7, { incognito: true }), [], "A normal tab's finds are not shown to a private window");
}

// --- Bounds ----------------------------------------------------------------------

{
  const store = Catcher.normalizeStore(null);
  for (let index = 0; index < Catcher.MAX_PER_TAB + 6; index += 1) {
    Catcher.record(store, response({ url: `https://cdn.example/v${index}/index.m3u8`, timeStamp: T0 + index }), T0);
  }
  const kept = Catcher.candidatesFor(store, 7);
  assert.equal(kept.length, Catcher.MAX_PER_TAB);
  assert.equal(kept[0].url, "https://cdn.example/v6/index.m3u8", "The oldest finds make room for new ones");
  assert.equal(kept[kept.length - 1].url, `https://cdn.example/v${Catcher.MAX_PER_TAB + 5}/index.m3u8`);

  for (let tab = 0; tab < Catcher.MAX_TABS + 5; tab += 1) {
    Catcher.record(store, response({ tabId: 100 + tab, timeStamp: T0 + 1000 + tab }), T0);
  }
  assert.equal(Object.keys(store.tabs).length, Catcher.MAX_TABS);
  assert.equal(Catcher.candidatesFor(store, 7).length, 0, "The tab that was quiet the longest is dropped first");
  assert.equal(Catcher.candidatesFor(store, 100 + Catcher.MAX_TABS + 4).length, 1);

  // Several videos of one player address differ only in the query; another
  // signature is the same video, and a playlist that is requested with
  // another query every time does not push the rest out.
  const player = Catcher.normalizeStore(null);
  for (const [index, query] of ["id=1&sig=a", "id=2&sig=b", "id=1&sig=c"].entries()) {
    Catcher.record(player, response({ url: `https://api.example/play.m3u8?${query}`, timeStamp: T0 + index }), T0);
  }
  assert.deepEqual(Catcher.candidatesFor(player, 7).map((entry) => entry.url),
    ["https://api.example/play.m3u8?id=1&sig=c", "https://api.example/play.m3u8?id=2&sig=b"]);
  for (let index = 0; index < Catcher.MAX_PER_TAB * 2; index += 1) {
    Catcher.record(player, response({ url: `https://live.example/now.m3u8?_=${index}`, timeStamp: T0 + 100 + index }), T0);
  }
  assert.equal(Catcher.candidatesFor(player, 7).filter((entry) => entry.url.startsWith("https://api.example/")).length, 2);
  assert.equal(Catcher.candidatesFor(player, 7).length, Catcher.MAX_PER_TAB);

  // Stored data is never trusted.
  const cleaned = Catcher.normalizeStore({
    tabs: {
      7: { incognito: "yes", entries: [
        { url: "https://cdn.example/a.m3u8", kind: "hls", at: T0, firstAt: T0 - 5 },
        { url: "https://cdn.example/a.m3u8?token=again", kind: "hls", at: T0 + 1 },
        { url: "javascript:alert(1)", kind: "hls", at: T0 },
        { url: "https://cdn.example/b.mpd", kind: "flash", at: T0 },
        { url: "https://cdn.example/c.mpd", kind: "dash", at: "soon" }
      ] },
      "not-a-tab": { entries: [{ url: "https://cdn.example/a.m3u8", kind: "hls", at: T0 }] },
      9: { entries: "none" },
      10: null
    }
  });
  assert.deepEqual(Object.keys(cleaned.tabs), ["7"]);
  assert.deepEqual(cleaned.tabs["7"].entries, [{ url: "https://cdn.example/a.m3u8", kind: "hls", at: T0, firstAt: T0 - 5 }]);
  assert.equal(cleaned.tabs["7"].incognito, false);
  assert.deepEqual(Catcher.normalizeStore("nonsense"), { tabs: {} });
}

// --- Background wiring -----------------------------------------------------------

function fakeBackground(options) {
  const settings = options || {};
  const session = new Map();
  const events = {};
  const event = (name) => {
    events[name] = [];
    return { addListener: (listener, ...rest) => events[name].push({ listener, rest }) };
  };
  const state = { granted: settings.granted === true, alarms: [], removed: [] };
  const browser = {
    alarms: {
      create: (name, info) => state.alarms.push({ name, info }),
      onAlarm: event("alarm")
    },
    permissions: {
      contains: async () => state.granted,
      onAdded: event("added"),
      onRemoved: event("removed")
    },
    runtime: { onMessage: event("message") },
    storage: { session: {
      async get(key) {
        return session.has(key) ? { [key]: JSON.parse(session.get(key)) } : {};
      },
      async set(values) {
        for (const [key, value] of Object.entries(values)) {
          session.set(key, JSON.stringify(value));
        }
      },
      async remove(key) {
        state.removed.push(key);
        session.delete(key);
      }
    } }
  };
  const grant = () => {
    browser.webRequest = { onResponseStarted: event("response") };
  };
  if (state.granted) {
    grant();
  }
  return { browser, events, grant, session, state };
}

async function exerciseBackground() {
  // Granted before the background started: the listener is added at once and
  // needs no alarm, because Firefox keeps listeners added during startup.
  const started = fakeBackground({ granted: true });
  const attached = Catcher.attachToBackground(started.browser);
  assert.equal(attached.listening, true);
  assert.equal(started.events.response.length, 1);
  assert.deepEqual(started.events.response[0].rest, [
    { urls: ["*://*/*.m3u8*", "*://*/*.mpd*"], types: ["xmlhttprequest", "media", "other"] },
    ["responseHeaders"]
  ]);
  assert.equal(started.state.alarms.length, 0);

  started.events.response[0].listener(response());
  started.events.response[0].listener(response({ url: "https://cdn.example/other.mp4", responseHeaders: [] }));
  await attached.settled();
  assert.deepEqual(await Catcher.caughtForTab(started.browser, 7), [
    { url: "https://cdn.example/video/master.m3u8?token=a", kind: "hls" }
  ]);
  assert.deepEqual(await Catcher.caughtForTab(started.browser, -1), []);
  assert.equal(await Catcher.isEnabled(started.browser), true);

  // Granted while the background is running: the late listener works now, and
  // an alarm keeps checking until a restart has made it permanent.
  const late = fakeBackground();
  const lateAttached = Catcher.attachToBackground(late.browser);
  assert.equal(lateAttached.listening, false);
  assert.equal(await Catcher.isEnabled(late.browser), false);
  late.state.granted = true;
  late.grant();
  late.events.added[0].listener({ permissions: ["webRequest"], origins: ["<all_urls>"] });
  assert.equal(lateAttached.listening, true);
  assert.equal(late.events.response.length, 1);
  assert.deepEqual(late.state.alarms.map((alarm) => alarm.name), [Catcher.PRIME_ALARM]);
  late.events.alarm[0].listener({ name: Catcher.PRIME_ALARM });
  assert.equal(late.state.alarms.length, 2, "The same background page is still running: check again later");
  late.events.alarm[0].listener({ name: "something-else" });
  assert.equal(late.state.alarms.length, 2);
  assert.deepEqual(await late.events.message[0].listener({ type: Catcher.SYNC_MESSAGE }), { ok: true, listening: true });
  assert.equal(late.events.response.length, 1, "The listener is added once");
  assert.equal(late.events.message[0].listener({ type: "SOMETHING_ELSE" }), undefined);
  assert.equal(late.events.message[0].listener(null), undefined);

  // The page that asked for access tells the background, which starts it.
  const told = fakeBackground();
  const toldAttached = Catcher.attachToBackground(told.browser);
  told.state.granted = true;
  told.grant();
  assert.deepEqual(await told.events.message[0].listener({ type: Catcher.SYNC_MESSAGE }), { ok: true, listening: true });
  assert.equal(toldAttached.listening, true);

  // Access withdrawn: what was caught is forgotten.
  started.state.granted = false;
  await started.events.removed[0].listener({ permissions: ["webRequest"] });
  await attached.settled();
  assert.deepEqual(started.state.removed, [Catcher.STORAGE_KEY]);
  assert.deepEqual(await Catcher.caughtForTab(started.browser, 7), []);
  assert.equal(attached.listening, false);

  // Another permission was removed: nothing changes.
  const kept = fakeBackground({ granted: true });
  const keptAttached = Catcher.attachToBackground(kept.browser);
  await kept.events.removed[0].listener({ origins: ["https://example.com/*"] });
  assert.equal(keptAttached.listening, true);
  assert.equal(kept.state.removed.length, 0);

  // A Firefox without webRequest for this extension is left alone.
  const none = fakeBackground();
  const noneAttached = Catcher.attachToBackground(none.browser);
  none.events.added[0].listener({});
  assert.equal(noneAttached.listening, false);
  assert.equal(none.state.alarms.length, 0);
}

// --- The tab scan uses what was caught ---------------------------------------------

async function exerciseLauncher() {
  const background = fakeBackground({ granted: true });
  const attached = Catcher.attachToBackground(background.browser);
  background.events.response[0].listener(response({ url: "https://old.example/previous.m3u8", timeStamp: T0 - 60000 }));
  background.events.response[0].listener(response({ url: "https://cdn.example/a.m3u8", timeStamp: T0 + 2000 }));
  background.events.response[0].listener(response({ url: "https://cdn.example/worker/b.mpd", timeStamp: T0 + 3000, responseHeaders: [] }));
  background.events.response[0].listener(response({ tabId: 8, url: "https://other.example/c.m3u8", timeStamp: T0 + 3000 }));
  await attached.settled();

  const frames = [
    { result: { topFrame: true, pageUrl: "https://site.example/watch", pageTitle: "Watch", startedAt: T0, candidates: [{ url: "https://cdn.example/a.m3u8", kind: "hls" }] } }
  ];
  const browser = { ...background.browser, scripting: { executeScript: async () => frames } };
  const scan = await Launcher.scanTab(browser, 7);
  assert.equal(scan.inspected, true);
  assert.equal(scan.caught, 2, "Only the current document's requests in this tab count");
  assert.deepEqual(scan.candidates, [
    { url: "https://cdn.example/a.m3u8", kind: "hls" },
    { url: "https://cdn.example/worker/b.mpd", kind: "dash" }
  ]);

  // A tab that cannot be inspected still offers what the network revealed.
  const blocked = { ...background.browser, scripting: { executeScript: async () => { throw new Error("Missing host permission"); } } };
  const blockedScan = await Launcher.scanTab(blocked, 8);
  assert.equal(blockedScan.inspected, false);
  assert.deepEqual(blockedScan.candidates, [{ url: "https://other.example/c.m3u8", kind: "hls" }]);

  // Without network detection the scan works as before.
  const plain = { scripting: { executeScript: async () => frames } };
  assert.deepEqual((await Launcher.scanTab(plain, 7)).candidates, [{ url: "https://cdn.example/a.m3u8", kind: "hls" }]);
}

// --- A live playlist's refreshes are not each written ---------------------------------

async function exerciseRefreshes() {
  const store = Catcher.normalizeStore(null);
  assert.equal(Catcher.recordChange(store, response(), T0), "added");
  assert.equal(Catcher.recordChange(store, response({ timeStamp: T0 + 2000 }), T0), "refreshed");
  assert.equal(Catcher.recordChange(store, response({ timeStamp: T0 + 1000 }), T0), "", "An older response changes nothing");
  assert.equal(Catcher.recordChange(store, response({ url: "https://cdn.example/video/master.m3u8?token=c", timeStamp: T0 + 2000 }), T0), "refreshed");
  assert.equal(Catcher.recordChange(store, response({ url: "https://cdn.example/video/other.m3u8", timeStamp: T0 + 2000 }), T0), "added");

  const background = fakeBackground({ granted: true });
  const attached = Catcher.attachToBackground(background.browser);
  const set = background.browser.storage.session.set;
  let writes = 0;
  background.browser.storage.session.set = (values) => { writes += 1; return set(values); };
  const listener = background.events.response[0].listener;
  listener(response({ url: "https://cdn.example/live/index.m3u8" }));
  for (let index = 1; index <= 10; index += 1) {
    listener(response({ url: "https://cdn.example/live/index.m3u8", timeStamp: T0 + index * 4000 }));
  }
  await attached.settled();
  assert.equal(writes, 1, "Ten refreshes of a known playlist within 30 s are not written one by one");
  // A page whose document started after the first request (a reload) still sees the stream.
  const reloaded = { since: T0 + 30000 };
  assert.deepEqual(await Catcher.caughtForTab(background.browser, 7, reloaded), [{ url: "https://cdn.example/live/index.m3u8", kind: "hls" }]);
  assert.equal(writes, 2, "Reading first writes what was held back");
  assert.deepEqual(await Catcher.caughtForTab(background.browser, 7, reloaded), [{ url: "https://cdn.example/live/index.m3u8", kind: "hls" }]);
  assert.equal(writes, 2, "Nothing held back: nothing written");
  listener(response({ url: "https://cdn.example/live/index.m3u8", timeStamp: T0 + 60000 }));
  listener(response({ url: "https://cdn.example/live/audio.m3u8", timeStamp: T0 + 61000 }));
  await attached.settled();
  assert.equal(writes, 3, "A new manifest is written at once, with the held-back refresh");

  // Another page asks the background through a message.
  listener(response({ url: "https://cdn.example/live/index.m3u8", timeStamp: T0 + 90000 }));
  await attached.settled();
  assert.equal(writes, 3);
  const page = {
    storage: { session: { get: (key) => background.browser.storage.session.get(key) } },
    runtime: { sendMessage: (message) => background.events.message[0].listener(message) }
  };
  assert.equal((await Catcher.caughtForTab(page, 7, { since: T0 + 89500 })).length, 1);
  assert.equal(writes, 4);
  assert.deepEqual(await Catcher.caughtForTab(page, 99), [], "A tab without finds asks nothing");
  assert.deepEqual(await background.events.message[0].listener({ type: Catcher.FLUSH_MESSAGE }), { ok: true });
  assert.equal(writes, 4);
}

Promise.resolve()
  .then(exerciseBackground)
  .then(exerciseLauncher)
  .then(exerciseRefreshes)
  .then(() => {
    assert.deepEqual(Catcher.permissionRequest(), { permissions: ["webRequest"], origins: ["<all_urls>"] });
    console.log("All network detection checks passed.");
    require("./support/finished.cjs")();
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
