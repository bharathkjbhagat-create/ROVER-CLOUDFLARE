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

## Branch and release boundary

Implementation is on `feature/defenx-face-recognition-pdf-spec`. Commit and push destination are recorded in the final handoff. Production deployment and secrets were not changed.
