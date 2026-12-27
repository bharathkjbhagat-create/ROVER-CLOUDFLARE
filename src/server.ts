import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import {
  BIOMETRIC_CIPHER_PREFIX,
  BiometricCryptoError,
  checkPasswordHash,
  decryptBiometricBytes,
  encryptBiometricBytes,
  generatePasswordHash,
  keyIsValid,
  safeEqual,
  signSessionPayload,
  verifySessionToken,
} from "./crypto.js";
import { registerFleet, type FleetUser } from "./fleet.js";
import { RealtimeWsHub } from "./wsHub.js";
import {
  MAX_IMAGE_BYTES,
  UPSTREAM_TIMEOUT_MS,
  YoloError,
  buildUpstream,
  decodeImage,
  mapUpstreamStatus,
  normalizeResponse,
} from "./yolo.js";

import {
  decryptAndValidateEnrollment,
  encryptEnrollmentPayload,
  faceAad,
  migrateEnrollmentPayload,
  parseEnrollmentInput,
  rollbackEnrollmentPayload,
  updateEnrollmentSfacePayload,
  validJpegB64,
} from "./faceBiometrics.js";

const PUBLIC_DIR = path.resolve(__dirname, "..", "public");

function config(name: string, fallback = ""): string {
  const val = process.env[name];
  return val !== undefined && val !== "" ? val : fallback;
}

// Session secret: use env binding if provided, otherwise generate an independent CSPRNG ephemeral secret.
const RAW_SESSION_SECRET = config("SESSION_SECRET");
const SESSION_SECRET_DEDICATED = Boolean(RAW_SESSION_SECRET);
const SESSION_SECRET = RAW_SESSION_SECRET || crypto.randomBytes(32).toString("hex");

const SESSION_COOKIE_NAME = "rover_session";
const SESSION_LIFETIME_SECONDS = 60 * 60 * 12;

const ADMIN_USERNAME = (config("ADMIN_USERNAME", "ADMIN") || "ADMIN").trim().toUpperCase();
const ADMIN_PASSWORD = config("ADMIN_PASSWORD");
const ADMIN_PASSWORD_HASH = config("ADMIN_PASSWORD_HASH");

// First-run admin claim state (active ONLY when ADMIN_PASSWORD and ADMIN_PASSWORD_HASH are unset).
// Environment variables always take precedence and disable setup automatically.
let claimedAdminPasswordHash: string | null = null;
let claimedAdminDisplayName = "ROVER Administrator";

function hasEnvAdminCredential(): boolean {
  return Boolean(ADMIN_PASSWORD || ADMIN_PASSWORD_HASH);
}

function hasAnyAdminCredential(): boolean {
  return hasEnvAdminCredential() || Boolean(claimedAdminPasswordHash);
}

function sanitizeHttpUrl(raw: string): string {
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return parsed.toString();
  } catch {
    return "";
  }
}

const ROVER_DEVICE_TOKEN = config("ROVER_DEVICE_TOKEN").trim();
const ROVER_CAMERA_STREAM_URL = sanitizeHttpUrl(config("ROVER_CAMERA_STREAM_URL").trim());
const ROVER_CAMERA_STREAM_TYPE = (config("ROVER_CAMERA_STREAM_TYPE", "mjpeg") || "mjpeg")
  .trim()
  .toLowerCase();

const offlineParsed = Number.parseInt(config("DEVICE_OFFLINE_AFTER_SECONDS", "8"), 10);
const DEVICE_OFFLINE_AFTER_SECONDS = Number.isFinite(offlineParsed)
  ? Math.max(5, offlineParsed)
  : 8;

const KNOWN_FRIEND_USERNAMES = ["MAHANTESH", "DHANUSH", "MAMALESHWAR"] as const;

interface StoredUser extends FleetUser {
  password_hash: string;
  auth_version: number;
  created_at: string | null;
  last_login_at: string | null;
}

interface AuditEntry {
  id: string;
  username: string;
  display_name: string | null;
  role: string | null;
  action: string;
  details: string;
  ip_address: string;
  user_agent: string;
  session_id: string | null;
  created_at: string;
}

interface DeviceRow {
  id: string;
  device_code: string;
  name: string;
  type: string;
  enabled: boolean;
  notes: string;
  created_at: string;
}

interface FaceEnrollmentRow {
  id: string;
  blob: string;
  created_at: string;
  created_by: string;
}

// In-memory stores (replacing PostgreSQL + Cloudflare Durable Object storage)
const usersById = new Map<string, StoredUser>();
const devicesList: DeviceRow[] = [
  {
    id: "fallback-rover-01",
    device_code: "ROVER-01",
    name: "ROVER-01",
    type: "ROVER",
    enabled: true,
    notes: "Default demonstration rover",
    created_at: new Date().toISOString(),
  },
];
const auditLogs: AuditEntry[] = [];
const faceEnrollments = new Map<string, FaceEnrollmentRow>();
const lastKnownLossByDevice = new Map<string, Record<string, unknown>>();
const revokedSessions = new Map<string, number>();

// Seed known friend accounts if environment credentials are set
function seedKnownFriends(): void {
  const configs: Array<{ username: string; pw: string; hash: string }> = [
    {
      username: "MAHANTESH",
      pw: config("FRIEND_MAHANTESH_PASSWORD"),
      hash: config("FRIEND_MAHANTESH_PASSWORD_HASH"),
    },
    {
      username: "DHANUSH",
      pw: config("FRIEND_DHANUSH_PASSWORD"),
      hash: config("FRIEND_DHANUSH_PASSWORD_HASH"),
    },
    {
      username: "MAMALESHWAR",
      pw: config("FRIEND_MAMALESHWAR_PASSWORD", config("FRIEND_MAMLESHWAR_PASSWORD", config("FRIEND4_PASSWORD"))),
      hash: config("FRIEND_MAMALESHWAR_PASSWORD_HASH", config("FRIEND_MAMLESHWAR_PASSWORD_HASH", config("FRIEND_MAMLESH_PASSWORD_HASH", config("FRIEND4_PASSWORD_HASH")))),
    },
  ];
  for (const c of configs) {
    const passwordHash = c.hash
      ? c.hash
      : c.pw
      ? generatePasswordHash(c.pw)
      : "disabled$" + crypto.randomBytes(16).toString("hex");
    const id = crypto.randomUUID();
    usersById.set(id, {
      id,
      username: c.username,
      display_name: c.username,
      password_hash: passwordHash,
      role: "user",
      enabled: true,
      can_control: true,
      can_manage_users: false,
      auth_version: 0,
      created_at: new Date().toISOString(),
      last_login_at: null,
    });
  }
}
seedKnownFriends();

// Live telemetry state
const state: Record<string, unknown> = {
  device_id: "ROVER-01",
  lat: 12.9716,
  lon: 77.5946,
  speed_kmh: 0.0,
  heading: 0,
  battery: 78,
  signal: 82,
  gps_sats: 9,
  gps_fix: true,
  mode: "MANUAL",
  obstacle_cm: 125,
  camera: true,
  network: "4G",
  ai: { person: 0, vehicle: 0, object: 0, confidence: 0.0 },
  target: {
    detected: false,
    type: "Object",
    range_m: 0,
    speed_kmh: 0.0,
    heading: 0,
    direction: "N",
    size_m: 0.0,
    confidence: 0.0,
    lat: 12.9716,
    lon: 77.5946,
  },
  temp_c: 32,
  storage_pct: 72,
  last_command: "STOP",
  updated: new Date().toISOString(),
  tracking: true,
  geofence: true,
  alert: null,
  gps_source: "SIMULATION",
  gps_accuracy_m: null,
  gps_last_epoch: 0.0,
  gps_source_id: "",
  camera_source: "SIMULATION",
  target_source: "SIMULATION",
  device_online: true,
  last_seen_at: new Date().toISOString(),
  signal_lost_at: null,
  last_known_loss: null,
  autonomous_navigation: false,
  obstacle_avoidance: false,
  obstacle_sensor_healthy: false,
  safety_controller_healthy: false,
  obstacle_valid: false,
  fleet_fsm: null,
  estop: false,
  offline_autonomy: false,
  rtb: null,
  fleet_link: null,
  real_device_epoch: 0.0,
};
const track: Array<{ lat: unknown; lon: unknown; t: unknown }> = [];

function addTrack(): void {
  track.push({ lat: state.lat, lon: state.lon, t: state.updated });
  if (track.length > 1000) {
    track.splice(0, 200);
  }
}

function finiteNumber(
  value: unknown,
  fallback: number | null = null,
  minimum: number | null = null,
  maximum: number | null = null
): number | null {
  if (typeof value === "boolean" || value === null || value === undefined || value === "") {
    return fallback;
  }
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  if (minimum !== null && n < minimum) return fallback;
  if (maximum !== null && n > maximum) return fallback;
  return n;
}

function locationPayload(
  snapshot: Record<string, unknown>,
  lostAt?: string
): Record<string, unknown> | null {
  const lat = Number(snapshot.lat);
  const lon = Number(snapshot.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const captured = String(snapshot.last_seen_at || snapshot.updated || new Date().toISOString());
  const lost = lostAt || new Date().toISOString();
  return {
    device_id: String(snapshot.device_id || "ROVER-01"),
    lat,
    lon,
    speed_kmh: Number(snapshot.speed_kmh || 0),
    heading: Number(snapshot.heading || 0),
    battery: Number(snapshot.battery || 0),
    signal: Number(snapshot.signal || 0),
    gps_sats: Math.trunc(Number(snapshot.gps_sats || 0)),
    gps_fix: Boolean(snapshot.gps_fix),
    network: String(snapshot.network || ""),
    captured_at: captured,
    lost_at: lost,
    reason: "SIGNAL_LOST",
  };
}

function checkStaleDevice(): void {
  if (state.device_online === false) return;
  const lastSeenRaw = String(state.last_seen_at || state.updated || "");
  const lastSeenMs = Date.parse(lastSeenRaw);
  if (!Number.isFinite(lastSeenMs)) return;
  if ((Date.now() - lastSeenMs) / 1000 < DEVICE_OFFLINE_AFTER_SECONDS) return;
  const lossEvent = locationPayload(state, new Date().toISOString());
  if (!lossEvent) return;
  state.device_online = false;
  state.signal_lost_at = lossEvent.lost_at;
  state.last_known_loss = lossEvent;
  lastKnownLossByDevice.set(String(lossEvent.device_id || "ROVER-01"), lossEvent);
}

function snapshotWithSync(source = "system"): Record<string, unknown> {
  checkStaleDevice();
  const now = new Date();
  const version = `live-${now.getTime().toString().padStart(13, "0")}-${crypto
    .randomBytes(5)
    .toString("hex")}`;
  return {
    ...JSON.parse(JSON.stringify(state)),
    sync_version: version,
    sync_source: source,
    sync_at: now.toISOString(),
  };
}

// Login throttling
const LOGIN_WINDOW_MS = 300_000;
const LOGIN_MAX_ATTEMPTS = 6;
const LOGIN_MAX_TRACKED_IPS = 4096;
const loginAttempts = new Map<string, number[]>();

function pruneLoginAttempts(now: number): void {
  for (const [ip, timestamps] of loginAttempts.entries()) {
    const valid = timestamps.filter((t) => now - t < LOGIN_WINDOW_MS);
    if (valid.length === 0) loginAttempts.delete(ip);
    else loginAttempts.set(ip, valid);
  }
  const overflow = loginAttempts.size - LOGIN_MAX_TRACKED_IPS;
  if (overflow > 0) {
    const sorted = Array.from(loginAttempts.entries())
      .sort((a, b) => Math.max(...a[1], 0) - Math.max(...b[1], 0))
      .slice(0, overflow);
    for (const [ip] of sorted) loginAttempts.delete(ip);
  }
}

function loginRateLimited(ip: string): boolean {
  const now = Date.now();
  pruneLoginAttempts(now);
  return (loginAttempts.get(ip) || []).length >= LOGIN_MAX_ATTEMPTS;
}

function recordLoginFailure(ip: string): void {
  const now = Date.now();
  pruneLoginAttempts(now);
  const attempts = loginAttempts.get(ip) || [];
  attempts.push(now);
  loginAttempts.set(ip, attempts);
}

function clearLoginFailures(ip: string): void {
  loginAttempts.delete(ip);
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (name) out[name] = decodeURIComponent(val);
  }
  return out;
}

