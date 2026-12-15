(function attachManagerSidebarFollow(globalScope) {
  "use strict";

  // The Firefox Sidebar following the active tab: rescans when the tab or
  // its page changes, and the access that needs.
  function create(deps) {
    const {
      clearStreamStrip, elements, errorText, resetSidebarPageState, saveCurrentGallery, scanPage,
      setIncognitoContext, setNotice, SIDEBAR_SCAN_DEBOUNCE_MS, sidebarMode, startLiveCapture,
      startNewSourcePage, state, stopGalleryCollection, stopLiveCapture
    } = deps;
    const { t } = globalScope.AnyDownloadI18n;
    const SIDEBAR_ALL_URLS_PERMISSION = Object.freeze({ origins: ["<all_urls>"] });
    let sidebarFollowGeneration = 0;
    let sidebarFollowTimer = null;
    let sidebarFollowRequest = null;
    let sidebarFollowRunning = false;

    function isNormalSidebarTab(tab) {
      const value = String(tab && tab.url || "").trim();
      if (!value) {
        // Without host access Firefox may omit tab.url. Treat that as unknown so
        // a failed scan reveals the permission CTA instead of hiding it as if
        // this were a known protected page.
        return true;
      }
      try {
        const protocol = new URL(value).protocol;
        return protocol === "http:" || protocol === "https:" || protocol === "file:";
      } catch (_error) {
        return false;
      }
    }

    function updateSidebarFollowButton() {
      const button = elements["sidebar-follow-button"];
      if (!button) {
        return;
      }
      button.hidden = !sidebarMode || state.sidebarHasBroadAccess || !state.sidebarPermissionNeeded;
      button.disabled = false;
    }

    function revealSidebarFollowPermission() {
      if (!sidebarMode || state.sidebarHasBroadAccess) {
        return;
      }
      state.sidebarPermissionNeeded = true;
      updateSidebarFollowButton();
    }

    function showSidebarLoading(tab) {
      state.sidebarPermissionNeeded = !state.sidebarHasBroadAccess;
      updateSidebarFollowButton();
      resetSidebarPageState(
        tab && tab.title ? tab.title : t("Loading the active page…"),
        t("Waiting for the active page to finish loading…")
      );
    }

    function showProtectedSidebarPage(tab) {
      state.sidebarPermissionNeeded = false;
      updateSidebarFollowButton();
      resetSidebarPageState(
        tab && tab.title ? tab.title : t("This page cannot be scanned"),
        t("Firefox does not allow extensions to inspect this page. Switch to a normal website and the sidebar will update automatically.")
      );
    }

    function sidebarScanStillCurrent(settings) {
      return !settings.sidebarFollow || (
        sidebarMode &&
        settings.sidebarGeneration === sidebarFollowGeneration &&
        (!Number.isInteger(settings.tabId) || settings.tabId === state.sourceTabId)
      );
    }

    function cancelScheduledSidebarFollow() {
      sidebarFollowGeneration += 1;
      sidebarFollowRequest = null;
      if (sidebarFollowTimer !== null) {
        clearTimeout(sidebarFollowTimer);
        sidebarFollowTimer = null;
      }
    }

    function beginSidebarTransition(tabId, tab) {
      saveCurrentGallery();
      stopGalleryCollection();
      cancelScheduledSidebarFollow();
      startNewSourcePage();
      if (state.liveCapture) {
        stopLiveCapture();
      }
      state.sourceTabId = Number.isInteger(tabId) ? tabId : null;
      state.sourceWindowId = tab && Number.isInteger(tab.windowId) ? tab.windowId : null;
      clearStreamStrip();
      if (tab) {
        setIncognitoContext(tab.incognito);
      }
      if (tab && !isNormalSidebarTab(tab)) {
        showProtectedSidebarPage(tab);
      } else {
        showSidebarLoading(tab);
      }
      return sidebarFollowGeneration;
    }

    function scheduleSidebarFollowScan(tabId, delay) {
      if (!sidebarMode || !Number.isInteger(tabId)) {
        return;
      }
      cancelScheduledSidebarFollow();
      if (state.liveCapture) {
        stopLiveCapture();
      }
      state.sourceTabId = tabId;
      const request = {
        generation: sidebarFollowGeneration,
        tabId
      };
      sidebarFollowRequest = request;
      sidebarFollowTimer = setTimeout(() => {
        sidebarFollowTimer = null;
        runSidebarFollowScan(request);
      }, delay == null ? SIDEBAR_SCAN_DEBOUNCE_MS : delay);
    }

    function retrySidebarFollowScan(request) {
      if (
        request !== sidebarFollowRequest ||
        request.generation !== sidebarFollowGeneration ||
        sidebarFollowTimer !== null
      ) {
        return;
      }
      sidebarFollowTimer = setTimeout(() => {
        sidebarFollowTimer = null;
        runSidebarFollowScan(request);
      }, SIDEBAR_SCAN_DEBOUNCE_MS);
    }

    async function runSidebarFollowScan(request) {
      if (
        request !== sidebarFollowRequest ||
        request.generation !== sidebarFollowGeneration
      ) {
        return;
      }
      if (sidebarFollowRunning || state.busy) {
        retrySidebarFollowScan(request);
        return;
      }

      sidebarFollowRunning = true;
      try {
        const tab = await browser.tabs.get(request.tabId);
        if (
          request !== sidebarFollowRequest ||
          request.generation !== sidebarFollowGeneration
        ) {
          return;
        }
        if (
          !tab.active ||
          !Number.isInteger(state.sidebarWindowId) ||
          tab.windowId !== state.sidebarWindowId
        ) {
          return;
        }
        state.sourceTabId = tab.id;
        state.sourceWindowId = tab.windowId;
        setIncognitoContext(tab.incognito);
        if (!isNormalSidebarTab(tab)) {
          showProtectedSidebarPage(tab);
          return;
        }
        if (tab.status === "loading") {
          showSidebarLoading(tab);
          return;
        }
        const scanned = await scanPage({
          tabId: tab.id,
          sidebarFollow: true,
          sidebarGeneration: request.generation
        });
        if (scanned && request.generation === sidebarFollowGeneration) {
          await startLiveCapture({ skipInitialScan: true, quiet: true });
        }
      } catch (error) {
        if (
          request === sidebarFollowRequest &&
          request.generation === sidebarFollowGeneration
        ) {
          resetSidebarPageState(
            t("The active tab is unavailable"),
            t("Firefox could not read the active tab. The sidebar will retry when its page changes. ({error})", { error: errorText(error) }),
            "error"
          );
        }
      } finally {
        sidebarFollowRunning = false;
        if (request === sidebarFollowRequest) {
          sidebarFollowRequest = null;
        }
      }
    }

    async function handleSidebarTabActivated(activeInfo) {
      if (
        !sidebarMode ||
        !Number.isInteger(state.sidebarWindowId) ||
        activeInfo.windowId !== state.sidebarWindowId
      ) {
        return;
      }

      const generation = beginSidebarTransition(activeInfo.tabId, null);
      try {
        const tab = await browser.tabs.get(activeInfo.tabId);
        if (
          generation !== sidebarFollowGeneration ||
          tab.id !== state.sourceTabId ||
          tab.windowId !== state.sidebarWindowId ||
          !tab.active
        ) {
          return;
        }
        state.sourceWindowId = tab.windowId;
        setIncognitoContext(tab.incognito);
        if (!isNormalSidebarTab(tab)) {
          showProtectedSidebarPage(tab);
        } else if (tab.status === "loading") {
          showSidebarLoading(tab);
        } else {
          scheduleSidebarFollowScan(tab.id);
        }
      } catch (error) {
        if (generation === sidebarFollowGeneration) {
          resetSidebarPageState(
            t("The active tab is unavailable"),
            t("Firefox could not read the active tab. ({error})", { error: errorText(error) }),
            "error"
          );
        }
      }
    }

    async function scanCurrentSidebarTab() {
      const query = { active: true };
      if (Number.isInteger(state.sidebarWindowId)) {
        query.windowId = state.sidebarWindowId;
      } else {
        query.currentWindow = true;
      }
      const tabs = await browser.tabs.query(query);
      const tab = tabs[0];
      if (!tab) {
        resetSidebarPageState(t("No active page"), t("No active page was found in this Firefox window."), "error");
        return;
      }
      if (!Number.isInteger(state.sidebarWindowId) && Number.isInteger(tab.windowId)) {
        state.sidebarWindowId = tab.windowId;
      }
      setIncognitoContext(tab.incognito);
      if (!isNormalSidebarTab(tab)) {
        beginSidebarTransition(tab.id, tab);
        return;
      }
      if (tab.status === "loading") {
        beginSidebarTransition(tab.id, tab);
        return;
      }
      scheduleSidebarFollowScan(tab.id, 0);
    }

    async function requestSidebarFollowPermission() {
      const button = elements["sidebar-follow-button"];
      if (!sidebarMode || !button) {
        return;
      }
      button.disabled = true;
      try {
        const granted = await browser.permissions.request(SIDEBAR_ALL_URLS_PERMISSION);
        state.sidebarHasBroadAccess = Boolean(granted);
        state.sidebarPermissionNeeded = !granted;
        updateSidebarFollowButton();
        if (!granted) {
          setNotice(
            t("Site access was not granted. The sidebar can still scan pages opened through AnyDownload, but it cannot follow every tab automatically."),
            "error"
          );
          return;
        }
        setNotice(t("Automatic sidebar updates are enabled for normal websites."), "success");
        await scanCurrentSidebarTab();
      } catch (error) {
        state.sidebarPermissionNeeded = true;
        updateSidebarFollowButton();
        setNotice(t("Firefox could not request site access. ({error})", { error: errorText(error) }), "error");
      } finally {
        if (!button.hidden) {
          button.disabled = false;
        }
      }
    }

    function wireSidebarPermissionLifecycle() {
      if (!sidebarMode || !browser.permissions || typeof browser.permissions.contains !== "function") {
        return;
      }

      async function refreshPermissionState(showRemovalNotice) {
        const previouslyGranted = state.sidebarHasBroadAccess;
        try {
          state.sidebarHasBroadAccess = await browser.permissions.contains(SIDEBAR_ALL_URLS_PERMISSION);
        } catch (_error) {
          state.sidebarHasBroadAccess = false;
        }
        state.sidebarPermissionNeeded = !state.sidebarHasBroadAccess;
        updateSidebarFollowButton();
        if (showRemovalNotice && previouslyGranted && !state.sidebarHasBroadAccess) {
          setNotice(
            t("Automatic sidebar updates are off because site access was removed. Enable auto-follow to turn them back on."),
            "error"
          );
        }
      }

      if (browser.permissions.onAdded) {
        browser.permissions.onAdded.addListener(() => {
          refreshPermissionState(false);
        });
      }
      if (browser.permissions.onRemoved) {
        browser.permissions.onRemoved.addListener(() => {
          refreshPermissionState(true);
        });
      }
    }

    async function initializeSidebarContext() {
      if (!sidebarMode) {
        updateSidebarFollowButton();
        return;
      }
      try {
        const owningWindow = await browser.windows.getCurrent();
        if (owningWindow && Number.isInteger(owningWindow.id)) {
          state.sidebarWindowId = owningWindow.id;
        }
      } catch (_error) {
        // The active-tab fallback below can still identify the owning browser window.
      }
      if (!Number.isInteger(state.sidebarWindowId)) {
        try {
          const tabs = await browser.tabs.query({ active: true, currentWindow: true });
          if (tabs[0] && Number.isInteger(tabs[0].windowId)) {
            state.sidebarWindowId = tabs[0].windowId;
          }
        } catch (_error) {
          // The regular scan will surface a friendly error if no window can be found.
        }
      }
      try {
        state.sidebarHasBroadAccess = await browser.permissions.contains(SIDEBAR_ALL_URLS_PERMISSION);
      } catch (_error) {
        state.sidebarHasBroadAccess = false;
      }
      state.sidebarPermissionNeeded = !state.sidebarHasBroadAccess;
      updateSidebarFollowButton();
    }

    return {
      beginSidebarTransition, cancelScheduledSidebarFollow, handleSidebarTabActivated,
      initializeSidebarContext, isNormalSidebarTab, requestSidebarFollowPermission,
      revealSidebarFollowPermission, scanCurrentSidebarTab, scheduleSidebarFollowScan,
      showProtectedSidebarPage, sidebarScanStillCurrent, updateSidebarFollowButton,
      wireSidebarPermissionLifecycle
    };
  }

  const api = Object.freeze({ create });
  globalScope.AnyDownloadManagerSidebarFollow = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
