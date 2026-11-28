// Video engine worker: runs yt-dlp inside Pyodide.
//
// Everything is loaded from the extension package (engine/runtime); nothing
// is fetched from a CDN. The worker has no extension APIs, so requests that
// need a Referer, Origin or Cookie header, and YouTube's JavaScript
// challenges, are delegated to the page that owns it.
"use strict";

const RUNTIME_URL = new URL("./runtime/", self.location.href).href;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const MAX_REQUESTS_PER_EXTRACTION = 200;
const MAX_CHALLENGE_BYTES = 16 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30 * 1000;
// Headers a page may not set with fetch() but that sites check; the owning
// page adds them with a temporary declarativeNetRequest session rule.
const RULE_HEADERS = new Set(["cookie", "origin", "referer"]);
// Headers the browser manages itself.
const DROPPED_HEADERS = /^(?:accept-charset|accept-encoding|access-control-.*|connection|content-length|date|dnt|expect|host|keep-alive|permissions-policy|proxy-.*|sec-.*|te|trailer|transfer-encoding|upgrade|via)$/i;

let pyodide = null;
let extraction = null;
let rpcCounter = 0;
const pendingRpc = new Map();

function rpc(method, payload) {
  return new Promise((resolve, reject) => {
    rpcCounter += 1;
    pendingRpc.set(rpcCounter, { resolve, reject });
    self.postMessage({ type: "rpc", rpcId: rpcCounter, method, payload });
  });
}

function httpUrl(value) {
  const url = new URL(String(value));
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
    throw new Error("Only http and https requests are allowed.");
  }
  return url.href;
}

self.anydownloadSandboxAvailable = false;

self.anydownloadStatus = (text) => {
  self.postMessage({ type: "status", text: String(text).slice(0, 600) });
};

self.anydownloadRunChallenge = (code) => {
  const source = String(code);
  if (source.length > MAX_CHALLENGE_BYTES) {
    throw new Error("The challenge script is too large.");
  }
  return rpc("challenge", { code: source });
};

self.anydownloadFetch = async (method, rawUrl, headersJson, body) => {
  if (!extraction) {
    throw new Error("No extraction is running.");
  }
  extraction.requests += 1;
  if (extraction.requests > MAX_REQUESTS_PER_EXTRACTION) {
    throw new Error("The site needed too many requests.");
  }
  const url = httpUrl(rawUrl);
  const direct = {};
  const ruled = {};
  for (const [name, value] of Object.entries(JSON.parse(headersJson))) {
    const lower = name.toLowerCase();
    if (lower === "cookie" && extraction.useCookies) {
      // The browser sends the user's own cookies for this site.
      continue;
    }
    if (RULE_HEADERS.has(lower)) {
      ruled[name] = String(value);
    } else if (!DROPPED_HEADERS.test(lower)) {
      direct[name] = String(value);
    }
  }
  let ruleId = null;
  if (Object.keys(ruled).length) {
    ruleId = await rpc("header-rule", { url, headers: ruled });
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: String(method || "GET"),
      headers: direct,
      body: body == null ? undefined : body,
      credentials: extraction.useCookies ? "include" : "omit",
      cache: "no-store",
      redirect: "follow",
      signal: controller.signal
    });
    const reader = response.body ? response.body.getReader() : null;
    const parts = [];
    let size = 0;
    while (reader) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        controller.abort();
        throw new Error("A response was larger than the engine accepts.");
      }
      parts.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.byteLength;
    }
    return {
      status: response.status,
      url: response.url || url,
      headers: JSON.stringify(Array.from(response.headers)),
      body: bytes
    };
  } finally {
    clearTimeout(timer);
    if (ruleId !== null) {
      rpc("header-rule-release", { ruleId }).catch(() => undefined);
    }
  }
};

async function initialize(options) {
  self.anydownloadSandboxAvailable = Boolean(options && options.sandbox);
  if (!self.WebAssembly || typeof self.WebAssembly.Suspending !== "function") {
    throw new Error("This Firefox version cannot run the video engine (WebAssembly JSPI is missing).");
  }
  const manifest = await (await fetch(`${RUNTIME_URL}manifest.json`)).json();
  if (!/^[A-Za-z0-9._-]+$/.test(String(manifest.standardLibrary))) {
    throw new Error("The engine manifest names an invalid standard library file.");
  }
  const { loadPyodide } = await import("./runtime/pyodide.mjs");
  pyodide = await loadPyodide({ indexURL: RUNTIME_URL, stdLibURL: `${RUNTIME_URL}${manifest.standardLibrary}` });
  for (const wheel of manifest.wheels) {
    if (!/^[A-Za-z0-9._-]+\.whl$/.test(wheel)) {
      throw new Error("The engine manifest lists an invalid package.");
    }
    pyodide.unpackArchive(await (await fetch(`${RUNTIME_URL}${wheel}`)).arrayBuffer(), "wheel");
  }
  pyodide.runPython(await (await fetch(new URL("./bridge.py", self.location.href))).text());
  return JSON.parse(pyodide.runPython("anydownload_versions()"));
}

async function extract(message) {
  if (extraction) {
    throw new Error("Another search is already running.");
  }
  extraction = { requests: 0, useCookies: Boolean(message.useCookies) };
  try {
    pyodide.globals.set("_anydownload_url", httpUrl(message.url));
    pyodide.globals.set("_anydownload_options", JSON.stringify({
      userAgent: String(message.userAgent || ""),
      language: String(message.language || "")
    }));
    // runPythonAsync enters Python through a promising call, which is what
    // lets the synchronous yt-dlp code wait for fetch() and the sandbox.
    return JSON.parse(await pyodide.runPythonAsync("anydownload_extract(_anydownload_url, _anydownload_options)"));
  } finally {
    extraction = null;
  }
}

self.onmessage = async (event) => {
  const message = event.data || {};
  if (message.type === "rpc-result") {
    const pending = pendingRpc.get(message.rpcId);
    if (pending) {
      pendingRpc.delete(message.rpcId);
      if (message.error) {
        pending.reject(new Error(String(message.error)));
      } else {
        pending.resolve(message.result);
      }
    }
    return;
  }
  try {
    if (message.type === "init") {
      self.postMessage({ type: "ready", id: message.id, versions: await initialize(message) });
    } else if (message.type === "extract") {
      self.postMessage({ type: "result", id: message.id, result: await extract(message) });
    }
  } catch (error) {
    self.postMessage({ type: "error", id: message.id, error: String(error && error.message || error).slice(0, 1200) });
  }
};
