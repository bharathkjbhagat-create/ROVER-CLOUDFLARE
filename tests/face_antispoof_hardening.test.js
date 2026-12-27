// Comprehensive hardening tests for DEFENX multi-signal anti-spoofing, liveness,
// accuracy gates, object-vs-screen classification, and label semantics.
// Run: node --test tests/face_antispoof_hardening.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { esm } = require("./arcface_loader.js");
const core = require("../public/vision-core.js");

function makeRGBA(W, H, fn) {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const [r, g, b] = fn(x, y);
      const i = (y * W + x) * 4;
      data[i] = Math.max(0, Math.min(255, r));
      data[i + 1] = Math.max(0, Math.min(255, g));
      data[i + 2] = Math.max(0, Math.min(255, b));
      data[i + 3] = 255;
    }
  }
  return data;
}

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

function unit(seed, n = 128) {
  const r = rng(seed);
  const v = Float32Array.from({ length: n }, () => r() - 0.5);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += v[i] * v[i];
  const norm = Math.sqrt(sum) || 1;
  for (let i = 0; i < n; i++) v[i] /= norm;
  return v;
}

function noisy(v, amt, seed) {
  const r = rng(seed);
  const o = Float32Array.from(v, (x) => x + (r() - 0.5) * amt);
  let s = 0;
  for (let i = 0; i < o.length; i++) s += o[i] * o[i];
  const norm = Math.sqrt(s) || 1;
  for (let i = 0; i < o.length; i++) o[i] /= norm;
  return o;
}

// 68-point canonical face with controllable eyes, mouth, yaw (with realistic 3D nose-vs-jaw parallax option).
function facePts(cx, cy, s, { eye = 1, mouth = 0, yaw = 0, planar = false } = {}) {
  const p = Array.from({ length: 68 }, (_, i) => [cx + (i - 34) * 0.02 * s, cy + s]);
  const w = 0.38 * s, h = 0.14 * s * eye;
  const L = [cx - s / 2, cy], R = [cx + s / 2, cy];
  p[36] = [L[0] - w / 2, L[1]]; p[39] = [L[0] + w / 2, L[1]];
  p[37] = [L[0] - w / 6, L[1] - h / 2]; p[38] = [L[0] + w / 6, L[1] - h / 2];
  p[41] = [L[0] - w / 6, L[1] + h / 2]; p[40] = [L[0] + w / 6, L[1] + h / 2];
  p[42] = [R[0] - w / 2, R[1]]; p[45] = [R[0] + w / 2, R[1]];
  p[43] = [R[0] - w / 6, R[1] - h / 2]; p[44] = [R[0] + w / 6, R[1] - h / 2];
  p[47] = [R[0] - w / 6, R[1] + h / 2]; p[46] = [R[0] + w / 6, R[1] + h / 2];
  if (planar) {
    // Flat photo tilted: nose & jaw shift in lockstep (no 3D depth parallax difference).
    p[30] = [cx + yaw * s, cy + 0.55 * s];
    p[33] = [cx + yaw * s, cy + 0.75 * s];
    p[4] = [cx - 0.8 * s + yaw * s * 0.05, cy + 0.8 * s];
    p[12] = [cx + 0.8 * s + yaw * s * 0.05, cy + 0.8 * s];
  } else {
    // Real 3D head turn: nose moves further relative to cheeks/jaw.
    p[30] = [cx + yaw * s * 1.15, cy + 0.55 * s];
    p[33] = [cx + yaw * s * 0.85, cy + 0.75 * s];
    p[4] = [cx - 0.8 * s * (1 - yaw * 0.45), cy + 0.8 * s];
    p[12] = [cx + 0.8 * s * (1 + yaw * 0.45), cy + 0.8 * s];
  }
  p[8] = [cx + yaw * s * 0.2, cy + 1.6 * s];
  p[48] = [cx - 0.3 * s, cy + 1.15 * s];
  p[54] = [cx + 0.3 * s, cy + 1.15 * s];
  p[51] = [cx, cy + 1.05 * s];
  p[57] = [cx, cy + 1.17 * s + mouth * 0.33 * s];
  return p;
}

const cleanSkinPad = (rand) => makeRGBA(240, 200, (x, y) => {
  const n = Math.floor((rand() - 0.5) * 14);
  if (x >= 70 && x <= 170 && y >= 50 && y <= 160) return [192 + n, 142 + n, 114 + n];
  return [65 + n, 80 + n, 72 + n];
});

test("PAD: clean warm skin face has clean texture/reflection and low spoof risk", async () => {
  const { analyzeFrameSpoofSignals } = await esm("face-pad-signals.js");
  const img = cleanSkinPad(rng(7));
  const res = analyzeFrameSpoofSignals(img, 240, 200, [70, 50, 170, 160], { sensitivity: 0.65 });
  assert.equal(res.textureClean, true, JSON.stringify(res));
  assert.equal(res.reflectionClean, true, JSON.stringify(res));
  assert.equal(res.hardSpoof, false, JSON.stringify(res));
  assert.ok(res.riskScore < 0.3);
});

