#!/usr/bin/env python3
"""Check streaming-video downloads in a real Firefox against local streams.

Generates small HLS and DASH streams with ffmpeg, serves them from a loopback
fixture server, loads the extension into a disposable Firefox profile and
drives the Streaming video page: detection, quality choice, download, private
windows, cancellation, DRM/live refusal and scratch-file cleanup. Nothing
outside 127.0.0.1 is contacted.

Usage: python3 scripts/stream-firefox-check.py [--firefox PATH] [--visible] [--keep]
Requires Python 3.9+, ffmpeg/ffprobe and desktop Firefox.
"""
import argparse
import http.server
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time

ROOT = Path(__file__).resolve().parents[1]
ADDON_ID = 'page-image-downloader@local.invalid'
FOLDER = 'stream-check'

spec = importlib.util.spec_from_file_location('anydownload_bench', ROOT / 'scripts/benchmark-firefox.py')
bench = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bench)


def run(args, cwd):
    result = subprocess.run(args, cwd=cwd, capture_output=True, text=True)
    if result.returncode:
        raise RuntimeError(f"{' '.join(args[:3])}… failed:\n{result.stderr[-2000:]}")


def make_fixtures(directory):
    """Six seconds of test video in every packaging the downloader supports."""
    source = ['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25',
              '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-t', '6']
    encode = ['-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-keyint_min', '25', '-sc_threshold', '0',
              '-pix_fmt', 'yuv420p', '-b:v', '300k', '-c:a', 'aac', '-b:a', '64k', '-ac', '2']
    hls = ['-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod']
    ffmpeg = ['ffmpeg', '-loglevel', 'error', '-y']
    for name in ('ts', 'sep', 'aes', 'dash', 'slow', 'stall', 'bad', 'odd'):
        (directory / name).mkdir()
    run(ffmpeg + source + encode + hls + ['-hls_segment_filename', 'ts/seg%03d.ts', 'ts/index.m3u8'], directory)
    run(ffmpeg + source + encode + ['-map', '0:v', '-map', '1:a'] + hls + [
        '-hls_segment_type', 'fmp4', '-var_stream_map', 'v:0,agroup:aud a:0,agroup:aud,default:yes',
        '-master_pl_name', 'master.m3u8', '-hls_segment_filename', 'sep/s%v_%03d.m4s',
        '-hls_fmp4_init_filename', 'init_%v.mp4', 'sep/s%v.m3u8'], directory)
    (directory / 'aes/key.bin').write_bytes(os.urandom(16))
    (directory / 'aes/keyinfo').write_text(f"key.bin\n{directory / 'aes/key.bin'}\n")
    run(ffmpeg + source + encode + hls + ['-hls_key_info_file', 'aes/keyinfo',
                                           '-hls_segment_filename', 'aes/seg%03d.ts', 'aes/index.m3u8'], directory)
    run(ffmpeg + source + encode + ['-map', '0:v', '-map', '1:a', '-f', 'dash', '-seg_duration', '2',
                                    '-use_template', '1', '-use_timeline', '1', 'dash/manifest.mpd'], directory)
    # /slow/ repeats the TS playlist; the server delays each of its segments.
    segments = [line for line in (directory / 'ts/index.m3u8').read_text().splitlines() if line and not line.startswith('#')]
    slow = ['#EXTM3U', '#EXT-X-TARGETDURATION:2']
    for index in range(40):
        slow += ['#EXTINF:2,', f'../slowseg/{segments[index % len(segments)]}?n={index}']
    (directory / 'slow/index.m3u8').write_text('\n'.join(slow + ['#EXT-X-ENDLIST', '']))
    # /stall/ is the TS stream again; the server holds back all but its first
    # segment for longer than Firefox lets an idle background page live.
    stalled = []
    for line in (directory / 'ts/index.m3u8').read_text().splitlines():
        stalled.append(f'../stallseg/{line}?n={len([item for item in stalled if not item.startswith("#")])}'
                       if line and not line.startswith('#') else line)
    (directory / 'stall/index.m3u8').write_text('\n'.join(stalled + ['']))
    (directory / 'bad/drm.m3u8').write_text(
        '#EXTM3U\n#EXT-X-TARGETDURATION:2\n'
        '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key",KEYFORMAT="com.apple.streamingkeydelivery"\n'
        '#EXTINF:2,\n../ts/seg000.ts\n#EXT-X-ENDLIST\n')
    (directory / 'bad/live.m3u8').write_text('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n../ts/seg000.ts\n')
    make_odd_fixtures(directory, ffmpeg, source, encode)


def make_odd_fixtures(directory, ffmpeg, source, encode):
    """Streams whose parts are not all alike or do not fit together exactly."""
    def playlist(name, lines):
        (directory / 'odd' / name).write_text('\n'.join(['#EXTM3U', '#EXT-X-TARGETDURATION:2', *lines, '#EXT-X-ENDLIST', '']))

    # A silent opening before the stream: one part, and more parts than are
    # loaded ahead.
    run(ffmpeg + source + ['-t', '2', '-map', '0:v'] + encode[:14] + ['-f', 'mpegts', 'odd/silent.ts'], directory)
    stream = ['#EXTINF:2,\n../ts/seg000.ts', '#EXTINF:2,\n../ts/seg001.ts', '#EXTINF:2,\n../ts/seg002.ts']
    for name, count in (('late.m3u8', 1), ('later.m3u8', 20)):
        playlist(name, [f'#EXTINF:2,\nsilent.ts?n={index}\n#EXT-X-DISCONTINUITY' for index in range(count)] + stream)
    # Parts that were encoded one by one overlap by the lead-in of their sound.
    for index in range(3):
        run(ffmpeg + source + encode + ['-t', '2', '-muxdelay', '0', '-output_ts_offset', str(10 + index * 2),
                                        '-f', 'mpegts', f'odd/own{index}.ts'], directory)
    playlist('own.m3u8', [f'#EXTINF:2,\nown{index}.ts' for index in range(3)])
    # Packed audio: an ID3 tag in front of each part says when it starts.
    run(ffmpeg + source + encode + ['-map', '1:a', '-f', 'adts', 'odd/all.aac'], directory)
    data, frames = (directory / 'odd/all.aac').read_bytes(), []
    while data:
        size = (data[3] & 3) << 11 | data[4] << 3 | data[5] >> 5
        frames.append(data[:size])
        data = data[size:]
    parts = []
    for start in range(0, len(frames), 86):
        clock = b'com.apple.streaming.transportStreamTimestamp\0' + round((1.4 + start * 1024 / 44100) * 90000).to_bytes(8, 'big')
        tag = b'ID3\4\0\0' + bytes([0, 0, 0, len(clock) + 10]) + b'PRIV' + bytes([0, 0, 0, len(clock), 0, 0]) + clock
        parts.append(f'#EXTINF:2,\npacked{len(parts)}.aac')
        (directory / 'odd' / parts[-1].split('\n')[1]).write_bytes(tag + b''.join(frames[start:start + 86]))
    playlist('audio.m3u8', parts)
    run(ffmpeg + source + encode[:14] + ['-map', '0:v', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod',
                                         '-hls_segment_filename', 'odd/video%d.ts', 'odd/video.m3u8'], directory)
    (directory / 'odd/packed.m3u8').write_text(
        '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",DEFAULT=YES,URI="audio.m3u8"\n'
        '#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=320x180,AUDIO="a"\nvideo.m3u8\n')


