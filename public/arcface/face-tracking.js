// ByteTrack-style face tracker: constant-velocity Kalman prediction, Hungarian assignment on IoU, two-stage
// association (high-score detections first, then low-score detections rescue tracks that would otherwise be lost).
// A track id is NOT an identity: it only says "these detections are probably the same physical face".
// Boxes are [x1,y1,x2,y2]. Times are milliseconds.

export function iouXYXY(a, b) {
  const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]), x2 = Math.min(a[2], b[2]), y2 = Math.min(a[3], b[3]);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const u = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter;
  return u > 0 ? inter / u : 0;
}

// Minimum-cost assignment (Hungarian algorithm, O(n^2 m)). cost is n x m; returns [[row, col], ...] pairs.
export function hungarian(cost) {
  const n = cost.length;
  if (!n || !cost[0].length) return [];
  const transpose = n > cost[0].length;
  const a = transpose ? cost[0].map((_, j) => cost.map((row) => row[j])) : cost;
  const N = a.length, M = a[0].length;
  const u = new Array(N + 1).fill(0), v = new Array(M + 1).fill(0), p = new Array(M + 1).fill(0), way = new Array(M + 1).fill(0);
  for (let i = 1; i <= N; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array(M + 1).fill(Infinity), used = new Array(M + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = Infinity, j1 = 0;
      for (let j = 1; j <= M; j++) {
        if (used[j]) continue;
        const cur = a[i0 - 1][j - 1] - u[i0] - v[j];
        if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
        if (minv[j] < delta) { delta = minv[j]; j1 = j; }
      }
      for (let j = 0; j <= M; j++) {
        if (used[j]) { u[p[j]] += delta; v[j] -= delta; } else minv[j] -= delta;
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do { const j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0);
  }
  const pairs = [];
  for (let j = 1; j <= M; j++) if (p[j]) pairs.push(transpose ? [j - 1, p[j] - 1] : [p[j] - 1, j - 1]);
  return pairs;
}

// Scalar position/velocity Kalman filter (state [x, v]; measurement x).
class Kalman1D {
  constructor(x, posVar, velVar) { this.x = x; this.v = 0; this.P = [[posVar, 0], [0, velVar]]; }
  predict(dt, accelStd) {
    const [[a, b], [c, d]] = this.P, q = accelStd * accelStd;
    this.P = [
      [a + dt * (b + c) + dt * dt * d + (q * dt ** 4) / 4, b + dt * d + (q * dt ** 3) / 2],
      [c + dt * d + (q * dt ** 3) / 2, d + q * dt * dt],
    ];
    this.x += this.v * dt;
  }
  update(z, r) {
    const S = this.P[0][0] + r, k0 = this.P[0][0] / S, k1 = this.P[1][0] / S, y = z - this.x;
    this.x += k0 * y; this.v += k1 * y;
    const [[a, b], [c, d]] = this.P;
    this.P = [[(1 - k0) * a, (1 - k0) * b], [c - k1 * a, d - k1 * b]];
  }
}

// Four independent filters over [cx, cy, w, h]; noise scales with the face height so it works at any distance.
class KalmanBox {
  constructor(box, cfg, t) {
    this.cfg = cfg; this.t = t;
    const w = box[2] - box[0], h = box[3] - box[1], pv = (cfg.measStd * 2 * h) ** 2, vv = h * h;
    this.f = [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2, w, h].map((x) => new Kalman1D(x, pv, vv));
  }
  height() { return Math.max(1, this.f[3].x); }
  predictTo(t) {
    const dt = Math.min(1, Math.max(0, (t - this.t) / 1000));
    this.t = t;
    if (dt <= 0) return;
    const h = this.height(), qa = this.cfg.accelStd * h;
    this.f[0].predict(dt, qa); this.f[1].predict(dt, qa);
    this.f[2].predict(dt, qa * this.cfg.sizeAccelFactor); this.f[3].predict(dt, qa * this.cfg.sizeAccelFactor);
  }
  update(box) {
    const w = box[2] - box[0], h = box[3] - box[1], r = (this.cfg.measStd * Math.max(1, h)) ** 2;
    [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2, w, h].forEach((z, i) => this.f[i].update(z, r));
  }
  box() {
    const [cx, cy, w, h] = this.f.map((k) => k.x), hw = Math.max(1, w) / 2, hh = Math.max(1, h) / 2;
    return [cx - hw, cy - hh, cx + hw, cy + hh];
  }
}

export class FaceTracker {
  constructor(cfg) { this.cfg = cfg; this.tracks = []; this.nextId = 1; }

  reset() { this.tracks = []; }

  // dets: [{box:[x1,y1,x2,y2], score, ...}]. Returns the CONFIRMED tracks matched to a detection in this update.
  // Each returned track has .det (the matched detection), .id, .hits, .firstSeen, .lastSeen and a free-form .data bag.
  update(dets, now) {
    const c = this.cfg;
    this.tracks.forEach((t) => { t.kf.predictTo(now); t.pred = t.kf.box(); t.matched = false; t.det = null; });
    const high = dets.filter((d) => d.score >= c.highScore);
    const low = dets.filter((d) => d.score >= c.lowScore && d.score < c.highScore);
    const pool = this.tracks.filter((t) => t.state !== 'tentative');
    const tentative = this.tracks.filter((t) => t.state === 'tentative');

    const assign = (tracks, detections, minIou) => {
      const matches = [], usedT = new Set(), usedD = new Set();
      if (tracks.length && detections.length) {
        const cost = tracks.map((t) => detections.map((d) => 1 - iouXYXY(t.pred, d.box)));
        for (const [ti, di] of hungarian(cost)) {
          if (1 - cost[ti][di] < minIou) continue; // too little overlap: not the same face
          matches.push([tracks[ti], detections[di]]); usedT.add(ti); usedD.add(di);
        }
      }
      return { matches, restTracks: tracks.filter((_, i) => !usedT.has(i)), restDets: detections.filter((_, i) => !usedD.has(i)) };
    };

    const s1 = assign(pool, high, c.matchIou);
    const s2 = assign(tentative, s1.restDets, c.tentativeIou);
    const s3 = assign(s1.restTracks.filter((t) => t.state === 'confirmed'), low, c.lowIou); // rescue with low-score detections
    for (const [t, d] of [...s1.matches, ...s2.matches, ...s3.matches]) {
      t.kf.update(d.box); t.det = d; t.matched = true; t.hits++; t.lastSeen = now; t.misses = 0;
      if (t.state === 'lost') t.state = 'confirmed';
      if (t.state === 'tentative' && t.hits >= c.minHits) t.state = 'confirmed';
    }
    // tracks that found no detection: confirmed ones become lost (kept for maxAgeMs), unconfirmed ones are dropped
    for (const t of this.tracks) if (!t.matched && t.state === 'confirmed') { t.state = 'lost'; t.misses++; }
    // new tracks start only from high-score detections that matched nothing
    for (const d of s2.restDets) {
      const t = { id: this.nextId++, kf: new KalmanBox(d.box, c, now), state: c.minHits <= 1 ? 'confirmed' : 'tentative', hits: 1, misses: 0, firstSeen: now, lastSeen: now, det: d, matched: true, data: {} };
      t.pred = t.kf.box();
      this.tracks.push(t);
    }
    this.tracks = this.tracks.filter((t) => (t.state === 'tentative' ? t.matched : now - t.lastSeen <= c.maxAgeMs));
    return this.tracks.filter((t) => t.state === 'confirmed' && t.matched);
  }
}
