// Main-thread orchestration of the face pipeline (everything after the worker's detection/embedding):
//   worker result -> tracking -> quality -> cosine matching -> temporal verification
//                 -> liveness / anti-spoof -> decision engine -> results for the existing DEFENX UI + AlertGate
// No DOM and no models in here, so the whole flow is unit-tested with synthetic worker output.
import { FACE_CONFIG } from './face-model-config.js?v=20261206-sface-02';
import { FaceTracker } from './face-tracking.js?v=20261206-sface-02';
import { TemporalVerifier, TEMPORAL } from './face-temporal.js?v=20261206-sface-02';
import { assessQuality } from './face-quality.js?v=20261206-sface-02';
import { computeRoi } from './face-preprocessing.js?v=20261206-sface-02';
import { identify, cosine, l2 } from './face-matching.js?v=20261206-sface-02';
import { AntiSpoofAggregator, fuseLiveness } from './face-liveness.js?v=20261206-sface-02';
import { decideFace, FACE_STATE, HealthMonitor, multipleFacesEvent } from './face-alert-engine.js?v=20261206-sface-02';

export class FacePipeline {
  // core: window.DEFENX_VISION_CORE (STATUS, Liveness, ...). Injected so this file stays free of globals.
  constructor({ config = FACE_CONFIG, core } = {}) {
    this.baseCfg = config;
    this.cfg = config;
    this.core = core;
    this.tracker = new FaceTracker(config.tracking);
    this.health = new HealthMonitor(config.health.failuresBeforeUnavailable);
    this.gallery = []; this.legacy = []; this.orphans = 0; this.antispoofActive = false;
    this.active = []; this.byId = new Map(); this.frame = { w: 0, h: 0 };
    this.events = []; this.multi = false; this.lastFullAt = -Infinity;
  }

  setScanMode(mode) {
    const base = this.baseCfg;
    if (mode === 'instant') {
      this.cfg = {
        ...base,
        tracking: { ...base.tracking, minHits: 1 },
        matching: { ...base.matching, unknown: Math.max(base.matching.unknown, 0.31) },
        temporal: { ...base.temporal, minObservations: 1, unknownMinObservations: 2, minSpacingMs: 80, switchObservations: 2, trackSwitchSimilarity: 0.32 },
        identity: { ...base.identity, fastIntervalMs: 100, slowIntervalMs: 1200 },
        liveness: { ...base.liveness, policy: 'instant' },
      };
    } else {
      this.cfg = base;
    }
    this.tracker.cfg = this.cfg.tracking;
    this.reset();
  }

  // orphans: enrolled profiles that NEITHER model can match (legacy data purged AND the ArcFace model version changed).
  // The person in front of the camera may be one of them, so while any exist nobody can be confirmed UNKNOWN.
  setGallery(sfaceGallery, legacyProfiles = [], orphans = 0) {
    this.gallery = sfaceGallery || [];
    this.legacy = legacyProfiles || [];
    this.orphans = orphans | 0;
    // Re-evaluate currently tracked faces immediately against the updated gallery instead of
    // keeping a stale UNKNOWN/RECOGNIZED lock for up to 18-24 seconds after enrollment changes.
    for (const t of this.tracker.tracks) {
      const d = t && t.data;
      if (!d || !d.init) continue;
      d.temporal.arcface.reset();
      d.temporal.legacy.reset();
      d.decisive = false;
      d.nextIdAt = 0;
      d.nextLegacyAt = 0;
      d.lastEvent = null;
    }
  }
  setAntispoofActive(on) { this.antispoofActive = !!on; }
  reset() { this.tracker.reset(); this.active = []; this.byId.clear(); this.multi = false; this.lastFullAt = -Infinity; }
  drainEvents() { const e = this.events; this.events = []; return e; }
  sources() { const s = []; if (this.gallery.length || !this.legacy.length) s.push('arcface'); if (this.legacy.length) s.push('legacy'); return s; } // 'arcface' is the historic in-memory channel name; vectors are SFace.