function sessionHashOf(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

function revokeSessionToken(token: string): void {
  const nowSec = Math.floor(Date.now() / 1000);
  for (const [h, exp] of revokedSessions.entries()) {
    if (exp <= nowSec) revokedSessions.delete(h);
  }
  if (revokedSessions.size < 4096) {
    revokedSessions.set(sessionHashOf(token), nowSec + SESSION_LIFETIME_SECONDS);
  }
}

function isSessionTokenValid(token: string | undefined): boolean {
  if (!token) return false;
  const hash = sessionHashOf(token);
  const exp = revokedSessions.get(hash);
  if (exp !== undefined && exp > Math.floor(Date.now() / 1000)) return false;
  const data = verifySessionToken<{ user?: FleetUser }>(
    token,
    SESSION_SECRET,
    SESSION_LIFETIME_SECONDS
  );
  return Boolean(data && data.user && data.user.username);
}

interface SessionPayload {
  user: FleetUser;
  auth_source: "environment" | "database";
  auth_version: number;
  audit_session_id: string;
  _iat: number;
  [key: string]: unknown;
}

function getSessionFromCookieHeader(
  cookieHeader: string | undefined
): { token: string; session: SessionPayload } | null {
  const cookies = parseCookies(cookieHeader);
  const token = cookies[SESSION_COOKIE_NAME];
  if (!token) return null;
  const exp = revokedSessions.get(sessionHashOf(token));
  if (exp !== undefined && exp > Math.floor(Date.now() / 1000)) return null;
  const session = verifySessionToken<SessionPayload>(
    token,
    SESSION_SECRET,
    SESSION_LIFETIME_SECONDS
  );
  if (!session || !session.user) return null;
  return { token, session };
}

function isHttpsRequest(req: Request): boolean {
  const cookieSecureEnv = config("COOKIE_SECURE");
  if (cookieSecureEnv === "0" || cookieSecureEnv.toLowerCase() === "false") return false;
  if (cookieSecureEnv === "1" || cookieSecureEnv.toLowerCase() === "true") return true;
  const xfProto = String(req.headers["x-forwarded-proto"] || "").toLowerCase();
  return req.secure || xfProto.includes("https");
}

function setSessionCookies(req: Request, res: Response, token: string): void {
  const https = isHttpsRequest(req);
  // In HTTPS iframes, SameSite=None; Secure; Partitioned (CHIPS) allows cookies to work reliably
  // without third-party cookie blockage while keeping them partitioned to the top-level site.
  const opts = {
    maxAge: SESSION_LIFETIME_SECONDS * 1000,
    path: "/",
    httpOnly: true,
    secure: https,
    sameSite: (https ? "none" : "lax") as "none" | "lax",
    ...(https ? { partitioned: true } : {}),
  };
  res.cookie(SESSION_COOKIE_NAME, token, opts);
  res.cookie("rover_auth", "1", opts);
}

function clearSessionCookies(req: Request, res: Response): void {
  const https = isHttpsRequest(req);
  const opts = {
    path: "/",
    httpOnly: true,
    secure: https,
    sameSite: (https ? "none" : "lax") as "none" | "lax",
    ...(https ? { partitioned: true } : {}),
  };
  res.clearCookie(SESSION_COOKIE_NAME, opts);
  res.clearCookie("rover_auth", opts);
}

function clientIp(req: Request): string {
  // Use Express req.ip (respects bounded trust proxy = 1) instead of raw spoofable headers
  return req.ip || req.socket.remoteAddress || "";
}

const AUDIT_RETENTION_SECONDS = 7 * 24 * 60 * 60;
const AUDIT_RETENTION_ACTIONS = new Set(["LOGIN", "LOGOUT"]);

function pruneAuditLogs(): void {
  const cutoff = Date.now() - AUDIT_RETENTION_SECONDS * 1000;
  for (let i = auditLogs.length - 1; i >= 0; i--) {
    const item = auditLogs[i];
    if (AUDIT_RETENTION_ACTIONS.has(item.action)) {
      const ts = Date.parse(item.created_at);
      if (!Number.isFinite(ts) || ts < cutoff) {
        auditLogs.splice(i, 1);
      }
    }
  }
}

function recordAudit(
  action: string,
  details: string,
  user: FleetUser | null,
  req?: Request,
  auditSessionId: string | null = null
): void {
  pruneAuditLogs();
  const entry: AuditEntry = {
    id: `local-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
    username: user?.username || "anonymous",
    display_name: user?.display_name || null,
    role: user?.role || null,
    action,
    details,
    ip_address: req ? clientIp(req) : "",
    user_agent: req ? String(req.headers["user-agent"] || "").slice(0, 500) : "",
    session_id: auditSessionId,
    created_at: new Date().toISOString(),
  };
  auditLogs.unshift(entry);
  if (auditLogs.length > 5000) {
    auditLogs.length = 5000;
  }
}

function resolveCurrentSession(req: Request): { token: string; session: SessionPayload } | null {
  const parsed = getSessionFromCookieHeader(req.headers.cookie);
  if (!parsed) return null;
  const { session } = parsed;
  const u = session.user;
  const uname = String(u.username || "").trim().toUpperCase();
  const role = String(u.role || "").trim().toLowerCase();
  const isApprovedUser =
    role === "user" && (KNOWN_FRIEND_USERNAMES.includes(uname as (typeof KNOWN_FRIEND_USERNAMES)[number]) || usersById.has(u.id));
  const isApprovedAdmin = role === "admin" && (uname === ADMIN_USERNAME || usersById.has(u.id));
  if (!isApprovedAdmin && !isApprovedUser) return null;
  if (!u.enabled) return null;

  if (session.auth_source === "database") {
    const stored = usersById.get(u.id);
    if (
      !stored ||
      !stored.enabled ||
      stored.auth_version !== session.auth_version
    ) {
      return null;
    }
    session.user = {
      id: stored.id,
      username: stored.username,
      display_name: stored.display_name,
      role: stored.role,
      enabled: stored.enabled,
      can_control: stored.can_control,
      can_manage_users: stored.can_manage_users,
    };
  }
  return parsed;
}

function currentUser(req: Request): FleetUser | null {
  return resolveCurrentSession(req)?.session.user ?? null;
}

function requireLogin(req: Request, res: Response, next: NextFunction): void {
  if (!currentUser(req)) {
    res.status(401).json({ ok: false, error: "Login required" });
    return;
  }
  next();
}

function requireControl(req: Request, res: Response, next: NextFunction): void {
  const u = currentUser(req);
  if (!u) {
    res.status(401).json({ ok: false, error: "Login required" });
    return;
  }
  if (u.role !== "admin" && !u.can_control) {
    res.status(403).json({ ok: false, error: "Rover-control permission required" });
    return;
  }
  next();
}

function requireManage(req: Request, res: Response, next: NextFunction): void {
  const u = currentUser(req);
  if (!u) {
    res.status(401).json({ ok: false, error: "Login required" });
    return;
  }
  if (u.role !== "admin" && !u.can_manage_users) {
    res.status(403).json({ ok: false, error: "User-management permission required" });
    return;
  }
  next();
}

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  const u = currentUser(req);
  if (!u) {
    res.status(401).json({ ok: false, error: "Login required" });
    return;
  }
  if (u.role !== "admin") {
    res.status(403).json({ ok: false, error: "Admin access required" });
    return;
  }
  next();
}

function normalizeLoginId(value: unknown): string {
  return String(value || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

// Track recent duplicate alerts per session token
const lastDetectionEvents = new Map<string, { type: string; at: number }>();
const lastDetectionAlerts = new Map<string, { key: string; at: number }>();

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);

// Raw body middleware for YOLO image uploads
app.post(
  "/api/yolo/detect",
  requireLogin,
  express.raw({ type: "*/*", limit: MAX_IMAGE_BYTES + 1024 }),
  async (req: Request, res: Response) => {
    try {
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const image = decodeImage(body, req.headers["content-type"]);
      const { url, headers, body: encoded } = buildUpstream(
        config("YOLO_API_URL"),
        config("YOLO_API_KEY"),
        image
      );
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
      let upstreamRes: globalThis.Response;
      try {
        upstreamRes = await fetch(url, {
          method: "POST",
          headers,
          body: encoded,
          redirect: "error",
          signal: controller.signal,
        });
      } catch {
        throw new YoloError("Hosted YOLO could not be reached.", 502, "upstream_unreachable");
      } finally {
        clearTimeout(timer);
      }
      if (!upstreamRes.ok) {
        throw mapUpstreamStatus(upstreamRes.status);
      }
      let payload: unknown;
      try {
        payload = await upstreamRes.json();
      } catch {
        throw new YoloError(
          "Hosted YOLO returned an unreadable response.",
          502,
          "bad_upstream_response"
        );
      }
      res.setHeader("Cache-Control", "no-store");
      res.json(normalizeResponse(payload));
    } catch (err) {
      res.setHeader("Cache-Control", "no-store");
      if (err instanceof YoloError) {
        if (err.status === 429) res.setHeader("Retry-After", "5");
        res.status(err.status).json({ ok: false, error: err.message, code: err.code });
        return;
      }
      res.status(502).json({
        ok: false,
        error: "Hosted YOLO service is unavailable.",
        code: "upstream_unavailable",
      });
    }
  }
);

// Route-specific JSON caps for biometric enrollment/migration and Face Lab sandbox
app.use("/api/face-enrollments", express.json({ limit: "128kb" }));
app.use("/api/face-lab", express.json({ limit: "256kb" }));

// JSON parser for remaining API routes, retaining rawBody for HMAC fleet verification
app.use(
  express.json({
    limit: "32kb",
    verify: (req, _res, buf) => {
      (req as Request & { rawBody?: Buffer }).rawBody = buf;
    },
  })
);

// Replace req.body with rawBody on HMAC device endpoints so signature matches byte-for-byte
app.use("/api/fleet", (req: Request, _res: Response, next: NextFunction) => {
  const raw = (req as Request & { rawBody?: Buffer }).rawBody;
  if (
    raw &&
    ["/ws-ticket", "/heartbeat", "/events/upload", "/commands/ack"].includes(req.path)
  ) {
    req.body = raw;
  }
  next();
});

// Security headers (preserving iframe embedding compatibility, Leaflet map tiles, Google Fonts, and MediaPipe/OpenCV WASM)
app.use((req: Request, res: Response, next: NextFunction) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=*, microphone=(), geolocation=*");
  // OpenCV.js Emscripten embind requires Function() inside face-AI Web Workers, and @tensorflow/tfjs@4.22.0
  // calls Function() during UMD initialization on the dashboard vision view; keep login and other routes strict.
  const isOpenCvWorker =
    req.path === "/face-lab/lab-worker.js" || req.path === "/arcface/face-ai-worker.js";
  const isVisionDashboard =
    req.path === "/" || req.path === "/index.html" || req.path === "/demo";
  const scriptSrc = isOpenCvWorker
    ? "script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval' blob:"
    : isVisionDashboard
      ? "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob: https://unpkg.com https://cdn.jsdelivr.net"
      : "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob: https://unpkg.com https://cdn.jsdelivr.net";
  res.setHeader(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      scriptSrc,
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://unpkg.com https://cdn.jsdelivr.net",
      "font-src 'self' data: https://fonts.gstatic.com",
      "img-src 'self' data: blob: https:",
      "media-src 'self' data: blob: https:",
      "connect-src 'self' ws: wss: https: blob: data:",
      "worker-src 'self' blob:",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join("; ")
  );
  next();
});

function buildAllowedOrigins(req: Request): Set<string> {
  const host = req.get("host") || "";
  const xfHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
  const xfProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  const protos = new Set([req.protocol, "http", "https", ...(xfProto ? [xfProto] : [])]);
  const hosts = new Set([host, ...(xfHost ? [xfHost] : [])].filter(Boolean));
  const allowed = new Set<string>();
  for (const p of protos) {
    for (const h of hosts) allowed.add(`${p}://${h}`);
  }
  return allowed;
}

const MACHINE_SIGNED_PATHS = new Set([
  "/api/device/telemetry",
  "/api/fleet/ws-ticket",
  "/api/fleet/heartbeat",
  "/api/fleet/events/upload",
  "/api/fleet/commands/ack",
]);

// Cross-origin state-changing API guard (Origin + Referer + Sec-Fetch-Site)
app.use((req: Request, res: Response, next: NextFunction) => {
  if (
    req.path.startsWith("/api/") &&
    ["POST", "PUT", "PATCH", "DELETE"].includes(req.method) &&
    !MACHINE_SIGNED_PATHS.has(req.path)
  ) {
    const secFetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
    if (secFetchSite === "cross-site") {
      res.status(403).json({ ok: false, error: "Cross-origin request blocked" });
      return;
    }
    const allowed = buildAllowedOrigins(req);
    const origin = req.headers.origin;
    if (origin) {
      const cleanOrigin = origin.replace(/\/$/, "");
      if (!allowed.has(cleanOrigin)) {
        res.status(403).json({ ok: false, error: "Cross-origin request blocked" });
        return;
      }
    } else if (req.headers.referer) {
      try {
        const refOrigin = new URL(req.headers.referer).origin.replace(/\/$/, "");
        if (!allowed.has(refOrigin)) {
          res.status(403).json({ ok: false, error: "Cross-origin request blocked" });
          return;
        }
      } catch {
        res.status(403).json({ ok: false, error: "Cross-origin request blocked" });
        return;
      }
    }
  }
  next();
});

// Face Lab sandbox route (auth-gated alongside the main DEFENX dashboard)
app.get(["/face-lab", "/face-lab/"], (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
  if (!currentUser(req)) {
    clearSessionCookies(req, res);
    res.redirect(302, "/secure-login?ui=20261005");
    return;
  }
  res.sendFile(path.join(PUBLIC_DIR, "face-lab", "index.html"));
});

// Isolated in-memory sandbox storage for Face Lab testing (never touches production enrollments)
interface FaceLabProfile {
  id: string;
  name: string;
  thumb: string;
  modelVersion: string;
  descriptors: number[][];
  createdAt: string;
}
const faceLabProfiles = new Map<string, FaceLabProfile>();

app.get("/api/face-lab/enrollments", requireLogin, (_req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ ok: true, enrollments: Array.from(faceLabProfiles.values()) });
});

