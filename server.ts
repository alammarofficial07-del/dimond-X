import express, { type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import {
  InMemoryLockoutTracker,
  isValidAdminUid,
  parseServiceAccountJson,
  verifyPassword,
} from "./authCore.js";

const PORT = Number(process.env.PORT || 7860);
const DEFAULT_ADMIN_UID = "diamondx_primary_admin";

function getConfiguredAdminUid(): string {
  const configured = (process.env.ADMIN_UID || DEFAULT_ADMIN_UID).trim();
  if (!isValidAdminUid(configured)) {
    throw new Error("ADMIN_UID must match ^[a-zA-Z0-9_-]{1,128}$.");
  }
  return configured;
}

function getFirebaseAuthInstance() {
  if (getApps().length === 0) {
    const credentials = parseServiceAccountJson(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "");
    initializeApp({
      credential: cert({
        projectId: credentials.project_id,
        clientEmail: credentials.client_email,
        privateKey: credentials.private_key,
      }),
    });
  }
  return getAuth();
}

function isBackendConfigured(): boolean {
  try {
    const hash = process.env.ADMIN_PASSWORD_HASH || "";
    if (!hash.startsWith("scrypt$")) {
      return false;
    }
    parseServiceAccountJson(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "");
    getConfiguredAdminUid();
    return true;
  } catch {
    return false;
  }
}

const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");

app.use(helmet());
app.use(express.json({ limit: "16kb" }));

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many login attempts. Please try again later." },
});

const lockoutTracker = new InMemoryLockoutTracker(5, 15 * 60 * 1000);

app.get("/health", (_req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  res.status(200).json({
    status: "ok",
    service: "diamond-x-remote-auth",
    configured: isBackendConfigured(),
  });
});

app.post("/admin/login", loginLimiter, async (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");

  const expectedHash = process.env.ADMIN_PASSWORD_HASH || "";
  if (!isBackendConfigured()) {
    res.status(503).json({ error: "Auth backend is not configured yet." });
    return;
  }

  const clientKey = req.ip || "unknown";
  const blockState = lockoutTracker.checkBlocked(clientKey);
  if (blockState.blocked) {
    res.setHeader("Retry-After", String(blockState.retryAfterSeconds));
    res.status(429).json({ error: "Too many failed attempts. Try again later." });
    return;
  }

  const body = req.body as { password?: unknown } | undefined;
  const password = typeof body?.password === "string" ? body.password : "";

  if (!password || password.length > 256) {
    lockoutTracker.recordFailure(clientKey);
    res.status(401).json({ error: "Invalid credentials." });
    return;
  }

  const isMatch = await verifyPassword(password, expectedHash);
  if (!isMatch) {
    const updatedBlock = lockoutTracker.recordFailure(clientKey);
    if (updatedBlock.blocked) {
      res.setHeader("Retry-After", String(updatedBlock.retryAfterSeconds));
      res.status(429).json({ error: "Too many failed attempts. Try again later." });
      return;
    }
    res.status(401).json({ error: "Invalid credentials." });
    return;
  }

  lockoutTracker.reset(clientKey);

  try {
    const auth = getFirebaseAuthInstance();
    const adminUid = getConfiguredAdminUid();
    const customToken = await auth.createCustomToken(adminUid, {
      admin: true,
      role: "admin",
    });

    res.status(200).json({
      customToken,
      expiresInSeconds: 3600,
    });
  } catch {
    res.status(500).json({ error: "Unable to issue admin session token." });
  }
});

app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: "Not found." });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`DIAMOND X REMOTE auth backend listening on 0.0.0.0:${PORT}`);
});
