const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require("@firebase/rules-unit-testing");
const { test, before, after, beforeEach } = require("node:test");
const fs = require("node:fs");

let testEnv;
const PROJECT_ID = process.env.GCP_PROJECT || "demo-no-project";
const CLIENT_UID = "client_user_123";
const OTHER_CLIENT_UID = "other_user_999";
const ADMIN_UID = "admin_user_456";
const ADMIN_EMAIL = "alammarofficial07@gmail.com";
const DEVICE_ID = "DXR-4829-7315";
const SESSION_ID = "sess_001";
const SESSION_TOKEN = "tok_9f8e7d6c5b4a3210fedcba9876543210";

const [emulatorHost, emulatorPortStr] = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8085").split(":");
const emulatorPort = parseInt(emulatorPortStr, 10);

function pastDate(msOffset = 2000) {
  return new Date(Date.now() - msOffset);
}

function futureDate(msOffset = 30 * 60 * 1000) {
  return new Date(Date.now() + msOffset);
}

before(async () => {
  const rules = fs.readFileSync("./firestore.rules", "utf8");
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules,
      host: emulatorHost,
      port: emulatorPort,
    },
  });
});

after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

beforeEach(async () => {
  if (testEnv) {
    await testEnv.clearFirestore();
  }
});

async function seedAdminDoc(uid = ADMIN_UID) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await ctx.firestore().collection("admins").doc(uid).set({
      uid,
      role: "admin",
      active: true,
      createdAt: pastDate(5000),
    });
  });
}

async function seedDevice(uid = CLIENT_UID, deviceId = DEVICE_ID) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const now = pastDate(5000);
    await ctx.firestore().collection("devices").doc(deviceId).set({
      deviceId,
      ownerUid: uid,
      ownerName: "Client User",
      deviceModel: "Google Pixel 8",
      androidVersion: "15",
      screenWidth: 1080,
      screenHeight: 2400,
      online: true,
      screenCaptureReady: true,
      accessibilityReady: true,
      notificationsReady: true,
      lastSeenAt: now,
      createdAt: now,
      updatedAt: now,
    });
  });
}

test("Unauthenticated user cannot read or write any collection", async () => {
  const unauthDb = testEnv.unauthenticatedContext().firestore();
  await assertFails(unauthDb.collection("devices").where("ownerUid", "==", CLIENT_UID).get());
  await assertFails(unauthDb.collection("users").doc(CLIENT_UID).get());
  await assertFails(unauthDb.collection("support_sessions").where("clientUid", "==", CLIENT_UID).get());
});

test("User profile: owner creates client role only; cannot self-escalate to admin; other user blocked", async () => {
  const clientDb = testEnv.authenticatedContext(CLIENT_UID, { email: "client@example.com", email_verified: true }).firestore();
  const otherDb = testEnv.authenticatedContext(OTHER_CLIENT_UID, { email: "other@example.com", email_verified: true }).firestore();
  const now = pastDate();

  // Valid create
  await assertSucceeds(
    clientDb.collection("users").doc(CLIENT_UID).set({
      userId: CLIENT_UID,
      displayName: "Client User",
      email: "client@example.com",
      role: "client",
      createdAt: now,
      updatedAt: now,
    })
  );

  // Reject role escalation on create
  await assertFails(
    otherDb.collection("users").doc(OTHER_CLIENT_UID).set({
      userId: OTHER_CLIENT_UID,
      displayName: "Attacker",
      email: "attacker@example.com",
      role: "admin",
      createdAt: now,
      updatedAt: now,
    })
  );

  // Reject cross-user read or role update
  await assertFails(otherDb.collection("users").doc(CLIENT_UID).get());
  await assertFails(clientDb.collection("users").doc(CLIENT_UID).update({ role: "admin", updatedAt: pastDate(500) }));
});

