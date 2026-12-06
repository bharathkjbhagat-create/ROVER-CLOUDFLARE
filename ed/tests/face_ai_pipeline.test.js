"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

// Load all DEFENX Face AI modules into globalThis so cross-module wiring works identically to browser
const cfg = require("../public/js/face-model-config.js");
const prep = require("../public/js/face-preprocessing.js");
const det = require("../public/js/face-detector.js");
const align = require("../public/js/face-alignment.js");
const quality = require("../public/js/face-quality.js");
const arcface = require("../public/js/arcface-engine.js");
const matching = require("../public/js/face-matching.js");
const tracking = require("../public/js/face-tracking.js");
const temporal = require("../public/js/face-temporal.js");
const liveness = require("../public/js/face-liveness.js");
const alerts = require("../public/js/face-alert-engine.js");
const runtimeMod = require("../public/js/face-ai-runtime.js");
const visionCore = require("../public/vision-core.js");

Object.assign(globalThis, {
  DEFENX_FACE_CONFIG: cfg,
  DEFENX_FACE_PREPROCESSING: prep,
  DEFENX_FACE_DETECTOR: det,
  DEFENX_FACE_ALIGNMENT: align,
  DEFENX_FACE_QUALITY: quality,
  DEFENX_ARCFACE_ENGINE: arcface,
  DEFENX_FACE_MATCHING: matching,
  DEFENX_FACE_TRACKING: tracking,
  DEFENX_FACE_TEMPORAL: temporal,
  DEFENX_FACE_LIVENESS: liveness,
  DEFENX_FACE_ALERT_ENGINE: alerts,
  DEFENX_FACE_RUNTIME: runtimeMod,
  DEFENX_VISION_CORE: visionCore,
});

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function makeUnitEmbedding(seed, dim = 512) {
  const rng = makeRng(seed);
  const v = new Float32Array(dim);
  for (let i = 0; i < dim; i++) v[i] = rng() * 2 - 1;
  return arcface.l2Normalize(v);
}

function perturbEmbedding(base, noiseScale, seed) {
  const rng = makeRng(seed);
  const v = new Float32Array(base.length);
  for (let i = 0; i < base.length; i++) v[i] = base[i] + (rng() * 2 - 1) * noiseScale;
  return arcface.l2Normalize(v);
}

function makeTexturedFaceImage(w = 240, h = 240, brightness = 135, contrast = 45) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const wave = ((x % 6 < 3) ^ (y % 6 < 3)) ? contrast : -contrast;
      const grad = Math.round(((x + y) / (w + h)) * 20);
      data[idx] = Math.max(0, Math.min(255, brightness + wave + grad + 14));
      data[idx + 1] = Math.max(0, Math.min(255, brightness + wave + grad - 4));
      data[idx + 2] = Math.max(0, Math.min(255, brightness + wave + grad - 18));
      data[idx + 3] = 255;
    }
  }
  return { width: w, height: h, data };
}

function makeFlatImage(w = 240, h = 240, value = 128) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = value;
    data[i + 1] = value;
    data[i + 2] = value;
    data[i + 3] = 255;
  }
  return { width: w, height: h, data };
}

function makeGlareScreenImage(w = 240, h = 240) {
  // Periodic horizontal scanline/moire pattern + blown-out specular reflection patch
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const inGlare = x >= 60 && x <= 180 && y >= 60 && y <= 145;
      const stripe = (x % 2 === 0) ? 235 : 55;
      const v = inGlare ? 255 : stripe;
      data[idx] = v;
      data[idx + 1] = v;
      data[idx + 2] = v;
      data[idx + 3] = 255;
    }
  }
  return { width: w, height: h, data };
}

/* =========================================================================
 * 1. Preprocessing & SHA-256 Model Integrity Verification
 * ========================================================================= */
