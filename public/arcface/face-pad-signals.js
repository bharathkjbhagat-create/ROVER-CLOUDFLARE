// Multi-signal Presentation Attack Detection (PAD), liveness, and replay-defense signals.
// Pure module (no DOM, no models, no logging) shared by the worker, FacePipeline, and validation tests.
// A single signal (e.g. blink alone or CNN alone) is NEVER sufficient to declare a person live.
// Software-only RGB checks reduce risk; they cannot guarantee 100% defense against 3D masks or HD replays.

export const VERDICT_LABEL = {
  VERIFIED: 'REAL PERSON VERIFIED',
  UNKNOWN: 'UNKNOWN PERSON',
  SPOOF: 'SPOOF SUSPECTED',
  VERIFY: 'VERIFICATION REQUIRED',
};

export function labelForState(state) {
  if (state === 'RECOGNIZED') return VERDICT_LABEL.VERIFIED;
  if (state === 'UNKNOWN') return VERDICT_LABEL.UNKNOWN;
  if (state === 'SPOOF') return VERDICT_LABEL.SPOOF;
  return VERDICT_LABEL.VERIFY;
}

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

// Detect platform depth hardware honestly (never fabricate depth support).
export function detectHardwareDepthSupport(track) {
  try {
    if (!track || typeof track.getCapabilities !== 'function') {
      return { supported: false, source: 'monocular_parallax_proxy' };
    }
    const caps = track.getCapabilities() || {};
    if (caps.depth || caps.depthNear || caps.depthFar) {
      return { supported: true, source: 'hardware_depth_sensor' };
    }
  } catch (_) {}
  return { supported: false, source: 'monocular_parallax_proxy' };
}

// Compact 8x8 grayscale luminance digest (64 Uint8 values) of an RGBA region for frozen/loop replay checks.
export function computePatchDigest(rgba, w, h, box = null) {
  if (!rgba || !(w > 0) || !(h > 0)) return null;
  const x0 = box ? clamp(Math.floor(box[0]), 0, w - 1) : 0;
  const y0 = box ? clamp(Math.floor(box[1]), 0, h - 1) : 0;
  const x1 = box ? clamp(Math.ceil(box[2]), x0 + 1, w) : w;
  const y1 = box ? clamp(Math.ceil(box[3]), y0 + 1, h) : h;
  const bw = Math.max(1, x1 - x0), bh = Math.max(1, y1 - y0);
  const out = new Uint8Array(64);
  for (let gy = 0; gy < 8; gy++) {
    for (let gx = 0; gx < 8; gx++) {
      const sx0 = x0 + Math.floor((gx * bw) / 8);
      const sx1 = Math.max(sx0 + 1, x0 + Math.floor(((gx + 1) * bw) / 8));
      const sy0 = y0 + Math.floor((gy * bh) / 8);
      const sy1 = Math.max(sy0 + 1, y0 + Math.floor(((gy + 1) * bh) / 8));
      let sum = 0, n = 0;
      for (let y = sy0; y < sy1 && y < h; y++) {
        for (let x = sx0; x < sx1 && x < w; x++) {
          const i = (y * w + x) * 4;
          sum += 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
          n++;
        }
      }
      out[gy * 8 + gx] = n ? Math.round(sum / n) : 0;
    }
  }
  return out;
}

export function digestDiff(a, b) {
  if (!a || !b || a.length !== b.length || !a.length) return Infinity;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
  return s / a.length;
}

function lumaAt(data, W, H, x, y) {
  const ix = clamp(Math.round(x), 0, W - 1), iy = clamp(Math.round(y), 0, H - 1);
  const i = (iy * W + ix) * 4;
  return 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
}