test("Admin role verification & Email Spoofing protection", async () => {
  const ordinaryDb = testEnv.authenticatedContext(CLIENT_UID, { email: "user@example.com", email_verified: true }).firestore();
  const spoofedAdminDb = testEnv.authenticatedContext("spoof_uid", { email: ADMIN_EMAIL, email_verified: false }).firestore();
  const verifiedAdminDb = testEnv.authenticatedContext(ADMIN_UID, { email: ADMIN_EMAIL, email_verified: true }).firestore();

  // Ordinary user cannot create admin record
  await assertFails(
    ordinaryDb.collection("admins").doc(CLIENT_UID).set({
      uid: CLIENT_UID,
      role: "admin",
      active: true,
      createdAt: pastDate(),
    })
  );

  // Unverified email spoof cannot create admin record
  await assertFails(
    spoofedAdminDb.collection("admins").doc("spoof_uid").set({
      uid: "spoof_uid",
      role: "admin",
      active: true,
      createdAt: pastDate(),
    })
  );

  // Verified bootstrapped admin can create own admin doc
  await assertSucceeds(
    verifiedAdminDb.collection("admins").doc(ADMIN_UID).set({
      uid: ADMIN_UID,
      role: "admin",
      active: true,
      createdAt: pastDate(),
    })
  );

  // Cannot list admins
  await assertFails(verifiedAdminDb.collection("admins").get());
});

test("Devices: client registers own DXR device, queries own devices, cannot read other devices; admin can lookup device", async () => {
  await seedAdminDoc();
  const clientDb = testEnv.authenticatedContext(CLIENT_UID).firestore();
  const otherDb = testEnv.authenticatedContext(OTHER_CLIENT_UID).firestore();
  const adminDb = testEnv.authenticatedContext(ADMIN_UID, { email: ADMIN_EMAIL, email_verified: true }).firestore();
  const now = pastDate(4000);

  await assertSucceeds(
    clientDb.collection("devices").doc(DEVICE_ID).set({
      deviceId: DEVICE_ID,
      ownerUid: CLIENT_UID,
      ownerName: "Client User",
      deviceModel: "Pixel 8",
      androidVersion: "15",
      screenWidth: 1080,
      screenHeight: 2400,
      online: true,
      screenCaptureReady: false,
      accessibilityReady: false,
      notificationsReady: true,
      lastSeenAt: now,
      createdAt: now,
      updatedAt: now,
    })
  );

  // Reject ghost field
  await assertFails(
    clientDb.collection("devices").doc("DXR-9999-8888").set({
      deviceId: "DXR-9999-8888",
      ownerUid: CLIENT_UID,
      ownerName: "Client User",
      deviceModel: "Pixel 8",
      androidVersion: "15",
      screenWidth: 1080,
      screenHeight: 2400,
      online: true,
      screenCaptureReady: false,
      accessibilityReady: false,
      notificationsReady: true,
      lastSeenAt: now,
      createdAt: now,
      updatedAt: now,
      isAdmin: true,
    })
  );

  // Client partial update succeeds
  await assertSucceeds(
    clientDb.collection("devices").doc(DEVICE_ID).update({
      accessibilityReady: true,
      lastSeenAt: pastDate(1000),
      updatedAt: pastDate(1000),
    })
  );

  // Other client cannot read or list
  await assertFails(otherDb.collection("devices").doc(DEVICE_ID).get());
  await assertFails(otherDb.collection("devices").get());

  // Owner filtered query succeeds
  await assertSucceeds(clientDb.collection("devices").where("ownerUid", "==", CLIENT_UID).get());

  // Admin can lookup device by ID and list all devices
  await assertSucceeds(adminDb.collection("devices").doc(DEVICE_ID).get());
  await assertSucceeds(adminDb.collection("devices").get());
});

