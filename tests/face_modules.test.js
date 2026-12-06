// Unit tests for the pure face-AI modules (no browser, no models). Inputs are SYNTHETIC: these verify logic and
// wiring, not real-world recognition accuracy.   Run: node --test tests/face_modules.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { esm } = require("./arcface_loader.js");
const core = require("../public/vision-core.js");

function rng(seed) { let s = seed; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296) - 0.5; }
function unit(seed, n = 128) { const r = rng(seed), v = Float32Array.from({ length: n }, r); let s = 0; v.forEach(x => (s += x * x)); return v.map(x => x / Math.sqrt(s)); }
const noisy = (v, amount, seed) => { const r = rng(seed), o = Float32Array.from(v, x => x + r() * amount); let s = 0; o.forEach(x => (s += x * x)); return o.map(x => x / Math.sqrt(s)); };
// 5 landmarks of a frontal face = the ArcFace template scaled by size/112 and placed around (cx, cy)
async function kpsAt(cx, cy, size, extra = {}) {
  const { ARCFACE_TEMPLATE } = await esm("face-alignment.js");
  return ARCFACE_TEMPLATE.map(([x, y]) => [cx + (x - 56) * size / 112 + (extra.dx || 0), cy + (y - 56) * size / 112 + (extra.dy || 0)]);
}

/* ---------------- preprocessing ---------------- */
test("letterbox keeps aspect ratio; planar conversion supports BGR + per-channel normalisation", async () => {
  const { letterbox, rgbaToPlanar, scaledCropBox, outsideFraction } = await esm("face-preprocessing.js");
  assert.deepEqual(letterbox(1280, 720, 640), { scale: 0.5, width: 640, height: 360 });
  const px = new Uint8ClampedArray([10, 20, 30, 255, 40, 50, 60, 255]);
  const rgb = rgbaToPlanar(px, 2, { mean: 0, std: 1, order: "rgb" });
  assert.deepEqual(Array.from(rgb), [10, 40, 20, 50, 30, 60]);
  const bgr = rgbaToPlanar(px, 2, { mean: [1, 2, 3], std: [1, 2, 4], order: "bgr", scale: 1 });
  assert.deepEqual(Array.from(bgr), [29, 59, 9, 24, 1.75, 9.25]); // planes B, G, R: (v - mean) / std
  const crop = scaledCropBox([0, 0, 100, 100], 2.7, 640, 480); // near the corner: shifted inside the frame
  assert.ok(crop.x >= 0 && crop.y >= 0 && crop.x + crop.w <= 640 && crop.y + crop.h <= 480);
  assert.equal(outsideFraction([10, 10, 50, 50], 100, 100), 0);
  assert.ok(Math.abs(outsideFraction([-20, 0, 20, 40], 100, 100) - 0.5) < 1e-9);
});

