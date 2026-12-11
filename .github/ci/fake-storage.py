#!/usr/bin/env python3
"""Tiny fake Supabase Storage for CI (bucket/object/list/delete all 200).
Port from FAKE_STORAGE_PORT (default 3865). Same behavior as the
round-3/4 regression harness fake-storage.py."""
import http.server, json, os

PORT = int(os.environ.get("FAKE_STORAGE_PORT", "3865"))


class H(http.server.BaseHTTPRequestHandler):
    def _ok(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n:
            self.rfile.read(n)
        body = json.dumps({"id": "photos", "name": "photos", "Key": "photos/x"}).encode()
        if self.path.endswith("/list/photos"):
            body = b"[]"
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = do_POST = do_PUT = do_DELETE = do_PATCH = _ok

    def log_message(self, *a):
        pass


http.server.ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
