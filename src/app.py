from flask import Flask, Response, jsonify, request, send_from_directory, session, redirect, g
from functools import wraps
from pathlib import Path
from datetime import datetime, timezone, timedelta
from werkzeug.security import check_password_hash as _werkzeug_check_password_hash

# Cloudflare's Pyodide runtime does not expose hashlib.pbkdf2_hmac, and the
# Workers Web Crypto API (workerd) hard-caps PBKDF2 deriveBits at 100,000 iterations.
_PBKDF2_ITERATIONS = 100_000


def _pbkdf2_sha256(password, salt, iterations):
    password_bytes = str(password).encode("utf-8")
    salt_bytes = str(salt).encode("utf-8")

    # In Cloudflare's Pyodide runtime, use platform Web Crypto PBKDF2.
    # This avoids 100,000 interpreted Python HMAC rounds and stays within
    # the Workers CPU budget.
    try:
        from pyodide.ffi import run_sync, to_js
        import js

        def _u8(data):
            array = js.Uint8Array.new(len(data))
            for index, value in enumerate(data):
                array[index] = value
            return array

        def _js_object(value):
            return to_js(value, dict_converter=js.Object.fromEntries)

        async def _derive():
            key = await js.crypto.subtle.importKey(
                "raw", _u8(password_bytes), _js_object({"name": "PBKDF2"}),
                False, to_js(["deriveBits"]),
            )
            algorithm = _js_object({
                "name": "PBKDF2",
                "salt": _u8(salt_bytes),
                "iterations": int(iterations),
                "hash": "SHA-256",
            })
            bits = await js.crypto.subtle.deriveBits(algorithm, key, 256)
            return bytes(js.Uint8Array.new(bits).to_py())

        return run_sync(_derive()).hex()
    except ImportError:
        # Local Python has an optimized OpenSSL-backed implementation.
        try:
            return hashlib.pbkdf2_hmac(
                "sha256", password_bytes, salt_bytes, int(iterations)
            ).hex()
        except AttributeError:
            # Compatibility fallback for stripped-down non-Pyodide runtimes.
            block = hmac.new(
                password_bytes, salt_bytes + b"\x00\x00\x00\x01",
                hashlib.sha256,
            ).digest()
            result = bytearray(block)
            for _ in range(1, int(iterations)):
                block = hmac.new(password_bytes, block, hashlib.sha256).digest()
                for index, value in enumerate(block):
                    result[index] ^= value
            return bytes(result).hex()


def generate_password_hash(password):
    salt = os.urandom(16).hex()
    digest = _pbkdf2_sha256(password, salt, _PBKDF2_ITERATIONS)
    return f"pbkdf2:sha256:{_PBKDF2_ITERATIONS}$" + salt + "$" + digest


def check_password_hash(pwhash, password):
    try:
        method, salt, expected = str(pwhash).split("$", 2)
        if method == "disabled":
            return False
        if method.startswith("pbkdf2:sha256:"):
            iterations = int(method.rsplit(":", 1)[1])
            if iterations < 1 or iterations > 2_000_000:
                return False
            actual = _pbkdf2_sha256(password, salt, iterations)
            return hmac.compare_digest(actual, expected)
    except Exception:
        return False
    try:
        return bool(_werkzeug_check_password_hash(str(pwhash), str(password)))
    except Exception:
        return False

def _safe_equal(a, b):
    # compare_digest can raise TypeError for incompatible string input.
    try:
        return hmac.compare_digest(str(a).encode("utf-8"), str(b).encode("utf-8"))
    except Exception:
        return False
import math
import os
import base64
import time
import uuid
import json
import hmac
import hashlib
from biometric_crypto import (BiometricCryptoError, PREFIX as BIOMETRIC_CIPHER_PREFIX, decrypt_bytes as decrypt_biometric_bytes, encrypt_bytes as encrypt_biometric_bytes, key_is_valid as biometric_key_is_valid)

try:
    from workers import env as CF_ENV
    from pyodide.ffi import run_sync
    import js
    CF_FETCH = js.fetch
except Exception:
    CF_ENV = None
    CF_FETCH = None
    run_sync = None

class _CompatLock:
    def __enter__(self): return self
    def __exit__(self, exc_type, exc, tb): return False

class _CompatThreading:
    @staticmethod
    def Lock(): return _CompatLock()

threading = _CompatThreading()

def _config(name, default=None):
    value = os.environ.get(name)
    if value not in (None, ""):
        return value
    if CF_ENV is not None:
        try:
            value = getattr(CF_ENV, name)
            if value not in (None, ""):
                return value
        except Exception:
            pass
    return default

# Cloudflare Python Workers run on Pyodide, which does not ship libpq.
# psycopg therefore cannot initialize its protocol wrapper there. pg8000 is a
# pure-Python PostgreSQL driver supported by Cloudflare Hyperdrive.
psycopg = None
_psycopg_loaded = False
_DICT_ROW = object()

def _dict_row_factory():
    return psycopg.rows.dict_row if psycopg is not None else _DICT_ROW

class _Pg8000Cursor:
    def __init__(self, cursor, dict_rows=False):
        self._cursor = cursor
        self._dict_rows = dict_rows

    def __getattr__(self, name):
        return getattr(self._cursor, name)

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        self._cursor.close()
        return False

    def _convert(self, row):
        if row is None or not self._dict_rows:
            return row
        description = self._cursor.description or ()
        return {column[0]: value for column, value in zip(description, row)}

    def fetchone(self):
        return self._convert(self._cursor.fetchone())

    def fetchall(self):
        return [self._convert(row) for row in self._cursor.fetchall()]

    def execute(self, *args, **kwargs):
        self._cursor.execute(*args, **kwargs)
        return self

    def executemany(self, *args, **kwargs):
        self._cursor.executemany(*args, **kwargs)
        return self

    def fetchmany(self, size=None):
        rows = self._cursor.fetchmany() if size is None else self._cursor.fetchmany(size)
        return [self._convert(row) for row in rows]


class _Pg8000Connection:
    def __init__(self, connection):
        self._connection = connection

    def __getattr__(self, name):
        return getattr(self._connection, name)

    @property
    def autocommit(self):
        return self._connection.autocommit

    @autocommit.setter
    def autocommit(self, value):
        self._connection.autocommit = bool(value)

    def cursor(self, row_factory=None):
        return _Pg8000Cursor(self._connection.cursor(), dict_rows=row_factory is _DICT_ROW)

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        sock = getattr(self._connection, "_sock", None)
        try:
            if exc_type is None:
                if not (
                    sock is not None
                    and getattr(self._connection, "autocommit", False)
                    and not getattr(self._connection, "_in_transaction", False)
                ):
                    self._connection.commit()
            else:
                if not (
                    sock is not None
                    and not getattr(self._connection, "_in_transaction", False)
                ):
                    self._connection.rollback()
        finally:
            self._connection.close()
        return False


_PG_H_PACK = None
_PG_I_PACK = None


def _install_hyperdrive_single_sync_pipeline(connection):
    """Send Parse/Describe/Bind/Execute/Sync in one atomic packet per query.

    Stock pg8000.execute_unnamed emits three SYNC round-trips per query
    (PARSE+SYNC, DESCRIBE+SYNC, BIND+EXECUTE+SYNC). In autocommit mode over
    Cloudflare Hyperdrive transaction pooling, an intermediate ReadyForQuery('I')
    lets the pooler detach or swap the backend connection mid-query, causing
    PostgreSQL SQLSTATE 26000 (unnamed prepared statement missing) or 08P01
    (parameter count/protocol mismatch). Pipelining with one final SYNC and
    using simple queries for parameterless statements avoids mid-query detaches.
    """
    if not (
        hasattr(connection, "execute_unnamed")
        and hasattr(connection, "execute_simple")
        and hasattr(connection, "_sock")
    ):
        return connection
    try:
        import struct
        import types
        import pg8000.core as core
    except Exception:
        return connection

    global _PG_H_PACK, _PG_I_PACK
    if _PG_H_PACK is None:
        _PG_H_PACK = struct.Struct("!H").pack
        _PG_I_PACK = struct.Struct("!i").pack

    orig_execute_unnamed = connection.execute_unnamed

    def _atomic_execute_unnamed(self_conn, statement, vals=(), oids=(), stream=None):
        if stream is not None:
            return orig_execute_unnamed(statement, vals=vals, oids=oids, stream=stream)
        if not vals and not oids:
            return self_conn.execute_simple(statement)

        params = core.make_params(self_conn.py_types, vals)
        context = core.Context(statement, stream=None)
        enc = self_conn._client_encoding
        stmt_bytes = statement.encode(enc) + core.NULL_BYTE
        oids_bytes = b"".join(_PG_I_PACK(0 if oid == -1 else oid) for oid in oids)
        parse_data = core.NULL_BYTE + stmt_bytes + _PG_H_PACK(len(oids)) + oids_bytes
        desc_data = core.STATEMENT + core.NULL_BYTE
        bind_data = bytearray(
            core.NULL_BYTE + core.NULL_BYTE + _PG_H_PACK(0) + _PG_H_PACK(len(params))
        )
        for value in params:
            if value is None:
                bind_data.extend(_PG_I_PACK(-1))
            else:
                val = value.encode(enc)
                bind_data.extend(_PG_I_PACK(len(val)))
                bind_data.extend(val)
        bind_data.extend(_PG_H_PACK(0))
        exec_data = core.NULL_BYTE + _PG_I_PACK(0)
        packet = (
            core._create_message(core.PARSE, parse_data)
            + core._create_message(core.DESCRIBE, desc_data)
            + core._create_message(core.BIND, bytes(bind_data))
            + core._create_message(core.EXECUTE, exec_data)
            + core.SYNC_MSG
        )
        try:
            core._write(self_conn._sock, packet)
            core._flush(self_conn._sock)
        except ValueError as exc:
            if str(exc) == "write to closed file":
                raise core.InterfaceError("connection is closed") from exc
            raise
        except AttributeError as exc:
            if self_conn._sock is None:
                raise core.InterfaceError("connection is closed") from exc
            raise
        self_conn.handle_messages(context)
        return context

    connection.execute_unnamed = types.MethodType(_atomic_execute_unnamed, connection)
    return connection


class _Pg8000Compat:
    class rows:
        dict_row = _DICT_ROW

    def __init__(self, driver):
        self._driver = driver

    @staticmethod
    def _ssl_context_for_mode(mode):
        import ssl

        mode = str(mode or "prefer").strip().lower()
        if mode == "disable":
            return None
        if mode not in {"allow", "prefer", "require", "verify-ca", "verify-full"}:
            raise ValueError(f"Unsupported PostgreSQL sslmode: {mode}")
        context = ssl.create_default_context()
        if mode in {"allow", "require", "verify-ca"}:
            # pg8000 cannot reproduce libpq's opportunistic TLS negotiation;
            # prefer encrypted transport and retain CA validation.
            context.check_hostname = False
        return context

    def connect(self, *args, **kwargs):
        from urllib.parse import unquote, urlparse, parse_qs

        if args and isinstance(args[0], str):
            parsed = urlparse(args[0])
            if parsed.scheme not in {"postgres", "postgresql"}:
                raise ValueError("DATABASE_URL must use postgres:// or postgresql://")
            query = parse_qs(parsed.query)
            kwargs.update({
                "host": parsed.hostname,
                "port": parsed.port or 5432,
                "user": unquote(parsed.username or ""),
                "password": unquote(parsed.password or ""),
                "database": unquote(parsed.path.lstrip("/")),
            })
            if "connect_timeout" not in kwargs and query.get("connect_timeout"):
                kwargs["connect_timeout"] = query["connect_timeout"][0]
            kwargs.setdefault(
                "ssl_context",
                self._ssl_context_for_mode((query.get("sslmode") or ["prefer"])[0]),
            )

        sslmode = kwargs.pop("sslmode", None)
        if sslmode is not None:
            kwargs["ssl_context"] = self._ssl_context_for_mode(sslmode)
        else:
            # Hyperdrive's Python Workers examples connect to the binding with
            # TLS disabled on the Worker-to-Hyperdrive socket.
            kwargs.setdefault("ssl_context", None)

        autocommit = bool(kwargs.pop("autocommit", False))
        timeout = kwargs.pop("connect_timeout", kwargs.pop("timeout", 10))
        if "dbname" in kwargs:
            kwargs["database"] = kwargs.pop("dbname")
        kwargs["timeout"] = float(timeout)

        connection = self._driver.connect(**kwargs)
        connection.autocommit = autocommit
        _install_hyperdrive_single_sync_pipeline(connection)
        return _Pg8000Connection(connection)


def get_psycopg():
    global psycopg, _psycopg_loaded
    if not _psycopg_loaded:
        _psycopg_loaded = True
        try:
            import pg8000.dbapi as pg8000
            psycopg = _Pg8000Compat(pg8000)
        except Exception as exc:
            # Keep the no-database demo/auth fallback available, but expose the
            # import failure in Worker logs instead of silently masking it.
            print(f"DEFENX PostgreSQL driver unavailable: {type(exc).__name__}: {exc}")
            psycopg = None
    return psycopg

BASE_DIR = Path(__file__).resolve().parents[1] / "public"
app = Flask(__name__)

# Secrets and credentials are supplied by Cloudflare Worker bindings/environment.
# There are deliberately no production credential fallbacks in source code.
# Session signing must survive Worker isolates. Prefer the dedicated secret;
# during migration, derive a stable signing key from an already-secret binding
# so a missing SESSION_SECRET cannot turn a valid login into a server error.
# Never fall back to a public constant.
SESSION_SECRET = _config("SESSION_SECRET")
if not SESSION_SECRET:
    _session_seed = (
        _config("ROVER_DEVICE_TOKEN")
        or _config("ADMIN_PASSWORD")
        or _config("ADMIN_PASSWORD_HASH")
        or _config("FRIEND_MAHANTESH_PASSWORD_HASH")
        or _config("FRIEND_DHANUSH_PASSWORD_HASH")
        or _config("FRIEND4_PASSWORD_HASH")
    )
    if _session_seed:
        SESSION_SECRET = "defenx-session-" + hashlib.sha256(
            str(_session_seed).encode("utf-8")
        ).hexdigest()
SESSION_SECRET_CONFIGURED = bool(SESSION_SECRET)
# True only when a dedicated SESSION_SECRET binding exists. A key derived from another credential
# (device token / password / hash) means anyone holding that credential can forge session cookies.
SESSION_SECRET_DEDICATED = bool(_config("SESSION_SECRET"))
if SESSION_SECRET_CONFIGURED and not SESSION_SECRET_DEDICATED:
    print("DEFENX SECURITY WARNING: SESSION_SECRET is not set; session key is derived from another credential. "
          "Set a dedicated random SESSION_SECRET (wrangler secret put SESSION_SECRET).")
# Cloudflare validates/imports the module during deployment. If no secret
# binding exists at all, login returns a clear configuration error rather than
# producing an opaque 500.
app.secret_key = SESSION_SECRET or "DEFENX-CLOUDFLARE-BOOTSTRAP-INVALID"
app.config.update(
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
    SESSION_COOKIE_SECURE=True,
    SESSION_COOKIE_NAME="rover_session",
    PERMANENT_SESSION_LIFETIME=60 * 60 * 12,
    SESSION_REFRESH_EACH_REQUEST=False,
    MAX_CONTENT_LENGTH=32 * 1024,
)

DATABASE_URL = _config("DATABASE_URL")
NEON_DIRECT_DATABASE_URL = _config("NEON_DIRECT_DATABASE_URL")
ADMIN_USERNAME = str(_config("ADMIN_USERNAME", "ADMIN") or "ADMIN").strip().upper()
ADMIN_DISPLAY_NAME = str(_config("ADMIN_DISPLAY_NAME", "Bharath K J") or "Bharath K J").strip() or "Bharath K J"
ADMIN_PASSWORD = _config("ADMIN_PASSWORD")
ADMIN_PASSWORD_HASH = _config("ADMIN_PASSWORD_HASH")
ROVER_DEVICE_TOKEN = _config("ROVER_DEVICE_TOKEN", "").strip()
ROVER_CAMERA_STREAM_URL = _config("ROVER_CAMERA_STREAM_URL", "").strip()
ROVER_CAMERA_STREAM_TYPE = _config("ROVER_CAMERA_STREAM_TYPE", "mjpeg").strip().lower()
LEGACY_AUTH_ENABLED = str(_config("LEGACY_AUTH_ENABLED", "0")).strip().lower() not in {"0", "false", "no", "off"}
LEGACY_AUTH_URL = str(_config("LEGACY_AUTH_URL", "https://rover-ten-weld.vercel.app/api/login")).strip()

KNOWN_FRIEND_USERNAMES = ("MAHANTESH", "DHANUSH", "MAMALESHWAR")


def _build_friend_accounts():
    accounts = [
        {
            "username": "MAHANTESH",
            "password": _config("FRIEND_MAHANTESH_PASSWORD"),
            "password_hash": _config("FRIEND_MAHANTESH_PASSWORD_HASH"),
            "display_name": "MAHANTESH",
        },
        {
            "username": "DHANUSH",
            "password": _config("FRIEND_DHANUSH_PASSWORD"),
            "password_hash": _config("FRIEND_DHANUSH_PASSWORD_HASH"),
            "display_name": "DHANUSH",
        },
        {
            "username": "MAMALESHWAR",
            "password": (
                _config("FRIEND_MAMALESHWAR_PASSWORD")
                or _config("FRIEND_MAMLESHWAR_PASSWORD")
                or _config("FRIEND4_PASSWORD")
            ),
            "password_hash": (
                _config("FRIEND_MAMALESHWAR_PASSWORD_HASH")
                or _config("FRIEND_MAMLESHWAR_PASSWORD_HASH")
                or _config("FRIEND4_PASSWORD_HASH")
            ),
            "display_name": "MAMALESHWAR",
        },
    ]
    accounts = [x for x in accounts if x.get("password_hash") or x.get("password")]
    for _known_username in KNOWN_FRIEND_USERNAMES:
        if _known_username not in {x["username"] for x in accounts}:
            accounts.append({
                "username": _known_username,
                "password": None,
                "password_hash": None,
                "display_name": _known_username,
            })
    return accounts


FRIEND_ACCOUNTS = _build_friend_accounts()


# Shared login-alert storage for Vercel's serverless environment. Without a
# database, process memory is instance-local, so successful user logins are also
# written as small private Vercel Blob objects for cross-instance admin alerts.
# Cloudflare migration: login alerts are read from PostgreSQL audit_log.
# Vercel Blob is intentionally removed from the Cloudflare runtime.
BLOB_LOGIN_PREFIX = "defenx-audit/logins/"

def write_shared_login_event(user, details="", action="LOGIN"):
    if not user or action not in ("LOGIN", "LOGOUT"):
        return False
    now = datetime.now(timezone.utc)
    event = {
        "id": f"do-{time.time_ns()}-{uuid.uuid4().hex}",
        "username": user.get("username"),
        "display_name": user.get("display_name"),
        "role": user.get("role"),
        "action": action,
        "details": details,
        "session_id": session.get("audit_session_id"),
        "ip_address": client_ip(),
        "user_agent": request.headers.get("User-Agent", "")[:500],
        "created_at": now.isoformat(),
        "expires_at": int(now.timestamp()) + AUDIT_RETENTION_SECONDS,
    }
    return bool(_realtime_call("append_login_event", event))

def read_shared_login_events(limit=20, since=None):
    try:
        safe_limit = min(max(int(limit), 1), 5000)
    except (TypeError, ValueError):
        safe_limit = 100
    events = _realtime_call("get_login_events", safe_limit)
    if not isinstance(events, list):
        return [], None
    since_dt = None
    if since:
        try:
            since_dt = datetime.fromisoformat(str(since).replace("Z", "+00:00"))
            if since_dt.tzinfo is None:
                since_dt = since_dt.replace(tzinfo=timezone.utc)
        except (TypeError, ValueError):
            since_dt = None
    filtered = []
    latest = None
    for event in events:
        stamp = _parse_iso_datetime(event.get("created_at"))
        if stamp is not None:
            if latest is None or stamp > latest:
                latest = stamp
            if since_dt is not None and stamp <= since_dt:
                continue
        filtered.append(event)
        if len(filtered) >= safe_limit:
            break
    return filtered, (latest.isoformat() if latest else None)


# Shared live-control state for Cloudflare.
# A Durable Object is the authoritative cross-instance live state and WebSocket hub.
BLOB_LIVE_PREFIX = "defenx-live/state/"
LIVE_STATE_CACHE_SECONDS = 0.5
BLOB_DEVICE_LOCATION_PREFIX = "defenx-device/location/"
try:
    DEVICE_OFFLINE_AFTER_SECONDS = max(5, int(_config("DEVICE_OFFLINE_AFTER_SECONDS", "8")))
except (TypeError, ValueError):
    DEVICE_OFFLINE_AFTER_SECONDS = 8
_shared_live_cache = {"expires": 0.0, "state": None}
_shared_live_lock = threading.Lock()
_last_realtime_push_at = 0.0
LIVE_STATE_PUSH_MIN_INTERVAL = 1.1

def _realtime_stub():
    if CF_ENV is None or run_sync is None:
        return None
    try:
        return CF_ENV.REALTIME_HUB.getByName("defenx-global")
    except Exception:
        return None

def _to_native_python(value):
    """Recursively unwrap Pyodide proxies, including nested arrays and objects."""
    if hasattr(value, "to_py"):
        try:
            return value.to_py(depth=-1)
        except TypeError:
            # Test doubles and older Pyodide builds may expose to_py() without
            # the depth keyword. Keep a compatible fallback.
            return value.to_py()
    return value


def _realtime_call(method, *args):
    stub = _realtime_stub()
    if stub is None:
        return None
    try:
        result = run_sync(getattr(stub, method)(*args))
        return _to_native_python(result)
    except Exception as exc:
        print(f"DEFENX Durable Object RPC {method} failed: {type(exc).__name__}: {exc}")
        return None

def _shared_state_payload(version, source="system"):
    with lock:
        snapshot = json.loads(json.dumps(state))
    snapshot["sync_version"] = str(version)
    snapshot["sync_source"] = source
    snapshot["sync_at"] = datetime.now(timezone.utc).isoformat()
    return snapshot

def write_shared_live_state(source="system"):
    global _last_realtime_push_at
    now = datetime.now(timezone.utc)
    version = f"live-{int(now.timestamp()*1000):013d}-{uuid.uuid4().hex[:10]}"
    payload = _shared_state_payload(version, source)
    with _shared_live_lock:
        _shared_live_cache["expires"] = time.monotonic() + LIVE_STATE_CACHE_SECONDS
        _shared_live_cache["state"] = payload
    high_frequency = source in {"rover-device", "telemetry", "gps"} or source.startswith("simulation:")
    if (not high_frequency) or (time.monotonic() - _last_realtime_push_at >= LIVE_STATE_PUSH_MIN_INTERVAL):
        _realtime_call("set_state", payload)
        _last_realtime_push_at = time.monotonic()
    return payload

def _clone_live_snapshot(snapshot):
    if not isinstance(snapshot, dict):
        return snapshot
    cloned = dict(snapshot)
    for nested_key in ("target", "ai", "last_known_loss", "rtb", "fleet_link"):
        val = cloned.get(nested_key)
        if isinstance(val, dict):
            cloned[nested_key] = dict(val)
    return cloned

def read_shared_live_state(force=False):
    now = time.monotonic()
    with _shared_live_lock:
        cached = _shared_live_cache.get("state")
        expires = _shared_live_cache.get("expires", 0.0)
        if not force and cached is not None and now < expires:
            return _clone_live_snapshot(cached)
    snapshot = _realtime_call("get_state")
    if isinstance(snapshot, dict):
        snapshot = mark_device_offline_if_stale(snapshot)
        with _shared_live_lock:
            _shared_live_cache["expires"] = time.monotonic() + LIVE_STATE_CACHE_SECONDS
            _shared_live_cache["state"] = snapshot
        return snapshot
    return None

def apply_shared_live_state(snapshot):
    if not snapshot or not isinstance(snapshot, dict):
        return False
    with lock:
        for key in state.keys():
            if key in snapshot:
                state[key] = snapshot[key]
        state["updated"] = snapshot.get("updated", state.get("updated"))
    return True

def _parse_iso_datetime(value):
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except (TypeError, ValueError):
        return None

def _location_payload(snapshot, lost_at=None):
    try:
        lat = float(snapshot.get("lat")); lon = float(snapshot.get("lon"))
    except (TypeError, ValueError):
        return None
    if not (math.isfinite(lat) and math.isfinite(lon)):
        return None
    captured = _parse_iso_datetime(snapshot.get("last_seen_at") or snapshot.get("updated")) or datetime.now(timezone.utc)
    lost = _parse_iso_datetime(lost_at) or datetime.now(timezone.utc)
    return {
        "device_id": str(snapshot.get("device_id") or "ROVER-01"),
        "lat": lat, "lon": lon,
        "speed_kmh": float(snapshot.get("speed_kmh") or 0),
        "heading": float(snapshot.get("heading") or 0),
        "battery": float(snapshot.get("battery") or 0),
        "signal": float(snapshot.get("signal") or 0),
        "gps_sats": int(snapshot.get("gps_sats") or 0),
        "gps_fix": bool(snapshot.get("gps_fix")),
        "network": str(snapshot.get("network") or ""),
        "captured_at": captured.isoformat(),
        "lost_at": lost.isoformat(),
        "reason": "SIGNAL_LOST",
    }

def write_persistent_last_known_loss(loss_event):
    if not loss_event:
        return False
    if not db_available():
        return bool(_realtime_call("set_last_known_loss", loss_event))
    device_code = str(loss_event.get("device_id") or "ROVER-01")
    try:
        with get_db() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """INSERT INTO device_loss_events
                       (device_code,lat,lon,speed_kmh,heading,battery,signal,gps_sats,gps_fix,network,captured_at,lost_at,reason,cleared_at)
                       VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,NULL)
                       ON CONFLICT (device_code) DO UPDATE SET
                         lat=EXCLUDED.lat,lon=EXCLUDED.lon,speed_kmh=EXCLUDED.speed_kmh,
                         heading=EXCLUDED.heading,battery=EXCLUDED.battery,signal=EXCLUDED.signal,
                         gps_sats=EXCLUDED.gps_sats,gps_fix=EXCLUDED.gps_fix,network=EXCLUDED.network,
                         captured_at=EXCLUDED.captured_at,lost_at=EXCLUDED.lost_at,reason=EXCLUDED.reason,
                         cleared_at=NULL""",
                    (device_code,loss_event["lat"],loss_event["lon"],loss_event["speed_kmh"],
                     loss_event["heading"],loss_event["battery"],loss_event["signal"],loss_event["gps_sats"],
                     loss_event["gps_fix"],loss_event["network"],_parse_iso_datetime(loss_event["captured_at"]),
                     _parse_iso_datetime(loss_event["lost_at"]) or datetime.now(timezone.utc),
                     loss_event.get("reason") or "SIGNAL_LOST"),
                )
        return True
    except Exception:
        mark_db_unavailable()
        return False

