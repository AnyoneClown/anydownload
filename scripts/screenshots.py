#!/usr/bin/env python3
"""Take the screenshots used in README.md and on addons.mozilla.org.

Loads the extension into a disposable, headless Firefox, opens it on a demo
photo site served from this computer and saves PNG files to docs/screenshots/.
The demo photos are downloaded once from picsum.photos (Unsplash licence, see
docs/screenshots/CREDITS.md) into the system's temporary directory; nothing
else leaves 127.0.0.1.

Usage: python3 scripts/screenshots.py [--firefox PATH] [--only NAME] [--out DIR]
Requires Python 3.9+, ffmpeg and desktop Firefox.
"""
import argparse
import base64
import concurrent.futures
import http.server
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
ADDON_ID = 'page-image-downloader@local.invalid'
HOST = 'northlight.example'
SITE = f'http://{HOST}'
WIDTH, HEIGHT, SCALE = 1280, 800, 2
PUBLISH = (1920, 1200)

# (picsum id, file name, caption)
PHOTOS = [
    (29, 'alpine-ridge', 'Alpine ridge'), (16, 'quiet-bay', 'Quiet bay'), (28, 'forest-stream', 'Forest stream'),
    (128, 'lake-at-dusk', 'Lake at dusk'), (74, 'blue-harbour', 'Blue harbour'), (116, 'tuscan-hill', 'Tuscan hill'),
    (110, 'evening-field', 'Evening field'), (15, 'hidden-waterfall', 'Hidden waterfall'), (54, 'cloud-peak', 'Cloud peak'),
    (124, 'red-boat', 'Red boat'), (11, 'misty-valley', 'Misty valley'), (142, 'castle-road', 'Castle road'),
    (37, 'coast-flowers', 'Coast flowers'), (106, 'spring-blossom', 'Spring blossom'), (46, 'golden-hills', 'Golden hills'),
    (17, 'garden-path', 'Garden path'), (152, 'violet-petals', 'Violet petals'), (62, 'morning-haze', 'Morning haze'),
    (10, 'pine-coast', 'Pine coast'), (141, 'desert-dune', 'Desert dune'), (81, 'green-tunnel', 'Green tunnel'),
    (66, 'wide-valley', 'Wide valley'), (108, 'palm-beach', 'Palm beach'), (76, 'old-bicycle', 'Old bicycle'),
    (155, 'coast-railway', 'Coast railway'), (102, 'raspberries', 'Raspberries'), (133, 'vintage-cars', 'Vintage cars'),
    (159, 'rain-drop', 'Rain drop'), (13, 'pebble-shore', 'Pebble shore'), (122, 'city-lights', 'City lights'),
]

spec = importlib.util.spec_from_file_location('anydownload_bench', ROOT / 'scripts/benchmark-firefox.py')
bench = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bench)


def run(arguments):
    result = subprocess.run(arguments, capture_output=True, text=True)
    if result.returncode:
        sys.exit(f"{' '.join(map(str, arguments[:3]))} failed:\n{result.stderr[-2000:]}")


def fetch_photos(cache):
    cache.mkdir(parents=True, exist_ok=True)

    def fetch(photo):
        target = cache / f'{photo[1]}.jpg'
        if not target.exists():
            request = urllib.request.Request(f'https://picsum.photos/id/{photo[0]}/2400/1600.jpg', headers={'User-Agent': 'anydownload-screenshots'})
            with urllib.request.urlopen(request, timeout=60) as response:
                data = response.read()
            target.with_suffix('.part').write_bytes(data)
            target.with_suffix('.part').rename(target)
        thumbnail = cache / f'{photo[1]}-640.jpg'
        if not thumbnail.exists():
            run(['ffmpeg', '-y', '-loglevel', 'error', '-i', target, '-vf', 'scale=640:-2', '-q:v', '4', thumbnail])
    with concurrent.futures.ThreadPoolExecutor(8) as pool:
        list(pool.map(fetch, PHOTOS))