test("SCRFD preprocessing letterboxes aspect ratio and normalizes NCHW tensor", () => {
  const img = makeTexturedFaceImage(320, 240);
  const out = prep.preprocessForSCRFD(img, { inputWidth: 320, inputHeight: 320 });
  assert.deepEqual(out.dims, [1, 3, 320, 320]);
  assert.equal(out.tensor.length, 3 * 320 * 320);
  assert.equal(out.scale, 1);
  assert.equal(out.resizedWidth, 320);
  assert.equal(out.resizedHeight, 240);
  for (let i = 0; i < 500; i++) {
    assert.ok(out.tensor[i] >= -1.01 && out.tensor[i] <= 1.01);
  }
});

test("SHA-256 asset integrity verification passes matching hash and rejects tampering", async () => {
  const payload = new TextEncoder().encode("DEFENX-ONNX-MODEL-BYTES-V1");
  const digest = await cfg.sha256Hex(payload);
  assert.equal(digest.length, 64);

  const ok = await cfg.verifyAssetIntegrity(payload, digest);
  assert.equal(ok.verified, true);
  assert.equal(ok.error, null);

  const tampered = new Uint8Array(payload);
  tampered[0] ^= 0xff;
  const bad = await cfg.verifyAssetIntegrity(tampered, digest);
  assert.equal(bad.verified, false);
  assert.match(bad.error, /integrity mismatch/i);
});

/* =========================================================================
 * 2. SCRFD Multi-Stride Decoding, NMS, Multi-Face & Validation
 * ========================================================================= */
test("SCRFD decoder extracts multi-face boxes + 5 keypoints, unmaps letterbox, and suppresses duplicates via NMS", () => {
  const inputW = 320, inputH = 320, stride = 16;
  const numAnchors = (inputH / stride) * (inputW / stride) * 2;
  const scores = new Float32Array(numAnchors);
  const bboxes = new Float32Array(numAnchors * 4);
  const kps = new Float32Array(numAnchors * 10);

  // Face 1 at grid (5, 6), anchor 0 -> center (80, 96)
  const idx1 = (6 * 20 + 5) * 2;
  scores[idx1] = 0.94;
  bboxes.set([2.5, 3.0, 2.5, 3.0], idx1 * 4);
  kps.set([-1.2, -1.0, 1.2, -1.0, 0, 0.2, -1.0, 1.4, 1.0, 1.4], idx1 * 10);

  // Overlapping duplicate of face 1 at anchor 1 (lower score, suppressed by NMS)
  const idx1Dup = idx1 + 1;
  scores[idx1Dup] = 0.81;
  bboxes.set([2.4, 2.9, 2.6, 3.1], idx1Dup * 4);

  // Face 2 at grid (14, 10), anchor 0 -> center (224, 160)
  const idx2 = (10 * 20 + 14) * 2;
  scores[idx2] = 0.91;
  bboxes.set([2.2, 2.6, 2.2, 2.6], idx2 * 4);
  kps.set([-1.0, -0.8, 1.0, -0.8, 0, 0.2, -0.9, 1.2, 0.9, 1.2], idx2 * 10);

  const decoded = det.decodeSCRFDOutputs(
    [{ stride, scores, bboxes, kps }],
    { inputWidth: inputW, inputHeight: inputH, origWidth: 640, origHeight: 480, scale: 0.5, padX: 0, padY: 0 },
    { scoreThreshold: 0.55, nmsIouThreshold: 0.4, numAnchors: 2 }
  );

  assert.equal(decoded.length, 2, "Expected exactly 2 faces after NMS suppression");
  assert.ok(decoded[0].score > decoded[1].score);
  assert.equal(decoded[0].landmarks5.length, 5);
  assert.ok(decoded[0].bbox[2] > 60 && decoded[0].bbox[3] > 60);
});

/* =========================================================================
 * 3. 5-Point Umeyama Affine Alignment (p' = A p + t) & Quality Gate
 * ========================================================================= */