test("Consent-gated support session lifecycle, anti-bypass, WebRTC signaling, fallback commands, and terminal lock", async () => {
  await seedAdminDoc();
  await seedDevice();

  const clientDb = testEnv.authenticatedContext(CLIENT_UID).firestore();
  const otherDb = testEnv.authenticatedContext(OTHER_CLIENT_UID).firestore();
  const adminDb = testEnv.authenticatedContext(ADMIN_UID, { email: ADMIN_EMAIL, email_verified: true }).firestore();
  const now = pastDate(4000);

  // Ordinary user CANNOT initiate a support session
  await assertFails(
    otherDb.collection("support_sessions").doc("bad_sess").set({
      clientDeviceId: DEVICE_ID,
      clientUid: CLIENT_UID,
      clientDeviceModel: "Pixel 8",
      adminUid: OTHER_CLIENT_UID,
      adminName: "Fake Admin",
      purpose: "Hijack",
      status: "pending",
      sessionToken: SESSION_TOKEN,
      screenWidth: 1080,
      screenHeight: 2400,
      screenRotation: 0,
      connectionQuality: "connecting",
      expiresAt: futureDate(),
      createdAt: now,
      updatedAt: now,
    })
  );

  // Admin creates pending connection request
  await assertSucceeds(
    adminDb.collection("support_sessions").doc(SESSION_ID).set({
      clientDeviceId: DEVICE_ID,
      clientUid: CLIENT_UID,
      clientDeviceModel: "Pixel 8",
      adminUid: ADMIN_UID,
      adminName: "Support Admin",
      purpose: "Wi-Fi & app troubleshooting",
      status: "pending",
      sessionToken: SESSION_TOKEN,
      screenWidth: 1080,
      screenHeight: 2400,
      screenRotation: 0,
      connectionQuality: "connecting",
      expiresAt: futureDate(),
      createdAt: now,
      updatedAt: now,
    })
  );

  // Admin CANNOT self-accept the session
  await assertFails(
    adminDb.collection("support_sessions").doc(SESSION_ID).update({
      status: "accepted",
      updatedAt: pastDate(2000),
    })
  );

  // Client accepts the request
  await assertSucceeds(
    clientDb.collection("support_sessions").doc(SESSION_ID).update({
      status: "accepted",
      updatedAt: pastDate(2000),
    })
  );

  // Client publishes WebRTC offer and becomes active
  await assertSucceeds(
    clientDb.collection("support_sessions").doc(SESSION_ID).update({
      status: "active",
      offerSdp: "v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\n",
      connectionQuality: "good",
      updatedAt: pastDate(1500),
    })
  );

  // Admin publishes WebRTC answer
  await assertSucceeds(
    adminDb.collection("support_sessions").doc(SESSION_ID).update({
      answerSdp: "v=0\r\no=- 456 2 IN IP4 127.0.0.1\r\n",
      connectionQuality: "excellent",
      updatedAt: pastDate(1200),
    })
  );

  // ICE candidates exchange
  await assertSucceeds(
    clientDb.collection("support_sessions").doc(SESSION_ID).collection("ice_candidates").doc("cand_1").set({
      clientUid: CLIENT_UID,
      adminUid: ADMIN_UID,
      senderRole: "client",
      sdpMid: "0",
      sdpMLineIndex: 0,
      candidate: "candidate:1 1 UDP 2122252543 192.168.1.2 50000 typ host",
      createdAt: pastDate(1000),
    })
  );
  await assertSucceeds(
    adminDb.collection("support_sessions").doc(SESSION_ID).collection("ice_candidates").where("adminUid", "==", ADMIN_UID).get()
  );

  // Admin sends fallback control command while active
  await assertSucceeds(
    adminDb.collection("support_sessions").doc(SESSION_ID).collection("control_commands").doc("cmd_1").set({
      clientUid: CLIENT_UID,
      adminUid: ADMIN_UID,
      sessionToken: SESSION_TOKEN,
      actionType: "TAP",
      x1: 0.5,
      y1: 0.5,
      x2: 0.5,
      y2: 0.5,
      durationMs: 50,
      executionStatus: "pending",
      createdAt: pastDate(800),
    })
  );

  // Client marks command executed
  await assertSucceeds(
    clientDb.collection("support_sessions").doc(SESSION_ID).collection("control_commands").doc("cmd_1").update({
      executionStatus: "executed",
    })
  );

  // Client disconnects immediately
  await assertSucceeds(
    clientDb.collection("support_sessions").doc(SESSION_ID).update({
      status: "ended",
      endedBy: "client",
      endReason: "Ended by device owner",
      connectionQuality: "disconnected",
      updatedAt: pastDate(500),
    })
  );

  // Terminal state lock: Admin CANNOT reactivate or modify ended session
  await assertFails(
    adminDb.collection("support_sessions").doc(SESSION_ID).update({
      status: "active",
      updatedAt: pastDate(100),
    })
  );

  // Client and Admin scoped history queries succeed
  await assertSucceeds(clientDb.collection("support_sessions").where("clientUid", "==", CLIENT_UID).get());
  await assertSucceeds(adminDb.collection("support_sessions").where("adminUid", "==", ADMIN_UID).get());
});

