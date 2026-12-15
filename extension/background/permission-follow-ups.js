(function attachBackgroundFollowUps(root) {
  "use strict";

  // Firefox closes the toolbar popup when it shows a permission prompt, and
  // what the popup meant to do with the answer goes with it. Before asking,
  // the popup hands that action here ("hold"). It is kept in session storage
  // for two minutes and done here once the access it waits for is granted. A
  // page that is still open when the answer comes takes its action back
  // ("claim") and does it itself; the reply says whether this page already
  // did. Private windows never hand anything over.
  function create(deps) {
    const { enqueueDownloadBatch, validateBatch } = deps;
    const Core = globalThis.ImageDownloaderCore;
    const FOLLOW_UP_KEY = "permissionFollowUps:v1";
    const FOLLOW_UP_TTL_MS = 2 * 60 * 1000;
    // An open page usually takes its action back well within this time.
    const FOLLOW_UP_GRACE_MS = 1500;
    const FOLLOW_UP_MAX = 4;
    const FOLLOW_UP_MAX_CHARS = 4 * 1024 * 1024;
    const FOLLOW_UP_ID = /^[a-z0-9-]{8,80}$/i;
    const FOLLOW_UP_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const FOLLOW_UP_ORIGIN = /^https?:\/\/([^/*\s]{1,255})\/\*$/i;
    /** @type {Promise<unknown>} */
    let followUpQueue = Promise.resolve();

    /**
     * @template T
     * @param {() => T | Promise<T>} task
     * @returns {Promise<T>}
     */
    function followUpSerial(task) {
      const run = followUpQueue.then(task);
      followUpQueue = run.catch(() => undefined);
      return run;
    }

    function followUpText(value, limit) {
      if (value === undefined || value === null) return "";
      if (typeof value !== "string" || value.length > limit) throw new Error("invalid");
      return value;
    }

    function followUpItems(value, limit) {
      if (!Array.isArray(value) || !value.length || value.length > limit ||
        value.some((item) => !item || typeof item !== "object" || Array.isArray(item) || typeof item.url !== "string")) {
        throw new Error("invalid");
      }
      return value;
    }

    function followUpWindow(value) {
      return Number.isInteger(value) && value >= 0 ? value : null;
    }

    // Only what each action needs, checked again by whoever does it.
    function followUpTask(task) {
      if (!task || typeof task !== "object" || Array.isArray(task)) throw new Error("invalid");
      if (task.kind === "stream") {
        if (!["hls", "dash"].includes(task.streamKind) || !Number.isInteger(task.option) || task.option < 0 || task.option > 1000) {
          throw new Error("invalid");
        }
        return {
          kind: "stream", streamKind: task.streamKind, option: task.option,
          url: followUpText(task.url, 8192), pageUrl: followUpText(task.pageUrl, 8192),
          pageTitle: followUpText(task.pageTitle, 2000), title: followUpText(task.title, 2000),
          folder: followUpText(task.folder, 1000)
        };
      }
      if (task.kind === "archive" || task.kind === "queue") {
        const folder = Core.validateFolderPath(task.folder);
        if (!folder.ok) throw new Error("invalid");
        return {
          kind: task.kind, folder: folder.value, saveAs: task.saveAs === true,
          pageTitle: followUpText(task.pageTitle, 2000), pageUrl: followUpText(task.pageUrl, 8192),
          windowId: followUpWindow(task.windowId),
          items: followUpItems(task.items, task.kind === "archive" ? 2000 : Core.MAX_BATCH_SIZE * 4)
        };
      }
      if (task.kind === "upload") {
        if (!FOLLOW_UP_UUID.test(String(task.connectionId)) || task.albumId != null && !FOLLOW_UP_UUID.test(String(task.albumId))) {
          throw new Error("invalid");
        }
        return {
          kind: "upload", connectionId: task.connectionId, albumId: task.albumId || null,
          albumName: followUpText(task.albumName, 200), windowId: followUpWindow(task.windowId),
          items: followUpItems(task.items, 500)
        };
      }
      throw new Error("invalid");
    }

    function followUpFromPage(sender) {
      return Boolean(sender) && typeof sender.url === "string" && sender.url.startsWith(browser.runtime.getURL("")) &&
        !(sender.tab && sender.tab.incognito);
    }

    async function loadFollowUps() {
      const stored = (await browser.storage.session.get(FOLLOW_UP_KEY))[FOLLOW_UP_KEY];
      const records = {};
      const now = Date.now();
      for (const [id, record] of Object.entries(stored && typeof stored === "object" ? stored : {})) {
        if (FOLLOW_UP_ID.test(id) && record && Number.isFinite(record.createdAt) &&
          now - record.createdAt < FOLLOW_UP_TTL_MS && record.createdAt <= now + 60000) {
          records[id] = record;
        }
      }
      return records;
    }

    function saveFollowUps(records) {
      return Object.keys(records).length
        ? browser.storage.session.set({ [FOLLOW_UP_KEY]: records })
        : browser.storage.session.remove(FOLLOW_UP_KEY);
    }

    function followUpHost(pattern) {
      const match = FOLLOW_UP_ORIGIN.exec(String(pattern));
      return match ? match[1].toLowerCase() : "";
    }

    function holdFollowUp(message) {
      let record;
      try {
        const origins = message.origins;
        if (!Array.isArray(origins) || !origins.length || origins.length > 200 || origins.some((origin) =>
          typeof origin !== "string" || !followUpHost(origin))) {
          throw new Error("invalid");
        }
        record = { createdAt: Date.now(), origins: origins.slice(), task: followUpTask(message.task) };
        if (JSON.stringify(record).length > FOLLOW_UP_MAX_CHARS) throw new Error("invalid");
      } catch (_error) {
        return Promise.resolve({ ok: false });
      }
      return followUpSerial(async () => {
        const records = await loadFollowUps();
        if (records[message.id]) return { ok: false };
        records[message.id] = record;
        const ids = Object.keys(records).sort((a, b) => records[a].createdAt - records[b].createdAt);
        while (ids.length > FOLLOW_UP_MAX) delete records[ids.shift()];
        await saveFollowUps(records);
        return { ok: true };
      });
    }

    function claimFollowUp(id) {
      return followUpSerial(async () => {
        const records = await loadFollowUps();
        const record = records[id];
        if (!record) return { ok: true, started: false };
        delete records[id];
        await saveFollowUps(records);
        return { ok: true, started: record.started === true };
      });
    }

    async function openFollowUpPage(path, windowId) {
      const details = { url: browser.runtime.getURL(path), active: true };
      if (windowId !== null) {
        try {
          return await browser.tabs.create({ ...details, windowId });
        } catch (_error) {
          // The window is gone: any normal window will do.
        }
      }
      return browser.tabs.create(details);
    }

    async function runFollowUp(task) {
      if (task.kind === "stream") {
        const StreamService = globalThis.AnyDownloadStreamService;
        const service = StreamService && StreamService.background && StreamService.background();
        if (!service) throw new Error("Streaming downloads are not available.");
        return service.start({
          type: StreamService.MESSAGE, action: "start", incognito: false, url: task.url, kind: task.streamKind,
          pageUrl: task.pageUrl, option: task.option, pageTitle: task.pageTitle, title: task.title, folder: task.folder
        });
      }
      if (task.kind === "queue") {
        for (let offset = 0; offset < task.items.length; offset += Core.MAX_BATCH_SIZE) {
          const reply = await enqueueDownloadBatch(validateBatch({
            type: "DOWNLOAD_BATCH", folder: task.folder, saveAs: task.saveAs, incognito: false,
            pageTitle: task.pageTitle, pageUrl: task.pageUrl, items: task.items.slice(offset, offset + Core.MAX_BATCH_SIZE)
          }));
          if (!reply || !reply.ok) return reply;
        }
        return { ok: true };
      }
      const id = crypto.randomUUID();
      if (task.kind === "archive") {
        const key = `archiveJobRequest:${id}`;
        await browser.storage.session.set({ [key]: {
          createdAt: Date.now(), folder: task.folder, incognito: false, pageTitle: task.pageTitle, pageUrl: task.pageUrl, items: task.items
        } });
        return openFollowUpPage(`archive/archive.html?job=${encodeURIComponent(id)}`, task.windowId)
          .catch((error) => browser.storage.session.remove(key).then(() => { throw error; }));
      }
      const key = `uploadJobRequest:${id}`;
      await browser.storage.session.set({ [key]: {
        createdAt: Date.now(), incognito: false, autoStart: true, connectionId: task.connectionId,
        albumId: task.albumId, albumName: task.albumName, items: task.items
      } });
      return openFollowUpPage(`upload/upload.html?request=${encodeURIComponent(id)}`, task.windowId)
        .catch((error) => browser.storage.session.remove(key).then(() => { throw error; }));
    }

    // Runs the held actions whose sites were all just granted, after a page that
    // is still open had the time to take its own back.
    function followUpGranted(permissions) {
      const added = new Set((permissions && Array.isArray(permissions.origins) ? permissions.origins : []).map(followUpHost));
      added.delete("");
      if (!added.size) return;
      setTimeout(() => {
        followUpSerial(async () => {
          const records = await loadFollowUps();
          const ready = [];
          for (const [id, record] of Object.entries(records)) {
            if (record.started || !record.origins.some((origin) => added.has(followUpHost(origin))) ||
              !await browser.permissions.contains({ origins: record.origins })) {
              continue;
            }
            records[id] = { createdAt: record.createdAt, started: true };
            ready.push(record.task);
          }
          if (ready.length) await saveFollowUps(records);
          return ready;
        }).then(async (ready) => {
          for (const task of ready) {
            await runFollowUp(task).catch((error) => {
              console.error("AnyDownload could not finish what the popup asked for after access was granted.", error);
            });
          }
        }).catch((error) => {
          console.error("AnyDownload could not read what the popup asked for.", error);
        });
      }, FOLLOW_UP_GRACE_MS);
    }

    function followUpMessage(message, sender) {
      if (!followUpFromPage(sender) || typeof message.id !== "string" || !FOLLOW_UP_ID.test(message.id)) {
        return Promise.resolve({ ok: false });
      }
      if (message.action === "hold") return holdFollowUp(message);
      if (message.action === "claim") return claimFollowUp(message.id);
      return Promise.resolve({ ok: false });
    }

    return { followUpGranted, followUpMessage };
  }

  const api = Object.freeze({ create });
  root.AnyDownloadBackgroundFollowUps = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
