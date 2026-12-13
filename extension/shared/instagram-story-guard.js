(function anyDownloadInstagramStoryGuard(root) {
  "use strict";

  // Anonymous story viewing. AnyDownload registers this file on instagram.com
  // in the page's own world at document_start (see story-privacy.js), so it
  // wraps the page's request functions before Instagram's scripts run.
  //
  // When a story is shown, Instagram's web app marks it as seen with one
  // request: a POST to /api/graphql named PolarisStoriesV3SeenMutation (in the
  // x-fb-friendly-name header and the fb_api_req_friendly_name form field).
  // Older versions used POST /api/v1/stories/reel/seen. Only those requests are
  // dropped; every other request, including message read receipts, goes out
  // unchanged. Nothing is recorded or sent anywhere.

  const MARK = Symbol.for("anydownload.instagramStoryGuard");
  if (!root || root[MARK]) {
    return;
  }
  try {
    Object.defineProperty(root, MARK, { value: true });
  } catch (_error) {
    return;
  }

  const SEEN_NAME = /^[A-Za-z0-9_]*Stor(?:y|ies)[A-Za-z0-9_]*Seen[A-Za-z0-9_]*Mutation$/;
  const SEEN_PATH = /\/stories\/reel\/seen\/?(?:$|[?#])/i;
  const MAX_BODY = 64 * 1024;

  function friendlyNameFromBody(body) {
    let text = "";
    try {
      if (typeof body === "string") {
        text = body;
      } else if (body instanceof root.URLSearchParams) {
        text = body.toString();
      } else if (root.FormData && body instanceof root.FormData) {
        const value = body.get("fb_api_req_friendly_name");
        return typeof value === "string" ? value : "";
      }
    } catch (_error) {
      return "";
    }
    if (!text || text.length > MAX_BODY) {
      return "";
    }
    try {
      return new root.URLSearchParams(text).get("fb_api_req_friendly_name") || "";
    } catch (_error) {
      return "";
    }
  }

  function pathOf(url) {
    try {
      return new root.URL(String(url), root.location && root.location.href).pathname;
    } catch (_error) {
      return "";
    }
  }

  function isSeenRequest(method, url, headerName, body) {
    if (String(method || "GET").toUpperCase() !== "POST") {
      return false;
    }
    if (SEEN_PATH.test(pathOf(url) + "?")) {
      return true;
    }
    return SEEN_NAME.test(String(headerName || "")) || SEEN_NAME.test(friendlyNameFromBody(body));
  }

  const XHR = root.XMLHttpRequest;
  if (XHR && XHR.prototype) {
    const proto = XHR.prototype;
    const open = proto.open;
    const setRequestHeader = proto.setRequestHeader;
    const send = proto.send;
    const details = new WeakMap();
    proto.open = function(method, url) {
      details.set(this, { method: String(method), url: String(url), name: "" });
      return open.apply(this, arguments);
    };
    proto.setRequestHeader = function(name, value) {
      const entry = details.get(this);
      if (entry && String(name).toLowerCase() === "x-fb-friendly-name") {
        entry.name = String(value);
      }
      return setRequestHeader.apply(this, arguments);
    };
    proto.send = function(body) {
      const entry = details.get(this);
      if (entry && isSeenRequest(entry.method, entry.url, entry.name, body)) {
        // Before send() an abort fires no event: the request simply never
        // starts, which Instagram's viewer tolerates.
        this.abort();
        return undefined;
      }
      return send.apply(this, arguments);
    };
  }

  const nativeFetch = root.fetch;
  if (typeof nativeFetch === "function") {
    root.fetch = function(input, init) {
      try {
        const request = root.Request && input instanceof root.Request ? input : null;
        const method = init && init.method || request && request.method || "GET";
        const url = request ? request.url : input;
        let name = "";
        if (init && init.headers) {
          name = new root.Headers(init.headers).get("x-fb-friendly-name") || "";
        } else if (request) {
          name = request.headers.get("x-fb-friendly-name") || "";
        }
        if (isSeenRequest(method, url, name, init && init.body)) {
          return Promise.reject(new TypeError("NetworkError when attempting to fetch resource."));
        }
      } catch (_error) {
        // Unreadable arguments: let the page's own fetch decide.
      }
      return nativeFetch.apply(this, arguments);
    };
  }

  const navigatorObject = root.navigator;
  if (navigatorObject && typeof navigatorObject.sendBeacon === "function") {
    const sendBeacon = navigatorObject.sendBeacon;
    navigatorObject.sendBeacon = function(url, data) {
      if (isSeenRequest("POST", url, "", data)) {
        return true;
      }
      return sendBeacon.apply(this, arguments);
    };
  }
})(typeof globalThis === "object" ? globalThis : this);
