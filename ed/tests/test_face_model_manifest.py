import hashlib
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("fetch_face_models", ROOT / "scripts" / "fetch_face_models.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


class ManifestTests(unittest.TestCase):
    def test_manifest_hashes_and_per_file_licenses(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "out"
            result = mod.build_manifest(ROOT / "public" / "models" / "face", out)
            self.assertTrue(result["licenseAcknowledged"])
            self.assertEqual(result["licenseId"], "MIT+Apache-2.0")
            written = json.loads((out / "manifest.json").read_text())
            for name, entry in written["files"].items():
                self.assertEqual(entry["sha256"], hashlib.sha256((out / name).read_bytes()).hexdigest())
                self.assertTrue(entry["licenseUrl"])
                self.assertEqual(entry["licenseStatus"], "APPROVED - pinned upstream license file")
            self.assertEqual(written["files"][mod.FILES[0]]["weightsLicense"], "MIT")
            self.assertEqual(written["files"][mod.FILES[1]]["weightsLicense"], "Apache-2.0")
            self.assertEqual(written["runtimes"]["mediapipeTasksVision"]["package"], "@mediapipe/tasks-vision@0.10.21")
            self.assertEqual(written["runtimes"]["mediapipeTasksVision"]["license"], "Apache-2.0")

    def test_substituted_weight_is_rejected_by_pinned_hash(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "src"
            src.mkdir()
            for name in mod.FILES:
                (src / name).write_bytes((ROOT / "public" / "models" / "face" / name).read_bytes())
            (src / mod.FILES[0]).write_bytes(b"not the approved YuNet model")
            with self.assertRaisesRegex(SystemExit, "Refusing unexpected"):
                mod.build_manifest(src, Path(tmp) / "out")

    def test_runtime_and_upstream_notices_are_present(self):
        self.assertTrue((ROOT / "public" / "vendor" / "opencv-5.0.0-LICENSE.txt").is_file())
        self.assertTrue((ROOT / "public" / "models" / "face" / "LICENSE-YUNET.txt").is_file())
        self.assertTrue((ROOT / "public" / "models" / "face" / "LICENSE-SFACE.txt").is_file())
        self.assertTrue((ROOT / "public" / "vendor" / "mediapipe" / "LICENSE.txt").is_file())
        self.assertTrue((ROOT / "public" / "vendor" / "mediapipe" / "NOTICE.txt").is_file())

    def test_worker_checks_license_identity_and_all_model_hashes(self):
        engine = (ROOT / "public" / "arcface" / "opencv-face-engine.js").read_text()
        self.assertIn("licenseAcknowledged !== true", engine)
        self.assertIn("licenseId !== 'MIT+Apache-2.0'", engine)
        self.assertIn("model_integrity_failed", engine)
        self.assertIn("FS_createDataFile", engine)
        worker = (ROOT / "public" / "arcface" / "face-ai-worker.js").read_text()
        self.assertIn("YuNetSFaceEngine", worker)
        self.assertNotIn("initRuntime(", worker)


if __name__ == "__main__":
    unittest.main()
