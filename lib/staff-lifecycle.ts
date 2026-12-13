import { CLINIC_TIME_ZONE, getPool, insertAuditRow, type DbClient, type DbPool } from "./db";
import { clinicDateString } from "./schedule";
import { isUserBlockedByLifecycleOn, resolveProtectedOwnerUserIdOn } from "./staff-lifecycle-check";
import { withTransaction } from "./transactions";

export { isUserBlockedByLifecycleOn };

export class StaffLifecycleError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "StaffLifecycleError";
  }
}

export interface UserAccessSuspensionView {
  readonly id: string;
  readonly userId: number;
  readonly reason: string;
  readonly suspendedBy: string;
  readonly suspendedAt: string;
}

export interface StaffServiceTerminationView {
  readonly id: string;
  readonly staffId: number;
  readonly effectiveDate: string;
  readonly effectiveAt: string;
  readonly isEffectiveNow: boolean;
  readonly status: "scheduled" | "effective";
  readonly reason: string;
  readonly recordedBy: string;
  readonly recordedAt: string;
}

function normalizeLifecycleReason(raw: unknown, emptyMessage: string): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed.length < 3 || trimmed.length > 500) {
    throw new StaffLifecycleError("reason_required", 400, emptyMessage);
  }
  return trimmed;
}

/**
 * Real-time clinical/appointment assignment check for a doctor party (`parties.id`)
 * WITHOUT depending on Cron!
 *
 * Returns `true` when the doctor's linked `hr_staff` has an open service termination
 * whose `effective_at <= clock_timestamp()` (or `hr_staff.work_status = 'ended'`),
 * while returning `false` before a future `effective_at` arrives.
 */
export async function isDoctorPartyServiceTerminatedOn(
  client: Pick<DbClient, "query">,
  doctorPartyId: number,
): Promise<boolean> {
  if (!Number.isSafeInteger(doctorPartyId) || doctorPartyId <= 0) return false;
  const { rows: [reg] } = await client.query<{
    has_terminations: boolean;
    has_staff: boolean;
    has_party_links: boolean;
    has_account_links: boolean;
  }>(
    `SELECT to_regclass('public.hr_service_terminations') IS NOT NULL AS has_terminations,
            to_regclass('public.hr_staff') IS NOT NULL AS has_staff,
            to_regclass('public.hr_staff_party_links') IS NOT NULL AS has_party_links,
            to_regclass('public.hr_staff_account_links') IS NOT NULL AS has_account_links`,
  );
  if (!reg?.has_terminations || !reg?.has_staff) return false;

  const staffMatchClauses: string[] = [
    "EXISTS (SELECT 1 FROM hr_staff hs JOIN users u ON u.id = hs.user_id WHERE hs.id = t.staff_id AND u.party_id = $1)",
  ];
  if (reg.has_party_links) {
    staffMatchClauses.push(
      "EXISTS (SELECT 1 FROM hr_staff_party_links pl WHERE pl.staff_id = t.staff_id AND pl.party_id = $1 AND pl.closed_at IS NULL)",
    );
  }
  if (reg.has_account_links) {
    staffMatchClauses.push(
      "EXISTS (SELECT 1 FROM hr_staff_account_links al JOIN users u ON u.id = al.user_id WHERE al.staff_id = t.staff_id AND al.closed_at IS NULL AND u.party_id = $1)",
    );
  }

  const { rows } = await client.query<{ terminated: boolean }>(
    `SELECT EXISTS (
       SELECT 1
         FROM hr_service_terminations t
        WHERE t.reactivated_at IS NULL
          AND t.effective_at <= clock_timestamp()
          AND (${staffMatchClauses.join(" OR ")})
     ) AS terminated`,
    [doctorPartyId],
  );
  return Boolean(rows[0]?.terminated);
}

