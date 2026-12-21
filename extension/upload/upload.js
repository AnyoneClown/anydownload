(function attachUploadPage(root) {
  "use strict";
  const Core = root.ImageDownloaderCore || (typeof module === "object" ? require("../shared/core.js") : null);
  const Uploads = root.ImageDownloaderUploads || (typeof module === "object" ? require("../shared/uploads.js") : null);
  const { t, tn, localize } = root.AnyDownloadI18n || (typeof module === "object" ? require("../shared/i18n.js") : null);
  const STORE_KEY = "externalUploads:v1";
  const INDEX_KEY = "externalUploads:index:v2";
  const JOB_KEY_PREFIX = "externalUploads:job:v2:";
  // A running upload saves after every step. A step writes only the items that
  // changed since the whole job was written, and the job again after this many.
  const RESULTS_KEY_PREFIX = "externalUploads:results:v2:";
  const MAX_SEPARATE_RESULTS = 25;
  const MAX_JOBS = 20;
  const MAX_BYTES = 4 * 1024 * 1024;
  const ID = /^[a-z0-9-]{8,80}$/i;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  function createStore(browser, locks) {
    const keyFor = (id) => `${JOB_KEY_PREFIX}${id}`;
    const resultsKeyFor = (id) => `${RESULTS_KEY_PREFIX}${id}`;
    const invalid = () => new Error(t("Saved upload records are invalid."));
    const full = () => new Error(t("Upload history is full. Remove an old upload record before starting another."));
    const bytesFor = (job) => new TextEncoder().encode(JSON.stringify(job)).length;
    let initialized = false;
    let initializing = null;
    // The job last written in full, the item results saved after it, and the
    // jobs that have such results in storage.
    let savedId = "";
    let results = {};
    const separate = new Set();

    function withResults(job, saved) {
      if (!saved) return job;
      separate.add(job.id);
      return { ...job, items: job.items.map((item) => ({ ...item, ...saved[item.id] })) };
    }

    function entryFor(job) {
      if (!job || typeof job.id !== "string" || !ID.test(job.id) ||
          typeof job.ownerId !== "string" || !job.ownerId ||
          !Array.isArray(job.items) || job.items.length > Uploads.MAX_ITEMS ||
          typeof job.createdAt !== "string" || !Uploads.JOB_STATUSES.includes(job.status)) throw invalid();
      return { id: job.id, ownerId: job.ownerId, bytes: bytesFor(job), createdAt: job.createdAt,
        status: job.status, total: job.items.length,
        videos: job.items.filter((item) => item.mediaType === "video").length };
    }

    function checkedIndex(value) {
      if (value === undefined) return { schemaVersion: 2, jobs: [] };
      if (!value || value.schemaVersion !== 2 || !Array.isArray(value.jobs) ||
          value.jobs.length > MAX_JOBS) throw invalid();
      const seen = new Set();
      for (const entry of value.jobs) {
        if (!entry || typeof entry.id !== "string" || !ID.test(entry.id) ||
            typeof entry.ownerId !== "string" || !entry.ownerId ||
            !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 ||
            typeof entry.createdAt !== "string" || !Uploads.JOB_STATUSES.includes(entry.status) ||
            !Number.isSafeInteger(entry.total) || entry.total < 0 || entry.total > Uploads.MAX_ITEMS ||
            !Number.isSafeInteger(entry.videos) || entry.videos < 0 || entry.videos > entry.total ||
            seen.has(entry.id)) throw invalid();
        seen.add(entry.id);
      }
      if (value.jobs.reduce((sum, entry) => sum + entry.bytes, 0) > MAX_BYTES) throw invalid();
      return value;
    }

    async function readIndex() {
      return checkedIndex((await browser.storage.local.get(INDEX_KEY))[INDEX_KEY]);
    }

    async function ensureMigrated() {
      if (initialized) return;
      if (initializing) return initializing;
      initializing = locks.request(STORE_KEY, async () => {
        const stored = await browser.storage.local.get([INDEX_KEY, STORE_KEY]);
        let index = checkedIndex(stored[INDEX_KEY]);
        let legacy = stored[STORE_KEY];
        if (legacy === undefined) {
          initialized = true;
          return;
        }
        if (!Array.isArray(legacy) || legacy.length > MAX_JOBS) throw invalid();
        const remaining = legacy.map(entryFor);
        const ids = [...index.jobs, ...remaining].map((entry) => entry.id);
        if (ids.length > MAX_JOBS || new Set(ids).size !== ids.length ||
            [...index.jobs, ...remaining].reduce((sum, entry) => sum + entry.bytes, 0) > MAX_BYTES) throw invalid();
        // Move one job at a time. Each set replaces the shrinking legacy array
        // while adding its new key, so migration needs little extra space.
        while (legacy.length) {
          const job = legacy[0];
          const nextIndex = { schemaVersion: 2, jobs: [...index.jobs, entryFor(job)] };
          const nextLegacy = legacy.slice(1);
          await browser.storage.local.set({ [keyFor(job.id)]: job, [INDEX_KEY]: nextIndex,
            [STORE_KEY]: nextLegacy });
          index = nextIndex;
          legacy = nextLegacy;
        }
        await browser.storage.local.remove(STORE_KEY).catch(() => undefined);
        initialized = true;
      }).finally(() => { initializing = null; });
      return initializing;
    }

    async function list(ownerId) {
      await ensureMigrated();
      const entries = (await readIndex()).jobs.filter((entry) => entry.ownerId === ownerId);
      if (!entries.length) return [];
      const values = await browser.storage.local.get(entries.flatMap((entry) => [keyFor(entry.id), resultsKeyFor(entry.id)]));
      return entries.map((entry) => {
        const job = values[keyFor(entry.id)];
        if (!job || job.id !== entry.id || job.ownerId !== ownerId) throw invalid();
        return withResults(job, values[resultsKeyFor(entry.id)]);
      });
    }

    async function summaries(ownerId) {
      await ensureMigrated();
      return (await readIndex()).jobs.filter((entry) => entry.ownerId === ownerId);
    }

    async function get(id, ownerId) {
      await ensureMigrated();
      if (!(await readIndex()).jobs.some((entry) => entry.id === id && entry.ownerId === ownerId)) return null;
      const values = await browser.storage.local.get([keyFor(id), resultsKeyFor(id)]);
      const job = values[keyFor(id)];
      if (!job || job.id !== id || job.ownerId !== ownerId) throw invalid();
      return withResults(job, values[resultsKeyFor(id)]);
    }

    async function save(job) {
      await ensureMigrated();
      const entry = entryFor(job);
      return locks.request(STORE_KEY, async () => {
        const index = await readIndex();
        const previous = index.jobs.find((item) => item.id === entry.id);
        if (previous && previous.ownerId !== entry.ownerId) throw invalid();
        let jobs = previous
          ? index.jobs.map((item) => item.id === entry.id ? entry : item)
          : [...index.jobs, entry];
        // The oldest finished uploads make room. An unfinished one can still be
        // retried, so only the user removes it.
        const finished = jobs.filter((item) => item.status === "complete" && item.id !== entry.id)
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
        const dropped = [];
        while (jobs.length > MAX_JOBS || jobs.reduce((sum, item) => sum + item.bytes, 0) > MAX_BYTES) {
          const oldest = finished.pop();
          if (!oldest) throw full();
          jobs = jobs.filter((item) => item !== oldest);
          dropped.push(oldest.id);
        }
        // The full job replaces its separate results in the same write.
        const replaced = separate.has(entry.id) ? { [resultsKeyFor(entry.id)]: null } : {};
        await browser.storage.local.set({ [keyFor(entry.id)]: job, [INDEX_KEY]: { schemaVersion: 2, jobs }, ...replaced });
        separate.delete(entry.id);
        savedId = entry.id;
        results = {};
        const unused = [...Object.keys(replaced), ...dropped.flatMap((id) => [keyFor(id), resultsKeyFor(id)])];
        if (unused.length) await browser.storage.local.remove(unused).catch(() => undefined);
      });
    }

    async function saveItem(job, item) {
      if (savedId !== job.id || !Object.hasOwn(results, item.id) && Object.keys(results).length >= MAX_SEPARATE_RESULTS) {
        return save(job);
      }
      results = { ...results, [item.id]: { uploadStatus: item.uploadStatus, albumStatus: item.albumStatus,
        assetId: item.assetId, duplicate: item.duplicate, errorCode: item.errorCode } };
      separate.add(job.id);
      await browser.storage.local.set({ [resultsKeyFor(job.id)]: results });
    }

    async function remove(id, ownerId) {
      await ensureMigrated();
      return locks.request(STORE_KEY, async () => {
        const index = await readIndex();
        if (!index.jobs.some((entry) => entry.id === id && entry.ownerId === ownerId)) return;
        await browser.storage.local.set({ [INDEX_KEY]: {
          schemaVersion: 2, jobs: index.jobs.filter((entry) => entry.id !== id)
        } });
        await browser.storage.local.remove([keyFor(id), resultsKeyFor(id)]);
      });
    }
    return {
      list, summaries, get, save, saveItem, remove
    };
  }

  function validateRequest(value) {
    if (!value || value.incognito !== false || !Number.isFinite(value.createdAt) ||
        Date.now() - value.createdAt > 600000 || value.createdAt > Date.now() + 60000 ||
        !Array.isArray(value.items) || !value.items.length || value.items.length > 500) {
      throw new Error(t("The selected-media request expired or is invalid. Select the media again."));
    }
    if (value.connectionId !== undefined && !UUID.test(value.connectionId) ||
        value.albumId != null && !UUID.test(value.albumId) ||
        value.albumName !== undefined && (typeof value.albumName !== "string" || value.albumName.length > 200) ||
        value.autoStart !== undefined && typeof value.autoStart !== "boolean") {
      throw new Error(t("The selected-media destination is invalid. Choose it again."));
    }
    return {
      items: value.items,
      connectionId: value.connectionId || "",
      albumId: value.albumId || null,
      albumName: value.albumName || "",
      autoStart: value.autoStart === true
    };
  }

  async function initialize(options = {}) {
    const browser = options.browser || root.browser;
    const document = options.document || root.document;
    const location = options.location || root.location;
    const workspace = options.workspace || root.parent?.AnyDownloadWorkspace;
    const locks = options.locks || root.navigator.locks;
    const elements = {};
    for (const element of document.querySelectorAll("[id]")) elements[element.id] = element;
    const tab = await browser.tabs.getCurrent();
    if (browser.extension?.inIncognitoContext || tab?.incognito) {
      elements["private-notice"].hidden = false;
      elements["account-status"].textContent = t("Private window");
      return;
    }
    if (!locks) throw new Error(t("Firefox could not acquire upload locks. Reopen this page in a normal window."));
    const client = options.client || root.AnyDownloadIntegrations.create(browser);
    const provider = options.provider || root.ImageDownloaderImmich;
    const imageFetch = options.imageFetch || root.ImageDownloaderImageFetch;
    const store = createStore(browser, locks);
    let account = await client.status();
    let connections = [];
    let items = [];
    let files = [];
    let job = null;
    let busy = false;
    let actionController = null;
    let epoch = 0;
    let refreshGeneration = 0;
    let destinationId = "";
    let destinationJobId = null;
    let inputRestored = false;
    // Another tab holds the upload this page was opened for.
    let inputHeld = false;
    let restoring = null;
    let requestedConnectionId = "";
    let requestedAlbumId = null;
    let requestedAlbumName = "";
    let autoStart = false;
    let renderedJobId = null;
    let renderedRows = new Map();
    const params = new URL(location.href).searchParams;

    function error(message = "") {
      elements["error-banner"].textContent = message;
      elements["error-banner"].hidden = !message;
    }
    function preserveTransfer(event, link) {
      if (busy) {
        event.preventDefault();
        browser.tabs.create({ url: link.href, active: true }).catch(() => error(t("Firefox could not open that page.")));
        return;
      }
      const page = new URL(location.href);
      const target = new URL(link.href, page);
      if (page.searchParams.get("embedded") === "1" && workspace &&
          target.protocol === page.protocol && target.host === page.host && target.pathname === "/upload/upload.html") {
        event.preventDefault();
        workspace.open("upload", target.search);
      }
    }
    const selectedConnection = () => connections.find((entry) => entry.id === elements["connection-select"].value);
    function mediaLabel(values) {
      const total = Array.isArray(values) ? values.length : Number(values && values.total) || 0;
      const videos = Array.isArray(values) ? values.filter((item) => item.mediaType === "video").length
        : Number(values && values.videos) || 0;
      if (videos === total && total) return tn(total, "{count} video", "{count} videos");
      if (!videos) return tn(total, "{count} image", "{count} images");
      return tn(total, "{count} media file", "{count} media files");
    }
    // "2 of 5 images complete": the counted noun takes another case here, so
    // each media kind gets its own whole sentence.
    function progressLabel(values, complete) {
      const total = values.length;
      const videos = values.filter((item) => item.mediaType === "video").length;
      const unfinished = total - complete;
      if (videos === total && total) {
        return unfinished > 0
          ? tn(total, "{complete} of {count} video complete · {unfinished} unfinished.",
            "{complete} of {count} videos complete · {unfinished} unfinished.", { complete, unfinished })
          : tn(total, "{complete} of {count} video complete.", "{complete} of {count} videos complete.", { complete });
      }
      if (!videos) {
        return unfinished > 0
          ? tn(total, "{complete} of {count} image complete · {unfinished} unfinished.",
            "{complete} of {count} images complete · {unfinished} unfinished.", { complete, unfinished })
          : tn(total, "{complete} of {count} image complete.", "{complete} of {count} images complete.", { complete });
      }
      return unfinished > 0
        ? tn(total, "{complete} of {count} media file complete · {unfinished} unfinished.",
          "{complete} of {count} media files complete · {unfinished} unfinished.", { complete, unfinished })
        : tn(total, "{complete} of {count} media file complete.", "{complete} of {count} media files complete.", { complete });
    }
    function updateResultRow(item, entry) {
      const asset = item.assetId ? item.duplicate ? t("Already in Immich") : t("Uploaded to Immich") : {
        pending: t("Waiting to upload"), fetching: item.mediaType === "video" ? t("Reading video…") : t("Reading image…"),
        uploading: t("Uploading…"), failed: t("Upload failed"), uncertain: t("Upload needs confirmation"), cancelled: t("Cancelled")
      }[item.uploadStatus];
      const album = item.assetId && job.albumId ? {
        pending: t("Album step pending"), attaching: t("Adding to album…"), complete: t("Added to album"), failed: t("Album step failed")
      }[item.albumStatus] : "";
      // Separate status phrases joined by separators; the error text comes from the shared modules.
      const description = `${asset}${album ? ` · ${album}` : ""}${item.errorCode ? ` — ${localize(Uploads.errorMessage(item.errorCode))}` : ""}`;
      if (entry.title.textContent !== item.filename) entry.title.textContent = item.filename;
      if (entry.detail.textContent !== description) entry.detail.textContent = description;
      entry.row.dataset.complete = String(Boolean(item.assetId && ["none", "complete"].includes(item.albumStatus)));
      entry.row.dataset.error = String(Boolean(item.errorCode));
    }

    function render(changedItemId = null) {
      elements["account-status"].textContent = !account.signedIn ? t("Sign in on the Account page to connect a destination and upload.")
        : account.email ? t("Signed in as {email}", { email: account.email }) : t("Signed in as your AnyDownload account");
      elements["upload-content"].hidden = !account.signedIn;
      elements["signin-card"].hidden = account.signedIn;
      elements["connection-select"].disabled = busy || Boolean(job) || !connections.length;
      elements["album-select"].disabled = busy || Boolean(job) || !selectedConnection();
      elements["albums-button"].disabled = busy || Boolean(job) || !selectedConnection();
      elements["local-files"].disabled = busy;
      elements["start-button"].hidden = Boolean(job);
      elements["start-button"].disabled = busy || !selectedConnection() || !items.length;
      elements["start-label"].textContent = busy && !job ? t("Preparing upload…") : t("Upload media");
      elements["retry-button"].hidden = !job || job.status === "complete";
      const selectedMedia = job ? job.items : items;
      const retryLabel = selectedMedia.some((item) => item.mediaType === "video")
        ? selectedMedia.some((item) => item.mediaType !== "video") ? t("Retry unfinished media") : t("Retry unfinished videos")
        : t("Retry unfinished images");
      elements["retry-button"].textContent = busy ? t("Uploading…") : retryLabel;
      elements["retry-button"].disabled = busy || !selectedConnection() || Boolean(job &&
        (job.connectionId !== selectedConnection()?.id || job.serverUrl !== selectedConnection()?.serverUrl));
      elements["cancel-button"].disabled = !busy;
      elements["selection-count"].textContent = mediaLabel(selectedMedia);
      elements["selection-note"].textContent = job
        ? job.status === "complete" ? t("All media uploaded. Choose New upload to send more.") : t("To retry local media after reopening, choose the original files again.")
        : items.length ? t("Ready to upload. Choosing local files replaces this selection.") : t("Select up to 500 images and videos for one upload.");
      if (busy && job && job.status !== "complete") {
        elements["selection-note"].textContent = t("Uploading {media}. Keep this view open.", { media: mediaLabel(job.items) });
      }
      elements["progress-empty"].hidden = Boolean(job);
      elements["progress-panel"].dataset.state = job?.status || "ready";
      if (!job) {
        elements["progress-heading"].textContent = t("Ready when you are");
        elements["progress-summary"].textContent = t("No upload started.");
        elements["upload-progress"].max = 1;
        elements["upload-progress"].value = 0;
        if (renderedJobId !== null) elements["results-list"].replaceChildren();
        renderedJobId = null;
        renderedRows = new Map();
        return;
      }
      const complete = job.items.filter((item) => item.assetId && (item.albumStatus === "none" || item.albumStatus === "complete")).length;
      elements["progress-heading"].textContent = job.status === "complete" ? t("Upload complete") : busy ? t("Uploading…") : t("Ready to retry");
      elements["upload-progress"].max = job.items.length;
      elements["upload-progress"].value = complete;
      elements["progress-summary"].textContent = progressLabel(job.items, complete);
      if (renderedJobId !== job.id || renderedRows.size !== job.items.length) {
        renderedRows = new Map();
        const rows = job.items.map((item) => {
          const row = document.createElement("li");
          const title = document.createElement("strong");
          const detail = document.createElement("span");
          row.append(title, detail);
          const entry = { row, title, detail };
          renderedRows.set(item.id, entry);
          updateResultRow(item, entry);
          return row;
        });
        elements["results-list"].replaceChildren(...rows);
        renderedJobId = job.id;
      } else if (changedItemId && renderedRows.has(changedItemId)) {
        const item = job.items.find((candidate) => candidate.id === changedItemId);
        if (item) updateResultRow(item, renderedRows.get(changedItemId));
      } else {
        for (const item of job.items) updateResultRow(item, renderedRows.get(item.id));
      }
    }

    async function history() {
      const ownerId = account.ownerId;
      const currentEpoch = epoch;
      const savedJobs = await store.summaries(ownerId);
      if (!account.signedIn || account.ownerId !== ownerId || epoch !== currentEpoch) return;
      const rows = savedJobs.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).map((saved) => {
        const row = document.createElement("li");
        const link = document.createElement("a");
        link.href = `upload.html?job=${encodeURIComponent(saved.id)}`;
        link.addEventListener("click", (event) => preserveTransfer(event, link));
        const title = document.createElement("strong");
        title.textContent = t("{media} to Immich", { media: mediaLabel(saved) });
        const date = document.createElement("span");
        const createdAt = new Date(saved.createdAt).toLocaleString();
        date.textContent = createdAt;
        link.append(title, date);
        const status = document.createElement("span");
        status.className = "status-badge";
        status.dataset.tone = { complete: "success", running: "busy", queued: "" }[saved.status] ?? "warning";
        status.textContent = { complete: t("Complete"), running: t("Uploading"), queued: t("Ready") }[saved.status] || t("Needs attention");
        const remove = document.createElement("button");
        remove.type = "button";
        remove.textContent = t("Remove record");
        remove.ariaLabel = t("Remove upload record: {media} to Immich, {date}", { media: mediaLabel(saved), date: createdAt });
        remove.disabled = busy && job?.id === saved.id;
        remove.addEventListener("click", () => act(async () => {
          await locks.request(`upload:${saved.id}`, { ifAvailable: true }, async (lock) => {
            if (!lock) throw new Error(t("This upload is active in another tab."));
            await store.remove(saved.id, account.ownerId);
            if (job?.id === saved.id) { job = null; items = []; files = []; }
          });
        }));
        row.append(link, status, remove);
        return row;
      });
      elements["history-list"].replaceChildren(...rows);
      elements["history-empty"].hidden = rows.length > 0;
    }

    function setAlbums() {
      const connection = selectedConnection();
      destinationId = connection?.id || "";
      destinationJobId = job?.id || null;
      const library = document.createElement("option");
      library.value = "";
      library.textContent = t("Library — no album");
      elements["album-select"].replaceChildren(library);
      const requestedId = !job && connection?.id === requestedConnectionId ? requestedAlbumId : null;
      const defaultId = job ? job.albumId : requestedId || connection?.defaultAlbumId;
      if (defaultId) {
        const saved = document.createElement("option");
        saved.value = defaultId;
        saved.textContent = requestedId && requestedAlbumName
          ? requestedAlbumName
          : t("Saved album — load albums to check access");
        elements["album-select"].append(saved);
        elements["album-select"].value = defaultId;
      }
      elements["connection-note"].textContent = connection?.serverUrl || t("Connect Immich in Integrations first.");
      render();
    }

    async function refresh() {
      const generation = ++refreshGeneration;
      const previousOwner = account.ownerId;
      const next = await client.status();
      if (generation !== refreshGeneration) return;
      account = next;
      if (!account.signedIn || account.ownerId !== previousOwner) {
        epoch += 1;
        actionController?.abort();
        client.cancel();
        items = []; files = []; job = null;
        if (previousOwner) inputRestored = true;
        connections = [];
        elements["connection-select"].replaceChildren();
        elements["local-files"].value = "";
        elements["results-list"].replaceChildren();
        elements["history-list"].replaceChildren();
      }
      render();
      if (account.signedIn) {
        const values = await client.list();
        if (generation !== refreshGeneration) return;
        connections = values;
        const previous = job?.connectionId || elements["connection-select"].value;
        elements["connection-select"].replaceChildren(...connections.map((connection) => {
          const option = document.createElement("option");
          option.value = connection.id;
          option.textContent = `Immich · ${connection.serverUrl}`;
          return option;
        }));
        if (!connections.length) {
          const option = document.createElement("option");
          option.value = "";
          option.textContent = t("No connected servers");
          elements["connection-select"].append(option);
        }
        if (connections.some((connection) => connection.id === previous)) elements["connection-select"].value = previous;
        try {
          await restoreInput();
          if (inputHeld) { inputHeld = false; error(); }
        } catch (failure) {
          // The page works without it: recent uploads and a new selection.
          inputHeld = !inputRestored;
          error(localize(failure.message));
        }
        if (generation !== refreshGeneration) return;
        if (job && !connections.some((connection) => connection.id === job.connectionId && connection.serverUrl === job.serverUrl)) {
          client.cancel();
          error(t("This connection was deleted or its server changed. Create a new upload with the reconfigured connection."));
        }
        await history();
      }
      if (generation !== refreshGeneration) return;
      if (destinationId !== (selectedConnection()?.id || "") || destinationJobId !== (job?.id || null)) setAlbums();
      else render();
    }

    async function act(callback) {
      if (busy) return;
      busy = true;
      actionController = new AbortController();
      error(); render();
      try { await callback(actionController.signal); }
      catch (failure) { error(localize(failure.message) || t("The upload could not finish. Retry unfinished steps.")); }
      finally {
        busy = false; actionController = null; render();
        await history().catch(() => undefined);
      }
    }

    async function restoreInput() {
      if (inputRestored || !account.signedIn) return;
      if (restoring) return restoring;
      const ownerId = account.ownerId;
      const currentEpoch = epoch;
      const current = () => account.signedIn && account.ownerId === ownerId && epoch === currentEpoch;
      restoring = (async () => {
        const requestId = params.get("request");
        const jobId = params.get("job");
        if (requestId) {
          if (!ID.test(requestId)) throw new Error(t("Invalid selected-media request."));
          const key = `uploadJobRequest:${requestId}`;
          const selected = validateRequest((await browser.storage.session.get(key))[key]);
          if (!current()) return;
          items = selected.items;
          requestedConnectionId = selected.connectionId;
          requestedAlbumId = selected.albumId;
          requestedAlbumName = selected.albumName;
          autoStart = selected.autoStart;
          if (requestedConnectionId && connections.some((connection) => connection.id === requestedConnectionId)) {
            elements["connection-select"].value = requestedConnectionId;
          }
          await browser.storage.session.remove(key);
        } else if (jobId) {
          if (!ID.test(jobId)) throw new Error(t("Invalid saved upload."));
          await locks.request(`upload:${jobId}`, { ifAvailable: true }, async (lock) => {
            if (!lock) throw Object.assign(new Error(t("This upload is active in another tab. Use that tab to control it.")), { held: true });
            const saved = await store.get(jobId, ownerId);
            if (!current()) return;
            if (!saved) throw new Error(t("This upload is unavailable for the signed-in account."));
            const restored = Uploads.recoverJob(saved);
            await store.save(restored);
            if (current()) {
              job = restored;
              if (connections.some((connection) => connection.id === job.connectionId)) elements["connection-select"].value = job.connectionId;
            }
          });
        }
        if (current()) inputRestored = true;
      })();
      try { await restoring; }
      catch (failure) {
        // Asking again helps only while another tab holds the upload.
        if (current() && !failure.held) inputRestored = true;
        throw failure;
      } finally { restoring = null; }
    }

    function permissions(connection, requestedItems, existingOnly = false) {
      const origins = new Set([provider.permissionPattern(connection.serverUrl)]);
      for (const item of requestedItems) if (item.url) {
        const url = new URL(item.url);
        if (["http:", "https:"].includes(url.protocol)) origins.add(`${url.protocol}//${url.hostname}/*`);
      }
      if (existingOnly) return browser.permissions.contains({ origins: [...origins] });
      // Invoked directly by the click handler, before awaiting anything.
      return browser.permissions.request({ origins: [...origins] });
    }

    function permissionError(failure) {
      // An address that is refused before any request names its own reason.
      error(failure.code ? localize(failure.message) : t("Firefox could not request access to the server and media hosts."));
    }

    async function fetchImage(item, signal) {
      if (item.source === "file") {
        const file = files.find((candidate) => Core.sanitizeFilename(candidate.name) === item.filename &&
          candidate.size === item.size && candidate.lastModified === item.lastModified);
        if (!file) { const missing = new Error("Reselect the original local media file."); missing.code = "file_required"; throw missing; }
        return file;
      }
      const fetchMedia = imageFetch.fetchMediaBlob || imageFetch.fetchMediaBytes;
      return fetchMedia(item.url, item.mediaType, signal, {
        permissionContains: (pattern) => browser.permissions.contains({ origins: [pattern] })
      });
    }

    function begin(retry, existingPermissionOnly = false) {
      if (busy || !account.signedIn) return;
      const connection = selectedConnection();
      if (!connection) return;
      const requestedOwner = account.ownerId;
      const currentEpoch = epoch;
      const requestedAlbum = retry ? job.albumId : elements["album-select"].value || null;
      const requestedItems = retry ? job.items : structuredClone(items);
      let permission;
      try { permission = permissions(connection, requestedItems, existingPermissionOnly); }
      catch (failure) { permissionError(failure); return; }
      return act(async (actionSignal) => {
        if (!await permission) throw new Error(existingPermissionOnly
          ? t("Media access changed before the upload started. Return to Media and choose Upload selected again.")
          : t("Server and source-media access is required. Click Upload or Retry to grant it."));
        actionSignal.throwIfAborted();
        const status = await client.status();
        actionSignal.throwIfAborted();
        if (!status.signedIn || status.ownerId !== requestedOwner || account.ownerId !== requestedOwner || epoch !== currentEpoch) {
          throw new Error(t("The account changed. Reopen Uploads."));
        }
        if (!retry) {
          const created = Uploads.createJob(requestedItems, { ownerId: requestedOwner, connectionId: connection.id,
            serverUrl: connection.serverUrl, albumId: requestedAlbum });
          await store.save(created);
          job = created;
          root.history?.replaceState(null, "", `?job=${encodeURIComponent(job.id)}`);
        }
        if (job.connectionId !== connection.id || job.serverUrl !== connection.serverUrl || job.ownerId !== account.ownerId) {
          throw new Error(t("The saved connection changed. Create a new upload for this server."));
        }
        const activeJob = job;
        await locks.request(`upload:${activeJob.id}`, { ifAvailable: true }, async (lock) => {
          if (!lock) throw new Error(t("This upload is active in another tab. Use that tab to control it."));
          // Reload inside the lock so two tabs cannot retry a stale asset upload.
          job = Uploads.recoverJob(await store.get(activeJob.id, account.ownerId));
          // A failed checkpoint can leave a confirmed asset only in this tab's memory.
          // Save that identity before retrying; never throw it away and upload again.
          const retained = Uploads.recoverJob(activeJob);
          if (["id", "ownerId", "connectionId", "serverUrl", "albumId"].every((key) => retained[key] === job[key])) {
            for (const [index, item] of job.items.entries()) {
              const known = retained.items[index];
              if (!known || !known.assetId || !["id", "url", "source", "filename", "mediaType", "size", "lastModified"].every((key) => known[key] === item[key])) continue;
              if (!item.assetId) Object.assign(item, { assetId: known.assetId, duplicate: known.duplicate,
                uploadStatus: "complete", albumStatus: known.albumStatus, errorCode: known.errorCode });
              else if (item.assetId === known.assetId && known.albumStatus === "complete") {
                item.albumStatus = "complete";
                item.errorCode = "";
              }
            }
          }
          job = Uploads.recoverJob(job);
          await store.save(job);
          actionSignal.throwIfAborted();
          if (!retry) await client.defaultAlbum(connection.id, job.albumId);
          const runningJob = job;
          await client.withCredential(connection, async (credential, { signal }) => {
            if (epoch !== currentEpoch) throw new Error(t("The account changed. Reopen Uploads."));
            const combined = AbortSignal.any([signal, actionSignal]);
            combined.throwIfAborted();
            render();
            elements["progress-panel"].scrollIntoView({ block: "start" });
            elements["progress-heading"].focus?.({ preventScroll: true });
            await Uploads.run(runningJob, { credential, signal: combined, provider, fetchImage,
              onChange: async (changed, changedItem, durable) => {
                if (durable !== false) await (changedItem ? store.saveItem(changed, changedItem) : store.save(changed));
                if (epoch === currentEpoch) { job = changed; render(changedItem?.id); }
              }
            });
          });
        });
      });
    }

    elements["connection-select"].addEventListener("change", setAlbums);
    elements["albums-button"].addEventListener("click", () => {
      if (busy) return;
      const connection = selectedConnection();
      if (!connection) return;
      let permission;
      try { permission = permissions(connection, []); }
      catch (failure) { permissionError(failure); return; }
      act(async (actionSignal) => {
        if (!await permission) throw new Error(t("Grant access to the Immich server to list albums."));
        actionSignal.throwIfAborted();
        const albums = await client.withCredential(connection, (credential, { signal }) =>
          provider.listAlbums(credential, { signal: AbortSignal.any([signal, actionSignal]) }));
        const previous = elements["album-select"].value;
        setAlbums();
        // Remove the unverified saved choice; a missing album must not silently become the library.
        while (elements["album-select"].options.length > 1) elements["album-select"].remove(1);
        for (const album of albums) {
          const option = document.createElement("option"); option.value = album.id; option.textContent = album.name;
          elements["album-select"].append(option);
        }
        if (previous && !albums.some((album) => album.id === previous)) {
          const unavailable = document.createElement("option"); unavailable.value = previous;
          unavailable.textContent = t("Saved album unavailable — choose another album or Library");
          elements["album-select"].append(unavailable);
          error(t("The saved album is no longer writable. Choose an available destination before uploading."));
        }
        elements["album-select"].value = previous;
      });
    });
    elements["local-files"].addEventListener("change", () => {
      if (busy) return;
      files = [...elements["local-files"].files];
      if (files.length > 500) { files = []; error(t("Choose at most 500 images and videos.")); }
      // A new selection replaces what the page was opened with.
      if (!job) inputRestored = true;
      if (!job) items = files.map((file) => ({ source: "file", filename: file.name, size: file.size,
        lastModified: file.lastModified,
        mediaType: /^video\//i.test(file.type) || /\.(?:m4v|mkv|mov|mp4|ogg|ogv|webm)$/i.test(file.name) ? "video" : "image" }));
      render();
    });
    elements["start-button"].addEventListener("click", () => begin(false));
    elements["retry-button"].addEventListener("click", () => begin(true));
    elements["cancel-button"].addEventListener("click", () => { actionController?.abort(); client.cancel(); });
    root.addEventListener?.("pagehide", () => { epoch += 1; client.dispose(); files = []; items = []; }, { once: true });
    root.addEventListener?.("focus", () => { if (!busy) refresh().catch(() => error(t("Could not refresh your account. Reopen this page."))); });
    // Only another account or withdrawn consent matters here, not a token rotation or a sync.
    const { identity } = root.AnyDownloadIntegrations || require("../shared/integrations.js");
    browser.storage.onChanged.addListener((changes, area) => {
      const change = area === "local" && changes["cloudSync:v1"];
      if (change && identity(change.oldValue) !== identity(change.newValue)) refresh().catch(() => { client.cancel(); error(t("Account access changed. Reopen this page.")); });
    });
    browser.runtime.onMessage.addListener((message, sender) => {
      if (message?.type === "INTEGRATIONS_CHANGED" && sender?.id === browser.runtime.id) refresh().catch(() => { client.cancel(); error(t("The saved connection changed. Reopen this page.")); });
    });
    for (const link of document.querySelectorAll("a")) link.addEventListener("click", (event) => preserveTransfer(event, link), true);

    await refresh();
    render();
    if (autoStart && items.length && selectedConnection()) {
      autoStart = false;
      await begin(false, true);
    }
    return { store, begin, refresh, get job() { return job; } };
  }

  const api = { initialize, createStore, validateRequest, STORE_KEY, INDEX_KEY, JOB_KEY_PREFIX, RESULTS_KEY_PREFIX };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.AnyDownloadUploadPage = api;
  if (root.document && root.browser) root.document.addEventListener("DOMContentLoaded", () => {
    initialize().catch((failure) => {
      const banner = root.document.getElementById("error-banner");
      banner.hidden = false; banner.textContent = localize(failure.message) || t("Uploads could not open.");
    });
  }, { once: true });
})(globalThis);
