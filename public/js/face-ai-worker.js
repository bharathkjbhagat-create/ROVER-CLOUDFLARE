/* DEFENX Face AI Web Worker (ONNX Runtime Web: WebGPU -> WASM fallback).
 * Executes SCRFD face detection, 5-point alignment, ArcFace 512-dim embedding generation,
 * and CNN Anti-Spoofing off the main UI thread so the dashboard stays responsive.
 * Initializes models once, verifies optional SHA-256 asset integrity, and drops stale frames
 * under load. Never logs raw biometric embeddings.
 */
"use strict";

importScripts(
  "/js/face-model-config.js",
  "/js/face-preprocessing.js",
  "/js/face-detector.js",
  "/js/face-alignment.js",
  "/js/face-quality.js",
  "/js/arcface-engine.js",
  "/js/face-liveness.js"
);

const CFG = self.DEFENX_FACE_CONFIG;
const PREP = self.DEFENX_FACE_PREPROCESSING;
const DET = self.DEFENX_FACE_DETECTOR;
const ALIGN = self.DEFENX_FACE_ALIGNMENT;
const QUAL = self.DEFENX_FACE_QUALITY;
const ARCFACE = self.DEFENX_ARCFACE_ENGINE;
const LIVENESS = self.DEFENX_FACE_LIVENESS;

const state = {
  initialized: false,
  provider: "none",
  ortLoaded: false,
  sessions: { scrfd: null, arcface: null, antispoof: null },
  manifests: { scrfd: null, arcface: null, antispoof: null },
  available: { scrfd: false, arcface: false, antispoof: false },
  modelLoadMs: 0,
  lastError: null,
};

async function detectPreferredProvider() {
  if (typeof navigator !== "undefined" && navigator.gpu && typeof navigator.gpu.requestAdapter === "function") {
    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (adapter) return ["webgpu", "wasm"];
    } catch (_) { /* fallback to wasm */ }
  }
  return ["wasm"];
}

async function fetchJsonSafe(url) {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) return null;
  return await res.json();
}

async function fetchVerifiedModelBuffer(url, expectedSha256) {
  const res = await fetch(url, { cache: "force-cache" });
  if (!res.ok) return { ok: false, reason: "HTTP " + res.status };
  const contentType = String(res.headers.get("content-type") || "").toLowerCase();
  if (contentType.includes("text/html")) return { ok: false, reason: "Model binary not hosted" };
  const buf = await res.arrayBuffer();
  if (!buf || buf.byteLength < 1024) return { ok: false, reason: "Invalid model buffer size" };
  if (expectedSha256) {
    const check = await CFG.verifyAssetIntegrity(buf, expectedSha256);
    if (!check.verified) return { ok: false, reason: check.error || "SHA-256 verification failed" };
  }
  return { ok: true, buffer: new Uint8Array(buf) };
}

async function loadOrtRuntime() {
  if (self.ort) {
    state.ortLoaded = true;
    return self.ort;
  }
  try {
    importScripts(CFG.MODEL_CONFIG.runtime.ortCdnUrl);
    if (self.ort && self.ort.env) {
      self.ort.env.logLevel = "error";
      if (self.ort.env.wasm) {
        self.ort.env.wasm.wasmPaths = CFG.MODEL_CONFIG.runtime.ortWasmBaseUrl;
        self.ort.env.wasm.numThreads = 1;
        self.ort.env.wasm.simd = true;
      }
    }
    state.ortLoaded = Boolean(self.ort);
    return self.ort || null;
  } catch (err) {
    state.lastError = "ONNX Runtime Web unavailable: " + String(err && err.message || err);
    return null;
  }
}

async function tryCreateSession(ort, modelKey, modelDef, providers) {
  const manifest = await fetchJsonSafe(modelDef.manifestUrl);
  state.manifests[modelKey] = manifest;
  const expectedSha = (manifest && manifest.integrity && manifest.integrity.sha256) || modelDef.sha256;
  const modelUrl = (manifest && manifest.modelFile) || modelDef.modelUrl;

  const fetched = await fetchVerifiedModelBuffer(modelUrl, expectedSha);
  if (!fetched.ok) return { loaded: false, reason: fetched.reason };

  for (const ep of providers) {
    try {
      const session = await ort.InferenceSession.create(fetched.buffer, {
        executionProviders: [ep],
        graphOptimizationLevel: "all",
      });
      return { loaded: true, session, provider: ep };
    } catch (_) {
      // Try next execution provider (e.g., fallback from webgpu to wasm)
    }
  }
  return { loaded: false, reason: "No compatible ONNX execution provider" };
}

