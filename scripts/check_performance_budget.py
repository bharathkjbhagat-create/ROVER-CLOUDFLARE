#!/usr/bin/env python3
"""Fail CI when frontend assets exceed agreed transfer-size budgets.

Run after scripts/build_assets.py so embedded WebP images have been externalized.
These are source-size guardrails, not a substitute for browser or load testing.
"""
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
BUDGETS = {
    "public/hosted-yolo.js": 9_000,
    "public/app.js": 100_000,  # Keep the main dashboard bundle below a strict 100 KB transfer-size ceiling.
    "public/style.css": 120_000,
    "public/ai-vision.js": 31_500,  # + decoupled face/object scheduler & software-WebGL CPU backoff (was 25_500)
    "public/local-vision.js": 24_000,  # shared loopback scheduler for YOLO and face scanning
    "public/vision-core.js": 23_000,  # + legacy matcher never says UNKNOWN for a profile it cannot compare (was 22_000)
    "public/face-recognition.js": 37_000,  # + live verdict HUD banner, Instant/3-Step toggle & quick enroll button (was 32_000)
    "public/arcface-bridge.js": 11_500,  # worker lifecycle, backpressure, gallery + load retry/online recovery, load stats (was 8_500)
    # Face-AI modules: loaded only when the camera/face pipeline starts (ES modules, cached by the browser).
    "public/arcface/face-model-config.js": 5_200,  # + recovery delays and ROI options, each documented (was 4_000)
    "public/arcface/face-ai-runtime.js": 6_600,  # + transient/permanent error codes, secure-context check, load timing (was 5_500)
    "public/arcface/face-ai-worker.js": 6_700,  # + ROI crop + shift back to full-frame pixels, load timing (was 6_000)
    "public/arcface/face-detector.js": 5_000,
    "public/arcface/face-preprocessing.js": 5_100,  # + pure ROI helpers (computeRoi / sanitizeRoi / shiftDetections) (was 3_200)
    "public/arcface/face-alignment.js": 4_500,
    "public/arcface/arcface-engine.js": 1_500,
    "public/arcface/face-antispoof.js": 3_000,
    "public/arcface/face-quality.js": 3_200,
    "public/arcface/face-matching.js": 5_000,
    "public/arcface/face-tracking.js": 7_500,
    "public/arcface/face-temporal.js": 4_500,
    "public/arcface/face-liveness.js": 7_500,
    "public/arcface/face-alert-engine.js": 5_500,
    "public/arcface/face-pipeline.js": 15_000,  # + Instant scan mode & immediate track reset on gallery updates (was 13_300)
    "public/detection-events.js": 16_000,
    "public/index.html": 30_000,
    "public/sim-lab-loader.js": 2_500,  # only file loaded up front; the lab itself loads on demand
    "public/sim-core.js": 42_000,  # on demand
    "public/sim-lab.js": 30_000,  # on demand
    "public/sim-lab.css": 5_000,  # on demand
}
failed = False

for relative, budget in BUDGETS.items():
    path = ROOT / relative
    if not path.is_file():
        print(f"FAIL {relative}: missing")
        failed = True
        continue
    # Count source bytes with normalized newlines so the same checkout has the
    # same budget result on Windows (CRLF) and Linux (LF).
    size = len(path.read_text(encoding="utf-8").encode("utf-8"))
    status = "PASS" if size <= budget else "FAIL"
    print(f"{status} {relative}: {size:,} bytes / {budget:,}-byte budget")
    if size > budget:
        failed = True

app_js = ROOT / "public/app.js"
if app_js.is_file():
    source = app_js.read_text(encoding="utf-8")
    if re.search(r'data:image/(?:webp|png|jpeg|jpg);base64,', source, re.I):
        print("FAIL public/app.js: embedded raster image remains in JavaScript")
        failed = True
    else:
        print("PASS public/app.js: no embedded raster data URI")

if failed:
    sys.exit(1)
print("Frontend performance budgets: PASS")
