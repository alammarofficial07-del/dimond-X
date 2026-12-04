---
title: DIAMOND X REMOTE Auth
emoji: 🔐
colorFrom: indigo
colorTo: cyan
sdk: docker
app_port: 7860
pinned: false
---

# DIAMOND X REMOTE — Zero-Budget Admin Auth Backend

This lightweight **Node.js + TypeScript** microservice runs on **Hugging Face Spaces (Docker SDK)** for **$0 / month** (no credit card or Google Cloud Billing required).

It verifies a single administrator password using salted **`scrypt`** hashing (`crypto.timingSafeEqual`) with brute-force rate limiting and issues a short-lived **Firebase Custom Token** containing `{ admin: true }` via the **Firebase Admin SDK** (`createCustomToken`).

## Security Properties

- **Zero hardcoded secrets:** No passwords, hashes, private keys, or custom tokens live in this repository or inside the Android APK.
- **Salted `scrypt` + constant-time comparison:** Password verification uses `node:crypto` `scrypt` (`N=16384, r=8, p=1`) and `timingSafeEqual`.
- **Anti-brute-force protection:** Express rate limiting (`10` requests per `15` minutes per IP) plus progressive in-memory lockout (`5` failures -> `15` minute block).
- **Minimal HTTP surface:** Only `GET /health` and `POST /admin/login`, protected by `helmet` and a `16kb` JSON payload cap.

## Required Environment Secrets (Hugging Face Space -> Settings -> Variables and secrets)

1. **`ADMIN_PASSWORD_HASH`** *(Secret)*  
   Generate locally with:
   ```bash
   node scripts/hash-password.mjs
   ```
   Copy the resulting `scrypt$...` string into Space Secrets.

2. **`FIREBASE_SERVICE_ACCOUNT_JSON`** *(Secret)*  
   From **Firebase Console -> Project Settings -> Service Accounts -> Generate new private key**. Paste the entire JSON contents as a single secret value.

3. **`ADMIN_UID`** *(Optional Variable, defaults to `diamondx_primary_admin`)*  
   Stable Firebase Auth UID assigned to the custom token admin session (`^[a-zA-Z0-9_-]{1,128}$`).

4. **`PORT`** *(Optional, defaults to `7860` for Hugging Face Spaces Docker SDK)*

## Free-Tier Notes

- **Hugging Face Spaces (`cpu-basic`):** Free tier does not require a credit card, but inactive Spaces automatically sleep and can take ~15–60 seconds to wake up on the next request.
- **Firebase Spark Plan:** Firebase Custom Tokens (`createCustomToken` / `signInWithCustomToken`) and Anonymous Authentication (`signInAnonymously`) are free on the Spark plan (subject to Firebase Authentication MAU limits) without upgrading to Blaze.