export async function loadOpenUserAccessSuspensionsWith(
  q: Pick<DbClient, "query">,
): Promise<Map<number, UserAccessSuspensionView>> {
  const { rows: [reg] } = await q.query<{ ok: boolean }>(
    "SELECT to_regclass('public.user_access_suspensions') IS NOT NULL AS ok",
  );
  if (!reg?.ok) return new Map();
  const { rows } = await q.query<{
    id: string;
    user_id: number;
    reason: string;
    suspended_by: string;
    suspended_at: Date | string;
  }>(
    `SELECT id::text AS id, user_id, reason, suspended_by, suspended_at
       FROM user_access_suspensions
      WHERE lifted_at IS NULL
      ORDER BY id`,
  );
  return new Map(
    rows.map((r) => [
      Number(r.user_id),
      {
        id: r.id,
        userId: Number(r.user_id),
        reason: r.reason,
        suspendedBy: r.suspended_by,
        suspendedAt:
          r.suspended_at instanceof Date ? r.suspended_at.toISOString() : new Date(String(r.suspended_at)).toISOString(),
      },
    ]),
  );
}

export async function loadOpenStaffServiceTerminationsWith(
  q: Pick<DbClient, "query">,
): Promise<Map<number, StaffServiceTerminationView>> {
  const { rows: [reg] } = await q.query<{ ok: boolean }>(
    "SELECT to_regclass('public.hr_service_terminations') IS NOT NULL AS ok",
  );
  if (!reg?.ok) return new Map();
  const { rows } = await q.query<{
    id: string;
    staff_id: number;
    effective_date: string;
    effective_at: Date | string;
    is_effective_now: boolean;
    reason: string;
    recorded_by: string;
    recorded_at: Date | string;
  }>(
    `SELECT id::text AS id,
            staff_id,
            effective_date::text AS effective_date,
            effective_at,
            (effective_at <= clock_timestamp()) AS is_effective_now,
            reason,
            recorded_by,
            recorded_at
       FROM hr_service_terminations
      WHERE reactivated_at IS NULL
      ORDER BY id`,
  );
  return new Map(
    rows.map((r) => {
      const effectiveIso =
        r.effective_at instanceof Date ? r.effective_at.toISOString() : new Date(String(r.effective_at)).toISOString();
      const recordedIso =
        r.recorded_at instanceof Date ? r.recorded_at.toISOString() : new Date(String(r.recorded_at)).toISOString();
      return [
        Number(r.staff_id),
        {
          id: r.id,
          staffId: Number(r.staff_id),
          effectiveDate: r.effective_date,
          effectiveAt: effectiveIso,
          isEffectiveNow: Boolean(r.is_effective_now),
          status: r.is_effective_now ? "effective" : "scheduled",
          reason: r.reason,
          recordedBy: r.recorded_by,
          recordedAt: recordedIso,
        },
      ];
    }),
  );
}

/**
 * Independent Security Login Suspension from Settings:
 * - Stops login and active sessions immediately with mandatory reason + audit trail.
 * - Never modifies `hr_staff.work_status`, contracts, salary, payroll, or `parties`.
 * - Strictly refuses Verified Sovereign Owner (`403`) and last active admin (`409`).
 */
