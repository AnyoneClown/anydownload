(function attachAnyDownloadI18n(root) {
  "use strict";

  // Interface text is written in English in the code and looked up by that
  // English text in a locale dictionary (extension/locales/<language>.js):
  //
  //   strings   exact text                       t("Download selected")
  //             text with named values           t("Kept {count} media.", { count })
  //   plurals   forms chosen by a number         tn(count, "{count} file", "{count} files")
  //   messages  text another module already      localize(error.message)
  //             rendered in English, matched
  //             exactly or as a {placeholder}
  //             pattern
  //
  // Without a dictionary for the browser's language everything stays English,
  // which is also what the Node tests see.
  const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9]*)\}/g;
  const TRANSLATED_ATTRIBUTES = Object.freeze(["title", "aria-label", "placeholder", "alt"]);
  const SKIPPED_ELEMENTS = new Set(["SCRIPT", "STYLE", "CODE", "TEXTAREA"]);
  const PLURAL_INDEX = Object.freeze({ one: 0, few: 1, many: 2, other: 3 });
  const MAX_LOCALIZE_LENGTH = 4000;
  const MAX_LOCALIZE_CACHE = 400;
  const MAX_LOCALIZE_DEPTH = 2;
  const HAS_LETTER = /[A-Za-z]/;

  function own(object, key) {
    return Boolean(object) && Object.prototype.hasOwnProperty.call(object, key);
  }

  function format(template, values) {
    const text = String(template);
    if (!values || typeof values !== "object") {
      return text;
    }
    // Only names that were supplied are replaced, so literal braces such as
    // the filename template tokens survive.
    return text.replace(PLACEHOLDER, (match, name) => (own(values, name) ? String(values[name]) : match));
  }

  function collapse(text) {
    return String(text).replace(/\s+/g, " ").trim();
  }

  function baseLanguage(language) {
    return String(language || "").toLowerCase().split(/[-_]/)[0];
  }

  function detectLanguage() {
    try {
      const i18n = root.browser && root.browser.i18n;
      if (i18n && typeof i18n.getUILanguage === "function") {
        return i18n.getUILanguage();
      }
    } catch (_error) {
      // Fall through to English.
    }
    return "en";
  }

  function escapePattern(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function create(options) {
    const settings = options || {};
    const locales = settings.locales || {};
    const requested = baseLanguage(settings.language);
    const locale = requested !== "en" && own(locales, requested) ? requested : "en";
    const dictionary = locale === "en" ? null : locales[locale];
    const strings = (dictionary && dictionary.strings) || {};
    const plurals = (dictionary && dictionary.plurals) || {};
    const messages = (dictionary && dictionary.messages) || {};
    let pluralRules = null;
    let patterns = null;
    const localized = new Map();

    function t(source, values) {
      const entry = own(strings, source) ? strings[source] : null;
      return format(typeof entry === "string" && entry ? entry : source, values);
    }

    function pluralForm(forms, number) {
      if (!pluralRules) {
        try {
          pluralRules = new Intl.PluralRules(locale);
        } catch (_error) {
          pluralRules = { select: () => "other" };
        }
      }
      const index = PLURAL_INDEX[pluralRules.select(number)];
      return forms[Math.min(index === undefined ? forms.length - 1 : index, forms.length - 1)];
    }

    function tn(count, singular, plural, values) {
      const number = Number(count);
      const merged = Object.assign({ count: String(count) }, values);
      const forms = own(plurals, plural) ? plurals[plural] : null;
      if (Array.isArray(forms) && forms.length && Number.isFinite(number)) {
        return format(pluralForm(forms, Math.abs(number)), merged);
      }
      return format(number === 1 ? singular : plural, merged);
    }

    function compiledPatterns() {
      if (patterns) {
        return patterns;
      }
      patterns = [];
      for (const source of Object.keys(messages)) {
        const names = [];
        let literalLength = 0;
        let expression = "";
        let cursor = 0;
        for (const match of source.matchAll(PLACEHOLDER)) {
          const literal = source.slice(cursor, match.index);
          literalLength += literal.length;
          expression += `${escapePattern(literal)}([\\s\\S]+?)`;
          names.push(match[1]);
          cursor = match.index + match[0].length;
        }
        if (!names.length) {
          continue;
        }
        const tail = source.slice(cursor);
        literalLength += tail.length;
        // A pattern needs real text around its values, or it would match anything.
        if (literalLength < 4) {
          continue;
        }
        patterns.push({
          expression: new RegExp(`^${expression}${escapePattern(tail)}$`),
          names,
          literalLength,
          translation: messages[source]
        });
      }
      // Try the most specific pattern first.
      patterns.sort((left, right) => right.literalLength - left.literalLength);
      return patterns;
    }

    function localizeCore(core, depth) {
      if (own(strings, core) && typeof strings[core] === "string") {
        return strings[core];
      }
      if (own(messages, core) && typeof messages[core] === "string") {
        return messages[core];
      }
      for (const pattern of compiledPatterns()) {
        const match = pattern.expression.exec(core);
        if (!match) {
          continue;
        }
        const values = {};
        pattern.names.forEach((name, index) => {
          const value = match[index + 1];
          values[name] = depth < MAX_LOCALIZE_DEPTH && HAS_LETTER.test(value)
            ? localizeText(value, depth + 1)
            : value;
        });
        return format(pattern.translation, values);
      }
      return null;
    }

    function localizeText(text, depth) {
      const leading = /^\s*/.exec(text)[0];
      const trailing = /\s*$/.exec(text.slice(leading.length))[0];
      const core = text.slice(leading.length, text.length - trailing.length);
      if (!core) {
        return text;
      }
      const translated = localizeCore(core, depth);
      return translated === null ? text : `${leading}${translated}${trailing}`;
    }

    // Translates text that another module produced in English: collector
    // warnings, validation errors, background replies. Unknown text is
    // returned unchanged, so it is safe on text that is already translated.
    function localize(text) {
      if (!dictionary || typeof text !== "string" || !text || text.length > MAX_LOCALIZE_LENGTH ||
        !HAS_LETTER.test(text)) {
        return text;
      }
      if (localized.has(text)) {
        return localized.get(text);
      }
      const result = localizeText(text, 0);
      if (localized.size >= MAX_LOCALIZE_CACHE) {
        localized.delete(localized.keys().next().value);
      }
      localized.set(text, result);
      return result;
    }

    function translateTextNode(node) {
      const value = node.nodeValue;
      if (!value || !HAS_LETTER.test(value)) {
        return;
      }
      const core = collapse(value);
      if (!own(strings, core) || typeof strings[core] !== "string" || !strings[core]) {
        return;
      }
      const leading = /^\s*/.exec(value)[0] ? " " : "";
      const trailing = /\s$/.test(value) ? " " : "";
      node.nodeValue = `${leading}${strings[core]}${trailing}`;
    }

    function skipped(element) {
      for (let current = element; current; current = current.parentElement) {
        if (SKIPPED_ELEMENTS.has(current.tagName) ||
          (typeof current.getAttribute === "function" && current.getAttribute("translate") === "no")) {
          return true;
        }
      }
      return false;
    }

    // Translates the static text of a page: text nodes and the title,
    // aria-label, placeholder and alt attributes. Add translate="no" to an
    // element to leave it and its descendants alone.
    function translateDocument(target) {
      const document = target || root.document;
      if (!dictionary || !document || typeof document.createTreeWalker !== "function") {
        return;
      }
      const scope = document.documentElement || document;
      if (document.documentElement && typeof document.documentElement.setAttribute === "function") {
        document.documentElement.setAttribute("lang", locale);
      }
      const walker = document.createTreeWalker(scope, 4 /* NodeFilter.SHOW_TEXT */);
      const textNodes = [];
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        textNodes.push(node);
      }
      for (const node of textNodes) {
        if (!skipped(node.parentElement)) {
          translateTextNode(node);
        }
      }
      const selector = TRANSLATED_ATTRIBUTES.map((name) => `[${name}]`).join(",");
      for (const element of scope.querySelectorAll(selector)) {
        if (skipped(element)) {
          continue;
        }
        for (const name of TRANSLATED_ATTRIBUTES) {
          const value = element.getAttribute(name);
          if (!value || !HAS_LETTER.test(value)) {
            continue;
          }
          const core = collapse(value);
          if (own(strings, core) && typeof strings[core] === "string" && strings[core]) {
            element.setAttribute(name, strings[core]);
          }
        }
      }
    }

    return Object.freeze({ locale, t, tn, localize, translateDocument, format });
  }

  const api = create({ language: detectLanguage(), locales: root.AnyDownloadLocales });
  const exported = Object.freeze(Object.assign({}, api, {
    create,
    collapse,
    TRANSLATED_ATTRIBUTES
  }));

  root.AnyDownloadI18n = exported;
  if (typeof module === "object" && module.exports) {
    module.exports = exported;
  }

  // Page scripts sit at the end of the body, after this file, so the static
  // text is translated before they run and before the first paint.
  if (root.document && api.locale !== "en") {
    api.translateDocument(root.document);
  }
})(typeof globalThis === "object" ? globalThis : this);
