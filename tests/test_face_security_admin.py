"""Unit tests for DEFENX admin face-security policy and detection-history review APIs."""
from __future__ import annotations

import os
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

os.environ.setdefault("SESSION_SECRET", "test-session-secret-0123456789abcdef0123456789")
import app as rover_app  # noqa: E402


class FaceSecurityAdminTests(unittest.TestCase):
    def setUp(self):
        rover_app.app.config["TESTING"] = True
        rover_app._LOCAL_FACE_SECURITY_CONFIG.clear()
        rover_app._LOCAL_FACE_SECURITY_CONFIG.update(rover_app.DEFAULT_FACE_SECURITY_CONFIG)
        rover_app._LOCAL_DETECTION_HISTORY.clear()
        rover_app.recent_actions.clear()
        self.client = rover_app.app.test_client()

    def _login_as(self, role="admin", username="ADMIN", can_camera=True):
        with self.client.session_transaction() as sess:
            sess["auth_source"] = "environment" if role == "admin" else "database"
            sess["user_cache"] = {
                "id": "test-id-" + role,
                "username": username,
                "display_name": username,
                "role": role,
                "enabled": True,
                "can_control": True,
                "can_manage_users": role == "admin",
                "can_camera": can_camera,
                "can_gps": True,
                "can_devices": True,
                "can_activity": True,
                "must_change_password": False,
            }
            sess["auth_version"] = 0

    def _mock_user_loader(self, user_dict):
        from unittest.mock import patch
        return patch.object(rover_app, "current_user", lambda: user_dict)

    def test_unauthenticated_requests_rejected(self):
        self.assertEqual(self.client.get("/api/face-security/config").status_code, 401)
        self.assertEqual(self.client.put("/api/face-security/config", json={}).status_code, 401)
        self.assertEqual(self.client.get("/api/detection-history").status_code, 401)
        self.assertEqual(self.client.post("/api/detection-history", json={}).status_code, 401)

    def test_standard_user_cannot_weaken_security_or_read_admin_history(self):
        user = {
            "id": "u1", "username": "OPERATOR", "display_name": "Operator", "role": "user",
            "enabled": True, "can_control": True, "can_manage_users": False, "can_camera": True,
        }
        with self._mock_user_loader(user):
            r_get = self.client.get("/api/face-security/config")
            self.assertEqual(r_get.status_code, 200)
            self.assertFalse(r_get.get_json()["editable"])
            self.assertNotIn("updated_by", r_get.get_json()["config"])

            r_put = self.client.put("/api/face-security/config", json={"recognition_threshold": 0.25})
            self.assertEqual(r_put.status_code, 403)

            r_hist = self.client.get("/api/detection-history")
            self.assertEqual(r_hist.status_code, 403)

            r_rev = self.client.patch(
                "/api/detection-history/00000000-0000-0000-0000-000000000001/review",
                json={"status": "false_positive"},
            )
            self.assertEqual(r_rev.status_code, 403)

    def test_admin_can_configure_thresholds_and_instant_bypass_is_rejected(self):
        admin = {
            "id": "a1", "username": "ADMIN", "display_name": "Admin", "role": "admin",
            "enabled": True, "can_control": True, "can_manage_users": True, "can_camera": True,
        }
        with self._mock_user_loader(admin):
            # Reject 'instant' liveness bypass
            r_bad = self.client.put("/api/face-security/config", json={"liveness_policy": "instant"})
            self.assertEqual(r_bad.status_code, 400)

            # Reject unsafe out-of-bounds thresholds
            self.assertEqual(self.client.put("/api/face-security/config", json={"recognition_threshold": 0.05}).status_code, 400)
            self.assertEqual(self.client.put("/api/face-security/config", json={"unknown_threshold": 0.45, "recognition_threshold": 0.45}).status_code, 400)
            self.assertEqual(self.client.put("/api/face-security/config", json={"verification_timeout_ms": 500}).status_code, 400)

            # Accept valid strict config
            r_ok = self.client.put("/api/face-security/config", json={
                "recognition_threshold": 0.46,
                "unknown_threshold": 0.28,
                "match_margin": 0.09,
                "liveness_sensitivity": 0.8,
                "antispoof_sensitivity": 0.85,
                "verification_timeout_ms": 15000,
                "liveness_policy": "strict",
                "recognition_enabled": True,
                "antispoof_enabled": True,
                "object_classification_enabled": False,
            })
            self.assertEqual(r_ok.status_code, 200, r_ok.get_data(as_text=True))
            cfg = r_ok.get_json()["config"]
            self.assertEqual(cfg["recognition_threshold"], 0.46)
            self.assertEqual(cfg["liveness_policy"], "strict")
            self.assertFalse(cfg["object_classification_enabled"])
            self.assertEqual(cfg["updated_by"], "ADMIN")

    def test_detection_history_validation_privacy_and_fp_fn_review(self):
        admin = {
            "id": "a1", "username": "ADMIN", "display_name": "Admin", "role": "admin",
            "enabled": True, "can_control": True, "can_manage_users": True, "can_camera": True,
        }
        with self._mock_user_loader(admin):
            # Reject raw biometric/image fields
            r_leak = self.client.post("/api/detection-history", json={
                "source": "live_camera", "label": "SPOOF SUSPECTED", "confidence": 0.8, "embedding": [0.1] * 128,
            })
            self.assertEqual(r_leak.status_code, 400)
            # Reject non-live source
            r_src = self.client.post("/api/detection-history", json={
                "source": "uploaded_photo", "label": "REAL PERSON VERIFIED", "confidence": 0.9, "live_verified": True,
            })
            self.assertEqual(r_src.status_code, 400)

            # Record spoof suspected — subject must be stripped even if supplied
            r1 = self.client.post("/api/detection-history", json={
                "source": "live_camera",
                "label": "SPOOF SUSPECTED",
                "subject": "Alice",
                "confidence": 0.72,
                "spoof_risk": 0.91,
                "live_verified": False,
                "signals": {"texture": False, "reflection": False, "challenge": False, "bad_key": True},
                "reasons": ["screen_moire_pattern", "rectangular_screen_or_photo_frame"],
                "camera": {"label": "PHONE CAMERA", "source": "phone"},
                "gps": {"lat": 12.9716, "lon": 77.5946, "accuracy": 6.2},
            })
            self.assertEqual(r1.status_code, 200)
            eid = r1.get_json()["id"]

            # Review as false_positive
            r_rev = self.client.patch(f"/api/detection-history/{eid}/review", json={
                "status": "false_positive",
                "notes": "Harsh overhead LED reflection on glasses",
            })
            self.assertEqual(r_rev.status_code, 200)
            item = r_rev.get_json()["item"]
            self.assertIsNone(item["subject"])
            self.assertNotIn("bad_key", item["signals"])
            self.assertEqual(item["review"]["status"], "false_positive")

            # Summary metrics reflect review
            r_list = self.client.get("/api/detection-history?review=false_positive")
            self.assertEqual(r_list.status_code, 200)
            data = r_list.get_json()
            self.assertEqual(len(data["items"]), 1)
            self.assertEqual(data["summary"]["reviews"]["false_positive"], 1)
            self.assertEqual(data["summary"]["by_label"]["SPOOF SUSPECTED"], 1)


if __name__ == "__main__":
    unittest.main()
