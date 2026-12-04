import { test } from "node:test";
import assert from "node:assert/strict";
import {
  InMemoryLockoutTracker,
  hashPassword,
  isValidAdminUid,
  parseServiceAccountJson,
  verifyPassword,
} from "../src/authCore.ts";

test("hashPassword and verifyPassword support valid password and reject wrong password", async () => {
  const hash = await hashPassword("DiamondXStrongPass#2026");
  assert.ok(hash.startsWith("scrypt$16384$8$1$"));

  assert.equal(await verifyPassword("DiamondXStrongPass#2026", hash), true);
  assert.equal(await verifyPassword("WrongPassword123", hash), false);
  assert.equal(await verifyPassword("", hash), false);
});

test("hashPassword enforces minimum password length", async () => {
  await assert.rejects(() => hashPassword("short"), /between 8 and 256/);
});

test("verifyPassword rejects malformed or tampered hashes safely", async () => {
  assert.equal(await verifyPassword("DiamondXStrongPass#2026", "plaintext$123"), false);
  assert.equal(await verifyPassword("DiamondXStrongPass#2026", "scrypt$1024$8$1$aaaa$bbbb"), false);
  assert.equal(await verifyPassword("DiamondXStrongPass#2026", "scrypt$16384$8$1$not_hex$also_not_hex"), false);
});

test("InMemoryLockoutTracker locks after 5 failures and resets on success", () => {
  const tracker = new InMemoryLockoutTracker(5, 60_000);
  const start = 1_000_000;

  for (let i = 0; i < 4; i++) {
    const res = tracker.recordFailure("1.2.3.4", start + i * 1000);
    assert.equal(res.blocked, false);
  }

  const fifth = tracker.recordFailure("1.2.3.4", start + 4000);
  assert.equal(fifth.blocked, true);
  assert.ok(fifth.retryAfterSeconds > 0);

  const checked = tracker.checkBlocked("1.2.3.4", start + 10_000);
  assert.equal(checked.blocked, true);

  // Unblocked after lockout window expires
  const afterWindow = tracker.checkBlocked("1.2.3.4", start + 70_000);
  assert.equal(afterWindow.blocked, false);

  // Reset clears state
  tracker.recordFailure("5.6.7.8", start);
  tracker.reset("5.6.7.8");
  assert.equal(tracker.checkBlocked("5.6.7.8", start + 1000).blocked, false);
});

test("parseServiceAccountJson validates required fields and unescapes private key newlines", () => {
  const sample = JSON.stringify({
    project_id: "gen-lang-client-0523870676",
    client_email: "firebase-adminsdk@gen-lang-client-0523870676.iam.gserviceaccount.com",
    private_key: "-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----\\n",
  });

  const creds = parseServiceAccountJson(sample);
  assert.equal(creds.project_id, "gen-lang-client-0523870676");
  assert.ok(creds.private_key.includes("\nabc\n"));

  assert.throws(() => parseServiceAccountJson("{}"), /missing required/);
  assert.throws(() => parseServiceAccountJson("not-json"), /not valid JSON/);
});

test("isValidAdminUid accepts safe IDs and rejects invalid ones", () => {
  assert.equal(isValidAdminUid("diamondx_primary_admin"), true);
  assert.equal(isValidAdminUid("admin-01"), true);
  assert.equal(isValidAdminUid("../bad"), false);
  assert.equal(isValidAdminUid(""), false);
});
