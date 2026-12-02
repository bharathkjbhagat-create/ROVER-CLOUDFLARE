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

  const gpsText = g => {
    if (!g) return "GPS unavailable";
    const lat = Number(g.lat), lon = Number(g.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return "GPS unavailable";
    const accuracy = Number(g.accuracy_m);
    return lat.toFixed(5) + ", " + lon.toFixed(5) +
      (Number.isFinite(accuracy) ? " (±" + Math.round(accuracy) + " m)" : " (accuracy n/a)");
  };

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
    function xmlText(value) {
      return String(value == null ? "" : value)
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "")
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
    }
    const zipCrcTable = (() => {
      const table = new Uint32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        table[n] = c >>> 0;
      }
      return table;
    })();
    function zipCrc32(bytes) {
      let crc = 0xFFFFFFFF;
      for (const byte of bytes) crc = zipCrcTable[(crc ^ byte) & 0xFF] ^ (crc >>> 8);
      return (crc ^ 0xFFFFFFFF) >>> 0;
    }
    function makeStoredZip(files) {
      const encoder = new TextEncoder(), localParts = [], centralParts = [];
      let localOffset = 0;
      for (const file of files) {
        const name = encoder.encode(file.name), data = encoder.encode(file.content);
        const crc = zipCrc32(data);
        const local = new Uint8Array(30 + name.length + data.length), lv = new DataView(local.buffer);
        lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true);
        lv.setUint16(6, 0x0800, true); lv.setUint16(8, 0, true);
        lv.setUint16(10, 0, true); lv.setUint16(12, 33, true);
        lv.setUint32(14, crc, true); lv.setUint32(18, data.length, true);
        lv.setUint32(22, data.length, true); lv.setUint16(26, name.length, true);
        lv.setUint16(28, 0, true); local.set(name, 30); local.set(data, 30 + name.length);
        localParts.push(local);
        const central = new Uint8Array(46 + name.length), cv = new DataView(central.buffer);
        cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true);
        cv.setUint16(6, 20, true); cv.setUint16(8, 0x0800, true);
        cv.setUint16(10, 0, true); cv.setUint16(12, 0, true); cv.setUint16(14, 33, true);
        cv.setUint32(16, crc, true); cv.setUint32(20, data.length, true);
        cv.setUint32(24, data.length, true); cv.setUint16(28, name.length, true);
        cv.setUint16(30, 0, true); cv.setUint16(32, 0, true); cv.setUint16(34, 0, true);
        cv.setUint16(36, 0, true); cv.setUint32(38, 0, true);
        cv.setUint32(42, localOffset, true); central.set(name, 46);
        centralParts.push(central); localOffset += local.length;
      }
      const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
      const end = new Uint8Array(22), ev = new DataView(end.buffer);
      ev.setUint32(0, 0x06054b50, true); ev.setUint16(4, 0, true);
      ev.setUint16(6, 0, true); ev.setUint16(8, files.length, true);
      ev.setUint16(10, files.length, true); ev.setUint32(12, centralSize, true);
      ev.setUint32(16, localOffset, true); ev.setUint16(20, 0, true);
      return new Blob([...localParts, ...centralParts, end], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      });
    }
    function exportExcel(rows) {
      const reportRows = rows.length ? rows : [["", "", "", "", "", "", "", "", "", "No person events were recorded."]];
      const all = [columns, ...reportRows];
      const cellRef = (column, row) => {
        let n = column + 1, name = "";
        while (n) { const rem = (n - 1) % 26; name = String.fromCharCode(65 + rem) + name; n = Math.floor((n - 1) / 26); }
        return name + row;
      };
      const sheetRows = all.map((row, ri) =>
        '<row r="' + (ri + 1) + '">' + row.map((value, ci) =>
          '<c r="' + cellRef(ci, ri + 1) + '" t="inlineStr"><is><t xml:space="preserve">' +
          xmlText(value) + '</t></is></c>'
        ).join("") + '</row>'
      ).join("");
      const lastRow = all.length;
      const sheet = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<dimension ref="A1:J' + lastRow + '"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
        '<sheetFormatPr defaultRowHeight="15"/><sheetData>' + sheetRows + '</sheetData>' +
        '<autoFilter ref="A1:J' + lastRow + '"/></worksheet>';
      const files = [
        {name:"[Content_Types].xml",content:'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
          '<Default Extension="xml" ContentType="application/xml"/>' +
          '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
          '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
          '</Types>'},
        {name:"_rels/.rels",content:'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
          '</Relationships>'},
        {name:"xl/workbook.xml",content:'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
          '<sheets><sheet name="Person Events" sheetId="1" r:id="rId1"/></sheets></workbook>'},
        {name:"xl/_rels/workbook.xml.rels",content:'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
          '</Relationships>'},
        {name:"xl/worksheets/sheet1.xml",content:sheet}
      ];
      const blob = makeStoredZip(files);
      const url = URL.createObjectURL(blob), link = document.createElement("a");
      link.href = url; link.download = "defenx-person-events.xlsx";
      document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 3000);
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
    function eventKey(row) {
      return [row[0], row[3], row[4], row[5], row[7], row[8], row[9]]
        .map(value => String(value == null ? "" : value)).join("\u001f");
    }
    function auditToRow(item) {
      const action = String(item.action || item.event_type || "").toUpperCase();
      let payload = null;
      if (typeof item.details === "string") {
        try { const parsed = JSON.parse(item.details); if (parsed && typeof parsed === "object") payload = parsed; } catch (_) {}
      } else if (item.details && typeof item.details === "object") payload = item.details;
      return [
        item.created_at || item.at || item.timestamp || "",
        item.display_name || item.username || "",
        item.role || "",
        action,
        payload ? (payload.label || payload.category || "") : (item.category || ""),
        payload ? (payload.status || "") : (item.status || ""),
        payload && payload.confidence != null && Number.isFinite(Number(payload.confidence)) ? Math.round(Number(payload.confidence) * 100) + "%" : "",
        payload && payload.camera ? (payload.camera.label || "") : (item.camera || ""),
        payload ? gpsText(payload.gps) : gpsText(item.gps),
        payload ? [payload.subject, payload.mask, payload.live_verified === true ? "Live verified" : ""].filter(Boolean).join(" • ") : (item.details || "")
      ];
    }
    async function collectExportRows() {
      const [auditResponse, alertResponse] = await Promise.all([
        fetch("/api/audit?limit=5000", { credentials: "same-origin", cache: "no-store" }),
        fetch("/api/detection-alerts?limit=5000", { credentials: "same-origin", cache: "no-store" })
      ]);
      const [auditData, alertData] = await Promise.all([auditResponse.json(), alertResponse.json()]);
      if (!auditResponse.ok || auditData.ok !== true || !Array.isArray(auditData.logs)) {
        throw new Error(auditData.error || "Could not read stored audit events");
      }
      if (!alertResponse.ok || alertData.ok !== true || !Array.isArray(alertData.alerts)) {
        throw new Error(alertData.error || "Could not read stored detection alerts");
      }
      const merged = [], seen = new Set();
      const add = row => {
        if (!row[0] || !row[3]) return;
        const key = eventKey(row);
        if (!seen.has(key)) { seen.add(key); merged.push(row); }
      };
      for (const item of auditData.logs) {
        const action = String(item && item.action || "").toUpperCase();
        if (["PERSON_DETECTED", "PERSON_CLEARED", "DETECTION_ALERT"].includes(action)) add(auditToRow(item));
      }
      for (const alert of alertData.alerts) {
        if (!alert || typeof alert !== "object") continue;
        add([
          alert.at || alert.created_at || "", "", "", "DETECTION_ALERT",
          alert.label || alert.category || "", alert.status || "",
          alert.confidence != null && Number.isFinite(Number(alert.confidence)) ? Math.round(Number(alert.confidence) * 100) + "%" : "",
          alert.camera && alert.camera.label ? alert.camera.label : "",
          gpsText(alert.gps),
          [alert.subject, alert.mask, alert.live_verified === true ? "Live verified" : ""].filter(Boolean).join(" • ")
        ]);
      }
      for (const event of events) {
        if (!event || !event.at) continue;
        add([
          event.at, "", "", event.type === "ALERT" ? "DETECTION_ALERT" :
            (event.type === "PERSON_PRESENT" ? "PERSON_DETECTED" : "PERSON_CLEARED"),
          event.label || event.category || "", event.status || "",
          event.confidence != null && Number.isFinite(Number(event.confidence)) ? Math.round(Number(event.confidence) * 100) + "%" : "",
          event.camera && event.camera.label ? event.camera.label : "",
          gpsText(event.gps),
          [event.subject, event.mask, event.synced === false ? "Not synced to server" : ""].filter(Boolean).join(" • ")
        ]);
      }
      merged.sort((a, b) => String(b[0]).localeCompare(String(a[0])));
      return merged;
    }
    auditExport.addEventListener("click", async () => {
      const format = await chooseExportFormat();
      if (!format) return;
      auditExport.disabled = true;
      auditExport.textContent = "PREPARING…";
      try {
        const rows = await collectExportRows();
        if (format === "pdf") exportPdf(rows);
        else exportExcel(rows);
        status.textContent = rows.length
          ? rows.length + " person events exported (" + format.toUpperCase() + ")"
          : "No person events are stored yet. An empty report was created.";
      } catch (error) {
        status.dataset.sticky = "1";
        status.textContent = error.message || "Could not export person events";
      } finally {
        auditExport.disabled = false;
        auditExport.textContent = "EXPORT PERSON EVENTS";
      }
    });;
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