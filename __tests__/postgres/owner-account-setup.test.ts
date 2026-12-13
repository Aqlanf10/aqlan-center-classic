import { vi, afterAll, beforeAll, describe, expect, it } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));

import { afterEach } from "vitest";
import { createIsolatedDatabase, dropPublicSchema, rawPool } from "./_setup";

const dbName = `aqlan_owner_setup_${process.pid}_${Date.now().toString(36)}`;
let dbUrl = "";
const originalDbUrl = process.env.DATABASE_URL;
const originalSkipSeed = process.env.SKIP_SEED;
const originalSecret = process.env.SESSION_SECRET;
const originalSetupToken = process.env.SETUP_TOKEN;
const originalDbEnv = process.env.DATABASE_ENVIRONMENT;
const originalClinicOwner = process.env.CLINIC_OWNER_USER_ID;

const FIRST_ADMIN_SETUP_TOKEN = "FIRST-ADMIN-BOOTSTRAP-TOKEN-DO-NOT-REUSE-2026";
const SYNTHETIC_PASS_OWNER = "SynOwner#Pass2026";
const SYNTHETIC_PASS_ADMIN = "SynAdmin#Pass2026";

let db: typeof import("../../lib/db");
let auth: typeof import("../../lib/auth");
let ownerSetup: typeof import("../../lib/owner-setup");
let numberingRoute: typeof import("../../lib/patient-numbering-owner-route");
let numberingAuthority: typeof import("../../lib/patient-numbering-authority");
let staffAccess: typeof import("../../lib/staff-access-server");
let verifiedOwner: typeof import("../../lib/verified-owner-binding");

let ownerCandidateId = 0;
let regularAdminId = 0;
let ownerOriginalPasswordHash = "";

beforeAll(async () => {
  dbUrl = await createIsolatedDatabase(dbName);
  await dropPublicSchema(dbUrl);
  process.env.DATABASE_URL = dbUrl;
  process.env.TEST_DATABASE_URL = dbUrl;
  process.env.SKIP_SEED = "true";
  process.env.USE_LOCAL_DB = "false";
  process.env.DATABASE_ENVIRONMENT = "staging";
  process.env.SESSION_SECRET = "synthetic-owner-setup-pg18-secret-0123456789";
  process.env.SETUP_TOKEN = FIRST_ADMIN_SETUP_TOKEN;
  delete process.env.CLINIC_OWNER_USER_ID;

  db = await import("../../lib/db");
  auth = await import("../../lib/auth");
  ownerSetup = await import("../../lib/owner-setup");
  numberingRoute = await import("../../lib/patient-numbering-owner-route");
  numberingAuthority = await import("../../lib/patient-numbering-authority");
  staffAccess = await import("../../lib/staff-access-server");
  verifiedOwner = await import("../../lib/verified-owner-binding");

  await db.resetPoolForTesting();
  await db.ensureSchema();

  const pool = rawPool(dbUrl, 4);
  try {
    // Seed a pre-existing synthetic patient file with legacy number P-00051 to prove numbering stability.
    await pool.query("INSERT INTO patients(patient_number, full_name) VALUES('P-00051', 'مريض سابق اصطناعي')");

    const ownerHash = await auth.hashPassword(SYNTHETIC_PASS_OWNER);
    const adminHash = await auth.hashPassword(SYNTHETIC_PASS_ADMIN);
    ownerOriginalPasswordHash = ownerHash;

    // Deliberately create regularAdmin FIRST so its ID is lower than ownerCandidateId,
    // proving account ordering (first admin) never grants ownership.
    const adminRes = await pool.query<{ id: number }>(
      "INSERT INTO users(username, display_name, password_hash, role, is_active) VALUES('syn-regular-admin', 'مدير اصطناعي أول', $1, 'admin', TRUE) RETURNING id",
      [adminHash],
    );
    regularAdminId = adminRes.rows[0]!.id;

    const ownerRes = await pool.query<{ id: number }>(
      "INSERT INTO users(username, display_name, password_hash, role, is_active) VALUES('syn-owner-candidate', 'مالك اصطناعي مرشح', $1, 'admin', TRUE) RETURNING id",
      [ownerHash],
    );
    ownerCandidateId = ownerRes.rows[0]!.id;
  } finally {
    await pool.end();
  }
}, 120_000);

