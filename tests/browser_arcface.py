#!/usr/bin/env python3
"""Headless-Chromium test of the face-AI worker + bridge + pipeline with a STUBBED ONNX Runtime and fake models.

Verifies in a real browser: module-worker start-up, manifest / licence / integrity gates, WebGPU->WASM fallback,
full-frame detection -> alignment -> embedding round trip, enrollment records, tracking + temporal evidence through
the worker, optional anti-spoof model, one-frame-in-flight backpressure, failure reporting + recovery, ORT hash pin.
It does NOT test recognition accuracy (the stub is not a face model). Run: python tests/browser_arcface.py"""
import hashlib, json, sys, threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from playwright.sync_api import sync_playwright

PUBLIC = Path(__file__).resolve().parents[1] / "public"
DET, REC, AS = b"\x01" * 5000, b"\x02" * 5000, b"\x03" * 5000
sha = lambda b: hashlib.sha256(b).hexdigest()

STUB_ORT = r"""
export const env = { wasm: {} };
export class Tensor { constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; } }
let runs = 0;
export const InferenceSession = { async create(buf, opts) {
  if (opts.executionProviders[0] === 'webgpu') throw new Error('webgpu unavailable in test');
  const kind = new Uint8Array(buf)[0];
  if (kind === 1) return { inputNames: ['input.1'], outputNames: ['s8','s16','s32','b8','b16','b32','k8','k16','k32'],
    async run() {
      if (__CRASH__ && !globalThis.__crashed) { globalThis.__crashed = true; setTimeout(() => { throw new Error('stub worker crash'); }, 0); await new Promise(r => setTimeout(r, 100)); }
      if (__FAIL_FIRST__ && ++runs <= 3) throw new Error('stub inference failure');
      const out = {};
      [8, 16, 32].forEach(s => { const n = (640 / s) ** 2 * 2;
        out['s' + s] = { data: new Float32Array(n), dims: [n, 1] };
        out['b' + s] = { data: new Float32Array(n * 4), dims: [n, 4] };
        out['k' + s] = { data: new Float32Array(n * 10), dims: [n, 10] }; });
      const k = (20 * 40 + 20) * 2;                       // stride 16, cell (row 20, col 20) -> centre (320,320)
      out.s16.data[k] = 0.9; out.b16.data.set([4, 4, 4, 4], k * 4);   // box 256..384
      out.k16.data.set([-1.58, -0.39, 1.56, -0.4, 0.0, 1.4, -1.29, 3.25, 1.31, 3.24], k * 10);   // frontal ArcFace-template landmarks
      return out; } };
  if (kind === 3) return { inputNames: ['in'], outputNames: ['logits'], async run(feeds) {
    const x = feeds.in.data; let r = 0; for (let i = 0; i < 80 * 80; i++) r += x[2 * 6400 + i]; r /= 6400;   // BGR plane 2 = red channel
    return { logits: { data: Float32Array.from(r > 150 ? [6, 0, 0] : [0, 6, 0]), dims: [1, 3] } }; } };    // very red => "spoof"
  return { inputNames: ['data'], outputNames: ['fc1'], async run(feeds) {
    const x = feeds.data.data, p = 112 * 112, m = [0, 0, 0];
    for (let c = 0; c < 3; c++) { let s = 0; for (let i = 0; i < p; i++) s += x[c * p + i]; m[c] = Math.round(s / p * 4) / 4; }
    const v = new Float32Array(512);
    for (let i = 0; i < 512; i++) v[i] = Math.sin((i + 1) * (0.5 + m[0]) * 0.37) + Math.cos((i + 1) * (0.3 + m[1]) * 0.91) + 0.5 * Math.sin((i + 1) * (0.2 + m[2]) * 1.7);
    return { fc1: { data: v, dims: [1, 512] } }; } };
} };
"""
PAGE = "<!doctype html><meta charset=utf-8><body><script src='/vision-core.js'></script><script src='/arcface-bridge.js'></script></body>"
HELPERS = """
window.makeImg = (r, g, b, seed) => new Promise(res => {
  const c = document.createElement('canvas'); c.width = 640; c.height = 480; const x = c.getContext('2d');
  x.fillStyle = `rgb(${r},${g},${b})`; x.fillRect(0, 0, 640, 480);
  const d = x.getImageData(0, 0, 640, 480); let s = seed;
  for (let i = 0; i < d.data.length; i += 4) { s = (s * 1664525 + 1013904223) >>> 0; const n = (s >>> 24) - 128; d.data[i] += n / 2; d.data[i + 1] += n / 2; d.data[i + 2] += n / 2; }
  x.putImageData(d, 0, 0); const im = new Image(); im.onload = () => res({ img: im, canvas: c }); im.src = c.toDataURL();
});
"""

