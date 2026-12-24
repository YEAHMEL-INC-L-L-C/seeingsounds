#!/usr/bin/env python3
"""Seeing Sounds UI dev server with live reload.

Serves ui/ on http://127.0.0.1:3000 (same as Go Live / `python3 -m http.server
3000`), and reloads every open page -- including the one inside the JUCE
window -- the moment you save a file in nano or vim.

  * .css saves are hot-swapped without a reload, so Infinity and the piano
    roll keep their state while you tweak colors.
  * Any other save (html/js/fonts/...) reloads the page.

Python standard library only. Works on Linux and macOS.
    python3 scripts/ui-live.py            # serves ./ui on :3000
    python3 scripts/ui-live.py --port 3001
"""
import argparse
import os
import sys
import threading
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

CLIENT = (
    b"<script>/* ss-live */(function(){"
    b"var es=new EventSource('/__live');"
    b"es.onmessage=function(e){"
    b"if(e.data==='css'){document.querySelectorAll('link[rel=stylesheet]').forEach(function(l){"
    b"var u=new URL(l.href);u.searchParams.set('_ss',Date.now());l.href=u.href;});}"
    b"else{location.reload();}};"
    b"})();</script>"
)

# Editor temp files that must not trigger reloads (vim writes a probe file named 4913).
IGNORED_SUFFIXES = ("~", ".swp", ".swo", ".swx", ".tmp")


def ignored(name):
    return name.startswith(".") or name.endswith(IGNORED_SUFFIXES) or name == "4913"


class Changes:
    """A version counter that live-reload connections wait on."""

    def __init__(self):
        self.cond = threading.Condition()
        self.version = 0
        self.kind = "reload"

    def bump(self, kind):
        with self.cond:
            self.version += 1
            self.kind = kind
            self.cond.notify_all()

    def wait(self, seen, timeout):
        with self.cond:
            self.cond.wait_for(lambda: self.version != seen, timeout)
            return self.version, self.kind


def snapshot(root):
    found = {}
    for folder, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if not d.startswith(".")]
        for name in files:
            if ignored(name):
                continue
            path = os.path.join(folder, name)
            try:
                found[path] = os.stat(path).st_mtime_ns
            except FileNotFoundError:
                pass  # deleted between listing and stat; the next pass sees it
    return found


def watch(root, changes, interval):
    before = snapshot(root)
    while True:
        time.sleep(interval)
        after = snapshot(root)
        if after == before:
            continue
        changed = {p for p in after.keys() | before.keys() if after.get(p) != before.get(p)}
        kind = "css" if all(p.endswith(".css") for p in changed) else "reload"
        names = ", ".join(sorted(os.path.relpath(p, root) for p in changed))
        print(f"[ss-live] {time.strftime('%H:%M:%S')} {names} -> {kind}", flush=True)
        changes.bump(kind)
        before = after


class Handler(SimpleHTTPRequestHandler):
    changes = None  # set in main()

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, fmt, *args):
        # Only show problems, not every 200.
        if args and str(args[1])[:1] in ("4", "5"):
            super().log_message(fmt, *args)

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/__live":
            return self.live()
        if path.endswith("/") or path.endswith(".html"):
            return self.html()
        return super().do_GET()

    def html(self):
        target = self.translate_path(self.path)
        if os.path.isdir(target):
            target = os.path.join(target, "index.html")
        if not os.path.isfile(target):
            return super().do_GET()
        with open(target, "rb") as fh:
            body = fh.read()
        at = body.lower().rfind(b"</body>")
        body = body[:at] + CLIENT + body[at:] if at != -1 else body + CLIENT
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def live(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        seen = self.changes.version
        try:
            self.wfile.write(b": connected\n\n")
            self.wfile.flush()
            while True:
                version, kind = self.changes.wait(seen, 15)
                if version == seen:
                    self.wfile.write(b": ping\n\n")
                else:
                    seen = version
                    self.wfile.write(f"data: {kind}\n\n".encode())
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass  # page closed or reloaded


def main():
    repo = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    ap = argparse.ArgumentParser(description="Seeing Sounds UI server with live reload")
    ap.add_argument("dir", nargs="?", default=os.path.join(repo, "ui"), help="folder to serve (default: ui/)")
    ap.add_argument("--port", type=int, default=3000)
    ap.add_argument("--host", default="127.0.0.1", help="127.0.0.1 keeps it private to this machine")
    ap.add_argument("--interval", type=float, default=0.3, help="seconds between file checks")
    args = ap.parse_args()

    root = os.path.abspath(args.dir)
    if not os.path.isdir(root):
        sys.exit(f"[ss-live] no such folder: {root}")

    changes = Changes()
    Handler.changes = changes
    threading.Thread(target=watch, args=(root, changes, args.interval), daemon=True).start()

    try:
        httpd = ThreadingHTTPServer((args.host, args.port), partial(Handler, directory=root))
    except OSError as err:
        sys.exit(f"[ss-live] can't open port {args.port}: {err.strerror}. "
                 f"Is Go Live or another server already using it?")

    print(f"[ss-live] serving {root}")
    print(f"[ss-live] http://{args.host}:{args.port}  (Ctrl-C to stop)", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n[ss-live] stopped")


if __name__ == "__main__":
    main()