/* ---------------- SCRFD decoding ---------------- */
function scrfd(size, place) {
  const o = { s: [], b: [], k: [] };
  for (const stride of [8, 16, 32]) {
    const feat = size / stride, n = feat * feat * 2;
    const sc = new Float32Array(n), bb = new Float32Array(n * 4), kp = new Float32Array(n * 10);
    for (let k = 0; k < n; k++) { const p = place(stride, k, feat); if (p) { sc[k] = p.score; bb.set(p.box, k * 4); kp.set(p.kps, k * 10); } }
    o.s.push({ data: sc, dims: [n, 1] }); o.b.push({ data: bb, dims: [n, 4] }); o.k.push({ data: kp, dims: [n, 10] });
  }
  return [...o.s, ...o.b, ...o.k].reverse();
}
test("SCRFD decode: NMS, clamping to the frame, maxFaces, NaN scores and layout validation", async () => {
  const { decodeOutputs } = await esm("face-detector.js");
  const kps = [-1, -1, 1, -1, 0, 0, -1, 1, 1, 1], at = (stride, r, c) => (r * (640 / stride) + c) * 2;
  const outs = scrfd(640, (stride, k) => {
    if (stride === 16 && k === at(16, 5, 10)) return { score: 0.9, box: [2, 2, 2, 2], kps };
    if (stride === 16 && k === at(16, 5, 10) + 1) return { score: 0.8, box: [2, 2, 2, 2], kps };   // duplicate -> NMS
    if (stride === 16 && k === at(16, 20, 30)) return { score: 0.7, box: [2, 2, 2, 2], kps };       // a second face
    if (stride === 8 && k === 0) return { score: NaN, box: [1, 1, 1, 1], kps };                    // NaN never passes
    if (stride === 32 && k === 0) return { score: 0.95, box: [3, 3, 3, 3], kps };                  // sticks out of the frame
    return null;
  });
  const dets = decodeOutputs(outs, 640, 0.5, 0.5, 0.4, { w: 1280, h: 1280 });
  assert.equal(dets.length, 3);
  for (const d of dets) assert.ok(d.box[0] >= 0 && d.box[1] >= 0 && d.box[2] <= 1280 && d.box[3] <= 1280);
  assert.equal(decodeOutputs(outs, 640, 0.5, 0.5, 0.4, { w: 1280, h: 1280 }, 1).length, 1);
  assert.throws(() => decodeOutputs([{ data: new Float32Array(4), dims: [4, 1] }], 640, 1, 0.5, 0.4), /layout/);
  const bad = scrfd(640, () => null); bad[0] = { data: new Float32Array(3), dims: [3, 10] };
  assert.throws(() => decodeOutputs(bad, 640, 1, 0.5, 0.4), /keypoint|layout/);
});

/* ---------------- alignment + quality ---------------- */
test("alignment quality: template fits, rolled face fits, implausible geometry is rejected", async () => {
  const { alignmentQuality, pitchProxy, rollDegrees, yawProxy } = await esm("face-alignment.js");
  const k = await kpsAt(300, 200, 160);
  const q = alignmentQuality(k);
  assert.ok(q.ok && q.residual < 1e-6, JSON.stringify(q));
  const th = 0.4, rot = k.map(([x, y]) => [300 + (x - 300) * Math.cos(th) - (y - 200) * Math.sin(th), 200 + (x - 300) * Math.sin(th) + (y - 200) * Math.cos(th)]);
  assert.ok(alignmentQuality(rot).residual < 1e-6);                   // similarity transform absorbs roll
  assert.ok(Math.abs(rollDegrees(rot) - 22.9) < 0.5);
  assert.ok(pitchProxy(k) < 0.01 && yawProxy(k) < 0.01);
  const swapped = [k[1], k[0], k[2], k[3], k[4]];
  assert.equal(alignmentQuality(swapped).ok, false);
  assert.equal(alignmentQuality(null).ok, false);
  const noseUp = k.map((p, i) => (i === 2 ? [p[0], p[1] - 30] : p));
  assert.ok(pitchProxy(noseUp) > 0.25);
});
test("quality assessment names every failing reason", async () => {
  const { assessQuality, pixelMetrics } = await esm("face-quality.js");
  const { FACE_CONFIG } = await esm("face-model-config.js");
  const Q = FACE_CONFIG.quality, frame = { w: 640, h: 480 }, kps = await kpsAt(320, 240, 160);
  const good = { box: [250, 170, 390, 330], score: 0.9, kps, metrics: { sharpness: 120, luma: 120, contrast: 40 } };
  assert.deepEqual(assessQuality(good, frame, Q).reasons, []);
  const why = (patch) => assessQuality({ ...good, ...patch }, frame, Q).reasons.join("|");
  assert.match(why({ box: [300, 200, 330, 240] }), /too small/);
  assert.match(why({ score: 0.3 }), /low detector score/);
  assert.match(why({ kps: null }), /no landmarks/);
  assert.match(why({ metrics: { sharpness: 5, luma: 120, contrast: 40 } }), /blurred/);
  assert.match(why({ metrics: { sharpness: 120, luma: 10, contrast: 40 } }), /too dark/);
  assert.match(why({ metrics: { sharpness: 120, luma: 250, contrast: 40 } }), /overexposed/);
  assert.match(why({ metrics: { sharpness: 120, luma: 120, contrast: 2 } }), /low contrast/);
  assert.match(why({ metrics: undefined }), /not analysed/);
  assert.match(why({ box: [-80, 170, 60, 330] }), /outside frame/);
  assert.match(why({ kps: await kpsAt(320, 240, 160, { dx: 0 }).then(k => k.map((p, i) => (i === 2 ? [p[0] + 40, p[1]] : p))) }), /facing camera|landmarks/);
  // pixelMetrics: a flat image is not sharp, noise is
  const flat = new Uint8ClampedArray(112 * 112 * 4).fill(128), noise = flat.map((_, i) => (i % 4 === 3 ? 255 : 128 + ((i * 2654435761) >>> 24) % 60 - 30));
  assert.ok(pixelMetrics(flat).sharpness < 1 && pixelMetrics(noise).sharpness > 50);
});