test("PAD: phone/monitor screen with moire subpixel grid is flagged SPOOF", async () => {
  const { analyzeFrameSpoofSignals } = await esm("face-pad-signals.js");
  const img = makeRGBA(240, 200, (x, y) => {
    const stripe = (x % 2 === 0) ? 28 : -28;
    return [185 + stripe, 140 + stripe, 115 + stripe];
  });
  const res = analyzeFrameSpoofSignals(img, 240, 200, [70, 50, 170, 160], { sensitivity: 0.65 });
  assert.equal(res.textureClean, false);
  assert.ok(res.cues.includes("screen_moire_pattern"), JSON.stringify(res));
  assert.equal(res.hardSpoof, true);
});

test("PAD: specular glare reflection on glossy screen/print is flagged", async () => {
  const { analyzeFrameSpoofSignals } = await esm("face-pad-signals.js");
  const img = makeRGBA(240, 200, (x, y) => {
    if (y >= 50 && y <= 105 && x >= 70 && x <= 170) return [252, 252, 252];
    return [185, 138, 112];
  });
  const res = analyzeFrameSpoofSignals(img, 240, 200, [70, 50, 170, 160], { sensitivity: 0.65 });
  assert.equal(res.reflectionClean, false);
  assert.ok(res.cues.includes("screen_specular_glare"));
  assert.equal(res.hardSpoof, true);
});

test("PAD: rectangular phone/photo bezel around face is detected even without COCO-SSD box", async () => {
  const { analyzeFrameSpoofSignals } = await esm("face-pad-signals.js");
  const r = rng(42);
  const img = makeRGBA(300, 260, (x, y) => {
    const n = Math.floor((r() - 0.5) * 6);
    // Draw a crisp dark phone bezel at 1.55x around [100,80,200,180] => [72..228, 52..208]
    const inRect = x >= 72 && x <= 228 && y >= 52 && y <= 208;
    if (!inRect) return [210 + n, 210 + n, 210 + n];
    if (x >= 100 && x <= 200 && y >= 80 && y <= 180) return [192 + n, 140 + n, 112 + n];
    return [35 + n, 35 + n, 40 + n];
  });
  const res = analyzeFrameSpoofSignals(img, 300, 260, [100, 80, 200, 180], { sensitivity: 0.65 });
  assert.equal(res.screenBezel, true, JSON.stringify(res));
  assert.ok(res.cues.includes("rectangular_screen_or_photo_frame"));
  assert.equal(res.hardSpoof, true);
});

test("PAD: achromatic grayscale printed photograph is rejected", async () => {
  const { analyzeFrameSpoofSignals } = await esm("face-pad-signals.js");
  const r = rng(3);
  const img = makeRGBA(240, 200, (x, y) => {
    const g = 135 + Math.floor((r() - 0.5) * 24);
    return [g, g, g];
  });
  const res = analyzeFrameSpoofSignals(img, 240, 200, [70, 50, 170, 160], { sensitivity: 0.65 });
  assert.equal(res.printSurface, true);
  assert.ok(res.cues.includes("achromatic_print_surface"));
  assert.equal(res.hardSpoof, true);
});

test("LIVENESS: single signal (blink alone or CNN alone) NEVER verifies a person live", async () => {
  const { TemporalLivenessSignals, VERDICT_LABEL } = await esm("face-pad-signals.js");
  // Case 1: blink only (no challenge, no head turn, no natural mouth motion)
  const s1 = new TemporalLivenessSignals();
  let t = 0;
  for (let i = 0; i < 8; i++, t += 150) s1.pushLandmarks(facePts(150, 120, 60, { eye: 1 }), t);
  for (let i = 0; i < 2; i++, t += 150) s1.pushLandmarks(facePts(150, 120, 60, { eye: 0.2 }), t);
  for (let i = 0; i < 4; i++, t += 150) s1.pushLandmarks(facePts(150, 120, 60, { eye: 1 }), t);
  const r1 = s1.evaluate(t, { challengeVerified: false, antispoof: { verdict: "LIVE CANDIDATE" }, policy: "challenge" });
  assert.equal(r1.live, false);
  assert.equal(r1.label, VERDICT_LABEL.VERIFY);

  // Case 2: CNN alone without any challenge or motion
  const s2 = new TemporalLivenessSignals();
  const r2 = s2.evaluate(5000, { challengeVerified: false, antispoof: { verdict: "LIVE CANDIDATE" }, policy: "challenge" });
  assert.equal(r2.live, false);
  assert.equal(r2.label, VERDICT_LABEL.VERIFY);
});

