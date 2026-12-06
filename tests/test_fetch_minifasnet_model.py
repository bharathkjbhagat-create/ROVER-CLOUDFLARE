import importlib.util
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "fetch_minifasnet_model", ROOT / "scripts" / "fetch_minifasnet_model.py"
)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class MiniFASNetAssetTests(unittest.TestCase):
    def test_pinned_model_metadata_is_exact(self):
        self.assertEqual(MODULE.EXPECTED_BYTES, 1_744_116)
        self.assertEqual(len(MODULE.EXPECTED_SHA256), 64)
        self.assertIn("d29c87568ca9b5662da803b10f217c4db20b142b", MODULE.URL)

    def test_rejects_wrong_bytes_and_hash(self):
        with self.assertRaises(ValueError):
            MODULE.verify(b"not the pinned model")

    def test_expected_input_and_class_order_are_documented(self):
        source = (ROOT / "scripts" / "fetch_minifasnet_model.py").read_text(encoding="utf-8")
        self.assertIn('[1, 3, 80, 80]', source)
        self.assertIn('"live", "print-attack", "replay-attack"', source)


    def test_production_manifest_pins_candidate_and_correct_live_index(self):
        import json
        manifest = json.loads((ROOT / "public" / "models" / "face" / "manifest.json").read_text(encoding="utf-8"))
        entry = manifest["candidates"]["minifasnet_v2_onnx"]
        self.assertNotIn("minifasnet_v2.onnx", manifest["files"])
        self.assertEqual(entry["sha256"], MODULE.EXPECTED_SHA256)
        self.assertEqual(entry["bytes"], MODULE.EXPECTED_BYTES)
        self.assertEqual(entry["output"]["classes"], ["live", "print-attack", "replay-attack"])
        self.assertEqual(entry["output"]["liveIndex"], 0)
        config = (ROOT / "public" / "arcface" / "face-model-config.js").read_text(encoding="utf-8")
        self.assertIn("output: 'softmax3', liveIndex: 0", config)
        # Provenance metadata is not evidence of active inference wiring.
        worker = (ROOT / "public" / "arcface" / "face-ai-worker.js").read_text(encoding="utf-8")
        self.assertNotIn("AntiSpoofEngine", worker)


if __name__ == "__main__":
    unittest.main()