def read_persistent_last_known_loss(device_code="ROVER-01"):
    code = str(device_code or "ROVER-01")
    if not db_available():
        return None
    try:
        with get_db() as conn:
            with conn.cursor(row_factory=_dict_row_factory()) as cur:
                cur.execute(
                    """SELECT device_code,lat,lon,speed_kmh,heading,battery,signal,gps_sats,gps_fix,network,
                              captured_at,lost_at,reason,cleared_at
                       FROM device_loss_events WHERE device_code=%s LIMIT 1""", (code,))
                row = cur.fetchone()
                if row and row["cleared_at"] is None:
                    event = dict(row)
                    for key in ("captured_at", "lost_at"):
                        if event.get(key) is not None:
                            event[key] = event[key].isoformat()
                    event["device_id"] = event.pop("device_code")
                    return event
    except Exception:
        mark_db_unavailable()
    return _realtime_call("get_last_known_loss", code) or None

def clear_persistent_last_known_loss(device_code="ROVER-01"):
    code = str(device_code or "ROVER-01")
    if not db_available():
        _realtime_call("clear_last_known_loss", code)
        return
    try:
        with get_db() as conn:
            with conn.cursor() as cur:
                cur.execute("DELETE FROM device_loss_events WHERE device_code=%s", (code,))
    except Exception:
        mark_db_unavailable()

def mark_device_offline_if_stale(snapshot):
    if not snapshot or not isinstance(snapshot,dict) or snapshot.get("device_online") is False:
        return snapshot
    last_seen=_parse_iso_datetime(snapshot.get("last_seen_at") or snapshot.get("updated"))
    if not last_seen or (datetime.now(timezone.utc)-last_seen).total_seconds()<DEVICE_OFFLINE_AFTER_SECONDS:
        return snapshot
    loss_event=_location_payload(snapshot,lost_at=datetime.now(timezone.utc).isoformat())
    if not loss_event:return snapshot
    snapshot["device_online"]=False
    snapshot["signal_lost_at"]=loss_event["lost_at"]
    snapshot["last_known_loss"]=loss_event
    write_persistent_last_known_loss(loss_event)
    apply_shared_live_state(snapshot)
    write_shared_live_state("device-signal-lost")
    return snapshot

# Simple per-instance login throttling. Vercel may run multiple instances, so
# this is an additional defense rather than a replacement for edge/WAF limits.
LOGIN_WINDOW_SECONDS = 300
LOGIN_MAX_ATTEMPTS = 6
# Keep the per-instance fallback limiter bounded. Cloudflare edge/WAF rate
# limiting should also be enabled because Workers may run multiple instances.
LOGIN_MAX_TRACKED_IPS = 4096
_login_attempts = {}
_login_lock = threading.Lock()

def _prune_login_attempts(now):
    """Drop expired buckets and cap memory use during distributed login noise."""
    expired = [
        ip for ip, attempts in _login_attempts.items()
        if not any(now - timestamp < LOGIN_WINDOW_SECONDS for timestamp in attempts)
    ]
    for ip in expired:
        _login_attempts.pop(ip, None)
    overflow = len(_login_attempts) - LOGIN_MAX_TRACKED_IPS
    if overflow > 0:
        oldest = sorted(
            _login_attempts,
            key=lambda ip: max(_login_attempts.get(ip, [0])),
        )[:overflow]
        for ip in oldest:
            _login_attempts.pop(ip, None)

def safe_check_password_hash(password_hash, password):
    """Return False instead of crashing when a stored hash is malformed or
    unsupported by the Cloudflare Python runtime."""
    if not password_hash:
        return False
    try:
        return bool(check_password_hash(str(password_hash), str(password)))
    except Exception as exc:
        print(f"DEFENX password hash verification failed: {type(exc).__name__}")
        return False

def login_rate_limited(ip):
    now = time.monotonic()
    with _login_lock:
        _prune_login_attempts(now)
        attempts = [t for t in _login_attempts.get(ip, []) if now - t < LOGIN_WINDOW_SECONDS]
        if attempts:
            _login_attempts[ip] = attempts
        else:
            _login_attempts.pop(ip, None)
        return len(attempts) >= LOGIN_MAX_ATTEMPTS

def record_login_failure(ip):
    now = time.monotonic()
    with _login_lock:
        _prune_login_attempts(now)
        attempts = [t for t in _login_attempts.get(ip, []) if now - t < LOGIN_WINDOW_SECONDS]
        attempts.append(now)
        _login_attempts[ip] = attempts
        _prune_login_attempts(now)

def clear_login_failures(ip):
    with _login_lock:
        _login_attempts.pop(ip, None)

@app.before_request
def block_cross_origin_state_change():
    # Reject cross-origin state-changing API requests before the endpoint runs.
    if request.path.startswith("/api/") and request.method in {"POST", "PUT", "PATCH", "DELETE"} and request.path != "/api/login":
        origin = request.headers.get("Origin")
        if origin and origin.rstrip("/") != f"{request.scheme}://{request.host}".rstrip("/"):
            return jsonify({"ok": False, "error": "Cross-origin request blocked"}), 403


_PASSWORD_CHANGE_ALLOWED_PATHS = {
    "/api/ping", "/api/health", "/api/health/database", "/api/login", "/api/logout",
    "/api/me", "/api/bootstrap", "/api/profile", "/api/password/change",
    "/api/device/telemetry", "/api/fleet/heartbeat", "/api/fleet/ws-ticket",
    "/api/fleet/events/upload", "/api/fleet/commands/ack", "/api/live-sync",
}


@app.before_request
def enforce_password_change_on_first_login():
    return None

@app.after_request
def security_headers(response):
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    response.headers["Permissions-Policy"] = "camera=(self), microphone=(), geolocation=(self), loopback-network=(self)"
    response.headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"
    return response

state = {
    "device_id": "ROVER-01", "lat": 12.9716, "lon": 77.5946, "speed_kmh": 0.0, "heading": 0,
    "battery": 78, "signal": 82, "gps_sats": 9, "gps_fix": True, "mode": "MANUAL",
    "obstacle_cm": 125, "camera": True, "network": "4G",
    "ai": {"person": 0, "vehicle": 0, "object": 0, "confidence": 0.0},
    "target": {
        "detected": False, "type": "Object", "range_m": 0, "speed_kmh": 0.0,
        "heading": 0, "direction": "N", "size_m": 0.0, "confidence": 0.0,
        "lat": 12.9716, "lon": 77.5946,
    },
    "temp_c": 32, "storage_pct": 72,
    "last_command": "STOP", "updated": datetime.now(timezone.utc).isoformat(),
    "tracking": True, "geofence": True, "alert": None,
    "gps_source": "SIMULATION", "gps_accuracy_m": None, "gps_last_epoch": 0.0, "gps_source_id": "",
    "camera_source": "SIMULATION", "target_source": "SIMULATION",
    "device_online": True, "last_seen_at": datetime.now(timezone.utc).isoformat(),
    "signal_lost_at": None, "last_known_loss": None,
    # Populated only from authenticated rover-device heartbeats (see fleet_api.py).
    "autonomous_navigation": False, "obstacle_avoidance": False, "obstacle_sensor_healthy": False,
    "safety_controller_healthy": False, "obstacle_valid": False, "fleet_fsm": None, "estop": False,
    "offline_autonomy": False, "rtb": None, "fleet_link": None, "real_device_epoch": 0.0,
}
track = []
recent_actions = []

# Regular-user accounts are stored durably in PostgreSQL. Do not create
# per-isolate runtime accounts because they would disappear across Worker requests.
runtime_users = {}
runtime_password_hashes = {}


