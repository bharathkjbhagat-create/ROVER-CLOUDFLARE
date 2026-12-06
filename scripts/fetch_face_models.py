#!/usr/bin/env python3
"""Fetch the pinned, permissively licensed YuNet + SFace browser model set.

  python scripts/fetch_face_models.py
  python scripts/fetch_face_models.py --from-dir path/to/the-two-verified-onnx-files

The two ONNX files are MIT/Apache-2.0 licensed by their OpenCV Zoo model directories. Exact SHA-256 values are
required; this refuses to publish lookalike or substituted files under those license notices. The pinned OpenCV.js
runtime is already vendored at public/vendor/opencv-5.0.0.js with its Apache-2.0 license.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import tempfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "public" / "models" / "face"
REV = "48b10fa505aeb51fbd127fc60a5c660040e823b7"
FILES = ("face_detection_yunet_2023mar.onnx", "face_recognition_sface_2021dec_int8.onnx")
RUNTIME_FILE = "opencv-5.0.0.js"
LANDMARK_FILE = "face_landmarker.task"
MAX_ASSET_BYTES = 25 * 1024 * 1024 - 1024
EXPECTED = {
    FILES[0]: "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
    FILES[1]: "2b0e941e6f16cc048c20aee0c8e31f569118f65d702914540f7bfdc14048d78a",
    RUNTIME_FILE: "b873c8211421da7b9bf41ae157a923f05a46a0b8d3e5904c44c6f3ad6d39a1bd",
    LANDMARK_FILE: "64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff",
}
MODEL_INFO = {
    FILES[0]: {"model": "YuNet face detector 2023mar", "role": "face detection", "origin": f"OpenCV Zoo commit {REV}",
               "codeLicense": "MIT", "weightsLicense": "MIT", "licenseUrl": f"https://github.com/opencv/opencv_zoo/blob/{REV}/models/face_detection_yunet/LICENSE"},
    FILES[1]: {"model": "SFace MobileFaceNet INT8 block-quantized, 128-d", "role": "identity embedding", "origin": f"OpenCV Zoo commit {REV}",
               "codeLicense": "Apache-2.0", "weightsLicense": "Apache-2.0", "licenseUrl": f"https://github.com/opencv/opencv_zoo/blob/{REV}/models/face_recognition_sface/LICENSE"},
    RUNTIME_FILE: {"model": "OpenCV.js 5.0.0-release.1", "role": "browser inference runtime", "origin": "@techstark/opencv-js@5.0.0-release.1",
                   "codeLicense": "Apache-2.0", "weightsLicense": "not applicable", "licenseUrl": "https://github.com/TechStark/opencv-js/blob/main/LICENSE"},
    LANDMARK_FILE: {"model": "MediaPipe Face Landmarker float16 v1", "role": "468-point liveness and expression landmarks", "origin": "Google MediaPipe official model bundle",
                    "codeLicense": "Apache-2.0", "weightsLicense": "Apache-2.0", "licenseUrl": "https://storage.googleapis.com/mediapipe-assets/Model%20Card%20MediaPipe%20Face%20Mesh%20V2.pdf"},
}
URLS = {name: f"https://media.githubusercontent.com/media/opencv/opencv_zoo/{REV}/models/" +
        ("face_detection_yunet/" if name == FILES[0] else "face_recognition_sface/") + name for name in FILES}


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def build_manifest(src: Path, out: Path) -> dict:
    runtime = ROOT / "public" / "vendor" / RUNTIME_FILE
    sources = {name: src / name for name in FILES}
    sources[RUNTIME_FILE] = runtime
    sources[LANDMARK_FILE] = ROOT / "public" / "models" / "face" / LANDMARK_FILE
    files = {}
    out.mkdir(parents=True, exist_ok=True)
    for name, path in sources.items():
        if not path.is_file():
            raise SystemExit(f"Missing approved input file: {path}")
        if path.stat().st_size > MAX_ASSET_BYTES:
            raise SystemExit(f"{name} exceeds Cloudflare's 25 MiB individual static-asset limit")
        actual = sha256(path)
        if actual != EXPECTED[name]:
            raise SystemExit(f"Refusing unexpected {name} hash: {actual}")
        target = out / name
        if path.resolve() != target.resolve():
            shutil.copyfile(path, target)
        files[name] = {"sha256": actual, "bytes": target.stat().st_size, **MODEL_INFO[name],
                       "licenseStatus": "APPROVED - pinned upstream license file"}
    # Optional MiniFASNet-V2 candidate is separately downloaded and pinned. Listing its exact
    # provenance here lets the runtime integrity gate verify it when the asset is installed;
    # this does NOT mean the production worker currently loads or uses the CNN.
    files["minifasnet_v2.onnx"] = {
        "sha256": "d7b3cd9ba8a7ceb13baa8c4720902e27ca3112eff52f926c08804af6b6eecc7b",
        "bytes": 1744116,
        "model": "MiniFASNet-V2 2.7_80x80 ONNX export",
        "role": "candidate presentation-attack classification; not active in worker",
        "origin": "garciafido/minifasnet-v2-anti-spoofing-onnx at d29c87568ca9b5662da803b10f217c4db20b142b; upstream weights from minivision-ai/Silent-Face-Anti-Spoofing",
        "codeLicense": "Apache-2.0", "weightsLicense": "Apache-2.0",
        "licenseUrl": "https://huggingface.co/garciafido/minifasnet-v2-anti-spoofing-onnx/blob/d29c87568ca9b5662da803b10f217c4db20b142b/LICENSE",
        "licenseStatus": "CANDIDATE - pinned Apache-2.0 license and hash; training-data/use-case validation still required",
        "input": {"shape": [1, 3, 80, 80], "dtype": "float32", "color": "BGR", "range": [0.0, 1.0]},
        "output": {"classes": ["live", "print-attack", "replay-attack"], "liveIndex": 0}
    }
    version = "opencv-zoo-yunet-sface-" + files[FILES[1]]["sha256"][:12]
    manifest = {"version": version, "licenseAcknowledged": True, "licenseId": "MIT+Apache-2.0",
                "licenseNote": "Model weights are published with MIT (YuNet) and Apache-2.0 (SFace) license notices; see docs/FACE_MODEL_LICENSES.md and public/vendor/opencv-5.0.0-LICENSE.txt. The local MediaPipe runtime is @mediapipe/tasks-vision@0.10.21 (Apache-2.0); its license and package attribution are in public/vendor/mediapipe/.",
                "source": f"https://github.com/opencv/opencv_zoo/tree/{REV}/models",
                "licenseChecklist": "docs/FACE_MODEL_LICENSES.md", "files": files,
                "runtimes": {"mediapipeTasksVision": {
                    "package": "@mediapipe/tasks-vision@0.10.21",
                    "npmIntegrity": "sha512-TuhKH+credq4zLksGbYrnvJ1aLIWMc5r0UHwzxzql4BHECJwIAoBR61ZrqwGOW6ZmSBIzU1t4VtKj8hbxFaKeA==",
                    "license": "Apache-2.0",
                    "licenseFile": "public/vendor/mediapipe/LICENSE.txt",
                    "noticeFile": "public/vendor/mediapipe/NOTICE.txt",
                    "upstreamNoticeIncluded": False,
                }}}
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return manifest


def download_into(path: Path) -> None:
    for name, url in URLS.items():
        print(f"Downloading pinned {name}")
        with urllib.request.urlopen(url, timeout=120) as response:
            (path / name).write_bytes(response.read())


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--from-dir", type=Path, help="use an existing folder containing the two exact, hash-pinned OpenCV Zoo ONNX files")
    parser.add_argument("--out", type=Path, default=OUT, help="public model output directory")
    args = parser.parse_args(argv)
    if args.from_dir:
        manifest = build_manifest(args.from_dir, args.out)
    else:
        with tempfile.TemporaryDirectory(prefix="defenx-yunet-sface-") as temp:
            src = Path(temp)
            download_into(src)
            manifest = build_manifest(src, args.out)
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    main()
