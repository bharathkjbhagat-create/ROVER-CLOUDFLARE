// Temporal verification: a face is only RECOGNIZED / UNKNOWN once enough independent, consistent observations have
// been collected for its track. Two frames 40 ms apart are almost the same evidence, so observations closer than
// minSpacingMs do not count twice. All parameters come from FACE_CONFIG.temporal.

export const TEMPORAL = { RECOGNIZED: 'RECOGNIZED', UNKNOWN: 'UNKNOWN', PENDING: 'PENDING', UNCERTAIN: 'UNCERTAIN' };

export class TemporalVerifier {
  constructor(cfg) { this.cfg = cfg; this.reset(); }

  reset() { this.obs = []; this.firstAt = null; this.lastCountedAt = -Infinity; this.confirmed = null; this.recent = []; }

  // obs: {state:'RECOGNIZED'|'UNKNOWN'|'UNVERIFIED', name?, id?, confidence}. Returns true when it was counted.
  add(obs, now) {
    if (!obs || !obs.state) return false;
    if (this.firstAt === null) this.firstAt = now;
    this.recent.push({ state: obs.state, name: obs.name || null }); // every observation feeds the contradiction check
    if (this.recent.length > this.cfg.switchObservations) this.recent.shift();
    if (now - this.lastCountedAt < this.cfg.minSpacingMs) return false;
    this.lastCountedAt = now;
    this.obs.push({ t: now, state: obs.state, name: obs.name || null, id: obs.id || null, confidence: obs.confidence || 0 });
    return true;
  }

  // Number of counted observations still inside the window.
  count(now) { return this.obs.filter((o) => now - o.t <= this.cfg.maxObservationAgeMs).length; }

  evaluate(now) {
    const c = this.cfg;
    this.obs = this.obs.filter((o) => now - o.t <= c.maxObservationAgeMs);
    // A confirmed verdict stays until `switchObservations` consecutive contradicting observations arrive
    // (identity-switch prevention: one odd frame must not relabel a person).
    if (this.confirmed) {
      const k = c.switchObservations, tail = this.recent.slice(-k);
      const contradicts = (r) => (this.confirmed.state === TEMPORAL.RECOGNIZED ? !(r.state === 'RECOGNIZED' && r.name === this.confirmed.name) && r.state !== 'UNVERIFIED' : r.state === 'RECOGNIZED');
      if (tail.length >= k && tail.every(contradicts)) { this.reset(); this.firstAt = now; }
      else return { ...this.confirmed, count: this.obs.length, needed: 0 };
    }
    const total = this.obs.length;
    const rec = new Map();
    let unknown = 0;
    for (const o of this.obs) {
      if (o.state === 'RECOGNIZED') { const e = rec.get(o.name) || { n: 0, conf: 0, id: o.id }; e.n++; e.conf += o.confidence; rec.set(o.name, e); }
      else if (o.state === 'UNKNOWN') unknown++;
    }
    let top = null;
    for (const [name, e] of rec) if (!top || e.n > top.n) top = { name, ...e };
    const needed = Math.max(0, c.minObservations - (top ? top.n : 0));
    if (top && top.n >= c.minObservations && top.n / total >= c.consistency && rec.size === 1) {
      this.confirmed = { state: TEMPORAL.RECOGNIZED, name: top.name, id: top.id, confidence: top.conf / top.n, confirmedAt: now };
      return { ...this.confirmed, count: total, needed: 0 };
    }
    if (unknown >= c.unknownMinObservations && unknown / total >= c.consistency && rec.size === 0) {
      const conf = this.obs.filter((o) => o.state === 'UNKNOWN').reduce((s, o) => s + o.confidence, 0) / unknown;
      this.confirmed = { state: TEMPORAL.UNKNOWN, name: null, id: null, confidence: conf, confirmedAt: now };
      return { ...this.confirmed, count: total, needed: 0 };
    }
    const waited = this.firstAt === null ? 0 : now - this.firstAt;
    const possible = top ? top.name : null;
    if (waited > c.timeoutMs) return { state: TEMPORAL.UNCERTAIN, name: null, id: null, confidence: 0, count: total, needed, possible };
    return { state: TEMPORAL.PENDING, name: null, id: null, confidence: 0, count: total, needed, possible };
  }
}
