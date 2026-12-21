"use strict";

// extension/shared/core.js: folder and file names, address checks, site keys
// and ignore keys.
const assert = require("assert").strict;
const Core = require("../extension/shared/core.js");

assert.deepEqual(Core.validateFolderPath("Website images/example.com"), {
  ok: true,
  value: "Website images/example.com",
  changed: false
});
assert.equal(Core.validateFolderPath("../escape").ok, false);
assert.equal(Core.validateFolderPath("/Users/test/Pictures").ok, false);
assert.equal(Core.validateFolderPath("C:\\Pictures").ok, false);
assert.equal(Core.validateFolderPath("Pictures/CON").value, "Pictures/_CON");
assert.equal(Core.validateFolderPath("Pictures\\Summer").value, "Pictures/Summer");

assert.equal(
  Core.filenameForImage("https://example.com/assets/my%20photo.webp?width=900", 0),
  "my photo.webp"
);
assert.equal(
  Core.filenameForImage("https://example.com/render?id=42&format=avif", 1),
  "render.avif"
);
assert.equal(Core.filenameForImage("data:image/png;base64,AA==", 2), "image-0003.png");
assert.equal(Core.filenameForImage("https://example.com/payload.exe", 3), "payload_exe");
assert.equal(
  Core.filenameForMedia("https://example.com/clips/trailer.MP4?token=abc", 0, "video"),
  "trailer.MP4"
);
assert.equal(
  Core.filenameForMedia("https://example.com/render?format=video/webm", 1, "video"),
  "render.webm"
);
assert.equal(Core.filenameForMedia("data:video/mp4;base64,AA==", 2, "video"), "video-0003.mp4");
assert.equal(Core.filenameForMedia("https://example.com/payload.exe", 3, "video"), "payload_exe");
assert.equal(Core.sanitizeFilename("../CON?.jpg", "image"), "_CON_.jpg");
const longWebpName = `${"a".repeat(96)}.webp`;
const preservedLongWebp = Core.filenameForImage(
  `https://example.com/${longWebpName}`,
  0
);
assert.ok(preservedLongWebp.length <= 100);
assert.match(preservedLongWebp, /\.webp$/, "Long source names must retain their image extension");
const surrogateBoundaryName = Core.sanitizeFilename(
  `${"a".repeat(95)}😀${"b".repeat(20)}.jpg`,
  "image.jpg"
);
assert.ok(surrogateBoundaryName.length <= 100);
assert.match(surrogateBoundaryName, /\.jpg$/);
assert.doesNotMatch(
  surrogateBoundaryName,
  /[\ud800-\udfff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/,
  "Filename truncation must not leave an unpaired UTF-16 surrogate"
);

// Every character Firefox 162 refuses in the name of a download ("filename
// must not contain illegal characters"): none may stay in a file or folder name.
const refusedCharacters = [
  [0x01, 0x1f], [0x22], [0x2a], [0x2f], [0x3a], [0x3c], [0x3e, 0x3f], [0x5c], [0x7c], [0x7f, 0xa0], [0xad],
  [0x600, 0x605], [0x61c], [0x6dd], [0x70f], [0x890, 0x891], [0x8e2], [0x1680], [0x2000, 0x200f], [0x2028, 0x202f],
  [0x205f, 0x2064], [0x2066, 0x206f], [0xd800, 0xdfff], [0xfeff], [0xfff9, 0xfffb], [0x110bd], [0x110cd],
  [0x13430, 0x1343f], [0x1bca0, 0x1bca3], [0x1d173, 0x1d17a], [0xe0001], [0xe0020, 0xe007f]
];
for (const [first, last = first] of refusedCharacters) {
  for (let point = first; point <= last; point += 1) {
    const character = String.fromCodePoint(point);
    for (const name of [`a${character}b`, `${character}ab`, `ab${character}`]) {
      const label = `U+${point.toString(16)} in ${JSON.stringify(name)}`;
      const filename = Core.sanitizeFilename(`${name}.jpg`, "image");
      assert.equal([...filename].some((part) => part === character), false, label);
      assert.match(filename, /^[^. ].*[^. ]$/u, label);
      const folder = Core.sanitizePathSegment(name, "folder");
      assert.equal([...folder].some((part) => part === character), false, label);
      assert.match(folder, /^[^. ].*[^. ]$/u, label);
    }
  }
}
assert.equal(Core.sanitizeFilename("\u{1f468}\u200d\u{1f469}\u200d\u{1f467} \u2764\ufe0f.jpg", "image"),
  "\u{1f468}\u{1f469}\u{1f467} \u2764\ufe0f.jpg", "An emoji keeps its visible parts");
assert.equal(Core.validateFolderPath("Media/co\u00adoperate\u200b").value, "Media/cooperate");
assert.equal(Core.sanitizeFilename("\u200b", "image.jpg"), "image.jpg", "A name of invisible characters only is no name");
// It refuses files and folders that end like a shortcut as well.
for (const extension of ["lnk", "local", "scf", "URL", "desktop"]) {
  assert.equal(Core.sanitizeFilename(`my.site.${extension}`, "image"), `my.site_${extension}`);
  assert.equal(Core.validateFolderPath(`Website media/nas.${extension}`).value, `Website media/nas_${extension}`);
}

// A name also has to fit in 255 bytes, with what Firefox adds to it: "(1)"
// to a name that is taken and ".part" while the file is downloaded.
const byteLength = (value) => Buffer.byteLength(value, "utf8");
const cjkName = "\u732b".repeat(100);
const cjkFilename = Core.sanitizeFilename(`${cjkName}.jpg`, "image");
assert.equal(byteLength(cjkFilename) <= 240 && byteLength(cjkFilename) > 230, true);
assert.match(cjkFilename, /^\u732b+\.jpg$/);
assert.equal(Core.sanitizeFilename(`${"\u0436".repeat(96)}.jpg`, "image").length, 100, "Shorter alphabets are not cut");
const cjkUsed = new Set();
const cjkNames = [1, 2, 3].map(() => Core.uniquifyFilename(`${cjkName}.jpg`, cjkUsed));
assert.deepEqual(cjkNames.map((name) => name.replace(/^\u732b+/, "")), [".jpg", "-2.jpg", "-3.jpg"]);
assert.equal(cjkNames.every((name) => byteLength(name) <= 240), true);
// An archive takes the name of its folder and adds the number of its part.
const cjkFolder = Core.sanitizePathSegment(cjkName, "folder");
assert.match(Core.sanitizeFilename(`${cjkFolder}-part-001.zip`, "images.zip"), /^\u732b+-part-001\.zip$/);

const used = new Set();
assert.equal(Core.uniquifyFilename("photo.jpg", used), "photo.jpg");
assert.equal(Core.uniquifyFilename("photo.jpg", used), "photo-2.jpg");
assert.equal(Core.uniquifyFilename("PHOTO.JPG", used), "PHOTO-3.JPG");

assert.equal(Core.validateDownloadUrl("javascript:alert(1)").ok, false);
assert.equal(Core.validateDownloadUrl("data:text/html,hello").ok, false);
assert.equal(Core.validateDownloadUrl("data:image/png;base64,AA==").ok, true);
assert.equal(Core.validateMediaUrl("data:video/mp4;base64,AA==").ok, true);
assert.equal(Core.validateMediaUrl("data:application/mp4;base64,AA==").ok, false);
assert.equal(
  Core.validateMediaUrl("https://media.example/video.mp4?token=abc#preview").value,
  "https://media.example/video.mp4?token=abc"
);
assert.equal(Core.validateDownloadUrl("blob:https://example.com/id").ok, false);
// Instagram story videos redirect desktop players without an Instagram Referer
// through a same-origin-only response; players retry the redirect's target.
assert.equal(
  Core.videoPlaybackFallbackUrl("https://instagram.fiev13-1.fna.fbcdn.net/o1/v/t2/f2/m78/AQP.mp4?_nc_ht=instagram.fiev13-1.fna.fbcdn.net&oh=00_A&oe=6B20#t=1"),
  "https://video.xx.fbcdn.net/o1/v/t2/f2/m78/AQP.mp4?_nc_ht=instagram.fiev13-1.fna.fbcdn.net&oh=00_A&oe=6B20"
);
assert.equal(
  Core.videoPlaybackFallbackUrl("https://scontent-waw2-1.cdninstagram.com/o1/v/t16/f2/m86/A.mp4?oh=1"),
  "https://video.xx.fbcdn.net/o1/v/t16/f2/m86/A.mp4?oh=1"
);
for (const value of [
  "https://video.xx.fbcdn.net/o1/v/t2/f2/m78/AQP.mp4?oh=1",
  "https://instagram.fiev13-1.fna.fbcdn.net/v/t51.2885-15/photo.jpg",
  "http://instagram.fiev13-1.fna.fbcdn.net/o1/v/t2/f2/m78/AQP.mp4",
  "https://fbcdn.net.example.com/o1/v/t2/AQP.mp4",
  "https://media.example/o1/v/video.mp4",
  "not a url",
  ""
]) {
  assert.equal(Core.videoPlaybackFallbackUrl(value), "", value);
}
assert.equal(Core.buildDownloadPath("Site/image", "photo.jpg"), "Site/image/photo.jpg");

assert.equal(Core.siteKeyForUrl("https://example.com/gallery?page=2"), "https://example.com");
assert.equal(Core.siteKeyForUrl("http://example.com:8080/path"), "http://example.com:8080");
assert.equal(Core.siteKeyForUrl("file:///tmp/image.html"), "");
assert.equal(Core.ignoreKeyForUrl("not a URL"), "");
assert.notEqual(
  Core.ignoreKeyForUrl("https://cdn.example/logo.png?v=1#top"),
  Core.ignoreKeyForUrl("https://cdn.example/logo.png?v=2")
);
assert.equal(
  Core.ignoreKeyForUrl("https://cdn.example/logo.png?v=1#top"),
  Core.ignoreKeyForUrl("https://cdn.example/logo.png?v=1#other")
);
assert.notEqual(
  Core.ignoreKeyForUrl("https://cdn.example/logo.png?v=1"),
  Core.ignoreKeyForUrl("https://cdn.example/header.png?v=1")
);
const dataIgnoreKey = Core.ignoreKeyForUrl("data:image/png;base64,AA==");
assert.match(Core.ignoreKeyForUrl("https://cdn.example/logo.png?v=1"), /^url:\d+:[a-f0-9]{16}$/);
assert.match(dataIgnoreKey, /^data:\d+:[a-f0-9]{16}$/);
assert.equal(dataIgnoreKey, Core.ignoreKeyForUrl("data:image/png;base64,AA=="));
assert.match(Core.ignoreKeyForUrl("data:IMAGE/PNG;base64,AA=="), /^data:\d+:[a-f0-9]{16}$/);

console.log("Core checks passed.");
