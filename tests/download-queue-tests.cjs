"use strict";

const assert = require("assert").strict;
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const Queue = require("../extension/shared/download-queue.js");

const source = fs.readFileSync(
  path.resolve(__dirname, "../extension/shared/download-queue.js"),
  "utf8"
);
const browserContext = { URL };
vm.createContext(browserContext);
vm.runInContext(source, browserContext);
assert.equal(
  typeof browserContext.ImageDownloaderDownloadQueue.enqueueBatch,
  "function",
  "The browser build must expose ImageDownloaderDownloadQueue"
);
assert.doesNotMatch(source, /\bbrowser\s*\./, "The queue model must not call WebExtension APIs");

const BASE_TIME = Date.UTC(2026, 7, 7, 12, 0, 0);
const BASE_DAY = Queue.dayKey(BASE_TIME);
const PREVIOUS_DAY = Queue.dayKey(BASE_TIME - (24 * 60 * 60 * 1000));
const deterministicIds = (kind, index) => `${kind}-${index}`;

function enqueue(state, count, options) {
  return Queue.enqueueBatch(
    state,
    Array.from({ length: count }, (_value, index) => ({
      url: `https://images.example/photo-${index}.jpg#ignored-fragment`,
      filename: `photo-${index}.jpg`
    })),
    { now: BASE_TIME, idFactory: deterministicIds, folder: "Website images", ...options }
  );
}

function freezeState(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) {
      freezeState(item);
    }
  }
  return value;
}

assert.equal(Queue.SCHEMA_VERSION, 1);
assert.equal(Queue.MAX_BATCH_SIZE, 1500);
assert.equal(Queue.MAX_STORED_TASKS, 5000);
assert.ok(Object.isFrozen(Queue.TASK_STATUSES));
assert.deepEqual(Queue.TASK_STATUSES, [
  "queued",
  "starting",
  "in_progress",
  "paused",
  "complete",
  "interrupted",
  "cancelled"
]);

const localDayCheck = execFileSync(process.execPath, [
  "-e",
  [
    `const Queue = require(${JSON.stringify(path.resolve(__dirname, "../extension/shared/download-queue.js"))});`,
    "const localMidnight = new Date(2026, 7, 8, 0, 30, 0, 0);",
    "process.stdout.write(Queue.dayKey(localMidnight.getTime()));"
  ].join("\n")
], {
  encoding: "utf8",
  env: { ...process.env, TZ: "Pacific/Kiritimati" }
});
assert.equal(
  localDayCheck,
  "2026-08-08",
  "Daily counters must use the user's local calendar day instead of UTC"
);

const empty = Queue.emptyState(BASE_TIME);
assert.deepEqual(empty, {
  schemaVersion: 1,
  jobs: [],
  hosts: {},
  history: [],
  stats: {
    lifetime: {
      enqueued: 0,
      completed: 0,
      interrupted: 0,
      cancelled: 0,
      bytesDownloaded: 0
    },
    today: {
      date: BASE_DAY,
      enqueued: 0,
      completed: 0,
      interrupted: 0,
      cancelled: 0,
      bytesDownloaded: 0
    }
  }
});

const firstBatch = Queue.enqueueBatch(empty, [
  {
    url: "https://images.example/one.jpg#preview",
    filename: "one.jpg",
    siteKey: "https://gallery.example/page",
    mediaFingerprint: "0123456789abcdef",
    mediaType: "image"
  },
  { url: "javascript:alert(1)", filename: "bad.jpg" },
  { url: "data:image/png;base64,AA==", filename: "embedded.png" }
], {
  now: BASE_TIME,
  idFactory: deterministicIds,
  label: "A".repeat(300),
  folder: "F".repeat(300),
  source: "S".repeat(1000),
  saveAs: true
});
assert.equal(firstBatch.accepted, 2);
assert.deepEqual(firstBatch.acceptedIndexes, [0, 2]);
assert.equal(firstBatch.rejected.length, 1);
assert.equal(firstBatch.rejected[0].index, 1);
assert.equal(empty.jobs.length, 0, "Transitions must not mutate the input state");
assert.equal(firstBatch.state.jobs[0].tasks[0].url, "https://images.example/one.jpg");
assert.equal(firstBatch.state.jobs[0].tasks[0].siteKey, "https://gallery.example");
assert.equal(firstBatch.state.jobs[0].tasks[0].mediaFingerprint, "0123456789abcdef");
assert.equal(firstBatch.state.jobs[0].tasks[0].ledgerRecorded, false);
assert.equal(firstBatch.state.jobs[0].label.length, 200);
assert.equal(firstBatch.state.jobs[0].folder.length, 240);
assert.equal(firstBatch.state.jobs[0].source.length, 500);
assert.equal(firstBatch.state.jobs[0].saveAs, true);
assert.equal(firstBatch.state.stats.lifetime.enqueued, 2);
assert.equal(firstBatch.state.stats.today.enqueued, 2);

const longDuplicateIds = enqueue(Queue.emptyState(BASE_TIME), 3, {
  idFactory: () => "x".repeat(128)
}).state;
const uniqueLongIds = [longDuplicateIds.jobs[0].id, ...longDuplicateIds.jobs[0].tasks.map(task => task.id)];
assert.equal(new Set(uniqueLongIds).size, 4, "A maximum-length duplicate ID must retain its uniqueness suffix");
assert.ok(uniqueLongIds.every(id => id.length <= 128));

const embeddedVideoBatch = Queue.enqueueBatch(Queue.emptyState(BASE_TIME), [
  { url: "data:video/mp4;base64,AQID", filename: "embedded-video.mp4" },
  { url: "data:application/mp4;base64,AQID", filename: "not-media.mp4" }
], {
  now: BASE_TIME,
  idFactory: deterministicIds,
  folder: "Website media"
});
assert.equal(embeddedVideoBatch.accepted, 1);
assert.equal(embeddedVideoBatch.rejected.length, 1);
assert.equal(
  embeddedVideoBatch.state.jobs[0].tasks[0].url,
  "data:video/mp4;base64,AQID"
);
assert.equal(embeddedVideoBatch.state.jobs[0].tasks[0].filename, "embedded-video.mp4");

const invalidBatch = Queue.enqueueBatch(firstBatch.state, "not-an-array", { now: BASE_TIME });
assert.equal(invalidBatch.accepted, 0);
assert.match(invalidBatch.rejected[0].error, /array/i);
assert.equal(invalidBatch.state.jobs.length, 1);

let working = enqueue(Queue.emptyState(BASE_TIME), 3).state;
const originalWorking = working;
let claim = Queue.claimNextTasks(working, { concurrency: 2, now: BASE_TIME + 1 });
working = claim.state;
assert.deepEqual(claim.tasks.map((task) => task.filename), ["photo-0.jpg", "photo-1.jpg"]);
assert.deepEqual(claim.tasks.map((task) => task.saveAs), [false, false]);
assert.deepEqual(working.jobs[0].tasks.map((task) => task.status), [
  "starting",
  "starting",
  "queued"
]);
assert.deepEqual(originalWorking.jobs[0].tasks.map((task) => task.status), [
  "queued",
  "queued",
  "queued"
]);
assert.equal(Queue.claimNextTasks(working, { concurrency: 2, now: BASE_TIME + 2 }).tasks.length, 0);

working = Queue.bindDownload(working, claim.tasks[0].id, 101, { now: BASE_TIME + 3 });
working = Queue.bindDownload(working, claim.tasks[1].id, 102, { now: BASE_TIME + 3 });
assert.equal(working.jobs[0].status, "in_progress");
working = Queue.applyDownloadChange(working, 101, {
  bytesReceived: { current: 40 },
  totalBytes: { current: 100 },
  paused: { current: false }
}, { now: BASE_TIME + 4 });
assert.equal(working.jobs[0].tasks[0].bytesReceived, 40);
assert.equal(working.jobs[0].tasks[0].totalBytes, 100);

working = Queue.setTaskPaused(working, claim.tasks[1].id, true, { now: BASE_TIME + 5 });
assert.equal(working.jobs[0].tasks[1].status, "paused");
working = Queue.applyDownloadChange(working, 102, {
  bytesReceived: { current: 10 }
}, { now: BASE_TIME + 5 });
assert.equal(
  working.jobs[0].tasks[1].status,
  "paused",
  "An unrelated partial delta must not silently unpause a download"
);
working = Queue.setTaskPaused(working, claim.tasks[1].id, false, { now: BASE_TIME + 6 });
assert.equal(working.jobs[0].tasks[1].status, "in_progress");

working = Queue.applyDownloadSnapshot(working, {
  id: 101,
  state: "complete",
  bytesReceived: 100,
  totalBytes: 100
}, { now: BASE_TIME + 7 });
assert.equal(working.state, undefined, "A state transition returns the state directly");
assert.equal(working.jobs[0].tasks[0].status, "complete");
assert.equal(working.stats.lifetime.completed, 1);
assert.equal(working.stats.lifetime.bytesDownloaded, 100);

working = Queue.applyDownloadSnapshot(working, {
  id: 101,
  state: "complete",
  bytesReceived: 100,
  totalBytes: 100
}, { now: BASE_TIME + 8 });
assert.equal(working.stats.lifetime.completed, 1, "Replayed completion must be counted once");
assert.equal(working.stats.lifetime.bytesDownloaded, 100, "Replayed bytes must be counted once");

let delayedMetadata = enqueue(Queue.emptyState(BASE_TIME), 1).state;
const delayedClaim = Queue.claimNextTasks(delayedMetadata, {
  concurrency: 1,
  now: BASE_TIME + 1
});
delayedMetadata = Queue.bindDownload(
  delayedClaim.state,
  delayedClaim.tasks[0].id,
  150,
  { now: BASE_TIME + 2 }
);
delayedMetadata = Queue.applyDownloadChange(delayedMetadata, 150, {
  state: { current: "complete" }
}, { now: BASE_TIME + 3 });
assert.equal(delayedMetadata.jobs[0].tasks[0].status, "complete");
assert.equal(delayedMetadata.jobs[0].tasks[0].needsReconciliation, true);
assert.equal(delayedMetadata.stats.lifetime.completed, 1);
assert.equal(delayedMetadata.stats.lifetime.bytesDownloaded, 0);
assert.equal(delayedMetadata.history[0].bytesDownloaded, 0);
assert.equal(
  Queue.clearCompleted(delayedMetadata, { now: BASE_TIME + 4 }).removed,
  0,
  "A completed row awaiting metadata reconciliation must not be discarded"
);
delayedMetadata = Queue.hydrate(delayedMetadata, { now: BASE_TIME + 4 });
assert.equal(
  delayedMetadata.jobs[0].tasks[0].needsReconciliation,
  true,
  "The reconciliation marker must survive a background restart"
);
delayedMetadata = Queue.applyDownloadSnapshot(delayedMetadata, {
  id: 150,
  state: "in_progress",
  bytesReceived: 2048,
  totalBytes: 4096
}, { now: BASE_TIME + 4 });
assert.equal(
  delayedMetadata.jobs[0].tasks[0].needsReconciliation,
  true,
  "A stale nonterminal snapshot must not override a terminal event"
);
assert.equal(delayedMetadata.jobs[0].tasks[0].bytesReceived, 0);
delayedMetadata = Queue.applyDownloadSnapshot(delayedMetadata, {
  id: 150,
  state: "complete",
  bytesReceived: 4096,
  totalBytes: 4096,
  filename: "final-photo.jpg"
}, { now: BASE_TIME + 5 });
assert.equal(delayedMetadata.jobs[0].tasks[0].needsReconciliation, false);
assert.equal(delayedMetadata.jobs[0].tasks[0].filename, "final-photo.jpg");
assert.equal(delayedMetadata.stats.lifetime.completed, 1);
assert.equal(delayedMetadata.stats.lifetime.bytesDownloaded, 4096);
assert.equal(delayedMetadata.stats.today.bytesDownloaded, 4096);
assert.equal(delayedMetadata.history[0].bytesDownloaded, 4096);
delayedMetadata = Queue.applyDownloadSnapshot(delayedMetadata, {
  id: 150,
  state: "complete",
  bytesReceived: 4096,
  totalBytes: 4096,
  filename: "final-photo.jpg"
}, { now: BASE_TIME + 6 });
assert.equal(delayedMetadata.stats.lifetime.completed, 1);
assert.equal(delayedMetadata.stats.lifetime.bytesDownloaded, 4096);

