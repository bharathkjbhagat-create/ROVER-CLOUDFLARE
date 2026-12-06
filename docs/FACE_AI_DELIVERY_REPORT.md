# DEFENX face-recognition integration delivery report

## Implementation

- Selected the freely redistributable OpenCV Zoo YuNet face detector (MIT) and SFace recognizer (Apache-2.0) after excluding InsightFace's research-restricted pretrained weights.
- Added locally hosted OpenCV.js/WASM and MediaPipe Face Landmarker runtime/model assets. Pinned MediaPipe Tasks Vision to 0.10.21 (Apache-2.0; npm integrity `sha512-TuhKH+credq4zLksGbYrnvJ1aLIWMc5r0UHwzxzql4BHECJwIAoBR61ZrqwGOW6ZmSBIzU1t4VtKj8hbxFaKeA==`) to avoid newer Web SDK telemetry behavior; the pinned package had no upstream NOTICE file, and that fact is recorded in the included attribution notice.
- Replaced the live browser and enrollment paths with YuNet/SFace. Camera frames remain in the browser; the model and landmark assets load from this site rather than a CDN.
- Added SHA-256 checks for the two face models, OpenCV.js, and the MediaPipe landmark task file. Pinned versions/source and license metadata are recorded in `public/models/face/manifest.json`.
- Existing UUIDs, encrypted photos, legacy descriptors, and historic ArcFace blocks are preserved on migration. A same-name profile is upgraded in place by adding SFace templates. Old model vectors are not compared with SFace; profiles without compatible SFace data remain unverified and suppress unsafe unknown-person alerts.
- Kept administrator consent, encrypted Durable Object storage, audit events, explicit deletion, and retention behavior. Added a SFace-only create endpoint path and ID-preserving append/rollback API behavior.
- Added unit, storage, manifest/license, and real Chromium runtime tests. Updated the project test runner to include face logic and real-model browser verification.

## License decision and required notices

YuNet's model files are under MIT; SFace's model files are under Apache-2.0. OpenCV.js and MediaPipe runtime/model files are Apache-2.0. These licenses allow use and redistribution without individual permission requests, including in a non-commercial project. Retain the accompanying license/copyright notices and Apache NOTICE information when redistributing. The applicable full license files are next to the model/runtime assets. No commercial-only or research-only model weights are bundled.

This is a software license review, not a determination of biometric/privacy-law compliance. Operators still need documented subject consent (already required by the enrollment flow) and must follow local law. License grants do not establish recognition accuracy or fairness.

## Verification

- `python -m unittest discover -s tests -p 'test_*.py'`: 274 tests passed.
- `node --test`: 110 tests passed.
- `python tests/browser_sface_runtime.py`: passed in real Chromium with third-party requests blocked; local OpenCV/YuNet/SFace, MediaPipe JS/WASM/task, and worker all initialized. SFace returned a normalized 128-value embedding.
- `python -m py_compile` on changed Python files: passed. `git diff --check`: passed. `npm run build` after installing the declared dependencies without changing the lockfile: passed.

The real Chromium smoke test passed on 2026-12-06 with third-party requests blocked: OpenCV loaded, YuNet returned 0 detections on the blank frame, SFace returned a unit-normalized 128-value vector, MediaPipe initialized from local WASM and model files, and the worker reported SFace/128 dimensions. The same browser verification is part of `scripts/run_all_tests.sh`.

These checks verify software behavior and model loadability, not real-camera detection recall, person-level accuracy, demographic parity, anti-spoof guarantees, device performance, or a production deployment. Matching thresholds remain uncalibrated. There is no CNN anti-spoof model. The feature has not been deployed to production.


## Explicit PDF architecture deviations

The current licensed fallback is **not an exact implementation of every named model/runtime in the PDF**:

