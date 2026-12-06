"""Regression tests for the DEFENX administrator person-event exports."""
from base64 import b64decode
from io import BytesIO
from pathlib import Path
import re
import subprocess
import unittest
import xml.etree.ElementTree as ET
import zipfile

ROOT = Path(__file__).resolve().parents[1]
PUBLIC = ROOT / "public"
COLUMNS = ["Timestamp", "User", "Role", "Event", "Category", "Status",
           "Confidence", "Camera", "GPS", "Details"]
ROW = ["2026-12-02T13:30:00Z", "Admin", "admin", "PERSON_DETECTED",
       "LIVE PERSON", "LIVE HUMAN", "98%", "PHONE CAMERA",
       "12.97160, 77.59460", "EXPORT-TEST-PERSON"]


def run_node(source):
    result = subprocess.run(
        ["node", "-e", source], cwd=ROOT, text=True, capture_output=True,
        check=True, timeout=20,
    )
    return b64decode(result.stdout.strip())


class PersonEventExportTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.html = (PUBLIC / "index.html").read_text(encoding="utf-8")
        cls.core = (PUBLIC / "detection-events.js").read_text(encoding="utf-8")
        cls.exporter = (PUBLIC / "person-event-export.js").read_text(encoding="utf-8")
        cls.xlsx = (PUBLIC / "xlsx-writer.js").read_text(encoding="utf-8")

    def test_only_one_admin_export_button_is_present(self):
        self.assertEqual(self.html.count('id="exportDetectionAuditBtn"'), 1)
        self.assertIn('getElementById("exportLoginHistoryBtn")', self.exporter)
        self.assertIn("redundantLoginExport.remove()", self.exporter)
        self.assertNotIn('id="detectionExportBtn"', self.html + self.core)
        self.assertNotIn("EXPORT CSV", self.html + self.core)
        self.assertIn('getElementById("exportDetectionAuditBtn")', self.exporter)

    def test_export_scripts_load_in_dependency_order(self):
        self.assertLess(self.html.index("xlsx-writer.js"), self.html.index("person-event-export.js"))

    def test_pdf_and_excel_use_server_event_sources(self):
        self.assertIn("/api/audit?limit=5000", self.exporter)
        self.assertIn("/api/detection-alerts?limit=5000", self.exporter)
        self.assertIn("collectExportRows", self.exporter)
        self.assertIn("logs.forEach(item => add(makeRow(item, sessionIndex)))", self.exporter)
        self.assertIn("Login date/time", self.exporter)
        self.assertIn("Logout date/time", self.exporter)
        self.assertIn("Username", self.exporter)
        self.assertIn("Role", self.exporter)
        self.assertIn("Activity / event", self.exporter)
        self.assertIn("defenx-admin-activity-report.xlsx", self.exporter)
        self.assertNotIn("includes(i.action)", self.exporter)
        self.assertIn("exportPdf(rows)", self.exporter)
        self.assertIn("window.DEFENX_XLSX_EXPORT(result.rows, columns,", self.exporter)

    def test_excel_is_openxml_xlsx_not_legacy_xls(self):
        self.assertIn("defenx-person-events.xlsx", self.xlsx)
        self.assertIn("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", self.xlsx)
        self.assertIn("[Content_Types].xml", self.xlsx)
        self.assertIn("xl/worksheets/sheet1.xml", self.xlsx)
        self.assertNotIn('defenx-person-events.xls"', self.xlsx)

    def test_xlsx_writer_generates_valid_file_with_event_data(self):
        script = r"""
const fs = require("fs"), vm = require("vm");
let captured = null;
const context = {
  window: {},
  document: { createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {} } },
  URL: { createObjectURL(blob) { captured = blob; return "blob:test"; }, revokeObjectURL() {} },
  Blob, TextEncoder, Uint8Array, DataView, setTimeout() {}
};
vm.runInNewContext(fs.readFileSync("public/xlsx-writer.js", "utf8"), context);
const columns = %COLUMNS%;
const rows = [%ROW%];
context.window.DEFENX_XLSX_EXPORT(rows, columns);
captured.arrayBuffer().then(buffer => process.stdout.write(Buffer.from(buffer).toString("base64")))
  .catch(error => { console.error(error); process.exit(1); });
""".replace("%COLUMNS%", repr(COLUMNS).replace("'", '"')).replace("%ROW%", repr(ROW).replace("'", '"'))
        payload = run_node(script)
        with zipfile.ZipFile(BytesIO(payload)) as archive:
            self.assertIsNone(archive.testzip())
            self.assertIn("[Content_Types].xml", archive.namelist())
            self.assertIn("xl/workbook.xml", archive.namelist())
            self.assertIn("xl/worksheets/sheet1.xml", archive.namelist())
            self.assertIn(b"<cols>", archive.read("xl/worksheets/sheet1.xml"))
            self.assertIn(b"customWidth", archive.read("xl/worksheets/sheet1.xml"))
            sheet = ET.fromstring(archive.read("xl/worksheets/sheet1.xml"))
        xml = ET.tostring(sheet, encoding="unicode")
        self.assertIn("EXPORT-TEST-PERSON", xml)
        self.assertIn("PERSON_DETECTED", xml)

    def test_pdf_writer_generates_file_with_event_data_and_valid_xref(self):
        script = r"""
const fs = require("fs"), vm = require("vm");
let captured = null;
const source = fs.readFileSync("public/person-event-export.js", "utf8");
const start = source.indexOf("function exportPdf(rows) {");
const end = source.indexOf("function eventKey(row)", start);
if (start < 0 || end < 0) throw new Error("PDF writer function was not found");
const columns = ["Timestamp", "User", "Role", "Event", "Category", "Status",
                 "Confidence", "Camera", "GPS", "Details"];
const rows = [["2026-12-02T13:30:00Z", "Admin", "admin", "PERSON_DETECTED",
               "LIVE PERSON", "LIVE HUMAN", "98%", "PHONE CAMERA",
               "12.97160, 77.59460", "EXPORT-TEST-PERSON"]];
const context = {
  columns,
  Blob,
  URL: { createObjectURL(blob) { captured = blob; return "blob:test"; }, revokeObjectURL() {} },
  document: { createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {} } },
  setTimeout() {},
  Date
};
const pdfCode = source.slice(start, end) + ";exportPdf(" + JSON.stringify(rows) + ");";
vm.runInNewContext(pdfCode, context);
captured.arrayBuffer().then(buffer => process.stdout.write(Buffer.from(buffer).toString("base64")))
  .catch(error => { console.error(error); process.exit(1); });
"""
        payload = run_node(script)
        self.assertTrue(payload.startswith(b"%PDF-1.4"))
        self.assertIn(b"EXPORT-TEST-PERSON", payload)
        self.assertIn(b"%%EOF", payload)
        match = re.search(rb"startxref\s+(\d+)\s+%%EOF", payload)
        self.assertIsNotNone(match)
        self.assertEqual(payload[int(match.group(1)):int(match.group(1)) + 4], b"xref")

    def test_export_scripts_fit_frontend_performance_budgets(self):
        for name in ("detection-events.js", "person-event-export.js", "xlsx-writer.js"):
            self.assertLess((PUBLIC / name).stat().st_size, 24000, name)


if __name__ == "__main__":
    unittest.main()
