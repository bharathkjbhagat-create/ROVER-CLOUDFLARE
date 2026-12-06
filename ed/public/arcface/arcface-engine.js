// ArcFace embedding. Input: aligned 112x112 RGB canvas, (x - mean) / std, NCHW. Output: L2-normalised embedding.
import { rgbaToPlanar } from './face-preprocessing.js';

export class ArcFaceEngine {
  constructor(ort, runner, cfg) {
    this.ort = ort; this.runner = runner; this.cfg = cfg;
  }

  async embed(alignedCanvas) {
    const S = this.cfg.inputSize, px = alignedCanvas.getContext('2d').getImageData(0, 0, S, S).data;
    const input = rgbaToPlanar(px, S * S, { mean: this.cfg.mean, std: this.cfg.std, order: 'rgb' });
    const res = await this.runner.run({ [this.runner.inputName]: new this.ort.Tensor('float32', input, [1, 3, S, S]) });
    const raw = res[this.runner.outputNames[0]].data;
    if (raw.length !== this.cfg.embeddingDim) throw new Error(`Embedding dim ${raw.length} != ${this.cfg.embeddingDim}`);
    const v = Float32Array.from(raw);
    if (!v.every(Number.isFinite)) throw new Error('Embedding contains non-finite values');
    return l2normalize(v);
  }
}

export function l2normalize(v) {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  const n = Math.sqrt(s) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}
