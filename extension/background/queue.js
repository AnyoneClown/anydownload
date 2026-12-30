(function attachBackgroundQueue(root) {
  "use strict";

  // The durable download queue of normal and private windows: one storage
  // operation at a time per queue, Firefox downloads bound to queued files,
  // retries, completion notices and resuming after a restart.
  function create(deps) {
    const {
      cloudSyncRuntime, currentDownloadSession, dataUrlToObjectUrl, downloadHeadersForSource, downloadRoutes,
      DOWNLOADS_NOTIFICATION_PREFIX, ledgerIdentityForQueueTask, loadDownloadLedger, loadDownloadSettings,
      QUEUE_RETRY_ALARM_PREFIX, rememberDownloadRoute, resolveQueueMediaUrl, retainObjectUrlUntilFinished,
      saveDownloadLedger, youtubeQueueTaskDetails
    } = deps;
    const Core = globalThis.ImageDownloaderCore;
    const DownloadLedger = globalThis.AnyDownloadLedger;
    const DownloadQueue = globalThis.ImageDownloaderDownloadQueue;
    const { t, tn } = globalThis.AnyDownloadI18n;
    const QUEUE_RECONCILE_CONCURRENCY = 8;
    const QUEUE_STORAGE_KEY = "downloadQueueState:v1";
    // Finished batches, with their files, live in their own record, so a file
    // that completes rewrites only the work that is still running.
    const QUEUE_HISTORY_KEY = "downloadQueueHistory:v1";
    // While a big batch runs, only the files that changed since
    // QUEUE_STORAGE_KEY was written go to this small record, until this many
    // have changed. The whole record of 1,500 files is almost 1 MB.
    const QUEUE_CHANGES_KEY = "downloadQueueChanges:v1";
    const QUEUE_CHANGES_MIN_TASKS = 100;
    const QUEUE_CHANGES_MAX_TASKS = 50;
    const ENDED_STATUSES = ["complete", "interrupted", "cancelled"];
    // Completed files reach the ledger in groups of this size or after this
    // delay. Until then the queue record itself marks them as downloaded, and
    // a background that starts again writes them.
    const LEDGER_FLUSH_TASKS = 100;
    const LEDGER_FLUSH_DELAY_MS = 15000;
    const QUEUE_RETRY_TIMER_MAX_MS = 60000;
    const QUEUE_OFFLINE_CHECK_MS = 60000;
    const downloadQueueContexts = new Map();
    // Queued files whose address is resolved over the network (a Telegram
    // transfer, a fresh YouTube address) are resolved outside the queue lock.
    // Each claim gets a token; only the claim that is still current may start
    // the download, so a file paused, resumed and claimed again starts once.
    const pendingQueueResolutions = new Map();
    let queueResolutionCounter = 0;
    let saveDialogs = Promise.resolve();

    // With `whenDue`, completed files may wait (see LEDGER_FLUSH_TASKS).
    async function recordCompletedLedgerTasksLocked(context, options) {
      if (!context || !context.state) {
        return false;
      }
      const whenDue = Boolean(options && options.whenDue);
      const completed = [];
      const markable = [];
      let oldest = Infinity;
      for (const job of context.state.jobs) {
        for (const task of job.tasks) {
          if (task.status !== "complete" || task.ledgerRecorded === true) {
            continue;
          }
          oldest = Math.min(oldest, Number(task.completedAt) || Date.now());
          const identity = ledgerIdentityForQueueTask(job, task);
          markable.push(task);
          if (identity.siteKey && identity.fingerprint) {
            completed.push({
              ...identity,
              completedAt: task.completedAt || task.updatedAt || Date.now(),
              filename: task.filename,
              mediaType: task.mediaType
            });
          }
        }
      }
      if (!markable.length) {
        return false;
      }
      if (whenDue && markable.length < LEDGER_FLUSH_TASKS &&
        Date.now() - oldest < LEDGER_FLUSH_DELAY_MS) {
        scheduleLedgerFlush(context, oldest + LEDGER_FLUSH_DELAY_MS - Date.now());
        return false;
      }
      try {
        if (completed.length) {
          const current = await loadDownloadLedger(context.incognito);
          const updated = DownloadLedger.recordCompletions(current, completed);
          await saveDownloadLedger(context.incognito, updated);
        }
        context.state = DownloadQueue.markLedgerRecorded(context.state,
          markable.map((task) => task.id));
        context.dirty = true;
        return true;
      } catch (error) {
        console.error("AnyDownload could not update its completed-download ledger.", error);
        return false;
      }
    }

    function scheduleLedgerFlush(context, delay) {
      if (context.ledgerTimer !== null && context.ledgerTimer !== undefined) {
        return;
      }
      context.ledgerTimer = setTimeout(() => {
        context.ledgerTimer = null;
        queueOperation(context.incognito, async (locked) => {
          if (await recordCompletedLedgerTasksLocked(locked)) {
            await persistQueueLocked(locked);
          }
        }).catch((error) => {
          console.error("AnyDownload could not update its completed-download ledger.", error);
        });
      }, Math.max(0, delay) + 25);
    }

    function queueContext(incognito) {
      const key = incognito ? "private" : "normal";
      if (!downloadQueueContexts.has(key)) {
        downloadQueueContexts.set(key, {
          incognito: Boolean(incognito),
          area: incognito ? browser.storage.session : browser.storage.local,
          state: null,
          dirty: false,
          operation: Promise.resolve(),
          completionNotices: [],
          retryWakeAt: 0,
          retryTimer: null,
          ledgerTimer: null,
          // The finished jobs last written to QUEUE_HISTORY_KEY, or null when
          // that record must be written again.
          persistedFinishedJobs: null,
          // What QUEUE_STORAGE_KEY and QUEUE_CHANGES_KEY hold, or null when
          // the next write must be a whole one.
          persistedRunning: null,
          changesStored: false,
          // What the last Downloads page snapshot held, by job id, and its
          // revision.
          dashboardJobs: new Map(),
          dashboardSignature: "",
          dashboardRevision: ""
        });
      }
      return downloadQueueContexts.get(key);
    }

    function storageOperation(incognito, callback) {
      const context = queueContext(incognito);
      const result = context.operation
        .catch(() => undefined)
        .then(async () => {
          const sync = incognito ? null : cloudSyncRuntime();
          if (sync) await sync.recover();
          return callback(context);
        });
      context.operation = result.then(() => undefined, () => undefined);
      return result;
    }

    function queueOperation(incognito, callback) {
      return storageOperation(incognito, async (context) => {
        await loadQueueLocked(context);
        try {
          return await callback(context);
        } finally {
          // Every queue mutation passes through here, so finished batches are
          // announced and the retry wake-up follows the state no matter which
          // operation changed it.
          await settleQueueOperationLocked(context);
        }
      });
    }

    function queueRetryAlarmName(incognito) {
      return `${QUEUE_RETRY_ALARM_PREFIX}${incognito ? "private" : "normal"}`;
    }

    function wakeQueueRetries(incognito) {
      return queueOperation(Boolean(incognito), async (context) => {
        await pumpQueueLocked(context);
      }).catch((error) => {
        console.error("AnyDownload could not start a scheduled download retry.", error);
      });
    }

    // Without a network every start would only fail and use up its retries.
    function networkOffline() {
      return Boolean(globalThis.navigator) && globalThis.navigator.onLine === false;
    }

    function queueWakeAt(state) {
      if (!state) {
        return 0;
      }
      return networkOffline() && state.jobs.some((job) => job.tasks.some((task) => task.status === "queued"))
        ? Date.now() + QUEUE_OFFLINE_CHECK_MS
        : DownloadQueue.nextRetryAt(state);
    }

    function scheduleQueueRetryWake(context) {
      // The retry time itself is persisted on the task. The alarm is the wake-up
      // that survives a suspended background; the timer only covers the short
      // delay while this context is still alive. Both end in the same pump, and
      // resuming the stored queue picks up anything that became due meanwhile.
      const next = queueWakeAt(context.state);
      if (next === context.retryWakeAt && (!next || context.retryTimer !== null)) {
        // Already armed for this time. A timer that fired early (the retry was
        // not due yet) is gone and gets armed again below.
        return;
      }
      context.retryWakeAt = next;
      if (context.retryTimer !== null) {
        clearTimeout(context.retryTimer);
        context.retryTimer = null;
      }
      const alarmName = queueRetryAlarmName(context.incognito);
      if (!next) {
        if (browser.alarms && typeof browser.alarms.clear === "function") {
          Promise.resolve()
            .then(() => browser.alarms.clear(alarmName))
            .catch(() => undefined);
        }
        return;
      }
      const delay = Math.min(QUEUE_RETRY_TIMER_MAX_MS, Math.max(0, next - Date.now()));
      context.retryTimer = setTimeout(() => {
        context.retryTimer = null;
        wakeQueueRetries(context.incognito);
      }, delay + 25);
      if (browser.alarms && typeof browser.alarms.create === "function") {
        try {
          browser.alarms.create(alarmName, { when: next });
        } catch (_error) {
          // The in-memory timer and the next queue wake-up still cover it.
        }
      }
    }

    function claimCompletionNoticesLocked(context) {
      const claimed = DownloadQueue.claimCompletionNotices(context.state);
      if (claimed.state === context.state) {
        return;
      }
      // Marking a batch as announced is durable state: it must reach storage
      // before the notification is shown, so a restarted background that
      // reconciles the same finished batch cannot announce it again.
      context.state = claimed.state;
      context.dirty = true;
      context.completionNotices.push(...claimed.notices);
    }

    function completionNoticeMessage(notice) {
      // Counts only. A batch can come from a private window, so no URL, page
      // title or file name may reach the system notification centre.
      const completed = Number(notice.completed) || 0;
      const failed = Number(notice.failed) || 0;
      const cancelled = Number(notice.cancelled) || 0;
      return [
        completed
          ? tn(completed, "{count} file downloaded", "{count} files downloaded", {
            count: completed.toLocaleString()
          })
          : t("No files downloaded"),
        failed ? t("{count} failed", { count: failed.toLocaleString() }) : "",
        cancelled ? t("{count} cancelled", { count: cancelled.toLocaleString() }) : ""
      ].filter(Boolean).join(" · ");
    }

    async function showCompletionNotices(incognito, notices) {
      if (!browser.notifications || typeof browser.notifications.create !== "function") {
        return;
      }
      const settings = await loadDownloadSettings();
      if (!settings.notifyOnComplete) {
        return;
      }
      for (const notice of notices) {
        if (!notice.completed && !notice.failed) {
          // Everything was cancelled, which the user did on purpose.
          continue;
        }
        const id = `${DOWNLOADS_NOTIFICATION_PREFIX}${incognito ? "private" : "normal"}:${notice.jobId}`;
        await browser.notifications.create(id, {
          type: "basic",
          iconUrl: browser.runtime.getURL("icons/image-downloader-illustrated-v2-96.png"),
          title: t("Downloads finished"),
          message: completionNoticeMessage(notice)
        });
      }
    }

    async function settleQueueOperationLocked(context) {
      if (!context.state) {
        return;
      }
      try {
        claimCompletionNoticesLocked(context);
        if (context.completionNotices.length && context.dirty) {
          await persistQueueLocked(context);
        }
        if (context.completionNotices.length && !context.dirty) {
          const notices = context.completionNotices.splice(0);
          showCompletionNotices(context.incognito, notices).catch(() => undefined);
        }
      } catch (error) {
        // The dirty flag keeps the unannounced batch for the next operation.
        console.error("AnyDownload could not record a finished batch.", error);
      }
      scheduleQueueRetryWake(context);
    }

    // A job that nothing will change any more unless the user acts on it: it
    // ended, Firefox's final data was read, its files reached the ledger and
    // its completion was announced.
    function finishedQueueJob(job) {
      return ["complete", "interrupted", "cancelled"].includes(job.status) &&
        (job.completionNotified || job.tasks.length < DownloadQueue.COMPLETION_NOTICE_MIN_TASKS) &&
        job.tasks.every((task) => !task.needsReconciliation &&
          (task.status !== "complete" || task.ledgerRecorded === true));
    }

    // The ids of the files that differ from what QUEUE_STORAGE_KEY holds, or
    // null when that record must be written whole: it is small, much of it
    // changed, or something other than running files did.
    function changedRunningTasks(context, activeJobs) {
      const stored = context.persistedRunning;
      if (!stored || stored.jobs.length !== activeJobs.length ||
        stored.historyLength !== context.state.history.length) {
        return null;
      }
      const changed = new Set(stored.changed);
      let total = 0;
      for (const [index, job] of activeJobs.entries()) {
        const before = stored.jobs[index];
        if (before.id !== job.id || before !== job && ENDED_STATUSES.includes(job.status)) {
          return null;
        }
        total += job.tasks.length;
        job.tasks.forEach((task, position) => {
          if (task !== before.tasks[position]) {
            changed.add(task.id);
          }
        });
      }
      return total >= QUEUE_CHANGES_MIN_TASKS && changed.size <= QUEUE_CHANGES_MAX_TASKS ? changed : null;
    }

    // The queue is kept as three records: QUEUE_STORAGE_KEY holds the running
    // work, statistics and batch summaries; QUEUE_CHANGES_KEY the files of it
    // that changed since; QUEUE_HISTORY_KEY holds finished jobs and is written
    // only when that set changes. Queue states share unchanged job and task
    // objects, so comparing them by identity is enough.
    async function persistQueueLocked(context) {
      context.dirty = true;
      const state = context.state;
      const finishedJobs = [];
      const activeJobs = [];
      for (const job of state.jobs) {
        (finishedQueueJob(job) ? finishedJobs : activeJobs).push(job);
      }
      const previous = context.persistedFinishedJobs;
      const finishedChanged = !previous || previous.length !== finishedJobs.length ||
        finishedJobs.some((job, index) => job !== previous[index]);
      const changed = finishedChanged ? null : changedRunningTasks(context, activeJobs);
      const save = changed ? context.persistedRunning.save : Date.now();
      const values = {};
      if (changed || context.changesStored) {
        values[QUEUE_CHANGES_KEY] = {
          save,
          tasks: changed ? activeJobs.flatMap((job) => job.tasks.filter((task) => changed.has(task.id))) : [],
          hosts: state.hosts,
          stats: state.stats
        };
      }
      if (!changed) {
        values[QUEUE_STORAGE_KEY] = {
          schemaVersion: state.schemaVersion,
          // Names this write for QUEUE_CHANGES_KEY. A version that does not
          // know that record drops the name, and with it the changes.
          save,
          jobs: activeJobs,
          hosts: state.hosts,
          history: state.history,
          stats: state.stats
        };
      }
      if (finishedChanged) {
        values[QUEUE_HISTORY_KEY] = { schemaVersion: state.schemaVersion, jobs: finishedJobs };
      }
      // Until this write lands, what is stored is unknown.
      context.persistedFinishedJobs = null;
      context.persistedRunning = null;
      context.changesStored = context.changesStored || Boolean(changed);
      await context.area.set(values);
      context.changesStored = Boolean(changed);
      context.persistedFinishedJobs = finishedJobs;
      context.persistedRunning = {
        save, jobs: activeJobs, changed: changed || new Set(), historyLength: state.history.length
      };
      context.dirty = false;
    }

    // QUEUE_STORAGE_KEY as it would be had the later changes been written there.
    function withRunningChanges(running, changes) {
      if (!running || !Array.isArray(running.jobs) || !changes || !changes.save ||
        changes.save !== running.save || !Array.isArray(changes.tasks) || !changes.tasks.length) {
        return running;
      }
      const tasks = new Map(changes.tasks.map((task) => [task && task.id, task]));
      return {
        ...running,
        hosts: changes.hosts,
        stats: changes.stats,
        changed: tasks.keys(),
        jobs: running.jobs.map((job) => ({
          ...job, tasks: (job && Array.isArray(job.tasks) ? job.tasks : []).map((task) => tasks.get(task && task.id) || task)
        }))
      };
    }

    function queueTasksWithDownloadIds(state) {
      return state.jobs.flatMap((job) => job.tasks)
        .filter((task) => Number.isInteger(task.downloadId) && (
          !["complete", "interrupted", "cancelled"].includes(task.status)
          || task.needsReconciliation === true
        ));
    }

    function durableQueueTaskSignature(task) {
      // Byte counters of a running download stay in this background context's
      // memory, as in updateQueueForDownload. Persisting them on every status
      // reconcile rewrote the whole queue several times a second and woke every
      // open manager through storage.onChanged.
      const settled = task.needsReconciliation === true ||
        ["complete", "interrupted", "cancelled"].includes(task.status);
      return JSON.stringify([
        task.status,
        task.downloadId,
        task.downloadSession,
        task.attempt,
        task.recordedAttempt,
        task.needsReconciliation === true,
        settled ? task.bytesReceived : null,
        settled ? task.totalBytes : null,
        task.filename,
        task.error,
        task.completedAt,
        task.ledgerRecorded === true
      ]);
    }

    function withoutLocalFilename(snapshot) {
      if (!snapshot || typeof snapshot !== "object") {
        return snapshot;
      }
      const safe = { ...snapshot };
      // Firefox exposes an absolute local path here. Keep only its sanitized
      // basename (which may include Firefox's conflict suffix), never the path.
      const localFilename = typeof safe.filename === "string" ? safe.filename : "";
      delete safe.filename;
      const leaf = localFilename.split(/[\\/]/).pop();
      if (leaf) {
        safe.filename = Core.sanitizeFilename(leaf, "");
      }
      return safe;
    }

    function withoutLocalFilenameChange(change) {
      if (!change || typeof change !== "object") {
        return change;
      }
      const safe = { ...change };
      const filenameDelta = safe.filename;
      const localFilename = filenameDelta && typeof filenameDelta === "object"
        ? filenameDelta.current
        : filenameDelta;
      delete safe.filename;
      const leaf = typeof localFilename === "string"
        ? localFilename.split(/[\\/]/).pop()
        : "";
      if (leaf) {
        safe.filename = { current: Core.sanitizeFilename(leaf, "") };
      }
      return safe;
    }

    function queueFilenameStem(value) {
      return String(value || "")
        .toLowerCase()
        .replace(/\.[a-z0-9]{1,8}$/, "")
        .replace(/\s*\(\d{1,6}\)$/, "")
        .trim();
    }

    function downloadSnapshotMatchesTask(task, snapshot, userNamed, incognito) {
      // Firefox restarts download ids every browser session, so a stored id can
      // name an unrelated download after a restart. Trust it only when the URL
      // or the file name (allowing Firefox's "(1)" suffix, a changed extension
      // or truncation) still matches the queued task.
      if (!snapshot || typeof snapshot !== "object") {
        return false;
      }
      // A private download never belongs to the normal queue, or the reverse.
      if (typeof snapshot.incognito === "boolean" && typeof incognito === "boolean" &&
        snapshot.incognito !== incognito) {
        return false;
      }
      if (typeof snapshot.url === "string" && snapshot.url === task.url) {
        return true;
      }
      const expected = queueFilenameStem(task.filename);
      const actual = queueFilenameStem(snapshot.filename);
      if (!expected || !actual) {
        // Nothing to compare against; keep the previous trusting behavior.
        return true;
      }
      if (expected === actual) {
        return true;
      }
      const shorter = expected.length < actual.length ? expected : actual;
      const longer = shorter === expected ? actual : expected;
      if (shorter.length >= 16 && longer.startsWith(shorter)) {
        return true;
      }
      // A Save As dialog lets the user choose any name, so it cannot be checked.
      return Boolean(userNamed);
    }

    // When a connection breaks or the disk is full, Firefox keeps NAME.part and
    // an empty NAME, to go on with the file later. Once the queue does not go
    // on with it, both would stay forever and a new try would become "NAME(1)".
    // cancel() deletes them (never a file with content), and Firefox cannot
    // restart that download any more, so its entry goes from Firefox's list too.
    // A download without an error was stopped by the user or by a sleeping
    // computer: Firefox may still go on with it.
    async function discardPartialFile(item) {
      if (!item || item.state !== "interrupted" || item.paused === true ||
        !(item.canResume === true || ["FILE_FAILED", "CRASH"].includes(item.error)) ||
        typeof browser.downloads.cancel !== "function") {
        return;
      }
      try {
        await browser.downloads.cancel(item.id);
        if (typeof browser.downloads.erase === "function") {
          await browser.downloads.erase({ id: item.id });
        }
      } catch (_error) {
        // Firefox no longer knows the download.
      }
    }

    // Deletes what Firefox keeps of files that have just stopped, except those
    // whose retry goes on with it. `stopped` pairs task ids with Firefox's items.
    async function discardUnusedPartialFiles(context, stopped) {
      await Promise.all(stopped.map(({ taskId, item }) => {
        const found = item.state === "interrupted" && findQueueTask(context.state, taskId);
        const partial = found && found.task.partial;
        return partial && partial.id === item.id ? undefined : discardPartialFile(item);
      }));
    }

    // Firefox's record of the unfinished download a waiting file goes on with,
    // or null when Firefox no longer has it.
    async function partialDownload(task, session) {
      const matches = await browser.downloads.search({ id: task.partial.id }).catch(() => []);
      const item = matches && matches[0];
      // After a restart the id can name any other download.
      return item && (task.partial.session === session || item.url === task.url) ? item : null;
    }

    // For waiting files that will not start any more.
    async function discardWaitingPartialFiles(tasks) {
      const waiting = tasks.filter((task) => task.partial && !Number.isInteger(task.downloadId));
      if (!waiting.length) {
        return;
      }
      const session = await currentDownloadSession();
      await Promise.all(waiting.map(async (task) => discardPartialFile(await partialDownload(task, session))));
    }

    // Goes on with a claimed file where its connection broke. Answers the id of
    // its download, or null when the file has to start anew.
    async function resumePartialDownload(task, session) {
      let item = await partialDownload(task, session);
      // Firefox closed and left the unfinished file: see takesOwnPlace.
      task.placed = task.placed && !item && task.partial.session !== session;
      if (item && item.state === "interrupted" && item.canResume === true &&
        typeof browser.downloads.resume === "function") {
        // resume() settles only when the file has finished.
        Promise.resolve(browser.downloads.resume(item.id)).catch(() => undefined);
        item = await partialDownload(task, session);
        if (item && item.canResume === true) {
          // Broken again already; its event is on the way.
          return item.id;
        }
      }
      if (item && ["in_progress", "complete"].includes(item.state)) {
        return item.id;
      }
      await discardPartialFile(item);
      return null;
    }

    async function reconcileQueueLocked(context, markMissing) {
      const tasks = queueTasksWithDownloadIds(context.state);
      if (!tasks.length) {
        return false;
      }
      const userNamedTaskIds = new Set(context.state.jobs
        .filter((job) => job.saveAs)
        .flatMap((job) => job.tasks.map((task) => task.id)));
      const snapshots = [];
      const missingTasks = [];
      const taskSignatures = new Map(
        tasks.map((task) => [task.id, durableQueueTaskSignature(task)])
      );
      let durableChange = false;
      let searchCursor = 0;
      const session = await currentDownloadSession();

      async function searchWorker() {
        while (searchCursor < tasks.length) {
          const taskIndex = searchCursor;
          const task = tasks[taskIndex];
          searchCursor += 1;
          try {
            const matches = await browser.downloads.search({ id: task.downloadId });
            const snapshot = matches && matches[0] ? withoutLocalFilename(matches[0]) : null;
            if (snapshot) {
              rememberDownloadRoute(task.downloadId, snapshot.incognito === true);
            }
            if (snapshot && !downloadSnapshotMatchesTask(task, snapshot, userNamedTaskIds.has(task.id), context.incognito)) {
              if (markMissing) {
                missingTasks[taskIndex] = task;
              }
            } else if (snapshot) {
              if (
                task.needsReconciliation === true
                && ["complete", "interrupted", "cancelled"].includes(task.status)
                && snapshot.state !== task.status
              ) {
                continue;
              }
              // Verified against this task: it alone receives the snapshot.
              snapshots[taskIndex] = { ...snapshot, taskId: task.id };
            } else if (markMissing) {
              missingTasks[taskIndex] = task;
            }
          } catch (_error) {
            // Transient API failures keep the task intact so it can be reconciled
            // on a later wake instead of being mistaken for a removed download.
          }
        }
      }

      await Promise.all(Array.from(
        { length: Math.min(QUEUE_RECONCILE_CONCURRENCY, tasks.length) },
        () => searchWorker()
      ));
      const settings = await loadDownloadSettings();
      context.state = DownloadQueue.applyDownloadSnapshots(
        context.state,
        snapshots.filter(Boolean),
        { autoRetry: settings.autoRetry, session }
      );
      await discardUnusedPartialFiles(context, snapshots.filter(Boolean)
        .map((item) => ({ taskId: item.taskId, item })));
      for (const job of context.state.jobs) {
        for (const task of job.tasks) {
          const previousSignature = taskSignatures.get(task.id);
          if (
            previousSignature !== undefined
            && previousSignature !== durableQueueTaskSignature(task)
          ) {
            durableChange = true;
          }
        }
      }
      for (const task of missingTasks) {
        if (!task) {
          continue;
        }
        if (["complete", "interrupted", "cancelled"].includes(task.status)) {
          context.state = DownloadQueue.applyDownloadSnapshot(context.state, {
            id: task.downloadId,
            state: task.status
          }, { taskId: task.id });
        } else if (task.downloadSession !== session) {
          // Firefox closed while the file was downloading, and it does not keep
          // an extension's unfinished downloads: the file starts anew.
          context.state = DownloadQueue.releaseDownloads(context.state, [task.id], { leftBehind: true });
        } else {
          context.state = DownloadQueue.interruptTask(
            context.state,
            task.id,
            "Download no longer exists in Firefox history."
          );
        }
        durableChange = true;
      }
      return durableChange;
    }

    async function loadQueueLocked(context) {
      if (context.state) {
        return;
      }
      const stored = await context.area.get([QUEUE_STORAGE_KEY, QUEUE_CHANGES_KEY, QUEUE_HISTORY_KEY]);
      const changes = stored && stored[QUEUE_CHANGES_KEY];
      const running = withRunningChanges(stored && stored[QUEUE_STORAGE_KEY], changes);
      const finished = stored && stored[QUEUE_HISTORY_KEY];
      const runningJobs = running && Array.isArray(running.jobs) ? running.jobs : [];
      const finishedJobs = finished && Array.isArray(finished.jobs) ? finished.jobs : [];
      // Up to 1.35 every job lived in QUEUE_STORAGE_KEY; such a record loads
      // as it is and the next write splits it.
      const raw = finishedJobs.length
        ? {
          ...(running && typeof running === "object" ? running : {}),
          jobs: finishedJobs.concat(runningJobs)
            .map((job, index) => ({ job, index }))
            .sort((left, right) => (Number(left.job && left.job.createdAt) || 0) -
              (Number(right.job && right.job.createdAt) || 0) || left.index - right.index)
            .map((entry) => entry.job)
        }
        : running;
      context.state = DownloadQueue.hydrate(raw, {
        recoverInFlight: true
      });
      const loadedFinished = context.state.jobs.filter(finishedQueueJob);
      // The finished record is current only when it holds exactly the finished
      // jobs, so an old single record or a job that ended under an older
      // version is moved by the first write.
      context.persistedFinishedJobs = finished &&
        loadedFinished.length === finishedJobs.length &&
        !runningJobs.some((job) => loadedFinished.some((entry) => entry.id === (job && job.id)))
        ? loadedFinished
        : null;
      context.changesStored = Boolean(changes && Array.isArray(changes.tasks) && changes.tasks.length);
      const loadedRunning = context.state.jobs.filter((job) => !loadedFinished.includes(job));
      context.persistedRunning = context.persistedFinishedJobs && running.save && loadedRunning.length === runningJobs.length
        ? {
          save: running.save, jobs: loadedRunning, historyLength: context.state.history.length,
          changed: new Set(running.changed)
        }
        : null;
      const reconciled = await reconcileQueueLocked(context, true);
      const ledgerChanged = await recordCompletedLedgerTasksLocked(context);
      // A record from 1.35 or earlier is split at once, so later wakes find
      // only running jobs in QUEUE_STORAGE_KEY.
      const unsplit = !context.persistedFinishedJobs && context.state.jobs.some(finishedQueueJob);
      if (reconciled || ledgerChanged || context.dirty || unsplit) {
        await persistQueueLocked(context);
      }
    }

    function findQueueTask(state, taskId) {
      for (const job of state.jobs) {
        const task = job.tasks.find((candidate) => candidate.id === taskId);
        if (task) {
          return { job, task };
        }
      }
      return null;
    }

    function queueTaskIds(state, targetType, id) {
      if (targetType === "task") {
        return findQueueTask(state, id) ? [id] : [];
      }
      if (targetType === "job") {
        const job = state.jobs.find((candidate) => candidate.id === id);
        return job ? job.tasks.map((task) => task.id) : [];
      }
      if (targetType === "all") {
        return state.jobs.flatMap((job) => job.tasks.map((task) => task.id));
      }
      return [];
    }

    function queueResolutionKey(incognito, taskId) {
      return `${incognito ? "private" : "normal"}:${taskId}`;
    }

    function queueTaskNeedsNetworkResolution(task) {
      const telegram = globalThis.AnyDownloadTelegram;
      return Boolean((telegram && telegram.isMediaUrl(task.url)) || youtubeQueueTaskDetails(task.url));
    }

    // Firefox closed while this file was downloading and left NAME.part and an
    // empty NAME, which an extension cannot delete. Starting at the same name
    // uses both up. Only a name Firefox itself reported for this file counts,
    // and only while no other file of the queue has it.
    function takesOwnPlace(state, task) {
      if (!task.placed || task.saveAs) {
        return false;
      }
      const name = task.filename.toLowerCase();
      return !state.jobs.some((job) => job.folder === task.folder && job.tasks.some((other) =>
        other.id !== task.id && other.filename.toLowerCase() === name));
    }

    // Reads the names Firefox gave to files that have just started.
    async function placeStartedDownloadsLocked(context, started) {
      const filenames = new Map();
      await Promise.all(started.map(async ({ task, downloadId }) => {
        if (task.saveAs) {
          return;
        }
        try {
          const [item] = await browser.downloads.search({ id: downloadId });
          const leaf = String(item && item.filename || "").split(/[\\/]/).pop();
          if (leaf && Core.buildDownloadPath(task.folder, leaf).split("/").pop() === leaf) {
            filenames.set(task.id, leaf);
          }
        } catch (_error) {
          // Without its name the file only starts under a new one after a restart.
        }
      }));
      if (filenames.size) {
        context.state = DownloadQueue.placeDownloads(context.state, filenames);
        context.dirty = true;
      }
    }

    // Hands a claimed task's address to Firefox and returns the download id.
    async function startQueueDownload(context, task, resolvedUrl, settings) {
      const incognito = context.incognito;
      const downloadOptions = {
        url: resolvedUrl,
        filename: Core.buildDownloadPath(task.folder, task.filename),
        conflictAction: takesOwnPlace(context.state, task) ? "overwrite" : settings.conflictAction,
        saveAs: Boolean(task.saveAs),
        incognito
      };
      const headers = downloadHeadersForSource(task.source);
      if (headers.length) {
        downloadOptions.headers = headers;
      }
      const downloadId = await browser.downloads.download(downloadOptions);
      if (!Number.isInteger(downloadId)) {
        throw new Error("Firefox did not return a download identifier.");
      }
      return downloadId;
    }

    function failQueueStartLocked(context, task, error) {
      const message = error && error.message ? error.message : String(error);
      // Closing the Save As dialog is the user's choice, not a failure.
      context.state = task.saveAs && message.includes("canceled by the user")
        ? DownloadQueue.cancelTasks(context.state, [task.id], { reason: "Cancelled by user" }).state
        : DownloadQueue.interruptTask(context.state, task.id, message);
      context.dirty = true;
    }

    // Firefox has accepted this download. Its object URL, if any, is retained
    // before any fallible bookkeeping so a storage error cannot revoke a live
    // source.
    function bindQueueDownloadLocked(context, task, downloadId, objectUrl, session, resumed) {
      if (objectUrl) {
        retainObjectUrlUntilFinished(downloadId, objectUrl).catch(() => undefined);
      }
      rememberDownloadRoute(downloadId, context.incognito);
      context.state = DownloadQueue.bindDownload(context.state, task.id, downloadId, { session, resumed });
      context.dirty = true;
    }

    function queueClaimCurrent(context, taskId, token) {
      const found = pendingQueueResolutions.get(queueResolutionKey(context.incognito, taskId)) === token &&
        context.state && findQueueTask(context.state, taskId);
      return Boolean(found) && found.task.status === "starting" && found.task.downloadId === null;
    }

    // Resolves a claimed task's address without holding the queue lock (a
    // Telegram transfer can take up to two minutes), then starts it under the
    // lock if the claim is still current: the task was not paused, cancelled,
    // removed or claimed again meanwhile. A file with a Save As dialog also
    // starts without the lock: Firefox answers only when the dialog closes.
    async function resolveQueueTaskOutsideLock(incognito, task, token) {
      const key = queueResolutionKey(incognito, task.id);
      let resolvedUrl = "";
      let objectUrl = "";
      let failure = null;
      let downloadId = null;
      try {
        const telegram = globalThis.AnyDownloadTelegram;
        if (telegram && telegram.isMediaUrl(task.url)) {
          objectUrl = URL.createObjectURL(await telegram.transfer(
            browser, task, incognito, globalThis.ImageDownloaderImageFetch.mediaBlob
          ));
          resolvedUrl = objectUrl;
        } else {
          resolvedUrl = await resolveQueueMediaUrl(task);
          if (resolvedUrl.startsWith("data:")) {
            objectUrl = dataUrlToObjectUrl(resolvedUrl);
            resolvedUrl = objectUrl;
          }
        }
        if (task.saveAs) {
          // One dialog at a time.
          const start = saveDialogs.then(async () => queueClaimCurrent(queueContext(incognito), task.id, token)
            ? startQueueDownload(queueContext(incognito), task, resolvedUrl, await loadDownloadSettings())
            : null);
          saveDialogs = start.catch(() => undefined);
          downloadId = await start;
        }
      } catch (error) {
        failure = error;
      }
      try {
        await queueOperation(incognito, async (context) => {
          if (!queueClaimCurrent(context, task.id, token)) {
            if (downloadId !== null) {
              await browser.downloads.cancel(downloadId).catch(() => undefined);
            }
            return;
          }
          pendingQueueResolutions.delete(key);
          if (!failure) {
            try {
              const session = await currentDownloadSession();
              // `task` is the claim, which carries its job's folder and source.
              if (downloadId === null) {
                downloadId = await startQueueDownload(context, task, resolvedUrl, await loadDownloadSettings());
              }
              bindQueueDownloadLocked(context, task, downloadId, objectUrl, session);
              objectUrl = "";
              await placeStartedDownloadsLocked(context, [{ task, downloadId }]);
            } catch (error) {
              failure = error;
              if (downloadId !== null) {
                throw error;
              }
            }
          }
          if (failure) {
            failQueueStartLocked(context, task, failure);
          } else if (task.saveAs) {
            // Its first events came before the queue knew the download.
            await reconcileQueueLocked(context, false);
            await recordCompletedLedgerTasksLocked(context, { whenDue: true });
          }
          // Writes the result and lets a freed slot start the next file.
          await pumpQueueLocked(context, true);
        });
      } catch (error) {
        console.error("AnyDownload could not start a resolved download.", error);
      } finally {
        if (pendingQueueResolutions.get(key) === token) {
          pendingQueueResolutions.delete(key);
        }
        if (objectUrl) {
          URL.revokeObjectURL(objectUrl);
        }
      }
    }

    // Bunkr signs each file's address for about two hours ("ex", in seconds).
    // The background page cannot sign it again: Bunkr's signing service
    // answers only Bunkr's own pages. A file whose address expired before it
    // started fails at once and says what to do, together with every other
    // waiting file whose address expired.
    const BUNKR_PAGE_HOST = /^(?:www\.)?bunkrr*\.[a-z]{2,12}$/;
    const BUNKR_LINK_EXPIRED = "The Bunkr link expired. Rescan the album, then download the files again.";

    function bunkrPageSource(value) {
      try {
        const source = new URL(String(value || ""));
        return source.protocol === "https:" && BUNKR_PAGE_HOST.test(source.hostname.toLowerCase());
      } catch (_error) {
        return false;
      }
    }

    function expiredBunkrLink(url, now) {
      try {
        const link = new URL(url);
        const expires = Number(link.searchParams.get("ex")) * 1000;
        // A start in the last half minute would not get far.
        return link.searchParams.has("token") && Number.isFinite(expires) && expires > 0 && expires <= now + 30000;
      } catch (_error) {
        return false;
      }
    }

    async function failExpiredBunkrTasksLocked(context, claimed, now) {
      const expired = context.state.jobs.filter((job) => bunkrPageSource(job.source)).flatMap((job) =>
        job.tasks.filter((task) => task.status === "queued" && expiredBunkrLink(task.url, now)));
      await discardWaitingPartialFiles([claimed, ...expired]);
      context.state = DownloadQueue.interruptQueuedTasks(
        DownloadQueue.interruptTask(context.state, claimed.id, BUNKR_LINK_EXPIRED),
        expired.map((task) => task.id), BUNKR_LINK_EXPIRED);
    }

    // Firefox starts a private download even when no private window is open.
    async function privateWindowOpen() {
      if (!browser.windows || typeof browser.windows.getAll !== "function") {
        return true;
      }
      return (await browser.windows.getAll()).some((window) => window && window.incognito);
    }

    async function pumpQueueLocked(context, hasUnpersistedChanges) {
      // A failed start frees a slot immediately. Loop so another queued item can
      // use it without waiting for a later Firefox event.
      if (hasUnpersistedChanges === true) {
        context.dirty = true;
      }
      // Read once per pump: a changed limit applies to the running queue from
      // the next start, without touching the downloads that are already active.
      const settings = await loadDownloadSettings();
      const concurrency = settings.concurrency;
      // Claim finished batches before the writes below so that marking them as
      // announced does not need a storage write of its own.
      claimCompletionNoticesLocked(context);
      if (networkOffline() || (context.incognito && !await privateWindowOpen())) {
        if (context.dirty) {
          await persistQueueLocked(context);
        }
        return;
      }
      while (true) {
        const pausedCount = context.state.jobs.reduce(
          (total, job) => total + job.tasks.filter((task) =>
            task.status === "paused" && Number.isInteger(task.downloadId)
          ).length,
          0
        );
        // A paused Firefox download can resume at any time. Keep its slot
        // reserved so resuming cannot exceed the queue's concurrency limit.
        if (pausedCount >= concurrency) {
          if (context.dirty) {
            await persistQueueLocked(context);
          }
          return;
        }
        // Read before anything starts, so a failure here strands nothing.
        const session = await currentDownloadSession();
        const claimed = DownloadQueue.claimNextTasks(context.state, {
          concurrency: concurrency - pausedCount
        });
        context.state = claimed.state;
        if (!claimed.tasks.length) {
          if (context.dirty) {
            await persistQueueLocked(context);
          }
          return;
        }
        // "starting" is not written: a restarted background reads a stored
        // "starting" task without a download as queued anyway. The pump writes
        // once, after Firefox accepted the downloads it started.
        context.dirty = true;
        let failedStarts = 0;
        let slotsTaken = false;
        const started = [];
        for (const task of claimed.tasks) {
          if (bunkrPageSource(task.source) && expiredBunkrLink(task.url, Date.now())) {
            failedStarts += 1;
            await failExpiredBunkrTasksLocked(context, task, Date.now());
            continue;
          }
          const resumedId = task.partial ? await resumePartialDownload(task, session) : null;
          if (resumedId !== null) {
            bindQueueDownloadLocked(context, task, resumedId, "", session, true);
            started.push({ task, downloadId: resumedId });
            slotsTaken = true;
            continue;
          }
          if (task.saveAs || queueTaskNeedsNetworkResolution(task)) {
            // The claim keeps the slot; the download starts when the address
            // or the user's answer arrives, in a queue operation of its own.
            const token = ++queueResolutionCounter;
            pendingQueueResolutions.set(queueResolutionKey(context.incognito, task.id), token);
            resolveQueueTaskOutsideLock(context.incognito, task, token);
            slotsTaken = true;
            continue;
          }
          let objectUrl = "";
          let downloadId = null;
          try {
            const resolvedUrl = task.url.startsWith("data:")
              ? (objectUrl = dataUrlToObjectUrl(task.url))
              : task.url;
            downloadId = await startQueueDownload(context, task, resolvedUrl, settings);
          } catch (error) {
            failedStarts += 1;
            failQueueStartLocked(context, task, error);
            if (objectUrl) {
              URL.revokeObjectURL(objectUrl);
            }
            continue;
          }
          bindQueueDownloadLocked(context, task, downloadId, objectUrl, session);
          started.push({ task, downloadId });
          slotsTaken = true;
        }
        await placeStartedDownloadsLocked(context, started);
        if (failedStarts && !slotsTaken) {
          // Nothing started in this round, so the write can wait for the end:
          // a batch that cannot start at all is written once, not per file.
          continue;
        }
        try {
          await persistQueueLocked(context);
        } catch (error) {
          // Keep the accepted native downloads bound in memory. The dirty flag
          // makes the next queue operation retry this failed write.
          context.dirty = true;
          throw error;
        }
        if (!failedStarts) {
          return;
        }
      }
    }

    function queueHasRoomFor(state, items) {
      const taskCount = state.jobs.reduce((total, job) => total + job.tasks.length, 0);
      const urlLength = state.jobs.reduce(
        (total, job) => total + job.tasks.reduce((sum, task) => sum + task.url.length, 0),
        0
      );
      const incomingUrlLength = items.reduce((total, item) => total + item.url.length, 0);
      return state.jobs.length < DownloadQueue.MAX_STORED_JOBS &&
        taskCount + items.length <= DownloadQueue.MAX_STORED_TASKS &&
        urlLength + incomingUrlLength <= DownloadQueue.MAX_BATCH_TOTAL_URL_LENGTH;
    }

    function makeQueueRoom(state, items) {
      if (queueHasRoomFor(state, items)) {
        return state;
      }
      const nextState = DownloadQueue.clearCompleted(state).state;
      if (queueHasRoomFor(nextState, items)) {
        return nextState;
      }
      const terminalJobs = nextState.jobs
        .filter((job) => ["complete", "interrupted", "cancelled"].includes(job.status) &&
          !job.tasks.some((task) => task.needsReconciliation))
        .sort((left, right) => left.finishedAt - right.finishedAt);
      let jobCount = nextState.jobs.length;
      let taskCount = nextState.jobs.reduce((total, job) => total + job.tasks.length, 0);
      let urlLength = nextState.jobs.reduce(
        (total, job) => total + job.tasks.reduce((sum, task) => sum + task.url.length, 0),
        items.reduce((total, item) => total + item.url.length, 0)
      );
      const removedIds = new Set();
      for (const job of terminalJobs) {
        removedIds.add(job.id);
        jobCount -= 1;
        taskCount -= job.tasks.length;
        urlLength -= job.tasks.reduce((total, task) => total + task.url.length, 0);
        if (jobCount < DownloadQueue.MAX_STORED_JOBS &&
            taskCount + items.length <= DownloadQueue.MAX_STORED_TASKS &&
            urlLength <= DownloadQueue.MAX_BATCH_TOTAL_URL_LENGTH) {
          // Decide which old details to evict before validating the retained
          // state. Large batches can require removing many jobs; normalizing the
          // whole queue after each candidate removal makes admission quadratic.
          return DownloadQueue.hydrate({
            ...nextState,
            jobs: nextState.jobs.filter((entry) => !removedIds.has(entry.id))
          }, { recoverInFlight: false });
        }
      }
      return nextState;
    }

    async function enqueueDownloadBatch(batch) {
      return queueOperation(batch.incognito, async (context) => {
        if (!queueHasRoomFor(context.state, batch.items)) {
          // Making room drops finished files; record them in the ledger first.
          await recordCompletedLedgerTasksLocked(context);
        }
        const stateBeforeEnqueue = context.state;
        const dirtyBeforeEnqueue = context.dirty;
        context.state = makeQueueRoom(context.state, batch.items);
        const result = DownloadQueue.enqueueBatch(context.state, batch.items, {
          folder: batch.folder,
          label: batch.label,
          source: batch.source,
          saveAs: batch.saveAs
        });
        context.state = result.state;
        try {
          // Queue acceptance is its own transaction. Never report acceptance
          // until the queued state itself is durable.
          await persistQueueLocked(context);
        } catch (error) {
          context.state = stateBeforeEnqueue;
          context.dirty = dirtyBeforeEnqueue;
          throw error;
        }
        let warning = "";
        try {
          await pumpQueueLocked(context);
        } catch (error) {
          // The batch is already durably accepted. Keep any dirty scheduler
          // bookkeeping for the next operation instead of telling the caller
          // that an accepted queue submission failed.
          warning = error && error.message ? error.message : String(error);
        }
        const errors = batch.validationErrors
          .concat(result.rejected.map((failure) => ({
            index: failure.index,
            error: failure.error
          })))
          .slice(0, 10);
        return {
          ok: result.accepted > 0,
          total: batch.total,
          queued: result.accepted,
          acceptedIndexes: Array.isArray(result.acceptedIndexes)
            ? result.acceptedIndexes.map((index) => batch.items[index] && batch.items[index].originalIndex)
              .filter((index) => Number.isInteger(index))
            : [],
          failed: batch.total - result.accepted,
          folder: batch.folder,
          jobId: result.jobId,
          errors,
          warning,
          error: result.accepted ? "" : errors[0] && errors[0].error || "The download queue is full."
        };
      });
    }

    function queueRelevantDownloadChange(change) {
      return Boolean(change && [
        "state",
        "paused",
        "bytesReceived",
        "totalBytes",
        "fileSize",
        "endTime",
        "filename",
        "error"
      ].some((key) => Object.prototype.hasOwnProperty.call(change, key)));
    }

    function queueChangeNeedsImmediatePersistence(change) {
      return Boolean(change && ["state", "paused", "error"].some((key) =>
        Object.prototype.hasOwnProperty.call(change, key)
      ));
    }

    // `item` is Firefox's record of the download when the caller already read it.
    async function updateQueueForDownload(incognito, change, item) {
      return queueOperation(incognito, async (context) => {
        const downloadId = change && change.id;
        let matchedTask = null;
        let matchedJob = null;
        for (const job of context.state.jobs) {
          // Only a task still waiting for this download's events can match:
          // finished tasks keep ids of earlier sessions that Firefox reuses.
          matchedTask = job.tasks.find((task) =>
            task.downloadId === downloadId && DownloadQueue.isLiveDownloadTask(task)
          ) || null;
          if (matchedTask) {
            matchedJob = job;
            break;
          }
        }
        const session = await currentDownloadSession();
        if (!matchedTask && change.state && ["in_progress", "complete"].includes(change.state.current)) {
          // Firefox went on with a download that had ended here: after the
          // computer woke up, or because the user restarted it in Firefox,
          // maybe while it waited for its retry.
          const wentOn = (task) => task.status === "interrupted"
            ? task.downloadId === downloadId && task.downloadSession === session
            : task.downloadId === null && Boolean(task.partial) && task.partial.id === downloadId &&
              task.partial.session === session;
          matchedJob = context.state.jobs.find((job) => job.tasks.some(wentOn)) || null;
          // A late event of a download that has stopped again meanwhile.
          const current = matchedJob && await browser.downloads.search({ id: downloadId }).catch(() => []);
          if (current && current[0] && current[0].state === "interrupted") {
            matchedJob = null;
          }
          if (matchedJob) {
            const { id: taskId, status } = matchedJob.tasks.find(wentOn);
            context.state = status === "interrupted"
              ? DownloadQueue.bindDownload(
                DownloadQueue.retryTask(context.state, taskId).state, taskId, downloadId, { session })
              : DownloadQueue.bindDownload(context.state, taskId, downloadId, { session, resumed: true });
            context.dirty = true;
            matchedTask = findQueueTask(context.state, taskId).task;
          }
        }
        if (!matchedTask) {
          return false;
        }
        if (matchedTask.downloadSession !== session) {
          // Bound in another browser session or before an update of the
          // extension: trust the id only when Firefox's record still matches.
          let record = item;
          if (!record) {
            try {
              const found = await browser.downloads.search({ id: downloadId });
              record = found && found[0];
            } catch (_error) {
              record = null;
            }
          }
          if (!record || !downloadSnapshotMatchesTask(matchedTask, withoutLocalFilename(record),
            Boolean(matchedJob && matchedJob.saveAs), context.incognito)) {
            return false;
          }
          context.state = DownloadQueue.adoptDownloadSession(context.state, matchedTask.id, session);
          context.dirty = true;
        }
        const taskId = matchedTask.id;
        let appliedSnapshot = false;
        // A transient interruption re-queues the file with a persisted retry
        // time (see scheduleQueueRetryWake) instead of ending as a failure.
        const retryOptions = { autoRetry: (await loadDownloadSettings()).autoRetry, taskId };
        if (change.state && ["complete", "interrupted"].includes(change.state.current)) {
          try {
            const matches = await browser.downloads.search({ id: downloadId });
            if (matches && matches[0] && ["complete", "interrupted"].includes(matches[0].state)) {
              context.state = DownloadQueue.applyDownloadSnapshot(
                context.state,
                withoutLocalFilename(matches[0]),
                retryOptions
              );
              // Before the next try starts, so that it gets the name back.
              await discardUnusedPartialFiles(context, [{ taskId, item: matches[0] }]);
              appliedSnapshot = true;
            }
          } catch (_error) {
            // The onChanged delta below still records a terminal result.
          }
        }
        if (!appliedSnapshot) {
          context.state = DownloadQueue.applyDownloadChange(
            context.state,
            downloadId,
            withoutLocalFilenameChange(change),
            retryOptions
          );
        }

        const terminalMetadata = ["complete", "interrupted", "cancelled"]
          .includes(matchedTask.status);
        if (
          !queueChangeNeedsImmediatePersistence(change) &&
          !terminalMetadata &&
          !context.dirty
        ) {
          // Byte counters can fire many times per second. Keep them current for
          // this background lifetime, but avoid rewriting the entire durable
          // queue for every progress tick. Startup/dashboard reconciliation
          // restores them after a suspended background context.
          return true;
        }

        await recordCompletedLedgerTasksLocked(context, { whenDue: true });
        await pumpQueueLocked(context, true);
        return true;
      });
    }

    async function handleQueuedDownloadChange(change) {
      if (
        !change ||
        !Number.isInteger(change.id) ||
        !queueRelevantDownloadChange(change)
      ) {
        return;
      }
      // Route by the browsing mode Firefox records for the download. A normal
      // task holding an id from an earlier session must never take a private
      // download's events (or copy its file name into storage.local).
      let incognito = downloadRoutes.has(change.id) ? downloadRoutes.get(change.id) : null;
      let item = null;
      if (incognito === null) {
        try {
          const matches = await browser.downloads.search({ id: change.id });
          item = matches && matches[0] || null;
        } catch (_error) {
          item = null;
        }
        if (item && item.byExtensionId !== browser.runtime.id) {
          // Not one of this extension's downloads: no need to read the queue.
          return;
        }
        if (item && typeof item.incognito === "boolean") {
          incognito = item.incognito;
          rememberDownloadRoute(change.id, incognito);
        }
      }
      if (incognito !== null) {
        await updateQueueForDownload(incognito, change, item);
        return;
      }
      if (await updateQueueForDownload(false, change, item)) {
        return;
      }
      await updateQueueForDownload(true, change, item);
    }

    // QUEUE_STORAGE_KEY holds only jobs that are still running or not yet
    // settled; finished ones live in QUEUE_HISTORY_KEY. With no job there,
    // nothing waits to be resumed, and the record of finished jobs (about
    // 0.6 KB a file) is not read and parsed on every wake of the background.
    async function storedQueueHasWork(incognito) {
      const context = queueContext(incognito);
      if (context.state) {
        return true;
      }
      try {
        const stored = await context.area.get(QUEUE_STORAGE_KEY);
        const running = stored && stored[QUEUE_STORAGE_KEY];
        return Boolean(running && Array.isArray(running.jobs) && running.jobs.length);
      } catch (_error) {
        return true;
      }
    }

    // The last private window closed: forget the private queue. Firefox has
    // ended its downloads by then; one that started in that moment ends here.
    function forgetPrivateQueue() {
      return storageOperation(true, async (context) => {
        const running = context.state ? queueTasksWithDownloadIds(context.state) : [];
        await Promise.all(running.filter((task) => !ENDED_STATUSES.includes(task.status)).map((task) =>
          Promise.resolve(browser.downloads.cancel(task.downloadId)).catch(() => undefined)));
        for (const timer of [context.retryTimer, context.ledgerTimer]) {
          if (timer !== null && timer !== undefined) clearTimeout(timer);
        }
        Object.assign(context, {
          state: null, dirty: false, completionNotices: [], retryWakeAt: 0, retryTimer: null, ledgerTimer: null,
          persistedFinishedJobs: null, persistedRunning: null, changesStored: false,
          dashboardJobs: new Map(), dashboardSignature: "", dashboardRevision: ""
        });
        await context.area.remove([QUEUE_STORAGE_KEY, QUEUE_CHANGES_KEY, QUEUE_HISTORY_KEY]);
        if (browser.alarms && typeof browser.alarms.clear === "function") {
          await Promise.resolve(browser.alarms.clear(queueRetryAlarmName(true))).catch(() => undefined);
        }
      });
    }

    function resumeStoredQueues() {
      return Promise.all([false, true].map(async (incognito) => {
        if (!await storedQueueHasWork(incognito)) {
          return;
        }
        await queueOperation(incognito, async (context) => {
          await pumpQueueLocked(context);
        });
      }).map((run) => run.catch((error) => {
        console.error("AnyDownload could not resume its saved queue.", error);
      }))).then(() => undefined);
    }

    return {
      discardPartialFile, discardWaitingPartialFiles, enqueueDownloadBatch, forgetPrivateQueue, handleQueuedDownloadChange, persistQueueLocked, pumpQueueLocked, queueOperation,
      queueTaskIds, reconcileQueueLocked, recordCompletedLedgerTasksLocked, resumeStoredQueues,
      storageOperation, wakeQueueRetries
    };
  }

  const api = Object.freeze({ create });
  root.AnyDownloadBackgroundQueue = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