test("5-point Umeyama affine alignment recovers exact similarity transform and warps 112x112 RGB patch", () => {
  const img = makeTexturedFaceImage(240, 240);
  const theta = (10 * Math.PI) / 180;
  const s = 1.4;
  const cos = Math.cos(theta) * s;
  const sin = Math.sin(theta) * s;
  const srcLandmarks = align.ARCFACE_TEMPLATE_112.map(([x, y]) => [
    cos * x - sin * y + 40,
    sin * x + cos * y + 30,
  ]);

  const result = align.alignFace(img, srcLandmarks);
  assert.equal(result.ok, true);
  assert.equal(result.quality.acceptable, true);
  assert.ok(result.quality.rmse < 0.01, `Expected near-zero RMSE, got ${result.quality.rmse}`);
  assert.equal(result.aligned.width, 112);
  assert.equal(result.aligned.height, 112);
  assert.equal(result.aligned.data.length, 112 * 112 * 4);

  // Degenerate / severely warped landmarks must be rejected by alignment quality gate
  const badLandmarks = [[100, 100], [105, 100], [200, 50], [100, 102], [102, 190]];
  const badRes = align.alignFace(img, badLandmarks);
  assert.equal(badRes.ok, false);
  assert.equal(badRes.quality.acceptable, false);
});

/* =========================================================================
 * 4. Face Quality Assessment (Size, Blur, Exposure, Pose, Occlusion)
 * ========================================================================= */
test("Face quality gate accepts crisp well-lit frontal faces and rejects blurry, dark, tiny, or extreme-pose faces", () => {
  const crisp = makeTexturedFaceImage(240, 240, 135, 45);
  const frontalLm = [
    [95, 95],   // left eye
    [145, 95],  // right eye
    [120, 120], // nose
    [100, 150], // left mouth
    [140, 150], // right mouth
  ];
  const good = quality.assessFaceQuality(
    { bbox: [65, 60, 110, 125], score: 0.92, landmarks5: frontalLm },
    crisp,
    { acceptable: true, rmse: 2.1, score: 0.9 }
  );
  assert.equal(good.acceptable, true);
  assert.equal(good.reasons.length, 0);

  // Blurry flat face
  const flat = makeFlatImage(240, 240, 130);
  const blurry = quality.assessFaceQuality(
    { bbox: [65, 60, 110, 125], score: 0.92, landmarks5: frontalLm },
    flat
  );
  assert.equal(blurry.acceptable, false);
  assert.ok(blurry.reasons.includes("blurred"));

  // Too dark
  const dark = makeFlatImage(240, 240, 15);
  const darkRes = quality.assessFaceQuality(
    { bbox: [65, 60, 110, 125], score: 0.92, landmarks5: frontalLm },
    dark
  );
  assert.equal(darkRes.acceptable, false);
  assert.ok(darkRes.reasons.includes("too dark"));

  // Too small
  const smallRes = quality.assessFaceQuality(
    { bbox: [90, 90, 32, 36], score: 0.92, landmarks5: frontalLm },
    crisp
  );
  assert.equal(smallRes.acceptable, false);
  assert.ok(smallRes.reasons.includes("face too small"));

  // Extreme yaw (nose pushed far right)
  const yawLm = [[95, 95], [145, 95], [144, 120], [100, 150], [140, 150]];
  const yawRes = quality.assessFaceQuality(
    { bbox: [65, 60, 110, 125], score: 0.92, landmarks5: yawLm },
    crisp
  );
  assert.equal(yawRes.acceptable, false);
  assert.ok(yawRes.reasons.includes("not facing camera"));
});

/* =========================================================================
 * 5. ArcFace Feature-Space Isolation, Enrollment v2, Migration & Rollback
 * ========================================================================= */
