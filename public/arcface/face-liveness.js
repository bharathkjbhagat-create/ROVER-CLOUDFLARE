// Liveness / presentation-attack evidence on the main thread.
//  * AntiSpoofAggregator : smooths per-frame CNN live-probabilities into LIVE CANDIDATE / SPOOF SUSPECTED / UNVERIFIED.
//  * fuseLiveness        : combines the live challenge, the CNN and picture-context cues under an explicit policy.
//  * mediapipeTo68 + createMediaPipeLandmarker : OPTIONAL MediaPipe Face Landmarker as a landmark source for the
//    blink / mouth / head-turn cues. It is a landmark source only: it never establishes identity or authenticity.
// None of this guarantees protection against every replay or mask attack.

export const LIVENESS = { LIVE_CANDIDATE: 'LIVE CANDIDATE', SPOOF_SUSPECTED: 'SPOOF SUSPECTED', UNVERIFIED: 'UNVERIFIED' };

export class AntiSpoofAggregator {
  constructor(cfg) { this.cfg = cfg; this.obs = []; }
  reset() { this.obs = []; }
  push(liveProb, now) {
    if (typeof liveProb !== 'number' || !Number.isFinite(liveProb)) return;
    this.obs.push({ t: now, p: liveProb });
    if (this.obs.length > 16) this.obs.shift();
  }
  verdict(now) {
    const c = this.cfg, recent = this.obs.filter((o) => now - o.t <= c.windowMs);
    if (recent.length < c.minObservations) return { verdict: LIVENESS.UNVERIFIED, mean: null, count: recent.length };
    const mean = recent.reduce((s, o) => s + o.p, 0) / recent.length;
    const lowShare = recent.filter((o) => o.p <= c.spoofThreshold).length / recent.length;
    if (mean <= c.spoofThreshold || lowShare >= 0.6) return { verdict: LIVENESS.SPOOF_SUSPECTED, mean, count: recent.length };
    // every recent frame must be reasonably live, not just the average, so one strong frame cannot mask attack frames
    if (mean >= c.liveThreshold && recent.every((o) => o.p > c.spoofThreshold)) return { verdict: LIVENESS.LIVE_CANDIDATE, mean, count: recent.length };
    return { verdict: LIVENESS.UNVERIFIED, mean, count: recent.length };
  }
}

// challengeVerified: random live-action challenge passed.  antispoof: AntiSpoofAggregator verdict object or null
// (model not loaded).  pictureCue: reason string when the face sits inside a screen/photo, else null.
// A spoof indication from ANY source blocks "live" regardless of a passed challenge.
export function fuseLiveness({ challengeVerified, antispoof, pictureCue, policy }) {
  const reasons = [];
  if (pictureCue) reasons.push('picture cue: ' + pictureCue);
  if (antispoof && antispoof.verdict === LIVENESS.SPOOF_SUSPECTED) reasons.push('anti-spoof model');
  if (reasons.length) return { live: false, spoof: true, verdict: LIVENESS.SPOOF_SUSPECTED, reasons };
  const passive = !!antispoof && antispoof.verdict === LIVENESS.LIVE_CANDIDATE;
  const live = !!challengeVerified || (policy === 'passive_or_challenge' && passive);
  return { live, spoof: false, verdict: live ? LIVENESS.LIVE_CANDIDATE : LIVENESS.UNVERIFIED, reasons: live ? [] : [challengeVerified === false && passive ? 'live action still required' : 'awaiting live action'] };
}

/* ---------------- MediaPipe Face Landmarker adapter ---------------- */
// dlib-68 index -> MediaPipe 478-mesh index, for exactly the points the existing liveness/clarity code reads.
export const MP_TO_68 = {
  36: 33, 37: 160, 38: 158, 39: 133, 40: 153, 41: 144,       // subject's right eye (corner, upper x2, corner, lower x2)
  42: 362, 43: 385, 44: 387, 45: 263, 46: 373, 47: 380,      // subject's left eye
  48: 61, 54: 291, 51: 0, 57: 17,                              // mouth corners, outer upper / lower lip centre
  30: 1, 33: 2, 19: 105, 24: 334, 4: 172, 12: 397, 8: 152,    // nose tip, nose base, brows, jaw
};

