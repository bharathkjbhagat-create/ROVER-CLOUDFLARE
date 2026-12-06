/* DEFENX SFace live identity adapter.
 * The camera lifecycle, sequential mobile scheduler contract, enrollment UI and
 * encrypted administrator storage remain compatible with the existing dashboard.
 * Camera frames are analysed locally; only consented enrollment templates/photos
 * are sent to the encrypted server endpoint. */
(() => {
  "use strict";
  const core = window.DEFENX_VISION_CORE;
  const bar = document.getElementById("faceScanBar");
  const status = document.getElementById("faceScanState");
  const count = document.getElementById("faceScanCount");
  const toggle = document.getElementById("faceScanToggle");
  const list = document.getElementById("faceStatusList");
  if (!core || !bar || !status || !count || !toggle) return;

  const $ = id => document.getElementById(id);
  const STATUS = core.STATUS;
  const PREF = "defenx_face_id_v1";
  const demoMode = location.pathname === "/demo" || new URLSearchParams(location.search).get("demo") === "1";
  const a = window.DEFENX_ARCFACE;

  let wanted = true;
  try { wanted = localStorage.getItem(PREF) !== "off"; } catch (_) {}
  let enrolled = [], storageMode = "none", modelReady = false, modelPromise = null;
  let lastFaces = [], working = false, state = "waiting", lastNode = null;
  const faceStatusRows = new Map();
  const thumbUrls = [];
  const watchedNodes = new WeakSet();
  const stats = { detectMs: 0, descriptorMs: 0, provider: "sface" };

  function setCount(n) { count.textContent = String(n); }
  function updateStats() {
    if (!a) return;
    const s = a.stats();
    stats.detectMs = Number(s.detectMs) || 0;
    stats.descriptorMs = Number(s.embedMs) || 0;
    stats.provider = s.provider || "sface";
  }
  function setState(next, message) {
    state = next;
    bar.dataset.state = next;
    status.textContent = message;
    toggle.textContent = wanted ? "STOP FACE ID" : "START FACE ID";
    toggle.disabled = demoMode || storageMode !== "server" || next === "loading" || !sourceOk();
  }
  function sourceOk() {
    const node = $("roverRealCamera");
    return !!(node && node.dataset.defenxLiveStream === "1" && (node.tagName === "VIDEO" || node.tagName === "IMG"));
  }
  function active() {
    return !demoMode && storageMode === "server" && wanted && modelReady && !!(a && a.usable());
  }
  async function fetchJson(url, options) {
    const response = await fetch(url, Object.assign({
      credentials: "same-origin", cache: "no-store"
    }, options || {}));
    let data = {};
    try { data = await response.json(); } catch (_) {}
    return { response, data };
  }

  async function loadEnrollments() {
    if (demoMode) {
      enrolled = [];
      storageMode = "none";
      if (a) a.setGallery([]);
      return;
    }
    try {
      const { response, data } = await fetchJson("/api/face-enrollments");
      if (!response.ok || !data.ok ||
          !["durable-object-encrypted", "server-encrypted"].includes(data.storage) ||
          !Array.isArray(data.enrollments)) {
        throw new Error(data.error || "Encrypted enrollment storage unavailable");
      }
      enrolled = data.enrollments;
      storageMode = "server";
      if (a) a.setGallery(enrolled);
    } catch (_) {
      enrolled = [];
      storageMode = "none";
      if (a) a.setGallery([]);
    }
  }

  function ensureModels() {
    if (!a) return Promise.reject(new Error("SFace bridge unavailable"));
    if (a.usable()) {
      modelReady = true;
      updateStats();
      return Promise.resolve(a);
    }
    if (!modelPromise) {
      modelPromise = (async () => {
        const ready = await a.start();
        if (!ready || !a.usable()) throw new Error("SFace model unavailable");
        modelReady = true;
        updateStats();
        return a;
      })().catch(error => {
        modelReady = false;
        throw error;
      }).finally(() => { modelPromise = null; });
    }
    return modelPromise;
  }

  function renderList(results) {
    if (!list) return;
    const seen = new Set();
    for (const f of results) {
      const key = String(f.id);
      seen.add(key);
      let row = faceStatusRows.get(key);
      if (!row) {
        row = document.createElement("div");
        row.className = "faceStatusRow";
        row.dataset.id = key;
        row.append(document.createElement("b"), document.createElement("span"));
        faceStatusRows.set(key, row);
      }
      const idLine = f.identity === STATUS.RECOGNIZED
        ? STATUS.RECOGNIZED + " • " + f.name : f.identity;
      const confidence = f.identity === STATUS.RECOGNIZED || f.identity === STATUS.UNKNOWN
        ? " • " + Math.round((Number(f.identityConfidence) || 0) * 100) + "%" : "";
      const promptLabel = {
        blink: "BLINK", mouth: "OPEN AND CLOSE MOUTH",
        turn_left: "TURN HEAD LEFT", turn_right: "TURN HEAD RIGHT"
      };
      const prompt = f.liveChallenge
        ? " • ACTION " + ((f.challengeStep || 0) + 1) + "/3: " + (promptLabel[f.liveChallenge] || "FOLLOW PROMPT")
        : "";
      const reason = f.spoof ? " • SPOOF SUSPECTED" :
        (Array.isArray(f.reasons) && f.reasons.length ? " • " + f.reasons.join(", ") :
          (f.identity === STATUS.UNVERIFIED && !f.live
            ? (f.possible ? " • POSSIBLE MATCH: " + f.possible + " • VERIFY LIVE ACTION" :
              (f.identityVotes < 3 ? " • MATCHING FACE (" + (f.identityVotes || 0) + "/3)" : " • NO ENROLLED FACE MATCH"))
            : ""));
      const mask = f.mask + (f.mask === STATUS.NOT_CLEAR ? "" :
        " • " + Math.round((Number(f.maskConfidence) || 0) * 100) + "%");
      row.children[0].textContent = idLine + confidence;
      row.children[1].textContent = mask + reason + prompt;
      list.appendChild(row);
    }
    for (const [key, row] of faceStatusRows) {
      if (seen.has(key)) continue;
      row.remove();
      faceStatusRows.delete(key);
    }
  }

  function reset() {
    const pipeline = a && a.pipeline();
    if (pipeline) pipeline.reset();
    lastFaces = [];
    setCount(0);
    renderList([]);
  }

  // Called only by ai-vision.js' single sequential scheduler. Never return a
  // previous frame as a fresh detection: a dropped/stale worker frame is ignored.
  async function processPipeline(ctx) {
    if (!active() || working) return lastFaces;
    const source = ctx && ctx.source;
    const node = $("roverRealCamera");
    if (!source || source !== node || source.dataset.defenxLiveStream !== "1" ||
        (source.tagName !== "VIDEO" && source.tagName !== "IMG")) return lastFaces;
    working = true;
    try {
      const analysed = await a.analyzeFrame(source, ctx.now);
      if (!analysed || source !== $("roverRealCamera") || !active()) return lastFaces;
      const pipeline = a.pipeline();
      if (!pipeline || !a.usable()) return lastFaces;
      const k = Number(analysed.k || a.scale() || 1);
      lastFaces = pipeline.results(ctx.now, {
        scale: k > 0 ? 1 / k : 1,
        isSpoofed: ctx.isSpoofed
      });
      setCount(lastFaces.length);
      renderList(lastFaces);
      updateStats();
      return lastFaces;
    } finally {
      working = false;
    }
  }

  function liveFaceInside(box, now) {
    return lastFaces.some(f => f.live && now - f.at < 2500 &&
      f.bbox[0] + f.bbox[2] / 2 >= box[0] &&
      f.bbox[0] + f.bbox[2] / 2 <= box[0] + box[2] &&
      f.bbox[1] + f.bbox[3] / 2 >= box[1] &&
      f.bbox[1] + f.bbox[3] / 2 <= box[1] + box[3]);
  }

  function refreshBar() {
    if (demoMode) {
      setState("demo", "FACE ID DISABLED IN DEMO MODE");
      return;
    }
    if (storageMode !== "server") {
      setState("error", "ENCRYPTED ENROLLMENT STORAGE UNAVAILABLE • FACE ID DISABLED");
      return;
    }
    if (!sourceOk()) {
      setState("waiting", "WAITING FOR LIVE CAMERA");
      return;
    }
    if (!wanted) {
      setState("paused", "FACE ID STOPPED BY OPERATOR");
      return;
    }
    if (!a || !a.ready()) {
      const bridgeState = a && a.state ? a.state() : null;
      if (bridgeState && bridgeState.status === "error") {
        setState("error", "SFace AI UNAVAILABLE • " + String(bridgeState.reason || "MODEL ERROR").replace(/_/g, " ").toUpperCase());
      } else if (bridgeState && bridgeState.status === "loading") {
        setState("loading", "LOADING SFace MODELS • FIRST USE");
      } else {
        setState("waiting", "WAITING FOR SFace MODEL");
      }
      return;
    }
    modelReady = a.usable();
    if (!modelReady) {
      setState("error", "FACE AI UNAVAILABLE • MODEL HEALTH CHECK FAILED");
      return;
    }
    updateStats();
    setState("active", "FACE ID LIVE • SFace • " + enrolled.length + " ENROLLED");
  }

  async function bootModels() {
    if (demoMode || storageMode !== "server" || !wanted || active() || state === "loading") return;
    setState("loading", "PRELOADING SFace MODELS • FIRST USE");
    try {
      await ensureModels();
      refreshBar();
    } catch (_) {
      modelReady = false;
      refreshBar();
      if (state !== "error") setState("error", "AI UNAVAILABLE • SFace MODELS COULD NOT LOAD");
    }
  }

  function revokeThumbUrls() {
    while (thumbUrls.length) URL.revokeObjectURL(thumbUrls.pop());
  }
  async function loadThumbs(entry, target) {
    const photos = Math.min(3, Math.max(1, Number(entry.photo_count) || 1));
    for (let index = 0; index < photos; index++) {
      try {
        const path = "/api/face-enrollments/" + encodeURIComponent(entry.id) +
          (index ? "/photo/" + index : "/photo");
        const response = await fetch(path, { credentials: "same-origin", cache: "no-store" });
        if (!response.ok) continue;
        const url = URL.createObjectURL(await response.blob());
        thumbUrls.push(url);
        const image = document.createElement("img");
        image.alt = "Encrypted reference photograph " + (index + 1);
        image.width = 44;
        image.height = 44;
        image.loading = "lazy";
        image.src = url;
        target.appendChild(image);
      } catch (_) {}
    }
  }
  async function renderEnrollList() {
    const box = $("faceEnrollList");
    const note = $("faceStorageNote");
    if (!box) return;
    revokeThumbUrls();
    if (note) note.textContent = storageMode === "server"
      ? "Stored encrypted in administrator-only storage. Reference photographs and face templates are not shown to other users."
      : "Encrypted server storage unavailable. Face enrollment is disabled until AES-GCM storage is configured.";
    box.replaceChildren();
    if (!enrolled.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = "No registered users enrolled.";
      box.appendChild(empty);
      return;
    }
    for (const entry of enrolled) {
      const row = document.createElement("div");
      row.className = "faceEnrollRow";
      row.dataset.id = String(entry.id);
      const thumbs = document.createElement("span");
      thumbs.className = "faceThumbs";
      thumbs.setAttribute("aria-label", "Reference photographs");
      const label = document.createElement("b");
      label.textContent = entry.name || "Unnamed profile";
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "mini";
      remove.textContent = "REMOVE";
      remove.addEventListener("click", () => removeEnrollment(entry.id));
      row.append(thumbs, label);
      if (!entry.sface || !entry.sface.descriptors || !entry.sface.descriptors.length) {
        const upgrade = document.createElement("button");
        upgrade.type = "button";
        upgrade.className = "mini";
        upgrade.textContent = "UPGRADE SFace";
        upgrade.addEventListener("click", () => upgradeSFaceEnrollment(entry.id));
        row.appendChild(upgrade);
      }
      row.appendChild(remove);
      box.appendChild(row);
      await loadThumbs(entry, thumbs);
    }
  }

  function enrollMsg(message, bad) {
    const el = $("faceEnrollMsg");
    if (el) {
      el.textContent = message;
      el.style.color = bad ? "#ff8b96" : "";
    }
  }
  function canvasFromImage(image) {
    const scale = Math.min(1, 800 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas processing is unavailable.");
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas;
  }
  async function canvasFromFile(file) {
    const url = URL.createObjectURL(file);
    try {
      const image = new Image();
      image.src = url;
      await new Promise((resolve, reject) => {
        image.onload = resolve;
        image.onerror = () => reject(new Error("Could not read one of the selected photographs."));
      });
      return canvasFromImage(image);
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  async function enrollFromPhoto(liveCanvas) {
    const nameInput = $("faceEnrollName");
    const fileInput = $("faceEnrollFile");
    const consent = $("faceEnrollConsent");
    const name = (nameInput && nameInput.value || "").trim();
    const files = liveCanvas ? [] : Array.from(fileInput && fileInput.files || []);
    if (!name) return enrollMsg("Enter the person's name.", true);
    if (!liveCanvas && (!files.length || files.length > 3)) return enrollMsg("Choose 1-3 clear photographs.", true);
    if (!consent || !consent.checked) return enrollMsg("Documented consent is required.", true);
    if (storageMode !== "server") return enrollMsg("Encrypted server storage unavailable.", true);
    const button = $(liveCanvas ? "faceEnrollLiveBtn" : "faceEnrollBtn");
    if (button) button.disabled = true;
    try {
      const bridge = await ensureModels();
      const descriptors = [], photos = [];
      const sources = liveCanvas ? [liveCanvas] : files;
      for (let index = 0; index < sources.length; index++) {
        const canvas = liveCanvas ? sources[index] : await canvasFromFile(sources[index]);
        enrollMsg("Checking reference " + (index + 1) + " of " + sources.length + " with SFace…");
        const result = await bridge.embedCanvas(canvas);
        if (!result.ok) {
          throw new Error("SFace could not verify exactly one clear face in reference " + (index + 1) + ".");
        }
        descriptors.push(result.quant);
        photos.push(canvas.toDataURL("image/jpeg", 0.82));
      }
      const model = bridge.modelTag();
      if (!model || model.name !== "sface" || model.dim !== 128) {
        throw new Error("The active SFace model manifest is invalid.");
      }
      const { response, data } = await fetchJson("/api/face-enrollments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name, consent: true, photos,
          sface: { model, descriptors }
        })
      });
      if (!response.ok || !data.ok) throw new Error(data.error || "Enrollment failed.");
      if (nameInput) nameInput.value = "";
      if (fileInput) fileInput.value = "";
      if (consent) consent.checked = false;
      await loadEnrollments();
      await renderEnrollList();
      refreshBar();
      enrollMsg("Enrolled " + name + " with " + photos.length + " encrypted SFace reference photograph(s).");
    } catch (error) {
      enrollMsg(error && error.message || "SFace enrollment failed.", true);
    } finally {
      if (button) button.disabled = false;
    }
  }

  async function upgradeSFaceEnrollment(id) {
    const entry = enrolled.find(item => item.id === id);
    if (!entry || storageMode !== "server") return;
    if (!confirm("Re-process the existing consented reference photographs for " + entry.name + " using SFace?")) return;
    const buttonRows = $("faceEnrollList");
    try {
      await ensureModels();
      const descriptors = [];
      const photos = Math.min(3, Math.max(1, Number(entry.photo_count) || 1));
      for (let index = 0; index < photos; index++) {
        const path = "/api/face-enrollments/" + encodeURIComponent(id) +
          (index ? "/photo/" + index : "/photo");
        const response = await fetch(path, { credentials: "same-origin", cache: "no-store" });
        if (!response.ok) throw new Error("Could not retrieve an encrypted reference photograph for SFace upgrade.");
        const url = URL.createObjectURL(await response.blob());
        try {
          const image = new Image();
          image.src = url;
          await new Promise((resolve, reject) => {
            image.onload = resolve;
            image.onerror = () => reject(new Error("Could not decode a reference photograph."));
          });
          const canvas = canvasFromImage(image);
          const result = await a.embedCanvas(canvas);
          if (!result.ok) throw new Error("SFace could not verify a clear single face in every reference photograph.");
          descriptors.push(result.quant);
        } finally {
          URL.revokeObjectURL(url);
        }
      }
      const model = a.modelTag();
      const { response, data } = await fetchJson("/api/face-enrollments/" + encodeURIComponent(id) + "/sface", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ consent: true, model, descriptors })
      });
      if (!response.ok || !data.ok) throw new Error(data.error || "SFace upgrade failed.");
      await loadEnrollments();
      await renderEnrollList();
      enrollMsg("Updated " + entry.name + " with SFace templates; existing encrypted data was preserved.");
    } catch (error) {
      enrollMsg(error && error.message || "SFace upgrade failed.", true);
    } finally {
      if (buttonRows) buttonRows.querySelectorAll("button").forEach(button => { button.disabled = false; });
    }
  }

  async function removeEnrollment(id) {
    const entry = enrolled.find(item => item.id === id);
    if (storageMode !== "server" || !entry ||
        !confirm("Remove " + entry.name + " and delete their encrypted photographs and face templates?")) return;
    try {
      const { response, data } = await fetchJson("/api/face-enrollments/" + encodeURIComponent(id), { method: "DELETE" });
      if (!response.ok || !data.ok) throw new Error(data.error || "Could not remove the profile.");
      await loadEnrollments();
      await renderEnrollList();
      refreshBar();
      enrollMsg("Removed " + entry.name + ".");
    } catch (error) {
      enrollMsg(error && error.message || "Could not remove the profile.", true);
    }
  }

  function bindEnrollmentUi() {
    const tabBtn = $("faceTabBtn");
    const tab = $("faceTab");
    if (tabBtn && tab) {
      const others = ["usersTab", "auditTab"];
      tabBtn.addEventListener("click", async () => {
        others.forEach(id => $(id) && $(id).classList.add("hidden"));
        tab.classList.remove("hidden");
        await loadEnrollments();
        await renderEnrollList();
        refreshBar();
      });
      others.forEach(id => {
        const el = $(id);
        if (el && window.MutationObserver) {
          new MutationObserver(() => {
            if (!el.classList.contains("hidden")) tab.classList.add("hidden");
          }).observe(el, { attributes: true, attributeFilter: ["class"] });
        }
      });
    }
    $("faceEnrollBtn")?.addEventListener("click", () => enrollFromPhoto());
    $("faceEnrollLiveBtn")?.addEventListener("click", () => {
      const video = $("roverRealCamera");
      if (!video || video.tagName !== "VIDEO" ||
          video.dataset.defenxLiveStream !== "1" || video.readyState < 2 || !video.videoWidth) {
        return enrollMsg("Start the live camera and wait for video before enrolling.", true);
      }
      const scale = Math.min(1, 800 / Math.max(video.videoWidth, video.videoHeight));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
      const context = canvas.getContext("2d");
      if (!context) return enrollMsg("Canvas processing is unavailable.", true);
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      enrollFromPhoto(canvas);
    });
    const closeBtn = document.querySelector('[data-close="adminModal"]');
    if (closeBtn) closeBtn.addEventListener("click", revokeThumbUrls);
  }

  function watchCameraNode(node) {
    if (!node || watchedNodes.has(node)) return;
    watchedNodes.add(node);
    ["loadeddata", "playing", "load"].forEach(type => {
      node.addEventListener(type, onCameraChange);
    });
    node.addEventListener("error", () => {
      if (node === $("roverRealCamera")) {
        reset();
        setState("error", "CAMERA STREAM ERROR • FACE ID PAUSED");
      }
    });
  }
  function onCameraChange() {
    const node = $("roverRealCamera");
    if (node !== lastNode) {
      lastNode = node;
      reset();
    }
    if (node) watchCameraNode(node);
    refreshBar(); bootModels();
  }

  toggle.addEventListener("click", () => {
    wanted = !wanted;
    try { localStorage.setItem(PREF, wanted ? "on" : "off"); } catch (_) {}
    if (!wanted) {
      reset();
      refreshBar();
    } else {
      bootModels();
      refreshBar();
    }
  });

  window.DEFENX_FACE = {
    active, process: processPipeline, reset, liveFaceInside, ensureModels, boot: bootModels,
    refresh: refreshBar, stats, runtime: null,
    enrolledCount: () => enrolled.length,
    reloadEnrollments: async () => {
      await loadEnrollments();
      refreshBar();
    },
    upgradeEnrollment: upgradeSFaceEnrollment,
    get faces() { return lastFaces; }
  };

  window.addEventListener("defenx-camera-stream", event => {
    if (event.detail && event.detail.active) onCameraChange();
    else {
      reset();
      refreshBar();
    }
  });
  window.addEventListener("defenx-camera-live", onCameraChange);
  window.addEventListener("defenx-face-profiles-changed", async () => {
    const tab = $("faceTab");
    if (!document.hidden && tab && !tab.classList.contains("hidden")) {
      await loadEnrollments();
      await renderEnrollList();
      refreshBar();
    } else {
      await loadEnrollments();
      refreshBar();
    }
  });
  window.addEventListener("defenx-arcface-state", event => {
    const detail = event.detail || {};
    if (detail.status === "ready" && a && a.usable()) {
      modelReady = true;
      updateStats();
    } else if (detail.status === "error") {
      modelReady = false;
    }
    refreshBar();
  });
  window.addEventListener("pagehide", () => {
    reset();
    revokeThumbUrls();
  });

  bindEnrollmentUi();
  refreshBar();
  if (!demoMode) {
    loadEnrollments().then(() => {
      refreshBar();
      bootModels();
    });
  }
  const viewport = $("cameraViewport");
  if (viewport && window.MutationObserver) {
    new MutationObserver(onCameraChange).observe(viewport, { childList: true, subtree: true });
  }
  onCameraChange();
})();