"""Regression tests for the DEFENX administrator person-event exports."""
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]
PUBLIC = ROOT / "public"


class PersonEventExportTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.html = (PUBLIC / "index.html").read_text(encoding="utf-8")
        cls.core = (PUBLIC / "detection-events.js").read_text(encoding="utf-8")
        cls.exporter = (PUBLIC / "person-event-export.js").read_text(encoding="utf-8")
        cls.xlsx = (PUBLIC / "xlsx-writer.js").read_text(encoding="utf-8")

    def test_only_one_admin_export_button_is_present(self):
        self.assertEqual(self.html.count('id="exportDetectionAuditBtn"'), 1)
        self.assertNotIn('id="detectionExportBtn"', self.html + self.core)
        self.assertNotIn("EXPORT CSV", self.html + self.core)
        self.assertIn('getElementById("exportDetectionAuditBtn")', self.exporter)

    def test_export_scripts_load_in_dependency_order(self):
        self.assertLess(self.html.index("xlsx-writer.js"), self.html.index("person-event-export.js"))

    def test_pdf_and_excel_use_server_event_sources(self):
        self.assertIn("/api/audit?limit=5000", self.exporter)
        self.assertIn("/api/detection-alerts?limit=5000", self.exporter)
        self.assertIn("collectExportRows", self.exporter)
        self.assertIn("exportPdf(rows)", self.exporter)
        self.assertIn("window.DEFENX_XLSX_EXPORT(rows, columns)", self.exporter)

    def test_excel_is_openxml_xlsx_not_legacy_xls(self):
        self.assertIn("defenx-person-events.xlsx", self.xlsx)
        self.assertIn("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", self.xlsx)
        self.assertIn("[Content_Types].xml", self.xlsx)
        self.assertIn("xl/worksheets/sheet1.xml", self.xlsx)
        self.assertNotIn('defenx-person-events.xls"', self.xlsx)

    def test_export_scripts_fit_frontend_performance_budgets(self):
        for name in ("detection-events.js", "person-event-export.js", "xlsx-writer.js"):
            self.assertLess((PUBLIC / name).stat().st_size, 16000, name)


if __name__ == "__main__":
    unittest.main()
