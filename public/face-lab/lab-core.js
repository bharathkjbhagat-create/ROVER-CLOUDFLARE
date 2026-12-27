// Pure face-recognition sandbox logic (no DOM, no models) for DEFENX Face Lab.
// Fixes calibrated from real Chromium YuNet + SFace + MediaPipe benchmarks:
//  1. Inner-lip MAR (MediaPipe 13/14 vs 61/291) instead of outer-lip 0/17.
//  2. Beard / warm-lighting tolerant mask classifier.
//  3. Configurable liveness modes: 'instant' | 'one_step' | 'three_step' with 5-minute hold.
//  4. Generous tracker & temporal timing so CPU/WASM frames never starve or drop.

export const LAB_DEFAULTS = {
  matchThreshold: 0.40,
  unknownThreshold: 0.25,
  margin: 0.07,
  livenessMode: "three_step", // hardened default: 'one_step' | 'three_step' (never bypass by default)
  livenessHoldMs: 300_000,
  trackMaxAgeMs: 4500,
  trackMinIou: 0.2,
  temporalMinObs: 2,
  temporalUnknownObs: 3,
  temporalMinSpacingMs: 120,
  temporalWindowMs: 10_000,
  maxAnalysisAgeMs: 6000,
  overlayHoldMs: 2800,
  detMaxSide: 320,
  frameMaxSide: 640,
  quality: {
    minFaceWidth: 40,
    minDetScore: 0.5,
    maxYaw: 0.55,
    maxPitch: 0.42,
    maxRollDeg: 38,
    minSharpness: 8,
    lumaMin: 20,
    lumaMax: 245,
    minContrast: 7,
    maxAlignResidual: 0.15,
    maxOutsideFraction: 0.25,
  },
};

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

export function l2Normalize(vec) {
  const out = Float32Array.from(vec);
  let sum = 0;
  for (let i = 0; i < out.length; i++) sum += out[i] * out[i];
  const n = Math.sqrt(sum) || 1;
  for (let i = 0; i < out.length; i++) out[i] /= n;
  return out;
}

export function quantize128(vec) {
  return Array.from(vec, (v) => clamp(Math.round(v * 127), -127, 127));
}

export function dequantize128(ints) {
  return l2Normalize(Float32Array.from(ints, (v) => v / 127));
}

export function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length || !a.length) return NaN;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const d = Math.sqrt(na) * Math.sqrt(nb);
  return d > 0 ? dot / d : NaN;
}

export function matchProfile(embedding, gallery, opts = {}) {
  const matchT = opts.matchThreshold ?? LAB_DEFAULTS.matchThreshold;
  const unknownT = opts.unknownThreshold ?? LAB_DEFAULTS.unknownThreshold;
  const marginT = opts.margin ?? LAB_DEFAULTS.margin;

  if (!embedding || !gallery || !gallery.length) {
    return {
      state: "NO_GALLERY",
      name: null,
      id: null,
      similarity: 0,
      secondSimilarity: null,
      margin: 1,
      confidence: 0,
    };
  }

  const scored = [];
  for (const person of gallery) {
    let bestSim = -Infinity;
    for (const tpl of person.vectors || []) {
      const s = cosineSimilarity(embedding, tpl);
      if (Number.isFinite(s) && s > bestSim) bestSim = s;
    }
    if (Number.isFinite(bestSim)) scored.push({ person, sim: bestSim });
  }
  if (!scored.length) {
    return {
      state: "NO_GALLERY",
      name: null,
      id: null,
      similarity: 0,
      secondSimilarity: null,
      margin: 1,
      confidence: 0,
    };
  }

  scored.sort((a, b) => b.sim - a.sim);
  const top = scored[0];
  const second = scored.find((r) => r.person.id !== top.person.id) || null;
  const margin = second ? top.sim - second.sim : 1;

  if (top.sim >= matchT && margin >= marginT) {
    return {
      state: "RECOGNIZED",
      name: top.person.name,
      id: top.person.id,
      similarity: top.sim,
      secondSimilarity: second ? second.sim : null,
      margin,
      confidence: clamp((top.sim - unknownT) / (0.8 - unknownT), 0, 1),
    };
  }
  if (top.sim < unknownT) {
    return {
      state: "UNKNOWN",
      name: null,
      id: null,
      similarity: top.sim,
      secondSimilarity: second ? second.sim : null,
      margin,
      confidence: clamp(0.5 + (unknownT - top.sim) * 2, 0.5, 0.99),
    };
  }
  return {
    state: "UNCERTAIN",
    name: null,
    id: null,
    possible: top.person.name,
    similarity: top.sim,
    secondSimilarity: second ? second.sim : null,
    margin,
    confidence: 0.45,
  };
}

