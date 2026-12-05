#!/usr/bin/env python3
"""End-to-end browser test of the SCRFD + ArcFace face pipeline inside the REAL dashboard.

Self-contained: starts the Flask app on a free port, drives Chromium with
  * a synthetic camera (canvas stream with a drawn, textured face),
  * a STUBBED ONNX Runtime + fake model files (SCRFD finds the face from frame pixels; the 'embedding' depends on skin
    colour, so 'known person' vs 'stranger' is controllable),
  * a stubbed face-api (68-point landmarks follow a scripted 'actor' that performs the prompted blink / mouth / turn),
  * the real server for enrolment storage and alert intake.
It verifies wiring, decisions, alert behaviour and failure handling. It does NOT measure real recognition accuracy.
Run: python tests/browser_face_e2e.py"""
import base64, hashlib, json, mimetypes, os, socket, subprocess, sys, tempfile, time
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
PUBLIC = ROOT / "public"
USER, PASSWORD = "ROVERADMIN", "Integration-Test-Pass-1"
DET, REC = b"\x01" * 5000, b"\x02" * 5000
sha = lambda b: hashlib.sha256(b).hexdigest()
results = []

def check(name, ok, detail=""):
    results.append((name, bool(ok), detail))
    print(("PASS " if ok else "FAIL ") + name + (" :: " + str(detail)[:400] if detail and not ok else ""))

STUB_ORT = r"""
export const env = { wasm: {} };
export class Tensor { constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; } }
export const InferenceSession = { async create(buf, opts) {
  if (opts.executionProviders[0] === 'webgpu') throw new Error('no webgpu in test');
  const kind = new Uint8Array(buf)[0];
  if (kind === 1) return { inputNames: ['input.1'], outputNames: ['s8','s16','s32','b8','b16','b32','k8','k16','k32'],
    async run(feeds) {
      if ((await (await fetch('/__stubflag', { cache: 'no-store' })).text()) === '1') throw new Error('stub inference failure');
      const x = feeds['input.1'].data, out = {};
      [8, 16, 32].forEach(s => { const n = (640 / s) ** 2 * 2;
        out['s' + s] = { data: new Float32Array(n), dims: [n, 1] }; out['b' + s] = { data: new Float32Array(n * 4), dims: [n, 4] }; out['k' + s] = { data: new Float32Array(n * 10), dims: [n, 10] }; });
      const rawR = x[200 * 640 + 320] * 128 + 127.5;                       // skin-coloured pixel at the face centre => a face is present
      if (rawR > 140) { const k = (25 * 80 + 40) * 2;                       // stride 8, cell (row 25, col 40) -> centre (320, 200)
        out.s8.data[k] = 0.92; out.b8.data.set([10, 10, 10, 10], k * 4);    // box 240..400 x 120..280
        out.k8.data.set([-3.16, -0.78, 3.13, -0.8, 0.0, 2.81, -2.58, 6.5, 2.63, 6.48], k * 10); }
      return out; } };
  return { inputNames: ['data'], outputNames: ['fc1'], async run(feeds) {
    const x = feeds.data.data, p = 112 * 112, b = [0, 0, 0];
    for (let c = 0; c < 3; c++) { let s = 0, n = 0; for (let y = 28; y < 84; y++) for (let xx = 28; xx < 84; xx++) { s += x[c * p + y * 112 + xx]; n++; } b[c] = Math.floor((s / n * 127.5 + 127.5) / 32); }
    const v = new Float32Array(512);
    for (let i = 0; i < 512; i++) v[i] = Math.sin((i + 1) * (b[0] + 1) * 0.37) + Math.cos((i + 1) * (b[1] + 1) * 0.91) + 0.5 * Math.sin((i + 1) * (b[2] + 1) * 1.7);
    return { fc1: { data: v, dims: [1, 512] } }; } };
} };
"""

