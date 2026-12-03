/* DEFENX two-stage face tracker. High-confidence detections create tracks;
 * low-confidence detections can only reconnect an existing track. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory;
  else factory(root.DEFENX_VISION_CORE);
})(typeof self !== "undefined" ? self : this, function (core) {
  "use strict";
  if (!core || typeof core.iou !== "function") throw new Error("DEFENX vision core must load before face tracker");
/* ---------------- two-stage face association (ByteTrack-style) ----------------
   * High-confidence detections may start tracks. Lower-confidence detections can
   * only reconnect an existing track, so weak boxes cannot create identities.
   * Motion extrapolation and globally sorted IoU matches reduce greedy ID swaps.
   */
    class FaceTracker {
    constructor(maxAgeMs = 1800, highScore = 0.5, lowScore = 0.35, minIou = 0.2) {
      this.tracks = []; this.nextId = 1; this.maxAge = maxAgeMs;
      this.highScore = highScore; this.lowScore = lowScore; this.minIou = minIou;
    }
    predict(track, now) {
      if (!track.previousBbox || !track.previousAt || track.lastSeen <= track.previousAt) return track.bbox;
      const dt = Math.min(2, Math.max(0, (now - track.lastSeen) / (track.lastSeen - track.previousAt)));
      return track.bbox.map((v, i) => v + (v - track.previousBbox[i]) * dt);
    }
    associate(dets, candidates, now, matched) {
      const pairs = [];
      for (const det of dets) for (const track of candidates) {
        if (matched.has(track)) continue;
        const score = core.iou(this.predict(track, now), det.bbox);
        if (score >= this.minIou) pairs.push({ det, track, score });
      }
      pairs.sort((a, b) => b.score - a.score);
      const usedDets = new Set();
      for (const pair of pairs) {
        if (usedDets.has(pair.det) || matched.has(pair.track)) continue;
        const t = pair.track, d = pair.det;
        t.previousBbox = t.bbox; t.previousAt = t.lastSeen;
        t.bbox = d.bbox; t.lastSeen = now; t.det = d;
        t.hits++; t.misses = 0; d.track = t;
        usedDets.add(d); matched.add(t);
      }
      return usedDets;
    }
    update(dets, now) {
      const eligible = dets.filter(d => Number.isFinite(d.score) && d.score >= this.lowScore);
      const high = eligible.filter(d => d.score >= this.highScore);
      const low = eligible.filter(d => d.score < this.highScore);
      const matched = new Set();
      const highUsed = this.associate(high, this.tracks, now, matched);
      const remaining = this.tracks.filter(t => !matched.has(t));
      this.associate(low, remaining, now, matched);
      for (const d of high) {
        if (highUsed.has(d)) continue;
        const track = { id: this.nextId++, key: "face", bbox: d.bbox, previousBbox: null,
          previousAt: 0, firstSeen: now, lastSeen: now, hits: 1, misses: 0, history: [], data: {}, det: d };
        d.track = track; this.tracks.push(track); matched.add(track);
      }
      for (const t of this.tracks) if (!matched.has(t)) t.misses++;
      const dropped = this.tracks.filter(t => now - t.lastSeen > this.maxAge);
      this.tracks = this.tracks.filter(t => now - t.lastSeen <= this.maxAge);
      return dropped;
    }
  }
  core.FaceTracker = FaceTracker;
  return FaceTracker;
});
