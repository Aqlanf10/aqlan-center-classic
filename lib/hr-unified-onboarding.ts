import { createHash, randomUUID } from "node:crypto";
import { hashPassword } from "./auth";
import {
  createPartyOn,
  getPool,
  insertAuditRow,
  type DbClient,
  type DbPool,
} from "./db";
import {
  parseDoctorCommissionConfig,
  type CommissionBasis,
  type DoctorCommissionConfig,
} from "./doctor-permissions";
import {
  HR_DEPARTMENTS,
  type HrContractKind,
  type HrDepartment,
  type HrSalaryPeriod,
} from "./hr-shared";
import { readStaffEntryMode, staffLifecycleLockKey } from "./legacy-staff-schema.mjs";
import { sqlExcludeTrashedHrStaff } from "./owner-hr-trash-sql";
import { CURRENCIES, type Currency } from "./money";
import { isRole, type Role } from "./roles";
import {
  loadAdministrativeTargetState,
  loadExclusiveWriterAuthority,
  type ProvedAccountAuthority,
} from "./staff-authority-proof-internal";
import { hasStaffCapability } from "./staff-capabilities";
import type { StaffCapabilityDocument } from "./staff-capability-catalogue";
import { revalidateVerifiedDurableSession, type VerifiedDurableSession } from "./staff-durable-session";
import { staffIdentitySchemaName } from "./staff-identity-substrate-schema.mjs";
import { inspectStaffRuntimeSchema } from "./staff-runtime-probe.mjs";
import { withIsolation } from "./transactions";
import { readExplicitOwner } from "./verified-owner-binding";

/**
 * The ONLY permission document a ready-state B2 account creation may write:
 * `pending` confirmation, `none` record scopes, and zero grants (`{}`).
 * No actor can ever escalate privileges or grant capabilities during account creation.
 */
function initialReadyCanonicalCapabilityDocument(): StaffCapabilityDocument {
  return {
    schemaVersion: 2,
    revision: 1,
    confirmation: "pending",
    patientScope: "none",
    appointmentScope: "none",
    grants: {},
  };
}

const FORBIDDEN_PRIVILEGE_PAYLOAD_KEYS = [
  "permissions",
  "grants",
  "patientScope",
  "appointmentScope",
  "isOwner",
  "owner",
  "authorizationMode",
  "authorization_mode",
  "confirmation",
] as const;

export class HrOnboardingError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HrOnboardingError";
  }
}

export interface HrOnboardingActor {
  readonly userId: number;
  readonly username: string;
  readonly role: string;
  readonly canCreateAccounts: boolean;
  readonly canCreateAdminAccounts: boolean;
}

export interface HrOnboardingCatalog {
  readonly staffEntryMode: string;
  readonly b2AccountCreateReserved: boolean;
  readonly canCreateAccounts?: boolean;
  readonly canCreateAdminAccounts?: boolean;
  readonly protectedOwnerUserId?: number | null;
  readonly staff: ReadonlyArray<{
    readonly id: number;
    readonly fullName: string;
    readonly jobTitle: string;
    readonly department: string;
    readonly workStatus: string;
    readonly contractKind: string;
    readonly identityRevision: number;
    readonly linkedUserIds: readonly number[];
    readonly linkedPartyId: number | null;
  }>;
  readonly accounts: ReadonlyArray<{
    readonly id: number;
    readonly username: string;
    readonly displayName: string;
    readonly role: string;
    readonly isActive: boolean;
    readonly partyId: number | null;
    readonly claimedByStaffId: number | null;
    readonly isProtectedOwner?: boolean;
  }>;
  readonly parties: ReadonlyArray<{
    readonly id: number;
    readonly name: string;
    readonly kind: "doctor" | "employee";
    readonly isActive: boolean;
    readonly claimedByStaffId: number | null;
  }>;
}

export type OnboardingPersonKind = "doctor" | "staff";

export interface ParsedOnboardingInput {
  readonly personKind: OnboardingPersonKind;
  readonly staff:
    | {
        readonly mode: "create_new";
        readonly fullName: string;
        readonly jobTitle: string;
        readonly department: HrDepartment;
        readonly phone: string | null;
        readonly hireDate: string | null;
        readonly contractKind: HrContractKind | "unspecified";
        readonly salaryAmountMinor: number | null;
        readonly salaryCurrency: Currency | null;
        readonly salaryPeriod: HrSalaryPeriod | null;
        readonly salaryEffectiveOn: string | null;
      }
    | {
        readonly mode: "use_existing";
        readonly staffId: number;
      };
  readonly account:
    | { readonly mode: "none" }
    | { readonly mode: "link_existing"; readonly userId: number }
    | {
        readonly mode: "create_new";
        readonly username: string;
        readonly displayName: string | null;
        readonly password: string;
        readonly role: Role;
        readonly specialty: string | null;
        readonly branch: string | null;
      };
  readonly party:
    | { readonly mode: "none" }
    | { readonly mode: "link_existing"; readonly partyId: number }
    | {
        readonly mode: "create_new";
        readonly name: string | null;
        readonly kind: "doctor" | "employee";
        readonly phone: string | null;
        readonly commissionPercent: number;
        readonly commissionBasis: CommissionBasis;
        readonly confirmNewParty: boolean;
      };
  readonly schedule: {
    readonly shiftStartTime: string;
    readonly shiftEndTime: string;
    readonly workingDays: readonly number[];
    readonly effectiveFrom: string;
  } | null;
  readonly reason: string;
}

export interface HrOnboardingPlanPreview {
  readonly staffEntryMode: string;
  readonly b2AccountCreateReserved: boolean;
  readonly personKind: OnboardingPersonKind;
  readonly existingVsMissing: {
    readonly hasExistingStaff: boolean;
    readonly hasExistingAccount: boolean;
    readonly hasExistingParty: boolean;
    readonly willCreateStaff: boolean;
    readonly willCreateAccount: boolean;
    readonly willCreateParty: boolean;
  };
  readonly plannedStepsAr: readonly string[];
  readonly sameNameNoticesAr: readonly string[];
  readonly blockers: ReadonlyArray<{ readonly code: string; readonly message: string }>;
  readonly readyToCommit: boolean;
  readonly planDigest: string;
}