let nextDayMetadata = enqueue(Queue.emptyState(BASE_TIME), 1).state;
const nextDayClaim = Queue.claimNextTasks(nextDayMetadata, {
  concurrency: 1,
  now: BASE_TIME + 1
});
nextDayMetadata = Queue.bindDownload(
  nextDayClaim.state,
  nextDayClaim.tasks[0].id,
  151,
  { now: BASE_TIME + 2 }
);
nextDayMetadata = Queue.applyDownloadChange(nextDayMetadata, 151, {
  state: { current: "complete" },
  bytesReceived: { current: 1024 },
  totalBytes: { current: 1024 }
}, { now: BASE_TIME + 3 });
nextDayMetadata = Queue.applyDownloadSnapshot(nextDayMetadata, {
  id: 151,
  state: "complete",
  bytesReceived: 4096,
  totalBytes: 4096
}, { now: BASE_TIME + 24 * 60 * 60 * 1000 });
assert.equal(nextDayMetadata.stats.lifetime.completed, 1);
assert.equal(nextDayMetadata.stats.lifetime.bytesDownloaded, 4096);
assert.equal(nextDayMetadata.stats.today.completed, 0);
assert.equal(
  nextDayMetadata.stats.today.bytesDownloaded,
  0,
  "Late reconciliation must not attribute yesterday's bytes to today"
);

let fileSizeFallback = enqueue(Queue.emptyState(BASE_TIME), 1).state;
const fileSizeClaim = Queue.claimNextTasks(fileSizeFallback, {
  concurrency: 1,
  now: BASE_TIME + 1
});
fileSizeFallback = Queue.bindDownload(
  fileSizeClaim.state,
  fileSizeClaim.tasks[0].id,
  152,
  { now: BASE_TIME + 2 }
);
fileSizeFallback = Queue.applyDownloadSnapshot(fileSizeFallback, {
  id: 152,
  state: "complete",
  bytesReceived: 0,
  totalBytes: -1,
  fileSize: 1234
}, { now: BASE_TIME + 3 });
assert.equal(fileSizeFallback.jobs[0].tasks[0].totalBytes, 1234);
assert.equal(fileSizeFallback.jobs[0].tasks[0].bytesReceived, 1234);
assert.equal(fileSizeFallback.stats.lifetime.bytesDownloaded, 1234);

const completionCreatedAt = new Date(2026, 7, 7, 9, 0, 0, 0).getTime();
const nativeCompletionAt = new Date(2026, 7, 7, 10, 30, 0, 0).getTime();
const completionObservedAt = new Date(2026, 7, 8, 12, 0, 0, 0).getTime();
let missedCompletion = enqueue(Queue.emptyState(completionCreatedAt), 1, {
  now: completionCreatedAt
}).state;
const missedCompletionClaim = Queue.claimNextTasks(missedCompletion, {
  concurrency: 1,
  now: completionCreatedAt + 1
});
missedCompletion = Queue.bindDownload(
  missedCompletionClaim.state,
  missedCompletionClaim.tasks[0].id,
  153,
  { now: completionCreatedAt + 2 }
);
missedCompletion = Queue.applyDownloadSnapshot(missedCompletion, {
  id: 153,
  state: "complete",
  bytesReceived: 2048,
  totalBytes: 2048,
  endTime: new Date(nativeCompletionAt).toISOString()
}, { now: completionObservedAt });
assert.equal(missedCompletion.jobs[0].tasks[0].completedAt, nativeCompletionAt);
assert.equal(missedCompletion.jobs[0].finishedAt, nativeCompletionAt);
assert.equal(missedCompletion.history[0].finishedAt, nativeCompletionAt);
assert.equal(missedCompletion.stats.lifetime.completed, 1);
assert.equal(missedCompletion.stats.lifetime.bytesDownloaded, 2048);
assert.equal(
  missedCompletion.stats.today.completed,
  0,
  "A completion discovered later must not be attributed to the observation day"
);
assert.equal(missedCompletion.stats.today.bytesDownloaded, 0);

let correctedCompletion = enqueue(Queue.emptyState(completionCreatedAt), 1, {
  now: completionCreatedAt
}).state;
const correctedClaim = Queue.claimNextTasks(correctedCompletion, {
  concurrency: 1,
  now: completionCreatedAt + 1
});
correctedCompletion = Queue.bindDownload(
  correctedClaim.state,
  correctedClaim.tasks[0].id,
  154,
  { now: completionCreatedAt + 2 }
);
correctedCompletion = Queue.applyDownloadChange(correctedCompletion, 154, {
  state: { current: "complete" },
  bytesReceived: { current: 512 },
  totalBytes: { current: 512 }
}, { now: completionObservedAt });
assert.equal(correctedCompletion.stats.today.completed, 1);
correctedCompletion = Queue.applyDownloadSnapshot(correctedCompletion, {
  id: 154,
  state: "complete",
  bytesReceived: 1024,
  totalBytes: 1024,
  endTime: new Date(nativeCompletionAt).toISOString()
}, { now: completionObservedAt + 1 });
assert.equal(correctedCompletion.jobs[0].tasks[0].completedAt, nativeCompletionAt);
assert.equal(correctedCompletion.stats.lifetime.completed, 1);
assert.equal(correctedCompletion.stats.lifetime.bytesDownloaded, 1024);
assert.equal(
  correctedCompletion.stats.today.completed,
  0,
  "Late native endTime metadata must move a previously recorded outcome off today"
);
assert.equal(correctedCompletion.stats.today.bytesDownloaded, 0);

let boundedCompletion = enqueue(Queue.emptyState(completionCreatedAt), 1, {
  now: completionCreatedAt
}).state;
const boundedClaim = Queue.claimNextTasks(boundedCompletion, {
  concurrency: 1,
  now: completionCreatedAt + 1
});
boundedCompletion = Queue.bindDownload(
  boundedClaim.state,
  boundedClaim.tasks[0].id,
  155,
  { now: completionCreatedAt + 2 }
);
boundedCompletion = Queue.applyDownloadSnapshot(boundedCompletion, {
  id: 155,
  state: "interrupted",
  endTime: new Date(completionObservedAt + (24 * 60 * 60 * 1000)).toISOString()
}, { now: completionObservedAt });
assert.equal(
  boundedCompletion.jobs[0].tasks[0].completedAt,
  completionObservedAt,
  "A future native endTime must be bounded to the observation time"
);

working = Queue.applyDownloadChange(working, 102, {
  state: { current: "interrupted" },
  error: { current: "SERVER_FORBIDDEN" },
  bytesReceived: { current: 25 },
  totalBytes: { current: 200 }
}, { now: BASE_TIME + 9 });
assert.equal(working.jobs[0].tasks[1].status, "interrupted");
assert.equal(working.jobs[0].tasks[1].error, "SERVER_FORBIDDEN");
assert.equal(working.stats.lifetime.interrupted, 1);
assert.equal(working.history.length, 0, "A job with a queued task is not history yet");

claim = Queue.claimNextTasks(working, { concurrency: 2, now: BASE_TIME + 10 });
assert.equal(claim.tasks.length, 1);
working = Queue.bindDownload(claim.state, claim.tasks[0].id, 103, { now: BASE_TIME + 11 });
working = Queue.applyDownloadSnapshots(working, [{
  id: 103,
  state: "complete",
  bytesReceived: 300,
  totalBytes: 300
}], { now: BASE_TIME + 12 });
assert.equal(working.jobs[0].status, "interrupted");
assert.equal(working.history.length, 1);
assert.deepEqual({
  total: working.history[0].total,
  completed: working.history[0].completed,
  interrupted: working.history[0].interrupted,
  bytesDownloaded: working.history[0].bytesDownloaded
}, {
  total: 3,
  completed: 2,
  interrupted: 1,
  bytesDownloaded: 400
});

const summary = Queue.progressSummary(working, working.jobs[0].id, { now: BASE_TIME + 13 });
assert.equal(summary.total, 3);
assert.equal(summary.complete, 2);
assert.equal(summary.interrupted, 1);
assert.equal(summary.finished, 3);
assert.equal(summary.percent, 71);
assert.equal(Queue.progressSummary(working, "missing", { now: BASE_TIME }), null);
assert.equal(Queue.progressSummary(working, "", { now: BASE_TIME }).total, 3);

const retriedResult = Queue.retryFailures(working, {
  jobId: working.jobs[0].id,
  now: BASE_TIME + 14
});
working = retriedResult.state;
assert.equal(retriedResult.retried, 1);
const retriedTask = working.jobs[0].tasks[1];
assert.equal(retriedTask.status, "queued");
assert.equal(retriedTask.attempt, 2);
assert.equal(retriedTask.downloadId, null);
assert.equal(working.history.length, 0, "Retrying reopens the terminal job");
assert.equal(working.stats.lifetime.interrupted, 1, "Historical failed attempts remain statistics");
claim = Queue.claimNextTasks(working, { concurrency: 1, now: BASE_TIME + 15 });
working = Queue.bindDownload(claim.state, claim.tasks[0].id, 104, { now: BASE_TIME + 16 });
working = Queue.applyDownloadSnapshot(working, {
  id: 104,
  state: "complete",
  bytesReceived: 200,
  totalBytes: 200
}, { now: BASE_TIME + 17 });
assert.equal(working.stats.lifetime.completed, 3);
assert.equal(working.stats.lifetime.interrupted, 1);
assert.equal(working.stats.lifetime.bytesDownloaded, 600);
assert.equal(working.history.length, 1);
assert.equal(working.history[0].status, "complete");

let reconciled = enqueue(Queue.emptyState(BASE_TIME), 2).state;
const reconcileClaim = Queue.claimNextTasks(reconciled, { concurrency: 2, now: BASE_TIME + 1 });
reconciled = Queue.bindDownload(reconcileClaim.state, reconcileClaim.tasks[0].id, 201, {
  now: BASE_TIME + 2
});
reconciled = Queue.bindDownload(reconciled, reconcileClaim.tasks[1].id, 202, {
  now: BASE_TIME + 2
});
reconciled = Queue.applyDownloadSnapshots(reconciled, [{
  id: 201,
  state: "complete",
  bytesReceived: 50,
  totalBytes: 50
}], { now: BASE_TIME + 3, markMissing: true });
assert.deepEqual(reconciled.jobs[0].tasks.map((task) => task.status), ["complete", "interrupted"]);
assert.match(reconciled.jobs[0].tasks[1].error, /no longer exists/i);
assert.equal(reconciled.stats.lifetime.completed, 1);
assert.equal(reconciled.stats.lifetime.interrupted, 1);

