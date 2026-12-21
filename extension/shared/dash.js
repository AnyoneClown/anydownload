(function attachAnyDownloadDash(root) {
  "use strict";

  // MPEG-DASH support for the streaming-video downloader: a small strict XML
  // reader, an MPD parser that turns one static, single-period, unencrypted
  // presentation into the shared plan tracks of streams.js, and a `sidx`
  // reader for representations stored as one indexed file (SegmentBase).
  //
  // parseMpd() returns
  //
  //   {
  //     type: "dash",
  //     durationSeconds,
  //     video: [{ id, bandwidth, width, height, frameRate, codecs, mimeType, language, track }],
  //     audio: [{ id, bandwidth, codecs, mimeType, language, channels, track }]
  //   }
  //
  // where `track` is either a ready plan track
  //
  //   { type, container, segments: [{ url, range, duration, init, key: null, discontinuity: false }] }
  //
  // or, for SegmentBase, a track whose segments are still in the file's index:
  //
  //   { type, container, indexed: { url, initRange, indexRange } }
  //
  // Either one has a `timeOffset` in seconds when its clock does not start at
  // zero, and a segment that may not exist is marked `optional`.
  //
  // The caller fetches `indexRange`, passes the bytes to resolveIndexedTrack()
  // and stores the returned track back on the entry before calling buildPlan().

  const Streams = root.AnyDownloadStreams || require("./streams.js");
  const { LIMITS, boundedText, byteRange, fail, resolveHttpUrl, validatePlan } = Streams;

  const DASH_LIMITS = Object.freeze({
    MAX_XML_DEPTH: 32,
    MAX_XML_ELEMENTS: 200000,
    // Segments kept across every representation of one manifest. The best
    // qualities are built first; representations that no longer fit are left out.
    MAX_TOTAL_SEGMENTS: 32 * LIMITS.MAX_SEGMENTS
  });

  const MAX_ENTITY_LENGTH = 12;
  const MAX_ID_LENGTH = 256;
  const TRICK_MODE_SCHEME = "http://dashif.org/guidelines/trickmode";
  // A track may end a little before the presentation does.
  const OPTIONAL_TAIL_SECONDS = 30;
  const SEGMENT_KINDS = ["SegmentTemplate", "SegmentList", "SegmentBase"];
  const PREDEFINED_ENTITIES = new Map([
    ["lt", "<"], ["gt", ">"], ["amp", "&"], ["quot", "\""], ["apos", "'"]
  ]);

  // ---------------------------------------------------------------------
  // XML
  // ---------------------------------------------------------------------

  function invalidXml(detail) {
    fail("invalid", `The manifest is not well-formed XML: ${detail}.`);
  }

  function isNameStart(code) {
    return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) ||
      code === 95 || code === 58 || code >= 128;
  }

  function isNameCode(code) {
    return isNameStart(code) || (code >= 48 && code <= 57) || code === 45 || code === 46;
  }

  function isSpace(code) {
    return code === 32 || code === 9 || code === 10 || code === 13;
  }

  function localName(qualified) {
    const colon = qualified.indexOf(":");
    if (colon === -1) {
      return qualified;
    }
    const local = qualified.slice(colon + 1);
    if (colon === 0 || !local || local.includes(":")) {
      invalidXml("a tag has an invalid name");
    }
    return local;
  }

  function entityText(name) {
    const predefined = PREDEFINED_ENTITIES.get(name);
    if (predefined !== undefined) {
      return predefined;
    }
    let code = NaN;
    if (/^#[0-9]{1,8}$/.test(name)) {
      code = parseInt(name.slice(1), 10);
    } else if (/^#x[0-9a-fA-F]{1,6}$/.test(name)) {
      code = parseInt(name.slice(2), 16);
    }
    const allowed = code === 9 || code === 10 || code === 13 ||
      (code >= 32 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd) ||
      (code >= 0x10000 && code <= 0x10ffff);
    if (!allowed) {
      invalidXml("it contains an unknown entity or character reference");
    }
    return String.fromCodePoint(code);
  }

  // Each reference is closed within a few characters or rejected, so a value
  // made of ampersands cannot trigger repeated long scans.
  function decodeEntities(value) {
    let index = value.indexOf("&");
    if (index === -1) {
      return value;
    }
    const parts = [];
    let last = 0;
    while (index !== -1) {
      const end = value.indexOf(";", index + 1);
      if (end === -1 || end === index + 1 || end - index - 1 > MAX_ENTITY_LENGTH) {
        invalidXml("it contains a malformed entity reference");
      }
      parts.push(value.slice(last, index), entityText(value.slice(index + 1, end)));
      last = end + 1;
      index = value.indexOf("&", last);
    }
    parts.push(value.slice(last));
    return parts.join("");
  }

  // Strict, non-validating, linear-time XML reader. Returns the root element as
  // { name, attributes, children, text }: `name` is the local name without its
  // namespace prefix, `attributes` is a prototype-free object keyed by the
  // attribute name as written, `text` is the element's own character data.
  function parseXml(text) {
    if (typeof text !== "string") {
      fail("invalid", "The manifest is not text.");
    }
    if (text.length > LIMITS.MAX_MANIFEST_BYTES) {
      fail("invalid", "The manifest is larger than the 4 MiB limit.");
    }
    if (text.includes("<!DOCTYPE") || text.includes("<!ENTITY")) {
      fail("invalid", "Manifests with a document type or entity declarations are not supported.");
    }

    const length = text.length;
    const stack = [];
    const names = [];
    let rootElement = null;
    let current = null;
    let count = 0;
    let position = text.charCodeAt(0) === 0xfeff ? 1 : 0;

    while (position < length) {
      const open = text.indexOf("<", position);
      const textEnd = open === -1 ? length : open;
      if (textEnd > position) {
        const chunk = text.slice(position, textEnd);
        if (current) {
          current.text += decodeEntities(chunk);
        } else if (/[^\t\n\r ]/.test(chunk)) {
          invalidXml("it has text outside the root element");
        }
      }
      if (open === -1) {
        break;
      }

      const marker = text.charCodeAt(open + 1);
      if (marker === 33) {
        if (text.startsWith("<!--", open)) {
          const close = text.indexOf("-->", open + 4);
          if (close === -1) {
            invalidXml("a comment is not closed");
          }
          position = close + 3;
        } else if (text.startsWith("<![CDATA[", open)) {
          const close = text.indexOf("]]>", open + 9);
          if (close === -1 || !current) {
            invalidXml("a CDATA section is misplaced or not closed");
          }
          current.text += text.slice(open + 9, close);
          position = close + 3;
        } else {
          invalidXml("it contains an unsupported declaration");
        }
        continue;
      }

      if (marker === 63) {
        const close = text.indexOf("?>", open + 2);
        if (close === -1) {
          invalidXml("a processing instruction is not closed");
        }
        position = close + 2;
        continue;
      }

      if (marker === 47) {
        const close = text.indexOf(">", open + 2);
        if (close === -1 || !current) {
          invalidXml("a closing tag is misplaced or not closed");
        }
        let nameEnd = close;
        while (nameEnd > open + 2 && isSpace(text.charCodeAt(nameEnd - 1))) {
          nameEnd -= 1;
        }
        const expected = names[names.length - 1];
        if (nameEnd - open - 2 !== expected.length || !text.startsWith(expected, open + 2)) {
          invalidXml("a closing tag does not match its opening tag");
        }
        stack.pop();
        names.pop();
        current = stack.length ? stack[stack.length - 1] : null;
        position = close + 1;
        continue;
      }

      let cursor = open + 1;
      if (!isNameStart(text.charCodeAt(cursor))) {
        invalidXml("a tag has an invalid name");
      }
      while (cursor < length && isNameCode(text.charCodeAt(cursor))) {
        cursor += 1;
      }
      const qualifiedName = text.slice(open + 1, cursor);
      const element = {
        name: localName(qualifiedName),
        attributes: Object.create(null),
        children: [],
        text: ""
      };
      count += 1;
      if (count > DASH_LIMITS.MAX_XML_ELEMENTS) {
        invalidXml(`it has more than ${DASH_LIMITS.MAX_XML_ELEMENTS} elements`);
      }
      if (!current && rootElement) {
        invalidXml("it has more than one root element");
      }
      if (stack.length >= DASH_LIMITS.MAX_XML_DEPTH) {
        invalidXml(`it is nested deeper than ${DASH_LIMITS.MAX_XML_DEPTH} levels`);
      }

      let selfClosing = false;
      for (;;) {
        const before = cursor;
        while (cursor < length && isSpace(text.charCodeAt(cursor))) {
          cursor += 1;
        }
        if (cursor >= length) {
          invalidXml("a tag is not closed");
        }
        const code = text.charCodeAt(cursor);
        if (code === 62) {
          cursor += 1;
          break;
        }
        if (code === 47) {
          if (text.charCodeAt(cursor + 1) !== 62) {
            invalidXml("a tag is not closed");
          }
          selfClosing = true;
          cursor += 2;
          break;
        }
        if (cursor === before || !isNameStart(code)) {
          invalidXml("a tag has a malformed attribute");
        }
        const nameStart = cursor;
        while (cursor < length && isNameCode(text.charCodeAt(cursor))) {
          cursor += 1;
        }
        const attributeName = text.slice(nameStart, cursor);
        while (cursor < length && isSpace(text.charCodeAt(cursor))) {
          cursor += 1;
        }
        if (text.charCodeAt(cursor) !== 61) {
          invalidXml("an attribute has no value");
        }
        cursor += 1;
        while (cursor < length && isSpace(text.charCodeAt(cursor))) {
          cursor += 1;
        }
        const quote = text.charCodeAt(cursor);
        if (quote !== 34 && quote !== 39) {
          invalidXml("an attribute value is not quoted");
        }
        const close = text.indexOf(quote === 34 ? "\"" : "'", cursor + 1);
        if (close === -1) {
          invalidXml("an attribute value is not closed");
        }
        const raw = text.slice(cursor + 1, close);
        if (raw.includes("<")) {
          invalidXml("an attribute value contains a tag");
        }
        if (attributeName in element.attributes) {
          invalidXml("an attribute is repeated");
        }
        element.attributes[attributeName] = decodeEntities(raw.replace(/[\t\n\r]/g, " "));
        cursor = close + 1;
      }

      if (current) {
        current.children.push(element);
      } else {
        rootElement = element;
      }
      if (!selfClosing) {
        stack.push(element);
        names.push(qualifiedName);
        current = element;
      }
      position = cursor;
    }

    if (stack.length) {
      invalidXml("a tag is not closed");
    }
    if (!rootElement) {
      invalidXml("it has no root element");
    }
    return rootElement;
  }

  // ---------------------------------------------------------------------
  // Attribute readers
  // ---------------------------------------------------------------------

  function attribute(element, name) {
    const value = element.attributes[name];
    return typeof value === "string" ? value.trim() : undefined;
  }

  function firstChild(element, name) {
    for (const child of element.children) {
      if (child.name === name) {
        return child;
      }
    }
    return null;
  }

  function childrenNamed(element, name) {
    return element.children.filter((child) => child.name === name);
  }

  function containsElement(start, name) {
    const pending = [start];
    while (pending.length) {
      const element = pending.pop();
      if (element.name === name) {
        return true;
      }
      for (const child of element.children) {
        pending.push(child);
      }
    }
    return false;
  }

  /** @returns {never} */
  function invalidValue(label) {
    throw new Streams.StreamError("invalid", `The manifest declares an invalid ${label}.`);
  }

  function unsignedInteger(value, label, fallback) {
    if (value === undefined) {
      return fallback;
    }
    if (!/^\d{1,15}$/.test(value)) {
      invalidValue(label);
    }
    return Number(value);
  }

  function positiveInteger(value, label, fallback) {
    const number = unsignedInteger(value, label, fallback);
    if (!(number > 0)) {
      invalidValue(label);
    }
    return number;
  }

  function positiveDecimal(value, label) {
    if (typeof value !== "string" || !/^\d{1,15}(?:\.\d{1,9})?$/.test(value)) {
      invalidValue(label);
    }
    const number = Number(value);
    if (!(number > 0)) {
      invalidValue(label);
    }
    return number;
  }

  // 64-bit media times do not fit a double, so they stay BigInt.
  function unsignedBig(value, label) {
    if (value === undefined) {
      return BigInt(0);
    }
    if (!/^\d{1,20}$/.test(value)) {
      invalidValue(label);
    }
    return BigInt(value);
  }

  // Purely descriptive numbers never fail a manifest; they fall back to zero.
  function descriptiveInteger(value, maximum) {
    if (typeof value !== "string" || !/^\d{1,9}$/.test(value.trim())) {
      return 0;
    }
    const number = Number(value.trim());
    return number <= maximum ? number : 0;
  }

  function frameRateOf(value) {
    const match = /^(\d{1,9})(?:\/(\d{1,9}))?$/.exec(typeof value === "string" ? value.trim() : "");
    if (!match) {
      return 0;
    }
    const rate = Number(match[1]) / (match[2] === undefined ? 1 : Number(match[2]));
    return Number.isFinite(rate) && rate > 0 && rate <= 1000 ? Math.round(rate * 1000) / 1000 : 0;
  }

  const ISO_DURATION = /^P(?:(\d{1,9})Y)?(?:(\d{1,9})M)?(?:(\d{1,9})D)?(?:T(?:(\d{1,9})H)?(?:(\d{1,9})M)?(?:(\d{1,9}(?:\.\d{1,12})?)S)?)?$/;

  // xs:duration to seconds. A year counts as 365 days and a month as 30.
  function parseIsoDuration(value) {
    const text = typeof value === "string" ? value.trim() : "";
    const match = text.length <= 64 ? ISO_DURATION.exec(text) : null;
    if (!match || text.endsWith("T") || match.slice(1).every((part) => part === undefined)) {
      invalidValue("duration");
    }
    const [years, months, days, hours, minutes, seconds] = match.slice(1)
      .map((part) => (part === undefined ? 0 : Number(part)));
    const total = ((years * 365 + months * 30 + days) * 24 + hours) * 3600 + minutes * 60 + seconds;
    if (!Number.isFinite(total)) {
      invalidValue("duration");
    }
    return total;
  }

  function optionalDuration(value) {
    return value === undefined ? null : parseIsoDuration(value);
  }

  function tooLong() {
    fail("too-large", "The stream is longer than the 4 hour limit.");
  }

  function tooManySegments() {
    fail("too-large", `The stream has more than ${LIMITS.MAX_SEGMENTS} segments.`);
  }

  // Initialization and index sections are small; they get their own limit
  // instead of the 64 MiB one that byteRange() applies to media segments.
  function smallRange(start, end, label) {
    if (
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 0 || end < start
    ) {
      invalidValue(label);
    }
    if (end - start + 1 > LIMITS.MAX_INDEX_BYTES) {
      fail("too-large", `The stream declares an ${label} larger than the 4 MiB limit.`);
    }
    return Object.freeze({ start, end });
  }

  function rangeBounds(value, label) {
    const match = /^(\d{1,16})-(\d{1,16})$/.exec(value);
    if (!match) {
      invalidValue(label);
    }
    return [Number(match[1]), Number(match[2])];
  }

  function smallRangeOf(value, label) {
    const [start, end] = rangeBounds(value, label);
    return smallRange(start, end, label);
  }

  function mediaRangeOf(value) {
    const [start, end] = rangeBounds(value, "media byte range");
    return byteRange(start, end);
  }

  // ---------------------------------------------------------------------
  // URL templates
  // ---------------------------------------------------------------------

  function compileTemplate(template, label) {
    if (typeof template !== "string" || !template || template.length > LIMITS.MAX_URL_LENGTH) {
      invalidValue(label);
    }
    const parts = template.split("$");
    if (parts.length % 2 === 0) {
      invalidValue(label);
    }
    const tokens = [];
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index];
      if (index % 2 === 0) {
        if (part) {
          tokens.push({ literal: part });
        }
        continue;
      }
      if (part === "") {
        tokens.push({ literal: "$" });
        continue;
      }
      if (part === "RepresentationID") {
        tokens.push({ name: part, width: 0 });
        continue;
      }
      const match = /^(Number|Time|Bandwidth)(?:%(?:0(\d{1,2}))?d)?$/.exec(part);
      if (!match) {
        if (/^SubNumber(?:%|$)/.test(part)) {
          fail("unsupported", "DASH manifests with sub-segment numbering are not supported yet.");
        }
        invalidValue(label);
      }
      tokens.push({ name: match[1], width: match[2] === undefined ? 0 : Number(match[2]) });
    }
    return tokens;
  }

  function expandTemplate(tokens, values) {
    let result = "";
    for (const token of tokens) {
      if (token.literal !== undefined) {
        result += token.literal;
        continue;
      }
      const value = values[token.name];
      if (value === undefined || value === null) {
        fail("invalid", `The manifest uses $${token.name}$ where it has no value.`);
      }
      const text = String(value);
      result += token.width ? text.padStart(token.width, "0") : text;
    }
    return result;
  }

  // ---------------------------------------------------------------------
  // Segment addressing
  // ---------------------------------------------------------------------

  function baseUrlOf(element, parent) {
    for (const child of element.children) {
      if (child.name === "BaseURL") {
        const text = child.text.trim();
        return text ? { url: resolveHttpUrl(text, parent.url), explicit: true } : parent;
      }
    }
    return parent;
  }

  // Segment information is inherited Period -> AdaptationSet -> Representation.
  // The innermost level that carries any decides the addressing mode; its
  // attributes override the outer ones and child elements replace them.
  function segmentInfo(levels) {
    let kind = "";
    for (let index = levels.length - 1; index >= 0 && !kind; index -= 1) {
      kind = SEGMENT_KINDS.find((name) => firstChild(levels[index], name)) || "";
    }
    if (!kind) {
      return null;
    }
    const info = {
      kind,
      attributes: Object.create(null),
      timeline: null,
      initialization: null,
      representationIndex: null,
      urls: null
    };
    for (const level of levels) {
      const element = firstChild(level, kind);
      if (!element) {
        continue;
      }
      if (hasRemoteReference(element)) {
        fail("unsupported", "DASH manifests with remote elements are not supported yet.");
      }
      for (const name of Object.keys(element.attributes)) {
        info.attributes[name] = element.attributes[name].trim();
      }
      info.timeline = firstChild(element, "SegmentTimeline") || info.timeline;
      info.initialization = firstChild(element, "Initialization") || info.initialization;
      info.representationIndex = firstChild(element, "RepresentationIndex") || info.representationIndex;
      const urls = childrenNamed(element, "SegmentURL");
      if (urls.length) {
        info.urls = urls;
      }
    }
    return info;
  }

  function hasRemoteReference(element) {
    return Object.keys(element.attributes).some((name) => name === "href" || name.endsWith(":href"));
  }

  function initializationLocator(element, base) {
    const source = attribute(element, "sourceURL");
    const range = attribute(element, "range");
    if (source === undefined && range === undefined) {
      return null;
    }
    if (source === undefined && !base.explicit) {
      fail("invalid", "The manifest declares an initialization range without a media URL.");
    }
    return {
      url: source === undefined ? base.url : resolveHttpUrl(source, base.url),
      range: range === undefined ? null : smallRangeOf(range, "initialization range")
    };
  }

  function ticksOf(seconds, timescale) {
    const ticks = seconds * timescale;
    const rounded = Math.round(ticks);
    return Math.abs(ticks - rounded) <= Math.max(1e-6, Math.abs(ticks) * 1e-12) ? rounded : ticks;
  }

  // Expands a SegmentTimeline into { time: BigInt, duration: ticks } entries.
  // Repeat counts are checked against the segment limit before anything is
  // allocated.
  function timelineEntries(timeline, periodEnd) {
    const items = childrenNamed(timeline, "S");
    const entries = [];
    let time = BigInt(0);
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      const duration = positiveInteger(attribute(item, "d"), "segment duration", 0);
      const start = attribute(item, "t");
      if (start !== undefined) {
        time = unsignedBig(start, "segment time");
      }
      const repeatText = attribute(item, "r");
      if (repeatText !== undefined && !/^(?:-1|\d{1,15})$/.test(repeatText)) {
        invalidValue("segment repeat count");
      }
      const repeat = repeatText === undefined ? 0 : Number(repeatText);
      const step = BigInt(duration);
      const remaining = LIMITS.MAX_SEGMENTS - entries.length;
      let count = repeat + 1;
      let lastDuration = duration;
      if (repeat === -1) {
        const following = items[index + 1];
        const followingStart = following ? attribute(following, "t") : undefined;
        const end = followingStart === undefined ? periodEnd : unsignedBig(followingStart, "segment time");
        if (end === null) {
          fail("invalid", "The manifest repeats a segment until the end of a stream with no duration.");
        }
        const span = end - time;
        if (span <= BigInt(0)) {
          continue;
        }
        const wanted = (span + step - BigInt(1)) / step;
        if (wanted > BigInt(remaining)) {
          tooManySegments();
        }
        count = Number(wanted);
        lastDuration = Number(span - step * BigInt(count - 1));
      } else if (count > remaining) {
        tooManySegments();
      }
      for (let repeatIndex = 0; repeatIndex < count; repeatIndex += 1) {
        entries.push({ time, duration: repeatIndex === count - 1 ? lastDuration : duration });
        time += step;
      }
    }
    if (!entries.length) {
      fail("invalid", "The manifest declares an empty segment timeline.");
    }
    return entries;
  }

  function segmentOf(url, range, duration, init) {
    return { url, range, duration, init, key: null, discontinuity: false };
  }

  // Durations of `count` equally long segments; the last one is shortened to
  // the end of the period when that is known.
  function uniformDurations(count, seconds, periodDuration) {
    const durations = new Array(count).fill(seconds);
    const rest = periodDuration - (count - 1) * seconds;
    if (periodDuration > 0 && rest > 0 && rest < seconds) {
      durations[count - 1] = rest;
    }
    return durations;
  }

  function templateSegments(info, base, representation, periodDuration) {
    const attributes = info.attributes;
    const timescale = positiveInteger(attributes.timescale, "timescale", 1);
    const startNumber = unsignedInteger(attributes.startNumber, "start number", 1);
    const endNumber = unsignedInteger(attributes.endNumber, "end number", null);
    const offset = unsignedBig(attributes.presentationTimeOffset, "presentation time offset");
    if (attributes.media === undefined) {
      fail("invalid", "The manifest declares a segment template without a media address.");
    }
    if (endNumber !== null && endNumber < startNumber) {
      invalidValue("end number");
    }
    const media = compileTemplate(attributes.media, "media template");
    const values = {
      RepresentationID: representation.rawId,
      Bandwidth: representation.bandwidth,
      Number: null,
      Time: null
    };

    let init = null;
    if (attributes.initialization !== undefined) {
      const address = expandTemplate(
        compileTemplate(attributes.initialization, "initialization template"),
        values
      );
      init = { url: resolveHttpUrl(address, base.url), range: null };
    } else if (info.initialization) {
      init = initializationLocator(info.initialization, base);
    }

    const allowed = endNumber === null ? LIMITS.MAX_SEGMENTS : endNumber - startNumber + 1;
    let times;
    let durations;
    if (info.timeline) {
      const periodEnd = periodDuration > 0
        ? offset + BigInt(Math.ceil(ticksOf(periodDuration, timescale)))
        : null;
      const entries = timelineEntries(info.timeline, periodEnd).slice(0, allowed);
      times = entries.map((entry) => entry.time);
      durations = entries.map((entry) => entry.duration / timescale);
    } else if (attributes.duration !== undefined) {
      const duration = positiveDecimal(attributes.duration, "segment duration");
      let count = allowed;
      if (endNumber === null) {
        if (!(periodDuration > 0)) {
          fail("invalid", "The manifest does not say how long the stream is.");
        }
        count = Math.max(1, Math.ceil(ticksOf(periodDuration, timescale) / duration));
      }
      if (!(count <= LIMITS.MAX_SEGMENTS)) {
        tooManySegments();
      }
      times = [];
      for (let index = 0; index < count; index += 1) {
        times.push(BigInt(Math.round(index * duration)));
      }
      durations = uniformDurations(count, duration / timescale, periodDuration);
    } else {
      // Neither a timeline nor a duration: the template addresses one segment.
      times = [BigInt(0)];
      durations = [periodDuration];
    }
    if (times.length > LIMITS.MAX_SEGMENTS) {
      tooManySegments();
    }

    const segments = times.map((time, index) => {
      values.Number = startNumber + index;
      values.Time = time;
      return segmentOf(
        resolveHttpUrl(expandTemplate(media, values), base.url),
        null,
        durations[index],
        init
      );
    });
    if (!info.timeline && endNumber === null) {
      // Their number was worked out from the length of the presentation, and
      // this track may be shorter: the last ones may not exist.
      let left = 0;
      for (let index = segments.length - 1; index > 0 && left < OPTIONAL_TAIL_SECONDS; index -= 1) {
        left += durations[index];
        segments[index] = { ...segments[index], optional: true };
      }
    }
    return segments;
  }

  function listSegments(info, base, periodDuration) {
    const urls = info.urls;
    if (!urls) {
      fail("invalid", "The manifest declares a segment list without segments.");
    }
    if (urls.length > LIMITS.MAX_SEGMENTS) {
      tooManySegments();
    }
    const attributes = info.attributes;
    const timescale = positiveInteger(attributes.timescale, "timescale", 1);
    const init = info.initialization ? initializationLocator(info.initialization, base) : null;

    let durations;
    if (info.timeline) {
      const entries = timelineEntries(info.timeline, null);
      durations = urls.map((_url, index) => (entries[index] ? entries[index].duration / timescale : 0));
    } else if (attributes.duration !== undefined) {
      const duration = positiveDecimal(attributes.duration, "segment duration");
      durations = uniformDurations(urls.length, duration / timescale, periodDuration);
    } else {
      durations = new Array(urls.length).fill(periodDuration / urls.length);
    }

    return urls.map((element, index) => {
      const media = attribute(element, "media");
      const range = attribute(element, "mediaRange");
      if (media === undefined && !base.explicit) {
        fail("invalid", "The manifest lists a segment without a media address.");
      }
      return segmentOf(
        media === undefined ? base.url : resolveHttpUrl(media, base.url),
        range === undefined ? null : mediaRangeOf(range),
        durations[index],
        init
      );
    });
  }

  function indexedLocator(info, base) {
    if (!base.explicit) {
      fail("invalid", "The manifest declares an indexed file without a media address.");
    }
    let indexRange = info.attributes.indexRange;
    if (
      indexRange === undefined && info.representationIndex &&
      attribute(info.representationIndex, "sourceURL") === undefined
    ) {
      indexRange = attribute(info.representationIndex, "range");
    }
    if (indexRange === undefined) {
      fail("unsupported", "DASH files without a segment index range are not supported yet.");
    }
    let initRange = null;
    if (info.initialization) {
      if (attribute(info.initialization, "sourceURL") !== undefined) {
        fail("unsupported", "Indexed DASH files with a separate initialization file are not supported yet.");
      }
      const range = attribute(info.initialization, "range");
      initRange = range === undefined ? null : smallRangeOf(range, "initialization range");
    }
    return {
      url: base.url,
      initRange,
      indexRange: smallRangeOf(indexRange, "index range")
    };
  }

  function buildTrack(candidate, context) {
    const base = baseUrlOf(candidate.representation, context.setBase(candidate.set));
    const info = segmentInfo([context.period, candidate.set, candidate.representation]);
    if (!info) {
      fail("unsupported", "DASH representations without segment information are not supported yet.");
    }
    const track = { type: candidate.kind, container: candidate.container };
    if (info.kind === "SegmentBase") {
      track.indexed = indexedLocator(info, base);
    } else {
      track.segments = info.kind === "SegmentTemplate"
        ? templateSegments(info, base, candidate, context.periodDuration)
        : listSegments(info, base, context.periodDuration);
      if (trackSeconds(track.segments) > LIMITS.MAX_DURATION_SECONDS) {
        tooLong();
      }
    }
    // Media times of the track start here, not at zero.
    const offset = Number(unsignedBig(info.attributes.presentationTimeOffset, "presentation time offset")) /
      positiveInteger(info.attributes.timescale, "timescale", 1);
    if (offset > 0) {
      track.timeOffset = offset;
    }
    return track;
  }

  function trackSeconds(segments) {
    let total = 0;
    for (const segment of segments) {
      if (!(segment.duration >= 0) || !Number.isFinite(segment.duration)) {
        invalidValue("segment duration");
      }
      total += segment.duration;
    }
    return total;
  }

  // ---------------------------------------------------------------------
  // Representation metadata
  // ---------------------------------------------------------------------

  const VIDEO_CODEC = /^(?:avc[1-4]|hev1|hvc1|dvh1|dvhe|dva1|dvav|vp0?[89]|av01|vvc1|vvi1|mp4v|theora|s263)/;
  const AUDIO_CODEC = /^(?:mp4a|opus|vorbis|ac-[34]|ec-3|flac|alac|dts[cehlx+-]|mha[12]|mhm[12]|samr|sawb|mp3|\.mp3)/;

  function codecKind(codecs) {
    let audio = false;
    for (const codec of codecs.split(",")) {
      const name = codec.trim().toLowerCase();
      if (VIDEO_CODEC.test(name)) {
        return "video";
      }
      audio = audio || AUDIO_CODEC.test(name);
    }
    return audio ? "audio" : "";
  }

  // "video", "audio", or "" for anything that is not downloaded (subtitles,
  // thumbnails, fonts, event streams).
  function mediaKind(contentType, mimeType, codecs, hints) {
    if (contentType === "video" || contentType === "audio") {
      return contentType;
    }
    if (contentType) {
      return "";
    }
    const fromCodecs = codecKind(codecs);
    if (mimeType.startsWith("video/")) {
      return fromCodecs === "audio" ? "audio" : "video";
    }
    if (mimeType.startsWith("audio/")) {
      return "audio";
    }
    if (mimeType && !mimeType.startsWith("application/")) {
      return "";
    }
    if (fromCodecs || mimeType) {
      return fromCodecs;
    }
    if (hints.video) {
      return "video";
    }
    return hints.audio ? "audio" : "";
  }

  function containerOf(mimeType) {
    if (mimeType.includes("webm")) {
      return "webm";
    }
    return mimeType.includes("mp2t") ? "ts" : "fmp4";
  }

  function isTrickMode(element) {
    return element.children.some((child) =>
      (child.name === "EssentialProperty" || child.name === "SupplementalProperty") &&
      attribute(child, "schemeIdUri") === TRICK_MODE_SCHEME);
  }

  function channelsOf(element) {
    const configuration = firstChild(element, "AudioChannelConfiguration");
    if (!configuration) {
      return null;
    }
    const scheme = attribute(configuration, "schemeIdUri") || "";
    return /dolby/i.test(scheme) ? 0 : descriptiveInteger(attribute(configuration, "value"), 64);
  }

  // The soundtrack itself comes before a dub, and a dub before a commentary
  // or a description for blind viewers.
  function roleRank(set) {
    return childrenNamed(set, "Role").reduce((rank, role) => {
      const value = (attribute(role, "value") || "").toLowerCase();
      return Math.max(rank, value === "main" || !value ? 0 : value === "dub" || value === "alternate" ? 1 : 2);
    }, 0);
  }

  function inherited(representation, set, name) {
    const own = attribute(representation, name);
    return own === undefined ? attribute(set, name) : own;
  }

  // `used` maps every taken id to the last numeric suffix tried for it, so a
  // manifest that repeats one id thousands of times is still handled linearly.
  function uniqueId(rawId, fallback, used) {
    const baseId = boundedText(rawId, 128) || fallback;
    let id = baseId;
    let suffix = used.get(baseId) || 1;
    while (used.has(id)) {
      suffix += 1;
      id = `${baseId}#${suffix}`;
    }
    used.set(baseId, suffix);
    used.set(id, used.get(id) || 1);
    return id;
  }

  function collectCandidates(period) {
    const candidates = { video: [], audio: [] };
    const used = { video: new Map(), audio: new Map() };
    const languages = new Map();
    let order = 0;
    for (const set of childrenNamed(period, "AdaptationSet")) {
      if (isTrickMode(set)) {
        continue;
      }
      if (hasRemoteReference(set)) {
        fail("unsupported", "DASH manifests with remote elements are not supported yet.");
      }
      const components = childrenNamed(set, "ContentComponent")
        .map((component) => (attribute(component, "contentType") || "").toLowerCase());
      const contentType = (attribute(set, "contentType") || "").toLowerCase() ||
        (components.includes("video") ? "video" : components[0] || "");
      const setChannels = channelsOf(set);
      const role = roleRank(set);
      // Higher is preferred; 1 when the set does not say.
      const priority = descriptiveInteger(attribute(set, "selectionPriority"), 999999999) || 1;

      for (const representation of set.children) {
        if (representation.name !== "Representation" || isTrickMode(representation)) {
          continue;
        }
        const mimeType = boundedText(inherited(representation, set, "mimeType"), 96).toLowerCase();
        const codecs = boundedText(inherited(representation, set, "codecs"), 128);
        const width = descriptiveInteger(inherited(representation, set, "width"), 65535);
        const height = descriptiveInteger(inherited(representation, set, "height"), 65535);
        const ownChannels = channelsOf(representation);
        const channels = ownChannels === null ? setChannels : ownChannels;
        const kind = mediaKind(contentType, mimeType, codecs, {
          video: width > 0 || height > 0,
          audio: channels !== null || inherited(representation, set, "audioSamplingRate") !== undefined
        });
        if (!kind) {
          continue;
        }
        const rawId = attribute(representation, "id");
        if (rawId !== undefined && rawId.length > MAX_ID_LENGTH) {
          invalidValue("representation id");
        }
        const bandwidth = unsignedInteger(attribute(representation, "bandwidth"), "bandwidth", 0);
        const language = boundedText(inherited(representation, set, "lang"), 35);
        if (kind === "audio" && !languages.has(language)) {
          languages.set(language, languages.size);
        }
        const id = uniqueId(rawId, `${kind}-${candidates[kind].length + 1}`, used[kind]);
        const entry = kind === "video"
          ? {
            id,
            bandwidth,
            width,
            height,
            frameRate: frameRateOf(inherited(representation, set, "frameRate")),
            codecs,
            mimeType,
            language,
            track: null
          }
          : { id, bandwidth, codecs, mimeType, language, channels: channels || 0, track: null };
        candidates[kind].push({
          kind,
          container: containerOf(mimeType),
          rawId,
          bandwidth,
          set,
          representation,
          role,
          priority,
          languageOrder: languages.get(language) || 0,
          order,
          entry
        });
        order += 1;
      }
    }
    return candidates;
  }

  function byVideoQuality(left, right) {
    return (right.entry.height - left.entry.height) ||
      (right.entry.bandwidth - left.entry.bandwidth) ||
      (left.order - right.order);
  }

  // The soundtrack a player would pick (of several languages the one the
  // manifest names first), in its best quality.
  function byAudioChoice(left, right) {
    return (left.role - right.role) || (right.priority - left.priority) || (left.languageOrder - right.languageOrder) ||
      (right.entry.bandwidth - left.entry.bandwidth) || (left.order - right.order);
  }

  // ---------------------------------------------------------------------
  // MPD
  // ---------------------------------------------------------------------

  function parseMpd(text, manifestUrl) {
    const documentUrl = resolveHttpUrl(manifestUrl);
    const mpd = parseXml(text);
    if (mpd.name !== "MPD") {
      fail("invalid", "The manifest is not an MPEG-DASH presentation.");
    }
    if (attribute(mpd, "type") === "dynamic") {
      fail("live", "Live DASH streams cannot be downloaded.");
    }
    if (containsElement(mpd, "ContentProtection")) {
      fail("drm", "This stream is protected by DRM and cannot be downloaded.");
    }
    const periods = childrenNamed(mpd, "Period");
    if (!periods.length) {
      fail("invalid", "The manifest does not describe any media.");
    }
    if (periods.length > 1) {
      fail("unsupported", "Multi-period DASH manifests are not supported yet.");
    }
    const period = periods[0];
    if (hasRemoteReference(period)) {
      fail("unsupported", "DASH manifests with remote elements are not supported yet.");
    }

    const presentationDuration = optionalDuration(attribute(mpd, "mediaPresentationDuration"));
    let periodDuration = optionalDuration(attribute(period, "duration"));
    if (periodDuration === null && presentationDuration !== null) {
      const periodStart = optionalDuration(attribute(period, "start")) || 0;
      periodDuration = Math.max(0, presentationDuration - periodStart);
    }
    periodDuration = periodDuration || 0;
    if (periodDuration > LIMITS.MAX_DURATION_SECONDS) {
      tooLong();
    }

    const candidates = collectCandidates(period);
    const video = candidates.video.sort(byVideoQuality).slice(0, LIMITS.MAX_VARIANTS);
    const audio = candidates.audio.sort(byAudioChoice).slice(0, LIMITS.MAX_RENDITIONS);
    if (!video.length && !audio.length) {
      fail("unsupported", "The manifest has no downloadable video or audio.");
    }

    const periodBase = baseUrlOf(period, baseUrlOf(mpd, { url: documentUrl, explicit: false }));
    const setBases = new Map();
    const context = {
      period,
      periodDuration,
      setBase(set) {
        if (!setBases.has(set)) {
          setBases.set(set, baseUrlOf(set, periodBase));
        }
        return setBases.get(set);
      }
    };

    // Best qualities first, alternating video and audio, within one budget.
    const result = { video: [], audio: [] };
    let budget = DASH_LIMITS.MAX_TOTAL_SEGMENTS;
    let longest = 0;
    for (let index = 0; index < Math.max(video.length, audio.length); index += 1) {
      for (const candidate of [video[index], audio[index]]) {
        if (!candidate) {
          continue;
        }
        const track = buildTrack(candidate, context);
        const cost = track.segments ? track.segments.length : 0;
        if (cost > budget) {
          continue;
        }
        budget -= cost;
        if (track.segments) {
          longest = Math.max(longest, trackSeconds(track.segments));
        }
        candidate.entry.track = track;
        result[candidate.kind].push(candidate.entry);
      }
    }

    return {
      type: "dash",
      durationSeconds: periodDuration || longest,
      video: result.video,
      audio: result.audio
    };
  }

  // ---------------------------------------------------------------------
  // Segment index (sidx)
  // ---------------------------------------------------------------------

  const SIDX = 0x73696478;
  const UINT32 = 0x100000000;

  function viewOf(bytes) {
    if (ArrayBuffer.isView(bytes)) {
      return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }
    if (Object.prototype.toString.call(bytes) === "[object ArrayBuffer]") {
      return new DataView(bytes);
    }
    return fail("invalid", "The segment index is not binary data.");
  }

  /** @returns {never} */
  function invalidIndex() {
    throw new Streams.StreamError("invalid", "The segment index of this stream is damaged or incomplete.");
  }

  function uint64(view, offset) {
    const high = view.getUint32(offset);
    if (high >= 0x200000) {
      invalidIndex();
    }
    return high * UINT32 + view.getUint32(offset + 4);
  }

  function initOf(init) {
    if (init == null) {
      return null;
    }
    if (typeof init !== "object") {
      fail("invalid", "A segment initialization section is not valid.");
    }
    return {
      url: resolveHttpUrl(init.url),
      range: init.range == null
        ? null
        : smallRange(init.range.start, init.range.end, "initialization range")
    };
  }

  function readSidx(view, boxStart, headerSize, boxEnd, indexRangeStart, url, init) {
    let cursor = boxStart + headerSize;
    const need = (size) => {
      if (cursor + size > boxEnd) {
        invalidIndex();
      }
    };
    need(12);
    const version = view.getUint8(cursor);
    if (version > 1) {
      fail("unsupported", "This version of the segment index is not supported.");
    }
    const timescale = view.getUint32(cursor + 8);
    cursor += 12;
    if (!timescale) {
      invalidIndex();
    }
    let firstOffset;
    if (version === 0) {
      need(8);
      firstOffset = view.getUint32(cursor + 4);
      cursor += 8;
    } else {
      need(16);
      firstOffset = uint64(view, cursor + 8);
      cursor += 16;
    }
    need(4);
    const count = view.getUint16(cursor + 2);
    cursor += 4;
    if (!count) {
      invalidIndex();
    }
    if (count > LIMITS.MAX_SEGMENTS) {
      tooManySegments();
    }
    need(count * 12);

    let position = indexRangeStart + boxEnd + firstOffset;
    let total = 0;
    const segments = [];
    for (let index = 0; index < count; index += 1) {
      const reference = view.getUint32(cursor);
      const size = reference & 0x7fffffff;
      const duration = view.getUint32(cursor + 4) / timescale;
      cursor += 12;
      if (reference >>> 31) {
        fail("unsupported", "Hierarchical segment indexes are not supported yet.");
      }
      if (!size) {
        invalidIndex();
      }
      if (size > LIMITS.MAX_SEGMENT_BYTES) {
        fail("too-large", "A stream segment is larger than the 64 MiB per-segment limit.");
      }
      segments.push(segmentOf(url, byteRange(position, position + size - 1), duration, init));
      position += size;
      total += duration;
    }
    if (total > LIMITS.MAX_DURATION_SECONDS) {
      tooLong();
    }
    return segments;
  }

  // `bytes` is the index range of the file, `indexRangeStart` the absolute
  // offset of its first byte. Returns plan segments with absolute ranges.
  function segmentsFromSidx(bytes, indexRangeStart, url, init) {
    const view = viewOf(bytes);
    if (view.byteLength > LIMITS.MAX_INDEX_BYTES) {
      fail("too-large", "The segment index is larger than the 4 MiB limit.");
    }
    if (!Number.isSafeInteger(indexRangeStart) || indexRangeStart < 0) {
      invalidValue("index range");
    }
    const mediaUrl = resolveHttpUrl(url);
    const sharedInit = initOf(init);

    let offset = 0;
    while (offset + 8 <= view.byteLength) {
      let size = view.getUint32(offset);
      let headerSize = 8;
      if (size === 1) {
        if (offset + 16 > view.byteLength) {
          invalidIndex();
        }
        size = uint64(view, offset + 8);
        headerSize = 16;
      } else if (size === 0) {
        size = view.byteLength - offset;
      }
      if (size < headerSize) {
        invalidIndex();
      }
      if (view.getUint32(offset + 4) === SIDX) {
        if (offset + size > view.byteLength) {
          invalidIndex();
        }
        return readSidx(view, offset, headerSize, offset + size, indexRangeStart, mediaUrl, sharedInit);
      }
      offset += size;
    }
    return invalidIndex();
  }

  // Turns an indexed (SegmentBase) track into a normal one using the bytes of
  // its index range. Tracks that already have segments are returned as is.
  function resolveIndexedTrack(track, sidxBytes) {
    if (!track || typeof track !== "object") {
      fail("invalid", "The stream track is not valid.");
    }
    if (!track.indexed) {
      if (!Array.isArray(track.segments)) {
        fail("invalid", "The stream track is not valid.");
      }
      return track;
    }
    if (track.container === "webm") {
      fail("unsupported", "Indexed WebM DASH files are not supported yet.");
    }
    const indexed = track.indexed;
    const indexRange = indexed.indexRange
      ? smallRange(indexed.indexRange.start, indexed.indexRange.end, "index range")
      : invalidValue("index range");
    const view = viewOf(sidxBytes);
    if (view.byteLength > indexRange.end - indexRange.start + 1) {
      fail("invalid", "The server returned more data than the requested segment index.");
    }
    const init = indexed.initRange ? { url: indexed.url, range: indexed.initRange } : null;
    return {
      type: track.type,
      container: track.container,
      segments: segmentsFromSidx(sidxBytes, indexRange.start, indexed.url, init),
      ...(track.timeOffset > 0 ? { timeOffset: track.timeOffset } : null)
    };
  }

  // ---------------------------------------------------------------------
  // Plan
  // ---------------------------------------------------------------------

  function chosenTrack(entries, id, label) {
    const entry = (Array.isArray(entries) ? entries : []).find((item) => item && item.id === id);
    if (!entry || !entry.track) {
      fail("invalid", `The chosen ${label} quality is not in the manifest.`);
    }
    if (entry.track.indexed || !Array.isArray(entry.track.segments)) {
      fail("unsupported", "The segment index of the chosen quality has not been loaded yet.");
    }
    return entry.track;
  }

  function buildPlan(mpd, videoId, audioId) {
    if (!mpd || typeof mpd !== "object" || mpd.type !== "dash") {
      fail("invalid", "The stream manifest is not valid.");
    }
    const tracks = [];
    if (videoId != null) {
      tracks.push(chosenTrack(mpd.video, videoId, "video"));
    }
    if (audioId != null) {
      tracks.push(chosenTrack(mpd.audio, audioId, "audio"));
    }
    if (!tracks.length) {
      fail("invalid", "Choose a video or audio quality to download.");
    }
    return validatePlan({ kind: "dash", durationSeconds: mpd.durationSeconds, tracks });
  }

  const api = Object.freeze({
    DASH_LIMITS,
    buildPlan,
    parseIsoDuration,
    parseMpd,
    parseXml,
    resolveIndexedTrack,
    segmentsFromSidx
  });

  root.AnyDownloadDash = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