// Check four straight rectangular bezel/photo edges at multiple scales around the face box.
function detectScreenBezel(data, W, H, box, sensitivity) {
  const bw = Math.max(8, box[2] - box[0]), bh = Math.max(8, box[3] - box[1]);
  const cx = (box[0] + box[2]) / 2, cy = (box[1] + box[3]) / 2;
  const scales = [1.25, 1.55, 1.9, 2.25];
  const samples = 20;
  const edgeThr = Math.round(28 - sensitivity * 10); // 18..26
  const sideMin = 0.72 - sensitivity * 0.12;          // 0.60..0.70

  let bestSides = 0, bestStrength = 0;
  for (const s of scales) {
    const x1 = cx - (bw * s) / 2, x2 = cx + (bw * s) / 2;
    const y1 = cy - (bh * s) / 2, y2 = cy + (bh * s) / 2;
    if (x1 < 3 || y1 < 3 || x2 > W - 4 || y2 > H - 4) continue;
    const evalSide = (ptFn, nx, ny) => {
      let hit = 0, mag = 0;
      for (let k = 0; k < samples; k++) {
        const [px, py] = ptFn((k + 0.5) / samples);
        const d = Math.abs(lumaAt(data, W, H, px - nx, py - ny) - lumaAt(data, W, H, px + nx, py + ny));
        mag += d;
        if (d >= edgeThr) hit++;
      }
      return { ratio: hit / samples, mag: mag / samples };
    };
    const sides = [
      evalSide((t) => [x1 + t * (x2 - x1), y1], 0, 2),
      evalSide((t) => [x2, y1 + t * (y2 - y1)], 2, 0),
      evalSide((t) => [x1 + t * (x2 - x1), y2], 0, 2),
      evalSide((t) => [x1, y1 + t * (y2 - y1)], 2, 0),
    ];
    const passing = sides.filter((sd) => sd.ratio >= sideMin).length;
    const avgRatio = sides.reduce((a, b) => a + b.ratio, 0) / 4;
    if (passing > bestSides || (passing === bestSides && avgRatio > bestStrength)) {
      bestSides = passing;
      bestStrength = avgRatio;
    }
  }
  return { sidesPassing: bestSides, strength: bestStrength, detected: bestSides === 4 && bestStrength >= sideMin + 0.05 };
}

