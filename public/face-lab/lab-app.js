// DEFENX Face Lab — Standalone interactive test controller.
// Runs the upgraded 320px-detect / 640px-align SFace worker + fast 10 FPS MediaPipe 478-pt
// inner-lip liveness + beard-tolerant mask detection + live threshold calibration.

import { FACE_CONFIG as PROD_CFG } from "/arcface/face-model-config.js?v=20261206-sface-01";
import {
  LAB_DEFAULTS,
  LabTrackManager,
  LabUnknownAlertGate,
  quantize128,
  dequantize128,
  matchProfile,
  labMaskAnalysis,
} from "./lab-core.js?v=20261206-lab-07";

// MediaPipe/TFLite WASM writes C++ INFO stderr lines through console.error;
// downgrade those known non-error informational lines while keeping real errors intact.
(() => {
  const origError = console.error.bind(console);
  console.error = (...args) => {
    const joined = args.map((a) => (typeof a === "string" ? a : "")).join(" ");
    if (
      /INFO:\s*Created TensorFlow Lite XNNPACK delegate/i.test(joined) ||
      /^\s*INFO:\s*Replacing\b/i.test(joined) ||
      /\[ WARN:\d+@/.test(joined)
    ) {
      console.info(...args);
      return;
    }
    origError(...args);
  };
})();

const $ = (id) => document.getElementById(id);

const els = {
  cameraToggleBtn: $("cameraToggleBtn"),
  flipCameraBtn: $("flipCameraBtn"),
  mirrorBtn: $("mirrorBtn"),
  alertSoundBtn: $("alertSoundBtn"),
  testAlarmBtn: $("testAlarmBtn"),
  resetLivenessBtn: $("resetLivenessBtn"),
  probeUploadBtn: $("probeUploadBtn"),
  probeFileInput: $("probeFileInput"),
  clearProbeBtn: $("clearProbeBtn"),
  liveVideo: $("liveVideo"),
  probeImage: $("probeImage"),
  overlayCanvas: $("overlayCanvas"),
  stageWrap: $("stageWrap"),
  stageEmpty: $("stageEmpty"),
  stageBanner: $("stageBanner"),
  stageBannerText: $("stageBannerText"),
  stageBannerSub: $("stageBannerSub"),
  engineStatusText: $("engineStatusText"),
  enrolledSummary: $("enrolledSummary"),
  facesCountText: $("facesCountText"),
  latencySummary: $("latencySummary"),
  verdictLabel: $("verdictLabel"),
  verdictSub: $("verdictSub"),
  mCosine: $("mCosine"),
  mMargin: $("mMargin"),
  mMask: $("mMask"),
  mMaskFeat: $("mMaskFeat"),
  mEar: $("mEar"),
  mMar: $("mMar"),
  mYaw: $("mYaw"),
  mFrames: $("mFrames"),
  thresholdSlider: $("thresholdSlider"),
  thresholdVal: $("thresholdVal"),
  enrollName: $("enrollName"),
  enrollFiles: $("enrollFiles"),
  enrollPhotoBtn: $("enrollPhotoBtn"),
  enrollCameraBtn: $("enrollCameraBtn"),
  enrollFeedback: $("enrollFeedback"),
  profileList: $("profileList"),
  clearAllProfilesBtn: $("clearAllProfilesBtn"),
  unknownAlertPopup: $("unknownAlertPopup"),
  unknownAlertTime: $("unknownAlertTime"),
  unknownAlertThumb: $("unknownAlertThumb"),
  unknownAlertDetail: $("unknownAlertDetail"),
  unknownAlertMeta: $("unknownAlertMeta"),
  unknownAlertMuteBtn: $("unknownAlertMuteBtn"),
  unknownAlertDismissBtn: $("unknownAlertDismissBtn"),
};

const state = {
  worker: null,
  workerReady: false,
  modelVersion: "sface-2021dec-int8",
  seq: 0,
  pending: new Map(),
  mp: null,
  mpReady: false,
  mpLastTs: 0,
  profiles: [], // [{ id, name, thumb, descriptors: int8[][], vectors: Float32Array[] }]
  stream: null,
  facingMode: "user",
  mirrored: true,
  running: false,
  startingCamera: false,
  busy: false,
  probeActive: false,
  probeObjectUrl: null,
  livenessMode: LAB_DEFAULTS.livenessMode,
  matchThreshold: LAB_DEFAULTS.matchThreshold,
  tracker: new LabTrackManager({ livenessMode: LAB_DEFAULTS.livenessMode }),
  alertGate: new LabUnknownAlertGate({ cooldownMs: 5000 }),
  alertSoundEnabled: true,
  audioCtx: null,
  alarmAudio: null,
  audioUnlocked: false,
  stats: { frames: 0, stale: 0, detectMs: 0, embedMs: 0, totalMs: 0, unknownAlerts: 0, soundAlerts: 0 },
  lastRenderedFaces: [],
  loopTimer: 0,
  livenessTimer: 0,
  lastEmbedAt: 0,
  lastMaskAt: 0,
};

const grabCanvas = document.createElement("canvas");
const grabCtx = grabCanvas.getContext("2d", { willReadFrequently: true });
const workCanvas = document.createElement("canvas");
const workCtx = workCanvas.getContext("2d", { willReadFrequently: true });

/* ---------------- Unknown Person Alert Popup & Loud Dual-Engine Alarm ---------------- */
function buildAlarmWavUrl() {
  // Synthesize a loud, clear 1.25s 4-pulse security siren (960Hz / 720Hz) as 16-bit PCM WAV
  const sampleRate = 22050;
  const durationSec = 1.24;
  const numSamples = Math.floor(sampleRate * durationSec);
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);
  const writeStr = (off, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, numSamples * 2, true);

  const pulses = [
    { start: 0.0, end: 0.24, f1: 960, f2: 1440 },
    { start: 0.30, end: 0.54, f1: 720, f2: 1080 },
    { start: 0.62, end: 0.86, f1: 960, f2: 1440 },
    { start: 0.92, end: 1.20, f1: 720, f2: 1080 },
  ];
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    let sample = 0;
    for (const p of pulses) {
      if (t >= p.start && t <= p.end) {
        const local = t - p.start;
        const len = p.end - p.start;
        const attack = Math.min(1, local / 0.012);
        const release = Math.min(1, (len - local) / 0.025);
        const env = attack * release;
        const s1 = Math.sin(2 * Math.PI * p.f1 * t);
        const s2 = Math.sin(2 * Math.PI * p.f2 * t);
        const sq = Math.sign(s1) * 0.25;
        sample = env * 0.78 * (0.55 * s1 + 0.25 * s2 + sq);
        break;
      }
    }
    const clamped = Math.max(-1, Math.min(1, sample));
    view.setInt16(44 + i * 2, Math.round(clamped * 32767), true);
  }
  return URL.createObjectURL(new Blob([buffer], { type: "audio/wav" }));
}

