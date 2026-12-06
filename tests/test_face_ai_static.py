"""Static guard rails for the face-AI integration: requirements that silently regress when someone edits a file."""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PUB = ROOT / "public"
FACE_JS = sorted((PUB / "arcface").glob("*.js")) + [PUB / "arcface-bridge.js", PUB / "face-recognition.js"]


class FaceAiStaticTests(unittest.TestCase):
    def test_no_new_ui_controls(self):
        html = (PUB / "index.html").read_text(encoding="utf-8")
        self.assertEqual(html.count("<button"), 83, "the face-AI integration must not add buttons to the dashboard")
        for needle in ("arcface-bridge.js", "face-recognition.js", "ai-vision.js", "vision-core.js"):
            self.assertRegex(html, re.escape(needle) + r"\?v=")  # cache-busted so browsers pick up the new pipeline

    def test_no_logging_so_embeddings_cannot_reach_ordinary_logs(self):
        for f in FACE_JS:
            self.assertNotRegex(f.read_text(encoding="utf-8"), r"console\.", f.name)

    def test_no_embedding_or_descriptor_in_event_payloads(self):
        src = (PUB / "arcface" / "face-pipeline.js").read_text(encoding="utf-8")
        for m in re.finditer(r"this\.events\.push\(\{([^}]*)\}\)", src):
            self.assertNotRegex(m.group(1), r"embedding|descriptor|centroid|kps", m.group(0))

    def test_third_party_runtime_urls_are_version_pinned(self):
        cfg = (PUB / "arcface" / "face-model-config.js").read_text(encoding="utf-8")
        urls = re.findall(r"'(https://[^']+)'", cfg)
        self.assertEqual(urls, [], "face inference and model assets are self-hosted")
        self.assertIn("/vendor/opencv-5.0.0.js", cfg)
        self.assertIn("/vendor/mediapipe/vision_bundle.mjs", cfg)

    def test_risky_features_default_off_or_conservative(self):
        cfg = (PUB / "arcface" / "face-model-config.js").read_text(encoding="utf-8")
        self.assertRegex(cfg, r"policy: 'challenge'")          # live challenge stays the liveness gate
        self.assertRegex(cfg, r"mediapipe: \{\s*enabled: true")  # locally pinned runtime/model tested in real Chromium
        self.assertRegex(cfg, r"roi: \{ enabled: false")           # ROI detection is unmeasured on real models: opt-in
        self.assertIn("UNCALIBRATED", cfg)
        self.assertIn("uncalibrated", cfg)

    def test_approved_model_manifest_is_committed_with_pinned_licenses(self):
        manifest = PUB / "models" / "face" / "manifest.json"
        import json
        data = json.loads(manifest.read_text(encoding="utf-8"))
        self.assertIs(data.get("licenseAcknowledged"), True)
        self.assertEqual(data.get("licenseId"), "MIT+Apache-2.0")
        self.assertEqual(data["files"]["face_detection_yunet_2023mar.onnx"]["weightsLicense"], "MIT")
        self.assertEqual(data["files"]["face_recognition_sface_2021dec_int8.onnx"]["weightsLicense"], "Apache-2.0")

    def test_all_spec_modules_exist(self):
        for name in ("face-ai-runtime", "face-detector", "face-preprocessing", "face-alignment", "arcface-engine", "face-matching",
                     "face-quality", "face-liveness", "face-tracking", "face-temporal", "face-alert-engine", "face-model-config", "face-ai-worker"):
            self.assertTrue((PUB / "arcface" / f"{name}.js").is_file(), name)

    def test_alert_categories_match_between_browser_and_server(self):
        server = (ROOT / "src" / "app.py").read_text(encoding="utf-8")
        browser = (PUB / "detection-events.js").read_text(encoding="utf-8")
        for cat in ("spoof_suspected", "model_failure", "camera_failure", "unknown_person", "unknown_no_mask"):
            self.assertIn(f'"{cat}"', server, cat)
            self.assertIn(cat, browser, cat)
        engine = (PUB / "arcface" / "face-alert-engine.js").read_text(encoding="utf-8")
        for cat in ("spoof_suspected", "model_failure", "camera_failure"):
            self.assertIn(cat, engine)

    def test_recovery_and_secure_deletion_requirements_exist(self):
        bridge = (PUB / "arcface-bridge.js").read_text(encoding="utf-8")
        for needle in ("scheduleRetry", "\"online\"", "insecure_context", "PERMANENT", "loadMs"):
            self.assertIn(needle, bridge, needle)
        cfg = (PUB / "arcface" / "face-model-config.js").read_text(encoding="utf-8")
        self.assertRegex(cfg, r"recovery: \{ retryDelaysMs: \[")
        server = (ROOT / "src" / "app.py").read_text(encoding="utf-8")
        for needle in ("/legacy", "purge-expired", "FACE_LEGACY_DATA_REMOVED", "FACE_ENROLLMENT_RETENTION_PURGED", "FACE_RETENTION_DAYS"):
            self.assertIn(needle, server, needle)
        self.assertTrue((ROOT / "docs" / "FACE_MODEL_LICENSES.md").is_file())

    def test_sface_is_the_only_live_identity_path(self):
        fr = (PUB / "face-recognition.js").read_text(encoding="utf-8")
        self.assertNotIn("faceapi", fr)
        self.assertNotIn("detectAllFaces", fr)
        for needle in ("processPipeline", "a.usable()", "a.embedCanvas(canvas)", "/sface"):
            self.assertIn(needle, fr)

    def test_sface_live_challenge_is_wired_to_landmarks_and_mask_pipeline(self):
        bridge = (PUB / "arcface-bridge.js").read_text(encoding="utf-8")
        for needle in (
            "createMediaPipeLandmarker", "landmarksFor(source, sourceBox, now)",
            "feedLandmarks(track.id, points, now)", "maskAnalysis(framePixels, analysisPoints)",
            "!!S.landmarker",
        ):
            self.assertIn(needle, bridge, needle)
        self.assertNotIn("S.pipeline.health.kind === \"ok\"", bridge)
        self.assertIn("this.noteSuccess(now);", (PUB / "arcface" / "face-pipeline.js").read_text(encoding="utf-8"))
        self.assertIn("policy: 'challenge'", (PUB / "arcface" / "face-model-config.js").read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