FAST_RETRY = ("retryDelaysMs: [5000, 15000, 45000, 120000]", "retryDelaysMs: [150, 250, 400]")

ROI_ON = ("roi: { enabled: false,", "roi: { enabled: true,")

def new_page(browser, port, manifest, fail_first=False, with_antispoof=True, ort_abort=False, net=None, fast_retry=False, crash_first=False, insecure=False, roi=False):
    # ROI detection is off by default; roi=True switches it on for roi_case only (the stub detector is not content-aware,
    # so it would 'lose' a face shown as a zoomed crop in any other scenario).
    # net: {"fail": n} -> the next n manifest requests die like a dropped connection (set it to 0 to "restore the network")
    ctx = browser.new_context()
    errors = []
    def manifest_route(r):
        if net is not None and net.get("fail", 0) > 0:
            net["fail"] -= 1; net["hits"] = net.get("hits", 0) + 1
            return r.abort()
        if manifest is None: return r.fulfill(status=404, body="no")
        return r.fulfill(content_type="application/json", body=json.dumps(manifest))
    ctx.route("**/models/face/manifest.json", manifest_route)
    edits = ([FAST_RETRY] if fast_retry else []) + ([ROI_ON] if roi else [])
    def cfg_route(r):
        # Read the fixture from disk instead of fetching it through the test server again. This avoids
        # a second loopback request from Playwright's route handler, which can be refused on Windows
        # after the intentionally-aborted model network tests.
        body = (PUBLIC / "arcface" / "face-model-config.js").read_text(encoding="utf-8")
        for old, new in edits: body = body.replace(old, new)
        r.fulfill(status=200, content_type="text/javascript", body=body)
    if edits: ctx.route("**/arcface/face-model-config.js", cfg_route)
    if insecure:
        ctx.add_init_script("Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });")
    ctx.route("**/models/face/det_500m.onnx", lambda r: r.fulfill(content_type="application/octet-stream", body=DET))
    ctx.route("**/models/face/w600k_mbf.onnx", lambda r: r.fulfill(content_type="application/octet-stream", body=REC))
    ctx.route("**/models/face/antispoof.onnx", lambda r: r.fulfill(content_type="application/octet-stream", body=AS))
    stub = STUB_ORT.replace("__FAIL_FIRST__", "true" if fail_first else "false")
    ort_loads = [0]
    def ort_route(r):
        ort_loads[0] += 1
        body = stub.replace("__CRASH__", "true" if (crash_first and ort_loads[0] == 1) else "false")   # only the FIRST worker crashes
        r.fulfill(content_type="text/javascript", body=body, headers={"access-control-allow-origin": "*"})
    if ort_abort:
        ctx.route("https://cdn.jsdelivr.net/**", lambda r: r.abort())
    else:
        ctx.route("https://cdn.jsdelivr.net/**", ort_route)
    ctx.route("**/arcface-test.html", lambda r: r.fulfill(content_type="text/html", body=PAGE))
    page = ctx.new_page()
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(f"http://127.0.0.1:{port}/arcface-test.html")
    page.evaluate(HELPERS)
    return ctx, page, errors

WAIT_READY = """async (ms) => { const t = Date.now(); while (Date.now() - t < ms) { if (DEFENX_ARCFACE.state().status === 'ready') return true; await new Promise(r => setTimeout(r, 50)); } return false; }"""