// Passive texture, reflection/glare, moire, skin-chromaticity, and bezel analyzer.
// rgba: Uint8ClampedArray/Uint8Array of W x H RGBA pixels; box: [x1, y1, x2, y2].
export function analyzeFrameSpoofSignals(rgba, W, H, box, { sensitivity = 0.65, checkBezel = true } = {}) {
  if (!rgba || !(W > 0) || !(H > 0) || !Array.isArray(box) || box.length !== 4) {
    return {
      textureClean: false, reflectionClean: false, screenBezel: false, printSurface: false,
      suspicious: false, hardSpoof: false, riskScore: 0.5, cues: ['pad_input_missing'], metrics: {},
    };
  }
  const sens = clamp(Number(sensitivity) || 0.65, 0.2, 1.0);
  const x0 = clamp(Math.floor(box[0]), 0, W - 1);
  const y0 = clamp(Math.floor(box[1]), 0, H - 1);
  const x1 = clamp(Math.ceil(box[2]), x0 + 2, W);
  const y1 = clamp(Math.ceil(box[3]), y0 + 2, H);
  const step = Math.max(1, Math.floor(Math.min(x1 - x0, y1 - y0) / 48));

  let total = 0, glarePx = 0, satSum = 0, satSq = 0, skinPx = 0;
  // Stride-1 scanline moire check (avoids Nyquist aliasing when main sampling step >= 2).
  let altH = 0, transH = 0, altV = 0, transV = 0;
  let lumaSum = 0, lumaSq = 0, blueBiasPx = 0, lapSum = 0, lapSq = 0, lapN = 0;
  const histR = new Uint16Array(16);
  const rows = 10, cols = 10;
  for (let r = 0; r < rows; r++) {
    const y = Math.min(y1 - 1, y0 + Math.floor(((r + 0.5) * (y1 - y0)) / rows));
    let prevL = -1, prevSign = 0;
    for (let x = x0; x < x1; x++) {
      const i = (y * W + x) * 4;
      const l = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
      if (prevL >= 0) {
        const d = l - prevL;
        if (Math.abs(d) >= 10) {
          const sign = d > 0 ? 1 : -1;
          if (prevSign !== 0 && sign !== prevSign) altH++;
          transH++;
          prevSign = sign;
        }
      }
      prevL = l;
    }
  }
  for (let c = 0; c < cols; c++) {
    const x = Math.min(x1 - 1, x0 + Math.floor(((c + 0.5) * (x1 - x0)) / cols));
    let prevL = -1, prevSign = 0;
    for (let y = y0; y < y1; y++) {
      const i = (y * W + x) * 4;
      const l = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
      if (prevL >= 0) {
        const d = l - prevL;
        if (Math.abs(d) >= 10) {
          const sign = d > 0 ? 1 : -1;
          if (prevSign !== 0 && sign !== prevSign) altV++;
          transV++;
          prevSign = sign;
        }
      }
      prevL = l;
    }
  }

  for (let y = y0; y < y1; y += step) {
    for (let x = x0; x < x1; x += step) {
      const i = (y * W + x) * 4;
      const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
      const l = 0.299 * r + 0.587 * g + 0.114 * b;
      const maxC = Math.max(r, g, b), minC = Math.min(r, g, b);
      const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
      satSum += sat; satSq += sat * sat;
      lumaSum += l; lumaSq += l * l;
      histR[r >> 4]++;

      if (r >= 245 && g >= 245 && b >= 245) glarePx++;
      if (b > r + 18 && b > g + 6 && l > 65) blueBiasPx++;

      const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
      const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
      if (cb >= 77 && cb <= 127 && cr >= 133 && cr <= 173 && l >= 35 && l <= 240) skinPx++;

      if (x > x0 && y > y0 && x + step < x1 && y + step < y1) {
        const lap = 4 * l
          - lumaAt(rgba, W, H, x - step, y) - lumaAt(rgba, W, H, x + step, y)
          - lumaAt(rgba, W, H, x, y - step) - lumaAt(rgba, W, H, x, y + step);
        lapSum += lap; lapSq += lap * lap; lapN++;
      }
      total++;
    }
  }

  if (!total) {
    return {
      textureClean: false, reflectionClean: false, screenBezel: false, printSurface: false,
      suspicious: false, hardSpoof: false, riskScore: 0.5, cues: ['pad_empty_roi'], metrics: {},
    };
  }

  const glareRatio = glarePx / total;
  const satMean = satSum / total;
  const satStd = Math.sqrt(Math.max(0, satSq / total - satMean * satMean));
  const skinRatio = skinPx / total;
  const blueRatio = blueBiasPx / total;
  const lumaMean = lumaSum / total;
  const lumaStd = Math.sqrt(Math.max(0, lumaSq / total - lumaMean * lumaMean));
  const moireH = transH >= 16 ? altH / transH : 0;
  const moireV = transV >= 16 ? altV / transV : 0;
  const moireRatio = Math.max(moireH, moireV);
  const textureVar = lapN ? Math.max(0, lapSq / lapN - (lapSum / lapN) ** 2) : 0;
  let binsUsed = 0;
  for (let i = 0; i < 16; i++) if (histR[i] > total * 0.015) binsUsed++;

  const bezel = checkBezel ? detectScreenBezel(rgba, W, H, box, sens) : { sidesPassing: 0, strength: 0, detected: false };

  // Sensitivity-scaled thresholds (sens=0.65 yields balanced defaults)
  const moireThr = 0.80 - sens * 0.14;       // ~0.71 at 0.65
  const moireHard = 0.88 - sens * 0.10;      // ~0.815 at 0.65
  const glareThr = 0.24 - sens * 0.10;       // ~0.175 at 0.65
  const glareHard = 0.36 - sens * 0.10;      // ~0.295 at 0.65
  const achromaticThr = 0.045 + sens * 0.015; // ~0.055

  const cues = [];
  let risk = 0;
  const moireTransOk = Math.max(transH, transV) >= 24;
  if (moireRatio >= moireThr && moireTransOk) {
    cues.push('screen_moire_pattern');
    risk += moireRatio >= moireHard ? 0.55 : 0.35;
  }
  if (glareRatio >= glareThr) {
    cues.push('screen_specular_glare');
    risk += glareRatio >= glareHard ? 0.50 : 0.30;
  }
  if (blueRatio >= 0.30 && satMean >= 0.12) {
    cues.push('screen_blue_cast');
    risk += 0.25;
  }
  const printSurface = satMean < achromaticThr && satStd < 0.045;
  if (printSurface && lumaMean >= 35) {
    cues.push('achromatic_print_surface');
    risk += 0.45;
  }
  // Low skin-chroma ratio on an otherwise well-lit face suggests printed monochrome/mask/screen tint.
  if (lumaMean >= 45 && lumaMean <= 220 && skinRatio < 0.16 && satMean > 0.03) {
    cues.push('abnormal_skin_chromaticity');
    risk += 0.28;
  }
  if (lumaMean >= 40 && lumaStd >= 14 && textureVar < 12 && binsUsed <= 4) {
    cues.push('flat_rendered_surface');
    risk += 0.35;
  }
  if (bezel.detected) {
    cues.push('rectangular_screen_or_photo_frame');
    risk += 0.55;
  }

  risk = clamp(risk, 0, 1);
  const textureClean = !cues.includes('screen_moire_pattern')
    && !cues.includes('achromatic_print_surface')
    && !cues.includes('flat_rendered_surface')
    && !cues.includes('abnormal_skin_chromaticity');
  const reflectionClean = !cues.includes('screen_specular_glare') && !cues.includes('screen_blue_cast');
  const hardSpoof = bezel.detected
    || (moireRatio >= moireHard && moireTransOk)
    || glareRatio >= glareHard
    || (printSurface && lumaMean >= 45 && skinRatio < 0.12)
    || cues.length >= 2
    || risk >= (0.85 - sens * 0.25);
  const suspicious = cues.length > 0;

  return {
    textureClean,
    reflectionClean,
    screenBezel: bezel.detected,
    printSurface,
    suspicious,
    hardSpoof,
    riskScore: Number(risk.toFixed(3)),
    cues,
    metrics: {
      glareRatio: Number(glareRatio.toFixed(3)),
      moireRatio: Number(moireRatio.toFixed(3)),
      satMean: Number(satMean.toFixed(3)),
      skinRatio: Number(skinRatio.toFixed(3)),
      blueRatio: Number(blueRatio.toFixed(3)),
      lumaMean: Number(lumaMean.toFixed(1)),
      textureVar: Number(textureVar.toFixed(1)),
      bezelSides: bezel.sidesPassing,
    },
  };
}

