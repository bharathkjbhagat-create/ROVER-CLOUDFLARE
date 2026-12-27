// Scenario tests for the whole main-thread pipeline (tracking -> quality -> matching -> temporal -> liveness ->
// decision) driven by SYNTHETIC worker output and a scripted "actor" that performs the prompted live actions.
// They verify decision logic and alert behaviour, NOT real-model accuracy.   Run: node --test tests/face_pipeline.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { esm } = require("./arcface_loader.js");
const core = require("../public/vision-core.js");

function rng(seed) { let s = seed; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296) - 0.5; }
function unit(seed, n = 128) { const r = rng(seed), v = Float32Array.from({ length: n }, r); let s = 0; v.forEach(x => (s += x * x)); return v.map(x => x / Math.sqrt(s)); }
const noisy = (v, amount, seed) => { const r = rng(seed), o = Float32Array.from(v, x => x + r() * amount); let s = 0; o.forEach(x => (s += x * x)); return o.map(x => x / Math.sqrt(s)); };

// 68-point face with controllable eyes / mouth / yaw (same geometry as tests/spoof_attacks.test.js)
function landmarks(cx, cy, s, { eye = 1, mouth = 0, yaw = 0 } = {}) {
  const p = Array.from({ length: 68 }, (_, i) => [cx + (i - 34) * 0.02 * s, cy + s]);
  const w = 0.38 * s, h = 0.14 * s * eye, L = [cx - s / 2, cy], R = [cx + s / 2, cy];
  p[36] = [L[0] - w / 2, L[1]]; p[39] = [L[0] + w / 2, L[1]]; p[37] = [L[0] - w / 6, L[1] - h / 2]; p[38] = [L[0] + w / 6, L[1] - h / 2]; p[41] = [L[0] - w / 6, L[1] + h / 2]; p[40] = [L[0] + w / 6, L[1] + h / 2];
  p[42] = [R[0] - w / 2, R[1]]; p[45] = [R[0] + w / 2, R[1]]; p[43] = [R[0] - w / 6, R[1] - h / 2]; p[44] = [R[0] + w / 6, R[1] - h / 2]; p[47] = [R[0] - w / 6, R[1] + h / 2]; p[46] = [R[0] + w / 6, R[1] + h / 2];
  p[30] = [cx + yaw * s, cy + 0.55 * s]; p[57] = [cx, cy + 1.17 * s + mouth * 0.33 * s]; p[48] = [cx - 0.3 * s, cy + 1.15 * s]; p[54] = [cx + 0.3 * s, cy + 1.15 * s]; p[51] = [cx, cy + 1.05 * s];
  return p;
}

