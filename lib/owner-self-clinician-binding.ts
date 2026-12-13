import { createHash, randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import {
  createSessionToken,
  SESSION_COOKIE,
  SESSION_DURATION_MS,
  sessionCredentialVersion,
  type SessionPayload,
} from "./auth";
import { NO_STORE } from "./canonical-patient-http";
import { ensureSchema, getPool, insertAuditRow, type DbClient, type DbPool } from "./db";
import { HR_DEPARTMENTS, type HrDepartment } from "./hr-shared";
import { bodyErrorResponse, readJsonBody } from "./http-body";
import { readStaffEntryMode, staffLifecycleLockKey } from "./legacy-staff-schema.mjs";
import { JSON_BODY_LIMIT_BYTES } from "./security-limits";
import { requireSession } from "./session";
import {
  loadLockedIssuanceAuthority,
  loadLockedSessionAuthority,
} from "./staff-authority-proof-internal";
import { staffAdmissionRefusal } from "./staff-capability-editor";
import { revalidateVerifiedDurableSession, type VerifiedDurableSession } from "./staff-durable-session";
import { currentStaffEntryMode } from "./staff-entry-mode";
import { staffIdentitySchemaName } from "./staff-identity-substrate-schema.mjs";
import { selectRequestStaffEnvelope } from "./staff-session-admission";
import { withIsolation } from "./transactions";
import { readExplicitOwner } from "./verified-owner-binding";

export class OwnerSelfClinicianBindingError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "OwnerSelfClinicianBindingError";
  }
}

export interface OwnerSelfClinicianBindingStatus {
  readonly entryMode: "legacy" | "canonical";
  readonly ownerUserId: number;
  readonly ownerUsername: string;
  readonly ownerDisplayName: string;
  readonly ownerRole: string;
  readonly currentRevision: string;
  readonly currentBinding: {
    readonly clinicianPartyId: number | null;
    readonly clinicianPartyName: string | null;
    readonly specialty: string | null;
    readonly hrStaffId: number | null;
    readonly hrFullName: string | null;
    readonly hrJobTitle: string | null;
    readonly hrDepartment: string | null;
    readonly hrContractKind: string | null;
    readonly identityRevision: number;
  };
  readonly availableDoctorParties: ReadonlyArray<{
    readonly id: number;
    readonly name: string;
    readonly phone: string | null;
    readonly claimedByUserId: number | null;
    readonly claimedByStaffId: number | null;
    readonly selectableForOwner: boolean;
  }>;
  readonly availableOwnerStaffCandidates: ReadonlyArray<{
    readonly id: number;
    readonly fullName: string;
    readonly jobTitle: string;
    readonly department: string;
    readonly contractKind: string;
    readonly linkedUserId: number | null;
    readonly linkedPartyId: number | null;
  }>;
}

export interface ParsedOwnerSelfClinicianBindingInput {
  readonly idempotencyKey: string;
  readonly expectedRevision: string;
  readonly reason: string;
  readonly party:
    | {
        readonly mode: "link_existing";
        readonly clinicianPartyId: number;
        readonly specialty: string | null;
      }
    | {
        readonly mode: "create_new";
        readonly name: string;
        readonly specialty: string | null;
        readonly phone: string | null;
      };
  readonly staff:
    | {
        readonly mode: "create_or_update";
        readonly fullName: string;
        readonly jobTitle: string;
        readonly department: HrDepartment;
        readonly phone: string | null;
        readonly hireDate: string | null;
      }
    | {
        readonly mode: "link_existing";
        readonly staffId: number;
        readonly jobTitle: string | null;
      };
}

export interface OwnerSelfClinicianBindingResult {
  readonly ok: true;
  readonly replayed: boolean;
  readonly runId: string;
  readonly idempotencyKey: string;
  readonly ownerUserId: number;
  readonly clinicianPartyId: number;
  readonly clinicianPartyIdBefore: number | null;
  readonly hrStaffId: number;
  readonly hrStaffIdBefore: number | null;
  readonly identityRevision: number;
  readonly nextExpectedRevision: string;
  readonly requiresFreshLogin: boolean;
  readonly summaryAr: string;
}

const FORBIDDEN_KEYS = [
  "role",
  "roleLabel",
  "isActive",
  "is_active",
  "active",
  "password",
  "passwordHash",
  "password_hash",
  "temporaryPassword",
  "permissions",
  "grants",
  "patientScope",
  "appointmentScope",
  "isOwner",
  "owner",
  "authorizationMode",
  "authorization_mode",
  "commissionPercent",
  "commission_percent",
  "commissionConfig",
  "commission_config",
  "salaryAmountMinor",
  "salary_amount_minor",
] as const;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const IDEMPOTENCY_RE = /^[A-Za-z0-9._:-]{8,110}$/;
const REVISION_RE = /^[0-9a-f]{64}$/;

function posInt(raw: unknown): number | null {
  const n =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^[1-9]\d*$/.test(raw.trim())
        ? Number(raw.trim())
        : NaN;
  return Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647 ? n : null;
}