- Active detector: YuNet, not SCRFD. A SCRFD output decoder exists in the repository, but it is not the active detector and no approved SCRFD weights are bundled.
- Active recognizer: OpenCV Zoo SFace (128-dimensional), not an ArcFace model. SFace is a face-embedding recognizer, but it is not interchangeable with ArcFace and does not satisfy a requirement that specifically mandates ArcFace.
- Active inference runtime: OpenCV.js/WASM in a Web Worker. face-ai-runtime.js contains ONNX Runtime Web loading/provider utilities, but the production worker does not use them. Therefore the PDF's ONNX Runtime Web + WebGPU/WASM provider-selection requirement is not yet satisfied; WebGPU inference is not active.
- These substitutions were selected to avoid distributing InsightFace-derived SCRFD/ArcFace pretrained weights under a research-only/non-commercial restriction without a verified rights basis. The fact that the project is described as non-commercial does not by itself establish that it qualifies as permitted non-commercial research or authorize public redistribution.
- If exact SCRFD + ArcFace + ONNX Runtime Web conformance is mandatory, the remaining work is to secure weights with rights appropriate to this deployment (or obtain a license), integrate them through ONNX Runtime Web, and pass real browser/device validation. Do not silently label YuNet/SFace as SCRFD/ArcFace.

This is an explicit conformance gap, not a hidden implementation detail. The existing YuNet/SFace code is a functioning browser inference alternative with local assets and integrity checks, but it cannot be reported as a completed implementation of the PDF's specifically named SCRFD/ArcFace/ONNX Runtime stack.

## Current acceptance status (2026-12-06)

