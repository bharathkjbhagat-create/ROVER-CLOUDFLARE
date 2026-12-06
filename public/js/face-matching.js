/* DEFENX Cosine Similarity Identity Matching & Biometric Accuracy Metrics.
 * Computes similarity(A, B) = (A · B) / (||A|| * ||B||), best vs second-best distinct-person
 * margin, calibrated threshold classification, and Section 14 validation metrics (FAR, FRR, TPR,
 * Detection Recall, Spoof Detection Rate).
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DEFENX_FACE_MATCHING = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

  function cosineSimilarity(a, b) {
    if (!a || !b || a.length !== b.length || a.length === 0) {
      throw new Error("Cosine similarity requires equal-length non-empty vectors");
    }
    let dot = 0, normA = 0, normB = 0;
    for (let i = 0; i < a.length; i++) {
      const av = Number(a[i]), bv = Number(b[i]);
      if (!Number.isFinite(av) || !Number.isFinite(bv)) return NaN;
      dot += av * bv;
      normA += av * av;
      normB += bv * bv;
    }
    const denom = Math.sqrt(normA) * Math.sqrt(normB);
    if (!(denom > 1e-12)) return 0;
    return clamp(dot / denom, -1, 1);
  }

  /**
   * Match a 512-dim ArcFace live embedding against enrolled v2 profiles.
   * Strictly ignores incompatible legacy (128-dim face-api.js) profiles to avoid
   * cross-feature-space comparison bugs, and reports skippedLegacyCount.
   */
  function matchArcFaceEmbedding(liveEmbedding, enrolledProfiles, options) {
    const opts = options || {};
    const matchThreshold = opts.matchThreshold !== undefined ? opts.matchThreshold : 0.42;
    const unknownThreshold = opts.unknownThreshold !== undefined ? opts.unknownThreshold : 0.28;
    const marginThreshold = opts.marginThreshold !== undefined ? opts.marginThreshold : 0.06;
    const expectedDim = opts.embeddingDim || 512;

    if (!liveEmbedding || liveEmbedding.length !== expectedDim) {
      return {
        state: "UNCERTAIN",
        name: null,
        profileId: null,
        similarity: 0,
        secondBestSimilarity: 0,
        margin: 0,
        confidence: 0,
        reason: "invalid live embedding dimension",
        skippedLegacyCount: 0,
      };
    }

    const profiles = Array.isArray(enrolledProfiles) ? enrolledProfiles : [];
    const compatible = [];
    let skippedLegacyCount = 0;

    for (const profile of profiles) {
      if (!profile) continue;
      const model = String(profile.model || (profile.enrollmentVersion === 2 ? "arcface" : "face-api")).toLowerCase();
      const vectors = Array.isArray(profile.embeddings) && profile.embeddings.length
        ? profile.embeddings
        : (model === "arcface" && Array.isArray(profile.descriptors) ? profile.descriptors : []);
      const validVectors = vectors.filter(v => v && v.length === expectedDim);
      if (model !== "arcface" || validVectors.length === 0) {
        skippedLegacyCount++;
        continue;
      }
      let bestSim = -1;
      for (const refVec of validVectors) {
        const sim = cosineSimilarity(liveEmbedding, refVec);
        if (Number.isFinite(sim) && sim > bestSim) bestSim = sim;
      }
      if (bestSim > -1) {
        compatible.push({
          profileId: profile.profileId || profile.id,
          name: profile.name,
          similarity: bestSim,
        });
      }
    }

    if (compatible.length === 0) {
      if (skippedLegacyCount > 0) {
        // Legacy profiles exist but are not migrated to ArcFace yet — never misclassify them as unknown!
        return {
          state: "UNCERTAIN",
          name: null,
          profileId: null,
          similarity: 0,
          secondBestSimilarity: 0,
          margin: 0,
          confidence: 0,
          reason: "enrolled profiles require ArcFace migration",
          skippedLegacyCount,
        };
      }
      return {
        state: "UNKNOWN",
        name: null,
        profileId: null,
        similarity: 0,
        secondBestSimilarity: 0,
        margin: 1,
        confidence: 0.75,
        reason: "no enrolled ArcFace profiles",
        skippedLegacyCount: 0,
      };
    }

    compatible.sort((a, b) => b.similarity - a.similarity);
    const best = compatible[0];
    // Runner-up must be a DIFFERENT enrolled identity
    const runnerUp = compatible.find(c => c.name !== best.name && c.profileId !== best.profileId) || null;
    const secondBestSim = runnerUp ? runnerUp.similarity : 0;
    const margin = runnerUp ? best.similarity - runnerUp.similarity : best.similarity;

    if (best.similarity >= matchThreshold && (!runnerUp || margin >= marginThreshold)) {
      const confidence = clamp(
        0.55 + ((best.similarity - matchThreshold) / Math.max(0.1, 1 - matchThreshold)) * 0.44,
        0.55,
        0.99
      );
      return {
        state: "RECOGNIZED",
        name: best.name,
        profileId: best.profileId,
        similarity: best.similarity,
        secondBestSimilarity: secondBestSim,
        margin,
        confidence,
        reason: null,
        skippedLegacyCount,
      };
    }

    if (best.similarity <= unknownThreshold) {
      const confidence = clamp(
        0.55 + ((unknownThreshold - best.similarity) / Math.max(0.1, unknownThreshold + 0.3)) * 0.42,
        0.55,
        0.98
      );
      return {
        state: "UNKNOWN",
        name: null,
        profileId: null,
        similarity: best.similarity,
        secondBestSimilarity: secondBestSim,
        margin,
        confidence,
        reason: "below calibrated threshold",
        skippedLegacyCount,
      };
    }

    // Ambiguous band or insufficient margin between top-2 identities -> UNCERTAIN (Case C)
    return {
      state: "UNCERTAIN",
      name: null,
      profileId: null,
      possible: best.name,
      similarity: best.similarity,
      secondBestSimilarity: secondBestSim,
      margin,
      confidence: clamp(best.similarity, 0, 0.54),
      reason: runnerUp && margin < marginThreshold ? "insufficient top-2 margin" : "borderline similarity",
      skippedLegacyCount,
    };
  }

  /**
   * Section 14 Accuracy Measurement Helpers:
   * Computes FAR, FRR, TPR, Detection Recall, and Spoof Detection Rate on validation data.
   */
  function computeBiometricMetrics({ genuineMatches, impostorMatches, detections, spoofTests }) {
    const genuine = Array.isArray(genuineMatches) ? genuineMatches : [];
    const impostors = Array.isArray(impostorMatches) ? impostorMatches : [];
    const dets = Array.isArray(detections) ? detections : [];
    const spoofs = Array.isArray(spoofTests) ? spoofTests : [];

    const truePositives = genuine.filter(r => r.accepted && r.matchedId === r.expectedId).length;
    const falseRejects = genuine.length - truePositives;
    const falseAccepts = impostors.filter(r => r.accepted).length;
    const detectedFaces = dets.filter(d => d.detected).length;
    const spoofsDetected = spoofs.filter(s => s.blockedOrFlagged).length;

    return {
      FAR: impostors.length ? falseAccepts / impostors.length : 0,
      FRR: genuine.length ? falseRejects / genuine.length : 0,
      TPR: genuine.length ? truePositives / genuine.length : 0,
      detectionRecall: dets.length ? detectedFaces / dets.length : 0,
      spoofDetectionRate: spoofs.length ? spoofsDetected / spoofs.length : 0,
      counts: {
        genuineTotal: genuine.length,
        truePositives,
        falseRejects,
        impostorTotal: impostors.length,
        falseAccepts,
        detectionTotal: dets.length,
        detectedFaces,
        spoofTotal: spoofs.length,
        spoofsDetected,
      },
    };
  }

  return {
    cosineSimilarity,
    matchArcFaceEmbedding,
    computeBiometricMetrics,
  };
});
