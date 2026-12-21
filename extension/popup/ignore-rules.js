(function attachManagerIgnoreRules(globalScope) {
  "use strict";

  // Ignore rules: media hidden on one website, kept per site in storage
  // (session storage in private windows), and the actions that change them.
  function create(deps) {
    const {
      elements, errorText, friendlyFilename, MAX_IGNORED_PER_SITE, renderImages, setNotice, state,
      writeNormalStorage
    } = deps;
    const { t } = globalScope.AnyDownloadI18n;
    const Core = globalThis.ImageDownloaderCore;
    const MAX_IGNORED_RULES = 5000;
    const IGNORE_STORAGE_PREFIX = "ignoredImage:";
    const ignoredKeyByImage = new WeakMap();
    let ignoreWriteQueue = Promise.resolve();

    function validIgnoredKey(value) {
      return /^(?:data|url):\d{1,7}:[a-f0-9]{16}$/.test(String(value || ""));
    }

    function ignoreStorageArea(incognito) {
      const local = browser.storage.local;
      return incognito ? browser.storage.session : {
        get: (keys) => local.get(keys),
        getKeys: typeof local.getKeys === "function" ? () => local.getKeys() : undefined,
        set: (values) => writeNormalStorage("set", values),
        remove: (keys) => writeNormalStorage("remove", Array.isArray(keys) ? keys : [keys])
      };
    }

    // get(null) also reads the multi-megabyte gallery, queue and ledger records.
    // Read only ignore rules where Firefox can list keys first.
    async function ignoreRuleEntries(area) {
      if (typeof area.getKeys !== "function") {
        return area.get(null);
      }
      const keys = (await area.getKeys())
        .filter((key) => typeof key === "string" && key.startsWith(IGNORE_STORAGE_PREFIX));
      return keys.length ? area.get(keys) : {};
    }

    function ignoreStoragePrefix(siteKey) {
      return `${IGNORE_STORAGE_PREFIX}${encodeURIComponent(siteKey)}:`;
    }

    async function pruneIgnoredStorage(area, stored) {
      const entries = Object.entries(stored || {})
        .filter(([key]) => key.startsWith(IGNORE_STORAGE_PREFIX));
      if (entries.length <= MAX_IGNORED_RULES) {
        return stored;
      }

      entries.sort((left, right) => (Number(left[1]) || 0) - (Number(right[1]) || 0));
      const keysToRemove = entries
        .slice(0, entries.length - MAX_IGNORED_RULES)
        .map(([key]) => key);
      await area.remove(keysToRemove);
      for (const key of keysToRemove) {
        delete stored[key];
      }
      return stored;
    }

    async function pruneSiteIgnoredStorage(area, stored, siteKey) {
      const prefix = ignoreStoragePrefix(siteKey);
      const entries = Object.entries(stored || {})
        .filter(([key]) => key.startsWith(prefix));
      if (entries.length <= MAX_IGNORED_PER_SITE) {
        return stored;
      }

      entries.sort((left, right) => (Number(left[1]) || 0) - (Number(right[1]) || 0));
      const keysToRemove = entries
        .slice(0, entries.length - MAX_IGNORED_PER_SITE)
        .map(([key]) => key);
      await area.remove(keysToRemove);
      for (const key of keysToRemove) {
        delete stored[key];
      }
      return stored;
    }

    function handleIgnoredStorageChanges(changes, areaName) {
      const expectedArea = state.incognito ? "session" : "local";
      if (!state.siteKey || areaName !== expectedArea) {
        return;
      }

      const prefix = ignoreStoragePrefix(state.siteKey);
      let changed = false;
      for (const [storageKey, change] of Object.entries(changes || {})) {
        if (!storageKey.startsWith(prefix)) {
          continue;
        }
        const imageKey = storageKey.slice(prefix.length);
        if (!validIgnoredKey(imageKey)) {
          continue;
        }

        const exists = Boolean(change && change.newValue !== undefined);
        if (exists && !state.ignoredKeys.has(imageKey)) {
          state.ignoredKeys.add(imageKey);
          for (const image of state.images) {
            if (ignoredKey(image) === imageKey) {
              state.selected.delete(image.url);
            }
          }
          changed = true;
        } else if (!exists && state.ignoredKeys.delete(imageKey)) {
          changed = true;
        }
      }

      if (changed) {
        if (!state.busy) {
          renderImages();
        }
      }
    }

    function ignoredKey(image) {
      if (!image || typeof image !== "object") {
        return "";
      }
      if (ignoredKeyByImage.has(image)) {
        return ignoredKeyByImage.get(image);
      }
      const key = Core.ignoreKeyForUrl(image.url);
      ignoredKeyByImage.set(image, key);
      return key;
    }

    function isImageIgnored(image) {
      if (!state.ignoredKeys.size) {
        return false;
      }
      const key = ignoredKey(image);
      return Boolean(key && state.ignoredKeys.has(key));
    }

    function focusIgnoredToggle() {
      const target = elements["smart-filter-panel"].matches(":popover-open")
        ? elements["ignored-button"] : elements["smart-filters-button"];
      try {
        target.focus({ preventScroll: true });
      } catch (_error) {
        target.focus();
      }
    }

    function persistIgnoredMutation(action, imageKey) {
      const siteKey = state.siteKey;
      const incognito = state.incognito;
      if (!siteKey || !validIgnoredKey(imageKey)) {
        return Promise.reject(new Error(t("The ignore rule is invalid.")));
      }

      const storageKey = `${ignoreStoragePrefix(siteKey)}${imageKey}`;
      ignoreWriteQueue = ignoreWriteQueue
        .catch(() => undefined)
        .then(async () => {
          const area = ignoreStorageArea(incognito);
          if (action !== "add") {
            await area.remove(storageKey);
            return;
          }

          await area.set({ [storageKey]: Date.now() });
          let stored = await ignoreRuleEntries(area);
          stored = await pruneIgnoredStorage(area, stored);
          await pruneSiteIgnoredStorage(area, stored, siteKey);
        });
      return ignoreWriteQueue;
    }

    function clearPersistedIgnoredRules() {
      const siteKey = state.siteKey;
      const incognito = state.incognito;
      if (!siteKey) {
        return Promise.resolve();
      }

      const prefix = ignoreStoragePrefix(siteKey);
      ignoreWriteQueue = ignoreWriteQueue
        .catch(() => undefined)
        .then(async () => {
          const area = ignoreStorageArea(incognito);
          const stored = await ignoreRuleEntries(area);
          const keys = Object.keys(stored || {}).filter((key) => key.startsWith(prefix));
          if (keys.length) {
            await area.remove(keys);
          }
        });
      return ignoreWriteQueue;
    }

    async function ignoreImage(image) {
      const key = ignoredKey(image);
      if (!state.siteKey || !key) {
        setNotice(t("This media item cannot be added to the ignore list."), "error");
        return;
      }
      if (!state.ignoredKeys.has(key) && state.ignoredKeys.size >= MAX_IGNORED_PER_SITE) {
        setNotice(t("This website already has the maximum of {count} ignored media rules.", { count: MAX_IGNORED_PER_SITE }), "error");
        return;
      }

      state.ignoredKeys.add(key);
      for (const candidate of state.images) {
        if (ignoredKey(candidate) === key) {
          state.selected.delete(candidate.url);
        }
      }
      const ignored = { filename: friendlyFilename(image) };
      setNotice(state.incognito
        ? t("Ignored {filename} for this private session. Use the Ignored view to restore it.", ignored)
        : t("Ignored {filename} on this website. Use the Ignored view to restore it.", ignored));
      renderImages();
      focusIgnoredToggle();
      try {
        await persistIgnoredMutation("add", key);
      } catch (error) {
        setNotice(t("The media item is hidden for now, but Firefox could not remember it: {error}", { error: errorText(error) }), "error");
      }
    }

    async function restoreImage(image) {
      const key = ignoredKey(image);
      if (!key) {
        return;
      }
      state.ignoredKeys.delete(key);
      for (const candidate of state.images) {
        if (ignoredKey(candidate) === key) {
          state.selected.delete(candidate.url);
        }
      }
      setNotice(t("Restored {filename}. It remains unselected.", { filename: friendlyFilename(image) }));
      renderImages();
      focusIgnoredToggle();
      try {
        await persistIgnoredMutation("remove", key);
      } catch (error) {
        setNotice(t("The media item is restored for now, but Firefox could not remember it: {error}", { error: errorText(error) }), "error");
      }
    }

    async function restoreAllIgnoredImages() {
      if (
        state.ignoredKeys.size > 1 &&
        !window.confirm(
          t("Restore all {count} ignored-media rules for this website? Restored items will remain unselected.",
            { count: state.ignoredKeys.size.toLocaleString() })
        )
      ) {
        return;
      }
      const keysToRestore = new Set(state.ignoredKeys);
      for (const image of state.images) {
        if (keysToRestore.has(ignoredKey(image))) {
          state.selected.delete(image.url);
        }
      }
      state.ignoredKeys.clear();
      setNotice(t("Restored all ignored-media rules for this website. Restored items remain unselected."));
      renderImages();
      focusIgnoredToggle();
      try {
        await clearPersistedIgnoredRules();
      } catch (error) {
        setNotice(t("The media items are restored for now, but Firefox could not clear the stored rules: {error}", { error: errorText(error) }), "error");
      }
    }

    return {
      focusIgnoredToggle, handleIgnoredStorageChanges, ignoreImage, ignoreRuleEntries, ignoreStorageArea,
      ignoreStoragePrefix, isImageIgnored, pruneIgnoredStorage, restoreAllIgnoredImages, restoreImage,
      validIgnoredKey
    };
  }

  const api = Object.freeze({ create });
  globalScope.AnyDownloadManagerIgnoreRules = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