// MediaPipe 468/478-point landmark metrics (pixels as [x, y])
function earFrom6(pts, idx) {
  const [a, b, c, d, e, f] = idx.map((i) => pts[i]);
  if (!a || !b || !c || !d || !e || !f) return 0;
  const h = dist(a, d);
  return h > 0 ? (dist(b, f) + dist(c, e)) / (2 * h) : 0;
}

export function eyeAspectMp(pts478) {
  if (!Array.isArray(pts478) || pts478.length < 468) return 0;
  const rightEye = earFrom6(pts478, [33, 160, 158, 133, 153, 144]);
  const leftEye = earFrom6(pts478, [362, 385, 387, 263, 373, 380]);
  return (rightEye + leftEye) / 2;
}

// Inner lip vertical opening (13 upper inner, 14 lower inner) divided by mouth width (61..291).
// Closed mouth ~ 0.01-0.08; open mouth cleanly >= 0.22.
export function mouthAspectInner(pts478) {
  if (!Array.isArray(pts478) || pts478.length < 468) return 0;
  const w = dist(pts478[61], pts478[291]);
  if (w <= 1) return 0;
  return dist(pts478[13], pts478[14]) / w;
}

export function yawProxyMp(pts478) {
  if (!Array.isArray(pts478) || pts478.length < 468) return 0;
  const midX = (pts478[33][0] + pts478[133][0] + pts478[362][0] + pts478[263][0]) / 4;
  const span = Math.max(1, Math.abs((pts478[362][0] + pts478[263][0] - pts478[33][0] - pts478[133][0]) / 2));
  return (pts478[1][0] - midX) / span;
}

export class LabLiveness {
  constructor(mode = "one_step", random = Math.random) {
    this.mode = mode;
    this.random = random;
    this.reset(mode);
  }

  reset(mode = this.mode) {
    this.mode = mode;
    this.earHistory = [];
    this.eyeClosed = false;
    this.mouthOpened = false;
    this.turnSide = null;
    this.verifiedAt = 0;
    this.motionDelta = 0;
    this.lastNose = null;

    if (mode === "instant") {
      this.challenge = [];
    } else if (mode === "one_step") {
      this.challenge = ["blink_or_mouth"];
    } else {
      const cues = ["blink", "mouth", "turn_left", "turn_right"];
      for (let i = cues.length - 1; i > 0; i--) {
        const j = Math.floor(this.random() * (i + 1));
        [cues[i], cues[j]] = [cues[j], cues[i]];
      }
      this.challenge = cues.slice(0, 3);
    }
    this.stepIndex = 0;
  }

  _completeStep(now) {
    this.stepIndex++;
    if (this.stepIndex >= this.challenge.length) {
      this.verifiedAt = now;
    }
  }

  update(pts478, now, { mirrored = false } = {}) {
    const ear = eyeAspectMp(pts478);
    const mar = mouthAspectInner(pts478);
    const rawYaw = yawProxyMp(pts478);
    const yaw = mirrored ? -rawYaw : rawYaw;

    // Passive micro-motion tracking for instant mode
    const nose = pts478[1];
    if (nose && this.lastNose) {
      this.motionDelta = Math.hypot(nose[0] - this.lastNose[0], nose[1] - this.lastNose[1]);
    }
    this.lastNose = nose ? [nose[0], nose[1]] : null;

    this.earHistory.push(ear);
    if (this.earHistory.length > 45) this.earHistory.shift();
    const sorted = [...this.earHistory].sort((a, b) => a - b);
    const baselineEar = sorted[Math.floor(sorted.length * 0.75)] || ear;

    let blinked = false;
    if (this.earHistory.length >= 3 && baselineEar >= 0.16) {
      const closed = ear < baselineEar * 0.78;
      if (this.eyeClosed && !closed) blinked = true;
      this.eyeClosed = closed;
    }

    let mouthDone = false;
    const isOpen = mar > 0.22;
    const isClosed = mar < 0.14;
    if (isOpen) this.mouthOpened = true;
    else if (this.mouthOpened && isClosed) {
      mouthDone = true;
      this.mouthOpened = false;
    }

    let turned = null;
    const side = yaw < -0.16 ? "left" : yaw > 0.16 ? "right" : null;
    if (side) this.turnSide = side;
    else if (this.turnSide) {
      turned = "turn_" + this.turnSide;
      this.turnSide = null;
    }

    if (this.mode === "instant") {
      if (!this.verifiedAt) this.verifiedAt = now;
      return { ear, mar, yaw, baselineEar, blinked, mouthDone, turned };
    }

    const expected = this.challenge[this.stepIndex];
    if (expected === "blink_or_mouth" && (blinked || mouthDone)) {
      this._completeStep(now);
    } else if (expected === "blink" && blinked) {
      this._completeStep(now);
    } else if (expected === "mouth" && mouthDone) {
      this._completeStep(now);
    } else if ((expected === "turn_left" || expected === "turn_right") && turned === expected) {
      this._completeStep(now);
    }

    return { ear, mar, yaw, baselineEar, blinked, mouthDone, turned };
  }

