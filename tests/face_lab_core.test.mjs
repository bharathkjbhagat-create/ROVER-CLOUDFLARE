import test from "node:test";
import assert from "node:assert/strict";
import {
  LabLiveness,
  LabTrackManager,
  LabUnknownAlertGate,
  cosineSimilarity,
  dequantize128,
  eyeAspectMp,
  labMaskAnalysis,
  matchProfile,
  mouthAspectInner,
  quantize128,
} from "../public/face-lab/lab-core.js";

function makeMesh({ earGap = 8, mouthInnerGap = 1.5, noseShift = 0 } = {}) {
  const pts = Array.from({ length: 478 }, () => [100, 100]);
  // Right eye corners (33, 133) + upper (160, 158) + lower (153, 144)
  pts[33] = [60, 80];
  pts[133] = [90, 80];
  pts[160] = [70, 80 - earGap / 2];
  pts[158] = [80, 80 - earGap / 2];
  pts[144] = [70, 80 + earGap / 2];
  pts[153] = [80, 80 + earGap / 2];
  // Left eye corners (362, 263) + upper (385, 387) + lower (380, 373)
  pts[362] = [110, 80];
  pts[263] = [140, 80];
  pts[385] = [120, 80 - earGap / 2];
  pts[387] = [130, 80 - earGap / 2];
  pts[380] = [120, 80 + earGap / 2];
  pts[373] = [130, 80 + earGap / 2];
  // Nose tip (1)
  pts[1] = [100 + noseShift, 105];
  // Mouth corners (61, 291) + inner lips (13, 14) + outer lips (0, 17)
  pts[61] = [80, 130];
  pts[291] = [120, 130];
  pts[13] = [100, 130 - mouthInnerGap / 2];
  pts[14] = [100, 130 + mouthInnerGap / 2];
  pts[0] = [100, 122];
  pts[17] = [100, 138];
  return pts;
}

test("inner-lip MAR stays low when closed and triggers cleanly when opened", () => {
  const closed = makeMesh({ mouthInnerGap: 1.6 }); // 1.6 / 40 = 0.04
  const open = makeMesh({ mouthInnerGap: 12 });    // 12 / 40 = 0.30
  assert.ok(mouthAspectInner(closed) < 0.08);
  assert.ok(mouthAspectInner(open) > 0.25);

  const live = new LabLiveness("one_step");
  assert.equal(live.isVerified(1000), false);
  live.update(closed, 1000);
  live.update(open, 1200);
  assert.equal(live.isVerified(1200), false); // must close mouth to complete
  live.update(closed, 1500);
  assert.equal(live.isVerified(1500), true);
  assert.equal(live.promptText(), null);
});

test("blink completes 1-step liveness and instant mode verifies immediately", () => {
  const openEye = makeMesh({ earGap: 9 });  // EAR = 0.30
  const shutEye = makeMesh({ earGap: 2 });  // EAR = 0.067
  assert.ok(eyeAspectMp(openEye) > 0.25);
  assert.ok(eyeAspectMp(shutEye) < 0.1);

  const oneStep = new LabLiveness("one_step");
  oneStep.update(openEye, 100);
  oneStep.update(openEye, 200);
  oneStep.update(openEye, 300);
  oneStep.update(shutEye, 400);
  oneStep.update(openEye, 500);
  assert.equal(oneStep.isVerified(500), true);

  const instant = new LabLiveness("instant");
  assert.equal(instant.isVerified(100), true);
  assert.equal(instant.promptText(), null);
});

test("quantize/dequantize preserves SFace cosine similarity and matchProfile classifies correctly", () => {
  const vecA = Float32Array.from({ length: 128 }, (_, i) => Math.sin(i * 0.7 + 1));
  const vecB = Float32Array.from({ length: 128 }, (_, i) => Math.cos(i * 1.9 + 2));
  const qa = dequantize128(quantize128(vecA));
  const qb = dequantize128(quantize128(vecB));

  assert.ok(cosineSimilarity(qa, qa) > 0.999);
  assert.ok(Math.abs(cosineSimilarity(qa, qb)) < 0.25);

  const gallery = [
    { id: "p1", name: "Bharath", vectors: [qa] },
    { id: "p2", name: "Other", vectors: [qb] },
  ];
  const hit = matchProfile(qa, gallery, { matchThreshold: 0.363 });
  assert.equal(hit.state, "RECOGNIZED");
  assert.equal(hit.name, "Bharath");

  const miss = matchProfile(qb, [gallery[0]], { matchThreshold: 0.363 });
  assert.equal(miss.state, "UNKNOWN");
});

test("LabTrackManager confirms identity in 2 observations and survives 3s WASM frame gaps", () => {
  const tm = new LabTrackManager({ livenessMode: "instant" });
  const box = [100, 100, 260, 280];

  const [m1] = tm.update([{ box, score: 0.95, quality: { clear: true, reasons: [] } }], 1000);
  tm.recordMatch(m1.track, { state: "RECOGNIZED", id: "p1", name: "Bharath", similarity: 0.78, confidence: 0.96, margin: 0.65 }, 1000);
  assert.equal(m1.track.confirmed, null);

  // 2.8s later — must remain same track (trackMaxAgeMs = 4500) and confirm on 2nd observation
  const [m2] = tm.update([{ box, score: 0.94, quality: { clear: true, reasons: [] } }], 3800);
  assert.equal(m2.track.id, m1.track.id);
  tm.recordMatch(m2.track, { state: "RECOGNIZED", id: "p1", name: "Bharath", similarity: 0.80, confidence: 0.98, margin: 0.66 }, 3800);
  assert.equal(m2.track.confirmed?.state, "RECOGNIZED");
  assert.equal(m2.track.confirmed?.name, "Bharath");
});

