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
  constructor(cfg) { this.cfg = cfg; this.cv = null; this.detector = null; this.recognizer = null; this.version = null; }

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
    this.detector = new cv.FaceDetectorYN(this.cfg.detector.file, '', new cv.Size(this.cfg.detector.inputSize, this.cfg.detector.inputSize),
      this.cfg.detector.scoreThreshold, this.cfg.detector.nmsIou, 5000);
    this.recognizer = cv.readNetFromONNX(this.cfg.recognizer.file);
    if (!this.detector || !this.recognizer) throw new Error('model_session_failed');
    this.version = manifest.version;
    return this;
  }

  image(source, w, h) {
    const canvas = new OffscreenCanvas(w, h), ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(source, 0, 0, w, h);
    const rgba = this.cv.matFromImageData(ctx.getImageData(0, 0, w, h));
    const bgr = new this.cv.Mat();
    this.cv.cvtColor(rgba, bgr, this.cv.COLOR_RGBA2BGR);
    rgba.delete();
    return { canvas, bgr };
  }

  detect(source, w, h) {
    const { bgr } = this.image(source, w, h), rows = new this.cv.Mat();
    try {
      this.detector.setInputSize(new this.cv.Size(w, h));
      this.detector.detect(bgr, rows);
      const values = rows.data32F, out = [];
      for (let p = 0; p + 14 < values.length; p += rows.cols || 15) {
        const x = values[p], y = values[p + 1], bw = values[p + 2], bh = values[p + 3], score = values[p + 14];
        if (![x, y, bw, bh, score].every(Number.isFinite) || score < this.cfg.detector.scoreThreshold || bw < 2 || bh < 2) continue;
        const eyes = [[values[p + 4], values[p + 5]], [values[p + 6], values[p + 7]]].sort((a, b) => a[0] - b[0]);
        const mouth = [[values[p + 10], values[p + 11]], [values[p + 12], values[p + 13]]].sort((a, b) => a[0] - b[0]);
        const kps = [...eyes, [values[p + 8], values[p + 9]], ...mouth];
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
      // Matches OpenCV FaceRecognizerSF::feature: 112x112, raw pixel scale, zero mean, swap BGR to RGB.
      blob = cv.blobFromImage(bgr, 1, new cv.Size(S, S), new cv.Scalar(0, 0, 0, 0), true, false);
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
