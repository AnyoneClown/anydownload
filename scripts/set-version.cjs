"use strict";

// Sets the release version everywhere it is recorded and dates the changelog.
//
//   node scripts/set-version.cjs 1.31.0
//   node scripts/set-version.cjs 1.31.0 --date=2026-12-01
//
// It edits extension/manifest.json, package.json and CHANGELOG.md (the
// Unreleased entries become the new version's section). Review the diff,
// then commit and tag as described in AGENTS.md.
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const VERSION_PATTERN = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;

function fail(message) {
  console.error(message);
  process.exit(1);
}

function compareVersions(left, right) {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) {
      return a[index] - b[index];
    }
  }
  return 0;
}

function replaceJsonVersion(relativePath, version) {
  const file = path.join(root, relativePath);
  const source = fs.readFileSync(file, "utf8");
  const current = JSON.parse(source).version;
  // Replace only the first top-level "version" so the file keeps its layout.
  const pattern = /^(\s*"version"\s*:\s*")[^"]*(")/m;
  if (!pattern.test(source)) {
    fail(`${relativePath} has no "version" field.`);
  }
  const updated = source.replace(pattern, `$1${version}$2`);
  if (JSON.parse(updated).version !== version) {
    fail(`${relativePath} could not be updated safely.`);
  }
  return { file, updated, current };
}

function datedChangelog(version, date) {
  const file = path.join(root, "CHANGELOG.md");
  const source = fs.readFileSync(file, "utf8");
  if (source.includes(`## [${version}]`)) {
    fail(`CHANGELOG.md already has a section for ${version}.`);
  }
  const marker = "## [Unreleased]";
  const start = source.indexOf(marker);
  if (start < 0) {
    fail("CHANGELOG.md has no [Unreleased] section.");
  }
  const bodyStart = start + marker.length;
  const nextSection = source.indexOf("\n## [", bodyStart);
  const body = source.slice(bodyStart, nextSection < 0 ? source.length : nextSection);
  if (!body.trim()) {
    fail("CHANGELOG.md has nothing under [Unreleased]; write the release notes first.");
  }
  const updated = `${source.slice(0, bodyStart)}\n\n## [${version}] - ${date}${source.slice(bodyStart)}`;
  return { file, updated };
}

function main() {
  const args = process.argv.slice(2);
  const version = args.find((arg) => !arg.startsWith("--"));
  const dateArg = args.find((arg) => arg.startsWith("--date="));
  if (!version || !VERSION_PATTERN.test(version)) {
    fail("Usage: node scripts/set-version.cjs <major.minor.patch> [--date=YYYY-MM-DD]");
  }
  const now = new Date();
  const date = dateArg
    ? dateArg.slice("--date=".length)
    : [now.getFullYear(), now.getMonth() + 1, now.getDate()]
      .map((part, index) => String(part).padStart(index ? 2 : 4, "0")).join("-");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
    fail("The date must look like 2026-12-01.");
  }

  const manifest = replaceJsonVersion("extension/manifest.json", version);
  const packageJson = replaceJsonVersion("package.json", version);
  if (compareVersions(version, manifest.current) <= 0) {
    fail(`The new version must be higher than ${manifest.current}.`);
  }
  const changelog = datedChangelog(version, date);

  // Everything validated; write the three files together.
  for (const change of [manifest, packageJson, changelog]) {
    fs.writeFileSync(change.file, change.updated);
  }
  console.log(`Version ${manifest.current} -> ${version} (${date}).`);
  console.log("Updated extension/manifest.json, package.json and CHANGELOG.md.");
  console.log(`Next: npm run check, commit, then: git tag -a v${version} -m "AnyDownload ${version}"`);
}

main();