/* ---------------- matching ---------------- */
const model = { name: "sface", version: "v1", dim: 128 };
const enroll = (m, id, name, vec) => ({ id, name, sface: { model, quant: 127, descriptors: [m.quantize(vec)] } });
test("matching: recognised / unknown / uncertain / margin rule / quantisation", async () => {
  const m = await esm("face-matching.js"), { FACE_CONFIG } = await esm("face-model-config.js"), T = FACE_CONFIG.matching;
  const alice = unit(1, 128), bob = unit(2, 128), g = m.buildGallery([enroll(m, "a", "Alice", alice), enroll(m, "b", "Bob", bob)], "v1");
  assert.ok(m.cosine(alice, m.dequantize(m.quantize(alice))) > 0.995);
  const hit = m.identify(noisy(alice, 0.02, 9), g, T);
  assert.equal(hit.state, "RECOGNIZED"); assert.equal(hit.name, "Alice"); assert.ok(hit.margin > T.margin && hit.secondSimilarity != null);
  assert.equal(m.identify(unit(99), g, T).state, "UNKNOWN");
  const mid = Float32Array.from(alice, (x, i) => x + bob[i]); m.l2(mid);
  assert.notEqual(m.identify(mid, g, T).state, "RECOGNIZED");           // halfway between two people
  assert.equal(m.identify(alice, [], T), null);                         // empty gallery is "no answer", not "unknown"
  assert.equal(m.identify(null, g, T), null);
  assert.ok(Number.isNaN(m.cosine([1, 2], [1])));
});
test("matching: a different model version, dimension or legacy descriptor never enters the gallery", async () => {
  const m = await esm("face-matching.js");
  const good = enroll(m, "a", "Alice", unit(1, 128)), other = JSON.parse(JSON.stringify(good)); other.id = "o"; other.sface.model.version = "v0";
  const bad = { id: "x", name: "Bad", sface: { model, descriptors: [[1, 2, 3]] } };
  const legacy = { id: "l", name: "Legacy", descriptors: [new Array(128).fill(0.1)], model: { name: "face-api", dim: 128 } };
  assert.deepEqual(m.buildGallery([good, other, bad, legacy], "v1").map((x) => x.id), ["a"]);
});
test("matching: a missing model answer can never become UNKNOWN, and conflicting names are not recognised", async () => {
  const { combine } = await esm("face-matching.js");
  const unk = { state: "UNKNOWN", confidence: 0.7 }, rec = (name) => ({ state: "RECOGNIZED", name, confidence: 0.8 });
  assert.equal(combine([unk], 2).state, "UNVERIFIED");
  assert.equal(combine([unk, unk], 2).state, "UNKNOWN");
  assert.equal(combine([unk, rec("Alice")], 2).name, "Alice");
  assert.equal(combine([rec("Alice"), rec("Bob")], 2).state, "UNVERIFIED");
  assert.equal(combine([], 1), null);
});

