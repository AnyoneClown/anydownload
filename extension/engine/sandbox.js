"use strict";

// Sandboxed page for the video engine (manifest key "sandbox").
//
// yt-dlp's YouTube support has to evaluate a transformed copy of the player
// script YouTube serves. That is code the extension does not ship, so it only
// ever runs here: a document with an opaque origin, no extension APIs, no
// cookies or storage, and a content security policy without any network
// access (default-src 'none'). The script can compute a string and nothing
// else; the string goes back to the page with postMessage.

const MAX_SCRIPT_LENGTH = 16 * 1024 * 1024;
const MAX_OUTPUT_LENGTH = 4 * 1024 * 1024;

window.addEventListener("message", (event) => {
  if (event.source !== window.parent) {
    return;
  }
  const message = event.data;
  if (!message || message.type !== "anydownload-challenge" || typeof message.code !== "string") {
    return;
  }
  const reply = { type: "anydownload-challenge-result", id: message.id };
  try {
    if (message.code.length > MAX_SCRIPT_LENGTH) {
      throw new Error("The challenge script is too large.");
    }
    const lines = [];
    const capture = {
      log: (...values) => lines.push(values.map(String).join(" ")),
      warn: () => undefined,
      error: () => undefined,
      info: () => undefined,
      debug: () => undefined
    };
    // The solver prints its JSON result with console.log, like it does on the
    // command-line runtimes it was written for.
    new Function("console", message.code)(capture);
    const output = lines.join("\n");
    if (output.length > MAX_OUTPUT_LENGTH) {
      throw new Error("The challenge result is too large.");
    }
    reply.output = output;
  } catch (error) {
    reply.error = String(error && error.message || error).slice(0, 600);
  }
  window.parent.postMessage(reply, "*");
});

window.parent.postMessage({ type: "anydownload-sandbox-ready" }, "*");
