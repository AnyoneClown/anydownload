"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const I18n = require("../extension/shared/i18n.js");
const Extract = require("../scripts/i18n-extract.cjs");

const root = path.resolve(__dirname, "..");

// English: no dictionary, text passes through and only supplied values are filled.
assert.equal(I18n.locale, "en");
assert.equal(I18n.t("Download selected"), "Download selected");
assert.equal(I18n.t("Kept {count} media from {host}.", { count: 12, host: "example.com" }), "Kept 12 media from example.com.");
assert.equal(I18n.t("Tokens: {filename}, {index}"), "Tokens: {filename}, {index}", "Literal braces survive without values");
assert.equal(I18n.t("Tokens: {filename}, {index}", { index: 7 }), "Tokens: {filename}, 7", "Only supplied names are replaced");
assert.equal(I18n.tn(1, "{count} file", "{count} files"), "1 file");
assert.equal(I18n.tn(0, "{count} file", "{count} files"), "0 files");
assert.equal(I18n.tn(2400, "{count} file", "{count} files", { count: "2,400" }), "2,400 files");
assert.equal(I18n.tn(3, "{count} page of {host}", "{count} pages of {host}", { host: "a.test" }), "3 pages of a.test");
assert.equal(I18n.localize("Stopped at the 10-page limit."), "Stopped at the 10-page limit.");
assert.equal(I18n.localize(undefined), undefined);

const locales = {
  uk: {
    strings: {
      "Download selected": "Завантажити вибране",
      "Kept {count} media from {host}.": "Збережено {count} медіа з {host}.",
      "Filter by name or URL": "Фільтр за назвою або URL",
      "Close filters": "Закрити фільтри",
      "Save to folder": "Зберегти до теки",
      "inside Firefox Downloads": "у теці завантажень Firefox",
      "Stories & highlights": "Сторіс та актуальне"
    },
    plurals: {
      "{count} files": ["{count} файл", "{count} файли", "{count} файлів"],
      "{count} pages of {host}": ["{count} сторінка {host}", "{count} сторінки {host}", "{count} сторінок {host}"]
    },
    messages: {
      "The source page could not be scanned.": "Не вдалося просканувати сторінку.",
      "Stopped at the {pages}-page limit.": "Зупинено на ліміті {pages} стор.",
      "{reason} Kept {count} media.": "{reason} Збережено {count} медіа.",
      "{a}{b}": "never used: a pattern needs literal text"
    }
  }
};

for (const language of ["uk", "uk-UA", "UK_ua"]) {
  assert.equal(I18n.create({ language, locales }).locale, "uk", `${language} selects the Ukrainian dictionary`);
}
for (const language of ["en", "en-US", "de", "", undefined, "toString", "__proto__"]) {
  assert.equal(I18n.create({ language, locales }).locale, "en", `${String(language)} falls back to English`);
}

const uk = I18n.create({ language: "uk-UA", locales });
assert.equal(uk.t("Download selected"), "Завантажити вибране");
assert.equal(uk.t("Kept {count} media from {host}.", { count: 5, host: "example.com" }), "Збережено 5 медіа з example.com.");
assert.equal(uk.t("Not in the dictionary {x}", { x: 1 }), "Not in the dictionary 1", "Missing text stays English");
assert.equal(uk.t("constructor"), "constructor", "Inherited object properties are not translations");
for (const [count, expected] of [[1, "1 файл"], [2, "2 файли"], [4, "4 файли"], [5, "5 файлів"], [11, "11 файлів"],
  [12, "12 файлів"], [21, "21 файл"], [22, "22 файли"], [25, "25 файлів"], [0, "0 файлів"], [101, "101 файл"]]) {
  assert.equal(uk.tn(count, "{count} file", "{count} files"), expected);
}
assert.equal(uk.tn(2400, "{count} file", "{count} files", { count: "2 400" }), "2 400 файлів");
assert.equal(uk.tn(3, "{count} page of {host}", "{count} pages of {host}", { host: "a.test" }), "3 сторінки a.test");
assert.equal(uk.tn(3, "{count} thing", "{count} things"), "3 things", "A missing plural stays English");