  /* ---------------- health (Case E) ---------------- */
  noteSuccess(now) { this._health(this.health.success(), now); }
  noteFailure(kind = 'model_failure', now = 0) { this._health(this.health.failure(kind), now); }
  forceHealth(kind, now = 0) { this._health(this.health.force(kind), now); }
  _health(change, now) {
    if (!change) return;
    if (change.to === 'model_failure') this.events.push({ event: 'MODEL_FAILURE', at: now });
    else if (change.to === 'camera_failure') this.events.push({ event: 'CAMERA_FAILURE', at: now });
    else this.events.push({ event: 'RECOVERED', from: change.from, at: now });
  }

  /* ---------------- scheduling hints for the worker request ---------------- */
  data(t) {
    const d = t.data;
    if (!d.init) {
      d.init = true;
      d.temporal = { arcface: new TemporalVerifier(this.cfg.temporal), legacy: new TemporalVerifier(this.cfg.temporal) };
      d.live = new this.core.Liveness();
      d.spoof = new AntiSpoofAggregator(this.cfg.antispoof);
      d.centroid = null; d.quality = { clear: false, reasons: ['not analysed'] };
      d.nextIdAt = 0; d.nextLegacyAt = 0; d.nextSpoofAt = 0; d.landmarkAt = 0; d.maskAt = 0;
      d.maskHist = []; d.mask = { state: 'UNCLEAR', confidence: 0 }; d.decisive = false; d.lastEvent = null;
    }
    return d;
  }
  analysisOptions(now) {
    const act = this.active;
    return {
      embed: !act.length || act.some((t) => (this.data(t).nextIdAt || 0) <= now),
      spoof: this.antispoofActive && (!act.length || act.some((t) => (this.data(t).nextSpoofAt || 0) <= now)),
      roi: this.roiFor(now),
    };
  }

  // Region to run the detector on, in analysis-bitmap pixels, or null = full frame. A full frame is used when ROI mode is
  // off, periodically (newcomers), when nobody is tracked, and whenever ANY track is unconfirmed or was not just seen
  // (a lost face must be searched for everywhere, never only where it used to be).
  roiFor(now) {
    const R = this.cfg.frame.roi;
    if (!R || !R.enabled || !this.frame.w || !this.active.length) return null;
    if (now - this.lastFullAt >= R.fullFrameEveryMs) return null;
    if (this.tracker.tracks.some((t) => t.state !== 'confirmed' || !t.matched)) return null;
    return computeRoi(this.active.map((t) => t.det.box), this.frame.w, this.frame.h, R);
  }

  /* ---------------- ingest one worker result ---------------- */
  // result: {w, h, faces:[{box:[x1,y1,x2,y2], score, kps, metrics, embedding?, spoof?}]} in analysis-bitmap pixels.
  ingest(result, now) {
    this.frame = { w: result.w, h: result.h };
    if (!result.roi) this.lastFullAt = now; // this result covered the whole frame
    const dets = result.faces.map((f) => ({ box: f.box, score: f.score, kps: f.kps, metrics: f.metrics, embedding: f.embedding, spoof: f.spoof }));
    this.active = this.tracker.update(dets, now);
    this.byId.clear();
    for (const t of this.active) {
      const d = this.data(t), det = t.det;
      this.byId.set(t.id, t);
      d.box = det.box; d.score = det.score; d.kps = det.kps;
      d.quality = assessQuality(det, this.frame, this.cfg.quality);
      if (det.embedding && d.quality.clear) this._observe(t, det.embedding, now);
      if (typeof det.spoof === 'number') { d.spoof.push(det.spoof, now); d.nextSpoofAt = now + 500; }
    }
    this.noteSuccess(now);
    return this.active;
  }

