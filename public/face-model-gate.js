/* DEFENX free-model safety contract. Including this file performs no fetch or model load.
 * YuNet/SFace form a distinct embedding space from face-api.js and SCRFD/ArcFace.
 */
(function (root) {
  "use strict";
  const HEX = /^[a-f0-9]{64}$/i;
  const SUPPORTED = { detector: "yunet", recognizer: "sface" };
  function validateManifest(m) {
    if (!m || typeof m !== "object") return { ok: false, errors: ["manifest_object", "schema_version"] };
    const errors = [];
    if (m.schemaVersion !== 1) errors.push("schema_version");
    if (m.provider !== "opencv-zoo") errors.push("provider");
    if (!m.revision || !/^[0-9a-f]{7,40}$/i.test(m.revision)) errors.push("unpinned_revision");
    if (m.licenseAcknowledged !== true) errors.push("license_not_acknowledged");
    if (!m.rightsReview || m.rightsReview.codeLicense !== "verified" || m.rightsReview.weightsLicense !== "verified" || m.rightsReview.trainingData !== "reviewed") errors.push("rights_review_incomplete");
    for (const role of ["detector", "recognizer"]) {
      const item = m.models && m.models[role];
      if (!item || item.id !== SUPPORTED[role]) errors.push("unsupported_" + role);
      if (!item || !item.file || item.file.includes("..") || item.file.startsWith("/") || !/^https:\/\//.test(item.source || "")) errors.push("invalid_" + role + "_asset");
      if (!item || !HEX.test(item.sha256 || "")) errors.push("missing_" + role + "_sha256");
      if (!item || !item.license) errors.push("missing_" + role + "_license");
    }
    return { ok: errors.length === 0, errors };
  }
  async function sha256Hex(buffer) {
    if (!root.crypto || !root.crypto.subtle) throw new Error("secure_context_required");
    const digest = await root.crypto.subtle.digest("SHA-256", buffer);
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  }
  async function fetchVerified(url, expectedSha256, fetchImpl) {
    if (!/^https:\/\//.test(url) || !HEX.test(expectedSha256 || "")) throw new Error("invalid_asset_metadata");
    const fetcher = fetchImpl || root.fetch.bind(root);
    const response = await fetcher(url, { credentials: "omit", cache: "force-cache" });
    if (!response.ok) throw new Error("model_fetch_failed:" + response.status);
    const bytes = await response.arrayBuffer();
    if ((await sha256Hex(bytes)).toLowerCase() !== expectedSha256.toLowerCase()) throw new Error("model_integrity_failed");
    return bytes;
  }
  function cosine(a, b) {
    if (!a || !b || a.length !== b.length || !a.length) throw new Error("embedding_dimension_mismatch");
    let dot = 0, aa = 0, bb = 0;
    for (let i = 0; i < a.length; i++) {
      const x = Number(a[i]), y = Number(b[i]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("embedding_non_finite");
      dot += x * y; aa += x * x; bb += y * y;
    }
    if (aa === 0 || bb === 0) throw new Error("embedding_zero_norm");
    return dot / Math.sqrt(aa * bb);
  }
  function compare(a, b) {
    const ma = a && a.meta, mb = b && b.meta;
    if (!ma || !mb || ma.model !== mb.model || ma.revision !== mb.revision || ma.preprocessing !== mb.preprocessing || ma.dimension !== mb.dimension) throw new Error("cross_model_embedding_rejected");
    if (ma.model !== "sface") throw new Error("unsupported_embedding_model");
    if (!a.vector || a.vector.length !== ma.dimension || !b.vector || b.vector.length !== mb.dimension) throw new Error("embedding_dimension_mismatch");
    return cosine(a.vector, b.vector);
  }
  const api = Object.freeze({ validateManifest, sha256Hex, fetchVerified, cosine, compare });
  root.DEFENX_FREE_FACE_MODELS = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
