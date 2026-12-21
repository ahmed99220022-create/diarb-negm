#!/usr/bin/env python3
"""Syntax-check every inline <script> block of frontend/index.html with
node --check. Same check as the round-4 regression harness."""
import os, re, subprocess, sys, tempfile

path = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "..", "frontend", "index.html")
html = open(path, encoding="utf-8").read()
blocks = re.findall(r"<script(?![^>]*\bsrc=)[^>]*>(.*?)</script>", html, re.S | re.I)
print("blocks", len(blocks))
fails = []
for i, b in enumerate(blocks):
    with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False, encoding="utf-8") as f:
        f.write(b)
        p = f.name
    try:
        r = subprocess.run(["node", "--check", p], capture_output=True, text=True)
    finally:
        # Coverage-infra P2-14: temp file removed even on exception.
        try:
            os.unlink(p)
        except OSError:
            pass
    if r.returncode != 0:
        fails.append((i, r.stderr[:300]))
print("ok", len(blocks) - len(fails), "fails", fails)
sys.exit(1 if fails else 0)