const interleaved = Queue.hydrate({
  jobs: ["first", "second"].map((id, jobIndex) => ({
    id,
    tasks: [0, 1].map(index => ({
      id: `${id}-${index}`,
      url: `https://images.example/${id}-${index}.jpg`,
      status: "in_progress",
      downloadId: 100 + jobIndex * 2 + index
    }))
  }))
}, { now: BASE_TIME });
const interleavedSnapshots = [
  { id: 100, state: "in_progress", bytesReceived: 1 },
  { id: 102, state: "complete", bytesReceived: 10 },
  { id: 103, state: "interrupted" },
  { id: 101, state: "complete", bytesReceived: 20 },
  { id: 100, state: "complete", bytesReceived: 30 },
  { id: 102, state: "complete", bytesReceived: 40 }
];
const sequentialInterleaved = interleavedSnapshots.reduce((state, snapshot) => (
  Queue.applyDownloadSnapshot(state, snapshot, { now: BASE_TIME + 1 })
), interleaved);
const batchedInterleaved = Queue.applyDownloadSnapshots(freezeState(interleaved), interleavedSnapshots, {
  now: BASE_TIME + 1
});
assert.deepEqual(
  batchedInterleaved,
  sequentialInterleaved,
  "Batched snapshots must preserve counters, metadata and history completion order across interleaved jobs"
);
assert.deepEqual(batchedInterleaved.history.map(item => item.jobId), ["second", "first"]);

const ledgerTaskId = batchedInterleaved.jobs[0].tasks[0].id;
const recordedLedger = Queue.markLedgerRecorded(freezeState(batchedInterleaved), [ledgerTaskId], {
  now: BASE_TIME + 2
});
assert.equal(recordedLedger.jobs[0].tasks[0].ledgerRecorded, true);
assert.equal(batchedInterleaved.jobs[0].tasks[0].ledgerRecorded, false);
assert.equal(recordedLedger.jobs[0].tasks[1], batchedInterleaved.jobs[0].tasks[1]);
assert.equal(recordedLedger.jobs[1], batchedInterleaved.jobs[1]);
assert.deepEqual(recordedLedger.stats, batchedInterleaved.stats);
assert.deepEqual(recordedLedger.history, batchedInterleaved.history);
const interruptedLedger = Queue.markLedgerRecorded(batchedInterleaved, [batchedInterleaved.jobs[1].tasks[1].id], {
  now: BASE_TIME + 2
});
assert.equal(interruptedLedger.jobs[1].tasks[1].ledgerRecorded, false, "Only completed tasks belong in the ledger");

const immutableMixedQueue = freezeState(Queue.hydrate({ jobs: [{
  id: "mixed-job",
  tasks: Queue.TASK_STATUSES.map((status, index) => ({
    id: `mixed-${status}`,
    url: `https://images.example/mixed-${status}.jpg`,
    status,
    downloadId: index + 500
  }))
}] }, { now: BASE_TIME, recoverInFlight: false }));
const immutableMixedSnapshot = JSON.stringify(immutableMixedQueue);
const immutableOptions = { now: BASE_TIME + 1, includeCancelled: true };
const immutableTransitions = [
  () => Queue.enqueueBatch(immutableMixedQueue, ["https://images.example/new.jpg"], immutableOptions),
  () => Queue.claimNextTasks(immutableMixedQueue, { ...immutableOptions, concurrency: 16 }),
  () => Queue.bindDownload(immutableMixedQueue, "mixed-starting", 800, immutableOptions),
  () => Queue.applyDownloadSnapshot(immutableMixedQueue, { id: 502, state: "complete" }, immutableOptions),
  () => Queue.applyDownloadSnapshots(immutableMixedQueue, [{ id: 502, state: "complete" }], { ...immutableOptions, markMissing: true }),
  () => Queue.setTaskPaused(immutableMixedQueue, "mixed-in_progress", true, immutableOptions),
  () => Queue.setTasksPaused(immutableMixedQueue, ["mixed-in_progress", "mixed-queued"], true, immutableOptions),
  () => Queue.cancelTask(immutableMixedQueue, "mixed-in_progress", immutableOptions),
  () => Queue.cancelTasks(immutableMixedQueue, ["mixed-in_progress", "mixed-queued"], immutableOptions),
  () => Queue.interruptTask(immutableMixedQueue, "mixed-in_progress", "Failure", immutableOptions),
  () => Queue.interruptQueuedTasks(immutableMixedQueue, ["mixed-in_progress", "mixed-queued"], "Failure", immutableOptions),
  () => Queue.retryTask(immutableMixedQueue, "mixed-interrupted", immutableOptions),
  () => Queue.retryFailures(immutableMixedQueue, immutableOptions),
  () => Queue.markLedgerRecorded(immutableMixedQueue, ["mixed-complete"], immutableOptions),
  () => Queue.clearCompleted(immutableMixedQueue, immutableOptions),
  () => Queue.clearHistory(immutableMixedQueue, immutableOptions),
  () => Queue.clearHistory(immutableMixedQueue, { ...immutableOptions, finishedJobs: true }),
  () => Queue.applyDownloadSnapshot(
    immutableMixedQueue,
    { id: 502, state: "interrupted", error: "NETWORK_FAILED" },
    { ...immutableOptions, autoRetry: true }
  ),
  () => Queue.claimCompletionNotices(immutableMixedQueue, { ...immutableOptions, minimumTasks: 1 }),
  () => Queue.nextRetryAt(immutableMixedQueue, immutableOptions)
];
for (const transition of immutableTransitions) {
  assert.doesNotThrow(transition, "Queue transitions must accept deeply frozen prior states");
}
assert.equal(JSON.stringify(immutableMixedQueue), immutableMixedSnapshot);

let cancellation = enqueue(Queue.emptyState(BASE_TIME), 1).state;
const cancelledTaskId = cancellation.jobs[0].tasks[0].id;
cancellation = Queue.cancelTask(cancellation, cancelledTaskId, {
  now: BASE_TIME + 1,
  reason: "User cancelled"
});
assert.equal(cancellation.jobs[0].status, "cancelled");
assert.equal(cancellation.stats.lifetime.cancelled, 1);
assert.equal(Queue.retryFailures(cancellation, { now: BASE_TIME + 2 }).retried, 0);
const retryCancelled = Queue.retryFailures(cancellation, {
  now: BASE_TIME + 2,
  includeCancelled: true
});
assert.equal(retryCancelled.retried, 1);
assert.equal(retryCancelled.state.jobs[0].tasks[0].status, "queued");

let targeted = enqueue(Queue.emptyState(BASE_TIME), 3, { saveAs: true }).state;
let targetedClaim = Queue.claimNextTasks(targeted, {
  concurrency: 3,
  now: BASE_TIME + 1
});
targeted = Queue.bindDownload(targetedClaim.state, targetedClaim.tasks[0].id, 301, {
  now: BASE_TIME + 2
});
targeted = Queue.bindDownload(targeted, targetedClaim.tasks[1].id, 302, {
  now: BASE_TIME + 2
});
targeted = Queue.bindDownload(targeted, targetedClaim.tasks[2].id, 303, {
  now: BASE_TIME + 2
});
targeted = Queue.applyDownloadSnapshot(targeted, {
  id: 301,
  state: "interrupted",
  error: "NETWORK_FAILED"
}, { now: BASE_TIME + 3 });
targeted = Queue.applyDownloadSnapshot(targeted, {
  id: 302,
  state: "interrupted",
  error: "SERVER_FAILED"
}, { now: BASE_TIME + 3 });
targeted = Queue.cancelTask(targeted, targetedClaim.tasks[2].id, {
  now: BASE_TIME + 3
});
assert.equal(targeted.history.length, 1);
assert.equal(targeted.stats.lifetime.interrupted, 2);
assert.equal(targeted.stats.lifetime.cancelled, 1);

const targetedInput = targeted;
const targetedRetry = Queue.retryTask(targeted, targetedClaim.tasks[0].id, {
  now: BASE_TIME + 4
});
targeted = targetedRetry.state;
assert.equal(targetedRetry.retried, 1);
assert.equal(targetedInput.jobs[0].tasks[0].status, "interrupted", "Targeted retry must be pure");
assert.equal(targeted.jobs[0].tasks[0].status, "queued");
assert.equal(targeted.jobs[0].tasks[0].attempt, 2);
assert.equal(targeted.jobs[0].tasks[0].recordedAttempt, 1);
assert.equal(targeted.jobs[0].tasks[1].status, "interrupted", "Sibling failures must stay untouched");
assert.equal(targeted.jobs[0].tasks[2].status, "cancelled", "Sibling cancellations must stay untouched");
assert.equal(targeted.history.length, 0, "Retrying one task reopens its terminal job");
assert.equal(targeted.stats.lifetime.interrupted, 2, "Retrying does not erase prior outcomes");
assert.equal(targeted.stats.lifetime.cancelled, 1);

const cancelledNotIncluded = Queue.retryTask(targeted, targetedClaim.tasks[2].id, {
  now: BASE_TIME + 5
});
assert.equal(cancelledNotIncluded.retried, 0);
const cancelledIncluded = Queue.retryTask(targeted, targetedClaim.tasks[2].id, {
  now: BASE_TIME + 5,
  includeCancelled: true
});
assert.equal(cancelledIncluded.retried, 1);
assert.equal(cancelledIncluded.state.jobs[0].tasks[2].status, "queued");
assert.equal(cancelledIncluded.state.jobs[0].tasks[2].attempt, 2);
assert.equal(cancelledIncluded.state.stats.lifetime.cancelled, 1);

targetedClaim = Queue.claimNextTasks(targeted, {
  concurrency: 1,
  now: BASE_TIME + 6
});
targeted = Queue.bindDownload(targetedClaim.state, targetedClaim.tasks[0].id, 304, {
  now: BASE_TIME + 7
});
targeted = Queue.applyDownloadSnapshot(targeted, {
  id: 304,
  state: "complete",
  bytesReceived: 75,
  totalBytes: 75
}, { now: BASE_TIME + 8 });
targeted = Queue.applyDownloadSnapshot(targeted, {
  id: 304,
  state: "complete",
  bytesReceived: 75,
  totalBytes: 75
}, { now: BASE_TIME + 9 });
assert.equal(targeted.stats.lifetime.completed, 1);
assert.equal(targeted.stats.lifetime.interrupted, 2);
assert.equal(targeted.stats.lifetime.bytesDownloaded, 75);

const saturatedAttempt = Queue.hydrate({
  schemaVersion: Queue.SCHEMA_VERSION,
  jobs: [{
    id: "saturated-job",
    saveAs: true,
    tasks: [{
      id: "saturated-task",
      url: "https://images.example/saturated.jpg",
      status: "interrupted",
      attempt: 1000000,
      recordedAttempt: 1000000,
      createdAt: BASE_TIME,
      completedAt: BASE_TIME
    }]
  }]
}, { now: BASE_TIME });
assert.equal(saturatedAttempt.jobs[0].saveAs, true);
assert.equal(
  Queue.retryTask(saturatedAttempt, "saturated-task", { now: BASE_TIME + 1 }).retried,
  0,
  "A saturated attempt counter must not reuse its exact-once idempotency key"
);