lock = threading.Lock()
_db_initialized = False
_db_unavailable_until = 0.0
_db_lock = threading.Lock()

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
 id UUID PRIMARY KEY,
 username TEXT UNIQUE NOT NULL,
 display_name TEXT NOT NULL,
 password_hash TEXT NOT NULL,
 role TEXT NOT NULL DEFAULT 'user',
 enabled BOOLEAN NOT NULL DEFAULT TRUE,
 can_control BOOLEAN NOT NULL DEFAULT TRUE,
 can_manage_users BOOLEAN NOT NULL DEFAULT FALSE,
 auth_version INTEGER NOT NULL DEFAULT 0,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 last_login_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS devices (
 id UUID PRIMARY KEY,
 device_code TEXT UNIQUE NOT NULL,
 name TEXT NOT NULL,
 type TEXT NOT NULL DEFAULT 'ROVER',
 enabled BOOLEAN NOT NULL DEFAULT TRUE,
 notes TEXT DEFAULT '',
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS audit_log (
 id BIGSERIAL PRIMARY KEY,
 username TEXT NOT NULL,
 display_name TEXT,
 role TEXT,
 action TEXT NOT NULL,
 details TEXT,
 ip_address TEXT,
 user_agent TEXT,
 session_id TEXT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS face_enrollments (
 id UUID PRIMARY KEY,
 name TEXT NOT NULL,
 consent BOOLEAN NOT NULL DEFAULT FALSE,
 descriptor TEXT NOT NULL,
 photo_b64 TEXT NOT NULL,
 created_by TEXT NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS user_access_controls (
 user_id UUID PRIMARY KEY,
 can_camera BOOLEAN NOT NULL DEFAULT TRUE,
 can_gps BOOLEAN NOT NULL DEFAULT TRUE,
 can_devices BOOLEAN NOT NULL DEFAULT TRUE,
 can_activity BOOLEAN NOT NULL DEFAULT TRUE,
 must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
 disabled_until TIMESTAMPTZ,
 password_origin TEXT NOT NULL DEFAULT 'existing',
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS device_loss_events (
 device_code TEXT PRIMARY KEY,
 lat DOUBLE PRECISION NOT NULL,
 lon DOUBLE PRECISION NOT NULL,
 speed_kmh DOUBLE PRECISION,
 heading DOUBLE PRECISION,
 battery DOUBLE PRECISION,
 signal DOUBLE PRECISION,
 gps_sats INTEGER,
 gps_fix BOOLEAN,
 network TEXT,
 captured_at TIMESTAMPTZ NOT NULL,
 lost_at TIMESTAMPTZ NOT NULL,
 reason TEXT NOT NULL DEFAULT 'SIGNAL_LOST',
 cleared_at TIMESTAMPTZ
);
"""

def sync_worker_bindings(env):
    """Refresh module-level config after Cloudflare Worker bindings are attached."""
    global CF_ENV, DATABASE_URL, NEON_DIRECT_DATABASE_URL, ADMIN_USERNAME, ADMIN_DISPLAY_NAME, ADMIN_PASSWORD, ADMIN_PASSWORD_HASH, SESSION_SECRET_DEDICATED, FRIEND_ACCOUNTS
    CF_ENV = env
    # Worker bindings are attached at request time in Pyodide; read the
    # dedicated secret directly from this request's live environment object.
    try:
        SESSION_SECRET_DEDICATED = bool(str(getattr(env, "SESSION_SECRET") or "").strip())
    except Exception:
        SESSION_SECRET_DEDICATED = False
    DATABASE_URL = str(_config("DATABASE_URL", "") or "").strip()
    NEON_DIRECT_DATABASE_URL = str(_config("NEON_DIRECT_DATABASE_URL", "") or "").strip()
    ADMIN_USERNAME = str(_config("ADMIN_USERNAME", "ADMIN") or "ADMIN").strip().upper()
    ADMIN_DISPLAY_NAME = str(_config("ADMIN_DISPLAY_NAME", "Bharath K J") or "Bharath K J").strip() or "Bharath K J"
    ADMIN_PASSWORD = str(_config("ADMIN_PASSWORD", "") or "")
    ADMIN_PASSWORD_HASH = str(_config("ADMIN_PASSWORD_HASH", "") or "")
    FRIEND_ACCOUNTS = _build_friend_accounts()


DB_INIT_ERROR_CLASS = None
DB_INIT_ERROR_DETAIL = None
DB_INIT_ERROR_CODE = None
DB_INIT_STAGE = "not_started"


def _database_error_code(exc):
    """Extract PostgreSQL SQLSTATE without exposing server error text."""
    pending = [exc]
    seen = set()
    while pending:
        current = pending.pop(0)
        if current is None or id(current) in seen:
            continue
        seen.add(id(current))
        for attr in ("sqlstate", "sql_state", "pgcode"):
            value = getattr(current, attr, None)
            value = str(value or "").strip()
            if len(value) == 5 and value.isalnum():
                return value
        args = getattr(current, "args", ())
        for arg in args if isinstance(args, (tuple, list)) else ():
            if isinstance(arg, dict):
                for key in ("C", "sqlstate", "sql_state", "pgcode"):
                    value = str(arg.get(key) or "").strip()
                    if len(value) == 5 and value.isalnum():
                        return value
                pending.extend(value for value in arg.values() if isinstance(value, BaseException))
            elif isinstance(arg, (tuple, list)):
                if len(arg) == 2 and str(arg[0]).strip().lower() in {"c", "sqlstate", "sql_state", "pgcode"}:
                    value = str(arg[1] or "").strip()
                    if len(value) == 5 and value.isalnum():
                        return value
                pending.extend(value for value in arg if isinstance(value, BaseException))
        pending.extend((getattr(current, "__cause__", None), getattr(current, "__context__", None)))
    return None


def _database_error_hint(code):
    if not code:
        return "Inspect the recorded initialization stage; no PostgreSQL SQLSTATE was supplied."
    if code.startswith("08"):
        return "PostgreSQL connection or transport failure."
    if code.startswith("28"):
        return "PostgreSQL rejected the configured database credentials."
    if code == "42501":
        return "The configured database role lacks a required permission."
    if code.startswith("42"):
        return "A PostgreSQL schema, table, column, or SQL statement is incompatible."
    if code.startswith("23"):
        return "A PostgreSQL constraint rejected an initialization write."
    return "PostgreSQL returned an error; use the SQLSTATE to identify its class."


def database_diagnostics():
    """Safe admin-only diagnostics; never expose credentials or connection strings."""
    try:
        store_configured = bool(NEON_DIRECT_DATABASE_URL or DATABASE_URL or _cf_hyperdrive())
    except Exception:
        store_configured = False
    try:
        driver_available = bool(get_psycopg())
    except Exception:
        driver_available = False
    return {
        "store_configured": store_configured,
        "admin_username_configured": bool(ADMIN_USERNAME),
        "admin_credential_configured": bool(ADMIN_PASSWORD or ADMIN_PASSWORD_HASH),
        "driver_available": driver_available,
        "cooldown_active": time.monotonic() < _db_unavailable_until,
        "initialization_error": DB_INIT_ERROR_CLASS,
        "initialization_error_code": DB_INIT_ERROR_CODE,
        "initialization_stage": DB_INIT_STAGE,
    }


def db_available():
    """Report PostgreSQL availability independently of administrator login configuration.

    Admin credentials authenticate the administrator; they are not prerequisites
    for opening a PostgreSQL connection or managing regular-user passwords.
    """
    try:
        state = database_diagnostics()
        return bool(
            state["store_configured"]
            and state["driver_available"]
            and not state["cooldown_active"]
        )
    except Exception:
        return False

def mark_db_unavailable(seconds=20):
    global _db_unavailable_until, _db_initialized
    _db_unavailable_until = time.monotonic() + seconds
    _db_initialized = False

def _cf_hyperdrive():
    if CF_ENV is None:
        return None
    try:
        return getattr(CF_ENV, "HYPERDRIVE")
    except Exception:
        return None

def database_connection_path():
    """Return the selected PostgreSQL route, without exposing credentials."""
    # Cloudflare Workers must prefer the configured Hyperdrive binding. A
    # stale direct Neon URL secret must never shadow the active binding.
    if _cf_hyperdrive() is not None:
        return "hyperdrive"
    if NEON_DIRECT_DATABASE_URL:
        return "neon_direct_url"
    if DATABASE_URL:
        return "database_url"
    return "not_configured"

def get_db():
    if not db_available():
        return None
    try:
        # In Cloudflare Workers, Hyperdrive is the authoritative pooled route.
        # Direct URLs are fallback options for environments without the binding.
        hd = _cf_hyperdrive()
        if hd is not None:
            return psycopg.connect(
                host=str(hd.host),
                port=int(hd.port),
                user=str(hd.user),
                password=str(hd.password),
                dbname=str(hd.database),
                sslmode="disable",
                autocommit=True,
                connect_timeout=15,
            )
        if NEON_DIRECT_DATABASE_URL:
            return psycopg.connect(
                NEON_DIRECT_DATABASE_URL, autocommit=True, connect_timeout=15
            )
        if not DATABASE_URL:
            return None
        return psycopg.connect(DATABASE_URL, autocommit=True, connect_timeout=15)
    except Exception:
        mark_db_unavailable()
        raise

def ensure_db():
    global _db_initialized, DB_INIT_ERROR_CLASS, DB_INIT_ERROR_DETAIL, DB_INIT_ERROR_CODE, DB_INIT_STAGE
    if not db_available() or _db_initialized:
        return
    with _db_lock:
        if _db_initialized or not db_available():
            return
        stage = "connect"
        try:
            with get_db() as conn:
                conn.autocommit = False
                with conn.cursor() as cur:
                    statements = [s.strip() for s in SCHEMA.split(";") if s.strip()]
                    for statement in statements:
                        words = statement.split()
                        table_name = words[5] if len(words) > 5 and words[:5] == ["CREATE", "TABLE", "IF", "NOT", "EXISTS"] else "unknown"
                        stage = "create_" + table_name.lower()
                        cur.execute(statement)
                    # The production runtime role is intentionally not the owner of
                    # existing tables. Required columns are part of SCHEMA for new
                    # databases, and verified present in production. Runtime ALTER
                    # TABLE calls fail with SQLSTATE 42501 for the least-privilege
                    # Hyperdrive role even when the columns already exist.

                    # Retain every approved regular user across deployments and
                    # remove only duplicate admin rows. Existing passwords are preserved.
                    stage = "remove_duplicate_admin_rows"
                    cur.execute(
                        """DELETE FROM users
                           WHERE UPPER(username)=UPPER(%s)
                             AND id NOT IN (
                               SELECT id FROM users WHERE UPPER(username)=UPPER(%s)
                               ORDER BY (username=%s) DESC, (last_login_at IS NOT NULL) DESC, created_at ASC, id ASC LIMIT 1
                             )""",
                        (ADMIN_USERNAME, ADMIN_USERNAME, ADMIN_USERNAME),
                    )
                    stage = "normalize_admin_account"
                    # Avoid rewriting an already-canonical ADMIN row on every cold
                    # Worker start. The no-op UPDATE caused intermittent PostgreSQL
                    # 22P02 failures through the Pyodide/pg8000 Hyperdrive adapter,
                    # although the stored row already had the required values.
                    # Read only text/boolean columns here; no UUID casts are needed.
                    cur.execute(
                        """SELECT username, role, enabled, can_control, can_manage_users, display_name
                           FROM users WHERE UPPER(username)=UPPER(%s) LIMIT 1""",
                        (ADMIN_USERNAME,),
                    )
                    admin_row = cur.fetchone()
                    if admin_row:
                        admin_username = str(admin_row[0] or "")
                        admin_role = str(admin_row[1] or "").lower()
                        admin_enabled = bool(admin_row[2])
                        admin_can_control = bool(admin_row[3])
                        admin_can_manage = bool(admin_row[4])
                        admin_display = str(admin_row[5] or "").strip()
                        replace_display = admin_display.upper() in {
                            "", "ADMIN", "ROVER ADMINISTRATOR", "ADMINISTRATOR"
                        }
                        needs_admin_normalization = (
                            admin_username != ADMIN_USERNAME
                            or admin_role != "admin"
                            or not admin_enabled
                            or not admin_can_control
                            or not admin_can_manage
                            or (replace_display and admin_display != ADMIN_DISPLAY_NAME)
                        )
                        if needs_admin_normalization:
                            cur.execute(
                                """UPDATE users SET username=%s,role='admin',enabled=TRUE,
                                   can_control=TRUE,can_manage_users=TRUE,
                                   display_name=CASE
                                     WHEN COALESCE(NULLIF(TRIM(display_name),''),'') IN ('','ADMIN','ROVER Administrator','Administrator')
                                     THEN %s ELSE display_name END
                                   WHERE UPPER(username)=UPPER(%s)""",
                                (ADMIN_USERNAME, ADMIN_DISPLAY_NAME, ADMIN_USERNAME),
                            )
                    cur.execute(
                        """INSERT INTO users
                           (id,username,display_name,password_hash,role,enabled,can_control,can_manage_users)
                           VALUES (%s,%s,%s,%s,'admin',TRUE,TRUE,TRUE)
                           ON CONFLICT (username) DO NOTHING""",
                        (str(uuid.uuid4()), ADMIN_USERNAME, ADMIN_DISPLAY_NAME, "disabled$" + uuid.uuid4().hex),
                    )
                    cur.execute(
                        """INSERT INTO user_access_controls (user_id, password_origin)
                           SELECT id, 'environment' FROM users WHERE UPPER(username)=UPPER(%s)
                           ON CONFLICT (user_id) DO NOTHING""",
                        (ADMIN_USERNAME,),
                    )
                    # Do not generate a second password hash inside Pyodide for ADMIN.
                    stage = "admin_environment_auth"

                    # Non-destructively reconcile prior MAMLESHWAR typo into canonical
                    # MAMALESHWAR while preserving existing UUID, password hash, and logs.
                    stage = "reconcile_mamaleshwar"
                    cur.execute(
                        """SELECT id, username, display_name, password_hash, last_login_at
                           FROM users
                           WHERE UPPER(username) IN ('MAMALESHWAR', 'MAMLESHWAR')
                           ORDER BY (last_login_at IS NOT NULL) DESC,
                                    (password_hash NOT LIKE %s) DESC,
                                    (UPPER(username)='MAMALESHWAR') DESC,
                                    created_at ASC, id ASC""",
                        ("disabled$%",),
                    )
                    mam_rows = cur.fetchall()
                    if mam_rows:
                        keeper = mam_rows[0]
                        keeper_id = keeper["id"] if isinstance(keeper, dict) else keeper[0]
                        keeper_uname = keeper["username"] if isinstance(keeper, dict) else keeper[1]
                        keeper_dname = keeper["display_name"] if isinstance(keeper, dict) else keeper[2]
                        for dup in mam_rows[1:]:
                            dup_id = dup["id"] if isinstance(dup, dict) else dup[0]
                            cur.execute("DELETE FROM user_access_controls WHERE user_id=%s", (dup_id,))
                            cur.execute("DELETE FROM users WHERE id=%s", (dup_id,))
                        if str(keeper_uname or "").upper() != "MAMALESHWAR" or str(keeper_dname or "").strip().upper() in {"", "MAMLESHWAR"}:
                            new_dname = "MAMALESHWAR" if str(keeper_dname or "").strip().upper() in {"", "MAMLESHWAR", "MAMALESHWAR"} else keeper_dname
                            cur.execute(
                                "UPDATE users SET username='MAMALESHWAR', display_name=%s WHERE id=%s",
                                (new_dname, keeper_id),
                            )

                    # Remove any duplicate standard user rows before ensuring all three exist.
                    for username in KNOWN_FRIEND_USERNAMES:
                        stage = "ensure_user_" + username.lower()
                        cur.execute(
                            """DELETE FROM users
                               WHERE UPPER(username)=UPPER(%s)
                                 AND id NOT IN (
                                   SELECT id FROM users WHERE UPPER(username)=UPPER(%s)
                                   ORDER BY (last_login_at IS NOT NULL) DESC,
                                            (password_hash NOT LIKE %s) DESC,
                                            (username=%s) DESC, created_at ASC, id ASC LIMIT 1
                                 )""",
                            (username, username, "disabled$%", username),
                        )
                        cur.execute(
                            """INSERT INTO users
                               (id,username,display_name,password_hash,role,enabled,can_control,can_manage_users)
                               VALUES (%s,%s,%s,%s,'user',TRUE,TRUE,FALSE)
                               ON CONFLICT (username) DO NOTHING""",
                            (
                                str(uuid.uuid4()),
                                username,
                                username,
                                "disabled$" + uuid.uuid4().hex,
                            ),
                        )
                        cur.execute(
                            """INSERT INTO user_access_controls (user_id, password_origin)
                               SELECT id, CASE WHEN password_hash LIKE %s THEN 'unconfigured' ELSE 'existing' END
                               FROM users WHERE UPPER(username)=UPPER(%s)
                               ON CONFLICT (user_id) DO NOTHING""",
                            ("disabled$%", username),
                        )
                    stage = "remove_revoked_user_anirudh"
                    cur.execute("DELETE FROM user_access_controls WHERE user_id IN (SELECT id FROM users WHERE UPPER(username)='ANIRUDH')")
                    cur.execute("DELETE FROM users WHERE UPPER(username)='ANIRUDH'")
                    stage = "clear_onboarding_password_flags"
                    cur.execute(
                        """UPDATE user_access_controls
                           SET must_change_password=FALSE, disabled_until=NULL
                           WHERE must_change_password IS TRUE OR disabled_until IS NOT NULL"""
                    )
                    stage = "find_default_device"
                    cur.execute("SELECT id FROM devices WHERE device_code=%s", ("ROVER-01",))
                    if not cur.fetchone():
                        stage = "insert_default_device"
                        cur.execute(
                            """INSERT INTO devices (id,device_code,name,type,enabled,notes)
                               VALUES (%s,%s,%s,'ROVER',TRUE,%s)""",
                            (str(uuid.uuid4()), "ROVER-01", "ROVER-01", "Default demonstration rover"),
                        )
            _db_initialized = True
            DB_INIT_ERROR_CLASS = None
            DB_INIT_ERROR_DETAIL = None
            DB_INIT_ERROR_CODE = None
            DB_INIT_STAGE = "ready"
        except Exception as exc:
            DB_INIT_ERROR_CLASS = type(exc).__name__
            DB_INIT_ERROR_CODE = _database_error_code(exc)
            DB_INIT_ERROR_DETAIL = None
            DB_INIT_STAGE = stage
            print(
                "DEFENX PostgreSQL initialization failed: "
                f"class={DB_INIT_ERROR_CLASS}; stage={DB_INIT_STAGE}; "
                f"sqlstate={DB_INIT_ERROR_CODE or 'unavailable'}"
            )
            mark_db_unavailable()

def client_ip():
    # Cloudflare provides the connecting client address directly; fall back to
    # the forwarded chain for local/proxy-compatible deployments.
    return (
        request.headers.get("CF-Connecting-IP")
        or request.headers.get("X-Forwarded-For", request.remote_addr or "").split(",")[0].strip()
    )

def fallback_user():
    data = session.get("fallback_user")
    return dict(data) if data else None

def _iso_or_none(value):
    if value is None:
        return None
    if isinstance(value, datetime):
        dt = value if value.tzinfo else value.replace(tzinfo=timezone.utc)
        return dt.isoformat()
    return str(value)


def _is_temporarily_disabled(row):
    return False


def _build_public_user(row, include_admin_meta=False):
    role = str(row.get("role") or "user").strip().lower()
    is_admin = role == "admin"
    username = str(row.get("username") or "").strip()
    display_name = str(row.get("display_name") or (ADMIN_DISPLAY_NAME if is_admin else username) or username).strip()
    data = {
        "id": str(row.get("id") or ""),
        "username": username,
        "display_name": display_name,
        "role": "admin" if is_admin else "user",
        "enabled": bool(row.get("enabled", True)),
        "disabled_until": None,
        "temporarily_disabled": False,
        "can_control": True if is_admin else bool(row.get("can_control", True)),
        "can_camera": True if is_admin else bool(row.get("can_camera", True)),
        "can_gps": True if is_admin else bool(row.get("can_gps", True)),
        "can_devices": True if is_admin else bool(row.get("can_devices", True)),
        "can_activity": True if is_admin else bool(row.get("can_activity", True)),
        "can_manage_users": True if is_admin else False,
        "must_change_password": False,
        "created_at": _iso_or_none(row.get("created_at")),
        "last_login_at": _iso_or_none(row.get("last_login_at")),
    }
    if include_admin_meta:
        pw_hash = str(row.get("password_hash") or "")
        data["password_configured"] = bool(is_admin or (pw_hash and not pw_hash.startswith("disabled$")))
        data["password_origin"] = row.get("password_origin") or ("environment" if is_admin else "existing")
        data["auth_version"] = int(row.get("auth_version") or 0)
    return data


_UNSET = object()


def _upsert_user_access_controls(
    cur,
    user_id,
    *,
    can_camera=_UNSET,
    can_gps=_UNSET,
    can_devices=_UNSET,
    can_activity=_UNSET,
    must_change_password=_UNSET,
    disabled_until=_UNSET,
    password_origin=_UNSET,
):
    cur.execute(
        """SELECT can_camera,can_gps,can_devices,can_activity,must_change_password,disabled_until,password_origin
           FROM user_access_controls WHERE user_id=%s""",
        (user_id,),
    )
    existing = cur.fetchone() or {}
    val_camera = bool(existing.get("can_camera", True)) if can_camera is _UNSET else bool(can_camera)
    val_gps = bool(existing.get("can_gps", True)) if can_gps is _UNSET else bool(can_gps)
    val_devices = bool(existing.get("can_devices", True)) if can_devices is _UNSET else bool(can_devices)
    val_activity = bool(existing.get("can_activity", True)) if can_activity is _UNSET else bool(can_activity)
    val_mcp = bool(existing.get("must_change_password", False)) if must_change_password is _UNSET else bool(must_change_password)
    val_du = existing.get("disabled_until") if disabled_until is _UNSET else disabled_until
    val_origin = existing.get("password_origin", "existing") if password_origin is _UNSET else str(password_origin or "existing")
    cur.execute(
        """INSERT INTO user_access_controls
           (user_id,can_camera,can_gps,can_devices,can_activity,must_change_password,disabled_until,password_origin,updated_at)
           VALUES (%s,%s,%s,%s,%s,%s,%s,%s,NOW())
           ON CONFLICT (user_id) DO UPDATE SET
             can_camera=EXCLUDED.can_camera,
             can_gps=EXCLUDED.can_gps,
             can_devices=EXCLUDED.can_devices,
             can_activity=EXCLUDED.can_activity,
             must_change_password=EXCLUDED.must_change_password,
             disabled_until=EXCLUDED.disabled_until,
             password_origin=EXCLUDED.password_origin,
             updated_at=NOW()""",
        (user_id, val_camera, val_gps, val_devices, val_activity, val_mcp, val_du, val_origin),
    )


def _redact_telemetry_for_user(telemetry, user):
    if not isinstance(telemetry, dict) or not isinstance(user, dict):
        return telemetry
    if user.get("role") == "admin":
        return telemetry
    redacted = dict(telemetry)
    if not user.get("can_gps", True):
        redacted["lat"] = None
        redacted["lon"] = None
        redacted["gps_fix"] = False
        redacted["gps_sats"] = 0
        redacted["gps_accuracy_m"] = None
        redacted["gps_source"] = "RESTRICTED"
        redacted["track"] = []
        redacted["last_known_loss"] = None
        if isinstance(redacted.get("target"), dict):
            t = dict(redacted["target"])
            t["lat"] = None
            t["lon"] = None
            redacted["target"] = t
    if not user.get("can_camera", True):
        redacted["camera"] = False
        redacted["camera_source"] = "RESTRICTED"
    return redacted


def current_user():
    if hasattr(g, "_rover_user_loaded"):
        return g._rover_user

    # Older signed sessions may contain only fallback_user (without user_cache).
    # Validate either representation before granting access.
    cached = session.get("user_cache") or fallback_user()
    cached_name = str((cached or {}).get("username") or "").strip().upper()
    cached_role = str((cached or {}).get("role") or "").strip().lower()
    approved_admin = cached_role == "admin" and cached_name == ADMIN_USERNAME.upper()
    if cached and (
        cached_name == "ANIRUDH"
        or cached_role not in {"admin", "user"}
        or (cached_role == "admin" and not approved_admin)
        or not bool(cached.get("enabled", True))
        or _is_temporarily_disabled(cached)
    ):
        session.clear()
        cached = None

    if cached and cached.get("username"):
        user = _build_public_user(cached)
        database_configured = bool(NEON_DIRECT_DATABASE_URL or DATABASE_URL or _cf_hyperdrive())
        if cached_role == "user" and (not database_configured or session.get("auth_source") != "database"):
            session.clear()
            user = None
        elif database_configured:
            # Environment admin credentials remain authoritative when
            # Hyperdrive is merely bound or the database is unavailable.
            # Database-backed sessions still require a live, matching DB row.
            if session.get("auth_source") in {"legacy", "environment"} and approved_admin:
                pass
            elif session.get("auth_source") != "database":
                session.clear()
                user = None
            else:
                try:
                    ensure_db()
                    if not db_available():
                        user = None
                    else:
                        with get_db() as conn:
                            with conn.cursor(row_factory=_dict_row_factory()) as cur:
                                cur.execute(
                                    """SELECT u.id,u.username,u.display_name,u.role,u.enabled,u.can_control,u.can_manage_users,u.auth_version,
                                              u.created_at,u.last_login_at,
                                              COALESCE(c.can_camera,TRUE) AS can_camera,
                                              COALESCE(c.can_gps,TRUE) AS can_gps,
                                              COALESCE(c.can_devices,TRUE) AS can_devices,
                                              COALESCE(c.can_activity,TRUE) AS can_activity,
                                              COALESCE(c.must_change_password,FALSE) AS must_change_password,
                                              c.disabled_until,
                                              COALESCE(c.password_origin,'existing') AS password_origin
                                       FROM users u LEFT JOIN user_access_controls c ON c.user_id = u.id
                                       WHERE u.id=%s""",
                                    (str(cached.get("id") or ""),),
                                )
                                current = cur.fetchone()
                        if (not current or not current["enabled"]
                                or _is_temporarily_disabled(current)
                                or str(current["username"] or "").strip().upper() == "ANIRUDH"
                                or str(current["role"] or "").strip().lower() not in {"admin", "user"}
                                or (str(current["role"] or "").strip().lower() == "admin" and str(current["username"] or "").strip().upper() != ADMIN_USERNAME.upper())
                                or int(current["auth_version"]) != int(session.get("auth_version", -1))):
                            session.clear()
                            user = None
                        else:
                            user = _build_public_user(current)
                            session["user_cache"] = user
                except Exception:
                    mark_db_unavailable()
                    user = None
    else:
        user = None

    g._rover_user_loaded = True
    g._rover_user = user
    return user

AUDIT_RETENTION_HOURS = 7 * 24
AUDIT_RETENTION_SECONDS = AUDIT_RETENTION_HOURS * 60 * 60
AUDIT_RETENTION_ACTIONS = ("LOGIN", "LOGOUT")

def _audit_event_is_recent(item, cutoff=None):
    if item.get("action") not in AUDIT_RETENTION_ACTIONS:
        return True
    stamp = _parse_iso_datetime(item.get("created_at"))
    return bool(stamp and stamp >= (cutoff or datetime.now(timezone.utc) - timedelta(seconds=AUDIT_RETENTION_SECONDS)))

def prune_local_login_events():
    cutoff = datetime.now(timezone.utc) - timedelta(seconds=AUDIT_RETENTION_SECONDS)
    with lock:
        recent_actions[:] = [x for x in recent_actions if _audit_event_is_recent(x, cutoff)]

def recent_action(action, details="", user=None):
    u = user or current_user()
    entry = {
        "id": f"local-{time.time_ns()}",
        "username": u["username"] if u else "anonymous",
        "display_name": u.get("display_name") if u else None,
        "role": u.get("role") if u else None,
        "action": action,
        "details": details,
        "ip_address": client_ip(),
        "user_agent": request.headers.get("User-Agent", "")[:500],
        "session_id": session.get("audit_session_id"),
        "created_at": datetime.now(timezone.utc).isoformat(),
    }
    with lock:
        recent_actions.insert(0, entry)
        cutoff = datetime.now(timezone.utc) - timedelta(seconds=AUDIT_RETENTION_SECONDS)
        recent_actions[:] = [x for x in recent_actions if _audit_event_is_recent(x, cutoff)]
        retained = [x for x in recent_actions if x.get("action") in AUDIT_RETENTION_ACTIONS]
        other = [x for x in recent_actions if x.get("action") not in AUDIT_RETENTION_ACTIONS][:100]
        recent_actions[:] = sorted(retained + other, key=lambda x: str(x.get("created_at", "")), reverse=True)

_last_audit_prune_at = 0.0
_AUDIT_PRUNE_INTERVAL_SECONDS = 3600.0

def audit(action, details="", user=None):
    global _last_audit_prune_at
    prune_local_login_events()
    if not db_available():
        recent_action(action, details, user)
        if action in AUDIT_RETENTION_ACTIONS:
            write_shared_login_event(user or current_user(), details, action)
        return
    u = user or current_user()
    now_mono = time.monotonic()
    should_prune = action in AUDIT_RETENTION_ACTIONS or (now_mono - _last_audit_prune_at >= _AUDIT_PRUNE_INTERVAL_SECONDS)
    try:
        # Reuse one database connection for optional retention pruning and the insert.
        with get_db() as conn:
            with conn.cursor() as cur:
                if should_prune:
                    cur.execute(
                        """DELETE FROM audit_log
                           WHERE action IN ('LOGIN','LOGOUT')
                             AND created_at < NOW() - INTERVAL '7 days'"""
                    )
                    _last_audit_prune_at = now_mono
                cur.execute(
                    """INSERT INTO audit_log
                       (username,display_name,role,action,details,ip_address,user_agent,session_id)
                       VALUES (%s,%s,%s,%s,%s,%s,%s,%s)""",
                    (
                        u["username"] if u else "anonymous",
                        u.get("display_name") if u else None,
                        u.get("role") if u else None,
                        action,
                        details,
                        client_ip(),
                        request.headers.get("User-Agent", "")[:500],
                        session.get("audit_session_id"),
                    ),
                )
    except Exception:
        recent_action(action, details, user)
        mark_db_unavailable()
        if action in AUDIT_RETENTION_ACTIONS:
            write_shared_login_event(user or current_user(), details, action)
def require_login(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        if not current_user():
            return jsonify({"ok": False, "error": "Login required"}), 401
        return fn(*args, **kwargs)
    return wrapper

def require_control(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        u = current_user()
        if not u:
            return jsonify({"ok": False, "error": "Login required"}), 401
        if u.get("role") != "admin" and not u.get("can_control"):
            return jsonify({"ok": False, "error": "Rover-control permission required"}), 403
        return fn(*args, **kwargs)
    return wrapper

def require_camera(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        u = current_user()
        if not u:
            return jsonify({"ok": False, "error": "Login required"}), 401
        if u.get("role") != "admin" and not u.get("can_camera", True):
            return jsonify({"ok": False, "error": "Camera access has been disabled by ADMIN"}), 403
        return fn(*args, **kwargs)
    return wrapper

def require_gps(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        u = current_user()
        if not u:
            return jsonify({"ok": False, "error": "Login required"}), 401
        if u.get("role") != "admin" and not u.get("can_gps", True):
            return jsonify({"ok": False, "error": "GPS access has been disabled by ADMIN"}), 403
        return fn(*args, **kwargs)
    return wrapper

def require_devices(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        u = current_user()
        if not u:
            return jsonify({"ok": False, "error": "Login required"}), 401
        if u.get("role") != "admin" and not u.get("can_devices", True):
            return jsonify({"ok": False, "error": "Device access has been disabled by ADMIN"}), 403
        return fn(*args, **kwargs)
    return wrapper

def require_activity(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        u = current_user()
        if not u:
            return jsonify({"ok": False, "error": "Login required"}), 401
        if u.get("role") != "admin" and not u.get("can_activity", True):
            return jsonify({"ok": False, "error": "Activity access has been disabled by ADMIN"}), 403
        return fn(*args, **kwargs)
    return wrapper

def require_manage(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        u = current_user()
        if not u:
            return jsonify({"ok": False, "error": "Login required"}), 401
        if u["role"] != "admin":
            return jsonify({"ok": False, "error": "Admin access required"}), 403
        return fn(*args, **kwargs)
    return wrapper

def require_admin(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        u = current_user()
        if not u:
            return jsonify({"ok": False, "error": "Login required"}), 401
        if u["role"] != "admin":
            return jsonify({"ok": False, "error": "Admin access required"}), 403
        return fn(*args, **kwargs)
    return wrapper


def _asset_response(filename, mimetype=None):
    """Serve a Workers Static Asset when running on Cloudflare; fall back to disk locally."""
    try:
        env = request.environ.get("workers.env")
        assets = getattr(env, "ASSETS", None) if env is not None else None
        if assets is not None and run_sync is not None:
            # Cloudflare's Flask integration accepts an asset URL string
            # directly; query parameters on the inbound dashboard request
            # are intentionally not forwarded to the static asset lookup.
            asset_response = run_sync(assets.fetch(f"https://assets.local/{filename}"))
            body = run_sync(asset_response.bytes())
            response = Response(body, status=int(asset_response.status), headers=asset_response.headers)
            if mimetype:
                response.headers["Content-Type"] = mimetype
            return response
    except Exception:
        pass
    return send_from_directory(BASE_DIR, filename, mimetype=mimetype)


def add_track():
    with lock:
        track.append({"lat": state["lat"], "lon": state["lon"], "t": state["updated"]})
        if len(track) > 1000:
            del track[:200]

@app.get("/")
@app.get("/index.html")
def index():
    # Never serve the dashboard shell without a verified authenticated session.
    # In particular, query-string flags (including the retired demo=1 flag) must
    # never create a public entry path around the login screen.
    # The signed, server-validated session is the authorization boundary.
    # Do not consume a one-time dashboard_entry flag: a valid user must be able
    # to refresh or reopen the dashboard until logout or session expiry.
    if not current_user():
        session.clear()
        response = redirect("/secure-login?ui=20261005", code=302)
        response.delete_cookie("rover_auth", path="/")
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
        return response
    response = _asset_response("index.html", "text/html; charset=utf-8")
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    response.headers["Pragma"] = "no-cache"
    response.headers["Expires"] = "0"
    return response

@app.get("/demo")
def demo_entry():
    # Retired public demo route: always require the normal login flow.
    return redirect("/secure-login?ui=20261005", code=302)

@app.get("/login.html")
def login_page():
    response = _asset_response("login.html", "text/html; charset=utf-8")
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    response.headers["Pragma"] = "no-cache"
    response.headers["Expires"] = "0"
    return response

@app.get("/secure-login")
def secure_login():
    return redirect("/login.html", code=302)

@app.get("/face-lab")
@app.get("/face-lab/")
@app.get("/face-lab/index.html")
def face_lab_page():
    u = current_user()
    if not u:
        session.clear()
        response = redirect("/secure-login?ui=20261005", code=302)
        response.delete_cookie("rover_auth", path="/")
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
        return response
    if u.get("role") != "admin":
        return jsonify({"ok": False, "error": "Admin access required"}), 403
    response = _asset_response("face-lab/index.html", "text/html; charset=utf-8")
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    response.headers["Pragma"] = "no-cache"
    response.headers["Expires"] = "0"
    return response

_FACE_LAB_PROFILES = {}

@app.get("/api/face-lab/enrollments")
@require_admin
def face_lab_list():
    resp = jsonify({"ok": True, "enrollments": list(_FACE_LAB_PROFILES.values())})
    resp.headers["Cache-Control"] = "no-store"
    return resp

@app.post("/api/face-lab/enrollments")
@require_admin
def face_lab_create():
    body = request.get_json(silent=True) or {}
    name = str(body.get("name") or "").strip()[:60]
    if not name:
        return jsonify({"ok": False, "error": "Person name is required."}), 400
    raw_desc = body.get("descriptors") if isinstance(body.get("descriptors"), list) else []
    if not (1 <= len(raw_desc) <= 3):
        return jsonify({"ok": False, "error": "Provide 1 to 3 SFace 128-dim templates."}), 400
    descriptors = []
    for d in raw_desc:
        if not isinstance(d, list) or len(d) != 128:
            return jsonify({"ok": False, "error": "Each SFace template must have 128 values."}), 400
        try:
            clean = [max(-127, min(127, round(float(v)))) for v in d]
        except (TypeError, ValueError):
            return jsonify({"ok": False, "error": "SFace template contains invalid numbers."}), 400
        if not any(clean):
            return jsonify({"ok": False, "error": "SFace template cannot be all zeros."}), 400
        descriptors.append(clean)
    thumb = str(body.get("thumb") or "")
    if thumb and not thumb.startswith("data:image/jpeg;base64,"):
        return jsonify({"ok": False, "error": "Invalid JPEG thumbnail."}), 400
    model_version = str(body.get("modelVersion") or "sface-2021dec-int8")[:64]
    existing = next((p for p in _FACE_LAB_PROFILES.values() if p["name"].lower() == name.lower()), None)
    if existing:
        existing["descriptors"] = (existing["descriptors"] + descriptors)[-6:]
        if thumb:
            existing["thumb"] = thumb
        existing["modelVersion"] = model_version
        return jsonify({"ok": True, "id": existing["id"], "updated": True})
    if len(_FACE_LAB_PROFILES) >= 25:
        return jsonify({"ok": False, "error": "Sandbox limit of 25 profiles reached."}), 400
    pid = str(uuid.uuid4())
    _FACE_LAB_PROFILES[pid] = {
        "id": pid, "name": name, "thumb": thumb, "modelVersion": model_version,
        "descriptors": descriptors, "createdAt": datetime.now(timezone.utc).isoformat(),
    }
    return jsonify({"ok": True, "id": pid, "updated": False})

@app.delete("/api/face-lab/enrollments/<profile_id>")
@require_admin
def face_lab_delete(profile_id):
    existed = _FACE_LAB_PROFILES.pop(str(profile_id), None) is not None
    return jsonify({"ok": True, "deleted": existed})

@app.get("/device-client.html")
def device_client_page():
    response = _asset_response("device-client.html", "text/html; charset=utf-8")
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    response.headers["Pragma"] = "no-cache"
    response.headers["Expires"] = "0"
    return response

@app.get("/fleet-panel.js")
def fleet_panel_js():
    response = _asset_response("fleet-panel.js", "application/javascript")
    response.headers["Cache-Control"] = "no-cache"
    return response

@app.post("/api/logout")
def logout_to_login():
    """Record an authenticated sign-out before clearing the browser session."""
    user = current_user()
    if user:
        audit("LOGOUT", "User logged out", user)
        try:
            write_shared_login_event(user, "User logged out", "LOGOUT")
        except Exception:
            pass
    session.clear()
    response = redirect("/login.html", code=302)
    response.delete_cookie(
        "rover_session", path="/", secure=True, httponly=True, samesite="Lax"
    )
    response.delete_cookie(
        "rover_auth", path="/", secure=True, httponly=True, samesite="Lax"
    )
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    response.headers["Pragma"] = "no-cache"
    return response

def cached_static(filename, mimetype):
    response = _asset_response(filename, mimetype)
    # app.js and style.css are loaded with a version query string in index.html.
    # Let browsers/CDN cache them so routine dashboard loads do not invoke Flask
    # just to re-download unchanged static assets.
    response.headers["Cache-Control"] = "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800"
    return response

@app.get("/app.js")
def app_js():
    return cached_static("app.js", "application/javascript")

@app.get("/style.css")
def style_css():
    return cached_static("style.css", "text/css")

_FLEET_ASSETS = {
    "fleet-panel.js": "application/javascript", "fleet-panel.css": "text/css",
    "fleet-protocol.js": "application/javascript", "device-client.js": "application/javascript",
    "device-client.html": "text/html; charset=utf-8",
}

# Static files in public/ that a standalone Flask host (run.py / scripts/run_local.sh) must serve itself.
# On Cloudflare the Workers Assets binding answers these paths before the Worker runs, so this only
# matters locally.  Without it the single-segment route below shadowed every public asset (vision-core.js,
# monitor.js, ...) with a JSON 404.  Only plain top-level files with a whitelisted extension are served;
# HTML pages other than device-client.html stay behind their own explicit routes.
_PUBLIC_ASSET_TYPES = {
    ".js": "application/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png",
    ".webp": "image/webp", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".ico": "image/x-icon",
    ".webmanifest": "application/manifest+json", ".txt": "text/plain; charset=utf-8", ".xml": "application/xml",
    ".mjs": "application/javascript", ".wasm": "application/wasm", ".onnx": "application/octet-stream",
    ".task": "application/octet-stream", ".json": "application/json",
}
_PUBLIC_ASSET_NAME = __import__("re").compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$")

def _public_asset_type(name):
    if not _PUBLIC_ASSET_NAME.match(name):
        return None
    mimetype = _PUBLIC_ASSET_TYPES.get(os.path.splitext(name)[1].lower())
    if mimetype and (BASE_DIR / name).is_file():
        return mimetype
    return None

@app.get("/<name>")
def fleet_static(name):
    mimetype = _FLEET_ASSETS.get(name) or _public_asset_type(name)
    if mimetype is None:
        return jsonify({"ok": False, "error": "Not found"}), 404
    # Public static code only. Device secrets are never embedded; every API call is authenticated.
    return cached_static(name, mimetype)

@app.get("/<path:asset_path>")
def nested_public_asset(asset_path):
    """Serve allowlisted nested public model/runtime files for standalone Flask hosts.

    Cloudflare Workers Assets already serves nested paths. Keep the local fallback scoped to the three
    static trees used by face AI; no directory browsing, dotfiles, traversal, or arbitrary extensions.
    """
    parts = Path(asset_path).parts
    if (not parts or parts[0] not in {"arcface", "models", "vendor", "face-lab"}
            or any(part in {"", ".", ".."} or part.startswith(".") for part in parts)):
        return jsonify({"ok": False, "error": "Not found"}), 404
    mimetype = _PUBLIC_ASSET_TYPES.get(Path(parts[-1]).suffix.lower())
    if mimetype is None:
        return jsonify({"ok": False, "error": "Not found"}), 404
    public_root = (BASE_DIR).resolve()
    target = (public_root / Path(*parts)).resolve()
    if not target.is_relative_to(public_root) or not target.is_file():
        return jsonify({"ok": False, "error": "Not found"}), 404
    return cached_static(asset_path, mimetype)

@app.get("/sw.js")
def service_worker():
    return _asset_response("sw.js", "application/javascript")

@app.get("/manifest.webmanifest")
def manifest():
    return _asset_response("manifest.webmanifest", "application/manifest+json")



@app.get("/rover-device.webp")
def rover_device_photo():
    return cached_static("rover-device.webp", "image/webp")

@app.get("/rover-left.webp")
def rover_left_photo():
    return cached_static("rover-left.webp", "image/webp")

@app.get("/api/health")
def health():
    # Public diagnostic endpoint: expose configuration status only, never secrets.
    return jsonify({
        "ok": True,
        "service": "ROVER-01",
        "runtime": "cloudflare-worker",
        "session_configured": bool(SESSION_SECRET),
        "session_secret_dedicated": SESSION_SECRET_DEDICATED,
        "admin_configured": bool(ADMIN_USERNAME and (ADMIN_PASSWORD or ADMIN_PASSWORD_HASH)),
        "legacy_bridge_configured": bool(LEGACY_AUTH_ENABLED and LEGACY_AUTH_URL and CF_ENV is not None),
        "legacy_auth_enabled": bool(LEGACY_AUTH_ENABLED and LEGACY_AUTH_URL),
        "auth_path_configured": bool(
            (ADMIN_USERNAME and (ADMIN_PASSWORD or ADMIN_PASSWORD_HASH))
            or (LEGACY_AUTH_ENABLED and LEGACY_AUTH_URL)
        ),
        "realtime_bound": bool(_realtime_stub()),
    })

@app.get("/api/health/database")
def database_health():
    """Public, non-sensitive operational status for the configured database."""
    ensure_db()
    diagnostics = database_diagnostics()
    if not db_available():
        return jsonify({
            "ok": False,
            "database": "unavailable",
            "connection_path": database_connection_path(),
            "store_configured": diagnostics["store_configured"],
            "driver_available": diagnostics["driver_available"],
            "error_class": DB_INIT_ERROR_CLASS,
            "error_code": DB_INIT_ERROR_CODE,
            "initialization_stage": DB_INIT_STAGE,
            "error_hint": _database_error_hint(DB_INIT_ERROR_CODE),
        }), 503
    try:
        conn = get_db()
        if conn is None:
            raise RuntimeError("Database connection unavailable")
        with conn:
            with conn.cursor() as cur:
                cur.execute("SELECT 1")
                result = cur.fetchone()
        if not result or result[0] != 1:
            raise RuntimeError("Database health query failed")
        return jsonify({
            "ok": True,
            "database": "connected",
            "connection_path": database_connection_path(),
            "store_configured": True,
            "driver_available": True,
        }), 200
    except Exception as exc:
        return jsonify({
            "ok": False,
            "database": "connection_failed",
            "store_configured": diagnostics["store_configured"],
            "driver_available": diagnostics["driver_available"],
            "error_class": type(exc).__name__,
            "error_code": _database_error_code(exc),
            "initialization_stage": "health_query",
            "error_hint": _database_error_hint(_database_error_code(exc)),
        }), 503


@app.get("/api/admin/database-check")
@require_admin
def admin_database_check():
    """Admin-only, read-only PostgreSQL connectivity check via the configured store."""
    connection_path = database_connection_path()
    diagnostics = database_diagnostics()
    if connection_path == "not_configured" or not diagnostics["driver_available"]:
        return jsonify({
            "ok": False,
            "database": "unavailable",
            "connection_path": connection_path,
            "error": "Database connection is not configured.",
            "diagnostics": diagnostics,
        }), 503
    try:
        conn = get_db()
        if conn is None:
            return jsonify({
                "ok": False,
                "database": "unavailable",
                "connection_path": connection_path,
                "error": "Database connection is not available.",
                "diagnostics": database_diagnostics(),
            }), 503
        with conn:
            with conn.cursor() as cur:
                cur.execute("SELECT 1")
                result = cur.fetchone()
        if not result or result[0] != 1:
            raise RuntimeError("Database test query returned an unexpected result")
        return jsonify({
            "ok": True,
            "database": "connected",
            "connection_path": connection_path,
            "test": "SELECT 1",
            "diagnostics": database_diagnostics(),
        }), 200
    except Exception as exc:
        mark_db_unavailable()
        return jsonify({
            "ok": False,
            "database": "connection_failed",
            "connection_path": connection_path,
            "error": "The database connection test failed. Check Hyperdrive and Neon connection settings.",
            "error_class": type(exc).__name__,
            "diagnostics": database_diagnostics(),
        }), 503


@app.get("/api/ping")
def ping():
    # Public, lightweight warm-up endpoint used by the static sign-in screen.
    # It keeps the Python function ready before the operator submits credentials.
    response = jsonify({"ok": True, "service": "ROVER-01"})
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    return response

@app.get("/api/me")
@require_login
def me():
    return jsonify({"ok": True, "user": current_user(), "db_connected": db_available()})

@app.get("/api/bootstrap")
@require_login
def bootstrap():
    u=current_user()
    snapshot = read_shared_live_state(force=True)
    if snapshot:
        apply_shared_live_state(snapshot)
    with lock:
        telemetry={**state, "track": track[-120:]}
    if snapshot:
        telemetry["sync_version"]=snapshot.get("sync_version")
        telemetry["sync_source"]=snapshot.get("sync_source")
        telemetry["sync_at"]=snapshot.get("sync_at")
    if telemetry.get("last_known_loss") is None:
        persisted_loss=read_persistent_last_known_loss(str(telemetry.get("device_id") or "ROVER-01"))
        if persisted_loss: telemetry["last_known_loss"]=persisted_loss
    telemetry = _redact_telemetry_for_user(telemetry, u)
    return jsonify({"ok":True,"user":u,"telemetry":telemetry,"db_connected":db_available()})

def _signed_worker_legacy_user():
    """Read a legacy-authenticated user injected by the async Worker layer.

    The async Worker performs the external Fetch call. It then signs this
    compact user payload with the same session secret before forwarding the
    request into Flask, so browser-supplied headers cannot impersonate a user.
    """
    payload = request.headers.get("X-DEFENX-LEGACY-USER", "")
    signature = request.headers.get("X-DEFENX-LEGACY-SIG", "")
    if not payload or not signature or not SESSION_SECRET:
        return None
    try:
        expected = hmac.new(
            str(SESSION_SECRET).encode("utf-8"),
            payload.encode("ascii"),
            hashlib.sha256,
        ).hexdigest()
        if not hmac.compare_digest(expected, signature):
            return None
        padded = payload + "=" * (-len(payload) % 4)
        user = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))
        if not isinstance(user, dict):
            return None
        username = str(user.get("username") or "").strip().upper()
        role = str(user.get("role") or "user").strip().lower()
        if not username or role not in {"admin", "user"}:
            return None
        return {
            "id": str(user.get("id") or f"legacy-{username.lower()}"),
            "username": username,
            "display_name": str(user.get("display_name") or username)[:120],
            "role": role,
            "enabled": bool(user.get("enabled", True)),
            "can_control": bool(user.get("can_control", True)),
            "can_manage_users": bool(user.get("can_manage_users", False)),
            "created_at": user.get("created_at"),
            "last_login_at": datetime.now(timezone.utc).isoformat(),
        }
    except Exception as exc:
        print(f"DEFENX signed legacy authentication rejected: {type(exc).__name__}")
        return None

@app.post("/api/login")
def login():
    # Worker bindings may only become available when the entrypoint runs.
    # Trust the current runtime signing key, not the import-time snapshot alone.
    if not app.secret_key or app.secret_key == "DEFENX-CLOUDFLARE-BOOTSTRAP-INVALID":
        return jsonify({
            "ok": False,
            "error": "Cloudflare SESSION_SECRET is not configured."
        }), 503
    ip = client_ip()
    if login_rate_limited(ip):
        response = jsonify({"ok": False, "error": "Too many login attempts. Please wait 5 minutes."})
        response.status_code = 429
        response.headers["Retry-After"] = str(LOGIN_WINDOW_SECONDS)
        return response
    # Fast path for configured operator accounts: do not wait for a database
    # connection during sign-in. This keeps the command gate responsive after
    # cold starts and when the database is temporarily unavailable.
    data = request.get_json(silent=True) or {}
    raw_username = str(data.get("username", "")).strip()
    # Preserve the real login ID for database/email-style accounts. A compact
    # comparison key is used only for admin aliases and runtime lookup.
    username = raw_username.upper()
    login_identifier = raw_username

    def normalize_login_id(value):
        return "".join(ch for ch in str(value or "").upper() if ch.isalnum())

    runtime_id_user = next(
        (user for user in runtime_users.values()
         if str(user.get("id", "")).casefold() == login_identifier.casefold()),
        None,
    )
    if runtime_id_user:
        username = str(runtime_id_user.get("username") or username).strip().upper()
    login_key = normalize_login_id(username)
    canonical_username = username
    password = str(data.get("password", ""))
    database_configured = bool(NEON_DIRECT_DATABASE_URL or DATABASE_URL or _cf_hyperdrive())

    # Keep validation consistent with the Worker-native login path: malformed
    # or incomplete credentials are client errors, not authentication failures.
    if not username or not password:
        return jsonify({
            "ok": False,
            "error": "Enter login ID and password.",
            "field": "username" if not username else "password",
        }), 400

    # Keep the admin sign-in compatible with the previous dashboard. ADMIN,
    # ADMINISTRATOR, DEFENX ADMIN and ROVER ADMIN all map to the configured admin.
    admin_login_ids = {
        normalize_login_id(x)
        for x in {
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
        }
        if x
    }
    fast_user = _signed_worker_legacy_user()
    approved_friend = next((name for name in KNOWN_FRIEND_USERNAMES if normalize_login_id(name) == login_key), None)
    is_admin_login = login_key in admin_login_ids
    is_revoked_anirudh = login_key == "ANIRUDH"
    if is_revoked_anirudh or (not is_admin_login and not approved_friend and not database_configured):
        fast_user = None
        record_login_failure(ip)
        try:
            audit("LOGIN_FAILED", f"Rejected login attempt for {raw_username[:40]}", {"username": raw_username[:40] or "unknown", "display_name": None, "role": None})
        except Exception:
            pass
        return jsonify({"ok": False, "error": "Invalid login ID or password.", "field": "username"}), 401

    if is_admin_login:
        username = ADMIN_USERNAME
        canonical_username = ADMIN_USERNAME
    elif approved_friend:
        username = approved_friend
        canonical_username = approved_friend
    else:
        username = raw_username.upper()
        canonical_username = raw_username.upper()
    if fast_user and (
        str(fast_user.get("role") or "").lower() != "admin"
        or normalize_login_id(fast_user.get("username")) not in admin_login_ids
    ):
        fast_user = None
    admin_password_valid = bool(ADMIN_PASSWORD and _safe_equal(password, ADMIN_PASSWORD))
    if not admin_password_valid and ADMIN_PASSWORD_HASH:
        try:
            admin_password_valid = safe_check_password_hash(ADMIN_PASSWORD_HASH, password)
        except Exception:
            admin_password_valid = False
    admin_db_override = False
    admin_db_row = None
    if is_admin_login and ADMIN_USERNAME and db_available():
        try:
            ensure_db()
            if db_available():
                with get_db() as conn:
                    with conn.cursor(row_factory=_dict_row_factory()) as cur:
                        cur.execute(
                            """SELECT u.id, u.display_name, u.password_hash,
                                      COALESCE(c.password_origin, 'environment') AS password_origin
                               FROM users u
                               LEFT JOIN user_access_controls c ON c.user_id = u.id
                               WHERE UPPER(u.username)=UPPER(%s) LIMIT 1""",
                            (ADMIN_USERNAME,),
                        )
                        admin_db_row = cur.fetchone()
                        if admin_db_row:
                            pw_origin = str(admin_db_row.get("password_origin") or "").strip().lower()
                            pw_hash = str(admin_db_row.get("password_hash") or "")
                            if pw_origin in {"admin_reset", "user_changed"} and pw_hash and not pw_hash.startswith("disabled$"):
                                admin_db_override = True
        except Exception:
            admin_db_row = None
            admin_db_override = False
    if is_admin_login and admin_db_override:
        # ADMIN has a database-managed password override; fall through to PostgreSQL verification below
        # so the new DB password is enforced and the old environment secret is rejected.
        fast_user = None
    elif is_admin_login and ADMIN_USERNAME and admin_password_valid:
        fast_user = {
            "id": "env-admin",
            "username": ADMIN_USERNAME or "ADMIN",
            "display_name": ADMIN_DISPLAY_NAME,
            "role": "admin",
            "enabled": True,
            "disabled_until": None,
            "temporarily_disabled": False,
            "can_control": True,
            "can_camera": True,
            "can_gps": True,
            "can_devices": True,
            "can_activity": True,
            "can_manage_users": True,
            "must_change_password": False,
            "created_at": None,
            "last_login_at": datetime.now(timezone.utc).isoformat(),
        }
        if admin_db_row:
            fast_user["id"] = str(admin_db_row["id"])
            if admin_db_row.get("display_name"):
                fast_user["display_name"] = admin_db_row["display_name"]
            if db_available():
                try:
                    with get_db() as conn:
                        with conn.cursor() as cur:
                            cur.execute("UPDATE users SET last_login_at=NOW() WHERE id=%s", (admin_db_row["id"],))
                except Exception:
                    pass
    elif is_admin_login:
        fast_user = None
        record_login_failure(ip)
        try:
            audit("LOGIN_FAILED", "Invalid ADMIN login attempt", {"username": ADMIN_USERNAME or "ADMIN", "display_name": ADMIN_DISPLAY_NAME, "role": "admin"})
        except Exception:
            pass
        return jsonify({"ok": False, "error": "Invalid login ID or password.", "field": "password"}), 401

    if fast_user:
        clear_login_failures(ip)
        session.clear()
        session.permanent = False
        session["fallback_user"] = fast_user
        session["user_cache"] = fast_user
        session["auth_source"] = "legacy" if request.headers.get("X-DEFENX-LEGACY-USER") else "environment"
        session["dashboard_entry"] = True
        session["audit_session_id"] = str(uuid.uuid4())
        session["login_at_ms"] = int(time.time() * 1000)
        try:
            recent_action("LOGIN", "Successful login", fast_user)
            write_shared_login_event(fast_user, "Successful login", "LOGIN")
        except Exception as exc:
            print(f"DEFENX login audit skipped: {type(exc).__name__}")
        try:
            db_status = bool(_db_initialized and db_available())
        except Exception:
            db_status = False
        response = jsonify({"ok": True, "user": fast_user, "db_connected": db_status})
        response.set_cookie(
            "rover_auth", "1", max_age=60 * 60 * 12,
            secure=_config("COOKIE_SECURE", "1") != "0",
            httponly=True, samesite="Lax", path="/"
        )
        return response

    try:
        ensure_db()
        database_ready = db_available()
    except Exception as exc:
        print(f"DEFENX login database preflight failed: {type(exc).__name__}")
        database_ready = False

    if not database_ready:
        record_login_failure(ip)
        try:
            audit("LOGIN_FAILED", f"Failed login attempt for {canonical_username}", {"username": canonical_username, "display_name": None, "role": None})
        except Exception:
            pass
        return jsonify({
            "ok": False,
            "error": "Invalid login ID or password.",
            "field": "password" if approved_friend else "username",
        }), 401

    with get_db() as conn:
        with conn.cursor(row_factory=_dict_row_factory()) as cur:
            cur.execute(
                """SELECT u.*,
                          COALESCE(c.can_camera,TRUE) AS can_camera,
                          COALESCE(c.can_gps,TRUE) AS can_gps,
                          COALESCE(c.can_devices,TRUE) AS can_devices,
                          COALESCE(c.can_activity,TRUE) AS can_activity,
                          COALESCE(c.must_change_password,FALSE) AS must_change_password,
                          c.disabled_until,
                          COALESCE(c.password_origin,'existing') AS password_origin
                   FROM users u LEFT JOIN user_access_controls c ON c.user_id = u.id
                   WHERE UPPER(u.username)=UPPER(%s) LIMIT 1""",
                (canonical_username,),
            )
            user = cur.fetchone()

            if not user:
                try:
                    database_user_id = str(uuid.UUID(login_identifier))
                except (TypeError, ValueError, AttributeError):
                    database_user_id = None
                if database_user_id:
                    cur.execute(
                        """SELECT u.*,
                                  COALESCE(c.can_camera,TRUE) AS can_camera,
                                  COALESCE(c.can_gps,TRUE) AS can_gps,
                                  COALESCE(c.can_devices,TRUE) AS can_devices,
                                  COALESCE(c.can_activity,TRUE) AS can_activity,
                                  COALESCE(c.must_change_password,FALSE) AS must_change_password,
                                  c.disabled_until,
                                  COALESCE(c.password_origin,'existing') AS password_origin
                           FROM users u LEFT JOIN user_access_controls c ON c.user_id = u.id
                           WHERE u.id=%s LIMIT 1""",
                        (database_user_id,),
                    )
                    user = cur.fetchone()
                    if user:
                        canonical_username = str(user.get("username") or canonical_username)
                        username = canonical_username
                        login_key = normalize_login_id(username)

            active_friends = _build_friend_accounts()
            friend_config = next(
                (friend for friend in active_friends if normalize_login_id(friend["username"]) == login_key or friend["username"] == canonical_username),
                None,
            )
            if friend_config:
                configured_hash = friend_config.get("password_hash")
                configured_password = friend_config.get("password")
                if user:
                    pw_hash = str(user.get("password_hash") or "")
                    pw_origin = str(user.get("password_origin") or "").strip().lower()
                    is_disabled_placeholder = pw_hash.startswith("disabled$")
                    might_be_legacy_placeholder = (
                        bool(configured_hash or configured_password)
                        and not is_disabled_placeholder
                        and user.get("last_login_at") is None
                        and pw_origin not in {"env", "admin_reset", "user_changed"}
                    )
                    if might_be_legacy_placeholder:
                        cur.execute(
                            "SELECT 1 FROM audit_log WHERE UPPER(username)=UPPER(%s) AND action IN ('PASSWORD_RESET','PASSWORD_CHANGED','USER_CREATED') LIMIT 1",
                            (canonical_username,),
                        )
                        if cur.fetchone():
                            might_be_legacy_placeholder = False

                    if is_disabled_placeholder or might_be_legacy_placeholder:
                        if configured_hash:
                            pw_ok = safe_check_password_hash(configured_hash, password)
                            new_hash = configured_hash
                        elif configured_password is not None:
                            pw_ok = _safe_equal(password, configured_password)
                            new_hash = generate_password_hash(password) if pw_ok else None
                        else:
                            pw_ok = False
                            new_hash = None
                        if not pw_ok:
                            record_login_failure(ip)
                            audit("LOGIN_FAILED", f"Invalid login attempt for {canonical_username}", user)
                            return jsonify({"ok": False, "error": "Invalid login ID or password.", "field": "password"}), 401
                        if not user["enabled"] or _is_temporarily_disabled(user):
                            record_login_failure(ip)
                            audit("LOGIN_FAILED", f"Blocked login to disabled account {canonical_username}", user)
                            return jsonify({"ok": False, "error": "This account is currently disabled by ADMIN."}), 403
                        cur.execute(
                            "UPDATE users SET password_hash=%s, last_login_at=NOW() WHERE id=%s",
                            (new_hash, user["id"]),
                        )
                        _upsert_user_access_controls(cur, user["id"], must_change_password=False, password_origin="env")
                    else:
                        if not safe_check_password_hash(pw_hash, password):
                            record_login_failure(ip)
                            audit("LOGIN_FAILED", f"Invalid login attempt for {canonical_username}", user)
                            return jsonify({"ok": False, "error": "Invalid login ID or password.", "field": "password"}), 401
                        if not user["enabled"] or _is_temporarily_disabled(user):
                            record_login_failure(ip)
                            audit("LOGIN_FAILED", f"Blocked login to disabled account {canonical_username}", user)
                            return jsonify({"ok": False, "error": "This account is currently disabled by ADMIN."}), 403
                        cur.execute("UPDATE users SET last_login_at=NOW() WHERE id=%s", (user["id"],))
                    cur.execute(
                        """SELECT u.*,
                                  COALESCE(c.can_camera,TRUE) AS can_camera,
                                  COALESCE(c.can_gps,TRUE) AS can_gps,
                                  COALESCE(c.can_devices,TRUE) AS can_devices,
                                  COALESCE(c.can_activity,TRUE) AS can_activity,
                                  COALESCE(c.must_change_password,FALSE) AS must_change_password,
                                  c.disabled_until,
                                  COALESCE(c.password_origin,'existing') AS password_origin
                           FROM users u LEFT JOIN user_access_controls c ON c.user_id = u.id
                           WHERE u.id=%s""",
                        (user["id"],),
                    )
                    user = cur.fetchone()
                else:
                    if configured_hash:
                        valid = safe_check_password_hash(configured_hash, password)
                        password_hash = configured_hash
                    else:
                        valid = (
                            configured_password is not None
                            and _safe_equal(password, configured_password)
                        )
                        password_hash = generate_password_hash(password) if valid else None
                    if not valid:
                        record_login_failure(ip)
                        audit("LOGIN_FAILED", f"Invalid login attempt for {canonical_username}", {"username": canonical_username, "display_name": None, "role": "user"})
                        return jsonify({"ok": False, "error": "Invalid login ID or password.", "field": "password"}), 401
                    friend_id = str(uuid.uuid4())
                    cur.execute(
                        """INSERT INTO users
                           (id,username,display_name,password_hash,role,enabled,can_control,can_manage_users,last_login_at)
                           VALUES (%s,%s,%s,%s,'user',TRUE,TRUE,FALSE,NOW())""",
                        (
                            friend_id,
                            username,
                            friend_config.get("display_name") or username,
                            password_hash,
                        ),
                    )
                    _upsert_user_access_controls(cur, friend_id, must_change_password=False, password_origin="env")
                    cur.execute(
                        """SELECT u.*,
                                  COALESCE(c.can_camera,TRUE) AS can_camera,
                                  COALESCE(c.can_gps,TRUE) AS can_gps,
                                  COALESCE(c.can_devices,TRUE) AS can_devices,
                                  COALESCE(c.can_activity,TRUE) AS can_activity,
                                  COALESCE(c.must_change_password,FALSE) AS must_change_password,
                                  c.disabled_until,
                                  COALESCE(c.password_origin,'env') AS password_origin
                           FROM users u LEFT JOIN user_access_controls c ON c.user_id = u.id
                           WHERE u.id=%s""",
                        (friend_id,),
                    )
                    user = cur.fetchone()
            elif not user:
                record_login_failure(ip)
                audit("LOGIN_FAILED", f"Invalid login attempt for {raw_username[:40]}", {"username": raw_username[:40] or "unknown", "display_name": None, "role": None})
                return jsonify({"ok": False, "error": "Invalid login ID or password.", "field": "username"}), 401
            elif str(user.get("username") or "").strip().upper() == "ANIRUDH" or not safe_check_password_hash(user["password_hash"], password):
                record_login_failure(ip)
                audit("LOGIN_FAILED", f"Invalid login attempt for {canonical_username}", user)
                return jsonify({"ok": False, "error": "Invalid login ID or password.", "field": "password"}), 401
            elif not user["enabled"] or _is_temporarily_disabled(user):
                record_login_failure(ip)
                audit("LOGIN_FAILED", f"Blocked login to disabled account {canonical_username}", user)
                return jsonify({"ok": False, "error": "This account is currently disabled by ADMIN."}), 403
            else:
                cur.execute("UPDATE users SET last_login_at=NOW() WHERE id=%s", (user["id"],))
                cur.execute(
                    """SELECT u.*,
                              COALESCE(c.can_camera,TRUE) AS can_camera,
                              COALESCE(c.can_gps,TRUE) AS can_gps,
                              COALESCE(c.can_devices,TRUE) AS can_devices,
                              COALESCE(c.can_activity,TRUE) AS can_activity,
                              COALESCE(c.must_change_password,FALSE) AS must_change_password,
                              c.disabled_until,
                              COALESCE(c.password_origin,'existing') AS password_origin
                       FROM users u LEFT JOIN user_access_controls c ON c.user_id = u.id
                       WHERE u.id=%s""",
                    (user["id"],),
                )
                user = cur.fetchone() or dict(user)

    clear_login_failures(ip)
    session.clear()
    session.permanent = False
    session["user_id"] = str(user["id"])
    session["auth_source"] = "database"
    session["auth_version"] = int(user.get("auth_version", 0))
    session["dashboard_entry"] = True
    session["audit_session_id"] = str(uuid.uuid4())
    session["login_at_ms"] = int(time.time() * 1000)
    public_user = _build_public_user(user)
    session["user_cache"] = public_user
    # Database authentication is already complete; audit persistence is best-effort.
    try:
        audit("LOGIN", "Successful login", user)
    except Exception as exc:
        print(f"DEFENX database login audit skipped: {type(exc).__name__}")
    response = jsonify({"ok": True, "user": public_user, "db_connected": True})
    response.set_cookie(
        "rover_auth", "1", max_age=60 * 60 * 12,
        secure=_config("COOKIE_SECURE", "1") != "0",
        httponly=True, samesite="Lax", path="/"
    )
    return response

@app.post("/api/logout")
@require_login
def logout():
    u = current_user()
    audit("LOGOUT", "User logged out", u)
    session.clear()
    response = jsonify({"ok": True})
    response.delete_cookie("rover_auth", path="/")
    return response

@app.post("/api/profile")
@app.post("/api/password/change")
@require_login
def profile():
    u = current_user()
    data = request.get_json(silent=True) or {}
    display_name = str(data.get("display_name", u.get("display_name") or u["username"])).strip()
    current_password = str(data.get("current_password", ""))
    new_password = str(data.get("new_password", ""))
    if not display_name:
        return jsonify({"ok": False, "error": "Display name is required"}), 400
    if len(new_password) > 0 and len(new_password) < 10:
        return jsonify({"ok": False, "error": "New password must be at least 10 characters"}), 400

    if not db_available():
        if new_password:
            return jsonify({"ok": False, "error": "Password changes require the account database. No password was changed; please retry when the database is available."}), 503
        u["display_name"] = display_name
        session["fallback_user"] = dict(u)
        session["user_cache"] = dict(u)
        audit("PROFILE_UPDATED", "Profile updated", u)
        return jsonify({"ok": True, "user": u, "db_connected": False,
                        "warning": "Profile display name is session-only until the account database is available."})

    updated_user_id = None
    updated_username = None
    new_auth_version = None
    with get_db() as conn:
        with conn.cursor(row_factory=_dict_row_factory()) as cur:
            if new_password:
                lookup_id = str(u["id"])
                cur.execute(
                    """SELECT u.id, u.username, u.password_hash, u.auth_version,
                              COALESCE(c.password_origin, 'environment') AS password_origin
                       FROM users u
                       LEFT JOIN user_access_controls c ON c.user_id = u.id
                       WHERE u.id::text=%s OR UPPER(u.username)=UPPER(%s)
                       ORDER BY CASE WHEN u.id::text=%s THEN 0 ELSE 1 END
                       LIMIT 1""",
                    (lookup_id, str(u["username"]), lookup_id),
                )
                row = cur.fetchone()
                if not row:
                    return jsonify({"ok": False, "error": "Account not found in PostgreSQL."}), 404
                if not current_password:
                    return jsonify({"ok": False, "error": "Current password is required to set a new password."}), 400
                pw_hash = str(row.get("password_hash") or "")
                pw_origin = str(row.get("password_origin") or "").strip().lower()
                if u.get("role") == "admin" and (pw_hash.startswith("disabled$") or pw_origin not in {"admin_reset", "user_changed"}):
                    cur_valid = bool(ADMIN_PASSWORD and _safe_equal(current_password, ADMIN_PASSWORD))
                    if not cur_valid and ADMIN_PASSWORD_HASH:
                        try:
                            cur_valid = safe_check_password_hash(ADMIN_PASSWORD_HASH, current_password)
                        except Exception:
                            cur_valid = False
                else:
                    cur_valid = safe_check_password_hash(pw_hash, current_password)
                if not cur_valid:
                    return jsonify({"ok": False, "error": "Current password is incorrect."}), 403
                if _safe_equal(current_password, new_password):
                    return jsonify({"ok": False, "error": "New password must differ from your current password."}), 400
                cur.execute(
                    "UPDATE users SET display_name=%s,password_hash=%s,auth_version=auth_version+1 WHERE id=%s",
                    (display_name, generate_password_hash(new_password), row["id"]),
                )
                _upsert_user_access_controls(
                    cur, row["id"], must_change_password=False, password_origin="user_changed"
                )
                updated_user_id = str(row["id"])
                updated_username = str(row["username"]).upper()
                new_auth_version = int(row.get("auth_version") or 0) + 1
            else:
                if u.get("role") == "admin":
                    cur.execute("UPDATE users SET display_name=%s WHERE UPPER(username)=UPPER(%s)", (display_name, u["username"]))
                else:
                    cur.execute("UPDATE users SET display_name=%s WHERE id=%s", (display_name, u["id"]))

    public = dict(u)
    public["display_name"] = display_name
    if new_password and updated_user_id:
        revoke_ms = int(time.time() * 1000)
        _realtime_call("revoke_user", updated_user_id, updated_username, revoke_ms)
        public["id"] = updated_user_id
        public["must_change_password"] = False
        public["password_origin"] = "user_changed"
        session["user_id"] = updated_user_id
        session["auth_source"] = "database"
        session["auth_version"] = new_auth_version
        session["login_at_ms"] = revoke_ms + 1
        session.pop("fallback_user", None)
    session["user_cache"] = public
    if session.get("fallback_user"):
        session["fallback_user"] = dict(public)
    audit("PASSWORD_CHANGED" if new_password else "PROFILE_UPDATED",
          f"Changed password ({u['username']})" if new_password else "Profile updated", public)
    return jsonify({"ok": True, "user": public, "db_connected": True})

@app.get("/api/users")
@require_admin
def users():
    ensure_db()
    if not db_available():
        rows = []
        for username, user in runtime_users.items():
            rows.append(_build_public_user(user, include_admin_meta=True))
        known_names = {str(row.get("username", "")).upper() for row in rows}
        for username in KNOWN_FRIEND_USERNAMES:
            if username not in known_names:
                rows.append({
                    "id": "pending-db-" + username.lower(),
                    "username": username, "display_name": username, "role": "user",
                    "enabled": True, "disabled_until": None, "temporarily_disabled": False,
                    "can_control": True, "can_camera": True, "can_gps": True,
                    "can_devices": True, "can_activity": True, "can_manage_users": False,
                    "must_change_password": False, "password_configured": False,
                    "created_at": None, "last_login_at": None, "database_pending": True,
                })
        if ADMIN_USERNAME:
            rows.insert(0, {
                "id": "env-admin", "username": ADMIN_USERNAME, "display_name": ADMIN_DISPLAY_NAME,
                "role": "admin", "enabled": True, "disabled_until": None, "temporarily_disabled": False,
                "can_control": True, "can_camera": True, "can_gps": True,
                "can_devices": True, "can_activity": True, "can_manage_users": True,
                "must_change_password": False, "password_configured": True,
                "created_at": None, "last_login_at": None,
            })
        return jsonify({"ok": True, "users": rows, "db_connected": False,
                        "db_diagnostics": database_diagnostics(),
                        "warning": "PostgreSQL is unavailable. Approved account IDs are shown as placeholders; password resets and changes are disabled until the database reconnects."})

    with get_db() as conn:
        with conn.cursor(row_factory=_dict_row_factory()) as cur:
            cur.execute("SELECT UPPER(username) AS username FROM users")
            present = {str(row["username"]).upper() for row in cur.fetchall()}
            for username in KNOWN_FRIEND_USERNAMES:
                if username not in present:
                    uid = str(uuid.uuid4())
                    cur.execute(
                        """INSERT INTO users
                           (id,username,display_name,password_hash,role,enabled,can_control,can_manage_users)
                           VALUES (%s,%s,%s,%s,'user',TRUE,TRUE,FALSE)
                           ON CONFLICT (username) DO NOTHING""",
                        (uid, username, username, "disabled$" + uuid.uuid4().hex),
                    )
                    cur.execute(
                        """INSERT INTO user_access_controls (user_id, password_origin)
                           SELECT id, 'unconfigured' FROM users WHERE UPPER(username)=UPPER(%s)
                           ON CONFLICT (user_id) DO NOTHING""",
                        (username,),
                    )
            cur.execute("DELETE FROM user_access_controls WHERE user_id IN (SELECT id FROM users WHERE UPPER(username)='ANIRUDH')")
            cur.execute("DELETE FROM users WHERE UPPER(username)='ANIRUDH'")
            cur.execute(
                """SELECT u.id,u.username,u.display_name,u.role,u.enabled,u.can_control,u.can_manage_users,
                          u.auth_version,u.created_at,u.last_login_at,u.password_hash,
                          COALESCE(c.can_camera,TRUE) AS can_camera,
                          COALESCE(c.can_gps,TRUE) AS can_gps,
                          COALESCE(c.can_devices,TRUE) AS can_devices,
                          COALESCE(c.can_activity,TRUE) AS can_activity,
                          COALESCE(c.must_change_password,FALSE) AS must_change_password,
                          c.disabled_until,
                          COALESCE(c.password_origin,'existing') AS password_origin
                   FROM users u LEFT JOIN user_access_controls c ON c.user_id = u.id
                   ORDER BY (u.role='admin') DESC, u.created_at ASC"""
            )
            rows = cur.fetchall()

    shared_logins, _ = read_shared_login_events(limit=250, since=None)
    latest_by_user = {}
    for ev in shared_logins:
        if str(ev.get("action") or "").upper() == "LOGIN":
            uname = str(ev.get("username") or "").upper()
            stamp = _parse_iso_datetime(ev.get("created_at"))
            if uname and stamp and (uname not in latest_by_user or stamp > latest_by_user[uname]):
                latest_by_user[uname] = stamp
    active_ws = _realtime_call("active_user_sessions") or {}
    active_counts = active_ws.get("counts", {}) if isinstance(active_ws, dict) else {}

    out = []
    for row in rows:
        item = _build_public_user(row, include_admin_meta=True)
        uname = item["username"].upper()
        do_stamp = latest_by_user.get(uname)
        db_stamp = _parse_iso_datetime(item.get("last_login_at"))
        if do_stamp and (db_stamp is None or do_stamp > db_stamp):
            item["last_login_at"] = do_stamp.isoformat()
        item["active_sessions"] = int(active_counts.get(uname, 0) or 0)
        out.append(item)
    return jsonify({"ok": True, "users": out, "db_connected": True})

@app.post("/api/users")
@require_admin
def create_user():
    ensure_db()
    if not db_available():
        return jsonify({"ok": False, "error": "Connect PostgreSQL (DATABASE_URL) to add operator accounts."}), 503
    actor = current_user()
    data = request.get_json(silent=True) or {}
    username = str(data.get("username", "")).strip().upper()
    display_name = str(data.get("display_name", "")).strip() or username
    password = str(data.get("password", ""))
    role = str(data.get("role", "user")).lower()
    if username == "ANIRUDH":
        return jsonify({"ok": False, "error": "This account identifier is blocked"}), 400
    if len(username) < 3 or len(password) < 10:
        return jsonify({"ok": False, "error": "Login ID needs 3+ characters and password needs 10+ characters"}), 400
    if role != "user":
        return jsonify({"ok": False, "error": "ADMIN is the sole administrator account; created accounts use the standard user role"}), 400
    can_control = bool(data.get("can_control", True))
    can_camera = bool(data.get("can_camera", True))
    can_gps = bool(data.get("can_gps", True))
    can_devices = bool(data.get("can_devices", True))
    can_activity = bool(data.get("can_activity", True))
    new_id = str(uuid.uuid4())
    try:
        with get_db() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """INSERT INTO users
                       (id,username,display_name,password_hash,role,enabled,can_control,can_manage_users)
                       VALUES (%s,%s,%s,%s,'user',TRUE,%s,FALSE)""",
                    (new_id, username, display_name, generate_password_hash(password), can_control),
                )
                _upsert_user_access_controls(
                    cur, new_id,
                    can_camera=can_camera, can_gps=can_gps,
                    can_devices=can_devices, can_activity=can_activity,
                    must_change_password=False,
                    password_origin="existing",
                )
        audit("USER_CREATED", f"Created user {username} ({display_name})", actor)
        return jsonify({"ok": True, "id": new_id})
    except Exception:
        return jsonify({"ok": False, "error": "Login ID already exists or could not be created"}), 400

@app.patch("/api/users/<user_id>")
@require_admin
def update_user(user_id):
    ensure_db()
    actor = current_user()
    if not db_available():
        return jsonify({"ok": False, "error": "PostgreSQL is unavailable. User changes were not saved."}), 503
    data = request.get_json(silent=True) or {}
    with get_db() as conn:
        with conn.cursor(row_factory=_dict_row_factory()) as cur:
            cur.execute(
                """SELECT u.*,
                          COALESCE(c.can_camera,TRUE) AS can_camera,
                          COALESCE(c.can_gps,TRUE) AS can_gps,
                          COALESCE(c.can_devices,TRUE) AS can_devices,
                          COALESCE(c.can_activity,TRUE) AS can_activity,
                          COALESCE(c.must_change_password,FALSE) AS must_change_password,
                          c.disabled_until,
                          COALESCE(c.password_origin,'existing') AS password_origin
                   FROM users u LEFT JOIN user_access_controls c ON c.user_id = u.id
                   WHERE u.id::text=%s OR UPPER(u.username)=UPPER(%s)
                   ORDER BY CASE WHEN u.id::text=%s THEN 0 ELSE 1 END LIMIT 1""",
                (str(user_id), str(user_id), str(user_id)),
            )
            target = cur.fetchone()
            if not target:
                return jsonify({"ok": False, "error": "User not found"}), 404
            role = str(target["role"]).lower()
            if "role" in data and str(data.get("role")).lower() != role:
                return jsonify({"ok": False, "error": "ADMIN is the sole administrator role and cannot be changed or duplicated"}), 400
            display_name = str(data.get("display_name", target["display_name"])).strip() or target["display_name"]
            enabled = True if role == "admin" else bool(data.get("enabled", target["enabled"]))
            if role == "admin" and "enabled" in data and not bool(data["enabled"]):
                return jsonify({"ok": False, "error": "You cannot disable the ADMIN account"}), 400
            can_control = True if role == "admin" else bool(data.get("can_control", target.get("can_control", True)))
            can_camera = True if role == "admin" else bool(data.get("can_camera", target.get("can_camera", True)))
            can_gps = True if role == "admin" else bool(data.get("can_gps", target.get("can_gps", True)))
            can_devices = True if role == "admin" else bool(data.get("can_devices", target.get("can_devices", True)))
            can_activity = True if role == "admin" else bool(data.get("can_activity", target.get("can_activity", True)))
            deactivating = not enabled
            cur.execute(
                """UPDATE users SET display_name=%s,enabled=%s,can_control=%s,can_manage_users=%s,
                          auth_version=auth_version + %s
                   WHERE id=%s""",
                (display_name, enabled, can_control, role == "admin", 1 if deactivating else 0, target["id"]),
            )
            _upsert_user_access_controls(
                cur, target["id"],
                can_camera=can_camera, can_gps=can_gps,
                can_devices=can_devices, can_activity=can_activity,
                disabled_until=None,
            )
            cur.execute(
                """SELECT u.*,
                          COALESCE(c.can_camera,TRUE) AS can_camera,
                          COALESCE(c.can_gps,TRUE) AS can_gps,
                          COALESCE(c.can_devices,TRUE) AS can_devices,
                          COALESCE(c.can_activity,TRUE) AS can_activity,
                          COALESCE(c.must_change_password,FALSE) AS must_change_password,
                          c.disabled_until,
                          COALESCE(c.password_origin,'existing') AS password_origin
                   FROM users u LEFT JOIN user_access_controls c ON c.user_id = u.id
                   WHERE u.id=%s""",
                (target["id"],),
            )
            updated_row = cur.fetchone()
    updated_user = _build_public_user(updated_row, include_admin_meta=True)
    if deactivating:
        _realtime_call("revoke_user", str(target["id"]), str(target["username"]).upper(), int(time.time() * 1000))
    else:
        _realtime_call("push_user_permissions", str(target["id"]), str(target["username"]).upper(), updated_user)
    summary = (
        f"Updated {target['username']} (enabled={enabled}, cam={can_camera}, gps={can_gps}, "
        f"ctrl={can_control}, dev={can_devices}, act={can_activity})"
    )
    audit("PERMISSION_UPDATED" if not deactivating else "USER_DISABLED", summary, actor)
    return jsonify({"ok": True, "user": updated_user})

@app.delete("/api/users/<user_id>")
@require_admin
def delete_user(user_id):
    ensure_db()
    actor = current_user()
    if not db_available():
        return jsonify({"ok": False, "error": "PostgreSQL is unavailable. User was not deleted."}), 503
    with get_db() as conn:
        with conn.cursor(row_factory=_dict_row_factory()) as cur:
            cur.execute(
                """SELECT id,username,role FROM users
                   WHERE id::text=%s OR UPPER(username)=UPPER(%s)
                   ORDER BY CASE WHEN id::text=%s THEN 0 ELSE 1 END LIMIT 1""",
                (str(user_id), str(user_id), str(user_id)),
            )
            target = cur.fetchone()
            if not target:
                return jsonify({"ok": False, "error": "User not found"}), 404
            if str(target["role"]).lower() == "admin" or str(target["id"]) == str(actor["id"]):
                return jsonify({"ok": False, "error": "The ADMIN account cannot be deleted"}), 400
            cur.execute("DELETE FROM user_access_controls WHERE user_id=%s", (target["id"],))
            cur.execute("DELETE FROM users WHERE id=%s", (target["id"],))
    _realtime_call("revoke_user", str(target["id"]), str(target["username"]).upper(), int(time.time() * 1000))
    audit("USER_DELETED", f"Deleted account {target['username']} (id {target['id']})", actor)
    return jsonify({"ok": True})

@app.post("/api/users/<user_id>/revoke-session")
@require_admin
def revoke_user_session(user_id):
    ensure_db()
    actor = current_user()
    if not db_available():
        return jsonify({"ok": False, "error": "PostgreSQL is unavailable."}), 503
    with get_db() as conn:
        with conn.cursor(row_factory=_dict_row_factory()) as cur:
            cur.execute(
                """SELECT id,username,role FROM users
                   WHERE id::text=%s OR UPPER(username)=UPPER(%s)
                   ORDER BY CASE WHEN id::text=%s THEN 0 ELSE 1 END LIMIT 1""",
                (str(user_id), str(user_id), str(user_id)),
            )
            target = cur.fetchone()
            if not target:
                return jsonify({"ok": False, "error": "User not found"}), 404
            if str(target["username"]).upper() == str(actor["username"]).upper():
                return jsonify({"ok": False, "error": "Use Sign Out to end your own active admin session"}), 400
            cur.execute("UPDATE users SET auth_version=auth_version+1 WHERE id=%s", (target["id"],))
    _realtime_call("revoke_user", str(target["id"]), str(target["username"]).upper(), int(time.time() * 1000))
    audit("SESSION_REVOKED", f"Revoked active sessions for {target['username']}", actor)
    return jsonify({"ok": True, "username": target["username"]})

@app.post("/api/users/<user_id>/reset-password")
@require_admin
def reset_password(user_id):
    data = request.get_json(silent=True) or {}
    password = str(data.get("password", ""))
    if len(password) < 10:
        return jsonify({"ok": False, "error": "Password must be at least 10 characters"}), 400
    actor = current_user()
    ensure_db()

    if not db_available():
        return jsonify({
            "ok": False,
            "db_connected": False,
            "error": "PostgreSQL is unavailable. Password was not changed; retry when the database connection is restored."
        }), 503

    try:
        password_hash = generate_password_hash(password)
    except Exception as exc:
        print(f"DEFENX password hash generation failed: {type(exc).__name__}")
        return jsonify({
            "ok": False,
            "db_connected": True,
            "error_class": type(exc).__name__,
            "stage": "hash_password",
            "error": "Password hashing failed on runtime. No password change was made.",
        }), 500

    stage = "connect"
    try:
        with get_db() as conn:
            conn.autocommit = False
            with conn.cursor(row_factory=_dict_row_factory()) as cur:
                stage = "lookup_user"
                lookup_key = ADMIN_USERNAME if str(user_id) == "env-admin" else str(user_id)
                cur.execute(
                    """SELECT id,username,role,auth_version FROM users
                       WHERE id::text=%s OR UPPER(username)=UPPER(%s)
                       ORDER BY CASE WHEN id::text=%s THEN 0 ELSE 1 END
                       LIMIT 1""",
                    (lookup_key, lookup_key, lookup_key),
                )
                target = cur.fetchone()
                if not target:
                    return jsonify({"ok": False, "error": "The selected account no longer exists in PostgreSQL. Refresh the user list and try again."}), 404

                stage = "update_password_hash"
                cur.execute(
                    "UPDATE users SET password_hash=%s,auth_version=auth_version+1 WHERE id=%s",
                    (password_hash, target["id"]),
                )
                stage = "update_access_controls"
                _upsert_user_access_controls(
                    cur, target["id"],
                    must_change_password=False,
                    password_origin="admin_reset",
                )
        revoke_ms = int(time.time() * 1000)
        is_self = str(target["username"]).upper() == str(actor.get("username") or "").upper()
        _realtime_call("revoke_user", str(target["id"]), str(target["username"]).upper(), revoke_ms)
        if is_self:
            new_auth_version = int(target.get("auth_version") or 0) + 1
            session["user_id"] = str(target["id"])
            session["auth_source"] = "database"
            session["auth_version"] = new_auth_version
            session["login_at_ms"] = revoke_ms + 1
            session.pop("fallback_user", None)
            cached = dict(session.get("user_cache")) if isinstance(session.get("user_cache"), dict) else dict(actor)
            cached["id"] = str(target["id"])
            cached["must_change_password"] = False
            cached["password_origin"] = "admin_reset"
            session["user_cache"] = cached
        audit(
            "PASSWORD_RESET",
            f"Reset password for {target['username']}",
            actor,
        )
        return jsonify({"ok": True, "db_connected": True, "must_change_password": False})
    except Exception as exc:
        mark_db_unavailable()
        err_code = _database_error_code(exc)
        print(f"DEFENX password reset persistence failed: class={type(exc).__name__}; stage={stage}; sqlstate={err_code or 'unavailable'}")
        return jsonify({
            "ok": False,
            "db_connected": False,
            "error_class": type(exc).__name__,
            "error_code": err_code,
            "stage": stage,
            "error": "PostgreSQL could not save the password. No password change was confirmed; retry after the database reconnects."
        }), 503

@app.get("/api/audit")
@require_admin
def audit_logs():
    try:
        limit = min(max(int(request.args.get("limit", "1000")), 1), 5000)
    except ValueError:
        limit = 1000
    rows = []
    warning = None
    if db_available():
        try:
            with get_db() as conn:
                with conn.cursor(row_factory=_dict_row_factory()) as cur:
                    cur.execute(
                        """SELECT id,username,display_name,role,action,details,ip_address,user_agent,session_id,created_at
                           FROM audit_log
                           WHERE (action IN ('LOGIN','LOGOUT') AND created_at >= NOW() - INTERVAL '7 days')
                              OR action NOT IN ('LOGIN','LOGOUT')
                           ORDER BY created_at DESC LIMIT %s""",
                        (limit,),
                    )
                    rows = [dict(x, id=int(x["id"])) for x in cur.fetchall()]
        except Exception:
            mark_db_unavailable()
            warning = "PostgreSQL is temporarily unavailable. Showing recent local events."
    if not db_available() and warning is None:
        warning = "Permanent audit history requires DATABASE_URL. Showing recent local events."

    # Cloudflare's Durable Object is also an authoritative login-event source.
    # Merge it even when PostgreSQL is healthy so Worker-managed sessions are not
    # omitted from the administrator's complete audit export.
    shared_rows, _ = read_shared_login_events(limit=limit, since=None)
    rows.extend(shared_rows)
    with lock:
        rows.extend(x for x in recent_actions[:limit] if _audit_event_is_recent(x))

    # PostgreSQL and Durable Object can contain the same login/logout event.
    # Deduplicate by session event identity, not database ID (DO events may have no ID).
    dedup = {}
    for item in rows:
        action = str(item.get("action") or "").upper()
        if action in AUDIT_RETENTION_ACTIONS:
            session_id = str(item.get("session_id") or "")
            key = (
                "session:" + session_id + "|" + action
                if session_id else "|".join((
                    str(item.get("username") or ""),
                    str(item.get("created_at") or ""),
                    action,
                ))
            )
        elif item.get("id") is not None:
            key = "id:" + str(item.get("id"))
        else:
            key = "|".join((
                str(item.get("username") or ""),
                str(item.get("created_at") or ""),
                action,
                str(item.get("details") or ""),
            ))
        existing = dedup.get(key)
        if existing is not None:
            # Preserve consented GPS data when merging DB, shared, and local copies.
            if item.get("location") and not existing.get("location"):
                existing["location"] = item["location"]
            dedup[key] = existing
        else:
            dedup[key] = item
    rows = list(dedup.values())
    rows.sort(key=lambda x: str(x.get("created_at", "")), reverse=True)
    result = {"ok": True, "logs": rows[:limit]}
    if warning:
        result["warning"] = warning
    return jsonify(result)


@app.get("/api/login-events")
@require_admin
def login_events():
    try:
        limit = min(max(int(request.args.get("limit", "100")), 1), 100)
    except ValueError:
        limit = 100
    since = request.args.get("since", "").strip()
    rows = []
    warning = None

    if db_available():
        try:
            with get_db() as conn:
                with conn.cursor(row_factory=_dict_row_factory()) as cur:
                    if since:
                        try:
                            since_dt = datetime.fromisoformat(since.replace("Z", "+00:00"))
                        except ValueError:
                            since_dt = None
                    else:
                        since_dt = None
                    if since_dt is not None:
                        cur.execute(
                            """SELECT id,username,display_name,role,action,details,ip_address,user_agent,session_id,created_at
                               FROM audit_log
                               WHERE action IN ('LOGIN','LOGOUT')
                                 AND created_at > %s
                                 AND created_at >= NOW() - INTERVAL '7 days'
                               ORDER BY created_at DESC LIMIT %s""",
                            (since_dt, limit),
                        )
                    else:
                        cur.execute(
                            """SELECT id,username,display_name,role,action,details,ip_address,user_agent,session_id,created_at
                               FROM audit_log
                               WHERE action IN ('LOGIN','LOGOUT')
                                 AND created_at >= NOW() - INTERVAL '7 days'
                               ORDER BY created_at DESC LIMIT %s""",
                            (limit,),
                        )
                    rows = [dict(x, id=int(x["id"])) for x in cur.fetchall()]
        except Exception:
            mark_db_unavailable()
            warning = "PostgreSQL is temporarily unavailable. Using shared login alerts."

    if not db_available() and warning is None:
        warning = "PostgreSQL is not connected. Using shared login alerts."

    # Shared Durable Object events include fast-path accounts that may not write
    # to PostgreSQL. Merge them even when the database is configured; dedup below
    # prevents double rows when an event exists in both stores.
    shared_rows, latest = read_shared_login_events(limit=limit, since=since or None)
    rows.extend(shared_rows)

    # Apply the same seven-day cutoff to this process-local fallback before
    # exposing it in the admin history.
    prune_local_login_events()
    with lock:
        rows.extend(
            x for x in recent_actions
            if x.get("action") in AUDIT_RETENTION_ACTIONS
        )

    dedup = {}
    for item in rows:
        session_id = str(item.get("session_id") or "")
        action = str(item.get("action") or "").upper()
        key = (
            "session:" + session_id + "|" + action
            if session_id else f'{item.get("username","")}|{item.get("created_at","")}|{action}'
        )
        existing = dedup.get(key)
        if existing is not None:
            # Preserve consented GPS data when merging DB, shared, and local copies.
            if item.get("location") and not existing.get("location"):
                existing["location"] = item["location"]
            dedup[key] = existing
        else:
            dedup[key] = item
    rows = list(dedup.values())
    rows.sort(key=lambda x: str(x.get("created_at", "")), reverse=True)
    result = {"ok": True, "logs": rows[:limit]}
    if latest:
        result["latest"] = latest
    if warning:
        result["warning"] = warning
    return jsonify(result)

@app.get("/api/devices")
@require_devices
def devices():
    if not db_available():
        return jsonify({"ok": True, "devices": [
            {"id":"fallback-rover-01","device_code":"ROVER-01","name":"ROVER-01","type":"ROVER","enabled":True,
             "notes":"Default demonstration rover","created_at":None}
        ], "db_connected": False})
    with get_db() as conn:
        with conn.cursor(row_factory=_dict_row_factory()) as cur:
            cur.execute("SELECT id,device_code,name,type,enabled,notes,created_at FROM devices ORDER BY created_at ASC")
            rows=cur.fetchall()
    return jsonify({"ok":True,"devices":[dict(x,id=str(x["id"])) for x in rows],"db_connected":True})

@app.post("/api/devices")
@require_admin
def create_device():
    actor=current_user()
    data=request.get_json(silent=True) or {}
    code=str(data.get("device_code","")).strip().upper()
    name=str(data.get("name","")).strip() or code
    dtype=str(data.get("type","ROVER")).strip().upper() or "ROVER"
    notes=str(data.get("notes","")).strip()
    if len(code)<3 or len(name)<2:
        return jsonify({"ok":False,"error":"Device ID needs 3+ characters and a device name is required"}),400
    if not db_available():
        return jsonify({"ok":False,"error":"Device registration becomes permanent after PostgreSQL (DATABASE_URL) is connected."}),503
    try:
        with get_db() as conn:
            with conn.cursor() as cur:
                cur.execute("""INSERT INTO devices (id,device_code,name,type,enabled,notes)
                               VALUES (%s,%s,%s,%s,TRUE,%s)""",
                            (str(uuid.uuid4()),code,name,dtype,notes))
        audit("DEVICE_CREATED",f"Added {code}",actor)
        return jsonify({"ok":True})
    except Exception:
        return jsonify({"ok":False,"error":"Device ID already exists or could not be added"}),400

@app.post("/api/activity")
@require_login
def activity():
    u = current_user()
    data = request.get_json(silent=True) or {}
    action = str(data.get("action", "")).strip().upper().replace(" ", "_")
    details = str(data.get("details", "")).strip()
    allowed = {
        "MAP_LAYER", "MAP_SATELLITE", "MAP_CENTER", "MAP_FIT", "THEME_CHANGED",
        "PROFILE_OPENED", "ALERTS_OPENED", "DEVICES_OPENED",
        "BROWSER_ALERTS_ENABLED", "LOGIN_ALERTS_CLEARED",
        "CAMERA_RECORD", "NIGHT_MODE",
    }
    if action not in allowed:
        return jsonify({"ok": False, "error": "Invalid activity"}), 400
    audit(action, details[:500], u)
    return jsonify({"ok": True})

_USER_VISIBLE_ACTIVITY_ACTIONS = (
    "LOGIN", "LOGOUT", "PASSWORD_CHANGED", "PROFILE_UPDATED",
    "COMMAND", "MODE_CHANGE", "MAP_LAYER", "MAP_SATELLITE",
    "MAP_CENTER", "MAP_FIT", "CAMERA_RECORD", "NIGHT_MODE",
    "PERSON_DETECTED", "PERSON_CLEARED", "DETECTION_ALERT",
    "FLEET_COMMAND", "FLEET_COMMAND_REFUSED",
)

@app.get("/api/activity/recent")
@require_activity
def recent_user_activity():
    u = current_user()
    try:
        limit = min(max(int(request.args.get("limit", "40")), 1), 200)
    except ValueError:
        limit = 40
    is_admin = u.get("role") == "admin"
    rows = []
    warning = None
    if db_available():
        try:
            with get_db() as conn:
                with conn.cursor(row_factory=_dict_row_factory()) as cur:
                    if is_admin:
                        cur.execute(
                            """SELECT id,username,display_name,role,action,details,created_at
                               FROM audit_log
                               ORDER BY created_at DESC LIMIT %s""",
                            (limit,),
                        )
                    else:
                        cur.execute(
                            """SELECT id,username,display_name,role,action,details,created_at
                               FROM audit_log
                               WHERE UPPER(username)=UPPER(%s)
                                 AND action = ANY(%s)
                               ORDER BY created_at DESC LIMIT %s""",
                            (u["username"], list(_USER_VISIBLE_ACTIVITY_ACTIONS), limit),
                        )
                    rows = [dict(x, id=int(x["id"])) for x in cur.fetchall()]
        except Exception:
            mark_db_unavailable()
            warning = "Database temporarily unavailable."
    with lock:
        local_items = list(recent_actions[:limit * 2])
    shared_rows, _ = read_shared_login_events(limit=limit, since=None)
    uname_upper = str(u.get("username") or "").upper()
    seen = {
        f'{x.get("action")}|{x.get("created_at")}|{x.get("details")}'
        for x in rows
    }
    for src in (local_items + shared_rows):
        src_uname = str(src.get("username") or "").upper()
        src_action = str(src.get("action") or "").upper()
        if not is_admin:
            if src_uname != uname_upper or src_action not in _USER_VISIBLE_ACTIVITY_ACTIONS:
                continue
        key = f'{src_action}|{src.get("created_at")}|{src.get("details")}'
        if key in seen:
            continue
        seen.add(key)
        rows.append({
            "id": src.get("id"),
            "username": src.get("username"),
            "display_name": src.get("display_name"),
            "role": src.get("role"),
            "action": src_action,
            "details": src.get("details"),
            "created_at": _iso_or_none(src.get("created_at")),
        })
    for row in rows:
        row["created_at"] = _iso_or_none(row.get("created_at"))
        row.pop("ip_address", None)
        row.pop("user_agent", None)
    rows.sort(key=lambda x: str(x.get("created_at", "")), reverse=True)
    res = {"ok": True, "logs": rows[:limit]}
    if warning:
        res["warning"] = warning
    return jsonify(res)

@app.post("/api/detection-events")
@require_camera
def detection_event():
    """Record a generic, operator-reviewable person-presence transition.
    No frame, face template, identity, location, or biometric data is accepted.
    """
    data = request.get_json(silent=True) or {}
    event_type = str(data.get("type", "")).strip().upper()
    if event_type not in {"PERSON_PRESENT", "PERSON_CLEARED"}:
        return jsonify({"ok": False, "error": "Invalid detection event"}), 400

    # Ignore rapid duplicate posts from a reconnecting browser tab.
    now = time.monotonic()
    previous = session.get("detection_event_last") or {}
    try:
        duplicate = previous.get("type") == event_type and now - float(previous.get("at", 0)) < 2.5
    except (TypeError, ValueError):
        duplicate = False
    if duplicate:
        return jsonify({"ok": True, "duplicate": True})

    actor = current_user()
    action = "PERSON_DETECTED" if event_type == "PERSON_PRESENT" else "PERSON_CLEARED"
    audit(action, "On-device AI person-presence transition; no image or identity data stored.", actor)
    session["detection_event_last"] = {"type": event_type, "at": now}
    return jsonify({"ok": True, "recorded": True})



# ---------------------------------------------------------------------------
# Registered-user face enrollment (administrator only) and live detection alerts
# ---------------------------------------------------------------------------
MAX_FACE_ENROLLMENTS = 50
MAX_FACE_PHOTO_B64 = 24 * 1024       # request bodies are capped at 32 KB app-wide
ALERT_CATEGORIES = {
    "unknown_person": "UNKNOWN PERSON",
    "unknown_no_mask": "UNKNOWN PERSON WITHOUT MASK",
    "vehicle_detected": "VEHICLE DETECTED",
    "object_detected": "OBJECT DETECTED",
    "spoof_suspected": "SPOOF SUSPECTED",
    "model_failure": "FACE AI UNAVAILABLE",
    "camera_failure": "CAMERA FAILURE",
}
# Person-related alerts may only be raised from a live, verified presence.
PERSON_ALERT_CATEGORIES = {"unknown_person", "unknown_no_mask"}
# A suspected presentation attack is by definition NOT a verified live presence.
NOT_LIVE_ALERT_CATEGORIES = {"spoof_suspected"}
ALERT_STATUSES = {
    "UNKNOWN PERSON", "FACE RECOGNIZED", "NO MASK", "MASK DETECTED",
    "LIVE VEHICLE", "REAL-WORLD OBJECT", "LIVE HUMAN",
    "SPOOF SUSPECTED", "AI UNAVAILABLE", "CAMERA ERROR",
    "REAL PERSON VERIFIED", "VERIFICATION REQUIRED",
}

def _biometric_json(payload, status=200):
    response = jsonify(payload)
    response.status_code = status
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    response.headers["Pragma"] = "no-cache"
    return response

def _face_data_key():
    return str(_config("FACE_DATA_KEY", "") or "").strip()


def _face_storage_unavailable(message=None):
    return _biometric_json({
        "ok": False, "storage": "unavailable",
        "error": message or "Encrypted Durable Object storage is unavailable. Face verification is disabled; no plaintext fallback is used.",
    }, 503)


def _face_aad(enrollment_id, field="record"):
    return "defenx-face-enrollment:" + str(enrollment_id) + ":" + field + ":v1"


LEGACY_FACE_MODEL = {"name": "face-api", "version": "legacy", "dim": 128}
ARCFACE_DIM = 512
SFACE_DIM = 128


def _valid_face_model(value):
    """Model tag stored with every enrollment. Missing tag = legacy face-api (128-d).

    Feature spaces are never mixed: the tag decides how many values a descriptor has
    and the browser refuses to compare descriptors from a different model version.
    """
    if value is None:
        return dict(LEGACY_FACE_MODEL)
    if not isinstance(value, dict):
        return None
    name = str(value.get("name") or "").strip().lower()
    version = " ".join(str(value.get("version") or "").split())[:64]
    if name == "face-api":
        return dict(LEGACY_FACE_MODEL) if value.get("dim", 128) == 128 else None
    if name == "arcface" and value.get("dim") == ARCFACE_DIM and version:
        return {"name": "arcface", "version": version, "dim": ARCFACE_DIM}
    if name == "sface" and value.get("dim") == SFACE_DIM and version:
        return {"name": "sface", "version": version, "dim": SFACE_DIM}
    return None


def _valid_descriptor(value, dim=128):
    if not isinstance(value, list) or len(value) != dim:
        return None
    out = []
    for item in value:
        if isinstance(item, bool) or not isinstance(item, (int, float)):
            return None
        number = float(item)
        if not math.isfinite(number) or abs(number) > 5:
            return None
        out.append(round(number, 6))
    return out


ARCFACE_QUANT = 127
ARCFACE_ENROLLMENT_VERSION = 2


def _valid_quantized_descriptor(value, dim=ARCFACE_DIM):
    """Quantized ArcFace/SFace embeddings are stored as signed bytes (value/127)."""
    if not isinstance(value, list) or len(value) != dim:
        return None
    for item in value:
        if isinstance(item, bool) or not isinstance(item, int) or abs(item) > ARCFACE_QUANT:
            return None
    return list(value)


def _read_arcface_block(payload):
    """Return a validated {'model','quant','descriptors'} block or None (never raises)."""
    block = payload.get("arcface") if isinstance(payload, dict) else None
    if not isinstance(block, dict):
        return None
    model = _valid_face_model(block.get("model"))
    if not model or model["name"] != "arcface" or block.get("quant") != ARCFACE_QUANT:
        return None
    raw = block.get("descriptors")
    if not isinstance(raw, list):
        return None
    descriptors = [_valid_quantized_descriptor(item) for item in raw]
    if not 1 <= len(descriptors) <= 12 or any(item is None for item in descriptors):
        return None
    created = block.get("createdAt")
    created = created if isinstance(created, str) and 0 < len(created) <= 40 else None
    return {"model": model, "quant": ARCFACE_QUANT, "descriptors": descriptors,
            "enrollmentVersion": ARCFACE_ENROLLMENT_VERSION, "createdAt": created}


def _read_sface_block(payload):
    """Validate the separately stored SFace template without changing historic ArcFace or legacy data."""
    block = payload.get("sface") if isinstance(payload, dict) else None
    if not isinstance(block, dict):
        return None
    model = _valid_face_model(block.get("model"))
    if not model or model["name"] != "sface" or block.get("quant") != ARCFACE_QUANT:
        return None
    raw = block.get("descriptors")
    if not isinstance(raw, list):
        return None
    descriptors = [_valid_quantized_descriptor(item, SFACE_DIM) for item in raw]
    if not 1 <= len(descriptors) <= 12 or any(item is None for item in descriptors):
        return None
    created = block.get("createdAt")
    created = created if isinstance(created, str) and 0 < len(created) <= 40 else None
    return {"model": model, "quant": ARCFACE_QUANT, "descriptors": descriptors,
            "enrollmentVersion": ARCFACE_ENROLLMENT_VERSION, "createdAt": created}


def _valid_jpeg_b64(value):
    if not isinstance(value, str):
        return None
    if value.startswith("data:image/jpeg;base64,"):
        value = value[len("data:image/jpeg;base64,"):]
    if not value or len(value) > MAX_FACE_PHOTO_B64:
        return None
    try:
        raw = base64.b64decode(value, validate=True)
    except Exception:
        return None
    if len(raw) < 100 or raw[:3] != b"\xff\xd8\xff":
        return None
    return value


_LOCAL_FACE_ENROLLMENTS = {}


def _face_store(operation):
    """Durable Object storage in Workers; in-memory adapter only for local tests.

    JavaScript Promise/RPC failures can cross the Pyodide boundary as
    BaseException subclasses rather than Exception. Normalize those failures
    here so Flask can return a safe retryable 503 instead of an opaque Worker
    1101/HTTP 500.
    """
    if CF_ENV is not None:
        try:
            stub = _realtime_stub()
            if stub is None or run_sync is None:
                raise RuntimeError("face_store_unavailable")
            result = run_sync(
                stub.face_enrollment_op(json.dumps(operation, separators=(",", ":")))
            )
            result = _to_native_python(result)
            if not isinstance(result, dict) or result.get("ok") is not True:
                code = result.get("error") if isinstance(result, dict) else "face_store_unavailable"
                raise RuntimeError(str(code or "face_store_unavailable"))
            return result
        except RuntimeError:
            raise
        except BaseException as exc:
            detail = " ".join(str(exc).split())[:240]
            print(
                "DEFENX face enrollment Durable Object RPC failed: "
                f"{type(exc).__name__}: {detail}"
            )
            raise RuntimeError("face_store_unavailable") from exc

    # Flask development and unit tests have no Cloudflare bindings. This
    # adapter is deliberately never used inside a deployed Worker.
    op = str(operation.get("op") or "")
    if op == "list":
        return {"ok": True, "enrollments": list(_LOCAL_FACE_ENROLLMENTS.values())}
    if op == "add":
        row = operation.get("enrollment") or {}
        ident = str(row.get("id") or "")
        if ident in _LOCAL_FACE_ENROLLMENTS:
            raise RuntimeError("duplicate")
        if len(_LOCAL_FACE_ENROLLMENTS) >= MAX_FACE_ENROLLMENTS:
            raise RuntimeError("enrollment_limit")
        _LOCAL_FACE_ENROLLMENTS[ident] = dict(row)
        return {"ok": True, "id": ident}
    if op == "replace":
        row = operation.get("enrollment") or {}
        ident = str(row.get("id") or "")
        if ident not in _LOCAL_FACE_ENROLLMENTS:
            raise RuntimeError("not_found")
        _LOCAL_FACE_ENROLLMENTS[ident] = dict(_LOCAL_FACE_ENROLLMENTS[ident], blob=row.get("blob"))
        return {"ok": True, "id": ident}
    if op == "get":
        row = _LOCAL_FACE_ENROLLMENTS.get(str(operation.get("id") or ""))
        if not row:
            raise RuntimeError("not_found")
        return {"ok": True, "enrollment": dict(row)}
    if op == "delete":
        ident = str(operation.get("id") or "")
        if ident not in _LOCAL_FACE_ENROLLMENTS:
            raise RuntimeError("not_found")
        del _LOCAL_FACE_ENROLLMENTS[ident]
        return {"ok": True, "id": ident}
    raise RuntimeError("bad_request")

_FACE_MIGRATION_DIAGNOSTIC = {"stage": "not_started", "reason": "none", "rows": 0}


def _migrate_legacy_face_enrollments(key):
    """Encrypt existing consented PostgreSQL enrollments before removing plaintext rows.

    Migration is retry-safe: source rows are retained unless every record has a
    valid encrypted Durable Object copy. It never deletes a partially migrated
    registry and never returns legacy plaintext to the browser.
    """
    global _FACE_MIGRATION_DIAGNOSTIC
    stage = "check_database"
    row_count = 0
    if not db_available():
        _FACE_MIGRATION_DIAGNOSTIC = {"stage": "database_unavailable", "reason": "skipped", "rows": 0}
        return True
    try:
        # Do not call ensure_db() here. It initializes unrelated application
        # tables and can fail on unrelated DDL permissions.
        stage = "connect_database"
        with get_db() as conn:
            stage = "check_legacy_table"
            with conn.cursor(row_factory=psycopg.rows.dict_row) as cur:
                cur.execute("SELECT to_regclass('public.face_enrollments') AS table_name")
                table_state = cur.fetchone()
                if not table_state or not table_state.get("table_name"):
                    _FACE_MIGRATION_DIAGNOSTIC = {"stage": "no_legacy_table", "reason": "none", "rows": 0}
                    return True
                stage = "read_legacy_rows"
                cur.execute(
                    "SELECT id,name,consent,descriptor,photo_b64,created_by,created_at "
                    "FROM face_enrollments ORDER BY created_at ASC"
                )
                rows = cur.fetchall()
                row_count = len(rows)

            if not rows:
                _FACE_MIGRATION_DIAGNOSTIC = {"stage": "no_legacy_rows", "reason": "none", "rows": 0}
                return True

            stage = "read_encrypted_registry"
            existing = {
                str(row.get("id")) for row in _face_store({"op": "list"})["enrollments"]
            }
            for row in rows:
                if row.get("consent") is not True:
                    continue
                stage = "validate_legacy_record"
                enrollment_id = str(uuid.UUID(str(row["id"])))
                name = " ".join(str(row.get("name") or "").split())[:80]
                descriptor_value = row.get("descriptor")
                if isinstance(descriptor_value, str):
                    descriptor_value = json.loads(descriptor_value)
                descriptor = _valid_descriptor(descriptor_value)
                photo = _valid_jpeg_b64(row.get("photo_b64"))
                if not name or descriptor is None or photo is None:
                    raise BiometricCryptoError("legacy_biometric_record_invalid")

                if enrollment_id in existing:
                    stage = "verify_existing_encrypted_record"
                    stored = _face_store({"op": "get", "id": enrollment_id})["enrollment"]
                    stored_payload = json.loads(decrypt_biometric_bytes(
                        key, stored.get("blob"), _face_aad(enrollment_id)
                    ).decode("utf-8"))
                    if (stored_payload.get("name") != name
                            or _valid_descriptor(stored_payload.get("descriptor")) != descriptor
                            or _valid_jpeg_b64(stored_payload.get("photo")) != photo):
                        raise BiometricCryptoError("legacy_biometric_record_conflict")
                    continue

                payload = json.dumps(
                    {
                        "name": name,
                        "descriptor": descriptor,
                        "descriptors": [descriptor],
                        "photo": photo,
                        "photos": [photo],
                        "model": dict(LEGACY_FACE_MODEL),
                    },
                    separators=(",", ":"),
                ).encode("utf-8")
                stage = "encrypt_legacy_record"
                blob = encrypt_biometric_bytes(key, payload, _face_aad(enrollment_id))
                created_at = row.get("created_at")
                if hasattr(created_at, "isoformat"):
                    created_at = created_at.isoformat()
                stage = "write_encrypted_record"
                result = _face_store({
                    "op": "add",
                    "enrollment": {
                        "id": enrollment_id,
                        "blob": blob,
                        "created_at": str(created_at or "")[:40],
                        "created_by": str(row.get("created_by") or "legacy")[:64],
                    },
                })
                if result.get("id") != enrollment_id:
                    raise RuntimeError("legacy_biometric_migration_failed")
                existing.add(enrollment_id)

            # Wipe the legacy table only after every consented record has a
            # verified encrypted Durable Object copy.
            stage = "remove_legacy_rows"
            with conn.cursor() as cur:
                cur.execute("DELETE FROM face_enrollments")
        _FACE_MIGRATION_DIAGNOSTIC = {"stage": "complete", "reason": "none", "rows": row_count}
        return True
    except Exception as exc:
        if isinstance(exc, (BiometricCryptoError, RuntimeError)):
            reason = " ".join(str(exc).split())[:96] or type(exc).__name__
        elif getattr(exc, "sqlstate", None):
            reason = "sqlstate_" + str(exc.sqlstate)
        else:
            reason = type(exc).__name__
        _FACE_MIGRATION_DIAGNOSTIC = {"stage": stage, "reason": reason, "rows": row_count}
        print(
            "DEFENX legacy face enrollment migration failed: "
            f"stage={stage} rows={row_count} reason={reason}"
        )
        return False

@app.get("/api/face-enrollments/crypto-check")
@require_admin
def face_enrollment_crypto_check():
    key = _face_data_key()
    if not biometric_key_is_valid(key):
        return _face_storage_unavailable()
    sample = b"DEFENX biometric AES-GCM self-test"
    aad = "defenx-face-crypto-self-test:v1"
    try:
        encrypted = encrypt_biometric_bytes(key, sample, aad)
        decrypted = decrypt_biometric_bytes(key, encrypted, aad)
        if decrypted != sample or not encrypted.startswith(BIOMETRIC_CIPHER_PREFIX):
            raise BiometricCryptoError("biometric_crypto_self_test_failed")
    except BiometricCryptoError:
        return _face_storage_unavailable("AES-256-GCM self-test failed; biometric storage remains disabled.")
    return _biometric_json({"ok": True, "algorithm": "AES-256-GCM", "storage": "server-encrypted"})


FACE_RETENTION_MAX_DAYS = 3650


def _retention_days():
    """FACE_RETENTION_DAYS (integer 1-3650) or None. Unset / invalid = no retention limit is enforced."""
    raw = str(_config("FACE_RETENTION_DAYS", "") or "").strip()
    try:
        days = int(raw)
    except ValueError:
        return None
    return days if 1 <= days <= FACE_RETENTION_MAX_DAYS else None


def _parse_stamp(value):
    try:
        stamp = datetime.fromisoformat(str(value or "").replace("Z", "+00:00"))
    except ValueError:
        return None
    return stamp if stamp.tzinfo else stamp.replace(tzinfo=timezone.utc)


def _enrollment_stamp(row, arcface, sface=None):
    """Newest of record, ArcFace or SFace enrollment time; None if no timestamp parses."""
    stamps = [_parse_stamp(row.get("created_at")), _parse_stamp((arcface or {}).get("createdAt")),
              _parse_stamp((sface or {}).get("createdAt"))]
    stamps = [item for item in stamps if item is not None]
    return max(stamps) if stamps else None


def _retention_expired(stamp, now=None):
    days = _retention_days()
    if days is None or stamp is None:  # unparsable timestamps are never treated as expired (never delete on a guess)
        return False
    return stamp < (now or datetime.now(timezone.utc)) - timedelta(days=days)


@app.get("/api/face-enrollments")
@require_admin
def face_enrollments_list():
    key = _face_data_key()
    if not biometric_key_is_valid(key):
        return _face_storage_unavailable()
    if not _migrate_legacy_face_enrollments(key):
        diagnostic = _FACE_MIGRATION_DIAGNOSTIC
        return _face_storage_unavailable(
            "Legacy biometric records could not all be encrypted "
            f"({diagnostic.get('stage', 'unknown')}: {diagnostic.get('reason', 'unknown')}; "
            f"rows={diagnostic.get('rows', 0)}). Existing records were preserved; no plaintext data was returned."
        )
    try:
        rows = _face_store({"op": "list"})["enrollments"]
        items = []
        for row in rows:
            enrollment_id = str(row.get("id") or "")
            payload_raw = decrypt_biometric_bytes(key, row.get("blob"), _face_aad(enrollment_id))
            payload = json.loads(payload_raw.decode("utf-8"))
            raw_descriptors = payload.get("descriptors")
            if not isinstance(raw_descriptors, list):
                raw_descriptors = [payload.get("descriptor")]
            model = _valid_face_model(payload.get("model"))
            if model is None:
                raise BiometricCryptoError("biometric_record_invalid")
            arcface = _read_arcface_block(payload)
            sface = _read_sface_block(payload)
            # Legacy face-api data may have been removed on purpose (after a verified ArcFace upgrade); that is the ONLY
            # way a record may have zero legacy descriptors.
            legacy_removed = (isinstance(payload.get("legacy_removed_at"), str) and (arcface is not None or sface is not None)
                              and payload.get("descriptors") == [])
            descriptors = [] if legacy_removed else [_valid_descriptor(item, model["dim"]) for item in raw_descriptors]
            raw_photos = payload.get("photos")
            if not isinstance(raw_photos, list):
                raw_photos = [payload.get("photo")]
            photos = [_valid_jpeg_b64(item) for item in raw_photos]
            name = " ".join(str(payload.get("name") or "").split())[:80]
            if legacy_removed:
                bad = not name or not 1 <= len(photos) <= 3 or any(item is None for item in photos)
            else:
                bad = (not name or not 1 <= len(descriptors) <= 3 or len(descriptors) != len(photos)
                       or any(item is None for item in descriptors + photos))
            if bad:
                raise BiometricCryptoError("biometric_record_invalid")
            stamp = _enrollment_stamp(row, arcface, sface)
            items.append({
                "id": enrollment_id, "name": name, "descriptor": descriptors[0] if descriptors else None,
                "descriptors": descriptors, "photo_count": len(photos), "model": model,
                "arcface": arcface, "sface": sface, "legacy_removed": legacy_removed,
                "created_at": row.get("created_at"),
                "retention_expired": _retention_expired(stamp),
            })
        return _biometric_json({"ok": True, "storage": "durable-object-encrypted", "enrollments": items,
                                "retention_days": _retention_days()})
    except BiometricCryptoError:
        return _face_storage_unavailable("A biometric record failed AES-GCM authentication. No record was returned.")
    except Exception as exc:
        print(f"DEFENX face enrollment list failed: {type(exc).__name__}: {exc}")
        return _face_storage_unavailable("Encrypted Durable Object storage is unavailable.")
    except BaseException as exc:
        # Pyodide may surface a rejected JavaScript Promise outside Exception.
        detail = " ".join(str(exc).split())[:240]
        print(f"DEFENX face enrollment list recovered from {type(exc).__name__}: {detail}")
        return _face_storage_unavailable("Encrypted Durable Object storage is temporarily unavailable.")


@app.post("/api/face-enrollments")
@require_admin
def face_enrollments_create():
    key = _face_data_key()
    if not biometric_key_is_valid(key):
        return _face_storage_unavailable()
    data = request.get_json(silent=True) or {}
    name = " ".join(str(data.get("name", "")).split())[:80]
    if not name:
        return _biometric_json({"ok": False, "error": "A name is required"}, 400)
    if data.get("consent") is not True:
        return _biometric_json({"ok": False, "error": "Documented consent from the person is required"}, 400)
    raw_descriptors = data.get("descriptors")
    if not isinstance(raw_descriptors, list):
        raw_descriptors = [data.get("descriptor")]
    raw_photos = data.get("photos")
    if not isinstance(raw_photos, list):
        raw_photos = [data.get("photo")]
    photos = [_valid_jpeg_b64(item) for item in raw_photos]
    sface_block = _read_sface_block({"sface": data.get("sface")}) if data.get("sface") is not None else None
    if data.get("sface") is not None:
        if sface_block is None or len(sface_block["descriptors"]) != len(photos) or not 1 <= len(photos) <= 3 or any(item is None for item in photos):
            return _biometric_json({"ok": False, "error": "Provide 1-3 valid SFace templates and matching JPEG reference photographs"}, 400)
        descriptors, model = [], dict(LEGACY_FACE_MODEL)
        sface_block["createdAt"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    else:
        model = _valid_face_model(data.get("model"))
        if model is None:
            return _biometric_json({"ok": False, "error": "Unsupported face model tag"}, 400)
        descriptors = [_valid_descriptor(item, model["dim"]) for item in raw_descriptors]
    if (not 1 <= len(descriptors) <= 3 or len(descriptors) != len(photos)
            or any(item is None for item in descriptors + photos)) and sface_block is None:
        return _biometric_json({"ok": False, "error": "Provide matching sets of 1-3 valid face descriptors and JPEG reference photographs"}, 400)
    descriptor, photo = (descriptors[0] if descriptors else None), photos[0]
    enrollment_id = str(uuid.uuid4())
    actor = current_user()
    try:
        payload = json.dumps(
            {"name": name, "descriptor": descriptor, "photo": photo,
             "descriptors": descriptors, "photos": photos, "model": model,
             **({"sface": sface_block, "legacy_removed_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")} if sface_block else {})},
            separators=(",", ":"),
        ).encode("utf-8")
        blob = encrypt_biometric_bytes(key, payload, _face_aad(enrollment_id))
        _face_store({
            "op": "add",
            "enrollment": {
                "id": enrollment_id, "blob": blob,
                "created_at": datetime.now(timezone.utc).isoformat(),
                "created_by": actor["username"],
            },
        })
    except BiometricCryptoError:
        return _face_storage_unavailable("AES-256-GCM encryption failed; no biometric record was saved.")
    except RuntimeError as exc:
        if str(exc) == "enrollment_limit":
            return _biometric_json({"ok": False, "error": f"Enrollment limit of {MAX_FACE_ENROLLMENTS} reached"}, 400)
        return _face_storage_unavailable("Encrypted Durable Object storage is unavailable.")
    except Exception:
        return _face_storage_unavailable("Encrypted Durable Object storage is unavailable.")
    audit("FACE_ENROLLED", f"Enrolled registered user '{name}' (id {enrollment_id}) with documented consent", actor)
    if sface_block:
        audit("FACE_SFACE_ENROLLED", f"Added SFace ({sface_block['model']['version']}) data to '{name}' (id {enrollment_id})", actor)
    return _biometric_json({"ok": True, "id": enrollment_id, "name": name, "storage": "durable-object-encrypted"})


@app.get("/api/face-enrollments/<enrollment_id>/photo")
@app.get("/api/face-enrollments/<enrollment_id>/photo/<int:photo_index>")
@require_admin
def face_enrollment_photo(enrollment_id, photo_index=0):
    try:
        uuid.UUID(str(enrollment_id))
    except ValueError:
        return _biometric_json({"ok": False, "error": "Not found"}, 404)
    key = _face_data_key()
    if not biometric_key_is_valid(key):
        return _face_storage_unavailable()
    try:
        row = _face_store({"op": "get", "id": enrollment_id})["enrollment"]
        payload_raw = decrypt_biometric_bytes(key, row.get("blob"), _face_aad(enrollment_id))
        payload = json.loads(payload_raw.decode("utf-8"))
        photos = payload.get("photos")
        if not isinstance(photos, list):
            photos = [payload.get("photo")]
        if photo_index < 0 or photo_index >= len(photos):
            return _biometric_json({"ok": False, "error": "Not found"}, 404)
        photo = _valid_jpeg_b64(photos[photo_index])
        if photo is None:
            raise BiometricCryptoError("biometric_photo_invalid")
        photo_raw = base64.b64decode(photo, validate=True)
    except BiometricCryptoError:
        return _face_storage_unavailable("The biometric photograph failed AES-GCM authentication.")
    except RuntimeError as exc:
        if str(exc) == "not_found":
            return _biometric_json({"ok": False, "error": "Not found"}, 404)
        return _face_storage_unavailable("Encrypted Durable Object storage is unavailable.")
    except Exception:
        return _face_storage_unavailable("Encrypted Durable Object storage is unavailable.")
    response = Response(photo_raw, mimetype="image/jpeg")
    response.headers["Cache-Control"] = "private, no-store, max-age=0"
    response.headers["Content-Disposition"] = "inline; filename=enrolled-reference.jpg"
    response.headers["X-Content-Type-Options"] = "nosniff"
    return response


class _LegacyAlreadyRemoved(Exception):
    pass


class _NoVerifiedArcface(Exception):
    pass


def _arcface_rewrite(enrollment_id, mutate):
    """Decrypt one enrollment, apply mutate(payload), re-encrypt with the same AAD and replace it."""
    key = _face_data_key()
    row = _face_store({"op": "get", "id": enrollment_id})["enrollment"]
    payload = json.loads(decrypt_biometric_bytes(key, row.get("blob"), _face_aad(enrollment_id)).decode("utf-8"))
    mutate(payload)
    blob = encrypt_biometric_bytes(key, json.dumps(payload, separators=(",", ":")).encode("utf-8"), _face_aad(enrollment_id))
    _face_store({"op": "replace", "enrollment": {"id": enrollment_id, "blob": blob}})
    return " ".join(str(payload.get("name") or "").split())[:80]


@app.put("/api/face-enrollments/<enrollment_id>/arcface")
@require_admin
def face_enrollment_arcface_put(enrollment_id):
    """Add (or replace) the ArcFace embeddings of an existing profile. Legacy face-api data is kept."""
    try:
        uuid.UUID(str(enrollment_id))
    except ValueError:
        return _biometric_json({"ok": False, "error": "Not found"}, 404)
    if not biometric_key_is_valid(_face_data_key()):
        return _face_storage_unavailable()
    data = request.get_json(silent=True) or {}
    if data.get("consent") is not True:
        return _biometric_json({"ok": False, "error": "Documented consent from the person is required"}, 400)
    block = _read_arcface_block({"arcface": {"model": data.get("model"), "quant": ARCFACE_QUANT,
                                             "descriptors": data.get("descriptors")}})
    if block is None:
        return _biometric_json({"ok": False, "error": "Provide 1-3 valid ArcFace embeddings (512 int8 values) and a model tag"}, 400)
    block["createdAt"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    actor = current_user()
    try:
        name = _arcface_rewrite(enrollment_id, lambda payload: payload.__setitem__("arcface", block))
    except BiometricCryptoError:
        return _face_storage_unavailable("AES-256-GCM failed; no biometric record was changed.")
    except RuntimeError as exc:
        if str(exc) == "not_found":
            return _biometric_json({"ok": False, "error": "Not found"}, 404)
        return _face_storage_unavailable("Encrypted Durable Object storage is unavailable.")
    except Exception:
        return _face_storage_unavailable("Encrypted Durable Object storage is unavailable.")
    audit("FACE_ARCFACE_ENROLLED", f"Added ArcFace ({block['model']['version']}) data to '{name}' (id {enrollment_id})", actor)
    return _biometric_json({"ok": True, "id": enrollment_id, "model": block["model"]})


@app.put("/api/face-enrollments/<enrollment_id>/sface")
@require_admin
def face_enrollment_sface_put(enrollment_id):
    """Add/refresh SFace templates while preserving the stable person ID and every historic template/photo."""
    try:
        uuid.UUID(str(enrollment_id))
    except ValueError:
        return _biometric_json({"ok": False, "error": "Not found"}, 404)
    if not biometric_key_is_valid(_face_data_key()):
        return _face_storage_unavailable()
    data = request.get_json(silent=True) or {}
    if data.get("consent") is not True:
        return _biometric_json({"ok": False, "error": "Documented consent from the person is required"}, 400)
    block = _read_sface_block({"sface": {"model": data.get("model"), "quant": ARCFACE_QUANT,
                                         "descriptors": data.get("descriptors")}})
    if block is None:
        return _biometric_json({"ok": False, "error": "Provide 1-3 valid SFace embeddings (128 quantized values) and an SFace model tag"}, 400)
    block["createdAt"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    actor = current_user()
    try:
        def add_sface(payload):
            old = _read_sface_block(payload)
            if old and old["model"] != block["model"]:
                raise ValueError("sface_model_version_mismatch")
            if old:
                block["descriptors"] = old["descriptors"] + block["descriptors"]
                if len(block["descriptors"]) > 12:
                    raise ValueError("sface_template_capacity")
            payload["sface"] = block
            if not payload.get("descriptors"):
                payload["legacy_removed_at"] = payload.get("legacy_removed_at") or block["createdAt"]
        name = _arcface_rewrite(enrollment_id, add_sface)
    except BiometricCryptoError:
        return _face_storage_unavailable("AES-256-GCM failed; no biometric record was changed.")
    except RuntimeError as exc:
        if str(exc) == "not_found":
            return _biometric_json({"ok": False, "error": "Not found"}, 404)
        return _face_storage_unavailable("Encrypted Durable Object storage is unavailable.")
    except ValueError as exc:
        if str(exc) == "sface_model_version_mismatch":
            return _biometric_json({"ok": False, "error": "This ID already has SFace data from another model version; the old template was preserved."}, 409)
        if str(exc) == "sface_template_capacity":
            return _biometric_json({"ok": False, "error": "This ID already has 12 SFace templates; no existing template was replaced."}, 409)
        return _face_storage_unavailable("Encrypted Durable Object storage is unavailable.")
    except Exception:
        return _face_storage_unavailable("Encrypted Durable Object storage is unavailable.")
    audit("FACE_SFACE_ENROLLED", f"Added SFace ({block['model']['version']}) data to '{name}' (id {enrollment_id})", actor)
    return _biometric_json({"ok": True, "id": enrollment_id, "model": block["model"]})


@app.delete("/api/face-enrollments/<enrollment_id>/sface")
@require_admin
def face_enrollment_sface_delete(enrollment_id):
    """Rollback the active SFace template only; preserve ArcFace, legacy embeddings, photos and person ID."""
    try:
        uuid.UUID(str(enrollment_id))
    except ValueError:
        return _biometric_json({"ok": False, "error": "Not found"}, 404)
    if not biometric_key_is_valid(_face_data_key()):
        return _face_storage_unavailable()
    actor = current_user()
    try:
        name = _arcface_rewrite(enrollment_id, lambda payload: payload.pop("sface", None))
    except BiometricCryptoError:
        return _face_storage_unavailable("AES-256-GCM failed; no biometric record was changed.")
    except RuntimeError as exc:
        if str(exc) == "not_found":
            return _biometric_json({"ok": False, "error": "Not found"}, 404)
        return _face_storage_unavailable("Encrypted Durable Object storage is unavailable.")
    except Exception:
        return _face_storage_unavailable("Encrypted Durable Object storage is unavailable.")
    audit("FACE_SFACE_REMOVED", f"Removed only SFace data from '{name}' (id {enrollment_id})", actor)
    return _biometric_json({"ok": True, "id": enrollment_id})


@app.delete("/api/face-enrollments/<enrollment_id>/arcface")
@require_admin
def face_enrollment_arcface_delete(enrollment_id):
    """Rollback: drop only the ArcFace block; the legacy face-api profile keeps working."""
    try:
        uuid.UUID(str(enrollment_id))
    except ValueError:
        return _biometric_json({"ok": False, "error": "Not found"}, 404)
    if not biometric_key_is_valid(_face_data_key()):
        return _face_storage_unavailable()
    actor = current_user()

    def drop_arcface(payload):
        if payload.get("legacy_removed_at"):  # without legacy data the profile would be left with NO usable template
            raise _LegacyAlreadyRemoved()
        payload.pop("arcface", None)

    try:
        name = _arcface_rewrite(enrollment_id, drop_arcface)
    except _LegacyAlreadyRemoved:
        return _biometric_json({"ok": False, "error": "Legacy face-api data was already removed, so ArcFace data cannot be rolled back. Delete the profile and re-enrol instead."}, 409)
    except BiometricCryptoError:
        return _face_storage_unavailable("AES-256-GCM failed; no biometric record was changed.")
    except RuntimeError as exc:
        if str(exc) == "not_found":
            return _biometric_json({"ok": False, "error": "Not found"}, 404)
        return _face_storage_unavailable("Encrypted Durable Object storage is unavailable.")
    except Exception:
        return _face_storage_unavailable("Encrypted Durable Object storage is unavailable.")
    audit("FACE_ARCFACE_REMOVED", f"Removed ArcFace data from '{name}' (id {enrollment_id})", actor)
    return _biometric_json({"ok": True, "id": enrollment_id})


@app.delete("/api/face-enrollments/<enrollment_id>/legacy")
@require_admin
def face_enrollment_legacy_delete(enrollment_id):
    """Permanently remove the obsolete face-api descriptors of a profile that already has a valid ArcFace block.

    Irreversible: afterwards the ArcFace rollback is refused. Needs {"confirm": true}. Reference photographs are kept
    (delete the whole profile to remove them). Audited.
    """
    try:
        uuid.UUID(str(enrollment_id))
    except ValueError:
        return _biometric_json({"ok": False, "error": "Not found"}, 404)
    if not biometric_key_is_valid(_face_data_key()):
        return _face_storage_unavailable()
    data = request.get_json(silent=True) or {}
    if data.get("confirm") is not True:
        return _biometric_json({"ok": False, "error": "Send {\"confirm\": true}: removing legacy face-api data is permanent and disables ArcFace rollback"}, 400)
    removed_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    def purge(payload):
        if _read_arcface_block(payload) is None:
            raise _NoVerifiedArcface()
        payload["descriptors"] = []
        payload.pop("descriptor", None)
        payload["legacy_removed_at"] = removed_at

    actor = current_user()
    try:
        name = _arcface_rewrite(enrollment_id, purge)
    except _NoVerifiedArcface:
        return _biometric_json({"ok": False, "error": "This profile has no valid ArcFace data; legacy data is kept until it is re-enrolled"}, 409)
    except BiometricCryptoError:
        return _face_storage_unavailable("AES-256-GCM failed; no biometric record was changed.")
    except RuntimeError as exc:
        if str(exc) == "not_found":
            return _biometric_json({"ok": False, "error": "Not found"}, 404)
        return _face_storage_unavailable("Encrypted Durable Object storage is unavailable.")
    except Exception:
        return _face_storage_unavailable("Encrypted Durable Object storage is unavailable.")
    audit("FACE_LEGACY_DATA_REMOVED", f"Removed obsolete face-api descriptors from '{name}' (id {enrollment_id})", actor)
    return _biometric_json({"ok": True, "id": enrollment_id, "legacy_removed_at": removed_at})


@app.post("/api/face-enrollments/purge-expired")
@require_admin
def face_enrollments_purge_expired():
    """Retention limit: profiles whose newest enrolment is older than FACE_RETENTION_DAYS.

    Default is a DRY RUN that only lists them; {"confirm": true} deletes them (each deletion audited).
    Nothing is ever deleted automatically.
    """
    days = _retention_days()
    if days is None:
        return _biometric_json({"ok": False, "error": "FACE_RETENTION_DAYS is not configured (integer 1-3650)"}, 400)
    key = _face_data_key()
    if not biometric_key_is_valid(key):
        return _face_storage_unavailable()
    data = request.get_json(silent=True) or {}
    confirm = data.get("confirm") is True
    actor = current_user()
    try:
        rows = _face_store({"op": "list"})["enrollments"]
        expired = []
        for row in rows:
            enrollment_id = str(row.get("id") or "")
            payload = json.loads(decrypt_biometric_bytes(key, row.get("blob"), _face_aad(enrollment_id)).decode("utf-8"))
            if _retention_expired(_enrollment_stamp(row, _read_arcface_block(payload))):
                expired.append({"id": enrollment_id, "name": " ".join(str(payload.get("name") or "").split())[:80],
                                "created_at": row.get("created_at")})
        deleted = []
        if confirm:
            for item in expired:
                _face_store({"op": "delete", "id": item["id"]})
                deleted.append(item["id"])
                audit("FACE_ENROLLMENT_RETENTION_PURGED",
                      f"Deleted biometric record (id {item['id']}) older than the {days}-day retention limit", actor)
    except BiometricCryptoError:
        return _face_storage_unavailable("A biometric record failed AES-GCM authentication; nothing was deleted.")
    except Exception:
        return _face_storage_unavailable("Encrypted Durable Object storage is unavailable.")
    return _biometric_json({"ok": True, "retention_days": days, "dry_run": not confirm, "expired": expired, "deleted": deleted})


@app.delete("/api/face-enrollments/<enrollment_id>")
@require_admin
def face_enrollment_delete(enrollment_id):
    try:
        uuid.UUID(str(enrollment_id))
    except ValueError:
        return _biometric_json({"ok": False, "error": "Not found"}, 404)
    try:
        _face_store({"op": "delete", "id": enrollment_id})
    except RuntimeError as exc:
        if str(exc) == "not_found":
            return _biometric_json({"ok": False, "error": "Not found"}, 404)
        return _face_storage_unavailable("Encrypted Durable Object storage is unavailable.")
    except Exception:
        return _face_storage_unavailable("Encrypted Durable Object storage is unavailable.")
    actor = current_user()
    audit("FACE_ENROLLMENT_DELETED", f"Deleted registered user biometric record (id {enrollment_id})", actor)
    return _biometric_json({"ok": True})


def _clean_alert_text(value, limit=80):
    return " ".join(str(value or "").split())[:limit]

@app.post("/api/detection-alerts")
@require_camera
def detection_alert_create():
    """Record an alert produced by a live camera detection.

    Only classified live detections are accepted. Person alerts additionally
    require the browser to assert verified live presence; reference-photo
    uploads use a separate endpoint and can never reach this one.
    """
    data = request.get_json(silent=True) or {}
    category = str(data.get("category", "")).strip().lower()
    if category not in ALERT_CATEGORIES:
        return _biometric_json({"ok": False, "error": "Invalid alert category"}, 400)
    status = _clean_alert_text(data.get("status"), 40).upper()
    if status not in ALERT_STATUSES:
        return _biometric_json({"ok": False, "error": "Invalid detection status"}, 400)
    if data.get("source") != "live_camera":
        return _biometric_json({"ok": False, "error": "Alerts may only originate from the live camera"}, 400)
    if category in PERSON_ALERT_CATEGORIES and data.get("live_verified") is not True:
        return _biometric_json({"ok": False, "error": "Person alerts require verified live presence"}, 400)
    confidence = _finite_number(data.get("confidence"), None, 0, 1)
    if confidence is None:
        return _biometric_json({"ok": False, "error": "Confidence must be between 0 and 1"}, 400)
    camera = data.get("camera") if isinstance(data.get("camera"), dict) else {}
    gps_in = data.get("gps") if isinstance(data.get("gps"), dict) else None
    gps = None
    if gps_in:
        lat = _finite_number(gps_in.get("lat"), None, -90, 90)
        lon = _finite_number(gps_in.get("lon"), None, -180, 180)
        if lat is not None and lon is not None:
            accuracy = _finite_number(gps_in.get("accuracy"), None, 0, 100000)
            gps = {"lat": round(lat, 6), "lon": round(lon, 6),
                   "accuracy_m": None if accuracy is None else round(accuracy, 1)}
    subject = _clean_alert_text(data.get("subject"), 80) or None
    record = {
        "category": category, "label": ALERT_CATEGORIES[category], "status": status,
        "mask": _clean_alert_text(data.get("mask"), 40) or None,
        "confidence": round(confidence, 3), "subject": subject,
        "camera": {"label": _clean_alert_text(camera.get("label"), 60) or None,
                   "source": _clean_alert_text(camera.get("source"), 30) or None},
        "gps": gps, "live_verified": data.get("live_verified") is True,
    }
    # Drop rapid duplicates (reconnecting tab, double submit) for the same subject.
    now = time.monotonic()
    key = f"{category}|{subject}|{status}"
    previous = session.get("detection_alert_last") or {}
    try:
        if previous.get("key") == key and now - float(previous.get("at", 0)) < 3:
            return _biometric_json({"ok": True, "duplicate": True})
    except (TypeError, ValueError):
        pass
    session["detection_alert_last"] = {"key": key, "at": now}
    audit("DETECTION_ALERT", json.dumps(record, separators=(",", ":")), current_user())
    return _biometric_json({"ok": True, "recorded": True})

@app.get("/api/detection-alerts")
@require_admin
def detection_alert_list():
    try:
        limit = min(max(int(request.args.get("limit", "100")), 1), 5000)
    except ValueError:
        limit = 100
    rows = []
    persistent = False
    if db_available():
        try:
            ensure_db()
            with get_db() as conn:
                with conn.cursor(row_factory=_dict_row_factory()) as cur:
                    cur.execute("SELECT details,created_at FROM audit_log WHERE action='DETECTION_ALERT' ORDER BY created_at DESC LIMIT %s", (limit,))
                    rows = [{"details": x["details"], "created_at": x["created_at"].isoformat()} for x in cur.fetchall()]
            persistent = True
        except Exception:
            mark_db_unavailable()
    if not persistent:
        with lock:
            rows = [
                {
                    "details": x["details"],
                    "created_at": x["created_at"],
                    "username": x.get("username"),
                    "display_name": x.get("display_name"),
                    "role": x.get("role"),
                    "ip_address": x.get("ip_address"),
                    "user_agent": x.get("user_agent"),
                    "session_id": x.get("session_id"),
                }
                for x in recent_actions if x.get("action") == "DETECTION_ALERT"
            ][:limit]
    alerts = []
    for row in rows:
        try:
            item = json.loads(row["details"])
        except (TypeError, ValueError):
            continue
        item["at"] = row["created_at"]
        for meta_key in ("username", "display_name", "role", "ip_address", "user_agent", "session_id"):
            if not item.get(meta_key) and row.get(meta_key):
                item[meta_key] = row.get(meta_key)
        alerts.append(item)
    return _biometric_json({"ok": True, "persistent": persistent, "alerts": alerts})


# ---------------------------------------------------------------------------
# Hardened face-security configuration (ADMIN only to modify) & detection history
# with false-positive / false-negative review. No raw images or embeddings.
# ---------------------------------------------------------------------------
CANONICAL_DETECTION_LABELS = (
    "REAL PERSON VERIFIED",
    "UNKNOWN PERSON",
    "SPOOF SUSPECTED",
    "VERIFICATION REQUIRED",
)
VALID_REVIEW_STATUSES = ("pending", "confirmed_true", "false_positive", "false_negative")
VALID_LIVENESS_POLICIES = ("challenge", "strict")
DEFAULT_FACE_SECURITY_CONFIG = {
    "recognition_threshold": 0.40,
    "unknown_threshold": 0.25,
    "match_margin": 0.07,
    "liveness_sensitivity": 0.65,
    "antispoof_sensitivity": 0.65,
    "verification_timeout_ms": 20000,
    "liveness_policy": "challenge",
    "recognition_enabled": True,
    "liveness_enabled": True,
    "antispoof_enabled": True,
    "object_classification_enabled": True,
    "updated_at": None,
    "updated_by": None,
}
_LOCAL_FACE_SECURITY_CONFIG = dict(DEFAULT_FACE_SECURITY_CONFIG)
_LOCAL_DETECTION_HISTORY = []
_FORBIDDEN_HISTORY_KEYS = {"image", "photo", "frame", "embedding", "descriptor", "descriptors", "blob", "pixels", "data_url"}


def _face_security_store(operation):
    if CF_ENV is not None:
        try:
            stub = _realtime_stub()
            if stub is None or run_sync is None:
                raise RuntimeError("face_security_store_unavailable")
            result = _to_native_python(run_sync(stub.face_security_op(json.dumps(operation, separators=(",", ":")))))
            if not isinstance(result, dict) or result.get("ok") is not True:
                code = result.get("error") if isinstance(result, dict) else "face_security_store_unavailable"
                raise RuntimeError(str(code or "face_security_store_unavailable"))
            return result
        except RuntimeError:
            raise
        except BaseException as exc:
            raise RuntimeError("face_security_store_unavailable") from exc

    op = str(operation.get("op") or "")
    if op == "get_config":
        return {"ok": True, "config": dict(_LOCAL_FACE_SECURITY_CONFIG)}
    if op == "set_config":
        cfg = operation.get("config") or {}
        _LOCAL_FACE_SECURITY_CONFIG.clear()
        _LOCAL_FACE_SECURITY_CONFIG.update(cfg)
        return {"ok": True, "config": dict(_LOCAL_FACE_SECURITY_CONFIG)}
    if op == "append_history":
        item = dict(operation.get("item") or {})
        _LOCAL_DETECTION_HISTORY.insert(0, item)
        del _LOCAL_DETECTION_HISTORY[1000:]
        return {"ok": True, "id": item.get("id")}
    if op == "list_history":
        return {"ok": True, "items": [dict(x) for x in _LOCAL_DETECTION_HISTORY]}
    if op == "review_history":
        eid = str(operation.get("id") or "")
        review = dict(operation.get("review") or {})
        for row in _LOCAL_DETECTION_HISTORY:
            if str(row.get("id") or "") == eid:
                row["review"] = review
                return {"ok": True, "item": dict(row)}
        raise RuntimeError("not_found")
    raise RuntimeError("bad_request")


def _load_face_security_config():
    cfg = dict(DEFAULT_FACE_SECURITY_CONFIG)
    try:
        stored = _face_security_store({"op": "get_config"}).get("config")
        if isinstance(stored, dict):
            for key in DEFAULT_FACE_SECURITY_CONFIG:
                if key in stored:
                    cfg[key] = stored[key]
    except Exception:
        pass
    return cfg


def _validate_face_security_patch(data, current):
    if not isinstance(data, dict):
        return None, "Invalid JSON payload"
    updated = dict(current)

    def num_field(key, lo, hi, as_int=False):
        if key not in data:
            return None
        val = data[key]
        if isinstance(val, bool):
            return f"{key} must be a number"
        parsed = _finite_number(val, None, lo, hi)
        if parsed is None:
            return f"{key} must be between {lo} and {hi}"
        updated[key] = int(round(parsed)) if as_int else round(parsed, 3)
        return None

    for args in (
        ("recognition_threshold", 0.25, 0.85, False),
        ("unknown_threshold", 0.10, 0.65, False),
        ("match_margin", 0.02, 0.30, False),
        ("liveness_sensitivity", 0.20, 1.0, False),
        ("antispoof_sensitivity", 0.20, 1.0, False),
        ("verification_timeout_ms", 5000, 60000, True),
    ):
        err = num_field(*args)
        if err:
            return None, err

    if updated["unknown_threshold"] >= updated["recognition_threshold"] - 0.03:
        return None, "unknown_threshold must be at least 0.03 below recognition_threshold"

    if "liveness_policy" in data:
        policy = str(data.get("liveness_policy") or "").strip().lower()
        if policy not in VALID_LIVENESS_POLICIES:
            return None, "liveness_policy must be 'challenge' or 'strict'; bypassing liveness ('instant') is not permitted"
        updated["liveness_policy"] = policy

    for key in ("recognition_enabled", "liveness_enabled", "antispoof_enabled", "object_classification_enabled"):
        if key in data:
            if not isinstance(data[key], bool):
                return None, f"{key} must be a boolean"
            updated[key] = data[key]

    return updated, None


def _sanitize_signal_map(raw):
    if not isinstance(raw, dict):
        return {}
    allowed = ("challenge", "motion", "blink", "headPose", "depth", "texture", "reflection", "temporal", "antispoofCnn")
    out = {}
    for key in allowed:
        val = raw.get(key)
        if val is None or isinstance(val, bool):
            out[key] = val
    return out


@app.get("/api/face-security/config")
@require_login
def face_security_config_get():
    cfg = _load_face_security_config()
    user = current_user() or {}
    if user.get("role") != "admin":
        public_cfg = {k: v for k, v in cfg.items() if k not in {"updated_by"}}
        return _biometric_json({"ok": True, "config": public_cfg, "editable": False})
    return _biometric_json({"ok": True, "config": cfg, "editable": True})


@app.put("/api/face-security/config")
@require_admin
def face_security_config_update():
    data = request.get_json(silent=True)
    current = _load_face_security_config()
    updated, err = _validate_face_security_patch(data, current)
    if err:
        return _biometric_json({"ok": False, "error": err}, 400)
    actor = current_user()
    updated["updated_at"] = datetime.now(timezone.utc).isoformat()
    updated["updated_by"] = actor["username"]
    try:
        _face_security_store({"op": "set_config", "config": updated})
    except Exception:
        return _biometric_json({"ok": False, "error": "Security settings storage unavailable"}, 503)
    audit("FACE_SECURITY_CONFIG_UPDATED", json.dumps(updated, separators=(",", ":")), actor)
    return _biometric_json({"ok": True, "config": updated, "editable": True})


@app.post("/api/detection-history")
@require_camera
def detection_history_create():
    data = request.get_json(silent=True) or {}
    if not isinstance(data, dict):
        return _biometric_json({"ok": False, "error": "Invalid payload"}, 400)
    if any(k.lower() in _FORBIDDEN_HISTORY_KEYS for k in data.keys()):
        return _biometric_json({"ok": False, "error": "Raw images and biometric embeddings are not permitted in detection history"}, 400)
    if data.get("source") != "live_camera":
        return _biometric_json({"ok": False, "error": "Detection history only accepts live_camera events"}, 400)
    label = _clean_alert_text(data.get("label"), 40).upper()
    if label not in CANONICAL_DETECTION_LABELS:
        return _biometric_json({"ok": False, "error": "Invalid detection label"}, 400)
    confidence = _finite_number(data.get("confidence"), None, 0, 1)
    if confidence is None:
        return _biometric_json({"ok": False, "error": "Confidence must be between 0 and 1"}, 400)
    spoof_risk = _finite_number(data.get("spoof_risk"), 0.0, 0, 1)
    if spoof_risk is None:
        return _biometric_json({"ok": False, "error": "spoof_risk must be between 0 and 1"}, 400)
    # Never record an identity name unless the verdict is REAL PERSON VERIFIED with live presence.
    live_verified = data.get("live_verified") is True
    subject = _clean_alert_text(data.get("subject"), 80) or None if (label == "REAL PERSON VERIFIED" and live_verified) else None
    reasons_in = data.get("reasons") if isinstance(data.get("reasons"), list) else []
    reasons = [_clean_alert_text(r, 64) for r in reasons_in[:6] if _clean_alert_text(r, 64)]
    camera = data.get("camera") if isinstance(data.get("camera"), dict) else {}
    gps_in = data.get("gps") if isinstance(data.get("gps"), dict) else None
    gps = None
    if gps_in:
        lat = _finite_number(gps_in.get("lat"), None, -90, 90)
        lon = _finite_number(gps_in.get("lon"), None, -180, 180)
        if lat is not None and lon is not None:
            acc = _finite_number(gps_in.get("accuracy"), None, 0, 100000)
            gps = {"lat": round(lat, 6), "lon": round(lon, 6), "accuracy_m": None if acc is None else round(acc, 1)}

    now_mono = time.monotonic()
    dedupe_key = f"{label}|{subject}|{','.join(reasons[:2])}"
    prev = session.get("detection_history_last") or {}
    try:
        if prev.get("key") == dedupe_key and now_mono - float(prev.get("at", 0)) < 4:
            return _biometric_json({"ok": True, "duplicate": True})
    except (TypeError, ValueError):
        pass
    session["detection_history_last"] = {"key": dedupe_key, "at": now_mono}

    actor = current_user() or {}
    event_id = str(uuid.uuid4())
    entry = {
        "id": event_id,
        "at": datetime.now(timezone.utc).isoformat(),
        "epoch": int(time.time()),
        "label": label,
        "confidence": round(confidence, 3),
        "spoof_risk": round(spoof_risk, 3),
        "live_verified": live_verified,
        "subject": subject,
        "mask": _clean_alert_text(data.get("mask"), 32) or None,
        "signals": _sanitize_signal_map(data.get("signals")),
        "reasons": reasons,
        "camera": {"label": _clean_alert_text(camera.get("label"), 60) or None, "source": _clean_alert_text(camera.get("source"), 30) or None},
        "gps": gps,
        "recorded_by": actor.get("username"),
        "review": {"status": "pending", "notes": "", "reviewed_by": None, "reviewed_at": None},
    }
    try:
        _face_security_store({"op": "append_history", "item": entry})
    except Exception:
        return _biometric_json({"ok": False, "error": "Detection history storage unavailable"}, 503)
    return _biometric_json({"ok": True, "recorded": True, "id": event_id})


@app.get("/api/detection-history")
@require_admin
def detection_history_list():
    try:
        limit = min(max(int(request.args.get("limit", "100")), 1), 1000)
    except ValueError:
        limit = 100
    label_filter = _clean_alert_text(request.args.get("label"), 40).upper()
    review_filter = _clean_alert_text(request.args.get("review"), 24).lower()
    try:
        items = _face_security_store({"op": "list_history"}).get("items", [])
    except Exception:
        return _biometric_json({"ok": False, "error": "Detection history storage unavailable"}, 503)

    by_label = {lbl: 0 for lbl in CANONICAL_DETECTION_LABELS}
    review_counts = {st: 0 for st in VALID_REVIEW_STATUSES}
    for row in items:
        lbl = row.get("label")
        if lbl in by_label:
            by_label[lbl] += 1
        rst = (row.get("review") or {}).get("status", "pending")
        if rst in review_counts:
            review_counts[rst] += 1

    filtered = items
    if label_filter in CANONICAL_DETECTION_LABELS:
        filtered = [x for x in filtered if x.get("label") == label_filter]
    if review_filter in VALID_REVIEW_STATUSES:
        filtered = [x for x in filtered if (x.get("review") or {}).get("status", "pending") == review_filter]

    return _biometric_json({
        "ok": True,
        "items": filtered[:limit],
        "summary": {"total": len(items), "by_label": by_label, "reviews": review_counts},
    })


@app.patch("/api/detection-history/<event_id>/review")
@require_admin
def detection_history_review(event_id):
    try:
        uuid.UUID(str(event_id))
    except ValueError:
        return _biometric_json({"ok": False, "error": "Not found"}, 404)
    data = request.get_json(silent=True) or {}
    status = _clean_alert_text(data.get("status"), 24).lower()
    if status not in VALID_REVIEW_STATUSES:
        return _biometric_json({"ok": False, "error": "Invalid review status"}, 400)
    notes = _clean_alert_text(data.get("notes"), 300)
    actor = current_user()
    review = {
        "status": status,
        "notes": notes,
        "reviewed_by": actor["username"],
        "reviewed_at": datetime.now(timezone.utc).isoformat(),
    }
    try:
        res = _face_security_store({"op": "review_history", "id": str(event_id), "review": review})
    except RuntimeError as exc:
        if str(exc) == "not_found":
            return _biometric_json({"ok": False, "error": "Detection event not found"}, 404)
        return _biometric_json({"ok": False, "error": "Detection history storage unavailable"}, 503)
    except Exception:
        return _biometric_json({"ok": False, "error": "Detection history storage unavailable"}, 503)
    audit("DETECTION_HISTORY_REVIEWED", json.dumps({"id": str(event_id), "status": status}, separators=(",", ":")), actor)
    return _biometric_json({"ok": True, "item": res.get("item")})


@app.get("/api/live-sync")
def live_sync():
    expected = _config("LIVE_SYNC_SECRET")
    supplied = request.headers.get("X-Live-Sync", "")
    if not expected or supplied != expected:
        return jsonify({"ok": False, "error": "Unauthorized"}), 401
    snapshot = read_shared_live_state()
    if snapshot:
        apply_shared_live_state(snapshot)
    with lock:
        response_state = {**state, "track": track[-120:]}
    if snapshot:
        response_state["sync_version"] = snapshot.get("sync_version")
        response_state["sync_source"] = snapshot.get("sync_source")
        response_state["sync_at"] = snapshot.get("sync_at")
    return jsonify(response_state)

@app.get("/api/device-last-known")
@require_gps
def device_last_known():
    snapshot=read_shared_live_state(force=True)
    if snapshot: apply_shared_live_state(snapshot)
    with lock:
        device_code=str(state.get("device_id") or "ROVER-01")
        loss=state.get("last_known_loss")
        online=bool(state.get("device_online",True))
        last_seen_at=state.get("last_seen_at") or state.get("updated")
        signal_lost_at=state.get("signal_lost_at")
    if loss is None:
        loss=read_persistent_last_known_loss(device_code)
        if loss:
            with lock: state["last_known_loss"]=loss
    return jsonify({"ok":True,"device_id":device_code,"device_online":online,"last_seen_at":last_seen_at,
                    "signal_lost_at":signal_lost_at,"last_known_loss":loss})

@app.delete("/api/device-last-known")
@require_admin
def remove_device_last_known():
    data=request.get_json(silent=True) or {}
    device_code=str(data.get("device_id") or state.get("device_id") or "ROVER-01")
    clear_persistent_last_known_loss(device_code)
    with lock: state["last_known_loss"]=None
    write_shared_live_state("last-known-remove")
    return jsonify({"ok":True,"device_id":device_code})

@app.get("/api/telemetry")
@require_login
def telemetry():
    u = current_user()
    snapshot = read_shared_live_state()
    if snapshot:
        apply_shared_live_state(snapshot)
    with lock:
        response_state = {**state, "track": track[-120:]}
    if snapshot:
        response_state["sync_version"] = snapshot.get("sync_version")
        response_state["sync_source"] = snapshot.get("sync_source")
        response_state["sync_at"] = snapshot.get("sync_at")
    return jsonify(_redact_telemetry_for_user(response_state, u))

def valid_device_token():
    supplied = str(request.headers.get("X-Rover-Device-Token") or "").strip()
    if not supplied:
        auth = str(request.headers.get("Authorization") or "")
        if auth.lower().startswith("bearer "):
            supplied = auth[7:].strip()
    return bool(ROVER_DEVICE_TOKEN) and bool(supplied) and _safe_equal(supplied, ROVER_DEVICE_TOKEN)

def require_device_token(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        if not valid_device_token():
            return jsonify({"ok": False, "error": "Rover device authentication required"}), 401
        return fn(*args, **kwargs)
    return wrapper

def _finite_number(value, default=None, minimum=None, maximum=None):
    try:
        n = float(value)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(n):
        return default
    if minimum is not None and n < minimum:
        return default
    if maximum is not None and n > maximum:
        return default
    return n

@app.get("/api/rtc/ice-config")
@require_camera
def rtc_ice_config():
    # Local development fallback. Production Worker intercepts this route and
    # obtains short-lived TURN credentials from Cloudflare Realtime when enabled.
    return jsonify({
        "ok": True,
        "iceServers": [{"urls": ["stun:stun.cloudflare.com:3478"]}],
        "turnEnabled": False,
    })


@app.get("/api/camera-config")
@require_camera
def camera_config():
    return jsonify({
        "ok": True,
        "enabled": bool(ROVER_CAMERA_STREAM_URL),
        "url": ROVER_CAMERA_STREAM_URL if ROVER_CAMERA_STREAM_URL else None,
        "type": ROVER_CAMERA_STREAM_TYPE if ROVER_CAMERA_STREAM_URL else None,
        "source": "ROVER_CAMERA" if ROVER_CAMERA_STREAM_URL else "SIMULATION",
    })

def yolo_configured():
    """True when both hosted-YOLO server-side secrets exist. Never exposes values."""
    return bool(str(_config("YOLO_API_KEY", "") or "").strip()
                and str(_config("YOLO_API_URL", "") or "").strip())


@app.get("/api/yolo/status")
@require_camera
def yolo_status():
    return jsonify({
        "ok": True,
        "configured": yolo_configured(),
        "mode": "detection-only",
        "identification": False,
    })


@app.post("/api/yolo/detect")
@require_camera
def yolo_detect():
    """Local/dev implementation. The production Worker intercepts this route
    (src/worker.py) and performs the same steps with Cloudflare's fetch."""
    import urllib.request
    import urllib.error
    import yolo_proxy
    try:
        image = yolo_proxy.decode_image(request.get_data(cache=False), request.content_type)
        url, headers, body = yolo_proxy.build_upstream(
            str(_config("YOLO_API_URL", "") or ""), str(_config("YOLO_API_KEY", "") or ""), image)
        upstream = urllib.request.Request(url, data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(upstream, timeout=yolo_proxy.UPSTREAM_TIMEOUT_SECONDS) as resp:
                raw = resp.read(2_000_000)
        except urllib.error.HTTPError as exc:
            raise yolo_proxy.map_upstream_status(exc.code)
        except (urllib.error.URLError, TimeoutError, OSError):
            raise yolo_proxy.YoloError("Hosted YOLO could not be reached.", 502, "upstream_unreachable")
        try:
            payload = json.loads(raw.decode("utf-8"))
        except ValueError:
            raise yolo_proxy.YoloError("Hosted YOLO returned an unreadable response.", 502, "bad_upstream_response")
        result = yolo_proxy.normalize_response(payload)
        response = jsonify(result)
    except yolo_proxy.YoloError as err:
        response = jsonify({"ok": False, "error": err.message, "code": err.code})
        response.status_code = err.status
    response.headers["Cache-Control"] = "no-store"
    return response




@app.post("/api/device/telemetry")
@require_device_token
def device_telemetry():
    data = request.get_json(silent=True) or {}
    with lock:
        for key, minimum, maximum in (
            ("speed_kmh", 0, 500), ("heading", -720, 720), ("battery", 0, 100),
            ("signal", 0, 100), ("obstacle_cm", 0, 100000),
        ):
            if key in data:
                value = _finite_number(data.get(key), None, minimum, maximum)
                if value is not None:
                    state[key] = value

        lat = _finite_number(data.get("lat"), None, -90, 90)
        lon = _finite_number(data.get("lon"), None, -180, 180)
        accuracy = _finite_number(data.get("accuracy_m"), None, 0, 10000)
        if lat is not None and lon is not None:
            state["lat"] = lat
            state["lon"] = lon
            state["gps_fix"] = True
            if accuracy is not None:
                state["gps_accuracy_m"] = round(accuracy, 1)
            state["gps_source"] = "ROVER_DEVICE"
            state["gps_last_epoch"] = time.time()
            state["gps_source_id"] = str(data.get("source_id") or "ROVER-01")[:120]

        if isinstance(data.get("gps_sats"), (int, float)) and math.isfinite(float(data["gps_sats"])):
            state["gps_sats"] = max(0, int(data["gps_sats"]))
        if "mode" in data and str(data.get("mode")).upper() in {"MANUAL","ASSISTED","AUTO-DEMO"}:
            state["mode"] = str(data["mode"]).upper()
        if "network" in data:
            state["network"] = str(data.get("network") or "")[:80]
        if isinstance(data.get("ai"), dict):
            ai=data["ai"]
            state["ai"]={
                "person": max(0,int(ai.get("person", state["ai"].get("person",0)) or 0)),
                "vehicle": max(0,int(ai.get("vehicle", state["ai"].get("vehicle",0)) or 0)),
                "object": max(0,int(ai.get("object", state["ai"].get("object",0)) or 0)),
                "confidence": max(0.0,min(1.0,float(ai.get("confidence", state["ai"].get("confidence",0.0)) or 0.0))),
            }
        if isinstance(data.get("target"), dict):
            t=data["target"]
            detected=bool(t.get("detected"))
            state["target"]={
                "detected": detected,
                "type": str(t.get("type") or "Object")[:80],
                "range_m": max(0,float(t.get("range_m") or 0)),
                "speed_kmh": max(0,float(t.get("speed_kmh") or 0)),
                "heading": float(t.get("heading") or 0)%360,
                "direction": str(t.get("direction") or "N")[:12],
                "size_m": max(0,float(t.get("size_m") or 0)),
                "confidence": max(0.0,min(1.0,float(t.get("confidence") or 0))),
                "lat": lat if lat is not None else state["lat"],
                "lon": lon if lon is not None else state["lon"],
            }
            state["target_source"]="ROVER_DEVICE"
            state["alert"]="TARGET_DETECTED" if detected else None
        if isinstance(data.get("camera"), bool):
            state["camera"] = data["camera"]
            state["camera_source"] = "ROVER_DEVICE"
        state["updated"] = datetime.now(timezone.utc).isoformat()
        state["last_seen_at"] = state["updated"]
        state["device_online"] = True
        state["signal_lost_at"] = None
    add_track()
    snapshot = write_shared_live_state("rover-device")
    return jsonify({"ok": True, "telemetry": snapshot or None})

@app.post("/api/telemetry")
@require_admin
def ingest():
    data = request.get_json(silent=True) or {}
    # Telemetry is authoritative input from the active source. Avoid a Blob read
    # before every tick; high-frequency telemetry is intentionally memory/realtime
    # state and is not durably persisted on each update.
    with lock:
        for key in ["lat","lon","speed_kmh","heading","battery","signal","gps_sats","obstacle_cm","mode","network","gps_fix"]:
            if key in data:
                state[key] = data[key]
        if isinstance(data.get("ai"), dict):
            state["ai"].update(data["ai"])
        state["updated"] = datetime.now(timezone.utc).isoformat()
        state["last_seen_at"] = state["updated"]
        state["device_online"] = True
        state["signal_lost_at"] = None
    add_track()
    snapshot = write_shared_live_state("telemetry")
    return jsonify({"ok": True, "telemetry": snapshot or None})

@app.post("/api/gps")
@require_gps
def gps_ingest():
    # Live GPS is high-frequency input. Do not fetch Blob state on every GPS tick.
    data = request.get_json(silent=True) or {}
    try:
        lat = float(data.get("lat"))
        lon = float(data.get("lon"))
        accuracy = float(data.get("accuracy_m", 9999))
    except (TypeError, ValueError):
        return jsonify({"ok": False, "error": "Valid GPS latitude, longitude and accuracy are required"}), 400

    if not math.isfinite(lat) or not math.isfinite(lon) or not (-90 <= lat <= 90) or not (-180 <= lon <= 180):
        return jsonify({"ok": False, "error": "Invalid GPS coordinates"}), 400
    if not math.isfinite(accuracy) or accuracy < 0 or accuracy > 10000:
        return jsonify({"ok": False, "error": "Invalid GPS accuracy"}), 400

    source_id = str(data.get("source_id") or "").strip()[:120]
    if not source_id:
        return jsonify({"ok": False, "error": "GPS source ID is required"}), 400

    now = time.time()
    with lock:
        active_source = str(state.get("gps_source_id") or "")
        active_kind = str(state.get("gps_source") or "")
        last_epoch = float(state.get("gps_last_epoch") or 0)
        if active_kind == "ROVER_DEVICE" and (now - last_epoch) < 30:
            return jsonify({
                "ok": False,
                "error": "Rover device GPS is active",
                "gps_source": "ROVER_DEVICE",
            }), 409
        if active_source and active_source != source_id and (now - last_epoch) < 20:
            return jsonify({
                "ok": False,
                "error": "Another live GPS source is active",
                "gps_source": "LIVE_GPS",
            }), 409

        state["lat"] = lat
        state["lon"] = lon
        state["gps_fix"] = True
        state["gps_accuracy_m"] = round(accuracy, 1)
        state["gps_source"] = "LIVE_GPS"
        state["gps_last_epoch"] = now
        state["gps_source_id"] = source_id
        if isinstance(data.get("gps_sats"), (int, float)) and math.isfinite(float(data["gps_sats"])):
            state["gps_sats"] = max(0, int(data["gps_sats"]))
        state["updated"] = datetime.now(timezone.utc).isoformat()
        state["last_seen_at"] = state["updated"]
        state["device_online"] = True
        state["signal_lost_at"] = None

    add_track()
    shared = write_shared_live_state("gps")
    return jsonify({"ok": True, "telemetry": shared or None, "gps_source": "LIVE_GPS", "accuracy_m": round(accuracy, 1)})

@app.post("/api/command")
@require_control
def command():
    u = current_user()
    snapshot = read_shared_live_state(force=True)
    if snapshot:
        apply_shared_live_state(snapshot)
    data = request.get_json(silent=True) or {}
    cmd = str(data.get("command", "STOP")).upper()
    allowed = {
        "FORWARD", "REVERSE", "LEFT", "RIGHT", "STOP", "EMERGENCY_STOP", "RESET_ESTOP",
        "PAN_LEFT", "PAN_RIGHT", "TILT_UP", "TILT_DOWN",
    }
    if cmd not in allowed:
        return jsonify({"ok": False, "error": "Invalid command"}), 400
    if cmd == "RESET_ESTOP" and u.get("role") != "admin":
        audit("COMMAND_REFUSED", f"Blocked {cmd} for non-admin {u.get('username')}", u)
        return jsonify({"ok": False, "error": "Admin access required to reset Emergency Stop"}), 403
    if state.get("estop") and cmd in {"FORWARD", "REVERSE", "LEFT", "RIGHT"}:
        return jsonify({"ok": False, "error": "Emergency stop is active. Reset E-STOP before driving."}), 409
    with lock:
        state["last_command"] = cmd
        if cmd in {"STOP", "EMERGENCY_STOP"}:
            state["speed_kmh"] = 0
        if cmd == "EMERGENCY_STOP":
            state["estop"] = True
            state["alert"] = "EMERGENCY_STOP"
        elif cmd == "RESET_ESTOP":
            state["estop"] = False
            if state.get("alert") == "EMERGENCY_STOP":
                state["alert"] = None
        state["updated"] = datetime.now(timezone.utc).isoformat()
    write_shared_live_state(f"command:{u.get('username','unknown')}:{cmd}")
    audit("COMMAND", cmd, u)
    snapshot = read_shared_live_state(force=True)
    return jsonify({"ok": True, "command": cmd, "telemetry": _redact_telemetry_for_user(snapshot, u) if snapshot else None})

@app.post("/api/mode")
@require_control
def mode():
    u = current_user()
    snapshot = read_shared_live_state(force=True)
    if snapshot:
        apply_shared_live_state(snapshot)
    data = request.get_json(silent=True) or {}
    mode_name = str(data.get("mode", "MANUAL")).upper()
    if mode_name not in {"MANUAL","ASSISTED","AUTO-DEMO"}:
        return jsonify({"ok": False, "error": "Invalid mode"}), 400
    with lock:
        state["mode"] = mode_name
        state["updated"] = datetime.now(timezone.utc).isoformat()
    write_shared_live_state(f"mode:{u.get('username','unknown')}:{mode_name}")
    audit("MODE_CHANGE", mode_name, u)
    snapshot = read_shared_live_state(force=True)
    return jsonify({"ok": True, "mode": mode_name, "telemetry": _redact_telemetry_for_user(snapshot, u) if snapshot else None})

@app.post("/api/simulate")
@require_admin
def simulate():
    u = current_user()
    # A live, authenticated rover heartbeat is authoritative. Never overwrite real telemetry
    # (battery, obstacle distance, signal, targets) with simulated values.
    if time.time() - float(state.get("real_device_epoch") or 0) < DEVICE_OFFLINE_AFTER_SECONDS + 10:
        snapshot = read_shared_live_state()
        if snapshot:
            apply_shared_live_state(snapshot)
        with lock:
            return jsonify({"ok": True, "telemetry": {**state}, "simulation": "suppressed-live-device"})
    # Simulation is an active local state update; avoid a Blob read before each
    # button-triggered tick now that simulation state is kept in realtime memory.
    with lock:
        ang = math.radians((time.time() * 8) % 360)
        gps_live_fresh = str(state.get("gps_source") or "") in {"LIVE_GPS", "ROVER_DEVICE"} and (time.time() - float(state.get("gps_last_epoch") or 0)) < 30
        if not gps_live_fresh:
            state["lat"] = 12.9716 + 0.0022 * math.sin(ang)
            state["lon"] = 77.5946 + 0.0028 * math.cos(ang)
            state["gps_fix"] = False
            state["gps_source"] = "SIMULATION"
            state["gps_accuracy_m"] = None
            state["camera_source"] = "SIMULATION"
            state["target_source"] = "SIMULATION"
        state["speed_kmh"] = 3.5
        state["heading"] = (math.degrees(ang) + 90) % 360
        state["signal"] = int(65 + 25 * (0.5 + 0.5 * math.sin(ang * 2)))
        state["battery"] = max(20, 78 - int((time.time() / 20) % 35))
        state["obstacle_cm"] = int(80 + 70 * (0.5 + 0.5 * math.cos(ang * 3)))
        # Simulation only: targets appear suddenly for a few seconds, then disappear.
        # This is not a real sensor detection.
        event_slot = int(time.time() // 12) % 4
        detected = event_slot in (1,)
        target_bearing = (math.degrees(ang) + 42) % 360
        target_range = int(680 + 170 * (0.5 + 0.5 * math.sin(ang * 1.7))) if detected else 0
        target_speed = round(12 + 9 * (0.5 + 0.5 * math.cos(ang * 1.3)), 1) if detected else 0.0
        target_lat = state["lat"] + 0.0058 + 0.0007 * math.sin(ang * 1.4) if detected else state["lat"]
        target_lon = state["lon"] + 0.0062 + 0.0007 * math.cos(ang * 1.4) if detected else state["lon"]
        target_conf = round(0.91 + 0.07 * (0.5 + 0.5 * math.sin(ang * 2.1)), 3) if detected else 0.0
        target_type = "Person" if (int(time.time() // 24) % 2)==0 else "Object"
        dirs = ["N","NE","E","SE","S","SW","W","NW"]
        target_direction = dirs[int(round(target_bearing / 45.0)) % 8] if detected else "N"
        state["target"] = {
            "detected": detected, "type": target_type if detected else "Object", "range_m": target_range,
            "speed_kmh": target_speed, "heading": target_bearing if detected else 0, "direction": target_direction,
            "size_m": 1.7 if target_type == "Person" and detected else (1.0 if detected else 0.0),
            "confidence": target_conf, "lat": target_lat, "lon": target_lon,
        }
        state["ai"] = {
            "person": 1 if detected and target_type == "Person" else 0,
            "vehicle": 0,
            "object": 1 if detected and target_type == "Object" else 0,
            "confidence": target_conf,
        }
        state["temp_c"] = int(31 + 2 * (0.5 + 0.5 * math.sin(ang * 0.8)))
        state["storage_pct"] = max(60, 72 - int((time.time() / 180) % 12))
        state["alert"] = "TARGET_DETECTED" if detected else None
        state["updated"] = datetime.now(timezone.utc).isoformat()
        state["last_seen_at"] = state["updated"]
        state["device_online"] = True
        state["signal_lost_at"] = None
    add_track()
    snapshot = write_shared_live_state(f"simulation:{u.get('username','unknown')}")
    # Simulation ticks are system telemetry, not user actions. Do not flood
    # the shared Admin event log with one entry every few seconds.
    return jsonify({"ok": True, "telemetry": snapshot or None})


# Device fleet synchronisation, offline-event sync and gated rover commands.
from fleet_api import register_fleet  # noqa: E402

register_fleet(app, {
    "config": _config, "cloudflare": CF_ENV is not None, "realtime_stub": _realtime_stub, "run_sync": run_sync,
    "require_login": require_login, "require_admin": require_admin, "current_user": current_user,
    "audit": audit, "client_ip": client_ip, "state": state, "lock": lock, "add_track": add_track,
    "write_shared_live_state": write_shared_live_state,
})


if __name__ == "__main__":
    # Local development server: loopback only by default (set HOST=0.0.0.0 deliberately to expose it).
    app.run(host=os.getenv("HOST", "127.0.0.1"), port=int(os.getenv("PORT", "5000")), debug=False)
