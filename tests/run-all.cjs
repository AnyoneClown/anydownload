"use strict";

// Runs every test script in its own Node process, several at a time, and
// reports all failures instead of stopping at the first one.
//
//   node tests/run-all.cjs              every test
//   node tests/run-all.cjs queue popup  only files whose name contains a word
//   TEST_JOBS=1 node tests/run-all.cjs  one file at a time
//
// Files ending in -live-tests.cjs need real services and credentials, so they
// only run when named explicitly.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const testsDirectory = __dirname;
const root = path.resolve(testsDirectory, "..");
const MAX_OUTPUT_CHARACTERS = 200000;

function discover(filters) {
  const files = fs.readdirSync(testsDirectory)
    .filter((name) => name === "run-tests.cjs" || /-tests\.cjs$/.test(name))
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
    const child = spawn(process.execPath, [path.join(testsDirectory, name)], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"]
    });
    child.stdout.setEncoding("utf8").on("data", append);
    child.stderr.setEncoding("utf8").on("data", append);
    child.on("error", (error) => {
      resolve({ name, ok: false, output: `${output}\n${error.stack || error}`, ms: Date.now() - startedAt });
    });
    child.on("close", (code, signal) => {
      resolve({
        name,
        ok: code === 0,
        output: signal ? `${output}\nTerminated by ${signal}.` : output,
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
