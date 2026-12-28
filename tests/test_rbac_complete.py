"""Comprehensive RBAC, authentication, permissions, and lifecycle verification suite for DEFENX."""
from __future__ import annotations

import os
import re
import sys
import uuid
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
if (ROOT / "vendor").is_dir():
    sys.path.insert(0, str(ROOT / "vendor"))

os.environ.setdefault("SESSION_SECRET", "defenx-complete-rbac-test-session-secret")
os.environ.setdefault("ADMIN_USERNAME", "ADMIN")
os.environ.setdefault("ADMIN_DISPLAY_NAME", "Bharath K J")
os.environ.setdefault("ADMIN_PASSWORD", "AdminPass-Strong-2026!")

import app as rover_app  # noqa: E402


class InMemoryPostgresMock:
    """Deterministic in-memory relational emulator of DEFENX Postgres tables for testing."""

    def __init__(self):
        self.users: dict[str, dict] = {}
        self.controls: dict[str, dict] = {}
        self.devices: dict[str, dict] = {}
        self.audit_log: list[dict] = []
        self._audit_seq = 1

    def conn(self):
        return _FakeConn(self)


class _FakeConn:
    def __init__(self, db: InMemoryPostgresMock):
        self.db = db

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def cursor(self, row_factory=None):
        return _FakeCursor(self.db, dict_rows=(row_factory is rover_app._DICT_ROW or row_factory is not None))


