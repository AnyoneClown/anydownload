"use strict";

// Finds every piece of interface text that extension/shared/i18n.js can
// translate, and checks a locale dictionary against it.
//
//   node scripts/i18n-extract.cjs                       check extension/locales/*.js
//   node scripts/i18n-extract.cjs --list popup/         print the text found in matching files
//   node scripts/i18n-extract.cjs --dictionary=part.json popup/ sidebar/
//                                                       check one JSON dictionary against some files
//
// Sources of text:
//   t("...") and tn(count, "...", "...") calls in extension/**/*.js
//   text and title/aria-label/placeholder/alt attributes in extension/**/*.html
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const extensionDirectory = path.join(root, "extension");
const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9]*)\}/g;
const HAS_LETTER = /[A-Za-z]/;
const ATTRIBUTES = ["title", "aria-label", "placeholder", "alt"];
// Characters of a message that must appear together somewhere in the source.
const MESSAGE_PROBE_LENGTH = 24;
// Longest literal text of a message that may be assembled from single words.
const MESSAGE_ASSEMBLED_LENGTH = 40;
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };

function collapse(text) {
  return String(text).replace(/\s+/g, " ").trim();
}

function listFiles(directory, extension, found = []) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "locales" && entry.name !== "_locales") {
        listFiles(file, extension, found);
      }
    } else if (entry.name.endsWith(extension) && file !== path.join(extensionDirectory, "shared", "i18n.js")) {
      found.push(file);
    }
  }
  return found.sort();
}

function lineOf(source, index) {
  let line = 1;
  for (let cursor = 0; cursor < index; cursor += 1) {
    if (source.charCodeAt(cursor) === 10) {
      line += 1;
    }
  }
  return line;
}

function skipSpace(source, index) {
  let cursor = index;
  while (cursor < source.length && /\s/.test(source[cursor])) {
    cursor += 1;
  }
  return cursor;
}

// Reads one plain string literal. Returns null when the text at `index` is
// not a literal, and { interpolated: true } for a template with ${...}.
function readLiteral(source, index) {
  const quote = source[index];
  if (quote !== "\"" && quote !== "'" && quote !== "`") {
    return null;
  }
  let cursor = index + 1;
  while (cursor < source.length) {
    const character = source[cursor];
    if (character === "\\") {
      cursor += 2;
      continue;
    }
    if (quote === "`" && character === "$" && source[cursor + 1] === "{") {
      return { interpolated: true };
    }
    if (character === quote) {
      const literal = source.slice(index, cursor + 1);
      // The literal comes from this repository's own source.
      return { value: new Function(`return ${literal};`)(), end: cursor + 1 };
    }
    if (character === "\n" && quote !== "`") {
      return null;
    }
    cursor += 1;
  }
  return null;
}

// Skips one argument expression up to its top-level comma.
function skipArgument(source, index) {
  let depth = 0;
  let cursor = index;
  while (cursor < source.length) {
    const character = source[cursor];
    if (character === "\"" || character === "'" || character === "`") {
      const literal = readLiteral(source, cursor);
      if (!literal || literal.interpolated) {
        return -1;
      }
      cursor = literal.end;
      continue;
    }
    if (character === "(" || character === "[" || character === "{") {
      depth += 1;
    } else if (character === ")" || character === "]" || character === "}") {
      if (depth === 0) {
        return -1;
      }
      depth -= 1;
    } else if (character === "," && depth === 0) {
      return cursor;
    }
    cursor += 1;
  }
  return -1;
}

function extractScript(file, result) {
  const source = fs.readFileSync(file, "utf8");
  const relative = path.relative(root, file);
  const call = /(?<![\w$.])(?:I18n\.)?(tn|t)\(/g;
  for (let match = call.exec(source); match; match = call.exec(source)) {
    // A mention inside a comment line is not a call.
    const lineStart = source.lastIndexOf("\n", match.index) + 1;
    if (/^\s*(?:\/\/|\/\*|\*)/.test(source.slice(lineStart, match.index))) {
      continue;
    }
    const where = `${relative}:${lineOf(source, match.index)}`;
    let cursor = skipSpace(source, match.index + match[0].length);
    if (match[1] === "t") {
      const literal = readLiteral(source, cursor);
      const after = literal && !literal.interpolated ? source[skipSpace(source, literal.end)] : "";
      if (!literal || literal.interpolated || (after !== "," && after !== ")")) {
        result.problems.push(`${where}: t() needs one plain string literal as its first argument.`);
        continue;
      }
      result.strings.set(literal.value, result.strings.get(literal.value) || where);
      continue;
    }
    const comma = skipArgument(source, cursor);
    if (comma < 0) {
      result.problems.push(`${where}: tn() could not be parsed.`);
      continue;
    }
    cursor = skipSpace(source, comma + 1);
    const singular = readLiteral(source, cursor);
    const next = singular && !singular.interpolated ? skipSpace(source, singular.end) : -1;
    const plural = next >= 0 && source[next] === "," ? readLiteral(source, skipSpace(source, next + 1)) : null;
    if (!singular || singular.interpolated || !plural || plural.interpolated) {
      result.problems.push(`${where}: tn() needs plain string literals for its singular and plural forms.`);
      continue;
    }
    result.plurals.set(plural.value, { singular: singular.value, where });
  }
}

function decodeEntities(text) {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, name) => {
    if (name[0] === "#") {
      const code = name[1].toLowerCase() === "x" ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return Object.prototype.hasOwnProperty.call(ENTITIES, name.toLowerCase()) ? ENTITIES[name.toLowerCase()] : match;
  });
}

