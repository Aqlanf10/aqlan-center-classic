import {
  STAFF_CAPABILITIES,
  type StaffCapability,
  type StaffRecordScope,
} from "./staff-capability-catalogue";

export type StaffGovernanceTransportMode = "canonical" | "legacy";

export interface StaffDirectoryRow {
  id: number;
  username: string;
  displayName?: string;
  role: string;
  isActive: boolean;
  clinicianPartyId: number | null;
}

export interface StaffTargetView {
  userId: number;
  username: string;
  displayName: string;
  roleLabel: string;
  clinicianSpecialty: string | null;
  isOwner: boolean;
  isSelf: boolean;
  revision: number;
  confirmation: "owner" | "pending";
  patientScope: StaffRecordScope;
  appointmentScope: StaffRecordScope;
  grants: StaffCapability[];
  delegable: StaffCapability[];
  editable: boolean;
  scopeOptions: { patient: StaffRecordScope[]; appointment: StaffRecordScope[] };
  transportMode: StaffGovernanceTransportMode;
}

export interface NormalizedDirectoryResult {
  mode: StaffGovernanceTransportMode;
  rows: StaffDirectoryRow[];
  nextAfterUserId: number | null;
  actorCanEdit: boolean | null;
  actorCanAudit: boolean | null;
  actorCanReadSettings: boolean | null;
  actorIsOwner: boolean | null;
}

export interface StaffConflictDiff {
  baseRevision: number;
  serverRevision: number;
  serverAddedSinceOpen: StaffCapability[];
  serverRemovedSinceOpen: StaffCapability[];
  serverChangedPatientScope: boolean;
  serverChangedAppointmentScope: boolean;
  localAddedVsServer: StaffCapability[];
  localRemovedVsServer: StaffCapability[];
  localPatientScopeDiffers: boolean;
  localAppointmentScopeDiffers: boolean;
}

const CAPABILITY_SET = new Set<string>(STAFF_CAPABILITIES);
const VALID_SCOPES = new Set<string>(["none", "own", "all"]);

function asScope(value: unknown, fallback: StaffRecordScope = "none"): StaffRecordScope {
  return typeof value === "string" && VALID_SCOPES.has(value) ? (value as StaffRecordScope) : fallback;
}

function extractCapabilitiesFromRecord(value: unknown): StaffCapability[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is StaffCapability => typeof item === "string" && CAPABILITY_SET.has(item));
  }
  if (value && typeof value === "object") {
    return STAFF_CAPABILITIES.filter((cap) => (value as Record<string, unknown>)[cap] === true);
  }
  return [];
}

/**
 * يوحّد استجابة `GET /api/staff-access` بين الوضع الموحّد (`{ rows, nextAfterUserId }`)
 * والوضع التقليدي (`{ actor, staff }`) دون انهيار عند غياب أي حقل.
 */
export function normalizeStaffDirectoryResponse(body: unknown): NormalizedDirectoryResult {
  if (!body || typeof body !== "object") {
    return {
      mode: "canonical",
      rows: [],
      nextAfterUserId: null,
      actorCanEdit: null,
      actorCanAudit: null,
      actorCanReadSettings: null,
      actorIsOwner: null,
    };
  }
  const record = body as Record<string, unknown>;

  if (Array.isArray(record.rows)) {
    const rows: StaffDirectoryRow[] = [];
    for (const raw of record.rows) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      const id = Number(item.id);
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      rows.push({
        id,
        username: typeof item.username === "string" ? item.username : String(id),
        displayName: typeof item.displayName === "string" ? item.displayName : undefined,
        role: typeof item.role === "string" ? item.role : "reception",
        isActive: Boolean(item.isActive),
        clinicianPartyId: typeof item.clinicianPartyId === "number" ? item.clinicianPartyId : null,
      });
    }
    return {
      mode: "canonical",
      rows,
      nextAfterUserId: typeof record.nextAfterUserId === "number" ? record.nextAfterUserId : null,
      actorCanEdit: null,
      actorCanAudit: null,
      actorCanReadSettings: null,
      actorIsOwner: null,
    };
  }

  if (Array.isArray(record.staff)) {
    const rows: StaffDirectoryRow[] = [];
    for (const raw of record.staff) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      const id = Number(item.userId ?? item.id);
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      rows.push({
        id,
        username: typeof item.username === "string" ? item.username : String(id),
        displayName: typeof item.displayName === "string" ? item.displayName : undefined,
        role: typeof item.role === "string" ? item.role : "reception",
        isActive: Boolean(item.isActive),
        clinicianPartyId: typeof item.clinicianPartyId === "number" ? item.clinicianPartyId : null,
      });
    }
    const actor = record.actor && typeof record.actor === "object" ? (record.actor as Record<string, unknown>) : null;
    const actorEffective =
      actor?.effective && typeof actor.effective === "object"
        ? (actor.effective as Record<string, unknown>)
        : null;
    const actorIsOwner = actor ? Boolean(actor.isOwner) : null;
    return {
      mode: "legacy",
      rows,
      nextAfterUserId: null,
      actorCanEdit: actor ? Boolean(actor.isOwner || actorEffective?.["staff.permissions.edit"]) : null,
      actorCanAudit: actor ? Boolean(actor.isOwner || actorEffective?.["audit.view"]) : null,
      actorCanReadSettings: actor ? Boolean(actor.isOwner || actorEffective?.["settings.view"]) : null,
      actorIsOwner,
    };
  }

  return {
    mode: "canonical",
    rows: [],
    nextAfterUserId: null,
    actorCanEdit: null,
    actorCanAudit: null,
    actorCanReadSettings: null,
    actorIsOwner: null,
  };
}