test("ArcFace strictly isolates 512-d embeddings from legacy 128-d face-api descriptors", () => {
  const emb512 = makeUnitEmbedding(101, 512);
  const legacy128 = new Array(128).fill(0.1);

  const compat = arcface.assertCompatibleFeatureSpace(
    { model: "arcface", dimension: 512, embedding: emb512 },
    { id: "legacy-1", name: "Old Profile", model: "face-api", descriptors: [legacy128] }
  );
  assert.equal(compat.compatible, false);
  assert.equal(compat.code, "INCOMPATIBLE_MODEL_SPACE");

  // Matching must skip legacy 128-d profiles without comparing them, staying UNCERTAIN (never false unknown)
  const match = matching.matchArcFaceEmbedding(emb512, [
    { id: "legacy-1", name: "Old Profile", model: "face-api", descriptors: [legacy128] },
  ]);
  assert.equal(match.state, "UNCERTAIN");
  assert.equal(match.skippedLegacyCount, 1);
});

test("Enrollment migration preserves legacy backup, supports rollback, and flags missing photos without deletion", async () => {
  const legacyProfile = {
    id: "prof-1",
    name: "Aarav",
    descriptors: [new Array(128).fill(0.05)],
    photo_count: 1,
    created_at: "2026-01-01T00:00:00Z",
  };
  const newEmb = makeUnitEmbedding(42, 512);

  // Migration with regenerated embeddings preserves legacyBackup
  const mig = await arcface.migrateLegacyProfile(
    legacyProfile,
    ["fake-authorized-photo-ref"],
    async () => ({ embedding: newEmb }),
    "arcface-w600k-mbf-v2"
  );
  assert.equal(mig.status, "migrated");
  assert.equal(mig.profile.enrollmentVersion, 2);
  assert.equal(mig.profile.model, "arcface");
  assert.equal(mig.profile.embeddings.length, 1);
  assert.ok(mig.profile.legacyBackup, "Legacy backup must be preserved for rollback");

  // Rollback restores legacy v1 profile
  const rb = arcface.rollbackProfile(mig.profile);
  assert.equal(rb.ok, true);
  assert.equal(rb.profile.enrollmentVersion, 1);
  assert.equal(rb.profile.model, "face-api");
  assert.equal(rb.profile.descriptors.length, 1);

  // Missing original reference images: never delete profile, report requiresReenrollment
  const noPhotoLegacy = { id: "prof-2", name: "Maya", descriptors: [new Array(128).fill(0.07)], photo_count: 0 };
  const migMissing = await arcface.migrateLegacyProfile(noPhotoLegacy, [], async () => ({ embedding: newEmb }));
  assert.equal(migMissing.status, "requires_reenrollment");
  assert.equal(migMissing.profile.requiresReenrollment, true);
  assert.equal(migMissing.profile.name, "Maya");
});

/* =========================================================================
 * 6. Cosine Similarity Matching, Margin Guard & Section 14 Biometric Metrics
 * ========================================================================= */
test("Cosine similarity matching enforces calibrated threshold and distinct-person margin", () => {
  const aliceEmb = makeUnitEmbedding(1, 512);
  const bobEmb = makeUnitEmbedding(2, 512);
  const profiles = [
    arcface.buildProfileV2({ profileId: "p-alice", name: "Alice", embeddings: [aliceEmb] }),
    arcface.buildProfileV2({ profileId: "p-bob", name: "Bob", embeddings: [bobEmb] }),
  ];

  // Genuine Alice probe (small realistic noise)
  const aliceProbe = perturbEmbedding(aliceEmb, 0.03, 100);
  const resAlice = matching.matchArcFaceEmbedding(aliceProbe, profiles);
  assert.equal(resAlice.state, "RECOGNIZED");
  assert.equal(resAlice.name, "Alice");
  assert.ok(resAlice.similarity > 0.7);
  assert.ok(resAlice.margin > 0.4);

  // Ambiguous probe halfway between Alice and Bob -> rejected by margin check
  const midpoint = arcface.l2Normalize(aliceEmb.map((v, i) => v + bobEmb[i]));
  const resMid = matching.matchArcFaceEmbedding(midpoint, profiles);
  assert.equal(resMid.state, "UNCERTAIN");
  assert.match(resMid.reason, /margin/i);

  // Unenrolled intruder -> UNKNOWN
  const charlieProbe = makeUnitEmbedding(999, 512);
  const resCharlie = matching.matchArcFaceEmbedding(charlieProbe, profiles);
  assert.equal(resCharlie.state, "UNKNOWN");
});

