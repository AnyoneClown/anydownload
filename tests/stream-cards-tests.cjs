"use strict";

// The cards the media manager shows for videos played as a stream.

const assert = require("assert").strict;
const fs = require("fs");
const path = require("path");
const Streams = require("../extension/shared/streams.js");
const StreamJobs = require("../extension/shared/stream-jobs.js");
const Cards = require("../extension/popup/stream-cards.js");

const root = path.resolve(__dirname, "..");
const PAGE = "https://films.example/watch/1";
const MASTER = "https://cdn.example/v/master.m3u8";
const VARIANT = "https://cdn.example/v/high.m3u8";
const KEY = Streams.streamKey(MASTER);

// --- Markup -----------------------------------------------------------------------

const html = fs.readFileSync(path.join(root, "extension/popup/popup.html"), "utf8");
const scripts = Array.from(html.matchAll(/<script src="([^"]+)"><\/script>/g), (match) => match[1]);
for (const [earlier, later] of [
  ["../shared/streams.js", "stream-cards.js"], ["../shared/stream-jobs.js", "stream-cards.js"], ["../shared/i18n.js", "stream-cards.js"],
  ["stream-cards.js", "popup.js"]
]) {
  assert.equal(scripts.includes(earlier) && scripts.indexOf(earlier) < scripts.indexOf(later), true, `${earlier} must load before ${later}`);
}
for (const id of ["stream-strip", "stream-cards-list", "stream-cards-more"]) {
  assert.equal(html.includes(`id="${id}"`), true, `popup.html must contain #${id}`);
}
const source = fs.readFileSync(path.join(root, "extension/popup/stream-cards.js"), "utf8");
assert.equal(/innerHTML|insertAdjacentHTML|document\.write/.test(source), false, "A page's title and poster are never parsed as HTML");

// --- What a card shows --------------------------------------------------------------

const now = 1800000000000;
const job = (overrides) => StreamJobs.normalizeJob({
  id: "job-00000001", key: KEY, incognito: false, state: "downloading", title: "A film", quality: "1080p",
  source: PAGE, folder: "Videos", createdAt: now - 10000, updatedAt: now, ...overrides
});
const card = (overrides) => ({ probe: "ready", access: [], error: "", starting: false, private: false, dismissed: new Set(), ...overrides });

assert.equal(Cards.progressText(job({ bytes: 20971520, partsDone: 9, partsTotal: 24 }), now), "37% · 20.0 MiB · 0:17 left");
assert.equal(Cards.progressText(job({ bytes: 1048576 }), now), "1.0 MiB", "Before the size of the video is known only what arrived is shown");
assert.equal(Cards.progressText(job({}), now), "Starting…");
assert.equal(Cards.progressText(job({ state: "saving", bytes: 5 }), now), "Saving the finished video…");
assert.equal(Cards.progressText(job({ bytes: 20971520, partsDone: 9, partsTotal: 24, waiting: true }), now), "37% · 20.0 MiB · Waiting for the network…",
  "While nothing arrives there is no telling how long it takes");

assert.deepEqual(Cards.cardView(card(), null, now), { mode: "ready", status: "", tone: "", saved: null });
assert.equal(Cards.cardView(card({ probe: "idle" }), null, now).mode, "reading");
assert.deepEqual(Cards.cardView(card({ probe: "reading" }), null, now), { mode: "reading", status: "Reading the stream…", tone: "", saved: null });
assert.deepEqual(Cards.cardView(card({ probe: "access", access: ["https://cdn.example/*", "http://b.example/*"] }), null, now),
  { mode: "access", status: "Allow access to cdn.example, b.example to see this video's qualities.", tone: "", saved: null });
assert.deepEqual(Cards.cardView(card({ probe: "failed", error: "This stream is protected by DRM." }), null, now),
  { mode: "failed", status: "This stream is protected by DRM.", tone: "danger", saved: null });
assert.deepEqual(Cards.cardView(card({ access: ["https://parts.example/*"] }), null, now),
  { mode: "ready", status: "This video also needs access to parts.example.", tone: "", saved: null });
assert.deepEqual(Cards.cardView(card({ error: "Download failed" }), null, now), { mode: "ready", status: "Download failed", tone: "danger", saved: null });
assert.equal(Cards.cardView(card({ starting: true, probe: "failed", error: "x" }), null, now).mode, "starting");
assert.equal(Cards.cardView(card({ private: true, probe: "idle" }), null, now).mode, "private", "A private window's stream is never read by the card");

