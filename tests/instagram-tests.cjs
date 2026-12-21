"use strict";

const assert = require("assert").strict;
const fs = require("fs");
const path = require("path");

const Instagram = require("../extension/shared/instagram.js");

// Incomplete profile scans log request details for diagnosis; keep test output readable.
const historyLog = [];
console.info = (message) => historyLog.push(String(message));

assert.equal(typeof Instagram, "object");
assert.equal(typeof Instagram.isInstagramUrl, "function");
assert.equal(typeof Instagram.canCollectRelated, "function");
assert.equal(typeof Instagram.routeKeyForUrl, "function");
assert.equal(typeof Instagram.collectFromPage, "function");

assert.equal(Instagram.isInstagramUrl("https://www.instagram.com/p/ABC123/"), true);
assert.equal(Instagram.isInstagramUrl("https://m.instagram.com/stories/alice/123/"), true);
assert.equal(Instagram.isInstagramUrl("http://instagram.com/reel/ABC123/"), true);
assert.equal(Instagram.isInstagramUrl("https://help.instagram.com/stories/alice/123/"), false);
assert.equal(Instagram.isInstagramUrl("https://instagram.com.evil.test/p/ABC123/"), false);
assert.equal(Instagram.isInstagramUrl("https://cdninstagram.com/file.mp4"), false);
assert.equal(Instagram.isInstagramUrl("javascript:alert(1)"), false);
assert.equal(Instagram.canCollectRelated("https://www.instagram.com/alice/"), true);
assert.equal(Instagram.canCollectRelated("https://www.instagram.com/p/ABC123/"), false);
assert.equal(Instagram.canCollectRelated("https://www.instagram.com/explore/"), false);
assert.equal(Instagram.canCollectRelated("https://www.instagram.com/accounts/login/"), false);
assert.equal(
  Instagram.routeKeyForUrl("https://www.instagram.com/alice/"),
  "instagram:profile:alice"
);
assert.equal(
  Instagram.routeKeyForUrl("https://www.instagram.com/p/ABC123/?img_index=2"),
  "instagram:post:ABC123"
);
assert.equal(
  Instagram.routeKeyForUrl("https://www.instagram.com/alice/reel/REEL123/"),
  "instagram:reel:REEL123"
);
assert.equal(
  Instagram.routeKeyForUrl("https://www.instagram.com/stories/alice/456/"),
  "instagram:story:alice:456"
);
assert.equal(
  Instagram.routeKeyForUrl("https://www.instagram.com/stories/highlights/987/"),
  "instagram:highlight:987"
);
assert.equal(Instagram.routeKeyForUrl("https://www.instagram.com/explore/"), "");
assert.equal(Instagram.routeKeyForUrl("https://www.instagram.com/explore/p/ABC123/"), "");

// Firefox serializes executeScript.func without its module closure. All
// behavior tests use the same standalone form that Firefox executes.
const collectFromPage = new Function(`return (${Instagram.collectFromPage.toString()});`)();

function script(value, type = "application/json", raw = false) {
  const text = raw ? String(value) : JSON.stringify(value);
  return {
    textContent: text,
    innerText: text,
    getAttribute(name) {
      return String(name).toLowerCase() === "type" ? type : null;
    }
  };
}

function anchor(href) {
  return {
    href,
    getAttribute(name) {
      return String(name).toLowerCase() === "href" ? href : null;
    }
  };
}

function meta(property, content) {
  return {
    getAttribute(name) {
      const normalized = String(name).toLowerCase();
      if (normalized === "property" || normalized === "name") {
        return property;
      }
      return normalized === "content" ? content : null;
    }
  };
}

