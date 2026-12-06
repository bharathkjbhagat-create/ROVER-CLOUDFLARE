// ONNX runtime layer tests: provider selection, WebGPU -> WASM fallback (at session creation AND at run time),
// licence gate and SHA-256 integrity of model files. Uses a stubbed ORT; no browser, no real model.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { esm } = require("./arcface_loader.js");

const sha = (buf) => crypto.createHash("sha256").update(Buffer.from(buf)).digest("hex");
function fakeFetch(routes) {
  return async (url) => {
    const r = routes[url];
    if (!r) return { ok: false, status: 404 };
    return { ok: true, status: 200, json: async () => r.json, arrayBuffer: async () => r.bytes.buffer.slice(r.bytes.byteOffset, r.bytes.byteOffset + r.bytes.byteLength) };
  };
}
const CFG = { ort: { providers: ["webgpu", "wasm"] }, manifestUrl: "/m.json", modelBase: "/models/" };

test("provider order: WebGPU only where the browser exposes it, WASM always last", async () => {
  const { providerOrder } = await esm("face-ai-runtime.js");
  assert.deepEqual(providerOrder(CFG, true), ["webgpu", "wasm"]);
  assert.deepEqual(providerOrder(CFG, false), ["wasm"]);
});

test("ModelRunner falls back to WASM when WebGPU cannot create a session", async () => {
  const { ModelRunner } = await esm("face-ai-runtime.js");
  const ort = { InferenceSession: { async create(buf, o) { if (o.executionProviders[0] === "webgpu") throw new Error("no webgpu"); return { inputNames: ["x"], outputNames: ["y"], run: async () => ({ y: 1 }) }; } } };
  const r = await new ModelRunner(ort, new Uint8Array(4), ["webgpu", "wasm"], "m").open();
  assert.equal(r.provider, "wasm"); assert.deepEqual(await r.run({}), { y: 1 });
});

test("ModelRunner recovers when the WebGPU session fails at RUN time (device quirk degrades speed, not correctness)", async () => {
  const { ModelRunner } = await esm("face-ai-runtime.js");
  const ort = { InferenceSession: { async create(buf, o) {
    const gpu = o.executionProviders[0] === "webgpu";
    return { inputNames: ["x"], outputNames: ["y"], run: async () => { if (gpu) throw new Error("kernel missing"); return { y: 42 }; } };
  } } };
  const r = await new ModelRunner(ort, new Uint8Array(4), ["webgpu", "wasm"], "m").open();
  assert.equal(r.provider, "webgpu");
  assert.deepEqual(await r.run({}), { y: 42 });
  assert.equal(r.provider, "wasm"); assert.equal(r.fallbackUsed, true);
  const only = { InferenceSession: { create: async () => ({ inputNames: ["x"], outputNames: ["y"], run: async () => { throw new Error("boom"); } }) } };
  const last = await new ModelRunner(only, new Uint8Array(4), ["wasm"], "m").open();
  await assert.rejects(() => last.run({}), /boom/);               // no provider left: the error surfaces (never swallowed)
  await assert.rejects(() => new ModelRunner({ InferenceSession: { create: async () => { throw new Error("x"); } } }, new Uint8Array(1), ["wasm"], "m").open(), /session_failed/);
});

test("manifest: missing => manifest_missing; licence not acknowledged => license_not_acknowledged", async () => {
  const { fetchManifest } = await esm("face-ai-runtime.js");
  global.fetch = fakeFetch({});
  await assert.rejects(() => fetchManifest(CFG), /manifest_missing/);
  // offline / server error = TRANSIENT (the bridge retries); a 404 above = the models are not deployed (permanent)
  global.fetch = async () => { throw new Error("offline"); };
  await assert.rejects(() => fetchManifest(CFG), /manifest_unreachable/);
  global.fetch = async () => ({ ok: false, status: 503 });
  await assert.rejects(() => fetchManifest(CFG), /manifest_unreachable/);
  global.fetch = fakeFetch({ "/m.json": { json: { licenseAcknowledged: false, files: {} } } });
  await assert.rejects(() => fetchManifest(CFG), /license_not_acknowledged/);
  global.fetch = fakeFetch({ "/m.json": { json: { licenseAcknowledged: true, files: {} } } });
  assert.equal((await fetchManifest(CFG)).licenseAcknowledged, true);
});

