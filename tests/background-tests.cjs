"use strict";

const assert = require("assert").strict;
const fs = require("fs");
const path = require("path");
const { BACKGROUND_SCRIPTS, loadBackground } = require("./support/load-background.cjs");
const Core = require("../extension/shared/core.js");
const I18n = require("../extension/shared/i18n.js");
const Ledger = require("../extension/shared/download-ledger.js");

function storageArea(initial = {}) {
  const data = { ...initial };
  return {
    data,
    async get(keys) {
      if (keys == null) {
        return { ...data };
      }
      const names = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(names.filter((name) => name in data).map((name) => [name, data[name]]));
    },
    async set(values) {
      Object.assign(data, values);
    },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        delete data[key];
      }
    }
  };
}

(async () => {
  const source = BACKGROUND_SCRIPTS.filter((file) => file === "background.js" || file.startsWith("background/"))
    .map((file) => fs.readFileSync(path.resolve(__dirname, "../extension", file), "utf8")).join("\n");
  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../extension/manifest.json"), "utf8"));
  const menuEntries = [];
  const downloadRequests = [];
  const createdTabs = [];
  const updatedTabs = [];
  const managerTabs = new Map();
  const sourceTabs = new Map();
  const tabGets = [];
  const scriptingCalls = [];
  const badgeCalls = [];
  const permissionRequests = [];
  const backgroundErrors = [];
  const fetchRequests = [];
  const fetchFixtures = new Map();
  const createdObjectUrls = [];
  const revokedObjectUrls = [];
  const createdBlobs = [];
  const local = storageArea({
    destinationFolder: "Context images/example.test",
    askForSingle: false
  });
  const session = storageArea();
  let menuClicked = null;
  const menuNotices = [];
  let commandListener = null;
  let actionClicked = null;
  let installed = null;
  let runtimeMessage = null;
  let nextManagerTabId = 181;
  let nextUuid = 1;
  let nextTimer = 1;
  let nextObjectUrl = 1;
  let activeFetches = 0;
  let maximumActiveFetches = 0;
  let nextDownloadState = "complete";
  let nextDownloadError = "";
  const timers = new Map();

  class BlobFixture {
    constructor(parts, options = {}) {
      this.parts = parts;
      this.type = options.type || "";
      createdBlobs.push(this);
    }
  }

  class AbortControllerFixture {
    constructor() {
      const listeners = new Set();
      this.signal = {
        aborted: false,
        addEventListener(type, listener) {
          if (type === "abort") {
            listeners.add(listener);
          }
        }
      };
      this.abortListeners = listeners;
    }

    abort() {
      this.signal.aborted = true;
      for (const listener of this.abortListeners) {
        listener();
      }
      this.abortListeners.clear();
    }
  }

  class URLFixture extends URL {}
  URLFixture.createObjectURL = (blob) => {
    const objectUrl = `blob:anydownload-${nextObjectUrl++}`;
    createdObjectUrls.push({ objectUrl, blob });
    return objectUrl;
  };
  URLFixture.revokeObjectURL = (objectUrl) => {
    revokedObjectUrls.push(objectUrl);
  };

  async function fetchFixture(url, options) {
    fetchRequests.push({ url, options });
    activeFetches += 1;
    maximumActiveFetches = Math.max(maximumActiveFetches, activeFetches);
    await Promise.resolve();
    activeFetches -= 1;
    const fixture = fetchFixtures.get(url);
    if (fixture instanceof Error) {
      throw fixture;
    }
    if (typeof fixture === "function") {
      return fixture(options);
    }
    if (!fixture) {
      throw new Error(`Missing fetch fixture for ${url}`);
    }
    return fixture;
  }


  const youtubeDirectUrl = "https://rr1---sn-fixture.googlevideo.com/videoplayback?itag=18&expire=9999999999&token=keep";
  const youtubeResult = {
    handled: true,
    images: [{
      url: youtubeDirectUrl,
      previewUrl: "https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg",
      filename: "Rick / Roll? - 360p.mp4",
      alt: "Fixture video — 360p",
      width: 640,
      height: 360,
      duration: 213.4,
      mimeType: "video/mp4",
      mediaType: "video",
      sourceProvider: "youtube",
      videoId: "dQw4w9WgXcQ",
      qualityLabel: "360p",
      hasAudio: true,
      itag: 18,
      kinds: ["YouTube direct file", "360p video + audio"]
    }],
    warnings: []
  };
  const collector = function contextCollectorFixture() {};
  const youtubeCollector = async function youtubeContextCollectorFixture() {
    return youtubeResult;
  };
  const instagramDirectUrl = "https://scontent.cdninstagram.com/o1/v/t16/reel.mp4?token=keep";
  const instagramResult = {
    handled: true,
    images: [{
      url: instagramDirectUrl,
      previewUrl: "https://scontent.cdninstagram.com/o1/v/t51/reel.jpg",
      alt: "Fixture reel",
      width: 1080,
      height: 1920,
      duration: 12.5,
      mimeType: "video/mp4",
      mediaType: "video",
      sourceProvider: "instagram",
      kinds: ["Instagram reel video"]
    }],
    warnings: []
  };
  const instagramCollector = async function instagramContextCollectorFixture() {
    return instagramResult;
  };
  const InstagramFixture = {
    isInstagramUrl(value) {
      try {
        return new URL(value).hostname === "www.instagram.com";
      } catch (_error) {
        return false;
      }
    },
    collectFromPage: instagramCollector
  };
  const browser = {
    action: {
      onClicked: {
        addListener(listener) {
          actionClicked = listener;
        }
      },
      async setBadgeBackgroundColor(details) {
        badgeCalls.push({ type: "color", details });
      },
      async setBadgeText(details) {
        badgeCalls.push({ type: "text", details });
      }
    },
    downloads: {
      onChanged: { addListener() {} },
      async download(details) {
        downloadRequests.push(details);
        return 91;
      },
      async search() {
        const item = { id: 91, state: nextDownloadState, error: nextDownloadError };
        nextDownloadState = "complete";
        nextDownloadError = "";
        return [item];
      }
    },
    menus: {
      create(details, callback) {
        menuEntries.push(details);
        if (callback) {
          callback();
        }
        return details.id;
      },
      onClicked: {
        addListener(listener) {
          menuClicked = listener;
        }
      },
      async removeAll() {}
    },
    commands: { onCommand: { addListener(listener) { commandListener = listener; } } },
    notifications: {
      async create(id, details) {
        if (id === "anydownload-menu-error") menuNotices.push([details.title, details.message]);
      }
    },
    runtime: {
      lastError: null,
      getURL(relativePath) {
        return `moz-extension://fixture/${relativePath}`;
      },
      onInstalled: {
        addListener(listener) {
          installed = listener;
        }
      },
      onMessage: {
        addListener(listener) {
          // Messages come from the manager page unless a check says otherwise.
          runtimeMessage = (message, sender = { url: "moz-extension://fixture/popup/popup.html" }) =>
            listener(message, sender);
        }
      }
    },
    permissions: {
      async request(details) {
        permissionRequests.push(details);
        return true;
      }
    },
    scripting: {
      async executeScript(details) {
        scriptingCalls.push(details);
        if (details.func === instagramCollector) {
          return [{ frameId: 0, result: instagramResult }];
        }
        if (details.func === youtubeCollector) {
          return [{
            frameId: 0,
            result: youtubeResult
          }];
        }
        if (details.args && details.args[0] && details.args[0].targetElementId === 75) {
          return [{ frameId: 0, result: { images: [] } }];
        }
        if (details.args && details.args[0] && details.args[0].targetElementId === 74) {
          return [{
            frameId: 0,
            result: {
              images: [{
                url: "https://media.example.test/direct/feature.mp4?token=keep",
                previewUrl: "https://example.test/posters/feature.jpg",
                alt: "Context video",
                width: 1920,
                height: 1080,
                duration: 91.5,
                mimeType: "video/mp4",
                mediaType: "video",
                kinds: ["Video"]
              }]
            }
          }];
        }
        return [{
          frameId: 0,
          result: {
            images: [{
              url: "https://cdn.example.test/full/photo.jpg",
              previewUrl: "https://example.test/thumb/photo.jpg",
              alt: "Context photo",
              width: 2400,
              height: 1600,
              kinds: ["Full-size image"]
            }]
          }
        }];
      }
    },
    storage: { local, session },
    tabs: {
      async get(tabId) {
        tabGets.push(tabId);
        const tab = sourceTabs.get(tabId) || managerTabs.get(tabId);
        if (!tab) {
          throw new Error("Source tab is stale");
        }
        return tab;
      },
      async create(details) {
        createdTabs.push(details);
        const tab = {
          id: nextManagerTabId++, ...details,
          incognito: [...sourceTabs.values()].some((sourceTab) =>
            sourceTab.windowId === details.windowId && sourceTab.incognito)
        };
        managerTabs.set(tab.id, tab);
        return tab;
      },
      async update(tabId, details) {
        const tab = managerTabs.get(tabId);
        if (!tab) {
          throw new Error("Manager tab is stale");
        }
        updatedTabs.push({ tabId, details });
        Object.assign(tab, details);
        return tab;
      }
    }
  };

  const globals = {
    AbortController: AbortControllerFixture,
    Blob: BlobFixture,
    URL: URLFixture,
    clearTimeout(timerId) {
      timers.delete(timerId);
    },
    console: {
      error(...args) {
        backgroundErrors.push(args);
      }
    },
    crypto: { randomUUID: () => `00000000-0000-4000-8000-${String(nextUuid++).padStart(12, "0")}` },
    fetch: fetchFixture,
    setTimeout(callback, delay) {
      const timerId = nextTimer++;
      timers.set(timerId, { callback, delay });
      return timerId;
    }
  };
  // The page collectors run in the source tab; here they are fixtures whose
  // results the checks know. Cloud sync has a message listener of its own.
  const overrides = {
    ImageDownloaderCollector: collector,
    ImageDownloaderInstagram: InstagramFixture,
    AnyDownloadYouTubeCollector: youtubeCollector,
    AnyDownloadCloudRuntime: null
  };
  const startBackground = (backgroundBrowser, extra = {}) => loadBackground({
    browser: backgroundBrowser,
    globals: { ...globals, ...(extra.globals || {}) },
    overrides: { ...overrides, ...(extra.overrides || {}) }
  });
  startBackground(browser);

  assert.equal(manifest.action.default_popup, "popup/popup.html", "Toolbar clicks must open the compact popup");
  assert.doesNotMatch(source, /browser\.windows\.(?!getAll\b|onRemoved\b)/,
    "Media lists must use normal browser tabs; windows are only watched for the last private one closing");
  assert.equal(menuEntries.length, 0, "MV3 menus must be created from runtime.onInstalled");
  assert.equal(typeof installed, "function");
  await installed();
  assert.equal(menuEntries.length, 6);
  assert.equal(menuEntries[0].id, "anydownload-image-actions");
  assert.deepEqual(
    menuEntries.map((entry) => entry.title),
    ["AnyDownload", "Download media", "Preview media", "Ignore media on this site", undefined, "Open media list…"]
  );
  assert.ok(menuEntries.every((entry) => entry.contexts.includes("image")));
  assert.ok(menuEntries.every((entry) => entry.contexts.includes("video")));
  assert.equal(actionClicked, null, "A default popup suppresses action.onClicked, so the listener must not be registered");
  assert.equal(typeof menuClicked, "function");
  assert.equal(typeof runtimeMessage, "function");

  const contextInfo = {
    frameId: 0,
    pageUrl: "https://example.test/gallery",
    srcUrl: "https://example.test/thumb/photo.jpg",
    targetElementId: 73
  };
  const tab = {
    id: 41,
    incognito: false,
    url: contextInfo.pageUrl,
    windowId: 7
  };
  sourceTabs.set(tab.id, tab);

  await menuClicked({ ...contextInfo, menuItemId: "anydownload-download-image" }, tab);
  assert.equal(scriptingCalls.length, 1);
  assert.equal(scriptingCalls[0].func, collector);
  assert.equal(scriptingCalls[0].args[0].targetElementId, 73);
  assert.equal(downloadRequests.length, 1);
  assert.equal(downloadRequests[0].url, "https://cdn.example.test/full/photo.jpg");
  assert.equal(downloadRequests[0].filename, "Context images/example.test/0001-photo.jpg", "The default filename template applies");

  await menuClicked({ ...contextInfo, menuItemId: "anydownload-ignore-image" }, tab);
  const ignoredKeys = Object.keys(local.data).filter((key) => key.startsWith("ignoredImage:"));
  assert.equal(ignoredKeys.length, 1);
  assert.ok(ignoredKeys[0].includes(encodeURIComponent("https://example.test")));
  assert.ok(ignoredKeys[0].endsWith(Core.ignoreKeyForUrl("https://cdn.example.test/full/photo.jpg")));

  // With storage.getKeys, ignore-rule eviction must not read every stored
  // record (galleries, queue and ledger) through get(null).
  const originalLocalGet = local.get;
  const localGetQueries = [];
  local.data["ignoredImage:https%3A%2F%2Fother.test:old"] = 1;
  const scriptingBeforeKeyedIgnore = scriptingCalls.length;
  local.getKeys = async () => Object.keys(local.data);
  local.get = async (keys) => {
    localGetQueries.push(keys);
    return originalLocalGet.call(local, keys);
  };
  try {
    await menuClicked({ ...contextInfo, menuItemId: "anydownload-ignore-image" }, tab);
  } finally {
    local.get = originalLocalGet;
    delete local.getKeys;
    delete local.data["ignoredImage:https%3A%2F%2Fother.test:old"];
    // Keep the later context-menu assertions independent of this extra click.
    scriptingCalls.length = scriptingBeforeKeyedIgnore;
  }
  assert.ok(localGetQueries.every((keys) => keys != null), "Ignore rules must not read all of storage when keys can be listed");
  assert.ok(localGetQueries.some((keys) => Array.isArray(keys) &&
    keys.length === 2 && keys.every((key) => key.startsWith("ignoredImage:"))));
  assert.equal(Object.keys(local.data).filter((key) => key.startsWith("ignoredImage:")).length, 1);

  await menuClicked({ ...contextInfo, menuItemId: "anydownload-preview-image" }, tab);
  assert.equal(createdTabs.length, 1);
  assert.match(createdTabs[0].url, /^moz-extension:\/\/fixture\/preview\/preview\.html\?id=/);
  assert.equal(createdTabs[0].windowId, 7);
  const previewKeys = Object.keys(session.data).filter((key) => key.startsWith("imagePreview:"));
  assert.equal(previewKeys.length, 1);
  assert.equal(session.data[previewKeys[0]].url, "https://cdn.example.test/full/photo.jpg");
  assert.equal(session.data[previewKeys[0]].sourceUrl, tab.url);
  assert.equal(session.data[previewKeys[0]].sourceTabId, tab.id);

  const videoContextInfo = {
    ...contextInfo,
    mediaType: "video",
    srcUrl: "https://example.test/player/opaque-source",
    targetElementId: 74
  };
  await menuClicked({ ...videoContextInfo, menuItemId: "anydownload-download-image" }, tab);
  assert.equal(scriptingCalls.length, 4);
  assert.equal(scriptingCalls[3].args[0].targetElementId, 74);
  assert.equal(downloadRequests.length, 2);
  assert.equal(
    downloadRequests[1].url,
    "https://media.example.test/direct/feature.mp4?token=keep",
    "A context video download must preserve the exposed direct URL"
  );
  assert.equal(downloadRequests[1].filename, "Context images/example.test/0001-feature.mp4");

  await menuClicked({ ...videoContextInfo, menuItemId: "anydownload-preview-image" }, tab);
  assert.equal(createdTabs.length, 2);
  const videoPreviewKeys = Object.keys(session.data)
    .filter((key) => key.startsWith("imagePreview:"))
    .filter((key) => session.data[key].mediaType === "video");
  assert.equal(videoPreviewKeys.length, 1);
  const videoPreview = session.data[videoPreviewKeys[0]];
  assert.equal(videoPreview.url, "https://media.example.test/direct/feature.mp4?token=keep");
  assert.equal(videoPreview.previewUrl, "https://example.test/posters/feature.jpg");
  assert.equal(videoPreview.duration, 91.5);
  assert.equal(videoPreview.mediaType, "video");

  const instagramTab = {
    id: 46,
    incognito: false,
    url: "https://www.instagram.com/reel/AbCdEfGhIJK/",
    title: "Fixture reel • Instagram",
    windowId: 7
  };
  const instagramContextInfo = {
    frameId: 0,
    pageUrl: instagramTab.url,
    mediaType: "video",
    srcUrl: "blob:https://www.instagram.com/page-owned-player-source",
    targetElementId: 77
  };
  const callsBeforeInstagram = scriptingCalls.length;
  const downloadsBeforeInstagram = downloadRequests.length;
  await menuClicked({
    ...instagramContextInfo,
    menuItemId: "anydownload-download-image"
  }, instagramTab);
  assert.equal(scriptingCalls.length, callsBeforeInstagram + 1);
  assert.equal(scriptingCalls[callsBeforeInstagram].func, instagramCollector);
  assert.equal(scriptingCalls[callsBeforeInstagram].world, "MAIN");
  assert.equal(downloadRequests.length, downloadsBeforeInstagram + 1);
  assert.equal(downloadRequests[downloadsBeforeInstagram].url, instagramDirectUrl);
  assert.equal(
    JSON.stringify(downloadRequests[downloadsBeforeInstagram].headers),
    JSON.stringify([{ name: "Referer", value: "https://www.instagram.com/" }])
  );

  const youtubeTab = {
    id: 45,
    incognito: false,
    url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    title: "Fixture video - YouTube",
    windowId: 7
  };
  sourceTabs.set(youtubeTab.id, youtubeTab);
  const youtubeContextInfo = {
    frameId: 0,
    pageUrl: youtubeTab.url,
    mediaType: "video",
    srcUrl: "blob:https://www.youtube.com/page-owned-player-source",
    targetElementId: 76
  };
  const callsBeforeYouTube = scriptingCalls.length;
  const downloadsBeforeYouTube = downloadRequests.length;
  await menuClicked({
    ...youtubeContextInfo,
    menuItemId: "anydownload-download-image"
  }, youtubeTab);
  assert.equal(scriptingCalls.length, callsBeforeYouTube + 1);
  assert.equal(scriptingCalls[callsBeforeYouTube].func, youtubeCollector);
  assert.equal(scriptingCalls[callsBeforeYouTube].target.tabId, youtubeTab.id);
  assert.equal(scriptingCalls[callsBeforeYouTube].target.frameIds, undefined);
  assert.equal(scriptingCalls[callsBeforeYouTube].args[0].includeVideoOnly, false);
  assert.equal(downloadRequests.length, downloadsBeforeYouTube + 1);
  assert.equal(
    JSON.stringify(permissionRequests[permissionRequests.length - 1]),
    JSON.stringify({ origins: ["https://www.youtube.com/*"] })
  );
  assert.equal(downloadRequests[downloadsBeforeYouTube].url, youtubeDirectUrl);
  assert.equal(
    downloadRequests[downloadsBeforeYouTube].filename,
    "Context images/example.test/0001-Rick _ Roll_ - 360p.mp4",
    "The specialized YouTube filename must survive validation and reach the download path"
  );
  const tabsBeforeYouTubePreview = createdTabs.length;
  await menuClicked({
    ...youtubeContextInfo,
    menuItemId: "anydownload-preview-image"
  }, youtubeTab);
  assert.equal(createdTabs.length, tabsBeforeYouTubePreview + 1);
  const youtubeCalls = scriptingCalls.slice(callsBeforeYouTube);
  assert.equal(youtubeCalls.length, 2);
  assert.ok(
    youtubeCalls.every((call) => call.func === youtubeCollector),
    "A successful YouTube collection must not fall back to the generic blob collector"
  );
  const youtubePreview = Object.values(session.data).find((value) =>
    value && value.url === youtubeDirectUrl
  );
  assert.ok(youtubePreview, "The direct YouTube file must be stored for preview");
  assert.equal(youtubePreview.name, "Rick _ Roll_ - 360p.mp4");
  assert.equal(youtubePreview.previewUrl, "https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg");
  assert.equal(youtubePreview.duration, 213.4);
  assert.equal(youtubePreview.mediaType, "video");

  // A Picazor thumbnail or poster stands for its original, wherever the page
  // shows it. The ledger knows it by the collector's identity, as the manager does.
  const picazorTab = {
    id: 46, incognito: false, url: "https://picazor.com/uk/creator-1", title: "Creator - Picazor", windowId: 7
  };
  sourceTabs.set(picazorTab.id, picazorTab);
  const uploads = "https://picazor.com/uploads/o26/creator/abc";
  const callsBeforePicazor = scriptingCalls.length;
  for (const [name, original] of [["300px_f1.jpg", "f1.jpg"], ["300px_v1.mp4.jpg", "v1.mp4"]]) {
    await menuClicked({
      frameId: 0, pageUrl: picazorTab.url, mediaType: "image", srcUrl: `${uploads}/${name}`,
      menuItemId: "anydownload-download-image"
    }, picazorTab);
    const request = downloadRequests[downloadRequests.length - 1];
    assert.equal(request.url, `${uploads}/${original}`);
    assert.ok(request.filename.endsWith(original), request.filename);
    const recorded = JSON.stringify(local.data);
    const fingerprint = Ledger.mediaFingerprint({ url: request.url, identityKey: `picazor:/uploads/o26/creator/abc/${original}` });
    assert.notEqual(fingerprint, Ledger.mediaFingerprint({ url: request.url }));
    assert.ok(recorded.includes(fingerprint), `${original} is recorded under its identity`);
  }
  assert.equal(scriptingCalls.length, callsBeforePicazor, "The thumbnail's address is enough");

  const downloadsBeforeManifest = downloadRequests.length;
  const scriptingBeforeManifest = scriptingCalls.length;
  const queueStateBeforeManifest = local.data["downloadQueueState:v1"];
  const hlsContextInfo = {
    ...contextInfo,
    mediaType: "video",
    srcUrl: "https://media.example.test/streams/feature.m3u8?token=keep",
    targetElementId: 75
  };
  await menuClicked({ ...hlsContextInfo, menuItemId: "anydownload-download-image" }, tab);
  assert.equal(scriptingCalls.length, scriptingBeforeManifest + 1);
  assert.equal(
    downloadRequests.length,
    downloadsBeforeManifest,
    "An HLS context URL must not start a native download"
  );
  assert.deepEqual(
    local.data["downloadQueueState:v1"],
    queueStateBeforeManifest,
    "An HLS context URL must not change durable queue storage"
  );
  assert.ok(
    backgroundErrors.some((args) =>
      args.some((value) => /streaming manifest, not a standalone video file/i.test(
        value && value.message ? value.message : String(value)
      ))
    ),
    "The rejected HLS context must explain that a manifest is not a standalone file"
  );
  assert.ok(badgeCalls.some((call) => call.type === "text" && call.details.text === "!"));

  assert.deepEqual(menuNotices, [["AnyDownload", "This player exposes a streaming manifest, not a standalone video file."]],
    "The menu has no page of its own, so a notification gives the reason");

  // A Bunkr album shows small previews; saving one instead of the file would
  // look like a finished download. Previewing it is fine.
  const bunkrTab = { ...tab, id: 47, url: "https://bunkr.cr/a/AbCd1234", title: "Album" };
  sourceTabs.set(bunkrTab.id, bunkrTab);
  const bunkrThumbnail = { ...contextInfo, pageUrl: bunkrTab.url, srcUrl: "https://static.scdn.st/3f2a/thumbs/photo-1.png" };
  await menuClicked({ ...bunkrThumbnail, menuItemId: "anydownload-download-image" }, bunkrTab);
  assert.equal(downloadRequests.length, downloadsBeforeManifest);
  assert.match(menuNotices[1][1], /only Bunkr's small preview/);
  await menuClicked({ ...bunkrThumbnail, menuItemId: "anydownload-preview-image" }, bunkrTab);
  assert.equal(menuNotices.length, 2);

  const tabsBeforeManager = createdTabs.length;
  const openResult = await runtimeMessage({
    type: "OPEN_MANAGER_TAB",
    sourceTabId: tab.id
  });
  assert.equal(openResult.ok, true);
  assert.deepEqual(tabGets, [41]);
  assert.equal(createdTabs.length, tabsBeforeManager + 1);
  const firstManagerTab = createdTabs[tabsBeforeManager];
  assert.equal(firstManagerTab.active, true);
  assert.equal(firstManagerTab.windowId, 7);
  const firstManagerUrl = new URL(firstManagerTab.url);
  assert.equal(firstManagerUrl.pathname, "/popup/popup.html");
  assert.equal(firstManagerUrl.searchParams.get("sourceTabId"), "41");
  assert.ok(firstManagerUrl.searchParams.get("launch"));
  assert.deepEqual([...firstManagerUrl.searchParams.keys()].sort(), ["launch", "sourceTabId"]);
  assert.ok(!firstManagerTab.url.includes("example.test"), "Manager URLs must not expose source page data");
  const normalManager = session.data["imageManagerTab:normal"];
  assert.equal(normalManager.tabId, openResult.tabId);

  await menuClicked({ ...contextInfo, menuItemId: "anydownload-open-popup" }, tab);
  assert.equal(createdTabs.length, tabsBeforeManager + 1, "The context menu must reuse the current window's media tab");
  assert.equal(updatedTabs.length, 1);
  assert.equal(updatedTabs[0].tabId, normalManager.tabId);
  assert.equal(updatedTabs[0].details.active, true);
  const reusedManagerUrl = new URL(updatedTabs[0].details.url);
  assert.equal(reusedManagerUrl.searchParams.get("sourceTabId"), "41");
  assert.notEqual(
    reusedManagerUrl.searchParams.get("launch"),
    firstManagerUrl.searchParams.get("launch"),
    "Every launch must reload the manager with a unique URL"
  );
  assert.ok(badgeCalls.some((call) => call.type === "text" && call.details.text === "✓"));

  const reopenedResult = await runtimeMessage({
    type: "OPEN_MANAGER_TAB",
    sourceTabId: tab.id,
    collectGallery: true
  });
  assert.equal(reopenedResult.ok, true);
  assert.equal(reopenedResult.reused, true);
  assert.equal(createdTabs.length, tabsBeforeManager + 1);
  const reopenedManagerUrl = new URL(updatedTabs[1].details.url);
  assert.equal(reopenedManagerUrl.searchParams.get("sourceTabId"), "41");
  assert.equal(reopenedManagerUrl.searchParams.get("collect"), "1");
  assert.equal(reopenedManagerUrl.searchParams.get("pages"), null);
  assert.notEqual(reopenedManagerUrl.searchParams.get("launch"), reusedManagerUrl.searchParams.get("launch"));

  const privateTab = {
    id: 42,
    incognito: true,
    url: "https://private.example.test/gallery",
    windowId: 8
  };
  sourceTabs.set(privateTab.id, privateTab);
  const privateOpenResult = await runtimeMessage({
    type: "OPEN_MANAGER_TAB",
    sourceTabId: privateTab.id
  });
  assert.equal(privateOpenResult.ok, true);
  assert.equal(createdTabs.length, tabsBeforeManager + 2, "Private browsing needs a separate media tab");
  const privateManagerTab = createdTabs[tabsBeforeManager + 1];
  assert.equal(privateManagerTab.windowId, 8);
  const privateManagerUrl = new URL(privateManagerTab.url);
  assert.equal(privateManagerUrl.searchParams.get("sourceTabId"), "42");
  assert.ok(!privateManagerTab.url.includes("private.example.test"));
  const privateManager = session.data["imageManagerTab:private"];
  assert.notEqual(privateManager.tabId, normalManager.tabId);

  managerTabs.delete(normalManager.tabId);
  const replacementTab = { ...tab, id: 43 };
  sourceTabs.set(replacementTab.id, replacementTab);
  await runtimeMessage({ type: "OPEN_MANAGER_TAB", sourceTabId: replacementTab.id });
  assert.equal(createdTabs.length, tabsBeforeManager + 3, "A closed tab must be replaced cleanly");
  assert.equal(new URL(createdTabs[tabsBeforeManager + 2].url).searchParams.get("sourceTabId"), "43");

  const otherWindowSource = { ...tab, id: 44, windowId: 9 };
  sourceTabs.set(otherWindowSource.id, otherWindowSource);
  await runtimeMessage({ type: "OPEN_MANAGER_TAB", sourceTabId: otherWindowSource.id });
  assert.equal(createdTabs.length, tabsBeforeManager + 4, "Open in the source window instead of activating a tab in another window");
  assert.equal(createdTabs[tabsBeforeManager + 3].windowId, 9);

  const navigatedTab = managerTabs.get(session.data["imageManagerTab:normal"].tabId);
  navigatedTab.url = "https://example.test/user-navigation";
  await runtimeMessage({ type: "OPEN_MANAGER_TAB", sourceTabId: otherWindowSource.id });
  assert.equal(createdTabs.length, tabsBeforeManager + 5, "Do not replace a tab the user navigated away from");
  assert.equal(navigatedTab.url, "https://example.test/user-navigation");

  session.data["imageManagerTab:normal"] = privateManager;
  await runtimeMessage({ type: "OPEN_MANAGER_TAB", sourceTabId: tab.id });
  assert.equal(createdTabs.length, tabsBeforeManager + 6, "A mismatched private tab must not be reused");
  assert.equal(managerTabs.get(privateManager.tabId).url, privateManagerTab.url);

  const tabsBeforeInvalidRequests = createdTabs.length;
  const invalidResult = await runtimeMessage({
    type: "OPEN_MANAGER_TAB",
    sourceTabId: "41"
  });
  assert.equal(invalidResult.ok, false);
  assert.match(invalidResult.error, /invalid/i);
  assert.equal(createdTabs.length, tabsBeforeInvalidRequests);

  const staleResult = await runtimeMessage({
    type: "OPEN_MANAGER_TAB",
    sourceTabId: 999
  });
  assert.equal(staleResult.ok, false);
  assert.match(staleResult.error, /stale/i);
  assert.equal(createdTabs.length, tabsBeforeInvalidRequests);

  // Keyboard shortcuts: the manager tab for the active tab, and Downloads.
  const tabsBeforeShortcuts = createdTabs.length;
  const updatesBeforeShortcuts = updatedTabs.length;
  await commandListener("open-manager", tab);
  assert.equal(createdTabs.length + updatedTabs.length, tabsBeforeShortcuts + updatesBeforeShortcuts + 1,
    "The media manager shortcut opens or reuses one manager tab");
  const shortcutManager = updatedTabs.length > updatesBeforeShortcuts
    ? updatedTabs.at(-1).details.url
    : createdTabs.at(-1).url;
  assert.equal(new URL(shortcutManager).searchParams.get("sourceTabId"), String(tab.id));
  await commandListener("open-downloads", tab);
  assert.equal(createdTabs.at(-1).url, "moz-extension://fixture/history/history.html", "The Downloads shortcut opens Downloads");
  assert.equal(commandListener("unknown-command", tab), undefined);

  assert.equal(runtimeMessage({ type: "DOWNLOAD_SETTINGS", action: "get" }, { url: "https://example.test/", tab: { id: 41 } }),
    undefined, "A content script gets no answer from the router");
  assert.equal(runtimeMessage({ type: "DOWNLOAD_SETTINGS", action: "get" }, null), undefined);

  // The "replace the existing file" preference is stored for queue downloads.
  const replaceExisting = await runtimeMessage({
    type: "DOWNLOAD_SETTINGS",
    action: "set",
    settings: { conflictAction: "overwrite" }
  });
  assert.equal(replaceExisting.ok, true);
  assert.equal(local.data["downloadSettings:v1"].conflictAction, "overwrite");
  await runtimeMessage({
    type: "DOWNLOAD_SETTINGS",
    action: "set",
    settings: { conflictAction: "uniquify" }
  });
  assert.equal((await runtimeMessage({ type: "DOWNLOAD_ARCHIVE", folder: "Archive", items: [] })), undefined,
    "The background builds no ZIP archives: the archive page does");

  let androidInstalled = null;
  const browserWithoutMenus = {
    ...browser,
    menus: undefined,
    runtime: {
      ...browser.runtime,
      onInstalled: {
        addListener(listener) {
          androidInstalled = listener;
        }
      }
    }
  };
  assert.doesNotThrow(() => startBackground(browserWithoutMenus));
  assert.equal(typeof androidInstalled, "function");
  await androidInstalled();

  // The menu titles follow Firefox's language. Firefox keeps the menus of a
  // non-persistent background between sessions, so they are rebuilt on every
  // browser start: that is when a changed language takes effect.
  const ukrainianMenus = [];
  let ukrainianMenuRemovals = 0;
  let ukrainianInstalled = null;
  let ukrainianStartup = null;
  const ukrainianBrowser = {
    ...browser,
    menus: {
      ...browser.menus,
      create(details, callback) {
        ukrainianMenus.push(details);
        if (callback) {
          callback();
        }
        return details.id;
      },
      async removeAll() {
        ukrainianMenuRemovals += 1;
        ukrainianMenus.length = 0;
      }
    },
    runtime: {
      ...browser.runtime,
      onInstalled: {
        addListener(listener) {
          ukrainianInstalled = listener;
        }
      },
      onStartup: {
        addListener(listener) {
          ukrainianStartup = listener;
        }
      }
    }
  };
  startBackground(ukrainianBrowser, { overrides: {
    AnyDownloadI18n: I18n.create({
      language: "uk",
      locales: {
        uk: {
          strings: {
            "Download media": "Завантажити медіа",
            "Preview media": "Попередній перегляд медіа",
            "Ignore media on this site": "Ігнорувати медіа на цьому сайті",
            "Open media list…": "Відкрити список медіа…"
          }
        }
      }
    })
  } });
  const ukrainianTitles = [
    "AnyDownload",
    "Завантажити медіа",
    "Попередній перегляд медіа",
    "Ігнорувати медіа на цьому сайті",
    undefined,
    "Відкрити список медіа…"
  ];
  assert.equal(ukrainianMenus.length, 0, "Menus are still created from events only");
  await ukrainianInstalled();
  assert.deepEqual(ukrainianMenus.map((entry) => entry.title), ukrainianTitles);
  assert.deepEqual(ukrainianMenus.map((entry) => entry.id), menuEntries.slice(0, 6).map((entry) => entry.id),
    "Translating a title must not change the menu identifiers");
  assert.equal(typeof ukrainianStartup, "function");
  const removalsBeforeStartup = ukrainianMenuRemovals;
  await ukrainianStartup();
  assert.equal(ukrainianMenuRemovals, removalsBeforeStartup + 1, "A browser start replaces the stored menus");
  assert.deepEqual(ukrainianMenus.map((entry) => entry.title), ukrainianTitles);

  // Firefox closes the toolbar popup when it shows a permission prompt. The
  // popup hands what it meant to do to the background first, which does it
  // once the access is granted, unless the popup took it back.
  {
    const listeners = [];
    const allowed = new Set();
    const opened = [];
    const started = [];
    const followTimers = [];
    const held = storageArea();
    const queueArea = storageArea();
    let granted = null;
    const followBrowser = {
      ...browser,
      runtime: { ...browser.runtime, onMessage: { addListener: (listener) => listeners.push(listener) } },
      permissions: {
        ...browser.permissions,
        onAdded: { addListener: (listener) => { granted = listener; } },
        async contains({ origins }) { return origins.every((origin) => allowed.has(origin)); }
      },
      storage: { local: queueArea, session: held },
      tabs: { ...browser.tabs, async create(details) { opened.push(details); return { id: 900 + opened.length, ...details }; } }
    };
    startBackground(followBrowser, {
      overrides: {
        AnyDownloadStreamService: {
          MESSAGE: "STREAM_SERVICE",
          background: () => ({ async start(message) { started.push(message); return { ok: true, id: "job-1" }; } })
        }
      },
      globals: {
        setTimeout(callback, delay) {
          followTimers.push({ callback, delay });
          return followTimers.length;
        }
      }
    });
    assert.equal(typeof granted, "function", "permissions.onAdded is listened to from the top level");
    const popup = { url: "moz-extension://fixture/popup/popup.html" };
    // Replies come from the background's own realm.
    const ask = async (message, sender = popup) => {
      for (const listener of listeners) {
        const reply = listener(message, sender);
        if (reply !== undefined) return JSON.parse(JSON.stringify(await reply));
      }
      return undefined;
    };
    const settle = async () => {
      for (const timer of followTimers.splice(0).filter((entry) => entry.delay === 1500)) timer.callback();
      for (let index = 0; index < 20; index += 1) await new Promise((resolve) => setImmediate(resolve));
    };
    const CDN = "https://cdn.example.test/*";
    const items = [{ url: "https://cdn.example.test/a.jpg", filename: "a.jpg" }];
    const archive = { kind: "archive", folder: "Pictures", pageTitle: "Gallery", pageUrl: "https://example.test/g", windowId: 3, items };
    const hold = (id, origins, task, sender) => ask({ type: "PERMISSION_FOLLOW_UP", action: "hold", id, origins, task }, sender);
    const claim = (id) => ask({ type: "PERMISSION_FOLLOW_UP", action: "claim", id });

    for (const [sender, id, origins, task] of [
      [{ url: "https://evil.example/" }, "hold-0001", [CDN], archive],
      [{ ...popup, tab: { incognito: true } }, "hold-0001", [CDN], archive],
      [popup, "bad id!", [CDN], archive],
      [popup, "hold-0001", ["<all_urls>"], archive],
      [popup, "hold-0001", [], archive],
      [popup, "hold-0001", [CDN], { ...archive, folder: "../outside" }],
      [popup, "hold-0001", [CDN], { ...archive, items: [] }],
      [popup, "hold-0001", [CDN], { ...archive, kind: "script" }],
      [popup, "hold-0001", [CDN], { kind: "upload", connectionId: "not-a-uuid", items }],
      [popup, "hold-0001", [CDN], { kind: "stream", url: "https://cdn.example.test/v.m3u8", streamKind: "rtmp", option: 0 }]
    ]) {
      // A web page gets no answer at all; the router answers extension pages only.
      assert.deepEqual(await hold(id, origins, task, sender), sender.url.startsWith("moz-extension:") ? { ok: false } : undefined);
    }
    assert.deepEqual(held.data, {}, "Nothing invalid or from elsewhere is kept");

    // The popup closed: the archive starts when the access is granted.
    assert.deepEqual(await hold("hold-0001", [CDN], archive), { ok: true });
    granted({ origins: ["https://other.example.test/*"] });
    await settle();
    assert.equal(opened.length, 0, "Access to another site does not start it");
    allowed.add(CDN);
    granted({ origins: [CDN] });
    await settle();
    assert.equal(opened.length, 1);
    const job = new URL(opened[0].url).searchParams.get("job");
    assert.equal(opened[0].url, `moz-extension://fixture/archive/archive.html?job=${job}`);
    assert.equal(opened[0].windowId, 3);
    const request = held.data[`archiveJobRequest:${job}`];
    assert.deepEqual(JSON.parse(JSON.stringify({ ...request, createdAt: 0 })), {
      createdAt: 0, folder: "Pictures", incognito: false, pageTitle: "Gallery", pageUrl: "https://example.test/g", items
    });
    assert.deepEqual(await claim("hold-0001"), { ok: true, started: true }, "A page that is still open does not start it again");
    assert.deepEqual(await claim("hold-0001"), { ok: true, started: false });

    // A page that is still open takes its download back before the grace period ends.
    assert.deepEqual(await hold("hold-0002", [CDN], {
      kind: "stream", url: "https://cdn.example.test/v.m3u8", streamKind: "hls", option: 1, pageUrl: "https://example.test/w",
      pageTitle: "Watch", title: "A film", folder: "Films"
    }), { ok: true });
    granted({ origins: [CDN] });
    assert.deepEqual(await claim("hold-0002"), { ok: true, started: false });
    await settle();
    assert.equal(started.length, 0);
    assert.deepEqual(await hold("hold-0003", [CDN], {
      kind: "stream", url: "https://cdn.example.test/v.m3u8", streamKind: "hls", option: 1, pageUrl: "https://example.test/w",
      pageTitle: "Watch", title: "A film", folder: "Films"
    }), { ok: true });
    granted({ origins: [CDN] });
    await settle();
    assert.deepEqual(JSON.parse(JSON.stringify(started)), [{
      type: "STREAM_SERVICE", action: "start", incognito: false, url: "https://cdn.example.test/v.m3u8", kind: "hls",
      pageUrl: "https://example.test/w", option: 1, pageTitle: "Watch", title: "A film", folder: "Films"
    }]);

    // An upload waits for every site it needs.
    const uploadOrigins = ["http://192.168.0.103/*", CDN];
    assert.deepEqual(await hold("hold-0004", uploadOrigins, {
      kind: "upload", connectionId: "00000000-0000-4000-8000-00000000abcd", albumId: null, albumName: "", windowId: 3, items
    }), { ok: true });
    granted({ origins: [CDN] });
    await settle();
    assert.equal(opened.length, 1);
    allowed.add("http://192.168.0.103/*");
    granted({ origins: ["http://192.168.0.103/*"] });
    await settle();
    assert.equal(opened.length, 2);
    const upload = new URL(opened[1].url).searchParams.get("request");
    assert.equal(opened[1].url, `moz-extension://fixture/upload/upload.html?request=${upload}`);
    assert.equal(held.data[`uploadJobRequest:${upload}`].autoStart, true);
    assert.equal(held.data[`uploadJobRequest:${upload}`].incognito, false);

    // YouTube files go to the download queue.
    allowed.add("https://www.youtube.com/*");
    assert.deepEqual(await hold("hold-0005", ["https://www.youtube.com/*"], {
      kind: "queue", folder: "Videos", saveAs: false, pageTitle: "Clip", pageUrl: "https://example.test/clip",
      items: [{ url: "https://cdn.example.test/clip.mp4", filename: "clip.mp4", mediaType: "video" }]
    }), { ok: true });
    granted({ origins: ["https://www.youtube.com/*"] });
    await settle();
    // Without the queue module this harness downloads at once.
    assert.deepEqual(JSON.parse(JSON.stringify(downloadRequests.at(-1))), {
      url: "https://cdn.example.test/clip.mp4", filename: "Videos/clip.mp4", conflictAction: "uniquify", saveAs: false, incognito: false
    });

    // After two minutes a held action is forgotten.
    assert.deepEqual(await hold("hold-0006", [CDN], archive), { ok: true });
    held.data["permissionFollowUps:v1"]["hold-0006"].createdAt -= 3 * 60 * 1000;
    granted({ origins: [CDN] });
    await settle();
    assert.equal(opened.length, 2);
    assert.deepEqual(await claim("hold-0006"), { ok: true, started: false });
  }

  // When the last private window closes, what private windows left in session
  // storage goes, batches that have not ended included.
  {
    let windowRemoved = null;
    const windows = [{ id: 1, incognito: false }, { id: 2, incognito: true }];
    const kept = {
      "downloadSession:v1": { token: "t" }, "imageManagerTab:normal": { tabId: 3 }, "archiveJobRequest:1": {},
      "streamCatches:v1": { tabs: {} }
    };
    const privateData = {
      "downloadQueueHistory:v1": { schemaVersion: 2, jobs: [] }, "downloadLedger:v1": { entries: [] },
      "siteGallery:v2:https://private.example": {}, "siteGalleryIndex:v2": [], "siteGalleries:v1": [],
      "ignoredImage:https://private.example": ["url:1:0123456789abcdef"], "imageManagerTab:private": { tabId: 9 }
    };
    const session = storageArea({ ...kept, ...privateData });
    const privateBrowser = {
      ...browser,
      windows: { onRemoved: { addListener: (listener) => { windowRemoved = listener; } }, getAll: async () => windows },
      storage: { ...browser.storage, local: storageArea(), session }
    };
    startBackground(privateBrowser);
    assert.equal(typeof windowRemoved, "function", "windows.onRemoved is listened to from the top level");
    assert.equal(Object.keys(privateData).every((key) => key.startsWith("download") ||
      key.startsWith("site") || key.startsWith("ignored") || key.startsWith("imageManagerTab")), true);
    assert.equal(await windowRemoved(1), false);
    assert.deepEqual(Object.keys(session.data).sort(), Object.keys({ ...kept, ...privateData }).sort(),
      "A private window is still open: nothing goes");

    windows.splice(1, 1);
    const QueueModel = require("../extension/shared/download-queue.js");
    session.data["downloadQueueState:v1"] = JSON.parse(JSON.stringify(QueueModel.enqueueBatch(QueueModel.emptyState(),
      [{ url: "https://private.example/a.jpg", filename: "a.jpg" }], { folder: "Private" }).state));
    const left = { ...session.data };
    const startsBefore = downloadRequests.length;
    assert.equal(await windowRemoved(2), true);
    assert.deepEqual(Object.keys(session.data).sort(), Object.keys(kept).sort(),
      "Without private windows only what normal windows use stays in session storage");

    // A background that was stopped before it could do that does it when it
    // starts again, and starts nothing private.
    Object.assign(session.data, left);
    startBackground(privateBrowser);
    for (let turn = 0; turn < 50 && session.data["downloadQueueState:v1"]; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(Object.keys(session.data).sort(), Object.keys(kept).sort());
    assert.equal(downloadRequests.length, startsBefore);
  }

  // A YouTube quality that is gone when its turn comes is replaced, and said so
  // without naming the video. A quality still offered needs no notice.
  {
    const notices = [];
    const settings = storageArea();
    const quality = loadBackground({
      browser: { ...browser, storage: { local: settings, session: storageArea() },
        notifications: { async create(id, details) { notices.push({ id, ...details }); } } },
      globals, overrides
    });
    const parts = quality.AnyDownloadBackgroundSources.create();
    const task = (itag) => ({
      url: `https://www.youtube.com/watch?v=dQw4w9WgXcQ&anydownload_provider=youtube&anydownload_itag=${itag}`,
      filename: "Private title.mp4", attempt: 1
    });
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    assert.equal(await parts.resolveQueueMediaUrl(task(18)), youtubeDirectUrl);
    await settle();
    assert.equal(notices.length, 0);
    assert.equal(await parts.resolveQueueMediaUrl(task(137)), youtubeDirectUrl);
    await settle();
    assert.equal(notices.length, 1);
    assert.match(notices[0].message, /360p/);
    assert.doesNotMatch(`${notices[0].title} ${notices[0].message}`, /Private title|dQw4w9WgXcQ/);
    settings.data["downloadSettings:v1"] = { notifyOnComplete: false };
    await parts.resolveQueueMediaUrl(task(137));
    await settle();
    assert.equal(notices.length, 1, "Turned-off notifications stay off");

    // The site's own name of a file survives for every listed image format.
    for (const extension of ["heic", "heif", "jfif", "jxl", "apng", "tiff"]) {
      assert.equal(parts.preferredFilenameForMedia({ url: "https://example.test/f?id=1", filename: `photo.${extension}` }, 0),
        `photo.${extension}`);
      assert.equal(Core.filenameForMedia(`https://example.test/photo.${extension}`, 0, "image"), `photo.${extension}`);
    }
  }

  console.log("All context-menu background checks passed.");
  require("./support/finished.cjs")();
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
