(function attachImageDownloaderDownloadQueue(root) {
  "use strict";

  const SCHEMA_VERSION = 1;
  const MAX_BATCH_SIZE = 1500;
  const MAX_STORED_TASKS = 5000;
  const MAX_STORED_JOBS = 100;
  const MAX_HISTORY_ITEMS = 100;
  const MAX_BATCH_TOTAL_URL_LENGTH = 2000000;
  const MAX_HTTP_URL_LENGTH = 16384;
  const MAX_DATA_URL_LENGTH = 500000;
  const MAX_CONCURRENCY = 16;
  const MAX_ID_LENGTH = 128;
  const MAX_LABEL_LENGTH = 200;
  const MAX_FOLDER_LENGTH = 240;
  const MAX_FILENAME_LENGTH = 180;
  const MAX_ERROR_LENGTH = 500;
  const MAX_SOURCE_LENGTH = 500;
  const MAX_SITE_KEY_LENGTH = 300;
  // Automatic retries are bounded per manual start: two more attempts, the
  // first after a short pause and the second after a longer one.
  const AUTO_RETRY_LIMIT = 2;
  const AUTO_RETRY_DELAYS_MS = Object.freeze([5000, 30000]);
  const MAX_AUTO_RETRY_DELAY_MS = 30000;
  // A try that went on with a broken file and got this much more of it has not
  // failed: the file keeps all its retries, so a long one gets through a
  // connection that breaks again and again.
  const RESUME_PROGRESS_BYTES = 1024 * 1024;
  // A host that fails this many different files in a row, while none comes
  // through, is down or limits requests: its other files wait instead of
  // failing one by one. After each wait one file is tried. The waits double
  // from half a minute to five minutes; when the last one ends the same way,
  // every remaining file is tried once and fails on its own answer.
  const HOST_HOLD_FAILURES = 3;
  const HOST_HOLD_DELAY_MS = 30000;
  const MAX_HOST_HOLD_DELAY_MS = 300000;
  const HOST_HOLD_LIMIT = 6;
  const COMPLETION_NOTICE_MIN_TASKS = 2;
  // Interruptions that a later attempt can plausibly fix. User cancellation,
  // file and disk errors and permanent server answers are never retried.
  const TRANSIENT_ERRORS = new Set([
    "NETWORK_FAILED",
    "NETWORK_TIMEOUT",
    "NETWORK_DISCONNECTED",
    "NETWORK_SERVER_DOWN",
    "SERVER_FAILED",
    "CRASH"
  ]);
  const TERMINAL_STATUSES = new Set(["complete", "interrupted", "cancelled"]);
  const TASK_STATUSES = new Set([
    "queued",
    "starting",
    "in_progress",
    "paused",
    "complete",
    "interrupted",
    "cancelled"
  ]);
  const ACTIVE_STATUSES = new Set(["starting", "in_progress"]);
  const normalizedStates = new WeakSet();
  let generatedIdSequence = 0;

  function markNormalizedState(state) {
    normalizedStates.add(state);
    return state;
  }

  function isRecord(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
  }

  function read(value, key, fallback) {
    if (!isRecord(value)) {
      return fallback;
    }
    try {
      return value[key];
    } catch (_error) {
      return fallback;
    }
  }

  function finiteInteger(value, fallback, maximum) {
    let number;
    try {
      number = Number(value);
    } catch (_error) {
      return fallback;
    }
    if (!Number.isFinite(number)) {
      return fallback;
    }
    return Math.min(maximum, Math.max(0, Math.floor(number)));
  }

  function timestamp(value, fallback) {
    const result = finiteInteger(value, fallback, Number.MAX_SAFE_INTEGER);
    return result > 0 ? result : fallback;
  }

  function resolveNow(input) {
    let value = input;
    if (typeof input === "function") {
      try {
        value = input();
      } catch (_error) {
        value = undefined;
      }
    }
    return timestamp(value, Date.now());
  }

  function boundedString(value, maximum, fallback) {
    let text;
    try {
      text = String(value == null ? "" : value);
    } catch (_error) {
      return fallback || "";
    }
    return text.slice(0, maximum) || fallback || "";
  }

  function safeId(value) {
    return boundedString(value, MAX_ID_LENGTH, "")
      .replace(/[^a-z0-9._:-]/gi, "-")
      .replace(/-+/g, "-")
      .replace(/^[-.:]+|[-.:]+$/g, "");
  }

  function nextGeneratedId(kind, now) {
    generatedIdSequence = (generatedIdSequence + 1) % 0x1000000;
    let random = "";
    try {
      if (root.crypto && typeof root.crypto.getRandomValues === "function") {
        const values = new Uint32Array(1);
        root.crypto.getRandomValues(values);
        random = values[0].toString(36);
      }
    } catch (_error) {
      random = "";
    }
    return `${kind}-${now.toString(36)}-${generatedIdSequence.toString(36)}${random ? `-${random}` : ""}`;
  }

  function makeUniqueId(kind, now, idFactory, index, usedIds) {
    let candidate = "";
    if (typeof idFactory === "function") {
      try {
        candidate = safeId(idFactory(kind, index));
      } catch (_error) {
        candidate = "";
      }
    }
    candidate = candidate || nextGeneratedId(kind, now);
    let unique = candidate;
    let suffix = 2;
    while (usedIds.has(unique)) {
      const ending = `-${suffix}`;
      unique = `${candidate.slice(0, MAX_ID_LENGTH - ending.length)}${ending}`;
      suffix += 1;
    }
    usedIds.add(unique);
    return unique;
  }

  function dayKey(input) {
    const now = resolveNow(input);
    let date = new Date(now);
    if (!Number.isFinite(date.getTime())) {
      date = new Date();
    }
    return [
      String(date.getFullYear()).padStart(4, "0"),
      String(date.getMonth() + 1).padStart(2, "0"),
      String(date.getDate()).padStart(2, "0")
    ].join("-");
  }

  function emptyCounter() {
    return {
      enqueued: 0,
      completed: 0,
      interrupted: 0,
      cancelled: 0,
      bytesDownloaded: 0
    };
  }

  function normalizeCounter(value) {
    return {
      enqueued: finiteInteger(read(value, "enqueued", 0), 0, Number.MAX_SAFE_INTEGER),
      completed: finiteInteger(read(value, "completed", 0), 0, Number.MAX_SAFE_INTEGER),
      interrupted: finiteInteger(read(value, "interrupted", 0), 0, Number.MAX_SAFE_INTEGER),
      cancelled: finiteInteger(read(value, "cancelled", 0), 0, Number.MAX_SAFE_INTEGER),
      bytesDownloaded: finiteInteger(read(value, "bytesDownloaded", 0), 0, Number.MAX_SAFE_INTEGER)
    };
  }

  function emptyState(input) {
    const now = resolveNow(input);
    return markNormalizedState({
      schemaVersion: SCHEMA_VERSION,
      jobs: [],
      hosts: {},
      history: [],
      stats: {
        lifetime: emptyCounter(),
        today: { date: dayKey(now), ...emptyCounter() }
      }
    });
  }

  function validateUrl(value) {
    if (typeof value !== "string" || !value) {
      return { ok: false, error: "Missing media URL." };
    }
    if (value.startsWith("data:")) {
      if (!/^data:(?:image|video)\/[a-z0-9.+-]+[;,]/i.test(value)) {
        return { ok: false, error: "Only image and video data URLs are allowed." };
      }
      if (value.length > MAX_DATA_URL_LENGTH) {
        return { ok: false, error: "Embedded media URL is too long." };
      }
      return { ok: true, value };
    }
    if (value.length > MAX_HTTP_URL_LENGTH) {
      return { ok: false, error: "Media URL is too long." };
    }
    try {
      const parsed = new URL(value);
      if (/^blob:https:\/\/web\.telegram\.org\/[a-z0-9-]+$/i.test(value)) {
        return { ok: true, value };
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return { ok: false, error: "Unsupported media URL scheme." };
      }
      parsed.hash = "";
      return { ok: true, value: parsed.href };
    } catch (_error) {
      return { ok: false, error: "Invalid media URL." };
    }
  }

  function normalizeDownloadId(value) {
    return Number.isInteger(value) && value >= 0 ? value : null;
  }

  // Firefox numbers downloads from 1 again in every browser session, so a
  // download id is only meaningful together with the session it came from.
  // The background names each browser session with a random token.
  function normalizeDownloadSession(value) {
    return typeof value === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(value) ? value : "";
  }

  // A task whose download id can still receive Firefox events: it is running,
  // or it finished but its final Firefox metadata has not been read yet. A
  // finished, reconciled task keeps its id only for history.
  function isLiveDownloadTask(task) {
    return Boolean(task) && task.downloadId !== null && task.downloadId !== undefined &&
      (!TERMINAL_STATUSES.has(task.status) || task.needsReconciliation === true);
  }

  function normalizeSiteKey(value) {
    const candidate = boundedString(value, MAX_SITE_KEY_LENGTH, "");
    try {
      const parsed = new URL(candidate);
      return ["http:", "https:"].includes(parsed.protocol) && parsed.hostname
        ? parsed.origin.slice(0, MAX_SITE_KEY_LENGTH)
        : "";
    } catch (_error) {
      return "";
    }
  }

  function normalizeMediaFingerprint(value) {
    const fingerprint = boundedString(value, 40, "").toLowerCase();
    return /^[a-f0-9]{16}$/.test(fingerprint) ? fingerprint : "";
  }

  function isTransientError(value) {
    return typeof value === "string" && TRANSIENT_ERRORS.has(value);
  }

  // The origin a file is downloaded from; empty for data: and blob: addresses.
  function taskHost(task) {
    const origin = /^https?:\/\/[^/]+/.exec(String(read(task, "url", "")));
    return origin ? origin[0] : "";
  }

  function hostHoldActive(hold) {
    return Boolean(hold) && hold.holds > 0 && hold.holds <= HOST_HOLD_LIMIT;
  }

  function hostHoldDelay(hold) {
    return Math.min(MAX_HOST_HOLD_DELAY_MS, HOST_HOLD_DELAY_MS * 2 ** (hold.holds - 1));
  }

  // With `state`, a hold on the task's host counts too (see HOST_HOLD_FAILURES).
  function retryDelayRemaining(task, input, state) {
    // Milliseconds a queued task still has to wait for its automatic retry.
    // A retry time further away than the longest delay can only come from a
    // clock change or damaged data, so it counts as due instead of stranding
    // the task.
    if (read(task, "status", "") !== "queued") {
      return 0;
    }
    const now = resolveNow(input);
    const retryAt = finiteInteger(read(task, "retryAt", 0), 0, Number.MAX_SAFE_INTEGER);
    const own = retryAt - now;
    const hold = state && state.hosts ? state.hosts[taskHost(task)] : null;
    const host = hostHoldActive(hold) ? hold.until - now : 0;
    return Math.max(
      own > 0 && own <= MAX_AUTO_RETRY_DELAY_MS ? own : 0,
      host > 0 && host <= MAX_HOST_HOLD_DELAY_MS ? host : 0
    );
  }

  // A file of this host that waits and has not been tried since it was queued.
  // Only such files make a hold worthwhile.
  function hostHasUntriedTask(state, host) {
    return state.jobs.some((job) => job.tasks.some((task) =>
      task.status === "queued" && !task.retryAt && taskHost(task) === host));
  }

  function liftHostHold(state, task) {
    const host = taskHost(task);
    if (state.hosts[host]) {
      state.hosts = { ...state.hosts };
      delete state.hosts[host];
    }
  }

  // Counts a transient failure against the file's host. Answers "wait" when the
  // file waits with the others of a held host, "fail" when the waits of that
  // host are used up, and "" when the file's own retries decide.
  function noteHostFailure(state, task, now) {
    const host = taskHost(task);
    if (!host) {
      return "";
    }
    const hold = { failures: 0, holds: 0, until: 0, probe: "", ...state.hosts[host] };
    if (hold.holds > HOST_HOLD_LIMIT) {
      return "fail";
    }
    // Retries of one broken file say nothing about its host.
    hold.failures += task.autoRetries ? 0 : 1;
    const held = hold.failures >= HOST_HOLD_FAILURES;
    if (held && !hostHasUntriedTask(state, host)) {
      liftHostHold(state, task);
      return "";
    }
    // Files that were already running when the hold began do not prolong it.
    if (held && (!hold.holds || hold.probe === task.id)) {
      hold.holds += 1;
      hold.probe = "";
      hold.until = now + hostHoldDelay(hold);
    }
    state.hosts = { ...state.hosts, [host]: hold };
    return hold.holds > HOST_HOLD_LIMIT ? "fail" : held ? "wait" : "";
  }

  function normalizeHosts(value) {
    const hosts = {};
    for (const [host, hold] of isRecord(value) ? Object.entries(value).slice(0, MAX_STORED_JOBS) : []) {
      if (/^https?:\/\/./.test(host) && isRecord(hold)) {
        hosts[host] = {
          failures: finiteInteger(read(hold, "failures", 0), 0, HOST_HOLD_FAILURES),
          holds: finiteInteger(read(hold, "holds", 0), 0, HOST_HOLD_LIMIT + 1),
          until: finiteInteger(read(hold, "until", 0), 0, Number.MAX_SAFE_INTEGER),
          probe: safeId(read(hold, "probe", ""))
        };
      }
    }
    return hosts;
  }

  // The unfinished download a file goes on with: its id and browser session in
  // Firefox and how much of the file it had when it broke.
  function normalizePartial(value) {
    const id = normalizeDownloadId(read(value, "id", null));
    return id === null ? null : {
      id,
      session: normalizeDownloadSession(read(value, "session", "")),
      bytes: finiteInteger(read(value, "bytes", 0), 0, Number.MAX_SAFE_INTEGER)
    };
  }

  // Nothing of this file waits on the disk any more.
  function forgetUnfinishedFile(task) {
    delete task.placed;
    delete task.partial;
  }

  function normalizeTask(value, jobId, fallbackNow, usedTaskIds, recoverInFlight, now) {
    if (!isRecord(value)) {
      return null;
    }
    const urlResult = validateUrl(read(value, "url", ""));
    if (!urlResult.ok) {
      return null;
    }
    let id = safeId(read(value, "id", ""));
    if (!id || usedTaskIds.has(id)) {
      id = makeUniqueId("task", fallbackNow, null, usedTaskIds.size, usedTaskIds);
    } else {
      usedTaskIds.add(id);
    }
    const createdAt = timestamp(read(value, "createdAt", fallbackNow), fallbackNow);
    let status = boundedString(read(value, "status", "queued"), 32, "queued");
    status = TASK_STATUSES.has(status) ? status : "queued";
    const downloadId = normalizeDownloadId(read(value, "downloadId", null));
    if (recoverInFlight && status === "starting" && downloadId === null) {
      status = "queued";
    }
    if (status === "in_progress" && downloadId === null) {
      status = "queued";
    }
    const attempt = Math.max(1, finiteInteger(read(value, "attempt", 1), 1, 1000000));
    let recordedAttempt = finiteInteger(read(value, "recordedAttempt", 0), 0, attempt);
    if (TERMINAL_STATUSES.has(status) && recordedAttempt === 0) {
      recordedAttempt = attempt;
    }
    const bytesReceived = finiteInteger(read(value, "bytesReceived", 0), 0, Number.MAX_SAFE_INTEGER);
    const totalBytes = finiteInteger(read(value, "totalBytes", 0), 0, Number.MAX_SAFE_INTEGER);
    let retryAt = status === "queued" || status === "paused"
      ? finiteInteger(read(value, "retryAt", 0), 0, Number.MAX_SAFE_INTEGER)
      : 0;
    if (retryAt > timestamp(now, fallbackNow) + MAX_AUTO_RETRY_DELAY_MS) {
      retryAt = 0;
    }
    const partial = TERMINAL_STATUSES.has(status) ? null : normalizePartial(read(value, "partial", null));
    return {
      id,
      jobId,
      url: urlResult.value,
      filename: boundedString(read(value, "filename", ""), MAX_FILENAME_LENGTH, ""),
      siteKey: normalizeSiteKey(read(value, "siteKey", "")),
      mediaFingerprint: normalizeMediaFingerprint(read(value, "mediaFingerprint", "")),
      mediaType: boundedString(read(value, "mediaType", "image"), 20, "image") === "video"
        ? "video"
        : "image",
      ledgerRecorded: Boolean(read(value, "ledgerRecorded", false)) && status === "complete",
      status,
      downloadId,
      downloadSession: downloadId === null
        ? ""
        : normalizeDownloadSession(read(value, "downloadSession", "")),
      attempt,
      recordedAttempt,
      autoRetries: finiteInteger(read(value, "autoRetries", 0), 0, AUTO_RETRY_LIMIT),
      retryAt,
      ...(read(value, "resumed", false) === true && downloadId !== null ? { resumed: true } : {}),
      ...(read(value, "placed", false) === true && !TERMINAL_STATUSES.has(status) ? { placed: true } : {}),
      ...(partial ? { partial } : {}),
      needsReconciliation: Boolean(read(value, "needsReconciliation", false)) &&
        TERMINAL_STATUSES.has(status) && downloadId !== null,
      bytesReceived: totalBytes > 0 ? Math.min(bytesReceived, totalBytes) : bytesReceived,
      totalBytes,
      error: boundedString(read(value, "error", ""), MAX_ERROR_LENGTH, ""),
      createdAt,
      updatedAt: timestamp(read(value, "updatedAt", createdAt), createdAt),
      completedAt: TERMINAL_STATUSES.has(status)
        ? timestamp(read(value, "completedAt", read(value, "updatedAt", createdAt)), createdAt)
        : 0
    };
  }

  function deriveJobStatus(tasks) {
    let starting = false;
    let queued = false;
    let paused = false;
    let interrupted = false;
    let cancelled = false;
    for (const task of tasks) {
      const status = task.status;
      if (status === "in_progress") {
        return "in_progress";
      }
      starting = starting || status === "starting";
      queued = queued || status === "queued";
      paused = paused || status === "paused";
      interrupted = interrupted || status === "interrupted";
      cancelled = cancelled || status === "cancelled";
    }
    if (starting) {
      return "starting";
    }
    if (queued) {
      return "queued";
    }
    if (paused) {
      return "paused";
    }
    if (interrupted) {
      return "interrupted";
    }
    return cancelled ? "cancelled" : "complete";
  }

  function normalizeJob(
    value,
    fallbackNow,
    usedJobIds,
    usedTaskIds,
    remainingCapacity,
    remainingUrlLength,
    recoverInFlight
  ) {
    if (!isRecord(value) || remainingCapacity <= 0) {
      return null;
    }
    let id = safeId(read(value, "id", ""));
    if (!id || usedJobIds.has(id)) {
      id = makeUniqueId("job", fallbackNow, null, usedJobIds.size, usedJobIds);
    } else {
      usedJobIds.add(id);
    }
    const createdAt = timestamp(read(value, "createdAt", fallbackNow), fallbackNow);
    let rawTasks;
    try {
      rawTasks = Array.isArray(value.tasks) ? value.tasks : [];
    } catch (_error) {
      rawTasks = [];
    }
    const tasks = [];
    let totalUrlLength = 0;
    for (const rawTask of rawTasks.slice(0, remainingCapacity)) {
      const task = normalizeTask(
        rawTask,
        id,
        createdAt,
        usedTaskIds,
        recoverInFlight,
        fallbackNow
      );
      if (!task || totalUrlLength + task.url.length > remainingUrlLength) {
        continue;
      }
      totalUrlLength += task.url.length;
      tasks.push(task);
    }
    if (!tasks.length) {
      return null;
    }
    const status = deriveJobStatus(tasks);
    const terminal = TERMINAL_STATUSES.has(status);
    const taskFinishedAt = terminal
      ? tasks.reduce((latest, task) => Math.max(latest, task.completedAt || 0), 0)
      : 0;
    // A finished job stored before completion notices existed has no flag.
    // Treat it as announced so an update never reports old batches.
    const storedNotice = read(value, "completionNotified", undefined);
    return {
      id,
      label: boundedString(read(value, "label", "Download"), MAX_LABEL_LENGTH, "Download"),
      folder: boundedString(read(value, "folder", ""), MAX_FOLDER_LENGTH, ""),
      source: boundedString(read(value, "source", ""), MAX_SOURCE_LENGTH, ""),
      saveAs: read(value, "saveAs", false) === true,
      status,
      createdAt,
      updatedAt: timestamp(read(value, "updatedAt", createdAt), createdAt),
      finishedAt: terminal
        ? taskFinishedAt || timestamp(
          read(value, "finishedAt", read(value, "updatedAt", createdAt)),
          createdAt
        )
        : 0,
      historyRecorded: Boolean(read(value, "historyRecorded", false)),
      completionNotified: terminal && (typeof storedNotice === "boolean" ? storedNotice : true),
      tasks
    };
  }

  function normalizeHistoryItem(value, fallbackNow) {
    if (!isRecord(value)) {
      return null;
    }
    const jobId = safeId(read(value, "jobId", ""));
    if (!jobId) {
      return null;
    }
    const status = boundedString(read(value, "status", "complete"), 32, "complete");
    return {
      jobId,
      label: boundedString(read(value, "label", "Download"), MAX_LABEL_LENGTH, "Download"),
      folder: boundedString(read(value, "folder", ""), MAX_FOLDER_LENGTH, ""),
      status: TERMINAL_STATUSES.has(status) ? status : "complete",
      createdAt: timestamp(read(value, "createdAt", fallbackNow), fallbackNow),
      finishedAt: timestamp(read(value, "finishedAt", fallbackNow), fallbackNow),
      total: finiteInteger(read(value, "total", 0), 0, MAX_STORED_TASKS),
      completed: finiteInteger(read(value, "completed", 0), 0, MAX_STORED_TASKS),
      interrupted: finiteInteger(read(value, "interrupted", 0), 0, MAX_STORED_TASKS),
      cancelled: finiteInteger(read(value, "cancelled", 0), 0, MAX_STORED_TASKS),
      bytesDownloaded: finiteInteger(read(value, "bytesDownloaded", 0), 0, Number.MAX_SAFE_INTEGER)
    };
  }

  function rebuildStats(jobs, currentDay) {
    const lifetime = emptyCounter();
    const today = { date: currentDay, ...emptyCounter() };
    for (const job of jobs) {
      for (const task of job.tasks) {
        lifetime.enqueued += 1;
        if (dayKey(task.createdAt) === currentDay) {
          today.enqueued += 1;
        }
        if (!TERMINAL_STATUSES.has(task.status)) {
          continue;
        }
        const counterKey = task.status === "complete" ? "completed" : task.status;
        lifetime[counterKey] += 1;
        if (task.status === "complete") {
          lifetime.bytesDownloaded += task.bytesReceived;
        }
        if (dayKey(task.completedAt || task.updatedAt) === currentDay) {
          today[counterKey] += 1;
          if (task.status === "complete") {
            today.bytesDownloaded += task.bytesReceived;
          }
        }
      }
    }
    return { lifetime, today };
  }

  function hydrate(rawState, options) {
    const now = resolveNow(read(options, "now", options));
    if (!isRecord(rawState)) {
      return emptyState(now);
    }
    const storedVersion = finiteInteger(read(rawState, "schemaVersion", 0), 0, 1000000);
    if (storedVersion > SCHEMA_VERSION) {
      return emptyState(now);
    }
    const usedJobIds = new Set();
    const usedTaskIds = new Set();
    const recoverInFlight = read(options, "recoverInFlight", true) !== false;
    const jobs = [];
    let storedUrlLength = 0;
    let rawJobs;
    try {
      rawJobs = Array.isArray(rawState.jobs) ? rawState.jobs : [];
    } catch (_error) {
      rawJobs = [];
    }
    for (const rawJob of rawJobs.slice(0, MAX_STORED_JOBS)) {
      const remainingCapacity = MAX_STORED_TASKS - usedTaskIds.size;
      const job = normalizeJob(
        rawJob,
        now,
        usedJobIds,
        usedTaskIds,
        remainingCapacity,
        MAX_BATCH_TOTAL_URL_LENGTH - storedUrlLength,
        recoverInFlight
      );
      if (job) {
        jobs.push(job);
        storedUrlLength += job.tasks.reduce((sum, task) => sum + task.url.length, 0);
      }
      if (usedTaskIds.size >= MAX_STORED_TASKS || storedUrlLength >= MAX_BATCH_TOTAL_URL_LENGTH) {
        break;
      }
    }

    let rawHistory;
    try {
      rawHistory = Array.isArray(rawState.history) ? rawState.history : [];
    } catch (_error) {
      rawHistory = [];
    }
    const history = rawHistory
      .slice(-MAX_HISTORY_ITEMS)
      .map((item) => normalizeHistoryItem(item, now))
      .filter(Boolean);
    const currentDay = dayKey(now);
    const rawStats = read(rawState, "stats", null);
    const rawLifetime = read(rawStats, "lifetime", null);
    let stats;
    if (isRecord(rawLifetime)) {
      const storedToday = read(rawStats, "today", null);
      stats = {
        lifetime: normalizeCounter(rawLifetime),
        today: boundedString(read(storedToday, "date", ""), 10, "") === currentDay
          ? { date: currentDay, ...normalizeCounter(storedToday) }
          : { date: currentDay, ...emptyCounter() }
      };
    } else {
      stats = rebuildStats(jobs, currentDay);
    }
    return markNormalizedState({
      schemaVersion: SCHEMA_VERSION, jobs, hosts: normalizeHosts(read(rawState, "hosts", null)), history, stats
    });
  }

  function cloneNormalizedState(state, now, selectTask) {
    const cloned = markNormalizedState({
      schemaVersion: SCHEMA_VERSION,
      jobs: state.jobs.map((job) => {
        if (!selectTask) {
          return { ...job, tasks: job.tasks.map((task) => ({ ...task })) };
        }
        let tasks = job.tasks;
        for (let index = 0; index < job.tasks.length; index += 1) {
          if (selectTask(job.tasks[index])) {
            if (tasks === job.tasks) {
              tasks = job.tasks.slice();
            }
            tasks[index] = { ...job.tasks[index] };
          }
        }
        return tasks === job.tasks ? job : { ...job, tasks };
      }),
      // Replaced, never edited in place, so states can share it.
      hosts: state.hosts,
      history: state.history.map((item) => ({ ...item })),
      stats: {
        lifetime: { ...state.stats.lifetime },
        today: { ...state.stats.today }
      }
    });
    rollToday(cloned, now);
    return cloned;
  }

  function cloneState(state, now, selectTask) {
    // States produced by this model are already bounded and normalized. A
    // structural copy preserves pure transitions without reparsing every URL
    // in a large queue. Targeted transitions copy only the tasks they edit and
    // their parent jobs; all other objects are shared and remain read-only.
    // External or restored values still take the defensive hydration path.
    return normalizedStates.has(state)
      ? cloneNormalizedState(state, now, selectTask)
      : hydrate(state, { now, recoverInFlight: false });
  }

  function rollToday(state, now) {
    const currentDay = dayKey(now);
    if (state.stats.today.date !== currentDay) {
      state.stats.today = { date: currentDay, ...emptyCounter() };
    }
  }

  function addStat(state, key, amount, now, occurredAt) {
    rollToday(state, now);
    const safeAmount = finiteInteger(amount, 0, Number.MAX_SAFE_INTEGER);
    state.stats.lifetime[key] = Math.min(
      Number.MAX_SAFE_INTEGER,
      state.stats.lifetime[key] + safeAmount
    );
    if (dayKey(occurredAt === undefined ? now : occurredAt) === state.stats.today.date) {
      state.stats.today[key] = Math.min(
        Number.MAX_SAFE_INTEGER,
        state.stats.today[key] + safeAmount
      );
    }
  }

  function allUsedIds(state) {
    const ids = new Set();
    for (const job of state.jobs) {
      ids.add(job.id);
      for (const task of job.tasks) {
        ids.add(task.id);
      }
    }
    return ids;
  }

  function enqueueBatch(inputState, items, options) {
    const now = resolveNow(read(options, "now", undefined));
    const state = cloneState(inputState, now, () => false);
    const rejected = [];
    if (!Array.isArray(items)) {
      return { state, jobId: null, accepted: 0, acceptedIndexes: [], rejected: [{ index: -1, error: "Items must be an array." }] };
    }
    const capacity = state.jobs.length >= MAX_STORED_JOBS
      ? 0
      : Math.max(
        0,
        MAX_STORED_TASKS - state.jobs.reduce((sum, job) => sum + job.tasks.length, 0)
      );
    const urlCapacity = Math.max(
      0,
      MAX_BATCH_TOTAL_URL_LENGTH - state.jobs.reduce(
        (sum, job) => sum + job.tasks.reduce((taskSum, task) => taskSum + task.url.length, 0),
        0
      )
    );
    const limit = Math.min(items.length, MAX_BATCH_SIZE, capacity);
    const acceptedItems = [];
    let totalUrlLength = 0;
    for (let index = 0; index < limit; index += 1) {
      const input = items[index];
      const rawUrl = typeof input === "string" ? input : read(input, "url", "");
      const result = validateUrl(rawUrl);
      if (!result.ok) {
        rejected.push({ index, error: result.error });
        continue;
      }
      if (totalUrlLength + result.value.length > urlCapacity) {
        rejected.push({ index, error: "Batch URL data is too large." });
        continue;
      }
      totalUrlLength += result.value.length;
      acceptedItems.push({
        originalIndex: index,
        url: result.value,
        filename: boundedString(read(input, "filename", ""), MAX_FILENAME_LENGTH, ""),
        siteKey: normalizeSiteKey(read(input, "siteKey", "")),
        mediaFingerprint: normalizeMediaFingerprint(read(input, "mediaFingerprint", "")),
        mediaType: boundedString(read(input, "mediaType", "image"), 20, "image") === "video"
          ? "video"
          : "image"
      });
    }
    if (items.length > limit) {
      rejected.push({
        index: limit,
        count: items.length - limit,
        error: capacity <= limit ? "Queue capacity reached." : "Batch item limit reached."
      });
    }
    if (!acceptedItems.length) {
      return { state, jobId: null, accepted: 0, acceptedIndexes: [], rejected };
    }

    const usedIds = allUsedIds(state);
    const idFactory = read(options, "idFactory", null);
    const jobId = makeUniqueId("job", now, idFactory, 0, usedIds);
    const tasks = acceptedItems.map((item, index) => ({
      id: makeUniqueId("task", now, idFactory, index, usedIds),
      jobId,
      url: item.url,
      filename: item.filename,
      siteKey: item.siteKey,
      mediaFingerprint: item.mediaFingerprint,
      mediaType: item.mediaType,
      ledgerRecorded: false,
      status: "queued",
      downloadId: null,
      downloadSession: "",
      attempt: 1,
      recordedAttempt: 0,
      autoRetries: 0,
      retryAt: 0,
      needsReconciliation: false,
      bytesReceived: 0,
      totalBytes: 0,
      error: "",
      createdAt: now,
      updatedAt: now,
      completedAt: 0
    }));
    // New files are tried at once, not after the wait of an earlier batch.
    tasks.forEach((task) => liftHostHold(state, task));
    state.jobs.push({
      id: jobId,
      label: boundedString(read(options, "label", "Download"), MAX_LABEL_LENGTH, "Download"),
      folder: boundedString(read(options, "folder", ""), MAX_FOLDER_LENGTH, ""),
      source: boundedString(read(options, "source", ""), MAX_SOURCE_LENGTH, ""),
      saveAs: read(options, "saveAs", false) === true,
      status: "queued",
      createdAt: now,
      updatedAt: now,
      finishedAt: 0,
      historyRecorded: false,
      completionNotified: false,
      tasks
    });
    addStat(state, "enqueued", tasks.length, now);
    return {
      state,
      jobId,
      accepted: tasks.length,
      acceptedIndexes: acceptedItems.map((item) => item.originalIndex),
      rejected
    };
  }

  function locateTask(state, taskId) {
    const safeTaskId = safeId(taskId);
    for (const job of state.jobs) {
      const task = job.tasks.find((candidate) => candidate.id === safeTaskId);
      if (task) {
        return { job, task };
      }
    }
    return null;
  }

  function historySummary(job) {
    const summary = progressSummaryForJob(job);
    return {
      jobId: job.id,
      label: job.label,
      folder: job.folder,
      status: job.status,
      createdAt: job.createdAt,
      finishedAt: job.finishedAt,
      total: summary.total,
      completed: summary.complete,
      interrupted: summary.interrupted,
      cancelled: summary.cancelled,
      bytesDownloaded: job.tasks.reduce(
        (sum, task) => sum + (task.status === "complete" ? task.bytesReceived : 0),
        0
      )
    };
  }

  function refreshJob(state, job, now) {
    job.status = deriveJobStatus(job.tasks);
    job.updatedAt = now;
    if (TERMINAL_STATUSES.has(job.status)) {
      job.finishedAt = job.tasks.reduce(
        (latest, task) => Math.max(latest, task.completedAt || 0),
        0
      ) || now;
      if (!job.historyRecorded) {
        state.history = state.history.filter((item) => item.jobId !== job.id);
        state.history.push(historySummary(job));
        state.history = state.history.slice(-MAX_HISTORY_ITEMS);
        job.historyRecorded = true;
      } else {
        const index = state.history.findIndex((item) => item.jobId === job.id);
        if (index >= 0) {
          state.history[index] = historySummary(job);
        }
      }
    } else {
      job.finishedAt = 0;
      // Work resumed (a retry): the batch may be announced again when it ends.
      job.completionNotified = false;
    }
  }

  function recordOutcome(state, task, now) {
    if (!TERMINAL_STATUSES.has(task.status) || task.recordedAttempt === task.attempt) {
      return;
    }
    task.recordedAttempt = task.attempt;
    if (task.status === "complete") {
      addStat(state, "completed", 1, now, task.completedAt || now);
      addStat(state, "bytesDownloaded", task.bytesReceived, now, task.completedAt || now);
    } else {
      addStat(state, task.status, 1, now, task.completedAt || now);
    }
  }

  function claimNextTasks(inputState, options) {
    const now = resolveNow(read(options, "now", undefined));
    const source = normalizedStates.has(inputState)
      ? inputState
      : hydrate(inputState, { now, recoverInFlight: false });
    const requested = finiteInteger(read(options, "concurrency", 1), 1, MAX_CONCURRENCY) || 1;
    let active = 0;
    for (const job of source.jobs) {
      for (const task of job.tasks) {
        if (ACTIVE_STATUSES.has(task.status)) {
          active += 1;
        }
      }
    }
    let available = Math.max(0, requested - active);
    // A task that waits for its automatic retry, or whose host is held, stays
    // queued but is not due.
    let hosts = source.hosts;
    for (const host of Object.keys(hosts)) {
      if (!source.jobs.some((job) => job.tasks.some((task) =>
        !TERMINAL_STATUSES.has(task.status) && taskHost(task) === host))) {
        hosts = { ...hosts };
        delete hosts[host];
      }
    }
    const holding = Object.keys(hosts).length > 0;
    const claimed = new Set();
    for (const job of source.jobs) {
      for (const task of job.tasks) {
        if (!available) {
          break;
        }
        if (task.status !== "queued" || retryDelayRemaining(task, now, holding ? { hosts } : null)) {
          continue;
        }
        const host = holding ? taskHost(task) : "";
        const hold = hosts[host];
        if (hostHoldActive(hold)) {
          // The wait is over: one file decides, one that has not failed yet if
          // there is any. The others wait on; if this file takes longer than
          // the wait, one more starts.
          if (task.retryAt && hostHasUntriedTask(source, host)) {
            continue;
          }
          hosts = { ...hosts, [host]: { ...hold, probe: task.id, until: now + hostHoldDelay(hold) } };
        }
        claimed.add(task.id);
        available -= 1;
      }
    }
    const state = cloneState(source, now, (task) => claimed.has(task.id));
    state.hosts = hosts;
    const tasks = [];
    for (const job of state.jobs) {
      let jobChanged = false;
      for (const task of claimed.size ? job.tasks : []) {
        if (!claimed.has(task.id)) {
          continue;
        }
        task.status = "starting";
        task.retryAt = 0;
        task.error = "";
        task.updatedAt = now;
        job.updatedAt = now;
        jobChanged = true;
        tasks.push({
          id: task.id,
          jobId: job.id,
          url: task.url,
          filename: task.filename,
          folder: job.folder,
          source: job.source,
          saveAs: job.saveAs,
          placed: task.placed === true,
          partial: task.partial || null,
          attempt: task.attempt
        });
      }
      if (jobChanged) {
        job.status = deriveJobStatus(job.tasks);
      }
    }
    return { state, tasks };
  }

  // With `resumed`, the download is the file's unfinished one (`partial`),
  // which stays known: the next failure is measured against it.
  function bindDownload(inputState, taskId, downloadId, options) {
    const now = resolveNow(read(options, "now", undefined));
    const resumed = read(options, "resumed", false) === true;
    const safeTaskId = safeId(taskId);
    const safeDownloadId = normalizeDownloadId(downloadId);
    const state = cloneState(inputState, now, (task) => (
      task.id === safeTaskId || (safeDownloadId !== null && task.downloadId === safeDownloadId)
    ));
    const found = locateTask(state, safeTaskId);
    if (!found || safeDownloadId === null || TERMINAL_STATUSES.has(found.task.status)) {
      return state;
    }
    // Firefox assigns download ids per browser session, so a task from an
    // earlier session can still hold the id just handed to this download.
    // Detach it: otherwise first-match lookups route this download's events
    // to the stale task and the new one stays "in_progress" forever.
    for (const job of state.jobs) {
      let jobChanged = false;
      for (const task of job.tasks) {
        if (task === found.task || task.downloadId !== safeDownloadId) {
          continue;
        }
        task.downloadId = null;
        task.downloadSession = "";
        task.needsReconciliation = false;
        if (!TERMINAL_STATUSES.has(task.status)) {
          task.status = "interrupted";
          task.error = "Download no longer exists in Firefox history.";
          task.completedAt = now;
          recordOutcome(state, task, now);
          jobChanged = true;
        }
        task.updatedAt = now;
      }
      if (jobChanged && job !== found.job) {
        refreshJob(state, job, now);
      }
    }
    found.task.downloadId = safeDownloadId;
    found.task.downloadSession = normalizeDownloadSession(read(options, "session", ""));
    found.task.status = "in_progress";
    found.task.needsReconciliation = false;
    delete found.task.placed;
    if (resumed) {
      found.task.resumed = true;
      found.task.retryAt = 0;
      found.task.error = "";
    } else if (found.task.partial) {
      // It could not go on: the file starts anew.
      delete found.task.partial;
      found.task.bytesReceived = 0;
      found.task.totalBytes = 0;
    }
    found.task.updatedAt = now;
    refreshJob(state, found.job, now);
    return state;
  }

  // Keeps the names Firefox gave to started files, by task id. `placed` says
  // that the file at this name is the one Firefox made for this download.
  function placeDownloads(inputState, filenames, options) {
    const now = resolveNow(read(options, "now", undefined));
    const selected = (task) => filenames.has(task.id) && task.downloadId !== null &&
      !TERMINAL_STATUSES.has(task.status);
    const state = cloneState(inputState, now, selected);
    for (const job of state.jobs) {
      for (const task of job.tasks.filter(selected)) {
        task.filename = boundedString(filenames.get(task.id), MAX_FILENAME_LENGTH, task.filename);
        if (task.filename === filenames.get(task.id)) {
          task.placed = true;
        }
      }
    }
    return state;
  }

  // Detaches files from downloads that Firefox cannot go on with, so their next
  // start is a new download. A paused file stays paused; the others are queued.
  // With `leftBehind`, what Firefox wrote is still there, and a file that
  // starts again by itself may take its place; the user's Resume can come days
  // later, when another file may have that name.
  function releaseDownloads(inputState, taskIds, options) {
    const now = resolveNow(read(options, "now", undefined));
    const leftBehind = read(options, "leftBehind", false) === true;
    const ids = new Set(taskIds);
    const selected = (task) => ids.has(task.id) && task.downloadId !== null && !TERMINAL_STATUSES.has(task.status);
    const state = cloneState(inputState, now, selected);
    for (const job of state.jobs) {
      const tasks = job.tasks.filter(selected);
      for (const task of tasks) {
        task.status = task.status === "paused" ? "paused" : "queued";
        task.downloadId = null;
        task.downloadSession = "";
        task.bytesReceived = 0;
        task.totalBytes = 0;
        delete task.resumed;
        delete task.partial;
        if (!leftBehind || task.status === "paused") {
          delete task.placed;
        }
        task.updatedAt = now;
      }
      if (tasks.length) {
        refreshJob(state, job, now);
      }
    }
    return state;
  }

  // A task whose download id was verified again (see bindDownload) now
  // belongs to the current browser session.
  function adoptDownloadSession(inputState, taskId, session, options) {
    const now = resolveNow(read(options, "now", undefined));
    const safeTaskId = safeId(taskId);
    const safeSession = normalizeDownloadSession(session);
    const state = cloneState(inputState, now, (task) => task.id === safeTaskId);
    const found = locateTask(state, safeTaskId);
    if (found && safeSession && found.task.downloadId !== null) {
      found.task.downloadSession = safeSession;
    }
    return state;
  }

  function deltaCurrent(value, fallback) {
    if (isRecord(value) && Object.prototype.hasOwnProperty.call(value, "current")) {
      return read(value, "current", fallback);
    }
    return value === undefined ? fallback : value;
  }

  function snapshotTotalBytes(snapshot, fallback) {
    const safeFallback = finiteInteger(fallback, 0, Number.MAX_SAFE_INTEGER);
    const totalBytes = finiteInteger(
      read(snapshot, "totalBytes", safeFallback),
      safeFallback,
      Number.MAX_SAFE_INTEGER
    );
    if (totalBytes > 0) {
      return totalBytes;
    }
    const fileSize = finiteInteger(
      read(snapshot, "fileSize", 0),
      0,
      Number.MAX_SAFE_INTEGER
    );
    return fileSize > 0 ? fileSize : safeFallback;
  }

  function snapshotCompletionTimestamp(snapshot, task, now, fallback) {
    const rawEndTime = read(snapshot, "endTime", undefined);
    if (typeof rawEndTime !== "string" || !rawEndTime.trim()) {
      return fallback;
    }
    let parsed;
    try {
      parsed = Date.parse(rawEndTime);
    } catch (_error) {
      return fallback;
    }
    if (!Number.isFinite(parsed)) {
      return fallback;
    }
    const createdAt = timestamp(read(task, "createdAt", now), now);
    const lowerBound = Math.min(createdAt, now);
    return Math.min(now, Math.max(lowerBound, Math.floor(parsed)));
  }

  function reattributeTodayOutcome(state, task, previousCompletedAt, now) {
    if (
      !previousCompletedAt
      || task.recordedAttempt !== task.attempt
      || !TERMINAL_STATUSES.has(task.status)
    ) {
      return;
    }
    rollToday(state, now);
    const wasToday = dayKey(previousCompletedAt) === state.stats.today.date;
    const isToday = dayKey(task.completedAt || now) === state.stats.today.date;
    if (wasToday === isToday) {
      return;
    }
    const key = task.status === "complete" ? "completed" : task.status;
    const direction = isToday ? 1 : -1;
    state.stats.today[key] = Math.max(
      0,
      Math.min(Number.MAX_SAFE_INTEGER, state.stats.today[key] + direction)
    );
    if (task.status === "complete") {
      state.stats.today.bytesDownloaded = Math.max(
        0,
        Math.min(
          Number.MAX_SAFE_INTEGER,
          state.stats.today.bytesDownloaded + (direction * task.bytesReceived)
        )
      );
    }
  }

  function addReconciledBytes(state, task, amount, now) {
    const safeAmount = finiteInteger(amount, 0, Number.MAX_SAFE_INTEGER);
    if (!safeAmount) {
      return;
    }
    rollToday(state, now);
    state.stats.lifetime.bytesDownloaded = Math.min(
      Number.MAX_SAFE_INTEGER,
      state.stats.lifetime.bytesDownloaded + safeAmount
    );
    if (dayKey(task.completedAt || now) === state.stats.today.date) {
      state.stats.today.bytesDownloaded = Math.min(
        Number.MAX_SAFE_INTEGER,
        state.stats.today.bytesDownloaded + safeAmount
      );
    }
  }

  function enrichTerminalTask(state, found, snapshot, now, reconciled) {
    const task = found.task;
    const snapshotState = boundedString(read(snapshot, "state", ""), 32, "");
    const compatibleState = !snapshotState || snapshotState === task.status;
    if (!compatibleState) {
      return false;
    }
    const previousCompletedAt = task.completedAt;
    task.completedAt = snapshotCompletionTimestamp(
      snapshot,
      task,
      now,
      task.completedAt || now
    );
    if (task.completedAt !== previousCompletedAt) {
      reattributeTodayOutcome(state, task, previousCompletedAt, now);
    }
    const previousBytes = task.bytesReceived;
    const snapshotBytes = finiteInteger(
      read(snapshot, "bytesReceived", previousBytes),
      previousBytes,
      Number.MAX_SAFE_INTEGER
    );
    const snapshotTotal = snapshotTotalBytes(snapshot, task.totalBytes);
    task.totalBytes = Math.max(task.totalBytes, snapshotTotal);
    task.bytesReceived = Math.max(task.bytesReceived, snapshotBytes);
    if (task.status === "complete" && task.totalBytes > 0) {
      task.bytesReceived = Math.max(task.bytesReceived, task.totalBytes);
    }
    task.filename = boundedString(
      read(snapshot, "filename", task.filename),
      MAX_FILENAME_LENGTH,
      task.filename
    );
    task.error = boundedString(
      read(snapshot, "error", task.error),
      MAX_ERROR_LENGTH,
      task.error
    );
    if (task.status === "complete") {
      addReconciledBytes(state, task, task.bytesReceived - previousBytes, now);
    }
    if (reconciled) {
      task.needsReconciliation = false;
    }
    task.updatedAt = now;
    return true;
  }

  // With `canResume`, Firefox still has what came of the file, and the retry
  // goes on from there instead of starting anew (see `partial`).
  function scheduleAutomaticRetry(state, task, now, canResume) {
    if (task.status !== "interrupted" || !isTransientError(task.error)) {
      return false;
    }
    const before = task.partial ? task.partial.bytes : 0;
    const bytes = Math.max(before, task.bytesReceived);
    const progressed = canResume && task.resumed === true && bytes - before >= RESUME_PROGRESS_BYTES;
    if (progressed) {
      liftHostHold(state, task);
    }
    const hold = progressed ? "" : noteHostFailure(state, task, now);
    const reason = task.error;
    const used = progressed ? 0 : task.autoRetries;
    // A server that answers the request to go on with an error may never do
    // otherwise, so the last retry asks for the whole file.
    const lastAnew = task.resumed === true && reason.startsWith("SERVER_") && !hold && used + 1 >= AUTO_RETRY_LIMIT;
    const partial = canResume && !lastAnew
      ? { id: task.downloadId, session: task.downloadSession, bytes }
      : null;
    const { placed, totalBytes } = task;
    if (hold === "fail" || (!hold && used >= AUTO_RETRY_LIMIT) || !resetTaskForRetry(task, now)) {
      return false;
    }
    if (partial) {
      task.partial = partial;
      task.bytesReceived = bytes;
      task.totalBytes = totalBytes;
      if (placed) {
        task.placed = true;
      }
    }
    // Waiting for its host uses up none of the file's own retries.
    task.autoRetries = hold ? used : used + 1;
    task.retryAt = hold
      ? now
      : now + AUTO_RETRY_DELAYS_MS[Math.min(used, AUTO_RETRY_DELAYS_MS.length - 1)];
    // Keep the reason visible while the task waits; claiming it clears it.
    task.error = reason;
    return true;
  }

  function applySnapshotToTask(state, found, snapshot, now, reconciled, autoRetry) {
    const task = found.task;
    if (TERMINAL_STATUSES.has(task.status)) {
      return enrichTerminalTask(state, found, snapshot, now, reconciled);
    }
    let snapshotState = boundedString(read(snapshot, "state", ""), 32, "");
    const pausedValue = read(snapshot, "paused", undefined);
    // Firefox pauses by cancelling with partial data kept, so a paused
    // download reports state "interrupted" plus paused: true and the
    // USER_CANCELED error. It is still resumable and must not become a
    // terminal failure that frees its slot and ignores the later resume.
    const pausedInFirefox = snapshotState === "interrupted" && pausedValue === true;
    if (pausedInFirefox) {
      snapshotState = "";
    }
    const bytesReceived = finiteInteger(read(snapshot, "bytesReceived", task.bytesReceived), task.bytesReceived, Number.MAX_SAFE_INTEGER);
    const totalBytes = snapshotTotalBytes(snapshot, task.totalBytes);
    task.bytesReceived = totalBytes > 0 ? Math.min(bytesReceived, totalBytes) : bytesReceived;
    task.totalBytes = totalBytes;
    task.filename = boundedString(read(snapshot, "filename", task.filename), MAX_FILENAME_LENGTH, task.filename);
    task.error = pausedInFirefox
      ? task.error
      : boundedString(read(snapshot, "error", task.error), MAX_ERROR_LENGTH, task.error);
    const canResume = snapshotState === "interrupted" && read(snapshot, "canResume", false) === true;
    if (snapshotState === "interrupted" && task.resumed &&
      (canResume ? task.error.startsWith("SERVER_") && !isTransientError(task.error) : isTransientError(task.error))) {
      // Firefox also resumes a file whose server cannot go on from the middle
      // or no longer takes the old address (after a pause, a broken connection
      // or when the computer wakes up), and that fails at once. The file
      // starts anew, which is no failure of its own.
      const used = task.autoRetries;
      if (resetTaskForRetry(task, now)) {
        task.autoRetries = used;
        return true;
      }
    }
    if (snapshotState === "complete") {
      task.status = "complete";
      if (task.totalBytes > 0) {
        task.bytesReceived = task.totalBytes;
      }
      task.completedAt = snapshotCompletionTimestamp(snapshot, task, now, now);
    } else if (snapshotState === "interrupted") {
      task.status = "interrupted";
      task.completedAt = snapshotCompletionTimestamp(snapshot, task, now, now);
    } else if (pausedValue === true) {
      task.status = "paused";
    } else if (pausedValue === false || snapshotState === "in_progress") {
      if (task.status === "paused") {
        task.resumed = true;
      }
      task.status = "in_progress";
    }
    if (task.status === "complete" || (task.status === "interrupted" &&
      task.error.startsWith("SERVER_") && !isTransientError(task.error))) {
      // The host answers, so nothing has to wait for it.
      liftHostHold(state, task);
    }
    task.needsReconciliation = TERMINAL_STATUSES.has(task.status) && !reconciled;
    task.updatedAt = now;
    recordOutcome(state, task, now);
    if (autoRetry && task.status === "interrupted") {
      // The failed attempt is already counted. A transient interruption puts
      // the task back in the queue with a persisted retry time instead of
      // leaving a failure the user has to retry by hand.
      scheduleAutomaticRetry(state, task, now, canResume);
    }
    if (TERMINAL_STATUSES.has(task.status)) {
      forgetUnfinishedFile(task);
    }
    return true;
  }

  // The task that owns a download event or snapshot: the one named by
  // `taskId` when the caller already identified it, otherwise the first task
  // that is still live for this id. Finished, reconciled tasks of earlier
  // browser sessions keep old ids and must never receive a new download's data.
  function downloadTaskMatcher(downloadId, taskId) {
    const safeTaskId = taskId ? safeId(taskId) : "";
    return (task) => downloadId !== null && task.downloadId === downloadId && (
      safeTaskId ? task.id === safeTaskId : isLiveDownloadTask(task)
    );
  }

  function applyDownloadSnapshot(inputState, snapshot, options) {
    const now = resolveNow(read(options, "now", undefined));
    const reconciled = read(options, "reconciled", true) !== false;
    const autoRetry = read(options, "autoRetry", false) === true;
    const downloadId = normalizeDownloadId(read(snapshot, "id", null));
    const matches = downloadTaskMatcher(downloadId, read(options, "taskId", ""));
    let selected = false;
    const state = cloneState(inputState, now, (task) => {
      if (!selected && matches(task)) {
        selected = true;
        return true;
      }
      return false;
    });
    if (!isRecord(snapshot)) {
      return state;
    }
    if (downloadId === null) {
      return state;
    }
    for (const job of state.jobs) {
      const task = job.tasks.find(matches);
      if (task) {
        if (applySnapshotToTask(state, { job, task }, snapshot, now, reconciled, autoRetry)) {
          refreshJob(state, job, now);
        }
        break;
      }
    }
    return state;
  }

  function applyDownloadSnapshots(inputState, snapshots, options) {
    const now = resolveNow(read(options, "now", undefined));
    const reconciled = read(options, "reconciled", true) !== false;
    const autoRetry = read(options, "autoRetry", false) === true;
    const boundedSnapshots = Array.isArray(snapshots) ? snapshots.slice(0, MAX_STORED_TASKS) : [];
    const snapshotIds = new Set(boundedSnapshots.map((snapshot) => (
      normalizeDownloadId(read(snapshot, "id", null))
    )));
    const markMissing = read(options, "markMissing", false) === true;
    // Snapshots the caller verified against one task name it as `taskId`;
    // those tasks join the current browser session when `session` is given.
    const session = normalizeDownloadSession(read(options, "session", ""));
    const snapshotTaskIds = new Set(boundedSnapshots
      .map((snapshot) => safeId(read(snapshot, "taskId", "")))
      .filter(Boolean));
    const state = cloneState(inputState, now, (task) => (
      task.downloadId !== null && (
        snapshotTaskIds.has(task.id) ||
        (isLiveDownloadTask(task) && (markMissing || snapshotIds.has(task.downloadId)))
      )
    ));
    if (!Array.isArray(snapshots)) {
      return state;
    }
    const tasksByDownloadId = new Map();
    const tasksById = new Map();
    const nonterminalByJob = new Map();
    for (const job of state.jobs) {
      let nonterminal = 0;
      for (const task of job.tasks) {
        if (!TERMINAL_STATUSES.has(task.status)) {
          nonterminal += 1;
        }
        if (snapshotTaskIds.has(task.id) && task.downloadId !== null) {
          tasksById.set(task.id, { job, task });
        }
        if (isLiveDownloadTask(task) && !tasksByDownloadId.has(task.downloadId)) {
          tasksByDownloadId.set(task.downloadId, { job, task });
        }
      }
      nonterminalByJob.set(job, nonterminal);
    }
    const matchedDownloadIds = new Set();
    const changedJobs = new Set();
    const terminalJobs = new Set();
    function rememberChangedJob(found, previouslyTerminal) {
      changedJobs.add(found.job);
      if (!previouslyTerminal && TERMINAL_STATUSES.has(found.task.status)) {
        nonterminalByJob.set(found.job, nonterminalByJob.get(found.job) - 1);
      }
      if (!nonterminalByJob.get(found.job)) {
        // Preserve the order in which jobs finish even when their snapshots
        // are interleaved, without rescanning every task after each update.
        terminalJobs.add(found.job);
      }
    }
    for (const snapshot of boundedSnapshots) {
      if (!isRecord(snapshot)) {
        continue;
      }
      const downloadId = normalizeDownloadId(read(snapshot, "id", null));
      const snapshotTaskId = safeId(read(snapshot, "taskId", ""));
      const named = snapshotTaskId ? tasksById.get(snapshotTaskId) : null;
      const found = downloadId === null
        ? null
        : snapshotTaskId
          ? named && named.task.downloadId === downloadId ? named : null
          : tasksByDownloadId.get(downloadId);
      // A task this batch already finished and reconciled takes no more data,
      // exactly as when the snapshots are applied one by one.
      if (found && (snapshotTaskId || isLiveDownloadTask(found.task))) {
        matchedDownloadIds.add(downloadId);
        if (session && found.task.downloadSession !== session) {
          found.task.downloadSession = session;
          found.task.updatedAt = now;
        }
        const previouslyTerminal = TERMINAL_STATUSES.has(found.task.status);
        if (applySnapshotToTask(state, found, snapshot, now, reconciled, autoRetry)) {
          rememberChangedJob(found, previouslyTerminal);
        }
      }
    }
    if (markMissing) {
      for (const [downloadId, found] of tasksByDownloadId) {
        if (matchedDownloadIds.has(downloadId)) {
          continue;
        }
        if (TERMINAL_STATUSES.has(found.task.status)) {
          found.task.needsReconciliation = false;
          continue;
        }
        found.task.status = "interrupted";
        found.task.needsReconciliation = false;
        found.task.error = "Download no longer exists in Firefox history.";
        found.task.updatedAt = now;
        found.task.completedAt = now;
        recordOutcome(state, found.task, now);
        rememberChangedJob(found, false);
      }
    }
    for (const job of changedJobs) {
      if (!terminalJobs.has(job)) {
        refreshJob(state, job, now);
      }
    }
    for (const job of terminalJobs) {
      refreshJob(state, job, now);
    }
    return state;
  }

  function markLedgerRecorded(inputState, taskIds, options) {
    const now = resolveNow(read(options, "now", undefined));
    const ids = new Set(Array.isArray(taskIds)
      ? taskIds.slice(0, MAX_STORED_TASKS).map(safeId).filter(Boolean)
      : []);
    const state = cloneState(inputState, now, (task) => (
      task.status === "complete" && !task.ledgerRecorded && ids.has(task.id)
    ));
    for (const job of state.jobs) {
      for (const task of job.tasks) {
        if (task.status === "complete" && !task.ledgerRecorded && ids.has(task.id)) {
          task.ledgerRecorded = true;
        }
      }
    }
    return state;
  }

  function applyDownloadChange(inputState, downloadId, change, options) {
    if (!isRecord(change)) {
      return cloneState(inputState, resolveNow(read(options, "now", undefined)), () => false);
    }
    const snapshot = {
      id: downloadId,
      state: deltaCurrent(read(change, "state", undefined), undefined),
      paused: deltaCurrent(read(change, "paused", undefined), undefined),
      bytesReceived: deltaCurrent(read(change, "bytesReceived", undefined), undefined),
      totalBytes: deltaCurrent(read(change, "totalBytes", undefined), undefined),
      fileSize: deltaCurrent(read(change, "fileSize", undefined), undefined),
      endTime: deltaCurrent(read(change, "endTime", undefined), undefined),
      filename: deltaCurrent(read(change, "filename", undefined), undefined),
      canResume: deltaCurrent(read(change, "canResume", undefined), undefined),
      error: deltaCurrent(read(change, "error", undefined), undefined)
    };
    return applyDownloadSnapshot(inputState, snapshot, {
      now: read(options, "now", undefined),
      reconciled: false,
      autoRetry: read(options, "autoRetry", false) === true,
      taskId: read(options, "taskId", "")
    });
  }

  function pauseTask(task) {
    task.status = "paused";
    if (task.downloadId === null) {
      // See releaseDownloads: Resume can come when the name is taken.
      delete task.placed;
    }
  }

  function resumeTask(state, task) {
    task.status = task.downloadId === null ? "queued" : "in_progress";
    if (task.downloadId !== null) {
      task.resumed = true;
    }
    liftHostHold(state, task);
  }

  function setTaskPaused(inputState, taskId, paused, options) {
    const now = resolveNow(read(options, "now", undefined));
    const safeTaskId = safeId(taskId);
    const state = cloneState(inputState, now, (task) => task.id === safeTaskId);
    const found = locateTask(state, safeTaskId);
    if (!found || TERMINAL_STATUSES.has(found.task.status)) {
      return state;
    }
    if (paused && ["queued", "starting", "in_progress"].includes(found.task.status)) {
      pauseTask(found.task);
    } else if (!paused && found.task.status === "paused") {
      resumeTask(state, found.task);
    }
    found.task.updatedAt = now;
    refreshJob(state, found.job, now);
    return state;
  }

  function setTasksPaused(inputState, taskIds, paused, options) {
    const now = resolveNow(read(options, "now", undefined));
    const ids = new Set(
      Array.isArray(taskIds) ? taskIds.map(safeId).filter(Boolean) : []
    );
    const state = cloneState(inputState, now, (task) => (
      ids.has(task.id) && !TERMINAL_STATUSES.has(task.status)
    ));
    let updated = 0;
    for (const job of state.jobs) {
      let jobChanged = false;
      for (const task of job.tasks) {
        if (!ids.has(task.id) || TERMINAL_STATUSES.has(task.status)) {
          continue;
        }
        if (paused && ["queued", "starting", "in_progress"].includes(task.status)) {
          pauseTask(task);
        } else if (!paused && task.status === "paused") {
          resumeTask(state, task);
        } else {
          continue;
        }
        task.updatedAt = now;
        updated += 1;
        jobChanged = true;
      }
      if (jobChanged) {
        refreshJob(state, job, now);
      }
    }
    return { state, updated };
  }

  function cancelTask(inputState, taskId, options) {
    const now = resolveNow(read(options, "now", undefined));
    const safeTaskId = safeId(taskId);
    const state = cloneState(inputState, now, (task) => task.id === safeTaskId);
    const found = locateTask(state, safeTaskId);
    if (!found || TERMINAL_STATUSES.has(found.task.status)) {
      return state;
    }
    found.task.status = "cancelled";
    forgetUnfinishedFile(found.task);
    found.task.retryAt = 0;
    found.task.needsReconciliation = false;
    found.task.error = boundedString(read(options, "reason", "Cancelled"), MAX_ERROR_LENGTH, "Cancelled");
    found.task.updatedAt = now;
    found.task.completedAt = now;
    recordOutcome(state, found.task, now);
    refreshJob(state, found.job, now);
    return state;
  }

  function cancelTasks(inputState, taskIds, options) {
    const now = resolveNow(read(options, "now", undefined));
    const ids = new Set(
      Array.isArray(taskIds) ? taskIds.map(safeId).filter(Boolean) : []
    );
    const state = cloneState(inputState, now, (task) => (
      ids.has(task.id) && !TERMINAL_STATUSES.has(task.status)
    ));
    const reason = boundedString(
      read(options, "reason", "Cancelled"),
      MAX_ERROR_LENGTH,
      "Cancelled"
    );
    let cancelled = 0;
    for (const job of state.jobs) {
      let jobChanged = false;
      for (const task of job.tasks) {
        if (!ids.has(task.id) || TERMINAL_STATUSES.has(task.status)) {
          continue;
        }
        task.status = "cancelled";
        forgetUnfinishedFile(task);
        task.retryAt = 0;
        task.needsReconciliation = false;
        task.error = reason;
        task.updatedAt = now;
        task.completedAt = now;
        recordOutcome(state, task, now);
        cancelled += 1;
        jobChanged = true;
      }
      if (jobChanged) {
        refreshJob(state, job, now);
      }
    }
    return { state, cancelled };
  }

  function interruptTask(inputState, taskId, error, options) {
    const now = resolveNow(read(options, "now", undefined));
    const safeTaskId = safeId(taskId);
    const state = cloneState(inputState, now, (task) => task.id === safeTaskId);
    const found = locateTask(state, safeTaskId);
    if (!found || TERMINAL_STATUSES.has(found.task.status)) {
      return state;
    }
    found.task.status = "interrupted";
    forgetUnfinishedFile(found.task);
    found.task.retryAt = 0;
    found.task.needsReconciliation = false;
    found.task.error = boundedString(error, MAX_ERROR_LENGTH, "Download failed to start.");
    found.task.updatedAt = now;
    found.task.completedAt = now;
    recordOutcome(state, found.task, now);
    refreshJob(state, found.job, now);
    return state;
  }

  // Ends every waiting task whose id is in `taskIds` with the same error, in
  // one step however many there are.
  function interruptQueuedTasks(inputState, taskIds, error, options) {
    const now = resolveNow(read(options, "now", undefined));
    const ids = new Set(taskIds);
    const selected = (task) => ids.has(task.id) && task.status === "queued";
    const state = cloneState(inputState, now, selected);
    const message = boundedString(error, MAX_ERROR_LENGTH, "Download failed to start.");
    for (const job of state.jobs) {
      const tasks = job.tasks.filter(selected);
      for (const task of tasks) {
        task.status = "interrupted";
        forgetUnfinishedFile(task);
        task.retryAt = 0;
        task.needsReconciliation = false;
        task.error = message;
        task.updatedAt = now;
        task.completedAt = now;
        recordOutcome(state, task, now);
      }
      if (tasks.length) {
        refreshJob(state, job, now);
      }
    }
    return state;
  }

  function resetTaskForRetry(task, now) {
    // Attempt numbers are the idempotency key used by recordOutcome. Once the
    // bounded counter is exhausted, refusing another retry is safer than
    // counting multiple outcomes against the same attempt.
    if (task.attempt >= 1000000) {
      return false;
    }
    task.status = "queued";
    task.downloadId = null;
    task.downloadSession = "";
    task.attempt += 1;
    // A manual retry starts a fresh budget of automatic retries.
    task.autoRetries = 0;
    task.retryAt = 0;
    task.needsReconciliation = false;
    delete task.resumed;
    forgetUnfinishedFile(task);
    task.bytesReceived = 0;
    task.totalBytes = 0;
    task.error = "";
    task.updatedAt = now;
    task.completedAt = 0;
    task.ledgerRecorded = false;
    return true;
  }

  function retryFailures(inputState, options) {
    const now = resolveNow(read(options, "now", undefined));
    const jobId = safeId(read(options, "jobId", ""));
    const includeCancelled = read(options, "includeCancelled", false) === true;
    const state = cloneState(inputState, now, (task) => (
      (!jobId || task.jobId === jobId) && task.attempt < 1000000 && (
        task.status === "interrupted" || (includeCancelled && task.status === "cancelled")
      )
    ));
    let retried = 0;
    for (const job of state.jobs) {
      if (jobId && job.id !== jobId) {
        continue;
      }
      let jobRetried = 0;
      for (const task of job.tasks) {
        if (task.status !== "interrupted" && !(includeCancelled && task.status === "cancelled")) {
          continue;
        }
        if (!resetTaskForRetry(task, now)) {
          continue;
        }
        liftHostHold(state, task);
        retried += 1;
        jobRetried += 1;
      }
      if (jobRetried) {
        job.historyRecorded = false;
        job.finishedAt = 0;
        state.history = state.history.filter((item) => item.jobId !== job.id);
        refreshJob(state, job, now);
      }
    }
    return { state, retried };
  }

  function retryTask(inputState, taskId, options) {
    const now = resolveNow(read(options, "now", undefined));
    const safeTaskId = safeId(taskId);
    const state = cloneState(inputState, now, (task) => task.id === safeTaskId);
    const found = locateTask(state, safeTaskId);
    const includeCancelled = read(options, "includeCancelled", false) === true;
    if (found) {
      liftHostHold(state, found.task);
    }
    if (found && found.task.status === "queued" && found.task.retryAt > 0) {
      // "Retry now" for a task that waits for its automatic retry: only the
      // delay is dropped, the attempt and the retry budget stay as they are.
      found.task.retryAt = 0;
      found.task.updatedAt = now;
      found.job.updatedAt = now;
      return { state, retried: 1 };
    }
    if (
      !found
      || (found.task.status !== "interrupted"
        && !(includeCancelled && found.task.status === "cancelled"))
      || !resetTaskForRetry(found.task, now)
    ) {
      return { state, retried: 0 };
    }

    found.job.historyRecorded = false;
    found.job.finishedAt = 0;
    state.history = state.history.filter((item) => item.jobId !== found.job.id);
    refreshJob(state, found.job, now);
    return { state, retried: 1 };
  }

  function clearCompleted(inputState, options) {
    const now = resolveNow(read(options, "now", undefined));
    const state = cloneState(inputState, now, () => false);
    let removed = 0;
    state.jobs = state.jobs.filter((job) => {
      if (
        job.status !== "complete"
        || job.tasks.some((task) => task.needsReconciliation)
      ) {
        return true;
      }
      removed += job.tasks.length;
      return false;
    });
    return { state, removed };
  }

  function clearHistory(inputState, options) {
    const now = resolveNow(read(options, "now", undefined));
    const state = cloneState(inputState, now, () => false);
    const removed = state.history.length;
    state.history = [];
    let removedJobs = 0;
    if (read(options, "finishedJobs", false) === true) {
      // Also drop the detailed records of finished batches. Anything that is
      // queued, running, paused or waiting for a retry is not terminal and
      // stays, as does a batch whose final Firefox metadata or completed-
      // download ledger entry has not been written yet.
      const keepLedgerPending = read(options, "keepLedgerPending", false) === true;
      state.jobs = state.jobs.filter((job) => {
        if (
          !TERMINAL_STATUSES.has(job.status)
          || job.tasks.some((task) => task.needsReconciliation || (
            keepLedgerPending && task.status === "complete" && !task.ledgerRecorded
          ))
        ) {
          return true;
        }
        removedJobs += 1;
        return false;
      });
    }
    return { state, removed, removedJobs };
  }

  function nextRetryAt(inputState, options) {
    const now = resolveNow(read(options, "now", undefined));
    const state = normalizedStates.has(inputState)
      ? inputState
      : hydrate(inputState, { now, recoverInFlight: false });
    let earliest = 0;
    const holding = Object.keys(state.hosts).length > 0;
    for (const job of state.jobs) {
      if (TERMINAL_STATUSES.has(job.status)) {
        continue;
      }
      for (const task of job.tasks) {
        const remaining = retryDelayRemaining(task, now, holding ? state : null);
        if (remaining && (!earliest || now + remaining < earliest)) {
          earliest = now + remaining;
        }
      }
    }
    return earliest;
  }

  function completionNoticeDue(job, minimumTasks) {
    return !job.completionNotified
      && job.tasks.length >= minimumTasks
      && TERMINAL_STATUSES.has(job.status);
  }

  function claimCompletionNotices(inputState, options) {
    const now = resolveNow(read(options, "now", undefined));
    const minimumTasks = Math.max(1, finiteInteger(
      read(options, "minimumTasks", COMPLETION_NOTICE_MIN_TASKS),
      COMPLETION_NOTICE_MIN_TASKS,
      MAX_STORED_TASKS
    ));
    if (
      normalizedStates.has(inputState)
      && !inputState.jobs.some((job) => completionNoticeDue(job, minimumTasks))
    ) {
      // Nothing to announce: hand back the same read-only state so callers on
      // a hot path can tell that no durable write is needed.
      return { state: inputState, notices: [] };
    }
    const state = cloneState(inputState, now, () => false);
    const notices = [];
    state.jobs = state.jobs.map((job) => {
      if (!completionNoticeDue(job, minimumTasks)) {
        return job;
      }
      const summary = progressSummaryForJob(job);
      notices.push({
        jobId: job.id,
        total: summary.total,
        completed: summary.complete,
        failed: summary.interrupted,
        cancelled: summary.cancelled
      });
      // Jobs are shared between states; mark a copy, never the original.
      return { ...job, completionNotified: true };
    });
    return { state, notices };
  }

  function emptyProgressSummary() {
    return {
      total: 0,
      queued: 0,
      starting: 0,
      in_progress: 0,
      paused: 0,
      complete: 0,
      interrupted: 0,
      cancelled: 0,
      retrying: 0,
      active: 0,
      finished: 0,
      bytesReceived: 0,
      totalBytes: 0,
      percent: 0
    };
  }

  function addTaskProgress(summary, task) {
    summary.total += 1;
    summary[task.status] += 1;
    if (task.status === "queued" && task.retryAt > 0) {
      // A subset of "queued": scheduled automatic retries that have not
      // started yet.
      summary.retrying += 1;
    }
    summary.bytesReceived += task.bytesReceived;
    summary.totalBytes += task.totalBytes;
  }

  function finishProgressSummary(summary) {
    summary.active = summary.starting + summary.in_progress;
    summary.finished = summary.complete + summary.interrupted + summary.cancelled;
    if (summary.totalBytes > 0) {
      summary.percent = Math.min(100, Math.round((summary.bytesReceived / summary.totalBytes) * 100));
    } else if (summary.total > 0) {
      summary.percent = Math.round((summary.finished / summary.total) * 100);
    }
    return summary;
  }

  function progressSummaryForJob(job) {
    const summary = emptyProgressSummary();
    for (const task of job.tasks) {
      addTaskProgress(summary, task);
    }
    return finishProgressSummary(summary);
  }

  function progressSummary(inputState, jobId, options) {
    const now = resolveNow(read(options, "now", undefined));
    // Summaries are read-only. Reuse model-owned state directly and normalize
    // only values that entered through the public API.
    const state = normalizedStates.has(inputState)
      ? inputState
      : hydrate(inputState, { now, recoverInFlight: false });
    const safeJobId = safeId(jobId);
    if (safeJobId) {
      const job = state.jobs.find((candidate) => candidate.id === safeJobId);
      return job ? progressSummaryForJob(job) : null;
    }
    const summary = emptyProgressSummary();
    for (const job of state.jobs) {
      for (const task of job.tasks) {
        addTaskProgress(summary, task);
      }
    }
    return finishProgressSummary(summary);
  }

  const api = Object.freeze({
    SCHEMA_VERSION,
    MAX_BATCH_SIZE,
    MAX_STORED_TASKS,
    MAX_STORED_JOBS,
    MAX_HISTORY_ITEMS,
    MAX_BATCH_TOTAL_URL_LENGTH,
    MAX_CONCURRENCY,
    AUTO_RETRY_LIMIT,
    AUTO_RETRY_DELAYS_MS,
    COMPLETION_NOTICE_MIN_TASKS,
    TASK_STATUSES: Object.freeze(Array.from(TASK_STATUSES)),
    emptyState,
    hydrate,
    isLiveDownloadTask,
    normalizeDownloadSession,
    adoptDownloadSession,
    enqueueBatch,
    claimNextTasks,
    bindDownload,
    placeDownloads,
    releaseDownloads,
    applyDownloadChange,
    applyDownloadSnapshot,
    applyDownloadSnapshots,
    markLedgerRecorded,
    setTaskPaused,
    setTasksPaused,
    cancelTask,
    cancelTasks,
    interruptTask,
    interruptQueuedTasks,
    retryTask,
    retryFailures,
    clearCompleted,
    clearHistory,
    isTransientError,
    retryDelayRemaining,
    nextRetryAt,
    claimCompletionNotices,
    progressSummary,
    dayKey
  });

  root.ImageDownloaderDownloadQueue = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