INIT = r"""
(() => {
  const rnd = (() => { let s = 7; return () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296; })();
  const vec = seed => { let s = seed; return Array.from({length:128}, () => ((s = (s * 1103515245 + 12345) >>> 0) / 4294967296 - 0.5) * 0.2); };
  window.__vec = vec;
  window.__T = { desc: vec(1), faces: true, actor: true, flat: false, mask: 'none', dets: [], skin: [216, 170, 140], eye: 1, mouth: 0, yaw: 0 };
  const cv = document.createElement('canvas'); cv.width = 640; cv.height = 480;
  const c = cv.getContext('2d', { willReadFrequently: true });
  function render(T, withFace) {
    const img = c.createImageData(640, 480), d = img.data, cx = 320, cy = 170, s = 80;
    for (let y = 0; y < 480; y++) for (let x = 0; x < 640; x++) {
      const i = (y * 640 + x) * 4; let r = 70, g = 80, b = 90;
      if (withFace && x > 240 && x < 400 && y > 100 && y < 310) {
        [r, g, b] = T.skin;
        const lower = y > cy + 0.55 * s && y < cy + 1.75 * s;
        if (T.mask === 'white' && lower) { r = 236; g = 236; b = 240; }
        else if (T.mask === 'none' && Math.abs(x - cx) < 0.28 * s && y > cy + 1.06 * s && y < cy + 1.2 * s) { r = 190; g = 80; b = 92; }
        const eye = (Math.abs(x - (cx - 0.5 * s)) < 8 || Math.abs(x - (cx + 0.5 * s)) < 8) && Math.abs(y - cy) < 5;   // dark eyes
        const brow = Math.abs(y - (cy - 0.35 * s)) < 2 && (Math.abs(x - (cx - 0.5 * s)) < 18 || Math.abs(x - (cx + 0.5 * s)) < 18);
        if (!T.flat && (eye || brow)) { r = 60; g = 40; b = 40; }
      }
      d[i] = r + rnd() * 12 - 6; d[i + 1] = g + rnd() * 12 - 6; d[i + 2] = b + rnd() * 12 - 6; d[i + 3] = 255;
    }
    c.putImageData(img, 0, 0);
  }
  render(window.__T, window.__T.faces); setInterval(() => render(window.__T, window.__T.faces), 120);
  window.__snapshot = (skin) => { const T = Object.assign({}, window.__T, { skin, mask: 'none' }); render(T, true); const u = cv.toDataURL('image/png'); render(window.__T, window.__T.faces); return u; };
  const stream = cv.captureStream(15);
  navigator.mediaDevices.getUserMedia = async () => stream;
  // ---- scripted actor: performs whatever live action the page asks for (1 s gesture, 1 s neutral) ----
  setInterval(() => {
    const T = window.__T, f = window.DEFENX_FACE && window.DEFENX_FACE.faces && window.DEFENX_FACE.faces[0], p = f && f.liveChallenge;
    T.eye = 1; T.mouth = 0; T.yaw = 0;
    if (!T.actor || !p) return;
    if (Math.floor(Date.now() / 1000) % 2 === 0) { if (p === 'blink') T.eye = 0.2; else if (p === 'mouth') T.mouth = 1; else if (p === 'turn_left') T.yaw = -0.4; else if (p === 'turn_right') T.yaw = 0.4; }
  }, 80);
  // ---- face-api stub: landmarks (in the 224-px crop frame that face-recognition.js uses) follow the actor ----
  function landmarks(T) {
    const cx = 320, cy = 170, s = 80, p = Array.from({length: 68}, (_, i) => [cx + (i - 34) * 0.02 * s, cy + s]);
    const w = 0.38 * s, h = 0.14 * s * T.eye, L = [cx - s/2, cy], R = [cx + s/2, cy];
    p[36]=[L[0]-w/2,L[1]]; p[39]=[L[0]+w/2,L[1]]; p[37]=[L[0]-w/6,L[1]-h/2]; p[38]=[L[0]+w/6,L[1]-h/2]; p[41]=[L[0]-w/6,L[1]+h/2]; p[40]=[L[0]+w/6,L[1]+h/2];
    p[42]=[R[0]-w/2,R[1]]; p[45]=[R[0]+w/2,R[1]]; p[43]=[R[0]-w/6,R[1]-h/2]; p[44]=[R[0]+w/6,R[1]-h/2]; p[47]=[R[0]-w/6,R[1]+h/2]; p[46]=[R[0]+w/6,R[1]+h/2];
    p[19]=[L[0],cy-0.35*s]; p[24]=[R[0],cy-0.35*s]; p[30]=[cx + T.yaw * s,cy+0.55*s]; p[33]=[cx,cy+0.75*s];
    p[48]=[cx-0.3*s,cy+1.15*s]; p[54]=[cx+0.3*s,cy+1.15*s]; p[51]=[cx,cy+1.05*s]; p[57]=[cx,cy+1.17*s + T.mouth * 0.33 * s];
    for (const i of [49,50]) p[i]=[cx-(52-i)*0.08*s,cy+1.07*s]; for (const i of [52,53]) p[i]=[cx+(i-51)*0.08*s,cy+1.07*s];
    for (const i of [55,56]) p[i]=[cx+(57-i)*0.1*s,cy+1.17*s]; for (const i of [58,59]) p[i]=[cx-(i-57)*0.1*s,cy+1.17*s];
    p[4]=[cx-0.8*s,cy+0.8*s]; p[8]=[cx,cy+1.6*s]; p[12]=[cx+0.8*s,cy+1.6*s*0.5];
    return p;
  }
  // face-recognition.js crops [bbox +35% padding] and scales to <=224 px; map source points into that crop frame
  const toCrop = ([x, y]) => { const bx = 240, by = 120, bw = 160, bh = 160, pad = 0.35, x0 = bx - bw * pad, y0 = by - bh * pad, w = bw * 1.7, sc = Math.min(1, 224 / w); return { x: (x - x0) * sc, y: (y - y0) * sc }; };
  const face = (pts) => ({ detection: { box: { x: 240, y: 100, width: 160, height: 210 }, score: 0.95 }, landmarks: { positions: pts }, descriptor: Float32Array.from(window.__T.desc) });
  const chain = run => ({ withFaceLandmarks() { return this; }, withFaceDescriptors() { return this; }, withFaceDescriptor() { return this; }, then(a, b) { return Promise.resolve().then(run).then(a, b); } });
  window.__enrollCalls = 0;
  window.faceapi = {
    nets: { tinyFaceDetector: { loadFromUri: async () => {} }, faceLandmark68TinyNet: { loadFromUri: async () => {} }, faceRecognitionNet: { loadFromUri: async () => {} } },
    TinyFaceDetectorOptions: function (o) { this.o = o; },
    detectAllFaces: input => chain(() => {
      const T = window.__T;
      if (!(input instanceof HTMLVideoElement)) { window.__enrollCalls++; return [face(landmarks(T).map(([x, y]) => ({ x, y })))]; }   // enrolment photograph
      if (!T.faces) return [];
      return [face(landmarks(T).map(([x, y]) => ({ x, y })))];                                                                         // legacy path
    }),
    detectSingleFace: () => chain(() => (window.__T.faces ? face(landmarks(window.__T).map(p => toCrop(p))) : undefined)),
  };
  window.tf = { ready: async () => {}, setBackend: async () => true };
  window.cocoSsd = { load: async () => ({ detect: async () => (window.__T.dets || []).map(d => Object.assign({}, d)) }) };
  window.__rafGaps = []; let last = performance.now();
  (function loop(t) { window.__rafGaps.push(t - last); last = t; if (window.__rafGaps.length > 600) window.__rafGaps.shift(); requestAnimationFrame(loop); })(last);
})();
"""

