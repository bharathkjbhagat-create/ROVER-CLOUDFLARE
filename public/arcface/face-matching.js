// Identity matching: cosine similarity on L2-normalised SFace embeddings. Pure functions (no DOM, no models).
// SFace embeddings and the legacy face-api or historic ArcFace descriptors are different feature spaces and are NEVER compared with
// each other: every enrolled profile is matched by exactly one model (see buildGallery / combine).
export const EMBEDDING_DIM = 128;
export const QUANT = 127; // stored as int8 (value * 127) to keep encrypted records small

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function l2(v) {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  const n = Math.sqrt(s) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}
export const quantize = (embedding) => Array.from(embedding, (v) => clamp(Math.round(v * QUANT), -QUANT, QUANT));
export const dequantize = (ints) => l2(Float32Array.from(ints, (v) => v / QUANT));

// Cosine similarity of arbitrary vectors (a unit-norm fast path is not assumed).
export function cosine(a, b) {
  if (!a || !b || a.length !== b.length || !a.length) return NaN;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  const d = Math.sqrt(na) * Math.sqrt(nb);
  return d > 0 ? dot / d : NaN;
}

// enrollments: records from GET /api/face-enrollments. version: running model version (null = accept any).
// Only profiles whose SFace block has the SAME model name, dimension and version enter the gallery.
export function buildGallery(enrollments, version = null) {
  const out = [];
  for (const e of enrollments || []) {
    const a = e && e.sface;
    if (!a || !a.model || a.model.name !== 'sface' || a.model.dim !== EMBEDDING_DIM || !Array.isArray(a.descriptors)) continue;
    if (version && a.model.version !== version) continue; // other model version = different feature space
    const samples = a.descriptors.filter((d) => Array.isArray(d) && d.length === EMBEDDING_DIM).map(dequantize);
    if (samples.length) out.push({ id: e.id, name: e.name, samples });
  }
  return out;
}

// One embedding against the gallery. Returns null for an empty gallery (a missing answer is never "unknown").
// RECOGNIZED needs similarity >= match AND a lead of >= margin over the best *different* person.
export function identify(embedding, gallery, T) {
  if (!gallery || !gallery.length || !embedding || embedding.length !== EMBEDDING_DIM) return null;
  for (let i = 0; i < embedding.length; i++) if (!Number.isFinite(embedding[i])) return null;
  const rows = [];
  for (const g of gallery) {
    let bestS = -Infinity, sumS = 0, n = 0;
    for (const x of g.samples) {
      const c = cosine(embedding, x);
      if (Number.isFinite(c)) { if (c > bestS) bestS = c; sumS += c; n++; }
    }
    // Guard against one noisy enrollment outlier causing a false accept across multi-sample profiles.
    if (n > 0) {
      const meanS = sumS / n;
      const s = n >= 2 ? Math.min(bestS, meanS + 0.16) : bestS;
      rows.push({ g, s, best: bestS, mean: meanS });
    }
  }
  if (!rows.length) return null;
  rows.sort((a, b) => b.s - a.s);
  const best = rows[0], other = rows.find((r) => r.g.name !== best.g.name);
  const margin = other ? best.s - other.s : 1;
  const base = { similarity: best.s, secondSimilarity: other ? other.s : null, margin, model: 'sface' };
  if (best.s >= T.match && margin >= T.margin) {
    return { ...base, state: 'RECOGNIZED', name: best.g.name, id: best.g.id, confidence: clamp((best.s - T.unknown) / (0.8 - T.unknown), 0, 1) };
  }
  if (best.s < T.unknown) return { ...base, state: 'UNKNOWN', name: null, confidence: clamp(0.5 + (T.unknown - best.s) * 2, 0.5, 0.99) };
  return { ...base, state: 'UNVERIFIED', name: null, confidence: 0.4, possible: best.g.name };
}

// Merge verdicts from independent galleries (ArcFace profiles + not-yet-migrated legacy profiles are different
// people sets). expected = number of galleries that SHOULD have answered. A missing answer can never become UNKNOWN.
export function combine(parts, expected) {
  const got = (parts || []).filter(Boolean);
  if (!got.length) return null;
  const hits = got.filter((p) => p.state === 'RECOGNIZED');
  if (hits.length > 1 && new Set(hits.map((h) => h.name)).size > 1) return { state: 'UNVERIFIED', name: null, confidence: 0.4, possible: undefined, conflict: true };
  if (hits.length) return hits.sort((a, b) => b.confidence - a.confidence)[0];
  if (got.length >= expected && got.every((p) => p.state === 'UNKNOWN')) return got.reduce((a, b) => (b.confidence < a.confidence ? b : a));
  const maybe = got.find((p) => p.possible);
  return { state: 'UNVERIFIED', name: null, confidence: 0.4, possible: maybe ? maybe.possible : undefined };
}
