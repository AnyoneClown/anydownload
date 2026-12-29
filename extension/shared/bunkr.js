(function attachAnyDownloadBunkr(root) {
  "use strict";

  // Bunkr serves the same albums from many mirror domains (bunkr.cr, bunkr.si,
  // bunkr.ph, bunkrr.su, ...). Only the bare or www host is a page host.
  const HOST_PATTERN = /^(?:www\.)?bunkrr*\.[a-z]{2,12}$/;
  const ROUTE_KINDS = new Map([["a", "album"], ["f", "file"], ["i", "file"], ["v", "file"]]);

  function routeForUrl(rawUrl) {
    try {
      const parsed = new URL(String(rawUrl || ""));
      const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
      if (parsed.protocol !== "https:" || !HOST_PATTERN.test(hostname)) {
        return null;
      }
      const segments = parsed.pathname.split("/").filter(Boolean);
      const kind = segments.length === 2 ? ROUTE_KINDS.get(segments[0].toLowerCase()) : "";
      if (kind && /^[A-Za-z0-9_-]{1,64}$/.test(segments[1])) {
        return { kind, id: segments[1] };
      }
    } catch (_error) {
      // Unsupported URLs do not receive site-specific collection.
    }
    return null;
  }

  function isSupportedUrl(rawUrl) {
    return Boolean(routeForUrl(rawUrl));
  }

  function routeKeyForUrl(rawUrl) {
    const route = routeForUrl(rawUrl);
    return route ? `bunkr:${route.kind}:${route.id}` : "";
  }

  // Firefox serializes this function for browser.scripting.executeScript().
  // Keep every helper it needs inside the function body.
  //
  // A Bunkr page shows thumbnails only. The full file lives on a storage host
  // that the site's own API names, and the storage host serves it only with a
  // short-lived token from the site's signing service, exactly as the site's
  // download button does. Album lists come from the album's advanced view,
  // which lists every file of the album in one page.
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
      maxConcurrency: boundedInteger(options.maxConcurrency, 6, 1, 8),
      maxDocumentBytes: boundedInteger(options.maxDocumentBytes, 8000000, 16384, 16000000),
      maxPayloadLength: boundedInteger(options.maxPayloadLength, 2000000, 1024, 2000000),
      requestTimeoutMs: boundedInteger(options.requestTimeoutMs, 10000, 1000, 20000),
      retryDelayMs: boundedInteger(options.retryDelayMs, 5000, 1, 30000)
    };
    // This many refusals in a row mean the service refuses the requests; this
    // many missing files in a row, that its answers changed.
    const maxRefusedInRow = 12;
    const maxMissingInRow = 100;
    const maxPauseMs = 60000;
    const maxWaitMs = 120000;
    const API_URL = "https://dl.bunkr.cr/api/_001_v2";
    // The signing service can move, and its old address then refuses every file.
    // Bunkr's file pages name the current address; this one (December 2026) is
    // for a page that names none.
    let signUrl = "https://sign-1sze5u7f.cdn.cr/sign";
    const hostPattern = /^(?:www\.)?bunkrr*\.[a-z]{2,12}$/;
    const videoExtensions = new Set(["m4v", "mkv", "mov", "mp4", "ogv", "webm"]);
    const imageExtensions = new Set(["avif", "bmp", "gif", "jpeg", "jpg", "png", "webp"]);
    const pageUrl = String(
      options.pageUrl ||
      (typeof location === "object" && location && location.href) ||
      ""
    ).slice(0, 16384);
    const pageDocument = typeof document === "object" && document ? document : null;
    const pageTitle = String(
      options.pageTitle || pageDocument && pageDocument.title || "Bunkr"
    ).slice(0, 300);
    const warnings = new Set();
    const found = new Map();
    // Files resolved so far, read by the popup from a slot named by its random
    // key while the run works; `stopped` ends the run early.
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
    let payloadLength = 0;
    let itemLimitReached = false;
    let payloadLimitReached = false;

    function releaseProgress() {
      if (progress) {
        try {
          delete globalThis[progressKey];
        } catch (_error) {
          // The slot holds only this run's results and goes with the page.
        }
      }
    }

    function supportedRoute(rawUrl) {
      try {
        const parsed = new URL(String(rawUrl || ""));
        const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
        if (parsed.protocol !== "https:" || !hostPattern.test(hostname)) {
          return null;
        }
        const segments = parsed.pathname.split("/").filter(Boolean);
        const prefix = segments.length === 2 ? segments[0].toLowerCase() : "";
        const kind = prefix === "a" ? "album" : ["f", "i", "v"].includes(prefix) ? "file" : "";
        if (kind && /^[A-Za-z0-9_-]{1,64}$/.test(segments[1])) {
          return { kind, id: segments[1], origin: parsed.origin };
        }
      } catch (_error) {
        return null;
      }
      return null;
    }

    const route = supportedRoute(pageUrl);
    if (!route) {
      releaseProgress();
      return { handled: false, pageUrl, pageTitle, embeddedFrameCount: 0, images: [], warnings: [] };
    }

    function safeText(value, maximum) {
      return typeof value === "string" ? value.trim().slice(0, maximum || 500) : "";
    }

    function httpsUrl(rawUrl) {
      try {
        const parsed = new URL(String(rawUrl || ""));
        return parsed.protocol === "https:" ? parsed : null;
      } catch (_error) {
        return null;
      }
    }

    function extensionOf(name) {
      const match = String(name || "").match(/\.([A-Za-z0-9]{2,5})$/);
      return match ? match[1].toLowerCase() : "";
    }

    function mediaTypeFor(file) {
      const type = String(file.type || "").toLowerCase();
      const extension = extensionOf(file.name) || extensionOf(file.original);
      if (type.startsWith("video/") || file.category === "video" || videoExtensions.has(extension)) {
        return "video";
      }
      if (type.startsWith("image/") || file.category === "image" || imageExtensions.has(extension)) {
        return "image";
      }
      return "";
    }

    // Reads `window.albumFiles = [{ key: value, ... }, ...]` from the album's
    // advanced view. The keys are bare words and the values are numbers or
    // double-quoted strings, so the list is read token by token rather than
    // evaluated.
    function parseAlbumFiles(text) {
      const source = String(text || "");
      const start = source.search(/window\.albumFiles\s*=\s*\[/);
      if (start < 0) {
        return null;
      }
      const files = [];
      let index = source.indexOf("[", start) + 1;
      let current = null;
      let key = "";
      const stringPattern = /"(?:[^"\\\r\n]|\\.)*"/y;
      const numberPattern = /-?\d+(?:\.\d+)?/y;
      const literalPattern = /(?:null|true|false|undefined)\b/y;
      const keyPattern = /([A-Za-z_$][\w$]*)\s*:/y;
      while (index < source.length && files.length < settings.maxItems + 1) {
        const character = source[index];
        if (/\s|,/.test(character)) {
          index += 1;
          continue;
        }
        if (character === "]" && !current) {
          return files;
        }
        if (character === "{" && !current) {
          current = {};
          index += 1;
          continue;
        }
        if (character === "}" && current) {
          files.push(current);
          current = null;
          index += 1;
          continue;
        }
        if (!current) {
          albumListCut = true;
          return files;
        }
        if (!key) {
          keyPattern.lastIndex = index;
          const match = keyPattern.exec(source);
          if (!match) {
            albumListCut = true;
            return files;
          }
          key = match[1];
          index = keyPattern.lastIndex;
          continue;
        }
        stringPattern.lastIndex = index;
        numberPattern.lastIndex = index;
        const stringMatch = stringPattern.exec(source);
        if (stringMatch) {
          try {
            // Go templates escape quotes and markup as \xHH, which JSON lacks.
            current[key] = JSON.parse(stringMatch[0]
              .replace(/\\x([0-9A-Fa-f]{2})/g, "\\u00$1")
              .replace(/\\'/g, "'"));
          } catch (_error) {
            current[key] = "";
          }
          index = stringPattern.lastIndex;
        } else {
          const numberMatch = numberPattern.exec(source);
          literalPattern.lastIndex = index;
          if (numberMatch) {
            current[key] = Number(numberMatch[0]);
            index = numberPattern.lastIndex;
          } else if (literalPattern.test(source)) {
            index = literalPattern.lastIndex;
          } else {
            albumListCut = true;
            return files;
          }
        }
        key = "";
      }
      return files;
    }

    function normalizedFile(raw) {
      if (!raw || typeof raw !== "object") {
        return null;
      }
      const id = /^\d{1,15}$/.test(String(raw.id)) ? String(raw.id) : "";
      const name = safeText(raw.name, 500);
      const slug = /^[A-Za-z0-9_-]{1,64}$/.test(String(raw.slug || "")) ? String(raw.slug) : "";
      if (!id || !name || name.includes("/") || !slug) {
        return null;
      }
      const thumbnail = httpsUrl(raw.thumbnail);
      const file = {
        id,
        name,
        slug,
        original: safeText(raw.original, 500) || name,
        type: safeText(raw.type, 100).toLowerCase(),
        category: safeText(raw.extension, 20).toLowerCase(),
        thumbnail: thumbnail ? thumbnail.href.slice(0, 4096) : ""
      };
      file.mediaType = mediaTypeFor(file);
      return file;
    }

    // A body without a length is read only up to the limit, then cancelled.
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

    // Retry-After holds seconds or a date. Another host's answer shows it only
    // if that host exposes the header.
    function retryAfterOf(response) {
      const value = response && response.headers && response.headers.get("retry-after") || "";
      const delay = /^\s*\d+\s*$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
      return delay > 0 ? delay : 0;
    }

    async function boundedFetch(url, init, readAs) {
      if (typeof fetch !== "function") {
        throw new Error("fetch is unavailable");
      }
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), settings.requestTimeoutMs) : null;
      if (controller) activeControllers.add(controller);
      try {
        const response = await fetch(url, Object.assign({}, init, {
          signal: controller ? controller.signal : undefined
        }));
        if (!response || !response.ok) {
          const status = response ? response.status : 0;
          throw Object.assign(new Error(`HTTP ${status}`), {
            fileMissing: status >= 400 && status < 500 && ![403, 408, 429].includes(status),
            retryAfterMs: retryAfterOf(response)
          });
        }
        const declared = Number(response.headers && response.headers.get("content-length"));
        if (Number.isFinite(declared) && declared > settings.maxDocumentBytes) {
          throw new Error("The response exceeded its size limit.");
        }
        const text = await readBoundedText(response, settings.maxDocumentBytes);
        return readAs === "json" ? JSON.parse(text) : text;
      } finally {
        if (controller) activeControllers.delete(controller);
        if (timer !== null) clearTimeout(timer);
      }
    }

    // { host, path } of the stored file, as the site's download page reads it.
    async function storageLocation(file) {
      const meta = await boundedFetch(API_URL, {
        method: "POST",
        credentials: "omit",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: file.id })
      }, "json");
      const host = httpsUrl(meta && meta.mediafiles);
      const path = safeText(meta && meta.path, 2000);
      if (!host || host.pathname.length > 1 || !path.startsWith("/") || path.startsWith("//")) {
        throw Object.assign(new Error("Bunkr did not name the file's storage location."), { fileMissing: true });
      }
      return { host: host.origin, path };
    }

    // Takes the signing service's address from a file page's script, where the
    // site's own code reads it: `var signUrl = "https://.../sign";`.
    function readSignUrl(text) {
      const match = String(text || "").match(/\b(?:signUrl|SIGN_SERVICE_URL)\s*=\s*(["'])(https:[^"'\s]{1,300})\1/);
      const parsed = match && httpsUrl(match[2].replace(/\\\//g, "/"));
      if (!parsed || parsed.username || parsed.password || parsed.port) {
        return false;
      }
      signUrl = `${parsed.origin}${parsed.pathname}`;
      return true;
    }

    // An album page does not name the signing service, so the page of one of its
    // files is read for it. A file whose page is gone leaves it to the next.
    async function findSignUrl(files) {
      for (const file of files.slice(0, 3)) {
        if (stopRequested()) return;
        try {
          const page = await boundedFetch(`${route.origin}/f/${file.slug}`, {
            method: "GET",
            credentials: "include",
            headers: { Accept: "text/html" }
          }, "text");
          if (readSignUrl(page)) return;
        } catch (_error) {
          // The next file's page names the same address.
        }
      }
    }

    async function signedUrl(host, path) {
      const url = new URL(path, host);
      let decodedPath = url.pathname;
      try {
        decodedPath = decodeURIComponent(url.pathname);
      } catch (_error) {
        // An undecodable path is signed as written.
      }
      const signature = await boundedFetch(`${signUrl}?path=${encodeURIComponent(decodedPath)}`, {
        method: "GET",
        credentials: "omit"
      }, "json");
      const token = safeText(signature && signature.token, 200);
      const expires = Number(signature && signature.ex);
      if (!/^[A-Za-z0-9_-]{8,200}$/.test(token) || !Number.isFinite(expires) || expires <= 0) {
        throw Object.assign(new Error("Bunkr did not sign the file's address."), { fileMissing: true });
      }
      url.searchParams.set("token", token);
      url.searchParams.set("ex", String(Math.floor(expires)));
      return url.href;
    }

    function recordFor(file, url) {
      return {
        url,
        previewUrl: file.thumbnail,
        filename: file.original,
        alt: file.original,
        width: 0,
        height: 0,
        mimeType: file.type,
        mediaType: file.mediaType,
        kinds: [route.kind === "album" ? "Bunkr album file" : "Bunkr file"],
        identityKey: `bunkr:${file.slug}`,
        sourceProvider: "bunkr",
        sourcePostUrl: `${route.origin}/f/${file.slug}`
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

    function scriptsText(doc) {
      try {
        return Array.from(doc.querySelectorAll("script:not([src])"))
          .map((script) => String(script.textContent || ""))
          .filter((text) => text.length <= settings.maxDocumentBytes)
          .join("\n");
      } catch (_error) {
        return "";
      }
    }

    function metaContent(doc, property) {
      try {
        const element = doc.querySelector(`meta[property="${property}"]`);
        return safeText(element && element.getAttribute("content"), 4096);
      } catch (_error) {
        return "";
      }
    }

    // The storage server of a thumbnail, as in
    // https://static.scdn.st/<server>/thumbs/<name>.png. Files that share it
    // share their storage host.
    function thumbnailServer(file) {
      const match = file.thumbnail.match(/^https:\/\/[^/]+\/([A-Za-z0-9-]{8,64})\/thumbs\//);
      return match ? match[1] : "";
    }

    let albumListCut = false;
    async function collectAlbum() {
      let files = parseAlbumFiles(scriptsText(pageDocument));
      if (!files || !files.length) {
        const albumUrl = new URL(`/a/${route.id}`, route.origin);
        albumUrl.searchParams.set("advanced", "1");
        try {
          files = parseAlbumFiles(await boundedFetch(albumUrl.href, {
            method: "GET",
            credentials: "include",
            headers: { Accept: "text/html" }
          }, "text"));
        } catch (_error) {
          files = null;
        }
      }
      if (!files) {
        warnings.add("Bunkr did not list this album's files; the visible thumbnails were scanned instead.");
        return false;
      }
      if (albumListCut) {
        warnings.add("Bunkr's list of this album could not be read to its end; some files may be missing.");
      }
      const all = files.map(normalizedFile).filter(Boolean);
      const media = all.filter((file) => file.mediaType);
      const skipped = all.length - media.length;
      if (skipped) {
        warnings.add(`${skipped.toLocaleString()} Bunkr file${skipped === 1 ? " is" : "s are"} neither a photo nor a video and ${skipped === 1 ? "was" : "were"} skipped.`);
      }
      if (media.length > settings.maxItems) {
        itemLimitReached = true;
      }
      const queue = media.slice(0, settings.maxItems);
      if (!queue.length) {
        if (!skipped) warnings.add("This Bunkr album has no files.");
        return true;
      }

      // One storage host per thumbnail server, checked on its first and last
      // file; a server whose two answers differ is looked up file by file.
      const groups = new Map();
      for (const file of queue) {
        const server = thumbnailServer(file) || `file:${file.id}`;
        if (!groups.has(server)) groups.set(server, []);
        groups.get(server).push(file);
      }
      const hostForServer = new Map();
      const locationForFile = new Map();
      const serverEntries = Array.from(groups.entries());
      let serverCursor = 0;
      async function serverWorker() {
        while (serverCursor < serverEntries.length && !stopRequested()) {
          const [server, members] = serverEntries[serverCursor];
          serverCursor += 1;
          const samples = members.length > 1 ? [members[0], members[members.length - 1]] : [members[0]];
          try {
            const answers = await Promise.all(samples.map(storageLocation));
            samples.forEach((file, index) => locationForFile.set(file.id, answers[index]));
            const prefixes = answers.map((answer, index) => {
              const suffix = `/${samples[index].name}`;
              return answer.path.endsWith(suffix) ? answer.path.slice(0, -suffix.length) : null;
            });
            if (answers.every((answer) => answer.host === answers[0].host) &&
              prefixes.every((prefix) => prefix !== null && prefix === prefixes[0])) {
              hostForServer.set(server, { host: answers[0].host, prefix: prefixes[0] });
            }
          } catch (_error) {
            // Its files are looked up one by one.
          }
        }
      }
      await Promise.all([findSignUrl(queue)].concat(Array.from(
        { length: Math.min(settings.maxConcurrency, serverEntries.length) },
        () => serverWorker()
      )));

      // Results are kept in album order; the popup sees each one at once.
      const resolved = new Array(queue.length);
      let pending = queue.map((_file, index) => index);
      let refused = [];
      let missing = 0;
      let settled = 0;
      let refusedInRow = 0;
      let missingInRow = 0;
      let retryAfterMs = 0;
      async function fileWorker() {
        while (pending.length && refusedInRow < maxRefusedInRow && missingInRow < maxMissingInRow && !stopRequested()) {
          const index = pending.shift();
          const file = queue[index];
          try {
            let location = locationForFile.get(file.id);
            if (!location) {
              const shared = hostForServer.get(thumbnailServer(file) || `file:${file.id}`);
              location = shared
                ? { host: shared.host, path: `${shared.prefix}/${encodeURIComponent(file.name)}` }
                : await storageLocation(file);
            }
            const record = recordFor(file, await signedUrl(location.host, location.path));
            resolved[index] = record;
            settled += 1;
            refusedInRow = 0;
            missingInRow = 0;
            if (progress && progress.found.size < settings.maxItems) {
              progress.found.set(record.url, record);
            }
          } catch (error) {
            if (error && error.fileMissing) {
              settled += 1;
              missing += 1;
              missingInRow += 1;
              continue;
            }
            refused.push(index);
            refusedInRow += 1;
            retryAfterMs = Math.max(retryAfterMs, error && error.retryAfterMs || 0);
          }
        }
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
      // A service that limits its visitors answers again after a pause: go on
      // for as long as a pass gets an answer, first about the files not asked
      // for yet. A file Bunkr no longer has is asked for once.
      let progressed = true;
      for (let pass = 0; pending.length && missingInRow < maxMissingInRow && !stopRequested(); pass += 1) {
        if (pass > 1 && !progressed || pass && !await pause()) break;
        const before = settled;
        refusedInRow = 0;
        await Promise.all(Array.from(
          { length: Math.min(pass ? 2 : settings.maxConcurrency, pending.length) },
          () => fileWorker()
        ));
        pending = pending.concat(refused);
        refused = [];
        progressed = settled > before;
      }
      const failed = stopRequested() ? 0 : missing + pending.length;
      for (const record of resolved) {
        if (record) addRecord(record);
      }
      if (failed) {
        warnings.add(`${failed.toLocaleString()} Bunkr file${failed === 1 ? "" : "s"} could not be resolved to the full-size original.`);
      }
      return true;
    }

    async function collectFile() {
      const scripts = scriptsText(pageDocument);
      readSignUrl(scripts);
      const cdnMatch = scripts.match(/\bjsCDN\s*=\s*"((?:[^"\\\r\n]|\\.)*)"/);
      let location = null;
      if (cdnMatch) {
        try {
          const parsed = httpsUrl(JSON.parse(`"${cdnMatch[1]}"`));
          if (parsed) location = { host: parsed.origin, path: parsed.pathname };
        } catch (_error) {
          location = null;
        }
      }
      let id = "";
      try {
        const link = pageDocument.querySelector('a[href*="/file/"]');
        const match = String(link && link.getAttribute("href") || "").match(/\/file\/(\d{1,15})(?:[/?#]|$)/);
        id = match ? match[1] : "";
      } catch (_error) {
        id = "";
      }
      const original = metaContent(pageDocument, "og:title") ||
        safeText(pageTitle.replace(/\s*\|\s*Bunkr\s*$/i, ""), 500);
      if (!location && id) {
        try {
          location = await storageLocation({ id });
        } catch (_error) {
          location = null;
        }
      }
      if (!location) {
        warnings.add("This Bunkr page did not name its full-size file; the visible page was scanned instead.");
        return false;
      }
      const name = location.path.split("/").pop() || "";
      let decodedName = name;
      try {
        decodedName = decodeURIComponent(name);
      } catch (_error) {
        decodedName = name;
      }
      const thumbnail = httpsUrl(metaContent(pageDocument, "og:image"));
      const file = {
        id,
        name: decodedName,
        slug: route.id,
        original: original || decodedName,
        type: "",
        category: "",
        thumbnail: thumbnail ? thumbnail.href.slice(0, 4096) : ""
      };
      file.mediaType = mediaTypeFor(file);
      if (!file.mediaType) {
        warnings.add("This Bunkr file is neither a photo nor a video.");
        return true;
      }
      try {
        addRecord(recordFor(file, await signedUrl(location.host, location.path)));
      } catch (_error) {
        warnings.add("Bunkr did not sign this file's full-size address; the visible page was scanned instead.");
        return false;
      }
      return true;
    }

    let handled = false;
    try {
      handled = route.kind === "album" ? await collectAlbum() : await collectFile();
    } catch (_error) {
      handled = false;
    }
    if (itemLimitReached) {
      warnings.add(`Bunkr collection reached the ${settings.maxItems.toLocaleString()}-item safety limit.`);
    }
    if (payloadLimitReached) {
      warnings.add("Some Bunkr files were skipped because their combined URL data exceeded the 2 MB safety limit.");
    }
    releaseProgress();
    return {
      handled: handled || found.size > 0,
      pageUrl,
      pageTitle,
      embeddedFrameCount: 0,
      images: Array.from(found.values()),
      warnings: Array.from(warnings).slice(0, 12),
      stopped: stopRequested()
    };
  }

  const api = Object.freeze({
    collectFromPage,
    isSupportedUrl,
    routeKeyForUrl
  });
  root.AnyDownloadBunkr = api;
  root.AnyDownloadBunkrCollector = collectFromPage;
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
