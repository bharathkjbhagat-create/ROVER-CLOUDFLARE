# DEFENX ESP32-S3 ↔ Cloudflare API contract

This document is the integration contract for the firmware in `firmware/esp32_rover/esp32_rover.ino`.
The firmware already implements signed HTTPS requests, a ticket-authenticated WSS connection, heartbeat telemetry, event journaling, and command acknowledgements. This document records the deployed host and the backend's accepted data shape; it does not claim that a physical rover has connected successfully.

## Production base URL

```text
https://defenx.bharathkj2906.workers.dev
```

ESP32 config uses the hostname only:

```cpp
#define DEFENX_HOST "defenx.bharathkj2906.workers.dev"
#define DEFENX_PORT 443
#define DEFENX_USE_TLS 1
```

## Device endpoints

| Purpose | Method | Path |
|---|---|---|
| Obtain single-use WebSocket ticket | POST | `/api/fleet/ws-ticket` |
| Heartbeat / telemetry | POST | `/api/fleet/heartbeat` |
| Upload event batch | POST | `/api/fleet/events/upload` |
| Acknowledge a delivered command | POST | `/api/fleet/commands/ack` |
| Persistent device connection | WSS | `/api/ws?device_ticket=<ticket>` |

The four HTTP paths are device-authenticated routes. The WSS ticket is obtained through the signed HTTPS endpoint; do not put the device secret in a URL or browser code.

## Authentication (required; no bearer-token substitute)

Every signed HTTPS POST sends:

- `Content-Type: application/json`
- `X-Device-Id: <registered-device-id>`
- `X-Timestamp: <Unix epoch seconds>`
- `X-Nonce: <fresh random nonce>`
- `X-Signature: <lowercase hex HMAC-SHA256>`

Request signature input, with newline separators and no trailing newline:

```text
METHOD
PATH
DEVICE_ID
TIMESTAMP
NONCE
SHA256_HEX(exact raw request body bytes)
```

The HMAC key is the per-device 64-character hex secret generated when an administrator registers the device. The backend enforces a ±60-second timestamp window and one-time nonces. The ESP32 must have a valid clock (NTP) before signing requests.

The server signs the exact response body using:

```text
RESP
DEVICE_ID
NONCE
SHA256_HEX(exact raw response body bytes)
```

The resulting HMAC is returned in `X-Server-Signature`. Firmware must reject an unsigned or incorrectly signed response and must not execute commands from it.

For WSS device requests, the firmware sends a JSON frame with `type=device_request`, `path`, `timestamp`, `nonce`, `signature`, and `body` (body is the compact JSON string). The server returns a signed `device_response` frame correlated by nonce.

## Heartbeat payload

POST `/api/fleet/heartbeat`. The backend normalizes these fields (unknown fields are dropped):

| Field | Type / accepted range | Meaning |
|---|---|---|
| `seq` | integer ≥ 0 | Monotonic sequence within a boot |
| `boot_id` | string, max 32 | Firmware boot identifier |
| `fw` | string, max 40 | Firmware version |
| `fsm` | string, max 32 | Local rover state |
| `fsm_reason` | string, max 64 | State / safety reason |
| `gps_fix` | boolean | True only with valid coordinates |
| `lat` | number, -90…90 | Latitude, decimal degrees |
| `lon` | number, -180…180 | Longitude, decimal degrees |
| `gps_sats` | integer, 0…64 | Satellite count |
| `accuracy_m` | number, 0…10000 | Estimated horizontal accuracy |
| `gps_age_ms` | integer, 0…86400000 | Age of last GPS fix |
| `speed_kmh` | number, 0…500 | Ground speed |
| `heading` | number, -720…720 | Heading in degrees |
| `battery` | number, 0…100 | Battery percentage |
| `signal` | number, 0…100 | Link quality percentage |
| `network` | string, max 40 | Network type |
| `camera` | boolean | Camera availability/status |
| `estop` | boolean | Emergency stop latched |
| `offline_autonomy` | boolean | Offline autonomy state |
| `motors_enabled` | boolean | Motor output enable/status |
| `uptime_s` | number ≥ 0 | Uptime seconds |
| `pending_events` | integer ≥ 0 | Locally journaled event count |
| `link` | string, max 32 | Link state |
| `obstacle` | object | Optional front/left/right/rear distance objects |
| `caps` | object | Optional capability / health booleans |
| `rtb` | object | Optional return-to-base state |

Each obstacle direction uses `{"cm": 80, "valid": true, "age_ms": 100}`. Valid distance is 2–600 cm; stale/invalid readings must remain invalid, not be represented as a large clear distance.

Capability booleans accepted by the backend: `autonomous_navigation`, `obstacle_avoidance`, `obstacle_sensor_healthy`, `safety_controller_healthy`, `camera_healthy`, `gps_module`, and `motors`.

Example (illustrative values only):

```json
{
  "seq": 42,
  "boot_id": "A1B2C3D4",
  "fw": "defenx-esp32-1",
  "fsm": "IDLE",
  "fsm_reason": "NONE",
  "gps_fix": true,
  "lat": 12.9716,
  "lon": 77.5946,
  "gps_sats": 8,
  "accuracy_m": 4.5,
  "gps_age_ms": 250,
  "speed_kmh": 0,
  "heading": 90,
  "battery": 85,
  "signal": 75,
  "network": "wifi",
  "camera": false,
  "estop": false,
  "offline_autonomy": false,
  "motors_enabled": false,
  "uptime_s": 120,
  "pending_events": 0,
  "link": "ONLINE",
  "obstacle": {
    "front": {"cm": 80, "valid": true, "age_ms": 100},
    "left": {"cm": 45, "valid": true, "age_ms": 100},
    "right": {"cm": 60, "valid": true, "age_ms": 100},
    "rear": {"cm": 0, "valid": false, "age_ms": 100}
  },
  "caps": {
    "autonomous_navigation": false,
    "obstacle_avoidance": true,
    "obstacle_sensor_healthy": true,
    "safety_controller_healthy": true,
    "camera_healthy": false,
    "gps_module": true,
    "motors": false
  },
  "rtb": {
    "state": "IDLE",
    "distance_m": 0,
    "arrived": false,
    "reason": "NONE"
  }
}
```

