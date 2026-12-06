# MiniFASNet-V2 model asset provenance

Model: MiniFASNet-V2 (2.7_80x80), converted to ONNX opset 11 from the upstream Silent-Face-Anti-Spoofing checkpoint.

Pinned source revision: d29c87568ca9b5662da803b10f217c4db20b142b
Model file: minifasnet_v2.onnx
SHA-256: d7b3cd9ba8a7ceb13baa8c4720902e27ca3112eff52f926c08804af6b6eecc7b
Size: 1,744,116 bytes
License declared by model repository and upstream project: Apache-2.0

Input: float32 [1,3,80,80], BGR, pixel values divided by 255 to [0,1]. Crop face bounding box with 2.7x margin, resize to 80x80 without alignment warp, convert HWC to NCHW.
Output: three logits/probabilities in order [live, print-attack, replay-attack]. Apply softmax; live probability is class 0. The project adapter must explicitly support this class order.

The licence permits use subject to Apache-2.0 conditions; it does not establish model accuracy, training-data rights beyond the upstream declarations, fairness, or resistance to unseen attacks. This model is an integration candidate, not production-certified anti-spoofing. Keep face decisions fail-closed until end-to-end preprocessing, ONNX runtime, real presentation-attack evaluation, and device validation pass.

Sources:
- https://huggingface.co/garciafido/minifasnet-v2-anti-spoofing-onnx/tree/d29c87568ca9b5662da803b10f217c4db20b142b
- https://github.com/minivision-ai/Silent-Face-Anti-Spoofing
