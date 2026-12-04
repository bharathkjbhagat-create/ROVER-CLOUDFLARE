import crypto from "node:crypto";
import type { Express, Request, Response, NextFunction } from "express";
import { safeEqual } from "./crypto.js";

export const SIM_DEVICE_ID = "SIM-ROVER";
export const DEVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,31}$/;
export const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const ROLES = ["rover", "phone", "sensor", "camera"] as const;
export const MOVEMENT_COMMANDS = ["FORWARD", "REVERSE", "LEFT", "RIGHT"] as const;
export const COMMANDS = [
  ...MOVEMENT_COMMANDS,
  "STOP",
  "EMERGENCY_STOP",
  "RESET_ESTOP",
  "RETURN_TO_BASE",
  "CANCEL_RETURN",
] as const;
export const ALWAYS_ALLOWED = ["STOP", "EMERGENCY_STOP", "CANCEL_RETURN"] as const;
export const ADMIN_ONLY_COMMANDS = ["RESET_ESTOP", "RETURN_TO_BASE"] as const;

export const MAX_SKEW_SECONDS = 60;
export const NONCE_TTL_SECONDS = 180;
export const OFFLINE_AFTER_SECONDS = 8;
export const MOVE_FRESH_SECONDS = 4;
export const MOVEMENT_TTL_MS = 1500;
export const SAFE_TTL_MS = 300_000;
export const RTB_TTL_MS = 30_000;
export const RTB_ACTIVE_STATES = [
  "RTB_PRECHECK",
  "RTB_NAVIGATE",
  "RTB_AVOID",
  "RTB_VERIFY_DOCK",
];
export const MIN_FORWARD_CM = 40;
export const MIN_BATTERY_MOVE = 15;
export const MIN_BATTERY_RTB = 25;
export const MAX_GPS_ACCURACY_M = 15.0;
export const MAX_GPS_AGE_MS = 3000;
export const MAX_EVENTS_PER_BATCH = 50;
export const MAX_BODY_BYTES = 32 * 1024;

export class FleetError extends Error {
  status: number;
  extra: Record<string, unknown>;

