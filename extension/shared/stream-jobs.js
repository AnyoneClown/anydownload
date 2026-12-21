(function attachAnyDownloadStreamJobs(root) {
  "use strict";

  // Streaming downloads run in the background page or, for private windows
  // and the video engine, on the Streaming video page; not in the download
  // queue. This is the small record kept about each of them so that the
  // media manager and the Downloads page can show progress and, afterwards,
  // history.
  //
  // The background page is the only writer. Jobs that are running, and every
  // job of a private window, live in session storage; finished jobs of normal
  // windows are moved to local storage so that they survive a restart.
  //
  // Whoever is working on a job holds a Web Lock named after it. A job that
  // is recorded as running while nobody holds its lock belongs to a page that
  // was closed or crashed, or to a background page Firefox stopped.

  const Streams = root.AnyDownloadStreams || (
    typeof module === "object" && module.exports ? require("./streams.js") : null
  );

  const SESSION_KEY = "streamJobs:v1";
  const HISTORY_KEY = "streamHistory:v1";
  const MESSAGE = "STREAM_JOB";
  const CANCEL_MESSAGE = "STREAM_JOB_CANCEL";
  const LOCK_PREFIX = "anydownload-stream-job:";
  const MAX_SESSION_JOBS = 40;
  const MAX_HISTORY_JOBS = 50;
  const ID_PATTERN = /^[a-z0-9-]{8,120}$/i;
  const KEY_PATTERN = /^[a-f0-9]{8,64}$/;
  const ACTIVE_STATES = Object.freeze(["downloading", "saving"]);
  const FINAL_STATES = Object.freeze(["complete", "failed", "cancelled"]);
  // A page reports about once a second; this long without a report and
  // without its lock means the page is gone.
  const STALE_AFTER_MS = 6000;
  const CLOSED_TAB_ERROR = "The Streaming video tab was closed before the video was saved.";
  const INTERRUPTED_ERROR = "The download was interrupted before the video was saved.";

  // What to say about a job nobody is working on any more.
  function orphanError(job) {
    return job && Number.isInteger(job.tabId) ? CLOSED_TAB_ERROR : INTERRUPTED_ERROR;
  }

  function isActive(job) {
    return Boolean(job) && ACTIVE_STATES.includes(job.state);
  }

  function count(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : 0;
  }

  function tabNumber(value) {
    return Number.isInteger(value) && value >= 0 ? value : null;
  }

  function lockName(id) {
    return `${LOCK_PREFIX}${id}`;
  }

  function normalizeJob(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return null;
    }
    const id = typeof value.id === "string" && ID_PATTERN.test(value.id) ? value.id : "";
    const state = [...ACTIVE_STATES, ...FINAL_STATES].includes(value.state) ? value.state : "";
    if (!id || !state || typeof value.incognito !== "boolean") {
      return null;
    }
    let source = "";
    if (value.source) {
      try {
        source = Streams.resolveHttpUrl(String(value.source));
      } catch (_error) {
        source = "";
      }
    }
    const createdAt = count(value.createdAt);
    const updatedAt = Math.max(createdAt, count(value.updatedAt));
    const final = FINAL_STATES.includes(state);
    return {
      id,
      // Names the stream without keeping its address (see Streams.streamKey).
      key: typeof value.key === "string" && KEY_PATTERN.test(value.key) ? value.key : "",
      incognito: value.incognito,
      state,
      title: Streams.boundedText(value.title, 300),
      filename: Streams.boundedText(value.filename, 240),
      quality: Streams.boundedText(value.quality, 80),
      source,
      folder: Streams.boundedText(value.folder, 300),
      // Why the job failed or, for a saved video, what its file lacks.
      error: final ? Streams.boundedText(value.error, 500) : "",
      bytes: count(value.bytes),
      partsDone: Math.floor(count(value.partsDone)),
      partsTotal: Math.floor(count(value.partsTotal)),
      seconds: count(value.seconds),
      durationSeconds: count(value.durationSeconds),
      // The server or the connection does not answer; the job keeps trying.
      waiting: state === "downloading" && value.waiting === true,
      createdAt,
      updatedAt,
      finishedAt: final ? count(value.finishedAt) || updatedAt : 0,
      tabId: final ? null : tabNumber(value.tabId),
      downloadId: state === "complete" ? tabNumber(value.downloadId) : null
    };
  }

  function normalizeList(value, maximum) {
    const seen = new Set();
    const jobs = [];
    for (const candidate of Array.isArray(value) ? value : []) {
      const job = normalizeJob(candidate);
      if (!job || seen.has(job.id)) {
        continue;
      }
      seen.add(job.id);
      jobs.push(job);
    }
    jobs.sort((left, right) => right.createdAt - left.createdAt);
    return jobs.slice(0, maximum);
  }

  // Drops finished jobs first when the list is full: a running job must stay.
  function capSession(jobs) {
    if (jobs.length <= MAX_SESSION_JOBS) {
      return jobs;
    }
    const kept = jobs.filter(isActive).slice(0, MAX_SESSION_JOBS);
    for (const job of jobs) {
      if (kept.length >= MAX_SESSION_JOBS) {
        break;
      }
      if (!isActive(job)) {
        kept.push(job);
      }
    }
    return kept.sort((left, right) => right.createdAt - left.createdAt);
  }

  function createStore(browserObject) {
    let queue = Promise.resolve();

    function locked(task) {
      const run = queue.catch(() => undefined).then(task);
      queue = run.catch(() => undefined);
      return run;
    }

    async function read(area, key, maximum) {
      try {
        const stored = await area.get(key);
        return normalizeList(stored && stored[key], maximum);
      } catch (_error) {
        return [];
      }
    }

    const readSession = () => read(browserObject.storage.session, SESSION_KEY, MAX_SESSION_JOBS);
    const readHistory = () => read(browserObject.storage.local, HISTORY_KEY, MAX_HISTORY_JOBS);

    // Stores a report from the Streaming video page.
    function update(value) {
      const job = normalizeJob(value);
      if (!job) {
        return Promise.resolve({ ok: false, error: "The streaming job report is invalid." });
      }
      return locked(async () => {
        const session = await readSession();
        const previous = session.find((candidate) => candidate.id === job.id);
        if (previous && !isActive(previous)) {
          // A report that arrives after the job ended does not reopen it.
          return { ok: true };
        }
        if (previous) {
          job.createdAt = previous.createdAt || job.createdAt;
        } else if (isActive(job) && !job.incognito &&
          (await readHistory()).some((candidate) => candidate.id === job.id)) {
          return { ok: true };
        }
        const others = session.filter((candidate) => candidate.id !== job.id);
        if (isActive(job) || job.incognito) {
          await browserObject.storage.session.set({ [SESSION_KEY]: capSession([job, ...others]) });
          return { ok: true };
        }
        const history = await readHistory();
        await browserObject.storage.local.set({
          [HISTORY_KEY]: normalizeList([job, ...history.filter((candidate) => candidate.id !== job.id)], MAX_HISTORY_JOBS)
        });
        await browserObject.storage.session.set({ [SESSION_KEY]: others });
        return { ok: true };
      });
    }

    function list(incognito) {
      const privateContext = incognito === true;
      return locked(async () => {
        const session = (await readSession()).filter((job) => job.incognito === privateContext);
        const history = privateContext ? [] : await readHistory();
        return {
          ok: true,
          jobs: [...session, ...history].sort((left, right) => right.createdAt - left.createdAt)
        };
      });
    }

    // Removes finished jobs of one browsing mode from the list; with `all`,
    // running ones too, because nothing of that mode is open any more.
    function clear(incognito, all) {
      const privateContext = incognito === true;
      return locked(async () => {
        const session = await readSession();
        const kept = session.filter((job) => job.incognito !== privateContext || !all && isActive(job));
        if (kept.length !== session.length) {
          await browserObject.storage.session.set({ [SESSION_KEY]: kept });
        }
        if (!privateContext) {
          await browserObject.storage.local.remove(HISTORY_KEY);
        }
        return { ok: true };
      });
    }

    // Ends a job whose page is gone. Only a job that still counts as running
    // and has not reported recently can be ended this way.
    function interrupt(id, now) {
      return locked(async () => {
        const session = await readSession();
        const job = session.find((candidate) => candidate.id === id);
        const currentTime = Number.isFinite(now) ? now : Date.now();
        if (!job || !isActive(job) || currentTime - job.updatedAt < STALE_AFTER_MS) {
          return { ok: true, changed: false };
        }
        return { ok: true, changed: true, job: { ...job, state: "failed", error: orphanError(job), updatedAt: currentTime, finishedAt: currentTime } };
      }).then(async (result) => {
        if (result.changed) {
          await update(result.job);
        }
        return { ok: true, changed: result.changed };
      });
    }

    function handleMessage(message) {
      if (!message || message.type !== MESSAGE) {
        return undefined;
      }
      const failed = (error) => ({ ok: false, error: error && error.message ? error.message : String(error) });
      if (message.action === "update") {
        return update(message.job).catch(failed);
      }
      if (message.action === "list") {
        return list(message.incognito === true).catch(failed);
      }
      if (message.action === "clear") {
        return clear(message.incognito === true).catch(failed);
      }
      if (message.action === "interrupt") {
        return typeof message.id === "string" && ID_PATTERN.test(message.id)
          ? interrupt(message.id).catch(failed)
          : Promise.resolve({ ok: false, error: "The streaming job identifier is invalid." });
      }
      return Promise.resolve({ ok: false, error: "Unknown streaming job action." });
    }

    return { clear, handleMessage, interrupt, list, update };
  }

  // The names of the job locks that pages of this browsing mode hold.
  async function heldLocks(navigatorObject) {
    const held = new Set();
    try {
      const snapshot = await navigatorObject.locks.query();
      for (const lock of snapshot && Array.isArray(snapshot.held) ? snapshot.held : []) {
        if (lock && typeof lock.name === "string" && lock.name.startsWith(LOCK_PREFIX)) {
          held.add(lock.name);
        }
      }
    } catch (_error) {
      return null;
    }
    return held;
  }

  // What a page shows for a job: a running job whose page is gone has failed.
  function withLiveness(job, held, now) {
    if (!isActive(job) || !held || held.has(lockName(job.id))) {
      return { job, orphaned: false };
    }
    const currentTime = Number.isFinite(now) ? now : Date.now();
    if (currentTime - job.updatedAt < STALE_AFTER_MS) {
      return { job, orphaned: false };
    }
    return {
      job: { ...job, state: "failed", error: orphanError(job), finishedAt: job.updatedAt, tabId: null },
      orphaned: true
    };
  }

  // How far a running job is: a fraction of the whole (null while unknown),
  // the average speed, and the time left at that speed.
  function progressOf(job, now) {
    const result = { fraction: null, bytesPerSecond: 0, secondsLeft: null };
    if (!job) {
      return result;
    }
    if (job.partsTotal > 0) {
      result.fraction = Math.min(1, job.partsDone / job.partsTotal);
    } else if (job.durationSeconds > 0) {
      result.fraction = Math.min(1, job.seconds / job.durationSeconds);
    }
    const currentTime = Number.isFinite(now) ? now : Date.now();
    const elapsed = (currentTime - job.createdAt) / 1000;
    if (elapsed >= 1) {
      result.bytesPerSecond = job.bytes / elapsed;
      // The first seconds say little about the rest.
      if (elapsed >= 3 && result.fraction !== null && result.fraction >= 0.02 && result.fraction < 1) {
        result.secondsLeft = Math.max(1, Math.round(elapsed * (1 - result.fraction) / result.fraction));
      }
    }
    return result;
  }

  const api = Object.freeze({
    ACTIVE_STATES,
    CANCEL_MESSAGE,
    CLOSED_TAB_ERROR,
    FINAL_STATES,
    HISTORY_KEY,
    INTERRUPTED_ERROR,
    LOCK_PREFIX,
    MAX_HISTORY_JOBS,
    MAX_SESSION_JOBS,
    MESSAGE,
    SESSION_KEY,
    STALE_AFTER_MS,
    createStore,
    heldLocks,
    isActive,
    lockName,
    normalizeJob,
    progressOf,
    withLiveness
  });

  root.AnyDownloadStreamJobs = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }

  const inBackgroundPage = Boolean(
    root.location && /\/_generated_background_page\.html$/.test(String(root.location.pathname || ""))
  );
  const runtime = root.browser && root.browser.runtime;
  if (inBackgroundPage && runtime && runtime.onMessage) {
    const store = createStore(root.browser);
    // The background page reports its own jobs to the store directly.
    root.AnyDownloadStreamJobStore = store;
    runtime.onMessage.addListener((message) => store.handleMessage(message));
  }
})(typeof globalThis === "object" ? globalThis : this);