// Compute non-rigid shape residual (scale/rotation/translation removed) on landmark pairs.
function procrustesResidual(a, b, indices) {
  const n = indices.length;
  let cax = 0, cay = 0, cbx = 0, cby = 0;
  for (const idx of indices) {
    cax += a[idx][0] / n; cay += a[idx][1] / n;
    cbx += b[idx][0] / n; cby += b[idx][1] / n;
  }
  let na = 0, nb = 0;
  const A = indices.map((i) => [a[i][0] - cax, a[i][1] - cay]);
  const B = indices.map((i) => [b[i][0] - cbx, b[i][1] - cby]);
  for (let i = 0; i < n; i++) {
    na += A[i][0] ** 2 + A[i][1] ** 2;
    nb += B[i][0] ** 2 + B[i][1] ** 2;
  }
  na = Math.sqrt(na); nb = Math.sqrt(nb);
  if (na < 1e-3 || nb < 1e-3) return 0;
  let dot = 0, crs = 0;
  for (let i = 0; i < n; i++) {
    const ax = A[i][0] / na, ay = A[i][1] / na;
    const bx = B[i][0] / nb, by = B[i][1] / nb;
    dot += ax * bx + ay * by;
    crs += bx * ay - by * ax;
  }
  const th = Math.atan2(crs, dot), c = Math.cos(th), s = Math.sin(th);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const ax = A[i][0] / na, ay = A[i][1] / na;
    const bx = B[i][0] / nb, by = B[i][1] / nb;
    const rx = c * bx - s * by, ry = s * bx + c * by;
    sum += (ax - rx) ** 2 + (ay - ry) ** 2;
  }
  return Math.sqrt(sum / n);
}

const EYE_RING_INDICES = [36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47];
const FULL_POSE_INDICES = [36, 39, 42, 45, 30, 33, 48, 54, 51, 57, 4, 12, 8];

function eyeAspect(pts) {
  const one = (a, b, c, d, e, f) => {
    const h = dist(pts[a], pts[d]);
    return h > 0 ? (dist(pts[b], pts[f]) + dist(pts[c], pts[e])) / (2 * h) : 0;
  };
  return (one(36, 37, 38, 39, 40, 41) + one(42, 43, 44, 45, 46, 47)) / 2;
}

// Per-track multi-frame liveness & replay detector.
export class TemporalLivenessSignals {
  constructor() { this.reset(); }

  reset() {
    this.firstAt = null;
    this.refPts = null;
    this.nonRigidSamples = [];
    this.yawSamples = [];
    this.parallaxPairs = []; // { yaw, asymmetry, eyeRatio }
    this.earHistory = [];
    this.blinkStart = null;
    this.blinkTimes = [];
    this.blinkDurations = [];
    this.eyeClosed = false;
    this.blinkAnomalies = 0;
    this.digests = [];       // { t, d: Uint8Array(64) }
    this.frameDiffs = [];
    this.staticFrames = 0;
    this.loopDetected = false;
    this.flickerDeltas = [];
    this.lastMeanLuma = null;
    this.lastPad = null;
    this.padHistory = [];
    this.hardwareDepth = { supported: false, consistent: null, source: 'monocular_parallax_proxy' };
  }