/* ---------------- tracking ---------------- */
test("hungarian assignment is optimal (checked against brute force)", async () => {
  const { hungarian } = await esm("face-tracking.js");
  const r = rng(5);
  for (let trial = 0; trial < 40; trial++) {
    const n = 1 + (trial % 4), m = 1 + ((trial * 3) % 5), cost = Array.from({ length: n }, () => Array.from({ length: m }, () => r() + 0.5));
    const got = hungarian(cost), gotCost = got.reduce((s, [i, j]) => s + cost[i][j], 0);
    let best = Infinity;
    const k = Math.min(n, m);
    (function rec(i, used, sum, cnt) { if (i === n) { if (cnt === k) best = Math.min(best, sum); return; }
      rec(i + 1, used, sum, cnt); for (let j = 0; j < m; j++) if (!used.has(j)) { used.add(j); rec(i + 1, used, sum + cost[i][j], cnt + 1); used.delete(j); } })(0, new Set(), 0, 0);
    assert.equal(got.length, k); assert.ok(Math.abs(gotCost - best) < 1e-9, `trial ${trial}`);
  }
});
const box = (cx, cy, s = 120) => [cx - s / 2, cy - s / 2, cx + s / 2, cy + s / 2];
test("tracker: stable id while moving, id survives a short occlusion, a long gap makes a new id", async () => {
  const { FaceTracker } = await esm("face-tracking.js"), { FACE_CONFIG } = await esm("face-model-config.js");
  const tr = new FaceTracker(FACE_CONFIG.tracking);
  let t = 0, ids = new Set();
  for (let i = 0; i < 20; i++, t += 100) { const a = tr.update([{ box: box(100 + i * 12, 200), score: 0.9 }], t); for (const x of a) ids.add(x.id); }
  assert.equal(ids.size, 1);
  const id = [...ids][0];
  for (let i = 0; i < 6; i++, t += 100) assert.equal(tr.update([], t).length, 0);   // occluded 0.6 s
  const back = tr.update([{ box: box(100 + 26 * 12, 200), score: 0.9 }], t); t += 100;
  assert.equal(back.length, 1); assert.equal(back[0].id, id);
  tr.update([], t += 3000);                                                          // gone for 3 s > maxAge
  const fresh = tr.update([{ box: box(120, 200), score: 0.9 }], t += 100);
  assert.equal(fresh.length, 0);                                                     // tentative: needs minHits
  const second = tr.update([{ box: box(122, 200), score: 0.9 }], t += 100);
  assert.equal(second.length, 1); assert.notEqual(second[0].id, id);
});
test("tracker: two faces crossing keep their own ids; low-score detections rescue but never create tracks", async () => {
  const { FaceTracker } = await esm("face-tracking.js"), { FACE_CONFIG } = await esm("face-model-config.js");
  const tr = new FaceTracker(FACE_CONFIG.tracking);
  let t = 0; const idOf = {};
  for (let i = 0; i < 30; i++, t += 100) {
    const a = box(100 + i * 20, 150, 100), b = box(700 - i * 20, 190, 100);   // pass each other around i=15
    const act = tr.update([{ box: a, score: 0.9, tag: "A" }, { box: b, score: 0.9, tag: "B" }], t);
    for (const x of act) { (idOf[x.det.tag] = idOf[x.det.tag] || new Set()).add(x.id); }
  }
  assert.equal(idOf.A.size, 1); assert.equal(idOf.B.size, 1); assert.notEqual([...idOf.A][0], [...idOf.B][0]);
  const tr2 = new FaceTracker(FACE_CONFIG.tracking); t = 0;
  for (let i = 0; i < 5; i++, t += 100) tr2.update([{ box: box(300, 200), score: 0.9 }], t);
  const rescued = tr2.update([{ box: box(302, 200), score: 0.35 }], t += 100);   // low score, still matched
  assert.equal(rescued.length, 1);
  const lonely = new FaceTracker(FACE_CONFIG.tracking);
  for (let i = 0; i < 5; i++) assert.equal(lonely.update([{ box: box(300, 200), score: 0.35 }], i * 100).length, 0);
  assert.equal(lonely.tracks.length, 0);
});

