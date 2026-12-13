(function attachAnyDownloadSettingsPage(root) {
  "use strict";

  // One place for the choices that otherwise live next to the feature they
  // belong to: the download queue, streaming video and keyboard shortcuts.
  // Every control saves on change; nothing here needs a Save button.

  const inNode = typeof module === "object" && Boolean(module.exports);
  const I18n = root.AnyDownloadI18n || (inNode ? require("../shared/i18n.js") : null);
  const Streams = root.AnyDownloadStreams || (inNode ? require("../shared/streams.js") : null);
  const Catcher = root.AnyDownloadStreamCatcher || (inNode ? require("../shared/stream-catcher.js") : null);
  const StoryPrivacy = root.AnyDownloadStoryPrivacy || (inNode ? require("../shared/story-privacy.js") : null);
  const { t, localize } = I18n;

  const ENGINE_KEY = "videoEngineEnabled";
  const DOWNLOAD_CONTROL_IDS = Object.freeze([
    "concurrency-select",
    "conflict-select",
    "auto-retry-checkbox",
    "notify-checkbox"
  ]);
  // Shown in this order; a command Firefox does not report is left out.
  const COMMAND_LABELS = Object.freeze({
    _execute_action: () => t("Open AnyDownload for the current page"),
    _execute_sidebar_action: () => t("Open or close the AnyDownload Sidebar"),
    "open-manager": () => t("Open the media manager in a tab"),
    "open-downloads": () => t("Open the Downloads page")
  });

  function errorText(error) {
    return localize(String(error && error.message ? error.message : error));
  }

  async function initializeSettingsPage(options) {
    const settings = options || {};
    const browserObject = settings.browser || root.browser;
    const documentObject = settings.document || root.document;
    const windowObject = settings.window || root;
    const navigatorObject = settings.navigator || root.navigator;
    const byId = (id) => documentObject.getElementById(id);
    const state = {
      download: null,
      stream: Streams.normalizeSettings(null),
      catcher: false,
      engine: false,
      stories: { enabled: true, access: false }
    };

    // --- Downloads ---------------------------------------------------------------

    function showDownloadSettings() {
      const loaded = Boolean(state.download);
      for (const id of DOWNLOAD_CONTROL_IDS) {
        byId(id).disabled = !loaded;
      }
      if (!loaded) {
        return;
      }
      byId("concurrency-select").value = String(state.download.concurrency);
      byId("conflict-select").value = String(state.download.conflictAction);
      byId("auto-retry-checkbox").checked = state.download.autoRetry === true;
      byId("notify-checkbox").checked = state.download.notifyOnComplete === true;
      if (!browserObject.notifications || typeof browserObject.notifications.create !== "function") {
        byId("notify-checkbox").disabled = true;
        byId("notify-checkbox").title = t("Notifications are not available in this Firefox.");
      }
    }

    async function exchangeDownloadSettings(message, failure) {
      const response = await browserObject.runtime.sendMessage({ type: "DOWNLOAD_SETTINGS", ...message });
      if (!response || !response.ok || !response.settings) {
        throw new Error(response && response.error || failure);
      }
      state.download = response.settings;
    }

    async function loadDownloadSettings() {
      try {
        await exchangeDownloadSettings({ action: "get" }, t("The download settings did not load."));
        byId("download-status").textContent = "";
      } catch (error) {
        byId("download-status").textContent = t("Settings unavailable: {error}", { error: errorText(error) });
      }
      showDownloadSettings();
    }

    async function saveDownloadSetting(key, value) {
      byId("download-status").textContent = "";
      try {
        await exchangeDownloadSettings(
          { action: "set", settings: { [key]: value } },
          t("Firefox could not save this setting.")
        );
        byId("download-status").textContent = t("Saved.");
      } catch (error) {
        byId("download-status").textContent = t("Not saved: {error}", { error: errorText(error) });
      }
      // Shows the stored values again, which also undoes a rejected change.
      showDownloadSettings();
    }

    // --- Streaming video ---------------------------------------------------------

    async function loadStreamSettings() {
      try {
        const stored = await browserObject.storage.local.get(Streams.SETTINGS_KEY);
        state.stream = Streams.normalizeSettings(stored && stored[Streams.SETTINGS_KEY]);
      } catch (_error) {
        state.stream = Streams.normalizeSettings(null);
      }
      byId("stream-concurrency-select").value = String(state.stream.concurrency);
      byId("stream-concurrency-select").disabled = false;
    }

    async function saveStreamConcurrency(value) {
      const next = Streams.normalizeSettings({ ...state.stream, concurrency: value });
      try {
        await browserObject.storage.local.set({ [Streams.SETTINGS_KEY]: next });
        state.stream = next;
        byId("stream-status").textContent = t("Saved.");
      } catch (error) {
        byId("stream-status").textContent = t("Not saved: {error}", { error: errorText(error) });
      }
      byId("stream-concurrency-select").value = String(state.stream.concurrency);
    }

    function paintCatcher() {
      byId("catcher-state").textContent = state.catcher ? t("On") : t("Off");
      byId("catcher-button").textContent = state.catcher ? t("Turn off") : t("Turn on");
      byId("catcher-button").disabled = false;
    }

    // Says what turning a feature off leaves behind: access to all websites
    // may still be in use by another feature, so it is not withdrawn here.
    async function paintAccessNote() {
      let broad = false;
      try {
        broad = Boolean(await browserObject.permissions.contains({ origins: ["<all_urls>"] }));
      } catch (_error) {
        broad = false;
      }
      byId("access-note").textContent = broad && !state.catcher && !state.engine
        ? t("AnyDownload still has access to all websites, which the Sidebar's auto-follow may use. You can remove it in Firefox: Extensions and themes, AnyDownload, Permissions.")
        : "";
    }

    function toggleCatcher() {
      const permissions = browserObject.permissions;
      const button = byId("catcher-button");
      button.disabled = true;
      // permissions.request must be called directly in the click handler.
      const change = state.catcher
        ? Promise.resolve(permissions.remove({ permissions: ["webRequest"] })).then(() => false)
        : Promise.resolve(permissions.request(Catcher.permissionRequest())).then(async (granted) => {
          if (granted) {
            await Promise.resolve(browserObject.runtime.sendMessage({ type: Catcher.SYNC_MESSAGE })).catch(() => undefined);
          }
          return Boolean(granted);
        });
      return change.then((enabled) => {
        const asked = !state.catcher;
        state.catcher = enabled;
        paintCatcher();
        if (asked && !enabled) {
          byId("catcher-state").textContent = t("Off. Network detection cannot work without access to all websites.");
        } else if (enabled) {
          byId("catcher-state").textContent = t("On. Reload a page with a video and start it: its stream then shows up in AnyDownload.");
        }
        return paintAccessNote();
      }).catch((error) => {
        paintCatcher();
        byId("catcher-state").textContent = errorText(error);
      });
    }

    async function engineInstalled() {
      try {
        const response = await windowObject.fetch(browserObject.runtime.getURL("engine/runtime/manifest.json"));
        return Boolean(response && response.ok);
      } catch (_error) {
        return false;
      }
    }

    function paintEngine() {
      byId("engine-state").textContent = state.engine ? t("On") : t("Off");
      byId("engine-button").hidden = !state.engine;
    }

    async function loadStreamingFeatures() {
      state.catcher = Catcher ? await Catcher.isEnabled(browserObject) : false;
      paintCatcher();
      if (await engineInstalled()) {
        try {
          const stored = await browserObject.storage.local.get(ENGINE_KEY);
          state.engine = stored[ENGINE_KEY] === true;
        } catch (_error) {
          state.engine = false;
        }
        byId("engine-row").hidden = false;
        paintEngine();
      }
      await paintAccessNote();
    }

    async function turnEngineOff() {
      try {
        await browserObject.storage.local.set({ [ENGINE_KEY]: false });
        state.engine = false;
      } catch (error) {
        byId("engine-state").textContent = errorText(error);
        return;
      }
      paintEngine();
      await paintAccessNote();
    }

    // --- Instagram ---------------------------------------------------------------

    function paintStoryPrivacy(message) {
      const checkbox = byId("story-privacy-checkbox");
      checkbox.checked = state.stories.enabled;
      checkbox.disabled = false;
      const blocked = state.stories.enabled && !state.stories.access;
      byId("story-privacy-access").hidden = !blocked;
      byId("story-privacy-status").textContent = blocked
        ? t("Not working: AnyDownload has no access to instagram.com. Allow it to watch stories anonymously.")
        : message || "";
    }

    async function loadStoryPrivacy() {
      state.stories = {
        enabled: await StoryPrivacy.readEnabled(browserObject),
        access: await StoryPrivacy.hasAccess(browserObject)
      };
      paintStoryPrivacy();
    }

    // The background page registers or removes the page script when the
    // setting or the access changes; asking it to sync settles that first.
    async function syncStoryPrivacy() {
      await Promise.resolve(browserObject.runtime.sendMessage({ type: StoryPrivacy.SYNC_MESSAGE })).catch(() => undefined);
    }

    async function saveStoryPrivacy(enabled) {
      try {
        await browserObject.storage.local.set({ [StoryPrivacy.SETTING_KEY]: enabled });
        state.stories.enabled = enabled;
        await syncStoryPrivacy();
        paintStoryPrivacy(t("Saved. Reload open Instagram pages to apply it."));
      } catch (error) {
        paintStoryPrivacy(t("Not saved: {error}", { error: errorText(error) }));
      }
    }

    function requestStoryAccess() {
      const button = byId("story-privacy-access");
      button.disabled = true;
      // permissions.request must be called directly in the click handler.
      return Promise.resolve(browserObject.permissions.request(StoryPrivacy.permissionRequest()))
        .then(async (granted) => {
          state.stories.access = Boolean(granted);
          if (granted) {
            await syncStoryPrivacy();
          }
          paintStoryPrivacy(granted ? t("On. Reload open Instagram pages to apply it.") : "");
        })
        .catch((error) => {
          paintStoryPrivacy(errorText(error));
        })
        .finally(() => {
          button.disabled = false;
        });
    }

    // --- Keyboard shortcuts ------------------------------------------------------

    async function loadShortcuts() {
      const list = byId("shortcut-list");
      const commands = browserObject.commands;
      if (!commands || typeof commands.getAll !== "function") {
        byId("shortcut-note").textContent = t("This Firefox has no keyboard shortcuts for add-ons.");
        return;
      }
      let known = [];
      try {
        known = await commands.getAll();
      } catch (_error) {
        known = [];
      }
      const rows = [];
      for (const [name, label] of Object.entries(COMMAND_LABELS)) {
        const command = (Array.isArray(known) ? known : []).find((candidate) => candidate && candidate.name === name);
        if (!command) {
          continue;
        }
        const row = documentObject.createElement("div");
        const term = documentObject.createElement("dt");
        term.textContent = label();
        const value = documentObject.createElement("dd");
        if (command.shortcut) {
          const key = documentObject.createElement("kbd");
          key.textContent = String(command.shortcut);
          value.append(key);
        } else {
          value.textContent = t("Not set");
        }
        row.append(term, value);
        rows.push(row);
      }
      list.replaceChildren(...rows);
      if (typeof commands.openShortcutSettings === "function") {
        byId("shortcut-button").hidden = false;
        byId("shortcut-button").addEventListener("click", () => {
          Promise.resolve(commands.openShortcutSettings()).catch(() => undefined);
        });
      } else {
        byId("shortcut-note").textContent = t("To change a shortcut, open Extensions and themes in Firefox, choose the gear menu, then Manage Extension Shortcuts.");
      }
    }

    // --- Wiring ------------------------------------------------------------------

    byId("concurrency-select").addEventListener("change", () =>
      saveDownloadSetting("concurrency", Number(byId("concurrency-select").value)));
    byId("conflict-select").addEventListener("change", () =>
      saveDownloadSetting("conflictAction", String(byId("conflict-select").value)));
    byId("auto-retry-checkbox").addEventListener("change", () =>
      saveDownloadSetting("autoRetry", byId("auto-retry-checkbox").checked === true));
    byId("notify-checkbox").addEventListener("change", () =>
      saveDownloadSetting("notifyOnComplete", byId("notify-checkbox").checked === true));
    byId("stream-concurrency-select").addEventListener("change", () =>
      saveStreamConcurrency(Number(byId("stream-concurrency-select").value)));
    byId("catcher-button").addEventListener("click", () => toggleCatcher());
    byId("engine-button").addEventListener("click", () => turnEngineOff());
    byId("story-privacy-checkbox").addEventListener("change", () =>
      saveStoryPrivacy(byId("story-privacy-checkbox").checked === true));
    byId("story-privacy-access").addEventListener("click", () => requestStoryAccess());
    if (/Mac|iPhone|iPad/i.test(String(navigatorObject && navigatorObject.platform || ""))) {
      byId("modifier-key").textContent = "⌘";
    }

    await Promise.all([
      loadDownloadSettings(),
      loadStreamSettings(),
      loadStreamingFeatures(),
      loadStoryPrivacy(),
      loadShortcuts()
    ]);
    return { state, toggleCatcher, requestStoryAccess };
  }

  const api = Object.freeze({ COMMAND_LABELS, ENGINE_KEY, initializeSettingsPage });

  root.AnyDownloadSettingsPage = api;
  if (inNode) {
    module.exports = api;
  }

  if (root.document && root.browser && !root.AnyDownloadSettingsPageManualStart) {
    const start = () => {
      initializeSettingsPage().catch((error) => {
        console.error("AnyDownload settings failed to initialize", error);
      });
    };
    if (root.document.readyState === "loading") {
      root.document.addEventListener("DOMContentLoaded", start, { once: true });
    } else {
      start();
    }
  }
})(typeof globalThis === "object" ? globalThis : this);
