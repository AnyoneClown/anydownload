(function attachAnyDownloadPicazor(root) {
  "use strict";

  // Picazor lists a creator's files 24 to a page (/uk/<creator>/page/2, ...),
  // as 300px thumbnails whose full-size original has the same address without
  // the size prefix. A video's thumbnail is its poster, <name>.mp4.jpg.
  const HOST_PATTERN = /^(?:www\.)?picazor\.com$/;
  const LOCALE_PATTERN = /^[a-z]{2}(?:-[a-z]{2,4})?$/;
  const SLUG_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,99}$/i;
  const SECTION_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
  // Sections of a creator that list no files of their own.
  const NON_LISTING_SECTIONS = new Set(["albums", "discuss", "reels", "page"]);

  // { locale, slug, section, album, page, item } of a creator page, or null.
  function routeForUrl(rawUrl) {
    try {
      const parsed = new URL(String(rawUrl || ""));
      const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
      if (parsed.protocol !== "https:" || !HOST_PATTERN.test(hostname)) {
        return null;
      }
      const segments = parsed.pathname.split("/").filter(Boolean).map((segment) => {
        try {
          return decodeURIComponent(segment);
        } catch (_error) {
          return "";
        }
      });
      let locale = "";
      if (segments.length && LOCALE_PATTERN.test(segments[0])) {
        // A bare locale is the home page, never a creator.
        locale = segments.shift();
      }
      const slug = segments.shift() || "";
      if (!SLUG_PATTERN.test(slug)) {
        return null;
      }
      const route = { locale, slug, section: "", album: "", page: 1, item: "" };
      if (segments.length >= 2 && segments[segments.length - 2] === "page") {
        const page = segments.pop();
        segments.pop();
        if (!/^\d{1,4}$/.test(page) || Number(page) < 1) {
          return null;
        }
        route.page = Number(page);
      }
      if (segments[0] === "albums") {
        if (segments.length !== 2 || !/^\d{1,9}$/.test(segments[1])) {
          return null;
        }
        route.album = segments[1];
        return route;
      }
      if (segments.length && SECTION_PATTERN.test(segments[0]) && !NON_LISTING_SECTIONS.has(segments[0])) {
        route.section = segments.shift();
      }
      if (segments.length === 1 && /^\d{1,9}$/.test(segments[0]) && route.page === 1) {
        route.item = segments[0];
        return route;
      }
      return segments.length ? null : route;
    } catch (_error) {
      return null;
    }
  }

  function isSupportedUrl(rawUrl) {
    return Boolean(routeForUrl(rawUrl));
  }

  // The same key for every page of one listing, so a live rescan of page 3
  // can reuse what a scan of page 1 found.
  function routeKeyForUrl(rawUrl) {
    const route = routeForUrl(rawUrl);
    if (!route) {
      return "";
    }
    const where = route.item ? `item:${route.item}` : route.album ? `album:${route.album}` : `list:${route.section}`;
    let search = "";
    try {
      search = new URL(String(rawUrl)).search;
    } catch (_error) {
      search = "";
    }
    return `picazor:${route.slug.toLowerCase()}:${where}${route.item ? "" : search}`;
  }

  // Orders of the same files, which are no use to a tracker, and the parts of a
  // creator's list. Like the list itself, the parts start with the newest file.
  const SORT_SECTIONS = new Set(["most-liked", "most-viewed", "oldest", "trending-week"]);
  const NEWEST_FIRST_SECTIONS = new Set(["", "images", "videos"]);
  // The site's own pages, which have the address of a creator.
  const SITE_PAGES = new Set([
    "blog", "categories", "collections", "community-guidelines", "dmca-policy", "donate", "forum", "help", "hot",
    "privacy-policy", "report-abuse", "search", "shorts", "tags", "terms-of-service", "top", "userposts", "welcome"
  ]);

  function listingPageUrl(rawUrl, route, page) {
    const path = [route.locale, route.slug, ...(route.album ? ["albums", route.album] : [route.section])]
      .filter(Boolean).map(encodeURIComponent).join("/");
    const parsed = new URL(rawUrl);
    return `${parsed.origin}/${path}${page > 1 ? `/page/${page}` : ""}${parsed.search}`;
  }

  // Marks that a link from elsewhere adds to an address, without changing what
  // the page lists.
  const TRACKING_PARAMETER =
    /^(?:utm_\w+|fbclid|gclid|dclid|gbraid|wbraid|msclkid|yclid|ttclid|twclid|igsh|igshid|mc_[ce]id|ref|ref_src)$/i;

  function withoutTrackingParameters(rawUrl) {
    const parsed = new URL(rawUrl);
    for (const name of Array.from(parsed.searchParams.keys())) {
      if (TRACKING_PARAMETER.test(name)) {
        parsed.searchParams.delete(name);
      }
    }
    return parsed.href;
  }

  // What a tracker of this address checks: the first page of the listing it
  // belongs to, and whether new files come first there. Null for the page of a
  // single file, which never gets another one, and for the site's own pages.
  function trackedListing(rawUrl) {
    const route = routeForUrl(rawUrl);
    if (!route || route.item || SITE_PAGES.has(route.slug.toLowerCase())) {
      return null;
    }
    const section = SORT_SECTIONS.has(route.section) ? "" : route.section;
    const address = withoutTrackingParameters(rawUrl);
    return {
      url: listingPageUrl(address, { ...route, section }, 1),
      newestFirst: !route.album && NEWEST_FIRST_SECTIONS.has(section) && !new URL(address).search
    };
  }

  // One page of a listing from its HTML, without any request: its files and
  // the address of the next page, or "". `listing` is false for something else
  // the site answered, such as the check page of its protection.
  async function readListingPage({ url, html }) {
    const route = routeForUrl(url);
    if (!route || route.item) {
      return { listing: false, items: [], nextUrl: "" };
    }
    const result = await collectFromPage({ pageUrl: url, pageHtml: String(html || "") });
    const lastPage = "lastPage" in result ? Number(result.lastPage) || 0 : 0;
    return {
      listing: lastPage > 0,
      items: result.images,
      nextUrl: route.page < lastPage ? listingPageUrl(url, route, route.page + 1) : ""
    };
  }

  // The full-size photo or the video that a thumbnail or poster of the site
  // stands for, as the collector lists it, or null. Requests nothing.
  async function fileForThumbnail(thumbnailUrl) {
    let pageUrl = "";
    try {
      pageUrl = new URL("/uploads", thumbnailUrl).href;
    } catch (_error) {
      return null;
    }
    return (await collectFromPage({ pageUrl, thumbnailUrl })).images[0] || null;
  }

  // Firefox serializes this function for browser.scripting.executeScript().
  // Keep every helper it needs inside the function body.
  //
  // The open page is read as it is; the listing's other pages are fetched
  // from the site, a few at a time, and read as text. Every file becomes its
  // full-size original: the thumbnail's address without its NNNpx_ prefix.
  // With `pageHtml` only that page is read, and nothing is requested. With
  // `thumbnailUrl` no page is read: the result is that thumbnail's file.
  async function collectFromPage(rawOptions) {
    "use strict";

    const options = rawOptions && typeof rawOptions === "object" ? rawOptions : {};

    function boundedInteger(value, fallback, minimum, maximum) {
      const number = Number(value);
      if (!Number.isFinite(number)) {
        return fallback;
      }
      return Math.min(maximum, Math.max(minimum, Math.floor(number)));
    }

    const settings = {
      maxItems: boundedInteger(options.maxItems, 5000, 1, 5000),
      maxPages: boundedInteger(options.maxPages, 300, 1, 1000),
      maxConcurrency: boundedInteger(options.maxConcurrency, 4, 1, 6),
      maxDocumentBytes: boundedInteger(options.maxDocumentBytes, 4000000, 16384, 8000000),
      maxPayloadLength: boundedInteger(options.maxPayloadLength, 2000000, 1024, 2000000),
      requestTimeoutMs: boundedInteger(options.requestTimeoutMs, 15000, 1000, 30000),
      retryDelayMs: boundedInteger(options.retryDelayMs, 2000, 1, 10000)
    };
    const givenHtml = typeof options.pageHtml === "string" ? options.pageHtml : null;
    // This many unread pages in a row mean the site refuses the requests.
    const maxFailuresInRow = 8;
    const maxPauseMs = 60000;
    const maxWaitMs = 120000;
    const hostPattern = /^(?:www\.)?picazor\.com$/;
    const localePattern = /^[a-z]{2}(?:-[a-z]{2,4})?$/;
    const slugPattern = /^[a-z0-9][a-z0-9_.-]{0,99}$/i;
    const sectionPattern = /^[a-z][a-z0-9-]{0,39}$/;
    const nonListingSections = new Set(["albums", "discuss", "reels", "page"]);
    const videoExtensions = new Set(["m4v", "mov", "mp4", "webm"]);
    const imageExtensions = new Set(["avif", "gif", "jpeg", "jpg", "png", "webp"]);
    const pageUrl = String(
      options.pageUrl ||
      (typeof location === "object" && location && location.href) ||
      ""
    ).slice(0, 16384);
    const pageDocument = typeof document === "object" && document ? document : null;
    const pageTitle = String(
      options.pageTitle || pageDocument && pageDocument.title || "Picazor"
    ).slice(0, 300);
    const warnings = new Set();
    const progressKey = typeof options.progressKey === "string" &&
      /^[A-Za-z][A-Za-z0-9]{23,63}$/.test(options.progressKey) ? options.progressKey : "";
    let progress = null;
    const activeControllers = new Set();
    if (progressKey) {
      try {
        progress = {
          found: new Map(),
          stopped: false,
          stop() {
            progress.stopped = true;
            for (const controller of activeControllers) {
              try {
                controller.abort();
              } catch (_error) {
                // A finished request no longer accepts an abort.
              }
            }
            activeControllers.clear();
          }
        };
        Object.defineProperty(globalThis, progressKey, {
          value: progress, configurable: true, enumerable: false, writable: false
        });
      } catch (_error) {
        progress = null;
      }
    }
    const stopRequested = () => Boolean(progress && progress.stopped === true);

    function releaseProgress() {
      if (progress) {
        try {
          delete globalThis[progressKey];
        } catch (_error) {
          // The slot holds only this run's results and goes with the page.
        }
      }
    }

    function parseRoute(rawUrl) {
      try {
        const parsed = new URL(String(rawUrl || ""));
        const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
        if (parsed.protocol !== "https:" || !hostPattern.test(hostname)) {
          return null;
        }
        const segments = parsed.pathname.split("/").filter(Boolean).map((segment) => {
          try {
            return decodeURIComponent(segment);
          } catch (_error) {
            return "";
          }
        });
        let locale = "";
        if (segments.length && localePattern.test(segments[0])) {
          locale = segments.shift();
        }
        const slug = segments.shift() || "";
        if (!slugPattern.test(slug)) {
          return null;
        }
        const route = { origin: parsed.origin, search: parsed.search, locale, slug, section: "", album: "", page: 1, item: "" };
        if (segments.length >= 2 && segments[segments.length - 2] === "page") {
          const page = segments.pop();
          segments.pop();
          if (!/^\d{1,4}$/.test(page) || Number(page) < 1) {
            return null;
          }
          route.page = Number(page);
        }
        if (segments[0] === "albums") {
          if (segments.length !== 2 || !/^\d{1,9}$/.test(segments[1])) {
            return null;
          }
          route.album = segments[1];
          return route;
        }
        if (segments.length && sectionPattern.test(segments[0]) && !nonListingSections.has(segments[0])) {
          route.section = segments.shift();
        }
        if (segments.length === 1 && /^\d{1,9}$/.test(segments[0]) && route.page === 1) {
          route.item = segments[0];
          return route;
        }
        return segments.length ? null : route;
      } catch (_error) {
        return null;
      }
    }

    const route = parseRoute(pageUrl);
    if (!route) {
      releaseProgress();
      return { handled: false, pageUrl, pageTitle, embeddedFrameCount: 0, images: [], warnings: [] };
    }
    const prefix = `${route.locale ? `/${encodeURIComponent(route.locale)}` : ""}/${encodeURIComponent(route.slug)}`;
    const listingPath = route.album
      ? `${prefix}/albums/${route.album}`
      : `${prefix}${route.section ? `/${route.section}` : ""}`;

    function decodeEntities(value) {
      return String(value || "").replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos|#39);/gi, (entity, name) => {
        const lower = name.toLowerCase();
        if (lower === "amp") return "&";
        if (lower === "lt") return "<";
        if (lower === "gt") return ">";
        if (lower === "quot") return "\"";
        if (lower === "apos" || lower === "#39") return "'";
        const code = lower.startsWith("#x") ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10);
        try {
          return String.fromCodePoint(code);
        } catch (_error) {
          return entity;
        }
      });
    }

    // The attributes of one start tag, such as `<img class="a" src="b">`.
    function attributesOf(tag) {
      const attributes = new Map();
      const pattern = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      const body = tag.replace(/^<[a-zA-Z][^\s/>]*/, "").replace(/\/?>$/, "");
      let match;
      while ((match = pattern.exec(body))) {
        const name = match[1].toLowerCase();
        if (!attributes.has(name)) {
          attributes.set(name, decodeEntities(match[2] ?? match[3] ?? match[4] ?? ""));
        }
      }
      return attributes;
    }

    function sameSiteUrl(rawUrl) {
      try {
        const parsed = new URL(String(rawUrl || ""), route.origin);
        return parsed.origin === route.origin ? parsed : null;
      } catch (_error) {
        return null;
      }
    }

    function extensionOf(name) {
      const match = String(name || "").match(/\.([A-Za-z0-9]{2,5})$/);
      return match ? match[1].toLowerCase() : "";
    }

    // The full-size file of a thumbnail under /uploads/, or null.
    function originalOf(thumbnailUrl) {
      const parsed = sameSiteUrl(thumbnailUrl);
      if (!parsed || !parsed.pathname.startsWith("/uploads/")) {
        return null;
      }
      const slash = parsed.pathname.lastIndexOf("/");
      const directory = parsed.pathname.slice(0, slash + 1);
      let name = parsed.pathname.slice(slash + 1).replace(/^\d{2,4}px_/, "");
      let mediaType = "";
      const poster = name.match(/^(.+\.([A-Za-z0-9]{2,5}))\.(?:jpe?g|png|webp)$/i);
      if (poster && videoExtensions.has(poster[2].toLowerCase())) {
        name = poster[1];
        mediaType = "video";
      } else if (imageExtensions.has(extensionOf(name))) {
        mediaType = "image";
      } else if (videoExtensions.has(extensionOf(name))) {
        mediaType = "video";
      }
      if (!mediaType || !name) {
        return null;
      }
      let filename = name;
      try {
        filename = decodeURIComponent(name);
      } catch (_error) {
        filename = name;
      }
      const extension = extensionOf(name);
      return {
        url: `${route.origin}${directory}${name}`,
        filename,
        mediaType,
        mimeType: mediaType === "video"
          ? extension === "webm" ? "video/webm" : extension === "mov" ? "video/quicktime" : "video/mp4"
          : extension === "jpg" ? "image/jpeg" : `image/${extension}`
      };
    }

    // The links to this creator's files, as <a href=".../870"><img src="..."></a>.
    function itemsOf(html) {
      const items = [];
      const anchorPattern = /<a\b[^>]*>[\s\S]*?<\/a>/gi;
      // The page may carry another locale than its links, or none.
      const itemPath = new RegExp(
        `^(?:/[a-z]{2}(?:-[a-z]{2,4})?)?/${route.slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}` +
        "(?:/(?!albums/)[a-z][a-z0-9-]{0,39})?/(\\d{1,9})/?$",
        "i"
      );
      let match;
      while ((match = anchorPattern.exec(html)) && items.length < 1000) {
        const anchor = match[0];
        const startTag = anchor.slice(0, anchor.indexOf(">") + 1);
        const link = sameSiteUrl(attributesOf(startTag).get("href"));
        let linkPath = link ? link.pathname : "";
        try {
          linkPath = decodeURI(linkPath);
        } catch (_error) {
          // An undecodable path is compared as written.
        }
        const id = link ? (linkPath.match(itemPath) || [])[1] : "";
        if (!id) {
          continue;
        }
        const imgPattern = /<img\b[^>]*>/gi;
        let image;
        while ((image = imgPattern.exec(anchor))) {
          const attributes = attributesOf(image[0]);
          const source = attributes.get("src") || attributes.get("data-src") || "";
          const original = originalOf(source);
          if (original) {
            const thumbnail = sameSiteUrl(source);
            items.push(Object.assign(original, {
              id,
              previewUrl: thumbnail ? thumbnail.href.slice(0, 4096) : "",
              alt: String(attributes.get("alt") || "").trim().slice(0, 300),
              sourcePostUrl: link.href.slice(0, 4096)
            }));
            break;
          }
        }
      }
      return items;
    }

    function lastPageOf(html) {
      let last = 1;
      for (const match of html.matchAll(/\bdata-page-number\s*=\s*["']?(\d{1,4})/gi)) {
        last = Math.max(last, Number(match[1]));
      }
      const listing = listingPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      for (const match of html.matchAll(new RegExp(`href="${listing}/page/(\\d{1,4})[?"]`, "gi"))) {
        last = Math.max(last, Number(match[1]));
      }
      return last;
    }

    // Whether this is a page of the listing that says it ends before `page`:
    // files were removed since the page count was read.
    function endsBefore(html, page) {
      return /\bdata-page-number\s*=/i.test(html) && lastPageOf(html) < page;
    }

    function metaContent(html, property) {
      for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
        const attributes = attributesOf(match[0]);
        if ((attributes.get("property") || attributes.get("name")) === property) {
          return attributes.get("content") || "";
        }
      }
      return "";
    }

    function documentHtml() {
      if (givenHtml !== null) {
        return givenHtml.length <= settings.maxDocumentBytes * 2 ? givenHtml : "";
      }
      try {
        const element = pageDocument && pageDocument.documentElement;
        const html = element ? String(element.outerHTML || "") : "";
        return html.length <= settings.maxDocumentBytes * 2 ? html : "";
      } catch (_error) {
        return "";
      }
    }

    async function readBoundedText(response, limit) {
      const tooLarge = () => new Error("The response exceeded its size limit.");
      if (!response.body || typeof response.body.getReader !== "function" || typeof TextDecoder !== "function") {
        const text = await response.text();
        if (text.length > limit) throw tooLarge();
        return text;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let size = 0;
      let text = "";
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.byteLength;
          if (size > limit) throw tooLarge();
          text += decoder.decode(chunk.value, { stream: true });
        }
      } catch (error) {
        await reader.cancel().catch(() => undefined);
        throw error;
      }
      return text + decoder.decode();
    }

    // Retry-After holds seconds or a date.
    function retryAfterOf(response) {
      const value = response && response.headers && response.headers.get("retry-after") || "";
      const delay = /^\s*\d+\s*$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
      return delay > 0 ? delay : 0;
    }

    async function fetchPage(url) {
      if (typeof fetch !== "function") {
        throw new Error("fetch is unavailable");
      }
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), settings.requestTimeoutMs) : null;
      if (controller) activeControllers.add(controller);
      try {
        const response = await fetch(url, {
          method: "GET",
          credentials: "include",
          headers: { Accept: "text/html" },
          signal: controller ? controller.signal : undefined
        });
        if (!response || !response.ok) {
          throw Object.assign(new Error(`HTTP ${response ? response.status : 0}`), {
            gone: Boolean(response) && (response.status === 404 || response.status === 410),
            retryAfterMs: retryAfterOf(response)
          });
        }
        const declared = Number(response.headers && response.headers.get("content-length"));
        if (Number.isFinite(declared) && declared > settings.maxDocumentBytes) {
          throw new Error("The response exceeded its size limit.");
        }
        return await readBoundedText(response, settings.maxDocumentBytes);
      } finally {
        if (controller) activeControllers.delete(controller);
        if (timer !== null) clearTimeout(timer);
      }
    }

    const found = new Map();
    let payloadLength = 0;
    let itemLimitReached = false;
    let payloadLimitReached = false;
    // The page count of the page given as `pageHtml`; 0 when it lists no files.
    let listedPages = 0;

    function recordFor(item) {
      return {
        url: item.url,
        previewUrl: item.previewUrl,
        filename: item.filename,
        alt: item.alt || item.filename,
        width: 0,
        height: 0,
        mimeType: item.mimeType,
        mediaType: item.mediaType,
        kinds: [item.mediaType === "video" ? "Picazor video" : "Picazor photo"],
        identityKey: `picazor:${new URL(item.url).pathname}`,
        sourceProvider: "picazor",
        sourcePostUrl: item.sourcePostUrl
      };
    }

    function addRecord(record) {
      if (found.has(record.identityKey)) {
        return;
      }
      if (found.size >= settings.maxItems) {
        itemLimitReached = true;
        return;
      }
      const addedLength = record.url.length + String(record.previewUrl || "").length;
      if (payloadLength + addedLength > settings.maxPayloadLength) {
        payloadLimitReached = true;
        return;
      }
      payloadLength += addedLength;
      found.set(record.identityKey, record);
    }

    function collectItem() {
      const html = documentHtml();
      const candidates = [metaContent(html, "og:video"), metaContent(html, "og:image")];
      for (const candidate of candidates) {
        const original = originalOf(candidate);
        if (original) {
          addRecord(recordFor(Object.assign(original, {
            id: route.item,
            previewUrl: "",
            alt: pageTitle,
            sourcePostUrl: pageUrl
          })));
          return true;
        }
      }
      return false;
    }

    async function collectListing() {
      const pageUrlFor = (page) => `${route.origin}${listingPath}${page > 1 ? `/page/${page}` : ""}${route.search}`;
      const current = documentHtml();
      const pages = new Map();
      const currentItems = itemsOf(current);
      if (currentItems.length) {
        pages.set(route.page, currentItems);
      }
      let lastPage = Math.min(settings.maxPages, Math.max(route.page, lastPageOf(current)));
      if (givenHtml !== null) {
        currentItems.forEach((item) => addRecord(recordFor(item)));
        listedPages = currentItems.length || endsBefore(current, route.page) ? lastPageOf(current) : 0;
        return currentItems.length > 0;
      }
      if (!currentItems.length && route.page === 1) {
        // Not a page of files (a search, a ranking, a site page).
        return false;
      }
      const publish = (items) => {
        if (!progress) return;
        for (const item of items) {
          if (progress.found.size >= settings.maxItems) return;
          const record = recordFor(item);
          progress.found.set(record.url, record);
        }
      };
      publish(currentItems);
      // Pages beyond the item limit are not asked for.
      const listed = new Set(currentItems.map((item) => item.url));

      // Pages that do not exist are asked for once; the other unread ones are
      // asked for again after a pause.
      const gone = new Set();
      let retryAfterMs = 0;
      async function readPages(concurrency, failuresAllowed) {
        const asked = new Set();
        let next = 1;
        let failuresInRow = 0;
        const takePage = () => {
          while (next <= lastPage && (pages.has(next) || gone.has(next) || asked.has(next))) next += 1;
          if (next > lastPage || listed.size >= settings.maxItems || failuresInRow >= failuresAllowed ||
            stopRequested()) return 0;
          asked.add(next);
          return next;
        };
        const worker = async () => {
          for (let page = takePage(); page; page = takePage()) {
            try {
              const html = await fetchPage(pageUrlFor(page));
              const items = itemsOf(html);
              if (!items.length && !endsBefore(html, page)) {
                // A check page of the site's protection answers 200 as well.
                throw new Error("The page lists no files.");
              }
              pages.set(page, items);
              items.forEach((item) => listed.add(item.url));
              failuresInRow = 0;
              lastPage = Math.min(settings.maxPages, Math.max(lastPage, lastPageOf(html)));
              publish(items);
            } catch (error) {
              if (stopRequested()) return;
              failuresInRow += 1;
              if (error && error.gone) gone.add(page);
              retryAfterMs = Math.max(retryAfterMs, error && error.retryAfterMs || 0);
            }
          }
        };
        await Promise.all(Array.from({ length: concurrency }, () => worker()));
        return failuresInRow >= failuresAllowed;
      }
      // Waits before the next pass, unless the user stops the collection or all
      // pauses together would take longer than maxWaitMs.
      let waitedMs = 0;
      async function pause() {
        const delay = Math.min(maxPauseMs, Math.max(settings.retryDelayMs, retryAfterMs));
        retryAfterMs = 0;
        waitedMs += delay;
        if (waitedMs > maxWaitMs) return false;
        const resumeAt = Date.now() + delay;
        while (Date.now() < resumeAt && !stopRequested()) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(200, Math.max(1, resumeAt - Date.now()))));
        }
        return !stopRequested();
      }
      const unreadPages = () => {
        let count = 0;
        for (let page = 1; page <= lastPage; page += 1) {
          if (!pages.has(page)) count += 1;
        }
        return count;
      };
      let refused = await readPages(settings.maxConcurrency, maxFailuresInRow);
      // A site that limits its visitors answers again after a pause: go on for
      // as long as a pass reads at least one more page.
      let progressed = true;
      while (progressed && listed.size < settings.maxItems && unreadPages() > gone.size && !stopRequested() &&
        await pause()) {
        const before = pages.size;
        refused = await readPages(Math.min(2, settings.maxConcurrency), 3);
        progressed = pages.size > before;
      }
      // The listing got shorter: pages past its new end are not missing.
      while (lastPage > 1 && gone.has(lastPage)) {
        gone.delete(lastPage);
        lastPage -= 1;
      }
      if (listed.size >= settings.maxItems && unreadPages()) itemLimitReached = true;

      for (const page of Array.from(pages.keys()).sort((a, b) => a - b)) {
        for (const item of pages.get(page)) {
          addRecord(recordFor(item));
        }
      }
      const unread = stopRequested() || listed.size >= settings.maxItems ? 0 : unreadPages();
      if (unread) {
        warnings.add(unread === 1
          ? "1 Picazor page could not be read; its files are missing."
          : `${unread.toLocaleString()} Picazor pages could not be read; their files are missing.`);
        if (refused) {
          warnings.add("Picazor stopped answering. Reload the page in its tab, wait until it opens, then open AnyDownload again.");
        }
      }
      if (lastPage >= settings.maxPages && lastPageOf(current) > settings.maxPages) {
        warnings.add(`Picazor collection stopped at the ${settings.maxPages.toLocaleString()}-page safety limit.`);
      }
      return pages.size > 0;
    }

    if (typeof options.thumbnailUrl === "string") {
      const original = originalOf(options.thumbnailUrl);
      if (original) {
        addRecord(recordFor(Object.assign(original, { previewUrl: options.thumbnailUrl, alt: "", sourcePostUrl: "" })));
      }
      return { handled: found.size > 0, pageUrl, pageTitle, embeddedFrameCount: 0, images: Array.from(found.values()), warnings: [] };
    }

    let handled = false;
    try {
      handled = route.item ? collectItem() : await collectListing();
    } catch (_error) {
      handled = false;
    }
    if (itemLimitReached) {
      warnings.add(`Picazor collection reached the ${settings.maxItems.toLocaleString()}-item safety limit.`);
    }
    if (payloadLimitReached) {
      warnings.add("Some Picazor files were skipped because their combined URL data exceeded the 2 MB safety limit.");
    }
    releaseProgress();
    return {
      handled: handled && found.size > 0,
      pageUrl,
      pageTitle,
      embeddedFrameCount: 0,
      images: Array.from(found.values()),
      warnings: Array.from(warnings).slice(0, 12),
      stopped: stopRequested(),
      ...(givenHtml === null ? {} : { lastPage: listedPages })
    };
  }

  const api = Object.freeze({
    collectFromPage,
    fileForThumbnail,
    isSupportedUrl,
    readListingPage,
    routeKeyForUrl,
    trackedListing
  });
  root.AnyDownloadPicazor = api;
  root.AnyDownloadPicazorCollector = collectFromPage;
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
