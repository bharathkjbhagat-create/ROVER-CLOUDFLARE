# DEFENX face-AI integration report

## Repository and status

- Repository: `bharathkjbhagat-create/ROVER-CLOUDFLARE`
- Branch: `feat/free-face-models` (PR #111 remains a draft)
- Starting branch revision: `0a825fd2ce31a763068c49e9f0071971be22f846`
- Integrated code revision: `15fdba1` (`Integrate gated SCRFD ArcFace face pipeline`)
- Feature code integrated on this branch; no merge or production deployment was performed.
- This report separates tested code paths from real model and production evidence. All model-driven browser tests use stubs and synthetic inputs.

## Implemented

- Browser worker pipeline: SCRFD decoding/NMS, five-point alignment and quality checks, ArcFace 512-d embeddings, cosine similarity with best/runner-up margin, version-matched galleries, temporal confirmation, identity-switch protection, and face tracking.
- ONNX Runtime Web worker lifecycle: WebGPU selection with WASM fallback, model and runtime hash checks, manifest/license acknowledgement gate, HTTPS guard, stale-frame dropping, backpressure, transient retry/recovery, and load/inference metrics.
- Existing dashboard integration: keeps the current camera, dashboard, face-api fallback, COCO-SSD/object path, and existing alert gate. The dashboard button count remains 83; no camera or alert subsystem was duplicated.
- Safe decisions and alerts: known, unknown, unclear, unverified, suspected-spoof, model-unavailable, and camera-error outcomes. Inference failure and incomplete templates do not become unknown-person alerts; spoof alerts are never marked live.
- Enrollment: legacy 128-d face-api and versioned 512-d ArcFace descriptors are tagged and never compared across feature spaces. ArcFace upgrade keeps existing data for rollback; administrator-only rollback, confirmed legacy-data purge, explicit dry-run/confirmed retention purge, audit entries, and consent checks are implemented.
- Durable Object storage: encrypted profile ciphertext is stored under per-profile keys, with a small metadata index and restart-safe migration from the previous single-list format. The limit remains 50 profiles; the new per-profile value cap is 120,000 characters. Unit tests use a fake storage adapter; the Cloudflare runtime migration has not been exercised.
- Privacy and licensing: no face embeddings are placed in ordinary event payloads or application audit text. Model files are not included. The license checklist marks rights as unverified; the browser will not start the model pipeline unless the manifest acknowledgement and integrity checks pass.
- Performance safety: ROI processing is implemented but disabled by default. MediaPipe and the optional anti-spoof CNN are also disabled unless explicitly configured.

## Files changed in this update

- `public/ai-vision.js`, `public/detection-events.js`, `public/face-recognition.js`, `public/index.html`, `public/vision-core.js`, `public/arcface-bridge.js`, and all modules under `public/arcface/`
- `src/app.py`, `src/worker.py`, `src/face_enrollment_store.py`
- `scripts/check_performance_budget.py`, `scripts/bench_face_pipeline.js`, `scripts/calibrate_face_threshold.py`, `scripts/fetch_face_models.py`
- Face-AI logic, storage, manifest, retention, static, and stub-browser tests under `tests/`
- `.github/workflows/security-regression-tests.yml`, `.github/workflows/performance-validation.yml` (face suites and isolated browser dependencies), `docs/FACE_ARCFACE_DEPLOY.md`, `docs/FACE_MODEL_LICENSES.md`, this report
- Removed the PR's YuNet/SFace-only gate and its stale migration/evidence documents because that model path did not implement the PDF's SCRFD/ArcFace requirement.

## Verification on this checkout

| Check | Result | Scope |
|---|---:|---|
| Python unit tests | 269 passed, 0 failed | Full `test_*.py` discovery |
| Face-AI JavaScript logic | 47 passed, 0 failed | Synthetic embeddings and stub runtime; not recognition accuracy |
| ArcFace worker browser test | 14/14 passed | Headless Chromium; stub ORT/models; exercises recovery, WASM fallback, integrity, and pipeline wiring |
| Dashboard face-AI browser test | 27/27 passed | Flask + synthetic camera and stub models; confirms enrollment, decisions, alerting, purge, recovery, and dashboard wiring |
| Python compile | Passed | `src/app.py`, `src/worker.py`, `src/face_enrollment_store.py`, `src/biometric_crypto.py` |
| Frontend performance budgets | Passed | Source byte budgets only; not device performance |
| Frontend asset build | Passed | Existing embedded WebP assets externalized |
| JavaScript syntax and diff whitespace | Passed | Changed browser scripts; `git diff --check` |


## Latest PR workflow status

- Checked PR head: `35bd1bf17ec60d7cc9827cd9ee750a83a66ed610`.
- GitHub software/security regression workflow: passed, including browser tests with stubs and full Python test discovery.
- GitHub frontend performance workflow: passed.
- Read-only browser audit: passed.
- Cloudflare Workers Builds preview: failed before preview became available. The build command runs `npx wrangler preview` without bundling the Python Workers SDK used by the existing `workers.wsgi` Flask adapter. Without the SDK it fails with `No module named 'workers'`; a temporary built-in SDK flag removed `wsgi`, so that config change was reverted. This is a build-environment/configuration gap, not evidence of a production deployment. The repository's existing secure-preview workflow uses PyWrangler, but it is scoped to a different branch and did not run for this PR.
- No Cloudflare preview runtime or Durable Object migration was verified. No production deployment was performed.
The Flask browser harness does not implement Cloudflare Durable Object WebSockets. Its expected local WebSocket 400 is isolated in the browser test; the live Worker's WebSocket behavior remains unverified.

## Not verified / acceptance remains incomplete

- No SCRFD or ArcFace weights were run. No model weights or manifest are committed or deployed.
- The referenced InsightFace-derived weights are described as non-commercial research weights; redistribution, public hosting, and commercial-use rights for this project have not been verified. Do not enable or deploy them without a documented license review or approved substitute models.
- The manifest gate and hash checks are tested with fake assets only. Real model signatures, detection quality, recognition accuracy, FAR, FRR, TPR, detection recall, and spoof detection rates have not been measured.
- The anti-spoof CNN is only an adapter; no CNN weights or real print/replay evaluation are present. MediaPipe is off by default.
- Performance numbers are stub-browser timings only. No real WebGPU run, physical camera evaluation, Android/iPhone validation, or representative-device memory/CPU/GPU measurement was performed.
- Per-profile Durable Object storage behavior is unit-tested against a fake storage object, not an actual Cloudflare preview. No live website or Worker deployment was inspected.
- Therefore PDF final acceptance criteria requiring real model inference, calibrated accuracy, cross-device validation, and verified deployment are **not met**.

## Deployment and rollback

- Deployment status: not deployed; no live URL verified. PR #111 stays draft. Production was not merged or deployed.
- Per-profile ArcFace rollback: `DELETE /api/face-enrollments/<id>/arcface` while legacy data remains.
- Whole feature rollback: revert the face-AI integration commits on the feature branch. Keep the pre-existing face-api path intact.
- Legacy descriptor purge is irreversible for that profile and is allowed only after valid ArcFace data exists; after purge, re-enrollment is required to restore legacy matching.

## Required before acceptance

1. Complete and record rights review for each actual model and its weights.
2. Test the Durable Object migration and CRUD operations in an isolated Cloudflare preview.
3. Run the actual licensed SCRFD/ArcFace files in the target browsers and measure accuracy, latency, memory, and recovery.
4. Test authorized spoof materials and supported real devices; calibrate thresholds with a representative dataset.
5. Verify the production candidate only after approval, then record the live deployment evidence. No deployment was attempted in this task.