def make_videos(cache):
    """Two short clips for the gallery and one HLS stream in three qualities."""
    def slideshow(names, target, size, seconds):
        if target.exists():
            return
        inputs = []
        for name in names:
            inputs += ['-loop', '1', '-t', str(seconds), '-i', cache / f'{name}.jpg']
        chain = ''.join(f'[{index}:v]scale={size}:force_original_aspect_ratio=increase,crop={size},setsar=1,fps=30[v{index}];'
                        for index in range(len(names)))
        chain += ''.join(f'[v{index}]' for index in range(len(names))) + f'concat=n={len(names)}:v=1:a=0[v]'
        run(['ffmpeg', '-y', '-loglevel', 'error', *inputs, '-f', 'lavfi', '-t', str(seconds * len(names)), '-i', 'sine=frequency=220',
             '-filter_complex', chain, '-map', '[v]', '-map', f'{len(names)}:a', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
             '-preset', 'veryfast', '-g', '60', '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', target])
    slideshow(['quiet-bay', 'blue-harbour', 'red-boat'], cache / 'harbour-timelapse.mp4', '1280:720', 3)
    slideshow(['alpine-ridge', 'cloud-peak', 'wide-valley'], cache / 'mountain-pass.mp4', '1920:1080', 3)
    stream = cache / 'stream'
    if not (stream / 'master.m3u8').exists():
        shutil.rmtree(stream, ignore_errors=True)
        stream.mkdir()
        source = cache / 'film-source.mp4'
        slideshow(['alpine-ridge', 'lake-at-dusk', 'forest-stream', 'evening-field', 'tuscan-hill', 'cloud-peak'], source, '1920:1080', 16)
        master = ['#EXTM3U', '#EXT-X-VERSION:3']
        for height, width, bitrate in ((1080, 1920, 6000), (720, 1280, 3200), (480, 854, 1400)):
            run(['ffmpeg', '-y', '-loglevel', 'error', '-i', source, '-vf', f'scale={width}:{height}', '-c:v', 'libx264', '-preset', 'veryfast',
                 '-b:v', f'{bitrate}k', '-maxrate', f'{bitrate}k', '-bufsize', f'{bitrate * 2}k', '-g', '60', '-keyint_min', '60', '-sc_threshold', '0',
                 '-c:a', 'aac', '-b:a', '128k', '-hls_time', '4', '-hls_playlist_type', 'vod', '-hls_segment_filename',
                 stream / f'{height}p-%03d.ts', stream / f'{height}p.m3u8'])
            master += [f'#EXT-X-STREAM-INF:BANDWIDTH={(bitrate + 128) * 1000},RESOLUTION={width}x{height},CODECS="avc1.640028,mp4a.40.2"', f'{height}p.m3u8']
        (stream / 'master.m3u8').write_text('\n'.join(master) + '\n')
        source.unlink()


PAGE_STYLE = '''
:root { color-scheme: light; }
* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.5 Georgia, "Times New Roman", serif; color: #1c2430; background: #f6f3ee; }
header { display: flex; align-items: baseline; justify-content: space-between; padding: 26px 48px 18px; border-bottom: 1px solid #ddd6ca; }
header strong { font-size: 26px; letter-spacing: .14em; text-transform: uppercase; }
nav a { margin-left: 26px; color: #5b6472; text-decoration: none; font: 14px/1 -apple-system, "Segoe UI", sans-serif; letter-spacing: .04em; }
main { padding: 30px 48px 60px; }
h1 { margin: 0 0 6px; font-size: 40px; font-weight: 400; }
.lead { margin: 0 0 26px; color: #5b6472; font-style: italic; }
.grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 14px; }
figure { margin: 0; }
figure img, figure video { display: block; width: 100%; height: auto; aspect-ratio: 3 / 2; object-fit: cover; border-radius: 3px; background: #ddd6ca; }
figcaption { padding: 7px 2px 0; color: #5b6472; font: 13px/1.3 -apple-system, "Segoe UI", sans-serif; }
.film video { aspect-ratio: 16 / 9; }
'''


HEADER = '<header><strong>Northlight</strong><nav><a href="/">Journal</a><a href="/film">Films</a><a href="/prints">Prints</a><a href="/autumn">Autumn</a></nav></header>'
# path: (title, lead, photos, with clips)
GALLERIES = {
    '/': ('Coast &amp; Mountains', 'Thirty frames from a slow summer on the road.', PHOTOS, True),
    '/autumn': ('Autumn Roads', 'Twelve frames from the first cold week.', PHOTOS[6:18], False),
    '/prints': ('Prints', 'Eight frames available as prints this season.', PHOTOS[18:26], False),
}