function fakeDomElement(tagName, {
  attributes = {},
  children = [],
  width = 0,
  height = 0,
  properties = {}
} = {}) {
  const normalizedAttributes = Object.fromEntries(
    Object.entries(attributes).map(([name, value]) => [String(name).toLowerCase(), String(value)])
  );
  const element = {
    tagName: String(tagName || "div").toUpperCase(),
    children: [],
    parentElement: null,
    naturalWidth: width,
    naturalHeight: height,
    videoWidth: width,
    videoHeight: height,
    clientWidth: width,
    clientHeight: height,
    offsetWidth: width,
    offsetHeight: height,
    width,
    height,
    hidden: false,
    isConnected: true,
    style: {},
    getAttribute(name) {
      return normalizedAttributes[String(name).toLowerCase()] ?? null;
    },
    hasAttribute(name) {
      return Object.prototype.hasOwnProperty.call(normalizedAttributes, String(name).toLowerCase());
    },
    getBoundingClientRect() {
      return { width, height, top: 0, left: 0, right: width, bottom: height };
    },
    getClientRects() {
      return width > 0 && height > 0 ? [this.getBoundingClientRect()] : [];
    },
    contains(candidate) {
      for (let current = candidate; current; current = current.parentElement) {
        if (current === element) {
          return true;
        }
      }
      return false;
    }
  };

  Object.assign(element, properties);
  for (const [name, value] of Object.entries(normalizedAttributes)) {
    if (["src", "href", "poster", "alt", "role"].includes(name) && element[name] === undefined) {
      element[name] = value;
    }
  }
  if (element.src && element.currentSrc === undefined) {
    element.currentSrc = element.src;
  }

  function descendants() {
    const result = [];
    const queue = [...element.children];
    while (queue.length) {
      const child = queue.shift();
      result.push(child);
      queue.unshift(...(child.children || []));
    }
    return result;
  }

  function matchesSelector(candidate, selector) {
    const normalized = String(selector || "").toLowerCase();
    const tag = String(candidate.tagName || "").toLowerCase();
    if (normalized.includes("[role=\"dialog\"]") || normalized.includes("[role='dialog']")) {
      if (candidate.getAttribute("role") !== "dialog" && !normalized.match(/(?:article|main|img|video|a)(?:\b|\[)/)) {
        return false;
      }
    }
    if (/(?:^|[\s,>])article(?:\b|[.#[:])/.test(normalized) && tag === "article") {
      return true;
    }
    if (/(?:^|[\s,>])main(?:\b|[.#[:])/.test(normalized) && tag === "main") {
      return true;
    }
    if (/(?:^|[\s,>])ul(?:\b|[.#[:])/.test(normalized) && tag === "ul") {
      return true;
    }
    if (/(?:^|[\s,>])img(?:\b|[.#[:])/.test(normalized) && tag === "img") {
      return !normalized.includes("[src]") || candidate.hasAttribute("src") || Boolean(candidate.currentSrc);
    }
    if (/(?:^|[\s,>])video(?:\b|[.#[:])/.test(normalized) && tag === "video") {
      return !normalized.includes("[src]") || candidate.hasAttribute("src") || Boolean(candidate.currentSrc);
    }
    if (/(?:^|[\s,>])a(?:\b|[.#[:])/.test(normalized) && tag === "a") {
      if (!normalized.includes("[href]")) {
        return true;
      }
      const href = candidate.getAttribute("href") || "";
      const containsMatch = normalized.match(/href\*=["']([^"']+)["']/);
      return Boolean(href) && (!containsMatch || href.includes(containsMatch[1]));
    }
    if (normalized.trim() === "[role=\"dialog\"]" || normalized.trim() === "[role='dialog']") {
      return candidate.getAttribute("role") === "dialog";
    }
    if (normalized.trim() === "*") {
      return true;
    }
    if (/(?:^|[\s>])\*\s*$/.test(normalized)) {
      return true;
    }
    const attributeMatch = normalized.match(/^\[([a-z0-9_-]+)(?:=["']([^"']*)["'])?\]$/);
    if (attributeMatch) {
      const actual = candidate.getAttribute(attributeMatch[1]);
      return actual !== null && (attributeMatch[2] === undefined || actual === attributeMatch[2]);
    }
    return false;
  }

  element.matches = function matches(selector) {
    return String(selector).split(",").some((part) => matchesSelector(element, part));
  };
  element.closest = function closest(selector) {
    for (let current = element; current; current = current.parentElement) {
      if (typeof current.matches === "function" && current.matches(selector)) {
        return current;
      }
    }
    return null;
  };
  element.querySelectorAll = function querySelectorAll(selector) {
    return descendants().filter((candidate) =>
      String(selector).split(",").some((part) => matchesSelector(candidate, part))
    );
  };
  element.querySelector = function querySelector(selector) {
    return element.querySelectorAll(selector)[0] || null;
  };

  element.children = children;
  for (const child of children) {
    child.parentElement = element;
  }
  return element;
}

function fakeDocument({
  scripts = [],
  anchors = [],
  metas = [],
  elements = [],
  title = "Instagram fixture",
  cookie = ""
} = {}) {
  const documentRoot = fakeDomElement("html", { children: elements });
  return {
    title,
    cookie,
    documentElement: documentRoot,
    body: documentRoot,
    querySelectorAll(selector) {
      if (selector === "script") {
        return scripts;
      }
      if (selector === "a[href]") {
        return [...anchors, ...documentRoot.querySelectorAll(selector)];
      }
      if (selector === "meta[property], meta[name]") {
        return metas;
      }
      return documentRoot.querySelectorAll(selector);
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  };
}

function response(url, html, options = {}) {
  const headers = Object.assign({
    "content-type": "text/html; charset=utf-8",
    "content-length": String(Buffer.byteLength(html))
  }, options.headers || {});
  return {
    ok: options.ok !== false,
    status: options.ok === false ? 403 : 200,
    url,
    headers: {
      get(name) {
        return headers[String(name).toLowerCase()] || null;
      }
    },
    async text() {
      return html;
    }
  };
}

function jsonResponse(url, value, options = {}) {
  return response(url, JSON.stringify(value), {
    ...options,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...(options.headers || {})
    }
  });
}

function htmlDocument({ scripts = [], anchors = [], metas = [] } = {}) {
  const escapedAttribute = (value) => String(value)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;");
  return [
    "<!doctype html><html><head>",
    ...metas.map((item) =>
      `<meta property="${escapedAttribute(item.property)}" content="${escapedAttribute(item.content)}">`),
    ...scripts.map((item) =>
      `<script type="${escapedAttribute(item.type || "application/json")}">${item.raw ? item.value : JSON.stringify(item.value)}</script>`),
    "</head><body>",
    ...anchors.map((href) => `<a href="${escapedAttribute(href)}">collection</a>`),
    "</body></html>"
  ].join("");
}

async function withPage(url, page, callback, fetchImpl) {
  const pageDocument = fakeDocument(page);
  const replacements = {
    location: { href: url },
    document: pageDocument,
    window: null
  };
  replacements.window = {
    self: null,
    top: null,
    getComputedStyle(element) {
      return element && element.style || {};
    }
  };
  replacements.window.self = replacements.window;
  replacements.window.top = replacements.window;
  if (typeof page?.require === "function") replacements.window.require = page.require;
  pageDocument.defaultView = replacements.window;
  replacements.fetch = fetchImpl || (async () => ({ ok: false }));
  const previous = new Map();
  for (const [name, value] of Object.entries(replacements)) {
    previous.set(name, {
      existed: Object.prototype.hasOwnProperty.call(globalThis, name),
      value: globalThis[name]
    });
    globalThis[name] = value;
  }
  try {
    return await callback();
  } finally {
    for (const [name, oldValue] of previous) {
      if (oldValue.existed) {
        globalThis[name] = oldValue.value;
      } else {
        delete globalThis[name];
      }
    }
  }
}

async function scan(url, page, options = {}, fetchImpl) {
  return withPage(url, page, () => collectFromPage({
    includeRelated: false,
    // Post-specific fixtures disable the independent reels traversal;
    // account-wide fixtures below exercise both feeds.
    includeProfileReels: false,
    maxItems: 1500,
    maxDocuments: 32,
    maxDocumentBytes: 4000000,
    maxTotalDocumentBytes: 32000000,
    maxPayloadLength: 2000000,
    ...options
  }), fetchImpl);
}

function instagramMediaIdFromShortcode(shortcode) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let value = 0n;
  for (const character of String(shortcode)) {
    const digit = alphabet.indexOf(character);
    assert.notEqual(digit, -1, `Invalid Instagram shortcode fixture character: ${character}`);
    value = value * 64n + BigInt(digit);
  }
  return value.toString();
}

function imageNode(id, url, width = 1080, height = 1350) {
  return {
    id,
    is_video: false,
    dimensions: { width, height },
    display_resources: [
      { src: `${url}?size=small`, config_width: 320, config_height: 400, width: 320, height: 400 },
      { src: url, config_width: width, config_height: height, width, height }
    ]
  };
}

function videoNode(id, url, poster, width = 1080, height = 1920) {
  return {
    id,
    is_video: true,
    dimensions: { width, height },
    video_duration: 12.5,
    video_versions: [
      { url: `${url}?quality=low`, width: 360, height: 640, bitrate: 300000 },
      { url, width, height, bitrate: 2400000 }
    ],
    display_resources: [
      { src: `${poster}?size=small`, width: 270, height: 480 },
      { src: poster, width, height }
    ]
  };
}

async function run() {
  // The account feed is independent of DOM visibility. Follow both timeline
  // and reels cursors, retain every carousel slot, and merge reels shared by
  // both feeds. The legacy endpoint can redirect to a non-JSON homepage.
  {
    const user = { pk: "42", username: "alice" };
    const photo = (code) => ({ code, user, media_type: 1,
      ...imageNode(code, `https://scontent.cdninstagram.com/${code}.jpg`) });
    const reel = (code) => ({ code, user, media_type: 2,
      ...videoNode(code, `https://scontent.cdninstagram.com/${code}.mp4`,
        `https://scontent.cdninstagram.com/${code}.jpg`) });
    const sharedReel = reel("SHAREDREEL");
    const requests = [];
    const result = await scan("https://www.instagram.com/alice/", {
      cookie: "csrftoken=fixture-token; sessionid=do-not-copy",
      scripts: [script({ data: { user } })]
    }, { includeProfileReels: true }, async (url, init) => {
      requests.push({ url, init });
      if (new URL(url).pathname === "/api/v1/feed/user/42/") {
        return response("https://www.instagram.com/", "<html>Home</html>");
      }
      if (new URL(url).pathname === `/api/v1/media/${instagramMediaIdFromShortcode("REELONLY2")}/info/`) {
        return jsonResponse(url, { items: [reel("REELONLY2")] });
      }
      assert.equal(new URL(url).pathname, "/api/graphql");
      assert.equal(init.method, "POST");
      assert.equal(init.credentials, "include");
      assert.equal(init.redirect, "error");
      assert.equal(init.headers["X-CSRFToken"], "fixture-token");
      const form = new URLSearchParams(init.body);
      const variables = JSON.parse(form.get("variables"));
      let key, nodes, next;
      if (variables.username === "alice") {
        assert.equal(form.get("doc_id"), "30132373736352300");
        key = "xdt_api__v1__feed__user_timeline_graphql_connection";
        if (!variables.after) {
          nodes = [{ code: "OFFSCREEN1", user, media_type: 8, carousel_media_count: 3,
            carousel_media: [photo("slide1"), reel("slide2"), photo("slide3")] }, photo("SINGLE1")];
          next = "POSTS-NEXT";
        } else {
          assert.equal(variables.after, "POSTS-NEXT");
          nodes = [photo("OLDER1"), sharedReel];
        }
      } else {
        assert.equal(form.get("doc_id"), "7845543455542541");
        assert.equal(variables.data.target_user_id, "42");
        key = "xdt_api__v1__clips__user__connection_v2";
        if (!variables.after) {
          nodes = [sharedReel, reel("REELONLY1")].map((media) => ({ media }));
          next = "REELS-NEXT";
        } else {
          assert.equal(variables.after, "REELS-NEXT");
          nodes = [{ media: { ...reel("REELONLY2"), user: { pk: "42" } } },
            { media: { ...reel("OTHERUSER"), user: { username: "bob" } } }];
        }
      }
      return jsonResponse(url, { data: { [key]: {
        edges: nodes.map((node) => ({ node })),
        page_info: { has_next_page: Boolean(next), end_cursor: next || null }
      } } });
    });
    assert.deepEqual(result.images.map((item) => item.instagramCollections[0].id), [
      "OFFSCREEN1", "OFFSCREEN1", "OFFSCREEN1", "SINGLE1", "OLDER1", "SHAREDREEL", "REELONLY1", "REELONLY2"
    ]);
    assert.deepEqual(result.images.slice(0, 3).map((item) => item.mediaType), ["image", "video", "image"]);
    assert.deepEqual(result.profileCollection, { username: "alice", posts: 6, complete: true });
    assert.equal(requests.length, 6, "Only an ownerless reel needs an exact ownership lookup");
    assert.deepEqual(result.warnings, []);
    assert.ok(!JSON.stringify(result).includes("fixture-token"));
    assert.ok(!JSON.stringify(requests).includes("do-not-copy"));
  }

  // A nominally complete carousel can contain a placeholder with no source.
  // Resolve its exact post even offscreen and prefer a complete HTML payload
  // over an API payload with the same number of children but a missing photo.
  for (const resolves of [true, false]) {
    const complete = { code: "PARTIALS1", media_type: 8, user: { username: "alice" },
      carousel_media_count: 3, carousel_media: [1, 2, 3].map((index) => ({
        media_type: 1, ...imageNode(`part-${index}`, `https://scontent.cdninstagram.com/part-${index}.jpg`)
      })) };
    const partial = { ...complete, carousel_media: [complete.carousel_media[0],
      { id: "part-2", media_type: 1 }, complete.carousel_media[2]] };
    const requests = [];
    const result = await scan("https://www.instagram.com/alice/", {
      scripts: [script({ data: { user: { pk: "42", username: "alice" } } })]
    }, {}, async (url) => {
      const pathname = new URL(url).pathname;
      requests.push(pathname);
      if (pathname === "/api/v1/feed/user/42/") {
        return jsonResponse(url, { items: [partial], more_available: false });
      }
      if (pathname.startsWith("/api/v1/media/")) return jsonResponse(url, { items: [partial] });
      if (pathname === "/api/graphql") return jsonResponse(url, {}, { ok: false });
      assert.equal(pathname, "/p/PARTIALS1/");
      if (!resolves) return response(url, "", { ok: false });
      return response(url, htmlDocument({ scripts: [{ value: {
        partial: { shortcode_media: partial }, full: { shortcode_media: complete }
      } }] }));
    });
    assert.equal(requests.length, 4);
    assert.deepEqual(result.images.map((item) => item.url), (resolves ? [1, 2, 3] : [1, 3]).map((index) =>
      `https://scontent.cdninstagram.com/part-${index}.jpg`));
    assert.equal(result.profileCollection.complete, resolves);
    if (resolves) assert.deepEqual(result.warnings, []);
    else assert.ok(result.warnings.some((warning) => /could not resolve every slide/.test(warning)));
  }

  // A large account used to spend almost all 32 requests enumerating its
  // timeline, leaving 150 carousel covers without their remaining slides.
  // Compact exact GraphQL responses must fit the expanded profile budget and
  // must not require heavyweight post HTML or accept other authors' media.
  for (const maxDocuments of [32, 512]) {
    const user = { pk: "42", username: "alice" };
    const posts = Array.from({ length: 353 }, (_, index) => ({
      code: `LARGE${index}`, user,
      ...(index < 150 ? { media_type: 8, carousel_media_count: 3,
        ...imageNode(`cover-${index}`, `https://scontent.cdninstagram.com/large-${index}-1.jpg`)
      } : { media_type: 1,
        ...imageNode(`single-${index}`, `https://scontent.cdninstagram.com/large-${index}.jpg`)
      })
    }));
    const requests = [];
    const result = await scan("https://www.instagram.com/alice/", {
      scripts: [script({ user })]
    }, { maxDocuments, includeProfileReels: true }, async (url, init) => {
      requests.push({ url, init });
      const parsed = new URL(url);
      if (parsed.pathname === "/api/v1/feed/user/42/") {
        const offset = Number(parsed.searchParams.get("max_id") || 0);
        return jsonResponse(url, { items: posts.slice(offset, offset + 12),
          more_available: offset + 12 < posts.length, next_max_id: String(offset + 12) });
      }
      if (parsed.pathname.startsWith("/api/v1/media/")) {
        return jsonResponse(url, {}, { ok: false });
      }
      const form = new URLSearchParams(init.body || "");
      if (parsed.pathname === "/api/graphql" && form.get("doc_id") !== "29471655712522340") {
        return jsonResponse(url, { data: { xdt_api__v1__clips__user__connection_v2: {
          edges: [], page_info: { has_next_page: false }
        } } });
      }
      if (parsed.pathname === "/api/graphql") {
        assert.equal(init.method, "POST");
        const { shortcode } = JSON.parse(form.get("variables"));
        const post = posts.find(({ code }) => code === shortcode);
        assert.ok(post);
        const carousel_media = [1, 2, 3].map((slot) =>
          slot === 2 ? { media_type: 2, ...videoNode(`${shortcode}-2`,
            `https://scontent.cdninstagram.com/${shortcode}-2.mp4`,
            `https://scontent.cdninstagram.com/${shortcode}-2-poster.jpg`) }
            : { media_type: 1, ...imageNode(`${shortcode}-${slot}`,
              `https://scontent.cdninstagram.com/large-${posts.indexOf(post)}-${slot}.jpg`) });
        const complete = { ...post, carousel_media };
        return jsonResponse(url, { data: {
          unrelated: { ...complete, code: "UNRELATED" },
          wrongOwner: { ...complete, user: { username: "bob" } },
          xdt_shortcode_media: complete
        } });
      }
      return response(url, "", { ok: false });
    });
    assert.ok(requests.length <= maxDocuments);
    if (maxDocuments === 32) {
      assert.equal(result.profileCollection.complete, false);
      assert.ok(result.warnings.some(warning => /150 profile post/.test(warning)));
    } else {
      assert.deepEqual(result.profileCollection, { username: "alice", posts: 353, complete: true });
      assert.equal(result.images.length, 653);
      assert.equal(result.images.filter(({ mediaType }) => mediaType === "video").length, 150);
      assert.deepEqual(result.warnings, []);
      assert.equal(requests.length, 331);
      assert.ok(requests.every(({ url }) => !/\/(?:p|reel)\//.test(new URL(url).pathname)),
        "Complete compact post responses avoid full HTML requests");
    }
  }

  // Some exact responses contain only one typed photo, or a shortened child
  // list with no count. Neither can override the profile's known slide count.
  for (const source of ["photo", "short-carousel"]) {
    const post = { code: "KNOWNCOUNT", user: { username: "alice" }, media_type: 8,
      carousel_media_count: 3, carousel_media: [1, 2, 3].map((slot) => ({
        media_type: 1, ...imageNode(`known-${slot}`, `https://scontent.cdninstagram.com/known-${slot}.jpg`)
      })) };
    let htmlRequests = 0;
    const result = await scan("https://www.instagram.com/alice/", {
      scripts: [script({ user: { pk: "42", username: "alice" } })]
    }, {}, async (url) => {
      const path = new URL(url).pathname;
      if (path === "/api/v1/feed/user/42/") {
        return jsonResponse(url, { items: [{ ...post, carousel_media: post.carousel_media.slice(0, 1) }],
          more_available: false });
      }
      if (path.startsWith("/api/v1/media/")) return jsonResponse(url, {}, { ok: false });
      if (path === "/api/graphql") return jsonResponse(url, { data: { xdt_shortcode_media:
        source === "photo" ? { code: post.code, user: post.user, ...post.carousel_media[0] }
          : { ...post, carousel_media_count: undefined, carousel_media: post.carousel_media.slice(0, 1) }
      } });
      htmlRequests += 1;
      return response(url, htmlDocument({ scripts: [{ value: { shortcode_media: post } }] }));
    });
    assert.equal(htmlRequests, 1, source);
    assert.equal(result.images.length, 3, source);
    assert.equal(result.profileCollection.complete, true, source);
    assert.deepEqual(result.warnings, [], source);
  }

  // A visible carousel marker can be the only evidence of additional slides.
  // A typed single-photo response must remain an incomplete cover when every
  // later lookup fails, even though Instagram supplied no exact slide count.
  {
    const code = "MARKEDCOVER";
    const result = await scan("https://www.instagram.com/alice/", {
      scripts: [script({ user: { pk: "42", username: "alice" } })],
      elements: [fakeDomElement("a", {
        attributes: { href: `/alice/p/${code}/` },
        children: [fakeDomElement("svg", { attributes: { "aria-label": "Carousel" } })]
      })]
    }, {}, async (url) => {
      const path = new URL(url).pathname;
      if (path === "/api/v1/feed/user/42/") {
        return jsonResponse(url, { items: [], more_available: false });
      }
      if (path.startsWith("/api/v1/media/")) return jsonResponse(url, { items: [{
        code, user: { username: "alice" }, media_type: 1,
        ...imageNode("marked-cover", "https://scontent.cdninstagram.com/marked-cover.jpg")
      }] });
      return response(url, "", { ok: false });
    });
    assert.equal(result.images.length, 1);
    assert.equal(result.profileCollection.complete, false);
    assert.ok(result.warnings.some(warning => /1 profile post/.test(warning)));
  }

  // Missing older pages, repeated cursors, and response errors must never
  // look like a complete account scan. Keep the collected files and stop.
  for (const failure of ["repeated-cursor", "request-failed", "document-limit", "graphql-error"]) {
    let requests = 0;
    let graphRequests = 0;
    const result = await scan("https://www.instagram.com/alice/", {
      scripts: [script({ data: { user: { pk: "42", username: "alice" } } })]
    }, { maxDocuments: failure === "document-limit" ? 2 : 32 }, async (url, init) => {
      requests += 1;
      if (init.method !== "POST") return jsonResponse(url, {}, { ok: false });
      graphRequests += 1;
      if (failure === "request-failed" && graphRequests === 2) return jsonResponse(url, {}, { ok: false });
      return jsonResponse(url, {
        ...(failure === "graphql-error" ? { errors: [{ message: "temporarily unavailable" }] } : {}),
        data: { xdt_api__v1__feed__user_timeline_graphql_connection: {
          edges: [{ node: { code: "KEPT123", user: { username: "alice" }, media_type: 1,
            ...imageNode("kept", "https://scontent.cdninstagram.com/kept.jpg") } }],
          page_info: { has_next_page: true, end_cursor: "REPEATED" }
        } }
      });
    });
    assert.equal(result.images.length, 1, failure);
    assert.equal(result.profileCollection.complete, false, failure);
    assert.ok(result.warnings.some((warning) => /scroll the profile to the end/.test(warning)), failure);
    assert.ok(requests <= (failure === "document-limit" ? 2 : 3), failure);
  }

  // Profile posts use the page's loaded query ID and name, so a rotation needs no release.
  {
    const graphRequests = [];
    const queryName = "PolarisProfilePostsTabContentQuery_connection";
    const result = await scan("https://www.instagram.com/alice/", {
      scripts: [script({ data: { user: { pk: "42", username: "alice" } } })],
      require: (name) => {
        if (name === `${queryName}$Parameters`) {
          return { params: { name: queryName, operationKind: "query", id: "11112222333344445" } };
        }
        if (name === "LSD") return { token: "fixture-lsd" };
        throw new Error(`Unexpected module ${name}`);
      }
    }, {}, async (url, init) => {
      if (init.method !== "POST") return jsonResponse(url, {}, { ok: false });
      graphRequests.push({ url, init, form: new URLSearchParams(init.body) });
      return jsonResponse(url, { data: { xdt_api__v1__feed__user_timeline_graphql_connection: {
        edges: [{ node: { code: "LOADED1", user: { username: "alice" }, media_type: 1,
          ...imageNode("loaded-1", "https://scontent.cdninstagram.com/loaded-1.jpg") } }],
        page_info: { has_next_page: false }
      } } });
    });
    assert.equal(new URL(graphRequests[0].url).pathname, "/api/graphql");
    assert.equal(graphRequests[0].form.get("doc_id"), "11112222333344445");
    assert.equal(graphRequests[0].form.get("fb_api_req_friendly_name"), queryName);
    assert.equal(graphRequests[0].init.headers["X-FB-Friendly-Name"], queryName);
    assert.equal(graphRequests[0].form.get("lsd"), "fixture-lsd");
    assert.ok(result.images.some((item) => item.url === "https://scontent.cdninstagram.com/loaded-1.jpg"));
  }

  // An incomplete history asks the person to scroll; request details go to the console.
  {
    const logged = [];
    const consoleInfo = console.info;
    console.info = (message) => logged.push(String(message));
    let result;
    try {
      result = await scan("https://www.instagram.com/alice/", {
        scripts: [script({ data: { user: { pk: "42", username: "alice" } } })]
      }, { includeProfileReels: true }, async (url, init) => {
        if (init.method !== "POST") return jsonResponse(url, {}, { ok: false });
        return jsonResponse(url, { errors: [{ message: "doc_id is no longer valid" }], data: null });
      });
    } finally {
      console.info = consoleInfo;
    }
    assert.deepEqual(result.warnings.filter((warning) => /scroll the profile/.test(warning)), [
      "Only the posts already loaded on the page were collected. To get every post, scroll the profile to the end, then scan again."
    ]);
    assert.ok(result.warnings.every((warning) => !/history could not be read|HTTP 403|GraphQL/.test(warning)));
    assert.deepEqual(logged, ["AnyDownload: Instagram history requests did not complete " +
      "(feed: HTTP 403; timeline: GraphQL error: doc_id is no longer valid; reels: GraphQL error: doc_id is no longer valid)"]);
  }

  // Unsupported Instagram pages fall back to the generic DOM collector, while
  // profile routes are owned by the Instagram adapter even when the feed is empty.
  {
    const unsupported = await scan("https://www.instagram.com/explore/", {});
    assert.equal(unsupported.handled, false);
    const reservedPrefixed = await scan("https://www.instagram.com/explore/p/ABC123/", {});
    assert.equal(reservedPrefixed.handled, false);
    const requests = [];
    const profile = await scan("https://www.instagram.com/alice/", {
      scripts: [script({ data: { user: { pk: "42", username: "alice" } } })]
    }, {}, async (url, init) => {
      requests.push({ url, init });
      return jsonResponse(url, { items: [], more_available: false });
    });
    assert.equal(profile.handled, true);
    assert.equal(profile.images.length, 0);
    assert.ok(profile.warnings.some((warning) => /profile posts/i.test(warning)));
    assert.equal(requests.length, 1);
    assert.match(requests[0].url, /\/api\/v1\/feed\/user\/42\/?\?count=12$/);
  }

  // Instagram can render the visible profile grid while rejecting the
  // session's profile-data API request. The adapter must still keep direct
  // media inside canonical post links, and must not call that primary API
  // failure an unavailable related page.
  {
    const requests = [];
    const result = await scan("https://www.instagram.com/alice/", {
      elements: [fakeDomElement("a", {
        attributes: { href: "/p/VISIBLE1/" },
        children: [fakeDomElement("img", {
          attributes: {
            src: "https://scontent.cdninstagram.com/profile-grid.jpg",
            alt: "Alice dancing"
          },
          width: 1080,
          height: 1350
        })]
      })]
    }, {}, async (url) => {
      requests.push(url);
      return jsonResponse(url, {}, { ok: false });
    });
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/profile-grid.jpg"
    ]);
    assert.deepEqual(result.images[0].instagramCollections, [{
      type: "post",
      id: "VISIBLE1",
      title: "",
      owner: "alice"
    }]);
    assert.deepEqual(requests.map((url) => new URL(url).pathname), [
      "/api/v1/users/web_profile_info/",
      "/api/graphql",
      `/api/v1/media/${instagramMediaIdFromShortcode("VISIBLE1")}/info/`,
      "/api/graphql",
      "/p/VISIBLE1/"
    ]);
    assert.ok(!result.warnings.some((warning) => /related Instagram page/i.test(warning)));
  }

  // When the profile feed API is unavailable, carousel markers in the visible
  // grid trigger the exact post endpoint so every slide replaces the cover.
  {
    const shortcode = "GRIDCAR123";
    const requests = [];
    const result = await scan("https://www.instagram.com/alice/", {
      elements: [fakeDomElement("a", {
        attributes: { href: `/alice/p/${shortcode}/` },
        children: [
          fakeDomElement("img", {
            attributes: { src: "https://scontent.cdninstagram.com/grid-cover.jpg" },
            width: 1080,
            height: 1350
          }),
          fakeDomElement("svg", { attributes: { "aria-label": "Carousel" } })
        ]
      })]
    }, {}, async (url) => {
      requests.push(url);
      const parsed = new URL(url);
      if (parsed.pathname === "/api/v1/users/web_profile_info/") {
        return jsonResponse(url, {}, { ok: false });
      }
      assert.equal(
        parsed.pathname,
        `/api/v1/media/${instagramMediaIdFromShortcode(shortcode)}/info/`
      );
      return jsonResponse(url, { items: [{
        code: shortcode,
        user: { username: "alice" },
        carousel_media: [
          imageNode("grid-1", "https://scontent.cdninstagram.com/grid-cover.jpg"),
          imageNode("grid-2", "https://scontent.cdninstagram.com/grid-second.jpg")
        ]
      }] });
    });
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/grid-cover.jpg",
      "https://scontent.cdninstagram.com/grid-second.jpg"
    ]);
    assert.equal(requests.length, 3);
    assert.deepEqual(result.images.map((item) => item.identityKey), [
      `instagram:post:alice:${shortcode}:1`,
      `instagram:post:alice:${shortcode}:2`
    ]);
  }

  // Private-profile grids link every post by a 39-character code: the
  // 11-character shortcode plus an opaque suffix. A signed-in session answers
  // an incomplete GraphQL request with its HTML page. Resolve each post through
  // media info for the prefix's pk, and stop sending GraphQL after the page.
  {
    const carousel = "DVpyEcsDKeCxHeJCRyWhOfOz24H94A-D421lEQ0";
    const single = "C17UWE4Nq5dpEYj9zbwArjDAzKujqdPg6eQtgQ0";
    const pk = (code) => instagramMediaIdFromShortcode(code.slice(0, 11));
    const user = { pk: "42", username: "alice" };
    const gridPost = (code, marker) => fakeDomElement("a", {
      attributes: { href: `/alice/p/${code}/` },
      children: [
        fakeDomElement("img", {
          attributes: { src: `https://scontent.cdninstagram.com/${code}-cover.jpg` },
          width: 1080,
          height: 1350
        }),
        ...(marker ? [fakeDomElement("svg", { attributes: { "aria-label": "Carousel" } })] : [])
      ]
    });
    const requests = [];
    const result = await scan("https://www.instagram.com/alice/", {
      elements: [gridPost(carousel, true), gridPost(single, false)]
    }, {}, async (url) => {
      const pathname = new URL(url).pathname;
      requests.push(pathname);
      if (pathname === "/api/v1/users/web_profile_info/") {
        return response(url, "<!DOCTYPE html><html>Page Not Found</html>", { ok: false });
      }
      if (pathname === "/api/graphql") {
        return response(url, "<!DOCTYPE html><html><head></head><body>Instagram</body></html>");
      }
      if (pathname === `/api/v1/media/${pk(carousel)}/info/`) {
        return jsonResponse(url, { items: [{ code: carousel, pk: pk(carousel), id: `${pk(carousel)}_42`,
          user, media_type: 8, carousel_media_count: 3, carousel_media: [1, 2, 3].map((slide) =>
            ({ media_type: 1, ...imageNode(`slide-${slide}`, `https://scontent.cdninstagram.com/slide-${slide}.jpg`) }))
        }] });
      }
      if (pathname === `/api/v1/media/${pk(single)}/info/`) {
        return jsonResponse(url, { items: [{ code: single, pk: pk(single), user, media_type: 1,
          ...imageNode("single", "https://scontent.cdninstagram.com/single.jpg") }] });
      }
      throw new Error(`Unexpected request ${pathname}`);
    });
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/slide-1.jpg",
      "https://scontent.cdninstagram.com/slide-2.jpg",
      "https://scontent.cdninstagram.com/slide-3.jpg",
      "https://scontent.cdninstagram.com/single.jpg"
    ]);
    assert.deepEqual(result.images.map((item) => item.instagramCollections[0].id),
      [carousel, carousel, carousel, single]);
    assert.deepEqual(requests.filter((pathname) => pathname === "/api/graphql"), ["/api/graphql"],
      "GraphQL is not retried after it answered with a page");
    assert.ok(!requests.some((pathname) => pathname.startsWith("/p/")), "Media info avoids post pages");
    assert.ok(!result.warnings.some((warning) => /could not resolve every slide/.test(warning)));
  }

  // A signed-in page sends GraphQL with its async flags, fb_dtsg, and the
  // query's provided variables, and Instagram answers as text/javascript. A
  // failed field on a returned post does not make the history incomplete.
  for (const dropped of [false, true]) {
    const queryName = "PolarisProfilePostsTabContentQuery_connection";
    const forms = [];
    const result = await scan("https://www.instagram.com/alice/", {
      cookie: "csrftoken=fixture-token; ds_user_id=777; sessionid=do-not-copy",
      scripts: [script({ data: { user: { pk: "42", username: "alice" } } })],
      require: (name) => {
        if (name === `${queryName}$Parameters`) {
          return { params: { name: queryName, operationKind: "query", id: "11112222333344445",
            providedVariables: {
              include_multi_captions: { get: () => true },
              __relay_internal__pv__PolarisMultiCaptionCarouselEnabledrelayprovider: { get: () => true },
              __relay_internal__pv__PolarisBrokenrelayprovider: { get() { throw new Error("unavailable"); } },
              __relay_internal__pv__PolarisObjectrelayprovider: { get: () => ({ nested: true }) }
            } } };
        }
        if (name === "LSD") return { token: "fixture-lsd" };
        if (name === "DTSGInitData") return { token: "fixture-dtsg:17:1730000000" };
        throw new Error(`Unexpected module ${name}`);
      }
    }, {}, async (url, init) => {
      if (init.method !== "POST") return jsonResponse(url, {}, { ok: false });
      const form = new URLSearchParams(init.body);
      forms.push(form);
      const node = (code, slides) => ({ code, user: { username: "alice" },
        ...(slides ? { media_type: 8, carousel_media_count: slides, carousel_media: Array.from(
          { length: slides }, (_, index) => ({ media_type: 1,
            ...imageNode(`${code}-${index}`, `https://scontent.cdninstagram.com/${code}-${index}.jpg`) })) }
          : { media_type: 1, ...imageNode(code, `https://scontent.cdninstagram.com/${code}.jpg`) }) });
      return response(url, JSON.stringify({
        data: { xdt_api__v1__feed__user_timeline_graphql_connection: {
          edges: [{ node: node("CAROUSEL1", 2) }, { node: node("PHOTO1") },
            ...(dropped ? [{ node: null }] : [])],
          page_info: { has_next_page: false, end_cursor: null }
        } },
        errors: [{ message: "A server error field_exception occured. Check server logs for details.",
          path: ["xdt_api__v1__feed__user_timeline_graphql_connection", "edges", dropped ? 2 : 0] }]
      }), { headers: { "content-type": "text/javascript; charset=utf-8" } });
    });
    const form = forms[0];
    assert.equal(form.get("av"), "777");
    assert.equal(form.get("__a"), "1");
    assert.equal(form.get("__comet_req"), "7");
    assert.equal(form.get("__d"), "www");
    assert.equal(form.get("fb_dtsg"), "fixture-dtsg:17:1730000000");
    assert.equal(form.get("lsd"), "fixture-lsd");
    assert.equal(form.get("doc_id"), "11112222333344445");
    const variables = JSON.parse(form.get("variables"));
    assert.equal(variables.username, "alice");
    assert.equal(variables.include_multi_captions, true);
    assert.equal(variables.__relay_internal__pv__PolarisMultiCaptionCarouselEnabledrelayprovider, true);
    assert.equal(variables.__relay_internal__pv__PolarisShortDramaEnabledrelayprovider, false);
    assert.ok(!("__relay_internal__pv__PolarisBrokenrelayprovider" in variables));
    assert.ok(!("__relay_internal__pv__PolarisObjectrelayprovider" in variables));
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/CAROUSEL1-0.jpg",
      "https://scontent.cdninstagram.com/CAROUSEL1-1.jpg",
      "https://scontent.cdninstagram.com/PHOTO1.jpg"
    ], String(dropped));
    assert.equal(result.profileCollection.complete, !dropped, String(dropped));
    assert.equal(result.warnings.some((warning) => /scroll the profile to the end/.test(warning)), dropped);
    assert.ok(!JSON.stringify(result).includes("fixture-dtsg"));
    assert.ok(!JSON.stringify(result).includes("do-not-copy"));
  }

  // A rate-limited GraphQL query has errors and no data. Stop at once and keep
  // the visible grid instead of spending more requests on post lookups.
  {
    const requests = [];
    const result = await scan("https://www.instagram.com/alice/", {
      scripts: [script({ data: { user: { pk: "42", username: "alice" } } })],
      elements: [fakeDomElement("a", {
        attributes: { href: "/alice/p/LIMITED1234/" },
        children: [fakeDomElement("img", {
          attributes: { src: "https://scontent.cdninstagram.com/limited-cover.jpg" },
          width: 1080,
          height: 1350
        })]
      })]
    }, {}, async (url, init) => {
      requests.push(new URL(url).pathname);
      if (init.method !== "POST") return jsonResponse(url, {}, { ok: false });
      return response(url, JSON.stringify({ errors: [{ message: "Rate limit exceeded",
        severity: "CRITICAL", code: 1675004 }] }), { headers: { "content-type": "text/javascript; charset=utf-8" } });
    });
    assert.equal(result.failure && result.failure.code, "rate_limited");
    assert.deepEqual(requests, ["/api/v1/feed/user/42/", "/api/graphql"]);
    assert.deepEqual(result.images.map((item) => item.url), ["https://scontent.cdninstagram.com/limited-cover.jpg"]);
  }

  // A loaded profile can mix many carousels with standalone photos and a reel.
  // Resolving a carousel must not suppress exact lookups for the other posts,
  // including a photo whose lazy grid thumbnail has not loaded yet.
  {
    const posts = Array.from({ length: 21 }, (_, index) => ({
      code: `MIXED${String(index + 1).padStart(3, "0")}`,
      user: { username: "alice" },
      ...(index < 18 ? {
        media_type: 8,
        carousel_media_count: 2,
        carousel_media: [1, 2].map((slide) => imageNode(
          `mixed-${index}-${slide}`, `https://scontent.cdninstagram.com/mixed-${index}-${slide}.jpg`
        ))
      } : index === 20 ? {
        media_type: 2,
        ...videoNode("mixed-reel", "https://scontent.cdninstagram.com/mixed-reel.mp4",
          "https://scontent.cdninstagram.com/mixed-reel.jpg")
      } : {
        media_type: 1,
        ...imageNode(`mixed-${index}`, `https://scontent.cdninstagram.com/mixed-${index}.jpg`)
      })
    }));
    const requests = [];
    const result = await scan("https://www.instagram.com/alice/", {
      scripts: [script({ data: { user: { pk: "42", username: "alice" } } })],
      elements: posts.map((post, index) => fakeDomElement("a", {
        attributes: { href: `/alice/${index === 20 ? "reel" : "p"}/${post.code}/` },
        children: [
          fakeDomElement("img", {
            attributes: index === 19 ? {} : {
              src: `https://scontent.cdninstagram.com/mixed-cover-${index}.jpg`
            },
            width: 480, height: 600
          }),
          ...(index < 18 ? [fakeDomElement("svg", {
            attributes: { "aria-label": "Carousel" }
          })] : [])
        ]
      }))
    }, {}, async (url) => {
      requests.push(url);
      const pathname = new URL(url).pathname;
      const post = posts.find((candidate) =>
        pathname === `/api/v1/media/${instagramMediaIdFromShortcode(candidate.code)}/info/`
      );
      return jsonResponse(url, post ? { items: [post] } : {}, { ok: Boolean(post) });
    });
    assert.deepEqual([...new Set(result.images.map((item) => item.instagramCollections[0].id))],
      posts.map((post) => post.code));
    assert.equal(result.images.length, 39);
    assert.equal(result.images.at(-1).url, "https://scontent.cdninstagram.com/mixed-reel.mp4");
    assert.equal(result.images.at(-1).mediaType, "video");
    assert.ok(result.images.every((item) => !item.url.includes("mixed-cover")));
    assert.equal(requests.length, 23, "All 21 posts fit within the existing 32-document budget");
  }

  // Exhausted network work must still retain every usable, unresolved grid
  // photo. A duplicate unloaded anchor must not hide its later loaded copy,
  // and covers must not overwrite resolved slides or add other owners' posts.
  {
    const cover = (href, name) => fakeDomElement("a", {
      attributes: { href },
      children: name ? [fakeDomElement("img", {
        attributes: { src: `https://scontent.cdninstagram.com/${name}.jpg` },
        width: 1440, height: 1800
      })] : []
    });
    let requests = 0;
    const result = await scan("https://www.instagram.com/alice/", {
      scripts: [script({ data: { user: {
        pk: "42", username: "alice",
        edge_owner_to_timeline_media: { edges: [{ node: {
          code: "RESOLVED1", user: { username: "alice" },
          carousel_media: [
            imageNode("resolved-1", "https://scontent.cdninstagram.com/resolved-1.jpg"),
            imageNode("resolved-2", "https://scontent.cdninstagram.com/resolved-2.jpg")
          ]
        } }] }
      } } })],
      elements: [
        cover("/alice/p/RESOLVED1/", "incorrect-cover"),
        cover("/alice/p/RECOVER1/"),
        cover("/alice/p/RECOVER1/", "recovered-1"),
        cover("/p/RECOVER2/", "recovered-2"),
        cover("/bob/p/OTHER123/", "other-owner"),
        cover("https://instagram.com.evil.test/p/EVIL123/", "other-host"),
        cover("/stories/highlights/123/", "highlight-cover"),
        cover("/alice/reel/REEL999/", "reel-poster")
      ]
    }, { maxDocuments: 1 }, async (url) => {
      requests += 1;
      return jsonResponse(url, {}, { ok: false });
    });
    assert.equal(requests, 1);
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/resolved-1.jpg",
      "https://scontent.cdninstagram.com/resolved-2.jpg",
      "https://scontent.cdninstagram.com/recovered-1.jpg",
      "https://scontent.cdninstagram.com/recovered-2.jpg"
    ]);
    assert.ok(result.warnings.some((warning) => /bounded document/i.test(warning)));
  }

  // Missing standalone photos and reels can also be resolved from their exact
  // HTML when the media-info API is rejected. Only the matching owned post is
  // accepted, and a resolved video must not be overwritten by its grid poster.
  {
    const posts = [
      { code: "HTMLPHOTO", media_type: 1, user: { username: "alice" },
        ...imageNode("html-photo", "https://scontent.cdninstagram.com/html-photo.jpg") },
      { code: "HTMLREEL1", media_type: 2, user: { username: "alice" },
        ...videoNode("html-reel", "https://scontent.cdninstagram.com/html-reel.mp4",
          "https://scontent.cdninstagram.com/html-reel.jpg") }
    ];
    const requests = [];
    const result = await scan("https://www.instagram.com/alice/", {
      scripts: [script({ data: { user: { pk: "42", username: "alice" } } })],
      elements: posts.map((post) => fakeDomElement("a", {
        attributes: { href: `/alice/${post.media_type === 2 ? "reel" : "p"}/${post.code}/` },
        children: [fakeDomElement("img", {
          attributes: { src: `https://scontent.cdninstagram.com/${post.code}-cover.jpg` },
          width: 1440, height: 1800
        })]
      }))
    }, {}, async (url) => {
      const pathname = new URL(url).pathname;
      requests.push(pathname);
      const post = posts.find((item) =>
        pathname === `/${item.media_type === 2 ? "reel" : "p"}/${item.code}/`
      );
      if (!post) return jsonResponse(url, {}, { ok: false });
      return response(url, htmlDocument({ scripts: [{ value: {
        unrelated: { ...post, code: "UNRELATED", user: { username: "bob" } },
        wrongOwner: { ...post, user: { username: "bob" } },
        data: { xig_polaris_media: { if_not_gated_logged_out: post } }
      } }] }));
    });
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/html-photo.jpg",
      "https://scontent.cdninstagram.com/html-reel.mp4"
    ]);
    assert.deepEqual(result.images.map((item) => item.mediaType), ["image", "video"]);
    assert.equal(requests.length, 8);
    assert.ok(requests.includes("/p/HTMLPHOTO/"));
    assert.ok(requests.includes("/reel/HTMLREEL1/"));
  }

  // Independent visible-grid carousel lookups run with bounded concurrency,
  // while results remain in the source-anchor order even when responses finish
  // out of order.
  {
    const shortcodes = ["PARCAR001", "PARCAR002", "PARCAR003"];
    let activeRequests = 0;
    let maximumActiveRequests = 0;
    const elements = shortcodes.map((shortcode, index) => fakeDomElement("a", {
      attributes: { href: `/alice/p/${shortcode}/` },
      children: [
        fakeDomElement("img", {
          attributes: { src: `https://scontent.cdninstagram.com/parallel-cover-${index + 1}.jpg` },
          width: 1080,
          height: 1350
        }),
        fakeDomElement("svg", { attributes: { "aria-label": "Carousel" } })
      ]
    }));
    const result = await scan("https://www.instagram.com/alice/", {
      scripts: [script({ data: { user: { pk: "42", username: "alice" } } })],
      elements
    }, {}, async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/api/v1/feed/user/42/") {
        return jsonResponse(url, { items: [], more_available: false });
      }
      const shortcodeIndex = shortcodes.findIndex((shortcode) =>
        parsed.pathname === `/api/v1/media/${instagramMediaIdFromShortcode(shortcode)}/info/`
      );
      assert.ok(shortcodeIndex >= 0, `Unexpected Instagram request: ${url}`);
      activeRequests += 1;
      maximumActiveRequests = Math.max(maximumActiveRequests, activeRequests);
      await new Promise((resolve) => setTimeout(resolve, (shortcodes.length - shortcodeIndex) * 5));
      activeRequests -= 1;
      const shortcode = shortcodes[shortcodeIndex];
      return jsonResponse(url, { items: [{
        code: shortcode,
        user: { username: "alice" },
        carousel_media: [
          imageNode(`parallel-${shortcodeIndex}-1`, `https://scontent.cdninstagram.com/parallel-${shortcodeIndex + 1}-1.jpg`),
          imageNode(`parallel-${shortcodeIndex}-2`, `https://scontent.cdninstagram.com/parallel-${shortcodeIndex + 1}-2.jpg`)
        ]
      }] });
    });
    assert.equal(maximumActiveRequests, 3);
    assert.deepEqual(result.images.map((item) => item.url), shortcodes.flatMap((_shortcode, index) => [
      `https://scontent.cdninstagram.com/parallel-${index + 1}-1.jpg`,
      `https://scontent.cdninstagram.com/parallel-${index + 1}-2.jpg`
    ]));
  }

  // A profile item keeps a stable post/slot identity when Instagram rotates
  // the signed CDN URL that backs the same media.
  {
    const firstVariant = {
      code: "ROTATE1",
      user: { username: "alice" },
      ...imageNode(
        "rotate-1",
        "https://scontent.cdninstagram.com/rotate.jpg?expires=100&signature=old"
      )
    };
    const refreshedVariant = {
      code: "ROTATE1",
      user: { username: "alice" },
      ...imageNode(
        "rotate-1",
        "https://scontent.cdninstagram.com/rotate.jpg?expires=200&signature=new"
      )
    };
    const result = await scan("https://www.instagram.com/alice/", {
      scripts: [script({ data: { user: {
        pk: "42",
        username: "alice",
        edge_owner_to_timeline_media: {
          edges: [{ node: firstVariant }, { node: refreshedVariant }]
        }
      } } })]
    }, {}, async (url) => jsonResponse(url, {
      items: [],
      more_available: false
    }));
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/rotate.jpg?expires=200&signature=new"
    ]);
    assert.equal(result.images[0].identityKey, "instagram:post:alice:ROTATE1:1");
  }

  // Current Relay profile payloads omit the username from the profile wrapper
  // and expose post covers as display_uri inside a Polaris timeline. Preserve
  // every server-rendered post even when its lazy grid image has not loaded.
  // A carousel cover is expanded from the exact post's complete Relay payload.
  {
    const requests = [];
    const result = await scan("https://www.instagram.com/alice/", {
      scripts: [script({ require: [["RelayPrefetchedStreamCache", "next", [], [{
        result: { data: { xig_user_by_username: {
          pk: "42",
          polaris_ordered_timeline_connection: {
            edges: [
              { node: {
                __typename: "XIGPolarisImageMedia",
                pk: "1001",
                code: "RELAY1",
                media_type: 1,
                display_uri: "https://scontent.cdninstagram.com/relay-1.jpg",
                user: { pk: "42", username: "alice" }
              } },
              { node: {
                __typename: "XIGPolarisCarouselMedia",
                pk: "1002",
                code: "RELAY2",
                media_type: 8,
                carousel_media_count: 7,
                display_uri: "https://scontent.cdninstagram.com/relay-2.jpg",
                user: { pk: "42", username: "alice" }
              } }
            ],
            page_info: { end_cursor: "RELAY-CURSOR", has_next_page: true }
          }
        } } }
      }]]]})]
    }, {}, async (url) => {
      requests.push(url);
      const parsed = new URL(url);
      if (parsed.pathname === "/p/RELAY2/") {
        const fullCarousel = {
          code: "RELAY2",
          user: { username: "alice" },
          carousel_media_count: 7,
          carousel_media: [
            imageNode("relay-2-a", "https://scontent.cdninstagram.com/relay-2.jpg"),
            imageNode("relay-2-b", "https://scontent.cdninstagram.com/relay-2-b.jpg"),
            imageNode("relay-2-c", "https://scontent.cdninstagram.com/relay-2-c.jpg"),
            imageNode("relay-2-d", "https://scontent.cdninstagram.com/relay-2-d.jpg"),
            imageNode("relay-2-e", "https://scontent.cdninstagram.com/relay-2-e.jpg"),
            videoNode("relay-2-f", "https://scontent.cdninstagram.com/relay-2-f.mp4",
              "https://scontent.cdninstagram.com/relay-2-f.jpg"),
            imageNode("relay-2-g", "https://scontent.cdninstagram.com/relay-2-g.jpg")
          ]
        };
        return response(url, htmlDocument({ scripts: [{ value: {
          require: [["RelayPrefetchedStreamCache", "next", [], [{
            result: { data: { xig_polaris_media: { if_not_gated_logged_out: fullCarousel } } }
          }]]]
        } }] }));
      }
      if (parsed.pathname !== "/api/v1/feed/user/42/") {
        return jsonResponse(url, {}, { ok: false });
      }
      assert.equal(parsed.pathname, "/api/v1/feed/user/42/");
      return jsonResponse(url, {
        items: [{
          code: "FEED3",
          user: { username: "alice" },
          ...imageNode("feed-3", "https://scontent.cdninstagram.com/feed-3.jpg")
        }],
        more_available: false
      });
    });
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/relay-1.jpg",
      "https://scontent.cdninstagram.com/relay-2.jpg",
      "https://scontent.cdninstagram.com/relay-2-b.jpg",
      "https://scontent.cdninstagram.com/relay-2-c.jpg",
      "https://scontent.cdninstagram.com/relay-2-d.jpg",
      "https://scontent.cdninstagram.com/relay-2-e.jpg",
      "https://scontent.cdninstagram.com/relay-2-f.mp4",
      "https://scontent.cdninstagram.com/relay-2-g.jpg",
      "https://scontent.cdninstagram.com/feed-3.jpg"
    ]);
    assert.deepEqual(result.images.map((item) => item.instagramCollections[0].id), [
      "RELAY1", "RELAY2", "RELAY2", "RELAY2", "RELAY2", "RELAY2", "RELAY2", "RELAY2", "FEED3"
    ]);
    assert.equal(result.images[6].mediaType, "video");
    assert.deepEqual(requests.map((url) => new URL(url).pathname), [
      "/api/v1/feed/user/42/",
      `/api/v1/media/${instagramMediaIdFromShortcode("RELAY2")}/info/`,
      "/api/graphql",
      "/p/RELAY2/"
    ]);
    assert.ok(!result.warnings.some((warning) => /could not resolve every slide/i.test(warning)));
  }

  // Profile feeds are paged with the signed-in session. Every carousel child
  // is kept in source order and media owned by another account is rejected.
  {
    const requests = [];
    const firstCarousel = {
      code: "FEED2",
      user: { username: "alice" },
      carousel_media: [
        imageNode("feed-2-a", "https://scontent.cdninstagram.com/feed-2-a.jpg"),
        imageNode("feed-2-b", "https://scontent.cdninstagram.com/feed-2-b.jpg")
      ]
    };
    const result = await scan("https://www.instagram.com/alice/", {
      scripts: [script({ data: { user: { pk: "42", username: "alice" } } })]
    }, {}, async (url, init) => {
      requests.push({ url, init });
      const parsed = new URL(url);
      assert.equal(parsed.pathname, "/api/v1/feed/user/42/");
      assert.equal(parsed.searchParams.get("count"), "12");
      if (!parsed.searchParams.has("max_id")) {
        return jsonResponse(url, {
          items: [
            {
              code: "FEED1",
              user: { username: "alice" },
              ...imageNode("feed-1", "https://scontent.cdninstagram.com/feed-1.jpg")
            },
            firstCarousel,
            {
              code: "OTHER1",
              user: { username: "bob" },
              ...imageNode("other-1", "https://scontent.cdninstagram.com/not-alice.jpg")
            }
          ],
          more_available: true,
          next_max_id: "CURSOR-2"
        });
      }
      assert.equal(parsed.searchParams.get("max_id"), "CURSOR-2");
      return jsonResponse(url, {
        items: [{
          code: "FEED3",
          user: { username: "alice" },
          ...imageNode("feed-3", "https://scontent.cdninstagram.com/feed-3.jpg")
        }],
        more_available: false
      });
    });
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/feed-1.jpg",
      "https://scontent.cdninstagram.com/feed-2-a.jpg",
      "https://scontent.cdninstagram.com/feed-2-b.jpg",
      "https://scontent.cdninstagram.com/feed-3.jpg"
    ]);
    assert.deepEqual(result.images.map((item) => item.instagramCollections[0].id), [
      "FEED1", "FEED2", "FEED2", "FEED3"
    ]);
    assert.ok(result.images.every((item) =>
      item.instagramCollections[0].type === "post" &&
      item.instagramCollections[0].owner === "alice"
    ));
    assert.equal(requests.length, 2, "Pagination must stop after more_available becomes false");
    assert.ok(requests.every((item) => item.init.credentials === "include"));
    assert.ok(requests.every((item) =>
      item.init.headers["X-IG-App-ID"] === "936619743392459"
    ));
  }

  // If hydration omits the user pk, web_profile_info supplies both the pk and
  // any initial timeline data before normal feed traversal begins.
  {
    const requests = [];
    const result = await scan("https://www.instagram.com/alice/", {}, {}, async (url, init) => {
      requests.push({ url, init });
      const parsed = new URL(url);
      if (parsed.pathname === "/api/v1/users/web_profile_info/") {
        assert.equal(parsed.searchParams.get("username"), "alice");
        return jsonResponse(url, { data: { user: {
          id: "55",
          username: "alice",
          edge_owner_to_timeline_media: { edges: [{ node: {
            shortcode: "INITIAL1",
            owner: { username: "alice" },
            ...imageNode("initial-1", "https://scontent.cdninstagram.com/initial-1.jpg")
          } }] }
        } } });
      }
      assert.equal(parsed.pathname, "/api/v1/feed/user/55/");
      return jsonResponse(url, { items: [], more_available: false });
    });
    assert.deepEqual(requests.map((item) => new URL(item.url).pathname), [
      "/api/v1/users/web_profile_info/",
      "/api/v1/feed/user/55/"
    ]);
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/initial-1.jpg"
    ]);
    assert.equal(result.images[0].instagramCollections[0].id, "INITIAL1");
    assert.ok(requests.every((item) => item.init.credentials === "include"));
  }

  // React runtime state can hold sparse arrays. Walking them for profile posts
  // must skip the holes instead of destructuring undefined entries.
  {
    const runtimeNode = fakeDomElement("main");
    const sparse = [];
    sparse[3] = { route: { username: "alice", userID: "55" } };
    runtimeNode["__reactProps$fixture"] = { queue: sparse, hooks: new Array(4) };
    const result = await scan("https://www.instagram.com/alice/", {
      elements: [runtimeNode]
    }, {}, async (url) => {
      const parsed = new URL(url);
      assert.equal(parsed.pathname, "/api/v1/feed/user/55/");
      return jsonResponse(url, { items: [{
        code: "SPARSE1",
        user: { username: "alice" },
        ...imageNode("sparse-1", "https://scontent.cdninstagram.com/sparse-1.jpg")
      }], more_available: false });
    });
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/sparse-1.jpg"
    ], "Holes in runtime arrays must not stop profile post collection");
  }

  // Modern profile pages keep the target user ID in React route props while
  // rejecting the legacy profile-info endpoint. Reuse that ID for stories.
  {
    const runtimeNode = fakeDomElement("main");
    runtimeNode["__reactProps$fixture"] = {
      route: { username: "alice", userID: "42" }
    };
    const requests = [];
    const result = await scan("https://www.instagram.com/alice/", {
      elements: [
        ...Array.from({ length: 130 }, () => fakeDomElement("div")),
        runtimeNode
      ]
    }, {
      includeProfilePosts: false,
      includeStories: true,
      includeHighlights: false
    }, async (url) => {
      requests.push(url);
      const parsed = new URL(url);
      assert.equal(parsed.pathname, "/api/v1/feed/reels_media/");
      assert.equal(parsed.searchParams.get("reel_ids"), "42");
      return jsonResponse(url, { reels: { "42": {
        id: "42",
        user: { username: "alice" },
        items: [imageNode("runtime-story", "https://scontent.cdninstagram.com/runtime-story.jpg")]
      } } });
    });
    assert.equal(requests.length, 1);
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/runtime-story.jpg"
    ]);
  }

  // A partial active-slide hydration does not suppress the exact API fallback;
  // the full carousel replaces that incomplete view without related media.
  {
    let fetchCount = 0;
    const active = {
      shortcode: "POST123",
      owner: { username: "alice" },
      accessibility_caption: "Alice's post",
      ...imageNode("1", "https://scontent.cdninstagram.com/post-visible.jpg", 1440, 1800)
    };
    const unrelated = {
      shortcode: "OTHER999",
      owner: { username: "mallory" },
      ...imageNode("2", "https://scontent.cdninstagram.com/recommendation.jpg")
    };
    const result = await scan("https://www.instagram.com/p/POST123/", {
      scripts: [script({ data: { xdt_shortcode_media: active }, suggested: unrelated })]
    }, {
      includeRelated: true,
      includeStories: true,
      includeHighlights: true
    }, async (url, init) => {
      fetchCount += 1;
      assert.equal(
        new URL(url).pathname,
        `/api/v1/media/${instagramMediaIdFromShortcode("POST123")}/info/`
      );
      assert.equal(init.credentials, "include");
      return jsonResponse(url, { items: [{
        code: "POST123",
        owner: { username: "alice" },
        carousel_media: [
          {
            ...imageNode("1", "https://scontent.cdninstagram.com/post-large.jpg", 1440, 1800),
            accessibility_caption: "Alice's post"
          },
          imageNode("3", "https://scontent.cdninstagram.com/post-second.jpg")
        ]
      }, unrelated] });
    });
    assert.equal(result.handled, true);
    assert.equal(result.images.length, 2);
    assert.equal(result.images[0].url, "https://scontent.cdninstagram.com/post-large.jpg");
    assert.equal(result.images[0].previewUrl, "https://scontent.cdninstagram.com/post-large.jpg?size=small");
    assert.equal(result.images[0].width, 1440);
    assert.equal(result.images[0].height, 1800);
    assert.equal(result.images[0].alt, "Alice's post");
    assert.equal(result.images[0].mediaType, "image");
    assert.equal(result.images[1].url, "https://scontent.cdninstagram.com/post-second.jpg");
    assert.equal(fetchCount, 1);
    assert.deepEqual(result.images[0].instagramCollections, [{
      type: "post",
      id: "POST123",
      title: "",
      owner: "alice"
    }]);
  }

  // Every sidecar child is emitted once and in source order regardless of the
  // current img_index. Progressive video selection prefers the largest variant.
  {
    const carousel = {
      shortcode: "CAROUSEL1",
      owner: { username: "alice" },
      edge_sidecar_to_children: {
        edges: [
          { node: { ...imageNode("POLARIS_11", "https://scontent.cdninstagram.com/slide-1.jpg"), pk: "11" } },
          { node: { ...videoNode(
            "12",
            "https://scontent.cdninstagram.com/slide-2.mp4",
            "https://scontent.cdninstagram.com/slide-2-poster.jpg"
          ), id: "POLARIS_12", pk: "12" } },
          { node: { ...imageNode("POLARIS_13", "https://scontent.cdninstagram.com/slide-3.webp"), pk: "13" } }
        ]
      }
    };
    const result = await scan(
      "https://www.instagram.com/p/CAROUSEL1/?img_index=2",
      { scripts: [script({ graphql: { shortcode_media: carousel } })] }
    );
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/slide-1.jpg",
      "https://scontent.cdninstagram.com/slide-2.mp4",
      "https://scontent.cdninstagram.com/slide-3.webp"
    ]);
    assert.equal(result.images[1].mediaType, "video");
    assert.equal(result.images[1].mimeType, "video/mp4");
    assert.equal(result.images[1].duration, 12.5);
    assert.equal(
      result.images[1].previewUrl,
      "https://scontent.cdninstagram.com/slide-2-poster.jpg?size=small"
    );
    assert.deepEqual(result.images.map((item) => item.kinds[0]), [
      "Instagram carousel 1/3 image",
      "Instagram carousel 2/3 video",
      "Instagram carousel 3/3 image"
    ]);
  }

  // When the live SPA no longer exposes its post payload, the canonical exact
  // post HTML is fetched with the current session and remains shortcode-scoped.
  {
    const shortcode = "HTML123";
    const requests = [];
    const target = {
      code: shortcode,
      user: { username: "alice" },
      carousel_media: [
        imageNode("html-1", "https://scontent.cdninstagram.com/html-1.jpg"),
        videoNode(
          "html-2",
          "https://scontent.cdninstagram.com/html-2.mp4",
          "https://scontent.cdninstagram.com/html-2-poster.jpg"
        ),
        imageNode("html-3", "https://scontent.cdninstagram.com/html-3.jpg")
      ]
    };
    const unrelated = {
      code: "OTHER999",
      user: { username: "mallory" },
      ...imageNode("html-other", "https://scontent.cdninstagram.com/html-other.jpg")
    };
    const result = await scan(
      `https://www.instagram.com/p/${shortcode}/?img_index=2`,
      {},
      {},
      async (url, init) => {
        requests.push({ url, init });
        if (new URL(url).pathname !== `/p/${shortcode}/`) {
          return jsonResponse(url, { items: [] }, { ok: false });
        }
        return response(
          `https://www.instagram.com/p/${shortcode}/`,
          htmlDocument({ scripts: [{ value: {
            data: { xig_polaris_media: target },
            suggested: unrelated
          } }] })
        );
      }
    );
    assert.equal(requests.length, 3);
    const htmlRequest = requests[2];
    assert.equal(new URL(htmlRequest.url).pathname, `/p/${shortcode}/`);
    assert.equal(htmlRequest.init.method, "GET");
    assert.equal(htmlRequest.init.credentials, "include");
    assert.equal(htmlRequest.init.cache, "no-store");
    assert.match(htmlRequest.init.headers.Accept, /text\/html/i);
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/html-1.jpg",
      "https://scontent.cdninstagram.com/html-2.mp4",
      "https://scontent.cdninstagram.com/html-3.jpg"
    ]);
    assert.equal(result.images[1].mediaType, "video");
    assert.ok(result.images.every((item) =>
      item.instagramCollections.length === 1 &&
      item.instagramCollections[0].type === "post" &&
      item.instagramCollections[0].id === shortcode &&
      item.instagramCollections[0].owner === "alice"
    ));
  }

  // A fetched script must identify the requested post. A generic
  // `shortcode_media` property is not sufficient evidence on its own.
  {
    const shortcode = "IDENTITY123";
    let requestCount = 0;
    const result = await scan(`https://www.instagram.com/p/${shortcode}/`, {}, {},
      async (url) => {
        requestCount += 1;
        if (new URL(url).pathname === `/p/${shortcode}/`) {
          return response(url, htmlDocument({ scripts: [{ value: {
            shortcode_media: imageNode(
              "identity-less",
              "https://scontent.cdninstagram.com/identity-less.jpg"
            )
          } }] }));
        }
        return jsonResponse(url, { items: [] }, { ok: false });
      });
    assert.deepEqual(result.images, []);
    assert.equal(requestCount, 3);
  }

  // If canonical HTML is unavailable, the shortcode is decoded without Number
  // precision loss and the authenticated numeric media-info response supplies
  // every exact carousel child.
  {
    const shortcode = "MEDIA_123";
    const mediaId = instagramMediaIdFromShortcode(shortcode);
    const requests = [];
    const target = {
      code: shortcode,
      user: { username: "alice" },
      carousel_media: [
        imageNode("info-1", "https://scontent.cdninstagram.com/info-1.jpg"),
        imageNode("info-2", "https://scontent.cdninstagram.com/info-2.jpg")
      ]
    };
    const result = await scan(`https://www.instagram.com/p/${shortcode}/`, {}, {}, async (url, init) => {
      requests.push({ url, init });
      const parsed = new URL(url);
      assert.equal(parsed.pathname, `/api/v1/media/${mediaId}/info/`);
      assert.equal(init.method, "GET");
      assert.equal(init.credentials, "include");
      assert.equal(init.cache, "no-store");
      assert.equal(init.headers["X-IG-App-ID"], "936619743392459");
      assert.match(init.headers.Accept, /json/i);
      return jsonResponse(url, {
        items: [target, {
          code: "OTHER999",
          user: { username: "mallory" },
          ...imageNode("info-other", "https://scontent.cdninstagram.com/info-other.jpg")
        }]
      });
    });
    assert.equal(requests.length, 1);
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/info-1.jpg",
      "https://scontent.cdninstagram.com/info-2.jpg"
    ]);
  }

  // The observed opaque private-share permalink maps to its conventional
  // 11-character media prefix. Both exact endpoints remain session-scoped and
  // validate that canonical alias before accepting the full carousel.
  {
    const shortcode = "DVgyxbajZDTFJgFEu-CMuaiNuJSiQQhfJ_U8YY0";
    const canonicalShortcode = "DVgyxbajZDT";
    const canonicalMediaId = instagramMediaIdFromShortcode(canonicalShortcode);
    const requests = [];
    const result = await scan(`https://www.instagram.com/p/${shortcode}/?img_index=1`, {}, {},
      async (url, init) => {
        requests.push({ url, init });
        const parsed = new URL(url);
        if (requests.length === 1) {
          assert.equal(parsed.pathname, `/api/v1/media/${canonicalMediaId}/info/`);
          return jsonResponse(url, { items: [] }, { ok: false });
        }
        assert.equal(parsed.pathname, "/api/graphql");
        assert.equal(init.method, "POST");
        const form = new URLSearchParams(init.body);
        assert.equal(form.get("doc_id"), "29471655712522340");
        assert.equal(form.get("fb_api_req_friendly_name"), "PolarisPostRootQuery");
        const variables = JSON.parse(form.get("variables"));
        assert.deepEqual(variables, {
          shortcode: canonicalShortcode,
          __relay_internal__pv__PolarisShortDramaEnabledrelayprovider: false,
          __relay_internal__pv__PolarisThreadsStyleCommentsEnabledrelayprovider: false,
          __relay_internal__pv__PolarisMultiCaptionCarouselEnabledrelayprovider: false
        });
        assert.equal(init.credentials, "include");
        assert.equal(init.cache, "no-store");
        assert.equal(init.headers["X-IG-App-ID"], "936619743392459");
        return jsonResponse(url, {
          data: {
            xdt_api__v1__media__shortcode__web_info: {
              items: [{
                code: canonicalShortcode,
                user: { username: "alice" },
                carousel_media: [
                  imageNode("query-1", "https://scontent.cdninstagram.com/query-1.jpg"),
                  imageNode("query-2", "https://scontent.cdninstagram.com/query-2.jpg")
                ]
              }, {
                code: "OTHER999",
                ...imageNode("query-other", "https://scontent.cdninstagram.com/query-other.jpg")
              }]
            }
          },
          status: "ok"
        });
      });
    assert.equal(requests.length, 2);
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/query-1.jpg",
      "https://scontent.cdninstagram.com/query-2.jpg"
    ]);
  }

  // A redirected canonical response for another shortcode is never trusted.
  // Subsequent bounded fallbacks may run, but unrelated media cannot leak into
  // the exact-post result when all of them fail.
  {
    const requests = [];
    const result = await scan("https://www.instagram.com/p/STRICT123/", {}, {}, async (url) => {
      requests.push(url);
      if (new URL(url).pathname === "/p/STRICT123/") {
        return response(
          "https://www.instagram.com/p/OTHER999/",
          htmlDocument({ scripts: [{ value: { shortcode_media: {
            shortcode: "STRICT123",
            user: { username: "alice" },
            ...imageNode("redirected", "https://scontent.cdninstagram.com/redirected.jpg")
          } } }] })
        );
      }
      return jsonResponse(url, { items: [] }, { ok: false });
    });
    assert.equal(result.handled, true);
    assert.deepEqual(result.images, []);
    assert.ok(requests.length >= 1 && requests.length <= 3, "Exact fallbacks must stay bounded");
    assert.ok(result.warnings.some((warning) => /downloadable post media/i.test(warning)));
  }

  // React's current exact-viewer props can still supply the full carousel
  // without any network fallback. Unrelated prefetched posts remain excluded.
  {
    let fetchCount = 0;
    const runtimeNode = fakeDomElement("div");
    runtimeNode["__reactProps$fixture"] = {
      children: {
        currentPost: {
          code: "RUNTIME123",
          user: { username: "alice" },
          carousel_media: [
            imageNode("runtime-1", "https://scontent.cdninstagram.com/runtime-1.jpg"),
            imageNode("runtime-2", "https://scontent.cdninstagram.com/runtime-2.jpg")
          ]
        },
        suggestedPost: {
          code: "OTHER999",
          user: { username: "mallory" },
          ...imageNode("runtime-other", "https://scontent.cdninstagram.com/runtime-other.jpg")
        }
      }
    };
    const result = await scan("https://www.instagram.com/p/RUNTIME123/?img_index=2", {
      elements: [runtimeNode]
    }, {}, async () => {
      fetchCount += 1;
      throw new Error("Current exact-viewer runtime data must avoid fallback fetches.");
    });
    assert.equal(fetchCount, 0);
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/runtime-1.jpg",
      "https://scontent.cdninstagram.com/runtime-2.jpg"
    ]);
  }

  // The final DOM fallback is restricted to the exact viewer. It keeps large
  // post media while excluding avatars and large media in sibling articles.
  {
    const exactLink = fakeDomElement("a", {
      attributes: { href: "/p/DOM123/" }
    });
    const avatar = fakeDomElement("img", {
      attributes: {
        src: "https://scontent.cdninstagram.com/avatar.jpg",
        alt: "alice's profile picture"
      },
      width: 150,
      height: 150
    });
    const first = fakeDomElement("img", {
      attributes: { src: "https://scontent.cdninstagram.com/dom-1.jpg", alt: "Post photo" },
      width: 1080,
      height: 1350
    });
    const second = fakeDomElement("img", {
      attributes: { src: "https://scontent.cdninstagram.com/dom-2.jpg", alt: "Post photo" },
      width: 1080,
      height: 1350
    });
    const exactArticle = fakeDomElement("article", {
      attributes: { "data-shortcode": "DOM123" },
      children: [exactLink, avatar, first, second]
    });
    const dialog = fakeDomElement("div", {
      attributes: { role: "dialog", "aria-label": "Post viewer" },
      children: [exactArticle]
    });
    const unrelatedArticle = fakeDomElement("article", {
      children: [
        fakeDomElement("a", { attributes: { href: "/p/OTHER999/" } }),
        fakeDomElement("img", {
          attributes: { src: "https://scontent.cdninstagram.com/dom-unrelated-1.jpg" },
          width: 1440,
          height: 1800
        }),
        fakeDomElement("img", {
          attributes: { src: "https://scontent.cdninstagram.com/dom-unrelated-2.jpg" },
          width: 1440,
          height: 1800
        }),
        fakeDomElement("img", {
          attributes: { src: "https://scontent.cdninstagram.com/dom-unrelated-3.jpg" },
          width: 1440,
          height: 1800
        })
      ]
    });
    const result = await scan("https://www.instagram.com/p/DOM123/", {
      elements: [fakeDomElement("main", { children: [unrelatedArticle] }), dialog]
    }, {}, async (url) => response(url, "Forbidden", { ok: false }));
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/dom-1.jpg",
      "https://scontent.cdninstagram.com/dom-2.jpg"
    ]);
  }

  // A mixed dialog can contain recommendation tracks. Candidate-level route
  // evidence keeps the exact track even when the unrelated track has more media.
  {
    const exactTrack = fakeDomElement("ul", {
      children: [
        fakeDomElement("a", { attributes: { href: "/p/MIXED123/" } }),
        fakeDomElement("img", {
          attributes: { src: "https://scontent.cdninstagram.com/mixed-exact.jpg" },
          width: 1080,
          height: 1350
        })
      ]
    });
    const otherTrack = fakeDomElement("ul", {
      children: [
        fakeDomElement("a", { attributes: { href: "/p/OTHER999/" } }),
        ...[1, 2, 3].map((index) => fakeDomElement("img", {
          attributes: { src: `https://scontent.cdninstagram.com/mixed-other-${index}.jpg` },
          width: 1440,
          height: 1800
        }))
      ]
    });
    const result = await scan("https://www.instagram.com/p/MIXED123/", {
      elements: [fakeDomElement("div", {
        attributes: { role: "dialog" },
        children: [exactTrack, otherTrack]
      })]
    }, {}, async (url) => jsonResponse(url, { items: [] }, { ok: false }));
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/mixed-exact.jpg"
    ]);
  }

  // When two media-bearing articles have no exact-route evidence, the DOM
  // fallback refuses to guess based on media count and expose a recommendation.
  {
    const firstArticle = fakeDomElement("article", {
      children: [fakeDomElement("img", {
        attributes: { src: "https://scontent.cdninstagram.com/unmarked-current.jpg" },
        width: 1080,
        height: 1350
      })]
    });
    const largerSibling = fakeDomElement("article", {
      children: [
        fakeDomElement("img", {
          attributes: { src: "https://scontent.cdninstagram.com/unmarked-other-1.jpg" },
          width: 1440,
          height: 1800
        }),
        fakeDomElement("img", {
          attributes: { src: "https://scontent.cdninstagram.com/unmarked-other-2.jpg" },
          width: 1440,
          height: 1800
        })
      ]
    });
    const result = await scan("https://www.instagram.com/p/UNMARKED1/", {
      elements: [fakeDomElement("main", { children: [firstArticle, largerSibling] })]
    }, {}, async (url) => jsonResponse(url, { items: [] }, { ok: false }));
    assert.deepEqual(result.images, []);
    assert.ok(result.warnings.some((warning) => /downloadable post media/i.test(warning)));
  }

  // Modern web-info payloads expose reel items through image_versions2 and
  // video_versions rather than the legacy GraphQL display fields.
  {
    const result = await scan("https://www.instagram.com/reel/REEL777/", {
      scripts: [script({
        data: {
          xdt_api__v1__media__shortcode__web_info: {
            items: [{
              code: "REEL777",
              media_type: 2,
              user: { username: "alice" },
              image_versions2: {
                candidates: [
                  { url: "https://scontent.cdninstagram.com/reel-poster-small.jpg", width: 360, height: 640 },
                  { url: "https://scontent.cdninstagram.com/reel-poster.jpg", width: 1080, height: 1920 }
                ]
              },
              video_versions: [
                { url: "https://scontent.cdninstagram.com/reel-small.mp4", width: 360, height: 640 },
                { url: "https://scontent.cdninstagram.com/reel.mp4", width: 1080, height: 1920 }
              ]
            }, {
              code: "UNRELATED",
              media_type: 1,
              image_versions2: { candidates: [{ url: "https://scontent.cdninstagram.com/no.jpg" }] }
            }]
          }
        }
      })]
    });
    assert.equal(result.images.length, 1);
    assert.equal(result.images[0].url, "https://scontent.cdninstagram.com/reel.mp4");
    assert.equal(result.images[0].mediaType, "video");
  }

  // Active stories are matched by owner and expanded to every ordered frame;
  // another account's prefetched reel is excluded.
  {
    const result = await scan("https://www.instagram.com/stories/alice/102/", {
      scripts: [script({ reels_media: [{
        id: "alice-reel",
        user: { username: "alice" },
        items: [
          { ...imageNode("101", "https://scontent.cdninstagram.com/story-1.jpg"), user: { username: "alice" } },
          { ...videoNode(
            "102",
            "https://scontent.cdninstagram.com/story-2.mp4",
            "https://scontent.cdninstagram.com/story-2-poster.jpg"
          ), user: { username: "alice" } }
        ]
      }, {
        id: "bob-reel",
        user: { username: "bob" },
        items: [imageNode("201", "https://scontent.cdninstagram.com/bob-story.jpg")]
      }] })]
    });
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/story-1.jpg",
      "https://scontent.cdninstagram.com/story-2.mp4"
    ]);

    const foreignDirectItem = await scan("https://www.instagram.com/stories/alice/102/", {
      scripts: [script({
        ...imageNode("102", "https://scontent.cdninstagram.com/wrong-direct-story.jpg"),
        user: { username: "bob" }
      })]
    });
    assert.equal(
      foreignDirectItem.images.length,
      0,
      "A direct story-item fallback must not bypass the requested owner scope"
    );
  }

  // Photo stories may be delivered as video after music is added. Instagram's
  // original_media_type identifies the photo source; music/poster alone cannot.
  for (const kind of ["story", "highlight"]) {
    for (const [originalType, hasImage, expectedType] of [
      [1, true, "image"], ["1", true, "image"], [2, true, "video"],
      [undefined, true, "video"], [true, true, "video"], [1, false, "video"]
    ]) {
      const item = {
        ...videoNode("102", "https://scontent.cdninstagram.com/music.mp4", ""),
        media_type: 2,
        original_media_type: originalType,
        display_resources: [],
        image_versions2: { candidates: hasImage ? [
          { url: "https://scontent.cdninstagram.com/photo-small.jpg", width: 320, height: 568 },
          { url: "https://scontent.cdninstagram.com/photo.jpg", width: 640, height: 1136 }
        ] : [{ url: "javascript:invalid()", width: 1080, height: 1920 }] },
        story_music_stickers: [{ music_asset_info: { title: "Music" } }]
      };
      const id = kind === "story" ? "42" : "highlight:987654";
      const route = kind === "story" ? "alice/102" : "highlights/987654";
      const result = await scan(`https://www.instagram.com/stories/${route}/`, {
        scripts: [script({ reels: { [id]: {
          id, user: { username: "alice" }, items: [item]
        } } })]
      });
      assert.equal(result.images.length, 1);
      const media = result.images[0];
      assert.equal(media.mediaType, expectedType);
      if (expectedType === "image") {
        assert.equal(media.url, "https://scontent.cdninstagram.com/photo.jpg");
        assert.equal(media.previewUrl, "https://scontent.cdninstagram.com/photo-small.jpg");
        assert.equal(media.width, 640);
        assert.equal(media.height, 1136);
        assert.equal(media.mimeType, undefined);
        assert.equal(media.duration, undefined);
      } else {
        assert.equal(media.url, "https://scontent.cdninstagram.com/music.mp4");
      }
      assert.equal(media.instagramCollections[0].type, kind);
    }
  }

  // A less detailed video payload must not override the confirmed photo, even
  // when the photo is smaller or arrives after the initial video hydration.
  {
    const video = { ...videoNode("102", "https://scontent.cdninstagram.com/static.mp4",
      "https://scontent.cdninstagram.com/poster.jpg"), media_type: 2 };
    const photo = { ...video, original_media_type: 1, display_resources: [],
      image_versions2: { candidates: [{ url: "https://scontent.cdninstagram.com/still.jpg", width: 640, height: 1136 }] } };
    const reel = item => ({ reels: { "42": { id: "42", user: { username: "alice" }, items: [item] } } });
    for (const items of [[video, photo], [photo, video]]) {
      const result = await scan("https://www.instagram.com/stories/alice/102/", {
        scripts: items.map(item => script(reel(item)))
      });
      assert.equal(result.images.length, 1);
      assert.equal(result.images[0].mediaType, "image", "Confirmed photo metadata must win in either arrival order");
      assert.equal(result.images[0].url, "https://scontent.cdninstagram.com/still.jpg");
      assert.equal(result.images[0].width, 640);
      assert.equal(result.images[0].mimeType, undefined);
      assert.equal(result.images[0].duration, undefined);
      assert.equal(result.images[0].originalMediaType, 1);
    }
    const viewer = fakeDomElement("main");
    viewer["__reactProps$fixture"] = { reel: reel(photo), unrelated: reel({ ...video, user: { username: "bob" } }) };
    const runtime = await scan("https://www.instagram.com/stories/alice/102/", {
      scripts: [script(reel(video))], elements: [viewer]
    });
    assert.equal(runtime.images.length, 1);
    assert.equal(runtime.images[0].mediaType, "image", "The active story viewer must be inspected for photo metadata");
    for (const kind of ["story", "highlight"]) {
      const collectionId = kind === "story" ? "42" : "highlight:987654";
      const collection = item => ({ reels: { [collectionId]: {
        id: collectionId, user: { username: "alice", pk: "42" }, items: [item]
      } } });
      const requests = [];
      const result = await scan(`https://www.instagram.com/stories/${kind === "story" ? "alice/102" : "highlights/987654"}/`, {
        scripts: [script(collection(video))]
      }, {}, async (url, init) => {
        requests.push(url);
        assert.equal(init.credentials, "include");
        assert.equal(new URL(url).pathname, "/api/v1/feed/reels_media/");
        assert.equal(new URL(url).searchParams.get("reel_ids"), collectionId);
        return jsonResponse(url, collection(photo));
      });
      assert.equal(requests.length, 1);
      assert.equal(result.images[0].url, "https://scontent.cdninstagram.com/still.jpg");
      assert.equal(result.images[0].mediaType, "image");
    }
    const rejectedRequests = [];
    const rejected = await scan("https://www.instagram.com/stories/alice/102/", {
      scripts: [script({ reels: { "42": {
        id: "42", user: { username: "alice", pk: "42" }, items: [video]
      } } })]
    }, {}, async url => { rejectedRequests.push(url); return { ok: false }; });
    assert.deepEqual(rejectedRequests.map(url => new URL(url).pathname), [
      "/api/v1/feed/reels_media/", "/api/graphql", "/api/graphql"
    ], "Unavailable story metadata tries each bounded web-viewer fallback once, then stops");
    assert.equal(rejected.images[0].mediaType, "video");
    let realVideoRequests = 0;
    const realVideo = await scan("https://www.instagram.com/stories/alice/102/", {
      scripts: [script(reel({ ...video, original_media_type: 2 }))]
    }, {}, async () => { realVideoRequests += 1; return { ok: false }; });
    assert.equal(realVideoRequests, 0, "Confirmed real videos do not need an extra metadata request");
    assert.equal(realVideo.images[0].mediaType, "video");
    const oversizedPhoto = { ...photo, image_versions2: { candidates: [{
      url: `https://scontent.cdninstagram.com/${"x".repeat(1100)}.jpg`, width: 640, height: 1136
    }] } };
    const bounded = await scan("https://www.instagram.com/stories/alice/102/", {
      scripts: [script(reel(video)), script(reel(oversizedPhoto))]
    }, { maxPayloadLength: 1024 });
    assert.equal(bounded.images[0].url, video.video_versions[1].url);
    assert.equal(bounded.images[0].mediaType, "video", "A rejected photo URL must not relabel the retained MP4");
  }

  // Highlight dictionaries commonly key reels as "highlight:<id>". The
  // adapter matches that exact route ID and preserves the highlight frame order.
  {
    const result = await scan("https://www.instagram.com/stories/highlights/987654/", {
      scripts: [script({ reels: {
        "highlight:987654": {
          id: "highlight:987654",
          items: [
            imageNode("301", "https://scontent.cdninstagram.com/highlight-1.jpg"),
            imageNode("302", "https://scontent.cdninstagram.com/highlight-2.jpg")
          ]
        },
        "highlight:111111": {
          id: "highlight:111111",
          items: [imageNode("303", "https://scontent.cdninstagram.com/wrong-highlight.jpg")]
        }
      } })]
    });
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/highlight-1.jpg",
      "https://scontent.cdninstagram.com/highlight-2.jpg"
    ]);
  }

  // Unrelated inline JavaScript is ignored before byte accounting and JSON
  // balancing, so a large application bundle cannot crowd out a later compact
  // hydration payload.
  {
    const carousel = {
      shortcode: "FASTJSON1",
      owner: { username: "alice" },
      edge_sidecar_to_children: {
        edges: [{ node: imageNode(
          "fast-json-1",
          "https://scontent.cdninstagram.com/fast-json.jpg"
        ) }]
      }
    };
    const irrelevantBundle = "function helper(){return {feature:true,retries:3};}\n".repeat(600);
    const result = await scan("https://www.instagram.com/p/FASTJSON1/", {
      scripts: [
        script(irrelevantBundle, "text/javascript", true),
        script({ graphql: { shortcode_media: carousel } })
      ]
    }, { maxTotalDocumentBytes: 16384 });
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/fast-json.jpg"
    ]);
    assert.ok(!result.warnings.some((warning) => /response-size safety limit/i.test(warning)));
  }

  // JSON assignment/callback wrappers are parsed as data, never evaluated.
  {
    const payload = {
      graphql: {
        shortcode_media: {
          shortcode: "WRAPPED1",
          ...imageNode("401", "https://scontent.cdninstagram.com/wrapped.jpg")
        }
      }
    };
    const result = await scan("https://www.instagram.com/p/WRAPPED1/", {
      scripts: [script(
        `window.__additionalDataLoaded('/p/WRAPPED1/', ${JSON.stringify(payload)});`,
        "text/javascript",
        true
      )]
    });
    assert.equal(result.images.length, 1);
    assert.equal(result.images[0].url, "https://scontent.cdninstagram.com/wrapped.jpg");
  }

  // A malformed wrapper still exposes a valid nested hydration object.
  {
    const payload = { graphql: { shortcode_media: {
      shortcode: "NESTED1", ...imageNode("402", "https://scontent.cdninstagram.com/nested.jpg")
    } } };
    const result = await scan("https://www.instagram.com/p/NESTED1/", {
      scripts: [script(`window.data = {invalid: true, payload: ${JSON.stringify(payload)}};`, "text/javascript", true)]
    });
    assert.deepEqual(result.images.map((item) => item.url), ["https://scontent.cdninstagram.com/nested.jpg"]);
  }

  // Route-scoped JSON-LD is a safe fallback when Instagram omits its internal
  // hydration shape. Direct schema.org video plus its thumbnail is supported.
  {
    const result = await scan("https://www.instagram.com/reel/LDJSON1/", {
      scripts: [script({
        "@context": "https://schema.org",
        "@type": "VideoObject",
        url: "https://www.instagram.com/reel/LDJSON1/",
        contentUrl: "https://scontent.cdninstagram.com/ld-video.mp4",
        thumbnailUrl: "https://scontent.cdninstagram.com/ld-poster.jpg",
        width: 1080,
        height: 1920,
        description: "Schema reel"
      }, "application/ld+json")]
    });
    assert.equal(result.images.length, 1);
    assert.equal(result.images[0].url, "https://scontent.cdninstagram.com/ld-video.mp4");
    assert.equal(result.images[0].mediaType, "video");
  }

  // OpenGraph data is accepted only as a route-scoped fallback.
  {
    const result = await scan("https://www.instagram.com/p/META123/", {
      metas: [
        meta("og:url", "https://www.instagram.com/p/META123/"),
        meta("og:image", "https://scontent.cdninstagram.com/meta.jpg"),
        meta("og:image:width", "1200"),
        meta("og:image:height", "1500"),
        meta("og:description", "Meta post")
      ]
    });
    assert.equal(result.images.length, 1);
    assert.equal(result.images[0].url, "https://scontent.cdninstagram.com/meta.jpg");
    assert.equal(result.images[0].width, 1200);
  }

  // Explicit profile collections use session-authenticated first-party APIs,
  // keep story/highlight metadata, and can omit profile posts for popup merging.
  {
    const requests = [];
    const fetchImpl = async (url, init) => {
      requests.push({ url, init });
      const parsed = new URL(url);
      if (parsed.pathname === "/api/v1/highlights/42/highlights_tray/") {
        return jsonResponse(url, { tray: [
          {
            id: "highlight:777",
            title: "Trips",
            user: { username: "alice" }
          },
          {
            id: "highlight:888",
            title: "Other account",
            user: { username: "bob" }
          }
        ] });
      }
      if (parsed.pathname === "/api/v1/feed/reels_media/" &&
        parsed.searchParams.get("reel_ids") === "42") {
        return jsonResponse(url, { reels: { "42": {
          id: "42",
          user: { username: "alice" },
          items: [
            {
              ...videoNode("501", "https://scontent.cdninstagram.com/related-story.mp4",
                "https://scontent.cdninstagram.com/related-story.jpg"),
              media_type: 2,
              original_media_type: 1
            },
            {
              ...imageNode("502", "https://scontent.cdninstagram.com/wrong-owner-story.jpg"),
              user: { username: "bob" }
            }
          ]
        } } });
      }
      if (parsed.pathname === "/api/v1/feed/reels_media/" &&
        parsed.searchParams.get("reel_ids") === "highlight:777") {
        return jsonResponse(url, { reels: { "highlight:777": {
          id: "highlight:777",
          title: "Trips",
          user: { username: "alice" },
          items: [
            imageNode("shared-highlight", "https://scontent.cdninstagram.com/related-story.jpg"),
            videoNode(
              "601",
              "https://scontent.cdninstagram.com/related-highlight.mp4",
              "https://scontent.cdninstagram.com/related-highlight.jpg"
            )
          ]
        } } });
      }
      return jsonResponse(url, {}, { ok: false });
    };
    const result = await scan("https://www.instagram.com/alice/", {
      scripts: [script({ data: { user: { pk: "42", username: "alice" } } })]
    }, { includeRelated: true, includeProfilePosts: false }, fetchImpl);
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/related-story.jpg",
      "https://scontent.cdninstagram.com/related-highlight.mp4"
    ]);
    assert.deepEqual(result.images[0].instagramCollections, [
      {
        type: "story",
        id: "alice",
        title: "",
        owner: "alice"
      },
      {
        type: "highlight",
        id: "777",
        title: "Trips",
        owner: "alice"
      }
    ]);
    assert.deepEqual(result.images[1].instagramCollections, [{
      type: "highlight",
      id: "777",
      title: "Trips",
      owner: "alice"
    }]);
    assert.deepEqual(requests.map((item) => new URL(item.url).pathname), [
      "/api/v1/highlights/42/highlights_tray/",
      "/api/v1/feed/reels_media/",
      "/api/v1/feed/reels_media/"
    ]);
    assert.ok(requests.every((item) => item.init.credentials === "include"));
    assert.ok(requests.every((item) => item.init.method === "GET"));
    assert.ok(requests.every((item) =>
      item.init.headers["X-IG-App-ID"] === "936619743392459"
    ));
  }

  // The current story viewer uses an owner-scoped Relay connection. The older
  // reels_media endpoint and standalone query can both fail for a visible story.
  // Prefer the loaded viewer's operation ID so a rotation needs no release.
  for (const moduleKind of ["absent", "parameters", "graphql", "invalid", "throws"]) {
    const requests = [];
    const modules = [];
    const rotated = ["parameters", "graphql"].includes(moduleKind);
    const docId = rotated ? "12345678901234567" : "29324689403792944";
    const queryName = "PolarisStoriesV3ReelPageGalleryQuery";
    const params = { name: queryName, operationKind: "query", id: docId };
    const result = await scan("https://www.instagram.com/alice/", {
      cookie: "csrftoken=fixture-story-token; sessionid=do-not-copy",
      scripts: [script({ user: { pk: "42", username: "alice" } })],
      require: moduleKind === "absent" ? undefined : (name) => {
        // The page's LSD and fb_dtsg tokens are the only other modules the collector reads.
        if (name === "LSD") return moduleKind === "parameters" ? { token: "fixture-lsd-token" } : undefined;
        if (name === "DTSGInitData") {
          return moduleKind === "parameters" ? { token: "fixture-dtsg-token:17:1730000000" } : undefined;
        }
        if (name === "DTSGInitialData") return undefined;
        modules.push(name);
        assert.ok([`${queryName}$Parameters`, `${queryName}.graphql`].includes(name));
        if (moduleKind === "throws") throw new Error("Module unavailable");
        if (moduleKind === "invalid") return { params: { ...params, operationKind: "mutation", id: "99999" } };
        if (moduleKind === "graphql" && name.endsWith("$Parameters")) return undefined;
        return { params };
      }
    }, { includeProfilePosts: false, includeStories: true }, async (url, init) => {
      requests.push({ url, init });
      if (new URL(url).pathname === "/api/v1/feed/reels_media/") {
        // A JSON failure with HTTP 200 must not suppress the fallback either.
        return jsonResponse(url, { status: "fail" }, { ok: moduleKind === "parameters" });
      }
      assert.equal(new URL(url).pathname, "/api/graphql");
      const body = new URLSearchParams(init.body);
      assert.equal(body.get("doc_id"), docId);
      assert.deepEqual(JSON.parse(body.get("variables")), {
        initial_reel_id: "42", reel_ids: ["42"], first: 1,
        last: null, after: null, before: null, is_highlight: false,
        __relay_internal__pv__PolarisCommunityNoteStoriesLabelEnabledrelayprovider: true
      });
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "error");
      assert.equal(init.headers["X-CSRFToken"], "fixture-story-token");
      assert.equal(init.headers["X-FB-LSD"], moduleKind === "parameters" ? "fixture-lsd-token" : undefined);
      assert.equal(body.get("lsd"), moduleKind === "parameters" ? "fixture-lsd-token" : null);
      assert.equal(body.get("fb_dtsg"), moduleKind === "parameters" ? "fixture-dtsg-token:17:1730000000" : null);
      assert.equal(body.get("fb_api_req_friendly_name"), queryName);
      return jsonResponse(url, { data: {
        xdt_api__v1__feed__reels_media__connection: {
          edges: [{ node: {
            id: "42", reel_type: "user_reel", user: { pk: "42", username: "alice" },
            items: [
              imageNode("902", "https://scontent.cdninstagram.com/current-story.jpg"),
              videoNode("903", "https://scontent.cdninstagram.com/current-story.mp4",
                "https://scontent.cdninstagram.com/current-story-poster.jpg"),
              { ...imageNode("904", "https://scontent.cdninstagram.com/foreign-story.jpg"),
                user: { username: "bob" } }
            ]
          } }, { node: {
            id: "99", user: { username: "bob" },
            items: [imageNode("905", "https://scontent.cdninstagram.com/foreign-reel.jpg")]
          } }], page_info: { has_next_page: false }
        },
        // Viewer metadata outside the requested connection is not story media.
        xdt_viewer: { user: { username: "alice" },
          items: [imageNode("906", "https://scontent.cdninstagram.com/unrelated.jpg")] }
      } });
    });
    assert.deepEqual(result.images.map(item => item.url), [
      "https://scontent.cdninstagram.com/current-story.jpg",
      "https://scontent.cdninstagram.com/current-story.mp4"
    ], moduleKind);
    assert.ok(result.images.every(item => item.instagramCollections.length === 1 &&
      item.instagramCollections[0].type === "story" && item.instagramCollections[0].owner === "alice"));
    assert.deepEqual(result.warnings, []);
    assert.equal(requests.length, 2, "A successful connection query needs no standalone fallback");
    assert.ok(requests.every(({ init }) => init.credentials === "include"));
    assert.ok(modules.length <= 2);
    assert.ok(!JSON.stringify(result).includes("fixture-story-token"));
    assert.ok(!JSON.stringify(result).includes("fixture-lsd-token"));
    assert.ok(!JSON.stringify(result).includes("fixture-dtsg-token"));
    assert.ok(!JSON.stringify(requests).includes("do-not-copy"));
  }

  // Instagram's legacy story endpoint can return 500 for a story that its web
  // viewer can read. The owner-scoped GraphQL fallback also works while the
  // independent highlight requests succeed, and keeps failure feedback visible.
  for (const storyResponse of ["ok", "http-error", "graphql-error"]) {
    const storyAvailable = storyResponse === "ok";
    const requests = [];
    const result = await scan("https://www.instagram.com/alice/", {
      cookie: "csrftoken=fixture-story-token; sessionid=do-not-copy",
      scripts: [script({ data: { user: { pk: "42", username: "alice" } } })]
    }, { includeRelated: true, includeProfilePosts: false }, async (url, init) => {
      const parsed = new URL(url);
      requests.push({ url, init });
      if (parsed.pathname === "/api/v1/highlights/42/highlights_tray/") {
        return jsonResponse(url, { tray: [{
          id: "highlight:777", title: "Trips", user: { username: "alice" }
        }] });
      }
      if (parsed.pathname === "/api/v1/feed/reels_media/") {
        if (parsed.searchParams.get("reel_ids") === "42") {
          return { ...jsonResponse(url, { status: "fail" }, { ok: false }), status: 500 };
        }
        assert.equal(parsed.searchParams.get("reel_ids"), "highlight:777");
        return jsonResponse(url, { reels: { "highlight:777": {
          id: "highlight:777", title: "Trips", user: { username: "alice" },
          items: [imageNode("901", "https://scontent.cdninstagram.com/trip.jpg")]
        } } });
      }
      assert.equal(parsed.pathname, "/api/graphql");
      assert.equal(init.method, "POST");
      const body = new URLSearchParams(init.body);
      if (body.get("doc_id") === "29324689403792944") {
        return jsonResponse(url, { data: null, errors: [{ message: "Connection query unavailable" }] });
      }
      assert.equal(body.get("doc_id"), "28449850404637481");
      assert.deepEqual(JSON.parse(body.get("variables")), {
        reel_ids_arr: ["42"],
        __relay_internal__pv__PolarisCommunityNoteStoriesLabelEnabledrelayprovider: true
      });
      assert.equal(init.headers["X-CSRFToken"], "fixture-story-token");
      if (storyResponse === "graphql-error") {
        return jsonResponse(url, { data: null, errors: [{ message: "Story query unavailable" }] });
      }
      return jsonResponse(url, { data: { xdt_api__v1__feed__reels_media: {
        reels_media: [{
          id: "42", reel_type: "user_reel", user: { pk: "42", username: "alice" },
          items: [
            imageNode("902", "https://scontent.cdninstagram.com/graphql-story.jpg"),
            videoNode("903", "https://scontent.cdninstagram.com/graphql-story.mp4",
              "https://scontent.cdninstagram.com/graphql-story-poster.jpg"),
            { ...imageNode("904", "https://scontent.cdninstagram.com/foreign-story.jpg"),
              user: { username: "bob" } }
          ]
        }, {
          id: "99", user: { username: "bob" },
          items: [imageNode("905", "https://scontent.cdninstagram.com/foreign-reel.jpg")]
        }]
      } } }, { ok: storyAvailable });
    });
    assert.deepEqual(result.images.map((item) => item.url), storyAvailable ? [
      "https://scontent.cdninstagram.com/graphql-story.jpg",
      "https://scontent.cdninstagram.com/graphql-story.mp4",
      "https://scontent.cdninstagram.com/trip.jpg"
    ] : ["https://scontent.cdninstagram.com/trip.jpg"]);
    assert.equal(requests.length, 5, "Only the failed active-story request gets fallbacks");
    assert.ok(requests.every(({ init }) => init.credentials === "include"));
    assert.ok(!JSON.stringify(result).includes("fixture-story-token"));
    assert.ok(!JSON.stringify(requests).includes("do-not-copy"));
    if (storyAvailable) {
      assert.deepEqual(result.images[0].instagramCollections, [{
        type: "story", id: "alice", title: "", owner: "alice"
      }]);
      assert.equal(result.images[1].mediaType, "video");
      assert.deepEqual(result.warnings, []);
    } else {
      assert.ok(result.warnings.some(warning => /active story could not be read/i.test(warning)),
        "Successful highlights must not hide a failed active-story collection");
    }
  }

  // A fallback story query shares the existing request budget.
  {
    const requests = [];
    const result = await scan("https://www.instagram.com/alice/", {
      scripts: [script({ user: { pk: "42", username: "alice" } })]
    }, {
      includeProfilePosts: false, includeStories: true, includeHighlights: false, maxDocuments: 1
    }, async (url) => {
      requests.push(url);
      return jsonResponse(url, {}, { ok: false });
    });
    assert.equal(requests.length, 1);
    assert.equal(new URL(requests[0]).pathname, "/api/v1/feed/reels_media/");
    assert.equal(result.images.length, 0);
    assert.ok(result.warnings.some(warning => /safety limit/i.test(warning)));
  }

  // HTML anchor fallbacks keep the originating profile owner and collection
  // ID across redirects instead of accepting another account's media.
  {
    const fetchImpl = async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/api/v1/users/web_profile_info/") {
        return jsonResponse(url, {}, { ok: false });
      }
      if (parsed.pathname === "/stories/alice/123/") {
        return response(
          "https://www.instagram.com/stories/bob/999/",
          htmlDocument({ scripts: [{ value: { reels_media: [{
            id: "bob-reel",
            user: { username: "bob" },
            items: [imageNode("901", "https://scontent.cdninstagram.com/wrong-redirect-story.jpg")]
          }] } }] })
        );
      }
      if (parsed.pathname === "/stories/highlights/777/") {
        return response(
          "https://www.instagram.com/stories/highlights/888/",
          htmlDocument({ scripts: [{ value: { reels: {
            "highlight:888": {
              id: "highlight:888",
              user: { username: "bob" },
              items: [imageNode("902", "https://scontent.cdninstagram.com/wrong-redirect-highlight.jpg")]
            }
          } } }] })
        );
      }
      return response(url, "", { ok: false });
    };
    const result = await scan("https://www.instagram.com/alice/", {
      anchors: [
        anchor("/stories/alice/123/"),
        anchor("/stories/highlights/777/")
      ]
    }, {
      includeProfilePosts: false,
      includeStories: true,
      includeHighlights: true
    }, fetchImpl);
    assert.equal(result.images.length, 0);
    assert.ok(result.warnings.some((warning) => /unavailable/i.test(warning)));
  }

  // Username-prefixed post links are still exact post scopes and never fetch
  // related collections when their structured single-item type is complete.
  {
    let fetchCount = 0;
    const result = await scan("https://www.instagram.com/alice/p/OWNERPOST/", {
      scripts: [script({ shortcode_media: {
        shortcode: "OWNERPOST",
        media_type: 1,
        owner: { username: "alice" },
        ...imageNode("701", "https://scontent.cdninstagram.com/current-post.jpg")
      } })]
    }, { includeRelated: true }, async (url) => {
      fetchCount += 1;
      return jsonResponse(url, {}, { ok: false });
    });
    assert.equal(fetchCount, 0);
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/current-post.jpg"
    ]);
  }

  // Stable-ID normalization must not collapse distinct carousel/story frames.
  {
    const result = await scan("https://www.instagram.com/stories/highlights/4242/", {
      scripts: [script({ reels: {
        "highlight:4242": {
          id: "highlight:4242",
          items: [
            imageNode("shared_100", "https://scontent.cdninstagram.com/shared.jpg?signature=old"),
            imageNode("shared_200", "https://scontent.cdninstagram.com/shared.jpg?signature=new")
          ]
        }
      } })]
    });
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/shared.jpg?signature=old",
      "https://scontent.cdninstagram.com/shared.jpg?signature=new"
    ]);
  }

  // Fetch/document bounds stop related traversal deterministically.
  {
    let requests = 0;
    const result = await scan("https://www.instagram.com/alice/", {
      scripts: [script({ data: { user: { pk: "91", username: "alice" } } })]
    }, { maxDocuments: 1 }, async (url) => {
      requests += 1;
      return jsonResponse(url, {
        items: [{
          code: "BOUNDED1",
          user: { username: "alice" },
          ...imageNode("901", `https://scontent.cdninstagram.com/bounded-${requests}.jpg`)
        }],
        more_available: true,
        next_max_id: "BLOCKED-BY-LIMIT"
      });
    });
    assert.equal(requests, 1);
    assert.equal(result.images.length, 1);
    assert.equal(result.images[0].instagramCollections[0].type, "post");
    assert.ok(result.warnings.some((warning) => /bounded document/i.test(warning)));
  }

  // Blob and streaming manifests are not treated as downloadable files. The
  // adapter reports the boundary without inspecting DRM or session storage.
  {
    const result = await scan("https://www.instagram.com/reel/STREAM1/", {
      scripts: [script({ shortcode_media: {
        shortcode: "STREAM1",
        is_video: true,
        video_url: "https://scontent.cdninstagram.com/stream/master.m3u8",
        display_url: "https://scontent.cdninstagram.com/stream-poster.jpg"
      } })]
    });
    assert.equal(result.images.length, 0);
    assert.ok(result.warnings.some((warning) => /no direct progressive HTTP\(S\) file/i.test(warning)));
  }

  // Item limits preserve prefix order and malformed script data is harmless.
  {
    const result = await scan("https://www.instagram.com/p/LIMIT123/", {
      scripts: [
        script("window.data = {not valid JSON", "text/javascript", true),
        script({ shortcode_media: {
          shortcode: "LIMIT123",
          edge_sidecar_to_children: { edges: [
            { node: imageNode("1", "https://scontent.cdninstagram.com/limit-1.jpg") },
            { node: imageNode("2", "https://scontent.cdninstagram.com/limit-2.jpg") }
          ] }
        } })
      ]
    }, { maxItems: 1 });
    assert.deepEqual(result.images.map((item) => item.url), [
      "https://scontent.cdninstagram.com/limit-1.jpg"
    ]);
    assert.ok(result.warnings.some((warning) => /1-item safety limit/i.test(warning)));
  }

  // Rate limits, login walls, and security checks stop the whole run at the
  // first response instead of letting every fallback repeat the request.
  {
    const failureResponse = (url, status, body, headers = {}) => ({
      ok: false, status, url,
      headers: { get(name) {
        return { "content-type": "application/json", ...headers }[String(name).toLowerCase()] || null;
      } },
      async text() { return JSON.stringify(body); }
    });
    const grid = Array.from({ length: 24 }, (_, index) => anchor(`https://www.instagram.com/p/GRID${index}/`));
    const page = { scripts: [script({ data: { user: { pk: "42", username: "alice" } } })], anchors: grid };
    const cases = [
      { code: "rate_limited", respond: (url) => failureResponse(url, 429,
        { message: "Please wait a few minutes before you try again.", status: "fail" }, { "retry-after": "600" }),
      message: /limiting requests.*Wait about 10 minutes/, retryAfterSeconds: 600 },
      { code: "rate_limited", respond: (url) => failureResponse(url, 401,
        { message: "Please wait a few minutes before you try again.", require_login: true, status: "fail" }),
      message: /limiting requests.*Wait a few minutes/, retryAfterSeconds: 0 },
      { code: "checkpoint", respond: (url) => failureResponse(url, 400,
        { message: "checkpoint_required", checkpoint_url: "/challenge/1/", status: "fail" }),
      message: /confirm your account/, retryAfterSeconds: 0 },
      { code: "login_required", respond: () => response(
        "https://www.instagram.com/accounts/login/?next=%2Falice%2F", "<html>Log in</html>"),
      message: /asked you to log in/, retryAfterSeconds: 0 }
    ];
    for (const testCase of cases) {
      const requests = [];
      const result = await scan("https://www.instagram.com/alice/", page, { includeProfileReels: true,
        maxDocuments: 512 }, async (url) => {
        requests.push(url);
        return testCase.respond(url);
      });
      assert.equal(requests.length, 1, `${testCase.code} must stop every later Instagram request`);
      assert.equal(result.failure.code, testCase.code);
      assert.equal(result.failure.retryAfterSeconds, testCase.retryAfterSeconds);
      assert.match(result.warnings[0], testCase.message);
      assert.ok(!result.warnings.some((warning) => /may be private|incomplete|unavailable to the current/.test(warning)),
        "A classified failure replaces generic availability guesses");
      assert.equal(result.profileCollection.complete, false);
    }

    // A generic 403 from one endpoint is not a reason to stop other strategies.
    const requests = [];
    const result = await scan("https://www.instagram.com/alice/", page, {}, async (url) => {
      requests.push(url);
      return failureResponse(url, 403, { message: "Not allowed", status: "fail" });
    });
    assert.ok(requests.length > 1);
    assert.equal(result.failure, null);
  }

  // Page-only refreshes parse the loaded page and never send requests or
  // report the skipped network history as incomplete.
  {
    const requests = [];
    const user = { pk: "42", username: "alice" };
    const result = await scan("https://www.instagram.com/alice/", {
      scripts: [script({ data: { user: { ...user, edge_owner_to_timeline_media: { edges: [{ node: {
        code: "ONPAGE1", user: { username: "alice" },
        ...imageNode("ONPAGE1", "https://scontent.cdninstagram.com/onpage.jpg")
      } }] } } } })],
      anchors: [anchor("https://www.instagram.com/p/ONPAGE1/"), anchor("https://www.instagram.com/p/OTHER2/")]
    }, { allowNetwork: false, includeProfileReels: true, maxDocuments: 512 }, async (url) => {
      requests.push(url);
      return jsonResponse(url, {});
    });
    assert.equal(requests.length, 0);
    assert.deepEqual(result.images.map((item) => item.url), ["https://scontent.cdninstagram.com/onpage.jpg"]);
    assert.deepEqual(result.warnings, []);
    assert.equal(result.profileCollection, null);
    assert.equal(result.failure, null);
  }

  // A cover-only carousel can expose a larger JPEG than the slide's direct
  // MP4. The video must win the slot, keeping the cover as its preview.
  {
    const user = { pk: "42", username: "alice" };
    const coverOnly = { code: "MIXED1", user, media_type: 8, carousel_media_count: 2,
      ...imageNode("cover", "https://scontent.cdninstagram.com/mixed-cover.jpg", 1440, 1800) };
    const full = { code: "MIXED1", user, media_type: 8, carousel_media_count: 2, carousel_media: [
      { media_type: 2, ...videoNode("slide-1", "https://scontent.cdninstagram.com/mixed-1.mp4",
        "https://scontent.cdninstagram.com/mixed-1.jpg", 720, 900) },
      { media_type: 1, ...imageNode("slide-2", "https://scontent.cdninstagram.com/mixed-2.jpg") }
    ] };
    const result = await scan("https://www.instagram.com/alice/", {
      scripts: [script({ data: { user } })]
    }, {}, async (url) => {
      const pathname = new URL(url).pathname;
      if (pathname === "/api/v1/feed/user/42/") {
        return jsonResponse(url, { items: [coverOnly], more_available: false });
      }
      if (pathname.startsWith("/api/v1/media/")) return jsonResponse(url, { items: [full] });
      return response(url, "", { ok: false });
    });
    const first = result.images.find((item) => /:MIXED1:1$/.test(item.identityKey));
    assert.ok(first, "The first carousel slot is collected");
    assert.equal(first.url, "https://scontent.cdninstagram.com/mixed-1.mp4");
    assert.equal(first.mediaType, "video");
    assert.ok(first.previewUrl, "The replaced cover remains available as a preview");
    assert.ok(result.images.some((item) => item.url === "https://scontent.cdninstagram.com/mixed-2.jpg"));
  }

  // A shared post is on the profile of every co-author who accepted it, too. It
  // keeps its author in its identity; an invited co-author's profile lacks it.
  {
    const alice = { pk: "42", username: "alice" };
    const bob = { pk: "77", username: "bob" };
    const photo = (id) => ({ media_type: 1, ...imageNode(id, `https://scontent.cdninstagram.com/${id}.jpg`) });
    const shared = { user: bob, coauthor_producers: [{ pk: "5", username: "carol" }, alice] };
    const posts = [
      { code: "OWNPOST0001", user: alice, ...photo("own-1") },
      { code: "SHARED00001", ...shared, ...photo("shared-1") },
      { code: "SHARED00002", ...shared, media_type: 8, carousel_media_count: 2,
        carousel_media: [photo("shared-2a"), photo("shared-2b")] },
      // Only the cover here: the slides come from the post itself.
      { code: "SHARED00003", ...shared, ...photo("cover-3"), media_type: 8, carousel_media_count: 2 },
      { code: "INVITED0001", user: bob, invited_coauthor_producers: [alice], ...photo("invited") },
      { code: "FOREIGN0001", user: bob, ...photo("foreign") }
    ];
    const result = await scan("https://www.instagram.com/alice/", {
      cookie: "csrftoken=token", scripts: [script({ data: { user: alice } })]
    }, {}, async (url, init) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === "/api/graphql" && new URLSearchParams(init.body).get("variables").includes("alice")) {
        return jsonResponse(url, { data: { xdt_api__v1__feed__user_timeline_graphql_connection: {
          edges: posts.map((node) => ({ node })), page_info: { has_next_page: false, end_cursor: null }
        } } });
      }
      if (pathname === `/api/v1/media/${instagramMediaIdFromShortcode("SHARED00003")}/info/`) {
        return jsonResponse(url, { items: [{ code: "SHARED00003", ...shared, media_type: 8, carousel_media_count: 2,
          carousel_media: [photo("shared-3a"), photo("shared-3b")] }] });
      }
      return response(url, "", { ok: false });
    });
    assert.deepEqual(result.images.map((image) => [image.identityKey, image.url.split("/").pop()]), [
      ["instagram:post:alice:OWNPOST0001:1", "own-1.jpg"],
      ["instagram:post:bob:SHARED00001:1", "shared-1.jpg"],
      ["instagram:post:bob:SHARED00002:1", "shared-2a.jpg"],
      ["instagram:post:bob:SHARED00002:2", "shared-2b.jpg"],
      ["instagram:post:bob:SHARED00003:1", "shared-3a.jpg"],
      ["instagram:post:bob:SHARED00003:2", "shared-3b.jpg"]
    ]);
    assert.deepEqual(result.profileCollection, { username: "alice", posts: 4, complete: true });
    assert.deepEqual(result.warnings, []);
  }

  // The page shows the size that fits its layout; srcset names larger ones.
  {
    const grid = fakeDomElement("a", {
      attributes: { href: "/p/GRIDSET0001/" },
      children: [fakeDomElement("img", {
        attributes: {
          src: "https://scontent.cdninstagram.com/grid,a_640.jpg",
          srcset: "https://scontent.cdninstagram.com/grid,a_1440.jpg 1440w, https://scontent.cdninstagram.com/grid,a_640.jpg 640w,https://scontent.cdninstagram.com/grid,a_320.jpg 320w"
        },
        width: 640, height: 800
      })]
    });
    const result = await scan("https://www.instagram.com/alice/", { elements: [grid] }, {},
      async (url) => response(url, "", { ok: false }));
    assert.equal(result.images.length, 1);
    assert.equal(result.images[0].url, "https://scontent.cdninstagram.com/grid,a_1440.jpg");
    assert.deepEqual([result.images[0].width, result.images[0].height], [1440, 1800]);
  }

  // A page the collector does not handle leaves no progress slot behind.
  {
    const progressKey = "anydownloadProgress0123456789abcdefABC";
    const result = await scan("https://www.instagram.com/explore/", {}, { progressKey });
    assert.equal(result.handled, false);
    assert.equal(Object.prototype.hasOwnProperty.call(globalThis, progressKey), false);
  }

  // The source must never inspect cookies, local/session storage, IndexedDB, or
  // execute page script text while extracting already-exposed data.
  {
    const source = fs.readFileSync(
      path.resolve(__dirname, "../extension/shared/instagram.js"),
      "utf8"
    );
    assert.doesNotMatch(source, /document\s*\.\s*cookie/i);
    assert.doesNotMatch(source, /\b(?:localStorage|sessionStorage|indexedDB)\b/i);
    assert.doesNotMatch(source, /\beval\s*\(|\bFunction\s*\(/);
  }

  console.log("All Instagram route-scoped media adapter checks passed.");
  require("./support/finished.cjs")();
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
