(function attachManagerSiteCollectors(globalScope) {
  "use strict";

  // Scanning a page with the website's own collector (shared/sites.js says
  // which site an address belongs to), and what the manager says about it.
  function create(deps) {
    const { elements, errorText, state } = deps;
    const { t, tn, localize } = globalScope.AnyDownloadI18n;
    const Core = globalThis.ImageDownloaderCore;
    const Gallery = globalThis.AnyDownloadGallery;
    const Sites = globalThis.AnyDownloadSites;

    // What the manager says while a site's collector works and afterwards:
    //   status       the page label while it runs
    //   kept         the run ended early, its results so far are listed
    //   unavailable  it could not run, the visible page is scanned instead
    //   found        everything went well
    const SITE_TEXTS = {
      FapFolder: {
        status: () => t("Inspecting FapFolder video posts…"),
        kept: (detail) => detail
          ? t("FapFolder post inspection stopped early; the videos found so far were kept. ({detail})", { detail })
          : t("FapFolder post inspection stopped early; the videos found so far were kept."),
        unavailable: (detail) => t("FapFolder post inspection was unavailable; the visible page was scanned instead. ({detail})", { detail }),
        found: (count, shown) => tn(count,
          "Found {count} direct video file inside the loaded FapFolder posts.",
          "Found {count} direct video files inside the loaded FapFolder posts.", shown)
      },
      Bunkr: {
        status: () => t("Finding full-size Bunkr files…"),
        kept: (detail) => detail
          ? t("Bunkr file lookup stopped early; the files found so far were kept. ({detail})", { detail })
          : t("Bunkr file lookup stopped early; the files found so far were kept."),
        unavailable: (detail) => t("Bunkr file lookup was unavailable; the visible page was scanned instead. ({detail})", { detail }),
        found: (count, shown) => tn(count,
          "Found {count} full-size Bunkr file.",
          "Found {count} full-size Bunkr files.", shown)
      },
      Picazor: {
        status: () => t("Reading every Picazor page…"),
        kept: (detail) => detail
          ? t("Picazor page reading stopped early; the files found so far were kept. ({detail})", { detail })
          : t("Picazor page reading stopped early; the files found so far were kept."),
        unavailable: (detail) => t("Picazor pages could not be read; the visible page was scanned instead. ({detail})", { detail }),
        found: (count, shown) => tn(count,
          "Found {count} full-size file on every Picazor page.",
          "Found {count} full-size files on every Picazor page.", shown)
      },
      YouTube: {
        status: () => t("Resolving a direct YouTube video file…"),
        // It shows nothing while it works, so there is never a part to keep.
        kept: () => "",
        unavailable: (detail) => t("YouTube-specific collection was unavailable; the visible page was scanned instead. ({detail})", { detail }),
        found: (count, shown) => tn(count,
          "Found {count} complete YouTube video file with audio.",
          "Found {count} complete YouTube video files with audio.", shown)
      }
    };

    // The route each site's collector read last, by site name: its files may
    // stand for an automatic rescan of the same route.
    const collectedRoutes = new Map();

    // A long run that brought nothing, by site name: automatic updates leave
    // that page alone for a while instead of starting the same run every few
    // seconds. A scan the person starts always runs.
    const FAILED_RUN_PAUSE_MS = 5 * 60 * 1000;
    const failedRuns = new Map();

    // Instagram network collection is expensive and uses the signed-in session.
    // Automatic scans (live updates, Sidebar follow, page reloads) request it at
    // most once per route every few minutes; explicit scans always may.
    const INSTAGRAM_AUTOMATIC_NETWORK_MS = 10 * 60 * 1000;
    const INSTAGRAM_RATE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000;
    const MAX_INSTAGRAM_NETWORK_SCOPES = 64;
    const instagramNetworkScopes = new Map();
    let instagramRateLimitedUntil = 0;

    function emptyRun() {
      return {
        // What scripting.executeScript() returned, or null: the ordinary page
        // collector scans the page then.
        results: null,
        warnings: [],
        // The user stopped the run; its results are complete up to there.
        stopped: false,
        // The success notice for a number of listed files, or null.
        foundNotice: null,
        instagram: {
          page: false, network: false, claimKey: "", collections: false, found: 0, profile: null, failure: null
        }
      };
    }

    // One answer in the form executeScript() gives.
    function pageResult(tab, images, details) {
      return [{
        frameId: 0,
        result: Object.assign({
          handled: true,
          pageUrl: tab.url,
          pageTitle: String(tab.title || ""),
          embeddedFrameCount: 0,
          images,
          warnings: []
        }, details)
      }];
    }

    // Reads the page with its site's collector. `scan` is the manager's scan:
    //   tab, settings, previousImages   as scanPage has them
    //   runWithProgress(collector)      runs a long collector and shows its results
    //   partialResults(warning)         those results after a failed run, or null
    async function collect(scan) {
      const run = emptyRun();
      const site = Sites.forUrl(scan.tab.url);
      const collector = Sites.collectorOf(site);
      if (!collector) {
        return run;
      }
      if (site.name === "Instagram") {
        await collectInstagram(scan, collector, run);
      } else if (site.name === "Telegram") {
        if (!scan.settings.instagramCollections && /^https:\/\/web\.telegram\.org\/k\//i.test(scan.tab.url)) {
          run.results = await browser.scripting.executeScript({
            target: { tabId: scan.tab.id }, world: "MAIN", func: collector, args: [{ expectedPage: scan.tab.url }]
          });
        }
      } else {
        await collectSite(scan, site, collector, run);
      }
      return run;
    }

    async function collectSite(scan, site, collector, run) {
      const { tab, settings, previousImages } = scan;
      const texts = SITE_TEXTS[site.name];
      const routeKey = Sites.routeKeyForUrl(site, tab.url);
      if (settings.live && site.reusable) {
        const reusable = site.reusable({
          images: previousImages,
          url: tab.url,
          sameRoute: Boolean(routeKey) && routeKey === collectedRoutes.get(site.name),
          now: Date.now()
        });
        if (reusable.length) {
          run.results = pageResult(tab, reusable, {
            pageTitle: state.pageTitle || String(tab.title || ""), warnings: state.scanWarnings
          });
          return;
        }
      }
      const failed = failedRuns.get(site.name);
      if (settings.live && failed && failed.page === (routeKey || tab.url) && Date.now() < failed.retryAt) {
        if (failed.scanVisiblePage) {
          run.warnings.push(...failed.warnings);
        } else {
          run.results = pageResult(tab, [], {
            pageTitle: state.pageTitle || String(tab.title || ""), warnings: failed.warnings
          });
        }
        return;
      }
      failedRuns.delete(site.name);
      elements["page-label"].textContent = texts.status();
      await runSiteCollector(scan, site, collector, routeKey, run);
      const result = run.results && run.results[0].result;
      const warnings = result ? result.warnings || [] : run.warnings;
      // A page read to its end that simply has no videos yet is no failure:
      // FapFolder posts keep loading while the page is scrolled.
      if (site.progress && !run.foundNotice && (site.reusable || run.stopped || warnings.length)) {
        failedRuns.set(site.name, {
          page: routeKey || tab.url, retryAt: Date.now() + FAILED_RUN_PAUSE_MS,
          scanVisiblePage: !result, warnings: Array.from(warnings)
        });
      }
    }

    async function runSiteCollector(scan, site, collector, routeKey, run) {
      const { tab, runWithProgress, partialResults } = scan;
      const texts = SITE_TEXTS[site.name];
      const options = { ...site.limits, maxItems: Gallery.MAX_ITEMS, maxPayloadLength: Core.MAX_BATCH_TOTAL_URL_LENGTH };
      try {
        const results = site.progress
          ? await runWithProgress({ func: collector, options })
          : await browser.scripting.executeScript({ target: { tabId: tab.id }, func: collector, args: [options] });
        const result = results && results[0] && results[0].result;
        if (result && result.handled && Array.isArray(result.images)) {
          run.results = results;
          run.stopped = result.stopped === true;
          const succeeded = site.success === "video"
            ? result.images.some((image) => image && image.mediaType === "video")
            : result.images.length > 0;
          run.foundNotice = succeeded ? texts.found : null;
          collectedRoutes.set(site.name, succeeded ? routeKey : "");
          return;
        }
        run.results = partialResults(texts.kept());
        // The visible page is scanned next; the collector says why.
        if (!run.results && result && Array.isArray(result.warnings)) {
          run.warnings.push(...result.warnings.slice(0, 4).map((warning) => String(warning).slice(0, 500)));
        }
      } catch (error) {
        const detail = errorText(error);
        run.results = partialResults(texts.kept(detail));
        if (!run.results) {
          run.warnings.push(texts.unavailable(detail));
        }
      }
    }

    function instagramNetworkScopeKey(tab) {
      const routeKey = Sites.routeKeyForUrl(Sites.forUrl(tab.url), tab.url);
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

    // A discarded run did not reach the gallery; let the next automatic scan
    // of this route collect it again.
    function discard(run) {
      if (run && run.instagram.claimKey) {
        instagramNetworkScopes.delete(run.instagram.claimKey);
      }
    }

    // Why Instagram's collector gave no result. Firefox reports a script that
    // threw as { error } instead of rejecting.
    function instagramFailureDetail(first) {
      const injected = first && first.error;
      if (!injected) {
        return first ? "" : t("Firefox did not run the collector in this tab.");
      }
      console.error("AnyDownload Instagram collector failed.", injected);
      // Firefox stack frames read "functionName@url:line:column"; keep the first one.
      const frame = typeof injected.stack === "string"
        ? (injected.stack.split("\n").find(Boolean) || "").replace(/@.*?(:\d+:\d+)$/, "$1")
        : "";
      const message = localize(String(injected.message || injected));
      return (frame ? t("{message} at {frame}", { message, frame }) : message).slice(0, 300);
    }

    async function collectInstagram(scan, collector, run) {
      const { tab, settings, runWithProgress, partialResults } = scan;
      const instagram = run.instagram;
      const Instagram = globalThis.ImageDownloaderInstagram;
      const collections = Boolean(settings.instagramCollections);
      const automatic = !collections && Boolean(settings.live || settings.sidebarFollow || settings.automatic);
      instagram.page = true;
      instagram.claimKey = claimInstagramNetwork(tab, automatic, Date.now());
      // Without network access the run only adds what the page already shows.
      instagram.network = Boolean(instagram.claimKey);
      if (instagram.network && collections) {
        elements["page-label"].textContent = t("Collecting Instagram stories and highlights…");
      } else if (instagram.network && Instagram.canCollectRelated(tab.url)) {
        elements["page-label"].textContent = t("Collecting all profile posts, carousel slides, and reels…");
      }
      let warning = "";
      try {
        const options = {
          includeProfilePosts: !collections,
          includeStories: collections,
          includeHighlights: collections,
          allowNetwork: instagram.network,
          maxItems: Gallery.MAX_ITEMS,
          maxDocuments: collections ? 32 : 512,
          maxDocumentBytes: 4000000,
          maxTotalDocumentBytes: 32000000,
          maxPayloadLength: Core.MAX_BATCH_TOTAL_URL_LENGTH
        };
        // A network run can take minutes; a page-only run returns at once.
        const results = instagram.network
          ? await runWithProgress({ world: "MAIN", func: collector, options })
          : await browser.scripting.executeScript({
            target: { tabId: tab.id }, world: "MAIN", func: collector, args: [options]
          });
        const first = results && results[0];
        const result = first && first.result;
        if (result && result.handled && Array.isArray(result.images)) {
          run.results = results;
          run.stopped = result.stopped === true;
          instagram.collections = collections;
          instagram.found = result.images.length;
          instagram.profile = result.profileCollection || null;
          instagram.failure = result.failure && typeof result.failure === "object" ? result.failure : null;
          noteInstagramFailure(instagram.failure, Date.now());
        } else {
          const detail = instagramFailureDetail(first);
          if (collections) {
            warning = detail
              ? t("Instagram stories and highlights could not be collected; the existing results were kept. ({detail})", { detail })
              : t("Instagram stories and highlights could not be collected; the existing results were kept.");
          } else if (detail) {
            warning = t("Instagram collection stopped with an error. Reload the Instagram tab and scan again. ({detail})", { detail });
          }
        }
      } catch (error) {
        warning = collections
          ? t("Instagram stories and highlights could not be collected; the existing results were kept. ({detail})", { detail: errorText(error) })
          : t("Instagram-specific collection was unavailable. ({detail})", { detail: errorText(error) });
      }
      if (run.results) {
        return;
      }
      run.results = partialResults(warning);
      if (run.results) {
        return;
      }
      if (!collections && Sites.routeKeyForUrl(Sites.forUrl(tab.url), tab.url)) {
        // The ordinary collector would list the grid's covers and thumbnails.
        run.results = pageResult(tab, [], {
          pageTitle: String(tab.title || "Instagram"),
          warnings: [warning || t("Instagram did not expose media for this exact route to the current browser session.")]
        });
      } else if (warning) {
        run.warnings.push(warning);
      }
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

    // What an Instagram network run collected, or "".
    function instagramSummary(run) {
      const instagram = run.instagram;
      if (!instagram.network || !instagram.found) {
        return "";
      }
      const files = filesText(instagram.found);
      const posts = instagram.profile && Number(instagram.profile.posts) > 0 ? fromPostsText(instagram.profile.posts) : "";
      if (instagram.failure) {
        return posts
          ? t("Kept {files} {posts} collected before Instagram stopped the requests.", { files, posts })
          : t("Kept {files} collected before Instagram stopped the requests.", { files });
      }
      return posts ? t("Collected {files} {posts}.", { files, posts }) : t("Collected {files}.", { files });
    }

    // The notice for an account read to its first post, or "".
    function instagramHistoryNotice(run) {
      const { found, profile } = run.instagram;
      return profile && profile.complete
        ? t("Collected the account’s full post and reels history: {files} {posts}, including carousel slides.",
          { files: filesText(found), posts: fromPostsText(profile.posts) })
        : "";
    }

    return Object.freeze({ collect, discard, instagramHistoryNotice, instagramSummary });
  }

  globalScope.AnyDownloadManagerSiteCollectors = Object.freeze({ create });
})(globalThis);