export interface HrOnboardingCommitResult {
  readonly ok: true;
  readonly replayed: boolean;
  readonly runId: string;
  readonly idempotencyKey: string;
  readonly staffId: number;
  readonly userId: number | null;
  readonly partyId: number | null;
  readonly scheduleId: number | null;
  readonly identityRevision: number;
  readonly summaryAr: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const USERNAME_RE = /^[A-Za-z0-9._-]{3,32}$/;

function posInt(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^[1-9]\d*$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function digestOf(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function parseOnboardingInput(raw: unknown): ParsedOnboardingInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HrOnboardingError("invalid_body", 400, "بيانات التسجيل الموحّد غير صالحة.");
  }
  const body = raw as Record<string, unknown>;
  for (const forbiddenKey of FORBIDDEN_PRIVILEGE_PAYLOAD_KEYS) {
    if (Object.hasOwn(body, forbiddenKey) && body[forbiddenKey] !== undefined) {
      throw new HrOnboardingError(
        "privilege_escalation_forbidden",
        403,
        "لا يُسمح بتمرير صلاحيات أو نطاقات أو امتيازات مالك في مسار الإضافة؛ الحساب يبدأ بوضع معلّق وبلا صلاحيات.",
      );
    }
  }
  const personKind: OnboardingPersonKind = body.personKind === "doctor" ? "doctor" : "staff";

  const rawStaff = (body.staff && typeof body.staff === "object" ? body.staff : {}) as Record<string, unknown>;
  let staff: ParsedOnboardingInput["staff"];
  if (rawStaff.mode === "use_existing") {
    const staffId = posInt(rawStaff.staffId);
    if (!staffId) {
      throw new HrOnboardingError("invalid_staff_id", 400, "اختر ملف الموظف القائم بمعرّف صالح.");
    }
    staff = { mode: "use_existing", staffId };
  } else {
    const fullName = typeof rawStaff.fullName === "string" ? rawStaff.fullName.trim() : "";
    if (fullName.length < 2 || fullName.length > 120) {
      throw new HrOnboardingError("invalid_full_name", 400, "أدخل الاسم الكامل للموظف أو الطبيب (حرفان على الأقل).");
    }
    const departmentRaw = typeof rawStaff.department === "string" ? rawStaff.department : personKind === "doctor" ? "doctors" : "other";
    const department: HrDepartment = (HR_DEPARTMENTS as readonly string[]).includes(departmentRaw)
      ? (departmentRaw as HrDepartment)
      : personKind === "doctor"
        ? "doctors"
        : "other";
    const jobTitle =
      typeof rawStaff.jobTitle === "string" && rawStaff.jobTitle.trim()
        ? rawStaff.jobTitle.trim().slice(0, 120)
        : personKind === "doctor"
          ? "طبيب أسنان"
          : "";
    const phone =
      typeof rawStaff.phone === "string" && rawStaff.phone.trim()
        ? rawStaff.phone.trim().slice(0, 40)
        : null;
    const hireDate =
      typeof rawStaff.hireDate === "string" && DATE_RE.test(rawStaff.hireDate.trim())
        ? rawStaff.hireDate.trim()
        : null;
    const ckRaw = typeof rawStaff.contractKind === "string" ? rawStaff.contractKind : personKind === "doctor" ? "commission" : "unspecified";
    const ckNormalized = ckRaw === "salary_and_commission" ? "salary_commission" : ckRaw;
    const contractKind: HrContractKind | "unspecified" =
      ckNormalized === "salary" || ckNormalized === "commission" || ckNormalized === "salary_commission"
        ? ckNormalized
        : "unspecified";

    let salaryAmountMinor: number | null = null;
    let salaryCurrency: Currency | null = null;
    let salaryPeriod: HrSalaryPeriod | null = null;
    let salaryEffectiveOn: string | null = null;

    if (contractKind === "salary" || contractKind === "salary_commission") {
      const minor = Number(rawStaff.salaryAmountMinor);
      if (!Number.isSafeInteger(minor) || minor < 0) {
        throw new HrOnboardingError("invalid_salary", 400, "أدخل قيمة الراتب الأساسية الصحيحة لعقد الراتب.");
      }
      const cur = typeof rawStaff.salaryCurrency === "string" ? rawStaff.salaryCurrency : "YER";
      if (!(CURRENCIES as readonly string[]).includes(cur)) {
        throw new HrOnboardingError("invalid_currency", 400, "عملة الراتب غير صالحة.");
      }
      const per = typeof rawStaff.salaryPeriod === "string" ? rawStaff.salaryPeriod : "monthly";
      if (per !== "monthly" && per !== "weekly" && per !== "daily") {
        throw new HrOnboardingError("invalid_salary_period", 400, "دورية الراتب غير صالحة.");
      }
      const eff =
        typeof rawStaff.salaryEffectiveOn === "string" && DATE_RE.test(rawStaff.salaryEffectiveOn.trim())
          ? rawStaff.salaryEffectiveOn.trim()
          : hireDate;
      if (!eff) {
        throw new HrOnboardingError("invalid_salary_effective_date", 400, "حدد تاريخ سريان الراتب أو تاريخ المباشرة.");
      }
      salaryAmountMinor = minor;
      salaryCurrency = cur as Currency;
      salaryPeriod = per;
      salaryEffectiveOn = eff;
    }

    staff = {
      mode: "create_new",
      fullName,
      jobTitle,
      department,
      phone,
      hireDate,
      contractKind,
      salaryAmountMinor,
      salaryCurrency,
      salaryPeriod,
      salaryEffectiveOn,
    };
  }

  const rawAccount = (body.account && typeof body.account === "object" ? body.account : { mode: "none" }) as Record<
    string,
    unknown
  >;
  for (const forbiddenKey of FORBIDDEN_PRIVILEGE_PAYLOAD_KEYS) {
    if (Object.hasOwn(rawAccount, forbiddenKey) && rawAccount[forbiddenKey] !== undefined) {
      throw new HrOnboardingError(
        "privilege_escalation_forbidden",
        403,
        "لا يُسمح بتمرير صلاحيات أو نطاقات أو امتيازات مالك عند إنشاء أو ربط الحساب.",
      );
    }
  }
  let account: ParsedOnboardingInput["account"];
  if (!rawAccount.mode || rawAccount.mode === "none") {
    account = { mode: "none" };
  } else if (rawAccount.mode === "link_existing") {
    const userId = posInt(rawAccount.userId);
    if (!userId) {
      throw new HrOnboardingError("invalid_user_id", 400, "اختر حساب الدخول القائم بمعرّف صالح.");
    }
    account = { mode: "link_existing", userId };
  } else if (rawAccount.mode === "create_new") {
    const username = typeof rawAccount.username === "string" ? rawAccount.username.trim() : "";
    if (!USERNAME_RE.test(username)) {
      throw new HrOnboardingError(
        "invalid_username",
        400,
        "اسم الدخول بالإنجليزية والأرقام فقط، من 3 إلى 32 حرفًا.",
      );
    }
    const password = typeof rawAccount.password === "string" ? rawAccount.password : "";
    const roleRaw = typeof rawAccount.role === "string" ? rawAccount.role : personKind === "doctor" ? "doctor" : "reception";
    if (!isRole(roleRaw)) {
      throw new HrOnboardingError("invalid_role", 400, "الدور الوظيفي للحساب غير صالح.");
    }
    const displayName =
      typeof rawAccount.displayName === "string" && rawAccount.displayName.trim()
        ? rawAccount.displayName.trim().slice(0, 80)
        : null;
    const specialty =
      typeof rawAccount.specialty === "string" && rawAccount.specialty.trim()
        ? rawAccount.specialty.trim().slice(0, 80)
        : null;
    const branch =
      typeof rawAccount.branch === "string" && rawAccount.branch.trim()
        ? rawAccount.branch.trim().slice(0, 80)
        : null;
    account = {
      mode: "create_new",
      username,
      displayName,
      password,
      role: roleRaw,
      specialty,
      branch,
    };
  } else {
    throw new HrOnboardingError("invalid_account_mode", 400, "وضع حساب الدخول غير صالح.");
  }

  const rawParty = (body.party && typeof body.party === "object" ? body.party : { mode: "none" }) as Record<
    string,
    unknown
  >;
  let party: ParsedOnboardingInput["party"];
  if (!rawParty.mode || rawParty.mode === "none") {
    party = { mode: "none" };
  } else if (rawParty.mode === "link_existing") {
    const partyId = posInt(rawParty.partyId);
    if (!partyId) {
      throw new HrOnboardingError("invalid_party_id", 400, "اختر الجهة المالية/السريرية القائمة بمعرّف صالح.");
    }
    party = { mode: "link_existing", partyId };
  } else if (rawParty.mode === "create_new") {
    const kind: "doctor" | "employee" =
      personKind === "doctor" || rawParty.kind === "doctor" ? "doctor" : "employee";
    const pct = Number(rawParty.commissionPercent ?? 0);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
      throw new HrOnboardingError("invalid_commission_percent", 400, "نسبة العمولة يجب أن تكون بين 0 و100.");
    }
    const commissionBasis: CommissionBasis =
      rawParty.commissionBasis === "invoiced" ? "invoiced" : "collected_cash";
    const name =
      typeof rawParty.name === "string" && rawParty.name.trim()
        ? rawParty.name.trim().slice(0, 120)
        : null;
    const phone =
      typeof rawParty.phone === "string" && rawParty.phone.trim()
        ? rawParty.phone.trim().slice(0, 40)
        : null;
    party = {
      mode: "create_new",
      name,
      kind,
      phone,
      commissionPercent: pct,
      commissionBasis,
      confirmNewParty: rawParty.confirmNewParty === true,
    };
  } else {
    throw new HrOnboardingError("invalid_party_mode", 400, "وضع الجهة المالية غير صالح.");
  }

  let schedule: ParsedOnboardingInput["schedule"] = null;
  if (body.schedule && typeof body.schedule === "object" && !Array.isArray(body.schedule)) {
    const s = body.schedule as Record<string, unknown>;
    const shiftStartTime = typeof s.shiftStartTime === "string" ? s.shiftStartTime.trim() : "09:00";
    const shiftEndTime = typeof s.shiftEndTime === "string" ? s.shiftEndTime.trim() : "17:00";
    const effectiveFrom =
      typeof s.effectiveFrom === "string" && DATE_RE.test(s.effectiveFrom.trim())
        ? s.effectiveFrom.trim()
        : "2026-01-01";
    const workingDays = Array.isArray(s.workingDays)
      ? [...new Set(s.workingDays.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))]
      : [0, 1, 2, 3, 4, 6];
    if (!TIME_RE.test(shiftStartTime) || !TIME_RE.test(shiftEndTime) || workingDays.length === 0) {
      throw new HrOnboardingError("invalid_schedule", 400, "بيانات جدول الدوام المبدئي غير صالحة.");
    }
    schedule = { shiftStartTime, shiftEndTime, workingDays, effectiveFrom };
  }

  const reason =
    typeof body.reason === "string" && body.reason.trim().length >= 3
      ? body.reason.trim().slice(0, 500)
      : "تسجيل وربط موحّد لموظف/طبيب";

  return {
    personKind,
    staff,
    account,
    party,
    schedule,
    reason,
  };
}

export function computeOnboardingIntentDigest(parsed: ParsedOnboardingInput): string {
  return digestOf({
    personKind: parsed.personKind,
    staff: parsed.staff,
    account:
      parsed.account.mode === "create_new"
        ? {
            mode: "create_new",
            username: parsed.account.username.toLowerCase(),
            displayName: parsed.account.displayName,
            role: parsed.account.role,
            specialty: parsed.account.specialty,
            branch: parsed.account.branch,
            hasPassword: parsed.account.password.length >= 8,
          }
        : parsed.account,
    party: parsed.party,
    schedule: parsed.schedule,
  });
}

