import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { sessionCredentialVersion, type SessionPayload } from "./auth";
import { assertCorrectDatabaseProject } from "./database-scope";
import { getPool, insertAuditRow, type DbPool } from "./db";
import { readStaffEntryMode, staffLifecycleLockKey } from "./legacy-staff-schema.mjs";
import { normalizeOrigin } from "./origin-policy";
import { withIsolation, withTransaction } from "./transactions";
import { readExplicitOwner } from "./verified-owner-binding";

export const OWNER_SETUP_LOCK_KEY = "aqlan.owner.setup.v1";
export const POSITIVE_PROVENANCE_RE = /^(?:operator|owner-proof|verified):[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
export const BINDING_VERSION_RE = /^[A-Za-z0-9._:-]{1,128}$/;
export const DEFAULT_OWNER_SETUP_TTL_MINUTES = 15;
export const MAX_OWNER_SETUP_TTL_MINUTES = 60;

export interface OwnerSetupEnvironment {
  readonly fingerprint: string;
  readonly label: string;
}

export interface IssuedOwnerSetupToken {
  readonly token: string;
  readonly tokenId: string;
  readonly targetUserId: number;
  readonly targetUsername: string;
  readonly environmentLabel: string;
  readonly environmentFingerprint: string;
  readonly issuedBy: string;
  readonly bindingVersion: string;
  readonly expiresAt: string;
}

export type CompleteOwnerSetupResult =
  | {
      readonly ok: true;
      readonly ownerUserId: number;
      readonly ownerUsername: string;
      readonly bindingVersion: string;
      readonly verifiedBy: string;
      readonly environmentLabel: string;
      readonly requiresFreshLogin: true;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 401 | 403 | 409;
      readonly code:
        | "invalid_token_format"
        | "setup_token_forbidden"
        | "forbidden"
        | "canonical_mode_managed_externally"
        | "owner_already_bound"
        | "invalid_token"
        | "token_already_used"
        | "token_revoked"
        | "token_expired"
        | "token_account_mismatch"
        | "token_environment_mismatch"
        | "invalid_provenance";
      readonly message: string;
    };

export interface OwnerSetupStatus {
  readonly entryMode: "legacy" | "canonical";
  readonly ownerBound: boolean;
  readonly currentUserIsOwner: boolean;
  readonly currentUserEligible: boolean;
  readonly hasPendingChallengeForCurrentUser: boolean;
  readonly pendingChallengeExpiresAt: string | null;
  readonly environmentLabel: string;
  readonly ownerSummary: {
    readonly username: string | null;
    readonly bindingVersion: string;
    readonly verifiedBy: string | null;
  } | null;
}

export function normalizeOperatorProvenance(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidate = trimmed.includes(":") ? trimmed : `operator:${trimmed}`;
  return POSITIVE_PROVENANCE_RE.test(candidate) ? candidate : null;
}

export function hashOwnerSetupToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

function sha256Buffer(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function matchesRawSecret(given: string, expected: string): boolean {
  return timingSafeEqual(sha256Buffer(given), sha256Buffer(expected));
}

export async function resolveOwnerSetupEnvironment(
  client: { query<T extends { db_name?: string | null } = { db_name: string | null }>(sql: string): Promise<{ rows: T[] }> },
  environment: Readonly<Record<string, string | undefined>> = process.env,
): Promise<OwnerSetupEnvironment> {
  assertCorrectDatabaseProject(environment);
  const { rows } = await client.query<{ db_name: string | null }>("SELECT current_database()::text AS db_name");
  const dbName = (rows[0]?.db_name ?? "unknown").trim().toLowerCase() || "unknown";
  const dbEnv = (environment.DATABASE_ENVIRONMENT || environment.NODE_ENV || "development").trim().toLowerCase() || "development";
  const projectId = (environment.RAILWAY_PROJECT_ID || environment.AQLAN_TRIAL_RAILWAY_PROJECT_ID || "local").trim() || "local";
  const railwayEnv = (environment.RAILWAY_ENVIRONMENT || environment.RAILWAY_ENVIRONMENT_NAME || "local").trim().toLowerCase() || "local";
  const serviceId = (environment.RAILWAY_SERVICE_ID || "local").trim() || "local";
  const origin = (normalizeOrigin(environment.APP_ORIGIN) || "local").toLowerCase();
  const scope = (environment.OWNER_SETUP_ENV_ID || "").trim();

  const tuple = JSON.stringify({ dbName, dbEnv, projectId, railwayEnv, serviceId, origin, scope });
  const fingerprint = createHash("sha256").update(tuple, "utf8").digest("hex");
  const rawLabel = `db=${dbName};env=${dbEnv};proj=${projectId};renv=${railwayEnv}`;
  const label = rawLabel.slice(0, 200);
  return { fingerprint, label };
}

function configuredEnvOwnerId(environment: Readonly<Record<string, string | undefined>>): number | null {
  const raw = environment.CLINIC_OWNER_USER_ID?.trim();
  if (!raw) return null;
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw))) return null;
  return Number(raw);
}

