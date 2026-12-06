/**
 * DEFENX Server-Side Biometric Schema v1/v2 Validation, Encryption, Migration & Rollback.
 *
 * Security & Biometric Isolation Rules:
 *  - Legacy v1 records store 128-dim face-api.js descriptors (`model: "face-api"`).
 *  - Upgraded v2 records store 512-dim L2-normalized ArcFace embeddings (`model: "arcface"`, `enrollmentVersion: 2`).
 *  - NEVER mix 128-dim descriptors and 512-dim embeddings in the same embedding array.
 *  - Migration preserves `legacy_backup` inside the AES-256-GCM encrypted payload so rollback is lossless.
 *  - Profiles without reference photos are marked `requiresReenrollment: true` and NEVER silently deleted.
 *  - Raw biometric vectors and photos are NEVER placed in audit logs or error strings.
 */

import {
  BiometricCryptoError,
  decryptBiometricBytes,
  encryptBiometricBytes,
} from "./crypto.js";

export const LEGACY_DESCRIPTOR_DIM = 128;
export const ARCFACE_EMBEDDING_DIM = 512;
export const SFACE_EMBEDDING_DIM = 128;
export const SFACE_QUANT = 127;
export const MAX_SAMPLES_PER_PROFILE = 3;
export const MAX_FACE_PHOTO_B64 = 24 * 1024;
export const DEFAULT_ARCFACE_MODEL_VERSION = "arcface-w600k-mbf-v2";

export interface SfaceModelTag {
  name: "sface";
  version: string;
  dim: 128;
}

export interface SfaceBlock {
  model: SfaceModelTag;
  quant: 127;
  descriptors: number[][];
  createdAt?: string;
}

export interface StoredEnrollmentPayload {
  name: string;
  model: "face-api" | "arcface" | "sface";
  modelVersion: string;
  enrollmentVersion: 1 | 2 | 3;
  /** v1 legacy 128-d descriptors (present for v1 records) */
  descriptor?: number[];
  descriptors?: number[][];
  /** v2 ArcFace 512-d L2-normalized embeddings (present for v2 records) */
  embeddings?: number[][];
  /** SFace quantized 128-d templates (present for SFace records or upgraded profiles) */
  sface?: SfaceBlock | null;
  /** Encrypted reference thumbnails (JPEG base64) */
  photo?: string;
  photos: string[];
  /** Preserved v1 biometric backup during v1 -> v2 migration for safe rollback */
  legacy_backup?: {
    model: "face-api";
    modelVersion: string;
    enrollmentVersion: 1;
    descriptors: number[][];
    migratedAt: string;
  } | null;
  requiresReenrollment?: boolean;
  createdAt?: string;
  migratedAt?: string;
}

export interface PublicEnrollmentRecord {
  id: string;
  profileId: string;
  name: string;
  model: "face-api" | "arcface" | "sface";
  modelVersion: string;
  enrollmentVersion: 1 | 2 | 3;
  descriptor?: number[];
  descriptors?: number[][];
  embeddings?: number[][];
  sface?: SfaceBlock | null;
  photo_count: number;
  hasLegacyBackup: boolean;
  requiresReenrollment: boolean;
  created_at: string;
  createdAt: string;
}

export function faceAad(enrollmentId: string, field = "record"): string {
  return `defenx-face-enrollment:${enrollmentId}:${field}:v1`;
}

export function cleanPersonName(value: unknown): string {
  return String(value || "")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ")
    .slice(0, 80);
}

export function validLegacyDescriptor(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length !== LEGACY_DESCRIPTOR_DIM) return null;
  const out: number[] = [];
  for (const item of value) {
    if (typeof item !== "number" || !Number.isFinite(item) || Math.abs(item) > 5) return null;
    out.push(Math.round(item * 1_000_000) / 1_000_000);
  }
  return out;
}

export function validArcFaceEmbedding(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length !== ARCFACE_EMBEDDING_DIM) return null;
  let normSq = 0;
  const raw: number[] = new Array(ARCFACE_EMBEDDING_DIM);
  for (let i = 0; i < ARCFACE_EMBEDDING_DIM; i++) {
    const item = value[i];
    if (typeof item !== "number" || !Number.isFinite(item) || Math.abs(item) > 5) return null;
    raw[i] = item;
    normSq += item * item;
  }
  const norm = Math.sqrt(normSq);
  if (!Number.isFinite(norm) || norm < 1e-6) return null;
  // Store strictly L2-normalized unit vectors for cosine similarity matching
  const out: number[] = new Array(ARCFACE_EMBEDDING_DIM);
  for (let i = 0; i < ARCFACE_EMBEDDING_DIM; i++) {
    out[i] = Math.round((raw[i] / norm) * 1_000_000) / 1_000_000;
  }
  return out;
}