afterEach(() => {
  process.env.DATABASE_ENVIRONMENT = "staging";
  process.env.SETUP_TOKEN = FIRST_ADMIN_SETUP_TOKEN;
  delete process.env.CLINIC_OWNER_USER_ID;
});

afterAll(async () => {
  await db?.resetPoolForTesting().catch(() => {});
  process.env.DATABASE_URL = originalDbUrl;
  process.env.SKIP_SEED = originalSkipSeed;
  process.env.SESSION_SECRET = originalSecret;
  process.env.SETUP_TOKEN = originalSetupToken;
  process.env.DATABASE_ENVIRONMENT = originalDbEnv;
  if (originalClinicOwner === undefined) delete process.env.CLINIC_OWNER_USER_ID;
  else process.env.CLINIC_OWNER_USER_ID = originalClinicOwner;

  const admin = (await import("./_setup")).adminClient("postgres");
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  } finally {
    await admin.end();
  }
}, 60_000);

function sessionFor(userId: number, username: string, passwordHash: string) {
  return {
    userId,
    username,
    role: "admin",
    expiresAt: Date.now() + 3_600_000,
    credentialVersion: auth.sessionCredentialVersion(passwordHash),
  };
}

describe("Owner Account Setup («إعداد حساب المالك») on isolated PostgreSQL 18", () => {
  it("enforces two-account separation, token binding/expiry/reuse/race guards, and preserves password & 7000 numbering", async () => {
    const pool = db.getPool();
    const adminRow = (await pool.query<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = $1", [regularAdminId])).rows[0]!;
    const adminSession = sessionFor(regularAdminId, "syn-regular-admin", adminRow.password_hash);
    const ownerSessionBefore = sessionFor(ownerCandidateId, "syn-owner-candidate", ownerOriginalPasswordHash);

    // 1. Before binding: even legacy first admin (with historical is_owner=TRUE flag!) is NOT verified owner
    expect(await verifiedOwner.readExplicitOwner(pool)).toBeNull();
    expect(await numberingAuthority.verifySovereignOwnerOnClient(pool, adminSession)).toBe(false);
    expect(await numberingAuthority.verifySovereignOwnerOnClient(pool, ownerSessionBefore)).toBe(false);
    expect((await numberingRoute.studioSettingsPatientNumberingGet(adminSession)).status).toBe(403);
    expect((await numberingRoute.studioSettingsPatientNumberingGet(ownerSessionBefore)).status).toBe(403);

    // 2. Rejects SETUP_TOKEN reuse explicitly
    const setupTokenAttempt = await ownerSetup.completeOwnerAccountSetupOn(pool, {
      session: ownerSessionBefore,
      rawToken: FIRST_ADMIN_SETUP_TOKEN,
    });
    expect(setupTokenAttempt).toMatchObject({ ok: false, status: 403, code: "setup_token_forbidden" });

    // 3. Rejects expired token
    const pastTime = new Date(Date.now() - 20 * 60_000);
    const expiredIssued = await ownerSetup.issueOwnerSetupTokenOn(pool, {
      targetUserId: ownerCandidateId,
      issuedBy: "operator:pg18-test-01",
      ttlMinutes: 10,
      now: pastTime,
    });
    // Raw token must NEVER be stored in DB or audit_log
    const storedRows = await pool.query<{ token_hash: string }>(
      "SELECT token_hash FROM staff_owner_setup_tokens WHERE id = $1",
      [expiredIssued.tokenId],
    );
    expect(storedRows.rows[0]!.token_hash).toBe(ownerSetup.hashOwnerSetupToken(expiredIssued.token));
    expect(storedRows.rows[0]!.token_hash).not.toBe(expiredIssued.token);
    const expiredAuditLeak = await pool.query(
      "SELECT 1 FROM audit_log WHERE details::text LIKE $1",
      [`%${expiredIssued.token}%`],
    );
    expect(expiredAuditLeak.rows).toHaveLength(0);

    const expiredResult = await ownerSetup.completeOwnerAccountSetupOn(pool, {
      session: ownerSessionBefore,
      rawToken: expiredIssued.token,
    });
    expect(expiredResult).toMatchObject({ ok: false, status: 403, code: "token_expired" });

    // 4. Issue valid token bound specifically to syn-owner-candidate & staging environment
    const validIssued = await ownerSetup.issueOwnerSetupTokenOn(pool, {
      targetUserId: ownerCandidateId,
      issuedBy: "operator:pg18-test-02",
      ttlMinutes: 15,
    });
    // Previous pending token was revoked automatically; valid token hash is stored, never raw token.
    expect(validIssued.token).toMatch(/^own_/);

    // 5. Token bound to syn-owner-candidate is rejected when submitted by syn-regular-admin
    const wrongAccountResult = await ownerSetup.completeOwnerAccountSetupOn(pool, {
      session: adminSession,
      rawToken: validIssued.token,
    });
    expect(wrongAccountResult).toMatchObject({ ok: false, status: 403, code: "token_account_mismatch" });

    // 6. Token bound to staging environment is rejected when environment differs
    const wrongEnvResult = await ownerSetup.completeOwnerAccountSetupOn(pool, {
      session: ownerSessionBefore,
      rawToken: validIssued.token,
      environment: {
        ...process.env,
        DATABASE_ENVIRONMENT: "different-env",
      },
    });
    expect(wrongEnvResult).toMatchObject({ ok: false, status: 403, code: "token_environment_mismatch" });

    // 7. Concurrent binding attempts race safely: exactly ONE binds, never two!
    const concurrentPool1 = rawPool(dbUrl, 2);
    const concurrentPool2 = rawPool(dbUrl, 2);
    try {
      const outcomes = await Promise.all([
        ownerSetup.completeOwnerAccountSetupOn(concurrentPool1 as never, {
          session: ownerSessionBefore,
          rawToken: validIssued.token,
        }),
        ownerSetup.completeOwnerAccountSetupOn(concurrentPool2 as never, {
          session: ownerSessionBefore,
          rawToken: validIssued.token,
        }),
      ]);
      const successes = outcomes.filter((r) => r.ok);
      const failures = outcomes.filter((r) => !r.ok);
      expect(successes).toHaveLength(1);
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({ ok: false, status: 409 });
    } finally {
      await concurrentPool1.end();
      await concurrentPool2.end();
    }

    // Only ONE row may ever exist in staff_owner_bindings
    const bindingRows = await pool.query<{ owner_user_id: number; verified_by: string; binding_version: string }>(
      "SELECT owner_user_id, verified_by, binding_version FROM staff_owner_bindings",
    );
    expect(bindingRows.rows).toEqual([
      { owner_user_id: ownerCandidateId, verified_by: "operator:pg18-test-02", binding_version: "owner-v1" },
    ]);

    // 8. Consumed token cannot be reused, and issuing/binding another owner is blocked
    const reuseResult = await ownerSetup.completeOwnerAccountSetupOn(pool, {
      session: ownerSessionBefore,
      rawToken: validIssued.token,
    });
    expect(reuseResult).toMatchObject({ ok: false, status: 409, code: "owner_already_bound" });
    await expect(
      ownerSetup.issueOwnerSetupTokenOn(pool, {
        targetUserId: regularAdminId,
        issuedBy: "operator:pg18-test-03",
      }),
    ).rejects.toThrow("OWNER_ALREADY_BOUND");

    // 9. No duplicate user created & owner's password hash is completely unchanged
    const userCountRes = await pool.query<{ c: number }>("SELECT COUNT(*)::int AS c FROM users");
    expect(userCountRes.rows[0]!.c).toBe(2);
    const ownerAfterRow = (
      await pool.query<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = $1", [ownerCandidateId])
    ).rows[0]!;
    expect(ownerAfterRow.password_hash).toBe(ownerOriginalPasswordHash);
    expect(await auth.verifyPassword(SYNTHETIC_PASS_OWNER, ownerAfterRow.password_hash)).toBe(true);

    // 10. Non-secret audit_log entry exists and contains NO raw tokens
    const auditRes = await pool.query<{ action: string; details: Record<string, unknown>; actor: string }>(
      "SELECT action, details, actor FROM audit_log WHERE action IN ('staff.owner.setup_token.issue', 'staff.owner.bind') ORDER BY id ASC",
    );
    expect(auditRes.rows.map((r) => r.action)).toContain("staff.owner.bind");
    const bindAudit = auditRes.rows.find((r) => r.action === "staff.owner.bind")!;
    expect(bindAudit.actor).toBe("syn-owner-candidate");
    expect(bindAudit.details).toMatchObject({
      ownerUserId: ownerCandidateId,
      ownerUsername: "syn-owner-candidate",
      verifiedBy: "operator:pg18-test-02",
      credentialsUnchanged: true,
      duplicateAccountCreated: false,
    });
    expect(JSON.stringify(auditRes.rows)).not.toContain(validIssued.token);
    expect(JSON.stringify(auditRes.rows)).not.toContain(expiredIssued.token);
    expect(JSON.stringify(auditRes.rows)).not.toContain(FIRST_ADMIN_SETUP_TOKEN);

    // 11. 7000 series is NOT auto-activated and P-00051 is untouched
    expect((await pool.query("SELECT * FROM patient_numbering_policy")).rows).toEqual([]);
    const seqRes = await pool.query<{ last_value: string; is_called: boolean }>(
      "SELECT last_value::text, is_called FROM patient_number_seq",
    );
    expect(seqRes.rows[0]).toEqual({ last_value: "7000", is_called: false });
    expect((await pool.query("SELECT patient_number FROM patients ORDER BY id")).rows).toEqual([
      { patient_number: "P-00051" },
    ]);

    // 12. Owner vs Admin independence after re-login:
    const ownerSessionAfter = sessionFor(ownerCandidateId, "syn-owner-candidate", ownerAfterRow.password_hash);
    const ownerSnap = await staffAccess.resolveLiveStaffAccess(ownerSessionAfter);
    const adminSnap = await staffAccess.resolveLiveStaffAccess(adminSession);
    expect(ownerSnap?.isOwner).toBe(true);
    expect(adminSnap?.isOwner).toBe(false);

    // Owner opens patient numbering preview (read-only) cleanly
    const ownerNumberingRes = await numberingRoute.studioSettingsPatientNumberingGet(ownerSessionAfter);
    expect(ownerNumberingRes.status).toBe(200);
    const ownerPreview = (await ownerNumberingRes.json()) as { minimumNext: string; nextNumber: string };
    expect(ownerPreview.minimumNext).toBe("7000");
    expect(ownerPreview.nextNumber).toBe("P-07000");
    // Reading preview did NOT activate 7000 policy or modify patient numbers
    expect((await pool.query("SELECT * FROM patient_numbering_policy")).rows).toEqual([]);

    // Regular admin STILL gets 403 on patient numbering & cannot demote/disable/modify owner
    expect((await numberingRoute.studioSettingsPatientNumberingGet(adminSession)).status).toBe(403);
    const demoteAttempt = await staffAccess.authorizeUserAccountMutation({
      actorSession: adminSession,
      targetUserId: ownerCandidateId,
      isDeactivating: true,
    });
    expect(demoteAttempt).toMatchObject({ ok: false, status: 403 });

    const permAttempt = await staffAccess.saveStaffAccessChanges({
      actorSession: adminSession,
      targetUserId: ownerCandidateId,
      expectedVersion: 1,
      desiredCapabilities: { "settings.view": false },
    });
    expect(permAttempt).toMatchObject({ ok: false, status: 403, code: "protected_owner" });
  }, 120_000);
});
