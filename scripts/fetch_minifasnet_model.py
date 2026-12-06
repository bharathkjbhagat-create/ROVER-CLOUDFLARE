#!/usr/bin/env python3
"""Fetch and verify the pinned permissively licensed MiniFASNet-V2 ONNX candidate.

This installs an asset only; it does not integrate inference or certify anti-spoof performance.
"""
from __future__ import annotations
import hashlib
import json
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "public" / "models" / "face"
REV = "d29c87568ca9b5662da803b10f217c4db20b142b"
FILE = "minifasnet_v2.onnx"
URL = f"https://huggingface.co/garciafido/minifasnet-v2-anti-spoofing-onnx/resolve/{REV}/{FILE}"
EXPECTED_SHA256 = "d7b3cd9ba8a7ceb13baa8c4720902e27ca3112eff52f926c08804af6b6eecc7b"
EXPECTED_BYTES = 1_744_116
LICENSE_URL = f"https://huggingface.co/garciafido/minifasnet-v2-anti-spoofing-onnx/resolve/{REV}/LICENSE"


def verify(data: bytes) -> dict:
    digest = hashlib.sha256(data).hexdigest()
    if len(data) != EXPECTED_BYTES or digest != EXPECTED_SHA256:
        raise ValueError(f"MiniFASNet asset mismatch: bytes={len(data)}, sha256={digest}")
    return {"sha256": digest, "bytes": len(data), "revision": REV,
            "license": "Apache-2.0", "licenseFile": "public/models/face/LICENSE-MINIFASNET.txt",
            "input": {"shape": [1, 3, 80, 80], "dtype": "float32", "color": "BGR", "range": [0.0, 1.0]},
            "output": {"classes": ["live", "print-attack", "replay-attack"], "liveIndex": 0}}


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    with urllib.request.urlopen(URL, timeout=120) as response:
        data = response.read()
    metadata = verify(data)
    target = OUT / FILE
    target.write_bytes(data)
    with urllib.request.urlopen(LICENSE_URL, timeout=60) as response:
        license_text = response.read().decode("utf-8")
    if "Apache License" not in license_text and "Apache-2.0" not in license_text:
        target.unlink(missing_ok=True)
        raise SystemExit("Upstream licence text did not match the expected Apache-2.0 notice")
    (OUT / "LICENSE-MINIFASNET.txt").write_text(license_text, encoding="utf-8")
    (OUT / "minifasnet-v2-manifest.json").write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"installed": str(target.relative_to(ROOT)), **metadata}, indent=2))


if __name__ == "__main__":
    main()
