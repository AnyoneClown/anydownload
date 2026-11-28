"""AnyDownload video engine: glue between yt-dlp and the browser.

Loaded once into Pyodide by engine/worker.js. yt-dlp is used only to work out
which media URLs a page offers; the download itself is done by the
extension's own JavaScript pipeline.

Three things are replaced because a browser has no sockets, no subprocesses
and no threads:

* networking: every request goes through the worker's fetch(), so the
  browser's own TLS, cookie jar and proxy settings apply;
* the YouTube JavaScript challenge runtime: instead of Deno/Node the solver
  script runs in the extension's sandboxed page, which has no network and no
  extension APIs;
* logging: progress lines are forwarded to the page.
"""

import io
import json

import js
from pyodide.ffi import JsException, run_sync, to_js

import yt_dlp
from yt_dlp.extractor.youtube.jsc._builtin.ejs import EJSBaseJCP
from yt_dlp.extractor.youtube.jsc.provider import (
    JsChallengeProviderError,
    register_preference as register_challenge_preference,
    register_provider,
)
from yt_dlp.extractor.youtube.pot._provider import BuiltinIEContentProvider
from yt_dlp.networking.common import (
    RequestHandler,
    Response,
    register_preference as register_handler_preference,
    register_rh,
)
from yt_dlp.networking.exceptions import HTTPError, TransportError

MAX_ENTRIES = 5
MAX_MESSAGE_LENGTH = 600


@register_rh
class BrowserFetchRH(RequestHandler):
    """Sends yt-dlp's HTTP requests with the worker's fetch()."""

    RH_NAME = 'browserfetch'
    _SUPPORTED_URL_SCHEMES = ('http', 'https')
    _SUPPORTED_PROXY_SCHEMES = None

    def _check_extensions(self, extensions):
        # Timeouts, TLS options and the cookie jar are the browser's business.
        extensions.clear()

    def _send(self, request):
        headers = dict(self._merge_headers(request.headers))
        if not any(name.lower() == 'cookie' for name in headers):
            try:
                cookie_header = self._get_cookiejar(request).get_cookie_header(request.url)
            except Exception:
                cookie_header = None
            if cookie_header:
                headers['Cookie'] = cookie_header
        body = request.data
        if body is not None and not isinstance(body, (bytes, bytearray)):
            body = b''.join(body) if hasattr(body, '__iter__') else bytes(body)
        try:
            result = run_sync(js.anydownloadFetch(
                request.method or 'GET',
                request.url,
                json.dumps(headers),
                to_js(body) if body is not None else None,
            ))
        except JsException as error:
            raise TransportError(str(error)[:MAX_MESSAGE_LENGTH]) from None
        status = int(result.status)
        response = Response(
            io.BytesIO(bytes(result.body.to_py())),
            str(result.url or request.url),
            dict(json.loads(str(result.headers))),
            status=status,
        )
        if not 200 <= status < 300:
            raise HTTPError(response)
        return response


@register_handler_preference(BrowserFetchRH)
def _browser_fetch_preference(_handler, _request):
    return 1000


@register_provider
class SandboxJCP(EJSBaseJCP, BuiltinIEContentProvider):
    """Runs yt-dlp's challenge solver in the extension's sandboxed page."""

    PROVIDER_NAME = 'anydownload-sandbox'
    JS_RUNTIME_NAME = 'browser sandbox'

    def is_available(self, /):
        return bool(self._available) and bool(js.anydownloadSandboxAvailable)

    def _run_js_runtime(self, stdin, /):
        try:
            return str(run_sync(js.anydownloadRunChallenge(stdin)))
        except JsException as error:
            raise JsChallengeProviderError(
                f'The sandbox could not run the challenge solver: {str(error)[:MAX_MESSAGE_LENGTH]}') from None


@register_challenge_preference(SandboxJCP)
def _sandbox_preference(_provider, _requests):
    return 2000


class _Logger:
    def __init__(self):
        self.warnings = []
        self.errors = []

    def debug(self, message):
        text = str(message)
        if not text.startswith('[debug] '):
            js.anydownloadStatus(text[:MAX_MESSAGE_LENGTH])

    def info(self, message):
        js.anydownloadStatus(str(message)[:MAX_MESSAGE_LENGTH])

    def warning(self, message):
        if len(self.warnings) < 20:
            self.warnings.append(str(message)[:MAX_MESSAGE_LENGTH])

    def error(self, message):
        if len(self.errors) < 20:
            self.errors.append(str(message)[:MAX_MESSAGE_LENGTH])


def anydownload_versions():
    import sys
    import yt_dlp.version
    try:
        import yt_dlp_ejs
        ejs = str(yt_dlp_ejs.version)
    except Exception:
        ejs = ''
    return json.dumps({
        'python': sys.version.split()[0],
        'ytDlp': yt_dlp.version.__version__,
        'ytDlpEjs': ejs,
    })


def anydownload_extract(url, options_json):
    """Returns JSON: {ok, info | error, warnings}. Never raises."""
    options = json.loads(options_json)
    logger = _Logger()
    params = {
        'quiet': True,
        'logger': logger,
        'color': 'never',
        'noplaylist': True,
        'playlist_items': f'1-{MAX_ENTRIES}',
        'skip_download': True,
        'cachedir': False,
        'check_formats': False,
        'js_runtimes': {},
        'remote_components': [],
        'retries': 1,
        'extractor_retries': 1,
        'fragment_retries': 0,
        'socket_timeout': 30,
        'http_headers': {
            'User-Agent': options.get('userAgent') or '',
            'Accept-Language': options.get('language') or 'en-US,en;q=0.5',
        },
    }
    try:
        with yt_dlp.YoutubeDL(params) as downloader:
            info = downloader.extract_info(url, download=False)
            clean = downloader.sanitize_info(info)
        return json.dumps({'ok': True, 'info': clean, 'warnings': logger.warnings}, default=str)
    except BaseException as error:  # noqa: BLE001 - reported to the page, never raised
        message = str(error) or type(error).__name__
        if logger.errors and logger.errors[-1] not in message:
            message = logger.errors[-1]
        return json.dumps({
            'ok': False,
            'error': message[:MAX_MESSAGE_LENGTH * 2],
            'kind': type(error).__name__,
            'warnings': logger.warnings,
        })
