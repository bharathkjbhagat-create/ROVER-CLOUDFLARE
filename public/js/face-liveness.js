/* DEFENX Presentation Attack Detection (PAD) & Liveness Fusion Engine.
 * Combines CNN anti-spoof scores (MiniFASNet / ONNX), passive visual/texture cues
 * (screen context, frame border, flat graphic, glare/reflection, moire high-frequency cue),
 * and MediaPipe/landmark-based movement cues (blink, mouth, head pose).
 * Outputs strictly: LIVE_CANDIDATE, SPOOF_SUSPECTED, or UNVERIFIED.
 * LIMITATION: Software-only RGB checks cannot guarantee defense against every replay or 3D mask.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DEFENX_FACE_LIVENESS = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const PAD = {
    LIVE_CANDIDATE: "LIVE_CANDIDATE",
    SPOOF_SUSPECTED: "SPOOF_SUSPECTED",
    UNVERIFIED: "UNVERIFIED",
  };

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

  function softmax(logits) {
    const arr = Array.from(logits || []);
    if (!arr.length) return [];
    const max = Math.max(...arr);
    const exps = arr.map(v => Math.exp(v - max));
    const sum = exps.reduce((a, b) => a + b, 0) || 1;
    return exps.map(e => e / sum);
  }

  /**
   * Interpret CNN Anti-Spoof output logits/probabilities into PAD state.
   */
  function interpretAntiSpoofCNN(rawOutput, options) {
    const opts = options || {};
    const liveIdx = opts.liveClassIndex !== undefined ? opts.liveClassIndex : 1;
    const liveThreshold = opts.liveThreshold !== undefined ? opts.liveThreshold : 0.72;
    const spoofThreshold = opts.spoofThreshold !== undefined ? opts.spoofThreshold : 0.55;

    if (!rawOutput || rawOutput.length < 2) {
      return { state: PAD.UNVERIFIED, liveScore: 0, spoofScore: 0, reason: "invalid_antispoof_output" };
    }
    const vals = Array.from(rawOutput);
    const sum = vals.reduce((a, b) => a + b, 0);
    const isProb = vals.every(v => v >= 0 && v <= 1) && Math.abs(sum - 1) < 0.05;
    const probs = isProb ? vals : softmax(vals);

    const liveScore = clamp(probs[liveIdx] || 0, 0, 1);
    const spoofScore = clamp(1 - liveScore, 0, 1);

    if (spoofScore >= spoofThreshold) {
      return { state: PAD.SPOOF_SUSPECTED, liveScore, spoofScore, reason: "cnn_antispoof_flagged" };
    }
    if (liveScore >= liveThreshold) {
      return { state: PAD.LIVE_CANDIDATE, liveScore, spoofScore, reason: null };
    }
    return { state: PAD.UNVERIFIED, liveScore, spoofScore, reason: "cnn_antispoof_uncertain" };
  }

  /**
   * Passive RGB texture/reflection/screen-glare cues on face ROI.
   * Detects blown-out screen specular glare strips, unusually low chrominance variance
   * (monochrome/faded print), and periodic high-frequency banding (screen moire cue).
   */
  function analyzePassiveSpoofCues(image, bbox) {
    if (!image || !image.data || !image.width || !image.height || !bbox) {
      return { suspicious: false, cues: [], metrics: {} };
    }
    const { data, width: W, height: H } = image;
    const x0 = clamp(Math.floor(bbox[0]), 0, W - 1);
    const y0 = clamp(Math.floor(bbox[1]), 0, H - 1);
    const x1 = clamp(Math.ceil(bbox[0] + bbox[2]), x0 + 2, W);
    const y1 = clamp(Math.ceil(bbox[1] + bbox[3]), y0 + 2, H);
    const step = Math.max(1, Math.floor(Math.min(x1 - x0, y1 - y0) / 40));

    let total = 0, glarePixels = 0, satSum = 0, satSq = 0;
    let altTransitions = 0, transitionsTotal = 0;

    for (let y = y0; y < y1; y += step) {
      let prevSign = 0, prevLuma = -1;
      for (let x = x0; x < x1; x += step) {
        const i = (y * W + x) * 4;
        const r = data[i], g = data[i + 1], b = data[i + 2];
        const maxC = Math.max(r, g, b), minC = Math.min(r, g, b);
        const l = 0.299 * r + 0.587 * g + 0.114 * b;
        const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
        satSum += sat; satSq += sat * sat;
        if (r > 248 && g > 248 && b > 248) glarePixels++;
        if (prevLuma >= 0) {
          const diff = l - prevLuma;
          if (Math.abs(diff) >= 12) {
            const sign = diff > 0 ? 1 : -1;
            if (prevSign !== 0 && sign !== prevSign) altTransitions++;
            transitionsTotal++;
            prevSign = sign;
          }
        }
        prevLuma = l;
        total++;
      }
    }

    if (!total) return { suspicious: false, cues: [], metrics: {} };
    const glareRatio = glarePixels / total;
    const satMean = satSum / total;
    const satVar = Math.max(0, satSq / total - satMean * satMean);
    const moireRatio = transitionsTotal > 12 ? altTransitions / transitionsTotal : 0;

    const cues = [];
    if (glareRatio > 0.22) cues.push("screen_specular_glare");
    if (moireRatio > 0.72 && transitionsTotal > 24) cues.push("periodic_screen_moire");
    if (satMean < 0.035 && satVar < 0.001) cues.push("achromatic_print_surface");

    return {
      suspicious: cues.length >= 2 || glareRatio > 0.35 || (moireRatio > 0.80 && transitionsTotal > 30),
      cues,
      metrics: { glareRatio, satMean, satVar, moireRatio },
    };
  }

  /**
   * MediaPipe / 5-point & 68-point supporting head-pose and micro-motion cue tracker.
   * Explicitly NOT an identity model and cannot independently authenticate liveness alone
   * when anti-spoof flags SPOOF_SUSPECTED.
   */
  class LandmarkLivenessCues {
    constructor() {
      this.yawHistory = [];
      this.eyeHistory = [];
      this.mouthHistory = [];
      this.blinkCount = 0;
      this.headTurnObserved = false;
      this.mouthMoveObserved = false;
      this._eyeClosed = false;
      this._mouthOpen = false;
    }

    updateFrom5Pt(landmarks5, now) {
      if (!Array.isArray(landmarks5) || landmarks5.length !== 5) return;
      const [le, re, nose] = landmarks5;
      const iod = Math.hypot(re[0] - le[0], re[1] - le[1]);
      if (!(iod > 8)) return;
      const yaw = (nose[0] - (le[0] + re[0]) / 2) / iod;
      this.yawHistory.push({ yaw, now });
      if (this.yawHistory.length > 45) this.yawHistory.shift();
      if (this.yawHistory.length >= 5) {
        const vals = this.yawHistory.map(h => h.yaw);
        const span = Math.max(...vals) - Math.min(...vals);
        if (span >= 0.14) this.headTurnObserved = true;
      }
    }

    updateFromMetrics({ ear, mar, yaw, now }) {
      if (Number.isFinite(yaw)) {
        this.yawHistory.push({ yaw, now });
        if (this.yawHistory.length > 45) this.yawHistory.shift();
        const vals = this.yawHistory.map(h => h.yaw);
        if (vals.length >= 5 && (Math.max(...vals) - Math.min(...vals)) >= 0.14) {
          this.headTurnObserved = true;
        }
      }
      if (Number.isFinite(ear)) {
        this.eyeHistory.push(ear);
        if (this.eyeHistory.length > 60) this.eyeHistory.shift();
        if (this.eyeHistory.length >= 6) {
          const sorted = this.eyeHistory.slice().sort((a, b) => a - b);
          const baseline = sorted[Math.floor(sorted.length * 0.75)];
          if (baseline >= 0.17) {
            const closed = ear < baseline * 0.72;
            if (this._eyeClosed && !closed) this.blinkCount += 1;
            this._eyeClosed = closed;
          }
        }
      }
      if (Number.isFinite(mar)) {
        const open = mar > 0.35;
        if (this._mouthOpen && !open) this.mouthMoveObserved = true;
        this._mouthOpen = open;
      }
    }

    summary() {
      const cuesCount = (this.blinkCount > 0 ? 1 : 0) + (this.headTurnObserved ? 1 : 0) + (this.mouthMoveObserved ? 1 : 0);
      return {
        blinkCount: this.blinkCount,
        headTurnObserved: this.headTurnObserved,
        mouthMoveObserved: this.mouthMoveObserved,
        supportingLiveCue: cuesCount >= 1,
        multiCueLive: cuesCount >= 2,
      };
    }
  }

  /**
   * Fuse CNN Anti-Spoof, external picture/screen context, passive cues, and landmark challenge.
   * Conservative fail-safe policy:
   * - Any confirmed screen/photo context OR CNN spoof OR strong passive spoof -> SPOOF_SUSPECTED.
   * - Otherwise requires verified challenge/liveness OR CNN LIVE_CANDIDATE + supporting cue -> LIVE_CANDIDATE.
   * - Uncertain/borderline cases ALWAYS remain UNVERIFIED (never silently promoted to live).
   */
  function evaluatePresentationAttack({ cnnResult, screenSpoofReason, passiveCues, challengeVerified, landmarkSummary }) {
    const reasons = [];

    if (screenSpoofReason) {
      reasons.push(String(screenSpoofReason));
      return { state: PAD.SPOOF_SUSPECTED, live: false, spoof: true, reasons, confidence: 0.92 };
    }
    if (cnnResult && cnnResult.state === PAD.SPOOF_SUSPECTED) {
      reasons.push(cnnResult.reason || "cnn_antispoof_flagged");
      return { state: PAD.SPOOF_SUSPECTED, live: false, spoof: true, reasons, confidence: cnnResult.spoofScore || 0.8 };
    }
    if (passiveCues && passiveCues.suspicious) {
      reasons.push(...(passiveCues.cues || ["passive_spoof_cue"]));
      return { state: PAD.SPOOF_SUSPECTED, live: false, spoof: true, reasons, confidence: 0.75 };
    }

    // Active randomized challenge verified + CNN did not reject
    if (challengeVerified === true) {
      if (!cnnResult || cnnResult.state !== PAD.SPOOF_SUSPECTED) {
        return {
          state: PAD.LIVE_CANDIDATE,
          live: true,
          spoof: false,
          reasons: [],
          confidence: cnnResult ? Math.max(0.75, cnnResult.liveScore || 0.75) : 0.82,
        };
      }
    }

    // CNN anti-spoof strongly LIVE_CANDIDATE (high confidence >= 0.85 with clean passive/screen cues,
    // or moderate confidence >= 0.72 corroborated by landmark movement cues)
    if (
      cnnResult &&
      cnnResult.state === PAD.LIVE_CANDIDATE &&
      ((cnnResult.liveScore || 0) >= 0.85 || (landmarkSummary && landmarkSummary.supportingLiveCue))
    ) {
      return {
        state: PAD.LIVE_CANDIDATE,
        live: true,
        spoof: false,
        reasons: [],
        confidence: cnnResult.liveScore,
      };
    }

    if (cnnResult && cnnResult.state === PAD.UNVERIFIED) reasons.push(cnnResult.reason || "antispoof_uncertain");
    if (!challengeVerified) reasons.push("liveness_unconfirmed");
    return { state: PAD.UNVERIFIED, live: false, spoof: false, reasons, confidence: 0.35 };
  }

  return {
    PAD,
    softmax,
    interpretAntiSpoofCNN,
    analyzePassiveSpoofCues,
    LandmarkLivenessCues,
    evaluatePresentationAttack,
  };
});
