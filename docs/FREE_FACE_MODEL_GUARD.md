# Free face-model integration guard

The new public/face-model-gate.js is a fail-closed safety layer for the intended OpenCV Zoo YuNet + SFace path. It validates an explicit pinned manifest, requires separate code/weights/training-data review and operator acknowledgement, supports SHA-256 verification before accepting model bytes, and refuses comparisons when model, revision, preprocessing or dimension differs.

This is deliberately not an inference engine and does not activate or replace the current face-api.js pipeline. It does not download weights on page load. No descriptors are migrated and no weights are bundled.

The ZIP's SCRFD + ArcFace modules are a separate implementation family. Their outputs and assets must not be passed to YuNet/SFace. Model-specific adapters, real model files, consented re-enrollment, threshold calibration and browser/performance acceptance remain required before switching production recognition.
