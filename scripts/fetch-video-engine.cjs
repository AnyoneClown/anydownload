#!/usr/bin/env node
"use strict";

// Installs the optional video engine (Pyodide, yt-dlp and its challenge
// solver scripts) into extension/engine/runtime.
//
// The files are the unmodified official releases named in
// video-engine.lock.json, downloaded from the npm registry and PyPI and
// verified by checksum before anything is written. Nothing is transpiled,
// bundled or patched, so the installed directory is byte-for-byte
// reproducible from the lock file:
//
//   node scripts/fetch-video-engine.cjs           install (skips verified files)
//   node scripts/fetch-video-engine.cjs --check   verify an existing install
//   node scripts/fetch-video-engine.cjs --remove  delete the runtime directory
//
// Requires Node 20+ and no dependencies.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const ROOT = path.resolve(__dirname, "..");
const LOCK_PATH = path.join(ROOT, "video-engine.lock.json");
const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;

// web-ext leaves every *.zip out of the package it builds, so a release file
// with that extension is installed under another name. Its bytes, and the
// checksum they are verified against, stay those of the upstream release.
function installedName(component, name) {
  const renamed = component.installAs && component.installAs[name];
  if (renamed !== undefined && !/^[A-Za-z0-9._-]+$/.test(renamed)) {
    throw new Error(`${component.name}: invalid installed name for ${name}.`);
  }
  return renamed || name;
}

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function readLock() {
  const lock = JSON.parse(fs.readFileSync(LOCK_PATH, "utf8"));
  if (lock.target !== "extension/engine/runtime" || !Array.isArray(lock.components)) {
    throw new Error("video-engine.lock.json is not valid.");
  }
  for (const component of lock.components) {
    if (!/^https:\/\/(?:registry\.npmjs\.org|files\.pythonhosted\.org)\//.test(component.url)) {
      throw new Error(`${component.name}: only the npm registry and PyPI are allowed sources.`);
    }
    for (const [name, digest] of Object.entries(component.files)) {
      if (!/^[A-Za-z0-9._-]+$/.test(name) || !/^[0-9a-f]{64}$/.test(digest)) {
        throw new Error(`${component.name}: invalid file entry ${name}.`);
      }
    }
  }
  return lock;
}

// Minimal reader for the ustar archives npm publishes.
function untar(buffer) {
  const files = new Map();
  let offset = 0;
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      break;
    }
    const text = (start, length) => header.subarray(start, start + length).toString("utf8").replace(/\0.*$/, "");
    const size = Number.parseInt(text(124, 12).trim() || "0", 8);
    const type = text(156, 1);
    const prefix = text(345, 155);
    const name = prefix ? `${prefix}/${text(0, 100)}` : text(0, 100);
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error("The archive contains an invalid entry.");
    }
    offset += 512;
    if (type === "0" || type === "") {
      files.set(name, buffer.subarray(offset, offset + size));
    }
    offset += Math.ceil(size / 512) * 512;
  }
  return files;
}

async function download(url) {
  const response = await fetch(url, { redirect: "error" });
  if (!response.ok) {
    throw new Error(`${url}: HTTP ${response.status}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_DOWNLOAD_BYTES) {
    throw new Error(`${url}: larger than expected.`);
  }
  return bytes;
}

function verifyInstalled(lock, target) {
  const problems = [];
  for (const component of lock.components) {
    for (const [name, digest] of Object.entries(component.files)) {
      const file = path.join(target, installedName(component, name));
      if (!fs.existsSync(file)) {
        problems.push(`${name} is missing`);
      } else if (sha256(fs.readFileSync(file)) !== digest) {
        problems.push(`${name} does not match its checksum`);
      }
    }
  }
  return problems;
}

function runtimeManifest(lock) {
  const find = (name) => lock.components.find((component) => component.name === name);
  return {
    pyodide: find("pyodide").version,
    ytDlp: find("yt-dlp").version,
    ytDlpEjs: find("yt-dlp-ejs").version,
    standardLibrary: installedName(find("pyodide"), "python_stdlib.zip"),
    wheels: lock.components
      .filter((component) => component.archive === "wheel")
      .flatMap((component) => Object.keys(component.files))
  };
}

async function install(lock, target) {
  fs.mkdirSync(target, { recursive: true });
  for (const component of lock.components) {
    const pending = Object.entries(component.files).filter(([name, digest]) => {
      const file = path.join(target, installedName(component, name));
      return !fs.existsSync(file) || sha256(fs.readFileSync(file)) !== digest;
    });
    if (!pending.length) {
      console.log(`${component.name} ${component.version}: already installed`);
      continue;
    }
    console.log(`${component.name} ${component.version}: downloading ${component.url}`);
    const bytes = await download(component.url);
    let contents;
    if (component.archive === "npm") {
      const [algorithm, expected] = component.integrity.split("-");
      if (crypto.createHash(algorithm).update(bytes).digest("base64") !== expected) {
        throw new Error(`${component.name}: the downloaded archive does not match its integrity value.`);
      }
      const entries = untar(zlib.gunzipSync(bytes));
      contents = new Map(Object.keys(component.files).map((name) => [name, entries.get(`package/${name}`)]));
    } else {
      contents = new Map([[Object.keys(component.files)[0], bytes]]);
    }
    for (const [name, digest] of Object.entries(component.files)) {
      const data = contents.get(name);
      if (!data) {
        throw new Error(`${component.name}: ${name} is not in the downloaded release.`);
      }
      if (sha256(data) !== digest) {
        throw new Error(`${component.name}: ${name} does not match the checksum in video-engine.lock.json.`);
      }
      fs.writeFileSync(path.join(target, installedName(component, name)), data);
      if (installedName(component, name) !== name) {
        fs.rmSync(path.join(target, name), { force: true });
      }
    }
  }
  fs.writeFileSync(path.join(target, "manifest.json"), `${JSON.stringify(runtimeManifest(lock), null, 2)}\n`);
}

async function main() {
  const lock = readLock();
  const target = path.join(ROOT, lock.target);
  const mode = process.argv[2] || "";
  if (mode === "--remove") {
    fs.rmSync(target, { recursive: true, force: true });
    console.log(`Removed ${lock.target}`);
    return;
  }
  if (mode && mode !== "--check") {
    throw new Error(`Unknown option ${mode}`);
  }
  if (mode !== "--check") {
    await install(lock, target);
  }
  const problems = verifyInstalled(lock, target);
  const manifestPath = path.join(target, "manifest.json");
  if (!problems.length && (!fs.existsSync(manifestPath) ||
      JSON.stringify(JSON.parse(fs.readFileSync(manifestPath, "utf8"))) !== JSON.stringify(runtimeManifest(lock)))) {
    problems.push("manifest.json does not match the lock file");
  }
  if (problems.length) {
    throw new Error(`The video engine is not installed correctly: ${problems.join("; ")}. Run node scripts/fetch-video-engine.cjs`);
  }
  const total = fs.readdirSync(target).reduce((sum, name) => sum + fs.statSync(path.join(target, name)).size, 0);
  console.log(`Video engine verified in ${lock.target} (${(total / 1048576).toFixed(1)} MiB).`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message || error);
    process.exitCode = 1;
  });
}

module.exports = { readLock, runtimeManifest, untar, verifyInstalled };