def gallery_page(path):
    title, lead, photos, with_clips = GALLERIES[path]
    figures = ''.join(
        f'<figure><a href="/photos/{name}.jpg"><img src="/photos/{name}-640.jpg" alt="{caption}" width="640" height="427"></a>'
        f'<figcaption>{caption}</figcaption></figure>' for _id, name, caption in photos)
    clips = ''.join(
        f'<figure><video src="/videos/{name}.mp4" preload="metadata" muted playsinline></video><figcaption>{caption}</figcaption></figure>'
        for name, caption in (('harbour-timelapse', 'Harbour timelapse'), ('mountain-pass', 'Mountain pass'))) if with_clips else ''
    return f'''<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Northlight — {title}</title>
<style>{PAGE_STYLE}</style></head><body>{HEADER}
<main><h1>{title}</h1><p class="lead">{lead}</p>
<div class="grid">{figures}{clips}</div></main></body></html>'''


def film_page():
    return f'''<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Northlight — A Slow Summer (short film)</title>
<style>{PAGE_STYLE}</style></head><body>
{HEADER}
<main class="film"><h1>A Slow Summer</h1><p class="lead">A short film, 1 min 36 s.</p>
<video id="player" controls muted playsinline poster="/photos/alpine-ridge-640.jpg"><source src="/stream/master.m3u8" type="application/vnd.apple.mpegurl"></video>
</main></body></html>'''


def compose_popup_page():
    return f'''<!doctype html><html lang="en"><head><meta charset="utf-8"><title>AnyDownload</title><style>
html, body {{ margin: 0; height: 100%; overflow: hidden; background: #e9e6e1; font: 13px/1 -apple-system, "Segoe UI", sans-serif; }}
.bar {{ display: flex; align-items: center; gap: 10px; height: 46px; padding: 0 14px; box-sizing: border-box; background: #f3f1ee; border-bottom: 1px solid #d2cec7; }}
.dot {{ width: 12px; height: 12px; border-radius: 50%; background: #cfcac2; }}
.address {{ flex: 1; margin: 0 14px; padding: 8px 14px; border-radius: 8px; background: #fff; color: #4b5563; border: 1px solid #dcd8d1; }}
.tool {{ width: 30px; height: 30px; border-radius: 7px; display: grid; place-items: center; background: #e4d5cf; outline: 2px solid #c4532d; }}
.tool img {{ width: 20px; height: 20px; }}
.site {{ display: block; width: 1280px; height: 754px; }}
.popup {{ position: absolute; top: 52px; right: 10px; width: 780px; height: 600px; border-radius: 10px; overflow: hidden;
  box-shadow: 0 0 0 1px rgba(20, 24, 31, .16), 0 22px 60px rgba(20, 24, 31, .38); }}
.popup img {{ display: block; width: 780px; height: 600px; }}
.shade {{ position: absolute; inset: 46px 0 0 0; background: rgba(20, 24, 31, .16); }}
</style></head><body>
<div class="bar"><span class="dot"></span><span class="dot"></span><span class="dot"></span><span class="address">{HOST}</span>
<span class="tool"><img src="/shot/icon.png" alt=""></span></div>
<img class="site" src="/shot/part-site.png" alt=""><div class="shade"></div>
<div class="popup"><img src="/shot/part-popup.png" alt=""></div></body></html>'''


def compose_social_page():
    return '''<!doctype html><html lang="en"><head><meta charset="utf-8"><title>AnyDownload</title><style>
html, body { margin: 0; width: 1280px; height: 640px; overflow: hidden; background: #f6f3ee; color: #1c2430;
  font-family: -apple-system, "Segoe UI", Helvetica, Arial, sans-serif; }
.copy { position: absolute; left: 72px; top: 0; bottom: 0; width: 470px; display: flex; flex-direction: column; justify-content: center; }
.brand { display: flex; align-items: center; gap: 16px; font-size: 34px; font-weight: 700; letter-spacing: -.01em; }
.brand img { width: 64px; height: 64px; }
h1 { margin: 34px 0 18px; font-size: 50px; line-height: 1.08; letter-spacing: -.025em; font-weight: 750; }
p { margin: 0; font-size: 23px; line-height: 1.4; color: #4b5563; }
.tags { display: flex; flex-wrap: wrap; gap: 9px; margin-top: 30px; }
.tags span { padding: 7px 13px; border-radius: 999px; background: #f4dfd6; color: #a8431f; font-size: 17px; font-weight: 600; }
.window { position: absolute; left: 600px; top: 92px; width: 1040px; height: 650px; border-radius: 14px; overflow: hidden;
  box-shadow: 0 0 0 1px rgba(20, 24, 31, .14), 0 30px 80px rgba(20, 24, 31, .28); }
.window img { display: block; width: 1040px; height: 650px; }
</style></head><body>
<div class="copy"><div class="brand"><img src="/shot/icon.png" alt="">AnyDownload</div>
<h1>Every photo and<br>video on a page,<br>in one click</h1>
<p>A media downloader for Firefox.</p>
<div class="tags"><span>Images</span><span>Video</span><span>HLS &amp; DASH</span><span>ZIP</span><span>Trackers</span></div></div>
<div class="window"><img src="/shot/01-media-manager.png" alt=""></div></body></html>'''