export async function issueOwnerSetupTokenOn(
  pool: DbPool,
  input: {
    readonly targetUserId?: number;
    readonly targetUsername?: string;
    readonly issuedBy: string;
    readonly bindingVersion?: string;
    readonly ttlMinutes?: number;
    readonly environment?: Readonly<Record<string, string | undefined>>;
    readonly now?: Date;
  },
): Promise<IssuedOwnerSetupToken> {
  const env = input.environment ?? process.env;
  assertCorrectDatabaseProject(env);

  const issuedBy = normalizeOperatorProvenance(input.issuedBy);
  if (!issuedBy) {
    throw new Error("OWNER_SETUP_INVALID_PROVENANCE");
  }

  const bindingVersion = (input.bindingVersion ?? "owner-v1").trim();
  if (!BINDING_VERSION_RE.test(bindingVersion)) {
    throw new Error("OWNER_SETUP_INVALID_BINDING_VERSION");
  }

  const ttlMinutes = input.ttlMinutes ?? DEFAULT_OWNER_SETUP_TTL_MINUTES;
  if (!Number.isInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > MAX_OWNER_SETUP_TTL_MINUTES) {
    throw new Error("OWNER_SETUP_INVALID_TTL");
  }

  const hasId = Number.isSafeInteger(input.targetUserId) && Number(input.targetUserId) > 0;
  const trimmedUsername = typeof input.targetUsername === "string" ? input.targetUsername.trim() : "";
  if (!hasId && !trimmedUsername) {
    throw new Error("OWNER_SETUP_TARGET_REQUIRED");
  }

  return withTransaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [OWNER_SETUP_LOCK_KEY]);
    await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [staffLifecycleLockKey()]);

    if ((await readStaffEntryMode(client)) !== "legacy") {
      throw new Error("OWNER_SETUP_CANONICAL_MODE");
    }

    if (configuredEnvOwnerId(env) !== null) {
      throw new Error("OWNER_ALREADY_BOUND");
    }
    const existingBinding = await client.query<{ singleton_id: number }>(
      "SELECT singleton_id FROM staff_owner_bindings WHERE singleton_id = 1 FOR UPDATE",
    );
    if (existingBinding.rows.length > 0) {
      throw new Error("OWNER_ALREADY_BOUND");
    }

    const userRes = hasId
      ? await client.query<{ id: number; username: string; role: string; is_active: boolean }>(
          "SELECT id, username, role, is_active FROM users WHERE id = $1 LIMIT 2 FOR SHARE",
          [Number(input.targetUserId)],
        )
      : await client.query<{ id: number; username: string; role: string; is_active: boolean }>(
          "SELECT id, username, role, is_active FROM users WHERE LOWER(username) = LOWER($1) ORDER BY id ASC LIMIT 2 FOR SHARE",
          [trimmedUsername],
        );
    if (userRes.rows.length !== 1) {
      throw new Error(userRes.rows.length > 1 ? "OWNER_SETUP_TARGET_AMBIGUOUS" : "OWNER_SETUP_TARGET_NOT_FOUND");
    }
    const user = userRes.rows[0]!;
    if (!user.is_active) {
      throw new Error("OWNER_SETUP_TARGET_INACTIVE");
    }
    if (user.role !== "admin") {
      throw new Error("OWNER_SETUP_TARGET_NOT_ADMIN");
    }

    const targetEnv = await resolveOwnerSetupEnvironment(client, env);
    const rawToken = `own_${randomBytes(24).toString("base64url")}`;
    const tokenHash = hashOwnerSetupToken(rawToken);
    const nowIso = input.now ? input.now.toISOString() : null;
    const expiresAtIso = input.now
      ? new Date(input.now.getTime() + ttlMinutes * 60_000).toISOString()
      : null;

    await client.query(
      `UPDATE staff_owner_setup_tokens
          SET revoked_at = COALESCE($2::timestamptz, NOW())
        WHERE target_user_id = $1 AND consumed_at IS NULL AND revoked_at IS NULL`,
      [user.id, nowIso],
    );

    const inserted = await client.query<{ id: string; expires_at: Date | string }>(
      `INSERT INTO staff_owner_setup_tokens
         (token_hash, target_user_id, target_username, environment_fingerprint, environment_label, issued_by, binding_version, created_at, expires_at)
       VALUES (
         $1,
         $2,
         $3,
         $4,
         $5,
         $6,
         $7,
         COALESCE($8::timestamptz, NOW()),
         COALESCE($9::timestamptz, NOW() + ($10::int * INTERVAL '1 minute'))
       )
       RETURNING id::text AS id, expires_at`,
      [
        tokenHash,
        user.id,
        user.username,
        targetEnv.fingerprint,
        targetEnv.label,
        issuedBy,
        bindingVersion,
        nowIso,
        expiresAtIso,
        ttlMinutes,
      ],
    );

    const row = inserted.rows[0]!;
    const expiresIso = row.expires_at instanceof Date ? row.expires_at.toISOString() : String(row.expires_at);

    await insertAuditRow(client, {
      action: "staff.owner.setup_token.issue",
      entity: "staff_owner_setup_tokens",
      entityId: row.id,
      entityLabel: user.username,
      actor: issuedBy,
      actorRole: "operator",
      details: {
        targetUserId: user.id,
        targetUsername: user.username,
        environmentLabel: targetEnv.label,
        environmentFingerprintPrefix: targetEnv.fingerprint.slice(0, 12),
        bindingVersion,
        expiresAt: expiresIso,
        challengeId: row.id,
      },
    });

    return {
      token: rawToken,
      tokenId: row.id,
      targetUserId: user.id,
      targetUsername: user.username,
      environmentLabel: targetEnv.label,
      environmentFingerprint: targetEnv.fingerprint,
      issuedBy,
      bindingVersion,
      expiresAt: expiresIso,
    };
  });
}