  constructor(status: number, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export function masterOk(master: string | undefined | null): boolean {
  return Boolean(master && String(master).length >= 32);
}

export function deriveDeviceSecret(master: string, deviceId: string, keyVersion = 1): string {
  const msg = `defenx-device-v${Math.trunc(keyVersion)}:${deviceId}`;
  return crypto.createHmac("sha256", String(master)).update(msg, "utf8").digest("hex");
}

export function bodyHash(body: Buffer): string {
  return crypto.createHash("sha256").update(body).digest("hex");
}

export function requestCanonical(
  method: string,
  path: string,
  deviceId: string,
  ts: string,
  nonce: string,
  body: Buffer
): string {
  return [method.toUpperCase(), path, deviceId, String(ts), nonce, bodyHash(body)].join("\n");
}

export function signRequest(
  secret: string,
  method: string,
  path: string,
  deviceId: string,
  ts: string,
  nonce: string,
  body: Buffer
): string {
  return crypto
    .createHmac("sha256", secret)
    .update(requestCanonical(method, path, deviceId, ts, nonce, body), "utf8")
    .digest("hex");
}

export function signResponse(
  secret: string,
  deviceId: string,
  nonce: string,
  body: Buffer
): string {
  const msg = ["RESP", deviceId, nonce, bodyHash(body)].join("\n");
  return crypto.createHmac("sha256", secret).update(msg, "utf8").digest("hex");
}

function finite(
  value: unknown,
  lo: number | null = null,
  hi: number | null = null,
  fallback: number | null = null
): number | null {
  if (typeof value === "boolean" || value === null || value === undefined || value === "") {
    return fallback;
  }
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  if (lo !== null && n < lo) return fallback;
  if (hi !== null && n > hi) return fallback;
  return n;
}

export interface DeviceRecord {
  id: string;
  name: string;
  role: string;
  key_version: number;
  revoked: boolean;
  created_at: number;
  created_by: string;
  rotated_at?: number;
  rotated_by?: string;
  revoked_at?: number;
  revoked_by?: string;
}

export interface WsTicket {
  device_id: string;
  key_version: number;
  expires_at: number;
}

export class MemoryFleetStore {
  private kv = new Map<string, unknown>();
  private nonces = new Map<string, number>();
  private queues = new Map<string, Array<Record<string, unknown>>>();
  private events = new Map<string, Record<string, unknown>>();
  private eventIds = new Set<string>();
  private wsTickets = new Map<string, WsTicket>();

  private clone<T>(val: T): T {
    return JSON.parse(JSON.stringify(val)) as T;
  }

  get<T = unknown>(key: string): T | null {
    const val = this.kv.get(key);
    return val === undefined ? null : this.clone(val as T);
  }

  put(key: string, value: unknown): void {
    this.kv.set(key, this.clone(value));
  }

  delete(key: string): void {
    this.kv.delete(key);
  }

  listPrefix<T = unknown>(prefix: string, limit = 200): Array<[string, T]> {
    const keys = Array.from(this.kv.keys())
      .filter((k) => k.startsWith(prefix))
      .sort()
      .slice(0, limit);
    return keys.map((k) => [k, this.clone(this.kv.get(k) as T)]);
  }

  claimNonce(key: string, ttlSeconds: number): boolean {
    const now = Date.now() / 1000;
    if (this.nonces.size > 4096) {
      for (const [k, exp] of this.nonces.entries()) {
        if (exp <= now) this.nonces.delete(k);
      }
    }
    const existing = this.nonces.get(key);
    if (existing !== undefined && existing > now) {
      return false;
    }
    this.nonces.set(key, now + ttlSeconds);
    return true;
  }

  issueWsTicket(ticketHash: string, deviceId: string, keyVersion: number, expiresAt: number): void {
    const now = Math.floor(Date.now() / 1000);
    if (this.wsTickets.size > 1024) {
      for (const [h, t] of this.wsTickets.entries()) {
        if (t.expires_at <= now) this.wsTickets.delete(h);
      }
    }
    this.wsTickets.set(ticketHash, {
      device_id: deviceId,
      key_version: keyVersion,
      expires_at: expiresAt,
    });
  }

  consumeWsTicket(ticketHash: string): WsTicket | null {
    const ticket = this.wsTickets.get(ticketHash);
    this.wsTickets.delete(ticketHash);
    if (!ticket) return null;
    const now = Math.floor(Date.now() / 1000);
    if (ticket.expires_at <= now) return null;
    return ticket;
  }

  queuePush(deviceId: string, cmd: Record<string, unknown>, cap = 50): void {
    const q = this.queues.get(deviceId) || [];
    q.push(this.clone(cmd));
    if (q.length > cap) q.splice(0, q.length - cap);
    this.queues.set(deviceId, q);
  }

  queuePending(deviceId: string, now: number): Array<Record<string, unknown>> {
    const q = this.queues.get(deviceId) || [];
    const out: Array<Record<string, unknown>> = [];
    for (const c of q) {
      if (c.status === "pending") {
        if (Number(c.expires_at) <= now) {
          c.status = "expired";
          continue;
        }
        c.deliveries = Number(c.deliveries || 0) + 1;
        out.push(this.clone(c));
      }
    }
    return out;
  }

  queueCancelPending(deviceId: string, now: number, reason: string, keep: string[] = []): number {
    const q = this.queues.get(deviceId) || [];
    let n = 0;
    for (const c of q) {
      if (c.status === "pending" && !keep.includes(String(c.command))) {
        c.status = "superseded";
        c.detail = reason;
        c.acked_at = now;
        n += 1;
      }
    }
    return n;
  }

  queueAck(
    deviceId: string,
    cmdId: string,
    status: string,
    detail: string,
    now: number
  ): Record<string, unknown> | null {
    const q = this.queues.get(deviceId) || [];
    for (const c of q) {
      if (c.id === cmdId) {
        if (c.status === "pending" || c.status === "expired") {
          c.status = status;
          c.detail = detail;
          c.acked_at = now;
        }
        return this.clone(c);
      }
    }
    return null;
  }

  queueList(deviceId: string, limit = 30): Array<Record<string, unknown>> {
    const q = this.queues.get(deviceId) || [];
    return this.clone(q.slice(-limit));
  }

  eventsAppend(
    deviceId: string,
    events: Array<Record<string, unknown>>
  ): { accepted: string[]; duplicates: string[] } {
    const accepted: string[] = [];
    const duplicates: string[] = [];
    for (const ev of events) {
      const eid = String(ev.id);
      const dedupe = `${deviceId}:${eid}`;
      if (this.eventIds.has(dedupe)) {
        duplicates.push(eid);
        continue;
      }
      this.eventIds.add(dedupe);
      const tsMs = Math.trunc(Number(ev.received_at) * 1000)
        .toString()
        .padStart(15, "0");
      const key = `${tsMs}:${dedupe}`;
      this.events.set(key, this.clone(ev));
      accepted.push(eid);
    }
    if (this.events.size > 5000) {
      const sorted = Array.from(this.events.keys()).sort().slice(0, 500);
      for (const k of sorted) this.events.delete(k);
    }
    return { accepted, duplicates };
  }

  eventsList(
    limit = 100,
    deviceId: string | null = null,
    since: number | null = null
  ): Array<Record<string, unknown>> {
    const keys = Array.from(this.events.keys()).sort().reverse();
    const out: Array<Record<string, unknown>> = [];
    for (const k of keys) {
      const ev = this.events.get(k)!;
      if (deviceId && ev.device_id !== deviceId) continue;
      if (since !== null && Number(ev.received_at) <= since) continue;
      out.push(this.clone(ev));
      if (out.length >= limit) break;
    }
    return out;
  }
}

export function validateDeviceId(deviceId: unknown): string {
  if (typeof deviceId !== "string" || !DEVICE_ID_RE.test(deviceId)) {
    throw new FleetError(400, "Device ID must be 3-32 characters: letters, digits, '_' or '-'");
  }
  return deviceId;
}

function cleanDistance(obj: unknown): { cm: number | null; valid: boolean; age_ms?: number } | null {
  if (!obj || typeof obj !== "object") return null;
  const rec = obj as Record<string, unknown>;
  const cm = finite(rec.cm, 0, 100_000);
  const valid = Boolean(rec.valid) && cm !== null && cm >= 2 && cm <= 600;
  const out: { cm: number | null; valid: boolean; age_ms?: number } = {
    cm: cm !== null ? Math.round(cm * 10) / 10 : null,
    valid,
  };
  const age = finite(rec.age_ms, 0, 3_600_000);
  if (age !== null) out.age_ms = Math.trunc(age);
  return out;
}

export function validateStatus(_role: string, data: unknown): Record<string, unknown> {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new FleetError(400, "Status must be a JSON object");
  }
  const d = data as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const lat = finite(d.lat, -90, 90);
  const lon = finite(d.lon, -180, 180);
  if (lat !== null && lon !== null && !(lat === 0 && lon === 0)) {
    out.lat = lat;
    out.lon = lon;
  }
  out.gps_fix = typeof d.gps_fix === "boolean" ? d.gps_fix : false;
  if (!("lat" in out)) out.gps_fix = false;

  const numericBounds: Array<[string, number, number]> = [
    ["accuracy_m", 0, 10_000],
    ["speed_kmh", 0, 500],
    ["heading", -720, 720],
    ["battery", 0, 100],
    ["signal", 0, 100],
    ["gps_age_ms", 0, 86_400_000],
    ["hdop", 0, 100],
    ["uptime_s", 0, 10 ** 9],
    ["temp_c", -60, 150],
  ];
  for (const [key, lo, hi] of numericBounds) {
    const v = finite(d[key], lo, hi);
    if (v !== null) out[key] = v;
  }
  const sats = finite(d.gps_sats, 0, 64);
  if (sats !== null) out.gps_sats = Math.trunc(sats);

  for (const key of ["camera", "estop", "offline_autonomy", "motors_enabled", "sim"]) {
    if (typeof d[key] === "boolean") out[key] = d[key];
  }
  const stringLens: Array<[string, number]> = [
    ["fsm", 32],
    ["fsm_reason", 64],
    ["mode", 24],
    ["network", 40],
    ["fw", 40],
    ["boot_id", 32],
    ["link", 32],
  ];
  for (const [key, maxlen] of stringLens) {
    if (typeof d[key] === "string") {
      out[key] = (d[key] as string).replace(/[^\w .:/@+-]/g, "").slice(0, maxlen);
    }
  }
  if (d.obstacle && typeof d.obstacle === "object") {
    const obsObj = d.obstacle as Record<string, unknown>;
    const obstacle: Record<string, unknown> = {};
    for (const name of ["front", "left", "right", "rear"]) {
      const cleaned = cleanDistance(obsObj[name]);
      if (cleaned) obstacle[name] = cleaned;
    }
    if (Object.keys(obstacle).length > 0) out.obstacle = obstacle;
  }
  if (d.caps && typeof d.caps === "object") {
    const capsIn = d.caps as Record<string, unknown>;
    const caps: Record<string, boolean> = {};
    for (const k of [
      "autonomous_navigation",
      "obstacle_avoidance",
      "obstacle_sensor_healthy",
      "safety_controller_healthy",
      "camera_healthy",
      "gps_module",
      "motors",
    ]) {
      if (typeof capsIn[k] === "boolean") caps[k] = capsIn[k] as boolean;
    }
    out.caps = caps;
  }
  if (d.rtb && typeof d.rtb === "object") {
    const rtb = d.rtb as Record<string, unknown>;
    out.rtb = {
      state: String(rtb.state || "IDLE").slice(0, 24),
      request_id: String(rtb.request_id || "").slice(0, 40),
      reason: String(rtb.reason || "").slice(0, 64),
      distance_m: finite(rtb.distance_m, 0, 10 ** 7),
      arrived: rtb.arrived === true,
    };
  }
  const pending = finite(d.pending_events, 0, 10 ** 6);
  if (pending !== null) out.pending_events = Math.trunc(pending);
  const seq = finite(d.seq, 0, 10 ** 12);
  if (seq !== null) out.seq = Math.trunc(seq);

  return out;
}

export function validateEvent(raw: unknown, now: number): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new FleetError(400, "Event must be an object");
  }
  const r = raw as Record<string, unknown>;
  const eid = r.id;
  if (typeof eid !== "string" || !/^[A-Za-z0-9._:-]{6,64}$/.test(eid)) {
    throw new FleetError(400, "Event id must be 6-64 safe characters");
  }
  const etype = String(r.type || "");
  if (!/^[a-z0-9_]{2,32}$/.test(etype)) {
    throw new FleetError(400, "Invalid event type");
  }
  const t = finite(r.t, 0, now + 86400);
  const severity =
    r.severity === "info" || r.severity === "warn" || r.severity === "critical"
      ? r.severity
      : "info";
  const ev: Record<string, unknown> = {
    id: eid,
    type: etype,
    severity,
    t,
    message: String(r.message || "").slice(0, 200),
    offline: r.offline === true,
  };
  if (r.data && typeof r.data === "object" && !Array.isArray(r.data)) {
    const encoded = JSON.stringify(r.data);
    if (encoded.length > 6000) {
      throw new FleetError(400, "Event data too large");
    }
    ev.data = r.data;
  }
  if (etype === "gps_track") {
    const pts: Array<Record<string, unknown>> = [];
    const rawPts = (r.data as { points?: unknown[] } | undefined)?.points;
    if (Array.isArray(rawPts)) {
      for (const p of rawPts.slice(0, 100)) {
        if (!p || typeof p !== "object") continue;
        const pr = p as Record<string, unknown>;
        const la = finite(pr.lat, -90, 90);
        const lo = finite(pr.lon, -180, 180);
        const tt = finite(pr.t, 0);
        if (la !== null && lo !== null && tt !== null) {
          pts.push({ t: tt, lat: la, lon: lo, acc: finite(pr.acc, 0, 10000) });
        }
      }
    }
    ev.data = { points: pts };
  }
  return ev;
}

