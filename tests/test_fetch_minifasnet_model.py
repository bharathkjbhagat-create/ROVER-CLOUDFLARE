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
        metadata = MODULE.verify(b"x" * MODULE.EXPECTED_BYTES) if False else None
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


if __name__ == "__main__":
    unittest.main()