let startFailure = enqueue(Queue.emptyState(BASE_TIME), 1).state;
const startFailureClaim = Queue.claimNextTasks(startFailure, {
  concurrency: 1,
  now: BASE_TIME + 1
});
startFailure = Queue.interruptTask(
  startFailureClaim.state,
  startFailureClaim.tasks[0].id,
  "downloads.download rejected",
  { now: BASE_TIME + 2 }
);
assert.equal(startFailure.jobs[0].tasks[0].status, "interrupted");
assert.equal(startFailure.stats.lifetime.interrupted, 1);
assert.match(startFailure.jobs[0].tasks[0].error, /rejected/);

// Many waiting files can end in one step; files already started are left alone.
{
  const claimed = Queue.claimNextTasks(enqueue(Queue.emptyState(BASE_TIME), 4).state, { concurrency: 1, now: BASE_TIME + 1 });
  const ids = claimed.state.jobs[0].tasks.map((task) => task.id);
  const ended = Queue.interruptQueuedTasks(claimed.state, ids.slice(0, 3), "Expired", { now: BASE_TIME + 2 });
  assert.deepEqual(ended.jobs[0].tasks.map((task) => task.status), ["starting", "interrupted", "interrupted", "queued"]);
  assert.equal(ended.jobs[0].tasks[1].error, "Expired");
  assert.equal(ended.stats.lifetime.interrupted, 2);
  assert.equal(claimed.state.jobs[0].tasks[1].status, "queued", "The given state is not changed");
}

const cleared = Queue.clearCompleted(working, { now: BASE_TIME + 18 });
assert.equal(cleared.removed, 3);
assert.equal(cleared.state.jobs.length, 0);
assert.equal(cleared.state.history.length, 1, "Clearing queue entries keeps bounded history");
const historyCleared = Queue.clearHistory(cleared.state, { now: BASE_TIME + 19 });
assert.equal(historyCleared.removed, 1);
assert.equal(historyCleared.state.history.length, 0);

const mixedClear = Queue.clearCompleted(reconciled, { now: BASE_TIME + 4 });
assert.equal(mixedClear.removed, 0, "Completed files stay attached to a retryable mixed-result job");
assert.equal(mixedClear.state.jobs[0].tasks.length, 2);

const restartState = Queue.hydrate({
  schemaVersion: 1,
  jobs: [{
    id: "restart-job",
    label: "Restart",
    saveAs: true,
    tasks: [{
      id: "unbound",
      url: "https://images.example/unbound.jpg",
      status: "starting",
      attempt: 1,
      createdAt: BASE_TIME
    }, {
      id: "bound",
      url: "https://images.example/bound.jpg",
      status: "in_progress",
      downloadId: 77,
      attempt: 1,
      createdAt: BASE_TIME
    }]
  }],
  stats: {
    lifetime: { enqueued: 20, completed: 10, bytesDownloaded: 1234 },
    today: { date: PREVIOUS_DAY, enqueued: 9, completed: 9, bytesDownloaded: 999 }
  }
}, { now: BASE_TIME });
assert.equal(restartState.jobs[0].tasks[0].status, "queued", "Unbound starts recover after restart");
assert.equal(restartState.jobs[0].tasks[1].status, "in_progress", "Bound downloads await search reconciliation");
assert.equal(restartState.jobs[0].saveAs, true, "saveAs survives queue hydration");
assert.equal(restartState.stats.lifetime.completed, 10);
assert.equal(restartState.stats.today.date, BASE_DAY);
assert.equal(restartState.stats.today.completed, 0, "Daily counters roll over safely");

const migrated = Queue.hydrate({
  jobs: [{
    id: "legacy-job",
    tasks: [{
      id: "legacy-task",
      url: "https://images.example/legacy.jpg",
      status: "complete",
      bytesReceived: 88,
      createdAt: BASE_TIME,
      completedAt: BASE_TIME
    }]
  }]
}, { now: BASE_TIME });
assert.equal(migrated.schemaVersion, Queue.SCHEMA_VERSION);
assert.equal(migrated.stats.lifetime.enqueued, 1);
assert.equal(migrated.stats.lifetime.completed, 1);
assert.equal(migrated.stats.lifetime.bytesDownloaded, 88);
assert.equal(migrated.jobs[0].tasks[0].recordedAttempt, 1);
const migratedReplay = Queue.applyDownloadSnapshot(
  { ...migrated, jobs: [{ ...migrated.jobs[0], tasks: [{ ...migrated.jobs[0].tasks[0], downloadId: 55 }] }] },
  { id: 55, state: "complete", bytesReceived: 88 },
  { now: BASE_TIME + 1 }
);
assert.equal(migratedReplay.stats.lifetime.completed, 1);

assert.deepEqual(
  Queue.hydrate({ schemaVersion: 999, jobs: [{ id: "future" }] }, { now: BASE_TIME }),
  Queue.emptyState(BASE_TIME),
  "Unknown future schemas reset instead of being misinterpreted"
);
for (const malformed of [null, undefined, 42, "state", [], { jobs: [null, 4, "bad"] }]) {
  assert.doesNotThrow(() => Queue.hydrate(malformed, { now: BASE_TIME }));
  assert.equal(Queue.hydrate(malformed, { now: BASE_TIME }).schemaVersion, 1);
}
const hostile = {};
Object.defineProperty(hostile, "jobs", {
  get() {
    throw new Error("hostile getter");
  }
});
assert.doesNotThrow(() => Queue.hydrate(hostile, { now: BASE_TIME }));

const sixHundred = enqueue(Queue.emptyState(BASE_TIME), 600);
assert.equal(sixHundred.accepted, 600, "Large galleries above 500 items remain supported");
assert.equal(sixHundred.state.jobs[0].tasks.length, 600);
const overLimit = enqueue(Queue.emptyState(BASE_TIME), 1600);
assert.equal(overLimit.accepted, Queue.MAX_BATCH_SIZE);
assert.equal(overLimit.state.jobs[0].tasks.length, Queue.MAX_BATCH_SIZE);
assert.equal(overLimit.rejected[overLimit.rejected.length - 1].count, 100);
for (let offset = Queue.MAX_BATCH_SIZE; offset < Queue.MAX_STORED_TASKS; offset += Queue.MAX_BATCH_SIZE) {
  const count = Math.min(Queue.MAX_BATCH_SIZE, Queue.MAX_STORED_TASKS - offset);
  const result = enqueue(overLimit.state, count, { idFactory: (kind, index) => `${kind}-capacity-${offset}-${index}` });
  assert.equal(result.accepted, count, "Multiple bounded batches may fill the larger durable queue");
  overLimit.state = result.state;
}
assert.equal(Queue.hydrate(overLimit.state).jobs.reduce((count, job) => count + job.tasks.length, 0), Queue.MAX_STORED_TASKS);
const noCapacity = enqueue(overLimit.state, 1);
assert.equal(noCapacity.accepted, 0);
assert.match(noCapacity.rejected[0].error, /capacity/i);

const measuredQueue = Queue.hydrate(overLimit.state, { now: BASE_TIME });
let taskCopies = 0;
for (const job of measuredQueue.jobs) {
  for (const task of job.tasks) {
    const url = task.url;
    Object.defineProperty(task, "url", { enumerable: true, get() { taskCopies += 1; return url; } });
  }
}
freezeState(measuredQueue);
taskCopies = 0;
const measuredClaim = Queue.claimNextTasks(measuredQueue, { concurrency: 16, now: BASE_TIME + 1 });
assert.equal(taskCopies, 16, "Claiming work from a 5,000-item queue must copy only the 16 selected task objects");
assert.equal(measuredClaim.state.jobs[0].tasks[16], measuredQueue.jobs[0].tasks[16]);
assert.ok(measuredQueue.jobs[0].tasks.every(task => task.status === "queued"));
const lastMeasuredJob = measuredQueue.jobs[measuredQueue.jobs.length - 1];
const lastMeasuredTask = lastMeasuredJob.tasks[lastMeasuredJob.tasks.length - 1];
taskCopies = 0;
const measuredBound = Queue.bindDownload(measuredQueue, lastMeasuredTask.id, 9001, { now: BASE_TIME + 1 });
assert.equal(taskCopies, 1, "Binding a download must copy only the matching task object");
assert.equal(measuredBound.jobs[0], measuredQueue.jobs[0], "Unchanged jobs remain shared and read-only");
const changedMeasuredTask = measuredBound.jobs[measuredBound.jobs.length - 1].tasks.at(-1);
const measuredUrl = changedMeasuredTask.url;
Object.defineProperty(changedMeasuredTask, "url", {
  enumerable: true,
  get() { taskCopies += 1; return measuredUrl; }
});
freezeState(measuredBound);
taskCopies = 0;
const measuredProgress = Queue.applyDownloadChange(measuredBound, 9001, {
  bytesReceived: { current: 5 }, totalBytes: { current: 10 }
}, { now: BASE_TIME + 2 });
assert.equal(taskCopies, 1, "A native progress event must copy only the matching task object");
assert.equal(measuredProgress.jobs[0], measuredBound.jobs[0]);
assert.equal(changedMeasuredTask.bytesReceived, 0, "Progress updates must preserve earlier immutable states");

const traversalContext = { URL };
vm.createContext(traversalContext);
vm.runInContext(source, traversalContext);
vm.runInContext(`
  globalThis.taskVisits = 0;
  for (const name of ["map", "some", "filter", "find", "findIndex", "reduce"]) {
    const original = Array.prototype[name];
    Array.prototype[name] = function(callback, ...args) {
      return original.call(this, function(...values) {
        const value = name === "reduce" ? values[1] : values[0];
        if (value && typeof value.url === "string" && value.jobId) taskVisits += 1;
        return callback.apply(this, values);
      }, ...args);
    };
  }
  const iterator = Array.prototype[Symbol.iterator];
  Array.prototype[Symbol.iterator] = function* () {
    const entries = iterator.call(this);
    for (let entry = entries.next(); !entry.done; entry = entries.next()) {
      const value = entry.value;
      if (value && typeof value.url === "string" && value.jobId) taskVisits += 1;
      yield value;
    }
  };
  const Queue = ImageDownloaderDownloadQueue;
  const taskCount = 1500;
  const queue = Queue.hydrate({ jobs: [{ id: "linear-job", tasks: Array.from({ length: taskCount }, (_, id) => ({
    id: "linear-task-" + id, url: "https://images.example/" + id, status: "in_progress", downloadId: id
  })) }] }, { now: 1000 });
  const snapshots = Array.from({ length: taskCount }, (_, id) => ({ id, state: "complete", bytesReceived: 10 }));
  taskVisits = 0;
  globalThis.completedQueue = Queue.applyDownloadSnapshots(queue, snapshots, { now: 2000 });
`, traversalContext);
assert.equal(traversalContext.completedQueue.stats.lifetime.completed, 1500);
assert.ok(
  traversalContext.taskVisits <= 1500 * 8,
  `Reconciling 1,500 downloads must use linear task traversals; observed ${traversalContext.taskVisits}`
);