export function validJpegB64(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let b64 = value;
  if (b64.startsWith("data:image/jpeg;base64,")) {
    b64 = b64.slice("data:image/jpeg;base64,".length);
  }
  if (!b64 || b64.length > MAX_FACE_PHOTO_B64) return null;
  const raw = Buffer.from(b64, "base64");
  if (raw.length < 100 || raw[0] !== 0xff || raw[1] !== 0xd8 || raw[2] !== 0xff) return null;
  return b64;
}

export function validSfaceDescriptor(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length !== SFACE_EMBEDDING_DIM) return null;
  const out: number[] = new Array(SFACE_EMBEDDING_DIM);
  let nonZero = 0;
  for (let i = 0; i < SFACE_EMBEDDING_DIM; i++) {
    const item = value[i];
    if (typeof item !== "number" || !Number.isFinite(item) || !Number.isInteger(item)) return null;
    if (item < -SFACE_QUANT || item > SFACE_QUANT) return null;
    if (item !== 0) nonZero++;
    out[i] = item;
  }
  return nonZero > 0 ? out : null;
}

export function validSfaceBlock(value: unknown): SfaceBlock | null {
  if (!value || typeof value !== "object") return null;
  const block = value as Record<string, unknown>;
  const modelRaw = block.model as Record<string, unknown> | undefined;
  if (!modelRaw || typeof modelRaw !== "object") return null;
  const name = String(modelRaw.name || "").trim().toLowerCase();
  const version = String(modelRaw.version || "").trim().slice(0, 64);
  const dim = Number(modelRaw.dim);
  const quant = Number(block.quant ?? SFACE_QUANT);
  if (name !== "sface" || !version || dim !== SFACE_EMBEDDING_DIM || quant !== SFACE_QUANT) {
    return null;
  }
  const rawDescs = Array.isArray(block.descriptors) ? block.descriptors : [];
  if (rawDescs.length < 1 || rawDescs.length > MAX_SAMPLES_PER_PROFILE) return null;
  const descriptors: number[][] = [];
  for (const d of rawDescs) {
    const valid = validSfaceDescriptor(d);
    if (!valid) return null;
    descriptors.push(valid);
  }
  const createdAt = typeof block.createdAt === "string" ? block.createdAt : undefined;
  return {
    model: { name: "sface", version, dim: SFACE_EMBEDDING_DIM },
    quant: SFACE_QUANT,
    descriptors,
    ...(createdAt ? { createdAt } : {}),
  };
}