export class FleetService {
  store: MemoryFleetStore;
  master: string;
  offlineAfter: number;
  primaryRover: string;

  constructor(
    store: MemoryFleetStore,
    masterSecret: string,
    offlineAfter = OFFLINE_AFTER_SECONDS,
    primaryRover = "ROVER-01"
  ) {
    this.store = store;
    this.master = masterSecret;
    this.offlineAfter = offlineAfter;
    this.primaryRover = primaryRover;
  }

  get enabled(): boolean {
    return masterOk(this.master);
  }

  private clock(): number {
    return Date.now() / 1000;
  }

  private requireEnabled(): void {
    if (!this.enabled) {
      throw new FleetError(
        503,
        "Fleet service is not configured (FLEET_MASTER_SECRET missing or too short)"
      );
    }
  }

  registerDevice(
    deviceId: string,
    name: unknown,
    role: string,
    actor: string
  ): { rec: DeviceRecord; secret: string } {
    this.requireEnabled();
    validateDeviceId(deviceId);
    if (!(ROLES as readonly string[]).includes(role)) {
      throw new FleetError(400, "Role must be one of: " + ROLES.join(", "));
    }
    const existing = this.store.get<DeviceRecord>(`dev:${deviceId}`);
    if (existing && !existing.revoked) {
      throw new FleetError(409, "Device already registered; rotate its key instead");
    }
    const version = (existing?.key_version || 0) + 1;
    const rec: DeviceRecord = {
      id: deviceId,
      name: String(name || deviceId).slice(0, 60),
      role,
      key_version: version,
      revoked: false,
      created_at: this.clock(),
      created_by: String(actor).slice(0, 64),
    };
    this.store.put(`dev:${deviceId}`, rec);
    return { rec, secret: deriveDeviceSecret(this.master, deviceId, version) };
  }

  rotateDevice(deviceId: string, actor: string): { rec: DeviceRecord; secret: string } {
    this.requireEnabled();
    const rec = this.store.get<DeviceRecord>(`dev:${deviceId}`);
    if (!rec || rec.revoked) {
      throw new FleetError(404, "Unknown device");
    }
    rec.key_version = Math.trunc(rec.key_version) + 1;
    rec.rotated_at = this.clock();
    rec.rotated_by = String(actor).slice(0, 64);
    this.store.put(`dev:${deviceId}`, rec);
    return { rec, secret: deriveDeviceSecret(this.master, deviceId, rec.key_version) };
  }

  revokeDevice(deviceId: string, actor: string): DeviceRecord {
    const rec = this.store.get<DeviceRecord>(`dev:${deviceId}`);
    if (!rec) {
      throw new FleetError(404, "Unknown device");
    }
    rec.revoked = true;
    rec.revoked_at = this.clock();
    rec.revoked_by = String(actor).slice(0, 64);
    this.store.put(`dev:${deviceId}`, rec);
    this.store.queueCancelPending(deviceId, this.clock(), "device revoked");
    return rec;
  }