function extractPage(file, result) {
  const relative = path.relative(root, file);
  let html = fs.readFileSync(file, "utf8").replace(/<!--[\s\S]*?-->/g, "");
  // Text i18n.js leaves alone: scripts, styles, code samples, textarea
  // content and anything marked translate="no".
  // The tags stay, as the runtime sees the text before and after such an
  // element as two separate text nodes.
  const emptied = (match, open, _name, inner, close) => `${open}${inner.replace(/[^\n]/g, "")}${close}`;
  html = html.replace(/(<(script|style|code|textarea)\b[^>]*>)([\s\S]*?)(<\/\2>)/gi, emptied);
  html = html.replace(/(<([a-z0-9]+)\b[^>]*\btranslate="no"[^>]*>)([\s\S]*?)(<\/\2>)/gi,
    (match, open, name, inner, close) => `<${name}>${inner.replace(/[^\n]/g, "")}${close}`);
  const add = (text, index) => {
    const value = collapse(decodeEntities(text));
    if (value && HAS_LETTER.test(value) && !result.strings.has(value)) {
      result.strings.set(value, `${relative}:${lineOf(html, index)}`);
    }
  };
  const tag = /<[^>]*>/g;
  let cursor = 0;
  for (let match = tag.exec(html); match; match = tag.exec(html)) {
    add(html.slice(cursor, match.index), cursor);
    const attribute = new RegExp(`\\s(${ATTRIBUTES.join("|")})="([^"]*)"`, "g");
    for (let found = attribute.exec(match[0]); found; found = attribute.exec(match[0])) {
      add(found[2], match.index);
    }
    cursor = match.index + match[0].length;
  }
  add(html.slice(cursor), cursor);
}

function extract(filters) {
  const result = { strings: new Map(), plurals: new Map(), problems: [] };
  const wanted = (file) => !filters || !filters.length ||
    filters.some((filter) => path.relative(extensionDirectory, file).split(path.sep).join("/").includes(filter));
  for (const file of listFiles(extensionDirectory, ".js").filter(wanted)) {
    extractScript(file, result);
  }
  for (const file of listFiles(extensionDirectory, ".html").filter(wanted)) {
    extractPage(file, result);
  }
  return result;
}

function placeholders(text) {
  return new Set(Array.from(String(text).matchAll(PLACEHOLDER), (match) => match[1]));
}