test("Section 14 Biometric Accuracy Validation (FAR, FRR, TPR, Detection Recall, Spoof Detection Rate)", () => {
  const gallery = [];
  for (let id = 0; id < 10; id++) {
    const base = makeUnitEmbedding(500 + id, 512);
    gallery.push(arcface.buildProfileV2({
      profileId: `id-${id}`,
      name: `Person-${id}`,
      embeddings: [base, perturbEmbedding(base, 0.02, 700 + id)],
    }));
  }

  const genuineMatches = [];
  for (let i = 0; i < 30; i++) {
    const target = gallery[i % 10];
    const probe = perturbEmbedding(target.embeddings[0], 0.035, 1000 + i);
    const m = matching.matchArcFaceEmbedding(probe, gallery);
    genuineMatches.push({ accepted: m.state === "RECOGNIZED", matchedId: m.profileId, expectedId: target.profileId });
  }

  const impostorMatches = [];
  for (let i = 0; i < 30; i++) {
    const probe = makeUnitEmbedding(2000 + i, 512);
    const m = matching.matchArcFaceEmbedding(probe, gallery);
    impostorMatches.push({ accepted: m.state === "RECOGNIZED" });
  }

  // Evaluate 20 spoof presentations (10 CNN high-spoof + 10 passive glare/screen cues)
  const spoofTests = [];
  for (let i = 0; i < 10; i++) {
    const pad = liveness.evaluatePresentationAttack({
      cnnResult: liveness.interpretAntiSpoofCNN([-2.0, -2.5, 4.2]),
      challengeVerified: false,
    });
    spoofTests.push({ blockedOrFlagged: pad.spoof });
  }
  const glareImg = makeGlareScreenImage(240, 240);
  const passive = liveness.analyzePassiveSpoofCues(glareImg, [60, 60, 120, 120]);
  assert.equal(passive.suspicious, true, "Glare + scanline image should trigger passive spoof cue");
  for (let i = 0; i < 10; i++) {
    const pad = liveness.evaluatePresentationAttack({
      passiveCues: passive,
      screenSpoofReason: i % 2 === 0 ? "cell phone screen" : null,
    });
    spoofTests.push({ blockedOrFlagged: pad.spoof });
  }

  const metrics = matching.computeBiometricMetrics({
    genuineMatches,
    impostorMatches,
    detections: Array.from({ length: 20 }, () => ({ detected: true })),
    spoofTests,
  });

  assert.equal(metrics.FAR, 0, "Expected 0% FAR on distinct synthetic impostor set");
  assert.equal(metrics.FRR, 0, "Expected 0% FRR on clean synthetic genuine set");
  assert.equal(metrics.TPR, 1);
  assert.equal(metrics.detectionRecall, 1);
  assert.equal(metrics.spoofDetectionRate, 1);
});

/* =========================================================================
 * 7. ByteTrack + Kalman Filter Tracking (Tracking ID is never identity proof)
 * ========================================================================= */
