/* DEFENX SFace-only live identity adapter. Reference images are enrolled separately;
 * live camera frames are analysed locally by the pinned SFace worker. */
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
  const demoMode = location.pathname === "/demo" || new URLSearchParams(location.search).get("demo") === "1";
  const a = () => window.DEFENX_ARCFACE;
  let enrolled = [], wanted = true, lastFaces = [], storageMode = "none", working = false;
  const stats = { detectMs: 0, descriptorMs: 0, provider: "sface" };
  const esc = v => String(v == null ? "" : v).replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
  function setState(message, state = "waiting") { bar.dataset.state = state; status.textContent = message; toggle.disabled = demoMode || state === "loading" || state === "error"; toggle.textContent = wanted ? "STOP FACE ID" : "START FACE ID"; }
  async function fetchJson(url, options) {
    const response = await fetch(url, Object.assign({ credentials: "same-origin", cache: "no-store" }, options || {}));
    let data = {}; try { data = await response.json(); } catch (_) {}
    return { response, data };
  }
  async function loadEnrollments() {
    if (demoMode) { enrolled = []; storageMode = "none"; return; }
    try {
      const { response, data } = await fetchJson("/api/face-enrollments");
      if (!response.ok || !data.ok || !["durable-object-encrypted", "server-encrypted"].includes(data.storage)) throw new Error("Encrypted enrollment storage unavailable");
      enrolled = data.enrollments || []; storageMode = "server";
      if (a()) a().setGallery(enrolled);
    } catch (_) { enrolled = []; storageMode = "none"; }
  }
  async function ensureModels() {
    if (!a()) throw new Error("SFace bridge unavailable");
    const ok = await a().start();
    if (!ok || !a().usable()) throw new Error("SFace model unavailable");
    return a();
  }
  function processPipeline(ctx) {
    const bridge = a();
    if (!bridge || !bridge.usable() || working) return lastFaces;
    working = true;
    return bridge.analyzeFrame(ctx.source, ctx.now).then(() => {
      if (!bridge.usable()) return lastFaces;
      const pipeline = bridge.pipeline();
      lastFaces = pipeline ? pipeline.results(ctx.now, { scale: 1 / (bridge.scale() || 1), isSpoofed: ctx.isSpoofed }) : [];
      count.textContent = String(lastFaces.length);
      renderList(lastFaces);
      const st = bridge.stats(); stats.detectMs = st.detectMs || 0; stats.descriptorMs = st.embedMs || 0; stats.provider = st.provider || "sface";
      return lastFaces;
    }).finally(() => { working = false; });
  }
  function renderList(results) {
    if (!list) return;
    list.replaceChildren();
    for (const face of results) {
      const row = document.createElement("div"); row.className = "faceStatusRow";
      const name = document.createElement("b"); name.textContent = face.identity === core.STATUS.RECOGNIZED ? "RECOGNIZED • " + face.name : face.identity;
      const detail = document.createElement("span"); detail.textContent = face.mask + (face.spoof ? " • SPOOF SUSPECTED" : "");
      row.append(name, detail); list.appendChild(row);
    }
  }
  function reset() { if (a() && a().pipeline()) a().pipeline().reset(); lastFaces = []; count.textContent = "0"; renderList([]); }
  function liveFaceInside(box, now) {
    return lastFaces.some(f => f.live && now - f.at < 2500 && f.bbox[0] + f.bbox[2] / 2 >= box[0] && f.bbox[0] + f.bbox[2] / 2 <= box[0] + box[2] && f.bbox[1] + f.bbox[3] / 2 >= box[1] && f.bbox[1] + f.bbox[3] / 2 <= box[1] + box[3]);
  }
  async function upgradeSFaceEnrollment(id, canvases) {
    const bridge = await ensureModels(), descriptors = [];
    for (const canvas of canvases) {
      const result = await bridge.embedCanvas(canvas);
      if (!result.ok) throw new Error("SFace could not verify a clear single face in the reference image.");
      descriptors.push(result.quant);
    }
    const { response, data } = await fetchJson("/api/face-enrollments/" + encodeURIComponent(id) + "/sface", {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ consent: true, model: bridge.modelTag(), descriptors })
    });
    if (!response.ok || !data.ok) throw new Error(data.error || "SFace upgrade failed.");
    await loadEnrollments(); return data;
  }
  window.DEFENX_FACE = {
    upgradeEnrollment: upgradeSFaceEnrollment,
    active: () => !demoMode && storageMode === "server" && wanted && !!(a() && a().usable()),
    process: processPipeline, reset, liveFaceInside, ensureModels, boot: ensureModels, refresh: () => {},
    stats, runtime: null, enrolledCount: () => enrolled.length,
    reloadEnrollments: async () => { await loadEnrollments(); }, get faces() { return lastFaces; }
  };
  function enrollMsg(message, bad) { const el = $("faceEnrollMsg"); if (el) { el.textContent = message; el.style.color = bad ? "#ff8b96" : ""; } }
  async function enrollFromPhoto(liveCanvas) {
    const name = ($("faceEnrollName")?.value || "").trim();
    const files = liveCanvas ? [] : Array.from($("faceEnrollFile")?.files || []);
    if (!name) return enrollMsg("Enter the person's name.", true);
    if (!liveCanvas && (!files.length || files.length > 3)) return enrollMsg("Choose 1-3 clear photographs.", true);
    if (!$("faceEnrollConsent")?.checked) return enrollMsg("Documented consent is required.", true);
    if (storageMode !== "server") return enrollMsg("Encrypted server storage unavailable.", true);
    const button = $(liveCanvas ? "faceEnrollLiveBtn" : "faceEnrollBtn"); if (button) button.disabled = true;
    try {
      const bridge = await ensureModels(), photos = [], descriptors = [];
      const sources = liveCanvas ? [liveCanvas] : files;
      for (const file of sources) {
        let canvas = file;
        if (!liveCanvas) {
          const img = new Image(); img.src = URL.createObjectURL(file);
          await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; });
          const scale = Math.min(1, 800 / Math.max(img.naturalWidth, img.naturalHeight));
          canvas = document.createElement("canvas"); canvas.width = Math.round(img.naturalWidth * scale); canvas.height = Math.round(img.naturalHeight * scale);
          canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height); URL.revokeObjectURL(img.src);
        }
        const result = await bridge.embedCanvas(canvas);
        if (!result.ok) throw new Error("SFace could not verify a clear single face in the reference image.");
        descriptors.push(result.quant); photos.push(canvas.toDataURL("image/jpeg", 0.82));
      }
      const { response, data } = await fetchJson("/api/face-enrollments", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, consent: true, photos, sface: { model: bridge.modelTag(), quant: 127, descriptors } })
      });
      if (!response.ok || !data.ok) throw new Error(data.error || "Enrollment failed.");
      $("faceEnrollName").value = ""; $("faceEnrollFile").value = ""; $("faceEnrollConsent").checked = false;
      await loadEnrollments(); await renderEnrollList(); enrollMsg("Enrolled " + name + " with SFace.");
    } catch (error) { enrollMsg(error.message || "SFace enrollment failed.", true); }
    finally { if (button) button.disabled = false; }
  }
  async function renderEnrollList() {
    const box = $("faceEnrollList"); if (!box) return;
    box.replaceChildren();
    if (!enrolled.length) { box.innerHTML = '<div class="empty">No registered users enrolled.</div>'; return; }
    for (const entry of enrolled) {
      const row = document.createElement("div"); row.className = "faceEnrollRow";
      const label = document.createElement("b"); label.textContent = entry.name;
      const remove = document.createElement("button"); remove.type = "button"; remove.className = "mini"; remove.textContent = "REMOVE";
      remove.addEventListener("click", async () => {
        if (!confirm("Remove " + entry.name + " and delete their encrypted face data?")) return;
        const { response, data } = await fetchJson("/api/face-enrollments/" + encodeURIComponent(entry.id), { method: "DELETE" });
        if (!response.ok || !data.ok) return enrollMsg(data.error || "Could not remove.", true);
        await loadEnrollments(); await renderEnrollList();
      });
      row.append(label, remove); box.appendChild(row);
    }
  }
  function bindEnrollmentUi() {
    $("faceEnrollBtn")?.addEventListener("click", () => enrollFromPhoto());
    $("faceEnrollLiveBtn")?.addEventListener("click", () => {
      const video = $("roverRealCamera");
      if (!video || video.tagName !== "VIDEO" || video.dataset.defenxLiveStream !== "1" || video.readyState < 2 || !video.videoWidth)
        return enrollMsg("Start the live camera and wait for video.", true);
      const canvas = document.createElement("canvas"), scale = Math.min(1, 800 / Math.max(video.videoWidth, video.videoHeight));
      canvas.width = Math.round(video.videoWidth * scale); canvas.height = Math.round(video.videoHeight * scale);
      canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height); enrollFromPhoto(canvas);
    });
    $("faceTabBtn")?.addEventListener("click", async () => { await loadEnrollments(); await renderEnrollList(); });
  }
  toggle.addEventListener("click", async () => {
    wanted = !wanted;
    if (!wanted) { reset(); setState("FACE ID STOPPED BY OPERATOR", "paused"); }
    else { try { await ensureModels(); setState("FACE ID LIVE • SFace", "active"); } catch (_) { setState("SFace AI unavailable", "error"); } }
  });
  window.addEventListener("defenx-camera-live", async () => {
    if (!wanted || demoMode) return;
    try { await loadEnrollments(); await ensureModels(); setState("FACE ID LIVE • SFace", "active"); }
    catch (_) { setState("SFACE AI UNAVAILABLE", "error"); }
  });
  bindEnrollmentUi(); loadEnrollments().then(() => { if (a()) a().setGallery(enrolled); });
  setState(demoMode ? "FACE ID DISABLED IN DEMO MODE" : "WAITING FOR LIVE CAMERA", demoMode ? "demo" : "waiting");
})();