- Active implementation branch: `feature/defenx-face-acceptance-gates`.
- Latest reviewed commit before this report refresh: `612205516453835fbe6009b24a3abe2ff8131111`.
- Draft pull request: [#116](https://github.com/bharathkjbhagat-create/ROVER-CLOUDFLARE/pull/116); it is open, unmerged, and not deployed to production.
- GitHub checks on commit `612205516453835fbe6009b24a3abe2ff8131111` all completed successfully: Cloudflare Workers build, browser audit, software tests, frontend performance, and face-AI tests. The prior full software-test run also passed, including ESP32 compilation, backend smoke tests, Chromium worker/dashboard integration tests, and authentication/security regression tests.
- Automated tests establish build and regression status only. Browser integration tests use stub models for some flows; the real-model Chromium smoke test verifies local model/runtime initialization and a blank-frame worker pass, not biometric accuracy or anti-spoof effectiveness.
- The preview build is not a production deployment. No production deployment or production secret change was made.
- Production liveness is intentionally fail-closed because no approved CNN anti-spoof weights are bundled. Confirmed identity acceptance and confirmed unknown-person alerts remain unavailable until a compatible anti-spoof model is licensed, integrated, and validated.

## Remaining acceptance work

1. Obtain a CNN anti-spoof model and training-data rights appropriate for this project's actual deployment and redistribution. Non-commercial status alone does not prove eligibility under a non-commercial-research restriction. Integrate the approved model and evaluate it against authorized print, display, replay, and other presentation-attack samples.
2. Decide whether the PDF's exact SCRFD + ArcFace + ONNX Runtime Web stack is mandatory. If it is, obtain weights with rights appropriate to deployment (or a license), then replace the current YuNet/SFace/OpenCV.js production path and validate the ONNX Runtime Web worker with WebGPU and WASM fallback. Do not treat SFace as ArcFace or compare embeddings across model spaces.
3. Collect representative, explicitly consented camera data and calibrate FAR, FRR, TPR, detection recall, match/unknown thresholds, and best-versus-second-best margin. Do not treat synthetic tests or published reference thresholds as accuracy evidence.
4. Run physical-device tests on Android Chrome, compatible iPhone browsers, desktop Chrome/Edge, WebGPU, and WASM fallback; record frame rate, latency, memory, and recovery measurements.
5. Execute and document a real enrollment migration/rollback against a controlled copy of the existing Durable Object data, including profile-ID and legacy-record preservation.
6. Verify the Cloudflare preview in supported browsers, then obtain explicit owner approval before any production deployment and verify the live production URL afterward.

The remaining items require rights evidence, authorized biometric test data, physical devices, or deployment-owner approval; they cannot be truthfully closed by code changes or synthetic CI tests alone. Do not mark the PDF's final acceptance criteria complete until the evidence above exists.

## Follow-up verification — 2026-12-06

- Latest branch commit inspected: `9b3f0235a1310e8f22877a3addd6cd75635bcda5` (`ci(face-ai): test pinned MiniFASNet asset provenance`).
- GitHub Actions run [47631043360](https://github.com/bharathkjbhagat-create/ROVER-CLOUDFLARE/actions/runs/47631043360) completed successfully. Its face pipeline/liveness regression tests, release-evidence gate tests, and MiniFASNet pinned-asset provenance tests all passed.
- The MiniFASNet downloader pins an upstream revision, expected file size and SHA-256, and checks the downloaded LICENSE text for Apache License wording. Its own module documentation explicitly says it installs an asset only; it does not integrate inference or certify anti-spoof performance.
- Re-inspection of `public/arcface/face-ai-worker.js` confirms the production worker still initializes `YuNetSFaceEngine`, reports `antispoof: false`, and does not import or invoke `face-ai-runtime.js` or `AntiSpoofEngine`. The current manifest also does not list `minifasnet_v2.onnx`. Therefore the MiniFASNet work is provenance preparation only, not a live production anti-spoof integration.
- `public/arcface/face-antispoof.js` contains a configurable ONNX inference adapter, but it is not wired into the active worker. The ORT runtime helper and its tests exist, but the active worker does not load ORT or use WebGPU/WASM providers.
- No claims of CNN spoof detection, live WebGPU inference, calibrated identity accuracy, physical-device acceptance, or production deployment are justified by this CI run. Production liveness remains fail-closed as configured.

### Next code integration boundary

Before enabling anti-spoof acceptance, vendor/pin a browser-compatible ONNX Runtime Web build and its required WASM binaries under the project's static asset constraints; add the MiniFASNet file and exact license/hash metadata to the production manifest; implement the model-specific input normalization and output class mapping in the worker; connect per-face scores to `FacePipeline`; and add real-model worker tests. Until all of those steps and authorized attack-set validation pass, keep `antispoof.required = true` and do not enable identity acceptance or unknown-person alerts.

## Follow-up implementation — 2026-12-06 (MiniFASNet metadata audit)

- Verified the pinned MiniFASNet-V2 ONNX model card, exact repository revision, model SHA-256, byte size, 80×80 BGR float32 input, and three-class output order. The published class order is `[live, print-attack, replay-attack]`, so the live class index is **0**.
- Corrected the candidate adapter configuration from live index 1 to live index 0. This is a metadata/preprocessing correction only; it does not activate CNN inference.
- Added the candidate model's pinned SHA-256, size, source revision, Apache-2.0 license URL, input contract, and class order to the checked-in face manifest and to `scripts/fetch_face_models.py`, so regenerating the manifest no longer drops this provenance record.
- Added a regression test asserting the manifest's candidate hash/size/class order and checking that the active worker still does not claim to instantiate `AntiSpoofEngine`.
- The candidate remains explicitly marked **CANDIDATE**, not approved for production. The ONNX Runtime Web JS/WASM runtime is still not vendored, the worker still does not load this model, and no real attack-set/device evaluation has been performed. Do not infer active anti-spoofing from the manifest entry or passing metadata tests.
- The third-party model card and Apache-2.0 file are pinned at [the model card](https://huggingface.co/garciafido/minifasnet-v2-anti-spoofing-onnx) and [the exact revision's license](https://huggingface.co/garciafido/minifasnet-v2-anti-spoofing-onnx/blob/d29c87568ca9b5662da803b10f217c4db20b142b/LICENSE). The license permits reproduction and redistribution subject to its terms, but the license declaration alone does not establish training-data rights, suitability, fairness, or anti-spoof effectiveness for DEFENX.

- CI correction: the first run after changing MiniFASNet's live-class index exposed a stale unit-test fixture that still treated output index 1 as LIVE. The fixture was corrected to match the pinned model card's `[live, print, replay]` order. The latest face-AI workflow on commit `2e5f4c7a54cd670246f74f0b813c5f1e2839888e` passed all three jobs/steps (face pipeline/liveness tests, release-evidence gate tests, and MiniFASNet provenance tests): [run 47632546060](https://github.com/bharathkjbhagat-create/ROVER-CLOUDFLARE/actions/runs/47632546060). This validates the corrected test/config metadata, not real CNN inference or the remaining external acceptance criteria.
