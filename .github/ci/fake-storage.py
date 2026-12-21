#!/usr/bin/env python3
"""Tiny fake Supabase Storage for CI (bucket/object/list/delete all 200).
Port from FAKE_STORAGE_PORT (default 3865). Same behavior as the
round-3/4 regression harness fake-storage.py."""
import http.server, json, os

PORT = int(os.environ.get("FAKE_STORAGE_PORT", "3865"))


class H(http.server.BaseHTTPRequestHandler):
    def _ok(self):
        # Coverage-infra P2-14: bounded body — a huge/invalid
        # Content-Length must not OOM the CI box.
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            self.send_response(400); self.end_headers(); return
        if n < 0 or n > 10 * 1024 * 1024:
            self.send_response(413); self.end_headers(); return
        if n:
            self.rfile.read(n)
        path = self.path.split("?")[0]
        ctype = "application/json"
        if "/object/list/" in path:
            body = b"[]"
        elif path.startswith("/storage/v1/bucket/"):
            bucket = path.rsplit("/", 1)[-1]
            body = json.dumps({
                "id": bucket, "name": bucket,
                "public": bucket == "photos",
                "file_size_limit": 5242880,
                "allowed_mime_types": ["image/jpeg", "image/png", "image/webp"],
            }).encode()
        elif self.command == "GET" and "/storage/v1/object/" in path:
            # Object bytes derived from the FILENAME only: the same
            # receipt filename under two users hashes identically
            # (cross-user photo dedup fixtures), different names differ.
            body = b"\x89PNG\r\n\x1a\n" + path.rsplit("/", 1)[-1].encode()
            ctype = "image/png"
        else:
            body = json.dumps({"id": "photos", "name": "photos", "Key": "photos/x"}).encode()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = do_POST = do_PUT = do_DELETE = do_PATCH = _ok

    def log_message(self, *a):
        pass


http.server.ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
