# DEFENX face-model licenses and attribution

## Chosen stack

The integration uses OpenCV Zoo YuNet for face detection and OpenCV Zoo SFace for identity embeddings. It does not use InsightFace, ArcFace, SCRFD, or the prior face-api models. The selected licenses permit use and redistribution without requesting individual permission. They do not guarantee that a particular use complies with every local privacy, biometric, or consumer law.

| File | Purpose | License and verified source | Pinned SHA-256 |
|---|---|---|---|
| `face_detection_yunet_2023mar.onnx` | Face detection | MIT; OpenCV Zoo `models/face_detection_yunet/LICENSE`, commit `48b10fa505aeb51fbd127fc60a5c660040e823b7` | `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4` |
| `face_recognition_sface_2021dec_int8.onnx` | 128-value identity embedding (SFace/MobileFaceNet) | Apache License 2.0; OpenCV Zoo `models/face_recognition_sface/LICENSE`, same pinned commit | `2b0e941e6f16cc048c20aee0c8e31f569118f65d702914540f7bfdc14048d78a` |
| `opencv-5.0.0.js` | Browser inference runtime | Apache License 2.0; `@techstark/opencv-js@5.0.0-release.1` | `b873c8211421da7b9bf41ae157a923f05a46a0b8d3e5904c44c6f3ad6d39a1bd` |
| `face_landmarker.task` | Face landmarks for blink, mouth, and head-turn cues; not identity or anti-spoof proof | Apache License 2.0; official MediaPipe Face Landmarker model card and MediaPipe notices | `64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff` |
| MediaPipe Tasks Vision JS/WASM | Landmark runtime | Apache License 2.0; `@mediapipe/tasks-vision@0.10.21` (Apache-2.0; pinned local JS/WASM distribution) | Runtime distribution pinned in repository; model hash checked at load |

The ONNX models are from the same exact OpenCV Zoo commit, and the fetch script rejects a file with any other hash. Their upstream notices are kept beside the model files at `public/models/face/LICENSE-YUNET.txt` and `LICENSE-SFACE.txt`. Apache notices and full licenses are included beside each vendored runtime under `public/vendor/`. `docs/FACE_MODEL_LICENSES.md` and `manifest.json` record source, license, role, and hash.

## What the licenses mean for this project

MIT and Apache-2.0 are permissive open-source licenses. Their grants are not restricted to research-only or non-commercial projects, and no individual request or purchase is required to use or redistribute these selected files under the license terms. A non-commercial project is therefore permitted by these licenses, but the permission comes from the licenses themselves, not from the project's non-commercial label.

When distributing these files, keep the license and applicable copyright/attribution notices with them. Apache-2.0 additionally requires a copy of the license, preservation of applicable notices, marking modified files, and carrying forward any applicable upstream NOTICE text. The pinned OpenCV.js package did not contain an upstream NOTICE file. The pinned MediaPipe 0.10.21 npm tarball also contained no NOTICE file; its bundled `NOTICE.txt` is a project attribution statement that records this and does not misrepresent it as upstream text. The model files are unmodified. Do not use the upstream project names or marks to imply endorsement.

Both licenses include warranty/liability disclaimers. Neither license promises model accuracy, fairness, security, or permission to collect a particular person's face data. This repository requires documented consent before enrollment, encrypts enrollment payloads in admin-only storage, keeps camera inference local to the browser, and preserves existing IDs and historic records during model migration. Deployment owners remain responsible for applicable privacy and biometric rules.

## Privacy and network behavior

The browser integration downloads its model/runtime assets from this site and performs detection, embedding, and landmark inference in the browser. A local Chromium test blocks all non-local requests and confirms the actual OpenCV/YuNet/SFace, MediaPipe WASM/task, and worker paths initialize without third-party requests. The selected MediaPipe Tasks Vision Web SDK release is pinned to 0.10.21. On June 10, 2026, a MediaPipe collaborator said the then-current Web SDK did not include telemetry, while Google was considering future collection; Google's broader MediaPipe terms describe API usage and performance metrics. The exact pinned 0.10.21 files were exercised in Chromium with all off-site requests blocked, and no off-site requests occurred in that tested initialization/inference path. Recheck the exact package and repeat that test before any upgrade. This local check does not cover unrelated site code, hosting/CDN infrastructure, or browser extensions in production.

