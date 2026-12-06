/* DEFENX face-AI bridge (classic script): window.DEFENX_ARCFACE (legacy public name kept for compatibility).
 *  - Starts the face-AI worker (YuNet + SFace on local OpenCV.js/WASM).
 *  - analyzeFrame(): one downscaled frame -> worker -> FacePipeline (tracking, quality, matching, temporal evidence).
 *    Only ONE frame is in flight; frames that arrive while the worker is busy are dropped, never queued, so the
 *    pipeline always works on fresh frames and the dashboard never freezes.
 *  - If the models cannot load, face recognition reports unavailable/unverified. A failure is never "unknown".
 *  - Recovery: a transient failure (network drop while the models download, worker crash) is retried with back-off and
 *    when the browser comes back online; permanent ones (not deployed, licence, integrity, unsupported, insecure) are not.
 */
(function (root) {
  "use strict";
  const T = { workerUrl: "/arcface/face-ai-worker.js?v=20261206-sface-02", base: "/arcface/" };
  const S = {
    status: "idle", reason: "", provider: "", model: null, worker: null, pending: new Map(), seq: 0,
    enrollments: [], waiters: [], mods: null, pipeline: null, landmarker: null, busy: false, k: 1,
    started: false, attempt: 0, loadAttempts: 0, retryTimer: null, retryAt: 0, loadMs: null,
    stats: { frames: 0, dropped: 0, stale: 0, errors: 0, roiFrames: 0, detectMs: 0, embedMs: 0, spoofMs: 0, totalMs: 0 },
  };
  const grab = document.createElement("canvas"), grabCtx = grab.getContext("2d", { willReadFrequently: false });
  const emit = () => { try { root.dispatchEvent(new CustomEvent("defenx-arcface-state", { detail: { status: S.status, reason: S.reason } })); } catch (_) {} };
  const settle = (ok) => S.waiters.splice(0).forEach((r) => r(ok));
  // Reasons that retrying cannot fix. Everything else (fetch/network errors, worker crash) is transient.
  const PERMANENT = /^(unsupported_browser|insecure_context|worker_failed|manifest_missing|manifest_incomplete|license_not_acknowledged|model_integrity_failed|model_missing|opencv_load_failed|opencv_api_unavailable|model_session_failed|not_initialised)/;
  const retryable = (reason) => !PERMANENT.test(String(reason || ""));
  const RETRY_DEFAULT = [5000, 15000, 45000, 120000];

  function dropWorker() {
    const w = S.worker; S.worker = null;
    if (S.landmarker) { try { S.landmarker.close(); } catch (_) {} S.landmarker = null; }
    if (w) { try { w.terminate(); } catch (_) {} }
  }
  function fail(reason) {
    S.status = "error"; S.reason = reason;
    dropWorker();
    S.pending.forEach((p) => { clearTimeout(p.timer); p.resolve({ type: "error", message: reason }); });
    S.pending.clear();
    emit(); settle(false); scheduleRetry();
  }
  function scheduleRetry() {
    clearTimeout(S.retryTimer); S.retryTimer = null; S.retryAt = 0;
    const delays = (S.mods && S.mods.config.recovery && S.mods.config.recovery.retryDelaysMs) || RETRY_DEFAULT;
    if (!S.started || !retryable(S.reason) || S.attempt >= delays.length) return; // permanent, or retries used up
    const delay = delays[S.attempt++];
    S.retryAt = Date.now() + delay;
    S.retryTimer = setTimeout(() => { S.retryTimer = null; boot(); }, delay);
    emit();
  }

  async function loadModules() {
    const [config, matching, pipeline, liveness] = await Promise.all([
      import(T.base + "face-model-config.js?v=20261206-sface-01"),
      import(T.base + "face-matching.js?v=20261206-sface-01"),
      import(T.base + "face-pipeline.js?v=20261206-sface-01"),
      import(T.base + "face-liveness.js?v=20261206-sface-02"),
    ]);
    S.mods = { config: config.FACE_CONFIG, matching, pipeline, liveness };
  }
  function rebuildGallery() {
    if (!S.mods || !S.pipeline) return 0;
    const gallery = S.mods.matching.buildGallery(S.enrollments, S.model && S.model.version);
    const ids = new Set(gallery.map((g) => g.id));
    // Historic descriptors remain encrypted and attached to their IDs, but the retired, unlicensed face-api
    // model is never loaded to compare them with SFace. Profiles need fresh consented SFace templates to match.
    const orphans = S.enrollments.filter((e) => !ids.has(e.id)).length;
    S.pipeline.setGallery(gallery, [], orphans);
    S.galleryIds = ids;
    return gallery.length;
  }

  function boot() {
    S.status = "loading"; S.reason = ""; S.retryAt = 0; S.loadAttempts++; emit();
    const t0 = performance.now();
    (S.mods ? Promise.resolve() : loadModules()).then(() => {
      let w;
      try { w = new Worker(T.workerUrl, { type: "module" }); } catch (e) { return fail("worker_failed"); }
      S.worker = w;
      w.onmessage = (ev) => {
        if (S.worker !== w) return; // a replaced / terminated worker must never touch the current state
        const m = ev.data || {};
        if (m.type === "ready") {
          S.provider = m.provider; S.model = m.model;
          S.loadMs = Object.assign({ readyMs: performance.now() - t0 }, m.loadMs || {});
          S.pipeline = new S.mods.pipeline.FacePipeline({ config: S.mods.config, core: root.DEFENX_VISION_CORE });
          S.pipeline.setAntispoofActive(!!m.model.antispoof);
          rebuildGallery();
          // The SFace embedding alone does not prove that a face is live. Load the
          // pinned local landmark model before enabling recognition so the existing
          // blink / mouth / head-turn challenge can actually be evaluated.
          S.mods.liveness.createMediaPipeLandmarker(S.mods.config.liveness.mediapipe).then((landmarker) => {
            if (S.worker !== w) { if (landmarker) landmarker.close(); return; }
            if (!landmarker) { fail("liveness_model_unavailable"); return; }
            S.landmarker = landmarker;
            S.attempt = 0;
            S.status = "ready"; S.reason = ""; emit(); settle(true);
          }).catch(() => fail("liveness_model_unavailable"));
          return;
        }
        const p = S.pending.get(m.id);
        if (m.type === "error" && !p) { fail(m.message || "init_failed"); return; }
        if (!p) return;
        S.pending.delete(m.id); clearTimeout(p.timer); p.resolve(m);
      };
      w.onerror = () => { if (S.worker === w) fail("worker_crashed"); };
      w.postMessage({ type: "init" });
    }).catch(() => fail("modules_failed"));
  }

  function start() {
    if (S.status !== "idle") return whenReady();
    if (typeof Worker === "undefined" || typeof OffscreenCanvas === "undefined" || typeof createImageBitmap === "undefined") { fail("unsupported_browser"); return Promise.resolve(false); }
  // Camera access and SubtleCrypto (model integrity) need HTTPS (localhost counts as secure).
    if (root.isSecureContext === false) { fail("insecure_context"); return Promise.resolve(false); }
    S.started = true;
    boot();
    return whenReady();
  }
  // Network came back while a transient failure was waiting (or its retries were used up): try again right away.
  root.addEventListener("online", () => {
    if (!S.started || S.status !== "error" || !retryable(S.reason)) return;
    clearTimeout(S.retryTimer); S.retryTimer = null; S.attempt = 0; boot();
  });
  function whenReady(ms) {
    if (S.status === "ready") return Promise.resolve(true);
    if (S.status === "error") return Promise.resolve(false);
    return new Promise((res) => { S.waiters.push(res); if (ms) setTimeout(() => res(S.status === "ready"), ms); });
  }
  function call(type, bitmap, extra) {
    const timeoutMs = S.mods ? S.mods.config.frame.analyzeTimeoutMs : 8000;
    return new Promise((resolve) => {
      const id = ++S.seq, timer = setTimeout(() => { S.pending.delete(id); resolve({ type: "error", message: "timeout" }); }, timeoutMs);
      S.pending.set(id, { resolve, timer });
      S.worker.postMessage(Object.assign({ type, id, bitmap }, extra || {}), [bitmap]);
    });
  }

  // "Usable" means the worker + required landmark model are loaded. Do NOT gate
  // scheduling on FacePipeline.health: after a transient inference error the next
  // good frame must still run so noteSuccess() can recover the health monitor.
  const usable = () => S.status === "ready" && !!S.pipeline && !!S.landmarker;

  /* Live frame. Resolves {k} (analysis px -> source px = 1/k) after the pipeline absorbed it, or null (dropped / failed). */
  async function analyzeFrame(source, now) {
    if (S.status !== "ready" || !S.pipeline) return null;
    if (S.busy) { S.stats.dropped++; return null; } // latest-frame-wins: never queue behind a busy worker
    const sw = source.videoWidth || source.naturalWidth, sh = source.videoHeight || source.naturalHeight;
    if (!sw || !sh) return null;
    const maxSide = S.mods.config.frame.maxSide, k = Math.min(1, maxSide / Math.max(sw, sh));
    const w = Math.max(1, Math.round(sw * k)), h = Math.max(1, Math.round(sh * k));
    S.busy = true;
    const started = performance.now();
    try {
      if (grab.width !== w || grab.height !== h) { grab.width = w; grab.height = h; }
      grabCtx.drawImage(source, 0, 0, w, h);
      const bitmap = await createImageBitmap(grab);
      const res = await call("analyze", bitmap, { opts: S.pipeline.analysisOptions(now) });
      if (res.type !== "analysis") { S.stats.errors++; S.pipeline.noteFailure("model_failure", now); return null; }
      if (performance.now() - started > S.mods.config.frame.maxAnalysisAgeMs) { S.stats.stale++; return null; } // too old to be a "current" frame
      S.provider = res.provider || S.provider; S.stats.frames++; if (res.roi) S.stats.roiFrames++;
      Object.assign(S.stats, { detectMs: res.timing.detectMs, embedMs: res.timing.embedMs, spoofMs: res.timing.spoofMs, totalMs: res.timing.totalMs });
      S.pipeline.ingest(res, now);
      S.k = k;
      await updateLandmarksAndMask(source, now, k, w, h);
      return { k };
    } catch (_) {
      S.stats.errors++; S.pipeline.noteFailure("model_failure", now); return null;
    } finally { S.busy = false; }
  }

  // MediaPipe runs on the same live camera source. Track boxes are converted from
  // analysis-frame pixels back to camera pixels before IoU association. Returned
  // landmarks are converted to analysis-frame pixels for mask statistics.
  async function updateLandmarksAndMask(source, now, k, width, height) {
    if (!S.landmarker || !S.pipeline || !root.DEFENX_VISION_CORE) return;
    let framePixels = null;
    for (const track of S.pipeline.active) {
      if (!S.pipeline.needsLandmarks(track, now)) continue;
      const b = track.det && track.det.box;
      if (!b || !Array.isArray(b) || b.length !== 4) continue;
      const sourceBox = [b[0] / k, b[1] / k, b[2] / k, b[3] / k];
      const points = S.landmarker.landmarksFor(source, sourceBox, now);
      if (!points || points.length !== 68) continue;
      S.pipeline.feedLandmarks(track.id, points, now);
      // Mask classification uses the exact downscaled frame coordinate system
      // used by YuNet/SFace. It is smoothed by FacePipeline before being shown.
      if (!framePixels && root.DEFENX_VISION_CORE.maskAnalysis) {
        try {
          const pixels = grabCtx.getImageData(0, 0, width, height);
          framePixels = { data: pixels.data, width, height };
        } catch (_) { framePixels = null; }
      }
      if (framePixels) {
        const analysisPoints = points.map((p) => [p[0] * k, p[1] * k]);
        try {
          S.pipeline.setMask(track.id, root.DEFENX_VISION_CORE.maskAnalysis(framePixels, analysisPoints));
        } catch (_) {
          // A mask-quality calculation failure must not fabricate a mask verdict.
        }
      }
    }
  }

  // Enrollment: strict single-face SFace embedding -> {ok, quant:int[128]} | {ok:false, status, reasons}
  async function embedCanvas(canvas) {
    if (S.status !== "ready") return { ok: false, status: "MODEL_UNAVAILABLE", reasons: [] };
    const r = await call("embedImage", await createImageBitmap(canvas));
    return r.status === "OK" && r.embedding ? { ok: true, quant: S.mods.matching.quantize(r.embedding), box: r.box } : { ok: false, status: r.status || r.message || "FAILED", reasons: r.reasons || [] };
  }

  function setGallery(enrollments) { S.enrollments = enrollments || []; return rebuildGallery(); }

  root.DEFENX_ARCFACE = {
    start, whenReady, analyzeFrame, embedCanvas, setGallery, usable,
    ready: () => S.status === "ready",
    state: () => ({
      status: S.status, reason: S.reason, provider: S.provider, health: S.pipeline ? S.pipeline.health.kind : "ok", antispoof: !!(S.model && S.model.antispoof),
      retrying: !!S.retryTimer, retryInMs: S.retryTimer ? Math.max(0, S.retryAt - Date.now()) : 0, attempts: S.loadAttempts,
    }),
    pipeline: () => S.pipeline, config: () => S.mods && S.mods.config,
    // detect/embed/spoof/total ms per frame, dropped + stale frame counts, model load time per phase, JS heap (Chromium only)
    stats: () => Object.assign({}, S.stats, {
      loadMs: S.loadMs, loadAttempts: S.loadAttempts,
      jsHeapMb: root.performance && root.performance.memory ? Math.round(root.performance.memory.usedJSHeapSize / 1048576) : null,
    }),
    galleryCount: () => (S.galleryIds ? S.galleryIds.size : 0), hasProfile: (id) => !!(S.galleryIds && S.galleryIds.has(id)),
    modelTag: () => S.model && { name: "sface", version: S.model.version, dim: S.model.dim },
    scale: () => S.k,
  };
})(typeof self !== "undefined" ? self : globalThis);