// points: 478 landmarks as {x,y} or [x,y] already in pixels. Returns a 68-slot array (unmapped slots = nose tip).
export function mediapipeTo68(points) {
  if (!Array.isArray(points) || points.length < 468) return null;
  const get = (i) => { const p = points[i]; return Array.isArray(p) ? [p[0], p[1]] : [p.x, p.y]; };
  const nose = get(1);
  const out = Array.from({ length: 68 }, () => nose.slice());
  for (const [k, v] of Object.entries(MP_TO_68)) out[Number(k)] = get(v);
  // mouth ring points 49-50, 52-53, 55-56, 58-59 are read by mask analysis only: interpolate along the lip line
  const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  out[49] = lerp(out[48], out[51], 0.5); out[50] = lerp(out[48], out[51], 0.75);
  out[52] = lerp(out[51], out[54], 0.25); out[53] = lerp(out[51], out[54], 0.5);
  out[55] = lerp(out[54], out[57], 0.5); out[56] = lerp(out[54], out[57], 0.75);
  out[58] = lerp(out[57], out[48], 0.25); out[59] = lerp(out[57], out[48], 0.5);
  return out;
}

const bboxOf = (pts) => {
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const [x, y] of pts) { if (x < x1) x1 = x; if (y < y1) y1 = y; if (x > x2) x2 = x; if (y > y2) y2 = y; }
  return [x1, y1, x2, y2];
};
const overlap = (a, b) => {
  const iw = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])), ih = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const u = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - iw * ih;
  return u > 0 ? (iw * ih) / u : 0;
};

async function defaultLoader(cfg) {
  const vision = await import(cfg.module);
  const fileset = await vision.FilesetResolver.forVisionTasks(cfg.wasmBase);
  const response = await fetch(cfg.modelUrl, { cache: 'force-cache' });
  if (!response.ok) throw new Error('liveness_model_missing');
  const bytes = await response.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  if (hash !== cfg.modelSha256) throw new Error('liveness_model_integrity_failed');
  const modelAssetBuffer = new Uint8Array(bytes);
  const options = { baseOptions: { modelAssetBuffer, delegate: 'GPU' }, runningMode: 'VIDEO', numFaces: cfg.numFaces };
  try { return await vision.FaceLandmarker.createFromOptions(fileset, options); }
  catch (_) { return vision.FaceLandmarker.createFromOptions(fileset, { ...options, baseOptions: { modelAssetBuffer, delegate: 'CPU' } }); }
}

// Returns {landmarksFor(source, trackBoxXYXY, now) -> 68-slot pixel array | null, close()} or null when it cannot load.
// `loader` is injectable so the adapter is testable without the MediaPipe bundle.
export async function createMediaPipeLandmarker(cfg, loader = defaultLoader) {
  let lm;
  try { lm = await loader(cfg); } catch (_) { return null; }
  let lastTs = 0, cache = { now: -1, faces: [] };
  return {
    landmarksFor(source, trackBox, now) {
      const W = source.videoWidth || source.naturalWidth || source.width, H = source.videoHeight || source.naturalHeight || source.height;
      if (!W || !H) return null;
      if (cache.now !== now) {
        let res;
        try {
          // Remote rover feeds can be represented by either VIDEO (WebRTC) or IMG
          // (MJPEG). FaceLandmarker requires detectForVideo for video elements,
          // but detect(image) for still/image elements. Treating IMG as video
          // silently disabled blink/head-turn verification on MJPEG cameras.
          if (String(source.tagName || "").toUpperCase() === "VIDEO") {
            const ts = Math.max(lastTs + 1, Math.round(now));
            lastTs = ts; // MediaPipe video timestamps must be strictly increasing.
            res = lm.detectForVideo(source, ts);
          } else {
            res = lm.detect(source);
          }
        } catch (_) { return null; }
        cache = { now, faces: ((res && res.faceLandmarks) || []).map((f) => f.map((p) => [p.x * W, p.y * H])) };
      }
      let best = null, bestIou = 0.3;
      for (const f of cache.faces) { const v = overlap(bboxOf(f), trackBox); if (v > bestIou) { best = f; bestIou = v; } }
      return best ? mediapipeTo68(best) : null;
    },
    close() { try { lm.close(); } catch (_) {} },
  };
}