const allTaskIds = overLimit.state.jobs.flatMap(job => job.tasks.map((task) => task.id));
const bulkPaused = Queue.setTasksPaused(overLimit.state, allTaskIds, true, {
  now: BASE_TIME + 1
});
assert.equal(bulkPaused.updated, Queue.MAX_STORED_TASKS);
assert.ok(bulkPaused.state.jobs[0].tasks.every((task) => task.status === "paused"));
assert.ok(overLimit.state.jobs[0].tasks.every((task) => task.status === "queued"));
assert.ok(
  Queue.hydrate(bulkPaused.state, { now: BASE_TIME + 1 }).jobs[0].tasks
    .every((task) => task.status === "paused"),
  "Queued tasks paused by the user must remain paused after a background restart"
);
const bulkCancelled = Queue.cancelTasks(bulkPaused.state, allTaskIds, {
  now: BASE_TIME + 2,
  reason: "Bulk cancellation"
});
assert.equal(bulkCancelled.cancelled, Queue.MAX_STORED_TASKS);
assert.equal(bulkCancelled.state.stats.lifetime.cancelled, Queue.MAX_STORED_TASKS);
assert.ok(bulkCancelled.state.jobs[0].tasks.every((task) => task.error === "Bulk cancellation"));

let jobLimited = Queue.emptyState(BASE_TIME);
for (let index = 0; index < Queue.MAX_STORED_JOBS; index += 1) {
  jobLimited = Queue.enqueueBatch(jobLimited, [{
    url: `https://images.example/job-limit-${index}.jpg`
  }], {
    now: BASE_TIME + index,
    idFactory: (kind) => `${kind}-limit-${index}`
  }).state;
}
const extraJob = Queue.enqueueBatch(jobLimited, [{
  url: "https://images.example/one-job-too-many.jpg"
}], { now: BASE_TIME + 101 });
assert.equal(extraJob.accepted, 0);
assert.match(extraJob.rejected[0].error, /capacity/i);
assert.equal(extraJob.state.jobs.length, Queue.MAX_STORED_JOBS);

const oversizedUrl = `data:image/png;base64,${"A".repeat(499900)}`;
const urlLimited = Queue.enqueueBatch(
  Queue.emptyState(BASE_TIME),
  Array.from({ length: 10 }, () => oversizedUrl),
  { now: BASE_TIME, idFactory: deterministicIds }
);
assert.ok(urlLimited.accepted > 0 && urlLimited.accepted < 10);
assert.ok(
  urlLimited.state.jobs[0].tasks.reduce((sum, task) => sum + task.url.length, 0) <= 2000000,
  "Persisted URL data must remain within the core batch limit"
);

let boundedHistory = Queue.emptyState(BASE_TIME);
for (let index = 0; index < Queue.MAX_HISTORY_ITEMS + 7; index += 1) {
  const added = Queue.enqueueBatch(boundedHistory, [{
    url: `https://images.example/history-${index}.jpg`
  }], {
    now: BASE_TIME + index * 10,
    idFactory: (kind) => `${kind}-history-${index}`,
    label: `History ${index}`
  });
  const started = Queue.claimNextTasks(added.state, {
    concurrency: 1,
    now: BASE_TIME + index * 10 + 1
  });
  boundedHistory = Queue.bindDownload(
    started.state,
    started.tasks[0].id,
    1000 + index,
    { now: BASE_TIME + index * 10 + 2 }
  );
  boundedHistory = Queue.applyDownloadSnapshot(boundedHistory, {
    id: 1000 + index,
    state: "complete",
    bytesReceived: index + 1,
    totalBytes: index + 1
  }, { now: BASE_TIME + index * 10 + 3 });
  boundedHistory = Queue.clearCompleted(boundedHistory, {
    now: BASE_TIME + index * 10 + 4
  }).state;
}
assert.equal(boundedHistory.history.length, Queue.MAX_HISTORY_ITEMS);
assert.equal(boundedHistory.history[0].label, "History 7");
assert.equal(boundedHistory.history[boundedHistory.history.length - 1].label, "History 106");
assert.equal(boundedHistory.stats.lifetime.completed, 107);
assert.equal(boundedHistory.stats.lifetime.enqueued, 107);

// Firefox pauses by cancelling with partial data: the download reports
// state "interrupted" with paused: true. That must stay a resumable pause.
{
  let paused = enqueue(Queue.emptyState(BASE_TIME), 1, { idFactory: (kind, i) => `${kind}-ffpause-${i}` }).state;
  const started = Queue.claimNextTasks(paused, { concurrency: 1, now: BASE_TIME + 1 });
  paused = Queue.bindDownload(started.state, started.tasks[0].id, 7001, { now: BASE_TIME + 2 });
  paused = Queue.applyDownloadChange(paused, 7001, {
    state: { previous: "in_progress", current: "interrupted" },
    paused: { previous: false, current: true },
    error: { current: "USER_CANCELED" }
  }, { now: BASE_TIME + 3 });
  assert.equal(paused.jobs[0].tasks[0].status, "paused");
  assert.equal(paused.jobs[0].tasks[0].error, "");
  assert.equal(paused.stats.lifetime.interrupted, 0, "A pause must not count as a failure");
  paused = Queue.applyDownloadSnapshot(paused, {
    id: 7001, state: "interrupted", paused: true, error: "USER_CANCELED"
  }, { now: BASE_TIME + 4 });
  assert.equal(paused.jobs[0].tasks[0].status, "paused");
  paused = Queue.applyDownloadChange(paused, 7001, {
    state: { previous: "interrupted", current: "in_progress" },
    paused: { previous: true, current: false }
  }, { now: BASE_TIME + 5 });
  assert.equal(paused.jobs[0].tasks[0].status, "in_progress");
  paused = Queue.applyDownloadSnapshot(paused, {
    id: 7001, state: "interrupted", paused: false, error: "NETWORK_FAILED"
  }, { now: BASE_TIME + 6 });
  // Firefox resumes even what the server cannot continue; that fails at once
  // and is no failure of the file, which starts anew.
  assert.equal(paused.jobs[0].tasks[0].status, "queued");
  assert.equal(paused.jobs[0].tasks[0].downloadId, null);
  assert.equal(paused.jobs[0].tasks[0].retryAt, 0);
  assert.equal(paused.stats.lifetime.interrupted, 0);
  const again = Queue.claimNextTasks(paused, { concurrency: 1, now: BASE_TIME + 7 });
  paused = Queue.bindDownload(again.state, again.tasks[0].id, 7002, { now: BASE_TIME + 7 });
  paused = Queue.applyDownloadSnapshot(paused, {
    id: 7002, state: "interrupted", paused: false, error: "NETWORK_FAILED"
  }, { now: BASE_TIME + 8 });
  assert.equal(paused.jobs[0].tasks[0].status, "interrupted", "The second time it is one");
  assert.equal(paused.stats.lifetime.interrupted, 1);
}

// Firefox download ids restart every browser session, so a new download can
// reuse the id still stored on a task from an earlier session.
{
  let reused = enqueue(Queue.emptyState(BASE_TIME), 1, { idFactory: (kind, i) => `${kind}-old-${i}` }).state;
  let claimed = Queue.claimNextTasks(reused, { concurrency: 1, now: BASE_TIME + 1 });
  reused = Queue.bindDownload(claimed.state, claimed.tasks[0].id, 5, { now: BASE_TIME + 2 });
  reused = Queue.applyDownloadSnapshot(reused, { id: 5, state: "complete", bytesReceived: 9, totalBytes: 9 }, { now: BASE_TIME + 3 });
  reused = Queue.hydrate(JSON.parse(JSON.stringify(reused)), { now: BASE_TIME + 4 });
  reused = enqueue(reused, 1, { idFactory: (kind, i) => `${kind}-new-${i}` }).state;
  claimed = Queue.claimNextTasks(reused, { concurrency: 1, now: BASE_TIME + 5 });
  assert.equal(claimed.tasks[0].id, "task-new-0");
  reused = Queue.bindDownload(claimed.state, "task-new-0", 5, { now: BASE_TIME + 6 });
  const oldTask = reused.jobs[0].tasks[0];
  assert.equal(oldTask.status, "complete");
  assert.equal(oldTask.downloadId, null, "The stale task must release the reused download id");
  assert.equal(oldTask.bytesReceived, 9);
  reused = Queue.applyDownloadSnapshot(reused, { id: 5, state: "complete", bytesReceived: 4, totalBytes: 4 }, { now: BASE_TIME + 7 });
  assert.equal(reused.jobs[1].tasks[0].status, "complete", "Events for a reused id must reach the new task");
  assert.equal(reused.jobs[1].tasks[0].bytesReceived, 4);
  assert.equal(reused.jobs[0].tasks[0].bytesReceived, 9);
}