const CX = 320, CY = 240;
async function setup(people, { legacy = [], orphans = 0, antispoof = false, cfgPatch = null } = {}) {
  const m = await esm("face-matching.js"), { FacePipeline } = await esm("face-pipeline.js"), { FACE_CONFIG } = await esm("face-model-config.js"), { ARCFACE_TEMPLATE } = await esm("face-alignment.js");
  const config = JSON.parse(JSON.stringify(FACE_CONFIG)); if (cfgPatch) cfgPatch(config);
  const model = { name: "sface", version: "v1", dim: 128 };
  const gallery = m.buildGallery(Object.entries(people).map(([name, v], i) => ({ id: "id" + i, name, sface: { model, quant: 127, descriptors: [m.quantize(v)] } })), "v1");
  const pipe = new FacePipeline({ config, core });
  pipe.setGallery(gallery, legacy, orphans); pipe.setAntispoofActive(antispoof);
  const kps = (cx, cy, size) => ARCFACE_TEMPLATE.map(([x, y]) => [cx + (x - 56) * size / 112, cy + (y - 56) * size / 112]);
  const face = (emb, o = {}) => ({
    box: o.box || [CX - 64, CY - 70, CX + 64, CY + 70], score: o.score ?? 0.95, kps: o.kps === undefined ? kps(o.cx ?? CX, o.cy ?? CY, 160) : o.kps,
    metrics: o.metrics || { sharpness: 120, luma: 120, contrast: 40 }, embedding: emb, spoof: o.spoof,
  });
  return { pipe, face, m, kps, config };
}
// Run frames; the actor performs whatever the Liveness prompt asks for (blink / mouth / turn) so the challenge verifies.
function run(pipe, faces, { frames = 40, dt = 300, t0 = 0, actor = true, isSpoofed = null, onFrame = null } = {}) {
  let t = t0, out = [], pose = { eye: 1, mouth: 0, yaw: 0 }, phase = 0;
  for (let f = 0; f < frames; f++, t += dt) {
    const list = typeof faces === "function" ? faces(f, t) : faces;
    pipe.ingest({ w: 640, h: 480, faces: list }, t);
    for (const tr of pipe.active) {
      const d = pipe.data(tr), prompt = d.live.prompt();
      if (actor && prompt) {
        // each cue = 2 frames of the gesture then neutral frames; neutral frames are fed every cycle
        const g = { blink: { eye: 0.2 }, mouth: { mouth: 1 }, turn_left: { yaw: -0.4 }, turn_right: { yaw: 0.4 } }[prompt];
        pose = (phase++ % 3 === 0 || phase % 3 === 1) ? { eye: 1, mouth: 0, yaw: 0, ...g } : { eye: 1, mouth: 0, yaw: 0 };
      } else pose = { eye: 1, mouth: 0, yaw: 0 };
      pipe.feedLandmarks(tr.id, landmarks(CX, CY - 40, 80, pose), t);
    }
    if (onFrame) onFrame(t);
    out = pipe.results(t, { scale: 1, isSpoofed });
  }
  return { out, t };
}
// extra neutral frames BEFORE the gestures so the blink baseline exists
const warm = (pipe, faces, t0 = 0) => run(pipe, faces, { frames: 14, dt: 150, t0, actor: false });