  _observe(t, emb, now) {
    const d = this.data(t), T = this.cfg.temporal;
    if (d.centroid) {
      // Identity-switch prevention: a sudden change of the face appearance under the SAME track id (crossing faces,
      // tracker swap) discards the collected evidence instead of letting one person inherit another's identity.
      if (cosine(emb, d.centroid) < T.trackSwitchSimilarity) {
        d.temporal.arcface.reset(); d.temporal.legacy.reset(); d.live = new this.core.Liveness();
        d.centroid = Float32Array.from(emb); d.decisive = false;
        this.events.push({ event: 'TRACK_IDENTITY_RESET', trackId: t.id, at: now });
      } else {
        const c = d.centroid; for (let i = 0; i < c.length; i++) c[i] = 0.8 * c[i] + 0.2 * emb[i];
        l2(c);
      }
    } else d.centroid = Float32Array.from(emb);
    let verdict = identify(emb, this.gallery, this.cfg.matching);
    // Nobody enrolled at all: every clear face is a stranger (same as the legacy behaviour).
    if (verdict && verdict.state === 'UNKNOWN' && this.orphans > 0) verdict = { state: 'UNVERIFIED', name: null, confidence: 0, model: 'sface' };
    if (!verdict && !this.gallery.length && !this.legacy.length && !this.orphans) verdict = { state: 'UNKNOWN', name: null, confidence: 0.6, model: 'none' };
    if (verdict) { d.temporal.arcface.add(verdict, now); d.votes = (d.votes || 0) + 1; }
    const I = this.cfg.identity;
    d.nextIdAt = now + (d.decisive ? I.slowIntervalMs : I.fastIntervalMs);
  }

  /* ---------------- extras fed by the caller (they need face-api / pixels) ---------------- */
  trackById(id) { return this.byId.get(id) || null; }
  needsLegacy(t, now) { const d = this.data(t); return this.legacy.length > 0 && d.quality.clear && now >= d.nextLegacyAt; }
  addLegacy(id, verdict, now) {
    const t = this.byId.get(id); if (!t || !verdict) return;
    const d = this.data(t);
    d.temporal.legacy.add(verdict, now);
    d.nextLegacyAt = now + (d.decisive ? this.cfg.identity.legacySlowMs : this.cfg.identity.legacyFastMs);
  }
  needsLandmarks(t, now) {
    const d = this.data(t), L = this.cfg.liveness;
    return now - d.landmarkAt >= (d.live.verified(now) ? L.maskIntervalMs : L.landmarkIntervalMs);
  }
  feedLandmarks(id, pts68, now) {
    const t = this.byId.get(id); if (!t || !pts68) return;
    const d = this.data(t); d.landmarkAt = now; d.pts68 = pts68; d.live.update(pts68, now);
  }
  setMask(id, m) {
    const t = this.byId.get(id); if (!t) return;
    const d = this.data(t);
    d.maskHist = d.maskHist.concat(m.state).slice(-5); // 3 of the last 5 must agree: one odd frame cannot raise an alert
    const agree = ['MASK', 'NO_MASK'].find((k) => d.maskHist.filter((x) => x === k).length >= 3);
    d.mask = agree ? Object.assign({}, m, { state: agree }) : { state: 'UNCLEAR', confidence: m.confidence };
  }

  /* ---------------- temporal fusion across the matching sources ---------------- */
  _temporal(d, now) {
    const srcs = this.sources(), ev = srcs.map((s) => d.temporal[s].evaluate(now));
    const count = ev.reduce((s, e) => s + (e.count || 0), 0);
    const recs = ev.filter((e) => e.state === TEMPORAL.RECOGNIZED);
    if (recs.length) {
      if (new Set(recs.map((r) => r.name)).size > 1) return { state: TEMPORAL.UNCERTAIN, count, needed: 0, possible: null, conflict: true };
      return { ...recs[0], count };
    }
    if (ev.length && ev.every((e) => e.state === TEMPORAL.UNKNOWN)) return { state: TEMPORAL.UNKNOWN, name: null, confidence: Math.min(...ev.map((e) => e.confidence)), count, needed: 0 };
    const possible = (ev.find((e) => e.possible) || {}).possible || null;
    if (ev.some((e) => e.state === TEMPORAL.PENDING)) return { state: TEMPORAL.PENDING, count, needed: Math.max(...ev.map((e) => e.needed || 0)), possible };
    return { state: TEMPORAL.UNCERTAIN, count, needed: 0, possible };
  }