test("ByteTrack + Kalman predicts motion, maintains multi-face tracks, and marks isIdentityProof=false", () => {
  const tracker = new tracking.FaceByteTracker({ maxTrackAgeMs: 1200, maxSpatialJumpRatio: 1.5 });
  const r1 = tracker.update([
    { bbox: [50, 50, 80, 90], score: 0.92 },
    { bbox: [220, 60, 80, 90], score: 0.89 },
  ], 1000);
  assert.equal(r1.matchedDetections.length, 2);
  const idA = r1.matchedDetections[0].track.id;
  const idB = r1.matchedDetections[1].track.id;
  assert.notEqual(idA, idB);
  assert.equal(r1.matchedDetections[0].track.isIdentityProof, false);

  // Frame 2: smooth motion + low-confidence second-stage association for face B
  const r2 = tracker.update([
    { bbox: [56, 52, 80, 90], score: 0.91 },
    { bbox: [226, 62, 80, 90], score: 0.35 },
  ], 1100);
  assert.equal(r2.matchedDetections[0].track.id, idA);
  assert.equal(r2.matchedDetections[1].track.id, idB);

  // Frame 3: face A temporarily occluded; face B stays
  tracker.update([{ bbox: [232, 64, 80, 90], score: 0.9 }], 1200);

  // Frame 4: face A reappears near predicted position -> same track recovered
  const r4 = tracker.update([
    { bbox: [68, 56, 80, 90], score: 0.93 },
    { bbox: [238, 66, 80, 90], score: 0.91 },
  ], 1300);
  const idsR4 = r4.matchedDetections.map(d => d.track.id).sort((a, b) => a - b);
  assert.deepEqual(idsR4, [idA, idB]);
});

/* =========================================================================
 * 8. Temporal Verification (Independent Frames, Track-Loss Reset, Switch Guard)
 * ========================================================================= */
test("Temporal verifier rejects identical adjacent frames, confirms after 3+ independent observations, and guards identity switches", () => {
  const tv = new temporal.TemporalVerifier({
    minObservations: 3,
    minInterFrameDeltaMs: 120,
    minFrameDiffScore: 1.5,
    trackLossMs: 1200,
    switchConfirmCount: 4,
  });

  // Observation 1 accepted
  assert.equal(tv.addObservation({ state: "RECOGNIZED", name: "Alice", profileId: "p1", confidence: 0.88, similarity: 0.82, now: 1000, frameDelta: 6.0 }).accepted, true);
  // Duplicate adjacent frame (too soon < 120ms) rejected
  assert.equal(tv.addObservation({ state: "RECOGNIZED", name: "Alice", profileId: "p1", confidence: 0.88, similarity: 0.82, now: 1040, frameDelta: 6.0 }).accepted, false);
  // Static identical pixel frame (frameDelta < 1.5) rejected
  assert.equal(tv.addObservation({ state: "RECOGNIZED", name: "Alice", profileId: "p1", confidence: 0.88, similarity: 0.82, now: 1300, frameDelta: 0.2 }).accepted, false);
  assert.equal(tv.evaluate(1300).confirmed, false);

  // Independent observations 2 & 3 -> confirmed RECOGNIZED
  assert.equal(tv.addObservation({ state: "RECOGNIZED", name: "Alice", profileId: "p1", confidence: 0.87, similarity: 0.81, now: 1450, frameDelta: 5.5 }).accepted, true);
  assert.equal(tv.addObservation({ state: "RECOGNIZED", name: "Alice", profileId: "p1", confidence: 0.89, similarity: 0.83, now: 1650, frameDelta: 7.2 }).accepted, true);
  const confirmed = tv.evaluate(1650);
  assert.equal(confirmed.confirmed, true);
  assert.equal(confirmed.state, "RECOGNIZED");
  assert.equal(confirmed.name, "Alice");

  // Single noisy different identity observation must NOT flip Alice immediately
  tv.addObservation({ state: "RECOGNIZED", name: "Bob", profileId: "p2", confidence: 0.7, similarity: 0.65, now: 1850, frameDelta: 5.0 });
  assert.equal(tv.evaluate(1850).name, "Alice");

  // Track loss > 1200ms resets verification safely
  const afterLoss = tv.evaluate(3500);
  assert.equal(afterLoss.confirmed, false);
  assert.equal(afterLoss.observations, 0);
});

/* =========================================================================
 * 9. Decision Engine Cases A–E & AlertGate Integration (No Duplicate Alerts)
 * ========================================================================= */