  authenticate(
    method: string,
    path: string,
    headers: Record<string, string | string[] | undefined>,
    body: Buffer
  ): { rec: DeviceRecord; secret: string; nonce: string } {
    this.requireEnabled();
    if (body.length > MAX_BODY_BYTES) {
      throw new FleetError(413, "Request too large");
    }
    const h = (name: string): string => {
      const val = headers[name.toLowerCase()];
      return Array.isArray(val) ? String(val[0] || "") : String(val || "");
    };
    const deviceId = h("x-device-id");
    const ts = h("x-timestamp");
    const nonce = h("x-nonce");
    const sig = h("x-signature");
    if (
      !DEVICE_ID_RE.test(deviceId) ||
      !NONCE_RE.test(nonce) ||
      !sig ||
      sig.length !== 64
    ) {
      throw new FleetError(401, "Device authentication required");
    }
    const rec = this.store.get<DeviceRecord>(`dev:${deviceId}`);
    if (!rec || rec.revoked) {
      throw new FleetError(401, "Device authentication required");
    }
    const secret = deriveDeviceSecret(this.master, deviceId, rec.key_version);
    const expected = signRequest(secret, method, path, deviceId, ts, nonce, body);
    if (!safeEqual(expected, sig.toLowerCase())) {
      throw new FleetError(401, "Device authentication required");
    }
    const tsNum = Number(ts);
    if (!Number.isFinite(tsNum)) {
      throw new FleetError(401, "Device authentication required");
    }
    const now = this.clock();
    if (Math.abs(now - tsNum) > MAX_SKEW_SECONDS) {
      throw new FleetError(401, "Timestamp outside allowed window", { server_time: now });
    }
    if (!this.store.claimNonce(`${deviceId}:${nonce}`, NONCE_TTL_SECONDS)) {
      throw new FleetError(409, "Replayed request rejected");
    }
    return { rec, secret, nonce };
  }

  private sysEvent(
    deviceId: string,
    eid: string,
    etype: string,
    severity: string,
    message: string,
    now: number
  ): Record<string, unknown> {
    return {
      id: eid,
      type: etype,
      severity,
      t: now,
      message,
      offline: false,
      device_id: deviceId,
      received_at: now,
      source: "server",
    };
  }

  ingestHeartbeat(rec: DeviceRecord, body: unknown): Record<string, unknown> {
    const status = validateStatus(rec.role, body);
    const now = this.clock();
    const prev = this.store.get<Record<string, unknown>>(`st:${rec.id}`) || {};
    if (
      status.boot_id &&
      status.boot_id === prev.boot_id &&
      "seq" in status &&
      "seq" in prev &&
      Number(status.seq) <= Number(prev.seq)
    ) {
      throw new FleetError(409, "Stale or duplicate heartbeat", { last_seq: prev.seq });
    }
    const wasOnline = prev.online_flag === true;
    status.received_at = now;
    status.online_flag = true;
    status.device_id = rec.id;
    status.role = rec.role;

    const trail = Array.isArray(prev.trail) ? [...prev.trail] : [];
    if ("lat" in status && status.gps_fix) {
      trail.push([
        Math.round(Number(status.lat) * 1e6) / 1e6,
        Math.round(Number(status.lon) * 1e6) / 1e6,
        Math.trunc(now),
      ]);
      if (trail.length > 60) trail.splice(0, trail.length - 60);
    }
    status.trail = trail;
    this.store.put(`st:${rec.id}`, status);

    const events: Array<Record<string, unknown>> = [];
    if (!wasOnline) {
      events.push(
        this.sysEvent(
          rec.id,
          `on:${rec.id}:${Math.trunc(now)}`,
          "device_online",
          "info",
          "Device connected / reconnected",
          now
        )
      );
    }
    if (prev.estop !== true && status.estop === true) {
      events.push(
        this.sysEvent(
          rec.id,
          `es:${rec.id}:${Math.trunc(now * 1000)}`,
          "emergency_stop",
          "critical",
          "Device reports emergency stop latched",
          now
        )
      );
    }
    if (events.length > 0) {
      this.store.eventsAppend(rec.id, events);
    }
    return status;
  }

  effectiveStatus(deviceId: string): Record<string, unknown> | null {
    const st = this.store.get<Record<string, unknown>>(`st:${deviceId}`);
    if (!st) return null;
    const now = this.clock();
    const age = now - Number(st.received_at || 0);
    const out = { ...st };
    out.age_s = Math.round(age * 100) / 100;
    out.online = age <= this.offlineAfter;
    if (!out.online && out.online_flag) {
      this.store.eventsAppend(deviceId, [
        this.sysEvent(
          deviceId,
          `off:${deviceId}:${Math.trunc(Number(out.received_at || 0))}`,
          "device_offline",
          "warn",
          `No heartbeat for ${Math.trunc(age)}s - device offline`,
          now
        ),
      ]);
      out.online_flag = false;
      const toStore = { ...out };
      delete toStore.age_s;
      delete toStore.online;
      this.store.put(`st:${deviceId}`, toStore);
    }
    const gpsAge = out.gps_age_ms as number | undefined;
    out.gps_valid = Boolean(
      out.gps_fix &&
        "lat" in out &&
        out.online &&
        (gpsAge === undefined || gpsAge <= MAX_GPS_AGE_MS)
    );
    return out;
  }

  publicStatus(st: Record<string, unknown>, includeTrail = false): Record<string, unknown> {
    const keep = [
      "device_id",
      "role",
      "online",
      "age_s",
      "lat",
      "lon",
      "gps_fix",
      "gps_valid",
      "accuracy_m",
      "gps_sats",
      "gps_age_ms",
      "hdop",
      "speed_kmh",
      "heading",
      "battery",
      "signal",
      "camera",
      "obstacle",
      "caps",
      "fsm",
      "fsm_reason",
      "mode",
      "network",
      "link",
      "estop",
      "offline_autonomy",
      "motors_enabled",
      "rtb",
      "pending_events",
      "fw",
      "uptime_s",
      "received_at",
      "sim",
      "temp_c",
    ];
    const out: Record<string, unknown> = {};
    for (const k of keep) {
      if (k in st) out[k] = st[k];
    }
    if (includeTrail) out.trail = st.trail || [];
    return out;
  }

  fleetSnapshot(includeTrail = false): Array<Record<string, unknown>> {
    const devices: Array<Record<string, unknown>> = [];
    for (const [, rec] of this.store.listPrefix<DeviceRecord>("dev:", 100)) {
      if (rec.revoked) continue;
      const st = this.effectiveStatus(rec.id);
      devices.push({
        id: rec.id,
        name: rec.name,
        role: rec.role,
        created_at: rec.created_at,
        key_version: rec.key_version,
        status: st ? this.publicStatus(st, includeTrail) : null,
        online: Boolean(st && st.online),
      });
    }
    return devices;
  }

