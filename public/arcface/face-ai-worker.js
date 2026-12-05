// Module worker: new Worker('/arcface/face-ai-worker.js', {type:'module'}). Keeps ALL model inference off the UI thread.
//  in : {type:'init'}
//       {type:'analyze', id, bitmap, opts:{embed, spoof, roi}}   live frame: detect (full frame or ROI) -> quality metrics -> (embed) -> (anti-spoof)
//       {type:'embedImage', id, bitmap}                       enrollment photo: exactly one clear face -> embedding
//  out: {type:'ready', provider, model, loadMs} | {type:'analysis', id, w, h, faces:[...], timing, provider}
//       {type:'embedResult', id, status, embedding?, reasons?} | {type:'error', id?, message}
import { FACE_CONFIG as C } from './face-model-config.js';
import { initRuntime } from './face-ai-runtime.js';
import { ScrfdDetector } from './face-detector.js';
import { ArcFaceEngine } from './arcface-engine.js';
import { AntiSpoofEngine } from './face-antispoof.js';
import { alignFace } from './face-alignment.js';
import { pixelMetrics, assessQuality } from './face-quality.js';
import { boxArea, sanitizeRoi, shiftDetections } from './face-preprocessing.js';

let detector, arcface, antispoof, runners, queue = Promise.resolve();
const shared = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(112, 112) : null;
const providerLabel = () => `${runners[C.detector.file].provider}/${runners[C.recognizer.file].provider}`;

async function init() {
  const rt = await initRuntime(C, [C.detector.file, C.recognizer.file], [C.antispoof.file]);
  runners = rt.runners;
  detector = new ScrfdDetector(rt.ort, runners[C.detector.file], C.detector);
  arcface = new ArcFaceEngine(rt.ort, runners[C.recognizer.file], C.recognizer);
  antispoof = runners[C.antispoof.file] ? new AntiSpoofEngine(rt.ort, runners[C.antispoof.file], C.antispoof) : null;
  postMessage({
    type: 'ready', provider: providerLabel(),
    model: { name: 'arcface', version: rt.manifest.version || 'arcface-unversioned', dim: C.recognizer.embeddingDim, antispoof: !!antispoof },
    loadMs: rt.timing, // {ortMs, fetchMs, sessionMs, totalMs}: model-loading time per device (spec section 13)
  });
}

const aligned = (bitmap, kps) => alignFace(bitmap, kps, shared);
const pixels = (canvas) => canvas.getContext('2d').getImageData(0, 0, 112, 112).data;

// ROI detection: crop the requested region, detect inside it, map the results back to full-frame pixels.
// Everything after detection (alignment, quality, embedding, anti-spoof) keeps using the FULL frame.
let roiCanvas = null;
async function detectFaces(bitmap, w, h, roiReq) {
  const roi = sanitizeRoi(roiReq, w, h);
  if (!roi || !C.frame.roi || !C.frame.roi.enabled || typeof OffscreenCanvas === 'undefined') return { dets: await detector.detect(bitmap, w, h), roi: null };
  if (!roiCanvas) roiCanvas = new OffscreenCanvas(roi.w, roi.h);
  if (roiCanvas.width !== roi.w || roiCanvas.height !== roi.h) { roiCanvas.width = roi.w; roiCanvas.height = roi.h; }
  roiCanvas.getContext('2d').drawImage(bitmap, roi.x, roi.y, roi.w, roi.h, 0, 0, roi.w, roi.h);
  const local = await detector.detect(roiCanvas, roi.w, roi.h, C.frame.roi.inputSize || undefined);
  return { dets: shiftDetections(local, roi.x, roi.y), roi };
}

async function analyze(bitmap, opts) {
  const w = bitmap.width, h = bitmap.height, t0 = performance.now();
  const found = await detectFaces(bitmap, w, h, opts.roi);
  const faces = found.dets.sort((a, b) => boxArea(b.box) - boxArea(a.box));
  const t1 = performance.now();
  let embedMs = 0, spoofMs = 0, embedded = 0;
  const out = [], transfer = [];
  for (let i = 0; i < faces.length; i++) {
    const f = faces[i], rec = { box: f.box, kps: f.kps, score: f.score };
    if (i < C.frame.maxMetricFaces) {
      if (f.kps) {
        const crop = aligned(bitmap, f.kps);
        if (crop) {
          rec.metrics = pixelMetrics(pixels(crop));
          // only good-quality crops are embedded: a blurred or profile face would just add noise to the vote
          if (opts.embed && embedded < C.frame.maxEmbedPerFrame && assessQuality(rec, { w, h }, C.quality).clear) {
            const s = performance.now(); rec.embedding = await arcface.embed(crop); embedMs += performance.now() - s; embedded++;
            transfer.push(rec.embedding.buffer);
          }
        }
      }
      if (opts.spoof && antispoof) {
        const s = performance.now(); const p = await antispoof.score(bitmap, f.box, w, h); spoofMs += performance.now() - s;
        if (p !== null) rec.spoof = p;
      }
    }
    out.push(rec);
  }
  return { w, h, roi: found.roi, faces: out, timing: { detectMs: t1 - t0, embedMs, spoofMs, totalMs: performance.now() - t0 }, transfer };
}

// Enrollment: strictly ONE face, and it must pass every quality gate.
async function embedImage(bitmap) {
  const w = bitmap.width, h = bitmap.height;
  const faces = await detector.detect(bitmap, w, h);
  if (!faces.length) return { status: 'NO_FACE' };
  if (faces.length !== 1) return { status: 'MULTIPLE_FACES' };
  const f = faces[0];
  if (!f.kps) return { status: 'NO_LANDMARKS' };
  const crop = aligned(bitmap, f.kps);
  if (!crop) return { status: 'ALIGN_FAILED' };
  const det = { box: f.box, kps: f.kps, score: f.score, metrics: pixelMetrics(pixels(crop)) };
  const q = assessQuality(det, { w, h }, C.quality);
  if (!q.clear) return { status: 'LOW_QUALITY', reasons: q.reasons };
  return { status: 'OK', embedding: await arcface.embed(crop) };
}

self.onmessage = (e) => {
  const m = e.data;
  // Serialise: one inference at a time keeps ONNX Runtime and the shared canvas safe.
  queue = queue.then(async () => {
    try {
      if (m.type === 'init') return await init();
      if (!detector) throw new Error('not_initialised');
      if (m.type === 'analyze') {
        const r = await analyze(m.bitmap, m.opts || {});
        const { transfer, ...body } = r;
        postMessage({ type: 'analysis', id: m.id, provider: providerLabel(), ...body }, transfer);
      } else if (m.type === 'embedImage') {
        const r = await embedImage(m.bitmap);
        postMessage({ type: 'embedResult', id: m.id, ...r }, r.embedding ? [r.embedding.buffer] : []);
      }
    } catch (err) {
      postMessage({ type: 'error', id: m.id, message: String((err && err.message) || err) });
    } finally {
      if (m.bitmap && m.bitmap.close) m.bitmap.close();
    }
  });
};
