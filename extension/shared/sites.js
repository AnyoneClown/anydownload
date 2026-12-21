(function attachAnyDownloadSites(root) {
  "use strict";

  // The websites AnyDownload collects with a collector of their own, one entry
  // per site: which addresses it covers, the function that reads them and its
  // limits, and what an automatic rescan may reuse. The media manager and the
  // trackers both ask here which site an address belongs to.
  //
  // Each site's own module (shared/bunkr.js, shared/picazor.js, ...) is looked
  // up when it is needed: a page that does not load a module still knows the
  // site by name, but offers no collector for it.
  //
  // To add a site: write its module, add its entry here, its texts in
  // popup/site-collectors.js, and its script to popup.html. A site trackers can
  // read page by page is `tracked`, and the manifest loads its module for the
  // background too.

  // Bunkr links are signed for about two hours. Automatic rescans of the same
  // album keep the files already resolved while their links stay valid this long.
  const BUNKR_REUSE_MIN_VALIDITY_MS = 10 * 60 * 1000;
  // A YouTube address that plays one video.
  const YOUTUBE_VIDEO_ID = /(?:[?&]v=|\/(?:embed|live|shorts|v)\/|youtu\.be\/)([A-Za-z0-9_-]{11})(?:[/?&#]|$)/i;

  /**
   * @typedef {object} ReuseRequest
   * @property {any[]} images what the manager lists now
   * @property {string} url the address scanned again
   * @property {boolean} sameRoute whether the last run of this site's collector read the same route
   * @property {number} now
   */
  /**
   * @typedef {object} SiteEntry
   * @property {string} name shown to the user
   * @property {string} provider `sourceProvider` of the site's records
   * @property {() => any} module the site's own module, when this page loaded it
   * @property {(url: string, module: any) => boolean} matches
   * @property {(module: any) => any} collector the function injected into the page
   * @property {boolean} [ownScan] the manager scans it in its own way, not with the common steps
   * @property {boolean} [progress] a long run: it shows results while it works and can be stopped
   * @property {Readonly<Record<string, any>>} [limits] the collector's options
   * @property {"video" | "any"} [success] which files make a run a success worth a notice
   * @property {(request: ReuseRequest) => any[]} [reusable] files an automatic rescan keeps instead of collecting again
   * @property {boolean} [tracked] its module reads listings for trackers: trackedListing(url) and readListingPage(page)
   */
  /**
   * @typedef {object} TrackedListing
   * @property {string} site the site's name
   * @property {string} url the first page of the listing
   * @property {boolean} newestFirst new files come first, so older pages need no check
   * @property {(page: {url: string, html: string}) => Promise<{listing: boolean, items: any[], nextUrl: string}>} readPage
   */

  function supportedBy(url, module) {
    return Boolean(module && typeof module.isSupportedUrl === "function" && module.isSupportedUrl(url));
  }

  function fromProvider(images, provider) {
    return (Array.isArray(images) ? images : []).filter((image) => image && image.sourceProvider === provider);
  }

  function sameBunkrPage(left, right) {
    const module = root.AnyDownloadBunkr;
    return left === right || Boolean(module) && module.routeKeyForUrl(left) === module.routeKeyForUrl(right);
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

  function youtubeVideoId(url) {
    const match = String(url || "").match(YOUTUBE_VIDEO_ID);
    return match ? match[1] : "";
  }

  /** @type {readonly Readonly<SiteEntry>[]} */
  const SITES = Object.freeze([
    Object.freeze({
      name: "Instagram",
      provider: "instagram",
      module: () => root.ImageDownloaderInstagram,
      matches: (url, module) => Boolean(module && typeof module.isInstagramUrl === "function" && module.isInstagramUrl(url)),
      collector: (module) => module && module.collectFromPage,
      // Stories, account history and rate limits: popup/site-collectors.js.
      ownScan: true
    }),
    Object.freeze({
      name: "FapFolder",
      provider: "fapfolder",
      module: () => root.AnyDownloadFapFolder,
      matches: supportedBy,
      collector: (module) => root.AnyDownloadFapFolderCollector || module && module.collectFromPage,
      progress: true,
      limits: Object.freeze({
        maxPosts: 64,
        maxConcurrency: 3,
        maxDocumentBytes: 2000000,
        maxTotalDocumentBytes: 16000000,
        requestTimeoutMs: 8000
      }),
      success: "video"
    }),
    // Bunkr pages show thumbnails; the full files are resolved and signed
    // through the site's own download service, each with a lookup and a signing
    // request, so automatic rescans keep them until their links near expiry.
    Object.freeze({
      name: "Bunkr",
      provider: "bunkr",
      module: () => root.AnyDownloadBunkr,
      matches: supportedBy,
      collector: (module) => root.AnyDownloadBunkrCollector || module && module.collectFromPage,
      progress: true,
      limits: Object.freeze({ maxConcurrency: 6, maxDocumentBytes: 8000000, requestTimeoutMs: 10000 }),
      success: "any",
      // Only files of this very album or file page count: the list also holds
      // the website's other albums, whose links expired long ago.
      reusable({ images, url, sameRoute, now }) {
        const files = sameRoute ? fromProvider(images, "bunkr").filter((image) => sameBunkrPage(image.pageUrl, url)) : [];
        return files.length && bunkrLinksValidUntil(files) - now > BUNKR_REUSE_MIN_VALIDITY_MS ? files : [];
      }
    }),
    // A Picazor creator lists its files 24 to a page as thumbnails. The
    // collector reads every page of the listing and names the originals; an
    // automatic rescan of the same listing (its other pages included) keeps
    // what the last run found.
    Object.freeze({
      name: "Picazor",
      provider: "picazor",
      module: () => root.AnyDownloadPicazor,
      matches: supportedBy,
      collector: (module) => root.AnyDownloadPicazorCollector || module && module.collectFromPage,
      progress: true,
      limits: Object.freeze({ maxPages: 300, maxConcurrency: 4, maxDocumentBytes: 4000000, requestTimeoutMs: 15000 }),
      success: "any",
      reusable: ({ images, sameRoute }) => sameRoute ? fromProvider(images, "picazor") : [],
      tracked: true
    }),
    Object.freeze({
      name: "YouTube",
      provider: "youtube",
      module: () => root.AnyDownloadYouTube,
      // Only a page that plays one video; lists are ordinary pages.
      matches: (url, module) => Boolean(module && typeof module.isYouTubeUrl === "function" &&
        module.isYouTubeUrl(url) && youtubeVideoId(url)),
      collector: (module) => root.AnyDownloadYouTubeCollector || module && module.collectYouTubeMediaFromPage,
      limits: Object.freeze({
        includeVideoOnly: false,
        maxFormats: 24,
        maxResponses: 8,
        maxScripts: 160,
        maxScriptBytes: 4000000,
        maxTotalScriptBytes: 12000000,
        maxResponseBytes: 8000000,
        requestTimeoutMs: 8000
      }),
      success: "video",
      reusable({ images, url }) {
        const files = fromProvider(images, "youtube");
        const videoId = youtubeVideoId(url);
        return videoId && files.some((image) => image.videoId === videoId) ? files : [];
      }
    }),
    Object.freeze({
      name: "Telegram",
      provider: "telegram",
      module: () => root.AnyDownloadTelegram,
      matches: (url) => /^https:\/\/web\.telegram\.org\//i.test(url),
      collector: (module) => module && module.pageMedia,
      // Only the /k/ client can be read: popup/site-collectors.js.
      ownScan: true
    })
  ]);

  // The site whose collector reads `rawUrl`, or null for an ordinary page.
  function forUrl(rawUrl) {
    const url = String(rawUrl || "");
    for (const site of SITES) {
      try {
        if (site.matches(url, site.module())) {
          return site;
        }
      } catch (_error) {
        // An address a site's module cannot read is not one of its pages.
      }
    }
    return null;
  }

  function nameForUrl(url) {
    const site = forUrl(url);
    return site ? site.name : "";
  }

  function collectorOf(site) {
    const collector = site && site.collector(site.module());
    return typeof collector === "function" ? collector : null;
  }

  // Names what a site's collector reads from `url`: pages with the same key
  // hold the same files. "" when the site does not tell its pages apart.
  function routeKeyForUrl(site, url) {
    const module = site && site.module();
    return module && typeof module.routeKeyForUrl === "function" ? String(module.routeKeyForUrl(url) || "") : "";
  }

  // How a tracker checks `url` with its site's own collector, or null when it
  // can only read the media in the page's HTML.
  /** @returns {TrackedListing | null} */
  function trackedListing(url) {
    const site = forUrl(url);
    const module = site && site.tracked ? site.module() : null;
    const listing = module && module.trackedListing(String(url));
    return listing ? { site: site.name, ...listing, readPage: module.readListingPage } : null;
  }

  const api = Object.freeze({ collectorOf, forUrl, nameForUrl, routeKeyForUrl, SITES, trackedListing });
  root.AnyDownloadSites = api;
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