async function handleInit() {
  if (state.initialized) {
    return {
      ok: true,
      provider: state.provider,
      available: state.available,
      modelLoadMs: state.modelLoadMs,
      ortLoaded: state.ortLoaded,
    };
  }
  const started = performance.now();
  const providers = await detectPreferredProvider();
  const ort = await loadOrtRuntime();
  if (!ort) {
    state.initialized = true;
    state.provider = "none";
    state.modelLoadMs = Math.round(performance.now() - started);
    return {
      ok: false,
      provider: "none",
      available: state.available,
      modelLoadMs: state.modelLoadMs,
      ortLoaded: false,
      reason: state.lastError || "ONNX Runtime Web unavailable",
    };
  }

  let activeProvider = providers[providers.length - 1] || "wasm";
  const models = CFG.MODEL_CONFIG.models;
  for (const key of ["scrfd", "arcface", "antispoof"]) {
    const res = await tryCreateSession(ort, key, models[key], providers);
    if (res.loaded) {
      state.sessions[key] = res.session;
      state.available[key] = true;
      activeProvider = res.provider;
    } else {
      state.available[key] = false;
    }
  }

  state.initialized = true;
  state.provider = (state.available.scrfd || state.available.arcface) ? activeProvider : providers[0] || "wasm";
  state.modelLoadMs = Math.round(performance.now() - started);
  return {
    ok: state.available.scrfd && state.available.arcface,
    provider: state.provider,
    available: state.available,
    modelLoadMs: state.modelLoadMs,
    ortLoaded: state.ortLoaded,
    reason: state.available.scrfd && state.available.arcface
      ? null
      : "ONNX model weights not hosted under /models/face/; fallback mode ready",
  };
}