// Automatic retry of transient interruptions: bounded, delayed, persisted on
// the task, and never applied to cancellations, file errors or server refusals.
{
  assert.equal(Queue.AUTO_RETRY_LIMIT, 2);
  assert.deepEqual(Array.from(Queue.AUTO_RETRY_DELAYS_MS), [5000, 30000]);
  assert.ok(Object.isFrozen(Queue.AUTO_RETRY_DELAYS_MS));
  for (const reason of [
    "NETWORK_FAILED", "NETWORK_TIMEOUT", "NETWORK_DISCONNECTED",
    "NETWORK_SERVER_DOWN", "SERVER_FAILED", "CRASH"
  ]) {
    assert.equal(Queue.isTransientError(reason), true, `${reason} is worth another attempt`);
  }
  for (const reason of [
    "USER_CANCELED", "USER_SHUTDOWN", "FILE_FAILED", "FILE_NO_SPACE", "FILE_ACCESS_DENIED",
    "FILE_TRANSIENT_ERROR", "SERVER_FORBIDDEN", "SERVER_UNAUTHORIZED", "SERVER_BAD_CONTENT",
    "SERVER_NO_RANGE", "SERVER_CERT_PROBLEM", "NETWORK_INVALID_REQUEST", "network_failed",
    " NETWORK_FAILED", "Download no longer exists in Firefox history.", "", null, undefined, 7,
    { toString() { return "NETWORK_FAILED"; } }
  ]) {
    assert.equal(Queue.isTransientError(reason), false, `${String(reason)} must not be retried automatically`);
  }

  const start = (count, tag) => {
    let state = enqueue(Queue.emptyState(BASE_TIME), count, {
      idFactory: (kind, index) => `${kind}-${tag}-${index}`
    }).state;
    const claimed = Queue.claimNextTasks(state, { concurrency: count, now: BASE_TIME + 1 });
    state = claimed.state;
    claimed.tasks.forEach((task, index) => {
      state = Queue.bindDownload(state, task.id, 9000 + index, { now: BASE_TIME + 2 });
    });
    return state;
  };
  const failure = (id, error) => ({ id, state: "interrupted", paused: false, error });

  // Without the option the model behaves exactly as before.
  const plain = Queue.applyDownloadSnapshot(start(1, "plain"), failure(9000, "NETWORK_FAILED"), {
    now: BASE_TIME + 10
  });
  assert.equal(plain.jobs[0].tasks[0].status, "interrupted");
  assert.equal(plain.jobs[0].tasks[0].autoRetries, 0);
  assert.equal(plain.jobs[0].tasks[0].retryAt, 0);
  assert.equal(plain.jobs[0].status, "interrupted");

  const running = freezeState(start(2, "auto"));
  let retried = Queue.applyDownloadSnapshot(running, failure(9000, "NETWORK_FAILED"), {
    now: BASE_TIME + 10,
    autoRetry: true
  });
  assert.equal(running.jobs[0].tasks[0].status, "in_progress", "The prior state must stay untouched");
  let waiting = retried.jobs[0].tasks[0];
  assert.equal(waiting.status, "queued", "A transient interruption re-queues the file");
  assert.equal(waiting.retryAt, BASE_TIME + 10 + 5000, "The first retry waits about five seconds");
  assert.equal(waiting.autoRetries, 1);
  assert.equal(waiting.attempt, 2, "An automatic retry uses the bounded attempt counter");
  assert.equal(waiting.recordedAttempt, 1);
  assert.equal(waiting.downloadId, null);
  assert.equal(waiting.needsReconciliation, false);
  assert.equal(waiting.completedAt, 0);
  assert.equal(waiting.error, "NETWORK_FAILED", "The reason stays visible while the file waits");
  assert.equal(retried.jobs[0].status, "in_progress", "A batch with a pending retry is not finished");
  assert.equal(retried.jobs[0].finishedAt, 0);
  assert.equal(retried.history.length, 0);
  assert.equal(retried.stats.lifetime.interrupted, 1, "The failed attempt still counts as an attempt");
  assert.equal(Queue.progressSummary(retried).interrupted, 0);
  assert.equal(Queue.progressSummary(retried).queued, 1);
  assert.equal(Queue.progressSummary(retried).retrying, 1);
  assert.equal(Queue.retryDelayRemaining(waiting, BASE_TIME + 10), 5000);
  assert.equal(Queue.retryDelayRemaining(waiting, BASE_TIME + 5010), 0);
  assert.equal(Queue.nextRetryAt(retried, { now: BASE_TIME + 11 }), BASE_TIME + 5010);
  assert.equal(Queue.nextRetryAt(retried, { now: BASE_TIME + 5010 }), 0, "A due retry needs no further wake-up");

  // The retry time is part of the durable state.
  const restored = Queue.hydrate(JSON.parse(JSON.stringify(retried)), { now: BASE_TIME + 20 });
  assert.equal(restored.jobs[0].tasks[0].retryAt, BASE_TIME + 5010);
  assert.equal(restored.jobs[0].tasks[0].autoRetries, 1);
  assert.equal(Queue.nextRetryAt(restored, { now: BASE_TIME + 20 }), BASE_TIME + 5010);

  // Not due yet: a free slot must not start it early, and it does not block
  // or consume the concurrency limit.
  let early = Queue.claimNextTasks(retried, { concurrency: 3, now: BASE_TIME + 4000 });
  assert.equal(early.tasks.length, 0);
  assert.equal(early.state.jobs[0].tasks[0].status, "queued");
  // Due, but the only slot is taken by the other running file.
  early = Queue.claimNextTasks(retried, { concurrency: 1, now: BASE_TIME + 6000 });
  assert.equal(early.tasks.length, 0, "A due retry still respects the concurrency limit");
  let due = Queue.claimNextTasks(retried, { concurrency: 2, now: BASE_TIME + 6000 });
  assert.deepEqual(due.tasks.map((task) => [task.id, task.attempt]), [["task-auto-0", 2]]);
  assert.equal(due.state.jobs[0].tasks[0].status, "starting");
  assert.equal(due.state.jobs[0].tasks[0].retryAt, 0);
  assert.equal(due.state.jobs[0].tasks[0].error, "", "Starting the retry clears the old reason");
  assert.equal(due.state.jobs[0].tasks[0].autoRetries, 1);
  assert.equal(retried.jobs[0].tasks[0].retryAt, BASE_TIME + 5010, "Claiming must not edit the prior state");

  // Second transient failure: one more attempt after the longer delay.
  retried = Queue.bindDownload(due.state, "task-auto-0", 9100, { now: BASE_TIME + 6001 });
  retried = Queue.applyDownloadChange(retried, 9100, {
    state: { previous: "in_progress", current: "interrupted" },
    error: { current: "SERVER_FAILED" }
  }, { now: BASE_TIME + 7000, autoRetry: true });
  waiting = retried.jobs[0].tasks[0];
  assert.equal(waiting.status, "queued");
  assert.equal(waiting.autoRetries, 2);
  assert.equal(waiting.retryAt, BASE_TIME + 7000 + 30000);
  assert.equal(waiting.attempt, 3);
  due = Queue.claimNextTasks(retried, { concurrency: 2, now: BASE_TIME + 40000 });
  assert.equal(due.tasks.length, 1);
  retried = Queue.bindDownload(due.state, "task-auto-0", 9101, { now: BASE_TIME + 40001 });

  // Third failure: the budget of two automatic retries is used up.
  retried = Queue.applyDownloadSnapshots(retried, [failure(9101, "NETWORK_FAILED")], {
    now: BASE_TIME + 41000,
    autoRetry: true
  });
  waiting = retried.jobs[0].tasks[0];
  assert.equal(waiting.status, "interrupted", "At most two automatic attempts per task");
  assert.equal(waiting.autoRetries, 2);
  assert.equal(waiting.retryAt, 0);
  assert.equal(waiting.attempt, 3);
  assert.equal(retried.stats.lifetime.interrupted, 3);
  assert.equal(Queue.progressSummary(retried).retrying, 0);
  assert.equal(Queue.nextRetryAt(retried, { now: BASE_TIME + 41000 }), 0);

  // A manual retry starts a fresh budget.
  const manual = Queue.retryTask(retried, "task-auto-0", { now: BASE_TIME + 42000 });
  assert.equal(manual.retried, 1);
  assert.equal(manual.state.jobs[0].tasks[0].autoRetries, 0);
  assert.equal(manual.state.jobs[0].tasks[0].retryAt, 0);
  assert.equal(manual.state.jobs[0].tasks[0].attempt, 4);
  const bulk = Queue.retryFailures(retried, { now: BASE_TIME + 42000 });
  assert.equal(bulk.retried, 1);
  assert.equal(bulk.state.jobs[0].tasks[0].autoRetries, 0);

  // Everything that is not a transient interruption stays a failure.
  for (const reason of ["USER_CANCELED", "FILE_FAILED", "SERVER_FORBIDDEN", "SERVER_UNAUTHORIZED", "SERVER_BAD_CONTENT", ""]) {
    const permanent = Queue.applyDownloadSnapshot(start(1, "permanent"), failure(9000, reason), {
      now: BASE_TIME + 10,
      autoRetry: true
    });
    assert.equal(permanent.jobs[0].tasks[0].status, "interrupted", `${reason || "An unknown reason"} must not be retried`);
    assert.equal(permanent.jobs[0].tasks[0].autoRetries, 0);
    assert.equal(permanent.jobs[0].tasks[0].retryAt, 0);
    assert.equal(Queue.nextRetryAt(permanent, { now: BASE_TIME + 10 }), 0);
  }
  for (const option of [undefined, false, "true", 1, {}]) {
    const disabled = Queue.applyDownloadSnapshot(start(1, "off"), failure(9000, "NETWORK_FAILED"), {
      now: BASE_TIME + 10,
      autoRetry: option
    });
    assert.equal(disabled.jobs[0].tasks[0].status, "interrupted", "Only an explicit true enables retries");
  }
  const startFailure = Queue.interruptTask(
    Queue.claimNextTasks(enqueue(Queue.emptyState(BASE_TIME), 1).state, { concurrency: 1, now: BASE_TIME + 1 }).state,
    "task-0",
    "NETWORK_FAILED",
    { now: BASE_TIME + 2 }
  );
  assert.equal(startFailure.jobs[0].tasks[0].status, "interrupted", "A failed start is not a Firefox interruption");

  // A Firefox pause is "interrupted" with paused: true and stays resumable
  // even when retries are enabled.
  let pausedInFirefox = Queue.applyDownloadSnapshot(start(1, "pause"), {
    id: 9000, state: "interrupted", paused: true, error: "USER_CANCELED"
  }, { now: BASE_TIME + 10, autoRetry: true });
  assert.equal(pausedInFirefox.jobs[0].tasks[0].status, "paused");
  assert.equal(pausedInFirefox.jobs[0].tasks[0].downloadId, 9000);
  assert.equal(pausedInFirefox.jobs[0].tasks[0].autoRetries, 0);
  pausedInFirefox = Queue.applyDownloadChange(pausedInFirefox, 9000, {
    state: { current: "interrupted" },
    paused: { current: true },
    error: { current: "NETWORK_FAILED" }
  }, { now: BASE_TIME + 11, autoRetry: true });
  assert.equal(pausedInFirefox.jobs[0].tasks[0].status, "paused", "paused: true wins over any error code");
  assert.equal(pausedInFirefox.stats.lifetime.interrupted, 0);

  // Cancelling a file that waits for its retry cancels the retry.
  const waitingState = Queue.applyDownloadSnapshot(start(1, "cancel"), failure(9000, "NETWORK_FAILED"), {
    now: BASE_TIME + 10,
    autoRetry: true
  });
  assert.equal(waitingState.jobs[0].status, "queued");
  let cancelledRetry = Queue.cancelTask(waitingState, "task-cancel-0", { now: BASE_TIME + 20 });
  assert.equal(cancelledRetry.jobs[0].tasks[0].status, "cancelled");
  assert.equal(cancelledRetry.jobs[0].tasks[0].retryAt, 0);
  assert.equal(cancelledRetry.jobs[0].status, "cancelled");
  assert.equal(Queue.nextRetryAt(cancelledRetry, { now: BASE_TIME + 20 }), 0);
  assert.equal(Queue.claimNextTasks(cancelledRetry, { concurrency: 3, now: BASE_TIME + 60000 }).tasks.length, 0);
  cancelledRetry = Queue.cancelTasks(waitingState, ["task-cancel-0"], { now: BASE_TIME + 20 });
  assert.equal(cancelledRetry.cancelled, 1);
  assert.equal(cancelledRetry.state.jobs[0].tasks[0].retryAt, 0);
  assert.equal(Queue.nextRetryAt(cancelledRetry.state, { now: BASE_TIME + 20 }), 0);

  // "Retry now" drops only the delay.
  const retryNow = Queue.retryTask(waitingState, "task-cancel-0", { now: BASE_TIME + 20 });
  assert.equal(retryNow.retried, 1);
  assert.equal(retryNow.state.jobs[0].tasks[0].retryAt, 0);
  assert.equal(retryNow.state.jobs[0].tasks[0].attempt, 2);
  assert.equal(retryNow.state.jobs[0].tasks[0].autoRetries, 1);
  assert.equal(Queue.claimNextTasks(retryNow.state, { concurrency: 1, now: BASE_TIME + 21 }).tasks.length, 1);
  assert.equal(Queue.retryFailures(waitingState, { now: BASE_TIME + 20 }).retried, 0, "A waiting file is not a failure");

  // Pausing keeps the retry; resuming makes it claimable once it is due.
  let pausedRetry = Queue.setTasksPaused(waitingState, ["task-cancel-0"], true, { now: BASE_TIME + 20 }).state;
  assert.equal(pausedRetry.jobs[0].tasks[0].status, "paused");
  assert.equal(Queue.nextRetryAt(pausedRetry, { now: BASE_TIME + 20 }), 0);
  assert.equal(Queue.claimNextTasks(pausedRetry, { concurrency: 1, now: BASE_TIME + 60000 }).tasks.length, 0);
  pausedRetry = Queue.setTasksPaused(pausedRetry, ["task-cancel-0"], false, { now: BASE_TIME + 60000 }).state;
  assert.equal(Queue.claimNextTasks(pausedRetry, { concurrency: 1, now: BASE_TIME + 60001 }).tasks.length, 1);

  // The bounded attempt counter also stops automatic retries.
  const exhausted = Queue.hydrate({ jobs: [{ id: "exhausted-job", tasks: [{
    id: "exhausted-task", url: "https://images.example/exhausted.jpg",
    status: "in_progress", downloadId: 77, attempt: 1000000
  }] }] }, { now: BASE_TIME });
  const refused = Queue.applyDownloadSnapshot(exhausted, failure(77, "NETWORK_FAILED"), {
    now: BASE_TIME + 1,
    autoRetry: true
  });
  assert.equal(refused.jobs[0].tasks[0].status, "interrupted");
  assert.equal(refused.jobs[0].tasks[0].attempt, 1000000);
  assert.equal(refused.jobs[0].tasks[0].retryAt, 0);

  // Stored retry data is validated like everything else.
  const hostile = Queue.hydrate({ jobs: [{ id: "hostile-job", tasks: [
    { id: "far", url: "https://images.example/far.jpg", status: "queued", retryAt: BASE_TIME + 86400000, autoRetries: 99 },
    { id: "text", url: "https://images.example/text.jpg", status: "queued", retryAt: "soon", autoRetries: -4 },
    { id: "done", url: "https://images.example/done.jpg", status: "complete", downloadId: 3, retryAt: BASE_TIME + 1000, autoRetries: 1 },
    { id: "near", url: "https://images.example/near.jpg", status: "queued", retryAt: BASE_TIME + 1000, autoRetries: 1 }
  ] }] }, { now: BASE_TIME });
  const [far, text, done, near] = hostile.jobs[0].tasks;
  assert.equal(far.retryAt, 0, "A retry time beyond the longest delay cannot strand a task");
  assert.equal(far.autoRetries, Queue.AUTO_RETRY_LIMIT);
  assert.equal(text.retryAt, 0);
  assert.equal(text.autoRetries, 0);
  assert.equal(done.retryAt, 0, "Only a queued or paused task can wait for a retry");
  assert.equal(near.retryAt, BASE_TIME + 1000);
  assert.equal(Queue.nextRetryAt(hostile, { now: BASE_TIME }), BASE_TIME + 1000);
  assert.deepEqual(
    Queue.claimNextTasks(hostile, { concurrency: 5, now: BASE_TIME }).tasks.map((task) => task.id),
    ["far", "text"]
  );
  // A clock that jumped back must not leave the file waiting for hours.
  assert.equal(Queue.retryDelayRemaining(near, BASE_TIME - 3600000), 0);
  assert.equal(Queue.retryDelayRemaining({ status: "starting", retryAt: BASE_TIME + 1000 }, BASE_TIME), 0);
  assert.equal(Queue.retryDelayRemaining(null, BASE_TIME), 0);
}

