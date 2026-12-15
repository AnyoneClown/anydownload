// Globals of the extension's classic scripts, for `npm run typecheck`
// (tsconfig.json checks extension/shared/ with checkJs).
//
// Each shared module is an IIFE that attaches its namespace to globalThis
// (`root.ImageDownloaderCore = api`) and falls back to module.exports in Node.
// The pages that use them read the namespace back from globalThis.

/**
 * Firefox's WebExtension API. The project has no type package for it, so the
 * namespace is untyped; modules that receive it as `browserObject` document
 * what they use.
 */
declare var browser: any;

interface Window {
  /** The manager tab's workspace, which embeds the dashboard pages (popup/popup.js). */
  AnyDownloadWorkspace?: { open(view: string, search?: string): void };
}
