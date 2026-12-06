// ONNX Runtime Web integration: manifest + licence gate, SHA-256 verified model download, WebGPU -> WASM selection.
// Runs inside the worker. Every failure is a coded Error (manifest_missing, license_not_acknowledged,
// model_integrity_failed:<file>, ...) so callers can tell "AI unavailable" apart from "no face / unknown person".
// Codes that mean "the network or server hiccuped" (manifest_unreachable, model_unreachable:<file>, ort_load_failed)
// are retried by the bridge with back-off; configuration/integrity/licence codes are permanent and never retried.

export const sha256Hex = async (buf) => {
  // crypto.subtle only exists in secure contexts (HTTPS / localhost). Say so instead of failing with a TypeError.
  if (typeof crypto === 'undefined' || !crypto.subtle) throw new Error('insecure_context');
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map((b) => b.toString(16).padStart(2, '0')).join('');
};

export function webgpuAvailable() {
  return typeof navigator !== 'undefined' && !!navigator.gpu;
}

// Providers to try, in order. WebGPU is only attempted where the browser exposes it.
export function providerOrder(cfg, gpu = webgpuAvailable()) {
  return cfg.ort.providers.filter((p) => p !== 'webgpu' || gpu);
}

export async function loadOrt(cfg) {
  const { base, module, moduleSha256 } = cfg.ort;
  let ort;
  if (moduleSha256) {
    const res = await fetch(base + module, { cache: 'force-cache' });
    if (!res.ok) throw new Error('ort_load_failed');
    const buf = await res.arrayBuffer();
    if ((await sha256Hex(buf)) !== moduleSha256) throw new Error('ort_integrity_failed');
    const url = URL.createObjectURL(new Blob([buf], { type: 'text/javascript' }));
    try { ort = await import(url); } finally { URL.revokeObjectURL(url); }
  } else {
    try { ort = await import(base + module); } catch (e) { throw new Error('ort_load_failed'); }
  }
  ort.env.wasm.wasmPaths = base;
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
  return ort;
}

export async function fetchManifest(cfg) {
  let res;
  try { res = await fetch(cfg.manifestUrl, { cache: 'no-cache' }); } catch (e) { throw new Error('manifest_unreachable'); } // offline / DNS / reset: transient
  if (res.status >= 500) throw new Error('manifest_unreachable'); // server error: transient
  if (!res.ok) throw new Error('manifest_missing');                // 404 etc.: the models are not deployed (permanent)
  const manifest = await res.json();
  // Licence gate: the operator must explicitly confirm they hold the rights to deploy these weights.
  if (manifest.licenseAcknowledged !== true) throw new Error('license_not_acknowledged');
  return manifest;
}

export async function fetchVerifiedModel(cfg, manifest, file) {
  const entry = manifest.files && manifest.files[file];
  if (!entry) throw new Error('manifest_incomplete:' + file);
  let res, buf;
  try { res = await fetch(cfg.modelBase + file, { cache: 'force-cache' }); } catch (e) { throw new Error('model_unreachable:' + file); }
  if (res.status >= 500) throw new Error('model_unreachable:' + file);
  if (!res.ok) throw new Error('model_missing:' + file);
  try { buf = await res.arrayBuffer(); } catch (e) { throw new Error('model_unreachable:' + file); } // connection dropped mid-download
  if (!entry.sha256 || (await sha256Hex(buf)) !== entry.sha256) throw new Error('model_integrity_failed:' + file);
  return buf;
}

// One ONNX model. If the preferred provider fails at run time (e.g. a WebGPU kernel is missing), the session is
// rebuilt on the next provider and the call is retried once, so a device quirk degrades speed, not correctness.
export class ModelRunner {
  constructor(ort, buffer, providers, name) {
    this.ort = ort; this.buffer = buffer; this.providers = providers.slice(); this.name = name;
    this.session = null; this.provider = null; this.fallbackUsed = false;
  }

  async open(startIndex = 0) {
    let last;
    for (let i = startIndex; i < this.providers.length; i++) {
      try {
        this.session = await this.ort.InferenceSession.create(this.buffer, { executionProviders: [this.providers[i]], graphOptimizationLevel: 'all' });
        this.provider = this.providers[i]; this.index = i;
        return this;
      } catch (e) { last = e; }
    }
    throw new Error('session_failed:' + this.name + ':' + String((last && last.message) || last));
  }

  get inputName() { return this.session.inputNames[0]; }
  get outputNames() { return this.session.outputNames; }

  async run(feeds) {
    try {
      return await this.session.run(feeds);
    } catch (err) {
      if (this.index + 1 >= this.providers.length) throw err;
      await this.open(this.index + 1); // next provider (WASM)
      this.fallbackUsed = true;
      return this.session.run(feeds);
    }
  }
}

// Load the runtime + every required model; optional models that are absent from the manifest are skipped.
// Returns timing {ortMs, fetchMs, sessionMs, totalMs} so model-loading time can be measured per device.
export async function initRuntime(cfg, required, optional = []) {
  if (typeof self !== 'undefined' && self.isSecureContext === false) throw new Error('insecure_context');
  const t0 = now();
  const manifest = await fetchManifest(cfg);
  for (const f of required) if (!manifest.files || !manifest.files[f]) throw new Error('manifest_incomplete');
  const ort = await loadOrt(cfg);
  const t1 = now();
  const providers = providerOrder(cfg);
  const wanted = [...required, ...optional.filter((f) => manifest.files && manifest.files[f])];
  const buffers = await Promise.all(wanted.map((f) => fetchVerifiedModel(cfg, manifest, f)));
  const t2 = now();
  const runners = {};
  for (let i = 0; i < wanted.length; i++) {
    try {
      runners[wanted[i]] = await new ModelRunner(ort, buffers[i], providers, wanted[i]).open();
    } catch (e) {
      if (required.includes(wanted[i])) throw e; // an optional model that cannot start is simply disabled
    }
  }
  const t3 = now();
  return { ort, manifest, runners, timing: { ortMs: t1 - t0, fetchMs: t2 - t1, sessionMs: t3 - t2, totalMs: t3 - t0 } };
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
