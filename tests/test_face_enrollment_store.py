import asyncio
import unittest

from src.face_enrollment_store import FaceEnrollmentStore


class MemoryStorage:
    def __init__(self, initial=None):
        self.values = dict(initial or {})

    async def get(self, key):
        return self.values.get(key)

    async def put(self, key, value):
        self.values[key] = value

    async def delete(self, key):
        self.values.pop(key, None)


class FaceEnrollmentStoreTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.storage = MemoryStorage()
        self.events = []
        self.store = FaceEnrollmentStore(self.storage, self.events.append, asyncio.Lock())

    @staticmethod
    def row(ident, blob="a256gcm.v1.ciphertext", **extra):
        return {"id": ident, "blob": blob, "created_at": "2026-01-01T00:00:00Z", "created_by": "admin", **extra}

    async def test_add_get_replace_list_and_delete_use_per_profile_keys(self):
        ident = "11111111-1111-4111-8111-111111111111"
        added = await self.store.handle({"op": "add", "enrollment": self.row(ident)})
        self.assertTrue(added["ok"])
        self.assertEqual(self.storage.values["face_enrollment:" + ident], "a256gcm.v1.ciphertext")
        self.assertNotIn("blob", self.storage.values["face_enrollments"][0])
        self.assertEqual((await self.store.handle({"op": "get", "id": ident}))["enrollment"]["blob"], "a256gcm.v1.ciphertext")

        replacement = await self.store.handle({"op": "replace", "enrollment": self.row(ident, "a256gcm.v1.new")})
        self.assertTrue(replacement["ok"])
        self.assertEqual((await self.store.handle({"op": "list"}))["enrollments"][0]["blob"], "a256gcm.v1.new")
        self.assertTrue((await self.store.handle({"op": "delete", "id": ident}))["ok"])
        self.assertNotIn("face_enrollment:" + ident, self.storage.values)
        self.assertEqual(self.storage.values["face_enrollments"], [])

    async def test_migrates_legacy_list_and_preserves_ciphertext(self):
        ident = "22222222-2222-4222-8222-222222222222"
        self.storage.values["face_enrollments"] = [self.row(ident)]
        result = await self.store.handle({"op": "list"})
        self.assertTrue(result["ok"])
        self.assertEqual(result["enrollments"][0]["blob"], "a256gcm.v1.ciphertext")
        self.assertNotIn("blob", self.storage.values["face_enrollments"][0])
        self.assertEqual(self.storage.values["face_enrollment:" + ident], "a256gcm.v1.ciphertext")

    async def test_bad_legacy_row_fails_without_replacing_old_index(self):
        old = [{"id": "bad", "blob": "plain text"}]
        self.storage.values["face_enrollments"] = old
        result = await self.store.handle({"op": "list"})
        self.assertEqual(result["error"], "storage_migration_failed")
        self.assertEqual(self.storage.values["face_enrollments"], old)

    async def test_oversized_or_unencrypted_payload_is_rejected(self):
        ident = "33333333-3333-4333-8333-333333333333"
        for blob in ("plaintext", "a256gcm.v1." + "x" * (FaceEnrollmentStore.MAX_CIPHERTEXT_CHARS + 1)):
            result = await self.store.handle({"op": "add", "enrollment": self.row(ident, blob)})
            self.assertEqual(result["error"], "bad_request")

    async def test_missing_profile_ciphertext_fails_closed(self):
        ident = "44444444-4444-4444-8444-444444444444"
        self.storage.values["face_enrollments"] = [{"id": ident, "created_at": "", "created_by": ""}]
        self.assertEqual((await self.store.handle({"op": "list"}))["error"], "storage_record_missing")


if __name__ == "__main__":
    unittest.main()
