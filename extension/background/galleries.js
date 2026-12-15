(function attachBackgroundGalleries(root) {
  "use strict";

  // Saved galleries, one storage record per website (see shared/gallery.js),
  // changed one SITE_GALLERY message at a time.
  function create() {
    const Core = globalThis.ImageDownloaderCore;
    const Gallery = globalThis.AnyDownloadGallery;
    /** @type {Promise<unknown>} */
    let galleryMutationQueue = Promise.resolve();

    // Saved galleries: one storage record per website plus a small index of
    // their sizes (see shared/gallery.js). Normal windows use storage.local and
    // private windows storage.session. Everything below runs inside
    // galleryMutationQueue. The sets only remember work done since this
    // background context started; Firefox restarts it often.
    const galleryAreasMigrated = new Set();
    const galleryIndexesVerified = new Set();

    function galleryStorage(incognito) {
      return incognito
        ? { name: "session", area: browser.storage.session }
        : { name: "local", area: browser.storage.local };
    }

    // Moves an area's galleries out of the single record that versions up to
    // 1.30 kept them in. Normally this is one small read that finds nothing.
    // The old record is removed last, so a move that was interrupted is simply
    // repeated: sites that already have their own record are left untouched.
    async function migrateSiteGalleriesLocked(storage) {
      const { area, name } = storage;
      if (galleryAreasMigrated.has(name)) {
        return;
      }
      const legacy = await area.get(Gallery.LEGACY_STORAGE_KEY);
      if (legacy && Object.prototype.hasOwnProperty.call(legacy, Gallery.LEGACY_STORAGE_KEY)) {
        let existing;
        if (typeof area.getKeys === "function") {
          const keys = (await area.getKeys())
            .filter((key) => typeof key === "string" && key.startsWith(Gallery.SITE_KEY_PREFIX));
          existing = keys.length ? await area.get(keys) : {};
        } else {
          existing = await area.get(null);
        }
        const plan = Gallery.planMigration(legacy[Gallery.LEGACY_STORAGE_KEY], existing);
        if (plan.remove.length) {
          await area.remove(plan.remove);
        }
        await area.set(plan.set);
        await area.remove(Gallery.LEGACY_STORAGE_KEY);
        galleryIndexesVerified.add(name);
      }
      galleryAreasMigrated.add(name);
    }

    // Runs the move at browser start and after an update instead of on the
    // first gallery request. A failure is retried by that request.
    function migrateSiteGalleries() {
      const operation = galleryMutationQueue.catch(() => undefined).then(async () => {
        for (const incognito of [false, true]) {
          try {
            await migrateSiteGalleriesLocked(galleryStorage(incognito));
          } catch (error) {
            console.error("AnyDownload could not move its saved galleries to per-site storage.", error);
          }
        }
      });
      galleryMutationQueue = operation;
      return operation;
    }

    // The index a save is planned against, plus gallery keys to remove because
    // their value cannot be read. The stored index is used as it is unless it
    // is missing or damaged, does not list the stored gallery being saved, or
    // (checked once per background start, and only where Firefox 143+ can list
    // keys without reading values) names other sites than the keys that exist.
    // Only then are other galleries read: the ones the index lacks, or the
    // whole area on Firefox 140-142.
    async function loadGalleryIndexLocked(storage, stored, storageKey, siteKey) {
      const { area, name } = storage;
      const index = Gallery.normalizeIndex(stored[Gallery.INDEX_KEY]);
      const listsKeys = typeof area.getKeys === "function";
      const tracksSite = Boolean(index) && (!Object.prototype.hasOwnProperty.call(stored, storageKey) ||
        index.some((entry) => entry.siteKey === siteKey));
      if (tracksSite && (!listsKeys || galleryIndexesVerified.has(name))) {
        return { index, invalid: [] };
      }
      let known = [];
      let unindexed;
      if (listsKeys) {
        const reconciled = Gallery.reconcileIndex(index, await area.getKeys());
        known = reconciled.index;
        unindexed = reconciled.untracked.length ? await area.get(reconciled.untracked) : {};
      } else {
        unindexed = await area.get(null);
      }
      const rebuilt = Gallery.rebuildIndex(unindexed);
      return { index: known.concat(rebuilt.index), invalid: rebuilt.invalid };
    }

    async function siteGalleryMessageLocked(message) {
      if (!["get", "save", "clear"].includes(message.action)) {
        throw new Error("Unknown gallery action.");
      }
      const siteKey = Core.siteKeyForUrl(Gallery.pageUrl(message.siteKey));
      if (!siteKey) {
        throw new Error("A gallery must belong to an HTTP(S) website.");
      }
      const storage = galleryStorage(message.incognito);
      const { area } = storage;
      await migrateSiteGalleriesLocked(storage);
      const storageKey = Gallery.storageKeyForSite(siteKey);
      if (message.action === "get") {
        const stored = await area.get(storageKey);
        const value = stored[storageKey];
        // The stored record is the background's own normalized output.
        return {
          ok: true,
          gallery: value && typeof value === "object" && value.siteKey === siteKey
            ? Gallery.normalizedSite(value, siteKey)
            : Gallery.storedSite(null, siteKey)
        };
      }
      const stored = await area.get([storageKey, Gallery.INDEX_KEY]);
      const result = Gallery.updateSite(stored[storageKey], { ...message, siteKey });
      if (result.stale) {
        return { ok: true, gallery: result.gallery, stale: true };
      }
      const { index, invalid } = await loadGalleryIndexLocked(storage, stored, storageKey, siteKey);
      const plan = Gallery.planSave(index, result.gallery, result.bytes);
      // Evicted galleries go first, so the area never holds more than its
      // limits (storage.session has a quota). If the write below then fails,
      // the index still lists them; such entries are dropped by the next save
      // that needs their room or by the next check against the stored keys.
      const obsolete = invalid.concat(plan.evicted.map((evicted) => Gallery.storageKeyForSite(evicted)));
      if (obsolete.length) {
        await area.remove(obsolete);
      }
      // One call for the gallery and the index, so they change together.
      await area.set({ [storageKey]: result.gallery, [Gallery.INDEX_KEY]: plan.index });
      galleryIndexesVerified.add(storage.name);
      if (message.action === "save" && message.summary === true) {
        // The manager knows what it sent; copying a large gallery back for
        // every save is the expensive part of the reply. `updatedAt` lets it
        // recognize the storage change this write causes.
        return {
          ok: true,
          stale: false,
          trimmed: result.gallery.trimmed,
          epoch: result.gallery.epoch,
          updatedAt: result.gallery.updatedAt,
          count: result.gallery.records.length
        };
      }
      return { ok: true, gallery: result.gallery, stale: false };
    }

    // A SITE_GALLERY message, run after every gallery change before it.
    function siteGalleryMessage(message) {
      const operation = galleryMutationQueue.catch(() => undefined).then(() => siteGalleryMessageLocked(message));
      galleryMutationQueue = operation;
      return operation;
    }

    return { migrateSiteGalleries, siteGalleryMessage };
  }

  const api = Object.freeze({ create });
  root.AnyDownloadBackgroundGalleries = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
