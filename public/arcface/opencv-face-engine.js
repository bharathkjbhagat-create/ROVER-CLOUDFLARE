// OpenCV.js inference backend for the MIT YuNet detector and Apache-2.0 SFace recognizer.
// All image processing and inference stay in the worker; images and embeddings are never sent to a service.
const digest = async (buffer) => {
  if (!globalThis.crypto?.subtle) throw new Error('insecure_context');
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', buffer))]
    .map((b) => b.toString(16).padStart(2, '0')).join('');
};

async function verifiedFetch(url, entry) {
  let response;
  try { response = await fetch(url, { cache: 'force-cache' }); } catch (_) { throw new Error('model_unreachable'); }
  if (!response.ok) throw new Error(response.status >= 500 ? 'model_unreachable' : 'model_missing');
  const data = await response.arrayBuffer();
  if (!entry?.sha256 || await digest(data) !== entry.sha256) throw new Error('model_integrity_failed');
  return new Uint8Array(data);
}

async function loadOpenCv(url, entry) {
  const bytes = await verifiedFetch(url, entry);
  const blobUrl = URL.createObjectURL(new Blob([bytes], { type: 'text/javascript' }));
  globalThis.Module = Object.assign(globalThis.Module || {}, { printErr: () => {} });
  try { await import(blobUrl); } catch (_) { throw new Error('opencv_load_failed'); }
  finally { URL.revokeObjectURL(blobUrl); }
  // OpenCV.js' UMD bundle assigns the Emscripten readiness Promise to globalThis.cv;
  // await it before inspecting the actual API object.
  let cv = globalThis.cv;
  if (!cv) throw new Error('opencv_load_failed');
  if (typeof cv.then === 'function') cv = await cv;
  if (!cv.Mat || !cv.FaceDetectorYN || !cv.readNetFromONNX) throw new Error('opencv_api_unavailable');
  return cv;
}

export class YuNetSFaceEngine {
  constructor(cfg) {
    this.cfg = cfg;
    this.cv = null;
    this.detector = null;
    this.recognizer = null;
    this.version = null;
    this.detCanvas = null;
    this.detCtx = null;
    this.detW = 0;
    this.detH = 0;
    this.antispoof = null;
    this.spoofCanvas = null;
    this.spoofCtx = null;
  }

  async init(manifest) {
    if (manifest.licenseAcknowledged !== true || manifest.licenseId !== 'MIT+Apache-2.0') throw new Error('license_not_acknowledged');
    const [yunet, sface, cv] = await Promise.all([
      verifiedFetch(this.cfg.modelBase + this.cfg.detector.file, manifest.files?.[this.cfg.detector.file]),
      verifiedFetch(this.cfg.modelBase + this.cfg.recognizer.file, manifest.files?.[this.cfg.recognizer.file]),
      loadOpenCv(this.cfg.openCvUrl, manifest.files?.[this.cfg.openCvFile]),
    ]);
    this.cv = cv;
    cv.FS_createDataFile('/', this.cfg.detector.file, yunet, true, false, false);
    cv.FS_createDataFile('/', this.cfg.recognizer.file, sface, true, false, false);
    this.detW = this.cfg.detector.inputSize || 320;
    this.detH = this.detW;
    this.detector = new cv.FaceDetectorYN(this.cfg.detector.file, '', new cv.Size(this.detW, this.detH),
      this.cfg.detector.scoreThreshold, this.cfg.detector.nmsIou, 5000);
    this.recognizer = cv.readNetFromONNX(this.cfg.recognizer.file);
    if (!this.detector || !this.recognizer) throw new Error('model_session_failed');
    this.version = manifest.version;
    await this._initAntispoof();
    this._warmup();
    return this;
  }

  async _initAntispoof() {
    const a = this.cfg.antispoof;
    if (!a || !a.modelUrl || !a.sha256) return;
    try {
      const bytes = await verifiedFetch(a.modelUrl, { sha256: a.sha256 });
      this.cv.FS_createDataFile('/', a.file || 'antispoof.onnx', bytes, true, false, false);
      const net = this.cv.readNetFromONNX(a.file || 'antispoof.onnx');
      if (net) this.antispoof = net;
    } catch (_) {
      this.antispoof = null;
    }
  }

