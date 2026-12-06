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
  const PREF = "defenx_face_id_v1";
  const STATUS = core.STATUS;
  let modelPromise = null, modelReady = false;
  let wanted = true; // operator preference: scanning is on unless it was switched off
  try { wanted = localStorage.getItem(PREF) !== "off"; } catch (_) {}
  let enrolled = [], storageMode = "none", enrollmentLoadPromise = null, cameraStorageRetryStarted = false;
  let tracker = new core.Tracker(), lastFaces = [], working = false, lastProbe = 0;
  const cropCanvas = document.createElement("canvas");
  const cropCtx = cropCanvas.getContext("2d", { willReadFrequently: true });
  const stats = { detectMs: 0, descriptorMs: 0 };

  const $ = id => document.getElementById(id);
  const esc = v => String(v == null ? "" : v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  /* ---------------- models ---------------- */
  function ensureModels() {
    if (modelReady) return Promise.resolve(true);
    if (!modelPromise) {
      modelPromise = (async () => {
        const a = arc();
        if (!a) throw new Error("The licensed local SFace engine is unavailable");
        a.start();
        await a.whenReady(30000);
        if (!a.ready()) throw new Error("The licensed local SFace model did not become ready");
        await maybeLoadMediaPipe(a);
        if (!mediaPipe) throw new Error("The licensed local face landmark model did not become ready");
        modelReady = true;
        return true;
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
    if (demoMode) { enrolled = []; storageMode = "none"; return false; }
    if (enrollmentLoadPromise) return enrollmentLoadPromise;

    // A cold Durable Object wake-up can briefly return 5xx/network errors.
    // Retry transient failures instead of permanently caching "storage unavailable"
    // for the lifetime of this dashboard tab. Never use browser/plaintext storage.
    enrollmentLoadPromise = (async () => {
      const retryDelays = [250, 750, 1500];
      for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
        try {
          const { response, data } = await fetchJson("/api/face-enrollments");
          if (response.ok && data.ok && data.storage === "durable-object-encrypted"
              && Array.isArray(data.enrollments)) {
            enrolled = data.enrollments;
            storageMode = "server";
            if (window.DEFENX_ARCFACE) window.DEFENX_ARCFACE.setGallery(enrolled);
            return true;
          }

          const transient = response.status === 0 || response.status === 408
            || response.status === 429 || response.status >= 500;
          if (!transient || attempt === retryDelays.length) {
            enrolled = [];
            storageMode = "none";
            return false;
          }
        } catch (_) {
          if (attempt === retryDelays.length) {
            enrolled = [];
            storageMode = "none";
            return false;
          }
        }
        await new Promise(resolve => setTimeout(resolve, retryDelays[attempt]));
      }
      enrolled = [];
      storageMode = "none";
      return false;
    })().finally(() => { enrollmentLoadPromise = null; });

    return enrollmentLoadPromise;
  }

  /* ---------------- live pipeline (called by ai-vision.js) ---------------- */
  function active() { return !demoMode && storageMode === "server" && wanted && modelReady; }
  function reset() {
    tracker = new core.Tracker(); lastFaces = []; setCount(0); renderList([]);
    const a = arc(); if (a && a.pipeline()) a.pipeline().reset();
  }
  function cropGeo(source, box, pad) {
    const sw = source.videoWidth || source.naturalWidth, sh = source.videoHeight || source.naturalHeight;
    const x = Math.max(0, box[0] - box[2] * pad), y = Math.max(0, box[1] - box[3] * pad);
    const w = Math.min(sw - x, box[2] * (1 + 2 * pad)), h = Math.min(sh - y, box[3] * (1 + 2 * pad));
    return { x, y, w, h, scale: Math.min(1, 224 / Math.max(w, h)) };
  }
  function cropFace(source, box, pad) {
    const g = cropGeo(source, box, pad);
    cropCanvas.width = Math.max(32, Math.round(g.w * g.scale)); cropCanvas.height = Math.max(32, Math.round(g.h * g.scale));
    cropCtx.drawImage(source, g.x, g.y, g.w, g.h, 0, 0, cropCanvas.width, cropCanvas.height);
    return cropCanvas;
  }

  // 68-point landmarks (liveness cues + mask analysis) for one face, in SOURCE pixels.
  async function landmarksFor(source, boxXYWH, now) {
    if (mediaPipe) {
      const pts = mediaPipe.landmarksFor(source, [boxXYWH[0], boxXYWH[1], boxXYWH[0] + boxXYWH[2], boxXYWH[1] + boxXYWH[3]], now);
      if (pts) return pts;
    }
    return null;
  }
  let mediaPipe = null, mediaPipeTried = false;
  async function maybeLoadMediaPipe(a) {
    const cfg = a && a.config() && a.config().liveness.mediapipe;
    if (mediaPipeTried || !cfg || !cfg.enabled) return;
    mediaPipeTried = true;
    try { const m = await import("/arcface/face-liveness.js?v=20261206-sface-01"); mediaPipe = await m.createMediaPipeLandmarker(cfg); } catch (_) { mediaPipe = null; }
    if (!mediaPipe) mediaPipeTried = false;
  }
  const arc = () => window.DEFENX_ARCFACE;

  /* ctx: { source, now, frame(): {img, scale}, isSpoofed(box): string|null }  ->  array of face results */
  async function process(ctx) {
    if (!active() || working) return lastFaces;
    const a = arc();
    if (!a || !a.usable()) return lastFaces;
    working = true;
    try { return await processPipeline(ctx, a); }
    finally { working = false; }
  }
  /* ---------------- YuNet + SFace pipeline (worker) ---------------- */
  function offerSystem(category) {
    if (window.DEFENX_ALERTS) window.DEFENX_ALERTS.offer({ category, trackId: "system", status: category === "camera_failure" ? "CAMERA ERROR" : "AI UNAVAILABLE", confidence: 1, subject: "FACE AI" });
  }
  function flushEvents(pipe) {
    const events = pipe.drainEvents();
    if (events.some(e => e.event === "MODEL_FAILURE" || e.event === "RECOVERED")) refreshBar(); // keep the status bar truthful
    for (const ev of events) {
      try { window.dispatchEvent(new CustomEvent("defenx-face-event", { detail: ev })); } catch (_) {}
      if (ev.event === "MODEL_FAILURE") offerSystem("model_failure");
      else if (ev.event === "CAMERA_FAILURE") offerSystem("camera_failure");
    }
  }
  async function processPipeline(ctx, a) {
    const { source, now } = ctx, pipe = a.pipeline(), started = performance.now();
    await maybeLoadMediaPipe(a);
    const r = await a.analyzeFrame(source, now);
    flushEvents(pipe);
    if (document.getElementById("roverRealCamera") !== source || !active()) return lastFaces;
    if (!r) return lastFaces; // frame dropped / stale / failed: the previous results age out on their own
    const frame = ctx.frame(), scale = 1 / r.k, L = a.config().liveness;
    let landmarkBudget = 1;
    for (const tr of pipe.active) {
      const d = pipe.data(tr), bb = d.box, xywh = [bb[0] * scale, bb[1] * scale, (bb[2] - bb[0]) * scale, (bb[3] - bb[1]) * scale];
      if (landmarkBudget > 0 && xywh[2] >= a.config().quality.minFaceWidth && pipe.needsLandmarks(tr, now)) {
        landmarkBudget--; d.landmarkAt = now;
        try {
          const pts = await landmarksFor(source, xywh, now);
          if (pts) {
            pipe.feedLandmarks(tr.id, pts, now);
            if (frame && d.quality.clear && now - d.maskAt >= L.maskIntervalMs) {
              d.maskAt = now;
              const sc = frame.scale;
              pipe.setMask(tr.id, core.maskAnalysis(frame.img, pts.map(p => [p[0] * sc, p[1] * sc])));
            }
          }
        } catch (_) { /* landmarks are supporting evidence only */ }
      }

    }
    const results = pipe.results(now, { scale, isSpoofed: ctx.isSpoofed });
    flushEvents(pipe);
    stats.detectMs = a.stats().detectMs; stats.descriptorMs = a.stats().embedMs;
    lastFaces = results; setCount(results.length); renderList(results);
    return results;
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
      const extra = (f.spoof ? " • " + STATUS.PHOTO : (f.reasons && f.reasons.length ? " • " + f.reasons.join(", ") : (f.identity === STATUS.UNVERIFIED && !f.live ? (f.possible ? " • MATCH: " + f.possible + " • confirm live action" : (f.identityVotes < 3 ? " • MATCHING FACE (" + (f.identityVotes || 0) + "/3)" : " • NO ENROLLED FACE MATCH")) : ""))) + prompt;
      const maskText = f.mask + (f.mask === STATUS.NOT_CLEAR ? "" : " • " + Math.round(f.maskConfidence * 100) + "%");
      row.children[0].textContent = idLine + conf;
      row.children[1].textContent = maskText + extra;
      // Reuse each tracked face's row to avoid rebuilding the admin UI on every camera frame.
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
    const where = storageMode === "server" ? "encrypted server storage" : "unavailable";
    const a = arc(), st = a ? a.state() : { status: "idle" };
    const arcText = st.status === "ready"
      ? (st.health === "ok" ? " • SFACE " + a.galleryCount() + "/" + enrolled.filter(e => e.sface).length + " • LIVE ACTION CHECK" : " • AI UNAVAILABLE")
      : st.status === "loading" ? " • SFACE LOADING" : "";
    setState("active", "FACE ID LIVE • " + enrolled.length + " ENROLLED (" + where + ")" + arcText);
  }
  async function bootModels() {
    if (demoMode || storageMode !== "server" || !wanted || modelReady || state === "loading") return;
    setState("loading", "PRELOADING FACE MODELS • FIRST USE");
    if (arc()) arc().start();
    try { await ensureModels(); refreshBar(); }
    catch (_) { modelReady = false; setState("error", "LOCAL FACE MODELS COULD NOT LOAD"); }
  }
  toggle.addEventListener("click", () => {
    wanted = !wanted;
    try { localStorage.setItem(PREF, wanted ? "on" : "off"); } catch (_) {}
    if (!wanted) { reset(); refreshBar(); } else { bootModels(); refreshBar(); }
  });
  window.addEventListener("defenx-arcface-state", () => { loadEnrollments().then(() => { if (arc() && arc().ready() && !modelReady) bootModels(); refreshBar(); }); });
  window.DEFENX_FACE = {
    active, process, reset, liveFaceInside, ensureModels, boot: bootModels,
    refresh: refreshBar, stats, enrolledCount: () => enrolled.length,
    reloadEnrollments: async () => { await loadEnrollments(); refreshBar(); },
    storageReady: () => storageMode === "server",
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
      ? "Stored encrypted in the administrator-only Cloudflare Durable Object. Photographs and face data are never shown to other users."
      : "Encrypted server storage unavailable. Face enrollment is disabled until AES-GCM storage is configured.";
    if (!enrolled.length) { box.innerHTML = '<div class="empty">No registered users enrolled.</div>'; return; }
    box.innerHTML = enrolled.map(e => '<div class="faceEnrollRow" data-id="' + esc(e.id) + '"><span class="faceThumbs" aria-label="Reference photographs"></span><b>' + esc(e.name) + '</b><small style="opacity:.7;margin-right:8px">' + (e.sface ? "SFACE • ID PRESERVED" : (e.arcface ? "ARCFACE SAVED • RE-ENROLL FOR SFACE" : "LEGACY SAVED • RE-ENROLL FOR SFACE")) + '</small><button type="button" class="mini" data-del="' + esc(e.id) + '">REMOVE</button></div>').join("");
    for (const e of enrolled) {
      const thumbs = box.querySelector('[data-id="' + CSS.escape(e.id) + '"] .faceThumbs');
      try {
        const count = Math.min(3, Math.max(1, Number(e.photo_count) || 1));
        for (let index = 0; index < count; index++) {
          const suffix = index ? "/photo/" + index : "/photo";
          const r = await fetch("/api/face-enrollments/" + encodeURIComponent(e.id) + suffix, { credentials: "same-origin", cache: "no-store" });
          if (r.ok) { const u = URL.createObjectURL(await r.blob()), img = document.createElement("img"); img.alt = "Encrypted reference " + (index + 1); img.width = 44; img.height = 44; img.src = u; thumbUrls.push(u); thumbs.appendChild(img); }
        }
      } catch (_) {}
    }
  }
  function loadImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file), img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("That file is not a readable image")); };
      img.src = url;
    });
  }
  function thumbnail(img, box) { // square face crop, JPEG, small enough for the 32 KB request cap
    const side = Math.max(box.width, box.height) * 1.5;
    const sx = Math.max(0, box.x + box.width / 2 - side / 2), sy = Math.max(0, box.y + box.height / 2 - side / 2);
    const sw = Math.min(img.width - sx, side), sh = Math.min(img.height - sy, side);
    for (const px of [160, 128, 96, 72]) {
      const c = document.createElement("canvas"); c.width = c.height = px;
      c.getContext("2d").drawImage(img, sx, sy, sw, sh, 0, 0, px, px);
      for (const q of [0.7, 0.55, 0.4]) {
        const url = c.toDataURL("image/jpeg", q);
        if (url.length - 23 <= 4000) return url;
      }
    }
    return null;
  }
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
      enrollMsg("Loading local licensed face models…");
      await ensureModels();
      const a = arc();
      if (!a || !a.ready()) throw new Error("The local SFace model is unavailable. No enrollment was saved.");
      const matches = enrolled.filter(e => e.name.toLowerCase() === name.toLowerCase());
      if (matches.length > 1) throw new Error("More than one saved profile has this name. Use a unique name to avoid changing the wrong ID.");
      const same = matches[0] || null;
      const templates = [], photos = [], sources = liveCanvas ? [liveCanvas] : files;
      for (let index = 0; index < sources.length; index++) {
        const item = sources[index];
        let canvas = item;
        if (!liveCanvas) {
          const source = await loadImage(item);
          const k = Math.min(1, 800 / Math.max(source.width, source.height));
          canvas = document.createElement("canvas"); canvas.width = Math.round(source.width * k); canvas.height = Math.round(source.height * k);
          canvas.getContext("2d").drawImage(source, 0, 0, canvas.width, canvas.height);
        }
        enrollMsg("Analysing reference " + (index + 1) + " of " + sources.length + "…");
        const result = await a.embedCanvas(canvas);
        if (!result.ok) throw new Error("Photograph " + (index + 1) + " not suitable for SFace: " + [result.status].concat(result.reasons || []).join(", ") + ".");
        templates.push(result.quant);
        const box = result.box && { x: result.box[0], y: result.box[1], width: result.box[2] - result.box[0], height: result.box[3] - result.box[1] };
        const photo = box && thumbnail(canvas, box);
        if (!photo) throw new Error("Could not prepare reference photograph " + (index + 1) + ".");
        photos.push(photo);
      }
      const sface = { model: a.modelTag(), quant: 127, descriptors: templates };
      let targetId;
      if (same) {
        targetId = same.id;
        const up = await fetchJson("/api/face-enrollments/" + encodeURIComponent(targetId) + "/sface", {
          method: "PUT", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ consent: true, model: sface.model, descriptors: templates })
        });
        if (!up.response.ok || !up.data.ok) throw new Error("Existing record and all older face data are preserved; adding SFace failed: " + (up.data.error || "error"));
      } else {
        const { response, data } = await fetchJson("/api/face-enrollments", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, consent: true, photos, sface })
        });
        if (!response.ok || !data.ok) throw new Error(data.error || "Could not save the enrollment.");
        targetId = data.id;
      }
      $("faceEnrollName").value = ""; $("faceEnrollFile").value = ""; $("faceEnrollConsent").checked = false;
      await loadEnrollments(); refreshBar(); await renderEnrollList();
      enrollMsg((same ? "Updated existing ID " + targetId : "Enrolled " + name) + " with SFace; prior ID and stored data preserved • " + templates.length + " encrypted face template(s).");
    } catch (error) { enrollMsg(error.message || "Enrollment failed.", true); }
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
    refreshBar();
    if (!demoMode && storageMode !== "server" && sourceOk() && !cameraStorageRetryStarted) {
      cameraStorageRetryStarted = true;
      loadEnrollments().then(available => {
        refreshBar();
        if (available) bootModels();
      });
      return;
    }
    bootModels();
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
