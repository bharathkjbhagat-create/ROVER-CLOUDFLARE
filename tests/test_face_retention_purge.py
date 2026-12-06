"""Secure deletion / retention (spec sections 8 and 11): legacy descriptor purge after a verified ArcFace upgrade,
rollback refusal afterwards, and the operator-triggered retention purge (dry run by default)."""
from __future__ import annotations

import os
import sys
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_vision_backend as base  # noqa: E402

QUANT = [((i * 7) % 255) - 127 for i in range(512)]
MODEL = {"name": "arcface", "version": "test-model-1", "dim": 512}
SFACE_QUANT = [((i * 11) % 255) - 127 for i in range(128)]
SFACE_MODEL = {"name": "sface", "version": "opencv-sface-test-1", "dim": 128}


class _Base(unittest.TestCase):
    enroll = base.VisionBackendTests.enroll
    login = base.VisionBackendTests.login

    def setUp(self):
        base.VisionBackendTests.setUp(self)
        self.login()
        self.audits = []
        real = base.rover_app.audit
        patcher = mock.patch.object(base.rover_app, "audit", side_effect=lambda action, *a, **k: (self.audits.append(action), real(action, *a, **k))[1])
        patcher.start()
        self.addCleanup(patcher.stop)

    def tearDown(self):
        base.VisionBackendTests.tearDown(self)

    def new_profile(self, upgrade=True):
        ident = self.enroll().get_json()["id"]
        if upgrade:
            r = self.client.put(f"/api/face-enrollments/{ident}/arcface", json={"consent": True, "model": MODEL, "descriptors": [QUANT]})
            self.assertEqual(r.status_code, 200)
        return ident

    def listing(self):
        return {i["id"]: i for i in self.client.get("/api/face-enrollments").get_json()["enrollments"]}


