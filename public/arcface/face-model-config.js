// DEFENX face-AI configuration: the single place for model files, runtime options and decision thresholds.
//
// EVERY numeric threshold below is an UNCALIBRATED DEFAULT. None was measured on this deployment's cameras or
// people. Calibrate with scripts/calibrate_face_threshold.py (FAR / FRR / TPR) and docs/FACE_ARCFACE_DEPLOY.md
// before relying on automatic decisions.
export const FACE_CONFIG = {
  ort: {
    // Pinned. Self-host (ort.all.min.mjs + the *.wasm files) to remove the third-party request, and set
    // moduleSha256 to make the worker verify the module before running it.
    base: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/',
    module: 'ort.all.min.mjs',
    moduleSha256: null,
    providers: ['webgpu', 'wasm'], // WebGPU where the browser has it, WASM everywhere else
  },
  modelBase: '/models/face/',
  manifestUrl: '/models/face/manifest.json', // written by scripts/fetch_face_models.py: sha256 + licence gate
  detector: { file: 'det_500m.onnx', inputSize: 640, scoreThreshold: 0.3, nmsIou: 0.4, maxFaces: 10, mean: 127.5, std: 128 },
  recognizer: { file: 'w600k_mbf.onnx', inputSize: 112, embeddingDim: 512, mean: 127.5, std: 127.5 },
  // Optional presentation-attack CNN. Absent from the manifest => disabled (the live challenge stays the gate).
  // Defaults describe a MiniFASNet-style ONNX export; override to match the model you are licensed to ship.
  antispoof: {
    file: 'antispoof.onnx', inputSize: 80, cropScale: 2.7, channelOrder: 'bgr', pixelScale: 1,
    mean: [0, 0, 0], std: [1, 1, 1], output: 'softmax3', liveIndex: 1,
    liveThreshold: 0.8, spoofThreshold: 0.4, minObservations: 3, windowMs: 6000,
  },
  frame: {
    maxSide: 640, maxAnalysisAgeMs: 1500, analyzeTimeoutMs: 8000, maxMetricFaces: 4, maxEmbedPerFrame: 2,
    // Face-region-of-interest detection: while every tracked face is being seen, SCRFD looks only at a padded region
    // around them (the face gets more detector pixels); a full-frame pass every fullFrameEveryMs finds newcomers, and
    // any lost/unconfirmed track forces a full frame at once. Implemented and unit/browser-tested with stubs, but its
    // effect on REAL models is unmeasured, so it is OFF by default: enable it only after comparing detection recall and
    // latency with and without it on your devices. inputSize:null keeps the model input at detector.inputSize
    // (resolution gain only); a smaller multiple of 32 (e.g. 320) also lowers latency but ONLY works with an SCRFD
    // export that has a dynamic input shape.
    roi: { enabled: false, padding: 0.6, minSide: 160, fullFrameEveryMs: 1000, maxAreaFraction: 0.6, inputSize: null },
  },
  quality: {
    minFaceWidth: 56, minDetScore: 0.55, maxYaw: 0.45, maxPitch: 0.25, maxRollDeg: 35,
    minSharpness: 25, lumaMin: 35, lumaMax: 235, minContrast: 10, maxAlignResidual: 0.09, maxOutsideFraction: 0.15,
  },
  matching: { match: 0.45, unknown: 0.3, margin: 0.05, calibration: 'uncalibrated' },
  tracking: {
    highScore: 0.5, lowScore: 0.3, matchIou: 0.2, tentativeIou: 0.3, lowIou: 0.5,
    maxAgeMs: 2000, minHits: 2, measStd: 0.05, accelStd: 4, sizeAccelFactor: 0.25,
  },
  temporal: {
    minObservations: 3, unknownMinObservations: 4, minSpacingMs: 250, maxObservationAgeMs: 8000,
    consistency: 0.75, timeoutMs: 12000, switchObservations: 3, trackSwitchSimilarity: 0.2,
  },
  identity: { fastIntervalMs: 300, slowIntervalMs: 6000, legacyFastMs: 900, legacySlowMs: 6000 },
  liveness: {
    // 'challenge'            : a live (random) action challenge is required, exactly as before ArcFace.
    // 'passive_or_challenge' : a passing anti-spoof CNN can stand in for the challenge. Use only after you have
    //                          measured the CNN on real attacks; it is NOT the default.
    policy: 'challenge',
    landmarkIntervalMs: 150, maskIntervalMs: 600,
    mediapipe: {
      enabled: false, // OFF by default: needs validating on your devices before it may feed liveness
      module: 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs',
      wasmBase: 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm',
      modelUrl: 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task',
      numFaces: 3,
    },
  },
  health: { failuresBeforeUnavailable: 3 },
  // Model-load / worker recovery (network interruption, worker crash). Transient failures are retried after these
  // delays; permanent ones (models not deployed, licence not acknowledged, integrity failure, unsupported browser,
  // insecure context) never are. The browser's `online` event also restarts a stalled load. Matching uses the
  // existing face-api path while ArcFace is down, so a retry never leaves the camera without recognition.
  recovery: { retryDelaysMs: [5000, 15000, 45000, 120000] },
};