def make_handler(cache, state):
    types = {'.jpg': 'image/jpeg', '.mp4': 'video/mp4', '.m3u8': 'application/vnd.apple.mpegurl', '.ts': 'video/mp2t'}

    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'

        def log_message(self, *_args):
            pass

        def do_HEAD(self):
            self.do_GET()

        def do_GET(self):
            # Firefox reaches this server as a proxy, so the request line
            # carries the whole address.
            path = urllib.parse.urlsplit(self.path).path
            body, kind = None, 'text/html; charset=utf-8'
            if path in GALLERIES:
                body = gallery_page(path).encode()
            elif path == '/film':
                body = film_page().encode()
            elif path == '/compose/popup':
                body = compose_popup_page().encode()
            elif path == '/compose/social':
                body = compose_social_page().encode()
            elif path == '/shot/icon.png':
                body, kind = (ROOT / 'extension/icons/image-downloader-illustrated-v2-96.png').read_bytes(), 'image/png'
            elif path.startswith('/shot/') and '/' not in path[6:] and (state['captures'] / path[6:]).is_file():
                body, kind = (state['captures'] / path[6:]).read_bytes(), 'image/png'
            else:
                folder, _, name = path.lstrip('/').partition('/')
                file = {'photos': cache, 'videos': cache, 'stream': cache / 'stream'}.get(folder)
                file = file / name if file and name and '/' not in name else None
                if file and file.is_file():
                    body, kind = file.read_bytes(), types.get(file.suffix, 'application/octet-stream')
            if body is None:
                self.send_response(404)
                self.send_header('Content-Length', '0')
                self.end_headers()
                return
            start, end = 0, len(body) - 1
            requested = self.headers.get('Range', '')
            if requested.startswith('bytes='):
                first, _, last = requested[6:].partition('-')
                start = int(first or 0)
                end = min(int(last), end) if last else end
                self.send_response(206)
                self.send_header('Content-Range', f'bytes {start}-{end}/{len(body)}')
            else:
                self.send_response(200)
            self.send_header('Content-Type', kind)
            self.send_header('Accept-Ranges', 'bytes')
            self.send_header('Content-Length', str(end - start + 1))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            if self.command != 'HEAD':
                # A limit in bytes per second keeps downloads in progress long
                # enough to be photographed.
                limited = path.startswith(('/stream/', '/videos/')) or (path.startswith('/photos/') and '-640' not in path)
                limit = state.get('limit') if limited else 0
                try:
                    if not limit:
                        self.wfile.write(body[start:end + 1])
                        return
                    for offset in range(start, end + 1, 16384):
                        self.wfile.write(body[offset:min(offset + 16384, end + 1)])
                        time.sleep(16384 / limit)
                except OSError:
                    pass
    return Handler