A valid GPS fix requires both coordinates. If there is no fix, send `"gps_fix": false` and omit coordinates. Never send placeholder coordinates as a real fix.

## Event / alert upload

POST `/api/fleet/events/upload`:

```json
{
  "events": [
    {
      "id": "A1B2C3D4-000001",
      "type": "obstacle_stop",
      "severity": "warn",
      "t": 1797200000,
      "message": "Rover stopped because front obstacle was too close",
      "offline": false,
      "data": {"reason": "OBSTACLE", "distance_cm": 25}
    }
  ]
}
```

- `events` must be a non-empty array; backend batch maximum is 50.
- Event ID: 6–64 safe characters.
- Event type: lowercase letters, digits, underscore; 2–32 characters.
- Severity: `info`, `warn`, or `critical`.
- `t` is Unix epoch seconds.
- `data` is optional JSON object (maximum 6000 serialized bytes per event).
- The firmware journal removes events only after the server confirms their IDs in `stored_ids`.

GPS history uses type `gps_track` and `data.points`, with each point containing `t`, `lat`, `lon`, and optional `acc`.

## Command acknowledgement

POST `/api/fleet/commands/ack`:

```json
{"id":"<server-command-id>","status":"executed","detail":""}
```

Allowed statuses: `executed`, `rejected`, `ignored`. The ID must be the exact command ID returned by the server.

The server may return command names `FORWARD`, `REVERSE`, `LEFT`, `RIGHT`, `STOP`, `EMERGENCY_STOP`, `RESET_ESTOP`, `RETURN_TO_BASE`, and `CANCEL_RETURN`. Local firmware safety checks remain authoritative. Never drive motors solely because a cloud command arrived.

## Timing used by the current firmware

- Sensor/control sampling: 10 Hz (every 100 ms).
- Authenticated heartbeat: 1 Hz (every 1000 ms).
- Event journal upload attempt: every 3 seconds while online.
- Offline GPS track point: every 5 seconds; points are batched in groups of 30.
- WebSocket reconnect backoff: 2 seconds increasing to 30 seconds.
- WebSocket heartbeat ping: every 25 seconds.
- Signed HTTP timeout: 4 seconds.

These are the current firmware intervals, not a promise of one-second GPS hardware accuracy. The dashboard should use the latest valid fix and display its age.

## Device registration and local configuration

1. Sign in to the DEFENX dashboard with an administrator account.
2. Open Fleet & Autonomy and register `ROVER-01` with role `rover` (or use the exact ID you choose).
3. Copy the generated device secret immediately; backend returns it once and does not provide a later read-back. Rotate the key if it is lost.
4. Copy `firmware/esp32_rover/config.example.h` to a local `config.h` (never commit it).
5. Set Wi-Fi credentials, the registered device ID, and its secret.
6. Set `TLS_ROOT_CA` to the PEM CA certificate that validates the current Cloudflare edge certificate chain. The firmware deliberately refuses TLS when this is empty; do not disable certificate verification.
7. Confirm NTP time is available before expecting signed requests to pass.

## Verification boundary

The repository contains the integration implementation. A live deployment health check does not prove that a device has authenticated successfully. The first real end-to-end success criterion is: a registered device sends a signed heartbeat, receives a correctly signed response, and appears online with fresh telemetry in the Fleet dashboard. Physical sensor and motor validation is a separate step.


## Dashboard device provisioning controls

The authenticated administrator Fleet & Autonomy panel exposes device registration, key rotation, and revocation:

1. Sign in with an administrator account and open Fleet & Autonomy.
2. Register device ID `ROVER-01` with role `rover`. The panel calls `POST /api/fleet/devices` and displays the returned per-device secret once.
3. Copy the secret directly into a local, untracked `firmware/esp32_rover/config.h` as `DEVICE_SECRET`. The panel does not save the secret in browser storage. Never paste it into GitHub, chat, or a committed file.
4. If the secret is lost, use ROTATE KEY. This invalidates the previous key immediately; update the local ESP32 configuration before expecting it to reconnect.
5. The panel also displays the production hostname and required TLS posture. Wi-Fi credentials and the trusted PEM CA remain local hardware configuration; they are never sent to the dashboard.

The registration and rotation APIs require an authenticated administrator and return `Cache-Control: no-store`. The one-time secret is derived from the server-side `FLEET_MASTER_SECRET`; it is not the master secret itself.

## Physical connection checklist

- Configure the Worker secret `FLEET_MASTER_SECRET` with a cryptographically random value of at least 32 characters. Do not use `DEVICE_SECRET` or commit either secret.
- In a local copy of `config.example.h`, set the Wi-Fi SSID/password, `DEVICE_ID`, the one-time device secret, and `TLS_ROOT_CA` to a trusted PEM root CA that validates the certificate chain presented by the deployed Worker hostname.
- Keep certificate verification enabled. The firmware intentionally refuses HTTPS/WSS when `TLS_ROOT_CA` is empty.
- NTP must establish a valid clock before signed requests are sent; signatures outside the server's ±60-second window are rejected.
- Compile and flash the board, then confirm a fresh authenticated heartbeat. A successful GitHub build only proves compilation; it does not prove the physical board, Wi-Fi, sensors, or motors work.