export interface LoadHrOnboardingCatalogOptions {
  readonly schema?: string;
  /**
   * True ONLY when invoked from the authorized B2 canonical onboarding runtime
   * (with a verified canonical durable session on a sealed `ready` identity).
   */
  readonly b2CanonicalAuthorized?: boolean;
  readonly actor?: Pick<HrOnboardingActor, "canCreateAccounts" | "canCreateAdminAccounts">;
  readonly protectedOwnerUserId?: number | null;
}

async function inspectCanonicalReadyStateOn(
  client: Pick<DbClient, "query">,
  s: string,
): Promise<{ readonly ready: boolean; readonly ownerUserId: number | null }> {
  try {
    await inspectStaffRuntimeSchema(client, s);
    const { rows } = await client.query<{
      state: string;
      owner_user_id: number | null;
      status: string;
      aligned: boolean;
    }>(
      `SELECT c.state,
              c.owner_user_id,
              h.status,
              (h.realm_id::text = c.realm_id AND h.ready_control_epoch IS NOT DISTINCT FROM c.binding_epoch) AS aligned
         FROM ${s}.staff_authority_control c
        CROSS JOIN ${s}.staff_identity_state h
        WHERE c.singleton AND h.singleton`,
    );
    const row = rows[0];
    if (!row) return { ready: false, ownerUserId: null };
    const ownerId =
      typeof row.owner_user_id === "number" && Number.isSafeInteger(row.owner_user_id) && row.owner_user_id > 0
        ? row.owner_user_id
        : null;
    return {
      ready: row.state === "active" && row.status === "ready" && row.aligned === true && ownerId !== null,
      ownerUserId: ownerId,
    };
  } catch {
    return { ready: false, ownerUserId: null };
  }
}

async function detectProtectedOwnerUserIdOn(
  client: Pick<DbClient, "query">,
  s: string,
  staffEntryMode: string,
): Promise<number | null> {
  if (staffEntryMode === "canonical") {
    const { ownerUserId } = await inspectCanonicalReadyStateOn(client, s);
    if (ownerUserId !== null) return ownerUserId;
    try {
      const { rows } = await client.query<{ owner_user_id: number | null }>(
        `SELECT owner_user_id FROM ${s}.staff_authority_control WHERE singleton`,
      );
      const id = rows[0]?.owner_user_id;
      if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) return id;
    } catch {
      // Partial / restore-hold footprint without control table
    }
  }
  try {
    if (s === "public") {
      const explicit = await readExplicitOwner(client);
      if (explicit) return explicit.ownerUserId;
    } else {
      const { rows: [tbl] } = await client.query<{ present: boolean }>(
        "SELECT to_regclass($1) IS NOT NULL AS present",
        [`${s}.staff_owner_bindings`],
      );
      if (tbl?.present) {
        const { rows } = await client.query<{
          owner_user_id: number;
          binding_version: string;
          verified_by: string | null;
        }>(
          `SELECT owner_user_id, binding_version, verified_by FROM ${s}.staff_owner_bindings WHERE singleton_id = 1`,
        );
        const row = rows[0];
        if (
          row
          && Number.isSafeInteger(row.owner_user_id)
          && row.owner_user_id > 0
          && /^(?:operator|owner-proof|verified):[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(row.verified_by ?? "")
        ) {
          return row.owner_user_id;
        }
      }
    }
  } catch {
    // Table absent in synthetic schemas
  }
  return null;
}

export async function loadHrOnboardingCatalogOn(
  client: Pick<DbClient, "query">,
  options?: LoadHrOnboardingCatalogOptions,
): Promise<HrOnboardingCatalog> {
  const s = staffIdentitySchemaName(options?.schema ?? "public");
  const staffEntryMode = await readStaffEntryMode(client, s);
  let b2AccountCreateReserved = staffEntryMode !== "legacy";
  let protectedOwnerUserId =
    options?.protectedOwnerUserId !== undefined
      ? options.protectedOwnerUserId
      : await detectProtectedOwnerUserIdOn(client, s, staffEntryMode);

  if (staffEntryMode === "canonical" && options?.b2CanonicalAuthorized === true) {
    const readyState = await inspectCanonicalReadyStateOn(client, s);
    if (readyState.ready) {
      b2AccountCreateReserved = false;
      if (protectedOwnerUserId === null) protectedOwnerUserId = readyState.ownerUserId;
    }
  }

  const { rows: staffRows } = await client.query<{
    id: number;
    full_name: string;
    job_title: string | null;
    department: string;
    work_status: string;
    contract_kind: string;
    user_id: number | null;
    identity_revision: number;
  }>(
    `SELECT id, full_name, job_title, department, work_status, contract_kind, user_id,
            COALESCE((to_jsonb(st)->>'identity_revision')::int, 0) AS identity_revision
       FROM ${s}.hr_staff st
      WHERE ${sqlExcludeTrashedHrStaff("st.id", s)}
      ORDER BY id`,
  );

  const { rows: [linkTables] } = await client.query<{
    has_acc_links: boolean;
    has_party_links: boolean;
  }>(
    `SELECT to_regclass($1) IS NOT NULL AS has_acc_links,
            to_regclass($2) IS NOT NULL AS has_party_links`,
    [`${s}.hr_staff_account_links`, `${s}.hr_staff_party_links`],
  );

  const accLinks = linkTables?.has_acc_links
    ? (
        await client.query<{ staff_id: number; user_id: number }>(
          `SELECT staff_id, user_id FROM ${s}.hr_staff_account_links WHERE closed_at IS NULL ORDER BY id`,
        )
      ).rows
    : [];
  const partyLinks = linkTables?.has_party_links
    ? (
        await client.query<{ staff_id: number; party_id: number }>(
          `SELECT staff_id, party_id FROM ${s}.hr_staff_party_links WHERE closed_at IS NULL ORDER BY id`,
        )
      ).rows
    : [];

  const { rows: accountRows } = await client.query<{
    id: number;
    username: string;
    display_name: string | null;
    role: string;
    is_active: boolean;
    party_id: number | null;
  }>(`SELECT id, username, display_name, role, is_active, party_id FROM ${s}.users ORDER BY id`);

  const { rows: partyRows } = await client.query<{
    id: number;
    name: string;
    kind: "doctor" | "employee";
    is_active: boolean;
  }>(`SELECT id, name, kind, is_active FROM ${s}.parties WHERE kind IN ('doctor', 'employee') ORDER BY id`);

  const staffByUser = new Map<number, number>();
  const usersByStaff = new Map<number, Set<number>>();
  for (const s of staffRows) {
    if (s.user_id !== null) {
      staffByUser.set(Number(s.user_id), Number(s.id));
      const set = usersByStaff.get(Number(s.id)) ?? new Set();
      set.add(Number(s.user_id));
      usersByStaff.set(Number(s.id), set);
    }
  }
  for (const l of accLinks) {
    staffByUser.set(Number(l.user_id), Number(l.staff_id));
    const set = usersByStaff.get(Number(l.staff_id)) ?? new Set();
    set.add(Number(l.user_id));
    usersByStaff.set(Number(l.staff_id), set);
  }

  const partyByStaff = new Map<number, number>();
  const staffByParty = new Map<number, number>();
  for (const pl of partyLinks) {
    partyByStaff.set(Number(pl.staff_id), Number(pl.party_id));
    staffByParty.set(Number(pl.party_id), Number(pl.staff_id));
  }
  for (const u of accountRows) {
    if (u.party_id !== null) {
      const ownerStaff = staffByUser.get(Number(u.id));
      if (ownerStaff && !partyByStaff.has(ownerStaff)) {
        partyByStaff.set(ownerStaff, Number(u.party_id));
      }
      if (ownerStaff && !staffByParty.has(Number(u.party_id))) {
        staffByParty.set(Number(u.party_id), ownerStaff);
      }
    }
  }

  return {
    staffEntryMode,
    b2AccountCreateReserved,
    canCreateAccounts: options?.actor?.canCreateAccounts ?? true,
    canCreateAdminAccounts: options?.actor?.canCreateAdminAccounts ?? false,
    protectedOwnerUserId,
    staff: staffRows.map((s) => ({
      id: Number(s.id),
      fullName: s.full_name,
      jobTitle: s.job_title ?? "",
      department: s.department,
      workStatus: s.work_status,
      contractKind: s.contract_kind,
      identityRevision: Number(s.identity_revision),
      linkedUserIds: [...(usersByStaff.get(Number(s.id)) ?? [])].sort((a, b) => a - b),
      linkedPartyId: partyByStaff.get(Number(s.id)) ?? null,
    })),
    accounts: accountRows.map((a) => ({
      id: Number(a.id),
      username: a.username,
      displayName: a.display_name ?? a.username,
      role: a.role,
      isActive: a.is_active,
      partyId: a.party_id !== null ? Number(a.party_id) : null,
      claimedByStaffId: staffByUser.get(Number(a.id)) ?? null,
      isProtectedOwner: protectedOwnerUserId !== null && Number(a.id) === protectedOwnerUserId,
    })),
    parties: partyRows.map((p) => ({
      id: Number(p.id),
      name: p.name,
      kind: p.kind,
      isActive: p.is_active,
      claimedByStaffId: staffByParty.get(Number(p.id)) ?? null,
    })),
  };
}

