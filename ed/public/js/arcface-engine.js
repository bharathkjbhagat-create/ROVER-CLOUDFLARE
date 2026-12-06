/* DEFENX ArcFace Embedding Engine & Enrollment Migration Manager.
 * Handles L2-normalized 512-dim ArcFace embeddings, strict model-space isolation
 * (never mixes 128-dim face-api.js descriptors with 512-dim ArcFace embeddings),
 * and safe v1 -> v2 enrollment migration with rollback and missing-reference reporting.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DEFENX_ARCFACE_ENGINE = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const ARCFACE_MODEL = "arcface";
  const DEFAULT_MODEL_VERSION = "arcface-w600k-mbf-v2";
  const ARCFACE_DIM = 512;

  function l2Normalize(rawVector) {
    if (!rawVector || typeof rawVector.length !== "number" || rawVector.length === 0) {
      throw new Error("Empty embedding vector");
    }
    let normSq = 0;
    for (let i = 0; i < rawVector.length; i++) {
      const v = Number(rawVector[i]);
      if (!Number.isFinite(v)) throw new Error("Embedding contains non-finite value");
      normSq += v * v;
    }
    const norm = Math.sqrt(normSq);
    if (!(norm > 1e-8)) throw new Error("Zero-norm embedding vector");
    const out = new Array(rawVector.length);
    for (let i = 0; i < rawVector.length; i++) {
      out[i] = Math.round((Number(rawVector[i]) / norm) * 1e6) / 1e6;
    }
    return out;
  }

  function validateEmbedding(vector, expectedDim) {
    const dim = expectedDim || ARCFACE_DIM;
    if (!Array.isArray(vector) && !(vector instanceof Float32Array)) return false;
    if (vector.length !== dim) return false;
    let normSq = 0;
    for (let i = 0; i < dim; i++) {
      const v = Number(vector[i]);
      if (!Number.isFinite(v) || Math.abs(v) > 10) return false;
      normSq += v * v;
    }
    return Math.sqrt(normSq) > 1e-4;
  }

  /**
   * Extract and L2-normalize an ArcFace embedding from raw ONNX output tensor.
   */
  function extractEmbeddingFromOutput(outputTensor, modelVersion) {
    const data = outputTensor && outputTensor.data ? outputTensor.data : outputTensor;
    if (!data || data.length !== ARCFACE_DIM) {
      throw new Error("Unexpected ArcFace output dimension: " + (data ? data.length : 0) + " (expected " + ARCFACE_DIM + ")");
    }
    const embedding = l2Normalize(data);
    return {
      model: ARCFACE_MODEL,
      modelVersion: modelVersion || DEFAULT_MODEL_VERSION,
      dimension: ARCFACE_DIM,
      embedding,
    };
  }

  /**
   * Enforce strict feature-space isolation: never compare ArcFace (512-d)
   * embeddings with legacy face-api.js (128-d) descriptors.
   */
  function assertCompatibleFeatureSpace(liveMeta, enrolledProfile) {
    const liveModel = String((liveMeta && liveMeta.model) || ARCFACE_MODEL).toLowerCase();
    const liveDim = Number((liveMeta && liveMeta.dimension) || (liveMeta && liveMeta.embedding && liveMeta.embedding.length) || 0);
    const profModel = String((enrolledProfile && enrolledProfile.model) || (enrolledProfile && enrolledProfile.enrollmentVersion === 2 ? ARCFACE_MODEL : "face-api")).toLowerCase();
    const sample = enrolledProfile && Array.isArray(enrolledProfile.embeddings) && enrolledProfile.embeddings.length
      ? enrolledProfile.embeddings[0]
      : enrolledProfile && Array.isArray(enrolledProfile.descriptors) && enrolledProfile.descriptors.length
        ? enrolledProfile.descriptors[0]
        : enrolledProfile && enrolledProfile.descriptor;
    const profDim = sample ? sample.length : 0;

    if (liveModel !== profModel || liveDim !== profDim) {
      return {
        compatible: false,
        code: "INCOMPATIBLE_MODEL_SPACE",
        reason: "Cannot compare " + liveModel + "(" + liveDim + "d) with " + profModel + "(" + profDim + "d)",
      };
    }
    return { compatible: true, code: "OK", reason: null };
  }

  /**
   * Build conceptual v2 enrolled profile record preserving legacy data during migration.
   */
  function buildProfileV2({ profileId, name, embeddings, modelVersion, legacyDescriptors, createdAt }) {
    if (!profileId || !name) throw new Error("profileId and name are required");
    if (!Array.isArray(embeddings) || embeddings.length < 1 || embeddings.length > 3) {
      throw new Error("Provide 1 to 3 ArcFace embeddings");
    }
    const normalized = embeddings.map(vec => {
      if (!validateEmbedding(vec, ARCFACE_DIM)) {
        throw new Error("Invalid 512-dim ArcFace embedding");
      }
      return l2Normalize(vec);
    });
    return {
      profileId: String(profileId),
      id: String(profileId),
      name: String(name),
      model: ARCFACE_MODEL,
      modelVersion: modelVersion || DEFAULT_MODEL_VERSION,
      embeddings: normalized,
      enrollmentVersion: 2,
      requiresReenrollment: false,
      legacyBackup: Array.isArray(legacyDescriptors) && legacyDescriptors.length
        ? { model: "face-api", enrollmentVersion: 1, descriptors: legacyDescriptors }
        : null,
      createdAt: createdAt || new Date().toISOString(),
    };
  }

  /**
   * Migrate an existing v1 profile to v2 using an authorized embeddingGenerator(photo) callback.
   * - Never deletes a profile when original reference photos are missing; marks requiresReenrollment.
   * - Preserves legacy descriptors in legacyBackup so rollbackProfile() can restore them if needed.
   */
  async function migrateLegacyProfile(legacyProfile, referencePhotos, generateEmbeddingFn, modelVersion) {
    if (!legacyProfile || !legacyProfile.id) {
      return { status: "failed", profile: legacyProfile, reason: "Invalid legacy profile" };
    }
    const photos = Array.isArray(referencePhotos) ? referencePhotos.filter(Boolean) : [];
    const legacyDescriptors = Array.isArray(legacyProfile.descriptors) && legacyProfile.descriptors.length
      ? legacyProfile.descriptors
      : (legacyProfile.descriptor ? [legacyProfile.descriptor] : []);

    if (photos.length === 0) {
      return {
        status: "requires_reenrollment",
        profile: Object.assign({}, legacyProfile, {
          profileId: legacyProfile.id,
          model: legacyProfile.model || "face-api",
          enrollmentVersion: legacyProfile.enrollmentVersion || 1,
          requiresReenrollment: true,
        }),
        reason: "Authorized original reference images unavailable; profile preserved and flagged for authorized re-enrollment.",
      };
    }

    try {
      const regenerated = [];
      for (const photo of photos.slice(0, 3)) {
        const res = await generateEmbeddingFn(photo);
        const vec = res && res.embedding ? res.embedding : res;
        if (!validateEmbedding(vec, ARCFACE_DIM)) {
          throw new Error("Regenerated embedding failed validation");
        }
        regenerated.push(l2Normalize(vec));
      }
      const migrated = buildProfileV2({
        profileId: legacyProfile.id,
        name: legacyProfile.name,
        embeddings: regenerated,
        modelVersion: modelVersion || DEFAULT_MODEL_VERSION,
        legacyDescriptors,
        createdAt: legacyProfile.created_at || legacyProfile.createdAt || new Date().toISOString(),
      });
      return { status: "migrated", profile: migrated, reason: null };
    } catch (error) {
      // Fail safe: preserve original profile untouched on migration error
      return {
        status: "failed",
        profile: Object.assign({}, legacyProfile, { requiresReenrollment: false }),
        reason: String(error && error.message || error),
      };
    }
  }

  function rollbackProfile(profile) {
    if (!profile || !profile.legacyBackup || !Array.isArray(profile.legacyBackup.descriptors) || !profile.legacyBackup.descriptors.length) {
      return { ok: false, profile, reason: "No preserved legacy backup available for rollback" };
    }
    const restored = {
      id: profile.id || profile.profileId,
      profileId: profile.id || profile.profileId,
      name: profile.name,
      model: "face-api",
      modelVersion: "face-api-1.7.15",
      descriptor: profile.legacyBackup.descriptors[0],
      descriptors: profile.legacyBackup.descriptors,
      enrollmentVersion: 1,
      requiresReenrollment: false,
      createdAt: profile.createdAt || profile.created_at,
    };
    return { ok: true, profile: restored, reason: null };
  }

  return {
    ARCFACE_MODEL,
    DEFAULT_MODEL_VERSION,
    ARCFACE_DIM,
    l2Normalize,
    validateEmbedding,
    extractEmbeddingFromOutput,
    assertCompatibleFeatureSpace,
    buildProfileV2,
    migrateLegacyProfile,
    rollbackProfile,
  };
});
