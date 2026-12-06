// Pure pre-processing helpers (no DOM, no models) shared by the detector, ArcFace and anti-spoof engines.

// Letterbox scale for fitting a w x h frame into a size x size square, image anchored top-left (as InsightFace does).
export function letterbox(w, h, size) {
  const scale = Math.min(size / w, size / h);
  return { scale, width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

// RGBA bytes -> planar CHW float32. mean/std are scalars or per-channel arrays, applied as (v*scale - mean) / std
// to channels in the *output* order. order 'bgr' swaps R and B (OpenCV-trained models).
export function rgbaToPlanar(rgba, count, { mean = 127.5, std = 128, order = 'rgb', scale = 1 } = {}) {
  const m = Array.isArray(mean) ? mean : [mean, mean, mean];
  const s = Array.isArray(std) ? std : [std, std, std];
  const c0 = order === 'bgr' ? 2 : 0, c2 = order === 'bgr' ? 0 : 2;
  const out = new Float32Array(3 * count);
  for (let i = 0; i < count; i++) {
    const p = i * 4;
    out[i] = (rgba[p + c0] * scale - m[0]) / s[0];
    out[count + i] = (rgba[p + 1] * scale - m[1]) / s[1];
    out[2 * count + i] = (rgba[p + c2] * scale - m[2]) / s[2];
  }
  return out;
}

export const boxWidth = (b) => b[2] - b[0];
export const boxHeight = (b) => b[3] - b[1];
export const boxArea = (b) => Math.max(0, boxWidth(b)) * Math.max(0, boxHeight(b));

// Crop rectangle around a [x1,y1,x2,y2] box scaled by `scale` (Silent-Face-Anti-Spoofing style): the scale is
// reduced when the enlarged box would not fit in the image, and the window is shifted back inside the frame.
// Returns {x, y, w, h} in integer pixels.
export function scaledCropBox(box, scale, W, H) {
  const bw = Math.max(1, boxWidth(box)), bh = Math.max(1, boxHeight(box));
  const s = Math.max(1e-3, Math.min((H - 1) / bh, (W - 1) / bw, scale));
  const nw = bw * s, nh = bh * s;
  const cx = box[0] + bw / 2, cy = box[1] + bh / 2;
  let x1 = cx - nw / 2, y1 = cy - nh / 2, x2 = cx + nw / 2, y2 = cy + nh / 2;
  if (x1 < 0) { x2 -= x1; x1 = 0; }
  if (y1 < 0) { y2 -= y1; y1 = 0; }
  if (x2 > W - 1) { x1 -= x2 - W + 1; x2 = W - 1; }
  if (y2 > H - 1) { y1 -= y2 - H + 1; y2 = H - 1; }
  x1 = Math.max(0, x1); y1 = Math.max(0, y1);
  return { x: Math.trunc(x1), y: Math.trunc(y1), w: Math.max(1, Math.trunc(x2 - x1) + 1), h: Math.max(1, Math.trunc(y2 - y1) + 1) };
}

// Fraction of a box that lies outside the frame (0 = fully inside).
export function outsideFraction(box, W, H) {
  const area = boxArea(box);
  if (area <= 0) return 1;
  const ix = Math.max(0, Math.min(box[2], W) - Math.max(box[0], 0));
  const iy = Math.max(0, Math.min(box[3], H) - Math.max(box[1], 0));
  return 1 - (ix * iy) / area;
}

// ---------------- region-of-interest (ROI) detection helpers ----------------
// While every tracked face is being seen, the detector only needs to look around them, not at the whole frame; a
// periodic full-frame pass (cfg.fullFrameEveryMs) still finds newcomers. Pure functions: unit-tested without a browser.

// Padded union of the tracked boxes, as an integer {x, y, w, h} inside the W x H frame, or null when the full frame
// should be used (no boxes, or the region would cover most of the frame anyway).
export function computeRoi(boxes, W, H, cfg) {
  if (!boxes || !boxes.length || !(W > 0) || !(H > 0)) return null;
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const b of boxes) {
    if (!b || !b.every(Number.isFinite)) return null;
    x1 = Math.min(x1, b[0]); y1 = Math.min(y1, b[1]); x2 = Math.max(x2, b[2]); y2 = Math.max(y2, b[3]);
  }
  const pad = cfg.padding * Math.max(x2 - x1, y2 - y1), cx = (x1 + x2) / 2, cy = (y1 + y2) / 2;
  const hw = Math.max((x2 - x1) / 2 + pad, cfg.minSide / 2), hh = Math.max((y2 - y1) / 2 + pad, cfg.minSide / 2);
  const roi = sanitizeRoi({ x: cx - hw, y: cy - hh, w: 2 * hw, h: 2 * hh }, W, H);
  if (!roi || roi.w * roi.h >= cfg.maxAreaFraction * W * H) return null;
  return roi;
}

// Clamp a rectangle into the frame and round it OUTWARD to integers; null when it is not a usable rectangle.
export function sanitizeRoi(r, W, H, minSide = 32) {
  if (!r || ![r.x, r.y, r.w, r.h].every(Number.isFinite)) return null;
  const x1 = Math.max(0, Math.floor(r.x)), y1 = Math.max(0, Math.floor(r.y));
  const x2 = Math.min(W, Math.ceil(r.x + r.w)), y2 = Math.min(H, Math.ceil(r.y + r.h));
  return x2 - x1 >= minSide && y2 - y1 >= minSide ? { x: x1, y: y1, w: x2 - x1, h: y2 - y1 } : null;
}

// Detections found inside a crop -> full-frame coordinates (box and the five landmarks).
export function shiftDetections(dets, dx, dy) {
  return dets.map((d) => ({
    ...d,
    box: [d.box[0] + dx, d.box[1] + dy, d.box[2] + dx, d.box[3] + dy],
    kps: d.kps ? d.kps.map(([x, y]) => [x + dx, y + dy]) : null,
  }));
}