class _FakeCursor:
    def __init__(self, db: InMemoryPostgresMock, dict_rows=False):
        self.db = db
        self.dict_rows = dict_rows
        self._rows: list = []

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def _row_out(self, row: dict):
        if row is None:
            return None
        return dict(row) if self.dict_rows else tuple(row.values())

    def fetchone(self):
        return self._rows[0] if self._rows else None

    def fetchall(self):
        return list(self._rows)

    def _joined(self, u: dict) -> dict:
        c = self.db.controls.get(str(u["id"]), {})
        return {
            **u,
            "can_camera": c.get("can_camera", True),
            "can_gps": c.get("can_gps", True),
            "can_devices": c.get("can_devices", True),
            "can_activity": c.get("can_activity", True),
            "must_change_password": c.get("must_change_password", False),
            "disabled_until": c.get("disabled_until"),
            "password_origin": c.get("password_origin", "existing"),
        }

    def execute(self, sql: str, params=()):
        q = " ".join(sql.strip().split())
        q_upper = q.upper()
        self._rows = []

        if q_upper.startswith("CREATE TABLE"):
            return self

        if q_upper.startswith("INSERT INTO USERS"):
            uid, uname, dname, pwhash = str(params[0]), str(params[1]), str(params[2]), str(params[3])
            if "ON CONFLICT" in q_upper and any(u["username"].upper() == uname.upper() for u in self.db.users.values()):
                return self
            if any(u["username"].upper() == uname.upper() for u in self.db.users.values()):
                raise ValueError("duplicate username")
            role = "admin" if "'admin'" in q_upper.lower() or "role" in q_upper.lower() and uname.upper() == "ADMIN" else "user"
            can_control = bool(params[4]) if len(params) >= 5 else True
            self.db.users[uid] = {
                "id": uid, "username": uname, "display_name": dname, "password_hash": pwhash,
                "role": role, "enabled": True, "can_control": can_control,
                "can_manage_users": role == "admin", "auth_version": 0,
                "created_at": datetime.now(timezone.utc),
                "last_login_at": datetime.now(timezone.utc) if "last_login_at" in q.lower() and "NOW()" in q_upper else None,
            }
            return self

        if q_upper.startswith("INSERT INTO USER_ACCESS_CONTROLS") and "FROM USERS" in q_upper:
            uname = str(params[-1])
            for uid, u in self.db.users.items():
                if u["username"].upper() == uname.upper():
                    if uid not in self.db.controls:
                        self.db.controls[uid] = {
                            "can_camera": True, "can_gps": True, "can_devices": True, "can_activity": True,
                            "must_change_password": False, "disabled_until": None,
                            "password_origin": "environment" if u["role"] == "admin" else ("unconfigured" if u["password_hash"].startswith("disabled$") else "existing"),
                        }
            return self

        if q_upper.startswith("INSERT INTO USER_ACCESS_CONTROLS"):
            uid = str(params[0])
            self.db.controls[uid] = {
                "can_camera": bool(params[1]), "can_gps": bool(params[2]), "can_devices": bool(params[3]),
                "can_activity": bool(params[4]), "must_change_password": bool(params[5]),
                "disabled_until": params[6], "password_origin": params[7],
            }
            return self

        if "SELECT CAN_CAMERA,CAN_GPS" in q_upper and "FROM USER_ACCESS_CONTROLS" in q_upper:
            uid = str(params[0])
            if uid in self.db.controls:
                self._rows = [dict(self.db.controls[uid])]
            return self

        if q_upper.startswith("DELETE FROM USER_ACCESS_CONTROLS"):
            if "UPPER(USERNAME)='ANIRUDH'" in q_upper:
                for uid, u in list(self.db.users.items()):
                    if u["username"].upper() == "ANIRUDH":
                        self.db.controls.pop(uid, None)
            else:
                self.db.controls.pop(str(params[0]), None)
            return self

        if q_upper.startswith("DELETE FROM USERS"):
            if "UPPER(USERNAME)='ANIRUDH'" in q_upper:
                for uid, u in list(self.db.users.items()):
                    if u["username"].upper() == "ANIRUDH":
                        del self.db.users[uid]
            elif "ID NOT IN" in q_upper:
                uname = str(params[0]).upper()
                matches = [u for u in self.db.users.values() if u["username"].upper() == uname]
                matches.sort(key=lambda u: (
                    u["last_login_at"] is None,
                    str(u["password_hash"]).startswith("disabled$"),
                    u["username"] != params[-1],
                    str(u["created_at"]),
                    str(u["id"]),
                ))
                for dup in matches[1:]:
                    self.db.users.pop(str(dup["id"]), None)
            elif "WHERE ID=%S" in q_upper:
                self.db.users.pop(str(params[0]), None)
            return self

        if "UPPER(USERNAME) IN ('MAMALESHWAR', 'MAMLESHWAR')" in q_upper:
            matches = [u for u in self.db.users.values() if u["username"].upper() in {"MAMALESHWAR", "MAMLESHWAR"}]
            matches.sort(key=lambda u: (
                u["last_login_at"] is None,
                str(u["password_hash"]).startswith("disabled$"),
                u["username"].upper() != "MAMALESHWAR",
                str(u["created_at"]),
                str(u["id"]),
            ))
            self._rows = [self._row_out(u) for u in matches]
            return self

        if q_upper.startswith("UPDATE USERS SET USERNAME='MAMALESHWAR'"):
            dname, uid = str(params[0]), str(params[1])
            if uid in self.db.users:
                self.db.users[uid]["username"] = "MAMALESHWAR"
                self.db.users[uid]["display_name"] = dname
            return self

        if q_upper.startswith("UPDATE USERS SET USERNAME=%S,ROLE='ADMIN'"):
            adm_name, adm_dname, target = str(params[0]), str(params[1]), str(params[2])
            for u in self.db.users.values():
                if u["username"].upper() == target.upper():
                    u["username"] = adm_name
                    u["role"] = "admin"
                    u["enabled"] = True
                    u["can_control"] = True
                    u["can_manage_users"] = True
                    if str(u["display_name"] or "").strip() in {"", "ADMIN", "ROVER Administrator", "Administrator"}:
                        u["display_name"] = adm_dname
            return self

        if q_upper.startswith("SELECT UPPER(USERNAME) AS USERNAME FROM USERS"):
            self._rows = [{"username": u["username"]} for u in self.db.users.values()]
            return self

        if q_upper.startswith("SELECT ID FROM DEVICES"):
            code = str(params[0])
            self._rows = [{"id": d["id"]} for d in self.db.devices.values() if d["device_code"] == code]
            return self

        if q_upper.startswith("INSERT INTO DEVICES"):
            did, code, name, notes = params[0], params[1], params[2], params[3]
            self.db.devices[str(did)] = {
                "id": str(did), "device_code": code, "name": name, "type": "ROVER",
                "enabled": True, "notes": notes, "created_at": datetime.now(timezone.utc),
            }
            return self

        if q_upper.startswith("SELECT ID,DEVICE_CODE,NAME,TYPE,ENABLED,NOTES,CREATED_AT FROM DEVICES"):
            self._rows = [dict(d) for d in self.db.devices.values()]
            return self

        if q_upper.startswith("SELECT ID, DISPLAY_NAME FROM USERS WHERE UPPER(USERNAME)"):
            target = str(params[0]).upper()
            self._rows = [{"id": u["id"], "display_name": u["display_name"]} for u in self.db.users.values() if u["username"].upper() == target][:1]
            return self

        if "FROM USERS U LEFT JOIN USER_ACCESS_CONTROLS C" in q_upper:
            if "WHERE U.ID=%S" in q_upper:
                uid = str(params[0])
                u = self.db.users.get(uid)
                self._rows = [self._joined(u)] if u else []
            elif "WHERE UPPER(U.USERNAME)=UPPER(%S)" in q_upper:
                uname = str(params[0]).upper()
                found = [u for u in self.db.users.values() if u["username"].upper() == uname]
                self._rows = [self._joined(found[0])] if found else []
            elif "WHERE U.ID::TEXT=%S OR UPPER(U.USERNAME)=UPPER(%S)" in q_upper:
                key0 = str(params[0])
                key1 = str(params[1]) if len(params) > 1 else key0
                found = [
                    u for u in self.db.users.values()
                    if str(u["id"]) == key0 or u["username"].upper() == key1.upper()
                ]
                self._rows = [self._joined(found[0])] if found else []
            else:
                rows = [self._joined(u) for u in self.db.users.values()]
                rows.sort(key=lambda r: (0 if r["role"] == "admin" else 1, str(r["created_at"])))
                self._rows = rows
            return self

        if (
            q_upper.startswith("SELECT ID,USERNAME,ROLE,AUTH_VERSION FROM USERS WHERE ID::TEXT=%S")
            or q_upper.startswith("SELECT ID,USERNAME,ROLE FROM USERS WHERE ID::TEXT=%S")
            or q_upper.startswith("SELECT ID,USERNAME FROM USERS WHERE ID::TEXT=%S")
        ):
            key0 = str(params[0])
            key1 = str(params[1]) if len(params) > 1 else key0
            found = [
                u for u in self.db.users.values()
                if str(u["id"]) == key0 or u["username"].upper() == key1.upper()
            ]
            if found:
                self._rows = [{
                    "id": found[0]["id"],
                    "username": found[0]["username"],
                    "role": found[0]["role"],
                    "auth_version": found[0].get("auth_version", 0),
                }]
            return self

        if q_upper.startswith("SELECT PASSWORD_HASH FROM USERS WHERE ID=%S"):
            u = self.db.users.get(str(params[0]))
            self._rows = [{"password_hash": u["password_hash"]}] if u else []
            return self

        if q_upper.startswith("UPDATE USERS SET LAST_LOGIN_AT=NOW() WHERE ID=%S"):
            u = self.db.users.get(str(params[0]))
            if u:
                u["last_login_at"] = datetime.now(timezone.utc)
            return self

        if q_upper.startswith("UPDATE USERS SET PASSWORD_HASH=%S, LAST_LOGIN_AT=NOW()"):
            u = self.db.users.get(str(params[1]))
            if u:
                u["password_hash"] = params[0]
                u["last_login_at"] = datetime.now(timezone.utc)
            return self

        if q_upper.startswith("UPDATE USERS SET PASSWORD_HASH=%S,AUTH_VERSION=AUTH_VERSION+1"):
            u = self.db.users.get(str(params[1]))
            if u:
                u["password_hash"] = params[0]
                u["auth_version"] += 1
            return self

        if q_upper.startswith("UPDATE USERS SET AUTH_VERSION=AUTH_VERSION+1"):
            u = self.db.users.get(str(params[0]))
            if u:
                u["auth_version"] += 1
            return self

        if q_upper.startswith("UPDATE USERS SET DISPLAY_NAME=%S,PASSWORD_HASH=%S,AUTH_VERSION=AUTH_VERSION+1"):
            dname, pwhash, uid = params
            u = self.db.users.get(str(uid))
            if u:
                u["display_name"] = dname
                u["password_hash"] = pwhash
                u["auth_version"] += 1
            return self

        if q_upper.startswith("UPDATE USERS SET DISPLAY_NAME=%S,ENABLED=%S,CAN_CONTROL=%S,CAN_MANAGE_USERS=%S"):
            dname, enabled, can_ctrl, can_mgr, inc, uid = params
            u = self.db.users.get(str(uid))
            if u:
                u["display_name"] = dname
                u["enabled"] = bool(enabled)
                u["can_control"] = bool(can_ctrl)
                u["can_manage_users"] = bool(can_mgr)
                u["auth_version"] += int(inc)
            return self

        if q_upper.startswith("UPDATE USERS SET DISPLAY_NAME=%S WHERE UPPER(USERNAME)=UPPER(%S)"):
            for u in self.db.users.values():
                if u["username"].upper() == str(params[1]).upper():
                    u["display_name"] = params[0]
            return self

        if q_upper.startswith("UPDATE USERS SET DISPLAY_NAME=%S WHERE ID=%S"):
            u = self.db.users.get(str(params[1]))
            if u:
                u["display_name"] = params[0]
            return self

        if q_upper.startswith("INSERT INTO AUDIT_LOG"):
            uname, dname, role, action, details, ip_addr, ua, sid = params
            self.db.audit_log.insert(0, {
                "id": self.db._audit_seq, "username": uname, "display_name": dname,
                "role": role, "action": action, "details": details,
                "ip_address": ip_addr, "user_agent": ua, "session_id": sid,
                "created_at": datetime.now(timezone.utc),
            })
            self.db._audit_seq += 1
            return self

        if q_upper.startswith("SELECT 1 FROM AUDIT_LOG"):
            uname = str(params[0]).upper()
            found = [
                row for row in self.db.audit_log
                if str(row["username"]).upper() == uname and row["action"] in {"PASSWORD_RESET", "PASSWORD_CHANGED", "USER_CREATED"}
            ]
            if found:
                self._rows = [{"?column?": 1}]
            return self

        if "FROM AUDIT_LOG" in q_upper:
            if "WHERE UPPER(USERNAME)=UPPER(%S)" in q_upper:
                uname, allowed_actions, limit = str(params[0]).upper(), set(params[1]), int(params[2])
                rows = [r for r in self.db.audit_log if str(r["username"]).upper() == uname and r["action"] in allowed_actions][:limit]
            else:
                limit = int(params[-1]) if params else 100
                rows = self.db.audit_log[:limit]
            self._rows = [dict(r) for r in rows]
            return self

        return self


