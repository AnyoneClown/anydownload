(function initializePopup(globalScope) {
  "use strict";

  // Interface text goes through t() and tn(); English text from elsewhere
  // (collector warnings, background replies) through localize().
  const { t, tn, localize } = globalScope.AnyDownloadI18n;
  // Helpers in popup/manager-helpers.js.
  const {
    accumulateLiveImages, canRetainSameInstagramRoute, collectLiveGalleryFingerprint,
    createDimensionProbeScheduler, downloadBatchNotice, hostPermissionPatternsForImages, launchOptionsFromUrl,
    matchesInstagramCollectionFilter, mediaIdentityKey, mediaUrlLength, mergeInstagramCollections,
    mergeMediaRecord, normalizedInstagramCollections, normalizedMediaIdentity, readCollectorProgress,
    reconcileScanSelection, renderFilenameBatch, sourceTabIdFromUrl
  } = globalScope.AnyDownloadManagerHelpers;

  const Core = globalThis.ImageDownloaderCore;
  const Telegram = globalThis.AnyDownloadTelegram;
  const collectImagesFromPage = globalThis.ImageDownloaderCollector;
  const FapFolder = globalThis.AnyDownloadFapFolder;
  const collectFapFolderMediaFromPage = globalThis.AnyDownloadFapFolderCollector ||
    FapFolder && FapFolder.collectFromPage;
  const Bunkr = globalThis.AnyDownloadBunkr;
  const collectBunkrMediaFromPage = globalThis.AnyDownloadBunkrCollector ||
    Bunkr && Bunkr.collectFromPage;
  const Picazor = globalThis.AnyDownloadPicazor;
  const collectPicazorMediaFromPage = globalThis.AnyDownloadPicazorCollector ||
    Picazor && Picazor.collectFromPage;
  const Instagram = globalThis.ImageDownloaderInstagram;
  const StoryPrivacy = globalThis.AnyDownloadStoryPrivacy || null;
  const collectInstagramMediaFromPage = Instagram && Instagram.collectFromPage;
  const YouTube = globalThis.AnyDownloadYouTube;
  const collectYouTubeMediaFromPage = globalThis.AnyDownloadYouTubeCollector ||
    YouTube && YouTube.collectYouTubeMediaFromPage;
  const Filters = globalThis.ImageDownloaderFilters;
  const Templates = globalThis.ImageDownloaderTemplates;
  const Gallery = globalThis.AnyDownloadGallery;
  const Variants = globalThis.AnyDownloadVariants;
  const DownloadLedger = globalThis.AnyDownloadLedger;
  const Tracker = globalThis.AnyDownloadTracker;
  const MAX_DISCOVERED_IMAGES = Gallery.MAX_ITEMS;
  const MAX_SCANNED_ELEMENTS = 10000;
  const MAX_RENDERED_ROWS = 350;
  const MAX_DIMENSION_PROBE_CONCURRENCY = 3;
  const DIMENSION_PROBE_TIMEOUT_MS = 15000;
  const MAX_VIDEO_PROBE_CONCURRENCY = 2;
  const VIDEO_PROBE_TIMEOUT_MS = 10000;
  // Probed video durations reach the saved gallery in batches, not per file.
  const VIDEO_METADATA_SAVE_DELAY_MS = 3000;
  // Load entire page: how often the grid and the saved gallery follow the
  // pages it fetches.
  const COLLECTION_RENDER_INTERVAL_MS = 250;
  const COLLECTION_SAVE_INTERVAL_MS = 2000;
  // A long collector run is read this often while it works.
  const PROGRESS_POLL_INTERVAL_MS = 1000;
  const PROGRESS_MAX_RECORDS = 400;
  const PROGRESS_STATUS_REFRESH_MS = 3000;
  // Queue and ledger writes are grouped into one status lookup this often.
  const DOWNLOAD_STATUS_REFRESH_MS = 600;
  // One lookup names every media of a collection by its 16-character
  // download fingerprint.
  const MAX_STATUS_FINGERPRINTS = 5000;
  // Results found so far are saved this often, so closing the popup keeps them.
  const PROGRESS_SAVE_INTERVAL_MS = 5000;
  const MAX_IGNORED_PER_SITE = 500;
  const LIVE_CAPTURE_INTERVAL_MS = 1600;
  const LIVE_RETRY_INTERVAL_MS = 4000;
  const LIVE_FORCE_SCAN_MS = 12000;
  // Safety-net rescans of an unchanged page back off up to this interval.
  const LIVE_FORCE_SCAN_MAX_MS = 60000;
  // Bunkr links are signed for about two hours. Automatic rescans of the same
  // album keep the files already resolved while their links stay valid this long.
  const BUNKR_REUSE_MIN_VALIDITY_MS = 10 * 60 * 1000;
  const INSTAGRAM_AUTOMATIC_NETWORK_MS = 10 * 60 * 1000;
  const INSTAGRAM_RATE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000;
  const MAX_INSTAGRAM_NETWORK_SCOPES = 64;
  const SIDEBAR_SCAN_DEBOUNCE_MS = 140;
  const FILTER_RENDER_DEBOUNCE_MS = 90;
  const SUCCESS_NOTICE_MS = 8000;
  const launchUrl = globalScope.location && globalScope.location.href;
  const launchSourceTabId = sourceTabIdFromUrl(launchUrl);
  const launchOptions = launchOptionsFromUrl(launchUrl);
  const managerTabMode = Number.isInteger(launchSourceTabId);
  const sidebarMode = launchOptions.sidebar;
  const editTrackerId = new URL(launchUrl).searchParams.get("editTrackerId");
  const createTrackerMode = new URL(launchUrl).searchParams.get("createTracker") === "1";
  const responsiveSurface = managerTabMode || sidebarMode || Boolean(editTrackerId) || createTrackerMode;
  // The manager always lists images with Photos only on, so a page's icons and
  // logos do not crowd its photos: it is how the manager works, not a filter
  // the user sets, and it has no control there. Only the empty list offers to
  // show what it hid, until the manager is closed. Tracker setup keeps the
  // shared defaults and the checkbox: a tracker stores the filters it is given.
  const trackerSetup = Boolean(editTrackerId) || createTrackerMode;
  const ALWAYS_PHOTOS_ONLY = !trackerSetup;
  const DEFAULT_MANAGER_FILTERS = trackerSetup
    ? Filters.DEFAULT_FILTERS
    : Object.freeze({ ...Filters.DEFAULT_FILTERS, photosOnly: true });
  // Background checks apply Photos only to every match, so a tracker with it skips videos too.
  const TRACKER_PHOTOS_ONLY_HELP = t("Tracks photos only: videos and images that look like icons, logos, avatars, or tracking pixels are skipped.");
  const LOAD_ENTIRE_PAGE_TITLE = t("Scroll the page to its end, click its Load more buttons, and follow Next links to collect everything. You can stop at any time.");
  // A YouTube address that plays one video; scanPage gives it to the YouTube collector.
  const YOUTUBE_VIDEO_URL = /(?:[?&]v=[A-Za-z0-9_-]{11}(?:[&#]|$)|\/(?:embed|live|shorts|v)\/[A-Za-z0-9_-]{11}(?:[/?#]|$)|youtu\.be\/[A-Za-z0-9_-]{11}(?:[/?#]|$))/i;

  if (sidebarMode) {
    document.documentElement.classList.add("sidebar-panel");
  }
  if (responsiveSurface) {
    document.documentElement.classList.add("responsive-surface");
  }
  if (globalScope.parent?.AnyDownloadWorkspace && new URL(launchUrl).searchParams.get("embedded") === "1") {
    document.documentElement.classList.add("embedded-workspace");
  }

  let filenamePreviewsDirty = true;
  let filenamePreviewDateKey = "";
  let filenamePreviewTemplateValue = "";
  let filenamePreviewContext = null;
  // Names of selected media are made in selection order, as far as a shown
  // row or the example needs: { images, template, date, usedNames, next }.
  let selectedFilenamePlan = null;
  let filterRenderTimer = null;
  let noticeTimer = null;

  class TrackedSelectionSet extends Set {
    add(value) {
      const existed = this.has(value);
      super.add(value);
      if (!existed) {
        markFilenamePreviewsDirty();
      }
      return this;
    }

    delete(value) {
      const deleted = super.delete(value);
      if (deleted) {
        markFilenamePreviewsDirty();
      }
      return deleted;
    }

    clear() {
      if (this.size) {
        super.clear();
        markFilenamePreviewsDirty();
      }
    }
  }

  const state = {
    workspace: "media",
    images: [],
    showSelected: false,
    galleryPage: 0,
    sort: "page",
    selected: new TrackedSelectionSet(),
    scanWarnings: [],
    busy: false,
    hasStoredFolder: false,
    hideDownloaded: false,
    incognito: true,
    ignoredKeys: new Set(),
    explicitRedownloads: new Set(),
    filenameTemplate: Templates.DEFAULT_TEMPLATE,
    filenamePreviewByUrl: new Map(),
    selectionNumberByUrl: new Map(),
    instagramCollectionMode: false,
    instagramCollectionFilter: "all",
    liveCapture: false,
    liveScanning: false,
    pageScopeKey: "",
    pageTitle: "",
    pageUrl: "",
    showIgnored: false,
    siteKey: "",
    sidebarHasBroadAccess: false,
    sidebarPermissionNeeded: false,
    sidebarWindowId: null,
    smartFilters: Filters.normalizeFilters(DEFAULT_MANAGER_FILTERS),
    sourceWindowId: null,
    sourceTabId: launchSourceTabId,
    streams: [],
    streamMedia: null,
    tracker: null,
    trackerBusy: false,
    trackerPageUrl: ""
  };

  const elements = {};
  const renderedMetaNodes = new Map();
  const renderedNameNodes = new Map();
  // Rendered cards by identity, so a gallery update keeps loaded thumbnails
  // and scroll position instead of rebuilding every tile.
  let renderedRowCache = new Map();
  // The card a plain or Ctrl/Cmd click last toggled; Shift+click extends from it.
  let selectionAnchorUrl = "";
  const shortcutModifier = typeof navigator === "object" &&
    /Mac|iPhone|iPad/i.test(String(navigator.platform || "")) ? "Cmd" : "Ctrl";
  let renderedInstagramGroups = [];
  // Story and highlight chips are reused across renders; open/closed choices
  // last for this profile until another profile is shown.
  const INSTAGRAM_EXPANDED_GROUP_LIMIT = 3;
  let instagramLayout = null;
  const instagramGroupExpansion = new Map();
  const searchTextCache = new WeakMap();
  const sortNameCache = new WeakMap();
  const filenameCollator = new Intl.Collator(undefined, { numeric: true });
  const visibleDimensionRows = new Map();
  let thumbnailObserver = null;
  let dimensionObserver = null;
  let downloadStatusGeneration = 0;
  let downloadStatusRefreshTimer = null;
  let downloadStatusRefreshAll = false;
  const statusFingerprintCache = new WeakMap();
  let indexedImages = null;
  let imageByUrl = new Map();
  let liveCaptureTimer = null;
  let liveCaptureGeneration = 0;
  let liveFingerprint = "";
  let liveLastFullScanAt = 0;
  let liveForceScanMs = LIVE_FORCE_SCAN_MS;
  let liveRetryNoticeText = "";
  let renderDeferred = false;
  let ignoredKeysLoadedFor = "";
  // Instagram network collection is expensive and uses the signed-in session.
  // Automatic scans (live updates, Sidebar follow, page reloads) request it at
  // most once per route every few minutes; explicit scans always may.
  const instagramNetworkScopes = new Map();
  let instagramRateLimitedUntil = 0;
  // The Bunkr album or file whose full-size files were last resolved here.
  let bunkrCollectedRouteKey = "";
  // The Picazor listing whose pages were last read here.
  let picazorCollectedRouteKey = "";
  let queueBadgeGeneration = 0;
  let queueBadgePollingStopped = false;
  let queueBadgeTimer = null;
  let renderGeneration = 0;
  let sourcePageGeneration = 0;
  let smartFilterRefreshTimer = null;
  let galleryContext = null;
  let gallerySaveTimer = null;
  // The saved form of each media object, with the fields it was made from;
  // a save normalizes and serializes only media whose fields changed.
  const savedRecordCache = new WeakMap();
  let galleryWritePromise = Promise.resolve();
  let galleryCollection = null;
  // The collector run whose results are shown while it works (runProgressiveCollector).
  let progressiveScan = null;
  let sourceRescanTimer = null;
  let clearedGallery = null;
  let mediaActionTarget = null;
  let mediaActionsOpener = null;
  let activeFilterChipSignature = "";
  let activeFilterChipKeys = "";
  // Images that only Photos only keeps out of the current view.
  let photosOnlyHiddenCount = 0;
  let relaxedFiltersSource = null;
  let relaxedFilters = null;
  // Media the user selected by hand; an automatic selection is dropped when
  // the file turns out to be an icon, a hand-made one is not.
  const handSelectedUrls = new Set();
  const MAX_HAND_SELECTED_URLS = 5000;

  // A scan or action started for an older page must not change this one.
  function startNewSourcePage() {
    sourcePageGeneration += 1;
  }

  // Whether Load entire page is running.
  function galleryCollectionRunning() {
    return Boolean(galleryCollection);
  }

  function markFilenamePreviewsDirty() {
    filenamePreviewsDirty = true;
  }

  function filenamePreviewDateKeyFor(date) {
    return [date.getFullYear(), date.getMonth() + 1, date.getDate()].join("-");
  }

  // A probe starts only while its card is still on screen in the current render.
  function probeRowStillVisible(url, context) {
    const visible = visibleDimensionRows.get(url);
    return Boolean(
      context &&
      context.generation === renderGeneration &&
      visible &&
      visible.generation === context.generation &&
      visible.row &&
      visible.row.isConnected &&
      elements["image-list"] &&
      elements["image-list"].contains(visible.row)
    );
  }

  const dimensionProbeScheduler = createDimensionProbeScheduler({
    maxConcurrency: MAX_DIMENSION_PROBE_CONCURRENCY,
    timeoutMs: DIMENSION_PROBE_TIMEOUT_MS,
    isPaused: () => state.busy,
    canStart: probeRowStillVisible
  });

  // Video metadata reads a few bytes per file, but each probe is a connection
  // to the video host, so fewer run at once than image probes.
  const videoProbeScheduler = createDimensionProbeScheduler({
    kind: "video",
    maxConcurrency: MAX_VIDEO_PROBE_CONCURRENCY,
    timeoutMs: VIDEO_PROBE_TIMEOUT_MS,
    isPaused: () => state.busy,
    canStart: probeRowStillVisible
  });

  function cacheElements() {
    const ids = [
      "media-workspace", "workspace-frame", "media-button", "skip-to-content", "settings-button",
      "stream-strip", "stream-cards-list", "stream-cards-more",
      "collection-actions-button", "collection-actions-panel",
      "download-options-button", "download-options-panel", "archive-selection-help",
      "media-actions-panel", "media-actions-heading",
      "media-action-preview-button", "media-action-download-button", "media-action-ignore-button",
      "media-type-any-button", "media-type-image-button", "media-type-video-button", "active-filter-chips",
      "gallery-undo", "undo-clear-button",
      "editor-source-link",
      "gallery-pagination", "previous-page-button", "next-page-button", "pagination-label",
      "min-width-input", "min-height-input", "orientation-filter-select", "sort-select",
      "selection-warning", "back-to-collection-button",
      "media-preview-dialog", "media-preview-title", "media-preview-stage", "media-preview-meta",
      "media-preview-error", "media-preview-position", "close-preview-button",
      "preview-previous-button", "preview-next-button", "preview-selected-input", "preview-selected-text",
      "preview-download-button", "preview-tab-button", "preview-source-link",
      "upload-destination-dialog", "upload-destination-title", "upload-destination-summary",
      "upload-destination-error", "upload-connection-select", "upload-album-select",
      "confirm-upload-destination-button", "cancel-upload-destination-button",
      "close-upload-destination-button", "manage-upload-connections-button",
      "action-detail",
      "archive-footer-button",
      "upload-button", "integrations-button",
      "ask-single-input",
      "backgrounds-input",
      "clear-ignored-button",
      "clear-gallery-button",
      "refresh-media-button",
      "load-entire-page-button",
      "stream-video-button",
      "stop-gallery-button",
      "gallery-status",
      "download-button",
      "download-settings-panel",
      "download-settings-button",
      "downloaded-button",
      "filter-input",
      "filename-template-button",
      "filename-template-help",
      "filename-template-input",
      "filename-template-panel",
      "filename-template-preview",
      "format-filter-select",
      "folder-help",
      "folder-input",
      "history-button",
      "grid-view-button",
      "list-view-button",
      "ignored-button",
      "image-list",
      "instagram-collection-filter-field",
      "instagram-collection-filter-select",
      "instagram-collection-tabs",
      "instagram-collections-button",
      "media-type-filter-select",
      "notice",
      "notice-text",
      "notice-dismiss-button",
      "page-label",
      "photos-only-field",
      "photos-only-input",
      "photos-only-help",
      "queue-badge",
      "reset-filters-button",
      "select-all-button",
      "select-none-button",
      "selected-label",
      "sidebar-follow-button",
      "story-privacy-button",
      "smart-filter-panel",
      "smart-filters-button",
      "summary-label",
      "sync-button",
      "tracking-dashboard-button",
      "tracker-button",
      "tracker-action-select",
      "tracker-delete-button",
      "tracker-destination-field",
      "tracker-download-initial-input",
      "tracker-exclude-patterns-input",
      "tracker-exclude-text-input",
      "tracker-include-patterns-input",
      "tracker-include-text-input",
      "tracker-interval-select",
      "tracker-max-downloads-select",
      "tracker-max-pages-field",
      "tracker-max-pages-select",
      "tracker-next-selector-field",
      "tracker-next-selector-input",
      "tracker-notify-errors-input",
      "tracker-notify-matches-input",
      "tracker-pagination-mode-select",
      "tracker-panel",
      "tracker-page-field",
      "tracker-page-input",
      "tracker-page-retry",
      "tracker-pause-button",
      "tracker-run-button",
      "tracker-save-button",
      "tracker-state-label",
      "tracker-status",
      "tracker-url-template-field",
      "tracker-url-template-input"
    ];
    for (const id of ids) {
      elements[id] = document.getElementById(id);
    }
  }

  // Success toasts clear themselves; errors and guidance stay until replaced.
  // A message another context wrote in English (a background reply, a caught
  // error, a validation result) is translated here; translated text passes
  // through unchanged. Returns the text shown.
  function setNotice(message, type) {
    if (noticeTimer !== null) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
    }
    const text = localize(message || "");
    elements["notice-text"].textContent = text;
    elements.notice.className = `notice${type ? ` ${type}` : ""}`;
    elements.notice.hidden = !message;
    if (message && type === "success") {
      noticeTimer = setTimeout(() => {
        noticeTimer = null;
        if (elements["notice-text"].textContent === text) elements.notice.hidden = true;
      }, SUCCESS_NOTICE_MS);
    }
    return text;
  }

  // The text of a caught error or a failed reply, translated for display.
  function errorText(error) {
    return localize(String(error && error.message || error));
  }

  // Every notice can be closed by hand; the next message shows it again.
  function dismissNotice() {
    if (noticeTimer !== null) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
    }
    elements.notice.hidden = true;
  }

  function filenameTemplateStatus() {
    return Templates.validate(elements["filename-template-input"].value);
  }

  function mediaTypeFor(image) {
    return image && image.mediaType === "video" ? "video" : "image";
  }

  function baseFilenameForMedia(image, index) {
    const inferred = Core.filenameForMedia(
      image && image.url,
      index,
      mediaTypeFor(image)
    );
    const suggested = String(image && image.filename || "").slice(0, 500).trim();
    const recognized = mediaTypeFor(image) === "video"
      ? /\.(?:m4v|mkv|mov|mp4|ogg|ogv|webm)$/i.test(suggested)
      : /\.(?:avif|bmp|gif|ico|jpe?g|png|svg|webp)$/i.test(suggested);
    return recognized ? Core.sanitizeFilename(suggested, inferred) : inferred;
  }

  function filenameMetadata(image, index, date) {
    const mediaType = mediaTypeFor(image);
    return {
      filename: baseFilenameForMedia(image, index),
      url: image && image.url,
      pageUrl: image && image.pageUrl || state.pageUrl,
      pageTitle: image && image.pageTitle || state.pageTitle,
      width: image && image.width,
      height: image && image.height,
      mimeType: image && (image.mimeType || image.type),
      mediaType,
      index: index + 1,
      date
    };
  }

  function requireValidFilenameTemplate() {
    const result = updateFilenameTemplateUi();
    if (!result.ok) {
      elements["download-settings-panel"].showPopover();
      elements["filename-template-panel"].hidden = false;
      elements["filename-template-button"].setAttribute("aria-expanded", "true");
      elements["filename-template-input"].focus();
      setNotice(result.error, "error");
      updateSummary();
      return null;
    }

    elements["filename-template-input"].value = result.value;
    state.filenameTemplate = result.value;
    return result;
  }

  function renderedDownloadItems(images, templateValue, jobDate) {
    const template = Templates.validate(
      templateValue === undefined ? elements["filename-template-input"].value : templateValue
    );
    if (!template.ok) {
      throw new Error(template.error);
    }
    const batchDate = jobDate instanceof Date ? jobDate : new Date();
    const items = renderFilenameBatch(images, (image, batchIndex, usedNames) => Templates.render(
      template.value,
      filenameMetadata(image, batchIndex, batchDate),
      { usedNames }
    ));
    return items.map((item, index) => ({ ...item, url: Gallery.youtubeUrl(images[index]) || item.url }));
  }

  function rebuildFilenamePreviews(templateResult, jobDate) {
    const result = templateResult || filenameTemplateStatus();
    const date = jobDate instanceof Date ? jobDate : new Date();
    const previews = new Map();
    const selected = selectedDownloadableImages();
    state.selectionNumberByUrl = new Map(selected.map((image, index) => [image.url, index + 1]));
    // Selected names share one collision set and their complete batch order,
    // so a name is made after every selected name before it; they are made
    // when a shown row or the example asks, not for all selected media at
    // every change of the selection. Other names are independent previews,
    // also made when a row is shown.
    selectedFilenamePlan = result.ok
      ? { images: selected, template: result.value, date, usedNames: Templates.createUsedNames(), next: 0 }
      : null;
    filenamePreviewContext = { result, date };
    state.filenamePreviewByUrl = previews;
    filenamePreviewsDirty = false;
    filenamePreviewTemplateValue = elements["filename-template-input"].value;
    filenamePreviewDateKey = filenamePreviewDateKeyFor(date);
    return previews;
  }

  function updateFilenameTemplateUi() {
    const result = filenameTemplateStatus();
    const date = new Date();
    const currentTemplateValue = elements["filename-template-input"].value;
    const currentDateKey = filenamePreviewDateKeyFor(date);
    const previews = filenamePreviewsDirty ||
      filenamePreviewTemplateValue !== currentTemplateValue ||
      filenamePreviewDateKey !== currentDateKey
      ? rebuildFilenamePreviews(result, date)
      : state.filenamePreviewByUrl;
    const sample = firstSelectedDownloadableImage() ||
      state.images.find((image) => !isImageIgnored(image)) || {
      url: "https://example.invalid/image-0001.jpg",
      width: 1920,
      height: 1080
    };
    if (sample && state.selectionNumberByUrl.get(sample.url) === 1) {
      renderSelectedFilenames(1);
    }
    const mappedPreview = sample && (previews.get(sample.url) ||
      (result.ok || state.images.length > 0 ? friendlyFilename(sample) : ""));
    const preview = mappedPreview
      ? { ok: true, value: mappedPreview, error: "" }
      : Templates.preview(
        elements["filename-template-input"].value,
        filenameMetadata(sample, 0, date)
      );
    elements["filename-template-preview"].textContent = preview.ok
      ? t("Example: {filename}", { filename: preview.value })
      : t("Template needs attention");
    elements["filename-template-preview"].title = preview.ok ? preview.value : localize(preview.error);
    elements["filename-template-input"].setAttribute("aria-invalid", String(!result.ok));
    elements["filename-template-help"].classList.toggle("error", !result.ok);
    elements["filename-template-help"].textContent = result.ok
      ? t("Tokens: {filename}, {name}, {ext}, {index}, {hostname}, {page-title}, {width}, {height}, {date}. The zero-padded {index} follows selected page order.")
      : localize(result.error);
    state.filenameTemplate = result.ok ? result.value : elements["filename-template-input"].value;
    return result;
  }

  function refreshRenderedFilenamePreviews() {
    markFilenamePreviewsDirty();
    updateFilenameTemplateUi();
    for (const [url, records] of renderedNameNodes) {
      const image = currentImageForUrl(url);
      if (!image) {
        renderedNameNodes.delete(url);
        continue;
      }
      const filename = friendlyFilename(image);
      for (const record of records) {
        if (!record.label.isConnected) {
          records.delete(record);
          continue;
        }
        applyRenderedFilename(record, image, filename);
      }
      if (!records.size) {
        renderedNameNodes.delete(url);
      }
    }
  }

  function setText(node, value) {
    if (node.textContent !== value) node.textContent = value;
  }

  function setTitle(node, value) {
    if (node.title !== value) node.title = value;
  }

  function setLabel(node, value) {
    if (node.getAttribute("aria-label") !== value) node.setAttribute("aria-label", value);
  }

  // Writes only changed values so a refresh does not dirty every card's style.
  function applyRenderedFilename(record, image, filename) {
    if (record.row) {
      const className = imageRowClassName(image);
      if (record.row.className !== className) record.row.className = className;
    }
    setText(record.label, filename);
    setTitle(record.container, image.alt || filename);
    if (record.number) setText(record.number, selectionNumberText(image));
    const named = { filename };
    setLabel(record.checkbox, downloadStatusFor(image) === "downloaded"
      ? t("Select {filename} to download it again", named)
      : t("Select {filename}", named));
    setLabel(record.previewButton, t("Preview {filename}", named));
    updateRenderedCardActions(record);
    if (record.moreButton) {
      const actions = t("Actions for {filename}", named);
      setTitle(record.moreButton, actions);
      setLabel(record.moreButton, actions);
    }
  }

  function updateRenderedCardActions(record) {
    for (const button of [record.previewButton, record.moreButton]) {
      if (button && button.disabled !== state.busy) button.disabled = state.busy;
    }
  }

  const workspaces = {
    media: ["media-button", t("Media collection")],
    history: ["history-button", t("Downloads")],
    tracking: ["tracking-dashboard-button", t("Trackers")],
    sync: ["sync-button", t("Account")],
    integrations: ["integrations-button", t("Integrations")],
    upload: ["integrations-button", t("Uploads")],
    settings: ["settings-button", t("Settings")]
  };
  const navigationWorkspaces = ["media", "history", "tracking", "sync", "integrations", "settings"];
  const UPLOAD_ROUTE_ID = /^[a-z0-9_-]{1,128}$/i;

  function showWorkspace(view, route = "", creatingTracker = false) {
    if (!Object.hasOwn(workspaces, view) ||
      state.incognito && ["tracking", "sync", "integrations", "upload"].includes(view)) return;
    const trackerId = view === "tracking" ? route : "";
    if (trackerId && (typeof trackerId !== "string" || trackerId.length > 200)) return;
    const frame = elements["workspace-frame"];
    const createTracker = view === "tracking" && creatingTracker === true;
    if (createTracker && trackerId) return;
    const url = new URL(browser.runtime.getURL(trackerId || createTracker ? "popup/popup.html" : `${view}/${view}.html`));
    if (view === "upload" && route) {
      if (typeof route !== "string") return;
      const requested = new URLSearchParams(route.startsWith("?") ? route.slice(1) : route);
      const requestId = requested.get("request");
      const jobId = requested.get("job");
      if (requestId && jobId || requestId && !UPLOAD_ROUTE_ID.test(requestId) || jobId && !UPLOAD_ROUTE_ID.test(jobId)) return;
      if (requestId) url.searchParams.set("request", requestId);
      if (jobId) url.searchParams.set("job", jobId);
    }
    closeMediaActions();
    url.searchParams.set("embedded", "1");
    if (Number.isInteger(state.sourceTabId)) url.searchParams.set("sourceTabId", state.sourceTabId);
    if (trackerId) url.searchParams.set("editTrackerId", trackerId);
    if (createTracker) url.searchParams.set("createTracker", "1");
    state.workspace = view;
    elements["media-workspace"].hidden = view !== "media";
    frame.hidden = view === "media";
    elements["skip-to-content"].href = view === "media" ? "#image-list" : "#workspace-frame";
    if (view === "media") frame.removeAttribute("src");
    else if (frame.src !== url.href) frame.src = url.href;
    frame.title = createTracker ? t("New tracker") : trackerId ? t("Edit tracker") : workspaces[view][1];
    document.title = `AnyDownload — ${createTracker ? t("New tracker") : workspaces[view][1]}`;
    const navigationView = view === "upload"
      ? url.searchParams.has("request") ? "media" : "integrations"
      : view;
    for (const key of navigationWorkspaces) {
      const id = workspaces[key][0];
      elements[id].classList.toggle("current", key === navigationView);
      if (key === navigationView) elements[id].setAttribute("aria-current", "page");
      else elements[id].removeAttribute("aria-current");
    }
    for (const id of ["smart-filter-panel", "download-settings-panel", "tracker-panel",
      "collection-actions-panel", "download-options-panel", "media-actions-panel"]) {
      if (elements[id].matches(":popover-open")) elements[id].hidePopover();
    }
  }

  globalScope.AnyDownloadWorkspace = {
    open: showWorkspace,
    createTracker: () => showWorkspace("tracking", "", true),
    editTracker: (id) => showWorkspace("tracking", id)
  };

  async function writeNormalStorage(action, value) {
    let response;
    try {
      response = await browser.runtime.sendMessage({
        type: "CLOUD_LOCAL_WRITE", action,
        ...(action === "set" ? { values: value } : { keys: value })
      });
    } catch (_error) {
      // Keep transport failures free of account/session details.
    }
    if (!response || !response.ok) {
      throw new Error(t("Firefox could not save these changes. Please try again."));
    }
  }

  function persistSettings(values) {
    return Boolean(editTrackerId) || createTrackerMode || state.incognito || browser.extension && browser.extension.inIncognitoContext
      ? Promise.resolve() : writeNormalStorage("set", values);
  }

  function handleSettingsStorageChanges(changes, areaName) {
    if (areaName !== "local" || state.incognito) return;
    let changed = false;
    for (const [key, id, normalize] of [
      ["askForSingle", "ask-single-input", Boolean],
      ["includeBackgrounds", "backgrounds-input", (value) => value === true]
    ]) {
      const change = changes[key];
      const input = elements[id];
      if (change && !input.disabled && document.activeElement !== input && input.checked === normalize(change.oldValue)) {
        input.checked = normalize(change.newValue);
        changed = true;
      }
    }
    const folder = changes.destinationFolder;
    if (folder && document.activeElement !== elements["folder-input"] &&
      (!state.hasStoredFolder || elements["folder-input"].value === folder.oldValue)) {
      elements["folder-input"].value = folder.newValue || Core.DEFAULT_FOLDER;
      state.hasStoredFolder = Boolean(folder.newValue);
      changed = true;
    }
    const template = changes.filenameTemplate;
    if (template && document.activeElement !== elements["filename-template-input"] &&
      elements["filename-template-input"].value === (template.oldValue || Templates.DEFAULT_TEMPLATE)) {
      const validated = Templates.validate(template.newValue);
      elements["filename-template-input"].value = validated.ok ? validated.value : Templates.DEFAULT_TEMPLATE;
      changed = true;
    }
    const filters = changes.smartFilters;
    if (filters && !["photos-only-input", "media-type-filter-select", "format-filter-select", "min-width-input", "min-height-input", "orientation-filter-select"].some(
      (id) => document.activeElement === elements[id]
    ) && JSON.stringify(smartFiltersToStore()) === JSON.stringify(Filters.normalizeFilters(storedSmartFilters(filters.oldValue)))) {
      // Another manager changed the saved filters; what this one shows of
      // icons and logos stays as it is.
      applySmartFiltersToControls({ ...storedSmartFilters(filters.newValue), photosOnly: state.smartFilters.photosOnly });
      changed = true;
    }
    if (changes.mediaLayout) applyMediaView(changes.mediaLayout.newValue);
    if (changed) {
      refreshRenderedFilenamePreviews();
      updateSmartFilterButton();
      renderImages();
    }
  }

  async function refreshQueueBadge() {
    const generation = ++queueBadgeGeneration;
    try {
      const response = await browser.runtime.sendMessage({
        type: "GET_DOWNLOAD_DASHBOARD",
        incognito: state.incognito,
        summaryOnly: true
      });
      if (generation !== queueBadgeGeneration) {
        return;
      }
      const summary = response && response.ok && response.snapshot && response.snapshot.summary;
      const count = (value) => {
        const number = Number(value);
        return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
      };
      const active = summary && summary.active == null
        ? count(summary.starting) + count(summary.inProgress || summary.in_progress)
        : count(summary && summary.active);
      const pending = summary
        ? count(summary.queued) + active + count(summary.paused)
        : 0;
      elements["queue-badge"].textContent = pending > 99 ? "99+" : String(pending);
      elements["queue-badge"].hidden = pending < 1;
      const label = pending
        ? tn(pending, "{count} download queued or active", "{count} downloads queued or active",
          { count: pending.toLocaleString() })
        : t("Download queue and statistics");
      elements["history-button"].title = label;
      // Keep the visible "Downloads" label first (WCAG 2.5.3) and announce the
      // badge count, which is hidden from assistive technology on its own.
      if (pending) {
        elements["history-button"].setAttribute("aria-label", t("Downloads, {label}", { label }));
      } else {
        elements["history-button"].removeAttribute("aria-label");
      }
    } catch (_error) {
      if (generation !== queueBadgeGeneration) {
        return;
      }
      elements["queue-badge"].hidden = true;
      elements["history-button"].title = t("Download queue and statistics");
      elements["history-button"].removeAttribute("aria-label");
    }
  }

  function startQueueBadgePolling() {
    if (queueBadgeTimer !== null) {
      return;
    }
    const tick = async () => {
      queueBadgeTimer = null;
      // A background manager tab catches up when it is shown again.
      if (document.visibilityState !== "hidden") await refreshQueueBadge();
      if (!queueBadgePollingStopped) {
        queueBadgeTimer = setTimeout(tick, 2500);
      }
    };
    queueBadgeTimer = setTimeout(tick, 2500);
    globalThis.addEventListener("pagehide", () => {
      queueBadgePollingStopped = true;
      if (queueBadgeTimer !== null) {
        clearTimeout(queueBadgeTimer);
        queueBadgeTimer = null;
      }
      queueBadgeGeneration += 1;
    }, { once: true });
  }

  function setIncognitoContext(value) {
    const nextValue = Boolean(value || browser.extension && browser.extension.inIncognitoContext);
    elements["sync-button"].disabled = nextValue;
    elements["integrations-button"].disabled = nextValue;
    elements["sync-button"].title = nextValue ? t("Account is unavailable in private windows") : t("Account and sync");
    elements["integrations-button"].title = nextValue ? t("Integrations are unavailable in private windows") : t("External connections");
    if (state.incognito === nextValue) {
      return;
    }
    state.incognito = nextValue;
    elements["workspace-frame"].removeAttribute("src");
    showWorkspace(state.workspace === "history" ? "history" : "media");
    refreshQueueBadge();
  }

  function hostFromUrl(value) {
    try {
      return new URL(value).hostname || "this page";
    } catch (_error) {
      return "this page";
    }
  }

  // hostFromUrl also names a page without a title, and that name is saved
  // with its media and trackers. Messages use this translated form instead.
  function hostLabel(value) {
    const host = hostFromUrl(value);
    return host === "this page" ? t("this page") : host;
  }

  function pageScopeKeyForUrl(value) {
    if (/^https:\/\/web\.telegram\.org\/(?:k|a)\//i.test(String(value))) {
      return String(value);
    }
    try {
      if (Instagram && typeof Instagram.routeKeyForUrl === "function") {
        const instagramKey = Instagram.routeKeyForUrl(value);
        if (instagramKey) {
          return instagramKey;
        }
      }
    } catch (_error) {
      // Non-Instagram pages use the ordinary site scope below.
    }
    return Core.siteKeyForUrl(value);
  }

  // Anonymous story viewing is on by default, but Firefox does not grant the
  // instagram.com access an update adds. On Instagram, offer that one click.
  let storyPrivacyCheck = 0;
  async function refreshStoryPrivacyButton() {
    const button = elements["story-privacy-button"];
    if (!button || !StoryPrivacy) {
      return;
    }
    const check = ++storyPrivacyCheck;
    let show = false;
    try {
      show = /^https:\/\/www\.instagram\.com\//i.test(String(state.pageUrl || "")) &&
        await StoryPrivacy.readEnabled(browser) && !await StoryPrivacy.hasAccess(browser);
    } catch (_error) {
      show = false;
    }
    if (check === storyPrivacyCheck) {
      button.hidden = !show;
      button.disabled = false;
    }
  }

  async function requestStoryPrivacyAccess() {
    const button = elements["story-privacy-button"];
    button.disabled = true;
    try {
      // permissions.request must be the first await of the click handler.
      const granted = await browser.permissions.request(StoryPrivacy.permissionRequest());
      if (!granted) {
        setNotice(t("Access to instagram.com was not granted, so Instagram still lists you among a story's viewers."), "error");
        return;
      }
      await Promise.resolve(browser.runtime.sendMessage({ type: StoryPrivacy.SYNC_MESSAGE })).catch(() => undefined);
      setNotice(t("Stories are now watched anonymously. Reload the Instagram page to apply it."), "success");
    } catch (error) {
      setNotice(t("Firefox could not request site access. ({error})", { error: errorText(error) }), "error");
    } finally {
      button.disabled = false;
      await refreshStoryPrivacyButton();
    }
  }

  function resetSidebarPageState(label, notice, noticeType) {
    saveCurrentGallery();
    stopGalleryCollection();
    galleryContext = null;
    resetCollectionView();
    state.images = [];
    markFilenamePreviewsDirty();
    state.selected.clear();
    state.explicitRedownloads.clear();
    downloadStatusGeneration += 1;
    state.scanWarnings = [];
    state.pageTitle = "";
    state.pageUrl = "";
    state.pageScopeKey = "";
    state.instagramCollectionFilter = "all";
    updateInstagramCollectionFilterUi();
    refreshStoryPrivacyButton();
    state.showIgnored = false;
    state.siteKey = "";
    state.ignoredKeys.clear();
    ignoredKeysLoadedFor = "";
    elements["image-list"].replaceChildren();
    elements["page-label"].textContent = label;
    updateFilenameTemplateUi();
    setNotice(notice, noticeType);
    renderImages();
  }

  function scanSourceStillCurrent(settings, generation) {
    return generation === sourcePageGeneration && sidebarScanStillCurrent(settings);
  }

  async function sourceTabForScan(options) {
    const pinnedSource = Boolean(options && options.pinnedSource);
    const requestedTabId = options && options.tabId;
    if (Number.isSafeInteger(requestedTabId)) {
      return browser.tabs.get(requestedTabId);
    }
    if ((managerTabMode || pinnedSource) && Number.isInteger(state.sourceTabId)) {
      return browser.tabs.get(state.sourceTabId);
    }

    const query = { active: true };
    if (sidebarMode && Number.isInteger(state.sidebarWindowId)) {
      query.windowId = state.sidebarWindowId;
    } else {
      query.currentWindow = true;
    }
    const tabs = await browser.tabs.query(query);
    return tabs[0] || null;
  }

  async function loadIgnoredKeys() {
    ignoredKeysLoadedFor = "";
    if (!state.siteKey) {
      state.ignoredKeys.clear();
      return;
    }

    const loadedFor = `${state.incognito ? "session" : "local"}\u0000${state.siteKey}`;
    const area = ignoreStorageArea(state.incognito);
    const prefix = ignoreStoragePrefix(state.siteKey);
    const stored = await pruneIgnoredStorage(area, await ignoreRuleEntries(area));
    const keys = Object.keys(stored || {})
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length))
      .filter(validIgnoredKey)
      .slice(0, MAX_IGNORED_PER_SITE);
    state.ignoredKeys = new Set(keys);
    ignoredKeysLoadedFor = loadedFor;
  }

  // handleIgnoredStorageChanges keeps loaded rules current, so live rescans
  // of the same site skip reading the whole storage area again.
  function ignoredKeysAreCurrent() {
    return Boolean(state.siteKey) &&
      ignoredKeysLoadedFor === `${state.incognito ? "session" : "local"}\u0000${state.siteKey}`;
  }

  function noteHandSelection(url, selected) {
    if (!selected) {
      handSelectedUrls.delete(url);
      return;
    }
    if (handSelectedUrls.size >= MAX_HAND_SELECTED_URLS) {
      handSelectedUrls.clear();
    }
    handSelectedUrls.add(url);
  }

  function selectImage(image, selected) {
    if (!image || (state.busy && !state.liveScanning) || downloadStatusFor(image) === "queued" || isImageIgnored(image)) return false;
    if (selected) {
      if (downloadStatusFor(image) === "downloaded" && image.downloadFingerprint) state.explicitRedownloads.add(image.downloadFingerprint);
      state.selected.add(image.url);
      noteHandSelection(image.url, true);
    } else {
      state.selected.delete(image.url);
      noteHandSelection(image.url, false);
      if (image.downloadFingerprint) state.explicitRedownloads.delete(image.downloadFingerprint);
    }
    refreshRenderedFilenamePreviews();
    updateSummary();
    return true;
  }

  // Shift+click applies the clicked card's new state to every card between it
  // and the anchor, in on-screen order, like a checkbox list in a mail client.
  // Returns false when there is no anchor on screen, so the click acts alone.
  function selectImageRange(target, selected) {
    const rows = Array.from(elements["image-list"].querySelectorAll(".image-row"))
      .filter((row) => row.anydownloadImage && row.getClientRects().length);
    const from = rows.findIndex((row) => row.anydownloadImage.url === selectionAnchorUrl);
    const to = rows.findIndex((row) => row.anydownloadImage === target);
    if (!target || from < 0 || to < 0 || from === to) return false;
    if (state.busy && !state.liveScanning) return true;
    for (const row of rows.slice(Math.min(from, to), Math.max(from, to) + 1)) {
      const image = row.anydownloadImage;
      const status = downloadStatusFor(image);
      if (isImageIgnored(image) || status === "queued") continue;
      if (!selected) {
        state.selected.delete(image.url);
        noteHandSelection(image.url, false);
        if (image.downloadFingerprint) state.explicitRedownloads.delete(image.downloadFingerprint);
      } else if (status !== "downloaded" || image === target) {
        // Like Select all, a range skips media that already completed; click
        // one directly to download it again.
        if (status === "downloaded" && image.downloadFingerprint) state.explicitRedownloads.add(image.downloadFingerprint);
        state.selected.add(image.url);
        noteHandSelection(image.url, true);
      }
    }
    selectionAnchorUrl = target.url;
    renderImages();
    return true;
  }

  function mergeScanResults(injectionResults) {
    const validateMediaUrl = Core.validateMediaUrl;
    const byIdentity = new Map();
    const warnings = new Set();
    let primaryPage = null;
    let totalUrlLength = 0;
    let aggregateLimitReached = false;
    let scannedChildFrames = 0;

    for (const injection of injectionResults) {
      if (injection && injection.error) {
        warnings.add(t("At least one embedded frame could not be inspected."));
        continue;
      }
      const scan = injection && injection.result;
      if (!scan || !Array.isArray(scan.images)) {
        continue;
      }
      if (injection.frameId === 0 || !primaryPage) {
        primaryPage = {
          pageUrl: String(scan.pageUrl || "").slice(0, 16384),
          pageTitle: String(scan.pageTitle || "").slice(0, 300),
          embeddedFrameCount: Math.max(0, Number(scan.embeddedFrameCount) || 0)
        };
      }
      if (injection.frameId !== 0) {
        scannedChildFrames += 1;
      }
      for (const warning of scan.warnings || []) {
        warnings.add(String(warning).slice(0, 500));
      }
      for (const image of scan.images) {
        const urlResult = validateMediaUrl(image && image.url);
        if (!urlResult.ok) {
          continue;
        }
        const normalizedUrl = urlResult.value;
        const previewResult = image && image.previewUrl
          ? validateMediaUrl(image.previewUrl)
          : { ok: false };
        const normalizedPreviewUrl = previewResult.ok && previewResult.value !== normalizedUrl
          ? previewResult.value
          : "";
        const identityKey = normalizedMediaIdentity(image && image.identityKey);
        const recordKey = mediaIdentityKey({ url: normalizedUrl, identityKey });
        const incoming = {
          url: normalizedUrl,
          pageUrl: String(image.pageUrl || primaryPage.pageUrl || "").slice(0, 16384),
          pageTitle: String(image.pageTitle || primaryPage.pageTitle || "").slice(0, 300),
          identityKey,
          originalMediaType: image.originalMediaType === 1 && image.mediaType === "image" &&
            image.sourceProvider === "instagram" ? 1 : undefined,
          previewUrl: normalizedPreviewUrl,
          filename: String(image.filename || "").slice(0, 500),
          alt: String(image.alt || "").slice(0, 500),
          width: Math.max(0, Number(image.width) || 0),
          height: Math.max(0, Number(image.height) || 0),
          duration: Math.max(0, Number(image.duration) || 0),
          mediaType: image && image.mediaType === "video" ? "video" : "image",
          mimeType: String(image && image.mimeType || "").slice(0, 100),
          sourceProvider: String(image && image.sourceProvider || "").slice(0, 50),
          videoId: /^[A-Za-z0-9_-]{11}$/.test(String(image && image.videoId || ""))
            ? String(image.videoId)
            : "",
          qualityLabel: String(image && image.qualityLabel || "").slice(0, 40),
          hasAudio: typeof (image && image.hasAudio) === "boolean" ? image.hasAudio : null,
          itag: Math.max(0, Math.round(Number(image && image.itag) || 0)),
          instagramCollections: normalizedInstagramCollections(
            image && image.instagramCollections
          ),
          kinds: Array.from(image.kinds || [])
            .slice(0, 8)
            .map((kind) => String(kind).slice(0, 50))
        };
        const current = byIdentity.get(recordKey);
        if (!current) {
          if (
            byIdentity.size >= MAX_DISCOVERED_IMAGES ||
            totalUrlLength + normalizedUrl.length > Core.MAX_BATCH_TOTAL_URL_LENGTH
          ) {
            aggregateLimitReached = true;
            continue;
          }
          totalUrlLength += normalizedUrl.length;
          const previewUrl = normalizedPreviewUrl &&
            totalUrlLength + normalizedPreviewUrl.length <= Core.MAX_BATCH_TOTAL_URL_LENGTH
            ? normalizedPreviewUrl
            : "";
          totalUrlLength += previewUrl.length;
          incoming.previewUrl = previewUrl;
          byIdentity.set(recordKey, incoming);
          continue;
        }
        if (current.originalMediaType === 1 || incoming.originalMediaType === 1) {
          const combined = mergeMediaRecord(current, incoming);
          const nextLength = totalUrlLength - current.url.length - String(current.previewUrl || "").length +
            combined.url.length + String(combined.previewUrl || "").length;
          if (nextLength <= Core.MAX_BATCH_TOTAL_URL_LENGTH) {
            byIdentity.set(recordKey, combined);
            totalUrlLength = nextLength;
          } else {
            aggregateLimitReached = true;
          }
          continue;
        }
        for (const kind of image.kinds || []) {
          const safeKind = String(kind).slice(0, 50);
          if (current.kinds.length < 8 && !current.kinds.includes(safeKind)) {
            current.kinds.push(safeKind);
          }
        }
        const currentArea = (Number(current.width) || 0) * (Number(current.height) || 0);
        const nextArea = (Number(image.width) || 0) * (Number(image.height) || 0);
        if (nextArea >= currentArea) {
          const nextPreviewUrl = normalizedPreviewUrl || current.previewUrl || "";
          const oldUrlLength = current.url.length + String(current.previewUrl || "").length;
          const nextUrlLength = normalizedUrl.length + nextPreviewUrl.length;
          if (totalUrlLength - oldUrlLength + nextUrlLength <= Core.MAX_BATCH_TOTAL_URL_LENGTH) {
            totalUrlLength += nextUrlLength - oldUrlLength;
            current.url = normalizedUrl;
            current.previewUrl = nextPreviewUrl;
          }
        }
        current.instagramCollections = mergeInstagramCollections(
          current.instagramCollections,
          image.instagramCollections
        );
        current.width = Math.max(current.width || 0, image.width || 0);
        current.height = Math.max(current.height || 0, image.height || 0);
        current.duration = Math.max(current.duration || 0, Number(image.duration) || 0);
        current.mediaType = current.mediaType === "video" || image.mediaType === "video"
          ? "video"
          : "image";
        current.mimeType = current.mimeType || String(image.mimeType || "").slice(0, 100);
        current.filename = current.filename || String(image.filename || "").slice(0, 500);
        current.sourceProvider = current.sourceProvider ||
          String(image.sourceProvider || "").slice(0, 50);
        current.videoId = current.videoId ||
          (/^[A-Za-z0-9_-]{11}$/.test(String(image.videoId || "")) ? String(image.videoId) : "");
        current.qualityLabel = current.qualityLabel || String(image.qualityLabel || "").slice(0, 40);
        if (current.hasAudio === null && typeof image.hasAudio === "boolean") {
          current.hasAudio = image.hasAudio;
        }
        current.itag = current.itag || Math.max(0, Math.round(Number(image.itag) || 0));
        current.alt = current.alt || String(image.alt || "").slice(0, 500);
        current.identityKey = current.identityKey || identityKey;
        if (!current.previewUrl && normalizedPreviewUrl &&
          totalUrlLength + normalizedPreviewUrl.length <= Core.MAX_BATCH_TOTAL_URL_LENGTH) {
          current.previewUrl = normalizedPreviewUrl;
          totalUrlLength += normalizedPreviewUrl.length;
        }
      }
    }

    if (aggregateLimitReached) {
      warnings.add(t("Combined frame results were trimmed to the {count}-item and 2 MB safety limits.",
        { count: MAX_DISCOVERED_IMAGES.toLocaleString() }));
    }
    if (primaryPage && primaryPage.embeddedFrameCount > scannedChildFrames) {
      warnings.add(t("Some embedded frames could not be inspected with temporary page access."));
    }

    return {
      page: primaryPage,
      images: Array.from(byIdentity.values()),
      warnings: Array.from(warnings)
    };
  }

  function folderStatus() {
    const result = Core.validateFolderPath(elements["folder-input"].value);
    if (!result.ok) {
      elements["folder-help"].textContent = localize(result.error);
      elements["folder-help"].classList.add("error");
      elements["folder-help"].hidden = false;
      elements["folder-input"].setAttribute("aria-invalid", "true");
      return result;
    }

    elements["folder-help"].textContent = "";
    elements["folder-help"].classList.remove("error");
    elements["folder-help"].hidden = true;
    elements["folder-input"].removeAttribute("aria-invalid");
    return result;
  }

  // Saved filters, or the manager's own defaults when nothing was saved yet.
  // In the manager Photos only is on whatever was saved.
  function storedSmartFilters(value) {
    const saved = value && typeof value === "object" ? value : DEFAULT_MANAGER_FILTERS;
    return ALWAYS_PHOTOS_ONLY ? { ...Filters.normalizeFilters(saved), photosOnly: true } : saved;
  }

  // What is saved: icons and logos shown from the empty list stay only while
  // the manager is open.
  function smartFiltersToStore() {
    return ALWAYS_PHOTOS_ONLY ? Filters.normalizeFilters({ ...state.smartFilters, photosOnly: true }) : state.smartFilters;
  }

  function filtersWithoutPhotosOnly() {
    if (relaxedFiltersSource !== state.smartFilters) {
      relaxedFiltersSource = state.smartFilters;
      relaxedFilters = Filters.normalizeFilters({ ...state.smartFilters, photosOnly: false });
    }
    return relaxedFilters;
  }

  // In the manager Photos only hides images that do not look like photos.
  // Videos are shown or hidden by the All / Images / Videos tabs alone;
  // otherwise the filter would empty every video page.
  function matchesManagerFilters(image) {
    return Filters.matchesSmartFilters(image, state.smartFilters.photosOnly && mediaTypeFor(image) === "video"
      ? filtersWithoutPhotosOnly()
      : state.smartFilters);
  }

  // The empty list's way to what Photos only hid.
  function showPhotosOnlyHidden() {
    state.showSelected = false;
    applySmartFiltersToControls({ ...state.smartFilters, photosOnly: false });
    handleSmartFilterChange();
  }

  // A tracker has its own Photos only setting, chosen in tracker setup.
  function showTrackerPhotosOnlyControl() {
    elements["photos-only-help"].textContent = TRACKER_PHOTOS_ONLY_HELP;
    elements["photos-only-field"].hidden = false;
    elements["photos-only-help"].hidden = false;
  }

  function smartFiltersFromControls() {
    return Filters.normalizeFilters({
      photosOnly: elements["photos-only-input"].checked,
      mediaType: elements["media-type-filter-select"].value,
      format: elements["format-filter-select"].value,
      minWidth: elements["min-width-input"].value,
      minHeight: elements["min-height-input"].value,
      orientation: elements["orientation-filter-select"].value
    });
  }

  // The filters a tracker saved from here will use. A background check
  // applies Photos only to videos as well, so the manager's "Videos" view,
  // where that filter does nothing, is saved without it.
  function trackerFiltersFromControls() {
    const filters = smartFiltersFromControls();
    return filters.photosOnly && filters.mediaType === "video" && !editTrackerId && !createTrackerMode
      ? Filters.normalizeFilters({ ...filters, photosOnly: false })
      : filters;
  }

  function applySmartFiltersToControls(filters) {
    const normalized = Filters.normalizeFilters(filters);
    state.smartFilters = normalized;
    elements["photos-only-input"].checked = normalized.photosOnly;
    elements["media-type-filter-select"].value = normalized.mediaType;
    elements["format-filter-select"].value = normalized.format;
    elements["min-width-input"].value = String(normalized.minWidth || 0);
    elements["min-height-input"].value = String(normalized.minHeight || 0);
    elements["orientation-filter-select"].value = normalized.orientation || "any";
  }

  function smartFilterCount(filters) {
    const normalized = Filters.normalizeFilters(filters);
    return Number(!ALWAYS_PHOTOS_ONLY && normalized.photosOnly) +
      Number(normalized.format !== "any") + Number(normalized.minWidth > 0) +
      Number(normalized.minHeight > 0) + Number(normalized.orientation && normalized.orientation !== "any");
  }

  function updateSmartFilterButton() {
    const count = smartFilterCount(state.smartFilters) +
      Number(state.instagramCollectionFilter !== "all");
    const button = elements["smart-filters-button"];
    button.textContent = count ? t("Filters ({count})", { count }) : t("Filters");
    button.classList.toggle("active", count > 0 || elements["smart-filter-panel"].matches(":popover-open"));
  }

  function updateMediaTypeTabs() {
    const counts = { any: 0, image: 0, video: 0 };
    for (const image of state.images) {
      if (isImageIgnored(image)) continue;
      counts.any += 1;
      counts[mediaTypeFor(image)] += 1;
    }
    // Videos played as a stream are cards above the collection.
    const streamed = streamCardCount();
    counts.any += streamed;
    counts.video += streamed;
    for (const [type, label] of [["any", t("All")], ["image", t("Images")], ["video", t("Videos")]]) {
      const button = elements[`media-type-${type}-button`];
      button.textContent = `${label} (${counts[type].toLocaleString()})`;
      button.setAttribute("aria-pressed", String(state.smartFilters.mediaType === type));
    }
  }

  // The chip text for a saved orientation value.
  function orientationLabel(value) {
    return value === "landscape" ? t("landscape")
      : value === "portrait" ? t("portrait")
        : value === "square" ? t("square") : value;
  }

  function renderActiveFilterChips() {
    const filters = state.smartFilters;
    const chips = [];
    if (filters.photosOnly && !ALWAYS_PHOTOS_ONLY) {
      // A tracker's own choice. In the manager it is always on and gets no
      // chip; the summary says how much it hides.
      const hidden = { count: photosOnlyHiddenCount.toLocaleString() };
      chips.push(photosOnlyHiddenCount
        ? ["photosOnly", t("Photos only · {count} hidden", hidden),
          tn(photosOnlyHiddenCount,
            "Show {count} image that looks like icons, logos, or other small graphics",
            "Show {count} images that look like icons, logos, or other small graphics", hidden)]
        : ["photosOnly", t("Photos only")]);
    }
    if (filters.format !== "any") chips.push(["format", filters.format.toUpperCase()]);
    if (filters.minWidth) chips.push(["minWidth", t("Width ≥ {width} px", { width: filters.minWidth.toLocaleString() })]);
    if (filters.minHeight) chips.push(["minHeight", t("Height ≥ {height} px", { height: filters.minHeight.toLocaleString() })]);
    if (filters.orientation !== "any") chips.push(["orientation", orientationLabel(filters.orientation)]);
    if (state.instagramCollectionFilter !== "all") {
      const option = Array.from(elements["instagram-collection-filter-select"].options)
        .find((item) => item.value === state.instagramCollectionFilter);
      chips.push(["instagramCollection", option?.textContent || t("Instagram collection")]);
    }
    if (state.hideDownloaded) chips.push(["hideDownloaded", t("Not downloaded")]);
    if (state.showIgnored) chips.push(["showIgnored", t("Ignored")]);
    const container = elements["active-filter-chips"];
    container.hidden = chips.length === 0 || state.showSelected;
    const signature = JSON.stringify(chips);
    if (signature === activeFilterChipSignature) return;
    const labelChip = (button, [, label, title]) => {
      button.textContent = `${label} ×`;
      button.setAttribute("aria-label", t("Remove filter: {label}", { label }));
      button.title = title || "";
    };
    const keys = chips.map(([key]) => key).join("\n");
    const sameChips = activeFilterChipKeys === keys && container.children.length === chips.length;
    activeFilterChipSignature = signature;
    activeFilterChipKeys = keys;
    if (sameChips) {
      // Only a label changed (a hidden count); a focused chip keeps its focus.
      chips.forEach((chip, index) => labelChip(container.children[index], chip));
      return;
    }
    container.replaceChildren(...chips.map((chip) => {
      const key = chip[0];
      const button = document.createElement("button");
      button.type = "button";
      button.className = "text-button filter-chip";
      button.dataset.filterKey = key;
      labelChip(button, chip);
      button.addEventListener("click", () => {
        state.showSelected = false;
        if (key === "instagramCollection") {
          state.instagramCollectionFilter = "all";
          elements["instagram-collection-filter-select"].value = "all";
          updateSmartFilterButton();
          resetGalleryPage();
        } else if (key === "hideDownloaded" || key === "showIgnored") {
          state[key] = false;
          resetGalleryPage();
        } else {
          applySmartFiltersToControls({ ...state.smartFilters, [key]: Filters.DEFAULT_FILTERS[key] });
          handleSmartFilterChange();
        }
        elements["smart-filters-button"].focus({ preventScroll: true });
      });
      return button;
    }));
  }

  function imageMatchesSmartFilters(image) {
    return state.showIgnored || matchesManagerFilters(image);
  }

  function imageMatchesInstagramCollectionFilter(image) {
    return state.showIgnored || matchesInstagramCollectionFilter(
      image,
      state.instagramCollectionFilter
    );
  }

  function instagramProfileUsername(url) {
    try {
      const key = Instagram && typeof Instagram.routeKeyForUrl === "function" ? Instagram.routeKeyForUrl(url) : "";
      return key.startsWith("instagram:profile:") ? key.slice("instagram:profile:".length) : "";
    } catch (_error) {
      return "";
    }
  }

  function displayPageTitle(title, url) {
    const username = instagramProfileUsername(url);
    return username ? `@${username}` : title;
  }

  const INSTAGRAM_COLLECTION_TABS = [["all", t("All")], ["posts", t("Posts")], ["story", t("Story")], ["highlights", t("Highlights")]];

  function selectInstagramCollection(value) {
    const select = elements["instagram-collection-filter-select"];
    if (!Array.from(select.options).some((option) => option.value === value)) {
      return;
    }
    select.value = value;
    state.instagramCollectionFilter = value;
    state.showSelected = false;
    updateSmartFilterButton();
    resetGalleryPage();
  }

  function updateInstagramCollectionTabs() {
    const container = elements["instagram-collection-tabs"];
    if (!container) {
      return;
    }
    const profile = !elements["instagram-collection-filter-field"].hidden;
    container.hidden = !profile;
    if (!profile) {
      return;
    }
    if (container.children.length !== INSTAGRAM_COLLECTION_TABS.length) {
      container.replaceChildren(...INSTAGRAM_COLLECTION_TABS.map(([value]) => {
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.collection = value;
        button.addEventListener("click", () => selectInstagramCollection(value));
        return button;
      }));
    }
    const available = state.images.filter((image) => !isImageIgnored(image));
    INSTAGRAM_COLLECTION_TABS.forEach(([value, label], index) => {
      const button = container.children[index];
      const count = available.filter((image) => matchesInstagramCollectionFilter(image, value)).length;
      button.textContent = `${label} (${count.toLocaleString()})`;
      button.setAttribute("aria-pressed", String(state.instagramCollectionFilter === value));
    });
  }

  function instagramStripGroup(image) {
    const collections = normalizedInstagramCollections(image.instagramCollections);
    const story = collections.find((collection) => collection.type === "story");
    if (story) {
      return { key: `story:${story.id}`, title: t("Story") };
    }
    const highlight = collections.find((collection) => collection.type === "highlight");
    return highlight ? { key: `highlight:${highlight.id}`, title: highlight.title || t("Highlight") } : null;
  }

  function groupSelectableImages(images) {
    return images.filter((image) => !isImageIgnored(image) && imageCanBeSelected(image) &&
      downloadStatusFor(image) !== "queued" && downloadStatusFor(image) !== "downloaded");
  }

  function toggleInstagramGroup(group) {
    if (state.busy && !state.liveScanning) {
      return;
    }
    const selectable = groupSelectableImages(group.images);
    const allSelected = selectable.length > 0 && selectable.every((image) => state.selected.has(image.url));
    for (const image of selectable) {
      if (allSelected) {
        state.selected.delete(image.url);
      } else {
        state.selected.add(image.url);
      }
    }
    renderImages();
  }

  function updateInstagramGroupToggles() {
    for (const group of renderedInstagramGroups) {
      const selectable = groupSelectableImages(group.images);
      const selected = selectable.filter((image) => state.selected.has(image.url)).length;
      const all = selectable.length > 0 && selected === selectable.length;
      group.tick.className = `ig-tick${all ? " all" : selected ? " some" : ""}`;
      group.button.disabled = !selectable.length || (state.busy && !state.liveScanning);
      group.button.setAttribute("aria-pressed", all ? "true" : selected ? "mixed" : "false");
      const named = {
        title: group.title,
        files: tn(group.images.length, "{count} file", "{count} files", { count: group.images.length.toLocaleString() })
      };
      const label = all ? t("Deselect {title}, {files}", named) : t("Select {title}, {files}", named);
      group.button.setAttribute("aria-label", label);
      group.button.title = label;
    }
  }

  // Replaces a container's children only when they differ, so reused nodes
  // keep their place and nothing is detached on a routine re-render.
  function syncChildren(container, nodes) {
    const current = container.children;
    if (current.length === nodes.length && nodes.every((node, index) => current[index] === node)) {
      return false;
    }
    container.replaceChildren(...nodes);
    return true;
  }

  function instagramGroupExpanded(key, groupCount) {
    if (instagramGroupExpansion.has(key)) {
      return instagramGroupExpansion.get(key);
    }
    return groupCount <= INSTAGRAM_EXPANDED_GROUP_LIMIT || key.startsWith("story:");
  }

  function setInstagramGroupsExpanded(keys, expanded) {
    for (const key of keys) {
      instagramGroupExpansion.set(key, expanded);
    }
    renderImages();
  }

  function makeInstagramGroupNode(key) {
    const wrapper = document.createElement("div");
    wrapper.className = "ig-group";
    wrapper.setAttribute("role", "presentation");
    const header = document.createElement("div");
    header.className = "ig-group-header";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "ig-group-select";
    button.dataset.focusKey = `ig-select:${key}`;
    const tick = document.createElement("span");
    tick.className = "ig-tick";
    tick.setAttribute("aria-hidden", "true");
    button.appendChild(tick);
    const expand = document.createElement("button");
    expand.type = "button";
    expand.className = "ig-group-expand";
    expand.dataset.focusKey = `ig-expand:${key}`;
    const title = document.createElement("span");
    title.className = "ig-group-title";
    const count = document.createElement("span");
    count.className = "ig-group-count";
    const chevron = document.createElement("span");
    chevron.className = "ig-chevron";
    chevron.setAttribute("aria-hidden", "true");
    expand.append(title, count, chevron);
    header.append(button, expand);
    const tiles = document.createElement("div");
    tiles.className = "ig-group-tiles";
    tiles.setAttribute("role", "presentation");
    wrapper.append(header, tiles);
    const record = { key, wrapper, button, tick, expand, titleNode: title, countNode: count, tiles, title: "", images: [] };
    button.addEventListener("click", () => toggleInstagramGroup(record));
    expand.addEventListener("click", () => {
      instagramGroupExpansion.set(key, !record.expanded);
      renderImages();
    });
    return record;
  }

  function instagramSectionHeading(text) {
    const node = document.createElement("div");
    node.className = "ig-section-heading";
    node.setAttribute("role", "presentation");
    const label = document.createElement("span");
    label.textContent = text;
    const note = document.createElement("span");
    note.className = "ig-section-note";
    node.append(label, note);
    return { node, note };
  }

  // On an Instagram profile, story and highlights sit above the posts. Each
  // story or highlight is a chip that opens into its tiles; the nodes are
  // reused across renders so selections and live updates never reset them.
  function buildMediaNodes(images, rowFor = makeImageRow) {
    const username = instagramProfileUsername(state.pageUrl);
    elements["image-list"].classList.toggle("instagram-layout", Boolean(username));
    if (!username) {
      return images.map((image) => rowFor(image));
    }
    if (!instagramLayout || instagramLayout.username !== username) {
      const collections = instagramSectionHeading(t("Story and highlights"));
      const toggleAll = document.createElement("button");
      toggleAll.type = "button";
      toggleAll.className = "text-button ig-expand-all";
      toggleAll.dataset.focusKey = "ig-expand-all";
      collections.node.appendChild(toggleAll);
      const strip = document.createElement("div");
      strip.className = "ig-strip";
      strip.setAttribute("role", "presentation");
      instagramLayout = {
        username,
        collections,
        toggleAll,
        strip,
        posts: instagramSectionHeading(t("Posts and reels")),
        groups: new Map()
      };
      instagramGroupExpansion.clear();
      toggleAll.addEventListener("click", () => {
        const keys = Array.from(instagramLayout.strip.children, (node) => node.anydownloadGroupKey).filter(Boolean);
        setInstagramGroupsExpanded(keys, toggleAll.dataset.expand === "true");
      });
    }
    const layout = instagramLayout;
    const target = [];
    const groups = new Map();
    const posts = [];
    for (const image of images) {
      const group = instagramStripGroup(image);
      if (!group) {
        posts.push(image);
        continue;
      }
      if (!groups.has(group.key)) groups.set(group.key, { title: group.title, images: [] });
      groups.get(group.key).images.push(image);
    }
    if (groups.size) {
      const wrappers = [];
      let anyCollapsed = false;
      for (const [key, group] of groups) {
        let record = layout.groups.get(key);
        if (!record) {
          record = makeInstagramGroupNode(key);
          record.wrapper.anydownloadGroupKey = key;
          layout.groups.set(key, record);
        }
        record.title = group.title;
        record.images = group.images;
        record.expanded = instagramGroupExpanded(key, groups.size);
        anyCollapsed = anyCollapsed || !record.expanded;
        record.titleNode.textContent = group.title;
        record.countNode.textContent = group.images.length.toLocaleString();
        record.wrapper.classList.toggle("expanded", record.expanded);
        record.expand.setAttribute("aria-expanded", String(record.expanded));
        record.expand.title = record.expanded
          ? t("Hide {title}", { title: group.title })
          : t("Show {title}", { title: group.title });
        record.tiles.hidden = !record.expanded;
        // A closed group keeps its cards unbuilt, so many highlights stay cheap.
        syncChildren(record.tiles, record.expanded ? group.images.map((image) => rowFor(image)) : []);
        renderedInstagramGroups.push(record);
        wrappers.push(record.wrapper);
      }
      for (const key of layout.groups.keys()) {
        if (!groups.has(key)) layout.groups.delete(key);
      }
      syncChildren(layout.strip, wrappers);
      layout.collections.note.textContent = groups.size.toLocaleString();
      layout.toggleAll.hidden = groups.size < 2;
      layout.toggleAll.dataset.expand = String(anyCollapsed);
      layout.toggleAll.textContent = anyCollapsed ? t("Show all") : t("Hide all");
      target.push(layout.collections.node, layout.strip);
      if (posts.length) {
        layout.posts.note.textContent = posts.length.toLocaleString();
        target.push(layout.posts.node);
      }
    }
    for (const image of posts) target.push(rowFor(image));
    updateInstagramGroupToggles();
    return target;
  }

  // Leaves an unchanged gallery untouched and appends live discoveries
  // without detaching the cards already on screen.
  function reconcileListChildren(list, nodes) {
    const current = Array.from(list.children);
    const prefixMatches = current.length <= nodes.length && current.every((node, index) => node === nodes[index]);
    if (prefixMatches && current.length === nodes.length) {
      return false;
    }
    if (prefixMatches) {
      list.append(...nodes.slice(current.length));
      return true;
    }
    const scrollTop = list.scrollTop;
    list.replaceChildren(...nodes);
    if (scrollTop && list.scrollTop !== scrollTop) list.scrollTop = scrollTop;
    return true;
  }

  function updateInstagramCollectionFilterUi() {
    const field = elements["instagram-collection-filter-field"];
    const select = elements["instagram-collection-filter-select"];
    if (!field || !select) {
      return;
    }
    let profileRoute = false;
    try {
      profileRoute = Boolean(
        Instagram &&
        typeof Instagram.routeKeyForUrl === "function" &&
        Instagram.routeKeyForUrl(state.pageUrl).startsWith("instagram:profile:")
      );
    } catch (_error) {
      profileRoute = false;
    }
    field.hidden = !profileRoute;
    if (!profileRoute) {
      state.instagramCollectionFilter = "all";
      select.value = "all";
      updateSmartFilterButton();
      updateInstagramCollectionTabs();
      return;
    }

    const highlights = new Map();
    for (const image of state.images) {
      for (const collection of normalizedInstagramCollections(image.instagramCollections)) {
        if (collection.type === "highlight" && !highlights.has(collection.id)) {
          highlights.set(collection.id, collection.title || t("Highlight {number}", { number: highlights.size + 1 }));
        }
      }
    }
    const optionDefinitions = [
      ["all", t("All profile media")],
      ["posts", t("Posts only")],
      ["story", t("Current story only")],
      ["highlights", t("All highlights")],
      ...Array.from(highlights, ([id, title]) => [`highlight:${id}`, title])
    ];
    const previous = state.instagramCollectionFilter;
    select.replaceChildren(...optionDefinitions.map(([value, label]) => {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      return option;
    }));
    state.instagramCollectionFilter = optionDefinitions.some(([value]) => value === previous)
      ? previous
      : "all";
    select.value = state.instagramCollectionFilter;
    updateSmartFilterButton();
    updateInstagramCollectionTabs();
  }

  function persistSmartFilters() {
    persistSettings({ smartFilters: smartFiltersToStore() }).catch((error) => setNotice(error.message, "error"));
  }

  function handleSmartFilterChange() {
    state.showSelected = false;
    state.smartFilters = smartFiltersFromControls();
    updateSmartFilterButton();
    persistSmartFilters();
    resetGalleryPage();
  }

  function scheduleSmartFilterRefresh() {
    if (!Filters.hasActiveSmartFilters(state.smartFilters) || smartFilterRefreshTimer !== null) {
      return;
    }
    smartFilterRefreshTimer = setTimeout(() => {
      smartFilterRefreshTimer = null;
      renderImages();
    }, 50);
  }

  function downloadStatusFor(image) {
    return ["queued", "downloaded", "failed"].includes(image && image.downloadStatus)
      ? image.downloadStatus
      : "new";
  }

  function imageCanBeSelected(image) {
    const status = downloadStatusFor(image);
    if (status === "queued") {
      return false;
    }
    if (status === "downloaded") {
      return Boolean(image.downloadFingerprint) && state.explicitRedownloads.has(image.downloadFingerprint);
    }
    return true;
  }

  // The download fingerprint the background computes for this media.
  function statusFingerprintFor(image) {
    const identityKey = normalizedMediaIdentity(image.identityKey);
    const cached = statusFingerprintCache.get(image);
    if (cached && cached.url === image.url && cached.identityKey === identityKey) {
      return cached.fingerprint;
    }
    const fingerprint = DownloadLedger.mediaFingerprint({ url: image.url, identityKey });
    statusFingerprintCache.set(image, { url: image.url, identityKey, fingerprint });
    return fingerprint;
  }

  // Asks the background which media is queued, downloaded or failed. By
  // default only media whose answer can still change is asked about: never
  // asked, queued or failed. `all` asks about everything, for an explicit scan
  // or when the ledger changed.
  async function refreshDownloadStatuses(options) {
    const settings = Object.assign({ render: true, all: false }, options || {});
    if (!state.pageUrl || !state.images.length) {
      return false;
    }
    const generation = ++downloadStatusGeneration;
    const requestedPageUrl = state.pageUrl;
    const asked = settings.all
      ? state.images
      : state.images.filter((image) => !["downloaded", "new"].includes(image.downloadStatus));
    if (!asked.length) {
      return true;
    }
    const requested = asked.map((image) => ({
      key: mediaIdentityKey(image),
      url: image.url,
      identityKey: normalizedMediaIdentity(image.identityKey)
    }));
    const response = { ok: true, statuses: [] };
    for (let offset = 0; offset < asked.length; offset += MAX_STATUS_FINGERPRINTS) {
      const part = await browser.runtime.sendMessage({
        type: "GET_MEDIA_DOWNLOAD_STATUS",
        incognito: state.incognito,
        pageUrl: requestedPageUrl,
        fingerprints: asked.slice(offset, offset + MAX_STATUS_FINGERPRINTS).map(statusFingerprintFor)
      });
      if (generation !== downloadStatusGeneration || requestedPageUrl !== state.pageUrl) return false;
      if (!part || !part.ok || !Array.isArray(part.statuses)) {
        if (part && part.ok === false) throw new Error(part.error || t("Firefox could not read completed-download status."));
        return false;
      }
      response.statuses.push(...part.statuses);
    }
    if (generation !== downloadStatusGeneration || requestedPageUrl !== state.pageUrl) {
      return false;
    }
    const byIdentity = new Map();
    response.statuses.forEach((status, index) => {
      const request = requested[index];
      if (request) {
        byIdentity.set(request.key, status || {});
      }
    });
    let changed = false;
    for (const image of state.images) {
      const key = mediaIdentityKey(image);
      // Media a running scan added after this lookup started keeps its
      // status unknown, so the next lookup still asks for it.
      if (!byIdentity.has(key)) {
        continue;
      }
      const status = byIdentity.get(key) || {};
      const downloadStatus = ["queued", "downloaded", "failed"].includes(status.status)
        ? status.status
        : "new";
      const downloadFingerprint = String(status.fingerprint || "");
      const downloadedAt = Number(status.completedAt) || 0;
      const downloadedFilename = String(status.filename || "");
      changed = changed || downloadStatusFor(image) !== downloadStatus ||
        (image.downloadFingerprint || "") !== downloadFingerprint ||
        (image.downloadedAt || 0) !== downloadedAt ||
        (image.downloadedFilename || "") !== downloadedFilename;
      image.downloadStatus = downloadStatus;
      image.downloadFingerprint = downloadFingerprint;
      image.downloadedAt = downloadedAt;
      image.downloadedFilename = downloadedFilename;
      if (!imageCanBeSelected(image)) {
        changed = state.selected.delete(image.url) || changed;
      }
    }
    if (settings.render && changed) {
      renderImages();
    }
    return true;
  }

  function scheduleDownloadStatusRefresh(all) {
    downloadStatusRefreshAll = downloadStatusRefreshAll || Boolean(all);
    if (downloadStatusRefreshTimer !== null) {
      return;
    }
    downloadStatusRefreshTimer = setTimeout(() => {
      downloadStatusRefreshTimer = null;
      if (state.busy) {
        scheduleDownloadStatusRefresh();
        return;
      }
      const refreshAll = downloadStatusRefreshAll;
      downloadStatusRefreshAll = false;
      refreshDownloadStatuses({ all: refreshAll }).catch((error) => {
        console.error("AnyDownload could not refresh completed-download status.", error);
      });
    }, DOWNLOAD_STATUS_REFRESH_MS);
  }

  // Each completed file writes the queue record; that only settles media that
  // is queued. The ledger changes when a batch ends or another window or
  // cloud sync records downloads, which can mark any media as downloaded.
  function handleDownloadStatusStorageChanges(changes, areaName) {
    const expectedArea = state.incognito ? "session" : "local";
    if (
      areaName !== expectedArea ||
      !changes ||
      (!changes["downloadLedger:v1"] && !changes["downloadQueueState:v1"]) ||
      !state.pageUrl
    ) {
      return;
    }
    scheduleDownloadStatusRefresh(Boolean(changes["downloadLedger:v1"]));
  }

  function searchTextFor(image) {
    const kinds = (image.kinds || []).join(" ");
    const cached = searchTextCache.get(image);
    if (cached && cached.url === image.url && cached.filename === image.filename &&
        cached.alt === image.alt && cached.pageTitle === image.pageTitle && cached.kinds === kinds) {
      return cached.text;
    }
    const text = `${image.url} ${image.filename || ""} ${image.alt || ""} ${image.pageTitle || ""} ${kinds}`.toLocaleLowerCase();
    searchTextCache.set(image, { url: image.url, filename: image.filename,
      alt: image.alt, pageTitle: image.pageTitle, kinds, text });
    return text;
  }

  function sortNameFor(image) {
    const cached = sortNameCache.get(image);
    if (cached && cached.url === image.url && cached.filename === image.filename &&
        cached.mediaType === image.mediaType) return cached.name;
    const name = baseFilenameForMedia(image, 0);
    sortNameCache.set(image, { url: image.url, filename: image.filename,
      mediaType: image.mediaType, name });
    return name;
  }

  function filteredImages() {
    if (state.showSelected) {
      photosOnlyHiddenCount = 0;
      return sortImages(selectedDownloadableImages());
    }
    const query = elements["filter-input"].value.trim().toLocaleLowerCase();
    const countHidden = state.smartFilters.photosOnly && !state.showIgnored;
    const inCurrentView = [];
    let hidden = 0;
    for (const image of state.images) {
      if (
        isImageIgnored(image) !== state.showIgnored ||
        (state.hideDownloaded && !state.showIgnored && downloadStatusFor(image) === "downloaded") ||
        !imageMatchesInstagramCollectionFilter(image) ||
        (query && !searchTextFor(image).includes(query))
      ) {
        continue;
      }
      if (imageMatchesSmartFilters(image)) {
        inCurrentView.push(image);
      } else if (countHidden && mediaTypeFor(image) === "image" &&
        Filters.matchesSmartFilters(image, filtersWithoutPhotosOnly())) {
        // Would be listed if Photos only were off.
        hidden += 1;
      }
    }
    photosOnlyHiddenCount = hidden;
    return sortImages(inCurrentView);
  }

  function sortImages(images) {
    if (state.sort === "name") images.sort((a, b) => filenameCollator.compare(sortNameFor(a), sortNameFor(b)));
    if (state.sort === "resolution") images.sort((a, b) => (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0));
    return images;
  }

  function hasCollectionFilter() {
    // In the manager Photos only narrows the view only when it hides something.
    const smartFilters = ALWAYS_PHOTOS_ONLY ? filtersWithoutPhotosOnly() : state.smartFilters;
    return Boolean(elements["filter-input"].value.trim()) || state.showSelected ||
      (!state.showIgnored && (state.hideDownloaded || Filters.hasActiveSmartFilters(smartFilters) ||
        (ALWAYS_PHOTOS_ONLY && state.smartFilters.photosOnly && photosOnlyHiddenCount > 0) || state.instagramCollectionFilter !== "all"));
  }

  // Clear filters is offered next to the Photos only shortcut only when
  // another filter also narrows the view.
  function hasOtherCollectionFilter(ignorePhotosOnly) {
    return ignorePhotosOnly
      ? Boolean(elements["filter-input"].value.trim()) || state.hideDownloaded ||
        Filters.hasActiveSmartFilters(filtersWithoutPhotosOnly()) || state.instagramCollectionFilter !== "all"
      : hasCollectionFilter();
  }

  function resetGalleryPage() {
    state.galleryPage = 0;
    elements["image-list"].scrollTop = 0;
    renderImages();
  }

  function resetCollectionView() {
    state.showSelected = false;
    state.galleryPage = 0;
    clearedGallery = null;
    elements["gallery-undo"].hidden = true;
    if (elements["media-preview-dialog"].open) elements["media-preview-dialog"].close();
  }

  // Drops the smaller size variants of one picture (shared/variants.js). The
  // saved gallery only ever gains records, so a dropped one stays in storage;
  // its key is remembered so applySavedGallery does not bring it back.
  function collapseVariantRecords(images) {
    const result = Variants.collapseVariants(images);
    const context = galleryContext;
    if (context && result.replaced.length) {
      if (context.collapsed.size > Gallery.MAX_ITEMS * 2) {
        context.collapsed.clear();
      }
      for (const { dropped } of result.replaced) {
        context.collapsed.add(Gallery.recordKey(dropped));
      }
    }
    return result;
  }

  // A larger variant that replaces a known record inherits its selection:
  // the user already chose that picture, or left it out.
  function carryVariantSelection(replaced, previousImages, selectedBefore) {
    if (!replaced.length) {
      return;
    }
    const previousUrls = new Set(previousImages.map((image) => image.url));
    for (const { dropped, kept } of replaced) {
      if (!previousUrls.has(dropped.url) || previousUrls.has(kept.url)) {
        continue;
      }
      if (selectedBefore.has(dropped.url) && !isImageIgnored(kept) && imageCanBeSelected(kept)) {
        state.selected.add(kept.url);
      } else if (!selectedBefore.has(dropped.url)) {
        state.selected.delete(kept.url);
      }
    }
  }

  function reconcileGallerySelection(previousImages, preserve) {
    const known = new Set(previousImages.map(mediaIdentityKey));
    return new TrackedSelectionSet(reconcileScanSelection(state.images, previousImages, state.selected, preserve,
      (image) => !isImageIgnored(image) && imageCanBeSelected(image) && (preserve && known.has(mediaIdentityKey(image)) ||
        matchesManagerFilters(image) && matchesInstagramCollectionFilter(image, state.instagramCollectionFilter))));
  }

  // Runs after a measurement changed whether a file passes the filters. An
  // icon whose real size was unknown when Select all chose it must not stay
  // selected once Photos only hides it.
  function handleMeasuredFilterChange(image, matchedBefore) {
    const matches = matchesManagerFilters(image);
    if (matches === matchedBefore) {
      return;
    }
    if (!matches && !handSelectedUrls.has(image.url) && state.selected.delete(image.url)) {
      refreshRenderedFilenamePreviews();
    }
    scheduleSmartFilterRefresh();
  }

  function selectedDownloadableImages() {
    return state.images.filter((image) =>
      state.selected.has(image.url) &&
      imageCanBeSelected(image) &&
      !isImageIgnored(image)
    );
  }

  function firstSelectedDownloadableImage() {
    return state.images.find((image) =>
      state.selected.has(image.url) &&
      imageCanBeSelected(image) &&
      !isImageIgnored(image)
    );
  }

  // Makes the names of selected media up to the one with this selection number.
  function renderSelectedFilenames(number) {
    const plan = selectedFilenamePlan;
    if (!plan) {
      return;
    }
    const last = Math.min(number, plan.images.length);
    for (; plan.next < last; plan.next += 1) {
      const image = plan.images[plan.next];
      state.filenamePreviewByUrl.set(image.url, Templates.render(
        plan.template,
        filenameMetadata(image, plan.next, plan.date),
        { usedNames: plan.usedNames }
      ));
    }
  }

  function friendlyFilename(image) {
    const number = state.selectionNumberByUrl.get(image.url);
    if (number && selectedFilenamePlan && selectedFilenamePlan.next < number &&
      selectedFilenamePlan.images[number - 1] === image) {
      renderSelectedFilenames(number);
    }
    if (state.filenamePreviewByUrl.has(image.url)) {
      return state.filenamePreviewByUrl.get(image.url);
    }
    if (filenamePreviewContext && filenamePreviewContext.result.ok) {
      const preview = Templates.preview(
        filenamePreviewContext.result.value,
        filenameMetadata(image, 0, filenamePreviewContext.date)
      );
      const filename = preview.ok ? preview.value : baseFilenameForMedia(image, 0);
      state.filenamePreviewByUrl.set(image.url, filename);
      return filename;
    }
    const index = Math.max(0, state.images.indexOf(image));
    const filename = baseFilenameForMedia(image, index);
    state.filenamePreviewByUrl.set(image.url, filename);
    return filename;
  }

  function validPixelDimension(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 && number <= 1000000
      ? Math.round(number)
      : 0;
  }

  function currentImageForUrl(url) {
    if (indexedImages !== state.images) {
      indexedImages = state.images;
      imageByUrl = new Map(state.images.map((image) => [image.url, image]));
    }
    return imageByUrl.get(url) || null;
  }

  function applyMeasuredDimensions(image, width, height) {
    width = validPixelDimension(width);
    height = validPixelDimension(height);
    if (!width || !height) {
      image.dimensionStatus = "unavailable";
      return false;
    }
    if (image.width !== width || image.height !== height) {
      const template = filenameTemplateStatus();
      if (template.ok && (template.tokens.includes("width") || template.tokens.includes("height"))) {
        markFilenamePreviewsDirty();
      }
    }
    image.width = width;
    image.height = height;
    image.dimensionStatus = "known";
    return true;
  }

  function formatMediaDuration(value) {
    const seconds = Number(value);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      return "";
    }
    const rounded = Math.round(seconds);
    const hours = Math.floor(rounded / 3600);
    const minutes = Math.floor((rounded % 3600) / 60);
    const remainder = rounded % 60;
    return hours
      ? `${hours}:${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`
      : `${minutes}:${String(remainder).padStart(2, "0")}`;
  }

  // The video chip on a tile: its length, or "Video" until the length is known,
  // so a video never looks like a photo.
  function videoFactText(image) {
    return formatMediaDuration(image.duration) || t("Video");
  }

  // Collectors label where a file was found ("Lazy image", "Video poster") in
  // English, and those labels are also search text and saved data. Each
  // distinct label is translated once, so a card costs one map lookup per label.
  const kindLabels = new Map();
  const MAX_KIND_LABELS = 2000;

  function kindLabel(kind) {
    let label = kindLabels.get(kind);
    if (label === undefined) {
      if (kindLabels.size >= MAX_KIND_LABELS) {
        kindLabels.clear();
      }
      label = localize(String(kind));
      kindLabels.set(kind, label);
    }
    return label;
  }

  function imageMetaText(image) {
    const video = mediaTypeFor(image) === "video";
    const dimensions = image.width && image.height
      ? `${Math.round(image.width).toLocaleString()} × ${Math.round(image.height).toLocaleString()}`
      : image.dimensionStatus === "loading"
        ? video ? t("checking video…") : t("checking full size…")
        : !video && image.dimensionStatus === "unavailable"
          ? t("full size unavailable")
          : video ? t("resolution unknown") : t("size unknown");
    const duration = video ? formatMediaDuration(image.duration) : "";
    const kinds = image.kinds
      ? image.kinds.map(kindLabel).join(", ")
      : video ? t("Video") : t("Image");
    return [dimensions, duration, kinds]
      .filter(Boolean)
      .join(" · ");
  }

  function imageSizeText(image) {
    return image.width && image.height
      ? `${Math.round(image.width).toLocaleString()} × ${Math.round(image.height).toLocaleString()}`
      : "";
  }

  function selectionNumberText(image) {
    const number = state.selected.has(image.url) && state.selectionNumberByUrl.get(image.url);
    return number ? number.toLocaleString() : "";
  }

  // Instagram records carry their place in a post or story as "Instagram post 2/4 image".
  function instagramPlacement(image) {
    const kind = (image.kinds || []).find((value) => /^Instagram /.test(String(value)));
    const match = /^Instagram (post|reel|story|highlight)(?: (\d+)\/(\d+))?/.exec(String(kind || ""));
    return match
      ? { kind: match[1], position: Number(match[2]) || 1, total: Number(match[3]) || 1 }
      : null;
  }

  function registerImageMeta(meta, image) {
    let nodes = renderedMetaNodes.get(image.url);
    if (!nodes) {
      nodes = new Set();
      renderedMetaNodes.set(image.url, nodes);
    }
    nodes.add(meta);
  }

  function updateImageMetas(url) {
    const image = currentImageForUrl(url);
    const nodes = renderedMetaNodes.get(url);
    if (!image || !nodes) {
      return;
    }
    for (const meta of nodes) {
      if (meta.isConnected) {
        const format = meta.dataset.metaFormat;
        setText(meta, format === "size" ? imageSizeText(image)
          : format === "duration" ? videoFactText(image) : imageMetaText(image));
      } else {
        nodes.delete(meta);
      }
    }
    if (!nodes.size) {
      renderedMetaNodes.delete(url);
    }
    // A measured size can turn a tile into a small-media tile without a render.
    const className = imageRowClassName(image);
    for (const record of renderedNameNodes.get(url) || []) {
      if (record.row && record.row.className !== className) record.row.className = className;
    }
  }

  function applyDimensionResult(url, result) {
    const image = currentImageForUrl(url);
    if (!image) {
      return false;
    }
    const matchedBefore = matchesManagerFilters(image);
    const applied = applyMeasuredDimensions(image, result.width, result.height);
    updateImageMetas(url);
    if (applied && filenamePreviewsDirty) {
      refreshRenderedFilenamePreviews();
    }
    handleMeasuredFilterChange(image, matchedBefore);
    return applied;
  }

  function resetCancelledDimensionStatus(url) {
    if (dimensionProbeScheduler.getStatus(url) !== "none" || videoProbeScheduler.getStatus(url) !== "none") {
      return;
    }
    const image = currentImageForUrl(url);
    if (image && (!image.width || !image.height || mediaTypeFor(image) === "video") &&
      image.dimensionStatus === "loading") {
      delete image.dimensionStatus;
      updateImageMetas(url);
    }
  }

  // Direct http(s) video files missing a length or frame size. YouTube reports
  // its own length, and Telegram files are reachable only through the page.
  function videoNeedsMetadata(image) {
    return mediaTypeFor(image) === "video" &&
      (!image.duration || !image.width || !image.height) &&
      image.dimensionStatus !== "unavailable" &&
      /^https?:\/\//i.test(String(image.url || "")) &&
      !Gallery.youtubeUrl(image) &&
      !(Telegram && Telegram.isMediaUrl(image.url));
  }

  // Fills only what the page did not report; a probe never overrides it.
  function applyVideoProbeResult(url, result) {
    const image = currentImageForUrl(url);
    if (!image) {
      return false;
    }
    const matchedBefore = matchesManagerFilters(image);
    const width = validPixelDimension(result.width);
    const height = validPixelDimension(result.height);
    const duration = Number(result.duration) > 0 ? Number(result.duration) : 0;
    let changed = false;
    if (width && height && (!image.width || !image.height)) {
      image.width = width;
      image.height = height;
      changed = true;
      const template = filenameTemplateStatus();
      if (template.ok && (template.tokens.includes("width") || template.tokens.includes("height"))) {
        markFilenamePreviewsDirty();
      }
    }
    if (duration && !image.duration) {
      image.duration = duration;
      changed = true;
    }
    image.dimensionStatus = changed || (image.width && image.height) ? "known" : "unavailable";
    updateImageMetas(url);
    if (changed && filenamePreviewsDirty) {
      refreshRenderedFilenamePreviews();
    }
    if (matchedBefore !== matchesManagerFilters(image)) {
      scheduleSmartFilterRefresh();
    }
    if (changed) {
      scheduleVideoMetadataSave();
    }
    return changed;
  }

  function probeVideoMetadata(image, generation) {
    const cached = videoProbeScheduler.getResult(image.url);
    if (cached && !cached.cancelled) {
      return Promise.resolve(applyVideoProbeResult(image.url, cached));
    }
    image.dimensionStatus = "loading";
    updateImageMetas(image.url);
    return videoProbeScheduler
      .request(image.url, { generation })
      .then((result) => {
        if (result.cancelled) {
          resetCancelledDimensionStatus(image.url);
          return false;
        }
        return applyVideoProbeResult(image.url, result);
      });
  }

  function probeFullImageDimensions(image, generation) {
    if (mediaTypeFor(image) === "video") {
      return Promise.resolve(false);
    }
    if (image.width && image.height) {
      return Promise.resolve(true);
    }
    const cached = dimensionProbeScheduler.getResult(image.url);
    if (cached && !cached.cancelled) {
      return Promise.resolve(applyDimensionResult(image.url, cached));
    }
    image.dimensionStatus = "loading";
    updateImageMetas(image.url);
    return dimensionProbeScheduler
      .request(image.url, { generation })
      .then((result) => {
        if (result.cancelled) {
          resetCancelledDimensionStatus(image.url);
          return false;
        }
        return applyDimensionResult(image.url, result);
      });
  }

  function loadVisibleThumbnail(thumbnail) {
    const source = thumbnail.dataset.src;
    const image = thumbnail.anydownloadImage;
    if (!source || !image) {
      return;
    }
    delete thumbnail.dataset.src;
    const thumbnailIsFullImage = mediaTypeFor(image) === "image" && source === image.url;
    if (!image.width || !image.height) {
      if (thumbnailIsFullImage) {
        image.dimensionStatus = "loading";
        updateImageMetas(image.url);
        thumbnail.addEventListener("load", () => {
          const current = currentImageForUrl(image.url);
          if (current && (!current.width || !current.height)) {
            const matchedBefore = matchesManagerFilters(current);
            const applied = applyMeasuredDimensions(current, thumbnail.naturalWidth, thumbnail.naturalHeight);
            if (applied && filenamePreviewsDirty) {
              refreshRenderedFilenamePreviews();
            }
            handleMeasuredFilterChange(current, matchedBefore);
          }
          updateImageMetas(image.url);
        }, { once: true });
        thumbnail.addEventListener("error", () => {
          const current = currentImageForUrl(image.url);
          if (current && (!current.width || !current.height)) {
            current.dimensionStatus = "unavailable";
          }
          updateImageMetas(image.url);
        }, { once: true });
      }
    }
    thumbnail.src = source;
    updateImageMetas(image.url);
  }

  function updateSummary(visibleImages) {
    // Listing the view also counts what Photos only hides, which the chips show.
    const visible = Array.isArray(visibleImages) ? visibleImages : filteredImages();
    updateGalleryControls();
    updateMediaTypeTabs();
    updateInstagramCollectionTabs();
    renderActiveFilterChips();
    renderStreamStrip();
    updateMediaActions();
    for (const records of renderedNameNodes.values()) {
      for (const record of records) {
        if (record.label.isConnected) updateRenderedCardActions(record);
      }
    }
    updateInstagramGroupToggles();
    let renderedSelection = false;
    for (const row of renderedRowCache.values()) {
      if (row.isConnected && / selected\b/.test(row.className)) {
        renderedSelection = true;
        break;
      }
    }
    elements["image-list"].classList.toggle("has-selection", renderedSelection);
    elements["page-label"].title = elements["page-label"].textContent;
    scheduleGallerySave();
    const total = state.images.length;
    const selectionBusy = state.busy && !state.liveScanning;
    const ignoredCount = state.images.filter(isImageIgnored).length;
    const storedIgnoredCount = state.ignoredKeys.size;
    const availableCount = total - ignoredCount;
    const downloadedCount = state.images.filter((image) =>
      !isImageIgnored(image) && downloadStatusFor(image) === "downloaded"
    ).length;
    const queuedCount = state.images.filter((image) =>
      !isImageIgnored(image) && downloadStatusFor(image) === "queued"
    ).length;
    const selectedItems = selectedDownloadableImages();
    const selected = selectedItems.length;
    const selectedVideos = selectedItems.filter((item) => mediaTypeFor(item) === "video").length;
    const selectedHasVideo = selectedVideos > 0;
    // A mixed selection names its videos, so photos and videos are told apart before downloading.
    const mixedSelection = selectedHasVideo && selectedVideos < selected;
    const visibleUrls = new Set(visible.map((image) => image.url));
    const hiddenSelected = selectedItems.filter((image) => !visibleUrls.has(image.url)).length;
    const hasFilter = hasCollectionFilter();
    const folder = folderStatus();
    const template = filenameTemplateStatus();
    const viewTotal = state.showIgnored ? ignoredCount : availableCount;
    let summary;
    if (state.showSelected) {
      summary = tn(visible.length, "{count} selected file", "{count} selected files",
        { count: visible.length.toLocaleString() });
    } else if (hasFilter) {
      const shown = { shown: visible.length.toLocaleString(), total: viewTotal.toLocaleString() };
      summary = state.showIgnored
        ? t("{shown} of {total} ignored shown", shown)
        : t("{shown} of {total} available shown", shown);
      if (photosOnlyHiddenCount) {
        summary = t("{summary} · icons and logos hidden: {hidden}",
          { summary, hidden: photosOnlyHiddenCount.toLocaleString() });
      }
    } else if (state.showIgnored) {
      summary = storedIgnoredCount === ignoredCount
        ? tn(ignoredCount, "{count} ignored item", "{count} ignored items", { count: ignoredCount.toLocaleString() })
        : t("{ignored} on this page · {rules} site rules",
          { ignored: ignoredCount.toLocaleString(), rules: storedIgnoredCount.toLocaleString() });
    } else {
      summary = tn(availableCount, "{count} media item", "{count} media items",
        { count: availableCount.toLocaleString() });
    }
    elements["summary-label"].textContent = summary;
    elements["ignored-button"].textContent = state.showIgnored
      ? t("Show media")
      : t("Ignored ({count})", { count: storedIgnoredCount.toLocaleString() });
    elements["ignored-button"].disabled = state.busy || (!storedIgnoredCount && !state.showIgnored);
    elements["ignored-button"].classList.toggle("active", state.showIgnored);
    elements["ignored-button"].setAttribute("aria-pressed", String(state.showIgnored));
    elements["clear-ignored-button"].hidden = !state.showIgnored || !storedIgnoredCount;
    elements["clear-ignored-button"].disabled = state.busy;
    elements["downloaded-button"].hidden = state.showIgnored;
    elements["downloaded-button"].disabled = state.busy || downloadedCount === 0;
    elements["downloaded-button"].textContent = state.hideDownloaded
      ? t("Show downloaded ({count})", { count: downloadedCount.toLocaleString() })
      : t("Hide downloaded ({count})", { count: downloadedCount.toLocaleString() });
    elements["downloaded-button"].classList.toggle("active", state.hideDownloaded);
    elements["downloaded-button"].setAttribute("aria-pressed", String(state.hideDownloaded));
    elements["select-all-button"].hidden = state.showIgnored || state.showSelected;
    elements["select-none-button"].hidden = state.showIgnored;
    elements["select-all-button"].disabled = selectionBusy || !visible.some((image) =>
      downloadStatusFor(image) !== "downloaded" && imageCanBeSelected(image)
    );
    elements["select-none-button"].disabled = selectionBusy || selected === 0;
    elements["select-all-button"].textContent = hasFilter ? t("Select matches only") : t("Select all");
    elements["select-all-button"].title = hasFilter
      ? t("Select every matching file ({shortcut}+A). Shift+click a card to select a range.", { shortcut: shortcutModifier })
      : t("Select every file ({shortcut}+A). Shift+click a card to select a range.", { shortcut: shortcutModifier });
    elements["select-none-button"].textContent = t("Deselect");
    elements["download-button"].hidden = state.showIgnored;
    elements["archive-footer-button"].hidden = state.showIgnored;
    elements["upload-button"].hidden = state.showIgnored || state.incognito;
    const videosText = mixedSelection
      ? tn(selectedVideos, "{count} video", "{count} videos", { count: selectedVideos.toLocaleString() })
      : "";
    elements["selected-label"].textContent = state.showIgnored
      ? t("{count} ignored here", { count: ignoredCount.toLocaleString() })
      : [
        t("{count} selected", { count: selected.toLocaleString() }),
        videosText,
        hiddenSelected ? t("{count} hidden", { count: hiddenSelected.toLocaleString() }) : ""
      ].filter(Boolean).join(" · ");
    elements["selected-label"].setAttribute("aria-pressed", String(state.showSelected));
    let reviewLabel = t("Back to collection");
    if (!state.showSelected) {
      reviewLabel = tn(selected, "Review {count} selected file", "Review {count} selected files",
        { count: selected.toLocaleString() });
      if (mixedSelection) {
        const selectedPhotos = selected - selectedVideos;
        reviewLabel = t("{review}: {images} and {videos}", {
          review: reviewLabel,
          images: tn(selectedPhotos, "{count} image", "{count} images", { count: selectedPhotos.toLocaleString() }),
          videos: videosText
        });
      }
      if (hiddenSelected) {
        reviewLabel = t("{review}, including {count} hidden by filters",
          { review: reviewLabel, count: hiddenSelected.toLocaleString() });
      }
    }
    elements["selected-label"].setAttribute("aria-label", reviewLabel);
    elements["selected-label"].disabled = state.showIgnored || (!selected && !state.showSelected);
    elements["back-to-collection-button"].hidden = !state.showSelected;
    elements["action-detail"].textContent = editTrackerId || createTrackerMode
      ? t("Downloads/{folder}", { folder: folder.value || "" })
      : state.showIgnored
        ? storedIgnoredCount === ignoredCount
          ? t("Restore media to make it downloadable again")
          : t("{count} rules saved for this site", { count: storedIgnoredCount.toLocaleString() })
        : selected
          ? !folder.ok
            ? localize(folder.error)
            : !template.ok
              ? localize(template.error)
              : t("Downloads/{folder}", { folder: folder.value })
          : queuedCount
            ? tn(queuedCount, "{count} item is already queued", "{count} items are already queued",
              { count: queuedCount.toLocaleString() })
            : downloadedCount
              ? t("{count} previously downloaded · check one to download again", { count: downloadedCount.toLocaleString() })
              : t("Choose files to download");
    const warning = hiddenSelected
      ? tn(hiddenSelected,
        "Download includes {count} file hidden by your filters. Review selected before downloading.",
        "Download includes {count} files hidden by your filters. Review selected before downloading.",
        { count: hiddenSelected.toLocaleString() })
      : "";
    elements["selection-warning"].textContent = warning;
    elements["selection-warning"].hidden = state.showIgnored || !warning;
    const selectedCount = { count: selected.toLocaleString() };
    elements["download-button"].textContent = selected === 1
      ? mediaTypeFor(selectedItems[0]) === "video" ? t("Download video") : t("Download image")
      : !selected ? t("Download selected")
        : mixedSelection ? tn(selected, "Download {count} file", "Download {count} files", selectedCount)
          : selectedHasVideo
            ? tn(selected, "Download {count} video", "Download {count} videos", selectedCount)
            : tn(selected, "Download {count} image", "Download {count} images", selectedCount);
    elements["action-detail"].title = elements["action-detail"].textContent;
    elements["download-settings-button"].classList.toggle("active", !folder.ok || !template.ok);
    elements["download-settings-button"].title = folder.ok
      ? t("Download settings · Downloads/{folder}", { folder: folder.value })
      : t("Fix destination folder: {error}", { error: localize(folder.error) });
    elements["download-button"].disabled = state.busy || Boolean(galleryCollection) || selected === 0 || !folder.ok || !template.ok;
    elements["download-options-button"].hidden = state.showIgnored;
    elements["download-options-button"].disabled = state.busy || Boolean(galleryCollection) || selected === 0;
    elements["archive-selection-help"].hidden = !selectedHasVideo;
    elements["archive-footer-button"].disabled = state.busy || Boolean(galleryCollection) || selected === 0 ||
      selectedHasVideo || !folder.ok || !template.ok;
    elements["archive-footer-button"].title = selectedHasVideo
      ? t("ZIP archives currently support image-only selections")
      : t("Download selected images as ZIP archives");
    elements["upload-button"].disabled = state.incognito || state.busy || Boolean(galleryCollection) ||
      selected === 0 || selected > 500 || !template.ok;
    elements["upload-button"].title = t("Upload up to 500 selected images and videos to Immich");
    updateInstagramCollectionsButton();
    elements["image-list"].setAttribute(
      "aria-label",
      state.showSelected ? t("Selected media") : state.showIgnored ? t("Ignored media") : t("Saved media from this website")
    );
    if (elements["media-preview-dialog"].open) {
      const image = currentPreviewImage();
      if (image) updatePreviewSelection(image);
      else elements["media-preview-dialog"].close();
    }
  }

  function hidePanel(id) {
    const panel = elements[id];
    if (panel.matches(":popover-open")) panel.hidePopover();
  }

  function currentMediaActionImage() {
    if (!mediaActionTarget || mediaActionTarget.generation !== sourcePageGeneration ||
      mediaActionTarget.incognito !== state.incognito || mediaActionTarget.sourceTabId !== state.sourceTabId) return null;
    return state.images.find((image) => mediaIdentityKey(image) === mediaActionTarget.identity) || null;
  }

  function closeMediaActions(restoreFocus = false) {
    hidePanel("media-actions-panel");
    mediaActionTarget = null;
    if (mediaActionsOpener) mediaActionsOpener.setAttribute("aria-expanded", "false");
    if (restoreFocus) focusCollectionControl(mediaActionsOpener);
  }

  function updateMediaActions() {
    if (!mediaActionTarget) return;
    const image = currentMediaActionImage();
    if (!image) {
      closeMediaActions();
      return;
    }
    const ignored = isImageIgnored(image);
    const status = downloadStatusFor(image);
    elements["media-actions-heading"].textContent = friendlyFilename(image);
    elements["media-action-preview-button"].disabled = state.busy;
    elements["media-action-download-button"].hidden = ignored;
    elements["media-action-download-button"].disabled = state.busy || Boolean(galleryCollection) || status === "queued";
    elements["media-action-download-button"].textContent = status === "downloaded" ? t("Download again")
      : status === "queued" ? t("Already queued") : status === "failed" ? t("Retry download") : t("Download file");
    elements["media-action-ignore-button"].disabled = state.busy;
    elements["media-action-ignore-button"].textContent = ignored ? t("Restore media") : t("Ignore on this website");
  }

  function openMediaActions(image, opener) {
    if (state.busy) return;
    if (mediaActionsOpener) mediaActionsOpener.setAttribute("aria-expanded", "false");
    mediaActionTarget = { identity: mediaIdentityKey(image), generation: sourcePageGeneration,
      incognito: state.incognito, sourceTabId: state.sourceTabId };
    mediaActionsOpener = opener;
    updateMediaActions();
    if (!mediaActionTarget) return;
    elements["media-actions-panel"].showPopover();
    opener.setAttribute("aria-expanded", "true");
    elements["media-action-preview-button"].focus();
  }

  function downloadStatusBadgeText(status) {
    return status === "downloaded" ? t("Downloaded") : status === "queued" ? t("Queued") : status === "failed" ? t("Failed") : t("New");
  }

  function downloadStatusBadgeTitle(image, status) {
    return status === "downloaded" && image.downloadedAt
      ? t("Completed {time}", { time: new Date(image.downloadedAt).toLocaleString() })
      : status === "downloaded"
        ? t("This media has already completed through AnyDownload on this website")
        : status === "queued"
          ? t("This media is already in the download queue")
          : status === "failed"
            ? t("The latest queued attempt failed")
            : t("This media has not completed through AnyDownload on this website");
  }

  // "selected" mirrors the checkbox as a class: :has(input:checked) made
  // every checkbox change restyle the whole grid.
  function imageRowClassName(image) {
    const video = mediaTypeFor(image) === "video";
    const ignored = isImageIgnored(image);
    const smallMedia = !video && image.width > 0 && image.height > 0 && Math.max(image.width, image.height) < 200;
    const selected = !ignored && state.selected.has(image.url) && imageCanBeSelected(image);
    return `image-row${video ? " video" : ""}${ignored ? " ignored" : ""}${downloadStatusFor(image) === "downloaded" ? " downloaded" : ""}${smallMedia ? " small-media" : ""}${selected ? " selected" : ""}`;
  }

  function thumbnailUrlFor(image) {
    return mediaTypeFor(image) === "video" ? image.previewUrl || "" : image.previewUrl || image.url;
  }

  function slideCountText(image) {
    const placement = instagramPlacement(image);
    return placement && placement.total > 1 && ["post", "reel"].includes(placement.kind)
      ? `${placement.position}/${placement.total}`
      : "";
  }

  // Only the card structure is part of the signature; status, selection,
  // names and sizes are refreshed in place by bindImageRow.
  function imageRowSignature(image) {
    const video = mediaTypeFor(image) === "video";
    return [
      image.url,
      video ? "video" : "image",
      isImageIgnored(image) ? "ignored" : "",
      thumbnailUrlFor(image),
      slideCountText(image)
    ].join("\u0001");
  }

  function imageRowCacheKey(image) {
    return `${mediaIdentityKey(image)}\u0000${image.url}`;
  }

  function makeImageRow(image) {
    const ignored = isImageIgnored(image);
    const video = mediaTypeFor(image) === "video";
    const row = document.createElement("article");
    row.setAttribute("role", "listitem");

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.addEventListener("change", () => {
      const current = row.anydownloadImage;
      if (!selectImage(current, checkbox.checked)) {
        checkbox.checked = state.selected.has(current.url) && imageCanBeSelected(current);
      } else {
        selectionAnchorUrl = current.url;
        if (state.showSelected) renderImages();
      }
    });

    const previewButton = document.createElement("button");
    previewButton.type = "button";
    previewButton.className = "row-action-button preview";
    previewButton.textContent = t("Preview");
    previewButton.title = video ? t("Preview video") : t("Preview image");
    previewButton.addEventListener("click", () => openGalleryPreview(row.anydownloadImage, previewButton));

    const thumbnailFrame = document.createElement("div");
    thumbnailFrame.className = `thumbnail-frame${video ? " video" : ""}`;
    let thumbnail = null;
    const thumbnailUrl = thumbnailUrlFor(image);
    if (thumbnailUrl) {
      thumbnail = document.createElement("img");
      thumbnail.alt = "";
      thumbnail.loading = "lazy";
      thumbnail.decoding = "async";
      thumbnail.referrerPolicy = "no-referrer";
      thumbnail.dataset.src = thumbnailUrl;
      thumbnail.addEventListener("error", () => thumbnail.classList.add("broken"));
      thumbnailFrame.appendChild(thumbnail);
    } else {
      const placeholder = document.createElement("span");
      // The tile's video chip names the media; the placeholder is a play mark.
      placeholder.className = "video-placeholder";
      placeholder.setAttribute("aria-hidden", "true");
      thumbnailFrame.appendChild(placeholder);
    }
    const selectionNumber = document.createElement("span");
    selectionNumber.className = "selection-number";
    selectionNumber.setAttribute("aria-hidden", "true");
    const facts = document.createElement("span");
    facts.className = "thumbnail-facts";
    facts.setAttribute("aria-hidden", "true");
    const slideCount = slideCountText(image);
    if (slideCount) {
      const slides = document.createElement("span");
      slides.className = "thumbnail-fact slides";
      slides.textContent = slideCount;
      facts.appendChild(slides);
    }
    let duration = null;
    if (video) {
      // Filled by bindImageRow, and in place once a probe learns the length.
      duration = document.createElement("span");
      duration.className = "thumbnail-fact play";
      duration.dataset.metaFormat = "duration";
      facts.appendChild(duration);
    }
    const size = document.createElement("span");
    size.className = "thumbnail-fact size";
    size.dataset.metaFormat = "size";
    facts.appendChild(size);
    thumbnailFrame.append(selectionNumber, facts);

    const copy = document.createElement("div");
    copy.className = "image-copy";
    const name = document.createElement("div");
    name.className = "image-name";
    const filenameLabel = document.createElement("span");
    name.append(filenameLabel);
    if (video) {
      const mediaBadge = document.createElement("span");
      mediaBadge.className = "media-type-badge";
      mediaBadge.textContent = t("Video");
      mediaBadge.title = t("Direct video file");
      name.append(mediaBadge);
    }
    const statusBadge = document.createElement("span");
    name.append(statusBadge);
    const url = document.createElement("div");
    url.className = "image-url";
    url.textContent = image.url;
    url.title = image.url;
    const meta = document.createElement("div");
    meta.className = "image-meta";
    copy.append(name, url, meta);

    const actions = document.createElement("div");
    actions.className = "row-actions";
    const more = document.createElement("button");
    more.type = "button";
    more.className = "row-action-button row-more-button";
    more.textContent = t("More");
    more.setAttribute("aria-expanded", "false");
    more.setAttribute("aria-controls", "media-actions-panel");
    more.addEventListener("click", () => openMediaActions(row.anydownloadImage, more));
    actions.append(previewButton, more);
    if (ignored) {
      row.append(thumbnailFrame, copy, actions);
    } else {
      row.append(checkbox, thumbnailFrame, copy, actions);
      // A click anywhere on the card toggles it, so Ctrl/Cmd+click adds or
      // removes one card as in a file manager; Shift+click selects a range.
      row.addEventListener("click", (event) => {
        const onCheckbox = event.target === checkbox;
        if (checkbox.disabled || (!onCheckbox && event.target.closest("button, input"))) return;
        if (event.shiftKey) {
          // The checkbox has already flipped by the time the click bubbles here.
          const selected = onCheckbox ? checkbox.checked : !checkbox.checked;
          if (selectImageRange(row.anydownloadImage, selected)) {
            if (onCheckbox) event.preventDefault();
            return;
          }
        }
        if (!onCheckbox) checkbox.click();
      });
    }
    checkbox.dataset.focusKey = `${mediaIdentityKey(image)}:select`;
    for (const action of actions.children) action.dataset.focusKey = `${mediaIdentityKey(image)}:${action.className}`;
    row.anydownloadParts = { checkbox, previewButton, more, thumbnail, filenameLabel, name, statusBadge, selectionNumber, size, duration, meta };
    row.anydownloadSignature = imageRowSignature(image);
    bindImageRow(row, image);
    return row;
  }

  // Connects a new or reused card to the current render and refreshes the
  // parts that change without rebuilding it.
  function bindImageRow(row, image) {
    const parts = row.anydownloadParts;
    const { checkbox, previewButton, more, thumbnail, statusBadge, size, meta } = parts;
    const downloadStatus = downloadStatusFor(image);
    const className = imageRowClassName(image);
    if (row.className !== className) row.className = className;
    row.anydownloadImage = image;
    row.anydownloadThumbnail = thumbnail;
    row.anydownloadGeneration = renderGeneration;

    const checked = state.selected.has(image.url) && imageCanBeSelected(image);
    if (checkbox.checked !== checked) checkbox.checked = checked;
    const checkboxDisabled = (state.busy && !state.liveScanning) || downloadStatus === "queued";
    if (checkbox.disabled !== checkboxDisabled) checkbox.disabled = checkboxDisabled;

    const badgeClass = `download-status-badge ${downloadStatus}`;
    if (statusBadge.className !== badgeClass) statusBadge.className = badgeClass;
    setText(statusBadge, downloadStatusBadgeText(downloadStatus));
    setTitle(statusBadge, downloadStatusBadgeTitle(image, downloadStatus));

    let nameRecords = renderedNameNodes.get(image.url);
    if (!nameRecords) {
      nameRecords = new Set();
      renderedNameNodes.set(image.url, nameRecords);
    }
    const record = {
      row,
      label: parts.filenameLabel,
      container: parts.name,
      checkbox,
      previewButton,
      number: parts.selectionNumber,
      moreButton: more
    };
    nameRecords.add(record);
    applyRenderedFilename(record, image, friendlyFilename(image));

    setText(size, imageSizeText(image));
    registerImageMeta(size, image);
    if (parts.duration) {
      setText(parts.duration, videoFactText(image));
      registerImageMeta(parts.duration, image);
    }
    setText(meta, imageMetaText(image));
    registerImageMeta(meta, image);

    if (thumbnail) {
      thumbnail.anydownloadImage = image;
      thumbnail.anydownloadGeneration = renderGeneration;
      if (thumbnail.dataset.src) {
        if (thumbnailObserver) thumbnailObserver.observe(thumbnail);
        else loadVisibleThumbnail(thumbnail);
      }
    }
    if (dimensionObserver && (mediaTypeFor(image) !== "video" || videoNeedsMetadata(image))) {
      dimensionObserver.observe(row);
    }
    return row;
  }

  function scheduleFilterRender() {
    if (filterRenderTimer !== null) {
      clearTimeout(filterRenderTimer);
    }
    filterRenderTimer = setTimeout(() => {
      filterRenderTimer = null;
      state.showSelected = false;
      resetGalleryPage();
    }, FILTER_RENDER_DEBOUNCE_MS);
  }

  function applyMediaView(value) {
    const view = value === "list" ? "list" : "grid";
    elements["image-list"].dataset.view = view;
    elements["grid-view-button"].setAttribute("aria-pressed", String(view === "grid"));
    elements["list-view-button"].setAttribute("aria-pressed", String(view === "list"));
  }

  function resetMediaFilters() {
    elements["filter-input"].value = "";
    state.hideDownloaded = false;
    state.instagramCollectionFilter = "all";
    state.showSelected = false;
    elements["instagram-collection-filter-select"].value = "all";
    applySmartFiltersToControls(ALWAYS_PHOTOS_ONLY ? DEFAULT_MANAGER_FILTERS : Filters.DEFAULT_FILTERS);
    handleSmartFilterChange();
    closeMediaFilters();
    elements["filter-input"].focus();
  }

  function closeMediaFilters() {
    const panel = elements["smart-filter-panel"];
    if (panel.matches(":popover-open")) {
      panel.hidePopover();
    }
  }

  function renderImages() {
    // A manager tab in the background keeps collecting; its cards are drawn
    // once when it is shown again.
    if (document.visibilityState === "hidden") {
      renderDeferred = true;
      return;
    }
    renderDeferred = false;
    const focusedKey = document.activeElement && document.activeElement.dataset && document.activeElement.dataset.focusKey;
    if (filterRenderTimer !== null) {
      clearTimeout(filterRenderTimer);
      filterRenderTimer = null;
    }
    updateFilenameTemplateUi();
    renderGeneration += 1;
    if (thumbnailObserver) {
      thumbnailObserver.disconnect();
    }
    if (dimensionObserver) {
      dimensionObserver.disconnect();
    }
    visibleDimensionRows.clear();
    renderedMetaNodes.clear();
    renderedNameNodes.clear();
    renderedInstagramGroups = [];
    const cancelledUrls = [
      ...dimensionProbeScheduler.cancelQueued(() => true),
      ...videoProbeScheduler.cancelQueued(() => true)
    ];
    for (const url of cancelledUrls) {
      resetCancelledDimensionStatus(url);
    }

    // Both observers last as long as the page: a redraw only changes what
    // they watch (disconnect() above), and each answer is checked against
    // the redraw that is current when it arrives.
    if (typeof IntersectionObserver === "function" && !thumbnailObserver) {
      const list = elements["image-list"];
      const nextThumbnailObserver = new IntersectionObserver((entries) => {
        const generation = renderGeneration;
        for (const entry of entries) {
          const thumbnail = entry.target;
          if (
            thumbnail.anydownloadGeneration !== generation ||
            !thumbnail.isConnected ||
            !list.contains(thumbnail)
          ) {
            nextThumbnailObserver.unobserve(thumbnail);
            continue;
          }
          if (entry.isIntersecting && thumbnail.dataset.src) {
            loadVisibleThumbnail(thumbnail);
            nextThumbnailObserver.unobserve(thumbnail);
          }
        }
      }, { root: list, rootMargin: "100px" });
      thumbnailObserver = nextThumbnailObserver;

      const nextDimensionObserver = new IntersectionObserver((entries) => {
        const generation = renderGeneration;
        for (const entry of entries) {
          const row = entry.target;
          const image = row.anydownloadImage;
          if (
            !image ||
            row.anydownloadGeneration !== generation ||
            generation !== renderGeneration ||
            !row.isConnected ||
            !list.contains(row)
          ) {
            nextDimensionObserver.unobserve(row);
            continue;
          }

          if (entry.isIntersecting) {
            visibleDimensionRows.set(image.url, { row, generation });
            if (
              !state.busy &&
              mediaTypeFor(image) === "image" &&
              (!image.width || !image.height) &&
              image.dimensionStatus !== "unavailable" &&
              image.previewUrl &&
              image.previewUrl !== image.url
            ) {
              probeFullImageDimensions(image, generation);
            } else if (!state.busy && videoNeedsMetadata(image)) {
              probeVideoMetadata(image, generation);
            } else {
              updateImageMetas(image.url);
            }
            continue;
          }

          const visible = visibleDimensionRows.get(image.url);
          if (visible && visible.row === row && visible.generation === generation) {
            visibleDimensionRows.delete(image.url);
          }
          const offScreen = (url, context) => url === image.url && context && context.generation === generation;
          const cancelled = [
            ...dimensionProbeScheduler.cancelQueued(offScreen),
            ...videoProbeScheduler.cancelQueued(offScreen)
          ];
          for (const url of cancelled) {
            resetCancelledDimensionStatus(url);
          }
        }
        dimensionProbeScheduler.pump();
        videoProbeScheduler.pump();
      }, { root: list, rootMargin: "0px", threshold: 0.01 });
      dimensionObserver = nextDimensionObserver;
    }
    const previousRows = renderedRowCache;
    renderedRowCache = new Map();
    const visible = filteredImages();
    state.galleryPage = Math.max(0, Math.min(state.galleryPage, Math.ceil(visible.length / MAX_RENDERED_ROWS) - 1));
    const first = state.galleryPage * MAX_RENDERED_ROWS;
    elements["gallery-pagination"].hidden = visible.length <= MAX_RENDERED_ROWS;
    elements["pagination-label"].textContent = t("{first}–{last} of {total}", {
      first: first + 1,
      last: Math.min(first + MAX_RENDERED_ROWS, visible.length),
      total: visible.length.toLocaleString()
    });
    elements["previous-page-button"].disabled = state.galleryPage === 0;
    elements["next-page-button"].disabled = first + MAX_RENDERED_ROWS >= visible.length;
    if (!visible.length) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      const title = document.createElement("strong");
      const scanning = state.busy && !state.images.length && !state.showSelected && !state.showIgnored;
      title.textContent = state.showSelected ? t("No files selected") : state.showIgnored ? t("Nothing ignored here") : state.images.length ? t("No matching media") : scanning ? t("Looking for media…") : t("No media found yet");
      const detail = document.createElement("p");
      const ignoredCount = state.images.filter(isImageIgnored).length;
      // Media was found, but Photos only keeps all of it out of this view.
      const hiddenByPhotosOnly = !state.showSelected && !state.showIgnored ? photosOnlyHiddenCount : 0;
      // Videos played as a stream are listed as cards above this view.
      renderStreamStrip();
      const streamCount = !elements["stream-strip"].hidden ? streamCardCount() : 0;
      if (streamCount && !hiddenByPhotosOnly && !state.showSelected && !state.showIgnored) {
        title.textContent = scanning ? t("Looking for more media…") : state.images.length ? t("No other matching media") : t("No other media found yet");
        detail.textContent = streamCount === 1
          ? t("The video above is played as a stream: download it from its card.")
          : t("The videos above are played as a stream: download them from their cards.");
      } else if (hiddenByPhotosOnly) {
        title.textContent = tn(hiddenByPhotosOnly, "{count} image is hidden", "{count} images are hidden",
          { count: hiddenByPhotosOnly.toLocaleString() });
        detail.textContent = hiddenByPhotosOnly === 1
          ? t("It looks like an icon, a logo, or another small graphic. Show it to choose what to download.")
          : t("They look like icons, logos, or other small graphics. Show them to choose what to download.");
      } else if (state.showSelected) {
        detail.textContent = t("Go back to your collection to select files.");
      } else if (state.showIgnored) {
        detail.textContent = ignoredCount
          ? t("No ignored media match this filter.")
          : state.ignoredKeys.size
            ? tn(state.ignoredKeys.size,
              "No ignored media are present on this page. Use Restore all to clear the {count} stored site rule.",
              "No ignored media are present on this page. Use Restore all to clear the {count} stored site rules.",
              { count: state.ignoredKeys.size.toLocaleString() })
            : t("No ignored media are present on this page.");
      } else if (state.images.length && ignoredCount === state.images.length) {
        detail.textContent = t("All {count} media items on this page are ignored. Open Filters, then Ignored to restore them.",
          { count: ignoredCount.toLocaleString() });
      } else if (scanning) {
        detail.textContent = t("Media appears here as soon as it is found.");
      } else {
        detail.textContent = state.images.length
          ? t("Try a different search or clear your filters to see more of your collection.")
          : t("Scroll or expand the source page to load more images and videos; this collection updates automatically.");
      }
      empty.append(title, detail);
      if (hiddenByPhotosOnly) {
        const show = document.createElement("button");
        show.type = "button";
        show.className = "secondary-button";
        show.textContent = tn(hiddenByPhotosOnly, "Show {count} hidden image", "Show {count} hidden images",
          { count: hiddenByPhotosOnly.toLocaleString() });
        show.addEventListener("click", showPhotosOnlyHidden);
        empty.appendChild(show);
      }
      if (hasOtherCollectionFilter(Boolean(hiddenByPhotosOnly)) && !state.showSelected) {
        const reset = document.createElement("button");
        reset.type = "button";
        reset.className = "secondary-button";
        reset.textContent = t("Clear filters");
        reset.addEventListener("click", resetMediaFilters);
        empty.appendChild(reset);
      }
      elements["image-list"].replaceChildren(empty);
      updateSummary(visible);
      if (focusedKey) focusCollectionControl();
      return;
    }

    const rowFor = (image) => {
      const key = imageRowCacheKey(image);
      const cached = previousRows.get(key);
      let row;
      if (cached && cached.anydownloadSignature === imageRowSignature(image)) {
        previousRows.delete(key);
        row = bindImageRow(cached, image);
      } else {
        row = makeImageRow(image);
      }
      if (!renderedRowCache.has(key)) renderedRowCache.set(key, row);
      return row;
    };
    reconcileListChildren(elements["image-list"], buildMediaNodes(visible.slice(first, first + MAX_RENDERED_ROWS), rowFor));

    updateSummary(visible);
    if (focusedKey) {
      const target = Array.from(elements["image-list"].querySelectorAll("[data-focus-key]"))
        .find((node) => node.dataset.focusKey === focusedKey && !node.disabled);
      focusCollectionControl(target);
    }
  }

  // When the first of these Bunkr links stops working (the `ex` value the
  // signing service added), or 0 when one of them carries none.
  function bunkrLinksValidUntil(images) {
    let earliest = Infinity;
    for (const image of images) {
      let expires = NaN;
      try {
        expires = Number(new URL(image.url).searchParams.get("ex")) * 1000;
      } catch (_error) {
        expires = NaN;
      }
      if (!Number.isFinite(expires) || expires <= 0) {
        return 0;
      }
      earliest = Math.min(earliest, expires);
    }
    return Number.isFinite(earliest) ? earliest : 0;
  }

  // The page kinds scanPage hands to their own collector.
  function siteCollectorName(url) {
    const value = String(url || "");
    try {
      if (Instagram && typeof Instagram.isInstagramUrl === "function" && Instagram.isInstagramUrl(value)) {
        return "Instagram";
      }
      if (FapFolder && typeof FapFolder.isSupportedUrl === "function" && FapFolder.isSupportedUrl(value)) {
        return "FapFolder";
      }
      if (Bunkr && typeof Bunkr.isSupportedUrl === "function" && Bunkr.isSupportedUrl(value)) {
        return "Bunkr";
      }
      if (Picazor && typeof Picazor.isSupportedUrl === "function" && Picazor.isSupportedUrl(value)) {
        return "Picazor";
      }
      if (YouTube && typeof YouTube.isYouTubeUrl === "function" && YouTube.isYouTubeUrl(value) &&
        YOUTUBE_VIDEO_URL.test(value)) {
        return "YouTube";
      }
    } catch (_error) {
      return "";
    }
    return /^https:\/\/web\.telegram\.org\//i.test(value) ? "Telegram" : "";
  }

  // Why Load entire page cannot start right now, or "" when it can. Only one
  // long scan runs at a time: on a page with its own collector every scan
  // step would start that collector's long run inside this one.
  function loadEntirePageBlocker() {
    if (editTrackerId || createTrackerMode) {
      return t("Not available while setting up a tracker.");
    }
    if (galleryCollection) {
      return t("The entire page is already being loaded. Use Stop scanning to end it.");
    }
    if (!state.siteKey || !galleryContext || !Number.isInteger(state.sourceTabId)) {
      return t("Open AnyDownload on a normal web page to load all of it.");
    }
    const collector = siteCollectorName(state.pageUrl);
    if (collector) {
      return t("Not available on this page: AnyDownload collects it with its own {collector} collector.", { collector });
    }
    if (state.busy || (progressiveScan && !progressiveScan.closed)) {
      return t("Wait for the current scan to finish.");
    }
    return "";
  }

  function updateGalleryControls() {
    if (editTrackerId) {
      elements["gallery-status"].textContent = state.pageUrl;
      return;
    }
    const collecting = Boolean(galleryCollection);
    const run = progressiveScan && !progressiveScan.closed ? progressiveScan : null;
    const loadBlocker = loadEntirePageBlocker();
    elements["load-entire-page-button"].disabled = Boolean(loadBlocker);
    setTitle(elements["load-entire-page-button"], loadBlocker || LOAD_ENTIRE_PAGE_TITLE);
    elements["refresh-media-button"].hidden = collecting;
    elements["refresh-media-button"].disabled = state.busy || !galleryContext || !Number.isInteger(state.sourceTabId);
    elements["stop-gallery-button"].hidden = !collecting && !run;
    elements["stop-gallery-button"].disabled = Boolean(run && run.stopRequested);
    elements["clear-gallery-button"].disabled = collecting || state.busy || !state.images.length;
    elements["gallery-undo"].hidden = !clearedGallery || clearedGallery.context !== galleryContext || clearedGallery.epoch !== galleryContext.epoch;
    elements["undo-clear-button"].disabled = collecting || state.busy;
    if (run) {
      const status = run.stopRequested
        ? t("Stopping; media found so far will be kept…")
        : run.found
          ? tn(run.found, "Still collecting · {count} item found so far", "Still collecting · {count} items found so far",
            { count: run.found.toLocaleString() })
          : t("Collecting media…");
      setText(elements["gallery-status"], status);
      setTitle(elements["gallery-status"], status);
    } else if (!collecting) {
      const host = state.siteKey ? hostLabel(state.siteKey) : "";
      elements["gallery-status"].textContent = state.siteKey
        ? state.incognito ? t("{host}, private window", { host }) : host
        : t("Galleries are saved separately for each website.");
      const collected = { count: state.images.length.toLocaleString(), host };
      elements["gallery-status"].title = state.siteKey
        ? state.incognito
          ? t("{count} collected from {host}, kept for this private session only", collected)
          : t("{count} collected from {host}, saved on this device", collected)
        : elements["gallery-status"].textContent;
    }
  }

  function savedRecord(image) {
    return Gallery.normalizeRecord({
      ...image,
      pageUrl: image.pageUrl || state.pageUrl,
      pageTitle: image.pageTitle || state.pageTitle,
      selected: state.selected.has(image.url)
    }, state.siteKey);
  }

  // Everything savedRecord reads that can change on a media object after it
  // was made: measurements, merged details and the selection.
  const SAVED_RECORD_FIELDS = [
    "url", "identityKey", "previewUrl", "pageUrl", "pageTitle", "mediaType", "filename", "alt", "mimeType",
    "sourceProvider", "videoId", "qualityLabel", "width", "height", "duration", "itag", "hasAudio",
    "originalMediaType", "kinds", "instagramCollections"
  ];

  // savedRecord's result as { key, json }, or null, reused while none of the
  // fields it depends on changed.
  function savedRecordEntry(image) {
    const selected = state.selected.has(image.url);
    const cached = savedRecordCache.get(image);
    if (cached && cached.selected === selected && cached.siteKey === state.siteKey &&
      cached.pageUrl === state.pageUrl && cached.pageTitle === state.pageTitle &&
      SAVED_RECORD_FIELDS.every((field, index) => cached.values[index] === image[field]) &&
      cached.kindsLength === (Array.isArray(image.kinds) ? image.kinds.length : -1) &&
      cached.collectionsLength === (Array.isArray(image.instagramCollections) ? image.instagramCollections.length : -1)) {
      return cached.entry;
    }
    const record = savedRecord(image);
    const entry = record ? { key: Gallery.recordKey(record), json: JSON.stringify(record), record } : null;
    savedRecordCache.set(image, {
      selected,
      siteKey: state.siteKey,
      pageUrl: state.pageUrl,
      pageTitle: state.pageTitle,
      values: SAVED_RECORD_FIELDS.map((field) => image[field]),
      kindsLength: Array.isArray(image.kinds) ? image.kinds.length : -1,
      collectionsLength: Array.isArray(image.instagramCollections) ? image.instagramCollections.length : -1,
      entry
    });
    return entry;
  }

  function scheduleGallerySave() {
    if (state.busy || !galleryContext || galleryContext.siteKey !== state.siteKey) {
      return;
    }
    if (gallerySaveTimer !== null) {
      clearTimeout(gallerySaveTimer);
    }
    gallerySaveTimer = setTimeout(saveCurrentGallery, 200);
  }

  // Unlike an edit, a probed length waits for others: a pending save already
  // carries it, and probes finishing one by one share a later save.
  function scheduleVideoMetadataSave() {
    if (gallerySaveTimer !== null || state.busy || !galleryContext || galleryContext.siteKey !== state.siteKey) {
      return;
    }
    gallerySaveTimer = setTimeout(saveCurrentGallery, VIDEO_METADATA_SAVE_DELAY_MS);
  }

  function saveCurrentGallery() {
    if (gallerySaveTimer !== null) {
      clearTimeout(gallerySaveTimer);
      gallerySaveTimer = null;
    }
    const context = galleryContext;
    if (!context || context.siteKey !== state.siteKey || context.incognito !== state.incognito) {
      return galleryWritePromise;
    }
    const records = [];
    const changed = new Map();
    const shown = new Set();
    for (const image of state.images) {
      const entry = savedRecordEntry(image);
      if (!entry) {
        continue;
      }
      shown.add(entry.key);
      if (context.sent.get(entry.key) !== entry.json) {
        records.push(entry.record);
        changed.set(entry.key, { before: context.sent.get(entry.key), after: entry.json });
        context.sent.set(entry.key, entry.json);
      }
    }
    // Smaller size variants this view replaced are removed from storage.
    const remove = Array.from(context.collapsed).filter((key) => context.sent.has(key) && !shown.has(key));
    if (!records.length && !remove.length) {
      return galleryWritePromise;
    }
    for (const key of remove) {
      changed.set(key, { before: context.sent.get(key), after: undefined });
      context.sent.delete(key);
    }
    context.pending += 1;
    // Send only changed records so another tab's discoveries and selection edits survive.
    galleryWritePromise = browser.runtime.sendMessage({
      type: "SITE_GALLERY", action: "save", siteKey: context.siteKey,
      incognito: context.incognito, epoch: context.epoch, profileKey: context.profileKey, records, remove,
      summary: true
    }).then((result) => {
      if (!result || !result.ok) {
        throw new Error(result && result.error || t("Firefox could not save the gallery."));
      }
      if (galleryContext === context && result.stale) {
        applySavedGallery(result.gallery);
        return;
      }
      if (galleryContext === context) {
        // The storage change this write causes needs no comparison.
        context.written = { epoch: result.epoch, updatedAt: result.updatedAt, count: result.count };
      }
      if (galleryContext === context && result.trimmed) {
        stopGalleryCollection();
        setNotice(t("This site's saved gallery reached its item or storage limit. Clear the saved gallery to make room."), "error");
      }
    }).catch((error) => {
      for (const [key, value] of changed) {
        if (context.sent.get(key) === value.after) {
          if (value.before === undefined) {
            context.sent.delete(key);
          } else {
            context.sent.set(key, value.before);
          }
        }
      }
      if (galleryContext === context) {
        setNotice(t("Gallery changes are still visible but could not be saved. ({error})", { error: errorText(error) }), "error");
      }
    }).finally(() => { context.pending -= 1; });
    return galleryWritePromise;
  }

  function applySavedGallery(gallery) {
    const context = galleryContext;
    if (!context || gallery.siteKey !== context.siteKey) {
      return;
    }
    let changed = false;
    if (gallery.epoch !== context.epoch) {
      stopGalleryCollection();
      stopLiveCapture();
      sourcePageGeneration += 1;
      state.images = [];
      state.selected.clear();
      context.sent.clear();
      context.collapsed.clear();
      context.epoch = gallery.epoch;
      changed = true;
    }
    const current = new Map(state.images.map((image) => [Gallery.recordKey(image), image]));
    for (const record of gallery.records) {
      const key = Gallery.recordKey(record);
      const existing = current.get(key);
      if (!existing && context.collapsed.has(key)) {
        // A smaller variant this view dropped; storage still holds it.
        context.sent.set(key, JSON.stringify(record));
        continue;
      }
      const local = existing && savedRecordEntry(existing);
      const localJson = local ? local.json : "";
      const recordJson = JSON.stringify(record);
      // The echo of this page's own save matches what it holds; keeping that
      // media object keeps its download status and caches.
      if ((!local || localJson === context.sent.get(key)) && localJson !== recordJson) {
        changed = true;
        const next = { ...record };
        if (existing && Gallery.youtubeUrl(existing) && existing.url !== Gallery.youtubeUrl(existing)) {
          next.url = existing.url;
        }
        if (existing) {
          state.selected.delete(existing.url);
        }
        current.set(key, next);
        if (record.selected && !isImageIgnored(next)) {
          state.selected.add(next.url);
        }
      }
      context.sent.set(key, recordJson);
    }
    if (!changed) {
      return;
    }
    const collapsed = collapseVariantRecords(accumulateLiveImages([], Array.from(current.values()), {
      maxImages: MAX_DISCOVERED_IMAGES
    }).images);
    state.images = collapsed.images;
    for (const { dropped } of collapsed.replaced) {
      state.selected.delete(dropped.url);
    }
    markFilenamePreviewsDirty();
    renderImages();
    refreshDownloadStatuses({ all: true }).catch(() => undefined);
  }

  async function restoreSiteGallery(tab, settings, generation) {
    const siteKey = Core.siteKeyForUrl(tab.url);
    if (!siteKey) {
      return;
    }
    const profileKey = Gallery.profileKeyForUrl(tab.url);
    let sameContext = galleryContext && galleryContext.siteKey === siteKey &&
      galleryContext.incognito === Boolean(tab.incognito);
    const samePageScope = sameContext && state.pageScopeKey === pageScopeKeyForUrl(tab.url);
    const otherProfile = sameContext && Boolean(profileKey && galleryContext.profileKey) &&
      profileKey !== galleryContext.profileKey;
    if (sameContext && settings.live && !otherProfile) {
      return;
    }
    if (!sameContext || otherProfile) resetCollectionView();
    await saveCurrentGallery();
    const incognito = Boolean(tab.incognito);
    const result = await browser.runtime.sendMessage({
      type: "SITE_GALLERY", action: "get", siteKey, incognito
    });
    if (!scanSourceStillCurrent(settings, generation)) {
      return;
    }
    if (!result || !result.ok) {
      throw new Error(result && result.error || t("Firefox could not restore this website's gallery."));
    }
    let gallery = Gallery.normalizedSite(result.gallery, siteKey);
    let profileCleared = false;
    if (Gallery.profileChanged(gallery, profileKey)) {
      // Another profile's media must not carry over into this one. Detach the
      // view first so the clear's own storage echo cannot restart this scan.
      galleryContext = null;
      sameContext = false;
      clearedGallery = null;
      const cleared = await browser.runtime.sendMessage({
        type: "SITE_GALLERY", action: "clear", siteKey, incognito, profileKey
      });
      if (!scanSourceStillCurrent(settings, generation)) {
        return;
      }
      if (!cleared || !cleared.ok) {
        throw new Error(cleared && cleared.error || t("Firefox could not clear the previous profile's media."));
      }
      gallery = Gallery.normalizedSite(cleared.gallery, siteKey);
      profileCleared = true;
    }
    galleryContext = {
      siteKey, incognito, epoch: gallery.epoch, pending: 0,
      profileKey: profileKey || Gallery.galleryProfileKey(gallery),
      sent: new Map(gallery.records.map((record) => [Gallery.recordKey(record), JSON.stringify(record)])),
      // Keys of saved records dropped as smaller size variants.
      collapsed: new Set()
    };
    // Galleries saved before variants were collapsed still hold every size.
    const restored = collapseVariantRecords(gallery.records).images;
    state.siteKey = siteKey;
    state.pageUrl = tab.url;
    refreshStoryPrivacyButton();
    state.pageTitle = tab.title || hostFromUrl(tab.url);
    state.pageScopeKey = pageScopeKeyForUrl(tab.url);
    state.images = restored;
    state.selected = new TrackedSelectionSet(restored.filter((record) => record.selected).map((record) => record.url));
    state.ignoredKeys = sameContext ? state.ignoredKeys : new Set();
    if (!sameContext) ignoredKeysLoadedFor = "";
    state.explicitRedownloads.clear();
    state.showIgnored = false;
    if (!samePageScope) state.instagramCollectionFilter = "all";
    state.instagramCollectionMode = state.images.some((image) => image.instagramCollections.length);
    elements["page-label"].textContent = displayPageTitle(state.pageTitle, state.pageUrl);
    if (profileCleared) {
      setNotice(t("Opened another profile. The previous profile's media were cleared; downloaded files and history are kept."));
    }
    markFilenamePreviewsDirty();
    renderImages();
  }

  async function clearSiteGallery(options) {
    const context = galleryContext;
    if (!context || state.busy || galleryCollection) {
      return;
    }
    stopLiveCapture();
    const records = state.images.map(savedRecord).filter(Boolean);
    const explicitRedownloads = new Set(state.explicitRedownloads);
    state.busy = true;
    updateSummary();
    await saveCurrentGallery();
    try {
      const result = await browser.runtime.sendMessage({
        type: "SITE_GALLERY", action: "clear", siteKey: context.siteKey, incognito: context.incognito,
        profileKey: context.profileKey
      });
      if (!result || !result.ok) {
        throw new Error(result && result.error || t("Firefox could not clear this gallery."));
      }
      if (galleryContext === context) {
        applySavedGallery(result.gallery);
        clearedGallery = { context, epoch: result.gallery.epoch, records, explicitRedownloads };
        closeMediaFilters();
        setNotice(t("Saved media for {host} cleared. Downloaded files and history are kept.", { host: hostLabel(context.siteKey) }));
        return true;
      }
    } catch (error) {
      setNotice(error.message || String(error), "error");
    } finally {
      state.busy = false;
      renderImages();
      if (!(options && options.refresh) && clearedGallery && clearedGallery.context === galleryContext) {
        elements["undo-clear-button"].focus({ preventScroll: true });
      }
    }
  }

  async function refreshMedia() {
    if (state.busy || galleryCollection || !galleryContext || !Number.isInteger(state.sourceTabId)) return;
    const context = galleryContext;
    const sourceTabId = state.sourceTabId;
    const pageUrl = state.pageUrl;
    const cleared = await clearSiteGallery({ refresh: true });
    if (!cleared || galleryContext !== context || state.sourceTabId !== sourceTabId || state.pageUrl !== pageUrl) return;

    state.explicitRedownloads.clear();
    resetCollectionView();
    const generation = sourcePageGeneration;
    const scanned = await scanPage({ pinnedSource: true });
    if (scanned && generation === sourcePageGeneration) {
      if (!state.scanWarnings.length) {
        setNotice(tn(state.images.length,
          "Media refreshed. Found {count} item on the current page.",
          "Media refreshed. Found {count} items on the current page.",
          { count: state.images.length.toLocaleString() }), "success");
      }
      await startLiveCapture({ skipInitialScan: true, quiet: true });
    }
  }

  async function undoClearSiteGallery() {
    const undo = clearedGallery;
    if (!undo || state.busy || galleryCollection || undo.context !== galleryContext || undo.epoch !== galleryContext.epoch) return;
    state.busy = true;
    updateSummary();
    try {
      const result = await browser.runtime.sendMessage({ type: "SITE_GALLERY", action: "save",
        siteKey: undo.context.siteKey, incognito: undo.context.incognito, epoch: undo.epoch,
        profileKey: undo.context.profileKey, records: undo.records });
      if (!result || !result.ok) throw new Error(result && result.error || t("Firefox could not restore this collection."));
      if (galleryContext !== undo.context) return;
      if (result.stale) {
        clearedGallery = null;
        applySavedGallery(result.gallery);
        throw new Error(t("This collection was cleared again in another window. The older collection was not restored."));
      }
      state.explicitRedownloads = new Set(undo.explicitRedownloads);
      applySavedGallery(result.gallery);
      clearedGallery = null;
      setNotice(t("Website collection and selections restored."), "success");
    } catch (error) {
      setNotice(error.message || String(error), "error");
    } finally {
      state.busy = false;
      renderImages();
      elements["selected-label"].focus({ preventScroll: true });
    }
  }

  function handleGalleryStorageChanges(changes, areaName) {
    // Every website has its own record, so saves for other sites end here.
    const change = galleryContext && areaName === (state.incognito ? "session" : "local")
      ? changes[Gallery.storageKeyForSite(state.siteKey)]
      : null;
    if (!change) {
      return;
    }
    // A removed record (evicted to make room for other sites) reads as an
    // empty gallery, like a site that was dropped from the old shared record.
    const stored = change.newValue;
    const written = galleryContext.written;
    if (written && stored && stored.siteKey === state.siteKey && stored.epoch === written.epoch &&
      stored.updatedAt === written.updatedAt && Array.isArray(stored.records) && stored.records.length === written.count) {
      // This page's own save: it already shows what was written.
      galleryContext.written = null;
      return;
    }
    const gallery = stored && stored.siteKey === state.siteKey
      ? Gallery.normalizedSite(stored, state.siteKey)
      : Gallery.storedSite(null, state.siteKey);
    if (gallery && ((!state.busy && !galleryContext.pending) || gallery.epoch !== galleryContext.epoch)) {
      applySavedGallery(gallery);
    }
  }

  function stopGalleryCollection() {
    if (progressiveScan) {
      stopProgressiveScan();
      return;
    }
    if (galleryCollection) {
      galleryCollection.stopped = true;
      galleryCollection.wake?.();
      elements["gallery-status"].textContent = t("Stopping scan; media already found will be kept…");
    }
  }

  // The name of a collector's progress slot. The Instagram collector runs in
  // the page's own world, where the page could look for a name with a fixed
  // part: this one is random from its first letter on.
  function createProgressKey() {
    const random = crypto.getRandomValues(new Uint32Array(5));
    const letter = String.fromCharCode(97 + random[0] % 26);
    return letter + Array.from(random, (value) => value.toString(36).padStart(7, "0")).join("");
  }

  function progressScriptDetails(run, func, args) {
    const details = { target: { tabId: run.tabId }, func, args };
    if (run.world) {
      details.world = run.world;
    }
    return details;
  }

  // Runs a collector that publishes what it finds in a progress slot, reads
  // that slot while the run works, and hands each new snapshot to onSnapshot.
  // Resolves with the collector's own executeScript result.
  async function runProgressiveCollector(tabId, collector, onSnapshot, isCurrent) {
    const run = {
      key: createProgressKey(),
      tabId,
      world: collector.world || "",
      records: new Map(),
      order: [],
      found: 0,
      stopRequested: false,
      stopDelivered: false,
      closed: false,
      timer: null,
      polling: null,
      onSnapshot,
      isCurrent
    };
    progressiveScan = run;
    updateGalleryControls();
    scheduleProgressPoll(run);
    try {
      return await browser.scripting.executeScript(progressScriptDetails(run, collector.func,
        [Object.assign({}, collector.options, { progressKey: run.key })]));
    } finally {
      run.closed = true;
      if (run.timer !== null) {
        clearTimeout(run.timer);
        run.timer = null;
      }
      if (progressiveScan === run) {
        progressiveScan = null;
      }
      updateGalleryControls();
    }
  }

  function scheduleProgressPoll(run) {
    if (run.closed || run.timer !== null) {
      return;
    }
    run.timer = setTimeout(() => {
      run.timer = null;
      pollProgressiveCollector(run).then(() => scheduleProgressPoll(run));
    }, PROGRESS_POLL_INTERVAL_MS);
  }

  function pollProgressiveCollector(run) {
    if (run.closed) {
      return Promise.resolve();
    }
    if (run.polling) {
      return run.polling;
    }
    // Nobody sees a run for a page the popup left, so it stops early.
    if (!run.stopRequested && !run.isCurrent()) {
      run.stopRequested = true;
    }
    const sendingStop = run.stopRequested;
    run.polling = browser.scripting.executeScript(progressScriptDetails(run, readCollectorProgress, [{
      key: run.key, stop: sendingStop, maxRecords: PROGRESS_MAX_RECORDS
    }])).then((results) => {
      const progress = results && results[0] && results[0].result;
      if (!progress || progress.active !== true) {
        return;
      }
      if (sendingStop) {
        run.stopDelivered = true;
      }
      if (run.closed) {
        return;
      }
      let changed = false;
      for (const entry of Array.isArray(progress.changed) ? progress.changed : []) {
        if (!Array.isArray(entry) || typeof entry[0] !== "string" || !entry[1] || typeof entry[1] !== "object") {
          continue;
        }
        if (!run.records.has(entry[0]) && run.records.size >= MAX_DISCOVERED_IMAGES) {
          continue;
        }
        run.records.set(entry[0], entry[1]);
        changed = true;
      }
      for (const key of Array.isArray(progress.removed) ? progress.removed : []) {
        changed = run.records.delete(key) || changed;
      }
      if (Array.isArray(progress.order)) {
        run.order = progress.order.filter((key) => typeof key === "string").slice(0, MAX_DISCOVERED_IMAGES);
        changed = true;
      }
      if (!changed) {
        return;
      }
      const images = [];
      for (const key of run.order) {
        const record = run.records.get(key);
        if (record) {
          images.push(record);
        }
      }
      run.found = images.length;
      try {
        run.onSnapshot(images);
      } catch (error) {
        console.error("AnyDownload could not show the media found so far.", error);
      }
      updateGalleryControls();
    }, () => {
      // The tab navigated or the run just ended; the collector's own result follows.
    }).finally(() => {
      run.polling = null;
    });
    return run.polling;
  }

  function stopProgressiveScan() {
    const run = progressiveScan;
    if (!run || run.closed || run.stopRequested) {
      return;
    }
    run.stopRequested = true;
    updateGalleryControls();
    // Deliver the stop now instead of at the next scheduled read.
    (run.polling || Promise.resolve()).then(() => {
      if (run.closed || run.stopDelivered) {
        return;
      }
      if (run.timer !== null) {
        clearTimeout(run.timer);
        run.timer = null;
      }
      pollProgressiveCollector(run).then(() => scheduleProgressPoll(run));
    });
  }

  // Carries sizes and names a page reported earlier onto a fresh scan of the
  // same site, for records the new scan describes less completely.
  function inheritPreviousMetadata(images, previousByIdentity) {
    for (const image of images) {
      const previous = previousByIdentity.get(mediaIdentityKey(image));
      if (!previous || image.originalMediaType === 1) {
        continue;
      }
      image.width = image.width || previous.width || 0;
      image.height = image.height || previous.height || 0;
      image.duration = image.duration || previous.duration || 0;
      image.mimeType = image.mimeType || previous.mimeType || "";
      image.filename = image.filename || previous.filename || "";
      image.sourceProvider = image.sourceProvider || previous.sourceProvider || "";
      image.videoId = image.videoId || previous.videoId || "";
      image.qualityLabel = image.qualityLabel || previous.qualityLabel || "";
      if (image.hasAudio === null || image.hasAudio === undefined) {
        image.hasAudio = previous.hasAudio;
      }
      image.itag = image.itag || previous.itag || 0;
      image.previewUrl = image.previewUrl || previous.previewUrl || "";
      // The status lookup after the scan asks only about media whose answer
      // can still change (see refreshDownloadStatuses).
      if (image.downloadStatus === undefined && previous.downloadStatus !== undefined) {
        image.downloadStatus = previous.downloadStatus;
        image.downloadFingerprint = previous.downloadFingerprint;
        image.downloadedAt = previous.downloadedAt;
        image.downloadedFilename = previous.downloadedFilename;
      }
      if ((!image.width || !image.height) && previous.dimensionStatus) {
        image.dimensionStatus = previous.dimensionStatus;
      } else if (image.width && image.height) {
        image.dimensionStatus = "known";
      }
    }
  }

  // Keeps the download badges a running scan already looked up, until the
  // finished scan's own lookup replaces them.
  function carryDownloadStatuses(images, shownImages) {
    const shownByIdentity = new Map(shownImages.map((image) => [mediaIdentityKey(image), image]));
    for (const image of images) {
      const shown = shownByIdentity.get(mediaIdentityKey(image));
      if (!shown || image.downloadStatus !== undefined || shown.downloadStatus === undefined) {
        continue;
      }
      image.downloadStatus = shown.downloadStatus;
      image.downloadFingerprint = shown.downloadFingerprint;
      image.downloadedAt = shown.downloadedAt;
      image.downloadedFilename = shown.downloadedFilename;
    }
  }

  // Shows what a still-running collector has found, merged as a finished scan
  // would be, with selection usable. The finished scan's result replaces it.
  function applyProgressiveSnapshot(scan, records) {
    if (!state.busy || !scanSourceStillCurrent(scan.settings, scan.generation)) {
      return;
    }
    const merged = mergeScanResults([{
      frameId: 0,
      result: {
        pageUrl: scan.tab.url,
        pageTitle: String(scan.tab.title || ""),
        embeddedFrameCount: 0,
        images: records,
        warnings: []
      }
    }]);
    if (!merged.page) {
      return;
    }
    const siteKey = Core.siteKeyForUrl(merged.page.pageUrl);
    const sameSite = Boolean(siteKey) && siteKey === scan.previousSiteKey;
    if (sameSite) {
      inheritPreviousMetadata(merged.images, scan.previousByIdentity);
    }
    const shownImages = state.images;
    const base = scan.shown ? shownImages : sameSite ? scan.previousImages : [];
    const accumulated = accumulateLiveImages(base, merged.images, {
      maxImages: MAX_DISCOVERED_IMAGES,
      maxPayloadLength: Core.MAX_BATCH_TOTAL_URL_LENGTH
    });
    state.liveScanning = true;
    state.images = accumulated.images;
    markFilenamePreviewsDirty();
    state.selected = reconcileGallerySelection(shownImages, scan.shown || sameSite);
    scan.shown = true;
    renderImages();
    if (!sameSite) {
      // Download status and the saved gallery belong to the site the scan
      // finishes on; the finished scan handles both.
      return;
    }
    const now = Date.now();
    if (!scan.statusRefresh && now - scan.statusRefreshedAt >= PROGRESS_STATUS_REFRESH_MS &&
      state.images.some((image) => image.downloadStatus === undefined)) {
      scan.statusRefreshedAt = now;
      scan.statusRefresh = refreshDownloadStatuses().catch(() => false).finally(() => {
        scan.statusRefresh = null;
      });
    }
    if (now - scan.savedAt >= PROGRESS_SAVE_INTERVAL_MS) {
      scan.savedAt = now;
      saveCurrentGallery();
    }
  }

  // "Load entire page": scrolls the source page, clicks its Load more
  // buttons and follows Next links, within the limits in shared/gallery.js.
  async function collectGallery() {
    if (loadEntirePageBlocker()) {
      return;
    }
    if (!responsiveSurface) {
      await saveCurrentGallery();
      const result = await browser.runtime.sendMessage({
        type: "OPEN_MANAGER_TAB", sourceTabId: state.sourceTabId, collectGallery: true
      });
      if (!result || !result.ok) {
        setNotice(result && result.error || t("Firefox could not open the media tab."), "error");
      }
      return;
    }
    const run = {
      stopped: false, tabId: state.sourceTabId, url: state.pageUrl,
      generation: sourcePageGeneration, startedAt: Date.now(), pages: 1
    };
    galleryCollection = run;
    stopLiveCapture();
    updateGalleryControls();
    setText(elements["gallery-status"], t("Loading the entire page on {host}…", { host: hostLabel(run.url) }));
    const current = () => !run.stopped && galleryCollection === run &&
      run.generation === sourcePageGeneration && run.tabId === state.sourceTabId;
    const fapelloProfile = Gallery.fapelloProfileUrl(run.url);
    const maxItems = MAX_DISCOVERED_IMAGES;
    const limitReached = () => state.images.length >= maxItems ||
      mediaUrlLength(state.images) >= Core.MAX_BATCH_TOTAL_URL_LENGTH ||
      Date.now() - run.startedAt >= Gallery.MAX_DURATION_MS;
    // Each fetched page adds to a collection that grows to thousands of
    // items, so the grid and the saved gallery follow at a steady pace
    // instead of after every page.
    let renderedAt = 0;
    let savedAt = Date.now();
    let renderPending = false;
    // Shown in the closing notice; an error from the page is translated there.
    let reason = t("No more media or Next pages were exposed.");
    let nextLinks = [];
    try {
      let stable = 0;
      let lastPosition = "";
      let exhaustedSteps = true;
      let moreClicks = 0;
      for (let step = 0; current() && step < Gallery.MAX_STEPS; step += 1) {
        if (limitReached()) {
          reason = t("The collection reached its item, URL, or time limit.");
          break;
        }
        const before = state.images.length;
        const scanned = await scanPage({ preserveSelection: true, quiet: true, pinnedSource: true, live: true });
        if (!current()) {
          break;
        }
        if (!scanned) {
          throw new Error(t("The source page could not be scanned. Collected media has been kept."));
        }
        const results = await browser.scripting.executeScript({
          target: { tabId: run.tabId }, func: Gallery.scrollPage,
          args: [run.url, moreClicks < 20 && step % 4 === 0, step === 0]
        });
        if (!current()) {
          break;
        }
        const position = results && results[0] && results[0].result;
        if (!position) {
          throw new Error(t("Firefox could not scroll the source page."));
        }
        nextLinks = position.nextLinks || [];
        const marker = `${position.top}:${position.height}:${state.images.length}`;
        moreClicks += Number(Boolean(position.clickedMore));
        stable = !position.clickedMore && position.bottom && marker === lastPosition && state.images.length === before ? stable + 1 : 0;
        lastPosition = marker;
        elements["gallery-status"].textContent = t("Scanning {host} · {count} media · scrolling page 1",
          { host: hostLabel(run.url), count: state.images.length.toLocaleString() });
        if (stable >= 4) {
          exhaustedSteps = false;
          break;
        }
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 1200);
          run.wake = () => { clearTimeout(timer); resolve(); };
        });
      }
      if (exhaustedSteps && current()) {
        reason = t("Scrolling stopped at the collection safety limit.");
      }
      const visited = new Set([Gallery.pageUrl(run.url)]);
      const sourceNextUrl = fapelloProfile ? Gallery.fapelloNextPageUrl(nextLinks, run.url) : nextLinks.filter((value) => typeof value === "string" && value.trim()).map((value) => {
        try { return Gallery.pageUrl(new URL(value, run.url).href); } catch (_error) { return ""; }
      }).find((url) => url && Core.siteKeyForUrl(url) === state.siteKey && !visited.has(url));
      let nextUrl = fapelloProfile && fapelloProfile !== Gallery.pageUrl(run.url) ? fapelloProfile : sourceNextUrl;
      const maxPages = fapelloProfile ? Gallery.MAX_FAPELLO_PAGES : Gallery.MAX_PAGES;
      let fetchedBytes = 0;
      while (current() && nextUrl && run.pages < maxPages && !limitReached()) {
        visited.add(nextUrl);
        elements["gallery-status"].textContent = t("Scanning page {page} · {count} media",
          { page: run.pages + 1, count: state.images.length.toLocaleString() });
        const results = await browser.scripting.executeScript({
          target: { tabId: run.tabId }, func: Gallery.fetchPage, args: [nextUrl, run.url]
        });
        if (!current()) {
          break;
        }
        const page = results && results[0] && results[0].result;
        if (!page || typeof page.html !== "string") {
          throw new Error(t("Firefox could not read the next gallery page."));
        }
        fetchedBytes += page.bytes;
        if (fetchedBytes > 16 * 1024 * 1024) {
          reason = t("Pagination reached the 16 MB total page limit.");
          break;
        }
        const parsed = new DOMParser().parseFromString(page.html, "text/html");
        const base = parsed.querySelector("base") || parsed.head.appendChild(parsed.createElement("base"));
        try { base.href = new URL(base.getAttribute("href") || nextUrl, nextUrl).href; } catch (_error) { base.href = nextUrl; }
        const scan = collectImagesFromPage({
          pageUrl: nextUrl, includeBackgrounds: elements["backgrounds-input"].checked,
          maxImages: MAX_DISCOVERED_IMAGES, maxElements: MAX_SCANNED_ELEMENTS
        }, parsed);
        const merged = mergeScanResults([{ frameId: 0, result: scan }]);
        const previous = state.images;
        const selectedBefore = state.selected;
        const accumulated = accumulateLiveImages(previous, merged.images, { maxImages: maxItems });
        const collapsed = collapseVariantRecords(accumulated.images);
        state.images = collapsed.images;
        state.selected = reconcileGallerySelection(previous, true);
        carryVariantSelection(collapsed.replaced, previous, selectedBefore);
        run.pages += 1;
        markFilenamePreviewsDirty();
        renderPending = true;
        if (Date.now() - renderedAt >= COLLECTION_RENDER_INTERVAL_MS) {
          renderImages();
          renderedAt = Date.now();
          renderPending = false;
        }
        if (Date.now() - savedAt >= COLLECTION_SAVE_INTERVAL_MS) {
          saveCurrentGallery();
          savedAt = Date.now();
        }
        if (accumulated.trimmed) {
          reason = t("The gallery reached its item or URL limit.");
          break;
        }
        if (!merged.images.length) {
          reason = t("The next page exposed no media in its HTML; collection stopped there.");
          break;
        }
        nextUrl = fapelloProfile ? Gallery.fapelloNextPageUrl(
          Array.from(parsed.querySelectorAll("a[href]")).slice(0, 1000).map((node) => node.getAttribute("href")),
          nextUrl, base.href
        ) : Tracker.extractNextPageUrl(parsed, nextUrl);
        if (fapelloProfile && nextUrl === Gallery.pageUrl(run.url)) nextUrl = sourceNextUrl;
        if (visited.has(nextUrl)) {
          reason = t("The Next link repeated an already collected page.");
          break;
        }
      }
      if (nextUrl && run.pages >= maxPages) {
        reason = t("Stopped at the {pages}-page limit.", { pages: maxPages });
      } else if (current() && nextUrl && limitReached()) {
        reason = t("The collection reached its item, URL, or time limit.");
      }
    } catch (error) {
      reason = error.message || String(error);
    } finally {
      if (renderPending) {
        renderImages();
      }
      if (galleryCollection === run) {
        galleryCollection = null;
        updateGalleryControls();
        if (run.generation === sourcePageGeneration && run.tabId === state.sourceTabId) {
          await saveCurrentGallery();
          setNotice(t("{reason} Kept {count} media {pages}. Review the selection, then download.", {
            reason: run.stopped ? t("Scan stopped.") : localize(reason),
            count: state.images.length.toLocaleString(),
            pages: tn(run.pages, "from {count} page", "from {count} pages")
          }));
          await refreshDownloadStatuses().catch(() => undefined);
          await startLiveCapture({ skipInitialScan: true, quiet: true });
        }
      }
    }
  }

  function instagramNetworkScopeKey(tab) {
    const routeKey = Instagram && typeof Instagram.routeKeyForUrl === "function"
      ? Instagram.routeKeyForUrl(tab.url)
      : "";
    return `${tab.incognito ? "private" : "normal"}:${routeKey || String(tab.url || "")}`;
  }

  function claimInstagramNetwork(tab, automatic, now) {
    const key = instagramNetworkScopeKey(tab);
    const collectedAt = instagramNetworkScopes.get(key) || 0;
    if (automatic && (now < instagramRateLimitedUntil ||
      collectedAt && now - collectedAt < INSTAGRAM_AUTOMATIC_NETWORK_MS)) {
      return "";
    }
    instagramNetworkScopes.delete(key);
    instagramNetworkScopes.set(key, now);
    while (instagramNetworkScopes.size > MAX_INSTAGRAM_NETWORK_SCOPES) {
      instagramNetworkScopes.delete(instagramNetworkScopes.keys().next().value);
    }
    return key;
  }

  function noteInstagramFailure(failure, now) {
    if (!failure || failure.code !== "rate_limited") {
      return;
    }
    const retryAfterMs = Math.min(3600, Math.max(0, Number(failure.retryAfterSeconds) || 0)) * 1000;
    instagramRateLimitedUntil = now + Math.max(INSTAGRAM_RATE_LIMIT_COOLDOWN_MS, retryAfterMs);
  }

  function wholeCount(value) {
    return Math.max(0, Number(value) || 0);
  }

  function filesText(count) {
    const value = wholeCount(count);
    return tn(value, "{count} file", "{count} files", { count: value.toLocaleString() });
  }

  function fromPostsText(count) {
    const value = wholeCount(count);
    return tn(value, "from {count} post", "from {count} posts", { count: value.toLocaleString() });
  }

  function instagramResultSummary(run) {
    if (!run || !run.network || !run.found) {
      return "";
    }
    const files = filesText(run.found);
    const posts = run.profile && Number(run.profile.posts) > 0 ? fromPostsText(run.profile.posts) : "";
    if (run.failure) {
      return posts
        ? t("Kept {files} {posts} collected before Instagram stopped the requests.", { files, posts })
        : t("Kept {files} collected before Instagram stopped the requests.", { files });
    }
    return posts ? t("Collected {files} {posts}.", { files, posts }) : t("Collected {files}.", { files });
  }

  // True when a scan of `url` runs only the ordinary page collector: no site
  // adapter, no Telegram page, no Instagram collection run.
  function genericCollectorPage(url, settings) {
    const value = String(url || "");
    return !settings.instagramCollections &&
      !(Instagram && typeof Instagram.isInstagramUrl === "function" && Instagram.isInstagramUrl(value)) &&
      !(FapFolder && typeof FapFolder.isSupportedUrl === "function" && FapFolder.isSupportedUrl(value)) &&
      !(Bunkr && typeof Bunkr.isSupportedUrl === "function" && Bunkr.isSupportedUrl(value)) &&
      !(Picazor && typeof Picazor.isSupportedUrl === "function" && Picazor.isSupportedUrl(value)) &&
      !(YouTube && typeof YouTube.isYouTubeUrl === "function" && YouTube.isYouTubeUrl(value)) &&
      !/^https:\/\/web\.telegram\.org\//i.test(value);
  }

  // Runs the ordinary page collector in every frame, or in the main frame
  // when frames cannot be inspected. Resolves with { results,
  // usedFrameFallback } or { error }, never rejects.
  async function startPageCollector(tabId) {
    const collectorArgs = [{
      includeBackgrounds: elements["backgrounds-input"].checked,
      maxImages: MAX_DISCOVERED_IMAGES,
      maxElements: MAX_SCANNED_ELEMENTS,
      maxDataUrlLength: 500000,
      maxPayloadLength: Core.MAX_BATCH_TOTAL_URL_LENGTH
    }];
    try {
      return {
        results: await browser.scripting.executeScript({
          target: { tabId, allFrames: true },
          func: collectImagesFromPage,
          args: collectorArgs
        }),
        usedFrameFallback: false
      };
    } catch (_frameError) {
      try {
        return {
          results: await browser.scripting.executeScript({
            target: { tabId },
            func: collectImagesFromPage,
            args: collectorArgs
          }),
          usedFrameFallback: true
        };
      } catch (error) {
        return { error };
      }
    }
  }

  async function scanPage(options) {
    const settings = Object.assign({
      preserveSelection: false,
      quiet: false,
      pinnedSource: false,
      live: false,
      automatic: false,
      instagramCollections: false,
      tabId: null,
      sidebarFollow: false,
      sidebarGeneration: null
    }, options || {});
    if (state.busy) {
      return false;
    }
    const scanSourceGeneration = sourcePageGeneration;

    let previousImages = state.images;
    const previousByIdentity = new Map();
    let previousPageScopeKey = state.pageScopeKey;
    let previousSiteKey = state.siteKey;
    let previousIgnoredKeys = new Set(state.ignoredKeys);
    let previousInstagramCollectionMode = state.instagramCollectionMode;
    let scanTab = null;
    let succeeded = false;
    let instagramClaimKey = "";
    state.liveScanning = Boolean(settings.live);
    state.busy = true;
    if (!settings.preserveSelection && !state.images.length) {
      elements["page-label"].textContent = t("Scanning the current page…");
    }
    if (!settings.quiet) {
      setNotice("");
    }
    updateSummary();

    try {
      const tab = await sourceTabForScan(settings);
      if (!tab || typeof tab.id !== "number") {
        throw new Error(t("No active page was found."));
      }
      scanTab = tab;
      if (!scanSourceStillCurrent(settings, scanSourceGeneration)) {
        return false;
      }
      // An ordinary page's collector does not depend on the saved gallery, so
      // it runs while the gallery is read.
      const earlyCollection = genericCollectorPage(tab.url, settings) ? startPageCollector(tab.id) : null;
      await restoreSiteGallery(tab, settings, scanSourceGeneration);
      if (!scanSourceStillCurrent(settings, scanSourceGeneration)) {
        return false;
      }
      previousImages = state.images;
      previousPageScopeKey = state.pageScopeKey;
      previousSiteKey = state.siteKey;
      previousIgnoredKeys = new Set(state.ignoredKeys);
      previousInstagramCollectionMode = state.instagramCollectionMode;
      for (const image of previousImages) {
        previousByIdentity.set(mediaIdentityKey(image), image);
      }
      state.sourceTabId = tab.id;
      setIncognitoContext(tab.incognito);
      state.sourceWindowId = Number.isInteger(tab.windowId) ? tab.windowId : null;

      // Long collector runs (an Instagram account history, FapFolder posts)
      // show their results while they work and can be stopped early.
      const progressContext = {
        settings,
        generation: scanSourceGeneration,
        tab,
        previousImages,
        previousByIdentity,
        previousSiteKey,
        shown: false,
        records: [],
        ignoredLoaded: false,
        statusRefresh: null,
        statusRefreshedAt: 0,
        savedAt: Date.now()
      };
      const runWithProgress = async (collector) => {
        // Ignore rules hide media from the first results on, not only the last.
        if (!ignoredKeysAreCurrent()) {
          try {
            await loadIgnoredKeys();
          } catch (_error) {
            // The finished scan loads them again and reports the failure.
          }
        }
        progressContext.ignoredLoaded = ignoredKeysAreCurrent();
        return runProgressiveCollector(tab.id, collector, (images) => {
          progressContext.records = images;
          applyProgressiveSnapshot(progressContext, images);
        }, () => scanSourceStillCurrent(settings, scanSourceGeneration));
      };
      // When a run fails after showing results, those results are kept.
      const partialResults = (warning) => progressContext.records.length ? [{
        frameId: 0,
        result: {
          handled: true,
          pageUrl: tab.url,
          pageTitle: String(tab.title || ""),
          embeddedFrameCount: 0,
          images: progressContext.records,
          warnings: warning ? [warning] : []
        }
      }] : null;
      let collectorStopped = false;

      let injectionResults = null;
      let usedFrameFallback = false;
      let instagramWarning = "";
      let instagramCollectionSucceeded = false;
      let instagramProfileCollection = null;
      const instagramRun = { network: false, found: 0, profile: null, failure: null };
      let preservedInstagramFallback = false;
      let fapFolderWarning = "";
      let fapFolderCollectionSucceeded = false;
      const bunkrWarnings = [];
      let bunkrCollectionSucceeded = false;
      const picazorWarnings = [];
      let picazorCollectionSucceeded = false;
      let youtubeWarning = "";
      let youtubeCollectionSucceeded = false;
      const instagramPage = Boolean(
        Instagram &&
        typeof Instagram.isInstagramUrl === "function" &&
        typeof collectInstagramMediaFromPage === "function" &&
        Instagram.isInstagramUrl(tab.url)
      );
      const fapFolderPage = Boolean(
        !instagramPage &&
        FapFolder &&
        typeof FapFolder.isSupportedUrl === "function" &&
        typeof collectFapFolderMediaFromPage === "function" &&
        FapFolder.isSupportedUrl(tab.url)
      );
      const bunkrPage = Boolean(
        !instagramPage &&
        !fapFolderPage &&
        Bunkr &&
        typeof Bunkr.isSupportedUrl === "function" &&
        typeof collectBunkrMediaFromPage === "function" &&
        Bunkr.isSupportedUrl(tab.url)
      );
      const picazorPage = Boolean(
        !instagramPage &&
        !fapFolderPage &&
        !bunkrPage &&
        Picazor &&
        typeof Picazor.isSupportedUrl === "function" &&
        typeof collectPicazorMediaFromPage === "function" &&
        Picazor.isSupportedUrl(tab.url)
      );

      if (instagramPage) {
        const automaticScan = !settings.instagramCollections &&
          Boolean(settings.live || settings.sidebarFollow || settings.automatic);
        instagramClaimKey = claimInstagramNetwork(tab, automaticScan, Date.now());
        // Without network access the run only adds what the page already shows.
        instagramRun.network = Boolean(instagramClaimKey);
        if (instagramRun.network && settings.instagramCollections) {
          elements["page-label"].textContent = t("Collecting Instagram stories and highlights…");
        } else if (instagramRun.network && Instagram.canCollectRelated(tab.url)) {
          elements["page-label"].textContent = t("Collecting all profile posts, carousel slides, and reels…");
        }
        try {
          const instagramOptions = {
            includeProfilePosts: !settings.instagramCollections,
            includeStories: Boolean(settings.instagramCollections),
            includeHighlights: Boolean(settings.instagramCollections),
            allowNetwork: instagramRun.network,
            maxItems: MAX_DISCOVERED_IMAGES,
            maxDocuments: settings.instagramCollections ? 32 : 512,
            maxDocumentBytes: 4000000,
            maxTotalDocumentBytes: 32000000,
            maxPayloadLength: Core.MAX_BATCH_TOTAL_URL_LENGTH
          };
          // A network run can take minutes; a page-only run returns at once.
          const instagramResults = instagramRun.network
            ? await runWithProgress({ world: "MAIN", func: collectInstagramMediaFromPage, options: instagramOptions })
            : await browser.scripting.executeScript({
              target: { tabId: tab.id },
              world: "MAIN",
              func: collectInstagramMediaFromPage,
              args: [instagramOptions]
            });
          const firstInstagramResult = instagramResults && instagramResults[0];
          const instagramResult = firstInstagramResult && firstInstagramResult.result;
          if (instagramResult && instagramResult.handled && Array.isArray(instagramResult.images)) {
            injectionResults = instagramResults;
            collectorStopped = instagramResult.stopped === true;
            instagramCollectionSucceeded = Boolean(settings.instagramCollections);
            instagramProfileCollection = instagramResult.profileCollection;
            instagramRun.found = instagramResult.images.length;
            instagramRun.profile = instagramResult.profileCollection || null;
            instagramRun.failure = instagramResult.failure && typeof instagramResult.failure === "object"
              ? instagramResult.failure
              : null;
            noteInstagramFailure(instagramRun.failure, Date.now());
          } else {
            // Firefox reports a script that threw as { error } instead of rejecting.
            const injected = firstInstagramResult && firstInstagramResult.error;
            // Firefox stack frames read "functionName@url:line:column"; keep the first one.
            const frame = injected && typeof injected.stack === "string"
              ? (injected.stack.split("\n").find(Boolean) || "").replace(/@.*?(:\d+:\d+)$/, "$1")
              : "";
            const injectedMessage = injected ? localize(String(injected.message || injected)) : "";
            const detail = injected
              ? (frame ? t("{message} at {frame}", { message: injectedMessage, frame }) : injectedMessage).slice(0, 300)
              : !firstInstagramResult ? t("Firefox did not run the collector in this tab.") : "";
            if (injected) console.error("AnyDownload Instagram collector failed.", injected);
            if (settings.instagramCollections) {
              instagramWarning = detail
                ? t("Instagram stories and highlights could not be collected; the existing results were kept. ({detail})", { detail })
                : t("Instagram stories and highlights could not be collected; the existing results were kept.");
            } else if (detail) {
              instagramWarning = t("Instagram collection stopped with an error. Reload the Instagram tab and scan again. ({detail})", { detail });
            }
            injectionResults = partialResults(instagramWarning);
            if (injectionResults) instagramWarning = "";
          }
        } catch (error) {
          instagramWarning = settings.instagramCollections
            ? t("Instagram stories and highlights could not be collected; the existing results were kept. ({detail})", { detail: errorText(error) })
            : t("Instagram-specific collection was unavailable. ({detail})", { detail: errorText(error) });
          injectionResults = partialResults(instagramWarning);
          if (injectionResults) instagramWarning = "";
        }
      }

      const instagramRouteKey = instagramPage &&
        Instagram && typeof Instagram.routeKeyForUrl === "function"
        ? Instagram.routeKeyForUrl(tab.url)
        : "";
      if (instagramRouteKey && !settings.instagramCollections && !injectionResults) {
        injectionResults = [{
          frameId: 0,
          result: {
            handled: true,
            pageUrl: tab.url,
            pageTitle: String(tab.title || "Instagram"),
            embeddedFrameCount: 0,
            images: [],
            warnings: [
              instagramWarning ||
              t("Instagram did not expose media for this exact route to the current browser session.")
            ]
          }
        }];
        instagramWarning = "";
      }

      if (fapFolderPage && !injectionResults) {
        elements["page-label"].textContent = t("Inspecting FapFolder video posts…");
        try {
          const fapFolderResults = await runWithProgress({
            func: collectFapFolderMediaFromPage,
            options: {
              maxItems: MAX_DISCOVERED_IMAGES,
              maxPosts: 64,
              maxConcurrency: 3,
              maxDocumentBytes: 2000000,
              maxTotalDocumentBytes: 16000000,
              maxPayloadLength: Core.MAX_BATCH_TOTAL_URL_LENGTH,
              requestTimeoutMs: 8000
            }
          });
          const fapFolderResult = fapFolderResults && fapFolderResults[0] &&
            fapFolderResults[0].result;
          if (fapFolderResult && fapFolderResult.handled && Array.isArray(fapFolderResult.images)) {
            injectionResults = fapFolderResults;
            collectorStopped = fapFolderResult.stopped === true;
            fapFolderCollectionSucceeded = fapFolderResult.images.some((image) =>
              image && image.mediaType === "video"
            );
          } else {
            injectionResults = partialResults(t("FapFolder post inspection stopped early; the videos found so far were kept."));
          }
        } catch (error) {
          injectionResults = partialResults(t("FapFolder post inspection stopped early; the videos found so far were kept. ({detail})", { detail: errorText(error) }));
          if (!injectionResults) {
            fapFolderWarning = t("FapFolder post inspection was unavailable; the visible page was scanned instead. ({detail})", { detail: errorText(error) });
          }
        }
      }

      // Each Bunkr file costs a lookup and a signing request, so automatic
      // rescans of the album resolved last reuse its files until their signed
      // links come close to expiring.
      const bunkrRouteKey = bunkrPage && typeof Bunkr.routeKeyForUrl === "function"
        ? Bunkr.routeKeyForUrl(tab.url)
        : "";
      if (bunkrPage && settings.live && bunkrRouteKey && bunkrRouteKey === bunkrCollectedRouteKey) {
        const reusable = previousImages.filter((image) => image && image.sourceProvider === "bunkr");
        if (reusable.length && bunkrLinksValidUntil(reusable) - Date.now() > BUNKR_REUSE_MIN_VALIDITY_MS) {
          injectionResults = [{
            frameId: 0,
            result: {
              handled: true,
              pageUrl: tab.url,
              pageTitle: state.pageTitle || String(tab.title || ""),
              embeddedFrameCount: 0,
              images: reusable,
              warnings: state.scanWarnings
            }
          }];
        }
      }

      // Bunkr pages show thumbnails; the full files are resolved and signed
      // through the site's own download service.
      if (bunkrPage && !injectionResults) {
        elements["page-label"].textContent = t("Finding full-size Bunkr files…");
        try {
          const bunkrResults = await runWithProgress({
            func: collectBunkrMediaFromPage,
            options: {
              maxItems: MAX_DISCOVERED_IMAGES,
              maxConcurrency: 6,
              maxDocumentBytes: 8000000,
              maxPayloadLength: Core.MAX_BATCH_TOTAL_URL_LENGTH,
              requestTimeoutMs: 10000
            }
          });
          const bunkrResult = bunkrResults && bunkrResults[0] && bunkrResults[0].result;
          if (bunkrResult && bunkrResult.handled && Array.isArray(bunkrResult.images)) {
            injectionResults = bunkrResults;
            collectorStopped = bunkrResult.stopped === true;
            bunkrCollectionSucceeded = bunkrResult.images.length > 0;
            bunkrCollectedRouteKey = bunkrCollectionSucceeded ? bunkrRouteKey : "";
          } else {
            injectionResults = partialResults(t("Bunkr file lookup stopped early; the files found so far were kept."));
            // The visible page is scanned next; the collector says why.
            if (!injectionResults && bunkrResult && Array.isArray(bunkrResult.warnings)) {
              bunkrWarnings.push(...bunkrResult.warnings.slice(0, 4).map((warning) => String(warning).slice(0, 500)));
            }
          }
        } catch (error) {
          injectionResults = partialResults(t("Bunkr file lookup stopped early; the files found so far were kept. ({detail})", { detail: errorText(error) }));
          if (!injectionResults) {
            bunkrWarnings.push(t("Bunkr file lookup was unavailable; the visible page was scanned instead. ({detail})", { detail: errorText(error) }));
          }
        }
      }

      // A Picazor creator lists its files 24 to a page as thumbnails. The
      // collector reads every page of the listing and names the originals.
      // Automatic rescans of the same listing (its other pages included)
      // keep what the last run found; an explicit scan reads it again.
      const picazorRouteKey = picazorPage && typeof Picazor.routeKeyForUrl === "function"
        ? Picazor.routeKeyForUrl(tab.url)
        : "";
      if (picazorPage && settings.live && picazorRouteKey && picazorRouteKey === picazorCollectedRouteKey) {
        const reusable = previousImages.filter((image) => image && image.sourceProvider === "picazor");
        if (reusable.length) {
          injectionResults = [{
            frameId: 0,
            result: {
              handled: true,
              pageUrl: tab.url,
              pageTitle: state.pageTitle || String(tab.title || ""),
              embeddedFrameCount: 0,
              images: reusable,
              warnings: state.scanWarnings
            }
          }];
        }
      }
      if (picazorPage && !injectionResults) {
        elements["page-label"].textContent = t("Reading every Picazor page…");
        try {
          const picazorResults = await runWithProgress({
            func: collectPicazorMediaFromPage,
            options: {
              maxItems: MAX_DISCOVERED_IMAGES,
              maxPages: 300,
              maxConcurrency: 4,
              maxDocumentBytes: 4000000,
              maxPayloadLength: Core.MAX_BATCH_TOTAL_URL_LENGTH,
              requestTimeoutMs: 15000
            }
          });
          const picazorResult = picazorResults && picazorResults[0] && picazorResults[0].result;
          if (picazorResult && picazorResult.handled && Array.isArray(picazorResult.images)) {
            injectionResults = picazorResults;
            collectorStopped = picazorResult.stopped === true;
            picazorCollectionSucceeded = picazorResult.images.length > 0;
            picazorCollectedRouteKey = picazorCollectionSucceeded ? picazorRouteKey : "";
          } else {
            // Not a page of files: the visible page is scanned as usual.
            injectionResults = partialResults(t("Picazor page reading stopped early; the files found so far were kept."));
          }
        } catch (error) {
          injectionResults = partialResults(t("Picazor page reading stopped early; the files found so far were kept. ({detail})", { detail: errorText(error) }));
          if (!injectionResults) {
            picazorWarnings.push(t("Picazor pages could not be read; the visible page was scanned instead. ({detail})", { detail: errorText(error) }));
          }
        }
      }

      const youtubePage = Boolean(
        !instagramPage &&
        !fapFolderPage &&
        !bunkrPage &&
        !picazorPage &&
        YouTube &&
        typeof YouTube.isYouTubeUrl === "function" &&
        typeof collectYouTubeMediaFromPage === "function" &&
        YouTube.isYouTubeUrl(tab.url) &&
        YOUTUBE_VIDEO_URL.test(String(tab.url || ""))
      );

      const youtubeVideoIdMatch = String(tab.url || "").match(
        /(?:[?&]v=|\/(?:embed|live|shorts|v)\/|youtu\.be\/)([A-Za-z0-9_-]{11})(?:[/?&#]|$)/i
      );
      const youtubeVideoId = youtubeVideoIdMatch ? youtubeVideoIdMatch[1] : "";
      const reusableYouTubeResults = Boolean(
        youtubePage &&
        settings.live &&
        youtubeVideoId &&
        previousImages.some((image) =>
          image && image.sourceProvider === "youtube" && image.videoId === youtubeVideoId
        )
      );
      if (reusableYouTubeResults) {
        injectionResults = [{
          frameId: 0,
          result: {
            handled: true,
            pageUrl: tab.url,
            pageTitle: state.pageTitle || String(tab.title || ""),
            embeddedFrameCount: 0,
            images: previousImages.filter((image) => image && image.sourceProvider === "youtube"),
            warnings: state.scanWarnings
          }
        }];
        youtubeCollectionSucceeded = true;
      }

      if (youtubePage && !injectionResults) {
        elements["page-label"].textContent = t("Resolving a direct YouTube video file…");
        try {
          const youtubeResults = await browser.scripting.executeScript({
            target: { tabId: tab.id },
            func: collectYouTubeMediaFromPage,
            args: [{
              includeVideoOnly: false,
              maxFormats: 24,
              maxPayloadLength: Core.MAX_BATCH_TOTAL_URL_LENGTH,
              maxResponses: 8,
              maxScripts: 160,
              maxScriptBytes: 4000000,
              maxTotalScriptBytes: 12000000,
              maxResponseBytes: 8000000,
              requestTimeoutMs: 8000
            }]
          });
          const youtubeResult = youtubeResults && youtubeResults[0] && youtubeResults[0].result;
          if (youtubeResult && youtubeResult.handled && Array.isArray(youtubeResult.images)) {
            injectionResults = youtubeResults;
            youtubeCollectionSucceeded = youtubeResult.images.some((image) =>
              image && image.mediaType === "video"
            );
          }
        } catch (error) {
          youtubeWarning = t("YouTube-specific collection was unavailable; the visible page was scanned instead. ({detail})", { detail: errorText(error) });
        }
      }

      if (settings.instagramCollections && !injectionResults) {
        const previousMatchesTab = previousPageScopeKey &&
          pageScopeKeyForUrl(tab.url) === previousPageScopeKey;
        injectionResults = [{
          frameId: 0,
          result: {
            pageUrl: tab.url,
            pageTitle: previousMatchesTab ? state.pageTitle : String(tab.title || ""),
            embeddedFrameCount: 0,
            images: previousMatchesTab ? previousImages : [],
            warnings: []
          }
        }];
        preservedInstagramFallback = previousMatchesTab;
      }

      if (!injectionResults && Telegram && /^https:\/\/web\.telegram\.org\/k\//i.test(tab.url)) {
        injectionResults = await browser.scripting.executeScript({
          target: { tabId: tab.id }, world: "MAIN", func: Telegram.pageMedia,
          args: [{ expectedPage: tab.url }]
        });
      }

      if (!injectionResults) {
        const collection = await (earlyCollection || startPageCollector(tab.id));
        if (collection.error) {
          throw collection.error;
        }
        injectionResults = collection.results;
        usedFrameFallback = collection.usedFrameFallback;
      }
      if (!scanSourceStillCurrent(settings, scanSourceGeneration)) {
        return false;
      }

      const merged = mergeScanResults(injectionResults);
      if (!merged.page) {
        throw new Error(t("The page did not return scan results."));
      }
      if (usedFrameFallback) {
        merged.warnings.push(t("Some embedded frames could not be inspected; the main page was scanned."));
      }
      if (instagramWarning) {
        merged.warnings.push(instagramWarning);
      }
      if (fapFolderWarning) {
        merged.warnings.push(fapFolderWarning);
      }
      merged.warnings.push(...bunkrWarnings);
      merged.warnings.push(...picazorWarnings);
      if (youtubeWarning) {
        merged.warnings.push(youtubeWarning);
      }

      const nextSiteKey = Core.siteKeyForUrl(merged.page.pageUrl);
      const nextPageScopeKey = pageScopeKeyForUrl(merged.page.pageUrl);
      const preserveThisPage = Boolean(nextSiteKey) && nextSiteKey === previousSiteKey &&
        (!/^https:\/\/web\.telegram\.org\//i.test(merged.page.pageUrl) ||
          nextPageScopeKey === previousPageScopeKey);
      state.siteKey = nextSiteKey;
      state.pageScopeKey = nextPageScopeKey;
      if (!preserveThisPage) {
        state.instagramCollectionFilter = "all";
      }
      try {
        if (!((settings.live || progressContext.ignoredLoaded) && preserveThisPage && ignoredKeysAreCurrent())) {
          await loadIgnoredKeys();
        }
      } catch (error) {
        state.ignoredKeys = preserveThisPage ? previousIgnoredKeys : new Set();
        merged.warnings.push(t("Firefox could not load ignored-media rules: {error}", { error: errorText(error) }));
      }
      if (!scanSourceStillCurrent(settings, scanSourceGeneration)) {
        return false;
      }

      if (preserveThisPage) {
        inheritPreviousMetadata(merged.images, previousByIdentity);
      }

      if (settings.instagramCollections && preserveThisPage) {
        const accumulated = accumulateLiveImages(previousImages, merged.images, {
          maxImages: MAX_DISCOVERED_IMAGES,
          maxPayloadLength: Core.MAX_BATCH_TOTAL_URL_LENGTH
        });
        if (accumulated.trimmed) {
          merged.warnings.push(t("Instagram collection results reached the {count}-item or 2 MB safety limit.",
            { count: MAX_DISCOVERED_IMAGES.toLocaleString() }));
        }
        merged.images = accumulated.images;
      } else if (preserveThisPage) {
        const accumulated = accumulateLiveImages(previousImages, merged.images, {
          maxImages: MAX_DISCOVERED_IMAGES,
          maxPayloadLength: Core.MAX_BATCH_TOTAL_URL_LENGTH,
          // A page-only Instagram refresh sees grid covers and thumbnails;
          // it must not replace slides and videos resolved by the network run.
          preferExisting: instagramPage && !instagramRun.network
        });
        if (accumulated.trimmed) {
          merged.warnings.push(t("Automatic live updates reached the {count}-item or 2 MB safety limit.",
            { count: MAX_DISCOVERED_IMAGES.toLocaleString() }));
        }
        merged.images = accumulated.images;
      }

      // One picture exposed in several sizes is listed once, as its largest file.
      const collapsed = collapseVariantRecords(merged.images);
      merged.images = collapsed.images;

      // After a run that showed results while it worked, selection changes
      // made meanwhile are kept; new media starts unselected.
      const shownImages = state.images;
      const selectedBefore = state.selected;
      state.images = merged.images;
      markFilenamePreviewsDirty();
      if (progressContext.shown) {
        carryDownloadStatuses(state.images, shownImages);
        state.selected = reconcileGallerySelection(shownImages, true);
        carryVariantSelection(collapsed.replaced, shownImages, selectedBefore);
      } else {
        state.selected = reconcileGallerySelection(previousImages, preserveThisPage);
        if (preserveThisPage) {
          carryVariantSelection(collapsed.replaced, previousImages, selectedBefore);
        }
      }
      state.scanWarnings = merged.warnings;
      state.pageTitle = merged.page.pageTitle || "";
      state.pageUrl = merged.page.pageUrl || "";
      state.instagramCollectionMode = Boolean(
        instagramCollectionSucceeded ||
        (preserveThisPage && previousInstagramCollectionMode) ||
        (settings.instagramCollections && preservedInstagramFallback && previousInstagramCollectionMode)
      );
      updateInstagramCollectionFilterUi();
      const hostname = hostFromUrl(merged.page.pageUrl);
      elements["page-label"].textContent = displayPageTitle(merged.page.pageTitle || hostname, merged.page.pageUrl);
      updateFilenameTemplateUi();
      // The results show while their download status is looked up; a live
      // scan also keeps refreshed URLs selectable meanwhile.
      renderImages();

      try {
        await refreshDownloadStatuses({ render: false, all: !settings.live });
      } catch (error) {
        merged.warnings.push(t("Completed-download status is temporarily unavailable: {error}", { error: errorText(error) }));
      }

      if (!state.hasStoredFolder) {
        const safeHost = Core.sanitizePathSegment(hostname, "page");
        elements["folder-input"].value = `${Core.DEFAULT_FOLDER}/${safeHost}`;
      }

      const addedCount = preserveThisPage
        ? merged.images.filter((image) => !previousByIdentity.has(mediaIdentityKey(image))).length
        : 0;
      const instagramSummary = instagramResultSummary(instagramRun);
      // Collector warnings arrive in English and are joined into one notice,
      // so each one is translated on its own first.
      // A stream the collector left out is offered by the strip above the
      // collection, so saying that it was skipped would only contradict it.
      const warnings = merged.warnings
        .filter((warning) => !(globalThis.AnyDownloadStreamLauncher && STREAM_SKIPPED_WARNING.test(warning)))
        .map((warning) => localize(warning));
      const foundCount = { count: merged.images.length.toLocaleString() };
      if (instagramRun.failure) {
        setNotice(
          [...warnings, instagramSummary].filter(Boolean).join(" "),
          instagramRun.found ? "warning" : "error"
        );
      } else if (collectorStopped) {
        setNotice(
          [tn(merged.images.length,
            "Stopped scanning. Kept {count} media item found so far.",
            "Stopped scanning. Kept {count} media items found so far.", foundCount), ...warnings].join(" "),
          warnings.length ? "warning" : "success"
        );
      } else if (warnings.length) {
        setNotice([instagramSummary, ...warnings].filter(Boolean).join(" "), "warning");
      } else if (instagramProfileCollection && instagramProfileCollection.complete) {
        setNotice(
          t("Collected the account’s full post and reels history: {files} {posts}, including carousel slides.",
            { files: filesText(instagramRun.found), posts: fromPostsText(instagramProfileCollection.posts) }),
          "success"
        );
      } else if (settings.live && addedCount && !galleryCollection) {
        // Load entire page reports its progress in the status line instead.
        setNotice(
          tn(addedCount,
            "Automatic live updates added {count} new media item. Keep scrolling to load more.",
            "Automatic live updates added {count} new media items. Keep scrolling to load more.",
            { count: addedCount.toLocaleString() }),
          "success"
        );
      } else if (instagramCollectionSucceeded && merged.images.length && !merged.warnings.length) {
        setNotice(
          t("Collected the active story and available highlights with the current Instagram session."),
          "success"
        );
      } else if (fapFolderCollectionSucceeded && !merged.warnings.length) {
        setNotice(
          tn(merged.images.length,
            "Found {count} direct video file inside the loaded FapFolder posts.",
            "Found {count} direct video files inside the loaded FapFolder posts.", foundCount),
          "success"
        );
      } else if (bunkrCollectionSucceeded && !merged.warnings.length) {
        setNotice(
          tn(merged.images.length,
            "Found {count} full-size Bunkr file.",
            "Found {count} full-size Bunkr files.", foundCount),
          "success"
        );
      } else if (picazorCollectionSucceeded && !merged.warnings.length) {
        setNotice(
          tn(merged.images.length,
            "Found {count} full-size file on every Picazor page.",
            "Found {count} full-size files on every Picazor page.", foundCount),
          "success"
        );
      } else if (youtubeCollectionSucceeded && !merged.warnings.length) {
        setNotice(
          tn(merged.images.length,
            "Found {count} complete YouTube video file with audio.",
            "Found {count} complete YouTube video files with audio.", foundCount),
          "success"
        );
      } else if (!merged.images.length) {
        setNotice(t("No downloadable media is currently exposed on this page. Automatic live updates will keep watching for it."));
      }
      succeeded = true;
    } catch (error) {
      if (!scanSourceStillCurrent(settings, scanSourceGeneration)) {
        return false;
      }
      if (!settings.preserveSelection && !galleryContext) {
        state.images = [];
        markFilenamePreviewsDirty();
        state.selected.clear();
        state.explicitRedownloads.clear();
        downloadStatusGeneration += 1;
        state.siteKey = "";
        state.ignoredKeys.clear();
        ignoredKeysLoadedFor = "";
        state.sourceWindowId = null;
        state.pageTitle = "";
        state.pageUrl = "";
        state.pageScopeKey = "";
        state.instagramCollectionFilter = "all";
        state.instagramCollectionMode = false;
        updateInstagramCollectionFilterUi();
        elements["page-label"].textContent = t("This page cannot be scanned");
      }
      const message = errorText(error);
      if (sidebarMode && scanTab && !isNormalSidebarTab(scanTab)) {
        showProtectedSidebarPage(scanTab);
      } else if (sidebarMode && !state.sidebarHasBroadAccess) {
        revealSidebarFollowPermission();
        setNotice(
          t("AnyDownload needs site access to follow this tab automatically. Click Enable auto-follow, or reopen AnyDownload on this page for one-time access. ({message})", { message }),
          "error"
        );
      } else {
        const guidance = Number.isInteger(state.sourceTabId)
          ? sidebarMode
            ? t("Firefox could not inspect the active page. Wait for it to finish loading; automatic updates will retry after the page changes.")
            : t("The source tab is unavailable, navigated, or no longer grants temporary access. Return to the page and click AnyDownload again.")
          : t("Firefox blocks scanning on internal pages, its PDF viewer, and protected Mozilla pages. Open a normal website and try again.");
        setNotice(`${guidance} (${message})`, "error");
      }
    } finally {
      if (!succeeded && instagramClaimKey) {
        // A discarded run did not reach the gallery; let the next automatic
        // scan of this route collect it again.
        instagramNetworkScopes.delete(instagramClaimKey);
      }
      state.liveScanning = false;
      state.busy = false;
      renderImages();
      if (succeeded) {
        refreshStreamStrip();
        // The write runs on; a later save, restore or clear waits for it.
        saveCurrentGallery();
      }
      if (succeeded && state.trackerPageUrl !== state.pageUrl) {
        refreshTrackerStatus().catch((error) => {
          console.error("AnyDownload could not load the tracker for this page.", error);
          updateTrackerUi();
        });
      } else {
        updateTrackerUi();
      }
    }
    return succeeded;
  }

  async function requestDownloads(images, options) {
    const settings = Object.assign({ allowRedownload: false }, options || {});
    images = images.filter((image) => {
      const status = downloadStatusFor(image);
      const redownloadAllowed = settings.allowRedownload ||
        Boolean(image.downloadFingerprint) && state.explicitRedownloads.has(image.downloadFingerprint);
      return status !== "queued" &&
        (status !== "downloaded" || redownloadAllowed) &&
        !isImageIgnored(image);
    });
    if (state.busy || !images.length) {
      if (!state.busy) {
        setNotice(t("No downloadable media files are selected."), "error");
      }
      return;
    }
    const folder = folderStatus();
    if (!folder.ok) {
      elements["download-settings-panel"].showPopover();
      elements["folder-input"].focus();
      updateSummary();
      return;
    }
    const template = requireValidFilenameTemplate();
    if (!template) {
      return;
    }

    let youtubePermissionPromise = Promise.resolve(true);
    let youtubeAnswer = holdUntilGranted([]);
    if (images.some((image) => image && image.sourceProvider === "youtube")) {
      if (!browser.permissions || typeof browser.permissions.request !== "function") {
        setNotice(t("This Firefox build cannot grant the YouTube access needed to refresh expiring video links."), "error");
        return;
      }
      try {
        youtubeAnswer = holdUntilGranted(["https://www.youtube.com/*"], () => ({
          kind: "queue", folder: folder.value, saveAs: elements["ask-single-input"].checked && images.length === 1,
          pageTitle: state.pageTitle, pageUrl: state.pageUrl, items: renderedDownloadItems(images, template.value)
        }));
        // Keep this call in the direct click stack. The durable queue stores a
        // public video ID and refreshes the expiring file URL on start/retry.
        youtubePermissionPromise = browser.permissions.request({
          origins: ["https://www.youtube.com/*"]
        });
      } catch (error) {
        youtubeAnswer(Promise.reject(error)).catch(() => undefined);
        setNotice(t("Firefox could not request YouTube access. ({error})", { error: errorText(error) }), "error");
        return;
      }
    }

    state.busy = true;
    setNotice(
      images.some((image) => image && image.sourceProvider === "youtube")
        ? t("Allow access to YouTube so expiring video links can be refreshed when the queue starts or retries.")
        : tn(images.length, "Adding {count} download to the queue…", "Adding {count} downloads to the queue…",
          { count: images.length.toLocaleString() })
    );
    renderImages();

    try {
      const youtube = await youtubeAnswer(youtubePermissionPromise);
      if (!youtube.granted) {
        throw new Error(t("YouTube access was not granted, so no video was queued."));
      }
      if (!youtube.here) {
        // The background queued them when the access was granted.
        const notice = downloadBatchNotice({ queued: images.length, failed: 0, total: images.length });
        setNotice(notice.message, notice.type);
        await refreshDownloadStatuses({ render: false }).catch(() => undefined);
        refreshQueueBadge();
        return;
      }
      const storedSettings = {
        askForSingle: elements["ask-single-input"].checked,
        includeBackgrounds: elements["backgrounds-input"].checked,
        filenameTemplate: template.value
      };
      if (!state.incognito) {
        storedSettings.destinationFolder = folder.value;
      }
      await persistSettings(storedSettings);
      await loadIgnoredKeys();
      for (const image of state.images) {
        if (isImageIgnored(image)) {
          state.selected.delete(image.url);
        }
      }
      images = images.filter((image) => {
        const status = downloadStatusFor(image);
        const redownloadAllowed = settings.allowRedownload ||
          Boolean(image.downloadFingerprint) && state.explicitRedownloads.has(image.downloadFingerprint);
        return status !== "queued" &&
          (status !== "downloaded" || redownloadAllowed) &&
          !isImageIgnored(image);
      });
      if (!images.length) {
        setNotice(t("No downloadable media files are selected."), "error");
        return;
      }
      state.hasStoredFolder = true;
      const downloadItems = renderedDownloadItems(images, template.value);
      const result = { total: images.length, failed: 0, folder: folder.value, errors: [] };
      for (let offset = 0; offset < downloadItems.length; offset += Core.MAX_BATCH_SIZE) {
        const items = downloadItems.slice(offset, offset + Core.MAX_BATCH_SIZE);
        const part = await browser.runtime.sendMessage({
          type: "DOWNLOAD_BATCH",
          folder: folder.value,
          saveAs: elements["ask-single-input"].checked && images.length === 1,
          incognito: state.incognito,
          pageTitle: state.pageTitle,
          pageUrl: state.pageUrl,
          items
        });
        if (!part || !part.ok) {
          const error = part && (part.error || part.errors?.[0]?.error) || t("Firefox did not start the downloads.");
          if (!offset) throw new Error(error);
          result.failed += downloadItems.length - offset;
          result.errors.push({ index: offset, error });
          break;
        }
        const countKey = Number.isFinite(Number(part.queued)) ? "queued" : "started";
        result[countKey] = (result[countKey] || 0) + (Number(part[countKey]) || 0);
        result.failed += Number(part.failed) || 0;
        result.errors.push(...(part.errors || []).slice(0, 10).map((error) => ({ ...error, index: offset + error.index })));
        const acceptedIndexes = Array.isArray(part.acceptedIndexes) ? part.acceptedIndexes : items.map((_item, index) => index);
        for (const index of acceptedIndexes) {
          if (!Number.isInteger(index) || index < 0 || index >= items.length) continue;
          const image = images[offset + index];
          state.selected.delete(image.url);
          if (image.downloadFingerprint) state.explicitRedownloads.delete(image.downloadFingerprint);
          image.downloadStatus = "queued";
        }
      }

      const queueNotice = downloadBatchNotice(result);
      if (queueNotice) {
        setNotice(queueNotice.message, queueNotice.type);
      } else {
        const started = result.started.toLocaleString();
        const counts = { started, total: result.total.toLocaleString(), failed: result.failed.toLocaleString() };
        const message = result.failed
          ? result.errors && result.errors[0]
            ? t("Started {started} of {total} downloads. {failed} could not be started. First problem: {problem}",
              { ...counts, problem: localize(String(result.errors[0].error)) })
            : t("Started {started} of {total} downloads. {failed} could not be started.", counts)
          : tn(result.started, "Started {count} download in Downloads/{folder}.", "Started {count} downloads in Downloads/{folder}.",
            { count: started, folder: result.folder });
        setNotice(message, result.failed ? "error" : "success");
      }
      await refreshDownloadStatuses({ render: false }).catch(() => undefined);
      refreshQueueBadge();
    } catch (error) {
      setNotice(error && error.message ? error.message : String(error), "error");
    } finally {
      state.busy = false;
      renderImages();
    }
  }

  function downloadSelectedImages() {
    return requestDownloads(selectedDownloadableImages());
  }

  async function finishArchiveDownload(images, folder, permissionPromise, templateValue, archiveAnswer) {
    try {
      const access = await (archiveAnswer || holdUntilGranted([]))(permissionPromise);
      if (!access.granted) {
        throw new Error(t("Site access was not granted, so no archive was created."));
      }
      if (!access.here) {
        // The background opened Archive Progress when the access was granted.
        setNotice(
          tn(images.length,
            "Opened Archive Progress for {count} selected image.",
            "Opened Archive Progress for {count} selected images.",
            { count: images.length.toLocaleString() }),
          "success"
        );
        return;
      }

      setNotice(
        tn(images.length,
          "Preparing Archive Progress for {count} original image…",
          "Preparing Archive Progress for {count} original images…",
          { count: images.length.toLocaleString() })
      );
      const storedSettings = {
        askForSingle: elements["ask-single-input"].checked,
        includeBackgrounds: elements["backgrounds-input"].checked,
        filenameTemplate: templateValue
      };
      if (!state.incognito) {
        storedSettings.destinationFolder = folder.value;
      }
      await persistSettings(storedSettings);
      await loadIgnoredKeys();
      for (const image of state.images) {
        if (isImageIgnored(image)) {
          state.selected.delete(image.url);
        }
      }
      images = images.filter((image) =>
        mediaTypeFor(image) === "image" &&
        !isImageIgnored(image)
      );
      if (!images.length) {
        throw new Error(t("No non-ignored images are selected."));
      }

      state.hasStoredFolder = true;
      const archiveItems = renderedDownloadItems(images, templateValue);
      const jobId = createPreviewId();
      const storageKey = `archiveJobRequest:${jobId}`;
      await browser.storage.session.set({
        [storageKey]: {
          createdAt: Date.now(),
          folder: folder.value,
          incognito: state.incognito,
          pageTitle: state.pageTitle,
          pageUrl: state.pageUrl,
          items: archiveItems
        }
      });

      const archiveUrl = browser.runtime.getURL(
        `archive/archive.html?job=${encodeURIComponent(jobId)}`
      );
      const createProperties = { url: archiveUrl, active: true };
      if (Number.isInteger(state.sourceWindowId)) {
        createProperties.windowId = state.sourceWindowId;
      }
      try {
        await browser.tabs.create(createProperties);
      } catch (error) {
        await browser.storage.session.remove(storageKey).catch(() => undefined);
        throw error;
      }
      setNotice(
        tn(images.length,
          "Opened Archive Progress for {count} selected image.",
          "Opened Archive Progress for {count} selected images.",
          { count: images.length.toLocaleString() }),
        "success"
      );
    } catch (error) {
      setNotice(error && error.message ? error.message : String(error), "error");
    } finally {
      state.busy = false;
      renderImages();
    }
  }

  function downloadSelectedArchive() {
    if (/^https:\/\/web\.telegram\.org\//i.test(state.pageUrl)) {
      setNotice(t("Download Telegram photos as individual files. Direct Telegram ZIP creation is not supported."), "error");
      return undefined;
    }
    const selected = selectedDownloadableImages();
    if (state.busy || !selected.length) {
      if (!state.busy) {
        setNotice(t("No non-ignored images are selected."), "error");
      }
      return undefined;
    }
    if (selected.some((item) => mediaTypeFor(item) === "video")) {
      setNotice(t("ZIP archives currently support images only. Clear the selected videos and try again."), "error");
      return undefined;
    }
    const images = selected;
    if (images.length > 2000) {
      setNotice(t("Choose at most 2,000 images for one ZIP archive."), "error");
      return undefined;
    }

    const folder = folderStatus();
    if (!folder.ok) {
      elements["download-settings-panel"].showPopover();
      elements["folder-input"].focus();
      updateSummary();
      return undefined;
    }
    const template = requireValidFilenameTemplate();
    if (!template) {
      return undefined;
    }

    const origins = hostPermissionPatternsForImages(images);
    let permissionPromise = Promise.resolve(true);
    let archiveAnswer = holdUntilGranted([]);
    if (origins.length) {
      if (!browser.permissions || typeof browser.permissions.request !== "function") {
        setNotice(t("This Firefox build cannot grant the site access needed to create an archive."), "error");
        return undefined;
      }
      try {
        archiveAnswer = holdUntilGranted(origins, () => ({
          kind: "archive", folder: folder.value, pageTitle: state.pageTitle, pageUrl: state.pageUrl,
          windowId: state.sourceWindowId, items: renderedDownloadItems(images, template.value)
        }));
        // Keep this request in the direct click stack: Firefox permits optional
        // host access only while handling an explicit user action.
        permissionPromise = browser.permissions.request({ origins });
      } catch (error) {
        archiveAnswer(Promise.reject(error)).catch(() => undefined);
        setNotice(t("Firefox could not request access to the selected image sites. ({error})", { error: errorText(error) }), "error");
        return undefined;
      }
    }

    state.busy = true;
    setNotice(
      origins.length
        ? t("Allow access to the selected image sites to build the ZIP locally.")
        : t("Building the ZIP locally…")
    );
    renderImages();
    return finishArchiveDownload(images, folder, permissionPromise, template.value, archiveAnswer);
  }

  function updateInstagramCollectionsButton() {
    const button = elements["instagram-collections-button"];
    if (!button) {
      return;
    }
    let instagramPage = false;
    try {
      instagramPage = Boolean(
        Instagram &&
        typeof Instagram.canCollectRelated === "function" &&
        Instagram.canCollectRelated(state.pageUrl)
      );
    } catch (_error) {
      instagramPage = false;
    }
    button.hidden = !instagramPage;
    button.disabled = state.busy;
    button.textContent = state.instagramCollectionMode
      ? t("Refresh stories & highlights")
      : t("Stories & highlights");
  }

  function stopLiveCapture(message, type) {
    state.liveCapture = false;
    liveCaptureGeneration += 1;
    liveFingerprint = "";
    liveLastFullScanAt = 0;
    liveForceScanMs = LIVE_FORCE_SCAN_MS;
    liveRetryNoticeText = "";
    if (liveCaptureTimer !== null) {
      clearTimeout(liveCaptureTimer);
      liveCaptureTimer = null;
    }
    updateSummary();
    if (message) {
      setNotice(message, type);
    }
  }

  async function liveFingerprintForSource() {
    if (!Number.isInteger(state.sourceTabId)) {
      throw new Error(t("No source tab is available for automatic updates."));
    }
    const results = await browser.scripting.executeScript({
      target: { tabId: state.sourceTabId },
      func: collectLiveGalleryFingerprint,
      args: [{ maxElements: 2500 }]
    });
    const value = results && results[0] && results[0].result;
    if (!value || typeof value.fingerprint !== "string") {
      throw new Error(t("The page did not return a live-gallery fingerprint."));
    }
    return value;
  }

  function scheduleLiveCapturePoll(generation, delay) {
    if (!state.liveCapture || generation !== liveCaptureGeneration) {
      return;
    }
    if (liveCaptureTimer !== null) {
      clearTimeout(liveCaptureTimer);
    }
    liveCaptureTimer = setTimeout(() => {
      liveCaptureTimer = null;
      pollLiveCapture(generation);
    }, delay == null ? LIVE_CAPTURE_INTERVAL_MS : delay);
  }

  async function pollLiveCapture(generation) {
    if (!state.liveCapture || generation !== liveCaptureGeneration) {
      return;
    }
    if (state.busy) {
      scheduleLiveCapturePoll(generation);
      return;
    }

    try {
      const fingerprint = await liveFingerprintForSource();
      if (!state.liveCapture || generation !== liveCaptureGeneration) {
        return;
      }
      if (liveRetryNoticeText && !state.busy) {
        if (elements["notice-text"].textContent === liveRetryNoticeText) {
          setNotice("");
        }
        liveRetryNoticeText = "";
      }
      if (state.busy) {
        scheduleLiveCapturePoll(generation);
        return;
      }
      const now = Date.now();
      const changed = Boolean(liveFingerprint && fingerprint.fingerprint !== liveFingerprint);
      const observedPageScopeKey = pageScopeKeyForUrl(fingerprint.pageUrl);
      const scopeChanged = Boolean(
        observedPageScopeKey &&
        state.pageScopeKey &&
        observedPageScopeKey !== state.pageScopeKey
      );
      const instagramPage = Boolean(
        Instagram &&
        typeof Instagram.isInstagramUrl === "function" &&
        Instagram.isInstagramUrl(state.pageUrl)
      );
      const forceScan = !instagramPage && now - liveLastFullScanAt >= liveForceScanMs;
      if (changed || scopeChanged || forceScan) {
        const knownBefore = new Set(state.images.map(mediaIdentityKey));
        const countBefore = state.images.length;
        const scanned = await scanPage({
          preserveSelection: true,
          quiet: true,
          pinnedSource: true,
          live: true
        });
        if (!scanned) {
          if (state.liveCapture && generation === liveCaptureGeneration) {
            scheduleLiveCapturePoll(generation, LIVE_RETRY_INTERVAL_MS);
          }
          return;
        }
        // A stop or restart during the scan owns the live state now.
        if (!state.liveCapture || generation !== liveCaptureGeneration) {
          return;
        }
        liveLastFullScanAt = Date.now();
        const discovered = state.images.length !== countBefore ||
          state.images.some((image) => !knownBefore.has(mediaIdentityKey(image)));
        // A page that keeps changing is rescanned on its fingerprint anyway;
        // the periodic safety net only needs to stay frequent while it finds media.
        liveForceScanMs = changed || scopeChanged || discovered
          ? LIVE_FORCE_SCAN_MS
          : Math.min(LIVE_FORCE_SCAN_MAX_MS, liveForceScanMs * 2);
      }
      liveFingerprint = fingerprint.fingerprint;
      // A player requests its stream when the video starts, not when the page loads.
      refreshStreamStrip();
      scheduleLiveCapturePoll(generation);
    } catch (error) {
      if (!state.liveCapture || generation !== liveCaptureGeneration) {
        return;
      }
      // Kept as shown, so the notice can be cleared once updates work again.
      liveRetryNoticeText = setNotice(
        t("Automatic live updates are temporarily unavailable and will retry. ({error})", { error: errorText(error) }),
        "error"
      );
      scheduleLiveCapturePoll(generation, LIVE_RETRY_INTERVAL_MS);
    }
  }

  async function startLiveCapture(options) {
    if (state.liveCapture) {
      if (liveCaptureTimer === null) {
        scheduleLiveCapturePoll(liveCaptureGeneration);
      }
      return true;
    }
    if (!Number.isInteger(state.sourceTabId)) {
      return false;
    }

    state.liveCapture = true;
    liveCaptureGeneration += 1;
    const generation = liveCaptureGeneration;
    if (!options || !options.quiet) {
      setNotice(t("Automatic live updates are on. Newly exposed media will appear here."), "success");
    }

    try {
      if (!options || !options.skipInitialScan) {
        const scanned = await scanPage({
          preserveSelection: true,
          quiet: true,
          pinnedSource: true,
          live: true
        });
        if (!scanned) {
          stopLiveCapture();
          return false;
        }
      }
      if (!state.liveCapture || generation !== liveCaptureGeneration) {
        return;
      }
      const fingerprint = await liveFingerprintForSource();
      if (!state.liveCapture || generation !== liveCaptureGeneration) {
        return;
      }
      liveFingerprint = fingerprint.fingerprint;
      liveLastFullScanAt = Date.now();
      scheduleLiveCapturePoll(generation);
      return true;
    } catch (error) {
      if (!state.liveCapture || generation !== liveCaptureGeneration) {
        return false;
      }
      // Kept as shown, so the notice can be cleared once updates work again.
      liveRetryNoticeText = setNotice(
        t("Automatic live updates are temporarily unavailable and will retry. ({error})", { error: errorText(error) }),
        "error"
      );
      scheduleLiveCapturePoll(generation, LIVE_RETRY_INTERVAL_MS);
      return true;
    }
  }

  async function collectInstagramCollections() {
    if (!window.confirm(
      t("Collect the profile owner's active story and exposed highlights? Instagram may record story access as a view.")
    )) {
      return;
    }
    await scanPage({ instagramCollections: true, preserveSelection: true });
  }

  function scheduleSourceRescan(generation) {
    if (sourceRescanTimer !== null) {
      clearTimeout(sourceRescanTimer);
    }
    sourceRescanTimer = setTimeout(async () => {
      sourceRescanTimer = null;
      if (generation !== sourcePageGeneration) {
        return;
      }
      // Load entire page scans the page itself; a second scan would cut it short.
      if (state.busy || galleryCollection) {
        scheduleSourceRescan(generation);
        return;
      }
      const scanned = await scanPage({ pinnedSource: true, preserveSelection: true, automatic: true });
      if (scanned && generation === sourcePageGeneration) {
        await startLiveCapture({ skipInitialScan: true, quiet: true });
      }
    }, SIDEBAR_SCAN_DEBOUNCE_MS);
  }

  function wireSourceTabLifecycle() {
    if (browser.tabs && browser.tabs.onRemoved) {
      browser.tabs.onRemoved.addListener((tabId) => {
        if (tabId !== state.sourceTabId) {
          return;
        }
        saveCurrentGallery();
        stopGalleryCollection();
        sourcePageGeneration += 1;
        if (sidebarMode) {
          cancelScheduledSidebarFollow();
          if (state.liveCapture) {
            stopLiveCapture();
          }
          state.sourceTabId = null;
          state.sourceWindowId = null;
        } else if (state.liveCapture) {
          stopLiveCapture(t("Automatic live updates stopped because the source tab was closed."), "error");
        }
      });
    }
    if (browser.tabs && browser.tabs.onUpdated) {
      browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
        if (
          sidebarMode &&
          Number.isInteger(state.sidebarWindowId) &&
          tab &&
          tab.windowId === state.sidebarWindowId &&
          (tab.active || tabId === state.sourceTabId)
        ) {
          if (changeInfo.status === "loading") {
            beginSidebarTransition(tabId, tab);
          } else if (changeInfo.url) {
            beginSidebarTransition(tabId, tab);
            if (tab.active && tab.status !== "loading" && isNormalSidebarTab(tab)) {
              scheduleSidebarFollowScan(tabId);
            }
          } else if (changeInfo.status === "complete" && tab.active) {
            if (!isNormalSidebarTab(tab)) {
              beginSidebarTransition(tabId, tab);
            } else {
              scheduleSidebarFollowScan(tabId);
            }
          }
          return;
        }
        if (
          tabId === state.sourceTabId &&
          (changeInfo.url || changeInfo.status === "loading")
        ) {
          const nextUrl = String(changeInfo.url || tab && tab.url || "");
          const nextPageScopeKey = pageScopeKeyForUrl(nextUrl);
          if (changeInfo.url && canRetainSameInstagramRoute(
            state.pageScopeKey,
            nextPageScopeKey,
            changeInfo.status === "loading" || Boolean(tab && tab.status === "loading")
          )) {
            state.pageUrl = nextUrl;
            return;
          }
          sourcePageGeneration += 1;
          saveCurrentGallery();
          stopGalleryCollection();
          if (state.liveCapture) {
            stopLiveCapture();
          }
          const nextProfileKey = Gallery.profileKeyForUrl(nextUrl);
          if (galleryContext && galleryContext.siteKey === state.siteKey && nextProfileKey &&
            galleryContext.profileKey && nextProfileKey !== galleryContext.profileKey) {
            resetSidebarPageState(
              tab && tab.title || t("Loading another profile…"),
              t("Opened another profile. The previous profile's media will be cleared from this collection.")
            );
          } else if (state.siteKey && Core.siteKeyForUrl(nextUrl) === state.siteKey &&
            !/^https:\/\/web\.telegram\.org\//i.test(nextUrl)) {
            state.pageUrl = nextUrl;
            state.pageScopeKey = nextPageScopeKey;
            state.pageTitle = tab && tab.title || state.pageTitle;
            elements["page-label"].textContent = state.pageTitle;
            setNotice(t("Saved gallery kept while the next page loads."));
            renderImages();
          } else {
            resetSidebarPageState(
              tab && tab.title ? tab.title : t("The source page changed"),
              t("The source page changed. Its gallery was saved for this website. Open AnyDownload on the loaded page if Firefox needs site access.")
            );
          }
        }
        if (tabId === state.sourceTabId && (changeInfo.status === "complete" ||
          changeInfo.url && tab && tab.status === "complete")) {
          scheduleSourceRescan(sourcePageGeneration);
        }
      });
    }
    if (sidebarMode && browser.tabs && browser.tabs.onActivated) {
      browser.tabs.onActivated.addListener((activeInfo) => {
        handleSidebarTabActivated(activeInfo).catch((error) => {
          setNotice(t("The sidebar could not follow the active tab. ({error})", { error: errorText(error) }), "error");
        });
      });
    }
  }

  function wireEvents() {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") return;
      if (renderDeferred) renderImages();
      if (queueBadgeTimer !== null && !queueBadgePollingStopped) {
        refreshQueueBadge().catch(() => undefined);
      }
    });
    for (const type of ["any", "image", "video"]) {
      elements[`media-type-${type}-button`].addEventListener("click", () => {
        elements["media-type-filter-select"].value = type;
        state.showIgnored = false;
        handleSmartFilterChange();
      });
    }
    for (const [panel, trigger] of [
      ["collection-actions-panel", "collection-actions-button"],
      ["download-options-panel", "download-options-button"],
      ["download-settings-panel", "download-settings-button"]
    ]) {
      elements[panel].addEventListener("toggle", () => {
        elements[trigger].setAttribute("aria-expanded", String(elements[panel].matches(":popover-open")));
      });
    }
    elements["media-actions-panel"].addEventListener("toggle", () => {
      const open = elements["media-actions-panel"].matches(":popover-open");
      if (mediaActionsOpener) mediaActionsOpener.setAttribute("aria-expanded", String(open));
      if (!open) mediaActionTarget = null;
    });
    elements["media-actions-panel"].addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeMediaActions(true);
      }
    });
    elements["media-action-preview-button"].addEventListener("click", () => {
      const image = currentMediaActionImage();
      const opener = mediaActionsOpener;
      closeMediaActions();
      if (image && !state.busy) openGalleryPreview(image, opener);
    });
    elements["media-action-download-button"].addEventListener("click", () => {
      const image = currentMediaActionImage();
      closeMediaActions(true);
      if (image && !state.busy && !galleryCollection && !isImageIgnored(image) && downloadStatusFor(image) !== "queued") {
        return requestDownloads([image], { allowRedownload: downloadStatusFor(image) === "downloaded" });
      }
    });
    elements["media-action-ignore-button"].addEventListener("click", () => {
      const image = currentMediaActionImage();
      closeMediaActions();
      if (image && !state.busy) return isImageIgnored(image) ? restoreImage(image) : ignoreImage(image);
    });
    elements["sort-select"].addEventListener("change", () => {
      state.sort = ["name", "resolution"].includes(elements["sort-select"].value) ? elements["sort-select"].value : "page";
      resetGalleryPage();
    });
    elements["selected-label"].addEventListener("click", () => {
      state.showSelected = !state.showSelected;
      state.showIgnored = false;
      resetGalleryPage();
    });
    elements["back-to-collection-button"].addEventListener("click", () => {
      state.showSelected = false;
      resetGalleryPage();
      elements["selected-label"].focus();
    });
    for (const [id, offset] of [["previous-page-button", -1], ["next-page-button", 1]]) {
      elements[id].addEventListener("click", () => {
        state.galleryPage += offset;
        elements["image-list"].scrollTop = 0;
        renderImages();
        if (elements[id].disabled) elements[offset > 0 ? "previous-page-button" : "next-page-button"].focus();
      });
    }
    elements["undo-clear-button"].addEventListener("click", undoClearSiteGallery);
    elements["close-preview-button"].addEventListener("click", () => elements["media-preview-dialog"].close());
    elements["preview-previous-button"].addEventListener("click", () => moveGalleryPreview(-1));
    elements["preview-next-button"].addEventListener("click", () => moveGalleryPreview(1));
    elements["preview-selected-input"].addEventListener("change", () => {
      selectImage(currentPreviewImage(), elements["preview-selected-input"].checked);
      renderImages();
    });
    elements["preview-download-button"].addEventListener("click", () => {
      const image = currentPreviewImage();
      if (image) {
        elements["media-preview-dialog"].close();
        requestDownloads([image], { allowRedownload: downloadStatusFor(image) === "downloaded" });
      }
    });
    elements["preview-tab-button"].addEventListener("click", () => {
      const image = currentPreviewImage();
      if (image) return openImagePreview(image);
    });
    elements["media-preview-dialog"].addEventListener("keydown", (event) => {
      if (event.target.closest("input, textarea, select, video")) return;
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        moveGalleryPreview(event.key === "ArrowLeft" ? -1 : 1);
      }
    });
    elements["media-preview-dialog"].addEventListener("close", closeGalleryPreview);
    for (const view of ["grid", "list"]) {
      elements[`${view}-view-button`].addEventListener("click", () => {
        const button = elements[`${view}-view-button`];
        const focused = document.activeElement === button;
        applyMediaView(view);
        persistSettings({ mediaLayout: view }).catch((error) => setNotice(error.message, "error"));
        // Narrow layouts show only the other layout's button, so keep focus on the switch.
        const other = elements[`${view === "grid" ? "list" : "grid"}-view-button`];
        if (focused && typeof getComputedStyle === "function" && getComputedStyle(button).display === "none") other.focus();
      });
    }
    elements["stop-gallery-button"].addEventListener("click", stopGalleryCollection);
    elements["load-entire-page-button"].addEventListener("click", () => {
      hidePanel("collection-actions-panel");
      return collectGallery().catch((error) => setNotice(error.message || String(error), "error"));
    });
    elements["notice-dismiss-button"].addEventListener("click", dismissNotice);
    elements["refresh-media-button"].addEventListener("click", () => {
      hidePanel("collection-actions-panel");
      return refreshMedia().catch((error) => setNotice(error.message || String(error), "error"));
    });
    elements["stream-video-button"].addEventListener("click", () => {
      hidePanel("collection-actions-panel");
      return openStreamingVideo().catch((error) => setNotice(error.message || String(error), "error"));
    });
    elements["clear-gallery-button"].addEventListener("click", () => {
      hidePanel("collection-actions-panel");
      return clearSiteGallery();
    });
    globalThis.addEventListener("pagehide", () => {
      stopGalleryCollection();
      saveCurrentGallery();
      disposeUploadClient();
    });
    for (const view of navigationWorkspaces) {
      const id = workspaces[view][0];
      elements[id].addEventListener("click", () => {
        if (editTrackerId || createTrackerMode) {
          if (globalScope.parent?.AnyDownloadWorkspace && new URL(launchUrl).searchParams.get("embedded") === "1") {
            globalScope.parent.AnyDownloadWorkspace.open(view);
          } else {
            const url = new URL(browser.runtime.getURL(view === "media" ? "popup/popup.html" : `${view}/${view}.html`));
            if (Number.isInteger(launchSourceTabId)) url.searchParams.set("sourceTabId", launchSourceTabId);
            globalScope.location.href = url.href;
          }
          return;
        }
        showWorkspace(view);
      });
    }
    elements["tracker-panel"].addEventListener("toggle", () => {
      const open = elements["tracker-panel"].matches(":popover-open");
      elements["tracker-button"].setAttribute("aria-expanded", String(open));
      if (open) {
        elements["tracker-interval-select"].focus();
        refreshTrackerStatus(true).catch((error) => {
          elements["tracker-status"].textContent = errorText(error);
          elements["tracker-status"].classList.add("error");
        });
      }
    });
    elements["tracker-save-button"].addEventListener("click", saveTracker);
    elements["tracker-action-select"].addEventListener("change", updateTrackerActionFields);
    elements["tracker-pagination-mode-select"].addEventListener("change", updateTrackerPaginationFields);
    elements["tracker-run-button"].addEventListener("click", runTrackerNow);
    elements["tracker-pause-button"].addEventListener("click", toggleTrackerEnabled);
    elements["tracker-delete-button"].addEventListener("click", deleteTracker);
    if (elements["sidebar-follow-button"]) {
      elements["sidebar-follow-button"].addEventListener("click", requestSidebarFollowPermission);
    }
    elements["instagram-collections-button"].addEventListener("click", collectInstagramCollections);
    if (elements["story-privacy-button"] && StoryPrivacy) {
      elements["story-privacy-button"].addEventListener("click", requestStoryPrivacyAccess);
    }
    elements["filter-input"].addEventListener("input", scheduleFilterRender);
    elements["folder-input"].addEventListener("input", updateSummary);
    elements["filename-template-button"].addEventListener("click", () => {
      const panel = elements["filename-template-panel"];
      panel.hidden = !panel.hidden;
      elements["filename-template-button"].setAttribute("aria-expanded", String(!panel.hidden));
    });
    elements["filename-template-input"].addEventListener("input", () => {
      refreshRenderedFilenamePreviews();
      updateSummary();
    });
    elements["filename-template-input"].addEventListener("change", async () => {
      const result = updateFilenameTemplateUi();
      if (result.ok) {
        elements["filename-template-input"].value = result.value;
        state.filenameTemplate = result.value;
        await persistSettings({ filenameTemplate: result.value }).catch((error) => setNotice(error.message, "error"));
      }
      refreshRenderedFilenamePreviews();
      updateSummary();
    });
    elements["folder-input"].addEventListener("change", async () => {
      const folder = folderStatus();
      if (folder.ok) {
        elements["folder-input"].value = folder.value;
        state.hasStoredFolder = true;
        await persistSettings({ destinationFolder: folder.value }).catch((error) => setNotice(error.message, "error"));
      }
      updateSummary();
    });
    elements["ask-single-input"].addEventListener("change", () => {
      persistSettings({ askForSingle: elements["ask-single-input"].checked }).catch((error) => setNotice(error.message, "error"));
    });
    elements["backgrounds-input"].addEventListener("change", () => {
      persistSettings({ includeBackgrounds: elements["backgrounds-input"].checked }).catch((error) => setNotice(error.message, "error"));
    });
    elements["photos-only-input"].addEventListener("change", handleSmartFilterChange);
    for (const id of [
      "media-type-filter-select",
      "format-filter-select", "min-width-input", "min-height-input", "orientation-filter-select"
    ]) {
      elements[id].addEventListener("change", handleSmartFilterChange);
    }
    elements["smart-filter-panel"].addEventListener("toggle", () => {
      const open = elements["smart-filter-panel"].matches(":popover-open");
      elements["smart-filters-button"].setAttribute("aria-expanded", String(open));
      updateSmartFilterButton();
    });
    elements["instagram-collection-filter-select"].addEventListener("change", () => {
      selectInstagramCollection(elements["instagram-collection-filter-select"].value);
    });
    elements["reset-filters-button"].addEventListener("click", resetMediaFilters);
    elements["ignored-button"].addEventListener("click", () => {
      state.showIgnored = !state.showIgnored;
      state.showSelected = false;
      resetGalleryPage();
      closeMediaFilters();
    });
    elements["downloaded-button"].addEventListener("click", () => {
      state.hideDownloaded = !state.hideDownloaded;
      state.showSelected = false;
      resetGalleryPage();
      closeMediaFilters();
    });
    elements["clear-ignored-button"].addEventListener("click", restoreAllIgnoredImages);
    // Shift+click would otherwise select the card text between two clicks.
    elements["image-list"].addEventListener("mousedown", (event) => {
      if (event.shiftKey && event.button === 0 && event.target.closest(".image-row") &&
        !event.target.closest("button")) {
        event.preventDefault();
      }
    });
    // "/" moves to the filter box, as on most pages with a search field.
    document.addEventListener("keydown", (event) => {
      if (event.defaultPrevented || event.key !== "/" || event.altKey || event.ctrlKey || event.metaKey ||
        state.workspace !== "media") {
        return;
      }
      const target = event.target && typeof event.target.closest === "function" ? event.target : null;
      const input = elements["filter-input"];
      if ((target && target.closest("input:not([type='checkbox']), textarea, select, [contenteditable]")) ||
        document.querySelector("dialog[open], :popover-open") || !input.getClientRects().length) {
        return;
      }
      event.preventDefault();
      input.focus();
      input.select();
    });
    document.addEventListener("keydown", (event) => {
      if (event.defaultPrevented || event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey) ||
        String(event.key).toLowerCase() !== "a") {
        return;
      }
      const target = event.target && typeof event.target.closest === "function" ? event.target : null;
      const button = elements["select-all-button"];
      if ((target && target.closest("input:not([type='checkbox']), textarea, select, [contenteditable]")) ||
        document.querySelector("dialog[open]") || button.hidden || button.disabled || !button.getClientRects().length) {
        return;
      }
      event.preventDefault();
      button.click();
    });
    elements["select-all-button"].addEventListener("click", () => {
      state.selected = new TrackedSelectionSet(filteredImages()
        .filter((image) => downloadStatusFor(image) !== "downloaded" && imageCanBeSelected(image))
        .map((image) => image.url));
      state.explicitRedownloads.clear();
      handSelectedUrls.clear();
      renderImages();
    });
    elements["select-none-button"].addEventListener("click", () => {
      state.selected.clear();
      state.explicitRedownloads.clear();
      handSelectedUrls.clear();
      renderImages();
    });
    elements["archive-footer-button"].addEventListener("click", () => {
      hidePanel("download-options-panel");
      return downloadSelectedArchive();
    });
    elements["upload-button"].addEventListener("click", () => {
      hidePanel("download-options-panel");
      return openUploadDestination();
    });
    elements["upload-connection-select"].addEventListener("change", changeUploadConnection);
    elements["confirm-upload-destination-button"].addEventListener("click", confirmUploadDestination);
    elements["cancel-upload-destination-button"].addEventListener("click", () => elements["upload-destination-dialog"].close());
    elements["close-upload-destination-button"].addEventListener("click", () => elements["upload-destination-dialog"].close());
    elements["manage-upload-connections-button"].addEventListener("click", () => {
      elements["upload-destination-dialog"].close();
      showWorkspace("integrations");
    });
    elements["download-button"].addEventListener("click", downloadSelectedImages);
  }

  async function initialize() {
    cacheElements();
    applySmartFiltersToControls(DEFAULT_MANAGER_FILTERS);
    elements["filename-template-input"].value = Templates.DEFAULT_TEMPLATE;
    updateFilenameTemplateUi();
    updateSidebarFollowButton();
    updateSmartFilterButton();
    updateInstagramCollectionFilterUi();
    updateTrackerUi();
    if (createTrackerMode) {
      wireEvents();
      await initializeTrackerCreator();
      return;
    }
    if (editTrackerId) {
      wireEvents();
      await initializeTrackerEditor();
      return;
    }
    // These reads do not depend on each other; the scan waits for all three.
    const storedSettings = Promise.resolve().then(() => browser.storage.local.get([
      "destinationFolder",
      "askForSingle",
      "includeBackgrounds",
      "filenameTemplate",
      "smartFilters",
      "mediaLayout"
    ]));
    const platformInfo = Promise.resolve().then(() => browser.runtime.getPlatformInfo());
    storedSettings.catch(() => undefined);
    platformInfo.catch(() => undefined);
    await initializeSidebarContext();
    wireEvents();
    wireSourceTabLifecycle();
    wireSidebarPermissionLifecycle();
    browser.storage.onChanged.addListener(handleIgnoredStorageChanges);
    browser.storage.onChanged.addListener(handleTrackerStorageChanges);
    browser.storage.onChanged.addListener(handleDownloadStatusStorageChanges);
    browser.storage.onChanged.addListener(handleGalleryStorageChanges);
    browser.storage.onChanged.addListener(handleSettingsStorageChanges);
    try {
      const stored = await storedSettings;
      if (stored.destinationFolder) {
        elements["folder-input"].value = stored.destinationFolder;
        state.hasStoredFolder = true;
      }
      elements["ask-single-input"].checked = Boolean(stored.askForSingle);
      // CSS backgrounds are mostly decoration, so they are scanned on request.
      elements["backgrounds-input"].checked = stored.includeBackgrounds === true;
      const storedTemplate = Templates.validate(stored.filenameTemplate);
      elements["filename-template-input"].value = storedTemplate.ok
        ? storedTemplate.value
        : Templates.DEFAULT_TEMPLATE;
      state.filenameTemplate = elements["filename-template-input"].value;
      updateFilenameTemplateUi();
      // A saved choice wins; only a manager that never saved filters gets the defaults.
      applySmartFiltersToControls(storedSmartFilters(stored.smartFilters));
      applyMediaView(stored.mediaLayout);
      updateSmartFilterButton();
    } catch (_error) {
      // Defaults are sufficient if storage is unavailable.
    }
    try {
      const platform = await platformInfo;
      if (platform.os === "android") {
        elements["ask-single-input"].checked = false;
        elements["ask-single-input"].disabled = true;
        elements["ask-single-input"].closest("label").title = t("Firefox for Android does not support the Save As option.");
      }
    } catch (_error) {
      // Platform detection only changes the optional Save As control.
    }
    if (sidebarMode) {
      refreshQueueBadge();
      startQueueBadgePolling();
      await scanCurrentSidebarTab();
      return;
    }
    const scanned = await scanPage();
    refreshQueueBadge();
    startQueueBadgePolling();
    if (scanned) {
      await startLiveCapture({ skipInitialScan: true, quiet: true });
      if (new URL(launchUrl).searchParams.get("collect") === "1") {
        await collectGallery();
      }
    }
  }

  function handleInitializationError(error) {
    console.error("AnyDownload popup initialization failed.", error);
    state.busy = false;
    const message = localize(error && error.message ? error.message : String(error));
    const pageLabel = document.getElementById("page-label");
    const notice = document.getElementById("notice");
    const noticeText = document.getElementById("notice-text");
    if (pageLabel) {
      pageLabel.textContent = t("AnyDownload could not start");
    }
    if (notice && noticeText) {
      noticeText.textContent = t("Reload the extension and try again. ({message})", { message });
      notice.className = "notice error";
      notice.hidden = false;
    }
  }

  // The manager's parts (popup/*.js), created in this order with what they use
  // from this file. Functions scripts/benchmark-firefox.py times are passed as
  // calls by name, so its timing sees the calls these parts make.
  const IgnoreRules = globalThis.AnyDownloadManagerIgnoreRules.create({
    elements, errorText, friendlyFilename, MAX_IGNORED_PER_SITE,
    renderImages: (...args) => renderImages(...args), setNotice, state, writeNormalStorage
  });
  const {
    focusIgnoredToggle, handleIgnoredStorageChanges, ignoreImage, ignoreRuleEntries, ignoreStorageArea,
    ignoreStoragePrefix, isImageIgnored, pruneIgnoredStorage, restoreAllIgnoredImages, restoreImage,
    validIgnoredKey
  } = IgnoreRules;
  const StreamStrip = globalThis.AnyDownloadManagerStreamStrip.create({
    elements, setNotice, siteCollectorName, state, updateMediaTypeTabs
  });
  const {
    clearStreamStrip, openStreamingVideo, refreshStreamStrip, renderStreamStrip, STREAM_SKIPPED_WARNING,
    streamCardCount
  } = StreamStrip;
  const PreviewDialog = globalThis.AnyDownloadManagerPreviewDialog.create({
    applyVideoProbeResult, downloadStatusFor, elements, errorText, filteredImages, friendlyFilename,
    galleryCollectionRunning, imageCanBeSelected, imageMetaText, isImageIgnored, mediaTypeFor, setNotice,
    state
  });
  const {
    closeGalleryPreview, createPreviewId, currentPreviewImage, focusCollectionControl, moveGalleryPreview,
    openGalleryPreview, openImagePreview, updatePreviewSelection
  } = PreviewDialog;
  const UploadPicker = globalThis.AnyDownloadManagerUploadPicker.create({
    createPreviewId, elements, errorText, galleryCollectionRunning,
    renderedDownloadItems: (...args) => renderedDownloadItems(...args), requireValidFilenameTemplate,
    selectedDownloadableImages, setNotice, showWorkspace, state
  });
  const {
    changeUploadConnection, confirmUploadDestination, disposeUploadClient, holdUntilGranted,
    openUploadDestination
  } = UploadPicker;
  const SidebarFollow = globalThis.AnyDownloadManagerSidebarFollow.create({
    clearStreamStrip, elements, errorText, resetSidebarPageState,
    saveCurrentGallery: (...args) => saveCurrentGallery(...args), scanPage: (...args) => scanPage(...args),
    setIncognitoContext, setNotice, SIDEBAR_SCAN_DEBOUNCE_MS, sidebarMode,
    startLiveCapture: (...args) => startLiveCapture(...args), startNewSourcePage, state,
    stopGalleryCollection, stopLiveCapture
  });
  const {
    beginSidebarTransition, cancelScheduledSidebarFollow, handleSidebarTabActivated, initializeSidebarContext,
    isNormalSidebarTab, requestSidebarFollowPermission, revealSidebarFollowPermission, scanCurrentSidebarTab,
    scheduleSidebarFollowScan, showProtectedSidebarPage, sidebarScanStillCurrent, updateSidebarFollowButton,
    wireSidebarPermissionLifecycle
  } = SidebarFollow;
  const TrackerSetup = globalThis.AnyDownloadManagerTrackerSetup.create({
    applySmartFiltersToControls, createTrackerMode, editTrackerId, elements, errorText, folderStatus,
    hostFromUrl, launchSourceTabId, navigationWorkspaces, persistSettings, requireValidFilenameTemplate,
    setIncognitoContext, setNotice, showTrackerPhotosOnlyControl, smartFiltersFromControls,
    smartFiltersToStore, state, trackerFiltersFromControls,
    updateFilenameTemplateUi: (...args) => updateFilenameTemplateUi(...args), updateSmartFilterButton,
    workspaces
  });
  const {
    deleteTracker, handleTrackerStorageChanges, initializeTrackerCreator, initializeTrackerEditor,
    refreshTrackerStatus, runTrackerNow, saveTracker, toggleTrackerEnabled, updateTrackerActionFields,
    updateTrackerPaginationFields, updateTrackerUi
  } = TrackerSetup;

  // The manager's own state and functions, for the tests that drive them
  // without a page scan (tests/support/load-manager.cjs).
  globalScope.AnyDownloadManager = Object.freeze({
    state, elements, initialize, cacheElements, wireEvents, wireSourceTabLifecycle,
    applyMediaView, applySmartFiltersToControls, applyDimensionResult, updateSummary, renderImages, makeImageRow,
    filteredImages, selectImage, selectedDownloadableImages, resetMediaFilters, friendlyFilename,
    markFilenamePreviewsDirty, renderedDownloadItems, requireValidFilenameTemplate, requestDownloads,
    finishArchiveDownload, refreshDownloadStatuses, handleDownloadStatusStorageChanges,
    openGalleryPreview, openImagePreview, moveGalleryPreview,
    initializeTrackerEditor, initializeTrackerCreator, saveTracker, updateTrackerUi, trackerFiltersFromControls,
    focusIgnoredToggle, loadIgnoredKeys, ignoreStorageArea, persistSettings, handleSettingsStorageChanges,
    showWorkspace, setIncognitoContext, beginSidebarTransition, resetSidebarPageState,
    scanPage, mergeScanResults, collectGallery, stopGalleryCollection,
    saveCurrentGallery, clearSiteGallery, undoClearSiteGallery, handleGalleryStorageChanges,
    refreshStreamStrip, clearStreamStrip
  });

  document.addEventListener("DOMContentLoaded", () => {
    initialize().catch(handleInitializationError);
  }, { once: true });
})(globalThis);