  pushPad(pad, now) {
    if (!pad || typeof pad !== 'object') return;
    this.lastPad = pad;
    this.padHistory.push({ t: now, pad });
    if (this.padHistory.length > 16) this.padHistory.shift();
  }

  pushHardwareDepth(depthInfo) {
    if (!depthInfo || typeof depthInfo !== 'object') return;
    this.hardwareDepth = {
      supported: !!depthInfo.supported,
      consistent: typeof depthInfo.consistent === 'boolean' ? depthInfo.consistent : null,
      source: depthInfo.source || (depthInfo.supported ? 'hardware_depth_sensor' : 'monocular_parallax_proxy'),
    };
  }

  // Feed compact 8x8 luminance patch digest to detect static photos, frozen video, loops, and flicker.
  pushDigest(digest, now) {
    if (!digest || digest.length !== 64) return;
    if (this.firstAt === null) this.firstAt = now;
    let mean = 0;
    for (let i = 0; i < 64; i++) mean += digest[i];
    mean /= 64;
    if (this.lastMeanLuma !== null) {
      this.flickerDeltas.push(mean - this.lastMeanLuma);
      if (this.flickerDeltas.length > 18) this.flickerDeltas.shift();
    }
    this.lastMeanLuma = mean;

    const prev = this.digests.length ? this.digests[this.digests.length - 1] : null;
    if (prev) {
      const diff = digestDiff(digest, prev.d);
      this.frameDiffs.push(diff);
      if (this.frameDiffs.length > 24) this.frameDiffs.shift();
      if (diff < 0.8) this.staticFrames++;
      else this.staticFrames = Math.max(0, this.staticFrames - 1);
    }

    // Loop replay detection: check if the last 4 consecutive frames repeat an earlier 4-frame sequence >= 1.5s ago
    this.digests.push({ t: now, d: digest });
    if (this.digests.length > 60) this.digests.shift();
    const len = this.digests.length;
    if (len >= 12) {
      const seqLen = 4;
      for (let start = 0; start <= len - seqLen - 6; start++) {
        if (now - this.digests[start + seqLen - 1].t < 1500) continue;
        let maxDiff = 0;
        for (let k = 0; k < seqLen; k++) {
          const d = digestDiff(this.digests[start + k].d, this.digests[len - seqLen + k].d);
          if (d > maxDiff) maxDiff = d;
        }
        if (maxDiff < 1.2) { this.loopDetected = true; break; }
      }
    }
  }

  // Feed 68-slot facial landmarks (pixel coords) to measure natural motion, blink timing, and 3D parallax proxy.
  pushLandmarks(pts68, now) {
    if (!Array.isArray(pts68) || pts68.length < 60) return;
    if (this.firstAt === null) this.firstAt = now;
    const valid = FULL_POSE_INDICES.every((i) => Array.isArray(pts68[i]) && pts68[i].length >= 2 && pts68[i].every(Number.isFinite));
    if (!valid) return;

    if (!this.refPts) this.refPts = pts68.map((p) => p.slice());
    const nr = procrustesResidual(this.refPts, pts68, FULL_POSE_INDICES);
    this.nonRigidSamples.push({ t: now, v: nr });
    if (this.nonRigidSamples.length > 40) this.nonRigidSamples.shift();

    // Yaw + monocular 3D parallax proxy (nose shift relative to eye midpoint vs left/right eye-to-nose asymmetry)
    const eyeL = [(pts68[36][0] + pts68[39][0]) / 2, (pts68[36][1] + pts68[39][1]) / 2];
    const eyeR = [(pts68[42][0] + pts68[45][0]) / 2, (pts68[42][1] + pts68[45][1]) / 2];
    const eyeMid = [(eyeL[0] + eyeR[0]) / 2, (eyeL[1] + eyeR[1]) / 2];
    const iod = Math.max(1, dist(eyeL, eyeR));
    const yaw = (pts68[30][0] - eyeMid[0]) / iod;
    this.yawSamples.push({ t: now, v: yaw });
    if (this.yawSamples.length > 45) this.yawSamples.shift();

    const dLeft = dist(pts68[30], pts68[36]);
    const dRight = dist(pts68[30], pts68[45]);
    const jawL = Math.max(1, dist(pts68[4], pts68[30]));
    const jawR = Math.max(1, dist(pts68[12], pts68[30]));
    const noseAsym = (dLeft - dRight) / (dLeft + dRight + 1e-6);
    const jawAsym = (jawL - jawR) / (jawL + jawR + 1e-6);
    this.parallaxPairs.push({ yaw, noseAsym, jawAsym, nrEye: procrustesResidual(this.refPts, pts68, EYE_RING_INDICES) });
    if (this.parallaxPairs.length > 45) this.parallaxPairs.shift();

    // Natural blink pattern tracking
    const e = eyeAspect(pts68);
    this.earHistory.push(e);
    if (this.earHistory.length > 60) this.earHistory.shift();
    if (this.earHistory.length >= 6) {
      const sorted = this.earHistory.slice().sort((a, b) => a - b);
      const base = sorted[Math.floor(sorted.length * 0.75)];
      if (base >= 0.16) {
        const closed = e < base * 0.74;
        if (closed && !this.eyeClosed) {
          this.eyeClosed = true;
          this.blinkStart = now;
        } else if (!closed && this.eyeClosed) {
          this.eyeClosed = false;
          const dur = this.blinkStart === null ? 0 : now - this.blinkStart;
          this.blinkStart = null;
          // Allow up to 1200ms so legitimate blinks sampled at ~3-4 FPS on WASM/CPU hardware are not dropped.
          if (dur >= 40 && dur <= 1200) {
            this.blinkTimes.push(now);
            this.blinkDurations.push(dur);
            if (this.blinkTimes.length > 10) { this.blinkTimes.shift(); this.blinkDurations.shift(); }
          } else {
            this.blinkAnomalies++;
          }
        }
      }
    }
  }

