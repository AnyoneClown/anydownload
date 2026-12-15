"use strict";

// tests/run-all.cjs and its guard (tests/support/finish-guard.cjs).
const assert = require("assert").strict;
const fs = require("fs");
const path = require("path");

// The test runner's guard: a file whose asynchronous checks stop at a promise
// that never settles fails instead of passing quietly.
{
  const childProcess = require("child_process");
  const os = require("os");
  const guard = path.join(__dirname, "support", "finish-guard.cjs");
  const finished = JSON.stringify(path.join(__dirname, "support", "finished.cjs"));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "anydownload-guard-"));
  try {
    for (const [body, status] of [
      ["(async () => { await new Promise(() => {}); console.log(\"unreachable\"); })();", 1],
      [`(async () => { await null; require(${finished})(); })();`, 0],
      ["(async () => { throw new Error(\"failed\"); })().catch(() => { process.exitCode = 2; });", 2],
      ["console.log(\"no asynchronous checks\");", 0]
    ]) {
      const file = path.join(directory, "example-tests.cjs");
      fs.writeFileSync(file, body);
      const result = childProcess.spawnSync(process.execPath, ["--require", guard, file], { encoding: "utf8" });
      assert.equal(result.status, status, body);
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

console.log("Test runner checks passed.");
require("./support/finished.cjs")();
