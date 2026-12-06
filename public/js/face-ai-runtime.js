/* DEFENX Browser Face AI Runtime & Unified Processing Pipeline.
 * Coordinates ONNX Runtime Web (WebGPU -> WASM via Web Worker) when hosted ONNX models
 * are present, AND runs the upgraded ByteTrack + Kalman + Alignment + Quality + Temporal +
 * Presentation Attack Detection + Cases A–E Decision Engine across both ONNX and browser
 * fallback paths without blocking the UI or creating duplicate camera/alert pipelines.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DEFENX_FACE_RUNTIME = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  function getModules() {
    const g = typeof self !== "undefined" ? self : globalThis;
    return {
      cfg: g.DEFENX_FACE_CONFIG,
      prep: g.DEFENX_FACE_PREPROCESSING,
      align: g.DEFENX_FACE_ALIGNMENT,
      quality: g.DEFENX_FACE_QUALITY,
      arcface: g.DEFENX_ARCFACE_ENGINE,
      matching: g.DEFENX_FACE_MATCHING,
      tracking: g.DEFENX_FACE_TRACKING,
      temporal: g.DEFENX_FACE_TEMPORAL,
      liveness: g.DEFENX_FACE_LIVENESS,
      alerts: g.DEFENX_FACE_ALERT_ENGINE,
      core: g.DEFENX_VISION_CORE,
    };
  }

  class FaceAIRuntime {
    constructor() {
      const m = getModules();
      this.worker = null;
      this.seq = 0;
      this.pending = new Map();
      this.busy = false;
      this.onnxReady = false;
      this.initPromise = null;
      this.provider = "wasm-fallback";
      this.availableModels = { scrfd: false, arcface: false, antispoof: false };
      this.consecutiveFailures = 0;
      this.lastError = null;
      this.tracker = m.tracking ? new m.tracking.FaceByteTracker(m.cfg ? m.cfg.MODEL_CONFIG.tracking : {}) : null;
      this.metrics = {
        provider: "initializing",
        workerActive: false,
        onnxActive: false,
        modelLoadMs: 0,
        detectMs: 0,
        alignMs: 0,
        embedMs: 0,
        antispoofMs: 0,
        droppedFrames: 0,
        framesProcessed: 0,
      };
    }

    _stopWorker(reason) {
      if (this.worker) {
        try { this.worker.terminate(); } catch (_) {}
        this.worker = null;
      }
      this.metrics.workerActive = false;
      for (const [, task] of this.pending.entries()) {
        clearTimeout(task.timeout);
        task.reject(new Error(reason || "Face AI worker terminated"));
      }
      this.pending.clear();
      this.busy = false;
    }

    _callWorker(payload, transferables, timeoutMs) {
      if (!this.worker) return Promise.reject(new Error("Face AI worker unavailable"));
      const id = ++this.seq;
      const limit = timeoutMs || 8000;
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          this.pending.delete(id);
          this._stopWorker("Face AI worker timed out");
          reject(new Error("Face AI worker timed out"));
        }, limit);
        this.pending.set(id, { resolve, reject, timeout });
        try {
          this.worker.postMessage(Object.assign({ id }, payload), transferables || []);
        } catch (err) {
          clearTimeout(timeout);
          this.pending.delete(id);
          reject(err);
        }
      });
    }

    async initialize() {
      if (this.initPromise) return this.initPromise;
      const m = getModules();
      const workerUrl = (m.cfg && m.cfg.MODEL_CONFIG.runtime.workerScript) || "/js/face-ai-worker.js";
      this.initPromise = (async () => {
        if (typeof Worker !== "function") {
          this.provider = "main-thread-fallback";
          this.metrics.provider = this.provider;
          return { onnxReady: false, provider: this.provider, available: this.availableModels };
        }
        try {
          this.worker = new Worker(workerUrl);
          this.metrics.workerActive = true;
          this.worker.onmessage = (event) => {
            const msg = event.data || {};
            const task = this.pending.get(msg.id);
            if (!task) return;
            this.pending.delete(msg.id);
            clearTimeout(task.timeout);
            if (msg.ok) task.resolve(msg.result);
            else task.reject(new Error(msg.error || "Worker error"));
          };
          this.worker.onerror = () => this._stopWorker("Face AI worker runtime error");
          this.worker.onmessageerror = () => this._stopWorker("Face AI worker decode error");

          const info = await this._callWorker({ type: "init" }, [], 15000);
          this.onnxReady = Boolean(info && info.ok);
          this.availableModels = (info && info.available) || this.availableModels;
          this.provider = (info && info.provider) || "wasm";
          this.metrics.provider = this.provider;
          this.metrics.onnxActive = this.onnxReady;
          this.metrics.modelLoadMs = (info && info.modelLoadMs) || 0;
          return { onnxReady: this.onnxReady, provider: this.provider, available: this.availableModels, info };
        } catch (err) {
          this.lastError = String(err && err.message || err);
          this.onnxReady = false;
          this.metrics.onnxActive = false;
          return { onnxReady: false, provider: this.provider, available: this.availableModels, error: this.lastError };
        }
      })();
      return this.initPromise;
    }

    resetTracking() {
      if (this.tracker) this.tracker.reset();
      this.consecutiveFailures = 0;
    }

    /**
     * Process a frame via ONNX Web Worker (SCRFD -> Alignment -> ArcFace -> Anti-Spoof)
     * and feed into ByteTrack + TemporalVerifier + PAD Fusion + Decision Engine (Cases A-E).
     */
    async processOnnxFrame({ image, now, enrolled, isSpoofed }) {
      const m = getModules();
      if (!this.onnxReady || !this.worker) return null;
      if (this.busy) {
        this.metrics.droppedFrames++;
        return { dropped: true, faces: null };
      }
      this.busy = true;
      try {
        const copy = new Uint8ClampedArray(image.data);
        const small = typeof window !== "undefined" &&
          ((navigator.hardwareConcurrency || 4) <= 4 || window.matchMedia("(max-width: 700px)").matches);
        const scrfd = m.cfg.MODEL_CONFIG.models.scrfd;
        const workerOut = await this._callWorker({
          type: "process-frame",
          width: image.width,
          height: image.height,
          pixels: copy.buffer,
          options: {
            inputWidth: small ? scrfd.inputWidth : scrfd.desktopInputWidth,
            inputHeight: small ? scrfd.inputHeight : scrfd.desktopInputHeight,
            embedBudget: small ? 1 : 2,
          },
        }, [copy.buffer], m.cfg.MODEL_CONFIG.runtime.workerTimeoutMs);

        this.consecutiveFailures = 0;
        const timings = workerOut.timings || {};
        this.metrics.detectMs = timings.detectMs || 0;
        this.metrics.alignMs = timings.alignMs || 0;
        this.metrics.embedMs = timings.embedMs || 0;
        this.metrics.antispoofMs = timings.antispoofMs || 0;
        this.metrics.framesProcessed++;

        const faces = this.evaluateDetections({
          detections: workerOut.faces || [],
          now,
          enrolled,
          isSpoofed,
          mode: "arcface",
        });
        return { dropped: false, faces };
      } catch (err) {
        this.consecutiveFailures++;
        this.lastError = String(err && err.message || err);
        throw err;
      } finally {
        this.busy = false;
      }
    }

    /**
     * Run ByteTrack + TemporalVerifier + PAD Fusion + Decision Engine (Cases A-E)
     * on detections from EITHER ONNX (SCRFD + ArcFace) OR fallback face-api pipeline.
     * Enforces strict feature-space isolation (never compares 128-d with 512-d).
     */
    evaluateDetections({ detections, now, enrolled, isSpoofed, mode }) {
      const m = getModules();
      const STATUS = m.core ? m.core.STATUS : {
        RECOGNIZED: "FACE RECOGNIZED",
        UNKNOWN: "UNKNOWN PERSON",
        NOT_CLEAR: "FACE NOT CLEAR",
        UNVERIFIED: "UNVERIFIED",
        PHOTO: "PHOTO / SCREEN IMAGE",
      };

      const tNow = Number.isFinite(now) ? now : performance.now();
      const tracked = this.tracker
        ? this.tracker.update(detections, tNow)
        : { matchedDetections: detections };

      const results = [];
      for (const det of tracked.matchedDetections) {
        const tr = det.track || { id: 0, data: {}, spatialDiscontinuity: false };
        const d = tr.data;
        d.temporal = d.temporal || new m.temporal.TemporalVerifier(m.cfg.MODEL_CONFIG.temporal);
        d.landmarkCues = d.landmarkCues || new m.liveness.LandmarkLivenessCues();

        // Spatial discontinuity resets temporal votes to prevent identity-switch leaks
        if (tr.spatialDiscontinuity) {
          d.temporal.reset("spatial_discontinuity");
        }

        if (det.landmarks5) {
          d.landmarkCues.updateFrom5Pt(det.landmarks5, tNow);
        }

        const quality = det.quality || { acceptable: true, clear: true, score: det.score || 0.8, reasons: [] };
        const frameDelta = (det.roiFingerprint && d.lastFingerprint && m.prep)
          ? m.prep.fingerprintDelta(det.roiFingerprint, d.lastFingerprint)
          : Infinity;

        // Identity matching in strict feature space
        if (quality.acceptable && det.embedding && mode === "arcface") {
          const match = m.matching.matchArcFaceEmbedding(
            det.embedding.embedding,
            enrolled,
            m.cfg.MODEL_CONFIG.matching.arcface
          );
          d.lastMatch = match;
          const obsRes = d.temporal.addObservation({
            state: match.state,
            name: match.name,
            profileId: match.profileId,
            confidence: match.confidence,
            similarity: match.similarity,
            margin: match.margin,
            qualityScore: quality.score,
            frameDelta,
            now: tNow,
          });
          if (obsRes && obsRes.accepted && det.roiFingerprint) d.lastFingerprint = det.roiFingerprint;
        } else if (quality.acceptable && det.legacyMatch && mode === "legacy") {
          d.lastMatch = det.legacyMatch;
          const obsRes = d.temporal.addObservation({
            state: det.legacyMatch.state,
            name: det.legacyMatch.name,
            profileId: det.legacyMatch.id || null,
            confidence: det.legacyMatch.confidence,
            similarity: det.legacyMatch.confidence,
            margin: 0.1,
            qualityScore: quality.score,
            frameDelta,
            now: tNow,
          });
          if (obsRes && obsRes.accepted && det.roiFingerprint) d.lastFingerprint = det.roiFingerprint;
        }

        const temporalVerdict = d.temporal.evaluate(tNow);
        const screenSpoofReason = typeof isSpoofed === "function" ? isSpoofed(det.bbox) : null;
        let cnnPadForEval = det.cnnPad || null;
        if (cnnPadForEval && cnnPadForEval.state !== "SPOOF_SUSPECTED" && Number.isFinite(cnnPadForEval.liveScore)) {
          d.cnnLiveHist = (d.cnnLiveHist || []).concat(cnnPadForEval.liveScore).slice(-3);
          const avgLive = d.cnnLiveHist.reduce((a, b) => a + b, 0) / d.cnnLiveHist.length;
          if (avgLive >= 0.85 && cnnPadForEval.state === "UNVERIFIED") {
            cnnPadForEval = Object.assign({}, cnnPadForEval, { state: "LIVE_CANDIDATE", liveScore: avgLive, reason: null });
          }
        } else if (cnnPadForEval && cnnPadForEval.state === "SPOOF_SUSPECTED") {
          d.cnnLiveHist = [];
        }
        const pad = m.liveness.evaluatePresentationAttack({
          cnnResult: cnnPadForEval,
          screenSpoofReason,
          passiveCues: det.passiveCues || null,
          challengeVerified: det.challengeVerified === true,
          landmarkSummary: d.landmarkCues.summary(),
        });

        const decision = m.alerts.decideFaceOutcome({
          quality,
          temporal: temporalVerdict,
          pad,
          mask: det.mask || { state: "UNCLEAR", confidence: 0 },
        });

        const maskState = det.mask && det.mask.state === "MASK"
          ? STATUS.MASK
          : det.mask && det.mask.state === "NO_MASK"
            ? STATUS.NO_MASK
            : det.mask
              ? STATUS.NOT_CLEAR
              : pad.spoof
                ? "SPOOF SUSPECTED"
                : pad.live
                  ? "LIVE VERIFIED"
                  : "LIVENESS PENDING";
        const maskConf = det.mask ? (det.mask.confidence || 0) : (pad.confidence || 0);

        results.push({
          id: tr.id,
          bbox: det.bbox,
          score: det.score,
          live: pad.live,
          spoof: pad.spoof ? (pad.reasons[0] || "spoof suspected") : null,
          padState: pad.state,
          liveChallenge: det.liveChallenge || null,
          identity: decision.verdict,
          eventType: decision.eventType,
          caseCode: decision.caseCode,
          mask: decision.caseCode === "C" && decision.verdict === STATUS.NOT_CLEAR ? STATUS.NOT_CLEAR : maskState,
          name: decision.name,
          profileId: decision.profileId,
          alerts: decision.alertCategories,
          identityConfidence: decision.confidence || 0,
          maskConfidence: maskConf,
          reasons: decision.reasons,
          possible: decision.possible || (temporalVerdict && temporalVerdict.possible) || null,
          identityVotes: temporalVerdict ? temporalVerdict.observations : 0,
          challengeStep: det.challengeStep || 0,
          at: tNow,
          decision,
        });
      }
      return results;
    }

    async extractArcFaceEnrollmentEmbedding(image) {
      if (!this.onnxReady || !this.worker) return null;
      const copy = new Uint8ClampedArray(image.data);
      const out = await this._callWorker({
        type: "enroll-image",
        width: image.width,
        height: image.height,
        pixels: copy.buffer,
      }, [copy.buffer], 12000);
      return out && Array.isArray(out.faces) ? out.faces : [];
    }

    /**
     * Enrich a fallback (face-api 68-pt) detection with the new 5-point alignment check,
     * enhanced face quality gate, passive spoof cues, and ROI fingerprint.
     */
    analyzeFallbackFace(scaled, img, baseClarity) {
      const m = getModules();
      const lm5 = m.align ? m.align.extract5PointFrom68(scaled.points) : null;
      const alignRes = (m.align && lm5) ? m.align.alignFace(null, lm5) : null;
      const qual = m.quality
        ? m.quality.assessFaceQuality({ bbox: scaled.bbox, score: scaled.score, landmarks5: lm5 }, img, alignRes ? alignRes.quality : null)
        : null;
      const clarity = (qual && !qual.acceptable) ? { clear: false, reasons: qual.reasons } : baseClarity;
      const passiveCues = m.liveness ? m.liveness.analyzePassiveSpoofCues(img, scaled.bbox) : null;
      const roiFp = m.prep ? m.prep.computeRoiFingerprint(img, scaled.bbox) : null;
      return { clarity, passiveCues, roiFp };
    }

    /**
     * Extract validated ArcFace v2 enrollment embedding + bbox from a canvas when ONNX is active.
     */
    async enrollCanvasWithArcFace(canvas) {
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const found = await this.extractArcFaceEnrollmentEmbedding(pixels);
      if (!found || found.length !== 1) {
        throw new Error(found && found.length ? "Each photograph must contain exactly one face." : "No clear face found. Use a well-lit, front-facing photograph.");
      }
      const face = found[0];
      if (!face.quality || !face.quality.acceptable) {
        throw new Error("Photograph not suitable: " + ((face.quality && face.quality.reasons && face.quality.reasons.join(", ")) || "face not clear") + ".");
      }
      if (!face.embedding || !Array.isArray(face.embedding.embedding)) {
        throw new Error("Could not extract ArcFace identity embedding.");
      }
      const b = face.bbox;
      return {
        embedding: face.embedding.embedding,
        box: { x: b[0], y: b[1], width: b[2], height: b[3] },
      };
    }

    /**
     * Migrate legacy v1 enrolled profiles to v2 ArcFace embeddings using stored encrypted reference photos.
     * Preserves legacy descriptors on the server for rollback; never deletes profiles with missing photos.
     */
    async migratePendingEnrollments(enrolled, loadImage, fetchJson) {
      if (!this.onnxReady || !Array.isArray(enrolled)) return { migrated: 0, requiresReenrollment: [] };
      const m = getModules();
      const modelVersion = (m.cfg && m.cfg.MODEL_CONFIG.models.arcface.version) || "arcface-w600k-mbf-v2";
      let migrated = 0;
      const requiresReenrollment = [];
      for (const p of enrolled) {
        if (p.enrollmentVersion === 2 && p.model === "arcface") continue;
        try {
          const embeddings = [];
          const cnt = Math.min(3, Math.max(1, Number(p.photo_count) || 1));
          for (let idx = 0; idx < cnt; idx++) {
            const url = "/api/face-enrollments/" + encodeURIComponent(p.id) + (idx ? "/photo/" + idx : "/photo");
            const r = await fetch(url, { credentials: "same-origin", cache: "no-store" });
            if (!r.ok) continue;
            const img = await loadImage(await r.blob());
            const c = document.createElement("canvas");
            c.width = img.width;
            c.height = img.height;
            const ctx2 = c.getContext("2d", { willReadFrequently: true });
            ctx2.drawImage(img, 0, 0);
            const found = await this.extractArcFaceEnrollmentEmbedding(ctx2.getImageData(0, 0, c.width, c.height));
            if (found && found.length === 1 && found[0].embedding) {
              embeddings.push(found[0].embedding.embedding);
            }
          }
          if (embeddings.length) {
            const res = await fetchJson("/api/face-enrollments/" + encodeURIComponent(p.id) + "/migrate", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ model: "arcface", modelVersion, embeddings }),
            });
            if (res.response && res.response.ok) migrated++;
          } else {
            requiresReenrollment.push(p.id);
          }
        } catch (_) {
          requiresReenrollment.push(p.id);
        }
      }
      return { migrated, requiresReenrollment };
    }

    loadImage(file) {
      return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file), img = new Image();
        img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("That file is not a readable image")); };
        img.src = url;
      });
    }

    thumbnail(img, box) {
      const side = Math.max(box.width, box.height) * 1.5;
      const sx = Math.max(0, box.x + box.width / 2 - side / 2);
      const sy = Math.max(0, box.y + box.height / 2 - side / 2);
      const sw = Math.min(img.width - sx, side);
      const sh = Math.min(img.height - sy, side);
      for (const px of [160, 128, 96, 72]) {
        const c = document.createElement("canvas");
        c.width = c.height = px;
        c.getContext("2d").drawImage(img, sx, sy, sw, sh, 0, 0, px, px);
        for (const q of [0.7, 0.55, 0.4]) {
          const url = c.toDataURL("image/jpeg", q);
          if (url.length - 23 <= 4000) return url;
        }
      }
      return null;
    }

    async processLegacyFaces({ raw, source, now, tracker, enrolled, ctx, descriptorFor }) {
      const m = getModules();
      const core = m.core;
      const legacyEnrolled = enrolled.filter(e => e.model !== "arcface");
      const faces = raw.map(r => ({
        bbox: [r.detection.box.x, r.detection.box.y, r.detection.box.width, r.detection.box.height],
        score: r.detection.score,
        points: r.landmarks.positions.map(p => [p.x, p.y]),
      }));
      tracker.update(faces, now, () => "face");
      let descriptorBudget = 1;
      const results = [];
      for (const face of faces) {
        const tr = face.track, d = tr.data;
        d.live = d.live || new core.Liveness();
        d.live.update(face.points, now);
        d.idHistory = d.idHistory || [];
        if (!d.analysisAt || now - d.analysisAt > 600) {
          const frame = ctx.frame();
          if (frame) {
            const s = frame.scale;
            const scaled = { bbox: face.bbox.map(v => v * s), score: face.score, points: face.points.map(p => [p[0] * s, p[1] * s]) };
            const base = core.faceClarity(scaled, frame.img);
            const ext = this.analyzeFallbackFace(scaled, frame.img, base);
            d.clarity = ext.clarity;
            d.passiveCues = ext.passiveCues || null;
            const mk = d.clarity.clear ? core.maskAnalysis(frame.img, scaled.points) : { state: "UNCLEAR", confidence: 0 };
            d.maskHist = (d.maskHist || []).concat(mk.state).slice(-5);
            const agree = ["MASK", "NO_MASK"].find(k => d.maskHist.filter(x => x === k).length >= 3);
            d.mask = agree ? Object.assign({}, mk, { state: agree }) : { state: "UNCLEAR", confidence: mk.confidence };
            d.analysisAt = now;
          }
        }
        const clarity = d.clarity || core.faceClarity(face);
        const mask = d.mask || { state: "UNCLEAR", confidence: 0 };
        const needs = clarity.clear && descriptorBudget > 0 && (!d.descAt || now - d.descAt > (d.idHistory.length < 3 ? 900 : 6000));
        if (needs) {
          descriptorBudget--;
          try {
            const descriptor = await descriptorFor(source, face.bbox);
            d.descAt = now;
            if (descriptor) {
              d.idHistory.push(core.matchIdentity(descriptor, legacyEnrolled));
              if (d.idHistory.length > 8) d.idHistory.shift();
            }
          } catch (_) {
            d.descAt = now;
          }
        }
        const identity = core.smoothIdentity(d.idHistory);
        const spoof = (ctx.isSpoofed && ctx.isSpoofed(face.bbox)) || (d.passiveCues && d.passiveCues.suspicious ? d.passiveCues.cues[0] : null);
        const live = d.live.verified(now) && !spoof;
        const resolved = core.resolveFace({ clarity, mask, identity, live });
        results.push({
          id: tr.id, bbox: face.bbox, score: face.score, live, spoof,
          padState: spoof ? "SPOOF_SUSPECTED" : live ? "LIVE_CANDIDATE" : "UNVERIFIED",
          liveChallenge: d.live.prompt(),
          identity: spoof ? "SPOOF SUSPECTED" : resolved.identity,
          mask: resolved.mask, name: spoof ? null : resolved.name,
          alerts: spoof ? ["spoof_suspected"] : resolved.alerts,
          identityConfidence: identity.confidence || 0, maskConfidence: mask.confidence || 0,
          reasons: spoof ? [spoof] : resolved.reasons,
          possible: spoof ? null : (identity.possible || (identity.state === "RECOGNIZED" && !live ? identity.name : null)),
          identityVotes: d.idHistory.length, challengeStep: d.live.challengeIndex, at: now,
        });
      }
      return results;
    }

    getMetrics() {
      return Object.assign({}, this.metrics);
    }
  }

  return {
    FaceAIRuntime,
    createRuntime: () => new FaceAIRuntime(),
  };
});
