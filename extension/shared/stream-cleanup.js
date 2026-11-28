(function attachAnyDownloadStreamCleanup(root) {
  "use strict";

  // Streaming downloads are assembled in the extension's origin-private file
  // system before Firefox copies the finished file into Downloads. A page that
  // is working on a file holds a Web Lock named after it, so a scratch file
  // whose lock is free belongs to a job that ended, crashed or was closed, and
  // can be deleted. This runs when the browser starts and whenever the
  // Streaming video page opens.

  const SCRATCH_PREFIX = "stream-";
  const SCRATCH_SUFFIX = ".part";
  const LOCK_PREFIX = "anydownload-stream-file:";
  const MAX_ENTRIES = 500;

  function isScratchName(name) {
    return typeof name === "string" &&
      name.startsWith(SCRATCH_PREFIX) &&
      name.endsWith(SCRATCH_SUFFIX) &&
      /^[A-Za-z0-9._-]{1,160}$/.test(name);
  }

  function lockName(fileName) {
    return `${LOCK_PREFIX}${fileName}`;
  }

  // Deletes scratch files no live page owns. Returns the removed names.
  async function removeOrphanedScratchFiles(options) {
    const settings = options || {};
    const navigatorObject = settings.navigator || root.navigator;
    const removed = [];
    if (
      !navigatorObject || !navigatorObject.storage ||
      typeof navigatorObject.storage.getDirectory !== "function" ||
      !navigatorObject.locks || typeof navigatorObject.locks.request !== "function"
    ) {
      return removed;
    }
    let directory;
    try {
      directory = await navigatorObject.storage.getDirectory();
    } catch (_error) {
      // Private windows have no origin-private file system: nothing to clean.
      return removed;
    }
    const names = [];
    for await (const name of directory.keys()) {
      if (isScratchName(name)) {
        names.push(name);
      }
      if (names.length >= MAX_ENTRIES) {
        break;
      }
    }
    for (const name of names) {
      await navigatorObject.locks.request(lockName(name), { ifAvailable: true }, async (lock) => {
        if (!lock) {
          return;
        }
        try {
          await directory.removeEntry(name);
          removed.push(name);
        } catch (_error) {
          // Already gone, or still being closed: the next run retries.
        }
      });
    }
    return removed;
  }

  const api = Object.freeze({
    SCRATCH_PREFIX,
    SCRATCH_SUFFIX,
    isScratchName,
    lockName,
    removeOrphanedScratchFiles
  });

  root.AnyDownloadStreamCleanup = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }

  // In the background page: clean up after a crash or a browser restart.
  const runtime = root.browser && root.browser.runtime;
  const inBackgroundPage = Boolean(
    root.location && /\/_generated_background_page\.html$/.test(String(root.location.pathname || ""))
  );
  if (inBackgroundPage && runtime && runtime.onStartup && runtime.onInstalled) {
    const clean = () => {
      removeOrphanedScratchFiles().catch(() => undefined);
    };
    runtime.onStartup.addListener(clean);
    runtime.onInstalled.addListener(clean);
  }
})(typeof globalThis === "object" ? globalThis : this);