class LegacyPurgeTests(_Base):
    def test_new_sface_only_enrollment_creates_encrypted_profile_without_legacy_model(self):
        photo = "data:image/jpeg;base64," + base.JPEG
        r = self.client.post("/api/face-enrollments", json={
            "name": "Asha Rao", "consent": True, "photos": [photo],
            "sface": {"model": SFACE_MODEL, "quant": 127, "descriptors": [SFACE_QUANT]},
        })
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        ident = r.get_json()["id"]
        item = self.listing()[ident]
        self.assertEqual(item["id"], ident)
        self.assertEqual(item["sface"]["model"], SFACE_MODEL)
        self.assertEqual(item["sface"]["descriptors"], [SFACE_QUANT])
        self.assertEqual(item["descriptors"], [])
        self.assertTrue(item["legacy_removed"])
        self.assertEqual(self.client.get(f"/api/face-enrollments/{ident}/photo").status_code, 200)

    def purge(self, ident, **body):
        return self.client.delete(f"/api/face-enrollments/{ident}/legacy", json=body)

    def test_requires_confirmation_and_a_verified_arcface_profile(self):
        legacy_only = self.new_profile(upgrade=False)
        self.assertEqual(self.purge(legacy_only).status_code, 400)                                  # no confirm
        r = self.purge(legacy_only, confirm=True)
        self.assertEqual(r.status_code, 409, r.get_data(as_text=True))                              # nothing to replace it with
        self.assertEqual(len(self.listing()[legacy_only]["descriptors"]), 1)                        # legacy data untouched
        upgraded = self.new_profile()
        self.assertEqual(self.purge(upgraded).status_code, 400)
        self.assertEqual(len(self.listing()[upgraded]["descriptors"]), 1)
        self.assertNotIn("FACE_LEGACY_DATA_REMOVED", self.audits)

    def test_purge_removes_legacy_descriptors_keeps_arcface_and_photo_and_is_audited(self):
        ident = self.new_profile()
        r = self.purge(ident, confirm=True)
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        item = self.listing()[ident]                                                                  # the list endpoint still accepts the record
        self.assertEqual(item["descriptors"], []); self.assertIsNone(item["descriptor"]); self.assertTrue(item["legacy_removed"])
        self.assertEqual(item["arcface"]["descriptors"], [QUANT]); self.assertEqual(item["id"], ident)
        self.assertEqual(self.client.get(f"/api/face-enrollments/{ident}/photo").status_code, 200)
        self.assertIn("FACE_LEGACY_DATA_REMOVED", self.audits)
        self.assertEqual(self.purge(ident, confirm=True).status_code, 200)                            # idempotent

    def test_arcface_rollback_is_refused_after_purge(self):
        ident = self.new_profile()
        self.purge(ident, confirm=True)
        r = self.client.delete(f"/api/face-enrollments/{ident}/arcface")
        self.assertEqual(r.status_code, 409, r.get_data(as_text=True))
        self.assertIsNotNone(self.listing()[ident]["arcface"])                                        # profile was not left without any template

    def test_re_enrolment_after_purge_replaces_the_arcface_block(self):
        ident = self.new_profile()
        self.purge(ident, confirm=True)
        other = [-q for q in QUANT]
        r = self.client.put(f"/api/face-enrollments/{ident}/arcface", json={"consent": True, "model": MODEL, "descriptors": [other]})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(self.listing()[ident]["arcface"]["descriptors"], [other])

    def test_auth_origin_and_ids(self):
        ident = self.new_profile()
        anon = base.rover_app.app.test_client()
        self.assertIn(anon.delete(f"/api/face-enrollments/{ident}/legacy", json={"confirm": True}).status_code, (401, 403))
        r = self.client.delete(f"/api/face-enrollments/{ident}/legacy", headers={"Origin": "https://evil.example"}, json={"confirm": True})
        self.assertIn(r.status_code, (400, 403))
        self.assertEqual(len(self.listing()[ident]["descriptors"]), 1)
        self.assertEqual(self.purge(str(uuid.uuid4()), confirm=True).status_code, 404)
        self.assertEqual(self.client.delete("/api/face-enrollments/not-a-uuid/legacy", json={"confirm": True}).status_code, 404)

    def test_no_embedding_values_in_audit_or_response(self):
        ident = self.new_profile()
        r = self.purge(ident, confirm=True)
        self.assertNotIn(str(QUANT[:6])[1:-1], r.get_data(as_text=True))

    def test_sface_upgrade_preserves_person_id_and_all_older_templates(self):
        ident = self.new_profile()
        before = self.listing()[ident]
        legacy_descriptors = before["descriptors"]
        arcface_descriptors = before["arcface"]["descriptors"]
        r = self.client.put(f"/api/face-enrollments/{ident}/sface", json={
            "consent": True, "model": SFACE_MODEL, "descriptors": [SFACE_QUANT]
        })
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        after = self.listing()[ident]
        self.assertEqual(after["id"], ident)
        self.assertEqual(after["descriptors"], legacy_descriptors)
        self.assertEqual(after["arcface"]["descriptors"], arcface_descriptors)
        self.assertEqual(after["sface"]["model"], SFACE_MODEL)
        self.assertEqual(after["sface"]["descriptors"], [SFACE_QUANT])
        self.assertIn("FACE_SFACE_ENROLLED", self.audits)

    def test_sface_upgrade_appends_more_than_three_templates_without_losing_id_or_old_data(self):
        ident = self.new_profile()
        before = self.listing()[ident]
        expected = []
        for offset in range(4):
            vector = [max(-127, min(127, value + offset)) for value in SFACE_QUANT]
            expected.append(vector)
            response = self.client.put(f"/api/face-enrollments/{ident}/sface", json={
                "consent": True, "model": SFACE_MODEL, "descriptors": [vector]
            })
            self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        after = self.listing()[ident]
        self.assertEqual(after["id"], ident)
        self.assertEqual(after["sface"]["descriptors"], expected)
        self.assertEqual(after["descriptors"], before["descriptors"])
        self.assertEqual(after["arcface"]["descriptors"], before["arcface"]["descriptors"])

    def test_sface_rollback_removes_only_sface_and_does_not_replace_id(self):
        ident = self.new_profile()
        self.client.put(f"/api/face-enrollments/{ident}/sface", json={
            "consent": True, "model": SFACE_MODEL, "descriptors": [SFACE_QUANT]
        })
        r = self.client.delete(f"/api/face-enrollments/{ident}/sface")
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        after = self.listing()[ident]
        self.assertEqual(after["id"], ident)
        self.assertIsNone(after["sface"])
        self.assertIsNotNone(after["arcface"])
        self.assertEqual(len(after["descriptors"]), 1)


