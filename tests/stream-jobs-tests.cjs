"use strict";

const assert = require("assert").strict;
const StreamJobs = require("../extension/shared/stream-jobs.js");

const T0 = 1800000000000;

function job(overrides) {
  return {
    id: "11111111-2222-3333-4444-555555555555-1",
    incognito: false,
    state: "downloading",
    title: "A video",
    filename: "",
    quality: "1080p · 6.1 Mbit/s",
    source: "https://site.example/watch?v=1",
    folder: "Website media/site.example",
    error: "",
    bytes: 1000,
    partsDone: 3,
    partsTotal: 24,
    seconds: 12,
    durationSeconds: 96,
    createdAt: T0,
    updatedAt: T0 + 1000,
    finishedAt: 0,
    tabId: 41,
    downloadId: null,
    ...overrides
  };
}

// --- Validation ------------------------------------------------------------------

{
  const clean = StreamJobs.normalizeJob(job());
  assert.equal(clean.state, "downloading");
  assert.equal(clean.tabId, 41);
  assert.equal(clean.finishedAt, 0);
  assert.equal(clean.error, "");

  const hostile = StreamJobs.normalizeJob(job({
    title: "A ‮title\u0000 ".padEnd(900, "x"),
    source: "javascript:alert(1)",
    bytes: -5,
    partsDone: "many",
    partsTotal: 2.9,
    tabId: -3,
    downloadId: 9,
    error: "ignored while running",
    extra: "dropped"
  }));
  assert.equal(hostile.title.length <= 300, true);
  assert.equal(/[\u0000‮]/.test(hostile.title), false);
  assert.equal(hostile.source, "");
  assert.equal(hostile.bytes, 0);
  assert.equal(hostile.partsDone, 0);
  assert.equal(hostile.partsTotal, 2);
  assert.equal(hostile.tabId, null);
  assert.equal(hostile.downloadId, null, "Only a finished job names its download");
  assert.equal(hostile.error, "");
  assert.equal("extra" in hostile, false);

  const done = StreamJobs.normalizeJob(job({ state: "complete", downloadId: 9, finishedAt: T0 + 5000, error: "This file has no sound.", waiting: true }));
  assert.equal(done.downloadId, 9);
  assert.equal(done.tabId, null, "A finished job has no tab to open");
  assert.equal(done.error, "This file has no sound.", "A saved video keeps what its file lacks");
  assert.equal(done.waiting, false);
  assert.equal(clean.waiting, false);
  assert.equal(StreamJobs.normalizeJob(job({ waiting: true })).waiting, true, "A running job may be waiting for the network");
  assert.equal(StreamJobs.normalizeJob(job({ waiting: "yes" })).waiting, false);
  assert.equal(StreamJobs.normalizeJob(job({ state: "failed", error: "The network failed." })).error, "The network failed.");
  assert.equal(StreamJobs.normalizeJob(job({ state: "cancelled" })).finishedAt, T0 + 1000, "A final state always has an end time");

  for (const invalid of [
    null, "job", [], job({ id: "short" }), job({ id: "has spaces in the id" }), job({ state: "exploded" }),
    job({ incognito: "no" })
  ]) {
    assert.equal(StreamJobs.normalizeJob(invalid), null);
  }
  assert.equal(StreamJobs.isActive(job()), true);
  assert.equal(StreamJobs.isActive(job({ state: "saving" })), true);
  assert.equal(StreamJobs.isActive(job({ state: "complete" })), false);
  assert.equal(StreamJobs.isActive(null), false);
}

// --- The store -------------------------------------------------------------------

function fakeBrowser() {
  const areas = { session: new Map(), local: new Map() };
  const area = (name) => ({
    async get(key) {
      return areas[name].has(key) ? { [key]: JSON.parse(areas[name].get(key)) } : {};
    },
    async set(values) {
      for (const [key, value] of Object.entries(values)) {
        areas[name].set(key, JSON.stringify(value));
      }
    },
    async remove(key) {
      areas[name].delete(key);
    }
  });
  return { areas, storage: { session: area("session"), local: area("local") } };
}

