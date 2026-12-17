#!/usr/bin/env python3
"""
proxy.py — Tiny CORS proxy for the Verdo electricity price API (stdlib only).

Runs on localhost, forwards ?url= to the target server with a browser-like
User-Agent, and returns the response with Access-Control-Allow-Origin: *
so a static frontend can call it without CORS errors.

Usage:
    python3 proxy.py                 # listens on http://localhost:8080
    PORT=9000 python3 proxy.py       # custom port

Then set PROXY_URL = "http://localhost:8080/proxy" in app.js.
"""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.request import Request, urlopen
from urllib.parse import urlparse, parse_qs
import os

PORT = int(os.environ.get("PORT", "8080"))
UA = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120 Safari/537.36"
)
CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, user-agent",
}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):  # quiet default logging
        return

    def _send(self, status, body, extra=None):
        headers = dict(CORS_HEADERS)
        headers["Content-Type"] = "application/json"
        if extra:
            headers.update(extra)
        self.send_response(status)
        for k, v in headers.items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        for k, v in CORS_HEADERS.items():
            self.send_header(k, v)
        self.end_headers()

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path in ("/", "/health"):
            self._send(200, b"ok")
            return

        if parsed.path != "/proxy":
            self._send(404, b"not found")
            return

        qs = parse_qs(parsed.query)
        target = qs.get("url", [None])[0]
        if not target:
            self._send(400, b'usage: /proxy?url=<target>')
            return

        try:
            target_host = urlparse(target).hostname
            req = Request(
                target,
                headers={
                    "User-Agent": UA,
                    "Accept": "application/json",
                    "Host": target_host,
                },
            )
            with urlopen(req, timeout=20) as resp:
                body = resp.read()
                extra = {}
                ct = resp.headers.get("Content-Type")
                if ct:
                    extra["Content-Type"] = ct
                self._send(resp.status, body, extra=extra)
        except Exception as exc:  # noqa: BLE001
            self._send(502, ("proxy error: " + str(exc)).encode())


def main():
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"CORS proxy listening on http://localhost:{PORT}")
    print('  Set PROXY_URL = "http://localhost:8080/proxy" in app.js')
    server.serve_forever()


if __name__ == "__main__":
    main()
