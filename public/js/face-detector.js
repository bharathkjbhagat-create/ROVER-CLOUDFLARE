/* DEFENX SCRFD Face Detector Decoder & NMS.
 * Decodes SCRFD multi-stride score, bbox distance, and 5-keypoint outputs,
 * unmaps letterbox coordinates, applies NMS, and validates detection geometry.
 * Detection is NOT identity recognition.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DEFENX_FACE_DETECTOR = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

  function computeIoU(a, b) {
    const x1 = Math.max(a[0], b[0]);
    const y1 = Math.max(a[1], b[1]);
    const x2 = Math.min(a[0] + a[2], b[0] + b[2]);
    const y2 = Math.min(a[1] + a[3], b[1] + b[3]);
    const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
    const union = Math.max(0, a[2]) * Math.max(0, a[3]) + Math.max(0, b[2]) * Math.max(0, b[3]) - inter;
    return union > 0 ? inter / union : 0;
  }

  function nms(detections, iouThreshold, maxDetections) {
    const iouTh = iouThreshold !== undefined ? iouThreshold : 0.4;
    const limit = maxDetections !== undefined ? maxDetections : 20;
    const sorted = detections.slice().sort((a, b) => b.score - a.score);
    const kept = [];
    for (let i = 0; i < sorted.length && kept.length < limit; i++) {
      const cand = sorted[i];
      let suppressed = false;
      for (let j = 0; j < kept.length; j++) {
        if (computeIoU(cand.bbox, kept[j].bbox) > iouTh) {
          suppressed = true;
          break;
        }
      }
      if (!suppressed) kept.push(cand);
    }
    return kept;
  }

  function generateAnchorCenters(inputHeight, inputWidth, stride, numAnchors) {
    const featH = Math.ceil(inputHeight / stride);
    const featW = Math.ceil(inputWidth / stride);
    const count = featH * featW * numAnchors;
    const centers = new Float32Array(count * 2);
    let ptr = 0;
    for (let y = 0; y < featH; y++) {
      const cy = y * stride;
      for (let x = 0; x < featW; x++) {
        const cx = x * stride;
        for (let a = 0; a < numAnchors; a++) {
          centers[ptr++] = cx;
          centers[ptr++] = cy;
        }
      }
    }
    return centers;
  }

  /**
   * Decode SCRFD outputs grouped per stride:
   * strideOutputs: Array<{ stride, scores: Float32Array, bboxes: Float32Array, kps?: Float32Array }>
   * meta: { inputWidth, inputHeight, scale, origWidth, origHeight, padX?, padY? }
   */
  function decodeSCRFDOutputs(strideOutputs, meta, options) {
    const opts = options || {};
    const scoreThreshold = opts.scoreThreshold !== undefined ? opts.scoreThreshold : 0.55;
    const nmsIouThreshold = opts.nmsIouThreshold !== undefined ? opts.nmsIouThreshold : 0.4;
    const maxDetections = opts.maxDetections !== undefined ? opts.maxDetections : 20;
    const numAnchors = opts.numAnchors !== undefined ? opts.numAnchors : 2;
    const minBoxPx = opts.minBoxPx !== undefined ? opts.minBoxPx : 12;

    const scale = meta.scale > 0 ? meta.scale : 1;
    const padX = meta.padX || 0;
    const padY = meta.padY || 0;
    const origW = meta.origWidth || meta.inputWidth;
    const origH = meta.origHeight || meta.inputHeight;
    const rawDetections = [];

    for (const head of strideOutputs || []) {
      const stride = head.stride;
      const scores = head.scores;
      const bboxes = head.bboxes;
      const kps = head.kps || null;
      if (!scores || !bboxes || !stride) continue;

      const centers = generateAnchorCenters(meta.inputHeight, meta.inputWidth, stride, numAnchors);
      const numProposals = Math.min(scores.length, Math.floor(bboxes.length / 4), Math.floor(centers.length / 2));

      for (let i = 0; i < numProposals; i++) {
        const rawScore = scores[i];
        if (!Number.isFinite(rawScore) || rawScore < scoreThreshold) continue;

        const cx = centers[i * 2];
        const cy = centers[i * 2 + 1];
        const bOff = i * 4;
        const x1 = ((cx - bboxes[bOff] * stride) - padX) / scale;
        const y1 = ((cy - bboxes[bOff + 1] * stride) - padY) / scale;
        const x2 = ((cx + bboxes[bOff + 2] * stride) - padX) / scale;
        const y2 = ((cy + bboxes[bOff + 3] * stride) - padY) / scale;

        const clampedX1 = clamp(x1, 0, origW);
        const clampedY1 = clamp(y1, 0, origH);
        const clampedX2 = clamp(x2, 0, origW);
        const clampedY2 = clamp(y2, 0, origH);
        const bw = clampedX2 - clampedX1;
        const bh = clampedY2 - clampedY1;
        if (!Number.isFinite(bw) || !Number.isFinite(bh) || bw < minBoxPx || bh < minBoxPx) continue;

        let landmarks5 = null;
        if (kps && kps.length >= (i + 1) * 10) {
          const kOff = i * 10;
          landmarks5 = [];
          let validKps = true;
          for (let k = 0; k < 5; k++) {
            const kx = ((cx + kps[kOff + k * 2] * stride) - padX) / scale;
            const ky = ((cy + kps[kOff + k * 2 + 1] * stride) - padY) / scale;
            if (!Number.isFinite(kx) || !Number.isFinite(ky)) {
              validKps = false;
              break;
            }
            landmarks5.push([clamp(kx, 0, origW), clamp(ky, 0, origH)]);
          }
          if (!validKps) landmarks5 = null;
        }

        rawDetections.push({
          bbox: [clampedX1, clampedY1, bw, bh],
          score: clamp(rawScore, 0, 1),
          landmarks5,
          detector: "scrfd",
        });
      }
    }

    return validateDetections(nms(rawDetections, nmsIouThreshold, maxDetections), origW, origH);
  }

  /**
   * Map raw ONNX Runtime Web output dictionary (e.g. 9 tensors for 3 strides x {score, bbox, kps})
   * into structured strideOutputs for decodeSCRFDOutputs.
   */
  function groupOnnxOutputsByStride(outputs, inputWidth, inputHeight, strides, numAnchors) {
    const strideList = strides || [8, 16, 32];
    const anchors = numAnchors || 2;
    const tensors = Object.values(outputs || {}).filter(t => t && t.data && t.dims);
    const byStride = [];

    for (const stride of strideList) {
      const expectedN = Math.ceil(inputHeight / stride) * Math.ceil(inputWidth / stride) * anchors;
      let scores = null, bboxes = null, kps = null;
      for (const t of tensors) {
        const dims = t.dims;
        const rows = dims.length >= 2 && dims[0] === 1 && dims.length === 3 ? dims[1] : dims[0];
        const cols = dims.length === 1 ? 1 : dims[dims.length - 1];
        if (rows === expectedN && cols === 1 && t.data.length === expectedN) {
          scores = t.data;
        } else if (rows === expectedN && cols === 4 && t.data.length === expectedN * 4) {
          bboxes = t.data;
        } else if (rows === expectedN && cols === 10 && t.data.length === expectedN * 10) {
          kps = t.data;
        }
      }
      if (scores && bboxes) {
        byStride.push({ stride, scores, bboxes, kps });
      }
    }
    return byStride;
  }

  function validateDetections(detections, frameWidth, frameHeight) {
    return (detections || []).filter(det => {
      if (!det || !Array.isArray(det.bbox) || det.bbox.length !== 4) return false;
      const [x, y, w, h] = det.bbox;
      if (![x, y, w, h, det.score].every(Number.isFinite)) return false;
      if (w <= 0 || h <= 0 || det.score <= 0) return false;
      if (frameWidth && frameHeight && (x >= frameWidth || y >= frameHeight)) return false;
      return true;
    });
  }

  return {
    computeIoU,
    nms,
    generateAnchorCenters,
    decodeSCRFDOutputs,
    groupOnnxOutputsByStride,
    validateDetections,
  };
});