function sha256Hex(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function parseOwnerSelfClinicianBindingInput(
  raw: unknown,
): ParsedOwnerSelfClinicianBindingInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new OwnerSelfClinicianBindingError("invalid_body", 400, "بيانات طلب ربط المالك غير صالحة.");
  }
  const body = raw as Record<string, unknown>;
  for (const key of FORBIDDEN_KEYS) {
    if (Object.hasOwn(body, key) && body[key] !== undefined) {
      throw new OwnerSelfClinicianBindingError(
        "forbidden_owner_mutation_field",
        403,
        "يُمنع تمرير حقول الدور أو التفعيل أو الصلاحيات أو كلمة المرور أو العمولة أو الراتب في مسار ربط المالك.",
      );
    }
  }

  const idempotencyKey = typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
  if (!IDEMPOTENCY_RE.test(idempotencyKey)) {
    throw new OwnerSelfClinicianBindingError(
      "invalid_idempotency_key",
      400,
      "مفتاح منع التكرار (idempotencyKey) مطلوب بطول 8 إلى 110 محارف صالحة.",
    );
  }

  const expectedRevision =
    typeof body.expectedRevision === "string" ? body.expectedRevision.trim().toLowerCase() : "";
  if (!REVISION_RE.test(expectedRevision)) {
    throw new OwnerSelfClinicianBindingError(
      "invalid_expected_revision",
      400,
      "بصمة المراجعة المتوقعة (expectedRevision) مطلوبة بصيغة SHA-256 صالحة.",
    );
  }

  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (reason.length < 3 || reason.length > 500) {
    throw new OwnerSelfClinicianBindingError(
      "invalid_reason",
      400,
      "أدخل سببًا توثيقيًا واضحًا لربط المالك (3 إلى 500 حرف).",
    );
  }

  const rawParty =
    body.party && typeof body.party === "object" && !Array.isArray(body.party)
      ? (body.party as Record<string, unknown>)
      : null;
  if (!rawParty) {
    throw new OwnerSelfClinicianBindingError("invalid_party", 400, "حدد خيار ربط أو إنشاء جهة الطبيب.");
  }
  for (const key of FORBIDDEN_KEYS) {
    if (Object.hasOwn(rawParty, key) && rawParty[key] !== undefined) {
      throw new OwnerSelfClinicianBindingError(
        "forbidden_owner_mutation_field",
        403,
        "لا يُسمح بتمرير نسبة عمولة افتراضية أو حقول محمية عند إنشاء جهة الطبيب للمالك.",
      );
    }
  }

  const specialty =
    typeof rawParty.specialty === "string" && rawParty.specialty.trim()
      ? rawParty.specialty.trim().slice(0, 120)
      : null;

  let party: ParsedOwnerSelfClinicianBindingInput["party"];
  if (rawParty.mode === "link_existing") {
    const clinicianPartyId = posInt(rawParty.clinicianPartyId);
    if (!clinicianPartyId) {
      throw new OwnerSelfClinicianBindingError(
        "invalid_clinician_party_id",
        400,
        "اختر جهة الطبيب القائمة بمعرّف رقمي صريح (clinicianPartyId).",
      );
    }
    party = { mode: "link_existing", clinicianPartyId, specialty };
  } else if (rawParty.mode === "create_new") {
    const name = typeof rawParty.name === "string" ? rawParty.name.trim() : "";
    if (name.length < 2 || name.length > 120) {
      throw new OwnerSelfClinicianBindingError(
        "invalid_party_name",
        400,
        "أدخل اسم جهة الطبيب الجديدة (من حرفين إلى 120 حرفًا).",
      );
    }
    const phone =
      typeof rawParty.phone === "string" && rawParty.phone.trim()
        ? rawParty.phone.trim().slice(0, 40)
        : null;
    party = { mode: "create_new", name, specialty, phone };
  } else {
    throw new OwnerSelfClinicianBindingError(
      "invalid_party_mode",
      400,
      "وضع جهة الطبيب يجب أن يكون link_existing أو create_new.",
    );
  }

  const rawStaff =
    body.staff && typeof body.staff === "object" && !Array.isArray(body.staff)
      ? (body.staff as Record<string, unknown>)
      : null;
  if (!rawStaff) {
    throw new OwnerSelfClinicianBindingError(
      "invalid_staff",
      400,
      "حدد بيانات ملف الموارد البشرية للمالك.",
    );
  }
  for (const key of FORBIDDEN_KEYS) {
    if (Object.hasOwn(rawStaff, key) && rawStaff[key] !== undefined) {
      throw new OwnerSelfClinicianBindingError(
        "forbidden_owner_mutation_field",
        403,
        "لا يُسمح بتمرير راتب افتراضي أو حقول محمية في ملف الموارد البشرية للمالك.",
      );
    }
  }
  if (
    Object.hasOwn(rawStaff, "contractKind")
    && rawStaff.contractKind !== undefined
    && rawStaff.contractKind !== "unspecified"
  ) {
    throw new OwnerSelfClinicianBindingError(
      "invalid_contract_kind",
      400,
      "ملف الموارد البشرية للمالك يُربط بنوع تعاقد «شروط غير موثّقة بعد» (unspecified) دون افتراض راتب.",
    );
  }

  let staff: ParsedOwnerSelfClinicianBindingInput["staff"];
  if (rawStaff.mode === "link_existing") {
    const staffId = posInt(rawStaff.staffId);
    if (!staffId) {
      throw new OwnerSelfClinicianBindingError(
        "invalid_staff_id",
        400,
        "اختر ملف الموارد البشرية القائم بمعرّف رقمي صريح (staffId).",
      );
    }
    const jobTitle =
      typeof rawStaff.jobTitle === "string" && rawStaff.jobTitle.trim()
        ? rawStaff.jobTitle.trim().slice(0, 80)
        : null;
    staff = { mode: "link_existing", staffId, jobTitle };
  } else if (rawStaff.mode === "create_or_update") {
    const fullName = typeof rawStaff.fullName === "string" ? rawStaff.fullName.trim() : "";
    if (fullName.length < 2 || fullName.length > 120) {
      throw new OwnerSelfClinicianBindingError(
        "invalid_staff_full_name",
        400,
        "أدخل الاسم الكامل لملف الموارد البشرية للمالك (من حرفين إلى 120 حرفًا).",
      );
    }
    const jobTitle =
      typeof rawStaff.jobTitle === "string" && rawStaff.jobTitle.trim()
        ? rawStaff.jobTitle.trim().slice(0, 80)
        : "استشاري تقويم الأسنان";
    const depRaw = typeof rawStaff.department === "string" ? rawStaff.department : "doctors";
    const department: HrDepartment = (HR_DEPARTMENTS as readonly string[]).includes(depRaw)
      ? (depRaw as HrDepartment)
      : "doctors";
    const phone =
      typeof rawStaff.phone === "string" && rawStaff.phone.trim()
        ? rawStaff.phone.trim().slice(0, 40)
        : null;
    let hireDate: string | null = null;
    if (rawStaff.hireDate !== undefined && rawStaff.hireDate !== null && rawStaff.hireDate !== "") {
      if (typeof rawStaff.hireDate !== "string" || !DATE_RE.test(rawStaff.hireDate.trim())) {
        throw new OwnerSelfClinicianBindingError(
          "invalid_hire_date",
          400,
          "تاريخ المباشرة يجب أن يكون بصيغة YYYY-MM-DD.",
        );
      }
      hireDate = rawStaff.hireDate.trim();
    }
    staff = { mode: "create_or_update", fullName, jobTitle, department, phone, hireDate };
  } else {
    throw new OwnerSelfClinicianBindingError(
      "invalid_staff_mode",
      400,
      "وضع ملف الموارد البشرية يجب أن يكون create_or_update أو link_existing.",
    );
  }

  return {
    idempotencyKey,
    expectedRevision,
    reason,
    party,
    staff,
  };
}

async function readTrashedStaffIdSet(client: Pick<DbClient, "query">, s: string): Promise<Set<number>> {
  const { rows: [reg] } = await client.query<{ has_settings: boolean }>(
    `SELECT to_regclass($1) IS NOT NULL AS has_settings`,
    [`${s}.hr_settings`],
  );
  if (!reg?.has_settings) return new Set();
  const { rows } = await client.query<{ entity_id: number }>(
    `SELECT (item->>'entityId')::int AS entity_id
       FROM ${s}.hr_settings hst,
            jsonb_array_elements(COALESCE(hst.value->'items', '[]'::jsonb)) item
      WHERE hst.key = 'owner_hr_trash_bin_v1'
        AND item->>'restoredAt' IS NULL
        AND item->>'entityKind' = 'hr_staff'`,
  );
  return new Set(rows.map((r) => Number(r.entity_id)).filter((n) => Number.isSafeInteger(n) && n > 0));
}