PLAYER = b'''<!doctype html><meta charset="utf-8"><title>Stream fixture: caf\xc3\xa9 / "video"</title>
<video controls width="320"><source src="/dash/manifest.mpd" type="application/dash+xml"></video>
<a href="/aes/index.m3u8">encrypted</a> <a href="/bad/drm.m3u8">protected</a> <a href="/bad/live.m3u8">live</a>
<script>
  // A Media Source player shows only a blob: URL; its manifest request is
  // visible to the extension through Resource Timing.
  fetch("/sep/master.m3u8").then(() => fetch("/guarded/ts/index.m3u8")).then(() => { document.title += " ready"; });
</script>'''

# Plain pages a site extractor has to read: nothing here is requested by
# script, so only the video engine (yt-dlp's generic extractor) finds them.
WATCH = {
    '/watch-hls.html': b'<!doctype html><meta charset="utf-8"><title>Engine fixture HLS ready</title>'
                       b'<video controls src="/sep/master.m3u8"></video>',
    '/watch-dash.html': b'<!doctype html><meta charset="utf-8"><title>Engine fixture DASH ready</title>'
                        b'<video controls><source src="/dash/manifest.mpd" type="application/dash+xml"></video>',
}

# Pages whose video the media manager offers as a card: named by og:title,
# with a poster, playing one stream.
FILM = {
    '/film.html': b'<!doctype html><meta charset="utf-8"><title>Film fixture ready</title>'
                  b'<meta property="og:title" content="Fixture film"><meta property="og:image" content="/poster.svg">'
                  b'<video controls src="/stall/index.m3u8"></video>',
    '/film-slow.html': b'<!doctype html><meta charset="utf-8"><title>Slow film fixture ready</title>'
                       b'<video controls src="/slow/index.m3u8"></video>',
}
POSTER = b'<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#246"/></svg>'
STALL_SECONDS = 36

# The manifest is requested by a worker, so the page's own Resource Timing
# never lists it: only network detection can find this stream.
WORKER_PAGE = b'''<!doctype html><meta charset="utf-8"><title>Worker fixture</title>
<script>
  const worker = new Worker("/worker.js");
  worker.onmessage = () => { document.title += " ready"; };
</script>'''
WORKER_SCRIPT = b'fetch("/ts/index.m3u8?from=worker").then(() => postMessage("done"));'

TYPES = {'.m3u8': 'application/vnd.apple.mpegurl', '.mpd': 'application/dash+xml', '.ts': 'video/mp2t',
         '.m4s': 'video/iso.segment', '.mp4': 'video/mp4', '.bin': 'application/octet-stream'}


def make_handler(directory, log):
    stall = {'until': None}

    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'

        def log_message(self, *_args):
            pass

        def reply(self, status, body=b'', content_type='text/plain', headers=None):
            self.send_response(status)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            for name, value in (headers or {}).items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            path = self.path.split('?', 1)[0]
            log.append({'path': path, 'referer': self.headers.get('Referer'), 'cookie': self.headers.get('Cookie'),
                        'range': self.headers.get('Range'), 'at': time.monotonic()})
            if path == '/player.html':
                return self.reply(200, PLAYER, 'text/html')
            if path in ('/watch-hls.html', '/watch-dash.html'):
                return self.reply(200, WATCH[path], 'text/html')
            if path in FILM:
                return self.reply(200, FILM[path], 'text/html')
            if path == '/poster.svg':
                return self.reply(200, POSTER, 'image/svg+xml')
            if path == '/worker-player.html':
                return self.reply(200, WORKER_PAGE, 'text/html')
            if path == '/worker.js':
                return self.reply(200, WORKER_SCRIPT, 'text/javascript')
            if path == '/login':
                return self.reply(200, b'<title>login</title>signed in', 'text/html', {'Set-Cookie': 'session=fixture; Path=/'})
            if path.startswith('/guarded/'):
                # Needs both the site's cookie and a Referer from the site.
                if 'session=fixture' not in (self.headers.get('Cookie') or '') or '127.0.0.1' not in (self.headers.get('Referer') or ''):
                    return self.reply(403, b'forbidden')
                path = path[len('/guarded'):]
            if path.startswith('/stallseg/'):
                if not self.path.endswith('?n=0'):
                    if stall['until'] is None:
                        stall['until'] = time.monotonic() + STALL_SECONDS
                    time.sleep(max(0, stall['until'] - time.monotonic()))
                path = '/ts/' + path[len('/stallseg/'):]
            if path.startswith('/slowseg/'):
                time.sleep(0.35)
                path = '/ts/' + path[len('/slowseg/'):]
            file = (directory / path.lstrip('/')).resolve()
            if directory.resolve() not in file.parents or not file.is_file():
                return self.reply(404, b'not found')
            data = file.read_bytes()
            content_type = TYPES.get(file.suffix, 'application/octet-stream')
            match = re.fullmatch(r'bytes=(\d+)-(\d*)', self.headers.get('Range') or '')
            if match:
                start = int(match.group(1))
                end = min(len(data) - 1, int(match.group(2)) if match.group(2) else len(data) - 1)
                return self.reply(206, data[start:end + 1], content_type,
                                  {'Content-Range': f'bytes {start}-{end}/{len(data)}'})
            return self.reply(200, data, content_type)
    return Handler


def probe(file):
    result = subprocess.run(['ffprobe', '-v', 'error', '-count_packets', '-show_entries',
                             'format=duration:stream=codec_name,nb_read_packets', '-of', 'json', str(file)],
                            capture_output=True, text=True, check=True)
    parsed = json.loads(result.stdout)
    decode = subprocess.run(['ffmpeg', '-v', 'error', '-i', str(file), '-f', 'null', '-'], capture_output=True, text=True)
    sound = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'a', '-show_entries', 'packet=pts_time,dts_time', '-of', 'json', str(file)],
                           capture_output=True, text=True, check=True)
    return {
            # How far the decode times of the sound are from when it is heard.
            'soundLag': max([abs(float(packet['pts_time']) - float(packet['dts_time'])) for packet in json.loads(sound.stdout)['packets']] or [0]),
            'duration': float(parsed['format']['duration']),
            'streams': {stream['codec_name']: int(stream['nb_read_packets']) for stream in parsed['streams']},
            'decodeErrors': decode.stderr.strip()}


