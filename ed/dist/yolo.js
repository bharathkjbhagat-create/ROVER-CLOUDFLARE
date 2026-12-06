"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.YoloError = exports.UPSTREAM_TIMEOUT_MS = exports.DEFAULT_MIN_CONFIDENCE = exports.MAX_DETECTIONS = exports.MAX_IMAGE_BYTES = void 0;
exports.validateUpstreamUrl = validateUpstreamUrl;
exports.decodeImage = decodeImage;
exports.buildUpstream = buildUpstream;
exports.normalizeResponse = normalizeResponse;
exports.mapUpstreamStatus = mapUpstreamStatus;
const node_net_1 = __importDefault(require("node:net"));
exports.MAX_IMAGE_BYTES = 1_500_000;
exports.MAX_DETECTIONS = 50;
exports.DEFAULT_MIN_CONFIDENCE = 0.35;
exports.UPSTREAM_TIMEOUT_MS = 12_000;
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
class YoloError extends Error {
    status;
    code;
    constructor(message, status = 502, code = "upstream_error") {
        super(message);
        this.name = "YoloError";
        this.status = status;
        this.code = code;
    }
}
exports.YoloError = YoloError;
function isDisallowedIp(host) {
    const version = node_net_1.default.isIP(host);
    if (!version)
        return false;
    if (version === 4) {
        const parts = host.split(".").map((x) => Number.parseInt(x, 10));
        if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n)))
            return true;
        const [a, b] = parts;
        if (a === 0 || a === 10 || a === 127)
            return true;
        if (a === 169 && b === 254)
            return true;
        if (a === 172 && b >= 16 && b <= 31)
            return true;
        if (a === 192 && b === 168)
            return true;
        if (a >= 224)
            return true;
        return false;
    }
    const lower = host.toLowerCase();
    if (lower === "::" ||
        lower === "::1" ||
        lower.startsWith("fe80:") ||
        lower.startsWith("fc") ||
        lower.startsWith("fd") ||
        lower.startsWith("ff")) {
        return true;
    }
    return false;
}
function validateUpstreamUrl(rawUrl) {
    const trimmed = String(rawUrl || "").trim();
    if (!trimmed) {
        throw new YoloError("Hosted YOLO is not configured.", 503, "not_configured");
    }
    let parsed;
    try {
        parsed = new URL(trimmed);
    }
    catch {
        throw new YoloError("Hosted YOLO endpoint must be an https URL.", 503, "bad_config");
    }
    const host = (parsed.hostname || "").replace(/^\[|\]$/g, "").toLowerCase();
    if (parsed.protocol !== "https:" || !host) {
        throw new YoloError("Hosted YOLO endpoint must be an https URL.", 503, "bad_config");
    }
    if (parsed.username || parsed.password) {
        throw new YoloError("Hosted YOLO endpoint must not embed credentials.", 503, "bad_config");
    }
    if (host === "localhost" ||
        host.endsWith(".local") ||
        host.endsWith(".internal") ||
        host.endsWith(".localhost") ||
        isDisallowedIp(host)) {
        throw new YoloError("Hosted YOLO endpoint host is not allowed.", 503, "bad_config");
    }
    return trimmed;
}
function decodeImage(body, contentType) {
    if (!Buffer.isBuffer(body) || body.length === 0) {
        throw new YoloError("No image received.", 400, "empty_image");
    }
    if (body.length > exports.MAX_IMAGE_BYTES) {
        throw new YoloError("Image is too large (limit 1.5 MB).", 413, "image_too_large");
    }
    const ctype = String(contentType || "").split(";")[0].trim().toLowerCase();
    if (!["image/jpeg", "image/jpg", "image/png"].includes(ctype)) {
        throw new YoloError("Send the frame as image/jpeg or image/png.", 415, "bad_content_type");
    }
    const isJpeg = body.subarray(0, 3).equals(JPEG_MAGIC);
    const isPng = body.subarray(0, 8).equals(PNG_MAGIC);
    if (!isJpeg && !isPng) {
        throw new YoloError("Body is not a valid JPEG/PNG image.", 400, "bad_image");
    }
    return body;
}
function buildUpstream(apiUrl, apiKey, image) {
    const url = validateUpstreamUrl(apiUrl);
    const key = String(apiKey || "").trim();
    if (!key) {
        throw new YoloError("Hosted YOLO is not configured.", 503, "not_configured");
    }
    const parsed = new URL(url);
    parsed.searchParams.delete("api_key");
    parsed.searchParams.delete("confidence");
    return {
        url: parsed.toString(),
        headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
        },
        body: image.toString("base64"),
    };
}
function num(value) {
    if (typeof value === "boolean" || value === null || value === undefined || value === "") {
        return null;
    }
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}
function normalizeResponse(payload, minConfidence = exports.DEFAULT_MIN_CONFIDENCE) {
    if (!payload ||
        typeof payload !== "object" ||
        !Array.isArray(payload.predictions)) {
        throw new YoloError("Hosted YOLO returned an unexpected response.", 502, "bad_upstream_response");
    }
    const rec = payload;
    const width = num(rec.image?.width);
    const height = num(rec.image?.height);
    if (!width || !height || width <= 0 || height <= 0) {
        throw new YoloError("Hosted YOLO response is missing image size.", 502, "bad_upstream_response");
    }
    const detections = [];
    const faces = [];
    for (const item of rec.predictions) {
        if (!item || typeof item !== "object")
            continue;
        const p = item;
        const cx = num(p.x);
        const cy = num(p.y);
        const w = num(p.width);
        const h = num(p.height);
        const conf = num(p.confidence);
        if (cx === null || cy === null || w === null || h === null || conf === null)
            continue;
        if (w <= 0 || h <= 0 || conf < minConfidence || conf > 1)
            continue;
        const x1 = Math.max(0, (cx - w / 2) / width);
        const y1 = Math.max(0, (cy - h / 2) / height);
        const x2 = Math.min(1, (cx + w / 2) / width);
        const y2 = Math.min(1, (cy + h / 2) / height);
        if (x2 <= x1 || y2 <= y1)
            continue;
        const name = String(p.class || p.class_name || "object")
            .trim()
            .toLowerCase()
            .slice(0, 32) || "object";
        const entry = {
            class_name: name,
            confidence: Math.round(conf * 10000) / 10000,
            box: {
                x1: Math.round(x1 * 100000) / 100000,
                y1: Math.round(y1 * 100000) / 100000,
                x2: Math.round(x2 * 100000) / 100000,
                y2: Math.round(y2 * 100000) / 100000,
            },
        };
        if (name === "face" || name === "human face" || name === "human_face") {
            faces.push({ confidence: entry.confidence, box: entry.box });
        }
        else {
            detections.push(entry);
        }
    }
    detections.sort((a, b) => b.confidence - a.confidence);
    faces.sort((a, b) => b.confidence - a.confidence);
    return {
        ok: true,
        source: "hosted-yolo",
        detections: detections.slice(0, exports.MAX_DETECTIONS),
        faces: faces.slice(0, exports.MAX_DETECTIONS),
        image: { width: Math.trunc(width), height: Math.trunc(height) },
    };
}
function mapUpstreamStatus(status) {
    if (status === 401 || status === 403) {
        return new YoloError("Hosted YOLO rejected the server credentials.", 502, "upstream_auth");
    }
    if (status === 429) {
        return new YoloError("Hosted YOLO rate limit reached. Retrying shortly.", 429, "upstream_rate_limited");
    }
    if (status === 404) {
        return new YoloError("Hosted YOLO model endpoint was not found.", 502, "upstream_not_found");
    }
    if (status >= 400 && status < 500) {
        return new YoloError("Hosted YOLO rejected the request.", 502, "upstream_rejected");
    }
    return new YoloError("Hosted YOLO service is unavailable.", 502, "upstream_unavailable");
}
