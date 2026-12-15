"use strict";

// Runs the background page the way Firefox does: every script listed in
// manifest.json's background.scripts, in that order, in one global context.
//
//   const context = loadBackground({ browser, globals: { fetch }, overrides: { ImageDownloaderCollector: fixture } });
//
// `globals` are there before the first script runs: the browser API mock and
// whatever else a test controls (timers, fetch, Date, crypto). Web platform
// globals a background page has and a vm context lacks (URL, TextEncoder,
// AbortController, ...) are provided from Node unless `globals` replaces them.
//
// `overrides` replace namespaces the earlier scripts attached, just before
// background.js reads them: a collector fixture instead of the real page
// collector, or `AnyDownloadCloudRuntime: null` for a test that leaves cloud
// sync out. It may be a function of the context that returns the values.
//
// `afterScript(file, context)` runs after each script, for wrapping a module.
//
// Scripts that attach themselves only in the real background page (story
// privacy, stream detection, the stream service) stay inert: the context has
// no `location` unless a test supplies one.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const EXTENSION = path.resolve(__dirname, "../../extension");
const manifest = JSON.parse(fs.readFileSync(path.join(EXTENSION, "manifest.json"), "utf8"));
const BACKGROUND_SCRIPTS = Object.freeze(manifest.background.scripts.slice());
const LAST_SCRIPT = BACKGROUND_SCRIPTS[BACKGROUND_SCRIPTS.length - 1];
const compiled = new Map();

function script(file) {
  if (!compiled.has(file)) {
    compiled.set(file, new vm.Script(fs.readFileSync(path.join(EXTENSION, file), "utf8"), { filename: file }));
  }
  return compiled.get(file);
}

function platformGlobals() {
  return {
    AbortController, AbortSignal, Blob, DOMException, Headers, Request, Response, TextDecoder, TextEncoder, URL,
    URLSearchParams, atob, btoa, clearInterval, clearTimeout, console, crypto: globalThis.crypto, performance,
    queueMicrotask, setInterval, setTimeout, structuredClone,
    async fetch(url) {
      throw new Error(`Unexpected fetch of ${url}`);
    }
  };
}

function loadBackground(options = {}) {
  const context = vm.createContext({ ...platformGlobals(), ...(options.globals || {}), browser: options.browser });
  for (const file of BACKGROUND_SCRIPTS) {
    if (file === LAST_SCRIPT && options.overrides) {
      Object.assign(context, typeof options.overrides === "function" ? options.overrides(context) : options.overrides);
    }
    script(file).runInContext(context);
    if (typeof options.afterScript === "function") {
      options.afterScript(file, context);
    }
  }
  return context;
}

module.exports = { BACKGROUND_SCRIPTS, loadBackground };