function ensureAlarmAudio() {
  if (!state.alarmAudio) {
    try {
      const audio = new Audio(buildAlarmWavUrl());
      audio.preload = "auto";
      audio.volume = 1.0;
      state.alarmAudio = audio;
    } catch (_) {
      state.alarmAudio = null;
    }
  }
  return state.alarmAudio;
}

function unlockAlertAudio() {
  ensureAlarmAudio();
  try {
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    if (AudioCtor) {
      if (!state.audioCtx) state.audioCtx = new AudioCtor();
      if (state.audioCtx.state === "suspended") {
        state.audioCtx.resume().catch(() => {});
      }
    }
  } catch (_) {}
  state.audioUnlocked = true;
}

async function playWebAudioFallback() {
  try {
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtor) return false;
    if (!state.audioCtx) state.audioCtx = new AudioCtor();
    const ctx = state.audioCtx;
    if (ctx.state === "suspended") {
      await ctx.resume();
    }
    if (ctx.state !== "running") return false;
    const now = ctx.currentTime + 0.02;
    const notes = [
      { freq: 960, start: 0.0, dur: 0.22 },
      { freq: 720, start: 0.28, dur: 0.22 },
      { freq: 960, start: 0.58, dur: 0.22 },
      { freq: 720, start: 0.86, dur: 0.26 },
    ];
    for (const n of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(n.freq, now + n.start);
      gain.gain.setValueAtTime(0.001, now + n.start);
      gain.gain.exponentialRampToValueAtTime(0.55, now + n.start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.001, now + n.start + n.dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + n.start);
      osc.stop(now + n.start + n.dur + 0.03);
    }
    return true;
  } catch (_) {
    return false;
  }
}

async function playUnknownAlertSound({ force = false } = {}) {
  if (!force && !state.alertSoundEnabled) return false;
  // Primary path: synthesized 16-bit PCM WAV via HTMLAudioElement (most reliable in iframes & mobile)
  const audio = ensureAlarmAudio();
  if (audio) {
    try {
      audio.pause();
      audio.currentTime = 0;
      audio.volume = 1.0;
      await audio.play();
      state.stats.soundAlerts++;
      return true;
    } catch (_) {
      // Fall through to Web Audio API below
    }
  }
  const ok = await playWebAudioFallback();
  if (ok) {
    state.stats.soundAlerts++;
    return true;
  }
  if (els.unknownAlertMeta && !els.unknownAlertPopup?.hidden) {
    els.unknownAlertMeta.textContent += " · Click Test Alarm to enable browser audio";
  }
  return false;
}

function syncAlertSoundUI() {
  const on = state.alertSoundEnabled;
  if (els.alertSoundBtn) {
    els.alertSoundBtn.setAttribute("aria-pressed", String(on));
    els.alertSoundBtn.textContent = on ? "Alert Sound: On" : "Alert Sound: Off";
  }
  if (els.unknownAlertMuteBtn) {
    els.unknownAlertMuteBtn.textContent = on ? "Mute Sound" : "Unmute Sound";
  }
}

function dismissUnknownAlert() {
  if (els.unknownAlertPopup) els.unknownAlertPopup.hidden = true;
  if (state.alarmAudio) {
    try {
      state.alarmAudio.pause();
      state.alarmAudio.currentTime = 0;
    } catch (_) {}
  }
}

function triggerUnknownAlert(face, source) {
  state.stats.unknownAlerts++;
  if (els.unknownAlertTime) {
    els.unknownAlertTime.textContent = new Date().toLocaleTimeString();
  }
  if (els.unknownAlertDetail) {
    els.unknownAlertDetail.textContent =
      `Unrecognized face detected (${state.profiles.length} enrolled profile${state.profiles.length === 1 ? "" : "s"} checked).`;
  }
  if (els.unknownAlertMeta) {
    const simStr = face.sim !== null ? face.sim.toFixed(3) : "--";
    els.unknownAlertMeta.textContent = `Best cosine ${simStr} · threshold ${state.matchThreshold.toFixed(3)}`;
  }
  if (els.unknownAlertThumb && source && face.box) {
    try {
      const thumbUrl = makeThumbDataUrl(source, face.box);
      if (thumbUrl) {
        els.unknownAlertThumb.src = thumbUrl;
        els.unknownAlertThumb.hidden = false;
      } else {
        els.unknownAlertThumb.hidden = true;
      }
    } catch (_) {
      els.unknownAlertThumb.hidden = true;
    }
  }
  syncAlertSoundUI();
  if (els.unknownAlertPopup) {
    els.unknownAlertPopup.hidden = false;
  }
  if (els.stageWrap) {
    els.stageWrap.classList.remove("alert-flash");
    void els.stageWrap.offsetWidth;
    els.stageWrap.classList.add("alert-flash");
  }
  void playUnknownAlertSound();
}

/* ---------------- Worker Bridge ---------------- */
function bootWorker() {
  return new Promise((resolve, reject) => {
    const w = new Worker("/face-lab/lab-worker.js?v=20261206-lab-07", { type: "module" });
    state.worker = w;
    w.onmessage = (ev) => {
      const m = ev.data || {};
      if (m.type === "ready") {
        state.workerReady = true;
        state.modelVersion = m.version || state.modelVersion;
        resolve(m);
        return;
      }
      const p = state.pending.get(m.id);
      if (!p) {
        if (m.type === "error") reject(new Error(m.message || "worker_init_failed"));
        return;
      }
      state.pending.delete(m.id);
      clearTimeout(p.timer);
      p.resolve(m);
    };
    w.onerror = (err) => reject(new Error(err?.message || "worker_crashed"));
    w.postMessage({ type: "init" });
  });
}

function callWorker(type, bitmap, opts = {}) {
  return new Promise((resolve) => {
    const id = ++state.seq;
    const timer = setTimeout(() => {
      state.pending.delete(id);
      resolve({ type: "error", message: "timeout" });
    }, 12000);
    state.pending.set(id, { resolve, timer });
    state.worker.postMessage({ type, id, bitmap, opts }, [bitmap]);
  });
}

