import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  ARCFACE_EMBEDDING_DIM,
  LEGACY_DESCRIPTOR_DIM,
  decryptAndValidateEnrollment,
  encryptEnrollmentPayload,
  migrateEnrollmentPayload,
  parseEnrollmentInput,
  rollbackEnrollmentPayload,
  validArcFaceEmbedding,
  validLegacyDescriptor,
} from "../src/faceBiometrics.js";

const TEST_KEY = "defenx-test-biometric-aes256gcm-key-0123456789";

function makeValidJpegB64(): string {
  // Minimal valid JPEG SOI + APP0 header + padding >= 100 bytes
  const buf = Buffer.alloc(160, 0x22);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xe0;
  buf[buf.length - 2] = 0xff;
  buf[buf.length - 1] = 0xd9;
  return buf.toString("base64");
}

function makeVector(dim: number, seed = 1): number[] {
  const out: number[] = [];
  for (let i = 0; i < dim; i++) {
    out.push(Math.sin((i + 1) * seed) * 0.5);
  }
  return out;
}

test("validates 128-d legacy descriptors and 512-d ArcFace embeddings independently and L2-normalizes ArcFace", () => {
  const d128 = makeVector(LEGACY_DESCRIPTOR_DIM, 2);
  const e512 = makeVector(ARCFACE_EMBEDDING_DIM, 3);

  assert.ok(validLegacyDescriptor(d128));
  assert.equal(validLegacyDescriptor(e512), null);

  const normalized = validArcFaceEmbedding(e512);
  assert.ok(normalized);
  assert.equal(normalized!.length, 512);
  const norm = Math.sqrt(normalized!.reduce((s, v) => s + v * v, 0));
  assert.ok(Math.abs(norm - 1.0) < 1e-4, `Expected unit L2 norm, got ${norm}`);

  // Reject zero vector, wrong dimension, NaN, out-of-range
  assert.equal(validArcFaceEmbedding(new Array(512).fill(0)), null);
  assert.equal(validArcFaceEmbedding(d128), null);
  const bad = [...e512];
  bad[10] = Number.NaN;
  assert.equal(validArcFaceEmbedding(bad), null);
});

test("rejects missing consent and rejects mixing legacy 128-d descriptors with 512-d ArcFace embeddings", () => {
  const jpeg = makeValidJpegB64();
  const now = new Date().toISOString();

  const noConsent = parseEnrollmentInput(
    { name: "Alice", consent: false, model: "arcface", embeddings: [makeVector(512, 1)], photos: [jpeg] },
    now
  );
  assert.equal(noConsent.ok, false);

  const mixed = parseEnrollmentInput(
    {
      name: "Alice",
      consent: true,
      model: "arcface",
      enrollmentVersion: 2,
      embeddings: [makeVector(512, 1)],
      descriptors: [makeVector(128, 1)],
      photos: [jpeg],
    },
    now
  );
  assert.equal(mixed.ok, false);
  if (!mixed.ok) {
    assert.match(mixed.error, /Cannot mix legacy/i);
  }
});

test("encrypts v2 ArcFace enrollment with AES-256-GCM AAD, detects tampering/wrong ID, and supports v1 -> v2 migration + rollback", () => {
  const jpeg = makeValidJpegB64();
  const now = "2026-12-05T00:00:00.000Z";
  const id = crypto.randomUUID();

  // 1. Create legacy v1 enrollment
  const v1Parsed = parseEnrollmentInput(
    { name: "Priya", consent: true, descriptors: [makeVector(128, 7)], photos: [jpeg] },
    now
  );
  assert.equal(v1Parsed.ok, true);
  if (!v1Parsed.ok) return;

  const v1Blob = encryptEnrollmentPayload(TEST_KEY, id, v1Parsed.payload);
  assert.ok(v1Blob.startsWith("a256gcm.v1."));
  // Ciphertext must never leak plaintext name or raw descriptor
  assert.equal(v1Blob.includes("Priya"), false);

  // Tampered ciphertext must fail AES-GCM authentication
  const tampered = v1Blob.slice(0, -4) + "AAAA";
  assert.throws(() => decryptAndValidateEnrollment(TEST_KEY, id, tampered, now));

  // Wrong enrollmentId (AAD mismatch) must fail AES-GCM authentication
  assert.throws(() => decryptAndValidateEnrollment(TEST_KEY, crypto.randomUUID(), v1Blob, now));

  // Valid decrypt
  const decV1 = decryptAndValidateEnrollment(TEST_KEY, id, v1Blob, now);
  assert.equal(decV1.publicRecord.enrollmentVersion, 1);
  assert.equal(decV1.publicRecord.model, "face-api");
  assert.equal(decV1.publicRecord.profileId, id);

  // 2. Migrate v1 -> v2 ArcFace preserving legacy backup
  const mig = migrateEnrollmentPayload(
    decV1.payload,
    { modelVersion: "arcface-w600k-mbf-v2", embeddings: [makeVector(512, 11)] },
    "2026-12-05T01:00:00.000Z"
  );
  assert.equal(mig.ok, true);
  if (!mig.ok) return;

  const v2Blob = encryptEnrollmentPayload(TEST_KEY, id, mig.payload);
  const decV2 = decryptAndValidateEnrollment(TEST_KEY, id, v2Blob, now);
  assert.equal(decV2.publicRecord.enrollmentVersion, 2);
  assert.equal(decV2.publicRecord.model, "arcface");
  assert.equal(decV2.publicRecord.embeddings?.length, 1);
  assert.equal(decV2.publicRecord.embeddings?.[0].length, 512);
  assert.equal(decV2.publicRecord.hasLegacyBackup, true);

  // 3. Roll back v2 -> v1 cleanly
  const rolled = rollbackEnrollmentPayload(decV2.payload);
  assert.equal(rolled.ok, true);
  if (!rolled.ok) return;
  assert.equal(rolled.payload.enrollmentVersion, 1);
  assert.equal(rolled.payload.model, "face-api");
  assert.equal(rolled.payload.descriptors?.length, 1);
  assert.equal(rolled.payload.descriptors?.[0].length, 128);
});

test("migration flags requiresReenrollment without deleting profile when original reference photos are missing", () => {
  const noPhotosPayload = {
    name: "Legacy User",
    model: "face-api" as const,
    modelVersion: "face-api-1.7.15-v1",
    enrollmentVersion: 1 as const,
    descriptors: [makeVector(128, 9)],
    photos: [],
    legacy_backup: null,
  };
  const mig = migrateEnrollmentPayload(
    noPhotosPayload,
    { embeddings: [makeVector(512, 9)] },
    new Date().toISOString()
  );
  assert.equal(mig.ok, false);
  if (!mig.ok) {
    assert.equal(mig.requiresReenrollment, true);
  }
});
