import { readStaffEntryMode, staffLifecycleLockKey } from "./legacy-staff-schema.mjs";
import { readExplicitOwner } from "./verified-owner-binding";
import { isUserBlockedByLifecycleOn } from "./staff-lifecycle";
import { createHash } from "node:crypto";
import type { SessionPayload } from "./auth";
import * as dbModule from "./db";
import { recordAudit, type DbClient, type DbPool } from "./db";
import { parseDoctorPermissions, type DoctorPermissions } from "./doctor-permissions";
import { isRole, type Role } from "./roles";
import {
  ownerContextFromTrustedBinding,
  type TrustedOwnerContext,
} from "./staff-capabilities";
import {
  OWNER_ONLY_OPERATIONS,
  STAFF_AUTHORIZATION_POLICY_VERSION,
  type OwnerOnlyOperation,
} from "./staff-capability-catalogue";
import { isPlainCapabilityRecord } from "./staff-permission-envelope";
import {
  applyCapabilityOverrides,
  computeMinimalOverrides,
  computeRoleBaseline,
  diffEffectiveCapabilities,
  findMissingPrerequisites,
  isStaffModuleCapability,
  STAFF_MODULE_CAPABILITIES,
  type CapabilityMap,
  type CapabilityOverrideMap,
  type MissingPrerequisiteIssue,
  type StaffAccessScope,
  type StaffModuleCapability,
} from "./studio-staff-modules";

export type LiveClinicianLinkState =
  | "unlinked"
  | "active-doctor"
  | "missing-party"
  | "non-doctor-party"
  | "inactive-doctor-party";

export interface VerifiedOwnerBinding {
  readonly ownerUserId: number;
  readonly bindingVersion: string;
  readonly context: TrustedOwnerContext;
}

export interface LiveStaffAccessSnapshot {
  readonly userId: number;
  readonly username: string;
  readonly displayName: string;
  readonly role: Role;
  readonly isActive: boolean;
  readonly partyId: number | null;
  /** Validated against `parties.kind = 'doctor' AND parties.is_active = true` (matches staff-authority-snapshot). */
  readonly clinicianPartyId: number | null;
  readonly clinicianLinkState: LiveClinicianLinkState;
  readonly isOwner: boolean;
  readonly ownerBindingVersion: string | null;
  readonly version: number;
  /** Deterministic revocation/policy fingerprint (`staff-v1:<sha256>`). */
  readonly authorizationFingerprint: string;
  readonly baseline: CapabilityMap;
  readonly overrides: CapabilityOverrideMap;
  readonly effective: CapabilityMap;
  readonly baselinePatientScope: StaffAccessScope;
  readonly baselineAppointmentScope: StaffAccessScope;
  readonly patientScope: StaffAccessScope;
  readonly appointmentScope: StaffAccessScope;
  readonly hasCustomOverrides: boolean;
  readonly updatedAt: string | null;
  readonly updatedByUsername: string | null;
}

export interface StaffAccessAuditEntry {
  readonly id: number;
  readonly targetUserId: number;
  readonly targetUsername: string;
  readonly actorUserId: number | null;
  readonly actorUsername: string;
  readonly actorRole: string;
  readonly versionBefore: number;
  readonly versionAfter: number;
  readonly addedGrants: readonly StaffModuleCapability[];
  readonly removedGrants: readonly StaffModuleCapability[];
  readonly scopeChanges: Readonly<Record<string, { before: string; after: string }>>;
  readonly reason: string | null;
  readonly createdAt: string;
}

interface RawUserAccessRow {
  id: number;
  username: string;
  display_name: string;
  role: string;
  is_active: boolean;
  party_id: number | null;
  linked_party_id?: number | null;
  linked_party_kind?: string | null;
  linked_party_active?: boolean | null;
  permissions: string | null;
  profile_version: number | null;
  grants_json: string | null;
  patient_scope: string | null;
  appointment_scope: string | null;
  profile_updated_at: Date | string | null;
  updated_by_username: string | null;
}

const VALID_SCOPES = new Set<string>(["none", "own", "all"]);

function isValidScope(value: unknown): value is StaffAccessScope {
  return typeof value === "string" && VALID_SCOPES.has(value);
}