export async function suspendUserLoginAccess(
  pool: DbPool = getPool(),
  input: {
    readonly targetUserId: number;
    readonly reason: unknown;
    readonly actor: { readonly userId: number; readonly username: string; readonly role: string };
  },
): Promise<UserAccessSuspensionView> {
  if (!Number.isSafeInteger(input.targetUserId) || input.targetUserId <= 0) {
    throw new StaffLifecycleError("invalid_user_id", 400, "معرّف الحساب غير صالح.");
  }
  if (input.targetUserId === input.actor.userId) {
    throw new StaffLifecycleError("self_suspension_forbidden", 409, "لا يمكنك تعليق دخول حسابك الحالي بنفسك.");
  }
  const reason = normalizeLifecycleReason(input.reason, "اذكر سبب تعليق الدخول الأمني (3 أحرف على الأقل).");

  return withTransaction(pool, async (client) => {
    const ownerUserId = await resolveProtectedOwnerUserIdOn(client);
    if (ownerUserId !== null && input.targetUserId === ownerUserId) {
      throw new StaffLifecycleError(
        "owner_account_protected",
        403,
        "حساب المالك الموثّق محمي ولا يجوز تعليق دخوله أو تعطيله.",
      );
    }

    const { rows: [target] } = await client.query<{
      id: number;
      username: string;
      role: string;
      is_active: boolean;
      authorization_mode: string | null;
    }>(
      `SELECT id, username, role, is_active, to_jsonb(u)->>'authorization_mode' AS authorization_mode
         FROM users u
        WHERE id = $1
        FOR UPDATE`,
      [input.targetUserId],
    );
    if (!target) {
      throw new StaffLifecycleError("user_not_found", 404, "الحساب غير موجود.");
    }

    if (target.role === "admin" && target.is_active) {
      const { rows: [admins] } = await client.query<{ active_admins: number }>(
        `SELECT COUNT(*)::int AS active_admins
           FROM users u
          WHERE u.role = 'admin'
            AND u.is_active = TRUE
            AND NOT EXISTS (
              SELECT 1 FROM user_access_suspensions s WHERE s.user_id = u.id AND s.lifted_at IS NULL
            )`,
      );
      if ((admins?.active_admins ?? 0) <= 1) {
        throw new StaffLifecycleError(
          "last_admin_protected",
          409,
          "لا يمكن تعليق دخول آخر مدير فاعل في النظام.",
        );
      }
    }

    const existing = await client.query<{
      id: string;
      reason: string;
      suspended_by: string;
      suspended_at: Date;
    }>(
      `SELECT id::text AS id, reason, suspended_by, suspended_at
         FROM user_access_suspensions
        WHERE user_id = $1 AND lifted_at IS NULL
        FOR UPDATE`,
      [target.id],
    );
    if (existing.rows[0]) {
      return {
        id: existing.rows[0].id,
        userId: target.id,
        reason: existing.rows[0].reason,
        suspendedBy: existing.rows[0].suspended_by,
        suspendedAt: existing.rows[0].suspended_at.toISOString(),
      };
    }

    const { rows: [inserted] } = await client.query<{
      id: string;
      suspended_at: Date;
    }>(
      `INSERT INTO user_access_suspensions (user_id, reason, suspended_by_user_id, suspended_by)
       VALUES ($1, $2, $3, $4)
       RETURNING id::text AS id, suspended_at`,
      [target.id, reason, input.actor.userId, input.actor.username],
    );

    await insertAuditRow(client, {
      action: "user.access.suspend",
      entity: "user",
      entityId: String(target.id),
      entityLabel: target.username,
      actor: input.actor.username,
      actorRole: input.actor.role,
      details: {
        userId: target.id,
        username: target.username,
        reason,
        hrWorkStatusUntouched: true,
        financialPartyUntouched: true,
      },
    });

    return {
      id: inserted.id,
      userId: target.id,
      reason,
      suspendedBy: input.actor.username,
      suspendedAt: inserted.suspended_at.toISOString(),
    };
  });
}