class Studio:
    def __init__(self, driver, uuid, out, captures):
        self.driver = driver
        self.uuid = uuid
        self.out = out
        self.captures = captures

    def page(self, path):
        return f'moz-extension://{self.uuid}/{path}'

    def js(self, script, *args):
        self.driver.context('content')
        return self.driver.async_execute(script, *args)

    def click(self, selector):
        # A real click: Firefox only lets a user action ask for permissions.
        self.driver.context('content')
        element = self.driver.command('WebDriver:FindElement', {'using': 'css selector', 'value': selector})
        self.driver.command('WebDriver:ElementClick', {'id': next(iter(element.values()))})
        time.sleep(.6)

    def resize(self, width, height):
        driver = self.driver
        driver.context('content')
        for _ in range(3):
            inner = driver.execute('return [innerWidth, innerHeight];')
            if inner == [width, height]:
                return
            rect = driver.command('WebDriver:GetWindowRect')
            driver.command('WebDriver:SetWindowRect', {'width': rect['width'] + width - inner[0], 'height': rect['height'] + height - inner[1]})
            time.sleep(.3)
        raise RuntimeError(f'Could not size the page to {width}x{height}: {inner}')

    def settle(self):
        self.js('''
          await document.fonts.ready;
          const pending = [...document.images].filter((image) => !image.complete);
          await Promise.race([
            Promise.all(pending.map((image) => new Promise((resolve) => { image.onload = image.onerror = resolve; }))),
            new Promise((resolve) => setTimeout(resolve, 8000))
          ]);
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          return true;''')
        time.sleep(.4)

    def shot(self, name, publish=None):
        """Capture the page. With publish=(width, height) also write NAME.jpg to the output directory."""
        self.settle()
        self.driver.context('content')
        data = self.driver.command('WebDriver:TakeScreenshot', {'id': None, 'full': False, 'scroll': False})
        capture = self.captures / f'{name}.png'
        capture.write_bytes(base64.b64decode(data))
        if publish:
            target = self.out / f'{name}.jpg'
            run(['ffmpeg', '-y', '-loglevel', 'error', '-i', capture, '-vf', f'scale={publish[0]}:{publish[1]}:flags=lanczos',
                 '-q:v', '2', '-pix_fmt', 'yuvj444p', target])
            print(f'  saved {target.relative_to(ROOT) if target.is_relative_to(ROOT) else target}', flush=True)

    def open_source(self, path):
        tab = self.js('''
          const tab = await browser.tabs.create({url: arguments[0], active: false});
          for (let tries = 0; tries < 200; tries++) {
            if ((await browser.tabs.get(tab.id)).status === 'complete') return tab;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          throw new Error('The demo page did not load');''', SITE + path)
        self.driver.context('chrome')
        self.driver.execute('''
          const extension = WebExtensionPolicy.getByID(arguments[0]).extension;
          extension.tabManager.addActiveTabPermission(extension.tabManager.get(arguments[1]).nativeTab);
          return true;''', ADDON_ID, tab['id'])
        self.driver.context('content')
        return tab


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--firefox', default='/Applications/Firefox.app/Contents/MacOS/firefox')
    parser.add_argument('--out', default=str(ROOT / 'docs/screenshots'))
    parser.add_argument('--only', help='take only the screenshot with this name')
    parser.add_argument('--locale', default='en-US')
    args = parser.parse_args()
    if not shutil.which('ffmpeg'):
        sys.exit('ffmpeg is required')
    cache = Path(tempfile.gettempdir()) / 'anydownload-screenshot-media'
    print('Preparing demo photos and videos…', flush=True)
    fetch_photos(cache)
    make_videos(cache)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    state = {'limit': 0}
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), make_handler(cache, state))
    server.handle_error = lambda *_args: None
    threading.Thread(target=server.serve_forever, daemon=True).start()
    port = server.server_address[1]

    popen = subprocess.Popen

    def headless(arguments, *rest, **keywords):
        if arguments and str(arguments[0]) == args.firefox:
            arguments = list(arguments) + ['--headless']
        return popen(arguments, *rest, **keywords)
    bench.subprocess.Popen = headless

    work = Path(tempfile.mkdtemp(prefix='anydownload-screenshots-'))
    extension = work / 'extension'
    shutil.copytree(ROOT / 'extension', extension, ignore=shutil.ignore_patterns('*.zip', '*.xpi', '.*', 'node_modules'))
    driver = bench.Firefox(args.firefox, work / 'firefox', 2881)
    try:
        driver.context('chrome')
        driver.execute('''
          Services.prefs.setCharPref("intl.locale.requested", arguments[0]);
          Services.prefs.setCharPref("layout.css.devPixelsPerPx", arguments[1]);
          Services.prefs.setIntPref("ui.systemUsesDarkTheme", 0);
          Services.prefs.setIntPref("layout.css.prefers-color-scheme.content-override", 1);
          // Every address under the demo host is answered by the local server.
          Services.prefs.setCharPref("network.proxy.http", "127.0.0.1");
          Services.prefs.setIntPref("network.proxy.http_port", arguments[2]);
          Services.prefs.setCharPref("network.proxy.no_proxies_on", "");
          Services.prefs.setBoolPref("network.proxy.allow_hijacking_localhost", true);
          Services.prefs.setIntPref("network.proxy.type", 1);
          Services.prefs.setBoolPref("dom.security.https_first", false);
          // Extension pages are secure, so they refuse plain http media from
          // any host that is not trusted like a local one.
          Services.prefs.setCharPref("dom.securecontext.allowlist", arguments[3]);
          return true;''', args.locale, str(SCALE), port, HOST)
        driver.command('Addon:Install', {'path': str(extension), 'temporary': True, 'allowPrivateBrowsing': True})
        uuid = driver.execute('return JSON.parse(Services.prefs.getStringPref("extensions.webextensions.uuids"))[arguments[0]];', ADDON_ID)
        driver.async_execute('''
          const {ExtensionPermissions} = ChromeUtils.importESModule('resource://gre/modules/ExtensionPermissions.sys.mjs');
          const extension = WebExtensionPolicy.getByID(arguments[0]).extension;
          await ExtensionPermissions.add(arguments[0], {permissions: [], origins: [arguments[1] + '/*']}, extension);
          return true;''', ADDON_ID, SITE)
        state['captures'] = work / 'captures'
        state['captures'].mkdir()
        studio = Studio(driver, uuid, out, state['captures'])
        driver.navigate(studio.page('history/history.html'))
        studio.resize(WIDTH, HEIGHT)
        scenes = {name: function for name, function in globals().items() if name.startswith('scene_')}
        for name, scene in scenes.items():
            label = name[len('scene_'):].replace('_', '-')
            if args.only and args.only not in label:
                continue
            print(label, flush=True)
            scene(studio, state)
    finally:
        driver.close()
        server.shutdown()
        shutil.rmtree(work, ignore_errors=True)