  antispoofScore(source, box, W, H) {
    if (!this.antispoof || !this.cv || typeof OffscreenCanvas === 'undefined') return null;
    const a = this.cfg.antispoof, S = a.inputSize || 80, scale = a.cropScale || 2.7;
    const bw = Math.max(1, box[2] - box[0]), bh = Math.max(1, box[3] - box[1]);
    const s = Math.max(1e-3, Math.min((H - 1) / bh, (W - 1) / bw, scale));
    const nw = bw * s, nh = bh * s, cx = box[0] + bw / 2, cy = box[1] + bh / 2;
    let x1 = cx - nw / 2, y1 = cy - nh / 2, x2 = cx + nw / 2, y2 = cy + nh / 2;
    if (x1 < 0) { x2 -= x1; x1 = 0; }
    if (y1 < 0) { y2 -= y1; y1 = 0; }
    if (x2 > W - 1) { x1 -= x2 - W + 1; x2 = W - 1; }
    if (y2 > H - 1) { y1 -= y2 - H + 1; y2 = H - 1; }
    x1 = Math.max(0, Math.trunc(x1)); y1 = Math.max(0, Math.trunc(y1));
    const cw = Math.max(1, Math.min(W - x1, Math.trunc(x2 - x1) + 1));
    const ch = Math.max(1, Math.min(H - y1, Math.trunc(y2 - y1) + 1));
    if (!this.spoofCanvas) {
      this.spoofCanvas = new OffscreenCanvas(S, S);
      this.spoofCtx = this.spoofCanvas.getContext('2d', { willReadFrequently: true });
    }
    this.spoofCtx.drawImage(source, x1, y1, cw, ch, 0, 0, S, S);
    const cv = this.cv;
    const rgba = cv.matFromImageData(this.spoofCtx.getImageData(0, 0, S, S));
    const bgr = new cv.Mat();
    let blob, output;
    try {
      cv.cvtColor(rgba, bgr, cv.COLOR_RGBA2BGR);
      // Verified for MiniFASNetV2: 80x80 BGR, 0..255 raw scale, 3-class logits [print, live, replay].
      blob = cv.blobFromImage(bgr, 1, new cv.Size(S, S), new cv.Scalar(0, 0, 0, 0), false, false);
      this.antispoof.setInput(blob);
      output = this.antispoof.forward();
      const d = output.data32F;
      if (!d || d.length !== 3) return null;
      const v = [d[0], d[1], d[2]];
      if (!v.every(Number.isFinite)) return null;
      const max = Math.max(...v);
      const ex = v.map((x) => Math.exp(x - max));
      const sum = ex[0] + ex[1] + ex[2];
      const liveIdx = typeof a.liveIndex === 'number' ? a.liveIndex : 1;
      const p = sum > 0 ? ex[liveIdx] / sum : NaN;
      return Number.isFinite(p) ? Math.min(1, Math.max(0, p)) : null;
    } catch (_) {
      return null;
    } finally { rgba.delete(); bgr.delete(); blob?.delete(); output?.delete(); }
  }

  _warmup() {
    if (typeof OffscreenCanvas === 'undefined') return;
    const w = this.cfg.detector.inputSize || 320, h = Math.round(w * 0.75);
    const blank = new OffscreenCanvas(w, h);
    try { this.detect(blank, w, h); } catch (_) {}
  }

  image(source, w, h) {
    const maxDet = this.cfg.detector.inputSize || 320;
    const scale = Math.min(1, maxDet / Math.max(w, h));
    const dw = Math.max(32, Math.round(w * scale)), dh = Math.max(32, Math.round(h * scale));
    if (!this.detCanvas || this.detCanvas.width !== dw || this.detCanvas.height !== dh) {
      this.detCanvas = new OffscreenCanvas(dw, dh);
      this.detCtx = this.detCanvas.getContext('2d', { willReadFrequently: true });
    }
    this.detCtx.drawImage(source, 0, 0, dw, dh);
    const rgba = this.cv.matFromImageData(this.detCtx.getImageData(0, 0, dw, dh));
    const bgr = new this.cv.Mat();
    this.cv.cvtColor(rgba, bgr, this.cv.COLOR_RGBA2BGR);
    rgba.delete();
    return { bgr, dw, dh };
  }

  detect(source, w, h) {
    const { bgr, dw, dh } = this.image(source, w, h), rows = new this.cv.Mat();
    try {
      if (this.detW !== dw || this.detH !== dh) {
        this.detector.setInputSize(new this.cv.Size(dw, dh));
        this.detW = dw;
        this.detH = dh;
      }
      this.detector.detect(bgr, rows);
      const values = rows.data32F, out = [], sx = w / dw, sy = h / dh;
      for (let p = 0; p + 14 < values.length; p += rows.cols || 15) {
        const x = values[p] * sx, y = values[p + 1] * sy, bw = values[p + 2] * sx, bh = values[p + 3] * sy, score = values[p + 14];
        if (![x, y, bw, bh, score].every(Number.isFinite) || score < this.cfg.detector.scoreThreshold || bw < 2 || bh < 2) continue;
        const eyes = [[values[p + 4] * sx, values[p + 5] * sy], [values[p + 6] * sx, values[p + 7] * sy]].sort((a, b) => a[0] - b[0]);
        const mouth = [[values[p + 10] * sx, values[p + 11] * sy], [values[p + 12] * sx, values[p + 13] * sy]].sort((a, b) => a[0] - b[0]);
        const kps = [...eyes, [values[p + 8] * sx, values[p + 9] * sy], ...mouth];
        if (!kps.flat().every(Number.isFinite)) continue;
        out.push({ box: [Math.max(0, x), Math.max(0, y), Math.min(w, x + bw), Math.min(h, y + bh)], score, kps });
      }
      return out.slice(0, this.cfg.detector.maxFaces);
    } finally { rows.delete(); bgr.delete(); }
  }

  async embed(alignedCanvas) {
    const cv = this.cv, S = this.cfg.recognizer.inputSize;
    const rgba = cv.matFromImageData(alignedCanvas.getContext('2d').getImageData(0, 0, S, S));
    const bgr = new cv.Mat();
    let blob, output;
    try {
      cv.cvtColor(rgba, bgr, cv.COLOR_RGBA2BGR);
      // Matches OpenCV FaceRecognizerSF::feature: 112x112, raw pixel scale, zero mean, native BGR (swapRB=false).
      blob = cv.blobFromImage(bgr, 1, new cv.Size(S, S), new cv.Scalar(0, 0, 0, 0), false, false);
      this.recognizer.setInput(blob);
      output = this.recognizer.forward();
      if (output.data32F.length !== this.cfg.recognizer.embeddingDim) throw new Error('embedding_dimension_mismatch');
      const v = Float32Array.from(output.data32F);
      if (!v.every(Number.isFinite)) throw new Error('embedding_invalid');
      let norm = Math.sqrt(v.reduce((sum, x) => sum + x * x, 0)) || 1;
      for (let i = 0; i < v.length; i++) v[i] /= norm;
      return v;
    } finally { rgba.delete(); bgr.delete(); blob?.delete(); output?.delete(); }
  }
}