  peersFor(deviceId: string): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    for (const d of this.fleetSnapshot()) {
      if (d.id !== deviceId && d.status) {
        const s = d.status as Record<string, unknown>;
        const item: Record<string, unknown> = {
          id: d.id,
          name: d.name,
          role: d.role,
          online: d.online,
        };
        for (const k of [
          "lat",
          "lon",
          "gps_fix",
          "battery",
          "signal",
          "camera",
          "fsm",
          "estop",
          "received_at",
        ]) {
          if (k in s) item[k] = s[k];
        }
        out.push(item);
      }
    }
    return out;
  }

  saveBase(
    latIn: unknown,
    lonIn: unknown,
    actor: string,
    deviceId?: string
  ): Record<string, unknown> {
    const lat = finite(latIn, -90, 90);
    const lon = finite(lonIn, -180, 180);
    if (lat === null || lon === null) {
      throw new FleetError(400, "Valid base latitude and longitude are required");
    }
    const now = this.clock();
    const base = {
      lat,
      lon,
      saved_at: now,
      saved_by: String(actor).slice(0, 64),
      device_id: deviceId || this.primaryRover,
    };
    this.store.put("base", base);
    this.store.eventsAppend(base.device_id, [
      this.sysEvent(
        base.device_id,
        `base:${Math.trunc(now * 1000)}`,
        "base_saved",
        "info",
        `Base saved by ${actor}: ${lat.toFixed(6)}, ${lon.toFixed(6)}`,
        now
      ),
    ]);
    return base;
  }

  getBase(): Record<string, unknown> | null {
    return this.store.get<Record<string, unknown>>("base");
  }

  preflight(deviceId: string, command: string): { ok: boolean; reasons: string[] } {
    const reasons: string[] = [];
    const rec = this.store.get<DeviceRecord>(`dev:${deviceId}`);
    if (!rec || rec.revoked) return { ok: false, reasons: ["unknown device"] };
    if (rec.role !== "rover") return { ok: false, reasons: ["target device is not a rover"] };
    if ((ALWAYS_ALLOWED as readonly string[]).includes(command)) return { ok: true, reasons: [] };

    const st = this.effectiveStatus(deviceId);
    if (!st || !st.online) return { ok: false, reasons: ["device offline"] };
    if (Number(st.age_s || 0) > MOVE_FRESH_SECONDS) reasons.push("telemetry stale");

    const caps = (st.caps as Record<string, boolean>) || {};
    if (caps.safety_controller_healthy !== true) {
      reasons.push("safety controller not confirmed healthy");
    }
    if (st.estop) reasons.push("emergency stop latched");

    if (command === "RESET_ESTOP") {
      const others = reasons.filter((r) => r !== "emergency stop latched");
      return { ok: others.length === 0, reasons: others };
    }

    const batt = st.battery as number | undefined;
    const front = ((st.obstacle as Record<string, unknown> | undefined)?.front || null) as {
      cm?: number;
      valid?: boolean;
    } | null;
    const fsm = String(st.fsm || "");

    if ((MOVEMENT_COMMANDS as readonly string[]).includes(command)) {
      if (caps.obstacle_sensor_healthy !== true) reasons.push("obstacle sensor not healthy");
      if (!front || !front.valid) reasons.push("obstacle data invalid");
      else if (command === "FORWARD" && (front.cm ?? 0) < MIN_FORWARD_CM) {
        reasons.push(`obstacle ${Math.round(front.cm ?? 0)} cm ahead`);
      }
      if (batt === undefined || batt < MIN_BATTERY_MOVE) reasons.push("battery low or unknown");
      if (st.offline_autonomy) reasons.push("rover is in offline autonomy");
      if (RTB_ACTIVE_STATES.includes(fsm)) {
        reasons.push("return-to-base in progress; cancel it first");
      }
    } else if (command === "RETURN_TO_BASE") {
      const base = this.getBase();
      if (!base) reasons.push("base location not saved");
      if (!st.gps_valid) reasons.push("no valid fresh GPS fix");
      else if (st.accuracy_m === undefined || Number(st.accuracy_m) > MAX_GPS_ACCURACY_M) {
        reasons.push("GPS accuracy insufficient");
      }
      for (const cap of [
        "autonomous_navigation",
        "obstacle_avoidance",
        "obstacle_sensor_healthy",
      ]) {
        if (caps[cap] !== true) reasons.push(`${cap} not confirmed`);
      }
      if (!front || !front.valid) reasons.push("obstacle data invalid");
      if (batt === undefined || batt < MIN_BATTERY_RTB) {
        reasons.push("battery below return-to-base reserve");
      }
      if (RTB_ACTIVE_STATES.includes(fsm)) reasons.push("return-to-base already active");
    }

    return { ok: reasons.length === 0, reasons };
  }

  issueCommand(
    deviceId: string,
    commandRaw: unknown,
    actor: string,
    isAdmin: boolean
  ): Record<string, unknown> {
    this.requireEnabled();
    const command = String(commandRaw || "").toUpperCase();
    if (!(COMMANDS as readonly string[]).includes(command)) {
      throw new FleetError(400, "Invalid command");
    }
    if ((ADMIN_ONLY_COMMANDS as readonly string[]).includes(command) && !isAdmin) {
      throw new FleetError(403, "Administrator access required for this command");
    }
    const { ok, reasons } = this.preflight(deviceId, command);
    if (!ok) {
      throw new FleetError(409, "Command rejected by safety gate", { reasons });
    }
    const now = this.clock();
    const ttl = (MOVEMENT_COMMANDS as readonly string[]).includes(command)
      ? MOVEMENT_TTL_MS
      : command === "RETURN_TO_BASE"
      ? RTB_TTL_MS
      : SAFE_TTL_MS;
    const cmd: Record<string, unknown> = {
      id: crypto.randomUUID().replace(/-/g, ""),
      device_id: deviceId,
      command,
      issued_by: String(actor).slice(0, 64),
      issued_at: now,
      ttl_ms: ttl,
      expires_at: now + ttl / 1000,
      status: "pending",
      deliveries: 0,
    };
    if (command === "STOP" || command === "EMERGENCY_STOP") {
      this.store.queueCancelPending(deviceId, now, `superseded by ${command}`, [
        "EMERGENCY_STOP",
      ]);
    } else if ((MOVEMENT_COMMANDS as readonly string[]).includes(command)) {
      this.store.queueCancelPending(deviceId, now, "superseded by newer movement", [
        "STOP",
        "EMERGENCY_STOP",
        "RESET_ESTOP",
        "RETURN_TO_BASE",
        "CANCEL_RETURN",
      ]);
    }
    if (command === "RETURN_TO_BASE") {
      const base = this.getBase()!;
      cmd.base = { lat: base.lat, lon: base.lon };
      cmd.request_id = cmd.id;
    }
    this.store.queuePush(deviceId, cmd);
    this.store.eventsAppend(deviceId, [
      this.sysEvent(
        deviceId,
        `cmd:${cmd.id}`,
        "command_issued",
        command === "EMERGENCY_STOP" || command === "RETURN_TO_BASE" ? "warn" : "info",
        `${command} issued by ${actor}`,
        now
      ),
    ]);
    return cmd;
  }

  deviceCommands(deviceId: string): Array<Record<string, unknown>> {
    const now = this.clock();
    const cmds: Array<Record<string, unknown>> = [];
    for (const c of this.store.queuePending(deviceId, now)) {
      const item: Record<string, unknown> = {
        id: c.id,
        command: c.command,
        ttl_ms: Math.max(100, Math.trunc((Number(c.expires_at) - now) * 1000)),
        issued_at: c.issued_at,
      };
      if ("base" in c) {
        item.base = c.base;
        item.request_id = c.request_id;
      }
      cmds.push(item);
    }
    return cmds;
  }

  ackCommand(rec: DeviceRecord, body: unknown): Record<string, unknown> {
    const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    const cid = String(b.id || "");
    const status = String(b.status || "");
    if (!["executed", "rejected", "ignored"].includes(status)) {
      throw new FleetError(400, "status must be executed, rejected or ignored");
    }
    const detail = String(b.detail || "").slice(0, 120);
    const now = this.clock();
    const c = this.store.queueAck(rec.id, cid, status, detail, now);
    if (!c) throw new FleetError(404, "Unknown command for this device");
    this.store.eventsAppend(rec.id, [
      this.sysEvent(
        rec.id,
        `ack:${cid}:${status}`,
        "command_ack",
        status === "executed" ? "info" : "warn",
        `${c.command} ${status}${c.detail ? `: ${c.detail}` : ""}`,
        now
      ),
    ]);
    return c;
  }

  ingestEvents(rec: DeviceRecord, body: unknown): Record<string, unknown> {
    const raw = (body && typeof body === "object" ? (body as Record<string, unknown>).events : null);
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new FleetError(400, "events must be a non-empty list");
    }
    if (raw.length > MAX_EVENTS_PER_BATCH) {
      throw new FleetError(400, `At most ${MAX_EVENTS_PER_BATCH} events per batch`);
    }
    const now = this.clock();
    const evs: Array<Record<string, unknown>> = [];
    for (const r of raw) {
      const ev = validateEvent(r, now);
      ev.device_id = rec.id;
      ev.received_at = now;
      ev.source = "device";
      evs.push(ev);
    }
    const { accepted, duplicates } = this.store.eventsAppend(rec.id, evs);
    return { accepted, duplicates, stored_ids: [...accepted, ...duplicates] };
  }

  ingestSimEvents(body: unknown): Record<string, unknown> {
    const raw = (body && typeof body === "object" ? (body as Record<string, unknown>).events : null);
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new FleetError(400, "events must be a non-empty list");
    }
    if (raw.length > MAX_EVENTS_PER_BATCH) {
      throw new FleetError(400, `At most ${MAX_EVENTS_PER_BATCH} events per batch`);
    }
    const now = this.clock();
    const evs: Array<Record<string, unknown>> = [];
    for (const r of raw) {
      const ev = validateEvent(r, now);
      const data = ev.data && typeof ev.data === "object" ? { ...(ev.data as object) } : {};
      (data as Record<string, unknown>).sim = true;
      ev.data = data;
      ev.device_id = SIM_DEVICE_ID;
      ev.received_at = now;
      ev.source = "simulation";
      evs.push(ev);
    }
    const { accepted, duplicates } = this.store.eventsAppend(SIM_DEVICE_ID, evs);
    return {
      accepted,
      duplicates,
      stored_ids: [...accepted, ...duplicates],
      simulated: true,
    };
  }

  listEvents(limit = 100, deviceId: string | null = null): Array<Record<string, unknown>> {
    const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 500);
    return this.store.eventsList(safeLimit, deviceId);
  }
}

