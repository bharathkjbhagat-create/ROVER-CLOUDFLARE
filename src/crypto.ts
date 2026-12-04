import crypto from "node:crypto";

export const BIOMETRIC_CIPHER_PREFIX = "a256gcm.v1.";
export const MIN_FACE_KEY_CHARS = 32;
const PBKDF2_ITERATIONS = 600_000;

export class BiometricCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BiometricCryptoError";
  }
}

export function safeEqual(a: string | undefined | null, b: string | undefined | null): boolean {
  try {
    const bufA = Buffer.from(String(a ?? ""), "utf8");
    const bufB = Buffer.from(String(b ?? ""), "utf8");
    if (bufA.length !== bufB.length) {
      // Perform constant-time compare against self to avoid early-return timing leak
      crypto.timingSafeEqual(bufA, bufA);
      return false;
    }
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

export function pbkdf2Sha256(password: string, salt: string, iterations: number): string {
  return crypto
    .pbkdf2Sync(String(password), String(salt), Math.floor(iterations), 32, "sha256")
    .toString("hex");
}

export function generatePasswordHash(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const digest = pbkdf2Sha256(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2:sha256:${PBKDF2_ITERATIONS}$${salt}$${digest}`;
}

export function checkPasswordHash(pwhash: string | undefined | null, password: string): boolean {
  if (!pwhash) return false;
  try {
    const raw = String(pwhash);
    const firstDollar = raw.indexOf("$");
    if (firstDollar === -1) return false;
    const secondDollar = raw.indexOf("$", firstDollar + 1);
    if (secondDollar === -1) return false;

    const method = raw.slice(0, firstDollar);
    const salt = raw.slice(firstDollar + 1, secondDollar);
    const expected = raw.slice(secondDollar + 1);

    if (method === "disabled") return false;
    if (method.startsWith("pbkdf2:sha256:")) {
      const iterStr = method.slice("pbkdf2:sha256:".length);
      const iterations = Number.parseInt(iterStr, 10);
      if (!Number.isFinite(iterations) || iterations < 1 || iterations > 2_000_000) {
        return false;
      }
      const actual = pbkdf2Sha256(password, salt, iterations);
      return safeEqual(actual, expected);
    }
    if (method.startsWith("scrypt:")) {
      const params = method.split(":");
      const n = Number.parseInt(params[1] || "32768", 10);
      const r = Number.parseInt(params[2] || "8", 10);
      const p = Number.parseInt(params[3] || "1", 10);
      if (!Number.isFinite(n) || !Number.isFinite(r) || !Number.isFinite(p)) return false;
      const actual = crypto
        .scryptSync(String(password), salt, 64, { N: n, r, p, maxmem: 128 * n * r * 2 })
        .toString("hex");
      return safeEqual(actual, expected);
    }
    return false;
  } catch {
    return false;
  }
}

export function keyIsValid(secret: string | undefined | null): boolean {
  return typeof secret === "string" && secret.trim().length >= MIN_FACE_KEY_CHARS;
}

function deriveAesKey(secret: string): Buffer {
  if (!keyIsValid(secret)) {
    throw new BiometricCryptoError("biometric_key_not_configured");
  }
  return crypto.createHash("sha256").update(secret.trim(), "utf8").digest();
}

export function encryptBiometricBytes(
  secret: string,
  plaintext: Buffer,
  associatedData: string
): string {
  const key = deriveAesKey(secret);
  const nonce = crypto.randomBytes(12);
  const aad = Buffer.from(associatedData, "utf8");
  try {
    const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(aad);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const packed = Buffer.concat([nonce, encrypted, tag]);
    return BIOMETRIC_CIPHER_PREFIX + packed.toString("base64url");
  } catch (err) {
    throw new BiometricCryptoError(
      err instanceof Error ? err.message : "biometric_encryption_failed"
    );
  }
}

export function decryptBiometricBytes(
  secret: string,
  envelope: unknown,
  associatedData: string
): Buffer {
  const key = deriveAesKey(secret);
  if (typeof envelope !== "string" || !envelope.startsWith(BIOMETRIC_CIPHER_PREFIX)) {
    throw new BiometricCryptoError("biometric_ciphertext_invalid");
  }
  let packed: Buffer;
  try {
    const b64 = envelope.slice(BIOMETRIC_CIPHER_PREFIX.length);
    packed = Buffer.from(b64, "base64url");
  } catch {
    throw new BiometricCryptoError("biometric_ciphertext_invalid");
  }
  if (packed.length < 12 + 16) {
    throw new BiometricCryptoError("biometric_ciphertext_invalid");
  }
  const nonce = packed.subarray(0, 12);
  const tag = packed.subarray(packed.length - 16);
  const ciphertext = packed.subarray(12, packed.length - 16);
  const aad = Buffer.from(associatedData, "utf8");
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new BiometricCryptoError("biometric_ciphertext_invalid");
  }
}

export function signSessionPayload(payload: Record<string, unknown>, secret: string): string {
  const data = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(data).digest("base64url");
  return `${data}.${sig}`;
}

export function verifySessionToken<T extends Record<string, unknown>>(
  token: string | undefined | null,
  secret: string,
  maxAgeSeconds: number
): T | null {
  if (!token || typeof token !== "string" || !secret) return null;
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const data = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expectedSig = crypto.createHmac("sha256", secret).update(data).digest("base64url");
  if (!safeEqual(sig, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(data, "base64url").toString("utf8")) as T & {
      _iat?: number;
    };
    if (!parsed || typeof parsed !== "object") return null;
    const now = Math.floor(Date.now() / 1000);
    if (typeof parsed._iat !== "number" || now - parsed._iat > maxAgeSeconds) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}
