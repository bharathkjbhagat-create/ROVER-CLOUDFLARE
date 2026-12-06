/* DEFENX Face Recognition Decision Engine & AlertGate Integration.
 * Implements Section 5 Recognition Decision Rules (Cases A–E) and Section 10 Alert Integration.
 * Integrates directly with the existing DEFENX_VISION_CORE.AlertGate — never creates a second
 * independent alert system.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DEFENX_FACE_ALERT_ENGINE = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const EVENT_TYPES = Object.freeze({
    KNOWN_PERSON: "KNOWN_PERSON",
    UNKNOWN_PERSON: "UNKNOWN_PERSON",
    SPOOF_SUSPECTED: "SPOOF_SUSPECTED",
    FACE_UNCLEAR: "FACE_UNCLEAR",
    MULTIPLE_FACES: "MULTIPLE_FACES",
    RECOGNITION_UNCERTAIN: "RECOGNITION_UNCERTAIN",
    CAMERA_FAILURE: "CAMERA_FAILURE",
    MODEL_FAILURE: "MODEL_FAILURE",
  });

  const VERDICTS = Object.freeze({
    RECOGNIZED: "FACE RECOGNIZED",
    UNKNOWN: "UNKNOWN PERSON",
    NOT_CLEAR: "FACE NOT CLEAR",
    UNVERIFIED: "UNVERIFIED",
    SPOOF_SUSPECTED: "SPOOF SUSPECTED",
    AI_UNAVAILABLE: "AI UNAVAILABLE",
    CAMERA_ERROR: "CAMERA ERROR",
  });

  /**
   * Evaluate Section 5 Cases A–E for a single tracked face or system failure.
   */
  function decideFaceOutcome({
    quality,
    temporal,
    pad,
    mask,
    cameraError,
    modelError,
  }) {
    // Case E — Model or Camera Failure: NEVER classify as unknown person
    if (cameraError) {
      return {
        caseCode: "E",
        eventType: EVENT_TYPES.CAMERA_FAILURE,
        verdict: VERDICTS.CAMERA_ERROR,
        name: null,
        profileId: null,
        confidence: 0,
        alertCategories: [],
        suppressUnknownAlert: true,
        reasons: [String(cameraError)],
      };
    }
    if (modelError) {
      return {
        caseCode: "E",
        eventType: EVENT_TYPES.MODEL_FAILURE,
        verdict: VERDICTS.AI_UNAVAILABLE,
        name: null,
        profileId: null,
        confidence: 0,
        alertCategories: [],
        suppressUnknownAlert: true,
        reasons: [String(modelError)],
      };
    }

    // Case D — Suspected Spoof: never authenticate or mark as recognized
    if (pad && pad.state === "SPOOF_SUSPECTED") {
      return {
        caseCode: "D",
        eventType: EVENT_TYPES.SPOOF_SUSPECTED,
        verdict: VERDICTS.SPOOF_SUSPECTED,
        name: null,
        profileId: null,
        confidence: Number(pad.confidence) || 0.8,
        alertCategories: ["spoof_suspected"],
        suppressUnknownAlert: true,
        reasons: pad.reasons && pad.reasons.length ? pad.reasons : ["presentation attack suspected"],
      };
    }

    // Case C — Unclear Face: poor lighting, blur, small size, poor alignment, occlusion
    if (!quality || quality.acceptable !== true) {
      return {
        caseCode: "C",
        eventType: EVENT_TYPES.FACE_UNCLEAR,
        verdict: VERDICTS.NOT_CLEAR,
        name: null,
        profileId: null,
        confidence: 0,
        alertCategories: [],
        suppressUnknownAlert: true,
        reasons: (quality && quality.reasons) ? quality.reasons.slice() : ["face quality insufficient"],
      };
    }

    // Case C (subcase) — Temporal verification not yet confirmed or liveness unverified
    const isLive = Boolean(pad && pad.state === "LIVE_CANDIDATE");
    if (!temporal || !temporal.confirmed || !isLive) {
      return {
        caseCode: "C",
        eventType: EVENT_TYPES.RECOGNITION_UNCERTAIN,
        verdict: VERDICTS.UNVERIFIED,
        name: null,
        profileId: null,
        confidence: Number(temporal && temporal.confidence) || 0,
        possible: temporal && temporal.possible ? temporal.possible : null,
        alertCategories: [],
        suppressUnknownAlert: true,
        reasons: !isLive
          ? ((pad && pad.reasons && pad.reasons.length) ? pad.reasons : ["liveness unverified"])
          : [temporal && temporal.reason ? temporal.reason : "temporal confirmation pending"],
      };
    }

    // Case A — Known Person: suppress unknown-person alerts completely
    if (temporal.state === "RECOGNIZED" && temporal.name) {
      return {
        caseCode: "A",
        eventType: EVENT_TYPES.KNOWN_PERSON,
        verdict: VERDICTS.RECOGNIZED,
        name: temporal.name,
        profileId: temporal.profileId || null,
        confidence: Number(temporal.confidence) || 0.85,
        alertCategories: [],
        suppressUnknownAlert: true,
        reasons: [],
      };
    }

    // Case B — Unknown Person: clear, temporally confirmed, live verified
    if (temporal.state === "UNKNOWN") {
      const noMask = mask && (mask.state === "NO_MASK" || mask === "NO MASK");
      return {
        caseCode: "B",
        eventType: EVENT_TYPES.UNKNOWN_PERSON,
        verdict: VERDICTS.UNKNOWN,
        name: null,
        profileId: null,
        confidence: Number(temporal.confidence) || 0.75,
        alertCategories: [noMask ? "unknown_no_mask" : "unknown_person"],
        suppressUnknownAlert: false,
        reasons: [],
      };
    }

    // Fallback conservative Case C
    return {
      caseCode: "C",
      eventType: EVENT_TYPES.RECOGNITION_UNCERTAIN,
      verdict: VERDICTS.UNVERIFIED,
      name: null,
      profileId: null,
      confidence: 0,
      alertCategories: [],
      suppressUnknownAlert: true,
      reasons: ["recognition uncertain"],
    };
  }

  /**
   * Dispatch outcomes through the EXISTING AlertGate (no duplicate alert system).
   */
  class FaceAlertBridge {
    constructor(alertGate, offerFn) {
      this.gate = alertGate || null;
      this.offerFn = typeof offerFn === "function" ? offerFn : null;
    }

    processFrameOutcomes(outcomes, now) {
      const tNow = Number.isFinite(now) ? now : Date.now();
      const dispatched = [];
      const events = [];

      if (this.gate && typeof this.gate.sweep === "function") {
        this.gate.sweep(tNow);
      }

      if (Array.isArray(outcomes) && outcomes.length > 1) {
        events.push({
          eventType: EVENT_TYPES.MULTIPLE_FACES,
          count: outcomes.length,
          at: tNow,
        });
      }

      for (const item of outcomes || []) {
        const decision = item.decision;
        if (!decision) continue;
        events.push({
          eventType: decision.eventType,
          trackId: item.trackId,
          verdict: decision.verdict,
          name: decision.name,
          at: tNow,
        });

        // Known people, unclear faces, and model/camera failures NEVER trigger unknown alerts
        if (!decision.alertCategories || decision.alertCategories.length === 0) continue;

        for (const category of decision.alertCategories) {
          if (decision.eventType === EVENT_TYPES.KNOWN_PERSON) continue;
          const gateKeyTrack = "f" + String(item.trackId);
          const allowed = this.gate ? this.gate.offer(category, gateKeyTrack, tNow) : true;
          if (!allowed) continue;

          const payload = {
            category,
            trackId: gateKeyTrack,
            live: decision.eventType === EVENT_TYPES.UNKNOWN_PERSON,
            confidence: decision.confidence,
            status: decision.verdict,
            subject: decision.eventType === EVENT_TYPES.SPOOF_SUSPECTED ? "SPOOF" : "UNKNOWN",
            mask: item.maskStatus || null,
          };
          if (this.offerFn) this.offerFn(payload);
          dispatched.push(payload);
        }
      }

      return { events, dispatched };
    }
  }

  return {
    EVENT_TYPES,
    VERDICTS,
    decideFaceOutcome,
    FaceAlertBridge,
  };
});
