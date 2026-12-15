"use strict";

// Correctness rules only; formatting is left alone. ESLint is the only lint
// dependency (package.json pins it), so this file imports no shared configs or
// the "globals" package and lists what it needs instead.
const readonly = (names) => Object.fromEntries(names.map((name) => [name, "readonly"]));

const sharedGlobals = readonly([
  "AbortController", "AbortSignal", "Blob", "DOMException", "Intl", "Response", "Request", "Headers",
  "TextDecoder", "TextEncoder", "URL", "URLSearchParams", "clearInterval", "clearTimeout", "console",
  "crypto", "fetch", "globalThis", "performance", "queueMicrotask", "setInterval", "setTimeout",
  "structuredClone", "atob", "btoa", "CompressionStream", "ReadableStream", "WritableStream",
  "TransformStream", "FormData", "File", "FileReader"
]);

const pageGlobals = readonly([
  "browser", "document", "window", "navigator", "location", "history", "self", "top", "parent",
  "CSS", "DOMParser", "Element", "HTMLElement", "HTMLImageElement", "HTMLVideoElement",
  "HTMLInputElement", "Image", "IntersectionObserver", "MutationObserver", "ResizeObserver", "Node",
  "NodeFilter", "Event", "CustomEvent", "KeyboardEvent", "MouseEvent", "XMLHttpRequest",
  "requestAnimationFrame", "cancelAnimationFrame", "requestIdleCallback", "cancelIdleCallback",
  "getComputedStyle", "matchMedia", "createImageBitmap", "indexedDB", "caches", "screen",
  "Option", "sessionStorage", "localStorage", "addEventListener", "removeEventListener",
  // Shared modules attach to the page and fall back to CommonJS in tests.
  "module", "require"
]);

const nodeGlobals = readonly([
  "Buffer", "__dirname", "__filename", "exports", "module", "process", "require", "setImmediate",
  "clearImmediate"
]);

const rules = {
  "eqeqeq": ["error", "always", { null: "ignore" }],
  "for-direction": "error",
  "getter-return": "error",
  "no-async-promise-executor": "error",
  "no-class-assign": "error",
  "no-compare-neg-zero": "error",
  "no-cond-assign": "error",
  "no-const-assign": "error",
  "no-constant-binary-expression": "error",
  "no-debugger": "error",
  "no-dupe-args": "error",
  "no-dupe-class-members": "error",
  "no-dupe-else-if": "error",
  "no-dupe-keys": "error",
  "no-duplicate-case": "error",
  "no-empty": ["error", { allowEmptyCatch: true }],
  "no-empty-pattern": "error",
  "no-ex-assign": "error",
  "no-fallthrough": "error",
  "no-func-assign": "error",
  "no-global-assign": "error",
  "no-import-assign": "error",
  "no-invalid-regexp": "error",
  "no-irregular-whitespace": "error",
  "no-loss-of-precision": "error",
  "no-misleading-character-class": "error",
  "no-new-native-nonconstructor": "error",
  "no-obj-calls": "error",
  "no-redeclare": "error",
  "no-self-assign": "error",
  "no-self-compare": "error",
  "no-setter-return": "error",
  "no-shadow-restricted-names": "error",
  "no-sparse-arrays": "error",
  "no-this-before-super": "error",
  "no-undef": "error",
  "no-unexpected-multiline": "error",
  "no-unreachable": "error",
  "no-unsafe-finally": "error",
  "no-unsafe-negation": "error",
  "no-unsafe-optional-chaining": "error",
  "no-unused-private-class-members": "error",
  "no-unused-vars": ["error", {
    args: "after-used",
    argsIgnorePattern: "^_",
    caughtErrorsIgnorePattern: "^_",
    varsIgnorePattern: "^_"
  }],
  "no-useless-catch": "error",
  "no-var": "error",
  "prefer-const": ["error", { destructuring: "all" }],
  "require-yield": "error",
  "use-isnan": "error",
  "valid-typeof": "error"
};

module.exports = [
  {
    // Third-party code: the vendored Mediabunny release (kept byte for byte) and
    // the video engine's downloaded Pyodide and yt-dlp runtime.
    ignores: ["node_modules/**", "web-ext-artifacts/**", "release-artifacts/**", "amo-artifacts/**", "benchmarks/**",
      "extension/vendor/**", "extension/engine/runtime/**", "site/dist/**", ".wrangler/**"]
  },
  {
    files: ["extension/**/*.js"],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: "script",
      globals: { ...sharedGlobals, ...pageGlobals }
    },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules
  },
  {
    // The website's one script, a plain page script.
    files: ["site/static/**/*.js"],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: "script",
      globals: { ...sharedGlobals, ...readonly(["document", "window", "navigator", "location", "IntersectionObserver",
        "matchMedia", "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle", "Element", "HTMLElement", "Event"]) }
    },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules
  },
  {
    files: ["tests/**/*.cjs", "scripts/**/*.cjs", "scripts/**/*.js", "eslint.config.cjs"],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: "commonjs",
      // The benchmark scripts run inside extension pages and use their globals.
      globals: { ...sharedGlobals, ...nodeGlobals, ...pageGlobals, ImageDownloaderTemplates: "readonly" }
    },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules
  }
];