async function ensureIdentityTablesAvailable(
  client: Pick<DbClient, "query">,
  s: string,
): Promise<void> {
  const { rows: [probe] } = await client.query<{ ready: boolean }>(
    `SELECT to_regclass($1) IS NOT NULL
        AND to_regclass($2) IS NOT NULL
        AND to_regclass($3) IS NOT NULL
        AND to_regclass($4) IS NOT NULL
        AND to_regclass($5) IS NOT NULL AS ready`,
    [
      `${s}.hr_onboarding_runs`,
      `${s}.hr_identity_import_runs`,
      `${s}.hr_identity_events`,
      `${s}.hr_staff_account_links`,
      `${s}.hr_staff_party_links`,
    ],
  );
  if (!probe?.ready) {
    throw new OwnerSelfClinicianBindingError(
      "identity_schema_unavailable",
      503,
      "جداول ربط الهوية (0107) غير مفعّلة على هذه القاعدة بعد.",
    );
  }
}

async function verifyLegacyProtectedOwner(
  client: DbClient,
  session: SessionPayload | null | undefined,
  s: string,
  forUpdate: boolean,
): Promise<{
  userId: number;
  username: string;
  displayName: string;
  role: string;
}> {
  if (
    !session
    || !Number.isSafeInteger(session.userId)
    || session.userId <= 0
    || typeof session.username !== "string"
    || !session.username.trim()
    || typeof session.credentialVersion !== "string"
    || !session.credentialVersion
    || typeof session.expiresAt !== "number"
    || session.expiresAt <= Date.now()
  ) {
    throw new OwnerSelfClinicianBindingError("unauthenticated", 401, "انتهت الجلسة. سجّل الدخول من جديد.");
  }

  const lockSql = forUpdate ? "FOR UPDATE" : "FOR SHARE";
  const { rows: [user] } = await client.query<{
    id: number;
    username: string;
    display_name: string | null;
    role: string;
    is_active: boolean;
    password_hash: string;
  }>(
    `SELECT id, username, display_name, role, is_active, password_hash
       FROM ${s}.users
      WHERE id = $1
      LIMIT 1
      ${lockSql}`,
    [session.userId],
  );
  if (
    !user
    || !user.is_active
    || user.username.toLowerCase() !== session.username.toLowerCase()
    || sessionCredentialVersion(user.password_hash) !== session.credentialVersion
  ) {
    throw new OwnerSelfClinicianBindingError("unauthenticated", 401, "انتهت الجلسة. سجّل الدخول من جديد.");
  }
  if (user.role !== "admin") {
    throw new OwnerSelfClinicianBindingError(
      "forbidden_not_protected_owner",
      403,
      "هذا المسار محصور حصريًا بحساب المالك المحمي الموثّق.",
    );
  }
  const explicitOwner = await readExplicitOwner(client);
  if (!explicitOwner || explicitOwner.ownerUserId !== user.id) {
    throw new OwnerSelfClinicianBindingError(
      "forbidden_not_protected_owner",
      403,
      "هذا المسار محصور حصريًا بحساب المالك المحمي الموثّق.",
    );
  }
  return {
    userId: Number(user.id),
    username: user.username,
    displayName: user.display_name || user.username,
    role: user.role,
  };
}

