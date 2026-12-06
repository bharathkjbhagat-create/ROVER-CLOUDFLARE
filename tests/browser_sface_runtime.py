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
              const lm = await import('/arcface/face-liveness.js?v=20261206-sface-01');
              const landmarker = await lm.createMediaPipeLandmarker(C.liveness.mediapipe);
              const landmarks = landmarker && landmarker.landmarksFor(canvas, [0,0,320,320], performance.now());
              landmarker && landmarker.close();
              const worker = new Worker('/arcface/face-ai-worker.js?v=20261206-sface-01', {type:'module'});
              const ready = await new Promise((resolve,reject)=>{
                const timeout=setTimeout(()=>reject(new Error('worker init timeout')),60000);
                worker.onmessage=e=>{if(e.data.type==='ready'){clearTimeout(timeout);resolve(e.data)}else if(e.data.type==='error'){clearTimeout(timeout);reject(new Error(e.data.message))}};
                worker.onerror=e=>{clearTimeout(timeout);reject(new Error(e.message||'worker error'))};
                worker.postMessage({type:'init'});
              });
              const blank = document.createElement('canvas'); blank.width=320; blank.height=320;
              const frame = await createImageBitmap(blank);
              const analysis = await new Promise((resolve,reject)=>{
                const timeout=setTimeout(()=>reject(new Error('worker analysis timeout')),15000);
                worker.onmessage=e=>{if(e.data.type==='analysis'){clearTimeout(timeout);resolve(e.data)}else if(e.data.type==='error'){clearTimeout(timeout);reject(new Error(e.data.message))}};
                worker.postMessage({type:'analyze',id:1,bitmap:frame,opts:{embed:false,spoof:false,roi:null}},[frame]);
              });
              worker.terminate();
              return {cv:!!engine.cv, detections:detections.length, embeddingLength:embedding.length, norm, mediapipe:!!landmarker, blankLandmarks:landmarks===null, workerModel:ready.model.name, workerDimension:ready.model.dim, workerFaces:analysis.faces.length};
            }""")
            browser.close()
        assert result["cv"] and result["detections"] == 0
        assert result["embeddingLength"] == 128 and 0.98 < result["norm"] < 1.02
        assert result["mediapipe"] and result["blankLandmarks"]
        assert result["workerModel"] == "sface" and result["workerDimension"] == 128 and result["workerFaces"] == 0
        assert not external, f"unexpected third-party requests during local inference: {external}"
        print("PASS real browser runtime (no third-party requests):", result)
    finally:
        server.shutdown(); server.server_close(); thread.join(timeout=3)

if __name__ == "__main__": main()
