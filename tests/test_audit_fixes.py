"""Regression tests covering DEFENX codebase audit fixes across frontend, Python, TypeScript, and CI."""
from __future__ import annotations

import os
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

ROOT = Path(__file__).resolve().parents[1]
PUBLIC = ROOT / "public"
sys.path.insert(0, str(ROOT / "src"))
if (ROOT / "vendor").is_dir():
    sys.path.insert(0, str(ROOT / "vendor"))

os.environ.setdefault("SESSION_SECRET", "defenx-audit-fix-regression-test-session")
os.environ.setdefault("ADMIN_USERNAME", "ROVERADMIN")
os.environ.setdefault("ADMIN_PASSWORD", "test-only-admin-password")

import app as rover_app  # noqa: E402


class AuditFrontendAndCiTests(unittest.TestCase):
    def test_root_dashboard_does_not_logout_on_reload_or_force_demo_mode(self):
        html = (PUBLIC / "index.html").read_text(encoding="utf-8")
        self.assertNotIn("location.replace(\"/api/logout\")", html)
        self.assertNotIn("nav.type===\"reload\"", html)
        for name in (
            "app.js",
            "camera-webrtc.js",
            "fleet-panel.js",
            "phone-gps.js",
            "user-access-control.js",
            "sim-lab.js",
            "sim-lab-loader.js",
            "demo-status.js",
        ):
            src = (PUBLIC / name).read_text(encoding="utf-8")
            self.assertNotIn('pathname === "/"', src, name)
            self.assertNotIn('pathname==="/"', src, name)

    def test_cloudflare_deploy_workflow_has_fixed_friend_secret_name_and_bindings(self):
        wf = (ROOT / ".github" / "workflows" / "cloudflare-deploy.yml").read_text(encoding="utf-8")
        self.assertNotIn("FRIEND_MAMALESHWAR", wf)
        for required in (
            "FRIEND_MAMLESHWAR_PASSWORD",
            "FRIEND_MAMLESHWAR_PASSWORD_HASH",
            "FRIEND_MAHANTESH_PASSWORD",
            "FRIEND_DHANUSH_PASSWORD",
            "FLEET_MASTER_SECRET",
            "RTC_TURN_KEY_ID",
            "RTC_TURN_API_TOKEN",
        ):
            self.assertIn(required, wf)

    def test_xlsx_writer_computes_exact_last_column_past_26_columns(self):
        script = r"""
const fs = require("fs"), vm = require("vm");
let captured = null;
const ctx = {
  window: {},
  document: { createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {} } },
  URL: { createObjectURL(blob) { captured = blob; return "blob:test"; }, revokeObjectURL() {} },
  Blob, TextEncoder, Uint8Array, DataView, setTimeout() {}
};
vm.runInNewContext(fs.readFileSync("public/xlsx-writer.js", "utf8"), ctx);
const cols = Array.from({ length: 28 }, (_, i) => "C" + (i + 1));
const row = Array.from({ length: 28 }, (_, i) => "V" + (i + 1));
ctx.window.DEFENX_XLSX_EXPORT([row], cols);
captured.text().then(raw => process.stdout.write(raw));
"""
        res = subprocess.run(["node", "-e", script], cwd=ROOT, capture_output=True, text=True, check=True, timeout=20)
        self.assertIn('<dimension ref="A1:AB2"/>', res.stdout)
        self.assertIn('<autoFilter ref="A1:AB2"/>', res.stdout)

    def test_temporary_onboarding_password_gate_removed_and_do_retry_present(self):
        fleet = (PUBLIC / "fleet-panel.js").read_text(encoding="utf-8")
        uac = (PUBLIC / "user-access-control.js").read_text(encoding="utf-8")
        css = (PUBLIC / "dashboard-refinement.css").read_text(encoding="utf-8")
        app_js = (PUBLIC / "app.js").read_text(encoding="utf-8")
        worker_py = (ROOT / "src" / "worker.py").read_text(encoding="utf-8")
        app_py = (ROOT / "src" / "app.py").read_text(encoding="utf-8")
        self.assertNotIn("showForcePasswordModal", uac)
        self.assertNotIn("TEMP RESET PENDING", uac)
        self.assertNotIn("newMustChange", uac)
        self.assertNotIn("inspTempApplyBtn", uac)
        self.assertNotIn("inspTempMins", uac)
        self.assertNotIn("tempDisableGroup", uac)
        self.assertNotIn("APPLY TEMP DISABLE", uac)
        self.assertNotIn("tempDisableGroup", css)
        self.assertNotIn("forcePasswordModal", css)
        self.assertNotIn("PASSWORD_CHANGE_REQUIRED", worker_py)
        self.assertNotIn("PASSWORD_CHANGE_REQUIRED", app_py)
        self.assertIn("__defenxAuthRedirectHold", fleet)
        self.assertIn("if(window.__defenxAuthRedirectHold)return r", app_js)
        self.assertIn("window.__defenxLatestAuditLogs", app_js)
        self.assertIn("for _attempt in range(2):", worker_py)

    def test_face_security_runs_in_background_without_extra_ui_panels(self):
        sec = (PUBLIC / "face-security-admin.js").read_text(encoding="utf-8")
        self.assertNotIn("mountAdminControls", sec)
        self.assertNotIn("ADMIN SECURITY POLICY", sec)
        self.assertNotIn("DETECTION HISTORY", sec)
        self.assertNotIn("secSaveBtn", sec)
        self.assertIn("/api/face-security/config", sec)
        self.assertIn("applyConfig(activeCfg)", sec)
        self.assertIn("recordDetection", sec)

    def test_defenx_home_header_brand_wordmark_uses_large_typography(self):
        css = (PUBLIC / "unslop-refinement.css").read_text(encoding="utf-8")
        self.assertIn("font-size: clamp(24px, 2vw, 30px) !important;", css)
        self.assertIn("font-size: clamp(21px, 5.8vw, 24px) !important;", css)
        self.assertNotIn("font-size: clamp(12px, 3.6vw, 15px)", css)