def gate_case(browser, port, manifest, reason, **kw):
    ctx, page, errors = new_page(browser, port, manifest, **kw)
    ready = page.evaluate("DEFENX_ARCFACE.start()")
    state = page.evaluate("DEFENX_ARCFACE.state()")
    assert ready is False and reason in state["reason"], state
    assert page.evaluate("DEFENX_ARCFACE.usable()") is False
    assert page.evaluate("DEFENX_ARCFACE.analyzeFrame(document.body, 1)") is None   # a failed load answers "no result", never "unknown"
    assert not errors, errors
    ctx.close()

def full_case(browser, port, manifest):
    ctx, page, errors = new_page(browser, port, manifest)
    assert page.evaluate("DEFENX_ARCFACE.start()") is True
    state = page.evaluate("DEFENX_ARCFACE.state()")
    assert state["provider"] == "wasm/wasm" and state["antispoof"] is True, state       # WebGPU attempt failed -> WASM fallback
    r = page.evaluate("""async () => {
      const api = DEFENX_ARCFACE, A = await makeImg(40, 60, 200, 1), B = await makeImg(60, 200, 80, 2), C = await makeImg(128, 128, 128, 3), RED = await makeImg(220, 40, 40, 4);
      const eA = await api.embedCanvas(A.canvas), eB = await api.embedCanvas(B.canvas), eFlat = await api.embedCanvas((() => { const c = document.createElement('canvas'); c.width = 640; c.height = 480; const x = c.getContext('2d'); x.fillStyle = '#808080'; x.fillRect(0, 0, 640, 480); return c; })());
      const model = api.modelTag();
      const rec = (id, name, e) => ({ id, name, arcface: { model, quant: 127, descriptors: [e.quant] } });
      const n = api.setGallery([rec('a', 'Alice', eA), rec('b', 'Bob', eB)]);
      const pipe = api.pipeline();
      const verdict = async (img, shots = 10) => {
        pipe.reset(); let st = null, now = 100000 * (Math.random() + 1);
        for (let i = 0; i < shots; i++, now += 400) { const r = await api.analyzeFrame(img, now); if (!r) return { fail: i }; }
        const t = pipe.active[0], d = pipe.data(t);
        return { temporal: d.temporal.arcface.evaluate(now), quality: d.quality, spoof: d.spoof.verdict(now), box: d.box.map(Math.round) };
      };
      const out = { n, quantLen: eA.quant.length, flat: eFlat, model };
      out.alice = await verdict(A.img); out.bob = await verdict(B.img); out.stranger = await verdict(C.img); out.red = await verdict(RED.img);
      // backpressure: while one frame is in flight another is dropped, not queued
      const before = api.stats().dropped;
      const both = await Promise.all([api.analyzeFrame(A.img, 5e6), api.analyzeFrame(A.img, 5e6 + 10)]);
      out.concurrent = { first: !!both[0], second: both[1], dropped: api.stats().dropped - before };
      out.stats = api.stats(); out.events = pipe.drainEvents().map(e => e.event);
      return out;
    }""")
    assert r["n"] == 2 and r["quantLen"] == 512 and r["model"]["name"] == "arcface" and r["model"]["dim"] == 512, r
    assert r["flat"]["ok"] is False and "blurred" in r["flat"]["reasons"], r["flat"]                    # a flat, textureless photo is refused at enrollment
    assert r["alice"]["temporal"]["state"] == "RECOGNIZED" and r["alice"]["temporal"]["name"] == "Alice", r["alice"]
    assert r["bob"]["temporal"]["state"] == "RECOGNIZED" and r["bob"]["temporal"]["name"] == "Bob", r["bob"]
    assert r["stranger"]["temporal"]["state"] == "UNKNOWN", r["stranger"]
    assert r["alice"]["box"] == [256, 256, 384, 384], r["alice"]["box"]
    assert r["alice"]["spoof"]["verdict"] == "LIVE CANDIDATE" and r["red"]["spoof"]["verdict"] == "SPOOF SUSPECTED", (r["alice"]["spoof"], r["red"]["spoof"])
    assert r["concurrent"]["first"] is True and r["concurrent"]["second"] is None and r["concurrent"]["dropped"] == 1, r["concurrent"]
    assert r["stats"]["frames"] > 30 and r["stats"]["detectMs"] >= 0 and r["stats"]["errors"] == 0, r["stats"]
    assert not errors, errors
    ctx.close()