export class RateLimiter {
  private limit: number;
  private windowMs: number;
  private hits = new Map<string, number[]>();

  constructor(limit: number, windowSeconds: number) {
    this.limit = limit;
    this.windowMs = windowSeconds * 1000;
  }

  exceeded(key: string): boolean {
    const now = Date.now();
    const q = this.hits.get(key);
    if (!q) return false;
    while (q.length > 0 && now - q[0] > this.windowMs) q.shift();
    return q.length >= this.limit;
  }

  allow(key: string): boolean {
    const now = Date.now();
    if (this.hits.size > 2048) {
      for (const [k, q] of this.hits.entries()) {
        if (q.length === 0 || now - q[q.length - 1] > this.windowMs) {
          this.hits.delete(k);
        }
      }
    }
    let q = this.hits.get(key);
    if (!q) {
      q = [];
      this.hits.set(key, q);
    }
    while (q.length > 0 && now - q[0] > this.windowMs) q.shift();
    if (q.length >= this.limit) return false;
    q.push(now);
    return true;
  }
}

export interface FleetUser {
  id: string;
  username: string;
  display_name: string;
  role: string;
  enabled: boolean;
  can_control: boolean;
  can_manage_users: boolean;
}

export interface FleetHooks {
  config: (name: string, fallback?: string) => string;
  requireLogin: (req: Request, res: Response, next: NextFunction) => void;
  requireAdmin: (req: Request, res: Response, next: NextFunction) => void;
  currentUser: (req: Request) => FleetUser | null;
  audit: (action: string, details: string, user: FleetUser | null, req?: Request) => void;
  clientIp: (req: Request) => string;
  state: Record<string, unknown>;
  addTrack: () => void;
  broadcastState: (source: string) => void;
}

