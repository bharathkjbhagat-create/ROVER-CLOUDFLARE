(() => {
  "use strict";

  const columns = [
    "Event date/time", "Username", "Display name", "Role",
    "Login date/time", "Logout date/time", "Activity / event",
    "Event details", "IP address", "Device / browser",
    "Category", "Status", "Confidence", "Camera", "GPS"
  ];
  const button = document.getElementById("exportDetectionAuditBtn");
  const tools = document.getElementById("detectionAuditTools");
  if (!button || !tools) return;
  const redundantLoginExport = document.getElementById("exportLoginHistoryBtn");
  if (redundantLoginExport) redundantLoginExport.remove();

  const status = document.createElement("small");
  status.id = "detectionAuditExportStatus";
  status.setAttribute("role", "status");
  status.style.cssText = "display:block;margin-top:8px;color:#aebdca;min-height:1em";
  tools.appendChild(status);
  button.textContent = "EXPORT AUDIT REPORT";

  const text = value => String(value == null ? "" : value).replace(/\s+/g, " ").trim();
  const isoTime = value => {
    if (!value) return "";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? text(value) : date.toLocaleString();
  };
  const gpsText = gps => {
    if (!gps || typeof gps !== "object") return "";
    const lat = Number(gps.lat), lon = Number(gps.lon);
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
  const confidenceText = value => {
    if (value === null || value === undefined || value === "") return "";
    const number = Number(value);
    if (!Number.isFinite(number)) return text(value);
    return Math.round((number <= 1 ? number * 100 : number)) + "%";
  };
  const readLocalEvents = () => {
    try {
      const value = JSON.parse(localStorage.getItem("defenx_detection_events_v1") || "[]");
      return Array.isArray(value) ? value.filter(item => item && item.at && item.type).slice(0, 500) : [];
    } catch (_) { return []; }
  };

  function chooseExportFormat() {
    return new Promise(resolve => {
      const overlay = document.createElement("div");
      overlay.setAttribute("role", "presentation");
      overlay.style.cssText = "position:fixed;inset:0;z-index:10050;background:rgba(0,0,0,.72);display:grid;place-items:center;padding:18px";
      const box = document.createElement("div");
      box.setAttribute("role", "dialog");
      box.setAttribute("aria-modal", "true");
      box.setAttribute("aria-label", "Choose export format");
      box.style.cssText = "width:min(360px,100%);padding:22px;background:#101b27;color:#eef5fb;border:1px solid #35516a;border-radius:12px;box-shadow:0 18px 60px #0009;font:14px system-ui";
      const heading = document.createElement("h3");
      heading.textContent = "EXPORT ADMIN ACTIVITY";
      heading.style.cssText = "margin:0 0 8px;font-size:16px";
      const note = document.createElement("p");
      note.textContent = "Includes user sessions, login/logout times, audit activities and person-detection events.";
      note.style.cssText = "margin:0 0 18px;color:#b9c8d6;line-height:1.5";
      const actions = document.createElement("div");
      actions.style.cssText = "display:flex;gap:10px;flex-wrap:wrap";
      const makeButton = (label, value) => {
        const item = document.createElement("button");
        item.type = "button";
        item.textContent = label;
        item.style.cssText = "flex:1;min-width:110px;padding:11px;border:1px solid #52718c;border-radius:8px;background:#18334a;color:#fff;font-weight:700;cursor:pointer";
        item.addEventListener("click", () => { overlay.remove(); resolve(value); });
        return item;
      };
      actions.append(makeButton("PDF", "pdf"), makeButton("EXCEL", "excel"), makeButton("CSV", "csv"));
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.textContent = "CANCEL";
      cancel.style.cssText = "margin-top:12px;width:100%;padding:9px;border:0;background:transparent;color:#aebdca;cursor:pointer";
      cancel.addEventListener("click", () => { overlay.remove(); resolve(null); });
      overlay.addEventListener("click", event => {
        if (event.target === overlay) { overlay.remove(); resolve(null); }
      });
      box.append(heading, note, actions, cancel);
      overlay.append(box);
      document.body.append(overlay);
      actions.querySelector("button").focus();
    });
  }

  function buildSessionIndex(logs) {
    const sessions = new Map();
    const byUser = new Map();
    logs.filter(item => item && (item.action === "LOGIN" || item.action === "LOGOUT")).forEach(item => {
      const username = text(item.username || "unknown");
      const key = item.session_id ? username + "|" + item.session_id :
        username + "|legacy|" + text(item.created_at) + "|" + item.action;
      if (!sessions.has(key)) sessions.set(key, { username, login: null, logout: null });
      const session = sessions.get(key);
      const slot = item.action === "LOGIN" ? "login" : "logout";
      if (slot === "login") {
        if (!session.login || text(item.created_at) < text(session.login.created_at)) session.login = item;
      } else if (!session.logout || text(item.created_at) > text(session.logout.created_at)) {
        session.logout = item;
      }
      if (!byUser.has(username)) byUser.set(username, []);
      if (!byUser.get(username).includes(session)) byUser.get(username).push(session);
    });
    return { sessions, byUser };
  }

  function sessionFor(item, index) {
    const username = text(item.username || "unknown");
    if (item.session_id) return index.sessions.get(username + "|" + item.session_id) || null;
    const at = new Date(item.created_at || item.at || 0).getTime();
    const candidates = index.byUser.get(username) || [];
    return candidates.filter(session => {
      const start = new Date(session.login?.created_at || session.logout?.created_at || 0).getTime();
      const end = session.logout ? new Date(session.logout.created_at).getTime() : Infinity;
      return Number.isFinite(at) && at >= start && at <= end;
    }).sort((a, b) => new Date(b.login?.created_at || 0) - new Date(a.login?.created_at || 0))[0] || null;
  }

  function makeRow(item, index, forcedAction) {
    const action = text(forcedAction || item.action || item.event_type || item.type || "ACTIVITY").toUpperCase();
    const payload = parseDetails(item.details) || item;
    const session = sessionFor(item, index);
    const identity = session && (session.login || session.logout) || item;
    const camera = payload.camera && typeof payload.camera === "object" ?
      (payload.camera.label || payload.camera.name || "") : (payload.camera || item.camera || "");
    const details = payload === item ? text(item.details) :
      [payload.subject, payload.mask, payload.live_verified === true ? "Live verified" : "",
       payload.message, payload.description].filter(Boolean).map(text).join(" • ") || text(item.details);
    const rawTime = item.created_at || item.at || item.timestamp;
    const row = [
      isoTime(rawTime),
      text(item.username || identity.username),
      text(item.display_name || identity.display_name),
      text(item.role || identity.role),
      isoTime(session && session.login && session.login.created_at),
      isoTime(session && session.logout && session.logout.created_at),
      action,
      details,
      text(item.ip_address || identity.ip_address),
      text(item.user_agent || identity.user_agent),
      text(payload.label || payload.category || item.category),
      text(payload.status || item.status),
      confidenceText(payload.confidence != null ? payload.confidence : item.confidence),
      text(camera),
      gpsText(payload.gps || item.gps)
    ];
    Object.defineProperty(row, "_sortMs", { value: Date.parse(rawTime || 0) || 0 });
    return row;
  }

  async function collectExportRows() {
    const auditResponse = await fetch("/api/audit?limit=5000", {
      credentials: "same-origin", cache: "no-store"
    });
    const auditData = await auditResponse.json();
    if (!auditResponse.ok || auditData.ok !== true || !Array.isArray(auditData.logs)) {
      throw new Error(auditData.error || auditData.warning || "Could not read stored administrator audit events.");
    }
    const warnings = [];
    if (auditData.warning) warnings.push(auditData.warning);
    let alerts = [];
    try {
      const response = await fetch("/api/detection-alerts?limit=5000", {
        credentials: "same-origin", cache: "no-store"
      });
      const data = await response.json();
      if (response.ok && data.ok === true && Array.isArray(data.alerts)) alerts = data.alerts;
      else warnings.push("Some detection-alert records were unavailable; audit events are still included.");
    } catch (_) {
      warnings.push("Detection-alert endpoint was unavailable; audit events are still included.");
    }

    const logs = auditData.logs.filter(item => item && typeof item === "object");
    const sessionIndex = buildSessionIndex(logs);
    const rows = [];
    const seen = new Set();
    const add = row => {
      if (!row[0] || !row[6]) return;
      const key = eventKey(row);
      if (!seen.has(key)) { seen.add(key); rows.push(row); }
    };

    // Do not filter to person events: export every audit event returned to the admin.
    logs.forEach(item => add(makeRow(item, sessionIndex)));
    alerts.forEach(alert => {
      if (!alert || typeof alert !== "object") return;
      const item = Object.assign({}, alert, {
        created_at: alert.created_at || alert.at,
        action: "DETECTION_ALERT",
        details: alert.details || {
          label: alert.label || alert.category,
          status: alert.status,
          confidence: alert.confidence,
          camera: alert.camera,
          gps: alert.gps,
          subject: alert.subject,
          mask: alert.mask
        }
      });
      add(makeRow(item, sessionIndex, "DETECTION_ALERT"));
    });
    readLocalEvents().forEach(event => {
      const action = event.type === "ALERT" ? "DETECTION_ALERT" :
        event.type === "PERSON_PRESENT" ? "PERSON_DETECTED" : "PERSON_CLEARED";
      const item = Object.assign({}, event, {
        created_at: event.at,
        action,
        details: {
          label: event.label || event.category,
          status: event.status,
          confidence: event.confidence,
          camera: event.camera,
          gps: event.gps,
          subject: event.subject,
          mask: event.mask,
          synced: event.synced
        }
      });
      add(makeRow(item, sessionIndex, action));
    });
    rows.sort((a, b) => (b._sortMs || new Date(b[0]).getTime() || 0) - (a._sortMs || new Date(a[0]).getTime() || 0));
    return { rows, warnings };
  }

  function exportPdf(rows) {
    const pdfEscape = value => String(value == null ? "" : value).replace(/\s+/g, " ").trim()
      .normalize("NFKD").replace(/[^\x20-\x7E]/g, "?")
      .replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
    const lines = [
      "DEFENX - ADMINISTRATOR ACTIVITY REPORT",
      "Generated: " + new Date().toLocaleString(),
      "Records: " + rows.length,
      "Includes login/logout sessions, all audit activities and person events.",
      ""
    ];
    rows.forEach((row, index) => {
      lines.push("RECORD " + (index + 1));
      columns.forEach((column, ci) => {
        const value = String(row[ci] == null ? "" : row[ci]).replace(/\s+/g, " ").trim() || "-";
        const prefix = column + ": ";
        const width = Math.max(24, 92 - prefix.length);
        for (let offset = 0; offset < value.length; offset += width) {
          lines.push((offset ? "  " : prefix) + value.slice(offset, offset + width));
        }
      });
      lines.push("");
    });
    if (!rows.length) lines.push("No audit or person-event records were returned by the server.");
    const pages = [];
    for (let i = 0; i < lines.length; i += 52) pages.push(lines.slice(i, i + 52));
    const objects = [null, "<< /Type /Catalog /Pages 2 0 R >>", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
    const refs = [];
    pages.forEach((page, index) => {
      const pageId = 4 + index * 2, streamId = pageId + 1;
      refs.push(pageId + " 0 R");
      const commands = ["BT", "/F1 8 Tf", "40 800 Td", "11 TL",
        ...page.map((line, lineIndex) => (lineIndex ? "T*" : "") + "(" + pdfEscape(line) + ") Tj"), "ET"].join("\n");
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
    link.href = url;
    link.download = "defenx-admin-activity-report.pdf";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2500);
  }

  function eventKey(row) {
    return [row[0], row[1], row[6], row[7], row[10], row[11]].join("\u001f");
  }

  function exportCsv(rows) {
    const csvCell = value => '"' + text(value).replace(/"/g, '""') + '"';
    const lines = [columns.map(csvCell).join(",")];
    rows.forEach(row => lines.push(columns.map((_, i) => csvCell(row[i])).join(",")));
    const url = URL.createObjectURL(new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "defenx-admin-activity-report.csv";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2500);
  }

  button.addEventListener("click", async () => {
    const format = await chooseExportFormat();
    if (!format) return;
    button.disabled = true;
    const original = button.textContent;
    button.textContent = "PREPARING REPORT…";
    status.textContent = "Collecting audit and session records…";
    try {
      const result = await collectExportRows();
      if (format === "pdf") exportPdf(result.rows);
      else if (format === "csv") exportCsv(result.rows);
      else {
        if (typeof window.DEFENX_XLSX_EXPORT !== "function") throw new Error("Excel export component is not available.");
        window.DEFENX_XLSX_EXPORT(result.rows, columns, {
          sheetName: "Admin Activity",
          filename: "defenx-admin-activity-report.xlsx",
          emptyMessage: "No audit or person-event records were returned by the server."
        });
      }
      status.textContent = result.rows.length + " records exported to " + format.toUpperCase() +
        (result.warnings.length ? " • " + result.warnings.join(" ") : "");
    } catch (error) {
      status.textContent = error && error.message ? error.message : "Could not export administrator activity.";
    } finally {
      button.disabled = false;
      button.textContent = original;
    }
  });
})();