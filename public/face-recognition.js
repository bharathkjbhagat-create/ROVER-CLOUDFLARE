/* Face ID scans only live camera frames; enrollment photos are separate.
 * Consenting users' descriptors and photos are encrypted in admin-only storage.
 * Frames stay in this browser. */
(() => {
  "use strict";
  const core = window.DEFENX_VISION_CORE;
  const bar = document.getElementById("faceScanBar");
  const status = document.getElementById("faceScanState");
  const count = document.getElementById("faceScanCount");
  const toggle = document.getElementById("faceScanToggle");
  const list = document.getElementById("faceStatusList");
  if (!core || !bar || !status || !count || !toggle) return;

  const demoMode = location.pathname === "/demo" || new URLSearchParams(location.search).get("demo") === "1";
  const libraryUrl = "https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.15/dist/face-api.js";
  const modelUrl = "https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.15/model/";
  const PREF = "defenx_face_id_v1";
  const STATUS = core.STATUS;
  const small = (navigator.hardwareConcurrency || 4) <= 4 || window.matchMedia("(max-width: 700px)").matches;
  const detectorSize = small ? 288 : 320;
  const runtime = window.DEFENX_FACE_RUNTIME ? window.DEFENX_FACE_RUNTIME.createRuntime() : null;

  let faceapi = null, modelPromise = null, modelReady = false, onnxReady = false;
  let wanted = true;
  try { wanted = localStorage.getItem(PREF) !== "off"; } catch (_) {}
  let enrolled = [], storageMode = "none";
  let tracker = new core.Tracker(), lastFaces = [], working = false;
  const cropCanvas = document.createElement("canvas");
  const cropCtx = cropCanvas.getContext("2d", { willReadFrequently: true });
  const stats = { detectMs: 0, descriptorMs: 0, provider: "init", onnxActive: false };

  const $ = id => document.getElementById(id);
  const esc = v => String(v == null ? "" : v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  /* ---------------- models ---------------- */
  function loadScript() {
    if (window.faceapi) return Promise.resolve(window.faceapi);
    return new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = libraryUrl; script.async = true; script.crossOrigin = "anonymous";
      script.onload = () => window.faceapi ? resolve(window.faceapi) : reject(new Error("Face library unavailable"));
      script.onerror = () => reject(new Error("Could not load face library"));
      document.head.appendChild(script);
    });
  }
  function ensureModels() {
    if (modelReady) return Promise.resolve(onnxReady ? runtime : faceapi);
    if (!modelPromise) {
      modelPromise = (async () => {
        if (runtime) {
          const info = await runtime.initialize();
          stats.provider = info.provider || "wasm"; stats.onnxActive = Boolean(info.onnxReady);
          if (info.onnxReady) {
            onnxReady = true; modelReady = true;
            runtime.migratePendingEnrollments(enrolled, loadImage, fetchJson).then(r => { if (r.migrated) loadEnrollments(); }).catch(() => {});
            return runtime;
          }
        }
        faceapi = await loadScript();
        await Promise.all([
          faceapi.nets.tinyFaceDetector.loadFromUri(modelUrl),
          faceapi.nets.faceLandmark68TinyNet.loadFromUri(modelUrl),
          faceapi.nets.faceRecognitionNet.loadFromUri(modelUrl)
        ]);
        modelReady = true; stats.provider = "fallback";
        return faceapi;
      })().catch(error => { modelPromise = null; throw error; });
    }
    return modelPromise;
  }

  /* ---------------- encrypted server-only enrollment storage ---------------- */
  async function fetchJson(url, options) {
    const response = await fetch(url, Object.assign({ credentials: "same-origin", cache: "no-store" }, options || {}));
    let data = null;
    try { data = await response.json(); } catch (_) {}
    return { response, data: data || {} };
  }
  async function loadEnrollments() {
    if (demoMode) { enrolled = []; storageMode = "none"; return; }
    try {
      const { response, data } = await fetchJson("/api/face-enrollments");
      if (response.ok && data.ok && (data.storage === "durable-object-encrypted" || data.storage === "server-encrypted")) {
        enrolled = data.enrollments || []; storageMode = "server"; return;
      }
      enrolled = []; storageMode = "none";
    } catch (_) { enrolled = []; storageMode = "none"; }
  }

  /* ---------------- live pipeline (called by ai-vision.js) ---------------- */
  function active() { return !demoMode && storageMode === "server" && wanted && modelReady; }
  function reset() { tracker = new core.Tracker(); if (runtime) runtime.resetTracking(); lastFaces = []; setCount(0); renderList([]); }
  function cropFace(source, box, pad) {
    const sw = source.videoWidth || source.naturalWidth, sh = source.videoHeight || source.naturalHeight;
    const x = Math.max(0, box[0] - box[2] * pad), y = Math.max(0, box[1] - box[3] * pad);
    const w = Math.min(sw - x, box[2] * (1 + 2 * pad)), h = Math.min(sh - y, box[3] * (1 + 2 * pad));
    const scale = Math.min(1, 224 / Math.max(w, h));
    cropCanvas.width = Math.max(32, Math.round(w * scale)); cropCanvas.height = Math.max(32, Math.round(h * scale));
    cropCtx.drawImage(source, x, y, w, h, 0, 0, cropCanvas.width, cropCanvas.height);
    return cropCanvas;
  }
  async function descriptorFor(source, box) {
    const started = performance.now();
    const canvas = cropFace(source, box, 0.35);
    const result = await faceapi.detectSingleFace(canvas, new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.4 }))
      .withFaceLandmarks(true).withFaceDescriptor();
    stats.descriptorMs = performance.now() - started;
    return result ? Array.from(result.descriptor) : null;
  }

  /* ctx: { source, now, frame(): {img, scale}, isSpoofed(box): string|null } -> array of face results */
  async function process(ctx) {
    if (!active() || working) return lastFaces;
    working = true;
    try {
      const { source, now } = ctx;
      let results = null;
      if (onnxReady && runtime) {
        const frame = ctx.frame();
        if (!frame || !frame.img) return lastFaces;
        const out = await runtime.processOnnxFrame({ image: frame.img, now, enrolled, isSpoofed: ctx.isSpoofed });
        if (document.getElementById("roverRealCamera") !== source || !active() || !out || out.dropped || !out.faces) return lastFaces;
        const inv = frame.scale > 0 ? 1 / frame.scale : 1;
        results = out.faces.map(f => Object.assign({}, f, { bbox: f.bbox.map(v => v * inv) }));
        const m = runtime.getMetrics(); stats.detectMs = m.detectMs; stats.descriptorMs = m.embedMs;
      } else {
        const started = performance.now();
        const raw = await faceapi.detectAllFaces(source, new faceapi.TinyFaceDetectorOptions({ inputSize: detectorSize, scoreThreshold: 0.5 })).withFaceLandmarks(true);
        stats.detectMs = performance.now() - started;
        if (document.getElementById("roverRealCamera") !== source || !active()) return lastFaces;
        results = await runtime.processLegacyFaces({ raw, source, now, tracker, enrolled, ctx, descriptorFor });
      }
      lastFaces = results; setCount(results.length); renderList(results);
      return results;
    } finally { working = false; }
  }
  function liveFaceInside(box, now) {
    return lastFaces.some(f => f.live && now - f.at < 2500 &&
      f.bbox[0] + f.bbox[2] / 2 >= box[0] && f.bbox[0] + f.bbox[2] / 2 <= box[0] + box[2] &&
      f.bbox[1] + f.bbox[3] / 2 >= box[1] && f.bbox[1] + f.bbox[3] / 2 <= box[1] + box[3]);
  }

  /* ---------------- status UI ---------------- */
  let state = "waiting";
  function setCount(n) { count.textContent = String(n); }
  function sourceOk() { const n = $("roverRealCamera"); return !!(n && n.dataset.defenxLiveStream === "1" && (n.tagName === "VIDEO" || n.tagName === "IMG")); }
  function setState(next, message) {
    state = next; bar.dataset.state = next; status.textContent = message;
    toggle.textContent = wanted ? "STOP FACE ID" : "START FACE ID";
    toggle.disabled = demoMode || storageMode !== "server" || next === "loading" || !sourceOk();
  }
  const faceStatusRows = new Map();
  function renderList(results) {
    if (!list) return;
    const seen = new Set();
    for (const f of results) {
      const key = String(f.id);
      seen.add(key);
      let row = faceStatusRows.get(key);
      if (!row) {
        row = document.createElement("div"); row.className = "faceStatusRow"; row.dataset.id = key;
        row.append(document.createElement("b"), document.createElement("span"));
        faceStatusRows.set(key, row);
      }
      const idLine = f.identity === STATUS.RECOGNIZED ? STATUS.RECOGNIZED + " • " + f.name : f.identity;
      const conf = f.identity === STATUS.RECOGNIZED || f.identity === STATUS.UNKNOWN ? " • " + Math.round(f.identityConfidence * 100) + "%" : "";
      const promptLabel = { blink: "BLINK", mouth: "OPEN AND CLOSE MOUTH", turn_left: "TURN HEAD LEFT", turn_right: "TURN HEAD RIGHT" };
      const prompt = f.liveChallenge ? " • ACTION " + ((f.challengeStep || 0) + 1) + "/3: " + (promptLabel[f.liveChallenge] || "FOLLOW PROMPT") : "";
      const extra = (f.spoof ? " • SPOOF SUSPECTED" : (f.reasons && f.reasons.length ? " • " + f.reasons.join(", ") : (f.identity === STATUS.UNVERIFIED && !f.live ? (f.possible ? " • MATCH: " + f.possible + " • confirm live action" : (f.identityVotes < 3 ? " • MATCHING FACE (" + (f.identityVotes || 0) + "/3)" : " • NO ENROLLED FACE MATCH")) : ""))) + prompt;
      const maskText = f.mask + (f.mask === STATUS.NOT_CLEAR ? "" : " • " + Math.round(f.maskConfidence * 100) + "%");
      row.children[0].textContent = idLine + conf;
      row.children[1].textContent = maskText + extra;
      list.appendChild(row);
    }
    for (const [key, row] of faceStatusRows) {
      if (seen.has(key)) continue;
      row.remove(); faceStatusRows.delete(key);
    }
  }
  function refreshBar() {
    if (demoMode) { setState("demo", "FACE ID DISABLED IN DEMO MODE"); return; }
    if (storageMode !== "server") { setState("error", "ENCRYPTED ENROLLMENT STORAGE UNAVAILABLE • FACE ID DISABLED"); return; }
    if (!sourceOk()) { setState("waiting", "WAITING FOR LIVE CAMERA"); return; }
    if (!wanted) { setState("paused", "FACE ID STOPPED BY OPERATOR"); return; }
    if (!modelReady) return;
    setState("active", "FACE ID LIVE • " + enrolled.length + " ENROLLED (" + (onnxReady ? "ONNX " + stats.provider.toUpperCase() : "encrypted server storage") + ")");
  }
  async function bootModels() {
    if (demoMode || storageMode !== "server" || !wanted || modelReady || state === "loading") return;
    setState("loading", "PRELOADING FACE MODELS • FIRST USE");
    try { await ensureModels(); refreshBar(); }
    catch (_) { setState("error", "AI UNAVAILABLE • FACE MODELS COULD NOT LOAD"); }
  }
  toggle.addEventListener("click", () => {
    wanted = !wanted;
    try { localStorage.setItem(PREF, wanted ? "on" : "off"); } catch (_) {}
    if (!wanted) { reset(); refreshBar(); } else { bootModels(); refreshBar(); }
  });
  window.DEFENX_FACE = {
    active, process, reset, liveFaceInside, ensureModels, boot: bootModels,
    refresh: refreshBar, stats, runtime, enrolledCount: () => enrolled.length,
    reloadEnrollments: async () => { await loadEnrollments(); refreshBar(); },
    get faces() { return lastFaces; }
  };

  /* ---------------- enrollment (admin) ---------------- */
  function enrollMsg(text, bad) { const m = $("faceEnrollMsg"); if (m) { m.textContent = text; m.style.color = bad ? "#ff8b96" : ""; } }
  let thumbUrls = [];
  async function renderEnrollList() {
    const box = $("faceEnrollList"), note = $("faceStorageNote");
    if (!box) return;
    thumbUrls.forEach(u => URL.revokeObjectURL(u)); thumbUrls = [];
    if (note) note.textContent = storageMode === "server"
      ? "Stored encrypted in administrator-only storage. Photographs and face data are never shown to other users."
      : "Encrypted server storage unavailable. Face enrollment is disabled until AES-GCM storage is configured.";
    if (!enrolled.length) { box.innerHTML = '<div class="empty">No registered users enrolled.</div>'; return; }
    box.innerHTML = enrolled.map(e => '<div class="faceEnrollRow" data-id="' + esc(e.id) + '"><span class="faceThumbs" aria-label="Reference photographs"></span><b>' + esc(e.name) + '</b><button type="button" class="mini" data-del="' + esc(e.id) + '">REMOVE</button></div>').join("");
    for (const e of enrolled) {
      const thumbs = box.querySelector('[data-id="' + CSS.escape(e.id) + '"] .faceThumbs');
      try {
        const cnt = Math.min(3, Math.max(1, Number(e.photo_count) || 1));
        for (let index = 0; index < cnt; index++) {
          const r = await fetch("/api/face-enrollments/" + encodeURIComponent(e.id) + (index ? "/photo/" + index : "/photo"), { credentials: "same-origin", cache: "no-store" });
          if (r.ok) { const u = URL.createObjectURL(await r.blob()), img = document.createElement("img"); img.alt = "Encrypted reference " + (index + 1); img.width = 44; img.height = 44; img.src = u; thumbUrls.push(u); thumbs.appendChild(img); }
        }
      } catch (_) {}
    }
  }
  const loadImage = f => runtime.loadImage(f);
  const thumbnail = (img, box) => runtime.thumbnail(img, box);
  async function enrollFromPhoto(liveCanvas) {
    const name = ($("faceEnrollName").value || "").trim();
    const files = liveCanvas ? [] : Array.from($("faceEnrollFile").files || []);
    if (!name) return enrollMsg("Enter the person's name.", true);
    if (!liveCanvas && !files.length) return enrollMsg("Choose 1-3 clear, front-facing photographs.", true);
    if (files.length > 3) return enrollMsg("Choose no more than 3 reference photographs.", true);
    if (!$("faceEnrollConsent").checked) return enrollMsg("Documented consent from this person is required.", true);
    if (storageMode !== "server") return enrollMsg("Encrypted server storage is unavailable. No biometric data was saved.", true);
    const button = $(liveCanvas ? "faceEnrollLiveBtn" : "faceEnrollBtn"); button.disabled = true;
    try {
      enrollMsg("Loading face models…");
      await ensureModels();
      const descriptors = [], embeddings = [], photos = [], sources = liveCanvas ? [liveCanvas] : files;
      for (let index = 0; index < sources.length; index++) {
        let canvas = sources[index];
        if (!liveCanvas) {
          const source = await loadImage(canvas);
          const k = Math.min(1, 800 / Math.max(source.width, source.height));
          canvas = document.createElement("canvas"); canvas.width = Math.round(source.width * k); canvas.height = Math.round(source.height * k);
          canvas.getContext("2d").drawImage(source, 0, 0, canvas.width, canvas.height);
        }
        enrollMsg("Analysing reference " + (index + 1) + " of " + sources.length + "…");
        if (onnxReady && runtime) {
          const out = await runtime.enrollCanvasWithArcFace(canvas);
          const photo = thumbnail(canvas, out.box);
          if (!photo) throw new Error("Could not prepare reference photograph " + (index + 1) + ".");
          embeddings.push(out.embedding); photos.push(photo);
        } else {
          const found = await faceapi.detectAllFaces(canvas, new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.6 })).withFaceLandmarks(true).withFaceDescriptors();
          if (found.length !== 1) throw new Error(found.length ? "Each photograph must contain exactly one face." : "No clear face found. Use a well-lit, front-facing photograph.");
          const face = found[0], points = face.landmarks.positions.map(p => [p.x, p.y]);
          const pixels = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
          const clarity = core.faceClarity({ bbox: [face.detection.box.x, face.detection.box.y, face.detection.box.width, face.detection.box.height], score: face.detection.score, points }, { data: pixels.data, width: pixels.width, height: pixels.height });
          if (!clarity.clear) throw new Error("Photograph " + (index + 1) + " not suitable: " + clarity.reasons.join(", ") + ".");
          const photo = thumbnail(canvas, face.detection.box);
          if (!photo) throw new Error("Could not prepare reference photograph " + (index + 1) + ".");
          descriptors.push(Array.from(face.descriptor)); photos.push(photo);
        }
      }
      const payload = onnxReady
        ? { name, consent: true, model: "arcface", modelVersion: "arcface-w600k-mbf-v2", enrollmentVersion: 2, embeddings, photos }
        : { name, consent: true, descriptors, photos };
      const { response, data } = await fetchJson("/api/face-enrollments", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload)
      });
      if (!response.ok || !data.ok) throw new Error(data.error || "Could not save the enrolment.");
      $("faceEnrollName").value = ""; $("faceEnrollFile").value = ""; $("faceEnrollConsent").checked = false;
      await loadEnrollments(); refreshBar(); await renderEnrollList();
      enrollMsg("Enrolled " + name + " with " + photos.length + " encrypted reference photograph(s).");
    } catch (error) { enrollMsg(error.message || "Enrolment failed.", true); }
    finally { button.disabled = false; }
  }
  async function removeEnrollment(id) {
    const entry = enrolled.find(e => e.id === id);
    if (storageMode !== "server" || !entry || !confirm("Remove " + entry.name + " and delete their stored photograph and face data?")) return;
    try {
      if (storageMode === "server") {
        const { response, data } = await fetchJson("/api/face-enrollments/" + encodeURIComponent(id), { method: "DELETE" });
        if (!response.ok || !data.ok) throw new Error(data.error || "Could not remove.");
      }
      await loadEnrollments(); refreshBar(); await renderEnrollList(); enrollMsg("Removed " + entry.name + ".");
    } catch (error) { enrollMsg(error.message || "Could not remove.", true); }
  }
  function bindEnrollmentUi() {
    const tabBtn = $("faceTabBtn"), tab = $("faceTab");
    if (!tabBtn || !tab) return;
    const others = ["usersTab", "auditTab"];
    tabBtn.addEventListener("click", async () => {
      others.forEach(id => $(id) && $(id).classList.add("hidden"));
      tab.classList.remove("hidden");
      await loadEnrollments(); await renderEnrollList();
    });
    // other code paths (e.g. the alerts bell) also show the users/audit panels: keep exactly one visible
    others.forEach(id => { const el = $(id); if (el && window.MutationObserver) new MutationObserver(() => { if (!el.classList.contains("hidden")) tab.classList.add("hidden"); }).observe(el, { attributes: true, attributeFilter: ["class"] }); });
    $("faceEnrollBtn").addEventListener("click", () => enrollFromPhoto());
    const liveBtn = $("faceEnrollLiveBtn");
    if (liveBtn) liveBtn.addEventListener("click", () => {
      // Single frame from the LIVE camera element, processed in the browser; the frame itself is never uploaded
      // (only the 128-value descriptor and a small reference thumbnail, encrypted server-side).
      const video = $("roverRealCamera");
      if (!video || video.dataset.defenxLiveStream !== "1" || video.tagName !== "VIDEO" || video.readyState < 2 || !video.videoWidth)
        return enrollMsg("Start the phone camera (or a live video feed) and wait for video before enrolling from the camera.", true);
      const c = document.createElement("canvas"), k = Math.min(1, 800 / Math.max(video.videoWidth, video.videoHeight));
      c.width = Math.round(video.videoWidth * k); c.height = Math.round(video.videoHeight * k);
      c.getContext("2d").drawImage(video, 0, 0, c.width, c.height);
      enrollFromPhoto(c);
    });
    $("faceEnrollList").addEventListener("click", e => { const b = e.target.closest("[data-del]"); if (b) removeEnrollment(b.dataset.del); });
    const closeBtn = document.querySelector('[data-close="adminModal"]');
    if (closeBtn) closeBtn.addEventListener("click", () => { thumbUrls.forEach(u => URL.revokeObjectURL(u)); thumbUrls = []; });
  }

  /* ---------------- boot ---------------- */
  let lastNode = null;
  function onCameraChange() {
    const node = $("roverRealCamera");
    if (node !== lastNode) { lastNode = node; reset(); } // only a new camera element resets tracking
    refreshBar(); bootModels();
  }
  const viewport = $("cameraViewport");
  if (viewport && window.MutationObserver) new MutationObserver(onCameraChange).observe(viewport, { childList: true, subtree: true });
  window.addEventListener("defenx-camera-stream", e => {
    if (e.detail && e.detail.active) {
      const camera = $("roverRealCamera");
      if (camera) ["loadeddata", "playing"].forEach(type => camera.addEventListener(type, onCameraChange, { once: true }));
      onCameraChange();
    } else { reset(); refreshBar(); }
  });
  window.addEventListener("defenx-camera-live", onCameraChange);
  window.addEventListener("defenx-face-profiles-changed", async () => {
    const tab = document.getElementById("faceTab");
    if (!document.hidden && tab && !tab.classList.contains("hidden")) {
      await loadEnrollments(); await renderEnrollList(); refreshBar();
    }
  });
  bindEnrollmentUi();
  refreshBar();
  if (!demoMode) loadEnrollments().then(() => { refreshBar(); bootModels(); });
  window.addEventListener("pagehide", () => { thumbUrls.forEach(u => URL.revokeObjectURL(u)); reset(); });
})();