def failure_recovery_case(browser, port, manifest):
    ctx, page, errors = new_page(browser, port, manifest, fail_first=True)
    assert page.evaluate("DEFENX_ARCFACE.start()") is True
    r = page.evaluate("""async () => {
      const api = DEFENX_ARCFACE, A = await makeImg(40, 60, 200, 1), pipe = api.pipeline(), res = [];
      for (let i = 0; i < 3; i++) res.push(await api.analyzeFrame(A.img, 1000 + i * 400));   // three stub inference failures
      const failed = { results: res, health: api.state().health, usable: api.usable(), events: pipe.drainEvents().map(e => e.event) };
      const next = await api.analyzeFrame(A.img, 5000);                                          // the probe after failure
      return { failed, recovered: !!next, health: api.state().health, usable: api.usable(), events: pipe.drainEvents().map(e => e.event), faces: pipe.active.length };
    }""")
    assert r["failed"]["results"] == [None, None, None] and r["failed"]["health"] == "model_failure" and r["failed"]["usable"] is False, r
    assert r["failed"]["events"].count("MODEL_FAILURE") == 1, r["failed"]["events"]              # reported once, not per frame
    assert r["recovered"] is True and r["health"] == "ok" and r["usable"] is True and "RECOVERED" in r["events"], r
    assert not errors, errors
    ctx.close()

def network_recovery_case(browser, port, manifest):
    """The network drops while the models load: ArcFace stays off (never 'unknown'), retries by itself, then becomes usable."""
    net = {"fail": 2}
    ctx, page, errors = new_page(browser, port, manifest, net=net, fast_retry=True)
    assert page.evaluate("DEFENX_ARCFACE.start()") is False
    st = page.evaluate("DEFENX_ARCFACE.state()")
    assert st["status"] == "error" and st["reason"] == "manifest_unreachable" and st["retrying"] is True, st
    assert page.evaluate("DEFENX_ARCFACE.analyzeFrame(document.body, 1)") is None          # down: no result, not an 'unknown person'
    assert page.evaluate(WAIT_READY, 6000) is True, page.evaluate("DEFENX_ARCFACE.state()")
    st = page.evaluate("DEFENX_ARCFACE.state()")
    assert st["status"] == "ready" and st["retrying"] is False and st["attempts"] >= 3 and net["hits"] == 2, (st, net)
    stats = page.evaluate("DEFENX_ARCFACE.stats()")
    assert stats["loadMs"]["totalMs"] > 0 and stats["loadMs"]["readyMs"] >= stats["loadMs"]["totalMs"] and stats["loadAttempts"] == st["attempts"], stats
    ok = page.evaluate("""async () => { const A = await makeImg(40, 60, 200, 1); return !!(await DEFENX_ARCFACE.analyzeFrame(A.img, 1000)); }""")
    assert ok is True and page.evaluate("DEFENX_ARCFACE.usable()") is True
    assert not errors, errors
    ctx.close()

def permanent_failure_not_retried_case(browser, port, manifest):
    """Models not deployed (404) is a configuration problem: no retry storm against the server."""
    ctx, page, errors = new_page(browser, port, None, fast_retry=True)
    assert page.evaluate("DEFENX_ARCFACE.start()") is False
    page.wait_for_timeout(1200)                                                            # far longer than the 150-400 ms test delays
    st = page.evaluate("DEFENX_ARCFACE.state()")
    assert st["reason"] == "manifest_missing" and st["retrying"] is False and st["attempts"] == 1, st
    assert not errors, errors
    ctx.close()

def online_event_case(browser, port, manifest):
    """Retries use their default (long) delays; the browser's 'online' event restarts the load immediately."""
    net = {"fail": 10**6}
    ctx, page, errors = new_page(browser, port, manifest, net=net)
    assert page.evaluate("DEFENX_ARCFACE.start()") is False
    st = page.evaluate("DEFENX_ARCFACE.state()")
    assert st["retrying"] is True and st["retryInMs"] > 3000, st                         # default first back-off is 5 s
    net["fail"] = 0                                                                        # network restored
    page.evaluate("window.dispatchEvent(new Event('online'))")
    assert page.evaluate(WAIT_READY, 4000) is True, page.evaluate("DEFENX_ARCFACE.state()")
    assert not errors, errors
    ctx.close()