test("Decision engine enforces Cases A–E and AlertGate suppresses unknown alerts for known/unclear/error/duplicate tracks", () => {
  // Case A: Known person -> FACE RECOGNIZED, zero alerts
  const caseA = alerts.decideFaceOutcome({
    quality: { acceptable: true, clear: true, reasons: [] },
    temporal: { confirmed: true, state: "RECOGNIZED", name: "Alice", profileId: "p1", confidence: 0.91, observations: 4 },
    pad: { state: "LIVE_CANDIDATE", live: true, spoof: false, reasons: [] },
  });
  assert.equal(caseA.caseCode, "A");
  assert.equal(caseA.verdict, "FACE RECOGNIZED");
  assert.deepEqual(caseA.alertCategories, []);

  // Case B: Unknown live person -> UNKNOWN PERSON alert
  const caseB = alerts.decideFaceOutcome({
    quality: { acceptable: true, clear: true, reasons: [] },
    temporal: { confirmed: true, state: "UNKNOWN", name: null, profileId: null, confidence: 0.84, observations: 4 },
    pad: { state: "LIVE_CANDIDATE", live: true, spoof: false, reasons: [] },
    mask: { state: "NO_MASK", confidence: 0.8 },
  });
  assert.equal(caseB.caseCode, "B");
  assert.equal(caseB.verdict, "UNKNOWN PERSON");
  assert.ok(caseB.alertCategories.includes("unknown_no_mask"));

  // Case C: Unclear face -> FACE NOT CLEAR, zero unknown alerts
  const caseC = alerts.decideFaceOutcome({
    quality: { acceptable: false, clear: false, reasons: ["blurred"] },
    temporal: { confirmed: true, state: "UNKNOWN", confidence: 0.8, observations: 4 },
    pad: { state: "LIVE_CANDIDATE", live: true, spoof: false, reasons: [] },
  });
  assert.equal(caseC.caseCode, "C");
  assert.equal(caseC.verdict, "FACE NOT CLEAR");
  assert.deepEqual(caseC.alertCategories, []);

  // Case D: Suspected spoof -> SPOOF SUSPECTED, NEVER authenticates even if embedding matched Alice
  const caseD = alerts.decideFaceOutcome({
    quality: { acceptable: true, clear: true, reasons: [] },
    temporal: { confirmed: true, state: "RECOGNIZED", name: "Alice", profileId: "p1", confidence: 0.95, observations: 5 },
    pad: { state: "SPOOF_SUSPECTED", live: false, spoof: true, reasons: ["print_or_replay_detected"] },
  });
  assert.equal(caseD.caseCode, "D");
  assert.equal(caseD.verdict, "SPOOF SUSPECTED");
  assert.equal(caseD.name, null);
  assert.deepEqual(caseD.alertCategories, ["spoof_suspected"]);

  // Case E: Model / Camera failure -> AI UNAVAILABLE / CAMERA ERROR, never classified as UNKNOWN
  const caseEModel = alerts.decideFaceOutcome({ modelError: "onnx_init_failed" });
  assert.equal(caseEModel.caseCode, "E");
  assert.equal(caseEModel.verdict, "AI UNAVAILABLE");
  assert.deepEqual(caseEModel.alertCategories, []);

  const caseECam = alerts.decideFaceOutcome({ cameraError: "camera_permission_denied" });
  assert.equal(caseECam.caseCode, "E");
  assert.equal(caseECam.verdict, "CAMERA ERROR");
  assert.deepEqual(caseECam.alertCategories, []);

  // AlertGate integration + deduplication on same unknown track + MULTIPLE_FACES event
  const gate = new visionCore.AlertGate(6000);
  const bridge = new alerts.FaceAlertBridge(gate);

  // Known face emits zero unknown alerts
  const knownFrame = bridge.processFrameOutcomes([{ trackId: 1, decision: caseA }], 1000);
  assert.equal(knownFrame.dispatched.length, 0);

  // Multi-face frame emits MULTIPLE_FACES event and fires unknown alert ONCE on first episode
  const f1 = bridge.processFrameOutcomes([
    { trackId: 1, decision: caseA },
    { trackId: 2, decision: caseB, maskStatus: "NO MASK" },
  ], 1000);
  assert.ok(f1.events.some(e => e.eventType === "MULTIPLE_FACES"));
  assert.equal(f1.dispatched.length, 1);
  assert.equal(f1.dispatched[0].category, "unknown_no_mask");

  // Continuous repeat on same unknown track within clearAfterMs is deduplicated
  const f2 = bridge.processFrameOutcomes([{ trackId: 2, decision: caseB, maskStatus: "NO MASK" }], 1500);
  assert.equal(f2.dispatched.length, 0, "Duplicate alert on same unknown track must be suppressed");

  const f3 = bridge.processFrameOutcomes([{ trackId: 2, decision: caseB, maskStatus: "NO MASK" }], 2500);
  assert.equal(f3.dispatched.length, 0, "Continued repeat on same track must stay deduplicated");
});