export async function liftUserLoginSuspension(
  pool: DbPool = getPool(),
  input: {
    readonly targetUserId: number;
    readonly reason: unknown;
    readonly actor: { readonly userId: number; readonly username: string; readonly role: string };
  },
): Promise<{ readonly lifted: boolean; readonly userId: number }> {
  if (!Number.isSafeInteger(input.targetUserId) || input.targetUserId <= 0) {
    throw new StaffLifecycleError("invalid_user_id", 400, "معرّف الحساب غير صالح.");
  }
  const reason = normalizeLifecycleReason(input.reason, "اذكر سبب رفع تعليق الدخول الأمني (3 أحرف على الأقل).");

  return withTransaction(pool, async (client) => {
    const { rows: [target] } = await client.query<{ id: number; username: string }>(
      "SELECT id, username FROM users WHERE id = $1 FOR UPDATE",
      [input.targetUserId],
    );
    if (!target) {
      throw new StaffLifecycleError("user_not_found", 404, "الحساب غير موجود.");
    }

    const updated = await client.query<{ id: string }>(
      `UPDATE user_access_suspensions
          SET lifted_at = clock_timestamp(),
              lifted_by_user_id = $2,
              lifted_by = $3,
              lift_reason = $4
        WHERE user_id = $1 AND lifted_at IS NULL
        RETURNING id::text AS id`,
      [target.id, input.actor.userId, input.actor.username, reason],
    );
    if (updated.rowCount === 0) {
      throw new StaffLifecycleError("not_suspended", 409, "لا يوجد تعليق دخول أمني نشط على هذا الحساب.");
    }

    await insertAuditRow(client, {
      action: "user.access.unsuspend",
      entity: "user",
      entityId: String(target.id),
      entityLabel: target.username,
      actor: input.actor.username,
      actorRole: input.actor.role,
      details: {
        userId: target.id,
        username: target.username,
        reason,
        permissionsUnchanged: true,
      },
    });

    return { lifted: true, userId: target.id };
  });
}

async function resolveEffectiveInstantOn(
  client: Pick<DbClient, "query">,
  input: {
    readonly effectiveAt?: unknown;
    readonly effectiveDate?: unknown;
    readonly immediate?: boolean;
  },
): Promise<{ effectiveDate: string; effectiveAtIso: string; isEffectiveNow: boolean }> {
  if (input.immediate === true || (!input.effectiveAt && !input.effectiveDate)) {
    const { rows: [nowRow] } = await client.query<{ now_iso: Date }>(
      "SELECT clock_timestamp() AS now_iso",
    );
    const nowDate = nowRow.now_iso;
    return {
      effectiveDate: clinicDateString(nowDate, CLINIC_TIME_ZONE),
      effectiveAtIso: nowDate.toISOString(),
      isEffectiveNow: true,
    };
  }

  if (typeof input.effectiveAt === "string" && input.effectiveAt.trim()) {
    const raw = input.effectiveAt.trim();
    // Local clinic datetime without offset: YYYY-MM-DDTHH:mm or YYYY-MM-DD HH:mm(:ss)
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?$/.test(raw)) {
      const normalizedLocal = raw.replace("T", " ");
      const { rows: [resolved] } = await client.query<{
        eff_at: Date;
        eff_date: string;
        due_now: boolean;
      }>(
        `SELECT ($1::timestamp AT TIME ZONE $2) AS eff_at,
                ($1::timestamp)::date::text AS eff_date,
                (($1::timestamp AT TIME ZONE $2) <= clock_timestamp()) AS due_now`,
        [normalizedLocal, CLINIC_TIME_ZONE],
      );
      return {
        effectiveDate: resolved.eff_date,
        effectiveAtIso: resolved.eff_at.toISOString(),
        isEffectiveNow: resolved.due_now,
      };
    }

    const parsed = Date.parse(raw);
    if (!Number.isFinite(parsed)) {
      throw new StaffLifecycleError("invalid_effective_at", 400, "تاريخ أو وقت سريان إنهاء الخدمة غير صالح.");
    }
    const asIso = new Date(parsed).toISOString();
    const { rows: [resolved] } = await client.query<{
      eff_at: Date;
      eff_date: string;
      due_now: boolean;
    }>(
      `SELECT $1::timestamptz AS eff_at,
              (($1::timestamptz AT TIME ZONE $2)::date)::text AS eff_date,
              ($1::timestamptz <= clock_timestamp()) AS due_now`,
      [asIso, CLINIC_TIME_ZONE],
    );
    return {
      effectiveDate: resolved.eff_date,
      effectiveAtIso: resolved.eff_at.toISOString(),
      isEffectiveNow: resolved.due_now,
    };
  }

  const rawDate = typeof input.effectiveDate === "string" ? input.effectiveDate.trim() : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
    throw new StaffLifecycleError("invalid_effective_date", 400, "أدخل تاريخ سريان صالحًا بصيغة YYYY-MM-DD.");
  }

  const { rows: [todayRow] } = await client.query<{ today: string; now_ts: Date }>(
    "SELECT (clock_timestamp() AT TIME ZONE $1)::date::text AS today, clock_timestamp() AS now_ts",
    [CLINIC_TIME_ZONE],
  );
  if (rawDate <= todayRow.today) {
    return {
      effectiveDate: rawDate,
      effectiveAtIso: todayRow.now_ts.toISOString(),
      isEffectiveNow: true,
    };
  }

  // Future clinic date takes effect at start of that clinic day (00:00:00 CLINIC_TIME_ZONE)
  const { rows: [futureRow] } = await client.query<{ eff_at: Date; due_now: boolean }>(
    `SELECT (($1::date::timestamp) AT TIME ZONE $2) AS eff_at,
            ((($1::date::timestamp) AT TIME ZONE $2) <= clock_timestamp()) AS due_now`,
    [rawDate, CLINIC_TIME_ZONE],
  );
  return {
    effectiveDate: rawDate,
    effectiveAtIso: futureRow.eff_at.toISOString(),
    isEffectiveNow: futureRow.due_now,
  };
}