class CompleteRBACTests(unittest.TestCase):
    def setUp(self):
        self.db = InMemoryPostgresMock()
        self.old_db_init = rover_app._db_initialized
        rover_app._db_initialized = False
        rover_app.recent_actions.clear()
        rover_app.clear_login_failures("127.0.0.1")
        for attr, val in (
            ("ADMIN_USERNAME", "ADMIN"),
            ("ADMIN_DISPLAY_NAME", "Bharath K J"),
            ("ADMIN_PASSWORD", "AdminPass-Strong-2026!"),
            ("ADMIN_PASSWORD_HASH", ""),
            ("SESSION_SECRET", "defenx-complete-rbac-test-session-secret"),
        ):
            p = patch.object(rover_app, attr, val)
            p.start()
            self.addCleanup(p.stop)
        with rover_app.lock:
            rover_app.state["estop"] = False
            rover_app.state["last_command"] = "STOP"
            rover_app.state["gps_fix"] = True
            rover_app.state["gps_source"] = "ROVER_DEVICE"
            rover_app.state["lat"] = 12.9716
            rover_app.state["lon"] = 77.5946

    def tearDown(self):
        rover_app._db_initialized = self.old_db_init
        rover_app.clear_login_failures("127.0.0.1")

    def _patch_env(self, extra_env=None):
        env_vars = {
            "ADMIN_USERNAME": "ADMIN",
            "ADMIN_DISPLAY_NAME": "Bharath K J",
            "ADMIN_PASSWORD": "AdminPass-Strong-2026!",
            "ADMIN_PASSWORD_HASH": "",
            "DATABASE_URL": "postgresql://test-db/neondb",
            "FRIEND_MAHANTESH_PASSWORD": "Mahantesh-Pass-2026!",
            "FRIEND_DHANUSH_PASSWORD": "Dhanush-Pass-2026!",
            "FRIEND_MAMALESHWAR_PASSWORD": "Mamaleshwar-Pass-2026!",
            **(extra_env or {}),
        }
        return patch.dict(os.environ, env_vars, clear=False)

    def test_reconciles_mamleshwar_typo_preserves_uuid_and_creates_all_four_accounts(self):
        # Seed pre-existing MAMLESHWAR row (with custom UUID and real hash) + duplicate + ANIRUDH
        keeper_id = "11111111-2222-3333-4444-555555555555"
        dup_id = "99999999-8888-7777-6666-555555555555"
        anirudh_id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
        self.db.users[keeper_id] = {
            "id": keeper_id, "username": "MAMLESHWAR", "display_name": "MAMLESHWAR",
            "password_hash": rover_app.generate_password_hash("Mamaleshwar-Pass-2026!"),
            "role": "user", "enabled": True, "can_control": True, "can_manage_users": False,
            "auth_version": 0, "created_at": datetime.now(timezone.utc), "last_login_at": datetime.now(timezone.utc),
        }
        self.db.users[dup_id] = {
            "id": dup_id, "username": "MAMALESHWAR", "display_name": "MAMALESHWAR",
            "password_hash": "disabled$deadbeef", "role": "user", "enabled": True,
            "can_control": True, "can_manage_users": False, "auth_version": 0,
            "created_at": datetime.now(timezone.utc), "last_login_at": None,
        }
        self.db.users[anirudh_id] = {
            "id": anirudh_id, "username": "ANIRUDH", "display_name": "ANIRUDH",
            "password_hash": "disabled$1234", "role": "user", "enabled": True,
            "can_control": True, "can_manage_users": False, "auth_version": 0,
            "created_at": datetime.now(timezone.utc), "last_login_at": None,
        }

        with self._patch_env(), \
             patch.object(rover_app, "DATABASE_URL", "postgresql://test-db/neondb"), \
             patch.object(rover_app, "_cf_hyperdrive", return_value=None), \
             patch.object(rover_app, "db_available", return_value=True), \
             patch.object(rover_app, "get_db", side_effect=lambda: self.db.conn()):
            rover_app.ensure_db()

        names = [u["username"] for u in self.db.users.values()]
        self.assertEqual(sorted(names), ["ADMIN", "DHANUSH", "MAHANTESH", "MAMALESHWAR"])
        self.assertIn(keeper_id, self.db.users)
        self.assertEqual(self.db.users[keeper_id]["username"], "MAMALESHWAR")
        self.assertNotIn(dup_id, self.db.users)
        self.assertNotIn(anirudh_id, self.db.users)
        admin = next(u for u in self.db.users.values() if u["username"] == "ADMIN")
        self.assertEqual(admin["display_name"], "Bharath K J")

    def test_all_four_accounts_independent_login_permissions_restrictions_and_lifecycle(self):
        # Pre-seed placeholder disabled$ hashes as ensure_db would have left them
        for uname in ("MAHANTESH", "DHANUSH", "MAMALESHWAR"):
            uid = str(uuid.uuid4())
            self.db.users[uid] = {
                "id": uid, "username": uname, "display_name": uname,
                "password_hash": "disabled$" + uuid.uuid4().hex, "role": "user",
                "enabled": True, "can_control": True, "can_manage_users": False,
                "auth_version": 0, "created_at": datetime.now(timezone.utc), "last_login_at": None,
            }

        admin_c = rover_app.app.test_client()
        mah_c = rover_app.app.test_client()
        dha_c = rover_app.app.test_client()
        mam_c = rover_app.app.test_client()

        with self._patch_env(), \
             patch.object(rover_app, "DATABASE_URL", "postgresql://test-db/neondb"), \
             patch.object(rover_app, "_cf_hyperdrive", return_value=None), \
             patch.object(rover_app, "db_available", return_value=True), \
             patch.object(rover_app, "get_db", side_effect=lambda: self.db.conn()):

            # 1. Verify all 4 accounts can log in independently
            r_adm = admin_c.post("/api/login", json={"username": "ADMIN", "password": os.environ["ADMIN_PASSWORD"]})
            self.assertEqual(r_adm.status_code, 200)
            self.assertEqual(r_adm.get_json()["user"]["display_name"], "Bharath K J")
            self.assertEqual(r_adm.get_json()["user"]["role"], "admin")

            for client, uname, pw in (
                (mah_c, "MAHANTESH", "Mahantesh-Pass-2026!"),
                (dha_c, "DHANUSH", "Dhanush-Pass-2026!"),
                (mam_c, "MAMALESHWAR", "Mamaleshwar-Pass-2026!"),
            ):
                r = client.post("/api/login", json={"username": uname, "password": pw})
                self.assertEqual(r.status_code, 200, f"{uname}: {r.get_data(as_text=True)}")
                u = r.get_json()["user"]
                self.assertEqual(u["username"], uname)
                self.assertEqual(u["role"], "user")
                self.assertFalse(u["can_manage_users"])

            # 2. Failed login attempt is audited without leaking plaintext password
            bad = rover_app.app.test_client().post("/api/login", json={"username": "MAHANTESH", "password": "SuperSecretWrongPassword99"})
            self.assertEqual(bad.status_code, 401)
            self.assertTrue(any(a["action"] == "LOGIN_FAILED" for a in self.db.audit_log))
            self.assertNotIn("SuperSecretWrongPassword99", repr(self.db.audit_log))

            # 3. Standard user blocked from ALL admin endpoints
            for path in ("/api/users", "/api/audit", "/api/login-events", "/api/admin/database-check", "/api/face-enrollments", "/api/face-lab/enrollments", "/api/detection-alerts", "/api/fleet/events"):
                self.assertEqual(mah_c.get(path).status_code, 403, f"MAHANTESH GET {path}")
            self.assertEqual(mah_c.post("/api/users", json={"username": "X", "password": "Password12345"}).status_code, 403)
            self.assertEqual(mah_c.post("/api/devices", json={"device_code": "R-9", "name": "Test"}).status_code, 403)
            self.assertEqual(mah_c.post("/api/simulate").status_code, 403)
            self.assertEqual(mah_c.post("/api/command", json={"command": "RESET_ESTOP"}).status_code, 403)

            # 4. Standard user allowed camera, GPS, devices, recent activity, rover drive + E-STOP
            self.assertEqual(mah_c.get("/api/camera-config").status_code, 200)
            self.assertEqual(mah_c.get("/api/rtc/ice-config").status_code, 200)
            self.assertEqual(mah_c.get("/api/devices").status_code, 200)
            self.assertEqual(mah_c.get("/api/activity/recent").status_code, 200)
            self.assertEqual(mah_c.post("/api/command", json={"command": "FORWARD"}).status_code, 200)
            self.assertEqual(mah_c.post("/api/command", json={"command": "EMERGENCY_STOP"}).status_code, 200)
            # While ESTOP is active, drive is blocked until ADMIN resets ESTOP
            self.assertEqual(mah_c.post("/api/command", json={"command": "FORWARD"}).status_code, 409)
            self.assertEqual(admin_c.post("/api/command", json={"command": "RESET_ESTOP"}).status_code, 200)
            self.assertEqual(mah_c.post("/api/command", json={"command": "FORWARD"}).status_code, 200)

            # 5. ADMIN toggles DHANUSH permissions individually & verifies backend enforcement + telemetry redaction
            dha_id = next(uid for uid, u in self.db.users.items() if u["username"] == "DHANUSH")
            patch_res = admin_c.patch(f"/api/users/{dha_id}", json={
                "can_camera": False, "can_gps": False, "can_control": False, "can_devices": False, "can_activity": False,
            })
            self.assertEqual(patch_res.status_code, 200, patch_res.get_data(as_text=True))

            self.assertEqual(dha_c.get("/api/camera-config").status_code, 403)
            self.assertEqual(dha_c.get("/api/rtc/ice-config").status_code, 403)
            self.assertEqual(dha_c.post("/api/detection-events", json={"type": "PERSON_PRESENT"}).status_code, 403)
            self.assertEqual(dha_c.post("/api/gps", json={"lat": 12.9, "lon": 77.5, "accuracy_m": 5, "source_id": "s1"}).status_code, 403)
            self.assertEqual(dha_c.get("/api/device-last-known").status_code, 403)
            self.assertEqual(dha_c.post("/api/command", json={"command": "STOP"}).status_code, 403)
            self.assertEqual(dha_c.get("/api/devices").status_code, 403)
            self.assertEqual(dha_c.get("/api/activity/recent").status_code, 403)

            tel = dha_c.get("/api/telemetry").get_json()
            self.assertIsNone(tel["lat"])
            self.assertIsNone(tel["lon"])
            self.assertEqual(tel["gps_source"], "RESTRICTED")
            self.assertFalse(tel["camera"])

            # Cross-user activity isolation check for MAHANTESH
            act_mah = mah_c.get("/api/activity/recent").get_json()["logs"]
            self.assertTrue(all(x["username"].upper() == "MAHANTESH" for x in act_mah))
            self.assertTrue(all("ip_address" not in x for x in act_mah))

            # 6. Admin password reset takes effect directly (no forced onboarding change) + self-service password change
            mam_id = next(uid for uid, u in self.db.users.items() if u["username"] == "MAMALESHWAR")
            reset = admin_c.post(f"/api/users/{mam_id}/reset-password", json={"password": "DirectReset-2026!"})
            self.assertEqual(reset.status_code, 200)
            self.assertFalse(reset.get_json()["must_change_password"])
            # Old session is immediately revoked (auth_version incremented)
            self.assertEqual(mam_c.get("/api/me").status_code, 401)
            # Login with admin-set password opens dashboard immediately with must_change_password=False
            mam_login = mam_c.post("/api/login", json={"username": "MAMALESHWAR", "password": "DirectReset-2026!"})
            self.assertEqual(mam_login.status_code, 200)
            self.assertFalse(mam_login.get_json()["user"]["must_change_password"])
            self.assertEqual(mam_c.get("/api/telemetry").status_code, 200)
            self.assertEqual(mam_c.post("/api/command", json={"command": "STOP"}).status_code, 200)
            # Self-service password change still rejects reusing the current password
            self.assertEqual(mam_c.post("/api/password/change", json={
                "current_password": "DirectReset-2026!", "new_password": "DirectReset-2026!"
            }).status_code, 400)
            # Valid self-service change succeeds and keeps dashboard accessible
            chg = mam_c.post("/api/password/change", json={
                "current_password": "DirectReset-2026!", "new_password": "Mamaleshwar-New-999!"
            })
            self.assertEqual(chg.status_code, 200, chg.get_data(as_text=True))
            self.assertFalse(chg.get_json()["user"]["must_change_password"])
            self.assertEqual(mam_c.get("/api/telemetry").status_code, 200)

            # 7. Disable/Enable user + Revoke active session + Create & Delete custom user
            mah_id = next(uid for uid, u in self.db.users.items() if u["username"] == "MAHANTESH")
            self.assertEqual(admin_c.post(f"/api/users/{mah_id}/revoke-session").status_code, 200)
            self.assertEqual(mah_c.get("/api/me").status_code, 401)

            disabled_resp = admin_c.patch(f"/api/users/{dha_id}", json={"enabled": False})
            self.assertEqual(disabled_resp.status_code, 200)
            self.assertFalse(disabled_resp.get_json()["user"]["enabled"])
            self.assertFalse(disabled_resp.get_json()["user"]["temporarily_disabled"])
            self.assertEqual(dha_c.get("/api/me").status_code, 401)
            # Valid password returns 403 disabled; wrong password returns 401
            self.assertEqual(dha_c.post("/api/login", json={"username": "DHANUSH", "password": "Dhanush-Pass-2026!"}).status_code, 403)
            self.assertEqual(dha_c.post("/api/login", json={"username": "DHANUSH", "password": "WrongPassword99"}).status_code, 401)
            re_enabled = admin_c.patch(f"/api/users/{dha_id}", json={"enabled": True})
            self.assertEqual(re_enabled.status_code, 200)
            self.assertTrue(re_enabled.get_json()["user"]["enabled"])

            # Create and delete custom user (ADMIN cannot be deleted)
            created = admin_c.post("/api/users", json={"username": "TEST_OP", "display_name": "Test Op", "password": "TestOp-Pass-2026!"})
            self.assertEqual(created.status_code, 200)
            new_uid = created.get_json()["id"]
            self.assertEqual(admin_c.delete(f"/api/users/{new_uid}").status_code, 200)
            adm_uid = next(uid for uid, u in self.db.users.items() if u["username"] == "ADMIN")
            self.assertEqual(admin_c.delete(f"/api/users/{adm_uid}").status_code, 400)


