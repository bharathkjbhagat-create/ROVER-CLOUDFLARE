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
  // No anti-spoof model file is bundled. These adapter defaults remain for isolated utility tests only;
  // production liveness uses the random action challenge and local MediaPipe landmarks.
  antispoof: {
    // FAIL CLOSED: there is currently no licensed, validated CNN weight file in this repository.
    // Until one is approved, challenge-only evidence cannot authenticate or trigger unknown-person alerts.
    required: true,
    file: 'antispoof.onnx', inputSize: 80, cropScale: 2.7, channelOrder: 'bgr', pixelScale: 1,
    mean: [0, 0, 0], std: [1, 1, 1], output: 'softmax3', liveIndex: 0, // pinned MiniFASNet-V2 class order: [live, print-attack, replay-attack]

    liveThreshold: 0.8, spoofThreshold: 0.4, minObservations: 3, windowMs: 6000,
  },
  frame: {
    maxSide: 640, maxAnalysisAgeMs: 1500, analyzeTimeoutMs: 8000, maxMetricFaces: 4, maxEmbedPerFrame: 2,
    // Face-region-of-interest detection: while every tracked face is being seen, YuNet looks only at a padded region
    // around them (the face gets more detector pixels); a full-frame pass every fullFrameEveryMs finds newcomers, and
    // any lost/unconfirmed track forces a full frame at once. Implemented and unit/browser-tested with stubs, but its
    // effect on REAL models is unmeasured, so it is OFF by default: enable it only after comparing detection recall and
    // latency with and without it on your devices. The model input is resized to its configured square input size.
    roi: { enabled: false, padding: 0.6, minSide: 160, fullFrameEveryMs: 1000, maxAreaFraction: 0.6, inputSize: null },
  },
  quality: {
    minFaceWidth: 56, minDetScore: 0.55, maxYaw: 0.45, maxPitch: 0.25, maxRollDeg: 35,
    minSharpness: 25, lumaMin: 35, lumaMax: 235, minContrast: 10, maxAlignResidual: 0.09, maxOutsideFraction: 0.15,
  },
  // OpenCV's published SFace cosine verification reference is 0.363. DEFENX's unknown/margin decision policy still
  // needs calibration against the project's enrolled people and camera; it remains explicitly uncalibrated.
  matching: { match: 0.363, unknown: 0.25, margin: 0.05, calibration: 'uncalibrated' },
  tracking: {
    highScore: 0.5, lowScore: 0.3, matchIou: 0.2, tentativeIou: 0.3, lowIou: 0.5,
    maxAgeMs: 2000, minHits: 2, measStd: 0.05, accelStd: 4, sizeAccelFactor: 0.25,
  },
  temporal: {
    minObservations: 3, unknownMinObservations: 4, minSpacingMs: 250, maxObservationAgeMs: 8000,
    consistency: 0.75, timeoutMs: 12000, switchObservations: 3, trackSwitchSimilarity: 0.2,
  },
  identity: { fastIntervalMs: 300, slowIntervalMs: 6000 },
  liveness: {
    // A live random action challenge is required. The landmark model only measures the requested action;
    // it does not prove identity or defeat all presentation attacks.
    policy: 'challenge',
    landmarkIntervalMs: 150, maskIntervalMs: 600,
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
