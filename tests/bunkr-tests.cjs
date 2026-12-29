"use strict";

const assert = require("assert").strict;
const Bunkr = require("../extension/shared/bunkr.js");

assert.equal(Bunkr.isSupportedUrl("https://bunkr.cr/a/au1h3lOB"), true);
assert.equal(Bunkr.isSupportedUrl("https://bunkr.si/a/au1h3lOB?advanced=1"), true);
assert.equal(Bunkr.isSupportedUrl("https://www.bunkrr.su/f/Ui6ZocjKBfVEu"), true);
assert.equal(Bunkr.isSupportedUrl("https://bunkr.cr/v/Ui6ZocjKBfVEu"), true);
assert.equal(Bunkr.isSupportedUrl("http://bunkr.cr/a/au1h3lOB"), false);
assert.equal(Bunkr.isSupportedUrl("https://bunkr.cr/"), false);
assert.equal(Bunkr.isSupportedUrl("https://bunkr.cr/a/au1h3lOB/extra"), false);
assert.equal(Bunkr.isSupportedUrl("https://dl.bunkr.cr/file/26756179"), false);
assert.equal(Bunkr.isSupportedUrl("https://bunkr.cr.evil.test/a/au1h3lOB"), false);
assert.equal(Bunkr.isSupportedUrl("https://notbunkr.cr/a/au1h3lOB"), false);
assert.equal(Bunkr.routeKeyForUrl("https://bunkr.cr/a/au1h3lOB"), "bunkr:album:au1h3lOB");
assert.equal(Bunkr.routeKeyForUrl("https://bunkr.cr/i/Ui6ZocjKBfVEu"), "bunkr:file:Ui6ZocjKBfVEu");

// Firefox serializes the function without its module closure.
const collectFromPage = new Function(`return (${Bunkr.collectFromPage.toString()});`)();

async function withGlobals(values, callback) {
  const descriptors = new Map();
  for (const [key, value] of Object.entries(values)) {
    descriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  try {
    return await callback();
  } finally {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor);
      } else {
        delete globalThis[key];
      }
    }
  }
}

function fakeDocument({ scripts = [], meta = {}, fileLink = "" } = {}) {
  return {
    title: "Album | Bunkr",
    querySelectorAll(selector) {
      assert.equal(selector, "script:not([src])");
      return scripts.map((textContent) => ({ textContent }));
    },
    querySelector(selector) {
      const property = /meta\[property="([^"]+)"\]/.exec(selector);
      if (property) {
        return property[1] in meta ? { getAttribute: () => meta[property[1]] } : null;
      }
      if (selector.includes("/file/") && fileLink) {
        return { getAttribute: () => fileLink };
      }
      return null;
    }
  };
}

function response(status, body, contentType) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => name.toLowerCase() === "content-type" ? contentType || "application/json" : null },
    text: async () => text
  };
}

const SERVER = "e2f8a4c6-3d7b-4e19-9a5c-8b1d6f0e3a7c";
function albumEntry(id, stem, original, slug, type, category) {
  const extension = original.split(".").pop();
  return `{
  id:  ${id} ,
  name: "${stem}.${extension}",
  original: "${original}",
  slug: "${slug}",
  type: "${type}",
  extension: "${category}",
  size:  224391 ,
  timestamp: "11:58:37 11/12/2023",
  thumbnail: "https://static.scdn.st/${SERVER}/thumbs/${stem}.png",
  cdnEndpoint: "/${stem}.${extension}"
}`;
}
const albumScript = `window.albumFiles = [
${[
    albumEntry(1001, "first-AAAA1111", "first.jpg", "SlugFirst", "image/jpeg", "Image"),
    albumEntry(1002, "clip-BBBB2222", "my \\x27clip\\x27 {1}.mp4", "SlugClip", "video/mp4", "Video"),
    albumEntry(1003, "notes-CCCC3333", "notes.zip", "SlugZip", "application/zip", "File"),
    albumEntry(1004, "last-DDDD4444", "last.png", "SlugLast", "image/png", "Image")
  ].join(",\n")}
];
console.log("done");`;

// The signing service answers only at the address the file pages name.
const SIGN_URL = "https://sign-9test9.cdn.cr/sign";
const BUILT_IN_SIGN_URL = "https://sign-1sze5u7f.cdn.cr/sign";
const filePage = (signUrl) => `<html><script>
    var jsCDN   = "https:\\/\\/mlk-b.cdn.cr\\/storage\\/media\\/x.jpg";
    var signUrl = "${signUrl}";
</script></html>`;