  isVerified(now, holdMs = LAB_DEFAULTS.livenessHoldMs) {
    if (this.mode === "instant") return true;
    if (this.stepIndex >= this.challenge.length && this.verifiedAt > 0) {
      if (now - this.verifiedAt > holdMs) {
        this.reset(this.mode);
        return false;
      }
      return true;
    }
    return false;
  }

  promptText() {
    if (this.mode === "instant" || this.stepIndex >= this.challenge.length) return null;
    const labels = {
      blink_or_mouth: "Blink once or open mouth",
      blink: "Blink once",
      mouth: "Open and close mouth",
      turn_left: "Turn head left",
      turn_right: "Turn head right",
    };
    const key = this.challenge[this.stepIndex];
    const prefix = this.challenge.length > 1 ? `Step ${this.stepIndex + 1}/${this.challenge.length}: ` : "";
    return prefix + (labels[key] || "Follow prompt");
  }
}

// Calibrated mask analysis from MediaPipe 478 landmarks (beard & warm-light tolerant).
function rgb2lab(r, g, b) {
  const f = (v) => {
    v /= 255;
    return v > 0.04045 ? Math.pow((v + 0.055) / 1.055, 2.4) : v / 12.92;
  };
  const R = f(r), G = f(g), B = f(b);
  const X = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047;
  const Y = R * 0.2126 + G * 0.7152 + B * 0.0722;
  const Z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
  const h = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  return [116 * h(Y) - 16, 500 * (h(X) - h(Y)), 200 * (h(Y) - h(Z))];
}

function patchLab(img, cx, cy, half) {
  const { data, width: W, height: H } = img;
  const x0 = clamp(Math.round(cx - half), 0, W - 1);
  const x1 = clamp(Math.round(cx + half), x0 + 1, W);
  const y0 = clamp(Math.round(cy - half), 0, H - 1);
  const y1 = clamp(Math.round(cy + half), y0 + 1, H);
  let r = 0, g = 0, b = 0, n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * W + x) * 4;
      r += data[i];
      g += data[i + 1];
      b += data[i + 2];
      n++;
    }
  }
  return n ? rgb2lab(r / n, g / n, b / n) : [0, 0, 0];
}

const deltaE = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

