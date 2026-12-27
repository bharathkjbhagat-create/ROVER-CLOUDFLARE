import { chromium } from "playwright";

const base = (process.env.WORKER_URL || "").replace(/\/$/, "");
const username = process.env.PREVIEW_ADMIN_USERNAME || "";
const password = process.env.PREVIEW_ADMIN_PASSWORD || "";
if (!base || !username || !password) throw new Error("Preview URL and isolated admin credentials are required.");

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1365, height: 900 } });
const page = await context.newPage();
page.setDefaultTimeout(20000);
const pageErrors = [];
const modelAssetFailures = [];
page.on("pageerror", error => pageErrors.push(error.message));
page.on("requestfailed", request => {
  if (/\/(?:models|vendor)\//.test(request.url())) {
    modelAssetFailures.push(`${request.url()}: ${request.failure()?.errorText || "request failed"}`);
  }
});
page.on("response", response => {
  if (response.status() >= 400 && /\/(?:models|vendor)\//.test(response.url())) {
    modelAssetFailures.push(`${response.status()} ${response.url()}`);
  }
});

// Exercise recovery from a transient first-request 503 without changing production data.
let injectedEnrollmentFailure = false;
let enrollmentGetRequests = 0;
await page.route("**/api/face-enrollments", async route => {
  if (route.request().method() === "GET") {
    enrollmentGetRequests++;
    if (!injectedEnrollmentFailure) {
      injectedEnrollmentFailure = true;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        headers: { "Cache-Control": "no-store" },
        body: JSON.stringify({ ok: false, error: "synthetic transient test failure" })
      });
      return;
    }
  }
  await route.continue();
});

// Camera input below is a generated canvas stream, never a physical camera or
// a real person's image. The deployed local face models run without stubbing.
await page.addInitScript(() => {
  // Replace only the browser permission boundary with a synthetic canvas stream.
  // This exercises the real USE PHONE CAMERA click handler without physical hardware.
  const devices = navigator.mediaDevices;
  if (devices) {
    Object.defineProperty(devices, "getUserMedia", {
      configurable: true,
      value: async () => {
        const canvas = document.createElement("canvas");
        canvas.width = 640; canvas.height = 480;
        const context = canvas.getContext("2d");
        context.fillStyle = "#333"; context.fillRect(0, 0, 640, 480);
        const stream = canvas.captureStream(10);
        window.__defenxTestCameraStream = stream;
        return stream;
      }
    });
  }
});