assert.equal(uk.localize("The source page could not be scanned."), "Не вдалося просканувати сторінку.");
assert.equal(uk.localize("Download selected"), "Завантажити вибране", "Exact interface text is found too");
assert.equal(uk.localize("Stopped at the 10-page limit."), "Зупинено на ліміті 10 стор.");
assert.equal(uk.localize("  Stopped at the 10-page limit.\n"), "  Зупинено на ліміті 10 стор.\n", "Surrounding whitespace is kept");
assert.equal(uk.localize("The source page could not be scanned. Kept 7 media."),
  "Не вдалося просканувати сторінку. Збережено 7 медіа.", "A captured value that is itself a message is translated");
assert.equal(uk.localize("Зупинено на ліміті 10 стор."), "Зупинено на ліміті 10 стор.", "Translated text is left alone");
assert.equal(uk.localize("Something Firefox said"), "Something Firefox said");
assert.equal(uk.localize("ab"), "ab", "A pattern without literal text is ignored");
assert.equal(uk.localize("x".repeat(5000)), "x".repeat(5000));
for (let index = 0; index < 1000; index += 1) {
  uk.localize(`Unknown message ${index}`);
}
assert.equal(uk.localize("Stopped at the 3-page limit."), "Зупинено на ліміті 3 стор.", "The bounded cache keeps working");

// A small DOM that is just enough for translateDocument.
function element(tagName, attributes, children) {
  const node = {
    tagName: tagName.toUpperCase(), attributes: { ...attributes }, childNodes: [], parentElement: null,
    getAttribute(name) { return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null; },
    setAttribute(name, value) { this.attributes[name] = String(value); }
  };
  for (const child of children || []) {
    const childNode = typeof child === "string" ? { nodeValue: child, parentElement: node } : child;
    childNode.parentElement = node;
    node.childNodes.push(childNode);
  }
  return node;
}
function descendants(node, found = []) {
  for (const child of node.childNodes || []) {
    found.push(child);
    descendants(child, found);
  }
  return found;
}
function fakeDocument(documentElement) {
  documentElement.querySelectorAll = () => descendants(documentElement)
    .filter((node) => node.tagName && I18n.TRANSLATED_ATTRIBUTES.some((name) => node.getAttribute(name) !== null));
  return {
    documentElement,
    createTreeWalker(scope, whatToShow) {
      assert.equal(whatToShow, 4);
      const nodes = descendants(scope).filter((node) => !node.tagName);
      let index = -1;
      return { nextNode() { index += 1; return nodes[index] || null; } };
    }
  };
}

const button = element("button", { title: "Close filters", "aria-label": "Close filters" }, ["\n      Download selected\n    "]);
const input = element("input", { placeholder: "Filter by name or URL", title: "×" }, []);
const label = element("label", {}, ["Save to folder", element("span", {}, [" inside Firefox Downloads"])]);
const untouched = element("p", { translate: "no", title: "Download selected" }, ["Download selected", element("b", {}, ["Download selected"])]);
const code = element("code", {}, ["Download selected"]);
const script = element("script", {}, ["Download selected"]);
const unknown = element("p", { title: "Unknown title" }, ["Unknown text", " 12 × 34 "]);
const entity = element("button", {}, ["Stories & highlights"]);
const html = element("html", { lang: "en" }, [button, input, label, untouched, code, script, unknown, entity]);
uk.translateDocument(fakeDocument(html));
assert.equal(html.attributes.lang, "uk");
assert.equal(button.childNodes[0].nodeValue, " Завантажити вибране ");
assert.equal(button.attributes.title, "Закрити фільтри");
assert.equal(button.attributes["aria-label"], "Закрити фільтри");
assert.equal(input.attributes.placeholder, "Фільтр за назвою або URL");
assert.equal(input.attributes.title, "×");
assert.equal(label.childNodes[0].nodeValue, "Зберегти до теки");
assert.equal(label.childNodes[1].childNodes[0].nodeValue, " у теці завантажень Firefox", "The space between two parts is kept");
assert.equal(untouched.childNodes[0].nodeValue, "Download selected", "translate=no is respected");
assert.equal(untouched.childNodes[1].childNodes[0].nodeValue, "Download selected", "translate=no covers descendants");
assert.equal(untouched.attributes.title, "Download selected");
assert.equal(code.childNodes[0].nodeValue, "Download selected");
assert.equal(script.childNodes[0].nodeValue, "Download selected");
assert.equal(unknown.childNodes[0].nodeValue, "Unknown text");
assert.equal(unknown.childNodes[1].nodeValue, " 12 × 34 ");
assert.equal(unknown.attributes.title, "Unknown title");
assert.equal(entity.childNodes[0].nodeValue, "Сторіс та актуальне");