export function parseEnrollmentInput(
  body: Record<string, unknown>,
  nowIso: string
): { ok: true; payload: StoredEnrollmentPayload } | { ok: false; error: string } {
  const name = cleanPersonName(body.name);
  if (!name) return { ok: false, error: "A name is required" };
  if (body.consent !== true) {
    return { ok: false, error: "Documented consent from the person is required" };
  }

  const rawPhotos = Array.isArray(body.photos) ? body.photos : [body.photo];
  const photos = rawPhotos.map(validJpegB64);
  if (photos.length < 1 || photos.length > MAX_SAMPLES_PER_PROFILE || photos.some((p) => p === null)) {
    return { ok: false, error: "Provide 1-3 valid JPEG reference photographs" };
  }
  const cleanPhotos = photos as string[];

  if (body.sface !== undefined) {
    const sface = validSfaceBlock(body.sface);
    if (!sface || sface.descriptors.length !== cleanPhotos.length) {
      return {
        ok: false,
        error: "Provide matching sets of 1-3 valid SFace 128-dim templates and JPEG photographs",
      };
    }
    sface.createdAt = nowIso;
    return {
      ok: true,
      payload: {
        name,
        model: "sface",
        modelVersion: sface.model.version,
        enrollmentVersion: 3,
        sface,
        photo: cleanPhotos[0],
        photos: cleanPhotos,
        legacy_backup: null,
        requiresReenrollment: false,
        createdAt: nowIso,
      },
    };
  }

  const requestedModel = String(body.model || "").trim().toLowerCase();
  const isV2 =
    requestedModel === "arcface" ||
    body.enrollmentVersion === 2 ||
    Array.isArray(body.embeddings);

  if (isV2) {
    // Reject mixed legacy/ArcFace payloads so feature spaces can never be conflated
    if (body.descriptors !== undefined || body.descriptor !== undefined) {
      return {
        ok: false,
        error: "Cannot mix legacy face-api descriptors with ArcFace embeddings in the same enrollment",
      };
    }
    const rawEmbeddings = Array.isArray(body.embeddings) ? body.embeddings : [];
    const embeddings = rawEmbeddings.map(validArcFaceEmbedding);
    if (
      embeddings.length < 1 ||
      embeddings.length > MAX_SAMPLES_PER_PROFILE ||
      embeddings.length !== cleanPhotos.length ||
      embeddings.some((e) => e === null)
    ) {
      return {
        ok: false,
        error: "Provide matching sets of 1-3 valid 512-dim ArcFace embeddings and JPEG photographs",
      };
    }
    const modelVersion =
      String(body.modelVersion || DEFAULT_ARCFACE_MODEL_VERSION)
        .trim()
        .slice(0, 64) || DEFAULT_ARCFACE_MODEL_VERSION;

    return {
      ok: true,
      payload: {
        name,
        model: "arcface",
        modelVersion,
        enrollmentVersion: 2,
        embeddings: embeddings as number[][],
        photo: cleanPhotos[0],
        photos: cleanPhotos,
        legacy_backup: null,
        requiresReenrollment: false,
        createdAt: nowIso,
      },
    };
  }

  // Legacy v1 path (128-dim face-api.js descriptors)
  const rawDescriptors = Array.isArray(body.descriptors) ? body.descriptors : [body.descriptor];
  const descriptors = rawDescriptors.map(validLegacyDescriptor);
  if (
    descriptors.length < 1 ||
    descriptors.length > MAX_SAMPLES_PER_PROFILE ||
    descriptors.length !== cleanPhotos.length ||
    descriptors.some((d) => d === null)
  ) {
    return {
      ok: false,
      error: "Provide matching sets of 1-3 valid face descriptors and JPEG reference photographs",
    };
  }

  return {
    ok: true,
    payload: {
      name,
      model: "face-api",
      modelVersion: "face-api-1.7.15-v1",
      enrollmentVersion: 1,
      descriptor: (descriptors as number[][])[0],
      descriptors: descriptors as number[][],
      photo: cleanPhotos[0],
      photos: cleanPhotos,
      legacy_backup: null,
      requiresReenrollment: false,
      createdAt: nowIso,
    },
  };
}

export function encryptEnrollmentPayload(
  key: string,
  enrollmentId: string,
  payload: StoredEnrollmentPayload
): string {
  const bytes = Buffer.from(JSON.stringify(payload), "utf8");
  return encryptBiometricBytes(key, bytes, faceAad(enrollmentId));
}

