(function attachAnyDownloadStoryPrivacy(root) {
  "use strict";

  // Anonymous story viewing on instagram.com, on unless the user turns it off.
  //
  // The background page keeps one dynamic content script registered on
  // www.instagram.com: instagram-story-guard.js, in the page's own world at
  // document_start. It drops the single request that marks a story as seen, so
  // watching a story on Instagram does not list the user among its viewers.
  //
  // The script needs access to www.instagram.com, which the manifest asks for
  // at install. If the user removes that access in Firefox, nothing is
  // registered and Settings offers to ask for it again.

  const SETTING_KEY = "instagramAnonymousStories";
  const SCRIPT_ID = "anydownload-instagram-story-guard";
  const SCRIPT_FILE = "shared/instagram-story-guard.js";
  const ORIGIN = "*://www.instagram.com/*";
  const SYNC_MESSAGE = "STORY_PRIVACY_SYNC";

  function permissionRequest() {
    return { origins: [ORIGIN] };
  }

  // Missing means never changed: the feature is on by default.
  function enabledFrom(stored) {
    return !(stored && stored[SETTING_KEY] === false);
  }

  async function readEnabled(browserObject) {
    try {
      return enabledFrom(await browserObject.storage.local.get(SETTING_KEY));
    } catch (_error) {
      return true;
    }
  }

  async function hasAccess(browserObject) {
    const permissions = browserObject.permissions;
    if (!permissions || typeof permissions.contains !== "function") {
      return false;
    }
    try {
      return Boolean(await permissions.contains(permissionRequest()));
    } catch (_error) {
      return false;
    }
  }

  function scriptDefinition() {
    return {
      id: SCRIPT_ID,
      matches: [ORIGIN],
      js: [SCRIPT_FILE],
      runAt: "document_start",
      world: "MAIN",
      allFrames: false,
      persistAcrossSessions: true
    };
  }

  async function registered(scripting) {
    const scripts = await scripting.getRegisteredContentScripts({ ids: [SCRIPT_ID] });
    return Array.isArray(scripts) && scripts.find((script) => script && script.id === SCRIPT_ID) || null;
  }

  // Whether a registration Firefox kept is this version's. Firefox may name
  // the file with the add-on's base address and leave out fields it does
  // not report.
  function currentRegistration(script) {
    const wanted = scriptDefinition();
    const js = Array.isArray(script.js) ? script.js.map(String) : [];
    return js.length === 1 && (js[0] === SCRIPT_FILE || js[0].endsWith(`/${SCRIPT_FILE}`)) &&
      Array.isArray(script.matches) && script.matches.length === 1 && script.matches[0] === ORIGIN &&
      ["runAt", "world", "allFrames", "persistAcrossSessions"].every((key) =>
        script[key] === undefined || script[key] === wanted[key]);
  }

  // Makes the registration match the setting and the granted access.
  async function apply(browserObject) {
    const scripting = browserObject.scripting;
    const [enabled, access] = await Promise.all([readEnabled(browserObject), hasAccess(browserObject)]);
    const wanted = enabled && access;
    if (!scripting || typeof scripting.getRegisteredContentScripts !== "function") {
      return { enabled, access, active: false };
    }
    const present = await registered(scripting);
    if (wanted && !present) {
      await scripting.registerContentScripts([scriptDefinition()]);
    } else if (wanted && !currentRegistration(present) && typeof scripting.updateContentScripts === "function") {
      // A registration kept from an earlier version takes this version's
      // file. A current one is left alone: Firefox writes every update of
      // a lasting registration to disk, and this runs on every wake.
      await scripting.updateContentScripts([scriptDefinition()]);
    } else if (!wanted && present) {
      await scripting.unregisterContentScripts({ ids: [SCRIPT_ID] });
    }
    return { enabled, access, active: wanted };
  }

  function attachToBackground(browserObject) {
    /** @type {Promise<unknown>} */
    let queue = Promise.resolve();
    // One change at a time: two overlapping registrations of the same id fail.
    function sync() {
      const run = queue.then(() => apply(browserObject));
      queue = run.catch((error) => {
        console.error("AnyDownload could not update anonymous story viewing.", error);
      });
      return run;
    }

    const storage = browserObject.storage;
    if (storage && storage.onChanged && typeof storage.onChanged.addListener === "function") {
      storage.onChanged.addListener((changes, area) => {
        if (area === "local" && changes && Object.prototype.hasOwnProperty.call(changes, SETTING_KEY)) {
          sync().catch(() => undefined);
        }
      });
    }
    const permissions = browserObject.permissions;
    for (const event of [permissions && permissions.onAdded, permissions && permissions.onRemoved]) {
      if (event && typeof event.addListener === "function") {
        event.addListener(() => {
          sync().catch(() => undefined);
        });
      }
    }
    const runtime = browserObject.runtime;
    if (runtime && runtime.onMessage && typeof runtime.onMessage.addListener === "function") {
      runtime.onMessage.addListener((message) => {
        if (!message || message.type !== SYNC_MESSAGE) {
          return undefined;
        }
        return sync().then(
          (state) => ({ ok: true, ...state }),
          (error) => ({ ok: false, error: error && error.message ? error.message : String(error) })
        );
      });
    }
    // Every evaluation of the background page: installs, updates and restarts
    // all pass through here, and a registration Firefox dropped comes back.
    sync().catch(() => undefined);
    return { sync };
  }

  const api = Object.freeze({
    ORIGIN,
    SCRIPT_FILE,
    SCRIPT_ID,
    SETTING_KEY,
    SYNC_MESSAGE,
    apply,
    attachToBackground,
    enabledFrom,
    hasAccess,
    permissionRequest,
    readEnabled,
    scriptDefinition
  });

  root.AnyDownloadStoryPrivacy = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }

  const inBackgroundPage = Boolean(
    root.location && /\/_generated_background_page\.html$/.test(String(root.location.pathname || ""))
  );
  if (inBackgroundPage && root.browser && root.browser.runtime) {
    attachToBackground(root.browser);
  }
})(typeof globalThis === "object" ? globalThis : this);