const active = job({ bytes: 20971520, partsDone: 9, partsTotal: 24 });
assert.deepEqual(Cards.cardView(card({ probe: "failed", error: "x" }), active, now),
  { mode: "busy", status: "37% · 20.0 MiB · 0:17 left", tone: "", saved: null }, "A running download is what the card is about");
const saved = job({ state: "complete", filename: "A film 1080p.mp4", downloadId: 12, finishedAt: now - 1000 });
assert.deepEqual(Cards.cardView(card(), saved, now), { mode: "ready", status: "Saved as A film 1080p.mp4", tone: "success", saved });
assert.equal(Cards.cardView(card({ access: ["https://parts.example/*"] }), saved, now).status, "This video also needs access to parts.example.");
assert.equal(Cards.cardView(card({ private: true }), saved, now).status, "Saved as A film 1080p.mp4");
const silent = job({ state: "complete", filename: "A film.mp4", downloadId: 12, finishedAt: now - 1000, error: "This file has no sound." });
assert.deepEqual(Cards.cardView(card(), silent, now), { mode: "ready", status: "Saved as A film.mp4 · This file has no sound.", tone: "", saved: silent });
const failed = job({ state: "failed", error: "cdn.example answered HTTP 403 for a part of the stream.", finishedAt: now - 1000 });
assert.deepEqual(Cards.cardView(card(), failed, now),
  { mode: "ready", status: "cdn.example answered HTTP 403 for a part of the stream.", tone: "danger", saved: null });
assert.equal(Cards.cardView(card(), job({ state: "cancelled", finishedAt: now - 1000 }), now).status, "Download cancelled.");
assert.equal(Cards.cardView(card({ dismissed: new Set([failed.id]) }), failed, now).status, "", "A failure the user has moved on from is not repeated");
assert.equal(Cards.cardView(card(), { ...failed, finishedAt: now - 11 * 60 * 1000 }, now).status, "", "An old failure is left to the Downloads page");

const newest = job({ id: "job-00000003", createdAt: now });
const older = job({ id: "job-00000002", createdAt: now - 5000 });
const jobsByKey = Cards.latestJobs([newest, older, job({ id: "job-00000004", key: "" }), job({ id: "job-00000005", key: "abcdef0123456789", incognito: true })], false);
assert.deepEqual(Array.from(jobsByKey.keys()), [KEY]);
assert.equal(jobsByKey.get(KEY), newest, "The list is newest first; a stream shows its latest download");
assert.equal(Cards.latestJobs("nonsense", false).size, 0);

// --- A small document ----------------------------------------------------------------