References: [Google MediaPipe terms and privacy details](https://developers.google.com/edge/mediapipe/legal/tos), [MediaPipe maintainer discussion](https://github.com/google-ai-edge/mediapipe/issues/6306), [pinned package release](https://www.npmjs.com/package/@mediapipe/tasks-vision/v/0.10.21).

## Attribution and included notices

- YuNet detector and weights: copyright notice from the MIT license is retained in `public/models/face/LICENSE-YUNET.txt`.
- SFace model and weights: Apache-2.0 copy is retained in `public/models/face/LICENSE-SFACE.txt`.
- OpenCV.js runtime: Apache-2.0 copy is retained in `public/vendor/opencv-5.0.0-LICENSE.txt`.
- MediaPipe runtime: package license and NOTICE are retained in `public/vendor/mediapipe/LICENSE.txt` and `NOTICE.txt`.
- MediaPipe landmark model: Apache-2.0 model-card attribution is referenced in `public/models/face/manifest.json`; the original model is not modified.

## Excluded model families

InsightFace's pretrained model weights have a separate non-commercial research restriction, even though its code is MIT. Those weights are not used or included. No separate anti-spoof neural-network weights are included; liveness uses a random action challenge with MediaPipe landmarks, which is not a guarantee against presentation attacks. The production face-decision configuration now requires a validated CNN live-candidate result in addition to the challenge. Since no approved CNN is bundled, production recognition and confirmed unknown-person alerts remain UNVERIFIED until an appropriately licensed model is integrated and validated. This is an intentional fail-closed release gate, not a claim that CNN anti-spoofing is already implemented. The prior face-api model and weights are no longer loaded. Any old embeddings remain encrypted and attached to the same profile ID, but cannot be compared to SFace because they occupy different feature spaces.

## Reproducibility

Run `python scripts/fetch_face_models.py` to retrieve the two model files from the pinned OpenCV Zoo revision and regenerate `public/models/face/manifest.json`. The script checks the two models, OpenCV.js, and landmark model against fixed SHA-256 values and verifies the 25 MiB per-file static asset limit. The MediaPipe JavaScript/WASM release is separately pinned and vendored; its npm package integrity is recorded in the delivery report. The browser checks the manifest and each model/runtime hash before inference. Review the exact upstream license files again whenever a pinned revision, package, or model hash changes.

## Follow-up review of exact-model alternatives (2026-12-06)

A second license/provenance review was performed before changing the model stack:

- **SCRFD:** the public SCRFD ONNX model card points back to InsightFace pretrained checkpoints. A permissive license displayed by a repackaging repository does not override the upstream pretrained-weight restriction. The separate code license is not a license for those weights. Do not bundle these weights without a written rights basis covering the exact checkpoint and redistribution. See [SCRFD model card and upstream provenance](https://huggingface.co/RuteNL/SCRFD-face-detection-ONNX) and [InsightFace model-weight terms summarized in UniFace's attribution review](https://yakhyo.github.io/uniface/license-attribution/).
- **ArcFace:** InsightFace's ArcFace checkpoints carry the same non-commercial-research-only weight restriction. An Apache-2.0 AuraFace ONNX export is a possible ArcFace-*style* alternative, but it is not the exact InsightFace ArcFace checkpoint; its published ONNX file is about 260.7 MB, which is larger than Cloudflare's 25 MiB per-file static asset limit. It would require a separately approved storage/hosting design and migration of all enrolled embeddings into the new feature space. See [AuraFace model card](https://huggingface.co/imagent/auraface-onnx) and [AuraFace release explanation](https://huggingface.co/blog/isidentical/auraface).
- **CNN anti-spoof:** MiniFASNetV2 has an Apache-2.0 upstream project and is a plausible candidate, but the candidate's preprocessing/export, exact weight provenance, training-data rights, attack coverage, and accuracy on this deployment still require validation. A license label alone is not evidence that a model is robust enough for production. A third-party ONNX conversion reports an Apache-2.0 license and an ONNX hash, but it is a conversion rather than a deployment-specific validation. See [upstream MiniFASNet project](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing), [upstream license](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing/blob/master/LICENSE), and [ONNX conversion/model card](https://huggingface.co/garciafido/minifasnet-v2-anti-spoofing-onnx).

**Decision:** no replacement weights are being silently introduced. The existing production gate remains fail-closed until the exact selected artifacts, data provenance, preprocessing, runtime compatibility, security/integrity hashes, and real attack-test evidence are reviewed. If the project owner supplies a license grant for InsightFace weights, or chooses a different explicitly approved model family, the integration can proceed against that specific artifact. Non-commercial project status alone does not establish that a use qualifies as non-commercial research.