async function bootMediaPipe() {
  const cfg = PROD_CFG.liveness.mediapipe;
  const vision = await import(cfg.module);
  const fileset = await vision.FilesetResolver.forVisionTasks(cfg.wasmBase);
  const resp = await fetch(cfg.modelUrl, { cache: "force-cache" });
  if (!resp.ok) throw new Error("mediapipe_model_missing");
  const modelAssetBuffer = new Uint8Array(await resp.arrayBuffer());
  const options = {
    baseOptions: { modelAssetBuffer, delegate: "GPU" },
    runningMode: "VIDEO",
    numFaces: 3,
  };
  try {
    state.mp = await vision.FaceLandmarker.createFromOptions(fileset, options);
  } catch (_) {
    state.mp = await vision.FaceLandmarker.createFromOptions(fileset, {
      ...options,
      baseOptions: { modelAssetBuffer, delegate: "CPU" },
    });
  }
  state.mpReady = true;
}

function detectAllMediaPipe478(source, now) {
  if (!state.mpReady || !state.mp) return [];
  const W = source.videoWidth || source.naturalWidth || source.width;
  const H = source.videoHeight || source.naturalHeight || source.height;
  if (!W || !H) return [];
  const ts = Math.max(state.mpLastTs + 1, Math.round(now));
  state.mpLastTs = ts;
  let res;
  try {
    res = state.mp.detectForVideo(source, ts);
  } catch (_) {
    return [];
  }
  return (res?.faceLandmarks || []).map((lm) => lm.map((p) => [p.x * W, p.y * H]));
}

function matchLandmarksToBox(allMeshes, boxXYXY) {
  if (!allMeshes.length) return null;
  let best = null, bestIou = 0.12;
  for (const pts of allMeshes) {
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    for (const [x, y] of pts) {
      if (x < x1) x1 = x;
      if (y < y1) y1 = y;
      if (x > x2) x2 = x;
      if (y > y2) y2 = y;
    }
    const iw = Math.max(0, Math.min(x2, boxXYXY[2]) - Math.max(x1, boxXYXY[0]));
    const ih = Math.max(0, Math.min(y2, boxXYXY[3]) - Math.max(y1, boxXYXY[1]));
    const inter = iw * ih;
    const union = (x2 - x1) * (y2 - y1) + (boxXYXY[2] - boxXYXY[0]) * (boxXYXY[3] - boxXYXY[1]) - inter;
    const iou = union > 0 ? inter / union : 0;
    if (iou > bestIou) {
      bestIou = iou;
      best = pts;
    }
  }
  return best;
}

/* ---------------- Sandbox Profile Persistence ---------------- */
async function loadProfiles() {
  try {
    const res = await fetch("/api/face-lab/enrollments", { cache: "no-store", credentials: "same-origin" });
    if (res.status === 401) {
      window.location.replace("/login.html");
      return;
    }
    if (!res.ok) return;
    const data = await res.json();
    if (data.ok && Array.isArray(data.enrollments)) {
      state.profiles = data.enrollments.map((p) => ({
        ...p,
        vectors: (p.descriptors || []).map(dequantize128),
      }));
      renderProfiles();
    }
  } catch (_) {}
}

function renderProfiles() {
  const n = state.profiles.length;
  els.enrolledSummary.textContent = `${n} enrolled`;
  els.clearAllProfilesBtn.hidden = n === 0;

  if (!n) {
    els.profileList.innerHTML =
      '<div class="empty-state">No profiles enrolled yet. Add a photo or capture from your live camera above.</div>';
    return;
  }

  els.profileList.innerHTML = "";
  for (const p of state.profiles) {
    const row = document.createElement("div");
    row.className = "profile-row";

    const left = document.createElement("div");
    left.className = "profile-left";

    const img = document.createElement("img");
    img.className = "profile-thumb";
    img.src = typeof p.thumb === "string" && p.thumb.startsWith("data:image/jpeg;base64,") ? p.thumb : "";
    img.alt = `${p.name} reference`;
    img.referrerPolicy = "no-referrer";

    const info = document.createElement("div");
    info.className = "profile-info";

    const nameEl = document.createElement("div");
    nameEl.className = "profile-name";
    nameEl.textContent = p.name;

    const metaEl = document.createElement("div");
    metaEl.className = "profile-meta mono";
    metaEl.textContent = `${(p.descriptors || []).length} SFace template(s)`;

    info.append(nameEl, metaEl);
    left.append(img, info);

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn btn-sm";
    delBtn.textContent = "Remove";
    delBtn.setAttribute("aria-label", `Remove ${p.name}`);
    delBtn.addEventListener("click", () => deleteProfile(p.id));

    row.append(left, delBtn);
    els.profileList.appendChild(row);
  }
}

