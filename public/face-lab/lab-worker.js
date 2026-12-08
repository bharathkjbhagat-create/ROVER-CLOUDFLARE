// Upgraded high-speed OpenCV.js WASM YuNet + SFace worker for DEFENX Face Lab.
// Key fixes over production worker:
//  1. Runs YuNet detection on a reused 320px-max OffscreenCanvas (2-4x faster in WASM!)
//     while mapping boxes & 5-pt landmarks back to the full 640px frame for crisp 112x112 SFace alignment.
//  2. Only calls detector.setInputSize() when detection dimensions actually change (avoids graph reallocation!).
//  3. Reuses OffscreenCanvas buffers across frames (zero per-frame canvas allocation).

import { FACE_CONFIG as PROD_CFG } from "/arcface/face-model-config.js?v=20261206-sface-01";
import { alignFace } from "/arcface/face-alignment.js?v=20261206-sface-01";
import { pixelMetrics, assessQuality } from "/arcface/face-quality.js?v=20261206-sface-01";
import { boxArea } from "/arcface/face-preprocessing.js?v=20261206-sface-01";
import { LAB_DEFAULTS } from "./lab-core.js?v=20261206-lab-07";

// OpenCV.js WASM prints C++ "[ WARN:...]" lines via Emscripten stderr -> console.error.
(() => {
  const origError = console.error.bind(console);
  console.error = (...args) => {
    const joined = args.map((a) => (typeof a === "string" ? a : "")).join(" ");
    if (/\[ WARN:\d+@/.test(joined)) {
      console.warn(...args);
      return;
    }
    origError(...args);
  };
})();

let cv = null;
let detector = null;
let recognizer = null;
let modelVersion = "sface-lab";
let lastDetW = 0;
let lastDetH = 0;
let queue = Promise.resolve();

const alignCanvas = new OffscreenCanvas(112, 112);
let detCanvas = new OffscreenCanvas(320, 240);
let detCtx = detCanvas.getContext("2d", { willReadFrequently: true });

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function verifiedFetch(url, entry) {
  const res = await fetch(url, { cache: "force-cache" });
  if (!res.ok) throw new Error(`fetch_failed:${url}:${res.status}`);
  const buf = await res.arrayBuffer();
  if (entry?.sha256 && (await sha256Hex(buf)) !== entry.sha256) {
    throw new Error(`sha256_mismatch:${url}`);
  }
  return new Uint8Array(buf);
}

async function initEngine() {
  const t0 = performance.now();
  const manifestRes = await fetch(PROD_CFG.manifestUrl, { cache: "no-cache" });
  if (!manifestRes.ok) throw new Error("manifest_missing");
  const manifest = await manifestRes.json();
  if (manifest.licenseAcknowledged !== true) throw new Error("license_not_acknowledged");

  const [yunetBytes, sfaceBytes, cvBytes] = await Promise.all([
    verifiedFetch(PROD_CFG.modelBase + PROD_CFG.detector.file, manifest.files?.[PROD_CFG.detector.file]),
    verifiedFetch(PROD_CFG.modelBase + PROD_CFG.recognizer.file, manifest.files?.[PROD_CFG.recognizer.file]),
    verifiedFetch(PROD_CFG.openCvUrl, manifest.files?.[PROD_CFG.openCvFile]),
  ]);

  const blobUrl = URL.createObjectURL(new Blob([cvBytes], { type: "text/javascript" }));
  try {
    await import(blobUrl);
  } finally {
    URL.revokeObjectURL(blobUrl);
  }

  let mod = globalThis.cv;
  if (!mod) throw new Error("opencv_load_failed");
  if (typeof mod.then === "function") mod = await mod;
  if (!mod.Mat || !mod.FaceDetectorYN || !mod.readNetFromONNX) throw new Error("opencv_api_unavailable");

  cv = mod;
  cv.FS_createDataFile("/", PROD_CFG.detector.file, yunetBytes, true, false, false);
  cv.FS_createDataFile("/", PROD_CFG.recognizer.file, sfaceBytes, true, false, false);

  detector = new cv.FaceDetectorYN(
    PROD_CFG.detector.file,
    "",
    new cv.Size(320, 240),
    PROD_CFG.detector.scoreThreshold,
    PROD_CFG.detector.nmsIou,
    5000
  );
  lastDetW = 320;
  lastDetH = 240;

  recognizer = cv.readNetFromONNX(PROD_CFG.recognizer.file);
  modelVersion = manifest.version || "sface-2021dec-int8";

  // Run one tiny silent warmup pass so frame 0 on live camera is fast
  const warmCanvas = new OffscreenCanvas(320, 240);
  const wCtx = warmCanvas.getContext("2d", { willReadFrequently: true });
  wCtx.fillStyle = "#222";
  wCtx.fillRect(0, 0, 320, 240);
  detectScaled(warmCanvas, 320, 240, 320);

  postMessage({
    type: "ready",
    version: modelVersion,
    loadMs: +(performance.now() - t0).toFixed(1),
  });
}

function detectScaled(bitmap, fullW, fullH, detMaxSide) {
  const k = Math.min(1, detMaxSide / Math.max(fullW, fullH));
  const dw = Math.max(64, Math.round(fullW * k));
  const dh = Math.max(64, Math.round(fullH * k));
  const invX = fullW / dw;
  const invY = fullH / dh;

  if (detCanvas.width !== dw || detCanvas.height !== dh) {
    detCanvas.width = dw;
    detCanvas.height = dh;
    detCtx = detCanvas.getContext("2d", { willReadFrequently: true });
  }
  detCtx.drawImage(bitmap, 0, 0, dw, dh);
  const rgba = cv.matFromImageData(detCtx.getImageData(0, 0, dw, dh));
  const bgr = new cv.Mat();
  const rows = new cv.Mat();
  try {
    cv.cvtColor(rgba, bgr, cv.COLOR_RGBA2BGR);
    if (dw !== lastDetW || dh !== lastDetH) {
      detector.setInputSize(new cv.Size(dw, dh));
      lastDetW = dw;
      lastDetH = dh;
    }
    detector.detect(bgr, rows);
    const values = rows.data32F;
    const stride = rows.cols || 15;
    const out = [];
    for (let p = 0; p + 14 < values.length; p += stride) {
      const x = values[p] * invX;
      const y = values[p + 1] * invY;
      const bw = values[p + 2] * invX;
      const bh = values[p + 3] * invY;
      const score = values[p + 14];
      if (![x, y, bw, bh, score].every(Number.isFinite) || score < PROD_CFG.detector.scoreThreshold || bw < 4 || bh < 4) {
        continue;
      }
      const eyes = [
        [values[p + 4] * invX, values[p + 5] * invY],
        [values[p + 6] * invX, values[p + 7] * invY],
      ].sort((a, b) => a[0] - b[0]);
      const mouth = [
        [values[p + 10] * invX, values[p + 11] * invY],
        [values[p + 12] * invX, values[p + 13] * invY],
      ].sort((a, b) => a[0] - b[0]);
      const kps = [...eyes, [values[p + 8] * invX, values[p + 9] * invY], ...mouth];
      if (!kps.flat().every(Number.isFinite)) continue;
      out.push({
        box: [Math.max(0, x), Math.max(0, y), Math.min(fullW, x + bw), Math.min(fullH, y + bh)],
        score,
        kps,
      });
    }
    return { faces: out.slice(0, PROD_CFG.detector.maxFaces), detSize: [dw, dh] };
  } finally {
    rows.delete();
    bgr.delete();
    rgba.delete();
  }
}

function embedAligned(crop) {
  const S = PROD_CFG.recognizer.inputSize;
  const rgba = cv.matFromImageData(crop.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, S, S));
  const bgr = new cv.Mat();
  let blob, output;
  try {
    cv.cvtColor(rgba, bgr, cv.COLOR_RGBA2BGR);
    blob = cv.blobFromImage(bgr, 1, new cv.Size(S, S), new cv.Scalar(0, 0, 0, 0), false, false);
    recognizer.setInput(blob);
    output = recognizer.forward();
    const v = Float32Array.from(output.data32F);
    let norm = 0;
    for (let i = 0; i < v.length; i++) norm += v[i] * v[i];
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < v.length; i++) v[i] /= norm;
    return v;
  } finally {
    rgba.delete();
    bgr.delete();
    blob?.delete();
    output?.delete();
  }
}

