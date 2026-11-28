(function attachAnyDownloadVideoEnginePage(root) {
  "use strict";

  const inNode = typeof module === "object" && Boolean(module.exports);
  const Streams = root.AnyDownloadStreams || (inNode ? require("../shared/streams.js") : null);
  const Hls = root.AnyDownloadHls || (inNode ? require("../shared/hls.js") : null);
  const Formats = root.AnyDownloadEngineFormats || (inNode ? require("./formats.js") : null);
  const { LIMITS, StreamError, fail } = Streams;

  // The optional video engine on the Streaming video page: yt-dlp running in
  // a worker (engine/worker.js). It is off until the user turns it on, which
  // is also when access to all sites is requested, because the engine has to
  // talk to whichever servers a site keeps its video on.

  const SETTING_KEY = "videoEngineEnabled";
  const ALL_SITES = Object.freeze({ origins: ["<all_urls>"] });
  const EXTRACTION_TIMEOUT_MS = 3 * 60 * 1000;
  const CHALLENGE_TIMEOUT_MS = 60 * 1000;
  const SANDBOX_READY_TIMEOUT_MS = 5000;
  const RULE_ID_MINIMUM = 1000000;
  const RULE_ID_SPAN = 1000000000;
  const MAX_RULES = 64;
  const RULE_HEADERS = Object.freeze({ cookie: "Cookie", origin: "Origin", referer: "Referer" });

  function ruleHeaderList(headers) {
    const list = [];
    for (const [name, value] of Object.entries(headers || {})) {
      const canonical = RULE_HEADERS[name.toLowerCase()];
      if (canonical && typeof value === "string" && value && !/[\r\n\u0000]/.test(value)) {
        list.push({ header: canonical, operation: "set", value: value.slice(0, 8000) });
      }
    }
    return list;
  }

  // Temporary request-header rules, limited to requests made by this tab.
  function createHeaderRules(browserObject, tabId) {
    const dnr = browserObject.declarativeNetRequest;
    const active = new Set();

    async function add(condition, headers) {
      const requestHeaders = ruleHeaderList(headers);
      if (!dnr || !requestHeaders.length) {
        return null;
      }
      if (active.size >= MAX_RULES) {
        throw new Error("Too many header rules are active.");
      }
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const id = RULE_ID_MINIMUM + Math.floor(Math.random() * RULE_ID_SPAN);
        try {
          await dnr.updateSessionRules({
            addRules: [{
              id,
              priority: 1,
              action: { type: "modifyHeaders", requestHeaders },
              condition: { ...condition, tabIds: [tabId], resourceTypes: ["xmlhttprequest", "media", "other"] }
            }]
          });
          active.add(id);
          return id;
        } catch (error) {
          if (attempt === 4) {
            throw error;
          }
        }
      }
      return null;
    }

    async function remove(id) {
      if (!dnr || id === null || !active.has(id)) {
        return;
      }
      active.delete(id);
      await dnr.updateSessionRules({ removeRuleIds: [id] }).catch(() => undefined);
    }

    return {
      forUrl: (url, headers) => add({ urlFilter: `|${url}` }, headers),
      forHosts: (urls, headers) => {
        const hosts = Array.from(new Set(urls.map((url) => new URL(url).hostname))).slice(0, 100);
        return hosts.length ? add({ requestDomains: hosts }, headers) : Promise.resolve(null);
      },
      remove,
      async removeAll() {
        const ids = Array.from(active);
        active.clear();
        if (dnr && ids.length) {
          await dnr.updateSessionRules({ removeRuleIds: ids }).catch(() => undefined);
        }
      },
      // Rules a closed Streaming video tab left behind match nothing any
      // more, but they still count against the session rule limit.
      async sweep() {
        if (!dnr || typeof dnr.getSessionRules !== "function") {
          return;
        }
        const stale = [];
        for (const rule of await dnr.getSessionRules()) {
          const tabs = rule.condition && rule.condition.tabIds;
          if (rule.id < RULE_ID_MINIMUM || !Array.isArray(tabs) || tabs.length !== 1 || tabs[0] === tabId) {
            continue;
          }
          const exists = await browserObject.tabs.get(tabs[0]).then(() => true, () => false);
          if (!exists) {
            stale.push(rule.id);
          }
        }
        if (stale.length) {
          await dnr.updateSessionRules({ removeRuleIds: stale }).catch(() => undefined);
        }
      }
    };
  }

  // The sandboxed frame that evaluates YouTube's challenge solver script.
  function createSandbox(browserObject, documentObject, windowObject) {
    let frame = null;
    let ready = null;
    let counter = 0;

    function ensure() {
      if (!ready) {
        ready = new Promise((resolve, reject) => {
          frame = documentObject.createElement("iframe");
          frame.hidden = true;
          frame.title = "Video engine sandbox";
          const timer = setTimeout(() => reject(new Error("The sandbox did not start.")), SANDBOX_READY_TIMEOUT_MS);
          const onMessage = (event) => {
            if (event.source === frame.contentWindow && event.data && event.data.type === "anydownload-sandbox-ready") {
              clearTimeout(timer);
              windowObject.removeEventListener("message", onMessage);
              resolve();
            }
          };
          windowObject.addEventListener("message", onMessage);
          frame.src = browserObject.runtime.getURL("engine/sandbox.html");
          documentObject.body.append(frame);
        });
        ready.catch(() => undefined);
      }
      return ready;
    }

    async function run(code) {
      await ensure();
      counter += 1;
      const id = counter;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          windowObject.removeEventListener("message", onMessage);
          reject(new Error("The sandbox did not answer in time."));
        }, CHALLENGE_TIMEOUT_MS);
        function onMessage(event) {
          const data = event.data;
          if (event.source !== frame.contentWindow || !data || data.type !== "anydownload-challenge-result" || data.id !== id) {
            return;
          }
          clearTimeout(timer);
          windowObject.removeEventListener("message", onMessage);
          if (typeof data.output === "string") {
            resolve(data.output);
          } else {
            reject(new Error(String(data.error || "The sandbox could not run the script.")));
          }
        }
        windowObject.addEventListener("message", onMessage);
        frame.contentWindow.postMessage({ type: "anydownload-challenge", id, code }, "*");
      });
    }

    return {
      run,
      // Firefox before 154 ignores the manifest's sandbox key, and the frame
      // then cannot evaluate anything.
      async works() {
        try {
          return await run("console.log(String(6 * 7));") === "42";
        } catch (_error) {
          return false;
        }
      },
      dispose() {
        if (frame) {
          frame.remove();
        }
        frame = null;
        ready = null;
      }
    };
  }

  // What stops the engine from working here, or "" when it can run.
  async function unavailableReason(browserObject, windowObject) {
    try {
      const response = await windowObject.fetch(browserObject.runtime.getURL("engine/runtime/manifest.json"));
      if (!response.ok) {
        return "missing";
      }
      await response.json();
    } catch (_error) {
      return "missing";
    }
    if (!windowObject.WebAssembly || typeof windowObject.WebAssembly.Suspending !== "function") {
      return "old-firefox";
    }
    return "";
  }

  function createEngine(context) {
    const { browser: browserObject, document: documentObject, window: windowObject, tabId, onStatus } = context;
    const rules = createHeaderRules(browserObject, tabId);
    const sandbox = createSandbox(browserObject, documentObject, windowObject);
    let worker = null;
    let starting = null;
    let counter = 0;
    const pending = new Map();

    function stop() {
      if (worker) {
        worker.terminate();
      }
      worker = null;
      starting = null;
      for (const entry of pending.values()) {
        entry.reject(new StreamError("cancelled", "The video engine was stopped."));
      }
      pending.clear();
      sandbox.dispose();
      return rules.removeAll();
    }

    function call(message) {
      return new Promise((resolve, reject) => {
        counter += 1;
        pending.set(counter, { resolve, reject });
        worker.postMessage({ ...message, id: counter });
      });
    }

    async function answer(message) {
      const reply = { type: "rpc-result", rpcId: message.rpcId };
      try {
        if (message.method === "header-rule") {
          reply.result = await rules.forUrl(String(message.payload.url), message.payload.headers);
        } else if (message.method === "header-rule-release") {
          await rules.remove(message.payload.ruleId);
          reply.result = true;
        } else if (message.method === "challenge") {
          reply.result = await sandbox.run(String(message.payload.code));
        } else {
          throw new Error("Unknown engine request.");
        }
      } catch (error) {
        reply.error = String(error && error.message || error).slice(0, 600);
      }
      if (worker) {
        worker.postMessage(reply);
      }
    }

    function start() {
      if (!starting) {
        starting = (async () => {
          await rules.sweep().catch(() => undefined);
          const sandboxWorks = await sandbox.works();
          worker = new windowObject.Worker(browserObject.runtime.getURL("engine/worker.js"), { type: "module" });
          worker.onmessage = (event) => {
            const message = event.data || {};
            if (message.type === "rpc") {
              answer(message);
            } else if (message.type === "status") {
              onStatus(String(message.text || ""));
            } else if (pending.has(message.id)) {
              const entry = pending.get(message.id);
              pending.delete(message.id);
              if (message.type === "error") {
                entry.reject(new Error(String(message.error)));
              } else {
                entry.resolve(message);
              }
            }
          };
          worker.onerror = (event) => {
            const error = new Error(`The video engine stopped: ${event && event.message || "unknown error"}`);
            for (const entry of pending.values()) {
              entry.reject(error);
            }
            pending.clear();
          };
          const ready = await call({ type: "init", sandbox: sandboxWorks });
          return { versions: ready.versions, sandbox: sandboxWorks };
        })();
        starting.catch(() => {
          stop();
        });
      }
      return starting;
    }

    async function extract(url, useCookies) {
      const started = await start();
      let timer = null;
      const timeout = new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          stop();
          reject(new StreamError("network", "The video engine did not finish in three minutes and was stopped."));
        }, EXTRACTION_TIMEOUT_MS);
      });
      try {
        const message = await Promise.race([
          call({
            type: "extract",
            url,
            useCookies,
            userAgent: windowObject.navigator.userAgent,
            language: (windowObject.navigator.languages || []).slice(0, 3).join(",")
          }),
          timeout
        ]);
        return { ...message.result, engine: started };
      } finally {
        clearTimeout(timer);
      }
    }

    return { extract, rules, start, stop };
  }

  // Turns a format choice into what the download pipeline runs. Header rules
  // are installed first, because the playlists already need them.
  function optionResolver(option, source, engine, page) {
    return async ({ signal }) => {
      const spec = option.spec;
      const headers = spec.userAgent ? { "User-Agent": spec.userAgent } : undefined;
      let ruleId = null;
      const release = () => engine.rules.remove(ruleId);
      try {
        const base = { title: source.title, headers, release };
        if (spec.mode === "file") {
          ruleId = await engine.rules.forHosts(spec.files.map((file) => file.url), spec.ruleHeaders);
          return { ...base, mode: "files", files: spec.files };
        }
        if (spec.mode === "dash") {
          const urls = spec.plan.tracks.flatMap((track) => [track.segments[0].url, track.segments[track.segments.length - 1].url]);
          ruleId = await engine.rules.forHosts(urls, spec.ruleHeaders);
          return { ...base, mode: "segments", plan: spec.plan };
        }
        ruleId = await engine.rules.forHosts(spec.playlists.map((playlist) => playlist.url), spec.ruleHeaders);
        const fetcher = page.makeFetcher(signal, null, headers);
        const media = [];
        for (const playlist of spec.playlists) {
          let fetched = await fetcher.fetchText(playlist.url, LIMITS.MAX_PLAYLIST_BYTES);
          let parsed = Hls.parsePlaylist(fetched.text, fetched.url);
          if (parsed.type === "master") {
            fetched = await fetcher.fetchText(parsed.variants[0].url, LIMITS.MAX_PLAYLIST_BYTES);
            parsed = Hls.parsePlaylist(fetched.text, fetched.url);
          }
          if (parsed.type !== "media") {
            fail("invalid", "The video engine returned a playlist without video.");
          }
          media.push(parsed);
        }
        const plan = Hls.buildPlan(media[0], media[1] || null);
        const hosts = plan.tracks.flatMap((track) => [track.segments[0].url, track.segments[track.segments.length - 1].url]);
        await engine.rules.remove(ruleId);
        ruleId = await engine.rules.forHosts([...spec.playlists.map((playlist) => playlist.url), ...hosts], spec.ruleHeaders);
        return { ...base, mode: "segments", plan };
      } catch (error) {
        await release();
        throw error;
      }
    };
  }

  async function attach(page, context) {
    const { browser: browserObject, document: documentObject, window: windowObject, t, tn } = context;
    const byId = (id) => documentObject.getElementById(id);
    const panel = byId("engine-panel");
    const button = byId("engine-button");
    const status = byId("engine-status");
    const reason = await unavailableReason(browserObject, windowObject);
    if (reason === "missing") {
      // This build was packaged without the optional engine.
      return null;
    }
    panel.hidden = false;
    if (reason) {
      button.disabled = true;
      status.textContent = t("The video engine needs Firefox 154 or newer.");
      return null;
    }
    const privateContext = Boolean(browserObject.extension && browserObject.extension.inIncognitoContext);
    const tab = await browserObject.tabs.getCurrent();
    const state = { busy: false, enabled: false, engine: null };
    page.state.engine = state;
    try {
      const stored = await browserObject.storage.local.get(SETTING_KEY);
      state.enabled = stored[SETTING_KEY] === true;
    } catch (_error) {
      state.enabled = false;
    }
    const idleText = () => (state.enabled
      ? t("yt-dlp runs inside Firefox and knows how many video sites publish their streams. Nothing is sent to AnyDownload.")
      : t("Off. Turning it on lets yt-dlp, running inside Firefox, look up the video on the site you are on. It needs access to all websites, because sites keep video on many different servers. For YouTube it runs the site's own player code in an isolated sandbox without network or extension access. Nothing is sent to AnyDownload."));
    const paint = () => {
      button.textContent = state.enabled ? t("Search this page") : t("Turn on the video engine");
      button.disabled = state.busy || Boolean(page.state.active) || !page.state.request.pageUrl;
    };
    status.textContent = page.state.request.pageUrl
      ? idleText()
      : t("The video engine needs the address of the page with the video. Open AnyDownload on that page again.");
    paint();

    async function search() {
      state.busy = true;
      paint();
      status.textContent = t("Starting the video engine…");
      try {
        if (!state.engine) {
          state.engine = createEngine({
            browser: browserObject,
            document: documentObject,
            window: windowObject,
            tabId: tab.id,
            onStatus: (text) => {
              status.textContent = text;
            }
          });
        }
        const result = await state.engine.extract(page.state.request.pageUrl, byId("engine-cookies-input").checked);
        if (!result.ok) {
          throw new StreamError("unsupported", t("yt-dlp could not get this video: {reason}", { reason: result.error }));
        }
        const sources = Formats.sourcesFromInfo(result.info);
        let added = 0;
        for (const source of sources) {
          const summary = [
            source.extractor,
            source.durationSeconds ? Streams.formatDuration(source.durationSeconds) : "",
            tn(source.options.length, "{count} quality", "{count} qualities")
          ].filter(Boolean).join(" · ");
          const created = page.addSource({
            kind: "custom",
            title: source.title,
            detail: source.detail || page.state.request.pageUrl,
            status: summary,
            options: source.options.map((option) => ({
              label: option.label,
              suffix: option.suffix,
              urls: option.spec.urls,
              resolve: optionResolver(option, source, state.engine, page)
            }))
          });
          added += created ? 1 : 0;
        }
        status.textContent = [
          tn(added, "yt-dlp {version} found {count} video.", "yt-dlp {version} found {count} videos.", { version: result.engine.versions.ytDlp }),
          result.engine.sandbox ? "" : t("The sandbox is unavailable in this Firefox, so some YouTube qualities are missing."),
          // yt-dlp's advice about ffmpeg does not apply: merging is done here.
          ...(result.warnings || []).filter((warning) => !/ffmpeg/i.test(warning)).slice(0, 2)
        ].filter(Boolean).join(" ");
      } catch (error) {
        status.textContent = page.describeError(error);
      } finally {
        state.busy = false;
        page.renderAll();
        paint();
      }
    }

    button.addEventListener("click", () => {
      if (state.busy || page.state.active) {
        return;
      }
      // Called directly in the click handler, as Firefox requires.
      Promise.resolve(browserObject.permissions.request(ALL_SITES)).then(async (granted) => {
        if (!granted) {
          status.textContent = t("The video engine cannot work without access to the sites that host the video.");
          return;
        }
        if (!state.enabled) {
          state.enabled = true;
          if (!privateContext) {
            await browserObject.storage.local.set({ [SETTING_KEY]: true }).catch(() => undefined);
          }
        }
        await search();
      }).catch((error) => {
        status.textContent = page.describeError(error);
      });
    });
    windowObject.addEventListener("pagehide", () => {
      if (state.engine) {
        state.engine.stop();
      }
    });
    return state;
  }

  const api = Object.freeze({ attach, createEngine, createHeaderRules, optionResolver, ruleHeaderList, unavailableReason });

  root.AnyDownloadVideoEnginePage = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