async function exerciseStore() {
  const browser = fakeBrowser();
  const store = StreamJobs.createStore(browser);
  const send = (message) => store.handleMessage({ type: StreamJobs.MESSAGE, ...message });

  assert.equal(store.handleMessage({ type: "SOMETHING_ELSE" }), undefined);
  assert.equal(store.handleMessage(null), undefined);
  assert.deepEqual(await send({ action: "update", job: { id: "bad" } }), { ok: false, error: "The streaming job report is invalid." });
  assert.deepEqual(await send({ action: "dance" }), { ok: false, error: "Unknown streaming job action." });
  assert.deepEqual(await send({ action: "interrupt", id: "x" }), { ok: false, error: "The streaming job identifier is invalid." });

  // A running job lives in session storage only.
  assert.deepEqual(await send({ action: "update", job: job() }), { ok: true });
  assert.equal(browser.areas.local.has(StreamJobs.HISTORY_KEY), false);
  let listed = await send({ action: "list", incognito: false });
  assert.equal(listed.jobs.length, 1);
  assert.equal(listed.jobs[0].partsDone, 3);
  assert.deepEqual((await send({ action: "list", incognito: true })).jobs, [], "A private window does not see normal jobs");

  // Progress replaces the record and keeps the start time.
  await send({ action: "update", job: job({ partsDone: 9, createdAt: T0 + 999, updatedAt: T0 + 2000 }) });
  listed = await send({ action: "list", incognito: false });
  assert.equal(listed.jobs.length, 1);
  assert.equal(listed.jobs[0].partsDone, 9);
  assert.equal(listed.jobs[0].createdAt, T0);

  // Finished: moved to local storage, so it survives a restart.
  await send({ action: "update", job: job({ state: "complete", filename: "A video 1080p.mp4", downloadId: 12, finishedAt: T0 + 9000, updatedAt: T0 + 9000 }) });
  assert.deepEqual(JSON.parse(browser.areas.session.get(StreamJobs.SESSION_KEY)), []);
  assert.equal(JSON.parse(browser.areas.local.get(StreamJobs.HISTORY_KEY)).length, 1);
  listed = await send({ action: "list", incognito: false });
  assert.equal(listed.jobs[0].state, "complete");
  assert.equal(listed.jobs[0].downloadId, 12);

  await send({ action: "update", job: job({ partsDone: 20, updatedAt: T0 + 9500 }) });
  assert.deepEqual(JSON.parse(browser.areas.session.get(StreamJobs.SESSION_KEY)), [], "A late progress report does not reopen a finished job");

  // The same holds for a private job, which stays in session storage.
  const privateId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee-1";
  await send({ action: "update", job: job({ id: privateId, incognito: true }) });
  await send({ action: "update", job: job({ id: privateId, incognito: true, state: "cancelled", error: "Cancelled.", updatedAt: T0 + 3000 }) });
  await send({ action: "update", job: job({ id: privateId, incognito: true, updatedAt: T0 + 4000 }) });
  const privateList = await send({ action: "list", incognito: true });
  assert.equal(privateList.jobs.length, 1);
  assert.equal(privateList.jobs[0].state, "cancelled");
  assert.equal(JSON.parse(browser.areas.local.get(StreamJobs.HISTORY_KEY)).length, 1, "A private job is never written to disk");

  // A job whose page is gone can be ended, but not one that just reported.
  const lostId = "99999999-8888-7777-6666-555555555555-2";
  await send({ action: "update", job: job({ id: lostId, updatedAt: T0 }) });
  assert.deepEqual(await store.interrupt(lostId, T0 + 1000), { ok: true, changed: false });
  assert.deepEqual(await store.interrupt(lostId, T0 + StreamJobs.STALE_AFTER_MS + 1), { ok: true, changed: true });
  const ended = (await send({ action: "list", incognito: false })).jobs.find((candidate) => candidate.id === lostId);
  assert.equal(ended.state, "failed");
  assert.equal(ended.error, StreamJobs.CLOSED_TAB_ERROR);
  assert.deepEqual(await store.interrupt(lostId, T0 + 60000), { ok: true, changed: false }, "A finished job is left as it is");
  assert.deepEqual(await store.interrupt("00000000-0000-0000-0000-000000000000", T0), { ok: true, changed: false });

  // Clear history removes finished jobs of that browsing mode, never a running one.
  const runningId = "12121212-3434-5656-7878-909090909090-1";
  await send({ action: "update", job: job({ id: runningId }) });
  assert.deepEqual(await send({ action: "clear", incognito: false }), { ok: true });
  assert.deepEqual((await send({ action: "list", incognito: false })).jobs.map((candidate) => candidate.id), [runningId]);
  assert.equal((await send({ action: "list", incognito: true })).jobs.length, 1, "Private history is cleared by a private window");
  await send({ action: "clear", incognito: true });
  assert.deepEqual((await send({ action: "list", incognito: true })).jobs, []);
  // With the last private window even a running private job is forgotten.
  await send({ action: "update", job: job({ id: "56565656-3434-5656-7878-909090909090-1", incognito: true }) });
  await store.clear(true, true);
  assert.deepEqual(JSON.parse(browser.areas.session.get(StreamJobs.SESSION_KEY)).map((candidate) => candidate.id), [runningId]);

  // History is bounded.
  for (let index = 0; index < StreamJobs.MAX_HISTORY_JOBS + 5; index += 1) {
    await send({ action: "update", job: job({
      id: `history-job-${String(index).padStart(4, "0")}`, state: "complete", createdAt: T0 + index, updatedAt: T0 + index
    }) });
  }
  const history = JSON.parse(browser.areas.local.get(StreamJobs.HISTORY_KEY));
  assert.equal(history.length, StreamJobs.MAX_HISTORY_JOBS);
  assert.equal(history[0].id, `history-job-${String(StreamJobs.MAX_HISTORY_JOBS + 4).padStart(4, "0")}`, "The newest are kept");

  // Stored data is validated on the way out.
  browser.areas.local.set(StreamJobs.HISTORY_KEY, JSON.stringify([{ id: "nonsense" }, "text", job({ state: "complete" })]));
  browser.areas.session.set(StreamJobs.SESSION_KEY, JSON.stringify("corrupt"));
  assert.equal((await send({ action: "list", incognito: false })).jobs.length, 1);
}

