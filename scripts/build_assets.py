#!/usr/bin/env python3
"""Build standalone WebP assets and minified dashboard CSS bundles."""
from __future__ import annotations

import base64
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ASSETS = {
    "ROVER_DEVICE_IMAGE": (ROOT / "public/rover-device-photo.js", ROOT / "public/rover-device.webp"),
    "ROVER_LEFT_IMAGE": (ROOT / "public/rover-left-photo.js", ROOT / "public/rover-left.webp"),
}

# Preserve exact cascade order around phone-camera.css and fleet-panel.css
# (which remain standalone links for existing contract checks).
CSS_BUNDLES = {
    "public/bundle-base.min.css": [
        "public/style.css",
        "public/monitor.css",
        "public/defenx-refinement.css",
        "public/detection-events.css",
        "public/map-enhancements.css",
        "public/face-recognition.css",
    ],
    "public/bundle-overrides.min.css": [
        "public/dashboard-refinement.css",
        "public/mobile-layout-fix.css",
        "public/unslop-refinement.css",
        "public/light-theme.css",
        "public/ai-face-controls-cleanup.css",
    ],
}

_CSS_TOKEN_RE = re.compile(
    r'("(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\'|/\*.*?\*/)',
    re.S,
)


def minify_css(source: str) -> str:
    """Safely strip comments and redundant whitespace while keeping calc()/strings intact."""
    parts: list[str] = []
    pos = 0
    for match in _CSS_TOKEN_RE.finditer(source):
        chunk = source[pos:match.start()]
        if chunk:
            chunk = re.sub(r"\s+", " ", chunk)
            chunk = re.sub(r"\s*([{};,])\s*", r"\1", chunk)
            parts.append(chunk)
        token = match.group(0)
        if not token.startswith("/*"):
            parts.append(token)
        pos = match.end()
    tail = source[pos:]
    if tail:
        tail = re.sub(r"\s+", " ", tail)
        tail = re.sub(r"\s*([{};,])\s*", r"\1", tail)
        parts.append(tail)
    return "".join(parts).strip()

def valid_webp(path: Path) -> bool:
    if not path.is_file():
        return False
    data = path.read_bytes()
    return len(data) >= 16 and data[:4] == b"RIFF" and data[8:12] == b"WEBP"

for variable, (source_path, output_path) in ASSETS.items():
    marker = "data:image/webp;base64,"
    source_line = None
    if source_path.is_file():
        source_line = next(
            (line.strip() for line in source_path.read_text(encoding="utf-8").splitlines()
             if line.strip().startswith(f"window.{variable}=")),
            None,
        )

    if source_line and marker in source_line:
        encoded = source_line.split(marker, 1)[1].rsplit('"', 1)[0].rsplit("'", 1)[0]
        try:
            data = base64.b64decode(encoded, validate=True)
        except Exception as exc:
            raise SystemExit(f"Invalid embedded WebP data for {variable}: {exc}") from exc
        if len(data) < 16 or data[:4] != b"RIFF" or data[8:12] != b"WEBP":
            raise SystemExit(f"Decoded asset is not a valid WebP container: {output_path.name}")
        output_path.write_bytes(data)
        print(f"Generated {output_path.relative_to(ROOT)} ({len(data)} bytes) from embedded source")
    elif valid_webp(output_path):
        print(f"Using checked-in {output_path.relative_to(ROOT)} ({output_path.stat().st_size} bytes)")
    else:
        raise SystemExit(
            f"No embedded data URI for {variable} and no valid checked-in asset at "
            f"{output_path.relative_to(ROOT)}"
        )

for bundle_rel, sources in CSS_BUNDLES.items():
    raw_total = 0
    chunks: list[str] = []
    for rel in sources:
        src_path = ROOT / rel
        if not src_path.is_file():
            raise SystemExit(f"Missing stylesheet input for {bundle_rel}: {rel}")
        text = src_path.read_text(encoding="utf-8")
        raw_total += len(text.encode("utf-8"))
        chunks.append(minify_css(text))
    combined = "\n".join(chunks) + "\n"
    out_path = ROOT / bundle_rel
    out_path.write_text(combined, encoding="utf-8", newline="\n")
    out_size = len(combined.encode("utf-8"))
    print(f"Generated {bundle_rel}: {out_size:,} bytes (from {raw_total:,} bytes, {len(sources)} files)")