class Node {
  constructor(tagName) {
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.listeners = {};
    this.textContent = "";
    this.className = "";
    this.hidden = false;
    this.disabled = false;
    this.value = "";
    this.parent = null;
  }
  append(...nodes) {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) {
    this.children = [];
    this.append(...nodes);
  }
  remove() {
    if (this.parent) {
      this.parent.children = this.parent.children.filter((child) => child !== this);
    }
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener(name, callback) { this.listeners[name] = callback; }
  click() {
    assert.equal(this.hidden || this.disabled, false, `${this.textContent} cannot be clicked now`);
    return this.listeners.click({ target: this });
  }
}

const tick = async () => {
  for (let turn = 0; turn < 12; turn += 1) {
    await Promise.resolve();
  }
};

function manager(options) {
  const settings = options || {};
  const state = {
    messages: [], permissionRequests: [], shown: [], opened: 0, order: [], jobs: settings.jobs || [],
    replies: { probe: settings.probe, start: settings.start || { ok: true, id: "job-00000001" }, cancel: { ok: true } },
    granted: settings.granted !== false,
    storageListeners: [],
    counts: []
  };
  const page = { incognito: Boolean(settings.incognito), pageUrl: PAGE, pageTitle: "Watch a film", folder: "Films" };
  const browser = {
    runtime: {
      async sendMessage(message) {
        state.messages.push(message);
        state.order.push(message.action || message.type);
        if (message.type === StreamJobs.MESSAGE && message.action === "list") {
          return { ok: true, jobs: state.jobs };
        }
        if (message.type === StreamJobs.CANCEL_MESSAGE) {
          return state.replies.cancel;
        }
        if (message.type === Cards.SERVICE_MESSAGE) {
          const reply = state.replies[message.action];
          return typeof reply === "function" ? reply(message) : reply;
        }
        if (message.type === "PERMISSION_FOLLOW_UP" && message.action === "claim") {
          return state.replies.claim || { ok: true, started: false };
        }
        return { ok: true };
      }
    },
    permissions: {
      request(details) {
        state.permissionRequests.push(details.origins);
        state.order.push("permission");
        return Promise.resolve(state.granted);
      }
    },
    downloads: {
      async show(id) {
        state.shown.push(id);
      }
    },
    storage: { onChanged: {
      addListener: (listener) => state.storageListeners.push(listener),
      removeListener: (listener) => state.storageListeners.splice(state.storageListeners.indexOf(listener), 1)
    } }
  };
  const section = new Node("section");
  section.hidden = true;
  const list = new Node("ol");
  const moreButton = new Node("button");
  const controller = Cards.create({
    browser,
    document: { createElement: (tagName) => new Node(tagName) },
    section,
    list,
    moreButton,
    context: () => page,
    openStreamPage: async () => {
      state.opened += 1;
    },
    onCount: (count) => state.counts.push(count)
  });
  const find = (node, className) => node.children.flatMap((child) => [
    ...(child.className.split(" ").includes(className) ? [child] : []), ...find(child, className)
  ]);
  const view = (index) => {
    const element = list.children[index || 0];
    const buttons = find(element, "stream-card-controls")[0].children.filter((child) => child.tagName === "BUTTON");
    return {
      element,
      mode: element.dataset.mode,
      title: find(element, "stream-card-title")[0].textContent,
      meta: find(element, "stream-card-meta")[0].textContent,
      status: find(element, "stream-card-status")[0],
      thumb: find(element, "stream-card-thumb")[0],
      select: find(element, "stream-card-quality")[0],
      progress: find(element, "stream-card-progress")[0],
      buttons: buttons.filter((button) => !button.hidden).map((button) => button.textContent),
      button: (label) => buttons.find((button) => !button.hidden && button.textContent === label)
    };
  };
  const service = (action) => state.messages.filter((message) => message.type === Cards.SERVICE_MESSAGE && message.action === action);
  return { browser, controller, list, moreButton, page, section, service, state, view };
}

const info = {
  summary: "1:36 · 2 qualities",
  durationSeconds: 96,
  covers: [Streams.streamKey(VARIANT)],
  options: [
    { label: "1080p · 5.0 Mbit/s", text: "1080p · up to 57.2 MiB", height: 1080 },
    { label: "360p · 800 kbit/s", text: "360p · up to 9.2 MiB", height: 360 }
  ]
};
const pageMedia = { title: "A Slow Summer", poster: "https://films.example/poster.jpg", durationSeconds: 95, items: [] };
const candidates = [{ url: MASTER, kind: "hls" }, { url: VARIANT, kind: "hls" }];

(async () => {
  // --- A stream becomes a card and downloads without leaving the manager ---------------

  const ui = manager({ probe: (message) => (message.url === MASTER ? { ok: true, info } : { ok: true, info: { ...info, covers: [], options: [info.options[0]] } }) });
  ui.controller.update([], null);
  assert.equal(ui.section.hidden, true, "A page without streams shows no cards");
  assert.deepEqual(ui.state.messages, [], "…and asks the background for nothing");

  ui.controller.update(candidates, pageMedia);
  assert.equal(ui.section.hidden, false);
  assert.equal(ui.view().mode, "reading");
  assert.deepEqual(ui.view().buttons, [], "Nothing can be chosen before the qualities are known");
  await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(ui.service("probe").find((message) => message.url === MASTER))), {
    type: "STREAM_SERVICE", action: "probe", incognito: false, url: MASTER, kind: "hls", pageUrl: PAGE
  });
  assert.equal(ui.controller.count(), 1, "The list behind a quality is the same video and gets no card of its own");
  assert.deepEqual(ui.state.counts, [2, 1], "The manager is told how many videos the cards stand for");
  assert.equal(ui.list.children.length, 1);
  let shown = ui.view();
  assert.equal(shown.mode, "ready");
  assert.equal(shown.title, "A Slow Summer", "The card is named after the video, not after an address");
  assert.equal(shown.meta, "1:36 · up to 1080p · cdn.example · HLS");
  assert.equal(shown.status.hidden, true);
  assert.equal(shown.thumb.children[0].attributes.src || shown.thumb.children[0].src, "https://films.example/poster.jpg");
  assert.equal(shown.thumb.children[0].referrerPolicy, "no-referrer", "Loading a poster does not tell its server which page is open");
  assert.equal(shown.select.hidden, false);
  assert.deepEqual(shown.select.children.map((option) => [option.value, option.textContent]),
    [["0", "1080p · up to 57.2 MiB"], ["1", "360p · up to 9.2 MiB"]]);
  assert.deepEqual(shown.buttons, ["Download"]);
  assert.equal(shown.progress.hidden, true);

