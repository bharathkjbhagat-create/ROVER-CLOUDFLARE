import crypto from "node:crypto";
import type http from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import type { MemoryFleetStore } from "./fleet.js";

export interface WsAttachment {
  id: string;
  kind: "operator" | "device";
  username?: string;
  role?: string;
  canControl?: boolean;
  sessionToken?: string;
  deviceId?: string;
  keyVersion?: number;
  rtcPeerId?: string;
  rtcRoom?: string;
  rtcCamera?: boolean;
  visionOwner?: boolean;
  phoneGps?: {
    lat: number;
    lon: number;
    accuracy_m: number;
    updated_at: number;
  };
}

export interface WsHubDependencies {
  validateSessionCookie: (cookieHeader: string | undefined) => {
    valid: boolean;
    token?: string;
    username?: string;
    role?: string;
    can_control?: boolean;
  };
  isSessionTokenValid: (token: string) => boolean;
  fleetStore: MemoryFleetStore;
  executeDeviceSignedRequest: (
    path: string,
    headers: Record<string, string | undefined>,
    rawBody: Buffer
  ) => { status: number; body: string; signature: string };
  executeOperatorCommand: (
    username: string,
    action: "command" | "mode",
    value: string,
    role?: string,
    canControl?: boolean
  ) => { ok: boolean; status: number; error?: string; telemetry?: Record<string, unknown> };
  getStateSnapshot: () => Record<string, unknown>;
}

export class RealtimeWsHub {
  private wss: WebSocketServer;
  private attachments = new Map<WebSocket, WsAttachment>();
  private deps: WsHubDependencies;

