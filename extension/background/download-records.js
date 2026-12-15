(function attachBackgroundRecords(root) {
  "use strict";

  // The completed-download ledger, the download settings and the name of this
  // browser session.
  function create(deps) {
    const { resumeStoredQueues } = deps;
    const DownloadLedger = globalThis.AnyDownloadLedger;
    const DownloadQueue = globalThis.ImageDownloaderDownloadQueue;
    const DEFAULT_QUEUE_CONCURRENCY = 3;
    const MIN_QUEUE_CONCURRENCY = 1;
    const MAX_QUEUE_CONCURRENCY = 6;
    // A random name for this browser session, kept in storage.session, which
    // Firefox empties when the browser restarts. Firefox numbers downloads from
    // 1 again in every session, so each stored download id carries the name of
    // the session it came from.
    const DOWNLOAD_SESSION_KEY = "downloadSession:v1";
    // Which queue (private or not) each download of this background's lifetime
    // belongs to, so its events need no lookup.
    const MAX_DOWNLOAD_ROUTES = 4000;
    // Preferences, not browsing data: one record in storage.local that also
    // applies to private-window downloads.
    const DOWNLOAD_SETTINGS_KEY = "downloadSettings:v1";
    const CONFLICT_ACTIONS = Object.freeze(["uniquify", "overwrite"]);
    const downloadRoutes = new Map();
    let downloadSessionToken = null;
    // The hydrated ledger of each storage area and the revision it was read or
    // written with; a write by any other context drops it.
    const ledgerCaches = new Map();
    let foreignLedgerWrites = 0;
    let downloadSettings = null;
    let downloadSettingsWrites = Promise.resolve();

    function downloadLedgerArea(incognito) {
      return incognito ? browser.storage.session : browser.storage.local;
    }

    function downloadLedgerAreaName(incognito) {
      return incognito ? "session" : "local";
    }

    async function loadDownloadLedger(incognito) {
      const name = downloadLedgerAreaName(incognito);
      const cached = ledgerCaches.get(name);
      if (cached) {
        return cached.state;
      }
      const foreignBefore = foreignLedgerWrites;
      const stored = await downloadLedgerArea(incognito).get(DownloadLedger.STORAGE_KEY);
      const raw = stored && stored[DownloadLedger.STORAGE_KEY];
      const state = DownloadLedger.hydrate(raw);
      if (foreignBefore === foreignLedgerWrites) {
        ledgerCaches.set(name, { state, revision: DownloadLedger.revisionOf(raw) });
      }
      return state;
    }

    async function saveDownloadLedger(incognito, state) {
      const name = downloadLedgerAreaName(incognito);
      const hydrated = DownloadLedger.hydrate(state);
      const revision = randomToken().slice(0, 16);
      const foreignBefore = foreignLedgerWrites;
      ledgerCaches.delete(name);
      await downloadLedgerArea(incognito).set({
        [DownloadLedger.STORAGE_KEY]: {
          schemaVersion: hydrated.schemaVersion,
          entries: hydrated.entries,
          revision
        }
      });
      // Another context's write meanwhile may have landed after this one.
      if (foreignBefore === foreignLedgerWrites) {
        ledgerCaches.set(name, { state: hydrated, revision });
      }
    }

    function forgetChangedLedger(changes, areaName) {
      const change = changes && changes[DownloadLedger.STORAGE_KEY];
      if (!change) {
        return;
      }
      const cached = ledgerCaches.get(areaName);
      const revision = DownloadLedger.revisionOf(change.newValue);
      if (!cached || !revision || revision !== cached.revision) {
        foreignLedgerWrites += 1;
        ledgerCaches.delete(areaName);
      }
    }

    function ledgerIdentityForQueueTask(job, task) {
      if (!task) {
        return { siteKey: "", fingerprint: "" };
      }
      const siteKey = DownloadLedger.siteKeyForUrl(task.siteKey || job && job.source);
      const fingerprint = DownloadLedger.normalizeFingerprint(task.mediaFingerprint) ||
        DownloadLedger.mediaFingerprint({ url: task.url });
      return { siteKey, fingerprint };
    }

    function defaultDownloadSettings() {
      return {
        concurrency: DEFAULT_QUEUE_CONCURRENCY,
        autoRetry: true,
        conflictAction: "uniquify",
        notifyOnComplete: true
      };
    }

    function validQueueConcurrency(value) {
      return Number.isInteger(value) &&
        value >= MIN_QUEUE_CONCURRENCY &&
        value <= MAX_QUEUE_CONCURRENCY;
    }

    function normalizeDownloadSettings(value) {
      // Stored data is never trusted: every field must have exactly the
      // expected type and range, otherwise its safe default applies.
      const defaults = defaultDownloadSettings();
      const stored = value && typeof value === "object" && !Array.isArray(value) ? value : {};
      return {
        concurrency: validQueueConcurrency(stored.concurrency)
          ? stored.concurrency
          : defaults.concurrency,
        autoRetry: typeof stored.autoRetry === "boolean" ? stored.autoRetry : defaults.autoRetry,
        conflictAction: CONFLICT_ACTIONS.includes(stored.conflictAction)
          ? stored.conflictAction
          : defaults.conflictAction,
        notifyOnComplete: typeof stored.notifyOnComplete === "boolean"
          ? stored.notifyOnComplete
          : defaults.notifyOnComplete
      };
    }

    async function loadDownloadSettings() {
      if (downloadSettings) {
        return downloadSettings;
      }
      let loaded;
      try {
        const stored = await browser.storage.local.get(DOWNLOAD_SETTINGS_KEY);
        loaded = normalizeDownloadSettings(stored && stored[DOWNLOAD_SETTINGS_KEY]);
      } catch (_error) {
        // Downloads must keep working when the preference cannot be read. Do
        // not cache the fallback, so a later read can still pick up the choice.
        return defaultDownloadSettings();
      }
      // This background context is the only writer. A save that finished while
      // the read was in flight is newer than what the read returned.
      if (!downloadSettings) {
        downloadSettings = loaded;
      }
      return downloadSettings;
    }

    function validateDownloadSettingsChange(value) {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Download settings must be an object.");
      }
      const change = {};
      for (const key of Object.keys(value)) {
        const candidate = value[key];
        if (key === "concurrency") {
          if (!validQueueConcurrency(candidate)) {
            throw new Error(
              `Simultaneous downloads must be a whole number from ${MIN_QUEUE_CONCURRENCY} to ${MAX_QUEUE_CONCURRENCY}.`
            );
          }
        } else if (key === "autoRetry" || key === "notifyOnComplete") {
          if (typeof candidate !== "boolean") {
            throw new Error("This download setting must be on or off.");
          }
        } else if (key === "conflictAction") {
          if (!CONFLICT_ACTIONS.includes(candidate)) {
            throw new Error("Unknown choice for existing files.");
          }
        } else {
          throw new Error("Unknown download setting.");
        }
        change[key] = candidate;
      }
      if (!Object.keys(change).length) {
        throw new Error("No download setting was supplied.");
      }
      return change;
    }

    async function downloadSettingsMessage(message) {
      const action = String(message.action || "");
      if (action === "get") {
        return { ok: true, settings: { ...await loadDownloadSettings() } };
      }
      if (action !== "set") {
        throw new Error("Unknown download settings action.");
      }
      const change = validateDownloadSettingsChange(message.settings);
      const write = downloadSettingsWrites.catch(() => undefined).then(async () => {
        const next = normalizeDownloadSettings({ ...await loadDownloadSettings(), ...change });
        await browser.storage.local.set({ [DOWNLOAD_SETTINGS_KEY]: next });
        downloadSettings = next;
        return next;
      });
      downloadSettingsWrites = write.then(() => undefined, () => undefined);
      const settings = await write;
      if (Object.prototype.hasOwnProperty.call(change, "concurrency")) {
        // Apply the new limit to the running queues now. Raising it starts more
        // queued files; lowering it never touches a download that is already
        // running, fewer simply start as those finish.
        await resumeStoredQueues();
      }
      return { ok: true, settings: { ...settings } };
    }

    function randomToken() {
      const cryptoApi = globalThis.crypto;
      if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
        const bytes = new Uint8Array(16);
        cryptoApi.getRandomValues(bytes);
        return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
      }
      if (cryptoApi && typeof cryptoApi.randomUUID === "function") {
        return cryptoApi.randomUUID().replace(/-/g, "");
      }
      return `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`.slice(0, 32);
    }

    function currentDownloadSession() {
      if (!downloadSessionToken) {
        downloadSessionToken = (async () => {
          const area = browser.storage.session;
          if (!area) {
            return randomToken();
          }
          const stored = await area.get(DOWNLOAD_SESSION_KEY);
          const existing = DownloadQueue.normalizeDownloadSession(stored && stored[DOWNLOAD_SESSION_KEY]);
          if (existing) {
            return existing;
          }
          const token = randomToken();
          await area.set({ [DOWNLOAD_SESSION_KEY]: token });
          return token;
        })().catch((error) => {
          downloadSessionToken = null;
          throw error;
        });
      }
      return downloadSessionToken;
    }

    function rememberDownloadRoute(downloadId, incognito) {
      if (!Number.isInteger(downloadId)) {
        return;
      }
      downloadRoutes.delete(downloadId);
      downloadRoutes.set(downloadId, Boolean(incognito));
      if (downloadRoutes.size > MAX_DOWNLOAD_ROUTES) {
        downloadRoutes.delete(downloadRoutes.keys().next().value);
      }
    }

    return {
      currentDownloadSession, downloadRoutes, downloadSettingsMessage, forgetChangedLedger,
      ledgerIdentityForQueueTask, loadDownloadLedger, loadDownloadSettings, randomToken,
      rememberDownloadRoute, saveDownloadLedger
    };
  }

  const api = Object.freeze({ create });
  root.AnyDownloadBackgroundRecords = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