app.post("/api/face-lab/enrollments", requireLogin, (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const body = (req.body || {}) as Record<string, unknown>;
  const name = String(body.name || "").trim().slice(0, 60);
  if (!name) {
    res.status(400).json({ ok: false, error: "Person name is required." });
    return;
  }
  const rawDesc = Array.isArray(body.descriptors) ? body.descriptors : [];
  if (rawDesc.length < 1 || rawDesc.length > 3) {
    res.status(400).json({ ok: false, error: "Provide 1 to 3 SFace 128-dim templates." });
    return;
  }
  const descriptors: number[][] = [];
  for (const d of rawDesc) {
    if (!Array.isArray(d) || d.length !== 128) {
      res.status(400).json({ ok: false, error: "Each SFace template must have 128 values." });
      return;
    }
    const clean: number[] = [];
    let nonZero = 0;
    for (const v of d) {
      const n = Number(v);
      if (!Number.isFinite(n)) {
        res.status(400).json({ ok: false, error: "SFace template contains invalid numbers." });
        return;
      }
      const clamped = Math.max(-127, Math.min(127, Math.round(n)));
      if (clamped !== 0) nonZero++;
      clean.push(clamped);
    }
    if (nonZero === 0) {
      res.status(400).json({ ok: false, error: "SFace template cannot be all zeros." });
      return;
    }
    descriptors.push(clean);
  }
  let safeThumb = "";
  if (body.thumb !== undefined && body.thumb !== null && body.thumb !== "") {
    const validatedB64 = validJpegB64(body.thumb);
    if (!validatedB64) {
      res.status(400).json({ ok: false, error: "Invalid JPEG thumbnail." });
      return;
    }
    safeThumb = `data:image/jpeg;base64,${validatedB64}`;
  }
  const modelVersion = String(body.modelVersion || "sface-2021dec-int8").slice(0, 64);

  const existing = Array.from(faceLabProfiles.values()).find(
    (p) => p.name.toLowerCase() === name.toLowerCase()
  );
  if (existing) {
    existing.descriptors = existing.descriptors.concat(descriptors).slice(-6);
    if (safeThumb) existing.thumb = safeThumb;
    existing.modelVersion = modelVersion;
    res.json({ ok: true, id: existing.id, updated: true });
    return;
  }
  if (faceLabProfiles.size >= 25) {
    res.status(400).json({ ok: false, error: "Sandbox limit of 25 profiles reached." });
    return;
  }
  const id = crypto.randomUUID();
  faceLabProfiles.set(id, {
    id,
    name,
    thumb: safeThumb,
    modelVersion,
    descriptors,
    createdAt: new Date().toISOString(),
  });
  res.json({ ok: true, id, updated: false });
});

app.delete("/api/face-lab/enrollments/:id", requireLogin, (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const id = String(req.params.id || "");
  if (!UUID_RE.test(id)) {
    res.status(404).json({ ok: false, error: "Profile not found." });
    return;
  }
  const existed = faceLabProfiles.delete(id);
  res.json({ ok: true, deleted: existed });
});

