// Geometry tests for the ArcFace alignment module (no models, no browser needed).
// Matching / decoding / tracking / decisions are covered by face_modules.test.js and face_pipeline.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const { esm } = require("./arcface_loader.js");

test("similarity transform maps detected landmarks onto the ArcFace template", async () => {
  const { estimateSimilarity, ARCFACE_TEMPLATE } = await esm("face-alignment.js");
  const th = 0.35, s = 1 / 1.7, c = Math.cos(th), sn = Math.sin(th);
  // landmarks in a camera frame: template scaled up 1.7x, rotated, translated (inverse of what we estimate)
  const src = ARCFACE_TEMPLATE.map(([x, y]) => [1.7 * (c * x + sn * y) + 300, 1.7 * (-sn * x + c * y) + 140]);
  const M = estimateSimilarity(src);
  src.forEach(([x, y], i) => {
    assert.ok(Math.abs(M.a * x - M.b * y + M.tx - ARCFACE_TEMPLATE[i][0]) < 1e-6);
    assert.ok(Math.abs(M.b * x + M.a * y + M.ty - ARCFACE_TEMPLATE[i][1]) < 1e-6);
  });
  assert.ok(Math.abs(M.scale - s) < 1e-9);
  assert.equal(estimateSimilarity([[1, 1], [1, 1], [1, 1], [1, 1], [1, 1]]), null);
});

test("yaw proxy is ~0 frontal and grows when the nose moves off-centre", async () => {
  const { yawProxy } = await esm("face-alignment.js");
  assert.ok(yawProxy([[30, 50], [70, 50], [50, 70], [35, 90], [65, 90]]) < 0.01);
  assert.ok(yawProxy([[30, 50], [70, 50], [68, 70], [35, 90], [65, 90]]) > 0.4);
});

test("SCRFD output tensors in any order are matched by shape, with letterbox scale applied", async () => {
  const { decodeOutputs } = await esm("face-detector.js");
  const size = 640, scale = 0.5, feat16 = 40, k16 = (5 * feat16 + 10) * 2, kps = [-1, -1, 1, -1, 0, 0, -1, 1, 1, 1];
  const outs = { s: [], b: [], k: [] };
  for (const stride of [8, 16, 32]) {
    const n = (size / stride) ** 2 * 2, sc = new Float32Array(n), bb = new Float32Array(n * 4), kp = new Float32Array(n * 10);
    if (stride === 16) { sc[k16] = 0.9; bb.set([2, 2, 2, 2], k16 * 4); kp.set(kps, k16 * 10); }
    outs.s.push({ data: sc, dims: [n, 1] }); outs.b.push({ data: bb, dims: [n, 4] }); outs.k.push({ data: kp, dims: [n, 10] });
  }
  const shuffled = [...outs.k, ...outs.s, ...outs.b].reverse();
  const [d] = decodeOutputs(shuffled, size, scale, 0.5, 0.4);
  assert.deepEqual(d.box, [(160 - 32) / scale, (80 - 32) / scale, (160 + 32) / scale, (80 + 32) / scale]);
  assert.deepEqual(d.kps[0], [(160 - 16) / scale, (80 - 16) / scale]);
  assert.deepEqual(d.kps[2], [160 / scale, 80 / scale]);
});
