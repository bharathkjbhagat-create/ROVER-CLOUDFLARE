# Face model licence checklist (spec section 12)

**No SCRFD, ArcFace, or anti-spoof model weights are bundled or approved for deployment.** The model files are not bundled; `scripts/fetch_face_models.py`
writes `licenseAcknowledged=true` only when you pass `--i-have-license`, and the browser refuses to load the models
otherwise. Every manifest entry carries `licenseStatus: UNVERIFIED` because the script cannot know your rights.

Open-source *code* does not imply that the pretrained *weights* may be used, redistributed or hosted publicly.
Complete one block per model **before** deploying, keep the evidence (licence text, invoice, e-mail) with your records,
and re-do it whenever a model file changes.

| Model file | What it is (default) | Known position (verify, do not rely on this table) |
|---|---|---|
| `det_500m.onnx` | SCRFD-500M face detector (InsightFace `buffalo_s`) | InsightFace code is MIT; its pretrained models are restricted to **non-commercial research purposes**. A non-commercial project description alone does not establish that its purpose and distribution qualify. Not approved for this deployment without written rights confirmation or another licensed model. |
| `w600k_mbf.onnx` | MobileFaceNet ArcFace, 512-d (InsightFace `buffalo_s`) | Same pretrained-model restriction; not approved for public hosting or use here based only on a non-commercial claim. Obtain rights for this exact use or choose suitable licensed weights. |
| `antispoof.onnx` (optional) | Operator-supplied presentation-attack CNN | No weights selected. Review the chosen model and its training data separately before adding it. |
| ONNX Runtime Web (`ort.all.min.mjs`) | Inference runtime from jsDelivr (pinned 1.20.1) | [Runtime code is MIT](https://github.com/microsoft/onnxruntime/blob/main/LICENSE). This does not license model weights. The browser supports a SHA-256 pin, but the default is unset; set it before relying on runtime integrity verification. |
| MediaPipe Face Landmarker (optional, **off**) | Landmark source, loaded from jsDelivr / Google storage | [SDK code is Apache-2.0](https://github.com/google-ai-edge/mediapipe/blob/master/LICENSE). Review the exact [model card](https://storage.googleapis.com/mediapipe-assets/Model%20Card%20MediaPipe%20Face%20Mesh%20V2.pdf) and bundle terms before enabling or redistributing its `.task` model. |
| `@vladmandic/face-api@1.7.15` fallback | TinyFaceDetector, 68-point landmarks and 128-value face descriptors, loaded from jsDelivr | [Package/repository code declares MIT](https://github.com/vladmandic/face-api/blob/master/LICENSE) and includes pretrained weights, but [upstream documentation](https://github.com/vladmandic/face-api/blob/master/TUTORIAL.md) identifies the weights as trained by davisking and does not clearly document training-data rights. This is an existing fallback; the code licence alone does not prove training-data clearance. |

## Verified rights decision (2026-12-06)

- The [InsightFace model-zoo licence statement](https://github.com/deepinsight/insightface/blob/master/python-package/docs/model_zoo.md#model-licenses)
  separates MIT-licensed code from pretrained weights restricted to non-commercial research. A project described as
  non-commercial is not enough evidence that public website deployment and model redistribution are within that grant.
- The proposed SCRFD/ArcFace weights therefore remain **not approved** for this repository's public model directory.
  The fetch script refuses to stage them without an explicit rights attestation; this flag is a user attestation, not
  an independent licence verification.
- OpenCV Zoo's [SFace directory](https://github.com/opencv/opencv_zoo/tree/main/models/face_recognition_sface)
  says all files there use Apache-2.0, but SFace is a different recognition model, not ArcFace. It has not been
  substituted because that would change the PDF's selected model, feature space, migration and threshold validation.
- No licence conclusion here is legal advice. Record the rights holder's written confirmation, a suitable grant, or
  an approved substitute model before adding weights to the served assets.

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
