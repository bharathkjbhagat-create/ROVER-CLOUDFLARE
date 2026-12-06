# Face-AI model licensing and substitution decision

This project must not require purchasing or requesting a bespoke licence for the model assets selected here. Use only assets whose published terms explicitly permit the intended use, retain their notices, and pin the exact downloaded bytes by SHA-256 before deployment.

## Decision

- Do not bundle InsightFace SCRFD or ArcFace pretrained weights: their upstream model terms limit the released pretrained models to non-commercial research use. A non-commercial project is not automatically a research project.
- Keep the existing YuNet + SFace pipeline isolated until a separately licensed replacement is integrated and validated. Do not silently relabel SFace as ArcFace or YuNet as SCRFD.
- Candidate anti-spoof asset: MiniFASNetV2 ONNX from the Hugging Face repository `garciafido/minifasnet-v2-anti-spoofing-onnx`. Its model card declares Apache-2.0 and identifies the export as originating from Minivision AI's Silent-Face-Anti-Spoofing project. The upstream Silent-Face-Anti-Spoofing project also publishes Apache-2.0 terms. Review and retain the exact LICENSE file distributed with the selected revision.
- Candidate detector/recognizer replacements must be assessed independently; this anti-spoof model does not satisfy the PDF's SCRFD or ArcFace requirements.

## Important validation boundary

A permissive licence addresses permission to use the asset; it does not establish biometric performance, demographic fairness, resistance to unseen attacks, or suitability for production. Published CelebA-Spoof benchmark figures are not DEFENX acceptance results. Do not enable positive identity decisions based on this candidate until preprocessing, input tensor layout, output interpretation, camera-domain performance, attack coverage, and threshold calibration have been verified on representative, consented data.

## Required integration controls

1. Pin the exact upstream revision, model SHA-256, model card, and licence notice.
2. Verify the ONNX input/output names, shapes, colour order, pixel range, crop scale, and class order against upstream source.
3. Add deterministic preprocessing and inference tests using known fixtures; do not treat synthetic tensors as accuracy evidence.
4. Keep the production path fail-closed when the model is missing, hash-mismatched, unsupported, or below a validated confidence threshold.
5. Record real presentation-attack evaluations and device/browser results before changing release status.
6. Keep model and dataset licences separate. Do not infer that a permissive code or model-export repository relicenses a restricted training dataset or unrelated weights.

## Sources reviewed

- Model card and declared Apache-2.0 licence: https://huggingface.co/garciafido/minifasnet-v2-anti-spoofing-onnx
- Upstream Silent-Face-Anti-Spoofing project: https://github.com/minivision-ai/Silent-Face-Anti-Spoofing
- InsightFace model licensing distinction: https://github.com/deepinsight/insightface/wiki/Model-License