// --- Liveness --------------------------------------------------------------------

async function exerciseLiveness() {
  const running = StreamJobs.normalizeJob(job());
  const held = new Set([StreamJobs.lockName(running.id)]);
  assert.deepEqual(StreamJobs.withLiveness(running, held, T0 + 60000), { job: running, orphaned: false });
  assert.equal(StreamJobs.withLiveness(running, new Set(), T0 + 2000).orphaned, false, "A job that just reported gets the benefit of the doubt");
  const lost = StreamJobs.withLiveness(running, new Set(), T0 + 60000);
  assert.equal(lost.orphaned, true);
  assert.equal(lost.job.state, "failed");
  assert.equal(lost.job.error, StreamJobs.CLOSED_TAB_ERROR);
  assert.equal(lost.job.tabId, null);
  assert.equal(StreamJobs.withLiveness(running, null, T0 + 60000).orphaned, false, "Without lock information nothing is assumed");
  const done = StreamJobs.normalizeJob(job({ state: "complete" }));
  assert.equal(StreamJobs.withLiveness(done, new Set(), T0 + 60000).orphaned, false);

  const navigator = { locks: { query: async () => ({ held: [
    { name: StreamJobs.lockName("a-job-identifier") }, { name: "anydownload-stream-file:stream-1.part" }, null
  ], pending: [] }) } };
  assert.deepEqual(Array.from(await StreamJobs.heldLocks(navigator)), [StreamJobs.lockName("a-job-identifier")]);
  assert.equal(await StreamJobs.heldLocks({}), null);
}

Promise.resolve()
  .then(exerciseStore)
  .then(exerciseLiveness)
  .then(() => {
    console.log("All streaming job record checks passed.");
    require("./support/finished.cjs")();
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
