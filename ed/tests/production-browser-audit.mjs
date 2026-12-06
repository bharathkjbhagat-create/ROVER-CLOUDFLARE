import { chromium } from "playwright";
import fs from "node:fs/promises";
import path from "node:path";

const base = (process.env.DEFENX_BASE_URL || "https://defenx.bharathkj2906.workers.dev").replace(/\/$/, "");
const outDir = path.resolve("artifacts/browser-audit");
await fs.mkdir(outDir, { recursive: true });

const results = [];
const failures = [];
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1365, height: 900 } });

async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, status: "PASS", detail });
    console.log("PASS:", name, "-", detail);
  } catch (error) {
    failures.push({ name, error: String(error) });
    results.push({ name, status: "FAIL", detail: String(error) });
    console.error("FAIL:", name, "-", error.message);
  }
}

try {
  const login = await context.newPage();
  login.setDefaultTimeout(15000);
  const pageErrors = [];
  login.on("pageerror", error => pageErrors.push(error.message));

  await check("Production login page loads", async () => {
    const response = await login.goto(base + "/login.html", { waitUntil: "domcontentloaded", timeout: 30000 });
    if (!response || !response.ok()) throw new Error("HTTP " + (response?.status() ?? "no response"));
    await login.locator("body").waitFor({ state: "visible" });
    const text = (await login.locator("body").innerText()).trim();
    if (!text) throw new Error("Login page body is empty");
    const inputs = await login.locator("input").count();
    if (inputs < 1) throw new Error("No login inputs found");
    return "HTTP " + response.status() + "; " + inputs + " input(s); visible login page";
  });

  await check("Login page has no uncaught JavaScript errors", async () => {
    if (pageErrors.length) throw new Error(pageErrors.join(" | "));
    return "No uncaught page errors observed during initial load";
  });

  await check("Root URL redirects to login", async () => {
    const page = await context.newPage();
    const response = await page.goto(base + "/", { waitUntil: "domcontentloaded", timeout: 30000 });
    const finalPath = new URL(page.url()).pathname;
    await page.close();
    if (!response || !response.ok()) throw new Error("Final HTTP " + (response?.status() ?? "no response"));
    if (finalPath !== "/login.html") throw new Error("Expected /login.html, landed on " + finalPath);
    return "Redirected to login; final HTTP " + response.status();
  });

  for (const entry of ["/index.html", "/index.html?demo=1", "/index.html?demo=true", "/demo"]) {
    await check("Protected dashboard entry " + entry + " redirects to login", async () => {
      const page = await context.newPage();
      const response = await page.goto(base + entry, { waitUntil: "domcontentloaded", timeout: 30000 });
      const finalPath = new URL(page.url()).pathname;
      const text = (await page.locator("body").innerText()).trim();
      await page.close();
      if (!response || !response.ok()) throw new Error("Final HTTP " + (response?.status() ?? "no response"));
      if (finalPath !== "/login.html") throw new Error("Expected /login.html, landed on " + finalPath);
      if (!text) throw new Error("Login page body is empty");
      return "Unauthenticated request ended at /login.html; HTTP " + response.status();
    });
  }

  await check("Dashboard shell is not exposed in unauthenticated response", async () => {
    const response = await context.request.get(base + "/index.html?demo=1", { maxRedirects: 0, timeout: 15000 });
    if (response.status() !== 302) throw new Error("Expected HTTP 302, received " + response.status());
    const location = response.headers()["location"] || "";
    if (!location.startsWith("/secure-login") && !location.startsWith("/login.html")) {
      throw new Error("Unexpected redirect target: " + location);
    }
    const body = await response.text();
    if (/id=["'](?:map|controlPanel|dashboardRoot)["']/i.test(body)) {
      throw new Error("Unauthenticated response contains dashboard markup");
    }
    return "HTTP 302 to " + location + "; no dashboard HTML returned";
  });

  await check("Public health endpoint responds", async () => {
    const response = await context.request.get(base + "/api/health", { timeout: 15000 });
    if (!response.ok()) throw new Error("HTTP " + response.status());
    return "HTTP " + response.status();
  });

  for (const endpoint of ["/api/me", "/api/bootstrap", "/api/telemetry"]) {
    await check("Unauthenticated API " + endpoint + " is protected", async () => {
      const response = await context.request.get(base + endpoint, { timeout: 15000 });
      if (![401, 403].includes(response.status())) throw new Error("Expected 401/403, received " + response.status());
      return "HTTP " + response.status() + " (unauthenticated request rejected)";
    });
  }

  await check("Public frontend assets remain available", async () => {
    for (const asset of ["/app.js", "/style.css", "/manifest.webmanifest"]) {
      const response = await context.request.get(base + asset, { timeout: 15000 });
      if (!response.ok()) throw new Error(asset + " returned HTTP " + response.status());
    }
    return "app.js, style.css, and manifest returned HTTP 200";
  });

  if (failures.length) {
    await login.screenshot({ path: path.join(outDir, "login.png"), fullPage: true }).catch(() => {});
  }
} finally {
  await context.close();
  await browser.close();
}

await fs.writeFile(path.join(outDir, "results.json"), JSON.stringify({ base, results, failures }, null, 2));
console.log("\nBrowser audit summary:", results.filter(item => item.status === "PASS").length, "passed,", failures.length, "failed.");
if (failures.length) process.exitCode = 1;