async function runOnnxDetectAndEmbed(image, options) {
  const ort = self.ort;
  if (!ort || !state.sessions.scrfd) {
    throw new Error("SCRFD ONNX session is not initialized");
  }
  const opts = options || {};
  const scrfdCfg = CFG.MODEL_CONFIG.models.scrfd;
  const targetW = opts.inputWidth || scrfdCfg.inputWidth;
  const targetH = opts.inputHeight || scrfdCfg.inputHeight;

  const t0 = performance.now();
  const pre = PREP.preprocessForSCRFD(image, {
    targetWidth: targetW,
    targetHeight: targetH,
    mean: scrfdCfg.mean,
    std: scrfdCfg.std,
  });
  const inputName = state.sessions.scrfd.inputNames[0] || "input.1";
  const tensor = new ort.Tensor("float32", pre.tensor, pre.dims);
  const rawOutputs = await state.sessions.scrfd.run({ [inputName]: tensor });
  const grouped = DET.groupOnnxOutputsByStride(
    rawOutputs,
    targetW,
    targetH,
    scrfdCfg.strides,
    scrfdCfg.numAnchors
  );
  const detections = DET.decodeSCRFDOutputs(
    grouped,
    {
      inputWidth: targetW,
      inputHeight: targetH,
      scale: pre.scale,
      origWidth: pre.origWidth,
      origHeight: pre.origHeight,
    },
    {
      scoreThreshold: scrfdCfg.scoreThreshold,
      nmsIouThreshold: scrfdCfg.nmsIouThreshold,
      maxDetections: scrfdCfg.maxDetections,
    }
  );
  const detectMs = performance.now() - t0;

  let alignMs = 0, embedMs = 0, antispoofMs = 0;
  const results = [];
  const runEmbedBudget = opts.embedBudget !== undefined ? opts.embedBudget : 2;
  let embeddedCount = 0;

  for (const det of detections) {
    const aStart = performance.now();
    const alignedRes = det.landmarks5
      ? ALIGN.alignFace(image, det.landmarks5, { outputSize: 112 })
      : { ok: false, aligned: null, quality: { acceptable: false, score: 0, reasons: ["no 5-point landmarks"] } };
    alignMs += performance.now() - aStart;

    const quality = QUAL.assessFaceQuality(det, image, alignedRes.quality, CFG.MODEL_CONFIG.quality);
    const passiveCues = LIVENESS.analyzePassiveSpoofCues(image, det.bbox);
    const roiFingerprint = PREP.computeRoiFingerprint(image, det.bbox);

    let embeddingResult = null;
    if (quality.acceptable && alignedRes.aligned && state.sessions.arcface && embeddedCount < runEmbedBudget) {
      const eStart = performance.now();
      const arcPre = PREP.preprocessForArcFace(alignedRes.aligned, {
        inputSize: 112,
        mean: CFG.MODEL_CONFIG.models.arcface.mean,
        std: CFG.MODEL_CONFIG.models.arcface.std,
      });
      const arcInputName = state.sessions.arcface.inputNames[0] || "input.1";
      const arcTensor = new ort.Tensor("float32", arcPre.tensor, arcPre.dims);
      const arcOut = await state.sessions.arcface.run({ [arcInputName]: arcTensor });
      const firstOut = arcOut[state.sessions.arcface.outputNames[0]] || Object.values(arcOut)[0];
      embeddingResult = ARCFACE.extractEmbeddingFromOutput(firstOut, CFG.MODEL_CONFIG.models.arcface.version);
      embedMs += performance.now() - eStart;
      embeddedCount++;
    }

    let cnnPad = null;
    if (state.sessions.antispoof && opts.runAntiSpoof !== false) {
      const sStart = performance.now();
      const asCfg = CFG.MODEL_CONFIG.models.antispoof;
      const asPre = PREP.preprocessForAntiSpoof(image, det.bbox, {
        inputSize: asCfg.inputSize,
        cropScale: asCfg.cropScale,
      });
      const asInputName = state.sessions.antispoof.inputNames[0] || "input";
      const asTensor = new ort.Tensor("float32", asPre.tensor, asPre.dims);
      const asOut = await state.sessions.antispoof.run({ [asInputName]: asTensor });
      const firstAs = asOut[state.sessions.antispoof.outputNames[0]] || Object.values(asOut)[0];
      cnnPad = LIVENESS.interpretAntiSpoofCNN(firstAs.data, asCfg);
      const achievedScale = asPre.cropBox
        ? Math.min(asPre.cropBox[2] / Math.max(1, det.bbox[2]), asPre.cropBox[3] / Math.max(1, det.bbox[3]))
        : asCfg.cropScale;
      if (cnnPad && cnnPad.state === LIVENESS.PAD.SPOOF_SUSPECTED && achievedScale < 1.6) {
        cnnPad = {
          state: LIVENESS.PAD.UNVERIFIED,
          liveScore: cnnPad.liveScore,
          spoofScore: cnnPad.spoofScore,
          reason: "insufficient_antispoof_context",
        };
      }
      antispoofMs += performance.now() - sStart;
    }

    results.push({
      bbox: det.bbox,
      score: det.score,
      landmarks5: det.landmarks5,
      alignmentQuality: alignedRes.quality,
      quality,
      embedding: embeddingResult,
      cnnPad,
      passiveCues,
      roiFingerprint: roiFingerprint ? Array.from(roiFingerprint) : null,
    });
  }

  return {
    faces: results,
    timings: {
      detectMs: Math.round(detectMs * 10) / 10,
      alignMs: Math.round(alignMs * 10) / 10,
      embedMs: Math.round(embedMs * 10) / 10,
      antispoofMs: Math.round(antispoofMs * 10) / 10,
    },
  };
}

self.onmessage = async (event) => {
  const msg = event.data || {};
  const id = msg.id;
  try {
    if (msg.type === "init") {
      const info = await handleInit();
      self.postMessage({ id, ok: true, result: info });
      return;
    }
    if (msg.type === "process-frame") {
      const pixels = new Uint8ClampedArray(msg.pixels);
      const image = { data: pixels, width: msg.width, height: msg.height };
      const res = await runOnnxDetectAndEmbed(image, msg.options);
      self.postMessage({ id, ok: true, result: res });
      return;
    }
    if (msg.type === "enroll-image") {
      const pixels = new Uint8ClampedArray(msg.pixels);
      const image = { data: pixels, width: msg.width, height: msg.height };
      const res = await runOnnxDetectAndEmbed(image, { embedBudget: 1, runAntiSpoof: false });
      self.postMessage({ id, ok: true, result: res });
      return;
    }
    self.postMessage({ id, ok: false, error: "Unknown worker command: " + String(msg.type) });
  } catch (error) {
    self.postMessage({ id, ok: false, error: String(error && error.message || error) });
  }
};
