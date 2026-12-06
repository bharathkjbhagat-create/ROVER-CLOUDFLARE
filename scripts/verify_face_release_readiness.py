#!/usr/bin/env python3
"""Fail-closed DEFENX face-AI release evidence gate.

This checks that required evidence is present; it does not certify the truth
of human-entered device or migration results and never invents accuracy data.

Usage:
  python scripts/verify_face_release_readiness.py --evidence artifacts/face-release-evidence.json

Evidence schema:
{
  "antispoof": {
    "model": "public/models/face/antispoof.onnx",
    "sha256": "<64 hex chars>",
    "license": "Apache-2.0",
    "license_file": "public/models/face/LICENSE-ANTISPOOF.txt",
    "tested_attack_samples": 100
  },
  "calibration": {
    "report": "artifacts/face-calibration.json",
    "model": "sface",
    "camera_set": "named camera cohort",
    "consented": true
  },
  "devices": [{
    "device": "phone and OS version", "camera": "camera name",
    "browser": "browser/version", "passed": true,
    "report": "artifacts/device-test.json"
  }],
  "migration": {
    "report": "artifacts/migration-test.json",
    "same_profile_ids_preserved": true,
    "legacy_records_preserved": true,
    "rollback_verified": true
  }
}

The calibration report must be produced by calibrate_face_threshold.py.
Device and migration reports require human review. Missing evidence blocks
release; passing this gate is not an independent security certification.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path


def read_json(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"cannot read JSON {path}: {exc}") from exc


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--evidence", type=Path, required=True)
    args = parser.parse_args(argv)
    root = args.root.resolve()
    evidence_path = args.evidence if args.evidence.is_absolute() else root / args.evidence
    try:
        evidence = read_json(evidence_path)
    except ValueError as exc:
        print(f"BLOCKED: {exc}")
        return 2

    checks = []

    def require(name, condition, detail):
        checks.append((name, bool(condition), detail))

    anti = evidence.get("antispoof") or {}
    model_path = root / str(anti.get("model", ""))
    license_path = root / str(anti.get("license_file", ""))
    require("anti-spoof model present", model_path.is_file(), str(model_path))
    if model_path.is_file():
        actual = sha256(model_path)
        expected = str(anti.get("sha256", "")).lower()
        require("anti-spoof SHA-256 pinned",
                bool(re.fullmatch(r"[0-9a-f]{64}", expected)) and actual == expected,
                f"expected {expected or 'missing hash'}, got {actual}")
    require("anti-spoof license identified",
            anti.get("license") in {"MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause"},
            "record and review the exact upstream license; unsupported or missing license blocks release")
    require("anti-spoof license notice present", license_path.is_file(), str(license_path))
    require("attack evaluation sample minimum",
            isinstance(anti.get("tested_attack_samples"), int) and anti.get("tested_attack_samples", 0) >= 100,
            "at least 100 documented attack samples; this minimum does not imply broad attack coverage")

    calibration = evidence.get("calibration") or {}
    report_path = root / str(calibration.get("report", ""))
    require("calibration report present", report_path.is_file(), str(report_path))
    require("calibration consent confirmed", calibration.get("consented") is True,
            "consented representative data collection must be confirmed")
    require("calibration model recorded", bool(calibration.get("model")), "record exact embedding model/version")
    require("calibration camera cohort recorded", bool(calibration.get("camera_set")),
            "record evaluated camera cohort")
    if report_path.is_file():
        try:
            report = read_json(report_path)
            proposed = report.get("proposed") or {}
            require("target FAR statistically resolvable",
                    proposed.get("statistically_resolvable") is True,
                    f"impostor pairs={report.get('impostor_pairs', 0)}; see calibration report warnings")
            require("match/unknown/margin values present",
                    all(key in proposed for key in ("match", "unknown", "margin")),
                    "calibration report must contain all three values")
            require("calibration model matches evidence",
                    str(report.get("model", "")).lower() == str(calibration.get("model", "")).lower(),
                    f"report={report.get('model')!r}, evidence={calibration.get('model')!r}")
        except (ValueError, TypeError) as exc:
            require("calibration report valid JSON", False, str(exc))

    devices = evidence.get("devices") or []
    require("physical device coverage", isinstance(devices, list) and len(devices) >= 1,
            "at least one real phone/tablet camera result is required; desktop simulation is insufficient")
    if isinstance(devices, list):
        for index, device in enumerate(devices):
            prefix = f"device[{index}]"
            require(prefix + " environment named",
                    all(bool(device.get(key)) for key in ("device", "camera", "browser")),
                    "device/OS, camera, and browser/version are required")
            require(prefix + " test passed", device.get("passed") is True,
                    "physical-device test must pass")
            device_report = root / str(device.get("report", ""))
            require(prefix + " report present", device_report.is_file(), str(device_report))

    migration = evidence.get("migration") or {}
    migration_report = root / str(migration.get("report", ""))
    require("migration report present", migration_report.is_file(), str(migration_report))
    for key in ("same_profile_ids_preserved", "legacy_records_preserved", "rollback_verified"):
        require("migration " + key, migration.get(key) is True, "must be explicitly verified")

    for name, passed, detail in checks:
        print(f"{'PASS' if passed else 'BLOCKED'}  {name}: {detail}")
    failures = sum(not passed for _, passed, _ in checks)
    if failures:
        print(f"\nRELEASE BLOCKED: {failures} of {len(checks)} evidence checks failed.")
        return 1
    print(f"\nEVIDENCE COMPLETE: {len(checks)} checks passed. This is not independent certification.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
