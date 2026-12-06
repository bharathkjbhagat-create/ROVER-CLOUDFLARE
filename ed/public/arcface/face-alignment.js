// 5-point similarity alignment to the ArcFace 112x112 template: p' = A p + t.
export const ARCFACE_TEMPLATE = [
  [38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041],
];

// Closed-form least-squares similarity transform (rotation + uniform scale + translation).
export function estimateSimilarity(src, dst = ARCFACE_TEMPLATE) {
  const n = src.length;
  let msx = 0, msy = 0, mdx = 0, mdy = 0;
  for (let i = 0; i < n; i++) { msx += src[i][0]; msy += src[i][1]; mdx += dst[i][0]; mdy += dst[i][1]; }
  msx /= n; msy /= n; mdx /= n; mdy /= n;
  let num1 = 0, num2 = 0, den = 0;
  for (let i = 0; i < n; i++) {
    const sx = src[i][0] - msx, sy = src[i][1] - msy, dx = dst[i][0] - mdx, dy = dst[i][1] - mdy;
    num1 += sx * dx + sy * dy;
    num2 += sx * dy - sy * dx;
    den += sx * sx + sy * sy;
  }
  if (den < 1e-6) return null;
  const a = num1 / den, b = num2 / den; // a = s cos, b = s sin
  const tx = mdx - (a * msx - b * msy);
  const ty = mdy - (b * msx + a * msy);
  return { a, b, tx, ty, scale: Math.hypot(a, b) };
}

// Warp source into a 112x112 OffscreenCanvas. Returns the canvas or null.
export function alignFace(source, kps, out = new OffscreenCanvas(112, 112)) {
  const M = estimateSimilarity(kps);
  if (!M) return null;
  const ctx = out.getContext('2d', { willReadFrequently: true });
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, 112, 112);
  ctx.setTransform(M.a, M.b, -M.b, M.a, M.tx, M.ty); // x' = a x - b y + tx ; y' = b x + a y + ty
  ctx.drawImage(source, 0, 0);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  return out;
}

// Heuristic yaw proxy from the 5 landmarks: nose offset from the eye midpoint, in eye-distance units.
export function yawProxy(kps) {
  const [le, re, nose] = kps;
  const eyeDist = Math.hypot(re[0] - le[0], re[1] - le[1]);
  if (eyeDist < 1) return 1;
  return Math.abs(nose[0] - (le[0] + re[0]) / 2) / eyeDist;
}

// Pitch proxy: where the nose sits between the eye line and the mouth line, relative to the ArcFace template
// (0 when frontal; grows when the head tips up or down).
const TEMPLATE_NOSE_RATIO = (ARCFACE_TEMPLATE[2][1] - ARCFACE_TEMPLATE[0][1]) / ((ARCFACE_TEMPLATE[3][1] + ARCFACE_TEMPLATE[4][1]) / 2 - ARCFACE_TEMPLATE[0][1]);
export function pitchProxy(kps) {
  const eyeY = (kps[0][1] + kps[1][1]) / 2, mouthY = (kps[3][1] + kps[4][1]) / 2;
  const span = mouthY - eyeY;
  if (!(span > 1)) return 1;
  return Math.abs((kps[2][1] - eyeY) / span - TEMPLATE_NOSE_RATIO);
}

// In-plane rotation of the eye line, in degrees.
export function rollDegrees(kps) {
  return (Math.atan2(kps[1][1] - kps[0][1], kps[1][0] - kps[0][0]) * 180) / Math.PI;
}

// How well the five landmarks fit the template after the best similarity transform. A large residual means the
// landmarks are not a plausible frontal face (profile, occlusion, a false detection), so the aligned crop is unreliable.
// residual = RMS template-space error / 112.
export function alignmentQuality(kps) {
  const reasons = [];
  if (!Array.isArray(kps) || kps.length !== 5) return { ok: false, residual: 1, rollDeg: 0, scale: 0, reasons: ['no_landmarks'] };
  const M = estimateSimilarity(kps);
  if (!M) return { ok: false, residual: 1, rollDeg: 0, scale: 0, reasons: ['degenerate_landmarks'] };
  let sum = 0;
  for (let i = 0; i < 5; i++) {
    const x = M.a * kps[i][0] - M.b * kps[i][1] + M.tx, y = M.b * kps[i][0] + M.a * kps[i][1] + M.ty;
    sum += (x - ARCFACE_TEMPLATE[i][0]) ** 2 + (y - ARCFACE_TEMPLATE[i][1]) ** 2;
  }
  const residual = Math.sqrt(sum / 5) / 112;
  const eyesOrdered = kps[1][0] > kps[0][0];
  const noseBetween = kps[2][1] > Math.max(kps[0][1], kps[1][1]) && kps[2][1] < Math.min(kps[3][1], kps[4][1]);
  if (!eyesOrdered || !noseBetween) reasons.push('implausible_geometry');
  return { ok: reasons.length === 0, residual, rollDeg: rollDegrees(kps), scale: M.scale, reasons };
}