const english = element("html", { lang: "en" }, [element("button", { title: "Close filters" }, ["Download selected"])]);
I18n.translateDocument(fakeDocument(english));
assert.equal(english.attributes.lang, "en", "English pages are not touched");
assert.equal(english.childNodes[0].childNodes[0].nodeValue, "Download selected");

// A page loads the dictionary, then i18n.js, which translates the static text
// before the page script runs.
{
  const pageButton = element("button", {}, ["Download selected"]);
  const pageDocument = fakeDocument(element("html", {}, [pageButton]));
  const context = vm.createContext({
    document: pageDocument, Intl,
    browser: { i18n: { getUILanguage: () => "uk" } },
    AnyDownloadLocales: locales
  });
  vm.runInContext(fs.readFileSync(path.join(root, "extension/shared/i18n.js"), "utf8"), context, { filename: "i18n.js" });
  assert.equal(context.AnyDownloadI18n.locale, "uk");
  assert.equal(pageButton.childNodes[0].nodeValue, "Завантажити вибране");
  assert.equal(context.AnyDownloadI18n.t("Download selected"), "Завантажити вибране");
}
{
  const context = vm.createContext({ Intl, browser: { i18n: { getUILanguage() { throw new Error("unavailable"); } } } });
  vm.runInContext(fs.readFileSync(path.join(root, "extension/shared/i18n.js"), "utf8"), context, { filename: "i18n.js" });
  assert.equal(context.AnyDownloadI18n.locale, "en", "A failing language lookup falls back to English");
}

// The extractor reads the same text the runtime translates.
assert.equal(Extract.collapse("  a \n  b "), I18n.collapse("  a \n  b "));
assert.deepEqual(Array.from(Extract.placeholders("{a} and {b2} but not {3} or { c }")), ["a", "b2"]);

// Error texts of the modules that keep them in English need an entry too.
{
  const found = { messages: new Map() };
  Extract.extractMessages([
    'fail("invalid", "The playlist is empty.");',
    'throw new Streams.StreamError("too-large", `The stream declares an ${label} larger than ${LIMITS.MAX[kind]} bytes.`);',
    'throw new Error(status === 401 ? "Sign in again." : status === "a (b" // it\'s a comment "not a text"',
    '  ? `HTTP ${status}` : detail || "The request failed.");',
    'return { ok: false, error: `Kept ${count} item${count === 1 ? "" : "s"} there.` };',
    'fail("invalid", describe(value, "not shown anywhere")); noteProblem("not an error text"); const text = `GraphQL error: ${"in a text"}`;',
    'throw new Error(value.replace(/["\'] of/g, " ") || "The value is wrong.");',
    'throw new TypeError("Items must be an array.");'
  ].join("\n"), "shared/sample.js", found);
  assert.deepEqual([...found.messages], [
    ["The playlist is empty.", "shared/sample.js:1"],
    ["The stream declares an 7 larger than 7 bytes.", "shared/sample.js:2"],
    ["Sign in again.", "shared/sample.js:3"],
    ["The request failed.", "shared/sample.js:3"],
    ["Kept 7 item there.", "shared/sample.js:5"],
    ["Kept 7 items there.", "shared/sample.js:5"],
    ["The value is wrong.", "shared/sample.js:7"]
  ], "Internal errors, nested calls, comments and other strings are left out");
  const covered = { strings: new Map(), plurals: new Map(), messages: found.messages, problems: [] };
  const messages = { "The stream declares an {label} larger than {size} bytes.": "Завеликий {label}: понад {size} Б." };
  assert.deepEqual(Extract.check({ messages }, covered, { complete: false }).filter((problem) => /stream|playlist/.test(problem)),
    ['shared/sample.js:1: no message translation for "The playlist is empty."']);
}