  constructor(server: http.Server, deps: WsHubDependencies) {
    this.deps = deps;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });

    server.on("upgrade", (req, socket, head) => {
      let pathname = "";
      let searchParams: URLSearchParams;
      try {
        const parsed = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
        pathname = parsed.pathname;
        searchParams = parsed.searchParams;
      } catch {
        socket.destroy();
        return;
      }

      if (pathname !== "/api/ws") {
        socket.destroy();
        return;
      }

      const deviceTicket = searchParams.get("device_ticket") || "";
      let attachment: WsAttachment | null = null;

      if (deviceTicket) {
        const ticketHash = crypto
          .createHash("sha256")
          .update(deviceTicket, "ascii")
          .digest("hex");
        const consumed = this.deps.fleetStore.consumeWsTicket(ticketHash);
        if (!consumed) {
          socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
          socket.destroy();
          return;
        }
        attachment = {
          id: crypto.randomUUID(),
          kind: "device",
          deviceId: consumed.device_id,
          keyVersion: consumed.key_version,
        };
      } else {
        const originHeader = String(req.headers.origin || "").trim();
        const secFetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
        if (secFetchSite === "cross-site") {
          socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
          socket.destroy();
          return;
        }
        if (originHeader) {
          const cleanOrigin = originHeader.replace(/\/$/, "");
          const host = String(req.headers.host || "").trim();
          const xfHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
          const xfProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
          const protos = new Set(["http", "https", ...(xfProto ? [xfProto] : [])]);
          const hosts = new Set([host, ...(xfHost ? [xfHost] : [])].filter(Boolean));
          const allowed = new Set<string>();
          for (const p of protos) {
            for (const h of hosts) allowed.add(`${p}://${h}`);
          }
          if (!allowed.has(cleanOrigin)) {
            socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
            socket.destroy();
            return;
          }
        }
        const session = this.deps.validateSessionCookie(req.headers.cookie);
        if (!session.valid || !session.token) {
          socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
          socket.destroy();
          return;
        }
        attachment = {
          id: crypto.randomUUID(),
          kind: "operator",
          username: session.username,
          role: session.role,
          canControl: session.can_control !== false,
          sessionToken: session.token,
        };
      }

      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.onConnection(ws, attachment!);
      });
    });
  }

  private sendJson(ws: WebSocket, payload: unknown): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  broadcast(payload: unknown): void {
    const message = JSON.stringify(payload);
    for (const ws of this.attachments.keys()) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(message);
        } catch {
          // ignore closed socket race
        }
      }
    }
  }

  private broadcastOperator(payload: unknown, excludeSession?: string): void {
    const message = JSON.stringify(payload);
    for (const [ws, info] of this.attachments.entries()) {
      if (info.kind !== "operator") continue;
      if (excludeSession && info.id === excludeSession) continue;
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(message);
        } catch {
          // ignore
        }
      }
    }
  }

  private rtcBroadcast(payload: unknown, excludePeer?: string, targetPeer?: string): void {
    const message = JSON.stringify(payload);
    for (const [ws, info] of this.attachments.entries()) {
      if (info.rtcRoom !== "defenx-global" || !info.rtcPeerId) continue;
      if (excludePeer && info.rtcPeerId === excludePeer) continue;
      if (targetPeer && info.rtcPeerId !== targetPeer) continue;
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(message);
        } catch {
          // ignore
        }
      }
    }
  }

  private broadcastDeviceSync(sourceDevice: string): void {
    const message = JSON.stringify({ type: "fleet_sync", source_device: sourceDevice });
    for (const [ws, info] of this.attachments.entries()) {
      if (info.kind === "device" && info.deviceId !== sourceDevice && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(message);
        } catch {
          // ignore
        }
      }
    }
  }

  private activePhoneGps(excludeSession?: string): Array<Record<string, unknown>> {
    const now = Math.floor(Date.now() / 1000);
    const active: Array<Record<string, unknown>> = [];
    for (const info of this.attachments.values()) {
      if (info.kind !== "operator" || !info.id || info.id === excludeSession || !info.phoneGps) {
        continue;
      }
      if (now - info.phoneGps.updated_at > 45) continue;
      active.push({
        type: "phone_gps",
        active: true,
        session_id: info.id,
        lat: info.phoneGps.lat,
        lon: info.phoneGps.lon,
        accuracy_m: info.phoneGps.accuracy_m,
        updated_at: info.phoneGps.updated_at,
      });
    }
    return active;
  }

  private visionOwner(): string {
    for (const info of this.attachments.values()) {
      if (info.rtcRoom === "defenx-global" && info.visionOwner && info.rtcPeerId) {
        return info.rtcPeerId;
      }
    }
    return "";
  }

  private onConnection(ws: WebSocket, attachment: WsAttachment): void {
    this.attachments.set(ws, attachment);

    if (attachment.kind === "device") {
      this.sendJson(ws, {
        type: "connected",
        realtime: true,
        device_id: attachment.deviceId,
      });
    } else {
      this.sendJson(ws, { type: "connected", realtime: true });
      this.sendJson(ws, {
        type: "state",
        telemetry: this.deps.getStateSnapshot(),
        source: "initial",
      });
      for (const fix of this.activePhoneGps(attachment.id)) {
        this.sendJson(ws, fix);
      }
    }

    ws.on("message", (raw) => {
      const str = raw.toString();
      if (str === "ping") {
        if (ws.readyState === WebSocket.OPEN) ws.send("pong");
        return;
      }
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(str) as Record<string, unknown>;
      } catch {
        this.sendJson(ws, {
          type: attachment.kind === "device" ? "device_error" : "error",
          error: "Invalid message",
        });
        return;
      }
      if (attachment.kind === "device") {
        this.handleDeviceMessage(ws, data, attachment);
      } else {
        this.handleOperatorMessage(ws, data, attachment);
      }
    });

    ws.on("close", () => {
      const info = this.attachments.get(ws);
      this.attachments.delete(ws);
      if (!info) return;
      if (info.rtcPeerId && info.visionOwner) {
        this.rtcBroadcast({ type: "vision_owner", granted: false, owner: "" });
      }
      if (info.rtcPeerId) {
        this.rtcBroadcast({ type: "rtc_peer_left", peer_id: info.rtcPeerId }, info.rtcPeerId);
      }
      if (info.phoneGps && info.id) {
        this.broadcastOperator(
          { type: "phone_gps", active: false, session_id: info.id },
          info.id
        );
      }
    });
  }

  private handleDeviceMessage(
    ws: WebSocket,
    data: Record<string, unknown>,
    attachment: WsAttachment
  ): void {
    if (String(data.type || "") === "ping") {
      this.sendJson(ws, { type: "pong", t: data.t });
      return;
    }
    if (String(data.type || "") !== "device_request") return;

    const deviceId = attachment.deviceId || "";
    const reqPath = String(data.path || "");
    if (
      ![
        "/api/fleet/heartbeat",
        "/api/fleet/events/upload",
        "/api/fleet/commands/ack",
      ].includes(reqPath)
    ) {
      this.sendJson(ws, { type: "device_error", error: "Request path not allowed" });
      return;
    }
    const body = data.body;
    const ts = String(data.timestamp || "");
    const nonce = String(data.nonce || "");
    const signature = String(data.signature || "");
    if (typeof body !== "string" || Buffer.byteLength(body, "utf8") > 32768) {
      this.sendJson(ws, { type: "device_error", error: "Request body invalid" });
      return;
    }

    const result = this.deps.executeDeviceSignedRequest(
      reqPath,
      {
        "content-type": "application/json",
        "x-device-id": deviceId,
        "x-timestamp": ts,
        "x-nonce": nonce,
        "x-signature": signature,
      },
      Buffer.from(body, "utf8")
    );

    this.sendJson(ws, {
      type: "device_response",
      nonce,
      status: result.status,
      body: result.body,
      signature: result.signature,
    });
    if (result.status === 200 && reqPath === "/api/fleet/events/upload") {
      this.broadcastDeviceSync(deviceId);
    }
  }

  private handlePhoneGps(data: Record<string, unknown>, attachment: WsAttachment): void {
    const sessionId = attachment.id;
    if (data.active !== true) {
      delete attachment.phoneGps;
      this.broadcastOperator(
        { type: "phone_gps", active: false, session_id: sessionId },
        sessionId
      );
      return;
    }
    const lat = Number(data.lat);
    const lon = Number(data.lon);
    const accuracy = Number(data.accuracy_m ?? 0);
    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lon) ||
      !Number.isFinite(accuracy) ||
      lat < -90 ||
      lat > 90 ||
      lon < -180 ||
      lon > 180 ||
      accuracy < 0 ||
      accuracy > 1_000_000
    ) {
      return;
    }
    const fix = {
      lat,
      lon,
      accuracy_m: accuracy,
      updated_at: Math.floor(Date.now() / 1000),
    };
    attachment.phoneGps = fix;
    this.broadcastOperator(
      { type: "phone_gps", active: true, session_id: sessionId, ...fix },
      sessionId
    );
  }

  private handleVisionMessage(
    ws: WebSocket,
    data: Record<string, unknown>,
    attachment: WsAttachment
  ): void {
    const action = String(data.type || "").toLowerCase();
    const peerId = attachment.rtcPeerId || "";
    const owner = this.visionOwner();

    if (action === "vision_claim") {
      if (owner && owner !== peerId) {
        this.sendJson(ws, {
          type: "vision_owner",
          granted: false,
          owner,
          reason: "scanner already active",
        });
        return;
      }
      attachment.visionOwner = true;
      this.rtcBroadcast({ type: "vision_owner", granted: true, owner: peerId });
      return;
    }
    if (action === "vision_release") {
      attachment.visionOwner = false;
      this.rtcBroadcast({ type: "vision_owner", granted: false, owner: "" });
      return;
    }
    if (action !== "vision_snapshot" || !attachment.visionOwner) return;
    if (JSON.stringify(data).length > 28000) return;

    const cleanBox = (val: unknown) => {
      if (!val || typeof val !== "object") return null;
      const b = val as Record<string, unknown>;
      const box = {
        x1: Number(b.x1),
        y1: Number(b.y1),
        x2: Number(b.x2),
        y2: Number(b.y2),
      };
      if (!Object.values(box).every((n) => Number.isFinite(n) && n >= 0 && n <= 1)) {
        return null;
      }
      if (box.x2 <= box.x1 || box.y2 <= box.y1) return null;
      return box;
    };

    const detections: Array<Record<string, unknown>> = [];
    if (Array.isArray(data.detections)) {
      for (const item of data.detections.slice(0, 80)) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const box = cleanBox(rec.box);
        if (!box) continue;
        const conf = Number(rec.confidence ?? 0);
        const classId = Number.parseInt(String(rec.class_id ?? 0), 10);
        if (!Number.isFinite(conf) || !Number.isFinite(classId)) continue;
        detections.push({
          class_id: classId,
          class_name: String(rec.class_name || "object").slice(0, 32),
          confidence: Math.max(0, Math.min(1, conf)),
          box,
        });
      }
    }

    const faces: Array<Record<string, unknown>> = [];
    if (Array.isArray(data.faces)) {
      for (const item of data.faces.slice(0, 30)) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const box = cleanBox(rec.box);
        if (!box) continue;
        let status = String(rec.match_status || "unknown");
        if (!["recognized", "unknown", "unverified"].includes(status)) status = "unknown";
        faces.push({ match_status: status, box });
      }
    }

    this.rtcBroadcast(
      { type: "vision_snapshot", peer_id: peerId, detections, faces },
      peerId
    );
  }

  private handleRtcMessage(
    ws: WebSocket,
    data: Record<string, unknown>,
    attachment: WsAttachment
  ): void {
    const action = String(data.type || "").toLowerCase();
    const peerId = attachment.rtcPeerId || "";

    if (action === "rtc_join") {
      const requested = String(data.peer_id || "");
      if (!/^[A-Za-z0-9_-]{16,64}$/.test(requested)) {
        this.sendJson(ws, { type: "rtc_error", error: "Invalid camera peer ID" });
        return;
      }
      for (const info of this.attachments.values()) {
        if (
          info.id !== attachment.id &&
          info.rtcRoom === "defenx-global" &&
          info.rtcPeerId === requested
        ) {
          this.sendJson(ws, { type: "rtc_error", error: "Camera peer ID already connected" });
          return;
        }
      }
      attachment.rtcPeerId = requested;
      attachment.rtcRoom = "defenx-global";
      attachment.rtcCamera = false;

      const peers: Array<{ id: string; camera: boolean }> = [];
      for (const info of this.attachments.values()) {
        if (info.rtcRoom === "defenx-global" && info.rtcPeerId && info.rtcPeerId !== requested) {
          peers.push({ id: info.rtcPeerId, camera: Boolean(info.rtcCamera) });
        }
      }
      this.sendJson(ws, { type: "rtc_peer_list", peers });
      this.rtcBroadcast(
        { type: "rtc_peer_joined", peer: { id: requested, camera: false } },
        requested
      );
      return;
    }

    if (!peerId || attachment.rtcRoom !== "defenx-global") {
      this.sendJson(ws, { type: "rtc_error", error: "Join camera room first" });
      return;
    }

    if (action === "rtc_camera") {
      const active = Boolean(data.active);
      attachment.rtcCamera = active;
      this.rtcBroadcast({ type: "rtc_camera", peer_id: peerId, active }, peerId);
      return;
    }

    if (action === "rtc_signal") {
      const target = String(data.target || "");
      const signal = data.signal as Record<string, unknown> | undefined;
      if (
        !target ||
        target === peerId ||
        !signal ||
        typeof signal !== "object" ||
        !["offer", "answer", "ice"].includes(String(signal.type || "")) ||
        JSON.stringify(signal).length > 64000
      ) {
        this.sendJson(ws, { type: "rtc_error", error: "Invalid camera signaling message" });
        return;
      }
      this.rtcBroadcast({ type: "rtc_signal", from: peerId, signal }, undefined, target);
    }
  }

  private handleOperatorMessage(
    ws: WebSocket,
    data: Record<string, unknown>,
    attachment: WsAttachment
  ): void {
    const action = String(data.type || "").toLowerCase();
    if (action === "ping") {
      this.sendJson(ws, { type: "pong", t: data.t });
      return;
    }

    if (!attachment.sessionToken || !this.deps.isSessionTokenValid(attachment.sessionToken)) {
      const errType = action === "command" || action === "mode" ? "command-error" : "rtc_error";
      this.sendJson(ws, { type: errType, error: "Authentication expired" });
      return;
    }

    if (
      [
        "rtc_join",
        "rtc_camera",
        "rtc_signal",
        "phone_gps",
        "vision_claim",
        "vision_release",
        "vision_snapshot",
      ].includes(action)
    ) {
      if (action === "phone_gps") {
        this.handlePhoneGps(data, attachment);
      } else if (action.startsWith("vision_")) {
        this.handleVisionMessage(ws, data, attachment);
      } else {
        this.handleRtcMessage(ws, data, attachment);
      }
      return;
    }

    if (action !== "command" && action !== "mode") return;

    if (attachment.role !== "admin" && attachment.canControl === false) {
      this.sendJson(ws, { type: "command-error", error: "Rover-control permission required" });
      return;
    }

    const value =
      action === "command"
        ? String(data.command || "STOP").toUpperCase()
        : String(data.mode || "MANUAL").toUpperCase();

    const result = this.deps.executeOperatorCommand(
      attachment.username || "ADMIN",
      action,
      value,
      attachment.role || "user",
      attachment.canControl !== false
    );
    if (!result.ok) {
      this.sendJson(ws, { type: "command-error", error: result.error || "Rejected" });
      return;
    }
    if (result.telemetry) {
      this.broadcast({ type: "state", telemetry: result.telemetry, source: "sync" });
    }
    if (action === "command") {
      this.broadcast({ type: "camera-command", command: value, source: "instant" });
    }
    this.sendJson(ws, { type: "ack", action, value });
  }
}
