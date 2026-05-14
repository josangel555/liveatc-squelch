#!/usr/bin/env python3
# CORS-permissive static server for the smoke test pages. We need
# Access-Control-Allow-Origin so the userscript's clone can analyse the
# stream — exact same constraint LiveATC's real feeds satisfy.
import sys
from http.server import SimpleHTTPRequestHandler, HTTPServer
from functools import partial

class CorsHandler(SimpleHTTPRequestHandler):
    def end_headers(self):
        # Paths under /no-cors/ are served WITHOUT Access-Control-Allow-Origin,
        # so the userscript's `crossOrigin="anonymous"` clone will fail to load —
        # used by the race-lost+cors-fail smoke test to exercise giveUp().
        if not self.path.startswith('/no-cors/'):
            self.send_header('Access-Control-Allow-Origin', '*')
        super().end_headers()
    def log_message(self, fmt, *args):
        # quiet
        pass

if __name__ == '__main__':
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8767
    root = sys.argv[2] if len(sys.argv) > 2 else '.'
    handler = partial(CorsHandler, directory=root)
    HTTPServer(('127.0.0.1', port), handler).serve_forever()