SOURCES = '''return Array.from(document.querySelectorAll("#sources-list > li"), (item, index) => ({
  index, title: item.querySelector(".stream-title").textContent, detail: item.dataset.url || "", hidden: item.hidden,
  status: item.querySelector(".stream-status").textContent, failed: item.classList.contains("failed"),
  options: Array.from(item.querySelectorAll("select option"), option => option.textContent),
  canDownload: !item.querySelector(".primary-button").hidden,
  needsAccess: Array.from(item.querySelectorAll(".quiet-button")).some(button => !button.hidden && button.textContent === "Allow access")
}));'''


CARDS = '''return Array.from(document.querySelectorAll("#stream-cards-list > li"), item => ({
  mode: item.dataset.mode, title: item.querySelector(".stream-card-title").textContent,
  meta: item.querySelector(".stream-card-meta").textContent, status: item.querySelector(".stream-card-status").textContent,
  poster: Boolean(item.querySelector(".stream-card-thumb img")),
  options: Array.from(item.querySelectorAll("select option"), option => option.textContent),
  buttons: Array.from(item.querySelectorAll("button")).filter(button => !button.hidden).map(button => button.textContent),
  progress: item.querySelector("progress").hidden ? null : item.querySelector("progress").value
}));'''
CARD_CLICK = '''Array.from(document.querySelector("#stream-cards-list > li").querySelectorAll("button"))
  .find(button => !button.hidden && button.textContent === arguments[0]).click();'''


