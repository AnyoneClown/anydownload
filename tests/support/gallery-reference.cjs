"use strict";

// extension/shared/gallery.js plus the single-array (v1) model of the stored
// galleries, which storage no longer uses: the per-site layout and the
// migration from the old record are tested against it.
const Gallery = require("../../extension/shared/gallery.js");

const utf8 = new TextEncoder();

function byteLength(value) {
  return utf8.encode(JSON.stringify(value)).byteLength;
}

// The gallery a v1 list holds for one site, empty when it has none.
function getSite(sites, siteKey) {
  return Gallery.storedSite((Array.isArray(sites) ? sites : []).find((site) => site && site.siteKey === siteKey), siteKey);
}

// Gallery.updateSite applied to a v1 list, which keeps the most recently
// updated sites within MAX_SITES and MAX_BYTES.
function updateSites(sites, message, now = Date.now()) {
  const list = Array.isArray(sites) ? sites : [];
  const { gallery, stale } = Gallery.updateSite(list.find((site) => site && site.siteKey === message.siteKey), message, now);
  if (stale) {
    return { sites, gallery, stale: true };
  }
  const remaining = list.filter((site) => site && site.siteKey !== gallery.siteKey)
    .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
  const kept = [gallery];
  let bytes = byteLength(gallery);
  for (const raw of remaining.slice(0, Gallery.MAX_SITES)) {
    const site = Gallery.normalizeSite(raw);
    const size = site && kept.length < Gallery.MAX_SITES ? byteLength(site) : 0;
    if (site && kept.length < Gallery.MAX_SITES && bytes + size <= Gallery.MAX_BYTES) {
      kept.push(site);
      bytes += size;
    }
  }
  return { sites: kept, gallery, stale: false };
}

module.exports = { ...Gallery, getSite, updateSites };
