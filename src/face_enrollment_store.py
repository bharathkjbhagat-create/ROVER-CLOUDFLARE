"""Encrypted face-profile Durable Object storage with legacy-list migration.

The Durable Object stores ciphertext only. Profile payloads are sharded by id so
the enrollment index does not grow with biometric data and exceed a single
Durable Object value limit.
"""
import json


class FaceEnrollmentStore:
    INDEX_KEY = "face_enrollments"
    PROFILE_PREFIX = "face_enrollment:"
    MAX_PROFILES = 50
    MAX_CIPHERTEXT_CHARS = 120000

    def __init__(self, storage, broadcast, lock):
        self.storage = storage
        self.broadcast = broadcast
        self.lock = lock

    async def handle(self, request_json):
        async with self.lock:
            try:
                request = json.loads(request_json) if isinstance(request_json, str) else request_json
            except Exception:
                return {"ok": False, "error": "bad_request"}
            if not isinstance(request, dict):
                return {"ok": False, "error": "bad_request"}

            operation = str(request.get("op") or "")
            rows = await self.storage.get(self.INDEX_KEY)
            if not isinstance(rows, list):
                rows = []
            rows = [row for row in rows if isinstance(row, dict)]

            # Restart-safe migration: leave the previous complete list in place
            # until each encrypted value has been copied and verified.
            if any(isinstance(row.get("blob"), str) for row in rows):
                metadata = []
                for old in rows:
                    ident = str(old.get("id") or "")
                    blob = old.get("blob")
                    if len(ident) != 36 or not isinstance(blob, str) or not blob.startswith("a256gcm.v1."):
                        return {"ok": False, "error": "storage_migration_failed"}
                    key = self.PROFILE_PREFIX + ident
                    await self.storage.put(key, blob)
                    if await self.storage.get(key) != blob:
                        return {"ok": False, "error": "storage_migration_failed"}
                    metadata.append(self._metadata(old))
                await self.storage.put(self.INDEX_KEY, metadata)
                rows = metadata

            if operation == "list":
                result = []
                for meta in rows:
                    row = await self._load(meta)
                    if row is None:
                        return {"ok": False, "error": "storage_record_missing"}
                    result.append(row)
                return {"ok": True, "enrollments": result}

            if operation == "add":
                enrollment = request.get("enrollment")
                if not isinstance(enrollment, dict):
                    return {"ok": False, "error": "bad_request"}
                ident, blob = str(enrollment.get("id") or ""), enrollment.get("blob")
                if not self._valid(ident, blob):
                    return {"ok": False, "error": "bad_request"}
                if any(row.get("id") == ident for row in rows) or await self.storage.get(self.PROFILE_PREFIX + ident):
                    return {"ok": False, "error": "duplicate"}
                if len(rows) >= self.MAX_PROFILES:
                    return {"ok": False, "error": "enrollment_limit"}
                await self.storage.put(self.PROFILE_PREFIX + ident, blob)
                if await self.storage.get(self.PROFILE_PREFIX + ident) != blob:
                    return {"ok": False, "error": "storage_write_failed"}
                rows.append(self._metadata(enrollment))
                await self.storage.put(self.INDEX_KEY, rows)
                self.broadcast({"type": "face_profiles_changed", "operation": "added", "profile_id": ident})
                return {"ok": True, "id": ident}

            if operation in {"replace", "update"}:
                # Both the current app adapter (id/blob) and the store's
                # enrollment-shaped API are supported during the migration.
                enrollment = request.get("enrollment")
                if isinstance(enrollment, dict):
                    ident = str(enrollment.get("id") or "")
                    blob = enrollment.get("blob")
                else:
                    ident = str(request.get("id") or "")
                    blob = request.get("blob")
                if not self._valid(ident, blob):
                    return {"ok": False, "error": "bad_request"}
                if not any(row.get("id") == ident for row in rows):
                    return {"ok": False, "error": "not_found"}
                await self.storage.put(self.PROFILE_PREFIX + ident, blob)
                if await self.storage.get(self.PROFILE_PREFIX + ident) != blob:
                    return {"ok": False, "error": "storage_write_failed"}
                if request.get("created_at"):
                    for row in rows:
                        if row.get("id") == ident:
                            row["created_at"] = str(request["created_at"])[:40]
                            break
                    await self.storage.put(self.INDEX_KEY, rows)
                self.broadcast({"type": "face_profiles_changed", "operation": "updated", "profile_id": ident})
                return {"ok": True, "id": ident}

            if operation == "get":
                ident = str(request.get("id") or "")
                meta = next((item for item in rows if item.get("id") == ident), None)
                if not meta:
                    return {"ok": False, "error": "not_found"}
                row = await self._load(meta)
                return {"ok": True, "enrollment": row} if row else {"ok": False, "error": "storage_record_missing"}

            if operation == "delete":
                ident = str(request.get("id") or "")
                retained = [row for row in rows if row.get("id") != ident]
                if len(retained) == len(rows):
                    return {"ok": False, "error": "not_found"}
                # Make the item inaccessible before deleting its ciphertext. A
                # crash between writes leaves only an unreferenced encrypted key.
                await self.storage.put(self.INDEX_KEY, retained)
                await self.storage.delete(self.PROFILE_PREFIX + ident)
                self.broadcast({"type": "face_profiles_changed", "operation": "deleted", "profile_id": ident})
                return {"ok": True, "id": ident}
            return {"ok": False, "error": "bad_request"}

    async def _load(self, meta):
        ident = str(meta.get("id") or "")
        blob = await self.storage.get(self.PROFILE_PREFIX + ident)
        if not isinstance(blob, str) or not blob.startswith("a256gcm.v1."):
            return None
        return {**self._metadata(meta), "blob": blob}

    @staticmethod
    def _valid(ident, blob):
        return len(ident) == 36 and isinstance(blob, str) and blob.startswith("a256gcm.v1.") and len(blob) <= FaceEnrollmentStore.MAX_CIPHERTEXT_CHARS

    @staticmethod
    def _metadata(row):
        return {
            "id": str(row.get("id") or ""),
            "created_at": str(row.get("created_at") or "")[:40],
            "created_by": str(row.get("created_by") or "")[:64],
        }
