"use strict";

// Runs the media manager's scripts the way Firefox does for popup.html: every
// <script src> of the page, in its order, in one global context. The page
// waits for DOMContentLoaded before it scans anything, and the context's
// `document` decides whether that ever happens; tests drive the manager
// through the namespace it exposes, globalThis.AnyDownloadManager.
//
//   const context = loadManager({ globals: { browser, document, location }, overrides: { ImageDownloaderTemplates: measured } });
//   const manager = context.AnyDownloadManager;
//
// `globals` are there before the first script (or `context`, the object
// itself, when the test changes it later); `overrides` replace namespaces
// the earlier scripts attached, just before the page's last script reads them
// (a function of the context may return them instead).
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const EXTENSION = path.resolve(__dirname, "../../extension");
const PAGE = path.join(EXTENSION, "popup", "popup.html");
const compiled = new Map();

// The page's scripts relative to extension/, in document order.
function pageScripts(page = PAGE) {
  const html = fs.readFileSync(page, "utf8");
  return [...html.matchAll(/<script\s+src="([^"]+)"><\/script>/g)]
    .map((match) => path.relative(EXTENSION, path.resolve(path.dirname(page), match[1])).split(path.sep).join("/"));
}

const MANAGER_SCRIPTS = Object.freeze(pageScripts());

function script(file) {
  if (!compiled.has(file)) {
    compiled.set(file, new vm.Script(fs.readFileSync(path.join(EXTENSION, file), "utf8"), { filename: file }));
  }
  return compiled.get(file);
}

function loadManager(options = {}) {
  // `context` is an object the test keeps and changes later: it becomes the
  // page's global object itself instead of a copy of `globals`.
  const context = options.context ? vm.createContext(options.context) : vm.createContext({ ...(options.globals || {}) });
  const last = MANAGER_SCRIPTS[MANAGER_SCRIPTS.length - 1];
  for (const file of MANAGER_SCRIPTS) {
    if (file === last && options.overrides) {
      Object.assign(context, typeof options.overrides === "function" ? options.overrides(context) : options.overrides);
    }
    script(file).runInContext(context);
  }
  return context;
}

// Runs the manager's own scripts (popup/*.js) again in a context that already
// has the shared modules, for a check that opens the manager again with a
// different browser, address or dictionary. Its parts must be run again too:
// their functions see the globals of the context they were run in.
function rerunManager(context) {
  for (const file of MANAGER_SCRIPTS.filter((name) => name.startsWith("popup/"))) {
    script(file).runInContext(context);
  }
  return context.AnyDownloadManager;
}

module.exports = { MANAGER_SCRIPTS, loadManager, pageScripts, rerunManager };
