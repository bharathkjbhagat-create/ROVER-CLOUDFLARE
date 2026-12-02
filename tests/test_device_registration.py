"""Focused regression coverage for administrator hardware registration."""
from __future__ import annotations

import os
import sys
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
os.environ.setdefault("SESSION_SECRET", "defenx-device-registration-test-session")
os.environ.setdefault("ADMIN_USERNAME", "ROVERADMIN")
os.environ.setdefault("ADMIN_PASSWORD", "test-only-admin-password")

import app as rover_app  # noqa: E402


class DeviceRegistrationTests(unittest.TestCase):
    def setUp(self):
        self.client = rover_app.app.test_client()
        self.admin = {
            "id": "device-registration-admin",
            "username": rover_app.ADMIN_USERNAME,
            "display_name": "ROVER Administrator",
            "role": "admin",
            "enabled": True,
            "can_control": True,
            "can_manage_users": True,
        }

    def login_as(self, user=None):
        with self.client.session_transaction() as session:
            session["fallback_user"] = dict(user or self.admin)
            session["user_cache"] = dict(user or self.admin)
            session["dashboard_entry"] = True
            session["audit_session_id"] = "device-registration-test"

    def db_mocks(self):
        connection = MagicMock()
        cursor = MagicMock()
        connection.__enter__.return_value = connection
        connection.__exit__.return_value = False
        connection.cursor.return_value.__enter__.return_value = cursor
        connection.cursor.return_value.__exit__.return_value = False
        return connection, cursor, patch.object(rover_app, "get_db", return_value=connection)

    def test_list_devices_requires_authentication(self):
        response = self.client.get("/api/devices")
        self.assertEqual(response.status_code, 401)

    def test_create_device_requires_management_permission(self):
        user = dict(self.admin, username="OPERATOR", role="user", can_manage_users=False)
        with patch.object(rover_app, "current_user", return_value=user):
            response = self.client.post("/api/devices", json={
                "device_code": "CAM-001", "name": "Front camera", "type": "CAMERA"
            })
        self.assertEqual(response.status_code, 403)

    def test_validates_device_id_format_and_length(self):
        self.login_as()
        invalid_ids = ["", "AB", "CAM 001", "CAM/001", "A" * 65]
        with patch.object(rover_app, "db_available", return_value=True), \
             patch.object(rover_app, "get_db") as get_db:
            for device_code in invalid_ids:
                with self.subTest(device_code=device_code):
                    response = self.client.post("/api/devices", json={
                        "device_code": device_code, "name": "Camera", "type": "CAMERA"
                    })
                    self.assertEqual(response.status_code, 400)
            get_db.assert_not_called()

    def test_validates_name_type_and_notes_before_database_write(self):
        self.login_as()
        cases = [
            ({"device_code": "CAM-001", "name": "x", "type": "CAMERA"}, "name"),
            ({"device_code": "CAM-001", "name": "x" * 101, "type": "CAMERA"}, "name"),
            ({"device_code": "CAM-001", "name": "Camera", "type": "UNKNOWN"}, "type"),
            ({"device_code": "CAM-001", "name": "Camera", "type": "CAMERA",
              "notes": "n" * 2001}, "notes"),
        ]
        with patch.object(rover_app, "db_available", return_value=True), \
             patch.object(rover_app, "get_db") as get_db:
            for payload, field in cases:
                with self.subTest(field=field, payload_keys=tuple(payload)):
                    response = self.client.post("/api/devices", json=payload)
                    self.assertEqual(response.status_code, 400)
            get_db.assert_not_called()

    def test_rejects_registration_when_database_is_not_ready(self):
        self.login_as()
        with patch.object(rover_app, "db_available", return_value=False), \
             patch.object(rover_app, "get_db") as get_db:
            response = self.client.post("/api/devices", json={
                "device_code": "ROVER-01", "name": "Main rover", "type": "ROVER"
            })
        self.assertEqual(response.status_code, 503)
        self.assertIn("PostgreSQL", response.get_json()["error"])
        get_db.assert_not_called()

    def test_successfully_persists_supported_hardware_and_audits(self):
        self.login_as()
        connection, cursor, db_patch = self.db_mocks()
        with patch.object(rover_app, "db_available", return_value=True), db_patch, \
             patch.object(rover_app, "audit") as audit:
            response = self.client.post("/api/devices", json={
                "device_code": " cam-001 ", "name": "Front Camera",
                "type": "camera", "notes": "North entrance"
            })
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        self.assertTrue(response.get_json()["ok"])
        sql, params = cursor.execute.call_args.args
        self.assertIn("INSERT INTO devices", sql)
        self.assertEqual(params[1:], (
            "CAM-001", "Front Camera", "CAMERA", "North entrance"
        ))
        audit.assert_called_once()
        self.assertEqual(audit.call_args.args[0], "DEVICE_CREATED")
        connection.cursor.assert_called_once()

    def test_default_name_and_type_are_applied(self):
        self.login_as()
        _connection, cursor, db_patch = self.db_mocks()
        with patch.object(rover_app, "db_available", return_value=True), db_patch, \
             patch.object(rover_app, "audit"):
            response = self.client.post("/api/devices", json={"device_code": "ROVER-02"})
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        params = cursor.execute.call_args.args[1]
        self.assertEqual(params[1:4], ("ROVER-02", "ROVER-02", "ROVER"))

    def test_duplicate_or_database_insert_error_returns_safe_client_error(self):
        self.login_as()
        _connection, cursor, db_patch = self.db_mocks()
        cursor.execute.side_effect = RuntimeError("database detail must not leak")
        with patch.object(rover_app, "db_available", return_value=True), db_patch, \
             patch.object(rover_app, "audit") as audit:
            response = self.client.post("/api/devices", json={
                "device_code": "ROVER-03", "name": "Backup rover", "type": "ROVER"
            })
        self.assertEqual(response.status_code, 400)
        self.assertNotIn("database detail", response.get_data(as_text=True))
        audit.assert_not_called()


if __name__ == "__main__":
    unittest.main()
