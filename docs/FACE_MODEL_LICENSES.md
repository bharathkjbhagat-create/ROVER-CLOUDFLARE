# Face model licence checklist (spec section 12)

**Nothing in this repository verifies any licence.** The model files are not bundled; `scripts/fetch_face_models.py`
writes `licenseAcknowledged=true` only when you pass `--i-have-license`, and the browser refuses to load the models
otherwise. Every manifest entry carries `licenseStatus: UNVERIFIED` because the script cannot know your rights.

Open-source *code* does not imply that the pretrained *weights* may be used, redistributed or hosted publicly.
Complete one block per model **before** deploying, keep the evidence (licence text, invoice, e-mail) with your records,
and re-do it whenever a model file changes.

| Model file | What it is (default) | Known position (verify, do not rely on this table) |
|---|---|---|
| `det_500m.onnx` | SCRFD-500M face detector (InsightFace `buffalo_s`) | InsightFace pretrained weights are published for **non-commercial research**; code under MIT. |
| `w600k_mbf.onnx` | MobileFaceNet ArcFace, 512-d (InsightFace `buffalo_s`) | Same: weights **non-commercial research**. A commercial DEFENX needs a licence from the rights holder or different, licensed models. |
| `antispoof.onnx` (optional) | Operator-supplied presentation-attack CNN | Unknown: you choose it, you record it. |
| ONNX Runtime Web (`ort.all.min.mjs`) | Inference runtime from jsDelivr (pinned 1.20.1) | Open-source (MIT). Self-host it to remove the third-party request. |
| MediaPipe Face Landmarker (optional, **off**) | Landmark source, loaded from jsDelivr / Google storage | Apache-2.0 code; check the model card for the `.task` file before enabling. |

## Per-model review (fill in)

For each model: **name / version / source URL / date reviewed / reviewer**

- [ ] Code licence read and compatible with DEFENX's distribution
- [ ] **Weights** licence read (separate from the code licence)
- [ ] Redistribution of the weights allowed
- [ ] Public hosting on the DEFENX origin allowed
- [ ] Commercial use allowed (or a commercial licence obtained: reference ______)
- [ ] Attribution / notice requirements added to the product or documentation
- [ ] Training-data or privacy conditions reviewed (face datasets often carry their own terms)
- [ ] Decision recorded: **approved / substitute model / not approved**

If a model is not approved, replace the file (same name, or edit `public/arcface/face-model-config.js`), re-run
`fetch_face_models.py`, re-enrol people (embeddings are model-specific) and re-calibrate thresholds.
