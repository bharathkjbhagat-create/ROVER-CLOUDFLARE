/* DEFENX ByteTrack-Style Face Tracker with Lightweight 2D Kalman Filter.
 * Two-stage association (high-confidence then low-confidence detections), motion prediction,
 * track age, and spatial discontinuity checks.
 * CRITICAL RULE: A tracking ID is NEVER a person's identity or proof of recognition.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DEFENX_FACE_TRACKING = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  function iou(a, b) {
    const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]);
    const x2 = Math.min(a[0] + a[2], b[0] + b[2]), y2 = Math.min(a[1] + a[3], b[1] + b[3]);
    const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
    const union = Math.max(0, a[2]) * Math.max(0, a[3]) + Math.max(0, b[2]) * Math.max(0, b[3]) - inter;
    return union > 0 ? inter / union : 0;
  }

  function bboxToState(bbox) {
    return [bbox[0] + bbox[2] / 2, bbox[1] + bbox[3] / 2, bbox[2], bbox[3]];
  }

  function stateToBbox(cx, cy, w, h) {
    const nw = Math.max(8, w), nh = Math.max(8, h);
    return [cx - nw / 2, cy - nh / 2, nw, nh];
  }

  /**
   * Lightweight constant-velocity alpha-beta Kalman filter on [cx, cy, w, h, vx, vy, vw, vh].
   */
  class KalmanBoxFilter {
    constructor(bbox, now) {
      const [cx, cy, w, h] = bboxToState(bbox);
      this.cx = cx; this.cy = cy; this.w = w; this.h = h;
      this.vx = 0; this.vy = 0; this.vw = 0; this.vh = 0;
      this.lastTime = now;
    }

    predict(now) {
      const dt = Math.max(0, Math.min(1.5, (now - this.lastTime) / 1000));
      const damp = Math.exp(-dt * 1.2);
      const pcx = this.cx + this.vx * dt;
      const pcy = this.cy + this.vy * dt;
      const pw = Math.max(8, this.w + this.vw * dt * 0.5);
      const ph = Math.max(8, this.h + this.vh * dt * 0.5);
      this.vx *= damp; this.vy *= damp;
      return stateToBbox(pcx, pcy, pw, ph);
    }

    update(bbox, now) {
      const dt = Math.max(0.016, Math.min(1.5, (now - this.lastTime) / 1000));
      const [mcx, mcy, mw, mh] = bboxToState(bbox);
      const predCx = this.cx + this.vx * dt;
      const predCy = this.cy + this.vy * dt;
      const predW = Math.max(8, this.w + this.vw * dt * 0.5);
      const predH = Math.max(8, this.h + this.vh * dt * 0.5);

      const alpha = 0.65, beta = 0.35;
      const rCx = mcx - predCx, rCy = mcy - predCy;
      const rW = mw - predW, rH = mh - predH;

      this.cx = predCx + alpha * rCx;
      this.cy = predCy + alpha * rCy;
      this.w = Math.max(8, predW + alpha * rW);
      this.h = Math.max(8, predH + alpha * rH);
      this.vx = this.vx + (beta * rCx) / dt;
      this.vy = this.vy + (beta * rCy) / dt;
      this.vw = this.vw + (beta * rW) / dt;
      this.vh = this.vh + (beta * rH) / dt;
      this.lastTime = now;
      return this.bbox();
    }

    bbox() {
      return stateToBbox(this.cx, this.cy, this.w, this.h);
    }
  }

  class FaceByteTracker {
    constructor(options) {
      const opts = options || {};
      this.highScoreThreshold = opts.highScoreThreshold !== undefined ? opts.highScoreThreshold : 0.55;
      this.lowScoreThreshold = opts.lowScoreThreshold !== undefined ? opts.lowScoreThreshold : 0.25;
      this.matchIouThreshold = opts.matchIouThreshold !== undefined ? opts.matchIouThreshold : 0.25;
      this.secondStageIouThreshold = opts.secondStageIouThreshold !== undefined ? opts.secondStageIouThreshold : 0.15;
      this.maxTrackAgeMs = opts.maxTrackAgeMs !== undefined ? opts.maxTrackAgeMs : 3500;
      this.maxSpatialJumpRatio = opts.maxSpatialJumpRatio !== undefined ? opts.maxSpatialJumpRatio : 1.6;
      this.tracks = [];
      this.nextId = 1;
    }

    _matchStage(candidates, dets, minIou) {
      const pairs = [];
      for (let ti = 0; ti < candidates.length; ti++) {
        for (let di = 0; di < dets.length; di++) {
          const score = iou(candidates[ti].predictedBbox, dets[di].bbox);
          if (score >= minIou) pairs.push({ ti, di, score });
        }
      }
      pairs.sort((a, b) => b.score - a.score);
      const matchedT = new Set(), matchedD = new Set(), matches = [];
      for (const p of pairs) {
        if (matchedT.has(p.ti) || matchedD.has(p.di)) continue;
        matchedT.add(p.ti); matchedD.add(p.di);
        matches.push({ track: candidates[p.ti], det: dets[p.di], iou: p.score });
      }
      const unmatchedTracks = candidates.filter((_, idx) => !matchedT.has(idx));
      const unmatchedDets = dets.filter((_, idx) => !matchedD.has(idx));
      return { matches, unmatchedTracks, unmatchedDets };
    }

    update(detections, now) {
      const tNow = Number.isFinite(now) ? now : Date.now();
      const valid = (detections || []).filter(d => d && Array.isArray(d.bbox) && d.score >= this.lowScoreThreshold);
      const highDets = valid.filter(d => d.score >= this.highScoreThreshold);
      const lowDets = valid.filter(d => d.score < this.highScoreThreshold);

      // Step 1: Kalman motion prediction for all active tracks
      for (const tr of this.tracks) {
        tr.predictedBbox = tr.kalman.predict(tNow);
      }

      // Step 2: First-stage ByteTrack association with high-confidence detections
      const stage1 = this._matchStage(this.tracks, highDets, this.matchIouThreshold);

      // Step 3: Second-stage association for remaining active tracks with low-confidence detections
      const stage2 = this._matchStage(stage1.unmatchedTracks, lowDets, this.secondStageIouThreshold);

      const allMatches = stage1.matches.concat(stage2.matches);
      for (const m of allMatches) {
        const tr = m.track, det = m.det;
        const prevCenter = [tr.bbox[0] + tr.bbox[2] / 2, tr.bbox[1] + tr.bbox[3] / 2];
        const nextCenter = [det.bbox[0] + det.bbox[2] / 2, det.bbox[1] + det.bbox[3] / 2];
        const jumpDist = Math.hypot(nextCenter[0] - prevCenter[0], nextCenter[1] - prevCenter[1]);
        const refSize = Math.max(tr.bbox[2], tr.bbox[3], 1);
        const spatialDiscontinuity = (jumpDist / refSize) > this.maxSpatialJumpRatio;

        tr.kalman.update(det.bbox, tNow);
        tr.bbox = det.bbox.slice();
        tr.smoothedBbox = tr.kalman.bbox();
        tr.score = det.score;
        tr.lastSeen = tNow;
        tr.hits += 1;
        tr.misses = 0;
        tr.ageMs = tNow - tr.firstSeen;
        tr.spatialDiscontinuity = spatialDiscontinuity;
        tr.det = det;
        det.track = tr;
      }

      // Step 4: Increment misses on unmatched tracks
      for (const tr of stage2.unmatchedTracks) {
        tr.misses += 1;
      }

      // Step 5: Spawn new tracks ONLY for unmatched high-confidence detections
      for (const det of stage1.unmatchedDets) {
        const tr = {
          id: this.nextId++,
          // Explicitly separate tracking ID from identity; trackId is never identity proof
          isIdentityProof: false,
          bbox: det.bbox.slice(),
          smoothedBbox: det.bbox.slice(),
          predictedBbox: det.bbox.slice(),
          score: det.score,
          firstSeen: tNow,
          lastSeen: tNow,
          ageMs: 0,
          hits: 1,
          misses: 0,
          spatialDiscontinuity: false,
          kalman: new KalmanBoxFilter(det.bbox, tNow),
          det,
          data: {},
        };
        this.tracks.push(tr);
        det.track = tr;
      }

      // Step 6: Expire stale tracks
      const dropped = [];
      const retained = [];
      for (const tr of this.tracks) {
        if (tNow - tr.lastSeen > this.maxTrackAgeMs) dropped.push(tr);
        else retained.push(tr);
      }
      this.tracks = retained;

      return { active: this.tracks, dropped, matchedDetections: allMatches.map(m => m.det).concat(stage1.unmatchedDets) };
    }

    reset() {
      this.tracks = [];
    }
  }

  return {
    iou,
    KalmanBoxFilter,
    FaceByteTracker,
  };
});
