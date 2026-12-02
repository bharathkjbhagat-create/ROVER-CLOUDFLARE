(() => {
  "use strict";
  const gpsText = g => {
    if (!g) return "GPS unavailable";
    const lat = Number(g.lat), lon = Number(g.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return "GPS unavailable";
    const accuracy = Number(g.accuracy_m);
    return lat.toFixed(5) + ", " + lon.toFixed(5) +
      (Number.isFinite(accuracy) ? " (±" + Math.round(accuracy) + " m)" : " (accuracy n/a)");
  };
  
  function readLocalEvents() {
    try {
      const value = JSON.parse(localStorage.getItem("defenx_detection_events_v1") || "[]");
      return Array.isArray(value) ? value.filter(item => item && typeof item.at === "string" && typeof item.type === "string").slice(0, 50) : [];
    } catch (_) { return []; }
  }
  const status = document.createElement("small");
  status.id = "detectionAuditExportStatus";
  status.setAttribute("role", "status");
  status.style.cssText = "display:block;margin-top:8px;color:#aebdca;min-height:1em";
  
    // Admin export: one button asks for PDF or Excel, then exports the same protected event data.
  const auditTools = document.getElementById("detectionAuditTools");
  const auditExport = document.getElementById("exportDetectionAuditBtn");
  if (auditTools && auditExport) {
    auditTools.appendChild(status);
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
      for (const event of readLocalEvents()) {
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
        else window.DEFENX_XLSX_EXPORT(rows, columns);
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


})();
