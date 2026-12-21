"use strict";

// English text of the AnyDownload website. site/content/uk.cjs has the same shape.
module.exports = {
  title: "AnyDownload: save every photo and video from a page in Firefox",
  description: "A free, open-source Firefox extension that finds the full-size images, video files and HLS/DASH streams on a page and downloads the ones you pick, in bulk.",
  skip: "Skip to content",
  navLabel: "Site",
  nav: { features: "Features", privacy: "Privacy", terms: "Terms" },
  otherLanguage: "Українською",
  install: "Add to Firefox",

  hero: {
    title: "Every photo and video on a page, in one click.",
    lede: "AnyDownload is a Firefox extension. Open it on the page you are looking at: it finds the full-size images, video files and streams there and saves the ones you pick.",
    source: "Source on GitHub",
    note: "Free and open source. Firefox 140 or newer on desktop, 142 or newer on Android."
  },

  demo: {
    label: "A demo of the media manager",
    show: "Show",
    all: "All",
    images: "Images",
    videos: "Videos",
    video: "Video",
    hint: "Try it: click a photo to pick it or leave it out.",
    selectAll: "Select all",
    deselect: "Deselect",
    selected: { one: "{n} selected", other: "{n} selected" },
    download: { one: "Download {n} file", other: "Download {n} files" },
    saved: {
      one: "{n} file would now be in your Downloads folder.",
      other: "{n} files would now be in your Downloads folder."
    },
    savedTail: "This page is only a demo. Add AnyDownload to Firefox to do the same on real pages.",
    alts: [
      "Alpine ridge", "Quiet bay", "Forest stream", "Lake at dusk", "Blue harbour", "Tuscan hill",
      "Evening field", "Hidden waterfall", "Cloud peak", "Red boat", "Castle road", "Violet petals"
    ]
  },

  tour: {
    title: "From a page to a folder of files",
    items: [
      {
        title: "Open it on any page",
        text: "Click the toolbar button or open the Firefox Sidebar. AnyDownload lists every photo and video on the page and prefers the full-size original when the page shows a thumbnail.",
        alt: "The AnyDownload popup over a photo gallery, listing 32 photos and videos with a Download 32 files button."
      },
      {
        title: "Filter down to what you want",
        text: "Narrow the list by type, format, size and orientation. Icons, logos and tracking pixels are left out from the start.",
        alt: "The filter panel set to a minimum width of 1,920 pixels and landscape orientation, leaving 29 files selected."
      },
      {
        title: "Preview before you download",
        text: "Open any file at full size and check that it is the one you want.",
        alt: "A full-size preview of one photo from the collection."
      },
      {
        title: "Save streaming video as one file",
        text: "HLS and DASH streams become a single MP4 with sound, in the quality you choose. The download runs in the background, so you can close the tab.",
        alt: "A streaming video card at 37 percent, above the photos found on the same page."
      },
      {
        title: "Leave long downloads to the queue",
        text: "Pause, resume and retry. Choose the folder and a filename template; files you already have are marked. A selection of images can go into one ZIP archive.",
        alt: "The Downloads page: 3 files downloading, 25 queued, with Pause and Cancel next to each file."
      },
      {
        title: "Watch a page for new media",
        text: "A tracker checks a page on a schedule. It adds what is new to a review list, sends a notification, or downloads it.",
        alt: "The Trackers page with three active trackers and 60 new files to review."
      }
    ]
  },

  access: {
    title: "It works on a page only when you open it there.",
    lede: "AnyDownload does not read a page until you open it there, unless you let its Sidebar follow your tabs. Collections, history and settings stay in Firefox on your device. Private windows keep their own data and forget it when they close.",
    more: "Read the privacy policy",
    caption: "What AnyDownload asks for, and when",
    head: ["It asks for", "When"],
    rows: [
      ["The page in front of you", "Each time you open AnyDownload on it."],
      ["One more site", "When a feature needs it, such as the server that holds a video stream you chose to download."],
      ["All websites", "Only if you turn on the video engine, network detection or the Sidebar's auto-follow. All three stay off until you do. With this access, the open Sidebar scans each tab you switch to."],
      ["A Google account", "Only if you turn on sync between your devices. Your files stay on your device either way."]
    ]
  },

  facts: {
    title: "Good to know before you install",
    items: [
      ["Where it runs", "Firefox 140 or newer on desktop and Firefox 142 or newer on Android. The interface is in English and Ukrainian."],
      ["What it costs", "Nothing. The code is open under the MIT licence, and all of it is <a href=\"{repo}\">on GitHub</a>."],
      ["Sites with their own collectors", "Instagram posts, profiles, stories and highlights. An optional video engine runs yt-dlp inside Firefox for sites that do not show their streams on the page, YouTube among them."],
      ["What it refuses", "Streams protected by DRM, and live broadcasts. AnyDownload never decrypts protected video, and says so plainly when it meets one."],
      ["Limits for video", "One video can be up to 4 hours and 4 GiB. In a private window it is put together in memory and limited to 512 MiB."],
      ["Your part", "Save only what you have the right to save. The <a href=\"{terms}\">terms of use</a> spell this out."]
    ]
  },

  closing: { title: "Open it on the next page full of photos." },

  footer: {
    privacy: "Privacy policy",
    terms: "Terms of use",
    source: "Source code",
    changelog: "Changelog",
    credits: "Photo credits",
    note: "AnyDownload is an independent open-source project. It is not affiliated with Mozilla, Instagram, YouTube or Telegram. Firefox is a trademark of the Mozilla Foundation. The screenshots show a made-up demo site with photos from Unsplash."
  },

  legal: {
    contents: "On this page",
    updated: "Last updated",
    descriptions: {
      privacy: "What AnyDownload stores, what leaves your device and when. In short: nothing, unless you turn on sync.",
      terms: "The terms for using the AnyDownload extension, this website and the optional sync service."
    }
  },

  notFound: {
    title: "This page does not exist.",
    text: "The address may be mistyped, or the page may have moved.",
    back: "Go to the home page"
  }
};