// Page routes (auth-gated dashboard shell)
app.get(["/", "/index.html"], (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  if (!currentUser(req)) {
    clearSessionCookies(req, res);
    res.redirect(302, "/secure-login?ui=20261005");
    return;
  }
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

app.get("/demo", (_req: Request, res: Response) => {
  res.redirect(302, "/secure-login?ui=20261005");
});

app.get("/login.html", (_req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.sendFile(path.join(PUBLIC_DIR, "login.html"));
});

app.get("/secure-login", (_req: Request, res: Response) => {
  res.redirect(302, "/login.html");
});

const logoutHandler = (req: Request, res: Response) => {
  const secFetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
  if (secFetchSite === "cross-site") {
    res.status(403).json({ ok: false, error: "Cross-origin logout blocked" });
    return;
  }
  const active = resolveCurrentSession(req);
  if (active) {
    recordAudit(
      "LOGOUT",
      "User logged out",
      active.session.user,
      req,
      active.session.audit_session_id
    );
    revokeSessionToken(active.token);
  }
  clearSessionCookies(req, res);
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.redirect(302, "/login.html");
};
app.post("/api/logout", logoutHandler);

// Static assets from public/ (index: false so '/' stays behind auth)
app.use(
  express.static(PUBLIC_DIR, {
    index: false,
    maxAge: "1h",
    setHeaders: (res, filePath) => {
      if (
        filePath.includes(`${path.sep}face-lab${path.sep}`) ||
        filePath.includes(`${path.sep}arcface${path.sep}`) ||
        /(?:unknown-alert|face-recognition|ai-vision|vision-core|arcface-bridge)\.js$/.test(filePath)
      ) {
        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
      }
    },
  })
);

// Health & diagnostic endpoints
app.get("/api/ping", (_req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
  res.json({ ok: true, service: "ROVER-01" });
});

app.get("/api/health", (_req: Request, res: Response) => {
  const adminConfigured = Boolean(ADMIN_USERNAME && hasAnyAdminCredential());
  res.json({
    ok: true,
    service: "ROVER-01",
    runtime: "nodejs-express",
    session_configured: Boolean(SESSION_SECRET),
    session_secret_dedicated: SESSION_SECRET_DEDICATED,
    admin_configured: adminConfigured,
    setup_required: !hasAnyAdminCredential(),
    legacy_bridge_configured: false,
    legacy_auth_enabled: false,
    auth_path_configured: adminConfigured,
    realtime_bound: true,
  });
});

app.get("/api/health/database", (_req: Request, res: Response) => {
  res.json({
    ok: true,
    database: "in-memory",
    connection_path: "memory",
    store_configured: true,
    driver_available: true,
  });
});

app.get("/api/admin/database-check", requireAdmin, (_req: Request, res: Response) => {
  res.json({
    ok: true,
    database: "in-memory",
    connection_path: "memory",
    test: "SELECT 1",
    diagnostics: {
      store_configured: true,
      admin_username_configured: Boolean(ADMIN_USERNAME),
      admin_credential_configured: hasAnyAdminCredential(),
      driver_available: true,
      cooldown_active: false,
      initialization_stage: "ready",
    },
  });
});

// Auth endpoints
app.get("/api/me", requireLogin, (req: Request, res: Response) => {
  res.json({ ok: true, user: currentUser(req), db_connected: true });
});

app.get("/api/bootstrap", requireLogin, (req: Request, res: Response) => {
  const u = currentUser(req)!;
  const sync = snapshotWithSync("bootstrap");
  const telemetry: Record<string, unknown> = {
    ...sync,
    track: track.slice(-120),
  };
  if (telemetry.last_known_loss == null) {
    const devCode = String(telemetry.device_id || "ROVER-01");
    const persisted = lastKnownLossByDevice.get(devCode);
    if (persisted) telemetry.last_known_loss = persisted;
  }
  res.json({ ok: true, user: u, telemetry, db_connected: true });
});

app.get("/api/auth/setup-status", (_req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({
    ok: true,
    needsSetup: !hasAnyAdminCredential(),
    adminUsername: ADMIN_USERNAME,
  });
});

app.post("/api/auth/setup-admin", (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const ip = clientIp(req) || "unknown";
  if (loginRateLimited(`setup:${ip}`)) {
    res.setHeader("Retry-After", String(Math.trunc(LOGIN_WINDOW_MS / 1000)));
    res.status(429).json({ ok: false, error: "Too many setup attempts. Please wait 5 minutes." });
    return;
  }
  if (hasAnyAdminCredential()) {
    res.status(409).json({
      ok: false,
      error: "Administrator credentials are already configured. Sign in with your password.",
    });
    return;
  }
  const body = (req.body || {}) as Record<string, unknown>;
  const password = String(body.password || "");
  const confirmPassword = String(body.confirmPassword ?? body.confirm_password ?? "");
  const displayName = String(body.display_name || "ROVER Administrator").trim().slice(0, 60) || "ROVER Administrator";

  if (password.length < 10 || password.length > 128) {
    recordLoginFailure(`setup:${ip}`);
    res.status(400).json({
      ok: false,
      error: "Administrator password must be between 10 and 128 characters.",
    });
    return;
  }
  if (confirmPassword !== password) {
    recordLoginFailure(`setup:${ip}`);
    res.status(400).json({ ok: false, error: "Passwords do not match." });
    return;
  }

  claimedAdminPasswordHash = generatePasswordHash(password);
  claimedAdminDisplayName = displayName;
  clearLoginFailures(`setup:${ip}`);

  const adminUser: FleetUser = {
    id: "env-admin",
    username: ADMIN_USERNAME,
    display_name: claimedAdminDisplayName,
    role: "admin",
    enabled: true,
    can_control: true,
    can_manage_users: true,
  };
  const auditSessionId = crypto.randomUUID();
  const token = signSessionPayload(
    {
      user: adminUser,
      auth_source: "environment",
      auth_version: 0,
      audit_session_id: auditSessionId,
      _iat: Math.floor(Date.now() / 1000),
    },
    SESSION_SECRET
  );
  recordAudit("ADMIN_CLAIMED", "Initial administrator password configured", adminUser, req, auditSessionId);
  recordAudit("LOGIN", "Successful login after initial setup", adminUser, req, auditSessionId);
  setSessionCookies(req, res, token);
  res.json({ ok: true, user: adminUser, db_connected: true });
});

app.post("/api/login", (req: Request, res: Response) => {
  const ip = clientIp(req) || "unknown";
  const body = (req.body || {}) as Record<string, unknown>;
  const rawUsername = String(body.username || "").trim();
  const password = String(body.password || "");
  const loginKey = normalizeLoginId(rawUsername);
  const ipKey = `ip:${ip}`;
  const userKey = loginKey ? `user:${loginKey}` : "";

  if (loginRateLimited(ipKey) || (userKey && loginRateLimited(userKey))) {
    res.setHeader("Retry-After", String(Math.trunc(LOGIN_WINDOW_MS / 1000)));
    res
      .status(429)
      .json({ ok: false, error: "Too many login attempts. Please wait 5 minutes." });
    return;
  }

  if (!rawUsername || !password) {
    res.status(400).json({
      ok: false,
      error: "Enter login ID and password.",
    });
    return;
  }

  const adminLoginIds = new Set(
    [
      ADMIN_USERNAME,
      "ADMIN",
      "ADMIN-1",
      "ADMINISTRATOR",
      "DEFENX ADMIN",
      "DEFENX ADMINISTRATOR",
      "ROVER ADMIN",
      "ROVER ADMINISTRATOR",
      "ADMIN USER",
      "ADMIN USER ID",
    ]
      .filter(Boolean)
      .map(normalizeLoginId)
  );

  const isAdminLogin = adminLoginIds.has(loginKey);

  // Check admin credentials
  if (isAdminLogin) {
    let justClaimed = false;
    let valid = false;
    if (!hasAnyAdminCredential()) {
      if (password.length < 10 || password.length > 128) {
        recordLoginFailure(ipKey);
        if (userKey) recordLoginFailure(userKey);
        res.status(400).json({
          ok: false,
          error: "First login: choose an administrator password of at least 10 characters.",
        });
        return;
      }
      claimedAdminPasswordHash = generatePasswordHash(password);
      justClaimed = true;
      valid = true;
    } else if (hasEnvAdminCredential()) {
      valid = Boolean(ADMIN_PASSWORD && safeEqual(password, ADMIN_PASSWORD));
      if (!valid && ADMIN_PASSWORD_HASH) {
        valid = checkPasswordHash(ADMIN_PASSWORD_HASH, password);
      }
    } else if (claimedAdminPasswordHash) {
      valid = checkPasswordHash(claimedAdminPasswordHash, password);
    }
    if (!valid) {
      recordLoginFailure(ipKey);
      if (userKey) recordLoginFailure(userKey);
      recordAudit("LOGIN_FAILED", "Invalid login attempt", null, req);
      res.status(401).json({
        ok: false,
        error: "Invalid login ID or password.",
      });
      return;
    }

    clearLoginFailures(ipKey);
    if (userKey) clearLoginFailures(userKey);
    const adminUser: FleetUser = {
      id: "env-admin",
      username: ADMIN_USERNAME,
      display_name: claimedAdminDisplayName,
      role: "admin",
      enabled: true,
      can_control: true,
      can_manage_users: true,
    };
    const auditSessionId = crypto.randomUUID();
    const token = signSessionPayload(
      {
        user: adminUser,
        auth_source: "environment",
        auth_version: 0,
        audit_session_id: auditSessionId,
        _iat: Math.floor(Date.now() / 1000),
      },
      SESSION_SECRET
    );
    if (justClaimed) {
      recordAudit("ADMIN_CLAIMED", "Initial administrator password configured via login", adminUser, req, auditSessionId);
    }
    recordAudit("LOGIN", "Successful login", adminUser, req, auditSessionId);
    setSessionCookies(req, res, token);
    res.json({ ok: true, user: adminUser, db_connected: true });
    return;
  }

  // Check in-memory user store (seeded friends + created users)
  let foundUser: StoredUser | undefined;
  for (const candidate of usersById.values()) {
    if (
      normalizeLoginId(candidate.username) === loginKey ||
      candidate.id.toLowerCase() === rawUsername.toLowerCase()
    ) {
      foundUser = candidate;
      break;
    }
  }

  if (!foundUser || !foundUser.enabled || !checkPasswordHash(foundUser.password_hash, password)) {
    recordLoginFailure(ipKey);
    if (userKey) recordLoginFailure(userKey);
    recordAudit("LOGIN_FAILED", "Invalid login attempt", null, req);
    res.status(401).json({
      ok: false,
      error: "Invalid login ID or password.",
    });
    return;
  }

  clearLoginFailures(ipKey);
  if (userKey) clearLoginFailures(userKey);
  foundUser.last_login_at = new Date().toISOString();
  const publicUser: FleetUser = {
    id: foundUser.id,
    username: foundUser.username,
    display_name: foundUser.display_name,
    role: foundUser.role,
    enabled: foundUser.enabled,
    can_control: foundUser.can_control,
    can_manage_users: foundUser.can_manage_users,
  };
  const auditSessionId = crypto.randomUUID();
  const token = signSessionPayload(
    {
      user: publicUser,
      auth_source: "database",
      auth_version: foundUser.auth_version,
      audit_session_id: auditSessionId,
      _iat: Math.floor(Date.now() / 1000),
    },
    SESSION_SECRET
  );
  recordAudit("LOGIN", "Successful login", publicUser, req, auditSessionId);
  setSessionCookies(req, res, token);
  res.json({ ok: true, user: publicUser, db_connected: true });
});

app.post("/api/logout", requireLogin, (req: Request, res: Response) => {
  const active = resolveCurrentSession(req);
  if (active) {
    recordAudit(
      "LOGOUT",
      "User logged out",
      active.session.user,
      req,
      active.session.audit_session_id
    );
    revokeSessionToken(active.token);
  }
  clearSessionCookies(req, res);
  res.json({ ok: true });
});

app.post("/api/profile", requireLogin, (req: Request, res: Response) => {
  const active = resolveCurrentSession(req)!;
  const u = active.session.user;
  const body = (req.body || {}) as Record<string, unknown>;
  const displayName = String(body.display_name || "").trim().slice(0, 60);
  const newPassword = String(body.new_password || "");
  if (!displayName) {
    res.status(400).json({ ok: false, error: "Display name is required" });
    return;
  }
  if (newPassword.length > 0 && (newPassword.length < 10 || newPassword.length > 128)) {
    res.status(400).json({ ok: false, error: "New password must be 10 to 128 characters" });
    return;
  }

  let nextVersion = active.session.auth_version;
  if (active.session.auth_source === "database") {
    const stored = usersById.get(u.id);
    if (stored) {
      stored.display_name = displayName;
      if (newPassword) {
        stored.password_hash = generatePasswordHash(newPassword);
        stored.auth_version += 1;
        nextVersion = stored.auth_version;
      }
    }
  } else {
    claimedAdminDisplayName = displayName;
    if (newPassword) {
      if (hasEnvAdminCredential()) {
        res.status(503).json({
          ok: false,
          error: "Environment administrator password cannot be changed from the UI.",
        });
        return;
      }
      claimedAdminPasswordHash = generatePasswordHash(newPassword);
    }
  }

  const updatedUser: FleetUser = { ...u, display_name: displayName };
  const token = signSessionPayload(
    {
      user: updatedUser,
      auth_source: active.session.auth_source,
      auth_version: nextVersion,
      audit_session_id: active.session.audit_session_id,
      _iat: Math.floor(Date.now() / 1000),
    },
    SESSION_SECRET
  );
  setSessionCookies(req, res, token);
  recordAudit("PROFILE_UPDATED", "Profile updated", updatedUser, req, active.session.audit_session_id);
  res.json({ ok: true, user: updatedUser, db_connected: true });
});

// User management
app.get("/api/users", requireManage, (_req: Request, res: Response) => {
  const rows: Array<Record<string, unknown>> = [];
  if (ADMIN_USERNAME) {
    rows.push({
      id: "env-admin",
      username: ADMIN_USERNAME,
      display_name: claimedAdminDisplayName,
      role: "admin",
      enabled: true,
      can_control: true,
      can_manage_users: true,
      created_at: null,
      last_login_at: null,
    });
  }
  for (const u of usersById.values()) {
    rows.push({
      id: u.id,
      username: u.username,
      display_name: u.display_name,
      role: u.role,
      enabled: u.enabled,
      can_control: u.can_control,
      can_manage_users: u.can_manage_users,
      created_at: u.created_at,
      last_login_at: u.last_login_at,
    });
  }
  res.json({ ok: true, users: rows, db_connected: true });
});

app.post("/api/users", requireManage, (req: Request, res: Response) => {
  const actor = currentUser(req)!;
  const body = (req.body || {}) as Record<string, unknown>;
  const username = String(body.username || "").trim().slice(0, 60);
  const displayName = (String(body.display_name || "").trim() || username).slice(0, 60);
  const password = String(body.password || "");
  const role = String(body.role || "user").toLowerCase();
  const canControl = body.can_control === undefined ? true : Boolean(body.can_control);
  const canManageUsers = Boolean(body.can_manage_users);

  if (username.length < 3 || password.length < 10 || password.length > 128) {
    res.status(400).json({
      ok: false,
      error: "Login ID needs 3+ characters and password needs 10-128 characters",
    });
    return;
  }
  if (role !== "user" && role !== "admin") {
    res.status(400).json({ ok: false, error: "Invalid role" });
    return;
  }
  if (actor.role !== "admin" && (role === "admin" || canManageUsers)) {
    res.status(403).json({
      ok: false,
      error: "Only an admin can create admin or user-manager accounts",
    });
    return;
  }
  for (const existing of usersById.values()) {
    if (existing.username.toUpperCase() === username.toUpperCase()) {
      res.status(400).json({ ok: false, error: "Login ID already exists" });
      return;
    }
  }
  const id = crypto.randomUUID();
  usersById.set(id, {
    id,
    username,
    display_name: displayName,
    password_hash: generatePasswordHash(password),
    role,
    enabled: true,
    can_control: role === "admin" ? true : canControl,
    can_manage_users: role === "admin" ? true : canManageUsers,
    auth_version: 0,
    created_at: new Date().toISOString(),
    last_login_at: null,
  });
  recordAudit("USER_CREATED", `Created ${username}`, actor, req);
  res.json({ ok: true });
});

app.patch("/api/users/:userId", requireManage, (req: Request, res: Response) => {
  const actor = currentUser(req)!;
  const userId = String(req.params.userId || "");
  const target = usersById.get(userId);
  if (!target) {
    res.status(404).json({ ok: false, error: "User not found" });
    return;
  }
  if (actor.role !== "admin" && target.role === "admin") {
    res.status(403).json({ ok: false, error: "Only an admin can modify an admin account" });
    return;
  }
  const body = (req.body || {}) as Record<string, unknown>;
  const role = String(body.role ?? target.role).toLowerCase();
  if (role !== "user" && role !== "admin") {
    res.status(400).json({ ok: false, error: "Invalid role" });
    return;
  }
  if (actor.role !== "admin" && role === "admin") {
    res.status(403).json({ ok: false, error: "Only an admin can promote to admin" });
    return;
  }
  if (
    actor.role !== "admin" &&
    body.can_manage_users !== undefined &&
    Boolean(body.can_manage_users) !== target.can_manage_users
  ) {
    res.status(403).json({ ok: false, error: "Only an admin can change user-management permissions" });
    return;
  }
  const enabled = body.enabled !== undefined ? Boolean(body.enabled) : target.enabled;
  if (target.id === actor.id && !enabled) {
    res.status(400).json({ ok: false, error: "You cannot disable your own account" });
    return;
  }
  target.display_name =
    (String(body.display_name ?? target.display_name).trim() || target.display_name).slice(0, 60);
  target.role = role;
  target.enabled = enabled;
  if (role === "admin") {
    target.can_control = true;
  } else if (body.can_control !== undefined) {
    target.can_control = Boolean(body.can_control);
  }
  if (actor.role === "admin" && body.can_manage_users !== undefined) {
    target.can_manage_users = Boolean(body.can_manage_users);
  }
  target.auth_version += 1;
  recordAudit("USER_UPDATED", `Updated ${target.username}`, actor, req);
  res.json({ ok: true });
});

app.post("/api/users/:userId/reset-password", requireAdmin, (req: Request, res: Response) => {
  const actor = currentUser(req)!;
  const userId = String(req.params.userId || "");
  const body = (req.body || {}) as Record<string, unknown>;
  const password = String(body.password || "");
  if (password.length < 10) {
    res.status(400).json({ ok: false, error: "Password must be at least 10 characters" });
    return;
  }
  let target = usersById.get(userId);
  if (!target) {
    for (const u of usersById.values()) {
      if (u.username.toUpperCase() === userId.toUpperCase()) {
        target = u;
        break;
      }
    }
  }
  if (!target) {
    res.status(404).json({ ok: false, error: "User not found" });
    return;
  }
  target.password_hash = generatePasswordHash(password);
  target.auth_version += 1;
  recordAudit("PASSWORD_RESET", `Reset password for ${target.username}`, actor, req);
  res.json({ ok: true, db_connected: true });
});

// Audit & login events
app.get("/api/audit", requireAdmin, (req: Request, res: Response) => {
  pruneAuditLogs();
  const parsed = Number.parseInt(String(req.query.limit || "1000"), 10);
  const limit = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), 5000) : 1000;
  res.json({ ok: true, logs: auditLogs.slice(0, limit) });
});

