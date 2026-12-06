// Face quality assessment. pixelMetrics() reads an aligned 112x112 crop; assessQuality() is pure and turns
// detector output + metrics into a CLEAR / NOT CLEAR verdict with reasons. All thresholds come from FACE_CONFIG.quality.
import { yawProxy, pitchProxy, alignmentQuality } from './face-alignment.js';
import { boxWidth, outsideFraction } from './face-preprocessing.js';

// RGBA ImageData-like pixels of an aligned crop -> {sharpness (Laplacian variance), luma (mean), contrast (luma std-dev)}.
export function pixelMetrics(rgba, w = 112, h = 112) {
  const g = new Float32Array(w * h);
  let sum = 0, sq = 0;
  for (let i = 0; i < g.length; i++) {
    const v = 0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2];
    g[i] = v; sum += v; sq += v * v;
  }
  const luma = sum / g.length, contrast = Math.sqrt(Math.max(0, sq / g.length - luma * luma));
  let ls = 0, lq = 0, n = 0;
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x, l = g[i - 1] + g[i + 1] + g[i - w] + g[i + w] - 4 * g[i];
    ls += l; lq += l * l; n++;
  }
  const mean = ls / n;
  return { sharpness: lq / n - mean * mean, luma, contrast };
}

// det: {box:[x1,y1,x2,y2], score, kps, metrics?}   frame: {w,h}   cfg: FACE_CONFIG.quality
export function assessQuality(det, frame, cfg) {
  const reasons = [];
  const width = boxWidth(det.box);
  if (width < cfg.minFaceWidth) reasons.push('too small');
  if (!(det.score >= cfg.minDetScore)) reasons.push('low detector score');
  if (frame && outsideFraction(det.box, frame.w, frame.h) > cfg.maxOutsideFraction) reasons.push('partly outside frame');
  let pose = null;
  if (!det.kps) {
    reasons.push('no landmarks');
  } else {
    const align = alignmentQuality(det.kps);
    pose = { yaw: yawProxy(det.kps), pitch: pitchProxy(det.kps), rollDeg: align.rollDeg, residual: align.residual };
    if (!align.ok) reasons.push('implausible landmarks');
    else if (align.residual > cfg.maxAlignResidual) reasons.push('landmarks do not fit a frontal face');
    if (pose.yaw > cfg.maxYaw) reasons.push('not facing camera');
    else if (pose.pitch > cfg.maxPitch) reasons.push('head tilted up/down');
    if (Math.abs(pose.rollDeg) > cfg.maxRollDeg) reasons.push('head rolled');
  }
  const m = det.metrics;
  if (!m) {
    reasons.push('not analysed');
  } else {
    if (m.sharpness < cfg.minSharpness) reasons.push('blurred');
    if (m.luma < cfg.lumaMin) reasons.push('too dark');
    else if (m.luma > cfg.lumaMax) reasons.push('overexposed');
    else if (m.contrast < cfg.minContrast) reasons.push('low contrast');
  }
  return { clear: reasons.length === 0, reasons, pose };
}