  // The poster fails to load: the plain play mark stays.
  shown.thumb.children[0].listeners.error();
  assert.equal(shown.thumb.children.length, 0);

  shown.select.value = "1";
  ui.state.jobs = [job({ id: "job-00000001", bytes: 20971520, partsDone: 9, partsTotal: 24, createdAt: Date.now() - 10000 })];
  shown.button("Download").click();
  assert.equal(ui.view().mode, "starting");
  assert.equal(ui.view().button("Download").disabled, true, "A second click starts nothing");
  await tick();
  assert.deepEqual(ui.state.permissionRequests, [], "Nothing is asked when the sites are already allowed");
  assert.deepEqual(JSON.parse(JSON.stringify(ui.service("start"))), [{
    type: "STREAM_SERVICE", action: "start", incognito: false, url: MASTER, kind: "hls", pageUrl: PAGE,
    option: 1, pageTitle: "Watch a film", title: "A Slow Summer", folder: "Films"
  }]);
  shown = ui.view();
  assert.equal(shown.mode, "busy");
  assert.match(shown.status.textContent, /^37% · 20\.0 MiB · 0:1\d left$/);
  assert.deepEqual(shown.buttons, ["Cancel"]);
  assert.equal(shown.select.hidden, true);
  assert.equal(shown.progress.hidden, false);
  assert.equal(shown.progress.value, 0.375);
  assert.equal(shown.progress.attributes["aria-label"], "A Slow Summer: download progress");

  // The job record changes: the card follows it without being asked.
  ui.state.jobs = [job({ id: "job-00000001", state: "saving", bytes: 60000000 })];
  ui.state.storageListeners[0]({ unrelated: {} }, "local");
  await tick();
  assert.equal(ui.view().mode, "busy", "Other storage changes do not concern the cards");
  assert.match(ui.view().status.textContent, /^37%/);
  ui.state.storageListeners[0]({ [StreamJobs.SESSION_KEY]: {} }, "session");
  await tick();
  assert.equal(ui.view().status.textContent, "Saving the finished video…");
  assert.equal("value" in ui.view().progress.attributes, false);

  ui.state.jobs = [job({ id: "job-00000001", state: "complete", filename: "A Slow Summer 360p.mp4", downloadId: 31, finishedAt: Date.now() })];
  ui.state.storageListeners[0]({ [StreamJobs.HISTORY_KEY]: {} }, "local");
  await tick();
  shown = ui.view();
  assert.equal(shown.mode, "ready");
  assert.equal(shown.status.textContent, "Saved as A Slow Summer 360p.mp4");
  assert.equal(shown.status.dataset.tone, "success");
  assert.deepEqual(shown.buttons, ["Show file", "Download again"]);
  shown.button("Show file").click();
  await tick();
  assert.deepEqual(ui.state.shown, [31]);

  // Cancelling asks whoever runs the job; a job nobody runs is closed.
  ui.state.jobs = [job({ id: "job-00000002", createdAt: Date.now() })];
  await ui.controller.refreshJobs();
  await ui.view().button("Cancel").click();
  assert.deepEqual(ui.state.messages.filter((message) => message.type === StreamJobs.CANCEL_MESSAGE), [{ type: StreamJobs.CANCEL_MESSAGE, id: "job-00000002" }]);
  assert.equal(ui.state.messages.some((message) => message.action === "interrupt"), false);
  ui.state.replies.cancel = undefined;
  await ui.view().button("Cancel").click();
  assert.deepEqual(ui.state.messages.filter((message) => message.action === "interrupt"), [{ type: StreamJobs.MESSAGE, action: "interrupt", id: "job-00000002" }]);

  // A view that lists no video hides the cards and keeps what they know.
  const probes = ui.service("probe").length;
  ui.controller.suppress(true);
  assert.equal(ui.section.hidden, true);
  ui.controller.suppress(false);
  assert.equal(ui.section.hidden, false);
  ui.controller.update(candidates, pageMedia);
  await tick();
  assert.equal(ui.service("probe").length, probes, "The same streams are not read again");
  ui.controller.dispose();
  assert.equal(ui.state.storageListeners.length, 0);

