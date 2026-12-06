/* DEFENX Face AI Frame Preprocessing.
 * Pure image tensor preprocessing for SCRFD (letterbox NCHW), ArcFace (112x112 NCHW),
 * Anti-Spoof CNN (scaled crop NCHW), and inter-frame independence scoring.
 * Zero DOM dependency: runs in main thread, Web Workers, and Node unit tests.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DEFENX_FACE_PREPROCESSING = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

  function bilinearSample(data, width, height, x, y, outOffset, outArr) {
    const x0 = Math.floor(x), y0 = Math.floor(y);
    const x1 = Math.min(width - 1, x0 + 1), y1 = Math.min(height - 1, y0 + 1);
    const cx0 = clamp(x0, 0, width - 1), cy0 = clamp(y0, 0, height - 1);
    const dx = clamp(x - x0, 0, 1), dy = clamp(y - y0, 0, 1);
    const w00 = (1 - dx) * (1 - dy), w10 = dx * (1 - dy);
    const w01 = (1 - dx) * dy, w11 = dx * dy;
    const i00 = (cy0 * width + cx0) * 4;
    const i10 = (cy0 * width + x1) * 4;
    const i01 = (y1 * width + cx0) * 4;
    const i11 = (y1 * width + x1) * 4;
    outArr[outOffset] = data[i00] * w00 + data[i10] * w10 + data[i01] * w01 + data[i11] * w11;
    outArr[outOffset + 1] = data[i00 + 1] * w00 + data[i10 + 1] * w10 + data[i01 + 1] * w01 + data[i11 + 1] * w11;
    outArr[outOffset + 2] = data[i00 + 2] * w00 + data[i10 + 2] * w10 + data[i01 + 2] * w01 + data[i11 + 2] * w11;
  }

  /**
   * Letterbox RGBA image to targetWidth x targetHeight and normalize into NCHW Float32Array
   * for SCRFD: (pixel - mean) / std. Preserves aspect ratio with zero-padding on right/bottom.
   */
  function preprocessForSCRFD(image, options) {
    const opts = options || {};
    const targetW = opts.targetWidth || 320;
    const targetH = opts.targetHeight || 320;
    const mean = opts.mean !== undefined ? opts.mean : 127.5;
    const std = opts.std !== undefined ? opts.std : 128.0;
    const bgr = opts.colorOrder === "BGR";
    const { data, width, height } = image;
    if (!data || width <= 0 || height <= 0) {
      throw new Error("Invalid source image for SCRFD preprocessing");
    }

    const scale = Math.min(targetW / width, targetH / height);
    const resizedW = Math.max(1, Math.round(width * scale));
    const resizedH = Math.max(1, Math.round(height * scale));
    const plane = targetW * targetH;
    const tensor = new Float32Array(3 * plane);
    // Fill letterbox padding with normalized 0-pixel value
    const padVal = (0 - mean) / std;
    tensor.fill(padVal);

    const rgb = [0, 0, 0];
    const invScaleX = width / resizedW;
    const invScaleY = height / resizedH;
    for (let y = 0; y < resizedH; y++) {
      const sy = (y + 0.5) * invScaleY - 0.5;
      const rowOffset = y * targetW;
      for (let x = 0; x < resizedW; x++) {
        const sx = (x + 0.5) * invScaleX - 0.5;
        bilinearSample(data, width, height, sx, sy, 0, rgb);
        const idx = rowOffset + x;
        const c0 = bgr ? rgb[2] : rgb[0];
        const c1 = rgb[1];
        const c2 = bgr ? rgb[0] : rgb[2];
        tensor[idx] = (c0 - mean) / std;
        tensor[plane + idx] = (c1 - mean) / std;
        tensor[2 * plane + idx] = (c2 - mean) / std;
      }
    }

    return {
      tensor,
      dims: [1, 3, targetH, targetW],
      scale,
      resizedWidth: resizedW,
      resizedHeight: resizedH,
      origWidth: width,
      origHeight: height,
      padX: 0,
      padY: 0,
    };
  }

  /**
   * Convert an aligned RGBA face image (typically 112x112) into an ArcFace NCHW Float32 tensor.
   * Normalization: (pixel - 127.5) / 127.5 -> [-1, 1].
   */
  function preprocessForArcFace(alignedImage, options) {
    const opts = options || {};
    const size = opts.inputSize || 112;
    const mean = opts.mean !== undefined ? opts.mean : 127.5;
    const std = opts.std !== undefined ? opts.std : 127.5;
    const bgr = opts.colorOrder === "BGR";
    const { data, width, height } = alignedImage;
    if (!data || width !== size || height !== size) {
      throw new Error("ArcFace preprocessing requires an aligned " + size + "x" + size + " RGBA image");
    }
    const plane = size * size;
    const tensor = new Float32Array(3 * plane);
    for (let i = 0; i < plane; i++) {
      const p = i * 4;
      const r = data[p], g = data[p + 1], b = data[p + 2];
      tensor[i] = ((bgr ? b : r) - mean) / std;
      tensor[plane + i] = (g - mean) / std;
      tensor[2 * plane + i] = ((bgr ? r : b) - mean) / std;
    }
    return { tensor, dims: [1, 3, size, size] };
  }

  /**
   * Extract scaled context crop around a face bbox (default 2.7x, 80x80) for CNN anti-spoofing.
   */
  function preprocessForAntiSpoof(image, bbox, options) {
    const opts = options || {};
    const size = opts.inputSize || 80;
    const cropScale = opts.cropScale || 2.7;
    const bgr = opts.colorOrder !== "RGB";
    const { data, width, height } = image;
    const [bx, by, bw, bh] = bbox;
    const scale = Math.min((height - 1) / Math.max(1, bh), Math.min((width - 1) / Math.max(1, bw), cropScale));
    const newW = bw * scale;
    const newH = bh * scale;
    const cx = bx + bw / 2;
    const cy = by + bh / 2;
    const x0 = clamp(cx - newW / 2, 0, Math.max(0, width - 1));
    const y0 = clamp(cy - newH / 2, 0, Math.max(0, height - 1));
    const x1 = clamp(cx + newW / 2, x0 + 1, width);
    const y1 = clamp(cy + newH / 2, y0 + 1, height);
    const cropW = x1 - x0, cropH = y1 - y0;

    const plane = size * size;
    const tensor = new Float32Array(3 * plane);
    const rgb = [0, 0, 0];
    for (let y = 0; y < size; y++) {
      const sy = y0 + ((y + 0.5) / size) * cropH - 0.5;
      for (let x = 0; x < size; x++) {
        const sx = x0 + ((x + 0.5) / size) * cropW - 0.5;
        bilinearSample(data, width, height, sx, sy, 0, rgb);
        const idx = y * size + x;
        tensor[idx] = bgr ? rgb[2] : rgb[0];
        tensor[plane + idx] = rgb[1];
        tensor[2 * plane + idx] = bgr ? rgb[0] : rgb[2];
      }
    }
    return { tensor, dims: [1, 3, size, size], cropBox: [x0, y0, cropW, cropH] };
  }

  /**
   * Lightweight 16x16 luma signature of a face ROI to detect identical/frozen frames
   * so repeated adjacent frames are not treated as independent temporal evidence.
   */
  function computeRoiFingerprint(image, bbox) {
    const { data, width, height } = image;
    if (!data || !width || !height) return null;
    const grid = 16;
    const x0 = clamp(Math.floor(bbox[0]), 0, width - 1);
    const y0 = clamp(Math.floor(bbox[1]), 0, height - 1);
    const x1 = clamp(Math.ceil(bbox[0] + bbox[2]), x0 + 1, width);
    const y1 = clamp(Math.ceil(bbox[1] + bbox[3]), y0 + 1, height);
    const out = new Float32Array(grid * grid);
    for (let gy = 0; gy < grid; gy++) {
      const y = clamp(Math.floor(y0 + ((gy + 0.5) / grid) * (y1 - y0)), 0, height - 1);
      for (let gx = 0; gx < grid; gx++) {
        const x = clamp(Math.floor(x0 + ((gx + 0.5) / grid) * (x1 - x0)), 0, width - 1);
        const i = (y * width + x) * 4;
        out[gy * grid + gx] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      }
    }
    return out;
  }

  function fingerprintDelta(a, b) {
    if (!a || !b || a.length !== b.length) return Infinity;
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
    return sum / a.length;
  }

  return {
    preprocessForSCRFD,
    preprocessForArcFace,
    preprocessForAntiSpoof,
    computeRoiFingerprint,
    fingerprintDelta,
  };
});