async function loadOwnerBindingStateOn(
  client: DbClient,
  ownerUserId: number,
  entryMode: "legacy" | "canonical",
  s: string,
  lockForUpdate: boolean,
): Promise<OwnerSelfClinicianBindingStatus> {
  const lockSql = lockForUpdate ? "FOR UPDATE" : "FOR SHARE";
  const { rows: [ownerRow] } = await client.query<{
    id: number;
    username: string;
    display_name: string | null;
    role: string;
    party_id: number | null;
    specialty: string | null;
    authorization_epoch?: string;
  }>(
    entryMode === "canonical"
      ? `SELECT id, username, display_name, role, party_id, specialty, authorization_epoch::text AS authorization_epoch
           FROM ${s}.users
          WHERE id = $1
          ${lockSql}`
      : `SELECT id, username, display_name, role, party_id, specialty
           FROM ${s}.users
          WHERE id = $1
          ${lockSql}`,
    [ownerUserId],
  );
  if (!ownerRow) {
    throw new OwnerSelfClinicianBindingError("owner_not_found", 404, "حساب المالك غير موجود.");
  }

  const trashedStaffIds = await readTrashedStaffIdSet(client, s);

  const { rows: ownerStaffRows } = await client.query<{
    id: number;
    full_name: string;
    job_title: string | null;
    department: string;
    contract_kind: string;
    identity_revision: number;
    user_id: number | null;
  }>(
    `SELECT DISTINCT st.id, st.full_name, st.job_title, st.department, st.contract_kind,
            COALESCE(st.identity_revision, 0)::int AS identity_revision, st.user_id
       FROM ${s}.hr_staff st
       LEFT JOIN ${s}.hr_staff_account_links al
         ON al.staff_id = st.id AND al.closed_at IS NULL
      WHERE st.user_id = $1 OR al.user_id = $1
      ORDER BY st.id ASC`,
    [ownerUserId],
  );
  const currentOwnerStaff = ownerStaffRows.find((r) => !trashedStaffIds.has(Number(r.id))) ?? null;
  if (lockForUpdate && currentOwnerStaff) {
    await client.query(`SELECT id FROM ${s}.hr_staff WHERE id = $1 FOR UPDATE`, [currentOwnerStaff.id]);
  }

  let currentStaffPartyId: number | null = null;
  if (currentOwnerStaff) {
    const { rows: [pl] } = await client.query<{ party_id: number }>(
      `SELECT party_id FROM ${s}.hr_staff_party_links WHERE staff_id = $1 AND closed_at IS NULL LIMIT 1`,
      [currentOwnerStaff.id],
    );
    currentStaffPartyId = pl ? Number(pl.party_id) : null;
  }

  let clinicianPartyName: string | null = null;
  if (ownerRow.party_id !== null) {
    const { rows: [pRow] } = await client.query<{ name: string }>(
      `SELECT name FROM ${s}.parties WHERE id = $1 LIMIT 1`,
      [ownerRow.party_id],
    );
    clinicianPartyName = pRow?.name ?? null;
  }

  const currentRevision = sha256Hex([
    "owner-self-clinician-v1",
    entryMode,
    Number(ownerRow.id),
    ownerRow.party_id === null ? null : Number(ownerRow.party_id),
    ownerRow.authorization_epoch ?? "legacy",
    currentOwnerStaff ? Number(currentOwnerStaff.id) : null,
    currentOwnerStaff ? Number(currentOwnerStaff.identity_revision) : 0,
    currentStaffPartyId,
  ]);

  const { rows: doctorParties } = await client.query<{
    id: number;
    name: string;
    phone: string | null;
    claimed_by_user_id: number | null;
    claimed_by_staff_id: number | null;
  }>(
    `SELECT p.id, p.name, p.phone,
            (SELECT u.id FROM ${s}.users u WHERE u.party_id = p.id ORDER BY u.id ASC LIMIT 1) AS claimed_by_user_id,
            (SELECT pl.staff_id FROM ${s}.hr_staff_party_links pl WHERE pl.party_id = p.id AND pl.closed_at IS NULL LIMIT 1) AS claimed_by_staff_id
       FROM ${s}.parties p
      WHERE p.kind = 'doctor' AND p.is_active = TRUE
      ORDER BY p.id ASC`,
  );

  const { rows: staffCandidates } = await client.query<{
    id: number;
    full_name: string;
    job_title: string | null;
    department: string;
    contract_kind: string;
    user_id: number | null;
    linked_user_id: number | null;
    linked_party_id: number | null;
  }>(
    `SELECT st.id, st.full_name, st.job_title, st.department, st.contract_kind, st.user_id,
            (SELECT al.user_id FROM ${s}.hr_staff_account_links al WHERE al.staff_id = st.id AND al.closed_at IS NULL LIMIT 1) AS linked_user_id,
            (SELECT pl.party_id FROM ${s}.hr_staff_party_links pl WHERE pl.staff_id = st.id AND pl.closed_at IS NULL LIMIT 1) AS linked_party_id
       FROM ${s}.hr_staff st
      WHERE st.work_status <> 'ended'
      ORDER BY st.id ASC`,
  );

  const ownerStaffId = currentOwnerStaff ? Number(currentOwnerStaff.id) : null;

  return {
    entryMode,
    ownerUserId: Number(ownerRow.id),
    ownerUsername: ownerRow.username,
    ownerDisplayName: ownerRow.display_name || ownerRow.username,
    ownerRole: ownerRow.role,
    currentRevision,
    currentBinding: {
      clinicianPartyId: ownerRow.party_id === null ? null : Number(ownerRow.party_id),
      clinicianPartyName,
      specialty: ownerRow.specialty ?? null,
      hrStaffId: ownerStaffId,
      hrFullName: currentOwnerStaff?.full_name ?? null,
      hrJobTitle: currentOwnerStaff?.job_title ?? null,
      hrDepartment: currentOwnerStaff?.department ?? null,
      hrContractKind: currentOwnerStaff?.contract_kind ?? null,
      identityRevision: currentOwnerStaff ? Number(currentOwnerStaff.identity_revision) : 0,
    },
    availableDoctorParties: doctorParties.map((p) => {
      const claimedUser = p.claimed_by_user_id === null ? null : Number(p.claimed_by_user_id);
      const claimedStaff = p.claimed_by_staff_id === null ? null : Number(p.claimed_by_staff_id);
      const selectableForOwner =
        (claimedUser === null || claimedUser === Number(ownerRow.id))
        && (claimedStaff === null || (ownerStaffId !== null && claimedStaff === ownerStaffId));
      return {
        id: Number(p.id),
        name: p.name,
        phone: p.phone ?? null,
        claimedByUserId: claimedUser,
        claimedByStaffId: claimedStaff,
        selectableForOwner,
      };
    }),
    availableOwnerStaffCandidates: staffCandidates
      .filter((st) => {
        if (trashedStaffIds.has(Number(st.id))) return false;
        const effectiveUser =
          st.linked_user_id !== null
            ? Number(st.linked_user_id)
            : st.user_id !== null
              ? Number(st.user_id)
              : null;
        return effectiveUser === null || effectiveUser === Number(ownerRow.id);
      })
      .map((st) => ({
        id: Number(st.id),
        fullName: st.full_name,
        jobTitle: st.job_title ?? "",
        department: st.department,
        contractKind: st.contract_kind,
        linkedUserId:
          st.linked_user_id !== null
            ? Number(st.linked_user_id)
            : st.user_id !== null
              ? Number(st.user_id)
              : null,
        linkedPartyId: st.linked_party_id === null ? null : Number(st.linked_party_id),
      })),
  };
}

export async function readOwnerSelfClinicianBindingStatusOn(
  pool: DbPool,
  options: {
    readonly legacySession?: SessionPayload | null;
    readonly canonicalSession?: VerifiedDurableSession | null;
    readonly schema?: string;
  },
): Promise<OwnerSelfClinicianBindingStatus> {
  const s = staffIdentitySchemaName(options.schema ?? "public");
  return withIsolation(pool, "READ COMMITTED", async (client) => {
    await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [
      staffLifecycleLockKey(s),
    ]);
    await ensureIdentityTablesAvailable(client, s);
    const mode = (await readStaffEntryMode(client, s)) === "canonical" ? "canonical" : "legacy";
    if (mode === "canonical") {
      if (!options.canonicalSession) {
        throw new OwnerSelfClinicianBindingError(
          "canonical_session_required",
          403,
          "يتطلب هذا المسار جلسة الهوية الموحّدة المختومة للمالك المحمي.",
        );
      }
      const proof = await loadLockedSessionAuthority(client, options.canonicalSession, s);
      if (!proof.access.isOwner || proof.user.id !== proof.ownerUserId) {
        throw new OwnerSelfClinicianBindingError(
          "forbidden_not_protected_owner",
          403,
          "هذا المسار محصور حصريًا بحساب المالك المحمي الموثّق.",
        );
      }
      return loadOwnerBindingStateOn(client, proof.ownerUserId, "canonical", s, false);
    }

    const ownerActor = await verifyLegacyProtectedOwner(client, options.legacySession, s, false);
    return loadOwnerBindingStateOn(client, ownerActor.userId, "legacy", s, false);
  });
}

