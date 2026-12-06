"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.DEFAULT_ARCFACE_MODEL_VERSION = exports.MAX_FACE_PHOTO_B64 = exports.MAX_SAMPLES_PER_PROFILE = exports.SFACE_QUANT = exports.SFACE_EMBEDDING_DIM = exports.ARCFACE_EMBEDDING_DIM = exports.LEGACY_DESCRIPTOR_DIM = void 0;
exports.faceAad = faceAad;
exports.cleanPersonName = cleanPersonName;
exports.validLegacyDescriptor = validLegacyDescriptor;
exports.validArcFaceEmbedding = validArcFaceEmbedding;
exports.validJpegB64 = validJpegB64;
exports.validSfaceDescriptor = validSfaceDescriptor;
exports.validSfaceBlock = validSfaceBlock;
exports.parseEnrollmentInput = parseEnrollmentInput;
exports.encryptEnrollmentPayload = encryptEnrollmentPayload;
exports.decryptAndValidateEnrollment = decryptAndValidateEnrollment;
exports.updateEnrollmentSfacePayload = updateEnrollmentSfacePayload;
exports.migrateEnrollmentPayload = migrateEnrollmentPayload;
exports.rollbackEnrollmentPayload = rollbackEnrollmentPayload;
const crypto_js_1 = require("./crypto.js");
exports.LEGACY_DESCRIPTOR_DIM = 128;
exports.ARCFACE_EMBEDDING_DIM = 512;
exports.SFACE_EMBEDDING_DIM = 128;
exports.SFACE_QUANT = 127;
exports.MAX_SAMPLES_PER_PROFILE = 3;
exports.MAX_FACE_PHOTO_B64 = 24 * 1024;
exports.DEFAULT_ARCFACE_MODEL_VERSION = "arcface-w600k-mbf-v2";
function faceAad(enrollmentId, field = "record") {
    return `defenx-face-enrollment:${enrollmentId}:${field}:v1`;
}
function cleanPersonName(value) {
    return String(value || "")
        .split(/\s+/)
        .filter(Boolean)
        .join(" ")
        .slice(0, 80);
}
function validLegacyDescriptor(value) {
    if (!Array.isArray(value) || value.length !== exports.LEGACY_DESCRIPTOR_DIM)
        return null;
    const out = [];
    for (const item of value) {
        if (typeof item !== "number" || !Number.isFinite(item) || Math.abs(item) > 5)
            return null;
        out.push(Math.round(item * 1_000_000) / 1_000_000);
    }
    return out;
}
function validArcFaceEmbedding(value) {
    if (!Array.isArray(value) || value.length !== exports.ARCFACE_EMBEDDING_DIM)
        return null;
    let normSq = 0;
    const raw = new Array(exports.ARCFACE_EMBEDDING_DIM);
    for (let i = 0; i < exports.ARCFACE_EMBEDDING_DIM; i++) {
        const item = value[i];
        if (typeof item !== "number" || !Number.isFinite(item) || Math.abs(item) > 5)
            return null;
        raw[i] = item;
        normSq += item * item;
    }
    const norm = Math.sqrt(normSq);
    if (!Number.isFinite(norm) || norm < 1e-6)
        return null;
    // Store strictly L2-normalized unit vectors for cosine similarity matching
    const out = new Array(exports.ARCFACE_EMBEDDING_DIM);
    for (let i = 0; i < exports.ARCFACE_EMBEDDING_DIM; i++) {
        out[i] = Math.round((raw[i] / norm) * 1_000_000) / 1_000_000;
    }
    return out;
}
function validJpegB64(value) {
    if (typeof value !== "string")
        return null;
    let b64 = value;
    if (b64.startsWith("data:image/jpeg;base64,")) {
        b64 = b64.slice("data:image/jpeg;base64,".length);
    }
    if (!b64 || b64.length > exports.MAX_FACE_PHOTO_B64)
        return null;
    const raw = Buffer.from(b64, "base64");
    if (raw.length < 100 || raw[0] !== 0xff || raw[1] !== 0xd8 || raw[2] !== 0xff)
        return null;
    return b64;
}
function validSfaceDescriptor(value) {
    if (!Array.isArray(value) || value.length !== exports.SFACE_EMBEDDING_DIM)
        return null;
    const out = new Array(exports.SFACE_EMBEDDING_DIM);
    let nonZero = 0;
    for (let i = 0; i < exports.SFACE_EMBEDDING_DIM; i++) {
        const item = value[i];
        if (typeof item !== "number" || !Number.isFinite(item) || !Number.isInteger(item))
            return null;
        if (item < -exports.SFACE_QUANT || item > exports.SFACE_QUANT)
            return null;
        if (item !== 0)
            nonZero++;
        out[i] = item;
    }
    return nonZero > 0 ? out : null;
}
function validSfaceBlock(value) {
    if (!value || typeof value !== "object")
        return null;
    const block = value;
    const modelRaw = block.model;
    if (!modelRaw || typeof modelRaw !== "object")
        return null;
    const name = String(modelRaw.name || "").trim().toLowerCase();
    const version = String(modelRaw.version || "").trim().slice(0, 64);
    const dim = Number(modelRaw.dim);
    const quant = Number(block.quant ?? exports.SFACE_QUANT);
    if (name !== "sface" || !version || dim !== exports.SFACE_EMBEDDING_DIM || quant !== exports.SFACE_QUANT) {
        return null;
    }
    const rawDescs = Array.isArray(block.descriptors) ? block.descriptors : [];
    if (rawDescs.length < 1 || rawDescs.length > exports.MAX_SAMPLES_PER_PROFILE)
        return null;
    const descriptors = [];
    for (const d of rawDescs) {
        const valid = validSfaceDescriptor(d);
        if (!valid)
            return null;
        descriptors.push(valid);
    }
    const createdAt = typeof block.createdAt === "string" ? block.createdAt : undefined;
    return {
        model: { name: "sface", version, dim: exports.SFACE_EMBEDDING_DIM },
        quant: exports.SFACE_QUANT,
        descriptors,
        ...(createdAt ? { createdAt } : {}),
    };
}
function parseEnrollmentInput(body, nowIso) {
    const name = cleanPersonName(body.name);
    if (!name)
        return { ok: false, error: "A name is required" };
    if (body.consent !== true) {
        return { ok: false, error: "Documented consent from the person is required" };
    }
    const rawPhotos = Array.isArray(body.photos) ? body.photos : [body.photo];
    const photos = rawPhotos.map(validJpegB64);
    if (photos.length < 1 || photos.length > exports.MAX_SAMPLES_PER_PROFILE || photos.some((p) => p === null)) {
        return { ok: false, error: "Provide 1-3 valid JPEG reference photographs" };
    }
    const cleanPhotos = photos;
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
    const isV2 = requestedModel === "arcface" ||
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
        if (embeddings.length < 1 ||
            embeddings.length > exports.MAX_SAMPLES_PER_PROFILE ||
            embeddings.length !== cleanPhotos.length ||
            embeddings.some((e) => e === null)) {
            return {
                ok: false,
                error: "Provide matching sets of 1-3 valid 512-dim ArcFace embeddings and JPEG photographs",
            };
        }
        const modelVersion = String(body.modelVersion || exports.DEFAULT_ARCFACE_MODEL_VERSION)
            .trim()
            .slice(0, 64) || exports.DEFAULT_ARCFACE_MODEL_VERSION;
        return {
            ok: true,
            payload: {
                name,
                model: "arcface",
                modelVersion,
                enrollmentVersion: 2,
                embeddings: embeddings,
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
    if (descriptors.length < 1 ||
        descriptors.length > exports.MAX_SAMPLES_PER_PROFILE ||
        descriptors.length !== cleanPhotos.length ||
        descriptors.some((d) => d === null)) {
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
            descriptor: descriptors[0],
            descriptors: descriptors,
            photo: cleanPhotos[0],
            photos: cleanPhotos,
            legacy_backup: null,
            requiresReenrollment: false,
            createdAt: nowIso,
        },
    };
}
function encryptEnrollmentPayload(key, enrollmentId, payload) {
    const bytes = Buffer.from(JSON.stringify(payload), "utf8");
    return (0, crypto_js_1.encryptBiometricBytes)(key, bytes, faceAad(enrollmentId));
}
function decryptAndValidateEnrollment(key, enrollmentId, blob, createdAt) {
    const raw = (0, crypto_js_1.decryptBiometricBytes)(key, blob, faceAad(enrollmentId));
    const parsed = JSON.parse(raw.toString("utf8"));
    const name = cleanPersonName(parsed.name);
    if (!name)
        throw new crypto_js_1.BiometricCryptoError("biometric_record_invalid");
    const rawPhotos = Array.isArray(parsed.photos) ? parsed.photos : parsed.photo ? [parsed.photo] : [];
    const photos = rawPhotos.map(validJpegB64).filter((p) => p !== null);
    const sface = parsed.sface ? validSfaceBlock(parsed.sface) : null;
    const isSfaceOnly = (parsed.enrollmentVersion === 3 || parsed.model === "sface") && sface !== null;
    if (isSfaceOnly) {
        const payload = {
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
        if (embeddings.length < 1 ||
            embeddings.length > exports.MAX_SAMPLES_PER_PROFILE ||
            embeddings.some((e) => e === null)) {
            throw new crypto_js_1.BiometricCryptoError("biometric_record_invalid");
        }
        const cleanEmbeddings = embeddings;
        const modelVersion = String(parsed.modelVersion || exports.DEFAULT_ARCFACE_MODEL_VERSION);
        const hasLegacyBackup = Boolean(parsed.legacy_backup &&
            typeof parsed.legacy_backup === "object" &&
            Array.isArray(parsed.legacy_backup.descriptors) &&
            parsed.legacy_backup.descriptors.length > 0);
        const payload = {
            name,
            model: "arcface",
            modelVersion,
            enrollmentVersion: 2,
            embeddings: cleanEmbeddings,
            ...(sface ? { sface } : {}),
            photo: photos[0],
            photos,
            legacy_backup: hasLegacyBackup
                ? parsed.legacy_backup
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
    if (descriptors.length < 1 ||
        descriptors.length > exports.MAX_SAMPLES_PER_PROFILE ||
        descriptors.some((d) => d === null) ||
        (photos.length > 0 && descriptors.length !== photos.length)) {
        throw new crypto_js_1.BiometricCryptoError("biometric_record_invalid");
    }
    const cleanDescriptors = descriptors;
    const requiresReenrollment = photos.length === 0;
    const payload = {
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
function updateEnrollmentSfacePayload(existing, body, nowIso) {
    if (body.consent !== true) {
        return { ok: false, error: "Documented consent from the person is required" };
    }
    const sface = validSfaceBlock({
        model: body.model,
        quant: exports.SFACE_QUANT,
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
function migrateEnrollmentPayload(existing, body, nowIso) {
    if (!existing.photos || existing.photos.length === 0) {
        return {
            ok: false,
            error: "Original reference images are unavailable; profile requires authorized re-enrollment.",
            requiresReenrollment: true,
        };
    }
    const rawEmbeddings = Array.isArray(body.embeddings) ? body.embeddings : [];
    const embeddings = rawEmbeddings.map(validArcFaceEmbedding);
    if (embeddings.length < 1 ||
        embeddings.length > exports.MAX_SAMPLES_PER_PROFILE ||
        embeddings.some((e) => e === null)) {
        return { ok: false, error: "Provide 1-3 valid 512-dim ArcFace embeddings for migration" };
    }
    const modelVersion = String(body.modelVersion || exports.DEFAULT_ARCFACE_MODEL_VERSION)
        .trim()
        .slice(0, 64) || exports.DEFAULT_ARCFACE_MODEL_VERSION;
    const preservedBackup = existing.enrollmentVersion === 1 && existing.descriptors && existing.descriptors.length > 0
        ? {
            model: "face-api",
            modelVersion: existing.modelVersion || "face-api-1.7.15-v1",
            enrollmentVersion: 1,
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
            embeddings: embeddings,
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
function rollbackEnrollmentPayload(existing) {
    if (!existing.legacy_backup ||
        !Array.isArray(existing.legacy_backup.descriptors) ||
        existing.legacy_backup.descriptors.length === 0) {
        return { ok: false, error: "No preserved legacy backup is available for rollback" };
    }
    const validBackup = existing.legacy_backup.descriptors.map(validLegacyDescriptor);
    if (validBackup.some((d) => d === null)) {
        return { ok: false, error: "Preserved legacy backup is invalid" };
    }
    const descriptors = validBackup;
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
