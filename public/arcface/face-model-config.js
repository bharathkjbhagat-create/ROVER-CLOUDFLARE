// DEFENX face-AI configuration: the single place for model files, runtime options and decision thresholds.
//
// EVERY numeric threshold below is an UNCALIBRATED DEFAULT. None was measured on this deployment's cameras or
// people. Calibrate with scripts/calibrate_face_threshold.py (FAR / FRR / TPR) and docs/FACE_ARCFACE_DEPLOY.md
// before relying on automatic decisions.
export const FACE_CONFIG = {
  modelBase: '/models/face/',
  manifestUrl: '/models/face/manifest.json', // written by scripts/fetch_face_models.py: SHA-256 + license gate
  openCvUrl: '/vendor/opencv-5.0.0.js',
  openCvFile: 'opencv-5.0.0.js',
  detector: { file: 'face_detection_yunet_2023mar.onnx', inputSize: 320, scoreThreshold: 0.6, nmsIou: 0.3, maxFaces: 10 },
  recognizer: { file: 'face_recognition_sface_2021dec_int8.onnx', inputSize: 112, embeddingDim: 128, mean: 0, std: 1 },
  // Bundled Apache-2.0 MiniFASNetV2 CNN anti-spoof model (verified separately via /models/face/antispoof/manifest.json).
  antispoof: {
    manifestUrl: '/models/face/antispoof/manifest.json',
    modelUrl: '/models/face/antispoof/antispoof.onnx',
    file: 'antispoof.onnx', inputSize: 80, cropScale: 2.7, channelOrder: 'bgr', pixelScale: 1,
    mean: [0, 0, 0], std: [1, 1, 1], output: 'softmax3', liveIndex: 1,
    liveThreshold: 0.78, spoofThreshold: 0.48, minObservations: 3, windowMs: 6000,
    sha256: 'd7b3cd9ba8a7ceb13baa8c4720902e27ca3112eff52f926c08804af6b6eecc7b',
  },
  frame: {
    maxSide: 640, maxAnalysisAgeMs: 3500, analyzeTimeoutMs: 8000, maxMetricFaces: 4, maxEmbedPerFrame: 2,
    // Face-region-of-interest detection: while every tracked face is being seen, YuNet looks only at a padded region
    // around them (the face gets more detector pixels); a full-frame pass every fullFrameEveryMs finds newcomers, and
    // any lost/unconfirmed track forces a full frame at once. Implemented and unit/browser-tested with stubs, but its
    // effect on REAL models is unmeasured, so it is OFF by default: enable it only after comparing detection recall and
    // latency with and without it on your devices. The model input is resized to its configured square input size.
    roi: { enabled: false, padding: 0.6, minSide: 160, fullFrameEveryMs: 1000, maxAreaFraction: 0.6, inputSize: null },
  },
  quality: {
    minFaceWidth: 48, minDetScore: 0.55, maxYaw: 0.52, maxPitch: 0.40, maxRollDeg: 35,
    minSharpness: 25, lumaMin: 30, lumaMax: 238, minContrast: 12, maxAlignResidual: 0.14, maxOutsideFraction: 0.22,
  },
  // OpenCV's published SFace cosine verification reference is 0.363. DEFENX uses a stricter default (0.40, margin 0.07)
  // configurable by ADMIN; it remains explicitly uncalibrated against deployment-specific cameras and subjects.
  matching: { match: 0.40, unknown: 0.25, margin: 0.07, calibration: 'uncalibrated' },
  tracking: {
    highScore: 0.5, lowScore: 0.3, matchIou: 0.2, tentativeIou: 0.3, lowIou: 0.5,
    maxAgeMs: 2500, minHits: 2, measStd: 0.05, accelStd: 4, sizeAccelFactor: 0.25,
  },
  temporal: {
    minObservations: 3, unknownMinObservations: 4, minSpacingMs: 250, maxObservationAgeMs: 8000,
    consistency: 0.75, timeoutMs: 20000, switchObservations: 3, trackSwitchSimilarity: 0.22,
  },
  identity: { fastIntervalMs: 300, slowIntervalMs: 6000 },
  liveness: {
    // Hardened multi-signal liveness: active randomized challenge + natural motion + head pose + 3D parallax proxy +
    // texture/reflection/bezel PAD + temporal replay checks + MiniFASNetV2 CNN when loaded.
    policy: 'challenge',
    sensitivity: 0.65,
    antispoofSensitivity: 0.65,
    verificationTimeoutMs: 20000,
    landmarkIntervalMs: 90, maskIntervalMs: 600,
    mediapipe: {
      enabled: true,
      module: '/vendor/mediapipe/vision_bundle.mjs',
      wasmBase: '/vendor/mediapipe',
      modelUrl: '/models/face/face_landmarker.task',
      modelSha256: '64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff',
      numFaces: 3,
    },
  },
  health: { failuresBeforeUnavailable: 3 },
  // Model-load / worker recovery (network interruption, worker crash). Transient failures are retried after these
  // delays; permanent ones (models not deployed, license not acknowledged, integrity failure, unsupported browser,
  // insecure context) never are. The browser's `online` event also restarts a stalled load. The camera reports
  // unavailable/unverified until inference recovers.
  recovery: { retryDelaysMs: [5000, 15000, 45000, 120000] },
};