/* ---------------- temporal verification ---------------- */
test("temporal: needs enough SPACED observations and consistency before confirming", async () => {
  const { TemporalVerifier } = await esm("face-temporal.js"), { FACE_CONFIG } = await esm("face-model-config.js");
  const rec = { state: "RECOGNIZED", name: "Alice", id: "a", confidence: 0.8 };
  const v = new TemporalVerifier(FACE_CONFIG.temporal);
  for (let i = 0; i < 20; i++) v.add(rec, 1000 + i * 10);                    // 20 frames within 200 ms = ONE observation
  assert.equal(v.evaluate(1300).state, "PENDING");
  v.add(rec, 1300); v.add(rec, 1600);
  const e = v.evaluate(1700); assert.equal(e.state, "RECOGNIZED"); assert.equal(e.name, "Alice");
  const mixed = new TemporalVerifier(FACE_CONFIG.temporal);                   // 3 recognised among 6 = 50% < 75%
  [rec, { state: "UNKNOWN", confidence: 0.7 }, rec, { state: "UNKNOWN", confidence: 0.7 }, rec, { state: "UNKNOWN", confidence: 0.7 }].forEach((o, i) => mixed.add(o, i * 300));
  assert.notEqual(mixed.evaluate(1800).state, "RECOGNIZED");
});
test("temporal: unknown needs more evidence, two different people never confirm, timeout -> UNCERTAIN", async () => {
  const { TemporalVerifier } = await esm("face-temporal.js"), { FACE_CONFIG } = await esm("face-model-config.js"), C = FACE_CONFIG.temporal;
  const unk = { state: "UNKNOWN", confidence: 0.8 };
  const v = new TemporalVerifier(C);
  for (let i = 0; i < 3; i++) v.add(unk, i * 300);
  assert.equal(v.evaluate(900).state, "PENDING");                             // 3 < unknownMinObservations (4)
  v.add(unk, 1200); assert.equal(v.evaluate(1300).state, "UNKNOWN");
  const split = new TemporalVerifier(C);
  ["Alice", "Bob", "Alice", "Bob", "Alice", "Bob"].forEach((n, i) => split.add({ state: "RECOGNIZED", name: n, confidence: 0.8 }, i * 300));
  assert.notEqual(split.evaluate(2000).state, "RECOGNIZED");
  const slow = new TemporalVerifier(C); slow.add({ state: "UNVERIFIED", confidence: 0.4, possible: "Alice" }, 0);
  assert.equal(slow.evaluate(C.timeoutMs + 1000).state, "UNCERTAIN");
});
test("temporal: a confirmed identity survives one odd frame but not consecutive contradictions", async () => {
  const { TemporalVerifier } = await esm("face-temporal.js"), { FACE_CONFIG } = await esm("face-model-config.js"), C = FACE_CONFIG.temporal;
  const rec = { state: "RECOGNIZED", name: "Alice", confidence: 0.8 }, v = new TemporalVerifier(C);
  for (let i = 0; i < 4; i++) v.add(rec, i * 300);
  assert.equal(v.evaluate(1300).state, "RECOGNIZED");
  v.add({ state: "UNKNOWN", confidence: 0.7 }, 1600); assert.equal(v.evaluate(1650).name, "Alice");
  v.add({ state: "RECOGNIZED", name: "Bob", confidence: 0.8 }, 1900); v.add({ state: "RECOGNIZED", name: "Bob", confidence: 0.8 }, 2200);
  assert.notEqual(v.evaluate(2300).name, "Alice");
});