def worker_crash_recovery_case(browser, port, manifest):
    """The worker dies mid-session: the dashboard keeps working on face-api meanwhile; a fresh worker is started."""
    ctx, page, errors = new_page(browser, port, manifest, crash_first=True, fast_retry=True)
    assert page.evaluate("DEFENX_ARCFACE.start()") is True
    r = page.evaluate("""async () => {
      const api = DEFENX_ARCFACE, A = await makeImg(40, 60, 200, 1), seen = [];
      window.addEventListener('defenx-arcface-state', (e) => seen.push(e.detail.status + ':' + e.detail.reason));
      const first = await api.analyzeFrame(A.img, 1000);          // the worker dies during this frame
      await new Promise(r => setTimeout(r, 120));
      return { first, seen, usableDuringOutage: seen.includes('error:worker_crashed') ? false : null };
    }""")
    assert r["first"] is None and "error:worker_crashed" in r["seen"], r                  # the crash was seen and reported as a coded reason, not as 'unknown'
    assert page.evaluate(WAIT_READY, 6000) is True, page.evaluate("DEFENX_ARCFACE.state()")
    ok = page.evaluate("""async () => { const A = await makeImg(40, 60, 200, 1); let r; for (let i = 0; i < 3; i++) r = await DEFENX_ARCFACE.analyzeFrame(A.img, 9000 + i * 400); return !!r && DEFENX_ARCFACE.pipeline().active.length === 1; }""")
    final = page.evaluate("({ usable: DEFENX_ARCFACE.usable(), state: DEFENX_ARCFACE.state() })")
    assert ok is True and final["usable"] is True and final["state"]["attempts"] >= 2, (ok, final)
    ctx.close()

def insecure_context_case(browser, port, manifest):
    """Plain http (not localhost): a named reason, no retries, no TypeError from missing crypto.subtle."""
    ctx, page, errors = new_page(browser, port, manifest, insecure=True, fast_retry=True)
    assert page.evaluate("DEFENX_ARCFACE.start()") is False
    page.wait_for_timeout(700)
    st = page.evaluate("DEFENX_ARCFACE.state()")
    assert st["reason"] == "insecure_context" and st["retrying"] is False and st["attempts"] == 0, st
    assert not errors, errors
    ctx.close()

def roi_case(browser, port, manifest):
    """ROI detection through the real worker: the crop is detected, results are mapped back to FULL-frame pixels."""
    ctx, page, errors = new_page(browser, port, manifest, roi=True)
    assert page.evaluate("DEFENX_ARCFACE.start()") is True
    r = page.evaluate("""async () => {
      const api = DEFENX_ARCFACE, A = await makeImg(40, 60, 200, 1), pipe = api.pipeline(); pipe.reset();
      let raw = null; const ingest = pipe.ingest.bind(pipe); pipe.ingest = (res, n) => { raw = res; return ingest(res, n); };   // tap the worker's raw result
      const rows = []; let now = 500000;
      for (let i = 0; i < 16; i++, now += 100) {
        const roi = pipe.analysisOptions(now).roi;
        raw = null;
        const res = await api.analyzeFrame(A.img, now);
        rows.push({ roi, ok: !!res, box: raw && raw.faces[0] ? raw.faces[0].box : null, echoed: raw ? raw.roi : undefined });
      }
      return { rows, stats: api.stats(), cfg: api.config().frame.roi };
    }""")
    rois = [x for x in r["rows"] if x["roi"]]
    assert r["cfg"]["enabled"] is True and len(rois) >= 1 and r["stats"]["roiFrames"] == len(rois), (len(rois), r["stats"])
    assert r["rows"][0]["roi"] is None, r["rows"][0]                                    # nothing tracked yet: full frame
    for x in rois:
        roi = x["roi"]; k = min(640 / roi["w"], 640 / roi["h"])                           # stub always reports a box at 256..384 in network pixels
        want = [roi["x"] + 256 / k, roi["y"] + 256 / k, roi["x"] + 384 / k, roi["y"] + 384 / k]
        assert x["ok"] and x["box"] and x["echoed"] == roi and all(abs(a - b) < 0.01 for a, b in zip(x["box"], want)), (x, want)
        assert 0 <= roi["x"] and roi["x"] + roi["w"] <= 640 and 0 <= roi["y"] and roi["y"] + roi["h"] <= 480
    assert not errors, errors
    ctx.close()