def free_port():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p

def start_server(port):
    env = dict(os.environ, SESSION_SECRET="e2e-" + "x" * 40, ADMIN_PASSWORD=PASSWORD, ADMIN_USERNAME=USER,
               FACE_DATA_KEY="NABFF_vQMzUbbiAwhtd9yFg8FfMco0keWXS0XxLg2-4=", COOKIE_SECURE="0", PORT=str(port), HOST="127.0.0.1",
               PYTHONPATH=os.pathsep.join((str(ROOT / "vendor"), str(ROOT / "src"))))
    proc = subprocess.Popen([sys.executable, "run.py"], cwd=ROOT, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)
    for _ in range(60):
        try:
            socket.create_connection(("127.0.0.1", port), 0.3).close(); return proc
        except OSError:
            time.sleep(0.25)
    proc.kill(); raise RuntimeError("server did not start")

def main():
    port = free_port(); BASE = f"http://127.0.0.1:{port}"
    server = start_server(port)
    flag = {"fail": "0"}
    manifest = {"version": "e2e-stub-v1", "licenseAcknowledged": True, "files": {"det_500m.onnx": {"sha256": sha(DET)}, "w600k_mbf.onnx": {"sha256": sha(REC)}}}
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(args=["--no-sandbox"])
            ctx = browser.new_context(viewport={"width": 1280, "height": 900}, permissions=["geolocation", "camera"], geolocation={"latitude": 12.9716, "longitude": 77.5946, "accuracy": 12})
            ctx.add_init_script(INIT)
            errors, posted, responses = [], [], []

            def route(r):
                url = r.request.url
                if "face-api" in url or "tf.min.js" in url or "coco-ssd" in url:
                    return r.fulfill(status=200, content_type="application/javascript", body="/* stubbed */")
                if "cdn.jsdelivr.net/npm/onnxruntime-web" in url:
                    return r.fulfill(content_type="text/javascript", body=STUB_ORT, headers={"access-control-allow-origin": "*"})
                if url.endswith("/__stubflag"):
                    return r.fulfill(content_type="text/plain", body=flag["fail"])
                if url.endswith("/models/face/manifest.json"): return r.fulfill(content_type="application/json", body=json.dumps(manifest))
                if url.endswith("/models/face/det_500m.onnx"): return r.fulfill(content_type="application/octet-stream", body=DET)
                if url.endswith("/models/face/w600k_mbf.onnx"): return r.fulfill(content_type="application/octet-stream", body=REC)
                if url.startswith(BASE):
                    path = url[len(BASE):].split("?")[0].lstrip("/")
                    f = PUBLIC / path   # production serves /public through Workers Assets; Flask does not, so mimic that
                    if path and not path.startswith("api/") and f.is_file() and PUBLIC in f.resolve().parents:
                        return r.fulfill(status=200, content_type=mimetypes.guess_type(str(f))[0] or "application/octet-stream", body=f.read_bytes())
                    return r.continue_()
                return r.abort()
            ctx.route("**/*", route)
            page = ctx.new_page()
            page.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
            page.on("console", lambda m: m.type == "error" and errors.append("console: " + m.text))
            page.on("request", lambda rq: rq.url.endswith("/api/detection-alerts") and rq.method == "POST" and posted.append(json.loads(rq.post_data or "{}")))
            page.on("response", lambda rs: rs.url.endswith("/api/detection-alerts") and rs.request.method == "POST" and responses.append(rs.status))
            cats = lambda: [a["category"] for a in posted]
            rows = lambda: page.inner_text("#faceStatusList")
            bar = lambda: page.inner_text("#faceScanState")

            page.goto(BASE + "/login.html")
            check("admin login", page.request.post(BASE + "/api/login", data={"username": USER, "password": PASSWORD}).ok)
            page.goto(BASE + "/", wait_until="load")
            page.wait_for_timeout(1200)
            check("dashboard loads with the face-AI scripts", page.evaluate("!!window.DEFENX_VISION_CORE && !!window.DEFENX_ALERTS && !!window.DEFENX_FACE && !!window.DEFENX_ARCFACE"))
            page.wait_for_function("DEFENX_ARCFACE.state().status === 'ready'", timeout=20000)
            check("models load automatically in the browser worker (no user action, WASM fallback)", page.evaluate("DEFENX_ARCFACE.state().provider") == "wasm/wasm", page.evaluate("DEFENX_ARCFACE.state()"))

            # ---- enrolment (nobody in front of the camera) ----
            page.evaluate("window.__T.faces = false")
            page.click("#phoneCameraBtn")
            page.wait_for_function("document.querySelector('#roverRealCamera') && document.querySelector('#roverRealCamera').videoWidth > 0", timeout=15000)
            page.evaluate("document.getElementById('adminModal').classList.remove('hidden')")
            page.click("#faceTabBtn")
            page.wait_for_function("document.getElementById('faceStorageNote').textContent.length > 0")
            snap = lambda skin: base64.b64decode(page.evaluate(f"window.__snapshot({json.dumps(skin)})").split(",", 1)[1])
            ref = Path(tempfile.gettempdir()) / "defenx_e2e_ref.png"; ref.write_bytes(snap([216, 170, 140]))
            page.fill("#faceEnrollName", "Asha Rao"); page.set_input_files("#faceEnrollFile", str(ref)); page.check("#faceEnrollConsent")
            page.click("#faceEnrollBtn")
            page.wait_for_function("document.getElementById('faceEnrollMsg').textContent.startsWith('Enrolled') || document.getElementById('faceEnrollMsg').style.color", timeout=20000)
            msg = page.inner_text("#faceEnrollMsg")
            check("reference photo enrolled", msg.startswith("Enrolled Asha Rao"), msg)
            rec = page.evaluate("fetch('/api/face-enrollments').then(r => r.json())")
            blk = (rec.get("enrollments") or [{}])[0].get("arcface") or {}
            check("server stored a versioned ArcFace profile (model, dim, enrollmentVersion, createdAt)",
                  blk.get("model", {}).get("name") == "arcface" and blk["model"].get("dim") == 512 and blk.get("enrollmentVersion") == 2 and bool(blk.get("createdAt")) and len(blk.get("descriptors", [[]])[0]) == 512, blk.get("model"))
            check("legacy face-api descriptor is preserved next to the ArcFace one (rollback-safe)", len((rec["enrollments"][0].get("descriptors") or [[]])[0]) == 128)
            page.evaluate("document.getElementById('adminModal').classList.add('hidden')")
            page.wait_for_timeout(2500)
            check("enrolment created NO alert and never reached the live pipeline", len(posted) == 0 and page.evaluate("DEFENX_FACE.faces.length") == 0, cats())

            # ---- A: known person ----
            page.evaluate("window.__T.faces = true; window.__T.skin = [216, 170, 140]")
            page.wait_for_function("document.getElementById('faceScanState').textContent.startsWith('FACE ID LIVE')", timeout=20000)
            check("status bar shows ArcFace active with the enrolled profile", "ARCFACE 1/1" in bar(), bar())
            page.wait_for_function("document.getElementById('faceStatusList').innerText.includes('FACE RECOGNIZED')", timeout=60000)
            check("known person recognised by name through SCRFD + ArcFace", "Asha Rao" in rows(), rows())
            page.wait_for_timeout(9000)
            check("known person generates NO unknown-person alert", not [c for c in cats() if c.startswith(("unknown", "spoof"))], cats())

            # ---- secure deletion of the obsolete legacy data: ArcFace alone keeps recognising the person ----
            posted.clear(); ident = rec["enrollments"][0]["id"]
            st = page.evaluate("id => fetch('/api/face-enrollments/' + id + '/legacy', {method: 'DELETE', credentials: 'same-origin', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({confirm: true})}).then(r => r.status)", ident)
            after = page.evaluate("fetch('/api/face-enrollments').then(r => r.json())")["enrollments"][0]
            check("legacy purge accepted; ArcFace block, photo and id kept, legacy descriptors gone",
                  st == 200 and after["id"] == ident and after["legacy_removed"] is True and after["descriptors"] == [] and len(after["arcface"]["descriptors"]) == 1, (st, {k: after[k] for k in ("legacy_removed", "descriptors")}))
            page.evaluate("window.dispatchEvent(new Event('defenx-arcface-state')); DEFENX_FACE.reset()")
            page.wait_for_function("document.getElementById('faceStatusList').innerText.includes('FACE RECOGNIZED')", timeout=60000)
            page.wait_for_timeout(6000)
            check("after the purge the person is still recognised by ArcFace, with no alert", "Asha Rao" in rows() and "ARCFACE 1/1" in bar() and not cats(), (rows(), bar(), cats()))

            # ---- known face but no live action (photo-like): never recognised, never alerted ----
            posted.clear(); page.evaluate("window.__T.actor = false; DEFENX_FACE.reset()")
            page.wait_for_function("document.getElementById('faceStatusList').innerText.includes('UNVERIFIED')", timeout=30000)
            page.wait_for_timeout(8000)
            check("matching face WITHOUT a live action stays UNVERIFIED (not RECOGNIZED, no alert)", "UNVERIFIED" in rows() and "RECOGNIZED" not in rows() and not cats(), (rows(), cats()))

            # ---- B: stranger ----
            posted.clear(); page.evaluate("window.__T.skin = [150, 110, 95]; window.__T.actor = false; DEFENX_FACE.reset()")
            page.wait_for_timeout(9000)
            check("stranger that never performs the live action raises no alert", not cats() and "UNKNOWN PERSON" not in rows(), (rows(), cats()))
            page.evaluate("window.__T.actor = true")
            page.wait_for_function("document.getElementById('faceStatusList').innerText.includes('UNKNOWN PERSON')", timeout=60000)
            page.wait_for_function("JSON.parse(localStorage.getItem('defenx_detection_events_v1')||'[]').some(e=>e.category==='unknown_no_mask')", timeout=20000)
            page.wait_for_timeout(8000)
            check("live stranger => UNKNOWN PERSON and exactly ONE alert (deduplicated)", cats().count("unknown_no_mask") == 1 and not [c for c in cats() if c != "unknown_no_mask"], cats())
            check("server accepted the alert", all(s == 200 for s in responses) and len(responses) >= 1, responses)

            # ---- D: spoof cue (face shown on a TV) ----
            posted.clear(); responses.clear()
            page.evaluate("window.__T.skin = [216, 170, 140]; window.__T.dets = [{class:'person',score:0.95,bbox:[230,90,180,240]},{class:'tv',score:0.8,bbox:[180,40,300,300]}]; DEFENX_FACE.reset()")
            page.wait_for_function("document.getElementById('faceStatusList').innerText.includes('SPOOF SUSPECTED')", timeout=60000)
            page.wait_for_timeout(8000)
            check("face on a screen is SPOOF SUSPECTED, never recognised, never an unknown-person alert",
                  "FACE RECOGNIZED" not in rows() and "UNKNOWN PERSON" not in rows() and not [c for c in cats() if c.startswith("unknown")], (rows(), cats()))
            sp = [a for a in posted if a["category"] == "spoof_suspected"]
            check("one spoof_suspected alert, flagged NOT live, accepted by the server", len(sp) == 1 and sp[0].get("live_verified") is False and responses and all(s == 200 for s in responses), (sp, responses))
            page.evaluate("window.__T.dets = []")
            page.wait_for_function("window.ROVER_AI_VISION_COUNTS && window.ROVER_AI_VISION_COUNTS.photo === 0", timeout=40000)  # object detector has forgotten the TV
            page.wait_for_timeout(4500)  # picture cues are remembered for 3.5 s by design (ai-vision.js isSpoofed)

            # ---- C: unclear face (textureless / low contrast) ----
            posted.clear(); page.evaluate("window.__T.flat = true; window.__T.skin = [150, 110, 95]; window.__T.actor = true; DEFENX_FACE.reset()")
            page.wait_for_function("document.getElementById('faceStatusList').innerText.includes('FACE NOT CLEAR')", timeout=40000)
            page.wait_for_timeout(8000)
            check("unclear face stays FACE NOT CLEAR: no identity, no alert (even with the live action performed)",
                  "FACE NOT CLEAR" in rows() and "UNKNOWN PERSON" not in rows() and "RECOGNIZED" not in rows() and not cats(), (rows(), cats()))
            page.evaluate("window.__T.flat = false")
            # E: model failure -------------------------------------------------------------
            posted.clear(); responses.clear(); page.evaluate("window.__T.faces = false; DEFENX_FACE.reset()")
            page.wait_for_timeout(1500); flag["fail"] = "1"
            page.wait_for_function("window.DEFENX_ARCFACE.state().health === 'model_failure'", timeout=30000)
            page.wait_for_timeout(8000)
            check("inference failure raises exactly ONE model_failure alert (and no person alert)", cats().count("model_failure") == 1 and not [c for c in cats() if c.startswith("unknown")], cats())
            check("status bar reports AI UNAVAILABLE instead of inventing people", "AI UNAVAILABLE" in bar(), bar())
            flag["fail"] = "0"
            page.wait_for_function("window.DEFENX_ARCFACE.state().health === 'ok'", timeout=40000)
            page.wait_for_timeout(500)
            check("pipeline recovers by itself and the status bar says so", "ARCFACE 1/1" in bar() and "UNAVAILABLE" not in bar(), bar())

            # ---- camera failure ----
            posted.clear()
            page.evaluate("document.getElementById('roverRealCamera').dispatchEvent(new Event('error'))")
            page.wait_for_function("JSON.parse(localStorage.getItem('defenx_detection_events_v1')||'[]').some(e=>e.category==='camera_failure')", timeout=15000)
            check("camera fault is reported as camera_failure, never as an unknown person", "camera_failure" in cats() and not [c for c in cats() if c.startswith("unknown")], cats())

            # ---- responsiveness and hygiene ----
            gaps = sorted(page.evaluate("window.__rafGaps")); p95 = gaps[int(len(gaps) * 0.95)]
            check("UI stays responsive while AI runs (p95 frame gap < 100 ms)", p95 < 100, f"p95={p95:.1f}ms")
            check("one live video element and no new camera pipeline", page.evaluate("document.querySelectorAll('video').length") <= 2)
            local_ws = [e for e in errors if "WebSocket connection to 'ws://127.0.0.1:" in e and "Unexpected response code: 400" in e]
            check("local Flask harness WebSocket limitation is isolated (live Worker WebSocket remains unverified)", bool(local_ws), len(local_ws))
            bad = [e for e in errors if e not in local_ws and not any(k in e for k in ("Failed to load resource", "net::ERR", "leaflet", "Map", "503", "401"))]
            check("no unexpected browser console / page errors", not bad, bad[:5])
            browser.close()
    finally:
        server.terminate()
    failed = [r for r in results if not r[1]]
    print(f"\n{len(results) - len(failed)}/{len(results)} checks passed")
    sys.exit(1 if failed else 0)

if __name__ == "__main__":
    main()