function evaluatePlan(
  catalog: HrOnboardingCatalog,
  input: ParsedOnboardingInput,
  actor: HrOnboardingActor,
  forCommit: boolean,
): HrOnboardingPlanPreview {
  const blockers: Array<{ code: string; message: string }> = [];
  const plannedStepsAr: string[] = [];
  const sameNameNoticesAr: string[] = [];

  const staffSpec = input.staff;
  const targetStaff =
    staffSpec.mode === "use_existing"
      ? catalog.staff.find((s) => s.id === staffSpec.staffId) ?? null
      : null;

  const effectiveName =
    input.staff.mode === "create_new"
      ? input.staff.fullName
      : targetStaff?.fullName ?? "";

  const protectedOwnerId = catalog.protectedOwnerUserId ?? null;
  const protectedOwnerAccount =
    protectedOwnerId !== null
      ? catalog.accounts.find((a) => a.id === protectedOwnerId) ?? null
      : null;

  if (input.staff.mode === "use_existing") {
    if (!targetStaff) {
      blockers.push({ code: "staff_not_found", message: `ملف الموظف #${input.staff.staffId} غير موجود.` });
    } else if (protectedOwnerId !== null && targetStaff.linkedUserIds.includes(protectedOwnerId)) {
      blockers.push({
        code: "protected_owner_immutable",
        message: "ملف وحساب المالك المحمي مصونان ولا يجوز تعديل روابطهما من هذا المسار.",
      });
    } else {
      plannedStepsAr.push(`استخدام ملف الموارد البشرية القائم #${targetStaff.id} (${targetStaff.fullName}).`);
    }
  } else {
    plannedStepsAr.push(`إنشاء ملف موارد بشرية جديد باسم «${input.staff.fullName}» في قسم (${input.staff.department}).`);
    for (const s of catalog.staff) {
      if (s.fullName.trim().toLowerCase() === input.staff.fullName.trim().toLowerCase()) {
        sameNameNoticesAr.push(
          `يوجد ملف موارد بشرية قائم بنفس الاسم (#${s.id} — ${s.fullName})؛ لن يُدمج تلقائيًا وسيُنشأ ملف مستقل بمعرّف جديد.`,
        );
      }
    }
  }

  for (const p of catalog.parties) {
    if (
      effectiveName
      && p.name.trim().toLowerCase() === effectiveName.trim().toLowerCase()
      && (input.party.mode !== "link_existing" || input.party.partyId !== p.id)
    ) {
      sameNameNoticesAr.push(
        `توجد جهة (${p.kind}) قائمة بنفس الاسم (#${p.id} — ${p.name})؛ لا يتم ربطها تلقائيًا بالاسم.`,
      );
    }
  }

  // Party validation
  let resolvedExistingPartyId: number | null = targetStaff?.linkedPartyId ?? null;
  if (input.party.mode === "none") {
    if (input.personKind === "doctor" && resolvedExistingPartyId === null) {
      blockers.push({
        code: "doctor_party_required",
        message: "للطبيب: اختر جهة الطبيب الصحيحة بالمعرّف أو أكّد إنشاء جهة طبيب جديدة.",
      });
    } else if (resolvedExistingPartyId !== null) {
      plannedStepsAr.push(`الإبقاء على الجهة المالية المرتبطة حاليًا (#${resolvedExistingPartyId}).`);
    } else {
      plannedStepsAr.push("بدون إنشاء جهة مالية الآن (تُربط أو تُنشأ صراحةً مع العقد والاستحقاق فقط).");
    }
  } else if (input.party.mode === "link_existing") {
    const linkedPartyId = input.party.partyId;
    const targetParty = catalog.parties.find((p) => p.id === linkedPartyId) ?? null;
    if (!targetParty) {
      blockers.push({ code: "party_not_found", message: `الجهة #${input.party.partyId} غير موجودة.` });
    } else {
      if (protectedOwnerAccount?.partyId !== null && protectedOwnerAccount?.partyId === targetParty.id) {
        blockers.push({
          code: "protected_owner_immutable",
          message: "جهة المالك المحمي مرتبطة بحساب السيادة ولا يجوز ربطها أو نقلها من هذا المسار.",
        });
      }
      if (!targetParty.isActive) {
        blockers.push({ code: "party_inactive", message: `الجهة #${targetParty.id} غير نشطة.` });
      }
      if (input.personKind === "doctor" && targetParty.kind !== "doctor") {
        blockers.push({ code: "party_kind_mismatch", message: `الجهة #${targetParty.id} ليست من نوع طبيب.` });
      }
      if (
        targetParty.claimedByStaffId !== null
        && (targetStaff === null || targetParty.claimedByStaffId !== targetStaff.id)
      ) {
        blockers.push({
          code: "party_already_claimed",
          message: `الجهة #${targetParty.id} مرتبطة سلفًا بملف الموظف #${targetParty.claimedByStaffId}؛ لا يجوز اشتراك شخصين في جهة واحدة.`,
        });
      }
      if (resolvedExistingPartyId !== null && resolvedExistingPartyId !== targetParty.id) {
        blockers.push({
          code: "staff_party_conflict",
          message: `ملف الموظف مرتبط سلفًا بالجهة #${resolvedExistingPartyId}؛ استعمل تسوية الهوية لتغيير الرابط.`,
        });
      }
      resolvedExistingPartyId = targetParty.id;
      plannedStepsAr.push(`ربط الجهة القائمة #${targetParty.id} (${targetParty.name} — ${targetParty.kind}) بالمعرّف الصريح.`);
    }
  } else {
    if (resolvedExistingPartyId !== null) {
      blockers.push({
        code: "staff_already_has_party",
        message: `ملف الموظف مرتبط سلفًا بالجهة #${resolvedExistingPartyId}؛ لا تُنشأ جهة ثانية مكررة.`,
      });
    }
    if (!input.party.confirmNewParty) {
      blockers.push({
        code: "confirm_new_party_required",
        message: "أكّد صراحةً أن الجهة جديدة وليست موجودة مسبقًا قبل إنشاء سجل جهة جديد.",
      });
    }
    if (input.personKind === "doctor" && input.party.kind !== "doctor") {
      blockers.push({ code: "party_kind_mismatch", message: "جهة الطبيب يجب أن تكون من نوع doctor." });
    }
    const partyDisplay = input.party.name ?? effectiveName;
    plannedStepsAr.push(
      `إنشاء جهة (${input.party.kind}) جديدة باسم «${partyDisplay}»${
        input.party.kind === "doctor" ? ` بنسبة عمولة ${input.party.commissionPercent}%` : ""
      } وربطها بالملف.`,
    );
  }

  // Account validation
  if (input.account.mode === "none") {
    if (targetStaff && targetStaff.linkedUserIds.length > 0) {
      plannedStepsAr.push(`الإبقاء على حساب الدخول المرتبط حاليًا (${targetStaff.linkedUserIds.map((id) => `#${id}`).join(", ")}).`);
    } else {
      plannedStepsAr.push("بدون حساب دخول (ملف عمل فقط).");
    }
  } else if (input.account.mode === "link_existing") {
    const linkedUserId = input.account.userId;
    const targetAcc = catalog.accounts.find((a) => a.id === linkedUserId) ?? null;
    if (protectedOwnerId !== null && linkedUserId === protectedOwnerId) {
      blockers.push({
        code: "protected_owner_immutable",
        message: "حساب المالك المحمي مصون ولا يجوز إعادة ربطه أو المساس به من هذا المسار.",
      });
    } else if (!targetAcc) {
      blockers.push({ code: "account_not_found", message: `حساب الدخول #${input.account.userId} غير موجود.` });
    } else {
      if (
        targetAcc.claimedByStaffId !== null
        && (targetStaff === null || targetAcc.claimedByStaffId !== targetStaff.id)
      ) {
        blockers.push({
          code: "account_already_claimed",
          message: `حساب الدخول #${targetAcc.id} (${targetAcc.username}) مرتبط سلفًا بملف الموظف #${targetAcc.claimedByStaffId}.`,
        });
      }
      if (
        targetAcc.partyId !== null
        && resolvedExistingPartyId !== null
        && targetAcc.partyId !== resolvedExistingPartyId
      ) {
        blockers.push({
          code: "account_party_conflict",
          message: `الحساب #${targetAcc.id} مرتبط بالجهة #${targetAcc.partyId} بينما الخطة تشير إلى الجهة #${resolvedExistingPartyId}.`,
        });
      }
      if (
        targetAcc.partyId !== null
        && input.party.mode === "create_new"
      ) {
        blockers.push({
          code: "account_already_has_party",
          message: `الحساب #${targetAcc.id} مرتبط سلفًا بالجهة #${targetAcc.partyId}؛ اربط الجهة القائمة بدل إنشاء جهة مكررة.`,
        });
      }
      if (
        catalog.staffEntryMode === "canonical"
        && input.personKind === "doctor"
        && targetAcc.partyId === null
        && (resolvedExistingPartyId !== null || input.party.mode === "create_new")
        && !actor.canCreateAdminAccounts
      ) {
        blockers.push({
          code: "clinician_link_requires_owner",
          message: "تغيير ربط الطبيب على حساب دخول موحّد قائم من صلاحيات المالك المحمي وحده.",
        });
      }
      plannedStepsAr.push(`ربط حساب الدخول القائم #${targetAcc.id} (${targetAcc.username} — ${targetAcc.role}) بالملف.`);
    }
  } else {
    if (catalog.b2AccountCreateReserved) {
      blockers.push({
        code: "ready_account_create_requires_b2",
        message:
          "إنشاء حساب دخول جديد في وضع الهوية المختومة (Ready) محجوز لمسار B2؛ يمكنك إتمام المعاينة وربط الحسابات/الجهات القائمة فقط.",
      });
    }
    if (!actor.canCreateAccounts) {
      blockers.push({
        code: "account_create_forbidden",
        message: "ليس لديك صلاحية إنشاء حساب دخول جديد.",
      });
    }
    if (input.account.role === "admin" && !actor.canCreateAdminAccounts) {
      blockers.push({
        code: "admin_role_requires_owner",
        message: "إنشاء حساب بدور مدير محصور بالمالك الموثّق.",
      });
    }
    if (
      protectedOwnerAccount
      && input.account.username.toLowerCase() === protectedOwnerAccount.username.toLowerCase()
    ) {
      blockers.push({
        code: "protected_owner_immutable",
        message: "لا يجوز إنشاء حساب يمس أو يطابق اسم دخول المالك المحمي.",
      });
    }
    if (input.personKind === "doctor" && input.account.role !== "doctor" && input.account.role !== "admin") {
      blockers.push({
        code: "doctor_account_role_mismatch",
        message: "حساب الطبيب يجب أن يحمل دور طبيب (أو مدير ممارس).",
      });
    }
    if (forCommit && input.account.password.length < 8) {
      blockers.push({
        code: "invalid_password",
        message: "كلمة المرور للحساب الجديد يجب ألا تقل عن 8 أحرف.",
      });
    }
    const candidateUsername = input.account.username.toLowerCase();
    if (
      (!protectedOwnerAccount || protectedOwnerAccount.username.toLowerCase() !== candidateUsername)
      && catalog.accounts.some((a) => a.username.toLowerCase() === candidateUsername)
    ) {
      blockers.push({
        code: "username_taken",
        message: `اسم الدخول «${input.account.username}» مستخدم بالفعل.`,
      });
    }
    plannedStepsAr.push(`إنشاء حساب دخول جديد (${input.account.username}) بدور (${input.account.role}) وربطه بالملف.`);
  }

  if (input.schedule) {
    plannedStepsAr.push(
      `إعداد جدول دوام مبدئي (${input.schedule.shiftStartTime}–${input.schedule.shiftEndTime}) بدءًا من ${input.schedule.effectiveFrom}.`,
    );
  }

  const existingVsMissing = {
    hasExistingStaff: input.staff.mode === "use_existing" && targetStaff !== null,
    hasExistingAccount:
      input.account.mode === "link_existing"
      || Boolean(targetStaff && targetStaff.linkedUserIds.length > 0 && input.account.mode === "none"),
    hasExistingParty:
      input.party.mode === "link_existing"
      || Boolean(targetStaff?.linkedPartyId && input.party.mode === "none"),
    willCreateStaff: input.staff.mode === "create_new",
    willCreateAccount: input.account.mode === "create_new",
    willCreateParty: input.party.mode === "create_new",
  };

  const planDigest = digestOf({
    staffEntryMode: catalog.staffEntryMode,
    intentDigest: computeOnboardingIntentDigest(input),
    existingVsMissing,
    blockers,
  });

  return {
    staffEntryMode: catalog.staffEntryMode,
    b2AccountCreateReserved: catalog.b2AccountCreateReserved,
    personKind: input.personKind,
    existingVsMissing,
    plannedStepsAr,
    sameNameNoticesAr,
    blockers,
    readyToCommit: blockers.length === 0,
    planDigest,
  };
}

const FORBIDDEN_BLOCKER_CODES = new Set<string>([
  "account_create_forbidden",
  "admin_role_requires_owner",
  "protected_owner_immutable",
  "clinician_link_requires_owner",
  "privilege_escalation_forbidden",
]);

function mapCanonicalProofRefusal(
  error: unknown,
  creatingNewAccount: boolean,
): HrOnboardingError | null {
  if (error instanceof HrOnboardingError) return error;
  if (!(error instanceof Error) || !/^STAFF_(OPERATION|RUNTIME|DIRECTORY|READ)_[A-Z_]+$/.test(error.message)) {
    return null;
  }
  const code = error.message;
  if (/(CAPABILITY|RECORD_SCOPE)_DENIED$/.test(code)) {
    return new HrOnboardingError("forbidden", 403, "ليس لديك الصلاحية المقررة لإدارة وإضافة الطاقم.");
  }
  if (/(SESSION|STALE|EXPIRED|SUBJECT|BINDING|USERNAME|CREDENTIAL|PERMISSIONS|PROVIDER|ACCOUNT_INVALID)/.test(code)) {
    return new HrOnboardingError(code, 401, "انتهت الجلسة أو تغيّرت صلاحياتك. سجّل الدخول من جديد.");
  }
  if (creatingNewAccount) {
    return new HrOnboardingError(
      "ready_account_create_requires_b2",
      409,
      "الهوية الموحّدة غير مختومة في حالة الجاهزية (Ready)؛ لا يُنشأ حساب جديد خارج حالة الختم المعتمدة.",
    );
  }
  return new HrOnboardingError(code, 503, "الهوية الموحّدة غير جاهزة الآن. أعد المحاولة لاحقًا.");
}

async function currentTransactionXid(client: DbClient): Promise<string> {
  await client.query("SAVEPOINT hr_b2_onboarding_tx_check");
  await client.query("RELEASE SAVEPOINT hr_b2_onboarding_tx_check");
  const { rows } = await client.query<{ xid: string; isolation: string }>(
    "SELECT pg_current_xact_id()::text AS xid, current_setting('transaction_isolation') AS isolation",
  );
  if (rows.length !== 1 || rows[0].isolation !== "read committed") {
    throw new Error("STAFF_OPERATION_TRANSACTION_REQUIRED");
  }
  return rows[0].xid;
}

export async function previewHrUnifiedOnboarding(
  pool: DbPool = getPool(),
  rawInput: unknown,
  actor: HrOnboardingActor,
  options?: {
    readonly canonicalSession?: VerifiedDurableSession;
    readonly schema?: string;
  },
): Promise<HrOnboardingPlanPreview> {
  const parsed = parseOnboardingInput(rawInput);
  const s = staffIdentitySchemaName(options?.schema ?? "public");

  if (options?.canonicalSession) {
    try {
      return await withIsolation(pool, "READ COMMITTED", async (client) => {
        await client.query(
          "SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))",
          [staffLifecycleLockKey(s)],
        );
        const actorProof = await loadExclusiveWriterAuthority(
          client,
          options.canonicalSession!,
          "hr.staff.manage",
          s,
        );
        const liveActor: HrOnboardingActor = {
          userId: actorProof.user.id,
          username: actorProof.user.username,
          role: actorProof.user.role,
          canCreateAccounts:
            actorProof.access.isOwner || hasStaffCapability(actorProof.access, "staff.accounts.create"),
          canCreateAdminAccounts: actorProof.access.isOwner,
        };
        const catalog = await loadHrOnboardingCatalogOn(client, {
          schema: s,
          b2CanonicalAuthorized: true,
          actor: liveActor,
          protectedOwnerUserId: actorProof.ownerUserId,
        });
        return evaluatePlan(catalog, parsed, liveActor, false);
      });
    } catch (error) {
      const mapped = mapCanonicalProofRefusal(error, parsed.account.mode === "create_new");
      if (mapped) throw mapped;
      throw error;
    }
  }

  const client = await pool.connect();
  try {
    const catalog = await loadHrOnboardingCatalogOn(client, {
      schema: s,
      b2CanonicalAuthorized: false,
      actor,
    });
    return evaluatePlan(catalog, parsed, actor, false);
  } finally {
    client.release();
  }
}

export async function commitHrUnifiedOnboarding(
  pool: DbPool = getPool(),
  rawInput: unknown,
  actor: HrOnboardingActor,
  options?: {
    readonly idempotencyKey: unknown;
    readonly confirmedPlan?: unknown;
    /** Live verified canonical session handle — REQUIRED for canonical B2 operations. */
    readonly canonicalSession?: VerifiedDurableSession;
    readonly schema?: string;
    /** Test-only failure injection hook inside the transaction before final receipt/commit. */
    readonly beforeFinalReceipt?: (client: DbClient) => Promise<void>;
  },
): Promise<HrOnboardingCommitResult> {
  const key = typeof options?.idempotencyKey === "string" ? options.idempotencyKey.trim() : "";
  if (key.length < 8 || key.length > 128 || /\s/.test(key)) {
    throw new HrOnboardingError(
      "invalid_idempotency_key",
      400,
      "مفتاح منع التكرار (idempotencyKey) مطلوب بطول 8 إلى 128 حرفًا بدون مسافات.",
    );
  }
  if (options?.confirmedPlan !== true) {
    throw new HrOnboardingError(
      "plan_confirmation_required",
      400,
      "يلزم تأكيد خطة الإنشاء والربط قبل التنفيذ.",
    );
  }

  const parsed = parseOnboardingInput(rawInput);
  const s = staffIdentitySchemaName(options?.schema ?? "public");
  const intentDigest = computeOnboardingIntentDigest(parsed);
  const prehashedPassword =
    parsed.account.mode === "create_new" && parsed.account.password.length >= 8
      ? await hashPassword(parsed.account.password)
      : null;

  try {
    return await withIsolation(pool, "READ COMMITTED", async (client) => {
      const txXid = await currentTransactionXid(client);
      const entryMode = await readStaffEntryMode(client, s);
      const isCanonical = entryMode === "canonical";

      let canonicalActorProof: ProvedAccountAuthority | null = null;
      let effectiveActor: HrOnboardingActor = actor;
      let protectedOwnerUserId: number | null = null;

      if (isCanonical) {
        if (!options?.canonicalSession) {
          if (parsed.account.mode === "create_new") {
            throw new HrOnboardingError(
              "ready_account_create_requires_b2",
              409,
              "إنشاء حساب دخول جديد في وضع الهوية المختومة (Ready) محجوز لمسار B2 المصرح به.",
            );
          }
          throw new HrOnboardingError(
            "canonical_session_required",
            409,
            "قاعدة البيانات في وضع الهوية الموحّدة؛ يلزم مسار جلسة الهوية الموحّدة المصرح به.",
          );
        }

        // Fixed system-wide lock order: EXCLUSIVE canonical lifecycle fence FIRST,
        // then idempotency key lock, then HR person-identity domain lock.
        await client.query("SET LOCAL lock_timeout = '5s'");
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
          [staffLifecycleLockKey(s)],
        );
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
          [`hr-onboarding-key:${key}`],
        );
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('hr-person-identity-v1', 0))");

        // Freshly prove live canonical actor inside the exclusive fence (never trust caller projections).
        canonicalActorProof = await loadExclusiveWriterAuthority(
          client,
          options.canonicalSession,
          "hr.staff.manage",
          s,
        );
        effectiveActor = {
          userId: canonicalActorProof.user.id,
          username: canonicalActorProof.user.username,
          role: canonicalActorProof.user.role,
          canCreateAccounts:
            canonicalActorProof.access.isOwner
            || hasStaffCapability(canonicalActorProof.access, "staff.accounts.create"),
          canCreateAdminAccounts: canonicalActorProof.access.isOwner,
        };
        protectedOwnerUserId = canonicalActorProof.ownerUserId;
      } else {
        // Legacy / Studio mode: serialize identical idempotency keys first, then person-identity fence.
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
          [`hr-onboarding-key:${key}`],
        );
      }

      const priorRun = await client.query<{
        intent_digest: string;
        response: HrOnboardingCommitResult;
      }>(
        `SELECT intent_digest, response FROM ${s}.hr_onboarding_runs WHERE idempotency_key = $1 LIMIT 1`,
        [key],
      );
      if (priorRun.rows[0]) {
        if (priorRun.rows[0].intent_digest !== intentDigest) {
          throw new HrOnboardingError(
            "idempotency_key_payload_mismatch",
            409,
            "مفتاح منع التكرار مستخدم سلفًا لطلب بمحتوى مختلف؛ تم رفض الطلب لمنع تغيير نتيجة عملية سابقة.",
          );
        }
        const saved = priorRun.rows[0].response;
        return {
          ...saved,
          replayed: true,
        };
      }

      if (!isCanonical) {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('hr-person-identity-v1', 0))");
      }

      const catalog = await loadHrOnboardingCatalogOn(client, {
        schema: s,
        b2CanonicalAuthorized: isCanonical && canonicalActorProof !== null,
        actor: effectiveActor,
        protectedOwnerUserId: isCanonical ? protectedOwnerUserId : undefined,
      });
      if (!isCanonical) {
        protectedOwnerUserId = catalog.protectedOwnerUserId ?? null;
      }

      const evaluated = evaluatePlan(catalog, parsed, effectiveActor, true);
      if (!evaluated.readyToCommit) {
        const first = evaluated.blockers[0]!;
        const status = FORBIDDEN_BLOCKER_CODES.has(first.code)
          ? 403
          : first.code === "invalid_password"
            ? 400
            : 409;
        throw new HrOnboardingError(first.code, status, first.message);
      }

      let existingStaffRow: {
        id: number;
        full_name: string;
        user_id: number | null;
        identity_revision: number;
      } | null = null;

      if (parsed.staff.mode === "use_existing") {
        const { rows } = await client.query<{
          id: number;
          full_name: string;
          user_id: number | null;
          identity_revision: number;
        }>(
          `SELECT id, full_name, user_id, identity_revision FROM ${s}.hr_staff WHERE id = $1 FOR UPDATE`,
          [parsed.staff.staffId],
        );
        if (!rows[0]) {
          throw new HrOnboardingError("staff_not_found", 404, "ملف الموظف غير موجود.");
        }
        if (protectedOwnerUserId !== null && rows[0].user_id === protectedOwnerUserId) {
          throw new HrOnboardingError(
            "protected_owner_immutable",
            403,
            "ملف وحساب المالك المحمي مصونان ولا يجوز تعديل روابطهما من هذا المسار.",
          );
        }
        existingStaffRow = rows[0];
      }

      const effectivePersonName =
        parsed.staff.mode === "create_new" ? parsed.staff.fullName : existingStaffRow!.full_name;

      // 3. Party creation or explicit ID lock (never name-matched!)
      let partyId: number | null = null;
      if (parsed.party.mode === "link_existing") {
        const { rows } = await client.query<{ id: number; kind: string; is_active: boolean }>(
          `SELECT id, kind, is_active FROM ${s}.parties WHERE id = $1 FOR UPDATE`,
          [parsed.party.partyId],
        );
        if (!rows[0] || !rows[0].is_active) {
          throw new HrOnboardingError("party_unavailable", 409, "الجهة المختارة غير متاحة أو غير نشطة.");
        }
        partyId = Number(rows[0].id);
      } else if (parsed.party.mode === "create_new") {
        const partyName = parsed.party.name ?? effectivePersonName;
        if (parsed.party.kind === "doctor") {
          const createdParty = await createPartyOn(
            client,
            {
              name: partyName,
              kind: "doctor",
              phone: parsed.party.phone,
              commissionPercent: parsed.party.commissionPercent,
              note: null,
            },
            {
              actor: effectiveActor.username,
              actorRole: effectiveActor.role,
              reason: parsed.reason,
            },
          );
          partyId = createdParty.id;
          if (parsed.party.commissionBasis === "invoiced" || parsed.party.commissionPercent >= 0) {
            const cfg: DoctorCommissionConfig = parseDoctorCommissionConfig({
              calculationMode: "percentage",
              defaultPercent: parsed.party.commissionPercent,
              deductLabCost: false,
              deductMaterialCost: false,
              basis: parsed.party.commissionBasis,
            });
            await client.query(
              `INSERT INTO ${s}.doctor_commission_history (party_id, effective_from, source, percent, config, recorded_by, reason)
               VALUES ($1, clock_timestamp(), 'advanced', $2, $3::jsonb, $4, $5)`,
              [partyId, parsed.party.commissionPercent, JSON.stringify(cfg), effectiveActor.username, parsed.reason],
            );
          }
        } else {
          const { rows: [empParty] } = await client.query<{ id: number }>(
            `INSERT INTO ${s}.parties (name, kind, phone, commission_percent, is_active) VALUES ($1, 'employee', $2, 0, TRUE) RETURNING id`,
            [partyName, parsed.party.phone],
          );
          partyId = Number(empParty.id);
        }
        await insertAuditRow(
          client,
          {
            action: "party.create",
            entity: "party",
            entityId: String(partyId),
            entityLabel: partyName,
            actor: effectiveActor.username,
            actorRole: effectiveActor.role,
            details: { id: partyId, name: partyName, kind: parsed.party.kind, via: "hr_unified_onboarding" },
          },
          s,
        );
      } else if (existingStaffRow) {
        const existingCatalogStaff = catalog.staff.find((st) => st.id === existingStaffRow!.id);
        partyId = existingCatalogStaff?.linkedPartyId ?? null;
      }

      // 4. Account creation (+ B2 per-account binding in canonical ready state) or explicit ID lock
      let userId: number | null = null;
      let boundSubjectId: string | null = null;
      let boundRegistryRevision: string | null = null;

      if (parsed.account.mode === "link_existing") {
        if (protectedOwnerUserId !== null && parsed.account.userId === protectedOwnerUserId) {
          throw new HrOnboardingError(
            "protected_owner_immutable",
            403,
            "حساب المالك المحمي مصون ولا يجوز إعادة ربطه أو المساس به من هذا المسار.",
          );
        }
        const { rows } = await client.query<{
          id: number;
          username: string;
          role: string;
          party_id: number | null;
          authorization_mode?: string;
        }>(
          isCanonical
            ? `SELECT id, username, role, party_id, authorization_mode FROM ${s}.users WHERE id = $1 FOR UPDATE`
            : `SELECT id, username, role, party_id FROM ${s}.users WHERE id = $1 FOR UPDATE`,
          [parsed.account.userId],
        );
        if (!rows[0]) {
          throw new HrOnboardingError("account_not_found", 404, "حساب الدخول غير موجود.");
        }
        if (isCanonical) {
          if (rows[0].authorization_mode !== "canonical") {
            throw new HrOnboardingError(
              "account_not_canonical",
              409,
              "حساب الدخول المختار ليس في وضع الهوية الموحّدة.",
            );
          }
          const { rows: currentBinding } = await client.query<{ subject_id: string }>(
            `SELECT subject_id::text FROM ${s}.staff_identity_current WHERE user_id = $1 FOR SHARE`,
            [parsed.account.userId],
          );
          if (currentBinding.length !== 1) {
            throw new HrOnboardingError(
              "account_binding_missing",
              409,
              "حساب الدخول المختار لا يملك ربط هوية نشطًا.",
            );
          }
        }
        userId = Number(rows[0].id);
        if (rows[0].party_id !== null && partyId === null) {
          partyId = Number(rows[0].party_id);
        } else if (
          parsed.personKind === "doctor"
          && partyId !== null
          && rows[0].party_id === null
        ) {
          if (isCanonical && !effectiveActor.canCreateAdminAccounts) {
            throw new HrOnboardingError(
              "clinician_link_requires_owner",
              403,
              "تغيير ربط الطبيب على حساب دخول موحّد قائم من صلاحيات المالك المحمي وحده.",
            );
          }
          await client.query(`UPDATE ${s}.users SET party_id = $2 WHERE id = $1`, [userId, partyId]);
        } else if (
          rows[0].party_id !== null
          && partyId !== null
          && Number(rows[0].party_id) !== partyId
        ) {
          throw new HrOnboardingError("account_party_conflict", 409, "حساب الدخول مرتبط بجهة مختلفة عن الجهة المختارة.");
        }
      } else if (parsed.account.mode === "create_new") {
        if (!effectiveActor.canCreateAccounts) {
          throw new HrOnboardingError("account_create_forbidden", 403, "ليس لديك صلاحية إنشاء حساب دخول جديد.");
        }
        if (parsed.account.role === "admin" && !effectiveActor.canCreateAdminAccounts) {
          throw new HrOnboardingError("admin_role_requires_owner", 403, "إنشاء حساب بدور مدير محصور بالمالك الموثّق.");
        }

        const doctorConfigJson =
          parsed.personKind === "doctor" && parsed.party.mode === "create_new"
            ? JSON.stringify(
                parseDoctorCommissionConfig({
                  calculationMode: "percentage",
                  defaultPercent: parsed.party.commissionPercent,
                  deductLabCost: false,
                  deductMaterialCost: false,
                  basis: parsed.party.commissionBasis,
                }),
              )
            : null;

        if (isCanonical) {
          const initialCanonicalPermissions = JSON.stringify(initialReadyCanonicalCapabilityDocument());
          const { rows: [createdUser] } = await client.query<{ id: number; username: string }>(
            `INSERT INTO ${s}.users (
               username, display_name, password_hash, role, party_id, specialty, branch,
               commission_config, permissions, authorization_mode, is_active
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'canonical', TRUE)
             RETURNING id, username`,
            [
              parsed.account.username,
              parsed.account.displayName ?? effectivePersonName,
              prehashedPassword!,
              parsed.account.role,
              parsed.personKind === "doctor" ? partyId : null,
              parsed.account.specialty,
              parsed.account.branch,
              doctorConfigJson,
              initialCanonicalPermissions,
            ],
          );
          userId = Number(createdUser.id);

          // B2 Per-Account Ready-State Incarnation Binding (B2_PER_ACCOUNT_BINDING.md §3.4)
          const { rows: [idState] } = await client.query<{
            realm_id: string;
            generation_id: string;
            registry_revision: string;
            status: string;
          }>(
            `SELECT realm_id::text, generation_id::text, registry_revision::text, status
               FROM ${s}.staff_identity_state
              WHERE singleton
                FOR UPDATE`,
          );
          if (
            !idState
            || idState.status !== "ready"
            || idState.realm_id !== canonicalActorProof!.realmId
            || idState.generation_id !== canonicalActorProof!.generationId
          ) {
            throw new HrOnboardingError(
              "ready_account_create_requires_b2",
              409,
              "حالة الهوية المختومة تغيّرت أثناء التنفيذ؛ تم إيقاف إنشاء الحساب بأمان.",
            );
          }

          const nextRegRev = (BigInt(idState.registry_revision) + 1n).toString();
          const newSubjectId = randomUUID();

          const casUpdate = await client.query(
            `UPDATE ${s}.staff_identity_state
                SET registry_revision = $1::bigint
              WHERE singleton
                AND status = 'ready'
                AND generation_id = $2::uuid
                AND registry_revision = $3::bigint`,
            [nextRegRev, idState.generation_id, idState.registry_revision],
          );
          if (casUpdate.rowCount !== 1) {
            throw new HrOnboardingError(
              "identity_state_cas_conflict",
              409,
              "تعارض تزامن على سجل الهوية الموحّدة؛ أعد المحاولة.",
            );
          }

          await client.query(
            `INSERT INTO ${s}.staff_identity_subjects (
               subject_id, realm_id, user_id_at_binding, created_generation_id, created_registry_revision
             ) VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5::bigint)`,
            [newSubjectId, idState.realm_id, userId, idState.generation_id, nextRegRev],
          );
          await client.query(
            `INSERT INTO ${s}.staff_identity_binding_events (
               registry_revision, generation_id, user_id, previous_subject_id, new_subject_id
             ) VALUES ($1::bigint, $2::uuid, $3, NULL, $4::uuid)`,
            [nextRegRev, idState.generation_id, userId, newSubjectId],
          );
          await client.query(
            `INSERT INTO ${s}.staff_identity_current (
               user_id, subject_id, bound_registry_revision
             ) VALUES ($1, $2::uuid, $3::bigint)`,
            [userId, newSubjectId, nextRegRev],
          );

          boundSubjectId = newSubjectId;
          boundRegistryRevision = nextRegRev;

          await insertAuditRow(
            client,
            {
              action: "staff.account.create",
              entity: "user",
              entityId: String(userId),
              entityLabel: createdUser.username,
              actor: effectiveActor.username,
              actorRole: effectiveActor.role,
              details: {
                userId,
                username: createdUser.username,
                role: parsed.account.role,
                partyId: parsed.personKind === "doctor" ? partyId : null,
                subjectId: newSubjectId,
                generationId: idState.generation_id,
                boundRegistryRevision: nextRegRev,
                confirmation: "pending",
                patientScope: "none",
                appointmentScope: "none",
                grantsCount: 0,
                via: "hr_unified_onboarding_b2",
              },
            },
            s,
          );
        } else {
          const { rows: [createdUser] } = await client.query<{ id: number; username: string }>(
            `INSERT INTO ${s}.users (
               username, display_name, password_hash, role, party_id, specialty, branch, commission_config, is_active
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE)
             RETURNING id, username`,
            [
              parsed.account.username,
              parsed.account.displayName ?? effectivePersonName,
              prehashedPassword!,
              parsed.account.role,
              parsed.personKind === "doctor" ? partyId : null,
              parsed.account.specialty,
              parsed.account.branch,
              doctorConfigJson,
            ],
          );
          userId = Number(createdUser.id);
          await insertAuditRow(
            client,
            {
              action: "user.create",
              entity: "user",
              entityId: String(userId),
              entityLabel: createdUser.username,
              actor: effectiveActor.username,
              actorRole: effectiveActor.role,
              details: {
                userId,
                username: createdUser.username,
                role: parsed.account.role,
                partyId: parsed.personKind === "doctor" ? partyId : null,
                via: "hr_unified_onboarding",
              },
            },
            s,
          );
        }
      }

      // 5. HR Staff creation or atomic revision advance + formal hr_identity_* ledger links
      let staffId: number;
      let nextRevision: number;
      if (parsed.staff.mode === "create_new") {
        nextRevision = 1;
        const initialWorkStatus =
          parsed.staff.hireDate !== null || parsed.personKind === "doctor" || parsed.staff.contractKind !== "unspecified"
            ? "active"
            : "unconfirmed";
        const { rows: [createdStaff] } = await client.query<{ id: number }>(
          `INSERT INTO ${s}.hr_staff (
             full_name, job_title, department, phone, hire_date, work_status,
             contract_kind, salary_amount_minor, salary_currency, salary_period, salary_effective_on,
             user_id, user_linked_at, identity_revision, created_by
           ) VALUES (
             $1, $2, $3, $4, $5::date, $6,
             $7, $8, $9, $10, $11::date,
             $12, CASE WHEN $12::int IS NOT NULL THEN clock_timestamp() ELSE NULL END, 1, $13
           ) RETURNING id`,
          [
            parsed.staff.fullName,
            parsed.staff.jobTitle,
            parsed.staff.department,
            parsed.staff.phone,
            parsed.staff.hireDate,
            initialWorkStatus,
            parsed.staff.contractKind,
            parsed.staff.salaryAmountMinor,
            parsed.staff.salaryCurrency,
            parsed.staff.salaryPeriod,
            parsed.staff.salaryEffectiveOn,
            userId,
            effectiveActor.username,
          ],
        );
        staffId = Number(createdStaff.id);
      } else {
        staffId = existingStaffRow!.id;
        const prevRevision = Number(existingStaffRow!.identity_revision);
        nextRevision = prevRevision + 1;
        if (prevRevision === 0 && existingStaffRow!.user_id === null && userId !== null) {
          await client.query(
            `UPDATE ${s}.hr_staff
                SET user_id = $2,
                    user_linked_at = clock_timestamp(),
                    identity_revision = $3,
                    updated_at = clock_timestamp()
              WHERE id = $1 AND identity_revision = 0`,
            [staffId, userId, nextRevision],
          );
        } else {
          await client.query(
            `UPDATE ${s}.hr_staff
                SET identity_revision = $2,
                    updated_at = clock_timestamp()
              WHERE id = $1 AND identity_revision = $3`,
            [staffId, nextRevision, prevRevision],
          );
        }
      }

      const runId = randomUUID();
      const eventIds: string[] = [];
      const recordEvent = async (action: string, details: Record<string, unknown>) => {
        const { rows: [ev] } = await client.query<{ id: string }>(
          `INSERT INTO ${s}.hr_identity_events (
             run_id, staff_id, revision, actor_user_id, action, reason, source_ref, details
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
           RETURNING id::text AS id`,
          [
            runId,
            staffId,
            nextRevision,
            effectiveActor.userId,
            action,
            parsed.reason,
            `onboarding:${key.slice(0, 80)}`,
            JSON.stringify(details),
          ],
        );
        eventIds.push(ev.id);
        return ev.id;
      };

      await recordEvent(parsed.staff.mode === "create_new" ? "create" : "confirm", {
        via: isCanonical ? "hr_unified_onboarding_b2" : "hr_unified_onboarding",
        previousRevision: nextRevision - 1,
      });

      if (userId !== null) {
        const alreadyLinkedAcc = await client.query(
          `SELECT 1 FROM ${s}.hr_staff_account_links WHERE staff_id = $1 AND user_id = $2 AND closed_at IS NULL`,
          [staffId, userId],
        );
        if (alreadyLinkedAcc.rowCount === 0) {
          const evId = await recordEvent("link_account", {
            userId,
            ...(boundSubjectId ? { subjectId: boundSubjectId, boundRegistryRevision } : {}),
          });
          await client.query(
            `INSERT INTO ${s}.hr_staff_account_links (staff_id, user_id, opened_event_id) VALUES ($1, $2, $3)`,
            [staffId, userId, evId],
          );
        }
      }

      if (partyId !== null) {
        const alreadyLinkedParty = await client.query(
          `SELECT 1 FROM ${s}.hr_staff_party_links WHERE staff_id = $1 AND party_id = $2 AND closed_at IS NULL`,
          [staffId, partyId],
        );
        if (alreadyLinkedParty.rowCount === 0) {
          const evId = await recordEvent("link_party", { partyId });
          await client.query(
            `INSERT INTO ${s}.hr_staff_party_links (staff_id, party_id, opened_event_id) VALUES ($1, $2, $3)`,
            [staffId, partyId, evId],
          );
        }
      }

      const identityRunReceipt = {
        runId,
        requestId: `onb-${key.slice(0, 80)}`,
        planDigest: digestOf({ runId, key, intentDigest }),
        actorUserId: effectiveActor.userId,
        people: [
          {
            key: `staff:${staffId}`,
            staffId,
            revision: nextRevision,
            action: parsed.staff.mode === "create_new" ? "create" : "link",
            eventIds,
          },
        ],
      };
      await client.query(
        `INSERT INTO ${s}.hr_identity_import_runs (
           id, actor_user_id, operation, request_id, plan_digest, intent_digest, response
         ) VALUES ($1, $2, 'apply', $3, $4, $5, $6::jsonb)`,
        [
          runId,
          effectiveActor.userId,
          `onb-${key.slice(0, 80)}`,
          identityRunReceipt.planDigest,
          intentDigest,
          JSON.stringify(identityRunReceipt),
        ],
      );

      // 6. Optional initial work schedule
      let scheduleId: number | null = null;
      if (parsed.schedule) {
        const { rows: [sched] } = await client.query<{ id: number }>(
          `INSERT INTO ${s}.hr_work_schedules (
             staff_id, name, schedule_type, effective_from, working_days,
             shift_start_time, shift_end_time, is_active, created_by
           ) VALUES ($1, $2, 'morning', $3::date, $4::jsonb, $5, $6, TRUE, $7)
           RETURNING id`,
          [
            staffId,
            `دوام ${effectivePersonName}`,
            parsed.schedule.effectiveFrom,
            JSON.stringify(parsed.schedule.workingDays),
            parsed.schedule.shiftStartTime,
            parsed.schedule.shiftEndTime,
            effectiveActor.username,
          ],
        );
        scheduleId = Number(sched.id);
      }

      if (options?.beforeFinalReceipt) {
        await options.beforeFinalReceipt(client);
      }

      const response: HrOnboardingCommitResult = {
        ok: true,
        replayed: false,
        runId,
        idempotencyKey: key,
        staffId,
        userId,
        partyId,
        scheduleId,
        identityRevision: nextRevision,
        summaryAr: `اكتمل التسجيل والربط الموحّد: ملف HR #${staffId}${
          userId ? ` · حساب #${userId}` : " · بلا حساب دخول"
        }${partyId ? ` · جهة #${partyId}` : " · بلا جهة مالية"}.`,
      };

      await client.query(
        `INSERT INTO ${s}.hr_onboarding_runs (
           id, actor_user_id, idempotency_key, intent_digest, staff_id, user_id, party_id, response
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
        [runId, effectiveActor.userId, key, intentDigest, staffId, userId, partyId, JSON.stringify(response)],
      );

      await insertAuditRow(
        client,
        {
          action: "hr.onboarding.complete",
          entity: "hr_staff",
          entityId: String(staffId),
          entityLabel: effectivePersonName,
          actor: effectiveActor.username,
          actorRole: effectiveActor.role,
          details: {
            runId,
            idempotencyKey: key,
            personKind: parsed.personKind,
            staffId,
            userId,
            partyId,
            scheduleId,
            identityRevision: nextRevision,
            ...(boundSubjectId ? { subjectId: boundSubjectId, boundRegistryRevision } : {}),
            reason: parsed.reason,
          },
        },
        s,
      );

      // 7. Final pre-commit canonical re-proof: full chain history integrity, actor session unaffected,
      //    protected owner invariant untouched, and new target administrative state valid.
      if (isCanonical && canonicalActorProof && options?.canonicalSession) {
        const finalActorProof = await loadExclusiveWriterAuthority(
          client,
          options.canonicalSession,
          "hr.staff.manage",
          s,
        );
        if (
          finalActorProof.ownerUserId !== canonicalActorProof.ownerUserId
          || finalActorProof.readyOwnerSubjectId !== canonicalActorProof.readyOwnerSubjectId
          || finalActorProof.controlEpoch !== canonicalActorProof.controlEpoch
          || finalActorProof.generationId !== canonicalActorProof.generationId
          || finalActorProof.boundRegistryRevision !== canonicalActorProof.boundRegistryRevision
        ) {
          throw new Error("STAFF_OPERATION_AUTHORITY_CHANGED");
        }
        if (parsed.account.mode === "create_new" && userId !== null) {
          const targetAdmin = await loadAdministrativeTargetState(client, userId, s, "share");
          if (
            targetAdmin.isOwner
            || targetAdmin.document.confirmation !== "pending"
            || targetAdmin.document.patientScope !== "none"
            || targetAdmin.document.appointmentScope !== "none"
            || Object.keys(targetAdmin.document.grants).length !== 0
            || (parsed.personKind === "doctor" && targetAdmin.provider !== "active")
          ) {
            throw new Error("STAFF_OPERATION_TARGET_INVALID");
          }
        }
        if ((await currentTransactionXid(client)) !== txXid) {
          throw new Error("STAFF_OPERATION_TRANSACTION_CHANGED");
        }
        if (!revalidateVerifiedDurableSession(options.canonicalSession)) {
          throw new Error("STAFF_OPERATION_SESSION_EXPIRED");
        }
      } else if ((await currentTransactionXid(client)) !== txXid) {
        throw new Error("STAFF_OPERATION_TRANSACTION_CHANGED");
      }

      return response;
    });
  } catch (error) {
    const mapped = mapCanonicalProofRefusal(error, parsed.account.mode === "create_new");
    if (mapped) throw mapped;
    const pgCode = (error as { code?: unknown } | null)?.code;
    if (pgCode === "23505") {
      throw new HrOnboardingError(
        "onboarding_conflict",
        409,
        "تعارض تكرار في بيانات الحساب أو الربط؛ راجع السجلات القائمة.",
      );
    }
    throw error;
  }
}