  // --- A site that may not be read yet ---------------------------------------------------

  let allowed = false;
  const gated = manager({
    probe: () => (allowed ? { ok: true, info: { ...info, options: [info.options[0]] } } : { ok: true, access: ["https://cdn.example/*"] }),
    start: { ok: false, access: ["https://parts.example/*"] }
  });
  gated.controller.update([candidates[0]], null);
  await tick();
  shown = gated.view();
  assert.equal(shown.mode, "access");
  assert.equal(shown.title, "Watch a film", "Without a title of its own the video is named after its page");
  assert.equal(shown.status.textContent, "Allow access to cdn.example to see this video's qualities.");
  assert.deepEqual(shown.buttons, ["Allow access"]);
  gated.state.granted = false;
  shown.button("Allow access").click();
  await tick();
  assert.equal(gated.view().mode, "access", "Declining leaves the card as it was");
  gated.state.granted = true;
  allowed = true;
  gated.state.order.length = 0;
  gated.view().button("Allow access").click();
  assert.deepEqual(gated.state.order, ["permission"], "Firefox is asked inside the click, before anything else happens");
  await tick();
  shown = gated.view();
  assert.equal(shown.mode, "ready");
  assert.equal(shown.meta, "1:36 · cdn.example · HLS", "One quality needs no “up to”");
  assert.equal(shown.select.hidden, true, "…and no menu");

  // The video's parts turn out to be on another site.
  shown.button("Download").click();
  await tick();
  shown = gated.view();
  assert.equal(shown.status.textContent, "This video also needs access to parts.example.");
  assert.deepEqual(shown.buttons, ["Allow and download"]);
  gated.state.granted = false;
  gated.state.order.length = 0;
  const before = gated.state.messages.length;
  shown.button("Allow and download").click();
  // Firefox closes the toolbar popup while it asks: the download is handed to
  // the background first, and taken back when the answer comes.
  assert.deepEqual(gated.state.order, ["hold", "permission"]);
  await tick();
  const [hold, claim] = gated.state.messages.slice(before).filter((message) => message.type === "PERMISSION_FOLLOW_UP");
  assert.deepEqual({ ...hold, id: "" }, {
    type: "PERMISSION_FOLLOW_UP", action: "hold", id: "", origins: ["https://parts.example/*"],
    task: { kind: "stream", url: MASTER, streamKind: "hls", pageUrl: PAGE, option: 0, pageTitle: "Watch a film", title: "Watch a film", folder: "Films" }
  });
  assert.match(hold.id, /^[a-z0-9-]{8,80}$/i);
  assert.deepEqual(claim, { type: "PERMISSION_FOLLOW_UP", action: "claim", id: hold.id });
  assert.deepEqual(gated.state.permissionRequests.at(-1), ["https://parts.example/*"]);
  assert.equal(gated.service("start").length, 1, "Without access no download is asked for");
  assert.equal(gated.view().status.textContent, "Without access to parts.example this video cannot be downloaded.");
  assert.equal(gated.view().status.dataset.tone, "danger");
  gated.state.granted = true;
  gated.state.replies.start = { ok: false, error: "3 streaming downloads are already running. Wait for one to finish." };
  gated.view().button("Allow and download").click();
  await tick();
  assert.equal(gated.service("start").length, 2);
  assert.equal(gated.view().status.textContent, "3 streaming downloads are already running. Wait for one to finish.");
  assert.deepEqual(gated.view().buttons, ["Download"]);
  // The background already started it: the card does not ask again.
  gated.state.replies.claim = { ok: true, started: true };
  gated.state.replies.start = { ok: false, access: ["https://parts.example/*"] };
  gated.view().button("Download").click();
  await tick();
  gated.view().button("Allow and download").click();
  await tick();
  assert.equal(gated.service("start").length, 3, "Only the first click asked for the download itself");
  assert.equal(gated.view().status.hidden, true);
  delete gated.state.replies.claim;
  gated.state.replies.start = { ok: false, error: "Cancelled.", cancelled: true };
  gated.view().button("Download").click();
  await tick();
  assert.equal(gated.view().status.hidden, true, "A download the user cancelled is not reported as an error");

  // --- A stream that cannot be read -------------------------------------------------------