export function labMaskAnalysis(img, pts478) {
  if (!img || !Array.isArray(pts478) || pts478.length < 468) {
    return { state: "UNCLEAR", confidence: 0, features: { meanDE: 0, contrast: 0 } };
  }
  const eyeL = [(pts478[33][0] + pts478[133][0]) / 2, (pts478[33][1] + pts478[133][1]) / 2];
  const eyeR = [(pts478[362][0] + pts478[263][0]) / 2, (pts478[362][1] + pts478[263][1]) / 2];
  const iod = dist(eyeL, eyeR);
  if (!(iod > 8)) return { state: "UNCLEAR", confidence: 0, features: { meanDE: 0, contrast: 0 } };

  const half = Math.max(2, iod * 0.09);
  const brow = [(pts478[105][0] + pts478[334][0]) / 2, (pts478[105][1] + pts478[334][1]) / 2];
  const upper = [
    patchLab(img, brow[0], brow[1] - iod * 0.25, half),
    patchLab(img, pts478[153][0], pts478[153][1] + iod * 0.28, half),
    patchLab(img, pts478[380][0], pts478[380][1] + iod * 0.28, half),
  ];
  const skin = [0, 1, 2].map((i) => (upper[0][i] + upper[1][i] + upper[2][i]) / 3);

  // Sample cheeks + nose-lip bridge (avoids jaw beard shadow overpowering skin match)
  const lowerPts = [
    [(pts478[2][0] + pts478[0][0]) / 2, (pts478[2][1] + pts478[0][1]) / 2],
    [(pts478[172][0] + pts478[61][0]) / 2, (pts478[172][1] + pts478[61][1]) / 2],
    [(pts478[397][0] + pts478[291][0]) / 2, (pts478[397][1] + pts478[291][1]) / 2],
    [(pts478[17][0] + pts478[152][0]) / 2, (pts478[17][1] + pts478[152][1]) / 2],
  ];
  const lower = lowerPts.map((p) => patchLab(img, p[0], p[1], half));
  const meanDE = lower.reduce((s, l) => s + deltaE(skin, l), 0) / lower.length;

  const mouthRing = [61, 185, 40, 39, 37, 0, 267, 269, 270, 409, 291, 375, 321, 405, 314, 17, 84, 181, 91, 146]
    .map((idx) => pts478[idx]);
  const xs = mouthRing.map((p) => p[0]);
  const ys = mouthRing.map((p) => p[1]);
  const mx0 = Math.min(...xs), mx1 = Math.max(...xs), my0 = Math.min(...ys), my1 = Math.max(...ys);

  const aVals = [];
  for (let gy = 0; gy < 5; gy++) {
    for (let gx = 0; gx < 9; gx++) {
      aVals.push(
        patchLab(
          img,
          mx0 + ((mx1 - mx0) * (gx + 0.5)) / 9,
          my0 + ((my1 - my0) * (gy + 0.5)) / 5,
          Math.max(1, iod * 0.03)
        )[1]
      );
    }
  }
  aVals.sort((a, b) => a - b);
  const contrast = aVals[Math.floor(aVals.length * 0.9)] - aVals[Math.floor(aVals.length * 0.1)];
  const features = { meanDE: +meanDE.toFixed(2), contrast: +contrast.toFixed(2) };

  // Strong lip a*-channel contrast clearly indicates visible unmasked mouth even with facial hair
  if ((contrast >= 9.5 && meanDE <= 25) || (contrast >= 7 && meanDE <= 16.5)) {
    return {
      state: "NO_MASK",
      confidence: clamp(0.62 + (contrast - 7) / 24 + (25 - meanDE) / 80, 0.55, 0.96),
      features,
    };
  }
  if (contrast <= 4.5 && meanDE >= 13) {
    return {
      state: "MASK",
      confidence: clamp(0.6 + (meanDE - 13) / 40 + (4.5 - contrast) / 14, 0.55, 0.96),
      features,
    };
  }
  return { state: "UNCLEAR", confidence: 0.35, features };
}

// Fast IoU tracker + 2-observation temporal smoother
function boxIou(a, b) {
  const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[2], b[2]), y2 = Math.min(a[3], b[3]);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  const union = areaA + areaB - inter;
  return union > 0 ? inter / union : 0;
}

export class LabTrackManager {
  constructor(opts = {}) {
    this.opts = Object.assign({}, LAB_DEFAULTS, opts);
    this.tracks = [];
    this.nextId = 1;
  }

  setMode(mode) {
    this.opts.livenessMode = mode;
    for (const t of this.tracks) t.liveness.reset(mode);
  }

  reset() {
    this.tracks = [];
  }

  update(detections, now) {
    const used = new Set();
    const matched = [];
    for (const det of detections) {
      let best = null, bestIou = this.opts.trackMinIou;
      for (const tr of this.tracks) {
        if (used.has(tr)) continue;
        const v = boxIou(tr.box, det.box);
        if (v > bestIou) {
          best = tr;
          bestIou = v;
        }
      }
      if (!best) {
        best = {
          id: this.nextId++,
          box: det.box,
          firstSeen: now,
          lastSeen: now,
          hits: 0,
          obs: [],
          confirmed: null,
          lastMatch: null,
          liveness: new LabLiveness(this.opts.livenessMode),
          mask: { state: "UNCLEAR", confidence: 0, features: { meanDE: 0, contrast: 0 } },
          maskHist: [],
          metrics: null,
          quality: { clear: false, reasons: [] },
          livenessDiag: null,
        };
        this.tracks.push(best);
      }
      used.add(best);
      best.box = det.box;
      best.score = det.score;
      best.kps = det.kps;
      best.metrics = det.metrics || best.metrics;
      best.quality = det.quality || best.quality;
      best.lastSeen = now;
      best.hits++;
      matched.push({ track: best, det });
    }
    this.tracks = this.tracks.filter((t) => now - t.lastSeen <= this.opts.trackMaxAgeMs);
    return matched;
  }