class AdminPasswordManagementTests(unittest.TestCase):
    """Verify ADMIN can change/reset ADMIN password in Admin Panel and My Profile with full enforcement."""

    def test_admin_panel_reset_and_profile_password_change_override_env_secret(self):
        db = InMemoryPostgresMock()
        uid = str(uuid.uuid4())
        db.users[uid] = {
            "id": uid, "username": "MAHANTESH", "display_name": "MAHANTESH",
            "password_hash": rover_app.generate_password_hash("Mahantesh-Init-2026!"),
            "role": "user", "enabled": True, "can_control": True, "can_manage_users": False,
            "auth_version": 0, "created_at": datetime.now(timezone.utc), "last_login_at": None,
        }
        with patch.dict(os.environ, {"DATABASE_URL": "postgresql://mock-db/neondb"}, clear=False), \
             patch.object(rover_app, "DATABASE_URL", "postgresql://mock-db/neondb"), \
             patch.object(rover_app, "_cf_hyperdrive", return_value=None), \
             patch.object(rover_app, "db_available", return_value=True), \
             patch.object(rover_app, "get_db", side_effect=lambda: db.conn()):
            rover_app._db_initialized = False
            rover_app.ensure_db()

            # 1. Start from an initial env-admin session and change password via /api/profile first.
            adm_env = rover_app.app.test_client()
            with adm_env.session_transaction() as sess:
                sess["auth_source"] = "environment"
                sess["fallback_user"] = {
                    "id": "env-admin", "username": "ADMIN", "display_name": "Bharath K J",
                    "role": "admin", "enabled": True, "can_control": True, "can_camera": True,
                    "can_gps": True, "can_devices": True, "can_activity": True, "can_manage_users": True,
                }
            # Wrong current password must fail with 403.
            bad_prof = adm_env.post("/api/profile", json={
                "display_name": "Bharath K J",
                "current_password": "WrongEnvPassword!",
                "new_password": "AdminFirstChange-2026!",
            })
            self.assertEqual(bad_prof.status_code, 403)
            # Correct env ADMIN_PASSWORD succeeds and promotes ADMIN to PostgreSQL auth.
            ok_prof = adm_env.post("/api/profile", json={
                "display_name": "Bharath K J",
                "current_password": rover_app.ADMIN_PASSWORD,
                "new_password": "AdminFirstChange-2026!",
            })
            self.assertEqual(ok_prof.status_code, 200, ok_prof.get_data(as_text=True))
            self.assertEqual(ok_prof.get_json()["user"]["password_origin"], "user_changed")
            # Active ADMIN session remains valid after updating own password.
            self.assertEqual(adm_env.get("/api/users").status_code, 200)

            # 2. Old env ADMIN_PASSWORD must now be rejected while DB is connected; new password works.
            fresh = rover_app.app.test_client()
            rover_app.clear_login_failures("127.0.0.1")
            self.assertEqual(fresh.post("/api/login", json={"username": "ADMIN", "password": rover_app.ADMIN_PASSWORD}).status_code, 401)
            rover_app.clear_login_failures("127.0.0.1")
            ok_login1 = fresh.post("/api/login", json={"username": "ADMIN", "password": "AdminFirstChange-2026!"})
            self.assertEqual(ok_login1.status_code, 200, ok_login1.get_data(as_text=True))

            # 3. Standard user cannot reset ADMIN password.
            std = rover_app.app.test_client()
            self.assertEqual(std.post("/api/login", json={"username": "MAHANTESH", "password": "Mahantesh-Init-2026!"}).status_code, 200)
            users_list = fresh.get("/api/users").get_json()["users"]
            admin_row = next(u for u in users_list if u["role"] == "admin")
            self.assertEqual(std.post(f"/api/users/{admin_row['id']}/reset-password", json={"password": "HackAttempt-2026!"}).status_code, 403)

            # 4. ADMIN resets ADMIN password inside Admin Panel endpoint.
            reset_resp = fresh.post(f"/api/users/{admin_row['id']}/reset-password", json={"password": "AdminPanelReset-2026!"})
            self.assertEqual(reset_resp.status_code, 200, reset_resp.get_data(as_text=True))
            # Current Admin Panel session stays authenticated!
            self.assertEqual(fresh.get("/api/users").status_code, 200)

            # Previous password fails, Admin Panel password succeeds.
            c2 = rover_app.app.test_client()
            rover_app.clear_login_failures("127.0.0.1")
            self.assertEqual(c2.post("/api/login", json={"username": "ADMIN", "password": "AdminFirstChange-2026!"}).status_code, 401)
            rover_app.clear_login_failures("127.0.0.1")
            self.assertEqual(c2.post("/api/login", json={"username": "ADMIN", "password": "AdminPanelReset-2026!"}).status_code, 200)


if __name__ == "__main__":
    unittest.main()