test("A: enrolled person is RECOGNIZED by name after temporal confirmation + live challenge, with no alert", async () => {
  const alice = unit(1), { pipe, face } = await setup({ Alice: alice, Bob: unit(2) });
  const w = warm(pipe, (f) => [face(noisy(alice, 0.02, f + 5))]);
  assert.notEqual(w.out[0].identity, core.STATUS.RECOGNIZED, "must not be recognised before the live action");
  const { out } = run(pipe, (f) => [face(noisy(alice, 0.02, f + 50))], { frames: 40, t0: w.t });
  assert.equal(out.length, 1);
  assert.equal(out[0].identity, core.STATUS.RECOGNIZED); assert.equal(out[0].name, "Alice"); assert.deepEqual(out[0].alerts, []); assert.equal(out[0].live, true);
  assert.ok(pipe.drainEvents().some((e) => e.event === "KNOWN_PERSON"));
});
test("B: a stranger becomes UNKNOWN PERSON with exactly one alert category, only after liveness + enough observations", async () => {
  const { pipe, face } = await setup({ Alice: unit(1), Bob: unit(2) });
  const stranger = unit(77);
  const w = warm(pipe, (f) => [face(noisy(stranger, 0.02, f))]);
  assert.deepEqual(w.out[0].alerts, [], "no alert before the live challenge is done");
  const { out } = run(pipe, (f) => [face(noisy(stranger, 0.02, f + 90))], { frames: 40, t0: w.t });
  assert.equal(out[0].identity, core.STATUS.UNKNOWN);
  assert.ok(out[0].alerts.length === 1 && ["unknown_person", "unknown_no_mask"].includes(out[0].alerts[0]));
  assert.ok(pipe.drainEvents().filter((e) => e.event === "UNKNOWN_PERSON").length === 1, "event is edge-triggered, not repeated every frame");
});
test("a still photo that never performs the live action stays UNVERIFIED: never RECOGNIZED, never an alert", async () => {
  const stranger = unit(77), { pipe, face } = await setup({ Alice: unit(1) });
  const { out } = run(pipe, (f) => [face(noisy(stranger, 0.02, f))], { frames: 60, actor: false });
  assert.equal(out[0].identity, core.STATUS.UNVERIFIED); assert.deepEqual(out[0].alerts, []);
});
test("C: blurred / small / dark faces are FACE NOT CLEAR and never produce identity or alerts", async () => {
  const alice = unit(1), { pipe, face } = await setup({ Alice: alice });
  for (const patch of [{ metrics: { sharpness: 3, luma: 120, contrast: 40 } }, { box: [300, 220, 340, 260] }, { metrics: { sharpness: 120, luma: 8, contrast: 40 } }]) {
    pipe.reset();
    const { out } = run(pipe, (f) => [face(unit(500 + f), patch)], { frames: 30 });
    assert.equal(out[0].identity, core.STATUS.NOT_CLEAR); assert.deepEqual(out[0].alerts, []); assert.ok(out[0].reasons.length);
  }
});
test("D: picture-in-screen cue => SPOOF SUSPECTED even when the face matches an enrolled person and the challenge passed", async () => {
  const alice = unit(1), { pipe, face } = await setup({ Alice: alice });
  const w = warm(pipe, (f) => [face(noisy(alice, 0.02, f))]);
  const { out } = run(pipe, (f) => [face(noisy(alice, 0.02, f + 70))], { frames: 40, t0: w.t, isSpoofed: () => "inside tv" });
  assert.equal(out[0].identity, core.STATUS.SPOOF); assert.equal(out[0].name, null); assert.equal(out[0].live, false);
  assert.deepEqual(out[0].alerts, ["spoof_suspected"]);
});
test("D2: an anti-spoof CNN verdict of SPOOF blocks recognition; a LIVE verdict alone does not replace the challenge", async () => {
  const alice = unit(1);
  let s = await setup({ Alice: alice }, { antispoof: true });
  let w = warm(s.pipe, (f) => [s.face(noisy(alice, 0.02, f), { spoof: 0.05 })]);
  let r = run(s.pipe, (f) => [s.face(noisy(alice, 0.02, f + 70), { spoof: 0.05 })], { frames: 40, t0: w.t });
  assert.equal(r.out[0].identity, core.STATUS.SPOOF);
  s = await setup({ Alice: alice }, { antispoof: true });
  r = run(s.pipe, (f) => [s.face(noisy(alice, 0.02, f), { spoof: 0.97 })], { frames: 60, actor: false });
  assert.equal(r.out[0].identity, core.STATUS.UNVERIFIED, "default policy still demands the live action");
  s = await setup({ Alice: alice }, { antispoof: true, cfgPatch: (c) => { c.liveness.policy = "passive_or_challenge"; } });
  r = run(s.pipe, (f) => [s.face(noisy(alice, 0.02, f), { spoof: 0.97 })], { frames: 60, actor: false });
  assert.notEqual(r.out[0].identity, core.STATUS.RECOGNIZED, "CNN alone with no motion/PAD must never verify live");
  const cleanPad = { textureClean: true, reflectionClean: true, screenBezel: false, printSurface: false, hardSpoof: false, suspicious: false, riskScore: 0.05, cues: [] };
  s = await setup({ Alice: alice }, { antispoof: true, cfgPatch: (c) => { c.liveness.policy = "passive_or_challenge"; } });
  r = run(s.pipe, (f) => [s.face(noisy(alice, 0.02, f), { spoof: 0.97, pad: cleanPad })], { frames: 30, actor: true });
  assert.equal(r.out[0].identity, core.STATUS.RECOGNIZED, "opt-in passive policy with CNN + clean PAD + motion");
});
test("E: model failure is reported as AI UNAVAILABLE, never as an unknown person", async () => {
  const alice = unit(1), { pipe, face } = await setup({ Alice: alice });
  const { out, t } = run(pipe, (f) => [face(unit(900 + f))], { frames: 30 }); // would normally become UNKNOWN
  pipe.noteFailure("model_failure", t); pipe.noteFailure("model_failure", t); pipe.noteFailure("model_failure", t);
  const after = pipe.results(t + 100);
  assert.equal(after[0].identity, core.STATUS.AI_UNAVAILABLE); assert.deepEqual(after[0].alerts, []);
  assert.ok(pipe.drainEvents().filter((e) => e.event === "MODEL_FAILURE").length === 1);
  pipe.noteSuccess(t + 200); assert.equal(pipe.health.kind, "ok");
});
test("E2: camera failure maps to CAMERA ERROR", async () => {
  const { pipe, face } = await setup({ Alice: unit(1) });
  run(pipe, [face(unit(3))], { frames: 5 });
  pipe.forceHealth("camera_failure", 10);
  assert.equal(pipe.results(11)[0].identity, core.STATUS.CAMERA_ERROR);
  assert.ok(pipe.drainEvents().some((e) => e.event === "CAMERA_FAILURE"));
});
test("identity switch under one track id (crossing faces) resets the evidence instead of inheriting identity", async () => {
  const alice = unit(1), bob = unit(2), { pipe, face } = await setup({ Alice: alice, Bob: bob });
  const w = warm(pipe, (f) => [face(noisy(alice, 0.02, f))]);
  run(pipe, (f) => [face(noisy(alice, 0.02, f + 50))], { frames: 40, t0: w.t });
  const t1 = w.t + 40 * 300, id = pipe.active[0].id;
  // the box stays put but the embedding is now Bob's: same track id, different person
  const { out } = run(pipe, (f) => [face(noisy(bob, 0.02, f + 200))], { frames: 4, t0: t1, actor: false });
  assert.equal(pipe.active[0].id, id);
  assert.notEqual(out[0].name, "Alice");
  assert.ok(pipe.drainEvents().some((e) => e.event === "TRACK_IDENTITY_RESET"));
});
test("multiple faces: each track is decided independently and MULTIPLE_FACES fires once", async () => {
  const alice = unit(1), { pipe, face } = await setup({ Alice: alice });
  const { out } = run(pipe, (f) => [face(noisy(alice, 0.02, f), { cx: 200 }), face(unit(300 + f), { cx: 460 })].map((x, i) => i ? { ...x, box: [396, 170, 524, 310] } : { ...x, box: [136, 170, 264, 310] }), { frames: 6, actor: false });
  assert.equal(out.length, 2); assert.notEqual(out[0].id, out[1].id);
  assert.equal(pipe.drainEvents().filter((e) => e.event === "MULTIPLE_FACES").length, 1);
});
test("no one enrolled: a clear live stranger is UNKNOWN (legacy behaviour kept)", async () => {
  const stranger = unit(77), { pipe, face } = await setup({});
  const w = warm(pipe, (f) => [face(noisy(stranger, 0.02, f))]);
  const { out } = run(pipe, (f) => [face(noisy(stranger, 0.02, f + 90))], { frames: 40, t0: w.t });
  assert.equal(out[0].identity, core.STATUS.UNKNOWN);
});
test("saved profile without SFace stays unverified and suppresses an unsafe unknown-person alert", async () => {
  const stranger = unit(77);
  const s = await setup({ Alice: unit(1) }, { orphans: 1 });
  const w = warm(s.pipe, (f) => [s.face(noisy(stranger, 0.02, f))]);
  const r = run(s.pipe, (f) => [s.face(noisy(stranger, 0.02, f + 90))], { frames: 40, t0: w.t });
  assert.equal(r.out[0].identity, core.STATUS.UNVERIFIED);
  assert.deepEqual(r.out[0].alerts, []);
});
test("analysis scheduling: embeddings are requested only when a track is due, and slow down once decisive", async () => {
  const alice = unit(1), { pipe, face } = await setup({ Alice: alice });
  assert.equal(pipe.analysisOptions(0).embed, true);                         // nothing tracked yet
  const w = warm(pipe, (f) => [face(noisy(alice, 0.02, f))]);
  run(pipe, (f) => [face(noisy(alice, 0.02, f + 50))], { frames: 40, t0: w.t });
  const t = w.t + 40 * 300;
  assert.equal(pipe.analysisOptions(t + 100).embed, false);                  // confirmed: next identity check is seconds away
  assert.equal(pipe.analysisOptions(t + 10000).embed, true);
});