class RetentionTests(_Base):
    def age(self, ident, days):
        row = base.rover_app._LOCAL_FACE_ENROLLMENTS[ident]
        row["created_at"] = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()

    def purge(self, **body):
        return self.client.post("/api/face-enrollments/purge-expired", json=body)

    def test_not_configured_means_no_limit_and_no_deletion(self):
        ident = self.new_profile(upgrade=False); self.age(ident, 4000)
        with mock.patch.dict(os.environ, {"FACE_RETENTION_DAYS": ""}):
            self.assertEqual(self.purge(confirm=True).status_code, 400)
            self.assertFalse(self.listing()[ident]["retention_expired"])
        for bad in ("abc", "0", "-5", "99999"):
            with mock.patch.dict(os.environ, {"FACE_RETENTION_DAYS": bad}):
                self.assertEqual(self.purge(confirm=True).status_code, 400, bad)
        self.assertIn(ident, self.listing())

    def test_dry_run_lists_only_expired_and_deletes_nothing(self):
        old, fresh = self.new_profile(upgrade=False), self.new_profile(upgrade=False)
        self.age(old, 200)
        with mock.patch.dict(os.environ, {"FACE_RETENTION_DAYS": "90"}):
            r = self.purge()
            data = r.get_json()
            self.assertEqual(r.status_code, 200)
            self.assertTrue(data["dry_run"]); self.assertEqual([e["id"] for e in data["expired"]], [old]); self.assertEqual(data["deleted"], [])
            listing = self.listing()
            self.assertTrue(listing[old]["retention_expired"]); self.assertFalse(listing[fresh]["retention_expired"])
            self.assertEqual(set(listing), {old, fresh})
        self.assertNotIn("FACE_ENROLLMENT_RETENTION_PURGED", self.audits)

    def test_confirm_deletes_only_expired_and_audits_each(self):
        old, fresh = self.new_profile(upgrade=False), self.new_profile(upgrade=False)
        self.age(old, 200)
        with mock.patch.dict(os.environ, {"FACE_RETENTION_DAYS": "90"}):
            data = self.purge(confirm=True).get_json()
        self.assertFalse(data["dry_run"]); self.assertEqual(data["deleted"], [old])
        self.assertEqual(set(self.listing()), {fresh})
        self.assertEqual(self.audits.count("FACE_ENROLLMENT_RETENTION_PURGED"), 1)

    def test_recent_arcface_re_enrolment_renews_the_retention_clock(self):
        ident = self.new_profile(upgrade=False); self.age(ident, 200)
        with mock.patch.dict(os.environ, {"FACE_RETENTION_DAYS": "90"}):
            self.assertTrue(self.listing()[ident]["retention_expired"])
            self.client.put(f"/api/face-enrollments/{ident}/arcface", json={"consent": True, "model": MODEL, "descriptors": [QUANT]})
            self.assertFalse(self.listing()[ident]["retention_expired"])
            self.assertEqual(self.purge(confirm=True).get_json()["deleted"], [])

    def test_unparsable_timestamp_is_never_expired(self):
        ident = self.new_profile(upgrade=False)
        base.rover_app._LOCAL_FACE_ENROLLMENTS[ident]["created_at"] = "garbage"
        with mock.patch.dict(os.environ, {"FACE_RETENTION_DAYS": "1"}):
            self.assertEqual(self.purge(confirm=True).get_json()["deleted"], [])
        self.assertIn(ident, self.listing())

    def test_admin_and_same_origin_only(self):
        with mock.patch.dict(os.environ, {"FACE_RETENTION_DAYS": "1"}):
            anon = base.rover_app.app.test_client()
            self.assertIn(anon.post("/api/face-enrollments/purge-expired", json={"confirm": True}).status_code, (401, 403))
            r = self.client.post("/api/face-enrollments/purge-expired", headers={"Origin": "https://evil.example"}, json={"confirm": True})
            self.assertIn(r.status_code, (400, 403))


if __name__ == "__main__":
    unittest.main()
