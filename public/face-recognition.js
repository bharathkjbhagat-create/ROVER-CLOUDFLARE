/* Face ID scans only live camera frames; enrollment photos are stored encrypted server-side. */
(() => {
  "use strict";
  const core = window.DEFENX_VISION_CORE, $ = id => document.getElementById(id);
  const bar = $("faceScanBar"), status = $("faceScanState"), count = $("faceScanCount"), toggle = $("faceScanToggle"), list = $("faceStatusList");
  if (!core || !bar || !status || !count || !toggle) return;

  const demoMode = location.pathname === "/demo" || new URLSearchParams(location.search).get("demo") === "1";
  const libraryUrl = "https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.15/dist/face-api.js";
  const modelUrl = "https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.15/model/";
  const PREF = "defenx_face_id_v1";
  const STATUS = core.STATUS;
  const small = (navigator.hardwareConcurrency || 4) <= 4 || window.matchMedia("(max-width: 700px)").matches;
  const detectorSize = small ? 288 : 320;

  let faceapi = null, modelPromise = null, modelReady = false;
  let wanted = true; // operator preference: scanning is on unless it was switched off
  try { wanted = localStorage.getItem(PREF) !== "off"; } catch (_) {}
  let enrolled = [], storageMode = "none";
  let tracker = new core.Tracker(), lastFaces = [], working = false;
  const cropCanvas = document.createElement("canvas");
  const cropCtx = cropCanvas.getContext("2d", { willReadFrequently: true });
  const stats = { detectMs: 0, descriptorMs: 0 };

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
    if (modelReady) return Promise.resolve(faceapi);
    if (!modelPromise) {
      modelPromise = (async () => {
        faceapi = await loadScript();
        const tf = faceapi.tf;
        if (tf?.ready) {
          await tf.ready();
          try { if (!(await tf.setBackend("webgl"))) await tf.setBackend("cpu"); }
          catch (_) { try { await tf.setBackend("cpu"); } catch (__) {} }
          await tf.ready();
        }
        await Promise.all([
          faceapi.nets.tinyFaceDetector.loadFromUri(modelUrl),
          faceapi.nets.faceLandmark68TinyNet.loadFromUri(modelUrl),
          faceapi.nets.faceRecognitionNet.loadFromUri(modelUrl)
        ]);
        modelReady = true;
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
      if (response.ok && data.ok && data.storage === "durable-object-encrypted") {
        enrolled = data.enrollments || [];
        storageMode = "server";
        return;
      }
      enrolled = [];
      storageMode = "none";
    } catch (_) {
      // Biometric data must never fall back to unencrypted browser storage.
      enrolled = [];
      storageMode = "none";
    }
  }

  /* ---------------- live pipeline (called by ai-vision.js) ---------------- */
  function active() { return !demoMode && storageMode === "server" && wanted && modelReady; }
  function reset() { tracker = new core.Tracker(); lastFaces = []; setCount(0); renderList([]); }
  function resetIds() { tracker.tracks.forEach(t => { t.data.idHistory = []; t.data.descAt = 0; }); lastFaces = []; }
  function cropFace(src, box, pad) {
    const sw = src.videoWidth || src.naturalWidth, sh = src.videoHeight || src.naturalHeight;
    if (!sw || !sh || !box || box[2] <= 0 || box[3] <= 0) return null;
    const x = Math.max(0, box[0] - box[2] * pad), y = Math.max(0, box[1] - box[3] * pad);
    const w = Math.min(sw - x, box[2] * (1 + 2 * pad)), h = Math.min(sh - y, box[3] * (1 + 2 * pad));
    if (w <= 1 || h <= 1) return null;
    const s = Math.min(1, 224 / Math.max(w, h));
    cropCanvas.width = Math.max(32, Math.round(w * s)); cropCanvas.height = Math.max(32, Math.round(h * s));
    cropCtx.drawImage(src, x, y, w, h, 0, 0, cropCanvas.width, cropCanvas.height);
    return cropCanvas;
  }
  async function descriptorFor(src, box) {
    const t0 = performance.now(), c = cropFace(src, box, 0.35);
    if (!c) return null;
    const r = await faceapi.detectSingleFace(c, new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.38 }))
      .withFaceLandmarks(true).withFaceDescriptor();
    stats.descriptorMs = performance.now() - t0;
    return r?.descriptor ? Array.from(r.descriptor) : null;
  }
  function readyPx(s) {
    return !!(s && (s.tagName === "VIDEO" ? s.readyState >= 2 && s.videoWidth > 0 : s.tagName === "IMG" && s.complete && s.naturalWidth > 0));
  }

  async function process(ctx) {
    if (!active() || working) return lastFaces;
    const { source, now } = ctx || {};
    if (!readyPx(source)) return lastFaces;
    working = true;
    try {
      const t0 = performance.now();
      const needDesc = !tracker.tracks.length || tracker.tracks.some(tr => !tr.data.descAt || now - tr.data.descAt > ((tr.data.idHistory?.length || 0) < 3 ? 200 : 2500));
      let chain = faceapi.detectAllFaces(source, new faceapi.TinyFaceDetectorOptions({ inputSize: detectorSize, scoreThreshold: 0.42 })).withFaceLandmarks(true);
      const batch = !!(needDesc && chain && typeof chain.withFaceDescriptors === "function");
      if (batch) chain = chain.withFaceDescriptors();
      const raw = await chain;
      stats.detectMs = performance.now() - t0;
      if (batch) stats.descriptorMs = Math.round(stats.detectMs * 0.4);
      if (document.getElementById("roverRealCamera") !== source || !active()) return lastFaces;
      const faces = (raw || []).map(r => ({
        bbox: [r.detection.box.x, r.detection.box.y, r.detection.box.width, r.detection.box.height],
        score: r.detection.score, points: r.landmarks.positions.map(p => [p.x, p.y]),
        descriptor: r.descriptor ? Array.from(r.descriptor) : null
      }));
      tracker.update(faces, now, () => "face");
      let budget = 2;
      const results = [];
      for (const face of faces) {
        const tr = face.track, d = tr.data;
        d.live = d.live || new core.Liveness();
        d.live.update(face.points, now);
        d.idHistory = d.idHistory || [];
        if (!d.analysisAt || now - d.analysisAt > 450) {
          const frame = ctx.frame();
          if (frame) {
            const s = frame.scale, sc = { bbox: face.bbox.map(v => v * s), score: face.score, points: face.points.map(p => [p[0] * s, p[1] * s]) };
            d.clarity = core.faceClarity(sc, frame.img);
            const m = d.clarity.clear ? core.maskAnalysis(frame.img, sc.points) : { state: "UNCLEAR", confidence: 0 };
            d.maskHist = (d.maskHist || []).concat(m.state).slice(-5);
            const agree = ["MASK", "NO_MASK"].find(k => d.maskHist.filter(x => x === k).length >= 3);
            d.mask = agree ? Object.assign({}, m, { state: agree }) : { state: "UNCLEAR", confidence: m.confidence };
            d.analysisAt = now;
          }
        }
        const clarity = d.clarity || core.faceClarity(face), mask = d.mask || { state: "UNCLEAR", confidence: 0 };
        if (clarity.clear && (!d.descAt || now - d.descAt > (d.idHistory.length < 3 ? 200 : 2500))) {
          let desc = face.descriptor;
          if (!desc && budget > 0) { budget--; try { desc = await descriptorFor(source, face.bbox); } catch (_) { desc = null; } }
          d.descAt = now;
          if (desc) { d.idHistory.push(core.matchIdentity(desc, enrolled)); if (d.idHistory.length > 6) d.idHistory.shift(); }
        }
        const identity = core.smoothIdentity(d.idHistory);
        const spoof = ctx.isSpoofed ? ctx.isSpoofed(face.bbox) : null, live = d.live.verified(now) && !spoof;
        const resolved = core.resolveFace({ clarity, mask, identity, live, spoof: !!spoof, requireLiveness: false, alertKnown: false });
        results.push({
          id: tr.id, bbox: face.bbox, score: face.score, live: resolved.liveVerified, spoof, liveChallenge: null,
          identity: resolved.identity, mask: resolved.mask, name: resolved.name, alerts: resolved.alerts,
          identityConfidence: identity.confidence || 0, maskConfidence: mask.confidence || 0,
          reasons: resolved.reasons, possible: identity.possible || null, identityVotes: d.idHistory.length, challengeStep: 0, at: now
        });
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
    const ob = $("faceEnrollOpenBtn");
    if (ob) ob.disabled = demoMode;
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
      const idLine = f.identity === STATUS.RECOGNIZED ? "KNOWN • " + f.name + " • NO ALERT"
        : f.identity === STATUS.UNKNOWN ? (f.live ? STATUS.UNKNOWN + " • ALERT" : "POSSIBLE UNKNOWN • UNVERIFIED") : f.identity;
      const conf = f.identity === STATUS.RECOGNIZED || f.identity === STATUS.UNKNOWN ? " • " + Math.round(f.identityConfidence * 100) + "%" : "";
      const promptLabel = { blink: "BLINK", mouth: "OPEN AND CLOSE MOUTH", turn_left: "TURN HEAD LEFT", turn_right: "TURN HEAD RIGHT" };
      const prompt = f.liveChallenge ? " • ACTION " + ((f.challengeStep || 0) + 1) + "/3: " + (promptLabel[f.liveChallenge] || "FOLLOW PROMPT") : "";
      const extra = (f.spoof ? " • " + STATUS.PHOTO : (f.reasons && f.reasons.length ? " • " + f.reasons.join(", ") : (f.identity === STATUS.UNVERIFIED ? (f.possible ? " • POSSIBLE MATCH: " + f.possible : (f.identityVotes < 3 ? " • MATCHING FACE (" + (f.identityVotes || 0) + "/3)" : " • CHECKING FACE")) : ""))) + prompt;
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
    setState("active", "FACE ID LIVE • " + enrolled.length + " ENROLLED (" + where + ")");
  }
  async function bootModels() {
    if (demoMode || storageMode !== "server" || !wanted || modelReady || state === "loading" || !sourceOk()) return;
    setState("loading", "LOADING FACE MODELS • FIRST USE");
    try { await ensureModels(); refreshBar(); }
    catch (_) { setState("error", "FACE MODELS COULD NOT LOAD • CHECK INTERNET"); }
  }
  toggle.addEventListener("click", () => {
    wanted = !wanted;
    try { localStorage.setItem(PREF, wanted ? "on" : "off"); } catch (_) {}
    if (!wanted) { reset(); refreshBar(); } else { bootModels(); refreshBar(); }
  });
  window.DEFENX_FACE = {
    active, process, reset, liveFaceInside, ensureModels, boot: bootModels,
    refresh: refreshBar, stats, enrolledCount: () => enrolled.length,
    reloadEnrollments: async () => { await loadEnrollments(); refreshBar(); },
    get faces() { return lastFaces; }
  };

  /* ---------------- enrollment (admin) ---------------- */
  function enrollMsg(text, bad) { const m = $("faceEnrollMsg"); if (m) { m.textContent = text; m.style.color = bad ? "#ff8b96" : ""; } }
  let thumbUrls = [];
  function renderEnrollList() {
    const box = $("faceEnrollList"), note = $("faceStorageNote");
    if (!box) return Promise.resolve();
    thumbUrls.forEach(u => URL.revokeObjectURL(u)); thumbUrls = [];
    if (note) note.textContent = storageMode === "server"
      ? "Stored encrypted in the administrator-only Cloudflare Durable Object. Photographs and face data are never shown to other users."
      : "Encrypted server storage unavailable. Face enrollment is disabled until AES-GCM storage is configured.";
    if (!enrolled.length) { box.innerHTML = '<div class="empty">No registered users enrolled.</div>'; return Promise.resolve(); }
    box.innerHTML = enrolled.map(e => '<div class="faceEnrollRow" data-id="' + esc(e.id) + '"><span class="faceThumbs"></span><b>' + esc(e.name) + '</b><button type="button" class="mini" data-del="' + esc(e.id) + '">REMOVE</button></div>').join("");
    return (async () => {
      for (const e of enrolled) {
        const thumbs = box.querySelector('[data-id="' + CSS.escape(e.id) + '"] .faceThumbs');
        if (!thumbs) continue;
        try {
          const n = Math.min(3, Math.max(1, Number(e.photo_count) || 1));
          for (let i = 0; i < n; i++) {
            const r = await fetch("/api/face-enrollments/" + encodeURIComponent(e.id) + (i ? "/photo/" + i : "/photo"), { credentials: "same-origin", cache: "no-store" });
            if (r.ok) { const u = URL.createObjectURL(await r.blob()), im = document.createElement("img"); im.alt = "Ref " + (i + 1); im.width = im.height = 44; im.src = u; thumbUrls.push(u); thumbs.appendChild(im); }
          }
        } catch (_) {}
      }
    })();
  }
  function loadImage(file) {
    return new Promise((res, rej) => {
      const u = URL.createObjectURL(file), img = new Image();
      img.onload = () => { URL.revokeObjectURL(u); res(img); };
      img.onerror = () => { URL.revokeObjectURL(u); rej(new Error("Unreadable image file")); };
      img.src = u;
    });
  }
  function thumbnail(img, box) {
    const side = Math.max(box.width, box.height) * 1.5;
    const sx = Math.max(0, box.x + box.width / 2 - side / 2), sy = Math.max(0, box.y + box.height / 2 - side / 2);
    const sw = Math.min(img.width - sx, side), sh = Math.min(img.height - sy, side);
    if (sw <= 1 || sh <= 1) return null;
    for (const px of [160, 128, 96, 72, 56, 48]) {
      const c = document.createElement("canvas"); c.width = c.height = px;
      c.getContext("2d").drawImage(img, sx, sy, sw, sh, 0, 0, px, px);
      for (const q of [0.7, 0.55, 0.4, 0.28]) { const u = c.toDataURL("image/jpeg", q); if (u.length - 23 <= 4800) return u; }
    }
    return null;
  }
  async function enrollFromPhoto(liveCanvas) {
    const name = ($("faceEnrollName").value || "").trim(), files = liveCanvas ? [] : Array.from($("faceEnrollFile").files || []);
    if (!name) return enrollMsg("Enter the person's name.", true);
    if (!liveCanvas && !files.length) return enrollMsg("Choose 1-3 clear photos.", true);
    if (files.length > 3) return enrollMsg("Choose at most 3 photos.", true);
    if (!$("faceEnrollConsent").checked) { $("faceEnrollConsent").focus(); return enrollMsg("Documented consent from this person is required.", true); }
    if (storageMode !== "server") return enrollMsg("Encrypted storage unavailable (admin + FACE_DATA_KEY required).", true);
    const btn = $(liveCanvas ? "faceEnrollLiveBtn" : "faceEnrollBtn"); btn.disabled = true;
    try {
      enrollMsg("Loading face models…"); await ensureModels();
      const descriptors = [], photos = [], sources = liveCanvas ? [liveCanvas] : files;
      for (let i = 0; i < sources.length; i++) {
        let canvas = sources[i];
        if (!liveCanvas) {
          const s = await loadImage(canvas), k = Math.min(1, 800 / Math.max(s.width, s.height));
          canvas = document.createElement("canvas"); canvas.width = Math.round(s.width * k); canvas.height = Math.round(s.height * k);
          canvas.getContext("2d").drawImage(s, 0, 0, canvas.width, canvas.height);
        }
        enrollMsg("Analysing photo " + (i + 1) + "/" + sources.length + "…");
        const found = await faceapi.detectAllFaces(canvas, new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.45 })).withFaceLandmarks(true).withFaceDescriptors();
        if (found.length !== 1) throw new Error(found.length ? "Each photo must contain one face." : "No clear face found in photo " + (i + 1) + ".");
        const f = found[0];
        if (f.detection.box.width < 28 || f.detection.score < 0.4) throw new Error("Photo " + (i + 1) + " face is too small or unclear.");
        const photo = thumbnail(canvas, f.detection.box);
        if (!photo) throw new Error("Could not prepare photo " + (i + 1) + ".");
        descriptors.push(Array.from(f.descriptor)); photos.push(photo);
      }
      const { response, data } = await fetchJson("/api/face-enrollments", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, consent: true, descriptors, photos })
      });
      if (!response.ok || !data.ok) throw new Error(data.error || "Could not save enrolment.");
      $("faceEnrollName").value = ""; $("faceEnrollFile").value = ""; $("faceEnrollConsent").checked = false;
      await loadEnrollments(); resetIds(); refreshBar(); await renderEnrollList();
      enrollMsg("Enrolled " + name + " (" + descriptors.length + " photo(s)). Known faces will NOT alert.");
    } catch (error) { enrollMsg(error.message || "Enrolment failed.", true); }
    finally { btn.disabled = false; }
  }
  async function removeEnrollment(id) {
    const entry = enrolled.find(e => e.id === id);
    if (storageMode !== "server" || !entry || !confirm("Remove " + entry.name + " and delete their stored photograph and face data?")) return;
    try {
      if (storageMode === "server") {
        const { response, data } = await fetchJson("/api/face-enrollments/" + encodeURIComponent(id), { method: "DELETE" });
        if (!response.ok || !data.ok) throw new Error(data.error || "Could not remove.");
      }
      await loadEnrollments(); resetIds(); refreshBar(); await renderEnrollList(); enrollMsg("Removed " + entry.name + ".");
    } catch (error) { enrollMsg(error.message || "Could not remove.", true); }
  }
  function bindEnrollmentUi() {
    const tabBtn = $("faceTabBtn"), tab = $("faceTab");
    if (!tabBtn || !tab) return;
    const others = ["usersTab", "auditTab"];
    const openFaceTab = async () => {
      const modal = $("adminModal");
      if (modal) modal.classList.remove("hidden");
      others.forEach(id => $(id) && $(id).classList.add("hidden"));
      tab.classList.remove("hidden");
      await loadEnrollments(); await renderEnrollList();
    };
    tabBtn.addEventListener("click", openFaceTab);
    const openBtn = $("faceEnrollOpenBtn");
    if (openBtn) openBtn.addEventListener("click", openFaceTab);
    others.forEach(id => { const el = $(id); if (el && window.MutationObserver) new MutationObserver(() => { if (!el.classList.contains("hidden")) tab.classList.add("hidden"); }).observe(el, { attributes: true, attributeFilter: ["class"] }); });
    $("faceEnrollBtn").addEventListener("click", () => enrollFromPhoto());
    const liveBtn = $("faceEnrollLiveBtn");
    if (liveBtn) liveBtn.addEventListener("click", () => {
      const video = $("roverRealCamera");
      if (!video || video.dataset.defenxLiveStream !== "1" || video.tagName !== "VIDEO" || video.readyState < 2 || !video.videoWidth)
        return enrollMsg("Start live video before enrolling from camera.", true);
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
