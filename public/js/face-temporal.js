/* DEFENX Temporal Verification State Machine.
 * Collects independent quality-gated recognition observations per face track and confirms
 * an identity (or unknown verdict) only when evidence requirements are satisfied.
 * Rejects repeated identical adjacent frames as non-independent evidence and prevents
 * single-frame identity switches.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DEFENX_FACE_TEMPORAL = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const DEFAULTS = {
    minObservations: 3,
    maxObservationsWindow: 5,
    minAgreementRatio: 0.6,
    maxObservationAgeMs: 4500,
    minInterFrameDeltaMs: 120,
    minFrameDiffScore: 1.5,
    trackLossMs: 2500,
    recognitionTimeoutMs: 12000,
    switchConfirmCount: 4,
  };

  class TemporalVerifier {
    constructor(options) {
      this.cfg = Object.assign({}, DEFAULTS, options || {});
      this.observations = [];
      this.lastAcceptedAt = -Infinity;
      this.lastObservedAt = -Infinity;
      this.confirmed = null; // { state, name, profileId, confidence, margin, confirmedAt }
    }

    reset(reason) {
      this.observations = [];
      this.confirmed = null;
      this.lastResetReason = reason || "reset";
    }

    /**
     * Add an observation to this face track.
     * obs: { state: 'RECOGNIZED'|'UNKNOWN'|'UNCERTAIN', name, profileId, confidence, similarity, margin, qualityScore, frameDelta, now }
     */
    addObservation(obs) {
      const now = Number.isFinite(obs && obs.now) ? obs.now : Date.now();

      // Track-loss reset if gap exceeds trackLossMs
      if (Number.isFinite(this.lastObservedAt) && (now - this.lastObservedAt) > this.cfg.trackLossMs) {
        this.reset("track_loss_timeout");
      }
      this.lastObservedAt = now;

      // Prune stale observations older than maxObservationAgeMs
      this.observations = this.observations.filter(o => (now - o.now) <= this.cfg.maxObservationAgeMs);

      // Expire stale confirmation after recognitionTimeoutMs
      if (this.confirmed && (now - this.confirmed.confirmedAt) > this.cfg.recognitionTimeoutMs) {
        this.confirmed = null;
      }

      // Independence check: repeated adjacent frames (too close in time OR identical pixels)
      // must NOT be treated as independent evidence.
      const dt = now - this.lastAcceptedAt;
      const frameDelta = obs.frameDelta !== undefined ? obs.frameDelta : Infinity;
      if (dt < this.cfg.minInterFrameDeltaMs) {
        return { accepted: false, reason: "adjacent_frame_too_close", verdict: this.evaluate(now) };
      }
      if (Number.isFinite(frameDelta) && frameDelta < this.cfg.minFrameDiffScore) {
        return { accepted: false, reason: "duplicate_frame_not_independent", verdict: this.evaluate(now) };
      }

      this.lastAcceptedAt = now;
      this.observations.push({
        state: obs.state || "UNCERTAIN",
        name: obs.name || null,
        profileId: obs.profileId || null,
        confidence: Number(obs.confidence) || 0,
        similarity: Number(obs.similarity) || 0,
        margin: Number(obs.margin) || 0,
        qualityScore: Number(obs.qualityScore) || 0,
        now,
      });
      if (this.observations.length > this.cfg.maxObservationsWindow) {
        this.observations.shift();
      }
      return { accepted: true, reason: null, verdict: this.evaluate(now) };
    }

    evaluate(now) {
      const tNow = Number.isFinite(now) ? now : Date.now();
      if (Number.isFinite(this.lastObservedAt) && (tNow - this.lastObservedAt) > this.cfg.trackLossMs) {
        this.reset("track_loss_timeout");
      }
      const recent = this.observations.filter(o => (tNow - o.now) <= this.cfg.maxObservationAgeMs);

      if (this.confirmed && (tNow - this.confirmed.confirmedAt) > this.cfg.recognitionTimeoutMs) {
        this.confirmed = null;
      }

      if (recent.length < this.cfg.minObservations) {
        return {
          confirmed: false,
          state: "UNCERTAIN",
          name: null,
          profileId: null,
          confidence: 0,
          margin: 0,
          observations: recent.length,
          required: this.cfg.minObservations,
          possible: this._mostFrequentRecognized(recent),
          reason: "collecting_temporal_evidence",
        };
      }

      // Group votes by canonical key
      const groups = new Map();
      for (const o of recent) {
        const key = o.state === "RECOGNIZED" ? ("RECOGNIZED|" + (o.profileId || o.name || "")) : o.state;
        const arr = groups.get(key) || [];
        arr.push(o);
        groups.set(key, arr);
      }

      let bestKey = null, bestArr = [];
      for (const [k, arr] of groups.entries()) {
        if (arr.length > bestArr.length) {
          bestKey = k; bestArr = arr;
        }
      }

      const agreement = bestArr.length / recent.length;
      const topState = bestArr[0].state;
      if (topState === "UNCERTAIN" || bestArr.length < this.cfg.minObservations || agreement < this.cfg.minAgreementRatio) {
        return {
          confirmed: false,
          state: "UNCERTAIN",
          name: null,
          profileId: null,
          confidence: 0,
          margin: 0,
          observations: recent.length,
          required: this.cfg.minObservations,
          possible: this._mostFrequentRecognized(recent),
          reason: "inconsistent_observations",
        };
      }

      const avgConfidence = bestArr.reduce((s, o) => s + o.confidence, 0) / bestArr.length;
      const avgSimilarity = bestArr.reduce((s, o) => s + o.similarity, 0) / bestArr.length;
      const avgMargin = bestArr.reduce((s, o) => s + o.margin, 0) / bestArr.length;
      const latest = bestArr[bestArr.length - 1];

      // Identity-switch prevention: if a different identity was already confirmed on this track,
      // require switchConfirmCount agreeing fresh observations before switching.
      if (
        this.confirmed &&
        this.confirmed.state === "RECOGNIZED" &&
        (topState !== "RECOGNIZED" || this.confirmed.profileId !== latest.profileId)
      ) {
        if (bestArr.length < this.cfg.switchConfirmCount) {
          return {
            confirmed: false,
            state: "UNCERTAIN",
            name: null,
            profileId: null,
            confidence: 0,
            margin: avgMargin,
            observations: recent.length,
            required: this.cfg.switchConfirmCount,
            possible: this.confirmed.name,
            reason: "identity_switch_guard",
          };
        }
      }

      this.confirmed = {
        state: topState,
        name: topState === "RECOGNIZED" ? latest.name : null,
        profileId: topState === "RECOGNIZED" ? latest.profileId : null,
        confidence: avgConfidence,
        similarity: avgSimilarity,
        margin: avgMargin,
        confirmedAt: tNow,
      };

      return {
        confirmed: true,
        state: this.confirmed.state,
        name: this.confirmed.name,
        profileId: this.confirmed.profileId,
        confidence: avgConfidence,
        similarity: avgSimilarity,
        margin: avgMargin,
        observations: recent.length,
        agreeing: bestArr.length,
        required: this.cfg.minObservations,
        possible: null,
        reason: null,
      };
    }

    _mostFrequentRecognized(list) {
      const counts = new Map();
      for (const o of list) {
        if (o.state === "RECOGNIZED" && o.name) {
          counts.set(o.name, (counts.get(o.name) || 0) + 1);
        }
      }
      let best = null, max = 0;
      for (const [name, c] of counts.entries()) {
        if (c > max) { max = c; best = name; }
      }
      return best;
    }
  }

  return {
    DEFAULTS,
    TemporalVerifier,
  };
});