export async function completeOwnerAccountSetupOn(
  pool: DbPool,
  input: {
    readonly session: Pick<SessionPayload, "userId" | "username" | "role" | "expiresAt" | "credentialVersion">;
    readonly rawToken: string;
    readonly environment?: Readonly<Record<string, string | undefined>>;
    readonly now?: Date;
  },
): Promise<CompleteOwnerSetupResult> {
  const env = input.environment ?? process.env;
  assertCorrectDatabaseProject(env);

  const trimmed = typeof input.rawToken === "string" ? input.rawToken.trim() : "";
  if (trimmed.length < 16 || trimmed.length > 256 || /\s/.test(trimmed)) {
    return {
      ok: false,
      status: 400,
      code: "invalid_token_format",
      message: "صيغة رمز إعداد حساب المالك غير صالحة.",
    };
  }

  const firstAdminSetupToken = env.SETUP_TOKEN?.trim();
  if (firstAdminSetupToken && matchesRawSecret(trimmed, firstAdminSetupToken)) {
    return {
      ok: false,
      status: 403,
      code: "setup_token_forbidden",
      message: "لا يجوز استخدام رمز الإعداد الأول (SETUP_TOKEN) لإعداد حساب المالك. استخدم رمز إعداد المالك الصادر من المشغّل المخوّل.",
    };
  }

  const effectiveNow = input.now ?? new Date();
  const effectiveNowIso = effectiveNow.toISOString();

  if (
    !input.session
    || input.session.role !== "admin"
    || !Number.isSafeInteger(input.session.userId)
    || input.session.userId <= 0
    || typeof input.session.username !== "string"
    || !input.session.username.trim()
    || !input.session.credentialVersion
    || input.session.expiresAt <= effectiveNow.getTime()
  ) {
    return {
      ok: false,
      status: 403,
      code: "forbidden",
      message: "إعداد حساب المالك محصور بحساب إدارة نشط وبجلسة صالحة.",
    };
  }

  const tokenHash = hashOwnerSetupToken(trimmed);

  try {
    return await withIsolation(pool, "READ COMMITTED", async (client): Promise<CompleteOwnerSetupResult> => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [OWNER_SETUP_LOCK_KEY]);
      await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [staffLifecycleLockKey()]);

      if ((await readStaffEntryMode(client)) !== "legacy") {
        return {
          ok: false,
          status: 409,
          code: "canonical_mode_managed_externally",
          message: "الهوية الموحّدة مختومة؛ لا يمكن تعديل ربط المالك من هذه الشاشة.",
        };
      }

      const userRes = await client.query<{
        id: number;
        username: string;
        role: string;
        is_active: boolean;
        password_hash: string;
      }>(
        "SELECT id, username, role, is_active, password_hash FROM users WHERE id = $1 FOR UPDATE",
        [input.session.userId],
      );
      const user = userRes.rows[0];
      if (
        !user
        || !user.is_active
        || user.role !== "admin"
        || user.username.toLowerCase() !== input.session.username.toLowerCase()
        || !matchesRawSecret(input.session.credentialVersion!, sessionCredentialVersion(user.password_hash))
      ) {
        return {
          ok: false,
          status: 403,
          code: "forbidden",
          message: "تعذّر التحقق من صلاحية الحساب الحالي؛ أعد تسجيل الدخول ثم حاول مجددًا.",
        };
      }

      if (configuredEnvOwnerId(env) !== null) {
        return {
          ok: false,
          status: 409,
          code: "owner_already_bound",
          message: "تم تحديد المالك مسبقًا في إعدادات البيئة؛ لا يمكن ربط مالك آخر من هذه الشاشة.",
        };
      }

      const existingBinding = await client.query<{ singleton_id: number }>(
        "SELECT singleton_id FROM staff_owner_bindings WHERE singleton_id = 1 FOR UPDATE",
      );
      if (existingBinding.rows.length > 0) {
        return {
          ok: false,
          status: 409,
          code: "owner_already_bound",
          message: "تم ربط حساب المالك مسبقًا؛ لا يمكن إنشاء أكثر من مالك أو استبدال المالك من هذه الشاشة.",
        };
      }

      const currentEnv = await resolveOwnerSetupEnvironment(client, env);

      const challengeRes = await client.query<{
        id: string;
        target_user_id: number;
        target_username: string;
        environment_fingerprint: string;
        issued_by: string;
        binding_version: string;
        expires_at: Date | string;
        consumed_at: Date | string | null;
        revoked_at: Date | string | null;
        db_expired: boolean;
      }>(
        `SELECT id::text AS id, target_user_id, target_username, environment_fingerprint,
                issued_by, binding_version, expires_at, consumed_at, revoked_at,
                (expires_at <= COALESCE($2::timestamptz, NOW())) AS db_expired
           FROM staff_owner_setup_tokens
          WHERE token_hash = $1
          FOR UPDATE`,
        [tokenHash, input.now ? effectiveNowIso : null],
      );

      const challenge = challengeRes.rows[0];
      if (!challenge) {
        return {
          ok: false,
          status: 403,
          code: "invalid_token",
          message: "رمز إعداد حساب المالك غير صالح.",
        };
      }
      if (challenge.consumed_at !== null) {
        return {
          ok: false,
          status: 409,
          code: "token_already_used",
          message: "تم استخدام رمز إعداد حساب المالك مسبقًا ولا يمكن إعادة استخدامه.",
        };
      }
      if (challenge.revoked_at !== null) {
        return {
          ok: false,
          status: 403,
          code: "token_revoked",
          message: "رمز إعداد حساب المالك لم يعد صالحًا؛ اطلب رمزًا جديدًا من المشغّل المخوّل.",
        };
      }
      const expMs = challenge.expires_at instanceof Date
        ? challenge.expires_at.getTime()
        : new Date(challenge.expires_at).getTime();
      if (challenge.db_expired || !Number.isFinite(expMs) || expMs <= effectiveNow.getTime()) {
        return {
          ok: false,
          status: 403,
          code: "token_expired",
          message: "انتهت صلاحية رمز إعداد حساب المالك؛ اطلب رمزًا جديدًا من المشغّل المخوّل.",
        };
      }
      if (
        Number(challenge.target_user_id) !== user.id
        || challenge.target_username.toLowerCase() !== user.username.toLowerCase()
      ) {
        return {
          ok: false,
          status: 403,
          code: "token_account_mismatch",
          message: "رمز إعداد المالك مرتبط بحساب آخر ولا يصلح لهذا الحساب.",
        };
      }
      if (challenge.environment_fingerprint !== currentEnv.fingerprint) {
        return {
          ok: false,
          status: 403,
          code: "token_environment_mismatch",
          message: "رمز إعداد المالك مرتبط ببيئة مختلفة ولا يصلح لهذه البيئة.",
        };
      }
      if (!POSITIVE_PROVENANCE_RE.test(challenge.issued_by) || !BINDING_VERSION_RE.test(challenge.binding_version)) {
        return {
          ok: false,
          status: 403,
          code: "invalid_provenance",
          message: "مرجعية اعتماد رمز إعداد المالك غير صالحة.",
        };
      }

      const consumedRes = await client.query<{ id: string }>(
        `UPDATE staff_owner_setup_tokens
            SET consumed_at = COALESCE($3::timestamptz, NOW()),
                consumed_by_user_id = $2
          WHERE id = $1
            AND consumed_at IS NULL
            AND revoked_at IS NULL
            AND expires_at > COALESCE($3::timestamptz, NOW())
          RETURNING id::text AS id`,
        [challenge.id, user.id, input.now ? effectiveNowIso : null],
      );
      if (consumedRes.rows.length !== 1) {
        return {
          ok: false,
          status: 409,
          code: "token_already_used",
          message: "تعذّر استهلاك رمز إعداد حساب المالك؛ قد يكون استُخدم أو انتهت صلاحيته.",
        };
      }

      await client.query(
        `INSERT INTO staff_owner_bindings (singleton_id, owner_user_id, binding_version, verified_at, verified_by)
         VALUES (1, $1, $2, COALESCE($4::timestamptz, NOW()), $3)`,
        [user.id, challenge.binding_version, challenge.issued_by, input.now ? effectiveNowIso : null],
      );

      await client.query(
        `UPDATE staff_owner_setup_tokens
            SET revoked_at = COALESCE($1::timestamptz, NOW())
          WHERE consumed_at IS NULL AND revoked_at IS NULL`,
        [input.now ? effectiveNowIso : null],
      );

      await insertAuditRow(client, {
        action: "staff.owner.bind",
        entity: "staff_owner_bindings",
        entityId: String(user.id),
        entityLabel: user.username,
        actor: user.username,
        actorRole: user.role,
        details: {
          ownerUserId: user.id,
          ownerUsername: user.username,
          bindingVersion: challenge.binding_version,
          verifiedBy: challenge.issued_by,
          environmentLabel: currentEnv.label,
          environmentFingerprintPrefix: currentEnv.fingerprint.slice(0, 12),
          challengeId: challenge.id,
          credentialsUnchanged: true,
          duplicateAccountCreated: false,
        },
      });

      return {
        ok: true,
        ownerUserId: user.id,
        ownerUsername: user.username,
        bindingVersion: challenge.binding_version,
        verifiedBy: challenge.issued_by,
        environmentLabel: currentEnv.label,
        requiresFreshLogin: true,
      };
    });
  } catch (error) {
    if ((error as { code?: string })?.code === "23505") {
      return {
        ok: false,
        status: 409,
        code: "owner_already_bound",
        message: "تم ربط حساب المالك مسبقًا؛ لا يمكن إنشاء أكثر من مالك.",
      };
    }
    throw error;
  }
}

