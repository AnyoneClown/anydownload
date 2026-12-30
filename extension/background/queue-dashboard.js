(function attachBackgroundDashboard(root) {
  "use strict";

  // What the Downloads page and the media manager ask the queue: progress
  // snapshots with revisions, queue actions, and the download status of media.
  function create(deps) {
    const {
      currentDownloadSession, discardPartialFile, discardWaitingPartialFiles, ledgerIdentityForQueueTask,
      loadDownloadLedger, persistQueueLocked, pumpQueueLocked, queueOperation, queueTaskIds, randomToken, reconcileQueueLocked,
      recordCompletedLedgerTasksLocked
    } = deps;
    const Core = globalThis.ImageDownloaderCore;
    const DownloadLedger = globalThis.AnyDownloadLedger;
    const DownloadQueue = globalThis.ImageDownloaderDownloadQueue;
    // A status lookup may name a whole collection (Gallery.MAX_ITEMS).
    const MAX_STATUS_FINGERPRINTS = 5000;

    function queueProgressSnapshot(value) {
      return {
        total: Number(value && value.total) || 0,
        queued: Number(value && value.queued) || 0,
        starting: Number(value && value.starting) || 0,
        active: (Number(value && value.starting) || 0) + (Number(value && value.in_progress) || 0),
        paused: Number(value && value.paused) || 0,
        complete: Number(value && value.complete) || 0,
        failed: Number(value && value.interrupted) || 0,
        cancelled: Number(value && value.cancelled) || 0,
        // Part of "queued": files that wait for an automatic retry.
        retrying: Number(value && value.retrying) || 0,
        pending: (Number(value && value.queued) || 0) +
          (Number(value && value.starting) || 0) +
          (Number(value && value.in_progress) || 0) +
          (Number(value && value.paused) || 0)
      };
    }

    // Revisions let the Downloads page skip a snapshot it already shows. A
    // prefix of this background page's own keeps a revision from an earlier
    // run from matching.
    let dashboardRevisionPrefix = "";
    let dashboardRevisionCounter = 0;
    // The snapshot part of each job, kept with the job object it was made
    // from: queue states share unchanged jobs, so a poll rebuilds only the
    // jobs that changed.
    const dashboardJobParts = new WeakMap();

    function nextDashboardRevision() {
      if (!dashboardRevisionPrefix) {
        dashboardRevisionPrefix = randomToken().slice(0, 8);
      }
      dashboardRevisionCounter += 1;
      return `${dashboardRevisionPrefix}-${dashboardRevisionCounter}`;
    }

    function dashboardJobPart(state, job, session, now, previous) {
      // When a file may start again; 0 unless it waits for its retry.
      const retryAtFor = (task) => {
        const wait = task.retryAt ? DownloadQueue.retryDelayRemaining(task, now, state) : 0;
        return wait ? now + wait : 0;
      };
      // Which retries still wait, and until when, changes with the clock and
      // with a held host, not with the job.
      const waiting = job.tasks.map(retryAtFor).filter(Boolean).join();
      const cached = dashboardJobParts.get(job);
      if (cached && cached.session === session && cached.waiting === waiting) {
        return cached;
      }
      const value = {
        id: job.id,
        label: job.label,
        folder: job.folder,
        source: job.source,
        status: job.status,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
        finishedAt: job.finishedAt,
        historyOnly: false,
        counts: queueProgressSnapshot(DownloadQueue.progressSummary(state, job.id)),
        tasks: job.tasks.map((task) => ({
          id: task.id,
          filename: task.filename,
          status: task.status,
          downloadId: session && task.downloadSession === session ? task.downloadId : null,
          bytesReceived: task.bytesReceived,
          totalBytes: task.totalBytes,
          error: task.error,
          attempt: task.attempt,
          // Automatic retries used since the last manual start, and when
          // the next one is due (0 unless the file is waiting for it).
          autoRetries: Number(task.autoRetries) || 0,
          retryAt: retryAtFor(task)
        }))
      };
      // A job copied without a visible change keeps its revision; a running
      // job's updatedAt moves with every status check.
      const json = JSON.stringify({ ...value, updatedAt: 0 });
      const before = previous && previous.get(job.id);
      const part = { session, waiting, value, json, revision: before && before.json === json ? before.revision : nextDashboardRevision() };
      dashboardJobParts.set(job, part);
      return part;
    }

    // `session` names the current browser session: a download id from another
    // one names some other download now, so it is not offered for Show. With a
    // queue `context` the snapshot and each job carry a revision that changes
    // only with their content.
    function queueDashboardSnapshot(state, session, context) {
      const totals = queueProgressSnapshot(DownloadQueue.progressSummary(state));
      const stats = state.stats || {};
      const lifetime = stats.lifetime || {};
      const storedToday = stats.today || {};
      const currentDay = DownloadQueue.dayKey();
      const today = storedToday.date === currentDay ? storedToday : {};
      const now = Date.now();
      const previousParts = context ? context.dashboardJobs : null;
      const parts = new Map();
      const currentJobs = state.jobs
        .slice()
        .sort((left, right) => right.createdAt - left.createdAt)
        .map((job) => {
          const part = dashboardJobPart(state, job, session, now, previousParts);
          parts.set(job.id, part);
          return { ...part.value, revision: part.revision };
        });
      if (context) {
        context.dashboardJobs = parts;
      }
      const currentJobIds = new Set(currentJobs.map((job) => job.id));
      const historicalJobs = (Array.isArray(state.history) ? state.history : [])
        .filter((item) => !currentJobIds.has(item.jobId))
        .map((item) => ({
          id: item.jobId,
          label: item.label,
          folder: item.folder,
          source: "",
          status: item.status,
          createdAt: item.createdAt,
          updatedAt: item.finishedAt,
          finishedAt: item.finishedAt,
          historyOnly: true,
          counts: {
            total: item.total,
            queued: 0,
            starting: 0,
            active: 0,
            paused: 0,
            complete: item.completed,
            failed: item.interrupted,
            cancelled: item.cancelled,
            retrying: 0,
            pending: 0
          },
          tasks: []
        }));
      return {
        summary: totals,
        autoRetryLimit: DownloadQueue.AUTO_RETRY_LIMIT,
        stats: {
          lifetime: {
            enqueued: Number(lifetime.enqueued) || 0,
            completed: Number(lifetime.completed) || 0,
            failed: Number(lifetime.interrupted) || 0,
            cancelled: Number(lifetime.cancelled) || 0,
            bytes: Number(lifetime.bytesDownloaded) || 0
          },
          today: {
            date: currentDay,
            enqueued: Number(today.enqueued) || 0,
            completed: Number(today.completed) || 0,
            failed: Number(today.interrupted) || 0,
            cancelled: Number(today.cancelled) || 0,
            bytes: Number(today.bytesDownloaded) || 0
          }
        },
        jobs: currentJobs.concat(historicalJobs)
          .sort((left, right) => right.createdAt - left.createdAt)
      };
    }

    // The dashboard and its revision. A page that already shows `known` gets
    // only `unchanged: true`; a job whose revision is in `knownJobs` comes as
    // `{ id, revision, same: true }`, as the page has it already.
    function queueDashboardResponse(context, session, known, knownJobs) {
      const snapshot = queueDashboardSnapshot(context.state, session, context);
      const signature = JSON.stringify({
        ...snapshot,
        jobs: snapshot.jobs.map((job) => job.historyOnly ? job : job.revision)
      });
      if (signature !== context.dashboardSignature || !context.dashboardRevision) {
        context.dashboardSignature = signature;
        context.dashboardRevision = nextDashboardRevision();
      }
      const revision = context.dashboardRevision;
      if (known && known === revision) {
        return { ok: true, unchanged: true, revision };
      }
      if (knownJobs && knownJobs.size) {
        snapshot.jobs = snapshot.jobs.map((job) => !job.historyOnly && knownJobs.has(job.revision)
          ? { id: job.id, revision: job.revision, same: true }
          : job);
      }
      return { ok: true, revision, snapshot };
    }

    async function firefoxDownload(downloadId) {
      const found = await browser.downloads.search({ id: downloadId }).catch(() => null);
      return found && found[0] || null;
    }

    // resume() settles only when the file has finished, so the queue asks
    // whether the download runs again instead of waiting for it.
    async function resumeInFirefox(downloadId) {
      const resumed = Promise.resolve(browser.downloads.resume(downloadId));
      resumed.catch(() => undefined);
      const item = await firefoxDownload(downloadId);
      if (!item || !["in_progress", "complete"].includes(item.state)) {
        await resumed;
      }
    }

    // Firefox keeps nothing of a stopped file whose server cannot go on from
    // the middle; such a file starts anew when it is resumed.
    async function cannotGoOn(downloadId) {
      const item = await firefoxDownload(downloadId);
      if (!item || item.state !== "interrupted" || item.canResume !== false) {
        return false;
      }
      await discardPartialFile(item);
      return true;
    }

    async function downloadQueueAction(message) {
      const action = String(message.action || "");
      const targetType = String(message.targetType || "");
      const id = String(message.id || "");
      if (![
        "pause",
        "resume",
        "cancel",
        "retry",
        "clear_completed",
        "clear_history"
      ].includes(action)) {
        throw new Error("Unknown queue action.");
      }
      if (!["task", "job", "all"].includes(targetType)) {
        throw new Error("Unknown queue target.");
      }
      return queueOperation(Boolean(message.incognito), async (context) => {
        const controlErrors = [];
        if (action === "clear_completed") {
          // Completed files reach the ledger before their records go.
          await recordCompletedLedgerTasksLocked(context);
          context.state = DownloadQueue.clearCompleted(context.state).state;
        } else if (action === "clear_history") {
          // Removes finished batches and their summaries from this context's
          // queue record only. Settle what Firefox still owes first, and write
          // completed files to the ledger, so clearing never drops an "already
          // downloaded" mark. Active, queued, paused and retry-pending work,
          // the files on disk and the ledger itself are left alone.
          await reconcileQueueLocked(context, true);
          await recordCompletedLedgerTasksLocked(context);
          context.state = DownloadQueue.clearHistory(context.state, {
            finishedJobs: true,
            keepLedgerPending: true
          }).state;
        } else if (action === "retry") {
          if (targetType === "task") {
            context.state = DownloadQueue.retryTask(context.state, id, {
              includeCancelled: true
            }).state;
          } else {
            context.state = DownloadQueue.retryFailures(context.state, {
              jobId: targetType === "job" ? id : "",
              includeCancelled: false
            }).state;
          }
        } else {
          const taskIds = queueTaskIds(context.state, targetType, id);
          const tasksById = new Map();
          for (const job of context.state.jobs) {
            for (const task of job.tasks) {
              tasksById.set(task.id, { job, task });
            }
          }
          const updatedTaskIds = [];
          const startAnewIds = [];
          for (const taskId of taskIds) {
            const found = tasksById.get(taskId);
            if (!found) {
              continue;
            }
            const task = found.task;
            if (action === "pause" && ["queued", "starting", "in_progress"].includes(task.status)) {
              if (Number.isInteger(task.downloadId)) {
                if (typeof browser.downloads.pause !== "function") {
                  controlErrors.push({
                    taskId,
                    error: "Firefox cannot pause this download because the pause API is unavailable."
                  });
                  continue;
                }
                try {
                  await browser.downloads.pause(task.downloadId);
                  if (await cannotGoOn(task.downloadId)) {
                    startAnewIds.push(taskId);
                  }
                } catch (error) {
                  controlErrors.push({
                    taskId,
                    error: `Firefox could not pause this download. (${error && error.message ? error.message : error})`
                  });
                  continue;
                }
              }
              updatedTaskIds.push(taskId);
            } else if (action === "resume" && task.status === "paused") {
              if (Number.isInteger(task.downloadId)) {
                if (typeof browser.downloads.resume !== "function") {
                  controlErrors.push({
                    taskId,
                    error: "Firefox cannot resume this download because the resume API is unavailable."
                  });
                  continue;
                }
                try {
                  await resumeInFirefox(task.downloadId);
                } catch (error) {
                  if (await cannotGoOn(task.downloadId)) {
                    startAnewIds.push(taskId);
                  } else {
                    controlErrors.push({
                      taskId,
                      error: `Firefox could not resume this download. (${error && error.message ? error.message : error})`
                    });
                    continue;
                  }
                }
              }
              updatedTaskIds.push(taskId);
            } else if (action === "cancel" && ![
              "complete",
              "interrupted",
              "cancelled"
            ].includes(task.status)) {
              if (Number.isInteger(task.downloadId)) {
                if (typeof browser.downloads.cancel !== "function") {
                  controlErrors.push({
                    taskId,
                    error: "Firefox cannot cancel this download because the cancel API is unavailable."
                  });
                  continue;
                }
                try {
                  await browser.downloads.cancel(task.downloadId);
                } catch (error) {
                  controlErrors.push({
                    taskId,
                    error: `Firefox could not cancel this download. (${error && error.message ? error.message : error})`
                  });
                  continue;
                }
              }
              updatedTaskIds.push(taskId);
            }
          }
          context.state = DownloadQueue.releaseDownloads(context.state, startAnewIds);
          if (action === "pause") {
            context.state = DownloadQueue.setTasksPaused(
              context.state,
              updatedTaskIds,
              true
            ).state;
          } else if (action === "resume") {
            context.state = DownloadQueue.setTasksPaused(
              context.state,
              updatedTaskIds,
              false
            ).state;
          } else if (action === "cancel") {
            await discardWaitingPartialFiles(updatedTaskIds.map((taskId) => tasksById.get(taskId).task));
            context.state = DownloadQueue.cancelTasks(context.state, updatedTaskIds, {
              reason: "Cancelled by user"
            }).state;
          }
        }
        await pumpQueueLocked(context, true);
        const dashboard = queueDashboardResponse(context, await currentDownloadSession(), "");
        return {
          ok: controlErrors.length === 0,
          snapshot: dashboard.snapshot,
          revision: dashboard.revision,
          error: controlErrors[0] ? controlErrors[0].error : "",
          errors: controlErrors.slice(0, 10)
        };
      });
    }

    async function getDownloadDashboard(incognito, options) {
      const settings = Object.assign({ summaryOnly: false, revision: "", knownJobs: null }, options || {});
      return queueOperation(Boolean(incognito), async (context) => {
        if (settings.summaryOnly) {
          return {
            ok: true,
            snapshot: {
              summary: queueProgressSnapshot(DownloadQueue.progressSummary(context.state))
            }
          };
        }
        const reconciled = await reconcileQueueLocked(context, true);
        const ledgerChanged = await recordCompletedLedgerTasksLocked(context, { whenDue: true });
        await pumpQueueLocked(context, reconciled || ledgerChanged);
        return queueDashboardResponse(context, await currentDownloadSession(), settings.revision, settings.knownJobs);
      });
    }

    async function downloadedFingerprintSet(incognito, siteKeyValue, entries) {
      const downloaded = new Set();
      const siteKey = DownloadLedger.siteKeyForUrl(siteKeyValue);
      if (!siteKey) {
        return downloaded;
      }
      const ledger = await loadDownloadLedger(incognito);
      const wanted = new Set((Array.isArray(entries) ? entries : [])
        .map((entry) => DownloadLedger.normalizeFingerprint(
          typeof entry === "string" ? entry : entry && entry.fingerprint
        ))
        .filter(Boolean));
      for (const entry of ledger && ledger.entries || []) {
        if (entry.siteKey === siteKey && wanted.has(entry.fingerprint)) {
          downloaded.add(entry.fingerprint);
        }
      }
      if (wanted.size) {
        await queueOperation(Boolean(incognito), async (context) => {
          for (const job of context.state.jobs) {
            for (const task of job.tasks) {
              if (!["queued", "starting", "in_progress", "paused", "complete"].includes(task.status)) {
                continue;
              }
              const identity = ledgerIdentityForQueueTask(job, task);
              if (identity.siteKey === siteKey && wanted.has(identity.fingerprint)) {
                downloaded.add(identity.fingerprint);
              }
            }
          }
        });
      }
      return downloaded;
    }

    async function getMediaDownloadStatuses(message) {
      const siteKey = DownloadLedger.siteKeyForUrl(message && message.pageUrl);
      let items;
      if (Array.isArray(message && message.fingerprints)) {
        // A whole collection in one request: the manager computes each media's
        // fingerprint itself (DownloadLedger.mediaFingerprint).
        if (message.fingerprints.length > MAX_STATUS_FINGERPRINTS) {
          throw new Error(`At most ${MAX_STATUS_FINGERPRINTS} media statuses can be requested at once.`);
        }
        items = message.fingerprints.map((fingerprint) => ({
          fingerprint: DownloadLedger.normalizeFingerprint(typeof fingerprint === "string" ? fingerprint : "")
        }));
      } else {
        const rawItems = Array.isArray(message && message.items) ? message.items : [];
        if (rawItems.length > Core.MAX_BATCH_SIZE) {
          throw new Error(`At most ${Core.MAX_BATCH_SIZE} media statuses can be requested at once.`);
        }
        let payloadLength = 0;
        items = rawItems.map((item) => {
          const url = typeof (item && item.url) === "string" ? item.url : "";
          const identityKey = typeof (item && item.identityKey) === "string"
            ? item.identityKey.slice(0, 300)
            : "";
          payloadLength += url.length + identityKey.length;
          return {
            fingerprint: DownloadLedger.mediaFingerprint({ url, identityKey })
          };
        });
        if (payloadLength > Core.MAX_BATCH_TOTAL_URL_LENGTH) {
          throw new Error("The media status request is too large.");
        }
      }
      if (!siteKey) {
        return {
          ok: true,
          statuses: items.map((item) => ({
            fingerprint: item.fingerprint,
            status: "new",
            completedAt: 0,
            filename: ""
          }))
        };
      }

      return queueOperation(Boolean(message && message.incognito), async (context) => {
        const reconciled = await reconcileQueueLocked(context, true);
        const ledgerChanged = await recordCompletedLedgerTasksLocked(context, { whenDue: true });
        if (reconciled || ledgerChanged || context.dirty) {
          await persistQueueLocked(context);
        }
        const ledger = await loadDownloadLedger(context.incognito);
        const completedByFingerprint = new Map();
        for (const entry of ledger && ledger.entries || []) {
          if (entry.siteKey === siteKey && !completedByFingerprint.has(entry.fingerprint)) {
            completedByFingerprint.set(entry.fingerprint, entry);
          }
        }

        const queueByFingerprint = new Map();
        const statusPriority = {
          queued: 4,
          starting: 4,
          in_progress: 4,
          paused: 4,
          complete: 3,
          interrupted: 2,
          cancelled: 1
        };
        for (const job of context.state.jobs) {
          for (const task of job.tasks) {
            const identity = ledgerIdentityForQueueTask(job, task);
            if (identity.siteKey !== siteKey || !identity.fingerprint) {
              continue;
            }
            const current = queueByFingerprint.get(identity.fingerprint);
            const priority = statusPriority[task.status] || 0;
            const currentPriority = current ? statusPriority[current.status] || 0 : -1;
            if (
              !current ||
              priority > currentPriority ||
              (priority === currentPriority && Number(task.updatedAt) > Number(current.updatedAt))
            ) {
              queueByFingerprint.set(identity.fingerprint, task);
            }
          }
        }

        return {
          ok: true,
          statuses: items.map((item) => {
            const task = queueByFingerprint.get(item.fingerprint);
            const ledgerEntry = completedByFingerprint.get(item.fingerprint);
            if (task && ["queued", "starting", "in_progress", "paused"].includes(task.status)) {
              return {
                fingerprint: item.fingerprint,
                status: "queued",
                completedAt: 0,
                filename: task.filename || ""
              };
            }
            if (ledgerEntry || task && task.status === "complete") {
              return {
                fingerprint: item.fingerprint,
                status: "downloaded",
                completedAt: Number(ledgerEntry && ledgerEntry.completedAt || task && task.completedAt) || 0,
                filename: String(ledgerEntry && ledgerEntry.filename || task && task.filename || "")
              };
            }
            if (task && task.status === "interrupted") {
              return {
                fingerprint: item.fingerprint,
                status: "failed",
                completedAt: Number(task.completedAt) || 0,
                filename: task.filename || ""
              };
            }
            return {
              fingerprint: item.fingerprint,
              status: "new",
              completedAt: 0,
              filename: ""
            };
          })
        };
      });
    }

    return { downloadedFingerprintSet, downloadQueueAction, getDownloadDashboard, getMediaDownloadStatuses };
  }

  const api = Object.freeze({ create });
  root.AnyDownloadBackgroundDashboard = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
