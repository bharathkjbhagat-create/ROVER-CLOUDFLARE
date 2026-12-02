#!/usr/bin/env python3
"""Browser regression test for the hosted YOLO integration.

Uses a local mock backend and a generated browser camera stream. No live YOLO
provider, real camera, identity service, or production data is contacted.
Run: python tests/browser_hosted_yolo.py
"""
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright

PUBLIC = Path(__file__).resolve().parents[1] / "public"
MODE = {"configured": False, "detect": "ok"}
POSTS = []
RESULT = {
    "ok": True,
    "detections": [
        {"class_name": "person", "confidence": 0.9,
         "box": {"x1": 0.2, "y1": 0.2, "x2": 0.5, "y2": 0.8}},
        {"class_name": "car", "confidence": 0.7,
         "box": {"x1": 0.55, "y1": 0.5, "x2": 0.9, "y2": 0.9}},
    ],
    "faces": [
        {"confidence": 0.8, "box": {"x1": 0.25, "y1": 0.22, "x2": 0.35, "y2": 0.35}}
    ],
}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def send_json(self, payload, status=200):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/api/yolo/status":
            return self.send_json({"ok": True, "configured": MODE["configured"]})
        file_path = PUBLIC / ("index.html" if path in ("/", "/index.html") else path.lstrip("/"))
        if not file_path.is_file():
            self.send_response(404)
            self.end_headers()
            return
        content_type = {
            ".html": "text/html", ".js": "application/javascript", ".css": "text/css"
        }.get(file_path.suffix, "application/octet-stream")
        body = file_path.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if self.path.split("?", 1)[0] != "/api/yolo/detect":
            return self.send_json({"ok": True})
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        POSTS.append((self.headers.get("Content-Type"), body[:3], len(body)))
        if MODE["detect"] == "401":
            return self.send_json({"ok": False, "error": "Login required"}, 401)
        if MODE["detect"] == "502":
            return self.send_json({"ok": False, "error": "Hosted YOLO unavailable"}, 502)
        return self.send_json(RESULT)


server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
port = server.server_address[1]
threading.Thread(target=server.serve_forever, daemon=True).start()
BASE_URL = f"http://127.0.0.1:{port}"
results = []


def check(name, condition, detail=""):
    results.append(bool(condition))
    print(("PASS " if condition else "FAIL ") + name + ("" if condition else f" [{detail}]"))


def wait_event(page, predicate, timeout=8000):
    try:
        page.wait_for_function(predicate, timeout=timeout)
        return True
    except Exception:
        return False


INJECT_CAMERA = """() => new Promise(resolve => {
  const canvas = document.createElement('canvas');
  canvas.width = 640; canvas.height = 480;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#456'; ctx.fillRect(0, 0, 640, 480);
  const video = document.createElement('video');
  video.muted = true; video.playsInline = true; video.autoplay = true;
  video.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:cover';
  video.srcObject = canvas.captureStream(20);
  document.getElementById('cameraViewport').appendChild(video);
  video.play().catch(() => {});
  video.onloadeddata = () => resolve(true);
  setTimeout(() => resolve(video.readyState >= 2), 3000);
})"""

with sync_playwright() as playwright:
    browser = playwright.chromium.launch(args=["--autoplay-policy=no-user-gesture-required"])
    for label, viewport, mobile in (
        ("desktop", {"width": 1280, "height": 900}, False),
        ("mobile", {"width": 390, "height": 844}, True),
    ):
        context = browser.new_context(viewport=viewport, is_mobile=mobile, has_touch=mobile)
        context.route(
            "**/*",
            lambda route: route.continue_()
            if route.request.url.startswith(BASE_URL)
            else route.fulfill(status=200, content_type="application/javascript", body="/* external dependency stub */"),
        )
        page = context.new_page()
        page_errors = []
        page.on("pageerror", lambda error: page_errors.append(str(error)))
        page.goto(BASE_URL + "/index.html", wait_until="load")
        page.wait_for_function("!!window.DEFENX_HOSTED_YOLO")
        page.evaluate("""() => {
          window.__hostedYoloEvents = [];
          window.addEventListener('defenx-hosted-yolo-status', e => window.__hostedYoloEvents.push(e.detail));
        }""")

        # Unconfigured service must fail safely without uploading a frame.
        MODE.update(configured=False, detect="ok")
        POSTS.clear()
        page.evaluate("() => window.DEFENX_HOSTED_YOLO.start()")
        unconfigured = wait_event(
            page, "window.__hostedYoloEvents.some(e => e.message.includes('NOT CONFIGURED'))"
        )
        check(f"[{label}] unconfigured service reports actionable status", unconfigured)
        check(f"[{label}] unconfigured service sends no camera frame", not POSTS)

        # Configured service processes a real browser-generated video frame.
        MODE.update(configured=True, detect="ok")
        check(f"[{label}] generated camera stream becomes available", page.evaluate(INJECT_CAMERA))
        POSTS.clear()
        page.evaluate("() => window.DEFENX_HOSTED_YOLO.start()")
        detected = wait_event(
            page, "window.__hostedYoloEvents.some(e => e.state === 'active' && e.message.includes('2 OBJECT(S)'))"
        )
        check(f"[{label}] successful inference reports object/person/face counts", detected)
        check(f"[{label}] request is a JPEG frame", bool(POSTS) and POSTS[0][0] == "image/jpeg"
              and POSTS[0][1] == b"\xff\xd8\xff" and 0 < POSTS[0][2] < 1_500_000,
              POSTS[:1])
        drawn = page.evaluate("""() => {
          const c = document.querySelector('.hostedYoloCanvas');
          if (!c || !c.width || !c.height) return false;
          const data = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
          for (let i = 3; i < data.length; i += 4) if (data[i]) return true;
          return false;
        }""")
        check(f"[{label}] detection overlay is rendered", drawn)

        # A provider error clears stale overlays and retries; session expiry stops.
        MODE["detect"] = "502"
        failed = wait_event(
            page, "window.__hostedYoloEvents.some(e => e.state === 'error' && e.message.includes('DETECTION FAILED'))",
            timeout=10000,
        )
        check(f"[{label}] upstream error is surfaced and retried", failed)
        cleared = page.evaluate("""() => {
          const c = document.querySelector('.hostedYoloCanvas');
          if (!c) return false;
          const data = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
          for (let i = 3; i < data.length; i += 4) if (data[i]) return false;
          return true;
        }""")
        check(f"[{label}] stale overlay is cleared after an error", cleared)

        MODE["detect"] = "ok"
        recovered = wait_event(
            page, "window.__hostedYoloEvents.some(e => e.state === 'active')", timeout=15000
        )
        check(f"[{label}] service recovers when backend becomes available", recovered)

        MODE["detect"] = "401"
        expired = wait_event(
            page, "window.__hostedYoloEvents.some(e => e.message.includes('SESSION EXPIRED'))",
            timeout=10000,
        )
        check(f"[{label}] expired session stops inference", expired
              and not page.evaluate("() => window.DEFENX_HOSTED_YOLO.isRunning()"))

        page.evaluate("() => window.DEFENX_HOSTED_YOLO.stop()")
        stopped = page.evaluate("() => !window.DEFENX_HOSTED_YOLO.isRunning()")
        check(f"[{label}] stop API reliably stops hosted inference", stopped)
        check(f"[{label}] no uncaught browser errors", not page_errors, page_errors)
        context.close()
    browser.close()
server.shutdown()
print(f"\n{sum(results)}/{len(results)} browser checks passed")
sys.exit(0 if all(results) else 1)