export function decryptAndValidateEnrollment(
  key: string,
  enrollmentId: string,
  blob: string,
  createdAt: string
): { payload: StoredEnrollmentPayload; publicRecord: PublicEnrollmentRecord } {
  const raw = decryptBiometricBytes(key, blob, faceAad(enrollmentId));
  const parsed = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
  const name = cleanPersonName(parsed.name);
  if (!name) throw new BiometricCryptoError("biometric_record_invalid");

  const rawPhotos = Array.isArray(parsed.photos) ? parsed.photos : parsed.photo ? [parsed.photo] : [];
  const photos = rawPhotos.map(validJpegB64).filter((p): p is string => p !== null);

  const sface = parsed.sface ? validSfaceBlock(parsed.sface) : null;
  const isSfaceOnly = (parsed.enrollmentVersion === 3 || parsed.model === "sface") && sface !== null;
  if (isSfaceOnly) {
    const payload: StoredEnrollmentPayload = {
      name,
      model: "sface",
      modelVersion: sface.model.version,
      enrollmentVersion: 3,
      sface,
      photo: photos[0],
      photos,
      legacy_backup: null,
      requiresReenrollment: false,
      createdAt: String(parsed.createdAt || createdAt),
    };
    return {
      payload,
      publicRecord: {
        id: enrollmentId,
        profileId: enrollmentId,
        name,
        model: "sface",
        modelVersion: sface.model.version,
        enrollmentVersion: 3,
        sface,
        photo_count: photos.length,
        hasLegacyBackup: false,
        requiresReenrollment: false,
        created_at: createdAt,
        createdAt: String(parsed.createdAt || createdAt),
      },
    };
  }

  const isV2 = parsed.enrollmentVersion === 2 || parsed.model === "arcface";
  if (isV2) {
    const rawEmb = Array.isArray(parsed.embeddings) ? parsed.embeddings : [];
    const embeddings = rawEmb.map(validArcFaceEmbedding);
    if (
      embeddings.length < 1 ||
      embeddings.length > MAX_SAMPLES_PER_PROFILE ||
      embeddings.some((e) => e === null)
    ) {
      throw new BiometricCryptoError("biometric_record_invalid");
    }
    const cleanEmbeddings = embeddings as number[][];
    const modelVersion = String(parsed.modelVersion || DEFAULT_ARCFACE_MODEL_VERSION);
    const hasLegacyBackup = Boolean(
      parsed.legacy_backup &&
        typeof parsed.legacy_backup === "object" &&
        Array.isArray((parsed.legacy_backup as Record<string, unknown>).descriptors) &&
        ((parsed.legacy_backup as Record<string, unknown>).descriptors as unknown[]).length > 0
    );
    const payload: StoredEnrollmentPayload = {
      name,
      model: "arcface",
      modelVersion,
      enrollmentVersion: 2,
      embeddings: cleanEmbeddings,
      ...(sface ? { sface } : {}),
      photo: photos[0],
      photos,
      legacy_backup: hasLegacyBackup
        ? (parsed.legacy_backup as StoredEnrollmentPayload["legacy_backup"])
        : null,
      requiresReenrollment: photos.length === 0,
      createdAt: String(parsed.createdAt || createdAt),
      migratedAt: parsed.migratedAt ? String(parsed.migratedAt) : undefined,
    };
    return {
      payload,
      publicRecord: {
        id: enrollmentId,
        profileId: enrollmentId,
        name,
        model: "arcface",
        modelVersion,
        enrollmentVersion: 2,
        embeddings: cleanEmbeddings,
        ...(sface ? { sface } : {}),
        photo_count: photos.length,
        hasLegacyBackup,
        requiresReenrollment: photos.length === 0,
        created_at: createdAt,
        createdAt: String(parsed.createdAt || createdAt),
      },
    };
  }

  // Legacy v1 record
  const rawDesc = Array.isArray(parsed.descriptors) ? parsed.descriptors : [parsed.descriptor];
  const descriptors = rawDesc.map(validLegacyDescriptor);
  if (
    descriptors.length < 1 ||
    descriptors.length > MAX_SAMPLES_PER_PROFILE ||
    descriptors.some((d) => d === null) ||
    (photos.length > 0 && descriptors.length !== photos.length)
  ) {
    throw new BiometricCryptoError("biometric_record_invalid");
  }
  const cleanDescriptors = descriptors as number[][];
  const requiresReenrollment = photos.length === 0;
  const payload: StoredEnrollmentPayload = {
    name,
    model: "face-api",
    modelVersion: String(parsed.modelVersion || "face-api-1.7.15-v1"),
    enrollmentVersion: 1,
    descriptor: cleanDescriptors[0],
    descriptors: cleanDescriptors,
    ...(sface ? { sface } : {}),
    photo: photos[0],
    photos,
    legacy_backup: null,
    requiresReenrollment,
    createdAt: String(parsed.createdAt || createdAt),
  };
  return {
    payload,
    publicRecord: {
      id: enrollmentId,
      profileId: enrollmentId,
      name,
      model: "face-api",
      modelVersion: payload.modelVersion,
      enrollmentVersion: 1,
      descriptor: cleanDescriptors[0],
      descriptors: cleanDescriptors,
      ...(sface ? { sface } : {}),
      photo_count: photos.length,
      hasLegacyBackup: false,
      requiresReenrollment,
      created_at: createdAt,
      createdAt: String(parsed.createdAt || createdAt),
    },
  };
}