test("Custom-token admin ({ admin: true }) access and anti-forging/anti-bypass guarantees", async () => {
  await seedDevice("anon_client_uid_01", "DXR-5555-6666");

  const anonClientDb = testEnv.authenticatedContext("anon_client_uid_01", {
    firebase: { sign_in_provider: "anonymous" },
  }).firestore();
  const customAdminDb = testEnv.authenticatedContext("diamondx_primary_admin", {
    admin: true,
    role: "admin",
  }).firestore();
  const fakeAdminClaimFalseDb = testEnv.authenticatedContext(OTHER_CLIENT_UID, {
    admin: false,
  }).firestore();
  const now = pastDate(4000);

  // Non-admin with { admin: false } cannot list devices or initiate sessions
  await assertFails(fakeAdminClaimFalseDb.collection("devices").get());
  await assertFails(fakeAdminClaimFalseDb.collection("devices").doc("DXR-5555-6666").get());
  await assertFails(
    fakeAdminClaimFalseDb.collection("support_sessions").doc("sess_forged").set({
      clientDeviceId: "DXR-5555-6666",
      clientUid: "anon_client_uid_01",
      clientDeviceModel: "Pixel 8",
      adminUid: OTHER_CLIENT_UID,
      adminName: "Fake Admin",
      purpose: "Unauthorized",
      status: "pending",
      sessionToken: SESSION_TOKEN,
      screenWidth: 1080,
      screenHeight: 2400,
      screenRotation: 0,
      connectionQuality: "connecting",
      expiresAt: futureDate(),
      createdAt: now,
      updatedAt: now,
    })
  );

  // Custom-claim admin can lookup device and create pending support session
  await assertSucceeds(customAdminDb.collection("devices").doc("DXR-5555-6666").get());
  await assertSucceeds(
    customAdminDb.collection("support_sessions").doc("sess_custom_01").set({
      clientDeviceId: "DXR-5555-6666",
      clientUid: "anon_client_uid_01",
      clientDeviceModel: "Pixel 8",
      adminUid: "diamondx_primary_admin",
      adminName: "Primary Admin",
      purpose: "Remote diagnostics",
      status: "pending",
      sessionToken: SESSION_TOKEN,
      screenWidth: 1080,
      screenHeight: 2400,
      screenRotation: 0,
      connectionQuality: "connecting",
      expiresAt: futureDate(),
      createdAt: now,
      updatedAt: now,
    })
  );

  // Custom-claim admin STILL cannot self-accept client consent
  await assertFails(
    customAdminDb.collection("support_sessions").doc("sess_custom_01").update({
      status: "accepted",
      updatedAt: pastDate(1500),
    })
  );

  // Anonymous-style client owner can accept own pending session
  await assertSucceeds(
    anonClientDb.collection("support_sessions").doc("sess_custom_01").update({
      status: "accepted",
      updatedAt: pastDate(1000),
    })
  );
});