/**
 * يوحّد استجابة `GET/PUT/PATCH /api/staff-access/[id]` بين الشكل الموحّد (`TargetView`)
 * والشكل التقليدي (`{ actor, staff, target }` أو `{ current }`).
 */
export function normalizeStaffTargetResponse(
  body: unknown,
  fallbackActor?: { userId?: number | null; isOwner?: boolean; effective?: Record<string, boolean> } | null,
): StaffTargetView | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;

  // الشكل الموحّد المباشر
  if (
    typeof record.userId === "number" &&
    typeof record.revision === "number" &&
    Array.isArray(record.grants)
  ) {
    const scopeOptionsRaw =
      record.scopeOptions && typeof record.scopeOptions === "object"
        ? (record.scopeOptions as Record<string, unknown>)
        : {};
    const patientOpts = Array.isArray(scopeOptionsRaw.patient)
      ? scopeOptionsRaw.patient.filter((s): s is StaffRecordScope => VALID_SCOPES.has(String(s)))
      : (["none", "own", "all"] as StaffRecordScope[]);
    const apptOpts = Array.isArray(scopeOptionsRaw.appointment)
      ? scopeOptionsRaw.appointment.filter((s): s is StaffRecordScope => VALID_SCOPES.has(String(s)))
      : (["none", "own", "all"] as StaffRecordScope[]);

    return {
      userId: record.userId,
      username: typeof record.username === "string" ? record.username : String(record.userId),
      displayName: typeof record.displayName === "string" ? record.displayName : String(record.username ?? ""),
      roleLabel: typeof record.roleLabel === "string" ? record.roleLabel : "reception",
      clinicianSpecialty: typeof record.clinicianSpecialty === "string" ? record.clinicianSpecialty : null,
      isOwner: Boolean(record.isOwner),
      isSelf: Boolean(record.isSelf),
      revision: record.revision,
      confirmation: record.confirmation === "pending" ? "pending" : "owner",
      patientScope: asScope(record.patientScope),
      appointmentScope: asScope(record.appointmentScope),
      grants: extractCapabilitiesFromRecord(record.grants),
      delegable: extractCapabilitiesFromRecord(record.delegable),
      editable: Boolean(record.editable),
      scopeOptions: {
        patient: patientOpts.length > 0 ? patientOpts : ["none", "own", "all"],
        appointment: apptOpts.length > 0 ? apptOpts : ["none", "own", "all"],
      },
      transportMode: "canonical",
    };
  }

  // الشكل التقليدي: `{ actor, target, staff }` أو `{ current }` أو لقطة مباشرة
  const legacyTarget = (
    record.target && typeof record.target === "object"
      ? record.target
      : record.staff && typeof record.staff === "object"
        ? record.staff
        : record.current && typeof record.current === "object"
          ? record.current
          : typeof record.userId === "number" && typeof record.version === "number"
            ? record
            : null
  ) as Record<string, unknown> | null;

  if (!legacyTarget) return null;
  const userId = Number(legacyTarget.userId);
  if (!Number.isSafeInteger(userId) || userId <= 0) return null;

  const actorObj =
    record.actor && typeof record.actor === "object"
      ? (record.actor as Record<string, unknown>)
      : null;
  const actorUserId = actorObj ? Number(actorObj.userId) : (fallbackActor?.userId ?? null);
  const actorIsOwner = actorObj ? Boolean(actorObj.isOwner) : Boolean(fallbackActor?.isOwner);
  const actorEffective =
    actorObj?.effective && typeof actorObj.effective === "object"
      ? (actorObj.effective as Record<string, unknown>)
      : (fallbackActor?.effective ?? null);

  const isOwner = Boolean(legacyTarget.isOwner);
  const isSelf = actorUserId !== null && actorUserId === userId;
  const actorCanEdit = actorIsOwner || Boolean(actorEffective?.["staff.permissions.edit"]);
  const grants = extractCapabilitiesFromRecord(legacyTarget.effective);
  const delegable = actorIsOwner
    ? [...STAFF_CAPABILITIES]
    : actorEffective
      ? extractCapabilitiesFromRecord(actorEffective)
      : [...STAFF_CAPABILITIES];

  const hasClinician = typeof legacyTarget.clinicianPartyId === "number" && legacyTarget.clinicianPartyId > 0;
  const allowedScopes: StaffRecordScope[] = hasClinician ? ["none", "own", "all"] : ["none", "all"];
  const patientScope = asScope(legacyTarget.patientScope);
  const appointmentScope = asScope(legacyTarget.appointmentScope);
  const ensureOption = (opts: StaffRecordScope[], val: StaffRecordScope) =>
    opts.includes(val) ? opts : [...opts, val];

  return {
    userId,
    username: typeof legacyTarget.username === "string" ? legacyTarget.username : String(userId),
    displayName:
      typeof legacyTarget.displayName === "string" && legacyTarget.displayName.trim()
        ? legacyTarget.displayName
        : String(legacyTarget.username ?? userId),
    roleLabel: typeof legacyTarget.role === "string" ? legacyTarget.role : "reception",
    clinicianSpecialty: null,
    isOwner,
    isSelf,
    revision: typeof legacyTarget.version === "number" ? legacyTarget.version : 1,
    confirmation: "owner",
    patientScope,
    appointmentScope,
    grants,
    delegable,
    editable: !isOwner && !isSelf && actorCanEdit,
    scopeOptions: {
      patient: ensureOption(allowedScopes, patientScope),
      appointment: ensureOption(allowedScopes, appointmentScope),
    },
    transportMode: "legacy",
  };
}