// Every dictionary must cover all interface text, and nothing else.
const dictionaries = Extract.loadLocales();
const extracted = Extract.extract();
assert.deepEqual(extracted.problems, [], "Every t() and tn() call uses plain string literals");
for (const [name, dictionary] of Object.entries(dictionaries)) {
  const problems = Extract.check(dictionary, extracted, { complete: true });
  assert.deepEqual(problems, [], `The ${name} dictionary matches the interface text`);
  const translated = I18n.create({ language: name, locales: dictionaries });
  for (const text of ["The review inbox is full.", "Firefox could not start this download.",
    "The manifest is not well-formed XML: a tag is not closed.", "The manifest declares an invalid segment duration.",
    "Part 12 of the stream could not be read as video (the server sent no data)."]) {
    assert.doesNotMatch(translated.localize(text).replace("Firefox", ""), /[a-z]{3}/, `No English is left of ${text}`);
  }
  const manifestMessages = path.join(root, "extension", "_locales", name, "messages.json");
  assert.ok(fs.existsSync(manifestMessages), `${name} has manifest messages in _locales`);
}

// Every page and the background load the dictionaries before i18n.js, and
// i18n.js before any script that uses it.
const manifest = JSON.parse(fs.readFileSync(path.join(root, "extension/manifest.json"), "utf8"));
const dictionaryScripts = Object.keys(dictionaries).map((name) => `locales/${name}.js`);
function assertLoadOrder(scripts, where) {
  const i18nIndex = scripts.indexOf("shared/i18n.js");
  assert.ok(i18nIndex >= 0, `${where} loads shared/i18n.js`);
  for (const dictionaryScript of dictionaryScripts) {
    const index = scripts.indexOf(dictionaryScript);
    assert.ok(index >= 0 && index < i18nIndex, `${where} loads ${dictionaryScript} before shared/i18n.js`);
  }
  assert.equal(i18nIndex, dictionaryScripts.length, `${where} loads shared/i18n.js before its other scripts`);
}
if (dictionaryScripts.length) {
  assertLoadOrder(manifest.background.scripts, "The background");
  const extensionDirectory = path.join(root, "extension");
  for (const directory of fs.readdirSync(extensionDirectory, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
    for (const page of fs.readdirSync(path.join(extensionDirectory, directory.name)).filter((name) => name.endsWith(".html"))) {
      const source = fs.readFileSync(path.join(extensionDirectory, directory.name, page), "utf8");
      const scripts = Array.from(source.matchAll(/<script src="([^"]+)"><\/script>/g),
        (match) => path.posix.normalize(path.posix.join(directory.name, match[1])));
      if (/<html lang="en">/.test(source) && scripts.length) {
        assertLoadOrder(scripts, `${directory.name}/${page}`);
      }
    }
  }
}

console.log(`Localization tests passed: ${extracted.strings.size} strings, ${extracted.plurals.size} plurals, ${Object.keys(dictionaries).length} dictionaries.`);