CLICK = 'document.getElementById(arguments[0]).click(); await new Promise((resolve) => setTimeout(resolve, 600)); return true;'
FRAME_TEXT = 'const frame = document.getElementById("workspace-frame"); return frame && frame.contentDocument && frame.contentDocument.body ? frame.contentDocument.body.innerText : "";'


def open_manager(studio, path='/'):
    # Tabs are opened through the extension's own API.
    studio.driver.navigate(studio.page('history/history.html'))
    tab = studio.open_source(path)
    studio.driver.navigate(studio.page(f'popup/popup.html?sourceTabId={tab["id"]}'))
    studio.driver.wait('return document.querySelectorAll("#image-list > *").length >= 8;')
    # Sizes are read from the files in the background.
    studio.driver.wait('return [...document.querySelectorAll("#image-list .image-meta")].slice(0, 12).every((node) => /\\d ×/.test(node.textContent));', timeout=30)
    return tab


def scene_01_media_manager(studio, _state):
    open_manager(studio)
    studio.shot('01-media-manager', PUBLISH)


def scene_02_popup(studio, _state):
    open_manager(studio)
    studio.resize(780, 600)
    studio.shot('part-popup')
    studio.resize(WIDTH, HEIGHT - 46)
    studio.driver.navigate(SITE + '/')
    studio.shot('part-site')
    studio.resize(WIDTH, HEIGHT)
    studio.driver.navigate(SITE + '/compose/popup')
    studio.shot('02-popup', PUBLISH)


def scene_03_preview(studio, _state):
    open_manager(studio)
    studio.js('''
      document.querySelectorAll("#image-list .row-action-button.preview")[6].click();
      const stage = document.getElementById("media-preview-stage");
      for (let tries = 0; tries < 100 && stage.getAttribute("aria-busy") !== "false"; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      document.activeElement.blur();
      return true;''')
    studio.shot('03-preview', PUBLISH)