// One completion notice per finished batch of two or more files, claimed
// durably so it cannot be announced twice.
{
  assert.equal(Queue.COMPLETION_NOTICE_MIN_TASKS, 2);
  const begin = (count, tag) => {
    let state = enqueue(Queue.emptyState(BASE_TIME), count, {
      idFactory: (kind, index) => `${kind}-${tag}-${index}`
    }).state;
    const claimed = Queue.claimNextTasks(state, { concurrency: count, now: BASE_TIME + 1 });
    state = claimed.state;
    claimed.tasks.forEach((task, index) => {
      state = Queue.bindDownload(state, task.id, 9500 + index, { now: BASE_TIME + 2 });
    });
    return state;
  };
  let batch = begin(3, "notice");
  assert.equal(batch.jobs[0].completionNotified, false);
  let claimed = Queue.claimCompletionNotices(batch, { now: BASE_TIME + 3 });
  assert.deepEqual(claimed.notices, [], "A running batch is not announced");
  assert.equal(claimed.state, batch, "Nothing to claim means nothing to write");

  batch = Queue.applyDownloadSnapshot(batch, { id: 9500, state: "complete" }, { now: BASE_TIME + 4 });
  batch = Queue.applyDownloadSnapshot(batch, { id: 9501, state: "complete" }, { now: BASE_TIME + 5 });
  batch = Queue.applyDownloadSnapshot(batch, { id: 9502, state: "interrupted", error: "NETWORK_FAILED" }, {
    now: BASE_TIME + 6,
    autoRetry: true
  });
  claimed = Queue.claimCompletionNotices(batch, { now: BASE_TIME + 7 });
  assert.deepEqual(claimed.notices, [], "A batch that waits for an automatic retry is not finished yet");

  const due = Queue.claimNextTasks(batch, { concurrency: 3, now: BASE_TIME + 6000 });
  batch = Queue.bindDownload(due.state, due.tasks[0].id, 9600, { now: BASE_TIME + 6001 });
  batch = freezeState(Queue.applyDownloadSnapshot(batch, { id: 9600, state: "interrupted", error: "FILE_FAILED" }, {
    now: BASE_TIME + 6002,
    autoRetry: true
  }));
  assert.equal(batch.jobs[0].status, "interrupted");
  claimed = Queue.claimCompletionNotices(batch, { now: BASE_TIME + 6003 });
  assert.deepEqual(claimed.notices, [{
    jobId: "job-notice-0", total: 3, completed: 2, failed: 1, cancelled: 0
  }], "A notice carries counts only");
  assert.equal(claimed.state.jobs[0].completionNotified, true);
  assert.equal(batch.jobs[0].completionNotified, false, "Claiming must not edit the prior state");
  assert.deepEqual(Queue.claimCompletionNotices(claimed.state, { now: BASE_TIME + 6004 }).notices, []);

  // The claim survives storage, so a restarted background stays quiet.
  const stored = JSON.parse(JSON.stringify(claimed.state));
  assert.equal(stored.jobs[0].completionNotified, true);
  const reloaded = Queue.hydrate(stored, { now: BASE_TIME + 7000 });
  assert.deepEqual(Queue.claimCompletionNotices(reloaded, { now: BASE_TIME + 7001 }).notices, []);
  // A finished batch stored but not yet announced is announced once.
  stored.jobs[0].completionNotified = false;
  assert.equal(Queue.claimCompletionNotices(stored, { now: BASE_TIME + 7001 }).notices.length, 1);
  // Batches finished before this feature existed carry no flag and stay quiet.
  delete stored.jobs[0].completionNotified;
  assert.equal(Queue.hydrate(stored, { now: BASE_TIME + 7000 }).jobs[0].completionNotified, true);
  assert.deepEqual(Queue.claimCompletionNotices(stored, { now: BASE_TIME + 7001 }).notices, []);
  stored.jobs[0].completionNotified = "false";
  assert.deepEqual(Queue.claimCompletionNotices(stored, { now: BASE_TIME + 7001 }).notices, []);

  // Retrying reopens the batch; finishing again announces it again.
  const reopened = Queue.retryFailures(claimed.state, { now: BASE_TIME + 8000 }).state;
  assert.equal(reopened.jobs[0].completionNotified, false);
  assert.deepEqual(Queue.claimCompletionNotices(reopened, { now: BASE_TIME + 8001 }).notices, []);

  // A single file is never announced, whatever its result.
  let single = begin(1, "single");
  single = Queue.applyDownloadSnapshot(single, { id: 9500, state: "complete" }, { now: BASE_TIME + 4 });
  claimed = Queue.claimCompletionNotices(single, { now: BASE_TIME + 5 });
  assert.deepEqual(claimed.notices, []);
  assert.equal(claimed.state, single);
  assert.equal(Queue.claimCompletionNotices(single, { now: BASE_TIME + 5, minimumTasks: 1 }).notices.length, 1);
  assert.deepEqual(Queue.claimCompletionNotices(single, { now: BASE_TIME + 5, minimumTasks: "many" }).notices, []);
  assert.deepEqual(Queue.claimCompletionNotices(null, { now: BASE_TIME }).notices, []);
}

// Clearing history can also drop finished batches, and nothing else.
{
  let state = Queue.emptyState(BASE_TIME);
  const add = (tag, count) => {
    state = enqueue(state, count, {
      idFactory: (kind, index) => `${kind}-${tag}-${index}`,
      label: tag
    }).state;
  };
  for (const tag of ["done", "failed", "cancelled", "pending", "paused", "retrying", "unsettled", "unrecorded"]) {
    add(tag, tag === "pending" ? 2 : 1);
  }
  const claimed = Queue.claimNextTasks(state, { concurrency: 16, now: BASE_TIME + 1 });
  state = claimed.state;
  const downloadIds = new Map();
  claimed.tasks.forEach((task, index) => {
    if (task.id === "task-pending-1") {
      return;
    }
    downloadIds.set(task.id, 9800 + index);
    state = Queue.bindDownload(state, task.id, 9800 + index, { now: BASE_TIME + 2 });
  });
  const id = (tag) => downloadIds.get(`task-${tag}-0`);
  state = Queue.applyDownloadSnapshot(state, { id: id("done"), state: "complete", bytesReceived: 5, totalBytes: 5 }, { now: BASE_TIME + 3 });
  state = Queue.applyDownloadSnapshot(state, { id: id("failed"), state: "interrupted", error: "FILE_FAILED" }, { now: BASE_TIME + 3 });
  state = Queue.cancelTask(state, "task-cancelled-0", { now: BASE_TIME + 3 });
  state = Queue.setTaskPaused(state, "task-paused-0", true, { now: BASE_TIME + 3 });
  state = Queue.applyDownloadSnapshot(state, { id: id("retrying"), state: "interrupted", error: "NETWORK_FAILED" }, {
    now: BASE_TIME + 3,
    autoRetry: true
  });
  state = Queue.applyDownloadChange(state, id("unsettled"), { state: { current: "complete" } }, { now: BASE_TIME + 3 });
  state = Queue.applyDownloadSnapshot(state, { id: id("unrecorded"), state: "complete" }, { now: BASE_TIME + 3 });
  state = Queue.markLedgerRecorded(state, ["task-done-0", "task-unsettled-0"], { now: BASE_TIME + 4 });
  state = freezeState(state);
  assert.equal(state.jobs.find((job) => job.id === "job-unsettled-0").tasks[0].needsReconciliation, true);
  assert.equal(state.history.length, 5);
  const statsBefore = JSON.stringify(state.stats);

  const summariesOnly = Queue.clearHistory(state, { now: BASE_TIME + 5 });
  assert.equal(summariesOnly.removed, 5);
  assert.equal(summariesOnly.removedJobs, 0);
  assert.equal(summariesOnly.state.jobs.length, 8, "Without the option only the summaries go");

  const cleared = Queue.clearHistory(state, {
    now: BASE_TIME + 5,
    finishedJobs: true,
    keepLedgerPending: true
  });
  assert.equal(cleared.removed, 5);
  assert.equal(cleared.removedJobs, 3);
  assert.deepEqual(cleared.state.history, []);
  assert.deepEqual(
    cleared.state.jobs.map((job) => [job.label, job.status]),
    [
      ["pending", "in_progress"],
      ["paused", "paused"],
      ["retrying", "queued"],
      ["unsettled", "complete"],
      ["unrecorded", "complete"]
    ],
    "Active, queued, paused and retry-pending work stays, as does unsettled bookkeeping"
  );
  assert.equal(cleared.state.jobs[2].tasks[0].retryAt, BASE_TIME + 3 + 5000);
  assert.equal(JSON.stringify(cleared.state.stats), statsBefore, "Clearing history keeps the statistics");
  assert.equal(state.jobs.length, 8, "Clearing must not edit the prior state");
  assert.equal(state.history.length, 5);

  const withoutLedger = Queue.clearHistory(state, { now: BASE_TIME + 5, finishedJobs: true });
  assert.equal(withoutLedger.removedJobs, 4, "Without a ledger a completed batch has nothing left to record");
  assert.ok(withoutLedger.state.jobs.some((job) => job.label === "unsettled"));
  assert.equal(Queue.clearHistory(state, { now: BASE_TIME + 5, finishedJobs: "yes" }).removedJobs, 0);

  // A batch that finishes after the clear is recorded as new history.
  let later = Queue.applyDownloadSnapshot(cleared.state, { id: downloadIds.get("task-pending-0"), state: "complete" }, { now: BASE_TIME + 6 });
  later = Queue.cancelTask(later, "task-pending-1", { now: BASE_TIME + 7 });
  assert.deepEqual(later.history.map((item) => item.label), ["pending"]);
}

