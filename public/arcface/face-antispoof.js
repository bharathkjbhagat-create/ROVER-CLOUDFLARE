// Presentation-attack (print / screen replay) CNN adapter. The model is OPTIONAL and is not bundled: when
// antispoof.onnx is absent from the manifest this engine is never created and the live challenge stays the gate.
// Pre-processing and output decoding are configurable (FACE_CONFIG.antispoof) because ONNX exports differ.
// A software model reduces risk; it cannot guarantee protection against every replay or mask attack.
import { rgbaToPlanar, scaledCropBox } from './face-preprocessing.js';

export function softmax(values) {
  const max = Math.max(...values);
  const e = Array.from(values, (v) => Math.exp(v - max));
  const s = e.reduce((a, b) => a + b, 0);
  return e.map((v) => v / s);
}

// Raw model output -> probability that the face is a LIVE presentation (0..1), or null when the output is unusable.
export function interpretAntispoof(data, cfg) {
  if (!data || !data.length) return null;
  const v = Array.from(data);
  if (!v.every(Number.isFinite)) return null;
  let p;
  switch (cfg.output) {
    case 'softmax3': case 'softmax2': {
      if (v.length !== (cfg.output === 'softmax3' ? 3 : 2)) return null;
      p = softmax(v)[cfg.liveIndex];
      break;
    }
    case 'probs': // already probabilities
      if (cfg.liveIndex >= v.length) return null;
      p = v[cfg.liveIndex];
      break;
    case 'sigmoid1':
      p = 1 / (1 + Math.exp(-v[0]));
      break;
    default: return null;
  }
  return Number.isFinite(p) ? Math.min(1, Math.max(0, p)) : null;
}

export class AntiSpoofEngine {
  constructor(ort, runner, cfg) {
    this.ort = ort; this.runner = runner; this.cfg = cfg;
    this.canvas = new OffscreenCanvas(cfg.inputSize, cfg.inputSize);
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
  }

  // source: ImageBitmap/canvas, box: [x1,y1,x2,y2] in source pixels. Returns the live probability or null.
  async score(source, box, W, H) {
    const S = this.cfg.inputSize, c = scaledCropBox(box, this.cfg.cropScale, W, H);
    this.ctx.drawImage(source, c.x, c.y, c.w, c.h, 0, 0, S, S);
    const px = this.ctx.getImageData(0, 0, S, S).data;
    const input = rgbaToPlanar(px, S * S, { mean: this.cfg.mean, std: this.cfg.std, order: this.cfg.channelOrder, scale: this.cfg.pixelScale });
    const res = await this.runner.run({ [this.runner.inputName]: new this.ort.Tensor('float32', input, [1, 3, S, S]) });
    return interpretAntispoof(res[this.runner.outputNames[0]].data, this.cfg);
  }
}