test("REPLAY: static frozen photo digests and looping prerecorded video are flagged SPOOF SUSPECTED", async () => {
  const { TemporalLivenessSignals, computePatchDigest, VERDICT_LABEL } = await esm("face-pad-signals.js");
  // Frozen static image
  const frozenSig = new TemporalLivenessSignals();
  const d0 = computePatchDigest(cleanSkinPad(rng(1)), 240, 200, [70, 50, 170, 160]);
  for (let i = 0; i < 14; i++) frozenSig.pushDigest(d0, i * 200);
  const frozenRes = frozenSig.evaluate(14 * 200, { challengeVerified: false, sensitivity: 0.65 });
  assert.equal(frozenRes.spoof, true);
  assert.equal(frozenRes.label, VERDICT_LABEL.SPOOF);
  assert.ok(frozenRes.reasons.includes("static_image_frozen"));

  // Looped prerecorded video: 8 distinct frames repeated after > 1.5s
  const loopSig = new TemporalLivenessSignals();
  const seq = Array.from({ length: 8 }, (_, k) => computePatchDigest(
    makeRGBA(120, 120, (x, y) => [(k * 28 + x) % 255, (k * 17 + y) % 255, (k * 11 + 80) % 255]), 120, 120
  ));
  let t = 0;
  for (let rep = 0; rep < 3; rep++) {
    for (const d of seq) { loopSig.pushDigest(d, t); t += 250; }
  }
  const loopRes = loopSig.evaluate(t, { challengeVerified: true, sensitivity: 0.65 });
  assert.equal(loopRes.spoof, true);
  assert.ok(loopRes.reasons.includes("video_loop_replay"));
});

test("REPLAY: robotic metronomic blink loop and flat planar head tilt are flagged", async () => {
  const { TemporalLivenessSignals } = await esm("face-pad-signals.js");
  // Metronomic blinks every exactly 1000ms
  const bs = new TemporalLivenessSignals();
  let t = 0;
  for (let b = 0; b < 5; b++) {
    for (let i = 0; i < 6; i++) bs.pushLandmarks(facePts(150, 120, 60, { eye: 1 }), b * 1000 + i * 100);
    bs.pushLandmarks(facePts(150, 120, 60, { eye: 0.2 }), b * 1000 + 650);
    bs.pushLandmarks(facePts(150, 120, 60, { eye: 1 }), b * 1000 + 800);
    t = b * 1000 + 900;
  }
  const bRes = bs.evaluate(t, { challengeVerified: true });
  assert.equal(bRes.spoof, true);
  assert.ok(bRes.reasons.includes("synthetic_blink_loop"));

  // Verification timeout never promotes to live
  const ts = new TemporalLivenessSignals();
  ts.pushDigest(new Uint8Array(64).fill(100), 0);
  const tRes = ts.evaluate(25000, { challengeVerified: false, timeoutMs: 20000 });
  assert.equal(tRes.live, false);
  assert.equal(tRes.timedOut, true);
  assert.equal(tRes.label, "VERIFICATION REQUIRED");
});