def ort_pin_case(browser, port, manifest):
    ctx, page, errors = new_page(browser, port, manifest)
    r = page.evaluate("""async (hash) => {
      const rt = await import('/arcface/face-ai-runtime.js');
      const cfg = (sha) => ({ ort: { base: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/', module: 'ort.all.min.mjs', moduleSha256: sha } });
      const bad = await rt.loadOrt(cfg('0'.repeat(64))).then(() => 'loaded', e => e.message);
      const good = await rt.loadOrt(cfg(hash)).then(o => typeof o.InferenceSession, e => e.message);
      return { bad, good };
    }""", sha(STUB_ORT.replace("__FAIL_FIRST__", "false").replace("__CRASH__", "false").encode()))
    assert r["bad"] == "ort_integrity_failed" and r["good"] == "object", r
    ctx.close()

def main():
    class Quiet(SimpleHTTPRequestHandler):
        def log_message(self, *a): pass
    handler = partial(Quiet, directory=str(PUBLIC))
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    port = server.server_address[1]
    files = {"det_500m.onnx": {"sha256": sha(DET)}, "w600k_mbf.onnx": {"sha256": sha(REC)}, "antispoof.onnx": {"sha256": sha(AS)}}
    good = {"version": "test-v1", "licenseAcknowledged": True, "files": files}
    results = []
    with sync_playwright() as p:
        browser = p.chromium.launch(args=["--no-sandbox"])
        cases = [
            ("detect -> align -> embed -> track -> match through the real worker (WASM fallback, anti-spoof, backpressure)", lambda: full_case(browser, port, good)),
            ("inference failure -> MODEL_FAILURE reported once, never 'unknown'; one good frame recovers", lambda: failure_recovery_case(browser, port, good)),
            ("ONNX Runtime module pin: wrong hash refused, right hash loads", lambda: ort_pin_case(browser, port, good)),
            ("network drops while models load -> retried automatically, never 'unknown', then usable (+ load-time stats)", lambda: network_recovery_case(browser, port, good)),
            ("models not deployed (404) -> permanent: no retry storm", lambda: permanent_failure_not_retried_case(browser, port, good)),
            ("browser 'online' event restarts a stalled load immediately", lambda: online_event_case(browser, port, good)),
            ("worker crash -> face-api keeps matching, fresh worker restores ArcFace", lambda: worker_crash_recovery_case(browser, port, good)),
            ("ROI detection: crop -> detect -> boxes mapped back to full-frame pixels", lambda: roi_case(browser, port, good)),
            ("insecure context -> named reason, not retried", lambda: insecure_context_case(browser, port, good)),
            ("licence not acknowledged -> disabled", lambda: gate_case(browser, port, dict(good, licenseAcknowledged=False), "license_not_acknowledged")),
            ("tampered model -> refused", lambda: gate_case(browser, port, dict(good, files=dict(files, **{"det_500m.onnx": {"sha256": "0" * 64}})), "model_integrity_failed")),
            ("manifest missing -> disabled", lambda: gate_case(browser, port, None, "manifest_missing")),
            ("runtime CDN unreachable -> disabled", lambda: gate_case(browser, port, good, "ort_load_failed", ort_abort=True)),
            ("incomplete manifest -> disabled", lambda: gate_case(browser, port, dict(good, files={"det_500m.onnx": files["det_500m.onnx"]}), "manifest_incomplete")),
        ]
        for name, fn in cases:
            try:
                fn(); results.append((name, True, ""))
            except Exception as exc:
                results.append((name, False, repr(exc)[:600]))
        browser.close()
    for name, ok, why in results: print(("PASS " if ok else "FAIL ") + name + (" :: " + why if why else ""))
    print(f"ArcFace browser test: {sum(ok for _, ok, _ in results)}/{len(results)} passed")
    sys.exit(0 if all(ok for _, ok, _ in results) else 1)

if __name__ == "__main__":
    main()