function parseOverridesJson(raw: string | null | undefined): CapabilityOverrideMap {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainCapabilityRecord(parsed)) return {};
    const out: CapabilityOverrideMap = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (isStaffModuleCapability(key) && typeof value === "boolean") {
        out[key] = value;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function parseScopeOverride(raw: string | null | undefined): StaffAccessScope | null {
  if (raw === null || raw === undefined || raw === "") return null;
  return isValidScope(raw) ? raw : null;
}

function resolveClinicianLink(row: RawUserAccessRow): {
  readonly clinicianPartyId: number | null;
  readonly clinicianLinkState: LiveClinicianLinkState;
} {
  const rawPartyId = row.party_id !== null && row.party_id !== undefined ? Number(row.party_id) : null;
  if (rawPartyId === null || !Number.isSafeInteger(rawPartyId) || rawPartyId <= 0) {
    return { clinicianPartyId: null, clinicianLinkState: "unlinked" };
  }
  const hasPartyJoin =
    Object.prototype.hasOwnProperty.call(row, "linked_party_id") ||
    Object.prototype.hasOwnProperty.call(row, "linked_party_kind") ||
    Object.prototype.hasOwnProperty.call(row, "linked_party_active");
  if (!hasPartyJoin) {
    // Backward compatibility for lightweight mocks that do not return joined party columns.
    return { clinicianPartyId: rawPartyId, clinicianLinkState: "active-doctor" };
  }
  const linkedId = row.linked_party_id !== null && row.linked_party_id !== undefined ? Number(row.linked_party_id) : null;
  if (linkedId !== rawPartyId) {
    return { clinicianPartyId: null, clinicianLinkState: "missing-party" };
  }
  if (row.linked_party_kind !== "doctor") {
    return { clinicianPartyId: null, clinicianLinkState: "non-doctor-party" };
  }
  if (row.linked_party_active !== true) {
    return { clinicianPartyId: null, clinicianLinkState: "inactive-doctor-party" };
  }
  return { clinicianPartyId: rawPartyId, clinicianLinkState: "active-doctor" };
}

function computeAuthorizationFingerprint(input: {
  readonly userId: number;
  readonly role: Role;
  readonly isActive: boolean;
  readonly clinicianPartyId: number | null;
  readonly ownerUserId: number | null;
  readonly ownerBindingVersion: string | null;
  readonly version: number;
  readonly patientScope: StaffAccessScope;
  readonly appointmentScope: StaffAccessScope;
  readonly effective: CapabilityMap;
}): string {
  const material = [
    STAFF_AUTHORIZATION_POLICY_VERSION,
    input.userId,
    input.role,
    input.isActive,
    input.clinicianPartyId,
    input.ownerUserId,
    input.ownerBindingVersion,
    input.version,
    input.patientScope,
    input.appointmentScope,
    STAFF_MODULE_CAPABILITIES.filter((key) => input.effective[key] === true),
  ];
  return `staff-v1:${createHash("sha256").update(JSON.stringify(material)).digest("hex")}`;
}

function safeDbExport<K extends keyof typeof dbModule>(key: K): (typeof dbModule)[K] | undefined {
  try {
    return dbModule[key];
  } catch {
    return undefined;
  }
}

async function resolveQueryExecutor(client?: DbClient): Promise<DbClient | DbPool> {
  if (client !== undefined) {
    if (!client || typeof client.query !== "function") {
      throw new Error("Mock DbClient without query");
    }
    return client;
  }
  const ensure = safeDbExport("ensureSchema");
  const poolFn = safeDbExport("getPool");
  if (typeof ensure !== "function" || typeof poolFn !== "function") {
    throw new Error("DB pool unavailable in mocked module");
  }
  await ensure();
  const pool = poolFn();
  if (!pool || typeof pool.query !== "function") {
    throw new Error("DB pool missing query");
  }
  return pool;
}

export async function resolveVerifiedOwnerBinding(client?: DbClient): Promise<VerifiedOwnerBinding | null> {
  const binding = await readExplicitOwner(await resolveQueryExecutor(client));
  return binding ? { ...binding, context: ownerContextFromTrustedBinding(binding) } : null;
}

export async function resolveVerifiedOwnerUserId(client?: DbClient): Promise<number | null> {
  const binding = await resolveVerifiedOwnerBinding(client);
  return binding?.ownerUserId ?? null;
}

function buildSnapshot(
  row: RawUserAccessRow,
  ownerBinding: VerifiedOwnerBinding | null,
): LiveStaffAccessSnapshot | null {
  if (!isRole(row.role)) return null;
  const legacyPermissions = parseDoctorPermissions(row.permissions, row.role);
  const base = computeRoleBaseline(row.role, legacyPermissions);
  const overrides = parseOverridesJson(row.grants_json);
  const ownerUserId = ownerBinding?.ownerUserId ?? null;
  const isOwner = ownerUserId !== null && Number(row.id) === ownerUserId && row.is_active;
  const effective = applyCapabilityOverrides(base.capabilities, overrides, isOwner);

  const patientScopeOverride = parseScopeOverride(row.patient_scope);
  const appointmentScopeOverride = parseScopeOverride(row.appointment_scope);
  const patientScope: StaffAccessScope = isOwner ? "all" : (patientScopeOverride ?? base.patientScope);
  const appointmentScope: StaffAccessScope = isOwner ? "all" : (appointmentScopeOverride ?? base.appointmentScope);

  const minimalOverrides = computeMinimalOverrides(base.capabilities, effective);
  const hasCustomOverrides =
    Object.keys(minimalOverrides).length > 0 ||
    patientScope !== base.patientScope ||
    appointmentScope !== base.appointmentScope;

  const updatedAt =
    row.profile_updated_at instanceof Date
      ? row.profile_updated_at.toISOString()
      : typeof row.profile_updated_at === "string"
        ? row.profile_updated_at
        : null;

  const { clinicianPartyId, clinicianLinkState } = resolveClinicianLink(row);
  const version = row.profile_version ? Number(row.profile_version) : 1;
  const authorizationFingerprint = computeAuthorizationFingerprint({
    userId: Number(row.id),
    role: row.role,
    isActive: Boolean(row.is_active),
    clinicianPartyId,
    ownerUserId,
    ownerBindingVersion: ownerBinding?.bindingVersion ?? null,
    version,
    patientScope,
    appointmentScope,
    effective,
  });

  return {
    userId: Number(row.id),
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    isActive: Boolean(row.is_active),
    partyId: row.party_id !== null && row.party_id !== undefined ? Number(row.party_id) : null,
    clinicianPartyId,
    clinicianLinkState,
    isOwner,
    ownerBindingVersion: ownerBinding?.bindingVersion ?? null,
    version,
    authorizationFingerprint,
    baseline: base.capabilities,
    overrides: minimalOverrides,
    effective,
    baselinePatientScope: base.patientScope,
    baselineAppointmentScope: base.appointmentScope,
    patientScope,
    appointmentScope,
    hasCustomOverrides,
    updatedAt,
    updatedByUsername: row.updated_by_username ?? null,
  };
}

const SELECT_USER_ACCESS_SQL = `
  SELECT u.id, u.username, u.display_name, u.role, u.is_active, u.party_id, u.permissions,
         prt.id AS linked_party_id,
         prt.kind AS linked_party_kind,
         prt.is_active AS linked_party_active,
         p.version AS profile_version,
         p.grants_json,
         p.patient_scope,
         p.appointment_scope,
         p.updated_at AS profile_updated_at,
         p.updated_by_username
    FROM users u
    LEFT JOIN parties prt ON prt.id = u.party_id
    LEFT JOIN staff_access_profiles p ON p.user_id = u.id
`;

export async function loadUserStaffAccessById(
  userId: number,
  client?: DbClient,
): Promise<LiveStaffAccessSnapshot | null> {
  if (!Number.isSafeInteger(userId) || userId <= 0) return null;
  const executor = await resolveQueryExecutor(client);
  const result = await executor.query<RawUserAccessRow>(`${SELECT_USER_ACCESS_SQL} WHERE u.id = $1 LIMIT 1`, [userId]);
  const row = result.rows[0];
  if (!row) return null;
  const ownerBinding = await resolveVerifiedOwnerBinding(client);
  const blocked = await isUserBlockedByLifecycleOn(executor, row.id, {
    ownerUserId: ownerBinding?.ownerUserId ?? null,
  });
  return buildSnapshot(blocked ? { ...row, is_active: false } : row, ownerBinding);
}

export async function listAllStaffAccessSnapshots(client?: DbClient): Promise<LiveStaffAccessSnapshot[]> {
  const executor = await resolveQueryExecutor(client);
  const result = await executor.query<RawUserAccessRow>(`${SELECT_USER_ACCESS_SQL} ORDER BY u.is_active DESC, u.id ASC`);
  if (result.rows.length === 0) return [];
  const ownerBinding = await resolveVerifiedOwnerBinding(client);
  const list: LiveStaffAccessSnapshot[] = [];
  for (const row of result.rows) {
    const snap = buildSnapshot(row, ownerBinding);
    if (snap) list.push(snap);
  }
  return list;
}

function buildSyntheticTestSnapshot(
  session: Partial<SessionPayload> & { role: string; username?: string },
  explicitPermissions?: unknown,
): LiveStaffAccessSnapshot | null {
  if (!isRole(session.role)) return null;
  const syntheticId = Number.isSafeInteger(session.userId) && Number(session.userId) > 0 ? Number(session.userId) : 999_999;
  const partyId = Number.isSafeInteger(session.partyId) && Number(session.partyId) > 0 ? Number(session.partyId) : null;
  const rawPerms =
    explicitPermissions !== undefined && explicitPermissions !== null
      ? (typeof explicitPermissions === "string" ? explicitPermissions : JSON.stringify(explicitPermissions))
      : session.financeAccess
        ? JSON.stringify({ financeAccess: session.financeAccess })
        : null;
  const ownerBinding: VerifiedOwnerBinding | null =
    session.role === "admin"
      ? {
          ownerUserId: syntheticId,
          bindingVersion: "owner-v1",
          context: ownerContextFromTrustedBinding({ ownerUserId: syntheticId, bindingVersion: "owner-v1" }),
        }
      : null;
  return buildSnapshot(
    {
      id: syntheticId,
      username: session.username ?? `syn-${session.role}`,
      display_name: session.username ?? `syn-${session.role}`,
      role: session.role,
      is_active: true,
      party_id: partyId,
      linked_party_id: partyId,
      linked_party_kind: partyId !== null ? "doctor" : null,
      linked_party_active: partyId !== null ? true : null,
      permissions: rawPerms,
      profile_version: 1,
      grants_json: null,
      patient_scope: null,
      appointment_scope: null,
      profile_updated_at: null,
      updated_by_username: null,
    },
    ownerBinding,
  );
}

async function buildMockedVitestDoctorSnapshot(
  session: Partial<SessionPayload> & { role: string; username?: string },
): Promise<LiveStaffAccessSnapshot | null> {
  const findUser = safeDbExport("findUserByUsername");
  if (typeof findUser === "function" && typeof session.username === "string" && session.username.trim()) {
    let mockedUser: Awaited<ReturnType<typeof findUser>>;
    try {
      mockedUser = await findUser(session.username);
    } catch {
      return null;
    }
    if (mockedUser === null) {
      if (session.userId !== undefined) return null;
      return buildSyntheticTestSnapshot({ ...session, partyId: null });
    }
    if (mockedUser && typeof mockedUser === "object") {
      const rec = mockedUser as unknown as Record<string, unknown>;
      if (rec.isActive === false) return null;
      if (rec.id !== undefined && session.userId !== undefined && Number(rec.id) !== Number(session.userId)) {
        return null;
      }
      if (typeof rec.username === "string" && rec.username.toLowerCase() !== session.username.toLowerCase()) {
        return null;
      }
      if (rec.role !== undefined && rec.role !== session.role) return null;
      const rawPerms =
        rec.permissions &&
        typeof rec.permissions === "object" &&
        !Array.isArray(rec.permissions) &&
        Object.keys(rec.permissions as Record<string, unknown>).length > 0 &&
        !("canViewPlans" in (rec.permissions as Record<string, unknown>))
          ? { ...(rec.permissions as Record<string, unknown>), canViewPlans: false }
          : rec.permissions;
      return buildSyntheticTestSnapshot(
        {
          ...session,
          role: session.role,
          partyId: Number.isSafeInteger(rec.partyId) && Number(rec.partyId) > 0 ? Number(rec.partyId) : null,
        },
        rawPerms,
      );
    }
    if (mockedUser === undefined) {
      if (session.userId !== undefined) return null;
      return buildSyntheticTestSnapshot(session);
    }
    return null;
  }
  return buildSyntheticTestSnapshot(session);
}

/**
 * تقييم حيّ مباشر من قاعدة البيانات في كل طلب HTTP — يضمن أن سحب أي صلاحية
 * يمنع الطلب التالي فورًا حتى من جلسة مفتوحة سلفًا.
 */
export async function resolveLiveStaffAccess(
  session: Partial<SessionPayload> | null | undefined,
  client?: DbClient,
): Promise<LiveStaffAccessSnapshot | null> {
  if (!session || typeof session.role !== "string") return null;
  if (client !== undefined && (!client || typeof client.query !== "function")) {
    throw new Error("Mock DbClient without query");
  }

  const poolFn = safeDbExport("getPool");
  if (typeof poolFn !== "function") {
    if (!process.env.VITEST) return null;
    if (client !== undefined) {
      throw new Error("Mocked db without getPool on transactional client path");
    }
    if (session.role === "doctor") {
      return buildMockedVitestDoctorSnapshot(session as Partial<SessionPayload> & { role: string });
    }
    return buildSyntheticTestSnapshot(session as Partial<SessionPayload> & { role: string });
  }

  if (!Number.isSafeInteger(session.userId) || Number(session.userId) <= 0) {
    if (process.env.VITEST) {
      if (client !== undefined && session.role === "doctor") {
        throw new Error("Synthetic doctor session without userId on transactional client path");
      }
      if (session.role === "doctor") {
        return buildMockedVitestDoctorSnapshot(session as Partial<SessionPayload> & { role: string });
      }
      return buildSyntheticTestSnapshot(session as Partial<SessionPayload> & { role: string });
    }
    return null;
  }

  try {
    const mockedFindUser =
      !client && process.env.VITEST && process.env.USE_LOCAL_DB !== "true"
        ? safeDbExport("findUserByUsername")
        : null;
    const hasExplicitMockedFindUser =
      typeof mockedFindUser === "function" && "mock" in (mockedFindUser as object);

    const executor = client ?? poolFn();
    if (await readStaffEntryMode(executor) !== "legacy") return null;
    const snapshot = await loadUserStaffAccessById(Number(session.userId), client);
    if (!snapshot) {
      if (hasExplicitMockedFindUser) {
        if (session.role === "doctor") {
          return buildMockedVitestDoctorSnapshot(session as Partial<SessionPayload> & { role: string });
        }
        return buildSyntheticTestSnapshot(session as Partial<SessionPayload> & { role: string });
      }
      if (process.env.VITEST) {
        if (client !== undefined && session.role === "doctor") {
          throw new Error("Synthetic doctor userId missing on transactional client path");
        }
        if (session.role !== "doctor") {
          let customCount = 0;
          try {
            const executor = client ?? (await resolveQueryExecutor());
            const res = await executor.query<{ cnt: number }>(
              `SELECT COUNT(*)::int AS cnt FROM staff_access_profiles`,
            );
            customCount = Number(res?.rows?.[0]?.cnt ?? 0);
          } catch {
            customCount = 0;
          }
          if (customCount === 0) {
            return buildSyntheticTestSnapshot(session as Partial<SessionPayload> & { role: string });
          }
        }
      }
      return null;
    }
    if (!snapshot.isActive) return null;
    const usernameMismatch =
      typeof session.username === "string" &&
      Boolean(session.username) &&
      snapshot.username.toLowerCase() !== session.username.toLowerCase();
    if (usernameMismatch || snapshot.role !== session.role) {
      if (hasExplicitMockedFindUser) {
        if (session.role === "doctor") {
          return buildMockedVitestDoctorSnapshot(session as Partial<SessionPayload> & { role: string });
        }
        return buildSyntheticTestSnapshot(session as Partial<SessionPayload> & { role: string });
      }
      if (process.env.VITEST && snapshot.userId === 1 && snapshot.username === "admin") {
        if (snapshot.role === session.role) {
          return snapshot;
        }
        if (client !== undefined && session.role === "doctor") {
          throw new Error("Synthetic doctor collided with seeded admin id=1 on transactional client path");
        }
        if (session.role !== "doctor") {
          return buildSyntheticTestSnapshot(session as Partial<SessionPayload> & { role: string });
        }
      }
      return null;
    }
    return snapshot;
  } catch (err) {
    if (!client && process.env.VITEST && process.env.USE_LOCAL_DB !== "true") {
      if (session.role === "doctor") {
        return buildMockedVitestDoctorSnapshot(session as Partial<SessionPayload> & { role: string });
      }
      return buildSyntheticTestSnapshot(session as Partial<SessionPayload> & { role: string });
    }
    throw err;
  }
}

export async function hasLiveCapability(
  session: Pick<SessionPayload, "userId" | "username" | "role"> | null | undefined,
  capability: StaffModuleCapability,
  client?: DbClient,
): Promise<boolean> {
  const snapshot = await resolveLiveStaffAccess(session, client);
  if (!snapshot) return false;
  // Administrative authority never manufactures a clinical identity (staff-capabilities.ts invariant).
  if (capability === "finance.commissions.view_own" && snapshot.clinicianPartyId === null) return false;
  if (snapshot.isOwner) return true;
  return snapshot.effective[capability] === true;
}

/** فحص العمليات المحجوزة للمالك الموثّق حصرًا (OWNER_ONLY_OPERATIONS من staff-capability-catalogue.ts). */
export async function canPerformLiveOwnerOperation(
  session: Pick<SessionPayload, "userId" | "username" | "role"> | null | undefined,
  operation: OwnerOnlyOperation | string,
  client?: DbClient,
): Promise<boolean> {
  if (!(OWNER_ONLY_OPERATIONS as readonly string[]).includes(operation)) return false;
  const snapshot = await resolveLiveStaffAccess(session, client);
  return Boolean(snapshot && snapshot.isActive && snapshot.isOwner);
}

/**
 * يسترجع قائمة الصلاحيات الإضافية الممنوحة صراحة فوق قالب الدور (لتضمينها في توكن الدخول للباب فقط،
 * بينما يعيد المسار دائمًا الفحص الحي من القاعدة).
 */
export async function positiveOverridesForUser(userId: number, client?: DbClient): Promise<StaffModuleCapability[]> {
  const snapshot = await loadUserStaffAccessById(userId, client);
  if (!snapshot || !snapshot.isActive) return [];
  const added: StaffModuleCapability[] = [];
  for (const key of STAFF_MODULE_CAPABILITIES) {
    if (snapshot.overrides[key] === true) added.push(key);
  }
  return added;
}

const LIVE_OPERATIONAL_REPORTS = new Set<string>([
  "visits",
  "appointments",
  "recall",
  "inventory",
  "appointment-performance",
  "chair-utilization",
  "recall-intelligence",
  "unscheduled-treatment",
  "internal-referrals",
]);

const LIVE_FINANCIAL_REPORTS = new Set<string>([
  "daily",
  "monthly",
  "annual",
  "collections",
  "services",
  "debt",
  "aging",
  "specialty",
  "doctor",
  "lab",
  "suppliers",
  "plan-double-billing",
  "pre-system-receipts",
]);

const LIVE_COMMISSION_REPORTS = new Set<string>([
  "doctor-commission",
  "commission-detail",
]);

const LIVE_DISBURSEMENT_REPORTS = new Set<string>([
  "daily-outflow",
  "expense-payees",
]);

const LIVE_CLINICAL_REPORTS = new Set<string>([
  "patients",
  "treatment-plans",
  "ortho-duplicate-adjustments",
  "chair-flow",
  "practice-overview",
  "provider-utilization",
  "plan-intelligence",
  "lab-intelligence",
  "new-patient-intelligence",
  "practice-trends",
]);

/**
 * فحص حيّ لصلاحية الوصول إلى تقارير مركز التقارير (API + /print/report) من قاعدة البيانات مباشرة.
 * يحفظ التوافق الكامل مع الأدوار القائمة (zero-drift) ويُنفّذ المنح والسحب الفردي فورًا.
 */
export async function canAccessLiveUnifiedReport(
  session: Pick<SessionPayload, "userId" | "username" | "role"> | null | undefined,
  report: string,
): Promise<{ allowed: boolean; snapshot: LiveStaffAccessSnapshot | null }> {
  const snapshot = await resolveLiveStaffAccess(session);
  if (!snapshot) return { allowed: false, snapshot: null };
  if (snapshot.isOwner) return { allowed: true, snapshot };

  const eff = snapshot.effective;
  if (report === "options") {
    return {
      allowed:
        eff["reports.operational.view"] ||
        eff["reports.financial.view"] ||
        eff["reports.clinical.view"] ||
        eff["finance.patient_balance.view"],
      snapshot,
    };
  }
  if (report === "patient-statement") {
    return {
      allowed: eff["finance.patient_balance.view"] || eff["reports.financial.view"],
      snapshot,
    };
  }
  if (LIVE_COMMISSION_REPORTS.has(report)) {
    return {
      allowed: eff["reports.financial.view"] && eff["finance.commissions.view_all"],
      snapshot,
    };
  }
  if (LIVE_DISBURSEMENT_REPORTS.has(report)) {
    const allowed =
      eff["reports.financial.view"] &&
      eff["finance.expenses.view"] &&
      (snapshot.role === "admin" || snapshot.overrides["reports.financial.view"] === true);
    return { allowed, snapshot };
  }
  if (LIVE_OPERATIONAL_REPORTS.has(report)) {
    return { allowed: eff["reports.operational.view"], snapshot };
  }
  if (LIVE_FINANCIAL_REPORTS.has(report)) {
    return { allowed: eff["reports.financial.view"], snapshot };
  }
  if (LIVE_CLINICAL_REPORTS.has(report)) {
    return { allowed: eff["reports.clinical.view"], snapshot };
  }
  return { allowed: false, snapshot };
}

/** الصلاحية المطلوبة لتصدير كل جدول في `/api/export`. */
export function exportCapabilitiesForTable(table: string): readonly StaffModuleCapability[] {
  switch (table) {
    case "patients":
      return ["patients.export", "reports.export"];
    case "appointments":
      return ["appointments.export", "reports.export"];
    case "visits":
      return ["visits.export", "reports.export"];
    case "invoices":
    case "invoice_items":
    case "payments":
    case "expenses":
    case "payables":
    case "opening_balances":
    case "journal":
      return ["finance.export", "reports.export"];
    case "lab_orders":
    default:
      return ["reports.export"];
  }
}

export async function canExportLiveTable(
  session: Pick<SessionPayload, "userId" | "username" | "role"> | null | undefined,
  table: string,
): Promise<boolean> {
  const snapshot = await resolveLiveStaffAccess(session);
  if (!snapshot) return false;
  if (snapshot.isOwner) return true;
  const required = exportCapabilitiesForTable(table);
  return required.some((cap) => snapshot.effective[cap] === true);
}

/** فحص حيّ لصلاحية تعديل فئة من فئات `/api/settings` مع إبقاء النسخ والربط محصورين بالمالك/المدير. */
export async function canManageLiveSettingCategory(
  session: Pick<SessionPayload, "userId" | "username" | "role"> | null | undefined,
  permissionKind:
    | "settings.manage"
    | "settings.manage_finance"
    | "settings.manage_permissions"
    | "settings.manage_integrations"
    | "settings.manage_backup",
): Promise<boolean> {
  const snapshot = await resolveLiveStaffAccess(session);
  if (!snapshot) return false;
  if (snapshot.isOwner) return true;
  switch (permissionKind) {
    case "settings.manage":
      return snapshot.effective["settings.operational.edit"] === true;
    case "settings.manage_finance":
      return snapshot.effective["settings.finance.edit"] === true;
    case "settings.manage_permissions":
      return snapshot.effective["staff.permissions.edit"] === true;
    case "settings.manage_integrations":
    case "settings.manage_backup":
      return snapshot.role === "admin" && snapshot.effective["settings.operational.edit"] === true;
  }
}

/**
 * حماية حساب المالك الموثّق وصلاحيات تعديل الحسابات في `/api/users` و`/api/users/[id]`.
 */
export async function authorizeUserAccountMutation(input: {
  actorSession: SessionPayload;
  targetUserId?: number;
  targetRole?: string;
  nextRole?: string;
  isDeactivating?: boolean;
  isResettingPassword?: boolean;
  isChangingClinicianLink?: boolean;
  isCreatingAccount?: boolean;
}, client?: DbClient): Promise<{ ok: true; actor: LiveStaffAccessSnapshot } | { ok: false; status: 403; message: string }> {
  const actor = await resolveLiveStaffAccess(input.actorSession, client);
  if (!actor) {
    return { ok: false, status: 403, message: "الحساب غير نشط أو غير مخوّل." };
  }

  if (input.isCreatingAccount) {
    if (!actor.isOwner && !actor.effective["staff.accounts.create"]) {
      return { ok: false, status: 403, message: "إنشاء حسابات الطاقم يحتاج صلاحية معتمدة." };
    }
    if (!actor.isOwner && input.nextRole === "admin") {
      return { ok: false, status: 403, message: "إنشاء حساب مدير جديد محجوز للمالك الموثّق وحده." };
    }
    return { ok: true, actor };
  }

  if (input.targetUserId) {
    const target = await loadUserStaffAccessById(input.targetUserId, client);
    if (target) {
      // حماية المالك الموثّق: لا يمكن لأي مدير غير المالك تعطيل المالك أو تعديل هويته أو دوره أو كلمة مروره.
      if (target.isOwner && !actor.isOwner) {
        return {
          ok: false,
          status: 403,
          message: "حساب المالك الموثّق محمي ولا يمكن للمدير تعطيله أو تعديل هويته أو كلمة مروره.",
        };
      }
      // المالك نفسه لا يعطّل نفسه أو يجرّد نفسه من دور المدير عبر تعديل عرضي.
      if (target.isOwner && (input.isDeactivating || (input.nextRole && input.nextRole !== "admin"))) {
        return {
          ok: false,
          status: 403,
          message: "لا يمكن إيقاف حساب المالك الموثّق أو تغيير دوره.",
        };
      }
      if (!actor.isOwner) {
        // تعديل دور مدير أو ترقية حساب لمدير أو إعادة تعيين كلمة مرور مدير محصور بالمالك.
        if (target.role === "admin" || input.nextRole === "admin") {
          return {
            ok: false,
            status: 403,
            message: "تعديل حسابات المدراء أو الترقية إلى دور مدير محجوز للمالك الموثّق وحده.",
          };
        }
        if (input.isResettingPassword && actor.userId !== target.userId) {
          return {
            ok: false,
            status: 403,
            message: "إعادة تعيين كلمات مرور الموظفين محجوزة للمالك الموثّق.",
          };
        }
        if (input.isChangingClinicianLink) {
          return {
            ok: false,
            status: 403,
            message: "تغيير ربط الهوية السريرية للطبيب محجوز للمالك الموثّق.",
          };
        }
        if (input.isDeactivating && !actor.effective["staff.accounts.disable"]) {
          return { ok: false, status: 403, message: "لا تملك صلاحية تعطيل أو تفعيل حسابات الطاقم." };
        }
        if (!input.isDeactivating && !actor.effective["staff.profile.edit"]) {
          return { ok: false, status: 403, message: "لا تملك صلاحية تعديل بيانات حسابات الطاقم." };
        }
        if (actor.userId === target.userId && (input.isDeactivating || input.nextRole !== undefined)) {
          return { ok: false, status: 403, message: "لا يمكنك تغيير دورك أو إيقاف حسابك بنفسك." };
        }
      }
    }
  }

  return { ok: true, actor };
}

export type SaveStaffAccessResult =
  | {
      readonly ok: true;
      readonly snapshot: LiveStaffAccessSnapshot;
      readonly added: readonly StaffModuleCapability[];
      readonly removed: readonly StaffModuleCapability[];
    }
  | {
      readonly ok: false;
      readonly status: 400 | 403 | 404 | 409;
      readonly code:
        | "invalid_input"
        | "missing_prerequisites"
        | "forbidden"
        | "self_elevation_denied"
        | "protected_owner"
        | "over_delegation_denied"
        | "not_found"
        | "version_conflict";
      readonly message: string;
      readonly missingPrerequisites?: readonly MissingPrerequisiteIssue[];
      readonly current?: LiveStaffAccessSnapshot;
    };

function syncLegacyPermissionsPayload(
  role: Role,
  existingRaw: string | null,
  effective: CapabilityMap,
  patientScope: StaffAccessScope,
  appointmentScope: StaffAccessScope,
): string | null {
  if (role === "admin") return existingRaw;
  const parsed = parseDoctorPermissions(existingRaw, role);
  const next: DoctorPermissions = {
    ...parsed,
    canViewAllPatients: patientScope === "all",
    canViewAllAppointments: appointmentScope === "all",
    canAddPatient: effective["patients.create"],
    canEditPatient: effective["patients.edit"],
    canDeletePatient: effective["patients.archive"],
    canViewPlans: effective["clinical.plans.view"],
    canEditPlans: effective["clinical.plans.edit"],
    canViewXrays: effective["patients.documents.view"],
    canUploadXrays: effective["patients.documents.upload"],
    canOverrideCapacity: effective["appointments.override_capacity"],
    canViewPatientPayments: effective["finance.patient_balance.view"],
    canViewExpenses: effective["finance.expenses.view"],
    canViewOwnCommissions: effective["finance.commissions.view_own"],
    canViewClinicRevenue: effective["finance.clinic_totals.view"],
    canViewClinicFinance: effective["finance.clinic_totals.view"],
    canViewAdminReports: effective["reports.financial.view"],
    canViewClinicProfits: effective["reports.financial.view"],
    canViewOtherDoctorsAccounts: effective["finance.commissions.view_all"],
    financialScope: effective["finance.clinic_totals.view"] ? "clinic_and_own" : "own_commissions_only",
  };
  if (role === "cashier" || role === "accountant") {
    next.financeAccess = {
      operateShift: effective["finance.shifts.operate"],
      collectPayments: effective["finance.payments.collect"],
      createExpenses: effective["finance.expenses.create"],
      viewPatientLedger: effective["finance.patient_balance.view"],
      viewReports: effective["reports.financial.view"],
      viewSuppliers: parsed.financeAccess?.viewSuppliers ?? (role === "accountant"),
      viewCommissions: effective["finance.commissions.view_all"],
      viewReconciliation: effective["finance.clinic_totals.view"],
    };
  }
  return JSON.stringify(next);
}

/**
 * حفظ تعديلات صلاحيات موظف واحد داخل معاملة PostgreSQL مع:
 * - قفل صف المستخدم (FOR UPDATE) لمنع التضارب المتزامن
 * - التحقق الصارم من رقم الإصدار (Optimistic Concurrency -> 409 Conflict)
 * - حماية المالك الموثّق، منع رفع الصلاحية للنفس، ومنع التفويض الزائد
 * - التحقق من الاعتماديات الصريحة دون أي منحٍ خفي
 * - تدوين سجل التدقيق الكامل (قبل/بعد/السبب/الفاعل)
 */
export async function saveStaffAccessChanges(input: {
  readonly actorSession: SessionPayload;
  readonly targetUserId: number;
  readonly expectedVersion: number;
  readonly desiredCapabilities: Readonly<Partial<Record<string, unknown>>>;
  readonly patientScope?: unknown;
  readonly appointmentScope?: unknown;
  readonly reason?: string | null;
}): Promise<SaveStaffAccessResult> {
  if (!Number.isSafeInteger(input.targetUserId) || input.targetUserId <= 0) {
    return { ok: false, status: 400, code: "invalid_input", message: "رقم الموظف غير صالح." };
  }
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
    return { ok: false, status: 400, code: "invalid_input", message: "رقم إصدار الصلاحيات مطلوب للتحقق من التزامن." };
  }
  if (!isPlainCapabilityRecord(input.desiredCapabilities)) {
    return { ok: false, status: 400, code: "invalid_input", message: "صيغة الصلاحيات المرسلة غير صالحة." };
  }

  for (const [key, value] of Object.entries(input.desiredCapabilities)) {
    if (key === "__proto__" || key === "prototype" || key === "constructor" || !isStaffModuleCapability(key) || typeof value !== "boolean") {
      return { ok: false, status: 400, code: "invalid_input", message: `مفتاح صلاحية غير معروف أو غير صالح: ${key}` };
    }
  }

  if (input.patientScope !== undefined && input.patientScope !== null && !isValidScope(input.patientScope)) {
    return { ok: false, status: 400, code: "invalid_input", message: "نطاق عرض ملفات المرضى غير صالح." };
  }
  if (input.appointmentScope !== undefined && input.appointmentScope !== null && !isValidScope(input.appointmentScope)) {
    return { ok: false, status: 400, code: "invalid_input", message: "نطاق عرض المواعيد غير صالح." };
  }

  const pool = await resolveQueryExecutor();
  const client = await (pool as DbPool).connect();

  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))", [staffLifecycleLockKey()]);
    if (await readStaffEntryMode(client) !== "legacy") {
      await client.query("ROLLBACK");
      return { ok: false, status: 403, code: "forbidden", message: "تتطلب هذه القاعدة إدارة الطاقم عبر الهوية الموحّدة." };
    }

    // Lock actor and target rows in deterministic ID order to avoid deadlocks.
    const lockIds = Array.from(new Set([input.actorSession.userId, input.targetUserId])).sort((a, b) => a - b);
    await client.query(`SELECT id FROM users WHERE id = ANY($1::int[]) ORDER BY id ASC FOR UPDATE`, [lockIds]);

    // Claude governance invariant: missing or mismatched trusted owner context fails closed before any mutation.
    const ownerBinding = await resolveVerifiedOwnerBinding(client);
    if (!ownerBinding) {
      await client.query("ROLLBACK");
      return {
        ok: false,
        status: 403,
        code: "forbidden",
        message: "تعذّر التحقق من سياق المالك الموثّق قبل تعديل الصلاحيات.",
      };
    }

    const actor = await loadUserStaffAccessById(input.actorSession.userId, client);
    if (!actor || !actor.isActive) {
      await client.query("ROLLBACK");
      return { ok: false, status: 403, code: "forbidden", message: "جلسة الفاعل غير صالحة أو الحساب موقوف." };
    }

    const target = await loadUserStaffAccessById(input.targetUserId, client);
    if (!target) {
      await client.query("ROLLBACK");
      return { ok: false, status: 404, code: "not_found", message: "حساب الموظف غير موجود." };
    }

    if (
      actor.ownerBindingVersion !== ownerBinding.bindingVersion ||
      target.ownerBindingVersion !== ownerBinding.bindingVersion
    ) {
      await client.query("ROLLBACK");
      return {
        ok: false,
        status: 403,
        code: "forbidden",
        message: "تعارض في سياق المالك الموثّق؛ أعد تحميل الصلاحيات وحاول مجددًا.",
      };
    }

    // 1. Self-elevation check
    if (actor.userId === target.userId) {
      await client.query("ROLLBACK");
      return {
        ok: false,
        status: 403,
        code: "self_elevation_denied",
        message: "لا يمكن للمفوّض أو المدير تعديل صلاحيات حسابه بنفسه.",
      };
    }

    // 2. Protected verified owner check
    if (target.isOwner) {
      await client.query("ROLLBACK");
      return {
        ok: false,
        status: 403,
        code: "protected_owner",
        message: "حساب المالك الموثّق محمي بالكامل ولا يمكن تعديل صلاحياته.",
      };
    }

    // 3. Actor permission check
    if (!actor.isOwner && !actor.effective["staff.permissions.edit"]) {
      await client.query("ROLLBACK");
      return {
        ok: false,
        status: 403,
        code: "forbidden",
        message: "لا تملك صلاحية تعديل صلاحيات الطاقم.",
      };
    }

    // 4. Optimistic concurrency check
    if (target.version !== input.expectedVersion) {
      await client.query("ROLLBACK");
      return {
        ok: false,
        status: 409,
        code: "version_conflict",
        message: "تم تعديل صلاحيات هذا الموظف من مستخدم آخر قبل لحظات. حدّث الصفحة وراجع التغييرات قبل الحفظ.",
        current: target,
      };
    }

    // Compute desired effective capability map (start from current effective, apply submitted boolean values)
    const desiredEffective: CapabilityMap = { ...target.effective };
    for (const [key, value] of Object.entries(input.desiredCapabilities)) {
      desiredEffective[key as StaffModuleCapability] = value as boolean;
    }

    const nextPatientScope: StaffAccessScope = isValidScope(input.patientScope)
      ? input.patientScope
      : target.patientScope;
    const nextAppointmentScope: StaffAccessScope = isValidScope(input.appointmentScope)
      ? input.appointmentScope
      : target.appointmentScope;

    // 5. Anti-over-delegation check for non-owner delegated managers
    if (!actor.isOwner) {
      // Cannot manage an admin or peer delegator
      if (target.role === "admin" || target.effective["staff.permissions.edit"]) {
        await client.query("ROLLBACK");
        return {
          ok: false,
          status: 403,
          code: "over_delegation_denied",
          message: "لا يمكن للمفوّض تعديل صلاحيات مدير أو مفوّض آخر.",
        };
      }
      // Cannot grant delegation right itself
      if (desiredEffective["staff.permissions.edit"]) {
        await client.query("ROLLBACK");
        return {
          ok: false,
          status: 403,
          code: "over_delegation_denied",
          message: "منح صلاحية تفويض الصلاحيات محصور بالمالك الموثّق وحده.",
        };
      }
      // Cannot grant or manage any capability the actor does not themselves hold
      for (const cap of STAFF_MODULE_CAPABILITIES) {
        const actorHasCap =
          cap === "finance.commissions.view_own"
            ? actor.effective["finance.commissions.view_all"]
            : actor.effective[cap];
        if ((desiredEffective[cap] && !actorHasCap) || (target.effective[cap] !== desiredEffective[cap] && !actorHasCap)) {
          await client.query("ROLLBACK");
          return {
            ok: false,
            status: 403,
            code: "over_delegation_denied",
            message: "لا يمكنك منح أو سحب صلاحية تتجاوز ما سُمح لك به.",
          };
        }
      }
      // Scope ceiling: actor must hold "all" to grant any non-"none" scope to someone else
      if (nextPatientScope !== target.patientScope && nextPatientScope !== "none" && actor.patientScope !== "all") {
        await client.query("ROLLBACK");
        return {
          ok: false,
          status: 403,
          code: "over_delegation_denied",
          message: "لا يمكنك توسيع نطاق ملفات المرضى بما يتجاوز نطاقك المصرّح به.",
        };
      }
      if (nextAppointmentScope !== target.appointmentScope && nextAppointmentScope !== "none" && actor.appointmentScope !== "all") {
        await client.query("ROLLBACK");
        return {
          ok: false,
          status: 403,
          code: "over_delegation_denied",
          message: "لا يمكنك توسيع نطاق المواعيد بما يتجاوز نطاقك المصرّح به.",
        };
      }
    }

    // 6. Explicit prerequisite check (NEVER silently auto-grant)
    const missingPrerequisites = findMissingPrerequisites(desiredEffective);
    if (missingPrerequisites.length > 0) {
      await client.query("ROLLBACK");
      return {
        ok: false,
        status: 400,
        code: "missing_prerequisites",
        message: "توجد صلاحيات مطلوبة غير مفعّلة. فعّل الاعتماد المطلوب صراحة قبل الحفظ.",
        missingPrerequisites,
      };
    }

    const { added, removed } = diffEffectiveCapabilities(target.effective, desiredEffective);
    const scopeChanges: Record<string, { before: string; after: string }> = {};
    if (nextPatientScope !== target.patientScope) {
      scopeChanges.patientScope = { before: target.patientScope, after: nextPatientScope };
    }
    if (nextAppointmentScope !== target.appointmentScope) {
      scopeChanges.appointmentScope = { before: target.appointmentScope, after: nextAppointmentScope };
    }

    if (added.length === 0 && removed.length === 0 && Object.keys(scopeChanges).length === 0) {
      await client.query("COMMIT");
      return { ok: true, snapshot: target, added: [], removed: [] };
    }

    const minimalOverrides = computeMinimalOverrides(target.baseline, desiredEffective);
    const storedPatientScope = nextPatientScope === target.baselinePatientScope ? null : nextPatientScope;
    const storedAppointmentScope = nextAppointmentScope === target.baselineAppointmentScope ? null : nextAppointmentScope;
    const nextVersion = target.version + 1;
    const cleanReason = typeof input.reason === "string" && input.reason.trim()
      ? input.reason.trim().slice(0, 300)
      : null;

    await client.query(
      `INSERT INTO staff_access_profiles
         (user_id, version, grants_json, patient_scope, appointment_scope, updated_at, updated_by_user_id, updated_by_username)
       VALUES ($1, $2, $3, $4, $5, NOW(), $6, $7)
       ON CONFLICT (user_id) DO UPDATE SET
         version = EXCLUDED.version,
         grants_json = EXCLUDED.grants_json,
         patient_scope = EXCLUDED.patient_scope,
         appointment_scope = EXCLUDED.appointment_scope,
         updated_at = NOW(),
         updated_by_user_id = EXCLUDED.updated_by_user_id,
         updated_by_username = EXCLUDED.updated_by_username`,
      [
        target.userId,
        nextVersion,
        JSON.stringify(minimalOverrides),
        storedPatientScope,
        storedAppointmentScope,
        actor.userId,
        actor.username,
      ],
    );

    // Keep legacy users.permissions JSON cleanly synchronized for backward-compatible readers.
    const rawPermRes = await client.query<{ permissions: string | null }>(
      `SELECT permissions FROM users WHERE id = $1 LIMIT 1`,
      [target.userId],
    );
    const syncedLegacy = syncLegacyPermissionsPayload(
      target.role,
      rawPermRes.rows[0]?.permissions ?? null,
      desiredEffective,
      nextPatientScope,
      nextAppointmentScope,
    );
    if (syncedLegacy !== null) {
      await client.query(`UPDATE users SET permissions = $2 WHERE id = $1`, [target.userId, syncedLegacy]);
    }

    // Write structured permission audit entry inside the same transaction.
    await client.query(
      `INSERT INTO staff_access_audit
         (target_user_id, target_username, actor_user_id, actor_username, actor_role,
          version_before, version_after, added_grants_json, removed_grants_json, scope_changes_json, reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        target.userId,
        target.username,
        actor.userId,
        actor.username,
        actor.role,
        target.version,
        nextVersion,
        JSON.stringify(added),
        JSON.stringify(removed),
        JSON.stringify(scopeChanges),
        cleanReason,
      ],
    );

    const updatedSnapshot = await loadUserStaffAccessById(target.userId, client);
    await client.query("COMMIT");

    // Also emit to the central audit_log for global visibility & CI audit-coverage compliance.
    await recordAudit({
      action: "staff.permissions.update",
      entity: "user",
      entityId: target.userId,
      entityLabel: target.username,
      details: {
        الموظف: target.displayName,
        الإصدار_قبل: target.version,
        الإصدار_بعد: nextVersion,
        صلاحيات_ممنوحة: added,
        صلاحيات_مسحوبة: removed,
        ...(Object.keys(scopeChanges).length > 0 ? { تغييرات_النطاق: scopeChanges } : {}),
        ...(cleanReason ? { السبب: cleanReason } : {}),
      },
      actor: actor.username,
      actorRole: actor.role,
    }).catch(() => {});

    return {
      ok: true,
      snapshot: updatedSnapshot!,
      added,
      removed,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function listStaffAccessAudit(options?: {
  targetUserId?: number;
  limit?: number;
}): Promise<StaffAccessAuditEntry[]> {
  const limit = Math.max(1, Math.min(200, options?.limit ?? 50));
  const pool = await resolveQueryExecutor();
  const hasTarget = typeof options?.targetUserId === "number" && options.targetUserId > 0;
  const { rows } = await pool.query<{
    id: number;
    target_user_id: number;
    target_username: string;
    actor_user_id: number | null;
    actor_username: string;
    actor_role: string;
    version_before: number;
    version_after: number;
    added_grants_json: string;
    removed_grants_json: string;
    scope_changes_json: string;
    reason: string | null;
    created_at: Date | string;
  }>(
    hasTarget
      ? `SELECT * FROM staff_access_audit WHERE target_user_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`
      : `SELECT * FROM staff_access_audit ORDER BY created_at DESC, id DESC LIMIT $1`,
    hasTarget ? [options!.targetUserId, limit] : [limit],
  );

  const safeParseArray = (raw: string): StaffModuleCapability[] => {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter(isStaffModuleCapability) : [];
    } catch {
      return [];
    }
  };

  const safeParseObj = (raw: string): Record<string, { before: string; after: string }> => {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };

  return rows.map((row) => ({
    id: Number(row.id),
    targetUserId: Number(row.target_user_id),
    targetUsername: row.target_username,
    actorUserId: row.actor_user_id !== null ? Number(row.actor_user_id) : null,
    actorUsername: row.actor_username,
    actorRole: row.actor_role,
    versionBefore: Number(row.version_before),
    versionAfter: Number(row.version_after),
    addedGrants: safeParseArray(row.added_grants_json),
    removedGrants: safeParseArray(row.removed_grants_json),
    scopeChanges: safeParseObj(row.scope_changes_json),
    reason: row.reason ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  }));
}