test("labMaskAnalysis recognizes unmasked face with strong lip contrast even with beard shadow", () => {
  // Build a synthetic 200x200 image: warm skin forehead/cheeks, darker bearded lower chin, reddish lips
  const W = 200, H = 200;
  const data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      let r = 195, g = 152, b = 122; // warm skin
      if (y > 135) { r = 135; g = 104; b = 85; } // beard shadow on lower face (~ΔE 19)
      if (x >= 84 && x <= 116 && y >= 126 && y <= 135) { r = 192; g = 98; b = 100; } // lips (high a* contrast)
      data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
    }
  }
  const pts = makeMesh();
  pts[105] = [80, 62]; pts[334] = [120, 62];
  pts[2] = [100, 114]; pts[172] = [65, 140]; pts[397] = [135, 140]; pts[152] = [100, 165];
  // Fill mouth ring points around [80..120, 122..138]
  const ringIdx = [61, 185, 40, 39, 37, 0, 267, 269, 270, 409, 291, 375, 321, 405, 314, 17, 84, 181, 91, 146];
  ringIdx.forEach((idx, k) => {
    const ang = (k / ringIdx.length) * Math.PI * 2;
    pts[idx] = [100 + Math.cos(ang) * 20, 130 + Math.sin(ang) * 8];
  });

  const res = labMaskAnalysis({ data, width: W, height: H }, pts);
  assert.equal(res.state, "NO_MASK");
});

test("LabTrackManager resets confirmed identity and liveness when person swaps in same box", () => {
  const tm = new LabTrackManager({ livenessMode: "one_step" });
  const box = [100, 100, 260, 280];
  const vecA = dequantize128(quantize128(Float32Array.from({ length: 128 }, (_, i) => Math.sin(i * 0.7 + 1))));
  const vecB = dequantize128(quantize128(Float32Array.from({ length: 128 }, (_, i) => Math.cos(i * 1.9 + 2))));

  const [m1] = tm.update([{ box, score: 0.95, quality: { clear: true, reasons: [] } }], 1000);
  // Complete liveness for person A
  const openEye = makeMesh({ earGap: 9 });
  const shutEye = makeMesh({ earGap: 2 });
  m1.track.liveness.update(openEye, 1000);
  m1.track.liveness.update(openEye, 1100);
  m1.track.liveness.update(shutEye, 1200);
  m1.track.liveness.update(openEye, 1300);
  assert.equal(m1.track.liveness.isVerified(1300), true);

  tm.recordMatch(m1.track, { state: "RECOGNIZED", id: "p1", name: "Arjun", similarity: 0.81, confidence: 0.96, margin: 0.6 }, 1000, vecA);
  tm.recordMatch(m1.track, { state: "RECOGNIZED", id: "p1", name: "Arjun", similarity: 0.82, confidence: 0.97, margin: 0.6 }, 1400, vecA);
  assert.equal(m1.track.confirmed?.name, "Arjun");

  // Person B steps into exact same bounding box
  tm.recordMatch(m1.track, { state: "UNKNOWN", id: null, name: null, similarity: 0.14, confidence: 0.0, margin: 0 }, 1900, vecB);
  assert.equal(m1.track.confirmed, null);
  assert.equal(m1.track.liveness.isVerified(1900), false);
});

test("LabUnknownAlertGate triggers only when profiles exist, respects cooldown, and fires on new unknown track", () => {
  const gate = new LabUnknownAlertGate({ cooldownMs: 5000 });
  const unknown1 = { id: 1, confirmedUnknown: true, sim: 0.15 };
  const unknown2 = { id: 2, confirmedUnknown: true, sim: 0.12 };
  const known = { id: 3, confirmedUnknown: false, sim: 0.78 };

  // Never triggers when no profiles are enrolled
  assert.equal(gate.evaluate([unknown1], { enrolledCount: 0, now: 1000 }), null);
  // Never triggers for recognized person
  assert.equal(gate.evaluate([known], { enrolledCount: 2, now: 1000 }), null);
  // Triggers immediately on first confirmed unknown person
  assert.equal(gate.evaluate([unknown1], { enrolledCount: 2, now: 1000 }), unknown1);
  // Suppresses repeat for same track inside cooldown window
  assert.equal(gate.evaluate([unknown1], { enrolledCount: 2, now: 3000 }), null);
  // Triggers immediately for a different unknown track
  assert.equal(gate.evaluate([unknown2], { enrolledCount: 2, now: 3500 }), unknown2);
  // Re-triggers after cooldown elapses
  assert.equal(gate.evaluate([unknown1], { enrolledCount: 2, now: 9000 }), unknown1);
});