/* =========================================================================
 * 10. End-to-End FaceAIRuntime Pipeline Integration (ArcFace + ByteTrack + Temporal + PAD)
 * ========================================================================= */
test("FaceAIRuntime end-to-end pipeline recognizes enrolled person without alerts and alerts on unknown person", () => {
  const rt = runtimeMod.createRuntime();
  const aliceEmb = makeUnitEmbedding(77, 512);
  const intruderEmb = makeUnitEmbedding(88, 512);
  const enrolled = [arcface.buildProfileV2({ profileId: "p-alice", name: "Alice", embeddings: [aliceEmb] })];

  // Feed 3 independent live frames for Alice (with slight ROI fingerprint changes & challengeVerified)
  let lastAlice = null;
  for (let step = 0; step < 3; step++) {
    const out = rt.evaluateDetections({
      detections: [{
        bbox: [80 + step * 2, 70, 100, 120],
        score: 0.94,
        landmarks5: [[100, 100], [150, 100], [125, 125], [105, 155], [145, 155]],
        quality: { acceptable: true, clear: true, score: 0.92, reasons: [] },
        embedding: { embedding: perturbEmbedding(aliceEmb, 0.02, 50 + step) },
        roiFingerprint: new Float32Array(64).fill(step * 12),
        challengeVerified: true,
        cnnPad: liveness.interpretAntiSpoofCNN([-2.0, 3.8, -2.2]),
      }],
      now: 1000 + step * 250,
      enrolled,
      mode: "arcface",
    });
    lastAlice = out[0];
  }
  assert.equal(lastAlice.identity, "FACE RECOGNIZED");
  assert.equal(lastAlice.name, "Alice");
  assert.deepEqual(lastAlice.alerts, [], "Recognized person must never generate unknown alerts");

  // Feed 3 independent live frames for an unknown intruder at a different position
  let lastIntruder = null;
  for (let step = 0; step < 3; step++) {
    const out = rt.evaluateDetections({
      detections: [{
        bbox: [320 + step * 2, 70, 100, 120],
        score: 0.93,
        landmarks5: [[340, 100], [390, 100], [365, 125], [345, 155], [385, 155]],
        quality: { acceptable: true, clear: true, score: 0.91, reasons: [] },
        embedding: { embedding: perturbEmbedding(intruderEmb, 0.02, 90 + step) },
        roiFingerprint: new Float32Array(64).fill(step * 14 + 3),
        challengeVerified: true,
        cnnPad: liveness.interpretAntiSpoofCNN([-2.0, 3.6, -2.2]),
      }],
      now: 2000 + step * 250,
      enrolled,
      mode: "arcface",
    });
    lastIntruder = out[0];
  }
  assert.equal(lastIntruder.identity, "UNKNOWN PERSON");
  assert.ok(lastIntruder.alerts.includes("unknown_person"));
});
