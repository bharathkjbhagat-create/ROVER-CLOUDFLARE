# DEFENX face AI: SCRFD + ArcFace pipeline (deploy, operate, calibrate, roll back)

Browser-side face recognition: SCRFD detection, 5-point alignment, ArcFace embeddings, cosine matching, ByteTrack-style
tracking, temporal verification, liveness / anti-spoof evidence and a decision engine. Runs in a Web Worker on ONNX
Runtime Web (WebGPU where available, WASM otherwise). No Python, local server or user-facing setup.

> **Status:** the code, wiring and decision logic are tested with a *stubbed* ONNX runtime and synthetic camera/embeddings.
> **No real SCRFD/ArcFace weights were run** in the build environment (no network). Real-camera accuracy, real inference
> speed, WebGPU, iPhone Safari and the live Cloudflare deployment are **not verified**. Do the checklist at the end first.

## Pipeline (what runs where)
```
camera -> downscale (<=640 px) -> [worker] SCRFD detect -> quality metrics -> align -> ArcFace embed (+ anti-spoof CNN, optional)
       -> [main] tracker -> quality verdict -> cosine match (+ margin) -> temporal verification
       -> liveness fusion (live challenge / CNN / picture cues) -> decision engine -> existing DEFENX results + AlertGate
```
Only one frame is in flight; frames arriving while the worker is busy are dropped (never queued). The existing COCO-SSD /
YOLO object pipeline is untouched and separate. face-api.js stays loaded as: the fallback matcher, the source of 68-point
liveness landmarks (until MediaPipe is enabled), and the matcher for not-yet-migrated profiles.

| Module (`public/arcface/`) | Responsibility |
|---|---|
| `face-model-config.js` | every model file, runtime option and threshold (all **uncalibrated** defaults) |
| `face-ai-runtime.js` | ONNX Runtime Web load (optional SHA-256 pin), manifest + licence gate, SHA-256-verified models, WebGPU->WASM incl. run-time fallback |
| `face-ai-worker.js` | worker entry: `analyze` (live) and `embedImage` (enrolment) |
| `face-preprocessing.js` / `face-detector.js` | letterbox + normalisation; SCRFD decode, NMS, clamping |
| `face-alignment.js` / `face-quality.js` | similarity alignment, pose + alignment-fit checks; size/score/pose/blur/light/contrast/edge verdicts |
| `arcface-engine.js` / `face-antispoof.js` | embedding; optional presentation-attack CNN adapter |
| `face-matching.js` | cosine similarity, best-vs-second margin, int8 storage, model/version-safe gallery |
| `face-tracking.js` / `face-temporal.js` | Kalman + Hungarian two-stage tracker; N-observation confirmation with spacing and switch prevention |
| `face-liveness.js` | CNN aggregation, liveness fusion, optional MediaPipe Face Landmarker adapter |
| `face-alert-engine.js` / `face-pipeline.js` | decision rules (Cases A-E), health monitor; main-thread orchestration |

## Decisions (spec Cases A-E)
| Case | Condition | Result | Alert |
|---|---|---|---|
| A known | clear face, similarity >= match AND margin, confirmed over >= 3 spaced observations, live | `FACE RECOGNIZED` | none |
| B unknown | clear face, >= 4 consistent observations below `unknown`, live | `UNKNOWN PERSON` | `unknown_person` / `unknown_no_mask` (once per track, AlertGate de-dupes) |
| C unclear | too small / blurred / dark / low contrast / profile / partly outside frame | `FACE NOT CLEAR` | none |
| uncertain | between thresholds, conflicting names, or 12 s without a verdict | `UNVERIFIED` | none |
| D spoof | picture-in-screen cue **or** anti-spoof CNN says spoof (even if the challenge passed) | `SPOOF SUSPECTED` | `spoof_suspected` (never marked live) |
| E failure | worker/inference failure (3 consecutive) or camera error | `AI UNAVAILABLE` / `CAMERA ERROR` | `model_failure` / `camera_failure`, once per episode |

Never "unknown" because something failed: a missing model answer is `null`, and an unknown verdict needs **every**
expected matcher (ArcFace gallery and, for un-migrated people, the legacy gallery) to agree. Known-but-no-live-action stays
`UNVERIFIED`. When ArcFace fails mid-session, matching falls back to face-api (a working model) and the bar says
`AI UNAVAILABLE • FALLBACK MATCHING`; one good probe frame (every 10 s) restores ArcFace. KNOWN_PERSON, FACE_UNCLEAR,
RECOGNITION_UNCERTAIN, MULTIPLE_FACES (and track resets) are emitted as `defenx-face-event` browser events without
embeddings; they are not operator alerts, to avoid alert fatigue.

