/* DEFENX on-device AI vision pipeline (orchestrator).
 * One sequential scheduler drives object detection (TensorFlow.js COCO-SSD) and
 * the face pipeline (face-recognition.js). Both read the SAME live camera element
 * and nothing else, so reference photographs can never enter this pipeline.
 * Camera frames and face descriptors stay in this browser; normalized boxes and face match states are relayed only to authenticated paired dashboards.
 * Decisions are made in vision-core.js: anything not positively established is
 * reported as UNVERIFIED rather than guessed.
 */
(() => {
  "use strict";
  const core = window.DEFENX_VISION_CORE;
  const viewport = document.getElementById("cameraViewport");
  const bar = document.getElementById("aiVisionBar");
  const statusText = document.getElementById("aiVisionState");
  const toggle = document.getElementById("aiVisionToggle");
  const humanCount = document.getElementById("aiHumanCount");
  const vehicleCount = document.getElementById("aiVehicleCount");
  if (!core || !viewport || !bar || !statusText || !toggle) return;

  const demoMode = window.location.pathname === "/demo" ||
    new URLSearchParams(window.location.search).get("demo") === "1";
  const STATUS = core.STATUS, T = core.THRESHOLDS;
  const canvas = document.createElement("canvas");
  canvas.className = "aiVisionCanvas";
  canvas.setAttribute("aria-label", "AI detection overlay");
  canvas.setAttribute("aria-hidden", "true");
  viewport.appendChild(canvas);
  const context = canvas.getContext("2d");
  const work = document.createElement("canvas");
  const workCtx = work.getContext("2d", { willReadFrequently: true });
  const tfUrl = "https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@4.22.0/dist/tf.min.js";
  const modelUrl = "https://cdn.jsdelivr.net/npm/@tensorflow-models/coco-ssd@2.2.3/dist/coco-ssd.min.js";
  const slow = (navigator.hardwareConcurrency || 4) <= 4 || window.matchMedia("(max-width: 700px)").matches;
  const OBJECT_DELAY = slow ? 2200 : 1400;
  let minObjDelay = OBJECT_DELAY;
  const FACE_DELAY = slow ? 200 : 130;

  let source=null,model=null,modelPromise=null,paused=false,hostedSuppressed=false,running=false,timer=0;
  const browserSync = () => window.DEFENX_BROWSER_VISION_SYNC;
  let sourceGeneration = 0, corsCheckedFor = null, failures = 0, lastFaceToken = null, lastFaceWorkAt = 0, lastObjToken = null, lastObjWorkAt = 0;
  let objTracker = new core.Tracker(), screens = [], nextObj = 0, nextFace = 0, faceBusy = false, objBusy = false, objBootTimer = 0;
  let objMs = 0, objectModelFailed = false, cache = { now: -1, value: null }, faceFails = 0, faceBroken = false;
  let cachedHostW = 0, cachedHostH = 0, cachedSourceContain = false, cachedSourceEl = null;
  if (typeof ResizeObserver === "function") {
    new ResizeObserver(() => { cachedHostW = 0; cachedHostH = 0; }).observe(viewport);
  }
  const stats = window.DEFENX_VISION_STATS = { objectMs: 0, faceMs: 0, descriptorMs: 0, cycles: 0, skippedFrames: 0 };
  const face = () => window.DEFENX_FACE;

  const setText = (id, value) => { const e = document.getElementById(id), s = String(value); if (e && e.textContent !== s) e.textContent = s; };
  function setState(state, message) {
    if (bar.dataset.state !== state) bar.dataset.state = state;
    if (statusText.textContent !== message) statusText.textContent = message;
    window.ROVER_AI_VISION_STATUS = state;
    const canRetry = state === "error" && sourceReady(source) && !paused;
    const dis = state === "loading" || state === "waiting" || state === "unsupported" || state === "demo" || (state === "error" && !canRetry);
    if (toggle.disabled !== dis) toggle.disabled = dis;
    toggle.textContent = paused ? "RESUME AI" : canRetry ? "RETRY AI" : "PAUSE AI";
    setText("deviceAiState", state === "active" ? "AI LIVE" : state === "paused" ? "PAUSED" : state === "loading" ? "LOADING" : "WAITING");
  }
  function publish(counts) {
    const h = String(counts.human), v = String(counts.vehicle);
    if (humanCount && humanCount.textContent !== h) humanCount.textContent = h;
    if (vehicleCount && vehicleCount.textContent !== v) vehicleCount.textContent = v;
    setText("person", counts.human); setText("vehicle", counts.vehicle); setText("object", counts.object);
    setText("confidence", Math.round(counts.confidence * 100) + "%");
    window.ROVER_AI_VISION_COUNTS = counts;
    window.dispatchEvent(new CustomEvent("defenx-ai-detection", { detail: counts }));
  }
  const zeroCounts = () => ({ human: 0, vehicle: 0, object: 0, unverified: 0, photo: 0, confidence: 0 });
  function clearAll() {
    objTracker = new core.Tracker(); screens = [];
    if (face()) face().reset();
    clearOverlay(); publish(zeroCounts());
  }
  function clearOverlay() { if (context) context.clearRect(0, 0, canvas.width, canvas.height); }

  function sourceReady(el) {
    if (!el) return false;
    // A remote WebRTC stream is not a valid live AI source while its sender
    // has paused/stopped the camera track.
    if (el.dataset?.defenxRemoteCamera === "1" && el.dataset.defenxCameraActive !== "1") return false;
    if (el.tagName === "VIDEO") {
      const tracks = el.srcObject && typeof el.srcObject.getVideoTracks === "function" ? el.srcObject.getVideoTracks() : [];
      const liveTrack = tracks.some(track => track.readyState === "live" && track.enabled);
      return el.dataset.defenxLiveStream === "1" && !el.paused && el.readyState >= 2 && el.videoWidth > 0 && el.videoHeight > 0 && (liveTrack || Boolean(el.currentSrc || el.src));
    }
    if (el.tagName === "IMG") return el.dataset.defenxLiveStream === "1" && el.complete && el.naturalWidth > 0 && el.naturalHeight > 0;
    return false;
  }
  const sourceSize = el => el.tagName === "VIDEO" ? { width: el.videoWidth, height: el.videoHeight } : { width: el.naturalWidth, height: el.naturalHeight };
  function checkReadable(el) {
    if (corsCheckedFor === el) return;
    const probe = document.createElement("canvas"); probe.width = probe.height = 1;
    const c = probe.getContext("2d", { willReadFrequently: true });
    c.drawImage(el, 0, 0, 1, 1); c.getImageData(0, 0, 1, 1);
    corsCheckedFor = el;
  }
  function frameToken(el) {
    if (el.tagName === "VIDEO") {
      const q = typeof el.getVideoPlaybackQuality === "function" ? el.getVideoPlaybackQuality() : null;
      return q && q.totalVideoFrames ? q.totalVideoFrames : el.currentTime;
    }
    return null; // MJPEG/image streams expose no frame counter
  }
  function frameFor(now) {
    if (cache.now === now && cache.value) return cache.value;
    const d = sourceSize(source), scale = Math.min(1, 640 / d.width);
    const w = Math.max(1, Math.round(d.width * scale)), h = Math.max(1, Math.round(d.height * scale));
    if (work.width !== w || work.height !== h) { work.width = w; work.height = h; }
    workCtx.drawImage(source, 0, 0, w, h);
    const id = workCtx.getImageData(0, 0, w, h);
    cache = { now, value: { img: { data: id.data, width: w, height: h }, scale } };
    return cache.value;
  }

  function loadScript(url, globalName) {
    if (window[globalName]) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = url; script.async = true; script.crossOrigin = "anonymous";
      script.onload = () => window[globalName] ? resolve() : reject(new Error("AI library did not initialise"));
      script.onerror = () => reject(new Error("Could not load " + globalName));
      document.head.appendChild(script);
    });
  }
  function isSoftwareWebGl() {
    try {
      const c = document.createElement("canvas");
      const gl = c.getContext("webgl") || c.getContext("experimental-webgl");
      if (!gl) return true;
      const ext = gl.getExtension("WEBGL_debug_renderer_info");
      const renderer = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || "") : "";
      return /swiftshader|llvmpipe|software|mesa offscreen|basic render/i.test(renderer);
    } catch (_) { return true; }
  }
  async function ensureModel() {
    if (model) return model;
    if (!modelPromise) {
      modelPromise = (async () => {
        setState("loading", "LOADING ON-DEVICE AI MODEL • FIRST USE");
        await loadScript(tfUrl, "tf");
        await loadScript(modelUrl, "cocoSsd");
        const tf = window.tf;
        await tf.ready();
        const softGl = isSoftwareWebGl();
        try {
          if (softGl || !(await tf.setBackend("webgl"))) await tf.setBackend("cpu");
        } catch (_) { await tf.setBackend("cpu"); }
        await tf.ready();
        if (softGl || (tf.getBackend && tf.getBackend() === "cpu")) minObjDelay = Math.max(OBJECT_DELAY, 4500);
        model = await window.cocoSsd.load({ base: "lite_mobilenet_v2" });
        return model;
      })();
    }
    try { return await modelPromise; } finally { modelPromise = null; }
  }

  function isSpoofed(box) { // picture cues around a face block "live" status
    const now = performance.now();
    for (const s of screens) {
      if (now - s.at < 3500 && core.area(s.bbox) > core.area(box) * 1.05 && core.containment(box, s.bbox) >= T.screenContainment) return "inside " + s.cls;
    }
    for (const tr of objTracker.tracks) {
      const v = tr.data.verdict;
      if (!v || !v.cue || now - tr.lastSeen > 3500) continue;
      if (core.area(tr.bbox) > core.area(box) * 0.95 && core.containment(box, tr.bbox) >= 0.6) return v.reasons[0] || "picture cue";
    }
    return null;
  }
  function evalVerdict(track, now) {
    const c = track.data.ctx, det = track.data.det;
    if (!c || !det) return null;
    const live = det.class === "person" && face() && face().liveFaceInside(det.bbox, now);
    const v = core.objectVerdict(det, Object.assign({}, c, { now, liveFace: !!live }));
    track.data.verdict = v;
    return v;
  }
  const offer = a => window.DEFENX_ALERTS && window.DEFENX_ALERTS.offer(a);

  async function runObjects(now) {
    const started = performance.now(), generation = sourceGeneration, active = source;
    const preds = await model.detect(active, 20, 0.4);
    objMs = performance.now() - started; stats.objectMs = objMs;
    if (!running || paused || active !== source || generation !== sourceGeneration) return;
    const dims = sourceSize(active), frame = frameFor(now);
    const dets = preds.map(p => ({ class: p.class, score: p.score, bbox: p.bbox }));
    screens = screens.filter(s => now - s.at < 3500)
      .concat(dets.filter(d => core.SCREEN_CLASSES.has(d.class) && d.score >= 0.35).map(d => ({ cls: d.class, bbox: d.bbox, at: now })));
    objTracker.update(dets, now);
    const pixelResults = await window.DEFENX_PIXEL_ANALYZER(frame, dets, core);
    if (!running || paused || active !== source || generation !== sourceGeneration) return;
    const pixelsByIndex = new Map(pixelResults.map(result => [result.index, result]));
    for (let index = 0; index < dets.length; index++) {
      const det = dets[index];
      const c = { frameArea: dims.width * dims.height, now, screen: core.screenContext(det, dets) };
      if (!c.screen && !core.SCREEN_CLASSES.has(det.class)) {
        const pixels = pixelsByIndex.get(index);
        if (pixels) { c.border = pixels.border; c.graphic = pixels.graphic; }
      }
      det.track.data.ctx = c; det.track.data.det = det;
    }
    failures = 0;
  }
  async function runFaces(now) {
    const f = face(), active = source, started = performance.now();
    try {
      await f.process({ source: active, now, frame: () => frameFor(now), isSpoofed });
      faceFails = 0;
    } catch (error) {
      if (/taint|cross.origin|securityerror/i.test(String(error && error.message || error))) throw error;
      if (++faceFails >= 3) faceBroken = true; // keep object detection alive if the face pipeline keeps failing
      return 1000;
    }
    stats.faceMs = f.stats.detectMs; stats.descriptorMs = f.stats.descriptorMs;
    return performance.now() - started;
  }

  const COLORS = {
    [STATUS.LIVE_HUMAN]: "#39e6a5", [STATUS.LIVE_VEHICLE]: "#54cfff", [STATUS.REAL_OBJECT]: "#b69cff",
    [STATUS.PHOTO]: "#ffb454", [STATUS.VIRTUAL]: "#ffb454", [STATUS.UNVERIFIED]: "#ffd75e",
    [STATUS.RECOGNIZED]: "#39e6a5", [STATUS.UNKNOWN]: "#ff5b65", [STATUS.NOT_CLEAR]: "#9aa7ad",
    [STATUS.SPOOF]: "#ff8a3d", [STATUS.AI_UNAVAILABLE]: "#9aa7ad", [STATUS.CAMERA_ERROR]: "#9aa7ad"
  };
  function label(x, y, lines, color) {
    context.font = "700 11px system-ui, sans-serif";
    const w = Math.max(...lines.map(l => context.measureText(l).width)) + 10, h = lines.length * 14 + 4;
    const top = Math.max(0, y - h - 1);
    context.fillStyle = color; context.fillRect(x, top, w, h);
    context.fillStyle = "#031018";
    lines.forEach((l, i) => context.fillText(l, x + 5, top + 12 + i * 14));
  }
  function render(now) {
    if (!source) return;
    const host = source.parentElement || viewport;
    if (canvas.parentElement !== host) { host.appendChild(canvas); cachedHostW = 0; cachedHostH = 0; }
    if (!cachedHostW || !cachedHostH) {
      const rect = host.getBoundingClientRect();
      cachedHostW = Math.max(1, Math.round(rect.width));
      cachedHostH = Math.max(1, Math.round(rect.height));
    }
    const vw = cachedHostW, vh = cachedHostH;
    if (canvas.width !== vw || canvas.height !== vh) { canvas.width = vw; canvas.height = vh; }
    context.clearRect(0, 0, vw, vh);
    const d = sourceSize(source);
    if (!d.width || !d.height) return zeroCounts();
    if (cachedSourceEl !== source) {
      cachedSourceEl = source;
      cachedSourceContain = getComputedStyle(source).objectFit === "contain";
    }
    const contain = cachedSourceContain;
    const scale = (contain ? Math.min : Math.max)(vw / d.width, vh / d.height);
    const ox = (vw - d.width * scale) / 2, oy = (vh - d.height * scale) / 2;
    const counts = zeroCounts();
    const syncDetections = [], syncFaces = [];
    let confSum = 0, confN = 0;
    const box = (b, color, dashed) => {
      const x = b[0] * scale + ox, y = b[1] * scale + oy;
      context.strokeStyle = color; context.lineWidth = 2; context.setLineDash(dashed ? [6, 4] : []);
      context.strokeRect(x, y, b[2] * scale, b[3] * scale); context.setLineDash([]);
      return [x, y];
    };
    for (const tr of objTracker.tracks) {
      if (now - tr.lastSeen > 1800) continue;
      const v = evalVerdict(tr, now);
      if (!v) continue;
      const det = tr.data.det, pct = Math.round(det.score * 100) + "%";
      syncDetections.push({ class_id: det.class === "person" ? 0 : -1, class_name: det.class, confidence: det.score,
        normalized_box: { x1: det.bbox[0] / d.width, y1: det.bbox[1] / d.height, x2: (det.bbox[0] + det.bbox[2]) / d.width, y2: (det.bbox[1] + det.bbox[3]) / d.height } });
      const color = COLORS[v.status] || COLORS[STATUS.UNVERIFIED];
      const [x, y] = box(det.bbox, color, v.status !== STATUS.LIVE_HUMAN && v.status !== STATUS.LIVE_VEHICLE && v.status !== STATUS.REAL_OBJECT);
      label(x, y, [det.class.toUpperCase() + " " + pct, v.status], color);
      if (v.status === STATUS.LIVE_HUMAN) { counts.human++; confSum += det.score; confN++; }
      else if (v.status === STATUS.LIVE_VEHICLE) { counts.vehicle++; confSum += det.score; confN++; }
      else if (v.status === STATUS.REAL_OBJECT) { counts.object++; confSum += det.score; confN++; }
      else if (v.status === STATUS.PHOTO || v.status === STATUS.VIRTUAL) counts.photo++;
      else counts.unverified++;
      const cfg = window.DEFENX_ALERTS && window.DEFENX_ALERTS.config();
      if (v.status === STATUS.LIVE_VEHICLE && cfg && cfg.vehicles)
        offer({ category: "vehicle_detected", trackId: "o" + tr.id, status: v.status, subject: det.class, confidence: det.score });
      if (v.status === STATUS.REAL_OBJECT && cfg && cfg.objects && cfg.objectClasses.includes(det.class))
        offer({ category: "object_detected", trackId: "o" + tr.id, status: v.status, subject: det.class, confidence: det.score });
    }
    const fr = face() ? face().faces : [], activeFaceIds = [];
    const pShort = { blink: "BLINK", mouth: "OPEN MOUTH", turn_left: "TURN LEFT", turn_right: "TURN RIGHT" };
    for (const f of fr) {
      if (now - f.at > 1500) continue;
      activeFaceIds.push(f.id);
      const matchStatus = !f.spoof && f.identity === STATUS.RECOGNIZED ? "recognized" : f.identity === STATUS.UNKNOWN ? "unknown" : "unverified";
      syncFaces.push({ match_status: matchStatus,
        normalized_box: { x1: f.bbox[0] / d.width, y1: f.bbox[1] / d.height, x2: (f.bbox[0] + f.bbox[2]) / d.width, y2: (f.bbox[1] + f.bbox[3]) / d.height } });
      const spoofed = f.identity === STATUS.SPOOF || f.label === "SPOOF SUSPECTED";
      const color = spoofed ? COLORS[STATUS.SPOOF] : f.spoof ? COLORS[STATUS.PHOTO] : COLORS[f.identity] || COLORS[STATUS.UNVERIFIED];
      const idLine = f.label ? (f.label === "REAL PERSON VERIFIED" && f.name ? f.label + " • " + f.name : f.label) : (spoofed ? STATUS.SPOOF : f.spoof ? STATUS.PHOTO : (f.identity === STATUS.RECOGNIZED ? STATUS.RECOGNIZED + " • " + f.name : f.identity));
      const lines = [idLine];
      if (f.event) {
        try { window.dispatchEvent(new CustomEvent("defenx-detection-recorded", { detail: { trackId: f.id, label: f.label || idLine, status: f.identity, event: f.event, subject: f.label === "REAL PERSON VERIFIED" ? f.name : null, confidence: f.identityConfidence || 0, spoofRisk: f.spoofRisk || 0, signals: f.signals || null, reasons: f.reasons || [], live: !!f.live, mask: f.mask } })); } catch (_) {}
      }
      if (!f.spoof && !spoofed && f.mask !== STATUS.NOT_CLEAR && f.identity !== STATUS.NOT_CLEAR && f.identity !== STATUS.AI_UNAVAILABLE && f.identity !== STATUS.CAMERA_ERROR) lines.push(f.mask);
      if (f.identity === STATUS.NOT_CLEAR && f.reasons && f.reasons.length) lines.push(f.reasons.slice(0, 2).join(", ").toUpperCase());
      else if (!f.live && !f.spoof && !spoofed && f.liveChallenge) lines.push("ACTION " + ((f.challengeStep || 0) + 1) + "/3: " + (pShort[f.liveChallenge] || "MOVE"));
      const [x, y] = box(f.bbox, color, f.identity !== STATUS.RECOGNIZED && f.identity !== STATUS.UNKNOWN);
      label(x, y, lines, color);
      const en = face() && face().enrolledCount ? face().enrolledCount() : 0;
      if (en > 0 && !f.spoof && !spoofed && f.live && f.identity === STATUS.UNKNOWN) {
        window.dispatchEvent(new CustomEvent("defenx-face-unknown-alert", { detail: { trackId: f.id, bbox: f.bbox, confidence: f.identityConfidence, mask: f.mask, enrolledCount: en } }));
      }
      for (const category of f.alerts) {
        if (category === "spoof_suspected" && spoofed) {
          offer({ category, trackId: "f" + f.id, live: false, confidence: Math.max(0.6, f.spoofRisk || 0.7), status: STATUS.SPOOF, subject: "SPOOF" });
          continue;
        }
        if (f.identity !== STATUS.UNKNOWN || !["unknown_person", "unknown_no_mask"].includes(category)) continue;
        const conf = category === "unknown_person" ? f.identityConfidence : Math.min(f.identityConfidence, f.maskConfidence);
        offer({
          category, trackId: "f" + f.id, live: true, confidence: conf,
          status: STATUS.UNKNOWN, subject: "UNKNOWN", mask: f.mask
        });
      }
    }
    window.dispatchEvent(new CustomEvent("defenx-face-alert-tick", { detail: { activeIds: activeFaceIds } }));
    counts.confidence = confN ? confSum / confN : 0;
    if (browserSync()) browserSync().publish({ width: d.width, height: d.height, detections: syncDetections, faces: syncFaces });
    return counts;
  }
  function describe(counts) {
    const parts = [];
    if (counts.human) parts.push(counts.human + " LIVE HUMAN");
    if (counts.vehicle) parts.push(counts.vehicle + " VEHICLE");
    if (counts.object) parts.push(counts.object + " OBJECT");
    if (counts.photo) parts.push(counts.photo + " PHOTO/SCREEN");
    if (counts.unverified) parts.push(counts.unverified + " UNVERIFIED");
    return parts.length ? "LIVE AI • " + parts.join(" • ") : "LIVE AI • SCANNING";
  }
  function refreshView(now) {
    const counts = render(now) || zeroCounts();
    publish(counts);
    const syncLabel = browserSync() ? browserSync().status() : "DISCONNECTED";
    const label = objectModelFailed ? "FACE AI ONLY • OBJECT MODEL UNAVAILABLE" : describe(counts);
    setState("active", label + " • " + syncLabel);
  }

  function schedule(delay) {
    if (timer) clearTimeout(timer);
    if (running && !paused) timer = window.setTimeout(tick, Math.max(20, delay));
  }
  function tick() {
    if (!running || paused || (browserSync() && !browserSync().owns())) return;
    if (document.hidden) return schedule(1200);
    if (!sourceReady(source)) { releaseVisionOwner(); clearAll(); setState("waiting", "WAITING FOR LIVE CAMERA FRAMES"); return schedule(900); }
    const now = performance.now();
    const token = frameToken(source);
    try {
      checkReadable(source);
    } catch (error) {
      const message = String(error && error.message || error);
      const cors = /taint|cross.origin|securityerror/i.test(message);
      if (!cors && ++failures < 3) return schedule(1000 * failures);
      running = false;
      clearAll();
      releaseVisionOwner();
      setState("error", cors ? "CAMERA CORS BLOCKS AI • ENABLE CAMERA CORS" : "AI DETECTION UNAVAILABLE • CHECK CAMERA / MODEL");
      return;
    }

    const f = face(), faceOn = !!(f && !faceBroken && f.active());
    const objOn = !!model && !(window.DEFENX_FACE_SECURITY && window.DEFENX_FACE_SECURITY.getConfig && window.DEFENX_FACE_SECURITY.getConfig().object_classification_enabled === false);
    const faceFresh = token === null || token !== lastFaceToken || now - lastFaceWorkAt >= 1200;
    const objFresh = token === null || token !== lastObjToken || now - lastObjWorkAt >= 2500;
    if (!faceFresh && !objFresh) { stats.skippedFrames++; return schedule(180); }
    const gen = sourceGeneration;

    // Face recognition runs off-thread in the OpenCV WASM worker, so never let slow
    // TF.js object detection block or starve live face recognition.
    if (faceOn && !faceBusy && now >= nextFace && faceFresh) {
      faceBusy = true;
      runFaces(now).then(ms => {
        if (gen !== sourceGeneration) return;
        nextFace = performance.now() + Math.max(FACE_DELAY, ms * 1.3);
        lastFaceToken = token;
        lastFaceWorkAt = now;
        stats.cycles++;
        failures = 0;
        if (running && !paused) refreshView(performance.now());
      }).catch(error => {
        if (gen !== sourceGeneration) return;
        const message = String(error && error.message || error);
        if (/taint|cross.origin|securityerror/i.test(message)) {
          running = false; clearAll(); releaseVisionOwner();
          setState("error", "CAMERA CORS BLOCKS AI • ENABLE CAMERA CORS");
        }
      }).finally(() => {
        faceBusy = false;
        if (running && !paused) schedule(25);
      });
    }

    if (objOn && !objBusy && now >= nextObj && objFresh) {
      objBusy = true;
      runObjects(now).then(() => {
        if (gen !== sourceGeneration) return;
        nextObj = performance.now() + Math.max(OBJECT_DELAY, objMs * 2);
        if (minObjDelay > OBJECT_DELAY || objMs > 900) nextObj = Math.max(nextObj, performance.now() + Math.max(minObjDelay, objMs * 3));
        lastObjToken = token;
        lastObjWorkAt = now;
        stats.cycles++;
        failures = 0;
        if (running && !paused) refreshView(performance.now());
      }).catch(error => {
        if (gen !== sourceGeneration) return;
        const message = String(error && error.message || error);
        if (/taint|cross.origin|securityerror/i.test(message)) {
          running = false; clearAll(); releaseVisionOwner();
          setState("error", "CAMERA CORS BLOCKS AI • ENABLE CAMERA CORS");
        } else {
          nextObj = performance.now() + 2500;
        }
      }).finally(() => {
        objBusy = false;
        if (running && !paused) schedule(40);
      });
    }

    const due = Math.min(
      faceOn && !faceBusy ? nextFace : Infinity,
      objOn && !objBusy ? nextObj : Infinity
    );
    schedule(Math.min(200, Math.max(40, due - performance.now())));
  }

  function claimVisionOwner() { return !browserSync() || browserSync().claim(); }
  function releaseVisionOwner() { if (browserSync()) browserSync().release(); }
  async function startDetection() {
    failures = 0;
    if (running) return;
    if (hostedSuppressed) return;
    if (!source || !sourceReady(source) || paused) { setState("waiting", "WAITING FOR LIVE CAMERA FRAMES"); return; }
    if (!claimVisionOwner()) { running = false; if (timer) clearTimeout(timer); setState("waiting", "CHECKING FOR ANOTHER ACTIVE SCANNER"); return; }
    try {
      checkReadable(source);
      // Mark running before dispatching defenx-camera-live so listeners can never recurse into startDetection.
      running = true;
      window.dispatchEvent(new Event("defenx-camera-live"));
      const f = face();
      if (f) f.boot();
      // Start frame analysis now; never block face recognition on the separate object model download.
      toggle.disabled = false;
      toggle.textContent = "PAUSE AI";
      nextFace = 0;
      nextObj = performance.now() + 5000;
      schedule(0);
      if (objBootTimer) clearTimeout(objBootTimer);
      // Let YuNet + SFace boot and deliver an immediate face verdict before loading
      // the heavier TF.js COCO-SSD object model on the main thread.
      objBootTimer = window.setTimeout(async () => {
        objBootTimer = 0;
        if (!running || paused || !sourceReady(source)) return;
        try { await ensureModel(); objectModelFailed = false; if (running && !paused) schedule(40); }
        catch (error) {
          if (/taint|cross.origin|securityerror/i.test(String(error && error.message || error))) {
            running = false; if (timer) clearTimeout(timer); releaseVisionOwner();
            setState("error", "CAMERA CORS BLOCKS AI • ENABLE CAMERA CORS");
            return;
          }
          objectModelFailed = true; // face analysis keeps running if COCO-SSD is unavailable
        }
      }, 4500);
    } catch (error) {
      running = false;
      if (timer) clearTimeout(timer);
      releaseVisionOwner();
      setState("error", /taint|cross.origin|securityerror/i.test(String(error && error.message || error))
        ? "CAMERA CORS BLOCKS AI • ENABLE CAMERA CORS" : "AI MODEL COULD NOT LOAD • CHECK INTERNET");
    }
  }
  function onSourceReady() { if (!paused) { setState("loading", "LIVE CAMERA FOUND • STARTING AI"); startDetection(); } }
  function onSourceError() {
    running = false; if (timer) clearTimeout(timer); if (objBootTimer) { clearTimeout(objBootTimer); objBootTimer = 0; }
    releaseVisionOwner(); clearAll(); setState("error", "CAMERA STREAM ERROR • AI PAUSED");
    offer({ category: "camera_failure", trackId: "camera", status: "CAMERA ERROR", confidence: 1, subject: "CAMERA" });
  }
  function findSource() {
    const element = document.getElementById("roverRealCamera");
    if (!element || element === source) return;
    source = element; sourceGeneration += 1; corsCheckedFor = null; lastFaceToken = null; lastObjToken = null; running = false; faceBusy = false; objBusy = false; faceFails = 0; faceBroken = false;
    if (timer) clearTimeout(timer);
    if (objBootTimer) { clearTimeout(objBootTimer); objBootTimer = 0; }
    clearAll();
    if (element.tagName === "IFRAME") { setState("unsupported", "EMBEDDED CAMERA • USE DIRECT MJPEG / VIDEO STREAM"); return; }
    if ((element.tagName !== "IMG" && element.tagName !== "VIDEO") || element.dataset.defenxLiveStream !== "1") { setState("waiting", "WAITING FOR LIVE CAMERA STREAM"); return; }
    element.addEventListener("load", onSourceReady);
    element.addEventListener("loadeddata", onSourceReady);
    element.addEventListener("playing", () => { if (!running && !paused && element === source) onSourceReady(); });
    element.addEventListener("error", onSourceError);
    if (sourceReady(element)) onSourceReady(); else setState("waiting", "WAITING FOR LIVE CAMERA FRAMES");
  }

  toggle.addEventListener("click", () => {
    if (bar.dataset.state === "error" && !paused) { setState("loading", "RETRYING AI VISION"); startDetection(); return; }
    paused = !paused;
    if (paused) {
      running = false; if (timer) clearTimeout(timer);
      releaseVisionOwner(); clearAll(); setState("paused", "AI PAUSED BY OPERATOR"); toggle.disabled = false;
    } else { setState("loading", "RESUMING AI VISION"); startDetection(); }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { releaseVisionOwner(); running = false; if (timer) clearTimeout(timer); }
    else if (!paused && sourceReady(source) && !running && (model || (face() && face().active()))) startDetection();
  });
  window.addEventListener("defenx-hosted-yolo-state",e=>{
    hostedSuppressed=!!e.detail?.active;
    if(hostedSuppressed){running=false;clearTimeout(timer);releaseVisionOwner();clearAll();setState("waiting","YOLO ACTIVE");}
    else if(!paused&&!document.hidden&&sourceReady(source))startDetection();
  });
  window.addEventListener("defenx-browser-vision-owner", event => {
    const detail = event.detail || {};
    if (detail.owned) { if (!paused && sourceReady(source)) startDetection(); return; }
    running = false; if (timer) clearTimeout(timer); clearAll();
    setState("waiting", detail.reason || "AI SCANNING ON ANOTHER AUTHENTICATED DEVICE");
  });
  window.addEventListener("defenx-face-ready", () => {
    nextFace = 0;
    lastFaceToken = null;
    if (running && !paused && !faceBusy) schedule(0);
    else if (!running && !paused && sourceReady(source)) startDetection();
  });
  window.addEventListener("defenx-camera-frames-ready", () => {
    findSource();
    if (!running && !paused && sourceReady(source)) startDetection();
  });
  window.addEventListener("resize", () => { cachedHostW = 0; cachedHostH = 0; if (running && source) render(performance.now()); }, { passive: true });
  window.addEventListener("pagehide", () => { running = false; if (timer) clearTimeout(timer); releaseVisionOwner(); });
  window.addEventListener("pageshow", () => { if (!paused && sourceReady(source) && !running) startDetection(); });

  if (demoMode) {
    setState("demo", "DEMO MODE • REAL AI DETECTION DISABLED");
    toggle.hidden = true;
    publish(zeroCounts());
    return;
  }
  const observer = new MutationObserver(findSource);
  observer.observe(viewport, { childList: true });
  findSource();
  setState("waiting", "WAITING FOR AUTHENTICATED ROVER CAMERA");
})();