app.get("/api/login-events", requireAdmin, (req: Request, res: Response) => {
  pruneAuditLogs();
  const parsed = Number.parseInt(String(req.query.limit || "100"), 10);
  const limit = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), 100) : 100;
  const sinceRaw = String(req.query.since || "").trim();
  const sinceMs = sinceRaw ? Date.parse(sinceRaw) : NaN;
  const filtered = auditLogs
    .filter((item) => {
      if (!AUDIT_RETENTION_ACTIONS.has(item.action)) return false;
      if (Number.isFinite(sinceMs)) {
        return Date.parse(item.created_at) > sinceMs;
      }
      return true;
    })
    .slice(0, limit);
  const latest = filtered[0]?.created_at ?? null;
  res.json({ ok: true, logs: filtered, ...(latest ? { latest } : {}) });
});

// Devices
app.get("/api/devices", requireLogin, (_req: Request, res: Response) => {
  res.json({ ok: true, devices: devicesList, db_connected: true });
});

app.post("/api/devices", requireManage, (req: Request, res: Response) => {
  const actor = currentUser(req)!;
  const body = (req.body || {}) as Record<string, unknown>;
  const code = String(body.device_code || "").trim().toUpperCase();
  const name = String(body.name || "").trim() || code;
  const dtype = String(body.type || "ROVER").trim().toUpperCase() || "ROVER";
  const notes = String(body.notes || "").trim();
  if (code.length < 3 || name.length < 2) {
    res.status(400).json({
      ok: false,
      error: "Device ID needs 3+ characters and a device name is required",
    });
    return;
  }
  if (devicesList.some((d) => d.device_code === code)) {
    res.status(400).json({ ok: false, error: "Device ID already exists" });
    return;
  }
  devicesList.push({
    id: crypto.randomUUID(),
    device_code: code,
    name,
    type: dtype,
    enabled: true,
    notes,
    created_at: new Date().toISOString(),
  });
  recordAudit("DEVICE_CREATED", `Added ${code}`, actor, req);
  res.json({ ok: true });
});

app.post("/api/activity", requireLogin, (req: Request, res: Response) => {
  const u = currentUser(req)!;
  const body = (req.body || {}) as Record<string, unknown>;
  const action = String(body.action || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "_");
  const details = String(body.details || "").trim().slice(0, 500);
  const allowed = new Set([
    "MAP_LAYER",
    "MAP_SATELLITE",
    "MAP_CENTER",
    "MAP_FIT",
    "THEME_CHANGED",
    "PROFILE_OPENED",
    "ALERTS_OPENED",
    "DEVICES_OPENED",
    "BROWSER_ALERTS_ENABLED",
    "LOGIN_ALERTS_CLEARED",
    "CAMERA_RECORD",
    "NIGHT_MODE",
  ]);
  if (!allowed.has(action)) {
    res.status(400).json({ ok: false, error: "Invalid activity" });
    return;
  }
  recordAudit(action, details, u, req);
  res.json({ ok: true });
});

