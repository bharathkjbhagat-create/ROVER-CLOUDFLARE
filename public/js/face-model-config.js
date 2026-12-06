/* DEFENX Face AI Configuration & Model Asset Registry.
 * Single source of truth for SCRFD, ArcFace, Anti-Spoof, MediaPipe liveness,
 * calibrated cosine thresholds, temporal verification, and asset integrity.
 * No DOM dependency; usable in browser main thread, Web Workers, and Node tests.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DEFENX_FACE_CONFIG = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const EVENT_TYPES = Object.freeze({
    KNOWN_PERSON: "KNOWN_PERSON",
    UNKNOWN_PERSON: "UNKNOWN_PERSON",
    SPOOF_SUSPECTED: "SPOOF_SUSPECTED",
    FACE_UNCLEAR: "FACE_UNCLEAR",
    MULTIPLE_FACES: "MULTIPLE_FACES",
    RECOGNITION_UNCERTAIN: "RECOGNITION_UNCERTAIN",
    CAMERA_FAILURE: "CAMERA_FAILURE",
    MODEL_FAILURE: "MODEL_FAILURE",
  });

  const VERDICTS = Object.freeze({
    RECOGNIZED: "FACE RECOGNIZED",
    UNKNOWN: "UNKNOWN PERSON",
    NOT_CLEAR: "FACE NOT CLEAR",
    UNVERIFIED: "UNVERIFIED",
    SPOOF_SUSPECTED: "SPOOF SUSPECTED",
    AI_UNAVAILABLE: "AI UNAVAILABLE",
    CAMERA_ERROR: "CAMERA ERROR",
  });

  const PAD_STATES = Object.freeze({
    LIVE_CANDIDATE: "LIVE_CANDIDATE",
    SPOOF_SUSPECTED: "SPOOF_SUSPECTED",
    UNVERIFIED: "UNVERIFIED",
  });

  const MODEL_CONFIG = Object.freeze({
    runtime: {
      ortCdnUrl: "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort.min.js",
      ortWasmBaseUrl: "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/",
      executionProviders: ["webgpu", "wasm"],
      workerScript: "/js/face-ai-worker.js",
      workerTimeoutMs: 8000,
      maxConsecutiveFailures: 3,
      adaptiveSampling: {
        desktopDetectIntervalMs: 85,   // ~10-15 FPS target
        mobileDetectIntervalMs: 140,   // adaptive mobile target
        identityIntervalFastMs: 180,   // ~5-10 FPS during confirmation
        identityIntervalConfirmedMs: 1800,
        antispoofIntervalMs: 450,
      },
    },
    models: {
      scrfd: {
        id: "scrfd_500m_bnkps",
        version: "1.0.0",
        manifestUrl: "/models/face/scrfd/manifest.json",
        modelUrl: "/models/face/scrfd/detector.onnx",
        inputWidth: 640,
        inputHeight: 640,
        desktopInputWidth: 640,
        desktopInputHeight: 640,
        strides: [8, 16, 32],
        numAnchors: 2,
        mean: 127.5,
        std: 128.0,
        scoreThreshold: 0.55,
        nmsIouThreshold: 0.4,
        maxDetections: 20,
        license: "MIT code / InsightFace non-commercial weights (verify before commercial use)",
        sha256: "5e4447f50245bbd7966bd6c0fa52938c61474a04ec7def48753668a9d8b4ea3a",
      },
      arcface: {
        id: "arcface_mobilefacenet_w600k_mbf",
        model: "arcface",
        version: "arcface-w600k-mbf-v2",
        manifestUrl: "/models/face/arcface/manifest.json",
        modelUrl: "/models/face/arcface/recognition.onnx",
        inputSize: 112,
        embeddingDim: 512,
        mean: 127.5,
        std: 127.5,
        license: "MIT code / InsightFace non-commercial weights (verify before commercial use)",
        sha256: "9cc6e4a75f0e2bf0b1aed94578f144d15175f357bdc05e815e5c4a02b319eb4f",
      },
      antispoof: {
        id: "minifasnet_v2_antispoof",
        version: "minifasnet-v2-1.0",
        manifestUrl: "/models/face/antispoof/manifest.json",
        modelUrl: "/models/face/antispoof/antispoof.onnx",
        inputSize: 80,
        cropScale: 2.7,
        liveClassIndex: 1,
        liveThreshold: 0.72,
        spoofThreshold: 0.55,
        license: "Apache-2.0 (minivision-ai Silent-Face-Anti-Spoofing)",
        sha256: "d7b3cd9ba8a7ceb13baa8c4720902e27ca3112eff52f926c08804af6b6eecc7b",
      },
      mediapipeLandmarker: {
        enabled: true,
        role: "supporting_liveness_cues_only",
        notForIdentity: true,
        license: "Apache-2.0",
      },
    },
    quality: {
      minFaceWidthPx: 56,
      minFaceHeightPx: 56,
      minDetectorScore: 0.55,
      maxYawRatio: 0.42,
      maxRollDeg: 28,
      minSharpness: 25,
      minLuma: 35,
      maxLuma: 235,
      maxAlignmentRmseRatio: 0.22,
      minAspectRatio: 0.55,
      maxAspectRatio: 1.55,
    },
    matching: {
      // Calibrated ArcFace 512-dim cosine similarity thresholds (range [-1, 1]).
      // Do NOT assume 0.60 is universal; recalibrate per deployment dataset.
      arcface: {
        matchThreshold: 0.42,
        unknownThreshold: 0.28,
        marginThreshold: 0.06,
        embeddingDim: 512,
      },
      // Legacy 128-dim face-api.js Euclidean thresholds kept strictly isolated.
      legacyFaceApi: {
        matchDistance: 0.60,
        unknownDistance: 0.62,
        marginDistance: 0.04,
        embeddingDim: 128,
      },
    },
    temporal: {
      minObservations: 3,
      maxObservationsWindow: 5,
      minAgreementRatio: 0.6,
      maxObservationAgeMs: 9000,
      minInterFrameDeltaMs: 120,
      minFrameDiffScore: 0.4, // rejects frozen/identical frames while allowing calm live webcam users
      trackLossMs: 5500,
      recognitionTimeoutMs: 15000,
      switchConfirmCount: 4, // higher bar to flip an already-confirmed identity
    },
    tracking: {
      highScoreThreshold: 0.55,
      lowScoreThreshold: 0.25,
      matchIouThreshold: 0.25,
      secondStageIouThreshold: 0.15,
      maxTrackAgeMs: 6000,
      maxSpatialJumpRatio: 1.6,
    },
    alerts: {
      dedupeCooldownMs: 6000,
      spoofCooldownMs: 8000,
    },
    enrollment: {
      currentVersion: 2,
      maxProfiles: 50,
      maxSamplesPerProfile: 3,
    },
  });

  async function sha256Hex(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    if (typeof crypto !== "undefined" && crypto.subtle && typeof crypto.subtle.digest === "function") {
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
    }
    if (typeof require === "function") {
      const nodeCrypto = require("node:crypto");
      return nodeCrypto.createHash("sha256").update(bytes).digest("hex");
    }
    throw new Error("SHA-256 verification unavailable in this environment");
  }

  async function verifyAssetIntegrity(buffer, expectedSha256) {
    if (!expectedSha256) return { verified: true, skipped: true, actual: null };
    const normalized = String(expectedSha256).trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(normalized)) {
      return { verified: false, skipped: false, error: "Invalid SHA-256 format", actual: null };
    }
    const actual = await sha256Hex(buffer);
    return {
      verified: actual === normalized,
      skipped: false,
      actual,
      expected: normalized,
      error: actual === normalized ? null : "Model asset SHA-256 integrity mismatch",
    };
  }

  function isLegacyModel(modelName, dim) {
    return modelName === "face-api" || modelName === "face-api.js" || dim === 128;
  }

  function isArcFaceModel(modelName, dim) {
    return (modelName === "arcface" || !modelName) && dim === 512;
  }

  return {
    EVENT_TYPES,
    VERDICTS,
    PAD_STATES,
    MODEL_CONFIG,
    sha256Hex,
    verifyAssetIntegrity,
    isLegacyModel,
    isArcFaceModel,
  };
});