function bunkrFetch(log, overrides = {}) {
  return async (url, init) => {
    log.push({ url: String(url), init });
    const target = new URL(String(url));
    if (target.href === "https://dl.bunkr.cr/api/_001_v2") {
      const { id } = JSON.parse(init.body);
      if (overrides.api) {
        const overridden = overrides.api(id);
        if (overridden) return overridden;
      }
      const names = {
        1001: "first-AAAA1111.jpg", 1002: "clip-BBBB2222.mp4", 1004: "last-DDDD4444.png"
      };
      return response(200, { mediafiles: "https://mlk-b.cdn.cr", path: `/storage/media/${names[id]}` });
    }
    if (target.pathname === "/sign") {
      if (target.origin + target.pathname !== (overrides.signUrl || SIGN_URL)) {
        return response(403, "Forbidden", "text/html");
      }
      if (overrides.sign) {
        const overridden = overrides.sign(target.searchParams.get("path"));
        if (overridden) return overridden;
      }
      return response(200, { token: "79271aa0626f7230c02f733bacfabf6133666576", ex: 1796676423 });
    }
    if (target.pathname.startsWith("/f/")) {
      return overrides.filePage ? overrides.filePage(target) : response(200, filePage(SIGN_URL), "text/html");
    }
    if (overrides.page) {
      return overrides.page(target);
    }
    return response(404, "missing", "text/html");
  };
}