class Check:
    def __init__(self, driver, origin, downloads, uuid):
        self.driver = driver
        self.origin = origin
        self.downloads = downloads
        self.uuid = uuid
        self.results = []

    def ok(self, name, condition, detail=''):
        self.results.append((name, bool(condition), detail))
        print(('  ok   ' if condition else '  FAIL ') + name + (f' — {detail}' if detail and not condition else ''), flush=True)

    def handles(self):
        return self.driver.command('WebDriver:GetWindowHandles')

    def switch(self, handle):
        self.driver.command('WebDriver:SwitchToWindow', {'handle': handle})

    def open_source_tab(self, window_id=None, page='/player.html'):
        script = '''
          const properties = {url: arguments[0] + arguments[2], active: false};
          if (arguments[1] !== null) properties.windowId = arguments[1];
          const tab = await browser.tabs.create(properties);
          for (let tries = 0; tries < 200; tries++) {
            const current = await browser.tabs.get(tab.id);
            // Without a host permission Firefox hides the tab's title.
            const ready = current.title === undefined ? tries > 30 : /ready$/.test(current.title);
            if (current.status === "complete" && ready) return {id: current.id, windowId: current.windowId, title: current.title || ""};
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          throw new Error("The fixture page did not finish loading");'''
        return self.driver.async_execute(script, self.origin, window_id, page)

    def open_stream_page(self, tab, incognito, page='/player.html'):
        before = set(self.handles())
        opened = self.driver.async_execute('''
          return await AnyDownloadStreamLauncher.openStreamPage({
            tabId: arguments[0], windowId: arguments[1], incognito: arguments[2],
            pageUrl: arguments[3] + arguments[6], pageTitle: arguments[4], folder: arguments[5]});''',
            tab['id'], tab['windowId'], incognito, self.origin, tab['title'], FOLDER, page)
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            new = [handle for handle in self.handles() if handle not in before]
            if new:
                self.switch(new[0])
                self.driver.wait('return document.readyState === "complete" && location.pathname.endsWith("/stream/stream.html");')
                return opened, new[0]
            time.sleep(.1)
        raise RuntimeError('The Streaming video page did not open')

    def wait_sources(self, count):
        deadline = time.monotonic() + 30
        sources = []
        while time.monotonic() < deadline:
            sources = self.driver.execute(SOURCES)
            if len(sources) >= count and all(source['canDownload'] or source['failed'] or source['needsAccess'] for source in sources):
                return sources
            time.sleep(.1)
        raise RuntimeError(f'Sources did not settle: {sources}')

    def download(self, index, option=None, timeout=90):
        self.driver.execute('''
          const item = document.querySelectorAll("#sources-list > li")[arguments[0]];
          if (arguments[1] !== null) item.querySelector("select").value = String(arguments[1]);
          item.querySelector(".primary-button").click();''', index, option)
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            state = self.driver.execute('''return {heading: document.getElementById("status-heading").textContent,
              description: document.getElementById("progress-description").textContent,
              busy: !document.getElementById("cancel-button").hidden,
              parts: document.getElementById("job-progress").value + "/" + document.getElementById("job-progress").max,
              results: Array.from(document.querySelectorAll("#downloads-list > li"), item => ({text: item.textContent, complete: item.classList.contains("complete")}))};''')
            if not state['busy'] and state['heading'] not in ('Preparing…', 'Downloading…', 'Saving…'):
                return state
            time.sleep(.1)
        raise RuntimeError('The download did not finish')

    def jobs(self, incognito=False):
        return self.driver.async_execute(
            'return (await browser.runtime.sendMessage({type: "STREAM_JOB", action: "list", incognito: arguments[0]})).jobs;',
            incognito)

    def open_extension_tab(self, path):
        before = set(self.handles())
        self.driver.async_execute('await browser.tabs.create({url: browser.runtime.getURL(arguments[0]), active: true}); return true;', path)
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            new = [handle for handle in self.handles() if handle not in before]
            if new:
                self.switch(new[0])
                self.driver.wait(f'return document.readyState === "complete" && location.pathname.endsWith("/{path.split("?")[0]}");')
                return new[0]
            time.sleep(.1)
        raise RuntimeError(f'{path} did not open')

    def open_manager(self, tab, window_id=None):
        """The media manager for a source tab, as a tab of its own."""
        before = set(self.handles())
        self.driver.async_execute('''
          const properties = {url: browser.runtime.getURL("popup/popup.html?sourceTabId=" + arguments[0]), active: true};
          if (arguments[1] !== null) properties.windowId = arguments[1];
          await browser.tabs.create(properties); return true;''', tab['id'], window_id)
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            new = [handle for handle in self.handles() if handle not in before]
            if new:
                self.switch(new[0])
                self.driver.wait('return document.readyState === "complete" && location.pathname.endsWith("/popup/popup.html");')
                return new[0]
            time.sleep(.1)
        raise RuntimeError('The media manager did not open')

    def wait_card(self, condition, timeout=40):
        """The manager's first stream card once `condition` holds for it."""
        deadline = time.monotonic() + timeout
        cards = []
        while time.monotonic() < deadline:
            cards = self.driver.execute(CARDS)
            if cards and condition(cards[0]):
                return cards[0]
            time.sleep(.2)
        raise RuntimeError(f'The stream card did not get there: {cards}')

    def scratch_files(self):
        return self.driver.async_execute('''
          try { const directory = await navigator.storage.getDirectory(); const names = [];
            for await (const name of directory.keys()) names.push(name); return names; }
          catch (error) { return "unavailable: " + error.name; }''')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--firefox', default='/Applications/Firefox.app/Contents/MacOS/firefox')
    parser.add_argument('--visible', action='store_true', help='show the browser instead of running headless')
    parser.add_argument('--keep', action='store_true', help='keep the working directory')
    args = parser.parse_args()
    for tool in ('ffmpeg', 'ffprobe'):
        if not shutil.which(tool):
            sys.exit(f'{tool} is required')
    if not args.visible:
        popen = subprocess.Popen

        def headless(arguments, *rest, **keywords):
            if arguments and str(arguments[0]) == args.firefox:
                arguments = list(arguments) + ['--headless']
            return popen(arguments, *rest, **keywords)
        bench.subprocess.Popen = headless

    work = Path(tempfile.mkdtemp(prefix='anydownload-stream-check-'))
    fixtures = work / 'fixtures'
    fixtures.mkdir()
    print('Generating streams with ffmpeg…', flush=True)
    make_fixtures(fixtures)
    log = []
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), make_handler(fixtures, log))
    # Cancelled downloads reset their connections; that is expected here.
    server.handle_error = lambda *_args: None
    threading.Thread(target=server.serve_forever, daemon=True).start()
    origin = f'http://127.0.0.1:{server.server_address[1]}'
    extension = work / 'extension'
    # Leave out what `web-ext build` leaves out, so this tests the files a
    # release actually contains.
    shutil.copytree(ROOT / 'extension', extension, ignore=shutil.ignore_patterns('*.zip', '*.xpi', '.*', 'node_modules'))
    driver = bench.Firefox(args.firefox, work / 'firefox', 2879)
    failed = True
    try:
        version = driver.capabilities.get('browserVersion')
        print(f"Firefox {version} on {driver.capabilities.get('platformName')}", flush=True)
        driver.context('chrome')
        # The checks read interface text, so pin the browser to English
        # whatever language this Firefox was installed in.
        driver.execute('Services.prefs.setCharPref("intl.locale.requested", "en-US");')
        driver.command('Addon:Install', {'path': str(extension), 'temporary': True, 'allowPrivateBrowsing': True})
        uuid = driver.execute('return JSON.parse(Services.prefs.getStringPref("extensions.webextensions.uuids"))[arguments[0]];', ADDON_ID)
        grant = '''
          const {ExtensionPermissions} = ChromeUtils.importESModule('resource://gre/modules/ExtensionPermissions.sys.mjs');
          const extension = WebExtensionPolicy.getByID(arguments[0]).extension;
          await ExtensionPermissions.add(arguments[0], {permissions: [], origins: ['http://127.0.0.1/*']}, extension);
          return true;'''
        downloads = work / 'firefox' / 'downloads'
        check = Check(driver, origin, downloads, uuid)
        blank = f'moz-extension://{uuid}/stream/stream.html'
        driver.navigate(blank)
        main_handle = driver.command('WebDriver:GetWindowHandle')
        driver.wait('return typeof AnyDownloadStreamLauncher === "object";')
        check.ok('A page without a job explains itself', driver.execute('return !document.getElementById("fatal-panel").hidden;'))

        print('Without host permission', flush=True)
        tab = check.open_source_tab()
        _opened, handle = check.open_stream_page(tab, False)
        # Nothing could be inspected without activeTab or a host permission:
        # a pasted address must lead to the permission request, not a fetch.
        driver.execute('document.getElementById("manual-input").value = arguments[0] + "/ts/index.m3u8"; document.getElementById("manual-button").click();', origin)
        sources = check.wait_sources(1)
        check.ok('A stream on a site without permission asks for access', sources[0]['needsAccess'] and '127.0.0.1' in sources[0]['status'], str(sources))
        before = len([entry for entry in log if entry['path'].endswith('.m3u8') and entry['referer'] is None])
        check.ok('No stream request was sent before access was granted',
                 not any(entry['path'] == '/ts/index.m3u8' for entry in log), str(before))
        driver.command('WebDriver:CloseWindow')
        check.switch(main_handle)

        driver.context('chrome')
        driver.async_execute(grant, ADDON_ID)
        driver.context('content')
        driver.async_execute('const tab = await browser.tabs.create({url: arguments[0] + "/login", active: false}); await new Promise(resolve => setTimeout(resolve, 800)); await browser.tabs.remove(tab.id); return true;', origin)

        print('Normal window', flush=True)
        tab = check.open_source_tab()
        opened, handle = check.open_stream_page(tab, False)
        check.ok('The launcher reports the streams it found', opened['candidates'] == 6, str(opened))
        sources = check.wait_sources(6)
        by_path = {re.sub(r'^https?://[^/]+', '', source['detail']): source for source in sources}
        check.ok('Markup and Resource Timing manifests are both detected',
                 set(by_path) == {'/dash/manifest.mpd', '/aes/index.m3u8', '/bad/drm.m3u8', '/bad/live.m3u8', '/sep/master.m3u8', '/guarded/ts/index.m3u8'}, str(sorted(by_path)))
        check.ok('A DRM stream is refused with a clear message', by_path['/bad/drm.m3u8']['failed'] and 'DRM' in by_path['/bad/drm.m3u8']['status'], by_path['/bad/drm.m3u8']['status'])
        check.ok('A live stream is refused with a clear message', by_path['/bad/live.m3u8']['failed'] and 'Live' in by_path['/bad/live.m3u8']['status'], by_path['/bad/live.m3u8']['status'])
        check.ok('Readable streams offer a download', all(by_path[path]['canDownload'] for path in ('/dash/manifest.mpd', '/aes/index.m3u8', '/sep/master.m3u8', '/guarded/ts/index.m3u8')), str(sources))

        expected = {}
        for path, label in (('/sep/master.m3u8', 'HLS fMP4 with separate audio'), ('/aes/index.m3u8', 'HLS TS with AES-128'),
                            ('/dash/manifest.mpd', 'DASH SegmentTemplate'), ('/guarded/ts/index.m3u8', 'HLS behind cookie and Referer')):
            known = set(downloads.rglob('*.mp4')) if downloads.exists() else set()
            state = check.download(by_path[path]['index'])
            saved = [file for file in downloads.rglob('*.mp4') if file not in known]
            good = state['heading'] == 'Saved' and len(saved) == 1
            check.ok(f'{label}: saved', good, json.dumps(state)[:600])
            if good:
                details = probe(saved[0])
                expected[path] = saved[0]
                check.ok(f'{label}: complete and decodable',
                         details['streams'].get('h264') == 150 and details['streams'].get('aac', 0) > 200 and not details['decodeErrors'] and abs(details['duration'] - 6) < 0.3,
                         json.dumps(details))
        check.ok('Files go to the chosen folder with a safe name',
                 all(file.parent.name == FOLDER and re.fullmatch(r'[^/\\:*?"<>|]+\.mp4', file.name) for file in expected.values()),
                 str([str(file) for file in expected.values()]))
        guarded = [entry for entry in log if entry['path'].startswith('/guarded/') and entry['path'].endswith('.ts')]
        check.ok('Segments carry the site cookie and a Referer', guarded and all('session=fixture' in (entry['cookie'] or '') and entry['referer'] for entry in guarded), str(guarded[:2]))
        check.ok('No scratch file is left after finished downloads', check.scratch_files() == [], str(check.scratch_files()))
        jobs = check.jobs()
        check.ok('Finished videos are recorded for the Downloads page',
                 len(jobs) == 4 and all(job['state'] == 'complete' and job['downloadId'] is not None and job['filename'].endswith('.mp4') for job in jobs),
                 json.dumps(jobs)[:600])
        check.ok('A record names the page, never the stream address',
                 all(job['source'].endswith('/player.html') for job in jobs) and not re.search(r'm3u8|\.mpd|guarded', json.dumps(jobs)),
                 json.dumps(jobs)[:600])

        print('Cancellation and cleanup', flush=True)
        driver.execute('document.getElementById("manual-input").value = arguments[0] + "/slow/index.m3u8"; document.getElementById("manual-button").click();', origin)
        sources = check.wait_sources(7)
        slow_index = next(source['index'] for source in sources if source['detail'].endswith('/slow/index.m3u8'))
        known = set(downloads.rglob('*'))
        driver.execute('document.querySelectorAll("#sources-list > li")[arguments[0]].querySelector(".primary-button").click();', slow_index)
        driver.wait('return Number(document.getElementById("job-progress").value) >= 3;', timeout=60)
        during = check.scratch_files()
        check.ok('A running download owns one scratch file', isinstance(during, list) and len(during) == 1 and during[0].endswith('.part'), str(during))
        check.ok('Other downloads wait while one is running', driver.execute('return Array.from(document.querySelectorAll("#sources-list .primary-button")).every(button => button.disabled);'))
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            running = [job for job in check.jobs() if job['state'] == 'downloading']
            if running and running[0]['partsDone'] >= 1:
                break
            time.sleep(.2)
        check.ok('A running video is reported with its progress',
                 len(running) == 1 and running[0]['partsTotal'] == 40 and running[0]['partsDone'] >= 1 and isinstance(running[0]['tabId'], int),
                 json.dumps(running))
        driver.execute('document.getElementById("cancel-button").click();')
        driver.wait('return document.getElementById("cancel-button").hidden;', timeout=30)
        check.ok('Cancelling reports a stopped download', driver.execute('return document.getElementById("status-heading").textContent;') == 'Stopped')
        cancelled = [job for job in check.jobs() if job['state'] == 'cancelled']
        check.ok('A cancelled video is recorded as cancelled', len(cancelled) == 1 and not [job for job in check.jobs() if job['state'] == 'downloading'], json.dumps(cancelled))
        check.ok('Cancelling removes the scratch file', check.scratch_files() == [], str(check.scratch_files()))
        check.ok('Cancelling saves no partial file', set(downloads.rglob('*')) == known)

        print('Downloads page', flush=True)
        stream_handle = driver.command('WebDriver:GetWindowHandle')
        driver.execute('document.querySelectorAll("#sources-list > li")[arguments[0]].querySelector(".primary-button").click();', slow_index)
        driver.wait('return Number(document.getElementById("job-progress").value) >= 2;', timeout=60)
        history_handle = check.open_extension_tab('history/history.html')
        driver.wait('return document.querySelectorAll(".job-kind").length >= 6;', timeout=30)
        cards = driver.execute('''return Array.from(document.querySelectorAll(".job-card"), card => ({
          kind: card.querySelector(".job-kind") ? card.querySelector(".job-kind").textContent : "",
          title: card.querySelector(".job-title").textContent, pill: card.querySelector(".status-pill").textContent,
          buttons: Array.from(card.querySelectorAll("button"), button => button.textContent),
          progress: Boolean(card.querySelector("progress"))}));''')
        check.ok('Downloads lists the running video first, with its progress',
                 cards and cards[0]['kind'] == 'Streaming video' and cards[0]['pill'] == 'Downloading' and cards[0]['progress'] and cards[0]['buttons'] == ['Open tab', 'Cancel'],
                 json.dumps(cards[:2]))
        check.ok('Downloads lists finished and cancelled videos',
                 sorted(card['pill'] for card in cards[1:]) == ['Cancelled'] + ['Complete'] * 4 and all('Show' in card['buttons'] for card in cards if card['pill'] == 'Complete'),
                 json.dumps(cards))
        driver.execute('Array.from(document.querySelector(".job-card").querySelectorAll("button")).find(button => button.textContent === "Cancel").click();')
        driver.wait('return document.querySelector(".job-card .status-pill").textContent === "Cancelled";', timeout=30)
        check.ok('A video can be cancelled from the Downloads page', True)
        driver.command('WebDriver:CloseWindow')
        check.switch(stream_handle)
        driver.wait('return document.getElementById("cancel-button").hidden;', timeout=30)
        check.ok('The Streaming video page stops when Downloads cancels it',
                 driver.execute('return document.getElementById("status-heading").textContent;') == 'Stopped' and check.scratch_files() == [],
                 str(check.scratch_files()))

        # A scratch file left by a crashed page is removed when the page opens.
        driver.async_execute('const directory = await navigator.storage.getDirectory(); const handle = await directory.getFileHandle("stream-orphan-1.part", {create: true}); const writable = await handle.createWritable(); await writable.write(new Uint8Array(1024)); await writable.close(); return true;')
        driver.navigate(blank)
        driver.wait('return typeof AnyDownloadStreamCleanup === "object";')
        driver.async_execute('await AnyDownloadStreamCleanup.removeOrphanedScratchFiles(); return true;')
        check.ok('Orphaned scratch files are removed', check.scratch_files() == [], str(check.scratch_files()))
        main_handle = driver.command('WebDriver:GetWindowHandle')

        print('Unusual streams', flush=True)
        tab = check.open_source_tab()
        _opened, handle = check.open_stream_page(tab, False)
        count = len(check.wait_sources(6))
        no_sound = 'This file has no sound'
        for name, label, pictures, duration, notice in (
                ('late', 'Sound that starts after a silent part', 200, 8, ''), ('own', 'Parts that overlap', 150, 6, ''),
                ('packed', 'Packed audio', 150, 6, ''), ('later', 'Sound that starts too late to be included', 1150, 46, no_sound)):
            driver.execute('document.getElementById("manual-input").value = arguments[0]; document.getElementById("manual-button").click();', f'{origin}/odd/{name}.m3u8')
            count += 1
            sources = check.wait_sources(count)
            known = set(downloads.rglob('*.mp4'))
            state = check.download(next(source['index'] for source in sources if source['detail'].endswith(f'/odd/{name}.m3u8')))
            saved = [file for file in downloads.rglob('*.mp4') if file not in known]
            details = probe(saved[0]) if len(saved) == 1 else {'streams': {}, 'duration': 0, 'decodeErrors': 'no file', 'soundLag': 0}
            check.ok(f'{label}: complete and decodable',
                     details['streams'].get('h264') == pictures and ('aac' in details['streams']) == (not notice) and not details['decodeErrors']
                     and abs(details['duration'] - duration) < 0.3 and details['soundLag'] < 0.001, json.dumps(details) + json.dumps(state)[:600])
            check.ok(f'{label}: ' + ('the page and the record say so' if notice else 'nothing is said to be missing'),
                     (no_sound in json.dumps(state)) == bool(notice) and check.jobs()[0]['error'].startswith(notice) and bool(check.jobs()[0]['error']) == bool(notice),
                     json.dumps(state)[:600] + json.dumps(check.jobs()[0]))
        driver.command('WebDriver:CloseWindow')
        check.switch(main_handle)

        print('Media manager', flush=True)
        jobs_before = len(check.jobs())
        tab = check.open_source_tab(page='/film.html')
        handles_before = len(check.handles())
        check.open_manager(tab)
        card = check.wait_card(lambda item: item['mode'] == 'ready')
        check.ok('The manager shows the stream as a card named after the video',
                 card['title'] == 'Fixture film' and card['meta'] == '0:06 · 127.0.0.1 · HLS' and card['buttons'] == ['Download'], json.dumps(card))
        loads = driver.async_execute('''return await new Promise(resolve => { const image = new Image();
          image.onload = () => resolve("loads"); image.onerror = () => resolve("fails"); image.src = arguments[0] + "/poster.svg"; });''', origin)
        check.ok('The card shows the page\'s poster', card['poster'],
                 json.dumps(card) + f" poster {loads}, requested {len([entry for entry in log if entry['path'] == '/poster.svg'])} times")
        known = set(downloads.rglob('*.mp4'))
        log_mark = len(log)
        driver.execute(CARD_CLICK, 'Download')
        card = check.wait_card(lambda item: item['mode'] == 'busy')
        check.ok('Download starts on the card, without opening a tab',
                 card['buttons'] == ['Cancel'] and len(check.handles()) == handles_before + 1, json.dumps(card))
        running = [job for job in check.jobs() if job['state'] == 'downloading']
        check.ok('The background page runs the download: no tab owns the job',
                 len(running) == 1 and running[0]['tabId'] is None and re.fullmatch(r'[a-f0-9]{16}', running[0]['key'] or ''), json.dumps(running))
        # No extension page stays open: the manager is closed and the only
        # tab left shows a website. The server now holds the video's parts
        # back for longer than an idle background page is allowed to live.
        driver.command('WebDriver:CloseWindow')
        check.switch(main_handle)
        driver.navigate(origin + '/login')
        check.ok('No extension page is open while the video downloads', len(check.handles()) == handles_before, str(check.handles()))
        deadline = time.monotonic() + STALL_SECONDS + 60
        while time.monotonic() < deadline and not [file for file in downloads.rglob('*.mp4') if file not in known]:
            time.sleep(.5)
        saved = [file for file in downloads.rglob('*.mp4') if file not in known]
        driver.navigate(blank)
        driver.wait('return typeof AnyDownloadStreamLauncher === "object";')
        # The file is on disk a moment before Firefox reports the download.
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline and [job for job in check.jobs() if job['state'] in ('downloading', 'saving')]:
            time.sleep(.2)
        finished = check.jobs()[0] if check.jobs() else {}
        stalled = [entry for entry in log[log_mark:] if entry['path'].startswith('/stallseg/')]
        lasted = (finished.get('finishedAt', 0) - finished.get('createdAt', 0)) / 1000
        check.ok(f'The download survives {STALL_SECONDS} s without progress and without any page open ({lasted:.0f} s in all)',
                 len(saved) == 1 and finished.get('state') == 'complete' and lasted >= STALL_SECONDS - 2 and len({entry['path'] for entry in stalled}) == 3,
                 json.dumps(finished) + f' {len(stalled)} segment requests')
        if len(saved) == 1:
            details = probe(saved[0])
            check.ok('Manager download: complete and decodable',
                     details['streams'].get('h264') == 150 and details['streams'].get('aac', 0) > 200 and not details['decodeErrors'], json.dumps(details))
            check.ok('Manager download: named after the video, in the manager\'s folder',
                     saved[0].name.startswith('Fixture film') and saved[0].suffix == '.mp4', str(saved[0]))
        check.ok('Manager download: the page\'s site is sent as the referrer', stalled and all(entry['referer'] for entry in stalled), str(stalled[:1]))
        check.ok('Manager download: no scratch file is left', check.scratch_files() == [], str(check.scratch_files()))
        check.open_manager(tab)
        card = check.wait_card(lambda item: item['mode'] == 'ready' and item['status'])
        check.ok('A reopened manager shows the saved video on its card',
                 card['status'].startswith('Saved as Fixture film') and card['buttons'] == ['Show file', 'Download again'], json.dumps(card))
        driver.command('WebDriver:CloseWindow')
        check.switch(main_handle)

        slow_tab = check.open_source_tab(page='/film-slow.html')
        manager_handle = check.open_manager(slow_tab)
        card = check.wait_card(lambda item: item['mode'] == 'ready')
        check.ok('A page without a title of its own names the card after the page', card['title'].startswith('Slow film fixture'), json.dumps(card))
        known = set(downloads.rglob('*'))
        driver.execute(CARD_CLICK, 'Download')
        card = check.wait_card(lambda item: item['mode'] == 'busy' and item['progress'])
        check.ok('The card follows the download\'s progress', re.match(r'\d+% · ', card['status']) and 0 < card['progress'] < 1, json.dumps(card))
        driver.execute(CARD_CLICK, 'Cancel')
        card = check.wait_card(lambda item: item['mode'] == 'ready')
        check.ok('Cancelling on the card stops the download', card['status'] == 'Download cancelled.' and card['buttons'] == ['Download'], json.dumps(card))
        check.ok('Cancelling on the card leaves no file behind', set(downloads.rglob('*')) == known and check.scratch_files() == [], str(check.scratch_files()))
        driver.execute(CARD_CLICK, 'Download')
        check.wait_card(lambda item: item['mode'] == 'busy')
        check.open_extension_tab('history/history.html')
        driver.wait('return document.querySelector(".job-card .status-pill") && document.querySelector(".job-card .status-pill").textContent === "Downloading";', timeout=30)
        first = driver.execute('''const card = document.querySelector(".job-card"); return {
          buttons: Array.from(card.querySelectorAll("button"), button => button.textContent),
          note: card.querySelector(".history-note") ? card.querySelector(".history-note").textContent : ""};''')
        check.ok('Downloads lists a background video without a tab to open',
                 first['buttons'] == ['Cancel'] and first['note'] == 'Downloading in the background. You can close this page.', json.dumps(first))
        driver.execute('Array.from(document.querySelector(".job-card").querySelectorAll("button")).find(button => button.textContent === "Cancel").click();')
        driver.wait('return document.querySelector(".job-card .status-pill").textContent === "Cancelled";', timeout=30)
        driver.command('WebDriver:CloseWindow')
        check.switch(manager_handle)
        card = check.wait_card(lambda item: item['mode'] == 'ready')
        check.ok('A background video cancelled on Downloads stops on its card too', card['status'] == 'Download cancelled.', json.dumps(card))
        driver.command('WebDriver:CloseWindow')
        check.switch(main_handle)
        manager_jobs = check.jobs()[:len(check.jobs()) - jobs_before]
        check.ok('Manager downloads are recorded like any other streaming video',
                 sorted(job['state'] for job in manager_jobs) == ['cancelled', 'cancelled', 'complete'] and all(job['tabId'] is None for job in manager_jobs)
                 and not re.search(r'm3u8|stall|slow/', json.dumps(manager_jobs)), json.dumps(manager_jobs)[:600])

        if (extension / 'engine/runtime/manifest.json').exists():
            print('Video engine (yt-dlp in Pyodide)', flush=True)
            driver.context('chrome')
            driver.async_execute(grant.replace("'http://127.0.0.1/*'", "'<all_urls>'"), ADDON_ID)
            driver.context('content')
            for page_path, label in (('/watch-dash.html', 'DASH'), ('/watch-hls.html', 'HLS')):
                tab = check.open_source_tab(page=page_path)
                _opened, handle = check.open_stream_page(tab, False, page=page_path)
                driver.wait('return !document.getElementById("engine-panel").hidden && !document.getElementById("engine-button").disabled;', timeout=30)
                before_sources = len(driver.execute(SOURCES))
                if label == 'DASH':
                    check.ok('The engine is off until it is turned on', driver.execute('return document.getElementById("engine-button").textContent;') == 'Turn on the video engine')
                    check.ok('No engine worker starts before that', driver.execute('return performance.getEntriesByType("resource").filter(entry => /engine\\/runtime/.test(entry.name)).length;') <= 1)
                started = time.monotonic()
                element = driver.command('WebDriver:FindElement', {'using': 'css selector', 'value': '#engine-button'})
                driver.command('WebDriver:ElementClick', {'id': list(element.values())[0]})
                driver.wait('return /found|could not|cannot|stopped|not /i.test(document.getElementById("engine-status").textContent) && !document.getElementById("engine-button").disabled;', timeout=150)
                status = driver.execute('return document.getElementById("engine-status").textContent;')
                elapsed = time.monotonic() - started
                check.ok(f'Engine {label}: yt-dlp finds the video ({elapsed:.1f} s)', 'found 1 video' in status, status)
                sources = driver.execute(SOURCES)
                engine_sources = sources[before_sources:]
                check.ok(f'Engine {label}: the result is offered as a download', len(engine_sources) == 1 and engine_sources[0]['canDownload'], str(engine_sources))
                if engine_sources:
                    known = set(downloads.rglob('*.mp4'))
                    state = check.download(engine_sources[0]['index'])
                    saved = [file for file in downloads.rglob('*.mp4') if file not in known]
                    good = state['heading'] == 'Saved' and len(saved) == 1
                    check.ok(f'Engine {label}: saved', good, json.dumps(state)[:600])
                    if good:
                        details = probe(saved[0])
                        check.ok(f'Engine {label}: complete with video and audio',
                                 details['streams'].get('h264') == 150 and details['streams'].get('aac', 0) > 200 and not details['decodeErrors'], json.dumps(details))
                        check.ok(f'Engine {label}: the file is named after the video title', 'Engine fixture' in saved[0].name, saved[0].name)
                rules = driver.async_execute('return (await browser.declarativeNetRequest.getSessionRules()).length;')
                check.ok(f'Engine {label}: no header rule is left behind', rules == 0, str(rules))
                driver.command('WebDriver:CloseWindow')
                check.switch(main_handle)
            check.ok('The engine setting is remembered', driver.async_execute('return (await browser.storage.local.get("videoEngineEnabled")).videoEngineEnabled === true;'))
        else:
            print('Video engine: not installed (run node scripts/fetch-video-engine.cjs); skipped', flush=True)

        print('Network detection', flush=True)
        scan_tab = 'return await AnyDownloadStreamLauncher.scanTab(browser, arguments[0]);'
        tab = check.open_source_tab(page='/worker-player.html')
        scan = driver.async_execute(scan_tab, tab['id'])
        check.ok('A manifest requested by a worker is invisible to the page scan', scan['inspected'] and scan['candidates'] == [], json.dumps(scan))
        check.ok('Network detection is off until access is granted',
                 driver.async_execute('return await AnyDownloadStreamCatcher.isEnabled(browser);') is False)
        driver.context('chrome')
        driver.async_execute(grant.replace("permissions: []", "permissions: ['webRequest']").replace("'http://127.0.0.1/*'", "'<all_urls>'"), ADDON_ID)
        driver.context('content')
        synced = driver.async_execute('return await browser.runtime.sendMessage({type: "STREAM_CATCHER_SYNC"});')
        check.ok('Network detection starts once access is granted',
                 driver.async_execute('return await AnyDownloadStreamCatcher.isEnabled(browser);') is True and synced and synced.get('listening') is True, json.dumps(synced))
        tab = check.open_source_tab(page='/worker-player.html')
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            scan = driver.async_execute(scan_tab, tab['id'])
            if scan['candidates']:
                break
            time.sleep(.2)
        check.ok('Network detection finds the manifest a worker requested',
                 scan['candidates'] == [{'url': origin + '/ts/index.m3u8?from=worker', 'kind': 'hls'}] and scan['caught'] == 1, json.dumps(scan))
        _opened, handle = check.open_stream_page(tab, False, page='/worker-player.html')
        sources = check.wait_sources(1)
        check.ok('A stream found on the network can be read and offered', len(sources) == 1 and sources[0]['canDownload'], str(sources))
        check.ok('The page says network detection is on',
                 driver.execute('return !document.getElementById("catcher-panel").hidden && document.getElementById("catcher-button").hidden && /is on/.test(document.getElementById("catcher-status").textContent);'))
        caught = driver.async_execute('return (await browser.storage.session.get("streamCatches:v1"))["streamCatches:v1"];')
        own_tab = driver.async_execute('return (await browser.tabs.getCurrent()).id;')
        check.ok("The Streaming video page's own requests are not recorded",
                 caught and str(tab['id']) in caught['tabs'] and str(own_tab) not in caught['tabs'], json.dumps(caught)[:400])
        driver.command('WebDriver:CloseWindow')
        check.switch(main_handle)

        print('Settings page', flush=True)
        settings_handle = check.open_extension_tab('settings/settings.html')
        driver.wait('return !document.getElementById("concurrency-select").disabled && !document.getElementById("stream-concurrency-select").disabled && !document.getElementById("catcher-button").disabled;', timeout=30)
        shortcuts = driver.execute('return Array.from(document.querySelectorAll("#shortcut-list > div"), row => [row.querySelector("dt").textContent, row.querySelector("dd").textContent]);')
        check.ok('Settings lists the keyboard shortcuts Firefox registered',
                 len(shortcuts) == 4 and [row[1] for row in shortcuts[:3]] == ['Alt+Shift+D', 'Alt+Shift+S', 'Alt+Shift+M'] and shortcuts[3][1] == 'Not set', json.dumps(shortcuts))
        driver.execute('const select = document.getElementById("concurrency-select"); select.value = "5"; select.dispatchEvent(new Event("change"));')
        driver.wait('return document.getElementById("download-status").textContent === "Saved.";', timeout=15)
        driver.execute('const select = document.getElementById("stream-concurrency-select"); select.value = "2"; select.dispatchEvent(new Event("change"));')
        driver.wait('return document.getElementById("stream-status").textContent === "Saved.";', timeout=15)
        saved_settings = driver.async_execute('const stored = await browser.storage.local.get(["downloadSettings:v1", "streamSettings:v1"]); return [stored["downloadSettings:v1"].concurrency, stored["streamSettings:v1"].concurrency];')
        check.ok('Settings saves both download limits', saved_settings == [5, 2], str(saved_settings))
        check.ok('Settings shows network detection as on', driver.execute('return document.getElementById("catcher-state").textContent === "On" && document.getElementById("catcher-button").textContent === "Turn off";'))
        driver.command('WebDriver:CloseWindow')
        check.switch(main_handle)

        print('Private window', flush=True)
        private = driver.async_execute('const created = await browser.windows.create({incognito: true, url: arguments[0] + "/login"}); await new Promise(resolve => setTimeout(resolve, 1000)); return {windowId: created.id};', origin)
        tab = check.open_source_tab(private['windowId'])
        _opened, handle = check.open_stream_page(tab, True)
        check.ok('The page runs inside the private window', driver.execute('return browser.extension.inIncognitoContext;'))
        sources = check.wait_sources(6)
        by_path = {re.sub(r'^https?://[^/]+', '', source['detail']): source for source in sources}
        known = set(downloads.rglob('*.mp4'))
        log_mark = len(log)
        state = check.download(by_path['/guarded/ts/index.m3u8']['index'])
        saved = [file for file in downloads.rglob('*.mp4') if file not in known]
        good = state['heading'] == 'Saved' and len(saved) == 1
        check.ok('Private window: saved without scratch storage', good, json.dumps(state)[:600])
        if good:
            details = probe(saved[0])
            check.ok('Private window: complete and decodable',
                     details['streams'].get('h264') == 150 and not details['decodeErrors'] and details['soundLag'] < 0.001, json.dumps(details))
        check.ok('Private window: the private session cookie is used',
                 any('session=fixture' in (entry['cookie'] or '') for entry in log[log_mark:] if entry['path'].startswith('/guarded/')))
        check.ok('Private window: nothing is written to scratch storage', str(check.scratch_files()).startswith('unavailable'), str(check.scratch_files()))
        private_downloads = driver.async_execute('return (await browser.downloads.search({})).filter(item => item.incognito).length;')
        check.ok('Private window: the download is recorded as private', private_downloads == 1, str(private_downloads))
        private_jobs = check.jobs(True)
        check.ok('Private window: the video is listed for private windows only',
                 len(private_jobs) == 1 and private_jobs[0]['state'] == 'complete' and not [job for job in check.jobs() if job['incognito']],
                 json.dumps(private_jobs)[:400])
        handles_before = set(check.handles())
        check.open_manager(tab, private['windowId'])
        card = check.wait_card(lambda item: item['mode'] == 'private')
        check.ok('Private window: a card offers the Streaming video page instead of a background download',
                 card['buttons'][-1] == 'Download video…' and not card['options'], json.dumps(card))
        driver.execute(CARD_CLICK, 'Download video…')
        deadline = time.monotonic() + 20
        opened_private = []
        while time.monotonic() < deadline and not opened_private:
            opened_private = [handle for handle in check.handles() if handle not in handles_before and handle != driver.command('WebDriver:GetWindowHandle')]
            time.sleep(.2)
        if opened_private:
            check.switch(opened_private[0])
            driver.wait('return document.readyState === "complete" && location.pathname.endsWith("/stream/stream.html");')
        check.ok('Private window: the card opens Streaming video inside the private window',
                 bool(opened_private) and driver.execute('return browser.extension.inIncognitoContext && location.pathname.endsWith("/stream/stream.html");'))
        check.ok('Private window: the background page ran nothing for it',
                 not [job for job in check.jobs() if job['incognito']] and len(check.jobs(True)) == 1, json.dumps(check.jobs(True))[:300])
        check.switch(main_handle)
        stored = driver.async_execute('''const local = await browser.storage.local.get(null); const text = JSON.stringify(local);
          return /guarded|m3u8|\\.mpd|stream\\//.test(text) || (local["streamHistory:v1"] || []).some(job => job.incognito);''')
        check.ok('No stream address and no private video is written to persistent storage', stored is False, str(stored))

        failures = [name for name, passed, _detail in check.results if not passed]
        failed = bool(failures)
        print(f"\n{len(check.results) - len(failures)} of {len(check.results)} checks passed in Firefox {version}.", flush=True)
        if failures:
            print('Failed: ' + '; '.join(failures), flush=True)
    finally:
        driver.close()
        server.shutdown()
        if args.keep or failed:
            print(f'Working directory kept: {work}', flush=True)
        else:
            shutil.rmtree(work, ignore_errors=True)
    sys.exit(1 if failed else 0)


if __name__ == '__main__':
    main()
