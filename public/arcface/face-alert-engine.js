// Decision engine for the face pipeline: turns quality + temporal + liveness evidence into one of
//   RECOGNIZED / UNKNOWN / UNVERIFIED / NOT_CLEAR / SPOOF / AI_UNAVAILABLE / CAMERA_ERROR
// and names the event + (existing) alert category it maps to. It does NOT keep a second alert gate: the caller
// passes the categories to the existing DEFENX_ALERTS.offer(), whose AlertGate de-duplicates per track.
export const FACE_STATE = {
  RECOGNIZED: 'RECOGNIZED', UNKNOWN: 'UNKNOWN', UNVERIFIED: 'UNVERIFIED', NOT_CLEAR: 'NOT_CLEAR',
  SPOOF: 'SPOOF', AI_UNAVAILABLE: 'AI_UNAVAILABLE', CAMERA_ERROR: 'CAMERA_ERROR',
};
export const FACE_EVENT = {
  KNOWN_PERSON: 'KNOWN_PERSON', UNKNOWN_PERSON: 'UNKNOWN_PERSON', SPOOF_SUSPECTED: 'SPOOF_SUSPECTED', FACE_UNCLEAR: 'FACE_UNCLEAR',
  MULTIPLE_FACES: 'MULTIPLE_FACES', RECOGNITION_UNCERTAIN: 'RECOGNITION_UNCERTAIN', CAMERA_FAILURE: 'CAMERA_FAILURE', MODEL_FAILURE: 'MODEL_FAILURE',
};
// Events that become operator alerts. Everything else is recorded as a status/event only (no alert fatigue).
export const EVENT_ALERT = {
  [FACE_EVENT.SPOOF_SUSPECTED]: 'spoof_suspected', [FACE_EVENT.MODEL_FAILURE]: 'model_failure', [FACE_EVENT.CAMERA_FAILURE]: 'camera_failure',
};

// health: 'ok' | 'model_failure' | 'camera_failure'
// quality: {clear, reasons}   temporal: {state: TEMPORAL.*, name, confidence, count, needed, possible}
// liveness: {live, spoof, verdict, reasons}   mask: {state: 'MASK'|'NO_MASK'|'UNCLEAR'}
export function decideFace({ health = 'ok', quality, temporal, liveness, mask, recognitionEnabled = true }) {
  const lbl = (s) => (s === FACE_STATE.RECOGNIZED ? 'REAL PERSON VERIFIED' : s === FACE_STATE.UNKNOWN ? 'UNKNOWN PERSON' : s === FACE_STATE.SPOOF ? 'SPOOF SUSPECTED' : 'VERIFICATION REQUIRED');
  const out = (state, event, extra = {}) => ({ state, label: lbl(state), event, name: null, confidence: 0, reasons: [], alerts: [], possible: null, ...extra });
  // Case E: a failed model or camera must never be reported as an unknown person.
  if (health === 'model_failure') return out(FACE_STATE.AI_UNAVAILABLE, FACE_EVENT.MODEL_FAILURE, { reasons: ['face AI unavailable'] });
  if (health === 'camera_failure') return out(FACE_STATE.CAMERA_ERROR, FACE_EVENT.CAMERA_FAILURE, { reasons: ['camera error'] });
  // Case D: suspected presentation attack is never authenticated and never an unknown-person alert.
  if (liveness && liveness.spoof) return out(FACE_STATE.SPOOF, FACE_EVENT.SPOOF_SUSPECTED, { reasons: liveness.reasons || [], alerts: ['spoof_suspected'] });
  // Case C: unclear face
  if (!quality || !quality.clear) return out(FACE_STATE.NOT_CLEAR, FACE_EVENT.FACE_UNCLEAR, { reasons: (quality && quality.reasons) || ['not analysed'] });
  if (!recognitionEnabled) return out(FACE_STATE.UNVERIFIED, null, { reasons: ['recognition disabled by admin'] });
  const t = temporal || { state: 'PENDING', count: 0, needed: 0 };
  if (t.state === 'PENDING') return out(FACE_STATE.UNVERIFIED, null, { possible: t.possible || null, reasons: ['matching face (' + (t.count || 0) + ' observations)'] });
  if (t.state === 'UNCERTAIN') return out(FACE_STATE.UNVERIFIED, FACE_EVENT.RECOGNITION_UNCERTAIN, { possible: t.possible || null, reasons: ['recognition uncertain'] });
  const live = !!(liveness && liveness.live);
  if (t.state === 'RECOGNIZED') {
    // Case A
    if (!live) return out(FACE_STATE.UNVERIFIED, null, { possible: t.name, confidence: t.confidence, reasons: (liveness && liveness.reasons && liveness.reasons.length) ? liveness.reasons : ['confirm live action'] });
    return out(FACE_STATE.RECOGNIZED, FACE_EVENT.KNOWN_PERSON, { name: t.name, confidence: t.confidence });
  }
  if (t.state === 'UNKNOWN') {
    // Case B: needs a clear face, consistent observations (temporal) and a passed liveness requirement
    if (!live) return out(FACE_STATE.UNVERIFIED, null, { confidence: t.confidence, reasons: (liveness && liveness.reasons && liveness.reasons.length) ? liveness.reasons : ['confirm live action'] });
    const noMask = mask && mask.state === 'NO_MASK';
    return out(FACE_STATE.UNKNOWN, FACE_EVENT.UNKNOWN_PERSON, { confidence: t.confidence, alerts: [noMask ? 'unknown_no_mask' : 'unknown_person'] });
  }
  return out(FACE_STATE.UNVERIFIED, null);
}

// Edge-triggered system-health tracker: reports a failure ONCE when it starts and a recovery once when it ends.
export class HealthMonitor {
  constructor(failuresBeforeUnavailable = 3) { this.limit = failuresBeforeUnavailable; this.fails = 0; this.kind = 'ok'; }
  success() { this.fails = 0; return this.set('ok'); }
  failure(kind = 'model_failure') { if (++this.fails >= this.limit) return this.set(kind); return null; }
  force(kind) { this.fails = this.limit; return this.set(kind); }
  set(kind) { if (kind === this.kind) return null; const prev = this.kind; this.kind = kind; return { from: prev, to: kind }; }
}

// Frame-level event: two or more people in view (edge-triggered by the caller's gate).
export function multipleFacesEvent(decisions) {
  const real = decisions.filter((d) => d.state !== FACE_STATE.NOT_CLEAR && d.state !== FACE_STATE.AI_UNAVAILABLE && d.state !== FACE_STATE.CAMERA_ERROR);
  return real.length >= 2 ? { event: FACE_EVENT.MULTIPLE_FACES, count: real.length } : null;
}