## Deploy
1. **Licence first.** InsightFace pretrained weights (`det_500m`, `w600k_mbf`) are published for non-commercial research.
   For commercial use obtain a licence or substitute licensed models (same file names, or edit `face-model-config.js`).
   Verify code *and* weight licence, redistribution/public hosting and attribution for every model, including any anti-spoof model.
2. After confirming rights for the exact weights, redistribution, public hosting and intended use, run
   `python3 scripts/fetch_face_models.py --i-have-license` (optionally `--antispoof-file your.onnx`). This writes
   `public/models/face/{det_500m,w600k_mbf[,antispoof]}.onnx` + `manifest.json` (SHA-256 per file; each <= 25 MiB Cloudflare asset limit).
   The script now refuses to put model files under `public/` without the explicit acknowledgement: the website serves static files
   regardless of the manifest's inference gate. For private research/testing without publication rights, choose an output outside
   `public/`, for example `--out .model-cache/private-face-test`; its manifest remains unacknowledged and the website will not load it.
3. `scripts/run_all_tests.sh`, commit **including** `public/models/face/*`, deploy with your existing workflow. No new secrets, bindings or buttons.
4. Open the dashboard as admin: bar shows `ARCFACE LOADING` then `ARCFACE n/m`. Without step 2 the site behaves exactly as before.
5. After deploy, test the **live** URL (camera permission, model load on a cold cache, refresh, offline/online) on each target device.

Integrity: models must match the manifest SHA-256. This detects corruption/partial tampering; an attacker who can change
both a model and the manifest on your origin can change anything, so protect deploy access. Self-host ONNX Runtime
(`ort.base`) and set `ort.moduleSha256` to also pin the runtime module (default is jsDelivr, version-pinned 1.20.1).

## Migrating existing people (no silent loss)
Stored reference photos are 72-160 px thumbnails; re-embedding from them would silently lower match quality, so migration is
**re-enrolment**: in the existing Face ID panel type the same name, add clear photos, tick consent, press the existing
button. The profile is upgraded **in place** (same id, face-api data and photos kept, ArcFace block added with model name,
version, dimension, `enrollmentVersion: 2`, server-set `createdAt`). The list shows `ARCFACE` or `LEGACY: ENROLL AGAIN TO UPGRADE`.
Until upgraded, a person keeps being matched by face-api. ArcFace and face-api vectors are never compared with each other,
and a profile whose ArcFace model version differs from the running model is ignored by ArcFace (re-enrol after changing models).
Legacy data is retained by default as the fallback/rollback. Once a person is verified on ArcFace you may remove it:

```
# admin session, same origin (e.g. from the browser console on the dashboard); irreversible
fetch('/api/face-enrollments/<id>/legacy', {method:'DELETE', credentials:'same-origin',
      headers:{'Content-Type':'application/json'}, body: JSON.stringify({confirm:true})})
```
It is refused (409) unless the profile already has a valid ArcFace block, needs `{"confirm": true}`, keeps the id, photos and
ArcFace data, and is audited (`FACE_LEGACY_DATA_REMOVED`). **Afterwards the ArcFace rollback is refused** (409) because the profile
would otherwise have no template at all; re-enrol instead. A person without legacy data can no longer be matched by the face-api
fallback, so while ArcFace is unavailable the fallback answers UNVERIFIED (never UNKNOWN) for strangers; likewise, if the ArcFace model
version changes while legacy data is gone, that person counts as an *orphaned* profile and nobody can be confirmed UNKNOWN until they are
re-enrolled. Reference photographs are not touched; remove the whole profile (existing REMOVE button) to delete them.

## Retention limit
Set `FACE_RETENTION_DAYS` (integer 1-3650; unset = no limit). The newest of a profile's creation time and its ArcFace (re-)enrolment
time is compared with it. `GET /api/face-enrollments` then flags `retention_expired` per profile. **Nothing is deleted automatically**:
`POST /api/face-enrollments/purge-expired` (admin, same origin) is a dry run that lists expired profiles; send `{"confirm": true}` to
delete them (each deletion audited as `FACE_ENROLLMENT_RETENTION_PURGED`). Unparsable timestamps are never treated as expired.

