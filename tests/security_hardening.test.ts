import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import net from "node:net";
import test from "node:test";
import WebSocket from "ws";

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Could not allocate port")));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function startTestServer(extraEnv: Record<string, string> = {}) {
  const port = await getFreePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
    HOST: "127.0.0.1",
    ADMIN_PASSWORD: "",
    ADMIN_PASSWORD_HASH: "",
    SESSION_SECRET: "",
    FACE_DATA_KEY: "",
    ROVER_CAMERA_STREAM_URL: "",
    ...extraEnv,
  };
  const proc: ChildProcess = spawn(
    process.execPath,
    ["./node_modules/tsx/dist/cli.mjs", "src/server.ts"],
    { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] }
  );

  const baseUrl = `http://127.0.0.1:${port}`;
  let stderr = "";
  proc.stderr?.on("data", (chunk) => {
    stderr += chunk.toString();
  });

  // Poll /api/ping until server is ready
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/api/ping`);
      if (r.ok) {
        return {
          port,
          baseUrl,
          stop: () =>
            new Promise<void>((resolve) => {
              proc.once("exit", () => resolve());
              proc.kill("SIGTERM");
              setTimeout(() => {
                if (!proc.killed) proc.kill("SIGKILL");
                resolve();
              }, 2000);
            }),
        };
      }
    } catch {
      // keep polling
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  proc.kill("SIGKILL");
  throw new Error(`Test server failed to start on ${baseUrl}. stderr: ${stderr}`);
}

function extractCookieHeader(res: Response): string {
  const setCookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [res.headers.get("set-cookie") || ""].filter(Boolean);
  return setCookies.map((c) => c.split(";")[0]).filter(Boolean).join("; ");
}

function makeMinimalJpegDataUrl(): string {
  // Valid JPEG header (FF D8 FF E0) + >= 100 bytes payload + EOI (FF D9)
  const buf = Buffer.alloc(140, 0x11);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xe0;
  buf[buf.length - 2] = 0xff;
  buf[buf.length - 1] = 0xd9;
  return `data:image/jpeg;base64,${buf.toString("base64")}`;
}

function makeSfaceDescriptor(seed = 1): number[] {
  return Array.from({ length: 128 }, (_, i) => ((i * 7 + seed * 13) % 100) - 50 || 1);
}

test("Security Hardening End-to-End Verification", async (t) => {
  const faceKey = crypto.randomBytes(32).toString("hex");
  const srv = await startTestServer({
    FACE_DATA_KEY: faceKey,
    ROVER_CAMERA_STREAM_URL: "javascript:alert(1)",
  });
  t.after(async () => {
    await srv.stop();
  });

  let adminCookie = "";

  await t.test("1. Security headers present and unsafe camera stream URL sanitized", async () => {
    const r = await fetch(`${srv.baseUrl}/api/ping`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-powered-by"), null);
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.ok(r.headers.get("content-security-policy")?.includes("object-src 'none'"));
  });

  await t.test("2. First-run admin claim works once and locks permanently", async () => {
    const st1 = await (await fetch(`${srv.baseUrl}/api/auth/setup-status`)).json();
    assert.equal(st1.needsSetup, true);

    // Reject short password
    const badShort = await fetch(`${srv.baseUrl}/api/auth/setup-admin`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srv.baseUrl },
      body: JSON.stringify({ password: "short", confirmPassword: "short" }),
    });
    assert.equal(badShort.status, 400);

    // Reject mismatch
    const badMismatch = await fetch(`${srv.baseUrl}/api/auth/setup-admin`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srv.baseUrl },
      body: JSON.stringify({
        password: "StrongAdminPassword!123",
        confirmPassword: "DifferentPassword!123",
      }),
    });
    assert.equal(badMismatch.status, 400);

    // Valid claim
    const claimRes = await fetch(`${srv.baseUrl}/api/auth/setup-admin`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srv.baseUrl },
      body: JSON.stringify({
        password: "StrongAdminPassword!123",
        confirmPassword: "StrongAdminPassword!123",
      }),
    });
    assert.equal(claimRes.status, 200);
    adminCookie = extractCookieHeader(claimRes);
    assert.ok(adminCookie.includes("rover_session="));

    // Re-claim blocked with 409
    const reclaim = await fetch(`${srv.baseUrl}/api/auth/setup-admin`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srv.baseUrl },
      body: JSON.stringify({
        password: "AnotherStrongPassword!999",
        confirmPassword: "AnotherStrongPassword!999",
      }),
    });
    assert.equal(reclaim.status, 409);

    const st2 = await (await fetch(`${srv.baseUrl}/api/auth/setup-status`)).json();
    assert.equal(st2.needsSetup, false);

    // Verify javascript: ROVER_CAMERA_STREAM_URL was stripped
    const camCfg = await (
      await fetch(`${srv.baseUrl}/api/camera-config`, { headers: { Cookie: adminCookie } })
    ).json();
    assert.equal(camCfg.enabled, false);
    assert.equal(camCfg.url, null);
  });

  await t.test("3. Unauthenticated Face Lab blocked; authenticated validates JPEG and UUID", async () => {
    const pageRedir = await fetch(`${srv.baseUrl}/face-lab`, { redirect: "manual" });
    assert.equal(pageRedir.status, 302);

    const unauthApi = await fetch(`${srv.baseUrl}/api/face-lab/enrollments`);
    assert.equal(unauthApi.status, 401);

    // Fake JPEG thumbnail (SVG payload pretending to be JPEG) rejected
    const fakeThumbRes = await fetch(`${srv.baseUrl}/api/face-lab/enrollments`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: adminCookie,
        Origin: srv.baseUrl,
      },
      body: JSON.stringify({
        name: "Test Person",
        thumb: "data:image/jpeg;base64," + Buffer.from("<svg onload=alert(1)>").toString("base64"),
        descriptors: [makeSfaceDescriptor(1)],
      }),
    });
    assert.equal(fakeThumbRes.status, 400);

    // Valid enrollment accepted
    const okRes = await fetch(`${srv.baseUrl}/api/face-lab/enrollments`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: adminCookie,
        Origin: srv.baseUrl,
      },
      body: JSON.stringify({
        name: "Test Person",
        thumb: makeMinimalJpegDataUrl(),
        descriptors: [makeSfaceDescriptor(1)],
      }),
    });
    assert.equal(okRes.status, 200);
    const created = (await okRes.json()) as { id: string };
    assert.ok(created.id);

    // Non-UUID delete rejected
    const badDel = await fetch(`${srv.baseUrl}/api/face-lab/enrollments/not-a-uuid`, {
      method: "DELETE",
      headers: { Cookie: adminCookie, Origin: srv.baseUrl },
    });
    assert.equal(badDel.status, 404);

    // Valid UUID delete succeeds
    const okDel = await fetch(`${srv.baseUrl}/api/face-lab/enrollments/${created.id}`, {
      method: "DELETE",
      headers: { Cookie: adminCookie, Origin: srv.baseUrl },
    });
    assert.equal(okDel.status, 200);
  });

  await t.test("4. CSRF and Cross-Site WebSocket Hijacking (CSWSH) blocked", async () => {
    const crossOriginPost = await fetch(`${srv.baseUrl}/api/command`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: adminCookie,
        Origin: "https://evil.example",
      },
      body: JSON.stringify({ command: "STOP" }),
    });
    assert.equal(crossOriginPost.status, 403);

    const crossSiteLogout = await fetch(`${srv.baseUrl}/api/logout`, {
      method: "GET",
      headers: { Cookie: adminCookie, "Sec-Fetch-Site": "cross-site" },
      redirect: "manual",
    });
    assert.equal(crossSiteLogout.status, 403);

    const badRefererPost = await fetch(`${srv.baseUrl}/api/command`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: adminCookie,
        Referer: "https://evil.example/page",
      },
      body: JSON.stringify({ command: "STOP" }),
    });
    assert.equal(badRefererPost.status, 403);

    // CSWSH: Cross-origin WS upgrade must be rejected with 403
    const cswshStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/ws`, {
        headers: { Cookie: adminCookie, Origin: "https://evil.example" },
      });
      ws.on("unexpected-response", (_req, res) => {
        resolve(res.statusCode || 0);
      });
      ws.on("open", () => {
        ws.close();
        reject(new Error("Cross-origin WebSocket should not have opened"));
      });
      ws.on("error", () => {});
    });
    assert.equal(cswshStatus, 403);

    // Same-origin WS upgrade succeeds
    const wsConnected = await new Promise<boolean>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/ws`, {
        headers: { Cookie: adminCookie, Origin: srv.baseUrl },
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "connected") {
          ws.close();
          resolve(true);
        }
      });
      ws.on("error", reject);
    });
    assert.equal(wsConnected, true);
  });

  await t.test("5. Privilege escalation, telemetry validation, and authorization enforced", async () => {
    // Admin creates a second admin, a non-admin manager, and a read-only viewer
    for (const u of [
      {
        username: "admin2",
        display_name: "Admin Two",
        password: "AdminTwoPassword!123",
        role: "admin",
        can_control: true,
        can_manage_users: true,
      },
      {
        username: "manager1",
        display_name: "Manager One",
        password: "ManagerPassword!123",
        role: "user",
        can_control: false,
        can_manage_users: true,
      },
      {
        username: "viewer1",
        display_name: "Viewer One",
        password: "ViewerPassword!123",
        role: "user",
        can_control: false,
        can_manage_users: false,
      },
    ]) {
      const r = await fetch(`${srv.baseUrl}/api/users`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: srv.baseUrl,
        },
        body: JSON.stringify(u),
      });
      assert.equal(r.status, 200);
    }

    const usersList = (
      await (await fetch(`${srv.baseUrl}/api/users`, { headers: { Cookie: adminCookie } })).json()
    ).users as Array<{ id: string; username: string }>;
    const admin2Id = usersList.find((u) => u.username === "admin2")!.id;
    const viewer1Id = usersList.find((u) => u.username === "viewer1")!.id;

    // Sign in as manager1 (non-admin, can_manage_users=true, can_control=false)
    const mgrLogin = await fetch(`${srv.baseUrl}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srv.baseUrl },
      body: JSON.stringify({ username: "manager1", password: "ManagerPassword!123" }),
    });
    assert.equal(mgrLogin.status, 200);
    const mgrCookie = extractCookieHeader(mgrLogin);

    // Manager CANNOT modify an admin account
    const editAdmin = await fetch(`${srv.baseUrl}/api/users/${admin2Id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: mgrCookie, Origin: srv.baseUrl },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(editAdmin.status, 403);

    // Manager CANNOT grant can_manage_users to another user
    const grantMgmt = await fetch(`${srv.baseUrl}/api/users/${viewer1Id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: mgrCookie, Origin: srv.baseUrl },
      body: JSON.stringify({ can_manage_users: true }),
    });
    assert.equal(grantMgmt.status, 403);

    // Non-controller CANNOT post telemetry or wipe device-last-known
    const noCtrlTel = await fetch(`${srv.baseUrl}/api/telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: mgrCookie, Origin: srv.baseUrl },
      body: JSON.stringify({ battery: 80 }),
    });
    assert.equal(noCtrlTel.status, 403);

    const noCtrlDel = await fetch(`${srv.baseUrl}/api/device-last-known`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json", Cookie: mgrCookie, Origin: srv.baseUrl },
      body: JSON.stringify({ device_id: "ROVER-01" }),
    });
    assert.equal(noCtrlDel.status, 403);

    // Admin sending out-of-range telemetry gets 400
    const badTel = await fetch(`${srv.baseUrl}/api/telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie, Origin: srv.baseUrl },
      body: JSON.stringify({ lat: 999, mode: "HACKED" }),
    });
    assert.equal(badTel.status, 400);

    // Valid telemetry accepted
    const goodTel = await fetch(`${srv.baseUrl}/api/telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie, Origin: srv.baseUrl },
      body: JSON.stringify({ lat: 12.9716, lon: 77.5946, battery: 88, gps_fix: true }),
    });
    assert.equal(goodTel.status, 200);
  });

  await t.test("6. SFace v3 encrypted enrollment & update path works", async () => {
    const enrollRes = await fetch(`${srv.baseUrl}/api/face-enrollments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie, Origin: srv.baseUrl },
      body: JSON.stringify({
        name: "Bharath",
        consent: true,
        photos: [makeMinimalJpegDataUrl()],
        sface: {
          model: { name: "sface", version: "sface-2021dec-int8", dim: 128 },
          quant: 127,
          descriptors: [makeSfaceDescriptor(2)],
        },
      }),
    });
    assert.equal(enrollRes.status, 200);
    const enrolled = (await enrollRes.json()) as { id: string; enrollmentVersion: number };
    assert.equal(enrolled.enrollmentVersion, 3);

    const putSface = await fetch(`${srv.baseUrl}/api/face-enrollments/${enrolled.id}/sface`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: adminCookie, Origin: srv.baseUrl },
      body: JSON.stringify({
        consent: true,
        model: { name: "sface", version: "sface-2021dec-int8", dim: 128 },
        descriptors: [makeSfaceDescriptor(3)],
      }),
    });
    assert.equal(putSface.status, 200);
  });

  await t.test("7. Uniform login errors (no username enumeration) and rate limiting", async () => {
    const rNoUser = await fetch(`${srv.baseUrl}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srv.baseUrl },
      body: JSON.stringify({ username: "doesnotexist", password: "WrongPassword!123" }),
    });
    const dNoUser = (await rNoUser.json()) as Record<string, unknown>;
    assert.equal(rNoUser.status, 401);
    assert.equal(dNoUser.field, undefined);

    const rBadPass = await fetch(`${srv.baseUrl}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srv.baseUrl },
      body: JSON.stringify({ username: "viewer1", password: "WrongPassword!123" }),
    });
    const dBadPass = (await rBadPass.json()) as Record<string, unknown>;
    assert.equal(rBadPass.status, 401);
    assert.equal(dBadPass.field, undefined);
    assert.deepEqual(dNoUser, dBadPass);

    // Exhaust remaining attempts to confirm rate limit triggers 429
    let got429 = false;
    for (let i = 0; i < 8; i++) {
      const r = await fetch(`${srv.baseUrl}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: srv.baseUrl },
        body: JSON.stringify({ username: "viewer1", password: "WrongPassword!123" }),
      });
      if (r.status === 429) {
        got429 = true;
        break;
      }
    }
    assert.equal(got429, true);
  });
});

test("Direct first-run admin claim through POST /api/login locks permanently", async (t) => {
  const srv = await startTestServer();
  t.after(async () => {
    await srv.stop();
  });

  // Short password on unclaimed server rejected with 400
  const shortRes = await fetch(`${srv.baseUrl}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: srv.baseUrl },
    body: JSON.stringify({ username: "ADMIN", password: "short" }),
  });
  assert.equal(shortRes.status, 400);

  // Strong 10+ char password claims admin and returns session cookie
  const claimLogin = await fetch(`${srv.baseUrl}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: srv.baseUrl },
    body: JSON.stringify({ username: "ADMIN", password: "MyDefenxPass!2026" }),
  });
  assert.equal(claimLogin.status, 200);
  assert.ok(extractCookieHeader(claimLogin).includes("rover_session="));

  // Subsequent setup-admin blocked with 409
  const setupAfter = await fetch(`${srv.baseUrl}/api/auth/setup-admin`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: srv.baseUrl },
    body: JSON.stringify({ password: "AnotherStrongPassword!999", confirmPassword: "AnotherStrongPassword!999" }),
  });
  assert.equal(setupAfter.status, 409);

  // Wrong password rejected with 401
  const wrongRes = await fetch(`${srv.baseUrl}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: srv.baseUrl },
    body: JSON.stringify({ username: "ADMIN", password: "WrongPassword!2026" }),
  });
  assert.equal(wrongRes.status, 401);

  // Claimed password succeeds with 200
  const okAgain = await fetch(`${srv.baseUrl}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: srv.baseUrl },
    body: JSON.stringify({ username: "ADMIN", password: "MyDefenxPass!2026" }),
  });
  assert.equal(okAgain.status, 200);
});