function analyzeFrame(bitmap, opts = {}) {
  const fullW = bitmap.width;
  const fullH = bitmap.height;
  const t0 = performance.now();
  const detMaxSide = opts.detMaxSide || LAB_DEFAULTS.detMaxSide;
  const { faces, detSize } = detectScaled(bitmap, fullW, fullH, detMaxSide);
  const t1 = performance.now();

  faces.sort((a, b) => boxArea(b.box) - boxArea(a.box));
  let embedMs = 0;
  let embeddedCount = 0;
  const maxEmbed = opts.maxEmbed || 2;
  const out = [];
  const transfer = [];

  for (let i = 0; i < faces.length; i++) {
    const f = faces[i];
    const rec = { box: f.box, kps: f.kps, score: f.score };
    if (i < 4 && f.kps) {
      const crop = alignFace(bitmap, f.kps, alignCanvas);
      if (crop) {
        const rgba = crop.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, 112, 112).data;
        rec.metrics = pixelMetrics(rgba, 112, 112);
        rec.quality = assessQuality(rec, { w: fullW, h: fullH }, LAB_DEFAULTS.quality);
        if (opts.embed !== false && embeddedCount < maxEmbed && (rec.quality.clear || opts.forceEmbed)) {
          const e0 = performance.now();
          rec.embedding = embedAligned(crop);
          embedMs += performance.now() - e0;
          embeddedCount++;
          transfer.push(rec.embedding.buffer);
        }
      }
    }
    out.push(rec);
  }

  return {
    w: fullW,
    h: fullH,
    detSize,
    faces: out,
    timing: {
      detectMs: +(t1 - t0).toFixed(1),
      embedMs: +embedMs.toFixed(1),
      totalMs: +(performance.now() - t0).toFixed(1),
    },
    transfer,
  };
}