// Biometrics & detection alerts
const MAX_FACE_ENROLLMENTS = 50;
const ALERT_CATEGORIES: Record<string, string> = {
  unknown_person: "UNKNOWN PERSON",
  unknown_no_mask: "UNKNOWN PERSON WITHOUT MASK",
  spoof_suspected: "SPOOF SUSPECTED",
  model_failure: "FACE AI UNAVAILABLE",
  camera_failure: "CAMERA FAILURE",
  vehicle_detected: "VEHICLE DETECTED",
  object_detected: "OBJECT DETECTED",
};
const PERSON_ALERT_CATEGORIES = new Set(["unknown_person", "unknown_no_mask"]);
const ALERT_STATUSES = new Set([
  "UNKNOWN PERSON",
  "FACE RECOGNIZED",
  "SPOOF SUSPECTED",
  "NO MASK",
  "MASK DETECTED",
  "LIVE VEHICLE",
  "REAL-WORLD OBJECT",
  "LIVE HUMAN",
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

app.post("/api/detection-events", requireLogin, (req: Request, res: Response) => {
  const active = resolveCurrentSession(req)!;
  const body = (req.body || {}) as Record<string, unknown>;
  const eventType = String(body.type || "").trim().toUpperCase();
  if (eventType !== "PERSON_PRESENT" && eventType !== "PERSON_CLEARED") {
    res.status(400).json({ ok: false, error: "Invalid detection event" });
    return;
  }
  const now = Date.now();
  const prev = lastDetectionEvents.get(active.token);
  if (prev && prev.type === eventType && now - prev.at < 2500) {
    res.json({ ok: true, duplicate: true });
    return;
  }
  lastDetectionEvents.set(active.token, { type: eventType, at: now });
  const action = eventType === "PERSON_PRESENT" ? "PERSON_DETECTED" : "PERSON_CLEARED";
  recordAudit(
    action,
    "On-device AI person-presence transition; no image or identity data stored.",
    active.session.user,
    req
  );
  res.json({ ok: true, recorded: true });
});

// Persist AES-256-GCM encrypted biometric records across local/preview server restarts.
// All records on disk remain authenticated ciphertext (defenx-enc-v1:...) — never plaintext.
// Automated test runs stay pure in-memory when NODE_ENV=test or DEFENX_IN_MEMORY_FACE_STORE=1.
const DATA_DIR = path.resolve(__dirname, "..", "data");
const FACE_STORE_FILE = path.join(DATA_DIR, "face-enrollments.enc.json");
const FACE_KEY_FILE = path.join(DATA_DIR, ".face-key");
const PERSIST_FACE_STORE =
  process.env.NODE_ENV !== "test" && process.env.DEFENX_IN_MEMORY_FACE_STORE !== "1";

function loadOrCreateLocalFaceKey(): string {
  if (!PERSIST_FACE_STORE) return crypto.randomBytes(32).toString("hex");
  try {
    if (fs.existsSync(FACE_KEY_FILE)) {
      const existing = fs.readFileSync(FACE_KEY_FILE, "utf8").trim();
      if (keyIsValid(existing)) return existing;
    }
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    const fresh = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(FACE_KEY_FILE, fresh + "\n", { encoding: "utf8", mode: 0o600 });
    return fresh;
  } catch {
    return crypto.randomBytes(32).toString("hex");
  }
}

const LOCAL_FACE_DATA_KEY = loadOrCreateLocalFaceKey();
function getFaceDataKey(): string {
  const configured = config("FACE_DATA_KEY");
  return configured ? configured : LOCAL_FACE_DATA_KEY;
}

function saveFaceEnrollmentsToDisk(): void {
  if (!PERSIST_FACE_STORE) return;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    const rows = Array.from(faceEnrollments.values());
    const tmpFile = path.join(DATA_DIR, "face-enrollments.enc.tmp");
    fs.writeFileSync(tmpFile, JSON.stringify({ version: 1, rows }, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmpFile, FACE_STORE_FILE);
  } catch {
    // Non-fatal: in-memory Map still holds the current session's encrypted records.
  }
}

function loadFaceEnrollmentsFromDisk(): void {
  if (!PERSIST_FACE_STORE) return;
  const key = getFaceDataKey();
  if (!keyIsValid(key)) return;
  try {
    if (!fs.existsSync(FACE_STORE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(FACE_STORE_FILE, "utf8")) as {
      rows?: FaceEnrollmentRow[];
    };
    if (!Array.isArray(raw.rows)) return;
    for (const row of raw.rows) {
      if (
        !row ||
        typeof row.id !== "string" ||
        !UUID_RE.test(row.id) ||
        typeof row.blob !== "string" ||
        !row.blob.startsWith(BIOMETRIC_CIPHER_PREFIX)
      ) {
        continue;
      }
      // Verify ciphertext authenticates with the active key before loading.
      try {
        decryptAndValidateEnrollment(key, row.id, row.blob, row.created_at || new Date().toISOString());
        faceEnrollments.set(row.id, {
          id: row.id,
          blob: row.blob,
          created_at: String(row.created_at || new Date().toISOString()),
          created_by: String(row.created_by || ADMIN_USERNAME),
        });
      } catch {
        // Ignore records encrypted under a different rotated key.
      }
    }
  } catch {
    // Start empty if store file is unreadable.
  }
}
loadFaceEnrollmentsFromDisk();

app.get("/api/face-enrollments/crypto-check", requireAdmin, (_req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const key = getFaceDataKey();
  if (!keyIsValid(key)) {
    res.status(503).json({
      ok: false,
      storage: "unavailable",
      error: "FACE_DATA_KEY (32+ chars) is not configured; biometric storage is disabled.",
    });
    return;
  }
  const sample = Buffer.from("DEFENX biometric AES-GCM self-test", "utf8");
  const aad = "defenx-face-crypto-self-test:v1";
  try {
    const encrypted = encryptBiometricBytes(key, sample, aad);
    const decrypted = decryptBiometricBytes(key, encrypted, aad);
    if (!decrypted.equals(sample) || !encrypted.startsWith(BIOMETRIC_CIPHER_PREFIX)) {
      throw new BiometricCryptoError("self_test_failed");
    }
    res.json({ ok: true, algorithm: "AES-256-GCM", storage: "server-encrypted" });
  } catch {
    res.status(503).json({
      ok: false,
      storage: "unavailable",
      error: "AES-256-GCM self-test failed; biometric storage remains disabled.",
    });
  }
});

app.get("/api/face-enrollments", requireAdmin, (_req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const key = getFaceDataKey();
  if (!keyIsValid(key)) {
    res.status(503).json({
      ok: false,
      storage: "unavailable",
      error: "FACE_DATA_KEY (32+ chars) is not configured; biometric storage is disabled.",
    });
    return;
  }
  try {
    const items: Array<Record<string, unknown>> = [];
    for (const row of faceEnrollments.values()) {
      const { publicRecord } = decryptAndValidateEnrollment(key, row.id, row.blob, row.created_at);
      items.push(publicRecord as unknown as Record<string, unknown>);
    }
    res.json({ ok: true, storage: "durable-object-encrypted", enrollments: items });
  } catch {
    res.status(503).json({
      ok: false,
      storage: "unavailable",
      error: "A biometric record failed AES-GCM authentication.",
    });
  }
});

app.post("/api/face-enrollments", requireAdmin, (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const key = getFaceDataKey();
  if (!keyIsValid(key)) {
    res.status(503).json({
      ok: false,
      storage: "unavailable",
      error: "FACE_DATA_KEY (32+ chars) is not configured; biometric storage is disabled.",
    });
    return;
  }
  if (faceEnrollments.size >= MAX_FACE_ENROLLMENTS) {
    res
      .status(400)
      .json({ ok: false, error: `Enrollment limit of ${MAX_FACE_ENROLLMENTS} reached` });
    return;
  }
  const nowIso = new Date().toISOString();
  const parsed = parseEnrollmentInput((req.body || {}) as Record<string, unknown>, nowIso);
  if (!parsed.ok) {
    res.status(400).json({ ok: false, error: parsed.error });
    return;
  }
  const enrollmentId = crypto.randomUUID();
  const actor = currentUser(req)!;
  const blob = encryptEnrollmentPayload(key, enrollmentId, parsed.payload);
  faceEnrollments.set(enrollmentId, {
    id: enrollmentId,
    blob,
    created_at: nowIso,
    created_by: actor.username,
  });
  saveFaceEnrollmentsToDisk();
  wsHub?.broadcast({
    type: "face_profiles_changed",
    operation: "added",
    profile_id: enrollmentId,
  });
  recordAudit(
    "FACE_ENROLLED",
    `Enrolled registered user '${parsed.payload.name}' (id ${enrollmentId}, model ${parsed.payload.model} v${parsed.payload.enrollmentVersion}) with documented consent`,
    actor,
    req
  );
  res.json({
    ok: true,
    id: enrollmentId,
    profileId: enrollmentId,
    name: parsed.payload.name,
    model: parsed.payload.model,
    modelVersion: parsed.payload.modelVersion,
    enrollmentVersion: parsed.payload.enrollmentVersion,
    storage: "server-encrypted",
  });
});

app.put("/api/face-enrollments/:enrollmentId/sface", requireAdmin, (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const enrollmentId = String(req.params.enrollmentId || "");
  if (!UUID_RE.test(enrollmentId)) {
    res.status(404).json({ ok: false, error: "Not found" });
    return;
  }
  const key = getFaceDataKey();
  if (!keyIsValid(key)) {
    res.status(503).json({ ok: false, storage: "unavailable", error: "Encrypted storage unavailable" });
    return;
  }
  const row = faceEnrollments.get(enrollmentId);
  if (!row) {
    res.status(404).json({ ok: false, error: "Not found" });
    return;
  }
  try {
    const { payload: existing } = decryptAndValidateEnrollment(key, enrollmentId, row.blob, row.created_at);
    const nowIso = new Date().toISOString();
    const updated = updateEnrollmentSfacePayload(existing, (req.body || {}) as Record<string, unknown>, nowIso);
    if (!updated.ok) {
      res.status(400).json({ ok: false, error: updated.error });
      return;
    }
    const blob = encryptEnrollmentPayload(key, enrollmentId, updated.payload);
    faceEnrollments.set(enrollmentId, { ...row, blob });
    saveFaceEnrollmentsToDisk();
    wsHub?.broadcast({
      type: "face_profiles_changed",
      operation: "updated",
      profile_id: enrollmentId,
    });
    recordAudit(
      "FACE_SFACE_ENROLLED",
      `Added SFace (${updated.payload.sface?.model.version || "sface"}) data to '${updated.payload.name}' (id ${enrollmentId})`,
      currentUser(req)!,
      req
    );
    res.json({
      ok: true,
      id: enrollmentId,
      profileId: enrollmentId,
      model: "sface",
      modelVersion: updated.payload.sface?.model.version || null,
    });
  } catch {
    res.status(503).json({ ok: false, error: "AES-GCM decryption failed" });
  }
});

app.post("/api/face-enrollments/:enrollmentId/migrate", requireAdmin, (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const enrollmentId = String(req.params.enrollmentId || "");
  if (!UUID_RE.test(enrollmentId)) {
    res.status(404).json({ ok: false, error: "Not found" });
    return;
  }
  const key = getFaceDataKey();
  if (!keyIsValid(key)) {
    res.status(503).json({ ok: false, storage: "unavailable", error: "Encrypted storage unavailable" });
    return;
  }
  const row = faceEnrollments.get(enrollmentId);
  if (!row) {
    res.status(404).json({ ok: false, error: "Not found" });
    return;
  }
  try {
    const { payload: existing } = decryptAndValidateEnrollment(key, enrollmentId, row.blob, row.created_at);
    const nowIso = new Date().toISOString();
    const migrated = migrateEnrollmentPayload(existing, (req.body || {}) as Record<string, unknown>, nowIso);
    if (!migrated.ok) {
      res.status(400).json({
        ok: false,
        error: migrated.error,
        requiresReenrollment: Boolean(migrated.requiresReenrollment),
      });
      return;
    }
    const blob = encryptEnrollmentPayload(key, enrollmentId, migrated.payload);
    faceEnrollments.set(enrollmentId, { ...row, blob });
    saveFaceEnrollmentsToDisk();
    wsHub?.broadcast({
      type: "face_profiles_changed",
      operation: "migrated",
      profile_id: enrollmentId,
    });
    recordAudit(
      "FACE_ENROLLMENT_MIGRATED",
      `Migrated profile '${migrated.payload.name}' (id ${enrollmentId}) to ${migrated.payload.model} ${migrated.payload.modelVersion}; legacy backup preserved`,
      currentUser(req)!,
      req
    );
    res.json({
      ok: true,
      id: enrollmentId,
      profileId: enrollmentId,
      model: migrated.payload.model,
      modelVersion: migrated.payload.modelVersion,
      enrollmentVersion: migrated.payload.enrollmentVersion,
      hasLegacyBackup: Boolean(migrated.payload.legacy_backup),
    });
  } catch {
    res.status(503).json({ ok: false, error: "AES-GCM decryption failed" });
  }
});

app.post("/api/face-enrollments/:enrollmentId/rollback", requireAdmin, (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const enrollmentId = String(req.params.enrollmentId || "");
  if (!UUID_RE.test(enrollmentId)) {
    res.status(404).json({ ok: false, error: "Not found" });
    return;
  }
  const key = getFaceDataKey();
  if (!keyIsValid(key)) {
    res.status(503).json({ ok: false, storage: "unavailable", error: "Encrypted storage unavailable" });
    return;
  }
  const row = faceEnrollments.get(enrollmentId);
  if (!row) {
    res.status(404).json({ ok: false, error: "Not found" });
    return;
  }
  try {
    const { payload: existing } = decryptAndValidateEnrollment(key, enrollmentId, row.blob, row.created_at);
    const rolled = rollbackEnrollmentPayload(existing);
    if (!rolled.ok) {
      res.status(400).json({ ok: false, error: rolled.error });
      return;
    }
    const blob = encryptEnrollmentPayload(key, enrollmentId, rolled.payload);
    faceEnrollments.set(enrollmentId, { ...row, blob });
    saveFaceEnrollmentsToDisk();
    wsHub?.broadcast({
      type: "face_profiles_changed",
      operation: "rollback",
      profile_id: enrollmentId,
    });
    recordAudit(
      "FACE_ENROLLMENT_ROLLBACK",
      `Rolled back profile '${rolled.payload.name}' (id ${enrollmentId}) to legacy v1 face-api descriptors`,
      currentUser(req)!,
      req
    );
    res.json({
      ok: true,
      id: enrollmentId,
      profileId: enrollmentId,
      model: rolled.payload.model,
      enrollmentVersion: rolled.payload.enrollmentVersion,
    });
  } catch {
    res.status(503).json({ ok: false, error: "AES-GCM decryption failed" });
  }
});

app.get(
  ["/api/face-enrollments/:enrollmentId/photo", "/api/face-enrollments/:enrollmentId/photo/:photoIndex"],
  requireAdmin,
  (req: Request, res: Response) => {
    const enrollmentId = String(req.params.enrollmentId || "");
    const photoIndex = Number.parseInt(String(req.params.photoIndex || "0"), 10);
    if (!UUID_RE.test(enrollmentId)) {
      res.status(404).json({ ok: false, error: "Not found" });
      return;
    }
    const key = getFaceDataKey();
    if (!keyIsValid(key)) {
      res.status(503).json({ ok: false, error: "Encrypted storage unavailable" });
      return;
    }
    const row = faceEnrollments.get(enrollmentId);
    if (!row) {
      res.status(404).json({ ok: false, error: "Not found" });
      return;
    }
    try {
      const payloadRaw = decryptBiometricBytes(key, row.blob, faceAad(enrollmentId));
      const payload = JSON.parse(payloadRaw.toString("utf8")) as Record<string, unknown>;
      const photos = Array.isArray(payload.photos) ? payload.photos : [payload.photo];
      if (!Number.isFinite(photoIndex) || photoIndex < 0 || photoIndex >= photos.length) {
        res.status(404).json({ ok: false, error: "Not found" });
        return;
      }
      const photoB64 = validJpegB64(photos[photoIndex]);
      if (!photoB64) {
        res.status(503).json({ ok: false, error: "Biometric photo invalid" });
        return;
      }
      const photoBuf = Buffer.from(photoB64, "base64");
      res.setHeader("Cache-Control", "private, no-store, max-age=0");
      res.setHeader("Content-Disposition", "inline; filename=enrolled-reference.jpg");
      res.setHeader("Content-Type", "image/jpeg");
      res.send(photoBuf);
    } catch {
      res.status(503).json({ ok: false, error: "AES-GCM decryption failed" });
    }
  }
);

app.delete("/api/face-enrollments/:enrollmentId", requireAdmin, (req: Request, res: Response) => {
  const enrollmentId = String(req.params.enrollmentId || "");
  if (!UUID_RE.test(enrollmentId) || !faceEnrollments.has(enrollmentId)) {
    res.status(404).json({ ok: false, error: "Not found" });
    return;
  }
  faceEnrollments.delete(enrollmentId);
  saveFaceEnrollmentsToDisk();
  wsHub?.broadcast({
    type: "face_profiles_changed",
    operation: "deleted",
    profile_id: enrollmentId,
  });
  recordAudit(
    "FACE_ENROLLMENT_DELETED",
    `Deleted registered user biometric record (id ${enrollmentId})`,
    currentUser(req)!,
    req
  );
  res.json({ ok: true });
});

function cleanAlertText(val: unknown, limit = 80): string {
  return String(val || "")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ")
    .slice(0, limit);
}

app.post("/api/detection-alerts", requireLogin, (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const active = resolveCurrentSession(req)!;
  const data = (req.body || {}) as Record<string, unknown>;
  const category = String(data.category || "").trim().toLowerCase();
  if (!(category in ALERT_CATEGORIES)) {
    res.status(400).json({ ok: false, error: "Invalid alert category" });
    return;
  }
  const status = cleanAlertText(data.status, 40).toUpperCase();
  if (!ALERT_STATUSES.has(status)) {
    res.status(400).json({ ok: false, error: "Invalid detection status" });
    return;
  }
  if (data.source !== "live_camera") {
    res
      .status(400)
      .json({ ok: false, error: "Alerts may only originate from the live camera" });
    return;
  }
  if (PERSON_ALERT_CATEGORIES.has(category) && data.live_verified !== true) {
    res
      .status(400)
      .json({ ok: false, error: "Person alerts require verified live presence" });
    return;
  }
  const confidence = finiteNumber(data.confidence, null, 0, 1);
  if (confidence === null) {
    res.status(400).json({ ok: false, error: "Confidence must be between 0 and 1" });
    return;
  }
  const camera = (data.camera && typeof data.camera === "object" ? data.camera : {}) as Record<
    string,
    unknown
  >;
  let gps: Record<string, unknown> | null = null;
  if (data.gps && typeof data.gps === "object") {
    const g = data.gps as Record<string, unknown>;
    const lat = finiteNumber(g.lat, null, -90, 90);
    const lon = finiteNumber(g.lon, null, -180, 180);
    if (lat !== null && lon !== null) {
      const acc = finiteNumber(g.accuracy, null, 0, 100000);
      gps = {
        lat: Math.round(lat * 1e6) / 1e6,
        lon: Math.round(lon * 1e6) / 1e6,
        accuracy_m: acc === null ? null : Math.round(acc * 10) / 10,
      };
    }
  }
  const subject = cleanAlertText(data.subject, 80) || null;
  const record = {
    category,
    label: ALERT_CATEGORIES[category],
    status,
    mask: cleanAlertText(data.mask, 40) || null,
    confidence: Math.round(confidence * 1000) / 1000,
    subject,
    camera: {
      label: cleanAlertText(camera.label, 60) || null,
      source: cleanAlertText(camera.source, 30) || null,
    },
    gps,
    live_verified: data.live_verified === true,
  };
  const now = Date.now();
  const key = `${category}|${subject}|${status}`;
  const prev = lastDetectionAlerts.get(active.token);
  if (prev && prev.key === key && now - prev.at < 3000) {
    res.json({ ok: true, duplicate: true });
    return;
  }
  lastDetectionAlerts.set(active.token, { key, at: now });
  recordAudit("DETECTION_ALERT", JSON.stringify(record), active.session.user, req);
  res.json({ ok: true, recorded: true });
});

app.get("/api/detection-alerts", requireAdmin, (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const parsed = Number.parseInt(String(req.query.limit || "100"), 10);
  const limit = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), 5000) : 100;
  const alerts: Array<Record<string, unknown>> = [];
  for (const row of auditLogs) {
    if (row.action !== "DETECTION_ALERT") continue;
    try {
      const item = JSON.parse(row.details) as Record<string, unknown>;
      item.at = row.created_at;
      if (!item.username && row.username) item.username = row.username;
      if (!item.display_name && row.display_name) item.display_name = row.display_name;
      if (!item.role && row.role) item.role = row.role;
      if (!item.ip_address && row.ip_address) item.ip_address = row.ip_address;
      if (!item.user_agent && row.user_agent) item.user_agent = row.user_agent;
      if (!item.session_id && row.session_id) item.session_id = row.session_id;
      alerts.push(item);
      if (alerts.length >= limit) break;
    } catch {
      // skip
    }
  }
  res.json({ ok: true, persistent: true, alerts });
});

// Live telemetry, GPS, camera, RTC, commands
app.get("/api/live-sync", (req: Request, res: Response) => {
  const expected = config("LIVE_SYNC_SECRET");
  const supplied = String(req.headers["x-live-sync"] || "");
  if (!expected || !safeEqual(supplied, expected)) {
    res.status(401).json({ ok: false, error: "Unauthorized" });
    return;
  }
  const sync = snapshotWithSync("live-sync");
  res.json({ ...sync, track: track.slice(-120) });
});

app.get("/api/device-last-known", requireLogin, (_req: Request, res: Response) => {
  checkStaleDevice();
  const deviceCode = String(state.device_id || "ROVER-01");
  const loss = state.last_known_loss || lastKnownLossByDevice.get(deviceCode) || null;
  if (loss) state.last_known_loss = loss;
  res.json({
    ok: true,
    device_id: deviceCode,
    device_online: Boolean(state.device_online ?? true),
    last_seen_at: state.last_seen_at || state.updated,
    signal_lost_at: state.signal_lost_at ?? null,
    last_known_loss: loss,
  });
});

app.delete("/api/device-last-known", requireControl, (req: Request, res: Response) => {
  const body = (req.body || {}) as Record<string, unknown>;
  const deviceCode = String(body.device_id || state.device_id || "ROVER-01")
    .trim()
    .slice(0, 64);
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$/.test(deviceCode)) {
    res.status(400).json({ ok: false, error: "Invalid device_id" });
    return;
  }
  lastKnownLossByDevice.delete(deviceCode);
  state.last_known_loss = null;
  const sync = snapshotWithSync("last-known-remove");
  wsHub?.broadcast({ type: "state", telemetry: sync, source: "sync" });
  res.json({ ok: true, device_id: deviceCode });
});