export async function commitOwnerSelfClinicianBindingOn(
  pool: DbPool,
  rawInput: unknown,
  options: {
    readonly legacySession?: SessionPayload | null;
    readonly canonicalSession?: VerifiedDurableSession | null;
    readonly schema?: string;
  },
): Promise<OwnerSelfClinicianBindingResult> {
  const s = staffIdentitySchemaName(options.schema ?? "public");

  return withIsolation(pool, "READ COMMITTED", async (client) => {
    await client.query("SAVEPOINT owner_self_clinician_tx_check");
    await client.query("RELEASE SAVEPOINT owner_self_clinician_tx_check");
    await client.query("SET LOCAL lock_timeout = '5s'");

    // Hold exclusive lifecycle fence so mode and canonical authority cannot race.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      staffLifecycleLockKey(s),
    ]);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('owner-self-clinician-binding-v1', 0))");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('hr-person-identity-v1', 0))");

    const mode = (await readStaffEntryMode(client, s)) === "canonical" ? "canonical" : "legacy";
    let ownerUserId: number;
    let ownerUsername: string;
    let canonicalEpochBefore: string | null = null;

    if (mode === "canonical") {
      if (!options.canonicalSession) {
        throw new OwnerSelfClinicianBindingError(
          "canonical_session_required",
          403,
          "يتطلب هذا المسار جلسة الهوية الموحّدة المختومة للمالك المحمي.",
        );
      }
      const proof = await loadLockedSessionAuthority(client, options.canonicalSession, s);
      if (!proof.access.isOwner || proof.user.id !== proof.ownerUserId) {
        throw new OwnerSelfClinicianBindingError(
          "forbidden_not_protected_owner",
          403,
          "هذا المسار محصور حصريًا بحساب المالك المحمي الموثّق.",
        );
      }
      ownerUserId = proof.ownerUserId;
      ownerUsername = proof.user.username;
      canonicalEpochBefore = proof.user.authorizationEpoch;
    } else {
      const legacyOwner = await verifyLegacyProtectedOwner(client, options.legacySession, s, true);
      ownerUserId = legacyOwner.userId;
      ownerUsername = legacyOwner.username;
    }

    await ensureIdentityTablesAvailable(client, s);

    // Parse & validate request body ONLY after proving caller is the Protected Owner (TD-04 auth-before-validation)
    const parsed = parseOwnerSelfClinicianBindingInput(rawInput);
    const runKey = `ownself:${parsed.idempotencyKey}`.slice(0, 128);
    const intentDigest = sha256Hex({
      op: "owner.self_clinician_binding.v1",
      party: parsed.party,
      staff: parsed.staff,
      reason: parsed.reason,
    });

    // 1. Idempotency replay check (precedes CAS check so identical retries replay cleanly)
    const { rows: [priorRun] } = await client.query<{
      actor_user_id: number;
      intent_digest: string;
      response: OwnerSelfClinicianBindingResult;
    }>(
      `SELECT actor_user_id, intent_digest, response
         FROM ${s}.hr_onboarding_runs
        WHERE idempotency_key = $1
        LIMIT 1`,
      [runKey],
    );
    if (priorRun) {
      if (Number(priorRun.actor_user_id) !== ownerUserId || priorRun.intent_digest !== intentDigest) {
        throw new OwnerSelfClinicianBindingError(
          "idempotency_key_payload_mismatch",
          409,
          "مفتاح منع التكرار مستخدم سلفًا لطلب بمحتوى مختلف؛ تم رفض الطلب.",
        );
      }
      return {
        ...priorRun.response,
        replayed: true,
      };
    }

    // 2. Load locked current state & enforce CAS expectedRevision
    const state = await loadOwnerBindingStateOn(client, ownerUserId, mode, s, true);
    if (parsed.expectedRevision !== state.currentRevision) {
      throw new OwnerSelfClinicianBindingError(
        "revision_conflict",
        409,
        "تغيّرت حالة ربط المالك منذ قراءتها؛ حدّث الصفحة وأعد المحاولة.",
      );
    }

    const clinicianPartyIdBefore = state.currentBinding.clinicianPartyId;
    const hrStaffIdBefore = state.currentBinding.hrStaffId;

    // 3. Resolve clinician party by explicit ID or create new without default commission
    let finalPartyId: number;
    let finalPartyName: string;
    if (parsed.party.mode === "link_existing") {
      const { rows: [partyRow] } = await client.query<{
        id: number;
        name: string;
        kind: string;
        is_active: boolean;
      }>(
        `SELECT id, name, kind, is_active FROM ${s}.parties WHERE id = $1 FOR UPDATE`,
        [parsed.party.clinicianPartyId],
      );
      if (!partyRow || partyRow.kind !== "doctor" || !partyRow.is_active) {
        throw new OwnerSelfClinicianBindingError(
          "clinician_party_invalid",
          409,
          "جهة الطبيب المختارة غير موجودة أو غير نشطة أو ليست من نوع «طبيب».",
        );
      }
      const { rows: otherUsers } = await client.query<{ id: number }>(
        `SELECT id FROM ${s}.users WHERE party_id = $1 AND id <> $2 LIMIT 1`,
        [partyRow.id, ownerUserId],
      );
      if (otherUsers.length > 0) {
        throw new OwnerSelfClinicianBindingError(
          "clinician_party_claimed_by_other_user",
          409,
          "جهة الطبيب المختارة مرتبطة بالفعل بحساب مستخدم آخر.",
        );
      }
      const allowedExistingStaffId =
        hrStaffIdBefore !== null
          ? hrStaffIdBefore
          : parsed.staff.mode === "link_existing"
            ? parsed.staff.staffId
            : null;
      const { rows: otherStaffLinks } = await client.query<{ staff_id: number }>(
        `SELECT staff_id FROM ${s}.hr_staff_party_links WHERE party_id = $1 AND closed_at IS NULL LIMIT 1`,
        [partyRow.id],
      );
      if (
        otherStaffLinks.length > 0
        && (allowedExistingStaffId === null || Number(otherStaffLinks[0]!.staff_id) !== allowedExistingStaffId)
      ) {
        throw new OwnerSelfClinicianBindingError(
          "clinician_party_claimed_by_other_staff",
          409,
          "جهة الطبيب المختارة مرتبطة بالفعل بملف موارد بشرية آخر.",
        );
      }
      finalPartyId = Number(partyRow.id);
      finalPartyName = partyRow.name;
    } else {
      // Explicit create_new: never match/reuse by name, and NEVER invent a default commission history rule.
      const { rows: [createdParty] } = await client.query<{ id: number; name: string }>(
        `INSERT INTO ${s}.parties (name, kind, phone, commission_percent, note, is_active)
         VALUES ($1, 'doctor', $2, 0, $3, TRUE)
         RETURNING id, name`,
        [
          parsed.party.name,
          parsed.party.phone,
          parsed.party.specialty ? `التخصص: ${parsed.party.specialty}` : null,
        ],
      );
      finalPartyId = Number(createdParty.id);
      finalPartyName = createdParty.name;

      await insertAuditRow(
        client,
        {
          action: "party.create",
          entity: "party",
          entityId: String(finalPartyId),
          entityLabel: finalPartyName,
          actor: ownerUsername,
          actorRole: "admin",
          details: {
            id: finalPartyId,
            name: finalPartyName,
            kind: "doctor",
            commissionPolicy: "undocumented_none",
            via: "owner_self_clinician_binding",
          },
        },
        s,
      );
    }

    // 4. Resolve or create the single HR staff profile for the Protected Owner
    const trashedStaffIds = await readTrashedStaffIdSet(client, s);
    let finalStaffId: number;
    let nextRevision: number;
    let createdNewStaff = false;

    if (hrStaffIdBefore !== null) {
      if (parsed.staff.mode === "link_existing" && parsed.staff.staffId !== hrStaffIdBefore) {
        throw new OwnerSelfClinicianBindingError(
          "owner_already_has_hr_staff",
          409,
          `حساب المالك مرتبط مسبقًا بملف الموارد البشرية #${hrStaffIdBefore}؛ حدّث الملف القائم لمنع الازدواج.`,
        );
      }
      const { rows: [existingOwnerStaff] } = await client.query<{
        id: number;
        user_id: number | null;
        identity_revision: number;
      }>(
        `SELECT id, user_id, COALESCE(identity_revision, 0)::int AS identity_revision
           FROM ${s}.hr_staff
          WHERE id = $1
          FOR UPDATE`,
        [hrStaffIdBefore],
      );
      if (!existingOwnerStaff) {
        throw new OwnerSelfClinicianBindingError("staff_not_found", 404, "ملف الموارد البشرية غير موجود.");
      }
      const prevRevision = Number(existingOwnerStaff.identity_revision);
      nextRevision = prevRevision + 1;

      if (parsed.staff.mode === "create_or_update") {
        if (prevRevision === 0 && existingOwnerStaff.user_id === null) {
          await client.query(
            `UPDATE ${s}.hr_staff
                SET full_name = $2,
                    job_title = $3,
                    department = $4,
                    phone = COALESCE($5, phone),
                    hire_date = COALESCE($6::date, hire_date),
                    user_id = $7,
                    user_linked_at = clock_timestamp(),
                    identity_revision = $8,
                    updated_at = clock_timestamp()
              WHERE id = $1 AND COALESCE(identity_revision, 0) = 0`,
            [
              hrStaffIdBefore,
              parsed.staff.fullName,
              parsed.staff.jobTitle,
              parsed.staff.department,
              parsed.staff.phone,
              parsed.staff.hireDate,
              ownerUserId,
              nextRevision,
            ],
          );
        } else {
          await client.query(
            `UPDATE ${s}.hr_staff
                SET full_name = $2,
                    job_title = $3,
                    department = $4,
                    phone = COALESCE($5, phone),
                    hire_date = COALESCE($6::date, hire_date),
                    identity_revision = $7,
                    updated_at = clock_timestamp()
              WHERE id = $1 AND identity_revision = $8`,
            [
              hrStaffIdBefore,
              parsed.staff.fullName,
              parsed.staff.jobTitle,
              parsed.staff.department,
              parsed.staff.phone,
              parsed.staff.hireDate,
              nextRevision,
              prevRevision,
            ],
          );
        }
      } else {
        await client.query(
          `UPDATE ${s}.hr_staff
              SET job_title = COALESCE($2, job_title),
                  identity_revision = $3,
                  updated_at = clock_timestamp()
            WHERE id = $1 AND identity_revision = $4`,
          [hrStaffIdBefore, parsed.staff.jobTitle, nextRevision, prevRevision],
        );
      }
      finalStaffId = hrStaffIdBefore;
    } else if (parsed.staff.mode === "link_existing") {
      if (trashedStaffIds.has(parsed.staff.staffId)) {
        throw new OwnerSelfClinicianBindingError(
          "staff_in_trash",
          409,
          "ملف الموارد البشرية المختار موجود في سلة المحذوفات؛ استعده أولًا قبل الربط.",
        );
      }
      const { rows: [candidateStaff] } = await client.query<{
        id: number;
        user_id: number | null;
        work_status: string;
        identity_revision: number;
      }>(
        `SELECT id, user_id, work_status, COALESCE(identity_revision, 0)::int AS identity_revision
           FROM ${s}.hr_staff
          WHERE id = $1
          FOR UPDATE`,
        [parsed.staff.staffId],
      );
      if (!candidateStaff) {
        throw new OwnerSelfClinicianBindingError("staff_not_found", 404, "ملف الموارد البشرية المختار غير موجود.");
      }
      if (candidateStaff.work_status === "ended") {
        throw new OwnerSelfClinicianBindingError(
          "staff_service_ended",
          409,
          "لا يجوز ربط حساب المالك بملف موارد بشرية منتهي الخدمة.",
        );
      }
      if (candidateStaff.user_id !== null && Number(candidateStaff.user_id) !== ownerUserId) {
        throw new OwnerSelfClinicianBindingError(
          "staff_claimed_by_other_user",
          409,
          "ملف الموارد البشرية المختار مرتبط بالفعل بحساب مستخدم آخر.",
        );
      }
      const { rows: openAccLinks } = await client.query<{ user_id: number }>(
        `SELECT user_id FROM ${s}.hr_staff_account_links WHERE staff_id = $1 AND closed_at IS NULL`,
        [candidateStaff.id],
      );
      if (openAccLinks.some((r) => Number(r.user_id) !== ownerUserId)) {
        throw new OwnerSelfClinicianBindingError(
          "staff_claimed_by_other_user",
          409,
          "ملف الموارد البشرية المختار مرتبط بالفعل بحساب آخر في سجل الهوية.",
        );
      }
      const { rows: openPartyLinks } = await client.query<{ party_id: number }>(
        `SELECT party_id FROM ${s}.hr_staff_party_links WHERE staff_id = $1 AND closed_at IS NULL`,
        [candidateStaff.id],
      );
      if (openPartyLinks.some((r) => Number(r.party_id) !== finalPartyId)) {
        throw new OwnerSelfClinicianBindingError(
          "staff_party_conflict",
          409,
          "ملف الموارد البشرية المختار مرتبط بجهة أخرى غير جهة الطبيب المحددة.",
        );
      }

      const prevRevision = Number(candidateStaff.identity_revision);
      nextRevision = prevRevision + 1;
      if (prevRevision === 0 && candidateStaff.user_id === null) {
        await client.query(
          `UPDATE ${s}.hr_staff
              SET user_id = $2,
                  user_linked_at = clock_timestamp(),
                  job_title = COALESCE($3, job_title),
                  work_status = CASE WHEN work_status = 'unconfirmed' THEN 'active' ELSE work_status END,
                  identity_revision = 1,
                  updated_at = clock_timestamp()
            WHERE id = $1 AND COALESCE(identity_revision, 0) = 0`,
          [candidateStaff.id, ownerUserId, parsed.staff.jobTitle],
        );
      } else {
        await client.query(
          `UPDATE ${s}.hr_staff
              SET job_title = COALESCE($2, job_title),
                  work_status = CASE WHEN work_status = 'unconfirmed' THEN 'active' ELSE work_status END,
                  identity_revision = $3,
                  updated_at = clock_timestamp()
            WHERE id = $1 AND identity_revision = $4`,
          [candidateStaff.id, parsed.staff.jobTitle, nextRevision, prevRevision],
        );
      }
      finalStaffId = Number(candidateStaff.id);
    } else {
      createdNewStaff = true;
      nextRevision = 1;
      const { rows: [createdStaff] } = await client.query<{ id: number }>(
        `INSERT INTO ${s}.hr_staff (
           full_name, job_title, department, phone, hire_date,
           work_status, contract_kind,
           salary_amount_minor, salary_currency, salary_period, salary_effective_on,
           user_id, user_linked_at, identity_revision, created_by
         ) VALUES (
           $1, $2, $3, $4, $5::date,
           'active', 'unspecified',
           NULL, NULL, NULL, NULL,
           $6, clock_timestamp(), 1, $7
         ) RETURNING id`,
        [
          parsed.staff.fullName,
          parsed.staff.jobTitle,
          parsed.staff.department,
          parsed.staff.phone,
          parsed.staff.hireDate,
          ownerUserId,
          ownerUsername,
        ],
      );
      finalStaffId = Number(createdStaff.id);
    }

    // 5. Append formal 0107 hr_identity_* events & open account/party links
    const runId = randomUUID();
    const eventIds: string[] = [];
    let closedPriorPartyLink = false;
    const recordIdentityEvent = async (action: string, details: Record<string, unknown>) => {
      const { rows: [ev] } = await client.query<{ id: string }>(
        `INSERT INTO ${s}.hr_identity_events (
           run_id, staff_id, revision, actor_user_id, action, reason, source_ref, details
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
         RETURNING id::text AS id`,
        [
          runId,
          finalStaffId,
          nextRevision,
          ownerUserId,
          action,
          parsed.reason,
          `owner_self:${parsed.idempotencyKey.slice(0, 80)}`,
          JSON.stringify(details),
        ],
      );
      eventIds.push(ev.id);
      return ev.id;
    };

    await recordIdentityEvent(createdNewStaff ? "create" : "confirm", {
      via: "owner_self_clinician_binding",
      previousRevision: nextRevision - 1,
    });

    const { rows: existingAccLinks } = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM ${s}.hr_staff_account_links
        WHERE staff_id = $1 AND user_id = $2 AND closed_at IS NULL`,
      [finalStaffId, ownerUserId],
    );
    if (existingAccLinks.length === 0) {
      const accEventId = await recordIdentityEvent("link_account", { userId: ownerUserId });
      await client.query(
        `INSERT INTO ${s}.hr_staff_account_links (staff_id, user_id, opened_event_id)
         VALUES ($1, $2, $3)`,
        [finalStaffId, ownerUserId, accEventId],
      );
    }

    const { rows: existingPartyLinks } = await client.query<{ id: string; party_id: number }>(
      `SELECT id::text AS id, party_id FROM ${s}.hr_staff_party_links
        WHERE staff_id = $1 AND closed_at IS NULL`,
      [finalStaffId],
    );
    for (const openLink of existingPartyLinks) {
      if (Number(openLink.party_id) !== finalPartyId) {
        const closeEvId = await recordIdentityEvent("close_party", { linkId: openLink.id });
        const closed = await client.query(
          `UPDATE ${s}.hr_staff_party_links
              SET closed_at = clock_timestamp(),
                  closed_event_id = $2
            WHERE id = $1 AND closed_at IS NULL`,
          [openLink.id, closeEvId],
        );
        if (closed.rowCount !== 1) {
          throw new OwnerSelfClinicianBindingError("party_link_close_conflict", 409, "تعارض أثناء تحديث ربط جهة الطبيب.");
        }
        closedPriorPartyLink = true;
      }
    }
    if (!existingPartyLinks.some((l) => Number(l.party_id) === finalPartyId)) {
      const partyEventId = await recordIdentityEvent("link_party", { partyId: finalPartyId });
      await client.query(
        `INSERT INTO ${s}.hr_staff_party_links (staff_id, party_id, opened_event_id)
         VALUES ($1, $2, $3)`,
        [finalStaffId, finalPartyId, partyEventId],
      );
    }

    const identityOperation = closedPriorPartyLink ? "correct" : "apply";
    const identityReceipt = {
      runId,
      requestId: `ownself-${parsed.idempotencyKey}`.slice(0, 100),
      planDigest: sha256Hex({ runId, runKey, intentDigest }),
      actorUserId: ownerUserId,
      people: [
        {
          key: `owner:${ownerUserId}:staff:${finalStaffId}`,
          staffId: finalStaffId,
          revision: nextRevision,
          action: createdNewStaff ? "create" : "link",
          eventIds,
        },
      ],
    };
    await client.query(
      `INSERT INTO ${s}.hr_identity_import_runs (
         id, actor_user_id, operation, request_id, plan_digest, intent_digest, response
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [
        runId,
        ownerUserId,
        identityOperation,
        identityReceipt.requestId,
        identityReceipt.planDigest,
        intentDigest,
        JSON.stringify(identityReceipt),
      ],
    );

    // 6. Update ONLY users.party_id (and optional specialty) on the Protected Owner
    const nextSpecialty = parsed.party.specialty;
    if (mode === "canonical") {
      const updated = await client.query<{ id: number }>(
        `UPDATE ${s}.users
            SET party_id = $2,
                specialty = COALESCE($3, specialty)
          WHERE id = $1
            AND role = 'admin'
            AND is_active = TRUE
            AND authorization_mode = 'canonical'
            AND authorization_epoch::text = $4
          RETURNING id`,
        [ownerUserId, finalPartyId, nextSpecialty, canonicalEpochBefore],
      );
      if (updated.rowCount !== 1) {
        throw new OwnerSelfClinicianBindingError(
          "revision_conflict",
          409,
          "تغيّرت حقبة حساب المالك أثناء التنفيذ؛ أعد المحاولة.",
        );
      }
    } else {
      const updated = await client.query<{ id: number }>(
        `UPDATE ${s}.users
            SET party_id = $2,
                specialty = COALESCE($3, specialty)
          WHERE id = $1
            AND role = 'admin'
            AND is_active = TRUE
          RETURNING id`,
        [ownerUserId, finalPartyId, nextSpecialty],
      );
      if (updated.rowCount !== 1) {
        throw new OwnerSelfClinicianBindingError(
          "owner_invariant_violation",
          409,
          "تعذّر تحديث ربط الطبيب على حساب المالك.",
        );
      }
    }

    // 7. Post-mutation invariant verification before commit
    if (mode === "canonical") {
      if (!options.canonicalSession || !revalidateVerifiedDurableSession(options.canonicalSession)) {
        throw new OwnerSelfClinicianBindingError("unauthenticated", 401, "انتهت الجلسة أثناء التنفيذ.");
      }
      const provedAfter = await loadLockedIssuanceAuthority(client, ownerUserId, s);
      if (
        !provedAfter.access.isOwner
        || provedAfter.ownerUserId !== ownerUserId
        || provedAfter.user.role !== "admin"
        || provedAfter.provider?.partyId !== finalPartyId
      ) {
        throw new OwnerSelfClinicianBindingError(
          "owner_invariant_violation",
          409,
          "فشل التحقق الختامي من سلامة ملكية الحساب وصلاحياته الكاملة.",
        );
      }
    } else {
      const recheckedOwner = await verifyLegacyProtectedOwner(client, options.legacySession, s, false);
      if (recheckedOwner.userId !== ownerUserId || recheckedOwner.role !== "admin") {
        throw new OwnerSelfClinicianBindingError(
          "owner_invariant_violation",
          409,
          "فشل التحقق الختامي من سلامة ملكية الحساب.",
        );
      }
    }

    // 8. Atomic audit row
    await insertAuditRow(
      client,
      {
        action: "owner.self_clinician_binding",
        entity: "user",
        entityId: String(ownerUserId),
        entityLabel: ownerUsername,
        actor: ownerUsername,
        actorRole: "admin",
        details: {
          ownerUserId,
          clinicianPartyIdBefore,
          clinicianPartyIdAfter: finalPartyId,
          clinicianPartyName: finalPartyName,
          partyMode: parsed.party.mode,
          hrStaffIdBefore,
          hrStaffIdAfter: finalStaffId,
          staffMode: parsed.staff.mode,
          identityRevision: nextRevision,
          contractKind: "unspecified",
          defaultCommissionInvented: false,
          reason: parsed.reason,
        },
      },
      s,
    );

    const afterState = await loadOwnerBindingStateOn(client, ownerUserId, mode, s, false);
    const requiresFreshLogin = mode === "canonical" && clinicianPartyIdBefore !== finalPartyId;
    const summaryAr = requiresFreshLogin
      ? `تم ربط حساب المالك المحمي بجهة الطبيب #${finalPartyId} (${finalPartyName}) وملف الموارد البشرية #${finalStaffId} بنجاح مع الحفاظ الكامل على الملكية والصلاحيات. سجّل الدخول من جديد لتحديث بصمة الجلسة المختومة.`
      : `تم ربط حساب المالك المحمي بجهة الطبيب #${finalPartyId} (${finalPartyName}) وملف الموارد البشرية #${finalStaffId} بنجاح مع الحفاظ الكامل على الملكية والصلاحيات ودون افتراض عمولة أو راتب.`;

    const result: OwnerSelfClinicianBindingResult = {
      ok: true,
      replayed: false,
      runId,
      idempotencyKey: parsed.idempotencyKey,
      ownerUserId,
      clinicianPartyId: finalPartyId,
      clinicianPartyIdBefore,
      hrStaffId: finalStaffId,
      hrStaffIdBefore,
      identityRevision: nextRevision,
      nextExpectedRevision: afterState.currentRevision,
      requiresFreshLogin,
      summaryAr,
    };

    await client.query(
      `INSERT INTO ${s}.hr_onboarding_runs (
         id, actor_user_id, idempotency_key, intent_digest, staff_id, user_id, party_id, response
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
      [
        runId,
        ownerUserId,
        runKey,
        intentDigest,
        finalStaffId,
        ownerUserId,
        finalPartyId,
        JSON.stringify(result),
      ],
    );

    return result;
  });
}

// ─── HTTP Route Handlers ──────────────────────────────────────────────────────

function jsonResponse(data: unknown, status = 200): NextResponse {
  return NextResponse.json(data, { status, headers: NO_STORE });
}

export async function handleOwnerSelfClinicianBindingGet(): Promise<NextResponse> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return jsonResponse({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, 401);
  }
  await ensureSchema();

  if (selected.kind === "canonical") {
    try {
      const status = await readOwnerSelfClinicianBindingStatusOn(getPool(), {
        canonicalSession: selected.handle,
      });
      return jsonResponse(status);
    } catch (error) {
      if (error instanceof OwnerSelfClinicianBindingError) {
        return jsonResponse({ code: error.code, message: error.message }, error.status);
      }
      const refusal = staffAdmissionRefusal(error);
      if (refusal) return jsonResponse({ code: refusal.code, message: refusal.message }, refusal.status);
      return jsonResponse({ message: "تعذّر قراءة حالة ربط المالك كطبيب." }, 500);
    }
  }

  if ((await currentStaffEntryMode()) === "canonical") {
    return jsonResponse(
      {
        code: "canonical_session_required",
        message: "يتطلب هذا المسار جلسة الهوية الموحّدة المختومة للمالك المحمي.",
      },
      403,
    );
  }

  const session = await requireSession();
  if (!session) {
    return jsonResponse({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, 401);
  }

  try {
    const status = await readOwnerSelfClinicianBindingStatusOn(getPool(), {
      legacySession: session,
    });
    return jsonResponse(status);
  } catch (error) {
    if (error instanceof OwnerSelfClinicianBindingError) {
      return jsonResponse({ code: error.code, message: error.message }, error.status);
    }
    return jsonResponse({ message: "تعذّر قراءة حالة ربط المالك كطبيب." }, 500);
  }
}

export async function handleOwnerSelfClinicianBindingPost(request: Request): Promise<NextResponse> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return jsonResponse({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, 401);
  }

  let legacySession: SessionPayload | null = null;
  if (selected.kind !== "canonical") {
    if ((await currentStaffEntryMode()) === "canonical") {
      return jsonResponse(
        {
          code: "canonical_session_required",
          message: "يتطلب هذا المسار جلسة الهوية الموحّدة المختومة للمالك المحمي.",
        },
        403,
      );
    }
    legacySession = await requireSession();
    if (!legacySession) {
      return jsonResponse({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, 401);
    }
    if (legacySession.role !== "admin") {
      return jsonResponse(
        {
          code: "forbidden_not_protected_owner",
          message: "هذا المسار محصور حصريًا بحساب المالك المحمي الموثّق.",
        },
        403,
      );
    }
  }

  let body: unknown;
  try {
    body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) return bounded;
    return jsonResponse({ code: "invalid_json", message: "تعذّر قراءة بيانات الطلب." }, 400);
  }

  await ensureSchema();

  if (selected.kind === "canonical") {
    try {
      const result = await commitOwnerSelfClinicianBindingOn(getPool(), body, {
        canonicalSession: selected.handle,
      });
      return jsonResponse(result);
    } catch (error) {
      if (error instanceof OwnerSelfClinicianBindingError) {
        return jsonResponse({ code: error.code, message: error.message }, error.status);
      }
      const refusal = staffAdmissionRefusal(error);
      if (refusal) return jsonResponse({ code: refusal.code, message: refusal.message }, refusal.status);
      return jsonResponse({ message: "تعذّر إتمام ربط المالك بملف الطبيب والموارد البشرية." }, 500);
    }
  }

  const session = legacySession!;

  try {
    const result = await commitOwnerSelfClinicianBindingOn(getPool(), body, {
      legacySession: session,
    });
    const response = jsonResponse(result);
    if (session.partyId !== result.clinicianPartyId) {
      try {
        const refreshedToken = createSessionToken({
          ...session,
          partyId: result.clinicianPartyId,
        });
        response.cookies.set(SESSION_COOKIE, refreshedToken, {
          httpOnly: true,
          sameSite: "lax",
          secure: process.env.NODE_ENV === "production",
          path: "/",
          maxAge: Math.floor(SESSION_DURATION_MS / 1000),
        });
      } catch {
        // Live DB revalidation in requireSession already projects users.party_id on every request.
      }
    }
    return response;
  } catch (error) {
    if (error instanceof OwnerSelfClinicianBindingError) {
      return jsonResponse({ code: error.code, message: error.message }, error.status);
    }
    return jsonResponse({ message: "تعذّر إتمام ربط المالك بملف الطبيب والموارد البشرية." }, 500);
  }
}
