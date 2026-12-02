(() => {
  "use strict";

  const columns = [
    "Event time", "Username", "Display name", "Role", "Login date/time",
    "Logout date/time", "Event / activity", "IP address", "Device / browser",
    "Category", "Status", "Confidence", "Camera", "GPS", "Details"
  ];
  const button = document.getElementById("exportDetectionAuditBtn");
  const tools = document.getElementById("detectionAuditTools");
  if (!button || !tools) return;

  const status = document.createElement("small");
  status.id = "detectionAuditExportStatus";
  status.setAttribute("role", "status");
  status.style.cssText = "display:block;margin-top:8px;color:#aebdca;min-height:1em";
  tools.appendChild(status);

  const clean = value => String(value == null ? "" : value).replace(/\s+/g, " ").trim();
  const dateText = value => {
    if (!value) return "";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? clean(value) : date.toLocaleString();
  };
  const gpsText = gps => {
    if (!gps || typeof gps !== "object") return "";
    const lat = Number(gps.lat), lon = Number(gps.lon ?? gps.lng ?? gps.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return "";
    const accuracy = Number(gps.accuracy_m);
    return lat.toFixed(5) + ", " + lon.toFixed(5) +
      (Number.isFinite(accuracy) ? " (±" + Math.round(accuracy) + " m)" : "");
  };
  const parseDetails = value => {
    if (value && typeof value === "object") return value;
    if (typeof value === "string") {
      try { const parsed = JSON.parse(value); return parsed && typeof parsed === "object" ? parsed : null; }
      catch (_) { return null; }
    }
    return null;
  };

  function sessionTimes(logs) {
    const sessions = new Map();
    logs.filter(item => item && (item.action === "LOGIN" || item.action === "LOGOUT")).forEach(item => {
      const username = clean(item.username || "unknown");
      const key = username + "|" + clean(item.session_id || ("legacy-" + item.created_at));
      if (!sessions.has(key)) sessions.set(key, { login: "", logout: "" });
      const session = sessions.get(key);
      const field = item.action === "LOGIN" ? "login" : "logout";
      if (!session[field] || clean(item.created_at) < clean(session[field])) session[field] = item.created_at;
    });
    return sessions;
  }

  function toRow(item, sessions) {
    const action = clean(item.action || item.event_type || item.type || "ACTIVITY").toUpperCase();
    const details = parseDetails(item.details) || {};
    const username = clean(item.username || item.user || "—");
    const key = username + "|" + clean(item.session_id || ("legacy-" + item.created_at));
    const session = sessions.get(key) || {};
    const confidence = details.confidence ?? item.confidence;
    const camera = details.camera || item.camera;
    const gps = details.gps || item.gps;
    const extra = [
      details.subject, details.mask,
      details.live_verified === true ? "Live verified" : "",
      typeof item.details === "string" && !parseDetails(item.details) ? item.details : ""
    ].filter(Boolean).join(" • ");
    return [
      dateText(item.created_at || item.at || item.timestamp),
      username,
      clean(item.display_name || details.display_name),
      clean(item.role || details.role),
      dateText(session.login || (action === "LOGIN" ? item.created_at : "")),
      dateText(session.logout || (action === "LOGOUT" ? item.created_at : "")),
      action,
      clean(item.ip_address || details.ip_address),
      clean(item.user_agent || details.user_agent),
      clean(details.label || details.category || item.category),
      clean(details.status || item.status),
      confidence != null && Number.isFinite(Number(confidence)) ? Math.round(Number(confidence) * 100) + "%" : "",
      clean(typeof camera === "string" ? camera : camera && (camera.label || camera.name)),
      gpsText(gps),
      clean(extra || (typeof item.details === "string" ? item.details : ""))
    ];
  }

  async function collectExportRows() {
    const response = await fetch("/api/audit?limit=5000", {
      credentials: "same-origin", cache: "no-store"
    });
    const data = await response.json();
    if (!response.ok || data.ok !== true || !Array.isArray(data.logs)) {
      throw new Error(data.error || data.warning || "Could not read stored administrator audit events.");
    }
    const logs = data.logs.filter(item => item && typeof item === "object");
    const sessions = sessionTimes(logs);
    const rows = logs.map(item => toRow(item, sessions))
      .filter(row => row[0] || row[6])
      .sort((a, b) => {
        const da = new Date(a[0]).getTime() || 0, db = new Date(b[0]).getTime() || 0;
        return db - da;
      });
    return { rows, warning: data.warning || "" };
  }

  function pdfEscape(value) {
    return clean(value).normalize("NFKD").replace(/[^\x20-\x7E]/g, "?")
      .replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  }
  function exportPdf(rows) {
    const lines = [
      "DEFENX - ADMIN PERSON & ACTIVITY AUDIT",
      "Generated: " + new Date().toLocaleString(),
      "Records: " + rows.length,
      "Includes login/logout timestamps, user role and recorded account activities.",
      ""
    ];
    rows.forEach((row, index) => {
      lines.push("RECORD " + (index + 1));
      columns.forEach((column, ci) => {
        const value = clean(row[ci]) || "—";
        const prefix = column + ": ";
        const width = Math.max(24, 92 - prefix.length);
        for (let offset = 0; offset < value.length; offset += width) {
          lines.push((offset ? "  " : prefix) + value.slice(offset, offset + width));
        }
      });
      lines.push("");
    });
    if (!rows.length) lines.push("No audit records were returned by the server.");
    const pages = [];
    for (let i = 0; i < lines.length; i += 52) pages.push(lines.slice(i, i + 52));
    const objects = [null, "<< /Type /Catalog /Pages 2 0 R >>", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
    const refs = [];
    pages.forEach((page, index) => {
      const pageId = 4 + index * 2, streamId = pageId + 1;
      refs.push(pageId + " 0 R");
      const commands = ["BT", "/F1 8 Tf", "40 800 Td", "11 TL",
        ...page.map((line, n) => (n ? "T*" : "") + "(" + pdfEscape(line) + ") Tj"), "ET"].join("\n");
      objects[pageId] = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents " + streamId + " 0 R >>";
      objects[streamId] = "<< /Length " + commands.length + " >>\nstream\n" + commands + "\nendstream";
    });
    objects[2] = "<< /Type /Pages /Kids [" + refs.join(" ") + "] /Count " + pages.length + " >>";
    let pdf = "%PDF-1.4\n";
    const offsets = [0];
    for (let id = 1; id < objects.length; id++) {
      offsets[id] = pdf.length;
      pdf += id + " 0 obj\n" + objects[id] + "\nendobj\n";
    }
    const xref = pdf.length;
    pdf += "xref\n0 " + objects.length + "\n0000000000 65535 f \n";
    for (let id = 1; id < objects.length; id++) pdf += String(offsets[id]).padStart(10, "0") + " 00000 n \n";
    pdf += "trailer\n<< /Size " + objects.length + " /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF";
    const url = URL.createObjectURL(new Blob([pdf], { type: "application/pdf" }));
    const link = document.createElement("a");
    link.href = url; link.download = "defenx-person-events.pdf";
    document.body.appendChild(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2500);
  }

  button.textContent = "EXPORT PERSON EVENTS";
  button.addEventListener("click", async () => {
    button.disabled = true;
    const original = button.textContent;
    button.textContent = "PREPARING EXPORT…";
    status.textContent = "Loading protected audit history…";
    try {
      const result = await collectExportRows();
      const format = window.confirm("Choose OK for Excel (.xlsx), or Cancel for PDF.") ? "excel" : "pdf";
      if (format === "excel") {
        if (typeof window.DEFENX_XLSX_EXPORT !== "function") throw new Error("Excel export module did not load. Reload the dashboard and try again.");
        window.DEFENX_XLSX_EXPORT(result.rows, columns, {
          sheetName: "Person & Activity Audit",
          filename: "defenx-person-events.xlsx",
          emptyMessage: "No audit records were returned by the server."
        });
      } else exportPdf(result.rows);
      status.textContent = result.rows.length + " audit records exported to " + format.toUpperCase() +
        (result.warning ? " • " + result.warning : "");
    } catch (error) {
      status.textContent = error.message || "Could not export audit history.";
    } finally {
      button.disabled = false;
      button.textContent = original;
    }
  });
})();