app.get("/api/telemetry", requireLogin, (_req: Request, res: Response) => {
  const sync = snapshotWithSync("telemetry");
  res.json({ ...sync, track: track.slice(-120) });
});

function requireDeviceToken(req: Request, res: Response, next: NextFunction): void {
  let supplied = String(req.headers["x-rover-device-token"] || "").trim();
  if (!supplied) {
    const auth = String(req.headers.authorization || "");
    if (auth.toLowerCase().startsWith("bearer ")) supplied = auth.slice(7).trim();
  }
  if (!ROVER_DEVICE_TOKEN || !supplied || !safeEqual(supplied, ROVER_DEVICE_TOKEN)) {
    res.status(401).json({ ok: false, error: "Rover device authentication required" });
    return;
  }
  next();
}

app.get("/api/rtc/ice-config", requireLogin, async (_req: Request, res: Response) => {
  const turnKeyId = config("RTC_TURN_KEY_ID");
  const turnApiToken = config("RTC_TURN_API_TOKEN");
  if (turnKeyId && turnApiToken) {
    try {
      const resp = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(
          turnKeyId
        )}/credentials/generate-ice-servers`,
        {
          method: "POST",
          redirect: "error",
          headers: {
            Authorization: `Bearer ${turnApiToken}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({ ttl: 86400 }),
        }
      );
      if (resp.ok) {
        const turnData = (await resp.json()) as { iceServers?: Array<{ urls?: string[] }> };
        if (Array.isArray(turnData.iceServers) && turnData.iceServers.length > 0) {
          for (const srv of turnData.iceServers) {
            if (Array.isArray(srv.urls)) {
              srv.urls = srv.urls.filter((u) => !String(u).split("?")[0].endsWith(":53"));
            }
          }
          res.setHeader("Cache-Control", "no-store");
          res.json({ ok: true, iceServers: turnData.iceServers, turnEnabled: true });
          return;
        }
      }
    } catch {
      // Fall back to STUN
    }
  }
  res.setHeader("Cache-Control", "no-store");
  res.json({
    ok: true,
    iceServers: [{ urls: ["stun:stun.cloudflare.com:3478"] }],
    turnEnabled: false,
  });
});

app.get("/api/camera-config", requireLogin, (_req: Request, res: Response) => {
  res.json({
    ok: true,
    enabled: Boolean(ROVER_CAMERA_STREAM_URL),
    url: ROVER_CAMERA_STREAM_URL || null,
    type: ROVER_CAMERA_STREAM_URL ? ROVER_CAMERA_STREAM_TYPE : null,
    source: ROVER_CAMERA_STREAM_URL ? "ROVER_CAMERA" : "SIMULATION",
  });
});

app.get("/api/yolo/status", requireLogin, (_req: Request, res: Response) => {
  res.json({
    ok: true,
    configured: Boolean(config("YOLO_API_KEY").trim() && config("YOLO_API_URL").trim()),
    mode: "detection-only",
    identification: false,
  });
});

app.post("/api/device/telemetry", requireDeviceToken, (req: Request, res: Response) => {
  const data = (req.body || {}) as Record<string, unknown>;
  for (const [key, min, max] of [
    ["speed_kmh", 0, 500],
    ["heading", -720, 720],
    ["battery", 0, 100],
    ["signal", 0, 100],
    ["obstacle_cm", 0, 100_000],
  ] as const) {
    if (key in data) {
      const val = finiteNumber(data[key], null, min, max);
      if (val !== null) state[key] = val;
    }
  }
  const lat = finiteNumber(data.lat, null, -90, 90);
  const lon = finiteNumber(data.lon, null, -180, 180);
  const accuracy = finiteNumber(data.accuracy_m, null, 0, 10000);
  if (lat !== null && lon !== null) {
    state.lat = lat;
    state.lon = lon;
    state.gps_fix = true;
    if (accuracy !== null) state.gps_accuracy_m = Math.round(accuracy * 10) / 10;
    state.gps_source = "ROVER_DEVICE";
    state.gps_last_epoch = Date.now() / 1000;
    state.gps_source_id = String(data.source_id || "ROVER-01").slice(0, 120);
  }
  const sats = finiteNumber(data.gps_sats, null, 0, 64);
  if (sats !== null) state.gps_sats = Math.trunc(sats);
  if (
    "mode" in data &&
    ["MANUAL", "ASSISTED", "AUTO-DEMO"].includes(String(data.mode).toUpperCase())
  ) {
    state.mode = String(data.mode).toUpperCase();
  }
  if ("network" in data) state.network = String(data.network || "").slice(0, 80);
  if (data.ai && typeof data.ai === "object") {
    const ai = data.ai as Record<string, unknown>;
    const prevAi = state.ai as Record<string, number>;
    state.ai = {
      person: Math.max(0, Math.trunc(Number(ai.person ?? prevAi.person ?? 0) || 0)),
      vehicle: Math.max(0, Math.trunc(Number(ai.vehicle ?? prevAi.vehicle ?? 0) || 0)),
      object: Math.max(0, Math.trunc(Number(ai.object ?? prevAi.object ?? 0) || 0)),
      confidence: Math.max(
        0,
        Math.min(1, Number(ai.confidence ?? prevAi.confidence ?? 0) || 0)
      ),
    };
  }
  if (data.target && typeof data.target === "object") {
    const t = data.target as Record<string, unknown>;
    const detected = Boolean(t.detected);
    state.target = {
      detected,
      type: String(t.type || "Object").slice(0, 80),
      range_m: Math.max(0, Number(t.range_m || 0) || 0),
      speed_kmh: Math.max(0, Number(t.speed_kmh || 0) || 0),
      heading: ((Number(t.heading || 0) || 0) % 360 + 360) % 360,
      direction: String(t.direction || "N").slice(0, 12),
      size_m: Math.max(0, Number(t.size_m || 0) || 0),
      confidence: Math.max(0, Math.min(1, Number(t.confidence || 0) || 0)),
      lat: lat !== null ? lat : state.lat,
      lon: lon !== null ? lon : state.lon,
    };
    state.target_source = "ROVER_DEVICE";
    state.alert = detected ? "TARGET_DETECTED" : null;
  }
  if (typeof data.camera === "boolean") {
    state.camera = data.camera;
    state.camera_source = "ROVER_DEVICE";
  }
  const nowIso = new Date().toISOString();
  state.updated = nowIso;
  state.last_seen_at = nowIso;
  state.device_online = true;
  state.signal_lost_at = null;
  addTrack();
  const sync = snapshotWithSync("rover-device");
  wsHub?.broadcast({ type: "state", telemetry: sync, source: "sync" });
  res.json({ ok: true, telemetry: sync });
});

app.post("/api/telemetry", requireControl, (req: Request, res: Response) => {
  const data = (req.body || {}) as Record<string, unknown>;
  const numericBounds: Array<[string, number, number]> = [
    ["lat", -90, 90],
    ["lon", -180, 180],
    ["speed_kmh", 0, 500],
    ["heading", -720, 720],
    ["battery", 0, 100],
    ["signal", 0, 100],
    ["gps_sats", 0, 64],
    ["obstacle_cm", 0, 100_000],
  ];
  for (const [key, min, max] of numericBounds) {
    if (key in data) {
      const val = finiteNumber(data[key], null, min, max);
      if (val === null) {
        res.status(400).json({ ok: false, error: `Invalid telemetry field: ${key}` });
        return;
      }
      state[key] = key === "gps_sats" ? Math.trunc(val) : val;
    }
  }
  if ("mode" in data) {
    const mode = String(data.mode || "").toUpperCase();
    if (!["MANUAL", "ASSISTED", "AUTO-DEMO"].includes(mode)) {
      res.status(400).json({ ok: false, error: "Invalid telemetry field: mode" });
      return;
    }
    state.mode = mode;
  }
  if ("network" in data) {
    state.network = String(data.network || "").slice(0, 80);
  }
  if ("gps_fix" in data) {
    if (typeof data.gps_fix !== "boolean") {
      res.status(400).json({ ok: false, error: "Invalid telemetry field: gps_fix" });
      return;
    }
    state.gps_fix = data.gps_fix;
  }
  if (data.ai !== undefined) {
    if (!data.ai || typeof data.ai !== "object" || Array.isArray(data.ai)) {
      res.status(400).json({ ok: false, error: "Invalid telemetry field: ai" });
      return;
    }
    const ai = data.ai as Record<string, unknown>;
    const prevAi = state.ai as Record<string, number>;
    const person = ai.person !== undefined ? finiteNumber(ai.person, null, 0, 1000) : prevAi.person ?? 0;
    const vehicle = ai.vehicle !== undefined ? finiteNumber(ai.vehicle, null, 0, 1000) : prevAi.vehicle ?? 0;
    const object = ai.object !== undefined ? finiteNumber(ai.object, null, 0, 1000) : prevAi.object ?? 0;
    const confidence = ai.confidence !== undefined ? finiteNumber(ai.confidence, null, 0, 1) : prevAi.confidence ?? 0;
    if (person === null || vehicle === null || object === null || confidence === null) {
      res.status(400).json({ ok: false, error: "Invalid telemetry AI values" });
      return;
    }
    state.ai = {
      person: Math.trunc(person),
      vehicle: Math.trunc(vehicle),
      object: Math.trunc(object),
      confidence,
    };
  }
  const nowIso = new Date().toISOString();
  state.updated = nowIso;
  state.last_seen_at = nowIso;
  state.device_online = true;
  state.signal_lost_at = null;
  addTrack();
  const sync = snapshotWithSync("telemetry");
  wsHub?.broadcast({ type: "state", telemetry: sync, source: "sync" });
  res.json({ ok: true, telemetry: sync });
});

