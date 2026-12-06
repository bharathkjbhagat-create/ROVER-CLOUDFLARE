"""Browser smoke test using the real pinned local YuNet/SFace and MediaPipe assets."""
from __future__ import annotations
import contextlib
import http.server
import threading
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
PUBLIC = ROOT / "public"

class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass
    def handle_error(self, *_):
        pass


def main():
    handler = lambda *a, **kw: Quiet(*a, directory=str(PUBLIC), **kw)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            page = browser.new_page()
            origin = f"http://127.0.0.1:{server.server_port}"
            external = []
            def local_only(route):
                if route.request.url.startswith(origin + "/"):
                    route.continue_()
                else:
                    external.append(route.request.url)
                    route.abort()
            page.route("**/*", local_only)
            page.goto(origin + "/models/face/manifest.json")
            result = page.evaluate("""async () => {
              const {FACE_CONFIG:C} = await import('/arcface/face-model-config.js?v=20261206-sface-01');
              const {YuNetSFaceEngine} = await import('/arcface/opencv-face-engine.js?v=20261206-sface-01');
              const manifest = await (await fetch(C.manifestUrl)).json();
              const engine = await new YuNetSFaceEngine(C).init(manifest);
              const canvas = document.createElement('canvas'); canvas.width=320; canvas.height=320;
              const detections = engine.detect(canvas, 320, 320);
              const aligned = document.createElement('canvas'); aligned.width=112; aligned.height=112;
              const embedding = await engine.embed(aligned);
              const norm = Math.sqrt(embedding.reduce((s,v)=>s+v*v,0));
              // Load the same classic vision core used by the dashboard before the bridge.
              const coreScript = document.createElement('script');
              coreScript.src = '/vision-core.js?v=20261115-face-match-01';
              document.head.appendChild(coreScript);
              await new Promise((resolve,reject)=>{coreScript.onload=resolve;coreScript.onerror=()=>reject(new Error('vision core script failed'))});
              // Exercise the actual page bridge: it must not report READY until
              // both the SFace worker and the pinned MediaPipe challenge model load.
              const bridgeScript = document.createElement('script');
              bridgeScript.src = '/arcface-bridge.js?v=20261206-sface-03';
              document.head.appendChild(bridgeScript);
              await new Promise((resolve,reject)=>{bridgeScript.onload=resolve;bridgeScript.onerror=()=>reject(new Error('bridge script failed'))});
              const bridge = window.DEFENX_ARCFACE;
              let timeoutHandle;
              const started = await Promise.race([
                bridge.start(),
                new Promise(resolve=>{timeoutHandle=setTimeout(()=>resolve(false),90000)})
              ]);
              clearTimeout(timeoutHandle);
              const usable = bridge.usable();
              const video = document.createElement('video');
              video.muted = true;
              const cameraCanvas = document.createElement('canvas');
              cameraCanvas.width=320; cameraCanvas.height=320;
              const stream = cameraCanvas.captureStream(12);
              video.srcObject = stream;
              await video.play();
              if (video.readyState < 2 || !video.videoWidth) await new Promise((resolve,reject)=>{
                const timeout=setTimeout(()=>reject(new Error('test video did not produce frames')),10000);
                video.addEventListener('loadeddata',()=>{clearTimeout(timeout);resolve()},{once:true});
              });
              const frameResult = await bridge.analyzeFrame(video, performance.now());
              const tag = bridge.modelTag();
              stream.getTracks().forEach(track=>track.stop());
              return {cv:!!engine.cv, detections:detections.length, embeddingLength:embedding.length, norm, bridgeStarted:started, bridgeUsable:usable, bridgeStatus:bridge.state().status, workerModel:tag.name, workerDimension:tag.dim, workerFrame:!!frameResult};
            }""")
            browser.close()
        assert result["cv"] and result["detections"] == 0
        assert result["embeddingLength"] == 128 and 0.98 < result["norm"] < 1.02
        assert result["bridgeStarted"] and result["bridgeUsable"] and result["bridgeStatus"] == "ready"
        assert result["workerModel"] == "sface" and result["workerDimension"] == 128 and result["workerFrame"]
        assert not external, f"unexpected third-party requests during local inference: {external}"
        print("PASS real browser runtime (no third-party requests):", result)
    finally:
        server.shutdown(); server.server_close(); thread.join(timeout=3)

if __name__ == "__main__": main()
