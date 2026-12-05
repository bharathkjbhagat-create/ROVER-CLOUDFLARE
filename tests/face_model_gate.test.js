const assert = require("node:assert/strict");
const gate = require("../public/face-model-gate.js");
const valid = {
  schemaVersion: 1, provider: "opencv-zoo", revision: "a1b2c3d4", licenseAcknowledged: true,
  rightsReview: { codeLicense: "verified", weightsLicense: "verified", trainingData: "reviewed" },
  models: {
    detector: { id: "yunet", file: "yunet.onnx", source: "https://example.org/yunet", sha256: "a".repeat(64), license: "MIT" },
    recognizer: { id: "sface", file: "sface.onnx", source: "https://example.org/sface", sha256: "b".repeat(64), license: "Apache-2.0" }
  }
};
assert.deepEqual(gate.validateManifest(valid), { ok: true, errors: [] });
assert.equal(gate.validateManifest(null).ok, false);
assert.ok(gate.validateManifest({ ...valid, licenseAcknowledged: false }).errors.includes("license_not_acknowledged"));
assert.ok(gate.validateManifest({ ...valid, models: { ...valid.models, recognizer: { ...valid.models.recognizer, id: "arcface" } } }).errors.includes("unsupported_recognizer"));
assert.equal(gate.cosine([1, 0], [1, 0]), 1);
assert.equal(gate.cosine([1, 0], [0, 1]), 0);
assert.throws(() => gate.compare({ meta: { model: "sface", revision: "r1", preprocessing: "p1", dimension: 2 }, vector: [1, 0] }, { meta: { model: "arcface", revision: "r1", preprocessing: "p1", dimension: 2 }, vector: [1, 0] }), /cross_model_embedding_rejected/);
assert.throws(() => gate.cosine([NaN], [1]), /embedding_non_finite/);
console.log("face-model-gate: 8 assertions passed");