export async function readOwnerSetupStatusOn(
  pool: DbPool,
  session: Pick<SessionPayload, "userId" | "username" | "role">,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): Promise<OwnerSetupStatus> {
  const client = await pool.connect();
  try {
    const entryMode = await readStaffEntryMode(client);
    const currentEnv = await resolveOwnerSetupEnvironment(client, environment);

    if (entryMode === "canonical") {
      const { rows } = await client.query<{ owner_user_id: number | null; username: string | null }>(
        `SELECT c.owner_user_id, u.username
           FROM staff_authority_control c
           LEFT JOIN users u ON u.id = c.owner_user_id
          WHERE c.singleton`,
      );
      const ownerId = rows[0]?.owner_user_id ?? null;
      return {
        entryMode: "canonical",
        ownerBound: ownerId !== null,
        currentUserIsOwner: ownerId !== null && ownerId === session.userId,
        currentUserEligible: false,
        hasPendingChallengeForCurrentUser: false,
        pendingChallengeExpiresAt: null,
        environmentLabel: currentEnv.label,
        ownerSummary: ownerId !== null
          ? { username: rows[0]?.username ?? null, bindingVersion: "canonical", verifiedBy: "staff_authority_control" }
          : null,
      };
    }

    const envOwnerId = configuredEnvOwnerId(environment);
    if (envOwnerId !== null) {
      const { rows } = await client.query<{ id: number; username: string; is_active: boolean; role: string }>(
        "SELECT id, username, is_active, role FROM users WHERE id = $1 LIMIT 1",
        [envOwnerId],
      );
      const row = rows[0];
      return {
        entryMode: "legacy",
        ownerBound: true,
        currentUserIsOwner: Boolean(row && row.is_active && row.role === "admin" && row.id === session.userId),
        currentUserEligible: false,
        hasPendingChallengeForCurrentUser: false,
        pendingChallengeExpiresAt: null,
        environmentLabel: currentEnv.label,
        ownerSummary: {
          username: row?.username ?? null,
          bindingVersion: "env:owner-v1",
          verifiedBy: "env:CLINIC_OWNER_USER_ID",
        },
      };
    }

    const bindingRes = await client.query<{
      owner_user_id: number;
      binding_version: string;
      verified_by: string | null;
      username: string | null;
      is_active: boolean | null;
      role: string | null;
    }>(
      `SELECT b.owner_user_id, b.binding_version, b.verified_by, u.username, u.is_active, u.role
         FROM staff_owner_bindings b
         LEFT JOIN users u ON u.id = b.owner_user_id
        WHERE b.singleton_id = 1`,
    );
    const binding = bindingRes.rows[0];
    const validBinding = Boolean(
      binding
      && binding.verified_by
      && POSITIVE_PROVENANCE_RE.test(binding.verified_by)
      && BINDING_VERSION_RE.test(binding.binding_version),
    );

    if (validBinding && binding) {
      return {
        entryMode: "legacy",
        ownerBound: true,
        currentUserIsOwner: Boolean(
          binding.is_active
          && binding.role === "admin"
          && binding.owner_user_id === session.userId,
        ),
        currentUserEligible: false,
        hasPendingChallengeForCurrentUser: false,
        pendingChallengeExpiresAt: null,
        environmentLabel: currentEnv.label,
        ownerSummary: {
          username: binding.username ?? null,
          bindingVersion: binding.binding_version,
          verifiedBy: binding.verified_by,
        },
      };
    }

    const pendingRes = await client.query<{ expires_at: Date | string }>(
      `SELECT expires_at
         FROM staff_owner_setup_tokens
        WHERE target_user_id = $1
          AND environment_fingerprint = $2
          AND consumed_at IS NULL
          AND revoked_at IS NULL
          AND expires_at > NOW()
        ORDER BY expires_at DESC
        LIMIT 1`,
      [session.userId, currentEnv.fingerprint],
    );
    const pending = pendingRes.rows[0];
    const pendingExp = pending
      ? (pending.expires_at instanceof Date ? pending.expires_at.toISOString() : String(pending.expires_at))
      : null;

    return {
      entryMode: "legacy",
      ownerBound: false,
      currentUserIsOwner: false,
      currentUserEligible: session.role === "admin",
      hasPendingChallengeForCurrentUser: Boolean(pendingExp),
      pendingChallengeExpiresAt: pendingExp,
      environmentLabel: currentEnv.label,
      ownerSummary: null,
    };
  } finally {
    client.release();
  }
}

export async function isVerifiedStudioOwnerAccount(userId: number): Promise<boolean> {
  if (!Number.isSafeInteger(userId) || userId <= 0) return false;
  try {
    const owner = await readExplicitOwner(getPool());
    return owner !== null && owner.ownerUserId === userId;
  } catch {
    return false;
  }
}