/* ---------------- ROI detection scheduling ---------------- */
test("ROI: full frame first and every fullFrameEveryMs; ROI in between only while every track is confirmed and seen", async () => {
  const { FACE_CONFIG } = await esm("face-model-config.js");
  assert.equal(FACE_CONFIG.frame.roi.enabled, false, "ROI is OFF by default until measured on real models");
  const { pipe, face, config } = await setup({ Alice: unit(1) }, { cfgPatch: (c) => { c.frame.roi.enabled = true; } });
  const R = config.frame.roi;
  assert.equal(pipe.analysisOptions(0).roi, null, "nothing tracked yet: full frame");
  const feed = (t, roi) => pipe.ingest({ w: 640, h: 480, roi, faces: [face(unit(1))] }, t);
  feed(0, null); assert.equal(pipe.analysisOptions(0).roi, null, "one hit: the track is still tentative -> full frame");
  feed(100, null); feed(200, null);
  const roi = pipe.analysisOptions(250).roi;
  assert.ok(roi && roi.w * roi.h < 0.6 * 640 * 480, "confirmed track inside its window: ROI " + JSON.stringify(roi));
  assert.ok(roi.x <= CX - 64 && roi.y <= CY - 70 && roi.x + roi.w >= CX + 64 && roi.y + roi.h >= CY + 70, "ROI contains the tracked face");
  feed(300, roi); feed(400, roi);
  assert.ok(pipe.analysisOptions(500).roi, "ROI results do not reset the full-frame timer");
  assert.equal(pipe.analysisOptions(200 + R.fullFrameEveryMs + 1).roi, null, "periodic full-frame pass finds newcomers");
  feed(1300, null);
  assert.ok(pipe.analysisOptions(1400).roi, "after the full pass ROI resumes");
  // the face is missed inside the ROI: the track is lost, so the next request must be a FULL frame
  pipe.ingest({ w: 640, h: 480, roi: pipe.analysisOptions(1450).roi, faces: [] }, 1450);
  assert.equal(pipe.analysisOptions(1500).roi, null, "lost face -> search the whole frame");
  pipe.reset(); assert.equal(pipe.analysisOptions(2000).roi, null);
});