function sourceCorpus() {
  return listFiles(extensionDirectory, ".js").concat(listFiles(extensionDirectory, ".html"))
    .map((file) => fs.readFileSync(file, "utf8").replace(/\\(["'`])/g, "$1")).join("\n");
}

// Compares a dictionary with the extracted text. `complete` also reports
// dictionary entries that no longer match anything in the source.
function check(dictionary, extracted, options) {
  const settings = Object.assign({ complete: true }, options);
  const strings = dictionary.strings || {};
  const plurals = dictionary.plurals || {};
  const messages = dictionary.messages || {};
  const unchanged = new Set(dictionary.unchanged || []);
  const problems = extracted.problems.slice();
  const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

  for (const [source, where] of extracted.strings) {
    if (!own(strings, source) && !unchanged.has(source)) {
      problems.push(`${where}: no translation for ${JSON.stringify(source)}`);
    }
  }
  for (const [plural, details] of extracted.plurals) {
    if (!own(plurals, plural)) {
      problems.push(`${details.where}: no plural forms for ${JSON.stringify(plural)}`);
    }
  }
  const checkPlaceholders = (kind, source, translation) => {
    const allowed = placeholders(source);
    if (kind === "plural") {
      allowed.add("count");
    }
    for (const name of placeholders(translation)) {
      if (!allowed.has(name)) {
        problems.push(`${kind} ${JSON.stringify(source)}: translation uses unknown {${name}}`);
      }
    }
    if (kind !== "plural") {
      for (const name of allowed) {
        if (!placeholders(translation).has(name)) {
          problems.push(`${kind} ${JSON.stringify(source)}: translation drops {${name}}`);
        }
      }
    }
  };
  for (const [source, translation] of Object.entries(strings)) {
    if (typeof translation !== "string" || !translation.trim()) {
      problems.push(`string ${JSON.stringify(source)}: empty translation`);
      continue;
    }
    checkPlaceholders("string", source, translation);
    if (settings.complete && !extracted.strings.has(source)) {
      problems.push(`string ${JSON.stringify(source)}: not used by any t() call or page`);
    }
  }
  for (const [source, forms] of Object.entries(plurals)) {
    if (!Array.isArray(forms) || forms.length < 3 || forms.some((form) => typeof form !== "string" || !form.trim())) {
      problems.push(`plural ${JSON.stringify(source)}: needs at least the one, few and many forms`);
      continue;
    }
    forms.forEach((form) => checkPlaceholders("plural", source, form));
    if (settings.complete && !extracted.plurals.has(source)) {
      problems.push(`plural ${JSON.stringify(source)}: not used by any tn() call`);
    }
  }
  const corpus = settings.complete ? sourceCorpus() : "";
  const corpusWords = new Set(corpus.match(/[A-Za-z][A-Za-z-]{2,}/g) || []);
  for (const [source, translation] of Object.entries(messages)) {
    if (typeof translation !== "string" || !translation.trim()) {
      problems.push(`message ${JSON.stringify(source)}: empty translation`);
      continue;
    }
    checkPlaceholders("message", source, translation);
    if (settings.complete) {
      // A message is produced elsewhere, often by a template literal that
      // also picks words ("manifest${one ? " was" : "s were"} skipped"), so
      // only a stretch of its literal text can be looked up in the source.
      const parts = source.split(PLACEHOLDER).filter((_, index) => index % 2 === 0);
      const longest = parts.reduce((best, part) => (part.length > best.length ? part : best), "");
      const size = Math.min(MESSAGE_PROBE_LENGTH, longest.length);
      const present = longest.trim().length >= 4 && parts.some((part) => {
        for (let start = 0; start + size <= part.length; start += 1) {
          if (corpus.includes(part.slice(start, start + size))) {
            return true;
          }
        }
        return false;
      });
      // A short label ("Instagram story image") is often assembled from
      // single words, so for those every word has to exist instead.
      const literal = parts.join(" ");
      const words = literal.match(/[A-Za-z][A-Za-z-]{2,}/g) || [];
      const assembled = literal.length <= MESSAGE_ASSEMBLED_LENGTH && words.length > 0 &&
        words.every((word) => corpusWords.has(word));
      if (!present && !assembled) {
        problems.push(`message ${JSON.stringify(source)}: its text no longer appears in the source`);
      }
    }
  }
  for (const source of unchanged) {
    if (settings.complete && !extracted.strings.has(source)) {
      problems.push(`unchanged ${JSON.stringify(source)}: not used by any t() call or page`);
    }
    if (own(strings, source)) {
      problems.push(`unchanged ${JSON.stringify(source)}: also has a translation`);
    }
  }
  return problems;
}

function loadLocales() {
  const directory = path.join(extensionDirectory, "locales");
  if (!fs.existsSync(directory)) {
    return {};
  }
  const locales = {};
  for (const name of fs.readdirSync(directory).filter((entry) => entry.endsWith(".js")).sort()) {
    locales[name.slice(0, -3)] = require(path.join(directory, name));
  }
  return locales;
}

function main() {
  const args = process.argv.slice(2);
  const filters = args.filter((arg) => !arg.startsWith("--"));
  const dictionaryArg = args.find((arg) => arg.startsWith("--dictionary="));
  const extracted = extract(filters);
  if (args.includes("--list")) {
    for (const [source, where] of extracted.strings) {
      console.log(`${where}\t${JSON.stringify(source)}`);
    }
    for (const [plural, details] of extracted.plurals) {
      console.log(`${details.where}\t${JSON.stringify(details.singular)} / ${JSON.stringify(plural)}`);
    }
    extracted.problems.forEach((problem) => console.error(problem));
    return;
  }
  let problems = [];
  if (dictionaryArg) {
    const dictionary = JSON.parse(fs.readFileSync(path.resolve(dictionaryArg.slice("--dictionary=".length)), "utf8"));
    problems = check(dictionary, extracted, { complete: false });
  } else {
    const locales = loadLocales();
    for (const [name, dictionary] of Object.entries(locales)) {
      problems.push(...check(dictionary, extract(), { complete: true }).map((problem) => `[${name}] ${problem}`));
    }
  }
  if (problems.length) {
    console.error(problems.join("\n"));
    console.error(`\n${problems.length} localization problem${problems.length === 1 ? "" : "s"}.`);
    process.exitCode = 1;
    return;
  }
  console.log(`Localization check passed: ${extracted.strings.size} strings, ${extracted.plurals.size} plurals.`);
}

if (require.main === module) {
  main();
}

module.exports = { extract, check, loadLocales, collapse, placeholders };