def scene_04_filters(studio, _state):
    open_manager(studio)
    saved = studio.js('return (await browser.storage.local.get("smartFilters")).smartFilters || null;')
    studio.js(CLICK, 'smart-filters-button')
    studio.js('''
      const set = (id, value) => {
        const input = document.getElementById(id);
        input.value = value;
        input.dispatchEvent(new Event("input", {bubbles: true}));
        input.dispatchEvent(new Event("change", {bubbles: true}));
      };
      set("min-width-input", "1920");
      set("orientation-filter-select", "landscape");
      await new Promise((resolve) => setTimeout(resolve, 800));
      document.getElementById("select-all-button").click();
      await new Promise((resolve) => setTimeout(resolve, 400));
      document.activeElement.blur();
      return true;''')
    studio.shot('04-filters', PUBLISH)
    # Filters are remembered; put back what the next scene expects.
    studio.js('''
      if (arguments[0]) await browser.storage.local.set({smartFilters: arguments[0]});
      else await browser.storage.local.remove("smartFilters");
      return true;''', saved)


def scene_05_streaming_video(studio, state):
    open_manager(studio)
    film = studio.open_source('/film')
    before = set(studio.driver.command('WebDriver:GetWindowHandles'))
    studio.js('''
      return await AnyDownloadStreamLauncher.openStreamPage({
        tabId: arguments[0].id, windowId: arguments[0].windowId, incognito: false,
        pageUrl: arguments[1], pageTitle: arguments[0].title, folder: "Website media/northlight.example"});''', film, SITE + '/film')
    handle = None
    for _ in range(100):
        new = [item for item in studio.driver.command('WebDriver:GetWindowHandles') if item not in before]
        if new:
            handle = new[0]
            break
        time.sleep(.1)
    original = studio.driver.command('WebDriver:GetWindowHandle')
    studio.driver.command('WebDriver:SwitchToWindow', {'handle': handle})
    studio.driver.wait('return document.querySelector("#sources-list .primary-button") && !document.querySelector("#sources-list .primary-button").disabled;')
    state['limit'] = 900000
    studio.driver.execute('document.querySelector("#sources-list .primary-button").click();')
    studio.driver.wait('return Number(document.getElementById("parts-done").textContent) >= 9;', timeout=120)
    studio.shot('05-streaming-video', PUBLISH)
    state['limit'] = 0
    studio.driver.execute('document.getElementById("cancel-button").click();')
    time.sleep(1.5)
    studio.driver.command('WebDriver:CloseWindow')
    studio.driver.command('WebDriver:SwitchToWindow', {'handle': original})


def scene_06_trackers(studio, _state):
    for path, interval, action, first in (('/prints', '1440', 'notify', False), ('/autumn', '360', 'download', False), ('/', '60', 'review', True)):
        open_manager(studio, path)
        studio.js(CLICK, 'collection-actions-button')
        studio.js(CLICK, 'tracker-button')
        studio.js('''
          const set = (id, value) => {
            const input = document.getElementById(id);
            input.value = value;
            input.dispatchEvent(new Event("change", {bubbles: true}));
          };
          set("tracker-interval-select", arguments[0]);
          set("tracker-action-select", arguments[1]);
          if (arguments[2]) document.getElementById("tracker-download-initial-input").click();
          return true;''', interval, action, first)
        studio.click('#tracker-save-button')
        studio.driver.wait('return /Active|Tracking|Next check|Paused/i.test(document.getElementById("tracker-state-label").textContent + document.getElementById("tracker-status").textContent);', timeout=30)
        time.sleep(1.5)
    studio.js('document.getElementById("tracker-panel").hidePopover(); return true;')
    studio.js(CLICK, 'tracking-dashboard-button')
    time.sleep(3)
    studio.shot('06-trackers', PUBLISH)


def scene_07_downloads(studio, state):
    open_manager(studio)
    state['limit'] = 260000
    studio.js(CLICK, 'select-all-button')
    studio.click('#download-button')
    studio.js(CLICK, 'history-button')
    studio.driver.wait('const text = (() => {' + FRAME_TEXT + '})(); return /\\b[5-7] \\/ \\d+ complete/.test(text);', timeout=120)
    studio.shot('07-downloads', PUBLISH)
    state['limit'] = 0
    time.sleep(3)


def scene_08_social_preview(studio, state):
    if not (studio.captures / '01-media-manager.png').exists():
        scene_01_media_manager(studio, state)
    studio.resize(1280, 640)
    studio.driver.navigate(SITE + '/compose/social')
    studio.shot('social-preview', (1280, 640))
    studio.resize(WIDTH, HEIGHT)


if __name__ == '__main__':
    main()