function embedSingleFace(bitmap) {
  const fullW = bitmap.width;
  const fullH = bitmap.height;
  const { faces } = detectScaled(bitmap, fullW, fullH, 480);
  if (!faces.length) return { status: "NO_FACE", reasons: ["No face detected in photo"] };
  if (faces.length > 1) return { status: "MULTIPLE_FACES", reasons: [`Found ${faces.length} faces; use a single-person photo`] };
  const f = faces[0];
  const crop = alignFace(bitmap, f.kps, alignCanvas);
  if (!crop) return { status: "ALIGN_FAILED", reasons: ["Face alignment failed"] };
  const rgba = crop.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, 112, 112).data;
  const metrics = pixelMetrics(rgba, 112, 112);
  const det = { box: f.box, kps: f.kps, score: f.score, metrics };
  const quality = assessQuality(det, { w: fullW, h: fullH }, LAB_DEFAULTS.quality);
  if (!quality.clear) {
    return { status: "LOW_QUALITY", reasons: quality.reasons, metrics, box: f.box };
  }
  const embedding = embedAligned(crop);
  return { status: "OK", embedding, box: f.box, metrics, quality };
}

self.onmessage = (ev) => {
  const m = ev.data || {};
  queue = queue.then(async () => {
    try {
      if (m.type === "init") {
        await initEngine();
        return;
      }
      if (!detector || !recognizer) throw new Error("not_ready");
      if (m.type === "analyze") {
        const res = analyzeFrame(m.bitmap, m.opts || {});
        const { transfer, ...body } = res;
        postMessage({ type: "analysis", id: m.id, ...body }, transfer);
      } else if (m.type === "embedImage") {
        const res = embedSingleFace(m.bitmap);
        postMessage({ type: "embedResult", id: m.id, ...res }, res.embedding ? [res.embedding.buffer] : []);
      }
    } catch (err) {
      postMessage({ type: "error", id: m.id, message: String(err?.message || err) });
    } finally {
      if (m.bitmap && m.bitmap.close) m.bitmap.close();
    }
  });
};