## Recovery from network and worker failures
The browser retries a model load that failed for a transient reason (offline, 5xx, dropped download, ONNX Runtime CDN down, worker crash)
after 5 s, 15 s, 45 s, 120 s (`FACE_CONFIG.recovery.retryDelaysMs`) and again immediately when the browser reports `online`. Permanent
reasons (`manifest_missing` = models not deployed, `license_not_acknowledged`, `model_integrity_failed`, `ort_integrity_failed`,
`manifest_incomplete`, `model_missing`, `unsupported_browser`, `insecure_context`, `worker_failed`, `session_failed`) are never retried.
While ArcFace is down the existing face-api matching keeps working and nobody is called unknown because of it. Plain `http://` (not
localhost) is reported as `insecure_context`: camera access, SubtleCrypto (model integrity) and WebGPU need HTTPS.
`DEFENX_ARCFACE.stats()` also reports `loadMs` (`ortMs`, `fetchMs`, `sessionMs`, `totalMs`, `readyMs`), `loadAttempts`, `roiFrames`,
and `jsHeapMb` (Chromium only); `state()` reports `retrying`, `retryInMs`, `attempts`.

## Region-of-interest detection (off by default)
`FACE_CONFIG.frame.roi.enabled` (default **false**). When on, SCRFD looks only at a padded region around the tracked faces while every
track is confirmed and was just seen; a full frame is used every `fullFrameEveryMs` (newcomers), at once when any track is tentative or
lost, and when the region would cover more than `maxAreaFraction` of the frame. Results are mapped back to full-frame pixels; alignment,
embedding and anti-spoof still use the full frame. With `inputSize: null` the model input stays 640 (the face gets more detector pixels;
latency is unchanged). A smaller `inputSize` (multiple of 32) lowers latency but only works for an SCRFD export with a dynamic input shape,
which could not be checked offline. Logic and coordinate mapping are tested with stubs; its effect on real models is **unmeasured**.
Compare recall and `detectMs` with and without it on your devices before enabling.

## Roll back
* One person: `DELETE /api/face-enrollments/<id>/arcface` (admin, same-origin) removes only the ArcFace block (refused once that person's legacy data has been purged).
* Everything: delete `public/models/face/manifest.json` (or set `licenseAcknowledged:false`) and redeploy; or `git revert` the commit.
* Behaviour only: `liveness.policy` stays `challenge`; `liveness.mediapipe.enabled` stays `false` unless you change them.

## Calibrate before trusting automatic decisions
Defaults (`match 0.45`, `unknown 0.30`, `margin 0.05`, sharpness 25, anti-spoof 0.8/0.4 ...) are **not measured**.
1. Collect embeddings from your cameras: >= 50 people, >= 5 varied samples each (pose, light, distance), plus attack samples if you use anti-spoof.
2. `python3 scripts/calibrate_face_threshold.py samples.json --target-far 0.001` reports FAR / FRR / TPR at the current and proposed
   thresholds, EER, open-set results (genuine / wrong-person / not-enrolled probes), detection recall and spoof detection rate, and
   warns when the sample is too small to resolve the target FAR. Input format is in the script header.
3. Copy accepted values into `face-model-config.js`, re-run the tests, re-measure. Do not quote 100 % accuracy; results describe only your dataset.

Measure per device (not done here): detection / recognition latency, model load time, memory, CPU/GPU use, frame rate, alert delay.
`DEFENX_ARCFACE.stats()` exposes `detectMs / embedMs / spoofMs / totalMs`, dropped and stale frame counts. Main-thread logic alone
costs ~0.3 ms per frame (`node scripts/bench_face_pipeline.js`).

## Privacy and security notes
Inference is in the browser; camera frames are not uploaded. Embeddings are never logged (no `console.*` in these files, enforced by a test) and
never placed in events or alerts (alert records are whitelisted server-side). Enrolment needs consent and an admin session; descriptors and photos are
AES-GCM encrypted in the Durable Object; every enrolment/upgrade/rollback/delete is audited. Anti-spoofing is risk reduction, not a guarantee: a
software model cannot stop every replay, mask or deepfake attack. Use depth/IR hardware where stronger assurance is needed.

## Known limits
* ROI detection and the load-retry timings are verified with stubs only (see the sections above).
* Not run against real models (see status). WebGPU/WASM speed, iPhone Safari (needs module workers + OffscreenCanvas), real accuracy are unmeasured.
* Liveness landmarks still come from face-api on a crop; the MediaPipe adapter is implemented and unit-tested with a stub but is **off by default** until validated.
* No anti-spoof CNN is bundled. Without one, the random live-action challenge and the existing photo/screen heuristics are the only gates.
* Tracking uses motion + overlap only (no appearance re-identification); a track id is never an identity, and an appearance jump under one id resets the evidence.
* One Durable Object value holds all enrolments (the previous deployment notes estimate ~35 KB per ArcFace profile, not re-measured here): 50 profiles (`MAX_FACE_ENROLLMENTS`) would then be close to the 2 MB value limit. Do not raise `MAX_FACE_ENROLLMENTS` without per-profile keys.