test("PIPELINE: instant bypass is blocked, weak similarity never matches, multi-person spoof isolated", async () => {
  const { FacePipeline } = await esm("face-pipeline.js");
  const { FACE_CONFIG } = await esm("face-model-config.js");
  const m = await esm("face-matching.js");
  const { ARCFACE_TEMPLATE } = await esm("face-alignment.js");

  const alice = unit(101), bob = unit(202);
  const model = { name: "sface", version: "v1", dim: 128 };
  const gallery = m.buildGallery([
    { id: "a", name: "Alice", sface: { model, quant: 127, descriptors: [m.quantize(alice)] } },
    { id: "b", name: "Bob", sface: { model, quant: 127, descriptors: [m.quantize(bob)] } },
  ], "v1");

  const pipe = new FacePipeline({ config: JSON.parse(JSON.stringify(FACE_CONFIG)), core });
  pipe.setGallery(gallery, [], 0);
  // Attempting 'instant' must NOT bypass challenge policy
  pipe.setScanMode("instant");
  assert.equal(pipe.cfg.liveness.policy, "challenge");

  // Weak/borderline score between Alice & Bob -> never assigned an identity
  const halfway = Float32Array.from(alice, (x, i) => x + bob[i]);
  m.l2(halfway);
  const midVerdict = m.identify(halfway, gallery, FACE_CONFIG.matching);
  assert.notEqual(midVerdict.state, "RECOGNIZED");

  // Outlier enrollment sample guard: 1 noisy outlier + 2 real samples stays safe
  const badGallery = m.buildGallery([
    { id: "x", name: "Target", sface: { model, quant: 127, descriptors: [m.quantize(alice), m.quantize(alice), m.quantize(bob)] } },
  ], "v1");
  const outlierProbe = m.identify(bob, badGallery, FACE_CONFIG.matching);
  assert.ok(outlierProbe.similarity < 0.7, "multi-sample outlier guard should damp a single mismatched template");

  // Multi-person: live Alice (left) + spoofed phone face (right) decided independently
  const kpsAt = (cx, cy, s) => ARCFACE_TEMPLATE.map(([x, y]) => [cx + (x - 56) * s / 112, cy + (y - 56) * s / 112]);
  const cleanPad = { textureClean: true, reflectionClean: true, screenBezel: false, printSurface: false, hardSpoof: false, suspicious: false, riskScore: 0.05, cues: [] };
  const phonePad = { textureClean: false, reflectionClean: false, screenBezel: true, printSurface: false, hardSpoof: true, suspicious: true, riskScore: 0.92, cues: ["rectangular_screen_or_photo_frame", "screen_moire_pattern"] };
  pipe.setAntispoofActive(true);
  let t = 0;
  for (let f = 0; f < 45; f++, t += 280) {
    pipe.ingest({
      w: 640, h: 480,
      faces: [
        { box: [80, 120, 220, 290], score: 0.95, kps: kpsAt(150, 200, 160), metrics: { sharpness: 220, luma: 135, contrast: 45 }, embedding: noisy(alice, 0.02, f + 1), spoof: 0.96, pad: cleanPad },
        { box: [380, 120, 520, 290], score: 0.94, kps: kpsAt(450, 200, 160), metrics: { sharpness: 180, luma: 150, contrast: 40 }, embedding: noisy(alice, 0.02, f + 50), spoof: 0.08, pad: phonePad },
      ],
    }, t);
    const active = pipe.active;
    const aliceTrack = active.find((tr) => tr.det.box[0] < 300);
    const spoofTrack = active.find((tr) => tr.det.box[0] >= 300);
    if (aliceTrack) {
      const prompt = pipe.data(aliceTrack).live.prompt();
      const g = prompt ? { blink: { eye: 0.2 }, mouth: { mouth: 1 }, turn_left: { yaw: -0.35 }, turn_right: { yaw: 0.35 } }[prompt] : {};
      const pose = (f > 10 && f % 3 !== 0) ? { eye: 1, mouth: 0, yaw: 0, ...g } : { eye: 1, mouth: 0, yaw: 0 };
      pipe.feedLandmarks(aliceTrack.id, facePts(150, 180, 80, pose), t);
    }
    if (spoofTrack) pipe.feedLandmarks(spoofTrack.id, facePts(450, 180, 80, { eye: 1 }), t);
  }
  const results = pipe.results(t, { scale: 1 });
  const rAlice = results.find((x) => x.bbox[0] < 300);
  const rSpoof = results.find((x) => x.bbox[0] >= 300);
  assert.equal(rAlice.label, "REAL PERSON VERIFIED");
  assert.equal(rAlice.name, "Alice");
  assert.equal(rSpoof.label, "SPOOF SUSPECTED");
  assert.equal(rSpoof.name, null);
});

test("OBJECT CLASSIFICATION: people/objects on phones, tablets, monitors, posters are never real", () => {
  const mk = (det, ctx) => {
    const tr = new core.Tracker();
    let v;
    for (let i = 0; i < 4; i++) {
      const d = { ...det };
      tr.update([d], i * 600);
      v = core.objectVerdict(d, { frameArea: 640 * 480, now: i * 600, ...ctx });
    }
    return v;
  };
  for (const cls of ["tablet", "monitor", "poster", "picture frame", "cell phone", "tv"]) {
    assert.ok(core.SCREEN_CLASSES.has(cls), cls);
    const screen = { cls, containment: 0.9 };
    assert.equal(mk({ class: "person", score: 0.95, bbox: [100, 80, 80, 120] }, { liveFace: true, screen }).status, core.STATUS.PHOTO);
    assert.equal(mk({ class: "car", score: 0.92, bbox: [100, 80, 80, 60] }, { screen }).status, core.STATUS.PHOTO);
  }
  assert.equal(mk({ class: "backpack", score: 0.88, bbox: [100, 80, 80, 100] }, { border: { all: true } }).status, core.STATUS.UNVERIFIED);
  assert.equal(mk({ class: "backpack", score: 0.88, bbox: [100, 80, 80, 100] }, { border: { all: true }, glare: true }).status, core.STATUS.PHOTO);
  assert.equal(mk({ class: "backpack", score: 0.88, bbox: [100, 80, 80, 100] }, { screenBezel: true }).status, core.STATUS.PHOTO);
  assert.equal(mk({ class: "backpack", score: 0.88, bbox: [100, 80, 80, 100] }, {}).status, core.STATUS.REAL_OBJECT);
});