export function updateEnrollmentSfacePayload(
  existing: StoredEnrollmentPayload,
  body: Record<string, unknown>,
  nowIso: string
): { ok: true; payload: StoredEnrollmentPayload } | { ok: false; error: string } {
  if (body.consent !== true) {
    return { ok: false, error: "Documented consent from the person is required" };
  }
  const sface = validSfaceBlock({
    model: body.model,
    quant: SFACE_QUANT,
    descriptors: body.descriptors,
  });
  if (!sface) {
    return { ok: false, error: "Provide 1-3 valid SFace 128-dim templates and model metadata" };
  }
  if (existing.sface && existing.sface.model.version !== sface.model.version) {
    return { ok: false, error: "SFace model version mismatch with existing profile" };
  }
  sface.createdAt = nowIso;
  return {
    ok: true,
    payload: {
      ...existing,
      sface,
    },
  };
}

/**
 * Migrate an existing v1 (face-api) profile to v2 (ArcFace 512-d) while preserving
 * the original v1 descriptors in `legacy_backup` for lossless rollback.
 */
export function migrateEnrollmentPayload(
  existing: StoredEnrollmentPayload,
  body: Record<string, unknown>,
  nowIso: string
): { ok: true; payload: StoredEnrollmentPayload } | { ok: false; error: string; requiresReenrollment?: boolean } {
  if (!existing.photos || existing.photos.length === 0) {
    return {
      ok: false,
      error: "Original reference images are unavailable; profile requires authorized re-enrollment.",
      requiresReenrollment: true,
    };
  }
  const rawEmbeddings = Array.isArray(body.embeddings) ? body.embeddings : [];
  const embeddings = rawEmbeddings.map(validArcFaceEmbedding);
  if (
    embeddings.length < 1 ||
    embeddings.length > MAX_SAMPLES_PER_PROFILE ||
    embeddings.some((e) => e === null)
  ) {
    return { ok: false, error: "Provide 1-3 valid 512-dim ArcFace embeddings for migration" };
  }
  const modelVersion =
    String(body.modelVersion || DEFAULT_ARCFACE_MODEL_VERSION)
      .trim()
      .slice(0, 64) || DEFAULT_ARCFACE_MODEL_VERSION;

  const preservedBackup =
    existing.enrollmentVersion === 1 && existing.descriptors && existing.descriptors.length > 0
      ? {
          model: "face-api" as const,
          modelVersion: existing.modelVersion || "face-api-1.7.15-v1",
          enrollmentVersion: 1 as const,
          descriptors: existing.descriptors,
          migratedAt: nowIso,
        }
      : existing.legacy_backup || null;

  return {
    ok: true,
    payload: {
      name: existing.name,
      model: "arcface",
      modelVersion,
      enrollmentVersion: 2,
      embeddings: embeddings as number[][],
      photo: existing.photos[0],
      photos: existing.photos,
      legacy_backup: preservedBackup,
      requiresReenrollment: false,
      createdAt: existing.createdAt || nowIso,
      migratedAt: nowIso,
    },
  };
}

/**
 * Roll back a v2 ArcFace profile to its preserved v1 legacy descriptors.
 */
export function rollbackEnrollmentPayload(
  existing: StoredEnrollmentPayload
): { ok: true; payload: StoredEnrollmentPayload } | { ok: false; error: string } {
  if (
    !existing.legacy_backup ||
    !Array.isArray(existing.legacy_backup.descriptors) ||
    existing.legacy_backup.descriptors.length === 0
  ) {
    return { ok: false, error: "No preserved legacy backup is available for rollback" };
  }
  const validBackup = existing.legacy_backup.descriptors.map(validLegacyDescriptor);
  if (validBackup.some((d) => d === null)) {
    return { ok: false, error: "Preserved legacy backup is invalid" };
  }
  const descriptors = validBackup as number[][];
  return {
    ok: true,
    payload: {
      name: existing.name,
      model: "face-api",
      modelVersion: existing.legacy_backup.modelVersion || "face-api-1.7.15-v1",
      enrollmentVersion: 1,
      descriptor: descriptors[0],
      descriptors,
      photo: existing.photos[0],
      photos: existing.photos,
      legacy_backup: null,
      requiresReenrollment: existing.photos.length === 0,
      createdAt: existing.createdAt,
    },
  };
}
