#!/usr/bin/env python3
"""Install the SCRFD + ArcFace ONNX models into public/models/face and write manifest.json.

  python3 scripts/fetch_face_models.py --i-have-license            # download buffalo_s.zip from the InsightFace release
  python3 scripts/fetch_face_models.py --from-dir ~/Downloads/buffalo_s --i-have-license
  python3 scripts/fetch_face_models.py --from-dir ~/Downloads/buffalo_s --antispoof-file my_antispoof.onnx --i-have-license

--antispoof-file is OPTIONAL: a presentation-attack (print / screen) CNN you are licensed to ship. Its input size,
crop scale, channel order and output layout must match FACE_CONFIG.antispoof in public/arcface/face-model-config.js.
Without it the site keeps using the live-action challenge as the only liveness gate.

The browser worker refuses to load models unless manifest.json says licenseAcknowledged=true and every file's
SHA-256 matches. LICENCE: InsightFace pretrained weights are published for NON-COMMERCIAL research. Pass
--i-have-license only if you hold rights to deploy them (for example a commercial licence) or you substitute
models you are licensed to use (keep the file names or edit public/arcface/face-model-config.js).
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "public" / "models" / "face"
FILES = ("det_500m.onnx", "w600k_mbf.onnx")  # SCRFD-500M with keypoints, MobileFaceNet ArcFace (512-d)
ANTISPOOF_FILE = "antispoof.onnx"             # optional, supplied by the operator
URL = "https://github.com/deepinsight/insightface/releases/download/v0.7/buffalo_s.zip"
MAX_ASSET_BYTES = 25 * 1024 * 1024 - 1024  # Cloudflare Workers static-asset limit is 25 MiB per file


def is_inside(path: Path, parent: Path) -> bool:
    """Return whether path resolves below parent, including when the destination does not exist yet."""
    try:
        path.resolve().relative_to(parent.resolve())
        return True
    except ValueError:
        return False


def require_publication_acknowledgement(out: Path, acknowledged: bool) -> None:
    """Never stage face weights in the publicly served tree without an explicit rights attestation."""
    public_root = ROOT / "public"
    if is_inside(out, public_root) and not acknowledged:
        raise SystemExit(
            "Refusing to write face-model weights under public/: the site serves those files even when the manifest "
            "blocks inference. Verify rights for the exact weights, redistribution, public hosting and intended use, "
            "then re-run with --i-have-license. For private research/testing, use --out outside public/."
        )


# What each file is. "licenseStatus" is ALWAYS written as unverified: this script cannot know your rights. The operator
# records the outcome of the review in docs/FACE_MODEL_LICENSES.md and acknowledges it with --i-have-license.
MODEL_INFO = {
    "det_500m.onnx": {"model": "SCRFD-500M (with 5-point keypoints)", "role": "face detection", "origin": "InsightFace buffalo_s",
                      "codeLicense": "MIT (InsightFace code) - verify", "weightsLicense": "non-commercial research - verify"},
    "w600k_mbf.onnx": {"model": "MobileFaceNet / ArcFace (WebFace600K, 512-d)", "role": "identity embedding", "origin": "InsightFace buffalo_s",
                       "codeLicense": "MIT (InsightFace code) - verify", "weightsLicense": "non-commercial research - verify"},
    "antispoof.onnx": {"model": "operator-supplied presentation-attack CNN", "role": "anti-spoofing", "origin": "operator",
                       "codeLicense": "operator must record", "weightsLicense": "operator must record"},
}


def build_manifest(src: Path, out: Path, acknowledged: bool, antispoof: Path | None = None) -> dict:
    require_publication_acknowledgement(out, acknowledged)
    out.mkdir(parents=True, exist_ok=True)
    files = {}
    stale = out / ANTISPOOF_FILE
    if antispoof is None and stale.exists():
        stale.unlink()  # never leave an old anti-spoof model behind a manifest that no longer lists (or verifies) it
    sources = [(name, src / name) for name in FILES] + ([(ANTISPOOF_FILE, Path(antispoof))] if antispoof else [])
    for name, path in sources:
        data = path.read_bytes()
        if len(data) > MAX_ASSET_BYTES:
            raise SystemExit(f"{name} is {len(data):,} bytes; Cloudflare static assets are limited to 25 MiB per file")
        if len(data) < 1000:
            raise SystemExit(f"{name} is too small to be an ONNX model")
        (out / name).write_bytes(data)
        info = MODEL_INFO.get(name, {})
        files[name] = {"sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data), **info,
                       "licenseStatus": "UNVERIFIED - operator must confirm code, weights, redistribution, public hosting, commercial use, attribution"}
    version = "buffalo_s-w600k_mbf-" + files["w600k_mbf.onnx"]["sha256"][:12]
    manifest = {
        "version": version,
        "licenseAcknowledged": bool(acknowledged),
        "licenseNote": "InsightFace pretrained weights: non-commercial research licence unless you hold other rights.",
        "source": URL,
        "licenseChecklist": "docs/FACE_MODEL_LICENSES.md",
        "files": files,
    }
    if antispoof:
        manifest["antispoofNote"] = "Operator-supplied presentation-attack model: you are responsible for its licence and for matching FACE_CONFIG.antispoof."
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return manifest


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--from-dir", type=Path, help="folder that already contains det_500m.onnx and w600k_mbf.onnx")
    ap.add_argument("--antispoof-file", type=Path, help="optional presentation-attack ONNX model you are licensed to ship")
    ap.add_argument("--i-have-license", action="store_true", help="confirm you may deploy ALL of these weights")
    ap.add_argument("--out", type=Path, default=OUT)
    args = ap.parse_args(argv)
    require_publication_acknowledgement(args.out, args.i_have_license)
    src = args.from_dir
    if src is None:
        print("Downloading", URL)
        with urllib.request.urlopen(URL, timeout=120) as resp:
            blob = resp.read()
        # Keep downloaded source weights out of the checkout and public tree. They are copied only to the
        # explicitly selected output after the destination policy above has passed.
        with tempfile.TemporaryDirectory(prefix="defenx-face-models-") as temp_dir:
            src = Path(temp_dir)
            with zipfile.ZipFile(io.BytesIO(blob)) as z:
                for name in FILES:
                    (src / name).write_bytes(z.read(name))
            manifest = build_manifest(src, args.out, args.i_have_license, args.antispoof_file)
    else:
        manifest = build_manifest(src, args.out, args.i_have_license, args.antispoof_file)
    print(json.dumps(manifest, indent=2))
    if not manifest["licenseAcknowledged"]:
        print("\nManifest written with licenseAcknowledged=false: the site will NOT load these models until you re-run with --i-have-license.", file=sys.stderr)


if __name__ == "__main__":
    main()