/**
 * Independent HR Service Termination:
 * - Records mandatory reason and clinic-timezone `effective_at` / `effective_date`.
 * - Protects Verified Sovereign Owner (`403`) across both `hr_staff.user_id` and `hr_staff_account_links`.
 * - Future `effective_at` does NOT cut off login, sessions, or clinical work prematurely;
 *   when `effective_at <= clock_timestamp()` arrives, real-time server checks block login,
 *   pre-existing sessions, protected operations, and new clinical assignments even with Cron stopped!
 * - Preserves `parties`, `hr_staff`, unpaid `payables`, payroll items, and historical commissions.
 */
export async function terminateStaffService(
  pool: DbPool = getPool(),
  input: {
    readonly staffId: number;
    readonly reason: unknown;
    readonly effectiveAt?: unknown;
    readonly effectiveDate?: unknown;
    readonly immediate?: boolean;
    readonly actor: { readonly userId: number; readonly username: string; readonly role: string };
  },
): Promise<StaffServiceTerminationView> {
  if (!Number.isSafeInteger(input.staffId) || input.staffId <= 0) {
    throw new StaffLifecycleError("invalid_staff_id", 400, "معرّف ملف الموظف غير صالح.");
  }
  const reason = normalizeLifecycleReason(input.reason, "اذكر سبب إنهاء الخدمة (3 أحرف على الأقل).");

  return withTransaction(pool, async (client) => {
    const { rows: [staff] } = await client.query<{
      id: number;
      full_name: string;
      user_id: number | null;
      work_status: string;
      end_date: string | null;
    }>(
      `SELECT id, full_name, user_id, work_status, end_date::text AS end_date
         FROM hr_staff
        WHERE id = $1
        FOR UPDATE`,
      [input.staffId],
    );
    if (!staff) {
      throw new StaffLifecycleError("staff_not_found", 404, "ملف الموظف غير موجود.");
    }

    const ownerUserId = await resolveProtectedOwnerUserIdOn(client);
    if (ownerUserId !== null) {
      const { rows: [ownerLink] } = await client.query<{ linked_to_owner: boolean }>(
        `SELECT ($2::int = $1::int OR EXISTS (
           SELECT 1 FROM hr_staff_account_links
            WHERE staff_id = $3 AND user_id = $1 AND closed_at IS NULL
         )) AS linked_to_owner`,
        [ownerUserId, staff.user_id, staff.id],
      );
      if (ownerLink?.linked_to_owner) {
        throw new StaffLifecycleError(
          "owner_account_protected",
          403,
          "حساب المالك الموثّق محمي ولا يجوز إنهاء خدمته أو عزله عبر هذا المسار.",
        );
      }
    }

    const timing = await resolveEffectiveInstantOn(client, input);

    const existingOpen = await client.query<{ id: string }>(
      "SELECT id::text AS id FROM hr_service_terminations WHERE staff_id = $1 AND reactivated_at IS NULL FOR UPDATE",
      [staff.id],
    );

    let terminationId: string;
    let recordedAtIso: string;
    if (existingOpen.rows[0]) {
      const { rows: [updated] } = await client.query<{ id: string; recorded_at: Date }>(
        `UPDATE hr_service_terminations
            SET effective_date = $2::date,
                effective_at = $3::timestamptz,
                reason = $4,
                recorded_by_user_id = $5,
                recorded_by = $6,
                recorded_at = clock_timestamp()
          WHERE id = $1::bigint
          RETURNING id::text AS id, recorded_at`,
        [
          existingOpen.rows[0].id,
          timing.effectiveDate,
          timing.effectiveAtIso,
          reason,
          input.actor.userId,
          input.actor.username,
        ],
      );
      terminationId = updated.id;
      recordedAtIso = updated.recorded_at.toISOString();
    } else {
      const { rows: [inserted] } = await client.query<{ id: string; recorded_at: Date }>(
        `INSERT INTO hr_service_terminations (
           staff_id, effective_date, effective_at, reason, recorded_by_user_id, recorded_by
         ) VALUES ($1, $2::date, $3::timestamptz, $4, $5, $6)
         RETURNING id::text AS id, recorded_at`,
        [
          staff.id,
          timing.effectiveDate,
          timing.effectiveAtIso,
          reason,
          input.actor.userId,
          input.actor.username,
        ],
      );
      terminationId = inserted.id;
      recordedAtIso = inserted.recorded_at.toISOString();
    }

    if (timing.isEffectiveNow && (staff.work_status !== "ended" || staff.end_date !== timing.effectiveDate)) {
      await client.query(
        `UPDATE hr_staff
            SET work_status = 'ended',
                end_date = $2::date,
                updated_at = clock_timestamp()
          WHERE id = $1`,
        [staff.id, timing.effectiveDate],
      );
      await client.query(
        `INSERT INTO hr_staff_changes (staff_id, actor, actor_role, action, field, old_value, new_value, reason)
         VALUES ($1, $2, $3, 'update', 'work_status', $4, 'ended', $5)`,
        [staff.id, input.actor.username, input.actor.role, staff.work_status, reason],
      );
    }

    await insertAuditRow(client, {
      action: "hr.staff.terminate",
      entity: "hr_staff",
      entityId: String(staff.id),
      entityLabel: staff.full_name,
      actor: input.actor.username,
      actorRole: input.actor.role,
      details: {
        staffId: staff.id,
        terminationId,
        effectiveDate: timing.effectiveDate,
        effectiveAt: timing.effectiveAtIso,
        status: timing.isEffectiveNow ? "effective" : "scheduled",
        reason,
        entitlementsPreserved: true,
        partyPreserved: true,
      },
    });

    return {
      id: terminationId,
      staffId: staff.id,
      effectiveDate: timing.effectiveDate,
      effectiveAt: timing.effectiveAtIso,
      isEffectiveNow: timing.isEffectiveNow,
      status: timing.isEffectiveNow ? "effective" : "scheduled",
      reason,
      recordedBy: input.actor.username,
      recordedAt: recordedAtIso,
    };
  });
}

