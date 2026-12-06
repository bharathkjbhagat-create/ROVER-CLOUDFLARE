/* DEFENX 5-Point Facial Landmark Alignment (p' = A p + t).
 * Solves exact 2D similarity transform (Umeyama least-squares) from 5 facial landmarks
 * (left eye, right eye, nose, left mouth corner, right mouth corner) onto the standard
 * 112x112 ArcFace canonical template, scores alignment quality, and performs bilinear warp.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DEFENX_FACE_ALIGNMENT = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // Canonical ArcFace 5-point template for 112x112 aligned input:
  // [leftEye, rightEye, noseTip, leftMouth, rightMouth]
  const ARCFACE_TEMPLATE_112 = Object.freeze([
    [38.2946, 51.6963],
    [73.5318, 51.5014],
    [56.0252, 71.7366],
    [41.5493, 92.3655],
    [70.7299, 92.2041],
  ]);

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

  function extract5PointFrom68(pts68) {
    if (!Array.isArray(pts68) || pts68.length < 68) return null;
    const avg = (indices) => {
      let sx = 0, sy = 0;
      for (const idx of indices) { sx += pts68[idx][0]; sy += pts68[idx][1]; }
      return [sx / indices.length, sy / indices.length];
    };
    return [
      avg([36, 37, 38, 39, 40, 41]), // left eye center
      avg([42, 43, 44, 45, 46, 47]), // right eye center
      [pts68[30][0], pts68[30][1]],  // nose tip
      [pts68[48][0], pts68[48][1]],  // left mouth corner
      [pts68[54][0], pts68[54][1]],  // right mouth corner
    ];
  }

  function extract5PointFromMediaPipe468(pts) {
    if (!Array.isArray(pts) || pts.length < 468) return null;
    const pt = (i) => [pts[i][0], pts[i][1]];
    const avg = (a, b) => [(pts[a][0] + pts[b][0]) / 2, (pts[a][1] + pts[b][1]) / 2];
    return [
      avg(33, 133), // left eye
      avg(362, 263), // right eye
      pt(1),         // nose tip
      pt(61),        // left mouth corner
      pt(291),       // right mouth corner
    ];
  }

  /**
   * Closed-form 2D similarity transform (rotation + uniform scale + translation):
   *   x' = a * x - b * y + tx
   *   y' = b * x + a * y + ty
   * Minimizes sum || A p_i + t - q_i ||^2 over corresponding 5 landmarks.
   */
  function estimateSimilarityTransform(srcPoints, dstPoints) {
    const dst = dstPoints || ARCFACE_TEMPLATE_112;
    if (!Array.isArray(srcPoints) || srcPoints.length !== 5 || dst.length !== 5) {
      return { ok: false, reason: "5 facial landmarks required for alignment" };
    }
    for (let i = 0; i < 5; i++) {
      if (!srcPoints[i] || !Number.isFinite(srcPoints[i][0]) || !Number.isFinite(srcPoints[i][1])) {
        return { ok: false, reason: "Non-finite facial landmark coordinates" };
      }
    }

    const n = 5;
    let mx = 0, my = 0, nx = 0, ny = 0;
    for (let i = 0; i < n; i++) {
      mx += srcPoints[i][0]; my += srcPoints[i][1];
      nx += dst[i][0]; ny += dst[i][1];
    }
    mx /= n; my /= n; nx /= n; ny /= n;

    let denom = 0, numA = 0, numB = 0;
    for (let i = 0; i < n; i++) {
      const sx = srcPoints[i][0] - mx;
      const sy = srcPoints[i][1] - my;
      const dx = dst[i][0] - nx;
      const dy = dst[i][1] - ny;
      denom += sx * sx + sy * sy;
      numA += sx * dx + sy * dy;
      numB += sx * dy - sy * dx;
    }

    if (denom < 1e-6) {
      return { ok: false, reason: "Degenerate facial landmark geometry" };
    }

    const a = numA / denom;
    const b = numB / denom;
    const tx = nx - (a * mx - b * my);
    const ty = ny - (b * mx + a * my);
    const scale = Math.hypot(a, b);
    const det = a * a + b * b;

    if (!Number.isFinite(scale) || scale <= 1e-4 || det <= 1e-8) {
      return { ok: false, reason: "Invalid affine alignment matrix" };
    }

    // Reprojection RMSE in destination (112x112) pixels
    let sqErr = 0;
    for (let i = 0; i < n; i++) {
      const px = a * srcPoints[i][0] - b * srcPoints[i][1] + tx;
      const py = b * srcPoints[i][0] + a * srcPoints[i][1] + ty;
      const ex = px - dst[i][0];
      const ey = py - dst[i][1];
      sqErr += ex * ex + ey * ey;
    }
    const rmse = Math.sqrt(sqErr / n);
    const dstIod = Math.hypot(dst[1][0] - dst[0][0], dst[1][1] - dst[0][1]);
    const normalizedRmse = dstIod > 0 ? rmse / dstIod : 1;
    const rollDeg = Math.atan2(srcPoints[1][1] - srcPoints[0][1], srcPoints[1][0] - srcPoints[0][0]) * (180 / Math.PI);

    // Inverse mapping (dst -> src) for clean bilinear backward warping:
    // src = A^-1 (dst - t)
    const invA = a / det;
    const invB = -b / det;
    const invTx = -(invA * tx - invB * ty);
    const invTy = -(invB * tx + invA * ty);

    return {
      ok: true,
      matrix: [[a, -b, tx], [b, a, ty]],
      inverse: [[invA, -invB, invTx], [invB, invA, invTy]],
      scale,
      rollDeg,
      rmse,
      normalizedRmse,
    };
  }

  function assessAlignmentQuality(srcPoints, transform, options) {
    const opts = options || {};
    const maxRmseRatio = opts.maxAlignmentRmseRatio !== undefined ? opts.maxAlignmentRmseRatio : 0.22;
    const maxRollDeg = opts.maxRollDeg !== undefined ? opts.maxRollDeg : 28;
    const reasons = [];

    if (!transform || !transform.ok) {
      return { acceptable: false, score: 0, reasons: [transform ? transform.reason : "alignment failed"] };
    }

    const leftEye = srcPoints[0], rightEye = srcPoints[1], nose = srcPoints[2];
    const leftMouth = srcPoints[3], rightMouth = srcPoints[4];
    const iod = Math.hypot(rightEye[0] - leftEye[0], rightEye[1] - leftEye[1]);

    if (!(iod >= 14)) reasons.push("inter-ocular distance too small");
    if (rightEye[0] <= leftEye[0]) reasons.push("inverted eye landmarks");
    if (nose[1] < Math.min(leftEye[1], rightEye[1]) - iod * 0.2) reasons.push("invalid nose position");
    const mouthMidY = (leftMouth[1] + rightMouth[1]) / 2;
    if (mouthMidY <= nose[1]) reasons.push("invalid mouth position");
    if (Math.abs(transform.rollDeg) > maxRollDeg) reasons.push("excessive head roll");
    if (transform.normalizedRmse > maxRmseRatio) reasons.push("poor landmark alignment");

    const qualityScore = clamp(1 - transform.normalizedRmse / (maxRmseRatio * 2), 0, 1);
    return {
      acceptable: reasons.length === 0,
      score: qualityScore,
      rmse: transform.rmse,
      normalizedRmse: transform.normalizedRmse,
      rollDeg: transform.rollDeg,
      iod,
      reasons,
    };
  }

  /**
   * Backward bilinear warp of RGBA source image using estimated similarity transform
   * into an outputSize x outputSize (default 112x112) RGBA buffer.
   */
  function warpAffineRGBA(image, transform, outputSize) {
    const size = outputSize || 112;
    const { data, width, height } = image;
    const out = new Uint8ClampedArray(size * size * 4);
    const inv = transform.inverse;
    const m00 = inv[0][0], m01 = inv[0][1], m02 = inv[0][2];
    const m10 = inv[1][0], m11 = inv[1][1], m12 = inv[1][2];

    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const sx = m00 * x + m01 * y + m02;
        const sy = m10 * x + m11 * y + m12;
        const dstIdx = (y * size + x) * 4;
        if (sx < 0 || sy < 0 || sx > width - 1 || sy > height - 1) {
          out[dstIdx] = 0; out[dstIdx + 1] = 0; out[dstIdx + 2] = 0; out[dstIdx + 3] = 255;
          continue;
        }
        const x0 = Math.floor(sx), y0 = Math.floor(sy);
        const x1 = Math.min(width - 1, x0 + 1), y1 = Math.min(height - 1, y0 + 1);
        const dx = sx - x0, dy = sy - y0;
        const w00 = (1 - dx) * (1 - dy), w10 = dx * (1 - dy);
        const w01 = (1 - dx) * dy, w11 = dx * dy;
        const i00 = (y0 * width + x0) * 4;
        const i10 = (y0 * width + x1) * 4;
        const i01 = (y1 * width + x0) * 4;
        const i11 = (y1 * width + x1) * 4;
        out[dstIdx] = Math.round(data[i00] * w00 + data[i10] * w10 + data[i01] * w01 + data[i11] * w11);
        out[dstIdx + 1] = Math.round(data[i00 + 1] * w00 + data[i10 + 1] * w10 + data[i01 + 1] * w01 + data[i11 + 1] * w11);
        out[dstIdx + 2] = Math.round(data[i00 + 2] * w00 + data[i10 + 2] * w10 + data[i01 + 2] * w01 + data[i11 + 2] * w11);
        out[dstIdx + 3] = 255;
      }
    }
    return { data: out, width: size, height: size };
  }

  function alignFace(image, landmarks5, options) {
    const opts = options || {};
    const size = opts.outputSize || 112;
    const scaleFactor = size / 112;
    const template = scaleFactor === 1
      ? ARCFACE_TEMPLATE_112
      : ARCFACE_TEMPLATE_112.map(p => [p[0] * scaleFactor, p[1] * scaleFactor]);

    const transform = estimateSimilarityTransform(landmarks5, template);
    const quality = assessAlignmentQuality(landmarks5, transform, opts);
    if (!transform.ok) {
      return { ok: false, aligned: null, transform, quality };
    }
    const aligned = image ? warpAffineRGBA(image, transform, size) : null;
    return { ok: quality.acceptable, aligned, transform, quality };
  }

  return {
    ARCFACE_TEMPLATE_112,
    extract5PointFrom68,
    extract5PointFromMediaPipe468,
    estimateSimilarityTransform,
    assessAlignmentQuality,
    warpAffineRGBA,
    alignFace,
  };
});
