(function attachAnyDownloadVariants(root, factory) {
  "use strict";

  const api = factory();
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
    return;
  }
  root.AnyDownloadVariants = api;
})(typeof globalThis === "object" ? globalThis : this, function createAnyDownloadVariants() {
  "use strict";

  // Pages often expose one picture as several files: a WordPress
  // "photo-150x150.jpg" next to "photo.jpg", "?w=200" next to "?w=1200", a
  // "/thumbs/" copy next to the full file. collapseVariants keeps the largest
  // of the files a page exposed and drops the others. It never builds a URL:
  // a variant is only recognized when two found records share a key.
  //
  // The file to keep is chosen from the size each URL declares, never from
  // measured dimensions: a dropped record's measurements are forgotten, so a
  // choice based on them could flip between two scans of the same page.
  // Measurements only ever keep an extra record (see collapseVariants).

  const MAX_URL_LENGTH = 2048;
  const MAX_PATH_SEGMENTS = 32;
  const MAX_QUERY_PARAMS = 16;
  const MAX_DECLARED_SIDE = 16384;
  const IMAGE_FILE = /\.(?:avif|bmp|gif|jfif|jpe?g|png|tiff?|webp)$/i;
  const IMAGE_URL = /\.(?:avif|bmp|gif|jfif|jpe?g|png|tiff?|webp)(?:[?#]|$)/i;
  const THUMBNAIL_AREA = 150 * 150;
  const MEDIUM_AREA = 640 * 640;
  // WordPress caps a "-scaled" copy at 2560 pixels.
  const SCALED_AREA = 2560 * 2560;
  // A dropped variant at least this large is a sharp enough grid preview.
  const MIN_PREVIEW_AREA = 300 * 300;
  const THUMBNAIL_DIRECTORIES = new Set(["thumb", "thumbs", "thumbnail", "thumbnails"]);
  const ORIGINAL_DIRECTORIES = new Set(["full", "fullsize", "original", "originals"]);
  // These records report the box an element was drawn in, not the file's size.
  const BOX_SIZE_KINDS = new Set(["CSS image", "SVG image", "Image input", "Video poster"]);

  function declaredSide(text, max) {
    if (!/^\d{1,5}$/.test(text)) {
      return 0;
    }
    const value = Number(text);
    return value >= 1 && value <= max ? value : 0;
  }

  // Describes a URL as a size variant: `key` is shared by every size of the
  // same picture on the same host, the other fields rank those sizes.
  // Returns null for a URL that is never collapsed.
  function variantInfo(value) {
    if (typeof value !== "string" || value.length > MAX_URL_LENGTH ||
      !/^https?:\/\//i.test(value) || !IMAGE_URL.test(value)) {
      return null;
    }
    let parsed;
    try {
      parsed = new URL(value);
    } catch (_error) {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    const segments = parsed.pathname.split("/");
    if (segments.length > MAX_PATH_SEGMENTS + 1) {
      return null;
    }
    const file = segments.pop();
    const extension = (file.match(IMAGE_FILE) || [""])[0];
    if (!extension || file.length === extension.length) {
      return null;
    }

    let stem = file.slice(0, -extension.length);
    // Pixels this URL says it is limited to; Infinity when it names no size.
    // A number in the URL is trusted over a word such as "thumbs".
    let area = Infinity;
    let guessedArea = Infinity;
    let scale = 1;
    // A URL without a quality setting gets the server's own, usually the best.
    let quality = 101;
    let original = false;
    let marked = false;
    const limit = (pixels) => {
      area = Math.min(area, pixels);
      marked = true;
    };
    const guess = (pixels) => {
      guessedArea = Math.min(guessedArea, pixels);
      marked = true;
    };

    // logo@2x.png, photo-2x.jpg
    let match = stem.match(/^(.+)[-_@]([2-4])x$/i);
    if (match) {
      stem = match[1];
      scale = Number(match[2]);
      marked = true;
    }
    // photo-150x150.jpg, photo_300x300.jpg
    match = stem.match(/^(.+)[-_](\d{2,5})x(\d{2,5})$/i);
    if (match) {
      stem = match[1];
      limit(Number(match[2]) * Number(match[3]));
    }
    // WordPress keeps large uploads as photo-scaled.jpg.
    match = stem.match(/^(.+)-scaled$/);
    if (match) {
      stem = match[1];
      guess(SCALED_AREA);
    }
    // photo_thumb.jpg, photo-thumbnail.jpg, photo.th.jpg, photo.md.jpg
    match = stem.match(/^(.+)(?:[-_](?:thumb|thumbnail)|\.(th|md|thumb))$/i);
    if (match) {
      stem = match[1];
      guess(String(match[2] || "").toLowerCase() === "md" ? MEDIUM_AREA : THUMBNAIL_AREA);
    }
    // thumb_photo.jpg, tn_photo.jpg, th_photo.jpg
    match = stem.match(/^(?:thumb|thumbnail|tn|th)[-_](.+)$/i);
    if (match) {
      stem = match[1];
      guess(THUMBNAIL_AREA);
    }
    // MediaWiki: /thumb/a/ab/Photo.jpg/220px-Photo.jpg
    let widthPrefixed = false;
    match = stem.match(/^(\d{2,5})px-(.+)$/);
    if (match) {
      stem = match[2];
      limit(Number(match[1]) * Number(match[1]));
      widthPrefixed = true;
    }

    const directories = [];
    for (let index = 1; index < segments.length; index += 1) {
      const segment = segments[index];
      const lower = segment.toLowerCase();
      if (THUMBNAIL_DIRECTORIES.has(lower)) {
        guess(THUMBNAIL_AREA);
        continue;
      }
      if (ORIGINAL_DIRECTORIES.has(lower)) {
        original = true;
        marked = true;
        continue;
      }
      // /236x/photo.jpg, /150x150/photo.jpg
      const sized = lower.match(/^(\d{2,5})x(\d{2,5})?$/);
      if (sized) {
        limit(Number(sized[1]) * Number(sized[2] || sized[1]));
        continue;
      }
      directories.push(segment);
    }
    if (widthPrefixed && directories.length && directories[directories.length - 1] === stem + extension) {
      directories.pop();
    }

    // Only numeric sizing parameters of an image file are size hints. Every
    // other parameter stays in the key, so files that differ in anything else
    // (an id, a crop, a format, a signature) are never collapsed.
    const parameters = [];
    let width = 0;
    let height = 0;
    let count = 0;
    for (const [name, raw] of parsed.searchParams) {
      count += 1;
      if (count > MAX_QUERY_PARAMS) {
        return null;
      }
      const lower = name.toLowerCase();
      if ((lower === "w" || lower === "width") && declaredSide(raw, MAX_DECLARED_SIDE)) {
        width = declaredSide(raw, MAX_DECLARED_SIDE);
        continue;
      }
      if ((lower === "h" || lower === "height") && declaredSide(raw, MAX_DECLARED_SIDE)) {
        height = declaredSide(raw, MAX_DECLARED_SIDE);
        continue;
      }
      if (lower === "dpr" && /^[1-4](?:\.\d{1,2})?$/.test(raw)) {
        scale *= Number(raw);
        marked = true;
        continue;
      }
      if ((lower === "q" || lower === "quality") && declaredSide(raw, 100)) {
        quality = declaredSide(raw, 100);
        marked = true;
        continue;
      }
      if (lower === "resize" || lower === "fit") {
        // Jetpack/Photon: ?resize=300,200 and ?fit=1024,768
        const pair = raw.match(/^(\d{1,5})[,x](\d{1,5})$/);
        if (pair && declaredSide(pair[1], MAX_DECLARED_SIDE) && declaredSide(pair[2], MAX_DECLARED_SIDE)) {
          width = Number(pair[1]);
          height = Number(pair[2]);
          continue;
        }
        if (lower === "fit" && /^[a-z-]{1,20}$/i.test(raw)) {
          marked = true;
          continue;
        }
      }
      parameters.push(`${encodeURIComponent(name)}=${encodeURIComponent(raw)}`);
    }
    if (width || height) {
      limit((width || height) * (height || width));
    }
    parameters.sort();

    return {
      key: `${parsed.protocol}//${parsed.host}/${directories.join("/")}/${stem}${extension}?${parameters.join("&")}`,
      area: (area === Infinity ? guessedArea : area) * scale * scale,
      scale,
      quality,
      original,
      marked
    };
  }

  // A total order over the variants of one picture, so the winner does not
  // depend on the order records arrive in.
  function isBetterVariant(left, right) {
    if (left.info.area !== right.info.area) {
      return left.info.area > right.info.area;
    }
    if (left.info.scale !== right.info.scale) {
      return left.info.scale > right.info.scale;
    }
    if (left.info.quality !== right.info.quality) {
      return left.info.quality > right.info.quality;
    }
    if (left.info.original !== right.info.original) {
      return left.info.original;
    }
    if (left.url.length !== right.url.length) {
      return left.url.length < right.url.length;
    }
    return left.url < right.url;
  }

  // Adapter records (Instagram, YouTube, FapFolder, Telegram) carry their own
  // identity; only plain page images are collapsed.
  function isPlainImage(image) {
    return Boolean(image) && typeof image === "object" && typeof image.url === "string" &&
      image.mediaType !== "video" && !image.identityKey && !image.sourceProvider &&
      image.originalMediaType !== 1 &&
      !(Array.isArray(image.instagramCollections) && image.instagramCollections.length);
  }

  function measuredArea(image) {
    const width = Number(image.width) || 0;
    const height = Number(image.height) || 0;
    if (width <= 0 || height <= 0) {
      return 0;
    }
    const kinds = Array.isArray(image.kinds) ? image.kinds : [];
    return kinds.some((kind) => BOX_SIZE_KINDS.has(kind)) ? 0 : width * height;
  }

  // Returns the records without the smaller variants, in their original
  // order, and `replaced` pairs { dropped, kept } for the caller's selection
  // state. When nothing is dropped, `images` is the array that was passed in.
  function collapseVariants(images) {
    const list = Array.isArray(images) ? images : [];
    const groups = new Map();
    const candidates = new Map();
    for (let index = 0; index < list.length; index += 1) {
      const image = list[index];
      if (!isPlainImage(image)) {
        continue;
      }
      const info = variantInfo(image.url);
      if (!info) {
        continue;
      }
      candidates.set(index, { index, url: image.url, info });
      const group = groups.get(info.key);
      if (group) {
        group.push(index);
      } else {
        groups.set(info.key, [index]);
      }
    }

    const keptFor = new Map();
    const donorFor = new Map();
    const altFor = new Map();
    for (const members of groups.values()) {
      if (members.length < 2) {
        continue;
      }
      let best = candidates.get(members[0]);
      for (const index of members) {
        const candidate = candidates.get(index);
        if (isBetterVariant(candidate, best)) {
          best = candidate;
        }
      }
      const bestArea = measuredArea(list[best.index]);
      let donor = null;
      let described = null;
      for (const index of members) {
        const candidate = candidates.get(index);
        if (candidate === best || (!candidate.info.marked && !best.info.marked)) {
          continue;
        }
        // A file measured larger than the chosen one is not a smaller
        // variant of it, whatever its URL says. Both stay.
        if (bestArea && measuredArea(list[index]) > bestArea) {
          continue;
        }
        keptFor.set(index, best.index);
        if (list[index].alt && (!described || isBetterVariant(candidate, described))) {
          described = candidate;
        }
        const sharp = candidate.info.area >= MIN_PREVIEW_AREA;
        const donorSharp = donor && donor.info.area >= MIN_PREVIEW_AREA;
        if (!donor ||
          (sharp !== donorSharp ? sharp : sharp ? isBetterVariant(donor, candidate) : isBetterVariant(candidate, donor))) {
          // The smallest sharp variant, or the largest of the small ones.
          donor = candidate;
        }
      }
      if (donor) {
        donorFor.set(best.index, donor.index);
      }
      if (described) {
        altFor.set(best.index, String(list[described.index].alt));
      }
    }
    if (!keptFor.size) {
      return { images: list, replaced: [] };
    }

    const output = new Map();
    const kept = [];
    for (let index = 0; index < list.length; index += 1) {
      if (keptFor.has(index)) {
        continue;
      }
      let image = list[index];
      if (donorFor.has(index)) {
        const donor = list[donorFor.get(index)];
        // The dropped variant becomes the grid preview, so the page's own
        // small file is shown instead of loading the large one.
        const previewUrl = image.previewUrl || donor.url;
        const alt = image.alt || altFor.get(index) || "";
        if (previewUrl !== image.previewUrl || alt !== (image.alt || "")) {
          image = Object.assign({}, image, { previewUrl, alt });
        }
      }
      output.set(index, image);
      kept.push(image);
    }
    const replaced = [];
    for (const [index, keptIndex] of keptFor) {
      replaced.push({ dropped: list[index], kept: output.get(keptIndex) });
    }
    return { images: kept, replaced };
  }

  return Object.freeze({ variantInfo, collapseVariants });
});