export function registerFleet(app: Express, hooks: FleetHooks): {
  service: FleetService;
  store: MemoryFleetStore;
  executeDeviceSignedRequest: (
    path: string,
    headers: Record<string, string | undefined>,
    rawBody: Buffer
  ) => { status: number; body: string; signature: string };
} {
  const master = hooks.config("FLEET_MASTER_SECRET", "");
  const offlineRaw = Number.parseInt(
    hooks.config("DEVICE_OFFLINE_AFTER_SECONDS", String(OFFLINE_AFTER_SECONDS)),
    10
  );
  const offlineAfter = Number.isFinite(offlineRaw)
    ? Math.max(5, offlineRaw)
    : OFFLINE_AFTER_SECONDS;
  const primary = hooks.config("FLEET_PRIMARY_ROVER", "ROVER-01") || "ROVER-01";

  const store = new MemoryFleetStore();
  const service = new FleetService(store, master, offlineAfter, primary);

  const deviceLimiter = new RateLimiter(100, 10);
  const anonLimiter = new RateLimiter(20, 60);
  const operatorLimiter = new RateLimiter(100, 10);
  const failAuditLimiter = new RateLimiter(1, 60);

  function mirrorToDashboard(rec: DeviceRecord, st: Record<string, unknown>): void {
    if (rec.role !== "rover" || rec.id !== primary) return;
    const state = hooks.state;
    const nowIso = new Date().toISOString();
    const caps = (st.caps as Record<string, boolean>) || {};
    const obstacle = (st.obstacle as Record<string, { cm?: number; valid?: boolean }>) || {};
    const front = obstacle.front;

    state.device_id = rec.id;
    state.real_device_epoch = Date.now() / 1000;
    if (st.gps_fix && "lat" in st) {
      state.lat = st.lat;
      state.lon = st.lon;
      state.gps_fix = true;
      state.gps_source = "ROVER_DEVICE";
      state.gps_last_epoch = Date.now() / 1000;
      state.gps_source_id = rec.id;
      if (typeof st.accuracy_m === "number") {
        state.gps_accuracy_m = Math.round(st.accuracy_m * 10) / 10;
      }
    } else {
      state.gps_fix = false;
    }

    for (const key of [
      "gps_sats",
      "speed_kmh",
      "heading",
      "battery",
      "signal",
      "network",
      "temp_c",
    ]) {
      if (key in st) state[key] = st[key];
    }
    if (front && front.valid) {
      state.obstacle_cm = front.cm;
    }
    state.obstacle_valid = Boolean(front && front.valid);
    if ("camera" in st) {
      state.camera = st.camera;
      state.camera_source = "ROVER_DEVICE";
    }
    state.autonomous_navigation = caps.autonomous_navigation === true;
    state.obstacle_avoidance = caps.obstacle_avoidance === true;
    state.obstacle_sensor_healthy = caps.obstacle_sensor_healthy === true;
    state.safety_controller_healthy = caps.safety_controller_healthy === true;
    state.fleet_fsm = st.fsm ?? null;
    state.estop = Boolean(st.estop);
    state.offline_autonomy = Boolean(st.offline_autonomy);
    state.rtb = st.rtb ?? null;
    state.fleet_link = st.link ?? null;
    state.updated = nowIso;
    state.last_seen_at = nowIso;
    state.device_online = true;
    state.signal_lost_at = null;

    hooks.addTrack();
    hooks.broadcastState("rover-device");
  }

  function handleDeviceAction(
    path: string,
    rec: DeviceRecord,
    data: unknown
  ): Record<string, unknown> {
    if (path === "/api/fleet/heartbeat") {
      const st = service.ingestHeartbeat(rec, data);
      mirrorToDashboard(rec, st);
      const base = service.getBase();
      return {
        ok: true,
        server_time: Date.now() / 1000,
        commands: service.deviceCommands(rec.id),
        base: base
          ? { lat: base.lat, lon: base.lon, saved_at: base.saved_at }
          : null,
        peers: service.peersFor(rec.id),
      };
    }
    if (path === "/api/fleet/ws-ticket") {
      const ticket = crypto.randomBytes(32).toString("base64url");
      const ticketHash = crypto.createHash("sha256").update(ticket, "ascii").digest("hex");
      const expires = Math.floor(Date.now() / 1000) + 60;
      store.issueWsTicket(ticketHash, rec.id, rec.key_version, expires);
      return {
        ok: true,
        ticket,
        expires_at: expires,
        transport: "websocket",
      };
    }
    if (path === "/api/fleet/events/upload") {
      return {
        ok: true,
        ...service.ingestEvents(rec, data),
        server_time: Date.now() / 1000,
      };
    }
    if (path === "/api/fleet/commands/ack") {
      const c = service.ackCommand(rec, data);
      return { ok: true, status: c.status };
    }
    throw new FleetError(404, "Not found");
  }

  function executeDeviceSignedRequest(
    path: string,
    headers: Record<string, string | string[] | undefined>,
    rawBody: Buffer,
    ip = "127.0.0.1"
  ): { status: number; body: string; signature: string } {
    if (anonLimiter.exceeded(ip)) {
      return {
        status: 429,
        body: JSON.stringify({ ok: false, error: "Too many failed authentications" }),
        signature: "",
      };
    }
    let auth: { rec: DeviceRecord; secret: string; nonce: string };
    try {
      auth = service.authenticate("POST", path, headers, rawBody);
    } catch (err) {
      if (err instanceof FleetError) {
        if (err.status === 401 || err.status === 409) anonLimiter.allow(ip);
        if (err.status === 401 && failAuditLimiter.allow(`fail:${ip}`)) {
          const devId = String(headers["x-device-id"] || "").slice(0, 40);
          hooks.audit("FLEET_AUTH_FAILED", `Rejected device request from ${ip} (id=${devId})`, null);
        }
        return {
          status: err.status,
          body: JSON.stringify({ ok: false, error: err.message, ...err.extra }),
          signature: "",
        };
      }
      throw err;
    }

    if (!deviceLimiter.allow(auth.rec.id)) {
      return {
        status: 429,
        body: JSON.stringify({ ok: false, error: "Device rate limit exceeded" }),
        signature: "",
      };
    }

    let data: unknown = {};
    if (rawBody.length > 0) {
      try {
        data = JSON.parse(rawBody.toString("utf8"));
      } catch {
        const errRaw = Buffer.from(JSON.stringify({ ok: false, error: "Invalid JSON" }));
        return {
          status: 400,
          body: errRaw.toString("utf8"),
          signature: signResponse(auth.secret, auth.rec.id, auth.nonce, errRaw),
        };
      }
    }

    try {
      const payload = handleDeviceAction(path, auth.rec, data);
      const raw = Buffer.from(JSON.stringify(payload));
      return {
        status: 200,
        body: raw.toString("utf8"),
        signature: signResponse(auth.secret, auth.rec.id, auth.nonce, raw),
      };
    } catch (err) {
      if (err instanceof FleetError) {
        const raw = Buffer.from(
          JSON.stringify({ ok: false, error: err.message, ...err.extra })
        );
        return {
          status: err.status,
          body: raw.toString("utf8"),
          signature: signResponse(auth.secret, auth.rec.id, auth.nonce, raw),
        };
      }
      throw err;
    }
  }

  const devicePaths = [
    "/api/fleet/ws-ticket",
    "/api/fleet/heartbeat",
    "/api/fleet/events/upload",
    "/api/fleet/commands/ack",
  ];
  for (const routePath of devicePaths) {
    app.post(routePath, (req: Request, res: Response) => {
      const rawBody = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(
            typeof req.body === "string" ? req.body : JSON.stringify(req.body ?? {}),
            "utf8"
          );
      const ip = hooks.clientIp(req) || "unknown";
      const result = executeDeviceSignedRequest(
        req.path,
        req.headers as Record<string, string | string[] | undefined>,
        rawBody,
        ip
      );
      if (result.signature) {
        res.setHeader("X-Server-Signature", result.signature);
      }
      res.setHeader("Cache-Control", "no-store");
      res.status(result.status).type("application/json").send(result.body);
    });
  }

  function operatorGuard(req: Request, res: Response): boolean {
    const u = hooks.currentUser(req);
    if (u && !operatorLimiter.allow(u.username)) {
      res.status(429).json({ ok: false, error: "Rate limit exceeded" });
      return false;
    }
    return true;
  }

  function handleFleetError(res: Response, err: unknown): void {
    if (err instanceof FleetError) {
      res.status(err.status).json({ ok: false, error: err.message, ...err.extra });
      return;
    }
    res.status(500).json({ ok: false, error: "Internal server error" });
  }

  app.get("/api/fleet/state", hooks.requireLogin, (req, res) => {
    if (!operatorGuard(req, res)) return;
    if (!service.enabled) {
      res.json({
        ok: true,
        enabled: false,
        devices: [],
        base: null,
        primary,
        server_time: Date.now() / 1000,
        offline_after_s: offlineAfter,
      });
      return;
    }
    res.json({
      ok: true,
      enabled: true,
      server_time: Date.now() / 1000,
      devices: service.fleetSnapshot(true),
      base: service.getBase(),
      primary,
      offline_after_s: offlineAfter,
    });
  });

  app.get("/api/fleet/events", hooks.requireLogin, (req, res) => {
    const parsedLimit = Number.parseInt(String(req.query.limit || "100"), 10);
    const limit = Number.isFinite(parsedLimit) ? parsedLimit : 100;
    const device = req.query.device ? String(req.query.device) : null;
    if (device && !DEVICE_ID_RE.test(device)) {
      res.status(400).json({ ok: false, error: "Invalid device" });
      return;
    }
    let events = service.listEvents(limit, device);
    if (!device) {
      events = events.filter((e) => e.source !== "simulation");
    }
    res.json({ ok: true, events });
  });

  app.post("/api/fleet/sim/events", hooks.requireAdmin, (req, res) => {
    if (!operatorGuard(req, res)) return;
    try {
      res.json({
        ok: true,
        ...service.ingestSimEvents(req.body || {}),
        server_time: Date.now() / 1000,
      });
    } catch (err) {
      handleFleetError(res, err);
    }
  });

  app.post("/api/fleet/devices", hooks.requireAdmin, (req, res) => {
    const u = hooks.currentUser(req)!;
    const body = (req.body || {}) as Record<string, unknown>;
    try {
      const { rec, secret } = service.registerDevice(
        String(body.id || "").trim(),
        body.name,
        String(body.role || "").trim().toLowerCase(),
        u.username
      );
      hooks.audit("FLEET_DEVICE_REGISTERED", `Registered ${rec.role} device ${rec.id}`, u, req);
      res.setHeader("Cache-Control", "no-store");
      res.json({
        ok: true,
        device: rec,
        secret,
        notice:
          "Copy this device secret now. It is not stored and cannot be shown again; rotate to issue a new one.",
      });
    } catch (err) {
      handleFleetError(res, err);
    }
  });

  app.post("/api/fleet/devices/:deviceId/rotate", hooks.requireAdmin, (req, res) => {
    const u = hooks.currentUser(req)!;
    const deviceId = String(req.params.deviceId || "");
    try {
      const { rec, secret } = service.rotateDevice(validateDeviceId(deviceId), u.username);
      hooks.audit("FLEET_DEVICE_KEY_ROTATED", `Rotated key for ${deviceId}`, u, req);
      res.setHeader("Cache-Control", "no-store");
      res.json({ ok: true, device: rec, secret });
    } catch (err) {
      handleFleetError(res, err);
    }
  });

  app.delete("/api/fleet/devices/:deviceId", hooks.requireAdmin, (req, res) => {
    const u = hooks.currentUser(req)!;
    const deviceId = String(req.params.deviceId || "");
    try {
      service.revokeDevice(validateDeviceId(deviceId), u.username);
      hooks.audit("FLEET_DEVICE_REVOKED", `Revoked device ${deviceId}`, u, req);
      res.json({ ok: true });
    } catch (err) {
      handleFleetError(res, err);
    }
  });

  app.post("/api/fleet/base", hooks.requireAdmin, (req, res) => {
    const u = hooks.currentUser(req)!;
    const body = (req.body || {}) as Record<string, unknown>;
    try {
      const base = service.saveBase(body.lat, body.lon, u.username);
      hooks.audit(
        "FLEET_BASE_SAVED",
        `Base ${Number(base.lat).toFixed(6)},${Number(base.lon).toFixed(6)}`,
        u,
        req
      );
      res.json({ ok: true, base });
    } catch (err) {
      handleFleetError(res, err);
    }
  });

  app.get("/api/fleet/base", hooks.requireLogin, (_req, res) => {
    res.json({ ok: true, base: service.getBase() });
  });

  app.post("/api/fleet/command", hooks.requireLogin, (req, res) => {
    if (!operatorGuard(req, res)) return;
    const u = hooks.currentUser(req)!;
    if (u.role !== "admin" && !u.can_control) {
      res.status(403).json({ ok: false, error: "Rover-control permission required" });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    try {
      const deviceId = validateDeviceId(String(body.device_id || ""));
      const cmd = service.issueCommand(
        deviceId,
        body.command,
        u.username,
        u.role === "admin"
      );
      hooks.audit("FLEET_COMMAND", `${cmd.command} -> ${deviceId}`, u, req);
      res.json({
        ok: true,
        command: {
          id: cmd.id,
          command: cmd.command,
          device_id: cmd.device_id,
          ttl_ms: cmd.ttl_ms,
          status: cmd.status,
        },
      });
    } catch (err) {
      if (err instanceof FleetError && (err.status === 403 || err.status === 409)) {
        const reasons = Array.isArray(err.extra.reasons) ? err.extra.reasons.join(", ") : "";
        hooks.audit(
          "FLEET_COMMAND_REFUSED",
          `${body.command} -> ${body.device_id}: ${err.message} ${reasons}`,
          u,
          req
        );
      }
      handleFleetError(res, err);
    }
  });

  app.get("/api/fleet/commands", hooks.requireLogin, (req, res) => {
    const device = String(req.query.device_id || "");
    if (!DEVICE_ID_RE.test(device)) {
      res.status(400).json({ ok: false, error: "Invalid device" });
      return;
    }
    res.json({ ok: true, commands: store.queueList(device) });
  });

  return {
    service,
    store,
    executeDeviceSignedRequest: (path, headers, rawBody) =>
      executeDeviceSignedRequest(path, headers, rawBody),
  };
}