app.post("/api/gps", requireLogin, (req: Request, res: Response) => {
  const data = (req.body || {}) as Record<string, unknown>;
  const lat = Number(data.lat);
  const lon = Number(data.lon);
  const accuracy = Number(data.accuracy_m ?? 9999);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    res.status(400).json({ ok: false, error: "Invalid GPS coordinates" });
    return;
  }
  if (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 10000) {
    res.status(400).json({ ok: false, error: "Invalid GPS accuracy" });
    return;
  }
  const sourceId = String(data.source_id || "").trim().slice(0, 120);
  if (!sourceId) {
    res.status(400).json({ ok: false, error: "GPS source ID is required" });
    return;
  }
  const now = Date.now() / 1000;
  const activeSource = String(state.gps_source_id || "");
  const activeKind = String(state.gps_source || "");
  const lastEpoch = Number(state.gps_last_epoch || 0);
  if (activeKind === "ROVER_DEVICE" && now - lastEpoch < 30) {
    res.status(409).json({
      ok: false,
      error: "Rover device GPS is active",
      gps_source: "ROVER_DEVICE",
    });
    return;
  }
  if (activeSource && activeSource !== sourceId && now - lastEpoch < 20) {
    res.status(409).json({
      ok: false,
      error: "Another live GPS source is active",
      gps_source: "LIVE_GPS",
    });
    return;
  }
  state.lat = lat;
  state.lon = lon;
  state.gps_fix = true;
  state.gps_accuracy_m = Math.round(accuracy * 10) / 10;
  state.gps_source = "LIVE_GPS";
  state.gps_last_epoch = now;
  state.gps_source_id = sourceId;
  const sats = finiteNumber(data.gps_sats, null, 0, 64);
  if (sats !== null) state.gps_sats = Math.trunc(sats);
  const nowIso = new Date().toISOString();
  state.updated = nowIso;
  state.last_seen_at = nowIso;
  state.device_online = true;
  state.signal_lost_at = null;
  addTrack();
  const sync = snapshotWithSync("gps");
  wsHub?.broadcast({ type: "state", telemetry: sync, source: "sync" });
  res.json({
    ok: true,
    telemetry: sync,
    gps_source: "LIVE_GPS",
    accuracy_m: state.gps_accuracy_m,
  });
});

function executeOperatorCommand(
  username: string,
  action: "command" | "mode",
  value: string,
  userObj: FleetUser | null = null,
  req?: Request
): { ok: boolean; status: number; error?: string; telemetry?: Record<string, unknown> } {
  if (action === "command") {
    const allowed = new Set([
      "FORWARD",
      "REVERSE",
      "LEFT",
      "RIGHT",
      "STOP",
      "PAN_LEFT",
      "PAN_RIGHT",
      "TILT_UP",
      "TILT_DOWN",
    ]);
    if (!allowed.has(value)) {
      return { ok: false, status: 400, error: "Invalid command" };
    }
    state.last_command = value;
    if (value === "STOP") state.speed_kmh = 0;
    state.updated = new Date().toISOString();
    const sync = snapshotWithSync(`command:${username}:${value}`);
    recordAudit("COMMAND", value, userObj, req);
    return { ok: true, status: 200, telemetry: sync };
  }

  if (!["MANUAL", "ASSISTED", "AUTO-DEMO"].includes(value)) {
    return { ok: false, status: 400, error: "Invalid mode" };
  }
  state.mode = value;
  state.updated = new Date().toISOString();
  const sync = snapshotWithSync(`mode:${username}:${value}`);
  recordAudit("MODE_CHANGE", value, userObj, req);
  return { ok: true, status: 200, telemetry: sync };
}

app.post("/api/command", requireControl, (req: Request, res: Response) => {
  const u = currentUser(req)!;
  const cmd = String((req.body as Record<string, unknown> | undefined)?.command || "STOP").toUpperCase();
  const result = executeOperatorCommand(u.username, "command", cmd, u, req);
  if (!result.ok) {
    res.status(result.status).json({ ok: false, error: result.error });
    return;
  }
  wsHub?.broadcast({ type: "state", telemetry: result.telemetry, source: "sync" });
  wsHub?.broadcast({ type: "camera-command", command: cmd, source: "instant" });
  res.json({ ok: true, command: cmd, telemetry: result.telemetry });
});

app.post("/api/mode", requireControl, (req: Request, res: Response) => {
  const u = currentUser(req)!;
  const modeName = String((req.body as Record<string, unknown> | undefined)?.mode || "MANUAL").toUpperCase();
  const result = executeOperatorCommand(u.username, "mode", modeName, u, req);
  if (!result.ok) {
    res.status(result.status).json({ ok: false, error: result.error });
    return;
  }
  wsHub?.broadcast({ type: "state", telemetry: result.telemetry, source: "sync" });
  res.json({ ok: true, mode: modeName, telemetry: result.telemetry });
});

app.post("/api/simulate", requireControl, (req: Request, res: Response) => {
  const u = currentUser(req)!;
  const nowSec = Date.now() / 1000;
  if (nowSec - Number(state.real_device_epoch || 0) < DEVICE_OFFLINE_AFTER_SECONDS + 10) {
    res.json({ ok: true, telemetry: { ...state }, simulation: "suppressed-live-device" });
    return;
  }
  const ang = (((nowSec * 8) % 360) * Math.PI) / 180;
  const gpsLiveFresh =
    ["LIVE_GPS", "ROVER_DEVICE"].includes(String(state.gps_source || "")) &&
    nowSec - Number(state.gps_last_epoch || 0) < 30;
  if (!gpsLiveFresh) {
    state.lat = 12.9716 + 0.0022 * Math.sin(ang);
    state.lon = 77.5946 + 0.0028 * Math.cos(ang);
    state.gps_fix = false;
    state.gps_source = "SIMULATION";
    state.gps_accuracy_m = null;
    state.camera_source = "SIMULATION";
    state.target_source = "SIMULATION";
  }
  state.speed_kmh = 3.5;
  state.heading = ((ang * 180) / Math.PI + 90) % 360;
  state.signal = Math.trunc(65 + 25 * (0.5 + 0.5 * Math.sin(ang * 2)));
  state.battery = Math.max(20, 78 - Math.trunc((nowSec / 20) % 35));
  state.obstacle_cm = Math.trunc(80 + 70 * (0.5 + 0.5 * Math.cos(ang * 3)));

  const eventSlot = Math.trunc(nowSec / 12) % 4;
  const detected = eventSlot === 1;
  const targetBearing = ((ang * 180) / Math.PI + 42) % 360;
  const targetRange = detected
    ? Math.trunc(680 + 170 * (0.5 + 0.5 * Math.sin(ang * 1.7)))
    : 0;
  const targetSpeed = detected
    ? Math.round((12 + 9 * (0.5 + 0.5 * Math.cos(ang * 1.3))) * 10) / 10
    : 0.0;
  const targetLat = detected
    ? Number(state.lat) + 0.0058 + 0.0007 * Math.sin(ang * 1.4)
    : state.lat;
  const targetLon = detected
    ? Number(state.lon) + 0.0062 + 0.0007 * Math.cos(ang * 1.4)
    : state.lon;
  const targetConf = detected
    ? Math.round((0.91 + 0.07 * (0.5 + 0.5 * Math.sin(ang * 2.1))) * 1000) / 1000
    : 0.0;
  const targetType = Math.trunc(nowSec / 24) % 2 === 0 ? "Person" : "Object";
  const dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  const targetDirection = detected ? dirs[Math.round(targetBearing / 45) % 8] : "N";

  state.target = {
    detected,
    type: detected ? targetType : "Object",
    range_m: targetRange,
    speed_kmh: targetSpeed,
    heading: detected ? targetBearing : 0,
    direction: targetDirection,
    size_m: detected ? (targetType === "Person" ? 1.7 : 1.0) : 0.0,
    confidence: targetConf,
    lat: targetLat,
    lon: targetLon,
  };
  state.ai = {
    person: detected && targetType === "Person" ? 1 : 0,
    vehicle: 0,
    object: detected && targetType === "Object" ? 1 : 0,
    confidence: targetConf,
  };
  state.temp_c = Math.trunc(31 + 2 * (0.5 + 0.5 * Math.sin(ang * 0.8)));
  state.storage_pct = Math.max(60, 72 - Math.trunc((nowSec / 180) % 12));
  state.alert = detected ? "TARGET_DETECTED" : null;
  const nowIso = new Date().toISOString();
  state.updated = nowIso;
  state.last_seen_at = nowIso;
  state.device_online = true;
  state.signal_lost_at = null;
  addTrack();

  const sync = snapshotWithSync(`simulation:${u.username}`);
  res.json({ ok: true, telemetry: sync });
});

let wsHub: RealtimeWsHub | null = null;

const fleet = registerFleet(app, {
  config,
  requireLogin,
  requireAdmin,
  currentUser,
  audit: (action, details, user, req) => recordAudit(action, details, user, req),
  clientIp,
  state,
  addTrack,
  broadcastState: (source) => {
    const sync = snapshotWithSync(source);
    wsHub?.broadcast({ type: "state", telemetry: sync, source: "sync" });
  },
});

// JSON 404 for unmatched API routes
app.use("/api", (_req: Request, res: Response) => {
  res.status(404).json({ ok: false, error: "Not found" });
});

const server = http.createServer(app);
wsHub = new RealtimeWsHub(server, {
  validateSessionCookie: (cookieHeader) => {
    const res = getSessionFromCookieHeader(cookieHeader);
    if (!res) return { valid: false };
    const stored = res.session.auth_source === "database" ? usersById.get(res.session.user.id) : undefined;
    if (stored && (!stored.enabled || stored.auth_version !== res.session.auth_version)) {
      return { valid: false };
    }
    const activeUser = stored || res.session.user;
    return {
      valid: true,
      token: res.token,
      username: activeUser.username,
      role: activeUser.role,
      can_control: activeUser.can_control,
    };
  },
  isSessionTokenValid,
  fleetStore: fleet.store,
  executeDeviceSignedRequest: fleet.executeDeviceSignedRequest,
  executeOperatorCommand: (username, action, value, role = "user", canControl = true) => {
    const matched = Array.from(usersById.values()).find(
      (u) => u.username.toUpperCase() === String(username || "").toUpperCase()
    );
    const effectiveRole = matched ? matched.role : role;
    const effectiveCanControl = matched ? matched.can_control : canControl;
    if (effectiveRole !== "admin" && !effectiveCanControl) {
      return { ok: false, status: 403, error: "Rover-control permission required" };
    }
    const userObj: FleetUser = matched
      ? {
          id: matched.id,
          username: matched.username,
          display_name: matched.display_name,
          role: matched.role,
          enabled: matched.enabled,
          can_control: matched.can_control,
          can_manage_users: matched.can_manage_users,
        }
      : {
          id: "ws-operator",
          username,
          display_name: username,
          role: effectiveRole,
          enabled: true,
          can_control: effectiveCanControl,
          can_manage_users: effectiveRole === "admin",
        };
    return executeOperatorCommand(username, action, value, userObj);
  },
  getStateSnapshot: () => snapshotWithSync("initial"),
});

const PORT = Number.parseInt(config("PORT", "3000"), 10) || 3000;
const HOST = config("HOST", "0.0.0.0") || "0.0.0.0";

server.listen(PORT, HOST, () => {
  console.log(`DEFENX server listening on http://${HOST}:${PORT}`);
});
