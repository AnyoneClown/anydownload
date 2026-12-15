"use strict";

// Loaded with --require by tests/run-all.cjs before each test file; see
// finished.cjs. A file with asynchronous checks that exits "successfully"
// without reaching its last check fails instead.
const fs = require("node:fs");
const path = require("node:path");
const finished = require("./finished.cjs");

const file = process.argv[1] || "";
let source = "";
try {
  source = fs.readFileSync(file, "utf8");
} catch (_error) {
  source = "";
}
if (/\basync\b|\.then\(/.test(source)) {
  process.on("exit", (code) => {
    if (code === 0 && !finished.state.finished) {
      process.stderr.write(`${path.basename(file)} ended before its last check: a promise it waited for never settled, ` +
        "or it does not call require(\"./support/finished.cjs\")() after its last check.\n");
      process.exitCode = 1;
    }
  });
}