  let attempts = 0;
  const broken = manager({ probe: () => {
    attempts += 1;
    return attempts === 1 ? { ok: false, error: "This stream is protected by DRM and cannot be downloaded.", code: "drm" } : { ok: true, info };
  } });
  broken.controller.update([{ url: "https://cdn.example/d/manifest.mpd", kind: "dash" }], null);
  await tick();
  shown = broken.view();
  assert.equal(shown.mode, "failed");
  assert.equal(shown.meta, "cdn.example · DASH");
  assert.equal(shown.status.textContent, "This stream is protected by DRM and cannot be downloaded.");
  assert.deepEqual(shown.buttons, ["Try again"]);
  shown.button("Try again").click();
  await tick();
  assert.equal(broken.view().mode, "ready");
  const silent = manager({ probe: () => { throw new Error("The background page did not answer."); } });
  silent.controller.update([candidates[0]], null);
  await tick();
  assert.equal(silent.view().status.textContent, "The background page did not answer.");
  const empty = manager({ probe: { ok: true, info: { options: [] } } });
  empty.controller.update([candidates[0]], null);
  await tick();
  assert.equal(empty.view().status.textContent, "This stream could not be read.");

  // --- An address that is signed again -------------------------------------------------------

  // The page signs its addresses again and again: the card stays, a stream
  // that could not be read is tried with the new address, and the download
  // uses the newest one.
  const signed = manager({ probe: (message) => (message.url.endsWith("1") ? { ok: false, error: "Expired." } : { ok: true, info }) });
  signed.controller.update([{ url: `${MASTER}?token=1`, kind: "hls" }], null);
  await tick();
  assert.equal(signed.view().mode, "failed");
  const element = signed.view().element;
  signed.controller.update([{ url: `${MASTER}?token=2`, kind: "hls" }], null);
  await tick();
  assert.equal(signed.view().mode, "ready");
  signed.view().select.value = "1";
  signed.controller.update([{ url: `${MASTER}?token=3`, kind: "hls" }], null);
  await tick();
  assert.equal(signed.view().element, element);
  assert.equal(signed.view().select.value, "1", "The chosen quality stays chosen");
  assert.equal(signed.service("probe").length, 2, "What was read stays known");
  signed.view().button("Download").click();
  await tick();
  assert.equal(signed.service("start")[0].url, `${MASTER}?token=3`);

  // --- Private windows ----------------------------------------------------------------------

  const secret = manager({ incognito: true, probe: { ok: true, info } });
  secret.controller.update([candidates[0]], pageMedia);
  await tick();
  assert.deepEqual(secret.state.messages, [{ type: StreamJobs.MESSAGE, action: "list", incognito: true }],
    "A private window's stream is never handed to the background page");
  shown = secret.view();
  assert.equal(shown.mode, "private");
  assert.deepEqual(shown.buttons, ["Download video…"]);
  shown.button("Download video…").click();
  await tick();
  assert.equal(secret.state.opened, 1, "The Streaming video page of the private window takes over");
  assert.equal(secret.service("start").length, 0);

  // --- Many streams -----------------------------------------------------------------------

  const crowded = manager({ probe: { ok: true, info: { ...info, covers: [] } } });
  crowded.controller.update(Array.from({ length: 5 }, (_value, index) => ({ url: `https://cdn.example/${index}/master.m3u8`, kind: "hls" })), null);
  await tick();
  assert.equal(crowded.list.children.length, Cards.MAX_SHOWN);
  assert.equal(crowded.service("probe").length, Cards.MAX_SHOWN, "Only the cards on screen read their streams");
  assert.equal(crowded.moreButton.hidden, false);
  assert.equal(crowded.moreButton.textContent, "Show 2 more videos");
  crowded.moreButton.listeners.click();
  await tick();
  assert.equal(crowded.list.children.length, 5);
  assert.equal(crowded.moreButton.hidden, true);
  assert.equal(crowded.service("probe").length, 5);
  crowded.controller.update([{ url: "https://cdn.example/4/master.m3u8", kind: "hls" }, { url: "javascript:alert(1)", kind: "hls" }], null);
  assert.equal(crowded.list.children.length, 1, "Streams the page no longer has lose their cards; anything that is not a stream is dropped");
  assert.equal(crowded.moreButton.hidden, true);
  crowded.controller.update([], null);
  assert.equal(crowded.section.hidden, true);

  console.log("All stream card checks passed.");
  require("./support/finished.cjs")();
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