/**
 * يحسب فرق التعارض (HTTP 409) بين النسخة التي فتحها المستخدم، والنسخة الأحدث على الخادم،
 * والتعديلات المحلية المحفوظة في ذاكرة الواجهة حتى لا تُمسح تعديلات المستخدم.
 */
export function buildStaffConflictDiff(
  openedBase: Pick<StaffTargetView, "revision" | "grants" | "patientScope" | "appointmentScope">,
  serverLatest: Pick<StaffTargetView, "revision" | "grants" | "patientScope" | "appointmentScope">,
  localDraft: {
    grants: ReadonlySet<StaffCapability>;
    patientScope: StaffRecordScope;
    appointmentScope: StaffRecordScope;
  },
): StaffConflictDiff {
  const baseSet = new Set(openedBase.grants);
  const serverSet = new Set(serverLatest.grants);

  return {
    baseRevision: openedBase.revision,
    serverRevision: serverLatest.revision,
    serverAddedSinceOpen: STAFF_CAPABILITIES.filter((cap) => serverSet.has(cap) && !baseSet.has(cap)),
    serverRemovedSinceOpen: STAFF_CAPABILITIES.filter((cap) => baseSet.has(cap) && !serverSet.has(cap)),
    serverChangedPatientScope: openedBase.patientScope !== serverLatest.patientScope,
    serverChangedAppointmentScope: openedBase.appointmentScope !== serverLatest.appointmentScope,
    localAddedVsServer: STAFF_CAPABILITIES.filter((cap) => localDraft.grants.has(cap) && !serverSet.has(cap)),
    localRemovedVsServer: STAFF_CAPABILITIES.filter((cap) => serverSet.has(cap) && !localDraft.grants.has(cap)),
    localPatientScopeDiffers: localDraft.patientScope !== serverLatest.patientScope,
    localAppointmentScopeDiffers: localDraft.appointmentScope !== serverLatest.appointmentScope,
  };
}
