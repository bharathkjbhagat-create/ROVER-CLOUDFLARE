# DEFENX face recognition: YuNet + SFace

## Implementation and deployment status

The browser pipeline uses the MIT-licensed YuNet face detector and Apache-2.0 SFace 128-dimensional embedding model from a pinned OpenCV Zoo revision. It uses locally hosted OpenCV.js/WASM and MediaPipe Face Landmarker files. No InsightFace weights, face-api model weights, ONNX Runtime CDN, or anti-spoof CNN are used. Model files are served from this repository and SHA-256 checked before inference.

The camera frames and inference remain in the browser. Enrollments require administrator access and documented consent; profile data and thumbnails are encrypted in the existing Durable Object. Migrating an existing person adds SFace templates to the existing profile ID and does not delete photographs, legacy descriptors, or historic ArcFace blocks. Historic templates are not used for SFace matching because embeddings from different models are incompatible.

The feature branch has local implementation and test coverage. A production Cloudflare deployment, live camera performance, device compatibility, recognition accuracy, and demographic performance have not been verified. Thresholds are uncalibrated defaults; the OpenCV published SFace cosine reference of 0.363 is only a starting point, not a DEFENX accuracy guarantee. There is no CNN anti-spoof model. The production configuration therefore fails closed: without a validated CNN live-candidate result, faces remain UNVERIFIED even after a successful random action challenge, and no confirmed unknown-person alert is emitted. The challenge and landmarks raise the bar for static-photo replay but do not guarantee liveness.

## Pipeline

```text
live camera -> browser worker -> YuNet detect -> 5-point alignment -> image quality gates
  -> SFace 128-d embedding -> version-matched gallery -> temporal identity confirmation
  -> MediaPipe landmarks + random blink/mouth/head-turn challenge -> existing dashboard and alert gate
```

Detection, embedding, landmark inference, and matching are performed client-side. The app sends enrollment templates and small reference thumbnails to the existing encrypted admin-only storage API. It does not upload camera frames for recognition. A model or integrity failure is displayed as unavailable/unverified and cannot turn into an unknown-person verdict.

## License and model setup

The bundled YuNet weights are MIT, SFace weights are Apache-2.0, and the OpenCV.js/MediaPipe packages and landmark model are Apache-2.0. Their source links, exact file hashes, and required notices are documented in [`FACE_MODEL_LICENSES.md`](FACE_MODEL_LICENSES.md) and included alongside the distributed files. These licenses permit use and redistribution without asking an individual for permission. Preserve the notices when distributing the website or model assets.

The model set is committed and self-hosted. To recreate the manifest, run:

```powershell
python scripts/fetch_face_models.py
```

The script fetches the exact pinned OpenCV Zoo files and rejects altered hashes. No secrets or new Cloudflare bindings are needed. Do not deploy to production until the owner chooses to do so and verifies the target account's environment and existing workflow.

## Existing enrollment migration

In the administrator Face ID panel, enter the same name, supply one to three clear front-facing photos (or use the live-camera enrollment), record consent, and submit. A same-name profile is updated in place: its ID and existing encrypted records remain; the SFace templates are appended. A new person receives a new profile. Existing ArcFace and face-api embeddings cannot be converted into SFace embeddings. For those profiles, re-enrollment is needed before the face can match under SFace. They remain visible as saved legacy profiles and are treated as unverified, not as confirmed strangers.

Deleting an enrollment is a separate destructive action in the existing admin UI. The SFace rollback endpoint removes only the SFace block; it leaves the ID, prior templates, and photos. Retention purge behavior remains explicit and audited. Do not purge old data until the owner has a backup and has validated new enrollment.

## Verification and calibration

Run the relevant checks from the repository root:

```powershell
python -m unittest tests.test_face_model_manifest tests.test_face_retention_purge
node --test tests/face_modules.test.js tests/face_pipeline.test.js tests/face_liveness.test.js
```

The tests cover license/hash gates, encryption-retention API behavior, and synthetic matching/liveness decision logic. Synthetic fixtures do not establish real-world accuracy. Before relying on automatic identity decisions, calibrate match/unknown/margin thresholds with consented examples from the actual cameras and test false-accept and false-reject rates. Do not state an accuracy percentage without a representative evaluation.

## Privacy and safety boundaries

- Frames stay in the browser during recognition. Server storage contains only the consented enrollment payloads and thumbnails, encrypted by the existing application mechanism.
- IDs remain stable on same-name upgrade. Older descriptors and photos are preserved.
- No embeddings or images are placed in logs, alerts, or browser event details.
- The challenge and landmark model are supporting checks, not proof of identity or a guarantee against masks, screens, deepfakes, or coercion. Production authentication additionally requires a validated anti-spoof CNN; that model is intentionally not bundled until its weights and training-data redistribution rights are verified.
- Existing registrations without a SFace template are not recognized by the new model; the system reports unverified/no match until re-enrollment.
- Model hashes detect accidental replacement or corruption. They do not protect against a malicious change to both application code and the published manifest.