/* ---------------- liveness ---------------- */
test("anti-spoof output decoding and aggregation", async () => {
  const { interpretAntispoof, softmax } = await esm("face-antispoof.js"), { AntiSpoofAggregator, LIVENESS, fuseLiveness } = await esm("face-liveness.js");
  const { FACE_CONFIG } = await esm("face-model-config.js"), C = FACE_CONFIG.antispoof;
  assert.ok(Math.abs(softmax([1, 2, 3]).reduce((a, b) => a + b) - 1) < 1e-9);
  assert.ok(interpretAntispoof([0, 8, 0], C) > 0.99); assert.ok(interpretAntispoof([8, 0, 0], C) < 0.01);
  assert.equal(interpretAntispoof([1, 2], C), null); assert.equal(interpretAntispoof([NaN, 1, 2], C), null); assert.equal(interpretAntispoof([], C), null);
  assert.ok(interpretAntispoof([5], { output: "sigmoid1" }) > 0.99);
  const agg = (ps) => { const a = new AntiSpoofAggregator(C); ps.forEach((p, i) => a.push(p, i * 100)); return a.verdict(ps.length * 100).verdict; };
  assert.equal(agg([0.95, 0.9]), LIVENESS.UNVERIFIED);                       // too few observations
  assert.equal(agg([0.95, 0.92, 0.9, 0.97]), LIVENESS.LIVE_CANDIDATE);
  assert.equal(agg([0.1, 0.2, 0.15, 0.1]), LIVENESS.SPOOF_SUSPECTED);
  assert.equal(agg([0.99, 0.99, 0.99, 0.05]), LIVENESS.UNVERIFIED);          // one attack-looking frame stops LIVE CANDIDATE
  const L = { verdict: LIVENESS.LIVE_CANDIDATE }, S = { verdict: LIVENESS.SPOOF_SUSPECTED };
  assert.equal(fuseLiveness({ challengeVerified: true, antispoof: S, pictureCue: null, policy: "challenge" }).live, false);   // CNN spoof beats a passed challenge
  assert.equal(fuseLiveness({ challengeVerified: true, antispoof: null, pictureCue: "inside tv", policy: "challenge" }).spoof, true);
  assert.equal(fuseLiveness({ challengeVerified: false, antispoof: L, pictureCue: null, policy: "challenge" }).live, false);  // default policy: challenge required
  assert.equal(fuseLiveness({ challengeVerified: false, antispoof: L, pictureCue: null, policy: "passive_or_challenge" }).live, true);
  assert.equal(fuseLiveness({ challengeVerified: true, antispoof: null, pictureCue: null, policy: "challenge" }).live, true);
});
function mpFace({ eye = 1, mouth = 0, yaw = 0 } = {}) { // 478-point MediaPipe-like mesh (pixels), only the mapped indices carry geometry
  const pts = Array.from({ length: 478 }, () => ({ x: 300, y: 300 })), cx = 300, cy = 200, s = 60;
  const set = (i, x, y) => { pts[i] = { x, y }; }, w = 0.38 * s, h = 0.14 * s * eye;
  const L = [cx - s / 2, cy], R = [cx + s / 2, cy];
  set(33, L[0] - w / 2, L[1]); set(133, L[0] + w / 2, L[1]); set(160, L[0] - w / 6, L[1] - h / 2); set(158, L[0] + w / 6, L[1] - h / 2); set(144, L[0] - w / 6, L[1] + h / 2); set(153, L[0] + w / 6, L[1] + h / 2);
  set(362, R[0] - w / 2, R[1]); set(263, R[0] + w / 2, R[1]); set(385, R[0] - w / 6, R[1] - h / 2); set(387, R[0] + w / 6, R[1] - h / 2); set(380, R[0] - w / 6, R[1] + h / 2); set(373, R[0] + w / 6, R[1] + h / 2);
  set(1, cx + yaw * s, cy + 0.55 * s); set(2, cx, cy + 0.75 * s); set(61, cx - 0.3 * s, cy + 1.15 * s); set(291, cx + 0.3 * s, cy + 1.15 * s);
  set(0, cx, cy + 1.05 * s); set(17, cx, cy + 1.17 * s + mouth * 0.33 * s); set(105, L[0], cy - 0.35 * s); set(334, R[0], cy - 0.35 * s);
  set(172, cx - 0.8 * s, cy + 0.8 * s); set(397, cx + 0.8 * s, cy + 0.8 * s); set(152, cx, cy + 1.6 * s);
  return pts;
}
test("MediaPipe adapter: mapped landmarks drive the existing blink / mouth / turn liveness cues", async () => {
  const { mediapipeTo68, createMediaPipeLandmarker } = await esm("face-liveness.js");
  assert.equal(mediapipeTo68([]), null);
  const rng2 = () => 0; // fixed challenge order: blink, mouth, turn_left (shuffle of [blink,mouth,turn_left,turn_right] with random()=0)
  const lv = new core.Liveness(rng2), seq = lv.challenge.slice();
  let t = 0; const feed = (o, n = 1) => { for (let i = 0; i < n; i++, t += 100) lv.update(mediapipeTo68(mpFace(o)), t); };
  feed({}, 10);
  for (const cue of seq) {
    if (cue === "blink") { feed({ eye: 0.2 }, 2); feed({}, 3); }
    else if (cue === "mouth") { feed({ mouth: 1 }, 2); feed({}, 3); }
    else if (cue === "turn_left") { feed({ yaw: -0.4 }, 2); feed({}, 3); }
    else { feed({ yaw: 0.4 }, 2); feed({}, 3); }
  }
  assert.equal(lv.verified(t), true, "all three prompted cues should verify from MediaPipe-derived landmarks");
  assert.equal(lv.verified(t + 1300), false, "stale landmarks must invalidate a previous live pass");
  assert.equal(lv.challengeIndex, 0, "stale landmarks must require a fresh action challenge");
  const timed = new core.Liveness(rng2);
  for (let i = 0; i < 10; i++) timed.update(mediapipeTo68(mpFace()), i * 100);
  const oldPrompt = timed.prompt();
  timed.update(mediapipeTo68(mpFace()), 21000);
  assert.equal(timed.challengeIndex, 0, "an expired partial challenge must restart");
  assert.ok(timed.prompt(), "a fresh prompt must be issued after timeout");
  assert.equal(timed.verified(21000), false);
  const still = new core.Liveness(rng2); for (let i = 0; i < 300; i++) still.update(mediapipeTo68(mpFace()), i * 100);
  assert.equal(still.verified(30000), false);                                 // a motionless face is never live
  const lm = await createMediaPipeLandmarker({}, async () => ({ detectForVideo: () => ({ faceLandmarks: [mpFace().map((p) => ({ x: p.x / 640, y: p.y / 480 }))] }), close() {} }));
  const src = { videoWidth: 640, videoHeight: 480 };
  assert.ok(lm.landmarksFor(src, [250, 150, 350, 330], 1000));                // track box overlaps the face
  assert.equal(lm.landmarksFor(src, [0, 0, 40, 40], 1100), null);             // a different place: no match
  assert.equal(await createMediaPipeLandmarker({}, async () => { throw new Error("offline"); }), null); // load failure -> null, never a crash
});

