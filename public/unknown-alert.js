/* DEFENX Unknown Person Alert Popup + Dual-Engine Synthesized WAV Alarm.
 * Matches the verified Face Lab alert experience on the main DEFENX dashboard:
 *  - Downgrades harmless TFLite XNNPACK INFO / OpenCV WARN stderr lines out of console.error
 *  - Dynamically injects Alert Sound toggle & Test Alarm button into #faceScanBar
 *  - Pops out a floating Unknown Person Detected card with cropped snapshot + loud 4-pulse alarm
 *    whenever an unrecognized face appears on live camera while >= 1 profile is enrolled.
 */
(() => {
  "use strict";

  // 1. Downgrade noisy Emscripten WASM INFO/WARN lines that are not actual errors
  const origErr = console.error ? console.error.bind(console) : null;
  if (origErr) {
    console.error = function (...args) {
      const first = typeof args[0] === "string" ? args[0] : "";
      if (/^(INFO:\s*Created TensorFlow Lite XNNPACK delegate|\[ WARN:)/.test(first)) {
        if (console.info) console.info(...args);
        return;
      }
      return origErr(...args);
    };
  }

  class UnknownAlertGate {
    constructor(opts) {
      const o = opts || {};
      this.cooldownMs = o.cooldownMs || 12000;
      this.globalCooldownMs = o.globalCooldownMs || 2500;
      this.clearAfterMs = o.clearAfterMs || 4000;
      this.tracks = new Map();
      this.lastGlobalAlertAt = -Infinity;
    }
    reset() {
      this.tracks.clear();
      this.lastGlobalAlertAt = -Infinity;
    }
    sweep(now, activeIds) {
      const active = activeIds ? new Set(activeIds) : null;
      for (const [id, rec] of this.tracks.entries()) {
        if (active && active.has(id)) {
          rec.lastSeenAt = now;
          continue;
        }
        if (now - rec.lastSeenAt >= this.clearAfterMs) this.tracks.delete(id);
      }
    }
    offer(trackId, now, opts) {
      const o = opts || {};
      if (!(o.enrolledCount > 0)) return { trigger: false, playSound: false, reason: "no_enrolled" };
      const key = String(trackId);
      const prev = this.tracks.get(key);
      if (prev && now - prev.lastAlertAt < this.cooldownMs) {
        prev.lastSeenAt = now;
        return { trigger: false, playSound: false, reason: "track_cooldown" };
      }
      if (now - this.lastGlobalAlertAt < this.globalCooldownMs) {
        this.tracks.set(key, { lastAlertAt: prev ? prev.lastAlertAt : -Infinity, lastSeenAt: now });
        return { trigger: false, playSound: false, reason: "global_cooldown" };
      }
      this.tracks.set(key, { lastAlertAt: now, lastSeenAt: now });
      this.lastGlobalAlertAt = now;
      return { trigger: true, playSound: !o.muted, reason: "unknown_detected" };
    }
  }

  // 2. Loud 1.24s 4-pulse synthesized 16-bit PCM WAV security alarm + Web Audio fallback
  let audioCtx = null;
  let alarmWavUrl = null;
  let activeAudioEl = null;

  function buildAlarmWavUrl() {
    if (alarmWavUrl) return alarmWavUrl;
    const sampleRate = 22050;
    const durationSec = 1.24;
    const totalSamples = Math.floor(sampleRate * durationSec);
    const buf = new ArrayBuffer(44 + totalSamples * 2);
    const view = new DataView(buf);
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
    writeStr(0, "RIFF");
    view.setUint32(4, 36 + totalSamples * 2, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, "data");
    view.setUint32(40, totalSamples * 2, true);

    const pulses = [
      { start: 0.00, end: 0.22, f1: 880, f2: 1180 },
      { start: 0.30, end: 0.52, f1: 1180, f2: 880 },
      { start: 0.64, end: 0.86, f1: 880, f2: 1180 },
      { start: 0.94, end: 1.18, f1: 1180, f2: 880 },
    ];
    for (let i = 0; i < totalSamples; i++) {
      const t = i / sampleRate;
      let sample = 0;
      for (const p of pulses) {
        if (t >= p.start && t <= p.end) {
          const u = (t - p.start) / (p.end - p.start);
          const env = Math.min(1, u / 0.06) * Math.min(1, (1 - u) / 0.08);
          const freq = p.f1 + (p.f2 - p.f1) * u;
          const phase = 2 * Math.PI * freq * (t - p.start);
          const sig = Math.sin(phase) * 0.72 + Math.sin(phase * 2) * 0.28;
          sample = Math.max(-1, Math.min(1, sig * 0.92 * env));
          break;
        }
      }
      view.setInt16(44 + i * 2, Math.round(sample * 32767), true);
    }
    alarmWavUrl = URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
    return alarmWavUrl;
  }

  const UNLOCK_EVENTS = ["pointerdown", "keydown", "click", "touchstart"];
  function unlockAudio() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) {
        if (!audioCtx) audioCtx = new Ctx();
        if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
      }
      buildAlarmWavUrl();
      if (alarmWavUrl && (!Ctx || (audioCtx && audioCtx.state === "running"))) {
        UNLOCK_EVENTS.forEach((ev) => window.removeEventListener(ev, unlockAudio));
      }
    } catch (_) {}
  }
  UNLOCK_EVENTS.forEach((ev) => {
    window.addEventListener(ev, unlockAudio, { passive: true });
  });

  async function playWebAudioSiren() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return false;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === "suspended") await audioCtx.resume();
    if (audioCtx.state !== "running") return false;
    const now = audioCtx.currentTime;
    const pulses = [
      { off: 0.00, dur: 0.22, f1: 880, f2: 1180 },
      { off: 0.30, dur: 0.22, f1: 1180, f2: 880 },
      { off: 0.64, dur: 0.22, f1: 880, f2: 1180 },
      { off: 0.94, dur: 0.24, f1: 1180, f2: 880 },
    ];
    for (const p of pulses) {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(p.f1, now + p.off);
      osc.frequency.linearRampToValueAtTime(p.f2, now + p.off + p.dur);
      gain.gain.setValueAtTime(0.0001, now + p.off);
      gain.gain.linearRampToValueAtTime(0.45, now + p.off + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + p.off + p.dur);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now + p.off);
      osc.stop(now + p.off + p.dur + 0.02);
    }
    return true;
  }

  function stopActiveSound() {
    if (activeAudioEl) {
      try { activeAudioEl.pause(); activeAudioEl.currentTime = 0; } catch (_) {}
      activeAudioEl = null;
    }
  }

  async function playAlarmSound() {
    if (muted) return false;
    let played = false;
    try {
      stopActiveSound();
      const el = new Audio(buildAlarmWavUrl());
      el.volume = 1.0;
      activeAudioEl = el;
      await el.play();
      played = true;
    } catch (_) {}
    if (!played) {
      try { played = await playWebAudioSiren(); } catch (_) {}
    }
    return played;
  }

  // 3. Inject scoped styling (keeps public/style.css under its 120KB performance budget)
  const STYLE_ID = "defenxUnknownAlertStyle";
  if (!document.getElementById(STYLE_ID)) {
    const st = document.createElement("style");
    st.id = STYLE_ID;
    st.textContent = [
      ".defenx-alert-tools{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;margin-left:auto}",
      ".defenx-alert-btn{padding:6px 10px;border-radius:8px;border:1px solid rgba(114,154,205,.38);background:rgba(12,24,42,.92);color:#e7f0fc;font:700 11px/1.2 Inter,system-ui,sans-serif;letter-spacing:.3px;cursor:pointer;transition:border-color .15s,background .15s}",
      ".defenx-alert-btn:hover{border-color:#ff5b65;background:rgba(48,16,24,.95)}",
      ".defenx-alert-btn.is-muted{border-color:rgba(148,163,184,.35);color:#9fb1c8}",
      ".defenx-alert-btn.is-test{border-color:rgba(255,91,101,.65);background:rgba(70,16,26,.9);color:#ffd4d8}",
      "#cameraViewport.defenx-unknown-flash{box-shadow:inset 0 0 0 3px #ff3b4a,0 0 26px rgba(255,59,74,.55)!important;animation:defenxUnknownPulse .75s ease-in-out infinite alternate}",
      "@keyframes defenxUnknownPulse{from{box-shadow:inset 0 0 0 2px rgba(255,59,74,.7),0 0 12px rgba(255,59,74,.3)}to{box-shadow:inset 0 0 0 4px #ff3b4a,0 0 30px rgba(255,59,74,.75)}}",
      ".defenx-unknown-popup{position:fixed;right:20px;bottom:20px;z-index:9999;width:min(380px,calc(100vw - 24px));border-radius:14px;border:2px solid #ff4757;background:linear-gradient(160deg,rgba(32,10,16,.97),rgba(10,16,28,.98));color:#f8fbff;box-shadow:0 18px 48px rgba(0,0,0,.65),0 0 26px rgba(255,59,74,.38);padding:14px 15px;font-family:Inter,system-ui,-apple-system,sans-serif}",
      ".defenx-unknown-popup[hidden]{display:none!important}",
      ".defenx-unknown-head{display:flex;align-items:center;gap:8px;margin-bottom:10px}",
      ".defenx-unknown-dot{width:10px;height:10px;border-radius:50%;background:#ff3b4a;box-shadow:0 0 10px #ff3b4a;flex:0 0 auto}",
      ".defenx-unknown-title{font-weight:800;font-size:13px;letter-spacing:.45px;color:#ff8a94;text-transform:uppercase;flex:1}",
      ".defenx-unknown-time{font-size:11px;color:#b8c7dc;font-variant-numeric:tabular-nums}",
      ".defenx-unknown-body{display:flex;gap:12px;align-items:center}",
      ".defenx-unknown-snap{width:64px;height:64px;border-radius:10px;object-fit:cover;border:1px solid rgba(255,91,101,.55);background:#0c1524;flex:0 0 auto}",
      ".defenx-unknown-copy{min-width:0;flex:1}",
      ".defenx-unknown-msg{font-size:13px;font-weight:700;color:#fff;margin:0 0 4px}",
      ".defenx-unknown-meta{font-size:11.5px;color:#c7d4e6;line-height:1.35;margin:0}",
      ".defenx-unknown-actions{display:flex;gap:8px;margin-top:12px;justify-content:flex-end}",
      ".defenx-unknown-actions button{padding:7px 11px;border-radius:8px;border:1px solid rgba(255,255,255,.22);background:rgba(255,255,255,.08);color:#f3f7ff;font:700 11.5px/1.2 Inter,system-ui,sans-serif;cursor:pointer}",
      ".defenx-unknown-actions button:hover{background:rgba(255,255,255,.16)}",
      ".defenx-unknown-actions .is-dismiss{border-color:#ff5b65;background:#c81e2e;color:#fff}",
      ".defenx-unknown-actions .is-dismiss:hover{background:#e12839}"
    ].join("");
    document.head.appendChild(st);
  }

  // 4. State, popup DOM, and dynamic #faceScanBar controls
  const MUTE_KEY = "defenx_unknown_alarm_muted_v1";
  let muted = false;
  try { muted = localStorage.getItem(MUTE_KEY) === "1"; } catch (_) {}
  const gate = new UnknownAlertGate();
  const stats = { popups: 0, soundAttempts: 0, soundPlayed: 0, lastAt: null };
  let dismissTimer = 0;
  let flashTimer = 0;

  let popup = null, snapEl = null, timeEl = null, msgEl = null, metaEl = null, popupMuteBtn = null;
  let soundToggleBtn = null;

  function ensurePopup() {
    if (popup) return popup;
    popup = document.createElement("aside");
    popup.id = "defenxUnknownAlertPopup";
    popup.className = "defenx-unknown-popup";
    popup.setAttribute("role", "alertdialog");
    popup.setAttribute("aria-live", "assertive");
    popup.setAttribute("aria-label", "Unknown Person Detected");
    popup.hidden = true;

    const head = document.createElement("div");
    head.className = "defenx-unknown-head";
    const dot = document.createElement("span");
    dot.className = "defenx-unknown-dot";
    const title = document.createElement("span");
    title.className = "defenx-unknown-title";
    title.textContent = "Unknown Person Detected";
    timeEl = document.createElement("span");
    timeEl.className = "defenx-unknown-time";
    head.append(dot, title, timeEl);

    const body = document.createElement("div");
    body.className = "defenx-unknown-body";
    snapEl = document.createElement("img");
    snapEl.className = "defenx-unknown-snap";
    snapEl.alt = "Unknown face snapshot";
    snapEl.hidden = true;
    const copy = document.createElement("div");
    copy.className = "defenx-unknown-copy";
    msgEl = document.createElement("p");
    msgEl.className = "defenx-unknown-msg";
    metaEl = document.createElement("p");
    metaEl.className = "defenx-unknown-meta";
    copy.append(msgEl, metaEl);
    body.append(snapEl, copy);

    const actions = document.createElement("div");
    actions.className = "defenx-unknown-actions";
    popupMuteBtn = document.createElement("button");
    popupMuteBtn.type = "button";
    popupMuteBtn.id = "defenxUnknownMuteBtn";
    popupMuteBtn.addEventListener("click", () => {
      setMuted(!muted);
      if (muted) stopActiveSound();
    });
    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.id = "defenxUnknownDismissBtn";
    dismissBtn.className = "is-dismiss";
    dismissBtn.textContent = "Dismiss";
    dismissBtn.addEventListener("click", dismiss);
    actions.append(popupMuteBtn, dismissBtn);

    popup.append(head, body, actions);
    document.body.appendChild(popup);
    syncMuteButtons();
    return popup;
  }

  function syncMuteButtons() {
    if (soundToggleBtn) {
      soundToggleBtn.textContent = muted ? "ALERT SOUND: OFF" : "ALERT SOUND: ON";
      soundToggleBtn.setAttribute("aria-pressed", String(!muted));
      soundToggleBtn.classList.toggle("is-muted", muted);
    }
    if (popupMuteBtn) {
      popupMuteBtn.textContent = muted ? "Unmute Sound" : "Mute Sound";
    }
  }

  function setMuted(next) {
    muted = !!next;
    try { localStorage.setItem(MUTE_KEY, muted ? "1" : "0"); } catch (_) {}
    syncMuteButtons();
  }

  function mountBarControls() {
    const bar = document.getElementById("faceScanBar");
    if (!bar || document.getElementById("defenxAlertTools")) return;
    const wrap = document.createElement("div");
    wrap.id = "defenxAlertTools";
    wrap.className = "defenx-alert-tools";

    soundToggleBtn = document.createElement("button");
    soundToggleBtn.type = "button";
    soundToggleBtn.id = "defenxAlarmSoundToggle";
    soundToggleBtn.className = "defenx-alert-btn";
    soundToggleBtn.addEventListener("click", () => {
      unlockAudio();
      setMuted(!muted);
      if (muted) stopActiveSound();
    });

    const testBtn = document.createElement("button");
    testBtn.type = "button";
    testBtn.id = "defenxAlarmTestBtn";
    testBtn.className = "defenx-alert-btn is-test";
    testBtn.textContent = "TEST ALARM";
    testBtn.addEventListener("click", () => {
      unlockAudio();
      testAlarm();
    });

    wrap.append(soundToggleBtn, testBtn);
    const list = document.getElementById("faceStatusList");
    if (list && list.parentElement === bar) bar.insertBefore(wrap, list);
    else bar.appendChild(wrap);
    syncMuteButtons();
  }

  function captureSnapshot(bbox) {
    try {
      const src = document.getElementById("roverRealCamera");
      if (!src) return "";
      const sw = src.videoWidth || src.naturalWidth || 0;
      const sh = src.videoHeight || src.naturalHeight || 0;
      if (!sw || !sh) return "";
      let sx = 0, sy = 0, cw = sw, ch = sh;
      if (Array.isArray(bbox) && bbox.length === 4 && bbox[2] > 4 && bbox[3] > 4) {
        const pad = Math.max(bbox[2], bbox[3]) * 0.25;
        sx = Math.max(0, bbox[0] - pad);
        sy = Math.max(0, bbox[1] - pad);
        cw = Math.min(sw - sx, bbox[2] + pad * 2);
        ch = Math.min(sh - sy, bbox[3] + pad * 2);
      }
      const c = document.createElement("canvas");
      c.width = 96;
      c.height = 96;
      c.getContext("2d").drawImage(src, sx, sy, cw, ch, 0, 0, 96, 96);
      return c.toDataURL("image/jpeg", 0.72);
    } catch (_) {
      return "";
    }
  }

  function flashViewport() {
    const vp = document.getElementById("cameraViewport");
    if (!vp) return;
    vp.classList.add("defenx-unknown-flash");
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => vp.classList.remove("defenx-unknown-flash"), 5000);
  }

  function dismiss() {
    stopActiveSound();
    if (dismissTimer) { clearTimeout(dismissTimer); dismissTimer = 0; }
    if (popup) popup.hidden = true;
    const vp = document.getElementById("cameraViewport");
    if (vp) vp.classList.remove("defenx-unknown-flash");
  }

  async function showAlert(detail, opts) {
    ensurePopup();
    const o = opts || {};
    const nowStr = new Date().toLocaleTimeString();
    timeEl.textContent = nowStr;
    msgEl.textContent = o.test
      ? "Security Alarm Sound Test Active"
      : "Unrecognized person detected on live camera";
    const metaParts = [];
    if (o.test) {
      metaParts.push("Verifying alert popup & audible siren");
    } else {
      metaParts.push("Not matched to any enrolled profile");
      if (detail && detail.mask && detail.mask !== "FACE NOT CLEAR") metaParts.push(detail.mask);
      if (detail && typeof detail.confidence === "number" && detail.confidence > 0) {
        metaParts.push(Math.round(detail.confidence * 100) + "% confidence");
      }
    }
    metaEl.textContent = metaParts.join(" • ");

    const snap = detail && detail.bbox ? captureSnapshot(detail.bbox) : "";
    if (snap) {
      snapEl.src = snap;
      snapEl.hidden = false;
    } else {
      snapEl.hidden = true;
    }

    popup.hidden = false;
    flashViewport();
    stats.popups += 1;
    stats.lastAt = Date.now();

    if (dismissTimer) clearTimeout(dismissTimer);
    dismissTimer = setTimeout(() => {
      if (popup) popup.hidden = true;
    }, 9000);

    if (o.playSound !== false && !muted) {
      stats.soundAttempts += 1;
      const ok = await playAlarmSound();
      if (ok) stats.soundPlayed += 1;
      else metaEl.textContent += " • Click page or TEST ALARM to enable browser audio";
    }
  }

  async function testAlarm() {
    if (muted) setMuted(false);
    await showAlert({}, { test: true, playSound: true });
  }

  // 5. Event listeners from ai-vision.js & camera lifecycle
  window.addEventListener("defenx-face-alert-tick", (ev) => {
    const d = ev.detail || {};
    gate.sweep(performance.now(), d.activeIds || []);
  });

  window.addEventListener("defenx-face-unknown-alert", (ev) => {
    const d = ev.detail || {};
    const enrolledCount = Number(d.enrolledCount) || (window.DEFENX_FACE ? window.DEFENX_FACE.enrolledCount() : 0);
    const decision = gate.offer(d.trackId || "unknown", performance.now(), {
      enrolledCount,
      muted,
    });
    if (!decision.trigger) return;
    showAlert(d, { playSound: decision.playSound });
  });

  window.addEventListener("defenx-camera-stream", (ev) => {
    if (!ev.detail || !ev.detail.active) {
      gate.reset();
      dismiss();
    }
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountBarControls);
  } else {
    mountBarControls();
  }

  window.DEFENX_UNKNOWN_ALERT = {
    testAlarm,
    dismiss,
    setMuted,
    isMuted: () => muted,
    stats: () => Object.assign({}, stats),
    UnknownAlertGate,
  };
})();
