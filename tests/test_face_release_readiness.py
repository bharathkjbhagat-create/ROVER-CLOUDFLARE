import contextlib
import hashlib
import importlib.util
import io
import json
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "verify_face_release_readiness",
    ROOT / "scripts" / "verify_face_release_readiness.py",
)
GATE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(GATE)


class FaceReleaseGateTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        (self.root / "models").mkdir()
        (self.root / "reports").mkdir()
        (self.root / "models" / "anti.onnx").write_bytes(b"pinned test model")
        (self.root / "models" / "LICENSE.txt").write_text("Apache-2.0", encoding="utf-8")
        (self.root / "reports" / "calibration.json").write_text(json.dumps({
            "model": "sface",
            "impostor_pairs": 1000,
            "proposed": {"match": 0.8, "unknown": 0.3, "margin": 0.05,
                         "statistically_resolvable": True},
            "warnings": [],
        }), encoding="utf-8")
        for name in ("device.json", "migration.json"):
            (self.root / "reports" / name).write_text("{}", encoding="utf-8")
        self.evidence = {
            "antispoof": {
                "model": "models/anti.onnx",
                "sha256": hashlib.sha256(b"pinned test model").hexdigest(),
                "license": "Apache-2.0",
                "license_file": "models/LICENSE.txt",
                "tested_attack_samples": 100,
            },
            "calibration": {
                "report": "reports/calibration.json",
                "model": "sface",
                "camera_set": "consented test cohort",
                "consented": True,
            },
            "devices": [{
                "device": "test phone / OS",
                "camera": "front camera",
                "browser": "browser test version",
                "passed": True,
                "report": "reports/device.json",
            }],
            "migration": {
                "report": "reports/migration.json",
                "same_profile_ids_preserved": True,
                "legacy_records_preserved": True,
                "rollback_verified": True,
            },
        }
        self.evidence_path = self.root / "evidence.json"
        self.write_evidence()

    def tearDown(self):
        self.temp.cleanup()

    def write_evidence(self):
        self.evidence_path.write_text(json.dumps(self.evidence), encoding="utf-8")

    def run_gate(self):
        with contextlib.redirect_stdout(io.StringIO()) as output:
            code = GATE.main(["--root", str(self.root), "--evidence", str(self.evidence_path)])
        return code, output.getvalue()

    def test_complete_evidence_passes(self):
        code, output = self.run_gate()
        self.assertEqual(code, 0, output)
        self.assertIn("EVIDENCE COMPLETE", output)

    def test_model_hash_substitution_blocks_release(self):
        (self.root / "models" / "anti.onnx").write_bytes(b"substituted model")
        code, output = self.run_gate()
        self.assertEqual(code, 1)
        self.assertIn("anti-spoof SHA-256", output)
        self.assertIn("RELEASE BLOCKED", output)

    def test_missing_physical_device_blocks_release(self):
        self.evidence["devices"] = []
        self.write_evidence()
        code, output = self.run_gate()
        self.assertEqual(code, 1)
        self.assertIn("physical device coverage", output)

    def test_unresolved_far_blocks_release(self):
        report_path = self.root / "reports" / "calibration.json"
        report = json.loads(report_path.read_text())
        report["proposed"]["statistically_resolvable"] = False
        report_path.write_text(json.dumps(report))
        code, output = self.run_gate()
        self.assertEqual(code, 1)
        self.assertIn("target FAR statistically resolvable", output)

    def test_unverified_migration_blocks_release(self):
        self.evidence["migration"]["rollback_verified"] = False
        self.write_evidence()
        code, output = self.run_gate()
        self.assertEqual(code, 1)
        self.assertIn("migration rollback_verified", output)


if __name__ == "__main__":
    unittest.main()