  _hasFlicker() {
    if (this.flickerDeltas.length < 8) return false;
    let flips = 0, big = 0;
    for (let i = 1; i < this.flickerDeltas.length; i++) {
      const a = this.flickerDeltas[i - 1], b = this.flickerDeltas[i];
      if (Math.abs(a) >= 4 && Math.abs(b) >= 4 && a * b < 0) flips++;
      if (Math.abs(b) >= 4) big++;
    }
    return big >= 6 && flips >= 5;
  }

  _hasMetronomicReplayBlink() {
    if (this.blinkTimes.length < 4) return false;
    const gaps = [];
    for (let i = 1; i < this.blinkTimes.length; i++) gaps.push(this.blinkTimes[i] - this.blinkTimes[i - 1]);
    const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    if (mean < 400) return true; // unnaturally rapid looping blink
    const std = Math.sqrt(gaps.reduce((s, g) => s + (g - mean) ** 2, 0) / gaps.length);
    return mean > 0 && std / mean < 0.03;
  }

  evaluate(now, { challengeVerified = false, antispoof = null, pictureCue = null, policy = 'challenge', sensitivity = 0.65, timeoutMs = 20000, antispoofEnabled = true, livenessEnabled = true } = {}) {
    const sens = clamp(Number(sensitivity) || 0.65, 0.2, 1.0);
    // 'instant' is intentionally disallowed here: a single frame or missing liveness can never verify a real person.
    const effectivePolicy = policy === 'strict' ? 'strict' : policy === 'passive_or_challenge' ? 'passive_or_challenge' : 'challenge';
    const spoofReasons = [];
    const pendingReasons = [];

    if (pictureCue) spoofReasons.push('picture cue: ' + pictureCue);
    if (antispoofEnabled && antispoof && antispoof.verdict === 'SPOOF SUSPECTED') spoofReasons.push('anti-spoof model');

    // Passive PAD aggregation over recent frames (2+ suspicious or any hardSpoof -> SPOOF SUSPECTED)
    const recentPads = this.padHistory.filter((x) => now - x.t <= 6000);
    const padCues = [];
    let textureClean = true, reflectionClean = true, meanRisk = 0;
    if (recentPads.length) {
      let hardCount = 0, texBad = 0, refBad = 0;
      for (const item of recentPads) {
        meanRisk += item.pad.riskScore || 0;
        if (item.pad.hardSpoof) hardCount++;
        if (!item.pad.textureClean) texBad++;
        if (!item.pad.reflectionClean) refBad++;
        for (const c of item.pad.cues || []) if (!padCues.includes(c)) padCues.push(c);
      }
      meanRisk /= recentPads.length;
      const needRatio = recentPads.length >= 2 ? 0.5 : 1;
      textureClean = texBad / recentPads.length < needRatio;
      reflectionClean = refBad / recentPads.length < needRatio;
      if (hardCount >= 1 && (recentPads.length === 1 || hardCount / recentPads.length >= 0.4 || padCues.includes('rectangular_screen_or_photo_frame'))) {
        spoofReasons.push(...padCues.slice(0, 3));
      } else if (meanRisk >= (0.82 - sens * 0.25) && recentPads.length >= 2) {
        spoofReasons.push(...padCues.slice(0, 3));
      }
    }

    // Frozen / static image / looped replay / display flicker checks
    const staticThreshold = Math.round(14 - sens * 8); // 6..12 consecutive near-identical frames
    const frozen = this.staticFrames >= staticThreshold && this.frameDiffs.length >= staticThreshold;
    const flicker = this._hasFlicker();
    const metronomicBlink = this._hasMetronomicReplayBlink();
    if (this.loopDetected) spoofReasons.push('video_loop_replay');
    if (flicker) spoofReasons.push('screen_flicker_detected');
    if (metronomicBlink) spoofReasons.push('synthetic_blink_loop');
    if (frozen && !challengeVerified) spoofReasons.push('static_image_frozen');

    // Hardware depth rejection if real depth sensor disagrees
    if (this.hardwareDepth.supported && this.hardwareDepth.consistent === false) {
      spoofReasons.push('depth_flat_surface');
    }

    // Natural non-rigid motion + head pose + monocular 3D parallax consistency
    const nrVals = this.nonRigidSamples.map((x) => x.v);
    const maxNr = nrVals.length ? Math.max(...nrVals) : 0;
    const yawVals = this.yawSamples.map((x) => x.v);
    const yawSpan = yawVals.length >= 2 ? Math.max(...yawVals) - Math.min(...yawVals) : 0;
    const hasNaturalMotion = maxNr >= (0.025 + sens * 0.01);
    const hasHeadTurn = yawSpan >= 0.16;
    const hasBlink = this.blinkTimes.length >= 1 && !metronomicBlink;

    // Monocular 3D parallax check: during significant head turns, flat planar tilt changes nose & jaw identically.
    let depthConsistency = this.hardwareDepth.supported ? this.hardwareDepth.consistent === true : false;
    let planarSuspected = false;
    if (!this.hardwareDepth.supported && this.parallaxPairs.length >= 6 && yawSpan >= 0.20) {
      const diffs = this.parallaxPairs.map((p) => Math.abs(p.noseAsym - p.jawAsym));
      const noseRange = Math.max(...this.parallaxPairs.map((p) => p.noseAsym)) - Math.min(...this.parallaxPairs.map((p) => p.noseAsym));
      const diffRange = Math.max(...diffs) - Math.min(...diffs);
      if (noseRange >= 0.08 && diffRange < 0.015) planarSuspected = true;
      else if (noseRange >= 0.06 && diffRange >= 0.025) depthConsistency = true;
    }
    if (planarSuspected) spoofReasons.push('planar_distortion_suspected');

    // Count independent passing signals (a single signal NEVER passes!)
    const padAvailable = recentPads.length > 0;
    const cnnLive = antispoofEnabled && !!antispoof && antispoof.verdict === 'LIVE CANDIDATE';
    const cnnSpoof = antispoofEnabled && !!antispoof && antispoof.verdict === 'SPOOF SUSPECTED';
    const temporalClean = !this.loopDetected && !flicker && !frozen && !metronomicBlink;

    const signalFlags = {
      challenge: !!challengeVerified,
      motion: hasNaturalMotion,
      blink: hasBlink,
      headPose: hasHeadTurn,
      depth: depthConsistency,
      texture: padAvailable ? textureClean : null,
      reflection: padAvailable ? reflectionClean : null,
      temporal: temporalClean,
      antispoofCnn: antispoofEnabled && antispoof ? (cnnLive ? true : cnnSpoof ? false : null) : null,
    };

    const passingPositiveSignals = [
      challengeVerified,
      hasNaturalMotion,
      hasBlink,
      hasHeadTurn,
      depthConsistency,
      padAvailable && textureClean,
      padAvailable && reflectionClean,
      cnnLive,
    ].filter(Boolean).length;

    if (spoofReasons.length) {
      return {
        live: false, spoof: true, verdict: 'SPOOF SUSPECTED', label: VERDICT_LABEL.SPOOF,
        reasons: [...new Set(spoofReasons)], signals: signalFlags, positiveSignals: passingPositiveSignals,
        riskScore: Math.max(meanRisk, 0.78), depthSource: this.hardwareDepth.source, timedOut: false,
      };
    }

    const waited = this.firstAt === null ? 0 : now - this.firstAt;
    const timedOut = waited > timeoutMs;

    if (!livenessEnabled) {
      pendingReasons.push('liveness checks disabled by policy');
    } else if (effectivePolicy === 'strict') {
      if (!challengeVerified) pendingReasons.push('awaiting live action challenge');
      if (!cnnLive) pendingReasons.push('anti-spoof model confirmation required');
      if (padAvailable && (!textureClean || !reflectionClean)) pendingReasons.push('surface texture/reflection check pending');
      if (!hasNaturalMotion && !hasHeadTurn) pendingReasons.push('natural facial motion required');
    } else if (effectivePolicy === 'passive_or_challenge') {
      const passiveOk = cnnLive && padAvailable && textureClean && reflectionClean && temporalClean && (hasNaturalMotion || hasHeadTurn || hasBlink);
      if (!challengeVerified && !passiveOk) pendingReasons.push('awaiting multi-signal liveness');
    } else {
      // Default hardened 'challenge' policy: challenge + at least 2 independent signals + clean PAD/temporal checks!
      if (!challengeVerified) pendingReasons.push('awaiting live action challenge');
      if (passingPositiveSignals < 3) pendingReasons.push('multiple liveness signals required');
      if (padAvailable && (!textureClean || !reflectionClean)) pendingReasons.push('surface anomaly requires verification');
      if (!temporalClean) pendingReasons.push('temporal consistency check failed');
    }

    const live = livenessEnabled && pendingReasons.length === 0 && passingPositiveSignals >= 2;
    if (timedOut && !live && !pendingReasons.includes('verification timed out')) {
      pendingReasons.push('verification timed out');
    }

    return {
      live,
      spoof: false,
      verdict: live ? 'LIVE CANDIDATE' : 'UNVERIFIED',
      label: live ? VERDICT_LABEL.VERIFIED : VERDICT_LABEL.VERIFY,
      reasons: live ? [] : pendingReasons,
      signals: signalFlags,
      positiveSignals: passingPositiveSignals,
      riskScore: Number(meanRisk.toFixed(3)),
      depthSource: this.hardwareDepth.source,
      timedOut,
    };
  }
}

