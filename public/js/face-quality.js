/* DEFENX Face Quality Assessment Gate.
 * Evaluates detection size, confidence, pose (yaw/roll), sharpness (Laplacian variance),
 * illumination (exposure), partial occlusion cues, and alignment quality.
 * Faces failing quality checks are routed to FACE NOT CLEAR / UNVERIFIED (Case C).
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DEFENX_FACE_QUALITY = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const luma = (d, i) => 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];

  const DEFAULT_LIMITS = {
    minFaceWidthPx: 56,
    minFaceHeightPx: 56,
    minDetectorScore: 0.55,
    maxYawRatio: 0.42,
    maxRollDeg: 28,
    minSharpness: 25,
    minLuma: 35,
    maxLuma: 235,
    maxAlignmentRmseRatio: 0.22,
    minAspectRatio: 0.55,
    maxAspectRatio: 1.55,
  };

  function computeSharpnessAndLuma(image, bbox) {
    const { data, width: W, height: H } = image;
    const x0 = clamp(Math.floor(bbox[0]), 1, W - 2);
    const y0 = clamp(Math.floor(bbox[1]), 1, H - 2);
    const x1 = clamp(Math.ceil(bbox[0] + bbox[2]), x0 + 2, W - 1);
    const y1 = clamp(Math.ceil(bbox[1] + bbox[3]), y0 + 2, H - 1);
    const step = Math.max(1, Math.floor(Math.min(x1 - x0, y1 - y0) / 48));
    let n = 0, sum = 0, sumSq = 0, lumaSum = 0;
    for (let y = y0; y < y1; y += step) {
      for (let x = x0; x < x1; x += step) {
        const c = luma(data, (y * W + x) * 4);
        const lap = 4 * c
          - luma(data, (y * W + x - 1) * 4)
          - luma(data, (y * W + x + 1) * 4)
          - luma(data, ((y - 1) * W + x) * 4)
          - luma(data, ((y + 1) * W + x) * 4);
        sum += lap;
        sumSq += lap * lap;
        lumaSum += c;
        n++;
      }
    }
    if (!n) return { sharpness: 0, luma: 0 };
    const meanLap = sum / n;
    return { sharpness: Math.max(0, sumSq / n - meanLap * meanLap), luma: lumaSum / n };
  }

  function estimatePoseFrom5Pt(landmarks5) {
    if (!Array.isArray(landmarks5) || landmarks5.length !== 5) return null;
    const [le, re, nose, lm, rm] = landmarks5;
    const iod = Math.hypot(re[0] - le[0], re[1] - le[1]);
    if (iod <= 1e-3) return { yawRatio: 1, rollDeg: 90, iod: 0 };
    const eyeMidX = (le[0] + re[0]) / 2;
    const eyeMidY = (le[1] + re[1]) / 2;
    const mouthMidY = (lm[1] + rm[1]) / 2;
    const yawRatio = (nose[0] - eyeMidX) / iod;
    const rollDeg = Math.atan2(re[1] - le[1], re[0] - le[0]) * (180 / Math.PI);
    const verticalSpan = mouthMidY - eyeMidY;
    const pitchRatio = verticalSpan > 1e-3 ? (nose[1] - eyeMidY) / verticalSpan : 0.5;
    return { yawRatio, rollDeg, pitchRatio, iod };
  }

  function assessFaceQuality(face, image, alignmentQuality, overrides) {
    const cfg = Object.assign({}, DEFAULT_LIMITS, overrides || {});
    const reasons = [];
    const metrics = {};

    const bbox = face && face.bbox ? face.bbox : [0, 0, 0, 0];
    const [x, y, w, h] = bbox;
    metrics.width = w;
    metrics.height = h;
    metrics.score = Number(face && face.score) || 0;

    if (w < cfg.minFaceWidthPx || h < cfg.minFaceHeightPx) reasons.push("face too small");
    if (metrics.score < cfg.minDetectorScore) reasons.push("low detection confidence");

    const aspect = h > 0 ? w / h : 0;
    metrics.aspectRatio = aspect;
    if (aspect < cfg.minAspectRatio || aspect > cfg.maxAspectRatio) reasons.push("clipped or occluded face");

    if (image && image.width && image.height) {
      const nearEdge = x <= 1 || y <= 1 || (x + w) >= image.width - 1 || (y + h) >= image.height - 1;
      metrics.nearFrameEdge = nearEdge;
      if (nearEdge && (w < cfg.minFaceWidthPx * 1.25 || h < cfg.minFaceHeightPx * 1.25)) {
        reasons.push("partially outside frame");
      }
      const sl = computeSharpnessAndLuma(image, bbox);
      metrics.sharpness = sl.sharpness;
      metrics.luma = sl.luma;
      if (sl.sharpness < cfg.minSharpness) reasons.push("blurred");
      if (sl.luma < cfg.minLuma) reasons.push("too dark");
      if (sl.luma > cfg.maxLuma) reasons.push("overexposed");
    }

    const landmarks5 = face && face.landmarks5;
    if (landmarks5) {
      const pose = estimatePoseFrom5Pt(landmarks5);
      metrics.pose = pose;
      if (!pose || pose.iod < 14) reasons.push("landmarks too small");
      else {
        if (Math.abs(pose.yawRatio) > cfg.maxYawRatio) reasons.push("not facing camera");
        if (Math.abs(pose.rollDeg) > cfg.maxRollDeg) reasons.push("excessive head tilt");
      }
    }

    if (alignmentQuality && !alignmentQuality.acceptable) {
      reasons.push("poor alignment");
    }

    // Composite quality score in [0, 1]
    let score = 1.0;
    if (metrics.sharpness !== undefined) score *= clamp(metrics.sharpness / (cfg.minSharpness * 3), 0.1, 1);
    if (metrics.pose) score *= clamp(1 - Math.abs(metrics.pose.yawRatio) / (cfg.maxYawRatio * 1.5), 0.1, 1);
    score *= clamp(metrics.score, 0.1, 1);
    if (alignmentQuality && Number.isFinite(alignmentQuality.score)) score *= clamp(alignmentQuality.score, 0.1, 1);

    return {
      acceptable: reasons.length === 0,
      clear: reasons.length === 0,
      score: reasons.length === 0 ? clamp(score, 0, 1) : Math.min(0.45, clamp(score, 0, 1)),
      reasons,
      metrics,
    };
  }

  return {
    DEFAULT_LIMITS,
    computeSharpnessAndLuma,
    estimatePoseFrom5Pt,
    assessFaceQuality,
  };
});