async function deleteProfile(id) {
  try {
    const res = await fetch(`/api/face-lab/enrollments/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.profiles = state.profiles.filter((p) => p.id !== id);
    state.tracker.reset();
    renderProfiles();
    setFeedback("Profile removed.", false);
    if (state.probeActive && els.probeImage.naturalWidth) {
      await analyzeSourceOnce(els.probeImage, { isProbe: true });
    }
  } catch (err) {
    setFeedback(`Could not remove profile (${err.message || "error"}).`, true);
  }
}

function setFeedback(text, isError) {
  els.enrollFeedback.textContent = text;
  els.enrollFeedback.className = "feedback " + (isError ? "err" : text ? "ok" : "");
}

function showStageError(title, detail) {
  els.stageBanner.className = "stage-scrim-prompt unknown";
  els.stageBannerText.textContent = title;
  els.stageBannerSub.textContent = detail || "";
}

function loadImageFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Could not read image file."));
    };
    img.src = url;
  });
}

function makeThumbDataUrl(canvas, box) {
  const bw = box[2] - box[0];
  const bh = box[3] - box[1];
  const side = Math.max(bw, bh) * 1.45;
  const sx = Math.max(0, box[0] + bw / 2 - side / 2);
  const sy = Math.max(0, box[1] + bh / 2 - side / 2);
  const sw = Math.min(canvas.width - sx, side);
  const sh = Math.min(canvas.height - sy, side);
  const c = document.createElement("canvas");
  c.width = c.height = 112;
  c.getContext("2d").drawImage(canvas, sx, sy, sw, sh, 0, 0, 112, 112);
  return c.toDataURL("image/jpeg", 0.65);
}

async function enrollSources(canvases) {
  const name = (els.enrollName.value || "").trim();
  if (!name) {
    els.enrollName.focus();
    return setFeedback("Enter a person name first.", true);
  }
  if (!state.workerReady) return setFeedback("Wait for face models to finish loading.", true);
  if (!canvases.length || canvases.length > 3) return setFeedback("Provide 1 to 3 clear front-facing images.", true);

  els.enrollPhotoBtn.disabled = true;
  els.enrollCameraBtn.disabled = true;
  try {
    const descriptors = [];
    let thumb = null;
    for (let i = 0; i < canvases.length; i++) {
      setFeedback(`Extracting SFace template ${i + 1} of ${canvases.length}…`, false);
      const bmp = await createImageBitmap(canvases[i]);
      const res = await callWorker("embedImage", bmp);
      if (res.status !== "OK" || !res.embedding) {
        const why = (res.reasons || [res.status || "failed"]).join(", ");
        throw new Error(`Image ${i + 1} rejected: ${why}`);
      }
      descriptors.push(quantize128(res.embedding));
      if (!thumb) thumb = makeThumbDataUrl(canvases[i], res.box);
    }

    const resp = await fetch("/api/face-lab/enrollments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name,
        thumb,
        modelVersion: state.modelVersion,
        descriptors,
      }),
    });
    let data = null;
    try { data = await resp.json(); } catch (_) {}
    if (!resp.ok || !data?.ok) {
      throw new Error(data?.error || `Save failed (HTTP ${resp.status})`);
    }

    els.enrollName.value = "";
    els.enrollFiles.value = "";
    state.tracker.reset();
    state.lastEmbedAt = 0;
    await loadProfiles();
    setFeedback(`Enrolled ${name} (${descriptors.length} SFace template${descriptors.length > 1 ? "s" : ""}).`, false);

    // Re-evaluate currently displayed probe photo immediately so verdict updates right away
    if (state.probeActive && els.probeImage.naturalWidth) {
      await analyzeSourceOnce(els.probeImage, { isProbe: true });
    }
  } catch (err) {
    setFeedback(err.message || "Enrollment failed.", true);
  } finally {
    els.enrollPhotoBtn.disabled = false;
    els.enrollCameraBtn.disabled = !state.running;
  }
}

/* ---------------- Camera Control ---------------- */
async function requestCameraStream(facingMode) {
  const attempts = [
    { video: { facingMode: { ideal: facingMode }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false },
    { video: { width: { ideal: 640 }, height: { ideal: 480 } }, audio: false },
    { video: true, audio: false },
  ];
  let lastErr = null;
  for (const constraints of attempts) {
    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      lastErr = err;
      const name = err?.name || "";
      // Stop immediately on explicit permission/security/hardware-busy errors
      if (["NotAllowedError", "PermissionDeniedError", "SecurityError", "NotReadableError"].includes(name)) {
        throw err;
      }
    }
  }
  throw lastErr || new Error("Unable to access camera");
}

function showCameraFailure(err) {
  const name = err?.name || "";
  const inIframe = (() => {
    try { return window.self !== window.top; } catch (_) { return true; }
  })();
  let title = "Camera could not start";
  let detail = err?.message || "Permission denied or camera unavailable";

  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
    title = inIframe ? "Camera blocked in embedded preview" : "Camera permission denied";
    detail = inIframe
      ? "Allow camera access for this preview, or open directly in a full browser tab"
      : "Click the camera icon in your browser address bar to allow access, then retry";
  } else if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    title = "No camera found";
    detail = "Connect a webcam or test immediately using Upload Test Photo below";
  } else if (name === "NotReadableError" || name === "TrackStartError") {
    title = "Camera is busy";
    detail = "Close any other tab or app using your webcam, then click Start Camera";
  }

  els.stageBanner.className = "stage-scrim-prompt unknown";
  els.stageBannerText.textContent = title;
  els.stageBannerSub.textContent = "";
  const msgSpan = document.createElement("span");
  msgSpan.textContent = detail;
  els.stageBannerSub.appendChild(msgSpan);
  if (inIframe && (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError" || !navigator.mediaDevices)) {
    els.stageBannerSub.appendChild(document.createTextNode(" · "));
    const link = document.createElement("a");
    link.href = window.location.href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "Open in new tab";
    els.stageBannerSub.appendChild(link);
  }
  setFeedback(`${title}: ${detail}`, true);
}

async function startCamera() {
  if (state.startingCamera) return;
  clearProbe(false);
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
    showCameraFailure({ name: "SecurityError", message: "Browser camera API unavailable in this context" });
    return;
  }

  state.startingCamera = true;
  els.cameraToggleBtn.disabled = true;
  els.cameraToggleBtn.textContent = "Starting…";
  els.stageBanner.className = "stage-scrim-prompt";
  els.stageBannerText.textContent = "Requesting camera access…";
  els.stageBannerSub.textContent = "Approve the browser camera prompt if asked";

  try {
    if (state.stream) stopTracks();
    const stream = await requestCameraStream(state.facingMode);
    state.stream = stream;

    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack) {
      videoTrack.onended = () => {
        if (!state.running) return;
        stopCamera();
        showStageError("Camera disconnected", "Click Start Camera to reconnect");
      };
    }

    els.liveVideo.muted = true;
    els.liveVideo.playsInline = true;
    els.liveVideo.srcObject = stream;
    els.liveVideo.hidden = false;
    els.stageEmpty.hidden = true;

    if (els.liveVideo.readyState < 1) {
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          els.liveVideo.removeEventListener("loadedmetadata", done);
          resolve();
        };
        const timer = setTimeout(done, 2500);
        els.liveVideo.addEventListener("loadedmetadata", done, { once: true });
      });
    }
    await els.liveVideo.play();
    hideBanner();

    state.running = true;
    state.tracker.reset();
    state.lastEmbedAt = 0;
    state.lastMaskAt = 0;
    els.cameraToggleBtn.textContent = "Stop Camera";
    els.cameraToggleBtn.classList.remove("btn-primary");
    els.cameraToggleBtn.classList.add("btn-danger");
    els.flipCameraBtn.disabled = false;
    els.enrollCameraBtn.disabled = false;
    setFeedback("", false);
    scheduleLoop(30);
    scheduleLivenessLoop(80);
  } catch (err) {
    stopTracks();
    els.liveVideo.srcObject = null;
    els.liveVideo.hidden = true;
    if (!state.probeActive) els.stageEmpty.hidden = false;
    els.cameraToggleBtn.textContent = "Start Camera";
    els.cameraToggleBtn.classList.remove("btn-danger");
    els.cameraToggleBtn.classList.add("btn-primary");
    showCameraFailure(err);
  } finally {
    state.startingCamera = false;
    els.cameraToggleBtn.disabled = false;
  }
}

function stopTracks() {
  if (!state.stream) return;
  for (const t of state.stream.getTracks()) t.stop();
  state.stream = null;
}

function stopCamera() {
  state.running = false;
  clearTimeout(state.loopTimer);
  clearTimeout(state.livenessTimer);
  stopTracks();
  els.liveVideo.srcObject = null;
  els.liveVideo.hidden = true;
  els.flipCameraBtn.disabled = true;
  els.enrollCameraBtn.disabled = true;
  els.cameraToggleBtn.textContent = "Start Camera";
  els.cameraToggleBtn.classList.remove("btn-danger");
  els.cameraToggleBtn.classList.add("btn-primary");
  if (!state.probeActive) {
    els.stageEmpty.hidden = false;
    clearOverlay();
    hideBanner();
    resetReadout();
  }
}

/* ---------------- Core Analysis Loop (Live & Photo Probe) ---------------- */
function grabSourceImageData(source, maxW = 640) {
  const sw = source.videoWidth || source.naturalWidth || source.width;
  const sh = source.videoHeight || source.naturalHeight || source.height;
  const scale = Math.min(1, maxW / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * scale));
  const h = Math.max(1, Math.round(sh * scale));
  if (workCanvas.width !== w || workCanvas.height !== h) {
    workCanvas.width = w;
    workCanvas.height = h;
  }
  workCtx.drawImage(source, 0, 0, w, h);
  return { img: workCtx.getImageData(0, 0, w, h), scale };
}

function computeDisplayFace(tr, now, isProbe = false) {
  const liveOk = isProbe ? false : tr.liveness.isVerified(now);
  const prompt = isProbe ? "Static image (no live check)" : tr.liveness.promptText();
  const match = tr.confirmed || tr.lastMatch;

  let verdict = "VERIFICATION REQUIRED";
  let tone = "warn";
  let name = null;
  let sim = match?.similarity ?? null;
  let margin = match?.margin ?? null;

  const confirmedUnknown = Boolean(
    !isProbe && liveOk && state.profiles.length > 0 && tr.confirmed?.state === "UNKNOWN"
  );

  if (!tr.quality.clear && !match) {
    verdict = "VERIFICATION REQUIRED";
    tone = "idle";
  } else if (!state.profiles.length) {
    verdict = "VERIFICATION REQUIRED";
    tone = "idle";
  } else if (match?.state === "RECOGNIZED") {
    name = match.name;
    if (liveOk) {
      verdict = `REAL PERSON VERIFIED · ${match.name}`;
      tone = "ok";
    } else {
      verdict = isProbe ? `VERIFICATION REQUIRED (${match.name}? static)` : `VERIFICATION REQUIRED (${match.name}?)`;
      tone = "warn";
    }
  } else if (confirmedUnknown) {
    verdict = "UNKNOWN PERSON";
    tone = "bad";
  } else if (match?.state === "UNKNOWN") {
    verdict = isProbe ? "VERIFICATION REQUIRED (static photo)" : "VERIFICATION REQUIRED";
    tone = "warn";
  } else if (match?.state === "UNCERTAIN") {
    verdict = match.possible ? `VERIFICATION REQUIRED (${match.possible}?)` : "VERIFICATION REQUIRED";
    tone = "warn";
  }

  return {
    id: tr.id,
    box: tr.box,
    verdict,
    tone,
    confirmedUnknown,
    name,
    sim,
    margin,
    liveOk,
    prompt: confirmedUnknown ? null : prompt,
    mask: tr.mask,
    quality: tr.quality,
    livenessDiag: tr.livenessDiag,
    at: now,
  };
}

function refreshLiveVisuals(source, now, isProbe = false) {
  const activeTracks = state.tracker.tracks.filter((t) => now - t.lastSeen <= LAB_DEFAULTS.overlayHoldMs);
  const displayFaces = activeTracks.map((tr) => computeDisplayFace(tr, now, isProbe));
  state.lastRenderedFaces = displayFaces;
  renderOverlay(source, displayFaces, !isProbe && state.mirrored);
  updateReadout(displayFaces);

  const alertFace = state.alertGate.evaluate(displayFaces, {
    enrolledCount: state.profiles.length,
    now,
    isProbe,
  });
  if (alertFace) {
    triggerUnknownAlert(alertFace, source);
  } else if (isProbe && displayFaces.some((f) => f.tone === "ok")) {
    dismissUnknownAlert();
  }
}

// Fast 10 FPS MediaPipe loop on live video so 150ms blinks & mouth opens never get missed
function scheduleLivenessLoop(delay) {
  clearTimeout(state.livenessTimer);
  if (!state.running) return;
  state.livenessTimer = setTimeout(runLivenessTick, delay);
}

function runLivenessTick() {
  if (!state.running) return;
  const now = performance.now();
  if (
    state.mpReady &&
    els.liveVideo.readyState >= 2 &&
    els.liveVideo.videoWidth > 0 &&
    state.tracker.tracks.length > 0
  ) {
    const meshes = detectAllMediaPipe478(els.liveVideo, now);
    if (meshes.length) {
      const needMask = now - state.lastMaskAt >= 500;
      const frameImg = needMask ? grabSourceImageData(els.liveVideo, 480) : null;
      if (needMask) state.lastMaskAt = now;
      for (const tr of state.tracker.tracks) {
        const pts478 = matchLandmarksToBox(meshes, tr.box);
        if (!pts478) continue;
        tr.livenessDiag = tr.liveness.update(pts478, now, { mirrored: state.mirrored });
        if (frameImg) {
          const sc = frameImg.scale;
          const scaledPts = pts478.map(([x, y]) => [x * sc, y * sc]);
          const maskRes = labMaskAnalysis(
            { data: frameImg.img.data, width: frameImg.img.width, height: frameImg.img.height },
            scaledPts
          );
          state.tracker.recordMask(tr, maskRes);
        }
      }
      refreshLiveVisuals(els.liveVideo, now, false);
    }
  }
  scheduleLivenessLoop(90);
}

async function analyzeSourceOnce(source, { isProbe = false } = {}) {
  if (!state.workerReady) return;
  const sw = source.videoWidth || source.naturalWidth || source.width;
  const sh = source.videoHeight || source.naturalHeight || source.height;
  if (!sw || !sh) return;

  const k = Math.min(1, LAB_DEFAULTS.frameMaxSide / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * k));
  const h = Math.max(1, Math.round(sh * k));
  if (grabCanvas.width !== w || grabCanvas.height !== h) {
    grabCanvas.width = w;
    grabCanvas.height = h;
  }
  grabCtx.drawImage(source, 0, 0, w, h);

  const started = performance.now();
  const needEmbed =
    isProbe ||
    state.tracker.tracks.length === 0 ||
    state.tracker.tracks.some((t) => !t.confirmed) ||
    started - state.lastEmbedAt >= 1200;

  const bitmap = await createImageBitmap(grabCanvas);
  const res = await callWorker("analyze", bitmap, {
    detMaxSide: isProbe ? 480 : LAB_DEFAULTS.detMaxSide,
    embed: needEmbed,
    forceEmbed: isProbe,
  });

  if (res.type !== "analysis") return;
  const elapsed = performance.now() - started;
  if (!isProbe && elapsed > LAB_DEFAULTS.maxAnalysisAgeMs) {
    state.stats.stale++;
    updatePerfCounters();
    return;
  }

  state.stats.frames++;
  state.stats.detectMs = res.timing.detectMs;
  if (res.timing.embedMs > 0) state.stats.embedMs = res.timing.embedMs;
  state.stats.totalMs = res.timing.totalMs;

  const now = performance.now();
  if (needEmbed) state.lastEmbedAt = now;

  const invScale = 1 / k;
  const scaledDets = (res.faces || []).map((f) => ({
    box: f.box.map((v) => v * invScale),
    score: f.score,
    kps: f.kps ? f.kps.map(([x, y]) => [x * invScale, y * invScale]) : null,
    metrics: f.metrics,
    quality: f.quality || { clear: true, reasons: [] },
    embedding: f.embedding || null,
  }));

  if (isProbe) state.tracker.reset();
  const matched = state.tracker.update(scaledDets, now);

  // For probe photos (static image), run MediaPipe + mask right here once
  const probeMeshes = isProbe && matched.length ? detectAllMediaPipe478(source, now) : [];
  const probeImg = isProbe && probeMeshes.length ? grabSourceImageData(source, 640) : null;

  for (const { track, det } of matched) {
    if (det.embedding) {
      const verdict = matchProfile(det.embedding, state.profiles, {
        matchThreshold: state.matchThreshold,
        unknownThreshold: Math.max(0.18, state.matchThreshold - 0.11),
      });
      if (isProbe) {
        track.confirmed = verdict.state === "RECOGNIZED" || verdict.state === "UNKNOWN" ? verdict : null;
        track.lastMatch = verdict;
      } else {
        state.tracker.recordMatch(track, verdict, now, det.embedding);
      }
    }

    if (isProbe && probeMeshes.length) {
      const pts478 = matchLandmarksToBox(probeMeshes, det.box);
      if (pts478) {
        track.livenessDiag = track.liveness.update(pts478, now, { mirrored: false });
        if (probeImg) {
          const sc = probeImg.scale;
          const scaledPts = pts478.map(([x, y]) => [x * sc, y * sc]);
          track.mask = labMaskAnalysis(
            { data: probeImg.img.data, width: probeImg.img.width, height: probeImg.img.height },
            scaledPts
          );
        }
      }
    }
  }

  refreshLiveVisuals(source, now, isProbe);
  updatePerfCounters();
}

function scheduleLoop(delay) {
  clearTimeout(state.loopTimer);
  if (!state.running) return;
  state.loopTimer = setTimeout(runLiveStep, Math.max(30, delay));
}

async function runLiveStep() {
  if (!state.running) return;
  if (state.busy || els.liveVideo.readyState < 2 || !els.liveVideo.videoWidth) {
    return scheduleLoop(100);
  }
  state.busy = true;
  try {
    await analyzeSourceOnce(els.liveVideo, { isProbe: false });
  } finally {
    state.busy = false;
  }
  scheduleLoop(35);
}

/* ---------------- Overlay & Readout Rendering ---------------- */
function clearOverlay() {
  const ctx = els.overlayCanvas.getContext("2d");
  ctx.clearRect(0, 0, els.overlayCanvas.width, els.overlayCanvas.height);
}

function hideBanner() {
  els.stageBanner.classList.add("hidden");
}

function renderOverlay(source, faces, mirrored) {
  const rect = els.stageWrap.getBoundingClientRect();
  const vw = Math.max(1, Math.round(rect.width));
  const vh = Math.max(1, Math.round(rect.height));
  if (els.overlayCanvas.width !== vw || els.overlayCanvas.height !== vh) {
    els.overlayCanvas.width = vw;
    els.overlayCanvas.height = vh;
  }
  const ctx = els.overlayCanvas.getContext("2d");
  ctx.clearRect(0, 0, vw, vh);

  const sw = source.videoWidth || source.naturalWidth || source.width;
  const sh = source.videoHeight || source.naturalHeight || source.height;
  if (!sw || !sh) return;

  const scale = Math.min(vw / sw, vh / sh);
  const ox = (vw - sw * scale) / 2;
  const oy = (vh - sh * scale) / 2;

  const palette = {
    ok: "#10b981",
    warn: "#f59e0b",
    bad: "#ef4444",
    idle: "#94a3b8",
  };

  for (const f of faces) {
    const color = palette[f.tone] || palette.idle;
    const rawX1 = f.box[0] * scale + ox;
    const rawX2 = f.box[2] * scale + ox;
    const x = mirrored ? vw - rawX2 : rawX1;
    const y = f.box[1] * scale + oy;
    const bw = (f.box[2] - f.box[0]) * scale;
    const bh = (f.box[3] - f.box[1]) * scale;

    ctx.strokeStyle = color;
    ctx.lineWidth = 2.5;
    ctx.setLineDash(f.tone === "ok" || f.tone === "bad" ? [] : [6, 4]);
    ctx.strokeRect(x, y, bw, bh);
    ctx.setLineDash([]);

    const simPct = f.sim !== null ? ` · ${(f.sim * 100).toFixed(0)}%` : "";
    const maskText = f.mask.state === "NO_MASK" ? "NO MASK" : f.mask.state === "MASK" ? "MASK" : "MASK UNCLEAR";
    const secondLine = !f.quality.clear && f.quality.reasons.length
      ? f.quality.reasons.join(", ")
      : maskText + (f.prompt ? ` · ${f.prompt}` : "");
    const lines = [f.verdict + simPct, secondLine];

    ctx.font = '600 12px "Plus Jakarta Sans", system-ui, sans-serif';
    const textW = Math.max(...lines.map((l) => ctx.measureText(l).width)) + 16;
    const boxH = lines.length * 18 + 8;
    const topY = Math.max(6, y - boxH - 4);
    const leftX = Math.max(6, Math.min(vw - textW - 6, x));

    ctx.fillStyle = "rgba(6, 10, 15, 0.88)";
    ctx.fillRect(leftX, topY, textW, boxH);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.strokeRect(leftX, topY, textW, boxH);

    ctx.fillStyle = "#f8fafc";
    ctx.fillText(lines[0], leftX + 8, topY + 17);
    ctx.fillStyle = f.prompt ? "#fde68a" : "#cbd5e1";
    ctx.fillText(lines[1], leftX + 8, topY + 35);
  }
}

function resetReadout() {
  els.facesCountText.textContent = "0 faces";
  els.verdictLabel.textContent = "Waiting for face";
  els.verdictLabel.className = "verdict-label idle";
  els.verdictSub.textContent = "Cosine --";
  els.mCosine.textContent = "--";
  els.mMargin.textContent = "--";
  els.mMask.textContent = "--";
  els.mMaskFeat.textContent = "--";
  els.mEar.textContent = "--";
  els.mMar.textContent = "--";
  els.mYaw.textContent = "--";
}

function updatePerfCounters() {
  els.latencySummary.textContent = `Detect ${Math.round(state.stats.detectMs)} ms · Embed ${Math.round(state.stats.embedMs)} ms`;
  els.mFrames.textContent = `${state.stats.stale} / ${state.stats.frames}`;
}

function updateReadout(faces) {
  els.facesCountText.textContent = `${faces.length} face${faces.length === 1 ? "" : "s"}`;
  if (!faces.length) {
    resetReadout();
    hideBanner();
    return;
  }

  const f = faces[0];
  els.verdictLabel.textContent = f.verdict;
  els.verdictLabel.className = `verdict-label ${f.tone}`;
  els.verdictSub.textContent = f.sim !== null ? `Cosine ${f.sim.toFixed(3)}` : f.quality.reasons.join(", ") || "Analysing";

  els.mCosine.textContent = f.sim !== null ? `${f.sim.toFixed(3)} / ${state.matchThreshold.toFixed(3)}` : "--";
  els.mMargin.textContent = f.margin !== null ? `+${f.margin.toFixed(3)}` : "--";
  els.mMask.textContent = f.mask.state === "NO_MASK" ? "NO MASK" : f.mask.state === "MASK" ? "MASK" : "UNCLEAR";
  els.mMaskFeat.textContent = `${f.mask.features.meanDE} / ${f.mask.features.contrast}`;

  if (f.livenessDiag) {
    els.mEar.textContent = f.livenessDiag.ear.toFixed(3);
    els.mMar.textContent = f.livenessDiag.mar.toFixed(3);
    els.mYaw.textContent = f.livenessDiag.yaw.toFixed(3);
  }

  if (f.prompt) {
    els.stageBanner.className = "stage-scrim-prompt";
    els.stageBannerText.textContent = f.prompt;
    els.stageBannerSub.textContent = f.name ? `Candidate: ${f.name}` : "Liveness check";
  } else if (f.tone === "ok") {
    els.stageBanner.className = "stage-scrim-prompt verified";
    els.stageBannerText.textContent = `Verified: ${f.name}`;
    els.stageBannerSub.textContent = `Cosine ${f.sim.toFixed(3)} · ${els.mMask.textContent}`;
  } else if (f.tone === "bad") {
    els.stageBanner.className = "stage-scrim-prompt unknown";
    els.stageBannerText.textContent = "Unknown person";
    els.stageBannerSub.textContent = f.sim !== null ? `Best cosine ${f.sim.toFixed(3)}` : "";
  } else if (!f.quality.clear && f.quality.reasons.length) {
    els.stageBanner.className = "stage-scrim-prompt";
    els.stageBannerText.textContent = `Face not clear: ${f.quality.reasons.join(", ")}`;
    els.stageBannerSub.textContent = "Adjust lighting or angle";
  } else {
    hideBanner();
  }
}

/* ---------------- Photo Probe Mode ---------------- */
function revokeProbeUrl() {
  if (state.probeObjectUrl) {
    URL.revokeObjectURL(state.probeObjectUrl);
    state.probeObjectUrl = null;
  }
}

async function runProbeFile(file) {
  if (!state.workerReady) return setFeedback("Wait for face models to finish loading.", true);
  stopCamera();
  revokeProbeUrl();
  try {
    const objectUrl = URL.createObjectURL(file);
    state.probeObjectUrl = objectUrl;
    state.probeActive = true;
    els.probeImage.src = objectUrl;
    els.probeImage.hidden = false;
    els.stageEmpty.hidden = true;
    els.clearProbeBtn.hidden = false;
    await els.probeImage.decode();
    await analyzeSourceOnce(els.probeImage, { isProbe: true });
  } catch (err) {
    revokeProbeUrl();
    showStageError("Could not read photo", err?.message || "Unsupported image format");
    setFeedback(err?.message || "Could not analyse test photo.", true);
  }
}

function clearProbe(showEmpty = true) {
  state.probeActive = false;
  revokeProbeUrl();
  els.probeImage.hidden = true;
  els.probeImage.removeAttribute("src");
  els.clearProbeBtn.hidden = true;
  els.probeFileInput.value = "";
  if (showEmpty && !state.running) {
    els.stageEmpty.hidden = false;
    state.alertGate.reset();
    dismissUnknownAlert();
    clearOverlay();
    hideBanner();
    resetReadout();
  }
}

/* ---------------- Event Bindings ---------------- */
// Keep unlocking audio on every gesture until AudioContext is running
document.addEventListener("pointerdown", () => {
  if (!state.audioCtx || state.audioCtx.state !== "running") unlockAlertAudio();
});
document.addEventListener("keydown", () => {
  if (!state.audioCtx || state.audioCtx.state !== "running") unlockAlertAudio();
});

els.cameraToggleBtn.addEventListener("click", () => {
  unlockAlertAudio();
  if (state.running) {
    state.alertGate.reset();
    dismissUnknownAlert();
    stopCamera();
  } else {
    state.alertGate.reset();
    startCamera();
  }
});

els.flipCameraBtn.addEventListener("click", () => {
  state.facingMode = state.facingMode === "user" ? "environment" : "user";
  state.mirrored = state.facingMode === "user";
  els.liveVideo.classList.toggle("mirrored", state.mirrored);
  els.mirrorBtn.setAttribute("aria-pressed", String(state.mirrored));
  els.mirrorBtn.textContent = state.mirrored ? "Mirror: On" : "Mirror: Off";
  if (state.running) startCamera();
});

els.mirrorBtn.addEventListener("click", () => {
  state.mirrored = !state.mirrored;
  els.liveVideo.classList.toggle("mirrored", state.mirrored);
  els.mirrorBtn.setAttribute("aria-pressed", String(state.mirrored));
  els.mirrorBtn.textContent = state.mirrored ? "Mirror: On" : "Mirror: Off";
});

els.alertSoundBtn.addEventListener("click", () => {
  state.alertSoundEnabled = !state.alertSoundEnabled;
  syncAlertSoundUI();
  if (state.alertSoundEnabled) {
    unlockAlertAudio();
    void playUnknownAlertSound();
  } else if (state.alarmAudio) {
    try { state.alarmAudio.pause(); state.alarmAudio.currentTime = 0; } catch (_) {}
  }
});

els.testAlarmBtn.addEventListener("click", async () => {
  unlockAlertAudio();
  const prev = els.testAlarmBtn.textContent;
  els.testAlarmBtn.textContent = "Playing…";
  const ok = await playUnknownAlertSound({ force: true });
  setTimeout(() => {
    els.testAlarmBtn.textContent = ok ? prev : "Audio Blocked";
    if (!ok) setTimeout(() => { els.testAlarmBtn.textContent = prev; }, 2000);
  }, 900);
});

els.unknownAlertDismissBtn.addEventListener("click", () => dismissUnknownAlert());

els.unknownAlertMuteBtn.addEventListener("click", () => {
  state.alertSoundEnabled = !state.alertSoundEnabled;
  syncAlertSoundUI();
  if (state.alertSoundEnabled) {
    unlockAlertAudio();
  } else if (state.alarmAudio) {
    try { state.alarmAudio.pause(); state.alarmAudio.currentTime = 0; } catch (_) {}
  }
});

els.resetLivenessBtn.addEventListener("click", () => {
  state.tracker.reset();
  state.alertGate.reset();
  dismissUnknownAlert();
  state.lastEmbedAt = 0;
  clearOverlay();
  hideBanner();
  resetReadout();
});

document.querySelectorAll("[data-liveness]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const mode = btn.dataset.liveness;
    state.livenessMode = mode;
    state.tracker.setMode(mode);
    document.querySelectorAll("[data-liveness]").forEach((b) => {
      b.setAttribute("aria-pressed", String(b === btn));
    });
    if (state.running) refreshLiveVisuals(els.liveVideo, performance.now(), false);
  });
});

els.thresholdSlider.addEventListener("input", () => {
  state.matchThreshold = Number(els.thresholdSlider.value);
  els.thresholdVal.textContent = state.matchThreshold.toFixed(3);
  state.tracker.reset();
  state.lastEmbedAt = 0;
  if (state.probeActive && els.probeImage.naturalWidth) {
    analyzeSourceOnce(els.probeImage, { isProbe: true });
  }
});

els.probeUploadBtn.addEventListener("click", () => els.probeFileInput.click());
els.probeFileInput.addEventListener("change", () => {
  const file = els.probeFileInput.files?.[0];
  if (file) runProbeFile(file);
});
els.clearProbeBtn.addEventListener("click", () => clearProbe(true));

els.enrollPhotoBtn.addEventListener("click", async () => {
  const files = Array.from(els.enrollFiles.files || []);
  if (!files.length) return setFeedback("Choose 1 to 3 clear front-facing photographs.", true);
  try {
    const canvases = [];
    for (const file of files.slice(0, 3)) {
      const img = await loadImageFile(file);
      const k = Math.min(1, 800 / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * k);
      c.height = Math.round(img.height * k);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      canvases.push(c);
    }
    await enrollSources(canvases);
  } catch (err) {
    setFeedback(err.message || "Could not read selected images.", true);
  }
});

els.enrollCameraBtn.addEventListener("click", async () => {
  if (!state.running || els.liveVideo.readyState < 2 || !els.liveVideo.videoWidth) {
    return setFeedback("Start the live camera first.", true);
  }
  const k = Math.min(1, 800 / Math.max(els.liveVideo.videoWidth, els.liveVideo.videoHeight));
  const c = document.createElement("canvas");
  c.width = Math.round(els.liveVideo.videoWidth * k);
  c.height = Math.round(els.liveVideo.videoHeight * k);
  c.getContext("2d").drawImage(els.liveVideo, 0, 0, c.width, c.height);
  await enrollSources([c]);
});

els.clearAllProfilesBtn.addEventListener("click", async () => {
  for (const p of [...state.profiles]) {
    await fetch(`/api/face-lab/enrollments/${encodeURIComponent(p.id)}`, { method: "DELETE" }).catch(() => {});
  }
  state.profiles = [];
  state.tracker.reset();
  renderProfiles();
  setFeedback("All sandbox profiles cleared.", false);
  if (state.probeActive && els.probeImage.naturalWidth) {
    await analyzeSourceOnce(els.probeImage, { isProbe: true });
  }
});

/* ---------------- Boot ---------------- */
(async function init() {
  await loadProfiles();
  try {
    const [wInfo] = await Promise.all([bootWorker(), bootMediaPipe()]);
    els.engineStatusText.textContent = `Ready · YuNet + SFace + MediaPipe (${Math.round(wInfo.loadMs)} ms)`;
  } catch (err) {
    els.engineStatusText.textContent = `Engine error: ${err.message || err}`;
  }
})();

// Expose minimal test handle for automated Chromium verification
window.DEFENX_FACE_LAB = {
  ready: () => state.workerReady && state.mpReady,
  stats: () => ({ ...state.stats }),
  profiles: () => state.profiles.map((p) => ({ id: p.id, name: p.name, count: p.descriptors.length })),
  lastFaces: () => state.lastRenderedFaces,
  analyzeImageDataUrl: async (dataUrl) => {
    revokeProbeUrl();
    state.probeActive = true;
    els.probeImage.src = dataUrl;
    els.probeImage.hidden = false;
    els.stageEmpty.hidden = true;
    els.clearProbeBtn.hidden = false;
    await els.probeImage.decode();
    await analyzeSourceOnce(els.probeImage, { isProbe: true });
    return state.lastRenderedFaces;
  },
  enrollDataUrl: async (name, dataUrl) => {
    const img = new Image();
    img.src = dataUrl;
    await img.decode();
    const k = Math.min(1, 800 / Math.max(img.width, img.height));
    const c = document.createElement("canvas");
    c.width = Math.round(img.width * k);
    c.height = Math.round(img.height * k);
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    els.enrollName.value = name;
    await enrollSources([c]);
    return state.profiles;
  },
};