try {
  const login = await page.goto(base + "/login.html", { waitUntil: "domcontentloaded" });
  if (!login?.ok()) throw new Error("Preview login page did not load.");
  await page.locator("#desktop-username").fill(username);
  await page.locator("#desktop-password").fill(password);
  await page.locator("#desktop-submit").click();
  await page.waitForURL(url => url.pathname === "/index.html", { timeout: 20000 });
  await page.waitForFunction(() => window.DEFENX_FACE && document.getElementById("faceScanToggle"));

  // Diagnose the production storage gate before testing camera/AI startup.
  // Never print enrollment payloads, names, photographs, or descriptors.
  const storageDiagnostics = await page.evaluate(async () => {
    async function probe(path) {
      try {
        const response = await fetch(path, { credentials: "same-origin", cache: "no-store" });
        let body = {};
        try { body = await response.json(); } catch (_) {}
        return {
          status: response.status,
          ok: response.ok && body.ok === true,
          storage: body.storage || null,
          algorithm: body.algorithm || null,
          error: typeof body.error === "string" ? body.error : null,
          count: Array.isArray(body.enrollments) ? body.enrollments.length : null
        };
      } catch (error) {
        return { status: 0, ok: false, error: String(error?.message || error) };
      }
    }
    return {
      crypto: await probe("/api/face-enrollments/crypto-check"),
      registry: await probe("/api/face-enrollments")
    };
  });
  console.log("FACE_STORAGE_DIAGNOSTICS " + JSON.stringify(storageDiagnostics));
  if (!storageDiagnostics.crypto.ok || !storageDiagnostics.registry.ok) {
    throw new Error("Production encrypted face storage check failed: " + JSON.stringify(storageDiagnostics));
  }
  // Explicitly re-run the public enrollment loader after the independent endpoint
  // probes. This avoids racing the dashboard startup request against the diagnostic
  // GET while still exercising the real retry path after the injected first 503.
  const enrollmentRecovery = await page.evaluate(async () => {
    const face = window.DEFENX_FACE;
    if (!face?.reloadEnrollments || !face?.storageReady) {
      throw new Error("Face ID enrollment loader/status API is unavailable.");
    }
    const attempts = [];
    for (let attempt = 1; attempt <= 5; attempt++) {
      await face.reloadEnrollments();
      const ready = face.storageReady() === true;
      attempts.push({ attempt, ready, enrolledCount: face.enrolledCount() });
      if (ready) return { ready: true, attempts };
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    return { ready: face.storageReady() === true, attempts };
  });
  console.log("FACE_STORAGE_RECOVERY " + JSON.stringify({
    ready: enrollmentRecovery.ready,
    attempts: enrollmentRecovery.attempts,
    injected: injectedEnrollmentFailure,
    requests: enrollmentGetRequests
  }));
  if (!enrollmentRecovery.ready) {
    throw new Error("Encrypted face storage did not recover after transient 503: " + JSON.stringify(enrollmentRecovery));
  }
  if (!injectedEnrollmentFailure || enrollmentGetRequests < 2) {
    throw new Error(`Transient enrollment retry was not exercised: injected=${injectedEnrollmentFailure}, requests=${enrollmentGetRequests}`);
  }
  console.log("PASS: Face ID enrollment storage recovered after a synthetic first-request 503.");

  const cameraButton = page.locator("#phoneCameraBtn");
  await cameraButton.click();
  await page.waitForFunction(() => {
    const video = document.getElementById("roverRealCamera");
    return video && video.dataset.defenxLiveStream === "1" &&
      video.srcObject && document.getElementById("phoneCameraBtn")?.textContent.includes("STOP PHONE CAMERA");
  });
  await page.waitForFunction(() => {
    const video = document.getElementById("roverRealCamera");
    return video && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0;
  });
  console.log("PASS: USE PHONE CAMERA click starts the real camera lifecycle with a synthetic stream.");

  const toggle = page.locator("#faceScanToggle");
  try {
    // The production bridge permits 30 seconds for the real SFace worker to
    // initialize; allow extra time for cold browser/WASM and landmark startup.
    await page.waitForFunction(() => {
      const button = document.getElementById("faceScanToggle");
      const bar = document.getElementById("faceScanBar");
      return button && !button.disabled && bar?.dataset.state === "active";
    }, undefined, { timeout: 60000 });
  } catch (error) {
    const state = await page.evaluate(() => ({
      bar: document.getElementById("faceScanBar")?.dataset.state,
      message: document.getElementById("faceScanState")?.textContent,
      buttonDisabled: document.getElementById("faceScanToggle")?.disabled,
      bridge: window.DEFENX_ARCFACE?.state?.() || null
    }));
    throw new Error(`${error.message}; face startup state=${JSON.stringify(state)}; model asset failures=${JSON.stringify(modelAssetFailures)}`);
  }
  if (!(await toggle.isEnabled())) throw new Error("Face ID control did not enable on synthetic live video.");
  console.log("PASS: encrypted Durable Object registry loaded for the admin dashboard.");
  console.log("PASS: synthetic live camera stream enabled the Face ID control.");

  await toggle.click();
  await page.waitForFunction(() => document.getElementById("faceScanState")?.textContent.includes("FACE ID STOPPED BY OPERATOR"));
  console.log("PASS: STOP FACE ID control changes the scanner state.");

  await toggle.click();
  await page.waitForFunction(() => document.getElementById("faceScanBar")?.dataset.state === "active");
  if (!(await page.evaluate(() => window.DEFENX_FACE.active()))) {
    throw new Error("Face ID did not resume after the START FACE ID click.");
  }
  console.log("PASS: START FACE ID control resumes the scanner.");

  await cameraButton.click();
  await page.waitForFunction(() => document.getElementById("phoneCameraBtn")?.textContent.includes("USE PHONE CAMERA"));
  const tracksStopped = await page.evaluate(() =>
    (window.__defenxTestCameraStream?.getTracks?.() || []).every(track => track.readyState === "ended")
  );
  if (!tracksStopped) throw new Error("STOP PHONE CAMERA did not release the synthetic media tracks.");
  console.log("PASS: STOP PHONE CAMERA releases the media stream.");

  if (pageErrors.length) throw new Error("Uncaught browser errors: " + pageErrors.join(" | "));
  console.log("PASS: no uncaught dashboard JavaScript errors.");
} finally {
  await page.evaluate(() => {
    for (const track of window.__defenxTestCameraStream?.getTracks?.() || []) track.stop();
  }).catch(() => {});
  await context.close();
  await browser.close();
}
