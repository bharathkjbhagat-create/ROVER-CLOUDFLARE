import json
import hashlib
import hmac
import math
import asyncio
from urllib.parse import urlparse
import uuid
import time
import js
from js import WebSocketPair, WebSocketRequestResponsePair, fetch as js_fetch
from workers import DurableObject, Response, WorkerEntrypoint, wsgi
from werkzeug.security import check_password_hash

from fleet_do import FleetDOLogic
from app import app, LEGACY_AUTH_ENABLED, LEGACY_AUTH_URL, SESSION_SECRET, ADMIN_USERNAME
from face_enrollment_store import FaceEnrollmentStore


class RealtimeHub(DurableObject):
    """Single authoritative live-state hub for DEFENX.

    It stores the latest telemetry/control snapshot and owns the hibernatable
    WebSocket connections so every connected dashboard sees the same state.
    """

    def __init__(self, ctx, env):
        super().__init__(ctx, env)
        self.ctx = ctx
        self.env = env
        self.sessions = {}
        self._face_lock = asyncio.Lock()
        self._login_event_lock = asyncio.Lock()

        for ws in self.ctx.getWebSockets():
            attachment = ws.deserializeAttachment() or {}
            session_id = attachment.get("id")
            if session_id:
                self.sessions[session_id] = ws

        self.ctx.setWebSocketAutoResponse(
            WebSocketRequestResponsePair.new("ping", "pong")
        )

    async def get_state(self):
        state = await self.ctx.storage.get("state")
        return state if isinstance(state, dict) else None

    async def revoke_session(self, session_hash, expires_at):
        """Persist logout revocation; never evict an unexpired revocation."""
        session_hash = str(session_hash or "")
        if len(session_hash) != 64 or any(ch not in "0123456789abcdef" for ch in session_hash):
            return False
        now = int(time.time())
        try:
            expires_at = int(expires_at)
        except (TypeError, ValueError):
            return False
        if expires_at <= now:
            return False
        sessions = await self.ctx.storage.get("revoked_sessions")
        if not isinstance(sessions, dict):
            sessions = {}
        sessions = {
            key: int(expiry) for key, expiry in sessions.items()
            if str(expiry).isdigit() and int(expiry) > now
        }
        if session_hash not in sessions and len(sessions) >= 4096:
            return False
        sessions[session_hash] = expires_at
        await self.ctx.storage.put("revoked_sessions", sessions)
        return True

    async def is_session_revoked(self, session_hash, now=None):
        session_hash = str(session_hash or "")
        if len(session_hash) != 64 or any(ch not in "0123456789abcdef" for ch in session_hash):
            return False
        now = int(now or time.time())
        sessions = await self.ctx.storage.get("revoked_sessions")
        if not isinstance(sessions, dict):
            return False
        expiry = sessions.get(session_hash)
        if expiry is None:
            return False
        try:
            if int(expiry) > now:
                return True
        except (TypeError, ValueError):
            pass
        sessions.pop(session_hash, None)
        await self.ctx.storage.put("revoked_sessions", sessions)
        return False

    async def append_login_event(self, event):
        if not isinstance(event, dict):
            return False
        async with self._login_event_lock:
            events = await self.ctx.storage.get("login_events")
            if not isinstance(events, list):
                events = []
            now = int(time.time())
            retained = []
            for item in events:
                try:
                    expires = int(item.get("expires_at") or 0)
                    if not expires:
                        from datetime import datetime
                        stamp = datetime.fromisoformat(str(item.get("created_at", "")).replace("Z", "+00:00"))
                        expires = int(stamp.timestamp()) + 7 * 24 * 60 * 60
                    if expires > now:
                        retained.append(item)
                except (TypeError, ValueError, OverflowError):
                    continue
            # A session/action pair is one audit event. Replace it if another
            # authenticated path already recorded the same login.
            session_id = str(event.get("session_id") or "")
            action = str(event.get("action") or "").upper()
            if session_id:
                retained = [
                    item for item in retained
                    if not (str(item.get("session_id") or "") == session_id
                            and str(item.get("action") or "").upper() == action)
                ]
            retained.insert(0, event)
            # Keep the complete seven-day event window; cap only pathological volumes.
            await self.ctx.storage.put("login_events", retained[:5000])
            return True

    async def update_login_event_location(self, session_id, location):
        session_id = str(session_id or "").strip()
        if not session_id or len(session_id) > 128 or not isinstance(location, dict):
            return False
        try:
            lat = float(location.get("latitude"))
            lon = float(location.get("longitude"))
            accuracy = float(location.get("accuracy_m"))
        except (TypeError, ValueError, OverflowError):
            return False
        if (not math.isfinite(lat) or not math.isfinite(lon) or not math.isfinite(accuracy)
                or not -90 <= lat <= 90 or not -180 <= lon <= 180
                or not 0 <= accuracy <= 1000000):
            return False
        now = int(time.time())
        async with self._login_event_lock:
            events = await self.ctx.storage.get("login_events")
            if not isinstance(events, list):
                return False
            for event in events:
                if (isinstance(event, dict)
                        and str(event.get("session_id") or "") == session_id
                        and str(event.get("action") or "").upper() == "LOGIN"):
                    try:
                        if int(event.get("expires_at") or 0) <= now:
                            return False
                    except (TypeError, ValueError):
                        return False
                    event["location"] = {
                        "latitude": lat,
                        "longitude": lon,
                        "accuracy_m": accuracy,
                        "captured_at": str(location.get("captured_at") or "")[:40],
                        "received_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)),
                        "source": "browser-geolocation",
                    }
                    await self.ctx.storage.put("login_events", events[:5000])
                    return True
        return False

    async def get_login_events(self, limit=100):
        try:
            safe_limit = min(max(int(limit), 1), 5000)
        except (TypeError, ValueError):
            safe_limit = 100
        events = await self.ctx.storage.get("login_events")
        if not isinstance(events, list):
            return []
        now = int(time.time())
        retained = []
        for item in events:
            if not isinstance(item, dict):
                continue
            try:
                expires = int(item.get("expires_at") or 0)
                if not expires:
                    from datetime import datetime
                    stamp = datetime.fromisoformat(str(item.get("created_at", "")).replace("Z", "+00:00"))
                    expires = int(stamp.timestamp()) + 7 * 24 * 60 * 60
                if expires > now:
                    retained.append(item)
            except (TypeError, ValueError, OverflowError):
                continue
        if len(retained) != len(events):
            await self.ctx.storage.put("login_events", retained[:5000])
        return retained[:safe_limit]

    async def face_enrollment_op(self, request_json):
        return await FaceEnrollmentStore(self.ctx.storage, self._broadcast, self._face_lock).handle(request_json)

    async def fleet_op(self, request_json):
        """Device-fleet persistence (registry, status, replay table, command queue, events).

        Logic lives in fleet_do.FleetDOLogic so it is unit-tested with a fake storage.
        Durable Object input gates serialise storage read-modify-write sequences."""
        return await FleetDOLogic(self.ctx.storage).handle(request_json)

    async def set_last_known_loss(self, loss_event):
        if not isinstance(loss_event, dict):
            return False
        await self.ctx.storage.put("last_known_loss", loss_event)
        return True

    async def get_last_known_loss(self, device_code="ROVER-01"):
        value = await self.ctx.storage.get("last_known_loss")
        if not isinstance(value, dict):
            return None
        if str(value.get("device_id") or "ROVER-01") != str(device_code or "ROVER-01"):
            return None
        return value

    async def clear_last_known_loss(self, device_code="ROVER-01"):
        value = await self.ctx.storage.get("last_known_loss")
        if isinstance(value, dict) and str(value.get("device_id") or "ROVER-01") == str(device_code or "ROVER-01"):
            await self.ctx.storage.delete("last_known_loss")
        return True

    async def set_state(self, payload):
        if not isinstance(payload, dict):
            return False
        await self.ctx.storage.put("state", payload)
        self._broadcast({"type": "state", "telemetry": payload, "source": "sync"})
        return True

    def _broadcast(self, payload):
        message = json.dumps(payload, separators=(",", ":"))
        for ws in self.ctx.getWebSockets():
            try:
                ws.send(message)
            except Exception:
                pass

    def _broadcast_operator(self, payload, exclude_session=None):
        message = json.dumps(payload, separators=(",", ":"))
        for ws in self.ctx.getWebSockets():
            try:
                attachment = ws.deserializeAttachment() or {}
                if attachment.get("kind") != "operator":
                    continue
                if exclude_session and attachment.get("id") == exclude_session:
                    continue
                ws.send(message)
            except Exception:
                pass

    def _active_phone_gps(self, exclude_session=None):
        now = int(time.time())
        active = []
        for ws in self.ctx.getWebSockets():
            try:
                attachment = ws.deserializeAttachment() or {}
                session_id = str(attachment.get("id") or "")
                fix = attachment.get("phone_gps")
                if (attachment.get("kind") != "operator" or not session_id
                        or session_id == exclude_session or not isinstance(fix, dict)):
                    continue
                if now - int(fix.get("updated_at") or 0) > 45:
                    continue
                active.append({
                    "type": "phone_gps", "active": True, "session_id": session_id,
                    "lat": fix["lat"], "lon": fix["lon"],
                    "accuracy_m": fix["accuracy_m"], "updated_at": fix["updated_at"],
                })
            except Exception:
                pass
        return active

    def _handle_phone_gps_message(self, ws, data, attachment):
        session_id = str(attachment.get("id") or "")
        if not session_id:
            return
        if data.get("active") is not True:
            attachment.pop("phone_gps", None)
            ws.serializeAttachment(attachment)
            self._broadcast_operator({
                "type": "phone_gps", "active": False, "session_id": session_id,
            }, exclude_session=session_id)
            return
        try:
            lat, lon = float(data.get("lat")), float(data.get("lon"))
            accuracy = float(data.get("accuracy_m", 0))
        except (TypeError, ValueError, OverflowError):
            return
        if (not math.isfinite(lat) or not math.isfinite(lon) or not math.isfinite(accuracy)
                or not -90 <= lat <= 90 or not -180 <= lon <= 180
                or not 0 <= accuracy <= 1000000):
            return
        fix = {"lat": lat, "lon": lon, "accuracy_m": accuracy, "updated_at": int(time.time())}
        attachment["phone_gps"] = fix
        ws.serializeAttachment(attachment)
        self._broadcast_operator({
            "type": "phone_gps", "active": True, "session_id": session_id, **fix,
        }, exclude_session=session_id)

    async def fetch(self, request):
        upgrade = str(request.headers.get("Upgrade") or "").lower()
        if upgrade != "websocket":
            return Response("Expected WebSocket", status=426)

        # Physical/browser devices obtain a short-lived, single-use ticket through
        # the signed fleet API. The ticket is stored as a hash and bound to the
        # current key version, so revoke/rotate immediately invalidates it.
        query = str(request.url).split("?", 1)[1] if "?" in str(request.url) else ""
        params = {}
        for part in query.split("&"):
            key, sep, value = part.partition("=")
            if sep:
                params[key] = value
        device_ticket = params.get("device_ticket", "")
        attachment = None
        if device_ticket:
            try:
                ticket_hash = hashlib.sha256(device_ticket.encode("ascii")).hexdigest()
                result = await self.fleet_op(json.dumps({
                    "op": "ws_ticket_consume", "ticket_hash": ticket_hash,
                }, separators=(",", ":")))
                if hasattr(result, "to_py"):
                    result = result.to_py()
                if not isinstance(result, dict) or result.get("ok") is not True:
                    return Response("Device ticket invalid or expired", status=401)
                attachment = {
                    "kind": "device", "device_id": str(result.get("device_id") or ""),
                    "key_version": int(result.get("key_version") or 0),
                }
            except Exception:
                return Response("Device ticket invalid or expired", status=401)

        if attachment is None:
            cookie = str(request.headers.get("Cookie") or "")
            if not cookie:
                return Response("Authentication required", status=401)

            # Validate the signed Flask session before exposing live telemetry.
            try:
                from app import app
                session_cookie = None
                for part in cookie.split(";"):
                    name, sep, value = part.strip().partition("=")
                    if name == app.config.get("SESSION_COOKIE_NAME", "session") and sep:
                        session_cookie = value
                        break
                if not session_cookie:
                    return Response("Authentication required", status=401)
                serializer = app.session_interface.get_signing_serializer(app)
                if serializer is None:
                    return Response("Authentication service unavailable", status=503)
                try:
                    serializer.loads(session_cookie, max_age=int(app.permanent_session_lifetime.total_seconds()))
                except Exception:
                    return Response("Authentication required", status=401)
                session_hash = hashlib.sha256(session_cookie.encode("utf-8")).hexdigest()
                if await self.is_session_revoked(session_hash):
                    return Response("Authentication required", status=401)
                attachment = {"kind": "operator", "cookie": cookie}
            except Exception:
                return Response("Authentication service unavailable", status=503)

        client, server = WebSocketPair.new().object_values()
        self.ctx.acceptWebSocket(server)
        session_id = str(uuid.uuid4())
        attachment["id"] = session_id
        server.serializeAttachment(attachment)
        self.sessions[session_id] = server

        if attachment.get("kind") == "device":
            server.send(json.dumps({"type": "connected", "realtime": True, "device_id": attachment["device_id"]}))
        else:
            server.send(json.dumps({"type": "connected", "realtime": True}))
            state = await self.get_state()
            if state:
                server.send(json.dumps({
                    "type": "state", "telemetry": state, "source": "initial"
                }, separators=(",", ":")))
            for fix in self._active_phone_gps(exclude_session=session_id):
                server.send(json.dumps(fix, separators=(",", ":")))
        return Response(None, status=101, web_socket=client)

    async def _device_websocket_message(self, ws, data, attachment):
        if str(data.get("type") or "") == "ping":
            ws.send(json.dumps({"type": "pong", "t": data.get("t")}))
            return
        if str(data.get("type") or "") != "device_request":
            return
        device_id = str(attachment.get("device_id") or "")
        path = str(data.get("path") or "")
        if path not in {"/api/fleet/heartbeat", "/api/fleet/events/upload", "/api/fleet/commands/ack"}:
            ws.send(json.dumps({"type": "device_error", "error": "Request path not allowed"}))
            return
        body = data.get("body")
        ts, nonce, signature = (str(data.get(k) or "") for k in ("timestamp", "nonce", "signature"))
        if not isinstance(body, str) or len(body.encode("utf-8")) > 32768:
            ws.send(json.dumps({"type": "device_error", "error": "Request body invalid"}))
            return
        try:
            request = js.Request.new(
                "https://defenx.internal" + path,
                {
                    "method": "POST",
                    "headers": {
                        "Content-Type": "application/json",
                        "X-Device-Id": device_id,
                        "X-Timestamp": ts,
                        "X-Nonce": nonce,
                        "X-Signature": signature,
                    },
                    "body": body,
                },
            )
            response = await self.ctx.exports.Default.fetch(request)
            response_body = str(await response.text())
            server_signature = str(response.headers.get("X-Server-Signature") or "")
            ws.send(json.dumps({
                "type": "device_response", "nonce": nonce,
                "status": int(response.status), "body": response_body,
                "signature": server_signature,
            }, separators=(",", ":")))
            if int(response.status) == 200 and path == "/api/fleet/events/upload":
                self._broadcast_device_sync(device_id)
        except Exception:
            ws.send(json.dumps({"type": "device_error", "error": "Device synchronization temporarily unavailable"}))

    def _broadcast_device_sync(self, source_device):
        payload = json.dumps({"type": "fleet_sync", "source_device": source_device}, separators=(",", ":"))
        for socket in self.ctx.getWebSockets():
            try:
                info = socket.deserializeAttachment() or {}
                if info.get("kind") == "device" and info.get("device_id") != source_device:
                    socket.send(payload)
            except Exception:
                pass

    def _rtc_broadcast(self, payload, exclude_peer=None, target_peer=None):
        message = json.dumps(payload, separators=(",", ":"))
        for socket in self.ctx.getWebSockets():
            try:
                info = socket.deserializeAttachment() or {}
                peer_id = str(info.get("rtc_peer_id") or "")
                if info.get("rtc_room") != "defenx-global" or not peer_id:
                    continue
                if exclude_peer and peer_id == exclude_peer:
                    continue
                if target_peer and peer_id != target_peer:
                    continue
                socket.send(message)
            except Exception:
                pass

    def _vision_owner(self):
        for socket in self.ctx.getWebSockets():
            try:
                info = socket.deserializeAttachment() or {}
                if info.get("rtc_room") == "defenx-global" and info.get("vision_owner"):
                    return str(info.get("rtc_peer_id") or "")
            except Exception:
                pass
        return ""

    def _handle_vision_message(self, ws, data, attachment):
        action = str(data.get("type") or "").lower()
        peer_id = str(attachment.get("rtc_peer_id") or "")
        owner = self._vision_owner()
        if action == "vision_claim":
            if owner and owner != peer_id:
                ws.send(json.dumps({"type": "vision_owner", "granted": False, "owner": owner, "reason": "scanner already active"}, separators=(",", ":")))
                return
            attachment["vision_owner"] = True
            ws.serializeAttachment(attachment)
            self._rtc_broadcast({"type": "vision_owner", "granted": True, "owner": peer_id})
            return
        if action == "vision_release":
            attachment["vision_owner"] = False
            ws.serializeAttachment(attachment)
            self._rtc_broadcast({"type": "vision_owner", "granted": False, "owner": ""})
            return
        if action != "vision_snapshot" or not attachment.get("vision_owner"):
            return
        if len(json.dumps(data, separators=(",", ":"))) > 28000:
            return
        def clean_box(value):
            if not isinstance(value, dict):
                return None
            try:
                box = {key: float(value[key]) for key in ("x1", "y1", "x2", "y2")}
            except (KeyError, TypeError, ValueError):
                return None
            if not all(math.isfinite(number) and 0 <= number <= 1 for number in box.values()):
                return None
            if box["x2"] <= box["x1"] or box["y2"] <= box["y1"]:
                return None
            return box
        detections = []
        for item in data.get("detections", [])[:80] if isinstance(data.get("detections"), list) else []:
            if not isinstance(item, dict):
                continue
            box = clean_box(item.get("box"))
            if not box:
                continue
            try:
                confidence = max(0.0, min(1.0, float(item.get("confidence", 0))))
            except (TypeError, ValueError):
                continue
            try:
                class_id = int(item.get("class_id", 0))
            except (TypeError, ValueError):
                continue
            detections.append({"class_id": class_id, "class_name": str(item.get("class_name") or "object")[:32], "confidence": confidence, "box": box})
        faces = []
        for item in data.get("faces", [])[:30] if isinstance(data.get("faces"), list) else []:
            if not isinstance(item, dict):
                continue
            box = clean_box(item.get("box"))
            if not box:
                continue
            status = str(item.get("match_status") or "unknown")
            if status not in {"recognized", "unknown", "unverified"}:
                status = "unknown"
            faces.append({"match_status": status, "box": box})
        self._rtc_broadcast({"type": "vision_snapshot", "peer_id": peer_id, "detections": detections, "faces": faces}, exclude_peer=peer_id)

    def _handle_rtc_message(self, ws, data, attachment):
        action = str(data.get("type") or "").lower()
        peer_id = str(attachment.get("rtc_peer_id") or "")
        if action == "rtc_join":
            requested = str(data.get("peer_id") or "")
            if len(requested) < 16 or len(requested) > 64 or not all(
                ch.isalnum() or ch in "_-" for ch in requested
            ):
                ws.send(json.dumps({"type": "rtc_error", "error": "Invalid camera peer ID"}))
                return
            for socket in self.ctx.getWebSockets():
                try:
                    info = socket.deserializeAttachment() or {}
                    if info.get("id") != attachment.get("id") and info.get("rtc_room") == "defenx-global" and info.get("rtc_peer_id") == requested:
                        ws.send(json.dumps({"type": "rtc_error", "error": "Camera peer ID already connected"}))
                        return
                except Exception:
                    pass
            attachment["rtc_peer_id"] = requested
            attachment["rtc_room"] = "defenx-global"
            attachment["rtc_camera"] = False
            ws.serializeAttachment(attachment)
            peers = []
            for socket in self.ctx.getWebSockets():
                try:
                    info = socket.deserializeAttachment() or {}
                    other_id = str(info.get("rtc_peer_id") or "")
                    if info.get("rtc_room") == "defenx-global" and other_id and other_id != requested:
                        peers.append({"id": other_id, "camera": bool(info.get("rtc_camera"))})
                except Exception:
                    pass
            ws.send(json.dumps({"type": "rtc_peer_list", "peers": peers}, separators=(",", ":")))
            self._rtc_broadcast(
                {"type": "rtc_peer_joined", "peer": {"id": requested, "camera": False}},
                exclude_peer=requested,
            )
            return

        if not peer_id or attachment.get("rtc_room") != "defenx-global":
            ws.send(json.dumps({"type": "rtc_error", "error": "Join camera room first"}))
            return

        if action == "rtc_camera":
            active = bool(data.get("active"))
            attachment["rtc_camera"] = active
            ws.serializeAttachment(attachment)
            self._rtc_broadcast({
                "type": "rtc_camera",
                "peer_id": peer_id,
                "active": active,
            }, exclude_peer=peer_id)
            return

        if action == "rtc_signal":
            target = str(data.get("target") or "")
            signal = data.get("signal")
            if (not target or target == peer_id or not isinstance(signal, dict)
                    or str(signal.get("type") or "") not in {"offer", "answer", "ice"}
                    or len(json.dumps(signal, separators=(",", ":"))) > 64000):
                ws.send(json.dumps({"type": "rtc_error", "error": "Invalid camera signaling message"}))
                return
            self._rtc_broadcast({
                "type": "rtc_signal",
                "from": peer_id,
                "signal": signal,
            }, target_peer=target)
            return

    async def webSocketMessage(self, ws, message):
        attachment = ws.deserializeAttachment() or {}
        if attachment.get("kind") == "device":
            try:
                data = json.loads(str(message))
            except Exception:
                ws.send(json.dumps({"type": "device_error", "error": "Invalid message"}))
                return
            await self._device_websocket_message(ws, data, attachment)
            return
        cookie = str(attachment.get("cookie") or "")

        try:
            data = json.loads(str(message))
        except Exception:
            ws.send(json.dumps({"type": "error", "error": "Invalid message"}))
            return

        action = str(data.get("type") or "").lower()
        if action == "ping":
            ws.send(json.dumps({"type": "pong", "t": data.get("t")}))
            return
        if action in {"rtc_join", "rtc_camera", "rtc_signal", "phone_gps", "vision_claim", "vision_release", "vision_snapshot"}:
            if not cookie:
                ws.send(json.dumps({"type": "rtc_error", "error": "Authentication required"}))
                return
            # Validate on join and refresh the session check at most every 30 seconds.
            # ICE candidates can arrive in bursts; checking every candidate would add
            # avoidable API latency and make camera startup noticeably slower.
            checked_at = int(attachment.get("rtc_auth_checked_at") or 0)
            if action == "rtc_join" or int(time.time()) - checked_at >= 30:
                try:
                    auth_request = js.Request.new(
                        "https://defenx.internal/api/me",
                        {"method": "GET", "headers": {"Cookie": cookie, "Accept": "application/json"}},
                    )
                    auth_response = await self.ctx.exports.Default.fetch(auth_request)
                    if int(auth_response.status) >= 400:
                        ws.send(json.dumps({"type": "rtc_error", "error": "Authentication expired"}))
                        return
                    attachment["rtc_auth_checked_at"] = int(time.time())
                    ws.serializeAttachment(attachment)
                except Exception:
                    ws.send(json.dumps({"type": "rtc_error", "error": "Camera authorization unavailable"}))
                    return
            if action == "phone_gps":
                self._handle_phone_gps_message(ws, data, attachment)
            elif action.startswith("vision_"):
                self._handle_vision_message(ws, data, attachment)
            else:
                self._handle_rtc_message(ws, data, attachment)
            return
        if action not in {"command", "mode"}:
            return
        if not cookie:
            ws.send(json.dumps({"type": "command-error", "error": "Authentication required"}))
            return

        # Re-check the session before each state-changing WebSocket command so
        # logging out or invalidating the session immediately removes control.
        try:
            js = __import__("js")
            auth_request = js.Request.new(
                "https://defenx.internal/api/me",
                {
                    "method": "GET",
                    "headers": {"Cookie": cookie, "Accept": "application/json"},
                },
            )
            auth_response = await self.ctx.exports.Default.fetch(auth_request)
            if int(auth_response.status) >= 400:
                ws.send(json.dumps({"type": "command-error", "error": "Authentication expired"}))
                return
        except Exception:
            ws.send(json.dumps({"type": "command-error", "error": "Authentication service unavailable"}))
            return

        path = "/api/command" if action == "command" else "/api/mode"
        body = (
            {"command": str(data.get("command") or "STOP").upper()}
            if action == "command"
            else {"mode": str(data.get("mode") or "MANUAL").upper()}
        )

        # Loop back into the same Worker/Flask API. This keeps authorization,
        # audit logging and command validation in the existing application.
        try:
            request = __import__("js").Request.new(
                "https://defenx.internal" + path,
                {
                    "method": "POST",
                    "headers": {
                        "Cookie": cookie,
                        "Content-Type": "application/json",
                    },
                    "body": json.dumps(body),
                },
            )
            response = await self.ctx.exports.Default.fetch(request)
            result = json.loads(await response.text())
        except Exception:
            ws.send(json.dumps({
                "type": "command-error",
                "error": "Realtime command service unavailable"
            }))
            return

        if int(response.status) >= 400:
            ws.send(json.dumps({
                "type": "command-error",
                "error": result.get("error") or "Rejected"
            }))
            return

        if result.get("telemetry"):
            await self.set_state(result["telemetry"])

        self._broadcast({
            "type": "camera-command",
            "command": body.get("command"),
            "source": "instant"
        }) if action == "command" else None

        ws.send(json.dumps({
            "type": "ack",
            "action": action,
            "value": body.get("command") or body.get("mode")
        }))

    async def webSocketClose(self, ws, code, reason, wasClean):
        attachment = ws.deserializeAttachment() or {}
        session_id = attachment.get("id")
        peer_id = str(attachment.get("rtc_peer_id") or "")
        if peer_id and attachment.get("vision_owner"):
            self._rtc_broadcast({"type": "vision_owner", "granted": False, "owner": ""})
        if peer_id:
            self._rtc_broadcast({"type": "rtc_peer_left", "peer_id": peer_id}, exclude_peer=peer_id)
        if attachment.get("phone_gps") and session_id:
            self._broadcast_operator({
                "type": "phone_gps", "active": False, "session_id": str(session_id),
            }, exclude_session=str(session_id))
        if session_id:
            self.sessions.pop(session_id, None)
        try:
            ws.close(code, reason)
        except Exception:
            pass


