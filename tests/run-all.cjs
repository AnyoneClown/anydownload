"use strict";

// Runs every test script in its own Node process, several at a time, and
// reports all failures instead of stopping at the first one.
//
//   node tests/run-all.cjs              every test
//   node tests/run-all.cjs queue popup  only files whose name contains a word
//   TEST_JOBS=1 node tests/run-all.cjs  one file at a time
//
// Files ending in -live-tests.cjs need real services and credentials, so they
// only run when named explicitly. A file that runs longer than TEST_TIMEOUT_MS
// (default three minutes) is stopped and fails, and one whose asynchronous
// checks end early without an error fails too (tests/support/finished.cjs).
// A passing file that skipped checks says so in a line starting "SKIPPED:",
// which is repeated at the end of the report.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const testsDirectory = __dirname;
const root = path.resolve(testsDirectory, "..");
const MAX_OUTPUT_CHARACTERS = 200000;
const TIMEOUT_MS = Number.parseInt(process.env.TEST_TIMEOUT_MS || "", 10) > 0
  ? Number.parseInt(process.env.TEST_TIMEOUT_MS, 10)
  : 3 * 60 * 1000;
const GUARD = path.join(testsDirectory, "support", "finish-guard.cjs");
// Node 24 now and then crashes (SIGSEGV) while a test runs: V8 collects garbage
// on entry to a function its baseline compiler (Sparkplug) built and follows a
// stale pointer. The tests need no baseline compiler, so they run without it.
const NODE_FLAGS = ["--no-sparkplug"];

function discover(filters) {
  const files = fs.readdirSync(testsDirectory)
    .filter((name) => /-tests\.cjs$/.test(name))
    .sort((left, right) => left.localeCompare(right));
  if (filters.length) {
    return files.filter((name) => filters.some((filter) => name.includes(filter)));
  }
  return files.filter((name) => !/-live-tests\.cjs$/.test(name));
}

function jobCount(total) {
  const requested = Number.parseInt(process.env.TEST_JOBS || "", 10);
  const available = typeof os.availableParallelism === "function"
    ? os.availableParallelism()
    : os.cpus().length;
  const limit = Number.isInteger(requested) && requested > 0 ? requested : Math.min(available, 8);
  return Math.max(1, Math.min(limit, total));
}

function runFile(name) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let output = "";
    const append = (chunk) => {
      if (output.length < MAX_OUTPUT_CHARACTERS) {
        output += chunk;
      }
    };
    const child = spawn(process.execPath, [...NODE_FLAGS, "--require", GUARD, path.join(testsDirectory, name)], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, TIMEOUT_MS);
    child.stdout.setEncoding("utf8").on("data", append);
    child.stderr.setEncoding("utf8").on("data", append);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ name, ok: false, output: `${output}\n${error.stack || error}`, ms: Date.now() - startedAt });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({
        name,
        ok: code === 0 && !timedOut,
        output: timedOut
          ? `${output}\nStopped after ${(TIMEOUT_MS / 1000).toFixed(0)} s: the file did not finish (TEST_TIMEOUT_MS).`
          : signal ? `${output}\nTerminated by ${signal}.` : output,
        ms: Date.now() - startedAt
      });
    });
  });
}

async function main() {
  const files = discover(process.argv.slice(2));
  if (!files.length) {
    console.error("No test files matched.");
    process.exitCode = 1;
    return;
  }

  const startedAt = Date.now();
  const results = [];
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const name = files[next];
      next += 1;
      const result = await runFile(name);
      results.push(result);
      console.log(`${result.ok ? "ok  " : "FAIL"} ${name} (${(result.ms / 1000).toFixed(1)} s)`);
    }
  };
  await Promise.all(Array.from({ length: jobCount(files.length) }, worker));

  const failed = results.filter((result) => !result.ok)
    .sort((left, right) => left.name.localeCompare(right.name));
  for (const result of failed) {
    console.error(`\n--- ${result.name} ---\n${result.output.trim()}`);
  }
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
  const skipped = results.filter((result) => result.ok)
    .sort((left, right) => left.name.localeCompare(right.name))
    .flatMap((result) => result.output.split("\n").filter((line) => line.startsWith("SKIPPED:"))
      .map((line) => `${result.name}: ${line}`));
  if (skipped.length) {
    console.warn(`\n${skipped.join("\n")}`);
  }
  if (failed.length) {
    console.error(`\n${failed.length} of ${files.length} test files failed in ${seconds} s: ${failed.map((result) => result.name).join(", ")}`);
    process.exitCode = 1;
    return;
  }
  console.log(`\nAll ${files.length} test files passed in ${seconds} s.`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