test("ROI: a second, unconfirmed face (tentative track) forces a full frame; ROI can be switched off", async () => {
  const { pipe, face } = await setup({ Alice: unit(1), Bob: unit(2) }, { cfgPatch: (c) => { c.frame.roi.enabled = true; } });
  const A = (o) => face(unit(1), o), B = face(unit(2), { box: [40, 40, 100, 110], cx: 70, cy: 75 });
  for (const t of [0, 100, 200]) pipe.ingest({ w: 640, h: 480, roi: null, faces: [A()] }, t);
  assert.ok(pipe.analysisOptions(250).roi);
  pipe.ingest({ w: 640, h: 480, roi: pipe.analysisOptions(250).roi, faces: [A(), B] }, 300);   // Bob appears (only visible because ROI is wide enough)
  assert.equal(pipe.analysisOptions(350).roi, null, "tentative track present -> full frame until it is confirmed");
  const off = await setup({ Alice: unit(1) });   // default config
  for (const t of [0, 100, 200]) off.pipe.ingest({ w: 640, h: 480, roi: null, faces: [off.face(unit(1))] }, t);
  assert.equal(off.pipe.analysisOptions(250).roi, null, "disabled: always the full frame");
});

test("orphaned profile (legacy data purged AND ArcFace model changed): a live stranger is never confirmed UNKNOWN, no alert", async () => {
  const stranger = unit(77), { pipe, face } = await setup({ Alice: unit(1) });
  pipe.setGallery(pipe.gallery, [], 1);                       // one enrolled profile that neither model can match
  const w = warm(pipe, (f) => [face(noisy(stranger, 0.02, f))]);
  const { out } = run(pipe, (f) => [face(noisy(stranger, 0.02, f + 90))], { frames: 60, t0: w.t });
  assert.notEqual(out[0].identity, core.STATUS.UNKNOWN);
  assert.deepEqual(out[0].alerts, []);
  const none = await setup({}); none.pipe.setGallery([], [], 1);    // nothing usable at all, but someone IS enrolled
  const w2 = warm(none.pipe, (f) => [none.face(noisy(stranger, 0.02, f))]);
  const r2 = run(none.pipe, (f) => [none.face(noisy(stranger, 0.02, f + 90))], { frames: 60, t0: w2.t });
  assert.notEqual(r2.out[0].identity, core.STATUS.UNKNOWN); assert.deepEqual(r2.out[0].alerts, []);
  const ok = await setup({ Alice: unit(1) });                        // control: with no orphan the same stranger IS unknown
  const w3 = warm(ok.pipe, (f) => [ok.face(noisy(stranger, 0.02, f))]);
  assert.equal(run(ok.pipe, (f) => [ok.face(noisy(stranger, 0.02, f + 90))], { frames: 40, t0: w3.t }).out[0].identity, core.STATUS.UNKNOWN);
});

