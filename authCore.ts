import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";

const SCRYPT_KEY_LENGTH = 64;
const SCRYPT_DEFAULT_N = 16384;
const SCRYPT_DEFAULT_R = 8;
const SCRYPT_DEFAULT_P = 1;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 256;

function scryptAsync(
  password: string,
  salt: Buffer,
  keyLen: number,
  options: { N: number; r: number; p: number; maxmem: number }
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, keyLen, options, (err, derivedKey) => {
      if (err) {
        reject(err);
      } else {
        resolve(derivedKey);
      }
    });
  });
}

function isPowerOfTwo(value: number): boolean {
  return value > 0 && (value & (value - 1)) === 0;
}

export async function hashPassword(password: string): Promise<string> {
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
    throw new Error(`Password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`);
  }

  const salt = randomBytes(16);
  const derivedKey = await scryptAsync(password, salt, SCRYPT_KEY_LENGTH, {
    N: SCRYPT_DEFAULT_N,
    r: SCRYPT_DEFAULT_R,
    p: SCRYPT_DEFAULT_P,
    maxmem: 64 * 1024 * 1024,
  });

  return `scrypt$${SCRYPT_DEFAULT_N}$${SCRYPT_DEFAULT_R}$${SCRYPT_DEFAULT_P}$${salt.toString("hex")}$${derivedKey.toString("hex")}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (
    typeof password !== "string" ||
    password.length === 0 ||
    password.length > MAX_PASSWORD_LENGTH ||
    typeof storedHash !== "string"
  ) {
    return false;
  }

  const parts = storedHash.trim().split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") {
    return false;
  }

  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const saltHex = parts[4];
  const expectedHex = parts[5];

  if (
    !Number.isInteger(N) ||
    !isPowerOfTwo(N) ||
    N < 4096 ||
    N > 131072 ||
    !Number.isInteger(r) ||
    r < 1 ||
    r > 32 ||
    !Number.isInteger(p) ||
    p < 1 ||
    p > 16 ||
    !/^[0-9a-fA-F]{32,128}$/.test(saltHex) ||
    !/^[0-9a-fA-F]{64,256}$/.test(expectedHex) ||
    expectedHex.length % 2 !== 0
  ) {
    return false;
  }

  try {
    const salt = Buffer.from(saltHex, "hex");
    const expectedBuffer = Buffer.from(expectedHex, "hex");
    const derived = await scryptAsync(password, salt, expectedBuffer.length, {
      N,
      r,
      p,
      maxmem: 128 * 1024 * 1024,
    });

    if (derived.length !== expectedBuffer.length) {
      return false;
    }
    return timingSafeEqual(derived, expectedBuffer);
  } catch {
    return false;
  }
}

export interface ServiceAccountCredentials {
  project_id: string;
  client_email: string;
  private_key: string;
}

export function parseServiceAccountJson(rawJson: string): ServiceAccountCredentials {
  if (typeof rawJson !== "string" || rawJson.trim().length === 0) {
    throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is missing.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON.");
  }

  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON must be a JSON object.");
  }

  const record = parsed as Record<string, unknown>;
  const projectId = record.project_id;
  const clientEmail = record.client_email;
  const privateKey = record.private_key;

  if (
    typeof projectId !== "string" ||
    projectId.trim().length === 0 ||
    typeof clientEmail !== "string" ||
    !clientEmail.includes("@") ||
    typeof privateKey !== "string" ||
    !privateKey.includes("BEGIN PRIVATE KEY")
  ) {
    throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is missing required service account fields.");
  }

  return {
    project_id: projectId,
    client_email: clientEmail,
    private_key: privateKey.replace(/\\n/g, "\n"),
  };
}

export function isValidAdminUid(uid: string): boolean {
  return typeof uid === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(uid);
}

interface FailureRecord {
  count: number;
  lockedUntilMs: number;
  lastAttemptMs: number;
}

export class InMemoryLockoutTracker {
  private readonly maxFailures: number;
  private readonly lockoutDurationMs: number;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, FailureRecord>();

  constructor(maxFailures = 5, lockoutDurationMs = 15 * 60 * 1000, maxEntries = 2000) {
    this.maxFailures = maxFailures;
    this.lockoutDurationMs = lockoutDurationMs;
    this.maxEntries = maxEntries;
  }

  checkBlocked(key: string, nowMs = Date.now()): { blocked: boolean; retryAfterSeconds: number } {
    const entry = this.entries.get(key);
    if (!entry) {
      return { blocked: false, retryAfterSeconds: 0 };
    }
    if (entry.lockedUntilMs > nowMs) {
      return {
        blocked: true,
        retryAfterSeconds: Math.max(1, Math.ceil((entry.lockedUntilMs - nowMs) / 1000)),
      };
    }
    return { blocked: false, retryAfterSeconds: 0 };
  }

  recordFailure(key: string, nowMs = Date.now()): { blocked: boolean; retryAfterSeconds: number } {
    this.evictIfNeeded(nowMs);
    const current = this.entries.get(key);
    const baseCount = current && current.lockedUntilMs <= nowMs && nowMs - current.lastAttemptMs <= this.lockoutDurationMs
      ? current.count
      : 0;
    const nextCount = baseCount + 1;
    const lockedUntilMs = nextCount >= this.maxFailures ? nowMs + this.lockoutDurationMs : 0;

    this.entries.set(key, {
      count: nextCount,
      lockedUntilMs,
      lastAttemptMs: nowMs,
    });

    return {
      blocked: lockedUntilMs > nowMs,
      retryAfterSeconds: lockedUntilMs > nowMs ? Math.ceil(this.lockoutDurationMs / 1000) : 0,
    };
  }

  reset(key: string): void {
    this.entries.delete(key);
  }

  private evictIfNeeded(nowMs: number): void {
    if (this.entries.size < this.maxEntries) {
      return;
    }
    for (const [k, v] of this.entries.entries()) {
      if (nowMs - v.lastAttemptMs > this.lockoutDurationMs && v.lockedUntilMs <= nowMs) {
        this.entries.delete(k);
      }
    }
    if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
  }
}