  /* ---------------- decisions -> results shaped for the existing UI ---------------- */
  // scale: analysis-bitmap px -> source px.  isSpoofed(boxXYWH in source px) -> reason string | null.
  results(now, { scale = 1, isSpoofed = null } = {}) {
    const S = this.core.STATUS, policy = this.cfg.liveness.policy, health = this.health.kind;
    const stateToStatus = {
      RECOGNIZED: S.RECOGNIZED, UNKNOWN: S.UNKNOWN, UNVERIFIED: S.UNVERIFIED, NOT_CLEAR: S.NOT_CLEAR,
      SPOOF: S.SPOOF, AI_UNAVAILABLE: S.AI_UNAVAILABLE, CAMERA_ERROR: S.CAMERA_ERROR,
    };
    const out = [], decisions = [];
    for (const t of this.active) {
      const d = this.data(t), b = d.box;
      const bbox = [b[0] * scale, b[1] * scale, (b[2] - b[0]) * scale, (b[3] - b[1]) * scale];
      const pictureCue = isSpoofed ? isSpoofed(bbox) : null;
      const anti = this.antispoofActive ? d.spoof.verdict(now) : null;
      const challengeOk = d.live.verified(now);
      const liveness = fuseLiveness({ challengeVerified: challengeOk, antispoof: anti, pictureCue, policy });
      const temporal = this._temporal(d, now);
      const decision = decideFace({ health, quality: d.quality, temporal, liveness, mask: d.mask });
      d.decisive = temporal.state === TEMPORAL.RECOGNIZED || temporal.state === TEMPORAL.UNKNOWN;
      decisions.push(decision);
      // System failures are reported once by the health monitor, not once per track.
      const systemEvent = decision.event === 'MODEL_FAILURE' || decision.event === 'CAMERA_FAILURE';
      if (decision.event && !systemEvent && decision.event !== d.lastEvent) { // edge-triggered event stream (no embeddings in events)
        this.events.push({ event: decision.event, trackId: t.id, state: decision.state, name: decision.name, at: now });
      }
      d.lastEvent = decision.event;
      const clear = d.quality.clear, mk = d.mask;
      const maskStatus = !clear ? S.NOT_CLEAR : mk.state === 'MASK' ? S.MASK : mk.state === 'NO_MASK' ? S.NO_MASK : S.NOT_CLEAR;
      const showReasons = [FACE_STATE.NOT_CLEAR, FACE_STATE.SPOOF, FACE_STATE.AI_UNAVAILABLE, FACE_STATE.CAMERA_ERROR].includes(decision.state);
      out.push({
        id: t.id, bbox, score: d.score, live: liveness.live, spoof: pictureCue || (liveness.spoof ? 'anti-spoof model' : null),
        liveChallenge: policy === 'instant' ? null : d.live.prompt(), identity: stateToStatus[decision.state], mask: maskStatus, name: decision.name,
        alerts: decision.alerts, identityConfidence: decision.confidence, maskConfidence: mk.confidence || 0,
        reasons: showReasons ? decision.reasons : [], possible: decision.possible || temporal.possible || null,
        identityVotes: temporal.count || 0, challengeStep: d.live.challengeIndex, at: now,
        state: decision.state, event: decision.event, livenessVerdict: liveness.verdict, qualityReasons: d.quality.reasons,
      });
    }
    const multi = multipleFacesEvent(decisions);
    if (multi && !this.multi) this.events.push({ event: multi.event, count: multi.count, at: now });
    this.multi = !!multi;
    return out;
  }
}