/* ---------------- decision engine (spec cases A-E) ---------------- */
test("decision engine implements Cases A-E", async () => {
  const { decideFace, FACE_STATE: F, FACE_EVENT: E, HealthMonitor, multipleFacesEvent } = await esm("face-alert-engine.js");
  const clear = { clear: true, reasons: [] }, live = { live: true, spoof: false, reasons: [] }, notLive = { live: false, spoof: false, reasons: [] };
  const rec = { state: "RECOGNIZED", name: "Alice", confidence: 0.8, count: 3 }, unk = { state: "UNKNOWN", confidence: 0.7, count: 4 };
  let d = decideFace({ quality: clear, temporal: rec, liveness: live, mask: { state: "NO_MASK" } });          // A
  assert.equal(d.state, F.RECOGNIZED); assert.equal(d.event, E.KNOWN_PERSON); assert.deepEqual(d.alerts, []); assert.equal(d.name, "Alice");
  d = decideFace({ quality: clear, temporal: unk, liveness: live, mask: { state: "NO_MASK" } });              // B
  assert.equal(d.state, F.UNKNOWN); assert.deepEqual(d.alerts, ["unknown_no_mask"]);
  assert.deepEqual(decideFace({ quality: clear, temporal: unk, liveness: live, mask: { state: "MASK" } }).alerts, ["unknown_person"]);
  assert.deepEqual(decideFace({ quality: clear, temporal: unk, liveness: notLive }).alerts, []);              // no liveness -> no alert
  d = decideFace({ quality: { clear: false, reasons: ["blurred"] }, temporal: unk, liveness: live });         // C
  assert.equal(d.state, F.NOT_CLEAR); assert.deepEqual(d.alerts, []);
  assert.equal(decideFace({ quality: clear, temporal: { state: "UNCERTAIN", count: 5 }, liveness: live }).event, E.RECOGNITION_UNCERTAIN);
  assert.equal(decideFace({ quality: clear, temporal: { state: "PENDING", count: 1 }, liveness: live }).state, F.UNVERIFIED);
  d = decideFace({ quality: clear, temporal: rec, liveness: { live: false, spoof: true, reasons: ["x"] } });  // D
  assert.equal(d.state, F.SPOOF); assert.equal(d.name, null); assert.deepEqual(d.alerts, ["spoof_suspected"]);
  d = decideFace({ health: "model_failure", quality: clear, temporal: unk, liveness: live });                  // E
  assert.equal(d.state, F.AI_UNAVAILABLE); assert.equal(d.event, E.MODEL_FAILURE); assert.deepEqual(d.alerts, []);
  assert.equal(decideFace({ health: "camera_failure", quality: clear, temporal: unk, liveness: live }).state, F.CAMERA_ERROR);
  const h = new HealthMonitor(3);
  assert.equal(h.failure(), null); assert.equal(h.failure(), null); assert.deepEqual(h.failure(), { from: "ok", to: "model_failure" });
  assert.equal(h.failure(), null);                                                                             // reported once, not repeatedly
  assert.deepEqual(h.success(), { from: "model_failure", to: "ok" });
  assert.equal(multipleFacesEvent([{ state: F.RECOGNIZED }, { state: F.UNKNOWN }]).count, 2);
  assert.equal(multipleFacesEvent([{ state: F.RECOGNIZED }, { state: F.NOT_CLEAR }]), null);
});

