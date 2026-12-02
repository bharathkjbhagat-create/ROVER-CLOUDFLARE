import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PUBLIC = ROOT / "public"


class LoginHistoryExportTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.html = (PUBLIC / "index.html").read_text(encoding="utf-8")
        cls.exporter = (PUBLIC / "login-history-export.js").read_text(encoding="utf-8")
        cls.xlsx = (PUBLIC / "xlsx-writer.js").read_text(encoding="utf-8")
        cls.app = (PUBLIC / "app.js").read_text(encoding="utf-8")
        cls.backend = (ROOT / "src" / "app.py").read_text(encoding="utf-8")

    def test_login_history_export_button_and_script_are_loaded(self):
        self.assertIn('id="exportLoginHistoryBtn"', self.html)
        self.assertIn('src="/login-history-export.js?', self.html)
        self.assertLess(self.html.index("xlsx-writer.js"), self.html.index("login-history-export.js"))

    def test_export_uses_protected_server_audit_and_both_formats(self):
        self.assertIn('/api/audit?limit=5000', self.exporter)
        self.assertIn('item.action === "LOGIN" || item.action === "LOGOUT"', self.exporter)
        self.assertIn('defenx-login-history.pdf', self.exporter)
        self.assertIn('defenx-login-history.xlsx', self.exporter)
        self.assertIn('window.DEFENX_XLSX_EXPORT(rows, columns,', self.exporter)

    def test_admin_history_includes_all_roles(self):
        load = self.app[self.app.index("async function loadAudit()"):self.app.index("function applyTheme()")]
        self.assertIn('api("/api/audit?limit=5000")', load)
        self.assertNotIn('filter(x=>String(x.role||"").toLowerCase()==="admin")', load)
        self.assertIn('esc(x.role||"—")', load)

    def test_admin_audit_api_merges_cloudflare_login_events_even_when_database_is_available(self):
        audit = self.backend[self.backend.index('@app.get("/api/audit")'):self.backend.index('@app.get("/api/login-events")')]
        self.assertIn("shared_rows, _ = read_shared_login_events(limit=limit, since=None)", audit)
        self.assertIn('str(item.get("session_id") or "")', audit)
        self.assertIn('action in AUDIT_RETENTION_ACTIONS', audit)

    def test_xlsx_writer_supports_login_history_sheet_and_filename(self):
        self.assertIn('options.sheetName || "Person Events"', self.xlsx)
        self.assertIn('options.filename || "defenx-person-events.xlsx"', self.xlsx)


if __name__ == "__main__":
    unittest.main()
