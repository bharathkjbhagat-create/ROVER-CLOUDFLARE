/* DEFENX Face Security Policy & Admin Review Console.
 *  - Fetches server-enforced security policy (/api/face-security/config) and pushes it to DEFENX_ARCFACE.
 *  - Records live-camera detection summaries (/api/detection-history) with NO raw images or embeddings.
 *  - Mounts threshold/liveness/anti-spoofing controls and FP/FN detection history review inside #faceTab
 *    ONLY for authenticated ADMIN accounts (server also enforces @require_admin on every mutation).
 */
(() => {
  "use strict";
  const demoMode = location.pathname === "/demo" || new URLSearchParams(location.search).get("demo") === "1";
  if (demoMode) return;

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
  let isAdmin = false;
  let mounted = false;
  const lastSentByKey = new Map();

  const el = (tag, attrs, text) => {
    const node = document.createElement(tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") node.className = v;
      else if (k === "style") node.style.cssText = v;
      else node.setAttribute(k, String(v));
    }
    if (text != null) node.textContent = String(text);
    return node;
  };

  function pushConfigToPipeline() {
    const a = window.DEFENX_ARCFACE;
    if (a && typeof a.applyConfig === "function") a.applyConfig(activeCfg);
  }

  async function fetchConfig() {
    try {
      const r = await fetch("/api/face-security/config", { credentials: "same-origin", cache: "no-store" });
      if (!r.ok) return null;
      const d = await r.json();
      if (d && d.ok && d.config) {
        activeCfg = Object.assign({}, DEFAULT_CFG, d.config);
        isAdmin = d.editable === true;
        pushConfigToPipeline();
        if (isAdmin) mountAdminControls();
        return activeCfg;
      }
    } catch (_) {}
    return null;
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

  function mountAdminControls() {
    const tab = document.getElementById("faceTab");
    if (!tab || mounted || !isAdmin) return;
    mounted = true;

    const wrap = el("section", { id: "faceSecurityAdminPanel", style: "margin-top:14px;padding-top:12px;border-top:1px solid rgba(148,163,184,.25)" });
    wrap.appendChild(el("div", { class: "panelTitle" }, "ADMIN SECURITY POLICY & ANTI-SPOOFING CONTROLS"));

    const grid = el("div", { class: "formgrid", style: "grid-template-columns:repeat(auto-fit,minmax(175px,1fr));gap:8px;margin-top:8px" });
    const inputs = {};
    const addNum = (key, label, min, max, step) => {
      const box = el("label", { style: "display:grid;gap:3px;font-size:11px" }, label);
      const inp = el("input", { type: "number", min, max, step, id: "sec_" + key });
      inp.value = String(activeCfg[key]);
      inputs[key] = inp;
      box.appendChild(inp);
      grid.appendChild(box);
    };
    addNum("recognition_threshold", "Recognition threshold (0.25–0.85)", 0.25, 0.85, 0.01);
    addNum("unknown_threshold", "Unknown threshold (0.10–0.65)", 0.10, 0.65, 0.01);
    addNum("match_margin", "Identity margin (0.02–0.30)", 0.02, 0.30, 0.01);
    addNum("liveness_sensitivity", "Liveness sensitivity (0.20–1.00)", 0.20, 1.00, 0.05);
    addNum("antispoof_sensitivity", "Anti-spoof sensitivity (0.20–1.00)", 0.20, 1.00, 0.05);
    addNum("verification_timeout_ms", "Verification timeout ms (5000–60000)", 5000, 60000, 1000);

    const policyBox = el("label", { style: "display:grid;gap:3px;font-size:11px" }, "Liveness policy");
    const policySel = el("select", { id: "sec_liveness_policy" });
    policySel.appendChild(el("option", { value: "challenge" }, "Multi-Signal Challenge (default)"));
    policySel.appendChild(el("option", { value: "strict" }, "Strict (Challenge + CNN PAD)"));
    policySel.value = activeCfg.liveness_policy === "strict" ? "strict" : "challenge";
    inputs.liveness_policy = policySel;
    policyBox.appendChild(policySel);
    grid.appendChild(policyBox);
    wrap.appendChild(grid);

    const checks = el("div", { class: "checks", style: "margin-top:8px;flex-wrap:wrap" });
    const addChk = (key, label) => {
      const lbl = el("label");
      const cb = el("input", { type: "checkbox", id: "sec_" + key });
      cb.checked = activeCfg[key] !== false;
      inputs[key] = cb;
      lbl.append(cb, document.createTextNode(" " + label));
      checks.appendChild(lbl);
    };
    addChk("recognition_enabled", "Enable face recognition");
    addChk("liveness_enabled", "Require liveness verification");
    addChk("antispoof_enabled", "Enable CNN anti-spoofing (MiniFASNetV2)");
    addChk("object_classification_enabled", "Enable object/screen classification");
    wrap.appendChild(checks);

    const saveBtn = el("button", { type: "button", id: "secSaveBtn", style: "margin-top:8px" }, "SAVE SECURITY SETTINGS");
    const msg = el("div", { class: "formmsg", id: "secSaveMsg" });
    saveBtn.addEventListener("click", async () => {
      saveBtn.disabled = true;
      const body = {
        recognition_threshold: Number(inputs.recognition_threshold.value),
        unknown_threshold: Number(inputs.unknown_threshold.value),
        match_margin: Number(inputs.match_margin.value),
        liveness_sensitivity: Number(inputs.liveness_sensitivity.value),
        antispoof_sensitivity: Number(inputs.antispoof_sensitivity.value),
        verification_timeout_ms: Number(inputs.verification_timeout_ms.value),
        liveness_policy: inputs.liveness_policy.value,
        recognition_enabled: inputs.recognition_enabled.checked,
        liveness_enabled: inputs.liveness_enabled.checked,
        antispoof_enabled: inputs.antispoof_enabled.checked,
        object_classification_enabled: inputs.object_classification_enabled.checked,
      };
      try {
        const r = await fetch("/api/face-security/config", {
          method: "PUT", credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const d = await r.json();
        if (!r.ok || !d.ok) { msg.textContent = d.error || "Could not save settings."; msg.style.color = "#ff8b96"; }
        else { activeCfg = Object.assign({}, DEFAULT_CFG, d.config); pushConfigToPipeline(); msg.textContent = "Security settings saved and applied live."; msg.style.color = ""; }
      } catch (_) {
        msg.textContent = "Network error while saving settings."; msg.style.color = "#ff8b96";
      } finally { saveBtn.disabled = false; }
    });
    wrap.append(saveBtn, msg);

    // Detection History & False-Positive / False-Negative Review
    const histHead = el("div", { style: "display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:14px;flex-wrap:wrap" });
    histHead.appendChild(el("div", { class: "panelTitle", style: "margin:0" }, "DETECTION HISTORY & FALSE-POSITIVE / FALSE-NEGATIVE REVIEW"));
    const controls = el("div", { style: "display:flex;gap:6px;align-items:center" });
    const filterSel = el("select", { id: "secHistFilter" });
    [["", "All labels"], ["REAL PERSON VERIFIED", "Verified"], ["UNKNOWN PERSON", "Unknown"], ["SPOOF SUSPECTED", "Spoof Suspected"], ["VERIFICATION REQUIRED", "Verification Required"]].forEach(([v, t]) => filterSel.appendChild(el("option", { value: v }, t)));
    const refreshBtn = el("button", { type: "button", class: "mini", id: "secHistRefreshBtn" }, "REFRESH");
    controls.append(filterSel, refreshBtn);
    histHead.appendChild(controls);
    const summaryEl = el("div", { class: "formmsg", id: "secHistSummary" });
    const tableWrap = el("div", { class: "tablewrap", id: "secHistTable", style: "max-height:260px;overflow:auto;margin-top:6px" });

    async function loadHistory() {
      const q = filterSel.value ? "?limit=100&label=" + encodeURIComponent(filterSel.value) : "?limit=100";
      try {
        const r = await fetch("/api/detection-history" + q, { credentials: "same-origin", cache: "no-store" });
        if (!r.ok) { tableWrap.textContent = "Could not load detection history."; return; }
        const d = await r.json();
        const s = d.summary || {}, rv = s.reviews || {};
        summaryEl.textContent = "Total: " + (s.total || 0) + " • Confirmed: " + (rv.confirmed_true || 0) + " • False+: " + (rv.false_positive || 0) + " • False-: " + (rv.false_negative || 0) + " • Pending: " + (rv.pending || 0);
        const items = Array.isArray(d.items) ? d.items : [];
        if (!items.length) { tableWrap.innerHTML = '<div class="empty">No detection events recorded yet.</div>'; return; }
        const tbl = el("table");
        const hr = el("tr");
        ["Time", "Verdict", "Conf / Risk", "Signals / Reasons", "Review"].forEach(h => hr.appendChild(el("th", null, h)));
        tbl.appendChild(hr);
        for (const item of items) {
          const tr = el("tr");
          tr.appendChild(el("td", null, new Date(item.at).toLocaleString()));
          tr.appendChild(el("td", null, item.label + (item.subject ? " (" + item.subject + ")" : "")));
          tr.appendChild(el("td", null, Math.round((item.confidence || 0) * 100) + "% / " + Math.round((item.spoof_risk || 0) * 100) + "%"));
          const sigs = Object.entries(item.signals || {}).filter(([, v]) => v === true).map(([k]) => k).join(", ");
          const rsn = (item.reasons || []).join("; ");
          tr.appendChild(el("td", null, [sigs && ("ok:" + sigs), rsn].filter(Boolean).join(" | ") || "—"));
          const tdAct = el("td");
          const cur = (item.review && item.review.status) || "pending";
          tdAct.appendChild(el("small", { style: "display:block;opacity:.75;margin-bottom:3px" }, cur.replace("_", " ").toUpperCase()));
          const mkBtn = (label, status) => {
            const b = el("button", { type: "button", class: "mini", style: "margin-right:3px" }, label);
            b.addEventListener("click", async () => {
              const rr = await fetch("/api/detection-history/" + encodeURIComponent(item.id) + "/review", {
                method: "PATCH", credentials: "same-origin",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ status }),
              });
              if (rr.ok) loadHistory();
            });
            return b;
          };
          tdAct.append(mkBtn("✓", "confirmed_true"), mkBtn("FP", "false_positive"), mkBtn("FN", "false_negative"));
          tr.appendChild(tdAct);
          tbl.appendChild(tr);
        }
        tableWrap.innerHTML = "";
        tableWrap.appendChild(tbl);
      } catch (_) {
        tableWrap.textContent = "Detection history unavailable.";
      }
    }
    filterSel.addEventListener("change", loadHistory);
    refreshBtn.addEventListener("click", loadHistory);
    const faceTabBtn = document.getElementById("faceTabBtn");
    if (faceTabBtn) faceTabBtn.addEventListener("click", () => { fetchConfig(); loadHistory(); });

    wrap.append(histHead, summaryEl, tableWrap);
    tab.appendChild(wrap);
    loadHistory();
  }

  window.addEventListener("defenx-arcface-state", pushConfigToPipeline);
  window.addEventListener("defenx-detection-recorded", (ev) => recordDetection(ev.detail));
  window.DEFENX_FACE_SECURITY = {
    getConfig: () => Object.assign({}, activeCfg),
    refresh: fetchConfig,
    recordDetection,
  };
  fetchConfig();
})();