test("model files must match the manifest SHA-256 (tamper / truncation is refused)", async () => {
  const { fetchVerifiedModel } = await esm("face-ai-runtime.js");
  const bytes = Uint8Array.from({ length: 2000 }, (_, i) => i % 251), manifest = { files: { "a.onnx": { sha256: sha(bytes) }, "b.onnx": { sha256: "0".repeat(64) }, "c.onnx": {} } };
  global.fetch = fakeFetch({ "/models/a.onnx": { bytes }, "/models/b.onnx": { bytes }, "/models/c.onnx": { bytes } });
  assert.equal((await fetchVerifiedModel(CFG, manifest, "a.onnx")).byteLength, 2000);
  await assert.rejects(() => fetchVerifiedModel(CFG, manifest, "b.onnx"), /model_integrity_failed:b.onnx/);
  await assert.rejects(() => fetchVerifiedModel(CFG, manifest, "c.onnx"), /model_integrity_failed:c.onnx/);   // no hash recorded: refuse
  await assert.rejects(() => fetchVerifiedModel(CFG, manifest, "zzz.onnx"), /manifest_incomplete/);
  const truncated = bytes.slice(0, 1999);
  global.fetch = fakeFetch({ "/models/a.onnx": { bytes: truncated } });
  await assert.rejects(() => fetchVerifiedModel(CFG, manifest, "a.onnx"), /model_integrity_failed/);
  global.fetch = fakeFetch({});
  await assert.rejects(() => fetchVerifiedModel(CFG, manifest, "a.onnx"), /model_missing/);
});

test("network interruption while downloading a model is a TRANSIENT code, distinct from a missing or tampered model", async () => {
  const { fetchVerifiedModel } = await esm("face-ai-runtime.js");
  const bytes = Uint8Array.from({ length: 2000 }, (_, i) => i % 251), manifest = { files: { "a.onnx": { sha256: sha(bytes) } } };
  global.fetch = async () => { throw new TypeError("Failed to fetch"); };
  await assert.rejects(() => fetchVerifiedModel(CFG, manifest, "a.onnx"), /model_unreachable:a.onnx/);
  global.fetch = async () => ({ ok: false, status: 502 });
  await assert.rejects(() => fetchVerifiedModel(CFG, manifest, "a.onnx"), /model_unreachable:a.onnx/);
  global.fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => { throw new TypeError("network error"); } });   // connection dropped mid-body
  await assert.rejects(() => fetchVerifiedModel(CFG, manifest, "a.onnx"), /model_unreachable:a.onnx/);
  global.fetch = fakeFetch({});
  await assert.rejects(() => fetchVerifiedModel(CFG, manifest, "a.onnx"), /model_missing:a.onnx/);   // 404: permanent
});

test("insecure context (plain http) is reported as insecure_context, not as a TypeError", async () => {
  const rt = await esm("face-ai-runtime.js");
  const saved = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  Object.defineProperty(globalThis, "crypto", { value: undefined, configurable: true });
  try { await assert.rejects(() => rt.sha256Hex(new Uint8Array(4)), /insecure_context/); }
  finally { if (saved) Object.defineProperty(globalThis, "crypto", saved); else delete globalThis.crypto; }
  globalThis.self = { isSecureContext: false };
  try { await assert.rejects(() => rt.initRuntime(CFG, ["a.onnx"]), /insecure_context/); }
  finally { delete globalThis.self; }
});

test("initRuntime reports model-loading time per phase (performance test input)", async () => {
  const { initRuntime } = await esm("face-ai-runtime.js");
  const bytes = Uint8Array.from({ length: 2000 }, (_, i) => i % 251);
  const manifest = { version: "t", licenseAcknowledged: true, files: { "a.onnx": { sha256: sha(bytes) } } };
  global.fetch = fakeFetch({ "/m.json": { json: manifest }, "/models/a.onnx": { bytes } });
  const cfg = { ...CFG, ort: { providers: ["wasm"], base: "data:text/javascript,", module: "export const env={wasm:{}};export const InferenceSession={create:async()=>({inputNames:['x'],outputNames:['y']})};export class Tensor{}" } };
  globalThis.self = { crossOriginIsolated: false, isSecureContext: true };   // loadOrt expects a worker-like global
  let rt;
  try { rt = await initRuntime(cfg, ["a.onnx"]); } finally { delete globalThis.self; }
  for (const k of ["ortMs", "fetchMs", "sessionMs", "totalMs"]) assert.ok(rt.timing[k] >= 0 && Number.isFinite(rt.timing[k]), k);
  assert.ok(rt.timing.totalMs >= rt.timing.fetchMs);
});