  recordMatch(track, verdict, now, embedding = null) {
    // Detect person swap under the same track box using embedding centroid drift
    if (embedding) {
      if (track.centroid) {
        const selfSim = cosineSimilarity(embedding, track.centroid);
        if (Number.isFinite(selfSim) && selfSim < 0.25) {
          track.obs = [];
          track.confirmed = null;
          track.liveness.reset(this.opts.livenessMode);
          track.centroid = Float32Array.from(embedding);
        } else {
          for (let i = 0; i < track.centroid.length; i++) {
            track.centroid[i] = 0.8 * track.centroid[i] + 0.2 * embedding[i];
          }
          track.centroid = l2Normalize(track.centroid);
        }
      } else {
        track.centroid = Float32Array.from(embedding);
      }
    }

    track.lastMatch = verdict;
    if (!verdict || verdict.state === "NO_GALLERY") return;
    const last = track.obs[track.obs.length - 1];
    if (!last || now - last.t >= this.opts.temporalMinSpacingMs) {
      track.obs.push({ t: now, ...verdict });
    }
    track.obs = track.obs.filter((o) => now - o.t <= this.opts.temporalWindowMs);

    // If confirmed identity is contradicted twice in a row, clear confirmation
    if (track.confirmed) {
      const tail = track.obs.slice(-2);
      const contradicted =
        tail.length === 2 &&
        tail.every((o) =>
          track.confirmed.state === "RECOGNIZED"
            ? o.state === "UNKNOWN" || (o.state === "RECOGNIZED" && o.id !== track.confirmed.id)
            : o.state === "RECOGNIZED"
        );
      if (contradicted) {
        track.confirmed = null;
        track.obs = tail;
      }
    }

    // Evaluate temporal confirmation
    const counts = new Map();
    let unknownN = 0;
    for (const o of track.obs) {
      if (o.state === "RECOGNIZED") {
        const cur = counts.get(o.id) || { n: 0, simSum: 0, confSum: 0, name: o.name, id: o.id };
        cur.n++;
        cur.simSum += o.similarity;
        cur.confSum += o.confidence;
        counts.set(o.id, cur);
      } else if (o.state === "UNKNOWN") {
        unknownN++;
      }
    }
    let top = null;
    for (const v of counts.values()) if (!top || v.n > top.n) top = v;
    if (top && top.n >= this.opts.temporalMinObs) {
      track.confirmed = {
        state: "RECOGNIZED",
        id: top.id,
        name: top.name,
        similarity: top.simSum / top.n,
        confidence: top.confSum / top.n,
        votes: top.n,
      };
    } else if (unknownN >= this.opts.temporalUnknownObs && counts.size === 0) {
      track.confirmed = {
        state: "UNKNOWN",
        id: null,
        name: null,
        similarity: verdict.similarity,
        confidence: verdict.confidence,
        votes: unknownN,
      };
    }
  }

  recordMask(track, m) {
    track.maskHist = track.maskHist.concat(m.state).slice(-3);
    const winner = ["NO_MASK", "MASK"].find((s) => track.maskHist.filter((x) => x === s).length >= 2);
    track.mask = winner ? { ...m, state: winner } : m;
  }
}

// Pure cooldown gate for Unknown Person popup + audible alarm triggers.
export class LabUnknownAlertGate {
  constructor({ cooldownMs = 5000 } = {}) {
    this.cooldownMs = cooldownMs;
    this.lastTriggeredAt = -Infinity;
    this.alertedTrackIds = new Set();
  }

  reset() {
    this.lastTriggeredAt = -Infinity;
    this.alertedTrackIds.clear();
  }

  evaluate(faces, { enrolledCount = 0, now = 0, isProbe = false } = {}) {
    if (!(enrolledCount > 0) || !Array.isArray(faces) || !faces.length) return null;
    const unknown = faces.find((f) => f && f.confirmedUnknown === true);
    if (!unknown) return null;

    if (isProbe) {
      this.lastTriggeredAt = now;
      return unknown;
    }

    const isNewTrack = unknown.id != null && !this.alertedTrackIds.has(unknown.id);
    const cooledDown = now - this.lastTriggeredAt >= this.cooldownMs;
    if (isNewTrack || cooledDown) {
      if (unknown.id != null) this.alertedTrackIds.add(unknown.id);
      this.lastTriggeredAt = now;
      return unknown;
    }
    return null;
  }
}