/**
 * Authorized Reactivation of a Service-Terminated Staff Profile:
 * - Requires explicit authorization + mandatory reason + audit trail.
 * - Closes the open `hr_service_terminations` row and sets `hr_staff.work_status = 'active'` (`end_date = NULL`).
 * - Never auto-restores old custom permissions or lifts an independent security login suspension!
 */
export async function reactivateStaffService(
  pool: DbPool = getPool(),
  input: {
    readonly staffId: number;
    readonly reason: unknown;
    readonly actor: { readonly userId: number; readonly username: string; readonly role: string };
  },
): Promise<{ readonly reactivated: true; readonly staffId: number }> {
  if (!Number.isSafeInteger(input.staffId) || input.staffId <= 0) {
    throw new StaffLifecycleError("invalid_staff_id", 400, "معرّف ملف الموظف غير صالح.");
  }
  const reason = normalizeLifecycleReason(input.reason, "اذكر سبب إعادة تفعيل الخدمة (3 أحرف على الأقل).");

  return withTransaction(pool, async (client) => {
    const { rows: [staff] } = await client.query<{
      id: number;
      full_name: string;
      work_status: string;
    }>(
      "SELECT id, full_name, work_status FROM hr_staff WHERE id = $1 FOR UPDATE",
      [input.staffId],
    );
    if (!staff) {
      throw new StaffLifecycleError("staff_not_found", 404, "ملف الموظف غير موجود.");
    }

    const closed = await client.query<{ id: string }>(
      `UPDATE hr_service_terminations
          SET reactivated_at = clock_timestamp(),
              reactivated_by_user_id = $2,
              reactivated_by = $3,
              reactivation_reason = $4
        WHERE staff_id = $1 AND reactivated_at IS NULL
        RETURNING id::text AS id`,
      [staff.id, input.actor.userId, input.actor.username, reason],
    );
    if (closed.rowCount === 0 && staff.work_status !== "ended") {
      throw new StaffLifecycleError("not_terminated", 409, "لا يوجد إنهاء خدمة نشط أو مجدول لهذا الملف.");
    }

    if (staff.work_status === "ended") {
      await client.query(
        `UPDATE hr_staff
            SET work_status = 'active',
                end_date = NULL,
                updated_at = clock_timestamp()
          WHERE id = $1`,
        [staff.id],
      );
      await client.query(
        `INSERT INTO hr_staff_changes (staff_id, actor, actor_role, action, field, old_value, new_value, reason)
         VALUES ($1, $2, $3, 'update', 'work_status', 'ended', 'active', $4)`,
        [staff.id, input.actor.username, input.actor.role, reason],
      );
    }

    await insertAuditRow(client, {
      action: "hr.staff.reactivate",
      entity: "hr_staff",
      entityId: String(staff.id),
      entityLabel: staff.full_name,
      actor: input.actor.username,
      actorRole: input.actor.role,
      details: {
        staffId: staff.id,
        terminationId: closed.rows[0]?.id ?? null,
        reason,
        oldPermissionsAutoRestored: false,
      },
    });

    return { reactivated: true, staffId: staff.id };
  });
}

/** Optional synchronization helper (e.g. for periodic sync); enforcement NEVER waits for this. */
export async function syncDueServiceTerminationsOn(
  client: Pick<DbClient, "query">,
): Promise<number> {
  const { rows: [reg] } = await client.query<{ ok: boolean }>(
    "SELECT to_regclass('public.hr_service_terminations') IS NOT NULL AS ok",
  );
  if (!reg?.ok) return 0;
  const updated = await client.query<{ id: number }>(
    `UPDATE hr_staff s
        SET work_status = 'ended',
            end_date = COALESCE(s.end_date, t.effective_date),
            updated_at = clock_timestamp()
       FROM hr_service_terminations t
      WHERE t.staff_id = s.id
        AND t.reactivated_at IS NULL
        AND t.effective_at <= clock_timestamp()
        AND s.work_status <> 'ended'
      RETURNING s.id`,
  );
  return updated.rowCount ?? 0;
}