export function applySecurityPolicy(pipe, s) {
  if (!pipe || !s || typeof s !== 'object') return;
  const b = pipe.baseCfg;
  const num = (v, lo, hi, fb) => (Number.isFinite(Number(v)) ? clamp(Number(v), lo, hi) : fb);
  const match = num(s.recognition_threshold, 0.25, 0.85, b.matching.match);
  const unknown = Math.min(match - 0.03, num(s.unknown_threshold, 0.1, 0.65, b.matching.unknown));
  const margin = num(s.match_margin, 0.02, 0.3, b.matching.margin);
  const lSens = num(s.liveness_sensitivity, 0.2, 1, b.liveness.sensitivity || 0.65);
  const aSens = num(s.antispoof_sensitivity, 0.2, 1, b.liveness.antispoofSensitivity || 0.65);
  const timeoutMs = num(s.verification_timeout_ms, 5000, 60000, b.liveness.verificationTimeoutMs || 20000);
  const policy = s.liveness_policy === 'strict' ? 'strict' : 'challenge';
  pipe.recognitionEnabled = s.recognition_enabled !== false;
  pipe.livenessEnabled = s.liveness_enabled !== false;
  pipe.antispoofEnabled = s.antispoof_enabled !== false;
  pipe.cfg = {
    ...pipe.cfg,
    matching: { ...b.matching, match, unknown, margin },
    antispoof: { ...b.antispoof, liveThreshold: Math.min(0.92, 0.58 + aSens * 0.3), spoofThreshold: Math.max(0.25, 0.68 - aSens * 0.3) },
    liveness: { ...b.liveness, policy, sensitivity: lSens, antispoofSensitivity: aSens, verificationTimeoutMs: timeoutMs },
    temporal: { ...b.temporal, timeoutMs },
  };
  pipe.baseCfg = pipe.cfg;
  for (const t of pipe.tracker.tracks) {
    if (t && t.data && t.data.spoof) t.data.spoof.cfg = pipe.cfg.antispoof;
  }
}