class Default(WorkerEntrypoint):
    """Cloudflare entrypoint.

    Authentication is handled here because Cloudflare's Worker Fetch API is
    asynchronous. This prevents Flask's synchronous WSGI handler from trying
    to block on a JavaScript Fetch promise, which causes Worker error 1101.
    """

    @staticmethod
    def _env_value(env, name, default=""):
        try:
            value = getattr(env, name)
            return str(value if value is not None else default)
        except Exception:
            return default

    @staticmethod
    def _normalize_login(value):
        return "".join(ch for ch in str(value or "").upper() if ch.isalnum())

    def _configure_app_secret(self):
        """Synchronize Flask's signing key with the live Worker bindings."""
        secret = self._env_value(self.env, "SESSION_SECRET")
        if not secret:
            seed = (
                self._env_value(self.env, "ROVER_DEVICE_TOKEN")
                or self._env_value(self.env, "ADMIN_PASSWORD")
                or self._env_value(self.env, "ADMIN_PASSWORD_HASH")
                or self._env_value(self.env, "FRIEND_MAHANTESH_PASSWORD_HASH")
                or self._env_value(self.env, "FRIEND_DHANUSH_PASSWORD_HASH")
                or self._env_value(self.env, "FRIEND4_PASSWORD_HASH")
            )
            if seed:
                secret = "defenx-session-" + hashlib.sha256(seed.encode("utf-8")).hexdigest()
        if secret:
            app.secret_key = secret
            return True
        return False

    @staticmethod
    def _make_user(username, role, display_name=None, can_manage_users=False, user_id=None):
        username = str(username or "").strip().upper()
        role = str(role or "user").strip().lower()
        return {
            "id": str(user_id or f"local-{username.lower()}"),
            "username": username,
            "display_name": str(display_name or username)[:120],
            "role": role,
            "enabled": True,
            "can_control": True,
            "can_manage_users": bool(can_manage_users),
            "created_at": None,
            "last_login_at": None,
        }

    def _local_authenticate(self, env, username, password):
        key = self._normalize_login(username)
        admin_name = self._env_value(env, "ADMIN_USERNAME", ADMIN_USERNAME).strip().upper() or "ADMIN"
        admin_password = self._env_value(env, "ADMIN_PASSWORD")
        admin_hash = self._env_value(env, "ADMIN_PASSWORD_HASH")
        admin_aliases = {
            self._normalize_login(admin_name), "ADMIN", "ADMIN-1", "ADMINISTRATOR",
            "DEFENXADMIN", "DEFENXADMINISTRATOR", "ROVERADMIN", "ROVERADMINISTRATOR",
            "ADMINUSER", "ADMINUSERID",
        }
        # A configured admin secret must remain a valid admin credential even
        # when Hyperdrive is bound. A binding may exist before Neon is reachable;
        # its presence must not silently disable the environment admin account.
        if key in admin_aliases:
            valid = bool(admin_password) and hmac.compare_digest(password, admin_password)
            if not valid and admin_hash:
                try:
                    valid = check_password_hash(admin_hash, password)
                except Exception:
                    valid = False
            if valid:
                return self._make_user(
                    admin_name, "admin", "ROVER Administrator",
                    can_manage_users=True, user_id="env-admin"
                )
        # DEFENX is admin-only: environment-configured friend credentials and
        # database-managed regular-user accounts are intentionally not accepted.
        return None

    async def _legacy_authenticate(self, username, password):
        if not LEGACY_AUTH_ENABLED or not LEGACY_AUTH_URL:
            return None
        try:
            from pyodide.ffi import to_js
            legacy_headers = js.Object.fromEntries(to_js({
                "Content-Type": "application/json",
                "Accept": "application/json",
            }))
            legacy_payload = json.dumps({
                "username": str(username or "").strip(),
                "password": str(password or ""),
            })

            # Pyodide does not automatically turn a Python dict into a plain
            # JavaScript object when passed as fetch init options. Convert the
            # headers explicitly and pass the remaining options as keywords.
            # Otherwise this branch can terminate the Worker with error 1101.
            fetch_options = {
                "method": "POST",
                "headers": legacy_headers,
                "body": legacy_payload,
            }
            try:
                fetch_options["signal"] = js.AbortSignal.timeout(5000)
            except BaseException:
                pass
            response = await js_fetch(
                LEGACY_AUTH_URL,
                method=fetch_options["method"],
                headers=fetch_options["headers"],
                body=fetch_options["body"],
                signal=fetch_options.get("signal"),
            )
            raw = await response.text()
            data = json.loads(str(raw or "{}"))
            status = int(response.status)
            if status in {401, 403}:
                # The legacy service explicitly rejected the credentials.
                return None
            if status < 200 or status >= 300:
                print(f"DEFENX legacy login service returned HTTP {status}")
                return {"_auth_unavailable": True}
            user = data.get("user") if isinstance(data, dict) else None
            if not data.get("ok") or not isinstance(user, dict):
                return None
            username_value = str(user.get("username") or "").strip().upper()
            role = str(user.get("role") or "user").strip().lower()
            configured_admin = self._env_value(self.env, "ADMIN_USERNAME", ADMIN_USERNAME).strip().upper() or "ADMIN"
            if not username_value or role != "admin" or self._normalize_login(username_value) != self._normalize_login(configured_admin):
                return None
            return {
                "id": str(user.get("id") or f"legacy-{username_value.lower()}"),
                "username": username_value,
                "display_name": str(user.get("display_name") or username_value)[:120],
                "role": role,
                "enabled": bool(user.get("enabled", True)),
                "can_control": bool(user.get("can_control", True)),
                "can_manage_users": bool(user.get("can_manage_users", False)),
                "created_at": user.get("created_at"),
                "last_login_at": None,
            }
        except BaseException as exc:
            # JavaScript Fetch/Promise failures can cross the Pyodide boundary
            # as non-Exception BaseException subclasses. Fail closed so a
            # recognized username cannot crash the entire Worker request.
            print(f"DEFENX legacy login fetch failed: {type(exc).__name__}")
            return {"_auth_unavailable": True}

    @staticmethod
    def _session_cookie(user, auth_source="environment"):
        serializer = app.session_interface.get_signing_serializer(app)
        if serializer is None:
            return None
        # Flask's request guard uses these fields to decide whether to validate
        # a DB session version or accept a trusted legacy-provider session.
        session_data = {
            "fallback_user": user,
            "user_cache": user,
            "auth_source": auth_source,
            "auth_version": int(user.get("auth_version", 0)),
            "audit_session_id": str(uuid.uuid4()),
            "dashboard_entry": True,
        }
        return serializer.dumps(session_data)

    @staticmethod
    def _session_cookie_from_request(request):
        cookie_name = str(app.config.get("SESSION_COOKIE_NAME", "session"))
        for part in str(request.headers.get("Cookie") or "").split(";"):
            name, sep, value = part.strip().partition("=")
            if name == cookie_name and sep and value:
                return value
        return None

    @staticmethod
    def _valid_session_cookie(cookie):
        if not cookie:
            return False
        try:
            serializer = app.session_interface.get_signing_serializer(app)
            if serializer is None:
                return False
            serializer.loads(cookie, max_age=int(app.permanent_session_lifetime.total_seconds()))
            return True
        except Exception:
            return False

    @staticmethod
    def _needs_revocation_check(path):
        if path in {"/", "/index.html", "/face-lab", "/face-lab/", "/face-lab/index.html"}:
            return True
        return path.startswith("/api/") and path not in {
            "/api/login", "/api/ping", "/api/health", "/api/logout"
        }

    async def _login_edge_rate_limited(self, request):
        """Use Cloudflare's shared rate-limit binding in addition to local throttling."""
        try:
            limiter = self.env.LOGIN_RATE_LIMITER
            ip = str(request.headers.get("CF-Connecting-IP") or "unknown")
            result = await limiter.limit({"key": ip})
            return not bool(result.success)
        except Exception as exc:
            # Keep the app available in local/test runtimes without this binding;
            # production config declares it and the Flask limiter remains a fallback.
            print(f"DEFENX edge login limiter unavailable: {type(exc).__name__}")
            return False

    async def _record_auth_event(self, user, action, session_id, request, details):
        """Write Worker-authenticated sessions directly to the shared Durable Object."""
        if not isinstance(user, dict) or action not in {"LOGIN", "LOGOUT"} or not session_id:
            return False
        now = int(time.time())
        event = {
            "id": f"worker-{now}-{uuid.uuid4().hex}",
            "username": str(user.get("username") or "UNKNOWN"),
            "display_name": str(user.get("display_name") or user.get("username") or "UNKNOWN"),
            "role": str(user.get("role") or "user"),
            "action": action,
            "details": details,
            "session_id": str(session_id),
            "ip_address": str(request.headers.get("CF-Connecting-IP") or request.headers.get("X-Forwarded-For") or "")[:120],
            "user_agent": str(request.headers.get("User-Agent") or "")[:500],
            "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)),
            "expires_at": now + 7 * 24 * 60 * 60,
        }
        try:
            hub = self.env.REALTIME_HUB.getByName("defenx-global")
            return bool(await hub.append_login_event(event))
        except BaseException as exc:
            print(f"DEFENX {action.lower()} audit write failed: {type(exc).__name__}")
            return False

    async def _handle_login_location(self, request):
        cookie = self._session_cookie_from_request(request)
        if not cookie or not self._valid_session_cookie(cookie):
            return self._json_response({"ok": False, "error": "Authentication required"}, 401)
        try:
            serializer = app.session_interface.get_signing_serializer(app)
            session_data = serializer.loads(
                cookie, max_age=int(app.permanent_session_lifetime.total_seconds())
            )
            user = session_data.get("fallback_user") or session_data.get("user_cache")
            session_id = str(session_data.get("audit_session_id") or "")
            if not isinstance(user, dict) or not session_id:
                return self._json_response({"ok": False, "error": "Authenticated login session not found"}, 401)
            session_hash = hashlib.sha256(cookie.encode("utf-8")).hexdigest()
            hub = self.env.REALTIME_HUB.getByName("defenx-global")
            if await hub.is_session_revoked(session_hash, int(time.time())):
                return self._json_response({"ok": False, "error": "Session expired"}, 401)
            try:
                data = json.loads(str(await request.text() or "{}"))
            except Exception:
                data = {}
            if not isinstance(data, dict):
                return self._json_response({"ok": False, "error": "Invalid location payload"}, 400)
            location = {
                "latitude": data.get("latitude"),
                "longitude": data.get("longitude"),
                "accuracy_m": data.get("accuracy_m"),
                "captured_at": data.get("captured_at"),
            }
            saved = await hub.update_login_event_location(session_id, location)
            if not saved:
                return self._json_response({
                    "ok": False,
                    "saved": False,
                    "error": "The login audit record is not available yet. Location will be retried.",
                }, 409)
            return self._json_response({"ok": True, "saved": True})
        except BaseException as exc:
            print(f"DEFENX login location audit failed: {type(exc).__name__}")
            return self._json_response({"ok": False, "error": "Could not save login location"}, 503)

    def _login_response(self, user, auth_source="environment"):
        # Use the same response constructor for both error and success paths.
        # This avoids runtime differences in Response.json() when Set-Cookie
        # is present, which could otherwise turn a successful login into HTTP 500.
        if not user:
            body = {
                "ok": False,
                "error": "Invalid login ID or password.",
                "field": "username",
            }
            return Response(
                json.dumps(body, separators=(",", ":")),
                status=401,
                headers={
                    "Content-Type": "application/json; charset=utf-8",
                    "Cache-Control": "no-store",
                },
            )

        try:
            cookie = self._session_cookie(user, auth_source=auth_source)
        except Exception as exc:
            print(f"DEFENX session creation failed: {type(exc).__name__}")
            cookie = None
        if not cookie:
            return Response(
                json.dumps({
                    "ok": False,
                    "error": "Authentication service unavailable.",
                }, separators=(",", ":")),
                status=503,
                headers={
                    "Content-Type": "application/json; charset=utf-8",
                    "Cache-Control": "no-store",
                },
            )

        secure = self._env_value(self.env, "COOKIE_SECURE", "1") != "0"
        secure_flag = "; Secure" if secure else ""
        headers = {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "Set-Cookie": (
                f"rover_session={cookie}; Max-Age=43200; Path=/; "
                f"HttpOnly; SameSite=Lax{secure_flag}"
            ),
        }
        body = {"ok": True, "user": user, "db_connected": False}
        return Response(
            json.dumps(body, separators=(",", ":")),
            status=200,
            headers=headers,
        )

    async def _handle_login(self, request):
        try:
            fallback_request = request.clone()
        except Exception:
            fallback_request = None
        try:
            try:
                data = json.loads(str(await request.text() or "{}"))
            except Exception:
                data = {}
            username = str(data.get("username") or "").strip()
            password = str(data.get("password") or "")
            if not username or not password:
                return Response(
                    json.dumps({"ok": False, "error": "Enter login ID and password."}),
                    status=400,
                    headers={"Content-Type": "application/json", "Cache-Control": "no-store"},
                )

            admin_name = self._env_value(self.env, "ADMIN_USERNAME", ADMIN_USERNAME).strip().upper() or "ADMIN"
            admin_aliases = {
                self._normalize_login(admin_name), "ADMIN", "ADMIN-1", "ADMINISTRATOR",
                "DEFENXADMIN", "DEFENXADMINISTRATOR", "ROVERADMIN", "ROVERADMINISTRATOR",
                "ADMINUSER", "ADMINUSERID",
            }
            approved_users = {"MAHANTESH", "DHANUSH", "MAMLESHWAR"}
            normalized_username = self._normalize_login(username)
            approved_user_ids = {self._normalize_login(name) for name in approved_users}
            if normalized_username not in admin_aliases and normalized_username not in approved_user_ids:
                return self._login_response(None)

            # Admin credentials may be checked locally. Approved rover users
            # continue through Flask's durable PostgreSQL authentication path.
            user = self._local_authenticate(self.env, username, password)
            if user:
                response = self._login_response(user)
                if int(response.status) == 200:
                    try:
                        cookie_header = str(response.headers.get("Set-Cookie") or "")
                        cookie_value = cookie_header.split(";", 1)[0].split("=", 1)[1]
                        serializer = app.session_interface.get_signing_serializer(app)
                        session_data = serializer.loads(cookie_value)
                        await self._record_auth_event(
                            user, "LOGIN", session_data.get("audit_session_id"), request,
                            "Successful login"
                        )
                    except BaseException as exc:
                        print(f"DEFENX login audit setup failed: {type(exc).__name__}")
                return response

            # Local/DB authentication gets priority over the optional legacy
            # provider so old passwords cannot bypass a local reset.
            if fallback_request is None:
                return Response(
                    json.dumps({
                        "ok": False,
                        "error": "Authentication service temporarily unavailable. Please try again.",
                    }, separators=(",", ":")),
                    status=503,
                    headers={"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"},
                )
            fallback_response = await wsgi.fetch(app, fallback_request, self.env)
            fallback_status = int(fallback_response.status)
            # A transient Neon/Hyperdrive failure can be returned by Flask as
            # an HTML 500 response instead of raising across the Pyodide bridge.
            # Never leak that response from the login API: normalize backend
            # failures to a retryable, no-store JSON 503 for the client/CI.
            if fallback_status >= 500:
                print(f"DEFENX database-backed login returned HTTP {fallback_status}")
                return Response(
                    json.dumps({
                        "ok": False,
                        "error": "Authentication service temporarily unavailable. Please try again.",
                    }, separators=(",", ":")),
                    status=503,
                    headers={
                        "Content-Type": "application/json; charset=utf-8",
                        "Cache-Control": "no-store",
                        "Retry-After": "3",
                    },
                )
            if fallback_status == 200:
                # Mirror the Flask/Neon login into the shared audit store so a
                # later consented browser GPS fix can update this exact session.
                try:
                    cookie_header = str(fallback_response.headers.get("Set-Cookie") or "")
                    cookie_value = cookie_header.split(";", 1)[0].split("=", 1)[1]
                    serializer = app.session_interface.get_signing_serializer(app)
                    session_data = serializer.loads(cookie_value)
                    fallback_user = session_data.get("fallback_user") or session_data.get("user_cache")
                    if isinstance(fallback_user, dict):
                        await self._record_auth_event(
                            fallback_user, "LOGIN", session_data.get("audit_session_id"),
                            request, "Successful login"
                        )
                except BaseException as exc:
                    print(f"DEFENX database login audit mirror failed: {type(exc).__name__}")
            if fallback_status != 401:
                return fallback_response
            try:
                local_error = json.loads(str(await fallback_response.clone().text() or "{}"))
            except Exception:
                local_error = {}
            if local_error.get("field") != "username":
                return fallback_response

            # Approved rover accounts are authenticated only by the durable
            # PostgreSQL account store. Never send them to the legacy provider:
            # it is admin-only, and an unavailable legacy endpoint must not
            # turn an ordinary invalid rover password into HTTP 503.
            if normalized_username in approved_user_ids:
                return fallback_response

            legacy_user = await self._legacy_authenticate(username, password)
            if legacy_user:
                if legacy_user.get("_auth_unavailable"):
                    return Response(
                        json.dumps({
                            "ok": False,
                            "error": "Authentication service temporarily unavailable. Please try again.",
                        }, separators=(",", ":")),
                        status=503,
                        headers={"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"},
                    )
                response = self._login_response(legacy_user, auth_source="legacy")
                if int(response.status) == 200:
                    try:
                        cookie_header = str(response.headers.get("Set-Cookie") or "")
                        cookie_value = cookie_header.split(";", 1)[0].split("=", 1)[1]
                        serializer = app.session_interface.get_signing_serializer(app)
                        session_data = serializer.loads(cookie_value)
                        await self._record_auth_event(
                            legacy_user, "LOGIN", session_data.get("audit_session_id"), request,
                            "Successful login"
                        )
                    except BaseException as exc:
                        print(f"DEFENX legacy login audit setup failed: {type(exc).__name__}")
                return response
            return fallback_response
        except BaseException as exc:
            print(f"DEFENX login handler recovered from {type(exc).__name__}")
            return Response(
                json.dumps({
                    "ok": False,
                    "error": "Authentication service temporarily unavailable. Please try again.",
                }, separators=(",", ":")),
                status=503,
                headers={
                    "Content-Type": "application/json; charset=utf-8",
                    "Cache-Control": "no-store",
                },
            )

    @staticmethod
    def _json_response(payload, status=200, extra_headers=None):
        """Build a no-store JSON response for Worker-owned API routes."""
        headers = {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
        }
        if isinstance(extra_headers, dict):
            headers.update(extra_headers)
        return Response(json.dumps(payload, separators=(",", ":")), status=status, headers=headers)

    async def _handle_yolo_detect(self, request):
        """Hosted YOLO proxy: browser frame in, normalized detections out.

        Secrets (YOLO_API_KEY / YOLO_API_URL) come only from Worker bindings and
        are never logged or returned. Detection only: no identification.
        """
        import yolo_proxy
        try:
            declared = int(str(request.headers.get("Content-Length") or "0") or 0)
            if declared > yolo_proxy.MAX_IMAGE_BYTES:
                raise yolo_proxy.YoloError("Image is too large (limit 1.5 MB).", 413, "image_too_large")
            buffer = await request.arrayBuffer()
            raw = bytes(buffer.to_py()) if hasattr(buffer, "to_py") else bytes(buffer)
            image = yolo_proxy.decode_image(raw, request.headers.get("Content-Type"))
            url, headers, body = yolo_proxy.build_upstream(
                self._env_value(self.env, "YOLO_API_URL"),
                self._env_value(self.env, "YOLO_API_KEY"),
                image,
            )
            try:
                upstream = js.Request.new(url, {"method": "POST", "headers": headers, "body": body.decode("ascii")})
                upstream_response = await js.fetch(upstream)
                status = int(upstream_response.status)
                text = str(await upstream_response.text() or "")
            except BaseException as exc:
                # Log only the exception class: the message/URL could contain the key.
                print(f"DEFENX hosted YOLO upstream fetch failed: {type(exc).__name__}")
                raise yolo_proxy.YoloError("Hosted YOLO could not be reached.", 502, "upstream_unreachable")
            if status < 200 or status >= 300:
                print(f"DEFENX hosted YOLO upstream HTTP {status}")
                raise yolo_proxy.map_upstream_status(status)
            try:
                payload = json.loads(text)
            except ValueError:
                raise yolo_proxy.YoloError("Hosted YOLO returned an unreadable response.", 502, "bad_upstream_response")
            return self._json_response(yolo_proxy.normalize_response(payload))
        except yolo_proxy.YoloError as err:
            extra = {"Retry-After": "5"} if err.status == 429 else None
            return self._json_response({"ok": False, "error": err.message, "code": err.code}, err.status, extra)

    async def fetch(self, request):
        # Parse the route first, then guard Worker-level setup as well as the
        # handler. A failure before _handle_login starts must not leak through
        # as an opaque platform HTTP 500.
        url = urlparse(request.url)
        try:
            # Pass this request's actual Cloudflare bindings into the Flask
            # module. The module-level workers.env proxy is not reliable in
            # every Python Worker runtime context; without this assignment,
            # Flask cannot see HYPERDRIVE and reports the database as unconfigured.
            import app as rover_app
            rover_app.sync_worker_bindings(self.env)
            self._configure_app_secret()

            # Signed Flask cookies are stateless; revoke them in Durable Object
            # storage so copied cookies and existing WebSockets stop working after logout.
            session_cookie = self._session_cookie_from_request(request)
            valid_session_cookie = self._valid_session_cookie(session_cookie)
            session_hash = (
                hashlib.sha256(session_cookie.encode("utf-8")).hexdigest()
                if valid_session_cookie else None
            )
            if session_hash and url.path == "/api/logout" and str(request.method).upper() == "POST":
                hub = self.env.REALTIME_HUB.getByName("defenx-global")
                revoked = await hub.revoke_session(session_hash, int(time.time()) + 43200)
                if not revoked:
                    return Response(
                        json.dumps({"ok": False, "error": "Secure logout is temporarily unavailable. Please retry."}),
                        status=503,
                        headers={"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"},
                    )
            elif session_hash and self._needs_revocation_check(url.path):
                hub = self.env.REALTIME_HUB.getByName("defenx-global")
                try:
                    revoked = await hub.is_session_revoked(session_hash, int(time.time()))
                except BaseException:
                    return Response(
                        json.dumps({"ok": False, "error": "Session security check unavailable. Please retry."}),
                        status=503,
                        headers={"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"},
                    )
                if revoked:
                    # Browser page navigations must return to the login screen,
                    # not display the API-style JSON error as a blank website.
                    # Keep JSON 401 responses for API callers.
                    if url.path in {"/", "/index.html", "/face-lab", "/face-lab/", "/face-lab/index.html"}:
                        return Response(
                            "",
                            status=302,
                            headers={
                                "Location": "/secure-login?ui=20261005",
                                "Set-Cookie": "rover_session=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; HttpOnly; Secure; SameSite=Lax",
                                "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
                                "Pragma": "no-cache",
                                "Expires": "0",
                            },
                        )
                    return Response(
                        json.dumps({"ok": False, "error": "Session expired. Please sign in again."}),
                        status=401,
                        headers={"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"},
                    )

            if url.path == "/api/yolo/detect" and str(request.method).upper() == "POST":
                if not valid_session_cookie:
                    return self._json_response({"ok": False, "error": "Authentication required"}, 401)
                return await self._handle_yolo_detect(request)

            if url.path == "/api/rtc/ice-config":
                if not valid_session_cookie:
                    return Response(
                        json.dumps({"ok": False, "error": "Authentication required"}),
                        status=401,
                        headers={"Content-Type": "application/json", "Cache-Control": "no-store"},
                    )
                turn_key_id = self._env_value(self.env, "RTC_TURN_KEY_ID")
                turn_api_token = self._env_value(self.env, "RTC_TURN_API_TOKEN")
                if turn_key_id and turn_api_token:
                    try:
                        turn_request = js.Request.new(
                            "https://rtc.live.cloudflare.com/v1/turn/keys/"
                            + turn_key_id + "/credentials/generate-ice-servers",
                            {
                                "method": "POST",
                                "headers": {
                                    "Authorization": "Bearer " + turn_api_token,
                                    "Content-Type": "application/json",
                                    "Accept": "application/json",
                                },
                                "body": json.dumps({"ttl": 86400}),
                            },
                        )
                        turn_response = await js.fetch(turn_request)
                        turn_data = json.loads(str(await turn_response.text() or "{}"))
                        if int(turn_response.status) < 200 or int(turn_response.status) >= 300:
                            raise RuntimeError("TURN credential service rejected request")
                        ice_servers = turn_data.get("iceServers")
                        if not isinstance(ice_servers, list) or not ice_servers:
                            raise RuntimeError("TURN credential response missing ICE servers")
                        # Port 53 is blocked by several browsers/ISPs; trickle ICE
                        # makes the primary UDP/TCP/TLS URLs sufficient.
                        for server in ice_servers:
                            urls = server.get("urls") if isinstance(server, dict) else None
                            if isinstance(urls, list):
                                server["urls"] = [
                                    item for item in urls
                                    if not str(item).split("?")[0].endswith(":53")
                                ]
                        return Response(
                            json.dumps({
                                "ok": True,
                                "iceServers": ice_servers,
                                "turnEnabled": True,
                            }, separators=(",", ":")),
                            status=200,
                            headers={
                                "Content-Type": "application/json; charset=utf-8",
                                "Cache-Control": "no-store",
                            },
                        )
                    except BaseException as exc:
                        print(f"DEFENX TURN credential request failed: {type(exc).__name__}")
                return Response(
                    json.dumps({
                        "ok": True,
                        "iceServers": [{"urls": ["stun:stun.cloudflare.com:3478"]}],
                        "turnEnabled": False,
                    }, separators=(",", ":")),
                    status=200,
                    headers={
                        "Content-Type": "application/json; charset=utf-8",
                        "Cache-Control": "no-store",
                    },
                )

            if url.path == "/api/ws":
                upgrade = str(request.headers.get("Upgrade") or "").lower()
                if upgrade != "websocket":
                    return Response("Expected WebSocket", status=426)
                stub = self.env.REALTIME_HUB.getByName("defenx-global")
                return await stub.fetch(request)

            if url.path == "/api/login-location" and str(request.method).upper() == "POST":
                if not valid_session_cookie:
                    return self._json_response({"ok": False, "error": "Authentication required"}, 401)
                return await self._handle_login_location(request)

            if url.path == "/api/login" and str(request.method).upper() == "POST":
                if await self._login_edge_rate_limited(request):
                    return Response(
                        json.dumps({"ok": False, "error": "Too many login attempts. Please wait before trying again."}),
                        status=429,
                        headers={
                            "Content-Type": "application/json; charset=utf-8",
                            "Cache-Control": "no-store",
                            "Retry-After": "60",
                        },
                    )
                return await self._handle_login(request)

            # Flask owns page access decisions, but serving HTML or asset
            # bodies through its synchronous WSGI asset bridge can produce an
            # empty response in the deployed Python Worker. Use Flask as the
            # authorization gate for HTML routes, then stream the same-version
            # asset directly from the ASSETS binding.
            if url.path in {"/", "/index.html", "/face-lab", "/face-lab/", "/face-lab/index.html"} and str(request.method).upper() == "GET":
                flask_response = await wsgi.fetch(app, request, self.env)
                if int(flask_response.status) != 200:
                    return flask_response

                asset_path = "face-lab/index.html" if url.path.startswith("/face-lab") else "index.html"
                asset_response = await self.env.ASSETS.fetch(
                    js.Request.new(f"https://assets.local/{asset_path}")
                )
                if int(asset_response.status) != 200:
                    return asset_response

                # Keep the native Assets Response and its stream intact.
                # Headers on a Response returned by fetch() can be immutable;
                # mutating them here can terminate the Worker with error 1101.
                # HTML is a versioned Worker asset; the smoke check adds a cache
                # buster when it needs to verify the newly deployed version.
                return asset_response

            # When run_worker_first captures /face-lab/*, stream static Face Lab
            # stylesheets, scripts, and workers directly from ASSETS instead of
            # Flask's local disk fallback (which has no public/ tree in Workers).
            if url.path.startswith("/face-lab/") and str(request.method).upper() == "GET":
                subpath = url.path[len("/face-lab/"):]
                ext = subpath.rsplit(".", 1)[-1].lower() if "." in subpath else ""
                if (
                    subpath
                    and len(subpath) <= 80
                    and subpath[0].isalnum()
                    and ".." not in subpath
                    and "/" not in subpath
                    and all(ch.isalnum() or ch in "._-" for ch in subpath)
                    and ext in {"css", "js", "mjs", "svg", "png", "webp", "jpg", "jpeg"}
                ):
                    asset_response = await self.env.ASSETS.fetch(
                        js.Request.new(f"https://assets.local/face-lab/{subpath}")
                    )
                    if int(asset_response.status) != 200:
                        return asset_response
                    return asset_response

            return await wsgi.fetch(app, request, self.env)
        except BaseException as exc:
            # Treat errors crossing the Worker/Pyodide boundary as request
            # failures too, rather than letting them escape as platform HTTP 500.
            print(f"DEFENX Worker fetch recovered from {type(exc).__name__}")
            if url.path == "/api/login":
                return Response(
                    json.dumps({
                        "ok": False,
                        "error": "Authentication service temporarily unavailable. Please try again.",
                    }, separators=(",", ":")),
                    status=503,
                    headers={
                        "Content-Type": "application/json; charset=utf-8",
                        "Cache-Control": "no-store",
                    },
                )
            raise