// A host whose files keep failing is held as a whole.
{
  let clock = BASE_TIME;
  let downloads = 0;
  const batch = (count, host) => Array.from({ length: count }, (_, index) => ({
    url: `https://${host}/${index}.jpg`, filename: `${index}.jpg` }));
  let state = Queue.enqueueBatch(Queue.emptyState(clock), batch(20, "slow.example"), { now: clock }).state;
  const start = (concurrency = 2) => {
    const claimed = Queue.claimNextTasks(state, { concurrency, now: clock });
    state = claimed.state;
    return claimed.tasks.map((task) => {
      downloads += 1;
      state = Queue.bindDownload(state, task.id, downloads, { now: clock, session: "session-1" });
      return { id: downloads, taskId: task.id, url: task.url };
    });
  };
  const end = (id, error) => {
    state = Queue.applyDownloadSnapshot(state, error
      ? { id, state: "interrupted", paused: false, error } : { id, state: "complete" }, { now: clock, autoRetry: true });
  };
  const counts = () => {
    const summary = Queue.progressSummary(state, "", { now: clock });
    return [summary.interrupted, summary.complete, summary.queued];
  };

  const [first, second] = start();
  end(first.id, "SERVER_FAILED");
  end(second.id, "NETWORK_TIMEOUT");
  const [third, running] = start();
  end(third.id, "SERVER_FAILED");
  assert.equal(state.hosts["https://slow.example"].until, clock + 30000);
  assert.deepEqual(start(), [], "The third file in a row holds the host");
  end(running.id, "SERVER_FAILED");
  assert.equal(state.hosts["https://slow.example"].until, clock + 30000, "Files that were already running do not prolong the wait");
  assert.deepEqual(counts(), [0, 0, 20]);
  assert.equal(Queue.nextRetryAt(state, { now: clock }), clock + 30000);

  // Another host is not held.
  state = Queue.enqueueBatch(state, batch(1, "fast.example"), { now: clock }).state;
  const [other] = start();
  assert.equal(other.url, "https://fast.example/0.jpg");
  end(other.id, "");

  // New files of the held host are tried at once.
  const held = state;
  state = Queue.enqueueBatch(state, batch(1, "slow.example"), { now: clock }).state;
  assert.equal(start().length, 2);
  state = held;

  // The waits double up to five minutes. They survive storage, and one file
  // is tried after each, always one that has not failed.
  const waits = [];
  for (let round = 0; round < 6; round += 1) {
    state = Queue.hydrate(JSON.parse(JSON.stringify(state)), { now: clock });
    const next = Queue.nextRetryAt(state, { now: clock });
    waits.push((next - clock) / 1000);
    clock = next;
    const probes = start();
    assert.equal(probes.length, 1, "One file decides");
    assert.equal(probes[0].url, `https://slow.example/${4 + round}.jpg`);
    assert.equal(Queue.nextRetryAt(state, { now: clock }), clock + Math.min(300, waits[round]) * 1000,
      "If it takes longer than the wait, another file is tried");
    end(probes[0].id, "SERVER_FAILED");
    assert.equal(counts()[0], round < 5 ? 0 : 1);
  }
  assert.deepEqual(waits, [30, 60, 120, 240, 300, 300]);

  // The waits are used up: every file is tried once more and fails for itself.
  const free = start();
  assert.equal(free.length, 2);
  const beforeSuccess = state;
  end(free[0].id, "SERVER_FAILED");
  end(free[1].id, "NETWORK_FAILED");
  assert.equal(counts()[0], 3);
  // One that comes through ends all of it.
  state = beforeSuccess;
  end(free[0].id, "");
  assert.deepEqual(state.hosts, {});
  end(free[1].id, "NETWORK_FAILED");
  assert.equal(counts()[0], 1);

  // The last files of a host with nothing else to protect are retried and
  // fail as ever; so does one broken file, however often it is tried.
  state = Queue.enqueueBatch(Queue.emptyState(clock), batch(3, "broken.example"), { now: clock }).state;
  for (let round = 0; round < 3; round += 1) {
    for (const file of start(3)) {
      end(file.id, "SERVER_FAILED");
    }
    clock += 30001;
  }
  assert.deepEqual(counts(), [3, 0, 0]);
  assert.deepEqual(start(3), []);
  assert.deepEqual(state.hosts, {}, "A host without waiting files is forgotten");
  assert.deepEqual(Queue.hydrate({ schemaVersion: 1, jobs: [], hosts: {
    "https://a.example": { failures: 99, holds: 99, until: "x", probe: "<b>" }, __proto__: { x: 1 }, "javascript:": {}, "https://b.example": 4
  } }, { now: clock }).hosts, { "https://a.example": { failures: 3, holds: 7, until: 0, probe: "b" } });
}

// A file whose download is gone starts anew; a paused one when it is resumed.
{
  let state = Queue.enqueueBatch(Queue.emptyState(BASE_TIME), ["https://a.example/1.jpg", "https://a.example/2.jpg"], { now: BASE_TIME }).state;
  const claimed = Queue.claimNextTasks(state, { concurrency: 2, now: BASE_TIME });
  state = claimed.state;
  claimed.tasks.forEach((task, index) => {
    state = Queue.bindDownload(state, task.id, index + 1, { now: BASE_TIME, session: "session-1" });
  });
  const ids = claimed.tasks.map((task) => task.id);
  state = Queue.setTaskPaused(state, ids[0], true, { now: BASE_TIME });
  const released = Queue.releaseDownloads(state, ids, { now: BASE_TIME });
  assert.deepEqual(released.jobs[0].tasks.map((task) => [task.status, task.downloadId, task.downloadSession, task.attempt]),
    [["paused", null, "", 1], ["queued", null, "", 1]]);
  assert.deepEqual(state.jobs[0].tasks.map((task) => task.downloadId), [1, 2], "The earlier state is not edited");

  // Firefox's own name for a file stays its place while Firefox is closed.
  const placed = Queue.placeDownloads(state, new Map([[ids[0], "1(1).jpg"], [ids[1], "2.jpg"]]), { now: BASE_TIME });
  assert.deepEqual(placed.jobs[0].tasks.map((task) => [task.filename, task.placed]), [["1(1).jpg", true], ["2.jpg", true]]);
  const places = (value) => value.jobs[0].tasks.map((task) => task.placed === true);
  assert.deepEqual(places(Queue.releaseDownloads(placed, ids, { now: BASE_TIME })), [false, false]);
  const left = Queue.releaseDownloads(placed, ids, { now: BASE_TIME, leftBehind: true });
  assert.deepEqual(places(left), [false, true]);
  const restored = Queue.hydrate(JSON.parse(JSON.stringify(left)), { now: BASE_TIME, recoverInFlight: true });
  assert.deepEqual(places(restored), [false, true]);
  assert.deepEqual(Queue.claimNextTasks(restored, { concurrency: 2, now: BASE_TIME }).tasks.map((task) => task.placed), [true]);
  assert.deepEqual(places(Queue.applyDownloadSnapshot(placed, { id: 2, state: "complete" }, { now: BASE_TIME })), [true, false]);
}

// A retry goes on with what Firefox kept of a broken file. The record of it
// survives storage, and ends with the file.
{
  const queued = Queue.enqueueBatch(Queue.emptyState(BASE_TIME), ["https://a.example/1.mp4"], { now: BASE_TIME }).state;
  const id = queued.jobs[0].tasks[0].id;
  const bound = Queue.bindDownload(Queue.claimNextTasks(queued, { now: BASE_TIME }).state, id, 7,
    { now: BASE_TIME, session: "session-1" });
  const broken = { id: 7, state: "interrupted", canResume: true, error: "NETWORK_FAILED", bytesReceived: 4000, totalBytes: 9000 };
  const fail = (state, snapshot = broken) => Queue.applyDownloadSnapshot(state, snapshot, { now: BASE_TIME, autoRetry: true });
  const only = (state) => state.jobs[0].tasks[0];
  const waiting = Queue.hydrate(JSON.parse(JSON.stringify(fail(bound))), { now: BASE_TIME, recoverInFlight: true });
  assert.deepEqual(only(waiting).partial, { id: 7, session: "session-1", bytes: 4000 });
  assert.deepEqual([only(waiting).bytesReceived, only(waiting).totalBytes], [4000, 9000]);
  assert.equal(only(fail(bound, { ...broken, canResume: false })).partial, undefined);
  assert.equal(only(Queue.applyDownloadSnapshot(bound, broken, { now: BASE_TIME })).partial, undefined, "No retry, no record");

  const claimed = Queue.claimNextTasks(waiting, { now: BASE_TIME + 6000 });
  assert.deepEqual(claimed.tasks[0].partial, { id: 7, session: "session-1", bytes: 4000 });
  const resumed = Queue.bindDownload(claimed.state, id, 7, { now: BASE_TIME, session: "session-1", resumed: true });
  assert.deepEqual([only(resumed).status, only(resumed).bytesReceived, only(resumed).resumed], ["in_progress", 4000, true]);
  // Less than 1 MiB further is not enough to keep the retries.
  assert.equal(only(fail(resumed, { ...broken, bytesReceived: 5000 })).autoRetries, 2);
  const further = { ...broken, bytesReceived: 4000 + 1024 * 1024, totalBytes: 9000000 };
  assert.equal(only(fail(resumed, further)).autoRetries, 1);
  const anew = Queue.bindDownload(claimed.state, id, 8, { now: BASE_TIME, session: "session-1" });
  assert.deepEqual([only(anew).bytesReceived, only(anew).totalBytes, only(anew).partial], [0, 0, undefined]);
  for (const ended of [Queue.cancelTasks(waiting, [id]).state, Queue.cancelTask(waiting, id), Queue.interruptTask(waiting, id, "x"),
    Queue.interruptQueuedTasks(waiting, [id], "x"), Queue.applyDownloadSnapshot(resumed, { id: 7, state: "complete" })]) {
    assert.equal(only(ended).partial, undefined);
  }
}

console.log("All durable download queue/history checks passed.");