class AuditBackendPermissionAndActivityTests(unittest.TestCase):
    def setUp(self):
        self.client = rover_app.app.test_client()
        rover_app.clear_login_failures("127.0.0.1")

    def tearDown(self):
        rover_app.clear_login_failures("127.0.0.1")

    def _set_user_session(self, can_control: bool, role: str = "user"):
        with self.client.session_transaction() as sess:
            sess["fallback_user"] = {
                "id": "test-user-id",
                "username": "DHANUSH",
                "display_name": "Dhanush",
                "role": role,
                "enabled": True,
                "can_control": can_control,
                "can_manage_users": False,
            }
            sess["user_cache"] = dict(sess["fallback_user"])
            sess["auth_source"] = "database"
            sess["auth_version"] = 0

    def test_can_control_false_is_enforced_on_command_mode_and_fleet(self):
        row = {
            "id": "test-user-id",
            "username": "DHANUSH",
            "display_name": "Dhanush",
            "role": "user",
            "enabled": True,
            "can_control": False,
            "can_manage_users": False,
            "auth_version": 0,
        }
        cursor = MagicMock()
        cursor.fetchone.return_value = row
        conn = MagicMock()
        conn.__enter__.return_value = conn
        conn.cursor.return_value.__enter__.return_value = cursor
        self._set_user_session(can_control=False, role="user")

        with patch.object(rover_app, "DATABASE_URL", "postgres://test"), \
             patch.object(rover_app, "db_available", return_value=True), \
             patch.object(rover_app, "ensure_db", return_value=None), \
             patch.object(rover_app, "get_db", return_value=conn):
            self.assertEqual(self.client.post("/api/command", json={"command": "FORWARD"}).status_code, 403)
            self.assertEqual(self.client.post("/api/mode", json={"mode": "ASSISTED"}).status_code, 403)
            self.assertEqual(
                self.client.post("/api/fleet/command", json={"device_id": "ROVER-01", "command": "FORWARD"}).status_code,
                403,
            )

    def test_map_layer_activity_is_accepted(self):
        with patch.object(rover_app, "DATABASE_URL", None), \
             patch.object(rover_app, "_cf_hyperdrive", return_value=None), \
             patch.object(rover_app, "db_available", return_value=False), \
             patch.object(rover_app, "ensure_db", return_value=None):
            login = self.client.post("/api/login", json={
                "username": rover_app.ADMIN_USERNAME,
                "password": rover_app.ADMIN_PASSWORD,
            })
            self.assertEqual(login.status_code, 200)
            resp = self.client.post("/api/activity", json={"action": "MAP_LAYER", "details": "Hybrid view"})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        self.assertTrue(resp.get_json()["ok"])


if __name__ == "__main__":
    unittest.main()
