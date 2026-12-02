/* DEFENX detection events and alerts.
 * Receives only classified LIVE-camera results from ai-vision.js (never reference
 * uploads), suppresses repeats for one continuous detection, and records:
 * category, time, status, confidence, camera reference and GPS (with accuracy,
 * or "unavailable"). No images, face data or descriptors are stored or sent.
 */
(() => {
  "use strict";
  const KEY = "defenx_detection_events_v1";
  const PREF = "defenx_detection_alerts_v1";
  const CFG = "defenx_alert_config_v1";
  const panel = document.getElementById("detectionEventsPanel");
  if (!panel) return;
  const core = window.DEFENX_VISION_CORE;
  const list = document.getElementById("detectionEventList");
  const status = document.getElementById("detectionAlertStatus");
  const toggle = document.getElementById("detectionAlertToggle");
  const permission = document.getElementById("detectionPermissionBtn");
  const clear = document.getElementById("detectionClearBtn");
  const vehicleToggle = document.getElementById("detectionVehicleToggle");
  const objectToggle = document.getElementById("detectionObjectToggle");
  const demoMode = location.pathname === "/demo" || new URLSearchParams(location.search).get("demo") === "1";
  const LABELS = {
    unknown_person: "UNKNOWN PERSON", registered_no_mask: "REGISTERED PERSON WITHOUT MASK",
    unknown_no_mask: "UNKNOWN PERSON WITHOUT MASK", vehicle_detected: "VEHICLE DETECTED", object_detected: "OBJECT DETECTED"
  };

  const localExport = document.createElement("button");
  localExport.type = "button"; localExport.id = "detectionExportBtn"; localExport.textContent = "EXPORT CSV";
  clear.insertAdjacentElement("beforebegin", localExport);

  function downloadCSV(filename, rows) {
    const csv = rows.map(row => row.map(value => '"' + String(value ?? "").replace(/"/g, '""') + '"').join(",")).join("\r\n");
    const blob = new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob), link = document.createElement("a");
    link.href = url; link.download = filename;
    document.body.appendChild(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }
  const gpsText = g => g ? g.lat.toFixed(5) + ", " + g.lon.toFixed(5) + (g.accuracy_m != null ? " (±" + Math.round(g.accuracy_m) + " m)" : " (accuracy n/a)") : "GPS unavailable";
  localExport.addEventListener("click", () => {
    downloadCSV("defenx-detection-events-local.csv", [
      ["Time", "Category", "Status", "Subject", "Mask", "Confidence", "Camera", "GPS", "Accuracy (m)"],
      ...events.map(e => [e.at, e.label || e.type, e.status || "", e.subject || "", e.mask || "",
        e.confidence != null ? Math.round(e.confidence * 100) + "%" : "", e.camera ? e.camera.label : "",
        e.gps ? e.gps.lat + "," + e.gps.lon : "unavailable", e.gps && e.gps.accuracy_m != null ? e.gps.accuracy_m : ""])
    ]);
  });

  // Admin export: one button asks for PDF or Excel, then exports the same protected event data.
  const auditTools = document.getElementById("detectionAuditTools");
  const auditExport = document.getElementById("exportDetectionAuditBtn");
  if (auditTools && auditExport) {
    auditExport.textContent = "EXPORT PERSON EVENTS";
    auditExport.setAttribute("aria-haspopup", "dialog");
    function chooseExportFormat() {
      return new Promise(resolve => {
        const overlay = document.createElement("div");
        overlay.setAttribute("role", "presentation");
        overlay.style.cssText = "position:fixed;inset:0;z-index:10050;background:rgba(0,0,0,.72);display:grid;place-items:center;padding:18px";
        const box = document.createElement("div");
        box.setAttribute("role", "dialog"); box.setAttribute("aria-modal", "true"); box.setAttribute("aria-label", "Choose export format");
        box.style.cssText = "width:min(360px,100%);padding:22px;background:#101b27;color:#eef5fb;border:1px solid #35516a;border-radius:12px;box-shadow:0 18px 60px #0009;font:14px system-ui";
        const heading = document.createElement("h3"); heading.textContent = "EXPORT PERSON EVENTS"; heading.style.cssText = "margin:0 0 8px;font-size:16px";
        const note = document.createElement("p"); note.textContent = "Choose a file format. The stored event data will be included."; note.style.cssText = "margin:0 0 18px;color:#b9c8d6;line-height:1.5";
        const actions = document.createElement("div"); actions.style.cssText = "display:flex;gap:10px;flex-wrap:wrap";
        const makeButton = (label, value) => { const button = document.createElement("button"); button.type = "button"; button.textContent = label; button.style.cssText = "flex:1;min-width:110px;padding:11px;border:1px solid #52718c;border-radius:8px;background:#18334a;color:#fff;font-weight:700;cursor:pointer"; button.addEventListener("click", () => { overlay.remove(); resolve(value); }); return button; };
        actions.append(makeButton("PDF", "pdf"), makeButton("EXCEL", "excel"));
        const cancel = document.createElement("button"); cancel.type = "button"; cancel.textContent = "CANCEL"; cancel.style.cssText = "margin-top:12px;width:100%;padding:9px;border:0;background:transparent;color:#aebdca;cursor:pointer";
        cancel.addEventListener("click", () => { overlay.remove(); resolve(null); });
        overlay.addEventListener("click", event => { if (event.target === overlay) { overlay.remove(); resolve(null); } });
        box.append(heading, note, actions, cancel); overlay.append(box); document.body.append(overlay);
        actions.querySelector("button").focus();
      });
    }
    const columns = ["Timestamp", "User", "Role", "Event", "Category", "Status", "Confidence", "Camera", "GPS", "Details"];
    function buildRows(logs) {
      return logs.filter(i => ["PERSON_DETECTED", "PERSON_CLEARED", "DETECTION_ALERT"].includes(i.action)).map(i => {
        let a = null;
        if (i.action === "DETECTION_ALERT") { try { a = JSON.parse(i.details); } catch (_) {} }
        return [i.created_at || "", i.display_name || i.username || "", i.role || "", i.action || "",
          a ? a.label || "" : "", a ? a.status || "" : "",
          a && Number.isFinite(Number(a.confidence)) ? Math.round(Number(a.confidence) * 100) + "%" : "",
          a && a.camera ? a.camera.label || "" : "", a ? gpsText(a.gps) : "", a ? "" : i.details || ""];
      });
    }
    function xmlEscape(value) {
      return String(value == null ? "" : value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
    }
    function exportExcel(rows) {
      const all = [columns, ...rows];
      const xmlRows = all.map(row => "<Row>" + row.map(value => '<Cell><Data ss:Type="String">' + xmlEscape(value) + "</Data></Cell>").join("") + "</Row>").join("");
      const xml = '<?xml version="1.0" encoding="UTF-8"?><?mso-application progid="Excel.Sheet"?>' +
        '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">' +
        '<Worksheet ss:Name="Person Events"><Table>' + xmlRows + "</Table></Worksheet></Workbook>";
      const blob = new Blob(["\uFEFF", xml], { type: "application/vnd.ms-excel;charset=utf-8" });
      const url = URL.createObjectURL(blob), link = document.createElement("a");
      link.href = url; link.download = "defenx-person-events.xls"; document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
    }
    function exportPdf(rows) {
      const clean = value => String(value == null ? "" : value).normalize("NFKD").replace(/[^\x20-\x7E]/g, "?").replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
      const lines = ["DEFENX - PERSON EVENTS", "Generated: " + new Date().toLocaleString(), "", columns.join(" | "), "-".repeat(110)];
      rows.forEach((row, rowIndex) => {
        lines.push("EVENT " + (rowIndex + 1));
        row.forEach((value, columnIndex) => {
          const field = columns[columnIndex] || ("Field " + (columnIndex + 1));
          const fullValue = String(value == null ? "" : value).replace(/\s+/g, " ");
          const prefix = field + ": ";
          const width = 105 - prefix.length;
          if (!fullValue) { lines.push(prefix); return; }
          for (let offset = 0; offset < fullValue.length; offset += width) {
            lines.push((offset === 0 ? prefix : "  ") + fullValue.slice(offset, offset + width));
          }
        });
        lines.push("");
      });
      if (!rows.length) lines.push("No person events found for the selected export.");
      const pages = [];
      for (let i = 0; i < lines.length; i += 48) pages.push(lines.slice(i, i + 48));
      const objects = [null, "<< /Type /Catalog /Pages 2 0 R >>", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", "<< /ProcSet [/PDF /Text] >>"];
      const pageRefs = [];
      pages.forEach((page, index) => {
        const pageId = 5 + index * 2, streamId = pageId + 1; pageRefs.push(pageId + " 0 R");
        const commands = ["BT", "/F1 8 Tf", "40 800 Td", "11 TL", ...page.map((line, n) => (n ? "T*" : "") + "(" + clean(line) + ") Tj"), "ET"].join("\n");
        objects[pageId] = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents " + streamId + " 0 R >>";
        objects[streamId] = "<< /Length " + commands.length + " >>\nstream\n" + commands + "\nendstream";
      });
      objects[2] = "<< /Type /Pages /Kids [" + pageRefs.join(" ") + "] /Count " + pages.length + " >>";
      let pdf = "%PDF-1.4\n", offsets = [0];
      for (let id = 1; id < objects.length; id++) { offsets[id] = pdf.length; pdf += id + " 0 obj\n" + objects[id] + "\nendobj\n"; }
      const xref = pdf.length; pdf += "xref\n0 " + objects.length + "\n0000000000 65535 f \n";
      for (let id = 1; id < objects.length; id++) pdf += String(offsets[id]).padStart(10, "0") + " 00000 n \n";
      pdf += "trailer\n<< /Size " + objects.length + " /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF";
      const blob = new Blob([pdf], { type: "application/pdf" });
      const url = URL.createObjectURL(blob), link = document.createElement("a");
      link.href = url; link.download = "defenx-person-events.pdf"; document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    }
    auditExport.addEventListener("click", async () => {
      const format = await chooseExportFormat();
      if (!format) return;
      auditExport.disabled = true; auditExport.textContent = "PREPARING…";
      try {
        const response = await fetch("/api/audit?limit=5000", { credentials: "same-origin", cache: "no-store" });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Admin access required");
        // Person-presence transitions are stored in /api/audit, while rich
        // classified alerts are also exposed by /api/detection-alerts.
        const rows = buildRows(Array.isArray(data.logs) ? data.logs : []);
        // Include events held in this browser as well. The dashboard keeps a
        // local event history for offline/rejected sync cases, so server-only
        // exports can otherwise be empty even while the panel shows events.
        const localRows = events.map(e => {
          const isAlert = e.type === "ALERT";
          return [
            e.at || "", "", "", isAlert ? "DETECTION_ALERT" :
              (e.type === "PERSON_PRESENT" ? "PERSON_DETECTED" : "PERSON_CLEARED"),
            e.label || e.category || "", e.status || "",
            Number.isFinite(Number(e.confidence)) && e.confidence != null ? Math.round(Number(e.confidence) * 100) + "%" : "",
            e.camera && e.camera.label ? e.camera.label : "", gpsText(e.gps),
            [e.subject, e.mask, e.synced === false ? "Not synced to server" : ""].filter(Boolean).join(" • ")
          ];
        });
        const existingKeys = new Set(rows.map(r => [r[0], r[3], r[4], r[5]].join("|")));
        for (const row of localRows) {
          const key = [row[0], row[3], row[4], row[5]].join("|");
          if (!existingKeys.has(key)) { rows.push(row); existingKeys.add(key); }
        }
        const alertResponse = await fetch("/api/detection-alerts?limit=500", {
          credentials: "same-origin", cache: "no-store"
        });
        if (alertResponse.ok) {
          const alertData = await alertResponse.json();
          const alertRows = (Array.isArray(alertData.alerts) ? alertData.alerts : []).map(a => [
            a.at || "", "", "", "DETECTION_ALERT", a.label || a.category || "",
            a.status || "", Number.isFinite(Number(a.confidence)) ? Math.round(Number(a.confidence) * 100) + "%" : "",
            a.camera && a.camera.label ? a.camera.label : "", gpsText(a.gps),
            [a.subject, a.mask, a.live_verified === true ? "Live verified" : ""].filter(Boolean).join(" • ")
          ]);
          const seen = new Set(rows.map(r => [r[0], r[3], r[4], r[5]].join("|")));
          for (const row of alertRows) {
            const key = [row[0], row[3], row[4], row[5]].join("|");
            if (!seen.has(key)) { rows.push(row); seen.add(key); }
          }
        }
        rows.sort((a, b) => String(b[0]).localeCompare(String(a[0])));
        if (format === "pdf") exportPdf(rows); else exportExcel(rows);
        status.textContent = rows.length ? "Person events exported (" + format.toUpperCase() + ")" : "Export created • no person events found";
      } catch (error) { status.textContent = error.message || "Could not export admin events"; }
      finally { auditExport.disabled = false; auditExport.textContent = "EXPORT PERSON EVENTS"; }
    });
  }

  let enabled = false;
  try { enabled = localStorage.getItem(PREF) === "1"; } catch (_) {}
  let cfg = { vehicles: false, objects: false, objectClasses: core ? core.DEFAULT_ALERT_OBJECTS.slice() : [] };
  try { const saved = JSON.parse(localStorage.getItem(CFG) || "null"); if (saved) { cfg.vehicles = !!saved.vehicles; cfg.objects = !!saved.objects; } } catch (_) {}
  let lastPresent = null;
  let events = readEvents();
  const gate = core ? new core.AlertGate(6000) : null;

  function readEvents() {
    try {
      const value = JSON.parse(localStorage.getItem(KEY) || "[]");
      return Array.isArray(value) ? value.filter(x => x && typeof x.at === "string" && typeof x.type === "string").slice(0, 50) : [];
    } catch (_) { return []; }
  }
  function save() { try { localStorage.setItem(KEY, JSON.stringify(events.slice(0, 50))); } catch (_) {} }
  const escapeText = v => String(v == null ? "" : v).replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

  function render() {
    toggle.setAttribute("aria-pressed", String(enabled));
    toggle.textContent = enabled ? "ALERTS ON" : "ALERTS OFF";
    if (vehicleToggle) { vehicleToggle.textContent = "VEHICLE ALERTS " + (cfg.vehicles ? "ON" : "OFF"); vehicleToggle.setAttribute("aria-pressed", String(cfg.vehicles)); }
    if (objectToggle) { objectToggle.textContent = "OBJECT ALERTS " + (cfg.objects ? "ON" : "OFF"); objectToggle.setAttribute("aria-pressed", String(cfg.objects)); }
    if (!status.dataset.sticky) status.textContent = enabled
      ? (("Notification" in window && Notification.permission === "granted") ? "Operator alerts enabled" : "Event logging enabled • browser permission not granted")
      : "Event logging active • notifications disabled";
    if (!events.length) { list.innerHTML = '<div class="detectionEmpty">No detection events recorded yet.</div>'; return; }
    list.innerHTML = events.map(item => {
      const when = escapeText(new Date(item.at).toLocaleString());
      if (item.type === "ALERT") {
        const bits = [item.status, item.subject && item.subject !== "UNKNOWN" ? item.subject : null, item.mask,
          item.confidence != null ? Math.round(item.confidence * 100) + "% confidence" : null,
          item.camera && item.camera.label, gpsText(item.gps)].filter(Boolean).map(escapeText).join(" • ");
        return '<div class="detectionEvent alert"><span class="detectionEventMark">▲</span><span><b>' + escapeText(item.label) + '</b><small>' + when + ' • ' + bits + (item.synced === false ? " • not synced" : "") + '</small></span></div>';
      }
      return '<div class="detectionEvent"><span class="detectionEventMark">' + (item.type === "PERSON_PRESENT" ? "●" : "○") + '</span><span><b>' + escapeText(item.label) + '</b><small>' + when + '</small></span></div>';
    }).join("");
  }

  /* ---------- context attached to every alert ---------- */
  function currentGps() {
    const phone = window.DEFENX_PHONE_GPS_LATEST;
    if (phone && Number.isFinite(phone.lat) && Number.isFinite(phone.lon) && Date.now() - (phone.timestamp || 0) < 15000)
      return { lat: phone.lat, lon: phone.lon, accuracy_m: Number.isFinite(phone.accuracy) ? phone.accuracy : null };
    const t = window.defenxLatestTelemetry;
    if (t && t.gps_fix === true && t.gps_source === "ROVER_DEVICE" && Number.isFinite(Number(t.lat)) && Number.isFinite(Number(t.lon)))
      return { lat: Number(t.lat), lon: Number(t.lon), accuracy_m: Number.isFinite(Number(t.gps_accuracy_m)) && t.gps_accuracy_m !== null ? Number(t.gps_accuracy_m) : null };
    return null; // never fabricate a location
  }
  function cameraRef() {
    const el = document.getElementById("roverRealCamera");
    if (el && el.tagName === "VIDEO" && el.srcObject) return { label: "PHONE CAMERA", source: "phone" };
    const t = window.defenxLatestTelemetry;
    return { label: ((t && t.device_id) || "ROVER-01") + " CAMERA", source: "rover" };
  }

  /* ---------- recording ---------- */
  function notify(title, body) {
    if (enabled && "Notification" in window && Notification.permission === "granted" && !document.hidden) {
      try { new Notification(title, { body }); } catch (_) {}
    }
  }
  function send(event) {
    if (demoMode) return;
    fetch("/api/detection-alerts", {
      method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, keepalive: true,
      body: JSON.stringify({
        category: event.category, status: event.status, confidence: event.confidence, subject: event.subject, mask: event.mask,
        live_verified: event.liveVerified === true, source: "live_camera", camera: event.camera,
        gps: event.gps ? { lat: event.gps.lat, lon: event.gps.lon, accuracy: event.gps.accuracy_m } : null
      })
    }).then(async response => {
      if (response.ok) { event.synced = true; save(); render(); }
      else { status.dataset.sticky = "1"; status.textContent = "Alert saved locally • admin sync rejected (" + response.status + ")"; }
    }).catch(() => { status.dataset.sticky = "1"; status.textContent = "Alert saved locally • admin sync unavailable"; });
  }
  function offer(a) {
    if (demoMode || !gate || !LABELS[a.category]) return false;
    const now = performance.now();
    gate.sweep(now);
    if (!gate.offer(a.category, a.trackId, now)) return false; // same continuous detection: already alerted
    const event = {
      type: "ALERT", category: a.category, label: LABELS[a.category], status: a.status,
      confidence: Math.max(0, Math.min(1, Number(a.confidence) || 0)), subject: a.subject || null, mask: a.mask || null,
      camera: cameraRef(), gps: currentGps(), liveVerified: a.live === true, at: new Date().toISOString(), synced: false
    };
    events.unshift(event); events = events.slice(0, 50); save(); render();
    send(event);
    notify("DEFENX • " + event.label, event.status + " • " + Math.round(event.confidence * 100) + "% • " + gpsText(event.gps));
    window.dispatchEvent(new CustomEvent("defenx-alert", { detail: event }));
    return true;
  }
  window.DEFENX_ALERTS = { offer, config: () => cfg, gps: currentGps, camera: cameraRef };

  function recordPresence(type) {
    events.unshift({ type, label: type === "PERSON_PRESENT" ? "LIVE PERSON DETECTED • review camera view" : "LIVE PERSON NO LONGER DETECTED", at: new Date().toISOString() });
    events = events.slice(0, 50); save(); render();
    if (!demoMode) {
      fetch("/api/detection-events", {
        method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type }), keepalive: true
      }).then(r => { if (!r.ok) { status.dataset.sticky = "1"; status.textContent = "Local event saved • admin sync requires an authenticated session"; } })
        .catch(() => { status.dataset.sticky = "1"; status.textContent = "Local event saved • admin sync unavailable"; });
    }
    if (type === "PERSON_PRESENT") notify("DEFENX • Live person detected", "A verified live person is visible in the camera view.");
  }

  /* ---------- controls ---------- */
  toggle.addEventListener("click", () => {
    enabled = !enabled;
    try { localStorage.setItem(PREF, enabled ? "1" : "0"); } catch (_) {}
    delete status.dataset.sticky;
    if (enabled && "Notification" in window && Notification.permission === "default") { status.dataset.sticky = "1"; status.textContent = "Use ENABLE BROWSER NOTIFICATIONS to grant permission"; }
    render();
  });
  function saveCfg() { try { localStorage.setItem(CFG, JSON.stringify({ vehicles: cfg.vehicles, objects: cfg.objects })); } catch (_) {} render(); }
  if (vehicleToggle) vehicleToggle.addEventListener("click", () => { cfg.vehicles = !cfg.vehicles; saveCfg(); });
  if (objectToggle) objectToggle.addEventListener("click", () => { cfg.objects = !cfg.objects; saveCfg(); });
  permission.addEventListener("click", async () => {
    status.dataset.sticky = "1";
    if (!("Notification" in window)) { status.textContent = "Browser notifications are not supported"; return; }
    try { const r = await Notification.requestPermission(); status.textContent = r === "granted" ? "Browser notifications permitted" : "Browser notification permission not granted"; }
    catch (_) { status.textContent = "Could not request notification permission"; }
  });
  clear.addEventListener("click", () => { events = []; save(); delete status.dataset.sticky; render(); });
  window.addEventListener("defenx-ai-detection", event => {
    const present = Number(event.detail && event.detail.human || 0) > 0;
    if (lastPresent === null) { lastPresent = present; if (present) recordPresence("PERSON_PRESENT"); return; }
    if (present !== lastPresent) { lastPresent = present; recordPresence(present ? "PERSON_PRESENT" : "PERSON_CLEARED"); }
  });

  // Administrators can review stored alerts from earlier sessions.
  async function loadHistory() {
    if (demoMode) return;
    try {
      const response = await fetch("/api/detection-alerts?limit=50", { credentials: "same-origin", cache: "no-store" });
      if (!response.ok) return;
      const data = await response.json();
      const remote = (data.alerts || []).map(a => ({
        type: "ALERT", category: a.category, label: a.label, status: a.status, confidence: a.confidence, subject: a.subject,
        mask: a.mask, camera: a.camera, gps: a.gps, at: a.at, synced: true
      }));
      const keep = events.filter(e => e.type !== "ALERT" || e.synced === false);
      events = keep.concat(remote).sort((x, y) => String(y.at).localeCompare(String(x.at))).slice(0, 50);
      save(); render();
    } catch (_) { /* history is optional */ }
  }
  render();
  loadHistory();
})();