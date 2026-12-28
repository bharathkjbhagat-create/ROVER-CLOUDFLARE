/* DEFENX Face Security Policy & Detection Telemetry (background-only).
 *  - Loads server-enforced security policy (/api/face-security/config) when face recognition starts
 *    and pushes it silently into DEFENX_ARCFACE with no separate dashboard control panels.
 *  - Records live-camera detection summaries (/api/detection-history) with NO raw images or embeddings.
 */
(() => {
  "use strict";
  const demoMode = location.pathname === "/demo" || new URLSearchParams(location.search).get("demo") === "1";
  if (demoMode) return;

  document.getElementById("faceSecurityAdminPanel")?.remove();

  const DEFAULT_CFG = {
    recognition_threshold: 0.40,
    unknown_threshold: 0.25,
    match_margin: 0.07,
    liveness_sensitivity: 0.65,
    antispoof_sensitivity: 0.65,
    verification_timeout_ms: 20000,
    liveness_policy: "challenge",
    recognition_enabled: true,
    liveness_enabled: true,
    antispoof_enabled: true,
    object_classification_enabled: true,
  };

  let activeCfg = Object.assign({}, DEFAULT_CFG);
  let configLoaded = false;
  let configPromise = null;
  const lastSentByKey = new Map();

  function pushConfigToPipeline() {
    const a = window.DEFENX_ARCFACE;
    if (a && typeof a.applyConfig === "function") a.applyConfig(activeCfg);
  }

  async function fetchConfig() {
    if (configPromise) return configPromise;
    configPromise = (async () => {
      try {
        const r = await fetch("/api/face-security/config", { credentials: "same-origin", cache: "no-store" });
        if (!r.ok) return null;
        const d = await r.json();
        if (d && d.ok && d.config) {
          activeCfg = Object.assign({}, DEFAULT_CFG, d.config);
          configLoaded = true;
          pushConfigToPipeline();
          return activeCfg;
        }
      } catch (_) {}
      return null;
    })().finally(() => { configPromise = null; });
    return configPromise;
  }

  function onArcfaceState(ev) {
    const st = ev && ev.detail && ev.detail.status;
    pushConfigToPipeline();
    if (!configLoaded && (st === "loading" || st === "ready")) {
      fetchConfig();
    }
  }

  function recordDetection(detail) {
    if (!detail || !detail.label) return;
    const now = Date.now();
    const key = detail.trackId + "|" + detail.label + "|" + (detail.subject || "");
    const prev = lastSentByKey.get(key) || 0;
    if (now - prev < 5000) return;
    lastSentByKey.set(key, now);
    if (lastSentByKey.size > 100) {
      for (const [k, t] of lastSentByKey) if (now - t > 30000) lastSentByKey.delete(k);
    }
    const gps = window.DEFENX_ALERTS && window.DEFENX_ALERTS.gps ? window.DEFENX_ALERTS.gps() : null;
    const camera = window.DEFENX_ALERTS && window.DEFENX_ALERTS.camera ? window.DEFENX_ALERTS.camera() : { label: "LIVE CAMERA", source: "camera" };
    fetch("/api/detection-history", {
      method: "POST", credentials: "same-origin", keepalive: true,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source: "live_camera",
        label: detail.label,
        confidence: Math.max(0, Math.min(1, Number(detail.confidence) || 0)),
        spoof_risk: Math.max(0, Math.min(1, Number(detail.spoofRisk) || 0)),
        live_verified: detail.live === true,
        subject: detail.label === "REAL PERSON VERIFIED" ? detail.subject || null : null,
        mask: detail.mask || null,
        signals: detail.signals || {},
        reasons: Array.isArray(detail.reasons) ? detail.reasons.slice(0, 6) : [],
        camera,
        gps: gps ? { lat: gps.lat, lon: gps.lon, accuracy: gps.accuracy_m } : null,
      }),
    }).catch(() => {});
  }

  window.addEventListener("defenx-arcface-state", onArcfaceState);
  window.addEventListener("defenx-detection-recorded", (ev) => recordDetection(ev.detail));
  window.DEFENX_FACE_SECURITY = {
    getConfig: () => Object.assign({}, activeCfg),
    refresh: fetchConfig,
    recordDetection,
  };
  pushConfigToPipeline();
})();
