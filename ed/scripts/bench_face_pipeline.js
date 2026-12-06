#!/usr/bin/env node
// Measures the MAIN-THREAD cost of the face pipeline (tracking + quality + 512-d cosine matching against a gallery +
// temporal + decision) per analysed frame, with synthetic worker output. It does NOT measure model inference
// (SCRFD / ArcFace), which needs real ONNX models on the target device: see docs/FACE_ARCFACE_DEPLOY.md.
// Usage: node scripts/bench_face_pipeline.js [galleryPeople=50] [frames=3000]
const { esm } = require("../tests/arcface_loader.js");
const core = require("../public/vision-core.js");
const people = Number(process.argv[2] || 50), frames = Number(process.argv[3] || 3000);
function rng(seed) { let s = seed; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296) - 0.5; }
const unit = (seed) => { const r = rng(seed), v = Float32Array.from({ length: 512 }, r); let s = 0; v.forEach(x => (s += x * x)); return v.map(x => x / Math.sqrt(s)); };
(async () => {
  const m = await esm("face-matching.js"), { FacePipeline } = await esm("face-pipeline.js"), { FACE_CONFIG } = await esm("face-model-config.js"), { ARCFACE_TEMPLATE } = await esm("face-alignment.js");
  const model = { name: "arcface", version: "bench", dim: 512 };
  const gallery = m.buildGallery(Array.from({ length: people }, (_, i) => ({ id: "p" + i, name: "P" + i, arcface: { model, quant: 127, descriptors: [m.quantize(unit(i + 1)), m.quantize(unit(i + 1))] } })), "bench");
  for (const nFaces of [1, 2, 4]) {
    const pipe = new FacePipeline({ config: FACE_CONFIG, core }); pipe.setGallery(gallery, []);
    const kps = (cx, cy) => ARCFACE_TEMPLATE.map(([x, y]) => [cx + (x - 56) * 1.4, cy + (y - 56) * 1.4]);
    const embs = Array.from({ length: nFaces }, (_, i) => unit(1 + i));
    let total = 0;
    for (let f = 0; f < frames; f++) {
      const faces = embs.map((e, i) => ({ box: [60 + i * 150, 100, 180 + i * 150, 250], score: 0.95, kps: kps(120 + i * 150, 175), metrics: { sharpness: 100, luma: 120, contrast: 40 }, embedding: e }));
      const t0 = process.hrtime.bigint();
      pipe.ingest({ w: 640, h: 480, faces }, f * 300); pipe.results(f * 300, { scale: 1 });
      total += Number(process.hrtime.bigint() - t0) / 1e6;
    }
    console.log(`${nFaces} face(s), gallery ${people} people x 2 samples: ${(total / frames).toFixed(3)} ms per frame on the main thread (${frames} frames)`);
  }
})();
