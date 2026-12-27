(() => {
  "use strict";
  const columns = ["Username", "Display name", "Role", "Login date/time", "Logout date/time", "IP address", "Device / browser", "Login details", "Logout details"];
  const button = document.getElementById("exportLoginHistoryBtn");
  if (!button) return;
  const status = document.createElement("small");
  status.id = "loginHistoryExportStatus";
  status.setAttribute("role", "status");
  status.style.cssText = "display:block;margin-top:8px;color:#aebdca;min-height:1em";
  button.parentElement.appendChild(status);

  function safeText(value) { return String(value == null ? "" : value).replace(/\s+/g, " ").trim(); }
  function dateText(item) {
    if (!item || !item.created_at) return "";
    const date = new Date(item.created_at);
    return Number.isNaN(date.getTime()) ? safeText(item.created_at) : date.toLocaleString();
  }
  function collectSessions(logs) {
    const sessions = new Map();
    logs.filter(item => item && (item.action === "LOGIN" || item.action === "LOGOUT")).forEach(item => {
      const username = safeText(item.username || "unknown");
      const key = item.session_id ? username + "|" + item.session_id : username + "|legacy|" + safeText(item.created_at) + "|" + safeText(item.action);
      if (!sessions.has(key)) sessions.set(key, { username, login: null, logout: null });
      const session = sessions.get(key);
      const slot = item.action === "LOGIN" ? "login" : "logout";
      if (slot === "login") {
        if (!session.login || safeText(item.created_at) < safeText(session.login.created_at)) session.login = item;
      } else if (!session.logout || safeText(item.created_at) > safeText(session.logout.created_at)) {
        session.logout = item;
      }
    });
    return Array.from(sessions.values()).sort((a, b) =>
      safeText(b.login?.created_at || b.logout?.created_at).localeCompare(safeText(a.login?.created_at || a.logout?.created_at))
    ).map(session => {
      const identity = session.login || session.logout || {};
      return [
        session.username,
        safeText(identity.display_name),
        safeText(identity.role),
        dateText(session.login),
        dateText(session.logout),
        safeText((session.login || session.logout || {}).ip_address),
        safeText((session.login || session.logout || {}).user_agent),
        safeText(session.login?.details),
        safeText(session.logout?.details)
      ];
    });
  }
  function pdfEscape(value) {
    return safeText(value).normalize("NFKD").replace(/[^\x20-\x7E]/g, "?")
      .replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  }
  function exportPdf(rows) {
    const pageLines = [
      "DEFENX - LOGIN HISTORY",
      "Generated: " + new Date().toLocaleString(),
      "Retention: successful login/logout events from the last 7 days",
      "Records: " + rows.length,
      ""
    ];
    rows.forEach((row, index) => {
      pageLines.push("SESSION " + (index + 1));
      columns.forEach((column, ci) => {
        const value = safeText(row[ci]) || "-";
        const prefix = column + ": ";
        const width = 88 - prefix.length;
        for (let offset = 0; offset < value.length; offset += width) {
          pageLines.push((offset ? "  " : prefix) + value.slice(offset, offset + width));
        }
      });
      pageLines.push("");
    });
    if (!rows.length) pageLines.push("No login/logout records were returned by the server.");
    const pages = [];
    for (let i = 0; i < pageLines.length; i += 52) pages.push(pageLines.slice(i, i + 52));
    const objects = [null, "<< /Type /Catalog /Pages 2 0 R >>", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
    const refs = [];
    pages.forEach((lines, index) => {
      const pageId = 4 + index * 2, streamId = pageId + 1;
      refs.push(pageId + " 0 R");
      const commands = ["BT", "/F1 8 Tf", "40 800 Td", "11 TL",
        ...lines.map((line, lineIndex) => (lineIndex ? "T*" : "") + "(" + pdfEscape(line) + ") Tj"), "ET"].join("\n");
      objects[pageId] = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents " + streamId + " 0 R >>";
      objects[streamId] = "<< /Length " + commands.length + " >>\nstream\n" + commands + "\nendstream";
    });
    objects[2] = "<< /Type /Pages /Kids [" + refs.join(" ") + "] /Count " + pages.length + " >>";
    let pdf = "%PDF-1.4\n";
    const offsets = [0];
    for (let id = 1; id < objects.length; id++) { offsets[id] = pdf.length; pdf += id + " 0 obj\n" + objects[id] + "\nendobj\n"; }
    const xref = pdf.length;
    pdf += "xref\n0 " + objects.length + "\n0000000000 65535 f \n";
    for (let id = 1; id < objects.length; id++) pdf += String(offsets[id]).padStart(10, "0") + " 00000 n \n";
    pdf += "trailer\n<< /Size " + objects.length + " /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF";
    const url = URL.createObjectURL(new Blob([pdf], { type: "application/pdf" }));
    const link = document.createElement("a"); link.href = url; link.download = "defenx-login-history.pdf";
    document.body.appendChild(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 2500);
  }
  async function fetchRows() {
    const response = await fetch("/api/audit?limit=5000", { credentials: "same-origin", cache: "no-store" });
    const data = await response.json();
    if (!response.ok || data.ok !== true || !Array.isArray(data.logs)) {
      throw new Error(data.error || data.warning || "Unable to retrieve login history from the server.");
    }
    return collectSessions(data.logs);
  }
  const formatBar = document.createElement("div");
  formatBar.id = "loginHistoryExportFormats";
  formatBar.hidden = true;
  formatBar.style.cssText = "display:flex;gap:8px;flex-wrap:wrap;margin-top:8px";
  const excelBtn = document.createElement("button");
  excelBtn.type = "button";
  excelBtn.className = "mini";
  excelBtn.textContent = "Download Excel (.xlsx)";
  const pdfBtn = document.createElement("button");
  pdfBtn.type = "button";
  pdfBtn.className = "mini";
  pdfBtn.textContent = "Download PDF (.pdf)";
  const csvBtn = document.createElement("button");
  csvBtn.type = "button";
  csvBtn.className = "mini";
  csvBtn.textContent = "Download CSV (.csv)";
  formatBar.append(excelBtn, pdfBtn, csvBtn);
  button.parentElement.insertBefore(formatBar, status);

  function exportCsv(rows) {
    const csvCell = v => '"' + safeText(v).replace(/"/g, '""') + '"';
    const lines = [columns.map(csvCell).join(",")];
    rows.forEach(row => lines.push(columns.map((_, i) => csvCell(row[i])).join(",")));
    const url = URL.createObjectURL(new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a"); link.href = url; link.download = "defenx-login-history.csv";
    document.body.appendChild(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 2500);
  }

  async function runExport(format) {
    excelBtn.disabled = true;
    pdfBtn.disabled = true;
    csvBtn.disabled = true;
    button.disabled = true;
    const original = button.textContent;
    button.textContent = "PREPARING LOGIN HISTORY…";
    status.textContent = "";
    try {
      const rows = await fetchRows();
      if (format === "excel") {
        window.DEFENX_XLSX_EXPORT(rows, columns, {
          sheetName: "Login History",
          filename: "defenx-login-history.xlsx",
          emptyMessage: "No login/logout records were returned by the server."
        });
      } else if (format === "csv") exportCsv(rows);
      else exportPdf(rows);
      status.textContent = rows.length + " login sessions exported to " + format.toUpperCase() + ".";
      formatBar.hidden = true;
    } catch (error) {
      status.textContent = error.message || "Login history export failed.";
    } finally {
      excelBtn.disabled = false;
      pdfBtn.disabled = false;
      csvBtn.disabled = false;
      button.disabled = false;
      button.textContent = original;
    }
  }

  button.addEventListener("click", () => {
    formatBar.hidden = !formatBar.hidden;
    if (!formatBar.hidden) status.textContent = "Choose an export format below:";
  });
  excelBtn.addEventListener("click", () => runExport("excel"));
  pdfBtn.addEventListener("click", () => runExport("pdf"));
  csvBtn.addEventListener("click", () => runExport("csv"));
})();