test("ROI helpers: padded union, clamped + rounded outward, null when it would cover most of the frame", async () => {
  const { computeRoi, sanitizeRoi, shiftDetections } = await esm("face-preprocessing.js");
  const cfg = { padding: 0.5, minSide: 160, maxAreaFraction: 0.6 };
  const r = computeRoi([[300, 200, 380, 300]], 640, 480, cfg);        // one 80x100 face
  assert.deepEqual(r, { x: 250, y: 150, w: 180, h: 200 });            // pad = 0.5 x the larger side (100) = 50 px each side
  assert.ok(r.x <= 300 && r.y <= 200 && r.x + r.w >= 380 && r.y + r.h >= 300, "ROI always contains the face");
  const edge = computeRoi([[0, 0, 60, 60]], 640, 480, cfg);            // face in the corner: clamped inside the frame
  assert.ok(edge.x === 0 && edge.y === 0 && edge.w >= 60 && edge.x + edge.w <= 640 && edge.y + edge.h <= 480, JSON.stringify(edge));
  const tiny = computeRoi([[300, 200, 320, 220]], 640, 480, cfg);      // tiny face: minSide keeps a usable crop
  assert.ok(tiny.w >= 160 && tiny.h >= 160, JSON.stringify(tiny));
  const two = computeRoi([[20, 20, 100, 120], [520, 340, 600, 440]], 640, 480, cfg);   // far-apart faces: union is the whole frame
  assert.equal(two, null);
  assert.equal(computeRoi([], 640, 480, cfg), null);
  assert.equal(computeRoi([[NaN, 0, 10, 10]], 640, 480, cfg), null);
  assert.equal(computeRoi([[1, 1, 5, 5]], 0, 0, cfg), null);
  assert.deepEqual(sanitizeRoi({ x: -5.4, y: 10.2, w: 100.1, h: 50 }, 640, 480), { x: 0, y: 10, w: 95, h: 51 });   // clamped at 0, right edge ceil(94.7) = 95, bottom ceil(60.2) - floor(10.2) = 51
  assert.equal(sanitizeRoi({ x: 0, y: 0, w: 10, h: 10 }, 640, 480), null);   // below the minimum side
  assert.equal(sanitizeRoi({ x: 0, y: 0, w: Infinity, h: 100 }, 640, 480), null);
  const d = shiftDetections([{ box: [1, 2, 3, 4], score: 0.9, kps: [[5, 6], [7, 8]] }, { box: [0, 0, 1, 1], score: 0.5, kps: null }], 100, 50);
  assert.deepEqual(d[0].box, [101, 52, 103, 54]); assert.deepEqual(d[0].kps, [[105, 56], [107, 58]]); assert.equal(d[1].kps, null); assert.equal(d[0].score, 0.9);
});