test("enrolling a face while live camera is running clears stale UNKNOWN lock on the very next frame", async () => {
  const alex = unit(9), { pipe, face } = await setup({});
  // Even if caller requests 'instant', FacePipeline keeps multi-signal liveness enforced.
  pipe.setScanMode("instant");
  assert.equal(pipe.cfg.liveness.policy, "challenge");
  const w = warm(pipe, (f) => [face(alex)], 0);
  const before = run(pipe, (f) => [face(alex)], { frames: 30, t0: w.t });
  assert.equal(before.out[0].identity, core.STATUS.UNKNOWN);
  // Operator enrolls Alex -> gallery updates while track #1 is still on screen
  pipe.setGallery([{ id: "alex-1", name: "Alex", samples: [alex] }], [], 0);
  const nextT = before.t + 100;
  assert.equal(pipe.analysisOptions(nextT).embed, true, "next frame must request embedding immediately");
  const firstFrame = run(pipe, (f) => [face(alex)], { frames: 1, t0: nextT, actor: false });
  assert.notEqual(firstFrame.out[0].identity, core.STATUS.UNKNOWN,
    "the previous unknown verdict must be cleared as soon as the new gallery is applied");
  const afterRun = run(pipe, (f) => [face(alex)], { frames: 60, t0: firstFrame.t });
  assert.notEqual(afterRun.out[0].identity, core.STATUS.UNKNOWN,
    "the stale unknown verdict must not survive a matching enrollment update");
  assert.ok(afterRun.out[0].identityVotes > 0, "fresh identity evidence must be collected after enrollment");
  assert.deepEqual(afterRun.out[0].alerts, [], "enrolling the visible person must not generate an unknown-person alert");
  if (afterRun.out[0].identity === core.STATUS.RECOGNIZED) {
    assert.equal(afterRun.out[0].label, "REAL PERSON VERIFIED");
    assert.equal(afterRun.out[0].name, "Alex");
  } else {
    assert.equal(afterRun.out[0].identity, core.STATUS.UNVERIFIED,
      "a face with incomplete live-presence evidence must remain unverified, never be promoted or marked unknown");
  }
});

