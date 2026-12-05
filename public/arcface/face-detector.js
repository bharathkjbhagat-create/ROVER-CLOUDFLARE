// SCRFD face detector (InsightFace *_bnkps export: 9 outputs = scores/boxes/keypoints at strides 8/16/32, 2 anchors
// per cell). decodeOutputs() is a pure function (no DOM) so it is unit-tested without a browser or a model.
import { letterbox, rgbaToPlanar } from './face-preprocessing.js';

const STRIDES = [8, 16, 32];
const ANCHORS = 2;

export function iou(a, b) {
  const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[2], b[2]), y2 = Math.min(a[3], b[3]);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const ua = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter;
  return ua > 0 ? inter / ua : 0;
}

// Greedy non-maximum suppression, highest score first.
export function nms(dets, thr) {
  const keep = [];
  for (const d of [...dets].sort((a, b) => b.score - a.score)) if (keep.every((k) => iou(k.box, d.box) < thr)) keep.push(d);
  return keep;
}

// outs: [{data, dims}] in any order. Returns [{box:[x1,y1,x2,y2], score, kps:[[x,y]x5]|null}] in ORIGINAL frame pixels.
export function decodeOutputs(outs, size, scale, scoreThr, nmsIou, frame = null, maxFaces = Infinity) {
  const last = (t) => t.dims[t.dims.length - 1];
  const bySize = (a, b) => b.data.length - a.data.length; // stride 8 has the most anchors
  const scores = outs.filter((t) => last(t) === 1).sort(bySize);
  const boxes = outs.filter((t) => last(t) === 4).sort(bySize);
  const kpss = outs.filter((t) => last(t) === 10).sort(bySize);
  if (scores.length !== 3 || boxes.length !== 3) throw new Error('Unexpected SCRFD output layout');
  const dets = [];
  STRIDES.forEach((stride, i) => {
    const feat = size / stride, n = feat * feat * ANCHORS;
    const sc = scores[i].data, bb = boxes[i].data, kp = kpss[i] && kpss[i].data;
    if (sc.length !== n || bb.length !== n * 4) throw new Error('SCRFD anchor count mismatch');
    if (kp && kp.length !== n * 10) throw new Error('SCRFD keypoint count mismatch');
    for (let k = 0; k < n; k++) {
      if (!(sc[k] >= scoreThr)) continue; // also drops NaN
      const pos = (k / ANCHORS) | 0;
      const cx = (pos % feat) * stride, cy = ((pos / feat) | 0) * stride;
      const box = [
        (cx - bb[k * 4] * stride) / scale, (cy - bb[k * 4 + 1] * stride) / scale,
        (cx + bb[k * 4 + 2] * stride) / scale, (cy + bb[k * 4 + 3] * stride) / scale,
      ];
      if (!box.every(Number.isFinite) || box[2] - box[0] < 2 || box[3] - box[1] < 2) continue; // degenerate
      let kps = null;
      if (kp) {
        kps = [];
        for (let j = 0; j < 5; j++) kps.push([(cx + kp[k * 10 + j * 2] * stride) / scale, (cy + kp[k * 10 + j * 2 + 1] * stride) / scale]);
        if (!kps.every((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]))) kps = null;
      }
      dets.push({ box, score: sc[k], kps });
    }
  });
  let out = nms(dets, nmsIou);
  if (frame) { // keep boxes inside the image (keypoints are left as detected)
    out = out.map((d) => ({ ...d, box: [Math.max(0, d.box[0]), Math.max(0, d.box[1]), Math.min(frame.w, d.box[2]), Math.min(frame.h, d.box[3])] }))
      .filter((d) => d.box[2] - d.box[0] >= 2 && d.box[3] - d.box[1] >= 2);
  }
  return out.slice(0, maxFaces);
}

export class ScrfdDetector {
  constructor(ort, runner, cfg) {
    this.ort = ort; this.runner = runner; this.cfg = cfg;
    this.surfaces = new Map(); // input size -> {canvas, ctx}; one entry unless an ROI input size is configured
  }

  surface(S) {
    if (!this.surfaces.has(S)) {
      const canvas = new OffscreenCanvas(S, S);
      this.surfaces.set(S, { canvas, ctx: canvas.getContext('2d', { willReadFrequently: true }) });
    }
    return this.surfaces.get(S).ctx;
  }

  // size: model input side (a multiple of 32). Defaults to cfg.inputSize; a smaller value is only valid for SCRFD
  // exports with dynamic input shape, which is why it is opt-in (FACE_CONFIG.frame.roi.inputSize).
  async detect(source, w, h, size = this.cfg.inputSize) {
    const S = size, lb = letterbox(w, h, S), ctx = this.surface(S);
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, S, S);
    ctx.drawImage(source, 0, 0, w, h, 0, 0, lb.width, lb.height); // letterbox, anchored top-left
    const px = ctx.getImageData(0, 0, S, S).data;
    const input = rgbaToPlanar(px, S * S, { mean: this.cfg.mean, std: this.cfg.std, order: 'rgb' });
    const res = await this.runner.run({ [this.runner.inputName]: new this.ort.Tensor('float32', input, [1, 3, S, S]) });
    return decodeOutputs(this.runner.outputNames.map((n) => res[n]), S, lb.scale, this.cfg.scoreThreshold, this.cfg.nmsIou, { w, h }, this.cfg.maxFaces);
  }
}