(async () => {
  // An album opened in its advanced view lists every file in the page itself.
  {
    const log = [];
    const result = await withGlobals({
      document: fakeDocument({ scripts: ["var other = 1;", albumScript] }),
      fetch: bunkrFetch(log)
    }, () => collectFromPage({ pageUrl: "https://bunkr.cr/a/au1h3lOB?advanced=1" }));
    assert.equal(result.handled, true);
    assert.deepEqual(result.images.map((image) => image.identityKey),
      ["bunkr:SlugFirst", "bunkr:SlugClip", "bunkr:SlugLast"]);
    const [first, clip, last] = result.images;
    assert.equal(first.url,
      "https://mlk-b.cdn.cr/storage/media/first-AAAA1111.jpg?token=79271aa0626f7230c02f733bacfabf6133666576&ex=1796676423");
    assert.equal(first.previewUrl, `https://static.scdn.st/${SERVER}/thumbs/first-AAAA1111.png`);
    assert.equal(first.filename, "first.jpg");
    assert.equal(first.mediaType, "image");
    assert.equal(first.sourceProvider, "bunkr");
    assert.equal(clip.mediaType, "video");
    assert.equal(clip.filename, "my 'clip' {1}.mp4", "Go template escapes and braces must survive the parse");
    assert.equal(last.mimeType, "image/png");
    // One thumbnail server: its first and last file name the storage host.
    const apiCalls = log.filter((entry) => entry.url.includes("/api/_001_v2"));
    assert.deepEqual(apiCalls.map((entry) => JSON.parse(entry.init.body).id).sort(), ["1001", "1004"]);
    assert.ok(apiCalls.every((entry) => entry.init.credentials === "omit"));
    const signCalls = log.filter((entry) => entry.url.startsWith(`${SIGN_URL}?`));
    assert.deepEqual(signCalls.map((entry) => new URL(entry.url).searchParams.get("path")).sort(), [
      "/storage/media/clip-BBBB2222.mp4",
      "/storage/media/first-AAAA1111.jpg",
      "/storage/media/last-DDDD4444.png"
    ]);
    assert.deepEqual(log.map((entry) => entry.url).filter((url) => url.startsWith("https://bunkr.cr/")),
      ["https://bunkr.cr/f/SlugFirst"],
      "An album already in the advanced view is not fetched again; one file page names the signing service");
    assert.deepEqual(result.warnings, ["1 Bunkr file is neither a photo nor a video and was skipped."]);
  }

  // A paginated album page reads the advanced view of the same album.
  {
    const log = [];
    const result = await withGlobals({
      document: fakeDocument({ scripts: ["var other = 1;"] }),
      fetch: bunkrFetch(log, {
        page: (target) => {
          assert.equal(target.href, "https://bunkr.si/a/au1h3lOB?advanced=1");
          return response(200, `<html><script>${albumScript}</script></html>`, "text/html");
        }
      })
    }, () => collectFromPage({ pageUrl: "https://bunkr.si/a/au1h3lOB?page=2" }));
    assert.equal(result.images.length, 3);
    assert.equal(result.images[0].sourcePostUrl, "https://bunkr.si/f/SlugFirst");
  }

  // Two answers that disagree send every file of that server to the API.
  {
    const log = [];
    const result = await withGlobals({
      document: fakeDocument({ scripts: [albumScript] }),
      fetch: bunkrFetch(log, {
        api: (id) => id === "1004"
          ? response(200, { mediafiles: "https://other.cdn.cr", path: "/storage/media/last-DDDD4444.png" })
          : null
      })
    }, () => collectFromPage({ pageUrl: "https://bunkr.cr/a/au1h3lOB" }));
    assert.equal(result.images.length, 3);
    assert.equal(result.images[2].url.split("?")[0], "https://other.cdn.cr/storage/media/last-DDDD4444.png");
    const apiIds = log.filter((entry) => entry.url.includes("/api/_001_v2"))
      .map((entry) => JSON.parse(entry.init.body).id).sort();
    assert.deepEqual(apiIds, ["1001", "1002", "1004"]);
  }

  // A file whose signature fails is counted, the rest are kept.
  {
    const result = await withGlobals({
      document: fakeDocument({ scripts: [albumScript] }),
      fetch: bunkrFetch([], {
        sign: (signedPath) => signedPath.includes("clip") ? response(503, "busy", "text/plain") : null
      })
    }, () => collectFromPage({ pageUrl: "https://bunkr.cr/a/au1h3lOB", retryDelayMs: 1 }));
    assert.deepEqual(result.images.map((image) => image.filename), ["first.jpg", "last.png"]);
    assert.ok(result.warnings.includes("1 Bunkr file could not be resolved to the full-size original."));
  }

  // The signing service moved: its address comes from the first file page that
  // still opens, and the built-in one serves pages that name no usable address.
  {
    const collect = async (overrides) => {
      const log = [];
      const result = await withGlobals({
        document: fakeDocument({ scripts: [albumScript] }),
        fetch: bunkrFetch(log, overrides)
      }, () => collectFromPage({ pageUrl: "https://bunkr.si/a/au1h3lOB", retryDelayMs: 1 }));
      return { result, log };
    };
    const gone = await collect({
      filePage: (target) => target.pathname === "/f/SlugFirst"
        ? response(404, "gone", "text/html")
        : response(200, filePage(SIGN_URL), "text/html")
    });
    assert.equal(gone.result.images.length, 3);
    assert.deepEqual(gone.log.map((entry) => entry.url).filter((url) => url.includes("/f/")),
      ["https://bunkr.si/f/SlugFirst", "https://bunkr.si/f/SlugClip"]);

    for (const unusable of ["", "http://sign.cdn.cr/sign", "https://user:pass@sign.cdn.cr/sign", "https://sign.cdn.cr:8443/sign"]) {
      const fallback = await collect({
        signUrl: BUILT_IN_SIGN_URL,
        filePage: () => response(200, filePage(unusable), "text/html")
      });
      assert.equal(fallback.result.images.length, 3, `"${unusable}" is not used`);
      assert.ok(fallback.log.filter((entry) => entry.url.includes("/sign?"))
        .every((entry) => entry.url.startsWith(`${BUILT_IN_SIGN_URL}?`)));
    }
  }

  // Bad API answers never become download addresses.
  {
    const result = await withGlobals({
      document: fakeDocument({ scripts: [albumScript] }),
      fetch: bunkrFetch([], {
        api: () => response(200, { mediafiles: "javascript:alert(1)", path: "//evil.test/x.jpg" }),
        sign: () => response(200, { token: "bad token", ex: "soon" })
      })
    }, () => collectFromPage({ pageUrl: "https://bunkr.cr/a/au1h3lOB" }));
    assert.deepEqual(result.images, []);
    assert.ok(result.warnings.includes("3 Bunkr files could not be resolved to the full-size original."));
  }

  // An answer without a length is read only up to the limit, then cancelled.
  {
    let pulled = 0;
    let cancelled = false;
    const endless = () => new Response(new ReadableStream({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(8192).fill(32));
      },
      cancel() { cancelled = true; }
    }), { status: 200, headers: { "content-type": "application/json" } });
    const result = await withGlobals({
      document: fakeDocument({ scripts: [albumScript] }),
      fetch: bunkrFetch([], { api: () => endless() })
    }, () => collectFromPage({ pageUrl: "https://bunkr.cr/a/au1h3lOB", maxDocumentBytes: 16384, maxConcurrency: 1, retryDelayMs: 1 }));
    assert.deepEqual(result.images, []);
    assert.equal(cancelled, true, "An oversized answer is cancelled");
    assert.ok(pulled < 40, `An oversized answer stops being read at its limit (${pulled} chunks read)`);
  }

  // No album list at all hands the page to the ordinary scan.
  {
    const result = await withGlobals({
      document: fakeDocument({ scripts: [] }),
      fetch: bunkrFetch([], { page: () => response(403, "blocked", "text/html") })
    }, () => collectFromPage({ pageUrl: "https://bunkr.cr/a/au1h3lOB" }));
    assert.equal(result.handled, false);
    assert.deepEqual(result.warnings,
      ["Bunkr did not list this album's files; the visible thumbnails were scanned instead."]);
  }

  // A file page names its storage address in the page script.
  {
    const log = [];
    const result = await withGlobals({
      document: fakeDocument({
        scripts: [
          'var jsCDN   = "https:\\/\\/mlk-b.cdn.cr\\/storage\\/media\\/ZG3OI_d5JQs-svz78321.jpg";\n' +
          `var signUrl = "${SIGN_URL.replace(/\//g, "\\/")}";`
        ],
        meta: {
          "og:title": "ZG3OI_d5JQs.jpg",
          "og:image": "https://static.scdn.st/x/thumbs/ZG3OI_d5JQs-svz78321.jpg.png"
        },
        fileLink: "https://dl.bunkr.cr/file/26756179"
      }),
      fetch: bunkrFetch(log)
    }, () => collectFromPage({ pageUrl: "https://bunkr.cr/f/Ui6ZocjKBfVEu" }));
    assert.equal(result.handled, true);
    assert.equal(result.images.length, 1);
    assert.equal(result.images[0].url,
      "https://mlk-b.cdn.cr/storage/media/ZG3OI_d5JQs-svz78321.jpg?token=79271aa0626f7230c02f733bacfabf6133666576&ex=1796676423");
    assert.equal(result.images[0].filename, "ZG3OI_d5JQs.jpg");
    assert.equal(result.images[0].identityKey, "bunkr:Ui6ZocjKBfVEu");
    assert.equal(log.length, 1, "The open file page names everything but the signature");
  }

  // Without the script, the file page's download link names the file's id.
  {
    const result = await withGlobals({
      document: fakeDocument({
        meta: { "og:title": "clip.mp4" },
        fileLink: "https://dl.bunkr.cr/file/1002"
      }),
      fetch: bunkrFetch([], { signUrl: BUILT_IN_SIGN_URL })
    }, () => collectFromPage({ pageUrl: "https://bunkr.cr/v/SlugClip" }));
    assert.equal(result.images.length, 1);
    assert.equal(result.images[0].mediaType, "video");
    assert.equal(result.images[0].filename, "clip.mp4");
  }

  // Other pages are left to the ordinary scan.
  {
    const result = await withGlobals({ document: fakeDocument() },
      () => collectFromPage({ pageUrl: "https://example.com/a/au1h3lOB" }));
    assert.equal(result.handled, false);
  }

  // Stopping ends the run and keeps what was found.
  {
    const key = "anydownloadProgressABCDEFGHIJKLMNOP";
    let signs = 0;
    const result = await withGlobals({
      document: fakeDocument({ scripts: [albumScript] }),
      fetch: bunkrFetch([], {
        sign: () => {
          signs += 1;
          if (signs === 1) {
            globalThis[key].stop();
          }
          return null;
        }
      })
    }, () => collectFromPage({ pageUrl: "https://bunkr.cr/a/au1h3lOB", progressKey: key, maxConcurrency: 1 }));
    assert.equal(result.stopped, true);
    assert.equal(result.images.length, 1);
    assert.equal(globalThis[key], undefined, "The progress slot is released");
  }

  // The signing service limits its visitors. What it refused is asked for again
  // after a pause, for as long as it answers; a file it does not have, once.
  {
    const files = (count) => `window.albumFiles = [${Array.from({ length: count }, (_unused, index) =>
      albumEntry(index + 1, `f${index}`, `f${index}.jpg`, `Slug${index}`, "image/jpeg", "Image")).join(",")}];`;
    const collect = async (count, sign, options = {}) => {
      const signed = [];
      const waits = [];
      let now = Date.now();
      const result = await withGlobals({
        document: fakeDocument({ scripts: [files(count)] }),
        Date: class extends Date { static now() { return now; } },
        // Pauses pass at once; only their length is counted.
        setTimeout: (callback, delay) => {
          if (delay > 200) return 0;
          waits.push(delay);
          now += delay;
          queueMicrotask(callback);
          return 0;
        },
        clearTimeout: () => undefined,
        fetch: async (url, init) => {
          const target = new URL(String(url));
          if (target.pathname.startsWith("/f/")) {
            return response(200, filePage(SIGN_URL), "text/html");
          }
          if (target.pathname !== "/sign") {
            const { id } = JSON.parse(init.body);
            return response(200, { mediafiles: "https://mlk-b.cdn.cr", path: `/storage/media/f${id - 1}.jpg` });
          }
          const name = target.searchParams.get("path").split("/").pop();
          signed.push(name);
          return sign(name, signed.length, now) || response(200, { token: "79271aa0626f7230c02f733bacfabf61", ex: 1796676423 });
        }
      }, () => collectFromPage({ pageUrl: "https://bunkr.cr/a/au1h3lOB", ...options }));
      return { result, signed, waitedMs: waits.reduce((sum, delay) => sum + delay, 0) };
    };
    const refusal = (retryAfter) => ({
      ...response(429, "slow down", "text/plain"),
      headers: { get: (name) => name.toLowerCase() === "retry-after" ? retryAfter : null }
    });

    const burst = await collect(100, (_name, request) => request > 40 && request <= 70 ? response(429, "slow down") : null);
    assert.equal(burst.result.images.length, 100, "Files refused in a burst are asked for again");
    assert.deepEqual(burst.result.warnings, []);

    const blocked = await collect(700, (_name, request) => request > 200 ? response(429, "slow down") : null);
    assert.equal(blocked.result.images.length, 200);
    assert.ok(blocked.signed.length < 240, `${blocked.signed.length} requests to a service that refuses them`);
    assert.deepEqual(blocked.result.warnings, ["500 Bunkr files could not be resolved to the full-size original."]);

    // Twenty dead files at the start do not end the album.
    const dead = await collect(60, (name) => Number(name.match(/\d+/)[0]) < 20 ? response(404, "gone") : null);
    assert.equal(dead.result.images.length, 40);
    assert.equal(dead.signed.length, 60, "A missing file is asked for once");
    assert.equal(dead.waitedMs, 0);

    // The service names how long to wait, in seconds or as a date.
    let refusedUntil = 0;
    const patient = (retryAfter) => (_name, request, now) => {
      if (request === 10) refusedUntil = now + 30000;
      return now < refusedUntil ? refusal(retryAfter(now)) : null;
    };
    const seconds = await collect(40, patient(() => "30"));
    assert.equal(seconds.result.images.length, 40);
    assert.equal(seconds.waitedMs, 30000);
    const date = await collect(40, patient((now) => new Date(now + 31000).toUTCString()));
    assert.equal(date.result.images.length, 40);
    assert.ok(date.waitedMs >= 30000 && date.waitedMs <= 31000, `${date.waitedMs} ms`);

    // One file per pass is progress, but the pauses have a limit together.
    const slow = await collect(200, (_name, request) => request % 13 ? refusal("50") : null);
    assert.ok(slow.waitedMs <= 120000, `${slow.waitedMs} ms of pauses`);
  }

  // Stop works during a pause.
  {
    const key = "anydownloadProgressABCDEFGHIJKLMNOP";
    const startedAt = Date.now();
    const result = await withGlobals({
      document: fakeDocument({ scripts: [albumScript] }),
      fetch: bunkrFetch([], {
        sign: (signedPath) => {
          if (!signedPath.includes("clip")) return null;
          setTimeout(() => globalThis[key] && globalThis[key].stop(), 20);
          return response(503, "busy", "text/plain");
        }
      })
    }, () => collectFromPage({ pageUrl: "https://bunkr.cr/a/au1h3lOB", progressKey: key, retryDelayMs: 10000 }));
    assert.equal(result.stopped, true);
    assert.equal(result.images.length, 2);
    assert.ok(Date.now() - startedAt < 3000, "Stop ends a pause");
  }

  // A value of another kind does not cut the album's list short, and a list
  // that cannot be read to its end is reported.
  {
    const collect = (script) => withGlobals({ document: fakeDocument({ scripts: [script] }), fetch: bunkrFetch([]) },
      () => collectFromPage({ pageUrl: "https://bunkr.cr/a/au1h3lOB" }));
    const withNull = await collect(albumScript.replace("size:  224391 ", "size:  null , hidden: false"));
    assert.equal(withNull.images.length, 3);
    assert.deepEqual(withNull.warnings, ["1 Bunkr file is neither a photo nor a video and was skipped."]);
    const cut = await collect(albumScript.replace(/(SlugLast",\s+type: )"image\/png"/, "$1new Thing()"));
    assert.equal(cut.images.length, 2);
    assert.ok(cut.warnings.includes("Bunkr's list of this album could not be read to its end; some files may be missing."));
  }

  console.log("Bunkr tests passed.");
  require("./support/finished.cjs")();
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
