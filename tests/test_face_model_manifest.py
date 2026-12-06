import hashlib
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("fetch_face_models", ROOT / "scripts" / "fetch_face_models.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


class ManifestTests(unittest.TestCase):
    def make(self, tmp, size=4096):
        src = Path(tmp) / "src"
        src.mkdir()
        for i, name in enumerate(mod.FILES):
            (src / name).write_bytes(bytes([i + 1]) * size)
        return src

    def test_manifest_hashes_and_license_gate(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "out"
            m = mod.build_manifest(self.make(tmp), out, False)
            self.assertFalse(m["licenseAcknowledged"])  # default: models stay disabled
            written = json.loads((out / "manifest.json").read_text())
            for name in mod.FILES:
                self.assertEqual(written["files"][name]["sha256"], hashlib.sha256((out / name).read_bytes()).hexdigest())
            self.assertTrue(mod.build_manifest(self.make_again(tmp), out, True)["licenseAcknowledged"])

    def test_every_model_is_described_and_licence_is_never_pre_verified(self):
        with tempfile.TemporaryDirectory() as tmp:
            anti = Path(tmp) / "mine.onnx"; anti.write_bytes(b"\x07" * 3000)
            m = mod.build_manifest(self.make(tmp), Path(tmp) / "out", True, anti)   # even with the acknowledgement flag
            self.assertEqual(m["licenseChecklist"], "docs/FACE_MODEL_LICENSES.md")
            self.assertTrue((ROOT / m["licenseChecklist"]).is_file())
            for name, entry in m["files"].items():
                for key in ("model", "role", "origin", "codeLicense", "weightsLicense", "licenseStatus", "sha256", "bytes"):
                    self.assertTrue(entry.get(key), (name, key))
                self.assertTrue(entry["licenseStatus"].startswith("UNVERIFIED"), name)   # the script cannot verify rights

    def make_again(self, tmp):
        return Path(tmp) / "src"

    def test_optional_antispoof_model_is_hashed_and_a_stale_one_is_removed(self):
        with tempfile.TemporaryDirectory() as tmp:
            out, src = Path(tmp) / "out", self.make(tmp)
            anti = Path(tmp) / "mine.onnx"; anti.write_bytes(b"\x07" * 3000)
            m = mod.build_manifest(src, out, True, anti)
            self.assertEqual(m["files"][mod.ANTISPOOF_FILE]["sha256"], hashlib.sha256(anti.read_bytes()).hexdigest())
            self.assertTrue((out / mod.ANTISPOOF_FILE).exists())
            m2 = mod.build_manifest(src, out, True)              # re-run without it: it must disappear, not linger unlisted
            self.assertNotIn(mod.ANTISPOOF_FILE, m2["files"]); self.assertFalse((out / mod.ANTISPOOF_FILE).exists())

    def test_oversize_model_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = self.make(tmp)
            (src / mod.FILES[1]).write_bytes(b"x" * (mod.MAX_ASSET_BYTES + 1))
            with self.assertRaises(SystemExit):
                mod.build_manifest(src, Path(tmp) / "out", True)

    def test_unacknowledged_weights_cannot_be_staged_under_public_assets(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            public = repo / "public"
            out = public / "models" / "face"
            src = self.make(tmp)
            with mock.patch.object(mod, "ROOT", repo):
                with self.assertRaisesRegex(SystemExit, "site serves those files"):
                    mod.build_manifest(src, out, False)
            self.assertFalse(out.exists())

    def test_explicit_rights_acknowledgement_allows_public_model_packaging(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            out = repo / "public" / "models" / "face"
            src = self.make(tmp)
            with mock.patch.object(mod, "ROOT", repo):
                manifest = mod.build_manifest(src, out, True)
            self.assertTrue(manifest["licenseAcknowledged"])
            self.assertTrue((out / "manifest.json").is_file())
            self.assertTrue(all((out / name).is_file() for name in mod.FILES))

    def test_default_download_refuses_publication_before_network_access(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            (repo / "public").mkdir(parents=True)
            out = repo / "public" / "models" / "face"
            with mock.patch.object(mod, "ROOT", repo), mock.patch.object(mod, "OUT", out), \
                 mock.patch.object(mod.urllib.request, "urlopen") as urlopen:
                with self.assertRaisesRegex(SystemExit, "Refusing to write face-model weights"):
                    mod.main([])
                urlopen.assert_not_called()
            self.assertFalse(out.exists())

    def test_worker_enforces_gate_and_integrity(self):
        # the gates live in the shared runtime module, which the worker must actually use
        runtime = (ROOT / "public" / "arcface" / "face-ai-runtime.js").read_text()
        for needle in ("licenseAcknowledged !== true", "model_integrity_failed", "manifest_missing", "ort_integrity_failed"):
            self.assertIn(needle, runtime)
        worker = (ROOT / "public" / "arcface" / "face-ai-worker.js").read_text()
        self.assertIn("initRuntime(", worker)
        self.assertNotIn("fetch(", worker, "the worker must load models only through the verified runtime path")


if __name__ == "__main__":
    unittest.main()
